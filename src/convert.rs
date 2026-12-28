//! One isolated conversion worker. All outputs go to a caller-owned staging directory.
use crate::{logs, media, pure_remux::FailureClass, replay, store, telemetry, track};
use anyhow::Context;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

const CAMERAS: [(&str, &str, &str, &str); 3] = [
    ("qcamera", "qcamera.ts", "camera.mp4", "qRoadEncodeIdx"),
    ("front", "fcamera.hevc", "fcamera.mp4", "roadEncodeIdx"),
    ("wide", "ecamera.hevc", "ecamera.mp4", "wideRoadEncodeIdx"),
];

/// Python `RV_MEDIA_PATHS` / `RV_RECORDING_DIR`: where the server found each video (the archive, a staged copy) and
/// the recording folder, when the log is not read from it.
pub const MEDIA_PATHS: &str = "HARS_MEDIA_PATHS";
pub const PREPARED_DIR: &str = "HARS_CONVERT_PREPARED_DIR";
pub const RECORDING_DIR: &str = "HARS_RECORDING_DIR";
pub const VIDEO_INPUTS: [&str; 6] = [
    "qcamera.ts",
    "fcamera.hevc",
    "ecamera.hevc",
    "camera.mp4",
    "fcamera.mp4",
    "ecamera.mp4",
];
fn input(src: &Path, kind: &str) -> PathBuf {
    if let Some(paths) = std::env::var(MEDIA_PATHS)
        .ok()
        .and_then(|v| serde_json::from_str::<BTreeMap<String, PathBuf>>(&v).ok())
    {
        return paths.get(kind).cloned().unwrap_or_default();
    }
    let filename = src.file_name().unwrap().to_string_lossy();
    if let Some(prefix) = filename.strip_suffix("--rlog.zst") {
        src.with_file_name(format!(
            "{prefix}--{}",
            if kind == "camera.mp4" {
                "qcamera.mp4"
            } else {
                kind
            }
        ))
    } else {
        src.with_file_name(kind)
    }
}
/// Left in the staging directory by a conversion that stopped to keep the published result:
/// `{"warning": ...}` for the record, which `jobs` returns to `ready`.
pub const KEPT_PREVIOUS: &str = "kept-previous.json";
/// Left in the staging directory by a conversion that carried cameras over from the published
/// result: the MP4 names (`["camera.mp4"]`), which `jobs` moves into its publication journal so
/// the publication neither moves those MP4s nor deletes their originals.
pub const CARRIED_PREVIOUS: &str = "carried-previous.json";

/// Names the generation of a data-only conversion: the replay data is made again from the log
/// alone, and the published result (`PREPARED_DIR`) describes the videos, which are not opened.
pub const DATA_ONLY: &str = "HARS_DATA_ONLY";
/// Left in the staging directory by a data-only conversion that cannot tie the new data to the
/// published videos: `{"reason": ...}`. Nothing of the published result changes.
pub const REFUSED: &str = "data-refused.json";
/// How far the same instant may lie apart in the published result and the new one. Published
/// times are rounded to a microsecond; a difference above this is another time origin.
const SAME_INSTANT: f64 = 0.001;
const LOG_CUT: &str = "로그 파일 끝";
const NO_VIDEO: &str = "재생 가능한 영상이 없어 도로 형태만 표시합니다.";

