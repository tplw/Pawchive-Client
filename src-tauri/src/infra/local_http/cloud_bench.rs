//! Synthetic sparse files. Run with cargo test benchmark_cloud -- --ignored --nocapture.
use super::*;
use std::sync::atomic::{AtomicU64, Ordering};

async fn origin(size: u64, fault: u16, movie: Option<Arc<Vec<u8>>>) -> (String, Arc<AtomicU64>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/video.mp4", listener.local_addr().unwrap());
    let traffic = Arc::new(AtomicU64::new(0));
    let counter = traffic.clone();
    tokio::spawn(async move {
        // 1..=4 closes that many successive connections after one frame.
        // An HTTP status code fails only the first request.
        let mut failures = if fault < 100 { fault } else { 1 };
        while let Ok((mut socket, _)) = listener.accept().await {
            let bytes = counter.clone();
            let movie = movie.clone();
            let failure = if failures == 0 { 0 } else { fault };
            failures = failures.saturating_sub(1);
            tokio::spawn(async move {
                let Some(request) = read_request(&mut socket).await.unwrap_or_default() else {
                    return;
                };
                let ByteRange::Satisfiable(start, end) = parse_range(&request, size) else {
                    return;
                };
                tokio::time::sleep(Duration::from_millis(45)).await;
                if failure >= 400 {
                    let _ = socket.write_all(format!("HTTP/1.1 {failure} Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").as_bytes()).await;
                    return;
                }
                let header = format!("HTTP/1.1 206 Partial Content\r\nContent-Type: video/mp4\r\nContent-Range: bytes {start}-{end}/{size}\r\nContent-Length: {}\r\nETag: \"stable\"\r\nConnection: close\r\n\r\n",end-start+1);
                if socket.write_all(header.as_bytes()).await.is_err() {
                    return;
                }
                let mut pos = start;
                while pos <= end {
                    let len = (end - pos + 1).min(256 * 1024);
                    let data = if let Some(movie) = &movie {
                        movie[pos as usize..(pos + len) as usize].to_vec()
                    } else {
                        vec![(pos / MIB % 251) as u8; len as usize]
                    };
                    tokio::time::sleep(Duration::from_millis(12)).await;
                    if socket.write_all(&data).await.is_err() {
                        break;
                    }
                    bytes.fetch_add(len, Ordering::Relaxed);
                    pos += len;
                    if (1..=4).contains(&failure) {
                        break;
                    }
                }
            });
        }
    });
    (url, traffic)
}

#[tokio::test]
async fn interrupted_seek_resumes_at_the_missing_byte_with_a_bounded_retry_budget() {
    let size = 50 * 1024 * MIB;
    let start = size / 2 + 71 * MIB;
    let length = MIB + MIB / 2;
    for cuts in [3, 4] {
        let (upstream, traffic) = origin(size, cuts, None).await;
        let server = LocalMediaServer::start().unwrap();
        let client = reqwest::Client::new();
        let url = server.register_remote(RemoteSource {
            client: client.clone(),
            url: upstream,
            headers: vec![],
            size,
            content_type: "video/mp4".into(),
            etag: "\"stable\"".into(),
        });
        let response = client
            .get(&url)
            .header("Range", format!("bytes={start}-{}", start + length - 1))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 206);
        let data = response.bytes().await;
        if cuts == 3 {
            let data = data.expect("a recoverable interruption must not truncate the response");
            assert_eq!(data.len() as u64, length);
            for (i, chunk) in data.chunks(MIB as usize).enumerate() {
                assert!(chunk
                    .iter()
                    .all(|b| *b == ((start / MIB + i as u64) % 251) as u8));
            }
            assert_eq!(
                traffic.load(Ordering::Relaxed),
                length,
                "duplicate provider bytes"
            );
        } else {
            assert!(data.is_err(), "persistent failures must stop retrying");
            assert_eq!(traffic.load(Ordering::Relaxed), MIB);
        }
    }
}

