//! 100% offline endpoint resolver.
//!
//! Snapshot resolution flows strictly through local OS structures and static
//! tables: the Windows local DNS cache (`DnsQuery_W` with
//! `DNS_QUERY_NO_WIRE_QUERY`), a background-refreshed Tailscale peer table, and
//! built-in hostname suffix / CIDR heuristics. No packet is ever sent while
//! collecting a telemetry snapshot. Reverse DNS is only ever invoked through
//! `resolve_ip_manual`, which is called on demand from the `ResolveIp` RPC.

use overlord_protocol::{EndpointResolution, EndpointScope, ResolutionSource};
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

const DNS_CACHE_TTL: Duration = Duration::from_secs(5);
const TAILSCALE_TTL: Duration = Duration::from_secs(15);
const TAILSCALE_MISSING_TTL: Duration = Duration::from_secs(300);
const MAX_DNS_CACHE_ENTRIES: usize = 512;
const MAX_REVERSE_CACHE_ENTRIES: usize = 1024;

#[derive(Default)]
struct ResolverState {
    dns: HashMap<IpAddr, String>,
    dns_refreshed_at: Option<Instant>,
    tailscale: HashMap<IpAddr, String>,
    tailscale_refreshed_at: Option<Instant>,
    tailscale_refreshing: bool,
    tailscale_missing: bool,
    reverse: HashMap<String, EndpointResolution>,
}

fn state() -> &'static Mutex<ResolverState> {
    static STATE: OnceLock<Mutex<ResolverState>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(ResolverState::default()))
}

fn lock_state() -> std::sync::MutexGuard<'static, ResolverState> {
    state().lock().unwrap_or_else(|e| e.into_inner())
}

/// Statistics about the offline resolver caches (used by diagnostics/tests).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ResolverStats {
    pub dns_cache_entries: usize,
    pub tailscale_entries: usize,
    pub reverse_dns_entries: usize,
}

pub fn stats() -> ResolverStats {
    let guard = lock_state();
    ResolverStats {
        dns_cache_entries: guard.dns.len(),
        tailscale_entries: guard.tailscale.len(),
        reverse_dns_entries: guard.reverse.len(),
    }
}

/// Kick off the lazy background collection paths without blocking snapshots.
pub fn start_background_refresh() {
    ensure_dns_cache();
    spawn_tailscale_refresh_if_needed();
}

fn dns_is_stale(state: &ResolverState) -> bool {
    state
        .dns_refreshed_at
        .is_none_or(|at| at.elapsed() >= DNS_CACHE_TTL)
}

fn tailscale_is_stale(state: &ResolverState) -> bool {
    let ttl = if state.tailscale_missing {
        TAILSCALE_MISSING_TTL
    } else {
        TAILSCALE_TTL
    };
    state
        .tailscale_refreshed_at
        .is_none_or(|at| at.elapsed() >= ttl)
}

fn ensure_dns_cache() {
    {
        let guard = lock_state();
        if !dns_is_stale(&guard) {
            return;
        }
    }
    let fresh = read_local_dns_cache();
    let mut guard = lock_state();
    if dns_is_stale(&guard) {
        guard.dns = fresh;
        guard.dns_refreshed_at = Some(Instant::now());
    }
}

fn spawn_tailscale_refresh_if_needed() {
    let spawn = {
        let mut guard = lock_state();
        if tailscale_is_stale(&guard) && !guard.tailscale_refreshing {
            guard.tailscale_refreshing = true;
            true
        } else {
            false
        }
    };
    if spawn {
        std::thread::spawn(|| {
            let outcome = run_tailscale_status();
            let mut guard = lock_state();
            guard.tailscale_missing = outcome.missing;
            match outcome.entries {
                Some(map) => guard.tailscale = map,
                None => guard.tailscale.clear(),
            }
            guard.tailscale_refreshed_at = Some(Instant::now());
            guard.tailscale_refreshing = false;
        });
    }
}

/// Force a synchronous local DNS cache refresh; returns the number of
/// IP -> hostname entries loaded (capped at `MAX_DNS_CACHE_ENTRIES`).
pub fn refresh_dns_cache_now() -> usize {
    let fresh = read_local_dns_cache();
    let mut guard = lock_state();
    guard.dns = fresh;
    guard.dns_refreshed_at = Some(Instant::now());
    guard.dns.len()
}

