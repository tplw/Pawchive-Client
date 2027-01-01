# Performance Notes

Use the same hardware, network and dataset to compare releases.

## Built-in instrumentation

In development builds (`npm run tauri dev`) the frontend records lightweight
timings and prints them to the webview console:

- `[pawchive:perf] navigation <route> <ms>` — time between route changes.
- `[pawchive:perf] search results <ms>` — elapsed time from a debounced query or
  filter change until the post query is idle. Cached results can be immediate.

Open the webview inspector (right-click → Inspect, or the platform developer
tools) and filter the console for `pawchive:perf`. The instrumentation is
compiled out of release behavior and never sends data anywhere.

The Rust backend logs startup and network activity when run with:

```bash
PAWCHIVE_LOG=debug npm run tauri dev
```

Useful log lines include the application data directory, creator index count
and HTTP connection reuse. Do not leave verbose logging enabled in release.

## Queue and library checks

Run `cargo test --lib queue_poll_count_scales_linearly -- --nocapture` in
`src-tauri` to count task polls with one available transfer slot. Each queued
download waits for its own notification. The planner keeps at most four
provider classification jobs in flight. Download completions within 120 ms
share a refresh. An offline library scan still runs every 15 seconds while
the view is open. Requests during a scan share one follow-up walk.

Inactive feed queries expire after two minutes. Navigation keeps at most
100 creator histories and budgets 100,000 IDs across them, always preserving
the current creator's full order. After two minutes outside post browsing,
Pawchive releases the stored feed summaries and ID lists.

## Metrics to record

Record the following on each platform before a release.

| Metric | Method | Target / notes |
| ------ | ------ | -------------- |
| Startup | Time from process launch to the first `frontend requested configuration` debug log | Should remain under ~2 s on an SSD; the creator index sync runs in the background and must not block the UI. |
| Navigation | Record input to the next painted frame in the Performance panel. | Aim for under 100 ms excluding network. Navigation logs include time spent on the previous screen. |
| Search | `[pawchive:perf] search results` marks | Debounce is 350 ms; measure the network + IPC portion after the debounce. |
| Scrolling | DevTools Performance panel while scrolling Discover/Creators | Only visible rows and a buffer stay mounted. Compare frame times and heap growth with identical page counts. |
| Thumbnail rendering | DevTools Network + Performance | Check lazy loading and inspect cache headers on repeat visits. Caching depends on the host and source. |
| Memory | DevTools Memory → heap snapshot after browsing 20+ posts and playing media | Memory should plateau rather than grow with every page. The proxy uses bounded read-ahead and rewind windows. |
| Media playback | Play an MP4 and an MP3, seek repeatedly, toggle fullscreen and expand | No long stalls; Range requests return `206`; unsupported containers show a clear error. |

## Grid benchmarks

Build with `npm run build`. Install Playwright and its Chromium and WebKit
browsers outside the project and set `NODE_PATH` to that installation's
`node_modules`. Run the commands separately on an idle machine.

```bash
node scripts/benchmark-creators.mjs
node scripts/benchmark-creators.mjs --webkit
node scripts/benchmark-creators.mjs --posts
node scripts/benchmark-creators.mjs --posts --webkit
```

Pass `small` or `large` for other card sizes. The script starts a production
preview on port 15443, supplies synthetic IPC responses and replaces remote
images. It loads 20 pages (1,200 creators or 1,000 posts), checks both ends
of the grid, scrolls from bottom to top over 100 animation frames and
checks scroll restoration after a round trip to Settings. The
card count is the maximum observed during that scroll. Chromium reports JS
heap after garbage collection. WebKit has no equivalent CDP measurement.

The following single runs on macOS used medium creator cards. The baseline
used the same 100-frame scroll with the original grid at 34344ba.

| Engine and viewport | Median frame before → after (ms) | p95 before → after (ms) | Final JS heap before → after (MiB) |
| --- | ---: | ---: | ---: |
| Chromium 1280 × 800 | 16.7 → 16.6 | 18.0 → 18.7 | 28.3 → 5.0 |
| Chromium 390 × 844 | 59.6 → 16.7 | 110.2 → 18.6 | 24.4 → 4.6 |
| WebKit 1280 × 800 | 211 → 17 | 449 → 29 | — |
| WebKit 390 × 844 | 24 → 17 | 26 → 18 | — |

The final creator runs peaked at 30 mounted cards on desktop and 10 on
mobile. Medium post grids peaked at 27 and 9 respectively. At five columns or more the grid now defers new images after a jump
of one row or half a viewport, whichever comes first. The small desktop
post grid improved from 21.9 to 16.7 ms at the median in separate
Chromium runs. The final p95 was 18.2 ms.

