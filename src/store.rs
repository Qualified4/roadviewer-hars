use crate::error::{Result, bad, missing};
use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::sync::{Mutex, RwLock};

pub fn now() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs_f64()
}
pub fn id() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}
pub fn valid_id(s: &str) -> bool {
    s.len() == 32
        && s.bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}
pub fn sha(bytes: impl AsRef<[u8]>) -> String {
    hex::encode(Sha256::digest(bytes.as_ref()))
}

pub async fn atomic_json(path: &Path, value: &impl Serialize) -> std::io::Result<()> {
    use tokio::io::AsyncWriteExt;
    let bytes = serde_json::to_vec(value)?;
    let temp = path.with_extension(format!("{}.tmp", id()));
    let mut options = tokio::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(0o600);
    let mut file = options.open(&temp).await?;
    let outcome = async {
        file.write_all(&bytes).await?;
        // tokio's sync_all records a failed background write instead of returning it; flush reports it.
        file.flush().await?;
        file.sync_all().await?;
        drop(file);
        tokio::fs::rename(&temp, path).await?;
        #[cfg(unix)]
        {
            // A bare file name (a CLI argument) has the empty path as its parent.
            let parent = path
                .parent()
                .filter(|p| !p.as_os_str().is_empty())
                .unwrap_or(Path::new("."))
                .to_path_buf();
            tokio::task::spawn_blocking(move || std::fs::File::open(parent)?.sync_all()).await??;
        }
        Ok(())
    }
    .await;
    if outcome.is_err() {
        let _ = tokio::fs::remove_file(&temp).await;
    }
    outcome
}

pub async fn read_json<T: DeserializeOwned>(path: &Path) -> std::io::Result<T> {
    serde_json::from_slice(&tokio::fs::read(path).await?).map_err(std::io::Error::other)
}

/// Resolve aliases through the nearest existing ancestor without creating anything.
pub async fn prospective_path(path: &Path) -> std::io::Result<PathBuf> {
    if path
        .components()
        .any(|p| matches!(p, std::path::Component::ParentDir))
    {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "parent components are not allowed in data paths",
        ));
    }
    let mut probe = if path.is_absolute() {
        path.to_owned()
    } else {
        std::env::current_dir()?.join(path)
    };
    let mut suffix = Vec::new();
    loop {
        match tokio::fs::canonicalize(&probe).await {
            Ok(mut real) => {
                for component in suffix.iter().rev() {
                    real.push(component);
                }
                return Ok(real);
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                suffix.push(
                    probe
                        .file_name()
                        .ok_or_else(|| {
                            std::io::Error::new(
                                std::io::ErrorKind::InvalidInput,
                                "invalid data path",
                            )
                        })?
                        .to_os_string(),
                );
                if !probe.pop() {
                    return Err(e);
                }
            }
            Err(e) => return Err(e),
        }
    }
}

#[derive(Default, PartialEq)]
pub(crate) struct WorkIndex {
    pub always: BTreeSet<String>,
    pub auto_only: BTreeSet<String>,
    pub refresh: BTreeSet<String>,
    pub touched_count: usize,
}

pub(crate) fn conversion_class(m: &Value) -> (bool, bool) {
    let available = m["status"] == "unconverted" && m["deferred"] != "storage";
    let always = m["status"] == "queued"
        || (available
            && m["deferred"] == crate::prepared::WAITING
            && m["manual_conversion"] == true);
    (always, available && !always && m["auto_excluded"] != true)
}

impl WorkIndex {
    fn build(records: &BTreeMap<String, Value>) -> Self {
        let mut index = Self::default();
        for (id, m) in records {
            index.update(id, None, Some(m));
        }
        index
    }
    fn update(&mut self, id: &str, old: Option<&Value>, new: Option<&Value>) {
        let flags = |m: &Value| {
            let (always, auto) = conversion_class(m);
            [
                always,
                auto,
                crate::reparse::has_job(m),
                crate::http_archive::touched(m),
            ]
        };
        let before = old.map(flags).unwrap_or_default();
        let after = new.map(flags).unwrap_or_default();
        for (i, set) in [&mut self.always, &mut self.auto_only, &mut self.refresh]
            .into_iter()
            .enumerate()
        {
            if before[i] != after[i] {
                if after[i] {
                    set.insert(id.into());
                } else {
                    set.remove(id);
                }
            }
        }
        self.touched_count =
            (self.touched_count + usize::from(after[3])).saturating_sub(usize::from(before[3]));
    }
}
pub struct Store {
    // Always acquire records before work. Never await with work held.
    pub(crate) work: std::sync::Mutex<WorkIndex>,
    #[cfg(test)]
    pub(crate) meta_reads: AtomicU64,
    pub root: PathBuf,
    pub(crate) list_revision: AtomicU64,
    pub records: RwLock<BTreeMap<String, Value>>,
    record_locks: Mutex<BTreeMap<String, Arc<Mutex<()>>>>,
    pub registration: Mutex<()>,
    pub prepared: crate::prepared::Prepared,
    pub processing: RwLock<Value>,
    /// The archiver bound to this store (upload admission and deletion consult it).
    pub archive: std::sync::RwLock<std::sync::Weak<crate::archive::Archive>>,
    _instance: InstanceLock,
}

