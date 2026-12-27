//! Match rotating Pawchive links without changing other providers' identifiers.
use crate::app::state::AppState;
use crate::infra::providers::{provider_for_host, MediaProvider};
use crate::shared::error::{AppError, AppResult};
use crate::shared::models::Attachment;
use crate::shared::task::blocking;
use std::borrow::Cow;
use std::sync::Arc;
use tokio_util::sync::CancellationToken;
use url::Url;

const REFRESH: &str = "pawchive-refresh";

pub(crate) fn is_reference(raw: &str) -> bool {
    raw.strip_prefix("https://pawchive.pw/")
        .and_then(|path| path.strip_suffix("#pawchive-refresh"))
        .is_some_and(|path| !path.is_empty() && !path.contains(['?', '#']))
}

/// Keep the complete path, including the file's directory. Pawchive can move
/// a signed resource between CDN hosts. Shared folders on other providers
/// can identify their children by query or fragment and must stay intact.
pub(crate) fn reference(raw: &str) -> Cow<'_, str> {
    if !raw.contains('?') && !raw.ends_with(REFRESH) {
        return Cow::Borrowed(raw);
    }
    let Ok(url) = Url::parse(raw) else {
        return Cow::Borrowed(raw);
    };
    if url.scheme() != "https"
        || provider_for_host(url.host_str().unwrap_or_default()) != MediaProvider::Pawchive
    {
        return Cow::Borrowed(raw);
    }
    let mut signed = false;
    let mut expires = false;
    for (name, value) in url.query_pairs() {
        match name.as_ref() {
            "s" => signed = true,
            "e" => expires |= !value.is_empty(),
            _ => {}
        }
    }
    if (signed && expires) || (url.query().is_none() && url.fragment() == Some(REFRESH)) {
        Cow::Owned(format!("https://pawchive.pw{}#{REFRESH}", url.path()))
    } else {
        Cow::Borrowed(raw)
    }
}

/// Playlist paths may themselves be signed URLs when added from Downloads.
pub(crate) fn media_path(raw: &str) -> Cow<'_, str> {
    match reference(raw) {
        Cow::Owned(mut url) => {
            url.truncate(url.len() - REFRESH.len() - 1);
            Cow::Owned(url)
        }
        other => other,
    }
}

pub(crate) fn artwork(raw: Option<&str>) -> Option<&str> {
    raw.filter(|url| matches!(reference(url), Cow::Borrowed(_)))
}

pub(crate) struct Origin {
    pub service: String,
    pub creator: String,
    pub post: String,
    pub kind: String,
}

fn unavailable() -> AppError {
    AppError::Unavailable("This attachment is no longer available.".into())
}

pub(crate) async fn library_url<'a>(
    state: &AppState,
    raw: &'a str,
    refresh: bool,
    cancel: Option<&CancellationToken>,
) -> AppResult<Cow<'a, str>> {
    if !is_reference(raw) {
        return Ok(Cow::Borrowed(raw));
    }
    let key = raw.to_string();
    let db = Arc::clone(&state.db);
    let origin = blocking(move || db.archive_origin(&key))
        .await?
        .ok_or_else(unavailable)?;
    let file = renew(state, raw, &origin, refresh, cancel).await?;
    Ok(Cow::Owned(if reference(&file.download_url) == raw {
        file.download_url
    } else {
        file.url
    }))
}

/// Resolve exactly one attachment in its original post. Never try a file
/// with a similar name or issue an HTTP request for a saved reference.
pub(crate) async fn renew(
    state: &AppState,
    key: &str,
    origin: &Origin,
    refresh: bool,
    cancel: Option<&CancellationToken>,
) -> AppResult<Attachment> {
    if !is_reference(key)
        || origin.service.is_empty()
        || origin.creator.is_empty()
        || origin.post.is_empty()
    {
        return Err(unavailable());
    }
    if crate::features::posts::filters::is_creator_blocked(
        &origin.service,
        &origin.creator,
        &state.settings(),
    ) {
        return Err(AppError::Blocked);
    }
    let post = state
        .api
        .post_with_refresh(
            &origin.service,
            &origin.creator,
            &origin.post,
            cancel,
            refresh,
        )
        .await?;
    if post.service != origin.service || post.user != origin.creator || post.id != origin.post {
        return Err(unavailable());
    }
    let mut matches = post
        .all_files()
        .into_iter()
        .filter_map(|file| Attachment::new(&state.cfg, file))
        .filter(|file| {
            file.provider == MediaProvider::Pawchive
                && !file.preview_only
                && !file.unavailable
                && !file.locked
                && !file.resolving
                && file.kind.as_str() == origin.kind
                && (reference(&file.download_url) == key || reference(&file.url) == key)
        });
    let file = matches.next().ok_or_else(unavailable)?;
    if matches.next().is_some()
        || is_reference(&file.url)
        || is_reference(&file.download_url)
        || !matches!(
            crate::infra::providers::provider_for_url(&file.download_url),
            MediaProvider::Pawchive
        )
    {
        return Err(unavailable());
    }
    Ok(file)
}
