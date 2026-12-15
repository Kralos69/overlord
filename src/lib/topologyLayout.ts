import type {
  PolicyOwner,
  ProcessSnapshot,
  SocketSnapshot,
  TelemetrySnapshot,
} from "../types/protocol";

export type EndpointScope = "wan" | "tailscale" | "lan" | "loopback" | "listen";
export type ProcessHaloKind = "selected" | "protected" | "eco" | "network" | "idle";

export const MAX_VISIBLE_PROCESSES = 24;
export const MAX_ENDPOINTS_PER_PROCESS = 6;

/** Screen-space safe area reserved for the top HUD, bottom strip, and side labels. */
export const TOPOLOGY_SAFE_INSETS = {
  top: 76,
  bottom: 68,
  left: 44,
  right: 210,
} as const;

export const HOST_NODE_ID = "host:core";
export const PROCESS_ID_PREFIX = "proc:";
export const ENDPOINT_ID_PREFIX = "ep:";
export const CLUSTER_ID_PREFIX = "cluster:";

export const TOPOLOGY_COLORS = {
  bg: "#07080A",
  surface: "#0D0F12",
  selected: "#FF5500",
  protected: "#F59E0B",
  eco: "#10B981",
  network: "#06B6D4",
  wan: "#22D3EE",
  tailscale: "#A78BFA",
  lan: "#10B981",
  loopback: "#71717A",
  listen: "#F59E0B",
  cluster: "#94A3B8",
  idle: "#64748B",
  host: "#22D3EE",
} as const;

export type ProviderTone =
  | "cloudflare"
  | "discord"
  | "steam"
  | "tailscale"
  | "google"
  | "riot"
  | "lan"
  | "loopback"
  | "external"
  | "default";

/** Heuristic visual tone for a resolved provider / heuristic group label. */
export function providerTone(group: string | null | undefined): ProviderTone {
  const g = (group ?? "").toLowerCase();
  if (g.includes("cloudflare")) return "cloudflare";
  if (g.includes("discord")) return "discord";
  if (g.includes("steam") || g.includes("valve")) return "steam";
  if (g.includes("tailscale")) return "tailscale";
  if (g.includes("google")) return "google";
  if (g.includes("riot")) return "riot";
  if (g.includes("loopback") || g.includes("localhost")) return "loopback";
  if (g.includes("lan") || g.includes("local network") || g.includes("private")) return "lan";
  if (g.includes("wan") || g.includes("external")) return "external";
  return "default";
}

/** Compact provider badge so endpoint labels do not repeat verbose provider names. */
export function compactProviderLabel(group: string | null | undefined): string | null {
  const g = (group ?? "").trim();
  if (!g) return null;
  const lower = g.toLowerCase();
  if (lower.includes("cloudflare")) return "CF";
  if (lower.includes("discord")) return "Discord";
  if (lower.includes("steam") || lower.includes("valve")) return "Steam";
  if (lower.includes("tailscale")) return "TS";
  if (lower.includes("google")) return "Google";
  if (lower.includes("riot")) return "Riot";
  if (lower.includes("loopback") || lower.includes("localhost")) return "Loop";
  if (lower.includes("lan") || lower.includes("local network") || lower.includes("private")) {
    return "LAN";
  }
  if (lower.includes("wan") || lower.includes("external")) return "WAN";
  const cleaned = g.replace(/[^A-Za-z0-9]+/g, " ").trim();
  if (!cleaned) return null;
  return cleaned.length <= 8 ? cleaned : cleaned.slice(0, 7);
}

export interface ScopeMeta {
  label: string;
  shortLabel: string;
  color: string;
}

export const SCOPE_META: Record<EndpointScope, ScopeMeta> = {
  wan: { label: "WAN / EXTERNAL", shortLabel: "WAN", color: TOPOLOGY_COLORS.wan },
  tailscale: { label: "TAILSCALE MESH", shortLabel: "TAILSCALE", color: TOPOLOGY_COLORS.tailscale },
  lan: { label: "LAN", shortLabel: "LAN", color: TOPOLOGY_COLORS.lan },
  loopback: { label: "LOOPBACK", shortLabel: "LOOPBACK", color: TOPOLOGY_COLORS.loopback },
  listen: { label: "LISTENING", shortLabel: "LISTEN", color: TOPOLOGY_COLORS.listen },
};

export const PROCESS_HALO_META: Record<ProcessHaloKind, { color: string; label: string }> = {
  selected: { color: TOPOLOGY_COLORS.selected, label: "SELECTED PROCESS" },
  protected: { color: TOPOLOGY_COLORS.protected, label: "PROTECTED TARGET" },
  eco: { color: TOPOLOGY_COLORS.eco, label: "ECOQOS ENABLED" },
  network: { color: TOPOLOGY_COLORS.network, label: "ACTIVE EXTERNAL NETWORK" },
  idle: { color: TOPOLOGY_COLORS.idle, label: "IDLE" },
};

