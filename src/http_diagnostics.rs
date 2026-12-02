//! HTTP handlers for openpilot diagnostics ingestion (device router) and
//! management/query/LAN redirect (HA Ingress router).

use crate::{
    diagnostics::{
        CrashInput, EventInput, Heartbeat, HeartbeatInput, MAX_CRASH_BODY, MAX_EVENT_BODY,
        MAX_HEARTBEAT_BODY, MAX_MESSAGE_BYTES, MAX_SNAPSHOT_BODY, MAX_TMUX_CRASH_BYTES,
        MAX_TMUX_LOG_BYTES, SnapshotInput, valid_client_id, valid_event_kind,
        valid_snapshot_trigger, valid_ts, validate_rfc1918_ipv4,
    },
    error::{ApiError, Result, bad, missing},
    http::App,
    store::now,
    updates::{
        MAX_UPDATE_EVENT_BODY, UPDATE_EVENTS_RATE_LIMIT, UPDATE_EVENTS_RATE_WINDOW_S,
        parse_update_event,
    },
};
use axum::{
    Json,
    body::Bytes,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode, Uri, header as h},
    response::{IntoResponse, Response},
};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashSet};

pub async fn ingest_crash(
    State(app): State<App>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Result<(StatusCode, Json<Value>)> {
    if body.len() > MAX_CRASH_BODY {
        return Err(ApiError(StatusCode::PAYLOAD_TOO_LARGE, "request_too_large"));
    }
    let device_id = app
        .auth
        .authenticate(
            &headers,
            "POST",
            "/api/device/diagnostics/crash",
            uri.query().is_some(),
            &body,
        )
        .await?;
    app.diagnostics
        .check_rate_limit(&device_id, "crash", 30, 600.0)
        .await?;
    let obj = parse_object(&body)?;

    let event_id = opt_client_id(&obj, "event_id")?;
    let process_name = req_string(&obj, "process_name", 1, 128)?;
    let pid = match obj.get("pid") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let n = v.as_i64().ok_or_else(|| bad("invalid_field"))?;
            if n < 0 {
                return Err(bad("invalid_field"));
            }
            Some(n)
        }
    };
    let exit_code_i64 = obj
        .get("exit_code")
        .and_then(Value::as_i64)
        .ok_or_else(|| bad("invalid_field"))?;
    let exit_code = i32::try_from(exit_code_i64).map_err(|_| bad("invalid_field"))?;
    let signal = opt_string(&obj, "signal", 32)?;
    let tmux = req_bytes_string(&obj, "tmux", MAX_TMUX_CRASH_BYTES)?;
    let branch = opt_meta(&obj, "branch", 128)?;
    let commit = opt_meta(&obj, "commit", 64)?;
    let car_name = opt_meta(&obj, "car_name", 128)?;
    let ts = req_ts(&obj)?;

    let device_name = device_display_name(&app, &device_id).await;
    let (status, response) = app
        .diagnostics
        .record_crash(
            &device_id,
            &device_name,
            CrashInput {
                event_id,
                process_name,
                pid,
                exit_code,
                signal,
                tmux,
                branch,
                commit,
                car_name,
                ts,
            },
        )
        .await?;
    Ok((status, Json(response)))
}

