// Mobile WebViews can suspend between two tracks. The native task owns the
// decoder and keeps polling it until the visible player can take over.
use super::service::MediaService;
use crate::infra::archive_links;
use crate::infra::native_playback::{
    self, Controls, NativeQueue, PlaybackResult, QueueTrack, Snapshot,
};
use crate::shared::error::{AppError, AppResult};
use crate::shared::models::{now_ts, PlaybackProgress};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, oneshot};

type Request = (Controls, oneshot::Sender<Option<Snapshot>>);
static ACTIVE: Mutex<Option<(String, mpsc::Sender<Request>)>> = Mutex::new(None);

struct Registration(String);

impl Drop for Registration {
    fn drop(&mut self) {
        if let Ok(mut active) = ACTIVE.lock() {
            if active.as_ref().is_some_and(|(id, _)| id == &self.0) {
                *active = None;
            }
        }
    }
}

pub(super) async fn sync(id: &str, controls: Controls) -> AppResult<Option<Snapshot>> {
    let sender = ACTIVE.lock().ok().and_then(|active| {
        active
            .as_ref()
            .filter(|(key, _)| key == id)
            .map(|(_, tx)| tx.clone())
    });
    let Some(sender) = sender else {
        return Ok(None);
    };
    let (tx, rx) = oneshot::channel();
    if sender.try_send((controls, tx)).is_err() {
        return Ok(None);
    }
    Ok(rx.await.unwrap_or(None))
}

struct Session {
    queue: NativeQueue,
    controls: Controls,
    detached: bool,
    position: f64,
    duration: f64,
    speed: f64,
    last_ui: Instant,
    pending_play: Option<bool>,
    save_data: bool,
    prepared: Option<(Instant, String)>,
}

impl Session {
    fn background(&self) -> bool {
        self.detached
            || self.controls.background
            || self.last_ui.elapsed() > Duration::from_millis(1600)
    }

    fn handoff(&self, playing: bool) -> PlaybackResult {
        PlaybackResult {
            queue_index: Some(self.queue.index),
            playing: Some(playing),
            reason: "closed",
            failure: None,
            position: self.position,
            duration: self.duration,
        }
    }

    fn accept(&mut self, mut input: Controls) {
        self.last_ui = Instant::now();
        if self.detached {
            return;
        }
        if let Some(save_data) = input.save_data {
            self.save_data = save_data;
        }
        if let Some(queue) = input.queue.take().filter(|q| q.index < q.items.len()) {
            self.prepared = None;
            self.queue = queue;
        }
        if !input.autoplay {
            self.prepared = None;
        }
        if let Some(play) = self.pending_play {
            if (input.rate > 0.) == play {
                self.pending_play = None;
            } else {
                input.rate = self.controls.rate;
            }
        }
        if input.rate > 0. {
            self.speed = input.rate;
        }
        self.controls = input;
    }
}

