use crate::{
    archive::State as ArchiveState,
    error::{Result, bad},
    http::App,
    http_archive, listing,
    store::{now, sha},
    upload::Uploads,
};
use axum::{
    body::Bytes,
    extract::{Path, Query, State},
    http::{HeaderMap, HeaderValue, StatusCode, header as h},
    response::{IntoResponse, Response},
};
use flate2::{Compression, write::GzEncoder};
use serde_json::{Map, Value, json};
use std::{
    collections::BTreeMap,
    io::Write,
    sync::{Mutex, atomic::Ordering},
    time::Duration,
};

#[derive(Default)]
pub(crate) struct ListCache {
    views: [tokio::sync::Mutex<Option<ListResponse>>; 2],
    uploads: Mutex<(u64, u64)>,
}

struct ListResponse {
    revision: u64,
    etag: HeaderValue,
    body: EncodedBody,
}

pub(crate) struct EncodedBody {
    raw_json: Bytes,
    gzip_json: Bytes,
}

// The compression middleware must leave a negotiated representation alone, including identity.
#[derive(Clone)]
pub(crate) struct PreEncoded;

impl EncodedBody {
    pub(crate) fn new(raw: Vec<u8>) -> std::io::Result<Self> {
        let mut gzip = GzEncoder::new(Vec::new(), Compression::default());
        gzip.write_all(&raw)?;
        Ok(Self {
            raw_json: raw.into(),
            gzip_json: gzip.finish()?.into(),
        })
    }

    pub(crate) fn response(&self, content_type: &'static str, headers: &HeaderMap) -> Response {
        let gzip = accepts_encoding(headers, "gzip", true);
        let mut response = (
            [
                (h::CONTENT_TYPE, content_type),
                (h::VARY, "Accept-Encoding"),
            ],
            if gzip {
                self.gzip_json.clone()
            } else {
                self.raw_json.clone()
            },
        )
            .into_response();
        if gzip {
            response
                .headers_mut()
                .insert(h::CONTENT_ENCODING, HeaderValue::from_static("gzip"));
        }
        // Preserve the existing Brotli fallback for clients that only advertise br.
        if gzip || !accepts_encoding(headers, "br", false) {
            response.extensions_mut().insert(PreEncoded);
        }
        response
    }
}

fn accepts_encoding(headers: &HeaderMap, requested: &str, allow_wildcard: bool) -> bool {
    let mut wildcard = false;
    for entry in headers
        .get_all(h::ACCEPT_ENCODING)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
    {
        let mut parts = entry.split(';').map(str::trim);
        let coding = parts.next().unwrap_or("");
        let quality = parts
            .find_map(|p| p.strip_prefix("q=").or_else(|| p.strip_prefix("Q=")))
            .map_or(1.0, |q| q.parse::<f32>().unwrap_or(0.0));
        let allowed = quality > 0.0 && quality <= 1.0;
        if coding.eq_ignore_ascii_case(requested) {
            return allowed;
        }
        if coding == "*" {
            wildcard = allowed;
        }
    }
    allow_wildcard && wildcard
}

impl ListResponse {
    fn response(&self, headers: &HeaderMap) -> Response {
        let tag = self.etag.to_str().unwrap();
        let unprefixed = tag.trim_start_matches("W/");
        let matches = headers
            .get_all(h::IF_NONE_MATCH)
            .iter()
            .filter_map(|v| v.to_str().ok())
            .flat_map(|v| v.split(','))
            .map(str::trim)
            .any(|v| v == "*" || v.trim_start_matches("W/") == unprefixed);
        let mut response = if matches {
            (StatusCode::NOT_MODIFIED, [(h::VARY, "Accept-Encoding")]).into_response()
        } else {
            self.body.response("application/json", headers)
        };
        response.headers_mut().insert(h::ETAG, self.etag.clone());
        response
    }
}

