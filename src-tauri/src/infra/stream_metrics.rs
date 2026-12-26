//! Playback counters are scoped to a live media registration. No URLs or history.
use std::{
    future::Future,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

#[derive(Default)]
pub(crate) struct Counters {
    bytes: AtomicU64,
    last_issue: Mutex<Option<(Instant, u16)>>,
}

tokio::task_local! { static CURRENT: Option<Arc<Counters>>; }

pub(crate) fn scope<F: Future>(
    counters: Arc<Counters>,
    future: F,
) -> impl Future<Output = F::Output> {
    CURRENT.scope(Some(counters), future)
}
pub(crate) fn inherit<F: Future>(future: F) -> impl Future<Output = F::Output> {
    CURRENT.scope(CURRENT.try_with(Clone::clone).unwrap_or_default(), future)
}
pub(crate) fn received(bytes: usize) {
    let _ = CURRENT.try_with(|c| {
        if let Some(c) = c {
            c.bytes.fetch_add(bytes as u64, Ordering::Relaxed);
        }
    });
}
pub(crate) fn issue(status: u16) {
    let _ = CURRENT.try_with(|c| {
        if let Some(c) = c {
            *c.last_issue.lock().unwrap_or_else(|e| e.into_inner()) =
                Some((Instant::now(), status));
        }
    });
}
pub(crate) fn snapshot(c: &Counters) -> (u64, u16) {
    let last = *c.last_issue.lock().unwrap_or_else(|e| e.into_inner());
    (
        c.bytes.load(Ordering::Relaxed),
        last.filter(|(at, _)| at.elapsed() < Duration::from_secs(30))
            .map_or(0, |(_, status)| status),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn isolates_concurrent_playback_and_propagates_prefetch() {
        let first = Arc::default();
        let second = Arc::default();
        scope(Arc::clone(&first), async {
            received(250);
            tokio::spawn(inherit(async {
                received(10);
                issue(429)
            }))
            .await
            .unwrap();
            scope(Arc::clone(&second), async { received(5) }).await;
        })
        .await;
        assert_eq!(snapshot(&first), (260, 429));
        assert_eq!(snapshot(&second), (5, 0));
    }
}
