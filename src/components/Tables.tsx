import { useVirtualizer } from "@tanstack/react-virtual";
import { ChevronDown, Layers, Lock, Network, Search, ShieldCheck, Zap } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { processKey } from "../hooks/useTelemetry";
import { parseUiError, resolveIp } from "../lib/ipc";
import { formatCreationTime, type CreationTimeMode } from "../lib/timeFormat";
import { classifyAddress, providerTone } from "../lib/topologyLayout";
import type { EndpointResolution, ProcessSnapshot, SocketSnapshot } from "../types/protocol";
import { SegMeter } from "./TelemetryStrip";

type ProcessSortKey =
  | "name"
  | "pid"
  | "cpuPercent"
  | "memoryBytes"
  | "threadCount"
  | "ecoQos"
  | "protection";
type SortDir = "asc" | "desc";

const PROCESS_FILTERS = ["All", "Active Net", "Eco", "Protected", "Elevated"] as const;
type ProcessFilter = (typeof PROCESS_FILTERS)[number];

const CPU_SWAP_THRESHOLD = 0.5;
const ECO_RANK: Record<ProcessSnapshot["ecoQos"], number> = { unknown: 0, normal: 1, eco: 2 };

const gb = (n: number) => (n / 1073741824).toFixed(1) + " GB";
const protectionRank = (p: ProcessSnapshot) => (p.protection.status === "protected" ? 1 : 0);
const protectionReason = (p: ProcessSnapshot) =>
  p.protection.status === "protected" ? p.protection.reason : "";
const defaultSortDir = (key: ProcessSortKey): SortDir =>
  key === "cpuPercent" || key === "memoryBytes" || key === "threadCount" ? "desc" : "asc";
const isTypingTarget = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT" ||
    target.isContentEditable);

// Deterministic tie-break shared by every sort: memory desc, name asc, pid asc, creation time asc.
const tieBreak = (a: ProcessSnapshot, b: ProcessSnapshot) =>
  b.memoryBytes - a.memoryBytes ||
  a.name.localeCompare(b.name) ||
  a.key.pid - b.key.pid ||
  a.key.creationTime100ns.localeCompare(b.key.creationTime100ns);

function compareProcesses(a: ProcessSnapshot, b: ProcessSnapshot, key: ProcessSortKey, dir: SortDir) {
  if (key === "cpuPercent") {
    const diff = b.cpuPercent - a.cpuPercent;
    // Ignore sub-0.5% CPU jitter; fall back to deterministic tie-breaking inside the band.
    if (Math.abs(diff) >= CPU_SWAP_THRESHOLD) return dir === "desc" ? diff : -diff;
    return tieBreak(a, b);
  }
  let cmp = 0;
  switch (key) {
    case "name":
      cmp = a.name.localeCompare(b.name);
      break;
    case "pid":
      cmp = a.key.pid - b.key.pid || a.key.creationTime100ns.localeCompare(b.key.creationTime100ns);
      break;
    case "memoryBytes":
      cmp = a.memoryBytes - b.memoryBytes;
      break;
    case "threadCount":
      cmp = a.threadCount - b.threadCount;
      break;
    case "ecoQos":
      cmp = ECO_RANK[a.ecoQos] - ECO_RANK[b.ecoQos];
      break;
    case "protection":
      cmp = protectionRank(a) - protectionRank(b) || protectionReason(a).localeCompare(protectionReason(b));
      break;
    default:
      break;
  }
  if (cmp !== 0) return dir === "desc" ? -cmp : cmp;
  return tieBreak(a, b);
}

function applyOrderedKeys(sorted: ProcessSnapshot[], order: string[] | null): ProcessSnapshot[] {
  if (!order) return sorted;
  const byKey = new Map(sorted.map((p) => [processKey(p.key.pid, p.key.creationTime100ns), p]));
  const result: ProcessSnapshot[] = [];
  for (const key of order) {
    const p = byKey.get(key);
    if (p) {
      result.push(p);
      byKey.delete(key);
    }
  }
  // Newly spawned processes enter below the locked rows in the current sorted order.
  if (byKey.size) {
    for (const p of sorted) {
      if (byKey.delete(processKey(p.key.pid, p.key.creationTime100ns))) result.push(p);
    }
  }
  return result;
}

