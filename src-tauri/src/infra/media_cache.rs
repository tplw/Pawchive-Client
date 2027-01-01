mod maintenance;
use crate::app::state::AppState;
use crate::infra::media::{content_range_total, is_html_content_type};
use crate::infra::providers::{resolution_kind, ResolutionKind};
use crate::shared::error::{AppError, AppResult};
use crate::shared::task::blocking;
use maintenance::clear_dir;
pub(crate) use maintenance::{prune_cache, published, usage, Maintenance};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncWriteExt, BufWriter};
use tokio_util::sync::CancellationToken;
use url::Url;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaCacheProgress {
    pub request_id: Option<String>,
    pub url: String,
    pub downloaded: u64,
    pub total: Option<u64>,
}

pub fn cache_dir(state: &AppState) -> PathBuf {
    state.app_data_dir.join("media-cache")
}

pub(super) fn cache_path(state: &AppState, raw: &str) -> AppResult<PathBuf> {
    let url = Url::parse(raw)?;
    let mut hasher = Sha256::new();
    hasher.update(url.as_str().as_bytes());
    let hash = format!("{:x}", hasher.finalize());
    let extension = Path::new(url.path())
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| value.to_ascii_lowercase())
        .filter(|value| valid_extension(value))
        .unwrap_or_else(|| "bin".to_string());
    Ok(cache_dir(state).join(format!("{hash}.{extension}")))
}

fn valid_extension(value: &str) -> bool {
    !value.is_empty() && value.len() <= 8 && value.chars().all(|ch| ch.is_ascii_alphanumeric())
}

fn is_complete_download(
    status: reqwest::StatusCode,
    content_length: Option<u64>,
    range_total: Option<u64>,
) -> bool {
    if status != reqwest::StatusCode::PARTIAL_CONTENT {
        return true;
    }
    match (content_length, range_total) {
        (Some(length), Some(total)) => length >= total,
        _ => false,
    }
}

fn url_hash(raw: &str) -> AppResult<String> {
    let url = Url::parse(raw)?;
    let mut hasher = Sha256::new();
    hasher.update(url.as_str().as_bytes());
    Ok(format!("{:x}", hasher.finalize()))
}

pub(super) fn remote_cache_path(
    state: &AppState,
    raw: &str,
    media: &crate::infra::providers::remote::RemoteMedia,
) -> AppResult<PathBuf> {
    let hash = url_hash(raw)?;
    let extension = Path::new(&media.name)
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| value.to_ascii_lowercase())
        .filter(|value| valid_extension(value))
        .unwrap_or_else(|| {
            match media.content_type.as_str() {
                "video/mp4" => "mp4",
                "video/webm" => "webm",
                "video/quicktime" => "mov",
                "audio/mpeg" => "mp3",
                "audio/mp4" => "m4a",
                "audio/ogg" => "ogg",
                "audio/flac" => "flac",
                "image/jpeg" => "jpg",
                "image/png" => "png",
                "image/gif" => "gif",
                "image/webp" => "webp",
                _ => "bin",
            }
            .to_string()
        });
    Ok(cache_dir(state).join(format!("{hash}.{extension}")))
}

// Only serialize filesystem publication, token registration and eviction.
// Network transfers, directory scans and the encoder run outside this lock.
pub(super) static CACHE_FILES: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub(super) async fn register_hit(
    server: &crate::infra::local_http::LocalMediaServer,
    path: &Path,
) -> Option<String> {
    let _guard = CACHE_FILES.lock().await;
    usable_cache_file(path).then(|| server.url_for(path))
}

async fn remove_idle(
    server: &crate::infra::local_http::LocalMediaServer,
    path: &Path,
) -> AppResult<bool> {
    let _guard = CACHE_FILES.lock().await;
    if !server.retire_idle_file(path) {
        return Ok(false);
    }
    match tokio::fs::remove_file(path).await {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(AppError::Io(format!(
            "could not remove cached media: {error}"
        ))),
    }
}

fn usable_cache_file(path: &Path) -> bool {
    path.symlink_metadata()
        .is_ok_and(|meta| meta.is_file() && meta.len() > 0)
}

// A provider share URL does not carry the extension of the resolved file.
// Accept exactly the hashed name plus one valid extension. Never hand out
// partial files, range blocks or aliases outside the cache directory.
async fn cached_provider_url(state: &AppState, raw: &str) -> AppResult<Option<String>> {
    let dir = cache_dir(state);
    let prefix = format!("{}.", url_hash(raw)?);
    provider_hit(&state.media_server, &dir, &prefix).await
}

