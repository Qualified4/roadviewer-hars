//! Device upload progress that `/api/progress` gives the library page's banner.
#![cfg(target_os = "linux")]
mod common;
use common::*;
use roadviewer_hars::{auth::random_token, store::now};
use serde_json::{Value, json};
use std::net::SocketAddr;
use tokio::{io::AsyncWriteExt, net::TcpStream};

const MIB: usize = 1024 * 1024;

async fn fixture() -> (tempfile::TempDir, Server, Value) {
    let temp = tempfile::tempdir().unwrap();
    let server = serve(open(temp.path()).await).await;
    let creds = pair(server.ui, server.device).await;
    (temp, server, creds)
}
async fn progress(ui: SocketAddr) -> Value {
    let (code, body) = http(ui, "GET", "/api/progress", &[], b"").await;
    assert_eq!(code, 200, "{body}");
    body
}
async fn active(ui: SocketAddr) -> Value {
    progress(ui).await["device_uploads"]["active"][0].clone()
}
/// Sends a PUT but only the first `sent` bytes of its body.
async fn hold(
    dev: SocketAddr,
    session: &Value,
    offset: usize,
    data: &[u8],
    sent: usize,
) -> (TcpStream, Vec<u8>) {
    let path = format!(
        "/api/device/uploads/{}/files/0?offset={offset}",
        session["id"].as_str().unwrap()
    );
    let request = request_bytes("PUT", &path, &bearer(session), data);
    let at = request.len() - data.len() + sent;
    let mut stream = TcpStream::connect(dev).await.unwrap();
    stream.write_all(&request[..at]).await.unwrap();
    (stream, request[at..].to_vec())
}