pub async fn ingest_event(
    State(app): State<App>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Result<(StatusCode, Json<Value>)> {
    if body.len() > MAX_EVENT_BODY {
        return Err(ApiError(StatusCode::PAYLOAD_TOO_LARGE, "request_too_large"));
    }
    let device_id = app
        .auth
        .authenticate(
            &headers,
            "POST",
            "/api/device/diagnostics/event",
            uri.query().is_some(),
            &body,
        )
        .await?;
    app.diagnostics
        .check_rate_limit(&device_id, "event", 60, 600.0)
        .await?;
    let obj = parse_object(&body)?;

    let event_id = opt_client_id(&obj, "event_id")?;
    let kind = req_string(&obj, "kind", 1, 32)?;
    if !valid_event_kind(&kind) {
        return Err(bad("invalid_field"));
    }
    let message = match obj.get("message") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let s = v.as_str().ok_or_else(|| bad("invalid_field"))?;
            if s.len() > MAX_MESSAGE_BYTES {
                return Err(bad("invalid_field"));
            }
            Some(s.to_owned())
        }
    };
    let tmux_log = req_bytes_string(&obj, "tmux_log", MAX_TMUX_LOG_BYTES)?;
    let branch = opt_meta(&obj, "branch", 128)?;
    let commit = opt_meta(&obj, "commit", 64)?;
    let car_name = opt_meta(&obj, "car_name", 128)?;
    let ts = req_ts(&obj)?;

    let device_name = device_display_name(&app, &device_id).await;
    let (status, response) = app
        .diagnostics
        .record_event(
            &device_id,
            &device_name,
            EventInput {
                event_id,
                kind,
                message,
                tmux_log,
                branch,
                commit,
                car_name,
                ts,
            },
        )
        .await?;
    Ok((status, Json(response)))
}

pub async fn ingest_snapshot(
    State(app): State<App>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Result<(StatusCode, Json<Value>)> {
    if body.len() > MAX_SNAPSHOT_BODY {
        return Err(ApiError(StatusCode::PAYLOAD_TOO_LARGE, "request_too_large"));
    }
    let device_id = app
        .auth
        .authenticate(
            &headers,
            "POST",
            "/api/device/diagnostics/snapshot",
            uri.query().is_some(),
            &body,
        )
        .await?;
    app.diagnostics
        .check_rate_limit(&device_id, "snapshot", 30, 600.0)
        .await?;
    let obj = parse_object(&body)?;

    let snapshot_id = opt_client_id(&obj, "snapshot_id")?;
    let trigger = match obj.get("trigger") {
        None | Some(Value::Null) => "onroad_60s".to_owned(),
        Some(v) => {
            let s = v.as_str().ok_or_else(|| bad("invalid_field"))?;
            if !valid_snapshot_trigger(s) {
                return Err(bad("invalid_field"));
            }
            s.to_owned()
        }
    };
    let toggle_obj = obj
        .get("toggle_values")
        .and_then(Value::as_object)
        .ok_or_else(|| bad("invalid_field"))?;
    let toggle_values: BTreeMap<String, Value> = toggle_obj
        .iter()
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    let tmux_log = match obj.get("tmux_log") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let s = v.as_str().ok_or_else(|| bad("invalid_field"))?;
            if s.len() > MAX_TMUX_LOG_BYTES {
                return Err(bad("invalid_field"));
            }
            Some(s.to_owned())
        }
    };
    let branch = opt_meta(&obj, "branch", 128)?;
    let commit = opt_meta(&obj, "commit", 64)?;
    let car_name = opt_meta(&obj, "car_name", 128)?;
    let ts = req_ts(&obj)?;

    let device_name = device_display_name(&app, &device_id).await;
    let (status, response) = app
        .diagnostics
        .record_snapshot(
            &device_id,
            &device_name,
            SnapshotInput {
                snapshot_id,
                trigger,
                toggle_values,
                tmux_log,
                branch,
                commit,
                car_name,
                ts,
            },
        )
        .await?;
    Ok((status, Json(response)))
}