These are synthetic viewport tests. Fast jumps can defer new thumbnails
until scrolling settles. Frame timings exclude the final image load and do
not establish physical device frame rates, GPU memory or native startup.
Check slow scrolling, resizing, back navigation, text clipping and thumbnail
loading separately on device.

### Scrolling back to previously loaded posts

Run `node scripts/benchmark-creators.mjs --revisit` and repeat with
`--webkit`. This enables Cache viewed media, warms two sets of synthetic
post cards and alternates between them 12 times at 600 ms intervals.
The table shows the median time from a jump until the target image has
loaded and reached at least 99% opacity. The old 500 ms fade accounted
for most of this wait. Neither build made extra artwork requests.

| Engine and viewport | Before (ms) | After (ms) |
| --- | ---: | ---: |
| Chromium 1280 × 800 | 481 | 29 |
| Chromium 390 × 844 | 485 | 28 |
| WebKit 1280 × 800 | 512 | 70 |
| WebKit 390 × 844 | 489 | 42 |

Chromium main-thread task time across the 12 jumps fell from 329 to
265 ms on desktop and 274 to 161 ms at phone width. This includes the
benchmark's frame checks. These single runs on macOS measure browser
work and visible preview delay. They exclude native device CPU usage,
cold network requests and the time to open a full post.

The optional artwork cache reuses up to 64 compressed public previews
or 3 MiB, whichever comes first. Reuse preserves the original 24-hour
expiration. Clearing the media cache drops the in-memory previews too.
Each recent entry owns one object URL until eviction or clearing. A card
can reuse it at mount without waiting for intersection or a database read.
Oversized previews still release their individual URLs on unmount.

### Scrolling into the next page

After a production build, run `node scripts/benchmark-creators.mjs --boundary`
and repeat with `--webkit`. The fixture starts eight rows from the bottom
and scrolls a tenth of a row per frame for 120 frames. It delays the next
page by 550 ms and direct thumbnails by 360 ms. Override these with
`PAW_PAGE_MS` and `PAW_IMAGE_MS`. A stalled frame means the scroll offset
could not advance. A missing sample counts one visible thumbnail in one
frame.

The grid measures its origin and row size on layout changes. Scrolling uses
the saved geometry and updates React when another row is needed. The page
request now starts up to five rows earlier (three on dense grids), in
addition to the selected Load ahead distance. Direct post images start
when their row mounts. With Cache viewed media on, new thumbnail lookups
start within 1,200 pixels and visible requests have priority. Large jumps
still defer new requests.

In a local comparison with `101be89`, the default boundary run had the
following results. The last column is a separate `--revisit` run with
Cache viewed media on. Neither build requested additional artwork during
the 12 warm jumps.

| Engine and width | Stalled frames before → after | Missing samples before → after | Median warm preview time (ms) before → after |
| --- | ---: | ---: | ---: |
| Chromium 1280 | 11 → 0 | 134 → 0 | 33 → 17 |
| Chromium 390 | 12 → 0 | 40 → 0 | 30 → 14 |
| WebKit 1280 | 10 → 0 | 197 → 0 | 54 → 38 |
| WebKit 390 | 10 → 0 | 68 → 0 | 43 → 21 |

Chromium main-thread task time across the 12 jumps fell from 250 to
204 ms at desktop width and from 159 to 115 ms at phone width.

With caching off, three Chromium `--scroll` runs at each width gave
median main-thread task times of 196 → 184 ms on desktop and 200 → 153 ms
at phone width over 120 frames. The desktop run now requests page two
before the end of the test. All runs had zero missing thumbnail samples.
These synthetic measurements include the fixture's own checks and exclude
native CPU, GPU and live archive traffic.

## SQLite and media benchmarks

### Download history and startup

From `src-tauri`, run `cargo test --lib benchmark_download_history -- --ignored --nocapture`.
It builds a temporary library with 100,001 download records and the same
number of progress rows. It times the upgrade from schema 13, then reports
seven-run medians. These debug-build measurements on the test Mac cover
SQLite and Rust row mapping. They exclude file verification and rendering.

| Operation | Before (ms) | After (ms) |
| --- | ---: | ---: |
| Reopen database, load settings and prune progress | 8.26 | 0.85 |
| Newest, first page | 50.88 | 0.42 |
| Newest, offset 80,000 | 156.37 | 4.31 |
| Oldest, four active transfers | 110.87 | 0.14 |
| Newest, failed transfers | 56.28 | 0.49 |
| Name, first page | 307.73 | 0.42 |
| Largest, first page | 78.93 | 0.43 |

