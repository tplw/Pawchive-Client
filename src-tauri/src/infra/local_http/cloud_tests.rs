use super::*;
use wiremock::{
    matchers::{header, method},
    Mock, MockServer, ResponseTemplate,
};

fn register(server: &LocalMediaServer, origin: &MockServer, size: u64) -> String {
    server.register_remote(RemoteSource {
        client: reqwest::Client::new(),
        url: origin.uri(),
        headers: vec![],
        size,
        content_type: "video/mp4".into(),
        etag: "\"mock\"".into(),
    })
}

#[tokio::test]
async fn resumes_an_interrupted_range_at_first_missing_byte() {
    let mock = MockServer::start().await;
    Mock::given(header("Range", "bytes=0-9"))
        .respond_with(
            ResponseTemplate::new(206)
                .insert_header("Content-Range", "bytes 0-9/10")
                .insert_header("ETag", "\"v1\"")
                .set_body_bytes(b"abc".to_vec()),
        )
        .expect(1)
        .mount(&mock)
        .await;
    Mock::given(header("Range", "bytes=3-9"))
        .respond_with(
            ResponseTemplate::new(206)
                .insert_header("Content-Range", "bytes 3-9/10")
                .insert_header("ETag", "\"v1\"")
                .set_body_bytes(b"defghij".to_vec()),
        )
        .expect(1)
        .mount(&mock)
        .await;
    let server = LocalMediaServer::start().unwrap();
    let url = register(&server, &mock, 10);
    assert_eq!(
        reqwest::get(url)
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap()
            .as_ref(),
        b"abcdefghij"
    );
}

#[tokio::test]
async fn never_splices_a_changed_entity_after_an_interruption() {
    let mock = MockServer::start().await;
    Mock::given(header("Range", "bytes=0-9"))
        .respond_with(
            ResponseTemplate::new(206)
                .insert_header("Content-Range", "bytes 0-9/10")
                .insert_header("ETag", "\"v1\"")
                .set_body_bytes(b"abc".to_vec()),
        )
        .mount(&mock)
        .await;
    Mock::given(header("Range", "bytes=3-9"))
        .respond_with(
            ResponseTemplate::new(206)
                .insert_header("Content-Range", "bytes 3-9/10")
                .insert_header("ETag", "\"v2\"")
                .set_body_bytes(b"defghij".to_vec()),
        )
        .expect(1)
        .mount(&mock)
        .await;
    let server = LocalMediaServer::start().unwrap();
    let url = register(&server, &mock, 10);
    assert!(reqwest::get(url).await.unwrap().bytes().await.is_err());
}

#[tokio::test]
async fn retry_transient_but_never_missing_or_quota() {
    for (status, count) in [(503, 2), (404, 1), (429, 1), (509, 1)] {
        let mock = MockServer::start().await;
        Mock::given(method("GET"))
            .respond_with(ResponseTemplate::new(status))
            .expect(count)
            .mount(&mock)
            .await;
        let server = LocalMediaServer::start().unwrap();
        let url = register(&server, &mock, 10);
        assert_eq!(reqwest::get(url).await.unwrap().status(), 502);
    }
}

#[tokio::test]
async fn rewind_outside_the_prefix_uses_rolling_memory() {
    for status in [200, 206] {
        let mock = MockServer::start().await;
        let size = 4 * MIB;
        let data: Vec<_> = (0..size).map(|n| (n % 251) as u8).collect();
        Mock::given(method("GET"))
            .respond_with(
                ResponseTemplate::new(status)
                    .insert_header("Content-Range", format!("bytes 0-{}/{size}", size - 1))
                    .set_body_bytes(data.clone()),
            )
            .expect(1)
            .mount(&mock)
            .await;
        let server = LocalMediaServer::start().unwrap();
        let url = register(&server, &mock, size);
        assert_eq!(
            reqwest::get(&url)
                .await
                .unwrap()
                .bytes()
                .await
                .unwrap()
                .len(),
            data.len()
        );
        let start = MIB as usize;
        let bytes = reqwest::Client::new()
            .get(&url)
            .header("Range", format!("bytes={start}-{}", start + 127))
            .send()
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap();
        assert_eq!(bytes.as_ref(), &data[start..start + 128]);
    }
}

