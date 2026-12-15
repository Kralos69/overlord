use overlord_protocol::{
    ActionJournalEntry, ActionKind, EcoQosState, JournalStatus, PostureReport, ProcessKey,
    ProtectionStatus, RpcErrorCode,
};
use std::collections::HashSet;
use std::sync::{Mutex, OnceLock};

#[derive(Debug)]
pub struct ActionError {
    pub code: RpcErrorCode,
    pub message: String,
}

/// Case-insensitive allowlist of common non-protected background hogs that the
/// 1-click Gaming Posture may throttle with EcoQoS.
pub const GAMING_POSTURE_ALLOWLIST: &[&str] = &[
    "chrome.exe",
    "msedge.exe",
    "brave.exe",
    "firefox.exe",
    "opera.exe",
    "vivaldi.exe",
    "discord.exe",
    "spotify.exe",
    "onedrive.exe",
    "teams.exe",
    "ms-teams.exe",
    "slack.exe",
    "dropbox.exe",
    "steamwebhelper.exe",
    "epicwebhelper.exe",
    "googleupdate.exe",
    "microsoftedgeupdate.exe",
    "adobeipcbroker.exe",
    "ccxprocess.exe",
    "searchindexer.exe",
    "phoneexperiencehost.exe",
    "widgets.exe",
    "widgetservice.exe",
];

static ENGINE_SUSPENDED: OnceLock<Mutex<HashSet<ProcessKey>>> = OnceLock::new();

fn suspended_registry() -> &'static Mutex<HashSet<ProcessKey>> {
    ENGINE_SUSPENDED.get_or_init(|| Mutex::new(HashSet::new()))
}

pub fn is_engine_suspended(key: &ProcessKey) -> bool {
    suspended_registry()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .contains(key)
}

fn set_engine_suspended(key: ProcessKey, suspended: bool) {
    let mut guard = suspended_registry()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if suspended {
        guard.insert(key);
    } else {
        guard.remove(&key);
    }
}

/// Drop ENGINE_SUSPENDED entries whose process no longer exists so PID/creation
/// reuse can never inherit a stale suspended flag.
pub fn prune_engine_suspended(live: impl IntoIterator<Item = ProcessKey>) {
    let live: HashSet<ProcessKey> = live.into_iter().collect();
    let keys: Vec<ProcessKey> = suspended_registry()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .copied()
        .collect();
    let keep: HashSet<ProcessKey> = keys
        .into_iter()
        .filter(|key| live.contains(key) || process_key_alive(key))
        .collect();
    suspended_registry()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .retain(|key| keep.contains(key));
}

#[cfg(windows)]
fn process_key_alive(key: &ProcessKey) -> bool {
    use windows_sys::Win32::Foundation::STILL_ACTIVE;
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    let Ok(handle) = open_verified(
        key.pid,
        key.creation_time_100ns,
        PROCESS_QUERY_LIMITED_INFORMATION,
    ) else {
        return false;
    };
    let mut exit_code = 0u32;
    unsafe {
        GetExitCodeProcess(handle.raw(), &mut exit_code) != 0
            && exit_code == STILL_ACTIVE as u32
    }
}

#[cfg(not(windows))]
fn process_key_alive(_key: &ProcessKey) -> bool {
    false
}

/// Best-effort resume of every process this engine suspended. Called on clean
/// shutdown and client disconnect so no user application is left frozen.
pub fn resume_all_engine_suspended() -> usize {
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Threading::{
            PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SUSPEND_RESUME,
        };
        let keys: Vec<ProcessKey> = suspended_registry()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .copied()
            .collect();
        let mut resumed = 0usize;
        for key in keys {
            let Ok(handle) = open_verified(
                key.pid,
                key.creation_time_100ns,
                PROCESS_SUSPEND_RESUME | PROCESS_QUERY_LIMITED_INFORMATION,
            ) else {
                // Process already exited or identity changed: nothing to resume.
                set_engine_suspended(key, false);
                continue;
            };
            if nt_set_suspended(handle.raw(), false).is_ok() {
                set_engine_suspended(key, false);
                resumed += 1;
            }
        }
        resumed
    }
    #[cfg(not(windows))]
    {
        0
    }
}

#[cfg(windows)]
struct OwnedHandle(windows_sys::Win32::Foundation::HANDLE);

#[cfg(windows)]
impl OwnedHandle {
    fn new(handle: windows_sys::Win32::Foundation::HANDLE) -> Option<Self> {
        if handle.is_null() || handle == windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE {
            None
        } else {
            Some(Self(handle))
        }
    }

