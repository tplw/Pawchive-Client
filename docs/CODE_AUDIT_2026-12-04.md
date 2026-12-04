# Pawchive Client — Code Audit: Bugs and Duplication

**Repository:** `/Volumes/Extreme SSD/Pawchive-Client-main`  
**Branch / commit:** `dev` at `75dfc04` (`feat(playlists): rename playlists from edit mode`)  
**Date:** 2026-12-04  
**Scope:** `src/` (React/TypeScript) and `src-tauri/src/` (Rust), plus the contracts in `docs/architecture/CONTRACTS.md`  
**Deliverable:** findings only. No source files were modified.

---

## 1. Executive summary

The codebase is in good shape mechanically:

- TypeScript typecheck, ESLint, the production build and all 267 frontend tests pass.
- `cargo fmt --check`, Clippy with `-D warnings` and all 209 Rust tests pass.
- There are no `TODO`/`FIXME` markers in production source and no unsanitized `innerHTML`.
- Production duplication is low: **44 clone pairs, 665 duplicated lines, 1.52%** with a 10-line/70-token threshold. The real problems are concentrated in a few files, not spread everywhere.

The audit found **23 primary bugs/behaviour risks** in section 3, **29 additional verified issues** in section 4, and **a handful of duplication hot spots**. The highest-value fixes are:

1. **A failed settings read at startup can erase every preference** — the app boots with defaults, then the next save writes them over the real settings (A17).
2. **Download path relocation can repoint a failed record at another creator's completed file** — retry/delete/clear-all can then unlink it (A2).
3. **The Creators page and creator picker share one cache key with incompatible shapes** — one of the two lists renders empty (A1).
4. **A truncated `206` or HTML error body is marked as a completed download** — silent file corruption on range-capping or expired links (B10).
5. **Cancelling a queued download can remove the retry's cancellation token** — the retried transfer becomes uncancellable (B11).
6. **Transcode output is written in place** — a killed encode is treated as a valid cached file (B12).
7. **Stale local-media URL cache after the mobile media server rebinds** — downloaded images/video thumbnails can stay broken for the rest of the session (B1).
8. **Playlist opening performs unbounded sequential network calls** and synchronous SQLite writes — a large playlist can hang for minutes (B3).
9. **Synchronous SQLite calls on the async runtime** in search, creator sync/count and MEGA/Proton download progress (B2/B4/B5).
10. **The “global” provider-resolution semaphore is not global** — detail, popular and scan paths each create their own gate (B6).

Most duplication is low-risk UI repetition. The duplication worth fixing first is security-sensitive URL/range handling in `local_http` and provider URL parsing, because drift there can become a real bug.

### Primary findings at a glance

| ID | Severity | Area | Finding |
| --- | --- | --- | --- |
| B10 | High | Downloads | Truncated `206` or HTML error body marked completed |
| B11 | High | Downloads | Cancel/retry race removes the retry token |
| B12 | High | Transcode | Partial output treated as a finished transcode |
| B1 | High (mobile) | Media | Local URL cache survives server rebind/token eviction |
| B3 | Medium-High | Playlists | Unbounded sequential thumbnail requests |
| B2 | Medium | Search | Sync SQLite lookup on the async runtime |
| B4 | Medium | Creators | Sync settings reads/writes on the async runtime |
| B5 | Medium | Downloads | MEGA/Proton progress writes SQLite on the async runtime |
| B13 | Medium | Media cache | Prune/clear can delete active files |
| B14 | Medium | Playlists | Upsert keeps an expired `media_url` |
| B6 | Medium | Providers | “Global” resolution semaphore is per-call |
| B15 | Medium | Security | Unvalidated DAV metadata in loopback headers |
| B16 | Medium | API | Body reads ignore cancellation and size limits |
| B8 | Medium | UI | Service filter hardcoded to two services |
| B17 | Medium | Query state | Refetch error replaces loaded content |
| B18 | Medium | Query state | Favorite/download mutations leave caches stale |
| B19 | Medium | Filters | “Clear filters” cannot clear global/auto defaults |
| B7 | Low-Medium | Filters | Per-creator media filter accepts thumbnails |
| B9 | Low-Medium | Thumbnails | Transient failure cached as permanent |
| B20 | Low-Medium | Attachments | Wrong play target, cached thumbnail, keyboard bypass |
| B21 | Medium | Security | Account session file is world-readable before chmod |
| B22 | Medium | Downloads | Local completion matched by transient signed URL |
| B23 | Low | Docs | Command inventory is stale |

---

## 2. Verification baseline

Commands actually run from the repository root unless noted.

| Check | Result |
| --- | --- |
| `npm run typecheck` | PASS, exit 0 |
| `npm run lint` | PASS, exit 0 |
| `npm test` | PASS — 45 files, 267 tests |
| `npm run build` | PASS — Vite build; one 622.52 kB chunk warning |
| `cargo fmt --check` (in `src-tauri`) | PASS |
| `cargo clippy --workspace --all-targets -- -D warnings` | PASS |
| `cargo test --workspace` | PASS — 209 tests |
| `jscpd` production scan | 44 clones, 665 duplicated lines, 1.52% |

The build warning is not a correctness bug, but the 622 kB main chunk is worth splitting later.

---

## 3. Bugs and behavioural risks

### B1 — Local media URLs are cached forever, but the loopback server can change port (High, mobile)

**Where**

- `src/shared/api.ts:39` — `const localMediaUrls = new Map<string, Promise<string>>();`
- `src/shared/api.ts:373-388` — the map is keyed by file path and only bypassed by `{ fresh: true }`.
- `src-tauri/src/lib.rs:259-277` — on `RunEvent::Resumed`, the backend calls `restart_listener()` when the old socket is unhealthy.
- `src-tauri/src/infra/local_http/mod.rs:209-214` — `restart_listener` rebinds on a **fresh port**.
- `src-tauri/src/infra/local_http/mod.rs:55-94` — only 256 tokens are kept; older tokens are evicted even inside the 30-minute grace window under churn.
- Consumers without a retry: `src/features/media/ui/MediaThumbnail.tsx:52-64`, `src/features/media/model/useImageViewerSource.ts:43-53`, `src/features/downloads/ui/DownloadRow.tsx:70-75`.

**Evidence**

```ts
// src/shared/api.ts
const localMediaUrls = new Map<string, Promise<string>>();

localMediaUrl: (path, options) => {
  if (options?.fresh) { /* bypass cache */ }
  const cached = localMediaUrls.get(path);
  if (cached) return cached;          // <- returned forever
  const pending = call<string>("local_media_url", { path });
  localMediaUrls.set(path, pending);
  return pending;
},
```

**Failure scenario**

1. The user views a downloaded image/video thumbnail. The URL `http://127.0.0.1:<old-port>/media/<token>` is cached by path.
2. The app is suspended on iOS/Android. On resume the listener is dead, so `restart_listener()` binds a new port.
3. Every later `localMediaUrl(samePath)` returns the old promise with the old port.
4. The player recovers because `useMediaSource` retries with `{ fresh: true }` after a media error (`useMediaSource.ts:310-315`).
5. Images and video thumbnails do **not** retry with `fresh`. `MediaThumbnail` falls back to the remote thumbnail for images, but a local-only downloaded video renders a broken `<video>` with no fallback. The same stale URL also survives component remounts because the module cache is global.

Token eviction causes the same symptom in a long session, even without a resume.

**Suggested fix**

- Add a server generation (or base URL) to the `local_media_url` response and key the cache by generation.
- Or emit a Tauri event such as `media-server://rebound` on successful rebind, listen once in `src/shared/api.ts`, and clear `localMediaUrls`.
- On image/video `onError`, retry once with `{ fresh: true }` before falling back to the remote URL.
- Add a regression test that simulates `kill_listener()` + `restart_listener()` and proves a previously requested path is re-minted.

---

### B2 — Search runs synchronous SQLite work on the Tokio runtime (Medium)

**Where**

- `src-tauri/src/features/search/service.rs:64` — `let names = creator_lookup(&self.state, &raw_posts);`
- `src-tauri/src/features/posts/summary.rs:10-12` — `creator_lookup` performs the DB work synchronously.
- `src-tauri/src/features/posts/summary.rs:14-33` — the async twin `creator_lookup_blocking` exists precisely for async callers and says so in its doc comment.

**Evidence**

```rust
// search/service.rs:63-65
let mut filtered: Vec<PostSummary> = {
    let names = creator_lookup(&self.state, &raw_posts); // sync DB on async thread
    raw_posts
```

