mod hls;
mod mime;
mod remote_session;
pub(super) mod rewind;
use crate::infra::stream_metrics;
pub(crate) use remote_session::RemoteSession;
use remote_session::{pipe_remote, Opened};
mod range;
mod sequential;
mod startup_block;
use crate::infra::playback_cache::PlaybackCache;
use sequential::Sequential;

use mime::content_type;
use range::{is_not_modified, parse_content_range, parse_range, ByteRange};

pub use mime::content_type_for_name;

use crate::infra::streaming::{
    BandwidthController, PlaybackBuffer, PlaybackPriority, ReadaheadWindow, StreamingTuning, MIB,
};
use crate::shared::error::{AppError, AppResult};
use std::collections::{HashMap, VecDeque};
use std::io::SeekFrom;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, UNIX_EPOCH};
use tokio::fs::File;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::net::{tcp::OwnedWriteHalf, TcpListener, TcpStream};
use tokio_util::bytes::Bytes;
use tokio_util::task::AbortOnDropHandle;

/// Idle clients must not hold a connection slot forever. The webview can
/// connect and never finish a request (speculative preconnects, an iOS
/// suspend mid-handshake), and leaked slots eventually make accept fail
/// with EMFILE, which would break local playback.
const REQUEST_HEADER_TIMEOUT: Duration = Duration::from_secs(20);

/// Providers such as Google Drive answer one request that spans the entire
/// file with an HTML quota page, while bounded ranges still return the media.
/// Remote bodies are therefore fetched in bounded upstream ranges even when the
/// webview asks for everything at once.
pub(crate) const REMOTE_CHUNK_BYTES: u64 = 16 * 1024 * 1024;

/// Give the decoder a head start before later ranges compete for bandwidth.
/// The first range streams immediately, including tiny metadata requests.
const STARTUP_BYTES: u64 = MIB / 2;

// Seek ranges are smaller. Overlap the following round trip after
// delivering the first 128 KiB of the requested position to the decoder.
fn prefetch_threshold(start: u64) -> u64 {
    if start > 0 {
        STARTUP_BYTES / 4
    } else {
        STARTUP_BYTES
    }
}

/// An external provider stream proxied through the loopback server. Proxying
/// gives the webview a stable HTTPS-free localhost URL with Range support even
/// when the provider requires cookies, a specific user agent or redirects.
#[derive(Clone)]
pub struct RemoteSource {
    pub client: reqwest::Client,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub size: u64,
    pub content_type: String,
    pub etag: String,
}

#[derive(Clone)]
enum MediaSource {
    Hls(Arc<hls::Stream>),
    File(Arc<PathBuf>),
    Mega(Arc<crate::infra::providers::mega::MegaStream>),
    Proton(Arc<crate::infra::providers::proton::ProtonStream>),
    Remote(Arc<RemoteSession>, Option<PlaybackCache>),
}

/// A token registry entry with its registration time, used for eviction.
struct Registered {
    source: MediaSource,
    at: Instant,
    buffer: Arc<PlaybackBuffer>,
    counters: Arc<stream_metrics::Counters>,
    leased: bool,
    awaiting_view: bool,
}

// Protect a newly published file between IPC resolution and a mounted view.
// Background prefetches that never reach a view become evictable on their own.
const HANDOFF: Duration = Duration::from_secs(30);

impl Registered {
    fn busy(&self) -> bool {
        // HTTP handlers clone the source under the registry lock and keep
        // their Arc through the last write, including early disconnects.
        self.leased
            || matches!(&self.source, MediaSource::Hls(_))
            || matches!(&self.source, MediaSource::File(file) if Arc::strong_count(file) > 1)
    }

    fn points_to(&self, path: &Path) -> bool {
        matches!(&self.source, MediaSource::File(file) if file.as_path() == path)
    }
}

/// Upper bound on registered loopback tokens. Every provider image, cached
/// file and playback registers one, so a long session would otherwise grow
/// the registry (and the pinned provider streams it holds) without limit.
const MAX_REGISTERED_TOKENS: usize = 256;

/// Never discard a paused player's token or lose track of a live file read.
fn prune_tokens(tokens: &mut HashMap<String, Registered>) {
    while tokens.len() > MAX_REGISTERED_TOKENS {
        let Some(oldest) = tokens
            .iter()
            .filter(|(_, entry)| !entry.busy())
            .min_by_key(|(_, entry)| entry.at)
            .map(|(token, _)| token.clone())
        else {
            break;
        };
        tokens.remove(&oldest);
    }
}

// Eight 512 KiB blocks per listener, scoped to the exact registration.
const PROBE_LIMIT: u64 = 512 * 1024;
struct Probe {
    source: std::sync::Weak<RemoteSource>,
    start: u64,
    bytes: Arc<Vec<u8>>,
    saved: Instant,
}

#[derive(Default)]
struct Listener(Mutex<Option<tauri::async_runtime::JoinHandle<()>>>);

impl Drop for Listener {
    fn drop(&mut self) {
        if let Some(task) = self.0.get_mut().unwrap_or_else(|e| e.into_inner()).take() {
            task.abort();
        }
    }
}

/// A tiny loopback HTTP server for downloaded media.
///
/// WKWebView's custom asset protocol does not reliably support the Range
/// requests used by HTML video. Serving local files over localhost gives the
/// webview normal HTTP range support, which is required for seeking and for
/// large offline videos. Registered MEGA streams use the same route so the
/// player does not need a separate code path.
///
/// The listener is restartable: a long mobile suspension can leave the app
/// process alive with an invalidated socket, and the only reliable recovery
/// is a freshly bound listener on a new port.
#[derive(Clone)]
pub struct LocalMediaServer {
    base_url: Arc<std::sync::RwLock<String>>,
    tokens: Arc<Mutex<HashMap<String, Registered>>>,
    pub(crate) cache: Arc<crate::infra::media_cache::Maintenance>,
    cache_over_budget: Arc<AtomicBool>,
    /// Handle of the current accept task so a restart can stop the old one.
    accept_task: Arc<Listener>,
    recovery: Arc<Mutex<()>>,
    budget: Arc<tokio::sync::Semaphore>,
    sequential: sequential::Slot,
    rewind: rewind::Rewind,
    remote_tail: startup_block::Slot<RemoteSource>,
    probe: Arc<Mutex<VecDeque<Probe>>>,
    proton_startup: startup_block::Slot<proton_drive_rs::RevisionReader>,
    /// Shared with downloads and background fetches so active playback wins.
    priority: Arc<PlaybackPriority>,
}

impl LocalMediaServer {
    pub fn start() -> AppResult<Self> {
        let server = Self {
            base_url: Arc::new(std::sync::RwLock::new(String::new())),
            tokens: Arc::new(Mutex::new(HashMap::new())),
            cache: Arc::default(),
            cache_over_budget: Arc::default(),
            accept_task: Arc::default(),
            recovery: Arc::default(),
            budget: Arc::new(tokio::sync::Semaphore::new(
                StreamingTuning::current().max_inflight,
            )),
            sequential: Arc::default(),
            rewind: rewind::Rewind::default(),
            remote_tail: Arc::default(),
            probe: Arc::default(),
            proton_startup: Arc::default(),
            priority: Arc::new(PlaybackPriority::new()),
        };
        server.bind_listener()?;
        Ok(server)
    }

    /// Shared playback priority gate. Playback streams hold a lease on it
    /// while they are open; background transfers yield while it is active.
    pub fn priority(&self) -> Arc<PlaybackPriority> {
        Arc::clone(&self.priority)
    }

    /// Bind a fresh loopback listener, start accepting on it and replace the
    /// recorded base URL. Tokens survive; previously minted URLs point at
    /// the dead port and are simply re-minted by callers.
    fn bind_listener(&self) -> AppResult<String> {
        let listener = std::net::TcpListener::bind("127.0.0.1:0")
            .map_err(|error| AppError::Io(format!("could not start media server: {error}")))?;
        let port = listener
            .local_addr()
            .map_err(|error| AppError::Io(format!("could not read media server address: {error}")))?
            .port();
        listener
            .set_nonblocking(true)
            .map_err(|error| AppError::Io(format!("could not configure media server: {error}")))?;
        let base_url = format!("http://127.0.0.1:{port}");

        // The accept loop shares stream state but must not own its own abort handle.
        let task_server = Self {
            accept_task: Arc::default(),
            ..self.clone()
        };
        let task = tauri::async_runtime::spawn(async move {
            let listener = match TcpListener::from_std(listener) {
                Ok(listener) => listener,
                Err(error) => {
                    tracing::error!(%error, "local media server could not start");
                    return;
                }
            };
            let mut failures = 0u32;
            loop {
                match listener.accept().await {
                    Ok((socket, _)) => {
                        // One good accept clears the backoff.
                        failures = 0;
                        let state = task_server.clone();
                        tauri::async_runtime::spawn(async move {
                            if let Err(error) = handle_connection(socket, state).await {
                                tracing::debug!(%error, "local media request failed");
                            }
                        });
                    }
                    Err(error) => {
                        // One transient error (a connection aborted while the
                        // OS suspends the app, a short EMFILE burst, ...) must
                        // not stop local playback for the rest of the
                        // process. Back off briefly and keep listening.
                        failures = failures.saturating_add(1);
                        let delay = Duration::from_millis(u64::from(failures.min(20)) * 50);
                        tracing::warn!(
                            %error,
                            failures,
                            delay_ms = delay.as_millis() as u64,
                            "local media server could not accept a connection; retrying"
                        );
                        tokio::time::sleep(delay).await;
                    }
                }
            }
        });

        if let Ok(mut previous) = self.accept_task.0.lock() {
            if let Some(old) = previous.take() {
                old.abort();
            }
            *previous = Some(task);
        }
        if let Ok(mut url) = self.base_url.write() {
            *url = base_url.clone();
        }
        Ok(base_url)
    }

    /// Whether the loopback listener still accepts connections. Called after
    /// the app resumes: a long suspension can leave the socket dead while
    /// the process itself survives.
    pub fn healthy(&self) -> bool {
        let address = match self.base_url.read() {
            Ok(url) => url.trim_start_matches("http://").to_string(),
            Err(_) => return false,
        };
        let Ok(address) = address.parse::<std::net::SocketAddr>() else {
            return false;
        };
        std::net::TcpStream::connect_timeout(&address, Duration::from_millis(500)).is_ok()
    }

    /// Rebind the loopback listener on a fresh port. Tokens are kept, so
    /// media re-registered after the restart keeps serving without a full
    /// app restart.
    pub fn recover_listener(&self) -> AppResult<Option<String>> {
        // Resume and multiple failed thumbnails can race. Only replace a
        // dead listener once, or the next retry invalidates the first URL.
        let _guard = self.recovery.lock().unwrap_or_else(|e| e.into_inner());
        if self.healthy() {
            return Ok(None);
        }
        self.bind_listener().map(Some)
    }

    /// Simulate the OS closing the listener during a suspension.
    #[cfg(test)]
    pub fn kill_listener(&self) {
        if let Ok(mut task) = self.accept_task.0.lock() {
            if let Some(task) = task.take() {
                task.abort();
            }
        }
    }

    fn register(&self, source: MediaSource) -> String {
        let token = uuid::Uuid::new_v4().simple().to_string();
        if let Ok(mut tokens) = self.tokens.lock() {
            tokens.insert(
                token.clone(),
                Registered {
                    source,
                    at: Instant::now(),
                    buffer: Arc::default(),
                    counters: Arc::default(),
                    leased: false,
                    awaiting_view: true,
                },
            );
            prune_tokens(&mut tokens);
        }
        let base_url = self
            .base_url
            .read()
            .map(|url| url.clone())
            .unwrap_or_default();
        format!("{base_url}/media/{token}")
    }

    /// Only a current registry entry can authorize a local stream handoff.
    pub(crate) fn owns_url(&self, url: &str) -> bool {
        let Ok(base) = self.base_url.read() else {
            return false;
        };
        let Some(token) = url.strip_prefix(&format!("{base}/media/")) else {
            return false;
        };
        self.tokens
            .lock()
            .is_ok_and(|tokens| tokens.contains_key(token))
    }

    pub fn url_for(&self, path: &Path) -> String {
        self.register(MediaSource::File(Arc::new(path.to_path_buf())))
    }

    pub(crate) fn set_cache_over_budget(&self, over: bool) {
        self.cache_over_budget.store(over, Ordering::Relaxed);
    }