    fn raw(&self) -> windows_sys::Win32::Foundation::HANDLE {
        self.0
    }
}

#[cfg(windows)]
impl Drop for OwnedHandle {
    fn drop(&mut self) {
        if !self.0.is_null() && self.0 != windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE {
            unsafe {
                windows_sys::Win32::Foundation::CloseHandle(self.0);
            }
        }
    }
}

#[cfg(windows)]
pub fn set_eco_qos(
    journal: &crate::journal::ActionJournal,
    key: ProcessKey,
    name: String,
    enabled: bool,
    protection: overlord_protocol::ProtectionStatus,
) -> Result<ActionJournalEntry, ActionError> {
    use windows_sys::Win32::System::Threading::*;
    if matches!(
        protection,
        overlord_protocol::ProtectionStatus::Protected { .. }
    ) {
        return Err(err(
            RpcErrorCode::ProtectedTargetDenied,
            "protected target is observation-only",
        ));
    }
    if key.creation_time_100ns == 0 {
        return Err(err(
            RpcErrorCode::IdentityMismatch,
            "uncertain process identity",
        ));
    }
    let h = open_verified(
        key.pid,
        key.creation_time_100ns,
        PROCESS_SET_INFORMATION | PROCESS_QUERY_LIMITED_INFORMATION,
    )?;
    let prior = unsafe { read_eco(h.raw()) };
    let entry = journal
        .pending(key, name, enabled, prior)
        .map_err(|e| err(RpcErrorCode::Internal, &e.to_string()))?;
    let mut state = PROCESS_POWER_THROTTLING_STATE {
        Version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
        ControlMask: PROCESS_POWER_THROTTLING_EXECUTION_SPEED,
        StateMask: if enabled {
            PROCESS_POWER_THROTTLING_EXECUTION_SPEED
        } else {
            0
        },
    };
    let ok = unsafe {
        SetProcessInformation(
            h.raw(),
            ProcessPowerThrottling,
            &mut state as *mut _ as *const _,
            std::mem::size_of_val(&state) as u32,
        ) != 0
    };
    if ok {
        journal
            .update(entry, JournalStatus::Applied, None, None)
            .map_err(|e| err(RpcErrorCode::Internal, &e.to_string()))
    } else {
        journal
            .update(
                entry,
                JournalStatus::Failed,
                Some("SetProcessInformation failed".into()),
                None,
            )
            .map_err(|e| err(RpcErrorCode::Internal, &e.to_string()))
    }
}
#[cfg(not(windows))]
pub fn set_eco_qos(
    _: &crate::journal::ActionJournal,
    _: ProcessKey,
    _: String,
    _: bool,
    _: overlord_protocol::ProtectionStatus,
) -> Result<ActionJournalEntry, ActionError> {
    Err(err(RpcErrorCode::Internal, "Windows only"))
}

#[cfg(windows)]
fn open_verified(
    pid: u32,
    expected: u64,
    access: u32,
) -> Result<OwnedHandle, ActionError> {
    use windows_sys::Win32::System::Threading::*;
    unsafe {
        let Some(h) = OwnedHandle::new(OpenProcess(access, 0, pid)) else {
            return Err(err(RpcErrorCode::IdentityMismatch, "process unavailable"));
        };
        let (mut creation, mut exit, mut kernel, mut user) = (
            std::mem::zeroed(),
            std::mem::zeroed(),
            std::mem::zeroed(),
            std::mem::zeroed(),
        );
        let valid = GetProcessTimes(h.raw(), &mut creation, &mut exit, &mut kernel, &mut user)
            != 0
            && (((creation.dwHighDateTime as u64) << 32) | creation.dwLowDateTime as u64)
                == expected;
        if !valid {
            return Err(err(
                RpcErrorCode::IdentityMismatch,
                "PID creation time did not match",
            ));
        }
        Ok(h)
    }
}

#[cfg(windows)]
fn handle_creation_time(h: windows_sys::Win32::Foundation::HANDLE) -> u64 {
    use windows_sys::Win32::Foundation::FILETIME;
    use windows_sys::Win32::System::Threading::GetProcessTimes;
    unsafe {
        let (mut creation, mut exit, mut kernel, mut user) = (
            FILETIME::default(),
            FILETIME::default(),
            FILETIME::default(),
            FILETIME::default(),
        );
        if GetProcessTimes(h, &mut creation, &mut exit, &mut kernel, &mut user) == 0 {
            0
        } else {
            ((creation.dwHighDateTime as u64) << 32) | creation.dwLowDateTime as u64
        }
    }
}