```rust
// posts/summary.rs:14-22
/// Same creator-name batch as `creator_lookup`, but the whole run of
/// per-creator queries executes once on the blocking pool instead of the
/// Tokio worker thread.
pub(crate) async fn creator_lookup_blocking(...)
```

**Why it matters**

This violates the repository rule that DB work runs through `shared::task::blocking`. Each search pays a burst of per-creator queries while occupying a Tokio worker, which can delay other commands and downloads under load.

**Suggested fix**

```rust
let names =
    crate::features::posts::summary::creator_lookup_blocking(
        Arc::clone(&self.state.db),
        &raw_posts,
    )
    .await;
```

This is a one-line behavioural fix plus a test that search returns the same results.

---

### B3 — Opening a playlist can make unbounded sequential API calls and synchronous DB writes (Medium-High)

**Where**

- `src-tauri/src/features/library/service.rs:105-138` — `list_playlist_items` loops over every item without a thumbnail.
- Inside the loop, video/audio items call `self.state.api.post(...).await` sequentially (`:123-127`).
- Image/video thumbnails are written with direct `self.state.db.set_playlist_item_thumbnail(...)` calls (`:111-114`, `:131-134`), outside the blocking pool, and the result is discarded.

**Evidence**

```rust
for item in &mut items {
    if item.thumbnail_url.is_some() { continue; }

    if item.media_kind == "image" {
        item.thumbnail_url = Some(item.media_url.clone());
        let _ = self.state.db
            .set_playlist_item_thumbnail(item.id, &item.media_url); // sync DB
        continue;
    }

    if item.media_kind == "video" || item.media_kind == "audio" {
        ...
        if let Ok(post) = self.state.api
            .post(&item.service, &item.creator_id, &item.post_id, None)
            .await          // one network round-trip per item, serially
        { ... }
    }
}
```

**Failure scenario**

A 200-item playlist whose items have no stored thumbnail fires up to 200 sequential `get_post` requests. With the default 30-second timeout, an offline or slow archive can block the playlist page for a very long time. The command does not return until every item is processed, so the UI shows a spinner rather than the items that are already available.

`DownloadService::list` already solves the same problem with a cap: it enriches at most 8 pending records per call (`src-tauri/src/features/downloads/service.rs:98-126`). Playlists should do the same, or enrich in the background.

**Suggested fix**

- Return playlist items immediately; move thumbnail enrichment to a background task with a concurrency cap (for example 4-8) and a short timeout.
- Wrap `set_playlist_item_thumbnail` in `blocking(...)`.
- Alternatively, store the thumbnail when the item is added, and only lazily fetch a bounded number per page.
- Add a test with more than 8 thumbnail-less items proving the command does not serially await all of them.

---

### B4 — Creator sync/count perform synchronous DB calls on the async runtime (Medium/Low)

**Where**

- `src-tauri/src/features/creators/service.rs:33-40` — after the blocking `sync_creators`, two `set_raw_setting` calls run directly on the async thread.
- `src-tauri/src/features/creators/service.rs:49-53` — `get_raw_setting` runs directly inside `async fn count`.

**Evidence**

```rust
let count = blocking(move || db.sync_creators(&creators)).await?;
self.state
    .db
    .set_raw_setting("creators_synced_at", &now_ts().to_string())?; // sync
self.state
    .db
    .set_raw_setting("creators_import_state_synced", "1")?;         // sync
```

**Suggested fix**

- Combine the two settings writes into the same `blocking` closure as `sync_creators`, or one follow-up `blocking` closure.
- Wrap the `count` read in `blocking`.
- The same helper used by `status()` (`:63-85`) already shows the correct shape.

---

### B5 — MEGA/Proton download progress writes SQLite on the async worker thread (Medium)

**Where**

- `src-tauri/src/infra/downloads/worker.rs:293-305` — MEGA progress callback calls `state.db.update_download(...)` directly.
- `src-tauri/src/infra/downloads/worker.rs:339-351` — Proton does the same.
- Contrast the direct-download path at `worker.rs:242-248`, which correctly uses `blocking(...)`.

**Evidence**

```rust
|downloaded, _total| {
    record.downloaded_bytes = downloaded as i64;
    if last_emit.elapsed() >= Duration::from_millis(220) {
        last_emit = Instant::now();
        let _ = state.db.update_download(  // sync SQLite on async callback
            &record.id,
            record.downloaded_bytes,
            record.total_bytes,
            "downloading",
            None,
        );
        let _ = app.emit("download://progress", record.clone());
    }
},
```

**Why it matters**

`Db` guards a synchronous rusqlite connection. Each progress tick can block the Tokio worker on a mutex and disk write. Two provider downloads plus other tasks can stall unrelated async work. It also contradicts the documented DB rule.

**Suggested fix**

- Send progress through an `mpsc`/watch channel to a dedicated blocking updater, or batch DB writes on an interval.
- At minimum, reuse one helper for the MEGA/Proton callbacks and use `blocking` from a spawned task rather than calling SQLite in the media callback.
- Add a test that a progress update does not run on the async thread (a simple wrapper with a flag is enough).

---

### B6 — The “global” provider resolution semaphore is per-call, not global (Medium)

**Where**

- `src-tauri/src/features/posts/service.rs:17-26` — a static `MEDIA_RESOLVE_GATE` with the comment that provider lookups are shared by feed summaries, downloads and detail enrichment.
- `src-tauri/src/features/posts/service.rs:669` — only `resolve_scan_media_kinds` uses that gate.
- `src-tauri/src/features/posts/service.rs:327` — `resolve_attachments` creates a new local `Semaphore::new(4)`.
- `src-tauri/src/features/posts/service.rs:788` — `enrich_popular_media` creates a new local `Semaphore::new(6)`.

**Evidence**

```rust
static MEDIA_RESOLVE_GATE: OnceLock<Arc<tokio::sync::Semaphore>> = OnceLock::new();

fn media_resolve_gate() -> Arc<tokio::sync::Semaphore> {
    MEDIA_RESOLVE_GATE
        .get_or_init(|| Arc::new(tokio::sync::Semaphore::new(4)))
        .clone()
}
```

```rust
// resolve_attachments
let gate = Arc::new(tokio::sync::Semaphore::new(4));
```

```rust
// enrich_popular_media
let gate = Arc::new(tokio::sync::Semaphore::new(6));
```

**Failure scenario**

Two post-detail requests can each run 4 provider lookups, while the Popular feed runs 6 more and a creator scan runs 4. That is up to 14 concurrent provider requests, defeating the stated cap and increasing the chance of provider rate limits or temporary blocks.

**Suggested fix**

Use `media_resolve_gate()` in all three paths. If popular enrichment needs a different concurrency, give the shared gate a documented limit and acquire it everywhere.

---

### B7 — Per-creator “Files and pictures” filter treats a thumbnail as media, unlike the global filter (Low-Medium)

**Where**

- `src/shared/lib/creatorFilters.ts:337-344` — the per-creator filter keeps a post when `post.thumbnailUrl` exists.
- `src-tauri/src/features/posts/filters.rs:63-70` — the global backend filter explicitly requires a real source and says a thumbnail is not evidence of an attachment.
- `src-tauri/src/features/posts/filters.rs:78-129` — the summary filter follows the same “attachment count/kinds” rule.

**Evidence**

```ts
if (
  filter.mediaFilter === "filesAndPictures" &&
  post.attachmentCount === 0 &&
  post.mediaKinds.length === 0 &&
  !post.thumbnailUrl          // <- accepts cover art as media
) {
  return false;
}
```

**Failure scenario**

A text-only post with a creator/cover thumbnail survives the per-creator “Files and pictures” filter, while the same post is hidden by the global filter. Creator feeds skip the global filter in Rust so the per-creator override can work, so the two code paths must agree on what counts as media.

The same function has a second asymmetry: `audioOnly` at `:334-335` hides a post when `mediaKinds` does not include `"audio"`, even while `mediaPending` is true. `filesOnly` explicitly keeps a pending post (`post.mediaPending !== true` at `:346-348`), so a creator feed with cloud audio links can lose its audio posts before the provider metadata resolves.

**Suggested fix**

Drop `!post.thumbnailUrl` from the per-creator rule, and treat `mediaPending === true` as “keep” for `audioOnly` as well. Add parity tests with a text-only thumbnail post and a pending cloud-audio post.

---

### B8 — The service filter is hardcoded to two services in three screens (Medium)

