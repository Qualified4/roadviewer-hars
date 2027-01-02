//! Data-only conversion: the replay data, telemetry and track of a published recording made again
//! from its original log. Its videos are neither read nor written.
//!
//! The recording stays `ready` and plays throughout. The new data becomes a new NAS generation next
//! to the published one, with the videos linked from it; the save of `meta.json` that names it is
//! the switch. `meta["reparse"]` holds the pending job and the outcome of recent requests:
//! `{"job": {"state", "requests", "queued_at", "retries", "generation"?, "retry_at"?},
//!   "results": [{"request", "outcome", "code"?, "at"}]}`.
use crate::{
    archive::index,
    convert,
    error::{ApiError, Result, bad, conflict, missing},
    fault,
    http::App,
    jobs::{self, Jobs, Supervised},
    listing,
    media_read::{LogInput, log_input},
    prepared::{self, NasLocation, Retired},
    store::{Store, atomic_json, id, now, read_json, valid_id},
};
use axum::{
    Json,
    body::Bytes,
    extract::{Path as Segment, State},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    io::ErrorKind,
    path::Path,
    sync::{
        Arc, Mutex, PoisonError,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::{sync::Notify, time::Instant};

const JOURNAL: &str = ".conversion.json";
/// Recordings one request may name; the page sends more in parts.
const MAX_IDS: usize = 500;
const MAX_REQUESTS: usize = 16;
/// Every request that waited for one job finds its outcome.
const KEPT_RESULTS: usize = MAX_REQUESTS;
const TIMEOUT: u64 = 600;
const BACKOFF: Duration = Duration::from_secs(60);
/// A request that read the replaced location may still be opening its files.
const REPLACED_GRACE: f64 = 60.;
/// A copy given up on a stalled share may still be finishing.
const ABANDONED_GRACE: f64 = 600.;
const SWEEP: Duration = Duration::from_secs(5);

/// What the scheduler knows beyond the recordings' own metadata.
#[derive(Default)]
pub struct Queue {
    /// Recordings whose publication journal could not be closed.
    unsettled: Mutex<BTreeSet<String>>,
    /// Recordings with replaced generations left to remove.
    retired: Mutex<BTreeSet<String>>,
    /// Storage that did not answer, until when it is left alone.
    backoff: Mutex<BTreeMap<String, Instant>>,
    swept: Mutex<Option<Instant>>,
    sweeping: AtomicBool,
}
fn locked<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}
impl Queue {
    pub(crate) fn unsettled(&self, record: &str) -> bool {
        locked(&self.unsettled).contains(record)
    }
    fn backed_off(&self, key: &str) -> bool {
        locked(&self.backoff)
            .get(key)
            .is_some_and(|until| *until > Instant::now())
    }
    /// Why recordings are kept waiting, for the page: `archive`, `space` or `prepared`.
    pub(crate) fn waiting(&self) -> Option<String> {
        let now = Instant::now();
        locked(&self.backoff)
            .iter()
            .find(|(_, until)| **until > now)
            .map(|(key, _)| key.split(':').next().unwrap_or_default().to_owned())
    }
}

fn job(meta: &Value) -> Option<&Value> {
    meta["reparse"].get("job").filter(|j| j.is_object())
}
/// Whether a data-only conversion of this recording has started and not ended.
pub fn running(meta: &Value) -> bool {
    job(meta).is_some_and(|j| j["state"] == "running")
}
fn has_request(job: &Value, request: &str) -> bool {
    job["requests"]
        .as_array()
        .is_some_and(|r| r.iter().any(|v| v == request))
}
fn has_result(meta: &Value, request: &str) -> bool {
    meta["reparse"]["results"]
        .as_array()
        .is_some_and(|r| r.iter().any(|v| v["request"] == request))
}
fn add_result(meta: &mut Value, request: &Value, outcome: &str, code: Option<&str>) {
    let mut results = meta["reparse"]["results"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let mut result = json!({"request":request,"outcome":outcome,"at":now()});
    if let Some(code) = code {
        result["code"] = json!(code);
    }
    results.push(result);
    let excess = results.len().saturating_sub(KEPT_RESULTS);
    results.drain(..excess);
    meta["reparse"]["results"] = json!(results);
}
/// Ends the job for every request that waits for it.
fn complete(meta: &mut Value, outcome: &str, code: Option<&str>) {
    let Some(requests) = job(meta).map(|j| j["requests"].clone()) else {
        return;
    };
    for request in requests.as_array().into_iter().flatten() {
        add_result(meta, request, outcome, code);
    }
    if let Some(reparse) = meta["reparse"].as_object_mut() {
        reparse.remove("job");
    }
}
/// Drops the job because something else decides this recording's data now.
pub fn supersede(meta: &mut Value) {
    complete(meta, "cancelled", Some("superseded"));
}
/// Ends a waiting job because the published result now lives in the add-on's own storage.
pub(crate) fn refuse_local(meta: &mut Value) {
    complete(meta, "failed", Some("reparse_local_unsupported"));
}

/// The state the list shows: the job, else the last failure, and what became of each request.
pub fn public(meta: &Value) -> Option<Value> {
    let results = meta["reparse"]["results"].as_array();
    let mut out = match (job(meta), results.and_then(|r| r.last())) {
        (Some(job), _) => json!({"state":job["state"],"requests":job["requests"]}),
        (None, Some(last)) if last["outcome"] == "failed" => {
            json!({"state":"failed","code":last["code"]})
        }
        (None, Some(_)) => json!({}),
        (None, None) => return None,
    };
    if let Some(results) = results {
        out["results"] = results
            .iter()
            .filter_map(|r| Some((r["request"].as_str()?.to_owned(), r["outcome"].clone())))
            .collect();
    }
    Some(out)
}

/// Why the data of this recording cannot be made again, from the index alone. Whether an archived
/// log is really there shows only when the job reads it.
fn refusal(meta: &Value, folder: &Path) -> Option<&'static str> {
    if meta["status"] != "ready" || meta["prepared_stale"] == true {
        return Some("reparse_not_ready");
    }
    // A local `prepared/` has one fixed path: it cannot be switched together with `meta.json`.
    match prepared::location(meta) {
        Ok(Some(_)) => {}
        _ => return Some("reparse_local_unsupported"),
    }
    let present = match listing::location(meta, "rlog.zst") {
        "nas" | "gdrive" => true,
        "local" => folder.join("rlog.zst").is_file() || index::remote(meta, "rlog.zst").is_some(),
        _ => false,
    };
    (!present).then_some("reparse_log_missing")
}

#[derive(PartialEq, Eq)]
enum Enqueued {
    Queued,
    Joined,
}
async fn enqueue(
    app: &App,
    record: &str,
    request: &str,
) -> std::result::Result<(Enqueued, Value), &'static str> {
    let lock = app.store.record_lock(record).await;
    let Ok(_guard) = tokio::time::timeout(prepared::PROBE, lock.lock()).await else {
        return Err("reparse_busy");
    };
    let (Ok(folder), Ok(mut meta)) = (app.store.folder(record).await, app.store.meta(record).await)
    else {
        return Err("not_found");
    };
    // The same request again, sent after a lost answer, changes nothing.
    if has_result(&meta, request) {
        return Ok((Enqueued::Joined, meta));
    }
    if let Some(reason) = refusal(&meta, &folder) {
        return Err(reason);
    }
    let outcome = if let Some(job) = job(&meta) {
        if has_request(job, request) {
            return Ok((Enqueued::Joined, meta));
        }
        let mut requests = job["requests"].as_array().cloned().unwrap_or_default();
        if requests.len() >= MAX_REQUESTS {
            return Err("reparse_busy");
        }
        requests.push(json!(request));
        meta["reparse"]["job"]["requests"] = json!(requests);
        Enqueued::Joined
    } else {
        if !meta["reparse"].is_object() {
            meta["reparse"] = json!({});
        }
        meta["reparse"]["job"] =
            json!({"state":"queued","requests":[request],"queued_at":now(),"retries":0});
        Enqueued::Queued
    };
    app.store
        .save_meta(meta.clone())
        .await
        .map_err(|_| "storage_error")?;
    Ok((outcome, meta))
}

