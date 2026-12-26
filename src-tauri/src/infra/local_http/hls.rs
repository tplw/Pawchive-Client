//! Pawchive VOD playlists contain relative, signed variant and transport
//! stream links. Expose only session-local indices to the native decoder.
use super::*;
use crate::shared::security::validate_media_remote_url;
use url::Url;

pub(crate) struct Session {
    pub url: String,
    server: LocalMediaServer,
    token: String,
}

impl LocalMediaServer {
    pub(crate) fn hls_session(&self, client: reqwest::Client, root: Url) -> Session {
        let base = self.register(MediaSource::Hls(Arc::new(Stream::new(client, root))));
        Session {
            url: format!("{base}/0.m3u8"),
            token: base.rsplit('/').next().unwrap_or_default().to_owned(),
            server: self.clone(),
        }
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        if let Ok(mut tokens) = self.server.tokens.lock() {
            tokens.remove(&self.token);
        }
    }
}

#[derive(Default)]
struct Links {
    urls: Vec<Arc<Url>>,
    indices: HashMap<Arc<Url>, usize>,
    bytes: usize,
}

impl Links {
    fn insert(&mut self, url: Url) -> Option<usize> {
        if let Some(&index) = self.indices.get(&url) {
            return Some(index);
        }
        let index = self.urls.len();
        if index >= 32768 || self.bytes + url.as_str().len() > 8 * 1024 * 1024 {
            return None;
        }
        self.bytes += url.as_str().len();
        let url = Arc::new(url);
        self.indices.insert(url.clone(), index);
        self.urls.push(url);
        Some(index)
    }
}

pub(super) struct Stream {
    client: reqwest::Client,
    links: Mutex<Links>,
}

impl Stream {
    fn new(client: reqwest::Client, root: Url) -> Self {
        let mut links = Links::default();
        links.insert(root);
        Self {
            client,
            links: Mutex::new(links),
        }
    }

    fn lookup(&self, child: &str) -> Option<Arc<Url>> {
        let (id, ext) = child.split_once('.')?;
        let url = self
            .links
            .lock()
            .ok()?
            .urls
            .get(id.parse::<usize>().ok()?)?
            .clone();
        (url.path().rsplit_once('.')?.1 == ext).then_some(url)
    }

    // Only allow the tags used by Pawchive's unencrypted MPEG-TS playlists.
    // Never pass through a URI attribute that could bypass the media client.
    fn rewrite(&self, base: &Url, text: &str) -> Option<String> {
        let mut lines = text.lines();
        if lines.next()? != "#EXTM3U" {
            return None;
        }
        let mut output = String::from("#EXTM3U\n");
        let mut links = self.links.lock().ok()?;
        for line in lines {
            let line = line.trim();
            if line.is_empty() || line.starts_with("#EXT-X-MEDIA:TYPE=SUBTITLES,") {
                continue;
            }
            if line.starts_with('#') {
                let tag = line.split(':').next()?;
                if !matches!(
                    tag,
                    "#EXT-X-VERSION"
                        | "#EXT-X-INDEPENDENT-SEGMENTS"
                        | "#EXT-X-STREAM-INF"
                        | "#EXT-X-PLAYLIST-TYPE"
                        | "#EXT-X-TARGETDURATION"
                        | "#EXT-X-MEDIA-SEQUENCE"
                        | "#EXTINF"
                        | "#EXT-X-ENDLIST"
                        | "#EXT-X-DISCONTINUITY"
                ) || line.contains("URI=")
                    || line.contains(['\r', '\0'])
                {
                    return None;
                }
                if tag == "#EXT-X-STREAM-INF" {
                    output.push_str(
                        &line
                            .split(',')
                            .filter(|part| !part.starts_with("SUBTITLES="))
                            .collect::<Vec<_>>()
                            .join(","),
                    );
                } else {
                    output.push_str(line);
                }
            } else {
                let url = base.join(line).ok()?;
                if url.origin() != base.origin() || validate_media_remote_url(url.as_str()).is_err()
                {
                    return None;
                }
                let ext = match url.path().rsplit_once('.')?.1 {
                    "m3u8" => "m3u8",
                    "ts" => "ts",
                    _ => return None,
                };
                output.push_str(&format!("{}.{ext}", links.insert(url)?));
            }
            output.push('\n');
        }
        Some(output)
    }

