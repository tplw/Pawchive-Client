//! Keep a suspended transfer attached to the original drive and directory.

use crate::shared::error::{AppError, AppResult};
use crate::shared::task::blocking;
use std::fs::Metadata;
use std::path::{Path, PathBuf};

pub(crate) const WAITING: &str = "Waiting for the original download drive to reconnect.";

#[derive(Clone)]
pub(crate) struct Destination {
    pub root: PathBuf,
    pub binding: Option<String>,
    pub file_key: String,
    pub opened: bool,
}

fn file_key(metadata: &Metadata) -> String {
    let created = metadata
        .created()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |t| t.as_nanos());
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        format!("{}:{created}", metadata.ino())
    }
    #[cfg(not(unix))]
    created.to_string()
}

fn directory_key(path: &Path) -> Option<String> {
    use sha2::{Digest, Sha256};
    let dir = path.metadata().ok()?;
    if !dir.is_dir() {
        return None;
    }
    let volume = super::storage::volume(path)?;
    Some(format!(
        "{:x}",
        Sha256::digest(format!("{volume}:{}", file_key(&dir)))
    ))
}

impl Destination {
    pub(super) async fn capture(root: &Path, default: &Path, path: &Path) -> AppResult<Self> {
        let custom = root != default;
        let root = root.to_owned();
        let path = path.to_owned();
        blocking(move || {
            let binding = if custom { directory_key(&root) } else { None };
            let metadata = std::fs::symlink_metadata(&path)?;
            if !metadata.is_file()
                || metadata.len() != 0
                || !path.canonicalize()?.starts_with(root.canonicalize()?)
            {
                return Err(AppError::Io("Reserved download path changed".into()));
            }
            Ok(Self {
                root,
                binding,
                file_key: file_key(&metadata),
                opened: false,
            })
        })
        .await
    }

    pub(super) async fn connected(&self) -> bool {
        let Some(expected) = &self.binding else {
            return true;
        };
        let root = self.root.clone();
        blocking(move || Ok(directory_key(&root)))
            .await
            .ok()
            .flatten()
            .as_ref()
            == Some(expected)
    }

