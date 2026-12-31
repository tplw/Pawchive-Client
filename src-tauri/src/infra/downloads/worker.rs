use super::paths::remove_if_inside;
use super::resume;
use super::{fresh_resolved, Destination, ResolvedDownload, ResolvedSource};
use crate::app::state::AppState;
use crate::infra::archive_links;
use crate::infra::transfer::DownloadMeter;
use crate::shared::error::{AppError, AppResult};
use crate::shared::models::{now_ts, DownloadRecord};
use crate::shared::task::blocking;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncWriteExt, BufWriter};
use tokio_util::sync::CancellationToken;

/// Remove a worker only when the map still points at its own token. A retry can
/// replace the token for the same download id while an older worker drains.
fn remove_worker_token(state: &AppState, id: &str, token: &Arc<CancellationToken>) {
    if let Ok(mut map) = state.downloads.lock() {
        if map
            .get(id)
            .is_some_and(|current| Arc::ptr_eq(current, token))
        {
            map.remove(id);
            state.download_gate.take_pause(id);
        }
    }
}

pub(super) async fn run(
    state: AppState,
    app: AppHandle,
    mut destination: Destination,
    mut record: DownloadRecord,
    token: Arc<CancellationToken>,
    resolved: Option<ResolvedDownload>,
) {
    let notify = |row: &DownloadRecord| {
        let _ = app.emit("download://progress", row);
    };
    let result = run_transfer(
        &state,
        &notify,
        &mut destination,
        &mut record,
        &token,
        resolved,
    )
    .await;
    let record_id = record.id.clone();
    use super::background::DownloadOutcome;
    let outcome = match result {
        Ok(meter) if !token.is_cancelled() => {
            let db = Arc::clone(&state.db);
            let finished = record.clone();
            match blocking(move || {
                let expected = finished
                    .expected_bytes()
                    .unwrap_or(finished.downloaded_bytes);
                let digest = meter.finish(expected as u64)?;
                let metadata = std::fs::symlink_metadata(&finished.file_path)?;
                if !metadata.is_file() || metadata.len() != expected as u64 {
                    return Err(AppError::Io(
                        "Downloaded file changed before completion".into(),
                    ));
                }
                db.complete_download(&finished, &digest, &super::integrity::stamp(&metadata))
            })
            .await
            {
                Ok(()) => {
                    record.status = "completed".into();
                    record.updated_at = now_ts();
                    let _ = app.emit("download://complete", record);
                    DownloadOutcome::Completed
                }
                Err(AppError::Cancelled) => DownloadOutcome::Cancelled,
                Err(error) => {
                    // The bytes are complete. Do not destroy them on a DB error.
                    finish_error(
                        &state,
                        &app,
                        &record,
                        &format!("could not save the completed download: {error}"),
                    )
                    .await;
                    DownloadOutcome::Failed
                }
            }
        }
        Ok(_) | Err(AppError::Cancelled) => {
            if destination.can_cleanup(Path::new(&record.file_path)).await {
                remove_active_file(&state, &destination.root, &record).await;
            }
            let db = Arc::clone(&state.db);
            let id = record.id.clone();
            let total = record.total_bytes;
            let status = if state.download_gate.take_pause(&id) {
                "paused"
            } else {
                "cancelled"
            };
            if status == "cancelled" {
                resume::discard(&state.app_data_dir, &id).await;
            }
            let kept = resume::retained_bytes(&state.app_data_dir, &id).await;
            if blocking(move || db.update_download(&id, kept, total, status, None))
                .await
                .is_ok()
            {
                record.status = status.into();
                record.downloaded_bytes = kept;
                record.updated_at = now_ts();
                let _ = app.emit("download://progress", record);
            }
            DownloadOutcome::Cancelled
        }
        Err(error) => {
            if destination.can_cleanup(Path::new(&record.file_path)).await {
                remove_active_file(&state, &destination.root, &record).await;
            }
            finish_error(&state, &app, &record, &error.to_string()).await;
            DownloadOutcome::Failed
        }
    };
    // Remove the worker only after its final file/DB work. Callers such as
    // `delete` and `clear_all` wait for this map entry, so removing it earlier
    // would let them race the worker's own cleanup.
    remove_worker_token(&state, &record_id, &token);
    super::background::download_finished(&state, &app, outcome);
}

