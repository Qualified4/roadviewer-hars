# Road Viewer device upload API v1

<!-- toc -->
**Contents**

- [Deployment and HTTPS](#deployment-and-https)
- [Pairing](#pairing)
- [HMAC request authentication](#hmac-request-authentication)
- [Batch/session creation](#batchsession-creation)
- [Chunks and resume](#chunks-and-resume)
- [Completion and cancellation](#completion-and-cancellation)
- [Optional extension: streaming SHA-256](#optional-extension-streaming-sha-256)
- [Revoke and authentication state](#revoke-and-authentication-state)
- [Storage limits, reservations and Pin](#storage-limits-reservations-and-pin)
- [Error handling](#error-handling)
- [Tests](#tests)
- [Testing without openpilot (PC / WSL)](#testing-without-openpilot-pc--wsl)
- [HTML browser test page](#html-browser-test-page)
- [Related documentation](#related-documentation)
<!-- /toc -->

[한국어](device-api.md) · English

Implementation reference: **Road Viewer 1.3.18**.

> This document describes Python Road Viewer 1.x. HARS 2.x implements the 53 API routes of Python 1.3.16, but implementation and test notes such as Gunicorn, Flask and the `tests/*.py` commands are those of Python 1.x. See the [implementation and validation status](hars/STATUS.md) for differences in HARS 2.x and [running and testing](hars/DEVELOPMENT.md) for its tests (Korean). Data paths are given for HARS (`/data/roadviewer-hars`).

This repository provides the Road Viewer server and web UI. Compatible device uploaders are maintained separately. Existing browser uploads and Home Assistant Ingress remain supported. One Gunicorn worker with multiple threads is required; do not add workers/replicas sharing this data directory.

## Deployment and HTTPS

Base URL: `https://<certificate-domain>:<WAN-port>` (no path prefix), for example `https://example.com:18443`.

1. Place a valid certificate and its private key in Home Assistant's `/ssl` directory (for example using an existing certificate/ACME add-on). Its SAN must cover the domain. Certificates do not bind a port number.
2. Road Viewer add-on options:
   ```yaml
   max_upload_mb: 512
   device_certfile: fullchain.pem
   device_keyfile: privkey.pem
   ```
   The certificate options are filenames directly under `/ssl`, not absolute paths. Road Viewer mounts `/ssl` read-only. It does not request or renew certificates. On startup it reads `GET http://supervisor/addons/self/info` to obtain `network["8443/tcp"]`. The internal Ingress network form edits only this app's mapping through `/addons/self/options` and explicitly requests its restart through `/addons/self/restart`. Default Supervisor permissions suffice; no manager role or host networking is used. If this lookup fails, external HTTPS stays disabled and Ingress shows a configuration error. There is no separate `device_api_enabled` option.
3. Open Road Viewer → 로그 업로드 → 외부 장치 연결. Turn on 외부 연결 to show the HTTPS port field, choose an unused host port such as **18443**, save, then click 지금 재시작. The mapping defaults to disabled (`null`); switching off and saving clears it. The form reads existing Supervisor mappings, distinguishes saved and active settings, and reconnects after the app restarts. It validates TLS before enabling or restarting. Missing/invalid TLS at actual startup still fails closed; correct the files or clear the mapping if the app cannot start. Uploads/playback may be interrupted; apply after work is finished.
4. UniFi: `WAN TCP 18443 → Home Assistant Green LAN IP TCP 18443` (the host mapping above). Alternatively choose host 18099 and forward `18443 → 18099`. Do not forward the Ingress HTTP port 8099 or private upstream 8098.
5. Verify DNS resolves to your WAN, certificate trust and firewall rules from outside your LAN. Certificate verification must remain enabled on the device.

TLS terminates at **Nginx inside the Road Viewer container on 8443**. Nginx forwards only `/api/device/` to **127.0.0.1:8098**. The same single Gunicorn worker also serves Ingress at 8099. The application checks the actual Gunicorn socket, not Host/X-Forwarded headers; the device listener cannot serve UI, assets, management APIs or browser upload endpoints. The Ingress listener rejects device API paths and keeps its existing Supervisor peer and mutation-header checks. The port number is not an authentication mechanism.

Nginx checks certificate file mtimes every minute via the startup supervisor and reloads a valid updated pair; existing TLS configuration stays active during a failed renewal. Access logs are disabled. Certificate files/master credentials must not be committed or shared. No CORS support is provided for the device API. The single static test page described below is served within the device namespace; it exposes no management UI or credentials.

Home Assistant configuration reference: [ports and SSL mounts](https://developers.home-assistant.io/docs/apps/configuration/).

## Pairing

In the Ingress UI, open **로그 업로드 → 외부 장치 연결 → 새 장치 연결**. A 96-bit random, 24-character uppercase hex code is shown with a countdown. It lasts **300 seconds**. Creating another code replaces the previous code. Cancel, expiry, a successful pair, or server restart invalidates it. A successful code is consumed under the same lock as credential creation. The UI shows waiting/paired/expired states. Pairing has a global limit of 10 valid-shape attempts/minute; at most 100 device records are retained.

`POST /api/device/pair`, `Content-Type: application/json`:

```json
{"code":"<24 uppercase hex characters>","metadata":{"name":"My comma","dongle_id":"optional identifier"}}
```

`metadata.name`: nonblank string, max 80 characters. `dongle_id`: optional string, max 80 characters. No other metadata fields. Dongle ID is descriptive, never a credential. Request <= 4096 bytes.

201 response, returned **once**:
```json
{"device_id":"<32 lowercase hex>","device_secret":"<64 lowercase hex>","algorithm":"HMAC-SHA256"}
```

The device must protect these values persistently. Neither is stored in browser localStorage. No UI/API can read back a device secret. If the response is lost, revoke that device and pair again.

Road Viewer stores a random 256-bit root secret in `/data/roadviewer-hars/.devices.json` with mode 0600, alongside device records, replay nonces and short-lived completion receipts. Per-device secrets are derived with HMAC-SHA256 from that root and the unique device ID; individual plaintext secrets are not recorded. HMAC verification cannot use only a one-way hash of the client key. A local persistent root secret is used rather than encryption with another colocated key; filesystem/backup protection remains essential. Compromise of this file compromises all device credentials. The file is retained by Home Assistant backups as authentication configuration; logs/video are excluded as before. Corrupt credential state is not silently reset.

## HMAC request authentication

Only session creation/reattachment uses long-term authentication. The secret is **never sent again**. All other upload operations use the short-lived token below.

`POST /api/device/uploads` requires:

| Header | Value |
|---|---|
| `X-RV-Device` | device_id |
| `X-RV-Timestamp` | decimal Unix UTC seconds, 10 digits |
| `X-RV-Nonce` | unique random 16–64 characters from `[A-Za-z0-9_-]`, at least 128 random bits recommended |
| `X-RV-Signature` | lowercase hex HMAC-SHA256 |
| `Content-Type` | application/json |
| `X-RV-Max-Chunk` | optional; largest chunk in bytes the device accepts (not signed) |

Timestamp must be within ±120 seconds of the server. Synchronize the device clock. Nonce replay is rejected for the entire timestamp acceptance interval, including restarts. Nonces are persisted before success; do not reuse a nonce after a connection failure or a validation/capacity error. Outstanding nonce records are capped at 10,000; expired entries are pruned on authentication.

Canonical string, UTF-8, **LF separators with no final LF**:
```text
RV1
<device_id>
<timestamp header exactly>
<nonce header exactly>
POST
/api/device/uploads
<lowercase SHA256 hex of exact request body bytes>
```

Signature key is the **ASCII bytes of the 64-character secret**, not hex-decoded bytes. Method is uppercase. No query string or alternate path spelling is accepted. JSON whitespace and encoding affect the body hash. Send exactly the bytes used to compute it.

Python standard-library signing example:
```python
import hashlib, hmac, json, secrets, time
body = json.dumps(batch, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
timestamp = str(int(time.time()))
nonce = secrets.token_urlsafe(18)
canonical = "\n".join(("RV1", device_id, timestamp, nonce, "POST",
                       "/api/device/uploads", hashlib.sha256(body).hexdigest()))
headers = {
    "Content-Type": "application/json",
    "X-RV-Device": device_id,
    "X-RV-Timestamp": timestamp,
    "X-RV-Nonce": nonce,
    "X-RV-Signature": hmac.new(device_secret.encode("ascii"),
        canonical.encode("utf-8"), hashlib.sha256).hexdigest(),
}
# HTTPS POST base_url + '/api/device/uploads', body=body, headers=headers.
```

## Batch/session creation

Signed `POST /api/device/uploads` body (<= 65,536 bytes):
```json
{
  "batch_id":"unique_batch_0123456789",
  "segments":[
    {
      "route":"00000395--0d0eda17c5",
      "segment":7,
      "files":[
        {"kind":"rlog.zst","size":123456,"sha256":"<64 lowercase hex>"},
        {"kind":"qcamera.ts","size":234567,"sha256":"<64 lowercase hex>"}
      ]
    }
  ]
}
```

- `batch_id`: 16–64 `[A-Za-z0-9_-]` characters, unique per device per batch. Save it with the manifest on the device.
- MP4 alternatives are `qcamera.mp4` (or `camera.mp4`, H.264), `fcamera.mp4`, and `ecamera.mp4` (HEVC). Use one format per camera. Existing camera files are not overwritten.
- 1–50 segments; each segment has one required `rlog.zst` and optional `qcamera.ts`, `fcamera.hevc` (high-quality front), and `ecamera.hevc` (wide). Missing optional files are simply omitted. Driver camera uploads are not accepted. No repeated route/segment or file kind. Video-only uploads are rejected; to attach video later send the matching rlog again with it (existing hash deduplication is reused).
- `route`: either 8 hex characters, `--`, 10 hex characters, or legacy `YYYY-MM-DD--HH-MM-SS` digit shape. Legacy timestamps are identifiers only, not validated driving times. No paths, slashes or arbitrary names.
- `segment`: integer 0–999999 (not string/bool).
- `size`: positive integer of actual file bytes. `sha256`: mandatory SHA256 of the complete file. Additional fields at batch/segment/file level are rejected.
- Device batches allow up to 200 files / 50 segments, **8 GiB total** and **2 GiB per video**. Each rlog must fit `max_upload_mb` (default 512 MiB). The browser upload total still uses `max_upload_mb`. All declared bytes participate in the same disk/quota reservations; these limits do not bypass available space, pin protection, or session timeouts. Split batches over 8 GiB client-side.
- HEVC originals must contain an Annex B parameter-set header. The conversion worker validates codec, dimensions, frame count and each camera's encode timestamps. It remuxes HEVC into MP4 (hvc1) without encoding and retains the verified MP4. Original-format downloads are remuxed on demand; no encoding runs on the driving device.
- Playback metadata includes `videos` keyed by `front`, `qcamera`, and `wide`, each with its own `start` and `duration` on the log timeline. The legacy `video` field points to the preferred available stream (front → qcamera → wide). `GET /api/logs/<id>/video?source=<key>` uses the existing Ingress authorization and HTTP Range behavior. Wide playback projects the shared 3D geometry using its own sensor and liveCalibration.wideFromDeviceEuler. Missing wide calibration or unsupported sensors disable that overlay with an explanation; front-camera projection is never substituted. Older prepared logs need reanalysis for wide calibration metadata. Camera-overlay objects do not use the road-panel forward-range limit.
- The server generates canonical flat names and UUID storage directories. Clients cannot select disk paths.

201 response:
```json
{
  "id":"<32 hex upload id>",
  "token":"<opaque random token>",
  "expires_at":1780000000.5,
  "idle_timeout_seconds":900,
  "chunk_size":2097152,
  "files":[{"index":0,"name":"00000395--0d0eda17c5--7--rlog.zst","size":123456,"received":0}]
}
```

`chunk_size` is the smaller of `X-RV-Max-Chunk` and the server maximum 8388608 (8 MiB; from 0.9.8 for both checksum modes). Without the header it is 262144 (256 KiB) so uploaders older than 0.9.1 keep working. The header can only lower what the server accepts, so it is not signed.

The session covers the **whole batch**. There are at most 32 live device sessions and 256 unexpired completion receipts globally. Absolute TTL is **7200 seconds** from first creation, never extended. Successful chunks refresh the 900-second idle deadline. Status polling does not extend it. Signed reattachment/token renewal preserves both the idle deadline and absolute expiry; it is not upload progress.

Repeat a signed creation with a **fresh nonce**, same batch_id and equivalent JSON metadata to recover after a lost response/restart: 200 with the same session and current offsets, but a newly issued token that invalidates the old token. Changed metadata with that batch_id returns 409 `batch_conflict`. Do not do this concurrently with chunk transfers. The server stores only a SHA256 digest of the random session token. Session tokens may only be sent in the Authorization header, never URL/query/body.

If already completed and its receipt is still valid: 200 `{"state":"completed","result":{...finish result...}}`. Receipts expire at the original session's absolute expiry. After expiry there is no permanent batch-id ledger; creating it again may upload again, with existing file-content deduplication on registration.

## Chunks and resume

All following requests require `Authorization: Bearer <token>` and HTTPS. No long-term HMAC or UI `X-RoadViewer-Request` header is needed.

- `GET /api/device/uploads/<id>` → `{id,state:"uploading",expires_at,files:[{index,name,size,received}]}`. Indices are the order of segments/files in the manifest. It reports persisted offsets; it does not reserve more space.
- `PUT /api/device/uploads/<id>/files/<index>?offset=<byte offset>` with raw binary body, `Content-Type: application/octet-stream`. Chunk length is 1–`chunk_size` bytes (server maximum 8 MiB) and cannot exceed declared file size. Upload sequentially per file; no overlapping concurrent writes to the same file (see the optional extension for parallel chunks). Different files may be sent concurrently (the server has 8 transfer slots in all). 200 `{"received":<offset after this chunk>}`.
- If a response is lost, GET status then continue at `received`. Repeating an already received identical range is accepted. A gap or changed data at an old offset returns 409 `offset_conflict`; query status. Offsets are byte counts, not chunk numbers. A conflicting chunk cannot overwrite old bytes; cancel/restart for a changed file.
- Partial data is retained across a network failure and an ordinary add-on restart within both deadlines. Startup removes browser/staging leftovers but preserves valid device manifests/chunks/reservations. Device credentials and replay checks survive restarts.

TLS protects chunks in flight; final SHA256 verifies the entire received file against HMAC-authenticated metadata.

## Completion and cancellation

`POST /api/device/uploads/<id>/finish` (empty body): all files must reach declared sizes, then their checksums must match. Registration reuses the browser upload engine, grouping, duplicate detection, optional video attachment and conversion queue. 201:
```json
{"logs":["new recording metadata objects"],"updated":["metadata of logs receiving video"],"duplicates":[{"id":"...","name":"...","video_differs":false}]}
```
The strings above stand for objects; actual new/updated metadata contain `id`, `name`, `uploaded`, `status`, `files`, etc. Use the arrays to distinguish new, updated and duplicate entries. Upload completion means originals are registered, not that conversion is complete. An `updated` entry with `original_restored: true` means a missing original camera file was restored beside an existing MP4 after matching its cached original SHA256. The existing conversion state, MP4 and analysis are preserved; no new conversion is scheduled. A different original video or a missing cached digest is treated as a video mismatch and is not attached.

A completed finish is recorded persistently and may be retried: 200 with the same result. GET on a completed session returns `{state:"completed",result:{...}}`. Checksumming/registration can take time; allow 180 seconds and use status/reattachment after an uncertain response. A process crash between committing files and persisting the receipt may leave no receipt/session; recreate and upload the batch with fresh authentication. Existing rlog/video digest checks avoid duplicate recording data.

`DELETE /api/device/uploads/<id>` cancels an idle live session, deletes all its temporary chunks and releases reservation → 200 `{"deleted":"<id>"}`. An in-flight write/finish returns 409 `upload_busy`; retry after it ends. A completed session is immutable: DELETE returns the completed state and does not delete registered logs. Registered-log deletion is only available inside Ingress.

Incomplete finish (409) keeps the session for remaining bytes. Checksum failure (422) terminates it; retransmit under a new session. A disk-full chunk terminates an inactive session. Other terminal registration failures release staging/reservation; a transient transport failure retains them until resumed or expired. The cleanup timer runs every 60 seconds. Expired sessions, chunks and reservations are deleted together. Active requests are not deleted by timer cleanup; they drain before deletion. The UI's explicit cleanup also preserves live device sessions (its existing force-cancel behavior for browser uploads remains).

## Optional extension: streaming SHA-256

An uploader can send `X-RV-Checksum: sha256-stream` with `sha256: null` in each
file entry to skip the initial full-file scan. A null checksum without that header
is rejected as `invalid_file`. Null values remain part of the signed manifest.
A supporting server returns `checksum_mode: "sha256-stream"` on creation and
reattachment (the default mode reports `"sha256-manifest"`). Check this response before transferring. An older server rejecting
`invalid_file` or `invalid_batch` can use the original RV1 manifest with precomputed
hashes for the current segment. Authentication/network errors are not negotiation
failures.

In this mode `POST .../finish` requires `Content-Type: application/json` and
`{"sha256":["<file 0 SHA256>","<file 1 SHA256>"]}` in manifest order. The server
checks the count and lowercase 64-digit hexadecimal format. Any hash also declared
in the initial manifest must agree; a disagreement returns 422 `checksum_mismatch`
but keeps the session. All received lengths and checksums are verified
before registration, deduplication or eviction. A mismatch between the received
content and the final checksum returns 422 and discards the session.

The receiver updates SHA-256 from chunks written in order; retransmitting an
accepted chunk does not hash it twice. Cached hashes require the same file device,
inode, size, mtime and ctime. A restart or changed file falls back to a full disk
hash. Library matching checks rlog first and reads video hashes only for matching
logs when needed.

Chunk negotiation is the same in both checksum modes: up to 8 MiB, bounded by the
announced uploader limit, while unannounced uploaders keep the 256 KiB response.
Browser uploads keep their separate 2 MiB cap. Nginx permits 8 MiB plus headroom;
the application enforces the negotiated session limit. Carrot starts at 1 MiB and adapts toward roughly four
seconds per request, reducing the chunk after errors. Up to three different files
within a segment transfer concurrently.

Carrot Web uses one session per segment and registers it before starting the next.
A later failure or cancellation keeps completed segments. Retry resumes only
unfinished segments and reconciles lost completion responses using receipts.
Partial resume can reread the acknowledged prefix to reconstruct the sender hash;
a normal new transfer reads each source file only once.

## Optional extension: several connections for one file

Send `X-RV-Parallel: 1` with session creation to send the chunks of one file concurrently and in any order. The body and the signed text do not change. A server that supports it adds the fields below to the creation and reconnect responses. Without `parallel_chunks`, use the sequential rules above.

| Field | Meaning |
|---|---|
| `parallel_chunks` | `true`: this session and token follow the parallel rules |
| `max_parallel_chunks` | Most concurrent PUTs an uploader should send (5). The server does not enforce it; its 8 transfer slots are shared with all other uploads |
| `chunk_window` | How far a chunk may end past the received prefix (64 MiB) |
| `min_chunk_size` | Smallest chunk that does not reach the end of its file (64 KiB) |
| `files[].ranges` | Stored `[start, end)` rows, sorted, neither overlapping nor touching. Also in GET |

`files[].received` is the end of the bytes stored without a gap from 0. In a PUT response it is, as before, the end of that chunk.

- The session is sequential when the header is not `1`, the negotiated `chunk_size` is below 64 KiB, there are more than 64 files, or it was created as a sequential one.
- Reconnecting to a parallel session without the header makes it sequential: bytes after the first gap are dropped, and it does not become parallel again.
- Stored bytes never change. A chunk that covers some of them is compared there and written only where bytes are missing. A difference returns 409 `offset_conflict`.
- Overlapping bytes that another PUT is writing returns 409 `upload_busy`. Send only that chunk again later.
- Going past the window returns 409 `chunk_window_exceeded`. Fill the first gap first.
- To fill a gap smaller than `min_chunk_size`, extend the chunk over the stored bytes after it. When a chunk is split, each part must follow the minimum size rule too.
- `Content-Length` is required; without it the answer is 400 `invalid_chunk`.
- Nothing of a chunk that got a JSON error from the app is stored. After a lost response or a gateway error the outcome is unknown. In both cases send the same range again.
- After a **PUT** gets 507 or 500 the session cannot be used any more. It is removed once its running PUTs end; until then new PUTs, GET and finish get 404 `session_not_found`. A 500 from another request does not remove the session.

## Revoke and authentication state

Ingress-only `GET /api/settings/device-network` returns `configured_port`, `active_port`, `restart_required`, `boot_id`, `restarting`, and `restart_error`. `POST` accepts exactly `{ "enabled": true, "port": <integer 1–65535> }` (for example 18443) or `{ "enabled": false, "port": null }`. Other port mappings and app options are preserved. The response never includes Supervisor tokens or raw options. `POST /api/settings/device-network/restart` queues an explicit restart with HTTP 202. The UI only treats a new `boot_id` as restart completion and checks for up to three minutes. TLS/validation failures are 400, changes during restart are 409, and Supervisor failures are 502. These endpoints are inaccessible from the external device listener.

Ingress-only `GET /api/settings/devices` provides name, optional dongle_id, registered_at, last_seen (last HMAC authentication), revoked flag and device_id, never credentials. The response also includes `enabled`, `host_port` (null when disabled), and `configuration_error` for startup port discovery failures. `POST /api/settings/devices/<device_id>/revoke` permanently revokes that ID. New HMAC requests **and subsequent token requests** are rejected. Idle sessions are removed immediately; an in-flight operation may complete, and its leftover temporary session is removed by expiry cleanup. Existing recordings are not deleted. Re-pair for a new ID; a revoked device cannot reactivate itself. Ingress-only `DELETE /api/settings/devices/<device_id>` removes a revoked device record from the list and frees its registration slot (100 total). Active devices return 409 `device_not_revoked`; unknown IDs return 404 `device_not_found`. Removal persists across restarts and does not delete recordings or restore authentication. The UI shows 목록 제거 after revocation.

## Storage limits, reservations and Pin

**Google Drive MOVE is extension storage for local data.** With Drive MOVE and permission to delete local originals configured, the local maximum is a **soft limit**. When archiving is enabled, reaching that limit or the archive start threshold requests a background move through the existing archiver; when both are positive, the lower value is used. Uploads can temporarily exceed the limit while physical disk space covers other uploads’ outstanding reservations, temporary files, and a **100 MiB safety margin**. Admission does not wait for a Drive transfer to finish.

MOVE deletes only the corresponding local file after remote transfer, integrity verification, and index commit. Minimum age, pin/in-use protection, batch limits, and the shared cycle lock remain enforced. Drive outages and verification failures preserve originals and records. Uploads continue while physical headroom is sufficient; otherwise new uploads are rejected without deleting existing records. Disabling archiving prevents moves; configured Drive MOVE still uses the soft limit, with physical disk headroom controlling upload admission.

Moved recordings **remain listed, playable, and downloadable**. Automatic local reclamation never deletes Drive files or recordings referencing them, including COPY references. Only explicit **Delete permanently** can enqueue remote deletion. Unattributed deletion intents from older versions are retained without automatic execution.

The logical rejection/eviction policy below applies outside effective Drive MOVE. Insufficient physical space retains the existing HTTP 507 storage error; no new waiting or retry API is introduced.

The UI offers unlimited (default), 10/20/50/100 GB and custom; UI GB uses 1024³ bytes. `/data/roadviewer-hars/.storage-settings.json` stores integer `max_bytes`, `policy` and segment UUID pins (`pinned_logs`). No database was added. Settings and pins persist and are backed up. UI exposes used bytes (all regular files below Road Viewer root), disk free bytes and remaining reserved bytes.

Before accepting a browser or device chunk batch, admission reserves **total declared bytes + 64 KiB**. Legacy multipart uploads reserve **2 × declared bytes + 64 KiB** because registration copies their staging data. Already received bytes count toward used space; only remaining reservation is added. Actual free disk must cover outstanding reservations, the new transfer and a **100 MiB safety margin** without relying on eviction. A shared registration/storage lock protects admission and reservation creation. Reservation files live in upload staging and are released on completion/cancellation/terminal failure/expiry. Valid device sessions survive restart; expired/browser reservations are cleared.

Reservation creation does **not** delete existing logs. Under `delete_oldest`, logical quota can account for reclaimable capacity, but physical disk headroom is still required. After all files arrive and pass validation/hashing, registration commits only the necessary eviction. Other unreceived reservations are not a reason to delete additional recordings at commit. Duplicate-only registration does not trigger eviction. Merely repeating reservations or renewing a token cannot delete stored recordings; finite idle/absolute deadlines and global session limits bound outstanding sessions.

`reject_new` rejects admission and preserves existing logs. `delete_oldest` groups the UUID segment folders by full original route ID, orders groups by earliest **upload time**, preflights enough deletable capacity, and deletes the unpinned segments of the oldest eligible group through the shared existing deletion helper, leaving pinned segments and recordings referencing Drive in place. Interrupted filesystem deletion is not a multi-directory transaction. Legacy logs without a recoverable route ID are individual units. Admission protects incoming/active-upload routes, any group with queued/processing segments and individually pinned segments. Shortened display names are never grouping keys. Pinning affects only the selected segment. Legacy `pinned_routes` migrate once to all currently stored segments in those routes; later uploads do not inherit pins. The library and replay view share the same per-segment pin state. Bulk removal/deletion protects pins by default; the user can enable **고정 항목도 삭제** for that popup session. Reopening the popup restores protection. The Ingress-only `DELETE /api/logs/<id>` and `DELETE /api/logs/<id>/prepared` accept `?skip_pinned=1`: while holding the mutation lock, pinned entries return HTTP 200 with `{"skipped":"pinned"}` without changing files. Omitting this flag permits explicit removal/deletion, including from individual log menus. These management operations are not device upload endpoints.

Insufficient total reclaimable space returns an error without beginning automatic deletion. Reducing a limit or selecting delete_oldest does not immediately delete data; deletion is deferred until validated registration commit. The limit is an **upload admission budget, not a kernel filesystem quota**: later decoded JSON/MP4 size, other applications using the filesystem and unexpected metadata growth can exceed an estimate. Subsequent uploads account for actual usage and are rejected or trigger the configured cleanup. Conversion output is not pre-sized by this protocol. Do not set a budget equal to all filesystem capacity.

## Error handling

Application errors are JSON: `{"error":"stable_code"}` with optional human `message`. Nginx may return a non-JSON 400/404/413/429/502/504 before the app; handle HTTP status even without JSON. No secrets should be written to client/server logs.

| HTTP | Codes / client action |
|---|---|
| 400 | `invalid_pairing_request`, `invalid_batch`, `invalid_segments`, `invalid_segment`, `duplicate_segment`, `invalid_file`, `duplicate_file`, `rlog_required`, `unexpected_query`, `invalid_offset`, `invalid_chunk`, `invalid_request`: fix request |
| 401 | `invalid_pairing_code`, `invalid_authentication`, `invalid_signature`, `invalid_device`, `invalid_upload_token`, `stale_timestamp`: correct auth/time; do not loop on a revoked ID |
| 404 | `not_found`, `session_not_found`: the session may be gone because it was registered, so create it again with the same batch_id and check for a completed result first. A 404 that is not JSON comes from a proxy |
| 409 | `nonce_replayed`: retry only with a fresh nonce; `batch_conflict`: use original metadata or new batch_id; `offset_conflict`: GET offsets; `chunk_window_exceeded`: send the first gap first; `upload_busy`: wait (a session whose registration stopped and awaits recovery answers PUT, GET and reconnect with it, sequential or parallel); `incomplete_upload`: send remaining chunks; `session_completed`: read completion; `device_limit_reached`: administrator action |
| 410 | `session_expired`: recreate session (its files may be removed later) |
| 413 | `batch_too_large`, `request_too_large`: split batch or use smaller requests |
| 422 | `checksum_mismatch`: session discarded; recompute/retransmit |
| 429 | `pairing_rate_limited`, `authentication_rate_limited`, `session_limit_reached`: back off |
| 507 | `storage_limit_exceeded`, `insufficient_disk_space`, `no_deletable_logs`: no admission; operator must change budget/policy/pins or free space |

Use bounded exponential backoff for transport/429/5xx errors. A retry of a signed request always needs a new nonce. Never disable TLS verification to work around authentication or certificate errors.

## Tests

- `python tests/test_device_network.py`: port saving, TLS validation failures, explicit restart, failure handling and management isolation.
- `python tests/test_device_api.py`: pairing, HMAC/replay/revoke, batch validation, rlog/video, multi-segment resume, checksum failure, restart cleanup, reservation race, grouped eviction and pins.
- `python tests/test_device_tls.py`: real Nginx/Gunicorn HTTPS with a temporary trusted test certificate, socket isolation including forged headers, pairing and signed admission. Requires nginx/openssl/gunicorn; the image CI runs it.
- `node tests/storage_devices.cjs`: mobile settings, Pin, pairing and revoke UI with no credential browser persistence.
- Existing upload recovery, duplicates, storage, conversion and browser tests remain applicable.

## Testing without openpilot (PC / WSL)

Run from the repository root in WSL/Linux with Python 3.12. These tests use temporary directories and synthetic bytes, not your Home Assistant recordings, registered devices or real driving logs.

```bash
python3 -m venv /tmp/roadviewer-test-env
/tmp/roadviewer-test-env/bin/python -m pip install Flask==3.1.3
/tmp/roadviewer-test-env/bin/python tests/test_device_api.py
/tmp/roadviewer-test-env/bin/python tests/test_storage.py
/tmp/roadviewer-test-env/bin/python tests/test_upload_recovery.py
```

An OK result verifies the tested API/storage paths, not real video or log-decoding quality. Keep Flask aligned with `roadviewer/requirements.txt`; this lightweight setup does not install the decoder/media dependencies.

For the real TLS/Nginx/Gunicorn boundary, use Docker:

```bash
docker build -t roadviewer:1.3.18 ./roadviewer
docker run --rm -v "$PWD/tests:/tests:ro" --entrypoint python roadviewer:1.3.18 /tests/test_device_tls.py
```

The client trusts a temporary test certificate. Server and client communicate inside the container, so host port publication and router changes are unnecessary. Building needs network access; this does not validate your real DNS/NAT setup.

On an installed Home Assistant instance, verify persisted storage settings, per-segment pins, pairing expiry/cancellation, and external listener isolation. Test `delete_oldest` only with disposable logs because committed uploads can actually delete eligible data. External `/` and `/api/logs` returning 404 is expected, but does not prove authenticated uploads work.

## HTML browser test page

Open **`https://<domain>:<external-port>/api/device/test`**, for example `https://example.com:18443/api/device/test`. The static test page is served from the device API origin, with no CORS or local server needed. It is available only when external HTTPS is enabled and the app restarted; direct local HTML and Ingress access are unsupported.

1. In the Home Assistant UI, issue a code using **새 장치 연결**.
2. Enter the device name and code on the test page and pair.
3. Prepare two segments of virtual files, or choose real rlog.zst/qcamera.ts files. This page hashes in browser memory and limits each file to **64 MiB**; API limits still apply.
4. Create/reattach a session, then upload/resume. The default test pauses after one chunk; resume from server offsets.
5. Finish after all bytes arrive. Cancel before registration to release temporary files/reservation.
6. Invalid-signature and nonce-replay checks expect 401 and 409. The replay check first creates/reattaches a real session and can reserve space.

This is a real API client: it registers a device, stores files and uses the configured storage policy. Virtual files deliberately fail conversion. Remove test recordings and disconnect the test device through Ingress.

The long-term secret becomes a nonextractable Web Crypto HMAC key in page memory. Keys/tokens are not saved in localStorage/sessionStorage, displayed or written to the test log. Reloading requires pairing again. Keep the page open and reattach to test resume after a server restart. Requests stay on the same origin without external redirects.

`node tests/device_test_page.cjs` compares actual Web Crypto signing with Node HMAC and checks virtual/real file selection, checksums, pause/resume, completion/cancellation, nonce rejection and non-persistence of secrets.

## Related documentation

- [User guide (English)](../roadviewer_hars/DOCS.en.md) · [사용 설명서 (한국어)](../roadviewer_hars/DOCS.md)
- [API 한국어](device-api.md)

Video verification compares SHA-256 hashes of compressed pictures and decoder headers, packet counts and log timestamps without full-frame decoding. It checks preservation across remuxing rather than screening the source for every possible decoding error.