#[cfg(windows)]
struct LiveMeta {
    name: String,
    system32: bool,
    ppl: bool,
}

#[cfg(windows)]
fn live_process_meta(
    handle: windows_sys::Win32::Foundation::HANDLE,
    fallback_name: &str,
) -> LiveMeta {
    use windows_sys::Win32::System::Threading::{
        GetProcessInformation, QueryFullProcessImageNameW, ProcessProtectionLevelInfo,
        PROTECTION_LEVEL_NONE,
    };
    let mut path = None;
    let mut buf = [0u16; 1024];
    let mut len = buf.len() as u32;
    if unsafe { QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut len) } != 0 {
        path = Some(String::from_utf16_lossy(&buf[..len as usize]));
    }
    let name = path
        .as_deref()
        .and_then(|full| full.rsplit(['\\', '/']).next())
        .filter(|part| !part.is_empty())
        .unwrap_or(fallback_name)
        .to_string();
    let system32 = path
        .as_deref()
        .is_some_and(crate::win::is_verified_system32_path);
    let mut protection_level: u32 = u32::MAX;
    let ppl = unsafe {
        GetProcessInformation(
            handle,
            ProcessProtectionLevelInfo,
            &mut protection_level as *mut _ as *mut _,
            std::mem::size_of_val(&protection_level) as u32,
        ) != 0
            && protection_level != PROTECTION_LEVEL_NONE
            && protection_level != u32::MAX
    };
    LiveMeta {
        name,
        system32,
        ppl,
    }
}

/// Re-classify a rollback target from the live process so a tampered
/// user-writable journal database can never mutate protected, engine, or
/// client processes.
#[cfg(windows)]
fn ensure_rollback_target_allowed(
    key: ProcessKey,
    handle: windows_sys::Win32::Foundation::HANDLE,
    client_pid: Option<u32>,
) -> Result<(), ActionError> {
    let meta = live_process_meta(handle, "process");
    let status = crate::identity::classify(
        key,
        &meta.name,
        std::process::id(),
        client_pid,
        meta.system32,
        meta.ppl,
        false,
    );
    if matches!(status, ProtectionStatus::Protected { .. }) {
        return Err(err(
            RpcErrorCode::ProtectedTargetDenied,
            "rollback target is protected and observation-only",
        ));
    }
    Ok(())
}

#[cfg(windows)]
fn nt_set_suspended(
    h: windows_sys::Win32::Foundation::HANDLE,
    suspend: bool,
) -> Result<(), String> {
    type NtProcessFn = unsafe extern "system" fn(windows_sys::Win32::Foundation::HANDLE) -> i32;
    let lib = unsafe { libloading::Library::new(crate::win::system32_dll("ntdll.dll")) }
        .map_err(|e| format!("failed to load System32\\ntdll.dll: {e}"))?;
    let name: &[u8] = if suspend {
        b"NtSuspendProcess\0"
    } else {
        b"NtResumeProcess\0"
    };
    let func: NtProcessFn = unsafe {
        *lib.get(name)
            .map_err(|e| format!("failed to locate Nt process API: {e}"))?
    };
    let status = unsafe { func(h) };
    if status >= 0 {
        Ok(())
    } else {
        Err(format!(
            "{} failed with NTSTATUS 0x{:08X}",
            if suspend {
                "NtSuspendProcess"
            } else {
                "NtResumeProcess"
            },
            status as u32
        ))
    }
}

#[cfg(windows)]
pub fn suspend_process(
    journal: &crate::journal::ActionJournal,
    key: ProcessKey,
    name: String,
    suspended: bool,
    protection: ProtectionStatus,
) -> Result<ActionJournalEntry, ActionError> {
    use windows_sys::Win32::System::Threading::{
        PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SUSPEND_RESUME,
    };
    if matches!(protection, ProtectionStatus::Protected { .. }) {
        return Err(err(
            RpcErrorCode::ProtectedTargetDenied,
            "protected target is observation-only",
        ));
    }
    if key.creation_time_100ns == 0 {
        return Err(err(
            RpcErrorCode::IdentityMismatch,
            "uncertain process identity",
        ));
    }
    let h = open_verified(
        key.pid,
        key.creation_time_100ns,
        PROCESS_SUSPEND_RESUME | PROCESS_QUERY_LIMITED_INFORMATION,
    )?;
    let entry = journal
        .pending_suspend(key, name, suspended)
        .map_err(|e| err(RpcErrorCode::Internal, &e.to_string()))?;
    let result = nt_set_suspended(h.raw(), suspended);
    match result {
        Ok(()) => {
            set_engine_suspended(key, suspended);
            journal
                .update(entry, JournalStatus::Applied, None, None)
                .map_err(|e| err(RpcErrorCode::Internal, &e.to_string()))
        }
        Err(message) => journal
            .update(entry, JournalStatus::Failed, Some(message), None)
            .map_err(|e| err(RpcErrorCode::Internal, &e.to_string())),
    }
}

