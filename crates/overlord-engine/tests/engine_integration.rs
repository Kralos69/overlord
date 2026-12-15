use overlord_engine::{
    actions,
    journal::ActionJournal,
    Engine,
};
use overlord_protocol::{
    EcoQosState, JournalStatus, ProcessKey, ProtectedReason, ProtectionStatus, RpcErrorCode,
    RpcRequest, RpcResponse, SocketProtocol,
};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

struct TempDb {
    path: PathBuf,
}

impl TempDb {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!(
            "overlord-engine-test-{}-{}.db",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDb {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
        let _ = std::fs::remove_file(format!("{}-wal", self.path.display()));
        let _ = std::fs::remove_file(format!("{}-shm", self.path.display()));
    }
}

struct ChildGuard {
    child: Option<Child>,
}

impl ChildGuard {
    fn spawn_harmless() -> Self {
        let child = Command::new("ping")
            .args(["-n", "60", "127.0.0.1"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("failed to spawn harmless ping child");
        Self { child: Some(child) }
    }

    fn pid(&self) -> u32 {
        self.child.as_ref().expect("child already taken").id()
    }
}

impl Drop for ChildGuard {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

#[cfg(windows)]
fn process_creation_time(pid: u32) -> u64 {
    use windows_sys::Win32::Foundation::{CloseHandle, FILETIME};
    use windows_sys::Win32::System::Threading::{
        GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        assert!(!handle.is_null(), "OpenProcess failed for child {pid}");
        let (mut creation, mut exit, mut kernel, mut user) = (
            FILETIME::default(),
            FILETIME::default(),
            FILETIME::default(),
            FILETIME::default(),
        );
        let ok = GetProcessTimes(
            handle,
            &mut creation,
            &mut exit,
            &mut kernel,
            &mut user,
        );
        CloseHandle(handle);
        assert!(ok != 0, "GetProcessTimes failed for child {pid}");
        ((creation.dwHighDateTime as u64) << 32) | creation.dwLowDateTime as u64
    }
}

#[cfg(windows)]
fn force_eco_off(pid: u32) {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{
        OpenProcess, ProcessPowerThrottling, SetProcessInformation,
        PROCESS_POWER_THROTTLING_CURRENT_VERSION, PROCESS_POWER_THROTTLING_EXECUTION_SPEED,
        PROCESS_POWER_THROTTLING_STATE, PROCESS_QUERY_LIMITED_INFORMATION,
        PROCESS_SET_INFORMATION,
    };
    unsafe {
        let handle = OpenProcess(
            PROCESS_SET_INFORMATION | PROCESS_QUERY_LIMITED_INFORMATION,
            0,
            pid,
        );
        assert!(!handle.is_null(), "OpenProcess failed for child {pid}");
        let state = PROCESS_POWER_THROTTLING_STATE {
            Version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
            ControlMask: PROCESS_POWER_THROTTLING_EXECUTION_SPEED,
            StateMask: 0,
        };
        let ok = SetProcessInformation(
            handle,
            ProcessPowerThrottling,
            &state as *const _ as *const _,
            std::mem::size_of_val(&state) as u32,
        );
        CloseHandle(handle);
        assert!(ok != 0, "external EcoQoS reset failed");
    }
}

#[test]
fn protected_targets_are_denied_write() {
    let db = TempDb::new();
    let journal = ActionJournal::open(db.path()).expect("open journal");
    let self_pid = std::process::id();
    let cases = [
        (
            ProcessKey {
                pid: 4,
                creation_time_100ns: 1,
            },
            "System",
            ProtectionStatus::Protected {
                reason: ProtectedReason::SystemCritical,
            },
            RpcErrorCode::ProtectedTargetDenied,
        ),
        (
            ProcessKey {
                pid: self_pid,
                creation_time_100ns: 1,
            },
            "self.exe",
            ProtectionStatus::Protected {
                reason: ProtectedReason::SelfProcess,
            },
            RpcErrorCode::ProtectedTargetDenied,
        ),
        (
            ProcessKey {
                pid: self_pid,
                creation_time_100ns: 0,
            },
            "self.exe",
            ProtectionStatus::Standard,
            RpcErrorCode::IdentityMismatch,
        ),
    ];
    for (key, name, protection, expected_code) in cases {
        let err = actions::set_eco_qos(&journal, key, name.into(), true, protection)
            .expect_err("protected target must be denied");
        assert_eq!(err.code, expected_code, "{}", err.message);
    }
    journal.checkpoint_and_close();
}

#[test]
fn pid_reuse_wrong_creation_time_is_denied() {
    let db = TempDb::new();
    let journal = ActionJournal::open(db.path()).expect("open journal");
    let child = ChildGuard::spawn_harmless();
    let pid = child.pid();
    let real_creation = process_creation_time(pid);
    let wrong_creation = real_creation.wrapping_add(1);
    let err = actions::set_eco_qos(
        &journal,
        ProcessKey {
            pid,
            creation_time_100ns: wrong_creation,
        },
        "ping.exe".into(),
        true,
        ProtectionStatus::Standard,
    )
    .expect_err("wrong creation time must be denied");
    assert_eq!(err.code, RpcErrorCode::IdentityMismatch, "{}", err.message);
    journal.checkpoint_and_close();
}

#[test]
fn real_child_eco_qos_drift_and_rollback() {
    let db = TempDb::new();
    let journal = ActionJournal::open(db.path()).expect("open journal");
    let child = ChildGuard::spawn_harmless();
    let pid = child.pid();
    let creation = process_creation_time(pid);
    let key = ProcessKey {
        pid,
        creation_time_100ns: creation,
    };

    let applied = actions::set_eco_qos(
        &journal,
        key,
        "ping.exe".into(),
        true,
        ProtectionStatus::Standard,
    )
    .expect("enable EcoQoS");
    assert_eq!(applied.status, JournalStatus::Applied);
    assert_eq!(
        actions::read_live_eco_qos(pid, creation).expect("read live state"),
        EcoQosState::Eco
    );

    force_eco_off(pid);
    assert_eq!(
        actions::read_live_eco_qos(pid, creation).expect("read live state"),
        EcoQosState::Normal
    );

    let drift = actions::rollback_eco_qos(&journal, &applied.id, false)
        .expect_err("drift must block non-forced rollback");
    assert_eq!(drift.code, RpcErrorCode::DriftDetected, "{}", drift.message);
    let stored = journal
        .get(&applied.id)
        .expect("read journal entry")
        .expect("entry exists");
    assert_eq!(stored.status, JournalStatus::DriftDetected);

    let forced = actions::rollback_eco_qos(&journal, &applied.id, true)
        .expect("force rollback after drift");
    assert_eq!(forced.status, JournalStatus::RolledBack);
    assert_eq!(
        actions::read_live_eco_qos(pid, creation).expect("read live state"),
        EcoQosState::Normal
    );

    let applied_clean = actions::set_eco_qos(
        &journal,
        key,
        "ping.exe".into(),
        true,
        ProtectionStatus::Standard,
    )
    .expect("enable EcoQoS for clean rollback");
    assert_eq!(applied_clean.status, JournalStatus::Applied);
    assert_eq!(
        actions::read_live_eco_qos(pid, creation).expect("read live state"),
        EcoQosState::Eco
    );
    let rolled_back = actions::rollback_eco_qos(&journal, &applied_clean.id, false)
        .expect("clean rollback without drift");
    assert_eq!(rolled_back.status, JournalStatus::RolledBack);
    assert_eq!(
        actions::read_live_eco_qos(pid, creation).expect("read live state"),
        EcoQosState::Normal
    );
    journal.checkpoint_and_close();
}

#[test]
fn journal_pending_reconciles_without_replay() {
    let db = TempDb::new();
    let pending_id;
    {
        let seeded = ActionJournal::open(db.path()).expect("open journal");
        let pending = seeded
            .pending(
                ProcessKey {
                    pid: 999_999,
                    creation_time_100ns: 7,
                },
                "ghost.exe".into(),
                true,
                EcoQosState::Normal,
            )
            .expect("seed pending row");
        assert_eq!(pending.status, JournalStatus::Pending);
        pending_id = pending.id;
    }
    {
        let engine = Engine::open(db.path()).expect("reopen engine");
        let reconciled = engine
            .journal
            .get(&pending_id)
            .expect("read seeded row")
            .expect("seeded row must exist");
        assert_eq!(reconciled.status, JournalStatus::DriftDetected);
        assert!(
            reconciled
                .error
                .as_deref()
                .is_some_and(|message| message.contains("not replayed")),
            "unexpected error: {:?}",
            reconciled.error
        );
        assert!(reconciled.drift_note.is_some());
        engine.journal.checkpoint_and_close();
    }
}

#[test]
fn interrupted_rollback_pending_reconciles_without_replay() {
    let db = TempDb::new();
    let pending_id;
    {
        let seeded = ActionJournal::open(db.path()).expect("open journal");
        let pending = seeded
            .pending(
                ProcessKey {
                    pid: 999_998,
                    creation_time_100ns: 9,
                },
                "ghost.exe".into(),
                true,
                EcoQosState::Normal,
            )
            .expect("seed pending row");
        let interrupted = seeded
            .update(
                pending,
                JournalStatus::Pending,
                None,
                Some("rollback in progress".into()),
            )
            .expect("mark interrupted rollback");
        assert_eq!(interrupted.status, JournalStatus::Pending);
        assert_eq!(
            interrupted.drift_note.as_deref(),
            Some("rollback in progress")
        );
        pending_id = interrupted.id;
    }
    {
        let engine = Engine::open(db.path()).expect("reopen engine");
        let reconciled = engine
            .journal
            .get(&pending_id)
            .expect("read interrupted rollback row")
            .expect("row must exist");
        assert_eq!(reconciled.status, JournalStatus::DriftDetected);
        assert!(
            reconciled
                .error
                .as_deref()
                .is_some_and(|message| message.contains("not replayed")),
            "unexpected error: {:?}",
            reconciled.error
        );
        assert_eq!(
            reconciled.drift_note.as_deref(),
            Some("startup found an ambiguous mutation; live reconciliation is required")
        );
        assert_eq!(engine.journal.list(10).expect("list journal").len(), 1);
        engine.journal.checkpoint_and_close();
    }
}

#[cfg(windows)]
mod pipe_client {
    use super::*;
    use std::io::{Read, Write};
    use windows_sys::Win32::Foundation::{CloseHandle, GENERIC_READ, GENERIC_WRITE, HANDLE};
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, FlushFileBuffers, ReadFile, WriteFile, OPEN_EXISTING,
    };

    pub struct PipeHandle {
        handle: HANDLE,
    }

    impl PipeHandle {
        pub fn connect(pipe_name: &str) -> Self {
            let wide: Vec<u16> = pipe_name.encode_utf16().chain([0]).collect();
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                let handle = unsafe {
                    CreateFileW(
                        wide.as_ptr(),
                        GENERIC_READ | GENERIC_WRITE,
                        0,
                        std::ptr::null(),
                        OPEN_EXISTING,
                        0,
                        std::ptr::null_mut(),
                    )
                };
                if handle != windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE {
                    return Self { handle };
                }
                assert!(
                    Instant::now() < deadline,
                    "timed out connecting to {pipe_name}"
                );
                std::thread::sleep(Duration::from_millis(10));
            }
        }
    }

    impl Read for PipeHandle {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            let mut read = 0u32;
            let ok = unsafe {
                ReadFile(
                    self.handle,
                    buf.as_mut_ptr(),
                    buf.len() as u32,
                    &mut read,
                    std::ptr::null_mut(),
                )
            };
            if ok == 0 {
                Err(std::io::Error::last_os_error())
            } else {
                Ok(read as usize)
            }
        }
    }

