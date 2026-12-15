use overlord_protocol::{EcoQosState, ProcessKey, ProcessSnapshot, ProtectionStatus};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

#[derive(Default)]
struct CpuTracker {
    system: Option<(u64, u64, u64)>, // idle, kernel, user
    processes: HashMap<ProcessKey, u64>, // kernel + user time in 100ns units
}
static CPU_TRACKER: OnceLock<Mutex<CpuTracker>> = OnceLock::new();

#[cfg(windows)]
#[derive(Clone)]
struct CachedProcMeta {
    exe_path: Option<String>,
    is_elevated: Option<bool>,
    is_ppl: bool,
}

#[cfg(windows)]
static PROC_CACHE: OnceLock<Mutex<HashMap<ProcessKey, CachedProcMeta>>> = OnceLock::new();
#[cfg(windows)]
const MAX_CACHED_PROCESSES: usize = 4096;

pub fn snapshot(client_pid: Option<u32>) -> (Vec<ProcessSnapshot>, f32, u64, u64, usize) {
    #[cfg(windows)]
    {
        return windows_snapshot(client_pid);
    }
    #[allow(unreachable_code)]
    {
        let _ = client_pid;
        (Vec::new(), 0.0, 0, 0, 0)
    }
}

#[cfg(windows)]
fn preopen_image_path(pid: u32) -> Option<String> {
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Module32FirstW, MODULEENTRY32W, TH32CS_SNAPMODULE,
        TH32CS_SNAPMODULE32,
    };
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPMODULE | TH32CS_SNAPMODULE32, pid);
        if snap == INVALID_HANDLE_VALUE {
            return None;
        }
        let mut entry: MODULEENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of_val(&entry) as u32;
        let ok = Module32FirstW(snap, &mut entry) != 0;
        CloseHandle(snap);
        if !ok {
            return None;
        }
        let end = entry
            .szExePath
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(entry.szExePath.len());
        if end == 0 {
            None
        } else {
            Some(String::from_utf16_lossy(&entry.szExePath[..end]))
        }
    }
}