/// Force a synchronous Tailscale table refresh. Returns `None` when the
/// Tailscale CLI is not installed or did not return parseable JSON.
pub fn refresh_tailscale_blocking() -> Option<usize> {
    let outcome = run_tailscale_status();
    let mut guard = lock_state();
    guard.tailscale_refreshing = false;
    guard.tailscale_missing = outcome.missing;
    match outcome.entries {
        Some(map) => {
            let count = map.len();
            guard.tailscale = map;
            guard.tailscale_refreshed_at = Some(Instant::now());
            Some(count)
        }
        None => {
            guard.tailscale.clear();
            guard.tailscale_refreshed_at = Some(Instant::now());
            None
        }
    }
}

fn normalize_ip(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
            Some(v4) => IpAddr::V4(v4),
            None => IpAddr::V6(v6),
        },
        other => other,
    }
}

/// Resolve an IP address using only local caches and static heuristics.
pub fn resolve(ip_str: &str) -> EndpointResolution {
    let trimmed = ip_str.trim();
    let parsed = match trimmed.parse::<IpAddr>() {
        Ok(ip) => normalize_ip(ip),
        Err(_) => {
            return EndpointResolution {
                ip: ip_str.to_string(),
                hostname: None,
                provider_group: "Unknown".into(),
                scope: EndpointScope::Unknown,
                source: ResolutionSource::None,
            };
        }
    };
    let key = parsed.to_string();

    // A manually resolved rDNS entry is already local session memory; reuse it
    // without triggering any new network lookup.
    {
        let guard = lock_state();
        if let Some(cached) = guard.reverse.get(&key) {
            return cached.clone();
        }
    }

    ensure_dns_cache();
    spawn_tailscale_refresh_if_needed();

    let guard = lock_state();
    if let Some(cached) = guard.reverse.get(&key) {
        return cached.clone();
    }
    let scope = classify_scope(parsed);
    if scope == EndpointScope::Tailscale {
        if let Some(host) = guard.tailscale.get(&parsed) {
            return EndpointResolution {
                ip: key,
                hostname: Some(host.clone()),
                provider_group: "Tailscale".into(),
                scope: EndpointScope::Tailscale,
                source: ResolutionSource::Tailscale,
            };
        }
    }
    if let Some(host) = guard.dns.get(&parsed) {
        let provider = provider_for(parsed, Some(host), scope);
        return EndpointResolution {
            ip: key,
            hostname: Some(host.clone()),
            provider_group: provider,
            scope,
            source: ResolutionSource::DnsCache,
        };
    }
    let provider = provider_for(parsed, None, scope);
    EndpointResolution {
        ip: key,
        hostname: None,
        provider_group: provider,
        scope,
        source: ResolutionSource::Heuristic,
    }
}

/// Manual, explicitly requested reverse DNS lookup. This is the only path that
/// may touch the OS resolver and is triggered solely by `RpcRequest::ResolveIp`.
pub fn resolve_ip_manual(ip_str: &str) -> EndpointResolution {
    let trimmed = ip_str.trim();
    let parsed = match trimmed.parse::<IpAddr>() {
        Ok(ip) => normalize_ip(ip),
        Err(_) => return resolve(ip_str),
    };
    let key = parsed.to_string();
    if let Some(cached) = lock_state().reverse.get(&key).cloned() {
        return cached;
    }
    if let Some(hostname) = reverse_lookup(parsed) {
        let scope = classify_scope(parsed);
        let provider = provider_for(parsed, Some(&hostname), scope);
        let resolution = EndpointResolution {
            ip: key.clone(),
            hostname: Some(hostname),
            provider_group: provider,
            scope,
            source: ResolutionSource::ReverseDns,
        };
        {
            let mut guard = lock_state();
            if guard.reverse.len() >= MAX_REVERSE_CACHE_ENTRIES {
                if let Some(evict) = guard.reverse.keys().next().cloned() {
                    guard.reverse.remove(&evict);
                }
            }
            guard.reverse.insert(key, resolution.clone());
        }
        return resolution;
    }
    resolve(&key)
}