Migration 0014 cost 322 ms and 4 MiB once on this fixture. It aligns
the sort indexes with the row ID used to break ties. The common case
counts outstanding transfers separately and derives completed downloads
from the total. Blocking creators still requires checking visibility for
each row. The query-plan test checks for unnecessary temporary sorts and
the existing tests guard the completed-file lookups used by playback.

### Creator directory and playback

From `src-tauri`, run the manual benchmarks separately.

```bash
cargo test --lib benchmark_directory -- --ignored --nocapture
cargo test --lib benchmark_playback_and_download -- --ignored --nocapture
```

The directory test uses a temporary database with 100,000 synthetic
creators and 60-row pages. These debug-build samples include Rust row
mapping. The later-page median covers offsets 60 through 360.

| Directory operation | Before (ms) | After (ms) |
| --- | ---: | ---: |
| Recently updated, first page | 15.95 | 0.33 |
| Recently indexed, first page | 116.88 | 0.22 |
| Most popular, first page | 0.81 | 1.12 |
| Search for 123, first page | 82.46 | 32.33 |
| Same search, later pages | 110.90 | 0.21 |
| Unchanged refresh | 1,008 | 328 |

Migration 0009 builds two date indexes. They cost space and add work on
first import and when dates change. Initial import varied from 0.97 to
1.68 seconds in development runs. An unchanged sync skips updates. A
separate reader sees the previous committed directory during a WAL write.
The latest substring search stores ordered row IDs in a temporary table.
Changing filters, sort or creator rows invalidates those results. Migration
0016 maintains a creator revision in the same transaction as the change.
Progress and download writes leave the directory results intact.
Broad searches still scan and sort matches on the first page.

The media test checks the first 512 KiB and a 512 KiB seek at 5 MiB
through the loopback server, alone and alongside an 8 MiB transfer through
the shared download copy loop. It verifies the returned bytes and file
contents. Five local runs gave median startup/seek times of 1.7/1.2 ms
alone and 4.4/1.3 ms with a download. Median download time rose from
4.8 to 46.6 ms with playback priority. The synthetic origin has no WAN
delay. This measures local delivery, excluding provider resolution, video
decoding, the download queue and time to first displayed frame.

### Provider cache lookups

Run `cargo test --lib benchmark_provider_hits -- --ignored --nocapture` in
`src-tauri`. The test looks up 101 files in a 4,096-file temporary cache.
In one macOS debug run, the median dropped from 1.16 ms for directory
enumeration to 0.095 ms using the inventory already built during cleanup.
The p95 dropped from 2.19 ms to 0.16 ms. Each candidate still needs a file
check before registration. A busy, missing or stale inventory falls back
to directory lookup. The inventory is retained for up to 16,384 files.
These measurements exclude playback, network time and decoding.

## Long sessions and cached artwork

Cards share intersection observers by scroll container and margin. Cached
previews can load within 420 CSS pixels during a fast jump. When network
requests resume, visible cards take priority over queued offscreen cards.
Unmounting releases object URLs and cancels requests without subscribers.
Use Settings → Storage to adjust cache limits or clear cached media.
Cleanup keeps active and recently opened files.

Use the grid benchmark with `--long --posts` for 10,000 posts. Use
`--long` alone for 12,000 creators followed by 100 profile visits and
returns per viewport. The heap sample precedes the profile loop. A
Chromium run at 10,000 posts kept 27 cards mounted on desktop and nine
at phone width, with 7.6 and 7.2 MiB of JavaScript heap respectively.
Pagination still retains the loaded data for back navigation. Inactive
post details, attachments, comments, revisions and searches expire after
two minutes. At most 512 recent playback positions stay in memory.

With `--artwork`, the synthetic IPC fixture generates 1024-pixel images.
The benchmark checks that an avatar renders at 160 pixels and loads on
refresh without another IPC request. The opt-in cache uses up to 256
previews of at most 128 KiB each, expires entries on read after one day,
and evicts the oldest on overflow. Banners and post previews use a
720-pixel maximum edge. The webview loads images directly if caching is
off, the URL is ineligible or preview generation fails. Image resizing
can turn animated thumbnails into still previews. Original files are
unchanged.

## Updated search and startup measurements