/// The published result a data-only conversion replaces the data of.
struct Published {
    summary: Value,
    times: logs::ReplayTimes,
    warnings: Vec<String>,
    last_bookmark: f64,
}
impl Published {
    async fn read(recording: &Path, meta: &Value) -> anyhow::Result<Self> {
        let prepared = previous_dir(recording);
        let summary: Value = store::read_json(&prepared.join("summary.json")).await?;
        let times = tokio::task::spawn_blocking(move || logs::replay_times(&prepared)).await??;
        let warnings = [&meta["warnings"], &summary["warnings"]]
            .into_iter()
            .find_map(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            // What the log itself says is said again by this reading of it.
            .filter(|w| !w.starts_with(LOG_CUT) && *w != NO_VIDEO)
            .map(str::to_owned)
            .collect();
        let last_bookmark = meta["bookmarks"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|b| b["time"].as_f64())
            .fold(0., f64::max);
        Ok(Self {
            summary,
            times,
            warnings,
            last_bookmark,
        })
    }

    /// The published cameras with their `start` counted from this log's origin, or why the log
    /// does not confirm them. The videos are not read, so only what the log and the published
    /// entries say about each other is checked.
    fn videos(
        &self,
        decoded: &logs::Decoded,
        origin: f64,
    ) -> Result<BTreeMap<String, Value>, &'static str> {
        let log_start = self
            .times
            .log_start
            .filter(|v| v.is_finite())
            .ok_or("published time origin unknown")?;
        let mut out = BTreeMap::new();
        for (name, entry) in self.summary["videos"].as_object().into_iter().flatten() {
            let (.., topic) = CAMERAS
                .iter()
                .find(|c| c.0 == name)
                .ok_or("unknown published camera")?;
            let finite = |key: &str| entry[key].as_f64().filter(|v| v.is_finite());
            let (Some(start), Some(duration), Some(frames)) = (
                finite("start"),
                finite("duration"),
                entry["frames"].as_u64(),
            ) else {
                return Err("published video entry incomplete");
            };
            let mut rows = decoded
                .streams
                .get(*topic)
                .map(|r| r.iter().map(|r| &r.value).collect::<Vec<_>>())
                .unwrap_or_default();
            rows.sort_by_key(|r| r["segmentId"].as_u64().unwrap_or(u64::MAX));
            if rows.is_empty()
                || !rows
                    .iter()
                    .enumerate()
                    .all(|(i, r)| r["segmentId"].as_u64() == Some(i as u64))
            {
                return Err("camera frame index not contiguous");
            }
            let eofs = rows
                .iter()
                .map(|r| r["timestampEof"].as_u64())
                .collect::<Option<Vec<_>>>()
                .filter(|t| t[0] > 0 && t.windows(2).all(|w| w[1] > w[0]))
                .ok_or("camera frame times not increasing")?;
            let trimmed = entry["trimmed"] == true || entry["reversible"] == false;
            let expected = if trimmed {
                (entry["trim"]["keptFrames"].as_u64() == Some(frames))
                    .then(|| entry["trim"]["logFrames"].as_u64())
                    .flatten()
                    .ok_or("trimmed video without its frame counts")?
            } else {
                frames
            };
            if frames == 0 || expected != eofs.len() as u64 || frames > expected {
                return Err("camera frame count changed");
            }
            let raw = eofs[0] as f64 / 1e9 - origin;
            // Also refuses an MP4 whose first timestamp is not zero: its offset was measured on
            // the video and is recorded nowhere.
            if (start - log_start - raw).abs() > SAME_INSTANT {
                return Err("video start differs");
            }
            let shown = (eofs[frames as usize - 1] - eofs[0]) as f64 / 1e9;
            if duration + SAME_INSTANT < shown {
                return Err("video duration differs");
            }
            let mut entry = entry.clone();
            entry["start"] = json!(raw);
            out.insert(name.clone(), entry);
        }
        Ok(out)
    }

    /// The new timeline must start at the published one's instant and cover what it covered.
    fn same_timeline(
        &self,
        zero: f64,
        log_start: f64,
        duration: f64,
        has_video: bool,
    ) -> Result<(), &'static str> {
        let published_zero = self
            .times
            .timeline_started_at
            .zip(self.summary["started_at"].as_f64())
            .zip(self.summary["first_mono"].as_u64())
            .map(|((zero, wall), mono)| zero - wall + mono as f64 / 1e9);
        match published_zero {
            Some(published) if (published - zero).abs() > SAME_INSTANT => {
                return Err("time origin differs");
            }
            None if !has_video => return Err("published time origin unknown"),
            _ => {}
        }
        if self
            .times
            .log_start
            .is_none_or(|v| (v - log_start).abs() > SAME_INSTANT)
        {
            return Err("log start differs");
        }
        if self
            .times
            .duration
            .is_none_or(|v| duration + SAME_INSTANT < v)
            || self.last_bookmark > duration + SAME_INSTANT
        {
            return Err("recording became shorter");
        }
        Ok(())
    }
}
async fn refuse(dest: &Path, reason: &str) -> anyhow::Error {
    let written = store::atomic_json(&dest.join(REFUSED), &json!({"reason": reason})).await;
    match written {
        Ok(()) => anyhow::anyhow!("data-only conversion refused: {reason}"),
        Err(e) => anyhow::Error::new(e).context("data-only refusal not recorded"),
    }
}

/// A camera of the published result taken into this conversion's result as it is: its summary
/// entry, the published conversion's log start (its entry's `start` is relative to that), and
/// the local MP4 the new result plays, if any (an archived one is played from the archive).
struct Carried {
    entry: Value,
    log_start: f64,
    local: Option<PathBuf>,
}

/// The published result's `camera` for a conversion whose remux of it fails the same way on every
/// attempt. The MP4 in `prepared/` gets a second name in `dest` (a hard link, else a synced copy):
/// the published file is never written, and until this result is installed the previous
/// `prepared/` stays whole. A stored MP4 next to the originals or an archived one stays where it is.
async fn carry_previous(
    recording: &Path,
    dest: &Path,
    meta: &Value,
    camera: &str,
    mp4: &str,
) -> anyhow::Result<Carried> {
    let prepared = previous_dir(recording);
    let summary: Value = store::read_json(&prepared.join("summary.json")).await?;
    let entry = summary["videos"][camera].clone();
    anyhow::ensure!(
        entry["start"].as_f64().is_some_and(f64::is_finite)
            && entry["duration"].as_f64().is_some_and(f64::is_finite),
        "published video entry incomplete"
    );
    let data = prepared.join("data.json.gz");
    let log_start = tokio::task::spawn_blocking(move || logs::read_gzip(&data)).await??["logStart"]
        .as_f64()
        .filter(|v| v.is_finite())
        .context("published replay data incomplete")?;
    let local = if prepared.join(mp4).is_file() {
        let (from, to) = (prepared.join(mp4), dest.join(mp4));
        tokio::task::spawn_blocking(move || -> std::io::Result<()> {
            if std::fs::hard_link(&from, &to).is_err() {
                std::fs::copy(&from, &to)?;
                std::fs::File::open(&to)?.sync_all()?;
            }
            #[cfg(unix)]
            std::fs::File::open(to.parent().unwrap_or(&to))?.sync_all()?;
            Ok(())
        })
        .await??;
        Some(dest.join(mp4))
    } else if recording.join(mp4).is_file() {
        Some(recording.join(mp4))
    } else {
        anyhow::ensure!(
            crate::archive::index::is_archived_location(&crate::archive::index::location(
                meta, mp4
            )),
            "published video missing"
        );
        None
    };
    Ok(Carried {
        entry,
        log_start,
        local,
    })
}