fn v4_in(ip: Ipv4Addr, net: [u8; 4], prefix: u8) -> bool {
    let ip_bits = u32::from_be_bytes(ip.octets());
    let net_bits = u32::from_be_bytes(net);
    let mask = if prefix == 0 {
        0
    } else {
        u32::MAX << (32 - prefix)
    };
    (ip_bits & mask) == (net_bits & mask)
}

fn v6_in(ip: Ipv6Addr, net: Ipv6Addr, prefix: u8) -> bool {
    let a = ip.octets();
    let b = net.octets();
    let full = (prefix / 8) as usize;
    let rem = prefix % 8;
    if a[..full] != b[..full] {
        return false;
    }
    if rem == 0 {
        return true;
    }
    let mask = 0xFFu8 << (8 - rem);
    (a[full] & mask) == (b[full] & mask)
}

fn is_tailscale_v4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    o[0] == 100 && (o[1] & 0xC0) == 64
}

fn is_tailscale_v6(ip: Ipv6Addr) -> bool {
    let s = ip.segments();
    s[0] == 0xfd7a && s[1] == 0x115c && s[2] == 0xa1e0
}

pub fn classify_scope(ip: IpAddr) -> EndpointScope {
    match ip {
        IpAddr::V4(v4) => {
            if v4.is_loopback() {
                EndpointScope::Loopback
            } else if v4.is_unspecified() {
                EndpointScope::Unknown
            } else if is_tailscale_v4(v4) {
                EndpointScope::Tailscale
            } else if v4.is_private() || v4.is_link_local() || v4.is_broadcast() {
                EndpointScope::Lan
            } else {
                EndpointScope::Wan
            }
        }
        IpAddr::V6(v6) => {
            if v6.is_loopback() {
                EndpointScope::Loopback
            } else if v6.is_unspecified() {
                EndpointScope::Unknown
            } else if is_tailscale_v6(v6) {
                EndpointScope::Tailscale
            } else {
                let first = v6.segments()[0];
                if (first & 0xfe00) == 0xfc00 || (first & 0xffc0) == 0xfe80 {
                    EndpointScope::Lan
                } else {
                    EndpointScope::Wan
                }
            }
        }
    }
}

fn hostname_matches(host: &str, suffix: &str) -> bool {
    host == suffix || host.ends_with(&format!(".{suffix}"))
}

pub fn provider_from_hostname(hostname: &str) -> Option<&'static str> {
    let host = hostname.trim().trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty() {
        return None;
    }
    const RULES: &[(&[&str], &str)] = &[
        (&["discord.gg", "discordapp.com"], "Discord"),
        (
            &["steampowered.com", "steamcontent.com", "valve.net"],
            "Steam / Valve",
        ),
        (&["riotgames.com", "riotcdn.net"], "Riot Games"),
        (&["cloudflare.com", "cloudflare-dns.com"], "Cloudflare"),
        (
            &[
                "googleapis.com",
                "google.com",
                "1e100.net",
                "youtube.com",
                "gstatic.com",
            ],
            "Google",
        ),
        (
            &[
                "microsoft.com",
                "windows.com",
                "azure.com",
                "live.com",
                "office.com",
                "github.com",
                "githubusercontent.com",
            ],
            "Microsoft / GitHub",
        ),
        (&["amazonaws.com", "cloudfront.net"], "AWS"),
        (&["fastly.net"], "Fastly"),
        (&["akamaiedge.net", "akamai.net"], "Akamai"),
        (&["spotify.com", "scdn.co"], "Spotify"),
    ];
    for (suffixes, provider) in RULES {
        if suffixes.iter().any(|suffix| hostname_matches(&host, suffix)) {
            return Some(provider);
        }
    }
    None
}

