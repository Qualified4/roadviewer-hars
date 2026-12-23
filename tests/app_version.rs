//! The version the executable runs as: HARS_VERSION names every page and asset address, and a server without a usable
//! version stops before it opens its data folder. Real executable, one process per case.
#![cfg(unix)]
mod common;
use common::{read_all, request_bytes, web};
use serde_json::{Value, json};
use std::{
    ffi::{OsStr, OsString},
    net::SocketAddr,
    os::unix::ffi::OsStringExt,
    path::Path,
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};
use tokio::io::AsyncWriteExt;

const RECORD: &str = "0123456789abcdef0123456789abcdef";
const IMMUTABLE: &str = "public, max-age=31536000, immutable";

struct Server(Child);
impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn free_address() -> SocketAddr {
    std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
}

fn command(root: &Path, version: Option<&OsStr>, ui: SocketAddr) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_roadviewer-hars"));
    command
        .env("HARS_DATA", root)
        .env("HARS_WEB", web())
        .env("HARS_INGRESS_ONLY", "0")
        .env("HARS_BIND", ui.to_string())
        .env("HARS_DEVICE_BIND", free_address().to_string())
        .env_remove("HARS_VERSION")
        .stdin(Stdio::null());
    if let Some(version) = version {
        command.env("HARS_VERSION", version);
    }
    command
}

async fn get(ui: SocketAddr, path: &str) -> Option<(u16, String, String)> {
    let mut stream = tokio::net::TcpStream::connect(ui).await.ok()?;
    stream
        .write_all(&request_bytes("GET", path, &[], b""))
        .await
        .ok()?;
    let raw = String::from_utf8_lossy(&read_all(&mut stream).await).into_owned();
    let (head, body) = raw.split_once("\r\n\r\n")?;
    let status = head.split(' ').nth(1)?.parse().ok()?;
    let cache = head
        .lines()
        .find_map(|line| {
            line.to_ascii_lowercase()
                .strip_prefix("cache-control: ")
                .map(str::to_owned)
        })
        .unwrap_or_default();
    Some((status, cache, body.to_owned()))
}

async fn start(root: &Path, version: Option<&str>) -> (Server, SocketAddr) {
    std::fs::create_dir_all(root.join(RECORD)).unwrap();
    std::fs::write(
        root.join(RECORD).join("meta.json"),
        json!({"id":RECORD,"name":"synthetic","uploaded":1,"status":"unconverted","files":{}})
            .to_string(),
    )
    .unwrap();
    for _ in 0..5 {
        let ui = free_address();
        let mut server = Server(
            command(root, version.map(OsStr::new), ui)
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .unwrap(),
        );
        let begun = Instant::now();
        while begun.elapsed() < Duration::from_secs(30) && server.0.try_wait().unwrap().is_none() {
            if get(ui, "/health")
                .await
                .is_some_and(|(status, ..)| status == 200)
            {
                return (server, ui);
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
    panic!("server did not start");
}

#[tokio::test]
async fn a_development_build_runs_as_its_package_version() {
    let root = tempfile::tempdir().unwrap();
    let (_server, ui) = start(root.path(), None).await;
    let (_, _, body) = get(ui, "/health").await.unwrap();
    let health: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(health["version"], env!("CARGO_PKG_VERSION"));
}

#[tokio::test]
async fn a_configured_version_names_every_page_and_asset_address() {
    let root = tempfile::tempdir().unwrap();
    let (_server, ui) = start(root.path(), Some("9.9.9")).await;
    let (_, _, body) = get(ui, "/health").await.unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&body).unwrap()["version"],
        "9.9.9"
    );

    let package = env!("CARGO_PKG_VERSION");
    for page in [
        "/".to_owned(),
        "/?fragment=1".to_owned(),
        format!("/view/{RECORD}/"),
        format!("/view/{RECORD}/?fragment=1"),
    ] {
        let (status, cache, html) = get(ui, &page).await.unwrap();
        assert_eq!((status, cache.as_str()), (200, "no-store"), "{page}");
        assert!(html.contains("style.css?v=9.9.9"), "{page}");
        assert!(
            !html.contains(&format!("?v={package}")) && !html.contains("__VERSION__"),
            "{page}"
        );
    }
    for (path, cache) in [
        ("/?fragment=1&v=9.9.9".to_owned(), IMMUTABLE),
        (format!("/?fragment=1&v={package}"), "no-store"),
        ("/assets/tab-maps.js?v=9.9.9".to_owned(), IMMUTABLE),
        (
            format!("/assets/tab-maps.js?v={package}"),
            "public, max-age=31536000",
        ),
        ("/assets/tab-maps.js".to_owned(), "no-cache"),
    ] {
        let (status, served, _) = get(ui, &path).await.unwrap();
        assert_eq!((status, served.as_str()), (200, cache), "{path}");
    }
    let (_, _, navigation) = get(ui, "/assets/navigation.js?v=9.9.9").await.unwrap();
    assert!(
        navigation.contains("from './page-scope.js?v=9.9.9'")
            && !navigation.contains("__VERSION__")
    );
}

#[test]
fn an_unusable_version_stops_the_server_before_it_opens_anything() {
    let invalid = [
        "",
        " ",
        "0.0.0",
        " 9.9.9",
        "9.9.9 ",
        "9.9",
        "9.9.9-dev.1",
        "9.9.9\"><script>",
    ]
    .map(OsString::from)
    .into_iter()
    .chain([OsString::from_vec(vec![b'9', 0xff])]);
    for version in invalid {
        let root = tempfile::tempdir().unwrap();
        let ui = free_address();
        let mut server = Server(
            command(root.path(), Some(&version), ui)
                .stdout(Stdio::null())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap(),
        );
        let begun = Instant::now();
        let status = loop {
            if let Some(status) = server.0.try_wait().unwrap() {
                break status;
            }
            assert!(
                begun.elapsed() < Duration::from_secs(30),
                "{version:?}: still running"
            );
            std::thread::sleep(Duration::from_millis(20));
        };
        let mut error = String::new();
        std::io::Read::read_to_string(&mut server.0.stderr.take().unwrap(), &mut error).unwrap();
        assert!(!status.success(), "{version:?}");
        assert!(
            error.contains("cannot start: HARS_VERSION"),
            "{version:?}: {error}"
        );
        assert_eq!(
            std::fs::read_dir(root.path()).unwrap().count(),
            0,
            "{version:?}: data folder was touched"
        );
    }
}