/// Whether the result published now plays `camera`: its summary lists the camera and the MP4 it
/// plays is still there (in `prepared/`, stored next to the originals, or archived).
async fn previous_plays(recording: &Path, meta: &Value, camera: &str, mp4: &str) -> bool {
    if meta["prepared_stale"] == true {
        return false;
    }
    let prepared = previous_dir(recording);
    let Ok(summary) = store::read_json::<Value>(&prepared.join("summary.json")).await else {
        return false;
    };
    summary["videos"][camera].is_object()
        && (prepared.join(mp4).is_file()
            || recording.join(mp4).is_file()
            || crate::archive::index::is_archived_location(&crate::archive::index::location(
                meta, mp4,
            )))
}
fn previous_dir(recording: &Path) -> PathBuf {
    std::env::var_os(PREPARED_DIR)
        .map(PathBuf::from)
        .unwrap_or_else(|| recording.join("prepared"))
}

fn seconds(v: &Value) -> Option<f64> {
    v.as_str()
        .and_then(|v| v.parse().ok())
        .or_else(|| v.as_f64())
        .filter(|v: &f64| v.is_finite())
}
fn stamp(v: &Value) -> anyhow::Result<u64> {
    v["timestampEof"]
        .as_u64()
        .context("missing camera frame time")
}

fn timestamp(v: &Value, units: &Value) -> Option<f64> {
    let (n, d) = units.as_str()?.split_once('/')?;
    let (n, d) = (n.parse::<i64>().ok()?, d.parse::<i64>().ok()?);
    let value = v.as_i64()?;
    (d != 0).then(|| (value as i128 * n as i128) as f64 / d as f64)
}

/// End of exposure of the camera frame right after the last encoded one. The
/// encoder rotates segments between two frames, so the rlog still logs that
/// next frame's camera state; it bounds how long the last frame was shown.
fn next_camera_frame(decoded: &logs::Decoded, camera: &str, last: Option<&Value>) -> Option<u64> {
    let topic = if camera == "wide" {
        "wideRoadCameraState"
    } else {
        "roadCameraState"
    };
    let next = last?["frameId"].as_u64()?.checked_add(1)?;
    let mut found = decoded
        .streams
        .get(topic)?
        .iter()
        .filter(|row| row.value["frameId"].as_u64() == Some(next))
        .map(|row| row.value["timestampEof"].as_u64());
    let eof = found.next()??;
    // Two different records for one frame leave its time unknown.
    found.all(|other| other == Some(eof)).then_some(eof)
}

