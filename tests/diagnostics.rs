use axum::{
    Router,
    body::{Body, to_bytes},
    http::{HeaderMap, Request, StatusCode},
};
use hmac::{Hmac, Mac};
use roadviewer_hars::{
    auth::random_token,
    diagnostics::{CrashInput, Diagnostics, Limits, SnapshotInput, validate_rfc1918_ipv4},
    http::{App, device, ingress},
    store::{now, sha},
};
use serde_json::{Value, json};
use sha2::Sha256;
use std::{collections::BTreeMap, path::PathBuf, time::Duration};
use tower::ServiceExt;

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
    sign_with(creds, method, path, body, now() as u64, &random_token())
}

fn sign_with(
    creds: &Value,
    method: &str,
    path: &str,
    body: &[u8],
    stamp: u64,
    nonce: &str,
) -> Vec<(&'static str, String)> {
    let id = creds["device_id"].as_str().unwrap();
    let secret = creds["device_secret"].as_str().unwrap();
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
        ("x-rv-nonce", nonce.to_owned()),
        ("x-rv-signature", sig),
    ]
}

#[tokio::test]
async fn hmac_auth_rejects_bad_sig_stale_replay_query_and_revoked() {
    let temp = tempfile::tempdir().unwrap();
    let app = open_app(temp.path()).await;
    let creds = pair_device(&app, "EV6").await;
    let body = serde_json::to_vec(&json!({
        "local_ip": "192.168.1.42",
        "port": 7000,
        "is_onroad": false,
        "ts": now(),
    }))
    .unwrap();
    let path = "/api/device/heartbeat";

    // Wrong signature
    let mut bad_sig = sign(&creds, "POST", path, &body);
    bad_sig[3].1 = "0".repeat(64);
    let (status, _, res) = send(device(app.clone()), "POST", path, body.clone(), &bad_sig).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(res["error"], "invalid_signature");

    // Stale timestamp (> 120s)
    let stale = sign_with(
        &creds,
        "POST",
        path,
        &body,
        (now() as u64).saturating_sub(300),
        &random_token(),
    );
    let (status, _, res) = send(device(app.clone()), "POST", path, body.clone(), &stale).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(res["error"], "stale_timestamp");

    // Query string rejected
    let q_hdrs = sign(&creds, "POST", path, &body);
    let (status, _, res) = send(
        device(app.clone()),
        "POST",
        "/api/device/heartbeat?foo=1",
        body.clone(),
        &q_hdrs,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(res["error"], "unexpected_query");

    // Replay nonce rejected
    let nonce = random_token();
    let hdrs = sign_with(&creds, "POST", path, &body, now() as u64, &nonce);
    let (status, _, _) = send(device(app.clone()), "POST", path, body.clone(), &hdrs).await;
    assert_eq!(status, StatusCode::OK);
    let (status, _, res) = send(device(app.clone()), "POST", path, body.clone(), &hdrs).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(res["error"], "nonce_replayed");

    // Revoked device rejected
    let dev_id = creds["device_id"].as_str().unwrap();
    let (status, _, _) = send(
        ingress(app.clone()),
        "POST",
        &format!("/api/settings/devices/{dev_id}/revoke"),
        vec![],
        &[("x-roadviewer-request", "1".into())],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let hdrs = sign(&creds, "POST", path, &body);
    let (status, _, res) = send(device(app.clone()), "POST", path, body, &hdrs).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(res["error"], "invalid_device");
}

#[tokio::test]
async fn crash_and_event_ingest_dedup_limits_query_and_delete() {
    let temp = tempfile::tempdir().unwrap();
    let app = open_app(temp.path()).await;
    let creds = pair_device(&app, "Carrot EV6").await;

    // 1. Crash ingest
    let crash_body = serde_json::to_vec(&json!({
        "event_id": "crash-001",
        "process_name": "controlsd",
        "pid": 1234,
        "exit_code": -11,
        "signal": "SIGSEGV",
        "tmux": "segfault in controlsd\nline 2",
        "branch": "ccnc/map-arch-v2",
        "commit": "bd0c18655",
        "car_name": "HYUNDAI_EV6",
        "ts": now(),
    }))
    .unwrap();
    let hdrs = sign(&creds, "POST", "/api/device/diagnostics/crash", &crash_body);
    let (status, _, created) = send(
        device(app.clone()),
        "POST",
        "/api/device/diagnostics/crash",
        crash_body.clone(),
        &hdrs,
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    assert_eq!(created["kind"], "process_crash");
    assert_eq!(created["deduplicated"], false);
    let crash_id = created["id"].as_str().unwrap().to_owned();

    // Dedup same event_id
    let hdrs2 = sign(&creds, "POST", "/api/device/diagnostics/crash", &crash_body);
    let (status, _, dup) = send(
        device(app.clone()),
        "POST",
        "/api/device/diagnostics/crash",
        crash_body,
        &hdrs2,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(dup["deduplicated"], true);
    assert_eq!(dup["id"], crash_id);

    // Oversized body (> 512 KiB) -> 413
    let huge = vec![b'a'; 512 * 1024 + 10];
    let (status, _, res) = send(
        device(app.clone()),
        "POST",
        "/api/device/diagnostics/crash",
        huge,
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(res["error"], "request_too_large");

    // 2. CarrotException event ingest
    let ev_body = serde_json::to_vec(&json!({
        "event_id": "ev-001",
        "kind": "can_error",
        "message": "CAN bus timeout",
        "tmux_log": "can_error line 1\ncan_error line 2",
        "branch": "ccnc/map-arch-v2",
        "commit": "bd0c18655",
        "car_name": "HYUNDAI_EV6",
        "ts": now(),
    }))
    .unwrap();
    let hdrs = sign(&creds, "POST", "/api/device/diagnostics/event", &ev_body);
    let (status, _, ev_created) = send(
        device(app.clone()),
        "POST",
        "/api/device/diagnostics/event",
        ev_body,
        &hdrs,
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{ev_created}");
    assert_eq!(ev_created["kind"], "can_error");

    // Invalid kind -> 400
    let bad_ev = serde_json::to_vec(&json!({
        "kind": "unknown_kind",
        "tmux_log": "x",
        "ts": now(),
    }))
    .unwrap();
    let hdrs = sign(&creds, "POST", "/api/device/diagnostics/event", &bad_ev);
    let (status, _, res) = send(
        device(app.clone()),
        "POST",
        "/api/device/diagnostics/event",
        bad_ev,
        &hdrs,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(res["error"], "invalid_field");

    // 3. Ingress list, filter, get detail, delete
    let (status, headers, list) = send(
        ingress(app.clone()),
        "GET",
        "/api/diagnostics/events",
        vec![],
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers["cache-control"], "no-store");
    assert_eq!(list["events"].as_array().unwrap().len(), 2);

    let (status, _, filtered) = send(
        ingress(app.clone()),
        "GET",
        "/api/diagnostics/events?kind=can_error",
        vec![],
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(filtered["events"].as_array().unwrap().len(), 1);

    let (status, _, detail) = send(
        ingress(app.clone()),
        "GET",
        &format!("/api/diagnostics/events/{crash_id}"),
        vec![],
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(detail["process_name"], "controlsd");
    assert_eq!(detail["tmux"], "segfault in controlsd\nline 2");

    // DELETE without CSRF header -> 403
    let (status, _, _) = send(
        ingress(app.clone()),
        "DELETE",
        &format!("/api/diagnostics/events/{crash_id}"),
        vec![],
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // DELETE with CSRF header -> 200
    let (status, _, del) = send(
        ingress(app.clone()),
        "DELETE",
        &format!("/api/diagnostics/events/{crash_id}"),
        vec![],
        &[("x-roadviewer-request", "1".into())],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(del["deleted"], true);

    let (status, _, _) = send(
        ingress(app.clone()),
        "GET",
        &format!("/api/diagnostics/events/{crash_id}"),
        vec![],
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn snapshot_ingest_and_diff_engine() {
    let temp = tempfile::tempdir().unwrap();
    let app = open_app(temp.path()).await;
    let creds = pair_device(&app, "EV6").await;

    let snap1 = serde_json::to_vec(&json!({
        "snapshot_id": "snap-1",
        "trigger": "onroad_60s",
        "toggle_values": {
            "CruiseSpeed": 100,
            "AutoLaneChange": true,
            "RemovedKey": "old"
        },
        "tmux_log": "onroad 60s log",
        "branch": "main",
        "commit": "1111111",
        "car_name": "EV6",
        "ts": now(),
    }))
    .unwrap();
    let hdrs = sign(&creds, "POST", "/api/device/diagnostics/snapshot", &snap1);
    let (status, _, s1) = send(
        device(app.clone()),
        "POST",
        "/api/device/diagnostics/snapshot",
        snap1,
        &hdrs,
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{s1}");
    assert!(s1["changed_keys_count"].is_null());
    let id1 = s1["id"].as_str().unwrap().to_owned();

    let snap2 = serde_json::to_vec(&json!({
        "snapshot_id": "snap-2",
        "trigger": "onroad_60s",
        "toggle_values": {
            "CruiseSpeed": 110,
            "AutoLaneChange": true,
            "AddedKey": 42
        },
        "branch": "main",
        "commit": "2222222",
        "car_name": "EV6",
        "ts": now(),
    }))
    .unwrap();
    let hdrs = sign(&creds, "POST", "/api/device/diagnostics/snapshot", &snap2);
    let (status, _, s2) = send(
        device(app.clone()),
        "POST",
        "/api/device/diagnostics/snapshot",
        snap2,
        &hdrs,
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{s2}");
    assert_eq!(s2["changed_keys_count"], 3);
    let id2 = s2["id"].as_str().unwrap().to_owned();

    let (status, _, diff) = send(
        ingress(app.clone()),
        "GET",
        &format!("/api/diagnostics/snapshots/{id2}/diff"),
        vec![],
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{diff}");
    assert_eq!(diff["base_snapshot_id"], id1);
    assert_eq!(diff["unchanged_count"], 1);
    assert_eq!(diff["added"], json!([{"key": "AddedKey", "value": 42}]));
    assert_eq!(
        diff["removed"],
        json!([{"key": "RemovedKey", "old_value": "old"}])
    );
    assert_eq!(
        diff["changed"],
        json!([{"key": "CruiseSpeed", "old_value": 100, "new_value": 110}])
    );

    let (status, _, list) = send(
        ingress(app.clone()),
        "GET",
        "/api/diagnostics/snapshots",
        vec![],
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(list["snapshots"].as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn heartbeat_rfc1918_validation_redirect_and_rate_limit() {
    for bad_ip in [
        "8.8.8.8",
        "127.0.0.1",
        "169.254.1.1",
        "100.64.0.1",
        "0.0.0.0",
        "::1",
        "evil.com",
        "http://192.168.1.1",
        "192.168.1.1/path",
        "192.168.1.1@evil.com",
    ] {
        assert!(
            validate_rfc1918_ipv4(bad_ip).is_err(),
            "expected rejection for {bad_ip}"
        );
    }
    for ok_ip in ["10.0.0.1", "172.16.0.5", "172.31.255.254", "192.168.1.42"] {
        assert!(
            validate_rfc1918_ipv4(ok_ip).is_ok(),
            "expected acceptance for {ok_ip}"
        );
    }

    let temp = tempfile::tempdir().unwrap();
    let app = open_app(temp.path()).await;
    let creds = pair_device(&app, "EV6").await;
    let dev_id = creds["device_id"].as_str().unwrap();

    // Before heartbeat: redirect returns 404 device_ip_unknown
    let (status, _, res) = send(
        ingress(app.clone()),
        "GET",
        &format!("/api/devices/{dev_id}/carrot-web"),
        vec![],
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(res["error"], "device_ip_unknown");

    // Public IP rejected at ingest
    let bad_hb = serde_json::to_vec(&json!({
        "local_ip": "8.8.8.8",
        "port": 7000,
        "is_onroad": false,
        "ts": now(),
    }))
    .unwrap();
    let hdrs = sign(&creds, "POST", "/api/device/heartbeat", &bad_hb);
    let (status, _, res) = send(
        device(app.clone()),
        "POST",
        "/api/device/heartbeat",
        bad_hb,
        &hdrs,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(res["error"], "invalid_local_ip");

    // Valid LAN heartbeat
    let ok_hb = serde_json::to_vec(&json!({
        "local_ip": "192.168.1.42",
        "port": 7000,
        "branch": "ccnc/map-arch-v2",
        "commit": "bd0c18655",
        "car_name": "EV6",
        "is_onroad": true,
        "ts": now(),
    }))
    .unwrap();
    let hdrs = sign(&creds, "POST", "/api/device/heartbeat", &ok_hb);
    let (status, _, res) = send(
        device(app.clone()),
        "POST",
        "/api/device/heartbeat",
        ok_hb.clone(),
        &hdrs,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{res}");
    assert_eq!(res["ok"], true);
    assert_eq!(res["online_ttl_s"], 90);

    // /api/settings/devices enriched with heartbeat
    let (status, _, devs) = send(
        ingress(app.clone()),
        "GET",
        "/api/settings/devices",
        vec![],
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let d = &devs["devices"][0];
    assert_eq!(d["online"], true);
    assert_eq!(d["carrot_web_available"], true);
    assert_eq!(d["heartbeat"]["local_ip"], "192.168.1.42");
    assert_eq!(d["heartbeat"]["is_onroad"], true);

    // Both redirect routes return 302 to LAN IP
    for url in [
        format!("/api/devices/{dev_id}/carrot-web"),
        "/carrot-web".to_owned(),
    ] {
        let (status, headers, _) = send(ingress(app.clone()), "GET", &url, vec![], &[]).await;
        assert_eq!(status, StatusCode::FOUND);
        assert_eq!(headers["location"], "http://192.168.1.42:7000/");
        assert_eq!(headers["cache-control"], "no-store");
        assert_eq!(headers["referrer-policy"], "no-referrer");
    }

    // Rate limit: 12/min allowed (we already sent 2: bad_hb + ok_hb), send 10 more -> 13th hits 429
    for _ in 0..10 {
        let hdrs = sign(&creds, "POST", "/api/device/heartbeat", &ok_hb);
        let (status, _, _) = send(
            device(app.clone()),
            "POST",
            "/api/device/heartbeat",
            ok_hb.clone(),
            &hdrs,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
    }
    let hdrs = sign(&creds, "POST", "/api/device/heartbeat", &ok_hb);
    let (status, _, res) = send(
        device(app.clone()),
        "POST",
        "/api/device/heartbeat",
        ok_hb,
        &hdrs,
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(res["error"], "rate_limited");

    // Revoke & remove cleans up heartbeat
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
        "GET",
        &format!("/api/devices/{dev_id}/carrot-web"),
        vec![],
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let (status, _, _) = send(
        ingress(app.clone()),
        "DELETE",
        &format!("/api/settings/devices/{dev_id}"),
        vec![],
        &[("x-roadviewer-request", "1".into())],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(app.diagnostics.heartbeat(dev_id).await.is_none());
}

#[tokio::test]
async fn fifo_retention_prunes_oldest_events_and_snapshots() {
    let temp = tempfile::tempdir().unwrap();
    let limits = Limits {
        max_events: 2,
        max_snapshots_per_device: 2,
        max_snapshots_total: 4,
        ..Limits::default()
    };
    let diag = Diagnostics::open_with_limits(temp.path(), limits)
        .await
        .unwrap();

    let mut ids = Vec::new();
    for i in 0..4 {
        let (_, res) = diag
            .record_crash(
                "dev1",
                "EV6",
                CrashInput {
                    event_id: None,
                    process_name: format!("proc{i}"),
                    pid: Some(i),
                    exit_code: 1,
                    signal: None,
                    tmux: format!("log {i}"),
                    branch: String::new(),
                    commit: String::new(),
                    car_name: String::new(),
                    ts: now(),
                },
            )
            .await
            .unwrap();
        ids.push(res["id"].as_str().unwrap().to_owned());
    }
    let kept = diag.list_events(None, None, None, 10).await;
    assert_eq!(kept.len(), 2);
    assert_eq!(kept[0].id, ids[3]);
    assert_eq!(kept[1].id, ids[2]);
    assert!(
        !temp
            .path()
            .join(format!(".diagnostics/events/{}.json.gz", ids[0]))
            .exists()
    );

    let mut snap_ids = Vec::new();
    for i in 0..3 {
        let mut map = BTreeMap::new();
        map.insert("k".to_owned(), json!(i));
        let (_, res) = diag
            .record_snapshot(
                "dev1",
                "EV6",
                SnapshotInput {
                    snapshot_id: None,
                    trigger: "onroad_60s".into(),
                    toggle_values: map,
                    tmux_log: None,
                    branch: String::new(),
                    commit: String::new(),
                    car_name: String::new(),
                    ts: now(),
                },
            )
            .await
            .unwrap();
        snap_ids.push(res["id"].as_str().unwrap().to_owned());
    }
    let kept_snaps = diag.list_snapshots(None, None, 10).await;
    assert_eq!(kept_snaps.len(), 2);
    assert_eq!(kept_snaps[0].id, snap_ids[2]);
    assert_eq!(kept_snaps[1].id, snap_ids[1]);
    assert!(
        !temp
            .path()
            .join(format!(".diagnostics/snapshots/{}.json.gz", snap_ids[0]))
            .exists()
    );
}

#[tokio::test]
async fn portal_carrot_web_redirect_enforces_host_and_option_gate() {
    let temp = tempfile::tempdir().unwrap();
    let mut app = open_app(temp.path()).await;
    let creds = pair_device(&app, "EV6").await;
    let dev_id = creds["device_id"].as_str().unwrap().to_owned();

    let ok_hb = serde_json::to_vec(&json!({
        "local_ip": "192.168.1.133",
        "port": 7000,
        "is_onroad": false,
        "ts": now(),
    }))
    .unwrap();
    let hdrs = sign(&creds, "POST", "/api/device/heartbeat", &ok_hb);
    let (status, _, _) = send(
        device(app.clone()),
        "POST",
        "/api/device/heartbeat",
        ok_hb,
        &hdrs,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Disabled by default -> 404 even with portal Host
    let (status, _, _) = send(
        device(app.clone()),
        "GET",
        "/carrot-web",
        vec![],
        &[("host", "home.prandiel.dev".into())],
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Enable portal redirect host
    app.portal_redirect_host = Some("home.prandiel.dev".into());

    // Wrong host or missing host -> 404
    for bad_headers in [
        vec![],
        vec![("host", "harv.prandiel.dev".into())],
        vec![("host", "harv.prandiel.dev:8099".into())],
        vec![("host", "192.168.1.126:8099".into())],
    ] {
        let (status, _, _) = send(
            device(app.clone()),
            "GET",
            "/carrot-web",
            vec![],
            &bad_headers,
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "headers={bad_headers:?}");
    }

    // Matching host (case-insensitive, with or without port) -> 302 to RFC1918 IP
    for host in ["home.prandiel.dev", "HOME.PRANDIEL.DEV:8099"] {
        let (status, headers, _) = send(
            device(app.clone()),
            "GET",
            "/carrot-web",
            vec![],
            &[("host", host.into())],
        )
        .await;
        assert_eq!(status, StatusCode::FOUND, "host={host}");
        assert_eq!(headers["location"], "http://192.168.1.133:7000/");
        assert_eq!(headers["cache-control"], "no-store");
        assert_eq!(headers["referrer-policy"], "no-referrer");
    }

    // Revoking device makes portal redirect return 404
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
        device(app.clone()),
        "GET",
        "/carrot-web",
        vec![],
        &[("host", "home.prandiel.dev".into())],
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}
