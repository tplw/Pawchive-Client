use super::*;
use crate::infra::media::{is_html_content_type, strong_etag};
use crate::infra::providers::{remote::RemoteResolver, session::Session};
use reqwest::header::{HeaderValue, LAST_MODIFIED};
use std::sync::OnceLock;

/// The stable registration keeps the original identity while signed CDN
/// locations rotate. Never persist or log either URL.
pub(crate) struct RemoteSession {
    pub original: Arc<RemoteSource>,
    active: Session<Arc<RemoteSource>>,
    resolver: Option<(Arc<RemoteResolver>, String)>,
    validator: OnceLock<Validator>,
}

#[derive(Clone, PartialEq)]
enum Validator {
    Strong(HeaderValue),
    Modified(HeaderValue),
    Absent,
}

pub(super) enum Opened {
    Range(RemoteBody),
    Sequential(reqwest::Response),
}

impl RemoteSession {
    pub(super) fn new(
        source: RemoteSource,
        resolver: Option<(Arc<RemoteResolver>, String)>,
    ) -> Arc<Self> {
        Arc::new(Self {
            resolver,
            ..Self::direct(Arc::new(source))
        })
    }

    pub(crate) fn direct(original: Arc<RemoteSource>) -> Self {
        Self {
            active: Session::new(original.clone()),
            original,
            resolver: None,
            validator: OnceLock::new(),
        }
    }

    // Pin only valid media responses. A failed probe, expired login page or
    // mismatched byte window cannot change the identity of this registration.
    fn validate(&self, response: &reqwest::Response) -> Result<(), RemoteChunkError> {
        let headers = response.headers();
        let observed = if let Some(tag) = strong_etag(headers) {
            Validator::Strong(tag.clone())
        } else if let Some(date) = headers.get(LAST_MODIFIED) {
            Validator::Modified(date.clone())
        } else {
            Validator::Absent
        };
        if self.validator.get_or_init(|| observed.clone()) != &observed {
            return Err(RemoteChunkError::Changed);
        }
        Ok(())
    }

    pub(super) async fn open(
        &self,
        start: u64,
        mut end: u64,
        allow_sequential: bool,
        cache: Option<&PlaybackCache>,
    ) -> Result<Opened, RemoteChunkError> {
        if let Some(cache) = cache {
            let (last, disk) = cache.span(start, end).await;
            if let Some(file) = disk {
                return Ok(Opened::Range(RemoteBody::disk(file, start, last)));
            }
            end = last;
        }
        let mut response = self.request(start, end).await?;
        if is_html_content_type(response.headers()) {
            return Err(if html_body_is_quota(&mut response).await {
                stream_metrics::issue(509);
                RemoteChunkError::Quota
            } else {
                stream_metrics::issue(410);
                RemoteChunkError::Html
            });
        }
        match response.status() {
            reqwest::StatusCode::PARTIAL_CONTENT => {
                let base = upstream_range_start(&response, self.original.size, start, end)
                    .ok_or(RemoteChunkError::Mismatch)?;
                self.validate(&response)?;
                // The first 206 establishes the disk key. Even a decoder
                // starting with one large GET can use a warm block immediately.
                if let Some(cache) = cache {
                    if cache.validate_ranges(&response) {
                        let (last, disk) = cache.span(start, end).await;
                        if let Some(file) = disk {
                            return Ok(Opened::Range(RemoteBody::disk(file, start, last)));
                        }
                        end = last;
                    }
                }
                Ok(Opened::Range(RemoteBody::new(
                    response,
                    start - base,
                    start,
                    end,
                )))
            }
            reqwest::StatusCode::OK if allow_sequential => {
                if response
                    .content_length()
                    .is_some_and(|len| len != self.original.size)
                {
                    return Err(RemoteChunkError::Mismatch);
                }
                self.validate(&response)?;
                Ok(Opened::Sequential(response))
            }
            status => Err(RemoteChunkError::Status(status)),
        }
    }

    pub(crate) async fn range(
        &self,
        start: u64,
        end: u64,
        cache: Option<&PlaybackCache>,
    ) -> Result<RemoteBody, RemoteChunkError> {
        match self.open(start, end, false, cache).await? {
            Opened::Range(body) => Ok(body),
            Opened::Sequential(_) => Err(RemoteChunkError::Status(reqwest::StatusCode::OK)),
        }
    }