pub(crate) async fn list(
    State(app): State<App>,
    Query(query): Query<BTreeMap<String, String>>,
    headers: HeaderMap,
) -> Result<Response> {
    let summary = query.get("view").is_some_and(|v| v == "summary");
    let mut view = app.list_cache.views[usize::from(summary)].lock().await;
    // The upload pill reflects active transfers, including expiry after 30 seconds of inactivity.
    let (_, uploads) = app.uploads.list_progress().await;
    {
        let mut last = app.list_cache.uploads.lock().unwrap();
        if *last != uploads {
            *last = uploads;
            app.store.invalidate_list();
        }
    }
    let revision = app.store.list_revision.load(Ordering::Acquire);
    if let Some(response) = view.as_ref().filter(|cached| cached.revision == revision) {
        return Ok(response.response(&headers));
    }

    // Stamp the generation before taking any snapshots: a write during the build makes this entry
    // ineligible on the next request. Holding the cache lock avoids duplicate cold builds.
    let pins = crate::storage::pins(&crate::storage::load_settings(&app.store.root).await?);
    let settings = app.store.processing.read().await.clone();
    let progress = app.jobs.progress.read().await.clone();
    let refresh_wait = app.jobs.reparse.waiting();
    let metas = app.store.records.read().await.clone();
    let share = if metas.values().any(http_archive::touched) {
        Some(http_archive::list_state(&app.archive).await)
    } else {
        None
    };
    let used = app.used.load(Ordering::Acquire);
    let app = app.clone();
    let cached = tokio::task::spawn_blocking(move || -> Result<_> {
        let ids = metas.keys().cloned().collect::<Vec<_>>();
        listing::forget_missing(&app.store.root, &ids);
        let mut logs = metas
            .into_iter()
            .map(|(id, meta)| {
                let mut row = list_row(&app, &id, &meta, share);
                row.insert("pinned".into(), json!(pins.contains(&id)));
                row.insert(
                    "progress".into(),
                    progress.get(&id).cloned().unwrap_or(Value::Null),
                );
                row
            })
            .collect::<Vec<_>>();
        listing::route_starts(&mut logs, now());
        listing::sort(&mut logs);
        if summary {
            logs.iter_mut().for_each(listing::summarize);
        }
        let mut value = json!({
            "uploads": Uploads::progress_json(uploads),
            "max_upload_mb": app.uploads.max_log / 1024 / 1024, "storage_used_bytes": used,
            "concurrency": settings["concurrency"], "auto_convert": settings["auto_convert"],
            "keep_original_video": settings["keep_original_video"]
        });
        if let Some(wait) = refresh_wait {
            value["data_refresh_wait"] = json!(wait);
        }
        value["logs"] = Value::Array(logs.into_iter().map(Value::Object).collect());
        if summary {
            value["view"] = json!("summary");
        }
        let bytes = serde_json::to_vec(&value).unwrap();
        // Identity and gzip describe the same JSON, with different wire bytes.
        let etag = format!("W/\"{}\"", &sha(&bytes)[..32]).parse().unwrap();
        Ok(ListResponse {
            revision,
            etag,
            body: EncodedBody::new(bytes)?,
        })
    })
    .await
    .map_err(|_| bad("invalid_list"))??;
    let response = cached.response(&headers);
    *view = Some(cached);
    Ok(response)
}

fn list_row(app: &App, id: &str, meta: &Value, share: Option<ArchiveState>) -> Map<String, Value> {
    let mut row = listing::row(&app.store.root.join(id), meta);
    row.extend(http_archive::list_fields(
        &app.archive,
        meta,
        share.filter(|_| http_archive::touched(meta)),
    ));
    row
}

pub(crate) async fn detail(
    State(app): State<App>,
    Path(id): Path<String>,
) -> Result<impl IntoResponse> {
    let meta = app.store.meta(&id).await?;
    let share = if http_archive::touched(&meta) {
        Some(http_archive::list_state(&app.archive).await)
    } else {
        None
    };
    let row = tokio::task::spawn_blocking(move || {
        let mut row = list_row(&app, &id, &meta, share);
        if let Some(events) = crate::drive_events::current(&meta) {
            row.insert("drive_events".into(), events.clone());
        }
        row
    })
    .await
    .map_err(|_| bad("invalid_list"))?;
    Ok(([(h::CACHE_CONTROL, "no-store")], axum::Json(row)))
}

pub(crate) async fn watch_disk(app: App) {
    let mut previous = None;
    let mut tick = tokio::time::interval(Duration::from_secs(10));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tick.tick().await;
        let expected = app.used.load(Ordering::Acquire);
        let ids = app.store.records.read().await.keys().cloned().collect();
        let root = app.store.root.clone();
        previous =
            match tokio::task::spawn_blocking(move || listing::scan(&root, ids, previous)).await {
                Ok(scan) => {
                    if scan.changed {
                        app.store.invalidate_list();
                    }
                    if let Ok(used) = scan.used {
                        app.publish_scan(expected, used);
                    }
                    Some(scan.snapshot)
                }
                Err(error) => {
                    tracing::warn!(%error,"disk_scan_failed");
                    listing::clear_root(&app.store.root);
                    app.store.invalidate_list();
                    None
                }
            };
    }
}

