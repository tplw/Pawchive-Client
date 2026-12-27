//! A single writer per playback token combines overlapping webview requests.
//! Never fetch missing bytes. Only complete files or validated blocks persist.
mod blocks;
use super::{
    local_http::{rewind::History, LocalMediaServer},
    media_cache,
};
use crate::app::state::AppState;
use crate::infra::providers::{remote::RemoteMedia, resolution_kind, ResolutionKind};
use std::io::SeekFrom;
use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc,
};
use tokio::io::{AsyncSeekExt, AsyncWriteExt};
use tokio::sync::mpsc;

enum Payload {
    File(Vec<u8>),
    Block(History),
}

struct Write {
    offset: u64,
    payload: Payload,
    server: LocalMediaServer,
}

#[derive(Clone)]
pub(crate) struct PlaybackCache {
    path: Arc<PathBuf>,
    tx: mpsc::Sender<Write>,
    prefix: Arc<Prefix>,
}

/// For servers that ignore Range only a flushed, contiguous prefix may be
/// replayed from the private staging file. Never expose it as a cache hit.
struct Prefix {
    temp: PathBuf,
    limit: u64,
    size: u64,
    blocks: std::sync::OnceLock<String>,
    committed: AtomicU64,
    sequential: AtomicBool,
    stalled: AtomicBool,
}

impl Prefix {
    fn new(temp: PathBuf, size: u64, limit: u64) -> Self {
        Self {
            temp,
            size,
            limit,
            blocks: Default::default(),
            committed: AtomicU64::new(0),
            sequential: AtomicBool::new(false),
            stalled: AtomicBool::new(false),
        }
    }
}

impl PlaybackCache {
    pub fn for_media(state: &AppState, url: &str, media: &RemoteMedia) -> Option<Self> {
        let settings = state.settings();
        let limit = settings.media_cache_size_mb.saturating_mul(1024 * 1024);
        if !settings.cache_media || media.size == 0 || limit == 0 {
            return None;
        }
        let path = match resolution_kind(url) {
            ResolutionKind::Mega | ResolutionKind::Proton => return None,
            ResolutionKind::Remote => media_cache::remote_cache_path(state, url, media),
            ResolutionKind::None => media_cache::cache_path(state, url),
        }
        .ok()?;
        Some(Self::start(path, media.size, limit))
    }

    pub(super) fn start(path: PathBuf, size: u64, limit: u64) -> Self {
        // Absorb short decoder bursts. The writer batches small network reads
        // into fewer disk writes. The queue fits 2 MiB on mobile and 8 MiB on desktop.
        let (tx, rx) = mpsc::channel(if cfg!(mobile) { 128 } else { 512 });
        let temp = path.with_file_name(format!(".part-{}", uuid::Uuid::new_v4()));
        let prefix = Arc::new(Prefix::new(temp.clone(), size, limit));
        let progress = prefix.clone();
        let identity = Arc::new(path.clone());
        tokio::spawn(async move {
            if let Ok(Some(server)) = write_ranges(rx, &progress).await {
                let guard = media_cache::CACHE_FILES.lock().await;
                if matches!(tokio::fs::try_exists(&path).await, Ok(false))
                    && tokio::fs::rename(&temp, &path).await.is_ok()
                {
                    drop(guard);
                    media_cache::published(&path, limit, &server).await;
                    return;
                }
            }
            let _ = tokio::fs::remove_file(temp).await;
        });
        Self {
            tx,
            prefix,
            path: identity,
        }
    }

    pub fn sequential(&self) {
        self.prefix.sequential.store(true, Ordering::Release);
    }

    pub async fn replay(&self, start: u64, end: u64) -> Option<tokio::fs::File> {
        if end >= self.prefix.committed.load(Ordering::Acquire) {
            return None;
        }
        let mut file = tokio::fs::File::open(&self.prefix.temp).await.ok()?;
        file.seek(SeekFrom::Start(start)).await.ok()?;
        Some(file)
    }

