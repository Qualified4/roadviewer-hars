use capnp::{message::Builder, serialize};
use roadviewer_hars::{car_capnp::car_state::GearShifter, log_capnp, logs, replay};
use serde_json::json;
use std::io::Write;

#[test]
fn streaming_zstd_reads_framed_events_and_scalar_defaults() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("rlog.zst");
    let mut compressed =
        zstd::stream::write::Encoder::new(std::fs::File::create(&path).unwrap(), 1).unwrap();
    for (stamp, speed) in [(1000000000, 0.0), (1010000000, 12.5)] {
        let mut msg = Builder::new_default();
        let mut event = msg.init_root::<log_capnp::event::Builder>();
        event.set_log_mono_time(stamp);
        event.set_valid(true);
        let mut state = event.init_car_state();
        state.set_v_ego(speed);
        state.set_a_ego(-1.);
        serialize::write_message(&mut compressed, &msg).unwrap();
    }
    compressed.finish().unwrap();
    let decoded = logs::decode(&path).unwrap();
    assert_eq!(decoded.counts["carState"], 2);
    assert_eq!(decoded.streams["carState"][0].value["vEgo"], 0.0);
    assert_eq!(decoded.streams["carState"][1].value["vEgo"], 12.5);
    assert_eq!(decoded.streams["carState"][0].value["gasPressed"], false);
}
#[test]
fn replay_records_drive_hud_changes_from_carrot_events() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("rlog.zst");
    let mut compressed =
        zstd::stream::write::Encoder::new(std::fs::File::create(&path).unwrap(), 1).unwrap();
    let mut emit = |stamp, valid, init: &dyn Fn(log_capnp::event::Builder<'_>)| {
        let mut msg = Builder::new_default();
        let mut event = msg.init_root::<log_capnp::event::Builder>();
        event.set_log_mono_time(stamp);
        event.set_valid(valid);
        init(event);
        serialize::write_message(&mut compressed, &msg).unwrap();
    };
    let stamp = |i: u64| 1_000_000_000 + i * 50_000_000;
    for i in 0..9 {
        emit(stamp(i), true, &|event| {
            let mut model = event.init_model_v2();
            model.set_frame_id(i as u32);
            let mut position = model.reborrow().init_position();
            position.reborrow().init_x(0);
            position.init_y(0);
            model.reborrow().init_lane_lines(0);
            model.reborrow().init_lane_line_probs(0);
            model.reborrow().init_road_edges(0);
            model.init_road_edge_stds(0);
        });
    }
    for (i, valid, mode, gear, step, ev_active, ev_valid) in [
        (1, true, 1, GearShifter::Drive, 5, true, true),
        (2, true, 1, GearShifter::Drive, 5, true, true),
        (3, true, 2, GearShifter::Reverse, 0, false, true),
        (4, false, 3, GearShifter::Park, 1, true, true),
    ] {
        // The HUD uses the latest sample before each camera frame.
        emit(stamp(i) - 1_000_000, valid, &|event| {
            let mut plan = event.init_longitudinal_plan();
            plan.set_my_driving_mode(mode);
            plan.set_desired_distance(18.5);
        });
        emit(stamp(i) - 1_000_000, valid, &|event| {
            let mut state = event.init_car_state();
            state.set_gear_shifter(gear);
            state.set_gear_step(step);
            state.set_ev_mode_active(ev_active);
            state.set_ev_mode_valid(ev_valid);
        });
    }
    emit(stamp(5) - 1_000_000, true, &|event| {
        event.init_longitudinal_plan().set_my_driving_mode(4);
    });
    compressed.finish().unwrap();

    let decoded = logs::decode(&path).unwrap();
    assert_eq!(
        decoded.streams["longitudinalPlan"][0].value["myDrivingMode"],
        1
    );
    let (frames, _) = replay::frames(&decoded, |_, _| {}).unwrap();
    let hud_fields = [
        "drivingMode",
        "gearShifter",
        "gearStep",
        "evModeActive",
        "evModeValid",
    ];
    let changes = frames
        .iter()
        .map(|frame| {
            hud_fields
                .iter()
                .filter_map(|&key| Some((key.to_owned(), frame.get(key)?.clone())))
                .collect::<serde_json::Map<_, _>>()
        })
        .collect::<Vec<_>>();
    assert_eq!(
        json!(changes),
        json!([
            {},
            {"drivingMode":1,"gearShifter":"drive","gearStep":5,"evModeActive":true,"evModeValid":true},
            {},
            {"drivingMode":2,"gearShifter":"reverse","gearStep":0,"evModeActive":false},
            {"drivingMode":0,"gearShifter":"unknown","evModeValid":false},
            {"drivingMode":4},
            {},
            {},
            {"drivingMode":0}
        ])
    );
    assert_eq!(frames[3]["gapTarget"], 18.5);
    assert!(frames[4]["gapTarget"].is_null());
}

