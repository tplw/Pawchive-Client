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
        reply: extern "C" fn(*mut c_void, i32, f64, f64, f64, f64, f64, f64, f64, u32),
        context: *mut c_void,
    );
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
    // SAFETY: the bridge copies the id synchronously and owns the reply.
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
            snapshot,
            Box::into_raw(Box::new(sender)).cast(),
        );
    }
    receiver
        .await
        .map_err(|_| AppError::Playback("native controls disconnected".into()))
}

pub(super) async fn tracks(id: &str, kind: i32, index: i32) -> Option<Vec<PlayerTrack>> {
    extern "C" {
        fn pawchive_tracks(
            id: *const c_char,
            kind: i32,
            index: i32,
            reply: extern "C" fn(*mut c_void, *const c_char),
            context: *mut c_void,
        );
    }
    type TrackReply = oneshot::Sender<Option<Vec<PlayerTrack>>>;
    extern "C" fn reply(context: *mut c_void, json: *const c_char) {
        // SAFETY: exactly one callback owns the sender. The borrowed UTF-8
        // string is valid until the callback returns.
        let tx = unsafe { Box::from_raw(context.cast::<TrackReply>()) };
        let tracks = if json.is_null() {
            None
        } else {
            serde_json::from_slice(unsafe { std::ffi::CStr::from_ptr(json) }.to_bytes()).ok()
        };
        let _ = tx.send(tracks);
    }
    let key = CString::new(id).ok()?;
    let (tx, rx) = oneshot::channel();
    // SAFETY: the bridge copies the key and completes the sender exactly once.
    unsafe {
        pawchive_tracks(
            key.as_ptr(),
            kind,
            index,
            reply,
            Box::into_raw(Box::new(tx)).cast(),
        )
    };
    rx.await.ok().flatten()
}

pub(super) async fn preview(id: &str) -> Option<String> {
    extern "C" {
        fn pawchive_preview(
            id: *const c_char,
            reply: extern "C" fn(*mut c_void, *const c_char),
            context: *mut c_void,
        );
    }
    type Reply = oneshot::Sender<Option<String>>;
    extern "C" fn reply(context: *mut c_void, data: *const c_char) {
        // SAFETY: exactly one callback owns the sender and borrows the string.
        let sender = unsafe { Box::from_raw(context.cast::<Reply>()) };
        let image = (!data.is_null()).then(|| {
            unsafe { std::ffi::CStr::from_ptr(data) }
                .to_string_lossy()
                .into_owned()
        });
        let _ = sender.send(image);
    }
    let key = CString::new(id).ok()?;
    let (tx, rx) = oneshot::channel::<Option<String>>();
    // SAFETY: the bridge copies the key synchronously and replies once.
    unsafe { pawchive_preview(key.as_ptr(), reply, Box::into_raw(Box::new(tx)).cast()) };
    rx.await.ok().flatten()
}