    impl Write for PipeHandle {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            let mut written = 0u32;
            let ok = unsafe {
                WriteFile(
                    self.handle,
                    buf.as_ptr(),
                    buf.len() as u32,
                    &mut written,
                    std::ptr::null_mut(),
                )
            };
            if ok == 0 {
                Err(std::io::Error::last_os_error())
            } else {
                Ok(written as usize)
            }
        }

        fn flush(&mut self) -> std::io::Result<()> {
            unsafe {
                if FlushFileBuffers(self.handle) == 0 {
                    return Err(std::io::Error::last_os_error());
                }
            }
            Ok(())
        }
    }

    impl Drop for PipeHandle {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.handle);
            }
        }
    }

    pub fn call(pipe: &mut PipeHandle, request: &RpcRequest) -> RpcResponse {
        let body = serde_json::to_vec(request).expect("serialize request");
        overlord_engine::ipc::write_frame(pipe, &body).expect("write request frame");
        let body = overlord_engine::ipc::read_frame(pipe).expect("read response frame");
        serde_json::from_slice(&body).expect("deserialize response")
    }
}

#[cfg(windows)]
#[test]
fn named_pipe_auth_replay_snapshot_and_clean_shutdown() {
    use pipe_client::{call, PipeHandle};
    use std::sync::mpsc;

    let db = TempDb::new();
    let engine = Engine::open(db.path()).expect("open engine");
    let pipe_name = format!(r"\\.\pipe\overlord-test-{}", uuid::Uuid::new_v4());
    let nonce = format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    );
    let (tx, rx) = mpsc::channel();
    let server_pipe = pipe_name.clone();
    let server_nonce = nonce.clone();
    let server = std::thread::spawn(move || {
        let result = overlord_engine::ipc::serve(&server_pipe, &server_nonce, None, engine);
        let _ = tx.send(());
        result
    });

    let mut pipe = PipeHandle::connect(&pipe_name);

    match call(&mut pipe, &RpcRequest::Ping) {
        RpcResponse::Error(err) => assert_eq!(err.code, RpcErrorCode::Unauthorized),
        other => panic!("unauthenticated Ping returned {other:?}"),
    }
    match call(&mut pipe, &RpcRequest::GetSnapshot) {
        RpcResponse::Error(err) => assert_eq!(err.code, RpcErrorCode::Unauthorized),
        other => panic!("unauthenticated GetSnapshot returned {other:?}"),
    }

    let wrong_nonce = if nonce.starts_with('0') {
        format!("1{}", &nonce[1..])
    } else {
        format!("0{}", &nonce[1..])
    };
    match call(
        &mut pipe,
        &RpcRequest::Authenticate {
            session_nonce: wrong_nonce,
            client_version: "test".into(),
        },
    ) {
        RpcResponse::Error(err) => assert_eq!(err.code, RpcErrorCode::Unauthorized),
        other => panic!("wrong nonce returned {other:?}"),
    }

    match call(
        &mut pipe,
        &RpcRequest::Authenticate {
            session_nonce: nonce.clone(),
            client_version: "test".into(),
        },
    ) {
        RpcResponse::Authenticated => {}
        other => panic!("valid Authenticate returned {other:?}"),
    }

    match call(
        &mut pipe,
        &RpcRequest::Authenticate {
            session_nonce: nonce.clone(),
            client_version: "test".into(),
        },
    ) {
        RpcResponse::Error(err) => assert_eq!(err.code, RpcErrorCode::Unauthorized),
        other => panic!("duplicate Authenticate returned {other:?}"),
    }

    match call(&mut pipe, &RpcRequest::Ping) {
        RpcResponse::Pong => {}
        other => panic!("authenticated Ping returned {other:?}"),
    }

    let mut snapshot = match call(&mut pipe, &RpcRequest::GetSnapshot) {
        RpcResponse::Snapshot(snapshot) => snapshot,
        other => panic!("GetSnapshot returned {other:?}"),
    };
    let gpu_deadline = Instant::now() + Duration::from_secs(3);
    while !snapshot.gpu.available && Instant::now() < gpu_deadline {
        std::thread::sleep(Duration::from_millis(10));
        snapshot = match call(&mut pipe, &RpcRequest::GetSnapshot) {
            RpcResponse::Snapshot(snapshot) => snapshot,
            other => panic!("GetSnapshot returned {other:?}"),
        };
    }
    assert!(!snapshot.processes.is_empty(), "snapshot has no processes");
    assert!(!snapshot.sockets.is_empty(), "snapshot has no sockets");
    let self_pid = std::process::id();
    let self_process = snapshot
        .processes
        .iter()
        .find(|process| process.key.pid == self_pid)
        .expect("snapshot missing client process");
    assert!(
        matches!(
            self_process.protection,
            ProtectionStatus::Protected {
                reason: ProtectedReason::SelfProcess
            }
        ),
        "client PID not classified as SelfProcess: {:?}",
        self_process.protection
    );
    assert!(
        snapshot.gpu.available,
        "NVML GPU snapshot unavailable: {:?}",
        snapshot.gpu
    );
    assert!(
        snapshot
            .gpu
            .name
            .as_deref()
            .is_some_and(|name| name.to_uppercase().contains("4070")),
        "unexpected GPU: {:?}",
        snapshot.gpu
    );
    let tcp4 = snapshot
        .sockets
        .iter()
        .filter(|s| s.protocol == SocketProtocol::Tcp4)
        .count();
    let tcp6 = snapshot
        .sockets
        .iter()
        .filter(|s| s.protocol == SocketProtocol::Tcp6)
        .count();
    let udp4 = snapshot
        .sockets
        .iter()
        .filter(|s| s.protocol == SocketProtocol::Udp4)
        .count();
    let udp6 = snapshot
        .sockets
        .iter()
        .filter(|s| s.protocol == SocketProtocol::Udp6)
        .count();
    println!(
        "snapshot processes={} sockets={} (TCP4={tcp4} TCP6={tcp6} UDP4={udp4} UDP6={udp6}) gpu={:?} temp={:?} power_w={:?} clock_mhz={:?} vram={:?}/{:?} driver={:?}",
        snapshot.processes.len(),
        snapshot.sockets.len(),
        snapshot.gpu.name,
        snapshot.gpu.temperature_c,
        snapshot.gpu.power_watts,
        snapshot.gpu.graphics_clock_mhz,
        snapshot.gpu.memory_used_bytes,
        snapshot.gpu.memory_total_bytes,
        snapshot.gpu.driver_version,
    );
    assert!(tcp4 + tcp6 + udp4 + udp6 > 0);

    match call(&mut pipe, &RpcRequest::ListJournal { limit: 10 }) {
        RpcResponse::Journal(entries) => assert!(entries.is_empty()),
        other => panic!("ListJournal returned {other:?}"),
    }

    let child = ChildGuard::spawn_harmless();
    let child_pid = child.pid();
    let child_creation = process_creation_time(child_pid);
    let child_key = ProcessKey {
        pid: child_pid,
        creation_time_100ns: child_creation,
    };
    let applied = match call(
        &mut pipe,
        &RpcRequest::SetEcoQos {
            target: child_key,
            enabled: true,
        },
    ) {
        RpcResponse::EcoQosUpdated(entry) => entry,
        other => panic!("SetEcoQos returned {other:?}"),
    };
    assert_eq!(applied.status, JournalStatus::Applied);
    assert_eq!(
        actions::read_live_eco_qos(child_pid, child_creation).expect("read child live state"),
        EcoQosState::Eco
    );

    let report = match call(
        &mut pipe,
        &RpcRequest::Shutdown {
            revert_session_eco_qos: true,
        },
    ) {
        RpcResponse::Shutdown(report) => report,
        other => panic!("Shutdown returned {other:?}"),
    };
    assert!(report.clean, "shutdown report not clean: {report:?}");
    assert_eq!(report.engine_pid, std::process::id());
    assert_eq!(report.reverted_actions, 1);
    assert!(
        actions::read_live_eco_qos(child_pid, child_creation).expect("read child live state")
            == EcoQosState::Normal,
        "session EcoQoS was not reverted on shutdown"
    );

    drop(pipe);
    rx.recv_timeout(Duration::from_secs(2))
        .expect("named pipe server did not exit within 2 seconds");
    let join = server.join().expect("named pipe server thread panicked");
    assert!(join.is_ok(), "named pipe server returned {join:?}");
}