Migration 0010 adds an external-content FTS5 trigram index for creator
names, public IDs and IDs. The original escaped LIKE check runs on the
candidate rows. Short, non-ASCII, very long or broad searches (over
4,096 matches) retain the scan path. The first launch after upgrading
builds the index for existing rows. A fresh sync builds once at the end
of the transaction. In the same debug benchmark the first search for
123 went from 32.33 to 1.01 ms and subsequent pages took 0.19 ms.
Initial import took 3.79 seconds and an unchanged refresh took 0.36
seconds. Allow extra disk space and time for the initial index.

The player loads on demand, moving about 41 kB of JS out of the entry
bundle. The production entry chunk fell from 495.7 to 456.7 kB before
compression. A restored queue still loads the player on startup.

## How to measure

### Frontend

1. Run `npm run tauri dev`.
2. Open the webview inspector.
3. In the console, watch the `[pawchive:perf]` logs.
4. For scrolling, start a Performance recording, scroll through several pages,
   then inspect long tasks and layout counts.
5. For memory, take a heap snapshot before and after loading several pages and
   starting playback.

### Backend

1. Run `PAWCHIVE_LOG=debug npm run tauri dev`.
2. Check the startup log for the data directory and version.
3. Watch for retries, 429 handling and request errors.
4. The API cache is bounded (512 entries, 64 MB by default) and uses short
   TTLs (45–300 seconds) depending on the endpoint.

### Cloud playback startup

The player streams the first bytes immediately. MEGA and HTTP range sources
start fetching later ranges after delivering 512 KiB at the beginning or
128 KiB at a nonzero offset. Proton Drive reads the
first encrypted block on its own, then groups the remaining requested blocks.
The server shares the first decrypted block between probes and playback
for the same pinned revision. It retains one block of up to 4 MiB for
15 seconds in memory. Failed reads can retry. The player skips plaintext
cache lookups for Proton and requests automatic buffering while playing.
Post details defer uncached video dimension checks during playback and
resume them on pause. Previously measured dimensions stay visible.

For a cold start, record time from Play to the first displayed frame, then
count stalls in the first minute. Repeat with an active download and after
seeking. Compare the same original file and bitrate on each device.

In a local simulation, five alternating runs of the HTTP proxy before and
after this change took a median 411 ms and 212 ms respectively to deliver
the first 512 KiB. The simulated origin served a 48 MiB file with a 50 ms
delay per request and shared one 32 KiB write every 8 ms across requests.
These timings exclude provider resolution, decryption and video decoding.

With the same network simulation and a generated 36 MiB 1080p H.264 MP4
with metadata at the front, the median time to run FFmpeg through one
decoded frame fell from 171 ms to 152 ms over five alternating runs per
version. This includes launching FFmpeg. The system webview and live cloud
providers can have different startup costs.

### Media fetching checks

- On a large post, inspect metadata requests while scrolling. Rows within
  240 CSS pixels of the viewport can probe metadata. Up to four rows run
  concurrently on desktop and two on mobile. Leaving the area cancels work.
  During playback, visible video rows still look up file sizes while
  background video decoders wait for playback to pause.
  Downloaded media uses local metadata. The image viewer reports percentages for
  transfers with known sizes, including cache fills and pending comic pages.
  Hosts that block cross-origin reads can still load via the image element.
  Prefetched pages and immediate cache hits skip transfer feedback.
  On iOS, uncached Pawchive PNGs load directly in the image element so
  WebKit can process incoming data early. This path has no byte percentage.
  The viewer keeps a fitted preview visible until the original decodes.
- With Cache viewed media enabled, play an eligible file smaller than the
  cache limit. Verify playback produces a complete cache entry and ending
  playback sends no extra GET. Seeking over a gap should leave no cache
  entry unless the missing bytes arrive during the same session.
- For a file larger than the cache limit, check that a strong ETag on
  valid 206 responses allows complete 2 MiB blocks to survive reopening.
  A different validator must force fresh bytes. Clearing the media cache
  also clears these blocks.
- Seek while a provider is slow. Disconnecting drops the old request and
  aborts outstanding prefetch tasks. HTTP and MEGA requests starting at a
  nonzero offset use at most 2 MiB per range. At 4 seconds of contiguous playback
  ahead, the controller caps parallel fetches at two. At 20 seconds it uses one.
  Paused playback still reports actual buffer levels. The controller
  estimates demand from file size, duration and playback speed, and uses
  measured throughput to adjust subsequent ranges.
- When a range stream fills the playback cache queue, the decoder continues
  without waiting for disk writes. At the end of a file within the cache
  limit, the writer can complete a contiguous prefix from the same stream's
  rewind buffer in 256 KiB steps. A missing page prevents publication.
  No extra network requests are made.
