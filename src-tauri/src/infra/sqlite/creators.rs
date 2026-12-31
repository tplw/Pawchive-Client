use super::{escape_like, map_creator, Db, SqlValue};
use crate::shared::error::AppResult;
use crate::shared::models::{now_ts, CreatorSummary, FavoriteCreatorSnapshot};
use rusqlite::{params, params_from_iter, OptionalExtension};

struct DirectoryPageIndex {
    version: i64,
    filter: String,
    order: &'static str,
    values: Vec<SqlValue>,
    total: i64,
}

pub(super) struct DirectoryReader {
    conn: rusqlite::Connection,
    index: Option<DirectoryPageIndex>,
}

impl DirectoryReader {
    pub(super) fn open(path: &std::path::Path) -> AppResult<Self> {
        let conn = rusqlite::Connection::open_with_flags(
            path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )?;
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        Ok(Self { conn, index: None })
    }
}

impl Db {
    pub fn sync_creators(&self, items: &[CreatorSummary]) -> AppResult<usize> {
        let mut conn = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        let tx = conn.transaction()?;
        let bulk = items.len() >= 1000
            && !tx.query_row("SELECT EXISTS(SELECT 1 FROM creators)", [], |r| {
                r.get::<_, bool>(0)
            })?;
        if bulk {
            tx.execute("INSERT INTO creator_bulk_import VALUES(1)", [])?;
        }
        {
            let mut stmt = tx.prepare(
                "INSERT INTO creators(service, id, name, public_id, indexed, updated, favorited, ever_imported)
                 VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                 ON CONFLICT(service, id) DO UPDATE SET
                    name = excluded.name,
                    public_id = excluded.public_id,
                    indexed = excluded.indexed,
                    updated = excluded.updated,
                    favorited = excluded.favorited,
                    ever_imported = excluded.ever_imported
                 WHERE (name, public_id, indexed, updated, favorited, ever_imported)
                    IS NOT (excluded.name, excluded.public_id, excluded.indexed,
                            excluded.updated, excluded.favorited, excluded.ever_imported)",
            )?;
            for item in items {
                stmt.execute(params![
                    item.service,
                    item.id,
                    item.name,
                    item.public_id,
                    item.indexed,
                    item.updated,
                    item.favorited.unwrap_or(0),
                    item.ever_imported.unwrap_or(true),
                ])?;
            }
        }
        if bulk {
            tx.execute_batch(
                "INSERT INTO creator_search(creator_search) VALUES('rebuild');
                DELETE FROM creator_bulk_import;",
            )?;
        }
        tx.commit()?;
        Ok(items.len())
    }

    pub fn creator_count(&self) -> AppResult<i64> {
        self.with_conn(
            |conn| Ok(conn.query_row("SELECT COUNT(*) FROM creators", [], |r| r.get(0))?),
        )
    }

