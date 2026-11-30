use crate::app::state::AppState;
use crate::features::posts::summary::{
    mark_thumbnail_attempted, post_thumbnail, thumbnail_attempted,
};
use crate::shared::error::{AppError, AppResult};
use crate::shared::models::{
    CreatorDownloadRequest, CreatorDownloadResult, DownloadRecord, DownloadRequest,
};
use crate::shared::task::blocking;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::AppHandle;

/// Download queue commands and download-list thumbnail enrichment.
pub(crate) struct DownloadService {
    state: AppState,
}

impl DownloadService {
    pub(crate) fn new(state: AppState) -> Self {
        Self { state }
    }

    pub(crate) async fn start(
        &self,
        app: &AppHandle,
        request: DownloadRequest,
    ) -> AppResult<DownloadRecord> {
        crate::infra::downloads::enqueue(&self.state, app, request).await
    }

    pub(crate) async fn download_post(
        &self,
        app: &AppHandle,
        service: &str,
        creator_id: &str,
        post_id: &str,
    ) -> AppResult<u64> {
        crate::infra::downloads::download_post(&self.state, app, service, creator_id, post_id).await
    }

    pub(crate) async fn download_playlist(
        &self,
        app: &AppHandle,
        playlist_id: i64,
    ) -> AppResult<u64> {
        crate::infra::downloads::download_playlist(&self.state, app, playlist_id).await
    }

    pub(crate) async fn download_creator_posts(
        &self,
        app: &AppHandle,
        request: CreatorDownloadRequest,
    ) -> AppResult<CreatorDownloadResult> {
        crate::infra::downloads::download_creator_posts(&self.state, app, request).await
    }

    pub(crate) async fn cancel(&self, id: &str) -> AppResult<()> {
        crate::infra::downloads::cancel(&self.state, id).await
    }

    pub(crate) async fn delete(&self, id: &str) -> AppResult<()> {
        crate::infra::downloads::delete(&self.state, id).await
    }

    pub(crate) async fn retry(&self, app: &AppHandle, id: &str) -> AppResult<DownloadRecord> {
        crate::infra::downloads::retry(&self.state, app, id).await
    }

    pub(crate) async fn clear_completed(&self) -> AppResult<u64> {
        crate::infra::downloads::clear_completed(&self.state).await
    }

    pub(crate) async fn clear_all(&self) -> AppResult<u64> {
        crate::infra::downloads::clear_all(&self.state).await
    }

    pub(crate) async fn list(&self) -> AppResult<Vec<DownloadRecord>> {
        let download_dir = self.state.download_dir();
        let db = Arc::clone(&self.state.db);
        let mut records = blocking(move || {
            let mut records = db.list_downloads()?;
            for record in &mut records {
                let original = std::path::Path::new(&record.file_path);
                if original.exists() {
                    continue;
                }
                if let Some(path) = relocated_download_path(&download_dir, original) {
                    let path = path.to_string_lossy().to_string();
                    let _ = db.set_download_path(&record.id, &path);
                    record.file_path = path;
                }
            }
            Ok(records)
        })
        .await?;

        let pending: Vec<DownloadRecord> = records
            .iter()
            .filter(|record| {
                record.thumbnail_url.is_none()
                    && (record.media_kind == "video" || record.media_kind == "audio")
                    && !thumbnail_attempted(&record.id)
            })
            .take(8)
            .cloned()
            .collect();
        for record in pending {
            mark_thumbnail_attempted(&record.id);
            if let Ok(post) = self
                .state
                .api
                .post(&record.service, &record.creator_id, &record.post_id, None)
                .await
            {
                if let Some(thumbnail) = post_thumbnail(&self.state, &post) {
                    let db = Arc::clone(&self.state.db);
                    let id = record.id.clone();
                    let stored = thumbnail.clone();
                    let _ = blocking(move || db.set_download_thumbnail(&id, &stored)).await;
                    if let Some(target) = records.iter_mut().find(|entry| entry.id == record.id) {
                        target.thumbnail_url = Some(thumbnail);
                    }
                }
            }
        }
        Ok(records)
    }

    pub(crate) fn open_folder(&self) -> AppResult<()> {
        let dir = self.state.download_dir();
        std::fs::create_dir_all(&dir)?;
        tauri_plugin_opener::open_path(dir, None::<&str>)
            .map_err(|e| AppError::Io(format!("could not open downloads folder: {e}")))
    }
}

/// Locate a downloaded file under the current download root after the app
/// container moved. Creator batches keep the creator folder name, so prefer
/// the same one-level subfolder and only then fall back to the flat name.
fn relocated_download_path(download_dir: &Path, file_path: &Path) -> Option<PathBuf> {
    let name = file_path.file_name()?;
    if let Some(parent) = file_path.parent().and_then(|path| path.file_name()) {
        let nested = download_dir.join(parent).join(name);
        if nested.exists() {
            return Some(nested);
        }
    }
    let direct = download_dir.join(name);
    direct.exists().then_some(direct)
}

#[cfg(test)]
mod tests {
    use super::relocated_download_path;
    use std::fs;

    #[test]
    fn relocates_flat_and_creator_folder_downloads() {
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join("flat.mp4"), b"x").unwrap();
        assert_eq!(
            relocated_download_path(root.path(), std::path::Path::new("/old/Downloads/flat.mp4")),
            Some(root.path().join("flat.mp4"))
        );

        let creator = root.path().join("Ada");
        fs::create_dir_all(&creator).unwrap();
        fs::write(creator.join("clip.mp4"), b"x").unwrap();
        assert_eq!(
            relocated_download_path(
                root.path(),
                std::path::Path::new("/old/Downloads/Ada/clip.mp4"),
            ),
            Some(creator.join("clip.mp4"))
        );

        // A flat file that shares the name must not shadow the creator
        // subfolder download after a container move.
        fs::write(root.path().join("clip.mp4"), b"flat").unwrap();
        assert_eq!(
            relocated_download_path(
                root.path(),
                std::path::Path::new("/old/Downloads/Ada/clip.mp4"),
            ),
            Some(creator.join("clip.mp4"))
        );

        assert_eq!(
            relocated_download_path(
                root.path(),
                std::path::Path::new("/old/Downloads/missing.mp4")
            ),
            None
        );
    }
}