#[cfg(not(windows))]
pub fn suspend_process(
    _: &crate::journal::ActionJournal,
    _: ProcessKey,
    _: String,
    _: bool,
    _: ProtectionStatus,
) -> Result<ActionJournalEntry, ActionError> {
    Err(err(RpcErrorCode::Internal, "Windows only"))
}

#[cfg(windows)]
struct HeldChild {
    handle: OwnedHandle,
    key: ProcessKey,
    name: String,
}

#[cfg(windows)]
fn enumerate_descendants(root_pid: u32) -> Vec<(u32, String)> {
    use std::collections::VecDeque;
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    struct Entry {
        pid: u32,
        parent_pid: u32,
        name: String,
    }
    let mut entries = Vec::new();
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap == INVALID_HANDLE_VALUE {
            return Vec::new();
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of_val(&entry) as u32;
        if Process32FirstW(snap, &mut entry) != 0 {
            loop {
                let end = entry
                    .szExeFile
                    .iter()
                    .position(|&c| c == 0)
                    .unwrap_or(entry.szExeFile.len());
                entries.push(Entry {
                    pid: entry.th32ProcessID,
                    parent_pid: entry.th32ParentProcessID,
                    name: String::from_utf16_lossy(&entry.szExeFile[..end]),
                });
                if Process32NextW(snap, &mut entry) == 0 {
                    break;
                }
            }
        }
        CloseHandle(snap);
    }
    let mut result = Vec::new();
    let mut seen: HashSet<u32> = HashSet::new();
    let mut queue = VecDeque::new();
    queue.push_back(root_pid);
    while let Some(parent) = queue.pop_front() {
        for child in &entries {
            if child.parent_pid == parent
                && child.pid != root_pid
                && child.pid != 0
                && child.pid != 4
                && seen.insert(child.pid)
            {
                queue.push_back(child.pid);
                result.push((child.pid, child.name.clone()));
            }
        }
    }
    result
}

#[cfg(windows)]
fn collect_child_handles(
    root_pid: u32,
    root_creation_time: u64,
    client_pid: Option<u32>,
) -> Vec<HeldChild> {
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE,
    };
    let engine_pid = std::process::id();
    let mut held = Vec::new();
    for (pid, name) in enumerate_descendants(root_pid) {
        // Never query or terminate the engine or its authenticated client.
        if pid == engine_pid || Some(pid) == client_pid {
            continue;
        }
        // Open query-only first so identity/protection is classified BEFORE
        // PROCESS_TERMINATE is ever requested.
        let query = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        let Some(query) = OwnedHandle::new(query) else {
            continue;
        };
        let creation = handle_creation_time(query.raw());
        if creation == 0 || creation < root_creation_time {
            // Stale PPID reuse: this process predates its supposed parent.
            continue;
        }
        let key = ProcessKey {
            pid,
            creation_time_100ns: creation,
        };
        let meta = live_process_meta(query.raw(), &name);
        let status = crate::identity::classify(
            key,
            &meta.name,
            engine_pid,
            client_pid,
            meta.system32,
            meta.ppl,
            false,
        );
        if matches!(status, ProtectionStatus::Protected { .. }) {
            // Strictly skip protected descendants without requesting write access.
            continue;
        }
        let terminate = unsafe {
            OpenProcess(
                PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION,
                0,
                pid,
            )
        };
        let Some(terminate) = OwnedHandle::new(terminate) else {
            continue;
        };
        if handle_creation_time(terminate.raw()) != creation {
            continue;
        }
        held.push(HeldChild {
            handle: terminate,
            key,
            name: meta.name,
        });
    }
    held
}