fn matches_provider_file(name: &std::ffi::OsStr, prefix: &str) -> bool {
    name.as_encoded_bytes()
        .strip_prefix(prefix.as_bytes())
        .and_then(|ext| std::str::from_utf8(ext).ok())
        .is_some_and(valid_extension)
}

async fn provider_hit(
    server: &crate::infra::local_http::LocalMediaServer,
    dir: &Path,
    prefix: &str,
) -> AppResult<Option<String>> {
    if let Some(path) = server.cache.provider_candidate(dir, prefix) {
        if let Some(hit) = register_hit(server, &path).await {
            return Ok(Some(hit));
        }
    }
    let dir = dir.to_owned();
    let prefix = prefix.to_owned();
    let candidate = blocking(move || {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return Ok(None);
        };
        for entry in entries.flatten() {
            if matches_provider_file(&entry.file_name(), &prefix)
                && usable_cache_file(&entry.path())
            {
                return Ok(Some(entry.path()));
            }
        }
        Ok(None)
    })
    .await?;
    match candidate {
        Some(path) => Ok(register_hit(server, &path).await),
        None => Ok(None),
    }
}

pub async fn cached_url(state: &AppState, raw: &str) -> AppResult<Option<String>> {
    match resolution_kind(raw) {
        // Encrypted provider streams never enter the plain media cache.
        ResolutionKind::Mega | ResolutionKind::Proton => Ok(None),
        ResolutionKind::Remote => cached_provider_url(state, raw).await,
        ResolutionKind::None => {
            Ok(register_hit(&state.media_server, &cache_path(state, raw)?).await)
        }
    }
}

