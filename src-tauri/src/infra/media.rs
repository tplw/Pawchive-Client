use crate::shared::config::PawchiveConfig;
use crate::shared::error::{AppError, AppResult};
use crate::shared::security::validate_media_remote_url;
use reqwest::header::HeaderMap;
use std::path::Path;

/// Parse `Content-Range: bytes start-end/total`.
pub(crate) fn content_range(headers: &HeaderMap) -> Option<(u64, u64, u64)> {
    let value = headers.get(reqwest::header::CONTENT_RANGE)?.to_str().ok()?;
    let value = value.trim().strip_prefix("bytes ")?;
    let (range, total) = value.split_once('/')?;
    let (start, end) = range.split_once('-')?;
    let start = start.trim().parse().ok()?;
    let end = end.trim().parse().ok()?;
    let total = total.trim().parse().ok()?;
    if start > end || end >= total {
        return None;
    }
    Some((start, end, total))
}

pub(crate) fn content_range_total(headers: &HeaderMap) -> Option<u64> {
    content_range(headers).map(|(_, _, total)| total)
}

/// A provider login/error page must never be saved or proxied as media.
pub(crate) fn is_html_content_type(headers: &HeaderMap) -> bool {
    headers
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(|value| value.split(';').next().unwrap_or_default().trim())
        .is_some_and(|value| {
            value.eq_ignore_ascii_case("text/html")
                || value.eq_ignore_ascii_case("application/xhtml+xml")
        })
}

/// The player calls this before handing a media URL to the webview. Pawchive
/// paths and public HTTPS media providers are both supported.
pub fn validate_media_url(_cfg: &PawchiveConfig, raw: &str) -> AppResult<url::Url> {
    validate_media_remote_url(raw)
}

/// Read a user-selected subtitle file. SRT is converted to WebVTT so the
/// webview can render it without a third-party library.
pub fn read_subtitle(path: &str) -> AppResult<String> {
    let path = Path::new(path);
    let ext = path
        .extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    if !matches!(ext.as_str(), "vtt" | "srt") {
        return Err(AppError::Playback(
            "only .srt and .vtt subtitle files are supported".into(),
        ));
    }
    let metadata = std::fs::metadata(path)
        .map_err(|e| AppError::Io(format!("could not read subtitle file: {e}")))?;
    if metadata.len() > 5 * 1024 * 1024 {
        return Err(AppError::Playback("subtitle file is too large".into()));
    }
    let text = std::fs::read_to_string(path)
        .map_err(|e| AppError::Io(format!("could not read subtitle file: {e}")))?;
    if ext == "srt" {
        Ok(srt_to_vtt(&text))
    } else {
        Ok(text)
    }
}

pub fn srt_to_vtt(input: &str) -> String {
    let normalized = input.replace("\r\n", "\n").replace('\r', "\n");
    let mut out = String::from("WEBVTT\n\n");
    let mut pending_blank = false;
    for line in normalized.lines() {
        let trimmed = line.trim();
        // Drop numeric cue counters that SRT uses between cues.
        if !trimmed.is_empty() && trimmed.chars().all(|c| c.is_ascii_digit()) {
            continue;
        }
        if trimmed.is_empty() {
            if !pending_blank {
                out.push('\n');
                pending_blank = true;
            }
            continue;
        }
        pending_blank = false;
        let converted = if trimmed.contains("-->") {
            trimmed.replace(',', ".")
        } else {
            trimmed.to_string()
        };
        out.push_str(&converted);
        out.push('\n');
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_and_bounds_content_range_headers() {
        let mut headers = HeaderMap::new();
        headers.insert(
            reqwest::header::CONTENT_RANGE,
            "bytes 0-9/10".parse().unwrap(),
        );
        assert_eq!(content_range(&headers), Some((0, 9, 10)));
        assert_eq!(content_range_total(&headers), Some(10));

        headers.insert(
            reqwest::header::CONTENT_RANGE,
            "bytes 0-4/10".parse().unwrap(),
        );
        assert_eq!(content_range(&headers), Some((0, 4, 10)));
        assert_eq!(content_range_total(&headers), Some(10));
    }

    #[test]
    fn rejects_invalid_content_ranges() {
        let mut headers = HeaderMap::new();
        headers.insert(
            reqwest::header::CONTENT_RANGE,
            "bytes 5-4/10".parse().unwrap(),
        );
        assert_eq!(content_range(&headers), None);
        headers.insert(
            reqwest::header::CONTENT_RANGE,
            "bytes 0-10/10".parse().unwrap(),
        );
        assert_eq!(content_range(&headers), None);
    }

    #[test]
    fn detects_html_error_pages() {
        let mut headers = HeaderMap::new();
        headers.insert(
            reqwest::header::CONTENT_TYPE,
            "text/html; charset=utf-8".parse().unwrap(),
        );
        assert!(is_html_content_type(&headers));
        headers.insert(reqwest::header::CONTENT_TYPE, "video/mp4".parse().unwrap());
        assert!(!is_html_content_type(&headers));
    }

    #[test]
    fn converts_srt_to_vtt() {
        let srt = "1\n00:00:01,000 --> 00:00:02,500\nHello, world\n\n2\n00:00:03,000 --> 00:00:04,000\nSecond line\n";
        let vtt = srt_to_vtt(srt);
        assert!(vtt.starts_with("WEBVTT"));
        assert!(vtt.contains("00:00:01.000 --> 00:00:02.500"));
        assert!(vtt.contains("Hello, world"));
        assert!(!vtt.contains("\n1\n"));
    }

    #[test]
    fn rejects_media_from_foreign_hosts() {
        let cfg = PawchiveConfig::default();
        assert!(validate_media_url(&cfg, "https://file.pawchive.pw/data/a/b.mp4").is_ok());
        assert!(validate_media_url(&cfg, "https://cdn.example.com/a.mp4").is_ok());
        assert!(validate_media_url(&cfg, "http://file.pawchive.pw/a.mp4").is_err());
        assert!(validate_media_url(&cfg, "https://127.0.0.1/a.mp4").is_err());
    }
}
