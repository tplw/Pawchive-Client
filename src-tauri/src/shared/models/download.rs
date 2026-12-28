use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DownloadRecord {
    pub id: String,
    pub url: String,
    pub file_path: String,
    pub file_name: String,
    pub media_kind: String,
    pub title: String,
    pub creator_name: String,
    pub service: String,
    pub creator_id: String,
    pub post_id: String,
    pub playlist_id: Option<i64>,
    pub thumbnail_url: Option<String>,
    pub total_bytes: Option<i64>,
    pub downloaded_bytes: i64,
    pub status: String,
    pub error: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CreatorDownloadRequest {
    pub service: String,
    pub creator_id: String,
    #[serde(default)]
    pub post_ids: Vec<String>,
    #[serde(default)]
    pub media_kinds: Vec<String>,
    #[serde(default)]
    pub skip_existing: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CreatorDownloadResult {
    pub posts: u64,
    pub queued: u64,
    pub skipped: u64,
    pub locked: u64,
    pub failed: u64,
    pub folder: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DownloadRequest {
    pub url: String,
    #[serde(default)]
    pub file_name: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub creator_name: String,
    #[serde(default)]
    pub service: String,
    #[serde(default)]
    pub creator_id: String,
    #[serde(default)]
    pub post_id: String,
    #[serde(default)]
    pub playlist_id: Option<i64>,
    #[serde(default)]
    pub thumbnail_url: Option<String>,
    #[serde(default)]
    pub media_kind: String,
    /// Optional subdirectory below the download root. Creator batches use a
    /// sanitized creator name here.
    #[serde(default)]
    pub folder: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadFilter {
    pub search: String,
    pub status: String,
    pub media: String,
    pub sort: String,
    pub offset: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FileHealth {
    Missing,
    Incomplete,
    Changed,
    Disconnected,
    Inaccessible,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadRow {
    #[serde(flatten)]
    pub record: DownloadRecord,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_health: Option<FileHealth>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub needs_verification: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub duplicate: bool,
}

#[derive(Serialize)]
pub struct DownloadPage {
    pub items: Vec<DownloadRow>,
    pub counts: std::collections::BTreeMap<String, u32>,
    pub total: u32,
}

impl DownloadRecord {
    pub(crate) fn expected_bytes(&self) -> Option<i64> {
        self.total_bytes
            .filter(|n| *n > 0)
            .or_else(|| (self.downloaded_bytes > 0).then_some(self.downloaded_bytes))
    }
}
