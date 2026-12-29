//! Shared streaming tuning for the loopback media server and background
//! transfers: bounded read-ahead, adaptive fetch concurrency and playback
//! priority over background work.

use std::sync::atomic::{AtomicU64, AtomicU8, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

pub const MIB: u64 = 1024 * 1024;

/// How much read-ahead a playback stream may hold, and how many upstream
/// fetches it may keep in flight. Mobile devices get a much smaller memory
/// budget because the OS can kill a backgrounded app that grows too large.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StreamingTuning {
    pub chunk_bytes: u64,
    pub max_inflight: usize,
    pub max_buffer_bytes: u64,
}

impl StreamingTuning {
    pub fn for_platform(mobile: bool) -> Self {
        if mobile {
            Self {
                chunk_bytes: 4 * MIB,
                max_inflight: 2,
                max_buffer_bytes: 8 * MIB,
            }
        } else {
            Self {
                chunk_bytes: 16 * MIB,
                max_inflight: 4,
                max_buffer_bytes: 64 * MIB,
            }
        }
    }

    pub fn current() -> Self {
        Self::for_platform(cfg!(any(target_os = "ios", target_os = "android")))
    }
}

/// Bounded accounting for in-flight and buffered read-ahead chunks. A chunk is
/// reserved when its fetch starts and released after its bytes have been
/// written to the player, so completed-but-unconsumed chunks still count
/// against the memory budget.
#[derive(Debug)]
pub struct ReadaheadWindow {
    max_inflight: usize,
    max_buffer_bytes: u64,
    inflight: usize,
    reserved: u64,
    shared: Arc<tokio::sync::Semaphore>,
    slots: Vec<tokio::sync::OwnedSemaphorePermit>,
}

impl ReadaheadWindow {
    pub fn new(tuning: StreamingTuning) -> Self {
        Self {
            max_inflight: tuning.max_inflight.max(1),
            max_buffer_bytes: tuning.max_buffer_bytes.max(tuning.chunk_bytes),
            inflight: 0,
            reserved: 0,
            shared: Arc::new(tokio::sync::Semaphore::new(tuning.max_inflight.max(1))),
            slots: Vec::new(),
        }
    }

    pub fn sharing(mut self, shared: &Arc<tokio::sync::Semaphore>) -> Self {
        self.shared = shared.clone();
        self
    }

    /// Only wait when no earlier jobs are queued. Otherwise overlapping
    /// requests could each block on the other's unconsumed data.
    pub async fn ensure_slot(&mut self) {
        if self.slots.is_empty() {
            if let Ok(slot) = self.shared.clone().acquire_owned().await {
                self.slots.push(slot);
            }
        }
    }

    pub fn claim(&mut self, bytes: u64, target: usize) -> bool {
        if !self.can_schedule(bytes, target) {
            return false;
        }
        if self.inflight == self.slots.len() {
            let Ok(slot) = self.shared.clone().try_acquire_owned() else {
                return false;
            };
            self.slots.push(slot);
        }
        self.scheduled(bytes);
        true
    }

    /// Whether another chunk of `bytes` may be scheduled while the adaptive
    /// controller currently asks for `target` in-flight fetches. The first
    /// chunk always fits so a stream can never deadlock on a small budget.
    pub fn can_schedule(&self, bytes: u64, target: usize) -> bool {
        let target = target.max(1).min(self.max_inflight);
        self.inflight < target
            && (self.inflight == 0 || self.reserved.saturating_add(bytes) <= self.max_buffer_bytes)
    }

    pub fn scheduled(&mut self, bytes: u64) {
        self.inflight += 1;
        self.reserved = self.reserved.saturating_add(bytes);
    }

    pub fn completed(&mut self, bytes: u64) {
        self.slots.pop();
        self.inflight = self.inflight.saturating_sub(1);
        self.reserved = self.reserved.saturating_sub(bytes);
    }

    #[cfg(test)]
    pub fn inflight(&self) -> usize {
        self.inflight
    }

    #[cfg(test)]
    pub fn reserved(&self) -> u64 {
        self.reserved
    }
}

