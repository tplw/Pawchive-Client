use crate::shared::error::{AppError, AppResult};

pub(crate) fn set_media_rotation(webview: &tauri::Webview, allowed: bool) -> AppResult<()> {
    webview
        .with_webview(move |view| {
            #[cfg(target_os = "ios")]
            {
                extern "C" {
                    fn pawchive_media_rotation(controller: *mut std::ffi::c_void, allowed: bool);
                }
                // SAFETY: Tauri supplies its live UIViewController on the main thread.
                unsafe { pawchive_media_rotation(view.view_controller(), allowed) };
            }
            #[cfg(target_os = "android")]
            view.jni_handle().exec(move |env, activity, _| {
                let args = [jni::objects::JValue::Bool(allowed.into())];
                if env
                    .call_method(activity, "setMediaRotation", "(Z)V", &args)
                    .is_err()
                {
                    let _ = env.exception_clear();
                    tracing::warn!("Could not update phone rotation");
                }
            });
        })
        .map_err(|error| AppError::Internal(error.to_string()))
}
