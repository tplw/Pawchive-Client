//! Oversized range streams reuse aligned, complete blocks only. A fresh,
//! validated 206 establishes the representation before any disk lookup.
use super::*;
use sha2::{Digest, Sha256};
use std::io::Seek;

pub(super) const BLOCK: u64 = 2 * 1024 * 1024;

impl PlaybackCache {
    pub(crate) fn validate_ranges(&self, response: &reqwest::Response) -> bool {
        let prefix = &self.prefix;
        if prefix.size <= prefix.limit || prefix.limit < BLOCK || prefix.blocks.get().is_some() {
            return false;
        }
        let Some(tag) = crate::infra::media::strong_etag(response.headers()) else {
            return false;
        };
        let mut hash = Sha256::new();
        hash.update(self.path.file_name().unwrap_or_default().as_encoded_bytes());
        hash.update(prefix.size.to_le_bytes());
        hash.update(tag.as_bytes());
        // Another request can establish the same key while we are opening.
        let _ = prefix.blocks.set(format!(".range-{:x}", hash.finalize()));
        true
    }

    /// Return one open block or the inclusive end of the next gap. Callers
    /// supply one bounded read-ahead window. Never open the whole movie or
    /// re-fetch a later cached block because an earlier one is missing.
    pub(crate) async fn span(&self, start: u64, end: u64) -> (u64, Option<tokio::fs::File>) {
        let Some(key) = self.prefix.blocks.get() else {
            return (end, None);
        };
        let stem = self.prefix.temp.with_file_name(key);
        tokio::task::spawn_blocking(move || {
            let first = start / BLOCK * BLOCK;
            for base in (first..=end).step_by(BLOCK as usize) {
                let mut path = stem.clone().into_os_string();
                path.push(format!("-{base}"));
                if !std::fs::symlink_metadata(&path).is_ok_and(|m| m.is_file() && m.len() == BLOCK)
                {
                    continue;
                }
                if base != first {
                    return (base - 1, None);
                }
                let Ok(mut file) = std::fs::File::open(path) else {
                    continue;
                };
                if file
                    .metadata()
                    .is_ok_and(|m| m.is_file() && m.len() == BLOCK)
                    && file.seek(SeekFrom::Start(start - base)).is_ok()
                {
                    return (
                        end.min(base.saturating_add(BLOCK - 1)),
                        Some(tokio::fs::File::from_std(file)),
                    );
                }
            }
            (end, None)
        })
        .await
        .unwrap_or((end, None))
    }
}

/// Read the pages only when the writer is ready. The queue cannot pin
/// older entries in the rewind ring. A gap is a cache miss, never a hole.
pub(super) async fn publish(
    prefix: &Prefix,
    key: &str,
    server: &LocalMediaServer,
    base: u64,
    history: History,
) -> std::io::Result<()> {
    let Some(pages) = history.lookup(base, base + BLOCK - 1) else {
        return Ok(());
    };
    let path = prefix.temp.with_file_name(format!("{key}-{base}"));
    if tokio::fs::symlink_metadata(&path)
        .await
        .is_ok_and(|m| m.is_file() && m.len() == BLOCK)
    {
        return Ok(());
    }
    let Some(dir) = path.parent() else {
        return Ok(());
    };
    let temp = dir.join(format!(".part-{}", uuid::Uuid::new_v4()));
    let out_path = temp.clone();
    let result = async {
        tokio::task::spawn_blocking(move || -> std::io::Result<()> {
            use std::io::Write;
            if let Some(directory) = out_path.parent() {
                std::fs::create_dir_all(directory)?;
            }
            let mut out = std::fs::File::create_new(out_path)?;
            for (page, range) in pages {
                out.write_all(&page[range])?;
            }
            out.flush()
        })
        .await??;
        let _guard = media_cache::CACHE_FILES.lock().await;
        tokio::fs::rename(&temp, &path).await
    }
    .await;
    if result.is_err() {
        let _ = tokio::fs::remove_file(temp).await;
    }
    result?;
    media_cache::published(&path, prefix.limit, server).await;
    Ok(())
}
