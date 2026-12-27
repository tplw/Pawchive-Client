use super::*;
use wiremock::{matchers::header, Mock, MockServer, ResponseTemplate};

#[tokio::test]
async fn reopened_large_file_reuses_only_validated_blocks() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("movie.mp4");
    let mock = MockServer::start().await;
    let size = 10 * MIB;
    let last = 2 * MIB - 1;
    let data: Vec<_> = (0..=last).map(|n| (n % 251) as u8).collect();
    let mount = |tag: &'static str, start, end, bytes: Vec<u8>| {
        Mock::given(header("range", format!("bytes={start}-{end}")))
            .respond_with(
                ResponseTemplate::new(206)
                    .insert_header("Content-Range", format!("bytes {start}-{end}/{size}"))
                    .insert_header("ETag", tag)
                    .set_body_bytes(bytes),
            )
            .expect(1)
    };
    let request = |url: String, start: u64, end: u64| async move {
        reqwest::Client::new()
            .get(url)
            .header("range", format!("bytes={start}-{end}"))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .bytes()
            .await
            .unwrap()
    };
    let register = |server: &LocalMediaServer| {
        server.register_playback(
            RemoteSource {
                client: reqwest::Client::new(),
                url: mock.uri(),
                headers: vec![],
                size,
                content_type: "video/mp4".into(),
                etag: "mock".into(),
            },
            Some(PlaybackCache::start(path.clone(), size, 4 * MIB)),
        )
    };
    mount("\"v1\"", 0, last, data.clone()).mount(&mock).await;
    let server = LocalMediaServer::start().unwrap();
    assert_eq!(request(register(&server), 0, last).await.as_ref(), data);
    tokio::time::timeout(Duration::from_secs(3), async {
        while !std::fs::read_dir(dir.path())
            .unwrap()
            .flatten()
            .any(|e| e.file_name().to_string_lossy().starts_with(".range-"))
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert!(!path.exists());
    let server = LocalMediaServer::start().unwrap();
    let url = register(&server);
    mount("\"v1\"", last + 1, last + 1, vec![0])
        .mount(&mock)
        .await;
    request(url.clone(), last + 1, last + 1).await;
    assert_eq!(request(url, 100, 999).await.as_ref(), &data[100..1000]);
    mount("\"v2\"", last + 2, last + 2, vec![1])
        .mount(&mock)
        .await;
    mount("\"v2\"", 100, 999, vec![42; 900]).mount(&mock).await;
    let url = register(&server);
    request(url.clone(), last + 2, last + 2).await;
    assert_eq!(request(url, 100, 999).await.as_ref(), vec![42; 900]);
}

// Create the same on-disk layout a previous playback left behind. A fresh
// one-byte request must validate the representation before any reuse.
async fn seeded_playback(
    directory: &Path,
    blocks: &[u64],
    origin: &MockServer,
) -> (LocalMediaServer, String, PathBuf) {
    use sha2::{Digest, Sha256};
    let path = directory.join("movie.mp4");
    let size = 64 * MIB;
    let mut hash = Sha256::new();
    hash.update(b"movie.mp4");
    hash.update(size.to_le_bytes());
    hash.update(b"\"current\"");
    let key = format!(".range-{:x}", hash.finalize());
    for index in blocks {
        let block = directory.join(format!("{key}-{}", index * 2 * MIB));
        let mut file = std::fs::File::create(&block).unwrap();
        file.set_len(2 * MIB).unwrap();
        std::io::Write::write_all(&mut file, &[*index as u8 + 1]).unwrap();
    }
    let server = LocalMediaServer::start().unwrap();
    let url = server.register_playback(
        RemoteSource {
            client: reqwest::Client::new(),
            url: origin.uri(),
            headers: vec![],
            size,
            content_type: "video/mp4".into(),
            etag: "mock".into(),
        },
        Some(PlaybackCache::start(path, size, 32 * MIB)),
    );
    let check = 40 * MIB;
    Mock::given(header("range", format!("bytes={check}-{check}")))
        .respond_with(
            ResponseTemplate::new(206)
                .insert_header("Content-Range", format!("bytes {check}-{check}/{size}"))
                .insert_header("ETag", "\"current\"")
                .set_body_bytes(vec![0]),
        )
        .expect(1)
        .mount(origin)
        .await;
    let probe = reqwest::Client::new()
        .get(&url)
        .header("range", format!("bytes={check}-{check}"))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    assert_eq!(probe.bytes().await.unwrap().as_ref(), &[0]);
    (server, url, directory.join(format!("{key}-0")))
}

#[tokio::test]
async fn a_long_cached_seek_never_redownloads_after_the_eighth_block() {
    let dir = tempfile::tempdir().unwrap();
    let origin = MockServer::start().await;
    let (server, url, _) = seeded_playback(dir.path(), &(0..10).collect::<Vec<_>>(), &origin).await;
    let end = 20 * MIB - 1;
    let response = reqwest::Client::new()
        .get(&url)
        .header("range", format!("bytes=0-{end}"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 206);
    let bytes = response.bytes().await.unwrap();
    assert_eq!(bytes.len(), 20 * MIB as usize);
    for n in 0..10 {
        assert_eq!(bytes[n * 2 * MIB as usize], n as u8 + 1);
    }
    assert_eq!(server.stream_stats(&url).unwrap().0, 1);
    assert_eq!(origin.received_requests().await.unwrap().len(), 1);
}

#[tokio::test]
async fn a_sparse_seek_requests_only_the_missing_blocks() {
    let dir = tempfile::tempdir().unwrap();
    let origin = MockServer::start().await;
    let (server, url, _) = seeded_playback(dir.path(), &[0, 2, 4, 5], &origin).await;
    for index in [1, 3] {
        let start = index * 2 * MIB;
        let end = start + 2 * MIB - 1;
        Mock::given(header("range", format!("bytes={start}-{end}")))
            .respond_with(
                ResponseTemplate::new(206)
                    .insert_header("Content-Range", format!("bytes {start}-{end}/{}", 64 * MIB))
                    .insert_header("ETag", "\"current\"")
                    .set_body_bytes(vec![index as u8 + 1; 2 * MIB as usize]),
            )
            .expect(1)
            .mount(&origin)
            .await;
    }
    let last = 12 * MIB - 1;
    let response = reqwest::Client::new()
        .get(&url)
        .header("range", format!("bytes=0-{last}"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 206);
    let bytes = response.bytes().await.unwrap();
    assert_eq!(bytes.len(), 12 * MIB as usize);
    for n in 0..6 {
        assert_eq!(bytes[n * 2 * MIB as usize], n as u8 + 1);
    }
    assert_eq!(server.stream_stats(&url).unwrap().0, 4 * MIB + 1);
    assert_eq!(origin.received_requests().await.unwrap().len(), 3);
}

#[cfg(unix)]
#[tokio::test]
async fn an_invalid_block_cannot_redirect_a_read_outside_the_cache() {
    let dir = tempfile::tempdir().unwrap();
    let origin = MockServer::start().await;
    let (_server, url, first) = seeded_playback(dir.path(), &[], &origin).await;
    let file = tempfile::NamedTempFile::new().unwrap();
    file.as_file().set_len(2 * MIB).unwrap();
    std::os::unix::fs::symlink(file.path(), first).unwrap();
    Mock::given(header("range", "bytes=0-1"))
        .respond_with(
            ResponseTemplate::new(206)
                .insert_header("Content-Range", format!("bytes 0-1/{}", 64 * MIB))
                .insert_header("ETag", "\"current\"")
                .set_body_bytes(vec![7, 8]),
        )
        .expect(1)
        .mount(&origin)
        .await;
    let response = reqwest::Client::new()
        .get(&url)
        .header("range", "bytes=0-1")
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    assert_eq!(response.bytes().await.unwrap().as_ref(), &[7, 8]);
}
