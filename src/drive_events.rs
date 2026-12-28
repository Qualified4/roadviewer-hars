//! One detector for freshly converted and previously published recordings.
use crate::{http::App, prepared, reparse, store::Store};
use flate2::read::GzDecoder;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    io::{self, BufReader},
    path::Path,
    time::Duration,
};

const KINDS: [&str; 5] = ["signal", "tunnel", "brake", "takeover", "section"];
pub(crate) fn current(meta: &Value) -> Option<&Value> {
    let e = &meta["drive_events"];
    (meta["status"] == "ready"
        && meta["prepared_stale"] != true
        && e["v"] == 1
        && e.get("gen") == Some(&meta["conversion_id"])
        && e["items"].is_array())
    .then_some(e)
}
pub(crate) fn counts(events: &Value) -> Value {
    let mut out = json!({"v":1});
    let mut unknown = vec![];
    for k in KINDS {
        if !events["known"]
            .as_array()
            .is_some_and(|a| a.iter().any(|v| v == k))
        {
            unknown.push(k);
        }
        for item in events["items"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|e| e["k"] == k)
        {
            out[k] = json!(out[k].as_u64().unwrap_or_default() + 1);
            for edge in ["prev", "next"] {
                if item[edge] == true {
                    if out[edge].is_null() {
                        out[edge] = json!([]);
                    }
                    out[edge].as_array_mut().unwrap().push(json!(k));
                }
            }
        }
    }
    if !unknown.is_empty() {
        out["unknown"] = json!(unknown);
    }
    out
}
// Ignore the large frame geometry and unrelated telemetry channels while decoding.
#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Telemetry {
    max_gap: Option<f64>,
    streams: Streams,
}
#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Streams {
    car_state: Stream,
    car_control: Stream,
}
#[derive(Default, Deserialize)]
#[serde(default)]
struct Stream {
    times: Vec<f64>,
    values: Channels,
}
#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Channels {
    acceleration: Vec<Option<f64>>,
    speed: Vec<Option<f64>>,
    enabled: Vec<Option<bool>>,
    steering_pressed: Vec<Option<bool>>,
    gas_pressed: Vec<Option<bool>>,
    brake_pressed: Vec<Option<bool>>,
}