- For servers ignoring Range, the loopback server keeps one sequential
  response for up to two minutes between reads. The shared rewind window
  holds up to 32 MiB on desktop or 8 MiB on mobile. With viewed-media
  caching enabled, sequential files can also replay the flushed prefix
  up to the cache limit. Seeks outside both windows may still need a new
  response. A saturated disk writer drops recording for the session.
  Partial data is never published as a complete cache entry.

### Media Range support

The file host supports byte ranges. Verify a media URL with:

```bash
curl -s -D - -o /dev/null -H "Range: bytes=0-1023" \
  "https://file.pawchive.pw/data/<path>"
```

A `206 Partial Content` response with `Content-Range` confirms seeking support.
The player relies on the system webview's media engine for the actual request.

## Release checklist

- [ ] Startup does not wait for the creator index.
- [ ] Scrolling Discover/Creators keeps the DOM bounded.
- [ ] Search debounce works and stale requests are cancelled.
- [ ] Thumbnails are lazy and cached across navigation.
- [ ] Loading 20+ posts does not grow memory without bound.
- [ ] Audio keeps playing while navigating between pages.
- [ ] Video expands/fullscreen without restarting playback.
- [ ] Resume position is restored after reopening a media file.
- [ ] Unsupported codecs show a useful error, not a silent failure.
- [ ] `cargo clippy --workspace --all-targets -- -D warnings` and the frontend
      quality suite pass.

## Caching and reuse

- Discover reuses its filtered order while the query pages, block list
  and service stay unchanged. Visiting another post no longer rebuilds
  that order. Fully resolved galleries skip the enrichment query signature.
- Saved image thumbnails request a local URL within 240 pixels of the
  viewport. If the local file cannot load, the thumbnail can fall back
  to preview artwork. Downloads still opens the saved original.

- Post detail keeps the fast pass: `get_post` returns immediately, then
  `resolve_post_attachments` enriches attachment metadata. Resolved attachments
  seed the ten-minute `PostMediaCache`; `get_post_summary` with
  `resolveDriveInfo` and `resolve_post_attachments` with the post key both use
  the same cache. Playing from a card therefore does not resolve the same post
  again when detail opens.
- Queueing a download keeps the provider metadata it just resolved. The worker
  reuses it when it is under 60 seconds old; a queued item that waits longer, or
  a retry, resolves again so an expiring provider token is not reused.
- Downloads, media cache and transcode share `src-tauri/src/infra/transfer.rs`:
  one copy loop owns cancellation, the 60-second idle read timeout, write
  errors, the byte cap and progress throttling. Callers only own file naming,
  temporary-file cleanup and short-body policy.

## Known trade-offs

- Grids keep three extra rows on either side (two for five or more columns) and use padding for skipped
  rows. Post heights follow column width and card size. Long titles and
  excerpts use line clamps. New network requests wait 48 ms after the last large jump.
- The creator directory uses a SQLite index. Startup refreshes an empty or
  undated index, or one at least 24 hours old. Users can also refresh it
  manually. Post search still queries the archive.
- The in-memory API cache can expire or evict entries during a session.
  A restart clears it. The SQLite index and disk media cache persist.
- The disk media cache defaults to 512 MB. Active views, live file reads
  and newly issued links can temporarily keep it over budget. After an
  overrun, releasing a view triggers a delayed check of the current limit.

## Library and gallery checks

- Delay artwork responses and start a playlist. Local path validation still
  runs before playback. Cover backfill groups up to eight posts per list,
  runs two lookups at a time across lists and batches durable URLs in SQLite.
- Open a 300-image provider folder and scroll to the end. Known images skip
  per-file probes during enrichment. Preview failures fall back to a loopback
  URL and a failed loopback image gets one refresh. Leave the post during
  enrichment and verify that a concurrent player request can finish.
- Keep Downloads visible for a minute. Progress events update rows and a
  15-second timer checks active rows only. Check full history after a missed
  completion, a folder change and returning to the app. Migration 0008 adds
  partial indexes for active transfers and completed downloads by post.
- With a long player queue, position changes should cause zero queue encodings.
  Move to the next track and verify that saved history starts at that track.

## Checking long feeds and comic reading

With Node 22.12 or later, run
`node --expose-gc --experimental-strip-types scripts/benchmark-posts.mjs`.
The fixture opens a feed of 100,001 posts, runs 500 navigation lookups
and changes creators. Across three local runs, median lookup time fell
from 764 ms to 3.2 ms. The old code copied 50 million post references.
The bounded eight-post batches copy 8,000. Heap retained after switching
feeds fell from 26.7 to 3.1 MiB. These are model measurements and exclude
network and layout. The script checks the batch sizes, a 350 ms time
budget and a 12 MiB history budget when explicit GC is available.

