//! Openpilot update progress tracking, state machine, persistence,
//! timeout watchdog, heartbeat rollback inference, and HA event scheduling.

use crate::{
    diagnostics::Diagnostics,
    error::{Result, bad},
    ha_events::{DeliveryOutcome, HaEventClient, HaUpdateEvent},
    store::{atomic_json, now, read_json},
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    path::{Path, PathBuf},
    sync::Arc,
};
use tokio::sync::{Mutex, Notify, RwLock};

pub const MAX_UPDATE_EVENT_BODY: usize = 8 * 1024;
pub const UPDATE_EVENTS_RATE_LIMIT: usize = 120;
pub const UPDATE_EVENTS_RATE_WINDOW_S: f64 = 60.0;

pub const MAX_HISTORY_PER_DEVICE: usize = 20;
const MAX_EVENTS_PER_SESSION: usize = 200;
const MAX_SEEN_SEQS_PER_SESSION: usize = 1024;

pub const STALE_GENERATION_QUIET_S: f64 = 600.0;
pub const BURST_COALESCE_MAX_WAIT_S: f64 = 10.0;

pub const HA_PROGRESS_MIN_INTERVAL_S: f64 = 5.0;
pub const HA_PROGRESS_MIN_DELTA_PCT: u8 = 5;
pub const HA_PROGRESS_FORCE_INTERVAL_S: f64 = 10.0;
pub const HA_REDELIVERY_INTERVAL_S: f64 = 30.0;

pub const DISK_PROGRESS_MIN_INTERVAL_S: f64 = 12.0;
pub const DISK_PROGRESS_MIN_DELTA_PCT: u8 = 10;

pub const TIMEOUT_STANDARD_S: f64 = 300.0;
pub const TIMEOUT_EXTENDED_S: f64 = 420.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UpdateState {
    Preparing,
    WaitingNetwork,
    Downloading,
    Verifying,
    Ready,
    Rebooting,
    Swapping,
    Stabilizing,
    RollingBack,
    Completed,
    Failed,
    RolledBack,
    Stalled,
}

impl UpdateState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Preparing => "preparing",
            Self::WaitingNetwork => "waiting_network",
            Self::Downloading => "downloading",
            Self::Verifying => "verifying",
            Self::Ready => "ready",
            Self::Rebooting => "rebooting",
            Self::Swapping => "swapping",
            Self::Stabilizing => "stabilizing",
            Self::RollingBack => "rolling_back",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::RolledBack => "rolled_back",
            Self::Stalled => "stalled",
        }
    }

    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Completed | Self::Failed | Self::RolledBack)
    }

    pub fn is_active(self) -> bool {
        !self.is_terminal()
    }

    pub fn timeout_secs(self) -> Option<f64> {
        match self {
            Self::Preparing
            | Self::Downloading
            | Self::Verifying
            | Self::WaitingNetwork
            | Self::Stabilizing => Some(TIMEOUT_STANDARD_S),
            Self::Rebooting | Self::Swapping | Self::RollingBack => Some(TIMEOUT_EXTENDED_S),
            Self::Ready | Self::Completed | Self::Failed | Self::RolledBack | Self::Stalled => None,
        }
    }
}

pub fn derive_state(phase: &str, status: &str) -> Option<UpdateState> {
    match (phase, status) {
        ("prepare", "running") => Some(UpdateState::Preparing),
        ("waiting_network", "running") => Some(UpdateState::WaitingNetwork),
        ("download", "running") => Some(UpdateState::Downloading),
        ("verify", "running") => Some(UpdateState::Verifying),
        ("prepared", "succeeded") | ("exchange", "deferred") => Some(UpdateState::Ready),
        ("reboot", "requested") => Some(UpdateState::Rebooting),
        ("exchange", "running") | ("exchange", "succeeded") => Some(UpdateState::Swapping),
        ("stabilize", "running") => Some(UpdateState::Stabilizing),
        ("stabilize", "succeeded") => Some(UpdateState::Completed),
        (
            "prepare" | "waiting_network" | "download" | "verify" | "prepared" | "reboot"
            | "exchange" | "stabilize",
            "failed" | "rejected",
        ) => Some(UpdateState::Failed),
        ("rollback", "running") => Some(UpdateState::RollingBack),
        ("rollback", "succeeded") => Some(UpdateState::RolledBack),
        ("rollback", "failed" | "rejected") => Some(UpdateState::Failed),
        _ => None,
    }
}

#[derive(Clone, Debug)]
pub struct UpdateEventError {
    pub code: String,
    pub message: String,
}

#[derive(Clone, Debug)]
pub struct UpdateEventInput {
    pub schema_version: u64,
    pub update_id: String,
    pub update_generation: u64,
    pub seq: u64,
    pub event_id: String,
    pub phase: String,
    pub status: String,
    pub derived_state: UpdateState,
    pub component: Option<String>,
    pub progress_pct: Option<u8>,
    pub downloaded_bytes: Option<u64>,
    pub total_bytes: Option<u64>,
    pub from_sha: Option<String>,
    pub to_sha: Option<String>,
    pub running_sha: Option<String>,
    pub source: String,
    pub trigger: String,
    pub message: Option<String>,
    pub error: Option<UpdateEventError>,
    pub timestamp: Option<String>,
    pub pending_after: u32,
}