pub(crate) async fn watch_archive(app: App) {
    let mut previous = None;
    let mut tick = tokio::time::interval(Duration::from_secs(1));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tick.tick().await;
        let touched = {
            let _records = app.store.records.read().await;
            app.store.work.lock().unwrap().touched_count > 0
        };
        let state = if touched {
            Some(http_archive::list_state(&app.archive).await)
        } else {
            None
        };
        if previous != state {
            app.store.invalidate_list();
            previous = state;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        body::{Body, to_bytes},
        http::Request,
    };
    use tower::ServiceExt;

    #[tokio::test]
    async fn full_list_revalidates_when_conversion_progress_changes() {
        let root = tempfile::tempdir().unwrap();
        let app = App::open(root.path().to_owned(), "web".into(), false, 512)
            .await
            .unwrap();
        let id = crate::store::id();
        let dir = root.path().join(&id);
        std::fs::create_dir(&dir).unwrap();
        std::fs::write(dir.join("rlog.zst"), b"log").unwrap();
        app.store
            .save_meta(json!({"id":id,"name":"log","status":"queued","files":{}}))
            .await
            .unwrap();
        let router = crate::http::ingress(app.clone());
        let get_list = |etag: &str| {
            router.clone().oneshot(
                Request::get("/api/logs")
                    .header(h::IF_NONE_MATCH, etag)
                    .body(Body::empty())
                    .unwrap(),
            )
        };
        let mut etag = get_list("").await.unwrap().headers()[h::ETAG].clone();
        for stage in ["waiting_upload", "log_prepare", "waiting_memory"] {
            let progress = json!({"stage":stage,"percent":0});
            app.jobs.set_progress(&id, progress.clone()).await;
            let response = get_list(etag.to_str().unwrap()).await.unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            etag = response.headers()[h::ETAG].clone();
            let list: Value =
                serde_json::from_slice(&to_bytes(response.into_body(), 8192).await.unwrap())
                    .unwrap();
            assert_eq!(list["logs"][0]["progress"], progress);
            let revision = app.store.list_revision.load(Ordering::Acquire);
            app.jobs.set_progress(&id, progress).await;
            assert_eq!(app.store.list_revision.load(Ordering::Acquire), revision);
        }
    }

    #[tokio::test]
    async fn stale_drive_events_never_reach_lists_or_detail() {
        let root = tempfile::tempdir().unwrap();
        let app = App::open(root.path().to_owned(), "web".into(), false, 512)
            .await
            .unwrap();
        let id = crate::store::id();
        std::fs::create_dir(root.path().join(&id)).unwrap();
        app.store
            .save_meta(
                json!({"id":id,"name":"log","uploaded":1,"files":{},"status":"ready",
            "conversion_id":"new","drive_events":{"gen":"old","v":1,"items":[{"k":"brake"}]}}),
            )
            .await
            .unwrap();
        for path in [
            "/api/logs".into(),
            "/api/logs?view=summary".into(),
            format!("/api/logs/{id}"),
        ] {
            let response = crate::http::ingress(app.clone())
                .oneshot(Request::get(path).body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            let body: Value =
                serde_json::from_slice(&to_bytes(response.into_body(), 8192).await.unwrap())
                    .unwrap();
            let row = if body["logs"].is_array() {
                &body["logs"][0]
            } else {
                &body
            };
            assert_eq!(row["id"], id);
            assert!(row.get("drive_events").is_none() && row.get("event_counts").is_none());
        }
    }
    #[tokio::test]
    async fn summary_list_exposes_waiting_upload_and_prepared_stale() {
        let root = tempfile::tempdir().unwrap();
        let app = App::open(root.path().to_owned(), "web".into(), false, 512)
            .await
            .unwrap();
        let id = crate::store::id();
        let dir = root.path().join(&id);
        std::fs::create_dir(&dir).unwrap();
        std::fs::write(dir.join("rlog.zst"), b"log").unwrap();
        app.store
            .save_meta(json!({
                "id": id,
                "name": "000004ad--1122334455--0",
                "status": "queued",
                "files": {"rlog.zst": "000004ad--1122334455--0--rlog.zst"},
                "prepared_nas": {"share": "//nas/roadviewer", "path": "prepared/rec"},
                "prepared_files": {"data.json.gz": 41_943_040},
                "prepared_stale": true,
            }))
            .await
            .unwrap();
        let progress = json!({"stage": "waiting_upload", "percent": 0});
        app.jobs.set_progress(&id, progress.clone()).await;

        let router = crate::http::ingress(app);
        let response = router
            .oneshot(
                Request::get("/api/logs?view=summary")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let list: Value =
            serde_json::from_slice(&to_bytes(response.into_body(), 8192).await.unwrap()).unwrap();
        let row = &list["logs"][0];
        assert_eq!(row["status"], "queued");
        assert_eq!(row["progress"], progress);
        assert_eq!(row["prepared_stale"], true);
        assert_eq!(row["prepared_bytes"], 41_943_040);
    }

    #[tokio::test]
    async fn metadata_writes_and_bookmark_actions_advance_the_list_revision() {
        let root = tempfile::tempdir().unwrap();
        let app = App::open(root.path().to_owned(), "web".into(), false, 512)
            .await
            .unwrap();
        let id = crate::store::id();
        let dir = root.path().join(&id);
        std::fs::create_dir(&dir).unwrap();
        std::fs::write(dir.join("rlog.zst"), b"log").unwrap();
        let revision = || app.store.list_revision.load(Ordering::Acquire);
        let router = crate::http::ingress(app.clone());
        let get_list = || {
            router.clone().oneshot(
                Request::get("/api/logs?view=summary")
                    .body(Body::empty())
                    .unwrap(),
            )
        };
        // All writers of recording metadata, including upload finish and the archiver, call save_meta.
        let mut meta = json!({"id":id,"name":"first","uploaded":1,"status":"unconverted","duration":60,"files":{}});
        for patch in [
            json!({}),
            json!({"name":"renamed"}),
            json!({"status":"processing"}),
            json!({"status":"error"}),
            json!({"status":"ready"}),
            json!({"storage":{"rlog.zst":{"location":"gdrive","bytes":3}}}),
            json!({"storage":{}}),
        ] {
            let old_revision = revision();
            let old = get_list().await.unwrap();
            meta.as_object_mut()
                .unwrap()
                .extend(patch.as_object().unwrap().clone());
            app.store.save_meta(meta.clone()).await.unwrap();
            assert!(revision() > old_revision);
            let new = get_list().await.unwrap();
            assert_ne!(old.headers()[h::ETAG], new.headers()[h::ETAG]);
        }

        // Bookmarks are deliberately absent from both list views. They invalidate the list
        // generation even when recomputing it yields the same validator.
        let bookmarks = format!("/api/logs/{id}/bookmarks");
        let mut bookmark = bookmarks.clone();
        for (method, expected) in [
            ("POST", StatusCode::CREATED),
            ("PUT", StatusCode::OK),
            ("DELETE", StatusCode::OK),
        ] {
            let old_revision = revision();
            let old = get_list().await.unwrap();
            let result = router
                .clone()
                .oneshot(
                    Request::builder()
                        .method(method)
                        .uri(&bookmark)
                        .header("x-roadviewer-request", "1")
                        .header(h::CONTENT_TYPE, "application/json")
                        .body(Body::from(r#"{"time":1,"title":"test","note":""}"#))
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(result.status(), expected);
            assert!(revision() > old_revision);
            let new = get_list().await.unwrap();
            assert_eq!(old.headers()[h::ETAG], new.headers()[h::ETAG]);
            if method == "POST" {
                let bytes = to_bytes(result.into_body(), 1024).await.unwrap();
                let body: Value = serde_json::from_slice(&bytes).unwrap();
                bookmark = format!(
                    "{bookmarks}/{}",
                    body["bookmarks"][0]["id"].as_str().unwrap()
                );
            }
        }
    }

    #[tokio::test]
    async fn a_file_change_is_observed_by_the_disk_scan_outside_the_hit_path() {
        let root = tempfile::tempdir().unwrap();
        let app = App::open(root.path().to_owned(), "web".into(), false, 512)
            .await
            .unwrap();
        let id = crate::store::id();
        let dir = root.path().join(&id);
        std::fs::create_dir(&dir).unwrap();
        let media = dir.join("rlog.zst");
        std::fs::write(&media, b"1").unwrap();
        app.store
            .save_meta(json!({"id":id,"name":"test","status":"unconverted","uploaded":1}))
            .await
            .unwrap();
        let ids = [id];
        let before = listing::scan(root.path(), ids.to_vec(), None);
        let router = crate::http::ingress(app.clone());
        let request = |etag: Option<HeaderValue>| {
            let mut builder = Request::get("/api/logs?view=summary");
            if let Some(tag) = etag {
                builder = builder.header(h::IF_NONE_MATCH, tag);
            }
            router.clone().oneshot(builder.body(Body::empty()).unwrap())
        };
        let tag = request(None).await.unwrap().headers()[h::ETAG].clone();
        std::fs::write(&media, b"123").unwrap();
        assert_eq!(
            request(Some(tag.clone())).await.unwrap().status(),
            StatusCode::NOT_MODIFIED
        );
        let after = listing::scan(root.path(), ids.to_vec(), Some(before.snapshot));
        assert!(after.changed);
        app.store.invalidate_list();
        let response = request(Some(tag)).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body: Value =
            serde_json::from_slice(&to_bytes(response.into_body(), 4096).await.unwrap()).unwrap();
        assert_eq!(body["logs"][0]["bytes"], 3);
    }
}
