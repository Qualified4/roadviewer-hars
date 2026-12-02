//! Storage, validation, rate limiting, retention pruning, and snapshot diffing for
//! openpilot diagnostics (process crashes, CarrotException events, params snapshots,
//! and LAN heartbeats).

use crate::{
    error::{ApiError, Result, bad, missing},
    store::{atomic_json, id, now, read_json, sha, valid_id},
};
use axum::http::StatusCode;
use flate2::{Compression, read::GzDecoder, write::GzEncoder};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap, VecDeque},
    io::{Read, Write},
    net::Ipv4Addr,
    path::{Path, PathBuf},
};
use tokio::sync::{Mutex, RwLock};

pub const ONLINE_TTL_S: f64 = 90.0;
const HEARTBEAT_PERSIST_INTERVAL_S: f64 = 60.0;

pub const MAX_CRASH_BODY: usize = 512 * 1024;
pub const MAX_EVENT_BODY: usize = 1024 * 1024;
pub const MAX_SNAPSHOT_BODY: usize = 2 * 1024 * 1024;
pub const MAX_HEARTBEAT_BODY: usize = 4 * 1024;

pub const MAX_TMUX_CRASH_BYTES: usize = 256 * 1024;
pub const MAX_TMUX_LOG_BYTES: usize = 512 * 1024;
pub const MAX_MESSAGE_BYTES: usize = 4 * 1024;
pub const MAX_TOGGLE_VALUES_BYTES: usize = 1024 * 1024;

pub const MAX_EVENTS: usize = 500;
pub const MAX_EVENTS_BYTES: u64 = 64 * 1024 * 1024;
pub const EVENTS_TTL_S: f64 = 30.0 * 86400.0;

pub const MAX_SNAPSHOTS_PER_DEVICE: usize = 100;
pub const MAX_SNAPSHOTS_TOTAL: usize = 300;
pub const MAX_SNAPSHOTS_BYTES: u64 = 64 * 1024 * 1024;
pub const SNAPSHOTS_TTL_S: f64 = 90.0 * 86400.0;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Heartbeat {
    pub device_id: String,
    pub local_ip: String,
    pub port: u16,
    pub branch: String,
    pub commit: String,
    pub car_name: String,
    pub is_onroad: bool,
    pub ts: f64,
    pub received_at: f64,
}

impl Heartbeat {
    pub fn is_online(&self, time: f64) -> bool {
        (time - self.received_at) <= ONLINE_TTL_S
    }

