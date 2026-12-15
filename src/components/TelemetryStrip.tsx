import { useId, type ReactNode } from "react";
import type { TelemetrySample } from "../hooks/useTelemetry";
import type { TelemetrySnapshot } from "../types/protocol";

const GB = 1073741824;

const cleanHardware = (name: string | null | undefined): string | null => {
  if (!name) return null;
  const cleaned = name.replace(/\s+/g, " ").trim();
  return cleaned || null;
};

const stripHardwareMarks = (value: string): string =>
  value.replace(/\s*\((?:R|TM|C)\)\s*/gi, " ").replace(/\s+/g, " ").trim();

const cpuClock = (name: string | null | undefined): string | null => {
  if (!name) return null;
  const match = name.match(/@\s*([0-9]+(?:[.,][0-9]+)?)\s*GHz/i);
  if (!match) return null;
  const ghz = Number(match[1].replace(",", "."));
  return Number.isFinite(ghz) ? `${ghz.toFixed(1)}GHz` : null;
};

/** Shorten a detected hardware/OS string for compact HUD chips. Full value belongs in a title. */
export function shortenHardwareName(name: string | null | undefined, max = 24): string | null {
  if (!name) return null;
  const cleaned = name.replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  const trimmed = cleaned
    .replace(/\s*\((?:R|TM|C)\)\s*/gi, " ")
    .replace(/\s+(?:CPU|Processor)$/i, "")
    .replace(/\s+/g, " ")
    .trim();
  const base = trimmed || cleaned;
  return base.length > max ? `${base.slice(0, max - 1).trimEnd()}…` : base;
}

/** "Windows 11 Pro" -> "Win 11 Pro" */
export function shortOsName(name: string | null | undefined): string | null {
  const cleaned = cleanHardware(name);
  if (!cleaned) return null;
  const base = stripHardwareMarks(cleaned)
    .replace(/^Microsoft\s+/i, "")
    .replace(/^Windows\s+/i, "Win ")
    .replace(/\s+for\s+Workstations\b.*$/i, "")
    .trim();
  return base || null;
}

/** "NVIDIA GeForce RTX 4080" -> "RTX 4080", "AMD Radeon RX 7900 XTX" -> "RX 7900 XTX" */
export function shortGpuName(name: string | null | undefined): string | null {
  const cleaned = cleanHardware(name);
  if (!cleaned) return null;
  const base = stripHardwareMarks(cleaned)
    .replace(/^NVIDIA\s+(?:GeForce\s+)?/i, "")
    .replace(/^AMD\s+(?:Radeon\s+)?/i, "")
    .replace(/^ATI\s+(?:Radeon\s+)?/i, "")
    .replace(/^Intel\s+/i, "")
    .replace(/\s+Graphics$/i, "")
    .trim();
  return base || stripHardwareMarks(cleaned);
}