**Where**

- `src/features/creators/ui/Creators.tsx:134-136`
- `src/features/posts/ui/Discover.tsx:201-203`
- `src/features/search/ui/Search.tsx:268-270`

**Evidence**

```tsx
<option value="">All services</option>
<option value="patreon">Patreon</option>
<option value="fanbox">Pixiv Fanbox</option>
```

Meanwhile `src/shared/lib/constants.ts:65-71` already defines five labels:

```ts
export const SERVICE_LABELS: Record<string, string> = {
  patreon: "Patreon",
  fanbox: "Pixiv Fanbox",
  discord: "Discord",
  gumroad: "Gumroad",
  subscribestar: "SubscribeStar",
};
```

**Why it matters**

Creators from Discord, Gumroad or SubscribeStar cannot be selected in any service filter. Adding a sixth service requires editing three JSX blocks, and one will eventually be missed.

**Suggested fix**

Export a shared `SERVICE_OPTIONS` derived from `SERVICE_LABELS` and render one `ServiceFilter` component in all three screens. If only some services are supported by the archive, define that list in one place and document why.

---

### B9 — A transient thumbnail failure is remembered as permanent (Low-Medium)

**Where**

- `src-tauri/src/features/downloads/service.rs:108-115` — `mark_thumbnail_attempted` is called before `api.post(...)`.
- `src-tauri/src/features/library/service.rs:118-127` — same pattern.
- `src-tauri/src/features/posts/summary.rs:202-218` — the set has no eviction and says failures are remembered for the process.

**Evidence**

```rust
if thumbnail_attempted(&attempt_key) { continue; }
mark_thumbnail_attempted(&attempt_key);      // marked before the request
if let Ok(post) = self.state.api.post(...).await {
    ...
}
```

**Failure scenario**

The app starts offline. The first Downloads/Playlist load marks every thumbnail-less item as attempted, the API calls fail, and the thumbnails never load again until the app restarts, even after the network returns. The comment says “best-effort”, but a transient network error is being cached as “this post has no thumbnail”.

**Suggested fix**

Mark only after a successful response that genuinely has no thumbnail, or track a retry count/time instead of a permanent set. Add a test that a failed lookup can be retried later.

---

### B10 — A truncated `206` download is marked completed (High)

**Where**

- `src-tauri/src/infra/downloads/worker.rs:359-398` — `fetch_with_retry` sends `Range: bytes=0-` and accepts any success status, including `206`.
- `src-tauri/src/infra/downloads/worker.rs:200-208` — `save_download_response` derives the expected size from `content_length()`.
- `src-tauri/src/infra/downloads/worker.rs:255-263` — completeness is `downloaded_bytes == total_bytes`.
- `src-tauri/src/infra/media_cache.rs:239-249` — the media cache already guards this case with `is_complete_download`, but the download worker does not.

**Evidence**

```rust
// worker.rs:375-397
let response = ... .header(reqwest::header::RANGE, "bytes=0-").send() ...;
let status = response.status();
if status.is_success() {
    return Ok(response);          // includes 206 Partial Content
}
```

```rust
// worker.rs:208
record.total_bytes =
    known_total.or_else(|| response.content_length().map(|v| v as i64));
```

**Failure scenario**

A CDN or proxy caps range responses and answers `Range: bytes=0-` with:

```text
206 Partial Content
Content-Range: bytes 0-1048575/52428800
Content-Length: 1048576
```

The worker records `total_bytes = 1,048,576`, downloads exactly that many bytes, and the equality check passes. The file is silently truncated but marked `completed`.

A related failure: `fetch_with_retry` accepts any `2xx`, and `save_download_response` never checks the content type or that the body is non-empty. An expired signed URL that answers `200 text/html` with a login page is saved as a media file and marked completed. The media cache already rejects this with `is_html_content_type` (`media_cache.rs:67-75`); the download worker does not.

**Suggested fix**

For direct downloads, parse `Content-Range` on `206` and require `start == 0` and `end + 1 == total`; otherwise fail or continue fetching the remaining ranges. Do not use the `206` `Content-Length` as the full-file size. Reject an HTML content type and a zero-byte body before marking completed. Add `wiremock` tests for a short `206` and a `200 text/html` response.

---

### B11 — Cancelling a queued download can remove the retry's cancellation token (High)

**Where**

- `src-tauri/src/infra/downloads/worker.rs:21-27` — `download_gate.acquire().await` is not cancellation-aware.
- `src-tauri/src/infra/downloads/worker.rs:30-40` — the cancellation branch removes the map entry by download id.
- `src-tauri/src/infra/downloads/worker.rs:109-111` — the final cleanup removes the map entry by id unconditionally.
- `src-tauri/src/infra/downloads/worker.rs:440-456` — `cancel_active` waits at most 1 second.
- `src-tauri/src/infra/downloads/mod.rs:189-199` — retry inserts a new token under the same id.

**Evidence**

```rust
// worker.rs:21
let _permit = match state.download_gate.acquire().await { ... }; // cannot be cancelled

// worker.rs:31-34
_ = token.cancelled() => {
    if let Ok(mut map) = state.downloads.lock() {
        map.remove(&record.id);       // removes whatever token is there now
    }
    ...
}
```

**Failure scenario**

1. Download A is queued behind the global gate and does not run for more than a second.
2. The user cancels A. `cancel_active` times out after 1 second, then the row is marked `cancelled`.
3. The user presses Retry. `retry` inserts a new token for the same id and starts worker B.
4. Worker A finally acquires the gate, sees its old token cancelled, and removes the map entry **by id**, deleting worker B's token.
5. B can no longer be cancelled. `clear_all` and the mobile background-download bookkeeping no longer see it either.

**Suggested fix**

- Wrap the gate acquisition in `tokio::select!` with the token so a queued worker exits immediately.
- Store a generation or the `CancellationToken` identity alongside the map entry, and only remove it if it is still the worker's own token.
- Add a regression test with `download_gate = 1`: queue two downloads, cancel the first while queued, retry it, then assert the retry token is still in the map and can be cancelled.

---

### B12 — Transcode output is written in place, so a partial file is treated as complete (High/Medium)

**Where**

- `src-tauri/src/infra/transcode.rs:411-414` — if the final output path exists, it is returned immediately.
- `src-tauri/src/infra/transcode.rs:297` — `run_ffmpeg` removes the final output before starting.
- `src-tauri/src/infra/transcode.rs:677-680` — cleanup removes the output only on an ordinary `Err` result.
- `src-tauri/src/infra/media_cache.rs:455-468` — stale cleanup only removes `.part-*` and `.transcode-source-*`, never `transcoded-*`.

**Evidence**

```rust
let output = output_path(state, url.as_str());
if output.is_file() {
    return Ok(state.media_server.url_for(&output)); // may be a partial encode
}
```

**Failure scenario**

The app is killed or ffmpeg is terminated while writing `transcoded-<hash>.mp4`. On the next launch, `output.is_file()` is true, so the player is handed the truncated MP4 and fails to play. A second concurrent transcode request can also observe the file while the first is still writing it.

**Suggested fix**

Encode to a unique `.part-*` path, flush/close, then atomically rename to the final name only after ffmpeg exits successfully. Add a single-flight map per URL. Extend `cleanup_stale` to remove abandoned `transcoded-*` partials (or move them to a `.transcode-part-*` prefix that cleanup already recognizes).

---

### B13 — Media-cache prune/clear can delete files that are still being used (Medium)

**Where**

- `src-tauri/src/infra/media_cache.rs:402-450` — `prune_cache` skips `.part-*` and `.transcode-source-*`, but counts `transcoded-*.mp4` and active cached media as evictable.
- `src-tauri/src/infra/media_cache.rs:381-399` — `clear` deletes every file, including in-flight `.part-*` and `.transcode-source-*`.

**Why it matters**

The loopback server serves cached/transcoded files by path. If pruning removes a file after `cache_media` returned its URL, the next range request gets `404`. If `clear` runs while a transcode is active, it removes ffmpeg's input or output. The existing comment already recognizes this class of problem for `.transcode-source-*`, but the protection is incomplete.

**Suggested fix**

Track active cache/transcode paths (a `Mutex<HashSet<PathBuf>>` or a token registry) and skip them in prune/clear. Apply a grace window before a freshly renamed cache entry is eligible for eviction. Cancel active transcodes before clearing the cache.

---

### B14 — Re-adding a playlist item keeps its expired `media_url` (Medium)

**Where**