    fn material_change(&self, other: &Self) -> bool {
        self.local_ip != other.local_ip
            || self.port != other.port
            || self.branch != other.branch
            || self.commit != other.commit
            || self.car_name != other.car_name
            || self.is_onroad != other.is_onroad
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct EventMeta {
    pub id: String,
    pub client_id: Option<String>,
    pub device_id: String,
    pub device_name: String,
    pub kind: String,
    pub process_name: Option<String>,
    pub pid: Option<i64>,
    pub exit_code: Option<i32>,
    pub signal: Option<String>,
    pub message: Option<String>,
    pub branch: String,
    pub commit: String,
    pub car_name: String,
    pub ts: f64,
    pub received_at: f64,
    pub compressed_bytes: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct EventRecord {
    #[serde(flatten)]
    pub meta: EventMeta,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tmux: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tmux_log: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SnapshotMeta {
    pub id: String,
    pub client_id: Option<String>,
    pub device_id: String,
    pub device_name: String,
    pub trigger: String,
    pub params_hash: String,
    pub changed_keys_count: Option<usize>,
    pub has_tmux_log: bool,
    pub branch: String,
    pub commit: String,
    pub car_name: String,
    pub ts: f64,
    pub received_at: f64,
    pub compressed_bytes: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SnapshotRecord {
    #[serde(flatten)]
    pub meta: SnapshotMeta,
    pub toggle_values: BTreeMap<String, Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tmux_log: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DiffAdded {
    pub key: String,
    pub value: Value,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DiffRemoved {
    pub key: String,
    pub old_value: Value,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DiffChanged {
    pub key: String,
    pub old_value: Value,
    pub new_value: Value,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SnapshotDiff {
    pub snapshot_id: String,
    pub base_snapshot_id: Option<String>,
    pub added: Vec<DiffAdded>,
    pub removed: Vec<DiffRemoved>,
    pub changed: Vec<DiffChanged>,
    pub unchanged_count: usize,
}

#[derive(Clone, Debug)]
pub struct CrashInput {
    pub event_id: Option<String>,
    pub process_name: String,
    pub pid: Option<i64>,
    pub exit_code: i32,
    pub signal: Option<String>,
    pub tmux: String,
    pub branch: String,
    pub commit: String,
    pub car_name: String,
    pub ts: f64,
}

#[derive(Clone, Debug)]
pub struct EventInput {
    pub event_id: Option<String>,
    pub kind: String,
    pub message: Option<String>,
    pub tmux_log: String,
    pub branch: String,
    pub commit: String,
    pub car_name: String,
    pub ts: f64,
}

#[derive(Clone, Debug)]
pub struct SnapshotInput {
    pub snapshot_id: Option<String>,
    pub trigger: String,
    pub toggle_values: BTreeMap<String, Value>,
    pub tmux_log: Option<String>,
    pub branch: String,
    pub commit: String,
    pub car_name: String,
    pub ts: f64,
}

#[derive(Clone, Debug)]
pub struct HeartbeatInput {
    pub local_ip: String,
    pub port: u16,
    pub branch: String,
    pub commit: String,
    pub car_name: String,
    pub is_onroad: bool,
    pub ts: f64,
}

#[derive(Clone, Copy, Debug)]
pub struct Limits {
    pub max_events: usize,
    pub max_events_bytes: u64,
    pub events_ttl_s: f64,
    pub max_snapshots_per_device: usize,
    pub max_snapshots_total: usize,
    pub max_snapshots_bytes: u64,
    pub snapshots_ttl_s: f64,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_events: MAX_EVENTS,
            max_events_bytes: MAX_EVENTS_BYTES,
            events_ttl_s: EVENTS_TTL_S,
            max_snapshots_per_device: MAX_SNAPSHOTS_PER_DEVICE,
            max_snapshots_total: MAX_SNAPSHOTS_TOTAL,
            max_snapshots_bytes: MAX_SNAPSHOTS_BYTES,
            snapshots_ttl_s: SNAPSHOTS_TTL_S,
        }
    }
}

pub struct Diagnostics {
    dir: PathBuf,
    events_dir: PathBuf,
    snapshots_dir: PathBuf,
    limits: Limits,
    heartbeats: RwLock<BTreeMap<String, Heartbeat>>,
    heartbeat_write: Mutex<f64>,
    events: RwLock<Vec<EventMeta>>,
    events_write: Mutex<()>,
    snapshots: RwLock<Vec<SnapshotMeta>>,
    snapshots_write: Mutex<()>,
    rate_limits: Mutex<HashMap<(String, &'static str), VecDeque<f64>>>,
}

impl Diagnostics {
    pub async fn open(root: &Path) -> anyhow::Result<Self> {
        Self::open_with_limits(root, Limits::default()).await
    }

    pub async fn open_with_limits(root: &Path, limits: Limits) -> anyhow::Result<Self> {
        let dir = root.join(".diagnostics");
        let events_dir = dir.join("events");
        let snapshots_dir = dir.join("snapshots");
        tokio::fs::create_dir_all(&events_dir).await?;
        tokio::fs::create_dir_all(&snapshots_dir).await?;

        let hb_path = dir.join("heartbeats.json");
        let heartbeats: BTreeMap<String, Heartbeat> = if hb_path.exists() {
            read_json(&hb_path).await.unwrap_or_default()
        } else {
            BTreeMap::new()
        };

        let events_index = events_dir.join("index.json");
        let events: Vec<EventMeta> = if events_index.exists() {
            read_json(&events_index).await.unwrap_or_default()
        } else {
            Vec::new()
        };

        let snapshots_index = snapshots_dir.join("index.json");
        let snapshots: Vec<SnapshotMeta> = if snapshots_index.exists() {
            read_json(&snapshots_index).await.unwrap_or_default()
        } else {
            Vec::new()
        };

        Ok(Self {
            dir,
            events_dir,
            snapshots_dir,
            limits,
            heartbeats: RwLock::new(heartbeats),
            heartbeat_write: Mutex::new(0.0),
            events: RwLock::new(events),
            events_write: Mutex::new(()),
            snapshots: RwLock::new(snapshots),
            snapshots_write: Mutex::new(()),
            rate_limits: Mutex::new(HashMap::new()),
        })
    }

    pub async fn check_rate_limit(
        &self,
        device_id: &str,
        bucket: &'static str,
        max_requests: usize,
        window_s: f64,
    ) -> Result<()> {
        self.check_rate_limit_with_retry(device_id, bucket, max_requests, window_s)
            .await
            .map_err(|_| ApiError(StatusCode::TOO_MANY_REQUESTS, "rate_limited"))
    }

    pub async fn check_rate_limit_with_retry(
        &self,
        device_id: &str,
        bucket: &'static str,
        max_requests: usize,
        window_s: f64,
    ) -> std::result::Result<(), u64> {
        let time = now();
        let mut map = self.rate_limits.lock().await;
        let entries = map.entry((device_id.to_owned(), bucket)).or_default();
        while entries.front().is_some_and(|t| *t < time - window_s) {
            entries.pop_front();
        }
        if entries.len() >= max_requests {
            let retry_after = entries
                .front()
                .map(|oldest| ((*oldest + window_s - time).ceil().max(1.0)) as u64)
                .unwrap_or(1);
            return Err(retry_after);
        }
        entries.push_back(time);
        Ok(())
    }

    pub async fn record_heartbeat(&self, device_id: &str, input: HeartbeatInput) -> Result<Value> {
        let ip = validate_rfc1918_ipv4(&input.local_ip)?;
        let time = now();
        let hb = Heartbeat {
            device_id: device_id.to_owned(),
            local_ip: ip.to_string(),
            port: input.port,
            branch: input.branch,
            commit: input.commit,
            car_name: input.car_name,
            is_onroad: input.is_onroad,
            ts: input.ts,
            received_at: time,
        };

        let mut last_persisted = self.heartbeat_write.lock().await;
        let should_persist = {
            let mut map = self.heartbeats.write().await;
            let changed = map
                .get(device_id)
                .is_none_or(|prev| prev.material_change(&hb));
            map.insert(device_id.to_owned(), hb);
            changed || (time - *last_persisted) >= HEARTBEAT_PERSIST_INTERVAL_S
        };
        if should_persist {
            let snapshot = self.heartbeats.read().await.clone();
            atomic_json(&self.dir.join("heartbeats.json"), &snapshot).await?;
            *last_persisted = time;
        }
        Ok(json!({
            "ok": true,
            "received_at": time,
            "online_ttl_s": ONLINE_TTL_S as u64,
        }))
    }

    pub async fn heartbeat(&self, device_id: &str) -> Option<Heartbeat> {
        self.heartbeats.read().await.get(device_id).cloned()
    }

    pub async fn heartbeats_snapshot(&self) -> BTreeMap<String, Heartbeat> {
        self.heartbeats.read().await.clone()
    }

    pub async fn remove_heartbeat(&self, device_id: &str) -> Result<()> {
        let mut last_persisted = self.heartbeat_write.lock().await;
        let removed = self.heartbeats.write().await.remove(device_id).is_some();
        if removed {
            let snapshot = self.heartbeats.read().await.clone();
            atomic_json(&self.dir.join("heartbeats.json"), &snapshot).await?;
            *last_persisted = now();
        }
        Ok(())
    }

    pub async fn record_crash(
        &self,
        device_id: &str,
        device_name: &str,
        input: CrashInput,
    ) -> Result<(StatusCode, Value)> {
        let _guard = self.events_write.lock().await;
        if let Some(cid) = input.event_id.as_deref()
            && let Some(existing) = self
                .events
                .read()
                .await
                .iter()
                .find(|e| e.device_id == device_id && e.client_id.as_deref() == Some(cid))
        {
            return Ok((
                StatusCode::OK,
                json!({
                    "id": existing.id,
                    "kind": existing.kind,
                    "received_at": existing.received_at,
                    "deduplicated": true,
                }),
            ));
        }

        let record_id = id();
        let time = now();
        let mut record = EventRecord {
            meta: EventMeta {
                id: record_id.clone(),
                client_id: input.event_id,
                device_id: device_id.to_owned(),
                device_name: device_name.to_owned(),
                kind: "process_crash".to_owned(),
                process_name: Some(input.process_name),
                pid: input.pid,
                exit_code: Some(input.exit_code),
                signal: input.signal,
                message: None,
                branch: input.branch,
                commit: input.commit,
                car_name: input.car_name,
                ts: input.ts,
                received_at: time,
                compressed_bytes: 0,
            },
            tmux: Some(input.tmux),
            tmux_log: None,
        };
        let path = self.events_dir.join(format!("{record_id}.json.gz"));
        let compressed_bytes = atomic_gzip_json(&path, &record).await?;
        record.meta.compressed_bytes = compressed_bytes;

        let mut list = self.events.read().await.clone();
        list.push(record.meta.clone());
        let removed_ids = prune_events_vec(&mut list, &self.limits, time);
        atomic_json(&self.events_dir.join("index.json"), &list).await?;
        *self.events.write().await = list;
        for old_id in removed_ids {
            let _ = tokio::fs::remove_file(self.events_dir.join(format!("{old_id}.json.gz"))).await;
        }

        Ok((
            StatusCode::CREATED,
            json!({
                "id": record_id,
                "kind": "process_crash",
                "received_at": time,
                "deduplicated": false,
            }),
        ))
    }

    pub async fn record_event(
        &self,
        device_id: &str,
        device_name: &str,
        input: EventInput,
    ) -> Result<(StatusCode, Value)> {
        let _guard = self.events_write.lock().await;
        if let Some(cid) = input.event_id.as_deref()
            && let Some(existing) = self
                .events
                .read()
                .await
                .iter()
                .find(|e| e.device_id == device_id && e.client_id.as_deref() == Some(cid))
        {
            return Ok((
                StatusCode::OK,
                json!({
                    "id": existing.id,
                    "kind": existing.kind,
                    "received_at": existing.received_at,
                    "deduplicated": true,
                }),
            ));
        }

        let record_id = id();
        let time = now();
        let kind = input.kind;
        let mut record = EventRecord {
            meta: EventMeta {
                id: record_id.clone(),
                client_id: input.event_id,
                device_id: device_id.to_owned(),
                device_name: device_name.to_owned(),
                kind: kind.clone(),
                process_name: None,
                pid: None,
                exit_code: None,
                signal: None,
                message: input.message,
                branch: input.branch,
                commit: input.commit,
                car_name: input.car_name,
                ts: input.ts,
                received_at: time,
                compressed_bytes: 0,
            },
            tmux: None,
            tmux_log: Some(input.tmux_log),
        };
        let path = self.events_dir.join(format!("{record_id}.json.gz"));
        let compressed_bytes = atomic_gzip_json(&path, &record).await?;
        record.meta.compressed_bytes = compressed_bytes;

        let mut list = self.events.read().await.clone();
        list.push(record.meta.clone());
        let removed_ids = prune_events_vec(&mut list, &self.limits, time);
        atomic_json(&self.events_dir.join("index.json"), &list).await?;
        *self.events.write().await = list;
        for old_id in removed_ids {
            let _ = tokio::fs::remove_file(self.events_dir.join(format!("{old_id}.json.gz"))).await;
        }

        Ok((
            StatusCode::CREATED,
            json!({
                "id": record_id,
                "kind": kind,
                "received_at": time,
                "deduplicated": false,
            }),
        ))
    }

    pub async fn record_snapshot(
        &self,
        device_id: &str,
        device_name: &str,
        input: SnapshotInput,
    ) -> Result<(StatusCode, Value)> {
        let _guard = self.snapshots_write.lock().await;
        if let Some(cid) = input.snapshot_id.as_deref()
            && let Some(existing) = self
                .snapshots
                .read()
                .await
                .iter()
                .find(|s| s.device_id == device_id && s.client_id.as_deref() == Some(cid))
        {
            return Ok((
                StatusCode::OK,
                json!({
                    "id": existing.id,
                    "trigger": existing.trigger,
                    "params_hash": existing.params_hash,
                    "changed_keys_count": existing.changed_keys_count,
                    "received_at": existing.received_at,
                    "deduplicated": true,
                }),
            ));
        }

        let canonical_params =
            serde_json::to_vec(&input.toggle_values).map_err(|_| bad("invalid_field"))?;
        if canonical_params.len() > MAX_TOGGLE_VALUES_BYTES {
            return Err(bad("invalid_field"));
        }
        let params_hash = sha(&canonical_params);

        let prev_id = self
            .snapshots
            .read()
            .await
            .iter()
            .rev()
            .find(|s| s.device_id == device_id)
            .map(|s| s.id.clone());

        let changed_keys_count = if let Some(prev_id) = prev_id {
            let prev_path = self.snapshots_dir.join(format!("{prev_id}.json.gz"));
            match read_gzip_json::<SnapshotRecord>(&prev_path).await {
                Ok(prev) => {
                    let diff = compute_diff(&prev.toggle_values, &input.toggle_values);
                    Some(diff.added.len() + diff.removed.len() + diff.changed.len())
                }
                Err(_) => None,
            }
        } else {
            None
        };

        let record_id = id();
        let time = now();
        let trigger = input.trigger;
        let mut record = SnapshotRecord {
            meta: SnapshotMeta {
                id: record_id.clone(),
                client_id: input.snapshot_id,
                device_id: device_id.to_owned(),
                device_name: device_name.to_owned(),
                trigger: trigger.clone(),
                params_hash: params_hash.clone(),
                changed_keys_count,
                has_tmux_log: input.tmux_log.is_some(),
                branch: input.branch,
                commit: input.commit,
                car_name: input.car_name,
                ts: input.ts,
                received_at: time,
                compressed_bytes: 0,
            },
            toggle_values: input.toggle_values,
            tmux_log: input.tmux_log,
        };
        let path = self.snapshots_dir.join(format!("{record_id}.json.gz"));
        let compressed_bytes = atomic_gzip_json(&path, &record).await?;
        record.meta.compressed_bytes = compressed_bytes;

        let mut list = self.snapshots.read().await.clone();
        list.push(record.meta.clone());
        let removed_ids = prune_snapshots_vec(&mut list, &self.limits, time);
        atomic_json(&self.snapshots_dir.join("index.json"), &list).await?;
        *self.snapshots.write().await = list;
        for old_id in removed_ids {
            let _ =
                tokio::fs::remove_file(self.snapshots_dir.join(format!("{old_id}.json.gz"))).await;
        }

        Ok((
            StatusCode::CREATED,
            json!({
                "id": record_id,
                "trigger": trigger,
                "params_hash": params_hash,
                "changed_keys_count": changed_keys_count,
                "received_at": time,
                "deduplicated": false,
            }),
        ))
    }

    pub async fn list_events(
        &self,
        device_id: Option<&str>,
        kind: Option<&str>,
        before: Option<f64>,
        limit: usize,
    ) -> Vec<EventMeta> {
        let cap = limit.clamp(1, 200);
        self.events
            .read()
            .await
            .iter()
            .rev()
            .filter(|e| device_id.is_none_or(|d| e.device_id == d))
            .filter(|e| kind.is_none_or(|k| e.kind == k))
            .filter(|e| before.is_none_or(|b| e.received_at < b))
            .take(cap)
            .cloned()
            .collect()
    }

    pub async fn get_event(&self, event_id: &str) -> Result<EventRecord> {
        if !valid_id(event_id) {
            return Err(missing("not_found"));
        }
        let exists = self.events.read().await.iter().any(|e| e.id == event_id);
        if !exists {
            return Err(missing("not_found"));
        }
        let path = self.events_dir.join(format!("{event_id}.json.gz"));
        read_gzip_json(&path)
            .await
            .map_err(|_| missing("not_found"))
    }

    pub async fn delete_event(&self, event_id: &str) -> Result<()> {
        if !valid_id(event_id) {
            return Err(missing("not_found"));
        }
        let _guard = self.events_write.lock().await;
        let mut list = self.events.read().await.clone();
        let before = list.len();
        list.retain(|e| e.id != event_id);
        if list.len() == before {
            return Err(missing("not_found"));
        }
        atomic_json(&self.events_dir.join("index.json"), &list).await?;
        *self.events.write().await = list;
        let _ = tokio::fs::remove_file(self.events_dir.join(format!("{event_id}.json.gz"))).await;
        Ok(())
    }

    pub async fn list_snapshots(
        &self,
        device_id: Option<&str>,
        before: Option<f64>,
        limit: usize,
    ) -> Vec<SnapshotMeta> {
        let cap = limit.clamp(1, 200);
        self.snapshots
            .read()
            .await
            .iter()
            .rev()
            .filter(|s| device_id.is_none_or(|d| s.device_id == d))
            .filter(|s| before.is_none_or(|b| s.received_at < b))
            .take(cap)
            .cloned()
            .collect()
    }

    pub async fn get_snapshot(&self, snapshot_id: &str) -> Result<SnapshotRecord> {
        if !valid_id(snapshot_id) {
            return Err(missing("not_found"));
        }
        let exists = self
            .snapshots
            .read()
            .await
            .iter()
            .any(|s| s.id == snapshot_id);
        if !exists {
            return Err(missing("not_found"));
        }
        let path = self.snapshots_dir.join(format!("{snapshot_id}.json.gz"));
        read_gzip_json(&path)
            .await
            .map_err(|_| missing("not_found"))
    }

    pub async fn diff_snapshot(
        &self,
        snapshot_id: &str,
        base_id: Option<&str>,
    ) -> Result<SnapshotDiff> {
        let target = self.get_snapshot(snapshot_id).await?;
        let resolved_base_id = match base_id {
            Some(id) => {
                if !valid_id(id) {
                    return Err(missing("not_found"));
                }
                Some(id.to_owned())
            }
            None => {
                let list = self.snapshots.read().await;
                let pos = list.iter().position(|s| s.id == snapshot_id);
                pos.and_then(|idx| {
                    list[..idx]
                        .iter()
                        .rev()
                        .find(|s| s.device_id == target.meta.device_id)
                        .map(|s| s.id.clone())
                })
            }
        };

        let base_map = match &resolved_base_id {
            Some(bid) => {
                let base = self.get_snapshot(bid).await?;
                base.toggle_values
            }
            None => BTreeMap::new(),
        };

        let mut diff = compute_diff(&base_map, &target.toggle_values);
        diff.snapshot_id = snapshot_id.to_owned();
        diff.base_snapshot_id = resolved_base_id;
        Ok(diff)
    }

    pub async fn delete_snapshot(&self, snapshot_id: &str) -> Result<()> {
        if !valid_id(snapshot_id) {
            return Err(missing("not_found"));
        }
        let _guard = self.snapshots_write.lock().await;
        let mut list = self.snapshots.read().await.clone();
        let before = list.len();
        list.retain(|s| s.id != snapshot_id);
        if list.len() == before {
            return Err(missing("not_found"));
        }
        atomic_json(&self.snapshots_dir.join("index.json"), &list).await?;
        *self.snapshots.write().await = list;
        let _ =
            tokio::fs::remove_file(self.snapshots_dir.join(format!("{snapshot_id}.json.gz"))).await;
        Ok(())
    }

    pub async fn prune(&self) -> Result<()> {
        let time = now();
        {
            let _guard = self.events_write.lock().await;
            let mut list = self.events.read().await.clone();
            let removed = prune_events_vec(&mut list, &self.limits, time);
            if !removed.is_empty() {
                atomic_json(&self.events_dir.join("index.json"), &list).await?;
                *self.events.write().await = list;
                for old_id in removed {
                    let _ =
                        tokio::fs::remove_file(self.events_dir.join(format!("{old_id}.json.gz")))
                            .await;
                }
            }
        }
        {
            let _guard = self.snapshots_write.lock().await;
            let mut list = self.snapshots.read().await.clone();
            let removed = prune_snapshots_vec(&mut list, &self.limits, time);
            if !removed.is_empty() {
                atomic_json(&self.snapshots_dir.join("index.json"), &list).await?;
                *self.snapshots.write().await = list;
                for old_id in removed {
                    let _ = tokio::fs::remove_file(
                        self.snapshots_dir.join(format!("{old_id}.json.gz")),
                    )
                    .await;
                }
            }
        }
        Ok(())
    }
}

pub fn validate_rfc1918_ipv4(ip: &str) -> Result<Ipv4Addr> {
    ip.parse::<Ipv4Addr>()
        .ok()
        .filter(Ipv4Addr::is_private)
        .ok_or_else(|| bad("invalid_local_ip"))
}

pub fn valid_client_id(s: &str) -> bool {
    (1..=64).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}

pub fn valid_event_kind(kind: &str) -> bool {
    matches!(
        kind,
        "exception" | "log" | "can_error" | "spi_error" | "egpu_error" | "tmux_send"
    )
}

pub fn valid_snapshot_trigger(trigger: &str) -> bool {
    matches!(trigger, "onroad_60s" | "boot" | "manual")
}

pub fn valid_ts(ts: f64) -> bool {
    ts.is_finite() && ts > 0.0
}

pub fn compute_diff(
    base: &BTreeMap<String, Value>,
    target: &BTreeMap<String, Value>,
) -> SnapshotDiff {
    let mut added = Vec::new();
    let mut removed = Vec::new();
    let mut changed = Vec::new();
    let mut unchanged_count = 0usize;

    for (k, v) in target {
        match base.get(k) {
            None => added.push(DiffAdded {
                key: k.clone(),
                value: v.clone(),
            }),
            Some(old) if old != v => changed.push(DiffChanged {
                key: k.clone(),
                old_value: old.clone(),
                new_value: v.clone(),
            }),
            Some(_) => unchanged_count += 1,
        }
    }
    for (k, old) in base {
        if !target.contains_key(k) {
            removed.push(DiffRemoved {
                key: k.clone(),
                old_value: old.clone(),
            });
        }
    }

    SnapshotDiff {
        snapshot_id: String::new(),
        base_snapshot_id: None,
        added,
        removed,
        changed,
        unchanged_count,
    }
}

fn prune_events_vec(list: &mut Vec<EventMeta>, limits: &Limits, time: f64) -> Vec<String> {
    let mut removed = Vec::new();
    let cutoff = time - limits.events_ttl_s;
    let mut kept = Vec::with_capacity(list.len());
    for item in list.drain(..) {
        if item.received_at < cutoff {
            removed.push(item.id);
        } else {
            kept.push(item);
        }
    }
    *list = kept;

    while list.len() > limits.max_events {
        removed.push(list.remove(0).id);
    }
    let mut total_bytes: u64 = list.iter().map(|e| e.compressed_bytes).sum();
    while total_bytes > limits.max_events_bytes && list.len() > 1 {
        let victim = list.remove(0);
        total_bytes = total_bytes.saturating_sub(victim.compressed_bytes);
        removed.push(victim.id);
    }
    removed
}

fn prune_snapshots_vec(list: &mut Vec<SnapshotMeta>, limits: &Limits, time: f64) -> Vec<String> {
    let mut removed = Vec::new();
    let cutoff = time - limits.snapshots_ttl_s;
    let mut kept = Vec::with_capacity(list.len());
    for item in list.drain(..) {
        if item.received_at < cutoff {
            removed.push(item.id);
        } else {
            kept.push(item);
        }
    }
    *list = kept;

    // Per-device cap (FIFO oldest removed per device).
    let mut counts: HashMap<String, usize> = HashMap::new();
    for item in list.iter() {
        *counts.entry(item.device_id.clone()).or_default() += 1;
    }
    let mut after_device_cap = Vec::with_capacity(list.len());
    for item in list.drain(..) {
        let count = counts.get_mut(&item.device_id).unwrap();
        if *count > limits.max_snapshots_per_device {
            *count -= 1;
            removed.push(item.id);
        } else {
            after_device_cap.push(item);
        }
    }
    *list = after_device_cap;

    while list.len() > limits.max_snapshots_total {
        removed.push(list.remove(0).id);
    }
    let mut total_bytes: u64 = list.iter().map(|s| s.compressed_bytes).sum();
    while total_bytes > limits.max_snapshots_bytes && list.len() > 1 {
        let victim = list.remove(0);
        total_bytes = total_bytes.saturating_sub(victim.compressed_bytes);
        removed.push(victim.id);
    }
    removed
}

async fn atomic_gzip_json(path: &Path, value: &impl Serialize) -> std::io::Result<u64> {
    use tokio::io::AsyncWriteExt;
    let raw = serde_json::to_vec(value)?;
    let compressed = tokio::task::spawn_blocking(move || -> std::io::Result<Vec<u8>> {
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(&raw)?;
        encoder.finish()
    })
    .await
    .map_err(std::io::Error::other)??;

    let size = compressed.len() as u64;
    let temp = path.with_extension(format!("{}.tmp", id()));
    let mut options = tokio::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(0o600);
    let mut file = options.open(&temp).await?;
    let outcome = async {
        file.write_all(&compressed).await?;
        file.flush().await?;
        file.sync_all().await?;
        drop(file);
        tokio::fs::rename(&temp, path).await?;
        #[cfg(unix)]
        {
            let parent = path
                .parent()
                .filter(|p| !p.as_os_str().is_empty())
                .unwrap_or(Path::new("."))
                .to_path_buf();
            tokio::task::spawn_blocking(move || std::fs::File::open(parent)?.sync_all()).await??;
        }
        Ok(())
    }
    .await;
    if outcome.is_err() {
        let _ = tokio::fs::remove_file(&temp).await;
    }
    outcome.map(|()| size)
}

async fn read_gzip_json<T: DeserializeOwned + Send + 'static>(path: &Path) -> std::io::Result<T> {
    let bytes = tokio::fs::read(path).await?;
    tokio::task::spawn_blocking(move || {
        let mut decoder = GzDecoder::new(&bytes[..]);
        let mut raw = Vec::new();
        decoder.read_to_end(&mut raw)?;
        serde_json::from_slice(&raw).map_err(std::io::Error::other)
    })
    .await
    .map_err(std::io::Error::other)?
}