    pub(super) async fn disconnected(&self) {
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(5)).await;
            if !self.connected().await {
                return;
            }
        }
    }

    pub(super) async fn wait(
        &self,
        token: &tokio_util::sync::CancellationToken,
        selected: impl Fn() -> PathBuf,
    ) -> AppResult<()> {
        loop {
            if token.is_cancelled() {
                return Err(AppError::Cancelled);
            }
            if selected() != self.root {
                return Err(AppError::Io(
                    "Downloads folder changed. Retry in the new folder.".into(),
                ));
            }
            if self.connected().await {
                return Ok(());
            }
            tokio::select! {
                _ = token.cancelled() => return Err(AppError::Cancelled),
                _ = tokio::time::sleep(std::time::Duration::from_secs(5)) => {}
            }
        }
    }

    /// Use the verified, still-empty reservation. In particular, never
    /// truncate a replacement path or create a file on another volume.
    pub(super) async fn open(&mut self, path: &Path) -> AppResult<tokio::fs::File> {
        if !self.owns(path).await {
            return Err(AppError::Io("Reserved download path changed".into()));
        }
        let file = tokio::fs::OpenOptions::new().write(true).open(path).await?;
        let meta = file.metadata().await?;
        if !meta.is_file() || meta.len() != 0 || file_key(&meta) != self.file_key {
            return Err(AppError::Io("Reserved download path changed".into()));
        }
        self.opened = true;
        Ok(file)
    }

    pub(super) async fn can_cleanup(&self, path: &Path) -> bool {
        self.owns(path).await
            && (self.opened || tokio::fs::metadata(path).await.is_ok_and(|m| m.len() == 0))
    }

    pub(super) async fn prepare_retry(
        &mut self,
        state: &crate::app::state::AppState,
        record: &mut crate::shared::models::DownloadRecord,
    ) -> AppResult<()> {
        self.opened = false;
        let old = Path::new(&record.file_path);
        if self.owns(old).await && tokio::fs::metadata(old).await.is_ok_and(|m| m.len() == 0) {
            return Ok(());
        }
        // The old non-empty path could now belong to the user. Keep it
        // untouched and reserve a fresh path in the original directory.
        let parent = old
            .parent()
            .filter(|dir| dir.starts_with(&self.root))
            .ok_or_else(|| AppError::Io("Missing download directory".into()))?;
        if !tokio::fs::canonicalize(parent)
            .await?
            .starts_with(tokio::fs::canonicalize(&self.root).await?)
        {
            return Err(AppError::Io("Download directory changed".into()));
        }
        let (name, path) = super::reserve_unique_path(
            parent,
            &crate::shared::security::safe_filename(&record.file_name),
        )
        .await?;
        let fresh = Self::capture(&self.root, &state.default_download_dir, &path).await?;
        if fresh.binding != self.binding {
            return Err(AppError::Io("Download drive changed".into()));
        }
        let mut updated = record.clone();
        updated.file_path = path.to_string_lossy().into_owned();
        updated.file_name = name;
        let db = state.db.clone();
        let previous = record.file_path.clone();
        let new_key = fresh.file_key.clone();
        let result = blocking(move || {
            db.retarget_waiting_download(&previous, &updated, &new_key)?;
            Ok(updated)
        })
        .await;
        if result.is_err() && fresh.can_cleanup(&path).await {
            super::remove_if_inside(&fresh.root, &path).await;
        }
        *record = result?;
        *self = fresh;
        Ok(())
    }

    pub(super) async fn owns(&self, path: &Path) -> bool {
        self.connected().await
            && tokio::fs::symlink_metadata(path)
                .await
                .is_ok_and(|m| m.is_file() && file_key(&m) == self.file_key)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infra::sqlite::Db;
    use crate::shared::models::DownloadRecord;

    #[tokio::test]
    async fn reconnect_requires_the_original_directory_and_reservation() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("disk");
        let detached = tmp.path().join("removed");
        tokio::fs::create_dir(&root).await.unwrap();
        let path = root.join("movie.mp4");
        tokio::fs::File::create_new(&path).await.unwrap();
        let drive = Destination::capture(&root, tmp.path(), &path)
            .await
            .unwrap();
        assert!(drive.connected().await);
        assert!(drive.owns(&path).await);
        tokio::fs::rename(&root, &detached).await.unwrap();
        assert!(!drive.connected().await);
        assert!(!root.exists());
        tokio::fs::create_dir(&root).await.unwrap();
        tokio::fs::write(&path, b"someone else's file")
            .await
            .unwrap();
        assert!(!drive.connected().await);
        assert!(!drive.owns(&path).await);
        tokio::fs::rename(&root, tmp.path().join("another"))
            .await
            .unwrap();
        tokio::fs::rename(&detached, &root).await.unwrap();
        assert!(drive.connected().await && drive.owns(&path).await);
        tokio::fs::rename(&path, root.join("old")).await.unwrap();
        tokio::fs::write(&path, b"replacement").await.unwrap();
        assert!(!drive.owns(&path).await);
    }

    #[tokio::test]
    async fn reconnect_wait_honors_cancel_and_refuses_an_edited_file() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("usb");
        tokio::fs::create_dir(&root).await.unwrap();
        let path = root.join("reserved");
        tokio::fs::File::create_new(&path).await.unwrap();
        let mut drive = Destination::capture(&root, tmp.path(), &path)
            .await
            .unwrap();
        let parked = tmp.path().join("parked");
        tokio::fs::rename(&root, &parked).await.unwrap();
        let token = tokio_util::sync::CancellationToken::new();
        let wait = drive.wait(&token, || root.clone());
        let cancel = async {
            tokio::task::yield_now().await;
            token.cancel();
        };
        let (result, ()) = tokio::join!(wait, cancel);
        assert!(matches!(result, Err(AppError::Cancelled)));
        assert!(!root.exists());
        tokio::fs::rename(&parked, &root).await.unwrap();
        tokio::fs::write(&path, b"not empty").await.unwrap();
        assert!(drive.open(&path).await.is_err());
        assert!(!drive.can_cleanup(&path).await);
        assert_eq!(tokio::fs::read(&path).await.unwrap(), b"not empty");
    }

    #[test]
    fn restart_requeues_only_transfers_waiting_for_a_drive() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("db");
        let db = Db::open(&path).unwrap();
        let row = |id: &str, status: &str| DownloadRecord {
            id: id.into(),
            status: status.into(),
            file_name: format!("{id}.mp4"),
            file_path: format!("/external/{id}.mp4"),
            ..Default::default()
        };
        for (id, status) in [
            ("manual", "paused"),
            ("live", "downloading"),
            ("cancelled", "cancelled"),
            ("drive", "downloading"),
        ] {
            db.insert_download(&row(id, status)).unwrap();
        }
        let destination = Destination {
            root: "/external".into(),
            binding: Some("original".into()),
            file_key: "file".into(),
            opened: false,
        };
        db.wait_for_drive(&row("drive", "downloading"), &destination)
            .unwrap();
        assert!(db
            .wait_for_drive(&row("manual", "paused"), &destination)
            .is_err());
        drop(db);
        let db = Db::open(&path).unwrap();
        assert_eq!(
            db.reset_stale_downloads().unwrap(),
            vec!["/external/live.mp4"]
        );
        let waiting = db.drive_waits().unwrap();
        assert_eq!(waiting.len(), 1);
        assert_eq!(waiting[0].0.id, "drive");
        assert_eq!(waiting[0].1.binding.as_deref(), Some("original"));
        assert_eq!(db.get_download("manual").unwrap().unwrap().status, "paused");
        assert_eq!(
            db.get_download("cancelled").unwrap().unwrap().status,
            "cancelled"
        );
        db.update_download("drive", 3, None, "paused", None)
            .unwrap();
        assert!(db.drive_waits().unwrap().is_empty());
    }
}
