use crate::Engine;
use overlord_protocol::{
    JournalStatus, ProtectedReason, ProtectionStatus, RpcError, RpcErrorCode, RpcRequest,
    RpcResponse, ShutdownReport,
};
use std::io::{Read, Write};

const MAX_FRAME: usize = 16 * 1024 * 1024;

pub fn serve(
    pipe: &str,
    nonce: &str,
    expected: Option<u32>,
    engine: Engine,
) -> Result<(), String> {
    #[cfg(windows)]
    {
        return windows::serve(pipe, nonce, expected, engine);
    }
    #[cfg(not(windows))]
    {
        let _ = (pipe, nonce, expected, engine);
        Err("named pipe server is Windows only".into())
    }
}

pub fn read_frame<R: Read>(r: &mut R) -> std::io::Result<Vec<u8>> {
    let mut header = [0u8; 4];
    r.read_exact(&mut header)?;
    let len = u32::from_le_bytes(header) as usize;
    if len > MAX_FRAME {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "frame too large",
        ));
    }
    let mut body = vec![0u8; len];
    r.read_exact(&mut body)?;
    Ok(body)
}

pub fn write_frame<W: Write>(w: &mut W, body: &[u8]) -> std::io::Result<()> {
    if body.len() > MAX_FRAME {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "frame too large",
        ));
    }
    w.write_all(&(body.len() as u32).to_le_bytes())?;
    w.write_all(body)?;
    w.flush()
}

