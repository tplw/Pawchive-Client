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
async fn a_primed_prefix_cannot_be_joined_to_a_changed_file() {
    let origin = MockServer::start().await;
    let size = PROBE_LIMIT + 256;
    let last = size - 1;
    for (start, end, tag, byte) in [
        (0, PROBE_LIMIT - 1, "\"v1\"", 1),
        (PROBE_LIMIT, last, "\"v2\"", 2),
    ] {
        Mock::given(header("Range", format!("bytes={start}-{end}")))
            .respond_with(
                ResponseTemplate::new(206)
                    .insert_header("Content-Range", format!("bytes {start}-{end}/{size}"))
                    .insert_header("ETag", tag)
                    .set_body_bytes(vec![byte; (end - start + 1) as usize]),
            )
            .expect(1)
            .mount(&origin)
            .await;
    }
    let server = LocalMediaServer::start().unwrap();
    let url = register(&server, &origin, size);
    server.prime(&url).await;
    assert_eq!(reqwest::get(&url).await.unwrap().status(), 502);
}

#[tokio::test]
async fn a_missing_media_tail_does_not_trigger_a_second_request() {
    let origin = MockServer::start().await;
    Mock::given(method("GET"))
        .respond_with(ResponseTemplate::new(404))
        .expect(1)
        .mount(&origin)
        .await;
    let server = LocalMediaServer::start().unwrap();
    let url = register(&server, &origin, MIB);
    let last = reqwest::Client::new()
        .get(&url)
        .header("Range", format!("bytes={}-", MIB - 16))
        .send()
        .await
        .unwrap();
    assert_eq!(last.status(), 502);
}

#[tokio::test]
async fn the_movie_index_must_match_the_playing_file() {
    let origin = MockServer::start().await;
    let size = MIB;
    let tail = size - 256 * 1024;
    Mock::given(method("GET"))
        .respond_with(move |request: &wiremock::Request| {
            let requested = request.headers["Range"].to_str().unwrap();
            let (start, end, tag) = if requested == "bytes=0-1" {
                (0, 1, "\"v1\"")
            } else {
                (tail, size - 1, "\"v2\"")
            };
            ResponseTemplate::new(206)
                .insert_header("Content-Range", format!("bytes {start}-{end}/{size}"))
                .insert_header("ETag", tag)
                .set_body_bytes(vec![1; (end - start + 1) as usize])
        })
        .mount(&origin)
        .await;
    let server = LocalMediaServer::start().unwrap();
    let url = register(&server, &origin, size);
    let client = reqwest::Client::new();
    let first = client
        .get(&url)
        .header("Range", "bytes=0-1")
        .send()
        .await
        .unwrap();
    assert_eq!(first.bytes().await.unwrap().len(), 2);
    let last = client
        .get(&url)
        .header("Range", format!("bytes={}-", size - 16))
        .send()
        .await
        .unwrap();
    assert_eq!(last.status(), 502);
}

#[tokio::test]
async fn an_error_page_or_invalid_range_does_not_pin_its_validator() {
    for bad in [
        ResponseTemplate::new(200)
            .insert_header("Content-Type", "text/html")
            .set_body_string("<html>expired</html>"),
        ResponseTemplate::new(206)
            .insert_header("Content-Range", "bytes 0-1/99")
            .set_body_bytes(vec![1, 2]),
    ] {
        let origin = MockServer::start().await;
        Mock::given(method("GET"))
            .respond_with(bad.insert_header("ETag", "\"not-media\""))
            .up_to_n_times(1)
            .mount(&origin)
            .await;
        Mock::given(method("GET"))
            .respond_with(
                ResponseTemplate::new(206)
                    .insert_header("Content-Range", "bytes 0-1/2")
                    .insert_header("ETag", "\"movie\"")
                    .set_body_bytes(vec![3, 4]),
            )
            .mount(&origin)
            .await;
        let server = LocalMediaServer::start().unwrap();
        let url = register(&server, &origin, 2);
        assert_eq!(reqwest::get(&url).await.unwrap().status(), 502);
        let next = reqwest::get(&url).await.unwrap();
        assert_eq!(next.status(), 200);
        assert_eq!(next.bytes().await.unwrap().as_ref(), &[3, 4]);
    }
}

#[tokio::test]
async fn a_resumed_range_must_advance_and_keep_its_validator() {
    for (retry, tag) in [(b"".as_slice(), "\"v1\""), (b"cd".as_slice(), "\"v2\"")] {
        let mock = MockServer::start().await;
        for (offset, bytes, etag) in [(0, b"ab".as_slice(), "\"v1\""), (2, retry, tag)] {
            Mock::given(header("range", format!("bytes={offset}-9")))
                .respond_with(
                    ResponseTemplate::new(206)
                        .insert_header("content-range", format!("bytes {offset}-9/10"))
                        .insert_header("etag", etag)
                        .set_body_bytes(bytes.to_vec()),
                )
                .expect(1)
                .mount(&mock)
                .await;
        }
        let server = LocalMediaServer::start().unwrap();
        let response = reqwest::get(register(&server, &mock, 10)).await.unwrap();
        assert!(response.bytes().await.is_err());
        assert_eq!(mock.received_requests().await.unwrap().len(), 2);
    }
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
