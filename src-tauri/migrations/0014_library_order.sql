-- SQLite includes the rowid as the last ascending key. Scanning these
-- indexes backwards preserves the rowid tie-breaker for same-second batches.
DROP INDEX IF EXISTS idx_downloads_created;
CREATE INDEX idx_downloads_created ON downloads(created_at);
DROP INDEX IF EXISTS idx_active_downloads;
CREATE INDEX idx_active_downloads ON downloads(created_at)
    WHERE status IN ('queued', 'downloading');
-- Count and locate outstanding transfers without indexing every completion.
-- A plain status index can overshadow the more selective completed URL and
-- post lookups during playback.
CREATE INDEX idx_downloads_outstanding ON downloads(status, created_at)
    WHERE status <> 'completed';
CREATE INDEX idx_downloads_by_size ON downloads(
    COALESCE(total_bytes, downloaded_bytes), created_at
);
CREATE INDEX idx_downloads_by_name ON downloads(
    COALESCE(NULLIF(title, ''), file_name) COLLATE NOCASE DESC, created_at
);
CREATE INDEX idx_progress_updated ON playback_progress(updated_at);
