//! Windows system-path helpers shared by the engine.
//!
//! Every dynamic library load in the engine must resolve through the real
//! Windows system directory rather than a bare filename (which Windows would
//! search via PATH / current directory) or a hard-coded path.

use std::path::PathBuf;

/// Return the real Windows system directory (`%SystemRoot%\System32`) via
/// `GetSystemDirectoryW`, falling back to `%SystemRoot%\System32` or
/// `C:\Windows\System32` only if the API call fails.
pub fn system32_dir() -> PathBuf {
    use windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW;
    let mut buf = [0u16; 512];
    let len = unsafe { GetSystemDirectoryW(buf.as_mut_ptr(), buf.len() as u32) };
    if len > 0 && (len as usize) < buf.len() {
        return PathBuf::from(String::from_utf16_lossy(&buf[..len as usize]));
    }
    std::env::var_os("SystemRoot")
        .map(|root| PathBuf::from(root).join("System32"))
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows\System32"))
}

/// Resolve an absolute DLL path inside the real Windows system directory.
pub fn system32_dll(name: &str) -> PathBuf {
    system32_dir().join(name)
}

/// Return true only when `path` is located directly inside the verified
/// `GetSystemDirectoryW` directory. This deliberately avoids substring checks
/// such as `\\windows\\system32\\` which can be spoofed by arbitrary user
/// directories like `C:\Users\me\windows\system32\`.
pub fn is_verified_system32_path(path: &str) -> bool {
    let system_dir = system32_dir()
        .to_string_lossy()
        .replace('/', "\\")
        .to_ascii_lowercase();
    let prefix = format!("{}\\", system_dir.trim_end_matches('\\'));
    let candidate = path.replace('/', "\\").to_ascii_lowercase();
    candidate
        .strip_prefix(&prefix)
        .is_some_and(|leaf| !leaf.is_empty() && !leaf.contains('\\'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn system32_paths_resolve_absolutely_and_reject_spoofed_substrings() {
        let dll = system32_dll("ntdll.dll");
        assert!(dll.is_absolute(), "DLL path must be absolute: {}", dll.display());
        assert_eq!(
            dll.file_name().and_then(|n| n.to_str()),
            Some("ntdll.dll")
        );
        assert!(is_verified_system32_path(
            &system32_dll("svchost.exe").to_string_lossy()
        ));
        assert!(!is_verified_system32_path(
            r"C:\Users\attacker\windows\system32\svchost.exe"
        ));
        assert!(!is_verified_system32_path(
            r"C:\Windows\System32\nested\svchost.exe"
        ));
    }
}