- `src-tauri/src/infra/sqlite/library.rs:135-150` — the upsert updates title, creator name, thumbnail and kind, but not `media_url`.
- Playback and download use `item.mediaUrl` directly: `src/features/playlists/ui/Playlist.tsx:101,308` (via `queueItemFromPlaylistItem`).

**Evidence**

```sql
ON CONFLICT(playlist_id, media_path) DO UPDATE SET
   title = excluded.title,
   creator_name = excluded.creator_name,
   thumbnail_url = COALESCE(excluded.thumbnail_url, playlist_items.thumbnail_url),
   media_kind = excluded.media_kind
```

**Failure scenario**

Deferred archive attachments use temporary signed URLs. The stable playlist key is `media_path`, which excludes the signature. Re-adding the same media after the URL expires updates the row but leaves the old signed `media_url`, so playlist playback/download keeps failing until the item is deleted and re-added.

**Suggested fix**

Add `media_url = excluded.media_url` (and keep `added_at`/position stable) to the `DO UPDATE` clause. Add a round-trip test: insert, change the signed URL, upsert, assert the new URL is returned.

---

### B15 — Loopback response headers can receive unvalidated provider metadata (Medium, security hardening)

**Where**

- `src-tauri/src/infra/local_http/mod.rs:859-866` — `content_type` and `etag` are interpolated into raw HTTP headers.
- `src-tauri/src/infra/providers/remote/nextcloud.rs:450-461` — DAV text is only `trim()`ed.
- `src-tauri/src/infra/providers/remote/nextcloud.rs:674-680, 692-704` — the DAV ETag and MIME type become `RemoteMedia.etag` / `content_type`.

**Evidence**

```rust
let mut headers = format!(
    "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\n...
     ETag: {etag}\r\n..."
);
```

```rust
fn apply_field(record: &mut DavRecord, field: DavField, text: &str) {
    let text = text.trim();          // internal CR/LF survives
    ...
    DavField::ContentType => record.content_type = text.to_string(),
    DavField::Etag => record.etag = text.to_string(),
}
```

**Why it matters**

A self-hosted Nextcloud share can return a PROPFIND value containing an encoded newline (`&#10;`). It reaches the loopback response as a raw header line. Full exploitability against the webview is unverified, but header splitting on `127.0.0.1` is not a property the app should allow.

**Suggested fix**

Validate every value written into a loopback header: reject CR/LF and other control characters, cap the length, and fall back to `application/octet-stream` / a synthetic ETag. Prefer a typed header builder over `format!`.

---

### B16 — API body reads ignore cancellation and some have no size cap (Medium)

**Where**

- `src-tauri/src/infra/pawchive_api/endpoints.rs:29-31` — `response.json()` after the cancellable `send`.
- `src-tauri/src/infra/pawchive_api/endpoints.rs:265-268` — `popular_posts_html` uses `response.text()` with no cap.
- `src-tauri/src/infra/pawchive_api/mod.rs:302-308` — every cached JSON GET reads the body with `response.json()`.
- The correct pattern already exists at `endpoints.rs:113-132` (`similar_creators_html` streams chunks with a timeout, cancellation and `MAX_HTML_BYTES`).

**Why it matters**

The cancellation token only covers the request until headers. A cancelled `sync_creators` can keep downloading and parsing a large creator index. `popular_posts_html` can grow without a limit. `cached_value` holds the per-URL in-flight lock while reading the body, so a stalled body blocks other callers for the same URL until they observe their own cancellation.

**Suggested fix**

Extract one `read_body(response, cancel, max_bytes)` helper using `select!` on the token, a per-chunk timeout and a hard byte limit; use it for every JSON/HTML read.

---

### B17 — A background refetch error replaces already loaded content (Medium)

**Where**

- `src/features/posts/ui/PostDetail.tsx:800` — `if (post.isError || !detail)`
- `src/features/creators/ui/CreatorProfile.tsx:504`
- `src/features/posts/ui/Discover.tsx:254`
- `src/features/search/ui/Search.tsx:335`
- `src/features/creators/ui/Creators.tsx:157`

**Evidence**

```tsx
// PostDetail.tsx
if (post.isError || !detail) {
    // full-page error, even when post.data still exists
```

**Why it is wrong**

In TanStack Query v5, `isError` is `status === "error"`, and a failed background refetch (window focus, reconnect, next-page fetch) sets `status` to error while keeping `data`. The screens above then throw away content the user is already reading and show a full-page error. The installed query-core confirms `isRefetchError = isError && hasData` and `isLoadingError = isError && !hasData` (`queryObserver.js:380-405`).

**Suggested fix**

Use `isError && !data` (or `isLoadingError`) for full-page errors. Show `isRefetchError` / `isFetchNextPageError` as an inline banner with a retry action while keeping the loaded items visible. Add a test that renders data, rejects a refetch, and asserts the items remain.

---

### B18 — Favorite and download mutations leave related caches stale (Medium)

**Favorite stars**

- `src/features/creators/ui/CreatorCard.tsx:45-47` invalidates `favoritesCreators`, `creators` and `creator(service, id)`.
- `src/features/creators/ui/CreatorProfile.tsx:290-292` invalidates the same set.
- Search’s “All” tab renders creator cards from `["search", query, service, media, sort]` (`Search.tsx:154-159,392-397`), and Similar Creators uses `["creator-similar", ...]`. Neither key is invalidated, so the star stays stale until an unrelated refetch.
- Fix: add `queryKeys.searchAll()` and `queryKeys.creatorSimilarAll()` to one shared favorite mutation.

**Completed downloads**

- `src/app/events/useDownloadEvents.ts:31-35` invalidates only `downloads` and `playlistItems` on `download://complete`.
- `src/features/posts/ui/PostDetail.tsx:165-168` prefers `attachmentQuery.data` over fresh `fastAttachments`.
- A completed download updates the database, but the post’s resolved-attachment cache still has no `localPath`, so Play keeps streaming from the provider and the Download button still looks enabled. Clicking it starts another record.
- Fix: invalidate `queryKeys.postAll()` and a `["post-attachments"]` prefix on completion, and merge fresh `localPath`/`locked`/`unavailable` fields from the fast attachments into cached resolved attachments.

---

### B19 — “Clear filters” cannot clear the global default or auto-ASMR (Medium)

**Where**

- `src/shared/lib/creatorFilters.ts:276-287` — `creatorFilterActive` compares `mediaFilter` to `"all"`, not to the current global default.
- `src/shared/lib/creatorFilters.ts:146-158` — a creator with no stored filter is loaded with `mediaFilter: globalMediaFilterDefault`.
- `src/features/creators/model/useCreatorFilterState.ts:61-70` — `clearFilter` writes the global default back and does not set `asmr: false`.
- `src/features/creators/ui/CreatorProfile.tsx:242-253` — auto-detected ASMR adds `audioOnly` through `effectiveFilter`.

**Failure scenario**

Set the main media filter to “Files only”. Every creator page now shows an active filter badge and, when empty, a “Clear filters” button. Clicking Clear writes “Files only” back, so the badge remains. For an auto-detected ASMR creator, `clearFilter` also leaves `asmr` unset, so auto-audio-only is re-applied immediately.

**Suggested fix**

Compare against `getGlobalMediaFilterDefault()` in `creatorFilterActive`, and have `clearFilter` persist `asmr: false` when the user explicitly clears an auto-detected override. Add tests for both cases.

---

### B20 — Attachment edge cases: wrong primary play target, invisible cached thumbnails, keyboard bypass (Low-Medium)

**1. “Play media” picks the first attachment even if it is locked or unavailable**

- `src/features/posts/ui/PostDetail.tsx:929-932` renders `playPost(playable[0])`.
- `playable` includes every audio/video attachment; `playPost` at `:266-291` prompts for the first locked item or shows “File unavailable” for the first unavailable one, without trying later eligible files.
- Fix: choose the first attachment with `!locked && !unavailable && !resolving`; only show the error/password path when none is eligible.

**2. Cached post thumbnails can stay at `opacity-0`**

- `src/features/posts/ui/PostCard.tsx:45-46,89-115` has no `imageRef.current.complete` check.
- `MediaThumbnail.tsx:97-101` and `CreatorVisuals.tsx:54-56` already handle the cached-image-before-`onLoad` case; `PostCard` does not.
- Fix: add a ref and an effect that sets `imageLoaded` when the image is already complete.

**3. `disabled` attachments are only mouse-disabled**

