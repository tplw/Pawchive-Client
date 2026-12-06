use crate::app::state::AppState;
use crate::infra::media_cache::MediaCacheProgress;
use crate::infra::transcode::TranscodeProgress;
use crate::shared::error::{AppError, AppResult};
use crate::shared::models::DownloadRecord;
use crate::shared::task::blocking;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncWriteExt, BufWriter};
use tokio_util::sync::CancellationToken;

pub(crate) const CHUNK_TIMEOUT: Duration = Duration::from_secs(60);

pub(crate) enum TransferOutcome {
    Complete(u64),
    Limit(u64),
}

/// Progress policy for the shared copy loop. Each caller keeps its own
/// throttling and event shape without owning the read/write loop.
pub(crate) enum TransferProgress<'a> {
    Download {
        state: &'a AppState,
        app: &'a AppHandle,
        record: &'a mut DownloadRecord,
        last_emit: Instant,
    },
    Cache {
        app: &'a AppHandle,
        request_id: Option<String>,
        url: String,
        last_emit: Instant,
    },
    Transcode {
        app: &'a AppHandle,
        request_id: Option<String>,
        last_emit: Instant,
    },
}

impl TransferProgress<'_> {
    async fn report(&mut self, downloaded: u64, total: Option<u64>) {
        match self {
            Self::Download {
                state,
                app,
                record,
                last_emit,
            } => {
                record.downloaded_bytes = downloaded as i64;
                if last_emit.elapsed() < Duration::from_millis(220) {
                    return;
                }
                *last_emit = Instant::now();
                let db = Arc::clone(&state.db);
                let id = record.id.clone();
                let total = total.map(|value| value as i64);
                let downloaded = downloaded as i64;
                let _ = blocking(move || {
                    db.update_download(&id, downloaded, total, "downloading", None)
                })
                .await;
                let _ = app.emit("download://progress", record.clone());
            }
            Self::Cache {
                app,
                request_id,
                url,
                last_emit,
            } => {
                if last_emit.elapsed() < Duration::from_millis(150) {
                    return;
                }
                *last_emit = Instant::now();
                let _ = app.emit(
                    "media-cache://progress",
                    MediaCacheProgress {
                        request_id: request_id.clone(),
                        url: url.clone(),
                        downloaded,
                        total,
                    },
                );
            }
            Self::Transcode {
                app,
                request_id,
                last_emit,
            } => {
                if last_emit.elapsed() < Duration::from_millis(150) {
                    return;
                }
                *last_emit = Instant::now();
                let _ = app.emit(
                    "transcode://progress",
                    TranscodeProgress {
                        request_id: request_id.clone(),
                        phase: "download".into(),
                        percent: total.map(|total| (downloaded as f64 / total as f64) * 100.0),
                        downloaded: Some(downloaded),
                        total,
                    },
                );
            }
        }
    }
}

/// Copy a response body into an open file with cancellation, an idle read
/// timeout, a byte cap and throttled progress. The caller owns the file,
/// temporary-file cleanup and any short-body policy.
pub(crate) async fn copy_response(
    response: &mut reqwest::Response,
    file: &mut BufWriter<tokio::fs::File>,
    token: Option<&CancellationToken>,
    max_bytes: Option<u64>,
    total: Option<u64>,
    write_error: &str,
    mut progress: Option<&mut TransferProgress<'_>>,
) -> AppResult<TransferOutcome> {
    let mut downloaded = 0u64;
    loop {
        let chunk = if let Some(token) = token {
            tokio::select! {
                biased;
                _ = token.cancelled() => return Err(AppError::Cancelled),
                chunk = tokio::time::timeout(CHUNK_TIMEOUT, response.chunk()) => chunk,
            }
        } else {
            tokio::time::timeout(CHUNK_TIMEOUT, response.chunk()).await
        };
        let chunk = match chunk {
            Ok(Ok(chunk)) => chunk,
            Ok(Err(error)) => {
                return Err(AppError::Network(
                    crate::shared::security::network_error_message(&error),
                ))
            }
            Err(_) => return Err(AppError::Timeout),
        };
        let Some(chunk) = chunk else {
            break;
        };
        downloaded += chunk.len() as u64;
        if max_bytes.is_some_and(|max| downloaded > max) {
            return Ok(TransferOutcome::Limit(downloaded));
        }
        file.write_all(&chunk)
            .await
            .map_err(|error| AppError::Io(format!("could not write {write_error}: {error}")))?;
        if let Some(progress) = progress.as_deref_mut() {
            progress.report(downloaded, total).await;
        }
    }
    Ok(TransferOutcome::Complete(downloaded))
}

#[cfg(test)]
mod tests {
    use super::{copy_response, TransferOutcome};
    use std::time::Duration;
    use tokio::io::{AsyncWriteExt, BufWriter};
    use tokio_util::sync::CancellationToken;
    use wiremock::matchers::method;
    use wiremock::{Mock, MockServer, ResponseTemplate};

    async fn response(body: &str) -> (MockServer, reqwest::Response) {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(body.as_bytes().to_vec()))
            .mount(&server)
            .await;
        let response = reqwest::Client::new()
            .get(server.uri())
            .timeout(Duration::from_secs(5))
            .send()
            .await
            .unwrap();
        (server, response)
    }

    #[tokio::test]
    async fn copies_the_response_body_into_the_file() {
        let (_server, mut response) = response("abcdef").await;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("body.bin");
        let mut file = BufWriter::new(tokio::fs::File::create(&path).await.unwrap());

        let outcome = copy_response(
            &mut response,
            &mut file,
            None,
            None,
            Some(6),
            "test file",
            None,
        )
        .await
        .unwrap();
        file.flush().await.unwrap();
        drop(file);

        assert!(matches!(outcome, TransferOutcome::Complete(6)));
        assert_eq!(std::fs::read(&path).unwrap(), b"abcdef");
    }

    #[tokio::test]
    async fn stops_before_writing_past_the_byte_limit() {
        let (_server, mut response) = response("abcdef").await;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("body.bin");
        let mut file = BufWriter::new(tokio::fs::File::create(&path).await.unwrap());

        let outcome = copy_response(
            &mut response,
            &mut file,
            None,
            Some(4),
            Some(6),
            "test file",
            None,
        )
        .await
        .unwrap();
        file.flush().await.unwrap();
        drop(file);

        assert!(matches!(outcome, TransferOutcome::Limit(6)));
        assert_eq!(std::fs::read(&path).unwrap().len(), 0);
    }

    #[tokio::test]
    async fn cancels_before_the_first_chunk() {
        let (_server, mut response) = response("abcdef").await;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("body.bin");
        let mut file = BufWriter::new(tokio::fs::File::create(&path).await.unwrap());
        let token = CancellationToken::new();
        token.cancel();

        let result = copy_response(
            &mut response,
            &mut file,
            Some(&token),
            None,
            Some(6),
            "test file",
            None,
        )
        .await;

        assert!(matches!(
            result,
            Err(crate::shared::error::AppError::Cancelled)
        ));
    }
}
