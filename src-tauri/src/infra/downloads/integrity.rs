use super::checked_download;
use crate::app::state::AppState;
use crate::shared::error::{AppError, AppResult};
use crate::shared::task::blocking;
use std::path::Path;
use std::sync::Arc;

use crate::infra::transfer::DownloadMeter;
use std::fs::Metadata;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

/// Cheap change detector. Only unrecognized file versions need a full read.
pub(crate) fn stamp(metadata: &Metadata) -> String {
    let modified = metadata
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |t| t.as_nanos());
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        format!(
            "{}:{modified}:{}:{}:{}:{}",
            metadata.len(),
            metadata.dev(),
            metadata.ino(),
            metadata.ctime(),
            metadata.ctime_nsec()
        )
    }
    #[cfg(not(unix))]
    format!("{}:{modified}", metadata.len())
}

pub(super) async fn copy_verified(
    reader: &mut (impl AsyncRead + Unpin),
    writer: &mut (impl AsyncWrite + Unpin),
    meter: &mut DownloadMeter,
) -> std::io::Result<u64> {
    let mut buffer = vec![0u8; 1024 * 1024];
    let mut copied = 0;
    loop {
        let n = reader.read(&mut buffer).await?;
        if n == 0 {
            return Ok(copied);
        }
        writer.write_all(&buffer[..n]).await?;
        meter.written(&buffer[..n]).await;
        copied += n as u64;
    }
}

/// Limit scans to one file at a time. The cancellable service can drop this
/// future between reads or while another visible row owns the scanner.
static SCANNER: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub(crate) async fn read_digest(
    state: &AppState,
    path: &Path,
    expected: Option<i64>,
) -> AppResult<([u8; 32], String)> {
    let file = tokio::fs::File::open(path).await?;
    let before = file.metadata().await?;
    if !before.is_file()
        || before.len() == 0
        || expected.is_some_and(|size| size > 0 && size as u64 != before.len())
    {
        return Err(AppError::Io("Downloaded file has the wrong size".into()));
    }
    let version = stamp(&before);
    let mut meter = DownloadMeter::new(state.media_server.priority());
    let mut limited = file.take(before.len().saturating_add(1));
    let copied = copy_verified(&mut limited, &mut tokio::io::sink(), &mut meter).await?;
    if copied != before.len() || version != stamp(&tokio::fs::metadata(path).await?) {
        return Err(AppError::Io("File changed during verification".into()));
    }
    Ok((meter.finish(copied)?, version))
}

pub(crate) async fn verify(state: &AppState, id: &str) -> AppResult<bool> {
    let _guard = SCANNER.lock().await;
    let db = Arc::clone(&state.db);
    let root = state.download_dir();
    let id = id.to_owned();
    let candidate = blocking(move || {
        let Some(row) = db
            .get_download(&id)?
            .filter(|row| row.status == "completed")
        else {
            return Ok(None);
        };
        let path = Path::new(&row.file_path);
        if !checked_download(&root, path, row.expected_bytes()).is_ok_and(|file| file == path) {
            return Ok(None);
        }
        let version = stamp(&path.metadata()?);
        if db
            .download_proofs(&[&id])?
            .get(&id)
            .is_some_and(|proof| proof.stamp == version)
        {
            return Ok(None);
        }
        Ok(Some((row, version)))
    })
    .await?;
    let Some((row, expected_version)) = candidate else {
        return Ok(false);
    };
    let (digest, version) =
        read_digest(state, Path::new(&row.file_path), row.expected_bytes()).await?;
    if expected_version != version {
        return Ok(false);
    }
    let db = Arc::clone(&state.db);
    blocking(move || db.record_inspection(&row, &digest, &version)).await
}

/// A matching filename and length alone cannot identify a replacement.
/// Inspect the selected local file before taking the queue mutation lock.
pub(super) async fn check_replacement(
    state: &AppState,
    row: &crate::shared::models::DownloadRecord,
    path: &Path,
) -> AppResult<([u8; 32], String)> {
    let selected = path.to_owned();
    let original = row.clone();
    let db = state.db.clone();
    let root = state.download_dir();
    let expected = blocking(move || {
        if original.status != "completed" ||
            selected.file_name() != Path::new(&original.file_path).file_name() ||
            !selected.starts_with(&root) ||
            super::paths::inspect_download(&root.canonicalize()?, &selected, original.expected_bytes()).is_err() {
            return Err(AppError::Validation("Choose a matching file with the original name and size inside your downloads folder".into()));
        }
        Ok(db.download_proofs(&[&original.id])?.get(&original.id).map(|proof| proof.digest))
    }).await?;
    let checked = read_digest(state, path, row.expected_bytes()).await?;
    if expected.is_some_and(|digest| digest != checked.0) {
        return Err(AppError::Validation(
            "The selected file differs from the original download".into(),
        ));
    }
    Ok(checked)
}