#[tokio::test]
async fn sequential_prefix_remains_readable_with_smaller_disk_budget() {
    let mock = MockServer::start().await;
    let size = 5 * MIB;
    let data: Vec<_> = (0..size).map(|n| (n % 251) as u8).collect();
    Mock::given(method("GET"))
        .respond_with(ResponseTemplate::new(200).set_body_bytes(data.clone()))
        .expect(1)
        .mount(&mock)
        .await;
    let server = LocalMediaServer::start().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("recording.mp4");
    let url = server.register_playback(
        RemoteSource {
            client: reqwest::Client::new(),
            url: mock.uri(),
            headers: vec![],
            size,
            content_type: "video/mp4".into(),
            etag: "\"mock\"".into(),
        },
        Some(PlaybackCache::start(path.clone(), size, MIB)),
    );
    let request = |a, b| {
        reqwest::Client::new()
            .get(&url)
            .header("Range", format!("bytes={a}-{b}"))
            .send()
    };
    assert_eq!(
        request(0, 4 * MIB - 1)
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap()
            .len(),
        (4 * MIB) as usize
    );
    // Simulate eviction of the in-memory window while the session remains open.
    for _ in 0..128 {
        server
            .rewind
            .for_registration(&Arc::default())
            .record(0, b"x");
    }
    let bytes = request(12, 37).await.unwrap().bytes().await.unwrap();
    assert_eq!(bytes.as_ref(), &data[12..38]);
    assert!(!path.exists());
    for entry in std::fs::read_dir(dir.path()).unwrap() {
        assert!(entry.unwrap().metadata().unwrap().len() <= MIB);
    }
}

#[tokio::test]
async fn reuse_sequential_cursor_across_rewind_then_continue() {
    let mock = MockServer::start().await;
    let size = 5 * MIB;
    let data: Vec<_> = (0..size).map(|n| (n % 251) as u8).collect();
    Mock::given(method("GET"))
        .respond_with(ResponseTemplate::new(200).set_body_bytes(data.clone()))
        .expect(1)
        .mount(&mock)
        .await;
    let server = LocalMediaServer::start().unwrap();
    let url = register(&server, &mock, size);
    for (start, end) in [(0, 4 * MIB - 1), (MIB, size - 1)] {
        let bytes = reqwest::Client::new()
            .get(&url)
            .header("Range", format!("bytes={start}-{end}"))
            .send()
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap();
        assert_eq!(bytes.as_ref(), &data[start as usize..=end as usize]);
    }
}

#[tokio::test]
async fn open_ended_seek_skips_rewind_pages_until_first_gap() {
    let mock = MockServer::start().await;
    let size = 2 * MIB;
    let data: Vec<_> = (0..size).map(|n| (n % 251) as u8).collect();
    // A later seek left a small island after a hole. Only the contiguous
    // bytes already sent to the decoder can be skipped on the next read.
    for (start, end) in [(0, MIB - 1), (MIB + 512, MIB + 1023), (MIB, size - 1)] {
        Mock::given(header("Range", format!("bytes={start}-{end}")))
            .respond_with(
                ResponseTemplate::new(206)
                    .insert_header("Content-Range", format!("bytes {start}-{end}/{size}"))
                    .set_body_bytes(data[start as usize..=end as usize].to_vec()),
            )
            .expect(1)
            .mount(&mock)
            .await;
    }
    let server = LocalMediaServer::start().unwrap();
    let url = register(&server, &mock, size);
    let client = reqwest::Client::new();
    for (start, end) in [
        (0, Some(MIB - 1)),
        (MIB + 512, Some(MIB + 1023)),
        (MIB / 2 + 1, None),
    ] {
        let last = end.map(|v| v.to_string()).unwrap_or_default();
        let response = client
            .get(&url)
            .header("Range", format!("bytes={start}-{last}"))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 206);
        let end = end.unwrap_or(size - 1);
        assert_eq!(
            response.headers()["Content-Range"],
            format!("bytes {start}-{end}/{size}")
        );
        assert!(response.bytes().await.unwrap().as_ref() == &data[start as usize..=end as usize]);
    }
}
