use crate::shared::error::{AppError, AppResult};
use std::ffi::{c_char, c_void, CString};
use tokio::sync::oneshot;

#[derive(serde::Serialize)]
pub(crate) struct PlaybackResult {
    pub reason: &'static str,
    pub position: f64,
    pub duration: f64,
}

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