    pub fn record(&self, server: &LocalMediaServer, mut offset: u64, bytes: &[u8]) {
        let prefix = &self.prefix;
        if prefix.stalled.load(Ordering::Relaxed)
            || (prefix.size > prefix.limit && !prefix.sequential.load(Ordering::Acquire))
        {
            return;
        }
        let n = prefix.limit.saturating_sub(offset).min(bytes.len() as u64) as usize;
        for data in bytes[..n].chunks(16 * 1024) {
            // Never put disk backpressure on the player. Keep any flushed
            // sequential prefix readable after abandoning a slow recording.
            let Ok(slot) = self.tx.try_reserve() else {
                prefix.stalled.store(true, Ordering::Relaxed);
                break;
            };
            slot.send(Write {
                offset,
                payload: Payload::File(data.to_vec()),
                server: server.clone(),
            });
            offset += data.len() as u64;
        }
    }

    pub(super) fn record_range(
        &self,
        server: &LocalMediaServer,
        history: Option<&History>,
        offset: u64,
        bytes: &[u8],
    ) {
        if self.prefix.blocks.get().is_none() {
            self.record(server, offset, bytes);
            return;
        }
        let Some(history) = history else { return };
        // The network task has already stored these bytes for rewind. Queue
        // only completed block boundaries, never a second copy of the stream.
        // A slow writer may miss evicted pages but cannot block playback.
        let end = offset
            .saturating_add(bytes.len() as u64)
            .min(self.prefix.size);
        for index in offset / blocks::BLOCK..end / blocks::BLOCK {
            let Ok(slot) = self.tx.try_reserve() else {
                break;
            };
            slot.send(Write {
                offset: index * blocks::BLOCK,
                payload: Payload::Block(history.clone()),
                server: server.clone(),
            });
        }
    }
}

