use super::{download_target_dir, enqueue};
use crate::app::state::AppState;
use crate::infra::archive_links;
use crate::shared::error::{AppError, AppResult};
use crate::shared::models::{Attachment, CreatorDownloadRequest, DownloadRequest, MediaKind, Post};
use crate::shared::security::safe_filename;
use crate::shared::task::blocking;
use std::collections::HashSet;
use std::path::Path;
use std::sync::Arc;
use tauri::AppHandle;

/// A source-specific batch of files, selected before anything is queued.
pub(crate) struct DownloadPlan {
    pub requests: Vec<DownloadRequest>,
    pub posts: u64,
    pub skipped: u64,
    pub locked: u64,
    pub failed: u64,
    pub folder: Option<String>,
    /// Post and playlist batches abort on the first password prompt. Creator
    /// batches count the locked files and keep going.
    pub fail_on_locked: bool,
}

impl DownloadPlan {
    fn new(folder: Option<String>, fail_on_locked: bool) -> Self {
        Self {
            requests: Vec::new(),
            posts: 0,
            skipped: 0,
            locked: 0,
            failed: 0,
            folder,
            fail_on_locked,
        }
    }
}

#[derive(Default)]
pub(crate) struct QueueOutcome {
    pub queued: u64,
    pub locked: u64,
    pub failed: u64,
}

struct SelectedDownloadAttachments {
    files: Vec<(Attachment, MediaKind)>,
    skipped: u64,
    locked: u64,
}

/// Queue the files from a plan. Selection, provider expansion and password
/// preflight already happened; this only reserves and schedules records.
pub(crate) async fn execute_plan(
    state: &AppState,
    app: &AppHandle,
    plan: DownloadPlan,
) -> AppResult<QueueOutcome> {
    let mut outcome = QueueOutcome::default();
    for request in plan.requests {
        match enqueue(state, app, request).await {
            Ok(_) => outcome.queued += 1,
            Err(error) => {
                if matches!(error, AppError::PasswordRequired { .. }) {
                    if plan.fail_on_locked {
                        return Err(error);
                    }
                    outcome.locked += 1;
                    continue;
                }
                tracing::warn!(%error, "could not queue download");
                outcome.failed += 1;
            }
        }
    }
    Ok(outcome)
}

pub(crate) async fn plan_post(
    state: &AppState,
    service: &str,
    creator_id: &str,
    post_id: &str,
) -> AppResult<DownloadPlan> {
    let post = state.api.post(service, creator_id, post_id, None).await?;
    if crate::features::posts::filters::is_creator_blocked(
        &post.service,
        &post.user,
        &state.settings(),
    ) {
        return Err(AppError::Blocked);
    }
    let creator_name = creator_name(state, service, creator_id).await?;
    let title = post_title(&post);
    let attachments = post_attachments(state, &post).await;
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

    let mut plan = DownloadPlan::new(None, true);
    plan.posts = 1;
    let post_thumbnail = attachments
        .iter()
        .find_map(|attachment| attachment.thumbnail_url.clone());
    for attachment in attachments
        .into_iter()
        .filter(|attachment| !attachment.preview_only)
    {
        if existing.contains(archive_links::reference(&attachment.download_url).as_ref()) {
            plan.skipped += 1;
            continue;
        }
        let kind = attachment.kind;
        plan.requests.push(request_for_attachment(
            &attachment,
            kind,
            &post,
            &title,
            &creator_name,
            None,
            post_thumbnail.clone(),
        ));
    }
    Ok(plan)
}

pub(crate) async fn plan_playlist(state: &AppState, playlist_id: i64) -> AppResult<DownloadPlan> {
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
    let mut plan = DownloadPlan::new(None, true);
    for item in items {
        // A playlist can contain the same deferred media as an earlier
        // download. Never create a second record merely because the button
        // was pressed again.
        if item.local_path.is_some() || existing.contains(&item.media_url) {
            plan.skipped += 1;
            continue;
        }
        plan.requests.push(DownloadRequest {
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
        });
    }
    Ok(plan)
}

