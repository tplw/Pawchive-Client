# Pawchive client contracts

Preserve these interfaces during refactors. Coordinate changes across Rust,
TypeScript, persisted data and tests.

## Tauri commands

`open_app_lock` opens the native mobile passcode screen. It accepts no
arguments and returns no credentials or lock state. The native UI verifies
the current code before allowing changes. The device-local lock record is
independent of AppSettings, account sessions and backup import/export.

`set_media_rotation` takes `allowed` (boolean). Phones default to portrait
on app load. The image viewer and expanded video player share rotation
access until the last viewer closes. Status bar visibility is independent.

Settings/system: `get_settings`, `save_settings`, `get_config`,
`check_for_update`, `open_external`, `set_status_bar_hidden`,
`export_settings_bundle`, `parse_settings_bundle`,
`restore_favorite_creators`, `restore_library_backup`.

Creators: `sync_creators`, `get_creator_count`, `get_creator_index_status`,
`list_creators`, `get_creator`, `get_creator_profile`, `get_creator_links`,
`get_creator_announcements`, `get_creator_posts`,
`get_creator_download_posts`, `get_similar_creators`.

Posts/search: `get_recent_posts`, `get_popular_posts`, `get_post_summary`,
`get_post`, `resolve_post_attachments`, `get_post_comments`,
`get_post_revisions`, `search_all`, `cancel_request`.

Favorites: `list_favorite_creators`, `set_favorite_creator`.

Playlists: `list_playlists`, `get_playlist`, `create_playlist`, `rename_playlist`,
`delete_playlist`, `list_playlist_items`, `add_playlist_item`,
`remove_playlist_item`, `reorder_playlist_items`.

Downloads: `pause_download`, `prioritize_download`, `download_concurrency`,
`arm_download_wake`, `start_download`, `download_post`, `download_playlist`,
`download_creator_posts`, `cancel_download`, `delete_download`, `retry_download`,
`clear_completed_downloads`, `clear_all_downloads`, `list_downloads`,
`download_history`, `verify_downloads`, `repair_download`,
`open_downloads_folder`, `request_notification_permission`.

`download_history` takes a filter with `search`, `media`, `status`, `sort`
and `offset`. It returns up to 80 `items` with `total` and status `counts`.
Both list and history rows may include `fileHealth` with `missing`,
`incomplete`, `changed`, `disconnected` or `inaccessible`. `repair_download` takes
an `id` and a nullable `path`. A selected path must match the record
inside Downloads, including its original checksum when known. Null requests
a fresh download of a missing, incomplete or changed file. The result is a download record.

Account: `login`, `get_account_state`, `logout`, `sync_account_favorites`.

Playback/progress: `save_progress`, `get_progress`, `open_in_vlc`, `play_native`.

`get_progress` accepts `filePath` and optional `fallbackPaths`. SQLite checks
the primary key and then up to two legacy paths in order. The first match
wins even at position zero. Omitting the array preserves single-key reads.

`play_native` takes a resolved `source`, `position`,
`volume`, `speed` and a cancellable `requestId`. Native playback only opens
registered loopback streams. Pawchive HLS registrations use one token
for the lifetime of the native request. Child paths contain numeric indices
and extensions. The server resolves those indices against validated,
same-origin links from the current playlist. Closing the registration cancels
pending requests and releases temporary segment data. Reuse is limited to
the same session and excludes unfinished media playlists.
The result contains `reason` (`closed`,
`ended` or `failed`), `position` and `duration`. Failures may include a sanitized `failure` category
(`startup`, `seek`, `frame`, `buffer` or `surface`).

