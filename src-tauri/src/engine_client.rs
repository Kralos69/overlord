use overlord_protocol::{
    ActionJournalEntry, EndpointResolution, PostureReport, ProcessKey, RpcError, RpcErrorCode,
    RpcRequest, RpcResponse, ShutdownReport, TelemetrySnapshot,
};
use std::ffi::c_void;
use std::io::Write;
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::ptr;
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::{
    CloseHandle, GetLastError, GENERIC_READ, GENERIC_WRITE, HANDLE, INVALID_HANDLE_VALUE,
};
use windows_sys::Win32::Storage::FileSystem::{CreateFileW, ReadFile, WriteFile, OPEN_EXISTING};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::Pipes::GetNamedPipeServerProcessId;
use windows_sys::Win32::System::Threading::{
    OpenProcess, CREATE_NO_WINDOW, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SET_QUOTA,
    PROCESS_TERMINATE,
};

const MAX_FRAME: usize = 16 * 1024 * 1024;
const ENGINE_EXE: &str = "overlord-engine.exe";

pub struct EngineClient {
    child: Child,
    job: Option<HANDLE>,
    pipe: Option<HANDLE>,
    shutdown_report: Option<ShutdownReport>,
}

// The raw Win32 pipe/job handles are owned exclusively by this struct and are
// only accessed while the Tauri state mutex is held.
unsafe impl Send for EngineClient {}

fn transport_error(message: &str) -> RpcError {
    RpcError {
        code: RpcErrorCode::Internal,
        message: message.to_string(),
    }
}

impl EngineClient {
    pub fn start() -> Result<Self, String> {
        let exe = locate_engine_executable()?;
        let nonce = generate_nonce()?;
        let pipe_name = format!(r"\\.\pipe\overlord-ipc-{}", uuid::Uuid::new_v4());
        let job_handle = create_kill_on_close_job()?;

        let mut child = match Command::new(&exe)
            .arg("--pipe")
            .arg(&pipe_name)
            .arg("--nonce-stdin")
            .arg("--expected-client-pid")
            .arg(std::process::id().to_string())
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
        {
            Ok(child) => child,
            Err(err) => {
                close_handle(job_handle);
                return Err(format!("failed to spawn {}: {err}", exe.display()));
            }
        };
        let engine_pid = child.id();

        let job = match assign_to_job(job_handle, engine_pid) {
            Ok(()) => Some(job_handle),
            Err(err) => {
                // Some hosts forbid nested job objects. The engine is still
                // torn down via its held process handle and graceful shutdown
                // RPC, so do not hard-fail application boot.
                eprintln!(
                    "overlord: warning: failed to bind engine to kill-on-close job ({err}); continuing with held-handle teardown"
                );
                close_handle(job_handle);
                None
            }
        };

        let nonce_result = (|| -> std::io::Result<()> {
            let mut stdin = child.stdin.take().ok_or_else(|| {
                std::io::Error::new(std::io::ErrorKind::BrokenPipe, "engine stdin unavailable")
            })?;
            stdin.write_all(nonce.as_bytes())?;
            stdin.write_all(b"\n")?;
            stdin.flush()?;
            drop(stdin);
            Ok(())
        })();
        if let Err(err) = nonce_result {
            let _ = child.kill();
            let _ = child.wait();
            if let Some(job) = job {
                close_handle(job);
            }
            return Err(format!("failed to deliver session nonce: {err}"));
        }

        let pipe = match connect_pipe(&pipe_name, &mut child) {
            Ok(pipe) => pipe,
            Err(err) => {
                let _ = child.kill();
                let _ = child.wait();
                if let Some(job) = job {
                    close_handle(job);
                }
                return Err(err);
            }
        };

        let mut server_pid = 0u32;
        let pid_ok = unsafe { GetNamedPipeServerProcessId(pipe, &mut server_pid) };
        if pid_ok == 0 || server_pid != engine_pid {
            let win32_err = unsafe { GetLastError() };
            close_handle(pipe);
            let _ = child.kill();
            let _ = child.wait();
            if let Some(job) = job {
                close_handle(job);
            }
            return Err(format!(
                "named pipe server PID mismatch: expected {engine_pid}, got {server_pid} (win32 error {win32_err})"
            ));
        }

        let mut client = EngineClient {
            child,
            job,
            pipe: Some(pipe),
            shutdown_report: None,
        };

        match client.request(&RpcRequest::Authenticate {
            session_nonce: nonce,
            client_version: "0.1.0".into(),
        }) {
            Ok(RpcResponse::Authenticated) => Ok(client),
            Ok(other) => Err(format!("unexpected authentication response: {other:?}")),
            Err(err) => Err(format!(
                "engine authentication failed: {:?} {}",
                err.code, err.message
            )),
        }
    }