#[derive(Default, Deserialize)]
struct Body {
    request: Option<String>,
    ids: Option<Vec<String>>,
}
impl Body {
    fn parse(body: &Bytes) -> Result<Self> {
        let body: Self = if body.is_empty() {
            Self::default()
        } else {
            serde_json::from_slice(body).map_err(|_| bad("invalid_request"))?
        };
        if body.request.as_deref().is_some_and(|r| !valid_id(r))
            || body
                .ids
                .as_ref()
                .is_some_and(|ids| ids.len() > MAX_IDS || ids.iter().any(|i| !valid_id(i)))
        {
            return Err(bad("invalid_request"));
        }
        Ok(body)
    }
}

pub async fn enqueue_one(
    State(app): State<App>,
    Segment(record): Segment<String>,
    body: Bytes,
) -> Result<Json<Value>> {
    let request = Body::parse(&body)?.request.unwrap_or_else(id);
    match enqueue(&app, &record, &request).await {
        Ok((_, meta)) => Ok(Json(json!({
            "request":request,"status":meta["status"],"data_refresh":public(&meta)
        }))),
        Err("not_found") => Err(missing("not_found")),
        Err("storage_error") => Err(ApiError(
            axum::http::StatusCode::INTERNAL_SERVER_ERROR,
            "storage_error",
        )),
        Err(reason) => Err(conflict(reason)),
    }
}
pub async fn enqueue_many(State(app): State<App>, body: Bytes) -> Result<Json<Value>> {
    let body = Body::parse(&body)?;
    let request = body.request.unwrap_or_else(id);
    let ids = body
        .ids
        .filter(|ids| !ids.is_empty())
        .ok_or_else(|| bad("invalid_request"))?;
    let (mut queued, mut joined, mut skipped) = (vec![], vec![], vec![]);
    for record in ids {
        match enqueue(&app, &record, &request).await {
            Ok((Enqueued::Queued, _)) => queued.push(record),
            Ok((Enqueued::Joined, _)) => joined.push(record),
            Err(reason) => skipped.push(json!({"id":record,"reason":reason})),
        }
    }
    Ok(Json(
        json!({"request":request,"queued":queued,"joined":joined,"skipped":skipped}),
    ))
}
/// Withdraws one request from the recordings it names, or from all that wait for it. A recording
/// another request also waits for goes on.
pub async fn cancel(State(app): State<App>, body: Bytes) -> Result<Json<Value>> {
    let body = Body::parse(&body)?;
    let request = body.request.ok_or_else(|| bad("invalid_request"))?;
    let ids = match body.ids {
        Some(ids) => ids,
        None => app
            .store
            .records
            .read()
            .await
            .iter()
            .filter(|(_, m)| job(m).is_some_and(|j| has_request(j, &request)))
            .map(|(id, _)| id.clone())
            .collect(),
    };
    let mut cancelled = vec![];
    for record in ids {
        let lock = app.store.record_lock(&record).await;
        let _guard = lock.lock().await;
        let Ok(mut meta) = app.store.meta(&record).await else {
            continue;
        };
        let Some(waiting) = job(&meta).filter(|j| has_request(j, &request)) else {
            continue;
        };
        let others = waiting["requests"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|r| **r != json!(request))
            .cloned()
            .collect::<Vec<_>>();
        if others.is_empty() {
            complete(&mut meta, "cancelled", None);
        } else {
            meta["reparse"]["job"]["requests"] = json!(others);
            add_result(&mut meta, &json!(request), "cancelled", None);
        }
        let stopped = others.is_empty();
        app.store.save_meta(meta).await?;
        if stopped {
            app.jobs.cancel(&record).await;
        }
        cancelled.push(record);
    }
    Ok(Json(json!({"request":request,"cancelled":cancelled})))
}