For a real-browser test, make Playwright with WebKit and Chromium available
to Node as an optional developer tool and run
`node scripts/test-comic-viewer.mjs` with OpenSSL on the path. The fixture
runs on loopback with a temporary in-memory certificate. It checks a slow
transfer, rapid page changes and an original used as its own thumbnail.
Each engine should request seven distinct images exactly once in both
cacheable and no-store cases.

The configured comic preload count is a ceiling. Two preloads can run
at once. Slow reading or a slow network limits the window to one page.
Hidden viewers and data saving disable speculative requests. Known images
above 12 megapixels or 12 MiB on mobile and 24 megapixels or 24 MiB on
desktop wait until opened and use the thumbnail as the blurred backdrop
when possible. The reader releases distant whole posts after 128 pages
in either direction. A single large post stays intact.

## Play, seek and scrolling comparison

The baseline was `0097221`. Use the same benchmark scripts on both trees.
Playwright and FFmpeg are optional local test tools. These measurements
describe the fixtures on one Mac. Network latency and decoder choice matter.

- `node scripts/benchmark-play.mjs` mounts AttachmentMeta and Player in
  Chromium with a generated WebM and a 100 ms simulated provider lookup.
  The button starts the timer after the preview resolves. The first video
  frame callback supplies the expected display time. Two nine-run batches
  gave medians of 111 and 109 ms before, 53 and 57 ms after. Repeat
  resolutions fell from one to zero per click. This covers a warm preview
  with media caching off. Cold starts still require resolution.
- The player accepts a matching preview once within 25 seconds, retaining
  at most 12 candidates. Recording requires a compatible registration.
  Native progress reads overlap resolution and include both legacy keys
  in the same IPC call. Explicit seeks still take precedence.
- In `benchmark_cloud` below, the first 4 MiB midpoint reads of 5, 10,
  25 and 50 GiB files took 244, 239, 238 and 240 ms before and 221,
  217, 223 and 224 ms after. First bytes took 62–64 ms in both runs.
  These are single synthetic transfers per size. They measure delivery
  through the proxy, excluding decoder and provider lookup time.
- Reads of at least 1 MiB lower the parallelism of older readers on the
  same stream. A throughput sample below half the estimate immediately
  reduces the estimate. For ten seconds after a buffer report, active
  playback makes background transfers yield per 512 KiB for 240 ms below
  four seconds ahead, 20 ms at 20 seconds or more, and 40 ms otherwise.
- Build with `npm run build`, then run
  `node scripts/benchmark-creators.mjs --scroll`. Over 120 Chromium frames
  at one tenth of a row per frame, both builds had zero missing visible
  thumbnails at 360 ms response delay. With `PAW_IMAGE_MS=750`, missing
  thumbnail samples fell from 429 to 57 of 828 at 1280 px and from 141
  to 16 of 271 at 390 px. Each visible image counts once per frame.
  The single-column CardGrid test measured ten renderItem calls before
  and three after on the first fast one-row movement.
- `PAW_TURNS=100 node scripts/test-comic-viewer.mjs` checks mobile-sized
  WebKit and Chromium contexts with cacheable and no-store responses.
  Each fetched 103 originals once, including two pages ahead. Browser
  lookahead targets 12 million pixels on mobile and 24 million on desktop.
  Unknown dimensions are estimated and checked again on load. The recent
  original Blob budget is 32 MiB on both mobile and desktop. Neither
  limit measures the browser's total resident memory.

## Reproducing the cloud playback checks

From `src-tauri`, run `cargo test --lib benchmark_cloud -- --ignored --nocapture`.
The loopback origin generates ranges of logical 1, 5, 10, 25 and 50 GiB files
without allocating the whole file. It delays headers and body chunks,
cuts one connection short and injects 403, 404, 429 and 503 responses.
The test checks the first read, tail probes, overlapping seeks and recovery.
Compare bytes requested upstream with bytes delivered to the player.
The sparse benchmark measures transfer timing. The separate decoder test
below measures first frame and seek latency.

The standard Rust tests also interrupt a seek inside a 50 GiB file three
times and verify every byte. A fourth interruption, an unchanged cursor
or a changed validator ends the read. For oversized files the writer
queues block positions and reads the bytes from the registration's rewind
buffer. A gap or eviction abandons that block without delaying the decoder.

Use `cargo test --lib benchmark_cloud_cache -- --ignored --nocapture`
for a cold and warm 32 MiB read of a simulated 25 GiB file. The origin
can send some bytes before the proxy checks the fresh response headers.
The benchmark reports both the bytes sent by the origin and the bytes
consumed by the proxy. The warm pass must deliver all 32 MiB from disk.

