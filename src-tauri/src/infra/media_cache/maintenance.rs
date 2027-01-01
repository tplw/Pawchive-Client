//! Keep eviction off the streaming path. Only this cache's maintenance jobs
//! serialize with each other. The shared file lock covers one unlink at a time.
use super::{temporary_file, CacheUsage, CACHE_FILES};
use crate::infra::local_http::LocalMediaServer;
use crate::shared::error::AppResult;
use crate::shared::task::blocking;
use std::collections::VecDeque;
use std::ffi::{OsStr, OsString};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime};
use tokio::sync::Mutex;

#[derive(Default)]
pub(crate) struct Maintenance {
    inventory: Mutex<Option<Inventory>>,
    // A long-running download can outlive the setting it started with.
    live_limit: AtomicU64,
    retry_pending: AtomicBool,
}

impl Maintenance {
    // Use the existing bounded inventory as a hint. Don't queue playback
    // behind eviction or hold this lock while registering the file.
    pub(super) fn provider_candidate(&self, dir: &Path, prefix: &str) -> Option<PathBuf> {
        let guard = self.inventory.try_lock().ok()?;
        let saved = guard.as_ref().filter(|saved| saved.dir == dir)?;
        let entry =
            saved.files.iter().rev().find(|entry| {
                entry.bytes > 0 && super::matches_provider_file(&entry.name, prefix)
            })?;
        Some(dir.join(&entry.name))
    }

    pub(crate) fn set_limit(&self, limit: u64) {
        self.live_limit.store(limit, Ordering::Relaxed);
    }

    fn limit(&self, initial: u64) -> u64 {
        match self.live_limit.load(Ordering::Relaxed) {
            0 => initial,
            bytes => bytes,
        }
    }
}

struct Entry {
    name: OsString,
    bytes: u64,
    modified: SystemTime,
}

impl Entry {
    fn new(name: OsString, meta: &std::fs::Metadata) -> Self {
        Self {
            name,
            bytes: meta.len(),
            modified: meta.modified().unwrap_or(SystemTime::UNIX_EPOCH),
        }
    }
}

// The cache can also be modified outside the app. Refresh periodically and
// always scan afresh on explicit maintenance. Don't retain unbounded metadata.
struct Inventory {
    dir: PathBuf,
    scanned: Instant,
    files: VecDeque<Entry>,
    bytes: u64,
}

impl Inventory {
    async fn scan(dir: &Path) -> AppResult<Self> {
        let dir = dir.to_path_buf();
        blocking(move || {
            let mut files = VecDeque::new();
            let usage = visit(&dir, |entry| files.push_back(entry))?;
            files
                .make_contiguous()
                .sort_unstable_by_key(|entry| entry.modified);
            Ok(Self {
                dir,
                scanned: Instant::now(),
                files,
                bytes: usage.bytes,
            })
        })
        .await
    }

    fn remove(&mut self, index: usize) {
        if let Some(entry) = self.files.remove(index) {
            self.bytes = self.bytes.saturating_sub(entry.bytes);
        }
    }

