//! Data-only conversion on the real server: a published NAS recording whose log is read again.
//! Its videos, bookmarks and tags stay, a failure or a kill at any point leaves one whole result,
//! and what waits can be told apart and cancelled per request.
#![cfg(target_os = "linux")]
mod common;
#[path = "common/recording.rs"]
mod recording;
use common::{csrf, http, parse_response, read_all, request_bytes, web};
use futures_util::future::join_all;
use roadviewer_hars::{logs, prepared, store::id};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    net::{SocketAddr, TcpListener},
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::LazyLock,
    time::{Duration, Instant},
};

const BUDGET: Duration = Duration::from_secs(60);

struct Server {
    child: Child,
    ui: SocketAddr,
    marker: PathBuf,
}
impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
#[derive(Clone, Copy, Default)]
struct Faults {
    crash: Option<&'static str>,
    inject: &'static str,
}
impl Server {
    async fn start(root: &Path, faults: Faults) -> Self {
        for _ in 0..5 {
            let port = || {
                TcpListener::bind("127.0.0.1:0")
                    .unwrap()
                    .local_addr()
                    .unwrap()
            };
            let (ui, device) = (port(), port());
            let marker = root.with_extension("marker");
            let _ = fs::remove_file(&marker);
            let mut command = Command::new(env!("CARGO_BIN_EXE_roadviewer-hars"));
            command
                .env("HARS_DATA", root)
                .env("HARS_WEB", web())
                .env("HARS_BIND", ui.to_string())
                .env("HARS_DEVICE_BIND", device.to_string())
                .env("HARS_INGRESS_ONLY", "0")
                .env("RV_ARCHIVE_ALLOW_ANY_PATH", "1")
                .env("HARS_CRASH_MARKER", &marker)
                .env("HARS_FAULT", faults.inject)
                .env_remove("HARS_CRASH_POINT")
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            if let Some(point) = faults.crash {
                command.env("HARS_CRASH_POINT", point);
            }
            let mut server = Self {
                child: command.spawn().unwrap(),
                ui,
                marker,
            };
            let begun = Instant::now();
            while begun.elapsed() < BUDGET && server.child.try_wait().unwrap().is_none() {
                if tokio::net::TcpStream::connect(ui).await.is_ok()
                    && server.get("/health").await.0 == 200
                {
                    return server;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        }
        panic!("server did not start");
    }
    async fn send(&self, method: &str, path: &str, body: Value) -> (u16, Value) {
        let mut headers = csrf();
        headers.push(("content-type", "application/json".to_owned()));
        let body = if body.is_null() {
            vec![]
        } else {
            body.to_string().into_bytes()
        };
        http(self.ui, method, path, &headers, &body).await
    }
    async fn get(&self, path: &str) -> (u16, Value) {
        http(self.ui, "GET", path, &[], b"").await
    }
    async fn raw(&self, path: &str, headers: &[(&str, String)]) -> (u16, String, Vec<u8>) {
        use tokio::io::AsyncWriteExt;
        let mut stream = tokio::net::TcpStream::connect(self.ui).await.unwrap();
        stream
            .write_all(&request_bytes("GET", path, headers, b""))
            .await
            .unwrap();
        let raw = read_all(&mut stream).await;
        let split = raw.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
        (
            parse_response(&raw).0,
            String::from_utf8_lossy(&raw[..split]).to_ascii_lowercase(),
            raw[split + 4..].to_vec(),
        )
    }
    async fn row(&self, record: &str) -> Value {
        let (status, list) = self.get("/api/logs").await;
        assert_eq!(status, 200);
        list["logs"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["id"] == record)
            .cloned()
            .unwrap_or_default()
    }
    async fn parked(&self, point: &str) {
        until(point, async || {
            fs::read_to_string(&self.marker).is_ok_and(|s| s == point)
        })
        .await;
    }
    fn worker(&self) -> Option<i32> {
        fs::read_dir("/proc").unwrap().flatten().find_map(|p| {
            let pid = p.file_name().to_str()?.parse::<i32>().ok()?;
            let stat = fs::read_to_string(p.path().join("stat")).ok()?;
            let parent = stat.rsplit(") ").next()?.split(' ').nth(1)?.parse::<u32>();
            let command = fs::read(p.path().join("cmdline")).ok()?;
            (parent == Ok(self.child.id()) && command.windows(11).any(|w| w == b"convert-log"))
                .then_some(pid)
        })
    }
}
async fn until(what: &str, mut done: impl AsyncFnMut() -> bool) {
    let begun = Instant::now();
    while !done().await {
        assert!(begun.elapsed() < BUDGET, "deadline waiting for {what}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

struct Case {
    temp: tempfile::TempDir,
    id: String,
}
/// One recording converted in full to a NAS share, made once for every test here.
static TEMPLATE: LazyLock<Case> = LazyLock::new(|| {
    let temp = tempfile::tempdir().unwrap();
    let case = Case { temp, id: id() };
    let (root, folder) = (case.root(), case.folder());
    fs::create_dir_all(&folder).unwrap();
    fs::create_dir(case.share()).unwrap();
    fs::write(
        root.join(".processing-settings.json"),
        br#"{"auto_convert":false}"#,
    )
    .unwrap();
    let log = recording::rlog();
    fs::write(folder.join("rlog.zst"), &log).unwrap();
    recording::encode(
        &[
            "-c:v", "libx264", "-bf", "0", "-g", "20", "-pix_fmt", "yuv420p", "-f", "mpegts",
        ],
        &folder.join("qcamera.ts"),
    );
    recording::encode(
        &[
            "-c:v",
            "libx265",
            "-x265-params",
            "pools=1:frame-threads=1:bframes=0:keyint=20:log-level=error",
            "-pix_fmt",
            "yuv420p",
            "-f",
            "hevc",
        ],
        &folder.join("fcamera.hevc"),
    );
    case.write(&json!({
        "id":case.id,"name":"00000001--aaaaaaaaaa--0","status":"unconverted","uploaded":1.0,
        "files":{"rlog.zst":"rlog.zst","qcamera.ts":"qcamera.ts","fcamera.hevc":"fcamera.hevc"},
        "content_hashes":{"rlog.zst":{"size":log.len(),"sha256":hex(&log)}},
        "tags":[{"name":"kept","color":"mint"}],
        "bookmarks":[{"id":id(),"time":0.5,"title":"kept","note":""}],
    }));
    std::thread::scope(|scope| {
        scope
            .spawn(|| {
                tokio::runtime::Runtime::new().unwrap().block_on(async {
                    let server = Server::start(&root, Faults::default()).await;
                    let share = json!({"location":"nas","path":case.share()});
                    let (_, set) = server.send("POST", "/api/settings/prepared", share).await;
                    assert_eq!(set["state"], "connected");
                    let path = format!("/api/logs/{}/convert", case.id);
                    assert_eq!(server.send("POST", &path, Value::Null).await.0, 200);
                    until("conversion", async || {
                        case.meta()["status"] == "ready"
                            && !case.folder().join(".conversion.json").exists()
                    })
                    .await;
                })
            })
            .join()
            .unwrap();
    });
    assert_eq!(case.meta()["videos"].as_object().unwrap().len(), 2);
    case
});
fn hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
type File = (String, u64, i64, i64, u64);
impl Case {
    /// The template with its paths moved: same files, times and links.
    fn new() -> Self {
        let from = &*TEMPLATE;
        let case = Self {
            temp: tempfile::tempdir().unwrap(),
            id: from.id.clone(),
        };
        for dir in ["data", "share"] {
            let copied = Command::new("cp")
                .arg("-a")
                .args([from.temp.path().join(dir), case.temp.path().join(dir)])
                .status()
                .unwrap();
            assert!(copied.success());
        }
        for file in [
            case.folder().join("meta.json"),
            case.root().join(".prepared-storage.json"),
        ] {
            let text = fs::read_to_string(&file).unwrap();
            let moved = text.replace(
                from.temp.path().to_str().unwrap(),
                case.temp.path().to_str().unwrap(),
            );
            fs::write(&file, moved).unwrap();
        }
        case
    }
    fn root(&self) -> PathBuf {
        self.temp.path().join("data")
    }
    fn share(&self) -> PathBuf {
        self.temp.path().join("share")
    }
    fn folder(&self) -> PathBuf {
        self.root().join(&self.id)
    }
    fn api(&self, rest: &str) -> String {
        format!("/api/logs/{}{rest}", self.id)
    }
    fn meta(&self) -> Value {
        serde_json::from_slice(&fs::read(self.folder().join("meta.json")).unwrap()).unwrap()
    }
    fn write(&self, meta: &Value) {
        fs::write(self.folder().join("meta.json"), meta.to_string()).unwrap();
    }
    fn generations(&self) -> Vec<PathBuf> {
        fs::read_dir(self.share().join(".roadviewer-prepared").join(&self.id))
            .unwrap()
            .map(|e| e.unwrap().path())
            .collect()
    }
    fn published(&self) -> PathBuf {
        let at = prepared::location(&self.meta()).unwrap().unwrap();
        at.share
            .join(".roadviewer-prepared")
            .join(&self.id)
            .join(at.generation)
    }
    /// SHA-256, size, modification time and inode of each published file.
    fn files(&self) -> BTreeMap<String, File> {
        fs::read_dir(self.published())
            .unwrap()
            .map(|e| {
                let e = e.unwrap();
                let m = e.metadata().unwrap();
                let bytes = fs::read(e.path()).unwrap();
                (
                    e.file_name().into_string().unwrap(),
                    (hex(&bytes), m.len(), m.mtime(), m.mtime_nsec(), m.ino()),
                )
            })
            .collect()
    }
    fn result(&self, request: &str) -> Value {
        self.meta()["reparse"]["results"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|r| r["request"] == request)
            .cloned()
            .unwrap_or_default()
    }
    async fn ended(&self, request: &str) -> Value {
        until("the request's result", async || {
            !self.result(request).is_null() && !self.folder().join(".conversion.json").exists()
        })
        .await;
        self.result(request)
    }
    async fn refresh(&self, server: &Server) -> Value {
        let request = id();
        let (status, body) = server
            .send("POST", &self.api("/reparse"), json!({"request":request}))
            .await;
        assert_eq!(status, 200, "{body}");
        self.ended(&request).await
    }
    /// One complete generation, no journal, no staging.
    async fn tidy(&self) {
        until("replaced generations to go", async || {
            self.generations() == [self.published()]
                && fs::read_dir(self.folder()).unwrap().all(|e| {
                    let name = e.unwrap().file_name().into_string().unwrap();
                    !name.starts_with(".convert-")
                        && !name.starts_with(".staging")
                        && name != prepared::RETIRED
                })
        })
        .await;
    }
    fn replay(&self, name: &str) -> Value {
        logs::read_gzip(&self.published().join(format!("{name}.json.gz"))).unwrap()
    }
}
const VIDEO_FILES: [&str; 4] = [
    "camera.mp4",
    "fcamera.mp4",
    "thumbnail.jpg",
    "thumbnail.json",
];
fn kept(before: &BTreeMap<String, File>, after: &BTreeMap<String, File>, same_inode: bool) {
    for name in VIDEO_FILES {
        let (a, b) = (&before[name], &after[name]);
        assert_eq!((&a.0, a.1, a.2, a.3), (&b.0, b.1, b.2, b.3), "{name}");
        assert_eq!(a.4 == b.4, same_inode, "{name}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_data_is_made_again_and_everything_else_stays() {
    let case = Case::new();
    let server = Server::start(
        &case.root(),
        Faults {
            inject: "retire_now",
            ..Default::default()
        },
    )
    .await;
    let (meta, files) = (case.meta(), case.files());
    let replay = ["data", "telemetry"].map(|n| case.replay(n));
    let summary = fs::read(case.published().join("summary.json")).unwrap();
    // A browser that opened it before: only times to compare, and the telemetry of that replay.
    let data = case.api("/data?format=gzip");
    let telemetry = |key: &Value| case.api(&format!("/telemetry?v={}", key.as_str().unwrap()));
    let (_, head, _) = server.raw(&data, &[]).await;
    assert!(!head.contains("last-modified"), "{head}");
    let tag = head
        .lines()
        .find_map(|l| l.strip_prefix("etag: "))
        .unwrap()
        .to_owned();
    assert_eq!(
        server.raw(&data, &[("If-None-Match", tag.clone())]).await.0,
        304
    );

    // Edits while it runs, twice in a row.
    let mut titles = vec![];
    for round in 0..2 {
        let request = id();
        let (_, answer) = server
            .send("POST", &case.api("/reparse"), json!({"request":request}))
            .await;
        assert_eq!(answer["status"], "ready");
        assert_eq!(answer["data_refresh"]["state"], "queued");
        while case.result(&request).is_null() {
            let title = format!("edit {round}-{}", titles.len());
            let bookmark = json!({"time":0.1,"title":title,"note":""});
            assert_eq!(
                server
                    .send("POST", &case.api("/bookmarks"), bookmark)
                    .await
                    .0,
                201
            );
            titles.push(title);
            for path in [
                case.api("/data"),
                case.api("/telemetry"),
                case.api("/track"),
                "/api/tracks".into(),
            ] {
                assert_eq!(server.get(&path).await.0, 200, "{path}");
            }
            let range = [("Range", "bytes=0-99".to_owned())];
            assert_eq!(
                server.raw(&case.api("/video?source=front"), &range).await.0,
                206
            );
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
        assert_eq!(case.ended(&request).await["outcome"], "done");
    }
    case.tidy().await;

    let now = case.meta();
    assert_eq!(now["drive_events"]["gen"], now["conversion_id"]);
    assert_eq!(
        server.get(&case.api("")).await.1["drive_events"],
        now["drive_events"]
    );
    kept(&files, &case.files(), true);
    assert_eq!(case.files().len(), files.len());
    assert_ne!(now["conversion_id"], meta["conversion_id"]);
    assert_eq!(
        now["conversion_revision"].as_u64().unwrap(),
        meta["conversion_revision"].as_u64().unwrap_or(0) + 2
    );
    for key in [
        "status",
        "files",
        "content_hashes",
        "tags",
        "name",
        "uploaded",
        "videos",
        "video_codecs",
        "video_origins",
        "video_downloads",
        "duration",
        "warnings",
        "prepared_thumbnail",
        "drive_summary",
        "has_track",
    ] {
        assert_eq!(now[key], meta[key], "{key}");
    }
    let found = now["bookmarks"].as_array().unwrap();
    assert!(found.iter().any(|b| b["title"] == "kept"));
    for title in &titles {
        assert!(found.iter().any(|b| b["title"] == **title), "{title}");
    }
    let mut fresh = ["data", "telemetry"].map(|n| case.replay(n));
    assert_eq!(fresh[0]["key"], now["conversion_id"]);
    fresh[0]["key"] = replay[0]["key"].clone();
    assert_eq!(fresh, replay);
    assert_eq!(
        fs::read(case.published().join("summary.json")).unwrap(),
        summary
    );

    // Even a file dated like the old one is not taken for it.
    let old = fs::FileTimes::new()
        .set_modified(std::time::UNIX_EPOCH + Duration::from_secs(files["data.json.gz"].2 as u64));
    fs::File::open(case.published().join("data.json.gz"))
        .unwrap()
        .set_times(old)
        .unwrap();
    let conditions = [
        ("If-None-Match", tag),
        (
            "If-Modified-Since",
            "Fri, 31 Dec 2100 23:59:59 GMT".to_owned(),
        ),
    ];
    let (status, _, body) = server.raw(&data, &conditions).await;
    assert_eq!(status, 200);
    assert!(body.starts_with(&[0x1f, 0x8b]));
    assert_eq!(server.raw(&case.api("/data"), &conditions).await.0, 200);
    let (status, stale) = server.get(&telemetry(&replay[0]["key"])).await;
    assert_eq!((status, &stale["code"]), (409, &json!("replay_changed")));
    assert_eq!(server.get(&telemetry(&now["conversion_id"])).await.0, 200);
    let row = server.row(&case.id).await;
    assert_eq!(row["status"], "ready");
    assert!(row.get("reparse").is_none() && row.get("data_key").is_none());
    assert_eq!(row["data_refresh"]["results"].as_object().unwrap().len(), 2);
    assert!(row["data_refresh"].get("state").is_none());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_share_without_links_gets_exact_copies_and_other_errors_change_nothing() {
    join_all(
        [
            ("retire_now,link_exdev", "done"),
            ("retire_now,link_eopnotsupp", "done"),
            ("retire_now,link_eperm", "done"),
            ("retire_now,link_eio", "failed"),
        ]
        .map(async |(inject, outcome)| {
            let case = Case::new();
            let server = Server::start(
                &case.root(),
                Faults {
                    inject,
                    ..Default::default()
                },
            )
            .await;
            let (files, at) = (case.files(), case.published());
            assert_eq!(case.refresh(&server).await["outcome"], outcome, "{inject}");
            case.tidy().await;
            kept(&files, &case.files(), outcome == "failed");
            assert_eq!(case.published() == at, outcome == "failed", "{inject}");
            assert_eq!(server.get(&case.api("/data")).await.0, 200);
        }),
    )
    .await;
    // A full share in the middle of a copy: the published result stays and the job waits.
    let case = Case::new();
    let faults = Faults {
        inject: "retire_now,link_exdev,carry_enospc",
        ..Default::default()
    };
    let server = Server::start(&case.root(), faults).await;
    let files = case.files();
    server
        .send("POST", &case.api("/reparse"), Value::Null)
        .await;
    until("the wait", async || {
        server.get("/api/logs").await.1["data_refresh_wait"] == "prepared"
    })
    .await;
    case.tidy().await;
    assert_eq!(case.files(), files);
    assert_eq!(
        server.row(&case.id).await["data_refresh"]["state"],
        "queued"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_kill_at_any_point_leaves_one_whole_result_and_the_job_ends_after_restart() {
    join_all(
        [
            ("data_only_decoded", false),
            ("reparse_journaled", false),
            ("reparse_before_install", false),
            ("reparse_installed", false),
            ("reparse_before_save", false),
            ("reparse_saved", true),
            ("reparse_retired", true),
        ]
        .map(async |(point, switched)| {
            let case = Case::new();
            let (files, at) = (case.files(), case.published());
            let request = id();
            let crash = Faults {
                crash: Some(point),
                ..Default::default()
            };
            let server = Server::start(&case.root(), crash).await;
            server
                .send("POST", &case.api("/reparse"), json!({"request":request}))
                .await;
            server.parked(point).await;
            drop(server);
            assert_eq!(case.published() != at, switched, "{point}");
            kept(&files, &case.files(), true);
            let again = Faults {
                inject: "retire_now",
                ..Default::default()
            };
            let server = Server::start(&case.root(), again).await;
            assert_eq!(server.get(&case.api("/data")).await.0, 200, "{point}");
            assert_eq!(case.ended(&request).await["outcome"], "done", "{point}");
            case.tidy().await;
            assert_ne!(case.published(), at, "{point}");
            kept(&files, &case.files(), true);
        }),
    )
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_save_that_may_have_happened_is_settled_by_the_file() {
    let case = Case::new();
    let faults = Faults {
        inject: "retire_now,reparse_meta_sync",
        ..Default::default()
    };
    let server = Server::start(&case.root(), faults).await;
    let (files, at) = (case.files(), case.published());
    assert_eq!(case.refresh(&server).await["outcome"], "done");
    case.tidy().await;
    assert_ne!(case.published(), at);
    kept(&files, &case.files(), true);
    // The server answers from the same result as the file.
    let (_, data) = server.get(&case.api("/data")).await;
    assert_eq!(data["key"], case.meta()["conversion_id"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_running_job_is_guarded_and_can_be_cancelled_per_request_or_deleted() {
    let parked = Faults {
        crash: Some("data_only_decoded"),
        inject: "retire_now",
    };
    let cancelled = async {
        let case = Case::new();
        let server = Server::start(&case.root(), parked).await;
        let files = case.files();
        let (one, two) = (id(), id());
        for request in [&one, &two, &one] {
            let body = json!({"request":request,"ids":[case.id]});
            server.send("POST", "/api/logs/reparse", body).await;
        }
        server.parked("data_only_decoded").await;
        assert!(server.worker().is_some());
        // Neither removal nor a storage move touches the result in use.
        assert_eq!(
            server
                .send("DELETE", &case.api("/prepared"), Value::Null)
                .await
                .0,
            409
        );
        let local = json!({"direction":"local"});
        server
            .send("POST", "/api/settings/prepared/move", local)
            .await;
        until("the move", async || {
            server.get("/api/settings/prepared/move").await.1["state"] != "running"
        })
        .await;
        assert_eq!(
            server.get("/api/settings/prepared/move").await.1["skipped"],
            1
        );
        // One tab gives up; the other still waits.
        let cancel = async |request: &str| {
            server
                .send(
                    "POST",
                    "/api/logs/reparse/cancel",
                    json!({"request":request}),
                )
                .await
                .1
        };
        assert_eq!(cancel(&one).await["cancelled"], json!([case.id]));
        assert_eq!(case.result(&one)["outcome"], "cancelled");
        assert_eq!(
            server.row(&case.id).await["data_refresh"]["requests"],
            json!([two])
        );
        assert!(server.worker().is_some());
        assert_eq!(cancel(&two).await["cancelled"], json!([case.id]));
        until("the child to stop", async || server.worker().is_none()).await;
        case.tidy().await;
        assert_eq!(case.files(), files);
        assert_eq!(server.get("/api/progress").await.1["progress"], json!({}));
        // The late copy of a cancelled request does not start it again.
        let (_, late) = server
            .send(
                "POST",
                "/api/logs/reparse",
                json!({"request":one,"ids":[case.id]}),
            )
            .await;
        assert_eq!(late["joined"], json!([case.id]));
        assert!(case.meta()["reparse"].get("job").is_none());
    };
    let deleted = async {
        let case = Case::new();
        let server = Server::start(&case.root(), parked).await;
        server
            .send("POST", &case.api("/reparse"), Value::Null)
            .await;
        server.parked("data_only_decoded").await;
        assert_eq!(
            server.send("DELETE", &case.api(""), Value::Null).await.0,
            200
        );
        assert!(server.worker().is_none());
        assert!(!case.folder().exists());
        until("the share to be emptied", async || {
            case.generations().is_empty()
        })
        .await;
    };
    let killed = async {
        let case = Case::new();
        let server = Server::start(&case.root(), parked).await;
        let files = case.files();
        let request = id();
        server
            .send("POST", &case.api("/reparse"), json!({"request":request}))
            .await;
        for attempt in 1..=3 {
            server.parked("data_only_decoded").await;
            fs::remove_file(&server.marker).unwrap();
            let worker = server.worker().unwrap();
            // SAFETY: plain kill(2) on the worker pid read from /proc just now.
            assert_eq!(unsafe { libc::kill(worker, libc::SIGKILL) }, 0);
            if attempt < 3 {
                until("the retry", async || {
                    case.meta()["reparse"]["job"]["retries"] == attempt
                })
                .await;
                assert!(case.meta()["reparse"]["job"]["retry_at"].is_f64());
            }
        }
        assert_eq!(case.ended(&request).await["code"], "reparse_out_of_memory");
        assert_eq!(case.files(), files);
        let row = server.row(&case.id).await;
        assert_eq!(
            (&row["status"], &row["data_refresh"]["state"]),
            (&json!("ready"), &json!("failed"))
        );
    };
    // A camera added meanwhile needs a full conversion, which makes the data again as well.
    let widened = async {
        let case = Case::new();
        let server = Server::start(&case.root(), parked).await;
        let request = id();
        server
            .send("POST", &case.api("/reparse"), json!({"request":request}))
            .await;
        server.parked("data_only_decoded").await;
        let log = fs::read(case.folder().join("rlog.zst")).unwrap();
        let wide = fs::read(case.folder().join("fcamera.hevc")).unwrap();
        let name = |kind: &str| format!("00000001--aaaaaaaaaa--0--{kind}");
        let files = json!({"files":[{"name":name("rlog.zst"),"size":log.len()},
            {"name":name("ecamera.hevc"),"size":wide.len()}]});
        let (status, session) = server.send("POST", "/api/uploads", files).await;
        assert_eq!(status, 201, "{session}");
        let upload = format!("/api/uploads/{}", session["id"].as_str().unwrap());
        for (i, data) in [&log, &wide].into_iter().enumerate() {
            let path = format!("{upload}/files/{i}?offset=0");
            assert_eq!(http(server.ui, "PUT", &path, &csrf(), data).await.0, 200);
        }
        let (status, added) = server
            .send("POST", &format!("{upload}/finish"), Value::Null)
            .await;
        assert_eq!(
            (status, &added["updated"][0]["id"]),
            (201, &json!(case.id)),
            "{added}"
        );
        assert_eq!(case.ended(&request).await["code"], "superseded");
        until("the child to stop", async || server.worker().is_none()).await;
        let meta = case.meta();
        assert_eq!(meta["status"], "unconverted");
        assert_eq!(meta["files"]["ecamera.hevc"], name("ecamera.hevc"));
        assert_eq!(meta["bookmarks"][0]["title"], "kept");
        // Nothing of the abandoned result was published.
        until("the staging to go", async || {
            fs::read_dir(case.folder()).unwrap().all(|e| {
                let name = e.unwrap().file_name().into_string().unwrap();
                !name.starts_with(".convert-") && !name.starts_with(".staging")
            })
        })
        .await;
        assert!(case.generations().len() <= 1);
    };
    tokio::join!(cancelled, deleted, killed, widened);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_log_or_result_that_does_not_fit_is_refused_and_kept() {
    async fn check(edit: impl Fn(&Case), code: &str) {
        let case = Case::new();
        edit(&case);
        let faults = Faults {
            inject: "retire_now",
            ..Default::default()
        };
        let server = Server::start(&case.root(), faults).await;
        let files = case.files();
        assert_eq!(case.refresh(&server).await["code"], code);
        case.tidy().await;
        assert_eq!(case.files(), files, "{code}");
        assert_eq!(server.get(&case.api("/data")).await.0, 200);
    }
    let change = |case: &Case, f: &dyn Fn(&mut Value)| {
        let mut meta = case.meta();
        f(&mut meta);
        case.write(&meta);
    };
    let log = |case: &Case, bytes: &[u8]| {
        fs::write(case.folder().join("rlog.zst"), bytes).unwrap();
        change(case, &|m| {
            m["content_hashes"]["rlog.zst"] = json!({"size":bytes.len(),"sha256":hex(bytes)});
        });
    };
    let replay = |case: &Case, f: &dyn Fn(&mut Value)| {
        let mut data = case.replay("data");
        f(&mut data);
        logs::write_gzip(&case.published().join("data.json.gz"), &data).unwrap();
    };
    tokio::join!(
        check(
            |c| fs::write(c.folder().join("rlog.zst"), b"other content").unwrap(),
            "reparse_log_corrupt"
        ),
        check(
            |c| change(c, &|m| m["content_hashes"] = json!({})),
            "reparse_unsupported"
        ),
        check(|c| log(c, b"not a log"), "reparse_failed"),
        check(
            |c| replay(c, &|d| {
                d.as_object_mut().unwrap().remove("logStart");
            }),
            "reparse_unsupported"
        ),
        check(
            |c| replay(c, &|d| d["timelineStartedAt"] =
                json!(d["timelineStartedAt"].as_f64().unwrap() + 0.01)),
            "reparse_unsupported"
        ),
        check(
            |c| fs::write(c.published().join("later-addition.bin"), b"?").unwrap(),
            "reparse_unsupported"
        ),
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_lost_share_makes_the_job_wait() {
    let case = Case::new();
    let server = Server::start(&case.root(), Faults::default()).await;
    let away = case.temp.path().join("away");
    fs::rename(case.share(), &away).unwrap();
    server
        .send("POST", &case.api("/reparse"), Value::Null)
        .await;
    until("the wait", async || {
        server.get("/api/logs").await.1["data_refresh_wait"] == "prepared"
    })
    .await;
    assert_eq!(case.meta()["reparse"]["job"]["state"], "queued");
    assert_eq!(case.meta()["status"], "ready");
    fs::rename(&away, case.share()).unwrap();
    assert_eq!(server.get(&case.api("/data")).await.0, 200);
}

/// Requests against the application itself, with no scheduler running.
#[tokio::test]
async fn requests_are_judged_one_by_one_and_withdrawn_by_their_own_name() {
    let tmp = tempfile::tempdir().unwrap();
    let app = common::open(tmp.path()).await;
    let server = common::serve(app.clone()).await;
    let send = async |path: &str, body: Value| {
        http(
            server.ui,
            "POST",
            path,
            &csrf(),
            body.to_string().as_bytes(),
        )
        .await
    };
    let add = async |edit: &dyn Fn(&mut Value)| {
        let record = id();
        fs::create_dir(tmp.path().join(&record)).unwrap();
        let mut meta = json!({"id":record,"name":record,"status":"ready","uploaded":1,"files":{},
            "conversion_id":id(),"prepared_nas":{"share":"/share/nas/x","generation":id()},
            "storage":{"rlog.zst":{"location":"gdrive","file_id":"f","bytes":1,"sha256":"0"}}});
        edit(&mut meta);
        app.store.save_meta(meta).await.unwrap();
        record
    };
    let good = [add(&|_| {}).await, add(&|_| {}).await, add(&|_| {}).await];
    let unconverted = add(&|m| m["status"] = json!("unconverted")).await;
    let stale = add(&|m| m["prepared_stale"] = json!(true)).await;
    let local = add(&|m| {
        m.as_object_mut().unwrap().remove("prepared_nas");
    })
    .await;
    let gone = add(&|m| m["storage"]["rlog.zst"]["location"] = json!("removed")).await;
    let nowhere = add(&|m| m["storage"] = json!({})).await;
    // Not named in the index's locations, yet its copy on Drive is known.
    let copied = add(&|m| {
        m["storage"] =
            json!({"rlog.zst":{"location":"local","remote":{"backend":"gdrive","file_id":"f"}}});
    })
    .await;
    let missing = id();

    for (record, code) in [
        (&unconverted, "reparse_not_ready"),
        (&stale, "reparse_not_ready"),
        (&local, "reparse_local_unsupported"),
        (&gone, "reparse_log_missing"),
        (&nowhere, "reparse_log_missing"),
    ] {
        let (status, body) = send(&format!("/api/logs/{record}/reparse"), json!({})).await;
        assert_eq!((status, &body["error"]), (409, &json!(code)));
        assert!(body["message"].is_string());
        assert!(
            app.store
                .meta(record)
                .await
                .unwrap()
                .get("reparse")
                .is_none()
        );
    }
    assert_eq!(
        send(&format!("/api/logs/{missing}/reparse"), json!({}))
            .await
            .0,
        404
    );

    let (a, b) = (id(), id());
    let all = [
        &good[0],
        &good[1],
        &unconverted,
        &local,
        &gone,
        &copied,
        &missing,
    ];
    let (status, body) = send("/api/logs/reparse", json!({"request":a,"ids":all})).await;
    assert_eq!(status, 200);
    assert_eq!(body["queued"], json!([good[0], good[1], copied]));
    let reasons = body["skipped"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["reason"].as_str().unwrap());
    assert_eq!(
        reasons.collect::<Vec<_>>(),
        [
            "reparse_not_ready",
            "reparse_local_unsupported",
            "reparse_log_missing",
            "not_found"
        ]
    );
    let (_, body) = send(
        "/api/logs/reparse",
        json!({"request":b,"ids":[good[1],good[2]]}),
    )
    .await;
    assert_eq!(
        (&body["joined"], &body["queued"]),
        (&json!([good[1]]), &json!([good[2]]))
    );

    // Withdrawing `a` leaves what `b` asked for, also where both did.
    let (_, body) = send("/api/logs/reparse/cancel", json!({"request":a})).await;
    assert_eq!(body["cancelled"].as_array().unwrap().len(), 3);
    let job = async |record: &str| app.store.meta(record).await.unwrap()["reparse"]["job"].clone();
    assert_eq!(job(&good[0]).await, Value::Null);
    assert_eq!(job(&good[1]).await["requests"], json!([b]));
    assert_eq!(job(&good[2]).await["requests"], json!([b]));
    let (_, body) = send(
        "/api/logs/reparse/cancel",
        json!({"request":b,"ids":[good[1]]}),
    )
    .await;
    assert_eq!(body["cancelled"], json!([good[1]]));
    assert_eq!(job(&good[2]).await["state"], "queued");

    // The states a page needs, and nothing internal.
    let (_, list) = http(server.ui, "GET", "/api/logs?view=summary", &[], b"").await;
    let row = |id: &str| {
        let rows = list["logs"].as_array().unwrap();
        rows.iter().find(|r| r["id"] == id).unwrap().clone()
    };
    assert_eq!(
        row(&good[2])["data_refresh"],
        json!({"state":"queued","requests":[b]})
    );
    assert_eq!(
        row(&good[1])["data_refresh"]["results"],
        json!({a.as_str():"cancelled",b.as_str():"cancelled"})
    );
    assert!(row(&good[2]).get("reparse").is_none());
    assert!(row(&local).get("data_refresh").is_none());

    // Waiting jobs survive a restart as they are, and a running one waits again.
    let mut meta = app.store.meta(&good[2]).await.unwrap();
    meta["reparse"]["job"]["state"] = json!("running");
    meta["reparse"]["job"]["generation"] = json!(id());
    assert!(roadviewer_hars::reparse::running(&meta));
    app.store.save_meta(meta).await.unwrap();
    // Another decision about its data ends the job for whoever asked.
    let path = format!("/api/logs/{}/prepared", copied);
    send("/api/logs/reparse", json!({"request":id(),"ids":[copied]})).await;
    let (status, _) = http(server.ui, "DELETE", &path, &csrf(), b"").await;
    assert_eq!(
        status, 503,
        "its share is not mounted, so nothing was removed"
    );
    assert_eq!(job(&copied).await["state"], "queued");
    drop((server, app));
    let app = common::open(tmp.path()).await;
    let after = app.store.meta(&good[2]).await.unwrap()["reparse"]["job"].clone();
    assert_eq!(
        (&after["state"], &after["requests"]),
        (&json!("queued"), &json!([b]))
    );
    assert!(after.get("generation").is_none());

    // Malformed requests change nothing; a part holds at most 500.
    let server = common::serve(app.clone()).await;
    let many = (0..501).map(|_| id()).collect::<Vec<_>>();
    for (path, body) in [
        ("/api/logs/reparse", json!({"request":b,"ids":many})),
        ("/api/logs/reparse", json!({"request":b,"ids":[]})),
        (
            "/api/logs/reparse",
            json!({"request":"../x","ids":[good[0]]}),
        ),
        ("/api/logs/reparse", json!({"request":b,"ids":["../x"]})),
        ("/api/logs/reparse/cancel", json!({"ids":[good[2]]})),
    ] {
        let sent = http(
            server.ui,
            "POST",
            path,
            &csrf(),
            body.to_string().as_bytes(),
        )
        .await;
        assert_eq!(sent.0, 400, "{path} {}", sent.1);
    }
    let unsigned = http(server.ui, "POST", "/api/logs/reparse", &[], b"{}").await;
    assert_eq!(unsigned.0, 403);
    let device = http(server.device, "POST", "/api/logs/reparse", &csrf(), b"{}").await;
    assert_eq!(device.0, 404, "not part of the device API");
}

#[test]
fn a_recording_is_not_evicted_while_its_data_is_made() {
    use roadviewer_hars::storage::{Guards, Protection, RecordFacts, eviction_protection};
    let protection = |state: &str| {
        let meta = json!({"id":id(),"name":"00000001--aaaaaaaaaa--0","status":"ready",
            "reparse":{"job":{"state":state,"requests":[id()]}}});
        let facts = RecordFacts::from_meta(&meta, &Default::default(), 1);
        eviction_protection(&facts, std::slice::from_ref(&facts), &Guards::default())
    };
    assert_eq!(protection("running"), Some(Protection::Converting));
    // Waiting jobs may be many and long; they do not keep the disk full.
    assert_eq!(protection("queued"), None);
}

/// One slot for both kinds of work: neither runs beside the other, and a full conversion goes first.
#[tokio::test(flavor = "multi_thread")]
async fn a_full_conversion_shares_the_slot_and_goes_first() {
    let case = Case::new();
    let other = id();
    let folder = case.root().join(&other);
    fs::create_dir(&folder).unwrap();
    let mut meta = case.meta();
    for name in meta["files"].as_object().unwrap().keys() {
        fs::copy(case.folder().join(name), folder.join(name)).unwrap();
    }
    meta = json!({"id":other,"name":"00000002--aaaaaaaaaa--0","status":"unconverted","uploaded":2.0,
        "files":meta["files"],"content_hashes":meta["content_hashes"]});
    fs::write(folder.join("meta.json"), meta.to_string()).unwrap();
    let state = |key: &str| -> Value {
        let text = fs::read(folder.join("meta.json")).unwrap();
        serde_json::from_slice::<Value>(&text).unwrap()[key].clone()
    };
    let convert = format!("/api/logs/{other}/convert");

    let parked = Faults {
        crash: Some("data_only_decoded"),
        ..Default::default()
    };
    let server = Server::start(&case.root(), parked).await;
    assert_eq!(server.get("/api/logs").await.1["concurrency"], 1);
    let request = id();
    let body = json!({"request":request});
    server
        .send("POST", &case.api("/reparse"), body.clone())
        .await;
    server.parked("data_only_decoded").await;
    assert_eq!(server.send("POST", &convert, Value::Null).await.0, 200);
    tokio::time::sleep(Duration::from_secs(3)).await;
    assert_eq!(state("status"), "queued", "the slot is taken");
    drop(server);

    // Both wait at the restart.
    let server = Server::start(&case.root(), Faults::default()).await;
    until("both to end", async || {
        let refreshed = case.result(&request);
        if state("status") != "ready" {
            assert!(refreshed.is_null(), "the full conversion goes first");
            assert_ne!(case.meta()["reparse"]["job"]["state"], "running");
        }
        refreshed["outcome"] == "done"
    })
    .await;
    assert_eq!(state("status"), "ready");
    assert_eq!(server.get(&case.api("/data")).await.0, 200);
}

/// Storage errors after a rename: what is on disk is found out without a restart.
#[tokio::test(flavor = "multi_thread")]
async fn an_error_after_a_rename_does_not_block_the_recording_until_a_restart() {
    let journal = async {
        let case = Case::new();
        let faults = Faults {
            inject: "retire_now,reparse_journal_sync",
            ..Default::default()
        };
        let server = Server::start(&case.root(), faults).await;
        let (files, at) = (case.files(), case.published());
        assert_eq!(case.refresh(&server).await["code"], "reparse_failed");
        assert_eq!(
            (case.published(), case.files()),
            (at.clone(), files.clone())
        );
        assert_eq!(case.refresh(&server).await["outcome"], "done");
        case.tidy().await;
        assert_ne!(case.published(), at);
        kept(&files, &case.files(), true);
    };
    let unknown = async {
        let case = Case::new();
        let faults = Faults {
            inject: "retire_now,reparse_meta_sync,reparse_adopt",
            ..Default::default()
        };
        let server = Server::start(&case.root(), faults).await;
        let (files, at) = (case.files(), case.published());
        // The save did happen, and the attempt does not write the previous result over it.
        assert_eq!(case.refresh(&server).await["outcome"], "done");
        let first = case.published();
        assert_ne!(first, at);
        case.tidy().await;
        assert_eq!(case.published(), first);
        let (_, data) = server.get(&case.api("/data")).await;
        assert_eq!(data["key"], case.meta()["conversion_id"]);
        assert_eq!(case.refresh(&server).await["outcome"], "done");
        case.tidy().await;
        assert_ne!(case.published(), first);
        kept(&files, &case.files(), true);
    };
    tokio::join!(journal, unknown);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_waiting_job_ends_when_its_data_moves_to_local_storage() {
    let case = Case::new();
    let wait = |request: &str, retry_at: Option<f64>| {
        let mut meta = case.meta();
        meta["reparse"]["job"] =
            json!({"state":"queued","requests":[request],"queued_at":1.0,"retries":0});
        if let Some(at) = retry_at {
            meta["reparse"]["job"]["retry_at"] = json!(at);
        }
        case.write(&meta);
    };
    // Not due for long, so that it certainly still waits when the move comes.
    let moved = id();
    wait(&moved, Some(1e12));
    let server = Server::start(&case.root(), Faults::default()).await;
    assert_eq!(
        server.row(&case.id).await["data_refresh"]["state"],
        "queued"
    );
    server
        .send(
            "POST",
            "/api/settings/prepared/move",
            json!({"direction":"local"}),
        )
        .await;
    until("the move", async || {
        server.get("/api/settings/prepared/move").await.1["state"] != "running"
    })
    .await;
    assert!(prepared::location(&case.meta()).unwrap().is_none());
    assert_eq!(case.result(&moved)["code"], "reparse_local_unsupported");
    assert!(case.meta()["reparse"].get("job").is_none());
    drop(server);

    // One an earlier build left waiting on local data ends after a start.
    let left = id();
    wait(&left, None);
    let server = Server::start(&case.root(), Faults::default()).await;
    assert_eq!(case.ended(&left).await["code"], "reparse_local_unsupported");
    assert_eq!(server.get(&case.api("/data")).await.0, 200);
    assert_eq!(server.row(&case.id).await["status"], "ready");
}