`cargo test --lib benchmark_cache_churn -- --ignored --nocapture` times
32 cache publications and evictions with 1,000 thumbnails and 32 old
blocks. It uses sparse files to measure bookkeeping separately from
transfer time. The server keeps a per-directory inventory for up to
30 seconds and 16,384 entries. Explicit maintenance and usage checks
read the directory afresh on a blocking worker. Run the 30-second
reservation check with `cargo test --lib unmounted_prefetch -- --ignored`.

For a macOS decoder comparison, run the following from the repository root.
FFmpeg generates a silent test pattern with the index at the end. It is
only needed to create the fixture. Each engine gets a new loopback token.

```sh
work=$(mktemp -d)
export PAW_PROBE="$work/check" PAW_CLIP="$work/movie.mp4"
ffmpeg -loglevel error -f lavfi -i testsrc2=size=1920x1080:rate=30 -t 12 \
  -c:v libx264 -preset ultrafast -g 30 -b:v 20M -pix_fmt yuv420p "$PAW_CLIP"
xcrun clang -fobjc-arc scripts/test-cloud-player.m -framework AppKit \
  -framework AVKit -framework WebKit -framework AVFoundation -framework CoreMedia \
  -framework QuartzCore -o "$PAW_PROBE"
(cd src-tauri && cargo test --lib compare_cloud_players -- --ignored --nocapture)
```

For a live macOS check, use the same compiled `PAW_PROBE` and export
`PAW_VIDEO` with an authorized public file link. Run
`cargo test --lib play_public_provider_video -- --ignored --nocapture`
from `src-tauri`. The default check seeks to six seconds while paused.
For a short clip under 40 seconds, set `PAW_SHORT_CLIP=1` to play to the
end instead. Use individual public video links without account credentials.
For Proton folders the probe selects the first video after expansion.
Supply links through the process environment only. Keep them out of
source, logs and reports. The test reports resolution separately from
the first displayable AVPlayer layer sample and playback clock movement.
The covered window samples at 100 ms intervals. A successful paused seek
checks the position on close and confirms release of the player. This is
a short functional check. It does not establish long-session reliability.

The native probe first checks that closing a video after a paused seek
reports the displayed position and releases the session. It then runs
each decoder against the same fixture, sampling progress every 100 ms.
Each run pauses for four seconds, reports buffer growth, resumes, seeks to six
seconds and checks for completion. Compare multiple runs before using
these numbers to evaluate a playback default.

To compare container support, export `PAW_FORMATS` pointing at a directory
of silent 12-second clips. Use `h264.mp4`, `hevc.mp4` (hvc1), `av1.mp4`,
`h264.mkv` and `vp9.webm`. Reuse the probe above and run
`cargo test --lib report_apple_decoder_support -- --ignored --nocapture`
from `src-tauri`. The H.264 control must play on both engines. Other
results depend on OS and hardware. On the test Mac both players completed
H.264 and HEVC. Only WebView completed VP9 WebM. Neither completed AV1 or
Matroska. An appropriate MIME type cannot add a missing system decoder.

Run `npm test -- src/features/player` to check bridge traffic and rendering.
Twenty consecutive timeline updates previously rendered the video stage
20 times and notified store listeners 60 times. The regression tests
require no stage renders and one notification per update. Hidden playback
uses four periodic bridge calls over four seconds, down from sixteen.

For an unattended run, set `PAW_COVER=1` to cover the muted test window.
On macOS the same probe supports a full public Pawchive HLS post selected
with `PAW_POST=service/creatorId/postId`. Run
`cargo test --lib soak_pawchive_hls -- --ignored --nocapture` from
`src-tauri` with `PAW_POST` and `PAW_PROBE` exported. This streams the
entire video over the network. The decoder receives only a temporary
loopback URL. The test reports media time, buffer end, transfer bytes,
sampling gaps, playback stalls and session release.

For an offline stability run, set `PAW_CLIP` to a silent generated MP4 of
the desired duration and export `PAW_PROBE` as above. Run
`cargo test --lib soak_generated_video -- --ignored --nocapture` from
`src-tauri`. The probe plays in real time through both the local file handler
and the remote range reader. On macOS, sample both printed process ids
with `ps -o pid,etime,rss,%cpu -p <pid>` and
`leaks --forkCorpse --quiet --noContent <pid>`. Check for continuous media
time as well as elapsed time, especially if the computer went to sleep.
Each gap over one second reports wall time, elapsed time, the interval and
media time advanced. Only intervals that lost over one second of media
time count as a stall.