    /// A prefetched file may never mount. Unlike a view, it sends no release
    /// event when its handoff expires. Revisit just these temporary holds.
    pub(crate) fn cache_retry_delay(&self, dir: &Path) -> Option<Duration> {
        if !self.cache_over_budget.load(Ordering::Relaxed) {
            return None;
        }
        self.tokens
            .lock()
            .ok()?
            .values()
            .filter_map(|entry| {
                let MediaSource::File(path) = &entry.source else {
                    return None;
                };
                if entry.leased || path.parent() != Some(dir) {
                    return None;
                }
                if Arc::strong_count(path) > 1 {
                    return Some(HANDOFF);
                }
                entry
                    .awaiting_view
                    .then(|| HANDOFF.checked_sub(entry.at.elapsed()))
                    .flatten()
            })
            .min()
    }

    fn remember_range(&self, source: &Arc<RemoteSource>, start: u64, bytes: Vec<u8>) {
        let mut recent = self.probe.lock().unwrap_or_else(|e| e.into_inner());
        if recent.len() >= 8 {
            recent.pop_front();
        }
        recent.push_back(Probe {
            source: Arc::downgrade(source),
            start,
            bytes: Arc::new(bytes),
            saved: Instant::now(),
        });
    }

    // Only read a bounded prefix from an already resolved remote registration.
    pub(crate) async fn prime(&self, url: &str) {
        let (session, cache, counters) = {
            let Ok(base) = self.base_url.read() else {
                return;
            };
            let Some(token) = url.strip_prefix(&format!("{base}/media/")) else {
                return;
            };
            let Ok(tokens) = self.tokens.lock() else {
                return;
            };
            let Some(Registered {
                source: MediaSource::Remote(source, cache),
                counters,
                ..
            }) = tokens.get(token)
            else {
                return;
            };
            (source.clone(), cache.clone(), counters.clone())
        };
        let source = &session.original;
        let length = source.size.min(PROBE_LIMIT);
        if length == 0 || !is_media_stream(&source.content_type) {
            return;
        }
        if let Ok(Ok(bytes)) = tokio::time::timeout(
            Duration::from_secs(4),
            stream_metrics::scope(counters, session.read_range(0, length - 1, cache.as_ref())),
        )
        .await
        {
            if bytes.len() as u64 == length {
                self.remember_range(source, 0, bytes);
            }
        }
    }

    pub(crate) fn stream_stats(&self, url: &str) -> Option<(u64, u16)> {
        let base = self.base_url.read().ok()?;
        let token = url.strip_prefix(&format!("{base}/media/"))?;
        let key = self.tokens.lock().ok()?.get(token)?.counters.clone();
        Some(crate::infra::stream_metrics::snapshot(&key))
    }

    pub(crate) fn report_buffer(&self, url: &str, seconds: u8, playback_seconds: Option<f64>) {
        let Ok(base) = self.base_url.read() else {
            return;
        };
        let Some(token) = url.strip_prefix(&format!("{base}/media/")) else {
            return;
        };
        if let Ok(tokens) = self.tokens.lock() {
            if let Some(entry) = tokens.get(token) {
                self.priority.report_buffer(seconds);
                let size = match &entry.source {
                    MediaSource::Mega(s) => s.file.size,
                    MediaSource::Proton(s) => s.file.size,
                    MediaSource::Remote(s, _) => s.original.size,
                    _ => 0,
                };
                entry.buffer.report(seconds, size, playback_seconds);
            }
        }
    }

    /// Returns true once per outstanding budget overrun when a file is released.
    /// Replace the live view snapshot. Only already-issued local URLs can
    /// match. No caller-supplied path ever reaches filesystem operations.
    pub(crate) fn set_active_media(&self, urls: &[String]) -> AppResult<bool> {
        let base = self
            .base_url
            .read()
            .map_err(|_| AppError::Io("media server unavailable".into()))?;
        let prefix = format!("{base}/media/");
        let mut tokens = self
            .tokens
            .lock()
            .map_err(|_| AppError::Io("media registry unavailable".into()))?;
        let mut released = false;
        for (token, entry) in tokens.iter_mut() {
            let was_leased = entry.leased;
            entry.leased = urls
                .iter()
                .any(|url| url.strip_prefix(&prefix) == Some(token.as_str()));
            if entry.leased {
                entry.awaiting_view = false;
            } else if was_leased {
                match &mut entry.source {
                    MediaSource::File(_) => released = true,
                    MediaSource::Remote(_, cache) => *cache = None,
                    _ => {}
                }
            }
        }
        Ok(released && self.cache_over_budget.swap(false, Ordering::Relaxed))
    }

    /// Call under CACHE_FILES. Check all aliases and retire idle tokens in
    /// one critical section so a new request cannot start during unlink.
    pub(crate) fn retire_idle_file(&self, path: &Path) -> bool {
        let Ok(mut tokens) = self.tokens.lock() else {
            return false;
        };
        if tokens.values().any(|entry| {
            entry.points_to(path)
                && (entry.busy() || (entry.awaiting_view && entry.at.elapsed() < HANDOFF))
        }) {
            return false;
        }
        tokens.retain(|_, entry| !entry.points_to(path));
        true
    }

    /// Register a decrypted MEGA range stream and return the loopback URL the
    /// webview can play just like any other media file.
    pub fn register_mega(&self, stream: crate::infra::providers::mega::MegaStream) -> String {
        self.register(MediaSource::Mega(Arc::new(stream)))
    }

    /// Register a decrypted Proton Drive range stream.
    pub fn register_proton(&self, stream: crate::infra::providers::proton::ProtonStream) -> String {
        self.register(MediaSource::Proton(Arc::new(stream)))
    }

    /// Register an external provider stream (Google Drive, Dropbox, GoFile).
    pub fn register_remote(&self, source: RemoteSource) -> String {
        self.register_playback(source, None)
    }

    pub(crate) fn register_playback(
        &self,
        source: RemoteSource,
        cache: Option<PlaybackCache>,
    ) -> String {
        self.register(MediaSource::Remote(RemoteSession::new(source, None), cache))
    }

    pub(crate) fn register_resolvable_playback(
        &self,
        source: RemoteSource,
        cache: Option<PlaybackCache>,
        resolver: Arc<crate::infra::providers::remote::RemoteResolver>,
        url: &str,
    ) -> String {
        self.register(MediaSource::Remote(
            RemoteSession::new(source, Some((resolver, url.to_string()))),
            cache,
        ))
    }

    #[cfg(test)]
    pub fn test_instance() -> Self {
        Self {
            base_url: Arc::new(std::sync::RwLock::new("http://127.0.0.1:0".into())),
            tokens: Arc::new(Mutex::new(HashMap::new())),
            cache: Arc::default(),
            cache_over_budget: Arc::default(),
            accept_task: Arc::default(),
            recovery: Arc::default(),
            budget: Arc::new(tokio::sync::Semaphore::new(
                StreamingTuning::current().max_inflight,
            )),
            sequential: Arc::default(),
            rewind: rewind::Rewind::default(),
            remote_tail: Arc::default(),
            probe: Arc::default(),
            proton_startup: Arc::default(),
            priority: Arc::new(PlaybackPriority::new()),
        }
    }
}

async fn read_request(socket: &mut TcpStream) -> std::io::Result<Option<String>> {
    let mut data = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];
    loop {
        let read = match tokio::time::timeout(REQUEST_HEADER_TIMEOUT, socket.read(&mut chunk)).await
        {
            Ok(read) => read?,
            // A client that connects and never finishes its headers is gone.
            // Close it so it cannot pin a connection slot forever.
            Err(_) => return Ok(None),
        };
        if read == 0 {
            break;
        }
        data.extend_from_slice(&chunk[..read]);
        if data.windows(4).any(|window| window == b"\r\n\r\n") || data.len() >= 65_536 {
            break;
        }
    }
    if data.is_empty() {
        Ok(None)
    } else {
        Ok(Some(String::from_utf8_lossy(&data).into_owned()))
    }
}

async fn handle_connection(mut socket: TcpStream, server: LocalMediaServer) -> std::io::Result<()> {
    let Some(request) = read_request(&mut socket).await? else {
        return Ok(());
    };
    let (mut peer, mut socket) = socket.into_split();
    let (method, target) = {
        let request_line = request.lines().next().unwrap_or_default();
        let mut parts = request_line.split_whitespace();
        (
            parts.next().unwrap_or_default().to_string(),
            parts.next().unwrap_or_default().to_string(),
        )
    };

    if method == "OPTIONS" {
        let response = "HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: GET, HEAD, OPTIONS\r\nAccess-Control-Allow-Headers: Range, If-None-Match\r\nAccess-Control-Max-Age: 86400\r\nConnection: close\r\n\r\n";
        return socket.write_all(response.as_bytes()).await;
    }
    if method != "GET" && method != "HEAD" {
        return respond_status(&mut socket, "405 Method Not Allowed", "method not allowed").await;
    }

    let token = target
        .strip_prefix("/media/")
        .and_then(|rest| rest.split('?').next())
        .unwrap_or_default();
    let (token, child) = token.split_once('/').unwrap_or((token, ""));
    let source = server.tokens.lock().ok().and_then(|tokens| {
        tokens
            .get(token)
            .filter(|entry| child.is_empty() || matches!(entry.source, MediaSource::Hls(_)))
            .map(|registered| {
                (
                    registered.source.clone(),
                    registered.buffer.clone(),
                    registered.counters.clone(),
                )
            })
    });
    let Some((source, buffer, counters)) = source else {
        return respond_status(&mut socket, "404 Not Found", "media not found").await;
    };

    // Each connection carries one request. Detect the webview abandoning it
    // even while the origin is stalled and no write can report a broken pipe.
    let serve = async {
        if method == "GET" {
            let identity = match &source {
                MediaSource::Mega(s) => Some((
                    s.file.size,
                    format!("\"mega-{}-{:x}\"", s.link.handle, s.file.size),
                    content_type_for_name(&s.file.name),
                )),
                MediaSource::Proton(s) => Some((
                    s.file.size,
                    format!("\"proton-{}-{:x}\"", s.file.uid, s.file.size),
                    s.file
                        .content_type
                        .as_deref()
                        .unwrap_or_else(|| content_type_for_name(&s.file.name)),
                )),
                // Remote responses also reuse partial hits in serve_remote.
                _ => None,
            };
            if let Some((size, etag, mime)) =
                identity.filter(|(size, _, mime)| *size > 0 && is_media_stream(mime))
            {
                if let RangeDecision::Ready(p) = prepare_range(&request, size, &etag) {
                    if let Some(slices) = server
                        .rewind
                        .for_registration(&buffer)
                        .lookup(p.start, p.end)
                    {
                        write_media_headers(
                            &mut socket,
                            p.status,
                            mime,
                            p.body_length,
                            &etag,
                            p.range,
                        )
                        .await?;
                        for (page, slice) in slices {
                            socket.write_all(&page[slice]).await?;
                        }
                        return Ok(());
                    }
                }
            }
        }
        let priority = server.priority();
        match source {
            MediaSource::Hls(stream) => {
                stream
                    .serve(socket, child, &method, &request, &server)
                    .await
            }
            MediaSource::File(path) => serve_file(socket, request, &method, path, priority).await,
            MediaSource::Mega(stream) => {
                serve_mega(socket, request, &method, stream, server, buffer).await
            }
            MediaSource::Proton(stream) => {
                serve_proton(socket, request, &method, stream, server, buffer).await
            }
            MediaSource::Remote(source, cache) => {
                serve_remote(socket, request, &method, source, server, buffer, cache).await
            }
        }
    };
    tokio::select! {
        // During rapid seeks prefer a queued disconnect over starting
        // another origin request or scheduling more speculative ranges.
        biased;
        _ = peer.read_u8() => Ok(()),
        result = stream_metrics::scope(counters,serve) => result,
    }
}

/// Audio and video streams count as playback. Images (thumbnails and cached
/// attachments) are background traffic and yield while a player is open.
fn is_media_stream(content_type: &str) -> bool {
    let content_type = content_type.to_ascii_lowercase();
    content_type.starts_with("video/") || content_type.starts_with("audio/")
}

/// Stop any read-ahead fetches that are still running after the client went
/// away or the stream failed.
fn abort_pending<T>(pending: &mut VecDeque<T>) {
    // Dropping the owned task handles cancels any pending reads.
    pending.clear();
}

