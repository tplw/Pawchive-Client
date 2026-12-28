use super::Db;
use crate::shared::error::{AppError, AppResult};
use crate::shared::models::{now_ts, DownloadRecord};
use rusqlite::params;
use std::collections::HashMap;

pub(crate) struct DownloadProof {
    pub digest: [u8; 32],
    pub stamp: String,
    pub changed: bool,
    pub duplicate: bool,
}

impl Db {
    pub(crate) fn download_changed(&self, recorded: &str, resolved: &str) -> AppResult<bool> {
        self.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM download_integrity f
             JOIN downloads d ON d.id=f.download_id
             WHERE f.changed=1 AND d.file_path IN (?1,?2))",
                params![recorded, resolved],
                |row| row.get(0),
            )?)
        })
    }

    /// Completion and its baseline become visible in the same transaction.
    pub(crate) fn complete_download(
        &self,
        row: &DownloadRecord,
        digest: &[u8; 32],
        stamp: &str,
    ) -> AppResult<()> {
        self.with_conn(|conn| {
            let tx = conn.unchecked_transaction()?;
            let count = tx.execute(
                "UPDATE downloads SET downloaded_bytes=?3, total_bytes=?4, status='completed',
                    error=NULL, updated_at=?5
                 WHERE id=?1 AND file_path=?2 AND status IN ('queued','downloading')",
                params![
                    row.id,
                    row.file_path,
                    row.downloaded_bytes,
                    row.total_bytes,
                    now_ts()
                ],
            )?;
            if count != 1 {
                return Err(AppError::Cancelled);
            }
            tx.execute(
                "INSERT INTO download_integrity(download_id,sha256,file_stamp) VALUES(?1,?2,?3)",
                params![row.id, digest, stamp],
            )?;
            tx.commit()?;
            Ok(())
        })
    }

    /// Check an already completed file. A pre-upgrade file has no baseline
    /// until its first read. Keep the original digest on every later check.
    pub(crate) fn record_inspection(
        &self,
        row: &DownloadRecord,
        digest: &[u8; 32],
        stamp: &str,
    ) -> AppResult<bool> {
        self.with_conn(|conn| {
            let changed = conn.execute(
                "INSERT INTO download_integrity(download_id,sha256,file_stamp)
                 SELECT id,?3,?4 FROM downloads WHERE id=?1 AND file_path=?2 AND status='completed'
                 ON CONFLICT(download_id) DO UPDATE SET file_stamp=excluded.file_stamp,
                     changed=(download_integrity.sha256<>excluded.sha256)",
                params![row.id, row.file_path, digest, stamp],
            )?;
            Ok(changed == 1)
        })
    }

    /// Look up only the displayed page. The partial index also covers copies
    /// on other pages, without exposing the hash to the WebView.
    pub(crate) fn download_proofs(
        &self,
        ids: &[&str],
    ) -> AppResult<HashMap<String, DownloadProof>> {
        if ids.is_empty() {
            return Ok(HashMap::new());
        }
        let ids = serde_json::to_string(ids).map_err(|e| AppError::Internal(e.to_string()))?;
        self.with_conn(|conn| {
            let mut statement = conn.prepare_cached(
                "SELECT d.download_id, d.sha256, d.file_stamp, d.changed,
                   d.changed=0 AND EXISTS(SELECT 1 FROM download_integrity other
                     WHERE other.sha256=d.sha256 AND other.changed=0 AND other.download_id<>d.download_id)
                 FROM download_integrity d
                 WHERE d.download_id IN (SELECT value FROM json_each(?1))"
            )?;
            let checks = statement.query_map([ids], |row| Ok((row.get(0)?, DownloadProof {
                digest: row.get(1)?, stamp: row.get(2)?, changed: row.get(3)?, duplicate: row.get(4)?,
            })))?;
            Ok(checks.collect::<Result<_, _>>()?)
        })
    }
}

#[cfg(test)]
mod proof_tests {
    use super::*;

    #[test]
    fn fingerprints_distinguish_equal_sizes_and_follow_download_lifecycle() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("index.sqlite3");
        let db = Db::open(&path).unwrap();
        let row = |id: &str| DownloadRecord {
            id: id.into(),
            url: format!("https://file.pawchive.pw/data/{id}.mp4"),
            file_path: format!("/downloads/{id}.mp4"),
            creator_id: id.into(),
            post_id: id.into(),
            status: "queued".into(),
            total_bytes: Some(128),
            downloaded_bytes: 128,
            ..Default::default()
        };
        for (id, digest) in [("a", [1; 32]), ("b", [2; 32]), ("c", [1; 32])] {
            let file = row(id);
            db.insert_download(&file).unwrap();
            db.complete_download(&file, &digest, "stamp").unwrap();
            assert!(db.complete_download(&file, &[3; 32], "late").is_err());
        }
        drop(db);
        let db = Db::open(&path).unwrap();
        let proofs = db.download_proofs(&["a", "b", "c"]).unwrap();
        assert!(proofs["a"].duplicate && proofs["c"].duplicate);
        assert!(!proofs["b"].duplicate);
        assert_eq!(proofs["a"].digest, [1; 32]);
        assert_eq!(proofs["a"].stamp, "stamp");
        assert!(!proofs["a"].changed);
        let c = row("c");
        assert!(db.record_inspection(&c, &[0; 32], "new").unwrap());
        assert!(db.download_proofs(&["c"]).unwrap()["c"].changed);
        assert!(!db.download_proofs(&["a"]).unwrap()["a"].duplicate);
        assert!(db.record_inspection(&c, &[1; 32], "fixed").unwrap());
        assert!(!db.download_proofs(&["c"]).unwrap()["c"].changed);
        db.requeue_download(&c, Some(&c.file_path), None).unwrap();
        assert!(!db.record_inspection(&c, &[0; 32], "stale").unwrap());
        assert!(db.download_proofs(&["c"]).unwrap().is_empty());
        db.delete_download("a").unwrap();
        assert!(db.download_proofs(&["a"]).unwrap().is_empty());
    }
}
