//! Deterministic integration and unit verification for truncated-segment compatibility (AC1, AC3-AC8).
mod common;

use capnp::{message::Builder, serialize};
use common::{begin, finish, http, open, pair, serve, upload_all};
use roadviewer_hars::{
    convert, log_capnp, logs, media,
    pure_remux::{self, FailureClass, Job, SalvagePolicy, TailDrop, TailReason, readback},
    pure_reverse,
    store::sha,
    terminal_duration::{self, Basis},
};
use serde_json::{Value, json};
use std::{
    path::Path,
    process::{Command, Stdio},
};

const BIN: &str = env!("CARGO_BIN_EXE_roadviewer-hars");
const BASE_NS: u64 = 10_000_000_000;
const STEP_NS: u64 = 50_000_000;
const NEXT_GAP_NS: u64 = 47_000_000;

fn ffmpeg_encode(frames: usize, args: &[&str], out: &Path) -> Vec<u8> {
    let status = Command::new("ffmpeg")
        .args(["-v", "error", "-nostdin", "-y", "-f", "lavfi", "-i"])
        .arg("testsrc2=size=160x96:rate=20")
        .args(["-frames:v", &frames.to_string(), "-an", "-threads", "1"])
        .args(args)
        .arg(out)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .unwrap();
    assert!(
        status.success(),
        "ffmpeg encode failed for {}",
        out.display()
    );
    std::fs::read(out).unwrap()
}

fn encode_ts(frames: usize, out: &Path) -> Vec<u8> {
    ffmpeg_encode(
        frames,
        &[
            "-pix_fmt",
            "yuv420p",
            "-c:v",
            "libx264",
            "-bf",
            "0",
            "-g",
            "20",
            "-preset",
            "ultrafast",
            "-f",
            "mpegts",
        ],
        out,
    )
}

fn encode_hevc(frames: usize, slices: usize, out: &Path) -> Vec<u8> {
    let x265 =
        format!("pools=1:frame-threads=1:bframes=0:keyint=20:slices={slices}:log-level=error");
    ffmpeg_encode(
        frames,
        &[
            "-pix_fmt",
            "yuv420p",
            "-c:v",
            "libx265",
            "-x265-params",
            &x265,
            "-f",
            "hevc",
        ],
        out,
    )
}

fn framemd5(path: &Path) -> Vec<String> {
    let out = Command::new("ffmpeg")
        .args(["-v", "error", "-xerror", "-nostdin", "-i"])
        .arg(path)
        .args(["-f", "framemd5", "-"])
        .output()
        .unwrap();
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        out.status.success() && stderr.trim().is_empty(),
        "ffmpeg framemd5 failed for {}: status={}, stderr={stderr}",
        path.display(),
        out.status
    );
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter(|l| !l.starts_with('#') && !l.trim().is_empty())
        .map(|l| l.split(',').next_back().unwrap().trim().to_owned())
        .collect()
}

fn ffprobe_frames(path: &Path) -> usize {
    let out = Command::new("ffprobe")
        .args([
            "-v",
            "error",
            "-count_packets",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=nb_read_packets",
            "-of",
            "csv=p=0",
        ])
        .arg(path)
        .output()
        .unwrap();
    assert!(out.status.success());
    String::from_utf8_lossy(&out.stdout)
        .trim()
        .parse::<usize>()
        .unwrap()
}

/// Independent Annex B NAL splitter returning (owned_start_offset, nal_body_slice, start_code_len).
fn split_annexb_with_offsets(bytes: &[u8]) -> Vec<(usize, usize, Vec<u8>)> {
    let mut starts = Vec::new();
    let mut i = 0;
    while i + 2 < bytes.len() {
        if i + 3 < bytes.len() && bytes[i..i + 4] == [0, 0, 0, 1] {
            starts.push((i, i + 4));
            i += 4;
        } else if bytes[i..i + 3] == [0, 0, 1] {
            starts.push((i, i + 3));
            i += 3;
        } else {
            i += 1;
        }
    }
    let mut out = Vec::new();
    for (idx, &(sc_start, body_start)) in starts.iter().enumerate() {
        let end = starts.get(idx + 1).map_or(bytes.len(), |s| s.0);
        out.push((sc_start, end, bytes[body_start..end].to_vec()));
    }
    out
}

/// Groups a raw HEVC Annex B bitstream into access units using the HEVC AU start rules,
/// returning `(byte_start, byte_end, vcl_count)` for each AU.
fn split_hevc_aus(bytes: &[u8]) -> Vec<(usize, usize, usize)> {
    let nals = split_annexb_with_offsets(bytes);
    let mut aus: Vec<(usize, usize, usize)> = Vec::new();
    let mut cur_start: Option<usize> = None;
    let mut cur_end = 0usize;
    let mut cur_vcl = 0usize;
    for (sc_start, end, body) in nals {
        let mut trimmed = body.as_slice();
        while trimmed.last() == Some(&0) {
            trimmed = &trimmed[..trimmed.len() - 1];
        }
        let kind = (trimmed[0] >> 1) & 63;
        let slice = kind <= 9 || (16..=21).contains(&kind);
        let starts = matches!(kind, 32..=37 | 39 | 41..=44 | 48..=55)
            || (slice && trimmed.len() > 2 && trimmed[2] & 0x80 != 0);
        if starts && cur_vcl > 0 {
            aus.push((cur_start.unwrap(), cur_end, cur_vcl));
            cur_start = None;
            cur_vcl = 0;
        }
        if cur_start.is_none() {
            cur_start = Some(sc_start);
        }
        cur_end = end;
        if kind < 32 {
            cur_vcl += 1;
        }
    }
    if cur_vcl > 0 {
        aus.push((cur_start.unwrap(), cur_end, cur_vcl));
    }
    aus
}

/// Builds a synthetic rlog.zst with configurable timestamps, optional `EncodeIdx.len`, and optional next frame.
struct RlogSpec<'a> {
    stamps: &'a [u64],
    q_stamps: Option<&'a [u64]>,
    front_lens: Option<&'a [u32]>,
    wide_lens: Option<&'a [u32]>,
    next_eof: Option<u64>,
    truncate_zstd: bool,
}

fn build_rlog(spec: &RlogSpec<'_>) -> Vec<u8> {
    let mut raw = Vec::new();
    {
        let mut emit = |stamp: u64, fill: &dyn Fn(log_capnp::event::Builder<'_>)| {
            let mut msg = Builder::new_default();
            let mut event = msg.init_root::<log_capnp::event::Builder>();
            event.set_log_mono_time(stamp);
            event.set_valid(true);
            fill(event);
            serialize::write_message(&mut raw, &msg).unwrap();
        };
        emit(BASE_NS - 2_000_000_000, &|e| {
            e.init_clocks()
                .set_wall_time_nanos(1_700_000_000 * 1_000_000_000);
        });
        let n = spec.stamps.len();
        for i in 0..n {
            let frame = 100 + i as u32;
            let eof = spec.stamps[i];
            let q_eof = spec.q_stamps.map_or(eof, |qs| qs[i]);
            emit(eof, &|e| {
                let mut c = e.init_road_camera_state();
                c.set_frame_id(frame);
                c.set_timestamp_eof(eof);
            });
            emit(eof, &|e| {
                let mut c = e.init_wide_road_camera_state();
                c.set_frame_id(frame);
                c.set_timestamp_eof(eof);
            });
            emit(q_eof + 1, &|e| {
                let mut x = e.init_q_road_encode_idx();
                x.set_frame_id(frame);
                x.set_segment_id(i as u32);
                x.set_timestamp_eof(q_eof);
            });
            emit(eof + 1, &|e| {
                let mut x = e.init_road_encode_idx();
                x.set_frame_id(frame);
                x.set_segment_id(i as u32);
                x.set_timestamp_eof(eof);
                if let Some(lens) = spec.front_lens {
                    x.set_len(lens[i]);
                }
            });
            emit(eof + 1, &|e| {
                let mut x = e.init_wide_road_encode_idx();
                x.set_frame_id(frame);
                x.set_segment_id(i as u32);
                x.set_timestamp_eof(eof);
                if let Some(lens) = spec.wide_lens {
                    x.set_len(lens[i]);
                }
            });
            emit(eof + 20_000_000, &|e| {
                let mut m = e.init_model_v2();
                m.set_frame_id(frame);
                m.set_timestamp_eof(eof);
                let line = |mut l: log_capnp::x_y_z_t_data::Builder<'_>, y: f32| {
                    let mut ys = l.reborrow().init_y(3);
                    for k in 0..3 {
                        ys.set(k, y + k as f32 * 0.1);
                    }
                    let mut xs = l.reborrow().init_x(3);
                    for (k, x) in [0f32, 10., 30.].into_iter().enumerate() {
                        xs.set(k as u32, x);
                    }
                    l.init_z(3);
                };
                line(m.reborrow().init_position(), 0.);
                let mut lanes = m.reborrow().init_lane_lines(4);
                for (k, y) in [-5f32, -1.5, 1.5, 5.].into_iter().enumerate() {
                    line(lanes.reborrow().get(k as u32), y);
                }
                let mut edges = m.reborrow().init_road_edges(2);
                for (k, y) in [-6f32, 6.].into_iter().enumerate() {
                    line(edges.reborrow().get(k as u32), y);
                }
                let mut probs = m.reborrow().init_lane_line_probs(4);
                for (k, p) in [0.1f32, 0.9, 0.9, 0.1].into_iter().enumerate() {
                    probs.set(k as u32, p);
                }
                let mut stds = m.init_road_edge_stds(2);
                stds.set(0, 0.2);
                stds.set(1, 0.2);
            });
        }
        if let Some(next_eof) = spec.next_eof {
            let frame = 100 + n as u32;
            emit(next_eof, &|e| {
                let mut c = e.init_road_camera_state();
                c.set_frame_id(frame);
                c.set_timestamp_eof(next_eof);
            });
            emit(next_eof, &|e| {
                let mut c = e.init_wide_road_camera_state();
                c.set_frame_id(frame);
                c.set_timestamp_eof(next_eof);
            });
        }
    }
    let mut enc = zstd::stream::write::Encoder::new(Vec::new(), 1).unwrap();
    enc.include_checksum(true).unwrap();
    std::io::Write::write_all(&mut enc, &raw).unwrap();
    let mut zst = enc.finish().unwrap();
    if spec.truncate_zstd {
        zst.truncate(zst.len() - 2);
    }
    zst
}

fn uniform_stamps(count: usize) -> Vec<u64> {
    (0..count).map(|i| BASE_NS + i as u64 * STEP_NS).collect()
}

/// Parses MPEG-TS packets and returns `(video_pid, vec_of_(packet_index, is_pusi, pts))`.
fn scan_ts_packets(ts: &[u8]) -> (u16, Vec<(usize, bool, Option<u64>)>) {
    assert_eq!(ts.len() % 188, 0);
    let mut video_pid = None;
    let mut out = Vec::new();
    for (idx, pkt) in ts.as_chunks::<188>().0.iter().enumerate() {
        assert_eq!(pkt[0], 0x47);
        let pid = (u16::from(pkt[1] & 0x1f) << 8) | u16::from(pkt[2]);
        let pusi = pkt[1] & 0x40 != 0;
        let afc = (pkt[3] >> 4) & 3;
        if afc & 1 == 0 {
            continue;
        }
        let pay_start = if afc == 3 { 5 + usize::from(pkt[4]) } else { 4 };
        if pay_start >= 188 {
            continue;
        }
        let payload = &pkt[pay_start..];
        if pid == 0x100 || (video_pid.is_none() && pusi && payload.starts_with(&[0, 0, 1, 0xe0])) {
            video_pid = Some(pid);
        }
        if Some(pid) == video_pid {
            let pts = if pusi
                && payload.len() >= 14
                && payload.starts_with(&[0, 0, 1, 0xe0])
                && (payload[7] & 0x80 != 0)
            {
                let b = &payload[9..14];
                let val = ((u64::from(b[0] & 0x0e)) << 29)
                    | (u64::from(b[1]) << 22)
                    | ((u64::from(b[2] & 0xfe)) << 14)
                    | (u64::from(b[3]) << 7)
                    | (u64::from(b[4]) >> 1);
                Some(val)
            } else {
                None
            };
            out.push((idx, pusi, pts));
        }
    }
    (video_pid.expect("video PID"), out)
}

fn encode_pts_bytes(pts: u64) -> [u8; 5] {
    let p = pts & ((1u64 << 33) - 1);
    [
        0x21 | (((p >> 29) as u8) & 0x0e),
        ((p >> 22) & 0xff) as u8,
        0x01 | (((p >> 14) as u8) & 0xfe),
        ((p >> 7) & 0xff) as u8,
        0x01 | (((p << 1) as u8) & 0xfe),
    ]
}

fn rewrite_ts_pts(ts: &[u8], mut f: impl FnMut(usize, u64) -> (u64, Option<u64>)) -> Vec<u8> {
    let (vpid, _) = scan_ts_packets(ts);
    let mut out = ts.to_vec();
    let mut frame_idx = 0usize;
    for pkt in out.as_chunks_mut::<188>().0 {
        let pid = (u16::from(pkt[1] & 0x1f) << 8) | u16::from(pkt[2]);
        let pusi = pkt[1] & 0x40 != 0;
        let afc = (pkt[3] >> 4) & 3;
        if pid != vpid || !pusi || (afc & 1 == 0) {
            continue;
        }
        let pay_start = if afc == 3 { 5 + usize::from(pkt[4]) } else { 4 };
        let payload = &mut pkt[pay_start..];
        if payload.len() >= 14 && payload.starts_with(&[0, 0, 1, 0xe0]) && (payload[7] & 0x80 != 0)
        {
            let b = &payload[9..14];
            let orig = ((u64::from(b[0] & 0x0e)) << 29)
                | (u64::from(b[1]) << 22)
                | ((u64::from(b[2] & 0xfe)) << 14)
                | (u64::from(b[3]) << 7)
                | (u64::from(b[4]) >> 1);
            let (new_pts, new_dts) = f(frame_idx, orig);
            let pts_bytes = encode_pts_bytes(new_pts);
            payload[9..14].copy_from_slice(&pts_bytes);
            if let Some(dts) = new_dts
                && payload[7] & 0x40 != 0
                && payload.len() >= 19
            {
                let mut p_bytes = encode_pts_bytes(new_pts);
                p_bytes[0] = (p_bytes[0] & 0x0f) | 0x30;
                payload[9..14].copy_from_slice(&p_bytes);
                let mut d_bytes = encode_pts_bytes(dts);
                d_bytes[0] = (d_bytes[0] & 0x0f) | 0x10;
                payload[14..19].copy_from_slice(&d_bytes);
            }
            frame_idx += 1;
        }
    }
    out
}

/// Extracts the exact byte offset where the `n`-th video PES starts in a TS stream.
fn ts_pes_packet_starts(ts: &[u8]) -> Vec<usize> {
    let (_, pkts) = scan_ts_packets(ts);
    pkts.into_iter()
        .filter_map(|(idx, pusi, _)| pusi.then_some(idx))
        .collect()
}

/// Builds a minimal valid MPEG-TS file containing PAT + PMT + the given list of video PES frames.
/// Each frame is `(pts, dts_opt, pes_packet_len_override, annexb_data)`.
type SyntheticPes = (u64, Option<u64>, Option<u16>, Vec<u8>);

fn build_synthetic_ts(frames: &[SyntheticPes]) -> Vec<u8> {
    let mut out = Vec::new();
    // PAT (PID 0): program 1 -> PMT PID 0x1000
    let mut pat = [0xffu8; 188];
    pat[0] = 0x47;
    pat[1] = 0x40;
    pat[2] = 0x00;
    pat[3] = 0x10;
    pat[4] = 0x00; // pointer_field
    let pat_sec = [
        0x00, 0xb0, 0x0d, // table_id=0, section_len=13
        0x00, 0x01, // tsid=1
        0xc1, 0x00, 0x00, // ver=0, cur=1, sec=0, last=0
        0x00, 0x01, 0xf0, 0x00, // prog=1, PMT PID=0x1000
    ];
    let crc = mpeg_crc32(&pat_sec);
    pat[5..5 + pat_sec.len()].copy_from_slice(&pat_sec);
    pat[5 + pat_sec.len()..5 + pat_sec.len() + 4].copy_from_slice(&crc.to_be_bytes());
    out.extend_from_slice(&pat);

    // PMT (PID 0x1000): H.264 stream type 0x1b on PID 0x0100
    let mut pmt = [0xffu8; 188];
    pmt[0] = 0x47;
    pmt[1] = 0x50;
    pmt[2] = 0x00;
    pmt[3] = 0x10;
    pmt[4] = 0x00;
    let pmt_sec = [
        0x02, 0xb0, 0x12, // table_id=2, section_len=18
        0x00, 0x01, // prog=1
        0xc1, 0x00, 0x00, // ver=0, cur=1
        0xe1, 0x00, // PCR PID=0x0100
        0xf0, 0x00, // prog_info_len=0
        0x1b, 0xe1, 0x00, 0xf0, 0x00, // stream_type=H.264, ES PID=0x0100
    ];
    let crc = mpeg_crc32(&pmt_sec);
    pmt[5..5 + pmt_sec.len()].copy_from_slice(&pmt_sec);
    pmt[5 + pmt_sec.len()..5 + pmt_sec.len() + 4].copy_from_slice(&crc.to_be_bytes());
    out.extend_from_slice(&pmt);

    let mut cc: u8 = 0;
    for (pts, dts_opt, len_override, data) in frames {
        let mut pes = Vec::new();
        pes.extend_from_slice(&[0x00, 0x00, 0x01, 0xe0]);
        let has_dts = dts_opt.is_some();
        let hdr_len = if has_dts { 10u8 } else { 5u8 };
        let pes_len = len_override
            .unwrap_or_else(|| u16::try_from(3 + usize::from(hdr_len) + data.len()).unwrap_or(0));
        pes.extend_from_slice(&pes_len.to_be_bytes());
        pes.push(0x80);
        pes.push(if has_dts { 0xc0 } else { 0x80 });
        pes.push(hdr_len);
        if let Some(dts) = dts_opt {
            let mut p = encode_pts_bytes(*pts);
            p[0] = (p[0] & 0x0f) | 0x30;
            pes.extend_from_slice(&p);
            let mut d = encode_pts_bytes(*dts);
            d[0] = (d[0] & 0x0f) | 0x10;
            pes.extend_from_slice(&d);
        } else {
            pes.extend_from_slice(&encode_pts_bytes(*pts));
        }
        pes.extend_from_slice(data);

        let mut offset = 0usize;
        let mut first = true;
        while offset < pes.len() {
            let rem = pes.len() - offset;
            let mut pkt = [0xffu8; 188];
            pkt[0] = 0x47;
            pkt[1] = if first { 0x41 } else { 0x01 }; // PID 0x0100
            pkt[2] = 0x00;
            if rem >= 184 {
                pkt[3] = 0x10 | (cc & 0x0f);
                pkt[4..188].copy_from_slice(&pes[offset..offset + 184]);
                offset += 184;
            } else {
                let stuff = 184 - rem;
                pkt[3] = 0x30 | (cc & 0x0f);
                pkt[4] = (stuff - 1) as u8;
                if stuff >= 2 {
                    pkt[5] = 0x00; // adaptation flags
                }
                pkt[4 + stuff..188].copy_from_slice(&pes[offset..]);
                offset = pes.len();
            }
            out.extend_from_slice(&pkt);
            cc = (cc + 1) & 0x0f;
            first = false;
        }
    }
    out
}