#[tokio::test(flavor = "multi_thread")]
async fn sequential_upload_reports_stored_bytes_then_its_result() {
    let (_temp, server, creds) = fixture().await;
    let (ui, dev) = (server.ui, server.device);
    assert_eq!(progress(ui).await, json!({"progress":{}}));
    let (log, video) = segment(1, 4000);
    let files: [&[u8]; 2] = [&log, &video];
    let body = batch(
        &random_token(),
        3,
        &[("rlog.zst", &log), ("qcamera.ts", &video)],
    );
    let session = begin(dev, &creds, &body).await;
    assert_eq!(put(dev, &session, 0, 0, &log).await.0, 200);
    assert_eq!(put(dev, &session, 1, 0, &video[..500]).await.0, 200);
    let shown = active(ui).await;
    assert_eq!(shown["state"], "receiving");
    assert_eq!(shown["received_bytes"], log.len() + 500);
    assert_eq!(shown["total_bytes"], log.len() + video.len());
    assert_eq!(shown["wire_bytes"], log.len() + 500);
    assert_eq!(
        (&shown["files_done"], &shown["files_total"]),
        (&json!(1), &json!(2))
    );
    assert_eq!(
        (&shown["segments_done"], &shown["segments_total"]),
        (&json!(0), &json!(1))
    );
    assert_eq!(shown["connections"], 0);
    assert_eq!(
        shown["current"],
        json!([{"route":"2026-11-15--12-00-00","segment":3,"kind":"qcamera.ts"}])
    );
    // Resent bytes travel again but are not stored twice.
    assert_eq!(put(dev, &session, 1, 0, &video[..400]).await.0, 200);
    let resent = active(ui).await;
    assert_eq!(resent["received_bytes"], shown["received_bytes"]);
    assert_eq!(resent["wire_bytes"], log.len() + 900);
    // A finish refused for missing bytes leaves the session receiving.
    assert_eq!(finish(dev, &session, &files).await.0, 409);
    assert_eq!(active(ui).await["state"], "receiving");

    assert_eq!(put(dev, &session, 1, 500, &video[500..]).await.0, 200);
    let done = active(ui).await;
    assert_eq!(done["segments_done"], 1);
    assert_eq!(finish(dev, &session, &files).await.0, 201);
    let uploads = progress(ui).await["device_uploads"].clone();
    assert_eq!(uploads["active"], json!([]));
    let completed = &uploads["completed"][0];
    assert_eq!(completed["key"], shown["key"]);
    assert_eq!(completed["bytes"], log.len() + video.len());
    assert!(completed["elapsed_ms"].is_u64());
    assert_eq!(
        (
            &completed["added"],
            &completed["updated"],
            &completed["duplicates"]
        ),
        (&json!(1), &json!(0), &json!(0))
    );
    // A repeated finish answers from the receipt and records nothing new.
    assert_eq!(finish(dev, &session, &files).await.0, 200);
    let again = progress(ui).await["device_uploads"]["completed"].clone();
    assert_eq!(again.as_array().unwrap().len(), 1);

    let mut second = body.clone();
    second["batch_id"] = json!(random_token());
    let session = begin(dev, &creds, &second).await;
    upload_all(dev, &session, &files, 4096).await;
    assert_eq!(finish(dev, &session, &files).await.0, 201);
    let completed = progress(ui).await["device_uploads"]["completed"][1].clone();
    assert_eq!(
        (&completed["added"], &completed["duplicates"]),
        (&json!(0), &json!(1))
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn parallel_connections_and_wire_bytes_move_before_chunks_are_stored() {
    let (_temp, server, creds) = fixture().await;
    let (ui, dev) = (server.ui, server.device);
    let data = (0..4 * MIB)
        .map(|i| (i.wrapping_mul(2_654_435_761) >> 13) as u8)
        .collect::<Vec<_>>();
    let body = serde_json::to_vec(&batch(&random_token(), 0, &[("rlog.zst", &data)])).unwrap();
    let mut headers = signed(&creds, &body, &random_token(), now() as u64);
    headers.retain(|h| h.0 != "X-RV-Max-Chunk");
    headers.push(("X-RV-Max-Chunk", "8388608".into()));
    headers.push(("X-RV-Parallel", "1".into()));
    let (code, session) = http(dev, "POST", "/api/device/uploads", &headers, &body).await;
    assert_eq!((code, &session["parallel_chunks"]), (201, &json!(true)));

    let mut held = Vec::new();
    for i in 0..4 {
        held.push(
            hold(
                dev,
                &session,
                i * MIB,
                &data[i * MIB..(i + 1) * MIB],
                MIB / 2,
            )
            .await,
        );
    }
    poll("the held halves to be counted", || async {
        active(ui).await["wire_bytes"] == 2 * MIB
    })
    .await;
    let shown = active(ui).await;
    assert_eq!(shown["connections"], 4);
    assert_eq!(shown["received_bytes"], 0);
    for (stream, _) in held.drain(2..) {
        stream.set_zero_linger().unwrap();
    }
    poll("dropped connections to be released", || async {
        active(ui).await["connections"] == 2
    })
    .await;
    for (mut stream, rest) in held {
        stream.write_all(&rest).await.unwrap();
        assert_eq!(parse_response(&read_all(&mut stream).await).0, 200);
    }
    let shown = active(ui).await;
    assert_eq!(shown["connections"], 0);
    assert_eq!(shown["received_bytes"], 2 * MIB);

    let cancel = format!("/api/device/uploads/{}", session["id"].as_str().unwrap());
    assert_eq!(
        http(dev, "DELETE", &cancel, &bearer(&session), b"").await.0,
        200
    );
    assert_eq!(progress(ui).await, json!({"progress":{}}));
}

#[tokio::test(flavor = "multi_thread")]
async fn only_the_library_sees_device_uploads_without_their_identifiers() {
    let (temp, server, creds) = fixture().await;
    let (ui, dev) = (server.ui, server.device);
    let browser = json!({"files":[{"name":"2026-11-15--12-00-00--9--rlog.zst","size":5}]});
    let mut headers = csrf();
    headers.push(("Content-Type", "application/json".into()));
    let (code, reply) = http(
        ui,
        "POST",
        "/api/uploads",
        &headers,
        browser.to_string().as_bytes(),
    )
    .await;
    assert!(code == 200 || code == 201, "{code} {reply}");
    assert_eq!(progress(ui).await, json!({"progress":{}}));

    let (log, _) = segment(2, 3000);
    let id = random_token();
    let body = batch(&id, 1, &[("rlog.zst", &log)]);
    let session = begin(dev, &creds, &body).await;
    assert_eq!(put(dev, &session, 0, 0, &log[..1000]).await.0, 200);
    let private = [
        session["id"].as_str().unwrap(),
        session["token"].as_str().unwrap(),
        creds["device_id"].as_str().unwrap(),
        id.as_str(),
        temp.path().to_str().unwrap(),
        "token_hash",
        "batch_hash",
    ];
    let receiving = progress(ui).await;
    assert_eq!(
        receiving["device_uploads"]["active"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(put(dev, &session, 0, 1000, &log[1000..]).await.0, 200);
    assert_eq!(finish(dev, &session, &[&log]).await.0, 201);
    let completed = progress(ui).await;
    assert_eq!(
        completed["device_uploads"]["completed"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    for text in [receiving.to_string(), completed.to_string()] {
        for value in private {
            assert!(!text.contains(value), "{value} in {text}");
        }
    }
    let (code, reply) = http(dev, "GET", "/api/progress", &bearer(&session), b"").await;
    assert_eq!(code, 404, "{reply}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_restart_keeps_stored_bytes_and_gives_a_new_key() {
    let (temp, server, creds) = fixture().await;
    let (log, _) = segment(3, 3000);
    let body = batch(&random_token(), 1, &[("rlog.zst", &log)]);
    let session = begin(server.device, &creds, &body).await;
    assert_eq!(
        put(server.device, &session, 0, 0, &log[..1000]).await.0,
        200
    );
    let before = active(server.ui).await;
    drop(server);
    let server = serve(open(temp.path()).await).await;
    let after = active(server.ui).await;
    assert_eq!(after["received_bytes"], 1000);
    assert_eq!(after["wire_bytes"], 0);
    assert_ne!(after["key"], before["key"]);
}
