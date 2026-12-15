mod engine_client;

use engine_client::EngineClient;
use overlord_protocol::{
    ActionJournalEntry, EndpointResolution, PostureReport, ProcessKey, RpcError, ShutdownReport,
    TelemetrySnapshot,
};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use tauri::Manager;

struct AppState {
    engine: Mutex<Option<EngineClient>>,
    quitting: AtomicBool,
}

impl AppState {
    fn new() -> Self {
        Self {
            engine: Mutex::new(None),
            quitting: AtomicBool::new(false),
        }
    }

    fn ensure_started(&self) -> Result<(), String> {
        if self.quitting.load(Ordering::SeqCst) {
            return Err("engine is shutting down".to_string());
        }
        let mut guard = self
            .engine
            .lock()
            .map_err(|_| "engine state lock poisoned".to_string())?;
        if self.quitting.load(Ordering::SeqCst) {
            return Err("engine is shutting down".to_string());
        }
        if guard.is_none() {
            *guard = Some(EngineClient::start()?);
        }
        Ok(())
    }

    fn with_engine<T>(
        &self,
        call: impl FnOnce(&mut EngineClient) -> Result<T, RpcError>,
    ) -> Result<T, String> {
        if self.quitting.load(Ordering::SeqCst) {
            return Err("engine is shutting down".to_string());
        }
        let mut guard = self
            .engine
            .lock()
            .map_err(|_| "engine state lock poisoned".to_string())?;
        if self.quitting.load(Ordering::SeqCst) {
            return Err("engine is shutting down".to_string());
        }
        if guard.is_none() {
            *guard = Some(EngineClient::start()?);
        }
        let client = guard
            .as_mut()
            .ok_or_else(|| "engine unavailable".to_string())?;
        call(client).map_err(format_rpc_error)
    }

    fn shutdown(&self, revert_session_eco_qos: bool) -> Result<ShutdownReport, String> {
        self.quitting.store(true, Ordering::SeqCst);
        let mut guard = self
            .engine
            .lock()
            .map_err(|_| "engine state lock poisoned".to_string())?;
        match guard.as_mut() {
            Some(client) => client.shutdown_and_verify(revert_session_eco_qos),
            None => Ok(ShutdownReport {
                clean: true,
                engine_pid: 0,
                reverted_actions: 0,
                shutdown_ms: 0,
                message: "engine was not running".to_string(),
            }),
        }
    }
}

fn format_rpc_error(err: RpcError) -> String {
    serde_json::to_string(&err).unwrap_or_else(|_| {
        let escaped = err.message.replace('\\', "\\\\").replace('"', "\\\"");
        format!(r#"{{"code":"internal","message":"{escaped}"}}"#)
    })
}

#[tauri::command]
async fn get_snapshot(app: tauri::AppHandle) -> Result<TelemetrySnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<AppState>()
            .with_engine(|client| client.get_snapshot())
    })
    .await
    .map_err(|err| format!("get_snapshot task failed: {err}"))?
}

#[tauri::command]
async fn set_eco_qos(
    target: ProcessKey,
    enabled: bool,
    app: tauri::AppHandle,
) -> Result<ActionJournalEntry, String> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<AppState>()
            .with_engine(|client| client.set_eco_qos(target, enabled))
    })
    .await
    .map_err(|err| format!("set_eco_qos task failed: {err}"))?
}

#[tauri::command]
async fn resolve_ip(
    ip: String,
    app: tauri::AppHandle,
) -> Result<EndpointResolution, String> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<AppState>()
            .with_engine(|client| client.resolve_ip(ip))
    })
    .await
    .map_err(|err| format!("resolve_ip task failed: {err}"))?
}

#[tauri::command]
async fn suspend_process(
    target: ProcessKey,
    suspended: bool,
    app: tauri::AppHandle,
) -> Result<ActionJournalEntry, String> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<AppState>()
            .with_engine(|client| client.suspend_process(target, suspended))
    })
    .await
    .map_err(|err| format!("suspend_process task failed: {err}"))?
}

#[tauri::command]
async fn kill_process(
    target: ProcessKey,
    kill_tree: bool,
    app: tauri::AppHandle,
) -> Result<ActionJournalEntry, String> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<AppState>()
            .with_engine(|client| client.kill_process(target, kill_tree))
    })
    .await
    .map_err(|err| format!("kill_process task failed: {err}"))?
}

#[tauri::command]
async fn set_gaming_posture(
    enabled: bool,
    app: tauri::AppHandle,
) -> Result<PostureReport, String> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<AppState>()
            .with_engine(|client| client.set_gaming_posture(enabled))
    })
    .await
    .map_err(|err| format!("set_gaming_posture task failed: {err}"))?
}

fn windows_directory() -> Result<std::path::PathBuf, String> {
    use windows_sys::Win32::System::SystemInformation::GetWindowsDirectoryW;
    let mut buf = [0u16; 512];
    let len = unsafe { GetWindowsDirectoryW(buf.as_mut_ptr(), buf.len() as u32) };
    if len > 0 && (len as usize) < buf.len() {
        return Ok(std::path::PathBuf::from(String::from_utf16_lossy(
            &buf[..len as usize],
        )));
    }
    std::env::var_os("SystemRoot")
        .map(std::path::PathBuf::from)
        .ok_or_else(|| "unable to resolve Windows directory".to_string())
}

fn is_drive_letter_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'\\'
}

