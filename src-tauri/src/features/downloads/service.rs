use crate::app::state::AppState;
use crate::features::library::artwork::{self, Missing};
use crate::infra::downloads::checked_download;
use crate::shared::error::{AppError, AppResult};
use crate::shared::models::{
    CreatorDownloadRequest, CreatorDownloadResult, DownloadFilter, DownloadPage, DownloadRecord,
    DownloadRequest, DownloadRow, FileHealth,
};
use crate::shared::task::blocking;
use std::path::Path;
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

    pub(crate) fn arm_wake(&self, at: Option<i64>) -> AppResult<()> {
        #[cfg(desktop)]
        return crate::infra::downloads::wake::arm(at);
        #[cfg(mobile)]
        {
            let _ = at;
            Err(AppError::Unavailable(
                "Scheduled launch requires desktop".into(),
            ))
        }
    }

    pub(crate) async fn pause(&self, id: &str) -> AppResult<()> {
        crate::infra::downloads::pause(&self.state, id).await
    }

    pub(crate) fn prioritize(&self, id: &str) -> AppResult<()> {
        if !self.state.download_gate.prioritize(id) {
            return Err(AppError::Validation(
                "Only queued downloads can be moved up".into(),
            ));
        }
        Ok(())
    }

    pub(crate) async fn concurrency(&self, limit: Option<usize>) -> AppResult<usize> {
        if let Some(limit) = limit {
            if !(1..=4).contains(&limit) {
                return Err(AppError::Validation(
                    "Choose between 1 and 4 simultaneous downloads".into(),
                ));
            }
            let db = Arc::clone(&self.state.db);
            let gate = Arc::clone(&self.state.download_gate);
            blocking(move || {
                db.set_raw_setting("parallel_downloads", &limit.to_string())?;
                gate.resize(limit);
                Ok(())
            })
            .await?;
        }
        Ok(self.state.download_gate.limit())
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

    pub(crate) async fn repair(
        &self,
        app: &AppHandle,
        id: &str,
        path: Option<String>,
    ) -> AppResult<DownloadRecord> {
        crate::infra::downloads::retry_or_repair(&self.state, app, id, true, path).await
    }

    pub(crate) async fn history(
        &self,
        filter: DownloadFilter,
        app: AppHandle,
    ) -> AppResult<DownloadPage> {
        let root = self.state.download_dir();
        let blocked = self.state.settings().blocked_creators;
        let db = Arc::clone(&self.state.db);
        let page = blocking(move || {
            let (rows, counts, total) = db.download_history(&filter, &blocked)?;
            Ok(DownloadPage {
                items: inspect_rows(&db, &root, rows)?,
                counts,
                total,
            })
        })
        .await?;
        self.schedule_artwork(app, &page.items);
        Ok(page)
    }

    pub(crate) async fn list(
        &self,
        offline: bool,
        active_only: bool,
        app: AppHandle,
    ) -> AppResult<Vec<DownloadRow>> {
        let root = self.state.download_dir();
        let db = Arc::clone(&self.state.db);
        let records = blocking(move || {
            let mut records = if active_only && !offline {
                db.active_downloads()?
            } else {
                db.list_downloads()?
            };
            if offline {
                records.retain(|row| row.status == "completed");
            }
            inspect_rows(&db, &root, records)
        })
        .await?;
        if !offline && !active_only {
            self.schedule_artwork(app, &records);
        }
        Ok(records)
    }

    fn schedule_artwork(&self, app: AppHandle, rows: &[DownloadRow]) {
        artwork::schedule(
            &self.state,
            Some(app),
            None,
            rows.iter()
                .map(|row| &row.record)
                .filter(|row| {
                    row.thumbnail_url.is_none()
                        && matches!(row.media_kind.as_str(), "audio" | "video")
                })
                .map(|row| Missing {
                    id: row.id.clone(),
                    service: &row.service,
                    creator: &row.creator_id,
                    post: &row.post_id,
                }),
        );
    }

    pub(crate) fn open_folder(&self) -> AppResult<()> {
        let dir = self.state.download_dir();
        if dir == self.state.default_download_dir {
            std::fs::create_dir_all(&dir)?;
        } else if !dir.is_dir() {
            return Err(crate::shared::error::AppError::Io(
                "Reconnect your download drive or choose a folder in Settings.".into(),
            ));
        }
        tauri_plugin_opener::open_path(dir, None::<&str>)
            .map_err(|e| AppError::Io(format!("could not open downloads folder: {e}")))
    }
}

fn inspect_rows(
    db: &crate::infra::sqlite::Db,
    root: &Path,
    rows: Vec<DownloadRecord>,
) -> AppResult<Vec<DownloadRow>> {
    rows.into_iter()
        .map(|mut record| {
            let mut file_health = None;
            if record.status == "completed" {
                let previous = Path::new(&record.file_path);
                match checked_download(root, previous, record.expected_bytes()) {
                    Ok(path) if path != previous => {
                        let path = path.to_string_lossy().to_string();
                        if db.relink_download(&record.id, &record.file_path, &path)? {
                            record.file_path = path;
                        } else {
                            file_health = Some(FileHealth::Missing);
                        }
                    }
                    Ok(_) => (),
                    Err(health) => file_health = Some(health),
                }
            }
            Ok(DownloadRow {
                record,
                file_health,
            })
        })
        .collect()
}