const RATE_ALPHA: f64 = 0.5;

/// Shared between the player and all range requests for one registration.
#[derive(Debug, Default)]
pub struct PlaybackBuffer {
    // Zero means no report. Otherwise one plus contiguous seconds ahead.
    level: AtomicU8,
    bytes_per_second: AtomicU64,
    latest_read: AtomicU64,
}

impl PlaybackBuffer {
    pub(crate) fn report(&self, ahead: u8, size: u64, playback_seconds: Option<f64>) {
        if let Some(duration) = playback_seconds.filter(|d| d.is_finite() && *d > 0.0) {
            let rate = (size as f64 / duration) as u64;
            self.bytes_per_second.store(rate, Ordering::Relaxed);
        }
        self.level.store(ahead.saturating_add(1), Ordering::Relaxed);
    }

    fn demand(&self) -> Option<u64> {
        let rate = self.bytes_per_second.load(Ordering::Relaxed);
        (rate > 0).then_some(rate)
    }
}

/// Compare measured upstream throughput with average media demand at the
/// current speed. Fall back to socket drain until metadata is available.
#[derive(Debug, Default)]
pub struct BandwidthController {
    buffer: Arc<PlaybackBuffer>,
    read: u64,
    fetch_rate: Option<f64>,
    playback_rate: Option<f64>,
}

impl BandwidthController {
    #[cfg(test)]
    pub fn new() -> Self {
        Self::default()
    }

    #[cfg(test)]
    pub fn with_buffer(buffer: Arc<PlaybackBuffer>) -> Self {
        Self::for_range(buffer, MIB)
    }

    pub fn for_range(buffer: Arc<PlaybackBuffer>, length: u64) -> Self {
        // A small index probe must not demote the main movie. Claim
        // priority before waiting for headers so late responses cannot win.
        let read = if length >= MIB {
            buffer
                .latest_read
                .fetch_add(1, Ordering::Relaxed)
                .wrapping_add(1)
        } else {
            buffer.latest_read.load(Ordering::Relaxed)
        };
        Self {
            read,
            buffer,
            fetch_rate: None,
            playback_rate: None,
        }
    }

    pub fn superseded(&self) -> bool {
        self.read != self.buffer.latest_read.load(Ordering::Relaxed)
    }

    pub fn observe_fetch(&mut self, bytes: u64, elapsed: Duration) {
        if bytes == 0 {
            return;
        }
        let sample = bytes as f64 / elapsed.max(Duration::from_millis(1)).as_secs_f64();
        // React to a sudden loss of bandwidth in one sample, but avoid
        // growing the next request on a single fast burst.
        self.fetch_rate = Some(match self.fetch_rate {
            Some(previous) if sample < previous * 0.5 => sample,
            Some(previous) => previous * (1.0 - RATE_ALPHA) + sample * RATE_ALPHA,
            None => sample,
        });
    }

    pub fn observe_playback(&mut self, bytes: u64, elapsed: Duration) {
        if bytes == 0 {
            return;
        }
        let sample = bytes as f64 / elapsed.max(Duration::from_millis(1)).as_secs_f64();
        self.playback_rate = Some(match self.playback_rate {
            Some(previous) => previous * (1.0 - RATE_ALPHA) + sample * RATE_ALPHA,
            None => sample,
        });
    }

    /// Limit speculative ranges to roughly six seconds of media or two
    /// seconds of network traffic, whichever is smaller. Keep MiB-aligned
    /// requests to avoid excessive round trips for low bitrate streams.
    pub fn range_bytes(&self, cap: u64) -> u64 {
        let low = matches!(self.buffer.level.load(Ordering::Relaxed), 1..=4);
        let network = self
            .fetch_rate
            .map(|rate| (rate * 2.0) as u64)
            .unwrap_or(cap);
        let target = self
            .buffer
            .demand()
            .map_or(network, |rate| network.min(rate.saturating_mul(6)));
        let target = (target / MIB).max(1).saturating_mul(MIB);
        cap.min(if low { target.min(2 * MIB) } else { target })
    }

