-- The digest is the original baseline. Never replace it with the contents
-- of a file that failed a later check.
CREATE TABLE download_integrity (
    download_id TEXT PRIMARY KEY REFERENCES downloads(id) ON DELETE CASCADE,
    sha256 BLOB NOT NULL CHECK(length(sha256) = 32),
    file_stamp TEXT NOT NULL,
    changed INTEGER NOT NULL DEFAULT 0 CHECK(changed IN (0, 1))
) WITHOUT ROWID;
CREATE INDEX download_integrity_matching ON download_integrity(sha256)
    WHERE changed = 0;
CREATE TRIGGER download_integrity_reset AFTER UPDATE OF status ON downloads
    WHEN OLD.status = 'completed' AND NEW.status <> 'completed'
BEGIN
    DELETE FROM download_integrity WHERE download_id = NEW.id;
END;
CREATE INDEX download_integrity_changed ON download_integrity(download_id)
    WHERE changed = 1;
