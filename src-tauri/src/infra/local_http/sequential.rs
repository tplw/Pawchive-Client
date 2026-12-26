//! Providers returning 200 to a Range request only support sequential reads.
//! Retain one short-lived cursor across nearby probes and seeks. No lock
//! spans a provider read, and disconnected clients stop consuming the body.
use super::{
    rewind::{History, Slice},
    stream_metrics, LocalMediaServer, RemoteSource,
};
use crate::infra::playback_cache::PlaybackCache;
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};
use tokio::io::AsyncWriteExt;
use tokio::net::tcp::OwnedWriteHalf;

const TTL: Duration = Duration::from_secs(120);

pub(super) type Slot = Arc<Mutex<Option<Sequential>>>;

pub(super) struct Sequential {
    source: Weak<RemoteSource>,
    history: History,
    response: Option<reqwest::Response>,
    replay: Vec<Slice>,
    cursor: u64,
    at: Instant,
}

impl Sequential {
    pub fn new(source: &Arc<RemoteSource>, response: reqwest::Response, history: History) -> Self {
        Self {
            source: Arc::downgrade(source),
            history,
            response: Some(response),
            replay: Vec::new(),
            cursor: 0,
            at: Instant::now(),
        }
    }

    pub fn take(slot: &Slot, source: &Arc<RemoteSource>, start: u64, end: u64) -> Option<Self> {
        let mut saved = slot.lock().ok()?;
        let previous = saved.as_ref()?;
        if previous.at.elapsed() >= TTL
            || !previous.source.ptr_eq(&Arc::downgrade(source))
            || (previous.response.is_none() && end >= previous.cursor)
        {
            return None;
        }
        // Pin the overlapping pages before taking ownership of the live response.
        let replay = if start < previous.cursor {
            previous
                .history
                .lookup(start, end.min(previous.cursor - 1))?
        } else {
            Vec::new()
        };
        let mut cursor = saved.take()?;
        cursor.replay = replay;
        Some(cursor)
    }

    pub async fn serve(
        mut self,
        socket: &mut OwnedWriteHalf,
        server: &LocalMediaServer,
        cache: Option<&PlaybackCache>,
        start: u64,
        end: u64,
    ) -> std::io::Result<()> {
        let mut next = start;
        for (page, range) in self.replay.drain(..) {
            next += range.len() as u64;
            socket.write_all(&page[range]).await?;
        }
        while next <= end {
            let Some(response) = self.response.as_mut() else {
                break;
            };
            let Ok(Ok(Some(chunk))) =
                tokio::time::timeout(Duration::from_secs(60), response.chunk()).await
            else {
                return Ok(());
            };
            let offset = self.cursor;
            stream_metrics::received(chunk.len());
            self.history.record(offset, &chunk);
            self.cursor += chunk.len() as u64;
            if let Some(writer) = cache {
                writer.record(server, offset, &chunk);
            }
            if next < self.cursor {
                let to = (end + 1).min(self.cursor);
                socket
                    .write_all(&chunk[(next - offset) as usize..(to - offset) as usize])
                    .await?;
                next = to;
            }
        }
        if self
            .source
            .upgrade()
            .is_some_and(|source| self.cursor >= source.size)
        {
            self.response = None;
        }
        self.at = Instant::now();
        let slot = Arc::downgrade(&server.sequential);
        if let Ok(mut saved) = server.sequential.lock() {
            *saved = Some(self);
        }
        tokio::spawn(async move {
            tokio::time::sleep(TTL).await;
            if let Some(slot) = slot.upgrade() {
                if let Ok(mut saved) = slot.lock() {
                    if saved
                        .as_ref()
                        .is_some_and(|entry| entry.at.elapsed() >= TTL)
                    {
                        *saved = None;
                    }
                }
            }
        });
        Ok(())
    }
}
