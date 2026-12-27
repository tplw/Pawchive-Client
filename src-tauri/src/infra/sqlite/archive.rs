use super::Db;
use crate::infra::archive_links::{self, Origin};
use crate::shared::error::AppResult;
use rusqlite::{params, Transaction};

impl Db {
    /// Covers only carry a URL. Require one unambiguous post before resolving
    /// it, even when the reference is present in several playlists.
    pub(crate) fn archive_origin(&self, key: &str) -> AppResult<Option<Origin>> {
        self.with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT service,creator_id,post_id,media_kind FROM playlist_items
                 WHERE media_url=?1 AND media_url GLOB '*#pawchive-refresh'
                 UNION
                 SELECT service,creator_id,post_id,media_kind FROM downloads
                 WHERE url=?1 AND status='completed' LIMIT 2",
            )?;
            let mut rows = stmt.query([key])?;
            let Some(row) = rows.next()? else {
                return Ok(None);
            };
            let origin = Origin {
                service: row.get(0)?,
                creator: row.get(1)?,
                post: row.get(2)?,
                kind: row.get(3)?,
            };
            Ok(rows.next()?.is_none().then_some(origin))
        })
    }
}

/// Convert only known archive signatures. Use the same URL parser as new
/// writes, so e.g. a third-party folder's query and key remain byte-exact.
/// Read a bounded batch before updating it. Both tables use integer rowids.
pub(super) fn migrate_references(tx: &Transaction<'_>) -> AppResult<()> {
    for (table, url, path) in [
        ("playlist_items", "media_url", "media_path"),
        ("downloads", "url", "NULL"),
    ] {
        let mut read = tx.prepare(&format!(
            "SELECT rowid, {url}, {path}, thumbnail_url FROM {table}
             WHERE rowid > ?1 AND (instr({url}, '?') OR instr({path}, '?') OR instr(thumbnail_url, '?'))
             ORDER BY rowid LIMIT 128"
        ))?;
        let mut update = tx.prepare(&format!(
            "UPDATE {table} SET {url}=?1, thumbnail_url=?2 WHERE rowid=?3"
        ))?;
        let mut last = i64::MIN;
        loop {
            let rows = read
                .query_map([last], |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, Option<String>>(2)?,
                        row.get::<_, Option<String>>(3)?,
                    ))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            if rows.is_empty() {
                break;
            }
            for (id, url, path, thumbnail) in rows {
                last = id;
                let saved = archive_links::reference(&url);
                let cover = archive_links::artwork(thumbnail.as_deref());
                if saved != url || cover != thumbnail.as_deref() {
                    update.execute(params![saved.as_ref(), cover, id])?;
                }
                if let Some(path) = path {
                    let clean = archive_links::media_path(&path);
                    if clean != path {
                        // Preserve two saved rows that differ only by their old signature.
                        // The suffix belongs to the playlist key, never the network URL.
                        let mut key = clean.into_owned();
                        while tx.execute(
                            "UPDATE OR IGNORE playlist_items SET media_path=?1 WHERE id=?2",
                            params![key, id],
                        )? == 0
                        {
                            key.push_str(&format!("#{id}"));
                        }
                    }
                }
            }
        }
    }
    Ok(())
}
