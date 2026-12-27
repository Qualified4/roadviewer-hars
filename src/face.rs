//! 20 Hz inputs of the mici robot face (`web/mici-face.js`), sampled from the rlog.
//!
//! Field names and meanings are those of `openpilot_mici_face::Signals`. Each 50 ms sample holds the
//! newest message of every stream at that time, as the device's UI sees them. Only the values that
//! changed since the previous sample are stored.
use crate::{
    logs::{Decoded, Sample},
    replay::{View, r},
    telemetry::nested,
};
use serde_json::{Map, Value, json};
use std::{collections::HashMap, sync::LazyLock};

const HZ: u64 = 20;
const STEP_NS: u64 = 1_000_000_000 / HZ;
/// How early a slow stream's first message may stand in for the time before it.
const LEADING_NS: u64 = 2_000_000_000;
const PASS_SLOTS: usize = 8;

static NO_PASS: LazyLock<Value> = LazyLock::new(
    || json!({"valid":false,"track_id":0,"side":0,"d_rel":0,"y_rel":0,"v_rel":0,"v_lat":0,"from_radar_state":false}),
);

pub struct FaceSignals {
    start_ns: u64,
    /// The first sample in full, then the changed fields of each later one.
    samples: Vec<Value>,
}

impl FaceSignals {
    /// `origin` is the log clock, in seconds, at replay time zero.
    pub fn replay(self, origin: f64) -> Value {
        let mono = self.start_ns as f64 / 1e9;
        json!({"hz":HZ,"mono":r(mono, 6),"t":r(mono - origin, 6),"samples":self.samples})
    }
}

fn num(v: &Value) -> Option<f64> {
    v.as_f64().filter(|v| v.is_finite())
}
fn number(v: &Value, default: f64, digits: usize) -> Value {
    json!(num(v).map_or(default, |v| r(v, digits)))
}
fn int(v: &Value) -> i64 {
    v.as_i64().unwrap_or(0)
}
fn list(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or(&[])
}

/// A car in the next lane, near and passing us.
fn passing(p: &Value, lateral: &str) -> bool {
    let within = |key: &str, lo: f64, hi: f64| num(&p[key]).is_some_and(|v| (lo..=hi).contains(&v));
    within("dRel", 0.5, 28.)
        && num(&p["yRel"]).is_some_and(|y| (1.6..=4.8).contains(&y.abs()))
        && within("vRel", 2.5, f64::MAX)
        && within(lateral, -1.8, 1.8)
}

/// Keeps the few passing cars of one `liveTracks` message as `passing`, and drops the fields read only
/// to find them: a minute holds tens of thousands of display points.
pub(crate) fn reduce_tracks(value: &mut Value) {
    let Some(tracks) = value.as_object_mut() else {
        return;
    };
    let failed = tracks
        .remove("errors")
        .is_some_and(|e| e.as_object().is_some_and(|e| e.values().any(|v| v == true)));
    let supported = tracks.remove("hasDisplayData") == Some(json!(true));
    let display = tracks.remove("displayPoints").unwrap_or_default();
    let points = if supported && !list(&display).is_empty() {
        &display
    } else {
        tracks.get("points").unwrap_or(&Value::Null)
    };
    let found: Vec<Value> = list(points)
        .iter()
        .filter(|p| !failed && p["measured"] == true && passing(p, "yvRel"))
        .cloned()
        .collect();
    for point in tracks
        .get_mut("points")
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
    {
        if let Some(point) = point.as_object_mut() {
            point.remove("yvRel");
        }
    }
    if !found.is_empty() {
        tracks.insert("passing".into(), Value::Array(found));
    }
}

/// One stream read forwards in time.
struct Topic<'a> {
    rows: &'a [&'a Sample],
    seen: usize,
    /// A message older than this has stopped coming (ten periods).
    alive_ns: u64,
}

impl<'a> Topic<'a> {
    fn new(view: &'a View<'a>, name: &str, hz: u64) -> Self {
        Self {
            rows: view.rows(name),
            seen: 0,
            alive_ns: 10_000_000_000 / hz,
        }
    }
    fn advance(&mut self, now: u64) {
        while self.rows.get(self.seen).is_some_and(|r| r.stamp <= now) {
            self.seen += 1;
        }
    }
    fn last(&self) -> Option<&'a Sample> {
        self.rows.get(self.seen.checked_sub(1)?).copied()
    }
    fn value(&self) -> Option<&'a Value> {
        self.last().map(|row| &row.value)
    }
    /// The state held when the log starts is only known once its first message comes.
    fn leading(&self, now: u64) -> Option<&'a Value> {
        self.value().or_else(|| {
            let first = self.rows.first()?;
            (first.stamp - now <= LEADING_NS).then_some(&first.value)
        })
    }
    fn fresh(&self, now: u64) -> Option<&'a Sample> {
        self.last()
            .filter(|row| row.valid && now - row.stamp <= self.alive_ns)
    }
    fn fresh_with(&self, now: u64, car: &Topic<'_>, skew_ns: u64) -> Option<&'a Sample> {
        self.fresh(now).filter(|row| {
            car.last()
                .is_none_or(|c| c.stamp.abs_diff(row.stamp) <= skew_ns)
        })
    }
}

const DEVICE: u32 = 1 << 5;
const NO_ENTRY: u32 = 1 << 19;

