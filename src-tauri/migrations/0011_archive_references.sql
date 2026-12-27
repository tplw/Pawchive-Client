-- Only saved Pawchive references need a reverse lookup for image loading.
-- The migration also parses old URLs in Rust to preserve third-party links.
CREATE INDEX IF NOT EXISTS idx_playlist_archive_reference
    ON playlist_items(media_url) WHERE media_url GLOB '*#pawchive-refresh';
