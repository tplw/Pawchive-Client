use crate::infra::streaming::PlaybackPriority;
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

#[derive(Default)]
struct Queue {
    waiting: VecDeque<String>,
    signals: HashMap<String, Arc<Notify>>,
    pausing: HashSet<String>,
    running: usize,
    limit: usize,
}

/// Register before spawning so executor scheduling cannot reorder the queue.
pub(crate) struct DownloadGate {
    queue: Mutex<Queue>,
    priority: Arc<PlaybackPriority>,
}

impl DownloadGate {
    #[cfg(test)]
    pub fn new(limit: usize) -> Self {
        Self::with_priority(limit, Arc::new(PlaybackPriority::new()))
    }

    /// Share the media server's playback gate so active playback caps
    /// downloads to one running job.
    pub fn with_priority(limit: usize, priority: Arc<PlaybackPriority>) -> Self {
        Self {
            queue: Mutex::new(Queue {
                limit: limit.clamp(1, 4),
                ..Default::default()
            }),
            priority,
        }
    }

    fn lock(&self) -> MutexGuard<'_, Queue> {
        self.queue.lock().unwrap_or_else(|e| e.into_inner())
    }

    // Each admission passes the baton to the next FIFO waiter. notify_one
    // retains a permit if the next worker has not started waiting yet.
    fn wake_front(&self, queue: &Queue) {
        if queue.running < queue.limit {
            if let Some(signal) = queue.waiting.front().and_then(|id| queue.signals.get(id)) {
                signal.notify_one();
            }
        }
    }

    pub fn limit(&self) -> usize {
        self.lock().limit
    }
    pub fn resize(&self, limit: usize) {
        let mut queue = self.lock();
        queue.limit = limit.clamp(1, 4);
        self.wake_front(&queue);
    }
    pub fn register(&self, id: &str) {
        self.lock().waiting.push_back(id.to_owned());
    }
    pub fn prioritize(&self, id: &str) -> bool {
        let mut queue = self.lock();
        let Some(index) = queue.waiting.iter().position(|v| v == id) else {
            return false;
        };
        queue.waiting.remove(index);
        queue.waiting.push_front(id.to_owned());
        self.wake_front(&queue);
        true
    }

    pub fn pause(&self, id: &str) {
        self.lock().pausing.insert(id.to_owned());
    }
    pub fn take_pause(&self, id: &str) -> bool {
        self.lock().pausing.remove(id)
    }

    pub async fn acquire(&self, id: &str, token: &CancellationToken) -> Option<Slot<'_>> {
        let signal = Arc::new(Notify::new());
        self.lock().signals.insert(id.to_owned(), signal.clone());
        loop {
            let idle = self.priority.idle.notified();
            let front = {
                let mut queue = self.lock();
                let front = queue.waiting.front().is_some_and(|v| v == id);
                if token.is_cancelled() {
                    queue.signals.remove(id);
                    queue.waiting.retain(|v| v != id);
                    if front {
                        self.wake_front(&queue);
                    }
                    return None;
                }
                if front && queue.running < self.priority.effective_download_limit(queue.limit) {
                    queue.waiting.pop_front();
                    queue.signals.remove(id);
                    queue.running += 1;
                    self.wake_front(&queue);
                    return Some(Slot(self));
                }
                front
            };
            tokio::select! {
                _ = token.cancelled() => {},
                _ = signal.notified() => {},
                _ = idle, if front => {},
            }
        }
    }
}