/// (`events`, `device_reason`, `no_entry_reason`).
fn events(active: &Value) -> (u32, u8, u8) {
    let (mut bits, mut device, mut refusal) = (0, 0, 0);
    for event in list(active) {
        let no_entry = event["noEntry"] == true;
        bits |= match event["name"].as_str().unwrap_or("") {
            "fcw" | "stockFcw" => 1,
            "aeb" | "stockAeb" => 1 << 1,
            "impactDetected" => 1 << 2,
            "steerSaturated" => 1 << 3,
            "calibrationInvalid" => 1 << 4,
            name @ ("overheat" | "outOfSpace" | "lowMemory" | "modeldLagging" | "jetlinkLost"
            | "cameraMalfunction") => {
                device = match name {
                    "overheat" => 0,
                    "outOfSpace" => 1,
                    "lowMemory" => 2,
                    "modeldLagging" => 3,
                    "jetlinkLost" => 4,
                    _ => 5,
                };
                DEVICE
            }
            "commIssue" | "commIssueAvgFreq" | "canError" | "controlsMismatch"
            | "processNotRunning" => 1 << 6,
            "gasPressedOverride" => 1 << 7,
            "steerOverride" => 1 << 8,
            "radarCutin" => 1 << 9,
            "laneChangeBlocked" => 1 << 10,
            "brakeHold" => 1 << 11 | u32::from(no_entry) << 20,
            "resumeRequired" => 1 << 12,
            "radarStationaryLead" => 1 << 13,
            "personalityChanged" => 1 << 14,
            "userBookmark" => 1 << 15,
            "driverUnresponsive1" | "driverUnresponsive2" | "driverUnresponsive3" => 1 << 16,
            "ldw" => 1 << 17,
            "updateRebootRequired" => 1 << 18,
            name if no_entry => {
                refusal = match name {
                    "doorOpen" => 0,
                    "seatbeltNotLatched" => 1,
                    "wrongGear" => 2,
                    "parkBrake" => 3,
                    "espDisabled" => 4,
                    "cruiseDisabled" => 5,
                    "belowEngageSpeed" => 6,
                    _ => 7,
                };
                NO_ENTRY
            }
            _ => 0,
        };
    }
    (bits, device, refusal)
}

/// A request to steer by hand, short of a critical one. Driver monitoring and the steering limit
/// ask for the wheel too, but have scenes of their own.
fn steer_required(ss: &Value) -> bool {
    let kind = ss["alertType"].as_str().unwrap_or("");
    ss["alertStatus"] != "critical"
        && ss["alertHudVisual"] == "steerRequired"
        && (ss["alertStatus"] == "userPrompt" || ss["alertSize"] == "full")
        && !kind.starts_with("driverDistracted")
        && !kind.starts_with("driverUnresponsive")
        && kind != "steerSaturated/warning"
}

/// `openpilot_mici_face::signals::resolve_valid_road_limit`: the posted limit, 0 unless it is confirmed.
fn valid_road_limit(man: &Value) -> i64 {
    let posted = |v: i64| (20..=140).contains(&v).then_some(v);
    let vehicle = (man["vehicleNaviActive"] == true)
        .then(|| posted(int(&man["vehicleNaviSpeed"])))
        .flatten();
    let road = int(&man["nRoadLimitSpeed"]);
    let owner_fresh = man["naviOwner"].as_str().unwrap_or("").is_empty()
        || (0..=5000).contains(&int(&man["naviOwnerAgeMs"]));
    let camera = int(&man["xSpdLimit"]);
    let camera_mixed =
        int(&man["xSpdType"]) >= 0 && int(&man["xSpdDist"]) > 0 && camera > 0 && camera == road;
    let external = (int(&man["activeCarrot"]) >= 2 && owner_fresh && !camera_mixed)
        .then(|| posted(road))
        .flatten();
    vehicle.max(external).unwrap_or(0)
}

fn seat_gaze(seat: &Value) -> Value {
    let pair = |key: &str, i: usize| {
        let values = list(&seat[key]);
        number(
            if values.len() >= 2 {
                &values[i]
            } else {
                &Value::Null
            },
            9.9,
            3,
        )
    };
    json!({"face_prob":number(&seat["faceProb"],0.,3),"pitch":pair("faceOrientation",0),"yaw":pair("faceOrientation",1),"pitch_std":pair("faceOrientationStd",0),"yaw_std":pair("faceOrientationStd",1)})
}

/// How long green stays up after the change, also when the car already moves.
const GREEN_NS: u64 = 2_500_000_000;

/// `LightStop` of openpilot's `mici/onroad/face/signals.rs`: the planner's own stop for a traffic
/// light, from the first braking frame until green has been shown. Its `xState` drops the stop in the
/// same frame that it releases on green, so green needs the memory.
#[derive(Clone, Copy, Default)]
enum LightStop {
    #[default]
    Off,
    Red,
    Green {
        since: u64,
    },
}

impl LightStop {
    /// `Signals::traffic` for one fresh plan, received at `now`: 1 while the planner stops for a light,
    /// 2 once it reads go.
    fn step(&mut self, plan: &Value, now: u64, standstill: bool, soft_hold: bool) -> i64 {
        // Plain integers in the log. xState: 2 E2eCruise, 3 E2eStop, 5 E2eStopped. trafficState: 1 red, 2 green.
        let (state, light) = (int(&plan["xState"]), int(&plan["trafficState"]));
        let stopping = matches!(state, 3 | 5);
        *self = match *self {
            // Soft hold and a stop distance set by hand report the same states without a light. trafficState
            // alone is the model's stop guess and is also red behind a stopped car.
            _ if stopping && light == 1 && !soft_hold => Self::Red,
            Self::Red if light == 2 && (stopping || state == 2) => Self::Green { since: now },
            Self::Red if stopping => Self::Red,
            Self::Green { since }
                if light != 1
                    && (now - since < GREEN_NS
                        || (light == 2 && (stopping || (state == 2 && standstill)))) =>
            {
                Self::Green { since }
            }
            _ => Self::Off,
        };
        match self {
            Self::Off => 0,
            Self::Red => 1,
            Self::Green { .. } => 2,
        }
    }
}

/// Track ids only tell cars apart. Small stand-ins survive JavaScript's 53-bit integers.
#[derive(Default)]
struct TrackIds(HashMap<u64, usize>);
impl TrackIds {
    fn small(&mut self, id: u64) -> usize {
        let next = self.0.len() + 1;
        *self.0.entry(id).or_insert(next)
    }
}

fn push_pass(slots: &mut Vec<Value>, id: usize, side: i8, p: &Value, lateral: &str, radar: bool) {
    let taken = slots
        .iter()
        .any(|slot| slot["track_id"] == id && slot["side"] == side);
    if !taken && slots.len() < PASS_SLOTS {
        slots.push(json!({"valid":true,"track_id":id,"side":side,"d_rel":number(&p["dRel"],0.,2),"y_rel":number(&p["yRel"],0.,2),"v_rel":number(&p["vRel"],0.,2),"v_lat":number(&p[lateral],0.,2),"from_radar_state":radar}));
    }
}