async fn write_ranges(
    mut rx: mpsc::Receiver<Write>,
    prefix: &Prefix,
) -> std::io::Result<Option<LocalMediaServer>> {
    let temp = &prefix.temp;
    let size = prefix.size;
    let mut file = None;
    let mut ranges: Vec<(u64, u64)> = Vec::new();
    let mut cursor = 0;
    while let Some(write) = rx.recv().await {
        let data = match write.payload {
            Payload::Block(history) => {
                if let Some(key) = prefix.blocks.get() {
                    blocks::publish(prefix, key, &write.server, write.offset, history).await?;
                }
                continue;
            }
            Payload::File(bytes) => bytes,
        };
        let mut start = write.offset;
        let mut end = start.saturating_add(data.len() as u64);
        if end > size {
            return Ok(None);
        }
        if file.is_none() {
            if let Some(dir) = temp.parent() {
                tokio::fs::create_dir_all(dir).await?;
            }
            file = Some(tokio::io::BufWriter::with_capacity(
                512 * 1024,
                tokio::fs::File::create_new(temp).await?,
            ));
        }
        let Some(out) = file.as_mut() else {
            return Ok(None);
        };
        if cursor != start {
            out.seek(SeekFrom::Start(start)).await?;
        }
        out.write_all(&data).await?;
        cursor = end;
        // Intervals are half-open. Repeated reads must never count twice.
        ranges.retain(|&(a, b)| {
            if b < start || end < a {
                return true;
            }
            start = start.min(a);
            end = end.max(b);
            false
        });
        if start == 0
            && prefix.sequential.load(Ordering::Acquire)
            && (end == prefix.limit
                || end.saturating_sub(prefix.committed.load(Ordering::Relaxed)) >= 128 * 1024)
        {
            out.flush().await?;
            prefix.committed.store(end, Ordering::Release);
        }
        if start == 0 && end == size {
            out.flush().await?;
            return Ok(Some(write.server));
        }
        if ranges.len() >= 1024 {
            return Ok(None);
        }
        ranges.push((start, end));
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    // The decoder may drain a whole prefetched range before the writer is
    // scheduled. There are no await points in the producer loop on purpose.
    #[tokio::test]
    async fn a_burst_larger_than_the_write_queue_preserves_verified_blocks() {
        const MIB: u64 = 1024 * 1024;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("large.mp4");
        let server = LocalMediaServer::test_instance();
        let cache = PlaybackCache::start(path, 64 * MIB, 32 * MIB);
        cache.prefix.blocks.set(".range-burst".into()).unwrap();
        let key = Arc::new(Default::default());
        let history = crate::infra::local_http::rewind::Rewind::default().for_registration(&key);
        let blocks = if cfg!(mobile) { 3 } else { 6 };
        for index in 0..blocks {
            let bytes = vec![index as u8; 2 * MIB as usize];
            history.record(index * 2 * MIB, &bytes);
            cache.record_range(&server, Some(&history), index * 2 * MIB, &bytes);
        }
        drop(cache);
        let last = dir
            .path()
            .join(format!(".range-burst-{}", (blocks - 1) * 2 * MIB));
        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            while !last.is_file() {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("last block lost in a decoder burst");
        for index in 0..blocks {
            let bytes = std::fs::read(dir.path().join(format!(".range-burst-{}", index * 2 * MIB)))
                .unwrap();
            assert_eq!(bytes.len(), 2 * MIB as usize);
            assert!(bytes.iter().all(|byte| *byte == index as u8));
        }
    }

    #[tokio::test]
    async fn a_block_cannot_borrow_missing_pages_from_another_stream() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("partial.mp4");
        let server = LocalMediaServer::test_instance();
        let (tx, rx) = mpsc::channel(2);
        let prefix = Arc::new(Prefix::new(path.clone(), blocks::BLOCK * 2, blocks::BLOCK));
        prefix.blocks.set(".range-test".into()).unwrap();
        let cache = PlaybackCache {
            path: Arc::new(path),
            tx,
            prefix: prefix.clone(),
        };
        let ring = crate::infra::local_http::rewind::Rewind::default();
        let key = Arc::new(Default::default());
        let other = Arc::new(Default::default());
        let history = ring.for_registration(&key);
        let half = blocks::BLOCK / 2;
        let data = vec![2; half as usize];
        ring.for_registration(&other).record(0, &data);
        history.record(half, &data);
        cache.record_range(&server, Some(&history), half, &data);
        drop(cache);
        assert!(write_ranges(rx, &prefix).await.unwrap().is_none());
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
    }

    #[tokio::test]
    async fn a_full_writer_drops_recording_without_waiting_for_capacity() {
        let (tx, mut rx) = mpsc::channel(1);
        let cache = PlaybackCache {
            path: Default::default(),
            tx,
            prefix: Arc::new(Prefix::new(PathBuf::new(), 64, 64)),
        };
        let server = LocalMediaServer::test_instance();
        cache.record(&server, 0, b"first");
        cache.record(&server, 5, b"second");
        assert!(cache.prefix.stalled.load(Ordering::Relaxed));
        let Payload::File(bytes) = rx.try_recv().unwrap().payload else {
            panic!("expected a file write")
        };
        assert_eq!(bytes, b"first");
    }

    #[tokio::test]
    async fn duplicate_reads_cannot_publish_a_file_with_a_gap() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("partial");
        let server = LocalMediaServer::test_instance();
        let (sender, receiver) = mpsc::channel(4);
        let prefix = Arc::new(Prefix::new(path, 10, 10));
        let cache = PlaybackCache {
            path: Default::default(),
            tx: sender,
            prefix: prefix.clone(),
        };
        cache.record(&server, 6, b"6789");
        cache.record(&server, 0, b"0123");
        cache.record(&server, 0, b"0123");
        drop(cache);
        assert!(write_ranges(receiver, &prefix).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn publishes_only_when_overlapping_ranges_cover_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.mp4");
        let server = LocalMediaServer::test_instance();
        let cache = PlaybackCache::start(path.clone(), 10, 100);
        cache.record(&server, 6, b"6789");
        cache.record(&server, 0, b"0123");
        cache.record(&server, 0, b"0123");
        cache.record(&server, 3, b"3456");
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while !path.exists() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert_eq!(tokio::fs::read(path).await.unwrap(), b"0123456789");
    }
}
