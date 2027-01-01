# Player Engine Evaluation

Pawchive defaults to Automatic for new profiles and preserves saved
engine choices. Native playback and WebView share the same controls.

## Choosing a playback engine

Choose **Settings → Player → Playback engine** to change engines.
Native (Experimental) uses AVPlayer on macOS and iOS, MediaPlayer on
Android, Media Foundation on Windows and GStreamer on Linux. The Linux
video surface uses the gdkpixbufsink plugin from GStreamer Good.
It redraws on decoded frames and geometry changes, including a single
new frame after a paused seek. Idle playback needs no redraw timer.

On Linux with `WEBKIT_DISABLE_DMABUF_RENDERER=1` or
`WEBKIT_DISABLE_COMPOSITING_MODE=1`, WebKit can hide native video behind
the page. Automatic sends video to WebView in these configurations.
Explicit Native reports a surface failure before starting video. Audio
can still use GStreamer. If WebView freezes with at least two seconds
buffered and the user still wants playback, Pawchive can restart the
Linux decoder once on the same source without seeking or reloading.

Automatic normally tries the platform decoder first. On Apple devices with
VP9 WebM support in WebKit, WebM videos start in WebView. When native
video produces no frames and the same source plays in WebView for at
least five seconds, Pawchive remembers that choice for the file in memory.
Two different successes for the same provider and format enable a
seven-day preference on this device. A subsequent WebView decode error
clears the preference and tries native playback at the current position.
Network stalls and seeks do not count as codec evidence. Explicit engine
selections take precedence.

Pawchive keeps its controls, queue and keyboard shortcuts in both modes.
If the first layout arrives before the native session starts, Pawchive
retries after 20, 60 and 180 ms, then returns to the usual 250 ms interval.
The first accepted layout ends the fast retries, even while buffering.
A native video layer sits behind a transparent part of the WebView. Resizing,
expanding and minimizing move that layer without restarting playback. Audio
keeps the existing artwork. Closing an expanded video or image releases
window fullscreen only when that viewer entered it.
On macOS, transparency relies on WebKit’s private `drawsBackground` key,
which may change in a future OS release.

Both engines check the stable resume key first, followed by older path
keys only when no record exists. A confirmed seek back to the start
replaces the previous position even inside the first three seconds.
An unfinished seek leaves the last confirmed position intact. When
several saves overlap, the latest position for that file waits for the
current write to finish.

The queue stores a reference for temporary Pawchive media. Opening the item
checks its local copy first, then requests a fresh link from the original
post if needed. The attachment must match the saved path and media type.
If the file is missing or the match is ambiguous, playback stops. Offline
items never request a replacement from the network.

Apple native video waits for the player surface and the first displayable frame.
Video seeks allow a keyframe within half a second of the target. If a seek
is still pending after four seconds with data available, AVPlayer gets one
retry that can replay up to 12 seconds from an earlier keyframe. This helps
4K streams with widely spaced keyframes. Audio seeks remain exact.

Buffering and unfinished seeks do not advance saved progress. If data
arrives without a first frame, Pawchive asks AVPlayer to decode while
paused. After three seconds of waiting, it can restart playback with two
seconds of playable data. If range information is missing, it waits eight
seconds before trying a nonempty buffer. The usual 20-second timeout
allows extra time for late decoding and a restart. If recovery fails,
Automatic falls back to WebView and Native offers Retry. Pausing suspends
the timeout unless a seek is pending.

AVPlayer starts with a 12-second forward buffer preference. During a refill,
Pawchive samples the growth of playable media over wall time and adjusts
the target for playback speed and delivery rate. The preference ranges
from 6 to 30 seconds on macOS and 6 to 16 seconds on iOS.

Pausing keeps the current media loaded. WebView keeps automatic preloading
enabled. AVPlayer temporarily requests the maximum forward buffer above
and restores the adaptive target on resume. Each engine can limit further
reads based on memory, network conditions or the remaining media duration.
The buffer indicator reflects reported data even while paused.
On iOS and Android, native playback publishes the title, creator, duration,
position and available archive cover art to system media controls. Bluetooth
headsets and cars can send standard play, pause, previous and next commands.
A disconnected headset pauses playback. A temporary interruption resumes
only when the system permits it and the track was playing.