/// The published result a job started from. Anything else that changes the recording's data
/// changes one of these.
#[derive(Clone)]
struct Claim {
    generation: String,
    conversion_id: Value,
    revision: Value,
    location: NasLocation,
}
impl Claim {
    fn owns(&self, meta: &Value) -> bool {
        meta["status"] == "ready"
            && meta["prepared_stale"] != true
            && meta["conversion_id"] == self.conversion_id
            && meta["conversion_revision"] == self.revision
            && prepared::location(meta).is_ok_and(|l| l.as_ref() == Some(&self.location))
            && self.runs(meta)
    }
    fn runs(&self, meta: &Value) -> bool {
        running(meta) && meta["reparse"]["job"]["generation"] == self.generation
    }
}

/// How an attempt ended.
#[derive(Debug)]
enum End {
    /// Published, or no longer this attempt's business; nothing to record.
    Settled,
    Wait(String),
    OutOfMemory,
    Failed(&'static str),
    /// Neither the save of the new result nor a look at the file succeeded. Memory may be behind
    /// the file, so nothing is written from it here; `sweep` finds out.
    Unknown,
}

/// A queued recording and the storage it needs.
pub(crate) struct Candidate {
    record: String,
    queued_at: f64,
    archived: bool,
    /// None: moved to local storage while it waited, which `claim` answers.
    share: Option<String>,
}
pub(crate) fn has_job(m: &Value) -> bool {
    m["status"] == "ready" && job(m).is_some()
}
pub(crate) fn candidate(m: &Value, time: f64) -> Option<Candidate> {
    if m["status"] != "ready" {
        return None;
    }
    let job = job(m)?;
    if job["retry_at"].as_f64().is_some_and(|at| at > time) {
        return None;
    }
    let share = m["prepared_nas"]["share"].as_str().map(str::to_owned);
    Some(Candidate {
        record: m["id"].as_str()?.to_owned(),
        queued_at: job["queued_at"].as_f64().unwrap_or(0.),
        archived: share.is_some()
            && (listing::location(m, "rlog.zst") != "local"
                || index::remote(m, "rlog.zst").is_some()),
        share,
    })
}
pub(crate) fn sort_candidates(found: &mut [Candidate]) {
    found.sort_by(|a, b| {
        a.queued_at
            .total_cmp(&b.queued_at)
            .then_with(|| a.record.cmp(&b.record))
    });
}

/// Starts waiting jobs within the conversions' own limit and memory gate.
pub(crate) async fn tick(
    jobs: &Arc<Jobs>,
    candidates: Vec<Candidate>,
    limit: usize,
    blocked: bool,
) {
    if blocked {
        return;
    }
    for candidate in candidates {
        let queue = &jobs.reparse;
        let record = candidate.record;
        if queue.unsettled(&record)
            || candidate.archived && (queue.backed_off("archive") || queue.backed_off("space"))
            || candidate
                .share
                .is_some_and(|share| queue.backed_off(&format!("prepared:{share}")))
            // Its own attempt still runs; one a failed save left `running` starts over.
            || jobs.busy(&record).await
        {
            continue;
        }
        let lock = jobs.store.record_lock(&record).await;
        if lock.try_lock().is_err() {
            continue;
        }
        let Some((cancel, preparation)) = jobs.try_start_data(&record, limit).await else {
            return;
        };
        let jobs = Arc::clone(jobs);
        tokio::spawn(async move {
            attempt(&jobs, &record, &cancel, preparation).await;
            jobs.active.lock().await.remove(&record);
            if jobs.progress.write().await.remove(&record).is_some() {
                jobs.store.invalidate_list();
            }
        });
    }
}

async fn attempt(
    jobs: &Arc<Jobs>,
    record: &str,
    cancel: &Notify,
    preparation: jobs::PreparationReservation,
) {
    let claim = match claim(jobs, record).await {
        Ok(Some(claim)) => claim,
        Ok(None) => return,
        Err(e) => {
            tracing::warn!(%record, kind = ?e.kind(), "data_refresh_not_started");
            let share = jobs
                .store
                .meta(record)
                .await
                .ok()
                .and_then(|m| m["prepared_nas"]["share"].as_str().map(str::to_owned));
            back_off(jobs, &format!("prepared:{}", share.unwrap_or_default()));
            return;
        }
    };
    jobs.set_progress(record, json!({"stage":"log_prepare","percent":0}))
        .await;
    let folder = jobs.store.root.join(record);
    let staging = folder.join(format!(".convert-{}", claim.generation));
    let end = convert_data(jobs, record, &folder, &staging, &claim, cancel, preparation).await;
    let _ = tokio::fs::remove_dir_all(&staging).await;
    if let End::Wait(key) = &end {
        back_off(jobs, key);
    }
    if matches!(end, End::OutOfMemory) {
        jobs.memory_was_exhausted().await;
    }
    finish(jobs, record, &claim, end).await;
}
fn back_off(jobs: &Jobs, key: &str) {
    locked(&jobs.reparse.backoff).insert(key.to_owned(), Instant::now() + BACKOFF);
    jobs.store.invalidate_list();
}

/// Marks the job `running` on the result published now.
async fn claim(jobs: &Jobs, record: &str) -> std::io::Result<Option<Claim>> {
    let lock = jobs.store.record_lock(record).await;
    let _guard = lock.lock().await;
    let (Ok(folder), Ok(mut meta)) = (
        jobs.store.folder(record).await,
        jobs.store.meta(record).await,
    ) else {
        return Ok(None);
    };
    // A move of the published result that a restart cut off.
    jobs.store
        .prepared
        .finish_pending(&jobs.store, &folder, &mut meta)
        .await?;
    if job(&meta).is_none() || folder.join(JOURNAL).exists() {
        return Ok(None);
    }
    let save = |meta: Value| async {
        jobs.store
            .save_meta(meta)
            .await
            .map_err(|_| std::io::Error::other("data_refresh_state"))
    };
    if let Some(reason) = refusal(&meta, &folder) {
        complete(&mut meta, "failed", Some(reason));
        save(meta).await?;
        return Ok(None);
    }
    let Some(location) = prepared::location(&meta)? else {
        return Ok(None);
    };
    let claim = Claim {
        generation: id(),
        conversion_id: meta["conversion_id"].clone(),
        revision: meta["conversion_revision"].clone(),
        location,
    };
    meta["reparse"]["job"]["state"] = json!("running");
    meta["reparse"]["job"]["generation"] = json!(claim.generation);
    save(meta).await?;
    Ok(Some(claim))
}

async fn convert_data(
    jobs: &Arc<Jobs>,
    record: &str,
    folder: &Path,
    staging: &Path,
    claim: &Claim,
    cancel: &Notify,
    preparation: jobs::PreparationReservation,
) -> End {
    let store = &jobs.store;
    let share = format!("prepared:{}", claim.location.share.display());
    let Ok(meta) = store.meta(record).await else {
        return End::Settled;
    };
    let Some(archive) = store.archive() else {
        return End::Wait("archive".into());
    };
    let input = tokio::select! {
        biased;
        _ = cancel.notified() => return End::Settled,
        input = log_input(&archive, folder, record, &meta) => input,
    };
    let (log, _staged) = match input {
        LogInput::Ready { path, staged } => (path, staged),
        LogInput::Missing => return End::Failed("reparse_log_missing"),
        LogInput::Corrupt => return End::Failed("reparse_log_corrupt"),
        LogInput::Unverifiable => return End::Failed("reparse_unsupported"),
        LogInput::Wait => return End::Wait("archive".into()),
        LogInput::Space => return End::Wait("space".into()),
    };
    let published = match store.prepared.read_dir(folder, &meta).await {
        Ok(path) => path,
        Err(e) if e.kind() == ErrorKind::NotConnected => return End::Wait(share),
        Err(_) => return End::Failed("reparse_unsupported"),
    };
    drop(preparation);
    let Ok(worker) = std::env::current_exe() else {
        return End::Failed("reparse_failed");
    };
    let label = meta["name"].as_str().unwrap_or("recording");
    let mut command = jobs::conversion_command(&worker, &log, staging, label, folder);
    command
        .env(convert::DATA_ONLY, &claim.generation)
        .env(convert::PREPARED_DIR, &published)
        .env(convert::MEDIA_PATHS, "{}");
    let superseded = || async {
        loop {
            tokio::time::sleep(Duration::from_millis(250)).await;
            if !store.meta(record).await.is_ok_and(|m| claim.owns(&m)) {
                return;
            }
        }
    };
    let outcome = jobs
        .supervise(record, command, &log, TIMEOUT, cancel, superseded)
        .await;
    match outcome.unwrap_or_else(|e| Supervised::Exited(Err(e))) {
        Supervised::Cancelled | Supervised::Superseded => return End::Settled,
        Supervised::Exited(Ok(())) => {}
        Supervised::Exited(Err(error)) => {
            return conversion_error(jobs, record, folder, staging, claim, &share, &error).await;
        }
    }
    match publish(jobs, record, folder, staging, claim).await {
        Ok(end) => end,
        Err(e) => {
            tracing::warn!(%record, error = %e, "data_refresh_not_published");
            match e.kind() {
                ErrorKind::NotConnected | ErrorKind::StorageFull => End::Wait(share),
                ErrorKind::Unsupported => End::Failed("reparse_unsupported"),
                _ => End::Failed("reparse_failed"),
            }
        }
    }
}

async fn conversion_error(
    jobs: &Jobs,
    record: &str,
    folder: &Path,
    staging: &Path,
    claim: &Claim,
    share: &str,
    error: &anyhow::Error,
) -> End {
    if jobs::memory_exhausted(error) {
        return End::OutOfMemory;
    }
    // The published files are read from the share: its loss is not the recording's fault.
    if jobs.store.prepared.check(&claim.location).await.is_err() {
        return End::Wait(share.to_owned());
    }
    if let Ok(refused) = read_json::<Value>(&staging.join(convert::REFUSED)).await {
        tracing::warn!(%record, reason = refused["reason"].as_str(), "data_refresh_refused");
        return End::Failed("reparse_unsupported");
    }
    if fs2::available_space(folder).is_ok_and(|free| free <= crate::media::SPACE_MARGIN) {
        return End::Wait("space".into());
    }
    tracing::warn!(%record, error = %format!("{error:#}"), "data_refresh_failed");
    End::Failed("reparse_failed")
}

/// Builds the new generation outside the recording's lock, then switches to it under the lock.
async fn publish(
    jobs: &Arc<Jobs>,
    record: &str,
    folder: &Path,
    staging: &Path,
    claim: &Claim,
) -> std::io::Result<End> {
    let store = &jobs.store;
    let summary: Value = read_json(&staging.join("summary.json")).await?;
    atomic_json(&staging.join(".generation"), &claim.generation).await?;
    let target = NasLocation {
        share: claim.location.share.clone(),
        generation: claim.generation.clone(),
    };
    let lock = store.record_lock(record).await;
    {
        let _guard = lock.lock().await;
        if !store.meta(record).await.is_ok_and(|m| claim.owns(&m))
            || folder.join(JOURNAL).exists()
            || folder.join(prepared::MOVE_JOURNAL).exists()
        {
            return Ok(End::Settled);
        }
        // Written before the share is: whatever happens next, this names what to clean up. An
        // earlier version reads the same fields and discards or completes it; no original is
        // listed for deletion.
        let journal = json!({"kind":"data","generation":claim.generation,"produced":{},
            "carried":["camera.mp4","fcamera.mp4","ecamera.mp4"],"originals":[],
            "prepared_target":target,"prepared_previous":claim.location});
        let mut written = atomic_json(&folder.join(JOURNAL), &journal).await;
        if fault::injected_once("reparse_journal_sync") {
            written = Err(std::io::Error::other("injected"));
        }
        if let Err(e) = written {
            // Its rename may have happened though its directory was not synced. Left there, it
            // would keep every later conversion of this recording from starting.
            close(jobs, record, folder).await;
            return Err(e);
        }
    }
    fault::point("reparse_journaled");
    let built = store
        .prepared
        .derive(folder, staging, &claim.location, &claim.generation)
        .await;
    let _guard = lock.lock().await;
    let (Ok(mut meta), Ok(_)) = (store.meta(record).await, store.folder(record).await) else {
        // Deleted: its hidden folder's journal names the target.
        return Ok(End::Settled);
    };
    let mut saved = Ok(End::Settled);
    match built {
        Err(e) => saved = Err(e),
        Ok(_) if !claim.owns(&meta) => {}
        Ok(manifest) => {
            prepared::set_location(&mut meta, Some(&target), manifest);
            meta["conversion_id"] = json!(claim.generation);
            jobs::apply_summary(&mut meta, &summary);
            meta["conversion_revision"] =
                json!(meta["conversion_revision"].as_u64().unwrap_or(0) + 1);
            meta["decoder_version"] = json!(jobs::DECODER_VERSION);
            meta["data_key"] = json!(claim.generation);
            complete(&mut meta, "done", None);
            fault::point("reparse_before_save");
            let uncertain = if fault::injected("reparse_meta_sync") {
                let _ = atomic_json(&folder.join("meta.json"), &meta).await;
                true
            } else {
                store.save_meta(meta).await.is_err()
            };
            fault::point("reparse_saved");
            if uncertain {
                // The rename may have happened though its directory was not synced: what the file
                // says now is what a restart would find.
                if fault::injected_once("reparse_adopt") || store.adopt(record).await.is_err() {
                    tracing::warn!(%record, "data_refresh_outcome_unknown");
                    locked(&jobs.reparse.unsettled).insert(record.to_owned());
                    return Ok(End::Unknown);
                }
            }
        }
    }
    close(jobs, record, folder).await;
    saved
}

/// Settles the journal now, or leaves that to `sweep`. Same conditions as `settle`.
async fn close(jobs: &Jobs, record: &str, folder: &Path) {
    if let Err(e) = settle(&jobs.store, record, folder).await {
        tracing::warn!(%record, kind = ?e.kind(), "data_refresh_unsettled");
        locked(&jobs.reparse.unsettled).insert(record.to_owned());
    }
    locked(&jobs.reparse.retired).insert(record.to_owned());
}

/// Closes a data journal: whichever of its two generations the recording does not use is listed
/// for removal, durably, before the journal goes. The current one is never listed. Under the
/// recording's lock, with `meta` in memory equal to the file.
async fn settle(store: &Store, record: &str, folder: &Path) -> std::io::Result<()> {
    let path = folder.join(JOURNAL);
    let journal: Value = match read_json(&path).await {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
        result => result?,
    };
    if journal["kind"] != "data" {
        return Ok(());
    }
    let meta = store
        .meta(record)
        .await
        .map_err(|_| std::io::Error::from(ErrorKind::NotFound))?;
    let current = prepared::location(&meta)?;
    let mut retired = prepared::read_retired(folder).await?;
    for (key, grace) in [
        ("prepared_previous", REPLACED_GRACE),
        ("prepared_target", ABANDONED_GRACE),
    ] {
        let Some(location) = serde_json::from_value::<Option<NasLocation>>(journal[key].clone())?
        else {
            continue;
        };
        if current.as_ref() != Some(&location) && !retired.iter().any(|r| r.location == location) {
            retired.push(Retired {
                location,
                after: now() + grace,
            });
        }
    }
    prepared::write_retired(folder, &retired).await?;
    fault::point("reparse_retired");
    tokio::fs::remove_file(&path).await
}

/// Records how the attempt ended, unless the job is no longer this attempt's.
async fn finish(jobs: &Jobs, record: &str, claim: &Claim, end: End) {
    if matches!(end, End::Unknown) {
        return;
    }
    let lock = jobs.store.record_lock(record).await;
    let _guard = lock.lock().await;
    let Ok(mut meta) = jobs.store.meta(record).await else {
        return;
    };
    if !claim.runs(&meta) {
        return;
    }
    let retries = meta["reparse"]["job"]["retries"].as_u64().unwrap_or(0);
    let mut requeue = |retry: Option<f64>| {
        let job = &mut meta["reparse"]["job"];
        job["state"] = json!("queued");
        if let Some(job) = job.as_object_mut() {
            job.remove("generation");
            job.remove("retry_at");
        }
        if let Some(delay) = retry {
            job["retries"] = json!(retries + 1);
            job["retry_at"] = json!(now() + delay);
        }
    };
    match end {
        // Still its job, yet not published: the published result moved meanwhile.
        End::Settled | End::Wait(_) | End::Unknown => requeue(None),
        End::OutOfMemory => match jobs::MEMORY_RETRY_DELAYS.get(retries as usize) {
            Some(delay) => requeue(Some(*delay)),
            None => complete(&mut meta, "failed", Some("reparse_out_of_memory")),
        },
        End::Failed(code) => complete(&mut meta, "failed", Some(code)),
    }
    if jobs.store.save_meta(meta).await.is_err() {
        tracing::warn!(%record, "data_refresh_state_not_saved");
    }
}

/// Startup, before anything else touches the recording: closes an interrupted publication by what
/// `meta.json` says and queues an interrupted job again.
pub(crate) async fn recover(jobs: &Jobs, record: &str, folder: &Path) -> anyhow::Result<()> {
    settle(&jobs.store, record, folder).await?;
    if !prepared::read_retired(folder).await?.is_empty() {
        locked(&jobs.reparse.retired).insert(record.to_owned());
    }
    if let Ok(mut meta) = jobs.store.meta(record).await
        && running(&meta)
    {
        let job = &mut meta["reparse"]["job"];
        job["state"] = json!("queued");
        if let Some(job) = job.as_object_mut() {
            job.remove("generation");
        }
        jobs.store
            .save_meta(meta)
            .await
            .map_err(|_| anyhow::anyhow!("data refresh recovery failed"))?;
    }
    Ok(())
}

/// Closes journals left open and removes replaced generations, one pass at a time.
pub(crate) fn sweep(jobs: &Arc<Jobs>) {
    let queue = &jobs.reparse;
    if locked(&queue.unsettled).is_empty() && locked(&queue.retired).is_empty() {
        return;
    }
    {
        let mut swept = locked(&queue.swept);
        if swept.is_some_and(|at| at.elapsed() < SWEEP)
            || queue.sweeping.swap(true, Ordering::AcqRel)
        {
            return;
        }
        *swept = Some(Instant::now());
    }
    let jobs = Arc::clone(jobs);
    tokio::spawn(async move {
        let open = locked(&jobs.reparse.unsettled).clone();
        for record in open {
            let lock = jobs.store.record_lock(&record).await;
            let _guard = lock.lock().await;
            let folder = jobs.store.root.join(&record);
            if jobs.store.meta(&record).await.is_err() {
                locked(&jobs.reparse.unsettled).remove(&record);
            } else if jobs.store.adopt(&record).await.is_ok()
                && settle(&jobs.store, &record, &folder).await.is_ok()
            {
                locked(&jobs.reparse.retired).insert(record.clone());
                locked(&jobs.reparse.unsettled).remove(&record);
            }
        }
        let retired = locked(&jobs.reparse.retired).clone();
        for record in retired {
            match remove_retired(&jobs.store, &record).await {
                Ok(true) => {
                    locked(&jobs.reparse.retired).remove(&record);
                }
                Ok(false) => {}
                Err(e) => {
                    tracing::warn!(%record, kind = ?e.kind(), "prepared_generation_kept");
                }
            }
        }
        jobs.reparse.sweeping.store(false, Ordering::Release);
    });
}

/// Whether nothing is left to remove. The removal itself runs outside the recording's lock.
async fn remove_retired(store: &Store, record: &str) -> std::io::Result<bool> {
    let folder = store.root.join(record);
    let lock = store.record_lock(record).await;
    let due = {
        let _guard = lock.lock().await;
        let Ok(meta) = store.meta(record).await else {
            return Ok(true);
        };
        let retired = prepared::read_retired(&folder).await?;
        if retired.is_empty() {
            return Ok(true);
        }
        if store.prepared.playing(record).await || folder.join(JOURNAL).exists() {
            return Ok(false);
        }
        let current = prepared::location(&meta)?;
        let ready = |r: &Retired| r.after <= now() || fault::injected("retire_now");
        retired
            .into_iter()
            .filter(|r| ready(r) && current.as_ref() != Some(&r.location))
            .map(|r| r.location)
            .collect::<Vec<_>>()
    };
    let mut removed = Vec::new();
    let mut failure = None;
    for location in due {
        match store.prepared.remove_nas(record, &location).await {
            Ok(()) => removed.push(location),
            Err(e) => failure = Some(e),
        }
    }
    let _guard = lock.lock().await;
    if store.meta(record).await.is_err() {
        return Ok(true);
    }
    let mut left = prepared::read_retired(&folder).await?;
    left.retain(|r| !removed.contains(&r.location));
    prepared::write_retired(&folder, &left).await?;
    match failure {
        Some(e) => Err(e),
        None => Ok(left.is_empty()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn idle_opt_race() {
        let tmp = tempfile::tempdir().unwrap();
        let app = App::open(tmp.path().into(), "web".into(), false, 512)
            .await
            .unwrap();
        let record = id();
        let lock = app.store.record_lock(&record).await;
        let guard = lock.lock().await;
        locked(&app.jobs.reparse.unsettled).insert(record.clone());
        app.jobs.tick().await.unwrap();
        assert!(app.jobs.reparse.unsettled(&record));
        drop(guard);
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while app.jobs.reparse.unsettled(&record) {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        let m = json!({"id":record,"status":"ready","reparse":{"job":{"state":"running","retry_at":10}}});
        assert!(candidate(&m, 9.).is_none());
        assert!(candidate(&m, 10.).is_some());
    }
    #[test]
    fn every_request_that_joined_a_job_finds_its_outcome() {
        let requests: Vec<_> = (0..MAX_REQUESTS).map(|_| id()).collect();
        let mut meta = json!({"reparse":{"job":{"state":"running","requests":requests},
            "results":[{"request":id(),"outcome":"done","at":1.0}]}});
        complete(&mut meta, "done", None);
        assert!(requests.iter().all(|r| has_result(&meta, r)));
    }
}