const SCOPE_RANK: Record<EndpointScope, number> = {
  wan: 0,
  tailscale: 1,
  lan: 2,
  listen: 3,
  loopback: 4,
};

export interface TopologyFilters {
  establishedOnly: boolean;
  externalOnly: boolean;
  showLoopback: boolean;
  showListeners: boolean;
  search: string;
}

export const DEFAULT_TOPOLOGY_FILTERS: TopologyFilters = {
  establishedOnly: false,
  externalOnly: false,
  showLoopback: false,
  showListeners: true,
  search: "",
};

export interface HostSummary {
  cpuPercent: number;
  memoryUsedBytes: number;
  memoryTotalBytes: number;
  gpuName: string | null;
  gpuTempC: number | null;
  gpuUtilPct: number | null;
  policyOwner: PolicyOwner;
  protectedTargetCount: number;
  enginePid: number;
  elevated: boolean;
  connectedProcesses: number;
}

export interface TopologyNodeBase {
  id: string;
  kind: "host" | "process" | "endpoint" | "cluster";
  tier: 0 | 1 | 2;
  x: number;
  y: number;
  radius: number;
  label: string;
  sublabel: string;
  color: string;
}

export interface HostNode extends TopologyNodeBase {
  kind: "host";
  tier: 0;
  summary: HostSummary;
}

export interface ProcessNode extends TopologyNodeBase {
  kind: "process";
  tier: 1;
  process: ProcessSnapshot;
  processKey: string;
  sockets: SocketSnapshot[];
  haloKinds: ProcessHaloKind[];
  haloColor: string;
  haloLabel: string;
  hasExternal: boolean;
  isProtected: boolean;
  isSelected: boolean;
  endpointIds: string[];
}

export interface EndpointNode extends TopologyNodeBase {
  kind: "endpoint";
  tier: 2;
  scope: EndpointScope;
  address: string;
  port: number;
  hostname: string | null;
  providerGroup: string | null;
  protocols: string[];
  states: string[];
  socketCount: number;
  establishedCount: number;
  processKeys: string[];
  sockets: SocketSnapshot[];
}

export interface HiddenEndpointInfo {
  scope: EndpointScope;
  address: string;
  port: number;
  hostname: string | null;
  providerGroup: string | null;
  socketCount: number;
  protocols: string[];
}

export interface ClusterNode extends TopologyNodeBase {
  kind: "cluster";
  tier: 2;
  processKey: string;
  processName: string;
  hiddenCount: number;
  hidden: HiddenEndpointInfo[];
  sockets: SocketSnapshot[];
}

export type TopologyNode = HostNode | ProcessNode | EndpointNode | ClusterNode;

export type TopologyEdgeKind = "host-process" | "process-endpoint" | "process-cluster";

export interface TopologyEdge {
  id: string;
  from: string;
  to: string;
  kind: TopologyEdgeKind;
  color: string;
  established: boolean;
  socketCount: number;
  scope?: EndpointScope;
}

export interface TopologyStats {
  totalProcesses: number;
  visibleProcesses: number;
  collapsedIdle: number;
  totalSockets: number;
  filteredSockets: number;
  endpointNodes: number;
  clusterNodes: number;
  nodeCount: number;
  arcCount: number;
  establishedArcs: number;
}

export interface GraphBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface TopologyGraph {
  nodes: TopologyNode[];
  edges: TopologyEdge[];
  nodeById: Map<string, TopologyNode>;
  adjacency: Map<string, Set<string>>;
  matches: Set<string>;
  searchActive: boolean;
  stats: TopologyStats;
  bounds: GraphBounds;
}

export const processKeyOf = (p: ProcessSnapshot): string =>
  `${p.key.pid}:${p.key.creationTime100ns}`;

export const processKeyFromParts = (pid: number, creationTime100ns: string): string =>
  `${pid}:${creationTime100ns}`;

export function normalizeAddress(addr: string): string {
  let a = addr.trim().toLowerCase();
  if (a.startsWith("[") && a.endsWith("]")) a = a.slice(1, -1);
  const pct = a.indexOf("%");
  if (pct >= 0) a = a.slice(0, pct);
  if (a.startsWith("::ffff:")) {
    const rest = a.slice(7);
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(rest)) return rest;
  }
  return a;
}

export function isListeningSocket(s: SocketSnapshot): boolean {
  const state = (s.state ?? "").toLowerCase();
  if (state === "listen") return true;
  if (state === "established") return false;
  const remote = normalizeAddress(s.remoteAddr ?? "");
  const hasRemote =
    remote !== "" &&
    remote !== "*" &&
    remote !== "0.0.0.0" &&
    remote !== "::" &&
    s.remotePort != null &&
    s.remotePort !== 0;
  return !hasRemote;
}