fn mpeg_crc32(data: &[u8]) -> u32 {
    let mut crc = 0xffff_ffffu32;
    for &b in data {
        crc ^= u32::from(b) << 24;
        for _ in 0..8 {
            crc = if crc & 0x8000_0000 != 0 {
                (crc << 1) ^ 0x04c1_1db7
            } else {
                crc << 1
            };
        }
    }
    crc
}

// =========================================================================
// AC1: Legacy Job JSON & clean summary/video schema preservation
// =========================================================================

#[tokio::test]
async fn ac1_legacy_job_json_and_clean_summary_preserve_strict_contract() {
    let temp = tempfile::tempdir().unwrap();
    let ts_path = temp.path().join("qcamera.ts");
    let hevc_path = temp.path().join("fcamera.hevc");
    encode_ts(20, &ts_path);
    encode_hevc(20, 1, &hevc_path);
    let stamps = uniform_stamps(20);
    let rlog_path = temp.path().join("rlog.zst");
    std::fs::write(
        &rlog_path,
        build_rlog(&RlogSpec {
            stamps: &stamps,
            q_stamps: None,
            front_lens: None,
            wide_lens: None,
            next_eof: Some(stamps[19] + NEXT_GAP_NS),
            truncate_zstd: false,
        }),
    )
    .unwrap();

    // 1. Legacy Job JSON (without salvage field) deserializes as strict mode on __pure-remux.
    let job_json = json!({
        "kind": "fcamera.hevc",
        "times": (0..20).map(|i| i as f64 * 0.05).collect::<Vec<_>>(),
        "terminal": 47_000u64,
        "offset": 0i64
    });
    let job_path = temp.path().join("legacy.job.json");
    let out_mp4 = temp.path().join("legacy.mp4");
    std::fs::write(&job_path, serde_json::to_vec(&job_json).unwrap()).unwrap();
    let res = Command::new(BIN)
        .args(["__pure-remux"])
        .arg(&hevc_path)
        .arg(&job_path)
        .arg(&out_mp4)
        .output()
        .unwrap();
    assert!(
        res.status.success(),
        "{}",
        String::from_utf8_lossy(&res.stderr)
    );
    let reply: Value = serde_json::from_slice(&res.stdout).unwrap();
    assert_eq!(reply["result"], "done");
    assert!(reply.get("trim").is_none());
    assert!(reply.get("tail").is_none());
    assert!(reply.get("terminal").is_none());

    // 2. Clean convert-log produces ZERO new keys on summary/videos.
    let clean_out = temp.path().join("prepared_clean");
    let status = Command::new(BIN)
        .args(["convert-log"])
        .arg(&rlog_path)
        .arg(&clean_out)
        .arg("clean-seg")
        .status()
        .unwrap();
    assert!(status.success());
    let summary: Value =
        serde_json::from_slice(&std::fs::read(clean_out.join("summary.json")).unwrap()).unwrap();
    assert!(summary["warnings"].as_array().unwrap().is_empty());
    for cam in ["qcamera", "front"] {
        let v = &summary["videos"][cam];
        assert!(v.is_object(), "{cam}");
        assert!(
            v.get("trimmed").is_none(),
            "clean {cam} must not set trimmed"
        );
        assert!(
            v.get("reversible").is_none(),
            "clean {cam} must not set reversible"
        );
        assert!(v.get("trim").is_none(), "clean {cam} must not set trim");
    }
}

// =========================================================================
// AC3: MPEG-TS tail salvage, count bounds, clock/spread, double-read & framemd5
// =========================================================================

#[tokio::test]
async fn ac3_ts_salvage_matrix_and_negative_controls() {
    let temp = tempfile::tempdir().unwrap();
    let ts25_path = temp.path().join("src25.ts");
    let ts25 = encode_ts(25, &ts25_path);
    let starts = ts_pes_packet_starts(&ts25);
    assert_eq!(starts.len(), 25);

    // Extract clean 18-frame and 20-frame prefix TS files (from the same source!).
    let ts18 = ts25[..starts[18] * 188].to_vec();
    let ts20 = ts25[..starts[20] * 188].to_vec();
    let ts18_path = temp.path().join("clean18.ts");
    let ts20_path = temp.path().join("clean20.ts");
    std::fs::write(&ts18_path, &ts18).unwrap();
    std::fs::write(&ts20_path, &ts20).unwrap();

    // Baseline clean 18-frame and 20-frame MP4s for framemd5 and signature comparison.
    let stamps20 = uniform_stamps(20);
    let base18_mp4 = temp.path().join("base18.mp4");
    let insp18 = media::inspect(&ts18_path, "qcamera.ts").await.unwrap();
    let times18: Vec<f64> = (0..18).map(|i| i as f64 * 0.05).collect();
    media::remux_using(
        &ts18_path,
        "qcamera.ts",
        &base18_mp4,
        &times18,
        Some(STEP_NS),
    )
    .await
    .unwrap();
    let md5_18 = framemd5(&base18_mp4);
    assert_eq!(md5_18.len(), 18);

    let base20_mp4 = temp.path().join("base20.mp4");
    let insp20 = media::inspect(&ts20_path, "qcamera.ts").await.unwrap();
    let times20: Vec<f64> = (0..20).map(|i| i as f64 * 0.05).collect();
    media::remux_using(
        &ts20_path,
        "qcamera.ts",
        &base20_mp4,
        &times20,
        Some(NEXT_GAP_NS),
    )
    .await
    .unwrap();
    let md5_20 = framemd5(&base20_mp4);
    assert_eq!(md5_20.len(), 20);

    // 1. K/M = 25/20, 18/20, 20/20 + truncated tail (PUSI=1 and PUSI=0 partial packet).
    // Case 1a: K=25, M=20 via convert-log
    {
        let dir = temp.path().join("ts_k25_m20");
        std::fs::create_dir(&dir).unwrap();
        std::fs::write(dir.join("qcamera.ts"), &ts25).unwrap();
        std::fs::write(
            dir.join("rlog.zst"),
            build_rlog(&RlogSpec {
                stamps: &stamps20,
                q_stamps: None,
                front_lens: None,
                wide_lens: None,
                next_eof: Some(stamps20[19] + NEXT_GAP_NS),
                truncate_zstd: false,
            }),
        )
        .unwrap();
        let out = dir.join("out");
        let summary = convert::prepare(
            dir.join("rlog.zst"),
            out.clone(),
            "k25m20".into(),
            |_, _| {},
        )
        .await
        .unwrap();
        let v = &summary["videos"]["qcamera"];
        assert_eq!(v["frames"], 20);
        assert_eq!(v["trimmed"], true);
        assert_eq!(v["reversible"], false);
        assert_eq!(v["trim"]["sourceFrames"], 25);
        assert_eq!(v["trim"]["logFrames"], 20);
        assert_eq!(v["trim"]["keptFrames"], 20);
        assert_eq!(v["trim"]["droppedVideoFrames"], 5);
        assert_eq!(v["trim"]["droppedLogFrames"], 0);
        assert_eq!(v["trim"]["droppedIncompleteTail"], false);
        assert_eq!(framemd5(&out.join("camera.mp4")), md5_20);
        let (rb, _) = readback::inspect(&out.join("camera.mp4"), false).unwrap();
        assert_eq!(rb.signature, insp20.signature);
    }

    // Case 1b: K=18, M=20 (plus partial packet cutting inside frame 18's first packet, PUSI=1 -> 18 kept)
    {
        let dir = temp.path().join("ts_k18_m20_pusi1");
        std::fs::create_dir(&dir).unwrap();
        let mut cut = ts25[..starts[18] * 188 + 40].to_vec();
        // Verify packet at starts[18] has PUSI=1 and payload_start < 40.
        assert_eq!(cut[starts[18] * 188], 0x47);
        assert_ne!(cut[starts[18] * 188 + 1] & 0x40, 0);
        // Ensure partial length is 40 bytes (cut inside video payload with PUSI=1).
        assert_eq!(cut.len() % 188, 40);
        std::fs::write(dir.join("qcamera.ts"), &cut).unwrap();
        std::fs::write(
            dir.join("rlog.zst"),
            build_rlog(&RlogSpec {
                stamps: &stamps20,
                q_stamps: None,
                front_lens: None,
                wide_lens: None,
                next_eof: None,
                truncate_zstd: false,
            }),
        )
        .unwrap();
        let out = dir.join("out");
        let summary = convert::prepare(
            dir.join("rlog.zst"),
            out.clone(),
            "k18m20".into(),
            |_, _| {},
        )
        .await
        .unwrap();
        let v = &summary["videos"]["qcamera"];
        assert_eq!(v["frames"], 18);
        assert_eq!(v["trimmed"], true);
        assert_eq!(v["reversible"], false);
        assert_eq!(v["trim"]["sourceFrames"], 18);
        assert_eq!(v["trim"]["logFrames"], 20);
        assert_eq!(v["trim"]["keptFrames"], 18);
        assert_eq!(v["trim"]["droppedLogFrames"], 2);
        assert_eq!(v["trim"]["droppedIncompleteTail"], true);
        assert_eq!(v["trim"]["droppedTailBytes"], 40);
        assert_eq!(framemd5(&out.join("camera.mp4")), md5_18);
        let (rb, _) = readback::inspect(&out.join("camera.mp4"), false).unwrap();
        assert_eq!(rb.signature, insp18.signature);

        // Now test PUSI=0 continuation partial packet on a multi-packet PES!
        // Find a frame `f` whose PES spans >= 2 TS packets.
        let multi_idx = (1..20)
            .find(|&f| starts[f + 1] - starts[f] >= 2)
            .expect("multi-packet PES");
        let cont_pkt_offset = (starts[multi_idx] + 1) * 188;
        assert_eq!(ts25[cont_pkt_offset + 1] & 0x40, 0, "must be PUSI=0");
        cut = ts25[..cont_pkt_offset + 50].to_vec();
        let pusi0_path = temp.path().join("pusi0.ts");
        std::fs::write(&pusi0_path, &cut).unwrap();
        let si = media::inspect_ts_salvage(&pusi0_path, multi_idx + 1)
            .await
            .unwrap();
        assert_eq!(
            si.source_frames, multi_idx,
            "PUSI=0 partial packet must drop both partial packet and pending PES"
        );
        assert_eq!(
            si.tail,
            TailDrop {
                reason: Some(TailReason::PartialTsPacket),
                partial_bytes: 50,
            }
        );
    }

    // Case 1c: K=20, M=20 + truncated 21st PES tail (PUSI=1 partial 187B)
    {
        let dir = temp.path().join("ts_k20_m20_tail");
        std::fs::create_dir(&dir).unwrap();
        let cut = ts25[..starts[20] * 188 + 187].to_vec();
        std::fs::write(dir.join("qcamera.ts"), &cut).unwrap();
        std::fs::write(
            dir.join("rlog.zst"),
            build_rlog(&RlogSpec {
                stamps: &stamps20,
                q_stamps: None,
                front_lens: None,
                wide_lens: None,
                next_eof: Some(stamps20[19] + NEXT_GAP_NS),
                truncate_zstd: false,
            }),
        )
        .unwrap();
        let out = dir.join("out");
        let summary = convert::prepare(
            dir.join("rlog.zst"),
            out.clone(),
            "k20tail".into(),
            |_, _| {},
        )
        .await
        .unwrap();
        let v = &summary["videos"]["qcamera"];
        assert_eq!(v["frames"], 20);
        assert_eq!(v["trimmed"], true);
        assert_eq!(v["reversible"], false);
        assert_eq!(v["trim"]["droppedIncompleteTail"], true);
        assert_eq!(v["trim"]["droppedTailBytes"], 187);
        assert_eq!(framemd5(&out.join("camera.mp4")), md5_20);
    }

    // 2. Partial packet lengths: 0, 1, 3, 4, adaptation inside/boundary/payload, non-video PID, BadSync, TEI, reserved afc=0.
    let (vpid, _) = scan_ts_packets(&ts20);
    let make_partial = |name: &str, suffix: &[u8]| -> std::path::PathBuf {
        let p = temp.path().join(format!("partial_{name}.ts"));
        let mut buf = ts20.clone();
        buf.extend_from_slice(suffix);
        std::fs::write(&p, buf).unwrap();
        p
    };
    // 1B and 3B with 0x47 -> Clean (no drop)
    for (n, sfx) in [
        ("1b_sync", &[0x47u8][..]),
        ("3b_sync", &[0x47, 0x41, 0x00][..]),
    ] {
        let si = media::inspect_ts_salvage(&make_partial(n, sfx), 20)
            .await
            .unwrap();
        assert_eq!(si.source_frames, 20);
        assert!(!si.tail.is_dropped(), "{n}");
    }
    // 1B and 3B with BadSync -> Invalid
    for (n, sfx) in [
        ("1b_bad", &[0x00u8][..]),
        ("3b_bad", &[0x48, 0x41, 0x00][..]),
    ] {
        let err = media::inspect_ts_salvage(&make_partial(n, sfx), 20)
            .await
            .unwrap_err();
        assert_eq!(media::failure(&err).class, FailureClass::Invalid, "{n}");
    }
    // 4B video header (payload_start=4, partial=4 -> no payload bytes) -> Clean!
    let p_4b = make_partial(
        "4b_vid",
        &[0x47, 0x40 | ((vpid >> 8) as u8), (vpid & 0xff) as u8, 0x10],
    );
    let si = media::inspect_ts_salvage(&p_4b, 20).await.unwrap();
    assert_eq!(si.source_frames, 20);
    assert!(!si.tail.is_dropped());

    // Adaptation field: adapt_len=10 -> payload_start = 15.
    // partial=10 (inside adaptation) -> Clean; partial=15 (exact boundary) -> Clean; partial=16 (1B payload, PUSI=0) -> drops last PES!
    let mut adapt_pkt = vec![
        0x47,
        (vpid >> 8) as u8, // PUSI=0
        (vpid & 0xff) as u8,
        0x30, // afc = 3 (adaptation + payload)
        10,   // adapt_len = 10 -> payload starts at 15
    ];
    adapt_pkt.extend_from_slice(&[0u8; 20]);
    for (name, len, expect_frames, expect_drop) in [
        ("adapt_in", 10usize, 20usize, false),
        ("adapt_edge", 15, 20, false),
        ("adapt_pay", 16, 19, true),
    ] {
        let p = make_partial(name, &adapt_pkt[..len]);
        let si = media::inspect_ts_salvage(&p, 20).await.unwrap();
        assert_eq!(si.source_frames, expect_frames, "{name}");
        assert_eq!(si.tail.is_dropped(), expect_drop, "{name}");
    }

    // Non-video PID partial packet -> Clean!
    let mut non_vid = vec![0x47, 0x40, 0x99, 0x10];
    non_vid.extend_from_slice(&[0xaa; 30]);
    let si = media::inspect_ts_salvage(&make_partial("nonvid", &non_vid), 20)
        .await
        .unwrap();
    assert_eq!(si.source_frames, 20);
    assert!(!si.tail.is_dropped());

    // TEI set in partial packet -> Invalid!
    let tei_pkt = [
        0x47,
        0x80 | ((vpid >> 8) as u8),
        (vpid & 0xff) as u8,
        0x10,
        0x00,
    ];
    let err = media::inspect_ts_salvage(&make_partial("tei", &tei_pkt), 20)
        .await
        .unwrap_err();
    assert_eq!(media::failure(&err).class, FailureClass::Invalid);

    // Reserved afc == 0 -> Invalid!
    let afc0_pkt = [0x47, (vpid >> 8) as u8, (vpid & 0xff) as u8, 0x00, 0x00];
    let err = media::inspect_ts_salvage(&make_partial("afc0", &afc0_pkt), 20)
        .await
        .unwrap_err();
    assert_eq!(media::failure(&err).class, FailureClass::Invalid);

    // 3. Synthetic PES tests: mid-stream short/long, EOF short/long, reordering, CC error, two picture starts, suffix corruption!
    // Grab real H.264 IDR and P-frame NAL payloads from ts20 via a clean demux.
    let (vpid_orig, _) = scan_ts_packets(&ts20);
    let _ = vpid_orig;
    // Extract first 2 PES Annex B payloads using ffmpeg or direct ts parsing.
    let raw_h264 = temp.path().join("raw.h264");
    assert!(
        Command::new("ffmpeg")
            .args(["-v", "error", "-nostdin", "-y", "-i"])
            .arg(&ts20_path)
            .args(["-c:v", "copy", "-bsf:v", "h264_mp4toannexb", "-f", "h264"])
            .arg(&raw_h264)
            .status()
            .unwrap()
            .success()
    );
    let h264_bytes = std::fs::read(&raw_h264).unwrap();
    let h264_nals = split_annexb_with_offsets(&h264_bytes);
    // Build AU 0 (SPS+PPS+IDR) and AU 1 (first non-IDR slice).
    let mut au0 = Vec::new();
    let mut au1 = Vec::new();
    let mut seen_idr = false;
    for (s, e, body) in &h264_nals {
        let k = body[0] & 31;
        if !seen_idr {
            au0.extend_from_slice(&h264_bytes[*s..*e]);
            if k == 5 {
                seen_idr = true;
            }
        } else if k == 1 {
            au1.extend_from_slice(&h264_bytes[*s..*e]);
            break;
        }
    }
    assert!(!au0.is_empty() && !au1.is_empty());

    // 3a. EOF short PES -> salvaged!
    let eof_short = build_synthetic_ts(&[
        (90_000, None, None, au0.clone()),
        (94_500, None, None, au1.clone()),
        (
            99_000,
            None,
            Some((3 + 5 + au1.len() + 20) as u16),
            au1.clone(),
        ),
    ]);
    let p = temp.path().join("eof_short.ts");
    std::fs::write(&p, &eof_short).unwrap();
    let si = media::inspect_ts_salvage(&p, 3).await.unwrap();
    assert_eq!(si.source_frames, 2);
    assert_eq!(si.tail.reason, Some(TailReason::TruncatedPes));

    // 3b. EOF long PES (data > expected) -> REJECTED!
    let eof_long = build_synthetic_ts(&[
        (90_000, None, None, au0.clone()),
        (
            94_500,
            None,
            Some((3 + 5 + au1.len() - 5) as u16),
            au1.clone(),
        ),
    ]);
    let p = temp.path().join("eof_long.ts");
    std::fs::write(&p, &eof_long).unwrap();
    assert!(media::inspect_ts_salvage(&p, 2).await.is_err());

    // 3c. Mid-stream short PES -> REJECTED!
    let mid_short = build_synthetic_ts(&[
        (90_000, None, None, au0.clone()),
        (
            94_500,
            None,
            Some((3 + 5 + au1.len() + 20) as u16),
            au1.clone(),
        ),
        (99_000, None, None, au1.clone()),
    ]);
    let p = temp.path().join("mid_short.ts");
    std::fs::write(&p, &mid_short).unwrap();
    assert!(media::inspect_ts_salvage(&p, 3).await.is_err());

    // 3d. Reordering (pts != dts) mid-stream AND at EOF AND past M -> ALL Unsupported!
    for (name, frames, m) in [
        (
            "reorder_mid",
            vec![
                (90_000, None, None, au0.clone()),
                (99_000, Some(94_500), None, au1.clone()),
                (103_500, None, None, au1.clone()),
            ],
            3,
        ),
        (
            "reorder_eof",
            vec![
                (90_000, None, None, au0.clone()),
                (99_000, Some(94_500), None, au1.clone()),
            ],
            2,
        ),
        (
            "reorder_after_m",
            vec![
                (90_000, None, None, au0.clone()),
                (94_500, None, None, au1.clone()),
                (103_500, Some(99_000), None, au1.clone()),
            ],
            2,
        ),
    ] {
        let p = temp.path().join(format!("{name}.ts"));
        std::fs::write(&p, build_synthetic_ts(&frames)).unwrap();
        let err = media::inspect_ts_salvage(&p, m).await.unwrap_err();
        assert_eq!(
            media::failure(&err).class,
            FailureClass::Unsupported,
            "{name}"
        );
    }

    // 3e. Two picture starts in one PES (mid and EOF) -> Unsupported!
    let mut double_pic = au1.clone();
    double_pic.extend_from_slice(&au1);
    let p_dbl = temp.path().join("double_start_eof.ts");
    std::fs::write(
        &p_dbl,
        build_synthetic_ts(&[
            (90_000, None, None, au0.clone()),
            (94_500, None, None, double_pic),
        ]),
    )
    .unwrap();
    let err = media::inspect_ts_salvage(&p_dbl, 2).await.unwrap_err();
    assert_eq!(media::failure(&err).class, FailureClass::Unsupported);

    // 3f. BadSync and bad clock AFTER M (suffix frames 20..25) -> REJECTED!
    let mut bad_sync_suffix = ts25.clone();
    bad_sync_suffix[starts[22] * 188] = 0x00;
    let p = temp.path().join("bad_sync_suffix.ts");
    std::fs::write(&p, &bad_sync_suffix).unwrap();
    assert!(media::inspect_ts_salvage(&p, 20).await.is_err());

    let bad_clock_suffix = rewrite_ts_pts(&ts25, |i, pts| {
        if i == 22 {
            (pts - 9_000, None)
        } else {
            (pts, None)
        }
    });
    let p = temp.path().join("bad_clock_suffix.ts");
    std::fs::write(&p, &bad_clock_suffix).unwrap();
    assert!(media::inspect_ts_salvage(&p, 20).await.is_err());

    // 3g. CC error mid-stream and at EOF -> Invalid!
    let mut cc_err = ts20.clone();
    let last_vid_pkt = scan_ts_packets(&ts20).1.last().unwrap().0 * 188;
    cc_err[last_vid_pkt + 3] =
        (cc_err[last_vid_pkt + 3] & 0xf0) | ((cc_err[last_vid_pkt + 3] + 5) & 0x0f);
    let p = temp.path().join("cc_err.ts");
    std::fs::write(&p, &cc_err).unwrap();
    assert!(media::inspect_ts_salvage(&p, 20).await.is_err());

    // 4. 33-bit wrap, offset=0, constant shift (accepted), spread <5ms / ==5ms / >5ms, mid-stream 1-frame drop (rejected)!
    let wrap_base = (1u64 << 33) - 9_000;
    let wrapped_ts = build_synthetic_ts(&[
        (wrap_base, None, None, au0.clone()),
        (
            (wrap_base + 4_500) & ((1u64 << 33) - 1),
            None,
            None,
            au1.clone(),
        ),
        (
            (wrap_base + 9_000) & ((1u64 << 33) - 1),
            None,
            None,
            au1.clone(),
        ),
        (
            (wrap_base + 13_500) & ((1u64 << 33) - 1),
            None,
            None,
            au1.clone(),
        ),
    ]);
    let wrap_dir = temp.path().join("ts_wrap");
    std::fs::create_dir(&wrap_dir).unwrap();
    std::fs::write(wrap_dir.join("qcamera.ts"), &wrapped_ts).unwrap();
    std::fs::write(
        wrap_dir.join("rlog.zst"),
        build_rlog(&RlogSpec {
            stamps: &uniform_stamps(4),
            q_stamps: None,
            front_lens: None,
            wide_lens: None,
            next_eof: None,
            truncate_zstd: false,
        }),
    )
    .unwrap();
    let wrap_summary = convert::prepare(
        wrap_dir.join("rlog.zst"),
        wrap_dir.join("out"),
        "wrap".into(),
        |_, _| {},
    )
    .await
    .unwrap();
    assert_eq!(wrap_summary["videos"]["qcamera"]["frames"], 4);

    // Constant shift (10s) absorbed by sourcePts -> accepted; spread 4.9ms -> accepted; 5.0ms & 5.1ms & mid-drop -> rejected!
    for (name, q_stamps, expect_ok) in [
        (
            "const_shift",
            uniform_stamps(20)
                .into_iter()
                .map(|s| s + 10_000_000_000)
                .collect::<Vec<_>>(),
            true,
        ),
        (
            "spread_4_9ms",
            (0..20)
                .map(|i| BASE_NS + i as u64 * STEP_NS + if i >= 10 { 4_900_000 } else { 0 })
                .collect(),
            true,
        ),
        (
            "spread_5_0ms",
            (0..20)
                .map(|i| BASE_NS + i as u64 * STEP_NS + if i >= 10 { 5_000_000 } else { 0 })
                .collect(),
            false,
        ),
        (
            "mid_drop_1frame",
            (0..20)
                .map(|i| BASE_NS + (if i >= 10 { i + 1 } else { i }) as u64 * STEP_NS)
                .collect(),
            false,
        ),
    ] {
        let dir = temp.path().join(format!("ts_{name}"));
        std::fs::create_dir(&dir).unwrap();
        std::fs::write(dir.join("qcamera.ts"), &ts20).unwrap();
        std::fs::write(
            dir.join("rlog.zst"),
            build_rlog(&RlogSpec {
                stamps: &uniform_stamps(20),
                q_stamps: Some(&q_stamps),
                front_lens: None,
                wide_lens: None,
                next_eof: None,
                truncate_zstd: false,
            }),
        )
        .unwrap();
        let summary = convert::prepare(
            dir.join("rlog.zst"),
            dir.join("out"),
            name.into(),
            |_, _| {},
        )
        .await
        .unwrap();
        assert_eq!(
            summary["videos"].get("qcamera").is_some(),
            expect_ok,
            "{name}: summary={summary}"
        );
    }

    // 5. Count policy boundaries: diff=300/301, N=1 diff=5/6, N=0.
    assert_eq!(pure_remux::check_salvage_counts(320, 20).unwrap(), 20);
    assert!(pure_remux::check_salvage_counts(321, 20).is_err());
    assert_eq!(pure_remux::check_salvage_counts(20, 320).unwrap(), 20);
    assert!(pure_remux::check_salvage_counts(20, 321).is_err());
    assert_eq!(pure_remux::check_salvage_counts(1, 6).unwrap(), 1);
    assert!(pure_remux::check_salvage_counts(1, 7).is_err());
    assert_eq!(pure_remux::check_salvage_counts(6, 1).unwrap(), 1);
    assert!(pure_remux::check_salvage_counts(7, 1).is_err());
    assert!(pure_remux::check_salvage_counts(0, 20).is_err());
    assert!(pure_remux::check_salvage_counts(20, 0).is_err());

    // 6. Double-read mismatch: inspect sees 25 frames, then file changes to 24 frames before remux -> Verification failure!
    let mut_path = temp.path().join("changed_between_reads.ts");
    std::fs::write(&mut_path, &ts25).unwrap();
    let si = media::inspect_ts_salvage(&mut_path, 20).await.unwrap();
    assert_eq!(si.source_frames, 25);
    // Truncate suffix to 24 frames (prefix 0..20 is IDENTICAL, only suffix K changed 25 -> 24!).
    std::fs::write(&mut_path, &ts25[..starts[24] * 188]).unwrap();
    let policy = SalvagePolicy {
        log_frames: 20,
        gap_ns: Vec::new(),
        next_frame_ns: Some(NEXT_GAP_NS),
        log_lens: None,
        has_next_camera_frame: true,
        log_truncated: false,
    };
    let out_mismatch = temp.path().join("mismatch.mp4");
    let err = media::remux_salvage(
        &mut_path,
        "qcamera.ts",
        &out_mismatch,
        &times20,
        policy.clone(),
        Some(si),
    )
    .await
    .unwrap_err();
    let classified = pure_remux::Failure::classify(&err);
    assert_eq!(
        classified.class,
        FailureClass::Verification,
        "parent must reject inspect-vs-remux suffix count mismatch: {classified:?}"
    );
    assert_eq!(classified.code, "input_changed", "{classified:?}");
    assert!(
        !out_mismatch.exists(),
        "failed verification must not leave partial output file behind"
    );
}