    async fn refresh(&mut self, name: &OsStr) -> AppResult<()> {
        // Publications can race each other or a clear. Account for the current
        // file exactly once even if a pending publisher has already replaced it.
        if let Some(index) = self.files.iter().rposition(|entry| entry.name == name) {
            self.remove(index);
        }
        match tokio::fs::symlink_metadata(self.dir.join(name)).await {
            Ok(meta) if meta.is_file() => {
                let new = Entry::new(name.to_owned(), &meta);
                let index = self
                    .files
                    .partition_point(|entry| entry.modified <= new.modified);
                self.bytes = self.bytes.saturating_add(new.bytes);
                self.files.insert(index, new);
            }
            Ok(_) => {}
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
        Ok(())
    }

    async fn evict(&mut self, server: &LocalMediaServer, limit: u64) -> AppResult<()> {
        let mut index = 0;
        while self.bytes > server.cache.limit(limit) && index < self.files.len() {
            let entry = &self.files[index];
            let path = self.dir.join(&entry.name);
            let _guard = CACHE_FILES.lock().await;
            // Never evict a fresh replacement using the previous file's age.
            match tokio::fs::symlink_metadata(&path).await {
                Ok(meta) if meta.is_file() => {
                    if meta.len() != entry.bytes
                        || meta
                            .modified()
                            .ok()
                            .is_some_and(|time| time != entry.modified)
                    {
                        let name = entry.name.clone();
                        drop(_guard);
                        self.refresh(&name).await?;
                        continue;
                    }
                }
                Ok(_) => {
                    self.remove(index);
                    continue;
                }
                Err(error) if error.kind() == ErrorKind::NotFound => {
                    self.remove(index);
                    continue;
                }
                Err(error) => return Err(error.into()),
            }
            if self.bytes <= server.cache.limit(limit) {
                break;
            }
            // A view may close between the lease check and the end of the pass.
            server.set_cache_over_budget(true);
            if !server.retire_idle_file(&path) {
                index += 1;
                continue;
            }
            match tokio::fs::remove_file(path).await {
                Ok(()) => self.remove(index),
                Err(error) if error.kind() == ErrorKind::NotFound => self.remove(index),
                Err(_) => index += 1,
            }
        }
        server.set_cache_over_budget(self.bytes > server.cache.limit(limit));
        Ok(())
    }
}

// Batch directory iteration and metadata into one blocking task instead of
// scheduling one async filesystem operation for every cached image and block.
fn visit(dir: &Path, mut on_file: impl FnMut(Entry)) -> AppResult<CacheUsage> {
    let mut usage = CacheUsage::default();
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(usage),
        Err(error) => return Err(error.into()),
    };
    for entry in entries {
        let entry = entry?;
        let meta = match entry.metadata() {
            Ok(meta) => meta,
            Err(error) if error.kind() == ErrorKind::NotFound => continue,
            Err(error) => return Err(error.into()),
        };
        if !meta.is_file() {
            continue;
        }
        let name = entry.file_name();
        if temporary_file(&name.to_string_lossy()) {
            usage.temporary_bytes = usage.temporary_bytes.saturating_add(meta.len());
        } else {
            usage.files += 1;
            usage.bytes = usage.bytes.saturating_add(meta.len());
            on_file(Entry::new(name, &meta));
        }
    }
    Ok(usage)
}

pub(crate) async fn usage(dir: &Path) -> AppResult<CacheUsage> {
    let dir = dir.to_path_buf();
    blocking(move || visit(&dir, |_| {})).await
}

pub(super) async fn clear_dir(dir: &Path, server: &LocalMediaServer) -> AppResult<u64> {
    let mut guard = server.cache.inventory.lock().await;
    *guard = None;
    let mut removed = 0;
    for entry in Inventory::scan(dir).await?.files {
        if super::remove_idle(server, &dir.join(entry.name)).await? {
            removed += 1;
        }
    }
    Ok(removed)
}

pub(crate) async fn prune_cache(dir: &Path, limit: u64, server: &LocalMediaServer) {
    maintain(dir, None, limit, server).await;
}

pub(crate) async fn published(path: &Path, limit: u64, server: &LocalMediaServer) {
    if let (Some(dir), Some(name)) = (path.parent(), path.file_name()) {
        maintain(dir, Some(name), limit, server).await;
    }
}

async fn maintain(dir: &Path, changed: Option<&OsStr>, limit: u64, server: &LocalMediaServer) {
    let mut guard = server.cache.inventory.lock().await;
    // Taking ownership invalidates the snapshot on cancellation or I/O error.
    let mut inventory = match (guard.take(), changed) {
        (Some(mut saved), Some(name))
            if saved.dir == dir && saved.scanned.elapsed() < Duration::from_secs(30) =>
        {
            if saved.refresh(name).await.is_err() {
                return;
            }
            saved
        }
        _ => match Inventory::scan(dir).await {
            Ok(fresh) => fresh,
            Err(_) => return,
        },
    };
    if inventory.evict(server, limit).await.is_ok() {
        if inventory.files.len() <= 16_384 {
            *guard = Some(inventory);
        }
        if let Some(delay) = server.cache_retry_delay(dir) {
            retry_after_handoff(server, dir, limit, delay);
        }
    }
}

fn retry_after_handoff(server: &LocalMediaServer, dir: &Path, limit: u64, delay: Duration) {
    if server.cache.retry_pending.swap(true, Ordering::Relaxed) {
        return;
    }
    let server = server.clone();
    let dir = dir.to_owned();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(delay.max(Duration::from_millis(500))).await;
        server.cache.retry_pending.store(false, Ordering::Relaxed);
        prune_cache(&dir, limit, &server).await;
    });
}