- `src/features/posts/ui/PostAttachments.tsx:57-61` applies `pointer-events-none` to the section, but child buttons are only disabled by `resolving`/`unavailable` (`:82-85`).
- Keyboard users can still tab to the buttons and press Enter/Space; screen readers get no disabled state.
- Fix: use `inert` on the section or propagate `disabled` into every child button and guard the handlers.

---

### B21 — The account session file is written world-readable before chmod (Medium, Unix)

**Where**

- `src-tauri/src/features/account/service.rs:20-29` — `std::fs::write(&path, raw)` then `set_permissions(0o600)`, and the chmod result is ignored.
- Contrast `src-tauri/src/infra/provider_passwords.rs:102-131`, which already creates the temp file with `mode(0o600)` and explains why write-then-chmod is wrong.

**Evidence**

```rust
std::fs::write(&path, raw)?;
#[cfg(unix)]
{
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
}
```

**Why it matters**

`account.json` contains the account session cookie. On a Unix system with a permissive umask, the file exists briefly as world-readable, and if `set_permissions` fails the session stays readable for the life of the file. The provider-password store was already fixed for exactly this race; the account file was missed.

**Suggested fix**

Write through a temporary file created with `OpenOptionsExt::mode(0o600)`, then rename it into place, following `ProviderPasswords::persist`. Do not ignore the permission error.

---

### B22 — Completed downloads are matched to post attachments by a transient signed URL (Medium)

**Where**

- `src-tauri/src/features/posts/service.rs:97-104` — `apply_local_downloads` matches `record.url` against `attachment.url` / `attachment.download_url`.
- `src-tauri/src/shared/models/post.rs:450-469` — deferred attachments derive their URL from a `temp_url` / `temp_download_url`; the stable `path` is separate.
- `src-tauri/src/infra/downloads/mod.rs:604-605` — the download record stores `attachment.download_url`.

**Evidence**

```rust
let Some(record) = downloads.iter().find(|record| {
    record.url == attachment.url || record.url == attachment.download_url
}) else {
    continue;
};
attachment.local_path = Some(record.file_path.clone());
```

**Failure scenario**

A post uses a deferred archive attachment with a signed URL. The user downloads it, so the record stores the URL that was valid at download time. The signature rotates. On the next post open, `Attachment::new` produces a fresh signed URL, the equality check fails, and `local_path` stays `None`. The post then resolves the provider again, shows the Download button, and can start a duplicate download even though the file is already on disk.

**Suggested fix**

Store a stable attachment identity in the download record (the archive-relative `path`, plus service/creator/post) during the next migration, and match on that instead of the signed URL. Until then, fall back to a collision-safe `(post_id, sanitized file_name)` match. Add a test with an old signed URL in the record and a fresh signed URL on the attachment.

---

### B23 — The command inventory in `CONTRACTS.md` is stale (Low)

**Where**

- `docs/architecture/CONTRACTS.md:6` says “Tauri commands (64)”.
- Actual registered commands: **72** (`src-tauri/src/commands.rs`, `src-tauri/src/lib.rs`).
- Missing from the inventory: `set_provider_password`, `forget_provider_password`, `unlock_provider_link`, `resolve_post_attachments`.

**Evidence**

A mechanical comparison of `#[tauri::command]` functions against backticked names in the contract section returned:

```text
actual 72
listed 68 real command names
missing from docs:
  forget_provider_password
  resolve_post_attachments
  set_provider_password
  unlock_provider_link
```

**Why it matters**

`CONTRACTS.md` is the reference for command names and arguments. A stale list makes the next audit or migration miss commands, especially the password/unlock surface.

**Suggested fix**

Update the count and add the four commands, with their argument names. Consider generating the list in a test so it cannot drift again.

---

## 4. Additional verified findings (deep pass)

These were found while cross-checking the command surface, provider walkers and download paths. They are kept separate so the IDs in section 3 remain stable.

### A1 — Creators page and creator picker share one cache key with incompatible shapes (High)

**Where**

- `src/shared/query/keys.ts:55-56` — `creatorsDirectory(query, service, sort)` returns `["creators", "directory", query, service, sort]`.
- `src/features/creators/ui/Creators.tsx:51-60` — `useInfiniteQuery` stores `{ pages, pageParams }`.
- `src/features/downloads/ui/CreatorDownloadDialog.tsx:225-236` — `useQuery` stores a single `CreatorPage`, using the same key for the default empty query/popular sort.

**Failure scenario**

Open the Creators tab with the default search and Popular sort. The cache now holds `InfiniteData`. Open “Download from creator” within the stale window; the dialog reads `creators.data?.items`, which is `undefined` on `InfiniteData`, so it shows “No creators match this search”. In the reverse order, the Creators page reads `creators.data?.pages` from a plain `CreatorPage` and renders an empty directory until a refetch.

**Suggested fix**

Give the picker its own key (for example `creatorPicker(query, limit)`) or make it use the same infinite-query shape. Add a test that opens both surfaces in either order and asserts both lists render.

### A2 — Path relocation can repoint a failed download at another creator's completed file (High)

**Where**

- `src-tauri/src/features/downloads/service.rs:81-93` — `list` rewrites `file_path` for every record whose file is missing, with no status check.
- `src-tauri/src/infra/downloads/paths.rs:92-102` — relocation searches by filename (nested folder first, then the flat root).
- `src-tauri/src/infra/downloads/mod.rs:168,225,270` — retry, delete and clear-all unlink the recorded path.

**Failure scenario**

An interrupted download `Downloads/Ada/clip.mp4` has its partial removed at startup. Another creator already has `Downloads/clip.mp4`. Opening the Downloads page repoints the failed record at the completed file. Pressing Retry, deleting that record, or “Clear all” then unlinks the other creator's completed media, violating the “completed files stay on disk” contract.

**Suggested fix**

Do not persist a relocation for a missing file unless the candidate preserves the recorded relative tail and is not referenced by another download. Make retry/delete/clear-all verify ownership before `remove_if_inside`; use one shared relocation helper for playlists, downloads and settings.

### A3 — Nextcloud PROPFIND is fully buffered before the size cap is checked (Medium, security/DoS)

**Where**

- `src-tauri/src/infra/providers/remote/nextcloud.rs:301-318` — `response.bytes()` reads the whole body, then checks `MAX_DAV_BODY` (8 MiB).

**Failure scenario**

Nextcloud is self-hosted on an arbitrary public host. A malicious share can return a huge or chunked PROPFIND body; the app buffers all of it before rejecting it, so simply opening a post can exhaust memory. `Content-Length` is not checked first either.

**Suggested fix**

Read chunk-by-chunk with a hard cap, abort as soon as the cap is exceeded, and reject an oversized `Content-Length` before reading. Add a `wiremock` test with a body larger than the cap.

### A4 — Post summary thumbnails bypass the URL validation used by attachments (Medium, security/consistency)

**Where**

- `src-tauri/src/shared/models/post.rs:551-580` — `Attachment::new` validates the URL, but the thumbnail is rebuilt from raw `file.temp_url()` / `file.path`.
- `src/features/posts/ui/PostCard.tsx:103-114` — the feed loads `post.thumbnailUrl` directly.

**Failure scenario**

Archive data can contain an `http://`, loopback, or private-host `temp_url`/`path` for an image. `Attachment::new` would reject it, and detail views drop it, but `PostSummary::from_post` puts the raw value into `thumbnailUrl`; the feed then loads it in the webview. The feed and detail disagree about which URLs are safe.

**Suggested fix**

Use the already-validated `attachment.thumbnail_url`, or call `validate_media_remote_url` before assigning `thumbnail_url`. Add a test with a private-host image URL and assert the summary has no thumbnail.

### A5 — Lower-severity batch (verified)