    fn request(&mut self, request: &RpcRequest) -> Result<RpcResponse, RpcError> {
        let pipe = self
            .pipe
            .ok_or_else(|| transport_error("engine pipe is closed"))?;
        let body = serde_json::to_vec(request)
            .map_err(|err| transport_error(&format!("encode request failed: {err}")))?;
        if body.len() > MAX_FRAME {
            return Err(transport_error("request frame exceeds maximum size"));
        }
        write_frame(pipe, &body).map_err(|err| transport_error(&err))?;
        let frame = read_frame(pipe).map_err(|err| transport_error(&err))?;
        let response: RpcResponse = serde_json::from_slice(&frame)
            .map_err(|err| transport_error(&format!("decode response failed: {err}")))?;
        match response {
            RpcResponse::Error(err) => Err(err),
            other => Ok(other),
        }
    }

    pub fn get_snapshot(&mut self) -> Result<TelemetrySnapshot, RpcError> {
        match self.request(&RpcRequest::GetSnapshot)? {
            RpcResponse::Snapshot(snapshot) => Ok(snapshot),
            other => Err(transport_error(&format!(
                "unexpected snapshot response: {other:?}"
            ))),
        }
    }

    pub fn set_eco_qos(
        &mut self,
        target: ProcessKey,
        enabled: bool,
    ) -> Result<ActionJournalEntry, RpcError> {
        match self.request(&RpcRequest::SetEcoQos { target, enabled })? {
            RpcResponse::EcoQosUpdated(entry) => Ok(entry),
            other => Err(transport_error(&format!(
                "unexpected eco qos response: {other:?}"
            ))),
        }
    }

    pub fn resolve_ip(&mut self, ip: String) -> Result<EndpointResolution, RpcError> {
        match self.request(&RpcRequest::ResolveIp { ip })? {
            RpcResponse::IpResolved(resolution) => Ok(resolution),
            other => Err(transport_error(&format!(
                "unexpected resolve ip response: {other:?}"
            ))),
        }
    }

    pub fn suspend_process(
        &mut self,
        target: ProcessKey,
        suspended: bool,
    ) -> Result<ActionJournalEntry, RpcError> {
        match self.request(&RpcRequest::SuspendProcess { target, suspended })? {
            RpcResponse::ActionApplied(entry) => Ok(entry),
            other => Err(transport_error(&format!(
                "unexpected suspend response: {other:?}"
            ))),
        }
    }

    pub fn kill_process(
        &mut self,
        target: ProcessKey,
        kill_tree: bool,
    ) -> Result<ActionJournalEntry, RpcError> {
        match self.request(&RpcRequest::KillProcess { target, kill_tree })? {
            RpcResponse::ActionApplied(entry) => Ok(entry),
            other => Err(transport_error(&format!(
                "unexpected kill response: {other:?}"
            ))),
        }
    }

    pub fn set_gaming_posture(&mut self, enabled: bool) -> Result<PostureReport, RpcError> {
        match self.request(&RpcRequest::SetGamingPosture { enabled })? {
            RpcResponse::PostureUpdated(report) => Ok(report),
            other => Err(transport_error(&format!(
                "unexpected gaming posture response: {other:?}"
            ))),
        }
    }

    pub fn list_journal(&mut self, limit: u32) -> Result<Vec<ActionJournalEntry>, RpcError> {
        match self.request(&RpcRequest::ListJournal { limit })? {
            RpcResponse::Journal(entries) => Ok(entries),
            other => Err(transport_error(&format!(
                "unexpected journal response: {other:?}"
            ))),
        }
    }

    pub fn rollback_action(
        &mut self,
        journal_id: String,
        force_on_drift: bool,
    ) -> Result<ActionJournalEntry, RpcError> {
        match self.request(&RpcRequest::RollbackAction {
            journal_id,
            force_on_drift,
        })? {
            RpcResponse::ActionRolledBack(entry) => Ok(entry),
            other => Err(transport_error(&format!(
                "unexpected rollback response: {other:?}"
            ))),
        }
    }

