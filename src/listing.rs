//! `/api/logs` rows with the derived fields of Python `build_list_row`, `route_starts` and
//! `recording_order`, computed from the recording folder rather than stale metadata copies.
use crate::parity::{RecordingOrder, SOURCES, STORED_KINDS, number};
use serde_json::{Map, Value, json};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};

const SKIPPED_EVENTS_WARNING: &str = "지원하지 않는 새 로그 이벤트";
pub(crate) const LIST_FIELDS: [&str; 7] = [
    "drive_summary",
    "started_at",
    "start_source",
    "first_mono",
    "gps_offset",
    "clock_offset",
    "has_track",
];
const ROUTE_START_FIELDS: [&str; 3] = ["first_mono", "gps_offset", "clock_offset"];
/// Summary values HARS also copies into meta.json; Python rows take them from summary.json only.
const SUMMARY_COPIES: [&str; 11] = [
    "drive_events",
    "drive_summary",
    "started_at",
    "start_source",
    "first_mono",
    "gps_offset",
    "clock_offset",
    "has_track",
    "videos",
    "replay_v",
    "start_v",
];
/// HARS bookkeeping that Python metadata does not have.
const INTERNAL: [&str; 7] = [
    "queued_at",
    "conversion_id",
    "cancel_requested",
    "video_downloads",
    "imported_from",
    "reparse",
    "data_key",
];
const EARLIEST: f64 = 1420070400.;
/// Seconds between a segment's own start and the one its drive gives it that mean a wrong clock.
const WRONG_CLOCK: f64 = 60.;
const RACY_NS: u128 = 2_000_000_000;

type Signature = Vec<Option<(u128, u64, u64)>>;
type Rows = HashMap<PathBuf, (Signature, Map<String, Value>)>;
static CACHE: LazyLock<Mutex<Rows>> = LazyLock::new(Default::default);

fn stamp(m: &std::fs::Metadata) -> u128 {
    m.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}
fn signature(folder: &Path) -> Signature {
    ["", "meta.json", "prepared", "prepared/summary.json"]
        .iter()
        .map(|part| {
            let path = if part.is_empty() {
                folder.to_path_buf()
            } else {
                folder.join(part)
            };
            std::fs::metadata(path).ok().map(|m| {
                #[cfg(unix)]
                let ino = std::os::unix::fs::MetadataExt::ino(&m);
                #[cfg(not(unix))]
                let ino = 0;
                (stamp(&m), m.len(), ino)
            })
        })
        .collect()
}

pub fn file_size(path: &Path) -> Option<u64> {
    std::fs::symlink_metadata(path)
        .ok()
        .filter(|m| m.is_file())
        .map(|m| m.len())
}
fn tree_size(path: &Path) -> u64 {
    let Ok(entries) = std::fs::read_dir(path) else {
        return 0;
    };
    entries
        .flatten()
        .map(|e| match e.file_type() {
            Ok(t) if t.is_dir() => tree_size(&e.path()),
            Ok(t) if t.is_file() => e.metadata().map(|m| m.len()).unwrap_or(0),
            _ => 0,
        })
        .sum()
}

