use axum::{
    Json, Router,
    body::{Body, to_bytes},
    extract::State,
    http::{HeaderMap, Request, StatusCode},
    routing::post,
};
use hmac::{Hmac, Mac};
use roadviewer_hars::{
    auth::random_token,
    ha_events::HaEventClient,
    http::{App, device, ingress},
    store::{now, sha},
    updates::{MAX_UPDATE_EVENT_BODY, Updates, parse_update_event},
};
use serde_json::{Value, json};
use sha2::Sha256;
use std::{
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::sync::Mutex;
use tower::ServiceExt;

const SHA_FROM: &str = "1111111111111111111111111111111111111111";
const SHA_TO: &str = "2222222222222222222222222222222222222222";

fn web() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("web")
}

async fn open_app(root: &std::path::Path) -> App {
    App::open(root.to_path_buf(), web(), false, 512)
        .await
        .unwrap()
}

async fn send(
    router: Router,
    method: &str,
    path: &str,
    body: Vec<u8>,
    headers: &[(&str, String)],
) -> (StatusCode, HeaderMap, Value) {
    let mut builder = Request::builder()
        .method(method)
        .uri(path)
        .header("content-type", "application/json");
    for (k, v) in headers {
        builder = builder.header(*k, v.as_str());
    }
    let response = tokio::time::timeout(
        Duration::from_secs(5),
        router.oneshot(builder.body(Body::from(body)).unwrap()),
    )
    .await
    .expect("HTTP handler deadlock")
    .unwrap();
    let status = response.status();
    let resp_headers = response.headers().clone();
    let bytes = to_bytes(response.into_body(), 8 * 1024 * 1024)
        .await
        .unwrap();
    (
        status,
        resp_headers,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

async fn pair_device(app: &App, name: &str) -> Value {
    let (status, _, p) = send(
        ingress(app.clone()),
        "POST",
        "/api/settings/devices/pairing",
        vec![],
        &[("x-roadviewer-request", "1".into())],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _, creds) = send(
        device(app.clone()),
        "POST",
        "/api/device/pair",
        serde_json::to_vec(&json!({"code": p["code"], "metadata": {"name": name}})).unwrap(),
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{creds}");
    creds
}

fn sign(creds: &Value, method: &str, path: &str, body: &[u8]) -> Vec<(&'static str, String)> {
    let id = creds["device_id"].as_str().unwrap();
    let secret = creds["device_secret"].as_str().unwrap();
    let stamp = now() as u64;
    let nonce = random_token();
    let canonical = format!(
        "RV1\n{id}\n{stamp}\n{nonce}\n{method}\n{path}\n{}",
        sha(body)
    );
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
    mac.update(canonical.as_bytes());
    let sig = hex::encode(mac.finalize().into_bytes());
    vec![
        ("x-rv-device", id.to_owned()),
        ("x-rv-timestamp", stamp.to_string()),
        ("x-rv-nonce", nonce),
        ("x-rv-signature", sig),
    ]
}

fn sample_event(update_id: &str, generation: u64, seq: u64, phase: &str, status: &str) -> Value {
    json!({
        "schema_version": 1,
        "update_id": update_id,
        "update_generation": generation,
        "seq": seq,
        "event_id": format!("{update_id}:{seq}"),
        "phase": phase,
        "status": status,
        "component": null,
        "progress_pct": null,
        "downloaded_bytes": null,
        "total_bytes": null,
        "from_sha": SHA_FROM,
        "to_sha": SHA_TO,
        "running_sha": null,
        "source": "web",
        "trigger": "carrot_web",
        "message": format!("{phase}/{status}"),
        "error": null,
        "timestamp": "2026-12-02T10:35:00Z",
        "pending_after": 0,
    })
}

#[derive(Clone, Default)]
struct MockHaState {
    events: Arc<Mutex<Vec<Value>>>,
    auth_headers: Arc<Mutex<Vec<String>>>,
    fail: Arc<AtomicBool>,
    delay_ms: Arc<AtomicU64>,
}

async fn start_mock_ha() -> (String, MockHaState, tokio::task::JoinHandle<()>) {
    let state = MockHaState::default();
    let app =
        Router::new()
            .route(
                "/core/api/events/roadviewer_openpilot_update",
                post(
                    |State(st): State<MockHaState>,
                     headers: HeaderMap,
                     Json(payload): Json<Value>| async move {
                        let delay = st.delay_ms.load(Ordering::Relaxed);
                        if delay > 0 {
                            tokio::time::sleep(Duration::from_millis(delay)).await;
                        }
                        if let Some(auth) =
                            headers.get("authorization").and_then(|v| v.to_str().ok())
                        {
                            st.auth_headers.lock().await.push(auth.to_owned());
                        }
                        if st.fail.load(Ordering::Relaxed) {
                            return (StatusCode::SERVICE_UNAVAILABLE, Json(json!({"ok": false})));
                        }
                        st.events.lock().await.push(payload);
                        (StatusCode::OK, Json(json!({"message": "Event fired."})))
                    },
                ),
            )
            .with_state(state.clone());

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{addr}"), state, handle)
}

#[tokio::test]
async fn update_events_auth_validation_body_limit_and_rate_limit() {
    let temp = tempfile::tempdir().unwrap();
    let app = open_app(temp.path()).await;
    let creds = pair_device(&app, "EV6").await;
    let dev_id = creds["device_id"].as_str().unwrap().to_owned();
    let path = "/api/device/update-events";

    // 1. Valid RV1 signed event succeeds (with uppercase SHA normalized to lowercase).
    let mut ev = sample_event("upd-001", 1, 1, "download", "running");
    ev["component"] = json!("delta");
    ev["progress_pct"] = json!(42);
    ev["downloaded_bytes"] = json!(8_400_000);
    ev["total_bytes"] = json!(20_000_000);
    ev["from_sha"] = json!(SHA_FROM.to_ascii_uppercase());
    ev["to_sha"] = json!(SHA_TO.to_ascii_uppercase());
    let body = serde_json::to_vec(&ev).unwrap();
    let hdrs = sign(&creds, "POST", path, &body);
    let (status, resp_hdrs, res) = send(device(app.clone()), "POST", path, body, &hdrs).await;
    assert_eq!(status, StatusCode::OK, "{res}");
    assert_eq!(resp_hdrs["cache-control"], "no-store");
    assert_eq!(res["ok"], true);
    assert_eq!(res["accepted"], true);
    assert_eq!(res["state"], "downloading");

    // Verify enriched /api/settings/devices, /api/progress, /api/diagnostics/updates.
    let (status, _, devs) = send(
        ingress(app.clone()),
        "GET",
        "/api/settings/devices",
        vec![],
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let us = &devs["devices"][0]["update_status"];
    assert_eq!(us["update_id"], "upd-001");
    assert_eq!(us["state"], "downloading");
    assert_eq!(us["progress_pct"], 42);
    assert_eq!(us["from_sha"], SHA_FROM);
    assert_eq!(us["to_sha"], SHA_TO);
    assert_eq!(us["active"], true);

    let (status, _, prog) = send(ingress(app.clone()), "GET", "/api/progress", vec![], &[]).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(prog["device_updates"][&dev_id]["state"], "downloading");
    assert_eq!(prog["device_updates"][&dev_id]["progress_pct"], 42);

    let (status, _, diag) = send(
        ingress(app.clone()),
        "GET",
        &format!("/api/diagnostics/updates?device_id={dev_id}&limit=5"),
        vec![],
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(diag["devices"].as_array().unwrap().len(), 1);
    assert_eq!(diag["devices"][0]["current"]["update_id"], "upd-001");

    // 2. Oversized body (> 8 KiB) -> 413.
    let huge = vec![b'x'; MAX_UPDATE_EVENT_BODY + 1];
    let (status, _, res) = send(device(app.clone()), "POST", path, huge, &[]).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(res["error"], "request_too_large");

    // 3. Schema validation rejects bad payloads with 400.
    let mut bad_cases: Vec<(&str, Value)> = Vec::new();
    let mut v = sample_event("upd-bad", 1, 1, "prepare", "running");
    v["schema_version"] = json!(2);
    bad_cases.push(("unknown schema_version", v));

    let mut v = sample_event("upd-bad", 1, 1, "prepare", "running");
    v["update_id"] = json!("bad/id");
    v["event_id"] = json!("bad/id:1");
    bad_cases.push(("invalid update_id chars", v));

    let v = sample_event("upd-bad", 0, 1, "prepare", "running");
    bad_cases.push(("zero generation", v));

    let v = sample_event("upd-bad", 1, 0, "prepare", "running");
    bad_cases.push(("zero seq", v));

    let mut v = sample_event("upd-bad", 1, 1, "prepare", "running");
    v["event_id"] = json!("upd-bad:2");
    bad_cases.push(("mismatched event_id", v));

    let v = sample_event("upd-bad", 1, 1, "download", "succeeded");
    bad_cases.push(("disallowed phase/status combo", v));

    let mut v = sample_event("upd-bad", 1, 1, "download", "running");
    v["progress_pct"] = json!(42.5);
    bad_cases.push(("float progress_pct", v));

    let mut v = sample_event("upd-bad", 1, 1, "download", "running");
    v["progress_pct"] = json!(101);
    bad_cases.push(("progress_pct > 100", v));

    let mut v = sample_event("upd-bad", 1, 1, "download", "running");
    v["component"] = json!("unknown_comp");
    bad_cases.push(("invalid component", v));

    let mut v = sample_event("upd-bad", 1, 1, "download", "running");
    v["from_sha"] = json!("shortsha");
    bad_cases.push(("invalid sha length", v));

    let mut v = sample_event("upd-bad", 1, 1, "download", "running");
    v["source"] = json!("telegram");
    bad_cases.push(("invalid source", v));

    let mut v = sample_event("upd-bad", 1, 1, "download", "running");
    v["timestamp"] = json!("not-rfc3339");
    bad_cases.push(("invalid timestamp", v));

    let mut v = sample_event("upd-bad", 1, 1, "download", "running");
    v["message"] = json!("m".repeat(1025));
    bad_cases.push(("message > 1024 bytes", v));

    for (label, payload) in bad_cases {
        let b = serde_json::to_vec(&payload).unwrap();
        let h = sign(&creds, "POST", path, &b);
        let (status, _, res) = send(device(app.clone()), "POST", path, b, &h).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "case={label}, res={res}");
    }

    // 4. Rate limit: 120 requests/60s allowed (we already sent 1 valid + 13 invalid = 14).
    let mut seq = 2u64;
    for _ in 0..(120 - 14) {
        let ev = sample_event("upd-001", 1, seq, "download", "running");
        seq += 1;
        let b = serde_json::to_vec(&ev).unwrap();
        let h = sign(&creds, "POST", path, &b);
        let (status, _, _) = send(device(app.clone()), "POST", path, b, &h).await;
        assert_eq!(status, StatusCode::OK);
    }
    let ev_over = sample_event("upd-001", 1, seq, "download", "running");
    let b = serde_json::to_vec(&ev_over).unwrap();
    let h = sign(&creds, "POST", path, &b);
    let (status, resp_hdrs, res) = send(device(app.clone()), "POST", path, b, &h).await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{res}");
    assert_eq!(res["error"], "rate_limited");
    let retry_after: u64 = resp_hdrs["retry-after"].to_str().unwrap().parse().unwrap();
    assert!((1..=60).contains(&retry_after));

    // 5. Removing device clears update state too.
    let (status, _, _) = send(
        ingress(app.clone()),
        "POST",
        &format!("/api/settings/devices/{dev_id}/revoke"),
        vec![],
        &[("x-roadviewer-request", "1".into())],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _, _) = send(
        ingress(app.clone()),
        "DELETE",
        &format!("/api/settings/devices/{dev_id}"),
        vec![],
        &[("x-roadviewer-request", "1".into())],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _, prog) = send(ingress(app.clone()), "GET", "/api/progress", vec![], &[]).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(prog, json!({"progress": {}}));
}

#[tokio::test]
async fn ordering_duplicates_generations_reset_exception_and_terminal_transitions() {
    let temp = tempfile::tempdir().unwrap();
    let updates = Updates::open(temp.path()).await.unwrap();
    let dev = "abcdef0123456789";

    let parse = |v: Value| parse_update_event(&serde_json::to_vec(&v).unwrap()).unwrap();

    // Start gen 2, seq 3.
    let r = updates
        .ingest_event_at(
            dev,
            Some("EV6"),
            parse(sample_event("u-gen2", 2, 3, "download", "running")),
            1000.0,
        )
        .await
        .unwrap();
    assert_eq!(r["accepted"], true);
    assert_eq!(r["state"], "downloading");

    // Duplicate seq 3 -> accepted: false, no duplicate entry in history events.
    let r = updates
        .ingest_event_at(
            dev,
            Some("EV6"),
            parse(sample_event("u-gen2", 2, 3, "download", "running")),
            1001.0,
        )
        .await
        .unwrap();
    assert_eq!(r["accepted"], false);
    assert_eq!(r["reason"], "stale_or_duplicate_seq");
    assert_eq!(r["last_seq"], 3);

    // Out-of-order unseen seq 2 -> accepted: false, recorded once in events, current unchanged.
    let r = updates
        .ingest_event_at(
            dev,
            Some("EV6"),
            parse(sample_event("u-gen2", 2, 2, "prepare", "running")),
            1002.0,
        )
        .await
        .unwrap();
    assert_eq!(r["accepted"], false);
    assert_eq!(r["reason"], "stale_or_duplicate_seq");
    let snap = updates.diagnostics_snapshot(Some(dev), 20).await;
    assert_eq!(snap["devices"][0]["current"]["state"], "downloading");
    assert_eq!(
        snap["devices"][0]["current"]["events"]
            .as_array()
            .unwrap()
            .len(),
        2
    );

    // Lower generation while current is active & recent -> rejected, kept in history only.
    let r = updates
        .ingest_event_at(
            dev,
            Some("EV6"),
            parse(sample_event("u-gen1", 1, 1, "prepare", "running")),
            1010.0,
        )
        .await
        .unwrap();
    assert_eq!(r["accepted"], false);
    assert_eq!(r["reason"], "stale_generation");

    // Same generation, different update_id while active & recent -> rejected.
    let r = updates
        .ingest_event_at(
            dev,
            Some("EV6"),
            parse(sample_event("u-gen2-b", 2, 1, "prepare", "running")),
            1020.0,
        )
        .await
        .unwrap();
    assert_eq!(r["accepted"], false);
    assert_eq!(r["reason"], "active_session_conflict");

    // Higher generation -> archives current into history and starts new session.
    let r = updates
        .ingest_event_at(
            dev,
            Some("EV6"),
            parse(sample_event("u-gen3", 3, 1, "prepare", "running")),
            1030.0,
        )
        .await
        .unwrap();
    assert_eq!(r["accepted"], true);
    assert_eq!(r["update_id"], "u-gen3");

    // Transition u-gen3 to failed, then verify failed -> completed is rejected,
    // while failed -> rolled_back IS allowed.
    let r = updates
        .ingest_event_at(
            dev,
            Some("EV6"),
            parse(sample_event("u-gen3", 3, 2, "exchange", "failed")),
            1040.0,
        )
        .await
        .unwrap();
    assert_eq!(r["accepted"], true);
    assert_eq!(r["state"], "failed");

    let r = updates
        .ingest_event_at(
            dev,
            Some("EV6"),
            parse(sample_event("u-gen3", 3, 3, "stabilize", "succeeded")),
            1045.0,
        )
        .await
        .unwrap();
    assert_eq!(r["accepted"], false);
    assert_eq!(r["reason"], "terminal_state");

    let r = updates
        .ingest_event_at(
            dev,
            Some("EV6"),
            parse(sample_event("u-gen3", 3, 4, "rollback", "succeeded")),
            1050.0,
        )
        .await
        .unwrap();
    assert_eq!(r["accepted"], true);
    assert_eq!(r["state"], "rolled_back");

    // Storage-reset exception: unseen update_id with lower generation (1 < 3) when current is terminal -> accepted!
    let r = updates
        .ingest_event_at(
            dev,
            Some("EV6"),
            parse(sample_event("u-after-reset", 1, 1, "prepare", "running")),
            1060.0,
        )
        .await
        .unwrap();
    assert_eq!(r["accepted"], true);
    assert_eq!(r["update_id"], "u-after-reset");

    // Storage-reset exception via > 10 minutes quiet (601s) when current is non-terminal:
    let r = updates
        .ingest_event_at(
            dev,
            Some("EV6"),
            parse(sample_event("u-gen5", 5, 1, "download", "running")),
            1070.0,
        )
        .await
        .unwrap();
    assert_eq!(r["accepted"], true);
    // 601s quiet -> unseen update_id with lower gen 1 accepted.
    let r = updates
        .ingest_event_at(
            dev,
            Some("EV6"),
            parse(sample_event("u-quiet-reset", 1, 1, "prepare", "running")),
            1070.0 + 601.0,
        )
        .await
        .unwrap();
    assert_eq!(r["accepted"], true);
    assert_eq!(r["update_id"], "u-quiet-reset");

    // Transition to completed, then late event ignored.
    let r = updates
        .ingest_event_at(
            dev,
            Some("EV6"),
            parse(sample_event(
                "u-quiet-reset",
                1,
                2,
                "stabilize",
                "succeeded",
            )),
            1700.0,
        )
        .await
        .unwrap();
    assert_eq!(r["accepted"], true);
    assert_eq!(r["state"], "completed");

    let r = updates
        .ingest_event_at(
            dev,
            Some("EV6"),
            parse(sample_event("u-quiet-reset", 1, 3, "rollback", "succeeded")),
            1710.0,
        )
        .await
        .unwrap();
    assert_eq!(r["accepted"], false);
    assert_eq!(r["reason"], "terminal_state");

    // rollback/failed with null error sets default error_code = "rollback_failed".
    let r = updates
        .ingest_event_at(
            dev,
            Some("EV6"),
            parse(sample_event("u-rbfail", 6, 1, "rollback", "failed")),
            1720.0,
        )
        .await
        .unwrap();
    assert_eq!(r["accepted"], true);
    assert_eq!(r["state"], "failed");
    let snap = updates.diagnostics_snapshot(Some(dev), 20).await;
    assert_eq!(
        snap["devices"][0]["current"]["error_code"],
        "rollback_failed"
    );
}

#[tokio::test]
async fn pending_after_burst_coalescing_and_download_throttling() {
    let (base, mock, server) = start_mock_ha().await;
    let ha = HaEventClient::new(base, Some("test-token".into()));
    let temp = tempfile::tempdir().unwrap();
    let updates = Updates::open(temp.path()).await.unwrap();
    let dev = "12345678abcdef99";
    let parse = |v: Value| parse_update_event(&serde_json::to_vec(&v).unwrap()).unwrap();

    // 1. Burst with pending_after > 0 flushed by pending_after == 0.
    for (seq, phase, status, pending) in [
        (1, "reboot", "requested", 3u32),
        (2, "exchange", "succeeded", 2),
        (3, "stabilize", "running", 1),
        (4, "stabilize", "succeeded", 0),
    ] {
        let mut ev = sample_event("upd-burst-1", 1, seq, phase, status);
        ev["pending_after"] = json!(pending);
        updates
            .ingest_event_at(dev, Some("My EV6"), parse(ev), 2000.0 + seq as f64)
            .await
            .unwrap();
        if pending > 0 {
            let sent = updates.dispatch_due(&ha, 2000.0 + seq as f64).await;
            assert_eq!(sent, 0, "must hold HA delivery while pending_after > 0");
        }
    }
    let sent = updates.dispatch_due(&ha, 2005.0).await;
    assert_eq!(sent, 1);
    {
        let evs = mock.events.lock().await;
        assert_eq!(evs.len(), 1);
        assert_eq!(evs[0]["device_id"], "12345678");
        assert_eq!(evs[0]["device_name"], "My EV6");
        assert_eq!(evs[0]["state"], "completed");
        assert_eq!(evs[0]["catchup"], true);
        assert_eq!(
            evs[0]["skipped_states"],
            json!(["rebooting", "swapping", "stabilizing"])
        );
        assert_eq!(evs[0]["rv_seq"], 1);
        assert_eq!(mock.auth_headers.lock().await[0], "Bearer test-token");
    }

    // 2. Burst with pending_after > 0 flushed by 10-second expiry (never receives pending_after == 0).
    let mut ev1 = sample_event("upd-burst-2", 2, 1, "reboot", "requested");
    ev1["pending_after"] = json!(2);
    updates
        .ingest_event_at(dev, Some("My EV6"), parse(ev1), 3000.0)
        .await
        .unwrap();
    let mut ev2 = sample_event("upd-burst-2", 2, 2, "exchange", "running");
    ev2["pending_after"] = json!(1);
    updates
        .ingest_event_at(dev, Some("My EV6"), parse(ev2), 3002.0)
        .await
        .unwrap();
    assert_eq!(updates.dispatch_due(&ha, 3009.0).await, 0);
    assert_eq!(updates.dispatch_due(&ha, 3010.0).await, 1);
    {
        let evs = mock.events.lock().await;
        assert_eq!(evs.len(), 2);
        assert_eq!(evs[1]["state"], "swapping");
        assert_eq!(evs[1]["catchup"], true);
        assert_eq!(evs[1]["skipped_states"], json!(["rebooting"]));
    }

    // 3. Download progress throttling: 5s & >=5%p, or 10s & any pct change.
    let dl = |seq: u64, pct: u8| {
        let mut ev = sample_event("upd-dl", 3, seq, "download", "running");
        ev["component"] = json!("delta");
        ev["progress_pct"] = json!(pct);
        parse(ev)
    };
    // Initial downloading state change -> sent immediately.
    updates
        .ingest_event_at(dev, Some("My EV6"), dl(1, 10), 4000.0)
        .await
        .unwrap();
    assert_eq!(updates.dispatch_due(&ha, 4000.0).await, 1);

    // +2s, +10%p -> throttled (< 5s).
    updates
        .ingest_event_at(dev, Some("My EV6"), dl(2, 20), 4002.0)
        .await
        .unwrap();
    assert_eq!(updates.dispatch_due(&ha, 4002.0).await, 0);

    // +5s, +3%p (from last sent 10% -> 13%) -> throttled (< 5%p).
    updates
        .ingest_event_at(dev, Some("My EV6"), dl(3, 13), 4005.0)
        .await
        .unwrap();
    assert_eq!(updates.dispatch_due(&ha, 4005.0).await, 0);

    // +5.5s, +5%p (from last sent 10% -> 15%) -> sent!
    updates
        .ingest_event_at(dev, Some("My EV6"), dl(4, 15), 4005.5)
        .await
        .unwrap();
    assert_eq!(updates.dispatch_due(&ha, 4005.5).await, 1);

    // +10s after 4005.5, same pct (15) -> NOT sent.
    updates
        .ingest_event_at(dev, Some("My EV6"), dl(5, 15), 4016.0)
        .await
        .unwrap();
    assert_eq!(updates.dispatch_due(&ha, 4016.0).await, 0);

    // +10.5s after 4005.5, +1%p (15 -> 16) -> sent (>= 10s with change)!
    updates
        .ingest_event_at(dev, Some("My EV6"), dl(6, 16), 4016.5)
        .await
        .unwrap();
    assert_eq!(updates.dispatch_due(&ha, 4016.5).await, 1);

    server.abort();
}

#[tokio::test]
async fn timeout_stalled_recovery_and_heartbeat_rollback_inference() {
    let (base, mock, server) = start_mock_ha().await;
    let ha = HaEventClient::new(base, Some("tok".into()));
    let temp = tempfile::tempdir().unwrap();
    let app = open_app(temp.path()).await;
    let creds = pair_device(&app, "Carrot EV6").await;
    let dev = creds["device_id"].as_str().unwrap().to_owned();
    let parse = |v: Value| parse_update_event(&serde_json::to_vec(&v).unwrap()).unwrap();

    // Record an online heartbeat with SHA_FROM.
    app.diagnostics
        .record_heartbeat(
            &dev,
            roadviewer_hars::diagnostics::HeartbeatInput {
                local_ip: "192.168.1.50".into(),
                port: 7000,
                branch: "main".into(),
                commit: SHA_FROM[..9].to_owned(),
                car_name: "EV6".into(),
                is_onroad: false,
                ts: now(),
            },
        )
        .await
        .unwrap();

    // 1. Downloading stalls at 300s (5m), NOT before.
    app.updates
        .ingest_event_at(
            &dev,
            Some("Carrot EV6"),
            parse(sample_event("u-to", 1, 1, "download", "running")),
            1000.0,
        )
        .await
        .unwrap();
    app.updates.dispatch_due(&ha, 1000.0).await;
    assert_eq!(
        app.updates
            .check_timeouts(&app.diagnostics, 1299.0)
            .await
            .unwrap(),
        0
    );
    assert_eq!(
        app.updates
            .check_timeouts(&app.diagnostics, 1300.0)
            .await
            .unwrap(),
        1
    );
    app.updates.dispatch_due(&ha, 1300.0).await;
    {
        let evs = mock.events.lock().await;
        let last = evs.last().unwrap();
        assert_eq!(last["state"], "stalled");
        assert!(last["device_online"].is_boolean());
        assert_eq!(last["running_sha"], &SHA_FROM[..9]);
    }

    // Late event recovers from stalled -> ready (no timeout even after hours!).
    app.updates
        .ingest_event_at(
            &dev,
            Some("Carrot EV6"),
            parse(sample_event("u-to", 1, 2, "prepared", "succeeded")),
            1350.0,
        )
        .await
        .unwrap();
    app.updates.dispatch_due(&ha, 1350.0).await;
    assert_eq!(
        app.updates
            .check_timeouts(&app.diagnostics, 1350.0 + 36_000.0)
            .await
            .unwrap(),
        0,
        "ready state must never time out"
    );

    // 2. Rebooting: 7m (420s) timeout, and heartbeat MUST NOT infer rollback during rebooting!
    app.updates
        .ingest_event_at(
            &dev,
            Some("Carrot EV6"),
            parse(sample_event("u-to", 1, 3, "reboot", "requested")),
            5000.0,
        )
        .await
        .unwrap();
    app.updates.dispatch_due(&ha, 5000.0).await;
    assert!(
        !app.updates
            .on_heartbeat(&dev, Some("Carrot EV6"), &SHA_FROM[..9], 5050.0)
            .await
            .unwrap(),
        "must never infer rollback during rebooting"
    );
    assert_eq!(
        app.updates
            .check_timeouts(&app.diagnostics, 5419.0)
            .await
            .unwrap(),
        0
    );
    assert_eq!(
        app.updates
            .check_timeouts(&app.diagnostics, 5420.0)
            .await
            .unwrap(),
        1
    );
    // Even if stalled from rebooting, heartbeat must NOT infer rollback (exchange_succeeded is false).
    assert!(
        !app.updates
            .on_heartbeat(&dev, Some("Carrot EV6"), &SHA_FROM[..9], 5430.0)
            .await
            .unwrap()
    );

    // 3. exchange/succeeded -> swapping -> heartbeat with SHA_TO does NOT infer,
    //    heartbeat with SHA_FROM prefix DOES infer rolled_back (inferred: true)!
    app.updates
        .ingest_event_at(
            &dev,
            Some("Carrot EV6"),
            parse(sample_event("u-to", 1, 4, "exchange", "succeeded")),
            6000.0,
        )
        .await
        .unwrap();
    app.updates.dispatch_due(&ha, 6000.0).await;

    assert!(
        !app.updates
            .on_heartbeat(&dev, Some("Carrot EV6"), &SHA_TO[..9], 6010.0)
            .await
            .unwrap()
    );
    assert!(
        app.updates
            .on_heartbeat(
                &dev,
                Some("Carrot EV6"),
                &SHA_FROM[..9].to_uppercase(),
                6020.0
            )
            .await
            .unwrap()
    );
    assert_eq!(app.updates.dispatch_due(&ha, 6020.0).await, 1);
    let count_before_real_rollback = mock.events.lock().await.len();
    {
        let evs = mock.events.lock().await;
        let last = evs.last().unwrap();
        assert_eq!(last["state"], "rolled_back");
        assert_eq!(last["inferred"], true);
        assert_eq!(last["running_sha"], &SHA_FROM[..9]);
    }

    // 4. Real rollback/succeeded arrives later -> accepted: true, inferred cleared to false,
    //    and NO duplicate HA event emitted!
    let mut real_rb = sample_event("u-to", 1, 5, "rollback", "succeeded");
    real_rb["running_sha"] = json!(SHA_FROM);
    let res = app
        .updates
        .ingest_event_at(&dev, Some("Carrot EV6"), parse(real_rb), 6050.0)
        .await
        .unwrap();
    assert_eq!(res["accepted"], true);
    assert_eq!(res["state"], "rolled_back");
    assert_eq!(app.updates.dispatch_due(&ha, 6050.0).await, 0);
    assert_eq!(app.updates.enqueue_redeliveries(6100.0).await, 0);
    assert_eq!(mock.events.lock().await.len(), count_before_real_rollback);
    let snap = app.updates.diagnostics_snapshot(Some(&dev), 20).await;
    assert_eq!(snap["devices"][0]["current"]["inferred"], false);
    assert_eq!(snap["devices"][0]["current"]["running_sha"], SHA_FROM);

    server.abort();
}

#[tokio::test]
async fn non_blocking_ingest_30s_redelivery_and_restart_no_duplicate() {
    let (base, mock, server) = start_mock_ha().await;
    let temp = tempfile::tempdir().unwrap();
    let mut app = open_app(temp.path()).await;
    app.ha_events = Arc::new(HaEventClient::new(base.clone(), Some("tok-live".into())));
    let creds = pair_device(&app, "EV6 Live").await;

    // 1. Slow/stalled HA (3s delay + 503): HTTP ingest must return 200 immediately (non-blocking).
    mock.delay_ms.store(3_000, Ordering::Relaxed);
    mock.fail.store(true, Ordering::Relaxed);

    let bg = app.background();
    let ev = sample_event("u-live", 1, 1, "stabilize", "succeeded");
    let body = serde_json::to_vec(&ev).unwrap();
    let hdrs = sign(&creds, "POST", "/api/device/update-events", &body);
    let start = Instant::now();
    let (status, _, res) = send(
        device(app.clone()),
        "POST",
        "/api/device/update-events",
        body,
        &hdrs,
    )
    .await;
    let elapsed = start.elapsed();
    assert_eq!(status, StatusCode::OK, "{res}");
    assert_eq!(res["accepted"], true);
    assert!(
        elapsed < Duration::from_millis(500),
        "ingest handler blocked on HA: {elapsed:?}"
    );
    bg.abort();

    // 2. Deterministic 30-second redelivery test after HA failure -> recovery.
    mock.delay_ms.store(0, Ordering::Relaxed);
    mock.fail.store(true, Ordering::Relaxed);
    let ha = HaEventClient::new(base, Some("tok-live".into()));
    let updates = Updates::open(temp.path()).await.unwrap();
    let parse = |v: Value| parse_update_event(&serde_json::to_vec(&v).unwrap()).unwrap();
    let dev = creds["device_id"].as_str().unwrap();

    updates
        .ingest_event_at(
            dev,
            Some("EV6 Live"),
            parse(sample_event("u-retry", 2, 1, "stabilize", "succeeded")),
            10_000.0,
        )
        .await
        .unwrap();
    // Initial attempt fails -> 0 delivered.
    assert_eq!(updates.dispatch_due(&ha, 10_000.0).await, 0);
    // 20s later -> not yet due for 30s redelivery.
    assert_eq!(updates.enqueue_redeliveries(10_020.0).await, 0);
    // HA recovers at 10_030.0 -> 30s redelivery succeeds!
    mock.fail.store(false, Ordering::Relaxed);
    assert_eq!(updates.enqueue_redeliveries(10_030.0).await, 1);
    assert_eq!(updates.dispatch_due(&ha, 10_030.0).await, 1);
    {
        let evs = mock.events.lock().await;
        assert_eq!(evs.len(), 1);
        assert_eq!(evs[0]["update_id"], "u-retry");
        assert_eq!(evs[0]["state"], "completed");
    }

    // 3. Reload `.diagnostics/updates.json` (simulated add-on restart):
    //    `last_ha_delivered` matches current -> 0 duplicate notifications!
    drop(updates);
    let reloaded = Updates::open(temp.path()).await.unwrap();
    assert_eq!(reloaded.enqueue_redeliveries(10_100.0).await, 0);
    assert_eq!(reloaded.dispatch_due(&ha, 10_100.0).await, 0);
    assert_eq!(mock.events.lock().await.len(), 1);

    server.abort();
}