With Autoplay next enabled, the Rust playback task can continue the queue
after the WebView suspends. It resolves one item at a time through the same
download checks and loopback server. While locked, subsequent video items
play as audio. Returning to the app restores the selected track and position
and reopens the foreground player. Android keeps a media playback foreground
service during playback. iOS uses a short background task between tracks.
Remote playback can retry twice at the last confirmed position after a
connection failure. Offline-only items always require the local file.

Play, pause and seek act directly on
the native player while the WebView is suspended. A paused mobile session
checks for remote changes once per second while the WebView is running.
A fully buffered, paused desktop session stops polling for position. Background
playback polls once per second after startup, except during a seek or
picture-in-picture. Controls and visibility changes still sync immediately.

With autoplay enabled, both players can prepare the next download or
remote stream in the last 20 seconds. WebView looks up the next file size with five seconds
of continuous playback ahead and only primes the next stream once the
current video has buffered to the end. Native can prime at five seconds of
headroom. Local downloads can be prepared without a buffer estimate.
Data saving skips speculative network requests. HLS keeps its own playlist
registration. Apple and Android can prepare one paused audio decoder and
reuse it for the matching loopback URL for up to 25 seconds. When the
WebView sleeps, the mobile playback task prepares the next audio track
in the last 15 seconds. A slow network or decoder startup can still cause a gap.

Android reports buffering in whole percentages. A single percentage point
can span over a minute on a long video. When seeking, the player discards
the old percentage and ignores late updates until the seek completes. With
no new buffer estimate, the indicator stays at the current frame.

Pawchive HLS video can contain many short segments. Native playback uses
a local playlist that maps each signed variant and MPEG-TS segment to a
session-local URL. The proxy accepts same-origin, unencrypted Pawchive
playlists and releases the URLs when the player closes. Other HLS formats
can still use WebView through Automatic.

The proxy shares recent small segments and static playlists in memory.
It streams larger segments directly to the player. Slow transfers may
continue as long as data arrives. A transient failure before delivery
gets one retry. Closing playback cancels outstanding segment requests.

With Cache viewed media enabled, a reopened cloud file can reuse complete
2 MiB blocks after the provider confirms the same file size and strong
ETag. A seek across several cached sections downloads only the gaps.
Changing the cache size applies to active writers. Current and paused
files remain protected until the player releases them.

## Seeking and mobile controls

Click or tap the timeline to seek. Keyboard seeking remains available.
Dragging the timeline or the video does not change playback or volume.
On mobile, double-tap a side to skip by the configured interval or lock
the controls to prevent accidental input. Swipe down on the media to
minimize the player. Close the queue or unlock the controls first.
The system reduced-motion accessibility preference disables the slide animation.

## Playback diagnostics

Turn on **Settings → Player → Playback statistics** to see the expanded
player's decoding engine, video dimensions, estimated bitrate and seconds
of buffered playback at the current speed. Native playback reports the codec
and estimated track rates when available. Otherwise Pawchive estimates
average bitrate from known file size and duration. A dash means there is
insufficient information. The engine label does not imply hardware decoding.
The display includes measured provider traffic on loopback streams and
dropped frames when the WebView supplies the counter. Network throughput
is sampled in bursts and can fall to zero when the player has enough data.
Only the contiguous range at the current playhead counts as buffered.

## Options considered

### Platform WebView

- **How**: a single `<video>` element lives in the app shell and is reused for
  both audio and video. The Rust backend validates the media URL; the webview
  streams it with its native HTTP stack and Range support.
- **Packaging** — The client uses the platform webview. Linux AppImages
  bundle a GStreamer media framework. The Debian and RPM packages recommend
  system plugins. No build bundles FFmpeg or libmpv.
- **Compatibility**: strong for MP4/H.264, WebM, MP3, AAC, FLAC, WAV and, on
  most platforms, OGG/Opus. MKV/AVI support depends on the platform and is not
  advertised as guaranteed.
- **Trade-offs**: codec support is not fully under our control. The app reports
  unsupported containers clearly instead of silently failing.

### libmpv

- **Pros**: very broad container/codec support, hardware decoding, subtitles.
- **Cons**: large native binaries per platform, complex cross-platform
  packaging, GPU/context integration with Tauri, and additional licensing and
  distribution obligations. It would be disproportionate for a lightweight
  browser client.
- **Decision**: not bundled.

### GStreamer

- **Pros**: mature, LGPL, good Linux integration; the AppImage can bundle a
  media framework.
- **Cons**: cross-platform packaging is heavy, Windows/macOS integration needs
  extra plugins and runtime paths, and the webview already covers the common
  formats.
