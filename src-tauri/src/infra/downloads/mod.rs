mod background;
mod paths;
mod worker;

pub(crate) use paths::{local_media_file, relocated_download_path};
use paths::{remove_if_inside, reserve_unique_path};
use worker::{cancel_active, run};

use crate::app::state::AppState;
use crate::shared::error::{AppError, AppResult};
use crate::shared::models::{
    now_ts, Attachment, CreatorDownloadRequest, CreatorDownloadResult, DownloadRecord,
    DownloadRequest, MediaKind, Post,
};
use crate::shared::security::safe_filename;
use crate::shared::task::blocking;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tauri::AppHandle;
use tokio_util::sync::CancellationToken;

pub(crate) fn request_notification_permission(app: &AppHandle) {
    background::request_notification_permission(app);
}

pub(crate) fn refresh_background(state: &AppState, app: &AppHandle) {
    background::downloads_changed(state, app);
}

fn spawn_download(state: &AppState, app: &AppHandle, record: &DownloadRecord) {
    let token = Arc::new(CancellationToken::new());
    if let Ok(mut map) = state.downloads.lock() {
        map.insert(record.id.clone(), Arc::clone(&token));
    }
    background::downloads_changed(state, app);
    let task_state = state.clone();
    let task_app = app.clone();
    let task_record = record.clone();
    tauri::async_runtime::spawn(async move {
        run(task_state, task_app, task_record, token).await;
    });
}

/// Start a single media download and return the queued record immediately.
pub async fn enqueue(
    state: &AppState,
    app: &AppHandle,
    mut request: DownloadRequest,
) -> AppResult<DownloadRecord> {
    if !request.service.trim().is_empty()
        && !request.creator_id.trim().is_empty()
        && crate::features::posts::filters::is_creator_blocked(
            &request.service,
            &request.creator_id,
            &state.settings(),
        )
    {
        return Err(AppError::Blocked);
    }
    let url = crate::infra::media::validate_media_url(&state.cfg, &request.url)?;
    // MEGA filenames only exist in the encrypted attributes. Resolve them
    // before reserving the destination so the saved file has its real name
    // and extension instead of the node handle.
    let mega_file = if crate::infra::providers::mega::is_media_url(url.as_str()) {
        Some(state.mega.resolve(url.as_str()).await?)
    } else {
        None
    };
    if let Some(file) = &mega_file {
        // The archive/playlist only sees the node handle, so always use the
        // real filename and media kind from the encrypted attributes.
        request.file_name = file.name.clone();
        request.media_kind = file.kind().as_str().to_string();
    }
    let proton_file = if !crate::infra::providers::mega::is_media_url(url.as_str())
        && crate::infra::providers::proton::is_proton_url(url.as_str())
    {
        Some(state.proton.resolve(url.as_str()).await?)
    } else {
        None
    };
    if let Some(file) = &proton_file {
        request.file_name = file.name.clone();
        request.media_kind = file.kind.as_str().to_string();
    }
    if !crate::infra::providers::mega::is_media_url(url.as_str())
        && proton_file.is_none()
        && crate::infra::providers::remote::needs_resolution(url.as_str())
    {
        let media = state.remote.resolve(url.as_str()).await?;
        request.file_name = media.name.clone();
        request.media_kind = media.kind.as_str().to_string();
    }
    let root = state.download_dir();
    let dir = download_target_dir(&root, request.folder.as_deref());
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|e| AppError::Io(format!("could not create download folder: {e}")))?;

    let proposed = if request.file_name.trim().is_empty() {
        url.path_segments()
            .and_then(|mut s| s.next_back())
            .unwrap_or("media")
            .to_string()
    } else {
        request.file_name.clone()
    };
    let file_name = safe_filename(&proposed);
    let (file_name, file_path) = reserve_unique_path(&dir, &file_name).await?;
    let id = uuid::Uuid::new_v4().to_string();
    let now = now_ts();
    let record = DownloadRecord {
        id: id.clone(),
        url: url.to_string(),
        file_path: file_path.to_string_lossy().to_string(),
        file_name,
        media_kind: request.media_kind,
        title: request.title,
        creator_name: request.creator_name,
        service: request.service,
        creator_id: request.creator_id,
        post_id: request.post_id,
        playlist_id: request.playlist_id,
        thumbnail_url: request.thumbnail_url,
        total_bytes: None,
        downloaded_bytes: 0,
        status: "queued".into(),
        error: None,
        created_at: now,
        updated_at: now,
    };
    let db = Arc::clone(&state.db);
    let inserted = record.clone();
    if let Err(error) = blocking(move || db.insert_download(&inserted)).await {
        let _ = tokio::fs::remove_file(&file_path).await;
        return Err(error);
    }

    spawn_download(state, app, &record);
    Ok(record)
}