pub async fn ingest_heartbeat(
    State(app): State<App>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Result<Json<Value>> {
    if body.len() > MAX_HEARTBEAT_BODY {
        return Err(ApiError(StatusCode::PAYLOAD_TOO_LARGE, "request_too_large"));
    }
    let device_id = app
        .auth
        .authenticate(
            &headers,
            "POST",
            "/api/device/heartbeat",
            uri.query().is_some(),
            &body,
        )
        .await?;
    app.diagnostics
        .check_rate_limit(&device_id, "heartbeat", 12, 60.0)
        .await?;
    let obj = parse_object(&body)?;

    let local_ip = obj
        .get("local_ip")
        .and_then(Value::as_str)
        .ok_or_else(|| bad("invalid_local_ip"))?
        .to_owned();
    let _ = validate_rfc1918_ipv4(&local_ip)?;
    let port = match obj.get("port") {
        None | Some(Value::Null) => 7000u16,
        Some(v) => {
            let n = v.as_u64().ok_or_else(|| bad("invalid_field"))?;
            if !(1..=65535).contains(&n) {
                return Err(bad("invalid_field"));
            }
            n as u16
        }
    };
    let is_onroad = obj
        .get("is_onroad")
        .and_then(Value::as_bool)
        .ok_or_else(|| bad("invalid_field"))?;
    let branch = opt_meta(&obj, "branch", 128)?;
    let commit = opt_meta(&obj, "commit", 64)?;
    let car_name = opt_meta(&obj, "car_name", 128)?;
    let ts = req_ts(&obj)?;

    let hb_commit = commit.clone();
    let response = app
        .diagnostics
        .record_heartbeat(
            &device_id,
            HeartbeatInput {
                local_ip,
                port,
                branch,
                commit,
                car_name,
                is_onroad,
                ts,
            },
        )
        .await?;
    if !hb_commit.trim().is_empty() {
        let device_name = optional_device_name(&app, &device_id).await;
        if app
            .updates
            .on_heartbeat(&device_id, device_name.as_deref(), &hb_commit, now())
            .await
            .is_err()
        {
            tracing::warn!(device_id = %device_id, "heartbeat_rollback_inference_failed");
        }
    }
    Ok(Json(response))
}

pub async fn ingest_update_event(
    State(app): State<App>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    if body.len() > MAX_UPDATE_EVENT_BODY {
        return ApiError(StatusCode::PAYLOAD_TOO_LARGE, "request_too_large").into_response();
    }
    let device_id = match app
        .auth
        .authenticate(
            &headers,
            "POST",
            "/api/device/update-events",
            uri.query().is_some(),
            &body,
        )
        .await
    {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    if let Err(retry_after) = app
        .diagnostics
        .check_rate_limit_with_retry(
            &device_id,
            "update_events",
            UPDATE_EVENTS_RATE_LIMIT,
            UPDATE_EVENTS_RATE_WINDOW_S,
        )
        .await
    {
        return (
            StatusCode::TOO_MANY_REQUESTS,
            [(h::RETRY_AFTER, retry_after.to_string())],
            Json(json!({"error": "rate_limited"})),
        )
            .into_response();
    }
    let input = match parse_update_event(&body) {
        Ok(input) => input,
        Err(err) => return err.into_response(),
    };
    let device_name = optional_device_name(&app, &device_id).await;
    match app
        .updates
        .ingest_event(&device_id, device_name.as_deref(), input)
        .await
    {
        Ok(response) => (StatusCode::OK, Json(response)).into_response(),
        Err(err) => err.into_response(),
    }
}

pub async fn list_updates(
    State(app): State<App>,
    Query(q): Query<BTreeMap<String, String>>,
) -> Json<Value> {
    let device_id = q
        .get("device_id")
        .filter(|v| !v.is_empty())
        .map(String::as_str);
    let limit = q
        .get("limit")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(20);
    Json(app.updates.diagnostics_snapshot(device_id, limit).await)
}

pub async fn carrot_web_device(State(app): State<App>, Path(id): Path<String>) -> Result<Response> {
    if app.auth.check_device(&id).await.is_err() {
        return Err(missing("device_not_found"));
    }
    let hb = app
        .diagnostics
        .heartbeat(&id)
        .await
        .ok_or_else(|| missing("device_ip_unknown"))?;
    carrot_web_redirect(&hb)
}

pub async fn carrot_web_default(State(app): State<App>) -> Result<Response> {
    let manage = app.auth.manage().await;
    let active_ids: HashSet<String> = manage["devices"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|d| d["revoked"] == false)
        .filter_map(|d| d["device_id"].as_str().map(str::to_owned))
        .collect();
    let heartbeats = app.diagnostics.heartbeats_snapshot().await;
    let latest = heartbeats
        .values()
        .filter(|hb| active_ids.contains(&hb.device_id))
        .max_by(|a, b| a.received_at.total_cmp(&b.received_at))
        .ok_or_else(|| missing("device_ip_unknown"))?;
    carrot_web_redirect(latest)
}

pub async fn carrot_web_portal(State(app): State<App>, headers: HeaderMap) -> Result<Response> {
    let Some(expected_host) = app.portal_redirect_host.as_deref() else {
        return Err(missing("not_found"));
    };
    let host = headers
        .get(h::HOST)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .unwrap_or("");
    let host_only = match host.rsplit_once(':') {
        Some((h_part, port)) if !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) => {
            h_part
        }
        _ => host,
    };
    if host_only.is_empty() || !host_only.eq_ignore_ascii_case(expected_host) {
        return Err(missing("not_found"));
    }
    carrot_web_default(State(app)).await
}

pub async fn list_events(
    State(app): State<App>,
    Query(q): Query<BTreeMap<String, String>>,
) -> Json<Value> {
    let device_id = q
        .get("device_id")
        .filter(|v| !v.is_empty())
        .map(String::as_str);
    let kind = q.get("kind").filter(|v| !v.is_empty()).map(String::as_str);
    let before = q.get("before").and_then(|v| v.parse::<f64>().ok());
    let limit = q
        .get("limit")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(50);
    let events = app
        .diagnostics
        .list_events(device_id, kind, before, limit)
        .await;
    Json(json!({"events": events}))
}

pub async fn get_event(State(app): State<App>, Path(id): Path<String>) -> Result<Json<Value>> {
    let record = app.diagnostics.get_event(&id).await?;
    Ok(Json(serde_json::to_value(record).unwrap()))
}

pub async fn delete_event(State(app): State<App>, Path(id): Path<String>) -> Result<Json<Value>> {
    app.diagnostics.delete_event(&id).await?;
    Ok(Json(json!({"deleted": true})))
}

pub async fn list_snapshots(
    State(app): State<App>,
    Query(q): Query<BTreeMap<String, String>>,
) -> Json<Value> {
    let device_id = q
        .get("device_id")
        .filter(|v| !v.is_empty())
        .map(String::as_str);
    let before = q.get("before").and_then(|v| v.parse::<f64>().ok());
    let limit = q
        .get("limit")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(50);
    let snapshots = app
        .diagnostics
        .list_snapshots(device_id, before, limit)
        .await;
    Json(json!({"snapshots": snapshots}))
}

pub async fn get_snapshot(State(app): State<App>, Path(id): Path<String>) -> Result<Json<Value>> {
    let record = app.diagnostics.get_snapshot(&id).await?;
    Ok(Json(serde_json::to_value(record).unwrap()))
}

pub async fn diff_snapshot(
    State(app): State<App>,
    Path(id): Path<String>,
    Query(q): Query<BTreeMap<String, String>>,
) -> Result<Json<Value>> {
    let base = q.get("base").filter(|v| !v.is_empty()).map(String::as_str);
    let diff = app.diagnostics.diff_snapshot(&id, base).await?;
    Ok(Json(serde_json::to_value(diff).unwrap()))
}

pub async fn delete_snapshot(
    State(app): State<App>,
    Path(id): Path<String>,
) -> Result<Json<Value>> {
    app.diagnostics.delete_snapshot(&id).await?;
    Ok(Json(json!({"deleted": true})))
}

pub async fn enrich_devices(app: &App, manage: &mut Value) {
    let heartbeats = app.diagnostics.heartbeats_snapshot().await;
    let updates = app.updates.device_summaries().await;
    let time = now();
    if let Some(devices) = manage.get_mut("devices").and_then(Value::as_array_mut) {
        for device in devices {
            let id = device["device_id"].as_str().unwrap_or("").to_owned();
            let revoked = device["revoked"] == true;
            if let Some(hb) = heartbeats.get(&id) {
                let valid = !revoked && validate_rfc1918_ipv4(&hb.local_ip).is_ok() && hb.port >= 1;
                device["online"] = json!(!revoked && hb.is_online(time));
                device["carrot_web_available"] = json!(valid);
                device["heartbeat"] = json!({
                    "local_ip": hb.local_ip,
                    "port": hb.port,
                    "branch": hb.branch,
                    "commit": hb.commit,
                    "car_name": hb.car_name,
                    "is_onroad": hb.is_onroad,
                    "ts": hb.ts,
                    "received_at": hb.received_at,
                });
            } else {
                device["online"] = json!(false);
                device["carrot_web_available"] = json!(false);
                device["heartbeat"] = Value::Null;
            }
            device["update_status"] = updates.get(&id).cloned().unwrap_or(Value::Null);
        }
    }
}

fn carrot_web_redirect(hb: &Heartbeat) -> Result<Response> {
    let ip = validate_rfc1918_ipv4(&hb.local_ip).map_err(|_| missing("device_ip_unknown"))?;
    if hb.port == 0 {
        return Err(missing("device_ip_unknown"));
    }
    let location = format!("http://{ip}:{}/", hb.port);
    Ok((
        StatusCode::FOUND,
        [
            (h::LOCATION, location),
            (h::CACHE_CONTROL, "no-store".to_owned()),
            (h::REFERRER_POLICY, "no-referrer".to_owned()),
        ],
    )
        .into_response())
}

async fn optional_device_name(app: &App, device_id: &str) -> Option<String> {
    let manage = app.auth.manage().await;
    manage["devices"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|d| d["device_id"] == device_id)
        .and_then(|d| d["name"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

async fn device_display_name(app: &App, device_id: &str) -> String {
    optional_device_name(app, device_id)
        .await
        .unwrap_or_else(|| device_id.to_owned())
}

fn parse_object(body: &[u8]) -> Result<Map<String, Value>> {
    match serde_json::from_slice::<Value>(body) {
        Ok(Value::Object(map)) => Ok(map),
        _ => Err(bad("invalid_payload")),
    }
}

fn opt_client_id(obj: &Map<String, Value>, key: &str) -> Result<Option<String>> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => {
            let s = v.as_str().ok_or_else(|| bad("invalid_field"))?;
            if !valid_client_id(s) {
                return Err(bad("invalid_field"));
            }
            Ok(Some(s.to_owned()))
        }
    }
}

fn req_string(
    obj: &Map<String, Value>,
    key: &str,
    min_chars: usize,
    max_chars: usize,
) -> Result<String> {
    let s = obj
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| bad("invalid_field"))?
        .trim();
    let len = s.chars().count();
    if len < min_chars || len > max_chars {
        return Err(bad("invalid_field"));
    }
    Ok(s.to_owned())
}

fn opt_string(obj: &Map<String, Value>, key: &str, max_chars: usize) -> Result<Option<String>> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => {
            let s = v.as_str().ok_or_else(|| bad("invalid_field"))?.trim();
            if s.chars().count() > max_chars {
                return Err(bad("invalid_field"));
            }
            if s.is_empty() {
                Ok(None)
            } else {
                Ok(Some(s.to_owned()))
            }
        }
    }
}

fn opt_meta(obj: &Map<String, Value>, key: &str, max_chars: usize) -> Result<String> {
    Ok(opt_string(obj, key, max_chars)?.unwrap_or_default())
}

fn req_bytes_string(obj: &Map<String, Value>, key: &str, max_bytes: usize) -> Result<String> {
    let s = obj
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| bad("invalid_field"))?;
    if s.len() > max_bytes {
        return Err(bad("invalid_field"));
    }
    Ok(s.to_owned())
}

fn req_ts(obj: &Map<String, Value>) -> Result<f64> {
    let ts = obj
        .get("ts")
        .and_then(Value::as_f64)
        .ok_or_else(|| bad("invalid_field"))?;
    if !valid_ts(ts) {
        return Err(bad("invalid_field"));
    }
    Ok(ts)
}