impl MediaService {
    pub(crate) async fn play_native(
        &self,
        id: &str,
        source: &str,
        position: f64,
        volume: f64,
        speed: f64,
    ) -> AppResult<PlaybackResult> {
        let (tx, mut rx) = mpsc::channel(2);
        *ACTIVE
            .lock()
            .map_err(|_| AppError::Playback("Native queue unavailable".into()))? =
            Some((id.into(), tx));
        let _registration = Registration(id.to_owned());
        let mut session = Session {
            queue: NativeQueue {
                index: 0,
                items: vec![],
            },
            controls: Controls {
                volume,
                rate: speed,
                ..Default::default()
            },
            detached: false,
            position,
            duration: 0.,
            speed,
            last_ui: Instant::now(),
            pending_play: None,
            save_data: false,
            prepared: None,
        };
        let mut url = source.to_owned();
        let mut retries = 0;
        let mut generation = 0;
        loop {
            let key = format!("{id}/{generation}");
            generation += 1;
            let outcome = self.drive(&key, &url, &mut session, &mut rx).await;
            let background = session.background();
            let index = session.queue.index;
            let direction = match outcome {
                Ok(Exit::Handoff) => return Ok(session.handoff(session.controls.rate > 0.)),
                Ok(Exit::Skip(step)) => step,
                Ok(Exit::Done(result)) if result.reason == "ended" => {
                    if !background {
                        return Ok(result);
                    }
                    session.position = result.position;
                    session.duration = result.duration;
                    if !session.controls.autoplay || index + 1 >= session.queue.items.len() {
                        return Ok(if session.detached {
                            session.handoff(false)
                        } else {
                            result
                        });
                    }
                    1
                }
                other => {
                    // A route change can invalidate a still-online connection.
                    // Reopen only remote sources and retain the confirmed clock.
                    let retryable = match &other {
                        Ok(Exit::Done(result)) => {
                            result.reason == "failed"
                                && matches!(
                                    result.failure,
                                    None | Some("buffer" | "startup" | "seek")
                                )
                        }
                        Err(_) => true,
                        _ => false,
                    };
                    let remote = session
                        .queue
                        .items
                        .get(index)
                        .is_some_and(|item| !item.offline_only && item.local_path.is_none());
                    if !remote || !retryable || retries >= 2 || session.controls.rate == 0. {
                        if session.detached {
                            return Ok(session.handoff(false));
                        }
                        return match other {
                            Ok(Exit::Done(result)) => Ok(result),
                            Err(error) => Err(error),
                            _ => Err(AppError::Playback("Native playback stopped".into())),
                        };
                    }
                    retries += 1;
                    tokio::time::sleep(Duration::from_millis(500 * retries)).await;
                    0
                }
            };
            if direction != 0 {
                let Some(next) = index
                    .checked_add_signed(direction as isize)
                    .filter(|&i| i < session.queue.items.len())
                else {
                    return Ok(session.handoff(false));
                };
                if session.position > 3. {
                    let state = self.state.clone();
                    let progress = PlaybackProgress {
                        file_path: session.queue.items[index].progress_key.clone(),
                        position: session.position,
                        duration: session.duration,
                        updated_at: now_ts(),
                    };
                    let _ =
                        crate::shared::task::blocking(move || state.db.save_progress(&progress))
                            .await;
                }
                session.queue.index = next;
                session.detached = true;
                session.position = 0.;
                session.duration = 0.;
                session.controls.rect = [0.; 4];
                session.controls.rate = session.speed;
                session.pending_play = None;
                retries = 0;
            }
            let track = &session.queue.items[session.queue.index];
            session.controls.title = Some(track.title.clone());
            session.controls.artist = Some(track.creator_name.clone());
            session.controls.seek = None;
            session.controls.toggle_picture = false;
            session.controls.next_audio = None;
            let prepared = session.prepared.take().filter(|(at, url)| {
                direction == 1
                    && at.elapsed() < Duration::from_secs(25)
                    && self.state.media_server.owns_url(url)
            });
            url = if let Some((_, warmed)) = prepared {
                warmed
            } else {
                match self.queue_source(track, retries > 0).await {
                    Ok(source) => source,
                    Err(_) if session.detached => return Ok(session.handoff(false)),
                    Err(error) => return Err(error),
                }
            };
        }
    }

    async fn queue_source(&self, track: &QueueTrack, refresh: bool) -> AppResult<String> {
        if let Some(path) = &track.local_path {
            match self.local_url(path.clone(), false).await {
                Ok((local, _)) => return Ok(local),
                Err(error) if track.offline_only => return Err(error),
                Err(_) => {}
            }
        }
        if track.offline_only {
            return Err(AppError::NotFound);
        }
        let cache = self.state.settings().cache_media;
        if cache && !refresh {
            if let Ok(Some(url)) =
                crate::infra::media_cache::cached_url(&self.state, &track.url).await
            {
                return Ok(url);
            }
        }
        let reference = archive_links::reference(&track.url);
        let source = if archive_links::is_reference(&reference) && !track.post_id.is_empty() {
            let origin = archive_links::Origin {
                service: track.service.clone(),
                creator: track.creator_id.clone(),
                post: track.post_id.clone(),
                kind: track.media_kind.clone(),
            };
            archive_links::renew(&self.state, &reference, &origin, true, None)
                .await?
                .url
        } else {
            track.url.clone()
        };
        // HLS needs the playlist registration held by play_one.
        if url::Url::parse(&source).is_ok_and(|url| url.path().ends_with(".m3u8")) {
            return Ok(source);
        }
        Ok(self.resolve(&source, refresh, cache && !refresh).await?.url)
    }