#[test]
fn replay_extracts_fcw_from_plan_onroad_selfdrive_and_stock_and_builds_spans() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("rlog.zst");
    let mut compressed =
        zstd::stream::write::Encoder::new(std::fs::File::create(&path).unwrap(), 1).unwrap();
    let mut emit = |stamp, valid, init: &dyn Fn(log_capnp::event::Builder<'_>)| {
        let mut msg = Builder::new_default();
        let mut event = msg.init_root::<log_capnp::event::Builder>();
        event.set_log_mono_time(stamp);
        event.set_valid(valid);
        init(event);
        serialize::write_message(&mut compressed, &msg).unwrap();
    };
    let stamp = |i: u64| 1_000_000_000 + i * 50_000_000;
    for i in 0..15 {
        emit(stamp(i), true, &|event| {
            let mut model = event.init_model_v2();
            model.set_frame_id(i as u32);
            let mut position = model.reborrow().init_position();
            position.reborrow().init_x(0);
            position.init_y(0);
            model.reborrow().init_lane_lines(0);
            model.reborrow().init_lane_line_probs(0);
            model.reborrow().init_road_edges(0);
            model.init_road_edge_stds(0);
        });
    }
    // Span 1: frames 2..=4 via longitudinalPlan.fcw + onroadEvents + selfdriveState
    for i in 2..=4 {
        emit(stamp(i) - 1_000_000, true, &|event| {
            event.init_longitudinal_plan().set_fcw(true);
        });
        emit(stamp(i) - 1_000_000, true, &|event| {
            let mut sd = event.init_selfdrive_state();
            sd.set_alert_type("fcw/permanent");
            sd.set_alert_text1("브레이크!");
            sd.set_alert_text2("추돌 위험");
            sd.set_alert_status(log_capnp::selfdrive_state::AlertStatus::Critical);
        });
    }
    emit(stamp(2) - 1_000_000, true, &|event| {
        let mut list = event.init_onroad_events(1);
        list.reborrow()
            .get(0)
            .set_name(log_capnp::onroad_event::EventName::Fcw);
    });
    // Explicitly clear onroadEvents on frame 5
    emit(stamp(5) - 1_000_000, true, &|event| {
        event.init_onroad_events(0);
    });
    // Clear plan & selfdrive on frame 5
    emit(stamp(5) - 1_000_000, true, &|event| {
        event.init_longitudinal_plan().set_fcw(false);
    });
    emit(stamp(5) - 1_000_000, true, &|event| {
        let mut sd = event.init_selfdrive_state();
        sd.set_alert_type("");
    });
    // Span 2: frame 12 via carState.stockFcw only
    emit(stamp(12) - 1_000_000, true, &|event| {
        event.init_car_state().set_stock_fcw(true);
    });
    emit(stamp(13) - 1_000_000, true, &|event| {
        event.init_car_state().set_stock_fcw(false);
    });
    compressed.finish().unwrap();

    let decoded = logs::decode(&path).unwrap();
    assert_eq!(decoded.counts["onroadEvents"], 2);
    let (frames, _) = replay::frames(&decoded, |_, _| {}).unwrap();
    assert!(frames[0].get("fcw").is_none());
    assert!(frames[1].get("fcw").is_none());
    for (offset, frame) in frames[2..=4].iter().enumerate() {
        let i = offset + 2;
        assert_eq!(frame["fcw"], true, "frame {i} should be fcw active");
        assert_eq!(frame["fcwAlert"]["text1"], "브레이크!");
        assert_eq!(frame["fcwAlert"]["text2"], "추돌 위험");
        assert_eq!(frame["fcwAlert"]["type"], "fcw/permanent");
        assert_eq!(frame["fcwAlert"]["status"], "critical");
    }
    assert!(frames[5].get("fcw").is_none());
    assert_eq!(frames[12]["fcw"], true);
    assert_eq!(frames[12]["fcwSources"], json!(["carState"]));
    assert!(frames[13].get("fcw").is_none());

    let spans = replay::fcw_events(&frames);
    assert_eq!(spans.len(), 2);
    assert_eq!(spans[0]["start"], 0.1);
    assert_eq!(spans[0]["end"], 0.2);
    assert_eq!(spans[0]["ticks"], 3);
    assert_eq!(spans[0]["planTicks"], 3);
    assert_eq!(spans[0]["alertText1"], "브레이크!");
    assert_eq!(spans[0]["alertText2"], "추돌 위험");
    assert_eq!(spans[0]["alertType"], "fcw/permanent");
    assert_eq!(spans[0]["alertStatus"], "critical");
    assert_eq!(
        spans[0]["sources"],
        json!(["longitudinalPlan", "onroadEvents", "selfdriveState"])
    );
    assert_eq!(spans[1]["start"], 0.6);
    assert_eq!(spans[1]["end"], 0.6);
    assert_eq!(spans[1]["ticks"], 1);
    assert_eq!(spans[1]["sources"], json!(["carState"]));
}