    pub fn query_creators(
        &self,
        query: &str,
        service: Option<&str>,
        sort: &str,
        offset: i64,
        limit: i64,
        blocked: &[(String, String)],
    ) -> AppResult<(Vec<CreatorSummary>, i64)> {
        let mut where_parts: Vec<String> = Vec::new();
        let mut values: Vec<SqlValue> = Vec::new();
        let trimmed = query.trim();
        if !trimmed.is_empty() {
            where_parts.push(
                "(name LIKE ? ESCAPE '\\' OR public_id LIKE ? ESCAPE '\\' OR id LIKE ? ESCAPE '\\')"
                    .to_string(),
            );
            let pattern = format!("%{}%", escape_like(trimmed));
            values.push(SqlValue::Text(pattern.clone()));
            values.push(SqlValue::Text(pattern.clone()));
            values.push(SqlValue::Text(pattern));
        }
        if let Some(service) = service.filter(|s| !s.trim().is_empty()) {
            where_parts.push("service = ?".to_string());
            values.push(SqlValue::Text(service.to_string()));
        }
        // Filter blocked creators in SQL (case-insensitively, matching
        // is_creator_blocked) so the page, its total and has_more all agree.
        if !blocked.is_empty() {
            // Use one indexed NOT IN key. A tuple comparison scans the whole
            // blocklist on misses, and an OR chain hits SQLite's depth limit.
            where_parts.push(
                "json_array(service,id) COLLATE NOCASE NOT IN
                 (SELECT json_array(json_extract(value,'$[0]'),json_extract(value,'$[1]'))
                  FROM json_each(?))"
                    .into(),
            );
            values.push(SqlValue::Text(serde_json::to_string(blocked).map_err(
                |err| crate::shared::error::AppError::Internal(err.to_string()),
            )?));
        }
        let where_sql = if where_parts.is_empty() {
            String::new()
        } else {
            format!("WHERE {}", where_parts.join(" AND "))
        };
        let order_sql = match sort {
            "name" => "name COLLATE NOCASE ASC",
            "popular" => "favorited DESC, name COLLATE NOCASE ASC",
            "indexed" => "COALESCE(indexed, 0) DESC, name COLLATE NOCASE ASC",
            _ => "COALESCE(updated, 0) DESC, name COLLATE NOCASE ASC",
        };

        let read = |conn: &rusqlite::Connection, cache: &mut Option<DirectoryPageIndex>| {
            // Only the current substring search needs a full scan. Keep its
            // ordered rowids in a connection-local table so subsequent pages
            // can seek directly, without scanning or counting matches again.
            let tx = conn.unchecked_transaction()?;
            let mut replacement = None;
            let (source, mut page_values, total) = if trimmed.is_empty() {
                let total = tx.query_row(
                    &format!("SELECT COUNT(*) FROM creators {where_sql}"),
                    params_from_iter(values.iter()),
                    |r| r.get(0),
                )?;
                (
                    format!("creators {where_sql} ORDER BY {order_sql} LIMIT ? OFFSET ?"),
                    values,
                    total,
                )
            } else {
                let version: i64 =
                    tx.query_row("SELECT revision FROM creator_revision", [], |r| r.get(0))?;
                let total = if let Some(hit) = cache.as_ref().filter(|c| {
                    c.version == version
                        && c.filter == where_sql
                        && c.values == values
                        && c.order == order_sql
                }) {
                    hit.total
                } else {
                    *cache = None;
                    tx.execute_batch(
                        "CREATE TEMP TABLE IF NOT EXISTS directory_matches(
                        position INTEGER PRIMARY KEY, creator_row INTEGER NOT NULL);
                        DELETE FROM temp.directory_matches;",
                    )?;
                    // Keep LIKE as the final authority for escaping and case.
                    // Skip materializing a large posting list for common terms.
                    let mut bindings = values.clone();
                    let mut candidates = "";
                    if trimmed.is_ascii()
                        && (3..=128).contains(&trimmed.len())
                        && !trimmed.contains('\0')
                    {
                        let phrase = format!("\"{}\"", trimmed.replace('"', "\"\""));
                        let broad:bool = tx.query_row(
                            "SELECT EXISTS(SELECT 1 FROM creator_search WHERE creator_search MATCH ? LIMIT 1 OFFSET 4096)",
                            [&phrase], |r| r.get(0))?;
                        if !broad {
                            candidates = "AND rowid IN (SELECT rowid FROM creator_search WHERE creator_search MATCH ?)";
                            bindings.push(SqlValue::Text(phrase));
                        }
                    }
                    let total = tx.execute(
                        &format!("INSERT INTO temp.directory_matches(creator_row)
                            SELECT rowid FROM creators NOT INDEXED {where_sql} {candidates} ORDER BY {order_sql}"),
                        params_from_iter(bindings.iter()),
                    )? as i64;
                    replacement = Some(DirectoryPageIndex {
                        version,
                        filter: where_sql,
                        order: order_sql,
                        values,
                        total,
                    });
                    total
                };
                (
                    "temp.directory_matches m JOIN creators ON creators.rowid=m.creator_row
                    WHERE m.position > ?2 ORDER BY m.position LIMIT ?1"
                        .to_string(),
                    Vec::new(),
                    total,
                )
            };
            page_values.push(SqlValue::Integer(limit.max(1)));
            page_values.push(SqlValue::Integer(offset.max(0)));
            let mut stmt = tx.prepare(&format!(
                "SELECT service, id, name, public_id, indexed, updated, favorited, ever_imported,
                        EXISTS(SELECT 1 FROM favorite_creators f
                               WHERE f.service = creators.service AND f.creator_id = creators.id)
                 FROM {source}"
            ))?;
            let rows = stmt
                .query_map(params_from_iter(page_values.iter()), map_creator)?
                .collect::<Result<Vec<_>, _>>()?;
            drop(stmt);
            tx.commit()?;
            if replacement.is_some() {
                *cache = replacement;
            }
            Ok((rows, total))
        };
        if let Some(reader) = &self.directory {
            let mut guard = reader.lock().unwrap_or_else(|e| e.into_inner());
            let DirectoryReader { conn, index } = &mut *guard;
            read(conn, index)
        } else {
            self.with_conn(|conn| read(conn, &mut None))
        }
    }