#[cfg(windows)]
pub fn kill_process(
    journal: &crate::journal::ActionJournal,
    key: ProcessKey,
    name: String,
    kill_tree: bool,
    protection: ProtectionStatus,
    client_pid: Option<u32>,
) -> Result<ActionJournalEntry, ActionError> {
    use windows_sys::Win32::System::Threading::{
        TerminateProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE,
    };
    if matches!(protection, ProtectionStatus::Protected { .. }) {
        return Err(err(
            RpcErrorCode::ProtectedTargetDenied,
            "protected target is observation-only",
        ));
    }
    if key.creation_time_100ns == 0 {
        return Err(err(
            RpcErrorCode::IdentityMismatch,
            "uncertain process identity",
        ));
    }

    // Open and verify the root handle FIRST, and hold it open across all
    // descendant discovery/termination so its PID cannot be recycled.
    let root = open_verified(
        key.pid,
        key.creation_time_100ns,
        PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION,
    )?;
    if handle_creation_time(root.raw()) != key.creation_time_100ns {
        return Err(err(
            RpcErrorCode::IdentityMismatch,
            "PID creation time did not match",
        ));
    }
    ensure_rollback_target_allowed(key, root.raw(), client_pid)?;

    let mut children = if kill_tree {
        collect_child_handles(key.pid, key.creation_time_100ns, client_pid)
    } else {
        Vec::new()
    };

    for child in children.drain(..) {
        if handle_creation_time(child.handle.raw()) != child.key.creation_time_100ns {
            continue;
        }
        let pending = match journal.pending_kill(child.key, child.name, false) {
            Ok(entry) => entry,
            Err(_) => continue,
        };
        let ok = unsafe { TerminateProcess(child.handle.raw(), 1) } != 0;
        let os_error = if ok {
            None
        } else {
            Some(std::io::Error::last_os_error())
        };
        if ok {
            set_engine_suspended(child.key, false);
            let _ = journal.update(pending, JournalStatus::Applied, None, None);
        } else {
            let _ = journal.update(
                pending,
                JournalStatus::Failed,
                Some(format!(
                    "TerminateProcess failed: {}",
                    os_error.map(|e| e.to_string()).unwrap_or_default()
                )),
                None,
            );
        }
    }

    let entry = journal
        .pending_kill(key, name, kill_tree)
        .map_err(|e| err(RpcErrorCode::Internal, &e.to_string()))?;
    let ok = unsafe { TerminateProcess(root.raw(), 1) } != 0;
    let os_error = if ok {
        None
    } else {
        Some(std::io::Error::last_os_error())
    };
    if ok {
        set_engine_suspended(key, false);
        journal
            .update(entry, JournalStatus::Applied, None, None)
            .map_err(|e| err(RpcErrorCode::Internal, &e.to_string()))
    } else {
        journal
            .update(
                entry,
                JournalStatus::Failed,
                Some(format!(
                    "TerminateProcess failed: {}",
                    os_error.map(|e| e.to_string()).unwrap_or_default()
                )),
                None,
            )
            .map_err(|e| err(RpcErrorCode::Internal, &e.to_string()))
    }
}

#[cfg(not(windows))]
pub fn kill_process(
    _: &crate::journal::ActionJournal,
    _: ProcessKey,
    _: String,
    _: bool,
    _: ProtectionStatus,
    _: Option<u32>,
) -> Result<ActionJournalEntry, ActionError> {
    Err(err(RpcErrorCode::Internal, "Windows only"))
}

#[cfg(windows)]
pub fn read_live_eco_qos(
    pid: u32,
    expected_creation_time: u64,
) -> Result<EcoQosState, ActionError> {
    use windows_sys::Win32::System::Threading::PROCESS_QUERY_LIMITED_INFORMATION;
    let h = open_verified(pid, expected_creation_time, PROCESS_QUERY_LIMITED_INFORMATION)?;
    let state = unsafe { read_eco(h.raw()) };
    if state == EcoQosState::Unknown {
        Err(err(
            RpcErrorCode::Internal,
            "GetProcessInformation failed",
        ))
    } else {
        Ok(state)
    }
}
#[cfg(not(windows))]
pub fn read_live_eco_qos(_: u32, _: u64) -> Result<EcoQosState, ActionError> {
    Err(err(RpcErrorCode::Internal, "Windows only"))
}

#[cfg(windows)]
pub fn rollback_eco_qos(
    journal: &crate::journal::ActionJournal,
    journal_id: &str,
    force_on_drift: bool,
) -> Result<ActionJournalEntry, ActionError> {
    rollback_eco_qos_with_client(journal, journal_id, force_on_drift, None)
}

