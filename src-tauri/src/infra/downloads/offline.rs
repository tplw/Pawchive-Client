use crate::shared::media_kind::{media_kind_for, MediaKind};
use crate::shared::models::{DownloadRecord, DownloadRow};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

/// Discover local files without creating history, verification or retry records.
pub(crate) fn append_files(root: &Path, tracked: HashSet<PathBuf>, rows: &mut Vec<DownloadRow>) {
    let Ok(base) = root.canonicalize() else {
        return;
    };
    let mut pending = vec![root.to_owned()];
    while let Some(dir) = pending.pop() {
        let Ok(entries) = dir.read_dir() else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if name.starts_with('.') || kind.is_symlink() {
                continue;
            }
            if kind.is_dir() {
                if path.canonicalize().is_ok_and(|p| p.starts_with(&base)) {
                    pending.push(path);
                }
                continue;
            }
            let media = media_kind_for(name);
            if !kind.is_file()
                || !matches!(
                    media,
                    MediaKind::Audio | MediaKind::Video | MediaKind::Image
                )
                || tracked.contains(&path)
            {
                continue;
            }
            let Ok(resolved) = path.canonicalize() else {
                continue;
            };
            if !resolved.starts_with(&base) || tracked.contains(&resolved) {
                continue;
            }
            let Ok(meta) = entry.metadata() else { continue };
            if meta.len() == 0 {
                continue;
            }
            let Ok(relative) = path.strip_prefix(root) else {
                continue;
            };
            let creator = relative
                .parent()
                .and_then(|p| p.iter().next())
                .and_then(|p| p.to_str())
                .unwrap_or_default();
            let modified = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map_or(0, |t| t.as_secs() as i64);
            let id = format!(
                "local:{:x}",
                Sha256::digest(relative.as_os_str().as_encoded_bytes())
            );
            rows.push(DownloadRow {
                record: DownloadRecord {
                    url: id.clone(),
                    id,
                    file_path: path.to_string_lossy().into_owned(),
                    file_name: name.into(),
                    media_kind: media.as_str().into(),
                    creator_name: creator.into(),
                    total_bytes: Some(meta.len() as i64),
                    downloaded_bytes: meta.len() as i64,
                    created_at: modified,
                    updated_at: modified,
                    status: "completed".into(),
                    ..Default::default()
                },
                file_health: None,
                needs_verification: false,
                duplicate: false,
            });
        }
    }
}