#[derive(Deserialize)]
struct Data {
    duration: f64,
    #[serde(rename = "faceSignals", default)]
    face: Option<Face>,
    #[serde(default)]
    frames: Vec<Frame>,
}
#[derive(Deserialize)]
struct Frame {
    t: f64,
    #[serde(rename = "roadLimit")]
    limit: Option<Limit>,
}
#[derive(Deserialize)]
struct Limit {
    section: Option<bool>,
}
#[derive(Deserialize)]
struct Face {
    hz: f64,
    t: f64,
    samples: Vec<Value>,
}
#[derive(Clone, Copy)]
struct Span {
    a: f64,
    b: f64,
}
fn merge(spans: &mut Vec<Span>, s: Span, gap: f64) {
    if let Some(last) = spans.last_mut()
        && s.a - last.b <= gap + 1e-6
    {
        last.b = last.b.max(s.b);
    } else {
        spans.push(s)
    }
}
// A missing sample or a clock gap ends even a debounced interval.
fn runs(
    times: &[f64],
    max_gap: f64,
    join: f64,
    mut state: impl FnMut(usize) -> Option<bool>,
) -> Vec<Span> {
    let mut result = vec![];
    let mut block = vec![];
    for (i, &a) in times.iter().enumerate() {
        let on = state(i);
        if on.is_none() || (i > 0 && a - times[i - 1] > max_gap) {
            result.append(&mut block);
        }
        if on == Some(true) {
            let b = times
                .get(i + 1)
                .copied()
                .filter(|t| t - a <= max_gap)
                .unwrap_or(a);
            merge(&mut block, Span { a, b }, join)
        }
    }
    result.append(&mut block);
    result
}
struct Events {
    duration: f64,
    known: Vec<&'static str>,
    items: Vec<Value>,
}
impl Events {
    fn add(&mut self, k: &str, s: Span, minimum: f64, go: Option<f64>) {
        let a = s.a.max(0.);
        let b = s.b.min(self.duration);
        if b < a || b - a + 1e-6 < minimum {
            return;
        }
        let mut item = json!({"k":k,"a":a,"b":b});
        if a <= 0.5 {
            item["prev"] = json!(true);
        }
        if self.duration - b <= 0.5 {
            item["next"] = json!(true);
        }
        if let Some(t) = go {
            item["go"] = json!(t);
        }
        self.items.push(item)
    }
    fn replay(&mut self, data: Data) {
        if let Some(face) = data.face.filter(|f| f.hz > 0. && !f.samples.is_empty()) {
            let mut fields = json!({});
            let mut times = vec![];
            let mut samples = vec![];
            // Face frames are sparse deltas. Preserve explicit nulls as breaks.
            for (i, delta) in face.samples.iter().enumerate() {
                for k in [
                    "traffic",
                    "standstill",
                    "v_ego",
                    "navi_tunnel",
                    "section_active",
                ] {
                    if let Some(v) = delta.get(k) {
                        fields[k] = v.clone();
                    }
                }
                samples.push(fields.clone());
                times.push(face.t + i as f64 / face.hz);
            }
            for (k, key, gap, min) in [
                ("tunnel", "navi_tunnel", 3., 1.),
                ("section", "section_active", 5., 2.),
            ] {
                if fields.get(key).is_none() {
                    continue;
                }
                self.known.push(k);
                for s in runs(&times, 2. / face.hz, gap, |i| samples[i][key].as_bool()) {
                    self.add(k, s, min, None);
                }
            }
            if ["traffic", "standstill", "v_ego"]
                .iter()
                .all(|k| fields.get(k).is_some())
            {
                self.known.push("signal");
                let stops = runs(&times, 2. / face.hz, 0., |i| {
                    samples[i]["standstill"].as_bool()
                });
                for red in runs(&times, 2. / face.hz, 2., |i| {
                    samples[i]["traffic"].as_i64().map(|v| v == 1)
                }) {
                    let Some(stop) = stops
                        .iter()
                        .find(|s| s.b.min(red.b + 1.) - s.a.max(red.a) >= 1. - 1e-6)
                    else {
                        continue;
                    };
                    let end = if red.a <= 0.5 { stop.b } else { red.a };
                    let approach = times.iter().zip(&samples).any(|(&t, v)| {
                        t >= red.a - 30.
                            && t <= end
                            && t < stop.b
                            && v["v_ego"].as_f64().is_some_and(|m| m * 3.6 >= 15.)
                    });
                    if approach {
                        let i = times.partition_point(|&t| t < red.b);
                        let go = samples.get(i).filter(|v| v["traffic"] == 2).map(|_| red.b);
                        self.add("signal", red, 0., go);
                    }
                }
            }
        }
        if !self.known.contains(&"section") && !data.frames.is_empty() {
            self.known.push("section");
            let times = data.frames.iter().map(|f| f.t).collect::<Vec<_>>();
            for s in runs(&times, 0.3, 5., |i| {
                Some(
                    data.frames[i]
                        .limit
                        .as_ref()
                        .and_then(|l| l.section)
                        .unwrap_or(false),
                )
            }) {
                self.add("section", s, 2., None);
            }
        }
    }
    fn telemetry(&mut self, t: &Telemetry) {
        let gap = 2. * t.max_gap.unwrap_or(0.15);
        let Stream {
            times: ts,
            values: v,
        } = &t.streams.car_state;
        let acc = |i: usize| v.acceleration.get(i).copied().flatten();
        if !ts.is_empty() && !v.acceleration.is_empty() && !v.speed.is_empty() {
            self.known.push("brake");
            let mut brakes = vec![];
            let mut start = 0;
            for i in 0..ts.len() {
                if acc(i).is_none() || (i > 0 && ts[i] - ts[i - 1] > gap) {
                    start = i;
                }
                let j = ts[..=i].partition_point(|&x| x < ts[i] - 0.5 - 1e-6);
                if j >= start
                    && ts[i] - ts[j] >= 0.45
                    && let (Some(a), Some(old)) = (acc(i), acc(j))
                    && a <= -1.5
                    && (a - old) / (ts[i] - ts[j]) <= -5.
                {
                    brakes.push(Span { a: ts[i], b: ts[i] });
                }
            }
            brakes.extend(
                runs(ts, gap, 0., |i| acc(i).map(|a| a <= -3.))
                    .into_iter()
                    .filter(|s| s.b - s.a >= 0.2 - 1e-6),
            );
            brakes.sort_by(|a, b| a.a.total_cmp(&b.a));
            let mut combined = vec![];
            for s in brakes {
                let i = ts.partition_point(|&x| x < s.a);
                if v.speed.get(i).copied().flatten().is_some_and(|x| x >= 10.) {
                    merge(&mut combined, s, 1.);
                }
            }
            for s in combined {
                self.add("brake", s, 0., None);
            }
        }
        let ct = &t.streams.car_control.times;
        let enabled = &t.streams.car_control.values.enabled;
        if ct.is_empty() || enabled.len() != ct.len() {
            return;
        }
        self.known.push("takeover");
        let mut inputs = vec![];
        for i in 1..ct.len() {
            if enabled[i - 1] == Some(true) && enabled[i] == Some(false) && ct[i] - ct[i - 1] <= gap
            {
                inputs.push(Span { a: ct[i], b: ct[i] });
            }
        }
        for channel in [&v.steering_pressed, &v.gas_pressed, &v.brake_pressed] {
            for s in runs(ts, gap, 0.5, |i| channel.get(i).copied().flatten()) {
                let j = ct.partition_point(|&x| x <= s.a);
                if s.b - s.a >= 0.3 - 1e-6
                    && j > 0
                    && s.a - ct[j - 1] <= gap
                    && enabled[j - 1] == Some(true)
                {
                    inputs.push(s);
                }
            }
        }
        inputs.sort_by(|a, b| a.a.total_cmp(&b.a));
        let mut combined = vec![];
        for s in inputs {
            merge(&mut combined, s, 2.);
        }
        for s in combined {
            self.add("takeover", s, 0., None);
        }
    }
}
pub(crate) fn from_prepared(dir: &Path) -> io::Result<Value> {
    let read =
        |name: &str| std::fs::File::open(dir.join(name)).map(|f| BufReader::new(GzDecoder::new(f)));
    let data: Data = serde_json::from_reader(read("data.json.gz")?)?;
    let mut events = Events {
        duration: data.duration,
        known: vec![],
        items: vec![],
    };
    events.replay(data);
    let telemetry: Telemetry = serde_json::from_reader(read("telemetry.json.gz")?)?;
    events.telemetry(&telemetry);
    events
        .items
        .sort_by(|a, b| a["a"].as_f64().partial_cmp(&b["a"].as_f64()).unwrap());
    Ok(json!({"v":1,"known":events.known,"items":events.items}))
}