pub fn provider_from_cidr(ip: IpAddr) -> Option<&'static str> {
    match ip {
        IpAddr::V4(v4) => {
            // Discord's 162.159.128.0/20 is more specific than Cloudflare's
            // 162.158.0.0/15, so it must be tested first.
            if v4_in(v4, [162, 159, 128, 0], 20) || v4_in(v4, [66, 22, 196, 0], 22) {
                return Some("Discord");
            }
            if v4_in(v4, [1, 1, 1, 0], 24)
                || v4_in(v4, [104, 16, 0, 0], 12)
                || v4_in(v4, [172, 64, 0, 0], 13)
                || v4_in(v4, [162, 158, 0, 0], 15)
            {
                return Some("Cloudflare");
            }
            if v4_in(v4, [8, 8, 8, 0], 24)
                || v4_in(v4, [8, 8, 4, 0], 24)
                || v4_in(v4, [142, 250, 0, 0], 15)
                || v4_in(v4, [172, 217, 0, 0], 16)
                || v4_in(v4, [216, 58, 192, 0], 19)
            {
                return Some("Google");
            }
            if v4_in(v4, [13, 64, 0, 0], 11)
                || v4_in(v4, [20, 0, 0, 0], 11)
                || v4_in(v4, [40, 64, 0, 0], 10)
                || v4_in(v4, [52, 96, 0, 0], 12)
                || v4_in(v4, [204, 79, 197, 0], 24)
            {
                return Some("Microsoft / GitHub");
            }
            if v4_in(v4, [3, 0, 0, 0], 8)
                || v4_in(v4, [18, 0, 0, 0], 8)
                || v4_in(v4, [52, 0, 0, 0], 11)
                || v4_in(v4, [54, 0, 0, 0], 8)
            {
                return Some("AWS");
            }
            if v4_in(v4, [155, 133, 224, 0], 19) || v4_in(v4, [162, 254, 192, 0], 21) {
                return Some("Steam / Valve");
            }
            if v4_in(v4, [104, 160, 128, 0], 18) || v4_in(v4, [192, 207, 0, 0], 22) {
                return Some("Riot Games");
            }
            if v4_in(v4, [151, 101, 0, 0], 16) {
                return Some("Fastly");
            }
            if v4_in(v4, [23, 0, 0, 0], 12) || v4_in(v4, [104, 64, 0, 0], 10) {
                return Some("Akamai");
            }
            None
        }
        IpAddr::V6(v6) => {
            if v6_in(v6, Ipv6Addr::new(0x2606, 0x4700, 0, 0, 0, 0, 0, 0), 32) {
                return Some("Cloudflare");
            }
            if v6_in(v6, Ipv6Addr::new(0x2607, 0xf8b0, 0, 0, 0, 0, 0, 0), 32) {
                return Some("Google");
            }
            None
        }
    }
}

fn provider_for(ip: IpAddr, hostname: Option<&str>, scope: EndpointScope) -> String {
    if let Some(host) = hostname {
        if let Some(provider) = provider_from_hostname(host) {
            return provider.into();
        }
    }
    if scope == EndpointScope::Loopback {
        return "Loopback".into();
    }
    if scope == EndpointScope::Tailscale {
        return "Tailscale".into();
    }
    if scope == EndpointScope::Lan {
        return "Local Network".into();
    }
    if scope == EndpointScope::Unknown {
        return "Unknown".into();
    }
    if let Some(provider) = provider_from_cidr(ip) {
        return provider.into();
    }
    "External WAN".into()
}

