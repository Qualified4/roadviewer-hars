//! Bounded streaming Cap'n Proto reader. Replay projection is tracked separately.
use crate::log_capnp;
use anyhow::{Context, bail};
use capnp::{dynamic_value::Reader as Dynamic, serialize};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    cell::RefCell,
    collections::BTreeMap,
    io::{BufReader, Read},
    path::Path,
    rc::Rc,
    sync::LazyLock,
};

pub const LOG_LIMIT: u64 = 512 * 1024 * 1024;
static SPECS: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../resources/log-fields.json"))
        .expect("valid compiled field selection")
});
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TruncatedKind {
    ZstdIncompleteFrame,
    CapnpPrematureEof,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Truncation {
    pub kind: TruncatedKind,
    pub messages: u64,
}
#[derive(Debug, Serialize, Deserialize)]
pub struct Sample {
    pub stamp: u64,
    pub valid: bool,
    pub value: Value,
}
#[derive(Debug, Default, Serialize, Deserialize)]
pub struct Decoded {
    pub counts: BTreeMap<String, u64>,
    pub streams: BTreeMap<String, Vec<Sample>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub can_range_avg_speed: Vec<(u64, u16)>,
    pub bytes: u64,
    #[serde(default)]
    pub starts: crate::track::Starts,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub truncated: Option<Truncation>,
}

/// Extract `POS_RANGE_AVG_SPEED` (`21|9@1+` little-endian 9-bit unsigned km/h) from CAN `0x4B4`.
pub fn decode_can_4b4_avg_speed(dat: &[u8]) -> Option<u16> {
    if dat.len() < 4 {
        return None;
    }
    let mut buf = [0u8; 8];
    let n = dat.len().min(8);
    buf[..n].copy_from_slice(&dat[..n]);
    Some(((u64::from_le_bytes(buf) >> 21) & 0x1ff) as u16)
}

#[derive(Default)]
struct SourceState {
    eof: bool,
    io_error: bool,
}

struct TrackedSource<R> {
    inner: R,
    state: Rc<RefCell<SourceState>>,
}

impl<R: Read> Read for TrackedSource<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        match self.inner.read(buf) {
            Ok(0) => {
                self.state.borrow_mut().eof = true;
                Ok(0)
            }
            Ok(n) => Ok(n),
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => Err(e),
            Err(e) => {
                self.state.borrow_mut().io_error = true;
                Err(e)
            }
        }
    }
}

