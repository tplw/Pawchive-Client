-- Match the directory's null-date handling and case-insensitive tie break.
CREATE INDEX idx_creators_updated_name ON creators(COALESCE(updated, 0) DESC, name COLLATE NOCASE);
CREATE INDEX idx_creators_indexed_name ON creators(COALESCE(indexed, 0) DESC, name COLLATE NOCASE);
DROP INDEX IF EXISTS idx_creators_updated;
