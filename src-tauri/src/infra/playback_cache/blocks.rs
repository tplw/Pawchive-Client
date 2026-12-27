//! Oversized range streams reuse aligned, complete blocks only. A fresh,
//! validated 206 establishes the representation before any disk lookup.
use super::*;
use sha2::{Digest, Sha256};
use std::io::Seek;

const BLOCK: u64 = 2 * 1024 * 1024;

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

#[derive(Default)]
pub(super) struct Assembler {
    base: u64,
    data: Vec<u8>,
}

impl Assembler {
    pub(super) async fn append(
        &mut self,
        prefix: &Prefix,
        key: &str,
        write: Write,
    ) -> std::io::Result<()> {
        let mut offset = write.offset;
        let mut bytes = write.data.as_slice();
        while !bytes.is_empty() {
            let base = offset / BLOCK * BLOCK;
            let n = bytes.len().min((BLOCK - (offset - base)) as usize);
            if offset == base {
                self.base = base;
                self.data.clear();
            }
            // Seeks and dropped writes can leave gaps. Resume at the next
            // aligned boundary instead of allocating sparse files.
            if self.base + self.data.len() as u64 == offset {
                self.data.extend_from_slice(&bytes[..n]);
                if self.data.len() as u64 == BLOCK {
                    self.publish(prefix, key, &write.server).await?;
                    self.data.clear();
                }
            }
            offset += n as u64;
            bytes = &bytes[n..];
        }
        Ok(())
    }

    async fn publish(
        &self,
        prefix: &Prefix,
        key: &str,
        server: &LocalMediaServer,
    ) -> std::io::Result<()> {
        let path = prefix.temp.with_file_name(format!("{key}-{}", self.base));
        if tokio::fs::symlink_metadata(&path)
            .await
            .is_ok_and(|m| m.is_file() && m.len() == BLOCK)
        {
            return Ok(());
        }
        let Some(dir) = path.parent() else {
            return Ok(());
        };
        tokio::fs::create_dir_all(dir).await?;
        let temp = path.with_file_name(format!(".part-{}", uuid::Uuid::new_v4()));
        let result = async {
            let mut out = tokio::fs::File::create_new(&temp).await?;
            out.write_all(&self.data).await?;
            out.flush().await?;
            drop(out);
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
}