#[tokio::test]
#[ignore = "cloud performance and fault simulation"]
async fn benchmark_cloud() {
    for (gb, fault) in [
        (1u64, 0),
        (5, 0),
        (10, 0),
        (25, 0),
        (50, 0),
        (5, 1),
        (5, 403),
        (5, 429),
        (5, 503),
        (5, 404),
    ] {
        let size = gb * 1024 * MIB;
        let (upstream, traffic) = origin(size, fault, None).await;
        let server = LocalMediaServer::start().unwrap();
        let client = reqwest::Client::new();
        let url = server.register_remote(RemoteSource {
            client: client.clone(),
            url: upstream,
            headers: vec![],
            size,
            content_type: "video/mp4".into(),
            etag: "\"stable\"".into(),
        });
        let mut reads = vec![
            (0, 36 * MIB),
            (size - MIB / 4, MIB / 4),
            (size / 2, 4 * MIB),
            (size / 2 + MIB, 2 * MIB),
            (size / 2, 4 * MIB),
        ];
        if fault != 0 {
            reads = vec![(0, 3 * MIB)]
        }
        let mut delivered = 0;
        for (start, len) in reads {
            let began = Instant::now();
            let mut response = client
                .get(&url)
                .header("Range", format!("bytes={start}-{}", start + len - 1))
                .send()
                .await
                .unwrap();
            let mut n = 0;
            let mut last = began;
            let mut gap = Duration::ZERO;
            let mut first = None;
            if response.status().as_u16() == 206 {
                while let Ok(Some(data)) = response.chunk().await {
                    if first.is_some() {
                        gap = gap.max(last.elapsed())
                    }
                    first.get_or_insert(began.elapsed());
                    last = Instant::now();
                    for i in [0, data.len() - 1] {
                        assert_eq!(data[i], ((start + n + i as u64) / MIB % 251) as u8);
                    }
                    n += data.len() as u64;
                }
            }
            println!("{gb}GiB fault={fault} offset={start} first={first:.0?} max_gap={gap:.0?} total={:.3?} delivered={n}/{len}",began.elapsed());
            if matches!(fault, 0 | 1 | 503) {
                assert_eq!(n, len)
            } else {
                assert_eq!(n, 0)
            }
            delivered += n;
        }
        println!(
            "origin={} player={delivered}",
            traffic.load(Ordering::Relaxed)
        );
    }
}