`sync_native` takes the same `requestId` and a `controls` object with `rate`
(zero pauses), `volume`, nullable `seek` in seconds and `rect` as [left, top,
width, height] in WebView points. Audio uses a zero rectangle. It returns
null for an inactive request or `waiting`, `position`, `duration`, `buffered`
and `aspect` for the matching session. Optional `togglePicture` requests
one picture-in-picture transition. Snapshots report `pictureAvailable`,
`pictureFailed` and nullable `picturePlaying` for system playback changes. Mobile clients send optional `title` and
`artist` until the first accepted layout. Optional `remotePlaying` reports a
system play or pause request until the client acknowledges it via `rate`.
Mobile sync also accepts `background`, `autoplay` and an in-memory `queue`
with `index` and `items` when the queue changes. Each item carries the media
reference, optional local path and offline flag, title, creator name, artwork
and progress key. Optional service, creatorId, postId and mediaKind identify
the original attachment for signed-link renewal. The optional `nextAudio`
must identify a live loopback registration. The `saveData` flag suppresses
speculative network requests for background playback. The native task
resolves sources through MediaService.
A nonzero `skip` requests a previous or next track. After a background
transition, `play_native` can return `queueIndex` and `playing` with the
position and duration for foreground restoration. Older callers can omit
the queue and continue using single-item playback.
The optional `diagnostics` control
requests track inspection. Snapshots include `width`, `height`, `bitrate`
(bits per second, zero when unknown) and nullable FourCC `codec`.

A negative `buffered` means the engine cannot report a contiguous end.
`stream_stats` takes a loopback `url` and returns null for an unknown
registration or [received bytes, recent status code]. Zero means no recent
issue, 200 denotes a sequential source, and 509 represents a quota response.

`open_in_vlc` takes `url`, nullable `localPath` and `audio`. On mobile it
validates the source and returns unit after launching VLC or presenting the
iOS share sheet. Pawchive pauses its own player and receives no progress
updates from VLC.

Media: `get_card_artwork`, `validate_media`, `resolve_media`, `get_media_size`,
`get_image_dimensions`, `get_cached_media_url`, `cache_media`,
`clear_media_cache`, `media_cache_usage`, `set_active_media`, `report_media_buffer`, `can_transcode`, `transcode_media`, `local_media_url`,
`read_subtitle`, `set_provider_password`, `forget_provider_password`,
`unlock_provider_link`.

`media_cache_usage` returns completed `files`, their combined `bytes`, and
`temporaryBytes` within the media cache directory. It excludes files in Downloads.

`get_card_artwork` takes a public archive artwork `url` and optional
`requestId`, returning raw image bytes. It accepts icons, banners and
thumbnail paths on their configured hosts without credentials, queries
or fragments. The response limits are 2 MiB and 12 million pixels.

`set_active_media` accepts a snapshot of the mounted player and image viewer
loopback `urls`. Pausing retains a lease. Closing or replacing the source
releases it. The server protects live HTTP file reads independently and
reserves new URLs for up to 30 seconds while the views mount. Automatic
pruning counts these bytes toward the limit and skips protected files.
When the previous pruning pass could not meet its target, releasing a file
triggers a delayed recheck using the current cache limit. When over budget,
the server also rechecks unused handoffs after their reservation expires.
Saving a new limit updates ongoing writers and schedules eviction. Clear
still protects new links and active reads.

`report_media_buffer` accepts a loopback `url` and `seconds` of contiguous
playback ahead. Optional `playbackSeconds` is the total duration divided by
playback speed. The server uses it with known file sizes to estimate average
bytes per second. The player reports changes in this estimate or between low,
normal and full buffer levels, including while paused. Stall reports may omit
the estimate and preserve the last known value.

`get_media_size`, `get_image_dimensions` and `resolve_media` accept an optional
`requestId` for cancellation. `get_image_dimensions` accepts an optional
`localPath` restricted to Downloads. `resolve_media` accepts optional
`cachePlayback` to record eligible streams when Cache viewed media is enabled.
Only a complete set of byte ranges becomes a whole-file cache hit. Larger
files can retain complete 2 MiB blocks under the same limit. Block names
begin with `.range-` and never match a complete media filename. Each new
registration requires a validated range response with the same strong ETag,
file size and cache identity before using saved blocks. Only missing ranges
contribute to the upstream throughput estimate. Priming, tail probes,
resumed reads and sequential requests must agree on the representation
validator within a registration. MEGA and Proton streams stay out of this cache.

