//! Oversized range streams reuse aligned, complete blocks only. A fresh,
//! validated 206 establishes the representation before any disk lookup.
use super::*;
use sha2::{Digest, Sha256};
use tokio::io::AsyncReadExt;

const BLOCK: u64 = 2 * 1024 * 1024;

impl PlaybackCache {
    pub(crate) fn validate_ranges(&self, response: &reqwest::Response) {
        let prefix = &self.prefix;
        if prefix.size <= prefix.limit || prefix.limit < BLOCK || prefix.blocks.get().is_some() {
            return;
        }
        let Some(tag) = response.headers().get(reqwest::header::ETAG) else {
            return;
        };
        let bytes = tag.as_bytes();
        if bytes.len() < 2
            || !bytes.starts_with(b"\"")
            || !bytes.ends_with(b"\"")
            || bytes[1..bytes.len() - 1]
                .iter()
                .any(|&b| b == b'"' || b <= 32 || b == 127)
        {
            return;
        }
        let mut hash = Sha256::new();
        hash.update(self.path.file_name().unwrap_or_default().as_encoded_bytes());
        hash.update(prefix.size.to_le_bytes());
        hash.update(bytes);
        let _ = prefix.blocks.set(format!(".range-{:x}", hash.finalize()));
    }

    /// Open only the next bounded run. Eviction between requests is a miss.
    pub(crate) async fn blocks(
        &self,
        mut cursor: u64,
        end: u64,
    ) -> (u64, Vec<tokio::io::Take<tokio::fs::File>>) {
        let mut files = Vec::new();
        if let Some(key) = self.prefix.blocks.get() {
            while cursor <= end && files.len() < 8 {
                let base = cursor / BLOCK * BLOCK;
                let path = self.prefix.temp.with_file_name(format!("{key}-{base}"));
                let Ok(mut file) = tokio::fs::File::open(path).await else {
                    break;
                };
                if !file
                    .metadata()
                    .await
                    .is_ok_and(|m| m.is_file() && m.len() == BLOCK)
                    || file.seek(SeekFrom::Start(cursor - base)).await.is_err()
                {
                    break;
                }
                let len = (BLOCK - (cursor - base)).min(end - cursor + 1);
                files.push(file.take(len));
                cursor += len;
            }
        }
        (cursor, files)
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
        if tokio::fs::metadata(&path)
            .await
            .is_ok_and(|m| m.len() == BLOCK)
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
        media_cache::prune_cache(dir, prefix.limit, server).await;
        Ok(())
    }
}