#[test]
fn corrupt_and_truncated_logs_are_rejected() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("rlog.zst");
    std::fs::write(&path, b"not zstandard").unwrap();
    assert!(logs::decode(&path).is_err());
    let mut compressed =
        zstd::stream::write::Encoder::new(std::fs::File::create(&path).unwrap(), 1).unwrap();
    compressed.write_all(&[0u8; 7]).unwrap();
    compressed.finish().unwrap();
    assert!(logs::decode(&path).is_err());
}
#[test]
fn gzip_prepared_json_roundtrip() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("data.json.gz");
    let value = serde_json::json!({"route":"한글","frames":[{"t":0.0}],"buffer_boundary":"한글\"\\".repeat(20000)});
    logs::write_gzip(&path, &value).unwrap();
    assert_eq!(logs::read_gzip(&path).unwrap(), value);
    assert_eq!(&std::fs::read(path).unwrap()[4..8], &[0; 4]);
}

fn capnp_car_state(stamp: u64, speed: f32) -> Vec<u8> {
    let mut msg = Builder::new_default();
    let mut event = msg.init_root::<log_capnp::event::Builder>();
    event.set_log_mono_time(stamp);
    event.set_valid(true);
    event.init_car_state().set_v_ego(speed);
    let mut out = Vec::new();
    serialize::write_message(&mut out, &msg).unwrap();
    out
}

fn capnp_model_v2(stamp: u64, frame_id: u32) -> Vec<u8> {
    let mut msg = Builder::new_default();
    let mut event = msg.init_root::<log_capnp::event::Builder>();
    event.set_log_mono_time(stamp);
    event.set_valid(true);
    let mut m = event.init_model_v2();
    m.set_frame_id(frame_id);
    m.set_timestamp_eof(stamp);
    let mut pos = m.reborrow().init_position();
    pos.reborrow().init_x(0);
    pos.init_y(0);
    m.reborrow().init_lane_lines(0);
    m.reborrow().init_lane_line_probs(0);
    m.reborrow().init_road_edges(0);
    m.init_road_edge_stds(0);
    let mut out = Vec::new();
    serialize::write_message(&mut out, &msg).unwrap();
    out
}

fn capnp_filtered_sendcan(stamp: u64) -> Vec<u8> {
    let mut msg = Builder::new_default();
    let mut event = msg.init_root::<log_capnp::event::Builder>();
    event.set_log_mono_time(stamp);
    event.set_valid(true);
    let mut list = event.init_sendcan(1);
    let mut c = list.reborrow().get(0);
    c.set_address(0x999);
    c.set_src(0);
    c.set_dat(&[0u8; 8]);
    let mut out = Vec::new();
    serialize::write_message(&mut out, &msg).unwrap();
    out
}