/// Only clean up the reservation still owned by this queued or active attempt.
pub(super) async fn remove_active_file(state: &AppState, root: &Path, record: &DownloadRecord) {
    let db = Arc::clone(&state.db);
    let id = record.id.clone();
    let owned = blocking(move || db.get_download(&id))
        .await
        .ok()
        .flatten()
        .is_some_and(|row| {
            row.file_path == record.file_path
                && matches!(row.status.as_str(), "queued" | "downloading")
        });
    if owned {
        remove_if_inside(root, Path::new(&record.file_path)).await;
    }
}

pub(super) async fn run_transfer(
    state: &AppState,
    notify: &(dyn Fn(&DownloadRecord) + Sync),
    destination: &mut Destination,
    record: &mut DownloadRecord,
    token: &CancellationToken,
    mut resolved: Option<ResolvedDownload>,
) -> AppResult<DownloadMeter> {
    let mut restoring = record.error.as_deref() == Some(super::WAITING);
    loop {
        let Some(slot) = state.download_gate.acquire(&record.id, token).await else {
            return Err(AppError::Cancelled);
        };
        if !restoring && destination.connected().await {
            tokio::select! {
                _ = token.cancelled() => return Err(AppError::Cancelled),
                _ = tokio::time::sleep(Duration::from_millis(350)) => {}
            }
            let watch = destination.clone();
            let result = tokio::select! {
                // Allocate the provider transfer future only after acquiring a slot.
                result = Box::pin(download_file(state,notify,record,token,resolved.take(),destination)) => result,
                _ = watch.disconnected(), if watch.binding.is_some() => Err(AppError::Io("Download drive disconnected".into())),
            };
            if result.is_ok()
                || matches!(result, Err(AppError::Cancelled))
                || destination.connected().await
            {
                return result;
            }
        }
        // Leave the queue slot available to other jobs while the drive is
        // gone. The worker token remains live for Pause, Cancel and Clear.
        drop(slot);
        destination.opened = false;
        if token.is_cancelled() {
            return Err(AppError::Cancelled);
        }
        if !restoring {
            record.status = "queued".into();
            record.error = Some(super::WAITING.into());
            record.downloaded_bytes = resume::retained_bytes(&state.app_data_dir, &record.id).await;
            record.updated_at = now_ts();
            let db = state.db.clone();
            let queued = record.clone();
            let drive = destination.clone();
            blocking(move || db.wait_for_drive(&queued, &drive)).await?;
            notify(record);
        }
        destination.wait(token, || state.download_dir()).await?;
        if token.is_cancelled() {
            return Err(AppError::Cancelled);
        }
        destination.prepare_retry(state, record).await?;
        record.error = None;
        record.downloaded_bytes = resume::retained_bytes(&state.app_data_dir, &record.id).await;
        record.updated_at = now_ts();
        notify(record);
        // A provider URL may have expired during the wait.
        resolved = None;
        restoring = false;
        state.download_gate.register(&record.id);
    }
}