`resolve_media` accepts optional `prime` to warm up to 512 KiB of the next
registered remote stream for native autoplay.

`resolve_media` accepts an optional `refresh` boolean. When true it bypasses
the short-lived provider metadata cache for that request. The player uses it
once when a provider stream fails and a cached URL or token may be stale.

`get_post` accepts an optional `refresh` boolean. When true, the request
bypasses the post API cache and enriched attachment cache to obtain fresh
signed links. The default remains false.

`resolve_post_attachments` accepts optional `service`, `creatorId` and `postId`.
When all three are present, a successful enrichment seeds the ten-minute post
media cache so a later `get_post` reuses the resolved attachments. Callers that
omit them keep the previous behavior. Both `resolve_post_attachments` and
`get_post_summary` accept an optional `requestId` for cancellation. Provider
image URLs in the post cache identify the file. The thumbnail component obtains
short-lived loopback URLs when the image approaches the viewport.

Online `list_downloads` accepts `activeOnly` (default false). When true it
returns only queued and downloading rows and skips filesystem checks and
artwork. Offline lists always use the completed-file path. Missing covers
can arrive after `list_downloads` or `list_playlist_items` returns.

Command function names, parameter names, camelCase DTO fields and `AppError`
codes/messages/retryability stay unchanged.

### Settings backup

`export_settings_bundle` accepts `settings`, `creatorFilters`,
and `includeFavorites`. Optional arguments are `includeCreatorFilters`,
`librarySchedules` and `path`. The command returns the written path.
Without a `path` it writes to the current downloads folder, which is how mobile
exports work. Desktop paths must be absolute and cannot contain `..`. Mobile
ignores a supplied path and always uses the app folder. `parse_settings_bundle`
accepts the raw file `contents`, validates them and returns the bundle with the
current device's `downloadDir`. `restore_favorite_creators` replaces the local
`favorite_creators` rows from the bundle and never pushes to the archive
account. Importing still goes through `save_settings` and the frontend filter
helpers.

The JSON envelope is `format: "pawchive-settings"`, `version: 7`, `exportedAt`,
`appVersion`, `settings`, `creatorFilters` keyed by `<service>:<creatorId>`,
and `favorites` as a newest-first list of
`{ service, creatorId, name, publicId, addedAt }`. Backups never contain
provider passwords, the account session, media cache entries or the download
folder path. Reject unknown formats, newer versions and files over 5 MB. The
default limits are 5,000 creator filters, 5,000 favorite creators and 100
keywords per filter. Duplicate favorite creators are rejected. Version 2 adds
`skipSeconds`. The importer fills in 10 seconds for a missing interval in
version 1. Version 3 adds `showOfflineLibrary`. Version 4 adds
`playbackEngine` and migrates older backups to WebView. Version 5 adds
`playbackStats` with a default of false. Version 6 adds `oledBlack` (off) and `mobileTabs` (all five tabs in the original order). Version 7 adds `asmrMode` (new installs prefer audio, earlier settings and backups keep audio only). After migration, every `AppSettings` field is required. Adding a field to
`AppSettings` requires a bundle version bump and a migration. The optional
`favorites` list keeps older v1 backups compatible. The legacy `reduceMotion`
field remains in settings and backups for compatibility. The interface follows
the operating system’s reduced-motion preference.

Exports may include Boolean flags `creatorFiltersIncluded` and
`favoritesIncluded`. An included collection must be present. A false flag
requires an empty collection. For legacy files without flags, restore only
nonempty collections. An explicitly included empty collection may clear local
data only when the user enables its separate, initially off switch.