const PROCESS_COLUMNS: [string, ProcessSortKey][] = [
  ["NAME", "name"],
  ["PID", "pid"],
  ["CPU %", "cpuPercent"],
  ["MEMORY", "memoryBytes"],
  ["THREADS", "threadCount"],
  ["ECOQOS", "ecoQos"],
  ["PROTECTION", "protection"],
];

export function ProcessTable({
  items,
  sockets,
  selected,
  onSelect,
  onToggle,
  busy,
  creationTimeMode,
  uiScale,
}: {
  items: ProcessSnapshot[];
  sockets: SocketSnapshot[];
  selected: ProcessSnapshot | null;
  onSelect: (p: ProcessSnapshot) => void;
  onToggle: (p: ProcessSnapshot) => void;
  busy: string | null;
  creationTimeMode: CreationTimeMode;
  uiScale: number;
}) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<ProcessFilter>("All");
  const [sort, setSort] = useState<ProcessSortKey>("memoryBytes");
  const [dir, setDir] = useState<SortDir>("desc");
  const [manualFrozen, setManualFrozen] = useState(false);
  const [manualOrder, setManualOrder] = useState<string[] | null>(null);
  const [hovering, setHovering] = useState(false);
  const [hoverOrder, setHoverOrder] = useState<string[] | null>(null);
  const parent = useRef<HTMLDivElement>(null);
  const manualFrozenRef = useRef(false);
  const rowsRef = useRef<ProcessSnapshot[]>([]);

  const socketCounts = useMemo(() => {
    const counts = new Map<number, number>();
    for (const s of sockets) {
      const pid = s.owner?.pid ?? s.ownerPid;
      if (pid > 0) counts.set(pid, (counts.get(pid) ?? 0) + 1);
    }
    return counts;
  }, [sockets]);
  const activeNetPids = useMemo(() => new Set<number>(socketCounts.keys()), [socketCounts]);

  const filterCounts = useMemo<Record<ProcessFilter, number>>(
    () => ({
      All: items.length,
      "Active Net": items.filter((p) => activeNetPids.has(p.key.pid)).length,
      Eco: items.filter((p) => p.ecoQos === "eco").length,
      Protected: items.filter((p) => p.protection.status === "protected").length,
      Elevated: items.filter((p) => p.isElevated === true).length,
    }),
    [items, activeNetPids],
  );

  const sortedRows = useMemo(() => {
    const term = query.trim().toLowerCase();
    return items
      .filter((p) => `${p.name} ${p.key.pid} ${p.exePath ?? ""}`.toLowerCase().includes(term))
      .filter((p) => {
        switch (filter) {
          case "All":
            return true;
          case "Active Net":
            return activeNetPids.has(p.key.pid);
          case "Eco":
            return p.ecoQos === "eco";
          case "Protected":
            return p.protection.status === "protected";
          case "Elevated":
            return p.isElevated === true;
          default:
            return true;
        }
      })
      .sort((a, b) => compareProcesses(a, b, sort, dir));
  }, [items, query, filter, sort, dir, activeNetPids]);

  const lockedOrder =
    manualFrozen && manualOrder !== null
      ? manualOrder
      : hovering && hoverOrder !== null
        ? hoverOrder
        : null;
  const rows = useMemo(() => applyOrderedKeys(sortedRows, lockedOrder), [sortedRows, lockedOrder]);
  rowsRef.current = rows;

  const toggleFreeze = useCallback(() => {
    const next = !manualFrozenRef.current;
    manualFrozenRef.current = next;
    setManualFrozen(next);
    setManualOrder(next ? rowsRef.current.map((p) => processKey(p.key.pid, p.key.creationTime100ns)) : null);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key.toLowerCase() !== "f") return;
      if (isTypingTarget(e.target)) return;
      if (document.querySelector(".modal-backdrop")) return;
      e.preventDefault();
      toggleFreeze();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggleFreeze]);

  const handleSort = (key: ProcessSortKey) => {
    if (sort === key) {
      setDir((d) => (d === "desc" ? "asc" : "desc"));
    } else {
      setSort(key);
      setDir(defaultSortDir(key));
    }
  };

  const handleMouseEnter = () => {
    setHoverOrder(rowsRef.current.map((p) => processKey(p.key.pid, p.key.creationTime100ns)));
    setHovering(true);
  };
  const handleMouseLeave = () => {
    setHovering(false);
    setHoverOrder(null);
  };

  const v = useVirtualizer({
    count: rows.length,
    getScrollElement: () => parent.current,
    estimateSize: () => (58 * uiScale) / 110,
    overscan: 10,
  });

  const selectedKey = selected
    ? processKey(selected.key.pid, selected.key.creationTime100ns)
    : null;

  // Arrow keys step through the visible order and drive the Inspector live.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      if (isTypingTarget(e.target)) return;
      if (document.querySelector(".modal-backdrop")) return;
      const list = rowsRef.current;
      if (!list.length) return;
      e.preventDefault();
      const current = selectedKey
        ? list.findIndex((p) => processKey(p.key.pid, p.key.creationTime100ns) === selectedKey)
        : -1;
      const nextIndex =
        current === -1
          ? e.key === "ArrowDown"
            ? 0
            : list.length - 1
          : Math.min(
              list.length - 1,
              Math.max(0, current + (e.key === "ArrowDown" ? 1 : -1)),
            );
      onSelect(list[nextIndex]);
      v.scrollToIndex(nextIndex, { align: "auto" });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selectedKey, onSelect, v]);

  return (
    <section className="pane table-pane">
      <div className="pane-head">
        <div>
          <div className="eyebrow">
            LIVE INVENTORY <i className="live-dot" />
          </div>
          <h2>
            Processes <small>{rows.length}</small>
          </h2>
        </div>
        <div className="searchbox">
          <Search size={14} />
          <input
            aria-label="Filter processes"
            placeholder="Filter by name or PID"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <kbd>/</kbd>
        </div>
      </div>
      <div className="filters">
        <div className="filter-group">
          {PROCESS_FILTERS.map((f) => (
            <button
              key={f}
              type="button"
              className={filter === f ? "filter active" : "filter"}
              onClick={() => setFilter(f)}
            >
              {f}
              <span className={`filter-count ${f === "Active Net" ? "cyan" : ""}`}>
                {filterCounts[f]}
              </span>
            </button>
          ))}
        </div>
        <button
          type="button"
          className={manualFrozen ? "freeze-pill frozen" : "freeze-pill"}
          aria-pressed={manualFrozen}
          onClick={toggleFreeze}
          title="Freeze row order (F)"
        >
          <Lock size={11} />
          {manualFrozen ? "FROZEN" : "FREEZE ORDER"}
          <kbd>F</kbd>
        </button>
      </div>
      <div className="column-head">
        {PROCESS_COLUMNS.map(([name, key]) => (
          <button
            key={name}
            type="button"
            onClick={() => handleSort(key)}
            title={`Sort by ${name.toLowerCase()}`}
          >
            {name}
            {sort === key ? <span>{dir === "desc" ? " ↓" : " ↑"}</span> : null}
          </button>
        ))}
      </div>
      <div
        ref={parent}
        className="virtual-scroll process-scroll"
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
      >
        <div style={{ height: v.getTotalSize(), position: "relative" }}>
          {v.getVirtualItems().map((x) => {
            const p = rows[x.index];
            const locked = p.protection.status === "protected";
            const isSelected =
              selectedKey !== null &&
              selectedKey === processKey(p.key.pid, p.key.creationTime100ns);
            const socketCount = socketCounts.get(p.key.pid) ?? 0;
            const memRatio = Math.min(1, p.memoryBytes / 1073741824);
            const cpuTone =
              p.cpuPercent >= 90 ? "orange" : p.cpuPercent >= 72 ? "amber" : "cpu";
            const memTone = memRatio >= 0.9 ? "amber" : "mem";
            return (
              <div
                key={`${p.key.pid}:${p.key.creationTime100ns}`}
                className={`process-row ${isSelected ? "selected" : ""}`}
                style={{ transform: `translateY(${x.start}px)` }}
                onClick={() => onSelect(p)}
              >
                <div
                  className="process-name"
                  title={`${p.name} · PID ${p.key.pid} · Created ${formatCreationTime(
                    p.key.creationTime100ns,
                    creationTimeMode,
                  )}`}
                >
                  <span className="app-icon">{p.name.slice(0, 1).toUpperCase()}</span>
                  <div className="truncate">
                    <div className="process-title">
                      <strong>{p.name}</strong>
                      {p.suspended && (
                        <span className="badge suspended" title="Process is suspended">
                          SUSPENDED
                        </span>
                      )}
                      {socketCount > 0 && (
                        <span
                          className="socket-badge"
                          title={`${socketCount} open socket${socketCount === 1 ? "" : "s"}`}
                        >
                          <Network size={9} />
                          {socketCount}
                        </span>
                      )}
                    </div>
                    <small>{p.exePath?.split("\\").at(-1) ?? "Executable path unavailable"}</small>
                  </div>
                </div>
                <span className="mono pid-cell">{p.key.pid}</span>
                <div className="metric">
                  <span className="mono metric-value">{p.cpuPercent.toFixed(1)}</span>
                  <SegMeter value={p.cpuPercent} max={100} segments={10} tone={cpuTone} />
                </div>
                <div className="metric">
                  <span className="mono metric-value">{gb(p.memoryBytes)}</span>
                  <SegMeter value={p.memoryBytes} max={1073741824} segments={10} tone={memTone} />
                </div>
                <span className="mono">{p.threadCount}</span>
                <button
                  className={`eco-pill ${p.ecoQos === "eco" ? "on" : ""}`}
                  disabled={locked || busy === String(p.key.pid)}
                  aria-pressed={p.ecoQos === "eco"}
                  title={
                    locked && p.protection.status === "protected"
                      ? `Observation-only: ${p.protection.reason}`
                      : "Toggle EcoQoS"
                  }
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggle(p);
                  }}
                >
                  <Zap size={10} />
                  {p.ecoQos === "eco" ? "ECO" : "STD"}
                </button>
                <span
                  className={locked ? "badge observe" : "badge std"}
                  title={
                    locked && p.protection.status === "protected"
                      ? `Protected: ${p.protection.reason}`
                      : "Standard target"
                  }
                >
                  <ShieldCheck size={11} />
                  {locked ? "OBSERVE" : "STD"}
                </span>
              </div>
            );
          })}
        </div>
        {!rows.length && <div className="empty">No matching processes</div>}
      </div>
      <div className="table-foot">
        <span className="table-foot-status">
          <span>VIRTUALIZED VIEW</span>
          {manualFrozen && (
            <b className="order-badge frozen">
              <Lock size={9} />
              FROZEN
            </b>
          )}
          {hovering && <b className="order-badge hover-lock">ORDER LOCKED · HOVER</b>}
        </span>
        <span>{rows.length} ROWS · IDENTITY STABLE</span>
      </div>
    </section>
  );
}

