use overlord_protocol::{ProcessKey, ProtectedReason, ProtectionStatus};

const CRITICAL: &[&str] = &[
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
    "svchost.exe",
];

/// Anti-cheat and protected-game services that must never be opened for write
/// or termination. Entries without a `.exe` suffix are prefix matches so
/// versioned drivers/services such as `mhyprot2.sys` are also covered.
pub const ANTI_CHEAT: &[&str] = &[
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
    "valorant-win64-shipping.exe",
    "riotclientservices.exe",
    "pnkbstra.exe",
    "pnkbstrb.exe",
];

pub fn is_anti_cheat(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    ANTI_CHEAT.iter().any(|entry| {
        if entry.contains('.') {
            lower == *entry
        } else {
            lower == *entry || lower.starts_with(entry)
        }
    })
}

pub fn classify(
    key: ProcessKey,
    name: &str,
    engine_pid: u32,
    client_pid: Option<u32>,
    system32: bool,
    ppl: bool,
    inaccessible: bool,
) -> ProtectionStatus {
    let lower = name.to_ascii_lowercase();
    let reason = if key.pid == engine_pid || Some(key.pid) == client_pid {
        Some(ProtectedReason::SelfProcess)
    } else if key.pid == 0
        || key.pid == 4
        || (CRITICAL.contains(&lower.as_str()) && (!matches!(lower.as_str(), "svchost.exe") || system32))
    {
        Some(ProtectedReason::SystemCritical)
    } else if is_anti_cheat(&lower) {
        Some(ProtectedReason::AntiCheatOrProtectedGame)
    } else if ppl || inaccessible {
        Some(ProtectedReason::ProtectedProcessLight)
    } else if key.creation_time_100ns == 0 {
        Some(ProtectedReason::UncertainIdentity)
    } else {
        None
    };
    reason.map_or(ProtectionStatus::Standard, |reason| {
        ProtectionStatus::Protected { reason }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn guards_critical_anticheat_self_and_uncertain() {
        let k = |pid, creation_time_100ns| ProcessKey {
            pid,
            creation_time_100ns,
        };
        assert!(matches!(
            classify(k(4, 1), "System", 50, None, true, false, false),
            ProtectionStatus::Protected {
                reason: ProtectedReason::SystemCritical
            }
        ));
        assert!(matches!(
            classify(k(5, 1), "vgc.exe", 50, None, false, false, false),
            ProtectionStatus::Protected {
                reason: ProtectedReason::AntiCheatOrProtectedGame
            }
        ));
        assert!(matches!(
            classify(k(50, 1), "test.exe", 50, None, false, false, false),
            ProtectionStatus::Protected {
                reason: ProtectedReason::SelfProcess
            }
        ));
        assert!(matches!(
            classify(k(5, 0), "test.exe", 50, None, false, false, false),
            ProtectionStatus::Protected {
                reason: ProtectedReason::UncertainIdentity
            }
        ));
    }

    #[test]
    fn protected_reasons_precede_uncertain_identity_for_preopen_skips() {
        let k = |pid, creation_time_100ns| ProcessKey {
            pid,
            creation_time_100ns,
        };
        // Pre-open skips have creation time 0 but must report the real reason.
        assert!(matches!(
            classify(k(600, 0), "svchost.exe", 50, None, true, false, false),
            ProtectionStatus::Protected {
                reason: ProtectedReason::SystemCritical
            }
        ));
        assert!(matches!(
            classify(k(601, 0), "svchost.exe", 50, None, false, false, false),
            ProtectionStatus::Protected {
                reason: ProtectedReason::UncertainIdentity
            }
        ));
        assert!(matches!(
            classify(k(602, 0), "FACEITClient.exe", 50, None, false, false, false),
            ProtectionStatus::Protected {
                reason: ProtectedReason::AntiCheatOrProtectedGame
            }
        ));
        assert!(matches!(
            classify(
                k(603, 0),
                "eaanticheat.gameservice.exe",
                50,
                None,
                false,
                false,
                false
            ),
            ProtectionStatus::Protected {
                reason: ProtectedReason::AntiCheatOrProtectedGame
            }
        ));
        assert!(matches!(
            classify(k(604, 0), "mhyprot2.sys", 50, None, false, false, false),
            ProtectionStatus::Protected {
                reason: ProtectedReason::AntiCheatOrProtectedGame
            }
        ));
        assert!(matches!(
            classify(k(605, 0), "random.exe", 50, None, false, true, false),
            ProtectionStatus::Protected {
                reason: ProtectedReason::ProtectedProcessLight
            }
        ));
        assert!(matches!(
            classify(k(606, 0), "client.exe", 50, Some(606), false, false, false),
            ProtectionStatus::Protected {
                reason: ProtectedReason::SelfProcess
            }
        ));
    }
}