/** "Intel(R) Core(TM) i7-14700K CPU @ 3.40GHz" -> "i7-14700K", "Desktop 16-Core Processor @ 3.60GHz" -> "16-Core 3.6GHz" */
export function shortCpuName(name: string | null | undefined): string | null {
  const cleaned = cleanHardware(name);
  if (!cleaned) return null;
  const base = stripHardwareMarks(cleaned);
  const clock = cpuClock(cleaned);
  const intel = base.match(/\b(i[3579][-\s]\d+[A-Z]{0,3})\b/i);
  if (intel) return intel[1].replace(/\s+/g, "-");
  const ryzen = base.match(/\b(Ryzen\s+(?:AI\s+)?\d+\s+[A-Za-z0-9-]+)/i);
  if (ryzen) return ryzen[1];
  const core = base.match(/\b(\d+)[-\s]Core\b/i);
  if (core) {
    const coreLabel = `${core[1]}-Core`;
    return clock ? `${coreLabel} ${clock}` : coreLabel;
  }
  let short = base
    .replace(/\s*@\s*[0-9.,]+\s*GHz\s*/i, " ")
    .replace(/\b(?:CPU|Processor)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (clock && !short.includes(clock)) short = short ? `${short} ${clock}` : clock;
  if (!short) return null;
  return short.length > 24 ? `${short.slice(0, 23).trimEnd()}…` : short;
}

/** Compact module chip: "16C · 3.6GHz" (falls back to shortened CPU name). */
export function shortCpuBadge(
  name: string | null | undefined,
  logicalCores: number | null | undefined,
): string {
  const clock = cpuClock(name);
  if (logicalCores != null) return clock ? `${logicalCores}C · ${clock}` : `${logicalCores}C`;
  return (shortCpuName(name) ?? "CPU").toUpperCase();
}

export type SegTone = "steel" | "cpu" | "mem" | "emerald" | "amber" | "orange" | "cyan";

export function SegMeter({
  value,
  max = 100,
  segments = 10,
  tone = "steel",
  className = "",
}: {
  value: number;
  max?: number;
  segments?: number;
  tone?: SegTone;
  className?: string;
}) {
  const ratio = max > 0 ? Math.max(0, Math.min(1, value / max)) : 0;
  const lit = value <= 0 ? 0 : Math.min(segments, Math.max(1, Math.round(ratio * segments)));
  return (
    <span className={`seg-meter ${tone} ${className}`.trim()} aria-hidden="true">
      {Array.from({ length: segments }, (_, i) => (
        <i key={i} className={i < lit ? "seg on" : "seg"} />
      ))}
    </span>
  );
}

export function loadTone(pct: number): SegTone {
  if (pct >= 90) return "orange";
  if (pct >= 70) return "amber";
  return "emerald";
}

export function loadColor(pct: number): string {
  if (pct >= 90) return "#FF5500";
  if (pct >= 70) return "#F59E0B";
  return "#10B981";
}

export function Oscilloscope({
  values,
  max,
  min = 0,
  slots = 60,
  color = "#06B6D4",
  fill = true,
  grid = true,
  floorMax = 1,
  className = "",
}: {
  values: (number | null)[];
  max?: number;
  min?: number;
  slots?: number;
  color?: string;
  fill?: boolean;
  grid?: boolean;
  floorMax?: number;
  className?: string;
}) {
  const rawId = useId();
  const gradId = `scope-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const W = 200;
  const H = 44;
  const pad = 4;
  const slotCount = Math.max(1, slots);
  const finite = values.filter((v): v is number => v != null && Number.isFinite(v));
  const dataMax = max ?? Math.max(floorMax, ...finite);
  const domainMin = min;
  const domainMax = Math.max(dataMax, domainMin + 0.001);
  const span = domainMax - domainMin || 1;
  const offset = Math.max(0, slotCount - values.length);
  const xFor = (i: number) =>
    slotCount === 1 ? W / 2 : ((offset + i) / (slotCount - 1)) * W;

  const segments: { x: number; y: number }[][] = [];
  let current: { x: number; y: number }[] = [];
  values.forEach((raw, i) => {
    if (raw == null || !Number.isFinite(raw)) {
      if (current.length) {
        segments.push(current);
        current = [];
      }
      return;
    }
    const ratio = Math.max(0, Math.min(1, (raw - domainMin) / span));
    const x = xFor(i);
    const y = pad + (1 - ratio) * (H - pad * 2);
    current.push({ x, y });
  });
  if (current.length) segments.push(current);

  const linePoints = (pts: { x: number; y: number }[]) =>
    pts.length === 1
      ? `${(pts[0].x - 1.5).toFixed(2)},${pts[0].y.toFixed(2)} ${(pts[0].x + 1.5).toFixed(2)},${pts[0].y.toFixed(2)}`
      : pts.map((p) => `${p.x.toFixed(2)},${p.y.toFixed(2)}`).join(" ");

  const areaPaths = segments
    .filter((pts) => pts.length > 1)
    .map((pts) => {
      const first = pts[0];
      const last = pts[pts.length - 1];
      const line = pts
        .map((p, idx) => `${idx === 0 ? "M" : "L"}${p.x.toFixed(2)},${p.y.toFixed(2)}`)
        .join(" ");
      return `${line} L${last.x.toFixed(2)},${H} L${first.x.toFixed(2)},${H} Z`;
    });

  return (
    <svg
      className={`scope ${className}`.trim()}
      viewBox={`0 0 ${W} ${H}`}
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.3" />
          <stop offset="100%" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      {grid && (
        <g>
          {[0.25, 0.5, 0.75].map((ratio) => (
            <line
              key={ratio}
              x1="0"
              x2={W}
              y1={H * ratio}
              y2={H * ratio}
              stroke="rgba(255,255,255,0.07)"
              strokeWidth="1"
              vectorEffect="non-scaling-stroke"
            />
          ))}
        </g>
      )}
      {fill &&
        areaPaths.map((d, i) => <path key={i} d={d} fill={`url(#${gradId})`} />)}
      {segments.map((pts, i) => (
        <polyline
          key={i}
          points={linePoints(pts)}
          fill="none"
          stroke={color}
          strokeWidth="1.4"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
      ))}
      {segments.length === 0 && (
        <line
          x1="0"
          x2={W}
          y1={H - pad}
          y2={H - pad}
          stroke={color}
          strokeOpacity="0.32"
          strokeWidth="1"
          strokeDasharray="2 4"
          vectorEffect="non-scaling-stroke"
        />
      )}
    </svg>
  );
}

function ModuleHead({
  num,
  title,
  children,
}: {
  num: string;
  title: string;
  children?: ReactNode;
}) {
  return (
    <div className="tele-head">
      <span className="tele-mod">MODULE {num}</span>
      <span className="tele-dot">·</span>
      <span className="tele-title">{title}</span>
      {children}
    </div>
  );
}

export function TelemetryStrip({
  snapshot,
  history,
  connected,
}: {
  snapshot: TelemetrySnapshot | null;
  history: TelemetrySample[];
  connected: boolean;
}) {
  const ready = snapshot !== null;
  const cpu = snapshot?.cpuTotalPercent ?? 0;
  const cpuHistory = history.map((h) => h.cpuPct);
  const processes = snapshot?.processes ?? [];
  const threadTotal = processes.reduce((sum, p) => sum + p.threadCount, 0);

  const ramUsed = snapshot?.memoryUsedBytes ?? 0;
  const ramTotal = snapshot?.memoryTotalBytes ?? 0;
  const ramPct = ramTotal > 0 ? (ramUsed / ramTotal) * 100 : 0;
  const ramHistory = history.map((h) => h.ramPct);
  const ramTone: SegTone = ramPct >= 85 ? "amber" : "emerald";
  const ramColor = ramPct >= 85 ? "#F59E0B" : "#10B981";
  const protectedCount = snapshot?.health.protectedTargetCount ?? 0;

  const system = snapshot?.system ?? null;
  const cpuName = system?.cpuName?.trim() || null;
  const logicalCores = system?.logicalCores ?? null;
  const cpuTag = shortCpuBadge(cpuName, logicalCores);
  const osName = system?.osName?.trim() || null;
  const osShort = shortOsName(osName) ?? "HOST";
  const hostname = system?.hostname?.trim() || null;

  const gpu = snapshot?.gpu ?? null;
  const gpuOnline = Boolean(gpu?.available);
  const gpuTemp = gpuOnline ? gpu?.temperatureC ?? null : null;
  const gpuUtil = gpuOnline ? gpu?.utilizationGpuPct ?? null : null;
  const gpuPower = gpuOnline ? gpu?.powerWatts ?? null : null;
  const gpuClock = gpuOnline ? gpu?.graphicsClockMhz ?? null : null;
  const gpuMemUsed = gpuOnline ? gpu?.memoryUsedBytes ?? null : null;
  const gpuMemTotal = gpuOnline ? gpu?.memoryTotalBytes ?? null : null;
  const gpuName = gpuOnline ? (gpu?.name?.trim() || null) : null;
  const gpuBadge = shortGpuName(gpuName)?.toUpperCase() ?? "GPU";
  const tempHistory = history.map((h) => h.gpuTempC);
  const utilHistory = history.map((h) => h.gpuUtilPct);

  const sockets = snapshot?.sockets ?? [];
  const socketCount = sockets.length;
  const established = sockets.filter(
    (s) => (s.state ?? "").toLowerCase() === "established",
  ).length;
  const listen = sockets.filter((s) => (s.state ?? "").toLowerCase() === "listen").length;
  const socketHistory = history.map((h) => h.socketCount);
  const socketScale = Math.max(4, ...socketHistory.filter((n) => Number.isFinite(n)));
  const policyOwner = snapshot?.health.policyOwner;
  const policyLabel =
    policyOwner === "portmaster" ? "PORTMASTER" : policyOwner === "windowsWfp" ? "WFP" : "NONE";

  const fmt1 = (n: number | null | undefined) => (n == null ? "—" : n.toFixed(1));
  const fmt0 = (n: number | null | undefined) => (n == null ? "—" : n.toFixed(0));

  return (
    <section className="tele-strip" aria-label="Live telemetry oscilloscopes">
      <article className="tele-module">
        <ModuleHead num="01" title="CPU LOAD">
          <span className="tele-tag" title={cpuName ? `Detected CPU: ${cpuName}` : "CPU not detected yet"}>
            {cpuTag}
          </span>
          <span className={`tele-tag ${connected ? "emerald" : ""}`}>
            <i className={`live-dot ${connected ? "" : "offline"}`} />
            {connected ? "LIVE" : "IDLE"}
          </span>
        </ModuleHead>
        <div className="tele-body">
          <div className="tele-readout">
            <span className="tele-value">{ready ? cpu.toFixed(1) : "—"}</span>
            <span className="tele-unit">%<br />TOTAL</span>
          </div>
          <div className="tele-scope">
            <Oscilloscope
              values={cpuHistory}
              max={100}
              slots={60}
              color={loadColor(cpu)}
              fill
              grid
            />
          </div>
        </div>
        <div className="tele-foot">
          <span>{logicalCores != null ? `${logicalCores} CORES` : "— CORES"}</span>
          <span>·</span>
          <span>{processes.length} PROC</span>
          <span>·</span>
          <span>{threadTotal} THREADS</span>
          <span className="tele-foot-right">60S SCOPE</span>
        </div>
      </article>

      <article className="tele-module">
        <ModuleHead num="02" title="MEMORY MATRIX">
          <span
            className="tele-tag"
            title={
              osName
                ? `${osName}${system?.osBuild ? ` · build ${system.osBuild}` : ""}${
                    hostname ? ` · host ${hostname}` : ""
                  }`
                : "Operating system not detected yet"
            }
          >
            {osShort}
          </span>
        </ModuleHead>
        <div className="tele-body">
          <div className="tele-readout">
            <span className="tele-value">{ready ? (ramUsed / GB).toFixed(1) : "—"}</span>
            <span className="tele-unit">
              / {ready ? (ramTotal / GB).toFixed(0) : "—"} GB
              <br />
              USED
            </span>
          </div>
          <div className="tele-scope">
            <Oscilloscope
              values={ramHistory}
              max={100}
              slots={60}
              color={ramColor}
              fill
              grid
            />
          </div>
        </div>
        <div className="tele-foot">
          <SegMeter value={ramPct} max={100} segments={16} tone={ramTone} />
          <span className="tele-foot-right" title={hostname ? `Hostname: ${hostname}` : "Hostname unavailable"}>
            {hostname ?? "HOST"} · {protectedCount} PROTECTED
          </span>
        </div>
      </article>

      <article className="tele-module">
        <ModuleHead num="03" title="GPU TELEMETRY">
          <span className="tele-tag amber" title={gpuName ? `Detected GPU: ${gpuName}` : "GPU not detected"}>
            {gpuBadge}
          </span>
        </ModuleHead>
        <div className="tele-body">
          <div className="tele-readout">
            <span className="tele-value">{gpuTemp != null ? gpuTemp.toFixed(0) : "—"}</span>
            <span className="tele-unit">°C<br />THERMAL</span>
          </div>
          <div className="tele-scope">
            <div className="scope-layer">
              <Oscilloscope
                values={tempHistory}
                max={100}
                slots={60}
                color="#F59E0B"
                fill={false}
                grid
              />
            </div>
            <div className="scope-layer">
              <Oscilloscope
                values={utilHistory}
                max={100}
                slots={60}
                color="#FF5500"
                fill
                grid={false}
              />
            </div>
          </div>
        </div>
        <div className="tele-foot">
          <SegMeter value={gpuUtil ?? 0} max={100} segments={10} tone="orange" />
          <span title={gpuName ? `GPU: ${gpuName}` : "GPU sensors unavailable"}>
            {fmt0(gpuPower)}W · {fmt0(gpuClock)}MHz · {fmt1(
              gpuMemUsed != null ? gpuMemUsed / GB : null,
            )}/{gpuMemTotal != null ? (gpuMemTotal / GB).toFixed(0) : "—"}GB
          </span>
        </div>
      </article>

      <article className="tele-module">
        <ModuleHead num="04" title="EGRESS SURFACE">
          <span className={`tele-tag ${policyOwner === "portmaster" || policyOwner === "windowsWfp" ? "cyan" : ""}`}>
            {policyLabel}
          </span>
        </ModuleHead>
        <div className="tele-body">
          <div className="tele-readout">
            <span className="tele-value cyan">{socketCount}</span>
            <span className="tele-unit">OPEN<br />SOCKETS</span>
          </div>
          <div className="tele-scope">
            <Oscilloscope
              values={socketHistory}
              max={socketScale}
              slots={60}
              color="#06B6D4"
              fill
              grid
              floorMax={4}
            />
          </div>
        </div>
        <div className="tele-foot">
          <span>EST {established}</span>
          <span>·</span>
          <span>LISTEN {listen}</span>
          <span className="tele-foot-right">POLICY {policyLabel}</span>
        </div>
      </article>
    </section>
  );
}
