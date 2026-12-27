//! Fetch VOD resources through the guarded client. Share short probes and
//! overlapping reads in memory for this session only. Large segments use
//! backpressure from the decoder instead of allocating the declared size.
use super::*;
use crate::infra::media::{content_range, is_html_content_type};
use crate::infra::transfer::CHUNK_TIMEOUT;
use tokio::sync::Mutex as AsyncMutex;

const MANIFEST_LIMIT: u64 = 2 * MIB;
const REUSE_LIMIT: u64 = if cfg!(mobile) { MIB / 2 } else { MIB };
const REUSE_FOR: Duration = Duration::from_secs(15);
type Slot = Arc<AsyncMutex<Option<Bytes>>>;

#[derive(Default)]
pub(super) struct Recent(VecDeque<(Arc<Url>, Instant, Slot)>);

impl Recent {
    fn slot(&mut self, url: &Arc<Url>) -> Slot {
        self.0
            .retain(|(_, at, slot)| at.elapsed() < REUSE_FOR || Arc::strong_count(slot) > 1);
        let (at, slot) = match self
            .0
            .iter()
            .position(|(child, _, _)| Arc::ptr_eq(child, url))
        {
            Some(index) => {
                let (_, at, slot) = self.0.remove(index).unwrap();
                (at, slot)
            }
            None => {
                // One slot per allowed upstream request, at most 1 MiB
                // total on mobile or 4 MiB on desktop.
                if self.0.len() >= StreamingTuning::current().max_inflight {
                    if let Some(old) = self
                        .0
                        .iter()
                        .position(|(_, _, slot)| Arc::strong_count(slot) == 1)
                    {
                        self.0.remove(old);
                    }
                }
                (Instant::now(), Slot::default())
            }
        };
        self.0.push_back((url.clone(), at, slot.clone()));
        slot
    }
}

enum Resource {
    Ready(Bytes),
    Video {
        first: Bytes,
        response: reqwest::Response,
        size: Option<u64>,
    },
}

enum Failure {
    Transient(u16),
    Terminal(u16),
}

async fn next(response: &mut reqwest::Response) -> Result<Option<Bytes>, Failure> {
    match tokio::time::timeout(CHUNK_TIMEOUT, response.chunk()).await {
        Ok(Ok(chunk)) => {
            if let Some(bytes) = &chunk {
                stream_metrics::received(bytes.len());
            }
            Ok(chunk)
        }
        Ok(Err(_)) => Err(Failure::Transient(502)),
        Err(_) => Err(Failure::Transient(408)),
    }
}

impl Stream {
    async fn fetch(
        &self,
        url: &Url,
        manifest: bool,
        needs_size: bool,
    ) -> Result<Resource, Failure> {
        let request = self
            .client
            .get(url.clone())
            .header(reqwest::header::ACCEPT_ENCODING, "identity");
        let mut response = match tokio::time::timeout(Duration::from_secs(20), request.send()).await
        {
            Ok(Ok(response)) => response,
            Ok(Err(error)) if error.is_redirect() => return Err(Failure::Terminal(502)),
            Ok(Err(_)) => return Err(Failure::Transient(502)),
            Err(_) => return Err(Failure::Transient(408)),
        };
        if response.url().origin() != url.origin() {
            return Err(Failure::Terminal(502));
        }
        let size = response.content_length();
        match response.status().as_u16() {
            200 => {}
            206 if content_range(response.headers()).is_some_and(|(start, end, total)| {
                start == 0 && end + 1 == total && size == Some(total)
            }) => {}
            code @ (408 | 500 | 502 | 503 | 504) => return Err(Failure::Transient(code)),
            201..=299 => return Err(Failure::Terminal(502)),
            code => return Err(Failure::Terminal(code)),
        }
        if is_html_content_type(response.headers()) || size == Some(0) {
            return Err(Failure::Terminal(410));
        }

        if !manifest && size.map_or(!needs_size, |len| len > REUSE_LIMIT) {
            let first = next(&mut response).await?.ok_or(Failure::Transient(502))?;
            if first.first() != Some(&0x47) {
                return Err(Failure::Terminal(502));
            }
            return Ok(Resource::Video {
                first,
                response,
                size,
            });
        }

        // A playlist needs rewriting. For an unknown-size Range or HEAD, a
        // bounded buffer also lets us compute an accurate Content-Range.
        let limit = if manifest {
            MANIFEST_LIMIT
        } else {
            StreamingTuning::current().chunk_bytes
        };
        if size.is_some_and(|size| size > limit) {
            return Err(Failure::Terminal(502));
        }
        let mut bytes = Vec::with_capacity(size.unwrap_or_default() as usize);
        while let Some(chunk) = next(&mut response).await? {
            if bytes.len() + chunk.len() > limit as usize {
                return Err(Failure::Terminal(502));
            }
            bytes.extend_from_slice(&chunk);
        }
        if bytes.is_empty() || size.is_some_and(|len| len != bytes.len() as u64) {
            return Err(Failure::Transient(502));
        }
        if manifest {
            let text = std::str::from_utf8(&bytes).map_err(|_| Failure::Terminal(502))?;
            bytes = self
                .rewrite(url, text)
                .ok_or(Failure::Terminal(502))?
                .into_bytes();
        } else if bytes.first() != Some(&0x47) {
            return Err(Failure::Terminal(502));
        }
        Ok(Resource::Ready(bytes.into()))
    }