function compareSockets(a: SocketSnapshot, b: SocketSnapshot) {
  return (
    (a.state ?? "").localeCompare(b.state ?? "") ||
    a.protocol.localeCompare(b.protocol) ||
    a.ownerPid - b.ownerPid ||
    a.localPort - b.localPort ||
    a.localAddr.localeCompare(b.localAddr) ||
    (a.remoteAddr ?? "").localeCompare(b.remoteAddr ?? "") ||
    (a.remotePort ?? 0) - (b.remotePort ?? 0)
  );
}

// Session-scoped cache for strictly manual reverse-DNS lookups (ADR-0008:
// external lookups only happen on explicit user click, never automatically).
const rdnsCache = new Map<string, EndpointResolution>();

export function effectiveResolution(s: SocketSnapshot): EndpointResolution | null {
  if (s.remoteAddr) {
    const manual = rdnsCache.get(s.remoteAddr);
    if (manual) return manual;
  }
  return s.remoteResolved;
}

function fallbackProviderGroup(s: SocketSnapshot): string {
  const state = (s.state ?? "").toLowerCase();
  const scope =
    state === "listen"
      ? "listen"
      : s.remoteResolved?.scope && s.remoteResolved.scope !== "unknown"
        ? s.remoteResolved.scope
        : classifyAddress(s.remoteAddr);
  switch (scope) {
    case "listen":
      return "Listeners";
    case "loopback":
      return "Loopback";
    case "lan":
      return "Local Network";
    case "tailscale":
      return "Tailscale";
    case "wan":
      return "External WAN";
    default:
      return "Unknown";
  }
}