    pub(super) async fn read_range(
        &self,
        start: u64,
        end: u64,
        cache: Option<&PlaybackCache>,
    ) -> Result<Vec<u8>, RemoteChunkError> {
        let mut bytes = Vec::with_capacity((end - start + 1).min(32 * MIB) as usize);
        let mut cursor = start;
        while cursor <= end {
            let mut body = self.range(cursor, end, cache).await?;
            while let Some(chunk) = body.next(self).await? {
                bytes.extend_from_slice(&chunk);
            }
            cursor = body.cursor;
        }
        Ok(bytes)
    }

    async fn request(&self, start: u64, end: u64) -> Result<reqwest::Response, RemoteChunkError> {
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
                            // Resolution contains all provider-specific futures.
                            // Keep that large state out of every range reader's
                            // stack and allocate it only when a link expires.
                            let media = tokio::time::timeout(
                                Duration::from_secs(30),
                                Box::pin(resolver.resolve_fresh(url)),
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

enum Reader {
    Network(reqwest::Response),
    Disk(tokio::fs::File),
}

pub(crate) struct RemoteBody {
    reader: Reader,
    skip: u64,
    cursor: u64,
    end: u64,
    attempt_start: u64,
    resumes: usize,
}

impl RemoteBody {
    pub fn new(response: reqwest::Response, skip: u64, start: u64, end: u64) -> Self {
        Self {
            reader: Reader::Network(response),
            skip,
            cursor: start,
            end,
            attempt_start: start,
            resumes: 0,
        }
    }

    fn disk(file: tokio::fs::File, start: u64, end: u64) -> Self {
        Self {
            reader: Reader::Disk(file),
            skip: 0,
            cursor: start,
            end,
            attempt_start: start,
            resumes: 0,
        }
    }

    pub(super) fn cached(&self) -> bool {
        matches!(self.reader, Reader::Disk(_))
    }

    pub(super) fn remaining(&self) -> u64 {
        self.end + 1 - self.cursor
    }

    pub async fn next(
        &mut self,
        session: &RemoteSession,
    ) -> Result<Option<tokio_util::bytes::Bytes>, RemoteChunkError> {
        while self.cursor <= self.end {
            let remaining = self.remaining();
            let response = match &mut self.reader {
                Reader::Disk(file) => {
                    let mut bytes = vec![0; remaining.min(64 * 1024) as usize];
                    match file.read(&mut bytes).await {
                        Ok(n) if n > 0 => {
                            bytes.truncate(n);
                            self.cursor += n as u64;
                            return Ok(Some(bytes.into()));
                        }
                        // Eviction or an interrupted local read is a cache miss.
                        // Retry just the unserved suffix against the pinned file.
                        _ => {
                            *self = session.range(self.cursor, self.end, None).await?;
                            continue;
                        }
                    }
                }
                Reader::Network(response) => response,
            };
            let result = tokio::time::timeout(Duration::from_secs(60), response.chunk()).await;
            let Ok(Ok(Some(chunk))) = result else {
                stream_metrics::issue(if result.is_err() { 408 } else { 502 });
                // An isolated disconnect gets an immediate retry. Allow a
                // short burst of drops only when we made progress and can
                // verify the same representation on every resumed request.
                const BACKOFF_MS: [u64; 3] = [0, 150, 450];
                let Some(&delay) = BACKOFF_MS.get(self.resumes) else {
                    return Err(RemoteChunkError::Body);
                };
                if self.resumes > 0 {
                    if self.cursor == self.attempt_start
                        || !matches!(
                            session.validator.get(),
                            Some(Validator::Strong(_) | Validator::Modified(_))
                        )
                    {
                        return Err(RemoteChunkError::Body);
                    }
                    tokio::time::sleep(Duration::from_millis(delay)).await;
                }
                let resumes = self.resumes + 1;
                *self = session.range(self.cursor, self.end, None).await?;
                self.resumes = resumes;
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
    let mut fetched = Duration::ZERO;
    while start <= end {
        let began = Instant::now();
        let mut body = session.range(start, end, cache.as_ref()).await?;
        while let Some(chunk) = body.next(&session).await? {
            forward(&parts, chunk, body.cached())
                .await
                .map_err(|_| RemoteChunkError::Body)?;
        }
        if !body.cached() {
            fetched += began.elapsed();
        }
        start = body.cursor;
    }
    Ok(fetched)
}
