//! Pure Rust lossless remux engine for raw camera originals (H.264 MPEG-TS and
//! raw HEVC), the default engine. Every failure carries a `FailureClass`;
//! `media` logs it and the conversion decides from it what the record keeps.
pub(crate) mod annexb;
pub(crate) mod hevc;
mod mp4;
pub mod readback;
pub(crate) mod ts;

use crate::media::{Inspection, Signature};
use anyhow::ensure;
use std::path::Path;

/// An input outside the range this engine reproduces exactly.
#[derive(Debug)]
pub struct Unsupported(pub &'static str);
impl std::fmt::Display for Unsupported {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "unsupported by pure remux: {}", self.0)
    }
}
impl std::error::Error for Unsupported {}

/// Where an engine error arose. It classifies an error that has no more
/// specific cause: the input is judged while it is read, so a later error is
/// the engine's own.
#[derive(Clone, Copy, Debug)]
pub enum Stage {
    Read,
    Write,
    Verify,
}
impl std::fmt::Display for Stage {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Read => "reading the camera original",
            Self::Write => "writing the MP4",
            Self::Verify => "reading the MP4 back",
        })
    }
}

/// Why a remux attempt ended without a published file (policy: `media`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FailureClass {
    /// A normal input outside the engine's range.
    Unsupported,
    /// The input broke a format rule or a bound while it was read.
    Invalid,
    /// An engine error after the input was accepted, a panic or a crashed worker.
    Internal,
    /// A written file did not read back as the input.
    Verification,
    /// Full or failing storage, the memory limit, the deadline or a killed worker.
    Resource,
}
impl FailureClass {
    pub fn name(self) -> &'static str {
        match self {
            Self::Unsupported => "unsupported",
            Self::Invalid => "invalid",
            Self::Internal => "internal",
            Self::Verification => "verification",
            Self::Resource => "resource",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Failure {
    pub class: FailureClass,
    /// Stable code for aggregation; `reason` is the human-readable chain.
    pub code: String,
    pub reason: String,
}
impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.class.name(), self.reason)
    }
}
impl std::error::Error for Failure {}

/// OS errors that mean the machine, not the input or the engine, failed: conditions that clear
/// (space, quota, file size limit, memory). Every other errno (EIO from a bad sector, EACCES,
/// ENOENT, a dropped mount) fails the same way on every attempt, so it is the input's or the
/// engine's by the `Stage` it came from, and the camera ends with a warning instead of keeping
/// a conversion failing (docs/hars/PURE-REMUX.md).
#[cfg(unix)]
pub fn resource_code(error: &std::io::Error) -> Option<&'static str> {
    Some(match error.raw_os_error()? {
        libc::ENOSPC => "no_space",
        libc::EFBIG => "file_too_large",
        libc::EDQUOT => "quota",
        libc::ENOMEM => "out_of_memory",
        _ => return None,
    })
}
#[cfg(not(unix))]
pub fn resource_code(error: &std::io::Error) -> Option<&'static str> {
    use std::io::ErrorKind as K;
    Some(match error.kind() {
        K::StorageFull => "no_space",
        K::FileTooLarge => "file_too_large",
        K::QuotaExceeded => "quota",
        K::OutOfMemory => "out_of_memory",
        _ => return None,
    })
}

impl Failure {
    pub fn new(class: FailureClass, code: &str, reason: impl std::fmt::Display) -> Self {
        Self {
            class,
            code: code.to_owned(),
            reason: reason.to_string().chars().take(300).collect(),
        }
    }
    /// By type only: an `Unsupported` cause, then an OS resource error, then
    /// the `Stage` the error came from.
    pub fn classify(error: &anyhow::Error) -> Self {
        if let Some(failure) = error.downcast_ref::<Failure>() {
            return failure.clone();
        }
        let reason = format!("{error:#}");
        if error.downcast_ref::<Unsupported>().is_some() {
            return Self::new(FailureClass::Unsupported, "unsupported", reason);
        }
        if let Some(code) = error
            .downcast_ref::<std::io::Error>()
            .and_then(resource_code)
        {
            return Self::new(FailureClass::Resource, code, reason);
        }
        let (class, code) = match error.downcast_ref::<Stage>() {
            Some(Stage::Read) => (FailureClass::Invalid, "invalid_input"),
            Some(Stage::Verify) => (FailureClass::Verification, "readback_mismatch"),
            Some(Stage::Write) | None => (FailureClass::Internal, "engine_error"),
        };
        Self::new(class, code, reason)
    }
}