function socketProviderGroup(s: SocketSnapshot, res: EndpointResolution | null): string {
  const group = res?.providerGroup?.trim();
  return group ? group : fallbackProviderGroup(s);
}

function socketKey(s: SocketSnapshot, index: number): string {
  return `${s.protocol}-${s.localAddr}:${s.localPort}-${s.remoteAddr ?? "*"}:${s.remotePort ?? 0}-${s.ownerPid}-${index}`;
}

interface ProviderBucket {
  key: string;
  provider: string;
  sockets: SocketSnapshot[];
  hostnames: string[];
  processNames: string[];
}

export function NetworkTable({
  items,
  processes,
  onSelect,
  uiScale,
}: {
  items: SocketSnapshot[];
  processes: ProcessSnapshot[];
  onSelect: (p: ProcessSnapshot) => void;
  uiScale: number;
}) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("All");
  const [groupByProvider, setGroupByProvider] = useState(false);
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());
  const [resolvingIp, setResolvingIp] = useState<string | null>(null);
  const [rdnsError, setRdnsError] = useState<string | null>(null);
  const [rdnsVersion, setRdnsVersion] = useState(0);
  const parent = useRef<HTMLDivElement>(null);

  const rows = useMemo(() => {
    const term = query.trim().toLowerCase();
    return items
      .filter((s) => {
        const res = effectiveResolution(s);
        const haystack = `${s.localAddr}:${s.localPort} ${s.remoteAddr ?? ""}:${s.remotePort ?? ""} ${
          s.ownerPid
        } ${res?.hostname ?? ""} ${res?.providerGroup ?? ""} ${socketProviderGroup(s, res)}`.toLowerCase();
        return haystack.includes(term);
      })
      .filter(
        (s) =>
          filter === "All" ||
          filter.toLowerCase() === s.protocol ||
          (filter === "Established" && s.state?.toLowerCase() === "established") ||
          (filter === "Listen" && s.state?.toLowerCase() === "listen"),
      )
      .sort(compareSockets);
  }, [items, query, filter, rdnsVersion]);

  const ownerOf = (s: SocketSnapshot): ProcessSnapshot | undefined => {
    if (s.owner) {
      const exact = processes.find(
        (z) => z.key.pid === s.owner!.pid && z.key.creationTime100ns === s.owner!.creationTime100ns,
      );
      if (exact) return exact;
    }
    return processes.find((z) => z.key.pid === s.ownerPid);
  };

  const grouped = useMemo<ProviderBucket[]>(() => {
    const buckets = new Map<
      string,
      {
        provider: string;
        sockets: SocketSnapshot[];
        hostnames: Set<string>;
        processNames: Set<string>;
      }
    >();
    for (const s of rows) {
      const res = effectiveResolution(s);
      const provider = socketProviderGroup(s, res);
      const key = provider.toLowerCase();
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = { provider, sockets: [], hostnames: new Set(), processNames: new Set() };
        buckets.set(key, bucket);
      }
      bucket.sockets.push(s);
      if (res?.hostname) bucket.hostnames.add(res.hostname);
      const owner = s.owner
        ? processes.find(
            (p) =>
              p.key.pid === s.owner!.pid &&
              p.key.creationTime100ns === s.owner!.creationTime100ns,
          )
        : processes.find((p) => p.key.pid === s.ownerPid);
      bucket.processNames.add(owner?.name ?? `PID ${s.ownerPid}`);
    }
    return [...buckets.entries()]
      .map(([key, bucket]) => ({
        key,
        provider: bucket.provider,
        sockets: bucket.sockets,
        hostnames: [...bucket.hostnames].sort((a, b) => a.localeCompare(b)),
        processNames: [...bucket.processNames].sort((a, b) => a.localeCompare(b)),
      }))
      .sort(
        (a, b) =>
          b.sockets.length - a.sockets.length || a.provider.localeCompare(b.provider),
      );
  }, [rows, processes, rdnsVersion]);

  const v = useVirtualizer({
    count: rows.length,
    getScrollElement: () => parent.current,
    estimateSize: () => (60 * uiScale) / 110,
    overscan: 12,
  });

  const manualResolve = async (ip: string) => {
    if (resolvingIp || rdnsCache.has(ip)) return;
    setResolvingIp(ip);
    setRdnsError(null);
    try {
      const resolved = await resolveIp(ip);
      rdnsCache.set(ip, resolved);
      setRdnsVersion((version) => version + 1);
    } catch (error) {
      setRdnsError(parseUiError(error).message);
    } finally {
      setResolvingIp(null);
    }
  };

  const toggleGroup = (key: string) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const renderRdnsButton = (s: SocketSnapshot, res: EndpointResolution | null) => {
    if (!s.remoteAddr) return null;
    const state = (s.state ?? "").toLowerCase();
    const scope =
      res?.scope && res.scope !== "unknown"
        ? res.scope
        : state === "listen"
          ? "listen"
          : classifyAddress(s.remoteAddr);
    if (res?.hostname || scope !== "wan") return null;
    const ip = s.remoteAddr;
    return (
      <button
        type="button"
        className="rdns-btn"
        disabled={resolvingIp === ip || rdnsCache.has(ip)}
        onClick={(event) => {
          event.stopPropagation();
          void manualResolve(ip);
        }}
        title={
          rdnsCache.has(ip)
            ? `Reverse-DNS lookup already cached for ${ip}`
            : `Resolve ${ip} with a manual reverse-DNS lookup (no automatic external lookups)`
        }
      >
        {resolvingIp === ip ? "…" : "rDNS"}
      </button>
    );
  };

  const renderRemoteMeta = (
    s: SocketSnapshot,
    res: EndpointResolution | null,
    showProvider = true,
  ) => {
    if (!s.remoteAddr) return null;
    const provider = res?.providerGroup?.trim();
    return (
      <>
        {showProvider && provider && (
          <span className={`provider-pill ${providerTone(provider)}`}>{provider}</span>
        )}
        {renderRdnsButton(s, res)}
      </>
    );
  };

  return (
    <section className="pane table-pane">
      <div className="pane-head">
        <div>
          <div className="eyebrow">
            NETWORK OBSERVATORY <i className="signal-cyan">●</i>
          </div>
          <h2>
            Socket table <small>{rows.length}</small>
          </h2>
        </div>
        <div className="searchbox">
          <Search size={14} />
          <input
            aria-label="Search endpoints"
            placeholder="Search IP, host, provider, PID"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      </div>
      <div className="filters">
        <div className="filter-group">
          {["All", "TCP4", "TCP6", "UDP4", "UDP6", "Established", "Listen"].map((f) => (
            <button
              key={f}
              type="button"
              className={filter === f ? "filter active" : "filter"}
              onClick={() => setFilter(f)}
            >
              {f}
            </button>
          ))}
        </div>
        <button
          type="button"
          className={groupByProvider ? "freeze-pill frozen" : "freeze-pill"}
          aria-pressed={groupByProvider}
          onClick={() => setGroupByProvider((value) => !value)}
          title="Group sockets into provider / session buckets"
        >
          <Layers size={12} />
          {groupByProvider ? "GROUPED" : "GROUP BY PROVIDER"}
        </button>
      </div>
      <div className="column-head network-cols">
        <span>PROTOCOL</span>
        <span>OWNING PROCESS</span>
        <span>LOCAL ENDPOINT</span>
        <span>REMOTE ENDPOINT</span>
        <span>STATE</span>
      </div>
      <div ref={parent} className="virtual-scroll network-scroll">
        {groupByProvider ? (
          <div className="network-groups">
            {!rows.length && <div className="empty">No sockets in this view</div>}
            {grouped.map((group) => {
              const collapsed = collapsedGroups.has(group.key);
              return (
                <section className="provider-group" key={group.key}>
                  <button
                    type="button"
                    className="provider-group-head"
                    aria-expanded={!collapsed}
                    onClick={() => toggleGroup(group.key)}
                  >
                    <ChevronDown size={14} className={collapsed ? "chev" : "chev open"} />
                    <span className={`provider-pill provider-group-count ${providerTone(group.provider)}`}>
                      {group.provider} ({group.sockets.length})
                    </span>
                    <span className="provider-group-meta">
                      {group.processNames.slice(0, 4).join(" · ")}
                      {group.processNames.length > 4 ? ` +${group.processNames.length - 4}` : ""}
                      {group.hostnames.length > 0
                        ? ` · ${group.hostnames.slice(0, 2).join(", ")}${
                            group.hostnames.length > 2 ? ` +${group.hostnames.length - 2}` : ""
                          }`
                        : ""}
                    </span>
                  </button>
                  {!collapsed && (
                    <div className="provider-group-body">
                      {group.sockets.map((s, index) => {
                        const res = effectiveResolution(s);
                        const owner = ownerOf(s);
                        const state = (s.state ?? "").toLowerCase();
                        return (
                          <div className="group-socket-row" key={socketKey(s, index)}>
                            <span className="protocol">{s.protocol.toUpperCase()}</span>
                            <button className="owner-link" onClick={() => owner && onSelect(owner)}>
                              {owner?.name ?? `PID ${s.ownerPid}`}
                            </button>
                            <span className="mono dim">
                              {s.localAddr}:{s.localPort}
                            </span>
                            <div
                              className="remote-cell"
                              title={res?.hostname ? `${res.hostname} · ${s.remoteAddr}:${s.remotePort ?? 0}` : undefined}
                            >
                              <div className="remote-line">
                                <span className="mono remote-ip">
                                  {s.remoteAddr ? `${s.remoteAddr}:${s.remotePort ?? 0}` : "—"}
                                </span>
                                {renderRemoteMeta(s, res, false)}
                              </div>
                              {res?.hostname && (
                                <span className="mono remote-host" title={res.hostname}>
                                  {res.hostname}
                                </span>
                              )}
                            </div>
                            <span
                              className={`state-chip ${
                                state === "established"
                                  ? "established"
                                  : state === "listen"
                                    ? "listen"
                                    : ""
                              }`.trim()}
                            >
                              {s.state ?? "—"}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        ) : (
          <>
            <div style={{ height: v.getTotalSize(), position: "relative" }}>
              {v.getVirtualItems().map((x) => {
                const s = rows[x.index];
                const owner = ownerOf(s);
                const state = (s.state ?? "").toLowerCase();
                const res = effectiveResolution(s);
                const remote = s.remoteAddr ? `${s.remoteAddr}:${s.remotePort ?? 0}` : "—";
                return (
                  <div
                    className="network-row"
                    key={socketKey(s, x.index)}
                    style={{ transform: `translateY(${x.start}px)` }}
                  >
                    <span className="protocol">{s.protocol.toUpperCase()}</span>
                    <button className="owner-link" onClick={() => owner && onSelect(owner)}>
                      {owner?.name ?? `PID ${s.ownerPid}`}
                    </button>
                    <span className="mono">
                      {s.localAddr}:{s.localPort}
                    </span>
                    <div className="remote-cell" title={res?.hostname ? `${res.hostname} · ${remote}` : remote}>
                      <div className="remote-line">
                        <span className="mono remote-ip">{remote}</span>
                        {renderRemoteMeta(s, res)}
                      </div>
                      {res?.hostname && (
                        <span className="remote-host mono" title={res.hostname}>
                          {res.hostname}
                        </span>
                      )}
                    </div>
                    <span
                      className={`state-chip ${
                        state === "established" ? "established" : state === "listen" ? "listen" : ""
                      }`.trim()}
                    >
                      {s.state ?? "—"}
                    </span>
                  </div>
                );
              })}
            </div>
            {!rows.length && <div className="empty">No sockets in this view</div>}
          </>
        )}
      </div>
      <div className="table-foot">
        {rdnsError ? (
          <span className="table-foot-status signal-amber">rDNS: {rdnsError}</span>
        ) : (
          <span className="table-foot-status">
            SOCKET OWNERSHIP <span>PID LINKED · MANUAL rDNS ONLY</span>
          </span>
        )}
        <span>{rows.length} SOCKETS · LIVE SNAPSHOT</span>
      </div>
    </section>
  );
}