pub(crate) struct Slot<'a>(&'a DownloadGate);
impl Drop for Slot<'_> {
    fn drop(&mut self) {
        let mut queue = self.0.lock();
        queue.running -= 1;
        self.0.wake_front(&queue);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn prioritizes_and_resizes_without_preempting_running_jobs() {
        let gate = DownloadGate::new(1);
        let token = CancellationToken::new();
        for id in ["a", "b", "c", "d"] {
            gate.register(id);
        }
        let a = gate.acquire("a", &token).await.unwrap();
        assert!(gate.prioritize("c"));
        gate.resize(2);
        let c = gate.acquire("c", &token).await.unwrap();
        gate.resize(1);
        drop(a);
        let cancelled = CancellationToken::new();
        cancelled.cancel();
        assert!(gate.acquire("b", &cancelled).await.is_none());
        assert_eq!(gate.lock().running, 1);
        drop(c);
        assert!(gate.acquire("d", &token).await.is_some());
    }

    #[tokio::test]
    async fn large_queue_drains_in_order_across_playback() {
        let gate = DownloadGate::new(4);
        let token = CancellationToken::new();
        for n in 0..500 {
            gate.register(&n.to_string());
        }
        for n in 0..500 {
            let _lease = (n % 3 == 0).then(|| gate.priority.begin());
            let _slot = gate.acquire(&n.to_string(), &token).await.unwrap();
            assert_eq!(gate.lock().waiting.len(), 499 - n);
        }
        assert_eq!(gate.lock().running, 0);
    }

    #[tokio::test]
    async fn queued_download_wakes_when_last_playback_ends() {
        let priority = Arc::new(PlaybackPriority::new());
        let gate = DownloadGate::with_priority(2, priority.clone());
        let lease = priority.begin();
        let token = CancellationToken::new();
        gate.register("a");
        gate.register("b");
        let _a = gate.acquire("a", &token).await.unwrap();
        let mut b = std::pin::pin!(gate.acquire("b", &token));
        use tokio::time::{timeout, Duration};
        assert!(timeout(Duration::from_millis(10), &mut b).await.is_err());
        drop(lease);
        assert!(timeout(Duration::from_secs(1), b).await.unwrap().is_some());
    }

    #[tokio::test]
    async fn playback_caps_concurrent_downloads_to_one() {
        let priority = Arc::new(PlaybackPriority::new());
        let gate = DownloadGate::with_priority(3, priority.clone());
        let token = CancellationToken::new();
        for id in ["a", "b", "c"] {
            gate.register(id);
        }
        let lease = priority.begin();
        let a = gate.acquire("a", &token).await.unwrap();
        // With playback active only one download runs: the second stays queued
        // until its token is cancelled (or playback ends).
        let cancelled = CancellationToken::new();
        let cancel_later = cancelled.clone();
        let cancel_task = tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            cancel_later.cancel();
        });
        assert!(gate.acquire("b", &cancelled).await.is_none());
        cancel_task.await.unwrap();
        assert_eq!(gate.lock().running, 1);
        drop(lease);
        // Ending playback restores the configured concurrency: the next queued
        // download ("c" is now at the front) starts alongside "a".
        let c = gate.acquire("c", &token).await.unwrap();
        assert_eq!(gate.lock().running, 2);
        drop(a);
        drop(c);
    }
}

#[tokio::test]
async fn queue_poll_count_scales_linearly() {
    use std::future::Future;
    for n in [100, 250, 500] {
        let gate = Arc::new(DownloadGate::new(1));
        let token = CancellationToken::new();
        let ids: Vec<_> = (0..=n).map(|i| i.to_string()).collect();
        for id in &ids {
            gate.register(id)
        }
        let first = gate.acquire(&ids[0], &token).await.unwrap();
        let polls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let mut jobs = tokio::task::JoinSet::new();
        for id in ids.into_iter().skip(1) {
            let g = gate.clone();
            let t = token.clone();
            let count = polls.clone();
            jobs.spawn(async move {
                let mut fut = Box::pin(g.acquire(&id, &t));
                let _slot = std::future::poll_fn(move |cx| {
                    count.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    fut.as_mut().poll(cx)
                })
                .await;
                tokio::time::sleep(std::time::Duration::from_millis(3)).await;
            });
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;

        drop(first);
        while let Some(r) = jobs.join_next().await {
            r.unwrap();
        }
        let count = polls.load(std::sync::atomic::Ordering::Relaxed);
        eprintln!("gate {n} polls {count}");
        assert!(count <= n * 4, "unexpected wakeup fanout: {count}");
    }
}