/// Address space a worker may add once its job is read: twice the largest
/// buffers a valid input can need (NAL splitter and hash buffer, one sample,
/// one PES: 32 MiB each, with growth slack). Internal setting
/// `HARS_PURE_WORKER_MEMORY_MB` changes it in debug builds, for fault tests.
pub const MEMORY_BUDGET_MIB: u64 = 256;

/// Caps the worker's address space at its current size plus `budget_mib`, so
/// an input needing more memory than any valid one makes the worker abort on
/// an allocation failure (`media` reports `out_of_memory`, no fallback)
/// instead of pressing the host. The base size is measured, not assumed: the
/// shared libraries mapped differ between hosts.
pub fn limit_memory(budget_mib: u64) -> anyhow::Result<()> {
    #[cfg(target_os = "linux")]
    {
        use anyhow::Context;
        let status = std::fs::read_to_string("/proc/self/status")?;
        let kib = status
            .lines()
            .find_map(|l| l.strip_prefix("VmSize:"))
            .and_then(|v| v.trim().strip_suffix("kB")?.trim().parse::<u64>().ok())
            .context("worker address space size")?;
        let limit = (kib + budget_mib * 1024) * 1024;
        let mut current = libc::rlimit {
            rlim_cur: 0,
            rlim_max: 0,
        };
        // SAFETY: getrlimit/setrlimit read and write the one rlimit struct passed.
        unsafe {
            ensure!(
                libc::getrlimit(libc::RLIMIT_AS, &mut current) == 0,
                "read worker memory limit"
            );
            let capped = libc::rlimit {
                rlim_cur: limit.min(current.rlim_max),
                rlim_max: current.rlim_max,
            };
            ensure!(
                libc::setrlimit(libc::RLIMIT_AS, &capped) == 0,
                "set worker memory limit"
            );
        }
    }
    #[cfg(not(target_os = "linux"))]
    let _ = budget_mib;
    Ok(())
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct Job {
    pub kind: String,
    pub times: Vec<f64>,
    /// Last sample duration in the output timescale (`terminal_duration`).
    pub terminal: u64,
    /// Smallest source PTS of a TS input; output clocks start there.
    pub offset: i64,
}

/// Maximum allowed frame-count difference between video and log in salvage mode.
pub const MAX_FRAME_DIFF: usize = 300;
pub const PACKET_LIMIT: usize = ts::PACKET_LIMIT;

/// Checks salvage count bounds (N > 0, |K - M| <= 300, and N == 1 implies |K - M| <= 5).
pub fn check_salvage_counts(source_frames: usize, log_frames: usize) -> anyhow::Result<usize> {
    let kept = source_frames.min(log_frames);
    let diff = source_frames.abs_diff(log_frames);
    ensure!(
        kept > 0 && diff <= MAX_FRAME_DIFF && !(kept == 1 && diff > 5),
        "video frame count or timestamps disagree with log"
    );
    Ok(kept)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TailReason {
    PartialTsPacket,
    TruncatedPes,
    IncompleteAccessUnit,
    TruncatedNal,
    TrailingNonVcl,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct TailDrop {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<TailReason>,
    #[serde(default)]
    pub partial_bytes: usize,
}
impl TailDrop {
    pub fn is_dropped(&self) -> bool {
        self.reason.is_some()
    }
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct TrimStats {
    pub source_frames: usize,
    pub log_frames: usize,
    pub kept_frames: usize,
    pub dropped_video_frames: usize,
    pub dropped_log_frames: usize,
    pub dropped_incomplete_tail: bool,
    pub dropped_tail_bytes: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tail_reason: Option<TailReason>,
}
impl TrimStats {
    pub fn from_counts(
        source_frames: usize,
        log_frames: usize,
        kept_frames: usize,
        tail: &TailDrop,
    ) -> Self {
        Self {
            source_frames,
            log_frames,
            kept_frames,
            dropped_video_frames: source_frames.saturating_sub(kept_frames),
            dropped_log_frames: log_frames.saturating_sub(kept_frames),
            dropped_incomplete_tail: tail.is_dropped(),
            dropped_tail_bytes: tail.partial_bytes,
            tail_reason: tail.reason,
        }
    }
    pub fn is_trimmed(&self) -> bool {
        self.source_frames != self.log_frames || self.dropped_incomplete_tail
    }
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct SalvagePolicy {
    pub log_frames: usize,
    /// Raw u64 ns intervals between consecutive log frames (`stamps[i + 1] - stamps[i]`), for HEVC.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub gap_ns: Vec<u64>,
    /// Logged next-frame gap in raw u64 ns.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_frame_ns: Option<u64>,
    /// EncodeIdx.len sequence for HEVC prefix verification when K != M.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub log_lens: Option<Vec<u64>>,
    #[serde(default)]
    pub has_next_camera_frame: bool,
    #[serde(default)]
    pub log_truncated: bool,
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct SalvageJob {
    #[serde(flatten)]
    pub job: Job,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub salvage: Option<SalvagePolicy>,
}

#[derive(Debug, serde::Serialize, serde::Deserialize)]
pub struct Outcome {
    /// Input signature from the independent `media::NalHasher` splitter.
    pub input: Signature,
    pub output: Inspection,
    pub layout: readback::Layout,
}

#[derive(Debug, serde::Serialize, serde::Deserialize)]
pub struct SalvageOutcome {
    #[serde(flatten)]
    pub outcome: Outcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trim: Option<TrimStats>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tail: Option<TailDrop>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal: Option<crate::terminal_duration::Terminal>,
}

#[derive(Debug, serde::Serialize, serde::Deserialize)]
#[serde(tag = "result", rename_all = "snake_case")]
pub enum Reply {
    Done(Box<Outcome>),
    Failed(Failure),
}
impl From<anyhow::Result<Outcome>> for Reply {
    fn from(result: anyhow::Result<Outcome>) -> Self {
        match result {
            Ok(outcome) => Self::Done(Box::new(outcome)),
            Err(error) => Self::Failed(Failure::classify(&error)),
        }
    }
}

#[derive(Debug, serde::Serialize, serde::Deserialize)]
#[serde(tag = "result", rename_all = "snake_case")]
pub enum SalvageReply {
    Done(Box<SalvageOutcome>),
    Failed(Failure),
}
impl From<anyhow::Result<SalvageOutcome>> for SalvageReply {
    fn from(result: anyhow::Result<SalvageOutcome>) -> Self {
        match result {
            Ok(outcome) => Self::Done(Box::new(outcome)),
            Err(error) => Self::Failed(Failure::classify(&error)),
        }
    }
}

/// Writes `output` (a new path) and reads it back with `readback`, which
/// hashes it with the same independent splitter as the input. Nothing is left
/// at `output` on failure.
pub fn remux(source: &Path, output: &Path, job: &Job) -> anyhow::Result<Outcome> {
    ensure!(source != output, "source and output must differ");
    ensure!(!output.exists(), "remux output must be new");
    ensure!(
        !job.times.is_empty()
            && job.times.iter().all(|v| v.is_finite())
            && job.times.windows(2).all(|v| v[1] > v[0]),
        "invalid camera clock"
    );
    let hevc = match job.kind.as_str() {
        "fcamera.hevc" | "ecamera.hevc" => true,
        "qcamera.ts" => false,
        _ => anyhow::bail!("unsupported camera original format"),
    };
    let terminal = u32::try_from(job.terminal)
        .ok()
        .filter(|t| *t > 0)
        .ok_or(Unsupported("last sample duration"))?;
    let result = (|| {
        let input = if hevc {
            hevc::remux(source, output, &job.times, terminal)?
        } else {
            ts::remux(source, output, job.times.len(), job.offset, terminal)?
        };
        if crate::fault::injected("pure_remux_error") {
            return Err(anyhow::anyhow!("injected engine error").context(Stage::Write));
        }
        if crate::fault::injected("pure_remux_panic") {
            panic!("injected engine panic");
        }
        if crate::fault::injected("pure_remux_corrupt") {
            crate::fault::flip_last_byte(output)?;
        }
        let _profile = crate::profile::Scope::new("pure_readback");
        verify(output, hevc, job, input).map_err(|e| e.context(Stage::Verify))
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(output);
    }
    result
}

/// Conversion-only salvage remux for raw TS/HEVC originals. Strict `remux` remains untouched.
pub fn remux_salvage(
    source: &Path,
    output: &Path,
    job: &Job,
    policy: &SalvagePolicy,
) -> anyhow::Result<SalvageOutcome> {
    ensure!(source != output, "source and output must differ");
    ensure!(!output.exists(), "remux output must be new");
    ensure!(
        !job.times.is_empty()
            && job.times.iter().all(|v| v.is_finite())
            && job.times.windows(2).all(|v| v[1] > v[0]),
        "invalid camera clock"
    );
    ensure!(
        (1..=ts::PACKET_LIMIT).contains(&policy.log_frames),
        "invalid camera clock"
    );
    let hevc = match job.kind.as_str() {
        "fcamera.hevc" | "ecamera.hevc" => true,
        "qcamera.ts" => false,
        _ => anyhow::bail!("unsupported camera original format"),
    };
    let result = (|| {
        let (input, trim, tail, terminal, verify_job) = if hevc {
            let (input, trim, tail, terminal) =
                hevc::remux_salvage(source, output, &job.times, policy)?;
            let verify_job = Job {
                kind: job.kind.clone(),
                times: job.times[..trim.kept_frames].to_vec(),
                terminal: terminal.ticks,
                offset: 0,
            };
            (input, trim, tail, terminal, verify_job)
        } else {
            let expected_terminal = u32::try_from(job.terminal)
                .ok()
                .filter(|t| *t > 0)
                .ok_or(Unsupported("last sample duration"))?;
            let (input, trim, tail, terminal) = ts::remux_salvage(
                source,
                output,
                job.times.len(),
                job.offset,
                expected_terminal,
                policy,
            )?;
            let verify_job = Job {
                kind: job.kind.clone(),
                times: job.times.clone(),
                terminal: terminal.ticks,
                offset: job.offset,
            };
            (input, trim, tail, terminal, verify_job)
        };
        if crate::fault::injected("pure_remux_error") {
            return Err(anyhow::anyhow!("injected engine error").context(Stage::Write));
        }
        if crate::fault::injected("pure_remux_panic") {
            panic!("injected engine panic");
        }
        if crate::fault::injected("pure_remux_corrupt") {
            crate::fault::flip_last_byte(output)?;
        }
        let _profile = crate::profile::Scope::new("pure_readback");
        let outcome =
            verify(output, hevc, &verify_job, input).map_err(|e| e.context(Stage::Verify))?;
        Ok(SalvageOutcome {
            outcome,
            trim: Some(trim),
            tail: Some(tail),
            terminal: Some(terminal),
        })
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(output);
    }
    result
}

/// Wire entrypoint for `__pure-remux`: runs strict `remux` when `salvage` is absent.
pub fn remux_wire(
    source: &Path,
    output: &Path,
    wire: &SalvageJob,
) -> anyhow::Result<SalvageOutcome> {
    match &wire.salvage {
        None => Ok(SalvageOutcome {
            outcome: remux(source, output, &wire.job)?,
            trim: None,
            tail: None,
            terminal: None,
        }),
        Some(policy) => remux_salvage(source, output, &wire.job, policy),
    }
}

fn verify(output: &Path, hevc: bool, job: &Job, input: Signature) -> anyhow::Result<Outcome> {
    let (checked, layout) = readback::inspect(output, hevc)?;
    crate::media::validate_times(&checked.info, &job.times)?;
    ensure!(
        checked.signature == input,
        "compressed pictures changed during remux"
    );
    ensure!(
        layout.top_level == ["ftyp", "moov", "mdat"],
        "unexpected MP4 layout"
    );
    // This engine writes no composition offsets, so its media ends with its last sample. Not a check for any
    // MP4: a copy of a B-frame input ends its media at the last presentation time instead.
    ensure!(
        layout.media_duration == layout.durations.iter().sum::<u64>(),
        "MP4 media duration disagrees with its samples"
    );
    ensure!(
        layout.durations.last() == Some(&job.terminal),
        "last sample duration changed during remux"
    );
    Ok(Outcome {
        input,
        output: checked,
        layout,
    })
}