#[cfg(windows)]
pub fn rollback_eco_qos_with_client(
    journal: &crate::journal::ActionJournal,
    journal_id: &str,
    force_on_drift: bool,
    client_pid: Option<u32>,
) -> Result<ActionJournalEntry, ActionError> {
    use overlord_protocol::ActionKind;
    use windows_sys::Win32::System::Threading::*;
    let entry = journal
        .get(journal_id)
        .map_err(|e| err(RpcErrorCode::Internal, &e.to_string()))?
        .ok_or_else(|| err(RpcErrorCode::NotFound, "journal entry not found"))?;
    if !matches!(
        entry.status,
        JournalStatus::Applied | JournalStatus::DriftDetected | JournalStatus::Failed
    ) {
        return Err(err(
            RpcErrorCode::InvalidRequest,
            "action cannot be rolled back in its current state",
        ));
    }
    let (key, enabled) = match &entry.action {
        ActionKind::SetEcoQos { target, enabled, .. } => (*target, *enabled),
        _ => {
            return Err(err(
                RpcErrorCode::InvalidRequest,
                "action type does not support EcoQoS rollback",
            ));
        }
    };
    let h = open_verified(
        key.pid,
        key.creation_time_100ns,
        PROCESS_SET_INFORMATION | PROCESS_QUERY_LIMITED_INFORMATION,
    )?;
    ensure_rollback_target_allowed(key, h.raw(), client_pid)?;
    let live = unsafe { read_eco(h.raw()) };
    let expected = if enabled {
        EcoQosState::Eco
    } else {
        EcoQosState::Normal
    };
    if live != expected && !force_on_drift {
        let note = format!("live EcoQoS state {live:?} differs from expected {expected:?}");
        journal
            .update(entry, JournalStatus::DriftDetected, None, Some(note.clone()))
            .map_err(|e| err(RpcErrorCode::Internal, &e.to_string()))?;
        return Err(err(RpcErrorCode::DriftDetected, &note));
    }
    let prior = match entry.prior_eco_qos.unwrap_or(EcoQosState::Unknown) {
        EcoQosState::Eco => true,
        _ => false,
    };
    // Durably record rollback intent before mutating OS state so a crash can
    // never leave the row ambiguously Applied.
    let pending = journal
        .update(
            entry,
            JournalStatus::Pending,
            None,
            Some("rollback in progress".into()),
        )
        .map_err(|e| err(RpcErrorCode::Internal, &e.to_string()))?;
    let mut state = PROCESS_POWER_THROTTLING_STATE {
        Version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
        ControlMask: PROCESS_POWER_THROTTLING_EXECUTION_SPEED,
        StateMask: if prior {
            PROCESS_POWER_THROTTLING_EXECUTION_SPEED
        } else {
            0
        },
    };
    let ok = unsafe {
        SetProcessInformation(
            h.raw(),
            ProcessPowerThrottling,
            &mut state as *mut _ as *const _,
            std::mem::size_of_val(&state) as u32,
        ) != 0
    };
    let os_error = if ok {
        None
    } else {
        Some(std::io::Error::last_os_error())
    };
    if let Some(os_error) = os_error {
        let message = format!("SetProcessInformation failed during rollback: {os_error}");
        journal
            .update(pending, JournalStatus::Failed, Some(message.clone()), None)
            .map_err(|e| err(RpcErrorCode::Internal, &e.to_string()))?;
        return Err(err(RpcErrorCode::Internal, &message));
    }
    journal
        .update(pending, JournalStatus::RolledBack, None, None)
        .map_err(|e| err(RpcErrorCode::Internal, &e.to_string()))
}
#[cfg(not(windows))]
pub fn rollback_eco_qos(
    _: &crate::journal::ActionJournal,
    _: &str,
    _: bool,
) -> Result<ActionJournalEntry, ActionError> {
    Err(err(RpcErrorCode::Internal, "Windows only"))
}
#[cfg(not(windows))]
pub fn rollback_eco_qos_with_client(
    _: &crate::journal::ActionJournal,
    _: &str,
    _: bool,
    _: Option<u32>,
) -> Result<ActionJournalEntry, ActionError> {
    Err(err(RpcErrorCode::Internal, "Windows only"))
}