pub fn error(code: RpcErrorCode, message: &str) -> RpcResponse {
    RpcResponse::Error(RpcError {
        code,
        message: message.into(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn length_prefix_round_trips_and_rejects_oversize() {
        let mut bytes = Vec::new();
        write_frame(&mut bytes, b"{} ").unwrap();
        assert_eq!(read_frame(&mut bytes.as_slice()).unwrap(), b"{} ");
        let bad = (u32::MAX).to_le_bytes().to_vec();
        assert_eq!(
            read_frame(&mut bad.as_slice()).unwrap_err().kind(),
            std::io::ErrorKind::InvalidData
        );
    }
}

#[cfg(windows)]
mod windows {
    use super::*;
    use std::ffi::{c_void, OsString};
    use std::os::windows::ffi::OsStringExt;
    use std::ptr;
    use std::time::Instant;
    use windows_sys::Win32::{
        Foundation::*,
        Security::Authorization::*,
        Security::*,
        Storage::FileSystem::*,
        System::{Pipes::*, Threading::*},
    };

    unsafe fn token_statistics(token: HANDLE) -> Option<TOKEN_STATISTICS> {
        unsafe {
            let mut stats: TOKEN_STATISTICS = std::mem::zeroed();
            let mut len = 0u32;
            if GetTokenInformation(
                token,
                TokenStatistics,
                &mut stats as *mut _ as *mut _,
                std::mem::size_of::<TOKEN_STATISTICS>() as u32,
                &mut len,
            ) == 0
            {
                None
            } else {
                Some(stats)
            }
        }
    }

    fn same_logon(a: &TOKEN_STATISTICS, b: &TOKEN_STATISTICS) -> bool {
        a.AuthenticationId.LowPart == b.AuthenticationId.LowPart
            && a.AuthenticationId.HighPart == b.AuthenticationId.HighPart
    }

    fn lookup_target(
        engine: &Engine,
        target: overlord_protocol::ProcessKey,
        client_pid: Option<u32>,
    ) -> (String, ProtectionStatus) {
        if target.creation_time_100ns == 0 {
            return ("process".into(), ProtectionStatus::Standard);
        }
        let snapshot = engine.snapshot(client_pid);
        snapshot
            .processes
            .iter()
            .find(|process| process.key == target)
            .map(|process| (process.name.clone(), process.protection.clone()))
            .unwrap_or_else(|| {
                (
                    "process".into(),
                    ProtectionStatus::Protected {
                        reason: ProtectedReason::UncertainIdentity,
                    },
                )
            })
    }

    pub fn serve(
        pipe: &str,
        nonce: &str,
        expected: Option<u32>,
        mut engine: Engine,
    ) -> Result<(), String> {
        unsafe {
            // Build the pipe DACL from the current user's token SID.
            let mut engine_token: HANDLE = ptr::null_mut();
            if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut engine_token) == 0 {
                return Err("OpenProcessToken failed".into());
            }

            let mut user_len = 0u32;
            let _ = GetTokenInformation(
                engine_token,
                TokenUser,
                ptr::null_mut(),
                0,
                &mut user_len,
            );
            let mut user_data = vec![0u8; user_len as usize];
            if GetTokenInformation(
                engine_token,
                TokenUser,
                user_data.as_mut_ptr() as *mut _,
                user_len,
                &mut user_len,
            ) == 0
            {
                CloseHandle(engine_token);
                return Err("TokenUser query failed".into());
            }
            let user = std::ptr::read_unaligned(user_data.as_ptr() as *const TOKEN_USER);

            let mut sid_str_ptr: *mut u16 = ptr::null_mut();
            if ConvertSidToStringSidW(user.User.Sid, &mut sid_str_ptr) == 0 {
                CloseHandle(engine_token);
                return Err("SID conversion failed".into());
            }
            let mut sid_len = 0usize;
            while *sid_str_ptr.add(sid_len) != 0 {
                sid_len += 1;
            }
            let sid = OsString::from_wide(std::slice::from_raw_parts(sid_str_ptr, sid_len))
                .to_string_lossy()
                .to_string();
            LocalFree(sid_str_ptr as _);

            // Read the engine token logon LUID before closing the token handle.
            let engine_stats = token_statistics(engine_token);
            CloseHandle(engine_token);
            let engine_stats = engine_stats.ok_or("engine token statistics unavailable")?;

            let sddl: Vec<u16> = format!("D:P(A;;GA;;;{sid})(A;;GA;;;SY)(A;;GA;;;BA)")
                .encode_utf16()
                .chain([0])
                .collect();
            let mut sd: *mut c_void = ptr::null_mut();
            if ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl.as_ptr(),
                1,
                &mut sd,
                ptr::null_mut(),
            ) == 0
            {
                return Err("SDDL conversion failed".into());
            }
            let sa = SECURITY_ATTRIBUTES {
                nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: sd,
                bInheritHandle: 0,
            };
            let name: Vec<u16> = pipe.encode_utf16().chain([0]).collect();
            let h = CreateNamedPipeW(
                name.as_ptr(),
                PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                1,
                65536,
                65536,
                0,
                &sa,
            );
            LocalFree(sd as _);
            if h == INVALID_HANDLE_VALUE {
                return Err("CreateNamedPipeW failed".into());
            }

            let connected = ConnectNamedPipe(h, ptr::null_mut()) != 0
                || GetLastError() == ERROR_PIPE_CONNECTED;
            if !connected {
                CloseHandle(h);
                return Err("ConnectNamedPipe failed".into());
            }

            let mut client_pid = 0u32;
            if GetNamedPipeClientProcessId(h, &mut client_pid) == 0 {
                DisconnectNamedPipe(h);
                CloseHandle(h);
                return Err("client PID unavailable".into());
            }
            if expected.is_some_and(|expected_pid| expected_pid != client_pid) {
                let _ = write_response(
                    h,
                    &error(RpcErrorCode::Unauthorized, "unexpected client PID"),
                );
                DisconnectNamedPipe(h);
                CloseHandle(h);
                return Err("unexpected client PID".into());
            }

            // Hold the client process handle for the entire connection lifetime.
            let client = OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE,
                0,
                client_pid,
            );
            if client.is_null() {
                DisconnectNamedPipe(h);
                CloseHandle(h);
                return Err("cannot hold client process handle".into());
            }

            let mut client_token: HANDLE = ptr::null_mut();
            let client_stats = if OpenProcessToken(client, TOKEN_QUERY, &mut client_token) != 0 {
                let stats = token_statistics(client_token);
                CloseHandle(client_token);
                stats
            } else {
                None
            };
            let same = client_stats
                .as_ref()
                .is_some_and(|client_stats| same_logon(&engine_stats, client_stats));
            if !same {
                CloseHandle(client);
                DisconnectNamedPipe(h);
                CloseHandle(h);
                return Err("client logon session mismatch".into());
            }

            let mut authenticated = false;
            loop {
                if WaitForSingleObject(client, 0) == WAIT_OBJECT_0 {
                    break;
                }
                let frame = match read_pipe(h) {
                    Ok(frame) => frame,
                    Err(_) => break,
                };
                let request: RpcRequest = match serde_json::from_slice(&frame) {
                    Ok(request) => request,
                    Err(_) => {
                        let response =
                            error(RpcErrorCode::InvalidRequest, "invalid JSON request");
                        if write_response(h, &response).is_err() {
                            break;
                        }
                        continue;
                    }
                };

                if !authenticated {
                    match request {
                        RpcRequest::Authenticate { session_nonce, .. }
                            if constant_eq(session_nonce.as_bytes(), nonce.as_bytes()) =>
                        {
                            authenticated = true;
                            if write_response(h, &RpcResponse::Authenticated).is_err() {
                                break;
                            }
                        }
                        _ => {
                            let response =
                                error(RpcErrorCode::Unauthorized, "authentication required");
                            if write_response(h, &response).is_err() {
                                break;
                            }
                        }
                    }
                    continue;
                }

                let response = match request {
                    RpcRequest::Authenticate { .. } => {
                        error(RpcErrorCode::Unauthorized, "authentication replay rejected")
                    }
                    RpcRequest::Ping => RpcResponse::Pong,
                    RpcRequest::GetSnapshot => {
                        RpcResponse::Snapshot(engine.snapshot(Some(client_pid)))
                    }
                    RpcRequest::SetEcoQos { target, enabled } => {
                        let (name, protection) =
                            lookup_target(&engine, target, Some(client_pid));
                        match crate::actions::set_eco_qos(
                            &engine.journal,
                            target,
                            name,
                            enabled,
                            protection,
                        ) {
                            Ok(entry) => {
                                if entry.status == JournalStatus::Applied {
                                    engine.record_session_action(entry.id.clone());
                                }
                                RpcResponse::EcoQosUpdated(entry)
                            }
                            Err(e) => error(e.code, &e.message),
                        }
                    }
                    RpcRequest::ListJournal { limit } => match engine.journal.list(limit.min(10000))
                    {
                        Ok(entries) => RpcResponse::Journal(entries),
                        Err(e) => error(RpcErrorCode::Internal, &e.to_string()),
                    },
                    RpcRequest::RollbackAction {
                        journal_id,
                        force_on_drift,
                    } => match crate::actions::rollback_action_with_client(
                        &engine.journal,
                        &journal_id,
                        force_on_drift,
                        Some(client_pid),
                    ) {
                        Ok(entry) => RpcResponse::ActionRolledBack(entry),
                        Err(e) => error(e.code, &e.message),
                    },
                    RpcRequest::Shutdown {
                        revert_session_eco_qos,
                    } => {
                        let started = Instant::now();
                        let mut reverted_actions = 0usize;
                        let mut clean = true;
                        let mut issues: Vec<String> = Vec::new();
                        if revert_session_eco_qos {
                            match crate::actions::revert_gaming_posture_with_client(
                                &mut engine,
                                Some(client_pid),
                            ) {
                                Ok(posture) => {
                                    reverted_actions += posture.affected_count;
                                    if !engine.gaming_posture_journal_ids.is_empty() {
                                        clean = false;
                                        issues.push(format!(
                                            "{} gaming posture action(s) failed to revert",
                                            engine.gaming_posture_journal_ids.len()
                                        ));
                                    }
                                }
                                Err(e) => {
                                    clean = false;
                                    issues.push(format!(
                                        "gaming posture revert failed: {}",
                                        e.message
                                    ));
                                }
                            }
                            for id in engine.session_actions.clone().iter().rev() {
                                let retryable = engine.journal.get(id).ok().flatten().is_some_and(
                                    |entry| {
                                        matches!(
                                            entry.status,
                                            JournalStatus::Applied
                                                | JournalStatus::DriftDetected
                                                | JournalStatus::Failed
                                        )
                                    },
                                );
                                if !retryable {
                                    continue;
                                }
                                let mut outcome = crate::actions::rollback_eco_qos_with_client(
                                    &engine.journal,
                                    id,
                                    false,
                                    Some(client_pid),
                                );
                                if let Err(e) = &outcome {
                                    if e.code == RpcErrorCode::DriftDetected {
                                        outcome = crate::actions::rollback_eco_qos_with_client(
                                            &engine.journal,
                                            id,
                                            true,
                                            Some(client_pid),
                                        );
                                    }
                                }
                                match outcome {
                                    Ok(_) => reverted_actions += 1,
                                    Err(e)
                                        if matches!(
                                            e.code,
                                            RpcErrorCode::IdentityMismatch
                                                | RpcErrorCode::NotFound
                                        ) => {}
                                    Err(e) => {
                                        clean = false;
                                        issues.push(format!(
                                            "rollback {id} failed: {}",
                                            e.message
                                        ));
                                    }
                                }
                            }
                        }
                        // Never leave a user process frozen after shutdown.
                        crate::actions::resume_all_engine_suspended();
                        // Explicitly tear down the persistent GPU session so
                        // nvmlShutdown() runs before the clean shutdown reply.
                        crate::collectors::gpu::shutdown();
                        let message = if clean {
                            "clean shutdown".to_string()
                        } else {
                            format!(
                                "shutdown completed with unresolved rollbacks: {}",
                                issues.join("; ")
                            )
                        };
                        let report = ShutdownReport {
                            clean,
                            engine_pid: std::process::id(),
                            reverted_actions,
                            shutdown_ms: started.elapsed().as_millis() as u64,
                            message,
                        };
                        engine.journal.checkpoint_and_close();
                        let response = RpcResponse::Shutdown(report);
                        let _ = write_response(h, &response);
                        let _ = FlushFileBuffers(h);
                        let _ = DisconnectNamedPipe(h);
                        CloseHandle(client);
                        CloseHandle(h);
                        return Ok(());
                    }
                    RpcRequest::ResolveIp { ip } => RpcResponse::IpResolved(
                        crate::collectors::resolver::resolve_ip_manual(&ip),
                    ),
                    RpcRequest::SuspendProcess { target, suspended } => {
                        let (name, protection) =
                            lookup_target(&engine, target, Some(client_pid));
                        match crate::actions::suspend_process(
                            &engine.journal,
                            target,
                            name,
                            suspended,
                            protection,
                        ) {
                            Ok(entry) => RpcResponse::ActionApplied(entry),
                            Err(e) => error(e.code, &e.message),
                        }
                    }
                    RpcRequest::KillProcess { target, kill_tree } => {
                        let (name, protection) =
                            lookup_target(&engine, target, Some(client_pid));
                        match crate::actions::kill_process(
                            &engine.journal,
                            target,
                            name,
                            kill_tree,
                            protection,
                            Some(client_pid),
                        ) {
                            Ok(entry) => RpcResponse::ActionApplied(entry),
                            Err(e) => error(e.code, &e.message),
                        }
                    }
                    RpcRequest::SetGamingPosture { enabled } => {
                        match engine.set_gaming_posture(enabled, Some(client_pid)) {
                            Ok(report) => RpcResponse::PostureUpdated(report),
                            Err(e) => error(e.code, &e.message),
                        }
                    }
                };

                if write_response(h, &response).is_err() {
                    break;
                }
            }

            let _ = FlushFileBuffers(h);
            let _ = DisconnectNamedPipe(h);
            CloseHandle(client);
            CloseHandle(h);
            // Client disconnect: resume anything this engine froze.
            crate::actions::resume_all_engine_suspended();
            engine.journal.checkpoint_and_close();
            Ok(())
        }
    }

    unsafe fn read_pipe(h: HANDLE) -> std::io::Result<Vec<u8>> {
        unsafe {
            let mut header = [0u8; 4];
            let mut got = 0usize;
            while got < header.len() {
                let mut read = 0u32;
                if ReadFile(
                    h,
                    header[got..].as_mut_ptr(),
                    (header.len() - got) as u32,
                    &mut read,
                    ptr::null_mut(),
                ) == 0
                    || read == 0
                {
                    return Err(std::io::ErrorKind::UnexpectedEof.into());
                }
                got += read as usize;
            }
            let len = u32::from_le_bytes(header) as usize;
            if len > MAX_FRAME {
                return Err(std::io::ErrorKind::InvalidData.into());
            }
            let mut body = vec![0u8; len];
            let mut got = 0usize;
            while got < len {
                let mut read = 0u32;
                if ReadFile(
                    h,
                    body[got..].as_mut_ptr(),
                    (len - got) as u32,
                    &mut read,
                    ptr::null_mut(),
                ) == 0
                    || read == 0
                {
                    return Err(std::io::ErrorKind::UnexpectedEof.into());
                }
                got += read as usize;
            }
            Ok(body)
        }
    }

    unsafe fn write_response(h: HANDLE, response: &RpcResponse) -> std::io::Result<()> {
        unsafe {
            let body = serde_json::to_vec(response)
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
            if body.len() > MAX_FRAME {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    "frame too large",
                ));
            }
            let mut data = (body.len() as u32).to_le_bytes().to_vec();
            data.extend_from_slice(&body);
            let mut offset = 0usize;
            while offset < data.len() {
                let mut written = 0u32;
                if WriteFile(
                    h,
                    data[offset..].as_ptr(),
                    (data.len() - offset) as u32,
                    &mut written,
                    ptr::null_mut(),
                ) == 0
                    || written == 0
                {
                    return Err(std::io::ErrorKind::BrokenPipe.into());
                }
                offset += written as usize;
            }
            FlushFileBuffers(h);
            Ok(())
        }
    }

    fn constant_eq(a: &[u8], b: &[u8]) -> bool {
        use std::hint::black_box;
        if a.len() != b.len() {
            return false;
        }
        let mut diff = 0u8;
        for (left, right) in a.iter().zip(b.iter()) {
            diff |= left ^ right;
        }
        black_box(diff) == 0
    }

    #[cfg(test)]
    mod tests {
        use super::constant_eq;

        #[test]
        fn constant_eq_rejects_length_mismatch_beyond_u8_range() {
            let zeros = vec![0u8; 256];
            assert!(!constant_eq(&zeros, &[]));
            assert!(!constant_eq(&zeros, &vec![0u8; 255]));
            assert!(!constant_eq(&zeros, &vec![0u8; 257]));
            assert!(constant_eq(&zeros, &vec![0u8; 256]));
            let mut changed = zeros.clone();
            changed[255] = 1;
            assert!(!constant_eq(&zeros, &changed));
            assert!(constant_eq(b"secret", b"secret"));
            assert!(!constant_eq(b"secret", b"secreT"));
        }
    }
}