| ID | Severity | Location | Problem / fix |
| --- | --- | --- | --- |
| A5 | Medium | `src-tauri/src/features/posts/service.rs:788-793`, `:869-872` | “Files and pictures” skips enrichment for cards with attachments even when `hide_unavailable_posts` is on, so an imported over-limit post stays visible. Pass the flag into `enrich_popular_media` and enrich those cards. |
| A6 | Medium | `src-tauri/src/infra/providers/remote/gofile.rs:337-343` | The depth-limit check uses `break`, abandoning every shallower sibling folder still pending. Use `continue` for the depth check and keep `break` for the global caps. |
| A7 | Medium | `src-tauri/src/features/library/service.rs:24-31` vs `src-tauri/src/infra/downloads/paths.rs:94-101` | Playlist path repair tries the flat same-named file before the creator folder; downloads repair does the opposite. A playlist can play the wrong file. Use one shared relocation helper with the nested candidate first. |
| A8 | Medium | `src-tauri/src/infra/providers/remote/mod.rs:86-90,131-147` | The remote metadata cache never evicts expired entries and has no maximum; it can retain Nextcloud `Authorization` headers and GoFile cookies for the process lifetime. Add TTL pruning and a cap, as Proton already does. |
| A9 | Medium | `src-tauri/src/infra/providers/mega/resolver.rs:481-507,532-575` | MEGA folder listing has no busy retry and no file/folder cap, unlike every other provider; a busy response collapses the folder to preview-only and a huge folder creates unlimited attachments. Reuse the file retry helper and cap nodes. |
| A10 | Low | `src-tauri/src/features/search/service.rs:82-88` | Search media filtering counts deferred placeholders as real media; add `file.has_real_source()` so an unplayable marker cannot satisfy an Audio/Video filter. |
| A11 | Low | `src-tauri/src/features/creators/service.rs:98-110`, `src-tauri/src/features/search/service.rs:32,137` | `validate_service` trims/lowercases but its result is discarded, so `"Patreon"` or `" patreon "` returns zero creators while post filtering is case-insensitive. Use the normalized value in SQL. |
| A12 | Low | `src-tauri/src/infra/providers/remote/nextcloud.rs:645-654,749-758` | A stale or unmatched `?path=`/`?dir=` silently falls back to the first entry/share root, so playback can target a different file. Return `NotFound` when a path was explicitly requested. |
| A13 | Low | `src-tauri/src/features/media/service.rs:64-68,93-95` | `resolve_media(refresh: true)` only bypasses the remote cache; MEGA and Proton still use their cached metadata, contradicting the command contract. Add fresh resolver paths or document the limitation. |
| A14 | Low | `src/shared/types.ts:58-62` vs `src-tauri/src/shared/models/creator.rs:35-58` | `CreatorProfile extends CreatorSummary` claims `favorited`/`is_favorite`, but the Rust profile never serializes them. Stop extending or add the fields explicitly; add a DTO test. |
| A15 | Low | `src/shared/lib/constants.ts:10` | `FALLBACK_CONFIG.appVersion` is `"1.0.3"` while the app is `1.0.8`; if `get_config` fails, Settings shows the old version. Derive it from one build-time constant or add the file to the release checklist. |
| A16 | Low | `src/shared/lib/router.ts:57-63,79-82` | `#/playlist` and `#/playlist/not-a-number` parse to an id-less `playlist` route that renders Home, but serialize back to `#/home` and title the document “Playlist”. Parse invalid ids directly as Home. |

### A17 — A failed startup read leaves defaults in place, and the next save overwrites real settings (High)

**Where**

- `src/app/model/initialize.ts:15-49` — `Promise.all([getSettings(), getConfig()])`; on any failure it sets `ready: true` and keeps `DEFAULT_SETTINGS`.
- `src/features/settings/model/store.ts:16-33` — every save sends the full in-memory `AppSettings`.
- `src-tauri/src/features/settings/service.rs:25-43` — the backend writes the whole object.
- `src/app/bootstrap/useBootstrap.ts:11-17` — an `initialized` ref prevents a retry.

**Failure scenario**

A transient `get_settings` failure (DB locked, IPC hiccup) shows the app with defaults. The user changes one setting; `saveSettings` builds the full object from those defaults and the backend persists them. Volume, download directory, blocked creators, hidden keywords and every other preference are erased. Because `initialized` is already true and `ready` is true, there is no automatic reload.

**Suggested fix**

Do not set `ready: true` when settings fail to load, or track `settingsLoaded` and reject/queue saves until it is true. Retry `initialize` with backoff rather than falling back to defaults.

### A18 — A failed settings save rewrites every creator’s media filter (Medium)

**Where**

- `src/features/settings/model/store.ts:21-29` — applies `applyMediaFilterToCreators(nextFilter)` before the backend save succeeds.
- `src/features/settings/model/store.ts:42-50` — the rollback applies `applyMediaFilterToCreators(restoredFilter)` even when `preserveCreatorFilters` was requested.
- `src/shared/lib/creatorFilters.ts:48-70` — `applyMediaFilterToCreators` deliberately overwrites every saved per-creator media filter.

**Failure scenario**

A normal settings save fails after the global filter changes. The rollback has no snapshot of the original per-creator overrides, so it overwrites them with the restored global value. During a settings import with `preserveCreatorFilters: true`, a failed save still runs the overwrite path, destroying filters the user explicitly chose to keep.

**Suggested fix**

Snapshot the stored creator filters before applying a global filter and restore the snapshot on failure; only call `applyMediaFilterToCreators` after the backend save succeeds. Skip it entirely for `preserveCreatorFilters`.

### A19 — Expanded-player error Retry is covered by the controls-toggle overlay (Medium)

**Where**

- `src/features/player/ui/Player.tsx:554-561` — the transparent “Toggle player controls” button is a later sibling with `z-10`.
- `src/features/player/ui/Stage.tsx:155-169` — the error overlay has no z-index and contains the Retry button.

**Why it is wrong**

The toggle paints above the error overlay, so a click on Retry toggles the controls instead of retrying. In expanded audio, `onVideoClick` returns early, so Retry is completely dead. Close (`z-30`) and controls (`z-20`) still work, which makes the failure look random.

**Suggested fix**

Give the error overlay a layer above the toggle (for example `z-20`) while keeping Close above it, or render the toggle beneath the error overlay. Add a test that clicks Retry with an active error.

### A20 — “Download” on a playlist queues duplicate files (Medium)

**Where**

- `src/features/playlists/ui/Playlist.tsx:421-428,567-572` — the whole-playlist and per-row Download buttons remain active even when the item has `localPath`.
- `src-tauri/src/infra/downloads/mod.rs:652-680` — `download_playlist` enqueues every item unconditionally.
- `src-tauri/src/infra/downloads/mod.rs:99-125` — `enqueue` reserves a new unique destination without checking existing records or files.

**Failure scenario**

Press Download on a playlist that is already downloaded. Every item is queued again and saved under a `-1`/`-2` suffix, creating duplicate files and duplicate download rows. The UI already shows a “Downloaded” badge, so the action contradicts the visible state.

**Suggested fix**

Skip items with a completed local file, or add a `skip_existing` option to `download_playlist` and use it from the playlist UI. Hide or disable the Download action for fully downloaded playlists.

### A21 — Lower-severity player/app issues (verified)

| ID | Severity | Location | Problem / fix |
| --- | --- | --- | --- |
| A21 | Medium | `src/features/downloads/model/downloadSchedules.ts:303-353` | Schedules never check `blockedCreators`; a blocked creator's schedule fails with `AppError::Blocked`, reports an error, then `finally` advances `nextRunAt`, repeating forever. Skip or auto-disable blocked schedules. |
| A22 | Medium | `src/features/player/ui/Player.tsx:441-462` | `onEnded` has no `loadedItemRef` guard. A late `ended` from the outgoing item can advance the new item again, skipping it or stopping playback. Guard every media handler, not only duration/time/progress. |
| A23 | Medium | `src/features/player/model/useMediaSource.ts:103-110` | A stale provider resolution can open the password dialog after the user switches items; `withProviderPassword` takes no abort/generation token and `resolveMedia` is not cancellable. Thread a generation token and skip prompting when cancelled. |
| A24 | Low | `src/features/player/model/store.ts:303-306` | Dragging volume to 0 sets `muted: true`; `toggleMute` only flips the flag, so “Unmute” leaves volume at 0. Restore a non-zero volume when unmuting. |
| A25 | Low | `src/features/player/model/useMediaSession.ts:53-55` | OS “stop” calls `clear()` without saving progress; the cleanup then sees `currentTime: 0`. Dispatch `pawchive:save-progress` before clearing. |
| A26 | Medium | `src-tauri/src/infra/providers/remote/mod.rs:303,633-640`; `nextcloud.rs:888` | The 1 TiB declared-size cap is applied only to `Content-Range`; a `200 Content-Length`, a PROPFIND size or a provider fallback size can exceed it. Apply one bounded-size helper to every size source. |
| A27 | Medium | `src-tauri/src/features/posts/service.rs:247-260`; `providers/proton/mod.rs:428-455`; `providers/remote/nextcloud.rs:785-800` | Folder expansion has no cancellation token or overall deadline, and Proton has no folder-count cap. A malicious/large share can hold post-open for minutes. Thread a token/deadline and cap totals. |
| A28 | Medium | `providers/proton/mod.rs:449-453`; `providers/remote/gofile.rs:352-359`; `providers/remote/nextcloud.rs:793-800` | Folder walks silently drop files/subtrees on per-node errors (Proton `if let Ok`, GoFile non-root errors, Nextcloud parse abort), so the returned listing looks complete but misses media. Return an explicit partial result or fail. |
| A29 | Medium | `src-tauri/src/features/posts/service.rs:107` | `apply_local_downloads` sets `localPath` without checking that the file still exists; a deleted/stale-container file makes post detail show “Already downloaded” and blocks re-download. Use `local_media_file`/`relocated_download_path` before setting it. |