fn capnp_unknown_event(stamp: u64) -> Vec<u8> {
    // Event with discriminant unset/out-of-range: write valid struct, patch union discriminant to 0x7fff.
    let mut msg = Builder::new_default();
    let mut event = msg.init_root::<log_capnp::event::Builder>();
    event.set_log_mono_time(stamp);
    event.set_valid(true);
    event.init_car_state().set_v_ego(1.0);
    let mut bytes = Vec::new();
    serialize::write_message(&mut bytes, &msg).unwrap();
    // Root struct pointer is at bytes[8..16]; struct data starts at bytes[16..].
    // In cereal Event, logMonoTime is u64 @0 (bytes 16..24), union tag is u16 at offset 8 (bytes 24..26).
    bytes[24] = 0xff;
    bytes[25] = 0x7f;
    bytes
}

fn zstd_compress(raw: &[u8], checksum: bool) -> Vec<u8> {
    let mut enc = zstd::stream::write::Encoder::new(Vec::new(), 1).unwrap();
    enc.include_checksum(checksum).unwrap();
    enc.write_all(raw).unwrap();
    enc.finish().unwrap()
}

#[test]
fn ac2_log_eof_classification_and_negative_controls() {
    assert_eq!(logs::LOG_LIMIT, 512 * 1024 * 1024);

    // 1. Empty valid zstd frame & 0-byte file: clean empty Decoded; replay::origin rejects.
    let empty_frame = zstd_compress(&[], true);
    let d_empty = logs::decode_reader(&empty_frame[..], logs::LOG_LIMIT).unwrap();
    assert!(d_empty.counts.is_empty());
    assert_eq!(d_empty.truncated, None);
    assert!(replay::origin(&d_empty).is_err());

    // 0-byte compressed file (not a zstd frame): 0 completed messages -> MUST FAIL.
    assert!(logs::decode_reader(&[][..], logs::LOG_LIMIT).is_err());

    let msg1 = capnp_car_state(1_000_000_000, 10.0);
    let msg2 = capnp_car_state(1_050_000_000, 15.5);

    // 2. First message truncated (1B, 7B header, and mid-body) -> MUST FAIL.
    for cut in [1usize, 7, 12, msg1.len() - 1] {
        let z = zstd_compress(&msg1[..cut], false);
        assert!(
            logs::decode_reader(&z[..], logs::LOG_LIMIT).is_err(),
            "first message cut={cut} must fail"
        );
    }

    // 3. Valid message + partial 1B and 7B header in clean zstd -> CapnpPrematureEof.
    for cut in [1usize, 7, 12, msg2.len() - 1] {
        let mut raw = msg1.clone();
        raw.extend_from_slice(&msg2[..cut]);
        let z = zstd_compress(&raw, false);
        let decoded = logs::decode_reader(&z[..], logs::LOG_LIMIT).unwrap();
        assert_eq!(decoded.counts["carState"], 1, "cut={cut}");
        assert_eq!(
            decoded.truncated,
            Some(logs::Truncation {
                kind: logs::TruncatedKind::CapnpPrematureEof,
                messages: 1,
            }),
            "cut={cut}"
        );
    }

    // 4. Multi-segment capnp table & body truncation after 1 valid message -> CapnpPrematureEof.
    // Header declaring 3 segments: segment_count - 1 = 2 (u32 LE), seg0_len = 2 (u32 LE).
    // Segment table needs 8 more bytes (seg1_len, seg2_len), then body needs (2+seg1+seg2)*8 bytes.
    let mut multi_table_cut = msg1.clone();
    multi_table_cut.extend_from_slice(&2u32.to_le_bytes()); // 3 segments
    multi_table_cut.extend_from_slice(&2u32.to_le_bytes()); // seg0 = 2 words
    multi_table_cut.extend_from_slice(&[0u8; 4]); // truncated inside extra segment table (needs 8B)
    let z = zstd_compress(&multi_table_cut, false);
    let d_multi_table = logs::decode_reader(&z[..], logs::LOG_LIMIT).unwrap();
    assert_eq!(d_multi_table.counts["carState"], 1);
    assert_eq!(
        d_multi_table.truncated,
        Some(logs::Truncation {
            kind: logs::TruncatedKind::CapnpPrematureEof,
            messages: 1,
        })
    );

    let mut multi_body_cut = msg1.clone();
    multi_body_cut.extend_from_slice(&2u32.to_le_bytes()); // 3 segments
    multi_body_cut.extend_from_slice(&2u32.to_le_bytes()); // seg0 = 2 words
    multi_body_cut.extend_from_slice(&2u32.to_le_bytes()); // seg1 = 2 words
    multi_body_cut.extend_from_slice(&2u32.to_le_bytes()); // seg2 = 2 words (table complete)
    multi_body_cut.extend_from_slice(&[0u8; 16]); // truncated body (needs 48B)
    let z = zstd_compress(&multi_body_cut, false);
    let d_multi_body = logs::decode_reader(&z[..], logs::LOG_LIMIT).unwrap();
    assert_eq!(d_multi_body.counts["carState"], 1);
    assert_eq!(
        d_multi_body.truncated,
        Some(logs::Truncation {
            kind: logs::TruncatedKind::CapnpPrematureEof,
            messages: 1,
        })
    );

    // 5. Unfinished zstd frame at message boundary (valid frame with checksum, drop last 2B footer).
    let mut two_msgs = msg1.clone();
    two_msgs.extend_from_slice(&msg2);
    let z_checksum = zstd_compress(&two_msgs, true);
    let z_no_footer = &z_checksum[..z_checksum.len() - 2];
    let d_zstd_eof = logs::decode_reader(z_no_footer, logs::LOG_LIMIT).unwrap();
    assert_eq!(d_zstd_eof.counts["carState"], 2);
    assert_eq!(
        d_zstd_eof.truncated,
        Some(logs::Truncation {
            kind: logs::TruncatedKind::ZstdIncompleteFrame,
            messages: 2,
        })
    );

    // 6. Valid 1st zstd frame + truncated 2nd zstd frame -> ZstdIncompleteFrame.
    let frame1 = zstd_compress(&msg1, true);
    let frame2 = zstd_compress(&msg2, true);
    let mut two_frames_cut = frame1.clone();
    two_frames_cut.extend_from_slice(&frame2[..frame2.len() - 2]);
    let d_second_cut = logs::decode_reader(&two_frames_cut[..], logs::LOG_LIMIT).unwrap();
    assert_eq!(d_second_cut.counts["carState"], 2);
    assert_eq!(
        d_second_cut.truncated,
        Some(logs::Truncation {
            kind: logs::TruncatedKind::ZstdIncompleteFrame,
            messages: 2,
        })
    );

    // 7. Negative controls that MUST FAIL:
    // 7a. Bad checksum byte in zstd footer
    let mut bad_checksum = z_checksum.clone();
    *bad_checksum.last_mut().unwrap() ^= 0xff;
    assert!(logs::decode_reader(&bad_checksum[..], logs::LOG_LIMIT).is_err());

    // 7b. Valid 1st frame + corrupt 2nd frame
    let mut corrupt_second = frame1.clone();
    corrupt_second.extend_from_slice(&[0xde, 0xad, 0xbe, 0xef, 0x01, 0x02]);
    assert!(logs::decode_reader(&corrupt_second[..], logs::LOG_LIMIT).is_err());

    // 7c. Invalid zstd magic
    assert!(logs::decode_reader(&b"NOT_ZSTD_MAGIC"[..], logs::LOG_LIMIT).is_err());

    // 7d. Capnp structural/size error after 1 valid message (InvalidNumberOfSegments >= 512)
    let mut bad_seg_count = msg1.clone();
    bad_seg_count.extend_from_slice(&600u32.to_le_bytes());
    bad_seg_count.extend_from_slice(&1u32.to_le_bytes());
    let z = zstd_compress(&bad_seg_count, false);
    assert!(logs::decode_reader(&z[..], logs::LOG_LIMIT).is_err());

    // 7e. Capnp MessageTooLarge (> traversal_limit_in_words) after 1 valid message
    let mut too_large_msg = msg1.clone();
    too_large_msg.extend_from_slice(&0u32.to_le_bytes()); // 1 segment
    too_large_msg.extend_from_slice(&(10_000_000u32).to_le_bytes()); // > 8M words
    let z = zstd_compress(&too_large_msg, false);
    assert!(logs::decode_reader(&z[..], logs::LOG_LIMIT).is_err());

    // 7f. Source Read errors (including UnexpectedEof & EIO from source!) MUST FAIL.
    struct FailingSource {
        data: Vec<u8>,
        pos: usize,
        kind: std::io::ErrorKind,
    }
    impl std::io::Read for FailingSource {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            if self.pos < self.data.len() {
                let n = buf.len().min(self.data.len() - self.pos);
                buf[..n].copy_from_slice(&self.data[self.pos..self.pos + n]);
                self.pos += n;
                Ok(n)
            } else {
                Err(std::io::Error::new(self.kind, "simulated source error"))
            }
        }
    }
    for kind in [
        std::io::ErrorKind::UnexpectedEof,
        std::io::ErrorKind::Other,
    ] {
        let reader = FailingSource {
            data: z_no_footer.to_vec(),
            pos: 0,
            kind,
        };
        assert!(
            logs::decode_reader(reader, logs::LOG_LIMIT).is_err(),
            "source error {kind:?} must fail"
        );
    }

    // 7g. EINTR from source is retried transparently and does NOT taint recovery or clean decode.
    struct IntrSource {
        data: Vec<u8>,
        pos: usize,
        interrupted: bool,
    }
    impl std::io::Read for IntrSource {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            if !self.interrupted {
                self.interrupted = true;
                return Err(std::io::Error::new(
                    std::io::ErrorKind::Interrupted,
                    "EINTR",
                ));
            }
            let n = buf.len().min(self.data.len() - self.pos);
            buf[..n].copy_from_slice(&self.data[self.pos..self.pos + n]);
            self.pos += n;
            Ok(n)
        }
    }
    let d_intr_clean = logs::decode_reader(
        IntrSource {
            data: z_checksum.clone(),
            pos: 0,
            interrupted: false,
        },
        logs::LOG_LIMIT,
    )
    .unwrap();
    assert_eq!(d_intr_clean.counts["carState"], 2);
    assert_eq!(d_intr_clean.truncated, None);

    let d_intr_trunc = logs::decode_reader(
        IntrSource {
            data: z_no_footer.to_vec(),
            pos: 0,
            interrupted: false,
        },
        logs::LOG_LIMIT,
    )
    .unwrap();
    assert_eq!(d_intr_trunc.counts["carState"], 2);
    assert_eq!(
        d_intr_trunc.truncated,
        Some(logs::Truncation {
            kind: logs::TruncatedKind::ZstdIncompleteFrame,
            messages: 2,
        })
    );

    // 8. Small injected limit: exact limit succeeds, limit + 1 fails!
    let exact_limit = two_msgs.len() as u64;
    let d_exact = logs::decode_reader(&z_checksum[..], exact_limit).unwrap();
    assert_eq!(d_exact.counts["carState"], 2);
    assert_eq!(d_exact.truncated, None);
    assert!(logs::decode_reader(&z_checksum[..], exact_limit - 1).is_err());

    let mut limit_plus_one = two_msgs.clone();
    limit_plus_one.push(0);
    let z_over = zstd_compress(&limit_plus_one, false);
    assert!(logs::decode_reader(&z_over[..], exact_limit).is_err());

    // Exact limit with incomplete zstd footer (probe sees UnexpectedEof at exact limit) -> recovers!
    let d_exact_zstd_eof = logs::decode_reader(z_no_footer, exact_limit).unwrap();
    assert_eq!(d_exact_zstd_eof.counts["carState"], 2);
    assert_eq!(
        d_exact_zstd_eof.truncated,
        Some(logs::Truncation {
            kind: logs::TruncatedKind::ZstdIncompleteFrame,
            messages: 2,
        })
    );

    // 9. unknownEvent only + filtered sendcan only completed before truncation -> eligible!
    let mut unk_plus_partial = capnp_unknown_event(1_000_000_000);
    unk_plus_partial.extend_from_slice(&msg1[..5]);
    let d_unk =
        logs::decode_reader(&zstd_compress(&unk_plus_partial, false)[..], logs::LOG_LIMIT).unwrap();
    assert_eq!(d_unk.counts.get("unknownEvent"), Some(&1));
    assert_eq!(
        d_unk.truncated,
        Some(logs::Truncation {
            kind: logs::TruncatedKind::CapnpPrematureEof,
            messages: 1,
        })
    );
    assert!(replay::origin(&d_unk).is_err());

    let mut sc_plus_partial = capnp_filtered_sendcan(1_000_000_000);
    sc_plus_partial.extend_from_slice(&msg1[..5]);
    let d_sc =
        logs::decode_reader(&zstd_compress(&sc_plus_partial, false)[..], logs::LOG_LIMIT).unwrap();
    assert_eq!(d_sc.counts.get("sendcan"), Some(&1));
    assert!(!d_sc.streams.contains_key("sendcan"));
    assert_eq!(
        d_sc.truncated,
        Some(logs::Truncation {
            kind: logs::TruncatedKind::CapnpPrematureEof,
            messages: 1,
        })
    );
    assert!(replay::origin(&d_sc).is_err());
}