#[test]
fn profiles_snapshot_and_nvml_latency() {
    let db = TempDb::new();
    let open_started = Instant::now();
    let engine = Engine::open(db.path()).expect("open engine");
    let open_ms = open_started.elapsed().as_secs_f64() * 1000.0;

    let client_pid = Some(std::process::id());
    let first_started = Instant::now();
    let first = engine.snapshot(client_pid);
    let first_ms = first_started.elapsed().as_secs_f64() * 1000.0;
    assert!(!first.processes.is_empty());
    assert!(!first.sockets.is_empty());

    let gpu_wait_started = Instant::now();
    let mut warm_gpu = first.gpu.clone();
    while !warm_gpu.available && gpu_wait_started.elapsed() < Duration::from_secs(3) {
        std::thread::sleep(Duration::from_millis(5));
        warm_gpu = overlord_engine::collectors::gpu::snapshot();
    }
    let gpu_ready_ms = open_started.elapsed().as_secs_f64() * 1000.0;
    if warm_gpu.available {
        println!(
            "profile: gpu became available {:.2} ms after engine open: {:?}",
            gpu_ready_ms, warm_gpu.name
        );
    }

    let mut warm_snapshot_times = Vec::new();
    for _ in 0..5 {
        let started = Instant::now();
        let snapshot = std::hint::black_box(engine.snapshot(client_pid));
        assert!(!snapshot.processes.is_empty());
        warm_snapshot_times.push(started.elapsed().as_secs_f64() * 1000.0);
    }
    let warm_snapshot_avg =
        warm_snapshot_times.iter().sum::<f64>() / warm_snapshot_times.len() as f64;

    let mut warm_nvml_times = Vec::new();
    for _ in 0..5 {
        let started = Instant::now();
        let gpu = std::hint::black_box(overlord_engine::collectors::gpu::snapshot());
        let elapsed = started.elapsed().as_secs_f64() * 1000.0;
        assert!(gpu.available, "NVML should be warm before measuring");
        warm_nvml_times.push(elapsed);
    }
    let warm_nvml_avg = warm_nvml_times.iter().sum::<f64>() / warm_nvml_times.len() as f64;

    println!(
        "profile: engine open {:.2} ms, 1st snapshot {:.2} ms, warm snapshot avg {:.2} ms (ticks {:?}), warm NVML avg {:.2} ms (queries {:?})",
        open_ms, first_ms, warm_snapshot_avg, warm_snapshot_times, warm_nvml_avg, warm_nvml_times
    );
    engine.journal.checkpoint_and_close();
}
