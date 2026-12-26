//! Synthetic sparse files. Run with cargo test benchmark_cloud -- --ignored --nocapture.
use super::*;
use std::sync::atomic::{AtomicU64, Ordering};

async fn origin(size: u64, fault: u16, movie: Option<Arc<Vec<u8>>>) -> (String, Arc<AtomicU64>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/video.mp4", listener.local_addr().unwrap());
    let traffic = Arc::new(AtomicU64::new(0));
    let counter = traffic.clone();
    tokio::spawn(async move {
        let mut first = true;
        while let Ok((mut socket, _)) = listener.accept().await {
            let bytes = counter.clone();
            let movie = movie.clone();
            let failure = if first { fault } else { 0 };
            first = false;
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
                    if failure == 1 {
                        break;
                    }
                }
            });
        }
    });
    (url, traffic)
}

#[tokio::test]
#[ignore = "cloud performance and fault simulation"]
async fn benchmark_cloud() {
    for (gb, fault) in [
        (1u64, 0),
        (5, 0),
        (10, 0),
        (25, 0),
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

#[cfg(target_os = "macos")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires a compiled local macOS player probe and a generated clip"]
async fn compare_cloud_players() {
    let movie = Arc::new(std::fs::read(std::env::var("PAW_CLIP").unwrap()).unwrap());
    let size = movie.len() as u64;
    for mode in ["native", "webview"] {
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