    async fn load(&self, url: Arc<Url>, manifest: bool, needs_size: bool) -> Option<Resource> {
        let slot = self
            .recent
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .slot(&url);
        let mut saved = slot.lock().await;
        if let Some(bytes) = saved.as_ref() {
            return Some(Resource::Ready(bytes.clone()));
        }
        for attempt in 0..=1 {
            match self.fetch(&url, manifest, needs_size).await {
                Ok(resource) => {
                    if let Resource::Ready(bytes) = &resource {
                        let reusable = !manifest
                            || bytes.split(|&b| b == b'\n').any(|line| {
                                line == b"#EXT-X-ENDLIST" || line.starts_with(b"#EXT-X-STREAM-INF:")
                            });
                        if reusable && bytes.len() as u64 <= REUSE_LIMIT {
                            *saved = Some(bytes.clone());
                        }
                    }
                    return Some(resource);
                }
                Err(Failure::Transient(code)) if attempt == 0 => {
                    stream_metrics::issue(code);
                    tokio::time::sleep(Duration::from_millis(150)).await;
                }
                Err(Failure::Transient(code) | Failure::Terminal(code)) => {
                    stream_metrics::issue(code);
                    break;
                }
            }
        }
        None
    }

    pub(in crate::infra::local_http) async fn serve(
        &self,
        mut socket: OwnedWriteHalf,
        child: &str,
        method: &str,
        request: &str,
        server: &LocalMediaServer,
    ) -> std::io::Result<()> {
        let Some(url) = self.lookup(child) else {
            return respond_status(&mut socket, "404 Not Found", "unknown resource").await;
        };
        let manifest = child.ends_with(".m3u8");
        let head = method == "HEAD";
        let needs_size = head
            || request.lines().any(|line| {
                line.split_once(':')
                    .is_some_and(|(name, _)| name.eq_ignore_ascii_case("range"))
            });
        let serve = async {
            let _slot = server
                .budget
                .acquire()
                .await
                .expect("server budget stays open");
            let _priority = server.priority.begin();
            let Some(resource) = self.load(url, manifest, needs_size).await else {
                return respond_status(&mut socket, "502 Bad Gateway", "unavailable HLS resource")
                    .await;
            };
            let mime = if manifest {
                "application/vnd.apple.mpegurl"
            } else {
                "video/mp2t"
            };
            resource.send(&mut socket, request, head, mime).await
        };
        tokio::select! {
            biased;
            _ = self.closed.cancelled() => Ok(()),
            result = serve => result,
        }
    }
}

impl Resource {
    async fn send(
        self,
        socket: &mut OwnedWriteHalf,
        request: &str,
        head: bool,
        mime: &str,
    ) -> std::io::Result<()> {
        let size = match &self {
            Self::Ready(bytes) => Some(bytes.len() as u64),
            Self::Video { size, .. } => *size,
        };
        let (start, limit) = if let Some(size) = size {
            let (status, range, start, limit) = match parse_range(request, size) {
                ByteRange::Absent => ("200 OK", String::new(), 0, size),
                ByteRange::Satisfiable(start, end) => (
                    "206 Partial Content",
                    format!("Content-Range: bytes {start}-{end}/{size}\r\n"),
                    start,
                    end + 1,
                ),
                ByteRange::Unsatisfiable => {
                    return respond_range_not_satisfiable(socket, size).await
                }
            };
            socket.write_all(format!("HTTP/1.1 {status}\r\nContent-Type: {mime}\r\nContent-Length: {}\r\n{range}Accept-Ranges: bytes\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",limit-start).as_bytes()).await?;
            (start, limit)
        } else {
            socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: video/mp2t\r\nTransfer-Encoding: chunked\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n").await?;
            (0, u64::MAX)
        };
        if head {
            return Ok(());
        }
        let (mut bytes, mut response) = match self {
            Self::Ready(data) => {
                return socket
                    .write_all(&data[start as usize..limit as usize])
                    .await
            }
            Self::Video {
                first, response, ..
            } => (first, response),
        };
        let mut cursor = 0;
        loop {
            let next_pos = cursor + bytes.len() as u64;
            if size.is_none() {
                if !bytes.is_empty() {
                    socket
                        .write_all(format!("{:x}\r\n", bytes.len()).as_bytes())
                        .await?;
                    socket.write_all(&bytes).await?;
                    socket.write_all(b"\r\n").await?;
                }
            } else if next_pos > start {
                let from = start.saturating_sub(cursor) as usize;
                let to = (next_pos.min(limit) - cursor) as usize;
                socket.write_all(&bytes[from..to]).await?;
            }
            cursor = next_pos;
            if cursor >= limit {
                return Ok(());
            }
            match next(&mut response).await {
                Ok(Some(chunk)) => bytes = chunk,
                Ok(None) if size.is_none() => return socket.write_all(b"0\r\n\r\n").await,
                _ => {
                    // Headers already went to the decoder. Close a short read
                    // instead of claiming completion or appending an error body.
                    stream_metrics::issue(502);
                    return Err(std::io::ErrorKind::UnexpectedEof.into());
                }
            }
        }
    }
}
