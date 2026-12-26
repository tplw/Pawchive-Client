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
