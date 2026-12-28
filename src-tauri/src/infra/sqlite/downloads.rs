use super::{map_download, Db};
use crate::infra::archive_links;
use crate::infra::downloads::{Destination, InterruptedFile, WAITING};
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

fn history_order(sort: &str) -> &'static str {
    match sort {
        "oldest" => "d.created_at ASC, d.rowid ASC",
        "largest" => "COALESCE(d.total_bytes,d.downloaded_bytes) DESC, d.created_at DESC, d.rowid DESC",
        "name" => "COALESCE(NULLIF(d.title,''), d.file_name) COLLATE NOCASE, d.created_at DESC, d.rowid DESC",
        _ => "d.created_at DESC, d.rowid DESC",
    }
}

fn history_counts(
    conn: &rusqlite::Connection,
    conditions: &str,
    visibility_args: &[&dyn rusqlite::ToSql],
) -> AppResult<BTreeMap<String, u32>> {
    // SQLite can count an entire unfiltered table by walking its
    // B-tree pages. Only the much smaller outstanding index needs a
    // per-row count. Exclusions require inspecting each creator.
    let mut counts = BTreeMap::new();
    let grouped_sql = if visibility_args.is_empty() {
        "SELECT status,COUNT(*) FROM downloads WHERE status <> 'completed' GROUP BY status"
            .to_owned()
    } else {
        format!("SELECT d.status,COUNT(*) FROM downloads d {conditions} GROUP BY d.status")
    };
    let mut grouped = conn.prepare(&grouped_sql)?;
    for row in grouped.query_map(visibility_args, |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, u32>(1)?))
    })? {
        let (status, n) = row?;
        let group = match status.as_str() {
            "queued" | "downloading" => "active".to_owned(),
            _ => status,
        };
        *counts.entry(group).or_insert(0u32) += n;
    }
    let counted: u32 = counts.values().sum();
    if visibility_args.is_empty() {
        let all: u32 = conn.query_row("SELECT COUNT(*) FROM downloads", [], |r| r.get(0))?;
        if all > counted {
            counts.insert("completed".to_owned(), all - counted);
        }
        counts.insert("all".to_owned(), all);
    } else {
        counts.insert("all".to_owned(), counted);
    }
    Ok(counts)
}

impl Db {
    #[cfg(test)]
    pub fn insert_download(&self, record: &DownloadRecord) -> AppResult<()> {
        self.insert_reserved_download(record, None)
    }