    /// How many upstream fetches should be in flight. Before both rates are
    /// known, prefetch two chunks so parallelism starts immediately.
    pub fn target_inflight(&self, max_inflight: usize) -> usize {
        let max_inflight = max_inflight.max(1);
        let level = self.buffer.level.load(Ordering::Relaxed);
        if self.superseded() || level >= 21 {
            return 1;
        }
        let demand = self
            .buffer
            .demand()
            .map(|n| n as f64)
            .or(self.playback_rate);
        let target = match (self.fetch_rate, demand) {
            (Some(fetch), Some(play)) if fetch > 0.0 => {
                // Two times headroom over the current playback rate so the
                // read-ahead buffer grows instead of only keeping up.
                let needed = (play * 2.0 / fetch).ceil();
                if !needed.is_finite() || needed < 1.0 {
                    1
                } else {
                    (needed as usize).clamp(1, max_inflight)
                }
            }
            _ => max_inflight.min(2),
        };
        match level {
            1..=4 => target.max(2).min(max_inflight),
            5..=20 => target.min(2),
            _ => target,
        }
    }
}

/// How long a background transfer pauses after one throttled chunk while
/// playback is active. At the 512 KiB yield granularity this caps background
/// traffic far below a typical video bitrate without stalling downloads.
pub const BACKGROUND_YIELD: Duration = Duration::from_millis(40);

/// Bytes a background transfer may copy between yields to playback.
pub const BACKGROUND_YIELD_BYTES: u64 = 512 * 1024;

/// Tracks active playback streams. Playback never waits on this gate; static
/// thumbnails, media cache fills, transcodes and downloads yield while a
/// player stream is open, and the download gate drops to one running job.
#[derive(Debug, Default)]
pub struct PlaybackPriority {
    active: AtomicUsize,
    pub(crate) idle: tokio::sync::Notify,
    last_buffer: std::sync::Mutex<Option<(u8, std::time::Instant)>>,
}

/// Keeps playback marked active until the stream (or its last write) ends.
pub struct PlaybackLease<'a> {
    priority: &'a PlaybackPriority,
}

impl Drop for PlaybackLease<'_> {
    fn drop(&mut self) {
        if self.priority.active.fetch_sub(1, Ordering::SeqCst) == 1 {
            self.priority.idle.notify_waiters();
        }
    }
}

impl PlaybackPriority {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn is_active(&self) -> bool {
        self.active.load(Ordering::SeqCst) > 0
    }

