-- External content avoids storing another copy of creator names and IDs.
CREATE VIRTUAL TABLE creator_search USING fts5(
    name, public_id, id, content='creators', tokenize='trigram'
);
INSERT INTO creator_search(creator_search) VALUES('rebuild');

-- A fresh bulk import rebuilds once in the same transaction.
CREATE TABLE creator_bulk_import (id INTEGER PRIMARY KEY CHECK(id=1));
CREATE TRIGGER creator_search_insert AFTER INSERT ON creators
WHEN NOT EXISTS (SELECT 1 FROM creator_bulk_import) BEGIN
    INSERT INTO creator_search(rowid,name,public_id,id)
    VALUES(new.rowid,new.name,new.public_id,new.id);
END;
CREATE TRIGGER creator_search_delete AFTER DELETE ON creators BEGIN
    INSERT INTO creator_search(creator_search,rowid,name,public_id,id)
    VALUES('delete',old.rowid,old.name,old.public_id,old.id);
END;
CREATE TRIGGER creator_search_update AFTER UPDATE OF name,public_id,id ON creators
WHEN NOT EXISTS (SELECT 1 FROM creator_bulk_import) AND (old.name,old.public_id,old.id) IS NOT (new.name,new.public_id,new.id) BEGIN
    INSERT INTO creator_search(creator_search,rowid,name,public_id,id)
    VALUES('delete',old.rowid,old.name,old.public_id,old.id);
    INSERT INTO creator_search(rowid,name,public_id,id)
    VALUES(new.rowid,new.name,new.public_id,new.id);
END;