An eight-hour run on the test Mac used a generated, muted 320×180 H.264
file at 12 fps. AVPlayer reached 28,800 seconds and the session released.
One 2.9-second sample gap occurred during a system sleep/wake transition
with the file fully buffered. Four `leaks` samples from each process
reported zero leaked bytes. Peak sampled resident memory was 59 MiB for
the decoder and 74 MiB for the server. These are probe measurements and
exclude the React interface. A separate live HLS run played for 6,288
seconds with no reported stalls and released its session.

### Download checks

`cargo test --lib download` exercises the checksum and history paths.
`npm test -- src/features/downloads` covers cancellation and repair.
First-time checks of older downloads are limited to displayed files and
run in batches of at most eight. Opening an unchanged, previously verified
file only needs a metadata check. This detects content edits that change
the file stamp. It cannot detect preexisting damage in legacy files or
changes that leave all monitored metadata unaltered. Files with identical
saved checksums can have different names, creators or download paths.

The drive-reconnect test runs a local HTTP server, detaches a temporary
destination after 1,600 KiB and returns the directory with a replacement
file. It asserts that another worker can acquire the free slot, the request
uses the exact missing suffix and the new file has the expected digest.
Run `cargo test --lib downloads::drive_tests` from `src-tauri`. The second
test verifies that an already completed stage needs no repeat GET.
`cargo test --lib downloads::storage` also simulates 50 GiB transfers across
shared and separate volumes without allocating the large files.

### Windows and Linux native playback checks

Run `scripts/test-desktop-player.c` in a desktop session with a 12-second
silent H.264 test pattern. The test opens the player twice, moves the video
into and out of the floating window, pauses, seeks to six seconds and
back to zero, resumes, seeks near the end and checks cleanup. Windows
also checks the actual decoder rate after changing speed while paused.
Linux checks the window pixels for the test pattern and a WebKit overlay,
counts redraws while paused and checks that each seek triggers a repaint.

```sh
ffmpeg -loglevel error -f lavfi -i testsrc2=size=640x360:rate=24 -t 12 \
  -c:v libx264 -preset veryfast -pix_fmt yuv420p -b:v 800k -g 24 \
  -movflags +faststart /tmp/pawchive-probe.mp4
cc -Isrc-tauri/native scripts/test-desktop-player.c -o /tmp/pawchive-probe \
  $(pkg-config --cflags --libs gtk+-3.0 webkit2gtk-4.1 gstreamer-1.0) -lm
/tmp/pawchive-probe file:///tmp/pawchive-probe.mp4
```

Linux can also run the probe under `xvfb-run -a`. Use the default WebKit
renderer for this direct GStreamer test.

To test the full app, install the test tools Xvfb, xauth, xdotool,
dbus-run-session and Python GI with the GTK 3 and AT-SPI bindings.
The script opens a private display and a temporary profile. It checks
the decoder, moving frames, the surrounding page, pause, expansion,
Escape and resume. Repeat with an MP4 muxed without `+faststart` to
cover an end-of-file index.

```sh
npm run build
(cd src-tauri && cargo build --locked --features custom-protocol)
app=src-tauri/target/debug/pawchive-client
python3 scripts/test-linux-player.py "$app" /tmp/pawchive-probe.mp4
WEBKIT_DISABLE_DMABUF_RENDERER=1 python3 scripts/test-linux-player.py "$app" /tmp/pawchive-probe.mp4
WEBKIT_DISABLE_COMPOSITING_MODE=1 python3 scripts/test-linux-player.py "$app" /tmp/pawchive-probe.mp4
```

For Windows, put the
test clip in a temporary directory and compile with a Windows C compiler.
For example, with Zig and the clip in `C:\Temp`, run these commands from
the repository root in PowerShell.

```powershell
zig cc -target x86_64-windows-gnu -Isrc-tauri/native scripts/test-desktop-player.c -lmfplay -lmfuuid -luuid -lole32 -luser32 -o C:\Temp\pawchive-probe.exe
C:\Temp\pawchive-probe.exe file:///C:/Temp/pawchive-probe.mp4
```

### HLS resource checks

Two optional tests run without public network access. Run
`cargo test --lib healthy_segment_transfer -- --ignored --nocapture`
to check a segment that takes 22 seconds to arrive. Run
`cargo test --lib inspect_playlist_heap -- --ignored --nocapture` to open
and close ten synthetic playlists. It pauses for ten seconds with the
last playlist open and again after releasing it for heap inspection.
