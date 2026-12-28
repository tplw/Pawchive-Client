use super::{tests::download_state, worker, Destination};
use crate::shared::models::DownloadRecord;
use sha2::{Digest, Sha256};
use std::path::Path;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

async fn headers(socket: &mut tokio::net::TcpStream) -> String {
    let mut lines = BufReader::new(socket).lines();
    let mut result = String::new();
    while let Some(line) = lines.next_line().await.unwrap() {
        if line.is_empty() {
            break;
        }
        result.push_str(&line.to_lowercase());
        result.push('\n');
    }
    result
}

// Exercise the real worker, slot gate, HTTP reader, SQLite queue and
// destination checks. Only the progress observer is replaced.
#[tokio::test]
async fn disconnected_download_yields_the_slot_then_fetches_only_the_missing_suffix() {
    let tmp = tempfile::tempdir().unwrap();
    let drive = tmp.path().join("volume");
    let detached = tmp.path().join("removed");
    tokio::fs::create_dir(&drive).await.unwrap();
    let path = drive.join("sample.mp4");
    tokio::fs::File::create_new(&path).await.unwrap();
    let mut state = download_state(Default::default());
    state.app_data_dir = tmp.path().to_owned();
    state.default_download_dir = tmp.path().join("default");
    state.settings.write().unwrap().download_dir = drive.to_string_lossy().into_owned();
    let mut dest = Destination::capture(&drive, &state.default_download_dir, &path)
        .await
        .unwrap();
    let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut record = DownloadRecord {
        id: uuid::Uuid::new_v4().to_string(),
        status: "queued".into(),
        file_path: path.to_string_lossy().into_owned(),
        file_name: "sample.mp4".into(),
        url: format!("http://{}/video", server.local_addr().unwrap()),
        ..Default::default()
    };
    state.db.insert_download(&record).unwrap();
    state.download_gate.register(&record.id);
    let token = CancellationToken::new();
    let (signal, mut updates) = tokio::sync::mpsc::unbounded_channel();
    let callback = |row: &DownloadRecord| {
        let _ = signal.send(row.clone());
    };
    let data: Vec<u8> = (0..3 * 1024 * 1024).map(|i| (i % 251) as u8).collect();
    let split = 1600 * 1024;
    let size = data.len();
    let id = record.id.clone();
    let parts = state.app_data_dir.clone();
    let host = async {
        let (mut socket, _) = server.accept().await.unwrap();
        assert!(headers(&mut socket).await.contains("range: bytes=0-"));
        let head=format!("HTTP/1.1 200 OK\r\nETag: \"same\"\r\nContent-Length: {size}\r\nConnection: close\r\n\r\n");
        socket.write_all(head.as_bytes()).await.unwrap();
        socket.write_all(&data[..split]).await.unwrap();
        while super::resume::load(&parts, &id).await.is_none() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        tokio::fs::rename(&drive, &detached).await.unwrap();
        drop(socket);
        loop {
            let next = updates.recv().await.unwrap();
            if next.error.as_deref() == Some(super::WAITING) {
                break;
            }
        }
        assert!(!drive.exists());
        let partial = super::resume::load(&parts, &id).await.unwrap();
        assert_eq!(partial.offset, split as u64);
        assert_eq!(state.db.drive_waits().unwrap().len(), 1);
        state.download_gate.register("other");
        let slot = state.download_gate.acquire("other", &token).await.unwrap();
        drop(slot);
        // Simulate a user replacing the old reservation before remount.
        tokio::fs::write(detached.join("sample.mp4"), b"keep")
            .await
            .unwrap();
        tokio::fs::rename(&detached, &drive).await.unwrap();
        let (mut socket, _) = server.accept().await.unwrap();
        let request = headers(&mut socket).await;
        assert!(request.contains(&format!("range: bytes={split}-")));
        assert!(request.contains("if-range: \"same\""));
        let head=format!("HTTP/1.1 206 Partial Content\r\nETag: \"same\"\r\nContent-Range: bytes {split}-{}/{size}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",size-1,size-split);
        socket.write_all(head.as_bytes()).await.unwrap();
        socket.write_all(&data[split..]).await.unwrap();
    };
    let download = worker::run_transfer(&state, &callback, &mut dest, &mut record, &token, None);
    let (result, ()) = tokio::time::timeout(Duration::from_secs(20), async {
        tokio::join!(download, host)
    })
    .await
    .unwrap();
    let digest = result.unwrap().finish(size as u64).unwrap();
    let expected: [u8; 32] = Sha256::digest(&data).into();
    assert_eq!(digest, expected);
    assert_ne!(path, Path::new(&record.file_path));
    assert_eq!(tokio::fs::read(&path).await.unwrap(), b"keep");
    assert_eq!(tokio::fs::read(&record.file_path).await.unwrap(), data);
    assert!(state.db.drive_waits().unwrap().is_empty());
}

#[tokio::test]
async fn a_completed_stage_can_be_published_after_reconnect_without_another_get() {
    use wiremock::{matchers::method, Mock, MockServer, ResponseTemplate};
    let tmp = tempfile::tempdir().unwrap();
    let drive = tmp.path().join("external");
    tokio::fs::create_dir(&drive).await.unwrap();
    let path = drive.join("local.mp4");
    tokio::fs::File::create_new(&path).await.unwrap();
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .respond_with(
            ResponseTemplate::new(200)
                .insert_header("ETag", "\"stable\"")
                .set_body_string("finish"),
        )
        .expect(1)
        .mount(&server)
        .await;
    let mut state = download_state(Default::default());
    state.app_data_dir = tmp.path().to_owned();
    state.settings.write().unwrap().download_dir = drive.to_string_lossy().into_owned();
    let mut dest = Destination::capture(&drive, &state.default_download_dir, &path)
        .await
        .unwrap();
    let mut record = DownloadRecord {
        id: uuid::Uuid::new_v4().to_string(),
        status: "queued".into(),
        file_path: path.to_string_lossy().into_owned(),
        file_name: "local.mp4".into(),
        url: server.uri(),
        ..Default::default()
    };
    state.db.insert_download(&record).unwrap();
    let response = state.http.get(server.uri()).send().await.unwrap();
    let (mut part, filename) =
        super::resume::open(tmp.path(), &record.id, &response, Some(6), None)
            .await
            .unwrap()
            .unwrap();
    part.write_all(&response.bytes().await.unwrap())
        .await
        .unwrap();
    part.flush().await.unwrap();
    drop(part);
    assert!(super::resume::ready(tmp.path(), &record.id).await.is_none());
    super::resume::mark_ready(&filename, 6).await.unwrap();
    assert!(super::resume::ready(tmp.path(), &record.id).await.is_some());
    state.download_gate.register(&record.id);
    let meter = worker::run_transfer(
        &state,
        &|_| {},
        &mut dest,
        &mut record,
        &CancellationToken::new(),
        None,
    )
    .await
    .unwrap();
    let expected: [u8; 32] = Sha256::digest(b"finish").into();
    assert_eq!(meter.finish(6).unwrap(), expected);
    assert_eq!(std::fs::read(path).unwrap(), b"finish");
    assert!(!filename.exists());
    server.verify().await;
}