struct Limited<R> {
    inner: R,
    source: Rc<RefCell<SourceState>>,
    left: u64,
    read: u64,
    limit_exceeded: bool,
    decoder_eof: bool,
    decoder_unexpected_eof: bool,
    other_error: bool,
}
impl<R> Limited<R> {
    fn reset_step(&mut self) {
        self.decoder_eof = false;
        self.decoder_unexpected_eof = false;
        self.other_error = false;
    }
    fn record_decoder_error(&mut self, e: &std::io::Error) {
        let state = self.source.borrow();
        if e.kind() == std::io::ErrorKind::UnexpectedEof && state.eof && !state.io_error {
            self.decoder_unexpected_eof = true;
        } else {
            self.other_error = true;
        }
    }
}
impl<R: Read> Read for Limited<R> {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        let _profile = crate::profile::Scope::new("zstd_read");
        if out.is_empty() {
            return Ok(0);
        }
        if self.left == 0 {
            let mut byte = [0];
            return match self.inner.read(&mut byte) {
                Ok(0) => {
                    self.decoder_eof = true;
                    Ok(0)
                }
                Ok(_) => {
                    self.limit_exceeded = true;
                    Err(std::io::Error::other("decompressed log exceeds 512 MiB"))
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => Err(e),
                Err(e) => {
                    self.record_decoder_error(&e);
                    Err(e)
                }
            };
        }
        let max = out.len().min(self.left as usize);
        match self.inner.read(&mut out[..max]) {
            Ok(0) => {
                self.decoder_eof = true;
                Ok(0)
            }
            Ok(n) => {
                self.left -= n as u64;
                self.read += n as u64;
                Ok(n)
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => Err(e),
            Err(e) => {
                self.record_decoder_error(&e);
                Err(e)
            }
        }
    }
}

pub fn decode(path: &Path) -> anyhow::Result<Decoded> {
    let source = std::fs::File::open(path)?;
    decode_reader(source, LOG_LIMIT)
}

pub fn decode_reader<R: Read>(source: R, limit: u64) -> anyhow::Result<Decoded> {
    let _profile = crate::profile::Scope::new("log_decode");
    let source_state = Rc::new(RefCell::new(SourceState::default()));
    let tracked = TrackedSource {
        inner: source,
        state: Rc::clone(&source_state),
    };
    let mut decoder = zstd::stream::read::Decoder::new(tracked)?;
    decoder.window_log_max(29)?;
    let mut input = Limited {
        inner: decoder,
        source: Rc::clone(&source_state),
        left: limit,
        read: 0,
        limit_exceeded: false,
        decoder_eof: false,
        decoder_unexpected_eof: false,
        other_error: false,
    };
    let mut result = Decoded::default();
    let mut completed_messages: u64 = 0;
    // Stream one framed message at a time; never materialize the decompressed 512 MiB log.
    let opts = capnp::message::ReaderOptions {
        traversal_limit_in_words: Some(8 * 1024 * 1024),
        nesting_limit: 64,
    };
    loop {
        input.reset_step();
        let message = match serialize::try_read_message(&mut input, opts) {
            Ok(Some(message)) => message,
            Ok(None) => break,
            Err(err) => {
                let src = source_state.borrow();
                let eligible = completed_messages >= 1
                    && !input.limit_exceeded
                    && !input.other_error
                    && !src.io_error;
                if eligible
                    && err.kind == capnp::ErrorKind::PrematureEndOfFile
                    && input.decoder_unexpected_eof
                    && src.eof
                {
                    result.truncated = Some(Truncation {
                        kind: TruncatedKind::ZstdIncompleteFrame,
                        messages: completed_messages,
                    });
                    break;
                }
                if eligible
                    && err.kind == capnp::ErrorKind::FailedToFillTheWholeBuffer
                    && input.decoder_eof
                    && !input.decoder_unexpected_eof
                {
                    result.truncated = Some(Truncation {
                        kind: TruncatedKind::CapnpPrematureEof,
                        messages: completed_messages,
                    });
                    break;
                }
                return Err(err.into());
            }
        };
        let event = message.get_root::<log_capnp::event::Reader>()?;
        let dynamic = capnp::dynamic_value::Reader::from(event);
        let Dynamic::Struct(reader) = dynamic else {
            bail!("invalid event root");
        };
        let Some(field) = reader.which()? else {
            *result.counts.entry("unknownEvent".into()).or_default() += 1;
            completed_messages += 1;
            continue;
        };
        let kind = field.get_proto().get_name()?.to_str()?.to_owned();
        *result.counts.entry(kind.clone()).or_default() += 1;
        result.starts.note(&kind, event.get_log_mono_time());
        if kind == "can" {
            if let Ok(log_capnp::event::Can(Ok(messages))) = event.which() {
                let stamp = event.get_log_mono_time();
                for msg in messages.iter() {
                    if msg.get_address() == 0x4B4
                        && msg.get_src() == 0
                        && let Ok(dat) = msg.get_dat()
                        && let Some(avg_kph) = decode_can_4b4_avg_speed(dat)
                    {
                        result.can_range_avg_speed.push((stamp, avg_kph));
                    }
                }
            }
            completed_messages += 1;
            continue;
        }
        if matches!(
            kind.as_str(),
            "modelV2"
                | "carState"
                | "carControl"
                | "carOutput"
                | "controlsState"
                | "selfdriveState"
                | "liveParameters"
                | "carParams"
                | "liveCalibration"
                | "radarState"
                | "liveTracks"
                | "qRoadEncodeIdx"
                | "roadEncodeIdx"
                | "wideRoadEncodeIdx"
                | "sendcan"
                | "longitudinalPlan"
                | "onroadEvents"
                | "gpsLocationExternal"
                | "gpsLocation"
                | "carrotMan"
                | "carrotNavi"
                | "clocks"
                | "initData"
                | "deviceState"
                | "roadCameraState"
                | "wideRoadCameraState"
                | "driverMonitoringState"
                | "driverStateV2"
                | "livePose"
        ) {
            let mut value =
                to_json(reader.get(field)?, SPECS.get(&kind), 0).context("decode event fields")?;
            result
                .starts
                .add(&kind, event.get_log_mono_time(), event.get_valid(), &value);
            if kind == "liveTracks" {
                crate::face::reduce_tracks(&mut value);
            }
            if kind == "sendcan" {
                if let Some(messages) = value.as_array_mut() {
                    messages.retain(|m| {
                        matches!(m["address"].as_u64(), Some(0x161 | 0x162))
                            && m["src"].as_u64().is_some_and(|s| s < 128)
                            && m["dat"].as_str().is_some_and(|s| s.len() == 64)
                    });
                }
                if value.as_array().is_none_or(|v| v.is_empty()) {
                    completed_messages += 1;
                    continue;
                }
            }
            result.streams.entry(kind).or_default().push(Sample {
                stamp: event.get_log_mono_time(),
                valid: event.get_valid(),
                value,
            });
        }
        completed_messages += 1;
    }
    result.bytes = input.read;
    Ok(result)
}

fn to_json(value: Dynamic<'_>, selection: Option<&Value>, depth: usize) -> anyhow::Result<Value> {
    if depth > 48 {
        bail!("event nesting limit");
    }
    Ok(match value {
        Dynamic::Void => Value::Null,
        Dynamic::Bool(v) => json!(v),
        Dynamic::Int8(v) => json!(v),
        Dynamic::Int16(v) => json!(v),
        Dynamic::Int32(v) => json!(v),
        Dynamic::Int64(v) => json!(v),
        Dynamic::UInt8(v) => json!(v),
        Dynamic::UInt16(v) => json!(v),
        Dynamic::UInt32(v) => json!(v),
        Dynamic::UInt64(v) => json!(v),
        Dynamic::Float32(v) => json!(v),
        Dynamic::Float64(v) => json!(v),
        Dynamic::Text(v) => json!(v.to_str()?),
        Dynamic::Data(v) => json!(hex::encode(v)),
        Dynamic::Enum(v) => match v.get_enumerant()? {
            Some(e) => json!(e.get_proto().get_name()?.to_str()?),
            None => json!(v.get_value()),
        },
        Dynamic::List(v) => {
            let mut out = Vec::with_capacity(v.len() as usize);
            for i in 0..v.len() {
                out.push(to_json(v.get(i)?, selection, depth + 1)?);
            }
            Value::Array(out)
        }
        Dynamic::Struct(v) => {
            let mut out = serde_json::Map::new();
            let active = v.which()?;
            for field in v.get_schema().get_fields()? {
                let proto = field.get_proto();
                let name = proto.get_name()?.to_str()?;
                if selection
                    .and_then(Value::as_object)
                    .is_some_and(|s| !s.contains_key(name))
                {
                    continue;
                }
                let discr = proto.get_discriminant_value();
                if discr != u16::MAX
                    && active.is_none_or(|a| a.get_proto().get_discriminant_value() != discr)
                {
                    continue;
                }
                if matches!(
                    field.get_type().which(),
                    capnp::introspect::TypeVariant::Text
                        | capnp::introspect::TypeVariant::Data
                        | capnp::introspect::TypeVariant::Struct(_)
                        | capnp::introspect::TypeVariant::List(_)
                        | capnp::introspect::TypeVariant::AnyPointer
                        | capnp::introspect::TypeVariant::Capability
                ) && !v.has(field)?
                {
                    continue;
                }
                out.insert(
                    proto.get_name()?.to_str()?.to_owned(),
                    to_json(
                        v.get(field)?,
                        selection.and_then(|s| s.get(name)),
                        depth + 1,
                    )?,
                );
            }
            Value::Object(out)
        }
        Dynamic::AnyPointer(_) | Dynamic::Capability(_) => Value::Null,
    })
}

pub fn write_gzip(path: &Path, value: &Value) -> anyhow::Result<()> {
    let _profile = crate::profile::Scope::new("json_gzip_write");
    use std::io::Write;
    let file = std::fs::File::create(path)?;
    let mut gz = flate2::write::GzEncoder::new(file, flate2::Compression::best());
    // Feed the compressor blocks rather than a call per JSON punctuation/number.
    // This bounds extra memory while keeping streaming and compression level 9.
    {
        let mut buffered = std::io::BufWriter::with_capacity(64 * 1024, &mut gz);
        serde_json::to_writer(&mut buffered, value)?;
        buffered.into_inner().map_err(|e| e.into_error())?;
    }
    gz.flush()?;
    gz.finish()?.sync_all()?;
    Ok(())
}
/// Where a published replay lies in time. Read without building its frame tree, which costs more
/// memory than the rest of a data-only conversion's inputs.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ReplayTimes {
    pub log_start: Option<f64>,
    pub duration: Option<f64>,
    pub timeline_started_at: Option<f64>,
}
/// From `data.json.gz`, or the `data.json` an older version published.
pub fn replay_times(prepared: &Path) -> anyhow::Result<ReplayTimes> {
    let gz = prepared.join("data.json.gz");
    if gz.is_file() {
        let file = crate::archive::nas::open_share_file(&gz)?;
        let body = flate2::read::GzDecoder::new(BufReader::new(file)).take(LOG_LIMIT);
        return Ok(serde_json::from_reader(BufReader::new(body))?);
    }
    let file = crate::archive::nas::open_share_file(&prepared.join("data.json"))?;
    Ok(serde_json::from_reader(
        BufReader::new(file).take(LOG_LIMIT),
    )?)
}
pub fn read_gzip(path: &Path) -> anyhow::Result<Value> {
    read_gzip_file(std::fs::File::open(path)?)
}

pub(crate) fn read_gzip_file(file: std::fs::File) -> anyhow::Result<Value> {
    let mut bytes = Vec::new();
    flate2::read::GzDecoder::new(BufReader::new(file))
        .take(LOG_LIMIT + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > LOG_LIMIT {
        bail!("prepared data exceeds limit");
    }
    Ok(serde_json::from_slice(&bytes)?)
}
