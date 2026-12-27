//! Parallel (out-of-order) chunk uploads over real loopback TCP: negotiation, claims, faults and recovery.
#![cfg(target_os = "linux")]
mod common;
use common::*;
use roadviewer_hars::{auth::random_token, storage, store::now};
use serde_json::{Value, json};
use std::{
    collections::BTreeSet,
    net::SocketAddr,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};
use tokio::{io::AsyncWriteExt, net::TcpStream};

const KIB: usize = 1024;
const MIB: usize = 1024 * KIB;
const NEW_KEYS: [&str; 4] = [
    "parallel_chunks",
    "max_parallel_chunks",
    "chunk_window",
    "min_chunk_size",
];

async fn fixture() -> (tempfile::TempDir, Server, Value) {
    let temp = tempfile::tempdir().unwrap();
    let server = serve(open(temp.path()).await).await;
    let creds = pair(server.ui, server.device).await;
    (temp, server, creds)
}
fn bytes(seed: u8, len: usize) -> Vec<u8> {
    (0..len)
        .map(|i| (i.wrapping_mul(2_654_435_761) >> 13) as u8 ^ seed)
        .collect()
}
fn one(batch_id: &str, number: u32, data: &[u8]) -> Value {
    batch(batch_id, number, &[("rlog.zst", data)])
}
/// `begin` with the given `X-RV-Parallel` and `X-RV-Max-Chunk` values.
async fn negotiate(
    dev: SocketAddr,
    creds: &Value,
    batch: &Value,
    parallel: Option<&str>,
    max: Option<&str>,
) -> (u16, Value) {
    let body = serde_json::to_vec(batch).unwrap();
    let mut headers = signed(creds, &body, &random_token(), now() as u64);
    headers.retain(|h| h.0 != "X-RV-Max-Chunk");
    headers.extend(max.map(|v| ("X-RV-Max-Chunk", v.to_owned())));
    headers.extend(parallel.map(|v| ("X-RV-Parallel", v.to_owned())));
    http(dev, "POST", "/api/device/uploads", &headers, &body).await
}
async fn begin_parallel(dev: SocketAddr, creds: &Value, batch: &Value) -> Value {
    let (code, session) = negotiate(dev, creds, batch, Some("1"), Some("8388608")).await;
    assert!(code == 201 || code == 200, "{code} {session}");
    assert_eq!(session["parallel_chunks"], true, "{session}");
    session
}
fn folder(root: &Path, session: &Value) -> PathBuf {
    root.join(".uploads").join(session["id"].as_str().unwrap())
}
fn error(reply: &(u16, Value)) -> (u16, &str) {
    (reply.0, reply.1["error"].as_str().unwrap_or("none"))
}
async fn ranges(dev: SocketAddr, session: &Value, index: usize) -> Value {
    let (code, state) = status(dev, session).await;
    assert_eq!(code, 200, "{state}");
    state["files"][index]["ranges"].clone()
}
async fn slots_free(server: &Server) {
    poll("transfer slots to return", || async {
        server.app.transfer_slots_available() == 8
    })
    .await;
}
/// A PUT whose body stops part-way until `complete` or `reset`.
struct Held {
    stream: TcpStream,
    rest: Vec<u8>,
}
async fn hold(
    dev: SocketAddr,
    session: &Value,
    index: usize,
    offset: usize,
    data: &[u8],
    sent: usize,
) -> Held {
    let path = format!(
        "/api/device/uploads/{}/files/{index}?offset={offset}",
        session["id"].as_str().unwrap()
    );
    let request = request_bytes("PUT", &path, &bearer(session), data);
    let at = request.len() - data.len() + sent;
    let mut stream = TcpStream::connect(dev).await.unwrap();
    stream.write_all(&request[..at]).await.unwrap();
    stream.flush().await.unwrap();
    Held {
        stream,
        rest: request[at..].to_vec(),
    }
}
impl Held {
    async fn complete(mut self) -> (u16, Value) {
        self.stream.write_all(&self.rest).await.unwrap();
        parse_response(&read_all(&mut self.stream).await)
    }
    fn reset(self) {
        self.stream.set_zero_linger().unwrap();
    }
}
/// Waits until the bytes of a held PUT are in the file.
async fn stored(path: &Path, offset: usize, expected: &[u8]) {
    poll("held bytes to reach the file", || async {
        std::fs::read(path).is_ok_and(|v| v.get(offset..offset + expected.len()) == Some(expected))
    })
    .await;
}
async fn clean(root: &Path, server: &Server, registered: &[&[&[u8]]], sessions: usize) {
    invariants(
        root,
        server.ui,
        Expect {
            registered,
            sessions,
        },
    )
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn negotiation_only_adds_fields_for_uploaders_that_ask() {
    let (temp, server, creds) = fixture().await;
    let dev = server.device;
    let data = bytes(1, 300 * KIB);
    let keys = |v: &Value| v.as_object().unwrap().keys().cloned().collect::<Vec<_>>();
    let old = [
        "checksum_mode",
        "chunk_size",
        "expires_at",
        "files",
        "id",
        "idle_timeout_seconds",
        "token",
    ];
    for (n, (parallel, max)) in [
        (None, Some("8388608")),
        (Some("0"), Some("8388608")),
        (Some("true"), Some("8388608")),
        (Some("1"), Some("32768")),
        (Some("1"), Some("65535")),
    ]
    .into_iter()
    .enumerate()
    {
        let manifest = one(&format!("sequential_batch_{n}"), n as u32, &data);
        let (code, session) = negotiate(dev, &creds, &manifest, parallel, max).await;
        assert_eq!(code, 201);
        assert_eq!(keys(&session), old, "{parallel:?} {max:?}");
        assert_eq!(
            keys(&session["files"][0]),
            ["index", "name", "received", "size"]
        );
        // A sequential session stays one, whatever a later begin asks for.
        let (code, again) = negotiate(dev, &creds, &manifest, Some("1"), Some("8388608")).await;
        assert_eq!((code, keys(&again)), (200, old.map(str::to_owned).to_vec()));
        let state = status(dev, &again).await.1;
        assert_eq!(keys(&state), ["expires_at", "files", "id", "state"]);
        assert_eq!(
            keys(&state["files"][0]),
            ["index", "name", "received", "size"]
        );
        assert_eq!(
            error(&put(dev, &again, 0, 64 * KIB, &data[64 * KIB..128 * KIB]).await),
            (409, "offset_conflict")
        );
        assert_eq!(put(dev, &again, 0, 0, &data[..1]).await.0, 200);
    }
    // Without X-RV-Max-Chunk the default 256 KiB is large enough.
    let manifest = one("parallel_default_1", 50, &data);
    let (code, session) = negotiate(dev, &creds, &manifest, Some("1"), None).await;
    assert_eq!((code, &session["chunk_size"]), (201, &json!(256 * KIB)));
    assert!(NEW_KEYS.iter().all(|k| session.get(k).is_some()));
    assert_eq!(session["files"][0]["ranges"], json!([]));
    assert_eq!(session["max_parallel_chunks"], 5);
    assert_eq!(session["chunk_window"], 64 * MIB);
    assert_eq!(session["min_chunk_size"], 64 * KIB);
    // More files than a response can describe at their most fragmented.
    let segments = (0..17)
        .map(|n| {
            let files = ["rlog.zst", "qcamera.ts", "fcamera.hevc", "ecamera.hevc"]
                .map(|kind| json!({"kind":kind,"size":9,"sha256":null}));
            json!({"route":"2026-11-15--12-00-00","segment":n,"files":files})
        })
        .collect::<Vec<_>>();
    for (n, count, granted) in [(1, 16, true), (2, 17, false)] {
        let manifest =
            json!({"batch_id":format!("many_files_batch_{n}"),"segments":segments[..count]});
        let (code, session) = negotiate(dev, &creds, &manifest, Some("1"), Some("8388608")).await;
        assert_eq!(code, 201);
        assert_eq!(session.get("parallel_chunks").is_some(), granted);
    }
    clean(temp.path(), &server, &[], 8).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn reconnecting_without_ranges_continues_as_a_sequential_upload() {
    for restart in [false, true] {
        for (parallel, max) in [
            (None, Some("32768")),
            (Some("0"), Some("8388608")),
            (Some("1"), Some("32768")),
        ] {
            let (temp, mut server, creds) = fixture().await;
            let data = bytes(2, 600 * KIB);
            let video = bytes(3, 200 * KIB);
            let files: [&[u8]; 2] = [&data, &video];
            let manifest = batch(
                "downgraded_batch_01",
                1,
                &[("rlog.zst", &data), ("qcamera.ts", &video)],
            );
            let first = begin_parallel(server.device, &creds, &manifest).await;
            for (index, from, to) in [(0, 0, 100), (0, 200, 300), (0, 400, 600), (1, 100, 200)] {
                let part = &files[index][from * KIB..to * KIB];
                assert_eq!(
                    put(server.device, &first, index, from * KIB, part).await.0,
                    200
                );
            }
            if restart {
                drop(server);
                server = serve(open(temp.path()).await).await;
            }
            let dev = server.device;
            assert_eq!(
                ranges(dev, &first, 0).await,
                json!([
                    [0, 100 * KIB],
                    [200 * KIB, 300 * KIB],
                    [400 * KIB, 600 * KIB]
                ])
            );
            let (code, session) = negotiate(dev, &creds, &manifest, parallel, max).await;
            assert_eq!(code, 200);
            assert!(NEW_KEYS.iter().all(|k| session.get(k).is_none()));
            assert_eq!(session["files"][0]["received"], 100 * KIB);
            assert_eq!(session["files"][1]["received"], 0);
            assert!(session["files"][0].get("ranges").is_none());
            assert_eq!(
                error(&status(dev, &first).await),
                (401, "invalid_upload_token")
            );
            let state = status(dev, &session).await.1;
            assert_eq!(state["files"][0]["received"], 100 * KIB);
            assert!(state["files"][0].get("ranges").is_none());
            // The sequential length, order and conflict rules, down to one byte.
            let next = &data[100 * KIB..100 * KIB + 1];
            assert_eq!(
                put(dev, &session, 0, 100 * KIB, next).await.1["received"],
                100 * KIB + 1
            );
            assert_eq!(put(dev, &session, 0, 100 * KIB, next).await.0, 200);
            for (offset, part) in [
                (200 * KIB, &data[200 * KIB..201 * KIB]),
                (0, &[data[0] ^ 1][..]),
            ] {
                assert_eq!(
                    error(&put(dev, &session, 0, offset, part).await),
                    (409, "offset_conflict")
                );
            }
            clean(temp.path(), &server, &[], 1).await;
            let (_, session) = negotiate(dev, &creds, &manifest, Some("1"), Some("8388608")).await;
            assert!(session.get("parallel_chunks").is_none(), "never promoted");
            upload_all(dev, &session, &files, 32 * KIB).await;
            assert_eq!(finish(dev, &session, &files).await.0, 201);
            clean(temp.path(), &server, &[&files], 0).await;
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn begin_does_not_wait_for_another_batch() {
    for parallel in [None, Some("1")] {
        let (_temp, server, creds) = fixture().await;
        let dev = server.device;
        let (log, video) = (bytes(4, 256 * KIB), bytes(5, 256 * KIB));
        let manifest = batch(
            "receiving_batch_001",
            1,
            &[("rlog.zst", &log), ("qcamera.ts", &video)],
        );
        let (_, session) = negotiate(dev, &creds, &manifest, parallel, Some("8388608")).await;
        let held = hold(dev, &session, 0, 0, &log, 100 * KIB).await;
        stored(
            &folder(&server.app.store.root, &session).join("0"),
            0,
            &log[..KIB],
        )
        .await;
        let started = Instant::now();
        let next = one("following_batch_001", 2, &video);
        let begin = tokio::spawn({
            let creds = creds.clone();
            async move { negotiate(dev, &creds, &next, parallel, Some("8388608")).await }
        });
        tokio::time::sleep(Duration::from_millis(100)).await;
        // Another file, so that the held PUT's own file lock plays no part.
        assert_eq!(put(dev, &session, 1, 0, &video).await.0, 200);
        assert_eq!(begin.await.unwrap().0, 201);
        assert!(started.elapsed() < Duration::from_secs(2));
        assert_eq!(held.complete().await.0, 200);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn four_connections_write_one_file_and_complete_in_reverse() {
    let (temp, server, creds) = fixture().await;
    let dev = server.device;
    let data = bytes(6, 4 * MIB);
    let session = begin_parallel(dev, &creds, &one("reverse_batch_00001", 1, &data)).await;
    let mut held = Vec::new();
    for n in 0..4 {
        held.push(
            hold(
                dev,
                &session,
                0,
                n * MIB,
                &data[n * MIB..(n + 1) * MIB],
                MIB / 2,
            )
            .await,
        );
    }
    let file = folder(temp.path(), &session).join("0");
    for n in 0..4 {
        stored(&file, n * MIB, &data[n * MIB..n * MIB + KIB]).await;
    }
    assert_eq!(ranges(dev, &session, 0).await, json!([]));
    assert_eq!(
        error(&finish(dev, &session, &[&data]).await),
        (409, "upload_busy")
    );
    for n in (0..4).rev() {
        let reply = held.pop().unwrap().complete().await;
        assert_eq!(
            (reply.0, &reply.1["received"]),
            (200, &json!((n + 1) * MIB))
        );
        assert_eq!(ranges(dev, &session, 0).await, json!([[n * MIB, 4 * MIB]]));
    }
    clean(temp.path(), &server, &[], 1).await;
    assert_eq!(finish(dev, &session, &[&data]).await.0, 201);
    clean(temp.path(), &server, &[&[&data]], 0).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn stored_bytes_never_change_and_a_byte_has_one_writer() {
    let (temp, server, creds) = fixture().await;
    let dev = server.device;
    let data = bytes(7, 512 * KIB);
    let mut other = data.clone();
    other.iter_mut().for_each(|b| *b ^= 0xff);
    let session = begin_parallel(dev, &creds, &one("immutable_batch_001", 1, &data)).await;
    let file = folder(temp.path(), &session).join("0");
    assert_eq!(put(dev, &session, 0, 0, &data[..128 * KIB]).await.0, 200);

    // Different bytes over a stored part: refused as soon as they arrive, and with a complete body.
    let mut held = hold(
        dev,
        &session,
        0,
        64 * KIB,
        &other[64 * KIB..192 * KIB],
        32 * KIB,
    )
    .await;
    let reply = parse_response(&read_all(&mut held.stream).await);
    assert_eq!(error(&reply), (409, "offset_conflict"));
    slots_free(&server).await;
    assert_eq!(
        error(&put(dev, &session, 0, 64 * KIB, &other[64 * KIB..192 * KIB]).await),
        (409, "offset_conflict")
    );
    assert_eq!(
        error(&put(dev, &session, 0, 0, &other[..64 * KIB]).await),
        (409, "offset_conflict")
    );
    assert_eq!(
        std::fs::read(&file).unwrap()[..128 * KIB],
        data[..128 * KIB]
    );

    // A chunk being written holds its missing bytes only; the rest of the file stays available.
    let held = hold(
        dev,
        &session,
        0,
        64 * KIB,
        &data[64 * KIB..256 * KIB],
        100 * KIB,
    )
    .await;
    stored(&file, 128 * KIB, &data[128 * KIB..129 * KIB]).await;
    for (from, to) in [(64, 256), (192, 320), (128, 192)] {
        assert_eq!(
            error(&put(dev, &session, 0, from * KIB, &data[from * KIB..to * KIB]).await),
            (409, "upload_busy")
        );
    }
    assert_eq!(put(dev, &session, 0, 0, &data[..128 * KIB]).await.0, 200);
    assert_eq!(
        put(dev, &session, 0, 256 * KIB, &data[256 * KIB..320 * KIB])
            .await
            .0,
        200
    );
    // A reset leaves nothing stored and gives the bytes back.
    held.reset();
    slots_free(&server).await;
    assert_eq!(
        ranges(dev, &session, 0).await,
        json!([[0, 128 * KIB], [256 * KIB, 320 * KIB]])
    );
    // Wrong unacknowledged bytes are overwritten by the chunk that is acknowledged.
    let wrong = &other[128 * KIB..256 * KIB];
    let held = hold(dev, &session, 0, 128 * KIB, wrong, 70 * KIB).await;
    stored(&file, 128 * KIB, &wrong[..KIB]).await;
    held.reset();
    slots_free(&server).await;
    for (from, to) in [(100, 300), (300, 512)] {
        assert_eq!(
            put(dev, &session, 0, from * KIB, &data[from * KIB..to * KIB])
                .await
                .0,
            200
        );
    }
    assert_eq!(std::fs::read(&file).unwrap(), data);

    // A wrong whole-file digest is a different refusal and drops the session.
    assert_eq!(
        error(&finish(dev, &session, &[&other]).await),
        (422, "checksum_mismatch")
    );
    assert_eq!(
        error(&status(dev, &session).await),
        (404, "session_not_found")
    );
    clean(temp.path(), &server, &[], 0).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn bad_ranges_are_refused_without_a_trace() {
    let (temp, server, creds) = fixture().await;
    let dev = server.device;
    // Declared larger than it is ever sent, to reach past the window.
    let size = 200 * MIB;
    let manifest = json!({"batch_id":"boundary_batch_0001","segments":[{"route":"2026-11-15--12-00-00","segment":1,
        "files":[{"kind":"rlog.zst","size":size,"sha256":null}]}]});
    let (_, session) = negotiate(dev, &creds, &manifest, Some("1"), Some("131072")).await;
    let data = bytes(8, 256 * KIB);
    assert_eq!(put(dev, &session, 0, 0, &data[..64 * KIB]).await.0, 200);
    let expected = json!([[0, 64 * KIB]]);
    let id = session["id"].as_str().unwrap();
    let send = async |index: &str, query: &str, body: &[u8]| {
        let path = format!("/api/device/uploads/{id}/files/{index}{query}");
        http(dev, "PUT", &path, &bearer(&session), body).await
    };
    let chunk = &data[..64 * KIB];
    for (query, body, code) in [
        ("?offset=65536".into(), &data[..0], "invalid_chunk"),
        ("?offset=65536".into(), &data[..63 * KIB], "invalid_chunk"),
        (
            "?offset=65536".into(),
            &data[..128 * KIB + 1],
            "invalid_chunk",
        ),
        (
            format!("?offset={}", size - 64 * KIB + 1),
            chunk,
            "invalid_chunk",
        ),
        (format!("?offset={}", u64::MAX), chunk, "invalid_chunk"),
        ("?offset=-1".into(), chunk, "invalid_offset"),
        ("?offset=x".into(), chunk, "invalid_offset"),
        (
            "?offset=18446744073709551616".into(),
            chunk,
            "invalid_offset",
        ),
        (String::new(), chunk, "invalid_offset"),
    ] {
        assert_eq!(
            error(&send("0", &query, body).await),
            (400, code),
            "{query} {}",
            body.len()
        );
        assert_eq!(ranges(dev, &session, 0).await, expected);
    }
    assert_eq!(
        error(&send("1", "?offset=0", chunk).await),
        (404, "session_not_found")
    );
    assert_eq!(send("-1", "?offset=0", chunk).await.0, 400);
    // The window: its last byte is allowed, one more is not, and a stored chunk is compared wherever it is.
    let window = 64 * KIB + 64 * MIB;
    assert_eq!(
        error(&put(dev, &session, 0, window - 64 * KIB + 1, chunk).await),
        (409, "chunk_window_exceeded")
    );
    assert_eq!(put(dev, &session, 0, window - 64 * KIB, chunk).await.0, 200);
    let expected = json!([[0, 64 * KIB], [window - 64 * KIB, window]]);
    assert_eq!(ranges(dev, &session, 0).await, expected);
    assert_eq!(put(dev, &session, 0, window - 64 * KIB, chunk).await.0, 200);
    // A body of unknown length is refused before it is collected, a longer or shorter one by its framing.
    let head = |framing: &str| {
        format!(
            "PUT /api/device/uploads/{id}/files/0?offset=65536 HTTP/1.1\r\nHost: x\r\nConnection: close\r\nAuthorization: Bearer {}\r\n{framing}\r\n\r\n",
            session["token"].as_str().unwrap()
        )
    };
    let mut stream = TcpStream::connect(dev).await.unwrap();
    stream
        .write_all(head("Transfer-Encoding: chunked").as_bytes())
        .await
        .unwrap();
    assert_eq!(
        error(&parse_response(&read_all(&mut stream).await)),
        (400, "invalid_chunk")
    );
    let mut stream = TcpStream::connect(dev).await.unwrap();
    stream
        .write_all(head("Content-Length: 65536").as_bytes())
        .await
        .unwrap();
    stream.write_all(&chunk[..KIB]).await.unwrap();
    stream.shutdown().await.unwrap();
    drop(stream);
    slots_free(&server).await;
    assert_eq!(ranges(dev, &session, 0).await, expected);
    let empty = json!({"batch_id":"zero_size_batch_001","segments":[{"route":"2026-11-15--12-00-00","segment":2,
        "files":[{"kind":"rlog.zst","size":0,"sha256":null}]}]});
    assert_eq!(
        error(&negotiate(dev, &creds, &empty, Some("1"), None).await),
        (400, "invalid_file")
    );
    clean(temp.path(), &server, &[], 1).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_gap_smaller_than_a_chunk_is_filled_by_a_longer_one() {
    let (temp, server, creds) = fixture().await;
    let dev = server.device;
    let data = bytes(9, 200 * KIB + 3);
    let session = begin_parallel(dev, &creds, &one("one_byte_gap_batch1", 1, &data)).await;
    let gap = 64 * KIB;
    assert_eq!(put(dev, &session, 0, 0, &data[..gap]).await.0, 200);
    assert_eq!(
        put(dev, &session, 0, gap + 1, &data[gap + 1..2 * gap + 1])
            .await
            .0,
        200
    );
    // The last chunk may be short because it reaches the end.
    let tail = 200 * KIB;
    assert_eq!(put(dev, &session, 0, tail, &data[tail..]).await.0, 200);
    assert_eq!(
        error(&finish(dev, &session, &[&data]).await),
        (409, "incomplete_upload")
    );
    assert_eq!(
        error(&put(dev, &session, 0, gap, &data[gap..gap + 1]).await),
        (400, "invalid_chunk")
    );
    assert_eq!(put(dev, &session, 0, gap, &data[gap..2 * gap]).await.0, 200);
    assert_eq!(
        ranges(dev, &session, 0).await,
        json!([[0, 2 * gap + 1], [tail, data.len()]])
    );
    assert_eq!(
        put(dev, &session, 0, 2 * gap + 1, &data[2 * gap + 1..])
            .await
            .0,
        200
    );
    assert_eq!(finish(dev, &session, &[&data]).await.0, 201);
    clean(temp.path(), &server, &[&[&data]], 0).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn five_connections_with_resets_and_overlaps_always_converge() {
    let (temp, server, creds) = fixture().await;
    let dev = server.device;
    let mut registered = Vec::new();
    for seed in 0..20u64 {
        let data = std::sync::Arc::new(bytes(seed as u8 + 10, 1500 * KIB + seed as usize * 77));
        let manifest = one(&format!("stress_batch_{seed:06}"), seed as u32, &data);
        let session = begin_parallel(dev, &creds, &manifest).await;
        let workers = (0..5u64)
            .map(|worker| {
                let (data, session) = (data.clone(), session.clone());
                tokio::spawn(async move {
                    let mut state = (seed * 5 + worker + 1).wrapping_mul(0x9e37_79b9_7f4a_7c15);
                    let mut next = |limit: usize| {
                        state ^= state << 13;
                        state ^= state >> 7;
                        state ^= state << 17;
                        (state % limit as u64) as usize
                    };
                    loop {
                        let (code, state) = status(dev, &session).await;
                        assert_eq!(code, 200, "{state}");
                        let rows = state["files"][0]["ranges"].as_array().unwrap().clone();
                        let mut at = 0;
                        let mut gaps = Vec::new();
                        for row in &rows {
                            let (from, to) = (
                                row[0].as_u64().unwrap() as usize,
                                row[1].as_u64().unwrap() as usize,
                            );
                            if at < from {
                                gaps.push(at);
                            }
                            at = to;
                        }
                        if at < data.len() {
                            gaps.push(at);
                        }
                        if gaps.is_empty() {
                            return;
                        }
                        // Start in or before a gap; lengths cross stored bytes and other writers.
                        let start = gaps[next(gaps.len())] + next(3) * 64 * KIB;
                        let start = start.saturating_sub(next(2) * 10 * KIB).min(data.len() - 1);
                        let end = (start + 64 * KIB + next(200 * KIB)).min(data.len());
                        let part = &data[start..end];
                        if next(4) == 0 {
                            hold(dev, &session, 0, start, part, next(part.len()))
                                .await
                                .reset();
                            continue;
                        }
                        let reply = put(dev, &session, 0, start, part).await;
                        assert!(
                            reply.0 == 200 || error(&reply) == (409, "upload_busy"),
                            "{reply:?}"
                        );
                    }
                })
            })
            .collect::<Vec<_>>();
        for worker in workers {
            worker.await.unwrap();
        }
        slots_free(&server).await;
        let reply = finish(dev, &session, &[&data]).await;
        assert_eq!(reply.0, 201, "seed {seed}: {}", reply.1);
        registered.push(data);
    }
    let files = registered
        .iter()
        .map(|d| [d.as_slice()])
        .collect::<Vec<_>>();
    let files = files.iter().map(|f| f.as_slice()).collect::<Vec<_>>();
    clean(temp.path(), &server, &files, 0).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_journaled_session_takes_no_more_bytes() {
    use std::os::unix::fs::PermissionsExt;
    for (parallel, moved, restart) in [
        (Some("1"), false, false),
        (Some("1"), true, false),
        (Some("1"), true, true),
        (None, true, false),
    ] {
        let (temp, mut server, creds) = fixture().await;
        let root = temp.path().to_path_buf();
        let (log, video) = (bytes(11, 200 * KIB), bytes(12, 100 * KIB));
        let files: [&[u8]; 2] = [&log, &video];
        let manifest = batch(
            "journaled_batch_001",
            1,
            &[("rlog.zst", &log), ("qcamera.ts", &video)],
        );
        let (_, session) =
            negotiate(server.device, &creds, &manifest, parallel, Some("8388608")).await;
        for (index, data) in files.iter().enumerate() {
            assert_eq!(put(server.device, &session, index, 0, data).await.0, 200);
        }
        // The recording folder cannot be created, so registration stops right after its journal.
        let mode = |m| std::fs::set_permissions(&root, PermissionsExt::from_mode(m)).unwrap();
        mode(0o555);
        let reply = finish(server.device, &session, &files).await;
        mode(0o755);
        assert_eq!(reply.0, 500, "{reply:?}");
        let path = folder(&root, &session);
        let plan: Value =
            serde_json::from_slice(&std::fs::read(path.join("commit.json")).unwrap()).unwrap();
        if moved {
            // As if the process had stopped after the first move.
            let first = &plan["moves"][0];
            let target = root
                .join(first["id"].as_str().unwrap())
                .join(first["kind"].as_str().unwrap());
            std::fs::create_dir_all(target.parent().unwrap()).unwrap();
            std::fs::rename(path.join(first["index"].to_string()), target).unwrap();
        }
        let dev = server.device;
        for (index, data) in files.iter().enumerate() {
            let mut wrong = data.to_vec();
            wrong[0] ^= 1;
            assert_eq!(
                error(&put(dev, &session, index, 0, &wrong).await),
                (409, "upload_busy")
            );
        }
        assert_eq!(error(&status(dev, &session).await), (409, "upload_busy"));
        assert_eq!(
            error(&negotiate(dev, &creds, &manifest, parallel, Some("8388608")).await),
            (409, "upload_busy")
        );
        assert_eq!(
            path.join("0").exists(),
            !moved,
            "a PUT must not recreate a moved file"
        );
        if restart {
            // Startup finishes the registration; the token still answers from the receipt.
            drop(server);
            server = serve(open(&root).await).await;
            let (code, state) = status(server.device, &session).await;
            assert_eq!((code, &state["state"]), (200, &json!("completed")));
        } else {
            assert_eq!(finish(dev, &session, &files).await.0, 201);
        }
        assert_eq!(finish(server.device, &session, &files).await.0, 200);
        let again = negotiate(server.device, &creds, &manifest, parallel, None).await;
        assert_eq!((again.0, &again.1["state"]), (200, &json!("completed")));
        clean(&root, &server, &[&files], 0).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn records_and_data_that_disagree_are_received_again() {
    let data = bytes(13, 400 * KIB);
    let all = json!([[0, 100 * KIB], [200 * KIB, 300 * KIB]]);
    type Damage = fn(&Path);
    let cases: [(Damage, Value); 6] = [
        (|_| {}, all),
        (
            |f| std::fs::remove_file(f.join("0.ranges")).unwrap(),
            json!([]),
        ),
        (
            |f| std::fs::write(f.join("0.ranges"), "[[0,").unwrap(),
            json!([]),
        ),
        (
            |f| std::fs::write(f.join("0.ranges"), "[[0,1],[1,2]]").unwrap(),
            json!([]),
        ),
        (
            |f| {
                std::fs::write(
                    f.join("0.ranges"),
                    format!("[{}[2,3]]", "[0,1],".repeat(1 << 20)),
                )
                .unwrap()
            },
            json!([]),
        ),
        // The data lost its end, as after a power loss.
        (
            |f| {
                std::fs::OpenOptions::new()
                    .write(true)
                    .open(f.join("0"))
                    .unwrap()
                    .set_len(250 * KIB as u64)
                    .unwrap()
            },
            json!([[0, 100 * KIB], [200 * KIB, 250 * KIB]]),
        ),
    ];
    for (damage, expected) in cases {
        let (temp, server, creds) = fixture().await;
        let manifest = one("recovered_batch_001", 1, &data);
        let session = begin_parallel(server.device, &creds, &manifest).await;
        for from in [0, 200] {
            let part = &data[from * KIB..(from + 100) * KIB];
            assert_eq!(
                put(server.device, &session, 0, from * KIB, part).await.0,
                200
            );
        }
        drop(server);
        damage(&folder(temp.path(), &session));
        let server = serve(open(temp.path()).await).await;
        let dev = server.device;
        assert_eq!(ranges(dev, &session, 0).await, expected);
        clean(temp.path(), &server, &[], 1).await;
        let session = begin_parallel(dev, &creds, &manifest).await;
        assert_eq!(session["files"][0]["ranges"], expected);
        for from in (0..400).step_by(100) {
            let part = &data[from * KIB..(from + 100) * KIB];
            assert_eq!(put(dev, &session, 0, from * KIB, part).await.0, 200);
        }
        assert_eq!(finish(dev, &session, &[&data]).await.0, 201);
        clean(temp.path(), &server, &[&[&data]], 0).await;
    }
}

struct Proc {
    child: Child,
    ui: SocketAddr,
    device: SocketAddr,
}
impl Drop for Proc {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
async fn start(root: &Path, crash: Option<(&str, &Path)>) -> Proc {
    let port = || {
        std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
    };
    for _ in 0..5 {
        let (ui, device) = (port(), port());
        let mut command = Command::new(env!("CARGO_BIN_EXE_roadviewer-hars"));
        command
            .env("HARS_DATA", root)
            .env("HARS_WEB", web())
            .env("HARS_INGRESS_ONLY", "0")
            .env("HARS_BIND", ui.to_string())
            .env("HARS_DEVICE_BIND", device.to_string())
            .env("RUST_LOG", "off")
            .env_remove("HARS_CRASH_POINT")
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        if let Some((point, marker)) = crash {
            command
                .env("HARS_CRASH_POINT", point)
                .env("HARS_CRASH_MARKER", marker);
        }
        let mut proc = Proc {
            child: command.spawn().unwrap(),
            ui,
            device,
        };
        let begun = Instant::now();
        while begun.elapsed() < DEADLINE && proc.child.try_wait().unwrap().is_none() {
            if TcpStream::connect(device).await.is_ok()
                && TcpStream::connect(ui).await.is_ok()
                && http(ui, "GET", "/health", &[], b"").await.0 == 200
            {
                return proc;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
    panic!("server did not start");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_killed_server_keeps_exactly_the_recorded_chunks() {
    for (point, kept) in [("chunk_before_sync", false), ("chunk_after_sync", true)] {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("data");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(
            root.join(".processing-settings.json"),
            br#"{"auto_convert":false}"#,
        )
        .unwrap();
        let marker = temp.path().join("marker");
        let server = start(&root, Some((point, &marker))).await;
        let creds = pair(server.ui, server.device).await;
        let data = bytes(14, 300 * KIB);
        let manifest = one(&format!("killed_{point}"), 1, &data);
        let session = begin_parallel(server.device, &creds, &manifest).await;
        let dev = server.device;
        let part = data[100 * KIB..200 * KIB].to_vec();
        let pending = tokio::spawn({
            let session = session.clone();
            async move { put(dev, &session, 0, 100 * KIB, &part).await }
        });
        poll(point, || async {
            std::fs::read_to_string(&marker).is_ok_and(|v| v == point)
        })
        .await;
        drop(server);
        assert_eq!(pending.await.unwrap().0, 0, "nothing was acknowledged");
        let server = start(&root, None).await;
        let dev = server.device;
        let expected = if kept {
            json!([[100 * KIB, 200 * KIB]])
        } else {
            json!([])
        };
        assert_eq!(ranges(dev, &session, 0).await, expected);
        for from in [200, 100, 0] {
            let part = &data[from * KIB..(from + 100) * KIB];
            assert_eq!(put(dev, &session, 0, from * KIB, part).await.0, 200);
        }
        assert_eq!(finish(dev, &session, &[&data]).await.0, 201);
        invariants(
            &root,
            server.ui,
            Expect {
                registered: &[&[&data]],
                sessions: 0,
            },
        )
        .await;
    }
}

/// A declared 100 MiB file of which only the last 64 KiB of the window are sent.
async fn holed(dev: SocketAddr, creds: &Value, number: u32) -> Value {
    let manifest = json!({"batch_id":format!("holed_batch_{number:08}"),"segments":[{"route":"2026-11-15--12-00-00","segment":number,
        "files":[{"kind":"rlog.zst","size":100 * MIB,"sha256":null},{"kind":"qcamera.ts","size":100 * MIB,"sha256":null}]}]});
    let session = begin_parallel(dev, creds, &manifest).await;
    for index in 0..2 {
        let part = bytes(15, 64 * KIB);
        assert_eq!(
            put(dev, &session, index, 64 * MIB - 64 * KIB, &part)
                .await
                .0,
            200
        );
    }
    session
}

#[tokio::test(flavor = "multi_thread")]
async fn holes_are_still_reserved_and_never_evict_a_recording() {
    let (temp, server, creds) = fixture().await;
    let dev = server.device;
    let root = temp.path();
    let old = bytes(16, 300 * KIB);
    let session = begin(dev, &creds, &one("old_recording_batch", 90, &old)).await;
    upload_all(dev, &session, &[&old], 64 * KIB).await;
    assert_eq!(finish(dev, &session, &[&old]).await.0, 201);
    let before = server.app.store.used().await.unwrap();
    for number in 0..3 {
        holed(dev, &creds, number).await;
    }
    // 6 files with 64 KiB each: everything else is still to come and none of the 384 MiB of holes is used.
    let declared = 600 * MIB as u64;
    let reserved = storage::reserved(root).await.unwrap();
    assert!(
        reserved > declared - MIB as u64 && reserved <= declared + MIB as u64,
        "{reserved}"
    );
    let used = server.app.store.used().await.unwrap() - before;
    assert!((6 * 64 * KIB as u64..MIB as u64).contains(&used), "{used}");

    // Room for another small recording: registering it must not remove the old one.
    let settings = json!({"max_bytes": before + 4 * MIB as u64, "policy": "delete_oldest"});
    let mut headers = csrf();
    headers.push(("Content-Type", "application/json".into()));
    let new = bytes(17, 200 * KIB);
    let session = begin(dev, &creds, &one("new_recording_batch", 91, &new)).await;
    upload_all(dev, &session, &[&new], 64 * KIB).await;
    let body = serde_json::to_vec(&settings).unwrap();
    assert_eq!(
        http(server.ui, "POST", "/api/settings/storage", &headers, &body)
            .await
            .0,
        200
    );
    assert_eq!(finish(dev, &session, &[&new]).await.0, 201);
    clean(root, &server, &[&[&old], &[&new]], 3).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_full_disk_ends_the_session_after_its_last_chunk() {
    let (temp, server, creds) = fixture().await;
    let dev = server.device;
    let (log, video) = (bytes(18, 200 * KIB), bytes(19, 200 * KIB));
    let files: [&[u8]; 2] = [&log, &video];
    let manifest = batch(
        "parallel_enospc_001",
        1,
        &[("rlog.zst", &log), ("qcamera.ts", &video)],
    );
    let session = begin_parallel(dev, &creds, &manifest).await;
    let path = folder(temp.path(), &session);
    std::os::unix::fs::symlink("/dev/full", path.join("1")).unwrap();
    let held = hold(dev, &session, 0, 0, &log, 100 * KIB).await;
    stored(&path.join("0"), 0, &log[..KIB]).await;
    assert_eq!(
        error(&put(dev, &session, 1, 0, &video).await),
        (507, "insufficient_disk_space")
    );
    assert!(path.exists(), "another PUT still uses the session");
    assert_eq!(
        error(&put(dev, &session, 0, 100 * KIB, &log[100 * KIB..]).await),
        (404, "session_not_found")
    );
    // A begin that waits for the held PUT must not renew the token of a session about to go.
    let begin = tokio::spawn({
        let (creds, manifest) = (creds.clone(), manifest.clone());
        async move { begin_parallel(dev, &creds, &manifest).await }
    });
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(!begin.is_finished());
    assert_eq!(held.complete().await.0, 200);
    let retry = begin.await.unwrap();
    assert_ne!(retry["id"], session["id"]);
    assert_eq!(retry["files"][0]["ranges"], json!([]));
    poll("the failed session to go", || async { !path.exists() }).await;
    assert_eq!(
        error(&status(dev, &session).await),
        (404, "session_not_found")
    );
    slots_free(&server).await;
    for (index, data) in files.iter().enumerate() {
        assert_eq!(put(dev, &retry, index, 0, data).await.0, 200);
    }
    assert_eq!(finish(dev, &retry, &files).await.0, 201);
    clean(temp.path(), &server, &[&files], 0).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_waiting_status_sees_the_replaced_token() {
    let (_temp, server, creds) = fixture().await;
    let dev = server.device;
    let data = bytes(20, 200 * KIB);
    let manifest = one("rotated_batch_00001", 1, &data);
    let session = begin_parallel(dev, &creds, &manifest).await;
    let held = hold(dev, &session, 0, 0, &data, 100 * KIB).await;
    stored(
        &folder(&server.app.store.root, &session).join("0"),
        0,
        &data[..KIB],
    )
    .await;
    let begin = tokio::spawn({
        let (creds, manifest) = (creds.clone(), manifest.clone());
        async move { begin_parallel(dev, &creds, &manifest).await }
    });
    tokio::time::sleep(Duration::from_millis(300)).await;
    let waiting = tokio::spawn({
        let session = session.clone();
        async move { status(dev, &session).await }
    });
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(held.complete().await.0, 200);
    let renewed = begin.await.unwrap();
    assert_eq!(renewed["id"], session["id"]);
    assert_eq!(renewed["files"][0]["received"], 200 * KIB);
    assert_eq!(
        error(&waiting.await.unwrap()),
        (401, "invalid_upload_token")
    );
    // A chunk that ends under a replaced token is not recorded either, but its begin waits for it, so the
    // old token can only fail before writing.
    assert_eq!(
        error(&put(dev, &session, 0, 0, &data).await),
        (401, "invalid_upload_token")
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn begin_cancel_and_finish_of_one_batch_can_cross() {
    let (temp, server, creds) = fixture().await;
    let dev = server.device;
    let data = bytes(21, 70 * KIB);
    let manifest = one("crossing_batch_0001", 1, &data);
    // Begins of one batch at once share a session.
    let begins = (0..6)
        .map(|_| {
            let (creds, manifest) = (creds.clone(), manifest.clone());
            tokio::spawn(async move { begin_parallel(dev, &creds, &manifest).await })
        })
        .collect::<Vec<_>>();
    let mut ids = BTreeSet::new();
    for begin in begins {
        ids.insert(begin.await.unwrap()["id"].as_str().unwrap().to_owned());
    }
    assert_eq!(ids.len(), 1);
    let workers = (0..4)
        .map(|worker| {
            let (creds, manifest, data) = (creds.clone(), manifest.clone(), data.clone());
            tokio::spawn(async move {
                for round in 0..40 {
                    let (code, session) = negotiate(dev, &creds, &manifest, Some("1"), None).await;
                    assert!(matches!(code, 200 | 201), "begin {code} {session}");
                    let replies = [
                        put(dev, &session, 0, 0, &data).await,
                        if (worker + round) % 2 == 0 {
                            let path =
                                format!("/api/device/uploads/{}", session["id"].as_str().unwrap());
                            http(dev, "DELETE", &path, &bearer(&session), b"").await
                        } else {
                            // The wrong digest: a failed finish drops the session.
                            finish(dev, &session, &[b"other"]).await
                        },
                        status(dev, &session).await,
                    ];
                    for reply in &replies {
                        assert!(
                            matches!(
                                error(reply),
                                (200, _)
                                    | (401, "invalid_upload_token")
                                    | (404, "session_not_found")
                                    | (409, "upload_busy" | "incomplete_upload")
                                    | (422, "checksum_mismatch")
                            ),
                            "{reply:?}"
                        );
                    }
                }
            })
        })
        .collect::<Vec<_>>();
    for worker in workers {
        worker.await.unwrap();
    }
    slots_free(&server).await;
    let session = begin_parallel(dev, &creds, &manifest).await;
    assert_eq!(put(dev, &session, 0, 0, &data).await.0, 200);
    assert_eq!(finish(dev, &session, &[&data]).await.0, 201);
    clean(temp.path(), &server, &[&[&data]], 0).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_lost_data_file_does_not_come_back_as_received() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("data");
    std::fs::create_dir(&root).unwrap();
    std::fs::write(
        root.join(".processing-settings.json"),
        br#"{"auto_convert":false}"#,
    )
    .unwrap();
    let server = start(&root, None).await;
    let creds = pair(server.ui, server.device).await;
    let data = bytes(22, 2 * MIB);
    let session =
        begin_parallel(server.device, &creds, &one("lost_data_batch_001", 1, &data)).await;
    let first = &data[..64 * KIB];
    assert_eq!(put(server.device, &session, 0, 0, first).await.0, 200);
    drop(server);
    let path = folder(&root, &session);
    std::fs::remove_file(path.join("0")).unwrap();

    let server = start(&root, None).await;
    assert_eq!(ranges(server.device, &session, 0).await, json!([]));
    let part = &data[MIB..MIB + 64 * KIB];
    let held = hold(server.device, &session, 0, MIB, part, 8 * KIB).await;
    stored(&path.join("0"), MIB, &part[..8 * KIB]).await;
    drop(server);
    drop(held);

    let server = start(&root, None).await;
    let dev = server.device;
    assert_eq!(ranges(dev, &session, 0).await, json!([]));
    assert_eq!(put(dev, &session, 0, 0, first).await.0, 200);
    assert_eq!(
        put(dev, &session, 0, 64 * KIB, &data[64 * KIB..]).await.0,
        200
    );
    assert_eq!(finish(dev, &session, &[&data]).await.0, 201);
    invariants(
        &root,
        server.ui,
        Expect {
            registered: &[&[&data]],
            sessions: 0,
        },
    )
    .await;
}

/// Two files with a gap at the start of the second and in the middle of the first.
fn gapped() -> (Vec<u8>, Vec<u8>) {
    (bytes(23, 300 * KIB), bytes(24, 200 * KIB))
}
async fn send_gapped(dev: SocketAddr, session: &Value, files: &[&[u8]; 2]) {
    for (index, from, to) in [(0, 0, 100), (0, 200, 300), (1, 100, 200)] {
        let part = &files[index][from * KIB..to * KIB];
        assert_eq!(put(dev, session, index, from * KIB, part).await.0, 200);
    }
}
async fn refused_token(dev: SocketAddr, session: &Value, data: &[u8]) {
    let refused = (401, "invalid_upload_token");
    assert_eq!(error(&status(dev, session).await), refused);
    for (from, to) in [(0, 100), (100, 200), (200, 300)] {
        let part = &data[from * KIB..to * KIB];
        assert_eq!(
            error(&put(dev, session, 0, from * KIB, part).await),
            refused
        );
    }
    assert_eq!(error(&finish(dev, session, &[data]).await), refused);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_switch_that_fails_ends_the_old_token() {
    // The new state cannot be saved at all, or the second file cannot be cut.
    for blocked in ["device.json", "1"] {
        for again in [None, Some("1")] {
            let (temp, server, creds) = fixture().await;
            let dev = server.device;
            let (log, video) = gapped();
            let files: [&[u8]; 2] = [&log, &video];
            let manifest = batch(
                "failed_switch_batch",
                1,
                &[("rlog.zst", &log), ("qcamera.ts", &video)],
            );
            let session = begin_parallel(dev, &creds, &manifest).await;
            send_gapped(dev, &session, &files).await;
            let path = folder(temp.path(), &session);
            let (name, kept) = (path.join(blocked), temp.path().join("kept"));
            std::fs::rename(&name, &kept).unwrap();
            std::fs::create_dir(&name).unwrap();
            let max = Some("8388608");
            assert_eq!(negotiate(dev, &creds, &manifest, None, max).await.0, 500);
            std::fs::remove_dir(&name).unwrap();
            std::fs::rename(&kept, &name).unwrap();
            refused_token(dev, &session, &log).await;

            let (code, renewed) = negotiate(dev, &creds, &manifest, again, max).await;
            if blocked == "device.json" {
                // Nothing was cut, so the session goes on under the rules asked for now.
                assert_eq!((code, &renewed["id"]), (200, &session["id"]));
                assert_eq!(renewed["files"][0]["received"], 100 * KIB);
                if again.is_some() {
                    assert_eq!(
                        renewed["files"][0]["ranges"],
                        json!([[0, 100 * KIB], [200 * KIB, 300 * KIB]])
                    );
                }
            } else {
                assert_eq!(code, 201, "a half-switched session is replaced");
                assert_ne!(renewed["id"], session["id"]);
            }
            upload_all(dev, &renewed, &files, 100 * KIB).await;
            assert_eq!(finish(dev, &renewed, &files).await.0, 201);
            clean(temp.path(), &server, &[&files], 0).await;
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_switch_cut_by_a_kill_ends_the_old_token() {
    for again in [None, Some("1")] {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("data");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(
            root.join(".processing-settings.json"),
            br#"{"auto_convert":false}"#,
        )
        .unwrap();
        let marker = temp.path().join("marker");
        let server = start(&root, Some(("sequential_switch", &marker))).await;
        let creds = pair(server.ui, server.device).await;
        let (log, video) = gapped();
        let files: [&[u8]; 2] = [&log, &video];
        let manifest = batch(
            "killed_switch_batch",
            1,
            &[("rlog.zst", &log), ("qcamera.ts", &video)],
        );
        let session = begin_parallel(server.device, &creds, &manifest).await;
        send_gapped(server.device, &session, &files).await;
        let switching = tokio::spawn({
            let (dev, creds, manifest) = (server.device, creds.clone(), manifest.clone());
            async move { negotiate(dev, &creds, &manifest, None, None).await }
        });
        poll("the switch", || async { marker.exists() }).await;
        drop(server);
        assert_eq!(switching.await.unwrap().0, 0);

        let server = start(&root, None).await;
        let dev = server.device;
        refused_token(dev, &session, &log).await;
        let (code, renewed) = negotiate(dev, &creds, &manifest, again, Some("8388608")).await;
        assert_eq!((code, &renewed["id"]), (200, &session["id"]));
        // The first file was cut already, the second was not.
        if again.is_some() {
            assert_eq!(renewed["files"][0]["ranges"], json!([[0, 100 * KIB]]));
            assert_eq!(
                renewed["files"][1]["ranges"],
                json!([[100 * KIB, 200 * KIB]])
            );
        }
        assert_eq!(renewed["files"][0]["received"], 100 * KIB);
        assert_eq!(renewed["files"][1]["received"], 0);
        upload_all(dev, &renewed, &files, 100 * KIB).await;
        assert_eq!(finish(dev, &renewed, &files).await.0, 201);
        invariants(
            &root,
            server.ui,
            Expect {
                registered: &[&files],
                sessions: 0,
            },
        )
        .await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn an_unanswered_journal_lookup_is_not_a_missing_journal() {
    for parallel in [None, Some("1")] {
        let (temp, server, creds) = fixture().await;
        let dev = server.device;
        let data = bytes(25, 200 * KIB);
        let manifest = one("unknown_journal_001", 1, &data);
        let (_, session) = negotiate(dev, &creds, &manifest, parallel, None).await;
        assert_eq!(put(dev, &session, 0, 0, &data[..100 * KIB]).await.0, 200);
        let journal = folder(temp.path(), &session).join("commit.json");
        // A link to itself: every lookup fails with ELOOP.
        std::os::unix::fs::symlink("commit.json", &journal).unwrap();
        let refused = (500, "storage_error");
        assert_eq!(
            error(&put(dev, &session, 0, 100 * KIB, &data[100 * KIB..]).await),
            refused
        );
        assert_eq!(error(&status(dev, &session).await), refused);
        assert_eq!(error(&finish(dev, &session, &[&data]).await), refused);
        assert_eq!(
            error(&negotiate(dev, &creds, &manifest, parallel, None).await),
            refused
        );
        std::fs::remove_file(&journal).unwrap();
        assert_eq!(
            put(dev, &session, 0, 100 * KIB, &data[100 * KIB..]).await.0,
            200
        );
        assert_eq!(finish(dev, &session, &[&data]).await.0, 201);
        clean(temp.path(), &server, &[&[&data]], 0).await;
    }
}

/// A parallel session of 64 files of 8 MiB, each with the record of 100 separate chunks and one being replaced.
async fn fragmented(root: &Path, dev: SocketAddr, creds: &Value) -> u64 {
    let size = 8 * MIB;
    let segments = (0..16)
        .map(|n| {
            let files = ["rlog.zst", "qcamera.ts", "fcamera.hevc", "ecamera.hevc"]
                .map(|kind| json!({"kind":kind,"size":size,"sha256":null}));
            json!({"route":"2026-11-15--12-00-00","segment":n,"files":files})
        })
        .collect::<Vec<_>>();
    let manifest = json!({"batch_id":"fragmented_batch_01","segments":segments});
    let session = begin_parallel(dev, creds, &manifest).await;
    let path = folder(root, &session);
    let rows = (0..100)
        .map(|n| [n * 65 * KIB, n * 65 * KIB + 64 * KIB])
        .collect::<Vec<_>>();
    let record = serde_json::to_vec(&rows).unwrap();
    assert!(record.len() > KIB);
    for index in 0..64 {
        std::fs::write(path.join(format!("{index}.ranges")), &record).unwrap();
        let temporary = format!("{index}.{}.tmp", roadviewer_hars::store::id());
        std::fs::write(path.join(temporary), &record).unwrap();
    }
    64 * size as u64
}

#[tokio::test(flavor = "multi_thread")]
async fn records_never_use_up_the_reservation_of_data() {
    let (temp, server, creds) = fixture().await;
    let declared = fragmented(temp.path(), server.device, &creds).await;
    for exclude in [None, Some("another")] {
        assert_eq!(
            storage::reserved_except(temp.path(), exclude)
                .await
                .unwrap(),
            declared
        );
    }
    let session = begin_parallel(
        server.device,
        &creds,
        &one("small_records_batch", 40, &bytes(26, 100 * KIB)),
    )
    .await;
    let part = bytes(26, 64 * KIB);
    assert_eq!(put(server.device, &session, 0, 0, &part).await.0, 200);
    let small = storage::reserved(temp.path()).await.unwrap() - declared;
    assert!((36 * KIB as u64..=(36 + 64) * KIB as u64).contains(&small));
}

#[tokio::test(flavor = "multi_thread")]
async fn drive_move_admission_counts_the_whole_reservation_of_a_fragmented_upload() {
    use common::archive_env::{Env, OLD, data as archived};
    for over in [false, true] {
        let e = Env::new().await;
        e.use_drive(
            json!({"archive_mode": "move", "archive_allow_local_delete": true, "archive_min_age_hours": 0}),
        )
        .await;
        let old = e.record('a', &[("rlog.zst", archived(1000, 1))], OLD).await;
        let server = serve(e.app.clone()).await;
        let creds = pair(server.ui, server.device).await;
        let declared = fragmented(&e.root, server.device, &creds).await;
        let next = bytes(27, 10 * KIB);
        // Less than the records exceed their own budget by.
        let slack = 20 * KIB as u64;
        let total = e.app.store.used().await.unwrap() + declared + (10 + 64) * KIB as u64;
        let limit = if over { total - slack } else { total + slack };
        let (code, body) = e
            .req(
                "POST",
                "/api/settings/storage",
                json!({"max_bytes": limit, "policy": "reject_new"}),
            )
            .await;
        assert_eq!(code, 200, "{body}");
        begin(
            server.device,
            &creds,
            &one("drive_admission_001", 50, &next),
        )
        .await;
        poll("the capacity run", || async { !e.a().running() }).await;
        let expected = if over { "gdrive" } else { "local" };
        assert_eq!(e.loc(&old, "rlog.zst").await, expected);
    }
}