/// The exclusive data-folder lock, released when its store goes rather than when the last copy of its descriptor
/// closes: a child spawned anywhere in this process holds a copy until its exec, and the flock lives on that shared
/// open file description, so a store reopened right after a drop would find its own lock still held.
struct InstanceLock(std::fs::File);
impl Drop for InstanceLock {
    fn drop(&mut self) {
        let _ = fs2::FileExt::unlock(&self.0);
    }
}

impl Store {
    pub(crate) fn replace_locked(
        &self,
        records: &mut tokio::sync::RwLockWriteGuard<'_, BTreeMap<String, Value>>,
        id: &str,
        new: Option<Value>,
    ) -> bool {
        self.work
            .lock()
            .unwrap()
            .update(id, records.get(id), new.as_ref());
        match new {
            Some(value) => records.insert(id.into(), value),
            None => records.remove(id),
        }
        .is_some()
    }

    pub(crate) async fn reconcile_work(&self) {
        let records = self.records.read().await;
        let rebuilt = WorkIndex::build(&records);
        let mut work = self.work.lock().unwrap();
        if *work != rebuilt {
            tracing::warn!("scheduler_index_repaired");
            *work = rebuilt;
        }
    }

    pub async fn open(root: PathBuf) -> anyhow::Result<Arc<Self>> {
        let root = prospective_path(&root).await?;
        let python = prospective_path(Path::new("/data/roadviewer")).await?;
        anyhow::ensure!(
            !root.starts_with(&python) && !python.starts_with(&root),
            "HARS requires a separate data directory"
        );
        tokio::fs::create_dir_all(&root).await?;
        let mut opts = std::fs::OpenOptions::new();
        opts.read(true).write(true).create(true).truncate(false);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let instance = opts.open(root.join(".hars-instance.lock"))?;
        fs2::FileExt::try_lock_exclusive(&instance)?;
        let instance = InstanceLock(instance);
        let sweep = root.clone();
        tokio::task::spawn_blocking(move || sweep_temps(&sweep, 2)).await?;
        tokio::fs::create_dir_all(root.join(".uploads")).await?;
        let mut records = BTreeMap::new();
        let mut dirs = tokio::fs::read_dir(&root).await?;
        while let Some(entry) = dirs.next_entry().await? {
            let name = entry.file_name().to_string_lossy().into_owned();
            if valid_id(&name) && entry.file_type().await?.is_dir() {
                if !entry.path().join("meta.json").exists() {
                    // A durable upload journal may own this directory after a crash.
                    continue;
                }
                let meta: Value = read_json(&entry.path().join("meta.json")).await?;
                anyhow::ensure!(meta["id"] == name, "invalid recording metadata identifier");
                records.insert(name, meta);
            }
        }
        let processing_path = root.join(".processing-settings.json");
        let mut processing =
            json!({"concurrency":1,"auto_convert":true,"keep_original_video":true});
        if processing_path.exists() {
            let saved: Value = read_json(&processing_path).await?;
            let saved = saved
                .as_object()
                .ok_or_else(|| std::io::Error::other("invalid processing settings"))?;
            processing.as_object_mut().unwrap().extend(saved.clone());
        }
        anyhow::ensure!(
            processing["concurrency"]
                .as_u64()
                .is_some_and(|v| (1..=16).contains(&v))
                && processing["auto_convert"].is_boolean()
                && processing["keep_original_video"].is_boolean(),
            "invalid processing settings"
        );
        let prepared = crate::prepared::Prepared::open(&root).await?;
        Ok(Arc::new(Self {
            root,
            prepared,
            #[cfg(test)]
            meta_reads: AtomicU64::new(0),
            list_revision: AtomicU64::new(0),
            work: std::sync::Mutex::new(WorkIndex::build(&records)),
            records: RwLock::new(records),
            record_locks: Mutex::new(BTreeMap::new()),
            registration: Mutex::new(()),
            processing: RwLock::new(processing),
            archive: std::sync::RwLock::new(std::sync::Weak::new()),
            _instance: instance,
        }))
    }