struct Frame {
    bytes: Bytes,
    cached: bool,
}

type Parts = tokio::sync::mpsc::Sender<Frame>;
type Pipe<E> = (
    u64,
    u64,
    tokio::sync::mpsc::Receiver<Frame>,
    AbortOnDropHandle<Result<Duration, E>>,
);

async fn forward(parts: &Parts, mut data: Bytes, cached: bool) -> Result<(), ()> {
    while !data.is_empty() {
        let bytes = data.split_to(data.len().min(64 * 1024));
        parts.send(Frame { bytes, cached }).await.map_err(|_| ())?;
    }
    Ok(())
}

/// Clamp a chunk range to the last byte of the requested body.
fn chunk_end(end: u64, start: u64, len: u64) -> u64 {
    end.min(start.saturating_add(len.saturating_sub(1)))
}

type RangeJob<E, B = Vec<u8>> = (
    u64,
    u64,
    AbortOnDropHandle<Result<(B, std::time::Duration), E>>,
);

/// Schedule as many bounded ranges ahead as the adaptive target and the
/// read-ahead memory window allow.
#[allow(clippy::too_many_arguments)]
fn top_up_chunks<C, F, Fut, E>(
    pending: &mut VecDeque<Pipe<E>>,
    window: &mut ReadaheadWindow,
    controller: &BandwidthController,
    tuning: StreamingTuning,
    chunk: u64,
    end: u64,
    schedule_cursor: &mut u64,
    unscheduled: &mut u64,
    context: &C,
    fetch: F,
) where
    C: Clone + Send + 'static,
    F: Fn(C, u64, u64, Parts) -> Fut,
    Fut: std::future::Future<Output = Result<Duration, E>> + Send + 'static,
    E: Send + 'static,
{
    // Older sockets may still be required for demuxing. Serve their
    // outstanding bytes but stop competing with a seek for lookahead.
    if controller.superseded() && !pending.is_empty() {
        return;
    }
    let target = controller.target_inflight(tuning.max_inflight);
    while *unscheduled > 0 {
        let len = (*unscheduled).min(controller.range_bytes(chunk));
        let start = *schedule_cursor;
        let chunk_last = chunk_end(end, start, len);
        let len = chunk_last.saturating_sub(start).saturating_add(1);
        if len == 0 || !window.claim(len, target) {
            break;
        }
        // A fixed frame count throttles read-ahead when the transport
        // delivers small TLS records. The window already reserves the full
        // validated byte range. Limit additional tiny-frame overhead to
        // one queue entry per KiB, allocated lazily by tokio.
        let slots = len.div_ceil(1024).clamp(16, 16384) as usize;
        let (parts, receiver) = tokio::sync::mpsc::channel(slots);
        let handle = tokio::spawn(stream_metrics::inherit(fetch(
            context.clone(),
            start,
            chunk_last,
            parts,
        )));
        pending.push_back((start, len, receiver, AbortOnDropHandle::new(handle)));
        *schedule_cursor = chunk_last.saturating_add(1);
        *unscheduled = unscheduled.saturating_sub(len);
    }
}

/// Drain prefetched ranges in order and write them to the player socket.
#[allow(clippy::too_many_arguments)]
async fn drive_prefetch<C, F, Fut, E>(
    socket: &mut OwnedWriteHalf,
    pending: &mut VecDeque<Pipe<E>>,
    window: &mut ReadaheadWindow,
    controller: &mut BandwidthController,
    tuning: StreamingTuning,
    chunk: u64,
    end: u64,
    schedule_cursor: &mut u64,
    unscheduled: &mut u64,
    context: &C,
    recording: Option<(&PlaybackCache, &LocalMediaServer)>,
    history: Option<&rewind::History>,
    fetch: F,
) -> std::io::Result<()>
where
    C: Clone + Send + 'static,
    F: Fn(C, u64, u64, Parts) -> Fut,
    Fut: std::future::Future<Output = Result<Duration, E>> + Send + 'static,
    E: std::fmt::Display + Send + 'static,
{
    loop {
        if pending.is_empty() && *unscheduled > 0 {
            window.ensure_slot().await;
        }
        top_up_chunks(
            pending,
            window,
            controller,
            tuning,
            chunk,
            end,
            schedule_cursor,
            unscheduled,
            context,
            &fetch,
        );
        let Some((start, len, mut parts, handle)) = pending.pop_front() else {
            break;
        };
        let mut written = 0;
        let mut drain = Duration::ZERO;
        let mut fetched = 0;
        while let Some(Frame { bytes, cached }) = parts.recv().await {
            if written + bytes.len() as u64 > len {
                return Err(std::io::Error::other("oversized provider range"));
            }
            let began = Instant::now();
            socket.write_all(&bytes).await?;
            drain += began.elapsed();
            if !cached {
                fetched += bytes.len() as u64;
                if let Some(history) = history {
                    history.record(start + written, &bytes);
                }
                if let Some((cache, server)) = recording {
                    cache.record_range(server, history, start + written, &bytes);
                }
            }
            written += bytes.len() as u64;
        }
        let outcome = handle.await;
        window.completed(len);
        match outcome {
            Ok(Ok(elapsed)) => {
                if written != len {
                    tracing::warn!(
                        expected = len,
                        received = written,
                        "media provider returned a short range"
                    );
                    abort_pending(pending);
                    break;
                }
                controller.observe_fetch(fetched, elapsed);
                controller.observe_playback(len, drain);
            }
            Ok(Err(error)) => {
                tracing::warn!(%error, start, "media provider range failed while prefetching");
                abort_pending(pending);
                break;
            }
            Err(error) => {
                tracing::warn!(%error, start, "media provider range task failed");
                abort_pending(pending);
                break;
            }
        }
    }
    Ok(())
}

struct PreparedRange {
    status: &'static str,
    start: u64,
    end: u64,
    body_length: u64,
    range: Option<(u64, u64, u64)>,
}

enum RangeDecision {
    NotModified,
    Unsatisfiable,
    Ready(PreparedRange),
}

fn prepare_range(request: &str, length: u64, etag: &str) -> RangeDecision {
    if is_not_modified(request, etag) {
        return RangeDecision::NotModified;
    }
    let range = match parse_range(request, length) {
        ByteRange::Absent => None,
        ByteRange::Satisfiable(start, end) => Some((start, end)),
        ByteRange::Unsatisfiable => return RangeDecision::Unsatisfiable,
    };
    let (status, start, end) = match range {
        Some((start, end)) => ("206 Partial Content", start, end),
        None => ("200 OK", 0, length.saturating_sub(1)),
    };
    let body_length = if length == 0 {
        0
    } else {
        end.saturating_sub(start).saturating_add(1)
    };
    RangeDecision::Ready(PreparedRange {
        status,
        start,
        end,
        body_length,
        range: (length > 0).then_some((start, end, length)),
    })
}

async fn serve_file(
    mut socket: OwnedWriteHalf,
    request: String,
    method: &str,
    path: Arc<PathBuf>,
    priority: Arc<PlaybackPriority>,
) -> std::io::Result<()> {
    let mut file = match File::open(path.as_path()).await {
        Ok(file) => file,
        Err(_) => return respond_status(&mut socket, "404 Not Found", "media not found").await,
    };
    let metadata = file.metadata().await?;
    let length = metadata.len();
    let modified = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_secs())
        .unwrap_or(0);
    let etag = format!("\"{length:x}-{modified:x}\"");
    let prepared = match prepare_range(&request, length, &etag) {
        RangeDecision::NotModified => {
            return respond_not_modified(&mut socket, &etag).await;
        }
        RangeDecision::Unsatisfiable => {
            return respond_range_not_satisfiable(&mut socket, length).await;
        }
        RangeDecision::Ready(prepared) => prepared,
    };
    let content_type = content_type(&path);
    write_media_headers(
        &mut socket,
        prepared.status,
        content_type,
        prepared.body_length,
        &etag,
        prepared.range,
    )
    .await?;

    if method == "GET" && prepared.body_length > 0 {
        let _lease = is_media_stream(content_type).then(|| priority.begin());
        file.seek(SeekFrom::Start(prepared.start)).await?;
        let mut limited = file.take(prepared.body_length);
        tokio::io::copy(&mut limited, &mut socket).await?;
    }
    Ok(())
}

/// Pipe decrypted bytes in order, resuming one interrupted range from
/// the first byte that has not been passed to the decoder.
async fn read_mega_range(
    stream: Arc<crate::infra::providers::mega::MegaStream>,
    mut start: u64,
    end: u64,
    parts: Parts,
) -> AppResult<Duration> {
    let began = Instant::now();
    for attempt in 0..=1 {
        let mut reader = stream.open(start, end).await?;
        loop {
            match reader.next_chunk().await {
                Ok(Some(chunk)) => {
                    start += chunk.len() as u64;
                    forward(&parts, chunk.into(), false)
                        .await
                        .map_err(|_| AppError::Cancelled)?;
                }
                Ok(None) => return Ok(began.elapsed()),
                Err(_) if attempt == 0 => break,
                Err(error) => return Err(error),
            }
        }
    }
    Err(AppError::Unavailable("MEGA range unavailable".into()))
}

async fn serve_mega(
    mut socket: OwnedWriteHalf,
    request: String,
    method: &str,
    stream: Arc<crate::infra::providers::mega::MegaStream>,
    server: LocalMediaServer,
    buffer: Arc<PlaybackBuffer>,
) -> std::io::Result<()> {
    let length = stream.file.size;
    let etag = format!("\"mega-{}-{length:x}\"", stream.link.handle);
    let prepared = match prepare_range(&request, length, &etag) {
        RangeDecision::NotModified => {
            return respond_not_modified(&mut socket, &etag).await;
        }
        RangeDecision::Unsatisfiable => {
            return respond_range_not_satisfiable(&mut socket, length).await;
        }
        RangeDecision::Ready(prepared) => prepared,
    };
    let tuning = StreamingTuning::current();
    let chunk = if prepared.start > 0 {
        tuning.chunk_bytes.min(2 * MIB)
    } else {
        tuning.chunk_bytes
    };
    let content_type = content_type_for_name(&stream.file.name);
    let has_body = method == "GET" && prepared.body_length > 0;

    // Open the first bounded upstream range before writing headers so an
    // expired link or MEGA error still produces a real HTTP error instead of a
    // truncated 200. Following ranges are prefetched in parallel while this
    // one is delivered.
    let _lease = (has_body && is_media_stream(content_type)).then(|| server.priority.begin());
    let mut controller = BandwidthController::for_range(
        buffer.clone(),
        if has_body { prepared.body_length } else { 0 },
    );
    let mut reader = if has_body {
        let first_end = chunk_end(prepared.end, prepared.start, chunk);
        match stream.open(prepared.start, first_end).await {
            Ok(reader) => Some(reader),
            Err(error) => {
                tracing::warn!(%error, "could not open MEGA media range");
                return respond_status(&mut socket, "502 Bad Gateway", "MEGA media is unavailable")
                    .await;
            }
        }
    } else {
        None
    };

    write_media_headers(
        &mut socket,
        prepared.status,
        content_type,
        prepared.body_length,
        &etag,
        prepared.range,
    )
    .await?;

    let Some(reader) = reader.as_mut() else {
        return Ok(());
    };

    let first_len = prepared.body_length.min(chunk);
    let history = server.rewind.for_registration(&buffer);
    let mut window = ReadaheadWindow::new(tuning).sharing(&server.budget);
    let mut pending = VecDeque::new();
    let mut schedule_cursor = prepared.start.saturating_add(first_len);
    let mut unscheduled = prepared.body_length.saturating_sub(first_len);

    let first_began = Instant::now();
    let threshold = prefetch_threshold(prepared.start);
    let mut first_written = 0u64;
    let mut resumed = false;
    loop {
        match reader.next_chunk().await {
            Ok(Some(data)) => {
                if let Err(error) = socket.write_all(&data).await {
                    abort_pending(&mut pending);
                    return Err(error);
                }
                history.record(prepared.start + first_written, &data);
                let before = first_written;
                first_written += data.len() as u64;
                if before < threshold && first_written >= threshold {
                    top_up_chunks(
                        &mut pending,
                        &mut window,
                        &controller,
                        tuning,
                        chunk,
                        prepared.end,
                        &mut schedule_cursor,
                        &mut unscheduled,
                        &stream,
                        read_mega_range,
                    );
                }
            }
            Ok(None) => break,
            Err(_) if !resumed && first_written < first_len => {
                resumed = true;
                match stream
                    .open(
                        prepared.start + first_written,
                        prepared.start + first_len - 1,
                    )
                    .await
                {
                    Ok(next) => *reader = next,
                    Err(_) => return Ok(()),
                }
            }
            Err(error) => {
                tracing::warn!(%error, "MEGA media stream ended early");
                abort_pending(&mut pending);
                return Ok(());
            }
        }
    }
    if first_written > 0 {
        controller.observe_playback(first_written, first_began.elapsed());
    }
    if first_written < first_len {
        abort_pending(&mut pending);
        return Ok(());
    }

    drive_prefetch(
        &mut socket,
        &mut pending,
        &mut window,
        &mut controller,
        tuning,
        chunk,
        prepared.end,
        &mut schedule_cursor,
        &mut unscheduled,
        &stream,
        None,
        Some(&history),
        read_mega_range,
    )
    .await
}