    pub fn shutdown_and_verify(
        &mut self,
        revert_session_eco_qos: bool,
    ) -> Result<ShutdownReport, String> {
        if let Some(report) = &self.shutdown_report {
            return Ok(report.clone());
        }

        let rpc_result = if self.pipe.is_some() {
            match self.request(&RpcRequest::Shutdown {
                revert_session_eco_qos,
            }) {
                Ok(RpcResponse::Shutdown(report)) => Ok(report),
                Ok(other) => Err(format!("unexpected shutdown response: {other:?}")),
                Err(err) => Err(format!(
                    "shutdown RPC failed: {:?} {}",
                    err.code, err.message
                )),
            }
        } else {
            Err("engine pipe is already closed".to_string())
        };

        if let Some(pipe) = self.pipe.take() {
            close_handle(pipe);
        }

        let deadline = Instant::now() + Duration::from_millis(1500);
        let mut exited = false;
        loop {
            match self.child.try_wait() {
                Ok(Some(_)) => {
                    exited = true;
                    break;
                }
                Ok(None) => {}
                Err(_) => {}
            }
            if Instant::now() >= deadline {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        if !exited {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
        if let Some(job) = self.job.take() {
            close_handle(job);
        }
        if !matches!(self.child.try_wait(), Ok(Some(_))) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }

        let report = rpc_result?;
        self.shutdown_report = Some(report.clone());
        Ok(report)
    }
}

impl Drop for EngineClient {
    fn drop(&mut self) {
        if self.shutdown_report.is_none() {
            let _ = self.shutdown_and_verify(false);
        }
        if let Some(pipe) = self.pipe.take() {
            close_handle(pipe);
        }
        if let Some(job) = self.job.take() {
            close_handle(job);
        }
    }
}

fn close_handle(handle: HANDLE) {
    if !handle.is_null() && handle != INVALID_HANDLE_VALUE {
        unsafe {
            CloseHandle(handle);
        }
    }
}

fn locate_engine_executable() -> Result<PathBuf, String> {
    let mut candidates = Vec::new();

    // Prefer the engine sitting next to the current executable: this covers
    // installed release binaries and cargo's side-by-side dev output.
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join(ENGINE_EXE));
        }
    }

    // Workspace/cwd fallbacks exist only for debug builds; release binaries
    // must always use the engine shipped beside the app executable.
    #[cfg(debug_assertions)]
    {
        let profile = "debug";
        if let Ok(manifest) = std::env::var("CARGO_MANIFEST_DIR") {
            let workspace = PathBuf::from(manifest).join("..");
            candidates.push(workspace.join("target").join(profile).join(ENGINE_EXE));
        }
        if let Ok(cwd) = std::env::current_dir() {
            candidates.push(cwd.join("target").join(profile).join(ENGINE_EXE));
            candidates.push(
                cwd.join("..")
                    .join("target")
                    .join(profile)
                    .join(ENGINE_EXE),
            );
        }
    }
    for candidate in &candidates {
        if candidate.is_file() {
            return Ok(candidate.clone());
        }
    }
    Err(format!(
        "could not locate {ENGINE_EXE}; build it with `cargo build -p overlord-engine --bin overlord-engine`"
    ))
}

fn generate_nonce() -> Result<String, String> {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes)
        .map_err(|err| format!("failed to generate cryptographic session nonce: {err}"))?;
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    Ok(out)
}

fn create_kill_on_close_job() -> Result<HANDLE, String> {
    unsafe {
        let job = CreateJobObjectW(ptr::null(), ptr::null());
        if job.is_null() {
            return Err(format!(
                "CreateJobObjectW failed (win32 error {})",
                GetLastError()
            ));
        }
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &limits as *const _ as *const c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        ) == 0
        {
            let err = GetLastError();
            CloseHandle(job);
            return Err(format!("SetInformationJobObject failed (win32 error {err})"));
        }
        Ok(job)
    }
}

fn assign_to_job(job: HANDLE, pid: u32) -> Result<(), String> {
    unsafe {
        let process = OpenProcess(
            PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION,
            0,
            pid,
        );
        if process.is_null() {
            return Err(format!(
                "OpenProcess({pid}) failed (win32 error {})",
                GetLastError()
            ));
        }
        let ok = AssignProcessToJobObject(job, process);
        let err = if ok == 0 { Some(GetLastError()) } else { None };
        CloseHandle(process);
        match err {
            Some(code) => Err(format!(
                "AssignProcessToJobObject failed (win32 error {code})"
            )),
            None => Ok(()),
        }
    }
}

