use super::*;
use std::ffi::{c_char, c_void, CString};
extern "C" {
    fn pawchive_native_play(
        id: *const c_char,
        source: *const c_char,
        position: f64,
        volume: f64,
        speed: f64,
        done: extern "C" fn(*mut c_void, i32, f64, f64),
        context: *mut c_void,
    );
    fn pawchive_native_sync(
        id: *const c_char,
        rate: f64,
        volume: f64,
        seek: f64,
        x: f64,
        y: f64,
        width: f64,
        height: f64,
        diagnostics: i32,
        toggle_picture: i32,
        title: *const c_char,
        artist: *const c_char,
        artwork: *const u8,
        length: usize,
        reply: extern "C" fn(*mut c_void, i32, f64, f64, f64, f64, f64, f64, f64, u32),
        context: *mut c_void,
    );
    fn pawchive_prepare_audio(id: *const c_char, source: *const c_char);
    fn pawchive_native_stop(id: *const c_char);
}

struct Session(CString);

impl Drop for Session {
    fn drop(&mut self) {
        // SAFETY: the bridge copies the string before dispatching.
        unsafe { pawchive_native_stop(self.0.as_ptr()) }
    }
}

extern "C" fn done(context: *mut c_void, reason: i32, position: f64, duration: f64) {
    // SAFETY: the bridge returns the boxed sender exactly once.
    let sender = unsafe { Box::from_raw(context.cast::<oneshot::Sender<PlaybackResult>>()) };
    let _ = sender.send(PlaybackResult {
        queue_index: None,
        playing: None,
        failure: match reason {
            3 => Some("seek"),
            4 => Some("frame"),
            5 => Some("buffer"),
            6 => Some("surface"),
            7 => Some("startup"),
            _ => None,
        },
        reason: match reason {
            0 => "closed",
            1 => "ended",
            _ => "failed",
        },
        position,
        duration,
    });
}

pub(crate) async fn play(
    id: &str,
    source: &str,
    position: f64,
    volume: f64,
    speed: f64,
) -> AppResult<PlaybackResult> {
    let invalid = |_| AppError::Validation("invalid native playback request".into());
    let session = Session(CString::new(id).map_err(invalid)?);
    let source = CString::new(source).map_err(invalid)?;
    let (sender, receiver) = oneshot::channel::<PlaybackResult>();
    // SAFETY: both strings are copied synchronously. The bridge owns the
    // sender until completion, including when the Rust future is cancelled.
    unsafe {
        pawchive_native_play(
            session.0.as_ptr(),
            source.as_ptr(),
            position.max(0.0),
            volume.clamp(0.0, 1.0),
            speed.clamp(0.25, 4.0),
            done,
            Box::into_raw(Box::new(sender)).cast(),
        );
    }
    receiver
        .await
        .map_err(|_| AppError::Playback("native playback closed unexpectedly".into()))
}

type Reply = oneshot::Sender<Option<Snapshot>>;

extern "C" fn snapshot(
    context: *mut c_void,
    status: i32,
    position: f64,
    duration: f64,
    buffered: f64,
    aspect: f64,
    width: f64,
    height: f64,
    bitrate: f64,
    codec: u32,
) {
    // SAFETY: every sync request has exactly one reply on the main queue.
    let sender = unsafe { Box::from_raw(context.cast::<Reply>()) };
    let _ = sender.send(
        (status != 0).then_some(Snapshot {
            skip: if status & 256 != 0 {
                1
            } else if status & 512 != 0 {
                -1
            } else {
                0
            },
            remote_playing: (status & 64 != 0).then_some(status & 128 != 0),
            waiting: status & 1 != 0,
            picture_available: status & 4 != 0,
            picture_failed: status & 8 != 0,
            picture_playing: (status & 16 != 0).then_some(status & 32 == 0),
            position,
            duration,
            buffered,
            aspect,
            width: width.round() as u32,
            height: height.round() as u32,
            bitrate: bitrate as u64,
            codec: std::str::from_utf8(&codec.to_be_bytes())
                .ok()
                .filter(|name| name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b' '))
                .map(|name| name.trim().to_owned()),
        }),
    );
}

pub(crate) async fn sync(id: &str, controls: Controls) -> AppResult<Option<Snapshot>> {
    let id = CString::new(id).map_err(|_| AppError::Validation("invalid session".into()))?;
    let [x, y, w, h] = controls.rect;
    if controls.rect.iter().any(|v| v.abs() > 65536.) || w < 0. || h < 0. {
        return Err(AppError::Validation("invalid player bounds".into()));
    }
    let (sender, receiver) = oneshot::channel::<Option<Snapshot>>();
    #[cfg(target_os = "ios")]
    let metadata =
        [controls.title, controls.artist].map(|value| value.and_then(|s| CString::new(s).ok()));
    #[cfg(not(target_os = "ios"))]
    let metadata: [Option<CString>; 2] = [None, None];
    let [title, artist] = metadata
        .each_ref()
        .map(|s| s.as_ref().map_or(std::ptr::null(), |v| v.as_ptr()));
    #[cfg(target_os = "ios")]
    let artwork = controls.artwork.as_slice();
    #[cfg(not(target_os = "ios"))]
    let artwork: &[u8] = &[];
    if let Some(url) = controls.next_audio.and_then(|s| CString::new(s).ok()) {
        // SAFETY: both strings are copied before dispatch to the main queue.
        unsafe { pawchive_prepare_audio(id.as_ptr(), url.as_ptr()) };
    }
    // SAFETY: the bridge copies the strings synchronously and owns the reply.
    unsafe {
        pawchive_native_sync(
            id.as_ptr(),
            controls.rate.clamp(0., 4.),
            controls.volume.clamp(0., 1.),
            controls.seek.map_or(-1., |v| v.clamp(0., 1e10)),
            x,
            y,
            w,
            h,
            controls.diagnostics.into(),
            controls.toggle_picture.into(),
            title,
            artist,
            artwork.as_ptr(),
            artwork.len(),
            snapshot,
            Box::into_raw(Box::new(sender)).cast(),
        );
    }
    receiver
        .await
        .map_err(|_| AppError::Playback("native controls disconnected".into()))
}