async fn serve_proton(
    mut socket: OwnedWriteHalf,
    request: String,
    method: &str,
    stream: Arc<crate::infra::providers::proton::ProtonStream>,
    server: LocalMediaServer,
    buffer: Arc<PlaybackBuffer>,
) -> std::io::Result<()> {
    let length = stream.file.size;
    let etag = format!("\"proton-{}-{length:x}\"", stream.file.uid);
    let prepared = match prepare_range(&request, length, &etag) {
        RangeDecision::NotModified => {
            return respond_not_modified(&mut socket, &etag).await;
        }
        RangeDecision::Unsatisfiable => {
            return respond_range_not_satisfiable(&mut socket, length).await;
        }
        RangeDecision::Ready(prepared) => prepared,
    };
    let content_type = stream
        .file
        .content_type
        .as_deref()
        .unwrap_or_else(|| content_type_for_name(&stream.file.name));
    // Never let a shared file masquerade as a web page on the loopback origin.
    let content_type = if matches!(content_type, "text/html" | "application/xhtml+xml") {
        "application/octet-stream"
    } else {
        content_type
    };

    let start = prepared.start;
    let end = prepared.end;
    let body_length = prepared.body_length;

    // Open the pinned revision before writing headers so an expired share is
    // reported as a real HTTP error instead of a truncated 200.
    let has_body = method == "GET" && body_length > 0;
    let _lease = (has_body && is_media_stream(content_type)).then(|| server.priority.begin());
    let mut controller = BandwidthController::for_range(
        buffer.clone(),
        if has_body { prepared.body_length } else { 0 },
    );
    let reader = if has_body {
        match stream.reader().await {
            Ok(reader) => Some(reader),
            Err(error) => {
                tracing::warn!(%error, "could not open Proton Drive media");
                return respond_status(
                    &mut socket,
                    "502 Bad Gateway",
                    "Proton Drive media is unavailable",
                )
                .await;
            }
        }
    } else {
        None
    };

    write_media_headers(
        &mut socket,
        prepared.status,
        content_type,
        body_length,
        &etag,
        prepared.range,
    )
    .await?;

    let Some(reader) = reader else {
        return Ok(());
    };

    // Read whole Proton blocks. `RevisionReader::read_at` decrypts every block
    // that overlaps the requested range but does not cache them, so asking for
    // arbitrary 1 MiB slices would fetch the same 4 MiB block repeatedly.
    // Aligning each read to whole blocks fetches each one exactly once, and
    // grouping several blocks per call lets the SDK download and decrypt those
    // blocks concurrently (`buffered(MAX_CONCURRENT_BLOCK_DOWNLOADS)`).
    let block_sizes = reader.block_sizes();
    let mut offsets = Vec::with_capacity(block_sizes.len().saturating_add(1));
    let mut total = 0u64;
    offsets.push(0);
    for size in block_sizes {
        total = total.saturating_add(*size);
        offsets.push(total);
    }
    // A short seek must not pull in later blocks outside the requested range.
    let block_count = offsets[..block_sizes.len()].partition_point(|&offset| offset <= end);
    let mut next_block = 0usize;
    while next_block < block_count && offsets[next_block + 1] <= start {
        next_block += 1;
    }
    if next_block >= block_count {
        return Ok(());
    }

    let tuning = StreamingTuning::current();
    let blocks_per_group = proton_blocks_per_group(tuning);
    let mut window = ReadaheadWindow::new(tuning).sharing(&server.budget);
    let history = server.rewind.for_registration(&buffer);
    let mut pending: VecDeque<RangeJob<AppError, Arc<Vec<u8>>>> = VecDeque::new();
    let mut cursor = start;
    let stream_end = end.saturating_add(1);
    let mut first_group = true;

    while cursor < stream_end {
        // Give the first block exclusive use of the SDK's decryption slots.
        let target = if first_group {
            1
        } else {
            controller.target_inflight(tuning.max_inflight)
        };
        if pending.is_empty() {
            window.ensure_slot().await;
        }
        while next_block < block_count {
            let group_start = offsets[next_block];
            if group_start >= stream_end {
                break;
            }
            let remaining_blocks = block_count - next_block;
            let count = proton_group_size(
                first_group || controller.superseded(),
                remaining_blocks,
                blocks_per_group,
            );
            let group_len = offsets[next_block + count].saturating_sub(group_start);
            if group_len == 0 || !window.claim(group_len, target) {
                break;
            }
            let fetch_stream = stream.clone();
            let startup = server.proton_startup.clone();
            let revision = reader.clone();
            let handle = tokio::spawn(stream_metrics::inherit(async move {
                let began = Instant::now();
                startup_block::read(&startup, &revision, group_start, group_len, async {
                    let bytes = fetch_stream.read_at(group_start, group_len).await?;
                    stream_metrics::received(bytes.len());
                    Ok(bytes)
                })
                .await
                .map(|bytes| (bytes, began.elapsed()))
            }));

            pending.push_back((group_start, group_len, AbortOnDropHandle::new(handle)));
            next_block += count;
            first_group = false;
        }
        let Some((group_start, group_len, handle)) = pending.pop_front() else {
            break;
        };
        let outcome = handle.await;
        window.completed(group_len);
        match outcome {
            Ok(Ok((chunk, elapsed))) => {
                // An in-memory probe hit is not a bandwidth measurement.
                if group_start != 0 || group_len > 4 * MIB {
                    controller.observe_fetch(chunk.len() as u64, elapsed);
                }
                let group_last = group_last(stream_end, group_start, group_len);
                let from = cursor.saturating_sub(group_start) as usize;
                let to = group_last.saturating_sub(group_start) as usize;
                if chunk.len() < to {
                    tracing::warn!(
                        expected = to,
                        received = chunk.len(),
                        "Proton Drive returned a short block"
                    );
                    abort_pending(&mut pending);
                    break;
                }
                if from < to {
                    let began = Instant::now();
                    if let Err(error) = socket.write_all(&chunk[from..to]).await {
                        abort_pending(&mut pending);
                        return Err(error);
                    }
                    controller.observe_playback((to - from) as u64, began.elapsed());
                    history.record(cursor, &chunk[from..to]);
                    cursor = group_start.saturating_add(to as u64);
                } else {
                    cursor = cursor.max(group_last);
                }
            }
            Ok(Err(error)) => {
                tracing::warn!(%error, "Proton Drive media stream ended early");
                abort_pending(&mut pending);
                break;
            }
            Err(error) => {
                tracing::warn!(%error, "Proton Drive block task failed");
                abort_pending(&mut pending);
                break;
            }
        }
    }
    Ok(())
}

fn group_last(stream_end: u64, group_start: u64, group_len: u64) -> u64 {
    group_start.saturating_add(group_len).min(stream_end)
}

/// The first read stays one block so playback starts without waiting for a
/// whole group. Following reads cover several whole blocks so the SDK's
/// `RevisionReader::read_at` downloads and decrypts them concurrently, bounded
/// by the platform's read-ahead memory budget.
fn proton_blocks_per_group(tuning: StreamingTuning) -> usize {
    if tuning.max_buffer_bytes <= 8 * MIB {
        2
    } else {
        4
    }
}

fn proton_group_size(first_group: bool, remaining_blocks: usize, blocks_per_group: usize) -> usize {
    if first_group || remaining_blocks == 0 {
        1
    } else {
        blocks_per_group.max(1).min(remaining_blocks)
    }
}

pub(crate) enum RemoteOpenError {
    Unavailable,
    Timeout,
}

/// Open one bounded upstream range.
///
/// Providers such as Google Drive answer a request that spans the entire file
/// with an HTML quota page while bounded ranges still return the media, so
/// every upstream request stays smaller than the whole file.
async fn open_remote_range(
    source: &RemoteSource,
    start: u64,
    end: u64,
) -> Result<reqwest::Response, RemoteOpenError> {
    let mut upstream = source
        .client
        .get(&source.url)
        .header(reqwest::header::RANGE, format!("bytes={start}-{end}"))
        .header(reqwest::header::ACCEPT_ENCODING, "identity");
    for (name, value) in &source.headers {
        upstream = upstream.header(name, value);
    }
    match tokio::time::timeout(Duration::from_secs(30), upstream.send()).await {
        Ok(Ok(response)) => Ok(response),
        Ok(Err(error)) => {
            // Raw reqwest errors embed the full request URL, which can carry
            // an expiring provider signature. Log the sanitized form only.
            tracing::warn!(
                error = %crate::shared::security::network_error_message(&error),
                "remote media request failed"
            );
            Err(RemoteOpenError::Unavailable)
        }
        Err(_) => Err(RemoteOpenError::Timeout),
    }
}

/// Validate a partial upstream response against the requested range and return
/// where its body starts. A provider that answers with a different window would
/// otherwise hand corrupt bytes to the media decoder.
fn upstream_range_start(
    response: &reqwest::Response,
    length: u64,
    start: u64,
    end: u64,
) -> Option<u64> {
    let Some((upstream_start, upstream_end, upstream_total)) = response
        .headers()
        .get(reqwest::header::CONTENT_RANGE)
        .and_then(|value| value.to_str().ok())
        .and_then(parse_content_range)
    else {
        tracing::warn!("remote media provider returned an invalid range");
        return None;
    };
    if upstream_total != length || upstream_start > start || upstream_end < end {
        tracing::warn!(
            upstream_start,
            upstream_end,
            upstream_total,
            requested_start = start,
            requested_end = end,
            expected_length = length,
            "remote media provider returned a mismatched range"
        );
        return None;
    }
    Some(upstream_start)
}

/// Why a prefetched upstream range could not be delivered.
pub(crate) enum RemoteChunkError {
    Open(RemoteOpenError),
    Status(reqwest::StatusCode),
    Html,
    Quota,
    Mismatch,
    Changed,
    Body,
}

impl std::fmt::Display for RemoteChunkError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Open(RemoteOpenError::Timeout) => write!(f, "the media provider timed out"),
            Self::Open(RemoteOpenError::Unavailable) => {
                write!(f, "the media provider is unavailable")
            }
            Self::Status(status) => {
                write!(f, "the media provider answered HTTP {}", status.as_u16())
            }
            Self::Html => write!(f, "the media provider returned a web page"),
            Self::Quota => write!(f, "the media provider's download quota is exceeded"),
            Self::Mismatch => write!(f, "the media provider returned a mismatched range"),
            Self::Changed => write!(f, "the media provider file changed during playback"),
            Self::Body => write!(f, "the media provider stream ended early"),
        }
    }
}

/// Read a bounded HTML error page far enough to tell a provider quota notice
/// apart from a login, expired-link or virus-scan page.
async fn html_body_is_quota(response: &mut reqwest::Response) -> bool {
    let mut body = Vec::new();
    let deadline = Instant::now() + Duration::from_secs(5);
    while body.len() < 32 * 1024 {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break;
        }
        match tokio::time::timeout(remaining, response.chunk()).await {
            Ok(Ok(Some(chunk))) => body.extend_from_slice(&chunk),
            _ => break,
        }
    }
    crate::infra::providers::remote::is_quota_page(&String::from_utf8_lossy(&body))
}