pub fn parse_update_event(body: &[u8]) -> Result<UpdateEventInput> {
    let obj = match serde_json::from_slice::<Value>(body) {
        Ok(Value::Object(map)) => map,
        _ => return Err(bad("invalid_payload")),
    };

    let schema_version = obj
        .get("schema_version")
        .and_then(Value::as_u64)
        .ok_or_else(|| bad("invalid_field"))?;
    if schema_version != 1 {
        return Err(bad("unsupported_schema_version"));
    }

    let update_id = req_ident(&obj, "update_id", 1, 64)?;
    let update_generation = req_pos_u64(&obj, "update_generation")?;
    let seq = req_pos_u64(&obj, "seq")?;

    let event_id = obj
        .get("event_id")
        .and_then(Value::as_str)
        .ok_or_else(|| bad("invalid_field"))?;
    let expected_event_id = format!("{update_id}:{seq}");
    if event_id != expected_event_id {
        return Err(bad("invalid_field"));
    }

    let phase = obj
        .get("phase")
        .and_then(Value::as_str)
        .filter(|s| valid_phase(s))
        .ok_or_else(|| bad("invalid_field"))?
        .to_owned();
    let status = obj
        .get("status")
        .and_then(Value::as_str)
        .filter(|s| valid_status(s))
        .ok_or_else(|| bad("invalid_field"))?
        .to_owned();
    let derived_state = derive_state(&phase, &status).ok_or_else(|| bad("invalid_phase_status"))?;

    let component = match obj.get("component") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let s = v.as_str().ok_or_else(|| bad("invalid_field"))?;
            if !valid_component(s) {
                return Err(bad("invalid_field"));
            }
            Some(s.to_owned())
        }
    };

    let progress_pct = match obj.get("progress_pct") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let n = v.as_u64().ok_or_else(|| bad("invalid_field"))?;
            if n > 100 {
                return Err(bad("invalid_field"));
            }
            Some(n as u8)
        }
    };

    let downloaded_bytes = opt_u64(&obj, "downloaded_bytes")?;
    let total_bytes = opt_u64(&obj, "total_bytes")?;
    let from_sha = opt_sha40(&obj, "from_sha")?;
    let to_sha = opt_sha40(&obj, "to_sha")?;
    let running_sha = opt_sha40(&obj, "running_sha")?;

    let source = obj
        .get("source")
        .and_then(Value::as_str)
        .filter(|s| valid_source(s))
        .ok_or_else(|| bad("invalid_field"))?
        .to_owned();
    let trigger = req_ident(&obj, "trigger", 1, 64)?;

    let message = match obj.get("message") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let s = v.as_str().ok_or_else(|| bad("invalid_field"))?;
            if s.len() > 1024 {
                return Err(bad("invalid_field"));
            }
            Some(s.to_owned())
        }
    };

    let error = match obj.get("error") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let err_obj = v.as_object().ok_or_else(|| bad("invalid_field"))?;
            let code = err_obj
                .get("code")
                .and_then(Value::as_str)
                .ok_or_else(|| bad("invalid_field"))?;
            if code.is_empty() || code.len() > 128 {
                return Err(bad("invalid_field"));
            }
            let err_msg = err_obj
                .get("message")
                .and_then(Value::as_str)
                .ok_or_else(|| bad("invalid_field"))?;
            if err_msg.len() > 1024 {
                return Err(bad("invalid_field"));
            }
            Some(UpdateEventError {
                code: code.to_owned(),
                message: err_msg.to_owned(),
            })
        }
    };

    let timestamp = match obj.get("timestamp") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let s = v.as_str().ok_or_else(|| bad("invalid_field"))?;
            if !valid_rfc3339(s) {
                return Err(bad("invalid_field"));
            }
            Some(s.to_owned())
        }
    };

    let pending_after = match obj.get("pending_after") {
        None | Some(Value::Null) => 0u32,
        Some(v) => {
            let n = v.as_u64().ok_or_else(|| bad("invalid_field"))?;
            u32::try_from(n).map_err(|_| bad("invalid_field"))?
        }
    };

    Ok(UpdateEventInput {
        schema_version,
        update_id,
        update_generation,
        seq,
        event_id: expected_event_id,
        phase,
        status,
        derived_state,
        component,
        progress_pct,
        downloaded_bytes,
        total_bytes,
        from_sha,
        to_sha,
        running_sha,
        source,
        trigger,
        message,
        error,
        timestamp,
        pending_after,
    })
}

fn valid_ident_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-')
}

fn req_ident(
    obj: &Map<String, Value>,
    key: &str,
    min_len: usize,
    max_len: usize,
) -> Result<String> {
    let s = obj
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| bad("invalid_field"))?;
    if s.len() < min_len || s.len() > max_len || !s.bytes().all(valid_ident_byte) {
        return Err(bad("invalid_field"));
    }
    Ok(s.to_owned())
}

fn req_pos_u64(obj: &Map<String, Value>, key: &str) -> Result<u64> {
    obj.get(key)
        .and_then(Value::as_u64)
        .filter(|&n| n >= 1)
        .ok_or_else(|| bad("invalid_field"))
}

fn opt_u64(obj: &Map<String, Value>, key: &str) -> Result<Option<u64>> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => v.as_u64().map(Some).ok_or_else(|| bad("invalid_field")),
    }
}

fn opt_sha40(obj: &Map<String, Value>, key: &str) -> Result<Option<String>> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => {
            let s = v.as_str().ok_or_else(|| bad("invalid_field"))?;
            if s.len() != 40 || !s.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err(bad("invalid_field"));
            }
            Ok(Some(s.to_ascii_lowercase()))
        }
    }
}

fn valid_phase(s: &str) -> bool {
    matches!(
        s,
        "prepare"
            | "waiting_network"
            | "download"
            | "verify"
            | "prepared"
            | "reboot"
            | "exchange"
            | "stabilize"
            | "rollback"
    )
}

fn valid_status(s: &str) -> bool {
    matches!(
        s,
        "running" | "requested" | "succeeded" | "failed" | "rejected" | "deferred"
    )
}

fn valid_component(s: &str) -> bool {
    matches!(
        s,
        "git" | "bootstrap_spinner" | "installer" | "delta" | "full_archive"
    )
}

fn valid_source(s: &str) -> bool {
    matches!(s, "web" | "auto" | "boot" | "ssh")
}

/// Strict RFC 3339 date-time validator without external date/time crates.
pub fn valid_rfc3339(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() < 20 {
        return false;
    }
    let parse_digits = |slice: &[u8]| -> Option<u32> {
        let mut val = 0u32;
        for &c in slice {
            if !c.is_ascii_digit() {
                return None;
            }
            val = val * 10 + u32::from(c - b'0');
        }
        Some(val)
    };
    if b[4] != b'-'
        || b[7] != b'-'
        || !matches!(b[10], b'T' | b't' | b' ')
        || b[13] != b':'
        || b[16] != b':'
    {
        return false;
    }
    let Some(year) = parse_digits(&b[0..4]) else {
        return false;
    };
    let Some(month) = parse_digits(&b[5..7]) else {
        return false;
    };
    let Some(day) = parse_digits(&b[8..10]) else {
        return false;
    };
    let Some(hour) = parse_digits(&b[11..13]) else {
        return false;
    };
    let Some(minute) = parse_digits(&b[14..16]) else {
        return false;
    };
    let Some(second) = parse_digits(&b[17..19]) else {
        return false;
    };
    if !(1..=12).contains(&month)
        || hour > 23
        || minute > 59
        || second > 60
        || day < 1
        || day > days_in_month(year, month)
    {
        return false;
    }
    let mut pos = 19;
    if pos < b.len() && b[pos] == b'.' {
        pos += 1;
        let frac_start = pos;
        while pos < b.len() && b[pos].is_ascii_digit() {
            pos += 1;
        }
        let frac_len = pos - frac_start;
        if !(1..=9).contains(&frac_len) {
            return false;
        }
    }
    if pos >= b.len() {
        return false;
    }
    if matches!(b[pos], b'Z' | b'z') {
        return pos + 1 == b.len();
    }
    if matches!(b[pos], b'+' | b'-') && pos + 6 == b.len() && b[pos + 3] == b':' {
        let Some(oh) = parse_digits(&b[pos + 1..pos + 3]) else {
            return false;
        };
        let Some(om) = parse_digits(&b[pos + 4..pos + 6]) else {
            return false;
        };
        return oh <= 23 && om <= 59;
    }
    false
}

fn is_leap_year(year: u32) -> bool {
    (year.is_multiple_of(4) && !year.is_multiple_of(100)) || year.is_multiple_of(400)
}

