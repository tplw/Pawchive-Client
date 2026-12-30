#[cfg(target_os = "android")]
use super::android as driver;
#[cfg(not(target_os = "android"))]
use super::desktop as driver;
use super::*;
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Mutex,
};
use std::time::{Duration, Instant};
use tokio::sync::mpsc;

type Request = (Controls, oneshot::Sender<Option<Snapshot>>);
static ACTIVE: Mutex<Option<(String, mpsc::Sender<Request>)>> = Mutex::new(None);
static NEXT: AtomicU64 = AtomicU64::new(1);

struct Session(u64);
impl Drop for Session {
    fn drop(&mut self) {
        driver::stop(self.0);
        if let Ok(mut active) = ACTIVE.lock() {
            *active = None;
        }
    }
}

fn disconnected() -> AppError {
    AppError::Playback("Native player unavailable".into())
}

pub(crate) async fn sync(id: &str, controls: Controls) -> AppResult<Option<Snapshot>> {
    if controls.rect.iter().any(|v| v.abs() > 65536.)
        || controls.rect[2] < 0.
        || controls.rect[3] < 0.
    {
        return Err(AppError::Validation("invalid player bounds".into()));
    }
    let sender = ACTIVE
        .lock()
        .map_err(|_| disconnected())?
        .as_ref()
        .filter(|(key, _)| key == id)
        .map(|(_, tx)| tx.clone());
    let Some(sender) = sender else {
        return Ok(None);
    };
    let (tx, rx) = oneshot::channel();
    sender
        .try_send((controls, tx))
        .map_err(|_| disconnected())?;
    Ok(rx.await.unwrap_or(None))
}

// The first layout supplies the surface and the latest playback intent.
// One task owns the session, including cancellation during startup.
pub(crate) async fn play(
    id: &str,
    source: &str,
    position: f64,
    _volume: f64,
    _speed: f64,
) -> AppResult<PlaybackResult> {
    let (tx, mut rx) = mpsc::channel(2);
    {
        let mut active = ACTIVE.lock().map_err(|_| disconnected())?;
        if active.is_some() {
            return Err(disconnected());
        }
        *active = Some((id.into(), tx));
    }
    let session = Session(NEXT.fetch_add(1, Ordering::Relaxed));
    let mut initial = Some(source.to_owned());
    let mut progress = position;
    let mut paused = false;
    let mut advanced = Instant::now();
    loop {
        let next = if initial.is_some() {
            tokio::time::timeout(Duration::from_secs(15), rx.recv())
                .await
                .map_err(|_| disconnected())?
        } else {
            rx.recv().await
        };
        let (c, reply) = next.ok_or_else(disconnected)?;
        let [x, y, w, h] = c.rect;
        // With either WebKitGTK software override, a decoded frame can
        // remain behind an opaque page even as GStreamer's clock advances.
        // Let Automatic use WebView before playback or progress starts.
        #[cfg(target_os = "linux")]
        if initial.is_some()
            && w > 0.
            && [
                "WEBKIT_DISABLE_DMABUF_RENDERER",
                "WEBKIT_DISABLE_COMPOSITING_MODE",
            ]
            .iter()
            .any(|name| std::env::var_os(name).is_some_and(|value| value == "1"))
        {
            return Ok(PlaybackResult {
                queue_index: None,
                playing: None,
                reason: "failed",
                failure: Some("surface"),
                position,
                duration: 0.,
            });
        }
        let seek = c
            .seek
            .or(initial.as_ref().map(|_| position))
            .map_or(-1., |v| v.clamp(0., 1e10));
        let rate = c.rate.clamp(0., 4.);
        let args = [
            rate,
            c.volume.clamp(0., 1.),
            seek,
            x,
            y,
            w,
            h,
            f64::from(c.toggle_picture),
            f64::from(c.diagnostics),
        ];
        #[cfg(target_os = "android")]
        let update = driver::update(
            session.0,
            initial.take(),
            args,
            c.title,
            c.artist,
            c.artwork,
            c.next_audio,
        );
        #[cfg(not(target_os = "android"))]
        let update = driver::update(session.0, initial.take(), args);
        let result = tokio::time::timeout(Duration::from_secs(8), update)
            .await
            .map_err(|_| disconnected())?
            .ok_or_else(disconnected)?;
        let [status, time, duration, buffered, width, height, picture] = result;
        if !result.iter().all(|v| v.is_finite()) || status < 0. {
            return Err(disconnected());
        }
        // Android adds 4 for a remote pause or 8 for a remote resume.
        let skip = match status as u32 & 48 {
            16 => 1,
            32 => -1,
            _ => 0,
        };
        let remote_playing = (status as u32 & 12 != 0).then_some(status as u32 & 8 != 0);
        let status = status % 4.;
        if status == 3. {
            return Ok(PlaybackResult {
                queue_index: None,
                playing: None,
                reason: "ended",
                failure: None,
                position: time,
                duration,
            });
        }
        // A paused player may have gone minutes without a poll.
        if paused || rate == 0. || seek >= 0. || (status == 2. && time != progress) {
            advanced = Instant::now();
            progress = time;
        }
        paused = rate == 0.;
        if advanced.elapsed() > Duration::from_secs(20) {
            return Err(disconnected());
        }
        let _ = reply.send(Some(Snapshot {
            skip,
            remote_playing,
            waiting: status != 2.,
            position: time,
            duration,
            buffered,
            aspect: if height > 0. { width / height } else { 0. },
            width: width as u32,
            height: height as u32,
            bitrate: 0,
            codec: None,
            picture_available: picture > 0.,
            picture_failed: picture < 0.,
            picture_playing: None,
        }));
    }
}
