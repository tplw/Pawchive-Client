// Only open the native UI. Passcode entry, verification and lifecycle
// protection stay on the device and never take a round trip through JS.
use crate::shared::error::{AppError, AppResult};

#[cfg(target_os = "ios")]
pub(crate) fn ios(webview: &tauri::Webview, settings: bool) -> AppResult<()> {
    webview
        .with_webview(move |view| {
            extern "C" {
                fn pawchive_app_lock(controller: *mut std::ffi::c_void, settings: bool);
            }
            // SAFETY: Tauri supplies a live UIViewController on the main thread.
            unsafe { pawchive_app_lock(view.view_controller(), settings) };
        })
        .map_err(|error| AppError::Internal(error.to_string()))
}

pub(crate) fn open(webview: &tauri::Webview) -> AppResult<()> {
    #[cfg(target_os = "ios")]
    return ios(webview, true);
    #[cfg(target_os = "android")]
    webview
        .with_webview(|view| {
            view.jni_handle().exec(|env, activity, _| {
                if env
                    .call_method(activity, "openAppLock", "()V", &[])
                    .is_err()
                {
                    let _ = env.exception_clear();
                    tracing::warn!("Could not open app lock");
                }
            });
        })
        .map_err(|error| AppError::Internal(error.to_string()))
}
