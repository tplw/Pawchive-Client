-- Waiting is distinct from a manual pause. Keep only the original folder
-- and local identity tags, never a remote or expiring URL.
CREATE TABLE download_drive_waits (
    download_id TEXT PRIMARY KEY REFERENCES downloads(id) ON DELETE CASCADE,
    root TEXT NOT NULL,
    binding TEXT NOT NULL,
    file_key TEXT NOT NULL
) WITHOUT ROWID;
CREATE TRIGGER clear_download_drive_wait AFTER UPDATE OF status ON downloads
    WHEN NEW.status <> 'queued'
BEGIN
    DELETE FROM download_drive_waits WHERE download_id = NEW.id;
END;