async fn download_file(
    state: &AppState,
    notify: &(dyn Fn(&DownloadRecord) + Sync),
    record: &mut DownloadRecord,
    token: &CancellationToken,
    resolved: Option<ResolvedDownload>,
    destination: &mut Destination,
) -> AppResult<DownloadMeter> {
    // Progress events carry the whole record, so keep the in-memory status in
    // sync with the DB row before the first event is emitted.
    record.status = "downloading".into();
    record.updated_at = now_ts();
    if let Some((part, size)) = resume::ready(&state.app_data_dir, &record.id).await {
        record.total_bytes = Some(size as i64);
        record.downloaded_bytes = size as i64;
        let db = state.db.clone();
        let id = record.id.clone();
        blocking(move || {
            db.update_download(&id, size as i64, Some(size as i64), "downloading", None)
        })
        .await?;
        notify(record);
        return publish_stage(state, record, destination, &part, size, token).await;
    }
    let resolved = fresh_resolved(resolved);
    let mut prior = resume::load(&state.app_data_dir, &record.id).await;
    match crate::infra::providers::resolution_kind(&record.url) {
        crate::infra::providers::ResolutionKind::Mega => {
            let file = match resolved {
                Some(ResolvedSource::Mega(file)) => file,
                _ => tokio::select! {
                    _ = token.cancelled() => return Err(AppError::Cancelled),
                    file = state.mega.resolve(&record.url) => file?,
                },
            };
            return download_mega_file(state, notify, record, token, file, destination).await;
        }
        crate::infra::providers::ResolutionKind::Proton => {
            let file = match resolved {
                Some(ResolvedSource::Proton(file)) => *file,
                _ => tokio::select! {
                    _ = token.cancelled() => return Err(AppError::Cancelled),
                    file = state.proton.resolve(&record.url) => file?,
                },
            };
            return download_proton_file(state, notify, record, token, file, destination).await;
        }
        crate::infra::providers::ResolutionKind::Remote => {
            // Provider metadata resolution can take seconds. Let a cancel
            // abort it instead of letting the worker finish the resolve as a
            // zombie that resurrects the record afterwards.
            let media = match resolved {
                Some(ResolvedSource::Remote(media)) => media,
                _ => tokio::select! {
                    _ = token.cancelled() => return Err(AppError::Cancelled),
                    media = state.remote.resolve(&record.url) => media?,
                },
            };
            loop {
                let request = resume::request(
                    media
                        .apply_headers(state.http.get(&media.url))
                        .header(reqwest::header::ACCEPT, "*/*"),
                    prior.as_ref(),
                );
                let response = tokio::select! {
                    _ = token.cancelled() => return Err(AppError::Cancelled),
                    response = tokio::time::timeout(Duration::from_secs(120), request.send()) => {
                        match response {
                            Ok(response) => response.map_err(|error| {
                                AppError::Network(crate::shared::security::network_error_message(&error))
                            })?,
                            Err(_) => return Err(AppError::Timeout),
                        }
                    }
                };
                if prior.as_ref().is_some_and(|p| !p.matches(&response)) {
                    prior = None;
                    if response.status() != reqwest::StatusCode::OK {
                        continue;
                    }
                }
                if !response.status().is_success()
                    && response.status() != reqwest::StatusCode::PARTIAL_CONTENT
                {
                    return Err(AppError::Unavailable(format!(
                        "{} answered HTTP {}",
                        media.provider.as_str(),
                        response.status().as_u16()
                    )));
                }
                return save_download_response(
                    state,
                    notify,
                    record,
                    response,
                    Some(media.size as i64),
                    prior,
                    token,
                    destination,
                )
                .await;
            }
        }
        crate::infra::providers::ResolutionKind::None => {}
    }
    let mut response = fetch_with_retry(state, record, token, prior.as_ref()).await?;
    if prior.as_ref().is_some_and(|p| !p.matches(&response)) {
        prior = None;
        if response.status() != reqwest::StatusCode::OK {
            response = fetch_with_retry(state, record, token, None).await?;
        }
    }
    save_download_response(
        state,
        notify,
        record,
        response,
        None,
        prior,
        token,
        destination,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn save_download_response(
    state: &AppState,
    notify: &(dyn Fn(&DownloadRecord) + Sync),
    record: &mut DownloadRecord,
    response: reqwest::Response,
    known_total: Option<i64>,
    prior: Option<resume::Partial>,
    token: &CancellationToken,
    destination: &mut Destination,
) -> AppResult<DownloadMeter> {
    let offset = prior.as_ref().map_or(0, |p| p.offset);
    let status = response.status();
    if crate::infra::media::is_html_content_type(response.headers()) {
        return Err(AppError::Unavailable(
            "the file host returned a web page instead of media".into(),
        ));
    }
    let range = crate::infra::media::content_range(response.headers());
    if status == reqwest::StatusCode::PARTIAL_CONTENT {
        let Some((start, end, total)) = range else {
            return Err(AppError::Network(
                "the file host returned a partial response without a valid range".into(),
            ));
        };
        if start != offset || end.saturating_add(1) != total {
            return Err(AppError::Network(format!(
                "the file host returned a partial range ({start}-{end}/{total})"
            )));
        }
        if let Some(expected) = known_total {
            if expected < 0 || expected as u64 != total {
                return Err(AppError::Network(
                    "the file host returned a range that does not match the file size".into(),
                ));
            }
        }
    }
    record.total_bytes = known_total
        .or_else(|| range.map(|(_, _, total)| total as i64))
        .or_else(|| response.content_length().map(|v| v as i64));
    if record.total_bytes == Some(0) {
        return Err(AppError::Network(
            "the file host returned an empty file".into(),
        ));
    }
    {
        let db = Arc::clone(&state.db);
        let id = record.id.clone();
        let total = record.total_bytes;
        blocking(move || db.update_download(&id, offset as i64, total, "downloading", None))
            .await?;
    }
    let can_stage = super::storage::preflight(
        Path::new(&record.file_path),
        Some(&state.app_data_dir),
        record.total_bytes.map(|n| n as u64),
        offset,
    )
    .await?;
    let staged = if can_stage {
        resume::open(
            &state.app_data_dir,
            &record.id,
            &response,
            record.total_bytes,
            prior,
        )
        .await?
    } else {
        // Only a fresh request may bypass staging. Never discard a
        // resumable prefix merely because storage is temporarily low.
        None
    };
    let (file, part) = match staged {
        Some((file, path)) => (file, Some(path)),
        None => (destination.open(Path::new(&record.file_path)).await?, None),
    };
    let mut meter = DownloadMeter::new(state.media_server.priority());
    let mut file = BufWriter::with_capacity(1024 * 1024, file);
    let downloaded = {
        let total = record.total_bytes.map(|value| value as u64);
        let mut progress = crate::infra::transfer::TransferProgress::Download {
            state,
            notify,
            record: &mut *record,
            // A staged file can include a verified prefix from a previous
            // attempt. Hash it during the existing copy to its final path.
            meter: part.is_none().then_some(&mut meter),
            last_emit: Instant::now(),
        };
        let mut response = response;
        let priority = state.media_server.priority();
        let result = crate::infra::transfer::copy_suffix(
            &mut response,
            &mut file,
            Some(token),
            (offset, None),
            total,
            "file",
            Some(&mut progress),
            part.is_some().then_some(priority.as_ref()),
        )
        .await;
        if result.is_err() && part.is_some() {
            let _ = file.flush().await;
        }
        match result? {
            crate::infra::transfer::TransferOutcome::Complete(downloaded)
            | crate::infra::transfer::TransferOutcome::Limit(downloaded) => downloaded,
        }
    };
    record.downloaded_bytes = downloaded as i64;
    file.flush()
        .await
        .map_err(|e| AppError::Io(format!("could not flush file: {e}")))?;
    // A connection can drop mid-body without surfacing an error. Treat a short
    // body as a failure so a truncated file is never marked completed.
    if record.downloaded_bytes == 0 {
        return Err(AppError::Network(
            "the file host returned an empty response".into(),
        ));
    }
    if let Some(total) = record.total_bytes {
        if total > 0 && record.downloaded_bytes != total {
            return Err(AppError::Network(
                "the download ended before the full file was received".into(),
            ));
        }
    }
    if let Some(part) = part {
        file.get_ref().sync_data().await?;
        drop(file);
        resume::mark_ready(&part, downloaded).await?;
        return publish_stage(state, record, destination, &part, downloaded, token).await;
    }
    if !can_stage {
        resume::discard(&state.app_data_dir, &record.id).await;
    }
    Ok(meter)
}

async fn publish_stage(
    state: &AppState,
    record: &DownloadRecord,
    destination: &mut Destination,
    part: &Path,
    size: u64,
    token: &CancellationToken,
) -> AppResult<DownloadMeter> {
    super::storage::preflight(Path::new(&record.file_path), None, Some(size), 0).await?;
    let mut source = tokio::fs::File::open(part).await?;
    let mut target = destination.open(Path::new(&record.file_path)).await?;
    let mut meter = DownloadMeter::new(state.media_server.priority());
    let copied = tokio::select! {
        _ = token.cancelled() => return Err(AppError::Cancelled),
        result = super::integrity::copy_verified(&mut source, &mut target, &mut meter) => result?,
    };
    target.flush().await?;
    target.sync_data().await?;
    if copied != size || !destination.owns(Path::new(&record.file_path)).await {
        return Err(AppError::Io("Incomplete local download copy".into()));
    }
    drop(source);
    resume::discard(&state.app_data_dir, &record.id).await;
    Ok(meter)
}

async fn download_mega_file(
    state: &AppState,
    notify: &(dyn Fn(&DownloadRecord) + Sync),
    record: &mut DownloadRecord,
    token: &CancellationToken,
    file: crate::infra::providers::mega::MegaFile,
    destination: &mut Destination,
) -> AppResult<DownloadMeter> {
    super::storage::preflight(Path::new(&record.file_path), None, Some(file.size), 0).await?;
    record.total_bytes = Some(file.size as i64);
    {
        let db = Arc::clone(&state.db);
        let id = record.id.clone();
        let total = record.total_bytes;
        blocking(move || db.update_download(&id, 0, total, "downloading", None)).await?;
    }
    let path = PathBuf::from(&record.file_path);
    let mut meter = DownloadMeter::new(state.media_server.priority());
    let mut last_emit = Instant::now();
    let (_, downloaded) = crate::infra::providers::mega::download_resolved_to_path(
        &state.mega,
        file,
        &path,
        u64::MAX,
        Some(token),
        Some((destination.open(&path).await?, &mut meter)),
        |downloaded, _total| {
            record.downloaded_bytes = downloaded as i64;
            if last_emit.elapsed() >= Duration::from_millis(220) {
                last_emit = Instant::now();
                // Keep progress events on the UI path. The final completion
                // write persists the authoritative byte count; doing a
                // synchronous SQLite write here would block the async worker.
                notify(record);
            }
        },
    )
    .await?;
    record.downloaded_bytes = downloaded as i64;
    Ok(meter)
}

async fn download_proton_file(
    state: &AppState,
    notify: &(dyn Fn(&DownloadRecord) + Sync),
    record: &mut DownloadRecord,
    token: &CancellationToken,
    file: crate::infra::providers::proton::ProtonFile,
    destination: &mut Destination,
) -> AppResult<DownloadMeter> {
    super::storage::preflight(Path::new(&record.file_path), None, Some(file.size), 0).await?;
    record.total_bytes = Some(file.size as i64);
    {
        let db = Arc::clone(&state.db);
        let id = record.id.clone();
        let total = record.total_bytes;
        blocking(move || db.update_download(&id, 0, total, "downloading", None)).await?;
    }
    let path = PathBuf::from(&record.file_path);
    let mut meter = DownloadMeter::new(state.media_server.priority());
    let mut last_emit = Instant::now();
    let (_, downloaded) = crate::infra::providers::proton::download_resolved_to_path(
        file,
        &path,
        u64::MAX,
        Some(token),
        Some((destination.open(&path).await?, &mut meter)),
        |downloaded, _total| {
            record.downloaded_bytes = downloaded as i64;
            if last_emit.elapsed() >= Duration::from_millis(220) {
                last_emit = Instant::now();
                notify(record);
            }
        },
    )
    .await?;
    record.downloaded_bytes = downloaded as i64;
    Ok(meter)
}

pub(super) async fn fetch_with_retry(
    state: &AppState,
    record: &DownloadRecord,
    token: &CancellationToken,
    prior: Option<&resume::Partial>,
) -> AppResult<reqwest::Response> {
    let mut attempt = 0u32;
    let key = archive_links::reference(&record.url);
    let renew = |refresh| async move {
        let origin = archive_links::Origin {
            service: record.service.clone(),
            creator: record.creator_id.clone(),
            post: record.post_id.clone(),
            kind: record.media_kind.clone(),
        };
        archive_links::renew(
            state,
            &archive_links::reference(&record.url),
            &origin,
            refresh,
            Some(token),
        )
        .await
        .map(|file| file.download_url)
    };
    let mut url = if archive_links::is_reference(&record.url) {
        renew(false).await?
    } else {
        record.url.clone()
    };
    let mut refreshed = false;
    loop {
        // DDoS Guard on the file host rate-limits bursts. Space requests out and
        // retry 429/5xx responses instead of surfacing a failed download.
        if attempt > 0 {
            let wait = Duration::from_secs(2u64.pow(attempt.min(4)));
            tokio::select! {
                _ = token.cancelled() => return Err(AppError::Cancelled),
                _ = tokio::time::sleep(wait) => {}
            }
        }
        let response = tokio::select! {
            _ = token.cancelled() => return Err(AppError::Cancelled),
            response = tokio::time::timeout(
                Duration::from_secs(120),
                resume::request(state
                    .http
                    .get(&url)
                    .header(reqwest::header::REFERER, "https://pawchive.pw/")
                    .header(reqwest::header::ACCEPT, "*/*")
                    // Mirror a normal media player's streaming request. Some CDNs
                    // serve range requests from a faster/streaming path.
                    ,prior)
                    .send(),
            ) => match response {
                Ok(response) => response.map_err(|e| {
                    AppError::Network(crate::shared::security::network_error_message(&e))
                })?,
                Err(_) => return Err(AppError::Timeout),
            },
        };
        let status = response.status();
        if status.is_success()
            || (prior.is_some() && status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE)
        {
            return Ok(response);
        }
        // A signed link can expire in the queue or during a long pause.
        // Preserve the partial file's If-Range check on the renewed resource.
        if !refreshed
            && archive_links::is_reference(&key)
            && matches!(status.as_u16(), 401 | 403 | 404 | 410)
        {
            drop(response);
            refreshed = true;
            url = renew(true).await?;
            continue;
        }
        if status == reqwest::StatusCode::TOO_MANY_REQUESTS || status.is_server_error() {
            if attempt >= 5 {
                return Err(AppError::Unavailable(format!(
                    "file host is rate limiting downloads (HTTP {}); try again shortly",
                    status.as_u16()
                )));
            }
            tracing::warn!(
                attempt,
                status = status.as_u16(),
                "file host rate limited a download; retrying"
            );
            attempt += 1;
            continue;
        }
        return Err(AppError::Unavailable(format!(
            "file host answered HTTP {}",
            status.as_u16()
        )));
    }
}

async fn finish_error(state: &AppState, app: &AppHandle, record: &DownloadRecord, message: &str) {
    let kept = resume::retained_bytes(&state.app_data_dir, &record.id).await;
    {
        let db = Arc::clone(&state.db);
        let id = record.id.clone();
        let total = record.total_bytes;
        let message = message.to_string();
        if blocking(move || db.update_download(&id, kept, total, "failed", Some(message.as_str())))
            .await
            .is_err()
        {
            return;
        }
    }
    let mut failed = record.clone();
    failed.status = "failed".into();
    failed.error = Some(message.to_owned());
    failed.downloaded_bytes = kept;
    failed.updated_at = now_ts();
    let _ = app.emit("download://error", failed);
}

/// Signal a running download to stop and give it a moment to release its file
/// handle before callers delete or replace the destination.
pub(super) async fn cancel_active(state: &AppState, id: &str) -> AppResult<()> {
    if let Ok(map) = state.downloads.lock() {
        if let Some(token) = map.get(id) {
            token.cancel();
        }
    }
    wait_for_workers(state, Some(id)).await
}

/// A timeout is retryable. Proceeding anyway can let the old worker write
/// to the next attempt or unlink a file whose name has just been reused.
pub(super) async fn wait_for_workers(state: &AppState, id: Option<&str>) -> AppResult<()> {
    tokio::time::timeout(Duration::from_secs(1), async {
        loop {
            let active = {
                let map = state
                    .downloads
                    .lock()
                    .map_err(|_| AppError::Internal("download queue is unavailable".into()))?;
                id.map_or_else(|| !map.is_empty(), |id| map.contains_key(id))
            };
            if !active {
                return Ok(());
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .map_err(|_| AppError::Timeout)?
}
