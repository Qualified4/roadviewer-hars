//! Non-blocking Home Assistant Core event publisher for `roadviewer_openpilot_update`.
//!
//! Calls `POST {base}/core/api/events/roadviewer_openpilot_update` using
//! `Authorization: Bearer <SUPERVISOR_TOKEN>`. When `SUPERVISOR_TOKEN` is absent
//! (local development or non-Supervisor environments), deliveries are skipped
//! without error spam.

use crate::updates::UpdateState;
use serde::{Deserialize, Serialize};
use std::time::Duration;

pub const HA_EVENT_TYPE: &str = "roadviewer_openpilot_update";
const DEFAULT_SUPERVISOR_BASE: &str = "http://supervisor";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(2);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct HaUpdateEvent {
    pub device_id: String,
    pub device_name: String,
    pub update_id: String,
    pub update_generation: u64,
    pub rv_seq: u64,
    pub state: UpdateState,
    pub phase: String,
    pub status: String,
    pub component: Option<String>,
    pub progress_pct: Option<u8>,
    pub from_sha: Option<String>,
    pub to_sha: Option<String>,
    pub running_sha: Option<String>,
    pub source: String,
    pub trigger: String,
    pub message: Option<String>,
    pub error_code: Option<String>,
    pub inferred: bool,
    pub catchup: bool,
    pub skipped_states: Vec<UpdateState>,
    pub phase_started_at: String,
    pub received_at: String,
    pub device_online: Option<bool>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DeliveryOutcome {
    Delivered,
    SkippedNoToken,
    Failed,
}

#[derive(Clone)]
pub struct HaEventClient {
    base: String,
    token: Option<String>,
    http: reqwest::Client,
}

impl HaEventClient {
    pub fn new(base: impl Into<String>, token: Option<String>) -> Self {
        let base = base.into().trim_end_matches('/').to_owned();
        let token = token.and_then(|t| {
            let trimmed = t.trim().to_owned();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed)
            }
        });
        let http = reqwest::Client::builder()
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(REQUEST_TIMEOUT)
            .no_proxy()
            .build()
            .expect("reqwest client builder");
        Self { base, token, http }
    }

    pub fn from_env() -> Self {
        Self::new(
            DEFAULT_SUPERVISOR_BASE,
            std::env::var("SUPERVISOR_TOKEN").ok(),
        )
    }

    pub fn is_configured(&self) -> bool {
        self.token.is_some()
    }

    pub async fn publish(&self, event: &HaUpdateEvent) -> DeliveryOutcome {
        let Some(token) = self.token.as_deref() else {
            return DeliveryOutcome::SkippedNoToken;
        };
        let url = format!("{}/core/api/events/{HA_EVENT_TYPE}", self.base);
        let Ok(body) = serde_json::to_vec(event) else {
            tracing::warn!(
                device_id = %event.device_id,
                update_id = %event.update_id,
                "ha_event_serialize_failed"
            );
            return DeliveryOutcome::Failed;
        };
        let result = self
            .http
            .post(&url)
            .header("authorization", format!("Bearer {token}"))
            .header("content-type", "application/json")
            .body(body)
            .send()
            .await;
        match result {
            Ok(resp) if resp.status().is_success() => {
                tracing::debug!(
                    device_id = %event.device_id,
                    update_id = %event.update_id,
                    state = %event.state.as_str(),
                    rv_seq = event.rv_seq,
                    "ha_event_delivered"
                );
                DeliveryOutcome::Delivered
            }
            Ok(resp) => {
                tracing::warn!(
                    device_id = %event.device_id,
                    update_id = %event.update_id,
                    state = %event.state.as_str(),
                    status = resp.status().as_u16(),
                    "ha_event_rejected"
                );
                DeliveryOutcome::Failed
            }
            Err(err) => {
                tracing::warn!(
                    device_id = %event.device_id,
                    update_id = %event.update_id,
                    state = %event.state.as_str(),
                    timeout = err.is_timeout(),
                    connect = err.is_connect(),
                    "ha_event_delivery_failed"
                );
                DeliveryOutcome::Failed
            }
        }
    }
}