#[cfg(windows)]
fn read_local_dns_cache() -> HashMap<IpAddr, String> {
    use std::ffi::c_void;
    use windows_sys::Win32::NetworkManagement::Dns::{
        DnsFree, DnsQuery_W, DNS_AAAA_DATA, DNS_A_DATA, DNS_QUERY_NO_WIRE_QUERY, DNS_RECORDA,
        DNS_TYPE_A, DNS_TYPE_AAAA,
    };

    #[repr(C)]
    #[allow(dead_code)]
    struct DnsCacheEntry {
        p_next: *mut DnsCacheEntry,
        psz_name: *mut u16,
        w_type: u16,
        w_data_length: u16,
        dw_flags: u32,
    }

    type DnsGetCacheDataTableFn = unsafe extern "system" fn(*mut *mut DnsCacheEntry) -> i32;
    type DnsFreeFn = unsafe extern "system" fn(*const c_void, i32);

    let mut out: HashMap<IpAddr, String> = HashMap::new();
    unsafe {
        let lib = match libloading::Library::new(crate::win::system32_dll("dnsapi.dll")) {
            Ok(lib) => lib,
            Err(_) => return out,
        };
        let get_table: DnsGetCacheDataTableFn = match lib.get(b"DnsGetCacheDataTable\0") {
            Ok(func) => *func,
            Err(_) => return out,
        };
        let dns_free: DnsFreeFn = match lib.get(b"DnsFree\0") {
            Ok(func) => *func,
            Err(_) => return out,
        };
        let mut head: *mut DnsCacheEntry = std::ptr::null_mut();
        if get_table(&mut head) == 0 || head.is_null() {
            return out;
        }
        let mut entry = head;
        let mut walked = 0usize;
        const MAX_WALKED: usize = MAX_DNS_CACHE_ENTRIES * 4;
        while !entry.is_null() && walked < MAX_WALKED && out.len() < MAX_DNS_CACHE_ENTRIES {
            let e = &*entry;
            let next = e.p_next;
            let name_ptr = e.psz_name;
            let w_type = e.w_type;
            if !name_ptr.is_null() && (w_type == DNS_TYPE_A || w_type == DNS_TYPE_AAAA) {
                let mut name_len = 0usize;
                while name_len < 512 && *name_ptr.add(name_len) != 0 {
                    name_len += 1;
                }
                let raw_name =
                    String::from_utf16_lossy(std::slice::from_raw_parts(name_ptr, name_len));
                let clean = raw_name.trim_end_matches('.').to_ascii_lowercase();
                if !clean.is_empty() {
                    let wide: Vec<u16> = raw_name.encode_utf16().chain([0]).collect();
                    let mut record: *mut DNS_RECORDA = std::ptr::null_mut();
                    let status = DnsQuery_W(
                        wide.as_ptr(),
                        w_type,
                        DNS_QUERY_NO_WIRE_QUERY,
                        std::ptr::null_mut(),
                        &mut record,
                        std::ptr::null_mut(),
                    );
                    if status == 0 && !record.is_null() {
                        let mut rec_ptr = record;
                        while !rec_ptr.is_null() && out.len() < MAX_DNS_CACHE_ENTRIES {
                            let rec = &*rec_ptr;
                            if rec.wType == DNS_TYPE_A {
                                let data: DNS_A_DATA = rec.Data.A;
                                let v4 = Ipv4Addr::from(data.IpAddress.to_ne_bytes());
                                out.entry(IpAddr::V4(v4)).or_insert_with(|| clean.clone());
                            } else if rec.wType == DNS_TYPE_AAAA {
                                let data: DNS_AAAA_DATA = rec.Data.AAAA;
                                let bytes: [u8; 16] = data.Ip6Address.IP6Byte;
                                let v6 = Ipv6Addr::from(bytes);
                                out.entry(IpAddr::V6(v6)).or_insert_with(|| clean.clone());
                            }
                            rec_ptr = rec.pNext;
                        }
                        DnsFree(record as *const c_void, 1);
                    }
                }
            }
            if !name_ptr.is_null() {
                dns_free(name_ptr as *const c_void, 0);
            }
            dns_free(entry as *const c_void, 0);
            entry = next;
            walked += 1;
        }
        while !entry.is_null() {
            let e = &*entry;
            let next = e.p_next;
            if !e.psz_name.is_null() {
                dns_free(e.psz_name as *const c_void, 0);
            }
            dns_free(entry as *const c_void, 0);
            entry = next;
        }
    }
    out
}

#[cfg(not(windows))]
fn read_local_dns_cache() -> HashMap<IpAddr, String> {
    HashMap::new()
}

struct TailscaleOutcome {
    entries: Option<HashMap<IpAddr, String>>,
    missing: bool,
}