#[cfg(windows)]
fn rollback_suspend(
    journal: &crate::journal::ActionJournal,
    entry: ActionJournalEntry,
    client_pid: Option<u32>,
) -> Result<ActionJournalEntry, ActionError> {
    use windows_sys::Win32::System::Threading::{
        PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SUSPEND_RESUME,
    };
    if !matches!(
        entry.status,
        JournalStatus::Applied | JournalStatus::DriftDetected | JournalStatus::Failed
    ) {
        return Err(err(
            RpcErrorCode::InvalidRequest,
            "action cannot be rolled back in its current state",
        ));
    }
    let (key, was_suspended) = match &entry.action {
        ActionKind::SuspendProcess {
            target, suspended, ..
        } => (*target, *suspended),
        _ => {
            return Err(err(
                RpcErrorCode::InvalidRequest,
                "action is not a suspend action",
            ));
        }
    };
    let h = open_verified(
        key.pid,
        key.creation_time_100ns,
        PROCESS_SUSPEND_RESUME | PROCESS_QUERY_LIMITED_INFORMATION,
    )?;
    ensure_rollback_target_allowed(key, h.raw(), client_pid)?;
    let pending = journal
        .update(
            entry,
            JournalStatus::Pending,
            None,
            Some("rollback in progress".into()),
        )
        .map_err(|e| err(RpcErrorCode::Internal, &e.to_string()))?;
    let target_suspended = !was_suspended;
    let result = nt_set_suspended(h.raw(), target_suspended);
    match result {
        Ok(()) => {
            set_engine_suspended(key, target_suspended);
            journal
                .update(pending, JournalStatus::RolledBack, None, None)
                .map_err(|e| err(RpcErrorCode::Internal, &e.to_string()))
        }
        Err(message) => {
            let _ = journal.update(
                pending,
                JournalStatus::Failed,
                Some(message.clone()),
                None,
            );
            Err(err(RpcErrorCode::Internal, &message))
        }
    }
}

#[cfg(windows)]
pub fn rollback_action(
    journal: &crate::journal::ActionJournal,
    journal_id: &str,
    force_on_drift: bool,
) -> Result<ActionJournalEntry, ActionError> {
    rollback_action_with_client(journal, journal_id, force_on_drift, None)
}

#[cfg(windows)]
pub fn rollback_action_with_client(
    journal: &crate::journal::ActionJournal,
    journal_id: &str,
    force_on_drift: bool,
    client_pid: Option<u32>,
) -> Result<ActionJournalEntry, ActionError> {
    let entry = journal
        .get(journal_id)
        .map_err(|e| err(RpcErrorCode::Internal, &e.to_string()))?
        .ok_or_else(|| err(RpcErrorCode::NotFound, "journal entry not found"))?;
    match &entry.action {
        ActionKind::KillProcess { .. } => Err(err(
            RpcErrorCode::InvalidRequest,
            "terminated processes cannot be rolled back",
        )),
        ActionKind::SuspendProcess { .. } => rollback_suspend(journal, entry, client_pid),
        ActionKind::SetEcoQos { .. } => {
            rollback_eco_qos_with_client(journal, journal_id, force_on_drift, client_pid)
        }
        ActionKind::GamingPosture { .. } => Err(err(
            RpcErrorCode::InvalidRequest,
            "gaming posture summary entries are not directly rollbackable",
        )),
    }
}

#[cfg(not(windows))]
pub fn rollback_action(
    _: &crate::journal::ActionJournal,
    _: &str,
    _: bool,
) -> Result<ActionJournalEntry, ActionError> {
    Err(err(RpcErrorCode::Internal, "Windows only"))
}
#[cfg(not(windows))]
pub fn rollback_action_with_client(
    _: &crate::journal::ActionJournal,
    _: &str,
    _: bool,
    _: Option<u32>,
) -> Result<ActionJournalEntry, ActionError> {
    Err(err(RpcErrorCode::Internal, "Windows only"))
}

/// 1-click Gaming Posture: move every eligible non-protected background hog
/// from the allowlist into EcoQoS and record journal ids for clean reversal.
pub fn apply_gaming_posture(
    engine: &mut crate::Engine,
    client_pid: Option<u32>,
) -> Result<PostureReport, ActionError> {
    let snapshot = engine.snapshot(client_pid);
    let mut skipped_protected_count = 0usize;
    let mut applied_ids = Vec::new();
    for process in &snapshot.processes {
        if matches!(process.protection, ProtectionStatus::Protected { .. }) {
            skipped_protected_count += 1;
            continue;
        }
        let lower = process.name.to_ascii_lowercase();
        if !GAMING_POSTURE_ALLOWLIST.contains(&lower.as_str()) {
            continue;
        }
        if process.eco_qos == EcoQosState::Eco {
            continue;
        }
        if process.key.creation_time_100ns == 0 {
            continue;
        }
        if let Ok(entry) = set_eco_qos(
            &engine.journal,
            process.key,
            process.name.clone(),
            true,
            process.protection.clone(),
        ) {
            if entry.status == JournalStatus::Applied {
                applied_ids.push(entry.id.clone());
                engine.gaming_posture_journal_ids.push(entry.id);
            }
        }
    }
    let affected_count = applied_ids.len();
    let summary = engine
        .journal
        .pending_gaming_posture(true, affected_count)
        .map_err(|e| err(RpcErrorCode::Internal, &e.to_string()))?;
    engine
        .journal
        .update(summary, JournalStatus::Applied, None, None)
        .map_err(|e| err(RpcErrorCode::Internal, &e.to_string()))?;
    engine.gaming_posture_active = true;
    engine.gaming_posture_count = affected_count;
    let message = format!(
        "Eco Sweep enabled: throttled {affected_count} background app(s) with EcoQoS; skipped {skipped_protected_count} protected target(s)."
    );
    Ok(PostureReport {
        active: true,
        affected_count,
        skipped_protected_count,
        journal_ids: applied_ids,
        message,
    })
}