// =========================================================================
// AC4: HEVC multi-slice AU transaction, tail rollback, PS rules & bounds
// =========================================================================

#[tokio::test]
async fn ac4_hevc_multislice_transaction_ps_and_bounds() {
    let temp = tempfile::tempdir().unwrap();
    let multi_path = temp.path().join("multi20.hevc");
    let multi = encode_hevc(20, 2, &multi_path);
    let aus = split_hevc_aus(&multi);
    assert_eq!(aus.len(), 20);
    let total_vcl: usize = aus.iter().map(|a| a.2).sum();
    assert!(
        total_vcl > 20,
        "multi-slice fixture must have VCL count ({total_vcl}) > frame count (20)"
    );

    // Clean 19-frame prefix baseline for framemd5 and signature verification.
    let prefix19 = multi[..aus[19].0].to_vec();
    let prefix19_path = temp.path().join("prefix19.hevc");
    std::fs::write(&prefix19_path, &prefix19).unwrap();
    let times19: Vec<f64> = (0..19).map(|i| i as f64 * 0.05).collect();
    let base19_mp4 = temp.path().join("base19.mp4");
    media::remux_using(
        &prefix19_path,
        "fcamera.hevc",
        &base19_mp4,
        &times19,
        Some(STEP_NS),
    )
    .await
    .unwrap();
    let md5_19 = framemd5(&base19_mp4);
    assert_eq!(md5_19.len(), 19);
    let sig19 = media::annex_b_signature(&prefix19, true).unwrap();

    // Normal full 20-frame path signature matches independent NalHasher.
    let times20: Vec<f64> = (0..20).map(|i| i as f64 * 0.05).collect();
    let policy20 = SalvagePolicy {
        log_frames: 20,
        gap_ns: vec![STEP_NS; 19],
        next_frame_ns: Some(NEXT_GAP_NS),
        log_lens: None,
        has_next_camera_frame: true,
        log_truncated: false,
    };
    let clean_out = temp.path().join("clean_multi20.mp4");
    let clean_res = pure_remux::remux_salvage(
        &multi_path,
        &clean_out,
        &Job {
            kind: "fcamera.hevc".into(),
            times: times20.clone(),
            terminal: 47_000,
            offset: 0,
        },
        &policy20,
    )
    .unwrap();
    assert!(!clean_res.trim.as_ref().unwrap().is_trimmed());
    assert_eq!(
        clean_res.outcome.input,
        media::annex_b_signature(&multi, true).unwrap()
    );

    // Find AU 19's second VCL NAL offset!
    let au19_bytes = &multi[aus[19].0..aus[19].1];
    let au19_nals = split_annexb_with_offsets(au19_bytes);
    let vcl_positions: Vec<usize> = au19_nals
        .iter()
        .enumerate()
        .filter_map(|(idx, (_, _, body))| (((body[0] >> 1) & 63) < 32).then_some(idx))
        .collect();
    assert!(vcl_positions.len() >= 2, "AU 19 must have >= 2 VCL slices");
    let second_vcl = &au19_nals[vcl_positions[1]];
    let second_vcl_sc_start = aus[19].0 + second_vcl.0;
    let sc_len = if multi[second_vcl_sc_start..second_vcl_sc_start + 4] == [0, 0, 0, 1] {
        4
    } else {
        3
    };

    let all_lens: Vec<u64> = aus.iter().map(|(s, e, _)| (e - s) as u64).collect();
    // Ensure last length is unique for prefix matching (if equal by chance, pad/pick unique AU; testsrc2 varies per frame).
    // Cut 2nd VCL of AU 19 to 0B, 1B, and 2B -> ENTIRE AU 19 (including its 1st VCL!) must roll back!
    for keep_bytes in [0usize, 1, 2] {
        let cut = multi[..second_vcl_sc_start + sc_len + keep_bytes].to_vec();
        let cut_path = temp.path().join(format!("cut_vcl2_{keep_bytes}b.hevc"));
        std::fs::write(&cut_path, &cut).unwrap();
        let out_mp4 = temp.path().join(format!("cut_vcl2_{keep_bytes}b.mp4"));
        let policy = SalvagePolicy {
            log_frames: 20,
            gap_ns: vec![STEP_NS; 19],
            next_frame_ns: None,
            log_lens: Some(all_lens.clone()),
            has_next_camera_frame: false,
            log_truncated: false,
        };
        let res = pure_remux::remux_salvage(
            &cut_path,
            &out_mp4,
            &Job {
                kind: "fcamera.hevc".into(),
                times: times20.clone(),
                terminal: 50_000,
                offset: 0,
            },
            &policy,
        )
        .unwrap();
        let trim = res.trim.unwrap();
        assert_eq!(trim.source_frames, 19, "keep_bytes={keep_bytes}");
        assert_eq!(trim.kept_frames, 19, "keep_bytes={keep_bytes}");
        assert!(trim.dropped_incomplete_tail);
        assert_eq!(res.tail.unwrap().reason, Some(TailReason::TruncatedNal));
        assert_eq!(
            res.outcome.input, sig19,
            "no trace of AU 19 slice 1 may remain"
        );
        assert_eq!(
            framemd5(&out_mp4),
            md5_19,
            "decoded frames must match clean 19-frame prefix"
        );
    }

    // Cut right after AUD (clear AU boundary after AU 18): AU 18 preserved, AUD tail dropped!
    let mut with_aud_tail = prefix19.clone();
    with_aud_tail.extend_from_slice(&[0, 0, 0, 1, 0x46, 0x01, 0x50]); // AUD (kind 35)
    let aud_path = temp.path().join("aud_tail.hevc");
    std::fs::write(&aud_path, &with_aud_tail).unwrap();
    let aud_out = temp.path().join("aud_tail.mp4");
    let res = pure_remux::remux_salvage(
        &aud_path,
        &aud_out,
        &Job {
            kind: "fcamera.hevc".into(),
            times: times19.clone(),
            terminal: 50_000,
            offset: 0,
        },
        &SalvagePolicy {
            log_frames: 19,
            gap_ns: vec![STEP_NS; 18],
            next_frame_ns: Some(STEP_NS),
            log_lens: None,
            has_next_camera_frame: false,
            log_truncated: false,
        },
    )
    .unwrap();
    assert_eq!(res.trim.as_ref().unwrap().source_frames, 19);
    assert_eq!(res.tail.unwrap().reason, Some(TailReason::TrailingNonVcl));
    assert_eq!(res.outcome.input, sig19);

    // AUD + 2B truncated VCL after AU 18: AU 18 is STILL preserved (clear AUD boundary already committed AU 18)!
    let mut aud_plus_2b = with_aud_tail.clone();
    aud_plus_2b.extend_from_slice(&[0, 0, 0, 1, 0x02, 0x01]); // 2B TRAIL_R VCL
    let p_aud2 = temp.path().join("aud_2b_vcl.hevc");
    std::fs::write(&p_aud2, &aud_plus_2b).unwrap();
    let out_aud2 = temp.path().join("aud_2b_vcl.mp4");
    let res = pure_remux::remux_salvage(
        &p_aud2,
        &out_aud2,
        &Job {
            kind: "fcamera.hevc".into(),
            times: times19.clone(),
            terminal: 50_000,
            offset: 0,
        },
        &SalvagePolicy {
            log_frames: 19,
            gap_ns: vec![STEP_NS; 18],
            next_frame_ns: Some(STEP_NS),
            log_lens: None,
            has_next_camera_frame: false,
            log_truncated: false,
        },
    )
    .unwrap();
    assert_eq!(res.trim.as_ref().unwrap().source_frames, 19);
    assert_eq!(res.outcome.input, sig19);

    // Repeated identical PS at EOF -> clean (NOT trimmed, preserves existing walk open=false semantics)!
    let first_nals = split_annexb_with_offsets(&multi[..aus[1].0]);
    let sps_nal = first_nals
        .iter()
        .find(|(_, _, b)| ((b[0] >> 1) & 63) == 33)
        .unwrap();
    let mut repeated_ps = multi.clone();
    repeated_ps.extend_from_slice(&[0, 0, 0, 1]);
    repeated_ps.extend_from_slice(&sps_nal.2);
    let p_rep = temp.path().join("repeated_ps_eof.hevc");
    std::fs::write(&p_rep, &repeated_ps).unwrap();
    let out_rep = temp.path().join("repeated_ps_eof.mp4");
    let res_rep = pure_remux::remux_salvage(
        &p_rep,
        &out_rep,
        &Job {
            kind: "fcamera.hevc".into(),
            times: times20.clone(),
            terminal: 47_000,
            offset: 0,
        },
        &policy20,
    )
    .unwrap();
    assert!(!res_rep.trim.as_ref().unwrap().is_trimmed());

    // Changed PS at EOF -> Unsupported!
    let mut changed_ps = multi.clone();
    changed_ps.extend_from_slice(&[0, 0, 0, 1]);
    let mut bad_sps = sps_nal.2.clone();
    *bad_sps.last_mut().unwrap() ^= 0x01;
    changed_ps.extend_from_slice(&bad_sps);
    let p_chg = temp.path().join("changed_ps_eof.hevc");
    std::fs::write(&p_chg, &changed_ps).unwrap();
    let err = pure_remux::remux_salvage(
        &p_chg,
        &temp.path().join("changed_ps.mp4"),
        &Job {
            kind: "fcamera.hevc".into(),
            times: times20.clone(),
            terminal: 47_000,
            offset: 0,
        },
        &policy20,
    )
    .unwrap_err();
    assert_eq!(
        pure_remux::Failure::classify(&err).class,
        FailureClass::Unsupported
    );

    // Forbidden PS at EOF -> Invalid!
    let mut forb_ps = multi.clone();
    forb_ps.extend_from_slice(&[0, 0, 0, 1]);
    let mut f_sps = sps_nal.2.clone();
    f_sps[0] |= 0x80;
    forb_ps.extend_from_slice(&f_sps);
    let p_forb = temp.path().join("forbidden_ps_eof.hevc");
    std::fs::write(&p_forb, &forb_ps).unwrap();
    let err = pure_remux::remux_salvage(
        &p_forb,
        &temp.path().join("forbidden_ps.mp4"),
        &Job {
            kind: "fcamera.hevc".into(),
            times: times20.clone(),
            terminal: 47_000,
            offset: 0,
        },
        &policy20,
    )
    .unwrap_err();
    assert_eq!(
        pure_remux::Failure::classify(&err).class,
        FailureClass::Invalid
    );

    // Missing first slice (AUD + continuation slice with first_slice_segment_in_pic_flag=0) -> Invalid!
    let mut no_first_slice = prefix19.clone();
    no_first_slice.extend_from_slice(&[0, 0, 0, 1, 0x46, 0x01, 0x50]); // AUD
    no_first_slice.extend_from_slice(&[0, 0, 0, 1, 0x02, 0x01, 0x00, 0xaa]); // continuation slice (byte 2 bit 7 == 0)
    let p_nfs = temp.path().join("no_first_slice.hevc");
    std::fs::write(&p_nfs, &no_first_slice).unwrap();
    let err = pure_remux::remux_salvage(
        &p_nfs,
        &temp.path().join("no_first_slice.mp4"),
        &Job {
            kind: "fcamera.hevc".into(),
            times: times20.clone(),
            terminal: 50_000,
            offset: 0,
        },
        &policy20,
    )
    .unwrap_err();
    assert_eq!(
        pure_remux::Failure::classify(&err).class,
        FailureClass::Invalid
    );

    // Many tiny NALs exceeding AU NAL count limit (>4096) -> Invalid!
    let mut many_nals = prefix19.clone();
    many_nals.extend_from_slice(&[0, 0, 0, 1, 0x46, 0x01, 0x50]); // AUD
    for _ in 0..4200 {
        many_nals.extend_from_slice(&[0, 0, 1, 0x50, 0x01, 0x80]); // suffix SEI (kind 40)
    }
    let p_many = temp.path().join("many_nals.hevc");
    std::fs::write(&p_many, &many_nals).unwrap();
    let err = pure_remux::remux_salvage(
        &p_many,
        &temp.path().join("many_nals.mp4"),
        &Job {
            kind: "fcamera.hevc".into(),
            times: times19.clone(),
            terminal: 50_000,
            offset: 0,
        },
        &SalvagePolicy {
            log_frames: 19,
            gap_ns: vec![STEP_NS; 18],
            next_frame_ns: Some(STEP_NS),
            log_lens: None,
            has_next_camera_frame: false,
            log_truncated: false,
        },
    )
    .unwrap_err();
    assert_eq!(
        pure_remux::Failure::classify(&err).class,
        FailureClass::Invalid
    );
}