#[cfg(windows)]
fn windows_snapshot(client_pid: Option<u32>) -> (Vec<ProcessSnapshot>, f32, u64, u64, usize) {
    use windows_sys::Win32::{
        Foundation::*,
        Security::*,
        System::{
            Diagnostics::ToolHelp::*, ProcessStatus::*, SystemInformation::*, Threading::*,
        },
    };

    // Names that belong to protected/PPL or OS-critical processes are skipped
    // before any OpenProcess call so we never probe protected targets.
    const PREOPEN_PROTECTED: &[&str] = &[
        "system",
        "registry",
        "smss.exe",
        "csrss.exe",
        "wininit.exe",
        "services.exe",
        "lsass.exe",
        "winlogon.exe",
        "fontdrvhost.exe",
        "dwm.exe",
        "msmpeng.exe",
        "nissrv.exe",
        "securityhealthservice.exe",
        "vgc.exe",
        "vgtray.exe",
        "vgk",
        "easyanticheat.exe",
        "easyanticheat_eos.exe",
        "beservice.exe",
        "bedaisy.exe",
        "bedaisy.sys",
        "faceitservice.exe",
        "faceitclient.exe",
        "eaanticheat.gameservice.exe",
        "eaanticheat.gameservicelauncher.exe",
        "mhyprot",
        "xhunter",
        "ricochet",
        "gameguard",
        "gamemon",
        "nprotect",
        "wellbia",
        "sguard64.exe",
        "sguardsvc64.exe",
        "ace-guard",
        "pnkbstra.exe",
        "pnkbstrb.exe",
        "valorant-win64-shipping.exe",
        "riotclientservices.exe",
        "mhyprot2.sys",
    ];

    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap == INVALID_HANDLE_VALUE {
            return (Vec::new(), 0.0, 0, 0, 0);
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of_val(&entry) as u32;
        let engine = std::process::id();
        let mut list = Vec::new();
        let mut cpu_times: HashMap<ProcessKey, u64> = HashMap::new();
        let mut protected = 0usize;
        let mut idle = FILETIME::default();
        let mut kernel = FILETIME::default();
        let mut user = FILETIME::default();
        let have_system = GetSystemTimes(&mut idle, &mut kernel, &mut user) != 0;
        let to_u64 = |t: FILETIME| ((t.dwHighDateTime as u64) << 32) | t.dwLowDateTime as u64;
        let sys_now = (to_u64(idle), to_u64(kernel), to_u64(user));
        // Reuse one path buffer for the whole snapshot instead of allocating a
        // 64 KB `Vec<u16>` for every process on every tick.
        let mut path_buf = [0u16; 1024];
        let cache_mutex = PROC_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
        let mut cache = cache_mutex.lock().unwrap_or_else(|e| e.into_inner());
        let mut next_cache: HashMap<ProcessKey, CachedProcMeta> =
            HashMap::with_capacity(cache.len().max(64));
        if Process32FirstW(snap, &mut entry) != 0 {
            loop {
                let pid = entry.th32ProcessID;
                let name = String::from_utf16_lossy(
                    &entry.szExeFile[..entry
                        .szExeFile
                        .iter()
                        .position(|c| *c == 0)
                        .unwrap_or(entry.szExeFile.len())],
                );
                let lower = name.to_ascii_lowercase();
                // `svchost.exe` is only OS-critical when it runs from the real
                // System32 directory. Verify that without opening the process
                // handle, and conservatively skip it if the path cannot be read.
                let mut preopen_system32 = false;
                let mut skip_svchost = false;
                if lower == "svchost.exe" {
                    match preopen_image_path(pid) {
                        Some(path) if crate::win::is_verified_system32_path(&path) => {
                            preopen_system32 = true;
                            skip_svchost = true;
                        }
                        Some(_) => {}
                        None => {
                            preopen_system32 = true;
                            skip_svchost = true;
                        }
                    }
                }
                let no_open = pid == 0
                    || pid == 4
                    || PREOPEN_PROTECTED.contains(&lower.as_str())
                    || crate::identity::is_anti_cheat(&lower)
                    || skip_svchost;
                let mut creation = 0u64;
                let mut path: Option<String> = None;
                let mut memory = 0u64;
                let mut elevated: Option<bool> = None;
                let mut eco = EcoQosState::Unknown;
                let mut is_ppl = false;
                let mut cpu_time = 0u64;
                if !no_open {
                    let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
                    if !h.is_null() {
                        let (mut created, mut exited, mut k, mut u) = (
                            FILETIME::default(),
                            FILETIME::default(),
                            FILETIME::default(),
                            FILETIME::default(),
                        );
                        if GetProcessTimes(h, &mut created, &mut exited, &mut k, &mut u) != 0 {
                            creation = to_u64(created);
                            cpu_time = to_u64(k).saturating_add(to_u64(u));
                        }
                        let mut pm: PROCESS_MEMORY_COUNTERS = std::mem::zeroed();
                        pm.cb = std::mem::size_of_val(&pm) as u32;
                        if GetProcessMemoryInfo(h, &mut pm, pm.cb) != 0 {
                            memory = pm.WorkingSetSize as u64;
                        }
                        let key = ProcessKey {
                            pid,
                            creation_time_100ns: creation,
                        };
                        let mut meta: Option<CachedProcMeta> = if creation != 0 {
                            let cached = cache.get(&key).cloned();
                            if let Some(cached) = &cached {
                                if next_cache.len() < MAX_CACHED_PROCESSES {
                                    next_cache.insert(key, cached.clone());
                                }
                            }
                            cached
                        } else {
                            None
                        };
                        if meta.is_none() {
                            let mut queried = CachedProcMeta {
                                exe_path: None,
                                is_elevated: None,
                                is_ppl: false,
                            };
                            let mut len = path_buf.len() as u32;
                            if QueryFullProcessImageNameW(
                                h,
                                0,
                                path_buf.as_mut_ptr(),
                                &mut len,
                            ) != 0
                            {
                                queried.exe_path =
                                    Some(String::from_utf16_lossy(&path_buf[..len as usize]));
                            }
                            let mut token = std::ptr::null_mut();
                            if OpenProcessToken(h, TOKEN_QUERY, &mut token) != 0 {
                                let mut e = 0u32;
                                let mut n = 0u32;
                                if GetTokenInformation(
                                    token,
                                    TokenElevation,
                                    &mut e as *mut _ as *mut _,
                                    4,
                                    &mut n,
                                ) != 0
                                {
                                    queried.is_elevated = Some(e != 0);
                                }
                                CloseHandle(token);
                            }
                            let mut protection: u32 = u32::MAX;
                            if GetProcessInformation(
                                h,
                                ProcessProtectionLevelInfo,
                                &mut protection as *mut _ as *mut _,
                                std::mem::size_of_val(&protection) as u32,
                            ) != 0
                            {
                                queried.is_ppl =
                                    protection != PROTECTION_LEVEL_NONE && protection != u32::MAX;
                            }
                            if creation != 0 && next_cache.len() < MAX_CACHED_PROCESSES {
                                next_cache.insert(key, queried.clone());
                            }
                            meta = Some(queried);
                        }
                        if let Some(meta) = meta {
                            path = meta.exe_path;
                            elevated = meta.is_elevated;
                            is_ppl = meta.is_ppl;
                        }
                        let mut ps: PROCESS_POWER_THROTTLING_STATE = std::mem::zeroed();
                        ps.Version = PROCESS_POWER_THROTTLING_CURRENT_VERSION;
                        ps.ControlMask = PROCESS_POWER_THROTTLING_EXECUTION_SPEED;
                        if GetProcessInformation(
                            h,
                            ProcessPowerThrottling,
                            &mut ps as *mut _ as *mut _,
                            std::mem::size_of_val(&ps) as u32,
                        ) != 0
                        {
                            eco = if ps.StateMask & PROCESS_POWER_THROTTLING_EXECUTION_SPEED != 0 {
                                EcoQosState::Eco
                            } else {
                                EcoQosState::Normal
                            };
                        }
                        CloseHandle(h);
                    }
                }
                let key = ProcessKey {
                    pid,
                    creation_time_100ns: creation,
                };
                if creation != 0 {
                    cpu_times.insert(key, cpu_time);
                }
                let system32 = path.as_ref().map_or(preopen_system32, |p| {
                    crate::win::is_verified_system32_path(p)
                });
                let status =
                    crate::identity::classify(key, &name, engine, client_pid, system32, is_ppl, creation == 0);
                if matches!(status, ProtectionStatus::Protected { .. }) {
                    protected += 1;
                }
                list.push(ProcessSnapshot {
                    key,
                    parent_pid: entry.th32ParentProcessID,
                    name,
                    exe_path: path,
                    cpu_percent: 0.0,
                    memory_bytes: memory,
                    thread_count: entry.cntThreads,
                    protection: status,
                    eco_qos: eco,
                    is_elevated: elevated,
                    suspended: crate::actions::is_engine_suspended(&key),
                });
                if Process32NextW(snap, &mut entry) == 0 {
                    break;
                }
            }
        }
        // Keep only metadata for currently live ProcessKeys.
        *cache = next_cache;
        drop(cache);
        CloseHandle(snap);
        // Drop stale ENGINE_SUSPENDED entries for processes that exited.
        crate::actions::prune_engine_suspended(list.iter().map(|process| process.key));

        let total_cpu = if have_system {
            let mut tracker = CPU_TRACKER
                .get_or_init(|| Mutex::new(CpuTracker::default()))
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let prev = tracker.system;
            tracker.system = Some(sys_now);
            let total_delta = prev
                .map(|p| {
                    sys_now
                        .1
                        .saturating_sub(p.1)
                        .saturating_add(sys_now.2.saturating_sub(p.2))
                })
                .unwrap_or(0);
            let idle_delta = prev.map(|p| sys_now.0.saturating_sub(p.0)).unwrap_or(0);
            for p in &mut list {
                let now = cpu_times.get(&p.key).copied().unwrap_or(0);
                let delta = tracker
                    .processes
                    .get(&p.key)
                    .map(|old| now.saturating_sub(*old))
                    .unwrap_or(0);
                p.cpu_percent = if total_delta == 0 {
                    0.0
                } else {
                    (delta as f64 * 100.0 / total_delta as f64).clamp(0.0, 100.0) as f32
                };
            }
            tracker.processes = cpu_times;
            if total_delta == 0 {
                0.0
            } else {
                ((total_delta.saturating_sub(idle_delta)) as f64 * 100.0 / total_delta as f64)
                    .clamp(0.0, 100.0) as f32
            }
        } else {
            0.0
        };

        let mut ms: MEMORYSTATUSEX = std::mem::zeroed();
        ms.dwLength = std::mem::size_of_val(&ms) as u32;
        let _ = GlobalMemoryStatusEx(&mut ms);
        (
            list,
            total_cpu,
            ms.ullTotalPhys.saturating_sub(ms.ullAvailPhys),
            ms.ullTotalPhys,
            protected,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collects_live_processes_and_classifies_protected_targets() {
        let _ = snapshot(None);
        let spin = std::thread::spawn(|| {
            let started = std::time::Instant::now();
            let mut value = 0u64;
            while started.elapsed() < std::time::Duration::from_millis(160) {
                value = value.wrapping_add(1);
                std::hint::black_box(value);
            }
        });
        std::thread::sleep(std::time::Duration::from_millis(120));
        let (items, cpu, _, _, protected) = snapshot(None);
        spin.join().unwrap();
        assert!(!items.is_empty(), "no live processes collected");
        assert!(
            items.iter().any(|p| p.memory_bytes > 0),
            "no process has non-zero working set"
        );
        #[cfg(windows)]
        {
            let self_pid = std::process::id();
            for pid in [4, self_pid] {
                let p = items
                    .iter()
                    .find(|p| p.key.pid == pid)
                    .expect("required process missing");
                assert!(matches!(p.protection, ProtectionStatus::Protected { .. }));
            }
            let self_process = items
                .iter()
                .find(|p| p.key.pid == self_pid)
                .expect("self process missing");
            assert!(
                self_process.cpu_percent > 0.0,
                "self CPU delta was not measured: {}",
                self_process.cpu_percent
            );
        }
        println!(
            "process count: {}, protected count: {}, total CPU: {:.2}%",
            items.len(),
            protected,
            cpu
        );
    }
}
