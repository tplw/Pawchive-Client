-- The directory reader needs a revision in the same WAL snapshot as its rows.
-- Unrelated writes (especially playback and downloads) must not invalidate it.
CREATE TABLE creator_revision (revision INTEGER NOT NULL);
INSERT INTO creator_revision VALUES (0);

CREATE TRIGGER creator_revision_insert AFTER INSERT ON creators
WHEN NOT EXISTS (SELECT 1 FROM creator_bulk_import) BEGIN
    UPDATE creator_revision SET revision = revision + 1;
END;
CREATE TRIGGER creator_revision_bulk AFTER DELETE ON creator_bulk_import BEGIN
    UPDATE creator_revision SET revision = revision + 1;
END;
CREATE TRIGGER creator_revision_update AFTER UPDATE ON creators BEGIN
    UPDATE creator_revision SET revision = revision + 1;
END;
CREATE TRIGGER creator_revision_delete AFTER DELETE ON creators BEGIN
    UPDATE creator_revision SET revision = revision + 1;
END;