The optional `library` section is exported only when `librarySchedules`
is supplied, including an empty array. Omission preserves legacy behavior.
The section contains playlist metadata and ordered items, resume positions,
completed download metadata relative to the download root, and schedule
definitions. It excludes actual media, device paths, active transfers,
links with queries or fragments and schedule run state. Review the omitted
entry count before moving devices. The 5 MB cap still applies.

`restore_library_backup` validates the section again. It inserts missing
SQLite entries in one transaction. Existing playlist identities (name and
creation time), progress keys, download URLs and paths win. Copy offline
files first. Only regular files matching relative path and size inside
Downloads are relinked. This is not a content hash check. Schedules merge
separately in localStorage by id and start paused. Use a trusted backup.
Legacy backups and empty library lists never clear local library data.

## Tauri events

- `library://artwork` carries an array of covers for one playlist or downloads.
  Each entry has `playlistId` (null for downloads), string row `ids`, `service`,
  `creatorId`, `postId` and `thumbnailUrl`. Only fill matching rows without covers.
- `download://progress`
- `download://complete`
- `download://error`
- `transcode://progress`
- `media-cache://progress`
- `media-server://rebound`
- `creators://synced`

Event names and payload field names stay unchanged.

## Routes and navigation

- `#/home`
- `#/discover`
- `#/creators` (optional `q`)
- `#/creator/:service/:creatorId`
- `#/post/:service/:creatorId/:postId`
- `#/search` (optional query state)
- `#/playlist/:playlistId`
- `#/downloads`
- `#/settings`

Preserve hash parsing/serialization, tab stacks, `previousRoute`, keyed post
remounts, the fixed search route key and scroll restoration.
Posts opened from Discover carry the feed and service filter in memory only.
Previous and Next use the cached Discover order and replace the current post
so Back returns to Discover. Next checks up to three more pages per click
when filters hide all remaining posts.

## Browser storage

Post covers, creator icons and banners load directly in the WebView regardless
of Cache viewed media. Startup requests deletion of the legacy IndexedDB
database `pawchive-artwork` without opening it.

- `pawchive-offline-grouping` remembers the last Offline Library grouping on this device (`post`, `creator` or `none`).

- `pawchive-favorite-update:<service>:<id>` stores an archive update timestamp
  for a favorite. A newer timestamp prompts a visible card to check the
  newest page. A newer post earns the New posts badge. Opening the posts tab
  without a search acknowledges the update.
- `pawchive-desktop-download-wake` stores the local opt-in for scheduled
  reopening. It defaults to off and stays out of exported settings.
- Queue entries may include `offlineOnly`. Legacy entries omit it and keep
  their existing recovery policy. Offline entries may refresh the local
  loopback URL but cannot switch to a remote source.

- `localStorage["pawchive-player"]` — persisted queue and current id only.
  Items before the current item are dropped when saving and hydrating.
  Storage version 1 migrates signed Pawchive media URLs to the reference
  below and updates the selected id when it contains the old URL.
- `localStorage["pawchive-comic-positions"]` stores up to 64 recent reading
  positions with numeric post and page tags, zoom, and viewport-relative pan.
  The tags are lookup hints only. They contain no URL, title or raw path.
  Opening a cover in comic mode can resume when resume playback is enabled.
  Explicit non-cover selections take priority and unavailable pages are skipped.
- `localStorage["pawchive-engine-hint:<engine>:<provider>:<kind>:<format>"]`
  stores a seven-day WebView preference as a numeric expiry in milliseconds.
  Components are known labels only. File identities stay in a bounded
  in-memory map. Explicit engine selections ignore these hints.
