use overlord_protocol::{ProcessSnapshot, SocketProtocol, SocketSnapshot};

pub fn snapshot(processes: &[ProcessSnapshot]) -> Vec<SocketSnapshot> {
    #[cfg(windows)]
    {
        return windows_snapshot(processes);
    }
    #[allow(unreachable_code)]
    Vec::new()
}

#[cfg(windows)]
fn windows_snapshot(processes: &[ProcessSnapshot]) -> Vec<SocketSnapshot> {
    use std::{
        collections::HashMap,
        net::{Ipv4Addr, Ipv6Addr},
    };
    use windows_sys::Win32::{
        Foundation::ERROR_INSUFFICIENT_BUFFER,
        NetworkManagement::IpHelper::*,
        Networking::WinSock::*,
    };

    unsafe fn fetch_tcp(family: u32) -> Vec<u8> {
        unsafe {
            let mut size = 0u32;
            let mut rc = GetExtendedTcpTable(
                std::ptr::null_mut(),
                &mut size,
                0,
                family,
                TCP_TABLE_OWNER_PID_ALL,
                0,
            );
            let mut buf = vec![0u8; size as usize];
            if rc == 0 {
                return buf;
            }
            if rc != ERROR_INSUFFICIENT_BUFFER {
                return Vec::new();
            }
            rc = GetExtendedTcpTable(
                buf.as_mut_ptr() as *mut _,
                &mut size,
                0,
                family,
                TCP_TABLE_OWNER_PID_ALL,
                0,
            );
            if rc == ERROR_INSUFFICIENT_BUFFER {
                buf.resize(size as usize, 0);
                rc = GetExtendedTcpTable(
                    buf.as_mut_ptr() as *mut _,
                    &mut size,
                    0,
                    family,
                    TCP_TABLE_OWNER_PID_ALL,
                    0,
                );
            }
            if rc == 0 {
                buf.truncate(size as usize);
                buf
            } else {
                Vec::new()
            }
        }
    }

    unsafe fn fetch_udp(family: u32) -> Vec<u8> {
        unsafe {
            let mut size = 0u32;
            let mut rc = GetExtendedUdpTable(
                std::ptr::null_mut(),
                &mut size,
                0,
                family,
                UDP_TABLE_OWNER_PID,
                0,
            );
            let mut buf = vec![0u8; size as usize];
            if rc == 0 {
                return buf;
            }
            if rc != ERROR_INSUFFICIENT_BUFFER {
                return Vec::new();
            }
            rc = GetExtendedUdpTable(
                buf.as_mut_ptr() as *mut _,
                &mut size,
                0,
                family,
                UDP_TABLE_OWNER_PID,
                0,
            );
            if rc == ERROR_INSUFFICIENT_BUFFER {
                buf.resize(size as usize, 0);
                rc = GetExtendedUdpTable(
                    buf.as_mut_ptr() as *mut _,
                    &mut size,
                    0,
                    family,
                    UDP_TABLE_OWNER_PID,
                    0,
                );
            }
            if rc == 0 {
                buf.truncate(size as usize);
                buf
            } else {
                Vec::new()
            }
        }
    }

    fn state_name(state: u32) -> Option<String> {
        Some(
            match state {
                1 => "CLOSED",
                2 => "LISTEN",
                3 => "SYN_SENT",
                4 => "SYN_RCVD",
                5 => "ESTABLISHED",
                6 => "FIN_WAIT1",
                7 => "FIN_WAIT2",
                8 => "CLOSE_WAIT",
                9 => "CLOSING",
                10 => "LAST_ACK",
                11 => "TIME_WAIT",
                12 => "DELETE_TCB",
                _ => return None,
            }
            .into(),
        )
    }

    fn port(raw: u32) -> u16 {
        u16::from_be((raw & 0xffff) as u16)
    }

    let owners: HashMap<u32, _> = processes.iter().map(|p| (p.key.pid, p.key)).collect();
    let mut out = Vec::new();

    unsafe {
        for (family, protocol) in [
            (AF_INET as u32, SocketProtocol::Tcp4),
            (AF_INET6 as u32, SocketProtocol::Tcp6),
        ] {
            let buf = fetch_tcp(family);
            if buf.len() < 4 {
                continue;
            }
            let count = std::ptr::read_unaligned(buf.as_ptr() as *const u32) as usize;
            let entry_size = if family == AF_INET as u32 {
                std::mem::size_of::<MIB_TCPROW_OWNER_PID>()
            } else {
                std::mem::size_of::<MIB_TCP6ROW_OWNER_PID>()
            };
            if 4usize
                .checked_add(count.saturating_mul(entry_size))
                .is_none_or(|end| end > buf.len())
            {
                continue;
            }
            for i in 0..count {
                let ptr = buf.as_ptr().add(4 + i * entry_size);
                if family == AF_INET as u32 {
                    let row = std::ptr::read_unaligned(ptr as *const MIB_TCPROW_OWNER_PID);
                    let state = state_name(row.dwState);
                    let listen = state.as_deref() == Some("LISTEN") && row.dwRemotePort == 0;
                    let remote_addr = (!listen)
                        .then(|| Ipv4Addr::from(row.dwRemoteAddr.to_ne_bytes()).to_string());
                    let remote_resolved = remote_addr
                        .as_deref()
                        .map(crate::collectors::resolver::resolve);
                    out.push(SocketSnapshot {
                        protocol,
                        local_addr: Ipv4Addr::from(row.dwLocalAddr.to_ne_bytes()).to_string(),
                        local_port: port(row.dwLocalPort),
                        remote_addr,
                        remote_port: (!listen).then(|| port(row.dwRemotePort)),
                        state,
                        owner: owners.get(&row.dwOwningPid).copied(),
                        owner_pid: row.dwOwningPid,
                        remote_resolved,
                    });
                } else {
                    let row = std::ptr::read_unaligned(ptr as *const MIB_TCP6ROW_OWNER_PID);
                    let state = state_name(row.dwState);
                    let listen = state.as_deref() == Some("LISTEN") && row.dwRemotePort == 0;
                    let remote_addr =
                        (!listen).then(|| Ipv6Addr::from(row.ucRemoteAddr).to_string());
                    let remote_resolved = remote_addr
                        .as_deref()
                        .map(crate::collectors::resolver::resolve);
                    out.push(SocketSnapshot {
                        protocol,
                        local_addr: Ipv6Addr::from(row.ucLocalAddr).to_string(),
                        local_port: port(row.dwLocalPort),
                        remote_addr,
                        remote_port: (!listen).then(|| port(row.dwRemotePort)),
                        state,
                        owner: owners.get(&row.dwOwningPid).copied(),
                        owner_pid: row.dwOwningPid,
                        remote_resolved,
                    });
                }
            }
        }

        for (family, protocol) in [
            (AF_INET as u32, SocketProtocol::Udp4),
            (AF_INET6 as u32, SocketProtocol::Udp6),
        ] {
            let buf = fetch_udp(family);
            if buf.len() < 4 {
                continue;
            }
            let count = std::ptr::read_unaligned(buf.as_ptr() as *const u32) as usize;
            let entry_size = if family == AF_INET as u32 {
                std::mem::size_of::<MIB_UDPROW_OWNER_PID>()
            } else {
                std::mem::size_of::<MIB_UDP6ROW_OWNER_PID>()
            };
            if 4usize
                .checked_add(count.saturating_mul(entry_size))
                .is_none_or(|end| end > buf.len())
            {
                continue;
            }
            for i in 0..count {
                let ptr = buf.as_ptr().add(4 + i * entry_size);
                let (addr, local_port, owner_pid) = if family == AF_INET as u32 {
                    let row = std::ptr::read_unaligned(ptr as *const MIB_UDPROW_OWNER_PID);
                    (
                        Ipv4Addr::from(row.dwLocalAddr.to_ne_bytes()).to_string(),
                        port(row.dwLocalPort),
                        row.dwOwningPid,
                    )
                } else {
                    let row = std::ptr::read_unaligned(ptr as *const MIB_UDP6ROW_OWNER_PID);
                    (
                        Ipv6Addr::from(row.ucLocalAddr).to_string(),
                        port(row.dwLocalPort),
                        row.dwOwningPid,
                    )
                };
                out.push(SocketSnapshot {
                    protocol,
                    local_addr: addr,
                    local_port,
                    remote_addr: None,
                    remote_port: None,
                    state: None,
                    owner: owners.get(&owner_pid).copied(),
                    owner_pid,
                    remote_resolved: None,
                });
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collects_live_tcp_and_udp_sockets() {
        let sockets = snapshot(&[]);
        let tcp4 = sockets
            .iter()
            .filter(|s| s.protocol == SocketProtocol::Tcp4)
            .count();
        let tcp6 = sockets
            .iter()
            .filter(|s| s.protocol == SocketProtocol::Tcp6)
            .count();
        let udp4 = sockets
            .iter()
            .filter(|s| s.protocol == SocketProtocol::Udp4)
            .count();
        let udp6 = sockets
            .iter()
            .filter(|s| s.protocol == SocketProtocol::Udp6)
            .count();
        println!("TCP4={tcp4} TCP6={tcp6} UDP4={udp4} UDP6={udp6}");
        assert!(sockets.iter().all(|s| s.local_port <= u16::MAX));
        assert!(!sockets.is_empty(), "no live sockets collected");
    }
}