    pub fn get_creator(&self, service: &str, id: &str) -> AppResult<Option<CreatorSummary>> {
        self.with_conn(|conn| {
            Ok(conn
                .query_row(
                    "SELECT service, id, name, public_id, indexed, updated, favorited, ever_imported,
                            EXISTS(SELECT 1 FROM favorite_creators f
                                   WHERE f.service = creators.service AND f.creator_id = creators.id)
                     FROM creators WHERE service = ?1 AND id = ?2",
                    params![service, id],
                    map_creator,
                )
                .optional()?)
        })
    }

    /// Keep the local creator index in step with a live profile lookup. The
    /// index is downloaded once, so without this a card can show a much older
    /// update time than the profile.
    pub fn refresh_creator_updated(&self, service: &str, id: &str, updated: i64) -> AppResult<()> {
        self.with_conn(|conn| {
            conn.execute(
                "UPDATE creators SET updated = MAX(COALESCE(updated, 0), ?3)
                 WHERE service = ?1 AND id = ?2",
                params![service, id, updated],
            )?;
            Ok(())
        })
    }

    /* ------------------------------ favorites ------------------------------ */

    pub fn set_favorite_creator(
        &self,
        service: &str,
        creator_id: &str,
        name: &str,
        public_id: Option<&str>,
        favorited: bool,
    ) -> AppResult<()> {
        self.with_conn(|conn| {
            if favorited {
                conn.execute(
                    "INSERT INTO creators(service, id, name, public_id)
                     VALUES(?1, ?2, ?3, ?4)
                     ON CONFLICT(service, id) DO NOTHING",
                    params![service, creator_id, name, public_id],
                )?;
                conn.execute(
                    "INSERT INTO favorite_creators(service, creator_id, name, public_id, added_at)
                     VALUES(?1, ?2, ?3, ?4, ?5)
                     ON CONFLICT(service, creator_id) DO UPDATE SET
                        name = excluded.name,
                        public_id = excluded.public_id",
                    params![service, creator_id, name, public_id, now_ts()],
                )?;
            } else {
                conn.execute(
                    "DELETE FROM favorite_creators WHERE service = ?1 AND creator_id = ?2",
                    params![service, creator_id],
                )?;
            }
            Ok(())
        })
    }