#[cfg(windows)]
fn run_tailscale_status() -> TailscaleOutcome {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let candidates = [
        std::ffi::OsString::from("tailscale"),
        std::ffi::OsString::from(r"C:\Program Files\Tailscale\tailscale.exe"),
    ];
    let mut binary_found = false;
    for candidate in candidates {
        match Command::new(&candidate)
            .args(["status", "--json"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .output()
        {
            Ok(output) => {
                binary_found = true;
                if output.status.success() {
                    let text = String::from_utf8_lossy(&output.stdout);
                    if let Some(map) = parse_tailscale_json(&text) {
                        return TailscaleOutcome {
                            entries: Some(map),
                            missing: false,
                        };
                    }
                }
            }
            Err(err) => {
                if err.kind() != std::io::ErrorKind::NotFound {
                    binary_found = true;
                }
            }
        }
    }
    TailscaleOutcome {
        entries: None,
        missing: !binary_found,
    }
}

#[cfg(not(windows))]
fn run_tailscale_status() -> TailscaleOutcome {
    TailscaleOutcome {
        entries: None,
        missing: true,
    }
}

fn parse_tailscale_json(text: &str) -> Option<HashMap<IpAddr, String>> {
    let root: serde_json::Value = serde_json::from_str(text).ok()?;
    let mut map = HashMap::new();
    if let Some(self_node) = root.get("Self") {
        insert_tailscale_node(self_node, &mut map);
    }
    if let Some(peers) = root.get("Peer").and_then(|v| v.as_object()) {
        for peer in peers.values() {
            insert_tailscale_node(peer, &mut map);
        }
    }
    Some(map)
}

fn insert_tailscale_node(node: &serde_json::Value, map: &mut HashMap<IpAddr, String>) {
    let hostname = node
        .get("DNSName")
        .and_then(|v| v.as_str())
        .map(|name| name.trim_end_matches('.').to_string())
        .filter(|name| !name.is_empty())
        .or_else(|| {
            node.get("HostName")
                .and_then(|v| v.as_str())
                .map(|name| name.to_string())
                .filter(|name| !name.is_empty())
        });
    let Some(hostname) = hostname else {
        return;
    };
    let Some(ips) = node.get("TailscaleIPs").and_then(|v| v.as_array()) else {
        return;
    };
    for value in ips {
        if let Some(text) = value.as_str() {
            if let Ok(ip) = text.parse::<IpAddr>() {
                map.insert(ip, hostname.clone());
            }
        }
    }
}

#[cfg(windows)]
fn reverse_lookup(ip: IpAddr) -> Option<String> {
    use windows_sys::Win32::Networking::WinSock::{
        GetNameInfoW, AF_INET, AF_INET6, NI_NAMEREQD, NI_MAXHOST, SOCKADDR, SOCKADDR_IN,
        SOCKADDR_IN6, WSADATA, WSAStartup,
    };
    // Winsock must be initialized once before GetNameInfoW is used.
    static WSA: OnceLock<()> = OnceLock::new();
    WSA.get_or_init(|| unsafe {
        let mut data: WSADATA = std::mem::zeroed();
        let _ = WSAStartup(0x0202, &mut data);
    });
    let mut buf = [0u16; NI_MAXHOST as usize];
    let rc = unsafe {
        match ip {
            IpAddr::V4(v4) => {
                let mut sa: SOCKADDR_IN = std::mem::zeroed();
                sa.sin_family = AF_INET;
                sa.sin_addr.S_un.S_addr = u32::from_ne_bytes(v4.octets());
                GetNameInfoW(
                    &sa as *const _ as *const SOCKADDR,
                    std::mem::size_of::<SOCKADDR_IN>() as i32,
                    buf.as_mut_ptr(),
                    buf.len() as u32,
                    std::ptr::null_mut(),
                    0,
                    NI_NAMEREQD as i32,
                )
            }
            IpAddr::V6(v6) => {
                let mut sa: SOCKADDR_IN6 = std::mem::zeroed();
                sa.sin6_family = AF_INET6;
                sa.sin6_addr.u.Byte = v6.octets();
                GetNameInfoW(
                    &sa as *const _ as *const SOCKADDR,
                    std::mem::size_of::<SOCKADDR_IN6>() as i32,
                    buf.as_mut_ptr(),
                    buf.len() as u32,
                    std::ptr::null_mut(),
                    0,
                    NI_NAMEREQD as i32,
                )
            }
        }
    };
    if rc != 0 {
        return None;
    }
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    let host = String::from_utf16_lossy(&buf[..end])
        .trim()
        .trim_end_matches('.')
        .to_string();
    if host.is_empty() {
        None
    } else {
        Some(host)
    }
}

#[cfg(not(windows))]
fn reverse_lookup(_ip: IpAddr) -> Option<String> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn heuristic_hostname_and_cidr_rules_classify_expected_providers() {
        assert_eq!(provider_from_hostname("gateway.discord.gg"), Some("Discord"));
        assert_eq!(
            provider_from_hostname("cdn.discordapp.com."),
            Some("Discord")
        );
        assert_eq!(
            provider_from_hostname("api.steampowered.com"),
            Some("Steam / Valve")
        );
        assert_eq!(
            provider_from_hostname("client.steamcontent.com"),
            Some("Steam / Valve")
        );
        assert_eq!(provider_from_hostname("riotgames.com"), Some("Riot Games"));
        assert_eq!(provider_from_hostname("cdn.riotcdn.net"), Some("Riot Games"));
        assert_eq!(
            provider_from_hostname("cloudflare-dns.com"),
            Some("Cloudflare")
        );
        assert_eq!(
            provider_from_hostname("dns.google.com"),
            Some("Google")
        );
        assert_eq!(
            provider_from_hostname("www.googleapis.com"),
            Some("Google")
        );
        assert_eq!(
            provider_from_hostname("github.com"),
            Some("Microsoft / GitHub")
        );
        assert_eq!(
            provider_from_hostname("objects.githubusercontent.com"),
            Some("Microsoft / GitHub")
        );
        assert_eq!(
            provider_from_hostname("bucket.s3.amazonaws.com"),
            Some("AWS")
        );
        assert_eq!(provider_from_hostname("d123.cloudfront.net"), Some("AWS"));
        assert_eq!(provider_from_hostname("a.fastly.net"), Some("Fastly"));
        assert_eq!(
            provider_from_hostname("e1.akamaiedge.net"),
            Some("Akamai")
        );
        assert_eq!(provider_from_hostname("open.spotify.com"), Some("Spotify"));
        assert_eq!(provider_from_hostname("i.scdn.co"), Some("Spotify"));
        assert_eq!(provider_from_hostname("evil-discord.gg"), None);

        let provider = |raw: &str| {
            provider_from_cidr(raw.parse::<IpAddr>().unwrap())
        };
        assert_eq!(provider("1.1.1.1"), Some("Cloudflare"));
        assert_eq!(provider("104.16.5.4"), Some("Cloudflare"));
        assert_eq!(provider("172.64.0.1"), Some("Cloudflare"));
        assert_eq!(provider("162.158.1.1"), Some("Cloudflare"));
        assert_eq!(provider("2606:4700:4700::1111"), Some("Cloudflare"));
        assert_eq!(provider("8.8.8.8"), Some("Google"));
        assert_eq!(provider("8.8.4.4"), Some("Google"));
        assert_eq!(provider("142.250.1.1"), Some("Google"));
        assert_eq!(provider("172.217.1.1"), Some("Google"));
        assert_eq!(provider("216.58.192.1"), Some("Google"));
        assert_eq!(provider("2607:f8b0:4005::1"), Some("Google"));
        assert_eq!(provider("13.64.1.1"), Some("Microsoft / GitHub"));
        assert_eq!(provider("20.1.1.1"), Some("Microsoft / GitHub"));
        assert_eq!(provider("40.64.1.1"), Some("Microsoft / GitHub"));
        assert_eq!(provider("52.96.1.1"), Some("Microsoft / GitHub"));
        assert_eq!(provider("204.79.197.1"), Some("Microsoft / GitHub"));
        assert_eq!(provider("3.1.1.1"), Some("AWS"));
        assert_eq!(provider("18.1.1.1"), Some("AWS"));
        assert_eq!(provider("52.1.1.1"), Some("AWS"));
        assert_eq!(provider("54.1.1.1"), Some("AWS"));
        assert_eq!(provider("162.159.128.5"), Some("Discord"));
        assert_eq!(provider("66.22.196.5"), Some("Discord"));
        assert_eq!(provider("162.159.1.5"), Some("Cloudflare"));
        assert_eq!(provider("155.133.224.5"), Some("Steam / Valve"));
        assert_eq!(provider("162.254.192.5"), Some("Steam / Valve"));
        assert_eq!(provider("104.160.128.5"), Some("Riot Games"));
        assert_eq!(provider("192.207.0.5"), Some("Riot Games"));
        assert_eq!(provider("151.101.1.1"), Some("Fastly"));
        assert_eq!(provider("23.1.1.1"), Some("Akamai"));
        assert_eq!(provider("104.64.1.1"), Some("Akamai"));
        assert_eq!(provider("9.9.9.9"), None);
    }

    #[test]
    fn scopes_and_default_providers_are_classified_offline() {
        let resolve_scope = |raw: &str| classify_scope(raw.parse::<IpAddr>().unwrap());
        assert_eq!(resolve_scope("127.0.0.1"), EndpointScope::Loopback);
        assert_eq!(resolve_scope("::1"), EndpointScope::Loopback);
        assert_eq!(resolve_scope("192.168.1.20"), EndpointScope::Lan);
        assert_eq!(resolve_scope("10.0.0.5"), EndpointScope::Lan);
        assert_eq!(resolve_scope("172.16.1.5"), EndpointScope::Lan);
        assert_eq!(resolve_scope("169.254.1.5"), EndpointScope::Lan);
        assert_eq!(resolve_scope("fe80::1"), EndpointScope::Lan);
        assert_eq!(resolve_scope("fd00::1"), EndpointScope::Lan);
        assert_eq!(resolve_scope("100.64.1.5"), EndpointScope::Tailscale);
        assert_eq!(resolve_scope("100.127.1.5"), EndpointScope::Tailscale);
        assert_eq!(resolve_scope("fd7a:115c:a1e0::1"), EndpointScope::Tailscale);
        assert_eq!(resolve_scope("8.8.8.8"), EndpointScope::Wan);

        let loopback = resolve("127.0.0.1");
        assert_eq!(loopback.scope, EndpointScope::Loopback);
        assert_eq!(loopback.provider_group, "Loopback");
        assert_eq!(loopback.source, ResolutionSource::Heuristic);

        let lan = resolve("192.168.50.10");
        assert_eq!(lan.scope, EndpointScope::Lan);
        assert_eq!(lan.provider_group, "Local Network");

        let ts = resolve("100.100.100.100");
        assert_eq!(ts.scope, EndpointScope::Tailscale);
        assert_eq!(ts.provider_group, "Tailscale");

        let invalid = resolve("not-an-ip");
        assert_eq!(invalid.scope, EndpointScope::Unknown);
        assert_eq!(invalid.source, ResolutionSource::None);
    }

    #[test]
    fn tailscale_json_parses_self_and_peers() {
        let sample = r#"{
            "Self": {"DNSName": "my-pc.tailnet.ts.net.", "HostName": "my-pc", "TailscaleIPs": ["100.64.0.1", "fd7a:115c:a1e0::1"]},
            "Peer": {
                "nodekey:abc": {"DNSName": "nas.tailnet.ts.net.", "HostName": "nas", "TailscaleIPs": ["100.64.0.2"]},
                "nodekey:def": {"HostName": "phone", "TailscaleIPs": ["100.64.0.3", "fd7a:115c:a1e0::3"]}
            }
        }"#;
        let map = parse_tailscale_json(sample).expect("valid tailscale json");
        assert_eq!(
            map.get(&"100.64.0.1".parse::<IpAddr>().unwrap())
                .map(String::as_str),
            Some("my-pc.tailnet.ts.net")
        );
        assert_eq!(
            map.get(&"100.64.0.2".parse::<IpAddr>().unwrap())
                .map(String::as_str),
            Some("nas.tailnet.ts.net")
        );
        assert_eq!(
            map.get(&"100.64.0.3".parse::<IpAddr>().unwrap())
                .map(String::as_str),
            Some("phone")
        );
        assert_eq!(
            map.get(&"fd7a:115c:a1e0::3".parse::<IpAddr>().unwrap())
                .map(String::as_str),
            Some("phone")
        );
    }

    #[test]
    fn live_local_dns_cache_and_tailscale_readers_degrade_cleanly() {
        let dns_count = refresh_dns_cache_now();
        assert!(
            dns_count <= MAX_DNS_CACHE_ENTRIES,
            "DNS cache exceeded cap: {dns_count}"
        );
        let tailscale_count = refresh_tailscale_blocking();
        println!(
            "resolver live readers: local DNS cache entries={dns_count}, tailscale entries={:?}",
            tailscale_count
        );
        // Reading the caches must always succeed, even when empty or absent.
        let stats = stats();
        assert_eq!(stats.dns_cache_entries, dns_count);
    }
}
