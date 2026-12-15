use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessKey { pub pid: u32, #[serde(with = "u64_as_string")] pub creation_time_100ns: u64 }

/// JSON has one widely-used numeric representation that cannot exactly represent
/// every Windows FILETIME. Keep this value as a decimal string at the wire edge.
pub mod u64_as_string {
    use serde::{Deserialize, Deserializer, Serializer};

    pub fn serialize<S>(value: &u64, serializer: S) -> Result<S::Ok, S::Error>
    where S: Serializer {
        serializer.serialize_str(&value.to_string())
    }

    pub fn deserialize<'de, D>(deserializer: D) -> Result<u64, D::Error>
    where D: Deserializer<'de> {
        let value = String::deserialize(deserializer)?;
        value.parse().map_err(serde::de::Error::custom)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SafetyTier { Safe, Disruptive, OsCritical }

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum ProtectionStatus { Standard, Protected { reason: ProtectedReason } }

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ProtectedReason { SystemCritical, ProtectedProcessLight, AntiCheatOrProtectedGame, UncertainIdentity, SelfProcess }

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum EcoQosState { Normal, Eco, Unknown }

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessSnapshot {
    pub key: ProcessKey,
    pub parent_pid: u32,
    pub name: String,
    pub exe_path: Option<String>,
    pub cpu_percent: f32,
    pub memory_bytes: u64,
    pub thread_count: u32,
    pub protection: ProtectionStatus,
    pub eco_qos: EcoQosState,
    pub is_elevated: Option<bool>,
    #[serde(default)]
    pub suspended: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SocketProtocol { Tcp4, Tcp6, Udp4, Udp6 }

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum EndpointScope { Loopback, Lan, Tailscale, Wan, Listen, Unknown }

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ResolutionSource { DnsCache, Tailscale, Heuristic, ReverseDns, None }

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EndpointResolution {
    pub ip: String,
    pub hostname: Option<String>,
    pub provider_group: String,
    pub scope: EndpointScope,
    pub source: ResolutionSource,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostureReport {
    pub active: bool,
    pub affected_count: usize,
    pub skipped_protected_count: usize,
    pub journal_ids: Vec<String>,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SocketSnapshot {
    pub protocol: SocketProtocol,
    pub local_addr: String,
    pub local_port: u16,
    pub remote_addr: Option<String>,
    pub remote_port: Option<u16>,
    pub state: Option<String>,
    pub owner: Option<ProcessKey>,
    pub owner_pid: u32,
    #[serde(default)]
    pub remote_resolved: Option<EndpointResolution>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GpuSnapshot { pub available: bool, pub name: Option<String>, pub temperature_c: Option<u32>, pub utilization_gpu_pct: Option<u32>, pub utilization_mem_pct: Option<u32>, pub memory_used_bytes: Option<u64>, pub memory_total_bytes: Option<u64>, pub power_watts: Option<f32>, pub graphics_clock_mhz: Option<u32>, pub driver_version: Option<String> }

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PolicyOwner { None, WindowsWfp, Portmaster }

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineHealth {
    pub engine_pid: u32,
    pub elevated: bool,
    pub uptime_ms: u64,
    pub etw_dropped_events: u64,
    pub policy_owner: PolicyOwner,
    pub protected_target_count: usize,
    pub active_handles_held: usize,
    pub zero_driver_mode: bool,
    #[serde(default)]
    pub gaming_posture_active: bool,
    #[serde(default)]
    pub gaming_posture_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemInfo {
    pub cpu_name: String,
    pub logical_cores: u32,
    pub os_name: String,
    pub os_build: String,
    pub hostname: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TelemetrySnapshot {
    pub captured_at_ms: u64,
    pub health: EngineHealth,
    pub cpu_total_percent: f32,
    pub memory_used_bytes: u64,
    pub memory_total_bytes: u64,
    pub processes: Vec<ProcessSnapshot>,
    pub sockets: Vec<SocketSnapshot>,
    pub gpu: GpuSnapshot,
    #[serde(default)]
    pub system: SystemInfo,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum JournalStatus { Pending, Applied, Failed, RolledBack, DriftDetected }

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ActionKind {
    SetEcoQos { target: ProcessKey, target_name: String, enabled: bool },
    SuspendProcess { target: ProcessKey, target_name: String, suspended: bool },
    KillProcess { target: ProcessKey, target_name: String, kill_tree: bool },
    GamingPosture { enabled: bool, affected_count: usize },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionJournalEntry { pub id: String, pub created_at_ms: u64, pub updated_at_ms: u64, pub safety_tier: SafetyTier, pub status: JournalStatus, pub action: ActionKind, pub prior_eco_qos: Option<EcoQosState>, pub error: Option<String>, pub drift_note: Option<String> }

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShutdownReport { pub clean: bool, pub engine_pid: u32, pub reverted_actions: usize, pub shutdown_ms: u64, pub message: String }

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum RpcRequest {
    Authenticate { session_nonce: String, client_version: String },
    Ping,
    GetSnapshot,
    SetEcoQos { target: ProcessKey, enabled: bool },
    ListJournal { limit: u32 },
    RollbackAction { journal_id: String, force_on_drift: bool },
    Shutdown { revert_session_eco_qos: bool },
    ResolveIp { ip: String },
    SuspendProcess { target: ProcessKey, suspended: bool },
    KillProcess { target: ProcessKey, kill_tree: bool },
    SetGamingPosture { enabled: bool },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RpcErrorCode { Unauthorized, ProtectedTargetDenied, IdentityMismatch, DriftDetected, InvalidRequest, NotFound, Internal }

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RpcError { pub code: RpcErrorCode, pub message: String }

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "data", rename_all = "camelCase")]
pub enum RpcResponse {
    Authenticated,
    Pong,
    Snapshot(TelemetrySnapshot),
    EcoQosUpdated(ActionJournalEntry),
    Journal(Vec<ActionJournalEntry>),
    ActionRolledBack(ActionJournalEntry),
    Shutdown(ShutdownReport),
    Error(RpcError),
    IpResolved(EndpointResolution),
    ActionApplied(ActionJournalEntry),
    PostureUpdated(PostureReport),
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn key_contracts_round_trip_json() {
        let key = ProcessKey { pid: 42, creation_time_100ns: 134_156_000_000_000_000 };
        let encoded = serde_json::to_string(&key).unwrap();
        assert_eq!(encoded, r#"{"pid":42,"creationTime100ns":"134156000000000000"}"#);
        assert!(serde_json::from_str::<ProcessKey>(r#"{"pid":42,"creationTime100ns":134156000000000000}"#).is_err());
        assert_eq!(serde_json::from_str::<ProcessKey>(&encoded).unwrap(), key);

        let request = RpcRequest::SetEcoQos { target: key, enabled: true };
        let json = serde_json::to_string(&request).unwrap();
        assert_eq!(serde_json::from_str::<RpcRequest>(&json).unwrap(), request);
        let response = RpcResponse::Error(RpcError { code: RpcErrorCode::Unauthorized, message: "auth required".into() });
        let json = serde_json::to_string(&response).unwrap();
        assert_eq!(serde_json::from_str::<RpcResponse>(&json).unwrap(), response);
    }

    fn round_trip<T>(value: T)
    where
        T: Serialize + serde::de::DeserializeOwned + PartialEq + std::fmt::Debug,
    {
        let json = serde_json::to_string(&value).unwrap();
        assert_eq!(serde_json::from_str::<T>(&json).unwrap(), value, "json: {json}");
    }

    #[test]
    fn wave_two_contracts_round_trip_json() {
        let key = ProcessKey { pid: 42, creation_time_100ns: 134_156_000_000_000_000 };
        let resolution = EndpointResolution {
            ip: "192.168.1.10".into(),
            hostname: Some("game.example.test".into()),
            provider_group: "Steam".into(),
            scope: EndpointScope::Lan,
            source: ResolutionSource::DnsCache,
        };
        assert_eq!(
            serde_json::to_string(&resolution).unwrap(),
            r#"{"ip":"192.168.1.10","hostname":"game.example.test","providerGroup":"Steam","scope":"lan","source":"dnsCache"}"#
        );
        round_trip(resolution.clone());

        round_trip(EndpointScope::Loopback);
        round_trip(EndpointScope::Tailscale);
        round_trip(EndpointScope::Wan);
        round_trip(EndpointScope::Listen);
        round_trip(EndpointScope::Unknown);
        round_trip(ResolutionSource::Tailscale);
        round_trip(ResolutionSource::Heuristic);
        round_trip(ResolutionSource::ReverseDns);
        round_trip(ResolutionSource::None);

        let posture = PostureReport {
            active: true,
            affected_count: 3,
            skipped_protected_count: 1,
            journal_ids: vec!["journal-1".into()],
            message: "gaming posture active".into(),
        };
        round_trip(posture.clone());

        let entry = ActionJournalEntry {
            id: "journal-1".into(),
            created_at_ms: 1,
            updated_at_ms: 2,
            safety_tier: SafetyTier::Safe,
            status: JournalStatus::Applied,
            action: ActionKind::SetEcoQos { target: key, target_name: "game.exe".into(), enabled: true },
            prior_eco_qos: Some(EcoQosState::Normal),
            error: None,
            drift_note: None,
        };
        round_trip(entry.clone());
        round_trip(ActionKind::SuspendProcess { target: key, target_name: "game.exe".into(), suspended: true });
        round_trip(ActionKind::KillProcess { target: key, target_name: "game.exe".into(), kill_tree: true });
        round_trip(ActionKind::GamingPosture { enabled: true, affected_count: 3 });

        round_trip(RpcRequest::ResolveIp { ip: "192.168.1.10".into() });
        round_trip(RpcRequest::SuspendProcess { target: key, suspended: true });
        round_trip(RpcRequest::KillProcess { target: key, kill_tree: false });
        round_trip(RpcRequest::SetGamingPosture { enabled: true });

        round_trip(RpcResponse::IpResolved(resolution.clone()));
        round_trip(RpcResponse::ActionApplied(entry.clone()));
        round_trip(RpcResponse::PostureUpdated(posture));

        let snapshot = SocketSnapshot {
            protocol: SocketProtocol::Tcp4,
            local_addr: "127.0.0.1".into(),
            local_port: 50000,
            remote_addr: Some("192.168.1.10".into()),
            remote_port: Some(443),
            state: Some("ESTABLISHED".into()),
            owner: Some(key),
            owner_pid: 42,
            remote_resolved: Some(resolution),
        };
        round_trip(snapshot);

        let process = ProcessSnapshot {
            key,
            parent_pid: 1,
            name: "game.exe".into(),
            exe_path: None,
            cpu_percent: 1.5,
            memory_bytes: 1024,
            thread_count: 4,
            protection: ProtectionStatus::Standard,
            eco_qos: EcoQosState::Normal,
            is_elevated: Some(false),
            suspended: true,
        };
        round_trip(process);

        let health = EngineHealth {
            engine_pid: 1,
            elevated: false,
            uptime_ms: 100,
            etw_dropped_events: 0,
            policy_owner: PolicyOwner::WindowsWfp,
            protected_target_count: 0,
            active_handles_held: 0,
            zero_driver_mode: true,
            gaming_posture_active: true,
            gaming_posture_count: 2,
        };
        round_trip(health);

        let system = SystemInfo {
            cpu_name: "Test CPU".into(),
            logical_cores: 8,
            os_name: "Windows 11 Pro".into(),
            os_build: "26100".into(),
            hostname: "test-pc".into(),
        };
        round_trip(system);
    }

    #[test]
    fn system_info_serializes_camel_case_and_defaults_legacy_snapshots() {
        let system = SystemInfo {
            cpu_name: "Test CPU".into(),
            logical_cores: 16,
            os_name: "Windows 11 Pro".into(),
            os_build: "22631".into(),
            hostname: "host".into(),
        };
        let json = serde_json::to_string(&system).unwrap();
        assert!(json.contains("\"cpuName\":\"Test CPU\""));
        assert!(json.contains("\"logicalCores\":16"));
        assert!(json.contains("\"osName\":\"Windows 11 Pro\""));
        assert!(json.contains("\"osBuild\":\"22631\""));
        assert!(json.contains("\"hostname\":\"host\""));
        let legacy = serde_json::json!({
            "capturedAtMs": 1,
            "health": {
                "enginePid": 1,
                "elevated": false,
                "uptimeMs": 0,
                "etwDroppedEvents": 0,
                "policyOwner": "windowsWfp",
                "protectedTargetCount": 0,
                "activeHandlesHeld": 0,
                "zeroDriverMode": true
            },
            "cpuTotalPercent": 0.0,
            "memoryUsedBytes": 0,
            "memoryTotalBytes": 0,
            "processes": [],
            "sockets": [],
            "gpu": {
                "available": false,
                "name": null,
                "temperatureC": null,
                "utilizationGpuPct": null,
                "utilizationMemPct": null,
                "memoryUsedBytes": null,
                "memoryTotalBytes": null,
                "powerWatts": null,
                "graphicsClockMhz": null,
                "driverVersion": null
            }
        });
        let snapshot: TelemetrySnapshot = serde_json::from_value(legacy).unwrap();
        assert_eq!(snapshot.system, SystemInfo::default());
    }

    #[test]
    fn wave_two_defaults_accept_legacy_payloads() {
        let health: EngineHealth = serde_json::from_str(
            r#"{"enginePid":1,"elevated":false,"uptimeMs":0,"etwDroppedEvents":0,"policyOwner":"windowsWfp","protectedTargetCount":0,"activeHandlesHeld":0,"zeroDriverMode":true}"#,
        )
        .unwrap();
        assert!(!health.gaming_posture_active);
        assert_eq!(health.gaming_posture_count, 0);

        let process: ProcessSnapshot = serde_json::from_str(
            r#"{"key":{"pid":1,"creationTime100ns":"7"},"parentPid":0,"name":"a","exePath":null,"cpuPercent":0.0,"memoryBytes":0,"threadCount":1,"protection":{"status":"standard"},"ecoQos":"unknown","isElevated":null}"#,
        )
        .unwrap();
        assert!(!process.suspended);

        let socket: SocketSnapshot = serde_json::from_str(
            r#"{"protocol":"tcp4","localAddr":"127.0.0.1","localPort":1,"remoteAddr":null,"remotePort":null,"state":null,"owner":null,"ownerPid":0}"#,
        )
        .unwrap();
        assert_eq!(socket.remote_resolved, None);
    }
}