- `localStorage["pawchive-creator-filter:<service>:<creatorId>"]` — per-creator
  filter overrides. Media and unavailable filters follow the main Settings
  unless `mediaFilterOverride` or `hideUnavailableOverride` is true.
  `showFilteredPosts` overrides the main Show filtered posts mode. Creator
  feeds apply the effective values client-side; the backend skips the global
  media, unavailable and keyword filters for creator pages.
  The optional `asmrOverride` forces or rejects the ASMR label. Legacy
  `asmr: false` means a manual rejection. Positive `asmr` values are cached
  automatic matches, refreshed from the newest 40 unsearched posts on
  profile visits. ASMR in the name or an audio share strictly above 30%
  scores 100. Other automatic detection
  uses a 60-point threshold with name, profile, recurring ASMR and trigger
  terms, audio share and image-only signals. Prefer audio groups loaded
  audio posts first, retaining feed order within each group. Badge only
  preserves the feed. Audio and video accepts either kind. Audio only
  requires an audio attachment. Manual creator audio filters take priority.
- `localStorage["pawchive-creator-download-schedules"]` — recurring creator
  download schedules. Rows without `scanRetryAt` have no pending retry. An
  enabled schedule can retry a transient scan once, 15 minutes after its
  `scheduledFrom` anchor, before the next regular occurrence. Editing or
  pausing drops the retry. Manual runs and queue failures never add one.
- `sessionStorage["pawchive-creator-tab:<service>:<creatorId>"]` — selected
  creator profile tab.
- `sessionStorage["pawchive-creator-sort:<service>:<creatorId>"]` — selected
  creator post sort (`newest` or `oldest`).
- `sessionStorage["pawchive-scroll-positions"]` — per-route scroll offsets.

Changing any shape requires an explicit migration.

## DOM and CSS contracts

- `#main-scroll`
- `[data-modal-open="true"]`
- `pawchive:save-progress`, `pawchive:seek`, `pawchive:scroll-top`,
  `pawchive:close-queue`, `pawchive:focus-search` window events.
- `.app-shell`, `.main-scroll`, `.content-row`, `.player-bar`,
  `data-card-size`, `data-tauri-drag-region`.

## Media and persistence contracts

- Migration 0016 tracks changes to creators for directory pagination. The
  revision and filtered results share a SQLite snapshot.
- Playback progress distinguishes MEGA folder children by file handle and
  Google Drive open links by file ID. Shared folder-level positions cannot
  identify a specific child. Custom download roots can still read older
  normalized local paths. A failed queue storage write keeps the queue in
  memory until a later selection or queue change can save it.

- Provider order: MEGA, Proton Drive, then Google Drive, Dropbox, GoFile and
  Nextcloud, then direct Pawchive URLs.
- Direct external audio and video files (excluding HLS playlists) enter
  the pending pass. A guarded range probe checks availability before play.
- Deferred attachments without a path or signed URL are not real media.
- For a temporary Pawchive URL carrying `e` and `s`, the queue, playlists and
  download history store `https://pawchive.pw/<original-path>#pawchive-refresh`.
  This reference has no credentials. Never send it to an HTTP server or
  player. Resolve it against its original service, creator, post, media type
  and path, requiring exactly one match. Other providers retain their full
  query and fragment. Migration 0011 upgrades existing SQLite entries and
  preserves playlist order, duplicate entries and local file associations.
- Provider folders expand into individual file attachments. Post detail,
  downloads and creator scans expand folders. Card summaries stay lazy and
  show a cloud-drive marker by default; `fetchDriveInfo` (`general` or
  `creatorOnly`), a per-creator override, or Audio only resolves provider
  metadata for feed cards. General feeds resolve visible cards in the
  background, and creator pages resolve pending posts off the render path, so
  known posts never wait for a provider. `get_post_summary` with
  `resolveDriveInfo` and `resolve_post_attachments` with the post key cache the
  resolved attachment list for ten minutes and `get_post` reuses it instead of
  resolving the same links again. Opening a post or pressing Play resolves the
  real kinds when no cache exists. Dropbox
  expands public `/scl/fo/` folder roots; nested Dropbox folders are skipped.
  GoFile folders are walked recursively with pagination. Nextcloud public
  shares use the modern `/public.php/dav/files/<token>` endpoint and fall back
  to `/public.php/webdav`; folders are walked recursively up to eight levels.