/// `None` when the log has no car messages to drive the face.
pub fn signals(decoded: &Decoded) -> Option<FaceSignals> {
    let _profile = crate::profile::Scope::new("face_signals");
    let view = View::new(&decoded.streams);
    let topic = |name: &str, hz: u64| Topic::new(&view, name, hz);
    let mut car = topic("carState", 100);
    let first_ns = car.rows.first()?.stamp;
    let end_ns = car.rows.last()?.stamp;
    let mut control = topic("carControl", 100);
    let mut selfdrive = topic("selfdriveState", 100);
    let mut radar = topic("radarState", 20);
    let mut tracks = topic("liveTracks", 20);
    let mut plan = topic("longitudinalPlan", 20);
    let mut model = topic("modelV2", 20);
    let mut calibration = topic("liveCalibration", 4);
    let mut man = topic("carrotMan", 1);
    let mut device = topic("deviceState", 2);
    let mut camera = topic("wideRoadCameraState", 20);
    let mut onroad = topic("onroadEvents", 1);
    let mut monitoring = topic("driverMonitoringState", 20);
    let mut driver = topic("driverStateV2", 20);
    let mut pose = topic("livePose", 20);

    // Streams start a few milliseconds apart. Sampling before they all have would read as openpilot
    // being switched on at the start of every log.
    let start_ns = [&control, &selfdrive, &plan, &monitoring, &man]
        .iter()
        .filter_map(|topic| topic.rows.first())
        .map(|row| row.stamp)
        .filter(|stamp| *stamp < first_ns + 1_000_000_000)
        .fold(first_ns, u64::max)
        .min(end_ns);

    let init = view.rows("initData").first().map(|row| &row.value);
    let param = |key: &str| {
        init.and_then(|v| nested(v, "params.entries"))
            .is_some_and(|entries| {
                list(entries)
                    .iter()
                    .any(|e| e["key"] == key && e["value"] == hex::encode("1"))
            })
    };
    // These were read once, when logging started. "Present but not up yet" was over moments later, so
    // only a settled state is shown: the face would say "preparing" for the whole drive.
    let (active, failed) = (param("UsbGpuActive"), param("UsbGpuStartupFailed"));
    let egpu = [
        ("egpu_present", param("UsbGpuPresent") && (active || failed)),
        ("egpu_loading", false),
        ("egpu_active", active),
        ("egpu_failed", failed),
    ];

    // Devices had a light observer until openpilot cb3b6745e. A log it left a color in shows that color,
    // as its device did.
    let light_observed = plan
        .rows
        .iter()
        .any(|row| int(&row.value["signalObservationColor"]) != 0);
    let mut light_stop = LightStop::default();

    let empty = Value::Null;
    let mut ids = TrackIds::default();
    let mut started_ns = None;
    let mut previous = Map::new();
    let mut samples = Vec::with_capacity(((end_ns - start_ns) / STEP_NS + 1) as usize);
    let mut now = start_ns;
    while now <= end_ns {
        for topic in [
            &mut car,
            &mut control,
            &mut selfdrive,
            &mut radar,
            &mut tracks,
            &mut plan,
            &mut model,
            &mut calibration,
            &mut man,
            &mut device,
            &mut camera,
            &mut onroad,
            &mut monitoring,
            &mut driver,
            &mut pose,
        ] {
            topic.advance(now);
        }
        let mut s = Map::new();
        let mut set = |key: &str, value: Value| {
            s.insert(key.into(), value);
        };

        let cs = car.value().unwrap_or(&empty);
        let car_fresh = car.fresh(now).is_some() && cs["canValid"] == true;
        let standstill = cs["standstill"] == true;
        set("car_seen", json!(car.value().is_some()));
        set("car_fresh", json!(car_fresh));
        set(
            "gear",
            json!(match cs["gearShifter"].as_str() {
                Some("park") => "Park",
                Some("drive" | "sport" | "low" | "eco") => "Drive",
                Some("neutral") => "Neutral",
                Some("reverse") => "Reverse",
                _ => "Other",
            }),
        );
        set("standstill", json!(standstill));
        for (key, field) in [
            ("brake_hold", "brakeHoldActive"),
            ("left_blinker", "leftBlinker"),
            ("right_blinker", "rightBlinker"),
            ("left_blindspot", "leftBlindspot"),
            ("right_blindspot", "rightBlindspot"),
            ("navi_tunnel", "naviTunnel"),
        ] {
            set(key, json!(cs[field] == true));
        }
        for (key, field, digits) in [
            ("v_ego", "vEgo", 3),
            ("v_ego_cluster", "vEgoCluster", 3),
            ("a_ego", "aEgo", 3),
            ("steering_deg", "steeringAngleDeg", 1),
            ("v_cruise", "vCruiseCluster", 1),
            ("set_kph", "vCruise", 1),
            ("bump_distance", "speedBumpDistance", 1),
        ] {
            set(key, number(&cs[field], 0., digits));
        }
        set("parking_proximity", json!(int(&cs["parkingProximity"])));
        set("parking_zones", json!(int(&cs["parkingZones"])));
        set(
            "navi_route",
            json!(if car_fresh {
                int(&cs["vehicleNaviRoute"])
            } else {
                0
            }),
        );
        set("navi_toll", json!(car_fresh && cs["naviToll"] == true));
        set(
            "yaw_rate",
            json!(
                num(&cs["yawRate"])
                    .filter(|_| car_fresh)
                    .map(|yaw| r(yaw, 4))
            ),
        );
        let distance = num(&cs["speedLimitDistance"]);
        let section = cs["vehicleNaviSectionActive"] == true;
        let limit = num(&cs["speedLimit"]).filter(|v| {
            car_fresh
                && distance.is_some_and(|d| d > 0.)
                && (10.0..=200.0).contains(v)
                && v.fract() == 0.
        });
        set("camera_limit", json!(limit.unwrap_or(0.) as i32));
        let section_active = car_fresh && section;
        set("section_active", json!(section_active));
        let section_hold = section_active && distance.is_some_and(|d| d <= 1.);
        set("section_hold", json!(section_hold));
        set(
            "navi_posted",
            json!(num(&cs["vehicleNaviSpeed"]).unwrap_or(0.) as i32),
        );
        set(
            "navi_bare",
            json!(
                cs["schoolZoneActive"] == true
                    || section && !list(&cs["vehicleNaviCameraPoints"]).is_empty()
            ),
        );

        let ss = selfdrive.value().unwrap_or(&empty);
        set("enabled", json!(ss["enabled"] == true));
        set("engageable", json!(ss["engageable"] == true));
        set("critical", json!(ss["alertStatus"] == "critical"));
        set("refuse_sound", json!(ss["alertSound"] == "refuse"));
        set(
            "personality",
            json!(match ss["personality"].as_str() {
                Some("aggressive") => 0,
                Some("relaxed") => 2,
                _ => 1,
            }),
        );
        let cc = control.value().unwrap_or(&empty);
        set("lat_active", json!(cc["latActive"] == true));
        set("long_active", json!(cc["longActive"] == true));

        let lead = radar
            .fresh(now)
            .map(|row| &row.value["leadOne"])
            .filter(|lead| num(&lead["dRel"]).is_some() && num(&lead["vRel"]).is_some());
        let shown = lead.unwrap_or(&empty);
        set("radar_frame", json!(lead.map(|_| radar.seen)));
        set("lead", json!(shown["status"] == true));
        set("lead_d", number(&shown["dRel"], 0., 2));
        set("lead_v", number(&shown["vRel"], 0., 2));
        set(
            "lead_track",
            json!(shown["radarTrackId"].as_i64().unwrap_or(-1)),
        );

        let mut pass = Vec::new();
        if let Some(row) = radar.fresh_with(now, &car, 500_000_000) {
            for (side, key) in [(-1_i8, "leadsLeft"), (1, "leadsRight")] {
                for p in list(&row.value[key]) {
                    let track = p["radarTrackId"].as_i64().unwrap_or(-1);
                    if p["status"] == true
                        && (p["radar"] == true || track >= 0)
                        && passing(p, "vLat")
                    {
                        let id = u64::try_from(track).unwrap_or(1 << 63 | u64::from(side > 0));
                        push_pass(&mut pass, ids.small(id), side, p, "vLat", true);
                    }
                }
            }
        }
        if let Some(row) = tracks.fresh_with(now, &car, 500_000_000) {
            for p in list(&row.value["passing"]) {
                let side = if num(&p["yRel"]).is_some_and(|y| y > 0.) {
                    -1
                } else {
                    1
                };
                let id = ids.small(p["trackId"].as_u64().unwrap_or(0));
                push_pass(&mut pass, id, side, p, "yvRel", false);
            }
        }
        pass.resize(PASS_SLOTS, NO_PASS.clone());
        set("pass_obs", Value::Array(pass));

        let lp = plan.value().unwrap_or(&empty);
        set("fcw", json!(lp["fcw"] == true));
        set(
            "drive_mode",
            json!(match int(&lp["myDrivingMode"]) {
                1 => "Eco",
                2 => "Safe",
                4 => "High",
                _ => "Normal",
            }),
        );
        let trusted_plan = plan
            .fresh(now)
            .filter(|_| car_fresh && lp["signalDetectionSuspended"] != true);
        set(
            "traffic",
            json!(match trusted_plan {
                None => {
                    light_stop = LightStop::Off;
                    0
                }
                Some(_) if light_observed => match int(&lp["signalObservationColor"]) {
                    color @ (1 | 2) if standstill => color,
                    _ => 0,
                },
                Some(row) => {
                    light_stop.step(lp, row.stamp, standstill, int(&cs["softHoldActive"]) > 0)
                }
            }),
        );
        set(
            "lane_change",
            json!(matches!(
                model
                    .value()
                    .and_then(|m| m["meta"]["laneChangeState"].as_str()),
                Some("laneChangeStarting" | "laneChangeFinishing")
            )),
        );

        let cal = calibration.leading(now).unwrap_or(&empty);
        set(
            "calibration",
            json!(match cal["calStatus"].as_str() {
                Some("uncalibrated") => "Uncalibrated",
                Some("recalibrating") => "Recalibrating",
                Some("invalid") => "Invalid",
                _ => "Calibrated",
            }),
        );
        set("cal_perc", number(&cal["calPerc"], 100., 0));

        let dm = monitoring.value().unwrap_or(&empty);
        let vision = &dm["visionPolicyState"];
        let by_vision = dm["activePolicy"] != "wheeltouch";
        set(
            "dm_level",
            json!(match dm["alertLevel"].as_str() {
                Some("one") => 1,
                Some("two") => 2,
                Some("three") => 3,
                _ => 0,
            }),
        );
        set("dm_vision", json!(by_vision));
        set("face_detected", json!(vision["faceDetected"] != false));
        set("pose_yaw", number(&vision["pose"]["yaw"], 0., 3));
        set("pose_pitch", number(&vision["pose"]["pitch"], 0., 3));
        let distracted = &vision["distractedTypes"];
        set(
            "dm_pose",
            json!(distracted["pose"] == true || distracted["eye"] == true),
        );
        set("dm_phone", json!(distracted["phone"] == true));
        let policy = if by_vision {
            vision
        } else {
            &dm["wheeltouchPolicyState"]
        };
        set("awareness", number(&policy["awarenessPercent"], 100., 0));
        set("lockout", json!(dm["lockout"] == true));
        set(
            "lockout_recovery",
            number(&dm["lockoutRecoveryPercent"], 100., 0),
        );
        let gaze = driver.fresh_with(now, &car, 500_000_000).map(|r| &r.value);
        let seats = gaze.unwrap_or(&empty);
        let (near, far) = if dm["isRHD"] == true {
            ("rightDriverData", "leftDriverData")
        } else {
            ("leftDriverData", "rightDriverData")
        };
        set("dm_gaze_fresh", json!(gaze.is_some()));
        set("dm_driver_gaze", seat_gaze(&seats[near]));
        set("dm_passenger_gaze", seat_gaze(&seats[far]));

        let pose_row = pose.fresh_with(now, &car, 500_000_000);
        set(
            "pose_yaw_rate",
            json!(pose_row.and_then(|row| {
                let gyro = &row.value["angularVelocityDevice"];
                (gyro["valid"] == true).then_some(())?;
                Some(r(num(&gyro["z"])?, 4))
            })),
        );
        set(
            "live_pose",
            json!(
                pose_row.and_then(|row| {
                    let acc = &row.value["accelerationDevice"];
                    let gyro = &row.value["angularVelocityDevice"];
                    (acc["valid"] == true && gyro["valid"] == true).then_some(())?;
                    Some(json!({"mono_ns":row.stamp,"acc_z":r(num(&acc["z"])?,3),"gyro_y":r(num(&gyro["y"])?,4)}))
                })
            ),
        );

        // carrotMan has no fixed rate: five seconds behind the car makes it stale.
        let cm = man.last();
        let cm_fresh = cm.filter(|row| {
            row.valid
                && car
                    .last()
                    .is_none_or(|c| c.stamp.abs_diff(row.stamp) <= 5_000_000_000)
        });
        let cmv = cm.map_or(&empty, |row| &row.value);
        let source = match cmv["desiredSource"].as_str() {
            // The HDA target stays unchanged even when school speed control is off.
            Some("hda") if car_fresh && cs["schoolZoneActive"] == true && !section_hold => "School",
            Some("hda" | "hda_section") => "Hda",
            Some("atc") => "Atc",
            Some("vturn") => "Vturn",
            Some("hda_bump") => "Bump",
            Some("school") => "School",
            _ => "None",
        };
        let atc = cmv["atcType"].as_str().unwrap_or("");
        set("source", json!(source));
        set("desired_speed", json!(int(&cmv["desiredSpeed"])));
        set("navi_target", json!(int(&cmv["vehicleNaviSpeed"])));
        set("road_limit", json!(int(&cmv["nRoadLimitSpeed"])));
        set(
            "turn_dir",
            json!(match int(&cmv["xTurnInfo"]) {
                1 => -1,
                2 => 1,
                _ if atc.ends_with("left") => -1,
                _ if atc.ends_with("right") => 1,
                _ => 0,
            }),
        );
        set("turn_dist", json!(int(&cmv["xDistToTurn"])));
        set("vturn_speed", json!(int(&cmv["vTurnSpeed"])));
        set(
            "atc_active",
            json!(matches!(
                atc,
                "atc left" | "atc right" | "turn left" | "turn right"
            )),
        );
        set(
            "bump_guided_ns",
            json!(cm_fresh.filter(|_| source == "Bump").map(|row| row.stamp)),
        );
        set(
            "valid_road_limit_kph",
            json!(cm_fresh.map_or(0, |row| valid_road_limit(&row.value))),
        );

        let ds = device.leading(now).unwrap_or(&empty);
        let started = ds["started"] == true;
        started_ns = started.then(|| {
            ds["startedMonoTime"]
                .as_u64()
                .filter(|v| *v > 0)
                .or(started_ns)
                .unwrap_or(now)
        });
        set("started", json!(started));
        set(
            "steer_required",
            json!(selfdrive.last().is_some_and(|row| {
                started_ns.is_some_and(|start| row.stamp >= start) && steer_required(&row.value)
            })),
        );
        set(
            "started_time",
            json!(r(started_ns.unwrap_or(0) as f64 / 1e9, 3)),
        );
        set(
            "wifi",
            json!(
                match (ds["networkType"].as_str(), ds["networkStrength"].as_str()) {
                    (Some("wifi"), Some("poor")) => "Weak",
                    (Some("wifi"), _) => "Linked",
                    (Some("none"), _) => "Searching",
                    _ => "Hidden",
                }
            ),
        );
        set(
            "light_sensor",
            json!(
                camera
                    .fresh(now)
                    .and_then(|row| num(&row.value["exposureValPercent"]))
                    .map_or(-1., |v| r((100. - v).max(0.), 0))
            ),
        );
        let (bits, device_reason, refusal) = events(onroad.value().unwrap_or(&empty));
        set("events", json!(bits));
        set("device_reason", json!(device_reason));
        set("no_entry_reason", json!(refusal));
        for (key, on) in egpu {
            set(key, json!(on));
        }

        samples.push(Value::Object(if samples.is_empty() {
            s.clone()
        } else {
            s.iter()
                .filter(|(key, value)| previous.get(*key) != Some(*value))
                .map(|(key, value)| (key.clone(), value.clone()))
                .collect()
        }));
        previous = s;
        now += STEP_NS;
    }
    Some(FaceSignals { start_ns, samples })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{car_capnp::car_state::GearShifter, log_capnp, logs};
    use capnp::{message::Builder, serialize};

    const START: u64 = 5_000_000_000;
    type Emit<'a> = dyn FnMut(u64, &dyn Fn(log_capnp::event::Builder<'_>)) + 'a;

    fn log(build: impl FnOnce(&mut Emit<'_>)) -> Decoded {
        let mut bytes = zstd::stream::write::Encoder::new(Vec::new(), 1).unwrap();
        build(&mut |stamp, init| {
            let mut message = Builder::new_default();
            let mut event = message.init_root::<log_capnp::event::Builder>();
            event.set_log_mono_time(stamp);
            event.set_valid(true);
            init(event);
            serialize::write_message(&mut bytes, &message).unwrap();
        });
        let bytes = bytes.finish().unwrap();
        logs::decode_reader(bytes.as_slice(), logs::LOG_LIMIT).unwrap()
    }

    /// The samples as the browser unfolds them.
    fn unfold(face: FaceSignals) -> Vec<Map<String, Value>> {
        let replay = face.replay(START as f64 / 1e9);
        assert_eq!(replay["hz"], 20);
        let mut held = Map::new();
        list(&replay["samples"])
            .iter()
            .map(|changes| {
                held.extend(changes.as_object().unwrap().clone());
                held.clone()
            })
            .collect()
    }

    fn car_for(emit: &mut Emit<'_>, millis: u64) {
        for i in 0..=millis / 10 {
            emit(START + i * 10_000_000, &|event| {
                let mut car = event.init_car_state();
                car.set_can_valid(true);
                car.set_gear_shifter(GearShifter::Drive);
                car.set_v_ego(i as f32);
            });
        }
    }

    #[test]
    fn school_display_keeps_the_hda_target_and_respects_section_hold() {
        let decoded = log(|emit| {
            for (i, source) in ["hda", "hda_section", "hda", "hda", "hda", "school", "atc"]
                .iter()
                .enumerate()
            {
                let stamp = START + i as u64 * STEP_NS;
                emit(stamp, &|event| {
                    let mut car = event.init_car_state();
                    car.set_can_valid(i != 3);
                    car.set_school_zone_active(i != 4);
                    car.set_vehicle_navi_section_active(i == 2);
                    car.set_speed_limit_distance(1.);
                });
                emit(stamp, &|event| {
                    let mut man = event.init_carrot_man();
                    man.set_desired_source(*source);
                    man.set_desired_speed(53);
                });
            }
        });
        let frames = unfold(signals(&decoded).unwrap());
        assert_eq!(frames[0]["desired_speed"], 53);
        assert_eq!(frames[2]["section_hold"], true);
        assert_eq!(
            frames
                .iter()
                .map(|f| f["source"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["School", "Hda", "Hda", "Hda", "Hda", "School", "Atc"]
        );
    }

    #[test]
    fn a_section_stays_active_with_a_camera_ahead_and_needs_a_fresh_car() {
        // (section flag, canValid, camera distance) -> (`section_active`, `section_hold`)
        let cases = [
            ((true, true, 0.), (true, true)),
            ((true, true, 300.), (true, false)),
            ((true, false, 0.), (false, false)),
            ((false, true, 0.), (false, false)),
            ((false, true, 300.), (false, false)),
        ];
        let decoded = log(|emit| {
            for (i, ((section, can_valid, distance), _)) in cases.iter().enumerate() {
                emit(START + i as u64 * STEP_NS, &|event| {
                    let mut car = event.init_car_state();
                    car.set_can_valid(*can_valid);
                    car.set_vehicle_navi_section_active(*section);
                    car.set_speed_limit_distance(*distance);
                });
            }
        });
        let frames = unfold(signals(&decoded).unwrap());
        assert_eq!(frames.len(), cases.len());
        for (frame, (input, (active, hold))) in frames.iter().zip(&cases) {
            assert_eq!(frame["section_active"], *active, "{input:?}");
            assert_eq!(frame["section_hold"], *hold, "{input:?}");
        }
    }

    #[test]
    fn only_a_manual_takeover_request_asks_for_the_wheel() {
        use crate::car_capnp::car_control::h_u_d_control::VisualAlert::{self, SteerRequired};
        use log_capnp::selfdrive_state::{
            AlertSize::{self, Full, Mid},
            AlertStatus::{self, Critical, Normal, UserPrompt},
        };
        const SOFT: &str = "locationdTemporaryError/softDisable";
        type Alert = (AlertStatus, AlertSize, VisualAlert, &'static str);
        let cases: [(Alert, bool); 9] = [
            ((UserPrompt, Mid, SteerRequired, SOFT), true),
            ((Normal, Full, SteerRequired, SOFT), true),
            ((Critical, Full, SteerRequired, SOFT), false),
            ((Normal, Mid, SteerRequired, SOFT), false),
            ((UserPrompt, Full, VisualAlert::None, SOFT), false),
            (
                (
                    UserPrompt,
                    Mid,
                    SteerRequired,
                    "driverDistracted2/permanent",
                ),
                false,
            ),
            (
                (
                    UserPrompt,
                    Mid,
                    SteerRequired,
                    "driverUnresponsive2/permanent",
                ),
                false,
            ),
            (
                (UserPrompt, Mid, SteerRequired, "steerSaturated/warning"),
                false,
            ),
            (
                (UserPrompt, Mid, SteerRequired, "steerSaturated/other"),
                true,
            ),
        ];
        // (`deviceState.started`, `startedMonoTime`): an alert from before the drive is not shown.
        for (started, since, driving) in [
            (true, START, true),
            (true, START + 10 * STEP_NS, false),
            (false, 0, false),
        ] {
            let decoded = log(|emit| {
                emit(START, &|event| {
                    let mut device = event.init_device_state();
                    device.set_started(started);
                    device.set_started_mono_time(since);
                });
                for (i, ((status, size, visual, kind), _)) in cases.iter().enumerate() {
                    let stamp = START + i as u64 * STEP_NS;
                    emit(stamp, &|event| event.init_car_state().set_can_valid(true));
                    emit(stamp, &|event| {
                        let mut state = event.init_selfdrive_state();
                        state.set_alert_status(*status);
                        state.set_alert_size(*size);
                        state.set_alert_hud_visual(*visual);
                        state.set_alert_type(*kind);
                    });
                }
            });
            let frames = unfold(signals(&decoded).unwrap());
            assert_eq!(frames.len(), cases.len());
            for (frame, (alert, asked)) in frames.iter().zip(&cases) {
                let label = format!("{alert:?} started={started} since={since}");
                assert_eq!(frame["steer_required"], *asked && driving, "{label}");
                assert_eq!(frame["critical"], alert.0 == Critical, "{label}");
                assert_eq!(frame["dm_level"], 0, "{label}");
            }
        }
    }

    #[test]
    fn twenty_samples_a_second_map_the_log_fields() {
        let decoded = log(|emit| {
            car_for(emit, 1000);
            emit(START + 1_000_000, &|event| {
                let mut state = event.init_selfdrive_state();
                state.set_enabled(true);
                state.set_alert_status(log_capnp::selfdrive_state::AlertStatus::Critical);
                state.set_personality(log_capnp::LongitudinalPersonality::Relaxed);
            });
            emit(START + 1_000_000, &|event| {
                let mut vision = event
                    .init_driver_monitoring_state()
                    .init_vision_policy_state();
                vision.set_awareness_percent(100);
                vision.set_face_detected(true);
            });
            emit(START + 120_000_000, &|event| {
                let mut events = event.init_onroad_events(3);
                use log_capnp::onroad_event::EventName;
                events.reborrow().get(0).set_name(EventName::RadarCutin);
                events.reborrow().get(1).set_name(EventName::JetlinkLost);
                let mut refused = events.reborrow().get(2);
                refused.set_name(EventName::SeatbeltNotLatched);
                refused.set_no_entry(true);
            });
            emit(START + 120_000_000, &|event| {
                let mut dm = event.init_driver_monitoring_state();
                dm.set_alert_level(log_capnp::driver_monitoring_state::AlertLevel::Two);
                dm.set_active_policy(log_capnp::driver_monitoring_state::MonitoringPolicy::Vision);
                let mut vision = dm.init_vision_policy_state();
                vision.set_awareness_percent(40);
                vision.set_face_detected(true);
                vision.reborrow().init_distracted_types().set_eye(true);
                vision.init_pose().set_yaw(0.25);
            });
            emit(START + 120_000_000, &|event| {
                let mut seat = event.init_driver_state_v2().init_left_driver_data();
                seat.set_face_prob(0.5);
                seat.set_face_orientation(&[0.125, -0.25, 0.]).unwrap();
                seat.set_face_orientation_std(&[0.5, 0.75, 0.]).unwrap();
            });
            emit(START + 120_000_000, &|event| {
                let mut pose = event.init_live_pose();
                let mut acc = pose.reborrow().init_acceleration_device();
                acc.set_z(-9.5);
                acc.set_valid(true);
                let mut gyro = pose.init_angular_velocity_device();
                gyro.set_y(0.5);
                gyro.set_z(-0.125);
                gyro.set_valid(true);
            });
        });
        let samples = unfold(signals(&decoded).unwrap());
        // From the first selfdriveState, 1 ms in, to the last carState.
        assert_eq!(samples.len(), 20);
        let first = &samples[0];
        assert_eq!(first["car_fresh"], true);
        assert_eq!(first["enabled"], true);
        assert_eq!(first["critical"], true);
        assert_eq!(first["personality"], 2);
        assert_eq!(first["gear"], "Drive");
        assert_eq!(first["events"], 0);
        assert_eq!(first["live_pose"], Value::Null);
        assert_eq!(first["pass_obs"].as_array().unwrap().len(), PASS_SLOTS);

        assert_eq!(samples[2]["v_ego"], 10.0);
        let later = &samples[3];
        assert_eq!(later["v_ego"], 15.0);
        assert_eq!(later["events"], 1 << 9 | DEVICE | NO_ENTRY);
        assert_eq!(later["device_reason"], 4);
        assert_eq!(later["no_entry_reason"], 1);
        assert_eq!(later["dm_level"], 2);
        assert_eq!(later["awareness"], 40.0);
        assert_eq!(later["dm_pose"], true);
        assert_eq!(later["pose_yaw"], 0.25);
        assert_eq!(later["dm_gaze_fresh"], true);
        assert_eq!(
            later["dm_driver_gaze"],
            json!({"face_prob":0.5,"pitch":0.125,"yaw":-0.25,"pitch_std":0.5,"yaw_std":0.75})
        );
        assert_eq!(
            later["live_pose"],
            json!({"mono_ns":START + 120_000_000,"acc_z":-9.5,"gyro_y":0.5})
        );
        assert_eq!(first["pose_yaw_rate"], Value::Null);
        assert_eq!(later["pose_yaw_rate"], -0.125);
        // Ten missed periods later these no longer count; the last event list still does.
        let last = samples.last().unwrap();
        assert_eq!(last["pose_yaw_rate"], Value::Null);
        assert_eq!(last["live_pose"], Value::Null);
        assert_eq!(last["dm_gaze_fresh"], false);
        assert_eq!(last["events"], later["events"]);
    }

    #[test]
    fn a_passing_car_is_kept_and_the_other_points_stay_as_they_were() {
        let decoded = log(|emit| {
            car_for(emit, 200);
            emit(START, &|event| {
                let mut points = event.init_live_tracks().init_points(2);
                for (i, speed, id) in [(0, 5., u64::MAX - 1), (1, 0., 7)] {
                    let mut p = points.reborrow().get(i);
                    p.set_track_id(id);
                    p.set_d_rel(12.);
                    p.set_y_rel(-3.);
                    p.set_v_rel(speed);
                    p.set_measured(true);
                }
            });
        });
        let tracks = &decoded.streams["liveTracks"][0].value;
        assert_eq!(list(&tracks["points"]).len(), 2);
        assert_eq!(tracks["points"][0].get("yvRel"), None);
        assert_eq!(tracks.get("displayPoints"), None);
        let samples = unfold(signals(&decoded).unwrap());
        let pass = list(&samples[0]["pass_obs"]);
        assert_eq!(
            pass[0],
            json!({"valid":true,"track_id":1,"side":1,"d_rel":12.0,"y_rel":-3.0,"v_rel":5.0,"v_lat":0.0,"from_radar_state":false})
        );
        assert_eq!(pass[1], *NO_PASS);
    }

    #[test]
    fn an_egpu_still_starting_when_logging_began_is_not_reported() {
        for (active, shown) in [("0", false), ("1", true)] {
            let decoded = log(|emit| {
                emit(START, &|event| {
                    let mut entries = event.init_init_data().init_params().init_entries(2);
                    for (i, key, value) in [(0, "UsbGpuPresent", "1"), (1, "UsbGpuActive", active)]
                    {
                        let mut entry = entries.reborrow().get(i);
                        entry.set_key(key).unwrap();
                        entry.set_value(value.as_bytes()).unwrap();
                    }
                });
                car_for(emit, 100);
            });
            let samples = unfold(signals(&decoded).unwrap());
            assert_eq!(samples[0]["egpu_present"], shown);
            assert_eq!(samples[0]["egpu_active"], shown);
        }
    }

    #[test]
    fn an_old_log_without_the_driver_streams_keeps_neutral_values() {
        let decoded = log(|emit| car_for(emit, 200));
        let samples = unfold(signals(&decoded).unwrap());
        let first = &samples[0];
        assert_eq!(first["face_detected"], true);
        assert_eq!(first["awareness"], 100.0);
        assert_eq!(first["dm_gaze_fresh"], false);
        assert_eq!(first["light_sensor"], -1.0);
        assert_eq!(first["started"], false);
        assert_eq!(first["traffic"], 0);
        assert_eq!(first["parking_zones"], 0);
        assert_eq!(first["navi_route"], 0);
        assert_eq!(first["navi_toll"], false);
        assert_eq!(first["v_ego_cluster"], 0.0);
        assert_eq!(first["pose_yaw_rate"], Value::Null);

        let without_car =
            log(|emit| emit(START, &|event| event.init_car_control().set_enabled(true)));
        assert!(signals(&without_car).is_none());
    }

    #[test]
    fn cluster_speed_ultrasonic_zones_route_and_tollgate_reach_the_face() {
        let decoded = log(|emit| {
            for (i, can_valid) in [true, false].into_iter().enumerate() {
                emit(START + i as u64 * STEP_NS, &|event| {
                    let mut car = event.init_car_state();
                    car.set_can_valid(can_valid);
                    car.set_v_ego_cluster(13.5);
                    car.set_parking_zones(0b101 << 27 | 0b011);
                    car.set_vehicle_navi_route(2);
                    car.set_navi_toll(true);
                });
            }
        });
        let frames = unfold(signals(&decoded).unwrap());
        for (frame, route, toll) in [(&frames[0], 2, true), (&frames[1], 0, false)] {
            assert_eq!(frame["v_ego_cluster"], 13.5);
            assert_eq!(frame["parking_zones"], 0b101 << 27 | 0b011);
            assert_eq!(frame["navi_route"], route);
            assert_eq!(frame["navi_toll"], toll);
        }
    }

    /// One 50 ms frame of a car standing at a red light.
    #[derive(Clone, Copy)]
    struct Light {
        x: i32,
        light: i32,
        standstill: bool,
        soft_hold: i16,
        suspended: bool,
        valid: bool,
        can_valid: bool,
        color: u8,
    }
    const RED: Light = Light {
        x: 5,
        light: 1,
        standstill: true,
        soft_hold: 0,
        suspended: false,
        valid: true,
        can_valid: true,
        color: 0,
    };
    const GREEN: Light = Light {
        x: 2,
        light: 2,
        ..RED
    };

    /// `traffic` of each frame, from log bytes to the samples the browser gets.
    fn traffic(frames: &[Light]) -> Vec<i64> {
        let decoded = log(|emit| {
            for (i, f) in frames.iter().enumerate() {
                let stamp = START + i as u64 * STEP_NS;
                emit(stamp, &|event| {
                    let mut car = event.init_car_state();
                    car.set_can_valid(f.can_valid);
                    car.set_standstill(f.standstill);
                    car.set_soft_hold_active(f.soft_hold);
                });
                emit(stamp, &|mut event| {
                    event.set_valid(f.valid);
                    let mut plan = event.init_longitudinal_plan();
                    plan.set_x_state(f.x);
                    plan.set_traffic_state(f.light);
                    plan.set_signal_detection_suspended(f.suspended);
                    plan.set_signal_observation_color(f.color);
                });
            }
        });
        unfold(signals(&decoded).unwrap())
            .iter()
            .map(|sample| sample["traffic"].as_i64().unwrap())
            .collect()
    }

    #[test]
    fn a_planner_light_stop_shows_red_from_the_first_braking_then_green() {
        let approach = Light {
            x: 3,
            standstill: false,
            ..RED
        };
        let gap = Light { light: 0, ..RED };
        let leaving = Light {
            standstill: false,
            ..GREEN
        };
        // Red from the first braking frame, before the standstill.
        assert_eq!(
            traffic(&[approach, approach, RED, gap, RED, GREEN, leaving]),
            [1, 1, 1, 1, 1, 2, 2]
        );
        // A light that turns green during the approach never needs a standstill.
        assert_eq!(traffic(&[approach, leaving, leaving]), [1, 2, 2]);
        assert_eq!(traffic(&[Light { x: 3, ..RED }]), [1]);
        // Green while the planner itself keeps standing.
        assert_eq!(traffic(&[RED, Light { light: 2, ..RED }]), [1, 2]);
    }

    #[test]
    fn green_stays_two_and_a_half_seconds_across_the_departure() {
        let leaving = Light {
            standstill: false,
            ..GREEN
        };
        let held = GREEN_NS.div_ceil(STEP_NS) as usize;
        assert_eq!(held, 50);
        let after_red = |frames: &[Light]| traffic(&[&[RED], frames].concat())[1..].to_vec();

        // Leaving at once: 2.5 s from the change, then dark for good.
        let mut frames = vec![leaving; held + 2];
        frames.push(GREEN);
        let mut shown = vec![2; held];
        shown.extend([0, 0, 0]);
        assert_eq!(after_red(&frames), shown);

        // The model losing the light does not cut the 2.5 s short.
        let lost = Light {
            light: 0,
            x: 0,
            ..leaving
        };
        let mut frames = vec![lost; held + 1];
        frames[0] = GREEN;
        let mut shown = vec![2; held];
        shown.push(0);
        assert_eq!(after_red(&frames), shown);

        // Standing on past 2.5 s keeps green until the car leaves.
        let mut frames = vec![GREEN; held + 10];
        frames.push(leaving);
        let mut shown = vec![2; held + 10];
        shown.push(0);
        assert_eq!(after_red(&frames), shown);

        // Red again within the 2.5 s: a new stop shows red, a mere guess goes dark.
        assert_eq!(after_red(&[GREEN, RED]), [2, 1]);
        assert_eq!(after_red(&[GREEN, Light { x: 0, ..RED }]), [2, 0]);
    }

    #[test]
    fn traffic_state_without_a_planner_light_stop_stays_dark() {
        // No stop before the green, or a stop behind a car.
        assert_eq!(traffic(&[GREEN, GREEN]), [0, 0]);
        assert_eq!(traffic(&[Light { x: 0, ..RED }]), [0]);
        assert_eq!(traffic(&[RED, Light { x: 0, ..RED }, GREEN]), [1, 0, 0]);
        // Soft hold and a stop distance set by hand.
        assert_eq!(
            traffic(&[Light {
                soft_hold: 2,
                ..RED
            }]),
            [0]
        );
        assert_eq!(traffic(&[Light { light: 0, ..RED }]), [0]);
    }

    #[test]
    fn an_untrusted_plan_forgets_the_light_stop() {
        for untrusted in [
            Light {
                suspended: true,
                ..RED
            },
            Light {
                valid: false,
                ..RED
            },
            Light {
                can_valid: false,
                ..RED
            },
        ] {
            assert_eq!(traffic(&[RED, untrusted, GREEN, RED]), [1, 0, 0, 1]);
        }
    }

    #[test]
    fn a_log_with_observed_light_colors_keeps_showing_them() {
        let seen = |color| Light { color, ..RED };
        let moving = Light {
            standstill: false,
            ..seen(1)
        };
        let suspended = Light {
            suspended: true,
            ..seen(1)
        };
        assert_eq!(
            traffic(&[seen(1), seen(2), seen(0), seen(3), moving, suspended]),
            [1, 2, 0, 0, 0, 0]
        );
    }
}