export function classifyAddress(addr: string | null): Exclude<EndpointScope, "listen"> {
  if (!addr) return "loopback";
  const a = normalizeAddress(addr);
  if (!a || a === "*") return "wan";
  if (
    a === "::1" ||
    a === "0:0:0:0:0:0:0:1" ||
    a === "localhost" ||
    a.startsWith("127.")
  ) {
    return "loopback";
  }
  if (a.startsWith("fd7a:115c:a1e0:")) return "tailscale";
  const parts = a.split(".");
  if (
    parts.length === 4 &&
    parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
  ) {
    const o1 = Number(parts[0]);
    const o2 = Number(parts[1]);
    if (o1 === 100 && o2 >= 64 && o2 <= 127) return "tailscale";
    if (
      o1 === 10 ||
      (o1 === 172 && o2 >= 16 && o2 <= 31) ||
      (o1 === 192 && o2 === 168) ||
      (o1 === 169 && o2 === 254) ||
      o1 === 0
    ) {
      return "lan";
    }
    if (o1 === 127) return "loopback";
    return "wan";
  }
  if (a === "::" || a === "0:0:0:0:0:0:0:0") return "lan";
  if (a.startsWith("fe80:") || a.startsWith("fc") || a.startsWith("fd")) return "lan";
  return "wan";
}

export function socketScope(s: SocketSnapshot): EndpointScope {
  if (isListeningSocket(s)) return "listen";
  return classifyAddress(s.remoteAddr);
}

const INACTIVE_SOCKET_STATES = new Set([
  "listen",
  "timewait",
  "time_wait",
  "closewait",
  "close_wait",
  "finwait1",
  "finwait2",
  "fin_wait1",
  "fin_wait2",
  "closing",
  "lastack",
  "delete_tcb",
  "closed",
]);

export function isEstablishedSocket(s: SocketSnapshot): boolean {
  const state = (s.state ?? "").toLowerCase();
  if (state === "established") return true;
  if (INACTIVE_SOCKET_STATES.has(state)) return false;
  if (s.protocol === "udp4" || s.protocol === "udp6") {
    const remote = normalizeAddress(s.remoteAddr ?? "");
    return (
      remote !== "" &&
      remote !== "*" &&
      remote !== "0.0.0.0" &&
      remote !== "::" &&
      s.remotePort != null &&
      s.remotePort !== 0
    );
  }
  return false;
}

export function formatAddressPort(address: string, port: number): string {
  const a = address.trim();
  if (a.includes(":") && !a.startsWith("[") && !a.endsWith("]")) {
    return `[${a}]:${port}`;
  }
  return `${a}:${port}`;
}

export function compactAddress(address: string): string {
  if (address.length <= 21) return address;
  return `${address.slice(0, 10)}…${address.slice(-8)}`;
}

function uniqueSorted(values: string[]): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}

function socketPassesFilters(
  s: SocketSnapshot,
  scope: EndpointScope,
  filters: TopologyFilters,
): boolean {
  if (filters.establishedOnly && !isEstablishedSocket(s)) return false;
  if (filters.externalOnly && scope !== "wan" && scope !== "tailscale") return false;
  if (scope === "loopback" && !filters.showLoopback) return false;
  if (scope === "listen" && !filters.showListeners) return false;
  return true;
}

function socketSearchText(s: SocketSnapshot, scope: EndpointScope): string {
  const meta = SCOPE_META[scope];
  const res = s.remoteResolved;
  return `${s.remoteAddr ?? ""}:${s.remotePort ?? ""} ${s.localAddr}:${s.localPort} ${s.protocol} ${s.state ?? ""} ${scope} ${meta.label} ${meta.shortLabel} ${res?.hostname ?? ""} ${res?.providerGroup ?? ""}`.toLowerCase();
}

function endpointMatches(
  scope: EndpointScope,
  address: string,
  port: number,
  protocols: string[],
  states: string[],
  term: string,
  hostname: string | null = null,
  providerGroup: string | null = null,
): boolean {
  const meta = SCOPE_META[scope];
  const haystack = `${address} ${port} ${formatAddressPort(address, port)} ${hostname ?? ""} ${providerGroup ?? ""} ${protocols.join(" ")} ${states.join(" ")} ${scope} ${meta.label} ${meta.shortLabel}`.toLowerCase();
  return haystack.includes(term);
}

function endpointPrimaryLabel(
  scope: EndpointScope,
  address: string,
  port: number,
  hostname: string | null,
  providerGroup: string | null,
  socketCount: number,
): string {
  if (scope === "listen") return `:${port}`;
  // Prefer the distinctive hostname; the provider becomes a compact badge on the
  // secondary line so long provider prefixes no longer truncate the endpoint name.
  if (hostname) return hostname;
  if (providerGroup) return `${compactProviderLabel(providerGroup) ?? providerGroup} (${socketCount})`;
  return `${compactAddress(address)}:${port}`;
}