    async fn drive(
        &self,
        key: &str,
        url: &str,
        session: &mut Session,
        rx: &mut mpsc::Receiver<Request>,
    ) -> AppResult<Exit> {
        let play = self.play_one(
            key,
            url,
            session.position,
            session.controls.volume,
            session.speed,
        );
        tokio::pin!(play);
        let mut configured = false;
        let mut preparing = tokio::task::JoinSet::<AppResult<String>>::new();
        let mut attempted = false;
        let mut artwork = None;
        let mut artwork_requested = false;
        loop {
            let remaining = (session.duration - session.position) / session.speed.max(0.25);
            let interval = if !configured && session.detached {
                10
            } else if !configured {
                100
            } else if session.controls.rate > 0. && remaining > 0. && remaining < 0.8 {
                50
            } else if session.detached {
                500
            } else {
                1100
            };
            let request = tokio::select! {
                result = &mut play => return result.map(Exit::Done),
                Some(result) = preparing.join_next(), if !preparing.is_empty() => {
                    if let Ok(Ok(url)) = result {
                        if session.controls.autoplay && self.state.media_server.owns_url(&url) {
                            session.prepared = Some((Instant::now(), url.clone()));
                            session.controls.next_audio = Some(url);
                        }
                    }
                    None
                }
                input = rx.recv() => Some(input.ok_or_else(|| AppError::Playback("Native queue replaced".into()))?),
                _ = tokio::time::sleep(Duration::from_millis(interval)) => None,
            };
            let mut reply = None;
            if let Some((input, tx)) = request {
                if session.detached && !input.background {
                    return Ok(Exit::Handoff);
                }
                if !session.detached && (input.queue.is_some() || !input.autoplay) {
                    preparing = tokio::task::JoinSet::new();
                    attempted = false;
                }
                session.accept(input);
                if !session.detached {
                    reply = Some(tx);
                }
            } else if !configured && session.queue.items.is_empty() {
                if session.last_ui.elapsed() > Duration::from_secs(15) {
                    return Err(AppError::Timeout);
                }
                continue;
            }
            if !artwork_requested {
                artwork_requested = true;
                if let Some(track) = session
                    .queue
                    .items
                    .get(session.queue.index)
                    .filter(|t| !t.offline_only)
                {
                    let cover = track.artwork.clone();
                    let state = self.state.clone();
                    artwork = cover.map(|url| {
                        tokio::spawn(async move {
                            let service = MediaService::new(state);
                            tokio::time::timeout(
                                Duration::from_secs(10),
                                service.card_artwork(&url),
                            )
                            .await
                            .ok()
                            .and_then(Result::ok)
                            .unwrap_or_default()
                        })
                    });
                }
            }
            if artwork.as_ref().is_some_and(|task| task.is_finished()) {
                if let Some(task) = artwork.take() {
                    session.controls.artwork = task.await.unwrap_or_default();
                }
            }
            let controls = session.controls.clone();
            let output = tokio::select! {
                result = &mut play => return result.map(Exit::Done),
                snapshot = native_playback::sync(key, controls) => snapshot?,
            };
            let Some(mut snapshot) = output else { continue };
            configured = true;
            session.controls.seek = None;
            session.controls.toggle_picture = false;
            session.controls.artwork = Vec::new();
            session.controls.next_audio = None;
            if let Some(playing) = snapshot.remote_playing {
                session.pending_play = Some(playing);
                session.controls.rate = if playing { session.speed } else { 0. };
            }
            snapshot.remote_playing = session.pending_play;
            if !snapshot.waiting {
                session.position = snapshot.position;
                session.duration = snapshot.duration;
            }
            // While WebKit sleeps the frontend cannot prepare the next track.
            // Start one bounded job and cancel it when this session changes.
            let left = (session.duration - session.position) / session.speed.max(0.25);
            if !attempted
                && session.background()
                && session.controls.autoplay
                && session.controls.rate > 0.
                && !snapshot.waiting
                && left > 0.
                && left <= 15.
            {
                if let Some(track) = session
                    .queue
                    .items
                    .get(session.queue.index + 1)
                    .filter(|t| {
                        t.media_kind == "audio" && (!session.save_data || t.local_path.is_some())
                    })
                {
                    attempted = true;
                    let mut next = track.clone();
                    // A missing download must not start a speculative network
                    // request while the user has data saving enabled.
                    next.offline_only |= session.save_data;
                    let service = MediaService::new(self.state.clone());
                    preparing.spawn(async move {
                        tokio::time::timeout(
                            Duration::from_secs(12),
                            service.queue_source(&next, false),
                        )
                        .await
                        .map_err(|_| AppError::Timeout)?
                    });
                }
            }
            if snapshot.skip != 0 && !session.queue.items.is_empty() {
                let index = session.queue.index;
                if snapshot.skip < 0 && index == 0 {
                    session.controls.seek = Some(0.);
                    snapshot.skip = 0;
                } else if snapshot.skip < 0 || index + 1 < session.queue.items.len() {
                    if session.background() || reply.is_none() {
                        return Ok(Exit::Skip(snapshot.skip));
                    }
                }
            }
            if let Some(tx) = reply {
                let _ = tx.send(Some(snapshot));
            }
        }
    }
}

enum Exit {
    Done(PlaybackResult),
    Skip(i8),
    Handoff,
}