async fn serve_remote(
    mut socket: OwnedWriteHalf,
    request: String,
    method: &str,
    session: Arc<RemoteSession>,
    server: LocalMediaServer,
    buffer: Arc<PlaybackBuffer>,
    cache: Option<PlaybackCache>,
) -> std::io::Result<()> {
    let source = session.original.clone();
    let length = source.size;
    let etag = source.etag.as_str();
    let prepared = match prepare_range(&request, length, etag) {
        RangeDecision::NotModified => {
            return respond_not_modified(&mut socket, etag).await;
        }
        RangeDecision::Unsatisfiable => {
            return respond_range_not_satisfiable(&mut socket, length).await;
        }
        RangeDecision::Ready(prepared) => prepared,
    };
    let start = prepared.start;
    let end = prepared.end;
    let body_length = prepared.body_length;

    // HEAD is answered from the metadata probe, so opening the player never
    // waits on the provider twice.
    if method == "HEAD" {
        return write_media_headers(
            &mut socket,
            prepared.status,
            &source.content_type,
            body_length,
            etag,
            prepared.range,
        )
        .await;
    }
    if body_length == 0 {
        return write_media_headers(
            &mut socket,
            prepared.status,
            &source.content_type,
            body_length,
            etag,
            prepared.range,
        )
        .await;
    }

    let _lease = is_media_stream(&source.content_type).then(|| server.priority.begin());
    let history = server.rewind.for_registration(&buffer);
    let media = cache.is_some() || is_media_stream(&source.content_type);
    let prefix = server
        .probe
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .rev()
        .filter(|p| {
            p.source.ptr_eq(&Arc::downgrade(&source))
                && p.saved.elapsed() < Duration::from_secs(30)
                && start >= p.start
                && start - p.start < p.bytes.len() as u64
        })
        .map(|p| (p.bytes.clone(), (start - p.start) as usize))
        .max_by_key(|(bytes, offset)| bytes.len() - offset);
    // An open-ended seek often starts inside the rolling history but
    // extends well past it. Chain any primed bytes with contiguous pages,
    // and request only the suffix. Never cross a gap or another registration.
    let probe = prefix.as_ref().map(|(bytes, offset)| {
        let n = ((bytes.len() - offset) as u64).min(body_length) as usize;
        &bytes[*offset..*offset + n]
    });
    let after_probe = start + probe.map_or(0, |slice| slice.len() as u64);
    let (cursor, pages) = if media {
        history.prefix(after_probe, end)
    } else {
        (after_probe, Vec::new())
    };
    let write_prefix = async |socket: &mut OwnedWriteHalf| -> std::io::Result<()> {
        if let Some(slice) = probe {
            if let Some(writer) = &cache {
                history.record(start, slice);
                writer.record_range(&server, Some(&history), start, slice);
            }
            socket.write_all(slice).await?;
        }
        for (page, range) in pages {
            socket.write_all(&page[range]).await?;
        }
        Ok(())
    };
    if cursor > end {
        write_media_headers(
            &mut socket,
            prepared.status,
            &source.content_type,
            body_length,
            etag,
            prepared.range,
        )
        .await?;
        return write_prefix(&mut socket).await;
    }
    if let Some(writer) = &cache {
        if let Some(file) = writer.replay(start, end).await {
            write_media_headers(
                &mut socket,
                prepared.status,
                &source.content_type,
                body_length,
                etag,
                prepared.range,
            )
            .await?;
            tokio::io::copy(&mut file.take(body_length), &mut socket).await?;
            return Ok(());
        }
    }
    if let Some(cursor) = Sequential::take(&server.sequential, &source, start, end) {
        write_media_headers(
            &mut socket,
            prepared.status,
            &source.content_type,
            body_length,
            etag,
            prepared.range,
        )
        .await?;
        return cursor
            .serve(&mut socket, &server, cache.as_ref(), start, end)
            .await;
    }
    // AVFoundation probes overlapping portions of the final movie index.
    // Share one bounded window per server, keyed by this exact source. A
    // provider that cannot serve the window still gets the exact request.
    const TAIL: u64 = 256 * 1024;
    if cursor == start && length > TAIL && start >= length - TAIL && media {
        let base = length - TAIL;
        let fetch = async {
            session
                .read_range(base, length - 1, cache.as_ref())
                .await
                .map_err(|error| match error {
                    // Hosts can ignore or constrain broad ranges. Only then
                    // retry the original exact window. Never retry a missing
                    // file, quota response or changed representation.
                    RemoteChunkError::Status(
                        reqwest::StatusCode::OK | reqwest::StatusCode::RANGE_NOT_SATISFIABLE,
                    )
                    | RemoteChunkError::Mismatch => AppError::Network(error.to_string()),
                    _ => AppError::Unavailable(error.to_string()),
                })
        };
        let tail = startup_block::read(&server.remote_tail, &source, 0, TAIL, fetch).await;
        if let Err(AppError::Unavailable(message)) = &tail {
            return respond_status(&mut socket, "502 Bad Gateway", message).await;
        }
        if let Ok(bytes) = tail {
            write_media_headers(
                &mut socket,
                prepared.status,
                &source.content_type,
                body_length,
                etag,
                prepared.range,
            )
            .await?;
            let slice = &bytes[(start - base) as usize..=(end - base) as usize];
            if let Some(writer) = &cache {
                history.record(start, slice);
                writer.record_range(&server, Some(&history), start, slice);
            }
            return socket.write_all(slice).await;
        }
    }
    let recording = cache.as_ref().map(|writer| (writer, &server));
    let tuning = StreamingTuning::current();
    // Keep every upstream request bounded (desktop matches REMOTE_CHUNK_BYTES).
    let chunk = tuning.chunk_bytes.min(if start > 0 {
        2 * MIB
    } else {
        REMOTE_CHUNK_BYTES
    });
    let upstream_end = |cursor: u64| end.min(cursor.saturating_add(chunk - 1));
    // Skip cached bytes only on validated 206 responses. A 200 still
    // follows the original sequential path from the requested offset.
    let mut controller = BandwidthController::for_range(buffer, body_length);
    let opened = match session
        .open(cursor, upstream_end(cursor), true, cache.as_ref())
        .await
    {
        Ok(opened) => opened,
        Err(RemoteChunkError::Open(RemoteOpenError::Timeout)) => {
            return respond_status(
                &mut socket,
                "504 Gateway Timeout",
                "media provider timed out",
            )
            .await;
        }
        Err(RemoteChunkError::Status(reqwest::StatusCode::RANGE_NOT_SATISFIABLE)) => {
            return respond_range_not_satisfiable(&mut socket, length).await
        }
        Err(error) => {
            return respond_status(&mut socket, "502 Bad Gateway", &error.to_string()).await
        }
    };
    write_media_headers(
        &mut socket,
        prepared.status,
        &source.content_type,
        body_length,
        etag,
        prepared.range,
    )
    .await?;

    let mut body = match opened {
        Opened::Sequential(response) => {
            stream_metrics::issue(200);
            if let Some(writer) = &cache {
                writer.sequential();
            }
            return Sequential::new(&source, response, history)
                .serve(&mut socket, &server, cache.as_ref(), start, end)
                .await;
        }
        Opened::Range(body) => body,
    };
    let fetch_context = (session.clone(), cache.clone());
    write_prefix(&mut socket).await?;
    let start = cursor;
    let body_length = end - start + 1;
    let first_len = body.remaining();
    let mut window = ReadaheadWindow::new(tuning).sharing(&server.budget);
    let mut pending: VecDeque<Pipe<RemoteChunkError>> = VecDeque::new();
    let mut schedule_cursor = start.saturating_add(first_len);
    let mut unscheduled = body_length.saturating_sub(first_len);

    let first_began = Instant::now();
    let mut probe = (media && !body.cached()).then(Vec::new);
    let threshold = prefetch_threshold(prepared.start);
    let mut first_written = 0;
    loop {
        match body.next(&session).await {
            Ok(Some(data)) => {
                socket.write_all(&data).await?;
                let offset = start + first_written;
                if !body.cached() {
                    if media {
                        history.record(offset, &data);
                    }
                    if let Some(writer) = &cache {
                        writer.record_range(&server, Some(&history), offset, &data);
                    }
                }
                if let Some(probe) = probe.as_mut() {
                    let keep = data.len().min(PROBE_LIMIT as usize - probe.len());
                    probe.extend_from_slice(&data[..keep]);
                }
                let before = first_written;
                first_written += data.len() as u64;
                if before < threshold && first_written >= threshold {
                    top_up_chunks(
                        &mut pending,
                        &mut window,
                        &controller,
                        tuning,
                        chunk,
                        end,
                        &mut schedule_cursor,
                        &mut unscheduled,
                        &fetch_context,
                        pipe_remote,
                    );
                }
            }
            Ok(None) => break,
            Err(error) => {
                tracing::warn!(%error,"provider range interrupted");
                break;
            }
        }
    }
    if let Some(bytes) = probe.filter(|v| !v.is_empty() && first_written == first_len) {
        server.remember_range(&source, start, bytes);
    }
    if first_written > 0 {
        controller.observe_playback(first_written, first_began.elapsed());
    }
    if first_written < first_len {
        abort_pending(&mut pending);
        return Ok(());
    }

    drive_prefetch(
        &mut socket,
        &mut pending,
        &mut window,
        &mut controller,
        tuning,
        chunk,
        end,
        &mut schedule_cursor,
        &mut unscheduled,
        &fetch_context,
        recording,
        media.then_some(&history),
        pipe_remote,
    )
    .await
}

fn safe_header_value<'a>(value: &'a str, fallback: &'a str) -> &'a str {
    if value.is_empty()
        || value.len() > 512
        || value.bytes().any(|byte| byte < 0x20 || byte == 0x7f)
    {
        fallback
    } else {
        value
    }
}

async fn respond_not_modified(socket: &mut OwnedWriteHalf, etag: &str) -> std::io::Result<()> {
    let etag = safe_header_value(etag, "\"media\"");
    let response = format!(
        "HTTP/1.1 304 Not Modified\r\nETag: {etag}\r\nCache-Control: public, max-age=31536000, immutable\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n"
    );
    socket.write_all(response.as_bytes()).await
}

async fn respond_range_not_satisfiable(
    socket: &mut OwnedWriteHalf,
    length: u64,
) -> std::io::Result<()> {
    let response = format!(
        "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{length}\r\nContent-Length: 0\r\nAccept-Ranges: bytes\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n"
    );
    socket.write_all(response.as_bytes()).await
}

async fn write_media_headers(
    socket: &mut (impl tokio::io::AsyncWrite + Unpin),
    status: &str,
    content_type: &str,
    body_length: u64,
    etag: &str,
    range: Option<(u64, u64, u64)>,
) -> std::io::Result<()> {
    let content_type = safe_header_value(content_type, "application/octet-stream");
    let etag = safe_header_value(etag, "\"media\"");
    let mut headers = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {body_length}\r\nAccept-Ranges: bytes\r\nCache-Control: public, max-age=31536000, immutable\r\nETag: {etag}\r\nContent-Disposition: inline\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Headers: Range, If-None-Match\r\nAccess-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges, ETag\r\nConnection: close\r\n"
    );
    if status.starts_with("206") {
        if let Some((start, end, length)) = range {
            headers.push_str(&format!("Content-Range: bytes {start}-{end}/{length}\r\n"));
        }
    }
    headers.push_str("\r\n");
    socket.write_all(headers.as_bytes()).await
}