function endpointSublabel(
  scope: EndpointScope,
  protocols: string[],
  states: string[],
  socketCount: number,
  providerGroup: string | null = null,
): string {
  const meta = SCOPE_META[scope];
  const protoBase = uniqueSorted(protocols.map((p) => p.slice(0, 3).toUpperCase()));
  const parts: string[] = [];
  const providerBadge = compactProviderLabel(providerGroup);
  if (providerBadge) parts.push(providerBadge);
  parts.push(meta.shortLabel);
  if (protoBase.length > 0) parts.push(protoBase.join("/"));
  let stateTag = "";
  if (states.includes("established")) stateTag = "EST";
  else if (scope === "listen") stateTag = "LISTEN";
  else if (states.length > 0) stateTag = states[0].toUpperCase().slice(0, 6);
  if (stateTag) parts.push(stateTag);
  if (socketCount > 1) parts.push(`×${socketCount}`);
  return parts.join(" · ");
}

interface OwnedSocket {
  socket: SocketSnapshot;
  scope: EndpointScope;
  process: ProcessSnapshot;
  processKey: string;
}

interface ProcEndpointGroup {
  aggregateKey: string;
  scope: EndpointScope;
  address: string;
  port: number;
  hostname: string | null;
  providerGroup: string | null;
  sockets: OwnedSocket[];
  establishedCount: number;
}

interface EndpointAggregate {
  key: string;
  scope: EndpointScope;
  address: string;
  port: number;
  hostname: string | null;
  providerGroup: string | null;
  sockets: SocketSnapshot[];
  processKeys: Set<string>;
  establishedCount: number;
}

interface ClusterBuild {
  proc: ProcessSnapshot;
  procKey: string;
  hiddenItems: ProcEndpointGroup[];
  sockets: SocketSnapshot[];
}

function emptyGraph(): TopologyGraph {
  return {
    nodes: [],
    edges: [],
    nodeById: new Map(),
    adjacency: new Map(),
    matches: new Set(),
    searchActive: false,
    stats: {
      totalProcesses: 0,
      visibleProcesses: 0,
      collapsedIdle: 0,
      totalSockets: 0,
      filteredSockets: 0,
      endpointNodes: 0,
      clusterNodes: 0,
      nodeCount: 0,
      arcCount: 0,
      establishedArcs: 0,
    },
    bounds: { minX: -100, minY: -100, maxX: 100, maxY: 100 },
  };
}

