use std::{
    ffi::{c_char, c_void, CString},
    sync::OnceLock,
};
use tauri::{AppHandle, Manager};

static APP: OnceLock<AppHandle> = OnceLock::new();
pub(crate) fn init(app: AppHandle) {
    let _ = APP.set(app);
}

extern "C" {
    fn paw_update(
        id: u64,
        host: *mut c_void,
        url: *const c_char,
        args: *const f64,
        out: *mut f64,
    ) -> i32;
    fn paw_stop(id: u64);
}

pub(super) async fn update(id: u64, source: Option<String>, args: [f64; 9]) -> Option<[f64; 7]> {
    let app = APP.get()?;
    let url = source.map(CString::new).transpose().ok()?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        #[cfg(windows)]
        let host = match app.get_webview_window("main").and_then(|w| w.hwnd().ok()) {
            Some(handle) => handle.0 as *mut c_void,
            None => return,
        };
        #[cfg(not(windows))]
        let host = std::ptr::null_mut();
        if url.is_some() {
            let Some(web) = app.get_webview_window("main") else {
                return;
            };
            if web
                .as_ref()
                .set_background_color(Some(tauri::webview::Color(0, 0, 0, 0)))
                .is_err()
            {
                return;
            }
        }
        let mut out = [0.; 7];
        // SAFETY: synchronous UI-thread call, both arrays live until return.
        let ok = unsafe {
            paw_update(
                id,
                host,
                url.as_ref().map_or(std::ptr::null(), |s| s.as_ptr()),
                args.as_ptr(),
                out.as_mut_ptr(),
            )
        };
        let _ = tx.send((ok != 0).then_some(out));
    })
    .ok()?;
    rx.await.ok().flatten()
}
pub(super) fn stop(id: u64) {
    if let Some(app) = APP.get() {
        let _ = app.run_on_main_thread(move || {
            // SAFETY: UI-thread teardown checks the owning session.
            unsafe { paw_stop(id) };
            if let Some(web) = app.get_webview_window("main") {
                let _ = web
                    .as_ref()
                    .set_background_color(Some(tauri::webview::Color(23, 25, 26, 255)));
            }
        });
    }
}

pub(super) async fn tracks(id: u64, kind: i32, index: i32) -> Option<Vec<super::PlayerTrack>> {
    extern "C" {
        fn paw_tracks(
            id: u64,
            kind: i32,
            index: i32,
            add: extern "C" fn(*mut c_void, i32, i32, *const c_char, i32),
            context: *mut c_void,
        ) -> i32;
    }
    extern "C" fn add(
        context: *mut c_void,
        kind: i32,
        index: i32,
        label: *const c_char,
        enabled: i32,
    ) {
        // SAFETY: the driver calls add synchronously on the UI thread with
        // a NUL-terminated label and the original output vector pointer.
        let tracks = unsafe { &mut *context.cast::<Vec<super::PlayerTrack>>() };
        let label = unsafe { std::ffi::CStr::from_ptr(label) }
            .to_string_lossy()
            .into_owned();
        tracks.push(super::PlayerTrack {
            kind: if kind == 0 {
                super::TrackKind::Audio
            } else {
                super::TrackKind::Subtitle
            },
            index,
            label,
            selected: enabled != 0,
        });
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    APP.get()?
        .run_on_main_thread(move || {
            let mut result = Vec::new();
            // SAFETY: the driver only accesses context during this call.
            let ok =
                unsafe { paw_tracks(id, kind, index, add, std::ptr::from_mut(&mut result).cast()) };
            let _ = tx.send((ok != 0).then_some(result));
        })
        .ok()?;
    rx.await.ok().flatten()
}

// MFPlay draws directly into an HWND and exposes no decoded pixel buffer.
#[cfg(windows)]
pub(super) async fn preview(_: u64) -> Option<String> {
    None
}

#[cfg(target_os = "linux")]
pub(super) async fn preview(id: u64) -> Option<String> {
    extern "C" {
        fn paw_preview(
            id: u64,
            copy: extern "C" fn(*mut c_void, *const u8, usize),
            ctx: *mut c_void,
        );
    }
    extern "C" fn copy(ctx: *mut c_void, bytes: *const u8, len: usize) {
        use base64::Engine;
        if !bytes.is_null() && len > 0 && len <= 128 * 1024 {
            // SAFETY: the driver calls synchronously with a valid JPEG and the caller's slot.
            unsafe {
                *ctx.cast::<Option<String>>() = Some(
                    base64::engine::general_purpose::STANDARD
                        .encode(std::slice::from_raw_parts(bytes, len)),
                );
            }
        }
    }
    let (tx, rx) = tokio::sync::oneshot::channel::<Option<String>>();
    APP.get()?
        .run_on_main_thread(move || {
            let mut result = None;
            // SAFETY: the driver only accesses result during this call.
            unsafe {
                paw_preview(id, copy, std::ptr::from_mut(&mut result).cast());
            }
            let _ = tx.send(result);
        })
        .ok()?;
    rx.await.ok().flatten()
}