pub(crate) async fn plan_creator(
    state: &AppState,
    request: CreatorDownloadRequest,
) -> AppResult<DownloadPlan> {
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
    let creator_name = creator_name(state, &service, &creator_id).await?;
    let folder = {
        let sanitized = safe_filename(&creator_name);
        if sanitized.trim().is_empty() {
            creator_id.clone()
        } else {
            sanitized
        }
    };

    let mut plan = DownloadPlan::new(Some(folder.clone()), false);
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
                plan.failed += 1;
                continue;
            }
        };
        plan.posts += 1;
        let title = post_title(&post);
        let mut attachments = post_attachments(state, &post).await;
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
        plan.skipped += selection.skipped;
        plan.locked += selection.locked;
        for (attachment, kind) in selection.files {
            plan.requests.push(request_for_attachment(
                &attachment,
                kind,
                &post,
                &title,
                &creator_name,
                Some(folder.clone()),
                post_thumbnail.clone(),
            ));
        }
    }
    Ok(plan)
}

async fn post_attachments(state: &AppState, post: &Post) -> Vec<Attachment> {
    let attachments: Vec<Attachment> = post
        .all_files_including_direct()
        .into_iter()
        .filter_map(|file| Attachment::new(&state.cfg, &file))
        .collect();
    // A post may link a Drive, MEGA or Proton Drive folder instead of
    // individual files. Expand it before selection so every contained file is
    // considered.
    crate::infra::providers::remote::expand_folders(
        &state.mega,
        &state.proton,
        &state.remote,
        attachments,
    )
    .await
}

async fn creator_name(state: &AppState, service: &str, creator_id: &str) -> AppResult<String> {
    let db = Arc::clone(&state.db);
    let lookup_service = service.to_string();
    let lookup_creator = creator_id.to_string();
    Ok(
        blocking(move || db.get_creator(&lookup_service, &lookup_creator))
            .await?
            .map(|creator| creator.name)
            .filter(|name| !name.trim().is_empty())
            .unwrap_or_else(|| creator_id.to_string()),
    )
}

fn post_title(post: &Post) -> String {
    if post.title.trim().is_empty() {
        "Untitled post".to_string()
    } else {
        post.title.clone()
    }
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

/// Resolve provider metadata before the media-type filter runs. Without this,
/// a Drive/Dropbox/MEGA link with no filename extension is classified as
/// "other" and dropped before `enqueue` gets a chance to discover its real
/// kind.
async fn resolve_download_kinds(state: &AppState, attachments: Vec<Attachment>) -> Vec<Attachment> {
    let mut attachments = attachments;
    let mut jobs = tokio::task::JoinSet::<(usize, Attachment)>::new();
    for index in 0..attachments.len() {
        if !attachments[index].needs_kind_resolution() {
            continue;
        }
        // Limit allocated tasks and retained results as well as active requests.
        if jobs.len() >= 4 {
            if let Some(Ok((finished, result))) = jobs.join_next().await {
                attachments[finished] = result;
            }
        }
        let state = state.clone();
        let mut attachment = attachments[index].clone();
        jobs.spawn(async move {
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
            attachments[index] = attachment;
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
        let url = archive_links::reference(&attachment.download_url);
        let existing_file = !attachment.name.trim().is_empty()
            && existing_files.contains(&safe_filename(&attachment.name));
        if existing.contains(url.as_ref()) || existing_file || !seen.insert(url.into_owned()) {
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
mod tests {
    use super::select_download_attachments;
    use crate::shared::models::{Attachment, MediaKind};
    use std::collections::HashSet;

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
    fn rotating_signatures_do_not_queue_duplicate_files() {
        let mut first = downloadable("clip.mp4", MediaKind::Video, false, false);
        first.download_url = "https://t1.pawchive.pw/d/hash/clip.mp4?s=old&e=1".into();
        let mut second = first.clone();
        second.download_url = "https://t2.pawchive.pw/d/hash/clip.mp4?e=2&s=renewed".into();
        let mut third = first.clone();
        third.download_url = "https://t2.pawchive.pw/d/other/clip.mp4?e=2&s=other".into();
        let mut seen = HashSet::new();
        let selected = select_download_attachments(
            vec![first, second, third],
            &HashSet::new(),
            &HashSet::new(),
            &HashSet::new(),
            &mut seen,
        );
        assert_eq!(selected.skipped, 1);
        assert_eq!(selected.files.len(), 2);
        let next = select_download_attachments(
            vec![selected.files[0].0.clone()],
            &HashSet::new(),
            &HashSet::from(["https://pawchive.pw/d/hash/clip.mp4#pawchive-refresh".into()]),
            &HashSet::new(),
            &mut HashSet::new(),
        );
        assert_eq!(next.skipped, 1);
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