/// Revert every recorded Gaming Posture entry, tolerating processes that have
/// already exited since the posture was applied.
pub fn revert_gaming_posture(
    engine: &mut crate::Engine,
) -> Result<PostureReport, ActionError> {
    revert_gaming_posture_with_client(engine, None)
}

pub fn revert_gaming_posture_with_client(
    engine: &mut crate::Engine,
    client_pid: Option<u32>,
) -> Result<PostureReport, ActionError> {
    let ids: Vec<String> = std::mem::take(&mut engine.gaming_posture_journal_ids);
    let mut reverted_ids = Vec::new();
    let mut remaining_ids = Vec::new();
    for id in ids {
        let entry = match engine.journal.get(&id) {
            Ok(Some(entry)) => entry,
            Ok(None) => continue,
            Err(_) => {
                remaining_ids.push(id);
                continue;
            }
        };
        if !matches!(
            entry.status,
            JournalStatus::Applied | JournalStatus::DriftDetected | JournalStatus::Failed
        ) {
            continue;
        }
        let mut outcome = rollback_eco_qos_with_client(&engine.journal, &id, false, client_pid);
        if let Err(e) = &outcome {
            if e.code == RpcErrorCode::DriftDetected {
                outcome = rollback_eco_qos_with_client(&engine.journal, &id, true, client_pid);
            }
        }
        match outcome {
            Ok(_) => reverted_ids.push(id),
            Err(e)
                if matches!(
                    e.code,
                    RpcErrorCode::IdentityMismatch | RpcErrorCode::NotFound
                ) =>
            {
                let _ = engine.journal.update(
                    entry.clone(),
                    JournalStatus::RolledBack,
                    Some(format!("process unavailable during posture revert: {}", e.message)),
                    Some("target exited before revert".into()),
                );
                reverted_ids.push(id);
            }
            Err(_) => remaining_ids.push(id),
        }
    }
    let failed_count = remaining_ids.len();
    let affected_count = reverted_ids.len();
    // Keep failed ids so the next revert attempt retries them.
    engine.gaming_posture_journal_ids = remaining_ids;
    let summary = engine
        .journal
        .pending_gaming_posture(false, affected_count)
        .map_err(|e| err(RpcErrorCode::Internal, &e.to_string()))?;
    engine
        .journal
        .update(summary, JournalStatus::Applied, None, None)
        .map_err(|e| err(RpcErrorCode::Internal, &e.to_string()))?;
    engine.gaming_posture_active = false;
    engine.gaming_posture_count = 0;
    let message = if failed_count == 0 {
        format!("Eco Sweep reverted: restored {affected_count} background app(s).")
    } else {
        format!(
            "Eco Sweep reverted: restored {affected_count} background app(s); {failed_count} failed and remain retryable."
        )
    };
    Ok(PostureReport {
        active: false,
        affected_count,
        skipped_protected_count: 0,
        journal_ids: reverted_ids,
        message,
    })
}

#[cfg(windows)]
unsafe fn read_eco(h: windows_sys::Win32::Foundation::HANDLE) -> EcoQosState {
    use windows_sys::Win32::System::Threading::*;
    let mut s = PROCESS_POWER_THROTTLING_STATE {
        Version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
        ControlMask: PROCESS_POWER_THROTTLING_EXECUTION_SPEED,
        StateMask: 0,
    };
    if unsafe {
        GetProcessInformation(
            h,
            ProcessPowerThrottling,
            &mut s as *mut _ as *mut _,
            std::mem::size_of_val(&s) as u32,
        )
    } == 0
    {
        EcoQosState::Unknown
    } else if s.StateMask & PROCESS_POWER_THROTTLING_EXECUTION_SPEED != 0 {
        EcoQosState::Eco
    } else {
        EcoQosState::Normal
    }
}
fn err(code: RpcErrorCode, message: &str) -> ActionError {
    ActionError {
        code,
        message: message.into(),
    }
}