    pub(crate) fn insert_reserved_download(
        &self,
        record: &DownloadRecord,
        reservation: Option<&str>,
    ) -> AppResult<()> {
        self.with_conn(|conn| {
            conn.execute(
                "INSERT INTO downloads(id, url, file_path, file_name, media_kind, title,
                    creator_name, service, creator_id, post_id, playlist_id, thumbnail_url,
                    total_bytes, downloaded_bytes, status, error, created_at, updated_at, reservation_key)
                 VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)",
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
                    record.updated_at,
                    reservation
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
    #[cfg(test)]
    pub fn reset_download(&self, record: &DownloadRecord) -> AppResult<()> {
        self.requeue_download(record, None, None)
    }

    pub(crate) fn requeue_download(
        &self,
        record: &DownloadRecord,
        damaged_path: Option<&str>,
        reservation: Option<&str>,
    ) -> AppResult<()> {
        self.with_conn(|conn| {
            let changed = conn.execute(
                "UPDATE downloads SET url = ?2, file_path = ?3, file_name = ?4,
                    thumbnail_url = ?5, total_bytes = NULL, downloaded_bytes = 0,
                    status = 'queued', error = NULL, updated_at = ?6, reservation_key = ?8
                 WHERE id = ?1 AND ((?7 IS NULL AND status IN ('failed', 'cancelled', 'paused'))
                     OR (status='completed' AND file_path=?7))",
                params![
                    record.id,
                    archive_links::reference(&record.url).as_ref(),
                    record.file_path,
                    record.file_name,
                    archive_links::artwork(record.thumbnail_url.as_deref()),
                    now_ts(),
                    damaged_path,
                    reservation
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
        let order = history_order(&filter.sort);
        let excluded: Vec<_> = blocked
            .iter()
            .map(|entry| format!("{}:{}", entry.service, entry.id).to_lowercase())
            .collect();
        let excluded = serde_json::to_string(&excluded)
            .map_err(|e| crate::shared::error::AppError::Internal(e.to_string()))?;
        self.with_conn(|conn| {
            // Keep optional filters out of the query when unused. An OR
            // against a parameter hides status and sort indexes from SQLite.
            let mut args: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(5);
            let mut conditions = String::from("WHERE 1");
            if !blocked.is_empty() {
                conditions.push_str(" AND lower(d.service || ':' || d.creator_id) NOT IN (SELECT value FROM json_each(?))");
                args.push(&excluded);
            }
            let counts = history_counts(conn, &conditions, &args)?;
            match filter.status.as_str() {
                "all" => {}
                "active" => conditions.push_str(" AND d.status IN ('queued','downloading')"),
                "completed" => conditions.push_str(" AND d.status='completed'"),
                _ => {
                    conditions.push_str(" AND d.status <> 'completed' AND d.status=?");
                    args.push(&filter.status);
                }
            }
            match filter.media.as_str() {
                "all" => {}
                "file" => conditions.push_str(" AND d.media_kind IN ('file','other','document')"),
                _ => {
                    conditions.push_str(" AND d.media_kind=?");
                    args.push(&filter.media);
                }
            }
            if !filter.search.is_empty() {
                conditions.push_str(" AND instr(lower(d.title || ' ' || d.file_name || ' ' || d.creator_name),lower(?))>0");
                args.push(&filter.search);
            }
            let total = if filter.media == "all"
                && filter.search.is_empty()
                && !matches!(filter.status.as_str(), "queued" | "downloading")
            {
                counts.get(&filter.status).copied().unwrap_or(0)
            } else {
                conn.query_row(
                    &format!("SELECT COUNT(*) FROM downloads d {conditions}"),
                    args.as_slice(),
                    |row| row.get(0),
                )?
            };
            let sql = download_query(&format!("{conditions} ORDER BY {order} LIMIT 80 OFFSET ?"));
            args.push(&filter.offset);
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt
                .query_map(args.as_slice(), map_download)?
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

    pub fn reset_stale_downloads(&self) -> AppResult<Vec<InterruptedFile>> {
        self.with_conn(|conn| {
            let tx = conn.unchecked_transaction()?;
            // Snapshot the original reservation before the status trigger
            // clears it. Never retire a job waiting for a drive.
            let files = {
                let mut statement = tx.prepare(
                    "SELECT file_path, reservation_key, status='downloading', total_bytes
                     FROM downloads WHERE status IN ('queued', 'downloading')
                       AND id NOT IN (SELECT download_id FROM download_drive_waits)",
                )?;
                let rows = statement.query_map([], |row| {
                    Ok(InterruptedFile {
                        path: row.get(0)?,
                        key: row.get(1)?,
                        writing: row.get(2)?,
                        total: row.get(3)?,
                    })
                })?;
                rows.collect::<Result<Vec<_>, _>>()?
            };
            if !files.is_empty() {
                tx.execute(
                    "UPDATE downloads SET status = 'failed', error = 'Interrupted by app restart',
                     updated_at = ?1 WHERE status IN ('queued', 'downloading')
                       AND id NOT IN (SELECT download_id FROM download_drive_waits)",
                    params![now_ts()],
                )?;
            }
            tx.commit()?;
            Ok(files)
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
        reservation: &str,
    ) -> AppResult<()> {
        self.with_conn(|conn| {
            let tx = conn.unchecked_transaction()?;
            let rows = tx.execute(
                "UPDATE downloads SET file_path=?3, file_name=?4, reservation_key=?5
                 WHERE id=?1 AND file_path=?2 AND status='queued'",
                params![
                    record.id,
                    previous,
                    record.file_path,
                    record.file_name,
                    reservation
                ],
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

    fn legacy_history(path: &std::path::Path) -> rusqlite::Connection {
        let conn = rusqlite::Connection::open(path).unwrap();
        for migration in &super::super::MIGRATIONS[..13] {
            conn.execute_batch(migration).unwrap();
        }
        conn.pragma_update(None, "user_version", 13).unwrap();
        conn
    }

    #[test]
    fn history_indexes_provide_the_complete_order_including_ties() {
        let db = Db::open_in_memory().unwrap();
        db.with_conn(|conn| {
            for (sort, filter, index) in [
                ("newest", "", "idx_downloads_created"),
                (
                    "oldest",
                    "WHERE d.status IN ('queued','downloading')",
                    "idx_active_downloads",
                ),
                ("name", "", "idx_downloads_by_name"),
                ("largest", "", "idx_downloads_by_size"),
                (
                    "newest",
                    "WHERE d.status <> 'completed' AND d.status='failed'",
                    "idx_downloads_outstanding",
                ),
            ] {
                let sql = download_query(&format!(
                    "{filter} ORDER BY {} LIMIT 80",
                    history_order(sort)
                ));
                let plan = conn
                    .prepare(&format!("EXPLAIN QUERY PLAN {sql}"))?
                    .query_map([], |row| row.get::<_, String>(3))?
                    .collect::<Result<Vec<_>, _>>()?
                    .join(" ");
                assert!(
                    plan.contains(index) && !plan.contains("TEMP B-TREE"),
                    "{sort}: {plan}"
                );
            }
            Ok(())
        })
        .unwrap();
    }

    #[test]
    #[ignore = "manual large-library timing check"]
    fn benchmark_download_history() {
        use std::time::Instant;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("history.sqlite3");
        let legacy = legacy_history(&path);
        legacy
            .execute_batch(
                "WITH RECURSIVE seq(i) AS (
                     VALUES(0) UNION ALL SELECT i+1 FROM seq WHERE i<100000
                 )
                 INSERT INTO downloads(id,url,file_path,file_name,media_kind,title,creator_name,
                         service,creator_id,post_id,total_bytes,status,created_at,updated_at)
                 SELECT i,'https://example.com/'||i,'/test/'||i,'file-'||i,
                     IIF(i%4=0,'audio','video'),'Clip '||(100000-i),'Creator '||(i%1000),
                     'patreon',i%1000,i,((i*7919)%100001)*1000000,
                     CASE WHEN i<4 THEN 'downloading' WHEN i%200=0 THEN 'failed'
                          ELSE 'completed' END, i/20, i/20 FROM seq;
                 INSERT INTO playback_progress(file_path,position,duration,updated_at)
                     SELECT file_path,10,100,unixepoch() FROM downloads;",
            )
            .unwrap();
        drop(legacy);
        let before = path.metadata().unwrap().len();
        let start = Instant::now();
        drop(Db::open(&path).unwrap());
        let elapsed = start.elapsed().as_secs_f64() * 1000.;
        let growth = (path.metadata().unwrap().len() as f64 - before as f64) / 1048576.;
        println!("history upgrade {elapsed:.2}ms, growth {growth:.2}MiB");
        fn median(mut run: impl FnMut()) -> f64 {
            let mut times = [0.; 7];
            for time in &mut times {
                let start = Instant::now();
                run();
                *time = start.elapsed().as_secs_f64() * 1000.;
            }
            times.sort_by(f64::total_cmp);
            times[3]
        }
        let reopen = median(|| {
            let db = Db::open(&path).unwrap();
            let _ = db.load_settings().unwrap();
            assert_eq!(db.prune_progress(180 * 86400).unwrap(), 0);
        });
        println!("reopen and prune {reopen:.2}ms");
        let db = Db::open(&path).unwrap();
        for (sort, status, offset, total) in [
            ("newest", "all", 0, 100001),
            ("newest", "all", 80000, 100001),
            ("oldest", "active", 0, 4),
            ("newest", "failed", 0, 500),
            ("name", "all", 0, 100001),
            ("largest", "all", 0, 100001),
        ] {
            let filter = DownloadFilter {
                search: String::new(),
                media: "all".into(),
                sort: sort.into(),
                status: status.into(),
                offset,
            };
            let ms = median(|| {
                let (rows, counts, matched) = db.download_history(&filter, &[]).unwrap();
                assert_eq!(
                    (counts["all"], counts["active"], matched),
                    (100001, 4, total)
                );
                assert_eq!(rows.len(), (total - offset).min(80) as usize);
            });
            println!("history {sort} {status} +{offset} {ms:.2}ms");
        }
    }

    #[test]
    fn history_sorts_equal_times_and_filters_across_pages_after_upgrade() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("history.db");
        // Simulate an existing library before the history indexes.
        {
            legacy_history(&path)
                .execute_batch(
                    "WITH RECURSIVE seq(i) AS (
                    VALUES(0) UNION ALL SELECT i+1 FROM seq WHERE i<99
                 )
                 INSERT INTO downloads(id,url,file_path,file_name,title,media_kind,downloaded_bytes,
                           total_bytes,status,created_at,updated_at)
                 SELECT i,'','/a/'||i,'clip',IIF(i=0,'','CLIP'),
                     CASE i%3 WHEN 0 THEN 'file' WHEN 1 THEN 'document' ELSE 'other' END,
                     i,IIF(i%2=0,100-i,NULL),
                     CASE WHEN i=1 THEN 'queued' WHEN i=99 THEN 'downloading' ELSE 'completed' END,
                     100,100 FROM seq;",
                )
                .unwrap();
        }
        let db = Db::open(&path).unwrap();
        let mut f = DownloadFilter {
            sort: "name".into(),
            search: String::new(),
            status: "all".into(),
            media: "file".into(),
            offset: 80,
        };
        let (page, counts, total) = db.download_history(&f, &[]).unwrap();
        assert_eq!((total, counts["active"], counts["completed"]), (100, 2, 98));
        assert_eq!(
            (page.len(), page[0].id.as_str(), page[19].id.as_str()),
            (20, "19", "0")
        );
        f.status = "active".into();
        f.sort = "oldest".into();
        f.offset = 0;
        let (page, _, _) = db.download_history(&f, &[]).unwrap();
        assert_eq!((page[0].id.as_str(), page[1].id.as_str()), ("1", "99"));
        f.status = "all".into();
        f.sort = "largest".into();
        let (page, _, _) = db.download_history(&f, &[]).unwrap();
        assert_eq!((page[0].id.as_str(), page[1].id.as_str()), ("0", "99"));
        f.media = "all".into();
        for (status, expected) in [
            ("queued", 1),
            ("downloading", 1),
            ("active", 2),
            ("completed", 98),
            ("failed", 0),
        ] {
            f.status = status.into();
            let (page, counts, total) = db.download_history(&f, &[]).unwrap();
            assert_eq!(total, expected);
            assert_eq!(page.len(), (total as usize).min(80));
            assert_eq!(counts["all"], 100);
        }
        f.status = "all".into();
        drop(db);
        let reopened = Db::open(&path).unwrap();
        assert_eq!(reopened.download_history(&f, &[]).unwrap().2, 100);
    }
}