---

## 5. Duplication

`jscpd` was run twice: once including tests (55 clones, 2.00% duplicated lines) and once excluding tests/assets with a 10-line/70-token threshold (44 clones, 665 lines, 1.52%). Duplication is not systemic, but the following clusters are worth fixing.

### D1 — Loopback media serving is implemented four times (High-value duplication)

**Where**

- `src-tauri/src/infra/local_http/mod.rs:345` `serve_file`
- `src-tauri/src/infra/local_http/mod.rs:404` `serve_mega`
- `src-tauri/src/infra/local_http/mod.rs:479` `serve_proton`
- `src-tauri/src/infra/local_http/mod.rs:601` `serve_remote`

Each function repeats the ETag/`If-None-Match` check, range parse, 200/206 status selection, `Content-Range` calculation, header write, and body copy. The mode-specific part is only how bytes are read.

**Why it matters**

This is the most security-sensitive duplication in the repo. A fix to range handling, header sanitization or HEAD behaviour must be made in four places. The clone detector already flags multiple 13-22 line overlaps between these functions.

**Suggested fix**

Introduce one `serve_stream` helper with a `MediaBody` enum (`File`, `Mega`, `Proton`, `Remote`) and a `write_body` callback. Keep the per-provider source opening separate; centralize the HTTP semantics. Add table-driven tests for 200/206/416/304/HEAD/empty-file across all four sources.

The copies have already diverged: `respond_range_not_satisfiable` (`local_http/mod.rs:844-848`) omits `Access-Control-Allow-Origin`, while every successful media response includes it. A cross-origin webview that receives a `416` on a range request therefore handles it differently from every other media response.

### D2 — Provider URL normalization is copied three times (High-value duplication)

**Where**

- `src-tauri/src/infra/providers/direct.rs:93-111`
- `src-tauri/src/infra/providers/mega/links.rs:69-92`
- `src-tauri/src/infra/providers/proton/mod.rs:584-604`

All three trim punctuation, upgrade `http://` to `https://`, parse the URL, reject credentials, require a host, and then diverge slightly (Nextcloud additionally requires a path). This is a security boundary; small drift can create an SSRF or validation inconsistency.

**Suggested fix**

Move the common part to `shared/security` (for example `normalize_https_url(raw, require_path)`) and let providers add only their host/token checks. Add one test table shared by all three callers.

### D3 — Provider host classification exists in three places (High-value duplication)

**Where**

- Rust: `src-tauri/src/infra/providers/mod.rs:86-106` `provider_for_host`
- TypeScript: `src/features/media/model/providers.ts:28-65` `providerForUrl`
- TypeScript: `src/shared/lib/providerUrls.ts:5-21` `isKnownProviderHost`

The lists already differ in structure (one returns a provider enum, one returns an exclusion boolean). Adding a provider requires three edits. `isNextcloudShareUrl` relies on `isKnownProviderHost`, so a missed edit can misclassify a new provider as Nextcloud.

**Suggested fix**

Keep one TypeScript host table and derive both `providerForUrl` and `isKnownProviderHost` from it. The Rust copy is unavoidable across the language boundary, but add a contract test with the same fixture list on both sides.

### D4 — Download request construction and worker startup are duplicated (Medium)

**Where**

- `src-tauri/src/infra/downloads/mod.rs:508-523` (creator batch folder) and `:604-619` (single post).
- `src-tauri/src/infra/downloads/mod.rs:131-143` (start) and `:191-203` (retry) repeat the same token insert + background spawn.
- `src-tauri/src/infra/downloads/worker.rs:287-310` and `:333-356` are near-identical MEGA/Proton progress loops.

**Suggested fix**

- Add `DownloadRequest::from_attachment(attachment, kind, post, folder)`.
- Add `spawn_download(state, app, record)` that inserts the cancellation token, emits the change and spawns the worker.
- Add one generic `download_provider_to_path` helper (or a progress adapter) for MEGA/Proton.

### D5 — UI service/media filters are duplicated and already drifted (Medium)

**Where**

- Service select: the three screens listed in B8.
- Media options:
  - `src/features/downloads/ui/CreatorDownloadDialog.tsx:52-62` uses `document: "Documents"`.
  - `src/features/search/ui/Search.tsx:56-66` uses `document: "Files"`.
- `src/shared/lib/constants.ts:53-59` already has `MEDIA_LABELS`.

**Why it matters**

The labels have already diverged, and the icon/option list will drift again. The service filter is missing three known services.

**Suggested fix**

Create `ServiceFilter` and `MediaKindFilter` using `SERVICE_LABELS` and `MEDIA_LABELS`; keep the icon mapping in one shared module.

### D6 — `PostDetail` repeats attachment guards and comic-loading loops (Medium)

**Where**

- `src/features/posts/ui/PostDetail.tsx:266-291` (`playPost` guard)
- `:294-310` (`playAttachment` guard)
- `:313-327` (`queueAttachment` guard)
- `:330-355` (`addToPlaylist` guard)
- `:358-395` (`downloadAttachment` guard, with extra `previewOnly`/`localPath` checks)
- `:415-...` (`openFile` guard)
- Comic next loop: `:548-640`; comic previous loop: `:658-752` (the same fetch-resolve-filter-append sequence in both directions).
- `src/features/posts/ui/PostCard.tsx:131-206` reimplements the fetch/resolve/enqueue pipeline for the card play button.

**Why it matters**

The same “unavailable → resolving → locked → action” block appears in six handlers. The copies have already drifted: `PostCard` navigates to the post for a password instead of calling `unlockAttachment`; `downloadAttachment` also checks `previewOnly`/`localPath` while `queueAttachment` and `addToPlaylist` do not. A change to unlock or queue behaviour must be made in six places.

**Suggested fix**

- Extract `guardAttachment(attachment)` returning a small action state, and a `usePostAttachmentActions` hook for play/queue/download/playlist.
- Extract `loadComicBatch(direction)` that takes `"next" | "previous"` and shares the fetch/resolve/filter logic.
- Reuse the same resolver in `PostCard` instead of duplicating its pipeline.

### D7 — Smaller but real clones

