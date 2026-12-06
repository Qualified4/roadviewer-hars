use super::{
    SalvagePolicy, Stage, TailDrop, TailReason, TrimStats, Unsupported,
    annexb::{Bits, NAL_LIMIT, SETS_BYTES, SETS_LIMIT, Scanner, Sets, Unit, find_start, framed, is_parameter_set, kind, trim},
    mp4::{Payload, Plan, SAMPLE_LIMIT},
};
use crate::media::{NalHasher, Signature};
use anyhow::{Context, ensure};
use shiguredo_mp4::{
    bitstream::h265::{H265ConstantFrameRate, H265SampleEntryConfig, LengthSize, build_hvc1_box},
    boxes::SampleEntry,
};
use std::{io::Read, path::Path};

pub const TIMESCALE: u32 = 1_000_000;
const READ_CHUNK: usize = 1024 * 1024;

/// `sps_max_num_reorder_pics` of the highest sub-layer (a reader's
/// `has_b_frames`); this engine maps one picture per clock entry, so it must be zero.
pub fn reorder_pictures(sps: &[u8]) -> anyhow::Result<u32> {
    ensure!(sps.len() > 2, "truncated SPS");
    let mut r = Bits::new(&sps[2..]);
    r.skip(4)?;
    let sub_layers = r.bits(3)? as usize;
    ensure!(sub_layers <= 6, "invalid SPS sub-layer count");
    r.skip(1)?;
    r.skip(96)?;
    let mut present = Vec::with_capacity(sub_layers);
    for _ in 0..sub_layers {
        present.push((r.bit()?, r.bit()?));
    }
    if sub_layers > 0 {
        r.skip(2 * (8 - sub_layers))?;
    }
    for (profile, level) in present {
        r.skip(if profile == 1 { 88 } else { 0 } + if level == 1 { 8 } else { 0 })?;
    }
    r.ue()?;
    if r.ue()? == 3 {
        r.skip(1)?;
    }
    r.ue()?;
    r.ue()?;
    if r.bit()? == 1 {
        for _ in 0..4 {
            r.ue()?;
        }
    }
    r.ue()?;
    r.ue()?;
    r.ue()?;
    let first = if r.bit()? == 1 { 0 } else { sub_layers };
    let mut reorder = 0;
    for _ in first..=sub_layers {
        r.ue()?;
        reorder = r.ue()?;
        r.ue()?;
    }
    Ok(reorder)
}

#[derive(Default)]
struct Access {
    open: bool,
    vcl: bool,
    key: bool,
}

/// Access units of a raw HEVC file, split as FFmpeg's HEVC parser
/// (`hevc_find_frame_end`) does: VPS..EOB, prefix SEI, 41..44 and 48..55 end
/// a picture, and so does the first slice segment of a picture of a type the
/// parser treats as a slice (TRAIL..RASL, BLA..CRA).
fn walk(source: &Path, raw: &mut NalHasher, sink: &mut Sizing) -> anyhow::Result<()> {
    let mut unit = Access::default();
    let mut on = |u: Unit<'_>| -> anyhow::Result<()> {
        let kind = kind(u.raw, true)?;
        let body = super::annexb::trim(u.raw);
        let slice = kind <= 9 || (16..=21).contains(&kind);
        let starts = matches!(kind, 32..=37 | 39 | 41..=44 | 48..=55)
            || (slice && body.len() > 2 && body[2] & 0x80 != 0);
        if starts && unit.vcl {
            sink.close(unit.key)?;
            unit = Access::default();
        }
        sink.nal(kind, &u)?;
        if !is_parameter_set(kind, true) {
            unit.open = true;
            if kind < 32 {
                unit.vcl = true;
                unit.key |= (16..=23).contains(&kind);
            }
        }
        Ok(())
    };
    let mut file = std::fs::File::open(source)?;
    let mut scanner = Scanner::new();
    let mut chunk = vec![0u8; READ_CHUNK];
    loop {
        let n = file.read(&mut chunk)?;
        if n == 0 {
            break;
        }
        raw.feed(&chunk[..n])?;
        scanner.push(&chunk[..n], &mut on)?;
    }
    scanner.finish(&mut on)?;
    if unit.open {
        ensure!(unit.vcl, "HEVC access unit without picture");
        sink.close(unit.key)?;
    }
    Ok(())
}

