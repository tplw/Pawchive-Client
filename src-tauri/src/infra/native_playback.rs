use crate::shared::error::{AppError, AppResult};

use tokio::sync::oneshot;

#[derive(serde::Serialize)]
pub(crate) struct PlaybackResult {
    pub reason: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failure: Option<&'static str>,
    pub position: f64,
    pub duration: f64,
}

#[derive(serde::Deserialize)]
pub(crate) struct Controls {
    #[cfg(any(target_os = "ios", target_os = "android"))]
    title: Option<String>,
    #[cfg(any(target_os = "ios", target_os = "android"))]
    artist: Option<String>,
    rate: f64,
    volume: f64,
    seek: Option<f64>,
    rect: [f64; 4],
    #[serde(default)]
    diagnostics: bool,
    #[serde(default, rename = "togglePicture")]
    toggle_picture: bool,
}

#[derive(serde::Serialize)]
pub(crate) struct Snapshot {
    #[serde(rename = "remotePlaying", skip_serializing_if = "Option::is_none")]
    remote_playing: Option<bool>,
    waiting: bool,
    #[serde(rename = "pictureAvailable")]
    picture_available: bool,
    #[serde(rename = "pictureFailed")]
    picture_failed: bool,
    #[serde(rename = "picturePlaying")]
    picture_playing: Option<bool>,
    position: f64,
    duration: f64,
    buffered: f64,
    aspect: f64,
    width: u32,
    height: u32,
    bitrate: u64,
    codec: Option<String>,
}

#[cfg(target_vendor = "apple")]
mod apple;
#[cfg(target_vendor = "apple")]
pub(crate) use apple::{play, sync};
#[cfg(not(target_vendor = "apple"))]
mod platform;
#[cfg(not(target_vendor = "apple"))]
pub(crate) use platform::{play, sync};
#[cfg(target_os = "android")]
mod android;
#[cfg(any(target_os = "linux", windows))]
pub(crate) mod desktop;