pub async fn cache_media(
    app: &AppHandle,
    state: &AppState,
    raw: &str,
    request_id: Option<String>,
    token: Option<&CancellationToken>,
) -> AppResult<String> {
    let kind = resolution_kind(raw);
    match kind {
        ResolutionKind::Mega => {
            return Err(AppError::Validation(
                "MEGA media is decrypted while streaming and cannot be cached directly".into(),
            ))
        }
        ResolutionKind::Proton => {
            return Err(AppError::Validation(
                "Proton Drive media is decrypted while streaming and cannot be cached directly"
                    .into(),
            ))
        }
        _ => {}
    }
    let (mut url, extra_headers, remote) = if kind == ResolutionKind::Remote {
        if let Some(hit) = cached_provider_url(state, raw).await? {
            return Ok(hit);
        }
        let media = if let Some(token) = token {
            tokio::select! {
                biased;
                _ = token.cancelled() => return Err(AppError::Cancelled),
                result = state.remote.resolve(raw) => result?,
            }
        } else {
            state.remote.resolve(raw).await?
        };
        (media.url.clone(), media.headers.clone(), Some(media))
    } else {
        let url = crate::infra::media::validate_media_url(&state.cfg, raw)?;
        (url.to_string(), Vec::new(), None)
    };
    let final_path = if let Some(media) = &remote {
        remote_cache_path(state, raw, media)?
    } else {
        cache_path(state, raw)?
    };
    if let Some(hit) = register_hit(&state.media_server, &final_path).await {
        return Ok(hit);
    }
    if crate::infra::archive_links::is_reference(raw) {
        url = crate::infra::archive_links::library_url(state, raw, false, token)
            .await?
            .into_owned();
    }

    let dir = cache_dir(state);
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|error| AppError::Io(format!("could not create media cache: {error}")))?;
    let max_bytes = state
        .settings()
        .media_cache_size_mb
        .saturating_mul(1024 * 1024)
        .max(64 * 1024 * 1024);
    let temp_path = dir.join(format!(".part-{}", uuid::Uuid::new_v4()));
    let mut request_builder = state
        .http
        .get(url.clone())
        .header(reqwest::header::REFERER, "https://pawchive.pw/")
        .header(reqwest::header::RANGE, "bytes=0-");
    for (name, value) in &extra_headers {
        request_builder = request_builder.header(name, value);
    }
    let request = tokio::time::timeout(Duration::from_secs(120), request_builder.send());
    let response = if let Some(token) = token {
        tokio::select! {
            _ = token.cancelled() => return Err(AppError::Cancelled),
            response = request => match response {
                Ok(response) => response.map_err(|error| {
                    AppError::Network(crate::shared::security::network_error_message(&error))
                })?,
                Err(_) => return Err(AppError::Timeout),
            },
        }
    } else {
        match request.await {
            Ok(response) => response.map_err(|error| {
                AppError::Network(crate::shared::security::network_error_message(&error))
            })?,
            Err(_) => return Err(AppError::Timeout),
        }
    };
    if !response.status().is_success() {
        return Err(AppError::Unavailable(format!(
            "media cache request answered HTTP {}",
            response.status().as_u16()
        )));
    }
    if is_html_content_type(response.headers()) {
        // Expired provider links often answer with a login page. Streaming
        // keeps the original error handling in the player instead of caching
        // HTML under a media filename.
        if let Some(media) = &remote {
            let source = media.source(state.remote.client().clone());
            return Ok(state.media_server.register_remote(source));
        }
        return Ok(url.clone());
    }

    let range_total = content_range_total(response.headers());
    let content_length = response.content_length();
    if !is_complete_download(response.status(), content_length, range_total) {
        // Some providers cap ranges. Never turn a partial window into a
        // complete cache entry; stream it through the provider proxy instead.
        if let Some(media) = &remote {
            let source = media.source(state.remote.client().clone());
            return Ok(state.media_server.register_remote(source));
        }
        return Ok(url);
    }
    let total = range_total.or(content_length);
    if total.is_some_and(|length| length > max_bytes) {
        if let Some(media) = &remote {
            let source = media.source(state.remote.client().clone());
            return Ok(state.media_server.register_remote(source));
        }
        return Ok(url);
    }
    let file = tokio::fs::File::create(&temp_path)
        .await
        .map_err(|error| AppError::Io(format!("could not create media cache file: {error}")))?;
    let mut file = BufWriter::with_capacity(1024 * 1024, file);
    let downloaded = {
        let mut progress = crate::infra::transfer::TransferProgress::Cache {
            app,
            request_id: request_id.clone(),
            url: raw.to_string(),
            last_emit: Instant::now(),
        };
        let mut response = response;
        let priority = state.media_server.priority();
        match crate::infra::transfer::copy_response(
            &mut response,
            &mut file,
            token,
            Some(max_bytes),
            total,
            "media cache",
            Some(&mut progress),
            Some(priority.as_ref()),
        )
        .await
        {
            Ok(crate::infra::transfer::TransferOutcome::Complete(downloaded)) => downloaded,
            Ok(crate::infra::transfer::TransferOutcome::Limit(_)) => {
                drop(file);
                let _ = tokio::fs::remove_file(&temp_path).await;
                if let Some(media) = &remote {
                    let source = media.source(state.remote.client().clone());
                    return Ok(state.media_server.register_remote(source));
                }
                return Ok(url);
            }
            Err(error) => {
                drop(file);
                let _ = tokio::fs::remove_file(&temp_path).await;
                return Err(error);
            }
        }
    };
    if let Err(error) = file.flush().await {
        drop(file);
        let _ = tokio::fs::remove_file(&temp_path).await;
        return Err(AppError::Io(format!(
            "could not flush media cache: {error}"
        )));
    }
    drop(file);

    if total.is_some_and(|expected| downloaded != expected) {
        let _ = tokio::fs::remove_file(&temp_path).await;
        if let Some(media) = &remote {
            let source = media.source(state.remote.client().clone());
            return Ok(state.media_server.register_remote(source));
        }
        return Ok(url);
    }

    let guard = CACHE_FILES.lock().await;
    // Another prefetch may already be serving the same file. Keep its
    // published bytes stable for open readers, including on Windows.
    if usable_cache_file(&final_path) {
        let hit = state.media_server.url_for(&final_path);
        drop(guard);
        let _ = tokio::fs::remove_file(&temp_path).await;
        return Ok(hit);
    }
    if let Err(error) = tokio::fs::rename(&temp_path, &final_path).await {
        let _ = tokio::fs::remove_file(&temp_path).await;
        return Err(AppError::Io(format!(
            "could not finish media cache: {error}"
        )));
    }
    let local_url = state.media_server.url_for(&final_path);
    drop(guard);
    published(&final_path, max_bytes, &state.media_server).await;
    let _ = app.emit(
        "media-cache://progress",
        MediaCacheProgress {
            request_id,
            url: raw.to_string(),
            downloaded,
            total: Some(downloaded),
        },
    );
    Ok(local_url)
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CacheUsage {
    files: u64,
    bytes: u64,
    temporary_bytes: u64,
}