// =========================================================================
// AC5: HEVC EncodeIdx.len matching & mid-stream drop negative controls
// =========================================================================

#[tokio::test]
async fn ac5_hevc_length_matching_and_midstream_drop_controls() {
    let temp = tempfile::tempdir().unwrap();
    let hevc25_path = temp.path().join("src25.hevc");
    let hevc25 = encode_hevc(25, 1, &hevc25_path);
    let aus25 = split_hevc_aus(&hevc25);
    assert_eq!(aus25.len(), 25);
    let lens25: Vec<u64> = aus25.iter().map(|(s, e, _)| (e - s) as u64).collect();
    let hevc18 = hevc25[..aus25[18].0].to_vec();
    let hevc18_path = temp.path().join("src18.hevc");
    std::fs::write(&hevc18_path, &hevc18).unwrap();
    let times20: Vec<f64> = (0..20).map(|i| i as f64 * 0.05).collect();

    // 1. K/M = 18/20 with valid unique lens -> SUCCEEDS!
    let mut unique_lens20 = lens25[..20].to_vec();
    // Ensure lens[18..20] don't accidentally equal lens[17] (if so, adjust test length by 1 in synthetic log check).
    if unique_lens20[18] == unique_lens20[17] {
        unique_lens20[18] += 1;
    }
    if unique_lens20[19] == unique_lens20[17] {
        unique_lens20[19] += 2;
    }
    let out18 = temp.path().join("k18_m20.mp4");
    let res18 = pure_remux::remux_salvage(
        &hevc18_path,
        &out18,
        &Job {
            kind: "fcamera.hevc".into(),
            times: times20.clone(),
            terminal: 50_000,
            offset: 0,
        },
        &SalvagePolicy {
            log_frames: 20,
            gap_ns: vec![STEP_NS; 19],
            next_frame_ns: None,
            log_lens: Some(unique_lens20.clone()),
            has_next_camera_frame: false,
            log_truncated: false,
        },
    )
    .unwrap();
    assert_eq!(res18.trim.as_ref().unwrap().kept_frames, 18);
    assert_eq!(ffprobe_frames(&out18), 18);

    // 2. K/M = 25/20 with valid unique lens -> ALWAYS runs and SUCCEEDS!
    let mut hevc25_unique = Vec::new();
    let mut lens25_unique = Vec::with_capacity(25);
    for (idx, &(s, e, _)) in aus25.iter().enumerate() {
        let start = hevc25_unique.len();
        hevc25_unique.extend_from_slice(&hevc25[s..e]);
        // Append distinct-length suffix SEI NAL (kind 40) to each AU so all 25 AU lengths are strictly unique.
        hevc25_unique.extend_from_slice(&[0, 0, 0, 1, 0x50, 0x01]);
        hevc25_unique.resize(hevc25_unique.len() + (idx + 1) * 3, 0xaa);
        hevc25_unique.push(0x80);
        lens25_unique.push((hevc25_unique.len() - start) as u64);
    }
    let hevc25_unique_path = temp.path().join("src25_unique.hevc");
    std::fs::write(&hevc25_unique_path, &hevc25_unique).unwrap();
    assert!(
        !lens25_unique[20..].contains(&lens25_unique[19]),
        "unique suffix lengths must not collide with frame 19"
    );
    let out25 = temp.path().join("k25_m20.mp4");
    let res25 = pure_remux::remux_salvage(
        &hevc25_unique_path,
        &out25,
        &Job {
            kind: "fcamera.hevc".into(),
            times: times20.clone(),
            terminal: 50_000,
            offset: 0,
        },
        &SalvagePolicy {
            log_frames: 20,
            gap_ns: vec![STEP_NS; 19],
            next_frame_ns: Some(NEXT_GAP_NS),
            log_lens: Some(lens25_unique[..20].to_vec()),
            has_next_camera_frame: true,
            log_truncated: false,
        },
    )
    .unwrap();
    assert_eq!(res25.trim.as_ref().unwrap().source_frames, 25);
    assert_eq!(res25.trim.as_ref().unwrap().kept_frames, 20);
    assert_eq!(ffprobe_frames(&out25), 20);

    // 3. Missing / zero len -> REJECTED!
    for bad_lens in [None, Some(vec![0u64; 20])] {
        assert!(
            pure_remux::remux_salvage(
                &hevc18_path,
                &temp.path().join("bad_lens.mp4"),
                &Job {
                    kind: "fcamera.hevc".into(),
                    times: times20.clone(),
                    terminal: 50_000,
                    offset: 0,
                },
                &SalvagePolicy {
                    log_frames: 20,
                    gap_ns: vec![STEP_NS; 19],
                    next_frame_ns: None,
                    log_lens: bad_lens,
                    has_next_camera_frame: false,
                    log_truncated: false,
                },
            )
            .is_err()
        );
    }

    // 4. Ambiguous equal lengths (lens[18] == lens[17]) -> REJECTED!
    let mut ambig_lens = lens25[..20].to_vec();
    ambig_lens[18] = ambig_lens[17];
    assert!(
        pure_remux::remux_salvage(
            &hevc18_path,
            &temp.path().join("ambig.mp4"),
            &Job {
                kind: "fcamera.hevc".into(),
                times: times20.clone(),
                terminal: 50_000,
                offset: 0,
            },
            &SalvagePolicy {
                log_frames: 20,
                gap_ns: vec![STEP_NS; 19],
                next_frame_ns: None,
                log_lens: Some(ambig_lens),
                has_next_camera_frame: false,
                log_truncated: false,
            },
        )
        .is_err()
    );

    // 5. Build a synthetic 1200-frame HEVC bitstream by repeating distinct-length P-frame AUs from hevc25.
    // AU 0 (IDR+PS) + 1199 P-frames with unique lengths (by appending suffix SEI padding of length i%1199)!
    let au0 = hevc25[aus25[0].0..aus25[0].1].to_vec();
    let au1 = hevc25[aus25[1].0..aus25[1].1].to_vec();
    let mut full1200 = Vec::new();
    let mut lens1200: Vec<u64> = Vec::with_capacity(1200);
    let mut au_ranges: Vec<(usize, usize)> = Vec::with_capacity(1200);
    let start0 = full1200.len();
    full1200.extend_from_slice(&au0);
    au_ranges.push((start0, full1200.len()));
    lens1200.push((full1200.len() - start0) as u64);
    for i in 1..1200usize {
        let s = full1200.len();
        full1200.extend_from_slice(&au1);
        // Append a valid suffix SEI NAL (kind 40: 0x50 0x01) of unique length (i + 3 bytes)
        full1200.extend_from_slice(&[0, 0, 0, 1, 0x50, 0x01]);
        full1200.resize(full1200.len() + i, 0xaa);
        full1200.push(0x80); // non-zero trailing byte so trim doesn't touch it
        au_ranges.push((s, full1200.len()));
        lens1200.push((full1200.len() - s) as u64);
    }

    // 5a. M=1200, K=1199 with MID-STREAM AU 600 removed (normal timestamps/segmentId) -> MUST FAIL
    // under all combinations: with/without next_eof, with/without log_truncated & video tail!
    let mut mid_drop = Vec::new();
    mid_drop.extend_from_slice(&full1200[..au_ranges[600].0]);
    mid_drop.extend_from_slice(&full1200[au_ranges[601].0..]);
    let mid_drop_path = temp.path().join("m1200_k1199_mid.hevc");
    std::fs::write(&mid_drop_path, &mid_drop).unwrap();
    let mut mid_drop_tail = mid_drop.clone();
    mid_drop_tail.extend_from_slice(&[0, 0, 0, 1, 0x46, 0x01, 0x50]); // AUD tail
    let mid_drop_tail_path = temp.path().join("m1200_k1199_mid_tail.hevc");
    std::fs::write(&mid_drop_tail_path, &mid_drop_tail).unwrap();

    let times1200: Vec<f64> = (0..1200).map(|i| i as f64 * 0.05).collect();
    for (p, has_next, log_trunc) in [
        (&mid_drop_path, true, false),
        (&mid_drop_path, false, false),
        (&mid_drop_tail_path, false, true),
    ] {
        assert!(
            pure_remux::remux_salvage(
                p,
                &temp.path().join("mid_drop_out.mp4"),
                &Job {
                    kind: "fcamera.hevc".into(),
                    times: times1200.clone(),
                    terminal: 50_000,
                    offset: 0,
                },
                &SalvagePolicy {
                    log_frames: 1200,
                    gap_ns: vec![STEP_NS; 1199],
                    next_frame_ns: has_next.then_some(NEXT_GAP_NS),
                    log_lens: Some(lens1200.clone()),
                    has_next_camera_frame: has_next,
                    log_truncated: log_trunc,
                },
            )
            .is_err(),
            "mid-stream drop must ALWAYS fail (has_next={has_next}, log_trunc={log_trunc})"
        );
    }

    // 5b. M=1190 tail-only (K=1188) with unique lengths and no next_eof -> SUCCEEDS!
    let tail1188_path = temp.path().join("k1188.hevc");
    std::fs::write(&tail1188_path, &full1200[..au_ranges[1188].0]).unwrap();
    let out1188 = temp.path().join("k1188_m1190.mp4");
    let res1190 = pure_remux::remux_salvage(
        &tail1188_path,
        &out1188,
        &Job {
            kind: "fcamera.hevc".into(),
            times: times1200[..1190].to_vec(),
            terminal: 50_000,
            offset: 0,
        },
        &SalvagePolicy {
            log_frames: 1190,
            gap_ns: vec![STEP_NS; 1189],
            next_frame_ns: None,
            log_lens: Some(lens1200[..1190].to_vec()),
            has_next_camera_frame: false,
            log_truncated: false,
        },
    )
    .unwrap();
    assert_eq!(res1190.trim.as_ref().unwrap().kept_frames, 1188);

    // 5c. M=1179 vs M=1180 boundary with normal rotation evidence (has_next=true, clean log, clean video):
    // M=1180 (K=1178) REJECTED; M=1179 (K=1178) SUCCEEDS!
    let k1178_path = temp.path().join("k1178.hevc");
    std::fs::write(&k1178_path, &full1200[..au_ranges[1178].0]).unwrap();
    assert!(
        pure_remux::remux_salvage(
            &k1178_path,
            &temp.path().join("m1180_fail.mp4"),
            &Job {
                kind: "fcamera.hevc".into(),
                times: times1200[..1180].to_vec(),
                terminal: 47_000,
                offset: 0,
            },
            &SalvagePolicy {
                log_frames: 1180,
                gap_ns: vec![STEP_NS; 1179],
                next_frame_ns: Some(NEXT_GAP_NS),
                log_lens: Some(lens1200[..1180].to_vec()),
                has_next_camera_frame: true,
                log_truncated: false,
            },
        )
        .is_err(),
        "M=1180 with normal rotation evidence must be refused"
    );
    let out1179 = temp.path().join("m1179_ok.mp4");
    let res1179 = pure_remux::remux_salvage(
        &k1178_path,
        &out1179,
        &Job {
            kind: "fcamera.hevc".into(),
            times: times1200[..1179].to_vec(),
            terminal: 47_000,
            offset: 0,
        },
        &SalvagePolicy {
            log_frames: 1179,
            gap_ns: vec![STEP_NS; 1178],
            next_frame_ns: Some(NEXT_GAP_NS),
            log_lens: Some(lens1200[..1179].to_vec()),
            has_next_camera_frame: true,
            log_truncated: false,
        },
    )
    .unwrap();
    assert_eq!(res1179.trim.as_ref().unwrap().kept_frames, 1178);
}

// =========================================================================
// AC6: Worker process, terminal duration (half-tick, 2x median, single-frame),
//      convert-log CLI vs library, inspect-log/analyze-log diagnostics
// =========================================================================