async fn respond_status(
    socket: &mut OwnedWriteHalf,
    status: &str,
    message: &str,
) -> std::io::Result<()> {
    let body = message.as_bytes();
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n",
        body.len()
    );
    socket.write_all(response.as_bytes()).await?;
    socket.write_all(body).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vlc_accepts_only_live_media_tokens_on_the_current_listener() {
        let server = LocalMediaServer::test_instance();
        let url = server.url_for(Path::new("test.mkv"));
        assert!(server.owns_url(&url));
        for invalid in [
            "file:///tmp/test",
            "https://example.org/file",
            "http://127.0.0.1:0/media/invented",
            &format!("{url}?extra"),
            &format!("{url}/.."),
        ] {
            assert!(!server.owns_url(invalid));
        }
        *server.base_url.write().unwrap() = "http://127.0.0.1:1".into();
        assert!(!server.owns_url(&url));
    }

    #[test]
    fn rejects_control_characters_in_response_headers() {
        assert_eq!(
            safe_header_value("video/mp4\r\nX-Injected: 1", "application/octet-stream"),
            "application/octet-stream"
        );
        assert_eq!(
            safe_header_value("video/mp4", "application/octet-stream"),
            "video/mp4"
        );
        assert_eq!(safe_header_value("\"etag\"", "fallback"), "\"etag\"");
    }

    #[test]
    fn parses_byte_ranges() {
        assert!(matches!(
            parse_range("Range: bytes=10-19", 100),
            ByteRange::Satisfiable(10, 19)
        ));
        assert!(matches!(
            parse_range("Range: bytes=90-", 100),
            ByteRange::Satisfiable(90, 99)
        ));
        assert!(matches!(
            parse_range("Range: bytes=-10", 100),
            ByteRange::Satisfiable(90, 99)
        ));
        assert!(matches!(
            parse_range("Range: bytes=200-", 100),
            ByteRange::Unsatisfiable
        ));
        assert!(matches!(
            parse_range("Range: bytes=10-5", 100),
            ByteRange::Unsatisfiable
        ));
        assert!(matches!(
            parse_range("Accept: text/plain", 100),
            ByteRange::Absent
        ));
        assert!(matches!(
            parse_range("Range: bytes=0-", 0),
            ByteRange::Unsatisfiable
        ));
    }

    #[tokio::test]
    async fn retired_tokens_respect_handoff_live_reads_and_paused_views() {
        let server = LocalMediaServer::start().unwrap();
        let path = Path::new("cached.mp4");
        let url = server.url_for(path);
        let token = url.rsplit('/').next().unwrap();
        assert!(!server.retire_idle_file(path));
        server.tokens.lock().unwrap().get_mut(token).unwrap().at -= HANDOFF;
        server.set_active_media(std::slice::from_ref(&url)).unwrap();
        for _ in 0..MAX_REGISTERED_TOKENS {
            server.url_for(Path::new("thumbnail.jpg"));
        }
        assert!(!server.retire_idle_file(path));
        let read = server.tokens.lock().unwrap()[token].source.clone();
        server.set_active_media(&[]).unwrap();
        assert!(!server.retire_idle_file(path));
        drop(read);
        assert!(server.retire_idle_file(path));
        assert!(!server.tokens.lock().unwrap().contains_key(token));
        let unused = server.url_for(path);
        server
            .tokens
            .lock()
            .unwrap()
            .get_mut(unused.rsplit('/').next().unwrap())
            .unwrap()
            .at -= HANDOFF;
        assert!(server.retire_idle_file(path));
    }

    #[tokio::test]
    async fn serves_byte_ranges() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("clip.mp4");
        std::fs::write(&path, b"0123456789").unwrap();
        let server = LocalMediaServer::start().unwrap();
        let url = server.url_for(&path);
        let response = reqwest::Client::new()
            .get(url)
            .header(reqwest::header::RANGE, "bytes=2-5")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::PARTIAL_CONTENT);
        assert_eq!(
            response.headers()[reqwest::header::CONTENT_RANGE],
            "bytes 2-5/10"
        );
        assert_eq!(response.bytes().await.unwrap().as_ref(), b"2345");
    }

    #[tokio::test]
    async fn keeps_serving_after_an_empty_connection() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("clip.mp4");
        std::fs::write(&path, b"0123456789").unwrap();
        let server = LocalMediaServer::start().unwrap();
        let url = server.url_for(&path);
        let address = url.trim_start_matches("http://").split('/').next().unwrap();

        // A resume can leave a connection that is opened and closed before it
        // sends headers. It must not disturb the listener.
        let socket = tokio::net::TcpStream::connect(address).await.unwrap();
        drop(socket);

        let response = reqwest::Client::new().get(url).send().await.unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::OK);
        assert_eq!(response.bytes().await.unwrap().as_ref(), b"0123456789");
    }

    #[tokio::test]
    async fn restarts_a_dead_listener() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("clip.mp4");
        std::fs::write(&path, b"0123456789").unwrap();
        let server = LocalMediaServer::start().unwrap();
        let stale_url = server.url_for(&path);
        assert!(server.healthy());

        // A long mobile suspension can invalidate the app's socket while the
        // process survives. The stale URL is then unreachable.
        server.kill_listener();
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(!server.healthy());
        assert!(reqwest::Client::new().get(&stale_url).send().await.is_err());

        // Rebinding the listener recovers local serving without an app
        // restart, and freshly minted URLs work again.
        assert!(server.recover_listener().unwrap().is_some());
        assert!(server.recover_listener().unwrap().is_none());
        assert!(server.healthy());
        let fresh_url = server.url_for(&path);
        let response = reqwest::Client::new().get(fresh_url).send().await.unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::OK);
        assert_eq!(response.bytes().await.unwrap().as_ref(), b"0123456789");
    }

    #[tokio::test]
    async fn streams_a_decrypted_mega_range() {
        use wiremock::matchers::{header, method};
        use wiremock::{Mock, MockServer, ResponseTemplate};

        let plaintext = b"MEGA CTR test vector: 0123456789 abcdefghijklmnopqrstuvwxyz";
        let encrypted = [
            192u8, 163, 159, 129, 253, 24, 152, 202, 255, 50, 95, 185, 148, 213, 92, 16, 252, 64,
            172, 210, 211, 24, 55, 142, 141, 158, 118, 255, 64, 34, 114, 18, 56, 90, 250, 148, 188,
            98, 173, 143, 155, 52, 126, 19, 33, 186, 152, 245, 144, 57, 221, 28, 221, 248, 211,
            210, 160, 186, 157,
        ];
        let mock = MockServer::start().await;
        Mock::given(method("GET"))
            .and(header("range", "bytes=16-50"))
            .respond_with(
                ResponseTemplate::new(206)
                    .insert_header("Content-Range", "bytes 16-50/59")
                    .set_body_bytes(encrypted[16..51].to_vec()),
            )
            .mount(&mock)
            .await;

        let file = crate::infra::providers::mega::MegaFile {
            name: "clip.mp4".into(),
            size: plaintext.len() as u64,
            download_url: format!("{}/dl", mock.uri()),
            key: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
            nonce: [16, 17, 18, 19, 20, 21, 22, 23],
        };
        let link = crate::infra::providers::mega::MegaLink {
            handle: "testhandle".into(),
            key: "test".into(),
        };
        let server = LocalMediaServer::start().unwrap();
        let url = server.register_mega(crate::infra::providers::mega::MegaStream::new(
            reqwest::Client::new(),
            link,
            file,
        ));
        let response = reqwest::Client::new()
            .get(url)
            .header(reqwest::header::RANGE, "bytes=20-50")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::PARTIAL_CONTENT);
        assert_eq!(
            response.headers()[reqwest::header::CONTENT_RANGE],
            "bytes 20-50/59"
        );
        assert_eq!(response.bytes().await.unwrap().as_ref(), &plaintext[20..51]);
    }

    #[tokio::test]
    async fn supports_cache_validators() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("clip.mp4");
        std::fs::write(&path, b"0123456789").unwrap();
        let server = LocalMediaServer::start().unwrap();
        let url = server.url_for(&path);
        let client = reqwest::Client::new();
        let response = client.get(&url).send().await.unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::OK);
        let etag = response.headers()[reqwest::header::ETAG]
            .to_str()
            .unwrap()
            .to_string();
        assert!(response
            .headers()
            .contains_key(reqwest::header::CACHE_CONTROL));

        let cached = client
            .get(&url)
            .header(reqwest::header::IF_NONE_MATCH, &etag)
            .send()
            .await
            .unwrap();
        assert_eq!(cached.status(), reqwest::StatusCode::NOT_MODIFIED);

        let ranged = client
            .get(&url)
            .header(reqwest::header::RANGE, "bytes=0-3")
            .header(reqwest::header::IF_NONE_MATCH, &etag)
            .send()
            .await
            .unwrap();
        assert_eq!(ranged.status(), reqwest::StatusCode::PARTIAL_CONTENT);
        assert_eq!(ranged.bytes().await.unwrap().as_ref(), b"0123");
    }

    #[tokio::test]
    async fn read_ahead_is_not_truncated_to_the_probe_limit() {
        use wiremock::matchers::method;
        use wiremock::{Mock, MockServer, ResponseTemplate};
        let origin = MockServer::start().await;
        let size = PROBE_LIMIT + 1024;
        let data = vec![42; size as usize];
        Mock::given(method("GET"))
            .respond_with(
                ResponseTemplate::new(206)
                    .insert_header("Content-Range", format!("bytes 0-{}/{size}", size - 1))
                    .set_body_bytes(data.clone()),
            )
            .mount(&origin)
            .await;
        let source = Arc::new(RemoteSource {
            client: reqwest::Client::new(),
            url: origin.uri(),
            headers: vec![],
            size,
            content_type: "video/mp4".into(),
            etag: "test".into(),
        });
        let Ok(bytes) = RemoteSession::direct(source)
            .read_range(0, size - 1, None)
            .await
        else {
            panic!("read-ahead must return the entire range");
        };
        assert_eq!(bytes, data);
    }

    #[tokio::test]
    async fn primed_prefix_and_seek_ranges_are_reused_only_for_their_registration() {
        use wiremock::matchers::{header, method};
        use wiremock::{Mock, MockServer, ResponseTemplate};
        let origin = MockServer::start().await;
        let size = 4 * PROBE_LIMIT;
        let data: Vec<u8> = (0..size).map(|n| (n % 251) as u8).collect();
        for (start, end) in [
            (0, PROBE_LIMIT - 1),
            (PROBE_LIMIT, PROBE_LIMIT + 99),
            (16, 63),
        ] {
            Mock::given(method("GET"))
                .and(header("Range", format!("bytes={start}-{end}")))
                .respond_with(
                    ResponseTemplate::new(206)
                        .insert_header("Content-Range", format!("bytes {start}-{end}/{size}"))
                        .set_body_bytes(data[start as usize..=end as usize].to_vec()),
                )
                .expect(1)
                .mount(&origin)
                .await;
        }
        let server = LocalMediaServer::start().unwrap();
        let client = reqwest::Client::new();
        let register = || {
            server.register_remote(RemoteSource {
                client: client.clone(),
                url: origin.uri(),
                headers: vec![],
                size,
                content_type: "video/mp4".into(),
                etag: "test".into(),
            })
        };
        let url = register();
        server.prime(&url).await;
        assert_eq!(origin.received_requests().await.unwrap().len(), 1);
        for (token, start, end) in [
            (url.clone(), 0, PROBE_LIMIT + 99),
            (url.clone(), PROBE_LIMIT + 10, PROBE_LIMIT + 19),
            (url, 16, 63),
            (register(), 16, 63),
        ] {
            let response = client
                .get(token)
                .header("Range", format!("bytes={start}-{end}"))
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), 206);
            assert_eq!(
                response.headers()["Content-Range"],
                format!("bytes {start}-{end}/{size}")
            );
            assert_eq!(
                &response.bytes().await.unwrap()[..],
                &data[start as usize..=end as usize]
            );
        }
        assert_eq!(origin.received_requests().await.unwrap().len(), 3);
    }

    #[tokio::test]
    async fn overlapping_apple_tail_probes_share_one_provider_read() {
        use wiremock::matchers::method;
        use wiremock::{Mock, MockServer, ResponseTemplate};
        let origin = MockServer::start().await;
        let size = 404804720_u64;
        let first = size - 256 * 1024;
        let data: Vec<u8> = (first..size).map(|n| (n % 251) as u8).collect();
        Mock::given(method("GET"))
            .respond_with(
                ResponseTemplate::new(206)
                    .insert_header(
                        "Content-Range",
                        format!("bytes {first}-{}/{size}", size - 1),
                    )
                    .set_body_bytes(data.clone()),
            )
            .mount(&origin)
            .await;
        let server = LocalMediaServer::start().unwrap();
        let client = reqwest::Client::new();
        let url = server.register_remote(RemoteSource {
            client: client.clone(),
            url: origin.uri(),
            headers: vec![],
            size,
            content_type: "video/quicktime".into(),
            etag: "test".into(),
        });
        for (start, end) in [
            (404684800, size - 1),
            (404750336, size - 1),
            (404793348, size - 1),
            (404744182, 404750335),
        ] {
            let response = client
                .get(&url)
                .header("Range", format!("bytes={start}-{end}"))
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), 206);
            assert_eq!(
                response.headers()["Content-Range"],
                format!("bytes {start}-{end}/{size}")
            );
            assert_eq!(
                &response.bytes().await.unwrap()[..],
                &data[(start - first) as usize..=(end - first) as usize]
            );
        }
        assert_eq!(origin.received_requests().await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn proxies_a_remote_range() {
        use wiremock::matchers::{header, method};
        use wiremock::{Mock, MockServer, ResponseTemplate};

        let mock = MockServer::start().await;
        Mock::given(method("GET"))
            .and(header("range", "bytes=2-5"))
            .respond_with(
                ResponseTemplate::new(206)
                    .insert_header("Content-Range", "bytes 2-5/10")
                    .set_body_bytes(b"2345".to_vec()),
            )
            .mount(&mock)
            .await;
        let server = LocalMediaServer::start().unwrap();
        let url = server.register_remote(RemoteSource {
            client: reqwest::Client::new(),
            url: format!("{}/file", mock.uri()),
            headers: Vec::new(),
            size: 10,
            content_type: "video/mp4".into(),
            etag: "\"remote-test\"".into(),
        });
        let response = reqwest::Client::new()
            .get(&url)
            .header(reqwest::header::RANGE, "bytes=2-5")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::PARTIAL_CONTENT);
        assert_eq!(
            response.headers()[reqwest::header::CONTENT_RANGE],
            "bytes 2-5/10"
        );
        assert_eq!(
            response.headers()[reqwest::header::CONTENT_TYPE],
            "video/mp4"
        );
        assert_eq!(response.bytes().await.unwrap().as_ref(), b"2345");
        let replay = reqwest::Client::new()
            .get(url)
            .header(reqwest::header::RANGE, "bytes=3-4")
            .send()
            .await
            .unwrap();
        assert_eq!(replay.bytes().await.unwrap().as_ref(), b"34");
        assert_eq!(mock.received_requests().await.unwrap().len(), 1);
    }

    /// Google Drive answers a request for the whole file with its "quota
    /// exceeded" HTML page while bounded ranges still return the media. A
    /// webview that asks for `bytes=0-` must not lose playback to that page.
    #[tokio::test]
    async fn streams_a_whole_file_request_in_bounded_upstream_ranges() {
        use wiremock::matchers::method;
        use wiremock::{Mock, MockServer, Request, Respond, ResponseTemplate};

        struct RangedFile {
            body: Arc<Vec<u8>>,
        }

        impl Respond for RangedFile {
            fn respond(&self, request: &Request) -> ResponseTemplate {
                let total = self.body.len() as u64;
                let spec = request
                    .headers
                    .get("range")
                    .and_then(|value| value.to_str().ok())
                    .and_then(|value| value.strip_prefix("bytes="))
                    .unwrap_or_default();
                let (start, end) = spec.split_once('-').unwrap_or(("", ""));
                let start = start.parse::<u64>().unwrap_or(0);
                let end = end
                    .parse::<u64>()
                    .unwrap_or_else(|_| total.saturating_sub(1))
                    .min(total.saturating_sub(1));
                if start == 0 && end.saturating_add(1) >= total {
                    return ResponseTemplate::new(200)
                        .insert_header("Content-Type", "text/html; charset=utf-8")
                        .set_body_string("<html>quota exceeded</html>");
                }
                ResponseTemplate::new(206)
                    .insert_header("Content-Range", format!("bytes {start}-{end}/{total}"))
                    .set_body_bytes(self.body[start as usize..=end as usize].to_vec())
            }
        }

        let body: Arc<Vec<u8>> = Arc::new(
            (0..REMOTE_CHUNK_BYTES + 4096)
                .map(|index| (index % 251) as u8)
                .collect(),
        );
        let size = body.len() as u64;
        let mock = MockServer::start().await;
        Mock::given(method("GET"))
            .respond_with(RangedFile { body: body.clone() })
            .mount(&mock)
            .await;
        let server = LocalMediaServer::start().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("recording.mp4");
        let cache = PlaybackCache::start(path.clone(), size, size);
        let url = server.register_playback(
            RemoteSource {
                client: reqwest::Client::new(),
                url: format!("{}/file", mock.uri()),
                headers: Vec::new(),
                size,
                content_type: "video/mp4".into(),
                etag: "\"remote-test\"".into(),
            },
            Some(cache),
        );
        let response = reqwest::Client::new()
            .get(url)
            .header(reqwest::header::RANGE, "bytes=0-")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::PARTIAL_CONTENT);
        assert_eq!(
            response.headers()[reqwest::header::CONTENT_RANGE],
            format!("bytes 0-{}/{size}", size - 1)
        );
        let received = response.bytes().await.unwrap();
        assert_eq!(received.len() as u64, size);
        assert!(received.as_ref() == body.as_slice());
        tokio::time::timeout(Duration::from_secs(5), async {
            while !path.exists() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        assert!(tokio::fs::read(&path).await.unwrap() == *body);
        assert_eq!(mock.received_requests().await.unwrap().len(), 2);
    }

    #[tokio::test]
    async fn disconnect_releases_playback_while_origin_headers_are_pending() {
        use wiremock::{matchers::method, Mock, MockServer, ResponseTemplate};
        let origin = MockServer::start().await;
        Mock::given(method("GET"))
            .respond_with(ResponseTemplate::new(200).set_delay(Duration::from_secs(8)))
            .mount(&origin)
            .await;
        let server = LocalMediaServer::start().unwrap();
        let url = url::Url::parse(&server.register_remote(RemoteSource {
            client: reqwest::Client::new(),
            url: origin.uri(),
            headers: vec![],
            size: 10,
            content_type: "video/mp4".into(),
            etag: "test".into(),
        }))
        .unwrap();
        let mut peer = TcpStream::connect(("127.0.0.1", url.port().unwrap()))
            .await
            .unwrap();
        peer.write_all(
            format!("GET {} HTTP/1.1\r\nHost: localhost\r\n\r\n", url.path()).as_bytes(),
        )
        .await
        .unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            while !server.priority.is_active() {
                tokio::task::yield_now().await;
            }
            drop(peer);
            while server.priority.is_active() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("abandoned playback should release priority promptly");
    }

    #[tokio::test]
    async fn skips_upstream_body_when_a_provider_ignores_ranges() {
        use wiremock::matchers::method;
        use wiremock::{Mock, MockServer, ResponseTemplate};

        let mock = MockServer::start().await;
        Mock::given(method("GET"))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(b"0123456789".to_vec()))
            .mount(&mock)
            .await;
        let server = LocalMediaServer::start().unwrap();
        let url = server.register_remote(RemoteSource {
            client: reqwest::Client::new(),
            url: format!("{}/file", mock.uri()),
            headers: Vec::new(),
            size: 10,
            content_type: "video/mp4".into(),
            etag: "\"remote-test\"".into(),
        });
        let response = reqwest::Client::new()
            .get(&url)
            .header(reqwest::header::RANGE, "bytes=2-5")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::PARTIAL_CONTENT);
        assert_eq!(response.bytes().await.unwrap().as_ref(), b"2345");
        let again = reqwest::Client::new()
            .get(url)
            .header("Range", "bytes=3-4")
            .send()
            .await
            .unwrap();
        assert_eq!(again.bytes().await.unwrap().as_ref(), b"34");
        assert_eq!(mock.received_requests().await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn aligns_a_partial_response_that_starts_before_the_requested_range() {
        use wiremock::matchers::method;
        use wiremock::{Mock, MockServer, ResponseTemplate};

        let mock = MockServer::start().await;
        Mock::given(method("GET"))
            .respond_with(
                ResponseTemplate::new(206)
                    .insert_header("Content-Range", "bytes 0-9/10")
                    .set_body_bytes(b"0123456789".to_vec()),
            )
            .mount(&mock)
            .await;
        let server = LocalMediaServer::start().unwrap();
        let url = server.register_remote(RemoteSource {
            client: reqwest::Client::new(),
            url: format!("{}/file", mock.uri()),
            headers: Vec::new(),
            size: 10,
            content_type: "video/mp4".into(),
            etag: "\"remote-test\"".into(),
        });
        let response = reqwest::Client::new()
            .get(url)
            .header(reqwest::header::RANGE, "bytes=2-5")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::PARTIAL_CONTENT);
        assert_eq!(response.bytes().await.unwrap().as_ref(), b"2345");
    }

    #[tokio::test]
    async fn prioritizes_startup_before_opening_following_ranges() {
        let origin = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let server = LocalMediaServer::start().unwrap();
        let total = StreamingTuning::current().chunk_bytes + 1024;
        let url = server.register_remote(RemoteSource {
            client: reqwest::Client::new(),
            url: format!("http://{}/file", origin.local_addr().unwrap()),
            headers: Vec::new(),
            size: total,
            content_type: "video/mp4".into(),
            etag: "\"startup\"".into(),
        });
        let request = tokio::spawn(reqwest::get(url));
        let (mut first, _) = tokio::time::timeout(Duration::from_secs(5), origin.accept())
            .await
            .unwrap()
            .unwrap();
        read_request(&mut first).await.unwrap().unwrap();
        let chunk = StreamingTuning::current().chunk_bytes;
        write_media_headers(
            &mut first,
            "206 Partial Content",
            "video/mp4",
            chunk,
            "\"startup\"",
            Some((0, chunk - 1, total)),
        )
        .await
        .unwrap();
        first.write_all(b"ready").await.unwrap();
        let mut response = request.await.unwrap().unwrap();
        assert_eq!(response.chunk().await.unwrap().unwrap().as_ref(), b"ready");
        // Hold back the rest of the first range, as on a slow connection.
        assert!(
            tokio::time::timeout(Duration::from_millis(150), origin.accept())
                .await
                .is_err()
        );
        // Drain like a real player. On Windows the socket can fill before
        // STARTUP_BYTES are forwarded, blocking the write that starts prefetch.
        let remaining = STARTUP_BYTES as usize - b"ready".len();
        let (mut second, _) = tokio::time::timeout(Duration::from_secs(5), async {
            let send = async { first.write_all(&vec![0; remaining]).await.unwrap() };
            let drain = async {
                let mut received = 0;
                while received < remaining {
                    received += response.chunk().await.unwrap().unwrap().len();
                }
                assert_eq!(received, remaining);
            };
            tokio::join!(send, drain);
            origin.accept().await.unwrap()
        })
        .await
        .expect("prefetch should start after the startup bytes reach the player");
        let request = read_request(&mut second).await.unwrap().unwrap();
        assert!(request.contains(&format!("bytes={chunk}-")));
        // Seeking away must release the shared budget even when both the
        // original body and a speculative read are blocked at the origin.
        drop(response);
        tokio::time::timeout(Duration::from_secs(2), async {
            while server.priority.is_active()
                || server.budget.available_permits() < StreamingTuning::current().max_inflight
            {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("abandoning playback must free stalled prefetch slots");
    }

    #[tokio::test]
    async fn aligns_prefetched_bytes_when_the_provider_rounds_the_range_outwards() {
        use wiremock::matchers::method;
        use wiremock::{Mock, MockServer, ResponseTemplate};

        let mock = MockServer::start().await;
        Mock::given(method("GET"))
            .respond_with(
                ResponseTemplate::new(206)
                    .insert_header("Content-Range", "bytes 0-9/10")
                    .set_body_bytes(b"0123456789".to_vec()),
            )
            .mount(&mock)
            .await;
        let source = Arc::new(RemoteSource {
            client: reqwest::Client::new(),
            url: mock.uri(),
            headers: Vec::new(),
            size: 10,
            content_type: "video/mp4".into(),
            etag: "\"range\"".into(),
        });
        let bytes = RemoteSession::direct(source)
            .read_range(2, 5, None)
            .await
            .unwrap_or_else(|err| panic!("{err}"));
        assert_eq!(bytes, b"2345");
    }

    #[tokio::test]
    async fn rejects_html_from_an_expired_provider_url() {
        use wiremock::matchers::method;
        use wiremock::{Mock, MockServer, ResponseTemplate};

        let mock = MockServer::start().await;
        Mock::given(method("GET"))
            .respond_with(
                ResponseTemplate::new(200)
                    .insert_header("Content-Type", "text/html")
                    .set_body_bytes(b"<html>login</html>".to_vec()),
            )
            .mount(&mock)
            .await;
        let server = LocalMediaServer::start().unwrap();
        let url = server.register_remote(RemoteSource {
            client: reqwest::Client::new(),
            url: format!("{}/file", mock.uri()),
            headers: Vec::new(),
            size: 10,
            content_type: "video/mp4".into(),
            etag: "\"remote-test\"".into(),
        });
        let response = reqwest::Client::new()
            .get(url)
            .header(reqwest::header::RANGE, "bytes=0-3")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::BAD_GATEWAY);
    }

    #[test]
    fn maps_media_types() {
        assert_eq!(content_type(Path::new("cover.JPG")), "image/jpeg");
        assert_eq!(content_type(Path::new("clip.mp4")), "video/mp4");
        assert_eq!(content_type(Path::new("clip.MP3")), "audio/mpeg");
        assert_eq!(
            content_type(Path::new("clip.bin")),
            "application/octet-stream"
        );
    }

    struct FakeFetchState {
        active: std::sync::atomic::AtomicUsize,
        max_active: std::sync::atomic::AtomicUsize,
        started: std::sync::atomic::AtomicUsize,
        barrier: tokio::sync::Barrier,
        data: Vec<u8>,
    }

    /// The prefetch driver must keep several bounded ranges in flight and
    /// deliver their bytes in order. The first two fetches wait on a barrier:
    /// with serial fetching the first fetch would never see the second one and
    /// the test would time out.
    #[tokio::test]
    async fn prefetch_pipeline_runs_ranges_concurrently_in_order() {
        use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};
        let data: Vec<u8> = (0..4096).map(|index| (index % 251) as u8).collect();
        let state = Arc::new(FakeFetchState {
            active: AtomicUsize::new(0),
            max_active: AtomicUsize::new(0),
            started: AtomicUsize::new(0),
            barrier: tokio::sync::Barrier::new(2),
            data: data.clone(),
        });
        let fetch = |ctx: Arc<FakeFetchState>, start: u64, end: u64, parts: Parts| async move {
            let now = ctx.active.fetch_add(1, AtomicOrdering::SeqCst) + 1;
            ctx.max_active.fetch_max(now, AtomicOrdering::SeqCst);
            if ctx.started.fetch_add(1, AtomicOrdering::SeqCst) < 2 {
                ctx.barrier.wait().await;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
            ctx.active.fetch_sub(1, AtomicOrdering::SeqCst);
            let bytes = ctx.data[start as usize..=end as usize].to_vec();
            forward(&parts, bytes.into(), false).await.unwrap();
            Ok::<Duration, String>(Duration::from_millis(1))
        };

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let connector = tokio::spawn(async move { TcpStream::connect(address).await.unwrap() });
        let (server_side, _) = listener.accept().await.unwrap();
        let (_read, mut server_side) = server_side.into_split();
        let mut client_side = connector.await.unwrap();

        let tuning = StreamingTuning {
            chunk_bytes: 1024,
            max_inflight: 2,
            max_buffer_bytes: 4096,
        };
        let mut window = ReadaheadWindow::new(tuning);
        let mut controller = BandwidthController::new();
        let mut pending = VecDeque::new();
        let mut cursor = 0u64;
        let mut unscheduled = data.len() as u64;
        tokio::time::timeout(
            Duration::from_secs(5),
            drive_prefetch(
                &mut server_side,
                &mut pending,
                &mut window,
                &mut controller,
                tuning,
                1024,
                data.len() as u64 - 1,
                &mut cursor,
                &mut unscheduled,
                &state,
                None,
                None,
                fetch,
            ),
        )
        .await
        .expect("prefetch must not deadlock")
        .unwrap();
        assert!(
            state.max_active.load(AtomicOrdering::SeqCst) >= 2,
            "expected at least two concurrent upstream fetches"
        );
        assert_eq!(state.active.load(AtomicOrdering::SeqCst), 0);
        assert_eq!(window.inflight(), 0);
        assert_eq!(window.reserved(), 0);
        drop(server_side);

        let mut received = Vec::new();
        client_side.read_to_end(&mut received).await.unwrap();
        assert_eq!(received, data);
    }

    #[test]
    fn proton_reads_group_blocks_after_the_first() {
        let desktop = StreamingTuning::for_platform(false);
        let mobile = StreamingTuning::for_platform(true);
        assert_eq!(proton_blocks_per_group(desktop), 4);
        assert_eq!(proton_blocks_per_group(mobile), 2);
        assert_eq!(proton_group_size(true, 10, 4), 1);
        assert_eq!(proton_group_size(false, 10, 4), 4);
        assert_eq!(proton_group_size(false, 3, 4), 3);
        assert_eq!(proton_group_size(false, 1, 2), 1);
    }

    #[tokio::test]
    async fn classifies_a_provider_quota_page_from_a_prefetch_range() {
        use wiremock::matchers::method;
        use wiremock::{Mock, MockServer, ResponseTemplate};

        let mock = MockServer::start().await;
        Mock::given(method("GET"))
            .respond_with(ResponseTemplate::new(200).insert_header("Content-Type", "text/html").set_body_bytes(
                b"<html><title>Google Drive - Quota exceeded</title>Too many users have viewed or downloaded this file recently.</html>".to_vec(),
            ))
            .mount(&mock)
            .await;
        let source = Arc::new(RemoteSource {
            client: reqwest::Client::new(),
            url: format!("{}/file", mock.uri()),
            headers: Vec::new(),
            size: 4096,
            content_type: "video/mp4".into(),
            etag: "\"quota-test\"".into(),
        });
        let error = RemoteSession::direct(source)
            .read_range(0, 1023, None)
            .await
            .unwrap_err();
        assert!(matches!(error, RemoteChunkError::Quota));
        assert!(error.to_string().contains("quota"));
    }

    #[test]
    fn only_audio_and_video_count_as_playback() {
        assert!(is_media_stream("video/mp4"));
        assert!(is_media_stream("Audio/MPEG"));
        assert!(!is_media_stream("image/jpeg"));
        assert!(!is_media_stream("application/octet-stream"));
    }

    struct RangedResponder {
        body: Arc<Vec<u8>>,
        content_type: &'static str,
    }

    impl wiremock::Respond for RangedResponder {
        fn respond(&self, request: &wiremock::Request) -> wiremock::ResponseTemplate {
            use wiremock::ResponseTemplate;
            let total = self.body.len() as u64;
            let spec = request
                .headers
                .get("range")
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.strip_prefix("bytes="))
                .unwrap_or_default();
            let (start, end) = spec.split_once('-').unwrap_or(("", ""));
            let start = start.parse::<u64>().unwrap_or(0);
            let end = end
                .parse::<u64>()
                .unwrap_or_else(|_| total.saturating_sub(1))
                .min(total.saturating_sub(1));
            ResponseTemplate::new(206)
                .insert_header("Content-Type", self.content_type)
                .insert_header("Content-Range", format!("bytes {start}-{end}/{total}"))
                .set_body_bytes(self.body[start as usize..=end as usize].to_vec())
        }
    }

    #[tokio::test]
    #[ignore = "manual loopback and transfer performance benchmark"]
    async fn benchmark_playback_and_download() {
        use crate::infra::transfer::{copy_response, TransferOutcome};
        use std::time::Instant;
        use tokio::io::{AsyncWriteExt, BufWriter};
        use wiremock::{matchers::method, Mock, MockServer};

        let body = Arc::new(
            (0..8 * 1024 * 1024)
                .map(|i| (i % 251) as u8)
                .collect::<Vec<_>>(),
        );
        let origin = MockServer::start().await;
        Mock::given(method("GET"))
            .respond_with(RangedResponder {
                body: body.clone(),
                content_type: "video/mp4",
            })
            .mount(&origin)
            .await;
        let server = LocalMediaServer::start().unwrap();
        let client = reqwest::Client::new();
        let url = server.register_remote(RemoteSource {
            client: client.clone(),
            url: origin.uri(),
            headers: Vec::new(),
            size: body.len() as u64,
            content_type: "video/mp4".into(),
            etag: "\"bench\"".into(),
        });
        let priority = server.priority();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("download.bin");
        let download = || async {
            let start = Instant::now();
            let mut response = client.get(origin.uri()).send().await.unwrap();
            let mut file = BufWriter::new(tokio::fs::File::create(&path).await.unwrap());
            let outcome = copy_response(
                &mut response,
                &mut file,
                None,
                None,
                Some(body.len() as u64),
                "benchmark",
                None,
                Some(&priority),
            )
            .await
            .unwrap();
            file.flush().await.unwrap();
            assert!(matches!(outcome, TransferOutcome::Complete(_)));
            start.elapsed()
        };
        let playback = || async {
            for offset in [0, 5 * 1024 * 1024] {
                let end = offset + 512 * 1024;
                let start = Instant::now();
                let bytes = client
                    .get(&url)
                    .header(
                        reqwest::header::RANGE,
                        format!("bytes={offset}-{}", end - 1),
                    )
                    .send()
                    .await
                    .unwrap()
                    .bytes()
                    .await
                    .unwrap();
                eprintln!("512 KiB at {offset}: {:?}", start.elapsed());
                assert_eq!(bytes.as_ref(), &body[offset..end]);
            }
        };
        for _ in 0..5 {
            playback().await;
            eprintln!("8 MiB download {:?}", download().await);
            let (_, elapsed) = tokio::join!(playback(), download());
            eprintln!("8 MiB concurrent download {elapsed:?}");
            assert_eq!(std::fs::read(&path).unwrap(), *body);
        }
    }

    /// A playback stream holds the priority lease while its bytes are still
    /// being delivered, and releases it once the client has the whole range.
    /// Image streams (thumbnails) never mark playback active.
    #[tokio::test]
    async fn media_streams_hold_playback_priority_until_finished() {
        use wiremock::matchers::{method, path};
        use wiremock::{Mock, MockServer};

        let body: Arc<Vec<u8>> = Arc::new(
            (0..(3 * 1024 * 1024))
                .map(|index| (index % 251) as u8)
                .collect(),
        );
        let mock = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/video"))
            .respond_with(RangedResponder {
                body: body.clone(),
                content_type: "video/mp4",
            })
            .mount(&mock)
            .await;
        let server = LocalMediaServer::start().unwrap();
        let priority = server.priority();
        let video_url = server.register_remote(RemoteSource {
            client: reqwest::Client::new(),
            url: format!("{}/video", mock.uri()),
            headers: Vec::new(),
            size: body.len() as u64,
            content_type: "video/mp4".into(),
            etag: "\"video-test\"".into(),
        });
        let mut response = reqwest::Client::new()
            .get(video_url)
            .header(reqwest::header::RANGE, "bytes=0-")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::PARTIAL_CONTENT);

        // The client has not drained the body yet, so the loopback write is
        // blocked and playback must still be marked active.
        let mut active = false;
        for _ in 0..100 {
            if priority.is_active() {
                active = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(active, "playback lease must be held while streaming");

        let mut received = 0usize;
        while let Some(chunk) = response.chunk().await.unwrap() {
            received += chunk.len();
        }
        assert_eq!(received, body.len());
        let mut released = false;
        for _ in 0..100 {
            if !priority.is_active() {
                released = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(
            released,
            "playback lease must be released when the stream ends"
        );

        // An image (thumbnail) stream over the same loopback server is
        // background traffic and must not claim playback priority.
        let image_body: Arc<Vec<u8>> = Arc::new(vec![0xab; 2 * 1024 * 1024]);
        Mock::given(method("GET"))
            .and(path("/image"))
            .respond_with(RangedResponder {
                body: image_body.clone(),
                content_type: "image/jpeg",
            })
            .mount(&mock)
            .await;
        let image_url = server.register_remote(RemoteSource {
            client: reqwest::Client::new(),
            url: format!("{}/image", mock.uri()),
            headers: Vec::new(),
            size: image_body.len() as u64,
            content_type: "image/jpeg".into(),
            etag: "\"image-test\"".into(),
        });
        let mut image_response = reqwest::Client::new()
            .get(image_url)
            .header(reqwest::header::RANGE, "bytes=0-")
            .send()
            .await
            .unwrap();
        assert_eq!(
            image_response.status(),
            reqwest::StatusCode::PARTIAL_CONTENT
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(
            !priority.is_active(),
            "image streams must not claim playback priority"
        );
        let mut images = 0usize;
        while let Some(chunk) = image_response.chunk().await.unwrap() {
            images += chunk.len();
        }
        assert_eq!(images, image_body.len());
    }
}

#[cfg(test)]
mod cloud_bench;

#[cfg(test)]
mod cloud_tests;

#[cfg(test)]
mod disk_tests;

#[tokio::test]
async fn last_server_owner_stops_listener() {
    let server = LocalMediaServer::start().unwrap();
    let registry = Arc::downgrade(&server.tokens);
    let other = server.clone();
    drop(server);
    assert!(other.healthy());
    drop(other);
    tokio::time::timeout(Duration::from_secs(2), async {
        while registry.upgrade().is_some() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
}