/// Measure both the cold writer and the first open-ended read after reopening
/// an oversized file. No manually created blocks or resolver hints.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "cloud cache performance and correctness"]
async fn benchmark_cloud_cache() {
    let size = 25 * 1024 * MIB;
    let len = 32 * MIB;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("movie.mp4");
    let (upstream, traffic) = origin(size, 0, None).await;
    let client = reqwest::Client::new();
    for cold in [true, false] {
        let server = LocalMediaServer::start().unwrap();
        let url = server.register_playback(
            RemoteSource {
                client: client.clone(),
                url: upstream.clone(),
                headers: vec![],
                size,
                content_type: "video/mp4".into(),
                etag: "probe".into(),
            },
            Some(PlaybackCache::start(path.clone(), size, 64 * MIB)),
        );
        server.set_active_media(std::slice::from_ref(&url)).unwrap();
        let before = traffic.load(Ordering::Relaxed);
        let began = Instant::now();
        let mut response = client
            .get(&url)
            .header("Range", format!("bytes=0-{}", len - 1))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap();
        let mut delivered = 0u64;
        let mut first = None;
        while let Some(bytes) = response.chunk().await.unwrap() {
            first.get_or_insert(began.elapsed());
            for i in [0, bytes.len() - 1] {
                assert_eq!(bytes[i], ((delivered + i as u64) / MIB % 251) as u8);
            }
            delivered += bytes.len() as u64;
        }
        let elapsed = began.elapsed();
        assert_eq!(delivered, len);
        server.set_active_media(&[]).unwrap();
        tokio::time::timeout(Duration::from_secs(5), async {
            while std::fs::read_dir(dir.path())
                .unwrap()
                .flatten()
                .filter(|e| e.file_name().to_string_lossy().starts_with(".range-"))
                .count()
                < 16
            {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("writer did not publish every block");
        let (fetched, _) = server.stream_stats(&url).unwrap();
        let sent = traffic.load(Ordering::Relaxed) - before;
        println!("25GiB cold={cold} first={first:.2?} elapsed={elapsed:.2?} origin={sent} read={fetched} delivered={delivered}");
        assert_eq!(fetched, if cold { len } else { 0 });
        assert!(!path.exists());
    }
}

#[cfg(target_os = "macos")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires a compiled local macOS player probe and a generated clip"]
async fn compare_cloud_players() {
    let movie = Arc::new(std::fs::read(std::env::var("PAW_CLIP").unwrap()).unwrap());
    let size = movie.len() as u64;
    for mode in ["paused-seek", "native", "webview"] {
        let (upstream, traffic) = origin(size, 0, Some(movie.clone())).await;
        let server = LocalMediaServer::start().unwrap();
        let url = server.register_remote(RemoteSource {
            client: reqwest::Client::new(),
            url: upstream,
            headers: vec![],
            size,
            content_type: "video/mp4".into(),
            etag: "\"stable\"".into(),
        });
        println!("{mode}");
        let result = std::process::Command::new(std::env::var("PAW_PROBE").unwrap())
            .arg(mode)
            .arg(url)
            .status()
            .unwrap();
        println!("upstream bytes {}", traffic.load(Ordering::Relaxed));
        assert!(result.success());
    }
}

/// Compare the actual platform decoders. Format support varies by hardware.
/// A control clip must complete on each decoder for the comparison to count.
#[cfg(target_os = "macos")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires generated fixtures and the macOS decoder probe"]
async fn report_apple_decoder_support() {
    let dir = std::path::PathBuf::from(std::env::var("PAW_FORMATS").unwrap());
    let server = LocalMediaServer::start().unwrap();
    for name in ["h264.mp4", "hevc.mp4", "av1.mp4", "h264.mkv", "vp9.webm"] {
        let path = dir.join(name);
        assert!(path.is_file());
        for mode in ["native", "webview"] {
            let status = tokio::process::Command::new(std::env::var("PAW_PROBE").unwrap())
                .env("PAW_COVER", "1")
                .arg(mode)
                .arg(server.url_for(&path))
                .kill_on_drop(true)
                .status()
                .await
                .unwrap();
            println!("format={name} engine={mode} complete={}", status.success());
            assert!(status.code().is_some(), "decoder crashed");
            if name == "h264.mp4" {
                assert!(status.success(), "H.264 control failed on {mode}");
            }
        }
    }
}

/// Real-time playback through both local-file and remote-range handlers.
/// Use a generated clip. File length determines how long the test runs.
#[cfg(target_os = "macos")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires a generated MP4 and the macOS decoder probe"]
async fn soak_generated_video() {
    let path = std::fs::canonicalize(std::env::var("PAW_CLIP").unwrap()).unwrap();
    let server = LocalMediaServer::start().unwrap();
    let upstream = server.url_for(&path);
    let url = server.register_remote(RemoteSource {
        client: reqwest::Client::builder().no_proxy().build().unwrap(),
        url: upstream.clone(),
        headers: vec![],
        size: path.metadata().unwrap().len(),
        content_type: "video/mp4".into(),
        etag: String::new(),
    });
    server.set_active_media(&[upstream, url.clone()]).unwrap();
    let mut probe = tokio::process::Command::new(std::env::var("PAW_PROBE").unwrap())
        .arg("soak")
        .arg(&url)
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    println!(
        "server={} decoder={}",
        std::process::id(),
        probe.id().unwrap()
    );
    let status = probe.wait().await.unwrap();
    let (bytes, issue) = server.stream_stats(&url).unwrap();
    println!("total upstream={bytes} recent_status={issue}");
    server.set_active_media(&[]).unwrap();
    assert!(status.success());
    assert!(bytes > 0);
}

/// Opt-in, online test. Keep signed media links in the process and pass only
/// a revocable loopback address to the decoder. No account or local DB.
#[cfg(target_os = "macos")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires an explicitly selected public post and a local macOS decoder probe"]
async fn soak_pawchive_hls() {
    use crate::infra::pawchive_api::ApiClient;
    use crate::shared::{config::PawchiveConfig, models::Attachment};
    let selection = std::env::var("PAW_POST").expect("set PAW_POST to service/creatorId/postId");
    let parts: Vec<_> = selection.split('/').collect();
    let [service, creator, id] = parts.as_slice() else {
        panic!("expected service/creatorId/postId")
    };
    let cfg = PawchiveConfig::default();
    let api = ApiClient::new(cfg.clone(), Default::default()).unwrap();
    let post = api
        .post(service, creator, id, None)
        .await
        .expect("post request failed");
    let root = post
        .all_files()
        .into_iter()
        .filter_map(|file| Attachment::new(&cfg, file))
        .filter(|file| !file.locked && !file.unavailable && !file.preview_only)
        .filter_map(|file| crate::infra::media::validate_media_url(&cfg, &file.url).ok())
        .find(|u| {
            u.path().ends_with(".m3u8") && u.host_str().is_some_and(|h| h.ends_with(".pawchive.pw"))
        })
        .expect("no playable Pawchive playlist");
    let http = crate::infra::media::streaming_client(&cfg).unwrap();
    let server = LocalMediaServer::start().unwrap();
    let stream = server.hls_session(http, root);
    let base = stream.url.strip_suffix("/0.m3u8").unwrap();
    let mut probe = tokio::process::Command::new(std::env::var("PAW_PROBE").unwrap())
        .arg("soak")
        .arg(&stream.url)
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    println!(
        "server={} decoder={}",
        std::process::id(),
        probe.id().unwrap()
    );
    let mut tick = tokio::time::interval(Duration::from_secs(30));
    let result = loop {
        tokio::select! {
            status = probe.wait() => break status.unwrap(),
            _ = tick.tick() => {
                let (bytes, issue) = server.stream_stats(base).unwrap();
                println!("upstream={bytes} recent_status={issue}");
            }
        }
    };
    let (bytes, _) = server.stream_stats(base).unwrap();
    println!("total upstream={bytes}");
    let address = base.to_owned();
    drop(stream);
    assert!(!server.owns_url(&address));
    assert!(result.success());
}