/// Where Python's index says a kind is (`media_store.location`): local unless recorded otherwise.
pub fn location<'a>(meta: &'a Value, kind: &str) -> &'a str {
    meta["storage"][kind]["location"]
        .as_str()
        .unwrap_or("local")
}
fn archived(meta: &Value, kind: &str) -> bool {
    matches!(location(meta, kind), "nas" | "gdrive")
}
/// `server.stored`: registered for this recording (on the archive, or present locally).
pub fn stored(folder: &Path, meta: &Value, kind: &str) -> bool {
    archived(meta, kind)
        || (location(meta, kind) == "local"
            && (folder.join(kind).is_file() || meta["storage"][kind]["remote"].is_object()))
}
/// `media_store.media_size`.
pub fn media_size(folder: &Path, meta: &Value, kind: &str) -> u64 {
    if archived(meta, kind) {
        return meta["storage"][kind]["bytes"].as_u64().unwrap_or(0);
    }
    file_size(&folder.join(kind))
        .or_else(|| meta["storage"][kind]["remote"]["bytes"].as_u64())
        .unwrap_or(0)
}
pub fn original_bytes(folder: &Path, meta: &Value) -> u64 {
    STORED_KINDS
        .iter()
        .filter(|k| stored(folder, meta, k))
        .map(|k| media_size(folder, meta, k))
        .sum()
}
pub fn has_video(folder: &Path, meta: &Value) -> bool {
    STORED_KINDS[1..].iter().any(|k| stored(folder, meta, k))
}
fn source_kinds(source: &str) -> [&'static str; 2] {
    let (_, raw, mp4) = SOURCES.iter().find(|s| s.0 == source).unwrap();
    [raw, mp4]
}
pub fn video_download_kind(folder: &Path, meta: &Value) -> Option<&'static str> {
    ["front", "qcamera", "wide"]
        .iter()
        .flat_map(|s| source_kinds(s))
        .find(|k| stored(folder, meta, k))
}
pub fn video_downloads(folder: &Path, meta: &Value) -> Vec<Value> {
    ["front", "wide", "qcamera"]
        .iter()
        .filter_map(|source| {
            let kind = source_kinds(source)
                .into_iter()
                .find(|k| stored(folder, meta, k))?;
            Some(json!({"source":source,"kind":kind,"bytes":media_size(folder,meta,kind)}))
        })
        .collect()
}
/// Shared camera non-reversibility check used across listing, publication, single download and ZIP export.
pub fn is_camera_trimmed(videos: &Value, source: &str) -> bool {
    let entry = &videos[source];
    entry["trimmed"] == true || entry["reversible"] == false
}

/// Whether `source` has a non-stale video result whose original cannot be reconstructed by reverse.
pub fn camera_trimmed_for_download(folder: &Path, meta: &Value, source: &str) -> bool {
    let Some((_, _, mp4)) = SOURCES.iter().find(|s| s.0 == source) else {
        return false;
    };
    let has_non_stale = meta["prepared_stale"] != true || stored(folder, meta, mp4);
    has_non_stale && is_camera_trimmed(&meta["videos"], source)
}

pub fn download_options(folder: &Path, meta: &Value) -> Vec<Value> {
    let mut rows = vec![];
    for (source, original, mp4) in SOURCES {
        let prepared = folder.join("prepared").join(mp4);
        let prepared_bytes = if meta.get("prepared_nas").is_some() {
            (meta["prepared_stale"] != true)
                .then(|| crate::prepared::size(meta, mp4))
                .flatten()
        } else {
            file_size(&prepared)
        };
        let video = stored(folder, meta, mp4) || prepared_bytes.is_some();
        let raw = stored(folder, meta, original);
        if !raw && !video {
            continue;
        }
        let codec = meta["video_codecs"][source].as_str();
        let reversible = video
            && !is_camera_trimmed(&meta["videos"], source)
            && if source == "qcamera" {
                codec.is_none_or(|c| c == "h264")
            } else {
                codec == Some("hevc")
            };
        let size = if stored(folder, meta, mp4) {
            media_size(folder, meta, mp4)
        } else if video {
            prepared_bytes.unwrap_or(0)
        } else {
            media_size(folder, meta, original)
        };
        rows.push(json!({"source":source,"mp4":video,"original":raw||reversible,"bytes":size,"original_kind":original}));
    }
    rows
}