/// Requeue a failed or cancelled download. The record keeps its id so the
/// Downloads list can update in place instead of showing a duplicate.
pub async fn retry(state: &AppState, app: &AppHandle, id: &str) -> AppResult<DownloadRecord> {
    let db = Arc::clone(&state.db);
    let record_id = id.to_string();
    let mut record = blocking(move || db.get_download(&record_id))
        .await?
        .ok_or(AppError::NotFound)?;
    if record.status == "queued" || record.status == "downloading" {
        return Ok(record);
    }
    if record.status != "failed" && record.status != "cancelled" {
        return Err(AppError::Validation(
            "only failed or cancelled downloads can be retried".into(),
        ));
    }
    let url = crate::infra::media::validate_media_url(&state.cfg, &record.url)?;
    let root = state.download_dir();
    let dir = retry_target_dir(&root, Path::new(&record.file_path));
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|e| AppError::Io(format!("could not create download folder: {e}")))?;
    // A failed attempt may have left a partial file behind. Remove it before
    // reusing the name, and fall back to a suffixed name if it cannot be
    // deleted (for example because another process still holds it).
    remove_if_inside(&root, Path::new(&record.file_path)).await;
    let (file_name, file_path) =
        reserve_unique_path(&dir, &safe_filename(&record.file_name)).await?;

    record.url = url.to_string();
    record.file_name = file_name;
    record.file_path = file_path.to_string_lossy().to_string();
    record.total_bytes = None;
    record.downloaded_bytes = 0;
    record.status = "queued".into();
    record.error = None;
    record.updated_at = now_ts();
    {
        let db = Arc::clone(&state.db);
        let reset = record.clone();
        if let Err(error) = blocking(move || db.reset_download(&reset)).await {
            let _ = tokio::fs::remove_file(&file_path).await;
            return Err(error);
        }
    }

    spawn_download(state, app, &record);
    Ok(record)
}

pub async fn cancel(state: &AppState, id: &str) -> AppResult<()> {
    cancel_active(state, id).await;
    let db = Arc::clone(&state.db);
    let record_id = id.to_string();
    if let Some(record) = blocking(move || db.get_download(&record_id)).await? {
        if record.status != "queued" && record.status != "downloading" {
            return Ok(());
        }
        remove_if_inside(&state.download_dir(), Path::new(&record.file_path)).await;
        let db = Arc::clone(&state.db);
        let record_id = id.to_string();
        let total = record.total_bytes;
        blocking(move || db.update_download(&record_id, 0, total, "cancelled", None)).await?;
    }
    Ok(())
}

pub async fn delete(state: &AppState, id: &str) -> AppResult<()> {
    cancel_active(state, id).await;
    let db = Arc::clone(&state.db);
    let record_id = id.to_string();
    if let Some(record) = blocking(move || db.get_download(&record_id)).await? {
        remove_if_inside(&state.download_dir(), Path::new(&record.file_path)).await;
        let db = Arc::clone(&state.db);
        let record_id = id.to_string();
        blocking(move || db.delete_download(&record_id)).await?;
    }
    Ok(())
}

pub async fn clear_completed(state: &AppState) -> AppResult<u64> {
    // Clearing the download list must not remove media the user already kept
    // offline. Only the database records go away.
    let db = Arc::clone(&state.db);
    let records = blocking(move || db.clear_completed_downloads()).await?;
    Ok(records.len() as u64)
}

