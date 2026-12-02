//! Persistent per-route / per-event OpenStreetMap (Overpass) cache.
//!
//! Stores one JSON file per `(kind, id)` inside `<Terra storage dir>/addon-data/osm-road-cache/`:
//!   - `route-<id>.json.gz`
//!   - `event-<id>.json.gz`
//!
//! Each file holds multiple geographic areas (center/radius and/or bounding box, fetch timestamp,
//! and raw Overpass JSON). Concurrent updates to the same file are serialized via per-target async
//! locks, and all writes go through a unique temp file + `sync_all` + atomic `rename` inside the
//! cache directory. Expiration and retry policy remain entirely up to the addon.

use std::{
    collections::HashMap,
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{SystemTime, UNIX_EPOCH},
};

use flate2::{read::MultiGzDecoder, write::GzEncoder, Compression};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[cfg(not(any(target_os = "linux", target_os = "windows")))]
use tauri::State;
#[cfg(any(target_os = "linux", target_os = "windows"))]
use crate::linux_runtime::State;

const CACHE_FORMAT_VERSION: u32 = 1;
const MAX_ID_LEN: usize = 64;
const MAX_AREA_KEY_LEN: usize = 128;

fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CacheKind {
    Route,
    Event,
}

impl CacheKind {
    fn parse(raw: &str) -> Result<Self, String> {
        match raw {
            "route" => Ok(Self::Route),
            "event" => Ok(Self::Event),
            _ => Err("invalid cache kind: expected 'route' or 'event'".into()),
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Route => "route",
            Self::Event => "event",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LatLng {
    pub lat: f64,
    pub lng: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GeoBounds {
    pub south: f64,
    pub west: f64,
    pub north: f64,
    pub east: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OsmCacheArea {
    pub key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub center: Option<LatLng>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub radius_m: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bounds: Option<GeoBounds>,
    pub fetched_at: u64,
    pub data: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OsmCacheFile {
    pub version: u32,
    pub kind: CacheKind,
    pub id: String,
    pub updated_at: u64,
    pub areas: Vec<OsmCacheArea>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OsmCacheAreaInput {
    pub key: String,
    #[serde(default)]
    pub center: Option<LatLng>,
    #[serde(default)]
    pub radius_m: Option<f64>,
    #[serde(default)]
    pub bounds: Option<GeoBounds>,
    #[serde(default)]
    pub fetched_at: Option<u64>,
    pub data: Value,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OsmCachePutResult {
    pub kind: CacheKind,
    pub id: String,
    pub key: String,
    pub fetched_at: u64,
    pub updated_at: u64,
    pub area_count: usize,
}

fn valid_cache_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_ID_LEN
        && id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
}

fn validate_area_input(input: OsmCacheAreaInput) -> Result<OsmCacheArea, String> {
    if input.key.trim().is_empty()
        || input.key.len() > MAX_AREA_KEY_LEN
        || input.key.chars().any(|c| c.is_control())
    {
        return Err("invalid area key".into());
    }

    if let Some(ref c) = input.center {
        if !c.lat.is_finite()
            || !(-90.0..=90.0).contains(&c.lat)
            || !c.lng.is_finite()
            || !(-180.0..=180.0).contains(&c.lng)
        {
            return Err("invalid area center coordinates".into());
        }
    }

    if let Some(r) = input.radius_m {
        if input.center.is_none() {
            return Err("radiusM requires center".into());
        }
        if !r.is_finite() || r <= 0.0 {
            return Err("invalid area radiusM".into());
        }
    }

    if let Some(ref b) = input.bounds {
        if !b.south.is_finite()
            || !b.west.is_finite()
            || !b.north.is_finite()
            || !b.east.is_finite()
            || !(-90.0..=90.0).contains(&b.south)
            || !(-90.0..=90.0).contains(&b.north)
            || !(-180.0..=180.0).contains(&b.west)
            || !(-180.0..=180.0).contains(&b.east)
            || b.south > b.north
        {
            return Err("invalid area bounds".into());
        }
    }

    let has_circle = input.center.is_some() && input.radius_m.is_some();
    let has_bounds = input.bounds.is_some();
    if !has_circle && !has_bounds {
        return Err("area must define either center + radiusM or bounds".into());
    }

    if !input.data.is_object() {
        return Err("area data must be a JSON object".into());
    }

    Ok(OsmCacheArea {
        key: input.key,
        center: input.center,
        radius_m: input.radius_m,
        bounds: input.bounds,
        fetched_at: input.fetched_at.unwrap_or_else(now_epoch_ms),
        data: input.data,
    })
}

#[derive(Clone)]
pub struct OsmCacheStore {
    dir: PathBuf,
    locks: Arc<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>>,
    seq: Arc<AtomicU64>,
}

impl OsmCacheStore {
    pub fn new(dir: PathBuf) -> Self {
        Self {
            dir,
            locks: Arc::new(Mutex::new(HashMap::new())),
            seq: Arc::new(AtomicU64::new(1)),
        }
    }

    #[cfg(test)]
    pub fn dir(&self) -> &Path {
        &self.dir
    }

    fn resolve_target(&self, kind_str: &str, id: &str) -> Result<(CacheKind, String, PathBuf), String> {
        let kind = CacheKind::parse(kind_str)?;
        if !valid_cache_id(id) {
            return Err("invalid route/event id".into());
        }
        let file_name = format!("{}-{id}.json.gz", kind.as_str());
        let dest = self.dir.join(&file_name);
        if dest.parent() != Some(self.dir.as_path())
            || dest.file_name().and_then(|s| s.to_str()) != Some(file_name.as_str())
        {
            return Err("cache path escaped cache directory".into());
        }
        let lock_key = format!("{}-{id}", kind.as_str());
        Ok((kind, lock_key, dest))
    }

    fn file_lock(&self, lock_key: &str) -> Result<Arc<tokio::sync::Mutex<()>>, String> {
        let mut guard = self.locks.lock().map_err(err)?;
        Ok(guard
            .entry(lock_key.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone())
    }

    fn read_file_sync(&self, dest: &Path, expected_kind: CacheKind, expected_id: &str, migrate: bool) -> Result<Option<OsmCacheFile>, String> {
        let legacy = dest.with_extension("");
        let mut bytes = Vec::new();
        let from_legacy = match fs::File::open(dest) {
            Ok(file) => {
                MultiGzDecoder::new(file).read_to_end(&mut bytes)
                    .map_err(|e| format!("corrupt compressed osm cache: {e}"))?;
                false
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                bytes = match fs::read(&legacy) {
                    Ok(bytes) => bytes,
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
                    Err(e) => return Err(format!("failed to read osm cache: {e}")),
                };
                true
            }
            Err(e) => return Err(format!("failed to read osm cache: {e}")),
        };
        let parsed: OsmCacheFile = serde_json::from_slice(&bytes)
            .map_err(|e| format!("corrupt osm cache file: {e}"))?;
        if parsed.kind != expected_kind || parsed.id != expected_id {
            return Err("osm cache file metadata mismatch".into());
        }
        // A read-only directory or a full disk must still allow legacy cache hits.
        if from_legacy && migrate && self.atomic_write_sync(dest, &bytes).is_ok() {
            let _ = fs::remove_file(legacy);
        }
        Ok(Some(parsed))
    }

    fn atomic_write_sync(&self, dest: &Path, payload: &[u8]) -> Result<(), String> {
        fs::create_dir_all(&self.dir).map_err(err)?;
        if dest.parent() != Some(self.dir.as_path()) {
            return Err("cache path escaped cache directory".into());
        }
        let seq = self.seq.fetch_add(1, Ordering::Relaxed);
        let stem = dest
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("cache");
        let tmp_path = self
            .dir
            .join(format!(".tmp-{stem}-{}-{seq}.json", std::process::id()));

        let write_res = (|| -> std::io::Result<()> {
            let file = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&tmp_path)?;
            let mut encoder = GzEncoder::new(file, Compression::default());
            encoder.write_all(payload)?;
            encoder.finish()?.sync_all()?;
            Ok(())
        })();

        if let Err(e) = write_res {
            let _ = fs::remove_file(&tmp_path);
            return Err(err(e));
        }

        if let Err(e) = fs::rename(&tmp_path, dest) {
            let _ = fs::remove_file(&tmp_path);
            return Err(err(e));
        }

        #[cfg(unix)]
        if let Ok(dir_handle) = fs::File::open(&self.dir) {
            let _ = dir_handle.sync_all();
        }

        Ok(())
    }

    pub async fn get(&self, kind_str: &str, id: &str) -> Result<Option<OsmCacheFile>, String> {
        let (kind, lock_key, dest) = self.resolve_target(kind_str, id)?;
        let expected_id = id.to_string();
        let lock = self.file_lock(&lock_key)?;
        let guard = lock.lock_owned().await;
        let store = self.clone();
        tokio::task::spawn_blocking(move || {
            let _guard = guard;
            store.read_file_sync(&dest, kind, &expected_id, true)
        })
            .await
            .map_err(err)?
    }

    pub async fn put_area(
        &self,
        kind_str: &str,
        id: &str,
        input: OsmCacheAreaInput,
    ) -> Result<OsmCachePutResult, String> {
        let (kind, lock_key, dest) = self.resolve_target(kind_str, id)?;
        let area = validate_area_input(input)?;
        let id_owned = id.to_string();
        let lock = self.file_lock(&lock_key)?;
        let guard = lock.lock_owned().await;
        let store = self.clone();

        tokio::task::spawn_blocking(move || {
            let _guard = guard;
            let mut file = store.read_file_sync(&dest, kind, &id_owned, false)?.unwrap_or(OsmCacheFile {
                version: CACHE_FORMAT_VERSION,
                kind,
                id: id_owned.clone(),
                updated_at: 0,
                areas: Vec::new(),
            });

            let area_key = area.key.clone();
            let fetched_at = area.fetched_at;
            if let Some(existing) = file.areas.iter_mut().find(|a| a.key == area_key) {
                *existing = area;
            } else {
                file.areas.push(area);
            }

            let updated_at = now_epoch_ms();
            file.version = CACHE_FORMAT_VERSION;
            file.updated_at = updated_at;

            let payload = serde_json::to_vec(&file).map_err(err)?;
            store.atomic_write_sync(&dest, &payload)?;
            let _ = fs::remove_file(dest.with_extension(""));

            Ok(OsmCachePutResult {
                kind,
                id: id_owned,
                key: area_key,
                fetched_at,
                updated_at,
                area_count: file.areas.len(),
            })
        })
        .await
        .map_err(err)?
    }
}

#[cfg_attr(not(any(target_os = "linux", target_os = "windows")), tauri::command)]
pub async fn addon_osm_cache_get(
    store: State<'_, OsmCacheStore>,
    kind: String,
    id: String,
) -> Result<Option<OsmCacheFile>, String> {
    store.get(&kind, &id).await
}

#[cfg_attr(not(any(target_os = "linux", target_os = "windows")), tauri::command)]
pub async fn addon_osm_cache_put_area(
    store: State<'_, OsmCacheStore>,
    kind: String,
    id: String,
    area: OsmCacheAreaInput,
) -> Result<OsmCachePutResult, String> {
    store.put_area(&kind, &id, area).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    static TEST_COUNTER: AtomicU64 = AtomicU64::new(1);

    fn temp_cache_dir(name: &str) -> (PathBuf, OsmCacheStore) {
        let n = TEST_COUNTER.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "terra-osm-cache-test-{name}-{}-{n}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        let cache_dir = root.join("addon-data").join("osm-road-cache");
        let store = OsmCacheStore::new(cache_dir);
        (root, store)
    }

    fn sample_area(key: &str, lat: f64, lng: f64, fetched_at: u64) -> OsmCacheAreaInput {
        OsmCacheAreaInput {
            key: key.to_string(),
            center: Some(LatLng { lat, lng }),
            radius_m: Some(900.0),
            bounds: Some(GeoBounds {
                south: lat - 0.01,
                west: lng - 0.01,
                north: lat + 0.01,
                east: lng + 0.01,
            }),
            fetched_at: Some(fetched_at),
            data: json!({
                "version": 0.6,
                "elements": [
                    { "type": "node", "id": 1, "lat": lat, "lon": lng }
                ]
            }),
        }
    }

    #[tokio::test]
    async fn missing_file_returns_none_without_creating_files() {
        let (root, store) = temp_cache_dir("missing");
        let got = store.get("route", "15329").await.unwrap();
        assert!(got.is_none());
        assert!(!store.dir().exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn persistence_across_store_instances_and_paths() {
        let (root, store1) = temp_cache_dir("persist");
        let res = store1
            .put_area("route", "15329", sample_area("49.347,-119.579:900", 49.347, -119.579, 1_700_000_000_000))
            .await
            .unwrap();
        assert_eq!(res.kind, CacheKind::Route);
        assert_eq!(res.id, "15329");
        assert_eq!(res.area_count, 1);

        let expected_path = root
            .join("addon-data")
            .join("osm-road-cache")
            .join("route-15329.json.gz");
        assert!(expected_path.is_file());

        // New store instance reading same directory (simulates app restart)
        let store2 = OsmCacheStore::new(store1.dir().to_path_buf());
        let loaded = store2.get("route", "15329").await.unwrap().expect("cache file should exist");
        assert_eq!(loaded.version, 1);
        assert_eq!(loaded.kind, CacheKind::Route);
        assert_eq!(loaded.id, "15329");
        assert_eq!(loaded.areas.len(), 1);
        assert_eq!(loaded.areas[0].fetched_at, 1_700_000_000_000);
        assert_eq!(loaded.areas[0].data["elements"][0]["id"], 1);

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn legacy_read_migrates_losslessly_and_detects_truncated_gzip() {
        let (root, store) = temp_cache_dir("migration");
        fs::create_dir_all(store.dir()).unwrap();
        let raw = br#"{"version":1,"kind":"event","id":"42","updatedAt":123,"areas":[]}"#;
        let old = store.dir().join("event-42.json");
        let new = store.dir().join("event-42.json.gz");
        fs::write(&old, raw).unwrap();
        let loaded = store.get("event", "42").await.unwrap().unwrap();
        assert_eq!(loaded.updated_at, 123);
        assert!(!old.exists());
        let compressed = fs::read(&new).unwrap();
        let mut inflated = Vec::new();
        MultiGzDecoder::new(compressed.as_slice()).read_to_end(&mut inflated).unwrap();
        assert_eq!(inflated, raw);
        fs::write(&new, &compressed[..compressed.len() - 3]).unwrap();
        assert!(store.get("event", "42").await.is_err());
        let _ = fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn route_and_event_caches_are_isolated() {
        let (root, store) = temp_cache_dir("isolation");

        store
            .put_area("route", "42", sample_area("r-area", 45.0, -75.0, 1000))
            .await
            .unwrap();
        store
            .put_area("event", "42", sample_area("e-area", 46.0, -76.0, 2000))
            .await
            .unwrap();

        assert!(store.dir().join("route-42.json.gz").is_file());
        assert!(store.dir().join("event-42.json.gz").is_file());

        let route_cache = store.get("route", "42").await.unwrap().unwrap();
        let event_cache = store.get("event", "42").await.unwrap().unwrap();

        assert_eq!(route_cache.kind, CacheKind::Route);
        assert_eq!(route_cache.areas.len(), 1);
        assert_eq!(route_cache.areas[0].key, "r-area");

        assert_eq!(event_cache.kind, CacheKind::Event);
        assert_eq!(event_cache.areas.len(), 1);
        assert_eq!(event_cache.areas[0].key, "e-area");

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn multiple_area_updates_merge_and_replace_cleanly() {
        let (root, store) = temp_cache_dir("multi-area");

        store
            .put_area("route", "99", sample_area("cell-1", 49.1, -119.1, 100))
            .await
            .unwrap();
        store
            .put_area("route", "99", sample_area("cell-2", 49.2, -119.2, 200))
            .await
            .unwrap();

        // Replace cell-1 with newer timestamp & payload while preserving cell-2
        let r3 = store
            .put_area("route", "99", sample_area("cell-1", 49.15, -119.15, 300))
            .await
            .unwrap();
        assert_eq!(r3.area_count, 2);

        let loaded = store.get("route", "99").await.unwrap().unwrap();
        assert_eq!(loaded.areas.len(), 2);
        let c1 = loaded.areas.iter().find(|a| a.key == "cell-1").unwrap();
        let c2 = loaded.areas.iter().find(|a| a.key == "cell-2").unwrap();
        assert_eq!(c1.fetched_at, 300);
        assert_eq!(c1.center.as_ref().unwrap().lat, 49.15);
        assert_eq!(c2.fetched_at, 200);

        // Bounds-only area without center/radius also supported
        let bounds_only = OsmCacheAreaInput {
            key: "bbox-3".into(),
            center: None,
            radius_m: None,
            bounds: Some(GeoBounds {
                south: 49.0,
                west: -120.0,
                north: 49.5,
                east: -119.0,
            }),
            fetched_at: None,
            data: json!({ "elements": [] }),
        };
        let r4 = store.put_area("route", "99", bounds_only).await.unwrap();
        assert_eq!(r4.area_count, 3);
        assert!(r4.fetched_at > 0);

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn concurrent_updates_do_not_drop_areas_or_leave_temp_files() {
        let (root, store) = temp_cache_dir("concurrent");
        let mut tasks = Vec::new();
        for i in 0..24 {
            let st = store.clone();
            tasks.push(tokio::spawn(async move {
                let key = format!("area-{i}");
                let lat = 49.0 + (i as f64) * 0.001;
                st.put_area("route", "concurrent-1", sample_area(&key, lat, -119.5, 1000 + i as u64))
                    .await
            }));
        }
        for t in tasks {
            t.await.unwrap().unwrap();
        }

        let loaded = store.get("route", "concurrent-1").await.unwrap().unwrap();
        assert_eq!(loaded.areas.len(), 24);

        let leftover_tmps: Vec<_> = fs::read_dir(store.dir())
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().starts_with(".tmp-"))
            .collect();
        assert!(leftover_tmps.is_empty(), "temp files left behind: {leftover_tmps:?}");

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn validates_ids_kinds_and_failed_writes_preserve_existing_cache() {
        let (root, store) = temp_cache_dir("validation");

        store
            .put_area("route", "safe_1-a", sample_area("ok", 49.0, -119.0, 123))
            .await
            .unwrap();

        for bad_kind in ["", "routes", "user", "../route"] {
            assert!(store.get(bad_kind, "123").await.is_err());
            assert!(store.put_area(bad_kind, "123", sample_area("k", 1.0, 2.0, 1)).await.is_err());
        }

        for bad_id in ["", ".", "..", "../escape", "a/b", "a\\b", "id.json", "bad id", &"x".repeat(65)] {
            assert!(store.get("route", bad_id).await.is_err(), "accepted bad id {bad_id:?}");
            assert!(
                store.put_area("route", bad_id, sample_area("k", 1.0, 2.0, 1)).await.is_err(),
                "accepted bad id {bad_id:?}"
            );
        }

        // Bad area inputs must fail cleanly without disturbing existing valid cache
        let bad_area_no_geo = OsmCacheAreaInput {
            key: "bad-geo".into(),
            center: None,
            radius_m: None,
            bounds: None,
            fetched_at: Some(999),
            data: json!({ "elements": [] }),
        };
        assert!(store.put_area("route", "safe_1-a", bad_area_no_geo).await.is_err());

        let bad_area_non_obj = OsmCacheAreaInput {
            key: "bad-data".into(),
            center: Some(LatLng { lat: 49.0, lng: -119.0 }),
            radius_m: Some(500.0),
            bounds: None,
            fetched_at: Some(999),
            data: json!([1, 2, 3]),
        };
        assert!(store.put_area("route", "safe_1-a", bad_area_non_obj).await.is_err());

        let still_valid = store.get("route", "safe_1-a").await.unwrap().unwrap();
        assert_eq!(still_valid.areas.len(), 1);
        assert_eq!(still_valid.areas[0].key, "ok");

        let _ = fs::remove_dir_all(&root);
    }
}