/// The parts of a row read from files, cached while the folder's four stats are unchanged.
fn file_fields(folder: &Path, meta: &Value) -> Map<String, Value> {
    let sig = signature(folder);
    if let Some((cached, fields)) = CACHE.lock().unwrap().get(folder)
        && *cached == sig
    {
        return fields.clone();
    }
    let mut row = Map::new();
    row.insert("bytes".into(), json!(original_bytes(folder, meta)));
    let has_prepared_video = meta["prepared_stale"] != true
        && SOURCES
            .iter()
            .any(|(_, _, mp4)| crate::prepared::size(meta, mp4).is_some());
    row.insert(
        "video".into(),
        json!(has_video(folder, meta) || has_prepared_video),
    );
    row.insert(
        "video_download".into(),
        json!(video_download_kind(folder, meta)),
    );
    row.insert(
        "video_downloads".into(),
        json!(video_downloads(folder, meta)),
    );
    row.insert(
        "download_options".into(),
        json!(download_options(folder, meta)),
    );
    let log = if stored(folder, meta, "rlog.zst") {
        media_size(folder, meta, "rlog.zst")
    } else {
        0
    };
    row.insert("log_bytes".into(), json!(log));
    let prepared = folder.join("prepared");
    if meta.get("prepared_nas").is_some() {
        row.insert("prepared_bytes".into(), json!(crate::prepared::total(meta)));
        if meta["prepared_stale"] != true && crate::prepared::size(meta, "thumbnail.jpg").is_some()
        {
            row.insert("thumbnail".into(), json!(true));
            let info = &meta["prepared_thumbnail"];
            if let Some(v) = info.get("version") {
                row.insert("thumbnail_version".into(), v.clone());
            }
            if info["score"].is_number() {
                row.insert("thumbnail_score".into(), info["score"].clone());
            }
        }
        if meta["status"] == "ready" {
            for key in LIST_FIELDS {
                if let Some(v) = meta.get(key).filter(|v| !v.is_null()) {
                    row.insert(key.into(), v.clone());
                }
            }
        }
    } else {
        row.insert("prepared_bytes".into(), json!(tree_size(&prepared)));
        if prepared.join("thumbnail.jpg").is_file() {
            row.insert("thumbnail".into(), json!(true));
            let info = std::fs::read(prepared.join("thumbnail.json"))
                .ok()
                .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
                .filter(Value::is_object)
                .unwrap_or_else(|| json!({}));
            if let Some(v) = info.get("version") {
                row.insert("thumbnail_version".into(), v.clone());
            }
            if info["score"].is_number() {
                row.insert("thumbnail_score".into(), info["score"].clone());
            }
        }
        if meta["status"] == "ready"
            && let Ok(bytes) = std::fs::read(prepared.join("summary.json"))
            && let Ok(summary) = serde_json::from_slice::<Value>(&bytes)
        {
            for key in LIST_FIELDS {
                if let Some(v) = summary.get(key).filter(|v| !v.is_null()) {
                    row.insert(key.into(), v.clone());
                }
            }
        }
    }
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let newest = sig.iter().flatten().map(|s| s.0).max().unwrap_or(0);
    let mut cache = CACHE.lock().unwrap();
    if !matches!(meta["status"].as_str(), Some("queued" | "processing")) && newest + RACY_NS < now {
        cache.insert(folder.to_path_buf(), (sig, row.clone()));
    } else {
        cache.remove(folder);
    }
    row
}

pub fn row(folder: &Path, meta: &Value) -> Map<String, Value> {
    let mut row = meta.as_object().cloned().unwrap_or_default();
    for key in [
        "bookmarks",
        "storage",
        "content_hashes",
        "prepared_nas",
        "prepared_files",
        "prepared_thumbnail",
    ]
    .iter()
    .chain(&SUMMARY_COPIES)
    .chain(&INTERNAL)
    {
        row.remove(*key);
    }
    if let Some(events) = crate::drive_events::current(meta) {
        row.insert("event_counts".into(), crate::drive_events::counts(events));
    }
    if let Some(refresh) = crate::reparse::public(meta) {
        row.insert("data_refresh".into(), refresh);
    }
    if meta["prepared_stale"] == true {
        row.insert("prepared_stale".into(), json!(true));
    } else {
        row.remove("prepared_stale");
    }
    let warnings = meta["warnings"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|w| {
            !w.as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| w.to_string())
                .starts_with(SKIPPED_EVENTS_WARNING)
        })
        .cloned()
        .collect::<Vec<_>>();
    row.insert("warnings".into(), json!(warnings));
    row.extend(file_fields(folder, meta));
    row
}