#[allow(clippy::too_many_arguments)]
async fn camera(
    source: &Path,
    kind: &str,
    out: &Path,
    rows: &[&Value],
    origin: f64,
    source_pts: f64,
    next_eof: Option<u64>,
    log_truncated: bool,
    previous_entry: Option<&Value>,
) -> anyhow::Result<(Value, Option<String>)> {
    let qcamera = matches!(kind, "qcamera.ts" | "camera.mp4");
    let raw_input = matches!(kind, "qcamera.ts" | "fcamera.hevc" | "ecamera.hevc");
    anyhow::ensure!(
        !rows.is_empty()
            && rows
                .iter()
                .enumerate()
                .all(|(i, v)| v["segmentId"].as_u64() == Some(i as u64)),
        "카메라 프레임 인덱스가 없거나 연속되지 않습니다."
    );
    let stamps = rows
        .iter()
        .map(|v| stamp(v))
        .collect::<anyhow::Result<Vec<_>>>()?;
    let first = stamps[0];
    anyhow::ensure!(
        first > 0 && stamps.windows(2).all(|v| v[1] > v[0]),
        "카메라 프레임 시간이 올바르지 않습니다."
    );
    let mut times = stamps
        .iter()
        .map(|v| (v - first) as f64 / 1e9)
        .collect::<Vec<_>>();
    let mut source_pts = source_pts;
    let mut spread = None;
    let mut pts0 = 0.;

    let (info, terminal, trim, kept_count) = if !raw_input {
        let mut scanned = None;
        if qcamera {
            let inspection = media::inspect(source, kind).await?;
            let info = &inspection.info;
            let mut pts = info["packets"]
                .as_array()
                .context("missing packets")?
                .iter()
                .filter(|p| p["codec_type"] == "video")
                .map(|p| {
                    timestamp(&p["pts"], &info["streams"][0]["time_base"]).context("missing PTS")
                })
                .collect::<anyhow::Result<Vec<_>>>()?;
            pts.sort_by(f64::total_cmp);
            anyhow::ensure!(
                pts.len() == rows.len(),
                "영상과 로그의 프레임 수가 일치하지 않아 영상 동기화를 중단했습니다."
            );
            let offsets = pts
                .iter()
                .zip(&stamps)
                .map(|(p, s)| *s as f64 / 1e9 - p)
                .collect::<Vec<_>>();
            let delta = offsets.iter().copied().fold(f64::NEG_INFINITY, f64::max)
                - offsets.iter().copied().fold(f64::INFINITY, f64::min);
            anyhow::ensure!(
                delta < 0.005,
                "영상과 로그의 프레임 시간이 일치하지 않아 영상 동기화를 중단했습니다."
            );
            spread = Some(delta * 1000.);
            pts0 = pts[0];
            times = pts;
            scanned = Some(inspection);
        }
        let next_frame_ns = next_eof
            .and_then(|next| next.checked_sub(stamps[stamps.len() - 1]))
            .filter(|gap| *gap > 0);
        let info = media::remux_probed(source, kind, out, &times, next_frame_ns, scanned).await?;
        (info, None, None, times.len())
    } else if qcamera {
        let salvage_insp = media::inspect_ts_salvage(source, rows.len()).await?;
        let info = &salvage_insp.inspection.info;
        // Decode order: never sort away ordering errors in TS salvage mode.
        let pts = info["packets"]
            .as_array()
            .context("missing packets")?
            .iter()
            .filter(|p| p["codec_type"] == "video")
            .map(|p| timestamp(&p["pts"], &info["streams"][0]["time_base"]).context("missing PTS"))
            .collect::<anyhow::Result<Vec<_>>>()?;
        let kept = salvage_insp.kept_frames;
        anyhow::ensure!(
            kept > 0 && pts.len() == kept && kept <= stamps.len(),
            "영상과 로그의 프레임 수가 일치하지 않아 영상 동기화를 중단했습니다."
        );
        let offsets = pts
            .iter()
            .zip(&stamps[..kept])
            .map(|(p, s)| *s as f64 / 1e9 - p)
            .collect::<Vec<_>>();
        let delta = offsets.iter().copied().fold(f64::NEG_INFINITY, f64::max)
            - offsets.iter().copied().fold(f64::INFINITY, f64::min);
        anyhow::ensure!(
            delta < 0.005,
            "영상과 로그의 프레임 시간이 일치하지 않아 영상 동기화를 중단했습니다."
        );
        spread = Some(delta * 1000.);
        pts0 = pts[0];
        source_pts = pts0;
        times = pts.iter().map(|p| p - pts0).collect();
        let next_frame_ns = if kept < stamps.len() {
            stamps[kept]
                .checked_sub(stamps[kept - 1])
                .filter(|g| *g > 0)
        } else {
            next_eof
                .and_then(|next| next.checked_sub(stamps[kept - 1]))
                .filter(|g| *g > 0)
        };
        let policy = crate::pure_remux::SalvagePolicy {
            log_frames: rows.len(),
            gap_ns: Vec::new(),
            next_frame_ns,
            log_lens: None,
            has_next_camera_frame: next_eof.is_some(),
            log_truncated,
        };
        let remuxed =
            media::remux_salvage(source, kind, out, &times, policy, Some(salvage_insp)).await?;
        (remuxed.info, remuxed.terminal, remuxed.trim, kept)
    } else {
        let gap_ns = stamps.windows(2).map(|w| w[1] - w[0]).collect::<Vec<_>>();
        let next_frame_ns = next_eof
            .and_then(|next| next.checked_sub(stamps[stamps.len() - 1]))
            .filter(|g| *g > 0);
        let log_lens = rows
            .iter()
            .map(|r| r["len"].as_u64().filter(|&l| l > 0))
            .collect::<Option<Vec<_>>>();
        let policy = crate::pure_remux::SalvagePolicy {
            log_frames: rows.len(),
            gap_ns,
            next_frame_ns,
            log_lens,
            has_next_camera_frame: next_eof.is_some(),
            log_truncated,
        };
        let remuxed = media::remux_salvage(source, kind, out, &times, policy, None).await?;
        let kept = remuxed.trim.as_ref().map_or(times.len(), |t| t.kept_frames);
        (remuxed.info, remuxed.terminal, remuxed.trim, kept)
    };

    let kept_times = &times[..kept_count];
    let stream = &info["streams"][0];
    let duration = timestamp(&stream["duration_ts"], &stream["time_base"])
        .or_else(|| seconds(&stream["duration"]))
        .or_else(|| {
            let t = terminal?;
            let scale = if qcamera { 90_000.0 } else { 1_000_000.0 };
            let last = *kept_times.last()?;
            let first_t = *kept_times.first()?;
            Some(last - first_t + t.ticks as f64 / scale)
        })
        .unwrap_or(kept_times[kept_times.len() - 1] + 0.05);
    let mut result = json!({"duration":duration,"frames":kept_count,"width":stream["width"],"height":stream["height"],"codec":stream["codec_name"],"start":first as f64/1e9-origin-if qcamera && kind.ends_with(".mp4") {pts0}else{0.}});
    if qcamera {
        result["timestampSpreadMs"] = json!(spread);
        result["sourcePts"] = json!(source_pts);
    }
    let mut warning = None;
    if let Some(trim) = trim {
        result["trimmed"] = json!(true);
        result["reversible"] = json!(false);
        result["trim"] = json!({
            "sourceFrames": trim.source_frames,
            "logFrames": trim.log_frames,
            "keptFrames": trim.kept_frames,
            "droppedVideoFrames": trim.dropped_video_frames,
            "droppedLogFrames": trim.dropped_log_frames,
            "droppedIncompleteTail": trim.dropped_incomplete_tail,
            "droppedTailBytes": trim.dropped_tail_bytes,
        });
        let label = if kind == "qcamera.ts" {
            "qcamera"
        } else {
            kind
        };
        warning = Some(format!(
            "{label} 영상 끝단 정리 적용: 영상 {}프레임 / 로그 {}프레임 중 {}프레임만 유지 (원본 파일 보존)",
            trim.source_frames, trim.log_frames, trim.kept_frames
        ));
    } else if !raw_input
        && previous_entry.is_some_and(|e| e["trimmed"] == true || e["reversible"] == false)
    {
        result["trimmed"] = json!(true);
        result["reversible"] = json!(false);
        if let Some(prev_trim) = previous_entry
            .and_then(|e| e.get("trim"))
            .filter(|v| v.is_object())
        {
            result["trim"] = prev_trim.clone();
        }
    }
    Ok((result, warning))
}