#[tokio::test]
async fn ac6_worker_process_terminal_duration_and_cli_diagnostics() {
    let temp = tempfile::tempdir().unwrap();
    let hevc6_path = temp.path().join("src6.hevc");
    let hevc6 = encode_hevc(6, 1, &hevc6_path);
    let aus6 = split_hevc_aus(&hevc6);
    assert_eq!(aus6.len(), 6);
    let lens6: Vec<u32> = aus6.iter().map(|(s, e, _)| (e - s) as u32).collect();

    // Test 1: Non-uniform intervals with half-tick ns (500ns) & 2*median boundary vs > 2*median fallback.
    // Prefix of 4 frames (K=4, M=6):
    // stamps: 0, +40_000_500ns, +90_000_500ns, +140_000_500ns, +240_000_500ns (gap[3] = 100_000_000 = 2*50ms -> exact 2x median!)
    // vs gap[3] = 100_001_000ns (> 2*50ms -> falls back to lower median = 50_000 us)!
    let hevc4 = hevc6[..aus6[4].0].to_vec();
    let hevc4_path = temp.path().join("k4.hevc");
    std::fs::write(&hevc4_path, &hevc4).unwrap();

    for (name, gap3_ns, expected_ticks, expected_basis) in [
        (
            "exact_2x_median",
            100_000_000u64,
            100_000u64,
            Basis::NextFrame,
        ),
        (
            "over_2x_median",
            100_001_000u64,
            50_000u64,
            Basis::MedianInterval,
        ),
        ("half_tick_gap", 49_999_500u64, 50_000u64, Basis::NextFrame),
    ] {
        let stamps = [
            BASE_NS,
            BASE_NS + 40_000_500,
            BASE_NS + 90_000_500,
            BASE_NS + 140_000_500,
            BASE_NS + 140_000_500 + gap3_ns,
            BASE_NS + 140_000_500 + gap3_ns + 50_000_000,
        ];
        let times: Vec<f64> = stamps
            .iter()
            .map(|s| (s - stamps[0]) as f64 / 1e9)
            .collect();
        let gap_ns: Vec<u64> = stamps.windows(2).map(|w| w[1] - w[0]).collect();
        let mut lens_u64: Vec<u64> = lens6.iter().map(|&v| u64::from(v)).collect();
        if lens_u64[4] == lens_u64[3] {
            lens_u64[4] += 1;
        }
        if lens_u64[5] == lens_u64[3] {
            lens_u64[5] += 2;
        }
        let out = temp.path().join(format!("term_{name}.mp4"));
        let res = pure_remux::remux_salvage(
            &hevc4_path,
            &out,
            &Job {
                kind: "fcamera.hevc".into(),
                times,
                terminal: 50_000,
                offset: 0,
            },
            &SalvagePolicy {
                log_frames: 6,
                gap_ns,
                next_frame_ns: None,
                log_lens: Some(lens_u64),
                has_next_camera_frame: false,
                log_truncated: false,
            },
        )
        .unwrap();
        let term = res.terminal.unwrap();
        assert_eq!(term.ticks, expected_ticks, "{name}");
        assert_eq!(term.basis, expected_basis, "{name}");
        assert_eq!(
            res.outcome.layout.durations.last(),
            Some(&expected_ticks),
            "{name}"
        );
    }

    // Test 2: Single-frame clip without next frame -> Nominal (50_000 us).
    let hevc1_path = temp.path().join("k1.hevc");
    std::fs::write(&hevc1_path, &hevc6[..aus6[1].0]).unwrap();
    let res1 = pure_remux::remux_salvage(
        &hevc1_path,
        &temp.path().join("single1.mp4"),
        &Job {
            kind: "fcamera.hevc".into(),
            times: vec![0.0],
            terminal: 50_000,
            offset: 0,
        },
        &SalvagePolicy {
            log_frames: 1,
            gap_ns: Vec::new(),
            next_frame_ns: None,
            log_lens: None,
            has_next_camera_frame: false,
            log_truncated: false,
        },
    )
    .unwrap();
    assert_eq!(
        res1.terminal.unwrap(),
        terminal_duration::Terminal {
            ticks: 50_000,
            basis: Basis::Nominal
        }
    );

    // Test 3: Real `convert-log` binary with truncated rlog + trimmed fcamera + clean qcamera + logEnd > video end.
    let seg_dir = temp.path().join("cli_seg");
    std::fs::create_dir(&seg_dir).unwrap();
    let ts6_path = seg_dir.join("qcamera.ts");
    encode_ts(6, &ts6_path);
    std::fs::write(seg_dir.join("fcamera.hevc"), &hevc4).unwrap();
    let stamps6 = uniform_stamps(6);
    let mut front_lens6 = lens6.clone();
    if front_lens6[4] == front_lens6[3] {
        front_lens6[4] += 1;
    }
    if front_lens6[5] == front_lens6[3] {
        front_lens6[5] += 2;
    }
    let rlog_path = seg_dir.join("rlog.zst");
    std::fs::write(
        &rlog_path,
        build_rlog(&RlogSpec {
            stamps: &stamps6,
            q_stamps: None,
            front_lens: Some(&front_lens6),
            wide_lens: None,
            next_eof: None,
            truncate_zstd: true,
        }),
    )
    .unwrap();

    // Verify `inspect-log` and `analyze-log` report `truncated` without sensitive fields.
    let insp_out = Command::new(BIN)
        .args(["inspect-log"])
        .arg(&rlog_path)
        .output()
        .unwrap();
    assert!(insp_out.status.success());
    let insp_json: Value = serde_json::from_slice(&insp_out.stdout).unwrap();
    assert_eq!(insp_json["truncated"]["kind"], "zstd_incomplete_frame");
    assert!(insp_json["truncated"]["messages"].as_u64().unwrap() > 0);
    assert!(insp_json.get("streams").is_none());

    let an_gz = temp.path().join("analyzed.json.gz");
    let an_out = Command::new(BIN)
        .args(["analyze-log"])
        .arg(&rlog_path)
        .arg(&an_gz)
        .output()
        .unwrap();
    assert!(an_out.status.success());
    let an_json: Value = serde_json::from_slice(&an_out.stdout).unwrap();
    assert_eq!(an_json["truncated"]["kind"], "zstd_incomplete_frame");

    // Run `convert-log` binary
    let cli_out = seg_dir.join("cli_out");
    let status = Command::new(BIN)
        .args(["convert-log"])
        .arg(&rlog_path)
        .arg(&cli_out)
        .arg("cli-test")
        .status()
        .unwrap();
    assert!(status.success());
    let summary: Value =
        serde_json::from_slice(&std::fs::read(cli_out.join("summary.json")).unwrap()).unwrap();
    let data = logs::read_gzip(&cli_out.join("data.json.gz")).unwrap();
    assert_eq!(summary["videos"]["qcamera"]["frames"], 6);
    assert!(summary["videos"]["qcamera"].get("trimmed").is_none());
    assert_eq!(summary["videos"]["front"]["frames"], 4);
    assert_eq!(summary["videos"]["front"]["trimmed"], true);
    assert_eq!(summary["videos"]["front"]["reversible"], false);
    assert_eq!(summary["duration"], data["duration"]);

    // Test 4: Forced readback corruption (`HARS_FAULT=pure_remux_corrupt`) via `convert-log` leaves ZERO scratch/MP4 and omits failed camera with warning!
    let bad_out = seg_dir.join("corrupt_out");
    let status = Command::new(BIN)
        .env("HARS_FAULT", "pure_remux_corrupt")
        .args(["convert-log"])
        .arg(&rlog_path)
        .arg(&bad_out)
        .arg("corrupt-test")
        .status()
        .unwrap();
    assert!(status.success(), "camera-only failure exits 0 with warning");
    let bad_summary: Value =
        serde_json::from_slice(&std::fs::read(bad_out.join("summary.json")).unwrap()).unwrap();
    assert!(bad_summary["videos"].as_object().unwrap().is_empty());
    assert!(!bad_summary["warnings"].as_array().unwrap().is_empty());
    for entry in std::fs::read_dir(&bad_out).unwrap() {
        let name = entry.unwrap().file_name().into_string().unwrap();
        assert!(
            !name.ends_with(".mp4") && !name.contains(".tmp"),
            "leftover {name}"
        );
    }
}

// =========================================================================
// AC7: Original preservation, crash recovery (4 fault points), R01 guard,
//      shadowing abort, local & fake NAS prepared, single/ZIP/listing 409
// =========================================================================