    pub(super) async fn serve(
        &self,
        mut socket: OwnedWriteHalf,
        child: &str,
        method: &str,
        request: &str,
    ) -> std::io::Result<()> {
        let Some(url) = self.lookup(child) else {
            return respond_status(&mut socket, "404 Not Found", "unknown resource").await;
        };
        let manifest = child.ends_with(".m3u8");
        let limit = if manifest {
            2 * MIB
        } else {
            StreamingTuning::current().chunk_bytes
        };
        let fetch = async {
            let mut response = self
                .client
                .get(url.as_ref().clone())
                .timeout(Duration::from_secs(20))
                .send()
                .await
                .ok()?;
            if !response.status().is_success() || response.url().origin() != url.origin() {
                stream_metrics::issue(response.status().as_u16());
                return None;
            }
            let length = response.content_length().unwrap_or(0);
            if length > limit {
                return None;
            }
            let mut data = Vec::with_capacity(length as usize);
            while let Some(bytes) = response.chunk().await.ok()? {
                if (data.len() + bytes.len()) as u64 > limit {
                    return None;
                }
                stream_metrics::received(bytes.len());
                data.extend_from_slice(&bytes);
            }
            if manifest {
                Some(
                    self.rewrite(&url, std::str::from_utf8(&data).ok()?)?
                        .into_bytes(),
                )
            } else {
                (data.first() == Some(&0x47)).then_some(data)
            }
        };
        let Some(data) = fetch.await else {
            return respond_status(&mut socket, "502 Bad Gateway", "unavailable HLS resource")
                .await;
        };
        let size = data.len() as u64;
        let mime = if manifest {
            "application/vnd.apple.mpegurl"
        } else {
            "video/mp2t"
        };
        let (status, range, body) = match parse_range(request, size) {
            ByteRange::Absent => ("200 OK", String::new(), data.as_slice()),
            ByteRange::Satisfiable(start, end) => (
                "206 Partial Content",
                format!("Content-Range: bytes {start}-{end}/{size}\r\n"),
                &data[start as usize..=end as usize],
            ),
            ByteRange::Unsatisfiable => {
                return respond_range_not_satisfiable(&mut socket, size).await
            }
        };
        let headers = format!("HTTP/1.1 {status}\r\nContent-Type: {mime}\r\nContent-Length: {}\r\n{range}Accept-Ranges: bytes\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",body.len());
        socket.write_all(headers.as_bytes()).await?;
        if method == "HEAD" {
            return Ok(());
        }
        socket.write_all(body).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn root() -> Url {
        Url::parse("https://t3.pawchive.pw/v/example/master.m3u8?secret=token").unwrap()
    }

    #[test]
    fn maps_nested_signed_links_without_exposing_the_origin() {
        let stream = Stream::new(reqwest::Client::new(), root());
        let master = "#EXTM3U\n#EXT-X-MEDIA:TYPE=SUBTITLES,URI=\"captions.m3u8\"\n#EXT-X-STREAM-INF:BANDWIDTH=123\n720/index.m3u8?s=secret\n";
        let output = stream.rewrite(&root(), master).unwrap();
        assert_eq!(output, "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=123\n1.m3u8\n");
        let variant = stream.lookup("1.m3u8").unwrap();
        let list = "#EXTM3U\n#EXTINF:5,\nclip.ts?s=secret\n#EXT-X-ENDLIST\n";
        let rewritten = stream.rewrite(&variant, list).unwrap();
        assert_eq!(stream.rewrite(&variant, list).unwrap(), rewritten);
        assert!(rewritten.contains("\n2.ts\n"));
        assert_eq!(
            stream.lookup("2.ts").unwrap().path(),
            "/v/example/720/clip.ts"
        );
        assert!(stream.lookup("2.m3u8").is_none());
        assert!(stream.lookup("../1.m3u8").is_none());
    }

    #[test]
    fn rejects_foreign_links_and_unhandled_uri_tags() {
        let stream = Stream::new(reqwest::Client::new(), root());
        for uri in [
            "https://other.example/a.ts",
            "//localhost/a.ts",
            "http://t3.pawchive.pw/a.ts",
            "#EXT-X-KEY:METHOD=AES-128,URI=\"https://other.example/key\"",
            "data:text/plain,foo",
        ] {
            assert!(stream
                .rewrite(&root(), &format!("#EXTM3U\n{uri}\n"))
                .is_none());
        }
    }

    #[tokio::test]
    async fn revokes_the_entire_playlist_on_close() {
        let server = LocalMediaServer::start().unwrap();
        let session = server.hls_session(reqwest::Client::new(), root());
        let url = session.url.clone();
        let client = reqwest::Client::new();
        assert_eq!(
            client
                .get(url.replace("0.m3u8", "42.ts"))
                .send()
                .await
                .unwrap()
                .status(),
            404
        );
        drop(session);
        assert_eq!(client.get(url).send().await.unwrap().status(), 404);
    }
}