export function buildTopologyGraph(
  snapshot: TelemetrySnapshot | null,
  selectedKey: string | null,
  filters: TopologyFilters,
): TopologyGraph {
  if (!snapshot) return emptyGraph();

  const processes = snapshot.processes;
  const byKey = new Map<string, ProcessSnapshot>();
  const byPid = new Map<number, ProcessSnapshot[]>();
  for (const p of processes) {
    byKey.set(processKeyOf(p), p);
    const list = byPid.get(p.key.pid);
    if (list) list.push(p);
    else byPid.set(p.key.pid, [p]);
  }

  const resolveOwner = (
    s: SocketSnapshot,
  ): { proc: ProcessSnapshot; key: string } | null => {
    if (s.owner) {
      const key = processKeyFromParts(s.owner.pid, s.owner.creationTime100ns);
      const p = byKey.get(key);
      if (p) return { proc: p, key };
    }
    const candidates = byPid.get(s.ownerPid);
    if (candidates && candidates.length > 0) {
      const exact = s.owner
        ? candidates.find(
            (p) =>
              p.key.creationTime100ns === s.owner?.creationTime100ns &&
              p.key.pid === s.owner.pid,
          )
        : undefined;
      const proc = exact ?? candidates[0];
      return { proc, key: processKeyOf(proc) };
    }
    return null;
  };

  const term = filters.search.trim().toLowerCase();
  const searchActive = term.length > 0;

  const owned: OwnedSocket[] = [];
  const socketsByProc = new Map<string, OwnedSocket[]>();
  for (const s of snapshot.sockets) {
    const scope = socketScope(s);
    if (!socketPassesFilters(s, scope, filters)) continue;
    const owner = resolveOwner(s);
    if (!owner) continue;
    const entry: OwnedSocket = {
      socket: s,
      scope,
      process: owner.proc,
      processKey: owner.key,
    };
    owned.push(entry);
    const list = socketsByProc.get(owner.key);
    if (list) list.push(entry);
    else socketsByProc.set(owner.key, [entry]);
  }

  const searchMatchedProcKeys = new Set<string>();
  if (searchActive) {
    for (const p of processes) {
      const key = processKeyOf(p);
      const text = `${p.name} ${p.key.pid} ${p.exePath ?? ""}`.toLowerCase();
      if (text.includes(term)) {
        searchMatchedProcKeys.add(key);
        continue;
      }
      const list = socketsByProc.get(key);
      if (list && list.some((o) => socketSearchText(o.socket, o.scope).includes(term))) {
        searchMatchedProcKeys.add(key);
      }
    }
  }

  const processOrder = (a: ProcessSnapshot, b: ProcessSnapshot) =>
    a.name.localeCompare(b.name) ||
    a.key.pid - b.key.pid ||
    a.key.creationTime100ns.localeCompare(b.key.creationTime100ns);

  const ordered: ProcessSnapshot[] = [];
  const seen = new Set<string>();
  const pushProc = (p: ProcessSnapshot | null | undefined) => {
    if (!p) return;
    const key = processKeyOf(p);
    if (seen.has(key)) return;
    seen.add(key);
    ordered.push(p);
  };

  if (selectedKey) pushProc(byKey.get(selectedKey));
  for (const p of processes
    .filter((p) => searchMatchedProcKeys.has(processKeyOf(p)))
    .sort(processOrder)) {
    pushProc(p);
  }

  const activityOf = (key: string) => {
    const list = socketsByProc.get(key) ?? [];
    let established = 0;
    for (const o of list) if (isEstablishedSocket(o.socket)) established++;
    return { established, count: list.length };
  };

  const ownerProcs = [...socketsByProc.keys()]
    .map((key) => byKey.get(key))
    .filter((p): p is ProcessSnapshot => p !== undefined)
    .sort((a, b) => {
      const aa = activityOf(processKeyOf(a));
      const bb = activityOf(processKeyOf(b));
      return (
        bb.established - aa.established ||
        bb.count - aa.count ||
        b.cpuPercent - a.cpuPercent ||
        b.memoryBytes - a.memoryBytes ||
        a.name.localeCompare(b.name) ||
        a.key.pid - b.key.pid
      );
    });
  for (const p of ownerProcs) pushProc(p);

  const byLoad = [...processes].sort(
    (a, b) =>
      b.cpuPercent - a.cpuPercent ||
      b.memoryBytes - a.memoryBytes ||
      a.name.localeCompare(b.name) ||
      a.key.pid - b.key.pid ||
      a.key.creationTime100ns.localeCompare(b.key.creationTime100ns),
  );
  for (const p of byLoad) pushProc(p);

  const visibleRaw = ordered.slice(0, MAX_VISIBLE_PROCESSES);
  const layoutProcs = [...visibleRaw].sort(processOrder);

  const procEndpoints = new Map<
    string,
    { items: ProcEndpointGroup[]; hiddenItems: ProcEndpointGroup[] }
  >();

  for (const p of visibleRaw) {
    const key = processKeyOf(p);
    const list = socketsByProc.get(key) ?? [];
    const groups = new Map<string, ProcEndpointGroup>();
    for (const o of list) {
      const addr =
        o.scope === "listen"
          ? o.socket.localAddr
          : normalizeAddress(o.socket.remoteAddr ?? "");
      const port = o.scope === "listen" ? o.socket.localPort : (o.socket.remotePort ?? 0);
      const resolution = o.scope === "listen" ? null : o.socket.remoteResolved;
      const hostname = resolution?.hostname?.trim() || null;
      const providerGroup = resolution?.providerGroup?.trim() || null;
      // Group resolved outer endpoints cleanly: provider + hostname buckets
      // (e.g. "Discord · gateway.discord.gg", "Cloudflare (8)") instead of
      // rendering every anonymous raw IP:port as its own outer node.
      const aggregateKey =
        hostname && providerGroup
          ? `host|${o.scope}|${providerGroup.toLowerCase()}|${hostname.toLowerCase()}`
          : !hostname && providerGroup
            ? `provider|${o.scope}|${providerGroup.toLowerCase()}`
            : `${o.scope}|${addr}|${port}`;
      let group = groups.get(aggregateKey);
      if (!group) {
        group = {
          aggregateKey,
          scope: o.scope,
          address: addr,
          port,
          hostname,
          providerGroup,
          sockets: [],
          establishedCount: 0,
        };
        groups.set(aggregateKey, group);
      } else {
        if (!group.hostname && hostname) group.hostname = hostname;
        if (!group.providerGroup && providerGroup) group.providerGroup = providerGroup;
      }
      group.sockets.push(o);
      if (isEstablishedSocket(o.socket)) group.establishedCount++;
    }
    const sorted = [...groups.values()].sort((a, b) => {
      const aEst = a.establishedCount > 0 ? 0 : 1;
      const bEst = b.establishedCount > 0 ? 0 : 1;
      return (
        aEst - bEst ||
        SCOPE_RANK[a.scope] - SCOPE_RANK[b.scope] ||
        b.sockets.length - a.sockets.length ||
        a.address.localeCompare(b.address) ||
        a.port - b.port
      );
    });
    const focused =
      key === selectedKey || (searchActive && searchMatchedProcKeys.has(key));
    if (!focused && sorted.length > MAX_ENDPOINTS_PER_PROCESS) {
      procEndpoints.set(key, {
        items: sorted.slice(0, MAX_ENDPOINTS_PER_PROCESS),
        hiddenItems: sorted.slice(MAX_ENDPOINTS_PER_PROCESS),
      });
    } else {
      procEndpoints.set(key, { items: sorted, hiddenItems: [] });
    }
  }

  const endpointMap = new Map<string, EndpointAggregate>();
  for (const p of visibleRaw) {
    const key = processKeyOf(p);
    const kept = procEndpoints.get(key);
    if (!kept) continue;
    for (const item of kept.items) {
      let agg = endpointMap.get(item.aggregateKey);
      if (!agg) {
        agg = {
          key: item.aggregateKey,
          scope: item.scope,
          address: item.address,
          port: item.port,
          hostname: item.hostname,
          providerGroup: item.providerGroup,
          sockets: [],
          processKeys: new Set(),
          establishedCount: 0,
        };
        endpointMap.set(item.aggregateKey, agg);
      } else {
        if (!agg.hostname && item.hostname) agg.hostname = item.hostname;
        if (!agg.providerGroup && item.providerGroup) agg.providerGroup = item.providerGroup;
      }
      agg.processKeys.add(key);
      agg.establishedCount += item.establishedCount;
      for (const o of item.sockets) agg.sockets.push(o.socket);
    }
  }

  const clusters: ClusterBuild[] = [];
  for (const p of visibleRaw) {
    const key = processKeyOf(p);
    const kept = procEndpoints.get(key);
    if (!kept || kept.hiddenItems.length === 0) continue;
    const sockets: SocketSnapshot[] = [];
    for (const item of kept.hiddenItems) {
      for (const o of item.sockets) sockets.push(o.socket);
    }
    clusters.push({
      proc: p,
      procKey: key,
      hiddenItems: kept.hiddenItems,
      sockets,
    });
  }
  clusters.sort((a, b) => processOrder(a.proc, b.proc));

  const endpointAggs = [...endpointMap.values()].sort(
    (a, b) =>
      SCOPE_RANK[a.scope] - SCOPE_RANK[b.scope] ||
      a.address.localeCompare(b.address) ||
      a.port - b.port,
  );

  const nodes: TopologyNode[] = [];
  const processNodes = new Map<string, ProcessNode>();

  const hostSummary: HostSummary = {
    cpuPercent: snapshot.cpuTotalPercent,
    memoryUsedBytes: snapshot.memoryUsedBytes,
    memoryTotalBytes: snapshot.memoryTotalBytes,
    gpuName: snapshot.gpu.available ? snapshot.gpu.name : null,
    gpuTempC: snapshot.gpu.temperatureC,
    gpuUtilPct: snapshot.gpu.utilizationGpuPct,
    policyOwner: snapshot.health.policyOwner,
    protectedTargetCount: snapshot.health.protectedTargetCount,
    enginePid: snapshot.health.enginePid,
    elevated: snapshot.health.elevated,
    connectedProcesses: visibleRaw.length,
  };

  const hostNode: HostNode = {
    id: HOST_NODE_ID,
    kind: "host",
    tier: 0,
    x: 0,
    y: 0,
    radius: 34,
    label: "THIS PC",
    sublabel: `${snapshot.cpuTotalPercent.toFixed(1)}% CPU · ${(snapshot.memoryUsedBytes / 1073741824).toFixed(1)} GB RAM`,
    color: TOPOLOGY_COLORS.host,
    summary: hostSummary,
  };
  nodes.push(hostNode);

  const procCount = layoutProcs.length;
  const procGap =
    procCount <= 1 ? 0 : Math.max(40, Math.min(74, 760 / (procCount - 1)));
  const procSpan = procGap * Math.max(0, procCount - 1);

  layoutProcs.forEach((p, i) => {
    const key = processKeyOf(p);
    const t = procCount <= 1 ? 0 : (i / (procCount - 1)) * 2 - 1;
    const x = 430 + 64 * (1 - t * t);
    const y = procCount <= 1 ? 0 : -procSpan / 2 + i * procGap;
    const list = socketsByProc.get(key) ?? [];
    const isSelected = key === selectedKey;
    const isProtected = p.protection.status === "protected";
    const hasExternal = list.some(
      (o) => o.scope === "wan" || o.scope === "tailscale" || o.scope === "lan",
    );
    const haloKinds: ProcessHaloKind[] = [];
    if (isSelected) haloKinds.push("selected");
    if (isProtected) haloKinds.push("protected");
    if (p.ecoQos === "eco") haloKinds.push("eco");
    if (hasExternal) haloKinds.push("network");
    if (haloKinds.length === 0) haloKinds.push("idle");
    const ringKind: ProcessHaloKind = isProtected
      ? "protected"
      : p.ecoQos === "eco"
        ? "eco"
        : hasExternal
          ? "network"
          : isSelected
            ? "selected"
            : "idle";
    const haloColor = PROCESS_HALO_META[ringKind].color;
    const haloLabel = haloKinds.map((k) => PROCESS_HALO_META[k].label).join(" · ");
    const radius =
      13 + Math.min(6, Math.sqrt(Math.max(0, p.cpuPercent)) * 0.66) + (isSelected ? 1.2 : 0);
    const kept = procEndpoints.get(key);
    const endpointIds = (kept?.items ?? []).map(
      (item) => `${ENDPOINT_ID_PREFIX}${item.aggregateKey}`,
    );
    if (kept && kept.hiddenItems.length > 0) {
      endpointIds.push(`${CLUSTER_ID_PREFIX}${key}`);
    }
    const node: ProcessNode = {
      id: `${PROCESS_ID_PREFIX}${key}`,
      kind: "process",
      tier: 1,
      x,
      y,
      radius,
      label: p.name,
      sublabel: `PID ${p.key.pid} · ${p.cpuPercent.toFixed(1)}%`,
      color: haloColor,
      process: p,
      processKey: key,
      sockets: list.map((o) => o.socket),
      haloKinds,
      haloColor,
      haloLabel,
      hasExternal,
      isProtected,
      isSelected,
      endpointIds,
    };
    processNodes.set(key, node);
    nodes.push(node);
  });

  const totalTier2 = endpointAggs.length + clusters.length;
  const epGap =
    totalTier2 <= 1 ? 0 : Math.max(30, Math.min(54, 840 / (totalTier2 - 1)));
  const epSpan = epGap * Math.max(0, totalTier2 - 1);
  const scopeXOffset: Record<EndpointScope | "cluster", number> = {
    wan: 44,
    tailscale: 24,
    lan: 8,
    listen: 18,
    loopback: -14,
    cluster: 56,
  };
  let tier2Index = 0;

  for (const agg of endpointAggs) {
    const i = tier2Index++;
    const t = totalTier2 <= 1 ? 0 : (i / (totalTier2 - 1)) * 2 - 1;
    const x = 920 + scopeXOffset[agg.scope] + 66 * (1 - t * t);
    const y = totalTier2 <= 1 ? 0 : -epSpan / 2 + i * epGap;
    const socketCount = agg.sockets.length;
    const protocols = uniqueSorted(agg.sockets.map((s) => s.protocol));
    const states = uniqueSorted(
      agg.sockets.map((s) => (s.state ?? "").toLowerCase()).filter((s) => s.length > 0),
    );
    const meta = SCOPE_META[agg.scope];
    const radius =
      9 +
      Math.min(4, Math.log2(socketCount + 1) * 1.35) +
      (agg.establishedCount > 0 ? 0.8 : 0);
    const node: EndpointNode = {
      id: `${ENDPOINT_ID_PREFIX}${agg.key}`,
      kind: "endpoint",
      tier: 2,
      x,
      y,
      radius,
      label: endpointPrimaryLabel(
        agg.scope,
        agg.address,
        agg.port,
        agg.hostname,
        agg.providerGroup,
        socketCount,
      ),
      sublabel: endpointSublabel(
        agg.scope,
        protocols,
        states,
        socketCount,
        agg.providerGroup,
      ),
      color: meta.color,
      scope: agg.scope,
      address: agg.address,
      port: agg.port,
      hostname: agg.hostname,
      providerGroup: agg.providerGroup,
      protocols,
      states,
      socketCount,
      establishedCount: agg.establishedCount,
      processKeys: [...agg.processKeys],
      sockets: agg.sockets,
    };
    nodes.push(node);
  }

  for (const cluster of clusters) {
    const i = tier2Index++;
    const t = totalTier2 <= 1 ? 0 : (i / (totalTier2 - 1)) * 2 - 1;
    const x = 920 + scopeXOffset.cluster + 66 * (1 - t * t);
    const y = totalTier2 <= 1 ? 0 : -epSpan / 2 + i * epGap;
    const hidden: HiddenEndpointInfo[] = cluster.hiddenItems.map((item) => ({
      scope: item.scope,
      address: item.address,
      port: item.port,
      hostname: item.hostname,
      providerGroup: item.providerGroup,
      socketCount: item.sockets.length,
      protocols: uniqueSorted(item.sockets.map((o) => o.socket.protocol)),
    }));
    const node: ClusterNode = {
      id: `${CLUSTER_ID_PREFIX}${cluster.procKey}`,
      kind: "cluster",
      tier: 2,
      x,
      y,
      radius: 12,
      label: `+${hidden.length} more`,
      sublabel: `${hidden.length} ENDPOINT${hidden.length === 1 ? "" : "S"} COLLAPSED`,
      color: TOPOLOGY_COLORS.cluster,
      processKey: cluster.procKey,
      processName: cluster.proc.name,
      hiddenCount: hidden.length,
      hidden,
      sockets: cluster.sockets,
    };
    nodes.push(node);
  }

  const edges: TopologyEdge[] = [];
  for (const p of visibleRaw) {
    const key = processKeyOf(p);
    const pnode = processNodes.get(key);
    if (!pnode) continue;
    edges.push({
      id: `edge:${HOST_NODE_ID}:${pnode.id}`,
      from: HOST_NODE_ID,
      to: pnode.id,
      kind: "host-process",
      color: pnode.isSelected ? TOPOLOGY_COLORS.selected : pnode.haloColor,
      established: false,
      socketCount: 0,
    });
    const kept = procEndpoints.get(key);
    if (!kept) continue;
    for (const item of kept.items) {
      const epId = `${ENDPOINT_ID_PREFIX}${item.aggregateKey}`;
      edges.push({
        id: `edge:${pnode.id}:${epId}`,
        from: pnode.id,
        to: epId,
        kind: "process-endpoint",
        color: SCOPE_META[item.scope].color,
        established: item.establishedCount > 0,
        socketCount: item.sockets.length,
        scope: item.scope,
      });
    }
    if (kept.hiddenItems.length > 0) {
      const clusterId = `${CLUSTER_ID_PREFIX}${key}`;
      edges.push({
        id: `edge:${pnode.id}:${clusterId}`,
        from: pnode.id,
        to: clusterId,
        kind: "process-cluster",
        color: TOPOLOGY_COLORS.cluster,
        established: false,
        socketCount: kept.hiddenItems.reduce((sum, item) => sum + item.sockets.length, 0),
      });
    }
  }

  const nodeById = new Map<string, TopologyNode>();
  for (const node of nodes) nodeById.set(node.id, node);

  const adjacency = new Map<string, Set<string>>();
  for (const edge of edges) {
    let fromSet = adjacency.get(edge.from);
    if (!fromSet) {
      fromSet = new Set();
      adjacency.set(edge.from, fromSet);
    }
    fromSet.add(edge.to);
    let toSet = adjacency.get(edge.to);
    if (!toSet) {
      toSet = new Set();
      adjacency.set(edge.to, toSet);
    }
    toSet.add(edge.from);
  }

  const matches = new Set<string>();
  if (searchActive) {
    for (const node of nodes) {
      if (node.kind === "process") {
        if (searchMatchedProcKeys.has(node.processKey)) matches.add(node.id);
      } else if (node.kind === "endpoint") {
        if (
          endpointMatches(
            node.scope,
            node.address,
            node.port,
            node.protocols,
            node.states,
            term,
            node.hostname,
            node.providerGroup,
          )
        ) {
          matches.add(node.id);
        }
      } else if (node.kind === "cluster") {
        const procMatch = searchMatchedProcKeys.has(node.processKey);
        const hiddenMatch = node.hidden.some((h) =>
          endpointMatches(
            h.scope,
            h.address,
            h.port,
            h.protocols,
            [],
            term,
            h.hostname,
            h.providerGroup,
          ),
        );
        if (procMatch || hiddenMatch) matches.add(node.id);
      }
    }
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const node of nodes) {
    const leftPad =
      node.kind === "process" ? 150 : node.kind === "host" ? 110 : node.radius + 14;
    // Right-side labels live in the screen-space rightInset reserved by
    // TOPOLOGY_SAFE_INSETS, so world bounds only need room for the node marker.
    const rightPad =
      node.kind === "endpoint" || node.kind === "cluster"
        ? node.radius + 18
        : node.kind === "host"
          ? 110
          : 18;
    const topPad = node.kind === "host" ? 48 : node.radius + 14;
    const bottomPad = node.kind === "host" ? 118 : node.radius + 20;
    minX = Math.min(minX, node.x - leftPad);
    maxX = Math.max(maxX, node.x + rightPad);
    minY = Math.min(minY, node.y - topPad);
    maxY = Math.max(maxY, node.y + bottomPad);
  }
  if (!Number.isFinite(minX)) {
    minX = -100;
    minY = -100;
    maxX = 100;
    maxY = 100;
  }

  const stats: TopologyStats = {
    totalProcesses: processes.length,
    visibleProcesses: visibleRaw.length,
    collapsedIdle: Math.max(0, processes.length - visibleRaw.length),
    totalSockets: snapshot.sockets.length,
    filteredSockets: owned.length,
    endpointNodes: endpointAggs.length,
    clusterNodes: clusters.length,
    nodeCount: nodes.length,
    arcCount: edges.length,
    establishedArcs: edges.filter((e) => e.established).length,
  };

  return {
    nodes,
    edges,
    nodeById,
    adjacency,
    matches,
    searchActive,
    stats,
    bounds: { minX, minY, maxX, maxY },
  };
}
