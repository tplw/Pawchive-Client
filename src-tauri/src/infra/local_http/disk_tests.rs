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
