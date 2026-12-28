pub mod annotations;
pub mod archive;
pub mod auth;
pub mod body_limit;
pub mod convert;
pub mod diagnostics;
mod drive_events;
pub mod error;
pub mod face;
pub mod fault;
pub mod ha;
pub mod ha_events;
pub mod http;
pub mod http_archive;
pub mod http_diagnostics;
mod http_list;
pub mod http_storage;
pub mod jobs;
pub mod legacy_archive;
pub mod listing;
pub mod logs;
pub mod media;
pub mod media_read;
pub mod migration;
pub mod network;
pub mod parity;
pub mod prepared;
pub mod profile;
pub mod pure_remux;
pub mod pure_reverse;
pub mod recording_update;
pub mod reparse;
pub mod replay;
pub mod storage;
pub mod store;
pub mod telemetry;
pub mod terminal_duration;
pub mod thumbnail;
pub mod track;
pub mod transfer;
pub mod updates;
pub mod upload;
pub mod upload_ranges;
pub mod version;

// Generated schemas reference each other through crate-level modules.
#[allow(clippy::all, clippy::pedantic, unused_parens)]
pub mod log_capnp {
    include!(concat!(env!("OUT_DIR"), "/log_capnp.rs"));
}
#[allow(clippy::all, clippy::pedantic, unused_parens)]
pub mod car_capnp {
    include!(concat!(env!("OUT_DIR"), "/car_capnp.rs"));
}
#[allow(clippy::all, clippy::pedantic, unused_parens)]
pub mod custom_capnp {
    include!(concat!(env!("OUT_DIR"), "/custom_capnp.rs"));
}
#[allow(clippy::all, clippy::pedantic, unused_parens)]
pub mod deprecated_capnp {
    include!(concat!(env!("OUT_DIR"), "/deprecated_capnp.rs"));
}