#[tokio::test(flavor = "multi_thread")]
async fn ac7_mixed_publication_crash_recovery_shadowing_and_downloads() {
    let temp = tempfile::tempdir().unwrap();
    let hevc20_path = temp.path().join("src20.hevc");
    let hevc20 = encode_hevc(20, 1, &hevc20_path);
    let aus20 = split_hevc_aus(&hevc20);
    let lens20: Vec<u32> = aus20.iter().map(|(s, e, _)| (e - s) as u32).collect();
    let hevc18 = hevc20[..aus20[18].0].to_vec();
    let ts20_path = temp.path().join("src20.ts");
    let ts20 = encode_ts(20, &ts20_path);
    let stamps20 = uniform_stamps(20);
    let mut front_lens = lens20.clone();
    if front_lens[18] == front_lens[17] {
        front_lens[18] += 1;
    }
    if front_lens[19] == front_lens[17] {
        front_lens[19] += 2;
    }
    let rlog = build_rlog(&RlogSpec {
        stamps: &stamps20,
        q_stamps: None,
        front_lens: Some(&front_lens),
        wide_lens: None,
        next_eof: None,
        truncate_zstd: false,
    });
    let hevc18_sha = sha(&hevc18);
    let ts20_sig = media::inspect(&ts20_path, "qcamera.ts")
        .await
        .unwrap()
        .signature;

    // 1. Mixed recording (normal qcamera.ts + trimmed fcamera.hevc) with keep_original_video=false!
    // Spawn the real `roadviewer-hars` binary so `jobs` executes real `convert-log` & media workers.
    let root = temp.path().join("srv_mixed");
    std::fs::create_dir(&root).unwrap();
    let ui_addr: std::net::SocketAddr = format!("127.0.0.1:{}", free_port()).parse().unwrap();
    let dev_addr: std::net::SocketAddr = format!("127.0.0.1:{}", free_port()).parse().unwrap();
    let mut server_proc = Command::new(BIN)
        .env("HARS_DATA", &root)
        .env("HARS_WEB", common::web())
        .env("HARS_INGRESS_ONLY", "0")
        .env("HARS_BIND", ui_addr.to_string())
        .env("HARS_DEVICE_BIND", dev_addr.to_string())
        .env("RUST_LOG", "off")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    wait_health(ui_addr).await;

    let (code, _) = http(
        ui_addr,
        "POST",
        "/api/settings/processing",
        &[
            ("Content-Type", "application/json".into()),
            ("X-Roadviewer-Request", "1".into()),
        ],
        &serde_json::to_vec(&json!({"keep_original_video": false, "auto_convert": false})).unwrap(),
    )
    .await;
    assert_eq!(code, 200);

    let creds = pair(ui_addr, dev_addr).await;
    let manifest = common::batch(
        "mixed_trim_000001",
        1,
        &[
            ("rlog.zst", &rlog),
            ("qcamera.ts", &ts20),
            ("fcamera.hevc", &hevc18),
        ],
    );
    let session = begin(dev_addr, &creds, &manifest).await;
    upload_all(dev_addr, &session, &[&rlog, &ts20, &hevc18], 256 * 1024).await;
    let (code, reg) = finish(dev_addr, &session, &[&rlog, &ts20, &hevc18]).await;
    assert_eq!(code, 201, "{reg}");
    let rec_id = reg["logs"][0]["id"].as_str().unwrap().to_owned();
    let rec_dir = root.join(&rec_id);

    // Run conversion via real server binary!
    let (code, _) = http(
        ui_addr,
        "POST",
        &format!("/api/logs/{rec_id}/convert"),
        &[("X-Roadviewer-Request", "1".into())],
        b"",
    )
    .await;
    assert_eq!(code, 200);
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(30);
    loop {
        let (_, meta) = http(ui_addr, "GET", &format!("/api/logs/{rec_id}"), &[], b"").await;
        if meta["status"] == "ready" {
            break;
        }
        assert!(meta["status"] != "error", "conversion failed: {meta}");
        assert!(
            tokio::time::Instant::now() < deadline,
            "timeout waiting for conversion: {meta}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }

    // Verify mixed publication invariants:
    // - Normal qcamera.ts was DELETED and camera.mp4 was MOVED next to recording!
    assert!(
        !rec_dir.join("qcamera.ts").exists(),
        "normal qcamera.ts should be deleted"
    );
    assert!(
        rec_dir.join("camera.mp4").is_file(),
        "normal camera.mp4 should be moved"
    );
    // - Trimmed fcamera.hevc was PRESERVED with exact SHA-256 and fcamera.mp4 stayed in prepared/!
    assert!(
        rec_dir.join("fcamera.hevc").is_file(),
        "trimmed fcamera.hevc MUST be preserved"
    );
    assert_eq!(
        sha(std::fs::read(rec_dir.join("fcamera.hevc")).unwrap()),
        hevc18_sha
    );
    assert!(
        !rec_dir.join("fcamera.mp4").exists(),
        "trimmed fcamera.mp4 must stay in prepared/"
    );
    assert!(rec_dir.join("prepared/fcamera.mp4").is_file());

    // Normal sibling qcamera.ts still reverses cleanly!
    let rev_ts = temp.path().join("reversed_qcam.ts");
    let disk_meta: Value =
        serde_json::from_slice(&std::fs::read(rec_dir.join("meta.json")).unwrap()).unwrap();
    let pts0 = disk_meta["video_origins"]["qcamera"]
        .as_f64()
        .unwrap_or(0.0);
    media::reverse(&rec_dir.join("camera.mp4"), "qcamera.ts", &rev_ts, pts0)
        .await
        .unwrap();
    assert_eq!(
        media::inspect(&rev_ts, "qcamera.ts")
            .await
            .unwrap()
            .signature,
        ts20_sig
    );
    let _ = pure_reverse::Job {
        kind: "qcamera.ts".into(),
        offset: 0,
    };

    // Listing download_options: both qcamera (reversible) and front (raw present) have original: true!
    let (code, detail) = http(ui_addr, "GET", &format!("/api/logs/{rec_id}"), &[], b"").await;
    assert_eq!(code, 200);
    let opts = detail["download_options"].as_array().unwrap();
    let front_opt = opts.iter().find(|o| o["source"] == "front").unwrap();
    assert_eq!(front_opt["mp4"], true);
    assert_eq!(front_opt["original"], true);

    // Single-file download of trimmed front raw returns byte-identical SHA-256!
    let raw_resp = {
        let mut s = tokio::net::TcpStream::connect(ui_addr).await.unwrap();
        let req = common::request_bytes(
            "GET",
            &format!("/api/logs/{rec_id}/original/fcamera.hevc"),
            &[],
            b"",
        );
        tokio::io::AsyncWriteExt::write_all(&mut s, &req)
            .await
            .unwrap();
        common::read_all(&mut s).await
    };
    let split_pos = raw_resp.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
    assert!(String::from_utf8_lossy(&raw_resp[..split_pos]).starts_with("HTTP/1.1 200"));
    assert_eq!(sha(&raw_resp[split_pos + 4..]), hevc18_sha);

    // Now simulate raw fcamera.hevc disappearing (e.g. manually removed):
    // 1) download_options has front.original == false, qcamera.original == true!
    // 2) single-file GET /original/fcamera.hevc -> 409 original_unavailable!
    // 3) ZIP POST /api/downloads?format=original requesting front -> 409 original_unavailable!
    // 4) single-file GET /original/qcamera.ts (normal sibling) -> STILL 200!
    std::fs::remove_file(rec_dir.join("fcamera.hevc")).unwrap();
    let (code, detail2) = http(ui_addr, "GET", &format!("/api/logs/{rec_id}"), &[], b"").await;
    assert_eq!(code, 200);
    let opts2 = detail2["download_options"].as_array().unwrap();
    assert_eq!(
        opts2.iter().find(|o| o["source"] == "front").unwrap()["original"],
        false
    );
    assert_eq!(
        opts2.iter().find(|o| o["source"] == "qcamera").unwrap()["original"],
        true
    );

    let (code, body) = http(
        ui_addr,
        "GET",
        &format!("/api/logs/{rec_id}/original/fcamera.hevc"),
        &[],
        b"",
    )
    .await;
    assert_eq!(code, 409, "{body}");
    assert_eq!(body["error"], "original_unavailable");

    let (code, body) = http(
        ui_addr,
        "GET",
        &format!("/api/logs/download.zip?ids={rec_id}&parts=front&format=original"),
        &[],
        b"",
    )
    .await;
    assert_eq!(code, 409, "{body}");
    assert_eq!(body["error"], "original_unavailable");

    // Normal sibling qcamera still downloads via reverse!
    let (code, _) = http(
        ui_addr,
        "GET",
        &format!("/api/logs/{rec_id}/original/qcamera.ts"),
        &[],
        b"",
    )
    .await;
    assert_eq!(code, 200);

    // Stop server before injecting R01 recovery journal.
    let _ = server_proc.kill();
    let _ = server_proc.wait();

    // 2. R01 committed-resume guard: tampered `.conversion.json` naming a trimmed camera in `originals`
    // MUST NOT unlink the trimmed raw original on restart!
    std::fs::write(rec_dir.join("fcamera.hevc"), &hevc18).unwrap();
    std::fs::copy(
        rec_dir.join("prepared/fcamera.mp4"),
        rec_dir.join("fcamera.mp4"),
    )
    .unwrap();
    let generation = disk_meta["conversion_id"].as_str().unwrap().to_owned();
    std::fs::write(
        rec_dir.join(".conversion.json"),
        serde_json::to_vec(&json!({
            "generation": generation,
            "produced": {"fcamera.mp4": std::fs::metadata(rec_dir.join("fcamera.mp4")).unwrap().len()},
            "carried": [],
            "originals": ["fcamera.hevc"]
        }))
        .unwrap(),
    )
    .unwrap();

    // Reopen server -> recover() runs committed publish fast-path!
    let app2 = open(&root).await;
    assert!(
        rec_dir.join("fcamera.hevc").is_file(),
        "R01: committed resume MUST NOT unlink trimmed original even if listed in journal!"
    );
    assert_eq!(
        sha(std::fs::read(rec_dir.join("fcamera.hevc")).unwrap()),
        hevc18_sha
    );
    assert!(
        !rec_dir.join(".conversion.json").exists(),
        "journal cleaned after safe finish"
    );

    // 3. Stored MP4 shadowing a new trimmed prepared MP4: publication aborts & preserves stored MP4!
    let stored_mp4_sha = sha(std::fs::read(rec_dir.join("fcamera.mp4")).unwrap());
    {
        let shadow_gen = "0123456789abcdef0123456789abcdef";
        let staging = rec_dir.join(format!(".convert-{shadow_gen}"));
        std::fs::create_dir_all(&staging).unwrap();
        let prev_summary: Value =
            serde_json::from_slice(&std::fs::read(rec_dir.join("prepared/summary.json")).unwrap())
                .unwrap();
        std::fs::write(
            staging.join("summary.json"),
            serde_json::to_vec(&prev_summary).unwrap(),
        )
        .unwrap();
        std::fs::write(staging.join("fcamera.mp4"), b"new_trimmed_mp4_bytes").unwrap();
        std::fs::write(
            staging.join(".generation"),
            serde_json::to_vec(&shadow_gen).unwrap(),
        )
        .unwrap();
        std::fs::write(
            rec_dir.join(".conversion.json"),
            serde_json::to_vec(&json!({
                "generation": shadow_gen,
                "produced": {"fcamera.mp4": 21},
                "carried": []
            }))
            .unwrap(),
        )
        .unwrap();
        let mut m = app2.store.meta(&rec_id).await.unwrap();
        m["status"] = json!("processing");
        m["conversion_id"] = json!(shadow_gen);
        app2.store.save_meta(m).await.unwrap();
        drop(app2);
        // Reopen -> recover() runs publish(), detects shadowing, aborts without overwriting/deleting stored MP4, restores ready!
        let app3 = open(&root).await;
        let m3 = app3.store.meta(&rec_id).await.unwrap();
        assert_eq!(
            m3["status"], "ready",
            "shadowing must preserve previous ready result: {m3}"
        );
        assert_eq!(
            sha(std::fs::read(rec_dir.join("fcamera.mp4")).unwrap()),
            stored_mp4_sha,
            "stored MP4 must not be overwritten or deleted"
        );
        assert!(
            m3["warnings"]
                .as_array()
                .unwrap()
                .iter()
                .any(|w| w.as_str().unwrap_or("").contains("기존 저장된 fcamera.mp4")),
            "shadowing warning expected: {}",
            m3["warnings"]
        );
        // Also test fake NAS prepared_nas with unreachable share + trimmed front + raw absent -> 409 BEFORE touching NAS!
        std::fs::remove_file(rec_dir.join("fcamera.hevc")).unwrap();
        let mut m_nas = app3.store.meta(&rec_id).await.unwrap();
        m_nas["prepared_nas"] =
            json!({"share": "/nonexistent/fake-nas-share", "generation": "fakegen"});
        m_nas["prepared_files"] = json!({"fcamera.mp4": 1234});
        m_nas["prepared_stale"] = json!(false);
        app3.store.save_meta(m_nas).await.unwrap();
        let srv3 = serve(app3.clone()).await;
        let (code, body) = http(
            srv3.ui,
            "GET",
            &format!("/api/logs/{rec_id}/original/fcamera.hevc"),
            &[],
            b"",
        )
        .await;
        assert_eq!(
            code, 409,
            "trimmed camera on unreachable NAS must return 409 before NAS lookup: {body}"
        );
        assert_eq!(body["error"], "original_unavailable");
        let (code, zbody) = http(
            srv3.ui,
            "GET",
            &format!("/api/logs/download.zip?ids={rec_id}&parts=front&format=original"),
            &[],
            b"",
        )
        .await;
        assert_eq!(code, 409, "ZIP must return 409 before NAS lookup: {zbody}");
        assert_eq!(zbody["error"], "original_unavailable");
        drop(srv3);
        drop(app3);
    }

    // 4. Crash & restart across ALL 4 publication fault points with mixed recording (real binary!).
    for point in [
        "publish_installed",
        "publish_mp4_moved",
        "publish_meta_saved",
        "publish_original_deleted",
    ] {
        let croot = temp.path().join(format!("crash_{point}"));
        std::fs::create_dir(&croot).unwrap();
        let marker = temp.path().join(format!("marker_{point}"));
        let ui: std::net::SocketAddr = format!("127.0.0.1:{}", free_port()).parse().unwrap();
        let dev: std::net::SocketAddr = format!("127.0.0.1:{}", free_port()).parse().unwrap();
        let mut child = Command::new(BIN)
            .env("HARS_DATA", &croot)
            .env("HARS_WEB", common::web())
            .env("HARS_INGRESS_ONLY", "0")
            .env("HARS_BIND", ui.to_string())
            .env("HARS_DEVICE_BIND", dev.to_string())
            .env("RUST_LOG", "off")
            .env("HARS_CRASH_POINT", point)
            .env("HARS_CRASH_MARKER", &marker)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        wait_health(ui).await;
        let (code, _) = http(
            ui,
            "POST",
            "/api/settings/processing",
            &[
                ("Content-Type", "application/json".into()),
                ("X-Roadviewer-Request", "1".into()),
            ],
            &serde_json::to_vec(&json!({"keep_original_video": false, "auto_convert": true}))
                .unwrap(),
        )
        .await;
        assert_eq!(code, 200);
        let creds = pair(ui, dev).await;
        let manifest = common::batch(
            &format!("crash_pt_{point}"),
            2,
            &[
                ("rlog.zst", &rlog),
                ("qcamera.ts", &ts20),
                ("fcamera.hevc", &hevc18),
            ],
        );
        let session = begin(dev, &creds, &manifest).await;
        upload_all(dev, &session, &[&rlog, &ts20, &hevc18], 256 * 1024).await;
        let (code, reg) = finish(dev, &session, &[&rlog, &ts20, &hevc18]).await;
        assert_eq!(code, 201, "{reg}");
        let cid = reg["logs"][0]["id"].as_str().unwrap().to_owned();
        // Wait for crash marker
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(30);
        while !marker.exists() {
            assert!(
                tokio::time::Instant::now() < deadline,
                "did not reach {point}"
            );
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        let _ = child.kill();
        let _ = child.wait();

        // Restart cleanly without crash point!
        let recovered = open(&croot).await;
        let meta = recovered.store.meta(&cid).await.unwrap();
        assert_eq!(meta["status"], "ready", "{point}: {meta}");
        assert!(
            croot.join(&cid).join("fcamera.hevc").is_file(),
            "{point}: trimmed fcamera.hevc MUST survive crash/restart!"
        );
        assert_eq!(
            sha(std::fs::read(croot.join(&cid).join("fcamera.hevc")).unwrap()),
            hevc18_sha,
            "{point}"
        );
        assert!(
            !croot.join(&cid).join("qcamera.ts").exists(),
            "{point}: normal qcamera.ts should finish deletion"
        );
        assert!(croot.join(&cid).join("camera.mp4").is_file(), "{point}");
    }
}

fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

async fn wait_health(ui: std::net::SocketAddr) {
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(30);
    while tokio::time::Instant::now() < deadline {
        if tokio::net::TcpStream::connect(ui).await.is_ok()
            && http(ui, "GET", "/health", &[], b"").await.0 == 200
        {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("server did not become healthy");
}

// =========================================================================
// AC8: Upload finish() detailed probe errors across device, browser, multipart
//      + non-probe regression parity
// =========================================================================

#[tokio::test(flavor = "multi_thread")]
async fn ac8_upload_finish_probe_details_and_non_probe_parity() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("srv_upload");
    std::fs::create_dir(&root).unwrap();
    let app = open(&root).await;
    let server = serve(app.clone()).await;

    let stamps = uniform_stamps(4);
    let rlog = build_rlog(&RlogSpec {
        stamps: &stamps,
        q_stamps: None,
        front_lens: None,
        wide_lens: None,
        next_eof: None,
        truncate_zstd: false,
    });
    let valid_hevc_path = temp.path().join("valid.hevc");
    let valid_hevc = encode_hevc(4, 1, &valid_hevc_path);
    let valid_ts_path = temp.path().join("valid.ts");
    let valid_ts = encode_ts(4, &valid_ts_path);
    let bad_hevc = b"NOT_A_VALID_HEVC_BITSTREAM_0123456789".to_vec();
    let bad_mp4 = b"NOT_A_VALID_MP4_CONTAINER_0123456789".to_vec();

    // 1. Device chunk upload (streaming SHA) with corrupt fcamera.hevc at index 2!
    let creds = pair(server.ui, server.device).await;
    let manifest = common::batch(
        "dev_probe_bad_hevc",
        5,
        &[
            ("rlog.zst", &rlog),
            ("qcamera.ts", &valid_ts),
            ("fcamera.hevc", &bad_hevc),
        ],
    );
    let session = begin(server.device, &creds, &manifest).await;
    upload_all(
        server.device,
        &session,
        &[&rlog, &valid_ts, &bad_hevc],
        64 * 1024,
    )
    .await;
    let (code, body) = finish(server.device, &session, &[&rlog, &valid_ts, &bad_hevc]).await;
    assert_eq!(code, 400, "{body}");
    assert_eq!(body.as_object().unwrap().len(), 5, "exactly 5 keys: {body}");
    assert_eq!(body["error"], "invalid_file");
    assert_eq!(body["index"], 2);
    assert_eq!(body["file"], "2026-11-15--12-00-00--5--fcamera.hevc");
    assert_eq!(body["kind"], "fcamera.hevc");
    assert_eq!(
        body["message"],
        "영상 파일 검사에 실패했습니다: 2026-11-15--12-00-00--5--fcamera.hevc (fcamera.hevc, index 2)"
    );
    // Session discarded & 0 partial registrations!
    assert_eq!(app.uploads.snapshot().await.0, 0);
    assert!(app.store.records.read().await.is_empty());

    // Re-upload same batch with valid fcamera.hevc -> 201!
    let manifest_ok = common::batch(
        "dev_probe_bad_hevc",
        5,
        &[
            ("rlog.zst", &rlog),
            ("qcamera.ts", &valid_ts),
            ("fcamera.hevc", &valid_hevc),
        ],
    );
    let session_ok = begin(server.device, &creds, &manifest_ok).await;
    upload_all(
        server.device,
        &session_ok,
        &[&rlog, &valid_ts, &valid_hevc],
        64 * 1024,
    )
    .await;
    let (code, ok_body) =
        finish(server.device, &session_ok, &[&rlog, &valid_ts, &valid_hevc]).await;
    assert_eq!(code, 201, "{ok_body}");
    // Re-finish of already completed session -> 200!
    let (code, again) = finish(server.device, &session_ok, &[&rlog, &valid_ts, &valid_hevc]).await;
    assert_eq!(code, 200, "{again}");

    // 2. Non-probe device errors keep exact prior contract (no index/file/kind)!
    // 2a. Bad finish JSON -> 400 {"error":"invalid_file"} (1 key only!)
    let m2 = common::batch("dev_nonprobe_0001", 6, &[("rlog.zst", &rlog)]);
    let s2 = begin(server.device, &creds, &m2).await;
    upload_all(server.device, &s2, &[&rlog], 64 * 1024).await;
    let sid = s2["id"].as_str().unwrap();
    let (code, bad_json_body) = http(
        server.device,
        "POST",
        &format!("/api/device/uploads/{sid}/finish"),
        &common::bearer(&s2),
        b"{not json",
    )
    .await;
    assert_eq!(code, 400);
    assert_eq!(bad_json_body, json!({"error": "invalid_file"}));
    // Session stays alive on bad finish JSON!
    assert_eq!(common::status(server.device, &s2).await.0, 200);

    // 2b. Checksum mismatch -> 422 {"error":"checksum_mismatch"} (1 key only!)
    let wrong_body = serde_json::to_vec(&json!({"sha256":[sha(b"wrong")]})).unwrap();
    let mut mm_headers = common::bearer(&s2);
    mm_headers.push(("Content-Type", "application/json".into()));
    let (code, mm_body) = http(
        server.device,
        "POST",
        &format!("/api/device/uploads/{sid}/finish"),
        &mm_headers,
        &wrong_body,
    )
    .await;
    assert_eq!(code, 422);
    assert_eq!(mm_body, json!({"error": "checksum_mismatch"}));

    // 2c. Incomplete upload -> 409 {"error":"incomplete_upload"}, session survives!
    let m3 = common::batch("dev_incomplete_01", 7, &[("rlog.zst", &rlog)]);
    let s3 = begin(server.device, &creds, &m3).await;
    let (code, inc_body) = finish(server.device, &s3, &[&rlog]).await;
    assert_eq!(code, 409);
    assert_eq!(inc_body, json!({"error": "incomplete_upload"}));
    assert_eq!(
        common::status(server.device, &s3).await.0,
        200,
        "incomplete session stays"
    );

    // 3. Browser session upload with relative directory + qcamera.mp4 alias -> normalized kind="camera.mp4"!
    let (code, b_sess) = http(
        server.ui,
        "POST",
        "/api/uploads",
        &[
            ("Content-Type", "application/json".into()),
            ("X-Roadviewer-Request", "1".into()),
        ],
        &serde_json::to_vec(&json!({
            "files": [
                {"name": "routeA/rlog.zst", "size": rlog.len()},
                {"name": "routeA/qcamera.mp4", "size": bad_mp4.len()}
            ]
        }))
        .unwrap(),
    )
    .await;
    assert_eq!(code, 201, "{b_sess}");
    let bid = b_sess["id"].as_str().unwrap();
    let (code, _) = http(
        server.ui,
        "PUT",
        &format!("/api/uploads/{bid}/files/0?offset=0"),
        &[("X-Roadviewer-Request", "1".into())],
        &rlog,
    )
    .await;
    assert_eq!(code, 200);
    let (code, _) = http(
        server.ui,
        "PUT",
        &format!("/api/uploads/{bid}/files/1?offset=0"),
        &[("X-Roadviewer-Request", "1".into())],
        &bad_mp4,
    )
    .await;
    assert_eq!(code, 200);
    let (code, b_err) = http(
        server.ui,
        "POST",
        &format!("/api/uploads/{bid}/finish"),
        &[("X-Roadviewer-Request", "1".into())],
        b"",
    )
    .await;
    assert_eq!(code, 400, "{b_err}");
    assert_eq!(b_err.as_object().unwrap().len(), 5, "{b_err}");
    assert_eq!(b_err["error"], "invalid_file");
    assert_eq!(b_err["index"], 1);
    assert_eq!(b_err["file"], "routeA/qcamera.mp4");
    assert_eq!(b_err["kind"], "camera.mp4");
    assert_eq!(
        b_err["message"],
        "영상 파일 검사에 실패했습니다: routeA/qcamera.mp4 (camera.mp4, index 1)"
    );
    assert_eq!(
        http(
            server.ui,
            "DELETE",
            &format!("/api/uploads/{bid}"),
            &[("X-Roadviewer-Request", "1".into())],
            b""
        )
        .await
        .0,
        404,
        "browser session discarded"
    );

    // 4. Legacy multipart upload with corrupt fcamera.hevc at index 1 -> 400 with exact 5 keys!
    let boundary = "----rvtruncboundary";
    let mut mp = Vec::new();
    for (fname, data) in [
        ("2026-11-15--12-00-00--9--rlog.zst", &rlog[..]),
        ("2026-11-15--12-00-00--9--fcamera.hevc", &bad_hevc[..]),
    ] {
        mp.extend_from_slice(
            format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"files\"; filename=\"{fname}\"\r\nContent-Type: application/octet-stream\r\n\r\n"
            )
            .as_bytes(),
        );
        mp.extend_from_slice(data);
        mp.extend_from_slice(b"\r\n");
    }
    mp.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
    let (code, mp_err) = http(
        server.ui,
        "POST",
        "/api/upload",
        &[
            (
                "Content-Type",
                format!("multipart/form-data; boundary={boundary}"),
            ),
            ("X-Roadviewer-Request", "1".into()),
        ],
        &mp,
    )
    .await;
    assert_eq!(code, 400, "{mp_err}");
    assert_eq!(mp_err.as_object().unwrap().len(), 5, "{mp_err}");
    assert_eq!(mp_err["error"], "invalid_file");
    assert_eq!(mp_err["index"], 1);
    assert_eq!(mp_err["file"], "2026-11-15--12-00-00--9--fcamera.hevc");
    assert_eq!(mp_err["kind"], "fcamera.hevc");
    assert_eq!(
        mp_err["message"],
        "영상 파일 검사에 실패했습니다: 2026-11-15--12-00-00--9--fcamera.hevc (fcamera.hevc, index 1)"
    );
}

#[tokio::test]
async fn repro_combined_truncated_segment_cli_and_framemd5() {
    let temp = tempfile::tempdir().unwrap();
    let ts25_path = temp.path().join("clean25.ts");
    let ts25 = encode_ts(25, &ts25_path);
    let ts_starts = ts_pes_packet_starts(&ts25);
    assert_eq!(ts_starts.len(), 25);

    let hevc25_path = temp.path().join("clean25.hevc");
    let hevc25 = encode_hevc(25, 2, &hevc25_path);
    let hevc_aus = split_hevc_aus(&hevc25);
    assert_eq!(hevc_aus.len(), 25);

    // Reference clean 22-frame prefixes for framemd5 comparison.
    let ts22_clean = temp.path().join("ts22_clean.ts");
    std::fs::write(&ts22_clean, &ts25[..ts_starts[22] * 188]).unwrap();
    let hevc22_clean = temp.path().join("hevc22_clean.hevc");
    std::fs::write(&hevc22_clean, &hevc25[..hevc_aus[22].0]).unwrap();
    let times22: Vec<f64> = (0..22).map(|i| i as f64 * 0.05).collect();
    let ref_ts_mp4 = temp.path().join("ref_ts22.mp4");
    let ref_hevc_mp4 = temp.path().join("ref_hevc22.mp4");
    media::remux_using(
        &ts22_clean,
        "qcamera.ts",
        &ref_ts_mp4,
        &times22,
        Some(STEP_NS),
    )
    .await
    .unwrap();
    media::remux_using(
        &hevc22_clean,
        "fcamera.hevc",
        &ref_hevc_mp4,
        &times22,
        Some(STEP_NS),
    )
    .await
    .unwrap();
    let ref_ts_md5 = framemd5(&ref_ts_mp4);
    let ref_hevc_md5 = framemd5(&ref_hevc_mp4);
    assert_eq!(ref_ts_md5.len(), 22);
    assert_eq!(ref_hevc_md5.len(), 22);

    // Locate AU 22's 2nd VCL slice and cut it to 2B.
    let au22_bytes = &hevc25[hevc_aus[22].0..hevc_aus[22].1];
    let au22_nals = split_annexb_with_offsets(au22_bytes);
    let vcl_idxs: Vec<usize> = au22_nals
        .iter()
        .enumerate()
        .filter_map(|(i, (_, _, b))| (((b[0] >> 1) & 63) < 32).then_some(i))
        .collect();
    assert!(vcl_idxs.len() >= 2);
    let vcl2_sc = hevc_aus[22].0 + au22_nals[vcl_idxs[1]].0;
    let sc_len = if hevc25[vcl2_sc..vcl2_sc + 4] == [0, 0, 0, 1] {
        4
    } else {
        3
    };
    let hevc22_trunc = hevc25[..vcl2_sc + sc_len + 2].to_vec();
    let ts22_trunc = ts25[..ts_starts[22] * 188 + 40].to_vec();

    // Ensure unique suffix lengths in EncodeIdx.len for deterministic prefix matching.
    let mut lens25: Vec<u32> = hevc_aus.iter().map(|(s, e, _)| (e - s) as u32).collect();
    for k in 22..25 {
        if lens25[k] == lens25[21] {
            lens25[k] += (k - 21) as u32;
        }
    }
    let stamps25 = uniform_stamps(25);

    // Combined case: unclosed zstd rlog.zst + truncated qcamera.ts + truncated multi-slice fcamera.hevc!
    let comb_dir = temp.path().join("combined");
    std::fs::create_dir(&comb_dir).unwrap();
    let rlog_path = comb_dir.join("rlog.zst");
    std::fs::write(
        &rlog_path,
        build_rlog(&RlogSpec {
            stamps: &stamps25,
            q_stamps: None,
            front_lens: Some(&lens25),
            wide_lens: None,
            next_eof: None,
            truncate_zstd: true,
        }),
    )
    .unwrap();
    std::fs::write(comb_dir.join("qcamera.ts"), &ts22_trunc).unwrap();
    std::fs::write(comb_dir.join("fcamera.hevc"), &hevc22_trunc).unwrap();
    let ts_sha = sha(&ts22_trunc);
    let hevc_sha = sha(&hevc22_trunc);

    let out_dir = comb_dir.join("out");
    let status = Command::new(BIN)
        .args(["convert-log"])
        .arg(&rlog_path)
        .arg(&out_dir)
        .arg("combined-repro")
        .status()
        .unwrap();
    assert!(status.success());

    let summary: Value =
        serde_json::from_slice(&std::fs::read(out_dir.join("summary.json")).unwrap()).unwrap();
    let data = logs::read_gzip(&out_dir.join("data.json.gz")).unwrap();
    let warns = summary["warnings"].as_array().unwrap();
    assert_eq!(
        warns.len(),
        3,
        "expected log + qcamera + front warnings: {warns:?}"
    );
    assert_eq!(data["warnings"], summary["warnings"]);

    assert_eq!(summary["videos"]["qcamera"]["frames"], 22);
    assert_eq!(summary["videos"]["qcamera"]["trimmed"], true);
    assert_eq!(summary["videos"]["qcamera"]["reversible"], false);
    assert_eq!(ffprobe_frames(&out_dir.join("camera.mp4")), 22);
    assert_eq!(framemd5(&out_dir.join("camera.mp4")), ref_ts_md5);

    assert_eq!(summary["videos"]["front"]["frames"], 22);
    assert_eq!(summary["videos"]["front"]["trimmed"], true);
    assert_eq!(summary["videos"]["front"]["reversible"], false);
    assert_eq!(ffprobe_frames(&out_dir.join("fcamera.mp4")), 22);
    assert_eq!(framemd5(&out_dir.join("fcamera.mp4")), ref_hevc_md5);

    // Originals untouched.
    assert_eq!(
        sha(std::fs::read(comb_dir.join("qcamera.ts")).unwrap()),
        ts_sha
    );
    assert_eq!(
        sha(std::fs::read(comb_dir.join("fcamera.hevc")).unwrap()),
        hevc_sha
    );

    // Mid-stream drop negative control via real `convert-log`: AU 12 removed from fcamera.hevc -> front omitted with warning!
    let neg_dir = temp.path().join("mid_drop_cli");
    std::fs::create_dir(&neg_dir).unwrap();
    let mut mid_drop = Vec::new();
    mid_drop.extend_from_slice(&hevc25[..hevc_aus[12].0]);
    mid_drop.extend_from_slice(&hevc25[hevc_aus[13].0..]);
    std::fs::write(neg_dir.join("fcamera.hevc"), &mid_drop).unwrap();
    std::fs::write(
        neg_dir.join("rlog.zst"),
        build_rlog(&RlogSpec {
            stamps: &stamps25,
            q_stamps: None,
            front_lens: Some(&lens25),
            wide_lens: None,
            next_eof: None,
            truncate_zstd: false,
        }),
    )
    .unwrap();
    let neg_out = neg_dir.join("out");
    let status = Command::new(BIN)
        .args(["convert-log"])
        .arg(neg_dir.join("rlog.zst"))
        .arg(&neg_out)
        .arg("mid-drop-neg")
        .status()
        .unwrap();
    assert!(status.success());
    let neg_summary: Value =
        serde_json::from_slice(&std::fs::read(neg_out.join("summary.json")).unwrap()).unwrap();
    assert!(
        neg_summary["videos"].get("front").is_none(),
        "mid-stream drop must NOT publish front video: {neg_summary}"
    );
    assert!(
        neg_summary["warnings"].as_array().unwrap().iter().any(|w| w
            .as_str()
            .unwrap_or("")
            .contains("fcamera.hevc 영상 준비 실패")),
        "{neg_summary}"
    );
}

// =========================================================================
// Stage 3.5 Regressions: real openpilot EncodeIdx.len (PS-excluded + PPS
// trailing 0x00), mid-slice-body last AU drop, NalHasher dual-check,
// R01 empty-videos guard, and NAS shadow abort cleanup
// =========================================================================

#[tokio::test]
async fn regression_openpilot_encodeidx_len_and_mid_slice_truncation() {
    let temp = tempfile::tempdir().unwrap();
    // Encode 30 multi-slice HEVC frames (2 slices per AU, keyframe every 20 frames via -g 20).
    let raw_src = temp.path().join("src30_raw.hevc");
    let src_bytes = ffmpeg_encode(
        30,
        &[
            "-pix_fmt",
            "yuv420p",
            "-c:v",
            "libx265",
            "-x265-params",
            "pools=1:frame-threads=1:bframes=0:keyint=20:min-keyint=20:scenecut=0:repeat-headers=1:slices=2:log-level=error",
            "-f",
            "hevc",
        ],
        &raw_src,
    );

    // Repackage into openpilot Qualcomm Venus layout:
    // - On keyframes (frames 0 and 20), VPS + SPS + PPS (with trailing 0x00 byte on PPS ->
    //   creating `00 00 00 00 01` before the 4B start code of the first IDR slice!)
    // - EncodeIdx.len records ONLY non-PS payload_span (excluding the separate CODECCONFIG header).
    // - Append distinct-length suffix SEI per AU so all 30 frame lengths are strictly unique.
    let src_aus = split_hevc_aus(&src_bytes);
    assert_eq!(src_aus.len(), 30);

    let mut openpilot_hevc = Vec::new();
    let mut au_starts = Vec::with_capacity(30);
    let mut au_ends = Vec::with_capacity(30);
    let mut au_payload_starts = Vec::with_capacity(30);
    let mut au_slice_starts: Vec<Vec<usize>> = Vec::with_capacity(30);
    let mut encode_idx_lens: Vec<u64> = Vec::with_capacity(30);

    for (idx, &(s, e, _)) in src_aus.iter().enumerate() {
        let au_nals = split_annexb_with_offsets(&src_bytes[s..e]);
        let au_start = openpilot_hevc.len();
        au_starts.push(au_start);

        let mut ps_nals = Vec::new();
        let mut non_ps_nals = Vec::new();
        for (ns, ne, body) in au_nals {
            let mut trimmed = body.as_slice();
            while trimmed.last() == Some(&0) {
                trimmed = &trimmed[..trimmed.len() - 1];
            }
            let k = (trimmed[0] >> 1) & 63;
            let raw_nal = &src_bytes[s + ns..s + ne];
            if matches!(k, 32..=34) {
                ps_nals.push((k, raw_nal));
            } else {
                non_ps_nals.push((k, raw_nal));
            }
        }
        // Emit VPS/SPS/PPS (with trailing 0x00 on PPS to mirror real Qualcomm Venus CODECCONFIG!).
        for (k, raw_nal) in &ps_nals {
            openpilot_hevc.extend_from_slice(raw_nal);
            if *k == 34 && openpilot_hevc.last() != Some(&0) {
                openpilot_hevc.push(0x00);
            }
        }
        let payload_start = openpilot_hevc.len();
        au_payload_starts.push(payload_start);
        let mut slices = Vec::new();
        for (k, raw_nal) in &non_ps_nals {
            // Ensure 4-byte start code `00 00 00 01` on VCL slices (matching openpilot).
            let pos = openpilot_hevc.len();
            if *k < 32 {
                slices.push(pos);
            }
            if raw_nal.starts_with(&[0, 0, 0, 1]) {
                openpilot_hevc.extend_from_slice(raw_nal);
            } else {
                openpilot_hevc.push(0x00);
                openpilot_hevc.extend_from_slice(raw_nal);
            }
        }
        // Valid H.265 filler data NAL (FD_NUT, kind 38: 0x4c 0x01, 0xff payload, 0x80 trailing bits)
        // so all 30 AU payload lengths are strictly unique without triggering decoder warnings.
        openpilot_hevc.extend_from_slice(&[0, 0, 0, 1, 0x4c, 0x01]);
        openpilot_hevc.resize(openpilot_hevc.len() + (idx + 1) * 5, 0xff);
        openpilot_hevc.push(0x80);

        let au_end = openpilot_hevc.len();
        au_ends.push(au_end);
        au_slice_starts.push(slices);
        encode_idx_lens.push((au_end - payload_start) as u64);
    }
    // Verify keyframes 0 and 20 actually have PS > 0 (and PPS trailing 0x00 before IDR 00 00 00 01).
    assert!(
        au_payload_starts[0] > au_starts[0],
        "AU 0 must have CODECCONFIG PS header"
    );
    assert!(
        au_payload_starts[20] > au_starts[20],
        "AU 20 must have CODECCONFIG PS header"
    );
    assert_eq!(
        &openpilot_hevc[au_payload_starts[0] - 1..au_payload_starts[0] + 4],
        &[0x00, 0x00, 0x00, 0x00, 0x01],
        "PPS trailing 0x00 + IDR 4B start code must reproduce real openpilot 00 00 00 00 01 boundary"
    );

    let times30: Vec<f64> = (0..30).map(|i| i as f64 * 0.05).collect();
    let times28: Vec<f64> = (0..28).map(|i| i as f64 * 0.05).collect();

    // Clean 28-frame and 29-frame baselines for framemd5.
    let clean28_path = temp.path().join("clean28.hevc");
    std::fs::write(&clean28_path, &openpilot_hevc[..au_ends[27]]).unwrap();
    let base28_mp4 = temp.path().join("base28.mp4");
    media::remux_using(
        &clean28_path,
        "fcamera.hevc",
        &base28_mp4,
        &times28,
        Some(STEP_NS),
    )
    .await
    .unwrap();
    let md5_28 = framemd5(&base28_mp4);
    assert_eq!(md5_28.len(), 28);

    let clean29_path = temp.path().join("clean29.hevc");
    std::fs::write(&clean29_path, &openpilot_hevc[..au_ends[28]]).unwrap();
    let base29_mp4 = temp.path().join("base29.mp4");
    media::remux_using(
        &clean29_path,
        "fcamera.hevc",
        &base29_mp4,
        &times30[..29],
        Some(STEP_NS),
    )
    .await
    .unwrap();
    let md5_29 = framemd5(&base29_mp4);
    assert_eq!(md5_29.len(), 29);

    // (a) K/M = 28/30 with openpilot PS-excluded EncodeIdx.len -> SUCCEEDS!
    let out_a = temp.path().join("op_28_30.mp4");
    let res_a = pure_remux::remux_salvage(
        &clean28_path,
        &out_a,
        &Job {
            kind: "fcamera.hevc".into(),
            times: times30.clone(),
            terminal: 50_000,
            offset: 0,
        },
        &SalvagePolicy {
            log_frames: 30,
            gap_ns: vec![STEP_NS; 29],
            next_frame_ns: None,
            log_lens: Some(encode_idx_lens.clone()),
            has_next_camera_frame: false,
            log_truncated: false,
        },
    )
    .unwrap();
    let trim_a = res_a.trim.as_ref().unwrap();
    assert_eq!(
        (trim_a.source_frames, trim_a.log_frames, trim_a.kept_frames),
        (28, 30, 28)
    );
    assert!(trim_a.is_trimmed());
    assert_eq!(ffprobe_frames(&out_a), 28);
    assert_eq!(framemd5(&out_a), md5_28);

    // (b) K/M = 30/28 with openpilot PS-excluded EncodeIdx.len -> SUCCEEDS!
    let full30_path = temp.path().join("full30.hevc");
    std::fs::write(&full30_path, &openpilot_hevc).unwrap();
    let out_b = temp.path().join("op_30_28.mp4");
    let res_b = pure_remux::remux_salvage(
        &full30_path,
        &out_b,
        &Job {
            kind: "fcamera.hevc".into(),
            times: times28.clone(),
            terminal: 50_000,
            offset: 0,
        },
        &SalvagePolicy {
            log_frames: 28,
            gap_ns: vec![STEP_NS; 27],
            next_frame_ns: Some(NEXT_GAP_NS),
            log_lens: Some(encode_idx_lens[..28].to_vec()),
            has_next_camera_frame: true,
            log_truncated: false,
        },
    )
    .unwrap();
    let trim_b = res_b.trim.as_ref().unwrap();
    assert_eq!(
        (trim_b.source_frames, trim_b.log_frames, trim_b.kept_frames),
        (30, 28, 28)
    );
    assert!(trim_b.is_trimmed());
    assert_eq!(ffprobe_frames(&out_b), 28);
    assert_eq!(framemd5(&out_b), md5_28);

    // (c1) Last VCL slice body truncated mid-slice when K_raw == M == 30 (and cut lands on 0x00!) ->
    // drops incomplete AU 29 as TruncatedNal and salvages 29 frames!
    let mut trunc_c1 = openpilot_hevc[..au_payload_starts[29] + 20].to_vec();
    trunc_c1.push(0x00); // trailing 0x00 right at the power-loss cut point!
    let trunc_c1_path = temp.path().join("trunc_c1.hevc");
    std::fs::write(&trunc_c1_path, &trunc_c1).unwrap();
    let out_c1 = temp.path().join("op_trunc_c1.mp4");
    let res_c1 = pure_remux::remux_salvage(
        &trunc_c1_path,
        &out_c1,
        &Job {
            kind: "fcamera.hevc".into(),
            times: times30.clone(),
            terminal: 50_000,
            offset: 0,
        },
        &SalvagePolicy {
            log_frames: 30,
            gap_ns: vec![STEP_NS; 29],
            next_frame_ns: None,
            log_lens: Some(encode_idx_lens.clone()),
            has_next_camera_frame: false,
            log_truncated: false,
        },
    )
    .unwrap();
    let trim_c1 = res_c1.trim.as_ref().unwrap();
    assert_eq!(
        (
            trim_c1.source_frames,
            trim_c1.log_frames,
            trim_c1.kept_frames
        ),
        (29, 30, 29)
    );
    assert!(trim_c1.dropped_incomplete_tail);
    assert_eq!(trim_c1.tail_reason, Some(TailReason::TruncatedNal));
    assert_eq!(ffprobe_frames(&out_c1), 29);
    assert_eq!(framemd5(&out_c1), md5_29);

    // (c2) Truncation inside KEYFRAME 20 (only 10 bytes short of AU 20 end, so raw_span > EncodeIdx.len[20] > payload_span!)
    let trunc_c2_path = temp.path().join("trunc_c2_kf20.hevc");
    std::fs::write(&trunc_c2_path, &openpilot_hevc[..au_ends[20] - 10]).unwrap();
    let out_c2 = temp.path().join("op_trunc_c2.mp4");
    let res_c2 = pure_remux::remux_salvage(
        &trunc_c2_path,
        &out_c2,
        &Job {
            kind: "fcamera.hevc".into(),
            times: times30.clone(),
            terminal: 50_000,
            offset: 0,
        },
        &SalvagePolicy {
            log_frames: 30,
            gap_ns: vec![STEP_NS; 29],
            next_frame_ns: None,
            log_lens: Some(encode_idx_lens.clone()),
            has_next_camera_frame: false,
            log_truncated: false,
        },
    )
    .unwrap();
    let trim_c2 = res_c2.trim.as_ref().unwrap();
    assert_eq!(
        (
            trim_c2.source_frames,
            trim_c2.log_frames,
            trim_c2.kept_frames
        ),
        (20, 30, 20)
    );
    assert_eq!(trim_c2.tail_reason, Some(TailReason::TruncatedNal));
    assert_eq!(ffprobe_frames(&out_c2), 20);

    // (d) Mid-stream drop (remove frame 10 out of 30) -> REJECTED!
    let mut mid_drop = Vec::new();
    mid_drop.extend_from_slice(&openpilot_hevc[..au_starts[10]]);
    mid_drop.extend_from_slice(&openpilot_hevc[au_starts[11]..]);
    let mid_drop_path = temp.path().join("op_mid_drop.hevc");
    std::fs::write(&mid_drop_path, &mid_drop).unwrap();
    assert!(
        pure_remux::remux_salvage(
            &mid_drop_path,
            &temp.path().join("op_mid_drop.mp4"),
            &Job {
                kind: "fcamera.hevc".into(),
                times: times30.clone(),
                terminal: 50_000,
                offset: 0,
            },
            &SalvagePolicy {
                log_frames: 30,
                gap_ns: vec![STEP_NS; 29],
                next_frame_ns: None,
                log_lens: Some(encode_idx_lens.clone()),
                has_next_camera_frame: false,
                log_truncated: false,
            },
        )
        .is_err(),
        "mid-stream drop must remain rejected under openpilot EncodeIdx.len matching"
    );

    // (e) Inter-AU ambiguous extra zero byte between AU 4 and AU 5 -> REJECTED when K != M!
    let mut inter_ambig = Vec::new();
    inter_ambig.extend_from_slice(&openpilot_hevc[..au_starts[5]]);
    inter_ambig.push(0x00); // extra zero on inter-AU boundary!
    inter_ambig.extend_from_slice(&openpilot_hevc[au_starts[5]..au_ends[27]]);
    let inter_ambig_path = temp.path().join("op_inter_ambig.hevc");
    std::fs::write(&inter_ambig_path, &inter_ambig).unwrap();
    assert!(
        pure_remux::remux_salvage(
            &inter_ambig_path,
            &temp.path().join("op_inter_ambig.mp4"),
            &Job {
                kind: "fcamera.hevc".into(),
                times: times30.clone(),
                terminal: 50_000,
                offset: 0,
            },
            &SalvagePolicy {
                log_frames: 30,
                gap_ns: vec![STEP_NS; 29],
                next_frame_ns: None,
                log_lens: Some(encode_idx_lens.clone()),
                has_next_camera_frame: false,
                log_truncated: false,
            },
        )
        .is_err(),
        "inter-AU extra zero padding must remain rejected as ambiguous"
    );

    // (f) Clean 30/30 control -> trimmed=false, independent NalHasher dual check, lossless pure_reverse!
    let out_f = temp.path().join("op_clean30.mp4");
    let res_f = pure_remux::remux_salvage(
        &full30_path,
        &out_f,
        &Job {
            kind: "fcamera.hevc".into(),
            times: times30.clone(),
            terminal: 50_000,
            offset: 0,
        },
        &SalvagePolicy {
            log_frames: 30,
            gap_ns: vec![STEP_NS; 29],
            next_frame_ns: Some(NEXT_GAP_NS),
            log_lens: Some(encode_idx_lens.clone()),
            has_next_camera_frame: true,
            log_truncated: false,
        },
    )
    .unwrap();
    let trim_f = res_f.trim.as_ref().unwrap();
    assert!(!trim_f.is_trimmed());
    assert_eq!(trim_f.kept_frames, 30);
    let orig_sig = media::annex_b_signature(&openpilot_hevc, true).unwrap();
    assert_eq!(res_f.outcome.input, orig_sig);
    let rev_path = temp.path().join("op_rev30.hevc");
    media::reverse(&out_f, "fcamera.hevc", &rev_path, 0.0)
        .await
        .unwrap();
    let rev_sig = media::annex_b_signature(&std::fs::read(&rev_path).unwrap(), true).unwrap();
    assert_eq!(rev_sig, orig_sig);
}

#[tokio::test]
async fn regression_penultimate_drop_with_smaller_final_au_rejected() {
    let temp = tempfile::tempdir().unwrap();
    let raw_src = temp.path().join("src30_penult.hevc");
    let src_bytes = ffmpeg_encode(
        30,
        &[
            "-pix_fmt",
            "yuv420p",
            "-c:v",
            "libx265",
            "-x265-params",
            "pools=1:frame-threads=1:bframes=0:keyint=20:min-keyint=20:scenecut=0:repeat-headers=1:slices=2:log-level=error",
            "-f",
            "hevc",
        ],
        &raw_src,
    );
    let src_aus = split_hevc_aus(&src_bytes);
    assert_eq!(src_aus.len(), 30);

    // Build 30 AUs with unique lengths where AU 27 & AU 28 are strictly larger than AU 29
    // (len[M-1] < len[M-2], len[M-1] < len[M-3]) so an intact AU 29 after dropping AU 28
    // would previously look smaller than expected_lens[28].
    let mut hevc = Vec::new();
    let mut au_starts = Vec::with_capacity(30);
    let mut au_ends = Vec::with_capacity(30);
    let mut au_payload_starts = Vec::with_capacity(30);
    let mut payload_lens = Vec::with_capacity(30);
    let mut raw_lens = Vec::with_capacity(30);

    let mut seen_payload_lens = std::collections::HashSet::new();
    let mut seen_raw_lens = std::collections::HashSet::new();

    for (idx, &(s, e, _)) in src_aus.iter().enumerate() {
        let au_nals = split_annexb_with_offsets(&src_bytes[s..e]);
        let au_start = hevc.len();
        au_starts.push(au_start);

        let mut ps_nals = Vec::new();
        let mut non_ps_nals = Vec::new();
        for (ns, ne, body) in au_nals {
            let mut trimmed = body.as_slice();
            while trimmed.last() == Some(&0) {
                trimmed = &trimmed[..trimmed.len() - 1];
            }
            let k = (trimmed[0] >> 1) & 63;
            let raw_nal = &src_bytes[s + ns..s + ne];
            if matches!(k, 32..=34) {
                ps_nals.push((k, raw_nal));
            } else {
                non_ps_nals.push((k, raw_nal));
            }
        }
        for (k, raw_nal) in &ps_nals {
            hevc.extend_from_slice(raw_nal);
            if *k == 34 && hevc.last() != Some(&0) {
                hevc.push(0x00);
            }
        }
        let payload_start = hevc.len();
        au_payload_starts.push(payload_start);
        for (_, raw_nal) in &non_ps_nals {
            if raw_nal.starts_with(&[0, 0, 0, 1]) {
                hevc.extend_from_slice(raw_nal);
            } else {
                hevc.push(0x00);
                hevc.extend_from_slice(raw_nal);
            }
        }
        // Pad AU 27 and AU 28 generously and AU 29 minimally so len[29] < len[28] and len[29] < len[27],
        // bumping filler length if needed to guarantee strictly unique payload and raw lengths.
        let mut filler_len = match idx {
            27 => 1200,
            28 => 1800,
            29 => 4,
            _ => 20 + idx * 7,
        };
        let base_payload_len = (hevc.len() - payload_start) as u64 + 7;
        let base_raw_len = (hevc.len() - au_start) as u64 + 7;
        while seen_payload_lens.contains(&(base_payload_len + filler_len as u64))
            || seen_raw_lens.contains(&(base_raw_len + filler_len as u64))
        {
            filler_len += 1;
        }
        hevc.extend_from_slice(&[0, 0, 0, 1, 0x4c, 0x01]);
        hevc.resize(hevc.len() + filler_len, 0xff);
        hevc.push(0x80);

        let au_end = hevc.len();
        au_ends.push(au_end);
        let p_len = (au_end - payload_start) as u64;
        let r_len = (au_end - au_start) as u64;
        seen_payload_lens.insert(p_len);
        seen_raw_lens.insert(r_len);
        payload_lens.push(p_len);
        raw_lens.push(r_len);
    }

    assert!(
        payload_lens[29] < payload_lens[28] && payload_lens[29] < payload_lens[27],
        "test invariant: len[29] ({}) must be strictly smaller than len[28] ({}) and len[27] ({})",
        payload_lens[29],
        payload_lens[28],
        payload_lens[27],
    );
    assert!(
        raw_lens[29] < raw_lens[28] && raw_lens[29] < raw_lens[27],
        "test invariant: raw_len[29] < raw_len[28] and raw_len[27]"
    );
    let unique_payload: std::collections::HashSet<u64> = payload_lens.iter().copied().collect();
    assert_eq!(
        unique_payload.len(),
        30,
        "all 30 payload lengths must be unique"
    );

    let times30: Vec<f64> = (0..30).map(|i| i as f64 * 0.05).collect();
    let run_salvage = |input: &Path, out: &Path, lens: Vec<u64>| {
        pure_remux::remux_salvage(
            input,
            out,
            &Job {
                kind: "fcamera.hevc".into(),
                times: times30.clone(),
                terminal: 50_000,
                offset: 0,
            },
            &SalvagePolicy {
                log_frames: 30,
                gap_ns: vec![STEP_NS; 29],
                next_frame_ns: None,
                log_lens: Some(lens),
                has_next_camera_frame: false,
                log_truncated: false,
            },
        )
    };

    // 1. Drop ONLY penultimate AU 28 (M-2) while keeping intact smaller AU 29 (M-1) -> MUST REJECT!
    let mut drop_au28 = Vec::new();
    drop_au28.extend_from_slice(&hevc[..au_starts[28]]);
    drop_au28.extend_from_slice(&hevc[au_starts[29]..]);
    let drop_au28_path = temp.path().join("drop_au28.hevc");
    std::fs::write(&drop_au28_path, &drop_au28).unwrap();

    // 1a. Payload-span (openpilot EncodeIdx.len) mode -> REJECTED!
    let err_payload = run_salvage(
        &drop_au28_path,
        &temp.path().join("drop_au28_payload.mp4"),
        payload_lens.clone(),
    )
    .unwrap_err();
    assert_eq!(
        media::failure(&err_payload).class,
        FailureClass::Invalid,
        "penultimate AU28 drop with intact smaller AU29 must be rejected in payload mode: {err_payload:#}"
    );

    // 1b. Raw-span mode -> REJECTED!
    let err_raw = run_salvage(
        &drop_au28_path,
        &temp.path().join("drop_au28_raw.mp4"),
        raw_lens.clone(),
    )
    .unwrap_err();
    assert_eq!(
        media::failure(&err_raw).class,
        FailureClass::Invalid,
        "penultimate AU28 drop with intact smaller AU29 must be rejected in raw mode: {err_raw:#}"
    );

    // 2. Drop AU 27 and AU 28 while keeping intact smaller AU 29 -> MUST REJECT!
    let mut drop_au27_28 = Vec::new();
    drop_au27_28.extend_from_slice(&hevc[..au_starts[27]]);
    drop_au27_28.extend_from_slice(&hevc[au_starts[29]..]);
    let drop_au27_28_path = temp.path().join("drop_au27_28.hevc");
    std::fs::write(&drop_au27_28_path, &drop_au27_28).unwrap();
    let err_multi = run_salvage(
        &drop_au27_28_path,
        &temp.path().join("drop_au27_28.mp4"),
        payload_lens.clone(),
    )
    .unwrap_err();
    assert_eq!(
        media::failure(&err_multi).class,
        FailureClass::Invalid,
        "multi-frame gap before intact smaller AU29 must be rejected: {err_multi:#}"
    );

    // 3. Positive control: keep AU 28 intact and genuinely truncate AU 29 mid-slice -> 29-frame salvage SUCCEEDS!
    let trunc_au29_path = temp.path().join("trunc_au29.hevc");
    std::fs::write(&trunc_au29_path, &hevc[..au_payload_starts[29] + 24]).unwrap();
    let out_trunc = temp.path().join("trunc_au29.mp4");
    let res_trunc = run_salvage(&trunc_au29_path, &out_trunc, payload_lens.clone()).unwrap();
    let trim = res_trunc.trim.as_ref().unwrap();
    assert_eq!(
        (trim.source_frames, trim.log_frames, trim.kept_frames),
        (29, 30, 29)
    );
    assert!(trim.dropped_incomplete_tail);
    assert_eq!(trim.tail_reason, Some(TailReason::TruncatedNal));
    assert_eq!(ffprobe_frames(&out_trunc), 29);

    let clean29_path = temp.path().join("clean29_penult.hevc");
    std::fs::write(&clean29_path, &hevc[..au_ends[28]]).unwrap();
    let base29_mp4 = temp.path().join("base29_penult.mp4");
    media::remux_using(
        &clean29_path,
        "fcamera.hevc",
        &base29_mp4,
        &times30[..29],
        Some(STEP_NS),
    )
    .await
    .unwrap();
    assert_eq!(framemd5(&out_trunc), framemd5(&base29_mp4));

    // 4. Reverse-greedy invariant: if log_lens[29] == log_lens[28], truncating AU 29 must REJECT
    // rather than either dropping with a non-unique prefix or committing the truncated AU.
    let mut dup_tail_lens = payload_lens.clone();
    dup_tail_lens[29] = dup_tail_lens[28];
    let err_dup = run_salvage(
        &trunc_au29_path,
        &temp.path().join("trunc_au29_dup.mp4"),
        dup_tail_lens,
    )
    .unwrap_err();
    assert_eq!(
        media::failure(&err_dup).class,
        FailureClass::Invalid,
        "non-unique prefix on truncated final AU must be rejected: {err_dup:#}"
    );
}

#[tokio::test]
async fn regression_r01_empty_videos_and_nas_shadow_abort() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("data");
    std::fs::create_dir_all(&root).unwrap();
    let nas_share = temp.path().join("fake-nas");
    std::fs::create_dir_all(&nas_share).unwrap();

    let rec_id = "abcdef0123456789abcdef0123456789";
    let rec_dir = root.join(rec_id);
    let prepared_dir = rec_dir.join("prepared");
    std::fs::create_dir_all(&prepared_dir).unwrap();

    let prev_gen = "11111111111111111111111111111111";
    let raw_bytes = b"precious-raw-hevc-original";
    std::fs::write(rec_dir.join("fcamera.hevc"), raw_bytes).unwrap();
    std::fs::write(rec_dir.join("fcamera.mp4"), b"stored-mp4-bytes").unwrap();
    std::fs::write(
        prepared_dir.join(".generation"),
        serde_json::to_vec(&prev_gen).unwrap(),
    )
    .unwrap();
    std::fs::write(
        prepared_dir.join("summary.json"),
        serde_json::to_vec(&json!({
            "duration": 1.0,
            "warnings": [],
            "model_frames": 20,
            "videos": {
                "front": {"codec": "hevc", "frames": 20, "duration": 1.0, "width": 128, "height": 96, "start": 0.0}
            }
        }))
        .unwrap(),
    )
    .unwrap();

    // 1. R01 committed-resume with empty `meta.videos = {}` and `meta.videos.front = {}` MUST preserve raw!
    for (case_name, videos_val) in [
        ("empty_videos_obj", json!({})),
        ("empty_front_obj", json!({"front": {}})),
        ("missing_frames", json!({"front": {"codec": "hevc"}})),
    ] {
        std::fs::write(rec_dir.join("fcamera.hevc"), raw_bytes).unwrap();
        std::fs::write(
            rec_dir.join("meta.json"),
            serde_json::to_vec(&json!({
                "id": rec_id,
                "name": rec_id,
                "status": "ready",
                "conversion_id": prev_gen,
                "decoder_version": "hars-v28-runtime-geometry",
                "videos": videos_val
            }))
            .unwrap(),
        )
        .unwrap();
        std::fs::write(
            rec_dir.join(".conversion.json"),
            serde_json::to_vec(&json!({
                "generation": prev_gen,
                "produced": {"fcamera.mp4": 16},
                "carried": [],
                "originals": ["fcamera.hevc"]
            }))
            .unwrap(),
        )
        .unwrap();
        let app = open(&root).await;
        assert!(
            rec_dir.join("fcamera.hevc").is_file(),
            "R01 ({case_name}): committed resume MUST NOT unlink raw original when meta.videos is incomplete"
        );
        assert_eq!(
            std::fs::read(rec_dir.join("fcamera.hevc")).unwrap(),
            raw_bytes
        );
        assert!(!rec_dir.join(".conversion.json").exists());
        drop(app);
    }

    // 2. NAS-target shadow abort: even though `prepared == staging` makes `installed == true`,
    // publish() must clean up staging + NAS target + journal AND restore ready + previous conversion_id!
    let ui1: std::net::SocketAddr = format!("127.0.0.1:{}", free_port()).parse().unwrap();
    let dev1: std::net::SocketAddr = format!("127.0.0.1:{}", free_port()).parse().unwrap();
    let mut srv_init = Command::new(BIN)
        .env("HARS_DATA", &root)
        .env("HARS_WEB", common::web())
        .env("HARS_BIND", ui1.to_string())
        .env("HARS_DEVICE_BIND", dev1.to_string())
        .env("HARS_INGRESS_ONLY", "0")
        .env("RV_ARCHIVE_ALLOW_ANY_PATH", "1")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    wait_health(ui1).await;
    let mut hdrs = common::csrf();
    hdrs.push(("content-type", "application/json".to_owned()));
    let (code, body) = http(
        ui1,
        "POST",
        "/api/settings/prepared",
        &hdrs,
        &serde_json::to_vec(&json!({"location": "nas", "path": nas_share})).unwrap(),
    )
    .await;
    assert_eq!(code, 200, "configure fake NAS prepared: {body}");
    assert_eq!(body["state"], "connected", "{body}");
    let _ = srv_init.kill();
    let _ = srv_init.wait();

    let shadow_gen = "22222222222222222222222222222222";
    let staging = rec_dir.join(format!(".convert-{shadow_gen}"));
    std::fs::create_dir_all(&staging).unwrap();
    std::fs::write(
        staging.join(".generation"),
        serde_json::to_vec(&shadow_gen).unwrap(),
    )
    .unwrap();
    std::fs::write(
        staging.join("summary.json"),
        serde_json::to_vec(&json!({
            "duration": 0.9,
            "warnings": [],
            "model_frames": 20,
            "videos": {
                "front": {
                    "codec": "hevc",
                    "frames": 18,
                    "duration": 0.9,
                    "trimmed": true,
                    "reversible": false
                }
            }
        }))
        .unwrap(),
    )
    .unwrap();
    std::fs::write(staging.join("fcamera.mp4"), b"new-trimmed-mp4").unwrap();
    // Simulate a leftover NAS target directory that must also be cleaned up on shadow abort.
    let nas_target_dir = nas_share
        .join(".roadviewer-prepared")
        .join(rec_id)
        .join(shadow_gen);
    std::fs::create_dir_all(&nas_target_dir).unwrap();
    std::fs::write(nas_target_dir.join("partial.tmp"), b"leftover").unwrap();
    std::fs::write(
        rec_dir.join("meta.json"),
        serde_json::to_vec(&json!({
            "id": rec_id,
            "name": rec_id,
            "status": "processing",
            "conversion_id": shadow_gen,
            "decoder_version": "hars-v27-previous",
            "videos": {
                "front": {"codec": "hevc", "frames": 20, "duration": 1.0}
            }
        }))
        .unwrap(),
    )
    .unwrap();
    std::fs::write(
        rec_dir.join(".conversion.json"),
        serde_json::to_vec(&json!({
            "generation": shadow_gen,
            "produced": {"fcamera.mp4": 15},
            "carried": [],
            "prepared_target": {
                "share": nas_share.to_string_lossy(),
                "generation": shadow_gen
            }
        }))
        .unwrap(),
    )
    .unwrap();

    let ui2: std::net::SocketAddr = format!("127.0.0.1:{}", free_port()).parse().unwrap();
    let dev2: std::net::SocketAddr = format!("127.0.0.1:{}", free_port()).parse().unwrap();
    let mut srv_rec = Command::new(BIN)
        .env("HARS_DATA", &root)
        .env("HARS_WEB", common::web())
        .env("HARS_BIND", ui2.to_string())
        .env("HARS_DEVICE_BIND", dev2.to_string())
        .env("HARS_INGRESS_ONLY", "0")
        .env("RV_ARCHIVE_ALLOW_ANY_PATH", "1")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    wait_health(ui2).await;
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
    let mut m: Value =
        serde_json::from_slice(&std::fs::read(rec_dir.join("meta.json")).unwrap()).unwrap();
    while tokio::time::Instant::now() < deadline && m["status"] != "ready" {
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        m = serde_json::from_slice(&std::fs::read(rec_dir.join("meta.json")).unwrap()).unwrap();
    }
    let _ = srv_rec.kill();
    let _ = srv_rec.wait();

    assert_eq!(
        m["status"], "ready",
        "NAS shadow abort must restore ready: {m}"
    );
    assert_eq!(
        m["conversion_id"], prev_gen,
        "shadow abort must restore previous prepared/.generation conversion_id: {m}"
    );
    assert_eq!(
        m["decoder_version"], "hars-v27-previous",
        "shadow abort must preserve previous decoder_version without false overwrite: {m}"
    );
    assert!(
        !staging.exists(),
        "NAS shadow abort must clean up staging directory"
    );
    assert!(
        !nas_target_dir.exists(),
        "NAS shadow abort must clean up NAS target directory"
    );
    assert!(
        !rec_dir.join(".conversion.json").exists(),
        "NAS shadow abort must clean up conversion journal"
    );
    assert_eq!(
        std::fs::read(rec_dir.join("fcamera.mp4")).unwrap(),
        b"stored-mp4-bytes",
        "stored MP4 must remain untouched"
    );
}