    pub fn begin(&self) -> PlaybackLease<'_> {
        self.active.fetch_add(1, Ordering::SeqCst);
        PlaybackLease { priority: self }
    }

    pub fn effective_download_limit(&self, configured: usize) -> usize {
        if self.is_active() {
            1
        } else {
            configured.max(1)
        }
    }

    pub(crate) fn report_buffer(&self, seconds: u8) {
        *self.last_buffer.lock().unwrap_or_else(|e| e.into_inner()) =
            Some((seconds, std::time::Instant::now()));
    }

    fn background_delay(&self) -> Duration {
        let report = *self.last_buffer.lock().unwrap_or_else(|e| e.into_inner());
        match report.filter(|(_, at)| at.elapsed() < Duration::from_secs(10)) {
            Some((0..=3, _)) => BACKGROUND_YIELD * 6,
            Some((20.., _)) => BACKGROUND_YIELD / 2,
            _ => BACKGROUND_YIELD,
        }
    }

    pub async fn background_yield(&self) {
        if self.is_active() {
            // Let a stalled player recover without leaving downloads throttled
            // indefinitely if a view closes before reporting a healthy buffer.
            tokio::time::sleep(self.background_delay()).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn concurrent_seeks_share_read_ahead_slots() {
        let shared = Arc::new(tokio::sync::Semaphore::new(2));
        let mut a = ReadaheadWindow::new(StreamingTuning::current()).sharing(&shared);
        let mut b = ReadaheadWindow::new(StreamingTuning::current()).sharing(&shared);
        assert!(a.claim(MIB, 2));
        assert!(b.claim(MIB, 2));
        assert!(!a.claim(MIB, 2));
        drop(b);
        assert!(a.claim(MIB, 2));
        drop(a);
        assert_eq!(shared.available_permits(), 2);
    }

    #[test]
    fn shrink_ranges_when_buffer_is_low_or_provider_is_slow() {
        let buffer = Arc::new(PlaybackBuffer::default());
        buffer.report(1, 0, None);
        let mut controller = BandwidthController::with_buffer(buffer.clone());
        assert_eq!(controller.range_bytes(16 * MIB), 2 * MIB);
        buffer.report(20, 0, None);
        assert_eq!(controller.range_bytes(16 * MIB), 16 * MIB);
        controller.observe_fetch(MIB, Duration::from_secs(4));
        assert_eq!(controller.range_bytes(16 * MIB), MIB);
    }

    #[test]
    fn reacts_immediately_to_a_bandwidth_drop_then_recovers_gradually() {
        let mut controller = BandwidthController::new();
        controller.observe_fetch(12 * MIB, Duration::from_secs(1));
        controller.observe_fetch(MIB, Duration::from_secs(1));
        assert_eq!(controller.range_bytes(16 * MIB), 2 * MIB);
        controller.observe_fetch(12 * MIB, Duration::from_secs(1));
        assert!(controller.range_bytes(16 * MIB) < 16 * MIB);
    }

    #[test]
    fn new_seek_demotes_only_the_previous_reader_of_that_file() {
        let buffer = Arc::new(PlaybackBuffer::default());
        let old = BandwidthController::for_range(buffer.clone(), 50 * 1024 * MIB);
        let _probe = BandwidthController::for_range(buffer.clone(), 256 * 1024);
        assert_eq!(old.target_inflight(4), 2);
        let seek = BandwidthController::for_range(buffer, 5 * 1024 * MIB);
        assert_eq!(old.target_inflight(4), 1);
        assert_eq!(seek.target_inflight(4), 2);
        assert_eq!(BandwidthController::new().target_inflight(4), 2);
    }

    #[test]
    fn gives_downloads_more_time_when_the_player_has_reserve() {
        let priority = PlaybackPriority::new();
        priority.report_buffer(0);
        assert_eq!(priority.background_delay(), Duration::from_millis(240));
        priority.report_buffer(8);
        assert_eq!(priority.background_delay(), BACKGROUND_YIELD);
        priority.report_buffer(20);
        assert_eq!(priority.background_delay(), Duration::from_millis(20));
    }

    #[test]
    fn mobile_tuning_uses_smaller_budgets() {
        let desktop = StreamingTuning::for_platform(false);
        let mobile = StreamingTuning::for_platform(true);
        assert!(mobile.chunk_bytes < desktop.chunk_bytes);
        assert!(mobile.max_buffer_bytes < desktop.max_buffer_bytes);
        assert!(mobile.max_inflight <= desktop.max_inflight);
    }

    #[test]
    fn readahead_window_bounds_inflight_and_buffered_bytes() {
        let tuning = StreamingTuning {
            chunk_bytes: 4,
            max_inflight: 3,
            max_buffer_bytes: 8,
        };
        let mut window = ReadaheadWindow::new(tuning);
        assert!(window.can_schedule(4, 3));
        window.scheduled(4);
        assert!(window.can_schedule(4, 3));
        window.scheduled(4);
        assert_eq!(window.reserved(), 8);
        // Buffer budget is full even though the in-flight limit is not.
        assert!(!window.can_schedule(4, 3));
        window.completed(4);
        assert_eq!(window.inflight(), 1);
        assert_eq!(window.reserved(), 4);
        assert!(window.can_schedule(4, 3));
        // The adaptive target can also cap concurrency below the ceiling.
        assert!(!window.can_schedule(4, 1));
        window.completed(4);
        assert_eq!(window.reserved(), 0);
        // A single oversized chunk still fits so a stream cannot deadlock.
        assert!(window.can_schedule(16, 1));
    }

    #[test]
    fn effective_duration_bounds_read_ahead_even_when_socket_writes_burst() {
        let buffer = Arc::new(PlaybackBuffer::default());
        let mut controller = BandwidthController::with_buffer(buffer.clone());
        controller.observe_fetch(8 * MIB, Duration::from_secs(1));
        controller.observe_playback(8 * MIB, Duration::from_millis(1));
        buffer.report(10, 600 * MIB, Some(1200.0));
        assert_eq!(controller.range_bytes(16 * MIB), 3 * MIB);
        assert_eq!(controller.target_inflight(4), 1);
        // Double speed halves the effective duration. A later stall report
        // without metadata must preserve this estimate.
        buffer.report(10, 600 * MIB, Some(600.0));
        assert_eq!(controller.range_bytes(16 * MIB), 6 * MIB);
        buffer.report(0, 600 * MIB, None);
        assert_eq!(controller.range_bytes(16 * MIB), 2 * MIB);
        assert_eq!(controller.target_inflight(4), 2);
        buffer.report(0, 600 * MIB, Some(40.0));
        assert_eq!(controller.target_inflight(4), 4);
        assert_eq!(controller.target_inflight(2), 2);
        buffer.report(21, 600 * MIB, Some(f64::INFINITY));
        assert_eq!(controller.target_inflight(4), 1);
        assert_eq!(controller.range_bytes(4 * MIB), 4 * MIB);
    }

    #[test]
    fn player_buffer_limits_socket_bursts() {
        let level = Arc::new(PlaybackBuffer::default());
        level.report(0, 0, None);
        let mut controller = BandwidthController::with_buffer(level.clone());
        controller.observe_fetch(MIB, Duration::from_secs(1));
        controller.observe_playback(MIB, Duration::from_millis(2));
        assert_eq!(controller.target_inflight(4), 4);
        level.report(9, 0, None);
        assert_eq!(controller.target_inflight(4), 2);
        level.report(20, 0, None);
        assert_eq!(controller.target_inflight(4), 1);
    }

    #[test]
    fn controller_scales_concurrency_with_playback_rate() {
        let mut controller = BandwidthController::new();
        assert_eq!(controller.target_inflight(4), 2);

        // One connection delivers 10 MB/s and the player drains 4 MB/s:
        // two times headroom needs one fetch.
        controller.observe_fetch(10_000_000, Duration::from_secs(1));
        controller.observe_playback(4_000_000, Duration::from_secs(1));
        assert_eq!(controller.target_inflight(4), 1);

        // Playback needs 8 MB/s while a single connection only gives 2 MB/s:
        // 2 * 8 / 2 = 8, clamped to the configured ceiling.
        let mut slow = BandwidthController::new();
        slow.observe_fetch(2_000_000, Duration::from_secs(1));
        slow.observe_playback(8_000_000, Duration::from_secs(1));
        assert_eq!(slow.target_inflight(4), 4);

        // Moderate case picks an intermediate concurrency.
        let mut mid = BandwidthController::new();
        mid.observe_fetch(4_000_000, Duration::from_secs(1));
        mid.observe_playback(4_000_000, Duration::from_secs(1));
        assert_eq!(mid.target_inflight(4), 2);
        assert_eq!(mid.target_inflight(1), 1);
    }

    #[tokio::test]
    async fn playback_priority_throttles_background_work() {
        let priority = PlaybackPriority::new();
        assert!(!priority.is_active());
        assert_eq!(priority.effective_download_limit(3), 3);

        let started = std::time::Instant::now();
        priority.background_yield().await;
        assert!(started.elapsed() < BACKGROUND_YIELD);

        let lease = priority.begin();
        assert!(priority.is_active());
        assert_eq!(priority.effective_download_limit(3), 1);
        priority.background_yield().await;
        assert!(started.elapsed() >= BACKGROUND_YIELD);
        drop(lease);
        assert!(!priority.is_active());
        assert_eq!(priority.effective_download_limit(3), 3);
    }
}