| Duplication | Locations | Suggested fix |
| --- | --- | --- |
| `reserve_unique_path` retry loops | `src-tauri/src/infra/downloads/paths.rs:29-49` and `:54-74` | One loop with a suffix strategy; the first 10,000 numeric names and the final 10 UUID names are the same reservation code. |
| HTTP fetch with timeout/cancel | `src-tauri/src/infra/media_cache.rs:203-223` and `src-tauri/src/infra/transcode.rs:498-518` | `fetch_range_response(state, url, headers, token)` helper. |
| Creator profile fields | `src-tauri/src/shared/models/creator.rs:6-18` and `:35-47` | Share a `CreatorIdentity` struct (or flatten) instead of repeating seven fields; check serde flatten behaviour before changing the wire shape. |
| Favorite button markup and mutation | `src/features/creators/ui/CreatorCard.tsx:30-50,113-126,158-184` and `src/features/creators/ui/CreatorProfile.tsx:275-295` | `useFavoriteCreator` hook plus `FavoriteCreatorButton`; this also fixes the invalidation drift in B18. |
| Playlist card shell | `src/features/playlists/ui/Home.tsx:51-63` and `:127-139` | `PlaylistCard` shell with small/large layout. |
| Attachment file row | `src/features/posts/ui/PostAttachments.tsx:185-209` and `:286-310` | `AttachmentRow` component; the two copies already differ in icon/fallback details. |
| `AppState` test fixture | `src-tauri/src/commands.rs:810-825`, `features/settings/service.rs:150-165`, `features/posts/service.rs:1037-1047`, `infra/downloads/mod.rs:739-758`, `:818-833`, `:917-936` | One `test_support::test_state(download_dir)` constructor. This is test-only but large and easy to break when `AppState` gains a field. |
| Download `SELECT` column list | `src-tauri/src/infra/sqlite/downloads.rs:81-89`, `:105-116`, `:136-148`, `:171-179`, `:192-200` (and `sqlite/mod.rs:107-117`) | Define one `DOWNLOAD_COLUMNS` constant or query builder; six copies of the same 16-column list is an index-mismatch waiting to happen. |
| Session caches with no eviction | `src/features/posts/ui/AttachmentMeta.tsx:7-11`, `src/features/media/model/imagePrefetch.ts:1-3`, `src/features/posts/model/postNavigation.ts:9`, `src/shared/api.ts:39` | Bounded LRU caches (or clear on route/app lifecycle). `clearImagePrefetchCache`/`clearPostFeeds` are currently only called from tests. |
| Nested duplicate wrapper | `src/features/posts/ui/PostDiscussion.tsx:40-41` opens `<section className="mt-8">` twice | Remove one wrapper. |
| Media-kind icon maps | `src/features/posts/ui/PostCard.tsx:30-36` and `src/features/posts/ui/PostAttachments.tsx:20-26` | Shared `MediaKindIcon`; audio already uses `Music2` in one and `Headphones` in the other. |
| Schedule timing/media editor | `src/features/downloads/ui/CreatorDownloadDialog.tsx:698-747,823-880` and `src/features/downloads/ui/DownloadSchedules.tsx:299-362` | Extract `ScheduleTimingFields` + `MediaKindPicker`; the copies already differ in chip style/labels. |
| Local `Field` primitive | `src/features/downloads/ui/DownloadSchedules.tsx:420-444` vs `src/shared/ui.tsx:211-229` | Import the shared `Field`; the local copy has different typography/spacing. |
| Keyword parser | `src/features/settings/ui/Settings.tsx:59-72` vs `src/shared/lib/creatorFilters.ts:371-384` | Use `parseFilterKeywords`; the copies are currently equivalent but easy to drift. |
| Creator tab/sort session hooks | `src/features/creators/model/useCreatorTab.ts:3-36`, `useCreatorSort.ts:4-34` | One `useSessionValue(prefix, allowed, fallback)` helper. |
| HTML attribute regex helpers | `src-tauri/src/features/posts/popular.rs:12-18`, `src-tauri/src/features/creators/similar.rs:11-13` | One cached attribute extractor. |
| Media-kind string mapping | `src-tauri/src/features/posts/service.rs:39-48`, `src-tauri/src/features/search/service.rs:36-47` | `impl FromStr for MediaKind` or one `MediaKind::from_str_value`. |
| `queryKeys.posts()` / `postsAll()` | `src/shared/query/keys.ts:16-17` | Both return `["posts"]`; keep one name or document the alias. |

---

## 6. What is already good

These are worth preserving while fixing the above:

- **Error handling is deliberate.** `AppError` carries stable codes, retryability and provider metadata; the frontend has one `reportError` path.
- **Security tests are real.** URL validation, private-IP rejection, path traversal, sanitization and MEGA password algorithms have meaningful tests, not mock-only assertions.
- **Streaming and downloads have hard-won guards.** Range handling, cancellation during metadata resolution, partial-file cleanup, stale-container relocation and atomic settings writes are covered by tests and comments.
- **Query keys and DTOs are centralized.** `src/shared/query/keys.ts` and `src/shared/types.ts` are the single source of truth in the frontend; the Rust DTOs align with the TS interfaces for all checked structs.
- **No dead TODO markers.** The source has no `TODO`/`FIXME`/`HACK` comments; the only `TODO` is in generated Android Gradle properties.

---

## 7. Recommended order of work

### P0 — data-loss and wrong-file risks

- **A17** never boot with defaults and then save them over the real settings.
- **A2** stop persisting filename-only relocations that can point a failed record at another download.
- **A1** separate the creator-picker cache key from the Creators infinite query.

### P1 — correctness and mobile resilience

1. **B10** reject truncated `206` downloads (parse `Content-Range`).
2. **B11** make the download gate cancellation-aware and remove map entries by token identity.
3. **B12** write transcode output to a temp path and rename on success.
4. **B13** protect active cache/transcode files from prune/clear.
5. **B1** local-media URL generation/cache invalidation (add a rebind event + `fresh` retry).
6. **B3** playlist thumbnail enrichment (background, capped, `blocking` DB writes).
7. **B2, B4, B5** move the remaining synchronous SQLite calls behind `blocking`.
8. **B14** refresh `media_url` on playlist upsert.

### P2 — behaviour consistency

9. **B6** use the shared provider-resolution gate everywhere.
10. **B7** align per-creator media filtering with the global rule.
11. **B8** derive the service filter from `SERVICE_LABELS`.
12. **B9** only cache a thumbnail failure when it is a real “no thumbnail” result.
13. **B15** validate provider metadata before writing it into loopback headers.
14. **B16** bound and cancel API body reads.
15. **B17** keep loaded content visible on a background refetch error.
16. **B18** invalidate Search/Similar and post-detail caches after favorite/download mutations.
17. **B19** make “Clear filters” actually clear global and auto-ASMR defaults.
18. **B20** fix the attachment play target, cached thumbnail and keyboard-disabled state.
19. **B21** write the account session file with owner-only permissions from creation.
20. **B22** match completed downloads by a stable attachment path, not the signed URL.
21. **B23** update the contract inventory.

### P3 — duplication with the best safety/effort ratio

22. **D1** `local_http` stream serving (highest risk, high test value).
23. **D2/D3** provider URL normalization and host classification.
24. **D4/D5** download request builder and shared UI filters.
25. **D6/D7** UI and test-fixture extraction.

### Tests to add with the fixes

- Short `206` download response: record must not become `completed`.
- Queued download cancel + retry: retry token remains in the map.
- Killed transcode: partial output is not returned as a finished file.
- Local media URL after `kill_listener()` + `restart_listener()`.
- Playlist with >8 thumbnail-less items: command returns promptly and enrichment is bounded.
- Playlist upsert with a fresh signed `media_url`.
- Search result parity after switching to `creator_lookup_blocking`.
- Per-creator “Files and pictures” parity with the global filter on a thumbnail-only post.
- Pending cloud-audio post survives `audioOnly` until metadata resolves.
- Service filter options include every key in `SERVICE_LABELS`.
- Provider normalization table shared by direct/MEGA/Proton.
- Loopback range/HEAD/ETag table across file/MEGA/Proton/remote sources.
- Header values with CR/LF are rejected or sanitized.
- `account.json` is created with `0600` on Unix, including when the write fails.
- Opening Creators and the creator picker in either order renders both lists (A1).
- A failed record with a missing file is not repointed at another creator’s same-named file (A2).
- A failed `getSettings` at startup does not allow a later save to overwrite persisted settings (A17).
- Expanded-player Retry is clickable while the controls overlay is present (A19).
- Downloading an already downloaded playlist does not create duplicate files (A20).

---

## 8. Coverage and scope notes

**Covered**

- Rust feature services: posts, creators, search, library, downloads, settings, media, account, updates.
- Rust infra: local HTTP/range server, downloads/worker, SQLite, media cache, transcode, Pawchive API, provider classifiers, MEGA, Proton, Google Drive, Dropbox, GoFile and Nextcloud.
- Frontend: posts, creators, search, media/image viewer, player, downloads, settings, playlists, account, updates, app shell, navigation, shared API/types/router/query keys and the contracts document.
- Cross-checks: command registration vs `api.ts` vs `CONTRACTS.md`, Rust DTO fields vs `src/shared/types.ts`, query-key literals vs invalidation sites, localStorage keys vs the contract, and duplication with `jscpd`.

**Not run**

- No Android, iOS, macOS bundle, Windows or Linux packaging build. Mobile-resume behaviour (B1) and platform-specific file behaviour are inferred from code and tests, not from a device run.
- No live provider or archive account was used. Provider findings are based on code paths and existing `wiremock` tests.

**Notes**

- The audit was read-only. No source file, test, migration or configuration was changed.
- The pre-existing untracked `.ds-ledger.tsv` was left untouched.
- The `npm run build` chunk-size warning is recorded for completeness; it is not counted as a bug.
- Duplication percentages come from `jscpd` with the exact thresholds stated in section 5. They are a signal, not a target: do not refactor test fixtures or UI markup just to lower the number.