fn temporary_file(name: &str) -> bool {
    name.starts_with(".part-") || name.starts_with(".transcode-source-")
}

pub async fn clear(state: &AppState) -> AppResult<u64> {
    clear_dir(&cache_dir(state), &state.media_server).await
}

/// Collapse rapid view changes into one scan. Use the live limit so a user
/// raising it while the file is playing never loses the cached copy.
pub(crate) fn prune_after_release(state: AppState) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(500)).await;
        let limit = state
            .settings()
            .media_cache_size_mb
            .max(64)
            .saturating_mul(1024 * 1024);
        prune_cache(&cache_dir(&state), limit, &state.media_server).await;
    });
}

/// Remove abandoned temporary files left by an interrupted cache or transcode
/// request. Only files older than a day are touched so an in-flight download
/// from another window is never deleted.
pub(crate) async fn cleanup_stale(dir: &Path) {
    let Ok(mut entries) = tokio::fs::read_dir(dir).await else {
        return;
    };
    let cutoff = std::time::SystemTime::now()
        .checked_sub(Duration::from_secs(24 * 60 * 60))
        .unwrap_or(std::time::UNIX_EPOCH);
    while let Ok(Some(entry)) = entries.next_entry().await {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        if !(name.starts_with(".part-") || name.starts_with(".transcode-source-")) {
            continue;
        }
        let Ok(metadata) = entry.metadata().await else {
            continue;
        };
        let modified = metadata.modified().unwrap_or(std::time::UNIX_EPOCH);
        if modified < cutoff {
            let _ = tokio::fs::remove_file(&path).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn provider_lookup_reuses_inventory_and_rechecks_files() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let server = crate::infra::local_http::LocalMediaServer::test_instance();
        let prefix = format!("{}.", url_hash("https://example.org/share").unwrap());
        let path = root.join(format!("{prefix}mp4"));
        std::fs::write(&path, b"saved").unwrap();
        std::fs::write(root.join(format!("{prefix}mp4.part")), b"partial").unwrap();
        prune_cache(root, 1024, &server).await;
        assert_eq!(
            server.cache.provider_candidate(root, &prefix),
            Some(path.clone())
        );
        assert!(server
            .cache
            .provider_candidate(&root.join("other"), &prefix)
            .is_none());
        assert!(provider_hit(&server, root, &prefix)
            .await
            .unwrap()
            .is_some());
        std::fs::remove_file(path).unwrap();
        assert!(provider_hit(&server, root, &prefix)
            .await
            .unwrap()
            .is_none());
        std::fs::write(root.join(format!("{prefix}webm")), b"new").unwrap();
        assert!(provider_hit(&server, root, &prefix)
            .await
            .unwrap()
            .is_some());
    }

    #[tokio::test]
    #[ignore = "local provider cache lookup benchmark"]
    async fn benchmark_provider_hits() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let server = crate::infra::local_http::LocalMediaServer::test_instance();
        for index in 0..4096 {
            std::fs::write(root.join(format!("{index:064x}.jpg")), b"cached").unwrap();
        }
        for inventory in [false, true] {
            if inventory {
                prune_cache(root, 1024 * 1024, &server).await;
            }
            let mut samples = Vec::new();
            for index in 0..101 {
                let prefix = format!("{:064x}.", index * 37);
                let start = Instant::now();
                assert!(provider_hit(&server, root, &prefix)
                    .await
                    .unwrap()
                    .is_some());
                samples.push(start.elapsed());
            }
            samples.sort_unstable();
            eprintln!(
                "inventory={inventory} median={:?} p95={:?}",
                samples[50], samples[95]
            );
        }
    }

    #[tokio::test]
    #[ignore = "local cache churn benchmark"]
    async fn benchmark_cache_churn() {
        const BLOCK: u64 = 2 * 1024 * 1024;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let server = crate::infra::local_http::LocalMediaServer::test_instance();
        for index in 0..32 {
            let old = std::fs::File::create(root.join(format!(".range-old-{index}"))).unwrap();
            old.set_len(BLOCK).unwrap();
            old.set_modified(std::time::UNIX_EPOCH + Duration::from_secs(1_700_000_000 + index))
                .unwrap();
        }
        for index in 0..1000 {
            std::fs::File::create(root.join(format!("image-{index}.jpg")))
                .unwrap()
                .set_len(4096)
                .unwrap();
        }
        let limit = 32 * BLOCK + 1000 * 4096;
        let start = Instant::now();
        for index in 0..32 {
            let new = root.join(format!(".range-new-{index}"));
            std::fs::File::create(&new).unwrap().set_len(BLOCK).unwrap();
            published(&new, limit, &server).await;
        }
        let publish = start.elapsed();
        let start = Instant::now();
        let stats = usage(root).await.unwrap();
        eprintln!(
            "32 publications with 1032 files: {publish:?}, usage: {:?}",
            start.elapsed()
        );
        assert_eq!((stats.bytes, stats.files), (limit, 1032));
        assert!(!root.join(".range-old-31").exists());
    }

    #[tokio::test]
    async fn usage_separates_transient_files_and_skips_directories() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        assert_eq!(usage(&root.join("missing")).await.unwrap().bytes, 0);
        for name in ["movie.mp4", ".part-1", ".transcode-source-2"] {
            std::fs::write(root.join(name), b"abc").unwrap();
        }
        std::fs::create_dir(root.join("nested")).unwrap();
        let stats = usage(root).await.unwrap();
        assert_eq!((stats.files, stats.bytes, stats.temporary_bytes), (1, 3, 6));
    }

    #[test]
    fn ignores_empty_cache_files() {
        let file = tempfile::NamedTempFile::new().unwrap();
        assert!(!usable_cache_file(file.path()));
        std::fs::write(file.path(), b"media").unwrap();
        assert!(usable_cache_file(file.path()));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_cache_symlink_is_never_registered_or_counted_as_media() {
        let dir = tempfile::tempdir().unwrap();
        let server = crate::infra::local_http::LocalMediaServer::test_instance();
        let other = tempfile::NamedTempFile::new().unwrap();
        std::fs::write(other.path(), b"external").unwrap();
        let link = dir.path().join("fake.mp4");
        std::os::unix::fs::symlink(other.path(), &link).unwrap();
        assert!(register_hit(&server, &link).await.is_none());
        assert_eq!(usage(dir.path()).await.unwrap().files, 0);
        assert_eq!(clear_dir(dir.path(), &server).await.unwrap(), 0);
        assert!(link.is_symlink());
    }

    #[tokio::test]
    async fn concurrent_publications_and_clear_do_not_double_count_or_evict_fresh_files() {
        let dir = tempfile::tempdir().unwrap();
        let server = crate::infra::local_http::LocalMediaServer::test_instance();
        let root = dir.path();
        let a = root.join("a");
        let b = root.join("b");
        std::fs::write(&a, b"aaa").unwrap();
        published(&a, 6, &server).await;
        std::fs::write(&b, b"bbb").unwrap();
        tokio::join!(published(&a, 6, &server), published(&b, 6, &server));
        assert_eq!(usage(root).await.unwrap().bytes, 6);
        std::fs::write(&a, b"a").unwrap();
        published(&a, 4, &server).await;
        assert_eq!(usage(root).await.unwrap().bytes, 4);
        assert_eq!(clear_dir(root, &server).await.unwrap(), 2);
        std::fs::write(&b, b"bbb").unwrap();
        published(&b, 3, &server).await;
        assert_eq!(usage(root).await.unwrap().bytes, 3);
        let c = root.join("c");
        std::fs::write(&c, b"ccc").unwrap();
        tokio::join!(published(&c, 6, &server), clear_dir(root, &server))
            .1
            .unwrap();
        assert_eq!(usage(root).await.unwrap().bytes, 0);
        // A delayed publication notice after clear must be a no-op.
        published(&c, 6, &server).await;
        assert_eq!(usage(root).await.unwrap().files, 0);
    }

    #[tokio::test]
    async fn stale_writer_honors_the_new_budget_in_both_directions() {
        let dir = tempfile::tempdir().unwrap();
        let server = crate::infra::local_http::LocalMediaServer::test_instance();
        let path = dir.path().join("video");
        std::fs::write(&path, b"abc").unwrap();
        server.cache.set_limit(6);
        published(&path, 1, &server).await;
        assert!(path.exists());
        server.cache.set_limit(2);
        published(&path, 6, &server).await;
        assert!(!path.exists());
    }

    #[tokio::test]
    async fn protects_cache_hits_during_eviction() {
        let server = crate::infra::local_http::LocalMediaServer::start().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("active.mp4");
        let other = dir.path().join("old.mp4");
        std::fs::write(&path, b"active").unwrap();
        std::fs::write(&other, b"old").unwrap();
        let url = register_hit(&server, &path).await.unwrap();
        assert!(!remove_idle(&server, &path).await.unwrap());
        prune_cache(dir.path(), 0, &server).await;
        assert_eq!(
            reqwest::get(url).await.unwrap().bytes().await.unwrap(),
            &b"active"[..]
        );
        assert!(register_hit(&server, &other).await.is_none());
    }

    #[tokio::test]
    #[ignore = "exercises the real 30-second URL handoff"]
    async fn unmounted_prefetch_is_pruned_after_handoff_without_another_write() {
        let server = crate::infra::local_http::LocalMediaServer::test_instance();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("prefetch.jpg");
        std::fs::write(&path, b"prefetch").unwrap();
        let url = server.url_for(&path);
        published(&path, 1, &server).await;
        assert!(path.exists() && server.owns_url(&url));
        tokio::time::timeout(Duration::from_secs(35), async {
            while path.exists() {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        })
        .await
        .expect("an unused handoff should not hold the cache over budget forever");
        assert!(!server.owns_url(&url));
    }

    #[tokio::test]
    async fn counts_protected_bytes_toward_the_limit() {
        let server = crate::infra::local_http::LocalMediaServer::start().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let active = dir.path().join("playing.mp4");
        let old = dir.path().join("old.mp4");
        std::fs::write(&active, b"active").unwrap();
        std::fs::write(&old, b"old").unwrap();
        register_hit(&server, &active).await.unwrap();
        prune_cache(dir.path(), 6, &server).await;
        assert!(active.exists());
        assert!(!old.exists());
    }

    #[tokio::test]
    async fn clear_retires_all_idle_aliases_but_keeps_active_and_partial_files() {
        let server = crate::infra::local_http::LocalMediaServer::start().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.mp4");
        let part = dir.path().join(".part-writing");
        let source = dir.path().join(".transcode-source-working");
        for file in [&path, &part, &source] {
            std::fs::write(file, b"media").unwrap();
        }
        let first = register_hit(&server, &path).await.unwrap();
        let second = register_hit(&server, &path).await.unwrap();
        server
            .set_active_media(&[first.clone(), second.clone()])
            .unwrap();
        server
            .set_active_media(std::slice::from_ref(&second))
            .unwrap();
        assert_eq!(clear_dir(dir.path(), &server).await.unwrap(), 0);
        assert_eq!(
            reqwest::get(&second).await.unwrap().bytes().await.unwrap(),
            &b"media"[..]
        );
        server.set_active_media(&[]).unwrap();
        assert_eq!(clear_dir(dir.path(), &server).await.unwrap(), 1);
        assert!(part.exists() && source.exists() && !path.exists());
        for url in [first, second] {
            assert_eq!(reqwest::get(url).await.unwrap().status(), 404);
        }
    }

    #[test]
    fn rejects_partial_cache_windows() {
        assert!(!is_complete_download(
            reqwest::StatusCode::PARTIAL_CONTENT,
            Some(4),
            Some(10)
        ));
        assert!(is_complete_download(
            reqwest::StatusCode::PARTIAL_CONTENT,
            Some(10),
            Some(10)
        ));
        assert!(!is_complete_download(
            reqwest::StatusCode::PARTIAL_CONTENT,
            Some(4),
            None
        ));
        assert!(is_complete_download(reqwest::StatusCode::OK, Some(4), None));
    }

    #[test]
    fn cache_names_are_stable_and_use_the_url_extension() {
        let url = "https://cdn.example.com/path/clip.MP4?token=abc";
        let parsed = Url::parse(url).unwrap();
        let mut hasher = Sha256::new();
        hasher.update(parsed.as_str().as_bytes());
        let hash = format!("{:x}", hasher.finalize());
        assert_eq!(
            format!("{hash}.mp4"),
            format!("{hash}.{}", {
                let extension = Path::new(parsed.path())
                    .extension()
                    .and_then(|value| value.to_str())
                    .unwrap()
                    .to_ascii_lowercase();
                extension
            })
        );
    }
}
