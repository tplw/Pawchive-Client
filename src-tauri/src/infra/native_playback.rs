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

#[derive(Clone, Copy, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum TrackKind {
    Audio,
    Subtitle,
}

#[derive(serde::Deserialize)]
pub(crate) struct TrackChoice {
    kind: TrackKind,
    index: i32,
}

#[derive(serde::Serialize, serde::Deserialize)]
pub(crate) struct PlayerTrack {
    kind: TrackKind,
    index: i32,
    label: String,
    selected: bool,
}

/// A best-effort JPEG of a frame already presented by the active decoder.
pub(crate) async fn preview(id: &str) -> Option<String> {
    #[cfg(target_vendor = "apple")]
    let request = apple::preview(id);
    #[cfg(not(target_vendor = "apple"))]
    let request = platform::preview(id);
    tokio::time::timeout(std::time::Duration::from_secs(2), request)
        .await
        .ok()
        .flatten()
}

pub(crate) async fn tracks(id: &str, choice: Option<TrackChoice>) -> AppResult<Vec<PlayerTrack>> {
    let (kind, index) = match choice {
        None => (-1, -2),
        Some(TrackChoice {
            kind: TrackKind::Audio,
            index: i @ 0..=255,
        }) => (0, i),
        Some(TrackChoice {
            kind: TrackKind::Subtitle,
            index: i @ -1..=255,
        }) => (1, i),
        _ => return Err(AppError::Validation("Invalid playback track".into())),
    };
    #[cfg(target_vendor = "apple")]
    let request = apple::tracks(id, kind, index);
    #[cfg(not(target_vendor = "apple"))]
    let request = platform::tracks(id, kind, index);
    tokio::time::timeout(std::time::Duration::from_secs(8), request)
        .await
        .ok()
        .flatten()
        .ok_or_else(|| AppError::Playback("Playback track unavailable".into()))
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