fn days_in_month(year: u32, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if is_leap_year(year) {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

/// Formats a Unix epoch timestamp (seconds) as an RFC 3339 UTC string (`YYYY-MM-DDTHH:MM:SSZ`).
pub fn format_rfc3339_utc(epoch_secs: f64) -> String {
    let secs = if epoch_secs.is_finite() && epoch_secs >= 0.0 {
        epoch_secs.floor() as i64
    } else {
        0
    };
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let hour = rem / 3600;
    let minute = (rem % 3600) / 60;
    let second = rem % 60;

    // Howard Hinnant's civil-from-days algorithm (days since 1970-01-01).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365; // [0, 399]
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let d = doy - (153 * mp + 2) / 5 + 1; // [1, 31]
    let m = if mp < 10 { mp + 3 } else { mp - 9 }; // [1, 12]
    let year = y + i64::from(m <= 2);
    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}Z")
}

/// Case-insensitive SHA prefix match requiring at least 7 hex characters.
pub fn sha_prefix_matches(sha_a: &str, sha_b: &str) -> bool {
    let a = sha_a.trim();
    let b = sha_b.trim();
    let min_len = a.len().min(b.len());
    if min_len < 7 {
        return false;
    }
    if !a.bytes().all(|c| c.is_ascii_hexdigit()) || !b.bytes().all(|c| c.is_ascii_hexdigit()) {
        return false;
    }
    let a_low = a.to_ascii_lowercase();
    let b_low = b.to_ascii_lowercase();
    a_low.starts_with(&b_low) || b_low.starts_with(&a_low)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RecordedUpdateEvent {
    pub seq: u64,
    pub event_id: String,
    pub state: UpdateState,
    pub phase: String,
    pub status: String,
    pub component: Option<String>,
    pub progress_pct: Option<u8>,
    pub message: Option<String>,
    pub error_code: Option<String>,
    pub device_timestamp: Option<String>,
    pub received_at: f64,
    pub accepted: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct UpdateSession {
    pub update_id: String,
    pub update_generation: u64,
    pub last_seq: u64,
    #[serde(default)]
    pub seen_seqs: BTreeSet<u64>,
    pub state: UpdateState,
    pub phase: String,
    pub status: String,
    pub component: Option<String>,
    pub progress_pct: Option<u8>,
    pub downloaded_bytes: Option<u64>,
    pub total_bytes: Option<u64>,
    pub from_sha: Option<String>,
    pub to_sha: Option<String>,
    pub running_sha: Option<String>,
    pub source: String,
    pub trigger: String,
    pub message: Option<String>,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
    pub device_timestamp: Option<String>,
    pub started_at: f64,
    pub phase_started_at: f64,
    pub received_at: f64,
    #[serde(default)]
    pub exchange_succeeded: bool,
    #[serde(default)]
    pub inferred: bool,
    #[serde(default)]
    pub pre_stalled_state: Option<UpdateState>,
    #[serde(default)]
    pub stalled_from_states: Vec<UpdateState>,
    #[serde(default)]
    pub device_online: Option<bool>,
    #[serde(default)]
    pub device_name: Option<String>,
    #[serde(default)]
    pub events: Vec<RecordedUpdateEvent>,
}

impl UpdateSession {
    fn from_input(
        input: &UpdateEventInput,
        device_name: Option<String>,
        time: f64,
        accepted: bool,
    ) -> Self {
        let error_code = effective_error_code(input);
        let error_message = input.error.as_ref().map(|e| e.message.clone());
        let mut seen_seqs = BTreeSet::new();
        seen_seqs.insert(input.seq);
        let exchange_succeeded = input.phase == "exchange" && input.status == "succeeded";
        let recorded = RecordedUpdateEvent {
            seq: input.seq,
            event_id: input.event_id.clone(),
            state: input.derived_state,
            phase: input.phase.clone(),
            status: input.status.clone(),
            component: input.component.clone(),
            progress_pct: input.progress_pct,
            message: input.message.clone(),
            error_code: error_code.clone(),
            device_timestamp: input.timestamp.clone(),
            received_at: time,
            accepted,
        };
        Self {
            update_id: input.update_id.clone(),
            update_generation: input.update_generation,
            last_seq: input.seq,
            seen_seqs,
            state: input.derived_state,
            phase: input.phase.clone(),
            status: input.status.clone(),
            component: input.component.clone(),
            progress_pct: input.progress_pct,
            downloaded_bytes: input.downloaded_bytes,
            total_bytes: input.total_bytes,
            from_sha: input.from_sha.clone(),
            to_sha: input.to_sha.clone(),
            running_sha: input.running_sha.clone(),
            source: input.source.clone(),
            trigger: input.trigger.clone(),
            message: input.message.clone(),
            error_code,
            error_message,
            device_timestamp: input.timestamp.clone(),
            started_at: time,
            phase_started_at: time,
            received_at: time,
            exchange_succeeded,
            inferred: false,
            pre_stalled_state: None,
            stalled_from_states: Vec::new(),
            device_online: None,
            device_name,
            events: vec![recorded],
        }
    }

    fn record_event_if_unseen(&mut self, input: &UpdateEventInput, time: f64, accepted: bool) {
        if !self.seen_seqs.insert(input.seq) {
            return;
        }
        while self.seen_seqs.len() > MAX_SEEN_SEQS_PER_SESSION {
            if let Some(&first) = self.seen_seqs.iter().next() {
                self.seen_seqs.remove(&first);
            } else {
                break;
            }
        }
        self.events.push(RecordedUpdateEvent {
            seq: input.seq,
            event_id: input.event_id.clone(),
            state: input.derived_state,
            phase: input.phase.clone(),
            status: input.status.clone(),
            component: input.component.clone(),
            progress_pct: input.progress_pct,
            message: input.message.clone(),
            error_code: effective_error_code(input),
            device_timestamp: input.timestamp.clone(),
            received_at: time,
            accepted,
        });
        if self.events.len() > MAX_EVENTS_PER_SESSION {
            let excess = self.events.len() - MAX_EVENTS_PER_SESSION;
            self.events.drain(0..excess);
        }
    }

    pub fn ui_summary(&self) -> Value {
        json!({
            "update_id": self.update_id,
            "state": self.state,
            "phase": self.phase,
            "status": self.status,
            "component": self.component,
            "progress_pct": self.progress_pct,
            "downloaded_bytes": self.downloaded_bytes,
            "total_bytes": self.total_bytes,
            "from_sha": self.from_sha,
            "to_sha": self.to_sha,
            "running_sha": self.running_sha,
            "message": self.message,
            "error_code": self.error_code,
            "inferred": self.inferred,
            "received_at": self.received_at,
            "active": self.state.is_active(),
        })
    }
}

fn effective_error_code(input: &UpdateEventInput) -> Option<String> {
    if let Some(err) = &input.error {
        return Some(err.code.clone());
    }
    if input.phase == "rollback" && matches!(input.status.as_str(), "failed" | "rejected") {
        return Some("rollback_failed".to_owned());
    }
    None
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct HaDeliveredSnapshot {
    pub update_id: String,
    pub update_generation: u64,
    pub state: UpdateState,
    pub error_code: Option<String>,
    #[serde(default)]
    pub progress_pct: Option<u8>,
}

impl HaDeliveredSnapshot {
    fn matches_session_state(&self, session: &UpdateSession) -> bool {
        self.update_id == session.update_id
            && self.update_generation == session.update_generation
            && self.state == session.state
            && self.error_code == session.error_code
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct DeviceUpdateState {
    pub current: Option<UpdateSession>,
    #[serde(default)]
    pub history: Vec<UpdateSession>,
    #[serde(default)]
    pub rv_seq: u64,
    #[serde(default)]
    pub last_ha_delivered: Option<HaDeliveredSnapshot>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct UpdatesDiskState {
    pub schema_version: u32,
    pub devices: BTreeMap<String, DeviceUpdateState>,
}

impl Default for UpdatesDiskState {
    fn default() -> Self {
        Self {
            schema_version: 1,
            devices: BTreeMap::new(),
        }
    }
}

#[derive(Clone, Debug)]
struct PendingHaDelivery {
    catchup: bool,
    skipped_states: Vec<UpdateState>,
}

#[derive(Default)]
struct DeviceRuntime {
    burst_started_at: Option<f64>,
    burst_states: Vec<UpdateState>,
    immediate_pending: Option<PendingHaDelivery>,
    /// Preserves catchup metadata across a failed delivery until 30s redelivery succeeds.
    retry_catchup: Option<PendingHaDelivery>,
    last_ha_attempt_at: Option<f64>,
    last_ha_progress_sent: Option<(String, u64, f64, Option<u8>)>,
    last_disk_write_at: f64,
    last_disk_pct: Option<u8>,
}

pub struct Updates {
    path: PathBuf,
    state: RwLock<UpdatesDiskState>,
    runtime: Mutex<HashMap<String, DeviceRuntime>>,
    write_lock: Mutex<()>,
    dispatch_notify: Arc<Notify>,
}

impl Updates {
    pub async fn open(root: &Path) -> anyhow::Result<Self> {
        let diag_dir = root.join(".diagnostics");
        tokio::fs::create_dir_all(&diag_dir).await?;
        let path = diag_dir.join("updates.json");
        let state: UpdatesDiskState = if path.exists() {
            read_json(&path).await.unwrap_or_default()
        } else {
            UpdatesDiskState::default()
        };
        Ok(Self {
            path,
            state: RwLock::new(state),
            runtime: Mutex::new(HashMap::new()),
            write_lock: Mutex::new(()),
            dispatch_notify: Arc::new(Notify::new()),
        })
    }

    pub fn notifier(&self) -> Arc<Notify> {
        self.dispatch_notify.clone()
    }

    pub async fn persist_now(&self) -> std::io::Result<()> {
        let _guard = self.write_lock.lock().await;
        let snapshot = self.state.read().await.clone();
        atomic_json(&self.path, &snapshot).await
    }

    /// Ingest a validated update event from a paired device.
    /// Updates state, persists as required, and wakes the HA dispatcher without awaiting HA.
    pub async fn ingest_event(
        &self,
        device_id: &str,
        device_name: Option<&str>,
        input: UpdateEventInput,
    ) -> Result<Value> {
        self.ingest_event_at(device_id, device_name, input, now())
            .await
    }

    pub async fn ingest_event_at(
        &self,
        device_id: &str,
        device_name: Option<&str>,
        input: UpdateEventInput,
        time: f64,
    ) -> Result<Value> {
        let clean_name = device_name
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != device_id)
            .map(str::to_owned);

        enum Outcome {
            Ignored {
                reason: &'static str,
                current_update_id: String,
                last_seq: u64,
                should_persist: bool,
            },
            Accepted {
                update_id: String,
                state: UpdateState,
                seq: u64,
                should_persist: bool,
                notify_dispatcher: bool,
            },
        }

        let outcome = {
            let mut state = self.state.write().await;
            let mut rt_map = self.runtime.lock().await;
            let dev = state.devices.entry(device_id.to_owned()).or_default();
            let rt = rt_map.entry(device_id.to_owned()).or_default();

            match dev.current.as_mut() {
                None => {
                    let session = UpdateSession::from_input(&input, clean_name, time, true);
                    let new_state = session.state;
                    let uid = session.update_id.clone();
                    let seq = session.last_seq;
                    dev.current = Some(session);
                    let notify = schedule_ha_after_accept(
                        rt,
                        &uid,
                        input.update_generation,
                        new_state,
                        true,
                        input.progress_pct,
                        input.pending_after,
                        time,
                    );
                    rt.last_disk_write_at = time;
                    rt.last_disk_pct = input.progress_pct;
                    Outcome::Accepted {
                        update_id: uid,
                        state: new_state,
                        seq,
                        should_persist: true,
                        notify_dispatcher: notify,
                    }
                }
                Some(cur) if cur.update_id == input.update_id => {
                    if input.seq <= cur.last_seq {
                        let before_events = cur.events.len();
                        cur.record_event_if_unseen(&input, time, false);
                        let mutated = cur.events.len() != before_events;
                        Outcome::Ignored {
                            reason: "stale_or_duplicate_seq",
                            current_update_id: cur.update_id.clone(),
                            last_seq: cur.last_seq,
                            should_persist: mutated,
                        }
                    } else if cur.state == UpdateState::RolledBack
                        && cur.inferred
                        && input.derived_state == UpdateState::RolledBack
                    {
                        // Real rollback/succeeded arrived after heartbeat inference:
                        // clear `inferred` and update details without re-notifying HA.
                        cur.inferred = false;
                        cur.last_seq = input.seq;
                        cur.phase = input.phase.clone();
                        cur.status = input.status.clone();
                        if input.from_sha.is_some() {
                            cur.from_sha = input.from_sha.clone();
                        }
                        if input.to_sha.is_some() {
                            cur.to_sha = input.to_sha.clone();
                        }
                        if input.running_sha.is_some() {
                            cur.running_sha = input.running_sha.clone();
                        }
                        if input.message.is_some() {
                            cur.message = input.message.clone();
                        }
                        let new_err_code = effective_error_code(&input);
                        if new_err_code.is_some() {
                            cur.error_code = new_err_code.clone();
                        }
                        if let Some(err) = &input.error {
                            cur.error_message = Some(err.message.clone());
                        }
                        cur.device_timestamp = input.timestamp.clone();
                        cur.received_at = time;
                        if clean_name.is_some() {
                            cur.device_name = clean_name;
                        }
                        cur.record_event_if_unseen(&input, time, true);
                        // Keep last_ha_delivered aligned so 30s redelivery does not re-emit.
                        if let Some(delivered) = dev.last_ha_delivered.as_mut()
                            && delivered.update_id == cur.update_id
                            && delivered.update_generation == cur.update_generation
                            && delivered.state == UpdateState::RolledBack
                        {
                            delivered.error_code = cur.error_code.clone();
                        }
                        rt.last_disk_write_at = time;
                        Outcome::Accepted {
                            update_id: cur.update_id.clone(),
                            state: cur.state,
                            seq: cur.last_seq,
                            should_persist: true,
                            notify_dispatcher: false,
                        }
                    } else if !allow_same_session_transition(cur.state, input.derived_state) {
                        let before_events = cur.events.len();
                        cur.record_event_if_unseen(&input, time, false);
                        let mutated = cur.events.len() != before_events;
                        Outcome::Ignored {
                            reason: "terminal_state",
                            current_update_id: cur.update_id.clone(),
                            last_seq: cur.last_seq,
                            should_persist: mutated,
                        }
                    } else {
                        let prev_state = cur.state;
                        let prev_phase = cur.phase.clone();
                        let state_changed = prev_state != input.derived_state;
                        let phase_changed = prev_phase != input.phase;
                        cur.last_seq = input.seq;
                        cur.state = input.derived_state;
                        cur.phase = input.phase.clone();
                        cur.status = input.status.clone();
                        cur.component = input.component.clone();
                        cur.progress_pct = input.progress_pct;
                        cur.downloaded_bytes = input.downloaded_bytes;
                        cur.total_bytes = input.total_bytes;
                        if input.from_sha.is_some() {
                            cur.from_sha = input.from_sha.clone();
                        }
                        if input.to_sha.is_some() {
                            cur.to_sha = input.to_sha.clone();
                        }
                        if input.running_sha.is_some() {
                            cur.running_sha = input.running_sha.clone();
                        }
                        cur.source = input.source.clone();
                        cur.trigger = input.trigger.clone();
                        cur.message = input.message.clone();
                        cur.error_code = effective_error_code(&input);
                        cur.error_message = input.error.as_ref().map(|e| e.message.clone());
                        cur.device_timestamp = input.timestamp.clone();
                        cur.received_at = time;
                        if state_changed || phase_changed {
                            cur.phase_started_at = time;
                        }
                        if input.phase == "exchange" && input.status == "succeeded" {
                            cur.exchange_succeeded = true;
                        }
                        if prev_state == UpdateState::Stalled {
                            cur.pre_stalled_state = None;
                            cur.device_online = None;
                        }
                        if clean_name.is_some() {
                            cur.device_name = clean_name;
                        }
                        cur.record_event_if_unseen(&input, time, true);

                        let uid = cur.update_id.clone();
                        let generation = cur.update_generation;
                        let new_state = cur.state;
                        let seq = cur.last_seq;

                        let notify = schedule_ha_after_accept(
                            rt,
                            &uid,
                            generation,
                            new_state,
                            state_changed,
                            input.progress_pct,
                            input.pending_after,
                            time,
                        );

                        let should_persist = if state_changed || new_state.is_terminal() {
                            rt.last_disk_write_at = time;
                            rt.last_disk_pct = input.progress_pct;
                            true
                        } else if new_state == UpdateState::Downloading {
                            let elapsed = time - rt.last_disk_write_at;
                            let delta = pct_delta(rt.last_disk_pct, input.progress_pct);
                            if elapsed >= DISK_PROGRESS_MIN_INTERVAL_S
                                || delta >= DISK_PROGRESS_MIN_DELTA_PCT
                            {
                                rt.last_disk_write_at = time;
                                rt.last_disk_pct = input.progress_pct;
                                true
                            } else {
                                false
                            }
                        } else {
                            rt.last_disk_write_at = time;
                            rt.last_disk_pct = input.progress_pct;
                            true
                        };

                        Outcome::Accepted {
                            update_id: uid,
                            state: new_state,
                            seq,
                            should_persist,
                            notify_dispatcher: notify,
                        }
                    }
                }
                Some(_) => {
                    // Different update_id from current session.
                    let cur = dev.current.as_ref().unwrap();
                    let cur_uid = cur.update_id.clone();
                    let cur_gen = cur.update_generation;
                    let cur_last_seq = cur.last_seq;
                    let cur_terminal = cur.state.is_terminal();
                    let cur_quiet = (time - cur.received_at) > STALE_GENERATION_QUIET_S;

                    let accept_new_session: std::result::Result<(), &'static str> =
                        if input.update_generation > cur_gen {
                            Ok(())
                        } else if input.update_generation < cur_gen {
                            let seen_in_history =
                                dev.history.iter().any(|h| h.update_id == input.update_id);
                            if !seen_in_history && (cur_terminal || cur_quiet) {
                                Ok(())
                            } else {
                                Err("stale_generation")
                            }
                        } else {
                            // Same generation, different update_id.
                            let terminal_in_history = dev
                                .history
                                .iter()
                                .any(|h| h.update_id == input.update_id && h.state.is_terminal());
                            if terminal_in_history {
                                Err("stale_update_id")
                            } else if cur_terminal || cur_quiet {
                                Ok(())
                            } else {
                                Err("active_session_conflict")
                            }
                        };

                    match accept_new_session {
                        Ok(()) => {
                            if let Some(old) = dev.current.take() {
                                push_history(&mut dev.history, old);
                            }
                            // Reset burst state belonging to the previous session.
                            rt.burst_started_at = None;
                            rt.burst_states.clear();
                            rt.immediate_pending = None;
                            rt.retry_catchup = None;
                            rt.last_ha_progress_sent = None;

                            let session = UpdateSession::from_input(&input, clean_name, time, true);
                            let uid = session.update_id.clone();
                            let new_state = session.state;
                            let seq = session.last_seq;
                            dev.current = Some(session);

                            let notify = schedule_ha_after_accept(
                                rt,
                                &uid,
                                input.update_generation,
                                new_state,
                                true,
                                input.progress_pct,
                                input.pending_after,
                                time,
                            );
                            rt.last_disk_write_at = time;
                            rt.last_disk_pct = input.progress_pct;
                            Outcome::Accepted {
                                update_id: uid,
                                state: new_state,
                                seq,
                                should_persist: true,
                                notify_dispatcher: notify,
                            }
                        }
                        Err(reason) => {
                            let mutated =
                                record_ignored_other_session(&mut dev.history, &input, time);
                            Outcome::Ignored {
                                reason,
                                current_update_id: cur_uid,
                                last_seq: cur_last_seq,
                                should_persist: mutated,
                            }
                        }
                    }
                }
            }
        };

        match outcome {
            Outcome::Ignored {
                reason,
                current_update_id,
                last_seq,
                should_persist,
            } => {
                if should_persist {
                    self.persist_now().await?;
                }
                Ok(json!({
                    "ok": true,
                    "accepted": false,
                    "reason": reason,
                    "update_id": current_update_id,
                    "last_seq": last_seq,
                }))
            }
            Outcome::Accepted {
                update_id,
                state,
                seq,
                should_persist,
                notify_dispatcher,
            } => {
                if should_persist {
                    self.persist_now().await?;
                }
                if notify_dispatcher {
                    self.dispatch_notify.notify_one();
                }
                Ok(json!({
                    "ok": true,
                    "accepted": true,
                    "update_id": update_id,
                    "state": state,
                    "seq": seq,
                    "received_at": time,
                }))
            }
        }
    }

    /// Infer rollback when a heartbeat reports `from_sha` after `exchange/succeeded`.
    /// Never infers during `rebooting` or earlier phases.
    pub async fn on_heartbeat(
        &self,
        device_id: &str,
        device_name: Option<&str>,
        commit: &str,
        time: f64,
    ) -> std::io::Result<bool> {
        let commit_trimmed = commit.trim();
        if commit_trimmed.len() < 7 || !commit_trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Ok(false);
        }
        let clean_name = device_name
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != device_id)
            .map(str::to_owned);

        let inferred_now = {
            let mut state = self.state.write().await;
            let mut rt_map = self.runtime.lock().await;
            let Some(dev) = state.devices.get_mut(device_id) else {
                return Ok(false);
            };
            let Some(cur) = dev.current.as_mut() else {
                return Ok(false);
            };
            if !cur.exchange_succeeded {
                return Ok(false);
            }
            let eligible_state = match cur.state {
                UpdateState::Swapping | UpdateState::Stabilizing => true,
                UpdateState::Stalled => matches!(
                    cur.pre_stalled_state,
                    Some(UpdateState::Swapping | UpdateState::Stabilizing)
                ),
                _ => false,
            };
            if !eligible_state {
                return Ok(false);
            }
            let Some(from_sha) = cur.from_sha.as_deref() else {
                return Ok(false);
            };
            if !sha_prefix_matches(from_sha, commit_trimmed) {
                return Ok(false);
            }
            if cur
                .to_sha
                .as_deref()
                .is_some_and(|to_sha| sha_prefix_matches(to_sha, commit_trimmed))
            {
                return Ok(false);
            }

            cur.state = UpdateState::RolledBack;
            cur.phase = "rollback".to_owned();
            cur.status = "succeeded".to_owned();
            cur.inferred = true;
            cur.running_sha = Some(commit_trimmed.to_ascii_lowercase());
            cur.pre_stalled_state = None;
            cur.device_online = Some(true);
            cur.phase_started_at = time;
            cur.received_at = time;
            cur.message = Some("이전 버전으로 복귀 확인 (하트비트)".to_owned());
            if clean_name.is_some() {
                cur.device_name = clean_name;
            }

            let rt = rt_map.entry(device_id.to_owned()).or_default();
            rt.burst_started_at = None;
            rt.burst_states.clear();
            rt.immediate_pending = Some(PendingHaDelivery {
                catchup: false,
                skipped_states: Vec::new(),
            });
            rt.last_disk_write_at = time;
            true
        };

        if inferred_now {
            self.persist_now().await?;
            self.dispatch_notify.notify_one();
        }
        Ok(inferred_now)
    }

    /// Single server-side timeout watchdog (`App::background()` 10s loop).
    /// Transitions stalled sessions once per `(update_id, prior_state)` and notifies HA.
    pub async fn check_timeouts(
        &self,
        diagnostics: &Diagnostics,
        time: f64,
    ) -> std::io::Result<usize> {
        let heartbeats = diagnostics.heartbeats_snapshot().await;
        let mut transitioned = 0usize;

        {
            let mut state = self.state.write().await;
            let mut rt_map = self.runtime.lock().await;
            for (device_id, dev) in &mut state.devices {
                let Some(cur) = dev.current.as_mut() else {
                    continue;
                };
                let prior_state = cur.state;
                let Some(limit_s) = prior_state.timeout_secs() else {
                    continue;
                };
                if (time - cur.received_at) < limit_s {
                    continue;
                }
                if cur.stalled_from_states.contains(&prior_state) {
                    continue;
                }

                let hb = heartbeats.get(device_id);
                let online = hb.is_some_and(|h| h.is_online(time));
                let hb_commit = hb
                    .map(|h| h.commit.trim())
                    .filter(|c| !c.is_empty())
                    .map(str::to_ascii_lowercase);

                cur.stalled_from_states.push(prior_state);
                cur.pre_stalled_state = Some(prior_state);
                cur.state = UpdateState::Stalled;
                cur.phase_started_at = time;
                cur.device_online = Some(online);
                if let Some(ref c) = hb_commit {
                    cur.running_sha = Some(c.clone());
                }
                let short_commit = cur
                    .running_sha
                    .as_deref()
                    .map(|c| c.chars().take(7).collect::<String>());
                let online_text = if online { "온라인" } else { "오프라인" };
                cur.message = Some(match short_commit {
                    Some(c) => format!("응답 없음 · 기기 {online_text} · {c}"),
                    None => format!("응답 없음 · 기기 {online_text}"),
                });

                let rt = rt_map.entry(device_id.clone()).or_default();
                rt.burst_started_at = None;
                rt.burst_states.clear();
                rt.immediate_pending = Some(PendingHaDelivery {
                    catchup: false,
                    skipped_states: Vec::new(),
                });
                rt.last_disk_write_at = time;
                transitioned += 1;
            }
        }

        if transitioned > 0 {
            self.persist_now().await?;
            self.dispatch_notify.notify_one();
        }
        Ok(transitioned)
    }

    /// Enqueues 30-second redeliveries for any device whose current state differs from
    /// `last_ha_delivered` (ignoring progress-only differences).
    pub async fn enqueue_redeliveries(&self, time: f64) -> usize {
        let mut queued = 0usize;
        {
            let state = self.state.read().await;
            let mut rt_map = self.runtime.lock().await;
            for (device_id, dev) in &state.devices {
                let Some(cur) = dev.current.as_ref() else {
                    continue;
                };
                if dev
                    .last_ha_delivered
                    .as_ref()
                    .is_some_and(|delivered| delivered.matches_session_state(cur))
                {
                    continue;
                }
                let rt = rt_map.entry(device_id.clone()).or_default();
                if rt.burst_started_at.is_some() || rt.immediate_pending.is_some() {
                    continue;
                }
                if rt
                    .last_ha_attempt_at
                    .is_some_and(|last| (time - last) < HA_REDELIVERY_INTERVAL_S)
                {
                    continue;
                }
                let pending = rt.retry_catchup.clone().unwrap_or(PendingHaDelivery {
                    catchup: false,
                    skipped_states: Vec::new(),
                });
                rt.immediate_pending = Some(pending);
                queued += 1;
            }
        }
        if queued > 0 {
            self.dispatch_notify.notify_one();
        }
        queued
    }

    /// Earliest epoch timestamp when an open `pending_after > 0` burst expires.
    pub async fn next_burst_deadline(&self) -> Option<f64> {
        let rt_map = self.runtime.lock().await;
        rt_map
            .values()
            .filter_map(|rt| rt.burst_started_at.map(|s| s + BURST_COALESCE_MAX_WAIT_S))
            .min_by(f64::total_cmp)
    }

    /// Drains all due HA deliveries (including expired `pending_after` bursts) and sends them
    /// via `HaEventClient`. Never holds internal locks across HTTP I/O.
    pub async fn dispatch_due(&self, ha: &HaEventClient, time: f64) -> usize {
        let mut to_send: Vec<(
            String,
            HaUpdateEvent,
            PendingHaDelivery,
            HaDeliveredSnapshot,
        )> = Vec::new();

        {
            let mut state = self.state.write().await;
            let mut rt_map = self.runtime.lock().await;
            for (device_id, dev) in &mut state.devices {
                let Some(cur) = dev.current.as_ref() else {
                    continue;
                };
                let rt = rt_map.entry(device_id.clone()).or_default();

                // Flush expired pending_after burst hold.
                if let Some(started) = rt.burst_started_at
                    && (time - started) >= BURST_COALESCE_MAX_WAIT_S
                {
                    let skipped = skipped_states_excluding(&rt.burst_states, cur.state);
                    let catchup = !skipped.is_empty();
                    rt.burst_started_at = None;
                    rt.burst_states.clear();
                    rt.immediate_pending = Some(PendingHaDelivery {
                        catchup,
                        skipped_states: skipped,
                    });
                }

                let Some(pending) = rt.immediate_pending.take() else {
                    continue;
                };

                if !ha.is_configured() {
                    // Local dev / no SUPERVISOR_TOKEN: skip cleanly without mutating rv_seq.
                    rt.last_ha_attempt_at = Some(time);
                    continue;
                }

                dev.rv_seq = dev.rv_seq.saturating_add(1);
                rt.last_ha_attempt_at = Some(time);
                if cur.state == UpdateState::Downloading {
                    rt.last_ha_progress_sent = Some((
                        cur.update_id.clone(),
                        cur.update_generation,
                        time,
                        cur.progress_pct,
                    ));
                }

                let short_id: String = device_id.chars().take(8).collect();
                let dev_name = cur
                    .device_name
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .unwrap_or_else(|| short_id.clone());

                let event = HaUpdateEvent {
                    device_id: short_id,
                    device_name: dev_name,
                    update_id: cur.update_id.clone(),
                    update_generation: cur.update_generation,
                    rv_seq: dev.rv_seq,
                    state: cur.state,
                    phase: cur.phase.clone(),
                    status: cur.status.clone(),
                    component: cur.component.clone(),
                    progress_pct: cur.progress_pct,
                    from_sha: cur.from_sha.clone(),
                    to_sha: cur.to_sha.clone(),
                    running_sha: cur.running_sha.clone(),
                    source: cur.source.clone(),
                    trigger: cur.trigger.clone(),
                    message: cur.message.clone(),
                    error_code: cur.error_code.clone(),
                    inferred: cur.inferred,
                    catchup: pending.catchup,
                    skipped_states: pending.skipped_states.clone(),
                    phase_started_at: format_rfc3339_utc(cur.phase_started_at),
                    received_at: format_rfc3339_utc(cur.received_at),
                    device_online: cur.device_online,
                };
                let snap = HaDeliveredSnapshot {
                    update_id: cur.update_id.clone(),
                    update_generation: cur.update_generation,
                    state: cur.state,
                    error_code: cur.error_code.clone(),
                    progress_pct: cur.progress_pct,
                };
                to_send.push((device_id.clone(), event, pending, snap));
            }
        }

        let mut delivered_count = 0usize;
        let mut need_persist = false;
        for (device_id, event, pending, snap) in to_send {
            match ha.publish(&event).await {
                DeliveryOutcome::Delivered => {
                    delivered_count += 1;
                    let mut state = self.state.write().await;
                    let mut rt_map = self.runtime.lock().await;
                    if let Some(dev) = state.devices.get_mut(&device_id) {
                        dev.last_ha_delivered = Some(snap);
                    }
                    if let Some(rt) = rt_map.get_mut(&device_id) {
                        rt.retry_catchup = None;
                    }
                    need_persist = true;
                }
                DeliveryOutcome::Failed => {
                    let mut rt_map = self.runtime.lock().await;
                    if let Some(rt) = rt_map.get_mut(&device_id)
                        && pending.catchup
                    {
                        rt.retry_catchup = Some(pending);
                    }
                    // Persist incremented rv_seq so monotonicity holds across restarts.
                    need_persist = true;
                }
                DeliveryOutcome::SkippedNoToken => {}
            }
        }

        if need_persist && self.persist_now().await.is_err() {
            tracing::warn!("updates_persist_after_ha_delivery_failed");
        }
        delivered_count
    }

    pub async fn device_summaries(&self) -> BTreeMap<String, Value> {
        let state = self.state.read().await;
        state
            .devices
            .iter()
            .filter_map(|(id, dev)| {
                dev.current
                    .as_ref()
                    .map(|cur| (id.clone(), cur.ui_summary()))
            })
            .collect()
    }

    pub async fn active_summaries(&self) -> BTreeMap<String, Value> {
        let state = self.state.read().await;
        state
            .devices
            .iter()
            .filter_map(|(id, dev)| {
                let cur = dev.current.as_ref()?;
                if !cur.state.is_active() {
                    return None;
                }
                Some((
                    id.clone(),
                    json!({
                        "update_id": cur.update_id,
                        "state": cur.state,
                        "component": cur.component,
                        "progress_pct": cur.progress_pct,
                        "message": cur.message,
                        "received_at": cur.received_at,
                        "active": true,
                    }),
                ))
            })
            .collect()
    }

    pub async fn diagnostics_snapshot(&self, device_id: Option<&str>, limit: usize) -> Value {
        let cap = limit.clamp(1, 100);
        let state = self.state.read().await;
        let devices: Vec<Value> = state
            .devices
            .iter()
            .filter(|(id, _)| device_id.is_none_or(|wanted| id.as_str() == wanted))
            .map(|(id, dev)| {
                let history: Vec<&UpdateSession> = dev.history.iter().take(cap).collect();
                json!({
                    "device_id": id,
                    "rv_seq": dev.rv_seq,
                    "current": dev.current,
                    "history": history,
                    "last_ha_delivered": dev.last_ha_delivered,
                })
            })
            .collect();
        json!({ "devices": devices })
    }

    pub async fn remove_device(&self, device_id: &str) -> std::io::Result<()> {
        let removed = {
            let mut state = self.state.write().await;
            let mut rt_map = self.runtime.lock().await;
            rt_map.remove(device_id);
            state.devices.remove(device_id).is_some()
        };
        if removed {
            self.persist_now().await?;
        }
        Ok(())
    }
}

fn allow_same_session_transition(from: UpdateState, to: UpdateState) -> bool {
    match from {
        UpdateState::Completed | UpdateState::RolledBack => false,
        UpdateState::Failed => to == UpdateState::RolledBack,
        UpdateState::Stalled => true,
        _ => true,
    }
}

fn push_history(history: &mut Vec<UpdateSession>, session: UpdateSession) {
    history.retain(|h| h.update_id != session.update_id);
    history.insert(0, session);
    if history.len() > MAX_HISTORY_PER_DEVICE {
        history.truncate(MAX_HISTORY_PER_DEVICE);
    }
}

fn record_ignored_other_session(
    history: &mut Vec<UpdateSession>,
    input: &UpdateEventInput,
    time: f64,
) -> bool {
    if let Some(existing) = history.iter_mut().find(|h| h.update_id == input.update_id) {
        let before = existing.events.len();
        existing.record_event_if_unseen(input, time, false);
        return existing.events.len() != before;
    }
    let session = UpdateSession::from_input(input, None, time, false);
    push_history(history, session);
    true
}

fn pct_delta(prev: Option<u8>, next: Option<u8>) -> u8 {
    match (prev, next) {
        (Some(a), Some(b)) => a.abs_diff(b),
        (None, Some(b)) => b,
        (Some(a), None) => a,
        (None, None) => 0,
    }
}

fn skipped_states_excluding(states: &[UpdateState], current: UpdateState) -> Vec<UpdateState> {
    let mut out = Vec::new();
    for &s in states {
        if s != current && !out.contains(&s) {
            out.push(s);
        }
    }
    out
}

#[allow(clippy::too_many_arguments)]
fn schedule_ha_after_accept(
    rt: &mut DeviceRuntime,
    update_id: &str,
    update_generation: u64,
    new_state: UpdateState,
    state_changed: bool,
    progress_pct: Option<u8>,
    pending_after: u32,
    time: f64,
) -> bool {
    if pending_after > 0 {
        let started = *rt.burst_started_at.get_or_insert(time);
        if !rt.burst_states.contains(&new_state) {
            rt.burst_states.push(new_state);
        }
        rt.immediate_pending = None;
        if (time - started) >= BURST_COALESCE_MAX_WAIT_S {
            let skipped = skipped_states_excluding(&rt.burst_states, new_state);
            let catchup = !skipped.is_empty();
            rt.burst_started_at = None;
            rt.burst_states.clear();
            rt.immediate_pending = Some(PendingHaDelivery {
                catchup,
                skipped_states: skipped,
            });
        }
        return true;
    }

    // pending_after == 0: if a burst was being held, flush it now.
    if rt.burst_started_at.is_some() {
        let skipped = skipped_states_excluding(&rt.burst_states, new_state);
        let catchup = !skipped.is_empty();
        rt.burst_started_at = None;
        rt.burst_states.clear();
        rt.immediate_pending = Some(PendingHaDelivery {
            catchup,
            skipped_states: skipped,
        });
        return true;
    }

    // Immediate send on state change or terminal state.
    if state_changed || new_state.is_terminal() {
        rt.immediate_pending = Some(PendingHaDelivery {
            catchup: false,
            skipped_states: Vec::new(),
        });
        return true;
    }

    // Same-state progress throttling for downloading.
    if new_state == UpdateState::Downloading {
        let should_send = match &rt.last_ha_progress_sent {
            Some((uid, generation, last_at, last_pct))
                if uid == update_id && *generation == update_generation =>
            {
                if *last_pct == progress_pct {
                    false
                } else {
                    let elapsed = time - *last_at;
                    let delta = pct_delta(*last_pct, progress_pct);
                    (elapsed >= HA_PROGRESS_MIN_INTERVAL_S && delta >= HA_PROGRESS_MIN_DELTA_PCT)
                        || elapsed >= HA_PROGRESS_FORCE_INTERVAL_S
                }
            }
            _ => true,
        };
        if should_send {
            rt.immediate_pending = Some(PendingHaDelivery {
                catchup: false,
                skipped_states: Vec::new(),
            });
            return true;
        }
        return false;
    }

    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rfc3339_format_and_validation() {
        assert_eq!(format_rfc3339_utc(0.0), "1970-01-01T00:00:00Z");
        assert_eq!(format_rfc3339_utc(1_796_207_700.0), "2026-12-02T10:35:00Z");
        assert_eq!(format_rfc3339_utc(1_709_164_800.0), "2024-02-29T00:00:00Z");

        for ok in [
            "2026-12-02T10:35:00Z",
            "2026-12-02T10:35:00.123456Z",
            "2026-12-02T19:35:00+09:00",
            "2024-02-29T23:59:59-05:30",
        ] {
            assert!(valid_rfc3339(ok), "expected valid: {ok}");
        }
        for bad in [
            "",
            "2026-12-02",
            "2026-13-02T10:35:00Z",
            "2025-02-29T10:35:00Z",
            "2026-12-02T25:00:00Z",
            "2026-12-02T10:35:00",
            "2026-12-02T10:35:00+25:00",
            "2026-12-02T10:35:00.Z",
            "not-a-timestamp",
        ] {
            assert!(!valid_rfc3339(bad), "expected invalid: {bad}");
        }
    }

    #[test]
    fn sha_prefix_matching_rules() {
        let full = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
        assert!(sha_prefix_matches(full, "A1B2C3D"));
        assert!(sha_prefix_matches(full, "a1b2c3d4e5"));
        assert!(sha_prefix_matches(full, full));
        assert!(!sha_prefix_matches(full, "a1b2c3")); // < 7 chars
        assert!(!sha_prefix_matches(full, "fffffff"));
        assert!(!sha_prefix_matches(full, "a1b2c3g")); // non-hex
    }

    #[test]
    fn state_derivation_table() {
        assert_eq!(
            derive_state("prepare", "running"),
            Some(UpdateState::Preparing)
        );
        assert_eq!(
            derive_state("waiting_network", "running"),
            Some(UpdateState::WaitingNetwork)
        );
        assert_eq!(
            derive_state("download", "running"),
            Some(UpdateState::Downloading)
        );
        assert_eq!(
            derive_state("verify", "running"),
            Some(UpdateState::Verifying)
        );
        assert_eq!(
            derive_state("prepared", "succeeded"),
            Some(UpdateState::Ready)
        );
        assert_eq!(
            derive_state("exchange", "deferred"),
            Some(UpdateState::Ready)
        );
        assert_eq!(
            derive_state("reboot", "requested"),
            Some(UpdateState::Rebooting)
        );
        assert_eq!(
            derive_state("exchange", "running"),
            Some(UpdateState::Swapping)
        );
        assert_eq!(
            derive_state("exchange", "succeeded"),
            Some(UpdateState::Swapping)
        );
        assert_eq!(
            derive_state("stabilize", "running"),
            Some(UpdateState::Stabilizing)
        );
        assert_eq!(
            derive_state("stabilize", "succeeded"),
            Some(UpdateState::Completed)
        );
        assert_eq!(
            derive_state("download", "failed"),
            Some(UpdateState::Failed)
        );
        assert_eq!(
            derive_state("exchange", "rejected"),
            Some(UpdateState::Failed)
        );
        assert_eq!(
            derive_state("rollback", "running"),
            Some(UpdateState::RollingBack)
        );
        assert_eq!(
            derive_state("rollback", "succeeded"),
            Some(UpdateState::RolledBack)
        );
        assert_eq!(
            derive_state("rollback", "failed"),
            Some(UpdateState::Failed)
        );
        assert_eq!(derive_state("download", "succeeded"), None);
        assert_eq!(derive_state("reboot", "running"), None);
        assert_eq!(derive_state("prepared", "running"), None);
    }
}
