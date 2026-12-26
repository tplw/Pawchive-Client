use super::*;
use crate::infra::providers::{remote::RemoteResolver, session::Session};

/// The stable registration keeps the original identity while signed CDN
/// locations rotate. Never persist or log either URL.
pub(super) struct RemoteSession {
    pub original: Arc<RemoteSource>,
    active: Session<Arc<RemoteSource>>,
    resolver: Option<(Arc<RemoteResolver>, String)>,
    validator: Mutex<Option<reqwest::header::HeaderValue>>,
}

impl RemoteSession {
    pub fn new(source: RemoteSource, resolver: Option<(Arc<RemoteResolver>, String)>) -> Arc<Self> {
        let original = Arc::new(source);
        Arc::new(Self {
            active: Session::new(original.clone()),
            original,
            resolver,
            validator: Mutex::default(),
        })
    }

    pub async fn open(&self, start: u64, end: u64) -> Result<reqwest::Response, RemoteChunkError> {
        for attempt in 0..=1 {
            let current = self.active.current();
            let response = match open_remote_range(&current.value, start, end).await {
                Ok(response) => response,
                Err(error) => {
                    stream_metrics::issue(408);
                    if attempt == 0 {
                        tokio::time::sleep(Duration::from_millis(150)).await;
                        continue;
                    }
                    return Err(RemoteChunkError::Open(error));
                }
            };
            let status = response.status();
            if status.is_success() {
                let mut pinned = self.validator.lock().unwrap_or_else(|e| e.into_inner());
                let validator = response
                    .headers()
                    .get(reqwest::header::ETAG)
                    .filter(|v| !v.as_bytes().starts_with(b"W/"))
                    .or_else(|| response.headers().get(reqwest::header::LAST_MODIFIED));
                if let Some(expected) = pinned.as_ref() {
                    if validator != Some(expected) {
                        return Err(RemoteChunkError::Mismatch);
                    }
                } else {
                    *pinned = validator.cloned()
                }
                return Ok(response);
            }
            stream_metrics::issue(status.as_u16());
            if attempt == 0 {
                if matches!(status.as_u16(), 408 | 500 | 502 | 503 | 504) {
                    drop(response);
                    tokio::time::sleep(Duration::from_millis(150)).await;
                    continue;
                }
                if let (401 | 403 | 410, Some((resolver, url))) = (status.as_u16(), &self.resolver)
                {
                    drop(response);
                    self.active
                        .refresh(&current, async {
                            let media = tokio::time::timeout(
                                Duration::from_secs(30),
                                resolver.resolve_fresh(url),
                            )
                            .await
                            .map_err(|_| AppError::Timeout)??;
                            if media.size != self.original.size || media.etag != self.original.etag
                            {
                                return Err(AppError::Unavailable(
                                    "the provider file changed during playback".into(),
                                ));
                            }
                            Ok(Arc::new(media.source(self.original.client.clone())))
                        })
                        .await
                        .map_err(|_| RemoteChunkError::Status(status))?;
                    continue;
                }
            }
            return Err(RemoteChunkError::Status(status));
        }
        Err(RemoteChunkError::Body)
    }
}

pub(super) struct RemoteBody {
    response: reqwest::Response,
    skip: u64,
    cursor: u64,
    end: u64,
    resumed: bool,
}

impl RemoteBody {
    pub fn new(response: reqwest::Response, skip: u64, start: u64, end: u64) -> Self {
        Self {
            response,
            skip,
            cursor: start,
            end,
            resumed: false,
        }
    }

    async fn open(session: &RemoteSession, start: u64, end: u64) -> Result<Self, RemoteChunkError> {
        let mut response = session.open(start, end).await?;
        if response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|s| {
                matches!(
                    s.split(';')
                        .next()
                        .unwrap_or("")
                        .trim()
                        .to_ascii_lowercase()
                        .as_str(),
                    "text/html" | "application/xhtml+xml"
                )
            })
        {
            return Err(if html_body_is_quota(&mut response).await {
                stream_metrics::issue(509);
                RemoteChunkError::Quota
            } else {
                stream_metrics::issue(410);
                RemoteChunkError::Html
            });
        }
        if response.status() != reqwest::StatusCode::PARTIAL_CONTENT {
            return Err(RemoteChunkError::Status(response.status()));
        }
        let base = upstream_range_start(&response, session.original.size, start, end)
            .ok_or(RemoteChunkError::Mismatch)?;
        Ok(Self::new(response, start - base, start, end))
    }

    pub async fn next(
        &mut self,
        session: &RemoteSession,
    ) -> Result<Option<tokio_util::bytes::Bytes>, RemoteChunkError> {
        while self.cursor <= self.end {
            let result = tokio::time::timeout(Duration::from_secs(60), self.response.chunk()).await;
            let Ok(Ok(Some(chunk))) = result else {
                stream_metrics::issue(if result.is_err() { 408 } else { 502 });
                if self.resumed {
                    return Err(RemoteChunkError::Body);
                }
                *self = Self::open(session, self.cursor, self.end).await?;
                self.resumed = true;
                continue;
            };
            stream_metrics::received(chunk.len());
            let skip = self.skip.min(chunk.len() as u64);
            self.skip -= skip;
            let n = (chunk.len() as u64 - skip).min(self.end - self.cursor + 1);
            if n == 0 {
                continue;
            }
            self.cursor += n;
            return Ok(Some(chunk.slice(skip as usize..(skip + n) as usize)));
        }
        Ok(None)
    }
}

pub(super) async fn pipe_remote(
    (session, cache): (Arc<RemoteSession>, Option<PlaybackCache>),
    mut start: u64,
    end: u64,
    parts: Parts,
) -> Result<Duration, RemoteChunkError> {
    let began = Instant::now();
    if let Some(cache) = cache {
        let (cursor, files) = cache.blocks(start, end).await;
        for mut file in files {
            let mut buf = vec![0; 64 * 1024];
            while file.limit() > 0 {
                let n = file
                    .read(&mut buf)
                    .await
                    .map_err(|_| RemoteChunkError::Body)?;
                if n == 0 {
                    return Err(RemoteChunkError::Body);
                }
                forward(&parts, &buf[..n])
                    .await
                    .map_err(|_| RemoteChunkError::Body)?;
            }
        }
        start = cursor;
        if start > end {
            return Ok(began.elapsed());
        }
    }
    let mut body = RemoteBody::open(&session, start, end).await?;
    while let Some(chunk) = body.next(&session).await? {
        forward(&parts, &chunk)
            .await
            .map_err(|_| RemoteChunkError::Body)?;
    }
    Ok(began.elapsed())
}