struct Sizing {
    limit: usize,
    sizes: Vec<(u64, bool)>,
    sets: Sets,
    payload: Payload,
}
impl Sizing {
    fn nal(&mut self, kind: u8, unit: &Unit<'_>) -> anyhow::Result<()> {
        if is_parameter_set(kind, true) {
            if self.sizes.is_empty() {
                self.sets.add(kind, unit.raw)?;
            } else if !self.sets.contains(kind, unit.raw) {
                // hvc1 keeps one configuration out of band; a new set would
                // be lost from the samples.
                return Err(Unsupported("HEVC parameter sets change mid-stream").into());
            }
            Ok(())
        } else {
            self.payload.nal(unit.sample())
        }
    }
    fn close(&mut self, key: bool) -> anyhow::Result<()> {
        ensure!(
            self.sizes.len() < self.limit,
            "invalid HEVC packet count or corrupt packet"
        );
        ensure!(
            !self.sizes.is_empty() || key,
            "first HEVC picture is not a keyframe"
        );
        self.sizes.push((self.payload.end_sample(), key));
        Ok(())
    }
}

fn entry(sets: &[(u8, Vec<u8>)]) -> anyhow::Result<SampleEntry> {
    let pick = |k: u8| {
        sets.iter()
            .filter(|(kind, _)| *kind == k)
            .map(|(_, v)| v.clone())
            .collect::<Vec<_>>()
    };
    let (vps, sps, pps) = (pick(32), pick(33), pick(34));
    ensure!(
        !vps.is_empty() && !sps.is_empty() && !pps.is_empty(),
        "missing pictures or decoder configuration"
    );
    if reorder_pictures(&sps[0])? != 0 {
        return Err(Unsupported("HEVC B frame mapping is not supported").into());
    }
    let entry = build_hvc1_box(
        &vps,
        &sps,
        &pps,
        &H265SampleEntryConfig {
            length_size: LengthSize::FourBytes,
            avg_frame_rate: H265SampleEntryConfig::AVG_FRAME_RATE_UNSPECIFIED,
            constant_frame_rate: H265ConstantFrameRate::Unknown,
        },
    )
    .map_err(|e| anyhow::anyhow!("invalid HEVC decoder configuration: {e}"))?;
    super::mp4::check_dimensions(entry.visual.width, entry.visual.height)?;
    Ok(SampleEntry::Hvc1(entry))
}

/// The upload check of a raw HEVC original: the size its first SPS states, from the parameter
/// sets before its first picture. Reads no further than that picture, within the NAL bound.
pub fn probe(source: &Path) -> anyhow::Result<serde_json::Value> {
    let mut sets = Sets::default();
    let picture = std::cell::Cell::new(false);
    let mut on = |u: Unit<'_>| -> anyhow::Result<()> {
        if picture.get() {
            return Ok(());
        }
        let kind = kind(u.raw, true)?;
        if is_parameter_set(kind, true) {
            sets.add(kind, u.raw)?;
        } else if kind < 32 {
            picture.set(true);
        }
        Ok(())
    };
    let mut file = std::fs::File::open(source)?;
    let mut scanner = Scanner::new();
    let mut chunk = vec![0u8; READ_CHUNK];
    let mut read = 0;
    while !picture.get() {
        let n = file.read(&mut chunk)?;
        if n == 0 {
            break;
        }
        read += n;
        ensure!(
            read <= super::annexb::NAL_LIMIT + READ_CHUNK,
            "no HEVC picture within the NAL bound"
        );
        scanner.push(&chunk[..n], &mut on)?;
    }
    if !picture.get() {
        scanner.finish(&mut on)?;
    }
    ensure!(picture.get(), "missing pictures or decoder configuration");
    let (width, height) = super::annexb::picture_size(true, &sets.configuration())?;
    Ok(
        serde_json::json!({"streams":[{"codec_type":"video","codec_name":"hevc","width":width,"height":height}]}),
    )
}

