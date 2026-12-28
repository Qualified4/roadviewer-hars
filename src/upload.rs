use crate::{
    auth::{Auth, equal, header, random_token, valid_hash, valid_nonce},
    body_limit::ChunkBody,
    error::{ApiError, Result, bad, conflict, missing, unauthorized},
    store::{PARALLEL, Store, atomic_json, id, now, read_json, sha, valid_id},
    upload_ranges::{MIN_CHUNK, Part, Ranges, Refused, WINDOW},
};
use axum::http::{HeaderMap, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet, VecDeque},
    path::{Path, PathBuf},
    sync::{
        Arc, LazyLock, MutexGuard, PoisonError,
        atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering},
    },
};
use tokio::{
    io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt},
    sync::{Mutex, RwLock},
};

pub const KINDS: &[&str] = &[
    "rlog.zst",
    "qcamera.ts",
    "fcamera.hevc",
    "ecamera.hevc",
    "camera.mp4",
    "fcamera.mp4",
    "ecamera.mp4",
    "qcamera.mp4",
];
const MARGIN: u64 = 100 * 1024 * 1024;
const MAX_BATCH: u64 = 8 * 1024 * 1024 * 1024;
const IDLE: f64 = 900.;
/// Concurrent PUTs a parallel uploader should send. The server's own limit is its transfer slots.
const PARALLEL_CONNECTIONS: usize = 5;
/// Files whose ranges, at their most fragmented, still fit an uploader's 2 MiB response limit.
const PARALLEL_FILES: usize = 64;
/// How long the library page keeps seeing a quiet device session, and a completed one.
const SHOWN_MS: u64 = 30_000;
const COMPLETED_KEPT: usize = 8;
static ROUTE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"^(?:[0-9a-fA-F]{8}--[0-9a-fA-F]{10}|\d{4}-\d{2}-\d{2}--\d{2}-\d{2}-\d{2})$")
        .unwrap()
});

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InvalidFileDetail {
    pub index: usize,
    pub file: String,
    pub kind: String,
    pub message: String,
}
impl InvalidFileDetail {
    pub fn new(index: usize, file: String, kind: String) -> Self {
        let message = format!("영상 파일 검사에 실패했습니다: {file} ({kind}, index {index})");
        Self {
            index,
            file,
            kind,
            message,
        }
    }
    pub fn body(&self, code: &'static str) -> Value {
        json!({
            "error": code,
            "index": self.index,
            "file": self.file,
            "kind": self.kind,
            "message": self.message,
        })
    }
}