- **Decision**: not bundled as a separate engine. Linux builds still rely on
  the system GStreamer stack (and the AppImage's bundled media framework).

## Desktop conversion fallback

When the user enables **Convert unsupported media**, the backend uses an
installed FFmpeg executable. It uses ffprobe for stream and duration
metadata when available.

- Compatible streams are **remuxed** into MP4 first. H.264 with AAC/MP3 is
  copied without re-encoding; HEVC is copied on Apple platforms and tagged
  `hvc1`. H.264 with Opus/Vorbis/FLAC keeps the video and converts only the
  audio to AAC.
- Audio-only AAC/MP3 is copied; other audio is converted to AAC.
- Unsupported video codecs are converted to H.264/AAC. macOS uses
  VideoToolbox, Windows prefers NVENC/QSV/AMF and falls back to libx264.
  Linux uses libx264.
- A failed remux falls back to a full transcode. A failed hardware encode
  falls back to libx264.
- Outputs are cached as MP4 under the media cache and served through the
  loopback server.

Mobile builds use the codecs available through the native player and
the system WebView. They do not ship FFmpeg.

## Open in VLC

On Android and iOS, **Settings → Player → Show VLC button** is on by default.
If the player cannot decode a file, **Open in VLC** replaces **Retry**.
Install VLC separately. Retry remains available for connection failures,
when the setting is off, or if the handoff fails. Progress stays in VLC.

For MKV files, iOS checks the system player's Matroska support before loading
the video. If neither MIME type is supported, it shows the format error
immediately after source resolution. Retry bypasses this check.

Cloud streams get one fresh provider lookup after a decode error. Protected
iOS streams keep Retry because VLC cannot use the background proxy.
Public Pawchive files open directly. Pawchive keeps signed links, provider
credentials and decryption keys private.

- Android can stream through Pawchive while it stays running. For downloads,
  Pawchive grants VLC temporary read access to the selected file.
- On iOS, download cloud files first because the system can suspend Pawchive
  when switching apps. Play the file from Downloads, tap **Open in VLC**,
  then select VLC in the share sheet.

## Provider links

MEGA, Proton Drive, Google Drive, Dropbox, GoFile and Nextcloud share links
are resolved in Rust. The webview receives a loopback URL for a resolved
stream. Playback still depends on provider access and codec support.
Nextcloud supports file and folder shares, `?path=`/`?dir=` subpaths, and
password-protected shares on both the modern
`/public.php/dav/files/<token>` and legacy `/public.php/webdav` endpoints.
Folder listings seed the provider cache, so opening a post and starting
playback do not make a second metadata request for every file in the folder.

## Source recovery

For a remote item, network failures while offline wait until the device
comes online. A network change can refresh a stalled stream. Healthy
playback keeps its buffer. Paused items wait for Play and switching items
discards the old recovery. A local file or an offline-only item never
uses this path. A changed provider file, missing file or quota error
still stops the relevant request.

The loopback range reader resumes a broken response at the first missing
byte. Its first retry is immediate. Two further attempts use a short
backoff and require forward progress and a matching validator.

If an HTTP 401, 403 or 410 persists while both playback and byte delivery
stall, the player requests a fresh source once and resumes at the last
confirmed position. It waits for sustained progress before allowing another
automatic recovery.

For signed Pawchive links, the player requests a fresh post when opening
a link due to expire within 30 seconds or recovering from a playback error.
It checks the creator, post, file path and media kind before switching.
The refreshed URL stays in the active player. Reloading can briefly buffer
while the decoder seeks to the previous position.

The player follows the ordered policy in
`src/features/player/model/sourceRecovery.ts` when the media element fails.

1. An HLS manifest retries its direct download.
2. If caching routed a direct file through loopback first, retry the validated
   HTTPS URL without returning to the failed proxy.
3. A downloaded loopback source mints a fresh local URL.
4. A provider-backed loopback source resolves again, bypassing the provider cache.
5. A direct HTTPS source tries the loopback proxy if it has not already run.
6. Codec failures trigger conversion when **Convert unsupported media** is enabled.
7. Otherwise the player reports the failure and offers Retry.

The player tries each fallback at most once per item and preserves the
playback position across the switch. While a provider refresh is pending,
duplicate errors from the failed URL are ignored. An explicit Retry skips
the viewed-media cache, requests fresh provider metadata for cloud streams
and starts playback once the replacement source is ready.

Apple players can request several overlapping ranges near the end of a
movie to read its index. The loopback server shares the last 256 KiB of
a remote stream for up to 15 seconds. It keeps one such window in memory
and falls back to the requested range if the larger read fails.

WebView playback that makes no progress for 20 seconds refreshes its
source once. A repeated stall stops with an actionable message. A known
missing file, quota or rate limit skips that automatic retry. Native
mode can renew a failed loopback stream once. Automatic retains the
WebView fallback. A server restart refreshes active loopback addresses
without changing pause state.

## Consequences

- Playback is streamed; the backend never downloads a whole media file into
  memory.
- Seeking in remote media depends on HTTP Range support. Check for
  `206 Partial Content` and the expected `Content-Range` when testing.
- The player exposes clear buffering and unsupported-codec errors, plus a
  retry action.
- Source failures follow the ordered recovery policy above; each fallback is
  tried once per item and the playback position is preserved.
- Expand/collapse, speed, volume, mute, queue and previous/next attachment are
  implemented in the React player. The expanded view places the seek bar and
  controls along the bottom, like the site's Plyr player. Fullscreen uses the
  Tauri window's fullscreen state so it works consistently across webviews.

## Verification

Automated checks cover URL validation, subtitle conversion, player state and
resume-position behavior. Actual decode support is verified manually per
platform using the smoke-test checklist in
[PACKAGING.md](PACKAGING.md). Unsupported files should be opened in a dedicated
media player.

## Picture-in-picture

For supported videos, expand the player and choose Picture-in-picture.
Apple platforms use AVKit when the video layer and device support it.
Android uses system picture-in-picture on supported devices running Android
8 or later. Windows and Linux move the video to a floating window. Close
the floating window to return to the embedded video. The session stays
attached to the same queue entry.

Settings → Player → Skip interval sets how far the expanded player’s left
and right arrow keys seek. System seek commands also use this interval
when they supply no offset. The default is 10 seconds.

## Playback and transfer checks

With autoplay enabled, the player can warm the next provider's metadata
during the last 20 seconds if at least five seconds (or the rest of the
item) are buffered. Pausing, seeking, hiding the app or changing items
cancels pending work. The check skips offline items, downloads, direct
URLs and browsers reporting data saver mode. WebView uses a size lookup
until the current item is fully buffered. Both engines can then resolve
eligible streams without a password prompt and request up to 512 KiB.
Native playback can do so earlier with five seconds of headroom. The
next item can reuse that URL for 25 seconds. No second player is started.

The HTTP proxy keeps up to eight recent blocks of up to 512 KiB each.
For 30 seconds, a seek on the same registration can reuse a contained
range or fetch only the missing suffix after a cached prefix. A low buffer
report triples the background transfer delay for up to ten seconds while
playing. The player renews the signal during prolonged stalls. A healthy report ends that extra delay. Ending the last stream
wakes queued transfers immediately.

## Native picture-in-picture regression check

On a Mac with picture-in-picture support, use a local ten-second H.264
clip. The check opens the embedded layer, enters picture-in-picture, pauses
and resumes through AVPlayer, returns inline and waits for completion.

```bash
xcrun clang -fobjc-arc scripts/test-native-picture.m -framework AppKit \
  -framework AVKit -framework AVFoundation -framework WebKit \
  -framework CoreImage -framework CoreVideo -framework CoreGraphics -framework CoreMedia -framework QuartzCore -o /tmp/paw-picture-check
/tmp/paw-picture-check /absolute/path/to/clip.mp4
```

## Standalone macOS AVPlayer experiment

Build the local-file prototype with Xcode's Swift compiler. Supply a
local video you own. Omit `--probe` for interactive AVKit controls.

```bash
xcrun swiftc scripts/avplayer-probe.swift -o /tmp/avplayer-probe
/tmp/avplayer-probe /absolute/path/to/movie.mp4 --probe
```

The probe mutes playback, times AVPlayerView readiness and an exact
midpoint seek, then exits. A generated eight-second 720p H.264 movie
took 241 ms to reach display readiness and 84 ms to seek in one run.
This excludes process startup. Compare identical media on the same
hardware before choosing an engine. The experiment is separate from the
app and does not implement queue, cloud, progress or subtitle integration.

A separate WebKit smoke test reused one muted HTML video element for
50 loads of the same local file. Each load waited for a video frame,
sought to four seconds and removed the source before the next load.
All 50 completed. WebKit's first-frame callback and AVKit's display
readiness measure different events, so these checks do not establish
that switching engines would improve startup.