#[tokio::test]
async fn ac2_prepare_separates_clean_zstd_eof_capnp_eof_and_no_model_v2() {
    let temp = tempfile::tempdir().unwrap();
    let model1 = capnp_model_v2(10_000_000_000, 100);
    let model2 = capnp_model_v2(10_050_000_000, 101);
    let car = capnp_car_state(10_000_000_000, 5.0);

    // 0 modelV2 + valid carState + truncation -> prepare MUST FAIL.
    let mut no_model = car.clone();
    no_model.extend_from_slice(&car[..5]);
    let no_model_path = temp.path().join("no_model.zst");
    std::fs::write(&no_model_path, zstd_compress(&no_model, false)).unwrap();
    assert!(
        roadviewer_hars::convert::prepare(
            no_model_path,
            temp.path().join("out_no_model"),
            "no-model".into(),
            |_, _| {}
        )
        .await
        .is_err()
    );

    // Clean log with 2 modelV2 -> no truncation warning.
    let mut clean_raw = model1.clone();
    clean_raw.extend_from_slice(&model2);
    let clean_path = temp.path().join("clean.zst");
    std::fs::write(&clean_path, zstd_compress(&clean_raw, true)).unwrap();
    let clean_out = temp.path().join("out_clean");
    let clean_summary = roadviewer_hars::convert::prepare(
        clean_path,
        clean_out.clone(),
        "clean".into(),
        |_, _| {},
    )
    .await
    .unwrap();
    assert_eq!(clean_summary["model_frames"], 2);
    assert!(
        !clean_summary["warnings"]
            .as_array()
            .unwrap()
            .iter()
            .any(|w| w.as_str().unwrap_or("").contains("로그 파일 끝")),
        "clean log must not carry truncation warning: {}",
        clean_summary["warnings"]
    );

    // ZstdIncompleteFrame -> distinct Korean warning in both summary.json and data.json.gz.
    let z_full = zstd_compress(&clean_raw, true);
    let z_cut_path = temp.path().join("zstd_eof.zst");
    std::fs::write(&z_cut_path, &z_full[..z_full.len() - 2]).unwrap();
    let z_out = temp.path().join("out_zstd");
    let z_summary =
        roadviewer_hars::convert::prepare(z_cut_path, z_out.clone(), "zstd".into(), |_, _| {})
            .await
            .unwrap();
    assert_eq!(z_summary["model_frames"], 2);
    let z_warn = z_summary["warnings"][0].as_str().unwrap();
    assert!(z_warn.contains("압축 완료 전"), "{z_warn}");
    let z_data = logs::read_gzip(&z_out.join("data.json.gz")).unwrap();
    assert_eq!(z_data["warnings"][0].as_str(), Some(z_warn));

    // CapnpPrematureEof -> distinct Korean warning in both summary.json and data.json.gz.
    let mut capnp_cut = model1.clone();
    capnp_cut.extend_from_slice(&model2[..6]);
    let c_cut_path = temp.path().join("capnp_eof.zst");
    std::fs::write(&c_cut_path, zstd_compress(&capnp_cut, false)).unwrap();
    let c_out = temp.path().join("out_capnp");
    let c_summary =
        roadviewer_hars::convert::prepare(c_cut_path, c_out.clone(), "capnp".into(), |_, _| {})
            .await
            .unwrap();
    assert_eq!(c_summary["model_frames"], 1);
    let c_warn = c_summary["warnings"][0].as_str().unwrap();
    assert!(c_warn.contains("미완성 메시지"), "{c_warn}");
    assert_ne!(z_warn, c_warn);
    let c_data = logs::read_gzip(&c_out.join("data.json.gz")).unwrap();
    assert_eq!(c_data["warnings"][0].as_str(), Some(c_warn));
}
