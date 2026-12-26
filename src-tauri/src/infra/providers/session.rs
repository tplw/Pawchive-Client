//! One refresh per stale generation. Share the result across all range
//! requests without holding a lock while talking to the provider.
use crate::shared::error::AppResult;
use std::future::Future;
use std::sync::{Arc, Mutex};
use tokio::sync::OnceCell;

pub(crate) struct Generation<T> {
    pub value: T,
    next: OnceCell<Arc<Self>>,
}

impl<T> Generation<T> {
    fn new(value: T) -> Arc<Self> {
        Arc::new(Self {
            value,
            next: OnceCell::new(),
        })
    }
}

pub(crate) struct Session<T>(Mutex<Arc<Generation<T>>>);

impl<T> Session<T> {
    pub fn new(value: T) -> Self {
        Self(Mutex::new(Generation::new(value)))
    }

    pub fn current(&self) -> Arc<Generation<T>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    pub async fn refresh(
        &self,
        stale: &Arc<Generation<T>>,
        fetch: impl Future<Output = AppResult<T>>,
    ) -> AppResult<Arc<Generation<T>>> {
        let fresh = stale
            .next
            .get_or_try_init(|| async { fetch.await.map(Generation::new) })
            .await?;
        let mut current = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if Arc::ptr_eq(&current, stale) {
            *current = fresh.clone();
        }
        Ok(current.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn concurrent_ranges_share_a_refresh_and_never_revert() {
        let session = Session::new(0);
        let stale = session.current();
        let calls = std::sync::atomic::AtomicU8::new(0);
        let refresh = || {
            session.refresh(&stale, async {
                calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                tokio::task::yield_now().await;
                Ok(1)
            })
        };
        let (a, b) = tokio::join!(refresh(), refresh());
        assert!(Arc::ptr_eq(&a.unwrap(), &b.unwrap()));
        assert_eq!(session.current().value, 1);
        session
            .refresh(&session.current(), async { Ok(2) })
            .await
            .unwrap();
        assert_eq!(refresh().await.unwrap().value, 2);
        assert_eq!(calls.into_inner(), 1);
    }
}
