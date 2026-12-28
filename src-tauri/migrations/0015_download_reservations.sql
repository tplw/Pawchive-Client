-- A path alone does not identify an interrupted download. Leave legacy
-- rows unbound so recovery cannot remove a file it has never identified.
ALTER TABLE downloads ADD COLUMN reservation_key TEXT;
CREATE TRIGGER release_download_reservation AFTER UPDATE OF status ON downloads
    WHEN NEW.reservation_key IS NOT NULL AND NEW.status NOT IN ('queued','downloading')
BEGIN
    UPDATE downloads SET reservation_key=NULL WHERE id=NEW.id;
END;
