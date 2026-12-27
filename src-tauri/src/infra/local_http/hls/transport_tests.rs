use super::*;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use wiremock::{matchers::method, Mock, MockServer, ResponseTemplate};

fn player(server: &LocalMediaServer, origin: &str) -> (Session, String) {
    let session = server.hls_session(
        reqwest::Client::new(),
        Url::parse(&format!("{origin}/clip.ts")).unwrap(),
    );
    let segment = session.url.replace("0.m3u8", "0.ts");
    (session, segment)
}

fn packets(count: usize) -> Vec<u8> {
    let mut body = vec![0; 188 * count];
    for (index, packet) in body.chunks_mut(188).enumerate() {
        packet[0] = 0x47;
        packet[1] = (index % 251) as u8;
    }
    body
}

#[tokio::test]
async fn overlapping_segment_requests_share_the_transfer_and_preserve_ranges() {
    let mock = MockServer::start().await;
    let data = packets(1000);
    Mock::given(method("GET"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_delay(Duration::from_millis(40))
                .set_body_bytes(data.clone()),
        )
        .expect(1)
        .mount(&mock)
        .await;
    let server = LocalMediaServer::start().unwrap();
    let (_session, url) = player(&server, &mock.uri());
    let client = reqwest::Client::new();
    let pair = tokio::join!(
        client.get(&url).send(),
        client.get(&url).header("Range", "bytes=148-799").send()
    );
    assert_eq!(pair.0.unwrap().bytes().await.unwrap(), data);
    let partial = pair.1.unwrap();
    assert_eq!(partial.status(), 206);
    assert_eq!(partial.headers()["content-range"], "bytes 148-799/188000");
    assert_eq!(partial.bytes().await.unwrap().as_ref(), &data[148..800]);
    let head = client.head(&url).send().await.unwrap();
    assert_eq!(head.headers()["content-length"], "188000");
    assert!(head.bytes().await.unwrap().is_empty());
    assert_eq!(
        client
            .get(&url)
            .header("Range", "bytes=188001-")
            .send()
            .await
            .unwrap()
            .status(),
        416
    );
}

#[tokio::test]
async fn recovers_a_transient_segment_error_but_does_not_retry_permanent_failures() {
    for (status, attempts) in [(503, 2), (403, 1), (404, 1), (429, 1), (509, 1)] {
        let origin = MockServer::start().await;
        Mock::given(method("GET"))
            .respond_with(ResponseTemplate::new(status))
            .up_to_n_times(1)
            .mount(&origin)
            .await;
        Mock::given(method("GET"))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(packets(2)))
            .mount(&origin)
            .await;
        let server = LocalMediaServer::start().unwrap();
        let (_session, url) = player(&server, &origin.uri());
        let response = reqwest::get(&url).await.unwrap();
        assert_eq!(response.status(), if status == 503 { 200 } else { 502 });
        assert_eq!(origin.received_requests().await.unwrap().len(), attempts);
    }
}

