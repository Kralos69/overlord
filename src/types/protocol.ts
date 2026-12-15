export interface ProcessKey {
  pid: number;
  creationTime100ns: string;
}

export type SafetyTier = "safe" | "disruptive" | "osCritical";
export type ProtectionStatus =
  | { status: "standard" }
  | { status: "protected"; reason: ProtectedReason };
export type ProtectedReason =
  | "systemCritical"
  | "protectedProcessLight"
  | "antiCheatOrProtectedGame"
  | "uncertainIdentity"
  | "selfProcess";
export type EcoQosState = "normal" | "eco" | "unknown";

export interface ProcessSnapshot {
  key: ProcessKey;
  parentPid: number;
  name: string;
  exePath: string | null;
  cpuPercent: number;
  memoryBytes: number;
  threadCount: number;
  protection: ProtectionStatus;
  ecoQos: EcoQosState;
  isElevated: boolean | null;
  suspended: boolean;
}

export type SocketProtocol = "tcp4" | "tcp6" | "udp4" | "udp6";
export type EndpointScope = "loopback" | "lan" | "tailscale" | "wan" | "listen" | "unknown";
export type ResolutionSource = "dnsCache" | "tailscale" | "heuristic" | "reverseDns" | "none";
export interface EndpointResolution {
  ip: string;
  hostname: string | null;
  providerGroup: string;
  scope: EndpointScope;
  source: ResolutionSource;
}
export interface PostureReport {
  active: boolean;
  affectedCount: number;
  skippedProtectedCount: number;
  journalIds: string[];
  message: string;
}
export interface SocketSnapshot {
  protocol: SocketProtocol;
  localAddr: string;
  localPort: number;
  remoteAddr: string | null;
  remotePort: number | null;
  state: string | null;
  owner: ProcessKey | null;
  ownerPid: number;
  remoteResolved: EndpointResolution | null;
}

export interface GpuSnapshot {
  available: boolean;
  name: string | null;
  temperatureC: number | null;
  utilizationGpuPct: number | null;
  utilizationMemPct: number | null;
  memoryUsedBytes: number | null;
  memoryTotalBytes: number | null;
  powerWatts: number | null;
  graphicsClockMhz: number | null;
  driverVersion: string | null;
}

export type PolicyOwner = "none" | "windowsWfp" | "portmaster";
export interface EngineHealth {
  enginePid: number;
  elevated: boolean;
  uptimeMs: number;
  etwDroppedEvents: number;
  policyOwner: PolicyOwner;
  protectedTargetCount: number;
  activeHandlesHeld: number;
  zeroDriverMode: boolean;
  gamingPostureActive: boolean;
  gamingPostureCount: number;
}

export interface SystemInfo {
  cpuName: string;
  logicalCores: number;
  osName: string;
  osBuild: string;
  hostname: string;
}

export interface TelemetrySnapshot {
  capturedAtMs: number;
  health: EngineHealth;
  cpuTotalPercent: number;
  memoryUsedBytes: number;
  memoryTotalBytes: number;
  processes: ProcessSnapshot[];
  sockets: SocketSnapshot[];
  gpu: GpuSnapshot;
  system?: SystemInfo;
}

export type JournalStatus = "pending" | "applied" | "failed" | "rolledBack" | "driftDetected";
export type ActionKind =
  | { kind: "setEcoQos"; target: ProcessKey; targetName: string; enabled: boolean }
  | { kind: "suspendProcess"; target: ProcessKey; targetName: string; suspended: boolean }
  | { kind: "killProcess"; target: ProcessKey; targetName: string; killTree: boolean }
  | { kind: "gamingPosture"; enabled: boolean; affectedCount: number };
export interface ActionJournalEntry {
  id: string;
  createdAtMs: number;
  updatedAtMs: number;
  safetyTier: SafetyTier;
  status: JournalStatus;
  action: ActionKind;
  priorEcoQos: EcoQosState | null;
  error: string | null;
  driftNote: string | null;
}
export interface ShutdownReport {
  clean: boolean;
  enginePid: number;
  revertedActions: number;
  shutdownMs: number;
  message: string;
}

export type RpcRequest =
  | { kind: "authenticate"; sessionNonce: string; clientVersion: string }
  | { kind: "ping" }
  | { kind: "getSnapshot" }
  | { kind: "setEcoQos"; target: ProcessKey; enabled: boolean }
  | { kind: "listJournal"; limit: number }
  | { kind: "rollbackAction"; journalId: string; forceOnDrift: boolean }
  | { kind: "shutdown"; revertSessionEcoQos: boolean }
  | { kind: "resolveIp"; ip: string }
  | { kind: "suspendProcess"; target: ProcessKey; suspended: boolean }
  | { kind: "killProcess"; target: ProcessKey; killTree: boolean }
  | { kind: "setGamingPosture"; enabled: boolean };

export type RpcErrorCode =
  | "unauthorized"
  | "protectedTargetDenied"
  | "identityMismatch"
  | "driftDetected"
  | "invalidRequest"
  | "notFound"
  | "internal";
export interface RpcError {
  code: RpcErrorCode;
  message: string;
}
export type RpcResponse =
  | { kind: "authenticated" }
  | { kind: "pong" }
  | { kind: "snapshot"; data: TelemetrySnapshot }
  | { kind: "ecoQosUpdated"; data: ActionJournalEntry }
  | { kind: "journal"; data: ActionJournalEntry[] }
  | { kind: "actionRolledBack"; data: ActionJournalEntry }
  | { kind: "shutdown"; data: ShutdownReport }
  | { kind: "ipResolved"; data: EndpointResolution }
  | { kind: "actionApplied"; data: ActionJournalEntry }
  | { kind: "postureUpdated"; data: PostureReport }
  | { kind: "error"; data: RpcError };