fn canonicalize_local_file(raw: &str) -> Result<std::path::PathBuf, String> {
    // Reject UNC/device syntax BEFORE touching the filesystem so a malicious
    // path can never trigger an SMB/WebDAV connection (NTLMv2 leak).
    let normalized = raw.trim().replace('/', "\\");
    if normalized.starts_with("\\\\") || normalized.starts_with("\\\\.\\") {
        return Err("UNC, network, and device paths are not allowed".to_string());
    }
    if normalized.is_empty() {
        return Err("empty path".to_string());
    }
    let canonical = std::fs::canonicalize(&normalized)
        .map_err(|err| format!("file not found: {raw} ({err})"))?;
    if !canonical.is_file() {
        return Err(format!("file not found: {raw}"));
    }
    let canonical_text = canonical.to_string_lossy().into_owned();
    let lower = canonical_text.to_ascii_lowercase();
    if lower.starts_with(r"\\?\unc\") || lower.starts_with(r"\\.\") {
        return Err("UNC, network, and device paths are not allowed".to_string());
    }
    let local = if let Some(rest) = canonical_text.strip_prefix(r"\\?\") {
        if !is_drive_letter_path(rest) {
            return Err("only local drive-letter paths are allowed".to_string());
        }
        rest
    } else if lower.starts_with(r"\\") {
        return Err("UNC, network, and device paths are not allowed".to_string());
    } else {
        canonical_text.as_str()
    };
    if !is_drive_letter_path(local) {
        return Err("only absolute local drive-letter paths are allowed".to_string());
    }
    let drive = local.as_bytes()[0] as char;
    let root: Vec<u16> = format!("{drive}:\\").encode_utf16().chain([0]).collect();
    let drive_type = unsafe {
        windows_sys::Win32::Storage::FileSystem::GetDriveTypeW(root.as_ptr())
    };
    if drive_type == windows_sys::Win32::System::WindowsProgramming::DRIVE_REMOTE {
        return Err("remote/network drive paths are not allowed".to_string());
    }
    Ok(std::path::PathBuf::from(local))
}

#[tauri::command]
async fn open_file_location(exe_path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = canonicalize_local_file(&exe_path)?;
        let explorer = windows_directory()?.join("explorer.exe");
        std::process::Command::new(&explorer)
            .arg(format!("/select,{}", path.display()))
            .spawn()
            .map_err(|err| format!("failed to open file location: {err}"))?;
        Ok::<(), String>(())
    })
    .await
    .map_err(|err| format!("open_file_location task failed: {err}"))?
}

#[tauri::command]
async fn list_journal(
    limit: u32,
    app: tauri::AppHandle,
) -> Result<Vec<ActionJournalEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<AppState>()
            .with_engine(|client| client.list_journal(limit))
    })
    .await
    .map_err(|err| format!("list_journal task failed: {err}"))?
}

#[tauri::command]
async fn rollback_action(
    journal_id: String,
    force_on_drift: bool,
    app: tauri::AppHandle,
) -> Result<ActionJournalEntry, String> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<AppState>()
            .with_engine(|client| client.rollback_action(journal_id, force_on_drift))
    })
    .await
    .map_err(|err| format!("rollback_action task failed: {err}"))?
}

#[tauri::command]
async fn game_safe_quit(
    app: tauri::AppHandle,
    revert_session_eco_qos: bool,
) -> Result<ShutdownReport, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let report = app.state::<AppState>().shutdown(revert_session_eco_qos)?;
        let handle = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(180));
            handle.exit(0);
        });
        Ok::<ShutdownReport, String>(report)
    })
    .await
    .map_err(|err| format!("game_safe_quit task failed: {err}"))?
}

fn shutdown_from_app(app: &tauri::AppHandle) {
    if let Some(state) = app.try_state::<AppState>() {
        let _ = state.shutdown(false);
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .manage(AppState::new())
        .invoke_handler(tauri::generate_handler![
            get_snapshot,
            set_eco_qos,
            list_journal,
            rollback_action,
            game_safe_quit,
            resolve_ip,
            suspend_process,
            kill_process,
            set_gaming_posture,
            open_file_location
        ])
        .setup(|app| {
            // Launch the engine on a background thread so the Tauri window
            // appears immediately instead of waiting for process spawn,
            // named-pipe setup, and authentication.
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                if let Some(state) = handle.try_state::<AppState>() {
                    let _ = state.ensure_started();
                }
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { .. } = event {
                shutdown_from_app(window.app_handle());
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building Overlord");

    app.run(|app_handle, event| match event {
        tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit => {
            shutdown_from_app(app_handle);
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::canonicalize_local_file;

    #[test]
    fn open_file_location_rejects_unc_and_device_paths() {
        for raw in [
            r"\\server\share\file.exe",
            r"\\?\UNC\server\share\file.exe",
            r"\\.\pipe\overlord",
            r"\\.\C:\Windows\win.ini",
            r"//server/share/file.exe",
            r"\\?\GLOBALROOT\Device\HarddiskVolumeShadowCopy1\Windows\win.ini",
        ] {
            assert!(
                canonicalize_local_file(raw).is_err(),
                "unsafe path must be rejected before filesystem access: {raw}"
            );
        }
    }

    #[test]
    fn open_file_location_accepts_local_file_without_verbatim_prefix() {
        let path = std::env::temp_dir().join(format!(
            "overlord-open-location-{}-{}.txt",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::write(&path, b"test").expect("write temp file");
        let canonical = canonicalize_local_file(&path.to_string_lossy())
            .expect("local drive file should be accepted");
        let text = canonical.to_string_lossy();
        assert!(text.as_bytes().get(1) == Some(&b':'), "unexpected path: {text}");
        assert!(!text.starts_with(r"\\?\"), "verbatim prefix leaked: {text}");
        let _ = std::fs::remove_file(&path);
    }
}