fn connect_pipe(pipe_name: &str, child: &mut Child) -> Result<HANDLE, String> {
    let wide: Vec<u16> = pipe_name.encode_utf16().chain([0]).collect();
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        let handle = unsafe {
            CreateFileW(
                wide.as_ptr(),
                GENERIC_READ | GENERIC_WRITE,
                0,
                ptr::null(),
                OPEN_EXISTING,
                0,
                ptr::null_mut(),
            )
        };
        if handle != INVALID_HANDLE_VALUE && !handle.is_null() {
            return Ok(handle);
        }
        let last_error = unsafe { GetLastError() };
        if let Ok(Some(status)) = child.try_wait() {
            return Err(format!(
                "overlord-engine exited before pipe connection ({status}); win32 error {last_error}"
            ));
        }
        if Instant::now() >= deadline {
            return Err(format!(
                "timed out connecting to named pipe {pipe_name} (win32 error {last_error})"
            ));
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn write_frame(pipe: HANDLE, body: &[u8]) -> Result<(), String> {
    let mut data = Vec::with_capacity(4 + body.len());
    data.extend_from_slice(&(body.len() as u32).to_le_bytes());
    data.extend_from_slice(body);
    let mut offset = 0usize;
    while offset < data.len() {
        let mut written = 0u32;
        let ok = unsafe {
            WriteFile(
                pipe,
                data[offset..].as_ptr(),
                (data.len() - offset) as u32,
                &mut written,
                ptr::null_mut(),
            )
        };
        if ok == 0 || written == 0 {
            return Err(format!(
                "pipe WriteFile failed (win32 error {})",
                unsafe { GetLastError() }
            ));
        }
        offset += written as usize;
    }
    Ok(())
}

fn read_frame(pipe: HANDLE) -> Result<Vec<u8>, String> {
    let mut header = [0u8; 4];
    read_exact(pipe, &mut header)?;
    let len = u32::from_le_bytes(header) as usize;
    if len > MAX_FRAME {
        return Err("response frame exceeds maximum size".to_string());
    }
    let mut body = vec![0u8; len];
    read_exact(pipe, &mut body)?;
    Ok(body)
}

fn read_exact(pipe: HANDLE, buffer: &mut [u8]) -> Result<(), String> {
    let mut offset = 0usize;
    while offset < buffer.len() {
        let mut read = 0u32;
        let ok = unsafe {
            ReadFile(
                pipe,
                buffer[offset..].as_mut_ptr(),
                (buffer.len() - offset) as u32,
                &mut read,
                ptr::null_mut(),
            )
        };
        if ok == 0 || read == 0 {
            return Err(format!(
                "pipe ReadFile failed (win32 error {})",
                unsafe { GetLastError() }
            ));
        }
        offset += read as usize;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows_sys::Win32::Foundation::STILL_ACTIVE;
    use windows_sys::Win32::System::Threading::GetExitCodeProcess;

    fn process_is_active(pid: u32) -> bool {
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                return false;
            }
            let mut exit_code = 0u32;
            let ok = GetExitCodeProcess(handle, &mut exit_code);
            CloseHandle(handle);
            ok != 0 && exit_code == STILL_ACTIVE as u32
        }
    }

    #[test]
    fn e2e_spawn_real_engine_snapshot_and_zero_dangling_exit() {
        let boot_started = Instant::now();
        let mut client = EngineClient::start().expect("real overlord-engine should boot");
        let boot_ms = boot_started.elapsed().as_millis();
        println!("cold boot: {boot_ms} ms");

        let snapshot_started = Instant::now();
        let snapshot = client.get_snapshot().expect("snapshot RPC should succeed");
        let snapshot_ms = snapshot_started.elapsed().as_millis();
        let engine_pid = snapshot.health.engine_pid;
        assert!(!snapshot.processes.is_empty(), "expected processes");
        assert!(!snapshot.sockets.is_empty(), "expected sockets");
        assert!(snapshot.health.zero_driver_mode, "expected zero-driver mode");
        println!(
            "first snapshot RPC: {snapshot_ms} ms; snapshot: engine pid {engine_pid}, {} processes, {} sockets, gpu={} ({:?})",
            snapshot.processes.len(),
            snapshot.sockets.len(),
            snapshot.gpu.available,
            snapshot.gpu.name
        );

        let shutdown_started = Instant::now();
        let report = client
            .shutdown_and_verify(true)
            .expect("clean shutdown should succeed");
        let shutdown_ms = shutdown_started.elapsed().as_millis();
        println!(
            "shutdown: {shutdown_ms} ms (engine reported {} ms), clean={}, reverted={}",
            report.shutdown_ms, report.clean, report.reverted_actions
        );
        assert!(report.clean, "shutdown report should be clean");
        assert_eq!(report.engine_pid, engine_pid);

        // Idempotent second call must not error.
        let repeated = client
            .shutdown_and_verify(true)
            .expect("repeated shutdown should be idempotent");
        assert_eq!(repeated, report);

        assert!(
            !process_is_active(engine_pid),
            "dangling overlord-engine.exe process {engine_pid} is still active"
        );
        println!("verified zero-dangling exit for engine pid {engine_pid}");
    }
}