/// The summary only needs camera presence. The detail endpoint carries sizes and formats.
pub(crate) fn summarize(row: &mut Map<String, Value>) {
    let mut cameras = 0;
    for camera in row
        .get("video_downloads")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        cameras |= match camera["source"].as_str() {
            Some("front") => 1,
            Some("wide") => 2,
            Some("qcamera") => 4,
            _ => 0,
        };
    }
    let video_status = row
        .get("video_state")
        .and_then(Value::as_object)
        .and_then(|states| {
            [
                "corrupt",
                "storage_unavailable",
                "checking",
                "available",
                "missing",
            ]
            .into_iter()
            .find(|state| states.values().any(|value| value == *state))
        });
    row.retain(|key, _| {
        matches!(
            key.as_str(),
            "id" | "name"
                | "files"
                | "status"
                | "uploaded"
                | "started_at"
                | "duration"
                | "tags"
                | "pinned"
                | "error"
                | "auto_excluded"
                | "progress"
                | "event_counts"
                | "drive_summary"
                | "has_track"
                | "conversion_revision"
                | "video"
                | "bytes"
                | "prepared_bytes"
                | "prepared_stale"
                | "data_refresh"
                | "thumbnail"
                | "thumbnail_version"
                | "storage_locations"
                | "archive_error"
        )
    });
    // These absent defaults have the same meaning in the library and replay controls.
    for key in ["pinned", "auto_excluded", "has_track", "prepared_stale"] {
        if row.get(key) == Some(&Value::Bool(false)) {
            row.remove(key);
        }
    }
    for key in ["progress", "error"] {
        if row.get(key) == Some(&Value::Null) {
            row.remove(key);
        }
    }
    if cameras != 0 {
        row.insert("camera_mask".into(), json!(cameras));
    }
    if let Some(status) = video_status {
        row.insert("video_status".into(), json!(status));
    }
    if let Some(files) = row.get_mut("files").and_then(Value::as_object_mut) {
        files.retain(|key, _| key == "rlog.zst");
    }
}

type FileStamp = (u128, u64, u64);

#[derive(Default, PartialEq, Debug)]
pub(crate) struct DiskSnapshot {
    settings: Option<FileStamp>,
    folders: BTreeMap<PathBuf, BTreeMap<PathBuf, FileStamp>>,
}

fn disk_stamp(meta: &std::fs::Metadata) -> FileStamp {
    #[cfg(unix)]
    let ino = std::os::unix::fs::MetadataExt::ino(meta);
    #[cfg(not(unix))]
    let ino = 0;
    (stamp(meta), meta.len(), ino)
}

fn prepared_stamps(path: &Path, folder: &Path, out: &mut BTreeMap<PathBuf, FileStamp>) {
    let Ok(entries) = std::fs::read_dir(path) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        let path = entry.path();
        if kind.is_dir() {
            prepared_stamps(&path, folder, out);
        } else if kind.is_file()
            && let Ok(meta) = entry.metadata()
        {
            out.insert(
                path.strip_prefix(folder).unwrap().to_owned(),
                disk_stamp(&meta),
            );
        }
    }
}

type Stamps = BTreeMap<PathBuf, FileStamp>;
fn folder_stamps(folder: &Path) -> Stamps {
    let mut files = Stamps::new();
    for name in STORED_KINDS.into_iter().chain(["meta.json"]) {
        if let Ok(meta) = std::fs::symlink_metadata(folder.join(name)) {
            files.insert(PathBuf::from(name), disk_stamp(&meta));
        }
    }
    prepared_stamps(&folder.join("prepared"), folder, &mut files);
    files
}

pub(crate) struct ScanOutcome {
    pub snapshot: DiskSnapshot,
    pub changed: bool,
    pub used: std::io::Result<u64>,
}

pub(crate) fn clear_root(root: &Path) {
    CACHE
        .lock()
        .unwrap()
        .retain(|folder, _| folder.parent() != Some(root));
}