- `has_full: true` marks a post as imported even when its origin is Kemono
  and its preview state is still pending. Kemono posts with a false or
  missing full flag retain preview behavior.
- Unimported posts only disable Pawchive-hosted non-image attachments. Their
  cloud-drive, direct and Pawchive image attachments stay visible and usable.
- Hide AI-generated posts uses Pawchive's `hide=ai` on `/posts` for Recent
  and Search, including subsequent pages. Skip local AI matching on those
  results. Popular and creator feeds use local matching. Showing filtered
  posts in general feeds also uses local matching because the archive
  omits hidden rows and does not return a per-post AI flag.
- When Show filtered posts applies, general feeds, Popular and Search keep
  content-filtered posts in the page with `filteredOut: true`; the card is
  dimmed but still opens. The optional `filterReason` lists matching filters separated by a middle dot. Double-quoted keywords require whole words or phrases within a single field. Creator pages apply the same flag and reason from their
  effective creator filter. Blocked creators are removed in every mode.
- Popular feed cards are server-rendered and carry only an attachment count
  and a cover image. When the media filter is not `all`, the backend enriches
  the page with real post summaries before filtering. Files and pictures only
  enriches cards with no attachments; Files only enriches every card.
- Loopback media URLs support HTTP Range, HEAD, ETag and provider headers.
- Cache directory: `app_data/media-cache`; hashed filenames, atomic `.part-*`
  writes, size pruning.
- Migration 0012 records a local SHA-256 digest in `download_integrity` in
  the same transaction as completion. Requeueing or deleting a download
  clears the baseline. A failed recheck preserves the original digest.
  Digests and file metadata stamps are private to the local database.
- History and offline rows may include `duplicate`, `needsVerification`
  and `fileHealth: "changed"`. `verify_downloads` takes up to eight `ids`
  and an optional `requestId`. It checks one file at a time and returns
  whether the current page should be refreshed. Only the current page or
  open offline group requests checks. Leaving or hiding it cancels them.
  Older downloads acquire their first baseline on inspection. Future checks
  run when file metadata changes. A mismatch disables local playback and
  the existing repair actions remain available. Never delete a duplicate.
- Downloads and Offline Library open completed images through `local_media_url`
  using the saved file path. Remote thumbnails are only for list previews.
  After `media-server://rebound`, mounted local images request new URLs from
  the cleared cache. Failed images retry when the app becomes visible.
  Retry image in the viewer requests a fresh local URL and stays offline.
  On retries, `local_media_url` accepts `fresh: true` to check the listener
  and rebind it if needed, emitting the same rebound event as resume.
  Ordinary loads omit the flag and skip the connection check.
- `list_downloads(offline: true)` returns completed records without remote
  thumbnail lookups. It also scans the current download root recursively for
  nonempty audio, video and image files outside tracked paths. These rows
  have a local: identifier and URL derived from the relative path, use the
  first folder as the creator name, and have no history or delete action.
  Offline refreshes on open, focus, manual refresh and every 15 seconds
  while visible. The offline view groups creator and post identifiers,
  looks up creator details in SQLite and uses local images and video frames.
  The offline viewer navigates within the selected group. With no grouping
  it follows all filtered images in sort order, including rows beyond those
  rendered so far. Offline lists and expanded groups automatically reveal more
  entries as the user scrolls.
- The download gate defaults to one slot. `download_concurrency` reads or
  sets the device-local SQLite key `parallel_downloads` from 1 to 4. Lowering
  it lets existing transfers finish. Priority moves a waiting item to the front.
- `pause_download` drains the worker and sets `paused`. Use `retry_download`
  to resume. Bulk retry includes failed items only. For HTTP responses with
  a strong ETag and known length, private `download-parts` files survive a
  pause, interruption or failure. Resume requires an exact suffix and the
  original validator and size. Other transfers restart. A complete, flushed
  stage gets a local marker so retrying publication needs no network request.
  Storage checks count the remaining stage and the complete destination on
  their respective volumes. If only a single copy fits, a fresh download can
  bypass staging. A validated partial is never discarded for lack of space.
  Cancel, delete and clear discard the relevant staged bytes. Completed files
  survive a list clear.
