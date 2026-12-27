use crate::shared::config::PawchiveConfig;
use crate::shared::error::{AppError, AppResult};
use crate::shared::security::validate_media_remote_url;
use reqwest::header::HeaderMap;
use std::path::Path;

/// Media reads share connection pools and guard both DNS and redirects.
/// Each streaming loop enforces an idle timeout, never a total body timeout.
pub(crate) fn streaming_client(cfg: &PawchiveConfig) -> AppResult<reqwest::Client> {
    reqwest::Client::builder()
        .user_agent(&cfg.user_agent)
        .connect_timeout(std::time::Duration::from_secs(20))
        .tcp_nodelay(true)
        .http2_adaptive_window(true)
        .pool_max_idle_per_host(8)
        .cookie_store(true)
        .dns_resolver(std::sync::Arc::new(
            crate::shared::security::PublicDnsResolver,
        ))
        .redirect(crate::shared::security::media_redirect_policy())
        .build()
        .map_err(|e| {
            crate::shared::error::AppError::Internal(format!("could not build media client: {e}"))
        })
}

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

/// Only a strong entity tag can authorize cross-session block reuse.
pub(crate) fn strong_etag(headers: &HeaderMap) -> Option<&reqwest::header::HeaderValue> {
    headers.get(reqwest::header::ETAG).filter(|tag| {
        let bytes = tag.as_bytes();
        bytes.len() >= 2
            && bytes.starts_with(b"\"")
            && bytes.ends_with(b"\"")
            && bytes[1..bytes.len() - 1]
                .iter()
                .all(|&b| b != b'"' && b > 32 && b != 127)
    })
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

fn artwork_url(cfg: &PawchiveConfig, raw: &str) -> AppResult<url::Url> {
    let url = validate_media_remote_url(raw)?;
    if url.query().is_some()
        || url.fragment().is_some()
        || !(["icons", "banners"].iter().any(|kind| {
            url.as_str()
                .starts_with(&format!("{}/{kind}/", cfg.static_base))
        }) || url
            .as_str()
            .starts_with(&format!("{}/thumbnail/data/", cfg.image_base)))
    {
        return Err(AppError::UnsafeUrl(
            "expected public archive artwork".into(),
        ));
    }
    Ok(url)
}

pub(crate) async fn card_artwork(
    cfg: &PawchiveConfig,
    client: &reqwest::Client,
    raw: &str,
) -> AppResult<Vec<u8>> {
    const MAX: usize = 2 * 1024 * 1024;
    let url = artwork_url(cfg, raw)?;
    let mut response = client
        .get(url)
        .header(reqwest::header::REFERER, "https://pawchive.pw/")
        .timeout(std::time::Duration::from_secs(8))
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|_| AppError::NotFound)?;
    artwork_url(cfg, response.url().as_str())?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| AppError::NotFound)? {
        if bytes.len() + chunk.len() > MAX {
            return Err(AppError::NotFound);
        }
        bytes.extend_from_slice(&chunk);
    }
    let size = imagesize::blob_size(&bytes).map_err(|_| AppError::NotFound)?;
    if size.width.saturating_mul(size.height) > 12_000_000 {
        return Err(AppError::NotFound);
    }
    Ok(bytes)
}

#[test]
fn artwork_only_accepts_unsigned_archive_paths() {
    let cfg = PawchiveConfig::default();
    assert!(artwork_url(&cfg, "https://pawchive.pw/icons/patreon/42").is_ok());
    assert!(artwork_url(&cfg, "https://img.pawchive.pw/thumbnail/data/a.jpg").is_ok());
    for bad in [
        "https://pawchive.pw/icons/a?sig=x",
        "https://pawchive.pw/banners/a#x",
        "https://example.org/icons/a",
        "https://pawchive.pw/icons/../account",
    ] {
        assert!(artwork_url(&cfg, bad).is_err());
    }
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
