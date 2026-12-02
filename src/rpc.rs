use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use crate::linux_runtime::{AppHandle, State};

#[derive(Deserialize, Debug)]
pub struct RpcRequest {
    pub id: Value,
    pub cmd: String,
    pub args: Option<Value>,
}

#[derive(Serialize, Debug)]
pub struct RpcResponse {
    pub id: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub async fn run_rpc_server(app_handle: AppHandle) {
    let (tx, mut rx) = tokio::sync::mpsc::channel::<String>(100);

    std::thread::spawn(move || {
        use std::io::BufRead;
        let stdin = std::io::stdin();
        let mut reader = stdin.lock();
        let mut buffer = String::new();

        while let Ok(bytes) = reader.read_line(&mut buffer) {
            if bytes == 0 {
                break;
            }
            let line = buffer.trim().to_string();
            if !line.is_empty() {
                if tx.blocking_send(line).is_err() {
                    break;
                }
            }
            buffer.clear();
        }
    });

    println!("[rpc] Terra Rust RPC server started on stdio");

    while let Some(line) = rx.recv().await {
        if let Ok(req) = serde_json::from_str::<RpcRequest>(&line) {
            let req_id = req.id.clone();
            let cmd = req.cmd.clone();
            let app = app_handle.clone();

            tokio::spawn(async move {
                let result = dispatch_rpc_command(&app, &cmd, req.args).await;
                let resp = match result {
                    Ok(val) => RpcResponse { id: req_id, result: Some(val), error: None },
                    Err(err_msg) => RpcResponse { id: req_id, result: None, error: Some(err_msg) },
                };
                if let Ok(json_str) = serde_json::to_string(&resp) {
                    use std::io::Write;
                    let mut out = std::io::stdout().lock();
                    let _ = writeln!(out, "{json_str}");
                    let _ = out.flush();
                }
            });
        }
    }

    println!("[rpc] stdin closed, shutting down");
    if let Some(ble) = app_handle.try_state::<crate::ble::Ble>() {
        if let Ok(b) = crate::ble::broker(&ble) {
            let _ = b.disconnect_all().await;
        }
    }
}

async fn dispatch_rpc_command(
    app: &AppHandle,
    cmd: &str,
    args: Option<Value>,
) -> Result<Value, String> {
    let args_val = args.unwrap_or_else(|| json!({}));

    match cmd {
        "shim_log" => {
            if let Some(kind) = args_val.get("kind").and_then(|v| v.as_str()) {
                if kind.starts_with("auto-pair")
                    || kind == "silent auto-pair prefers mode"
                    || kind == "native-ble"
                    || kind == "gatt.connect"
                    || kind == "gatt.connected"
                    || kind == "gatt.disconnect"
                    || kind == "GATT operation failed"
                {
                    let detail = args_val.get("detail").cloned().unwrap_or(json!(null));
                    println!("[shim] {kind}: {detail}");
                }
            }
            Ok(json!(null))
        }

        "addons_list" => {
            let list = crate::addons::addons_list(app.clone()).await;
            serde_json::to_value(list).map_err(|e| e.to_string())
        }

        "addons_activate" => {
            let active: Vec<String> = serde_json::from_value(args_val.get("active").cloned().unwrap_or(json!([]))).unwrap_or_default();
            let url = args_val.get("url").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let res = crate::addons::addons_activate(app.clone(), url, active).await;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }

        "addons_set_enabled" => {
            let store: State<'_, crate::addons::AddonStore> = app.state();
            let id = args_val.get("id").and_then(|v| v.as_str()).ok_or("missing id")?.to_string();
            let enabled = args_val.get("enabled").and_then(|v| v.as_bool()).ok_or("missing enabled")?;
            crate::addons::addons_set_enabled(store, id, enabled)?;
            Ok(json!(null))
        }

        "addon_storage_get" => {
            let store: State<'_, crate::addons::AddonStore> = app.state();
            let id = args_val.get("id").and_then(|v| v.as_str()).ok_or("missing id")?.to_string();
            let key = args_val.get("key").and_then(|v| v.as_str()).ok_or("missing key")?.to_string();
            let res = crate::addons::addon_storage_get(store, id, key)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }

        "addon_storage_set" => {
            let store: State<'_, crate::addons::AddonStore> = app.state();
            let id = args_val.get("id").and_then(|v| v.as_str()).ok_or("missing id")?.to_string();
            let key = args_val.get("key").and_then(|v| v.as_str()).ok_or("missing key")?.to_string();
            let val = args_val.get("value").cloned().unwrap_or(json!(null));
            crate::addons::addon_storage_set(store, id, key, val)?;
            Ok(json!(null))
        }

        "addon_storage_remove" => {
            let store: State<'_, crate::addons::AddonStore> = app.state();
            let id = args_val.get("id").and_then(|v| v.as_str()).ok_or("missing id")?.to_string();
            let key = args_val.get("key").and_then(|v| v.as_str()).ok_or("missing key")?.to_string();
            crate::addons::addon_storage_remove(store, id, key)?;
            Ok(json!(null))
        }

        "addon_osm_cache_get" => {
            let store: State<'_, crate::osm_cache::OsmCacheStore> = app.state();
            let kind = args_val.get("kind").and_then(|v| v.as_str()).ok_or("missing kind")?.to_string();
            let id = args_val.get("id").and_then(|v| v.as_str()).ok_or("missing id")?.to_string();
            let res = crate::osm_cache::addon_osm_cache_get(store, kind, id).await?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }

        "addon_osm_cache_put_area" => {
            let store: State<'_, crate::osm_cache::OsmCacheStore> = app.state();
            let kind = args_val.get("kind").and_then(|v| v.as_str()).ok_or("missing kind")?.to_string();
            let id = args_val.get("id").and_then(|v| v.as_str()).ok_or("missing id")?.to_string();
            let area_val = args_val.get("area").cloned().ok_or("missing area")?;
            let area = serde_json::from_value(area_val).map_err(|e| e.to_string())?;
            let res = crate::osm_cache::addon_osm_cache_put_area(store, kind, id, area).await?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }

        "addon_settings_get" => {
            let store: State<'_, crate::addons::AddonStore> = app.state();
            let id = args_val.get("id").and_then(|v| v.as_str()).ok_or("missing id")?.to_string();
            let res = crate::addons::addon_settings_get(app.clone(), store, id).await?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }

        "addon_settings_set" => {
            let store: State<'_, crate::addons::AddonStore> = app.state();
            let id = args_val.get("id").and_then(|v| v.as_str()).ok_or("missing id")?.to_string();
            let key = args_val.get("key").and_then(|v| v.as_str()).ok_or("missing key")?.to_string();
            let val = args_val.get("value").cloned().unwrap_or(json!(null));
            crate::addons::addon_settings_set(app.clone(), store, id, key, val).await?;
            Ok(json!(null))
        }

        "addon_settings_reset" => {
            let store: State<'_, crate::addons::AddonStore> = app.state();
            let id = args_val.get("id").and_then(|v| v.as_str()).ok_or("missing id")?.to_string();
            crate::addons::addon_settings_reset(app.clone(), store, id).await?;
            Ok(json!(null))
        }

        "addon_settings_export" => {
            let store: State<'_, crate::addons::AddonStore> = app.state();
            let id = args_val.get("id").and_then(|v| v.as_str()).ok_or("missing id")?.to_string();
            let res = crate::addons::addon_settings_export(app.clone(), store, id).await?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }

        "addon_settings_import" => {
            let store: State<'_, crate::addons::AddonStore> = app.state();
            let id = args_val.get("id").and_then(|v| v.as_str()).ok_or("missing id")?.to_string();
            let payload = args_val.get("payload").cloned().ok_or("missing payload")?;
            let res = crate::addons::addon_settings_import(app.clone(), store, id, payload).await?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }

        "addons_catalog" => {
            let store: State<'_, crate::addons::AddonStore> = app.state();
            let refresh = args_val.get("refresh").and_then(|v| v.as_bool());
            let res = crate::addons::addons_catalog(app.clone(), store, refresh).await?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }

        "addons_install_github" => {
            let store: State<'_, crate::addons::AddonStore> = app.state();
            let id = args_val.get("id").and_then(|v| v.as_str()).ok_or("missing id")?.to_string();
            let res = crate::addons::addons_install_github(app.clone(), store, id).await?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }

        "addons_install_zip" => {
            let base64 = args_val.get("base64").and_then(|v| v.as_str()).ok_or("missing base64")?.to_string();
            let filename = args_val.get("filename").and_then(|v| v.as_str()).map(|s| s.to_string());
            let res = crate::addons::addons_install_zip(app.clone(), base64, filename).await?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }

        "addons_uninstall" => {
            let id = args_val.get("id").and_then(|v| v.as_str()).ok_or("missing id")?.to_string();
            let res = crate::addons::addons_uninstall(app.clone(), id).await?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }

        "addon_http" => {
            let store: State<'_, crate::addons::AddonStore> = app.state();
            let addon = args_val.get("addon").and_then(|v| v.as_str()).ok_or("missing addon")?.to_string();
            let req_val = args_val.get("req").cloned().ok_or("missing req")?;
            let req = serde_json::from_value(req_val).map_err(|e| e.to_string())?;
            let res = crate::addons::addon_http(app.clone(), store, addon, req).await?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }

        "addon_save_file" => {
            let addon = args_val.get("addon").and_then(|v| v.as_str()).ok_or("missing addon")?.to_string();
            let filename = args_val.get("filename").and_then(|v| v.as_str()).ok_or("missing filename")?.to_string();
            let base64 = args_val.get("base64").and_then(|v| v.as_str()).ok_or("missing base64")?.to_string();
            let path = crate::addons::addon_save_file(app.clone(), addon, filename, base64).await?;
            Ok(json!(path))
        }

        "addon_udp_send" => {
            let store: State<'_, crate::addons::AddonStore> = app.state();
            let addon = args_val.get("addon").and_then(|v| v.as_str()).ok_or("missing addon")?.to_string();
            let target = args_val.get("target").and_then(|v| v.as_str()).ok_or("missing target")?.to_string();
            let payload = args_val.get("payload").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let sent = crate::addons::addon_udp_send(app.clone(), store, addon, target, payload).await?;
            Ok(json!(sent))
        }

        "addon_tcp_connect" => {
            let store: State<'_, crate::addons::AddonStore> = app.state();
            let addon = args_val.get("addon").and_then(|v| v.as_str()).ok_or("missing addon")?.to_string();
            let host = args_val.get("host").and_then(|v| v.as_str()).ok_or("missing host")?.to_string();
            let port = args_val.get("port").and_then(|v| v.as_u64()).ok_or("missing port")? as u16;
            let timeout_ms = args_val.get("timeoutMs").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
            let id = crate::addons::addon_tcp_connect(app.clone(), store, addon, host, port, timeout_ms).await?;
            Ok(json!(id))
        }

        "addon_tcp_send" => {
            let addon = args_val.get("addon").and_then(|v| v.as_str()).ok_or("missing addon")?.to_string();
            let conn = args_val.get("conn").and_then(|v| v.as_str()).ok_or("missing conn")?.to_string();
            let base64 = args_val.get("base64").and_then(|v| v.as_str()).ok_or("missing base64")?.to_string();
            let sent = crate::addons::addon_tcp_send(app.clone(), addon, conn, base64).await?;
            Ok(json!(sent))
        }

        "addon_tcp_list" => {
            let addon = args_val.get("addon").and_then(|v| v.as_str()).ok_or("missing addon")?.to_string();
            let list = crate::addons::addon_tcp_list(app.clone(), addon).await?;
            serde_json::to_value(list).map_err(|e| e.to_string())
        }

        "addon_tcp_close" => {
            let addon = args_val.get("addon").and_then(|v| v.as_str()).ok_or("missing addon")?.to_string();
            let conn = args_val.get("conn").and_then(|v| v.as_str()).ok_or("missing conn")?.to_string();
            crate::addons::addon_tcp_close(app.clone(), addon, conn).await?;
            Ok(json!(null))
        }

        "ble_request_device" => {
            let ble_state: State<'_, crate::ble::Ble> = app.state();
            let broker = crate::ble::broker(&ble_state)?;
            let filters = serde_json::from_value(args_val.get("filters").cloned().unwrap_or(json!([]))).unwrap_or_default();
            let exclusions = serde_json::from_value(args_val.get("exclusionFilters").cloned().unwrap_or(json!([]))).unwrap_or_default();
            let accept_all = args_val.get("acceptAll").and_then(|v| v.as_bool()).unwrap_or(false);
            let silent = args_val.get("silent").and_then(|v| v.as_bool()).unwrap_or(false);
            let owner = args_val.get("owner").and_then(|v| v.as_str()).map(|s| s.to_string());
            let exclude_ids: Vec<String> = serde_json::from_value(args_val.get("excludeIds").cloned().unwrap_or(json!([]))).unwrap_or_default();
            let dev = broker.request_device(filters, exclusions, accept_all, silent, owner, exclude_ids).await?;
            serde_json::to_value(dev).map_err(|e| e.to_string())
        }

        "ble_connect" => {
            let ble_state: State<'_, crate::ble::Ble> = app.state();
            let broker = crate::ble::broker(&ble_state)?;
            let id = args_val.get("id").and_then(|v| v.as_str()).ok_or("missing id")?;
            let wait_visible = args_val.get("waitVisible").and_then(|v| v.as_bool()).unwrap_or(false);
            let svcs = broker.connect_with_wait(id, wait_visible).await?;
            serde_json::to_value(svcs).map_err(|e| e.to_string())
        }

        "ble_disconnect" => {
            let ble_state: State<'_, crate::ble::Ble> = app.state();
            let broker = crate::ble::broker(&ble_state)?;
            let id = args_val.get("id").and_then(|v| v.as_str()).ok_or("missing id")?;
            broker.disconnect(id).await?;
            Ok(json!(null))
        }

        "ble_disconnect_all" => {
            let ble_state: State<'_, crate::ble::Ble> = app.state();
            let broker = crate::ble::broker(&ble_state)?;
            broker.disconnect_all().await?;
            Ok(json!(null))
        }

        "ble_forget" => {
            let ble_state: State<'_, crate::ble::Ble> = app.state();
            let broker = crate::ble::broker(&ble_state)?;
            let id = args_val.get("id").and_then(|v| v.as_str()).ok_or("missing id")?;
            broker.forget(id).await?;
            Ok(json!(null))
        }

        "ble_devices_status" => {
            let ble_state: State<'_, crate::ble::Ble> = app.state();
            let broker = crate::ble::broker(&ble_state)?;
            let list = broker.devices_status().await;
            serde_json::to_value(list).map_err(|e| e.to_string())
        }

        "ble_native_scan_start" => {
            let ble_state: State<'_, crate::ble::Ble> = app.state();
            let broker = crate::ble::broker(&ble_state)?;
            broker.set_native_scan(true).await?;
            Ok(json!(null))
        }

        "ble_native_scan_stop" => {
            let ble_state: State<'_, crate::ble::Ble> = app.state();
            let broker = crate::ble::broker(&ble_state)?;
            broker.set_native_scan(false).await?;
            Ok(json!(null))
        }

        "ble_scan_candidates" => {
            let ble_state: State<'_, crate::ble::Ble> = app.state();
            let broker = crate::ble::broker(&ble_state)?;
            let filter_uuids: Vec<String> = serde_json::from_value(
                args_val.get("filterUuids").cloned().unwrap_or(json!([])),
            )
            .unwrap_or_default();
            let list = broker.scan_candidates(filter_uuids).await;
            serde_json::to_value(list).map_err(|e| e.to_string())
        }

        "ble_remember" => {
            let ble_state: State<'_, crate::ble::Ble> = app.state();
            let broker = crate::ble::broker(&ble_state)?;
            let id = args_val.get("id").and_then(|v| v.as_str()).ok_or("missing id")?.to_string();
            let name = args_val.get("name").and_then(|v| v.as_str()).map(|s| s.to_string());
            broker.remember_device(id, name).await?;
            Ok(json!(null))
        }

        "ble_drop_device" => {
            let ble_state: State<'_, crate::ble::Ble> = app.state();
            let broker = crate::ble::broker(&ble_state)?;
            let id = args_val.get("id").and_then(|v| v.as_str()).ok_or("missing id")?;
            broker.drop_device(id).await?;
            Ok(json!(null))
        }

        "ble_drop_all" => {
            let ble_state: State<'_, crate::ble::Ble> = app.state();
            let broker = crate::ble::broker(&ble_state)?;
            broker.drop_all().await?;
            Ok(json!(null))
        }

        "ble_remembered" => {
            let ble_state: State<'_, crate::ble::Ble> = app.state();
            let broker = crate::ble::broker(&ble_state)?;
            let owner = args_val.get("owner").and_then(|v| v.as_str()).map(|s| s.to_string());
            let known = broker.known.lock().await;
            let list: Vec<_> = known
                .iter()
                .filter(|k| owner.as_ref().map_or(false, |o| k.owner.as_deref() == Some(o.as_str())))
                .map(|k| crate::ble::DeviceInfo { id: k.id.clone(), name: k.name.clone() })
                .collect();
            serde_json::to_value(list).map_err(|e| e.to_string())
        }

        "ble_release" => {
            let ble_state: State<'_, crate::ble::Ble> = app.state();
            let broker = crate::ble::broker(&ble_state)?;
            let owner = args_val.get("owner").and_then(|v| v.as_str()).ok_or("missing owner")?.to_string();
            let released = args_val.get("released").and_then(|v| v.as_bool()).unwrap_or(false);
            let mut r = broker.released.lock().await;
            if released {
                r.insert(owner);
            } else {
                r.remove(&owner);
            }
            Ok(json!(null))
        }

        "ble_read" => {
            let ble_state: State<'_, crate::ble::Ble> = app.state();
            let broker = crate::ble::broker(&ble_state)?;
            let id = args_val.get("id").and_then(|v| v.as_str()).ok_or("missing id")?;
            let s = args_val.get("service").or_else(|| args_val.get("s")).and_then(|v| v.as_str()).ok_or("missing service")?;
            let c = args_val.get("characteristic").or_else(|| args_val.get("c")).and_then(|v| v.as_str()).ok_or("missing characteristic")?;
            let val = broker.read(id, s, c).await?;
            Ok(json!(val))
        }

        "ble_write" => {
            let ble_state: State<'_, crate::ble::Ble> = app.state();
            let broker = crate::ble::broker(&ble_state)?;
            let id = args_val.get("id").and_then(|v| v.as_str()).ok_or("missing id")?;
            let s = args_val.get("service").or_else(|| args_val.get("s")).and_then(|v| v.as_str()).ok_or("missing service")?;
            let c = args_val.get("characteristic").or_else(|| args_val.get("c")).and_then(|v| v.as_str()).ok_or("missing characteristic")?;
            let val = args_val.get("value").and_then(|v| v.as_str()).ok_or("missing value")?;
            let with_resp = args_val.get("withResponse").and_then(|v| v.as_bool()).unwrap_or(true);
            broker.write(id, s, c, val, with_resp).await?;
            Ok(json!(null))
        }

        "ble_subscribe" => {
            let ble_state: State<'_, crate::ble::Ble> = app.state();
            let broker = crate::ble::broker(&ble_state)?;
            let id = args_val.get("id").and_then(|v| v.as_str()).ok_or("missing id")?;
            let s = args_val.get("service").or_else(|| args_val.get("s")).and_then(|v| v.as_str()).ok_or("missing service")?;
            let c = args_val.get("characteristic").or_else(|| args_val.get("c")).and_then(|v| v.as_str()).ok_or("missing characteristic")?;
            broker.subscribe(id, s, c, true).await?;
            Ok(json!(null))
        }

        "ble_unsubscribe" => {
            let ble_state: State<'_, crate::ble::Ble> = app.state();
            let broker = crate::ble::broker(&ble_state)?;
            let id = args_val.get("id").and_then(|v| v.as_str()).ok_or("missing id")?;
            let s = args_val.get("service").or_else(|| args_val.get("s")).and_then(|v| v.as_str()).ok_or("missing service")?;
            let c = args_val.get("characteristic").or_else(|| args_val.get("c")).and_then(|v| v.as_str()).ok_or("missing characteristic")?;
            broker.subscribe(id, s, c, false).await?;
            Ok(json!(null))
        }

        "chooser_candidates" => {
            let ble_state: State<'_, crate::ble::Ble> = app.state();
            let broker = crate::ble::broker(&ble_state)?;
            let candidates = broker.candidates().await;
            serde_json::to_value(candidates).map_err(|e| e.to_string())
        }

        "chooser_pick" => {
            let ble_state: State<'_, crate::ble::Ble> = app.state();
            let broker = crate::ble::broker(&ble_state)?;
            let id = args_val.get("id").and_then(|v| v.as_str()).ok_or("missing id")?.to_string();
            broker.resolve(Some(id)).await;
            Ok(json!(null))
        }

        "chooser_cancel" => {
            let ble_state: State<'_, crate::ble::Ble> = app.state();
            let broker = crate::ble::broker(&ble_state)?;
            broker.resolve(None).await;
            Ok(json!(null))
        }

        "ride_push" => {
            let store: State<'_, crate::ride::Ride> = app.state();
            let data = args_val.get("data").cloned().unwrap_or(json!(null));
            crate::ride::ride_push(store, data);
            Ok(json!(null))
        }

        "ride_latest" => {
            let store: State<'_, crate::ride::Ride> = app.state();
            let res = crate::ride::ride_latest(store);
            serde_json::to_value(res).map_err(|e| e.to_string())
        }

        "ride_history" => {
            let store: State<'_, crate::ride::Ride> = app.state();
            let limit = args_val.get("limit").and_then(|v| v.as_u64()).map(|n| n as usize);
            let res = crate::ride::ride_history(store, limit);
            serde_json::to_value(res).map_err(|e| e.to_string())
        }

        "discord_set_activity" => {
            let st: State<'_, crate::discord::Discord> = app.state();
            let activity = args_val.get("activity").cloned().ok_or("missing activity")?;
            crate::discord::discord_set_activity(app.clone(), st, activity).await
        }

        "discord_clear_activity" => {
            let st: State<'_, crate::discord::Discord> = app.state();
            let cid = args_val.get("clientId").and_then(|v| v.as_str()).unwrap_or("").to_string();
            crate::discord::discord_clear_activity(app.clone(), st, cid).await
        }

        "discord_status" => {
            let st: State<'_, crate::discord::Discord> = app.state();
            crate::discord::discord_status(app.clone(), st).await
        }

        "perf_stats" => {
            let st: State<'_, crate::perf::PerfState> = app.state();
            crate::perf::perf_stats(st).await
        }

        "terra_data_dir_status" => {
            crate::android_data_dir::terra_data_dir_status(app.clone())
        }

        "terra_dismiss_data_dir_prompt" => {
            crate::android_data_dir::terra_dismiss_data_dir_prompt(app.clone())
        }

        "terra_reset_all_data" => {
            crate::android_data_dir::terra_reset_all_data(app.clone())
        }

        "terra_pick_data_dir" => {
            Err("Data folder selection is only available on Android.".to_string())
        }

        "terra_export_webview_storage" => {
            crate::android_data_dir::terra_export_webview_storage(app.clone()).await
        }

        "terra_backup_ride" => {
            let key = args_val.get("key").and_then(|v| v.as_str()).ok_or("missing key")?.to_string();
            let session_tag = args_val.get("sessionTag").and_then(|v| v.as_str()).ok_or("missing sessionTag")?.to_string();
            let max_dist = args_val.get("maxDist").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let row_count = args_val.get("rowCount").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
            let payload = args_val.get("payload").and_then(|v| v.as_str()).ok_or("missing payload")?.to_string();
            crate::android_data_dir::terra_backup_ride(app.clone(), key, session_tag, max_dist, row_count, payload).await
        }

        "terra_list_ride_backups" => {
            crate::android_data_dir::terra_list_ride_backups(app.clone()).await
        }

        "terra_read_ride_backup" => {
            let filename = args_val.get("filename").and_then(|v| v.as_str()).ok_or("missing filename")?.to_string();
            crate::android_data_dir::terra_read_ride_backup(app.clone(), filename).await
        }

        "terra_export_ride_gpx" => {
            let filename = args_val.get("filename").and_then(|v| v.as_str()).ok_or("missing filename")?.to_string();
            crate::android_data_dir::terra_export_ride_gpx(app.clone(), filename).await
        }

        "terra_delete_ride_backup" => {
            let filename = args_val.get("filename").and_then(|v| v.as_str()).ok_or("missing filename")?.to_string();
            crate::android_data_dir::terra_delete_ride_backup(app.clone(), filename).await
        }

        _ => Err(format!("Unknown RPC command: {cmd}")),
    }
}