fn eligible(meta: &Value, folder: &Path) -> bool {
    meta["status"] == "ready"
        && meta["prepared_stale"] != true
        && current(meta).is_none()
        && !reparse::running(meta)
        && !folder.join(".conversion.json").exists()
        && !folder.join(prepared::MOVE_JOURNAL).exists()
}
async fn extract(store: &Store, id: &str, meta: &Value) -> io::Result<Option<Value>> {
    let folder = store.root.join(id);
    let nas = match prepared::location(meta)? {
        Some(target) => Some((store.prepared.share_for(&target).await, target.generation)),
        None => None,
    };
    let id = id.to_owned();
    // Keep path lookup and both reads under the same permit, even after timeout.
    store
        .prepared
        .run_track_warm(move || {
            let dir = match nas {
                Some((share, generation)) => share.read_dir(&id, &generation)?,
                None => folder.join("prepared"),
            };
            from_prepared(&dir)
        })
        .await
}
async fn publish(
    store: &Store,
    id: &str,
    generation: &Value,
    mut events: Value,
) -> crate::error::Result<()> {
    let lock = store.record_lock(id).await;
    let _guard = lock.lock().await;
    let mut meta = store.meta(id).await?;
    if meta["conversion_id"] == *generation && eligible(&meta, &store.root.join(id)) {
        events["gen"] = generation.clone();
        meta["drive_events"] = events;
        store.save_meta(meta).await?;
    }
    Ok(())
}
pub(crate) async fn backfill(app: App) {
    let store = &app.store;
    let mut cursor = String::new();
    loop {
        tokio::time::sleep(Duration::from_secs(30)).await;
        let ids = store
            .records
            .read()
            .await
            .iter()
            .filter(|(id, m)| **id > cursor && m["status"] == "ready" && current(m).is_none())
            .map(|(id, _)| id.clone())
            .take(20)
            .collect::<Vec<_>>();
        if ids.is_empty() {
            cursor.clear();
            continue;
        }
        let mut batch = vec![];
        for id in ids {
            let (_, (_, upload_bytes)) = app.uploads.list_progress().await;
            if upload_bytes > 0
                || store
                    .records
                    .read()
                    .await
                    .values()
                    .any(|m| m["status"] == "processing" || reparse::running(m))
            {
                break;
            }
            cursor = id.clone();
            let Ok(meta) = store.meta(&id).await else {
                continue;
            };
            if !eligible(&meta, &store.root.join(&id)) {
                continue;
            }
            match extract(store, &id, &meta).await {
                Ok(Some(events)) => batch.push((id, meta["conversion_id"].clone(), events)),
                Err(e)
                    if matches!(
                        e.kind(),
                        io::ErrorKind::NotFound | io::ErrorKind::InvalidData
                    ) =>
                {
                    continue;
                }
                _ => break,
            }
        }
        for (id, generation, events) in batch {
            if publish(store, &id, &generation, events).await.is_err() {
                tracing::warn!("event_backfill_save_failed");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{jobs, listing, logs};
    #[test]
    fn parking_queue_and_continuous_stop() {
        for (speed, start, expected) in [(3., 0, 0), (9., 12, 0), (20., 12, 1), (20., 0, 1)] {
            let mut samples = vec![json!({}); 90];
            samples[0] = json!({"traffic":0,"standstill":false,"v_ego":speed/3.6,"section_active":false,"navi_tunnel":true});
            samples[start]["traffic"] = json!(1);
            samples[15] = json!({"standstill":true,"v_ego":0});
            samples[50] = json!({"traffic":2,"standstill":false,"v_ego":9});
            let mut e = Events {
                duration: 4.5,
                known: vec![],
                items: vec![],
            };
            e.replay(Data {
                duration: 4.5,
                face: Some(Face {
                    t: 0.,
                    hz: 20.,
                    samples,
                }),
                frames: (0..90)
                    .map(|i| Frame {
                        t: i as f64 / 20.,
                        limit: Some(Limit {
                            section: Some(true),
                        }),
                    })
                    .collect(),
            });
            assert_eq!(
                e.items.iter().filter(|v| v["k"] == "signal").count(),
                expected
            );
            assert_eq!(e.items[0]["k"], "tunnel");
            assert_eq!(e.items[0]["next"], true);
            assert_eq!(e.items.len(), expected + 1);
        }
    }
    #[test]
    fn null_gaps_and_short_steering() {
        let ts = [0., 0.06, 0.12, 0.18, 0.24, 0.30, 0.36, 0.42];
        assert_eq!(runs(&ts, 0.3, 2., |i| (i != 2).then_some(true)).len(), 2);
        let mut e = Events {
            duration: 1.,
            known: vec![],
            items: vec![],
        };
        e.telemetry(&serde_json::from_value(json!({"streams":{"carState":{"times":ts,"values":{"steeringPressed":[true,false,false,false,false,false,false,false],"speed":[30,30,30,30,30,30,30,30],"acceleration":[-4,-4,-4,-4,-4,0,0,0]}},"carControl":{"times":ts,"values":{"enabled":[true,true,true,true,true,true,true,true]}}}})).unwrap());
        assert_eq!(e.items.len(), 1);
        assert_eq!(e.items[0]["k"], "brake");
    }
    #[tokio::test]
    async fn backfill_preserves_new_edits_moves_and_generation() {
        let root = tempfile::tempdir().unwrap();
        let store = Store::open(root.path().into()).await.unwrap();
        let id = crate::store::id();
        let folder = root.path().join(&id);
        let dir = folder.join("prepared");
        std::fs::create_dir_all(&dir).unwrap();
        logs::write_gzip(&dir.join("data.json.gz"), &json!({"duration":10})).unwrap();
        logs::write_gzip(&dir.join("telemetry.json.gz"), &json!({})).unwrap();
        let mut meta =
            json!({"id":id,"status":"ready","conversion_id":"a","conversion_revision":3});
        let events = extract(&store, &id, &meta).await.unwrap().unwrap();
        meta["tags"] = json!(["new"]);
        meta["bookmarks"] = json!([{"time":3}]);
        meta["pinned"] = json!(true);
        store.save_meta(meta.clone()).await.unwrap();
        publish(&store, &id, &json!("old"), events.clone())
            .await
            .unwrap();
        assert_eq!(store.meta(&id).await.unwrap(), meta);
        publish(&store, &id, &json!("a"), events).await.unwrap();
        let mut saved = store.meta(&id).await.unwrap();
        let mut copy = saved.clone();
        copy.as_object_mut().unwrap().remove("drive_events");
        assert_eq!(copy, meta);
        assert!(!dir.join("summary.json").exists());
        assert!(listing::row(&folder, &saved).contains_key("event_counts"));
        let nas = prepared::NasLocation {
            share: root.path().join("offline"),
            generation: "a".into(),
        };
        prepared::set_location(&mut saved, Some(&nas), Default::default());
        assert!(listing::row(&folder, &saved).contains_key("event_counts"));
        assert!(extract(&store, &id, &saved).await.is_err());
        prepared::set_location(&mut saved, None, Default::default());
        assert!(current(&saved).is_some());
        saved["conversion_id"] = json!("b");
        assert!(current(&saved).is_none());
        assert!(!listing::row(&folder, &saved).contains_key("event_counts"));
        jobs::apply_summary(&mut saved, &json!({}));
        assert!(saved.get("drive_events").is_none());
    }
    #[tokio::test]
    async fn stalled_read_blocks_following_warm_reads() {
        let root = tempfile::tempdir().unwrap();
        let store = Store::open(root.path().into()).await.unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let (started, ready) = tokio::sync::oneshot::channel();
        let s = store.clone();
        let stalled = tokio::spawn(async move {
            s.prepared
                .run_track_warm(move || {
                    started.send(()).unwrap();
                    rx.recv().unwrap();
                    Ok(())
                })
                .await
        });
        ready.await.unwrap();
        stalled.abort();
        for _ in 0..5 {
            assert_eq!(
                store
                    .prepared
                    .run_track_warm(|| -> io::Result<()> { panic!("extra worker") })
                    .await
                    .unwrap(),
                None
            );
        }
        tx.send(()).unwrap();
    }
}