    pub async fn record_lock(&self, id: &str) -> Arc<Mutex<()>> {
        self.record_locks
            .lock()
            .await
            .entry(id.to_owned())
            .or_default()
            .clone()
    }
    pub async fn folder(&self, name: &str) -> Result<PathBuf> {
        if !valid_id(name) || !self.records.read().await.contains_key(name) {
            return Err(missing("not_found"));
        }
        Ok(self.root.join(name))
    }
    pub async fn meta(&self, name: &str) -> Result<Value> {
        #[cfg(test)]
        self.meta_reads.fetch_add(1, Ordering::Relaxed);
        self.records
            .read()
            .await
            .get(name)
            .cloned()
            .ok_or_else(|| missing("not_found"))
    }
    pub(crate) fn invalidate_list(&self) {
        self.list_revision.fetch_add(1, Ordering::Release);
    }
    pub async fn save_meta(&self, meta: Value) -> Result<()> {
        let name = meta["id"]
            .as_str()
            .filter(|v| valid_id(v))
            .ok_or_else(|| bad("invalid_recording"))?
            .to_owned();
        atomic_json(&self.root.join(&name).join("meta.json"), &meta).await?;
        let folder = self.root.join(&name);
        let mut records = self.records.write().await;
        self.replace_locked(&mut records, &name, Some(meta));
        self.invalidate_list();
        crate::track::invalidate_recording(&folder);
        Ok(())
    }
    /// Takes over what `meta.json` says after a save that failed: its rename may have happened.
    /// Under the recording's lock.
    pub(crate) async fn adopt(&self, name: &str) -> std::io::Result<()> {
        let folder = self.root.join(name);
        #[cfg(unix)]
        {
            let dir = folder.clone();
            tokio::task::spawn_blocking(move || std::fs::File::open(dir)?.sync_all()).await??;
        }
        let meta: Value = read_json(&folder.join("meta.json")).await?;
        self.replace_locked(&mut self.records.write().await, name, Some(meta));
        self.invalidate_list();
        crate::track::invalidate_recording(&folder);
        Ok(())
    }
    pub fn archive(&self) -> Option<Arc<crate::archive::Archive>> {
        self.archive
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .upgrade()
    }
    pub async fn used(&self) -> std::io::Result<u64> {
        let root = self.root.clone();
        tokio::task::spawn_blocking(move || directory_size(&root)).await?
    }
}

/// Deletes `atomic_json` temporaries left by a killed writer. The instance lock excludes live writers.
/// A leftover temporary is only wasted space, so an unreadable folder is logged and skipped
/// instead of keeping the whole app from starting.
fn sweep_temps(dir: &Path, depth: u8) {
    let entries = match std::fs::read_dir(dir) {
        Ok(v) => v,
        Err(e) => {
            tracing::warn!(kind = ?e.kind(), "temporary_sweep_skipped_folder");
            return;
        }
    };
    for entry in entries {
        let Ok(entry) = entry else {
            tracing::warn!("temporary_sweep_skipped_entry");
            continue;
        };
        let Ok(kind) = entry.file_type() else {
            tracing::warn!("temporary_sweep_skipped_entry");
            continue;
        };
        let name = entry.file_name().to_string_lossy().into_owned();
        if kind.is_dir() && depth > 0 {
            sweep_temps(&entry.path(), depth - 1);
        } else if kind.is_file()
            && name
                .strip_suffix(".tmp")
                .and_then(|stem| stem.rsplit_once('.'))
                .is_some_and(|(_, token)| valid_id(token))
            && let Err(e) = std::fs::remove_file(entry.path())
        {
            tracing::warn!(kind = ?e.kind(), "temporary_sweep_remove_failed");
        }
    }
}

/// Marks an upload session whose chunks arrive in any order, so its files can have holes.
pub const PARALLEL: &str = "parallel";
/// What a file counts for. The holes of a parallel upload are not used space: its reservation still covers them.
pub(crate) fn counted(folder: &Path, name: &std::ffi::OsStr, meta: &std::fs::Metadata) -> u64 {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let allocated = meta.blocks() * 512;
        if allocated < meta.len()
            && name.as_encoded_bytes().iter().all(u8::is_ascii_digit)
            && folder.join(PARALLEL).is_file()
        {
            return allocated;
        }
    }
    #[cfg(not(unix))]
    let _ = (folder, name);
    meta.len()
}

