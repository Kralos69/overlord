//! Host identification collected once per engine process.
//!
//! The result is cached in a `OnceLock`, so snapshots clone the already
//! detected values at zero per-tick probing cost.

use overlord_protocol::SystemInfo;
use std::sync::OnceLock;

static SYSTEM_INFO: OnceLock<SystemInfo> = OnceLock::new();

/// Return the cached host information, detecting it on first call.
pub fn info() -> &'static SystemInfo {
    SYSTEM_INFO.get_or_init(detect)
}

/// Detect the current host CPU, OS, build, and hostname.
pub fn detect() -> SystemInfo {
    let logical_cores = std::thread::available_parallelism()
        .map(|n| n.get() as u32)
        .unwrap_or(1);
    #[cfg(windows)]
    let (cpu_name, os_name, os_build, hostname) = detect_windows();
    #[cfg(not(windows))]
    let (cpu_name, os_name, os_build, hostname) = (
        "Unknown CPU".to_string(),
        "Unknown OS".to_string(),
        String::new(),
        std::env::var("HOSTNAME")
            .ok()
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| "Local PC".to_string()),
    );
    SystemInfo {
        cpu_name,
        logical_cores,
        os_name,
        os_build,
        hostname,
    }
}

#[cfg(windows)]
fn detect_windows() -> (String, String, String, String) {
    let cpu_name = read_registry_string(
        r"HARDWARE\DESCRIPTION\System\CentralProcessor\0",
        "ProcessorNameString",
    )
    .unwrap_or_else(|| "Unknown CPU".to_string());

    let version_key = r"SOFTWARE\Microsoft\Windows NT\CurrentVersion";
    let mut os_name = read_registry_string(version_key, "ProductName")
        .filter(|name| !name.trim().is_empty())
        .unwrap_or_else(|| "Windows".to_string());
    let os_build = read_registry_string(version_key, "CurrentBuildNumber")
        .or_else(|| read_registry_string(version_key, "CurrentBuild"))
        .filter(|build| !build.trim().is_empty())
        .unwrap_or_else(|| "Unknown".to_string());
    if let Ok(build) = os_build.trim().parse::<u32>() {
        if build >= 22000 && os_name.contains("Windows 10") {
            os_name = os_name.replacen("Windows 10", "Windows 11", 1);
        }
    }

    let hostname = detect_hostname();
    (
        cpu_name.trim().to_string(),
        os_name.trim().to_string(),
        os_build.trim().to_string(),
        hostname,
    )
}

#[cfg(windows)]
fn read_registry_string(subkey: &str, value_name: &str) -> Option<String> {
    use windows_sys::Win32::Foundation::ERROR_SUCCESS;
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_LOCAL_MACHINE, KEY_READ, REG_SZ,
        REG_VALUE_TYPE,
    };
    let subkey_wide: Vec<u16> = subkey.encode_utf16().chain([0]).collect();
    let value_wide: Vec<u16> = value_name.encode_utf16().chain([0]).collect();
    unsafe {
        let mut hkey: HKEY = std::ptr::null_mut();
        if RegOpenKeyExW(
            HKEY_LOCAL_MACHINE,
            subkey_wide.as_ptr(),
            0,
            KEY_READ,
            &mut hkey,
        ) != ERROR_SUCCESS
        {
            return None;
        }
        let mut value_type: REG_VALUE_TYPE = 0;
        let mut byte_len = 0u32;
        let status = RegQueryValueExW(
            hkey,
            value_wide.as_ptr(),
            std::ptr::null(),
            &mut value_type,
            std::ptr::null_mut(),
            &mut byte_len,
        );
        if status != ERROR_SUCCESS || value_type != REG_SZ || byte_len == 0 {
            RegCloseKey(hkey);
            return None;
        }
        let mut buf = vec![0u16; (byte_len as usize / 2) + 1];
        let mut copied = byte_len;
        let status = RegQueryValueExW(
            hkey,
            value_wide.as_ptr(),
            std::ptr::null(),
            &mut value_type,
            buf.as_mut_ptr() as *mut u8,
            &mut copied,
        );
        RegCloseKey(hkey);
        if status != ERROR_SUCCESS {
            return None;
        }
        let chars = ((copied as usize) / 2).min(buf.len());
        let slice = &buf[..chars];
        let end = slice
            .iter()
            .position(|&unit| unit == 0)
            .unwrap_or(slice.len());
        let text = String::from_utf16_lossy(&slice[..end]).trim().to_string();
        if text.is_empty() {
            None
        } else {
            Some(text)
        }
    }
}

#[cfg(windows)]
fn detect_hostname() -> String {
    use windows_sys::Win32::System::SystemInformation::{
        GetComputerNameExW, ComputerNameDnsHostname,
    };
    let mut buf = [0u16; 256];
    let mut size = buf.len() as u32;
    let ok = unsafe { GetComputerNameExW(ComputerNameDnsHostname, buf.as_mut_ptr(), &mut size) };
    if ok != 0 {
        let len = (size as usize).min(buf.len());
        let name = String::from_utf16_lossy(&buf[..len]).trim().to_string();
        if !name.is_empty() {
            return name;
        }
    }
    std::env::var("COMPUTERNAME")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "Local PC".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_cached_system_info() {
        let detected = detect();
        println!("detected SystemInfo: {detected:?}");
        assert!(!detected.cpu_name.is_empty());
        assert!(detected.logical_cores >= 1);
        assert!(!detected.os_name.is_empty());
        assert!(!detected.hostname.is_empty());
        #[cfg(windows)]
        {
            assert!(!detected.os_build.is_empty());
            assert!(detected.os_name.starts_with("Windows"));
        }
        let cached = info();
        assert_eq!(cached, &detected);
        assert!(std::ptr::eq(cached, info()));
    }
}