    pub fn list_favorite_creators(&self) -> AppResult<Vec<CreatorSummary>> {
        self.with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT f.service, f.creator_id, f.name, f.public_id,
                        c.indexed, c.updated, COALESCE(c.favorited, 0),
                        COALESCE(c.ever_imported, 1), 1
                 FROM favorite_creators f
                 LEFT JOIN creators c ON c.service = f.service AND c.id = f.creator_id
                 ORDER BY f.added_at DESC",
            )?;
            let rows = stmt
                .query_map([], map_creator)?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    /// Raw favorite rows for a settings backup, newest first. The archive's
    /// `creators.favorited` popularity count is deliberately not included.
    pub fn favorite_creator_snapshots(&self) -> AppResult<Vec<FavoriteCreatorSnapshot>> {
        self.with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT service, creator_id, name, public_id, added_at
                 FROM favorite_creators
                 ORDER BY added_at DESC, rowid DESC",
            )?;
            let rows = stmt
                .query_map([], |row| {
                    Ok(FavoriteCreatorSnapshot {
                        service: row.get(0)?,
                        creator_id: row.get(1)?,
                        name: row.get(2)?,
                        public_id: row.get(3)?,
                        added_at: row.get(4)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    /// Replace every local favorite with the backup's rows. `added_at` is
    /// decayed by position so newest-first order survives timestamp collisions.
    pub fn replace_favorite_creators(
        &self,
        favorites: &[FavoriteCreatorSnapshot],
    ) -> AppResult<()> {
        self.with_conn(|conn| {
            let transaction = conn.unchecked_transaction()?;
            transaction.execute("DELETE FROM favorite_creators", [])?;
            let now = now_ts();
            for (index, favorite) in favorites.iter().enumerate() {
                let base = if favorite.added_at > 0 {
                    favorite.added_at
                } else {
                    now
                };
                let added_at = base.saturating_sub(index as i64);
                transaction.execute(
                    "INSERT INTO creators(service, id, name, public_id)
                     VALUES(?1, ?2, ?3, ?4)
                     ON CONFLICT(service, id) DO NOTHING",
                    params![
                        favorite.service.as_str(),
                        favorite.creator_id.as_str(),
                        favorite.name.as_str(),
                        favorite.public_id.as_deref()
                    ],
                )?;
                transaction.execute(
                    "INSERT INTO favorite_creators(service, creator_id, name, public_id, added_at)
                     VALUES(?1, ?2, ?3, ?4, ?5)
                     ON CONFLICT(service, creator_id) DO UPDATE SET
                        name = excluded.name,
                        public_id = excluded.public_id,
                        added_at = excluded.added_at",
                    params![
                        favorite.service.as_str(),
                        favorite.creator_id.as_str(),
                        favorite.name.as_str(),
                        favorite.public_id.as_deref(),
                        added_at
                    ],
                )?;
            }
            transaction.commit()?;
            Ok(())
        })
    }

    /* ------------------------------ playlists ------------------------------ */
}

#[cfg(test)]
#[test]
fn progress_writes_do_not_rebuild_creator_search() {
    let dir = tempfile::tempdir().unwrap();
    let db = Db::open(&dir.path().join("directory.sqlite3")).unwrap();
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO creators(service,id,name) VALUES ('fanbox','1','Apple')",
            [],
        )?;
        Ok(())
    })
    .unwrap();
    let page = || {
        db.query_creators("apple", None, "name", 0, 60, &[])
            .unwrap()
            .1
    };
    let changes = || {
        db.directory
            .as_ref()
            .unwrap()
            .lock()
            .unwrap()
            .conn
            .total_changes()
    };
    assert_eq!(page(), 1);
    let before = changes();
    db.with_conn(|conn| {
        conn.execute("INSERT INTO playback_progress VALUES ('clip',15,90,1)", [])?;
        Ok(())
    })
    .unwrap();
    assert_eq!(page(), 1);
    assert_eq!(changes(), before);
    db.with_conn(|conn| {
        conn.execute("UPDATE creators SET name='Pear'", [])?;
        Ok(())
    })
    .unwrap();
    assert_eq!(page(), 0);
}
