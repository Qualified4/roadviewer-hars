//! A PUT keeps its transfer slot until the body finishes or its idle/total deadline expires.
use crate::error::{ApiError, Result, bad};
use axum::{
    body::{Body, Bytes, HttpBody},
    http::StatusCode,
};
use http_body_util::BodyExt;
use std::time::Duration;
use tokio::time::{Instant, timeout_at};

pub struct ChunkBody {
    body: Body,
    remaining: Option<u64>,
    idle: Duration,
    deadline: Instant,
}

impl ChunkBody {
    pub fn new(body: Body, idle: Duration, total: Duration) -> Self {
        Self {
            remaining: body.size_hint().exact(),
            body,
            idle,
            deadline: Instant::now() + total,
        }
    }

    pub fn length(&self) -> Option<u64> {
        self.remaining
    }

    pub async fn next(&mut self) -> Result<Option<Bytes>> {
        loop {
            if Instant::now() >= self.deadline {
                return Err(ApiError(StatusCode::SERVICE_UNAVAILABLE, "upload_busy"));
            }
            let frame = timeout_at(
                self.deadline.min(Instant::now() + self.idle),
                self.body.frame(),
            )
            .await
            .map_err(|_| ApiError(StatusCode::SERVICE_UNAVAILABLE, "upload_busy"))?;
            let Some(frame) = frame else {
                if self.remaining.is_some_and(|n| n != 0) {
                    return Err(bad("invalid_chunk"));
                }
                return Ok(None);
            };
            if let Ok(data) = frame.map_err(|_| bad("invalid_chunk"))?.into_data() {
                if let Some(left) = &mut self.remaining {
                    *left = left
                        .checked_sub(data.len() as u64)
                        .ok_or_else(|| bad("invalid_chunk"))?;
                }
                return Ok(Some(data));
            }
        }
    }

    /// Unknown-length requests must pass the route limit before a prefix can become resumable.
    pub async fn collect_limited(&mut self, max: usize) -> Result<Bytes> {
        let mut bytes = Vec::with_capacity(self.length().unwrap_or(0).min(max as u64) as usize);
        while let Some(frame) = self.next().await? {
            if frame.len() > max - bytes.len() {
                return Err(ApiError(StatusCode::PAYLOAD_TOO_LARGE, "request_too_large"));
            }
            bytes.extend_from_slice(&frame);
        }
        Ok(bytes.into())
    }
}
