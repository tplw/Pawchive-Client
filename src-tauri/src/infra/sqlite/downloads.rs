use super::{map_download, Db};
use crate::infra::archive_links;
use crate::infra::downloads::{Destination, WAITING};
use crate::shared::error::AppResult;
use crate::shared::models::{now_ts, BlockedCreator, DownloadFilter, DownloadRecord};
use rusqlite::{params, OptionalExtension};
use std::collections::{BTreeMap, HashSet};

type HistoryRows = (Vec<DownloadRecord>, BTreeMap<String, u32>, u32);

const DOWNLOAD_COLUMNS: &str = "d.id, d.url, d.file_path, d.file_name, d.media_kind, d.title,
    d.creator_name, d.service, d.creator_id, d.post_id, d.playlist_id,
    COALESCE(d.thumbnail_url,
      (SELECT i.thumbnail_url FROM playlist_items i
       WHERE i.media_url = d.url AND i.thumbnail_url IS NOT NULL LIMIT 1)
    ) AS thumbnail_url,
    d.total_bytes, d.downloaded_bytes, d.status, d.error, d.created_at, d.updated_at";

fn download_query(tail: &str) -> String {
    format!("SELECT {DOWNLOAD_COLUMNS} FROM downloads d {tail}")
}

impl Db {
    pub fn insert_download(&self, record: &DownloadRecord) -> AppResult<()> {
        self.with_conn(|conn| {
            conn.execute(
                "INSERT INTO downloads(id, url, file_path, file_name, media_kind, title,
                    creator_name, service, creator_id, post_id, playlist_id, thumbnail_url,
                    total_bytes, downloaded_bytes, status, error, created_at, updated_at)
                 VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)",
                params![
                    record.id,
                    archive_links::reference(&record.url).as_ref(),
                    record.file_path,
                    record.file_name,
                    record.media_kind,
                    record.title,
                    record.creator_name,
                    record.service,
                    record.creator_id,
                    record.post_id,
                    record.playlist_id,
                    archive_links::artwork(record.thumbnail_url.as_deref()),
                    record.total_bytes,
                    record.downloaded_bytes,
                    record.status,
                    record.error,
                    record.created_at,
                    record.updated_at
                ],
            )?;
            Ok(())
        })
    }

    pub fn update_download(
        &self,
        id: &str,
        downloaded_bytes: i64,
        total_bytes: Option<i64>,
        status: &str,
        error: Option<&str>,
    ) -> AppResult<()> {
        self.with_conn(|conn| {
            let changed = conn.execute(
                "UPDATE downloads SET downloaded_bytes = ?2, total_bytes = ?3,
                    status = ?4, error = ?5, updated_at = ?6
                 WHERE id = ?1 AND status IN ('queued', 'downloading')",
                params![id, downloaded_bytes, total_bytes, status, error, now_ts()],
            )?;
            if changed != 1 {
                return Err(crate::shared::error::AppError::Cancelled);
            }
            Ok(())
        })
    }

    /// Put a finished/failed download back into the queue, keeping its id and
    /// metadata so the UI can retry it without creating a duplicate record.
    pub fn reset_download(&self, record: &DownloadRecord) -> AppResult<()> {
        self.requeue_download(record, None)
    }

    pub(crate) fn requeue_download(
        &self,
        record: &DownloadRecord,
        damaged_path: Option<&str>,
    ) -> AppResult<()> {
        self.with_conn(|conn| {
            let changed = conn.execute(
                "UPDATE downloads SET url = ?2, file_path = ?3, file_name = ?4,
                    thumbnail_url = ?5, total_bytes = NULL, downloaded_bytes = 0,
                    status = 'queued', error = NULL, updated_at = ?6
                 WHERE id = ?1 AND ((?7 IS NULL AND status IN ('failed', 'cancelled', 'paused'))
                     OR (status='completed' AND file_path=?7))",
                params![
                    record.id,
                    archive_links::reference(&record.url).as_ref(),
                    record.file_path,
                    record.file_name,
                    archive_links::artwork(record.thumbnail_url.as_deref()),
                    now_ts(),
                    damaged_path
                ],
            )?;
            if changed != 1 {
                return Err(crate::shared::error::AppError::Cancelled);
            }
            Ok(())
        })
    }

    /// Page before resolving thumbnail subqueries or touching the filesystem.
    /// Only fixed fragments are interpolated. Search punctuation stays literal.
    pub(crate) fn download_history(
        &self,
        filter: &DownloadFilter,
        blocked: &[BlockedCreator],
    ) -> AppResult<HistoryRows> {
        let order = match filter.sort.as_str() {
            "oldest" => "d.created_at ASC, d.rowid ASC",
            "largest" => "COALESCE(d.total_bytes,d.downloaded_bytes) DESC, d.created_at DESC, d.rowid DESC",
            "name" => "COALESCE(NULLIF(d.title,''), d.file_name) COLLATE NOCASE, d.created_at DESC, d.rowid DESC",
            _ => "d.created_at DESC, d.rowid DESC",
        };
        let excluded: Vec<_> = blocked
            .iter()
            .map(|entry| format!("{}:{}", entry.service, entry.id).to_lowercase())
            .collect();
        let excluded = serde_json::to_string(&excluded)
            .map_err(|e| crate::shared::error::AppError::Internal(e.to_string()))?;
        let visible = "(?1='[]' OR lower(d.service || ':' || d.creator_id) NOT IN (SELECT value FROM json_each(?1)))";
        let conditions = format!("WHERE {visible}
          AND (?2='all' OR d.status=?2 OR (?2='active' AND d.status IN ('queued','downloading')))
          AND (?3='all' OR d.media_kind=?3 OR (?3='file' AND d.media_kind IN ('other','document')))
          AND (?4='' OR instr(lower(d.title || ' ' || d.file_name || ' ' || d.creator_name),lower(?4))>0)");
        self.with_conn(|conn| {
            let mut counts = BTreeMap::new();
            let mut grouped = conn.prepare(&format!(
                "SELECT d.status, COUNT(*) FROM downloads d WHERE {visible} GROUP BY d.status"
            ))?;
            for row in grouped.query_map([&excluded], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, u32>(1)?))
            })? {
                let (status, n) = row?;
                let status = if matches!(status.as_str(), "queued" | "downloading") {
                    "active".to_owned()
                } else {
                    status
                };
                *counts.entry(status).or_insert(0u32) += n;
            }
            counts.insert("all".to_owned(), counts.values().sum());
            let total = if filter.media == "all" && filter.search.is_empty() {
                counts.get(&filter.status).copied().unwrap_or(0)
            } else {
                conn.query_row(
                    &format!("SELECT COUNT(*) FROM downloads d {conditions}"),
                    params![excluded, filter.status, filter.media, filter.search],
                    |row| row.get(0),
                )?
            };
            let sql = download_query(&format!("{conditions} ORDER BY {order} LIMIT 80 OFFSET ?5"));
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt
                .query_map(
                    params![
                        excluded,
                        filter.status,
                        filter.media,
                        filter.search,
                        filter.offset
                    ],
                    map_download,
                )?
                .collect::<Result<Vec<_>, _>>()?;
            Ok((rows, counts, total))
        })
    }

    pub(crate) fn relink_download(&self, id: &str, previous: &str, path: &str) -> AppResult<bool> {
        self.with_conn(|conn| {
            Ok(conn.execute(
            "UPDATE downloads SET file_path=?3 WHERE id=?1 AND file_path=?2 AND status='completed'
              AND NOT EXISTS (SELECT 1 FROM downloads WHERE id<>?1 AND file_path=?3)",
            params![id,previous,path])? == 1)
        })
    }

    pub fn list_downloads(&self) -> AppResult<Vec<DownloadRecord>> {
        self.download_rows("ORDER BY d.created_at DESC")
    }

    pub fn active_downloads(&self) -> AppResult<Vec<DownloadRecord>> {
        self.download_rows("WHERE d.status IN ('queued','downloading') ORDER BY d.created_at DESC")
    }

    fn download_rows(&self, tail: &str) -> AppResult<Vec<DownloadRecord>> {
        self.with_conn(|conn| {
            let sql = download_query(tail);
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt
                .query_map([], map_download)?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    pub fn downloads_for_post(
        &self,
        service: &str,
        creator_id: &str,
        post_id: &str,
    ) -> AppResult<Vec<DownloadRecord>> {
        self.with_conn(|conn| {
            let sql = download_query(
                "WHERE d.service = ?1 AND d.creator_id = ?2 AND d.post_id = ?3
                   AND d.status = 'completed'
                   AND NOT EXISTS (SELECT 1 FROM download_integrity f WHERE f.download_id=d.id AND f.changed=1)
                 ORDER BY d.created_at DESC",
            );
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt
                .query_map(params![service, creator_id, post_id], map_download)?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    pub fn download_urls(&self) -> AppResult<HashSet<String>> {
        self.with_conn(|conn| {
            let mut stmt = conn.prepare("SELECT url FROM downloads")?;
            let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
            Ok(rows.collect::<Result<HashSet<_>, _>>()?)
        })
    }

    pub fn get_download(&self, id: &str) -> AppResult<Option<DownloadRecord>> {
        self.with_conn(|conn| {
            Ok(conn
                .query_row(
                    &download_query("WHERE d.id = ?1"),
                    params![id],
                    map_download,
                )
                .optional()?)
        })
    }

    #[cfg(test)]
    pub fn set_download_path(&self, id: &str, file_path: &str) -> AppResult<()> {
        self.with_conn(|conn| {
            conn.execute(
                "UPDATE downloads SET file_path = ?2 WHERE id = ?1",
                params![id, file_path],
            )?;
            Ok(())
        })
    }

    pub fn delete_download(&self, id: &str) -> AppResult<()> {
        self.with_conn(|conn| {
            conn.execute("DELETE FROM downloads WHERE id = ?1", params![id])?;
            Ok(())
        })
    }

    pub fn clear_completed_downloads(&self) -> AppResult<Vec<DownloadRecord>> {
        self.with_conn(|conn| {
            let sql = download_query("WHERE d.status = 'completed'");
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt
                .query_map([], map_download)?
                .collect::<Result<Vec<_>, _>>()?;
            conn.execute("DELETE FROM downloads WHERE status = 'completed'", [])?;
            Ok(rows)
        })
    }

    pub fn clear_all_downloads(&self) -> AppResult<Vec<DownloadRecord>> {
        self.with_conn(|conn| {
            let records = {
                let sql = download_query("");
                let mut stmt = conn.prepare(&sql)?;
                let mut records = Vec::new();
                let rows = stmt.query_map([], map_download)?;
                for row in rows {
                    records.push(row?);
                }
                records
            };
            conn.execute("DELETE FROM downloads", [])?;
            Ok(records)
        })
    }

    pub fn reset_stale_downloads(&self) -> AppResult<Vec<String>> {
        self.with_conn(|conn| {
            // Collect the destination paths before flipping the rows so the
            // caller can also remove the interrupted partial files.
            let paths = {
                let mut statement = conn.prepare(
                    "SELECT file_path FROM downloads WHERE status IN ('queued', 'downloading')
                   AND id NOT IN (SELECT download_id FROM download_drive_waits)",
                )?;
                let rows = statement
                    .query_map([], |row| row.get::<_, String>(0))?
                    .collect::<Result<Vec<_>, _>>()?;
                rows
            };
            conn.execute(
                "UPDATE downloads SET status = 'failed', error = 'Interrupted by app restart',
                 updated_at = ?1 WHERE status IN ('queued', 'downloading')
                   AND id NOT IN (SELECT download_id FROM download_drive_waits)",
                params![now_ts()],
            )?;
            Ok(paths)
        })
    }

    pub(crate) fn wait_for_drive(
        &self,
        row: &DownloadRecord,
        drive: &Destination,
    ) -> AppResult<()> {
        let Some(binding) = &drive.binding else {
            return Err(crate::shared::error::AppError::Cancelled);
        };
        self.with_conn(|conn| {
            let tx = conn.unchecked_transaction()?;
            let changed = tx.execute(
                "UPDATE downloads SET status='queued', error=?3, downloaded_bytes=?4,
                    total_bytes=?5, updated_at=?6
                 WHERE id=?1 AND file_path=?2 AND status IN ('queued','downloading')",
                params![
                    row.id,
                    row.file_path,
                    WAITING,
                    row.downloaded_bytes,
                    row.total_bytes,
                    now_ts()
                ],
            )?;
            if changed != 1 {
                return Err(crate::shared::error::AppError::Cancelled);
            }
            tx.execute(
                "INSERT OR REPLACE INTO download_drive_waits(download_id,root,binding,file_key)
                 VALUES(?1,?2,?3,?4)",
                params![
                    row.id,
                    drive.root.to_string_lossy(),
                    binding,
                    drive.file_key
                ],
            )?;
            tx.commit()?;
            Ok(())
        })
    }

    pub(crate) fn retarget_waiting_download(
        &self,
        previous: &str,
        record: &DownloadRecord,
        key: &str,
    ) -> AppResult<()> {
        self.with_conn(|conn| {
            let tx = conn.unchecked_transaction()?;
            let rows = tx.execute(
                "UPDATE downloads SET file_path=?3, file_name=?4
                 WHERE id=?1 AND file_path=?2 AND status='queued'",
                params![record.id, previous, record.file_path, record.file_name],
            )?;
            let waits = tx.execute(
                "UPDATE download_drive_waits SET file_key=?2 WHERE download_id=?1",
                params![record.id, key],
            )?;
            if rows != 1 || waits != 1 {
                return Err(crate::shared::error::AppError::Cancelled);
            }
            tx.commit()?;
            Ok(())
        })
    }

    pub(crate) fn drive_waits(&self) -> AppResult<Vec<(DownloadRecord, Destination)>> {
        self.with_conn(|conn| {
            let mut statement = conn.prepare(&format!(
                "SELECT {DOWNLOAD_COLUMNS},w.root,w.binding,w.file_key
                 FROM download_drive_waits w JOIN downloads d ON d.id=w.download_id
                 WHERE d.status='queued' ORDER BY d.created_at,d.rowid"
            ))?;
            let rows = statement.query_map([], |row| {
                Ok((
                    map_download(row)?,
                    Destination {
                        root: std::path::PathBuf::from(row.get::<_, String>(18)?),
                        binding: Some(row.get(19)?),
                        file_key: row.get(20)?,
                        opened: false,
                    },
                ))
            })?;
            Ok(rows.collect::<Result<_, _>>()?)
        })
    }

    /* ------------------------------ playback ------------------------------- */
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shared::models::{BlockedCreator, DownloadFilter};

    #[test]
    fn history_filters_before_paging_and_relinks_only_unclaimed_files() {
        let db = Db::open_in_memory().unwrap();
        for n in 0..85 {
            db.insert_download(&DownloadRecord {
                id: n.to_string(),
                title: format!("Clip {n}%"),
                media_kind: "video".into(),
                status: if n == 2 { "downloading" } else { "completed" }.into(),
                service: "patreon".into(),
                creator_id: if n == 3 { "blocked" } else { "artist" }.into(),
                file_path: format!("/{n}"),
                created_at: n,
                ..Default::default()
            })
            .unwrap();
        }
        let blocked = [BlockedCreator {
            service: "Patreon".into(),
            id: "BLOCKED".into(),
            name: String::new(),
        }];
        let mut filter = DownloadFilter {
            status: "completed".into(),
            media: "video".into(),
            search: "CLIP".into(),
            sort: "oldest".into(),
            offset: 80,
        };
        let (rows, counts, total) = db.download_history(&filter, &blocked).unwrap();
        assert_eq!(counts["active"], 1);
        assert_eq!(counts["all"], 84);
        assert_eq!(total, 83);
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0].id, "82");
        filter.search = " 4%".into();
        filter.offset = 0;
        let (rows, _, total) = db.download_history(&filter, &blocked).unwrap();
        assert_eq!(total, 1);
        assert_eq!(rows[0].id, "4");
        assert!(!db.relink_download("4", "/4", "/5").unwrap());
        assert!(db.relink_download("4", "/4", "/new").unwrap());
        assert!(!db.relink_download("4", "/4", "/stale").unwrap());
    }
}
