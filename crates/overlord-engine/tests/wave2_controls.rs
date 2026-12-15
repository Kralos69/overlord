use overlord_engine::{actions, journal::ActionJournal, Engine};
use overlord_protocol::{
    ActionKind, EcoQosState, JournalStatus, ProcessKey, ProtectedReason, ProtectionStatus,
    RpcErrorCode, SafetyTier,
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
            "overlord-wave2-test-{}-{}.db",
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
fn process_is_active(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, STILL_ACTIVE};
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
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
fn offline_resolver_heuristics_and_live_cache_stats() {
    use overlord_engine::collectors::resolver;
    use overlord_protocol::{EndpointScope, ResolutionSource};

    let dns_count = resolver::refresh_dns_cache_now();
    let tailscale_count = resolver::refresh_tailscale_blocking();
    assert!(dns_count <= 512, "DNS cache cap exceeded: {dns_count}");

    let loopback = resolver::resolve("127.0.0.1");
    assert_eq!(loopback.scope, EndpointScope::Loopback);
    assert_eq!(loopback.provider_group, "Loopback");
    assert_eq!(loopback.source, ResolutionSource::Heuristic);

    let manual = resolver::resolve_ip_manual("127.0.0.1");
    assert_eq!(manual.ip, "127.0.0.1");
    println!("manual rDNS 127.0.0.1 -> {manual:?}");

    let db = TempDb::new();
    let engine = Engine::open(db.path()).expect("open engine");
    let snapshot = engine.snapshot(Some(std::process::id()));
    let mut resolved_total = 0usize;
    let (mut dns_cache, mut tailscale, mut heuristic, mut reverse_dns, mut none) =
        (0usize, 0usize, 0usize, 0usize, 0usize);
    for socket in &snapshot.sockets {
        if let Some(resolution) = &socket.remote_resolved {
            resolved_total += 1;
            match resolution.source {
                ResolutionSource::DnsCache => dns_cache += 1,
                ResolutionSource::Tailscale => tailscale += 1,
                ResolutionSource::Heuristic => heuristic += 1,
                ResolutionSource::ReverseDns => reverse_dns += 1,
                ResolutionSource::None => none += 1,
            }
        }
    }
    println!(
        "resolver live: local_dns_cache_entries={dns_count}, tailscale_entries={tailscale_count:?}, sockets_resolved={resolved_total} (dnsCache={dns_cache}, tailscale={tailscale}, heuristic={heuristic}, reverseDns={reverse_dns}, none={none})"
    );
    assert!(resolved_total > 0, "no remote sockets were resolved");
    engine.journal.checkpoint_and_close();
}

#[cfg(windows)]
#[test]
fn real_child_suspend_resume_rollback_and_protected_denial() {
    let db = TempDb::new();
    let journal = ActionJournal::open(db.path()).expect("open journal");
    let child = ChildGuard::spawn_harmless();
    let pid = child.pid();
    let creation = process_creation_time(pid);
    let key = ProcessKey {
        pid,
        creation_time_100ns: creation,
    };

    let system_key = ProcessKey {
        pid: 4,
        creation_time_100ns: 1,
    };
    let err = actions::suspend_process(
        &journal,
        system_key,
        "System".into(),
        true,
        ProtectionStatus::Protected {
            reason: ProtectedReason::SystemCritical,
        },
    )
    .expect_err("protected System must be denied suspend");
    assert_eq!(
        err.code,
        RpcErrorCode::ProtectedTargetDenied,
        "{}",
        err.message
    );

    let self_pid = std::process::id();
    let err = actions::suspend_process(
        &journal,
        ProcessKey {
            pid: self_pid,
            creation_time_100ns: 1,
        },
        "self.exe".into(),
        true,
        ProtectionStatus::Protected {
            reason: ProtectedReason::SelfProcess,
        },
    )
    .expect_err("protected self must be denied suspend");
    assert_eq!(
        err.code,
        RpcErrorCode::ProtectedTargetDenied,
        "{}",
        err.message
    );

    let err = actions::suspend_process(
        &journal,
        ProcessKey {
            pid,
            creation_time_100ns: 0,
        },
        "ping.exe".into(),
        true,
        ProtectionStatus::Standard,
    )
    .expect_err("zero creation time must be denied");
    assert_eq!(err.code, RpcErrorCode::IdentityMismatch, "{}", err.message);

    let err = actions::suspend_process(
        &journal,
        ProcessKey {
            pid,
            creation_time_100ns: creation.wrapping_add(1),
        },
        "ping.exe".into(),
        true,
        ProtectionStatus::Standard,
    )
    .expect_err("wrong creation time must be denied");
    assert_eq!(err.code, RpcErrorCode::IdentityMismatch, "{}", err.message);

    let suspended_entry = actions::suspend_process(
        &journal,
        key,
        "ping.exe".into(),
        true,
        ProtectionStatus::Standard,
    )
    .expect("suspend harmless child");
    assert_eq!(suspended_entry.status, JournalStatus::Applied);
    assert_eq!(suspended_entry.safety_tier, SafetyTier::Disruptive);
    assert!(matches!(
        suspended_entry.action,
        ActionKind::SuspendProcess {
            target,
            suspended: true,
            ..
        } if target == key
    ));
    assert!(actions::is_engine_suspended(&key));
    assert!(process_is_active(pid), "suspended child must still exist");
    let (processes, _, _, _, _) = overlord_engine::collectors::processes::snapshot(None);
    assert!(
        processes
            .iter()
            .find(|process| process.key == key)
            .is_some_and(|process| process.suspended),
        "snapshot did not reflect engine-suspended process"
    );

    let rolled_back =
        actions::rollback_action(&journal, &suspended_entry.id, false).expect("rollback suspend");
    assert_eq!(rolled_back.status, JournalStatus::RolledBack);
    assert!(!actions::is_engine_suspended(&key));
    let (processes, _, _, _, _) = overlord_engine::collectors::processes::snapshot(None);
    assert!(
        processes
            .iter()
            .find(|process| process.key == key)
            .is_some_and(|process| !process.suspended),
        "snapshot still reports process suspended after rollback"
    );

    let suspend_again = actions::suspend_process(
        &journal,
        key,
        "ping.exe".into(),
        true,
        ProtectionStatus::Standard,
    )
    .expect("suspend child again");
    assert_eq!(suspend_again.status, JournalStatus::Applied);
    let resume = actions::suspend_process(
        &journal,
        key,
        "ping.exe".into(),
        false,
        ProtectionStatus::Standard,
    )
    .expect("resume child");
    assert_eq!(resume.status, JournalStatus::Applied);
    assert!(!actions::is_engine_suspended(&key));

    // Rolling back the resume action must restore the prior suspended state.
    let resumed_rollback =
        actions::rollback_action(&journal, &resume.id, false).expect("rollback resume");
    assert_eq!(resumed_rollback.status, JournalStatus::RolledBack);
    assert!(actions::is_engine_suspended(&key));

    let suspended_rollback =
        actions::rollback_action(&journal, &suspend_again.id, false).expect("rollback suspend");
    assert_eq!(suspended_rollback.status, JournalStatus::RolledBack);
    assert!(!actions::is_engine_suspended(&key));

    assert!(process_is_active(pid));
    journal.checkpoint_and_close();
}

#[cfg(windows)]
#[test]
fn real_child_kill_tree_rollback_rejected_and_protected_denial() {
    let db = TempDb::new();
    let journal = ActionJournal::open(db.path()).expect("open journal");

    let system_key = ProcessKey {
        pid: 4,
        creation_time_100ns: 1,
    };
    let err = actions::kill_process(
        &journal,
        system_key,
        "System".into(),
        false,
        ProtectionStatus::Protected {
            reason: ProtectedReason::SystemCritical,
        },
        None,
    )
    .expect_err("protected System must be denied kill");
    assert_eq!(
        err.code,
        RpcErrorCode::ProtectedTargetDenied,
        "{}",
        err.message
    );

    let err = actions::kill_process(
        &journal,
        ProcessKey {
            pid: 4,
            creation_time_100ns: 0,
        },
        "System".into(),
        false,
        ProtectionStatus::Standard,
        None,
    )
    .expect_err("zero creation time must be denied kill");
    assert_eq!(err.code, RpcErrorCode::IdentityMismatch, "{}", err.message);

    let (processes_after_denial, _, _, _, _) =
        overlord_engine::collectors::processes::snapshot(None);
    assert!(
        processes_after_denial
            .iter()
            .any(|process| process.key.pid == 4),
        "System process must remain alive"
    );

    let cmd = Command::new("cmd.exe")
        .args(["/C", "ping", "-n", "60", "127.0.0.1"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("failed to spawn cmd tree");
    let cmd_pid = cmd.id();
    let mut cmd_guard = ChildGuard { child: Some(cmd) };

    // Find the ping.exe descendant of cmd.exe before killing the tree.
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut ping_pid = None;
    while Instant::now() < deadline {
        let (processes, _, _, _, _) = overlord_engine::collectors::processes::snapshot(None);
        let find_ancestor = |mut current: u32| {
            let mut hops = 0;
            while current != 0 && hops < 16 {
                if current == cmd_pid {
                    return true;
                }
                let Some(parent) = processes
                    .iter()
                    .find(|process| process.key.pid == current)
                    .map(|process| process.parent_pid)
                else {
                    return false;
                };
                current = parent;
                hops += 1;
            }
            false
        };
        ping_pid = processes
            .iter()
            .find(|process| {
                process.name.eq_ignore_ascii_case("ping.exe") && find_ancestor(process.key.pid)
            })
            .map(|process| process.key.pid);
        if ping_pid.is_some() {
            break;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    let ping_pid = ping_pid.expect("did not observe ping.exe child of cmd.exe");
    assert!(process_is_active(ping_pid));

    let cmd_creation = process_creation_time(cmd_pid);
    let cmd_key = ProcessKey {
        pid: cmd_pid,
        creation_time_100ns: cmd_creation,
    };
    let killed = actions::kill_process(
        &journal,
        cmd_key,
        "cmd.exe".into(),
        true,
        ProtectionStatus::Standard,
        None,
    )
    .expect("kill process tree");
    assert_eq!(killed.status, JournalStatus::Applied);
    assert_eq!(killed.safety_tier, SafetyTier::Disruptive);
    assert!(matches!(
        &killed.action,
        ActionKind::KillProcess {
            target,
            kill_tree: true,
            ..
        } if *target == cmd_key
    ));

    // Terminated process tree must actually be gone.
    let wait_deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < wait_deadline
        && (process_is_active(cmd_pid) || process_is_active(ping_pid))
    {
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(!process_is_active(cmd_pid), "cmd.exe still active after kill");
    assert!(
        !process_is_active(ping_pid),
        "ping.exe child still active after kill_tree"
    );
    if let Some(child) = cmd_guard.child.as_mut() {
        let _ = child.wait();
    }

    let irreversible = actions::rollback_action(&journal, &killed.id, false)
        .expect_err("kill must not be rollbackable");
    assert_eq!(irreversible.code, RpcErrorCode::InvalidRequest);
    assert!(
        irreversible
            .message
            .contains("terminated processes cannot be rolled back"),
        "unexpected message: {}",
        irreversible.message
    );
    let stored = journal
        .get(&killed.id)
        .expect("read journal")
        .expect("entry exists");
    assert_eq!(stored.status, JournalStatus::Applied);
    journal.checkpoint_and_close();
}

#[cfg(windows)]
#[test]
fn kill_tree_verifies_root_identity_before_touching_descendants() {
    let db = TempDb::new();
    let journal = ActionJournal::open(db.path()).expect("open journal");

    let cmd = Command::new("cmd.exe")
        .args(["/C", "ping", "-n", "60", "127.0.0.1"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("failed to spawn cmd tree");
    let cmd_pid = cmd.id();
    let mut cmd_guard = ChildGuard { child: Some(cmd) };

    let deadline = Instant::now() + Duration::from_secs(5);
    let mut ping_pid = None;
    while Instant::now() < deadline {
        let (processes, _, _, _, _) = overlord_engine::collectors::processes::snapshot(None);
        let find_ancestor = |mut current: u32| {
            let mut hops = 0;
            while current != 0 && hops < 16 {
                if current == cmd_pid {
                    return true;
                }
                let Some(parent) = processes
                    .iter()
                    .find(|process| process.key.pid == current)
                    .map(|process| process.parent_pid)
                else {
                    return false;
                };
                current = parent;
                hops += 1;
            }
            false
        };
        ping_pid = processes
            .iter()
            .find(|process| {
                process.name.eq_ignore_ascii_case("ping.exe") && find_ancestor(process.key.pid)
            })
            .map(|process| process.key.pid);
        if ping_pid.is_some() {
            break;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    let ping_pid = ping_pid.expect("did not observe ping.exe child of cmd.exe");

    let real_creation = process_creation_time(cmd_pid);
    let stale_root = ProcessKey {
        pid: cmd_pid,
        creation_time_100ns: real_creation.wrapping_add(1),
    };
    let err = actions::kill_process(
        &journal,
        stale_root,
        "cmd.exe".into(),
        true,
        ProtectionStatus::Standard,
        None,
    )
    .expect_err("stale root identity must abort the whole tree kill");
    assert_eq!(err.code, RpcErrorCode::IdentityMismatch, "{}", err.message);
    assert!(
        process_is_active(cmd_pid),
        "root must not be terminated on identity mismatch"
    );
    assert!(
        process_is_active(ping_pid),
        "descendant must not be terminated when root verification fails first"
    );

    let killed = actions::kill_process(
        &journal,
        ProcessKey {
            pid: cmd_pid,
            creation_time_100ns: real_creation,
        },
        "cmd.exe".into(),
        true,
        ProtectionStatus::Standard,
        None,
    )
    .expect("verified root should kill tree");
    assert_eq!(killed.status, JournalStatus::Applied);
    let wait_deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < wait_deadline
        && (process_is_active(cmd_pid) || process_is_active(ping_pid))
    {
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(!process_is_active(cmd_pid), "cmd.exe still active after kill");
    assert!(
        !process_is_active(ping_pid),
        "ping.exe child still active after kill_tree"
    );
    if let Some(child) = cmd_guard.child.as_mut() {
        let _ = child.wait();
    }
    journal.checkpoint_and_close();
}

#[cfg(windows)]
struct TempFileGuard {
    dir: PathBuf,
    path: PathBuf,
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

#[cfg(windows)]
#[test]
fn gaming_posture_skips_protected_and_reverts_cleanly() {
    let dir = std::env::temp_dir().join(format!(
        "overlord-posture-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    let exe = dir.join("vivaldi.exe");
    let system_root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
    let ping_source = Path::new(&system_root).join("System32").join("ping.exe");
    std::fs::copy(&ping_source, &exe).expect("copy ping.exe as allowlisted vivaldi.exe");
    let temp_guard = TempFileGuard {
        dir: dir.clone(),
        path: exe.clone(),
    };

    let spawn_vivaldi = || {
        Command::new(&exe)
            .args(["-n", "60", "127.0.0.1"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn harmless allowlisted child")
    };

    let child = ChildGuard {
        child: Some(spawn_vivaldi()),
    };
    let pid = child.pid();
    let creation = process_creation_time(pid);

    let db = TempDb::new();
    let mut engine = Engine::open(db.path()).expect("open engine");
    let client_pid = Some(std::process::id());

    let report = engine
        .set_gaming_posture(true, client_pid)
        .expect("enable gaming posture");
    assert!(report.active);
    assert!(
        report.skipped_protected_count > 0,
        "expected protected targets to be skipped"
    );
    assert_eq!(report.affected_count, report.journal_ids.len());
    assert!(
        report.affected_count >= 1,
        "expected at least the harmless allowlisted child to be throttled"
    );
    assert_eq!(
        actions::read_live_eco_qos(pid, creation).expect("read child eco"),
        EcoQosState::Eco
    );
    let snapshot = engine.snapshot(client_pid);
    assert!(snapshot.health.gaming_posture_active);
    assert_eq!(snapshot.health.gaming_posture_count, report.affected_count);
    let entries = engine.journal.list(100).expect("list journal");
    assert!(entries.iter().any(|entry| matches!(
        entry.action,
        ActionKind::GamingPosture {
            enabled: true,
            affected_count
        } if affected_count == report.affected_count
    )));
    println!(
        "posture enable: affected={} skippedProtected={} journalIds={:?}",
        report.affected_count, report.skipped_protected_count, report.journal_ids
    );

    let reverted = engine
        .set_gaming_posture(false, client_pid)
        .expect("revert gaming posture");
    assert!(!reverted.active);
    assert_eq!(reverted.affected_count, report.affected_count);
    assert_eq!(
        actions::read_live_eco_qos(pid, creation).expect("read child eco after revert"),
        EcoQosState::Normal
    );
    let snapshot = engine.snapshot(client_pid);
    assert!(!snapshot.health.gaming_posture_active);
    assert_eq!(snapshot.health.gaming_posture_count, 0);
    assert!(engine.gaming_posture_journal_ids.is_empty());
    let entries = engine.journal.list(100).expect("list journal");
    assert!(entries.iter().any(|entry| matches!(
        entry.action,
        ActionKind::GamingPosture {
            enabled: false,
            affected_count
        } if affected_count == reverted.affected_count
    )));
    println!(
        "posture revert: affected={} journalIds={:?}",
        reverted.affected_count, reverted.journal_ids
    );

    // Reverting must tolerate a background hog that exited while postured.
    let exited_child = ChildGuard {
        child: Some(spawn_vivaldi()),
    };
    let exited_pid = exited_child.pid();
    let exited_creation = process_creation_time(exited_pid);
    let exited_key = ProcessKey {
        pid: exited_pid,
        creation_time_100ns: exited_creation,
    };
    std::thread::sleep(Duration::from_millis(100));
    let report2 = engine
        .set_gaming_posture(true, client_pid)
        .expect("enable posture with second child");
    assert_eq!(
        actions::read_live_eco_qos(exited_pid, exited_creation).expect("read second child eco"),
        EcoQosState::Eco
    );
    assert!(report2.journal_ids.iter().any(|id| {
        engine.journal.get(id).ok().flatten().is_some_and(|entry| {
            matches!(
                entry.action,
                ActionKind::SetEcoQos { target, .. } if target == exited_key
            )
        })
    }));
    let mut exited_child = exited_child;
    exited_child
        .child
        .as_mut()
        .expect("child present")
        .kill()
        .expect("kill child externally");
    if let Some(child) = exited_child.child.as_mut() {
        let _ = child.wait();
    }
    drop(exited_child);

    let reverted2 = engine
        .set_gaming_posture(false, client_pid)
        .expect("revert posture tolerating exited process");
    assert!(!reverted2.active);
    assert!(
        reverted2.affected_count >= 1,
        "exited process should be tolerated during revert"
    );
    assert!(!engine.gaming_posture_active);
    engine.journal.checkpoint_and_close();
    drop(child);
    drop(temp_guard);
}