pub(crate) fn scan(root: &Path, ids: Vec<String>, previous: Option<DiskSnapshot>) -> ScanOutcome {
    let first = previous.is_none();
    let mut snapshot = previous.unwrap_or_default();
    let mut pending = ids
        .into_iter()
        .map(|id| root.join(id))
        .collect::<std::collections::BTreeSet<_>>();
    let mut changed = Vec::new();
    snapshot.folders.retain(|folder, _| {
        if pending.contains(folder) {
            return true;
        }
        changed.push(folder.clone());
        false
    });
    let mut finish = |folder: PathBuf, files: Stamps| {
        if snapshot.folders.get(&folder) != Some(&files) {
            changed.push(folder.clone());
            snapshot.folders.insert(folder, files);
        }
    };
    let mut files = Stamps::new();
    let used = crate::store::visit_directory(root, &mut |entry, kind, meta| {
        let path = entry.path();
        let relative = path.strip_prefix(root).unwrap();
        let mut parts = relative.iter();
        let Some(id) = parts.next() else {
            return;
        };
        let folder = root.join(id);
        if !pending.contains(&folder) {
            return;
        }
        let Some(name) = parts.next() else {
            pending.remove(&folder);
            let stamps = if kind.is_dir() {
                std::mem::take(&mut files)
            } else {
                folder_stamps(&folder)
            };
            finish(folder, stamps);
            return;
        };
        if name == "prepared" {
            if parts.next().is_none() {
                if kind.is_symlink() {
                    prepared_stamps(&path, &folder, &mut files);
                }
            } else if let Some(meta) = meta {
                files.insert(
                    path.strip_prefix(&folder).unwrap().to_owned(),
                    disk_stamp(meta),
                );
            }
        } else if parts.next().is_none()
            && (name == "meta.json" || STORED_KINDS.iter().any(|k| name == *k))
        {
            if let Some(meta) = meta {
                files.insert(name.into(), disk_stamp(meta));
            } else if let Ok(meta) = entry.metadata() {
                files.insert(name.into(), disk_stamp(&meta));
            }
        }
    });
    // On an I/O failure, also revisit the partially observed recording.
    for folder in pending {
        let stamps = folder_stamps(&folder);
        finish(folder, stamps);
    }
    let settings = std::fs::metadata(root.join(crate::storage::SETTINGS))
        .ok()
        .as_ref()
        .map(disk_stamp);
    let dirty = first || snapshot.settings != settings || !changed.is_empty();
    snapshot.settings = settings;
    if first {
        clear_root(root);
    } else if !changed.is_empty() {
        let mut cache = CACHE.lock().unwrap();
        for folder in changed {
            cache.remove(&folder);
        }
    }
    ScanOutcome {
        snapshot,
        changed: dirty,
        used,
    }
}

fn round3(v: f64) -> f64 {
    format!("{v:.3}").parse().unwrap_or(v)
}
/// `server.route_starts`: dates every segment of a route from one offset.
pub fn route_starts(items: &mut [Map<String, Value>], now: f64) {
    let mut routes: BTreeMap<String, Vec<(u64, usize)>> = BTreeMap::new();
    for (i, item) in items.iter().enumerate() {
        let order = RecordingOrder::from_row(item);
        if let (Some(key), Some(n)) = (order.route_key(), order.segment()) {
            routes.entry(key).or_default().push((n, i));
        }
    }
    for segments in routes.values_mut() {
        segments.sort();
        let gps = segments
            .iter()
            .filter(|(_, i)| items[*i].get("start_source").is_some_and(|v| v == "gps"))
            .filter_map(|(n, i)| number(items[*i].get("gps_offset")?).map(|v| (*n, v)))
            .collect::<Vec<_>>();
        let clocks = segments
            .iter()
            .filter_map(|(n, i)| number(items[*i].get("clock_offset")?).map(|v| (*n, v)))
            .collect::<Vec<_>>();
        if gps.is_empty() && clocks.is_empty() {
            continue;
        }
        let latest = clocks
            .iter()
            .copied()
            .max_by(|a, b| a.0.cmp(&b.0).then(a.1.total_cmp(&b.1)));
        for (number, i) in segments.iter() {
            let item = &mut items[*i];
            let Some(mono) = item.get("first_mono").filter(|v| v.is_i64() || v.is_u64()) else {
                continue;
            };
            if item.get("start_source").is_some_and(|v| v == "gps") {
                continue;
            }
            let mono = mono.as_f64().unwrap();
            let (offset, source) =
                if let Some(best) = gps.iter().min_by_key(|(n, _)| n.abs_diff(*number)) {
                    (best.1, "gps")
                } else {
                    (latest.unwrap().1, "clock")
                };
            let start = round3(mono / 1e9 + offset);
            if (EARLIEST..=now + 86400.).contains(&start) {
                item.insert("started_at".into(), json!(start));
                item.insert("start_source".into(), json!(source));
            }
        }
    }
    for item in items.iter_mut() {
        for key in ROUTE_START_FIELDS {
            item.remove(key);
        }
    }
}

/// Seconds `route_starts` moves the start of recording `id`, given the rows of its drive.
/// Only a wrong device clock counts: clocks of one drive also drift by a little, and a replay
/// recorded with a good clock keeps its own time.
pub fn clock_shift(mut items: Vec<Map<String, Value>>, id: &str, now: f64) -> f64 {
    let Some(at) = items
        .iter()
        .position(|m| m.get("id").is_some_and(|v| v == id))
    else {
        return 0.;
    };
    let start = |items: &[Map<String, Value>]| items[at].get("started_at").and_then(number);
    let recorded = start(&items);
    route_starts(&mut items, now);
    match (recorded, start(&items)) {
        (Some(recorded), Some(actual)) if (actual - recorded).abs() >= WRONG_CLOCK => {
            round3(actual - recorded)
        }
        _ => 0.,
    }
}