pub async fn prepare(
    source: PathBuf,
    dest: PathBuf,
    label: String,
    mut progress: impl FnMut(&str, f64),
) -> anyhow::Result<Value> {
    let _profile = crate::profile::Scope::new("convert_total");
    anyhow::ensure!(source.is_file(), "missing rlog source");
    anyhow::ensure!(!dest.exists(), "conversion destination must be new");
    tokio::fs::create_dir_all(&dest).await?;
    // Reserve a margin, and let every write surface ENOSPC. This does not delete
    // or move any input, nor claim that an estimate guarantees a complete job.
    anyhow::ensure!(
        fs2::available_space(&dest)? > media::SPACE_MARGIN,
        "insufficient conversion disk space"
    );
    progress("log_read", 0.);
    let src = source.clone();
    let (decoded, origin) = tokio::task::spawn_blocking(move || -> anyhow::Result<_> {
        let decoded = logs::decode(&src)?;
        let origin = replay::origin(&decoded)?;
        Ok((decoded, origin))
    })
    .await??;
    progress("log_read", 100.);
    let recording = std::env::var_os(RECORDING_DIR)
        .map(PathBuf::from)
        .unwrap_or_else(|| source.parent().map(Path::to_path_buf).unwrap_or_default());
    let meta: Value = store::read_json(&recording.join("meta.json"))
        .await
        .unwrap_or(json!({}));
    let mut videos = BTreeMap::<String, Value>::new();
    let mut cache_seed = format!(
        "{}:{:?}:{:?}:hars-replay-2",
        source.display(),
        source.metadata()?.modified()?,
        meta.get("video_origins")
    );
    let mut warnings = vec![];
    if let Some(trunc) = &decoded.truncated {
        let message = match trunc.kind {
            logs::TruncatedKind::ZstdIncompleteFrame => format!(
                "로그 파일 끝이 압축 완료 전에 끊겨 완전한 메시지 {}건까지만 복구했습니다.",
                trunc.messages
            ),
            logs::TruncatedKind::CapnpPrematureEof => format!(
                "로그 파일 끝의 미완성 메시지를 제외하고 완전한 메시지 {}건까지만 복구했습니다.",
                trunc.messages
            ),
        };
        warnings.push(message);
    }
    let log_truncated = decoded.truncated.is_some();
    let mut playable = BTreeMap::new();
    let mut carried = Vec::new();
    let data_only = std::env::var(DATA_ONLY).ok();
    let mut published = None;
    if data_only.is_some() {
        crate::fault::point("data_only_decoded");
        let previous = match Published::read(&recording, &meta).await {
            Ok(previous) => previous,
            Err(e) => {
                tracing::warn!(reason = %format!("{e:#}"), "data_only_published_unreadable");
                return Err(refuse(&dest, "published result unreadable").await);
            }
        };
        match previous.videos(&decoded, origin) {
            Ok(entries) => videos = entries,
            Err(reason) => return Err(refuse(&dest, reason).await),
        }
        warnings.extend(previous.warnings.iter().cloned());
        published = Some(previous);
    }
    let cameras = if data_only.is_some() {
        &[][..]
    } else {
        &CAMERAS[..]
    };
    for (index, (name, raw, mp4, topic)) in cameras.iter().enumerate() {
        let a = input(&source, raw);
        let b = input(&source, mp4);
        let (path, kind) = if a.is_file() {
            (a, *raw)
        } else if b.is_file() {
            (b, *mp4)
        } else {
            continue;
        };
        cache_seed.push_str(&format!(
            "{}:{:?}",
            path.display(),
            path.metadata()?.modified()?
        ));
        let mut rows = decoded
            .streams
            .get(*topic)
            .map(|r| r.iter().map(|r| &r.value).collect::<Vec<_>>())
            .unwrap_or_default();
        rows.sort_by_key(|r| r["segmentId"].as_u64().unwrap_or(u64::MAX));
        let next_eof = next_camera_frame(&decoded, name, rows.last().copied());
        progress("video_read", index as f64 * 100. / 3.);
        let previous_entry = meta["videos"].get(*name);
        match camera(
            &path,
            kind,
            &dest.join(mp4),
            &rows,
            origin,
            meta["video_origins"][name].as_f64().unwrap_or(0.),
            next_eof,
            log_truncated,
            previous_entry,
        )
        .await
        {
            Ok((info, trim_warning)) => {
                if let Some(w) = trim_warning {
                    warnings.push(w);
                }
                playable.insert(
                    *name,
                    (
                        if kind.ends_with(".mp4") {
                            path
                        } else {
                            dest.join(mp4)
                        },
                        *mp4,
                    ),
                );
                videos.insert(name.to_string(), info);
            }
            Err(error) => {
                let _ = tokio::fs::remove_file(dest.join(mp4)).await;
                let failure = media::failure(&error);
                let label = if *name == "qcamera" { "qcamera" } else { raw };
                let warning = if failure.class == FailureClass::Resource {
                    format!(
                        "{label} 영상 준비 실패: {} ({}): {}",
                        failure.class.name(),
                        failure.code,
                        failure.reason
                    )
                } else {
                    format!("{label} 영상 준비 실패: {error}")
                };
                // A camera the published result plays is not dropped for any failure. Only the
                // files on disk say it plays: `meta.videos` outlives `clear_prepared`, as in Python.
                if previous_plays(&recording, &meta, name, mp4).await {
                    // An input the engine cannot copy (which an earlier version may have published)
                    // fails the same way on every attempt: stopping would keep every other camera
                    // unpublished for good. That camera is taken over as it is published and the
                    // others convert. This needs `prepared/` to still hold the published result:
                    // adding a camera and a manual reconversion clear it first, as Python does, and
                    // then the refused camera is left out with a warning instead.
                    if failure.class != FailureClass::Resource {
                        match carry_previous(&recording, &dest, &meta, name, mp4).await {
                            Ok(previous) => {
                                tracing::warn!(
                                    event = "conversion_carried_previous",
                                    kind = *raw,
                                    failure_class = failure.class.name(),
                                    reason_code = failure.code,
                                    reason = failure.reason,
                                );
                                if let Some(path) = previous.local.clone() {
                                    playable.insert(*name, (path, *mp4));
                                }
                                videos.insert(name.to_string(), previous.entry.clone());
                                carried.push((*name, *mp4, previous));
                                warnings.push(format!("{warning} (이전 변환 결과 유지)"));
                                continue;
                            }
                            Err(error) => tracing::warn!(
                                event = "conversion_carry_failed",
                                kind = *raw,
                                reason = %format!("{error:#}"),
                            ),
                        }
                    }
                    // The same disk, memory or deadline may not fail the next attempt.
                    tracing::error!(
                        event = "conversion_kept_previous",
                        kind = *raw,
                        failure_class = failure.class.name(),
                        reason_code = failure.code,
                        reason = failure.reason,
                    );
                    store::atomic_json(
                        &dest.join(KEPT_PREVIOUS),
                        &json!({"warning": format!("{warning} (이전 변환 결과 유지)")}),
                    )
                    .await?;
                    return Err(anyhow::Error::new(failure)
                        .context(format!("{label}: previous conversion result kept")));
                }
                warnings.push(warning);
            }
        }
    }
    if videos.is_empty() {
        warnings.push(NO_VIDEO.to_owned());
    }
    if !carried.is_empty() {
        store::atomic_json(
            &dest.join(CARRIED_PREVIOUS),
            &json!(carried.iter().map(|(_, mp4, _)| *mp4).collect::<Vec<_>>()),
        )
        .await?;
    }
    progress("video_verify", 100.);
    // Inspect cameras before allocating the frame tree. Native processes no
    // longer overlap the largest render allocation in the process-tree RSS.
    progress("log_analysis", 0.);
    let (mut decoded, mut frames, face_signals) =
        tokio::task::spawn_blocking(move || -> anyhow::Result<_> {
            let mut decoded = decoded;
            let _profile = crate::profile::Scope::new("frame_analysis");
            let (frames, _) = replay::frames(&decoded, |_, _| {})?;
            let face_signals = crate::face::signals(&decoded);
            decoded.can_range_avg_speed.clear();
            decoded.can_range_avg_speed.shrink_to_fit();
            decoded.streams.retain(|kind, _| {
                matches!(
                    kind.as_str(),
                    "carState"
                        | "carControl"
                        | "carOutput"
                        | "controlsState"
                        | "gpsLocationExternal"
                        | "gpsLocation"
                        | "carrotMan"
                )
            });
            Ok((decoded, frames, face_signals))
        })
        .await??;
    progress("log_analysis", 100.);

    // A carried entry's start counts from the published conversion's start, which its log start
    // also counts from; that log start is the first frame of the same log as here.
    let first_frame = frames[0]["t"].as_f64().unwrap();
    for (name, _, previous) in &carried {
        if let (Some(v), Some(start)) = (videos.get_mut(*name), previous.entry["start"].as_f64()) {
            v["start"] = json!(start - previous.log_start + first_frame);
        }
    }
    let default_video = ["front", "qcamera", "wide"]
        .into_iter()
        .find(|v| videos.contains_key(*v));
    let start = videos
        .values()
        .filter_map(|v| v["start"].as_f64())
        .fold(frames[0]["t"].as_f64().unwrap(), f64::min);
    for f in &mut frames {
        f["t"] = json!(replay::r(f["t"].as_f64().unwrap() - start, 6));
    }
    for v in videos.values_mut() {
        v["start"] = json!(replay::r(v["start"].as_f64().unwrap() - start, 6));
    }
    let log_start = frames[0]["t"].as_f64().unwrap();
    let log_end = frames.last().unwrap()["t"].as_f64().unwrap();
    let duration = videos
        .values()
        .map(|v| v["start"].as_f64().unwrap() + v["duration"].as_f64().unwrap())
        .fold(log_end, f64::max);
    if let Some(published) = &published
        && let Err(reason) =
            published.same_timeline(origin + start, log_start, duration, !videos.is_empty())
    {
        return Err(refuse(&dest, reason).await);
    }
    let telemetry_origin = origin - log_start;
    // The log and its time stay the same when it is read again; its generation tells the results apart.
    let key = data_only.unwrap_or_else(|| store::sha(cache_seed)[..20].to_owned());
    progress("telemetry_build", 0.);
    let target = dest.clone();
    let label = label.clone();
    let summary=tokio::task::spawn_blocking(move || -> anyhow::Result<_> {
        let telemetry_profile=crate::profile::Scope::new("telemetry_build");
        let telem=telemetry::extract(&decoded.streams,telemetry_origin,duration,&frames);
        drop(telemetry_profile);
        let drive=telemetry::drive_summary(&telem);
        {let _p=crate::profile::Scope::new("telemetry_save");logs::write_gzip(&target.join("telemetry.json.gz"),&telem)?;}
        drop(telem);
        let track=track::collect(&decoded,telemetry_origin);let track_fields=track::summary(&track);
        if track["points"].as_array().is_some_and(|p|!p.is_empty()){logs::write_gzip(&target.join("track.json.gz"),&track)?;}
        let video=default_video.and_then(|s|videos.get(s)).cloned().unwrap_or(Value::Null);
        let mut summary=json!({"duration":duration,"warnings":warnings,"model_frames":frames.len(),"video":video,"videos":videos,"drive_summary":drive,"replay_v":2});
        summary.as_object_mut().unwrap().extend(decoded.starts.summary().as_object().unwrap().clone());
        summary.as_object_mut().unwrap().extend(track_fields.as_object().unwrap().clone());
        let car_states=decoded.streams.get("carState").map(Vec::as_slice).unwrap_or_default();
        let gear_available=car_states.iter().any(|row|
            row.valid && matches!(row.value["gearShifter"].as_str(), Some(gear) if gear != "unknown")
        );
        let ev_mode_available=car_states.iter().any(|row| row.valid && row.value["evModeValid"] == true);
        let counts=std::mem::take(&mut decoded.counts);
        drop(decoded);
        let fcw_events = replay::fcw_events(&frames);
        let mut data=json!({"route":label,"key":key,"duration":duration,"logStart":log_start,"logEnd":log_end,"video":video,"videos":videos,"defaultVideo":default_video,"warnings":warnings,"counts":counts});
        // started_at describes the first log event. Replay zero can instead be a camera frame.
        if let (Some(wall), Some(mono)) = (summary["started_at"].as_f64(), summary["first_mono"].as_u64()) {
            data["timelineStartedAt"] = json!(replay::r(wall + (origin + start - mono as f64 / 1e9), 6));
        }
        // json!(frames) serializes a borrowed value and clones the entire replay.
        // Transfer ownership instead; compact the sole frame tree in place.
        data["frames"]=Value::Array(frames);
        if !fcw_events.is_empty() {data["fcwEvents"]=json!(fcw_events);}
        if gear_available {data["gearAvailable"]=json!(true);}
        if ev_mode_available {data["evModeAvailable"]=json!(true);}
        if let Some(face) = face_signals {data["faceSignals"]=face.replay(telemetry_origin);}
        replay::compact(&mut data);
        {let _p=crate::profile::Scope::new("replay_save");logs::write_gzip(&target.join("data.json.gz"),&data)?;}
        drop(data);
        match crate::drive_events::from_prepared(&target){
            Ok(events)=>summary["drive_events"]=events,
            Err(error)=>tracing::warn!(%error,"drive_event_extraction_failed"),
        }
        Ok(summary)
    }).await??;
    progress("telemetry_compress", 100.);
    // Optional pixel decoding is bounded separately from log/bitstream analysis.
    let mut thumbnail = false;
    for name in ["qcamera", "front", "wide"] {
        let Some((path, kind)) = playable.get(name) else {
            continue;
        };
        if media::thumbnail(path, kind, &dest.join("thumbnail.jpg"))
            .await
            .is_ok()
        {
            thumbnail = true;
            break;
        }
    }
    if !thumbnail && !playable.is_empty() {
        tokio::fs::write(dest.join("thumbnail.failed"), []).await?;
    }
    store::atomic_json(&dest.join("summary.json"), &summary).await?;
    progress("summary_save", 100.);
    Ok(summary)
}