/// One read of the Annex B input hashes it with the independent `NalHasher`
/// splitter, sizes every sample and stages the sample bytes (`Payload`).
pub fn remux(
    source: &Path,
    output: &Path,
    times: &[f64],
    terminal: u32,
) -> anyhow::Result<Signature> {
    // Python's `round()` (half to even) sets these stamps in the reference;
    // log clocks ending in exactly 500 ns land on a tie.
    let stamps = times
        .iter()
        .map(|t| (t * f64::from(TIMESCALE)).round_ties_even() as u64)
        .collect::<Vec<_>>();
    ensure!(
        stamps.windows(2).all(|s| s[1] > s[0]),
        "invalid camera clock"
    );
    if stamps.first() != Some(&0) {
        return Err(Unsupported("HEVC clock does not start at zero").into());
    }
    let (plan, signature, payload) = (|| {
        let _profile = crate::profile::Scope::new("pure_hevc_read");
        let mut hash = NalHasher::new(true);
        let mut sizing = Sizing {
            limit: stamps.len(),
            sizes: Vec::with_capacity(stamps.len()),
            sets: Sets::default(),
            payload: Payload::create(output)?,
        };
        walk(source, &mut hash, &mut sizing)?;
        let signature = hash.finish()?;
        ensure!(
            sizing.sizes.len() == stamps.len(),
            "HEVC frame count differs from logged clock"
        );
        let entry = entry(&sizing.sets.configuration())?;
        let samples = sizing
            .sizes
            .iter()
            .enumerate()
            .map(|(i, &(size, key))| {
                let duration = match stamps.get(i + 1) {
                    Some(next) => {
                        u32::try_from(next - stamps[i]).context("HEVC sample duration overflow")?
                    }
                    None => terminal,
                };
                Ok((size, duration, key))
            })
            .collect::<anyhow::Result<Vec<_>>>()?;
        let plan = Plan {
            entry,
            timescale: TIMESCALE,
            samples,
        };
        anyhow::Ok((plan, signature, sizing.payload))
    })()
    .context(Stage::Read)?;
    let _profile = crate::profile::Scope::new("pure_hevc_write");
    super::mp4::write(output, &plan, payload).context(Stage::Write)?;
    Ok(signature)
}

const PENDING_NAL_LIMIT: usize = 4096;
const PENDING_BUF_LIMIT: usize = SAMPLE_LIMIT as usize + SETS_BYTES;

struct SpanUnit<'a> {
    raw: &'a [u8],
    last: bool,
    span: usize,
    /// True when the boundary immediately before this NAL had >= 2 trailing zero bytes
    /// before `00 00 01` (beyond the single zero of a 4-byte Annex B start code).
    ambiguous_boundary_before: bool,
}