#[tokio::test]
async fn rechecks_unfinished_playlists_instead_of_replaying_a_live_window() {
    let origin = MockServer::start().await;
    for seq in [1, 2] {
        Mock::given(method("GET"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_string(format!("#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:{seq}\n")),
            )
            .up_to_n_times(1)
            .mount(&origin)
            .await;
    }
    let server = LocalMediaServer::start().unwrap();
    let session = server.hls_session(
        reqwest::Client::new(),
        Url::parse(&format!("{}/live.m3u8", origin.uri())).unwrap(),
    );
    for seq in [1, 2] {
        let list = reqwest::get(&session.url)
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert!(list.contains(&format!("MEDIA-SEQUENCE:{seq}")));
    }
}

#[tokio::test]
async fn incomplete_upstream_windows_are_not_labeled_as_whole_segments() {
    let origin = MockServer::start().await;
    Mock::given(method("GET"))
        .respond_with(
            ResponseTemplate::new(206)
                .insert_header("Content-Range", "bytes 0-187/65536")
                .set_body_bytes(packets(1)),
        )
        .mount(&origin)
        .await;
    let server = LocalMediaServer::start().unwrap();
    let (_session, url) = player(&server, &origin.uri());
    assert_eq!(reqwest::get(&url).await.unwrap().status(), 502);
}

#[tokio::test]
async fn segments_larger_than_the_read_ahead_window_stream_without_a_full_download() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let size = 32 * MIB;
    let task = tokio::spawn(async move {
        let (mut upstream, _) = listener.accept().await.unwrap();
        read_request(&mut upstream).await.unwrap();
        upstream
            .write_all(
                format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {size}\r\nContent-Type: video/mp2t\r\n\r\n"
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        upstream.write_all(&packets(8)).await.unwrap();
        // Never send the rest. An early decoder probe should be satisfied now.
        let _ = upstream.read_u8().await;
    });
    let server = LocalMediaServer::start().unwrap();
    let (_session, url) = player(&server, &origin);
    let response = reqwest::Client::new()
        .get(&url)
        .header("Range", "bytes=188-375")
        .timeout(Duration::from_secs(2))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 206);
    assert_eq!(
        response.headers()["content-range"],
        format!("bytes 188-375/{size}")
    );
    assert_eq!(response.bytes().await.unwrap().as_ref(), &packets(2)[188..]);
    tokio::time::timeout(Duration::from_secs(2), task)
        .await
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn closing_a_playlist_stops_pending_downloads_and_releases_priority() {
    let mock = MockServer::start().await;
    Mock::given(method("GET"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_delay(Duration::from_secs(15))
                .set_body_bytes(packets(4)),
        )
        .mount(&mock)
        .await;
    let server = LocalMediaServer::start().unwrap();
    let (session, url) = player(&server, &mock.uri());
    let request = tokio::spawn(reqwest::get(url));
    tokio::time::timeout(Duration::from_secs(2), async {
        while mock.received_requests().await.unwrap().is_empty() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert!(server.priority.is_active());
    drop(session);
    let result = tokio::time::timeout(Duration::from_secs(2), request)
        .await
        .expect("closing playback should cancel an in-flight HLS request")
        .unwrap();
    assert!(result.is_err() || !result.unwrap().status().is_success());
    assert!(!server.priority.is_active());
    assert_eq!(
        server.budget.available_permits(),
        StreamingTuning::current().max_inflight
    );
}

#[tokio::test]
#[ignore = "real-time slow HTTP transfer, 22 seconds"]
async fn healthy_segment_transfer_can_run_longer_than_twenty_seconds() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let data = packets(512);
    let size = data.len() * 23;
    let writer = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        read_request(&mut socket).await.unwrap();
        socket
            .write_all(format!("HTTP/1.1 200 OK\r\nContent-Length: {size}\r\n\r\n").as_bytes())
            .await
            .unwrap();
        socket.write_all(&data).await.unwrap();
        for _ in 1..23 {
            tokio::time::sleep(Duration::from_secs(1)).await;
            socket.write_all(&data).await.unwrap();
        }
    });
    let server = LocalMediaServer::start().unwrap();
    let (_session, url) = player(&server, &origin);
    let began = Instant::now();
    let mut response = reqwest::get(url).await.unwrap().error_for_status().unwrap();
    let mut total = response.chunk().await.unwrap().unwrap().len();
    let first = began.elapsed();
    assert!(first < Duration::from_secs(3));
    while let Some(chunk) = response.chunk().await.unwrap() {
        total += chunk.len();
    }
    writer.await.unwrap();
    eprintln!(
        "HLS first={first:.2?}, total={:.2?}, bytes={total}",
        began.elapsed()
    );
    assert_eq!(total, size);
}

#[tokio::test]
async fn streams_a_chunked_segment_and_never_appends_a_second_body() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let data = packets(1000);
    let body = data.clone();
    let writer = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        read_request(&mut socket).await.unwrap();
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n")
            .await
            .unwrap();
        for chunk in body.chunks(500) {
            socket
                .write_all(format!("{:x}\r\n", chunk.len()).as_bytes())
                .await
                .unwrap();
            socket.write_all(chunk).await.unwrap();
            socket.write_all(b"\r\n").await.unwrap();
        }
        socket.write_all(b"0\r\n\r\n").await.unwrap();
    });
    let server = LocalMediaServer::start().unwrap();
    let (_session, url) = player(&server, &origin);
    let response = reqwest::get(url).await.unwrap().error_for_status().unwrap();
    assert_eq!(response.bytes().await.unwrap(), data);
    writer.await.unwrap();
}

#[tokio::test]
async fn a_short_segment_is_retried_before_any_incomplete_bytes_escape() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let writer = tokio::spawn(async move {
        for count in [1, 2] {
            let (mut socket, _) = listener.accept().await.unwrap();
            read_request(&mut socket).await.unwrap();
            socket
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 376\r\nConnection: close\r\n\r\n")
                .await
                .unwrap();
            socket.write_all(&packets(count)).await.unwrap();
        }
    });
    let server = LocalMediaServer::start().unwrap();
    let (_session, url) = player(&server, &origin);
    let response = reqwest::get(url).await.unwrap().error_for_status().unwrap();
    assert_eq!(response.bytes().await.unwrap(), packets(2));
    writer.await.unwrap();
}

// Used with macOS leaks to distinguish live manifest allocations from
// abandoned player sessions without requiring any real URLs or account.
#[tokio::test]
#[ignore = "external heap inspection between open and close"]
async fn inspect_playlist_heap() {
    let server = LocalMediaServer::test_instance();
    let root = Url::parse("https://t3.pawchive.pw/v/example/master.m3u8").unwrap();
    let client = reqwest::Client::new();
    let mut manifest = String::from("#EXTM3U\n");
    for id in 0..1300 {
        manifest.push_str(&format!("#EXTINF:5,\nclip-{id}.ts\n"));
    }
    manifest.push_str("#EXT-X-ENDLIST\n");
    for iteration in 0..10 {
        let session = server.hls_session(client.clone(), root.clone());
        let weak = {
            let tokens = server.tokens.lock().unwrap();
            let MediaSource::Hls(stream) = &tokens.get(&session.token).unwrap().source else {
                panic!("HLS registration expected")
            };
            assert!(stream.rewrite(&root, &manifest).is_some());
            Arc::downgrade(stream)
        };
        if iteration == 9 {
            eprintln!("playlist ready pid={}", std::process::id());
            tokio::time::sleep(Duration::from_secs(10)).await;
        }
        drop(session);
        assert!(weak.upgrade().is_none());
        assert!(server.tokens.lock().unwrap().is_empty());
    }
    eprintln!("playlist released");
    tokio::time::sleep(Duration::from_secs(10)).await;
}
