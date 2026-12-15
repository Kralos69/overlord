pub mod processes;
pub mod network;
pub mod resolver;
pub mod system;
#[allow(dead_code)]
pub mod gpu;

use overlord_protocol::{EngineHealth, PolicyOwner, TelemetrySnapshot};
pub fn collect(uptime_ms:u64, client_pid:Option<u32>)->TelemetrySnapshot {
    let (processes, total_cpu, used, total, protected)=processes::snapshot(client_pid);
    let sockets=network::snapshot(&processes);
    TelemetrySnapshot { captured_at_ms:now(), health:EngineHealth{engine_pid:std::process::id(),elevated:is_elevated(),uptime_ms,etw_dropped_events:0,policy_owner:policy_owner(),protected_target_count:protected,active_handles_held:0,zero_driver_mode:true,gaming_posture_active:false,gaming_posture_count:0},cpu_total_percent:total_cpu,memory_used_bytes:used,memory_total_bytes:total,processes,sockets,gpu:gpu::snapshot(),system:system::info().clone() }
}
fn now()->u64 {std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() as u64}
#[cfg(windows)] fn is_elevated()->bool { use windows_sys::Win32::Security::*; use windows_sys::Win32::System::Threading::*; unsafe { let mut token=std::ptr::null_mut(); if OpenProcessToken(GetCurrentProcess(),TOKEN_QUERY,&mut token)==0{return false} let mut elevated=0u32;let mut len=0;let ok=GetTokenInformation(token,TokenElevation,&mut elevated as *mut _ as *mut _,4,&mut len)!=0;windows_sys::Win32::Foundation::CloseHandle(token);ok&&elevated!=0 } }
#[cfg(not(windows))] fn is_elevated()->bool{false}
#[cfg(windows)] fn policy_owner()->PolicyOwner { // read-only SCM probe; absence means native WFP.
    use std::sync::{Mutex, OnceLock};
    use std::time::{Duration, Instant};
    use windows_sys::Win32::System::Services::*;
    const TTL: Duration = Duration::from_secs(5);
    static CACHE: OnceLock<Mutex<Option<(Instant, PolicyOwner)>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(None));
    let mut guard = cache.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((checked_at, owner)) = *guard {
        if checked_at.elapsed() < TTL {
            return owner;
        }
    }
    let owner = unsafe {
        let scm=OpenSCManagerW(std::ptr::null(),std::ptr::null(),SC_MANAGER_CONNECT);
        if scm.is_null() {
            PolicyOwner::WindowsWfp
        } else {
            let mut name:Vec<u16>="PortmasterCore".encode_utf16().chain([0]).collect();
            let svc=OpenServiceW(scm,name.as_mut_ptr(),SERVICE_QUERY_STATUS);
            let mut s=std::mem::zeroed();
            let running=!svc.is_null()&&QueryServiceStatus(svc,&mut s)!=0&&s.dwCurrentState==SERVICE_RUNNING;
            if !svc.is_null(){CloseServiceHandle(svc);}
            CloseServiceHandle(scm);
            if running{PolicyOwner::Portmaster}else{PolicyOwner::WindowsWfp}
        }
    };
    *guard = Some((Instant::now(), owner));
    owner
}
#[cfg(not(windows))] fn policy_owner()->PolicyOwner{PolicyOwner::WindowsWfp}