/// Bounded streaming Annex B scanner that tracks exact per-NAL byte spans (including 3/4B start codes)
/// and reports leading garbage as well as per-boundary extra zero padding so intra-AU boundaries
/// (such as openpilot's `CODECCONFIG` PPS trailing `0x00` before an IDR 4B start code) are
/// distinguished from inter-AU boundary ambiguity.
struct SpanScanner {
    buffer: Vec<u8>,
    file_pos: u64,
    begin: Option<usize>,
    searched: usize,
    nal_owned_start: u64,
    leading_garbage: bool,
    pending_boundary_ambiguous: bool,
}
impl SpanScanner {
    fn new() -> Self {
        Self {
            buffer: Vec::new(),
            file_pos: 0,
            begin: None,
            searched: 0,
            nal_owned_start: 0,
            leading_garbage: false,
            pending_boundary_ambiguous: false,
        }
    }
    fn push(
        &mut self,
        data: &[u8],
        mut each: impl FnMut(SpanUnit<'_>) -> anyhow::Result<()>,
    ) -> anyhow::Result<()> {
        self.buffer.extend_from_slice(data);
        let mut consumed = 0;
        while let Some(at) = find_start(&self.buffer, self.searched) {
            let abs_at = self.file_pos + at as u64;
            if let Some(begin) = self.begin {
                let raw = &self.buffer[begin..at];
                let trailing_zeros = raw.iter().rev().take_while(|&&b| b == 0).count();
                let (prev_end, next_start) = if trailing_zeros == 0 {
                    (abs_at, abs_at)
                } else {
                    (abs_at - 1, abs_at - 1)
                };
                let span = usize::try_from(prev_end.saturating_sub(self.nal_owned_start))
                    .unwrap_or(usize::MAX);
                let ambiguous_boundary_before = self.pending_boundary_ambiguous;
                self.pending_boundary_ambiguous = trailing_zeros >= 2;
                each(SpanUnit {
                    raw,
                    last: false,
                    span,
                    ambiguous_boundary_before,
                })?;
                self.nal_owned_start = next_start;
            } else if abs_at == 0 || (abs_at == 1 && self.buffer[0] == 0) {
                self.nal_owned_start = 0;
            } else {
                self.leading_garbage = true;
                self.nal_owned_start = abs_at;
            }
            self.begin = Some(at + 3);
            self.searched = at + 3;
            consumed = at + 3;
        }
        self.buffer.drain(..consumed);
        self.file_pos += consumed as u64;
        self.begin = self.begin.map(|b| b - consumed);
        self.searched = self
            .buffer
            .len()
            .saturating_sub(2)
            .max(self.begin.unwrap_or(0));
        ensure!(
            self.buffer.len() <= NAL_LIMIT,
            "NAL unit exceeds bounded memory limit"
        );
        Ok(())
    }
    fn finish(
        self,
        mut each: impl FnMut(SpanUnit<'_>) -> anyhow::Result<()>,
    ) -> anyhow::Result<bool> {
        if let Some(begin) = self.begin {
            let raw = &self.buffer[begin..];
            let abs_end = self.file_pos + self.buffer.len() as u64;
            let span = usize::try_from(abs_end.saturating_sub(self.nal_owned_start))
                .unwrap_or(usize::MAX);
            each(SpanUnit {
                raw,
                last: true,
                span,
                ambiguous_boundary_before: self.pending_boundary_ambiguous,
            })?;
        }
        Ok(self.leading_garbage)
    }
}

struct PendingNal {
    offset: usize,
    len: usize,
    kind: u8,
    is_ps: bool,
    last: bool,
}

#[derive(Default)]
struct PendingAu {
    buf: Vec<u8>,
    nals: Vec<PendingNal>,
    sample_bytes: u64,
    ps_count: usize,
    ps_bytes: usize,
    raw_span: u64,
    payload_span: u64,
    open: bool,
    vcl: usize,
    starts: usize,
    first_starts: bool,
    key: bool,
    eof_trailing_zero: bool,
}
impl PendingAu {
    fn clear(&mut self) {
        self.buf.clear();
        self.nals.clear();
        self.sample_bytes = 0;
        self.ps_count = 0;
        self.ps_bytes = 0;
        self.raw_span = 0;
        self.payload_span = 0;
        self.open = false;
        self.vcl = 0;
        self.starts = 0;
        self.first_starts = false;
        self.key = false;
        self.eof_trailing_zero = false;
    }
}

/// Checks that `short` matches the prefix `long[..short.len()]` AND that the rightmost
/// order-preserving greedy embedding of `short` into `long` maps every index `i` to `i`.
/// Runs in O(short.len() + long.len()).
pub(crate) fn unique_prefix_match(short: &[u64], long: &[u64]) -> bool {
    let n = short.len();
    if n == 0 || long.len() <= n || short != &long[..n] {
        return false;
    }
    let mut j = long.len();
    for i in (0..n).rev() {
        let mut pos = j;
        while pos > 0 {
            pos -= 1;
            if long[pos] == short[i] {
                break;
            }
        }
        if pos != i {
            return false;
        }
        j = pos;
    }
    true
}

pub fn remux_salvage(
    source: &Path,
    output: &Path,
    times: &[f64],
    policy: &SalvagePolicy,
) -> anyhow::Result<(
    Signature,
    TrimStats,
    TailDrop,
    crate::terminal_duration::Terminal,
)> {
    let log_frames = policy.log_frames;
    ensure!(
        times.len() == log_frames && !times.is_empty(),
        "invalid camera clock"
    );
    let max_aus = log_frames
        .saturating_add(super::MAX_FRAME_DIFF)
        .min(super::ts::PACKET_LIMIT);

    let (plan, signature, payload, trim_stats, tail, terminal) = (|| {
        let _profile = crate::profile::Scope::new("pure_hevc_read");
        let mut raw_hash = NalHasher::new(true);
        let mut hash = NalHasher::new(true);
        let mut sets = Sets::default();
        let mut payload = Payload::create(output)?;
        let mut sizes: Vec<(u64, bool)> = Vec::with_capacity(log_frames.min(4096));
        let mut au_raw_bytes: Vec<u64> = Vec::with_capacity(log_frames.min(4096));
        let mut au_payload_bytes: Vec<u64> = Vec::with_capacity(log_frames.min(4096));
        let mut cached_entry: Option<SampleEntry> = None;
        let mut pending = PendingAu::default();
        let mut tail = TailDrop::default();
        let mut eof_tail_dropped = false;
        let mut eof_trailing_zero_in_prefix = false;
        let mut inter_au_ambiguous = false;

        let commit_pending = |pending: &mut PendingAu,
                                  sets: &mut Sets,
                                  hash: &mut NalHasher,
                                  payload: &mut Payload,
                                  sizes: &mut Vec<(u64, bool)>,
                                  au_raw_bytes: &mut Vec<u64>,
                                  au_payload_bytes: &mut Vec<u64>,
                                  cached_entry: &mut Option<SampleEntry>,
                                  eof_trailing_zero_in_prefix: &mut bool|
         -> anyhow::Result<()> {
            ensure!(
                pending.vcl > 0 && pending.first_starts && pending.starts == 1,
                "MP4 sample is not one picture"
            );
            let idx = au_raw_bytes.len();
            ensure!(
                idx < max_aus,
                "invalid HEVC packet count or corrupt packet"
            );
            if idx == 0 {
                ensure!(pending.key, "first HEVC picture is not a keyframe");
            }
            if idx < log_frames {
                for nal in &pending.nals {
                    let raw = &pending.buf[nal.offset..nal.offset + nal.len];
                    if nal.is_ps {
                        if idx == 0 {
                            sets.add(nal.kind, raw)?;
                        }
                        hash.unit(raw)?;
                    } else {
                        let sample = if nal.last { raw } else { framed(raw) };
                        hash.unit(raw)?;
                        payload.nal(sample)?;
                    }
                }
                if idx == 0 {
                    *cached_entry = Some(entry(&sets.configuration())?);
                }
                sizes.push((payload.end_sample(), pending.key));
                if pending.eof_trailing_zero {
                    *eof_trailing_zero_in_prefix = true;
                }
            }
            au_raw_bytes.push(pending.raw_span);
            au_payload_bytes.push(pending.payload_span);
            pending.clear();
            Ok(())
        };

        let mut on = |u: SpanUnit<'_>| -> anyhow::Result<()> {
            ensure!(
                u.raw.len() <= NAL_LIMIT,
                "NAL unit exceeds bounded memory limit"
            );
            let body = trim(u.raw);
            if body.len() < 2 {
                if u.last {
                    let dropped = pending
                        .raw_span
                        .saturating_add(u.span as u64);
                    pending.clear();
                    eof_tail_dropped = true;
                    tail = TailDrop {
                        reason: Some(TailReason::TruncatedNal),
                        partial_bytes: usize::try_from(dropped).unwrap_or(usize::MAX),
                    };
                    return Ok(());
                }
                anyhow::bail!("truncated NAL unit");
            }
            let nal_kind = (body[0] >> 1) & 63;
            ensure!(
                body[0] & 0x80 == 0 || !is_parameter_set(nal_kind, true),
                "forbidden NAL header bit"
            );
            if nal_kind < 32 && body.len() <= 2 {
                if u.last {
                    let dropped = pending
                        .raw_span
                        .saturating_add(u.span as u64);
                    pending.clear();
                    eof_tail_dropped = true;
                    tail = TailDrop {
                        reason: Some(TailReason::TruncatedNal),
                        partial_bytes: usize::try_from(dropped).unwrap_or(usize::MAX),
                    };
                    return Ok(());
                }
                anyhow::bail!("truncated slice header");
            }
            let slice = nal_kind <= 9 || (16..=21).contains(&nal_kind);
            let starts_au = matches!(nal_kind, 32..=37 | 39 | 41..=44 | 48..=55)
                || (slice && body[2] & 0x80 != 0);
            if starts_au && pending.vcl > 0 {
                if u.ambiguous_boundary_before {
                    inter_au_ambiguous = true;
                }
                commit_pending(
                    &mut pending,
                    &mut sets,
                    &mut hash,
                    &mut payload,
                    &mut sizes,
                    &mut au_raw_bytes,
                    &mut au_payload_bytes,
                    &mut cached_entry,
                    &mut eof_trailing_zero_in_prefix,
                )?;
            }

            let is_ps = is_parameter_set(nal_kind, true);
            ensure!(
                pending.nals.len() < PENDING_NAL_LIMIT,
                "invalid video packet or inspection limit"
            );
            let _next_buf = pending
                .buf
                .len()
                .checked_add(u.raw.len())
                .filter(|&n| n <= PENDING_BUF_LIMIT)
                .context("invalid video packet or inspection limit")?;

            if is_ps {
                if au_raw_bytes.is_empty() {
                    let next_count = pending
                        .ps_count
                        .checked_add(1)
                        .filter(|&n| n <= SETS_LIMIT)
                        .context("too many parameter sets before the first picture")?;
                    let next_bytes = pending
                        .ps_bytes
                        .checked_add(u.raw.len())
                        .filter(|&n| n <= SETS_BYTES)
                        .context("too many parameter sets before the first picture")?;
                    pending.ps_count = next_count;
                    pending.ps_bytes = next_bytes;
                } else if !sets.contains(nal_kind, u.raw) {
                    return Err(Unsupported("HEVC parameter sets change mid-stream").into());
                }
            } else {
                let sample_len = if u.last {
                    u.raw.len()
                } else {
                    framed(u.raw).len()
                };
                ensure!(
                    sample_len > 0 && sample_len <= NAL_LIMIT,
                    "NAL unit exceeds bounded memory limit"
                );
                let nal_sample_bytes = 4u64
                    .checked_add(sample_len as u64)
                    .context("invalid video packet or inspection limit")?;
                let next_sample_bytes = pending
                    .sample_bytes
                    .checked_add(nal_sample_bytes)
                    .filter(|&n| n <= SAMPLE_LIMIT)
                    .context("invalid video packet or inspection limit")?;
                pending.sample_bytes = next_sample_bytes;
            }

            let offset = pending.buf.len();
            pending.buf.extend_from_slice(u.raw);
            pending.nals.push(PendingNal {
                offset,
                len: u.raw.len(),
                kind: nal_kind,
                is_ps,
                last: u.last,
            });
            pending.raw_span = pending
                .raw_span
                .checked_add(u.span as u64)
                .context("invalid video packet or inspection limit")?;
            if !is_ps {
                pending.payload_span = pending
                    .payload_span
                    .checked_add(u.span as u64)
                    .context("invalid video packet or inspection limit")?;
            }
            if u.last && u.raw.last() == Some(&0) {
                pending.eof_trailing_zero = true;
            }
            if !is_ps {
                pending.open = true;
                if nal_kind < 32 {
                    let vcl_starts = body[2] & 0x80 != 0;
                    if pending.vcl == 0 {
                        pending.first_starts = vcl_starts;
                    }
                    pending.vcl += 1;
                    pending.starts += usize::from(vcl_starts);
                    pending.key |= (16..=23).contains(&nal_kind);
                }
            }
            Ok(())
        };

        let mut file = std::fs::File::open(source)?;
        let mut scanner = SpanScanner::new();
        let mut chunk = vec![0u8; READ_CHUNK];
        loop {
            let n = file.read(&mut chunk)?;
            if n == 0 {
                break;
            }
            scanner.push(&chunk[..n], &mut on)?;
            raw_hash.feed(&chunk[..n])?;
        }
        let leading_garbage = scanner.finish(&mut on)?;
        let valid_log_lens = policy
            .log_lens
            .as_deref()
            .filter(|lens| lens.len() == log_frames && lens.iter().all(|&l| l > 0));
        if !eof_tail_dropped {
            if pending.vcl > 0 {
                let idx = au_raw_bytes.len();
                let truncated_last_body = if let Some(log_lens) = valid_log_lens
                    && idx < log_frames
                {
                    let later = &log_lens[idx + 1..];
                    if idx == 0 {
                        if pending.payload_span < log_lens[0] && pending.raw_span != log_lens[0] {
                            ensure!(
                                !later.contains(&pending.payload_span)
                                    && !later.contains(&pending.raw_span),
                                "HEVC tail frame matches a later logged frame length"
                            );
                            true
                        } else {
                            false
                        }
                    } else {
                        let candidate = if au_payload_bytes.as_slice() == &log_lens[..idx] {
                            Some((au_payload_bytes.as_slice(), pending.payload_span))
                        } else if au_raw_bytes.as_slice() == &log_lens[..idx] {
                            Some((au_raw_bytes.as_slice(), pending.raw_span))
                        } else {
                            None
                        };
                        if let Some((prefix, last_span)) = candidate
                            && last_span < log_lens[idx]
                        {
                            ensure!(
                                !later.contains(&last_span),
                                "HEVC tail frame matches a later logged frame length"
                            );
                            ensure!(
                                unique_prefix_match(prefix, log_lens),
                                "HEVC frame byte lengths do not uniquely match prefix"
                            );
                            true
                        } else {
                            false
                        }
                    }
                } else {
                    false
                };
                if truncated_last_body {
                    ensure!(
                        pending.first_starts && pending.starts == 1,
                        "MP4 sample is not one picture"
                    );
                    if idx == 0 {
                        ensure!(pending.key, "first HEVC picture is not a keyframe");
                    }
                    let dropped = pending.raw_span;
                    pending.clear();
                    tail = TailDrop {
                        reason: Some(TailReason::TruncatedNal),
                        partial_bytes: usize::try_from(dropped).unwrap_or(usize::MAX),
                    };
                } else {
                    commit_pending(
                        &mut pending,
                        &mut sets,
                        &mut hash,
                        &mut payload,
                        &mut sizes,
                        &mut au_raw_bytes,
                        &mut au_payload_bytes,
                        &mut cached_entry,
                        &mut eof_trailing_zero_in_prefix,
                    )?;
                }
            } else if pending.open {
                let dropped = pending.raw_span;
                pending.clear();
                tail = TailDrop {
                    reason: Some(TailReason::TrailingNonVcl),
                    partial_bytes: usize::try_from(dropped).unwrap_or(usize::MAX),
                };
            }
        }

        let source_frames = au_raw_bytes.len();
        let kept = super::check_salvage_counts(source_frames, log_frames)?;
        if source_frames != log_frames {
            let normal_rotation = log_frames >= 1180
                && policy.has_next_camera_frame
                && !policy.log_truncated
                && !tail.is_dropped();
            ensure!(
                !normal_rotation,
                "HEVC frame count differs from logged clock"
            );
            let ownership_ambiguous = leading_garbage
                || inter_au_ambiguous
                || (source_frames < log_frames && eof_trailing_zero_in_prefix);
            ensure!(
                !ownership_ambiguous,
                "HEVC frame byte span ownership is ambiguous"
            );
            let log_lens = valid_log_lens.ok_or_else(|| {
                anyhow::anyhow!(
                    "HEVC frame count differs from logged clock without frame byte lengths"
                )
            })?;
            let matched = if source_frames < log_frames {
                unique_prefix_match(&au_payload_bytes, log_lens)
                    || unique_prefix_match(&au_raw_bytes, log_lens)
            } else {
                unique_prefix_match(log_lens, &au_payload_bytes)
                    || unique_prefix_match(log_lens, &au_raw_bytes)
            };
            ensure!(
                matched,
                "HEVC frame byte lengths do not uniquely match prefix"
            );
        }

        let commit_signature = hash.finish()?;
        let signature = if source_frames == log_frames && !tail.is_dropped() {
            let independent = raw_hash.finish()?;
            ensure!(
                independent == commit_signature,
                "HEVC independent input signature mismatch"
            );
            independent
        } else {
            commit_signature
        };
        let entry = match cached_entry {
            Some(e) => e,
            None => entry(&sets.configuration())?,
        };
        let prefix_times = &times[..kept];
        let stamps_u64 = prefix_times
            .iter()
            .map(|t| (t * f64::from(TIMESCALE)).round_ties_even() as u64)
            .collect::<Vec<_>>();
        let stamps_i64 = prefix_times
            .iter()
            .map(|t| (t * f64::from(TIMESCALE)).round_ties_even() as i64)
            .collect::<Vec<_>>();
        ensure!(
            stamps_u64.windows(2).all(|s| s[1] > s[0]),
            "invalid camera clock"
        );
        if stamps_u64.first() != Some(&0) {
            return Err(Unsupported("HEVC clock does not start at zero").into());
        }
        let effective_next_ns = if kept < log_frames {
            policy.gap_ns.get(kept - 1).copied().filter(|&g| g > 0)
        } else {
            policy.next_frame_ns.filter(|&g| g > 0)
        };
        let terminal =
            crate::terminal_duration::decide(&stamps_i64, TIMESCALE, effective_next_ns)?;
        let terminal_u32 = u32::try_from(terminal.ticks)
            .ok()
            .filter(|t| *t > 0)
            .ok_or(Unsupported("last sample duration"))?;
        ensure!(sizes.len() == kept, "HEVC frame count differs from logged clock");
        let samples = sizes
            .iter()
            .enumerate()
            .map(|(i, &(size, key))| {
                let duration = match stamps_u64.get(i + 1) {
                    Some(next) => u32::try_from(next - stamps_u64[i])
                        .context("HEVC sample duration overflow")?,
                    None => terminal_u32,
                };
                Ok((size, duration, key))
            })
            .collect::<anyhow::Result<Vec<_>>>()?;
        let plan = Plan {
            entry,
            timescale: TIMESCALE,
            samples,
        };
        let trim_stats = TrimStats::from_counts(source_frames, log_frames, kept, &tail);
        anyhow::Ok((plan, signature, payload, trim_stats, tail, terminal))
    })()
    .context(Stage::Read)?;
    let _profile = crate::profile::Scope::new("pure_hevc_write");
    super::mp4::write(output, &plan, payload).context(Stage::Write)?;
    Ok((signature, trim_stats, tail, terminal))
}