/// Finish-only error carrying optional probe failure detail while preserving `ApiError` layout.
#[derive(Debug)]
pub struct FinishError(
    pub StatusCode,
    pub &'static str,
    pub Option<InvalidFileDetail>,
);
impl From<ApiError> for FinishError {
    fn from(e: ApiError) -> Self {
        Self(e.0, e.1, None)
    }
}
impl From<std::io::Error> for FinishError {
    fn from(e: std::io::Error) -> Self {
        ApiError::from(e).into()
    }
}
impl axum::response::IntoResponse for FinishError {
    fn into_response(self) -> axum::response::Response {
        match self.2 {
            Some(detail) => (self.0, axum::Json(detail.body(self.1))).into_response(),
            None => ApiError(self.0, self.1).into_response(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UploadFile {
    pub name: String,
    pub size: u64,
    #[serde(default)]
    pub sha256: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Batch {
    #[serde(rename = "batch_id")]
    _batch_id: String,
    segments: Vec<Segment>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Segment {
    route: String,
    segment: u32,
    files: Vec<BatchFile>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BatchFile {
    kind: String,
    size: u64,
    sha256: Option<String>,
}

pub fn camera(kind: &str) -> Option<&'static str> {
    match kind {
        "qcamera.ts" | "camera.mp4" | "qcamera.mp4" => Some("qcamera"),
        "fcamera.hevc" | "fcamera.mp4" => Some("front"),
        "ecamera.hevc" | "ecamera.mp4" => Some("wide"),
        _ => None,
    }
}
pub fn flatten_batch(body: &Value, streaming: bool, max_log: u64) -> Result<Vec<UploadFile>> {
    if !body.is_object()
        || body.as_object().unwrap().len() != 2
        || body
            .as_object()
            .unwrap()
            .keys()
            .any(|k| k != "batch_id" && k != "segments")
        || !body["batch_id"].as_str().is_some_and(valid_nonce)
    {
        return Err(bad("invalid_batch"));
    }
    if !body["segments"]
        .as_array()
        .is_some_and(|v| (1..=50).contains(&v.len()))
    {
        return Err(bad("invalid_segments"));
    }
    for segment in body["segments"].as_array().unwrap() {
        if segment.as_object().is_none_or(|o| {
            o.len() != 3
                || o.keys()
                    .any(|k| !matches!(k.as_str(), "route" | "segment" | "files"))
        }) || !segment["route"].as_str().is_some_and(|v| ROUTE.is_match(v))
            || !segment["segment"].as_u64().is_some_and(|v| v <= 999999)
            || !segment["files"]
                .as_array()
                .is_some_and(|v| (1..=4).contains(&v.len()))
        {
            return Err(bad("invalid_segment"));
        }
        for file in segment["files"].as_array().unwrap() {
            if file.as_object().is_none_or(|o| {
                o.len() != 3
                    || o.keys()
                        .any(|k| !matches!(k.as_str(), "kind" | "size" | "sha256"))
            }) || !file["kind"].as_str().is_some_and(|v| KINDS.contains(&v))
                || !file["size"].as_u64().is_some_and(|v| v > 0)
                || !(file["sha256"].as_str().is_some_and(valid_hash)
                    || (file["sha256"].is_null() && streaming))
            {
                return Err(bad("invalid_file"));
            }
        }
    }
    let batch: Batch = serde_json::from_value(body.clone()).map_err(|_| bad("invalid_segment"))?;
    let mut seen = BTreeSet::new();
    let mut files = Vec::new();
    for seg in batch.segments {
        if !ROUTE.is_match(&seg.route)
            || seg.segment > 999999
            || !(1..=4).contains(&seg.files.len())
        {
            return Err(bad("invalid_segment"));
        }
        if !seen.insert((seg.route.clone(), seg.segment)) {
            return Err(bad("duplicate_segment"));
        }
        let mut kinds = BTreeSet::new();
        let mut cameras = BTreeSet::new();
        for f in seg.files {
            if !KINDS.contains(&f.kind.as_str())
                || f.size == 0
                || f.size
                    > if f.kind == "rlog.zst" {
                        max_log
                    } else {
                        2 * 1024 * 1024 * 1024
                    }
                || f.sha256.as_ref().is_some_and(|s| !valid_hash(s))
                || (f.sha256.is_none() && !streaming)
            {
                return Err(bad("invalid_file"));
            }
            if !kinds.insert(f.kind.clone()) || camera(&f.kind).is_some_and(|c| !cameras.insert(c))
            {
                return Err(bad("duplicate_file"));
            }
            files.push(UploadFile {
                name: format!("{}--{}--{}", seg.route, seg.segment, f.kind),
                size: f.size,
                sha256: f.sha256,
            });
        }
        if !kinds.contains("rlog.zst") {
            return Err(bad("rlog_required"));
        }
    }
    Ok(files)
}
pub(crate) fn split_name(name: &str) -> Result<(String, String, String)> {
    let clean = name.replace('\\', "/");
    if clean.starts_with('/')
        || clean.contains(':')
        || clean.split('/').any(|p| p == ".." || p == ".")
    {
        return Err(bad("invalid_file_path"));
    }
    let (parent, base) = clean.rsplit_once('/').unwrap_or(("", &clean));
    let mut parts = base.rsplitn(3, "--");
    let kind = parts.next().unwrap_or("");
    if let (Some(number), Some(route)) = (parts.next(), parts.next())
        && ROUTE.is_match(route)
        && number.parse::<u32>().is_ok_and(|n| n <= 999999)
        && KINDS.contains(&kind)
    {
        return Ok((
            format!("{parent}/{route}--{number}"),
            if kind == "qcamera.mp4" {
                "camera.mp4"
            } else {
                kind
            }
            .to_owned(),
            format!("{route} / 구간 {}", number.parse::<u32>().unwrap()),
        ));
    }
    if KINDS.contains(&base) {
        return Ok((
            parent.to_owned(),
            if base == "qcamera.mp4" {
                "camera.mp4"
            } else {
                base
            }
            .to_owned(),
            parent
                .rsplit('/')
                .next()
                .filter(|v| !v.is_empty())
                .unwrap_or("업로드한 로그")
                .to_owned(),
        ));
    }
    Err(bad("invalid_file_path"))
}

pub struct Session {
    pub path: PathBuf,
    pub files: Vec<UploadFile>,
    pub meta: RwLock<Value>,
    pub lifecycle: RwLock<()>,
    file_locks: Vec<Mutex<()>>,
    /// Stored bytes of each file; for a sequential session also its next offset.
    received: Vec<AtomicU64>,
    progressed_ms: AtomicU64,
    /// Chunks arrive in any order and `parts` says which are stored. Only cleared, under the lifecycle write lock.
    parallel: AtomicBool,
    parts: Vec<std::sync::Mutex<Part>>,
    /// A parallel chunk failed on storage, or a switch to sequential did not end: no request may use the session any
    /// more. It goes once its last request ends.
    failed: AtomicBool,
    /// Names the session to the library page. Random, so a restart never gives a key the page knows to another session.
    key: u64,
    device: bool,
    started_ms: u64,
    /// Body bytes received so far, resent ones included: a rate source, not a stored size.
    wire: AtomicU64,
    /// PUTs receiving a body right now, per file.
    active: Vec<AtomicU32>,
    /// A finish is verifying or registering the complete files.
    finishing: AtomicBool,
}
/// Counts one PUT of a file for as long as its body is being received.
struct Receiving<'a>(&'a AtomicU32);
impl<'a> Receiving<'a> {
    fn new(count: &'a AtomicU32) -> Self {
        count.fetch_add(1, Ordering::Relaxed);
        Self(count)
    }
}
impl Drop for Receiving<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}
/// The caller holds the lifecycle write lock, so a session has at most one.
struct Finishing<'a>(&'a AtomicBool);
impl<'a> Finishing<'a> {
    fn new(flag: &'a AtomicBool) -> Self {
        flag.store(true, Ordering::Release);
        Self(flag)
    }
}
impl Drop for Finishing<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}
#[derive(Clone, Serialize)]
struct Completed {
    key: u64,
    bytes: u64,
    elapsed_ms: u64,
    added: usize,
    updated: usize,
    duplicates: usize,
    #[serde(skip)]
    at_ms: u64,
}
/// Device uploads registered moments ago, so the library page can tell a finished one from one that went away.
#[derive(Default)]
struct RecentlyCompleted(std::sync::Mutex<VecDeque<Completed>>);
impl RecentlyCompleted {
    fn record(&self, entry: Completed) {
        let mut entries = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        if entries.len() == COMPLETED_KEPT {
            entries.pop_front();
        }
        entries.push_back(entry);
    }
    fn list(&self, now_ms: u64) -> Vec<Completed> {
        let mut entries = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        entries.retain(|e| now_ms.saturating_sub(e.at_ms) < SHOWN_MS);
        entries.iter().cloned().collect()
    }
}
fn now_ms() -> u64 {
    (now() * 1000.) as u64
}
impl Session {
    async fn load(path: PathBuf, files: Vec<UploadFile>, meta: Value) -> std::io::Result<Self> {
        let mut progress = tokio::fs::metadata(path.join("reservation.json"))
            .await?
            .modified()?
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        let started_ms = progress;
        let parallel = tokio::fs::try_exists(path.join(PARALLEL)).await?;
        let mut parts = Vec::new();
        for (i, f) in files.iter().enumerate() {
            let done = if parallel {
                load_part(&path, i, f.size).await?
            } else {
                Ranges::default()
            };
            parts.push(std::sync::Mutex::new(Part::new(done)));
        }
        let mut received = Vec::new();
        for (i, part) in parts.iter_mut().enumerate() {
            match tokio::fs::metadata(path.join(i.to_string())).await {
                Ok(m) => {
                    let part = part.get_mut().unwrap_or_else(PoisonError::into_inner);
                    received.push(AtomicU64::new(if parallel {
                        part.done.total()
                    } else {
                        m.len()
                    }));
                    progress = progress.max(
                        m.modified()?
                            .duration_since(std::time::UNIX_EPOCH)
                            .unwrap_or_default()
                            .as_millis() as u64,
                    );
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    received.push(AtomicU64::new(0))
                }
                Err(e) => return Err(e),
            }
        }
        let file_locks = files.iter().map(|_| Mutex::new(())).collect();
        let active = files.iter().map(|_| AtomicU32::new(0)).collect();
        Ok(Self {
            // 48 bits stay exact in a JavaScript number.
            key: rand::random::<u64>() >> 16,
            device: meta.get("device_id").is_some(),
            started_ms,
            wire: AtomicU64::new(0),
            active,
            finishing: AtomicBool::new(false),
            path,
            files,
            meta: RwLock::new(meta),
            lifecycle: RwLock::new(()),
            file_locks,
            received,
            progressed_ms: AtomicU64::new(progress),
            parallel: AtomicBool::new(parallel),
            parts,
            failed: AtomicBool::new(false),
        })
    }
    fn parallel(&self) -> bool {
        self.parallel.load(Ordering::Acquire)
    }
    fn part(&self, index: usize) -> MutexGuard<'_, Part> {
        self.parts[index]
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }
    /// Whether a registration journal exists. An unanswered lookup is an error, never "no".
    fn registering(&self) -> std::io::Result<bool> {
        self.path.join("commit.json").try_exists()
    }
    fn failed(&self) -> bool {
        self.failed.load(Ordering::Acquire)
    }
    fn count_wire(&self, bytes: usize) {
        self.wire.fetch_add(bytes as u64, Ordering::Relaxed);
    }
    /// What the library page shows of a device session, or None when there is nothing to show. Reads memory only and
    /// takes no lock, so polling it never delays or refuses an upload request.
    fn device_progress(&self, now_ms: u64) -> Option<Value> {
        if !self.device {
            return None;
        }
        let active = self
            .active
            .iter()
            .map(|v| v.load(Ordering::Relaxed))
            .collect::<Vec<_>>();
        let connections = active.iter().sum::<u32>();
        let finishing = self.finishing.load(Ordering::Acquire);
        let quiet = now_ms.saturating_sub(self.progressed_ms.load(Ordering::Acquire));
        if connections == 0 && !finishing && quiet >= SHOWN_MS {
            return None;
        }
        let (mut received, mut total, mut files_done) = (0, 0, 0);
        let mut segments = BTreeMap::new();
        let (mut receiving, mut partial) = (vec![], vec![]);
        for ((file, stored), active) in self.files.iter().zip(&self.received).zip(active) {
            let stored = stored.load(Ordering::Acquire).min(file.size);
            let done = stored == file.size;
            received += stored;
            total += file.size;
            files_done += usize::from(done);
            // `flatten_batch` named it route--segment--kind.
            let mut parts = file.name.rsplitn(3, "--");
            let (Some(kind), Some(segment), Some(route)) =
                (parts.next(), parts.next(), parts.next())
            else {
                continue;
            };
            *segments.entry((route, segment)).or_insert(true) &= done;
            let entry =
                || json!({"route":route,"segment":segment.parse::<u32>().unwrap_or(0),"kind":kind});
            if active > 0 {
                receiving.push(entry());
            } else if stored > 0 && !done {
                partial.push(entry());
            }
        }
        let mut current = if receiving.is_empty() {
            partial
        } else {
            receiving
        };
        current.truncate(PARALLEL_CONNECTIONS);
        Some(json!({
            "key": self.key,
            "state": if finishing { "finishing" } else { "receiving" },
            "started_ms": self.started_ms,
            "received_bytes": received,
            "total_bytes": total,
            "wire_bytes": self.wire.load(Ordering::Relaxed),
            "connections": connections,
            "files_done": files_done,
            "files_total": self.files.len(),
            "segments_done": segments.values().filter(|done| **done).count(),
            "segments_total": segments.len(),
            "current": current,
        }))
    }
    /// Turns a parallel session into a sequential one for an uploader that did not negotiate ranges: bytes after
    /// the first gap are dropped. The caller holds the lifecycle write lock.
    ///
    /// The old token ends first, on disk too, so nothing written under the parallel rules is continued under the
    /// sequential ones. A restart in between finds a coherent parallel session that only a new begin can use. A
    /// failed or cancelled switch leaves `failed` set, because memory and disk may then disagree.
    async fn make_sequential(&self, meta: &mut Value) -> std::io::Result<()> {
        self.failed.store(true, Ordering::Release);
        meta["token_hash"] = Value::Null;
        *self.meta.write().await = meta.clone();
        if let Err(e) = atomic_json(&self.path.join("device.json"), meta).await {
            // Nothing else has changed yet.
            self.failed.store(false, Ordering::Release);
            return Err(e);
        }
        for index in 0..self.files.len() {
            let mut kept = Ranges::default();
            let prefix = self.part(index).done.prefix();
            if prefix > 0 {
                kept.insert(0, prefix);
            }
            kept.save(&self.path.join(format!("{index}.ranges")))?;
            match tokio::fs::OpenOptions::new()
                .write(true)
                .open(self.path.join(index.to_string()))
                .await
            {
                Ok(file) => {
                    file.set_len(prefix).await?;
                    // From here on the length is the offset, also after a power loss.
                    file.sync_all().await?;
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(e),
            }
            *self.part(index) = Part::new(kept);
            self.received[index].store(prefix, Ordering::Release);
            crate::fault::point("sequential_switch");
        }
        tokio::fs::remove_file(self.path.join(PARALLEL)).await?;
        self.parallel.store(false, Ordering::Release);
        for index in 0..self.files.len() {
            let _ = tokio::fs::remove_file(self.path.join(format!("{index}.ranges"))).await;
        }
        sync_dir(&self.path).await?;
        self.failed.store(false, Ordering::Release);
        Ok(())
    }
    async fn offsets(&self) -> Result<Value> {
        let mut result = Vec::new();
        for (i, f) in self.files.iter().enumerate() {
            if self.parallel() {
                let part = self.part(i);
                result.push(json!({"index":i,"name":f.name,"size":f.size,"received":part.done.prefix(),"ranges":part.done.rows()}));
                continue;
            }
            let received = self.received[i].load(Ordering::Acquire);
            result.push(json!({"index":i,"name":f.name,"size":f.size,"received":received}));
        }
        Ok(json!(result))
    }
    async fn last_progress(&self) -> Result<f64> {
        Ok(self.progressed_ms.load(Ordering::Acquire) as f64 / 1000.)
    }
    /// Progress made by a writer other than the chunk route (keeps the session from idling out).
    pub(crate) fn touch(&self) {
        self.progressed_ms
            .store((now() * 1000.) as u64, Ordering::Release);
    }
}

/// The missing bytes of one chunk while its PUT writes them; dropping it lets another PUT write them.
struct Claim {
    session: Arc<Session>,
    index: usize,
    missing: Vec<(u64, u64)>,
}
impl Claim {
    fn new(session: Arc<Session>, index: usize, start: u64, end: u64) -> Result<Self> {
        let missing = session
            .part(index)
            .claim(start, end)
            .map_err(|refused| match refused {
                Refused::Busy => conflict("upload_busy"),
                Refused::OutsideWindow => conflict("chunk_window_exceeded"),
            })?;
        Ok(Self {
            session,
            index,
            missing,
        })
    }
    /// Records the chunk as stored: on disk first, then in memory, then the claim ends, all under one lock.
    fn commit(mut self, start: u64, end: u64) -> std::io::Result<()> {
        let session = self.session.clone();
        let mut part = session.part(self.index);
        let mut done = part.done.clone();
        done.insert(start, end);
        // On an error `part` is unlocked before `self` is dropped, which locks it again.
        done.save(&session.path.join(format!("{}.ranges", self.index)))?;
        session.received[self.index].store(done.total(), Ordering::Release);
        part.done = done;
        part.release(&std::mem::take(&mut self.missing));
        Ok(())
    }
}
impl Drop for Claim {
    fn drop(&mut self) {
        if !self.missing.is_empty() {
            self.session.part(self.index).release(&self.missing);
        }
    }
}

/// Bytes that admitted PUTs, parallel and sequential, still have to write.
#[derive(Default)]
struct Unwritten(std::sync::Mutex<u64>);
impl Unwritten {
    /// Admits `length` more bytes if every admitted byte still leaves the free-space margin. `available` is read
    /// under the lock, so that bytes written meanwhile are not missed on both sides.
    fn admit(
        &self,
        available: impl FnOnce() -> std::io::Result<u64>,
        length: u64,
    ) -> Result<WriteBudget<'_>> {
        let mut unwritten = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        if available()? < length + MARGIN + *unwritten {
            return Err(ApiError(
                StatusCode::INSUFFICIENT_STORAGE,
                "insufficient_disk_space",
            ));
        }
        *unwritten += length;
        Ok(WriteBudget {
            unwritten: self,
            left: length,
        })
    }
}
struct WriteBudget<'a> {
    unwritten: &'a Unwritten,
    left: u64,
}
impl WriteBudget<'_> {
    /// `bytes` have reached the file system and show in its free space; not before the write itself has ended.
    fn wrote(&mut self, bytes: u64) {
        let bytes = bytes.min(self.left);
        self.left -= bytes;
        *self
            .unwritten
            .0
            .lock()
            .unwrap_or_else(PoisonError::into_inner) -= bytes;
    }
}
impl Drop for WriteBudget<'_> {
    fn drop(&mut self) {
        self.wrote(self.left);
    }
}