pub fn sort(items: &mut [Map<String, Value>]) {
    items.sort_by_cached_key(|m| std::cmp::Reverse(RecordingOrder::from_row(m)));
}

pub fn forget_missing(root: &Path, ids: &[String]) {
    let keep: HashSet<&Path> = ids.iter().map(Path::new).collect();
    CACHE.lock().unwrap().retain(|k, _| {
        k.parent() != Some(root) || k.file_name().is_some_and(|id| keep.contains(Path::new(id)))
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn route_starts_use_nearest_gps_then_latest_clock() {
        let row = |id: &str, n: u32, extra: Value| {
            let mut m = json!({"id":id,"name":format!("1a--2b--{n}")});
            m.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            m.as_object().unwrap().clone()
        };
        let mut items = vec![
            row(
                "a",
                0,
                json!({"first_mono":1_000_000_000u64,"clock_offset":1.6e9}),
            ),
            row(
                "b",
                1,
                json!({"first_mono":61_000_000_000u64,"start_source":"gps","gps_offset":1.7e9,"started_at":1.7e9}),
            ),
            row("c", 2, json!({"first_mono":121_000_000_000u64})),
        ];
        route_starts(&mut items, 2e9);
        assert_eq!(items[0]["started_at"], json!(1.7e9 + 1.));
        assert_eq!(items[2]["start_source"], "gps");
        assert!(items.iter().all(|i| !i.contains_key("first_mono")));
        let mut clocks = vec![
            row("a", 0, json!({"first_mono":0u64,"clock_offset":1.5e9})),
            row("b", 3, json!({"first_mono":1u64,"clock_offset":1.6e9})),
        ];
        route_starts(&mut clocks, 2e9);
        assert_eq!(clocks[0]["started_at"], json!(1.6e9));
        assert_eq!(clocks[0]["start_source"], "clock");
    }

    #[test]
    fn clock_shift_moves_only_segments_recorded_with_a_wrong_clock() {
        let slow = 58_724.;
        let row = |n: u32, offset: f64, source: &str| {
            let mono = 100_000_000_000u64 + u64::from(n) * 60_000_000_000;
            let mut m = json!({"id":n.to_string(),"name":format!("000004f0--4b53431cb5--{n}"),
                "first_mono":mono,"start_source":source,"started_at":round3(offset + mono as f64 / 1e9)});
            m[if source == "gps" {
                "gps_offset"
            } else {
                "clock_offset"
            }] = json!(offset);
            m.as_object().unwrap().clone()
        };
        let shift = |rows: &[Map<String, Value>], id: &str| clock_shift(rows.to_vec(), id, 2e9);
        let drive = [
            row(8, 1.7e9 - slow, "clock"),
            row(15, 1.7e9, "clock"),
            row(16, 1.7e9 + 0.021, "clock"),
        ];
        assert_eq!(shift(&drive, "8"), slow + 0.021);
        // The list also moves segment 15 by the clocks' drift; the replay keeps its own time.
        let mut listed = drive.to_vec();
        route_starts(&mut listed, 2e9);
        assert_ne!(listed[1]["started_at"], drive[1]["started_at"]);
        assert_eq!(shift(&drive, "15"), 0.);
        assert_eq!(shift(&drive, "16"), 0.);
        assert_eq!(
            shift(&drive[..1], "8"),
            0.,
            "nothing to correct a lone segment with"
        );
        assert_eq!(shift(&drive, "missing"), 0.);

        let gps = [row(8, 1.7e9 - slow, "clock"), row(9, 1.7e9, "gps")];
        assert_eq!(shift(&gps, "8"), slow);
        assert_eq!(shift(&gps, "9"), 0.);
        let fast = [row(8, 1.7e9 + slow, "clock"), row(9, 1.7e9, "clock")];
        assert_eq!(shift(&fast, "8"), -slow);
        let edge = |by: f64| shift(&[row(0, 1.7e9 - by, "clock"), row(1, 1.7e9, "clock")], "0");
        assert_eq!((edge(59.), edge(60.)), (0., 60.));
    }

    #[test]
    fn row_and_summary_expose_prepared_stale_and_waiting_upload() {
        let dir = tempfile::tempdir().unwrap();
        let meta = json!({
            "id": "rec_stale",
            "name": "000004ad--1122334455--0",
            "status": "queued",
            "uploaded": 1_700_000_000,
            "files": {"rlog.zst": "000004ad--1122334455--0--rlog.zst"},
            "prepared_nas": {"share": "//nas/roadviewer", "path": "prepared/rec_stale"},
            "prepared_files": {"data.json.gz": 10_000_000, "fcamera.mp4": 30_000_000},
            "prepared_stale": true,
        });
        let mut full = row(dir.path(), &meta);
        assert_eq!(full.get("prepared_stale"), Some(&json!(true)));
        assert_eq!(full.get("prepared_bytes"), Some(&json!(40_000_000)));

        full.insert(
            "progress".into(),
            json!({"stage": "waiting_upload", "percent": 0}),
        );
        summarize(&mut full);
        assert_eq!(full.get("prepared_stale"), Some(&json!(true)));
        assert_eq!(full.get("prepared_bytes"), Some(&json!(40_000_000)));
        assert_eq!(
            full.get("progress"),
            Some(&json!({"stage": "waiting_upload", "percent": 0}))
        );

        let fresh_meta = json!({
            "id": "rec_fresh",
            "name": "000004ad--1122334455--1",
            "status": "ready",
            "uploaded": 1_700_000_001,
            "files": {},
            "prepared_stale": false,
        });
        let mut fresh = row(dir.path(), &fresh_meta);
        assert!(!fresh.contains_key("prepared_stale"));
        summarize(&mut fresh);
        assert!(!fresh.contains_key("prepared_stale"));
    }
}

#[cfg(all(test, unix))]
#[test]
fn idle_opt_disk() {
    use std::{fs, os::unix::fs::symlink};
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let folder = root.join("a");
    let hidden = root.join(".uploads/test");
    fs::create_dir_all(&hidden).unwrap();
    fs::write(hidden.join(crate::store::PARALLEL), []).unwrap();
    fs::File::create(hidden.join("42"))
        .unwrap()
        .set_len(1 << 25)
        .unwrap();
    fs::create_dir_all(folder.join("prepared/sub")).unwrap();
    fs::write(folder.join("prepared/sub/file"), b"file").unwrap();
    fs::write(folder.join("rlog.zst"), b"log").unwrap();
    fs::hard_link(folder.join("rlog.zst"), root.join("copy")).unwrap();
    symlink(root.join("copy"), folder.join("meta.json")).unwrap();
    fs::create_dir(root.join("b")).unwrap();
    fs::create_dir(root.join("plain")).unwrap();
    fs::write(root.join("plain/prepared"), b"not a directory").unwrap();
    symlink(folder.join("prepared"), root.join("b/prepared")).unwrap();
    symlink(&folder, root.join("c")).unwrap();
    let ids = vec![
        "a".to_owned(),
        "b".into(),
        "c".into(),
        "plain".into(),
        "missing".into(),
    ];
    let mut previous = None;
    crate::store::VISITS.with(|n| n.set(0));
    let first = scan(root, ids.clone(), None);
    assert!(first.changed);
    // root, a, prepared, sub, b, plain, .uploads and test, excluding links.
    assert_eq!(crate::store::VISITS.with(|n| n.get()), 8);
    let mut check = |changed| {
        let result = scan(root, ids.clone(), previous.take());
        assert_eq!(
            result.used.unwrap(),
            crate::store::directory_size(root).unwrap()
        );
        for id in &ids {
            let path = root.join(id);
            assert_eq!(result.snapshot.folders[&path], folder_stamps(&path));
        }
        assert_eq!(result.changed, changed);
        previous = Some(result.snapshot);
    };
    check(true);
    check(false);
    fs::write(root.join("tmp"), b"new").unwrap();
    fs::rename(root.join("tmp"), folder.join("rlog.zst")).unwrap();
    check(true);
    fs::write(folder.join("prepared/sub/file"), b"longer").unwrap();
    check(true);
    fs::write(root.join(crate::storage::SETTINGS), b"{}").unwrap();
    check(true);
    fs::remove_dir_all(&folder).unwrap();
    check(true);
    assert!(scan(&root.join("copy"), ids, None).used.is_err());
}