#[cfg(test)]
thread_local! {
    pub(crate) static VISITS: std::cell::Cell<usize> = const {std::cell::Cell::new(0)};
}

pub fn directory_size(root: &Path) -> std::io::Result<u64> {
    visit_directory(root, &mut |_, _, _| {})
}

/// File entries share their metadata with the size calculation. Other entries
/// are reported after descent, so the observer can finish one recording at a time.
pub(crate) fn visit_directory(
    root: &Path,
    visit: &mut impl FnMut(&std::fs::DirEntry, std::fs::FileType, Option<&std::fs::Metadata>),
) -> std::io::Result<u64> {
    #[cfg(test)]
    VISITS.with(|n| n.set(n.get() + 1));
    let gone = |e: &std::io::Error| e.kind() == std::io::ErrorKind::NotFound;
    let mut total = 0;
    let entries = match std::fs::read_dir(root) {
        Ok(v) => v,
        Err(e) if gone(&e) => return Ok(0),
        Err(e) => return Err(e),
    };
    for entry in entries {
        let entry = entry?;
        let kind = match entry.file_type() {
            Ok(v) => v,
            Err(e) if gone(&e) => continue,
            Err(e) => return Err(e),
        };
        if kind.is_file() {
            match entry.metadata() {
                Ok(m) => {
                    total += counted(root, &entry.file_name(), &m);
                    visit(&entry, kind, Some(&m));
                }
                Err(e) if gone(&e) => {}
                Err(e) => return Err(e),
            }
        } else {
            if kind.is_dir() {
                total += visit_directory(&entry.path(), visit)?;
            }
            visit(&entry, kind, None);
        }
    }
    Ok(total)
}

#[cfg(test)]
mod idle_tests {
    use super::*;

    #[tokio::test]
    async fn idle_opt_index() {
        let tmp = tempfile::tempdir().unwrap();
        let name = id();
        let dir = tmp.path().join(&name);
        std::fs::create_dir(&dir).unwrap();
        let path = dir.join("meta.json");
        let queued = json!({"id":name,"status":"queued"});
        atomic_json(&path, &queued).await.unwrap();
        let store = Store::open(tmp.path().into()).await.unwrap();
        assert!(store.work.lock().unwrap().always.contains(&name));
        store.save_meta(queued.clone()).await.unwrap();
        let ready = json!({"id":name,"status":"ready","reparse":{"job":{"state":"running","retry_at":1e12}}});
        atomic_json(&path, &ready).await.unwrap();
        store.adopt(&name).await.unwrap();
        assert!(store.work.lock().unwrap().refresh.contains(&name));
        let absent = id();
        assert!(
            store
                .save_meta(json!({"id":absent,"status":"queued"}))
                .await
                .is_err()
        );
        let mut seed = 1519u32;
        {
            let mut records = store.records.write().await;
            for i in 0..256 {
                seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                let key = format!("{:032x}", seed % 12);
                let next = match (seed >> 16) % 5 {
                    0 => None,
                    1 => Some(queued.clone()),
                    2 => Some(ready.clone()),
                    3 => Some(json!({"status":"unconverted","auto_excluded":i%2==0})),
                    _ => Some(json!({"storage":{"rlog.zst":{"location":"nas"}}})),
                };
                store.replace_locked(&mut records, &key, next);
                assert!(*store.work.lock().unwrap() == WorkIndex::build(&records));
            }
            store.work.lock().unwrap().refresh.clear();
        }
        store.reconcile_work().await;
        let records = store.records.read().await;
        assert!(*store.work.lock().unwrap() == WorkIndex::build(&records));
    }

    #[tokio::test]
    async fn idle_opt_archive() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Store::open(tmp.path().into()).await.unwrap();
        let mut records = store.records.write().await;
        let remote = json!({"storage":{"rlog.zst":{"location":"gdrive"}}});
        for (id, next, count) in [
            ("a", Some(remote.clone()), 1),
            ("a", Some(remote.clone()), 1),
            ("b", Some(remote), 2),
            ("a", Some(json!({})), 1),
            ("b", None, 0),
            ("b", None, 0),
        ] {
            store.replace_locked(&mut records, id, next);
            assert_eq!(store.work.lock().unwrap().touched_count, count);
        }
    }
}