/// Archived recordings an upload re-sends, by id, with the states of their archived files.
type ArchivedMatches = BTreeMap<String, BTreeMap<String, String>>;

pub struct Uploads {
    pub store: Arc<Store>,
    pub auth: Arc<Auth>,
    pub sessions: RwLock<BTreeMap<String, Arc<Session>>>,
    admission: Mutex<()>,
    unwritten: Unwritten,
    completed: RecentlyCompleted,
    pub max_log: u64,
}
impl Uploads {
    pub async fn open(
        store: Arc<Store>,
        auth: Arc<Auth>,
        max_log: u64,
    ) -> anyhow::Result<Arc<Self>> {
        let mut sessions = BTreeMap::new();
        let mut dirs = tokio::fs::read_dir(store.root.join(".uploads")).await?;
        while let Some(entry) = dirs.next_entry().await? {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !entry.file_type().await?.is_dir() {
                continue;
            }
            let interrupted = name
                .strip_suffix(".creating")
                .or_else(|| name.strip_suffix(".removing"))
                .is_some_and(valid_id);
            // Before staged creation/removal existed, a crash could leave a session folder without
            // its manifest. Such a folder has no journal, so nothing in it can be registered.
            let incomplete = valid_id(&name)
                && !entry.path().join("commit.json").try_exists()?
                && !(entry.path().join("manifest.json").exists()
                    && entry.path().join("reservation.json").exists());
            if interrupted || incomplete {
                tokio::fs::remove_dir_all(entry.path()).await?;
                continue;
            }
            if !valid_id(&name) {
                continue;
            }
            let files: Vec<UploadFile> = read_json(&entry.path().join("manifest.json")).await?;
            let device = entry.path().join("device.json");
            let meta: Value = if device.exists() {
                read_json(&device).await?
            } else {
                read_json(&entry.path().join("reservation.json")).await?
            };
            if device.exists() && !entry.path().join("commit.json").try_exists()? {
                recover_partial_chunks(&entry.path(), &files).await?;
            }
            sessions.insert(
                name,
                Arc::new(Session::load(entry.path(), files, meta).await?),
            );
        }
        Ok(Arc::new(Self {
            store,
            auth,
            sessions: RwLock::new(sessions),
            admission: Mutex::new(()),
            unwritten: Default::default(),
            completed: Default::default(),
            max_log,
        }))
    }
    pub(crate) async fn get(&self, session: &str) -> Result<Arc<Session>> {
        self.sessions
            .read()
            .await
            .get(session)
            .cloned()
            .ok_or_else(|| missing("session_not_found"))
    }
    /// Whether `s` is still the session called `name`; one waited for may have been removed meanwhile.
    async fn current(&self, name: &str, s: &Arc<Session>) -> bool {
        self.sessions
            .read()
            .await
            .get(name)
            .is_some_and(|v| Arc::ptr_eq(v, s))
    }
    pub(crate) async fn is_parallel(&self, name: &str) -> bool {
        self.get(name).await.is_ok_and(|s| s.parallel())
    }
    fn write_budget(&self, length: u64) -> Result<WriteBudget<'_>> {
        self.unwritten
            .admit(|| fs2::available_space(&self.store.root), length)
    }
    pub async fn authorize(&self, session: &str, headers: &HeaderMap) -> Result<Value> {
        if !valid_id(session) {
            return Err(missing("session_not_found"));
        }
        let bearer = header(headers, "authorization");
        if !bearer.starts_with("Bearer ") || !(20..=100).contains(&bearer.len()) {
            return Err(unauthorized("invalid_upload_token"));
        }
        let active = { self.sessions.read().await.get(session).cloned() };
        let (meta, idle) = if let Some(s) = active {
            (s.meta.read().await.clone(), Some(s.last_progress().await?))
        } else if let Some(receipt) = self.auth.receipt(session).await {
            (receipt, None)
        } else {
            return Err(missing("session_not_found"));
        };
        let device = meta["device_id"]
            .as_str()
            .ok_or_else(|| unauthorized("invalid_upload_token"))?;
        self.auth.check_device(device).await?;
        if meta["expires_at"].as_f64().unwrap_or(0.) <= now()
            || (meta.get("result").is_none() && idle.is_some_and(|v| now() - v > IDLE))
        {
            return Err(ApiError(StatusCode::GONE, "session_expired"));
        }
        if !equal(
            meta["token_hash"].as_str().unwrap_or(""),
            &sha(&bearer[7..]),
        ) {
            return Err(unauthorized("invalid_upload_token"));
        }
        Ok(meta)
    }
    pub async fn begin_device(
        &self,
        headers: &HeaderMap,
        body: &[u8],
        query: bool,
    ) -> Result<(StatusCode, Value)> {
        if body.len() > 65536 {
            return Err(ApiError(StatusCode::PAYLOAD_TOO_LARGE, "request_too_large"));
        }
        let device = self
            .auth
            .authenticate(headers, "POST", "/api/device/uploads", query, body)
            .await?;
        let body: Value = serde_json::from_slice(body).map_err(|_| bad("invalid_batch"))?;
        let files = flatten_batch(
            &body,
            header(headers, "x-rv-checksum") == "sha256-stream",
            self.max_log,
        )?;
        // serde_json's default map is sorted; ASCII-only manifest strings make this identical to Python sort_keys.
        let digest = sha(serde_json::to_vec(&body).unwrap());
        let batch = body["batch_id"].as_str().unwrap();
        let _admission = self.admission.lock().await;
        self.auth.check_device(&device).await?;
        if let Some(receipt) = self.auth.batch_receipt(&device, batch).await {
            if receipt["batch_hash"] != digest {
                return Err(conflict("batch_conflict"));
            }
            return Ok((
                StatusCode::OK,
                json!({"state":"completed","result":receipt["result"]}),
            ));
        }
        // Only the batch's own session is waited for: a write lock on another one would wait for its PUTs and
        // hold back its next ones. A session's device and batch never change.
        let mut found = None;
        let sessions = self.sessions.read().await.clone();
        for (name, s) in sessions {
            let meta = s.meta.read().await;
            if meta["device_id"] == device && meta["batch_id"] == batch {
                drop(meta);
                found = Some((name, s));
                break;
            }
        }
        if let Some((name, s)) = found {
            let _life = s.lifecycle.write().await;
            // Cancelled, registered or dropped while this waited: the receipt or a new session answers.
            if self.current(&name, &s).await {
                let mut meta = s.meta.read().await.clone();
                if meta["batch_hash"] != digest {
                    return Err(conflict("batch_conflict"));
                }
                if meta["expires_at"].as_f64().unwrap_or(0.) <= now()
                    || now() - s.last_progress().await? > IDLE
                    || s.failed()
                {
                    if s.registering()? {
                        return Err(conflict("upload_busy"));
                    }
                    // Python's begin runs expiry cleanup first, so a retried batch starts a new session.
                    remove_session(&s.path).await?;
                    self.sessions.write().await.remove(&name);
                } else if let Some(result) = meta.get("result") {
                    return Ok((StatusCode::OK, json!({"state":"completed","result":result})));
                } else if s.registering()? {
                    // Files may have moved already; offsets would ask for them again.
                    return Err(conflict("upload_busy"));
                } else {
                    if s.parallel() && !wants_parallel(headers) {
                        s.make_sequential(&mut meta).await?;
                    }
                    return Ok((StatusCode::OK, self.issue_token(&s, meta, headers).await?));
                }
            }
        }
        if let Some(receipt) = self.auth.batch_receipt(&device, batch).await {
            if receipt["batch_hash"] != digest {
                return Err(conflict("batch_conflict"));
            }
            return Ok((
                StatusCode::OK,
                json!({"state":"completed","result":receipt["result"]}),
            ));
        }
        if self.auth.receipt_count().await >= 256 {
            return Err(ApiError(
                StatusCode::TOO_MANY_REQUESTS,
                "session_limit_reached",
            ));
        }
        let streaming = files.iter().any(|f| f.sha256.is_none());
        let meta = json!({"device_id":device,"batch_id":batch,"batch_hash":digest,"expires_at":now()+7200.,"streaming":streaming});
        let on = json!(true);
        let marker =
            (wants_parallel(headers) && files.len() <= PARALLEL_FILES).then_some((PARALLEL, &on));
        let s = self.create_with(files, meta, MAX_BATCH, marker).await?;
        let meta = s.meta.read().await.clone();
        Ok((
            StatusCode::CREATED,
            self.issue_token(&s, meta, headers).await?,
        ))
    }
    async fn issue_token(
        &self,
        s: &Session,
        mut meta: Value,
        headers: &HeaderMap,
    ) -> Result<Value> {
        let token = random_token();
        meta["token_hash"] = json!(sha(&token));
        let max = chunk_limit(headers);
        meta["chunk_size"] = json!(max);
        atomic_json(&s.path.join("device.json"), &meta).await?;
        *s.meta.write().await = meta.clone();
        let mut reply = json!({"id":s.path.file_name().unwrap().to_string_lossy(),"token":token,"expires_at":meta["expires_at"],"idle_timeout_seconds":900,"chunk_size":max,"files":s.offsets().await?,"checksum_mode":if meta["streaming"]==true {"sha256-stream"} else {"sha256-manifest"}});
        if s.parallel() {
            reply["parallel_chunks"] = json!(true);
            reply["max_parallel_chunks"] = json!(PARALLEL_CONNECTIONS);
            reply["chunk_window"] = json!(WINDOW);
            reply["min_chunk_size"] = json!(MIN_CHUNK);
        }
        Ok(reply)
    }
    pub async fn begin_browser(&self, body: Value) -> Result<Value> {
        let files: Vec<UploadFile> =
            serde_json::from_value(body["files"].clone()).map_err(|_| bad("invalid_files"))?;
        if files.is_empty() || files.len() > 100 {
            return Err(bad("invalid_files"));
        }
        for f in &files {
            if f.size == 0 {
                return Err(bad("invalid_file"));
            }
            split_name(&f.name)?;
        }
        let _admission = self.admission.lock().await;
        let s = self
            .create(files, json!({"expires_at":now()+7200.}), self.max_log)
            .await?;
        Ok(json!({"id":s.path.file_name().unwrap().to_string_lossy(),"chunk_size":2*1024*1024}))
    }
    /// A browser session for files whose names the caller has validated (imports, multipart).
    pub(crate) async fn create_browser(&self, files: Vec<UploadFile>) -> Result<Arc<Session>> {
        let _admission = self.admission.lock().await;
        self.create(files, json!({"expires_at":now()+7200.}), self.max_log)
            .await
    }
    /// A browser session that carries `marker` from the moment it exists (an import fed by the server itself,
    /// whose leftovers startup removes by that file).
    pub(crate) async fn create_marked(
        &self,
        files: Vec<UploadFile>,
        marker: (&str, &Value),
    ) -> Result<Arc<Session>> {
        let _admission = self.admission.lock().await;
        self.create_with(
            files,
            json!({"expires_at":now()+7200.}),
            self.max_log,
            Some(marker),
        )
        .await
    }
    pub(crate) async fn forget(&self, session: &str) {
        self.sessions.write().await.remove(session);
    }
    async fn create(&self, files: Vec<UploadFile>, meta: Value, max: u64) -> Result<Arc<Session>> {
        self.create_with(files, meta, max, None).await
    }
    async fn create_with(
        &self,
        files: Vec<UploadFile>,
        meta: Value,
        max: u64,
        marker: Option<(&str, &Value)>,
    ) -> Result<Arc<Session>> {
        let total = files
            .iter()
            .try_fold(0u64, |a, f| a.checked_add(f.size))
            .ok_or_else(|| bad("batch_too_large"))?;
        if total > max {
            return Err(ApiError(StatusCode::PAYLOAD_TOO_LARGE, "batch_too_large"));
        }
        if self.sessions.read().await.len() >= 32 {
            return Err(ApiError(
                StatusCode::TOO_MANY_REQUESTS,
                "session_limit_reached",
            ));
        }
        // Until its manifest is on disk, an admitted session's route is invisible to a finish's
        // eviction guards (Python admits and creates under `registration_lock`). Callers hold
        // `admission` first; a finish takes only `registration`, so the order never inverts.
        let _registration = self.store.registration.lock().await;
        // Chunks are moved into place when finished, so no second copy needs room.
        let names = files.iter().map(|f| f.name.clone()).collect::<Vec<_>>();
        let amount =
            crate::storage::admit(&self.store, total, &names, false, &BTreeSet::new(), None)
                .await?;
        let name = id();
        let path = self.store.root.join(".uploads").join(&name);
        // A session folder becomes visible complete or not at all, so startup never meets half of one.
        let staging = path.with_extension("creating");
        tokio::fs::create_dir(&staging).await?;
        let result = async {
            atomic_json(&staging.join("manifest.json"), &files).await?;
            atomic_json(
                &staging.join("reservation.json"),
                &json!({"bytes":amount,"expires_at":meta["expires_at"]}),
            )
            .await?;
            if meta.get("device_id").is_some() {
                atomic_json(&staging.join("device.json"), &meta).await?;
            }
            if let Some((name, value)) = marker {
                atomic_json(&staging.join(name), value).await?;
            }
            tokio::fs::rename(&staging, &path).await?;
            sync_dir(path.parent().unwrap()).await
        }
        .await;
        if let Err(e) = result {
            let _ = tokio::fs::remove_dir_all(&staging).await;
            return Err(e.into());
        }
        let session = Arc::new(Session::load(path, files, meta).await?);
        self.sessions.write().await.insert(name, session.clone());
        Ok(session)
    }
    pub(crate) async fn check_session(
        &self,
        s: &Session,
        device: bool,
        headers: &HeaderMap,
    ) -> Result<()> {
        if device {
            self.authorize(s.path.file_name().unwrap().to_str().unwrap(), headers)
                .await?;
        } else if s.meta.read().await.get("device_id").is_some() {
            return Err(missing("session_not_found"));
        }
        let meta = s.meta.read().await;
        if meta["expires_at"].as_f64().unwrap_or(0.) <= now()
            || now() - s.last_progress().await? > IDLE
        {
            return Err(ApiError(StatusCode::GONE, "session_expired"));
        }
        Ok(())
    }
    pub async fn status(&self, name: &str, headers: &HeaderMap) -> Result<Value> {
        let meta = self.authorize(name, headers).await?;
        if let Some(result) = meta.get("result") {
            return Ok(json!({"state":"completed","result":result}));
        }
        let Ok(s) = self.get(name).await else {
            // Registered or removed since it was authorized.
            return self
                .authorize(name, headers)
                .await?
                .get("result")
                .map(|result| json!({"state":"completed","result":result}))
                .ok_or_else(|| missing("session_not_found"));
        };
        let _life = s.lifecycle.read().await;
        // The wait may have been for a finish, a removal or a new token.
        let meta = self.authorize(name, headers).await?;
        if let Some(result) = meta.get("result") {
            return Ok(json!({"state":"completed","result":result}));
        }
        if s.registering()? {
            return Err(conflict("upload_busy"));
        }
        if s.failed() {
            return Err(missing("session_not_found"));
        }
        Ok(
            json!({"id":name,"state":"uploading","expires_at":meta["expires_at"],"files":s.offsets().await?}),
        )
    }
    pub async fn chunk(
        &self,
        name: &str,
        index: usize,
        offset: Option<u64>,
        body: &[u8],
        device: bool,
        headers: &HeaderMap,
    ) -> Result<Value> {
        let bytes = axum::body::Bytes::copy_from_slice(body);
        let timeout = std::time::Duration::from_secs(120);
        self.chunk_body(
            name,
            index,
            offset,
            ChunkBody::new(bytes.into(), timeout, timeout),
            device,
            headers,
        )
        .await
    }
    pub(crate) async fn chunk_body(
        &self,
        name: &str,
        index: usize,
        offset: Option<u64>,
        body: ChunkBody,
        device: bool,
        headers: &HeaderMap,
    ) -> Result<Value> {
        let result = self
            .write_chunk(name, index, offset, body, device, headers)
            .await;
        if let Ok(s) = self.get(name).await {
            // A parallel session is marked by the chunk that failed, and its last request to end removes it.
            let failed = if s.parallel() {
                s.failed()
            } else {
                result.as_ref().is_err_and(storage_failure)
            };
            if failed {
                self.release(name).await;
            }
        }
        result
    }
    /// Python drops a session whose chunk failed on storage once no other request still uses it,
    /// releasing its reservation; the uploader then starts the batch again.
    async fn release(&self, name: &str) {
        let Ok(s) = self.get(name).await else {
            return;
        };
        let Ok(_life) = s.lifecycle.try_write() else {
            return;
        };
        if s.registering().unwrap_or(true) || remove_session(&s.path).await.is_err() {
            return;
        }
        self.sessions.write().await.remove(name);
    }
    async fn write_chunk(
        &self,
        name: &str,
        index: usize,
        offset: Option<u64>,
        mut body: ChunkBody,
        device: bool,
        headers: &HeaderMap,
    ) -> Result<Value> {
        if device {
            let meta = self.authorize(name, headers).await?;
            if meta.get("result").is_some() {
                return Err(conflict("session_completed"));
            }
        }
        let s = self.get(name).await?;
        let _life = s.lifecycle.read().await;
        // Journaled files were verified and may have moved; writing here would put unverified ones in their place.
        if s.registering()? {
            return Err(conflict("upload_busy"));
        }
        if s.failed() {
            return Err(missing("session_not_found"));
        }
        let parallel = s.parallel();
        let file = s
            .files
            .get(index)
            .ok_or_else(|| missing("session_not_found"))?;
        let start = std::time::Instant::now();
        let _file = if parallel {
            None
        } else {
            Some(s.file_locks[index].lock().await)
        };
        let lock_wait = start.elapsed();
        self.check_session(&s, device, headers).await?;
        if s.meta.read().await.get("result").is_some() {
            return Err(conflict("session_completed"));
        }
        let offset = offset.ok_or_else(|| bad("invalid_offset"))?;
        let max = if device {
            s.meta.read().await["chunk_size"]
                .as_u64()
                .unwrap_or(256 * 1024)
        } else {
            2 * 1024 * 1024
        };
        // The HTTP boundary collects unknown-length PUTs under the route limit.
        let length = body.length().ok_or_else(|| bad("invalid_chunk"))?;
        let end = offset
            .checked_add(length)
            .ok_or_else(|| bad("invalid_chunk"))?;
        if length == 0 || length > max || end > file.size {
            return Err(bad("invalid_chunk"));
        }
        let _receiving = Receiving::new(&s.active[index]);
        if parallel {
            if length < MIN_CHUNK && end != file.size {
                return Err(bad("invalid_chunk"));
            }
            let result = self
                .write_range(&s, index, (offset, end), body, headers)
                .await;
            // Marked while this request still holds the lifecycle, so no begin can renew the session first.
            if result.as_ref().is_err_and(storage_failure) {
                s.failed.store(true, Ordering::Release);
            }
            return result;
        }
        let path = s.path.join(index.to_string());
        let current = match tokio::fs::metadata(&path).await {
            Ok(m) => m.len(),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => 0,
            Err(e) => return Err(e.into()),
        };
        s.received[index].store(current, Ordering::Release);
        if offset < current && end <= current {
            let mut f = tokio::fs::File::open(&path).await?;
            f.seek(std::io::SeekFrom::Start(offset)).await?;
            let mut existing = vec![0; length.min(64 * 1024) as usize];
            while let Some(frame) = body.next().await? {
                s.count_wire(frame.len());
                for part in frame.chunks(existing.len()) {
                    f.read_exact(&mut existing[..part.len()]).await?;
                    if existing[..part.len()] != *part {
                        return Err(conflict("offset_conflict"));
                    }
                }
            }
            self.check_session(&s, device, headers).await?;
            return Ok(json!({"received":end}));
        }
        if offset != current {
            return Err(conflict("offset_conflict"));
        }
        let mut budget = self.write_budget(length)?;
        let write = std::time::Instant::now();
        let mut opts = tokio::fs::OpenOptions::new();
        opts.create(true).append(true);
        #[cfg(unix)]
        opts.mode(0o600);
        let mut f = opts.open(path).await?;
        // Only device PUTs write frames before the full request has arrived. A process
        // kill can interrupt them even when the HTTP future itself is cancellation-safe.
        let pending = s.path.join(format!("{index}-{current}.pending"));
        if device {
            tokio::fs::File::create_new(&pending).await?;
        }
        // Keep file_write_us comparable to buffered uploads: exclude time awaiting the sender.
        let mut write_time = write.elapsed();
        let outcome: Result<()> = async {
            while let Some(frame) = body.next().await? {
                s.count_wire(frame.len());
                let started = std::time::Instant::now();
                f.write_all(&frame).await?;
                // tokio's `write_all` can return before the file system has the bytes.
                f.flush().await?;
                budget.wrote(frame.len() as u64);
                write_time += started.elapsed();
            }
            let started = std::time::Instant::now();
            // Flush reports errors from tokio's buffered writes before acknowledging a chunk.
            f.flush().await?;
            write_time += started.elapsed();
            self.check_session(&s, device, headers).await?;
            let started = std::time::Instant::now();
            if device {
                tokio::fs::remove_file(&pending).await?;
            }
            crate::fault::point("chunk_before_sync");
            // Browser manifests may omit checksums. Preserve their durable resume prefix.
            // Device files are synced and checked against the sender's digest before publication.
            if !device {
                f.sync_data().await?;
            }
            write_time += started.elapsed();
            Ok(())
        }
        .await;
        if let Err(error) = outcome {
            // Wait for any outstanding write before truncating and releasing the file lock.
            let _ = f.flush().await;
            if let Err(truncate_error) = f.set_len(current).await {
                tracing::warn!("upload_chunk_rollback_failed");
                return Err(if error.0 == StatusCode::INSUFFICIENT_STORAGE {
                    error
                } else {
                    truncate_error.into()
                });
            }
            if device {
                tokio::fs::remove_file(&pending).await?;
            }
            return Err(error);
        }
        s.received[index].store(end, Ordering::Release);
        s.progressed_ms
            .fetch_max((now() * 1000.) as u64, Ordering::AcqRel);
        crate::fault::point("chunk_after_sync");
        tracing::info!(
            file_lock_wait_us = lock_wait.as_micros() as u64,
            file_write_us = write_time.as_micros() as u64,
            bytes = length,
            "upload_chunk_committed"
        );
        Ok(json!({"received":end}))
    }
    /// A chunk of a parallel session. Its missing bytes are claimed, written in place and only then recorded as
    /// stored; bytes stored before are compared, never written. A failed chunk stays unrecorded and is sent again.
    async fn write_range(
        &self,
        s: &Arc<Session>,
        index: usize,
        (offset, end): (u64, u64),
        mut body: ChunkBody,
        headers: &HeaderMap,
    ) -> Result<Value> {
        let started = std::time::Instant::now();
        let claim = Claim::new(s.clone(), index, offset, end)?;
        let missing: Arc<[(u64, u64)]> = claim.missing.as_slice().into();
        let mut budget = self.write_budget(missing.iter().map(|m| m.1 - m.0).sum())?;
        let path = s.path.join(index.to_string());
        let write = !missing.is_empty();
        let file = blocking(move || {
            let mut options = std::fs::OpenOptions::new();
            options.read(true).write(write).create(write);
            #[cfg(unix)]
            std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
            options.open(path).map(Arc::new)
        })
        .await?;
        let mut at = offset;
        while let Some(frame) = body.next().await? {
            s.count_wire(frame.len());
            let length = frame.len() as u64;
            if length > end - at {
                return Err(bad("invalid_chunk"));
            }
            let (file, missing) = (file.clone(), missing.clone());
            let written = blocking(move || store_frame(&file, &missing, at, &frame))
                .await?
                .ok_or_else(|| conflict("offset_conflict"))?;
            budget.wrote(written);
            at += length;
        }
        if at != end {
            return Err(bad("invalid_chunk"));
        }
        self.check_session(s, true, headers).await?;
        if write {
            crate::fault::point("chunk_before_sync");
            blocking(move || claim.commit(offset, end)).await?;
            s.progressed_ms
                .fetch_max((now() * 1000.) as u64, Ordering::AcqRel);
            crate::fault::point("chunk_after_sync");
            tracing::info!(
                chunk_us = started.elapsed().as_micros() as u64,
                bytes = end - offset,
                "upload_range_committed"
            );
        }
        Ok(json!({"received":end}))
    }
    pub async fn cancel(&self, name: &str, device: bool, headers: &HeaderMap) -> Result<Value> {
        if device {
            let meta = self.authorize(name, headers).await?;
            if let Some(result) = meta.get("result") {
                return Ok(json!({"state":"completed","result":result}));
            }
        }
        let s = self.get(name).await?;
        let _life = s
            .lifecycle
            .try_write()
            .map_err(|_| conflict("upload_busy"))?;
        self.check_session(&s, device, headers).await?;
        if s.registering()? {
            return Err(conflict("upload_busy"));
        }
        remove_session(&s.path).await?;
        self.sessions.write().await.remove(name);
        Ok(json!({"deleted":name}))
    }
    pub async fn finish(
        &self,
        name: &str,
        device: bool,
        headers: &HeaderMap,
        body: Value,
    ) -> std::result::Result<(StatusCode, Value), FinishError> {
        if device {
            let meta = self.authorize(name, headers).await?;
            if let Some(result) = meta.get("result") {
                return Ok((StatusCode::OK, result.clone()));
            }
        }
        let Ok(s) = self.get(name).await else {
            // Another finish may have ended since the first check; its receipt has the result.
            if device && let Some(result) = self.authorize(name, headers).await?.get("result") {
                return Ok((StatusCode::OK, result.clone()));
            }
            return Err(missing("session_not_found").into());
        };
        let _life = s
            .lifecycle
            .try_write()
            .map_err(|_| conflict("upload_busy"))?;
        // Another finish may have registered the session since it was authorized.
        if let Some(result) = s.meta.read().await.get("result") {
            return Ok((StatusCode::OK, result.clone()));
        }
        self.check_session(&s, device, headers).await?;
        if s.failed() {
            return Err(missing("session_not_found").into());
        }
        let plan_path = s.path.join("commit.json");
        // Registration is separate from all UI/authentication and chunk locks.
        let registration;
        // Starts only once every file is complete, so a refused early finish never reads as one.
        let _finishing;
        let plan: Value = if s.registering()? {
            _finishing = Finishing::new(&s.finishing);
            registration = self.store.registration.lock().await;
            read_json(&plan_path).await?
        } else {
            let streaming = s.meta.read().await["streaming"] == true;
            let hashes = if streaming {
                let hashes = body["sha256"]
                    .as_array()
                    .filter(|h| {
                        h.len() == s.files.len()
                            && h.iter().all(|v| v.as_str().is_some_and(valid_hash))
                    })
                    .ok_or_else(|| bad("invalid_file"))?;
                if body.as_object().is_none_or(|v| v.len() != 1) {
                    return Err(bad("invalid_file").into());
                }
                // Python's device finish refuses a body contradicting the manifest before
                // registration starts, so this session stays.
                if s.files
                    .iter()
                    .zip(hashes)
                    .any(|(f, h)| f.sha256.as_deref().is_some_and(|v| Some(v) != h.as_str()))
                {
                    return Err(
                        ApiError(StatusCode::UNPROCESSABLE_ENTITY, "checksum_mismatch").into(),
                    );
                }
                Some(hashes)
            } else {
                None
            };
            for (i, f) in s.files.iter().enumerate() {
                if s.parallel() && s.part(i).done.rows() != [(0, f.size)] {
                    return Err(conflict("incomplete_upload").into());
                }
                if tokio::fs::metadata(s.path.join(i.to_string()))
                    .await
                    .map(|m| m.len())
                    .unwrap_or(0)
                    != f.size
                {
                    return Err(conflict("incomplete_upload").into());
                }
            }
            _finishing = Finishing::new(&s.finishing);
            // From here on Python's `finish_upload` removes the session in every outcome, so the
            // uploader's next begin of the batch uploads it again instead of meeting the same
            // stored bytes until the idle expiry. `upload_busy` is HARS's retryable wait.
            let verified: std::result::Result<Vec<String>, FinishError> = async {
                let mut digests = Vec::new();
                for (i, f) in s.files.iter().enumerate() {
                    let path = s.path.join(i.to_string());
                    // Also covers a restart between the last write and finish: no in-memory
                    // "synced" flag or on-disk length is trusted as proof of durability.
                    if device {
                        crate::fault::point("finish_before_file_sync");
                        tokio::fs::OpenOptions::new()
                            .write(true)
                            .open(&path)
                            .await?
                            .sync_data()
                            .await?;
                        crate::fault::point("finish_after_file_sync");
                    }
                    let digest = file_hash(&path).await?;
                    let expected = hashes
                        .map(|v| v[i].as_str().unwrap())
                        .or(f.sha256.as_deref());
                    if expected.is_some_and(|v| v != digest) {
                        return Err(ApiError(
                            StatusCode::UNPROCESSABLE_ENTITY,
                            "checksum_mismatch",
                        )
                        .into());
                    }
                    let (_, kind, _) = split_name(&f.name)?;
                    if kind.ends_with(".mp4") || kind.ends_with(".hevc") {
                        crate::media::validate_upload(&path, &kind)
                            .await
                            .map_err(|_| {
                                FinishError(
                                    StatusCode::BAD_REQUEST,
                                    "invalid_file",
                                    Some(InvalidFileDetail::new(i, f.name.clone(), kind.clone())),
                                )
                            })?;
                    }
                    digests.push(digest);
                }
                Ok(digests)
            }
            .await;
            let digests = match verified {
                Ok(v) => v,
                Err(e) => return Err(self.discard(name, &s, e).await),
            };
            // The archive is probed before any lock, and only for re-uploads of archived recordings.
            let archived = self.archived_matches(&digests).await;
            let reachable = self.archive_reachable(!archived.is_empty()).await;
            // Registration never holds a shared UI/authentication lock. Hashing already completed.
            registration = self.store.registration.lock().await;
            let planned: Result<Value> = async {
                self.check_session(&s, device, headers).await?;
                let plan = self.plan(&s, &digests, &archived, reachable).await?;
                if ["records", "updates"]
                    .iter()
                    .any(|k| plan[k].as_array().is_some_and(|v| !v.is_empty()))
                {
                    // Everything is received and verified: only now may old recordings make room,
                    // never one this upload matched (Python `protected_ids`).
                    let names = s.files.iter().map(|f| f.name.clone()).collect::<Vec<_>>();
                    let duplicates = plan["result"]["duplicates"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .chain(plan["updates"].as_array().into_iter().flatten())
                        .filter_map(|d| d["id"].as_str().map(str::to_owned))
                        .collect();
                    crate::storage::admit_reserved(
                        &self.store,
                        0,
                        &names,
                        true,
                        &duplicates,
                        Some(&registration),
                        Some(name),
                    )
                    .await?;
                }
                atomic_json(&plan_path, &plan).await?;
                Ok(plan)
            }
            .await;
            let plan = match planned {
                Ok(v) => v,
                Err(e) if s.registering().unwrap_or(true) => return Err(e.into()),
                Err(e) => return Err(self.discard(name, &s, e.into()).await),
            };
            crate::fault::point("finish_after_journal");
            plan
        };
        let result = self.apply_plan(name, &s, &plan, device).await?;
        drop(registration);
        Ok((StatusCode::CREATED, result))
    }
    /// Drops a session whose registration failed (the caller holds its lifecycle lock) and
    /// returns the failure to answer with.
    async fn discard(&self, name: &str, s: &Session, error: FinishError) -> FinishError {
        if error.1 == "upload_busy" {
            return error;
        }
        if remove_session(&s.path).await.is_ok() {
            self.sessions.write().await.remove(name);
        }
        error
    }
    async fn apply_plan(
        &self,
        name: &str,
        s: &Session,
        plan: &Value,
        device: bool,
    ) -> Result<Value> {
        for entry in plan["moves"].as_array().unwrap() {
            let source = s.path.join(entry["index"].as_u64().unwrap().to_string());
            let target = self
                .store
                .root
                .join(entry["id"].as_str().unwrap())
                .join(entry["kind"].as_str().unwrap());
            tokio::fs::create_dir_all(target.parent().unwrap()).await?;
            if source.exists() {
                tokio::fs::rename(&source, &target).await?;
                crate::fault::point("finish_after_move");
            } else if file_hash(&target).await? != entry["sha256"].as_str().unwrap() {
                return Err(conflict("checksum_mismatch"));
            }
        }
        for meta in plan["records"].as_array().unwrap() {
            self.store.save_meta(meta.clone()).await?;
        }
        let mut updated = vec![];
        for update in plan["updates"].as_array().into_iter().flatten() {
            updated.push(crate::recording_update::apply(&self.store, update).await?);
        }
        crate::fault::point("finish_before_receipt");
        let mut result = plan["result"].clone();
        result["updated"] = json!(updated);
        if device {
            let mut receipt = s.meta.read().await.clone();
            receipt["result"] = result.clone();
            self.auth.save_receipt(name, receipt.clone()).await?;
            *s.meta.write().await = receipt;
        }
        crate::fault::point("finish_after_receipt");
        // Receipt is durable before removing the resumable session and reservation.
        remove_session(&s.path).await?;
        // Recorded before the session goes, and read after it: `device_progress` always finds one of the two.
        if s.device {
            let count = |k: &str| result[k].as_array().map_or(0, Vec::len);
            let at_ms = now_ms();
            self.completed.record(Completed {
                key: s.key,
                bytes: s.files.iter().map(|f| f.size).sum(),
                elapsed_ms: at_ms.saturating_sub(s.started_ms),
                added: count("logs"),
                updated: count("updated"),
                duplicates: count("duplicates"),
                at_ms,
            });
        }
        self.sessions.write().await.remove(name);
        Ok(result)
    }
    pub async fn recover_commits(&self) -> Result<usize> {
        let sessions = self
            .sessions
            .read()
            .await
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect::<Vec<_>>();
        let mut recovered = 0;
        for (name, s) in sessions {
            let Ok(_life) = s.lifecycle.try_write() else {
                continue;
            };
            let path = s.path.join("commit.json");
            if !s.registering()? {
                continue;
            }
            let _registration = self.store.registration.lock().await;
            let plan: Value = read_json(&path).await?;
            let device = s.meta.read().await.get("device_id").is_some();
            self.apply_plan(&name, &s, &plan, device).await?;
            recovered += 1;
        }
        Ok(recovered)
    }
    /// Whether the archive answers, decided before the registration lock. A re-upload of archived recordings probes
    /// it here: their files were just resolved through Drive's read trust, which outlasts the 10 s probe cache that
    /// `last_state` reads, so `last_state` alone refused every such upload once the cache ran out.
    async fn archive_reachable(&self, matched: bool) -> bool {
        let Some(archive) = self.store.archive() else {
            return false;
        };
        let connected = Some(crate::archive::State::Connected);
        if matched {
            use crate::archive::ArchiveRead;
            Some(archive.backend().probe(true).await.state) == connected
        } else {
            archive.last_state() == connected
        }
    }
    /// Python `archived_matches`: archived recordings whose log has one of these hashes, with the
    /// states of their archived files (resolved here, outside every lock).
    async fn archived_matches(&self, digests: &[String]) -> ArchivedMatches {
        let mut out = ArchivedMatches::new();
        let Some(archive) = self.store.archive() else {
            return out;
        };
        let metas = self
            .store
            .records
            .read()
            .await
            .values()
            .cloned()
            .collect::<Vec<_>>();
        for meta in metas.iter().filter(|m| crate::storage::archived(m)) {
            let entry = crate::archive::index::entry(meta, "rlog.zst");
            let digest = if crate::archive::index::is_archived_location(
                entry["location"].as_str().unwrap_or("local"),
            ) {
                entry["sha256"].as_str()
            } else {
                meta["content_hashes"]["rlog.zst"]["sha256"].as_str()
            };
            if digest.is_some_and(|d| digests.iter().any(|x| x == d)) {
                let id = meta["id"].as_str().unwrap_or_default().to_owned();
                out.insert(
                    id,
                    crate::recording_update::archived_states(&archive, meta).await,
                );
            }
        }
        out
    }
    async fn plan(
        &self,
        s: &Session,
        digests: &[String],
        archived: &ArchivedMatches,
        reachable: bool,
    ) -> Result<Value> {
        let mut groups: BTreeMap<String, Vec<(usize, String, String)>> = BTreeMap::new();
        for (i, f) in s.files.iter().enumerate() {
            let (group, kind, label) = split_name(&f.name)?;
            groups.entry(group).or_default().push((i, kind, label));
        }
        let mut existing = self
            .store
            .records
            .read()
            .await
            .values()
            .cloned()
            .collect::<Vec<_>>();
        // Failed peer journals must be recovered before their records can be claimed.
        let peers = self
            .sessions
            .read()
            .await
            .values()
            .cloned()
            .collect::<Vec<_>>();
        for peer in peers {
            let p = peer.path.join("commit.json");
            if p.try_exists()? {
                let plan: Value = read_json(&p).await?;
                let updating = plan["updates"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|u| existing.iter().find(|m| m["id"] == u["id"]));
                if plan["records"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .chain(updating)
                    .any(|m| {
                        digests
                            .iter()
                            .any(|d| m["content_hashes"]["rlog.zst"]["sha256"] == *d)
                    })
                {
                    return Err(conflict("upload_busy"));
                }
            }
        }
        let mut records = Vec::new();
        let mut moves = Vec::new();
        let mut duplicates = Vec::new();
        let mut updates = Vec::new();
        let mut planned_kinds: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
        for group in groups.values() {
            let mut kinds = BTreeSet::new();
            let mut cameras = BTreeSet::new();
            for (_, kind, _) in group {
                if !kinds.insert(kind) || camera(kind).is_some_and(|c| !cameras.insert(c)) {
                    return Err(bad("duplicate_file"));
                }
            }
            let log = group
                .iter()
                .find(|(_, kind, _)| kind == "rlog.zst")
                .ok_or_else(|| bad("rlog_required"))?;
            if let Some(old) = existing
                .iter_mut()
                .find(|m| m["content_hashes"]["rlog.zst"]["sha256"] == digests[log.0])
            {
                let old_id = old["id"].as_str().unwrap_or_default().to_owned();
                let folder = self.store.root.join(&old_id);
                let incoming = group
                    .iter()
                    .map(|(i, kind, _)| (kind.clone(), digests[*i].clone()))
                    .collect::<BTreeMap<_, _>>();
                let known = old["content_hashes"]
                    .as_object()
                    .into_iter()
                    .flatten()
                    .filter_map(|(k, v)| Some((k.clone(), v["sha256"].as_str()?.to_owned())))
                    .collect::<BTreeMap<_, _>>();
                let planned = planned_kinds.entry(old_id.clone()).or_default();
                let added = crate::recording_update::additional_videos(
                    &folder, old, &incoming, &known, planned,
                );
                if added.is_empty() {
                    let video_differs = group.iter().any(|(i, k, _)| {
                        crate::recording_update::VIDEO_KINDS.contains(&k.as_str())
                            && known.get(k) != Some(&digests[*i])
                    });
                    duplicates
                        .push(json!({"id":old["id"],"name":log.2,"video_differs":video_differs}));
                    continue;
                }
                let states = archived.get(&old_id);
                if let Some(refused) = crate::recording_update::refusal(old, reachable, states) {
                    return Err(refused);
                }
                let restored =
                    crate::recording_update::restored(&folder, &added, &incoming, &known);
                let mut rows = vec![];
                for kind in &added {
                    let (i, _, _) = group.iter().find(|(_, k, _)| k == kind).unwrap();
                    let name = s.files[*i].name.rsplit('/').next().unwrap().to_owned();
                    moves.push(json!({"index":i,"id":old_id,"kind":kind,"sha256":digests[*i]}));
                    old["files"][kind] = json!(name);
                    old["content_hashes"][kind] = json!({"sha256":digests[*i]});
                    planned.insert(kind.clone());
                    rows.push((*i, kind.clone(), name, digests[*i].clone()));
                }
                updates.push(crate::recording_update::entry(
                    old,
                    restored,
                    &rows,
                    &crate::recording_update::available_originals(states),
                ));
                continue;
            }
            let record = id();
            let mut files = serde_json::Map::new();
            let mut content = serde_json::Map::new();
            let mut total = 0;
            for (i, kind, _) in group {
                files.insert(
                    kind.clone(),
                    json!(s.files[*i].name.rsplit('/').next().unwrap()),
                );
                let file_meta = tokio::fs::metadata(s.path.join(i.to_string())).await?;
                let mtime = file_meta
                    .modified()?
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_nanos() as u64;
                content.insert(
                    kind.clone(),
                    json!({"size":s.files[*i].size,"mtime_ns":mtime,"sha256":digests[*i]}),
                );
                total += s.files[*i].size;
                moves.push(json!({"index":i,"id":record,"kind":kind,"sha256":digests[*i]}));
            }
            let meta = json!({"id":record,"name":log.2,"uploaded":now(),"status":"unconverted","video":group.iter().any(|(_,k,_)|camera(k).is_some()),"bytes":total,"files":files,"error":null,"content_hashes":content});
            existing.push(meta.clone());
            records.push(meta);
        }
        // `updated` is filled in when the journal is applied: it shows the recordings as saved.
        Ok(
            json!({"records":records,"moves":moves,"updates":updates,"result":{"logs":records,"duplicates":duplicates,"updated":[]}}),
        )
    }
    pub async fn cleanup(&self) -> Result<usize> {
        let _admission = self.admission.lock().await;
        let peers = self
            .sessions
            .read()
            .await
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect::<Vec<_>>();
        let mut removed = 0;
        for (name, s) in peers {
            let Ok(_life) = s.lifecycle.try_write() else {
                continue;
            };
            if s.registering()? {
                continue;
            } // A registration journal is never expired/deleted.
            let meta = s.meta.read().await.clone();
            let revoked = match meta["device_id"].as_str() {
                Some(device) => self.auth.check_device(device).await.is_err(),
                None => false,
            };
            if revoked
                || s.failed()
                || meta["expires_at"].as_f64().unwrap_or(0.) <= now()
                || now() - s.last_progress().await? > IDLE
            {
                remove_session(&s.path).await?;
                self.sessions.write().await.remove(&name);
                removed += 1;
            }
        }
        Ok(removed)
    }
    /// Python `cleanup_uploads(force=True)`: every incomplete browser session goes now; device
    /// sessions only once expired. Sessions being registered or receiving a chunk are spared.
    pub async fn discard_incomplete(&self) -> Result<u64> {
        let _admission = self.admission.lock().await;
        let peers = self
            .sessions
            .read()
            .await
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect::<Vec<_>>();
        let mut removed = 0;
        for (name, s) in peers {
            let Ok(_life) = s.lifecycle.try_write() else {
                continue;
            };
            if s.registering()? {
                continue;
            }
            let meta = s.meta.read().await.clone();
            let expired = meta["expires_at"].as_f64().unwrap_or(0.) <= now()
                || now() - s.last_progress().await? > IDLE;
            if meta.get("device_id").is_some() && !expired {
                continue;
            }
            let path = s.path.clone();
            removed += tokio::task::spawn_blocking(move || crate::store::directory_size(&path))
                .await
                .map_err(std::io::Error::other)??;
            remove_session(&s.path).await?;
            self.sessions.write().await.remove(&name);
        }
        Ok(removed)
    }
    /// Device uploads under way or just completed, for the library page's banner. None when there are none.
    pub async fn device_progress(&self) -> Option<Value> {
        let sessions = self
            .sessions
            .read()
            .await
            .values()
            .cloned()
            .collect::<Vec<_>>();
        let now_ms = now_ms();
        device_uploads(&sessions, now_ms, || self.completed.list(now_ms))
    }
    pub async fn snapshot(&self) -> (u64, Value) {
        let (reserved, progress) = self.list_progress().await;
        (reserved, Self::progress_json(progress))
    }

    pub(crate) fn progress_json((received, total): (u64, u64)) -> Value {
        if total == 0 {
            Value::Null
        } else {
            json!({"received_bytes":received,"total_bytes":total})
        }
    }

    pub(crate) async fn list_progress(&self) -> (u64, (u64, u64)) {
        let sessions = self
            .sessions
            .read()
            .await
            .values()
            .cloned()
            .collect::<Vec<_>>();
        let mut reserved = 0;
        let mut total = 0;
        let mut received = 0;
        for s in sessions {
            let size = s.files.iter().map(|f| f.size).sum::<u64>();
            let done = s
                .received
                .iter()
                .zip(&s.files)
                .map(|(v, f)| v.load(Ordering::Acquire).min(f.size))
                .sum::<u64>();
            reserved += size.saturating_sub(done) + 65536;
            if now() - s.progressed_ms.load(Ordering::Acquire) as f64 / 1000. < 30. {
                total += size;
                received += done;
            }
        }
        (reserved, (received, total))
    }
}
/// `completed` is read only after every session was looked at. A finish records its result before it lets go of the
/// session, so one that ends in between is in both and counted as completed; the other order could miss it in both.
fn device_uploads(
    sessions: &[Arc<Session>],
    now_ms: u64,
    completed: impl FnOnce() -> Vec<Completed>,
) -> Option<Value> {
    let mut active = sessions
        .iter()
        .filter_map(|s| Some((s.key, s.device_progress(now_ms)?)))
        .collect::<Vec<_>>();
    let completed = completed();
    active.retain(|(key, _)| completed.iter().all(|c| c.key != *key));
    if active.is_empty() && completed.is_empty() {
        return None;
    }
    let active = active.into_iter().map(|(_, v)| v).collect::<Vec<_>>();
    Some(json!({"active":active,"completed":completed}))
}
fn storage_failure(error: &ApiError) -> bool {
    matches!(
        error.0,
        StatusCode::INSUFFICIENT_STORAGE | StatusCode::INTERNAL_SERVER_ERROR
    )
}
fn chunk_limit(headers: &HeaderMap) -> u64 {
    header(headers, "x-rv-max-chunk")
        .parse::<u64>()
        .ok()
        .filter(|v| *v >= 1)
        .unwrap_or(256 * 1024)
        .min(8 * 1024 * 1024)
}
fn wants_parallel(headers: &HeaderMap) -> bool {
    header(headers, "x-rv-parallel") == "1" && chunk_limit(headers) >= MIN_CHUNK
}
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> std::io::Result<T> + Send + 'static,
) -> std::io::Result<T> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(std::io::Error::other)?
}
#[cfg(unix)]
fn read_at(file: &std::fs::File, into: &mut [u8], at: u64) -> std::io::Result<()> {
    std::os::unix::fs::FileExt::read_exact_at(file, into, at)
}
#[cfg(unix)]
fn write_at(file: &std::fs::File, bytes: &[u8], at: u64) -> std::io::Result<()> {
    std::os::unix::fs::FileExt::write_all_at(file, bytes, at)
}
// Each chunk has its own handle, so moving the cursor affects no other one.
#[cfg(not(unix))]
fn read_at(mut file: &std::fs::File, into: &mut [u8], at: u64) -> std::io::Result<()> {
    use std::io::{Read, Seek};
    file.seek(std::io::SeekFrom::Start(at))?;
    file.read_exact(into)
}
#[cfg(not(unix))]
fn write_at(mut file: &std::fs::File, bytes: &[u8], at: u64) -> std::io::Result<()> {
    use std::io::{Seek, Write};
    file.seek(std::io::SeekFrom::Start(at))?;
    file.write_all(bytes)
}
/// Writes the bytes of `frame` that are in `missing` and compares the others with the file. Returns how many were
/// written, or `None` when a stored byte differs.
fn store_frame(
    file: &std::fs::File,
    missing: &[(u64, u64)],
    at: u64,
    frame: &[u8],
) -> std::io::Result<Option<u64>> {
    let end = at + frame.len() as u64;
    let slice = |from: u64, to: u64| &frame[(from - at) as usize..(to - at) as usize];
    let same = |from: u64, to: u64| {
        let mut stored = [0; 16 * 1024];
        let mut position = from;
        for part in slice(from, to).chunks(stored.len()) {
            read_at(file, &mut stored[..part.len()], position)?;
            if stored[..part.len()] != *part {
                return Ok(false);
            }
            position += part.len() as u64;
        }
        std::io::Result::Ok(true)
    };
    let mut position = at;
    let mut written = 0;
    for &(from, to) in missing {
        let (from, to) = (from.max(at), to.min(end));
        if from >= to {
            continue;
        }
        if !same(position, from)? {
            return Ok(None);
        }
        write_at(file, slice(from, to), from)?;
        written += to - from;
        position = to;
    }
    Ok(same(position, end)?.then_some(written))
}
/// What a restarted server knows of one file. Without a usable record its bytes are unknown, so the file starts over.
async fn load_part(folder: &Path, index: usize, size: u64) -> std::io::Result<Ranges> {
    // Journaled files are complete and may have moved. Only finish and recovery touch them.
    if folder.join("commit.json").try_exists()? {
        return Ok(Ranges::default());
    }
    let path = folder.join(index.to_string());
    let record = folder.join(format!("{index}.ranges"));
    blocking(move || {
        let len = match std::fs::metadata(&path) {
            Ok(m) => m.len(),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                // A record left behind would count again once an unfinished chunk has made a new file.
                return match std::fs::remove_file(&record) {
                    Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
                    _ => Ok(Ranges::default()),
                };
            }
            Err(e) => return Err(e),
        };
        if let Some(ranges) = Ranges::load(&record, size, len)? {
            return Ok(ranges);
        }
        Ranges::default().save(&record)?;
        std::fs::OpenOptions::new()
            .write(true)
            .open(&path)?
            .set_len(0)?;
        Ok(Ranges::default())
    })
    .await
}
async fn sync_dir(path: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        let path = path.to_path_buf();
        tokio::task::spawn_blocking(move || std::fs::File::open(path)?.sync_all()).await??;
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}
/// A killed writer cannot roll back its partial PUT. Each empty marker names the
/// previous offset; a power loss may have left an even shorter prefix.
async fn recover_partial_chunks(folder: &Path, files: &[UploadFile]) -> anyhow::Result<()> {
    let mut parts = tokio::fs::read_dir(folder).await?;
    while let Some(part) = parts.next_entry().await? {
        let name = part.file_name();
        let Some((index, offset)) = name
            .to_str()
            .and_then(|n| n.strip_suffix(".pending"))
            .and_then(|n| n.split_once('-'))
        else {
            continue;
        };
        let index: usize = index
            .parse()
            .map_err(|_| anyhow::anyhow!("invalid pending file index"))?;
        let offset: u64 = offset
            .parse()
            .map_err(|_| anyhow::anyhow!("invalid pending offset"))?;
        anyhow::ensure!(
            files.get(index).is_some_and(|f| offset <= f.size),
            "invalid pending chunk"
        );
        let path = folder.join(index.to_string());
        match tokio::fs::OpenOptions::new().write(true).open(path).await {
            Ok(file) => {
                let length = file.metadata().await?.len();
                if length > offset {
                    file.set_len(offset).await?;
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
        tokio::fs::remove_file(part.path()).await?;
    }
    Ok(())
}

/// One rename hides the whole session; the folder's contents are deleted afterwards and,
/// after a crash, at the next startup.
pub(crate) async fn remove_session(path: &Path) -> std::io::Result<()> {
    let grave = path.with_extension("removing");
    tokio::fs::rename(path, &grave).await?;
    sync_dir(path.parent().unwrap()).await?;
    crate::fault::point("session_removing");
    let _ = tokio::fs::remove_dir_all(&grave).await;
    Ok(())
}
pub async fn file_hash(path: &Path) -> std::io::Result<String> {
    let mut file = tokio::fs::File::open(path).await?;
    let mut buffer = vec![0u8; 65536];
    let mut hash = Sha256::new();
    loop {
        let n = file.read(&mut buffer).await?;
        if n == 0 {
            break;
        }
        hash.update(&buffer[..n]);
    }
    Ok(hex::encode(hash.finalize()))
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIB: u64 = 1024 * 1024;

    #[test]
    fn mixed_chunks_keep_the_free_space_margin() {
        let unwritten = Unwritten::default();
        let free = || Ok(116 * MIB);
        // One parallel and two sequential chunks of 8 MiB: the third would leave 92 MiB.
        let mut first = unwritten.admit(free, 8 * MIB).ok().unwrap();
        let second = unwritten.admit(free, 8 * MIB).ok().unwrap();
        let refused = unwritten.admit(free, 8 * MIB).err().unwrap();
        assert_eq!(
            (refused.0, refused.1),
            (StatusCode::INSUFFICIENT_STORAGE, "insufficient_disk_space")
        );
        // Written bytes leave the budget as they leave the free space: still no room.
        first.wrote(8 * MIB);
        assert!(unwritten.admit(|| Ok(108 * MIB), 8 * MIB).is_err());
        // An unfinished chunk returns all it did not write.
        drop(second);
        assert!(unwritten.admit(|| Ok(108 * MIB), 8 * MIB).is_ok());
        drop(first);
        assert_eq!(*unwritten.0.lock().unwrap(), 0);
        assert!(
            unwritten
                .admit(|| Err(std::io::Error::other("statvfs")), 1)
                .is_err()
        );
        assert_eq!(*unwritten.0.lock().unwrap(), 0);
    }

    async fn session(folder: &Path, meta: Value) -> Session {
        std::fs::write(folder.join("reservation.json"), "{}").unwrap();
        let file = |segment: u32, kind: &str| UploadFile {
            name: format!("2026-11-15--12-00-00--{segment}--{kind}"),
            size: 10,
            sha256: None,
        };
        let files = vec![
            file(3, "rlog.zst"),
            file(3, "qcamera.ts"),
            file(4, "rlog.zst"),
        ];
        Session::load(folder.to_owned(), files, meta).await.unwrap()
    }

    #[tokio::test]
    async fn a_quiet_device_session_leaves_the_banner_unless_it_receives_or_finishes() {
        let temp = tempfile::tempdir().unwrap();
        let s = session(temp.path(), json!({"device_id":"d"})).await;
        let last = s.progressed_ms.load(Ordering::Acquire);
        assert!(s.device_progress(last + SHOWN_MS - 1).is_some());
        assert!(s.device_progress(last + SHOWN_MS).is_none());
        let late = last + 10 * SHOWN_MS;
        let receiving = (
            Receiving::new(&s.active[1]),
            Receiving::new(&s.active[1]),
            Receiving::new(&s.active[2]),
        );
        let shown = s.device_progress(late).unwrap();
        assert_eq!(shown["connections"], 3);
        assert_eq!(
            shown["current"],
            json!([
                {"route":"2026-11-15--12-00-00","segment":3,"kind":"qcamera.ts"},
                {"route":"2026-11-15--12-00-00","segment":4,"kind":"rlog.zst"},
            ])
        );
        drop(receiving);
        assert!(s.device_progress(late).is_none());
        let finishing = Finishing::new(&s.finishing);
        assert_eq!(s.device_progress(late).unwrap()["state"], "finishing");
        drop(finishing);
        assert!(s.device_progress(late).is_none());
    }

    #[tokio::test]
    async fn a_finish_ending_while_progress_is_read_is_reported_once() {
        let temp = tempfile::tempdir().unwrap();
        let s = Arc::new(session(temp.path(), json!({"device_id":"d"})).await);
        let late = s.progressed_ms.load(Ordering::Acquire) + 10 * SHOWN_MS;
        let recent = RecentlyCompleted::default();
        let finish = |finishing: Finishing<'_>| {
            recent.record(Completed {
                key: s.key,
                bytes: 30,
                elapsed_ms: 1,
                added: 1,
                updated: 0,
                duplicates: 0,
                at_ms: late,
            });
            drop(finishing);
        };
        let keys = |shown: &Value, list: &str| {
            let entries = shown[list].as_array().unwrap().iter();
            entries
                .map(|v| v["key"].as_u64().unwrap())
                .collect::<Vec<_>>()
        };
        // The sessions were copied while this one was still finishing; it ends before the results are read.
        let sessions = [s.clone()];
        let finishing = Finishing::new(&s.finishing);
        let shown = device_uploads(&sessions, late, || {
            finish(finishing);
            recent.list(late)
        })
        .unwrap();
        assert!(keys(&shown, "active").is_empty());
        assert_eq!(keys(&shown, "completed"), [s.key]);

        // It ends right after the results are read: still finishing in this answer.
        let recent = RecentlyCompleted::default();
        let finishing = Finishing::new(&s.finishing);
        let shown = device_uploads(&sessions, late, || {
            let read = recent.list(late);
            drop(finishing);
            read
        })
        .unwrap();
        assert_eq!(keys(&shown, "active"), [s.key]);
        assert_eq!(shown["active"][0]["state"], "finishing");
        assert!(keys(&shown, "completed").is_empty());
    }

    #[tokio::test]
    async fn only_device_sessions_are_shown_and_a_reload_changes_their_key() {
        let temp = tempfile::tempdir().unwrap();
        let browser = session(temp.path(), json!({})).await;
        let last = browser.progressed_ms.load(Ordering::Acquire);
        assert!(browser.device_progress(last).is_none());
        let before = session(temp.path(), json!({"device_id":"d"})).await.key;
        let after = session(temp.path(), json!({"device_id":"d"})).await.key;
        assert_ne!(before, after);
        assert!(before < 1 << 48 && after < 1 << 48);
    }

    #[test]
    fn completed_uploads_are_kept_briefly_and_in_number() {
        let recent = RecentlyCompleted::default();
        for key in 0..COMPLETED_KEPT as u64 + 1 {
            recent.record(Completed {
                key,
                bytes: 1,
                elapsed_ms: 1,
                added: 1,
                updated: 0,
                duplicates: 0,
                at_ms: 1000 + key,
            });
        }
        let keys = |at| recent.list(at).iter().map(|c| c.key).collect::<Vec<_>>();
        assert_eq!(keys(2000), (1..=COMPLETED_KEPT as u64).collect::<Vec<_>>());
        assert_eq!(keys(1002 + SHOWN_MS), (3..=8).collect::<Vec<_>>());
        assert!(keys(2000 + SHOWN_MS).is_empty());
    }
}