- Migration 0013 tracks disconnected desktop destinations separately from
  manual pauses. A worker waiting for a known drive releases its queue slot,
  emits the existing progress event with status `queued` and an explanatory
  `error`, and checks every five seconds. Only the same configured folder on
  the same recognized volume can resume. If the file reservation has been
  replaced, create a new one without overwriting the other file. Unknown
  filesystems without a reliable identity may require manual retry.
  Startup restores these waits. Pause and Cancel remove the wait marker.
  Transfers on the default app storage retain the normal interruption policy.
- Migration 0015 stores the destination identity while a transfer is active.
  Startup snapshots the identity and marks interrupted rows failed in a
  single transaction. Cleanup may remove a matching empty reservation or a
  matching file shorter than a known total that was being written. It leaves
  replacements, complete files and unverified legacy paths alone. Windows
  checks the volume serial and file index as well as creation time.
- Mobile background downloads: while the download map is non-empty, Android
  runs a `dataSync` foreground service with a quiet notification and iOS holds
  a `UIApplication` background task. Both release their resources on timeout
  and wait for foreground resume before requesting a new window for active
  transfers. See [background downloads](../BACKGROUND_DOWNLOADS.md).
  `backgroundDownloads` and `notifyDownloadsComplete` control this behavior.
  Completion notifications require system notification permission on mobile.
- `open_external` routes through the opener plugin, which uses the system
  browser on mobile and the default URL handler on desktop.
- `Attachment.localPath` is an optional completed local download. Post detail
  fills it from the downloads table; matching attachments skip provider
  resolution and use the local file for images and playback. Post downloads
  skip files that already have a completed record.
- Creator batch downloads scan the unfiltered creator feed so global feed
  filters cannot hide posts, then apply the dialog's own filters and
  media-kind selection. The Use creator keyword filters toggle defaults to on
  and combines the creator's effective keyword filters with download-only
  keywords, using the same keyword matching rules as creator feeds. Schedules
  save the combined keyword list at creation.
- Creator batches skip locked, unavailable and preview-only files and
  deduplicate URLs within the batch. When `skipExisting` is enabled, they
  also skip URLs in the downloads table and matching sanitized filenames in
  the creator folder. Blocked creators cannot be queued.
- `get_creator_posts` accepts `sort: "newest" | "oldest"`. Oldest uses offset
  `-1` for the first request, probes the newest-first feed for its last page,
  and returns 50-post pages backwards. The frontend keeps the order and stops at
  offset 0.
- Creator batch downloads save under a sanitized creator-name subfolder.
  Retries keep that folder, and list repair checks the same folder name when
  the mobile app container moves.
- Creator download schedules are stored in localStorage, run while the app is
  open, and are managed from the Schedules button beside Choose creator.
  Each schedule's settings can change its time, media types, limits, keywords
  and skip-existing behavior. The foreground scheduler checks on startup,
  focus, page restoration and visibility changes as well as once a minute.
  Already queued transfers use the native download service. With scheduled
  reopening enabled, `arm_download_wake` receives the earliest enabled due
  time in Unix seconds or null. A normal desktop quit starts a lightweight
  waiting process for that login session. It reopens the app at the due time
  or after the machine resumes. A manual start invalidates the previous timer.
  No startup service is installed. After logout, restart or force quit, open
  Pawchive to catch up. Mobile schedules continue to check on resume.
- Clearing completed or all downloads removes database records; completed
  media files stay on disk. Only partial files from non-completed records are
  removed.
- DB writes stay on `spawn_blocking`; migrations are append-only.
- Creator search checks numeric IDs on the first page before text search.
  A leading # requests an exact ID. Matches must belong to the requested
  creator and service and pass normal feed filters.
- Pagination remains 50 posts / 60 creators until a deliberate behavior change.
