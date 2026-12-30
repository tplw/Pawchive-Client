use crate::shared::error::{AppError, AppResult};

use tokio::sync::oneshot;

#[derive(serde::Serialize)]
pub(crate) struct PlaybackResult {
    #[serde(rename = "queueIndex", skip_serializing_if = "Option::is_none")]
    pub queue_index: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub playing: Option<bool>,
    pub reason: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failure: Option<&'static str>,
    pub position: f64,
    pub duration: f64,
}

#[cfg(mobile)]
#[derive(serde::Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct QueueTrack {
    #[serde(default)]
    pub service: String,
    #[serde(default)]
    pub creator_id: String,
    #[serde(default)]
    pub post_id: String,
    #[serde(default)]
    pub media_kind: String,
    pub title: String,
    pub creator_name: String,
    pub artwork: Option<String>,
    pub local_path: Option<String>,
    #[serde(default)]
    pub offline_only: bool,
    pub url: String,
    pub progress_key: String,
}

#[cfg(mobile)]
#[derive(serde::Deserialize, Clone)]
pub(crate) struct NativeQueue {
    pub index: usize,
    pub items: Vec<QueueTrack>,
}

#[derive(serde::Deserialize, Clone, Default)]
pub(crate) struct Controls {
    #[cfg(any(mobile, target_vendor = "apple"))]
    #[serde(rename = "nextAudio")]
    pub next_audio: Option<String>,
    #[cfg(mobile)]
    #[serde(rename = "saveData")]
    pub save_data: Option<bool>,
    #[cfg(mobile)]
    pub queue: Option<NativeQueue>,
    #[cfg(mobile)]
    #[serde(default)]
    pub background: bool,
    #[cfg(mobile)]
    #[serde(default)]
    pub autoplay: bool,
    #[cfg(mobile)]
    #[serde(skip)]
    pub artwork: Vec<u8>,
    #[cfg(any(target_os = "ios", target_os = "android"))]
    pub title: Option<String>,
    #[cfg(any(target_os = "ios", target_os = "android"))]
    pub artist: Option<String>,
    pub rate: f64,
    pub volume: f64,
    pub seek: Option<f64>,
    pub rect: [f64; 4],
    #[serde(default)]
    pub diagnostics: bool,
    #[serde(default, rename = "togglePicture")]
    pub toggle_picture: bool,
}

fn is_zero(value: &i8) -> bool {
    *value == 0
}

#[derive(serde::Serialize)]
pub(crate) struct Snapshot {
    #[serde(skip_serializing_if = "is_zero")]
    pub skip: i8,
    #[serde(rename = "remotePlaying", skip_serializing_if = "Option::is_none")]
    pub remote_playing: Option<bool>,
    pub waiting: bool,
    #[serde(rename = "pictureAvailable")]
    picture_available: bool,
    #[serde(rename = "pictureFailed")]
    picture_failed: bool,
    #[serde(rename = "picturePlaying")]
    picture_playing: Option<bool>,
    pub position: f64,
    pub duration: f64,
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
