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

    pub(crate) async fn verify(
        &self,
        ids: Vec<String>,
        request_id: Option<String>,
    ) -> AppResult<bool> {
        if ids.len() > 8 || ids.iter().any(|id| id.len() > 128) {
            return Err(AppError::Validation(
                "Expected at most eight download IDs".into(),
            ));
        }
        self.state
            .cancellable(request_id, async {
                let mut updated = false;
                for id in ids {
                    // An inaccessible file should not prevent checking the rest.
                    match crate::infra::downloads::integrity::verify(&self.state, &id).await {
                        Ok(verified) => updated |= verified,
                        Err(AppError::Io(_) | AppError::NotFound) => continue,
                        Err(error) => return Err(error),
                    }
                }
                Ok(updated)
            })
            .await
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
            let records = if active_only && !offline {
                db.active_downloads()?
            } else {
                db.list_downloads()?
            };
            if offline {
                return offline_rows(&db, &root, records);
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

fn offline_rows(
    db: &crate::infra::sqlite::Db,
    root: &Path,
    mut records: Vec<DownloadRecord>,
) -> AppResult<Vec<DownloadRow>> {
    // Active and interrupted transfers can already have nonempty destination files.
    let mut tracked = std::collections::HashSet::new();
    records.retain(|row| {
        if row.status == "completed" {
            return true;
        }
        tracked.insert(std::path::PathBuf::from(&row.file_path));
        false
    });
    let mut rows = inspect_rows(db, root, records)?;
    tracked.extend(
        rows.iter()
            .map(|row| std::path::PathBuf::from(&row.record.file_path)),
    );
    crate::infra::downloads::offline::append_files(root, tracked, &mut rows);
    Ok(rows)
}

fn inspect_rows(
    db: &crate::infra::sqlite::Db,
    root: &Path,
    rows: Vec<DownloadRecord>,
) -> AppResult<Vec<DownloadRow>> {
    let ids = rows
        .iter()
        .filter(|row| row.status == "completed")
        .map(|row| row.id.as_str())
        .collect::<Vec<_>>();
    let proofs = db.download_proofs(&ids)?;
    rows.into_iter()
        .map(|mut record| {
            let mut file_health = None;
            let mut needs_verification = false;
            let mut duplicate = false;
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
                if file_health.is_none() {
                    if let Some(proof) = proofs.get(&record.id) {
                        if proof.changed {
                            file_health = Some(FileHealth::Changed);
                        }
                        if let Ok(metadata) = std::fs::metadata(&record.file_path) {
                            needs_verification =
                                crate::infra::downloads::integrity::stamp(&metadata) != proof.stamp;
                            duplicate = !needs_verification && proof.duplicate;
                        }
                    } else {
                        needs_verification = true;
                    }
                }
            }
            Ok(DownloadRow {
                record,
                file_health,
                needs_verification,
                duplicate,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infra::downloads::integrity::stamp;
    use crate::infra::sqlite::Db;

    #[test]
    fn offline_scans_files_without_history_and_skips_tracked_paths() {
        let db = Db::open_in_memory().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let folder = root.join("Ada/Album");
        std::fs::create_dir_all(&folder).unwrap();
        let path = folder.join("clip.MP4");
        std::fs::write(&path, b"video").unwrap();
        let record = DownloadRecord {
            id: "saved".into(),
            file_path: path.to_str().unwrap().into(),
            status: "completed".into(),
            ..Default::default()
        };
        let rows = offline_rows(&db, root, vec![record.clone()]).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].record.id, "saved");
        std::fs::write(root.join("empty.mp3"), []).unwrap();
        std::fs::write(root.join("tmp.mp4.part"), b"x").unwrap();
        std::fs::write(root.join("settings.json"), b"x").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&path, root.join("link.mp4")).unwrap();
        let rows = offline_rows(&db, root, vec![]).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].record.media_kind, "video");
        assert_eq!(rows[0].record.creator_name, "Ada");
        assert!(!rows[0].needs_verification);
        std::fs::write(root.join("cover.jpg"), b"image").unwrap();
        assert_eq!(offline_rows(&db, root, vec![]).unwrap().len(), 2);
        let partial = DownloadRecord {
            status: "downloading".into(),
            ..record
        };
        let rows = offline_rows(&db, root, vec![partial]).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].record.file_name, "cover.jpg");
    }

    #[test]
    fn displayed_rows_request_only_needed_checks_and_hide_changed_duplicates() {
        let db = Db::open_in_memory().unwrap();
        let root = tempfile::tempdir().unwrap();
        for id in ["a", "b", "c"] {
            let path = root.path().join(id);
            std::fs::write(&path, b"123").unwrap();
            let record = DownloadRecord {
                id: id.into(),
                file_path: path.to_string_lossy().to_string(),
                status: "queued".into(),
                downloaded_bytes: 3,
                ..Default::default()
            };
            db.insert_download(&record).unwrap();
            if id == "c" {
                db.update_download(id, 3, None, "completed", None).unwrap();
            } else {
                db.complete_download(&record, &[1; 32], &stamp(&path.metadata().unwrap()))
                    .unwrap();
            }
        }
        let check = |id: &str| {
            inspect_rows(
                &db,
                root.path(),
                vec![db.get_download(id).unwrap().unwrap()],
            )
            .unwrap()
            .pop()
            .unwrap()
        };
        let first = check("a");
        assert!(first.duplicate);
        assert!(!first.needs_verification);
        assert!(check("c").needs_verification);
        let file = root.path().join("a");
        std::fs::write(&file, b"ABC").unwrap();
        std::fs::File::options()
            .write(true)
            .open(&file)
            .unwrap()
            .set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000))
            .unwrap();
        assert!(check("a").needs_verification);
        db.record_inspection(&first.record, &[2; 32], &stamp(&file.metadata().unwrap()))
            .unwrap();
        let changed = check("a");
        assert_eq!(changed.file_health, Some(FileHealth::Changed));
        assert!(!changed.duplicate && !changed.needs_verification && !check("b").duplicate);
        let serialized = serde_json::to_value(&changed).unwrap();
        assert_eq!(serialized["fileHealth"], "changed");
        assert!(serialized.get("sha256").is_none());
    }
}