#[cfg(test)]
mod tests {
    use super::*;

    const EOF: u64 = 10_000_000_000;
    const STEP: u64 = 50_000_000;
    fn log(topic: &str, frames: u64) -> logs::Decoded {
        let rows = (0..frames)
            .map(|i| logs::Sample {
                stamp: EOF + i * STEP,
                valid: true,
                value: json!({"segmentId":i,"timestampEof":EOF + i * STEP}),
            })
            .collect();
        logs::Decoded {
            streams: [(topic.to_owned(), rows)].into(),
            ..Default::default()
        }
    }
    fn published(videos: Value) -> Published {
        Published {
            summary: json!({"videos":videos,"started_at":1000.0,"first_mono":8_000_000_000u64}),
            times: logs::ReplayTimes {
                log_start: Some(0.25),
                duration: Some(1.25),
                timeline_started_at: Some(1002.0),
            },
            warnings: vec![],
            last_bookmark: 1.0,
        }
    }
    // The log starts 0.25 s after the first frame, which is the published zero.
    const ORIGIN: f64 = 10.25;
    fn front() -> Value {
        json!({"start":0.0,"duration":1.0,"frames":20})
    }

    #[test]
    fn a_published_camera_is_taken_over_only_where_the_log_confirms_it() {
        let topic = "roadEncodeIdx";
        let check = |entry: Value, log: &logs::Decoded| {
            published(json!({"front":entry})).videos(log, ORIGIN)
        };
        let with = |key: &str, value: Value| {
            let mut entry = front();
            entry[key] = value;
            entry
        };
        let whole = log(topic, 20);
        let videos = check(front(), &whole).unwrap();
        assert!((videos["front"]["start"].as_f64().unwrap() + 0.25).abs() < 1e-9);
        assert_eq!(videos["front"]["frames"], 20);
        // An MP4 whose first timestamp was 20 ms: that offset is recorded nowhere.
        assert!(check(with("start", json!(-0.02)), &whole).is_err());
        assert!(check(with("frames", json!(19)), &whole).is_err());
        assert!(check(with("duration", json!(0.5)), &whole).is_err());
        assert!(check(with("duration", Value::Null), &whole).is_err());
        assert!(check(front(), &log("qRoadEncodeIdx", 20)).is_err());
        // A trimmed video shows fewer frames than its log, by the numbers it was trimmed with.
        let trimmed = |kept: u64, logged: u64| {
            json!({"start":0.0,"duration":1.0,"frames":18,"trimmed":true,"reversible":false,
                "trim":{"keptFrames":kept,"logFrames":logged}})
        };
        assert!(check(trimmed(18, 20), &whole).is_ok());
        assert!(check(trimmed(18, 19), &whole).is_err());
        assert!(check(trimmed(17, 20), &whole).is_err());
        assert!(check(with("trimmed", json!(true)), &whole).is_err());
        // A row lost in the middle, and times that do not increase.
        let mut gap = log(topic, 21);
        gap.streams.get_mut(topic).unwrap().remove(7);
        assert!(check(front(), &gap).is_err());
        let mut back = log(topic, 20);
        back.streams.get_mut(topic).unwrap()[5].value["timestampEof"] = json!(EOF);
        assert!(check(front(), &back).is_err());
        let mut unknown = published(json!({"front":front()}));
        unknown.times.log_start = None;
        assert!(unknown.videos(&whole, ORIGIN).is_err());
    }

    #[test]
    fn the_new_timeline_starts_where_the_published_one_did_and_covers_it() {
        let whole = published(json!({}));
        let check = |p: &Published, zero, log_start, duration, video| {
            p.same_timeline(zero, log_start, duration, video)
        };
        assert_eq!(check(&whole, 10., 0.25, 1.25, true), Ok(()));
        assert_eq!(check(&whole, 10., 0.25, 1.5, false), Ok(()));
        assert!(check(&whole, 10.01, 0.25, 1.25, true).is_err());
        assert!(check(&whole, 10., 0.26, 1.25, true).is_err());
        assert!(check(&whole, 10., 0.25, 1.2, true).is_err());
        let mut bookmarked = published(json!({}));
        bookmarked.last_bookmark = 1.4;
        assert!(check(&bookmarked, 10., 0.25, 1.25, true).is_err());
        // Without a video only the recorded clock ties the two together.
        let mut unknown = published(json!({}));
        unknown.times.timeline_started_at = None;
        assert_eq!(check(&unknown, 10., 0.25, 1.25, true), Ok(()));
        assert!(check(&unknown, 10., 0.25, 1.25, false).is_err());
    }
}
