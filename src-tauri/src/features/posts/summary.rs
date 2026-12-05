use crate::app::state::AppState;
use crate::infra::sqlite::Db;
use crate::shared::config::PAGE_SIZE;
use crate::shared::error::AppResult;
use crate::shared::models::{MediaFilter, MediaKind, Post, PostPage, PostSummary};
use crate::shared::task::blocking;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock};

#[cfg(test)]
pub(crate) fn creator_lookup(st: &AppState, posts: &[Post]) -> HashMap<(String, String), String> {
    lookup_creator_names(&st.db, distinct_creator_keys(posts))
}

/// Same creator-name batch as `creator_lookup`, but the whole run of
/// per-creator queries executes once on the blocking pool instead of the
/// Tokio worker thread. Like `creator_lookup`, lookup failures only leave
/// the matching name unset.
pub(crate) async fn creator_lookup_blocking(
    db: Arc<Db>,
    posts: &[Post],
) -> HashMap<(String, String), String> {
    creator_names_blocking(db, distinct_creator_keys(posts)).await
}

/// Same, for callers that only have (service, creator id) pairs.
pub(crate) async fn creator_names_blocking(
    db: Arc<Db>,
    keys: Vec<(String, String)>,
) -> HashMap<(String, String), String> {
    blocking(move || Ok(lookup_creator_names(&db, keys)))
        .await
        .unwrap_or_default()
}

/// Distinct (service, creator id) pairs in feed order.
fn distinct_creator_keys(posts: &[Post]) -> Vec<(String, String)> {
    let mut seen = HashSet::new();
    let mut keys = Vec::new();
    for post in posts {
        let key = (post.service.clone(), post.user.clone());
        if seen.insert(key.clone()) {
            keys.push(key);
        }
    }
    keys
}

fn lookup_creator_names(db: &Db, keys: Vec<(String, String)>) -> HashMap<(String, String), String> {
    let mut map = HashMap::new();
    for (service, user) in &keys {
        if let Ok(Some(creator)) = db.get_creator(service, user) {
            map.insert((service.clone(), user.clone()), creator.name);
        }
    }
    map
}

fn thumbnail_for_file(st: &AppState, file: &crate::shared::models::FileRef) -> Option<String> {
    if crate::shared::models::media_kind_for_file(file) != MediaKind::Image {
        return None;
    }
    if let Some(temp) = file.temp_url() {
        if let Ok(url) = crate::shared::security::validate_media_remote_url(temp) {
            return Some(url.to_string());
        }
    }
    if file.path.starts_with("https://") {
        Some(file.path.clone())
    } else if !file.path.trim().is_empty() {
        Some(st.cfg.thumbnail_url(&file.path))
    } else {
        None
    }
}

pub(crate) fn post_thumbnail(st: &AppState, post: &Post) -> Option<String> {
    post.all_files_including_direct()
        .iter()
        .find_map(|file| thumbnail_for_file(st, file))
}

fn post_summaries(
    st: &AppState,
    posts: &[Post],
    names: &HashMap<(String, String), String>,
) -> Vec<PostSummary> {
    posts
        .iter()
        .map(|post| {
            PostSummary::from_post(
                &st.cfg,
                post,
                names
                    .get(&(post.service.clone(), post.user.clone()))
                    .cloned(),
            )
        })
        .collect()
}

/// Unfiltered creator post feed with the whole creator-name batch resolved
/// once on the blocking pool. Use from async contexts.
pub(crate) async fn build_post_page_unfiltered_blocking(
    st: &AppState,
    posts: Vec<Post>,
    offset: i64,
) -> AppResult<PostPage> {
    let has_more = posts.len() as i64 >= PAGE_SIZE;
    let names = creator_lookup_blocking(Arc::clone(&st.db), &posts).await;
    Ok(PostPage {
        items: post_summaries(st, &posts, &names),
        offset,
        has_more,
    })
}

fn filtered_post_page(
    st: &AppState,
    posts: &[Post],
    offset: i64,
    has_more: bool,
    names: &HashMap<(String, String), String>,
    creator_feed: bool,
) -> PostPage {
    let mut settings = st.settings();
    if creator_feed {
        // Creator pages apply their effective media, unavailable and keyword
        // filters in the client. The backend must not remove posts first or a
        // per-creator override could not restore a post the main setting hid.
        settings.hidden_keywords.clear();
        settings.media_filter = MediaFilter::All;
        settings.hide_no_media = false;
        settings.hide_unavailable_posts = false;
    }
    let show_filtered = !creator_feed && settings.shows_filtered_posts_general();
    let items = posts
        .iter()
        .filter_map(|post| {
            if crate::features::posts::filters::is_creator_blocked(
                &post.service,
                &post.user,
                &settings,
            ) {
                return None;
            }
            let creator_name = names
                .get(&(post.service.clone(), post.user.clone()))
                .cloned();
            let hidden = crate::features::posts::filters::is_hidden(
                post,
                creator_name.as_deref(),
                &settings,
            );
            if hidden && !show_filtered {
                return None;
            }
            let mut summary = PostSummary::from_post(&st.cfg, post, creator_name);
            summary.filtered_out = hidden;
            Some(summary)
        })
        .collect();
    PostPage {
        items,
        offset,
        has_more,
    }
}

/// Test-only sync twin; production callers use `build_post_page_blocking`
/// so the creator-name batch runs on the blocking pool.
#[cfg(test)]
pub(crate) fn build_post_page(
    st: &AppState,
    posts: Vec<Post>,
    offset: i64,
    creator_feed: bool,
) -> AppResult<PostPage> {
    let has_more = posts.len() as i64 >= PAGE_SIZE;
    let names = creator_lookup(st, &posts);
    Ok(filtered_post_page(
        st,
        &posts,
        offset,
        has_more,
        &names,
        creator_feed,
    ))
}

/// `build_post_page` with the creator-name batch on the blocking pool. Use
/// from async contexts.
pub(crate) async fn build_post_page_blocking(
    st: &AppState,
    posts: &[Post],
    offset: i64,
    creator_feed: bool,
) -> AppResult<PostPage> {
    let has_more = posts.len() as i64 >= PAGE_SIZE;
    let names = creator_lookup_blocking(Arc::clone(&st.db), posts).await;
    Ok(filtered_post_page(
        st,
        posts,
        offset,
        has_more,
        &names,
        creator_feed,
    ))
}

/// Thumbnail lookups are best-effort. Remember failures for the rest of the
/// process so polling the Downloads page cannot hammer the API for posts that
/// simply do not contain an image.
static THUMBNAIL_ATTEMPTS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();

pub(crate) fn thumbnail_attempted(key: &str) -> bool {
    THUMBNAIL_ATTEMPTS
        .get_or_init(|| Mutex::new(HashSet::new()))
        .lock()
        .map(|attempts| attempts.contains(key))
        .unwrap_or(false)
}

pub(crate) fn mark_thumbnail_attempted(key: &str) {
    if let Ok(mut attempts) = THUMBNAIL_ATTEMPTS
        .get_or_init(|| Mutex::new(HashSet::new()))
        .lock()
    {
        attempts.insert(key.to_string());
    }
}