pub async fn clear_all(state: &AppState) -> AppResult<u64> {
    // Cancel active transfers first so they cannot recreate files after the
    // cleanup below. Wait briefly for the workers to observe the tokens.
    let ids: Vec<String> = match state.downloads.lock() {
        Ok(map) => map
            .iter()
            .map(|(id, token)| {
                token.cancel();
                id.clone()
            })
            .collect(),
        Err(_) => Vec::new(),
    };
    for _ in 0..20 {
        let active = state
            .downloads
            .lock()
            .map(|map| map.keys().any(|id| ids.contains(id)))
            .unwrap_or(false);
        if !active {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let db = Arc::clone(&state.db);
    let records = blocking(move || db.clear_all_downloads()).await?;
    // Completed media is the user's offline library and must survive a list
    // clear. Only incomplete leftovers are removed so they cannot be orphaned.
    for record in records.iter().filter(|record| record.status != "completed") {
        remove_if_inside(&state.download_dir(), Path::new(&record.file_path)).await;
    }
    Ok(records.len() as u64)
}

fn download_target_dir(root: &Path, folder: Option<&str>) -> PathBuf {
    folder
        .map(safe_filename)
        .filter(|name| !name.trim().is_empty())
        .map(|name| root.join(name))
        .unwrap_or_else(|| root.to_path_buf())
}

/// Names of files already present in a creator folder. Used when the download
/// records were cleared but the media was deliberately kept on disk.
async fn existing_creator_files(dir: &Path) -> HashSet<String> {
    let mut names = HashSet::new();
    let Ok(mut entries) = tokio::fs::read_dir(dir).await else {
        return names;
    };
    while let Ok(Some(entry)) = entries.next_entry().await {
        if matches!(entry.file_type().await, Ok(kind) if kind.is_file()) {
            if let Some(name) = entry.file_name().to_str() {
                names.insert(name.to_string());
            }
        }
    }
    names
}

/// Remove the partial files of downloads that were interrupted by an app
/// restart. `reset_stale_downloads` flipped those rows to failed; their files
/// were mid-write, so they are incomplete and must not be mistaken for
/// finished downloads (creator batches with skip-existing would otherwise
/// treat them as already downloaded).
pub async fn remove_interrupted_partials(state: &AppState, file_paths: Vec<String>) {
    let root = state.download_dir();
    for path in file_paths {
        remove_if_inside(&root, Path::new(&path)).await;
    }
}

fn retry_target_dir(root: &Path, file_path: &Path) -> PathBuf {
    let parent = file_path.parent().unwrap_or(root);
    if parent != root && parent.starts_with(root) {
        return parent.to_path_buf();
    }
    // The mobile app container can move. If the old path still names a creator
    // folder that exists under the current root, keep using it.
    if let Some(name) = parent.file_name() {
        let nested = root.join(name);
        if nested.is_dir() {
            return nested;
        }
    }
    root.to_path_buf()
}

/// Resolve provider metadata before the media-type filter runs. Without this,
/// a Drive/Dropbox/MEGA link with no filename extension is classified as
/// "other" and dropped before `enqueue` gets a chance to discover its real
/// kind.
async fn resolve_download_kinds(state: &AppState, attachments: Vec<Attachment>) -> Vec<Attachment> {
    let mut attachments = attachments;
    let gate = Arc::new(tokio::sync::Semaphore::new(4));
    let mut jobs = tokio::task::JoinSet::new();
    for (index, attachment) in attachments.iter().enumerate() {
        if !attachment.needs_kind_resolution() {
            continue;
        }
        let state = state.clone();
        let mut attachment = attachment.clone();
        let gate = gate.clone();
        jobs.spawn(async move {
            let _permit = gate.acquire_owned().await.ok();
            let _ = crate::infra::providers::resolve_attachment_kind(
                &state.mega,
                &state.proton,
                &state.remote,
                &mut attachment,
            )
            .await;
            (index, attachment)
        });
    }
    while let Some(joined) = jobs.join_next().await {
        if let Ok((index, attachment)) = joined {
            if let Some(slot) = attachments.get_mut(index) {
                *slot = attachment;
            }
        }
    }
    attachments
}

fn request_for_attachment(
    attachment: &Attachment,
    kind: MediaKind,
    post: &Post,
    title: &str,
    creator_name: &str,
    folder: Option<String>,
    post_thumbnail: Option<String>,
) -> DownloadRequest {
    DownloadRequest {
        url: attachment.download_url.clone(),
        file_name: attachment.name.clone(),
        title: title.to_string(),
        creator_name: creator_name.to_string(),
        service: post.service.clone(),
        creator_id: post.user.clone(),
        post_id: post.id.clone(),
        playlist_id: None,
        thumbnail_url: attachment
            .thumbnail_url
            .clone()
            .or_else(|| post_thumbnail.clone()),
        media_kind: kind.as_str().to_string(),
        folder,
    }
}

struct SelectedDownloadAttachments {
    files: Vec<(Attachment, MediaKind)>,
    skipped: u64,
    locked: u64,
}

fn select_download_attachments(
    attachments: Vec<Attachment>,
    media_kinds: &HashSet<String>,
    existing: &HashSet<String>,
    existing_files: &HashSet<String>,
    seen: &mut HashSet<String>,
) -> SelectedDownloadAttachments {
    let mut files = Vec::new();
    let mut skipped = 0;
    let mut locked = 0;
    for attachment in attachments {
        let kind = attachment.kind;
        if !media_kinds.is_empty() && !media_kinds.contains(kind.as_str()) {
            continue;
        }
        if attachment.locked {
            locked += 1;
            continue;
        }
        if attachment.preview_only || attachment.unavailable {
            skipped += 1;
            continue;
        }
        let url = attachment.download_url.clone();
        let existing_file = !attachment.name.trim().is_empty()
            && existing_files.contains(&safe_filename(&attachment.name));
        if existing.contains(&url) || existing_file || !seen.insert(url) {
            skipped += 1;
            continue;
        }
        files.push((attachment, kind));
    }
    SelectedDownloadAttachments {
        files,
        skipped,
        locked,
    }
}

/// Queue the selected posts from one creator, filtered by media kind and
/// optionally skipping URLs that already have a download record.
pub async fn download_creator_posts(
    state: &AppState,
    app: &AppHandle,
    request: CreatorDownloadRequest,
) -> AppResult<CreatorDownloadResult> {
    let service = crate::shared::security::validate_service(&request.service)?;
    let creator_id = crate::shared::security::validate_id(&request.creator_id, "creator id")?;
    if crate::features::posts::filters::is_creator_blocked(&service, &creator_id, &state.settings())
    {
        return Err(AppError::Blocked);
    }
    let media_kinds: HashSet<String> = request
        .media_kinds
        .iter()
        .map(|kind| kind.trim().to_ascii_lowercase())
        .filter(|kind| !kind.is_empty())
        .collect();
    let existing = if request.skip_existing {
        let db = Arc::clone(&state.db);
        blocking(move || db.download_urls()).await?
    } else {
        HashSet::new()
    };
    let db = Arc::clone(&state.db);
    let lookup_service = service.clone();
    let lookup_creator = creator_id.clone();
    let creator_name = blocking(move || db.get_creator(&lookup_service, &lookup_creator))
        .await?
        .map(|creator| creator.name)
        .filter(|name| !name.trim().is_empty())
        .unwrap_or_else(|| creator_id.clone());
    let folder = {
        let sanitized = safe_filename(&creator_name);
        if sanitized.trim().is_empty() {
            creator_id.clone()
        } else {
            sanitized
        }
    };

    let mut result = CreatorDownloadResult {
        folder: folder.clone(),
        ..Default::default()
    };
    let existing_files = if request.skip_existing {
        existing_creator_files(&download_target_dir(&state.download_dir(), Some(&folder))).await
    } else {
        HashSet::new()
    };
    let mut seen_urls = HashSet::new();
    let mut seen_posts = HashSet::new();
    for post_id in request.post_ids {
        if !seen_posts.insert(post_id.clone()) {
            continue;
        }
        let post = match state.api.post(&service, &creator_id, &post_id, None).await {
            Ok(post) => post,
            Err(_) => {
                result.failed += 1;
                continue;
            }
        };
        result.posts += 1;
        let title = if post.title.trim().is_empty() {
            "Untitled post".to_string()
        } else {
            post.title.clone()
        };
        let mut attachments: Vec<Attachment> = post
            .all_files_including_direct()
            .into_iter()
            .filter_map(|file| Attachment::new(&state.cfg, &file))
            .collect();
        attachments = crate::infra::providers::remote::expand_folders(
            &state.mega,
            &state.proton,
            &state.remote,
            attachments,
        )
        .await;
        if !media_kinds.is_empty() {
            attachments = resolve_download_kinds(state, attachments).await;
        }
        let post_thumbnail = attachments
            .iter()
            .find_map(|attachment| attachment.thumbnail_url.clone());
        let selection = select_download_attachments(
            attachments,
            &media_kinds,
            &existing,
            &existing_files,
            &mut seen_urls,
        );
        result.skipped += selection.skipped;
        result.locked += selection.locked;
        for (attachment, kind) in selection.files {
            let request = request_for_attachment(
                &attachment,
                kind,
                &post,
                &title,
                &creator_name,
                Some(folder.clone()),
                post_thumbnail.clone(),
            );
            match enqueue(state, app, request).await {
                Ok(_) => result.queued += 1,
                Err(AppError::PasswordRequired { .. }) => result.locked += 1,
                Err(_) => result.failed += 1,
            }
        }
    }
    Ok(result)
}

pub async fn download_post(
    state: &AppState,
    app: &AppHandle,
    service: &str,
    creator_id: &str,
    post_id: &str,
) -> AppResult<u64> {
    let post = state.api.post(service, creator_id, post_id, None).await?;
    if crate::features::posts::filters::is_creator_blocked(
        &post.service,
        &post.user,
        &state.settings(),
    ) {
        return Err(AppError::Blocked);
    }
    let db = Arc::clone(&state.db);
    let lookup_service = service.to_string();
    let lookup_creator = creator_id.to_string();
    let creator_name = blocking(move || db.get_creator(&lookup_service, &lookup_creator))
        .await?
        .map(|c| c.name)
        .filter(|name| !name.trim().is_empty())
        .unwrap_or_else(|| creator_id.to_string());
    let title = if post.title.trim().is_empty() {
        "Untitled post".to_string()
    } else {
        post.title.clone()
    };
    let attachments: Vec<Attachment> = post
        .all_files_including_direct()
        .into_iter()
        .filter_map(|file| Attachment::new(&state.cfg, &file))
        .collect();
    // A post may link a Drive, MEGA or Proton Drive folder instead of
    // individual files. Expand it before queueing so every contained file is
    // downloaded.
    let attachments = crate::infra::providers::remote::expand_folders(
        &state.mega,
        &state.proton,
        &state.remote,
        attachments,
    )
    .await;
    let db = Arc::clone(&state.db);
    let post_service = post.service.clone();
    let post_creator = post.user.clone();
    let post_id_value = post.id.clone();
    let completed =
        blocking(move || db.downloads_for_post(&post_service, &post_creator, &post_id_value))
            .await?;
    let existing: HashSet<String> = completed.into_iter().map(|record| record.url).collect();
    if let Some(locked) = attachments.iter().find(|attachment| attachment.locked) {
        return Err(map_locked_attachment(locked));
    }
    let files: Vec<(Attachment, MediaKind)> = attachments
        .into_iter()
        .filter(|attachment| !attachment.preview_only)
        .map(|attachment| {
            let kind = attachment.kind;
            (attachment, kind)
        })
        .collect();
    let mut count = 0u64;
    let post_thumbnail = files
        .iter()
        .find_map(|(attachment, _)| attachment.thumbnail_url.clone());
    for (attachment, kind) in files {
        if existing.contains(&attachment.download_url) {
            continue;
        }
        let request = request_for_attachment(
            &attachment,
            kind,
            &post,
            &title,
            &creator_name,
            None,
            post_thumbnail.clone(),
        );
        if let Err(error) = enqueue(state, app, request).await {
            if matches!(error, AppError::PasswordRequired { .. }) {
                return Err(error);
            }
            tracing::warn!(%error, "could not queue post attachment");
        } else {
            count += 1;
        }
    }
    Ok(count)
}

pub async fn download_playlist(
    state: &AppState,
    app: &AppHandle,
    playlist_id: i64,
) -> AppResult<u64> {
    let db = Arc::clone(&state.db);
    let items = blocking(move || db.list_playlist_items(playlist_id)).await?;
    // Validate passwords before queueing anything, so a prompt cannot leave a
    // partially queued playlist that duplicates items when the user retries.
    for item in &items {
        if crate::infra::providers::proton::is_proton_url(&item.media_url) {
            state.proton.unlock(&item.media_url).await?;
        } else if crate::infra::providers::mega::password_key(&item.media_url).is_some() {
            state.mega.unlock(&item.media_url).await?;
        } else if crate::infra::providers::remote::nextcloud::password_key(&item.media_url)
            .is_some()
        {
            state.remote.unlock_nextcloud(&item.media_url).await?;
        }
    }
    let db = Arc::clone(&state.db);
    let existing = blocking(move || db.download_urls()).await?;
    let mut count = 0u64;
    for item in items {
        // A playlist can contain the same deferred media as an earlier
        // download. Never create a second record merely because the button
        // was pressed again.
        if item.local_path.is_some() || existing.contains(&item.media_url) {
            continue;
        }
        let request = DownloadRequest {
            url: item.media_url,
            file_name: item
                .media_path
                .rsplit('/')
                .next()
                .unwrap_or("media")
                .to_string(),
            title: item.title,
            creator_name: item.creator_name,
            service: item.service,
            creator_id: item.creator_id,
            post_id: item.post_id,
            playlist_id: Some(playlist_id),
            thumbnail_url: item.thumbnail_url,
            media_kind: item.media_kind,
            folder: None,
        };
        if let Err(error) = enqueue(state, app, request).await {
            if matches!(error, AppError::PasswordRequired { .. }) {
                return Err(error);
            }
            tracing::warn!(%error, "could not queue playlist item");
        } else {
            count += 1;
        }
    }
    Ok(count)
}

fn map_locked_attachment(attachment: &Attachment) -> AppError {
    let provider = match attachment.provider {
        crate::infra::providers::MediaProvider::Proton => "Proton Drive",
        crate::infra::providers::MediaProvider::Nextcloud => "Nextcloud",
        _ => "MEGA",
    };
    AppError::PasswordRequired {
        provider,
        url: attachment.url.clone(),
        rejected: false,
    }
}

#[cfg(test)]
fn post_files(
    cfg: &crate::shared::config::PawchiveConfig,
    post: &Post,
) -> Vec<(Attachment, MediaKind)> {
    post.all_files_including_direct()
        .into_iter()
        .filter_map(|file| Attachment::new(cfg, &file))
        // Preview-only files are rendered by the archive's image host and do
        // not exist on the file host. Queueing them only produces 404 failures.
        .filter(|attachment| !attachment.preview_only)
        .map(|attachment| {
            let kind = attachment.kind;
            (attachment, kind)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::paths::split_name;
    use super::worker::fetch_with_retry;
    use super::*;
    use crate::app::state::AppState;
    use crate::infra::pawchive_api::ApiClient;
    use crate::infra::sqlite::Db;
    use crate::shared::config::{NetworkSettings, PawchiveConfig};
    use std::sync::{Arc, Mutex, RwLock};
    use wiremock::matchers::method;
    use wiremock::{Mock, MockServer, ResponseTemplate};

    #[tokio::test]
    async fn retries_rate_limited_downloads() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .respond_with(ResponseTemplate::new(429))
            .up_to_n_times(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(b"ok"))
            .mount(&server)
            .await;
        let cfg = PawchiveConfig::default();
        let state = AppState {
            db: Arc::new(Db::open_in_memory().unwrap()),
            api: ApiClient::new(cfg.clone(), NetworkSettings::default()).unwrap(),
            cfg,
            settings: Arc::new(RwLock::new(Default::default())),
            cancellations: Arc::new(Mutex::new(Default::default())),
            downloads: Arc::new(Mutex::new(Default::default())),
            download_gate: Arc::new(tokio::sync::Semaphore::new(1)),
            http: reqwest::Client::new(),
            mega: crate::infra::providers::mega::MegaResolver::new(reqwest::Client::new()),
            proton: std::sync::Arc::new(crate::infra::providers::proton::ProtonResolver::new()),
            passwords: std::sync::Arc::new(
                crate::infra::provider_passwords::ProviderPasswords::in_memory(),
            ),
            remote: std::sync::Arc::new(crate::infra::providers::remote::RemoteResolver::new(
                reqwest::Client::new(),
            )),
            app_data_dir: std::env::temp_dir(),
            default_download_dir: std::env::temp_dir(),
            media_server: crate::infra::local_http::LocalMediaServer::test_instance(),
            post_media_cache: Arc::new(Default::default()),
            account: Arc::new(RwLock::new(None)),
        };
        let record = DownloadRecord {
            id: "test".into(),
            url: server.uri(),
            file_path: String::new(),
            file_name: String::new(),
            media_kind: String::new(),
            title: String::new(),
            creator_name: String::new(),
            service: String::new(),
            creator_id: String::new(),
            post_id: String::new(),
            playlist_id: None,
            thumbnail_url: None,
            total_bytes: None,
            downloaded_bytes: 0,
            status: "downloading".into(),
            error: None,
            created_at: 0,
            updated_at: 0,
        };
        let token = CancellationToken::new();
        let response = fetch_with_retry(&state, &record, &token).await.unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::OK);
    }

    #[tokio::test]
    async fn startup_cleanup_removes_interrupted_partials() {
        let dir = tempfile::tempdir().unwrap();
        let partial = dir.path().join("clip.mp4");
        std::fs::write(&partial, b"half a file").unwrap();
        let db = crate::infra::sqlite::Db::open_in_memory().unwrap();
        let record = DownloadRecord {
            id: "interrupted".into(),
            url: "https://example.com/clip.mp4".into(),
            file_path: partial.to_string_lossy().to_string(),
            file_name: "clip.mp4".into(),
            media_kind: "video".into(),
            title: "Clip".into(),
            creator_name: String::new(),
            service: String::new(),
            creator_id: String::new(),
            post_id: String::new(),
            playlist_id: None,
            thumbnail_url: None,
            total_bytes: Some(100),
            downloaded_bytes: 12,
            status: "downloading".into(),
            error: None,
            created_at: 0,
            updated_at: 0,
        };
        db.insert_download(&record).unwrap();
        let state = AppState {
            db: std::sync::Arc::new(db),
            api: ApiClient::new(PawchiveConfig::default(), NetworkSettings::default()).unwrap(),
            cfg: PawchiveConfig::default(),
            settings: Arc::new(RwLock::new(Default::default())),
            cancellations: Arc::new(Mutex::new(Default::default())),
            downloads: Arc::new(Mutex::new(Default::default())),
            download_gate: Arc::new(tokio::sync::Semaphore::new(1)),
            http: reqwest::Client::new(),
            mega: crate::infra::providers::mega::MegaResolver::new(reqwest::Client::new()),
            proton: std::sync::Arc::new(crate::infra::providers::proton::ProtonResolver::new()),
            passwords: std::sync::Arc::new(
                crate::infra::provider_passwords::ProviderPasswords::in_memory(),
            ),
            remote: std::sync::Arc::new(crate::infra::providers::remote::RemoteResolver::new(
                reqwest::Client::new(),
            )),
            app_data_dir: std::env::temp_dir(),
            default_download_dir: dir.path().to_path_buf(),
            media_server: crate::infra::local_http::LocalMediaServer::test_instance(),
            post_media_cache: Arc::new(Default::default()),
            account: Arc::new(RwLock::new(None)),
        };

        let paths = state.db.reset_stale_downloads().unwrap();
        assert_eq!(paths, vec![partial.to_string_lossy().to_string()]);
        let flipped = state.db.get_download("interrupted").unwrap().unwrap();
        assert_eq!(flipped.status, "failed");
        // The file was mid-write, so it must not survive as a fake completed
        // download that skip-existing would treat as already downloaded.
        remove_interrupted_partials(&state, paths).await;
        assert!(!partial.exists());
    }

    #[test]
    fn skips_preview_only_files() {
        let cfg = PawchiveConfig::default();
        let post: Post = serde_json::from_value(serde_json::json!({
            "id": "1",
            "user": "creator",
            "service": "patreon",
            "title": "Preview post",
            "file": {
                "name": "preview.png",
                "path": "/aa/bb/preview.png",
                "preview_only": true
            },
            "attachments": [{
                "name": "full.png",
                "path": "/cc/dd/full.png",
                "preview_only": false
            }]
        }))
        .unwrap();
        let files = post_files(&cfg, &post);
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].0.name, "full.png");
    }

    #[tokio::test]
    async fn reserved_names_do_not_overwrite() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("clip.mp4"), b"x").unwrap();
        let (name, path) = reserve_unique_path(dir.path(), "clip.mp4").await.unwrap();
        assert_eq!(name, "clip-1.mp4");
        assert!(path.exists());
        let (second, _) = reserve_unique_path(dir.path(), "clip.mp4").await.unwrap();
        assert_eq!(second, "clip-2.mp4");
    }

    #[test]
    fn split_names_handles_extensions() {
        assert_eq!(split_name("clip.mp4"), ("clip".into(), "mp4".into()));
        assert_eq!(split_name("clip"), ("clip".into(), String::new()));
    }

    #[test]
    fn creator_downloads_use_name_folders_and_retry_there() {
        let root = Path::new("/tmp/Downloads");
        assert_eq!(download_target_dir(root, None), root.to_path_buf());
        assert_eq!(download_target_dir(root, Some("Ada")), root.join("Ada"));

        let nested = root.join("Ada").join("clip.mp4");
        assert_eq!(retry_target_dir(root, &nested), root.join("Ada"));
        assert_eq!(
            retry_target_dir(root, &root.join("clip.mp4")),
            root.to_path_buf()
        );
        assert_eq!(
            retry_target_dir(root, Path::new("/tmp/elsewhere/clip.mp4")),
            root.to_path_buf()
        );

        let moved = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(moved.path().join("Ada")).unwrap();
        assert_eq!(
            retry_target_dir(moved.path(), Path::new("/old/Downloads/Ada/clip.mp4"),),
            moved.path().join("Ada")
        );
    }

    #[tokio::test]
    async fn clearing_downloads_keeps_completed_files() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = PawchiveConfig::default();
        let state = AppState {
            db: Arc::new(Db::open_in_memory().unwrap()),
            api: ApiClient::new(cfg.clone(), NetworkSettings::default()).unwrap(),
            cfg,
            settings: Arc::new(RwLock::new(Default::default())),
            cancellations: Arc::new(Mutex::new(Default::default())),
            downloads: Arc::new(Mutex::new(Default::default())),
            download_gate: Arc::new(tokio::sync::Semaphore::new(1)),
            http: reqwest::Client::new(),
            mega: crate::infra::providers::mega::MegaResolver::new(reqwest::Client::new()),
            proton: std::sync::Arc::new(crate::infra::providers::proton::ProtonResolver::new()),
            passwords: std::sync::Arc::new(
                crate::infra::provider_passwords::ProviderPasswords::in_memory(),
            ),
            remote: std::sync::Arc::new(crate::infra::providers::remote::RemoteResolver::new(
                reqwest::Client::new(),
            )),
            app_data_dir: dir.path().to_path_buf(),
            default_download_dir: dir.path().to_path_buf(),
            media_server: crate::infra::local_http::LocalMediaServer::test_instance(),
            post_media_cache: Arc::new(Default::default()),
            account: Arc::new(RwLock::new(None)),
        };
        let record = |id: &str, path: &Path, status: &str| DownloadRecord {
            id: id.into(),
            url: format!("https://example.test/{id}.mp4"),
            file_path: path.to_string_lossy().to_string(),
            file_name: path
                .file_name()
                .map(|name| name.to_string_lossy().to_string())
                .unwrap_or_default(),
            media_kind: "video".into(),
            title: id.into(),
            creator_name: "Ada".into(),
            service: "patreon".into(),
            creator_id: "1".into(),
            post_id: "2".into(),
            playlist_id: None,
            thumbnail_url: None,
            total_bytes: Some(4),
            downloaded_bytes: 4,
            status: status.into(),
            error: None,
            created_at: 0,
            updated_at: 0,
        };

        let completed_path = dir.path().join("keep.mp4");
        std::fs::write(&completed_path, b"media").unwrap();
        state
            .db
            .insert_download(&record("keep", &completed_path, "completed"))
            .unwrap();

        assert_eq!(clear_completed(&state).await.unwrap(), 1);
        assert!(completed_path.exists());
        assert!(state.db.list_downloads().unwrap().is_empty());

        let second_path = dir.path().join("keep-two.mp4");
        let partial_path = dir.path().join("partial.mp4.part");
        std::fs::write(&second_path, b"media").unwrap();
        std::fs::write(&partial_path, b"partial").unwrap();
        state
            .db
            .insert_download(&record("keep-two", &second_path, "completed"))
            .unwrap();
        state
            .db
            .insert_download(&record("partial", &partial_path, "downloading"))
            .unwrap();

        assert_eq!(clear_all(&state).await.unwrap(), 2);
        assert!(second_path.exists());
        assert!(!partial_path.exists());
        assert!(state.db.list_downloads().unwrap().is_empty());
    }

    fn downloadable(name: &str, kind: MediaKind, preview_only: bool, locked: bool) -> Attachment {
        let url = format!("https://file.pawchive.pw/data/aa/{name}");
        Attachment {
            name: name.into(),
            path: format!("/aa/{name}"),
            url: url.clone(),
            download_url: url,
            thumbnail_url: None,
            kind,
            provider: crate::infra::providers::MediaProvider::Pawchive,
            ext: "bin".into(),
            preview_only,
            locked,
            resolving: false,
            unavailable: false,
            local_path: None,
        }
    }

    #[test]
    fn filters_creator_downloads_by_kind_and_existing_urls() {
        let attachments = vec![
            downloadable("image.jpg", MediaKind::Image, false, false),
            downloadable("clip.mp4", MediaKind::Video, false, false),
            downloadable("preview.jpg", MediaKind::Image, true, false),
            downloadable("locked.jpg", MediaKind::Image, false, true),
            downloadable("image.jpg", MediaKind::Image, false, false),
            downloadable("track.mp3", MediaKind::Audio, false, false),
        ];
        let kinds: HashSet<String> = ["image", "audio"]
            .iter()
            .map(|kind| (*kind).to_string())
            .collect();
        let existing: HashSet<String> = ["https://file.pawchive.pw/data/aa/track.mp3".to_string()]
            .into_iter()
            .collect();
        let mut seen = HashSet::new();

        let existing_files: HashSet<String> = HashSet::new();
        let selected =
            select_download_attachments(attachments, &kinds, &existing, &existing_files, &mut seen);

        assert_eq!(selected.files.len(), 1);
        assert_eq!(selected.files[0].0.name, "image.jpg");
        assert_eq!(selected.skipped, 3);
        assert_eq!(selected.locked, 1);
    }

    #[test]
    fn skips_creator_files_that_already_exist_on_disk() {
        let attachments = vec![
            downloadable("existing.jpg", MediaKind::Image, false, false),
            downloadable("new.jpg", MediaKind::Image, false, false),
        ];
        let kinds: HashSet<String> = ["image".to_string()].into_iter().collect();
        let existing: HashSet<String> = HashSet::new();
        let existing_files: HashSet<String> = ["existing.jpg".to_string()].into_iter().collect();
        let mut seen = HashSet::new();

        let selected =
            select_download_attachments(attachments, &kinds, &existing, &existing_files, &mut seen);

        assert_eq!(selected.files.len(), 1);
        assert_eq!(selected.files[0].0.name, "new.jpg");
        assert_eq!(selected.skipped, 1);
    }
}
