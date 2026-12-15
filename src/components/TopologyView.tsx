import type { JSX, PointerEvent as ReactPointerEvent } from "react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Pause, Play, RotateCcw, Search, ShieldAlert, ShieldCheck } from "lucide-react";
import type {
  GpuSnapshot,
  PolicyOwner,
  ProcessSnapshot,
  SystemInfo,
  TelemetrySnapshot,
} from "../types/protocol";
import { shortenHardwareName } from "./TelemetryStrip";
import {
  DEFAULT_TOPOLOGY_FILTERS,
  HOST_NODE_ID,
  PROCESS_ID_PREFIX,
  SCOPE_META,
  TOPOLOGY_COLORS,
  TOPOLOGY_SAFE_INSETS,
  buildTopologyGraph,
  compactProviderLabel,
  formatAddressPort,
  providerTone,
  socketScope,
  type ClusterNode,
  type EndpointNode,
  type EndpointScope,
  type HostNode,
  type ProcessNode,
  type TopologyEdge,
  type TopologyFilters,
  type TopologyGraph,
  type TopologyNode,
} from "../lib/topologyLayout";

export interface TopologyViewProps {
  snapshot: TelemetrySnapshot | null;
  selectedKey: string | null; // `${pid}:${creationTime100ns}`
  onSelectProcess: (proc: ProcessSnapshot) => void;
}

interface LiveNode {
  node: TopologyNode;
  x: number;
  y: number;
  alpha: number;
}

interface ViewState {
  scale: number;
  tx: number;
  ty: number;
  fitted: boolean;
  userInteracted: boolean;
}

interface DragState {
  pointerId: number;
  startX: number;
  startY: number;
  startTx: number;
  startTy: number;
  moved: boolean;
  hitId: string | null;
}

interface ScreenNode {
  live: LiveNode;
  node: TopologyNode;
  sx: number;
  sy: number;
  sr: number;
}

interface EdgeGeometry {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  c1x: number;
  c1y: number;
  c2x: number;
  c2y: number;
}

const TAU = Math.PI * 2;
const MONO_FONT = '"Cascadia Mono", "JetBrains Mono", Consolas, ui-monospace, monospace';
const UI_FONT = '"Segoe UI Variable", "Segoe UI", system-ui, sans-serif';

const POLICY_LABELS: Record<PolicyOwner, string> = {
  none: "NONE",
  windowsWfp: "WINDOWS WFP",
  portmaster: "PORTMASTER",
};

const POLICY_SHORT_LABELS: Record<PolicyOwner, string> = {
  none: "None",
  windowsWfp: "WFP",
  portmaster: "Portmaster",
};

function compactOsName(name: string | null | undefined): string {
  const short = shortenHardwareName(name, 16);
  if (!short) return "OS —";
  return short.replace(/^Windows\s+/i, "Win ").replace(/\s+Operating System$/i, "");
}

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

function hexToRgba(hex: string, alpha: number): string {
  let h = hex.replace("#", "");
  if (h.length === 3) {
    h = h
      .split("")
      .map((c) => c + c)
      .join("");
  }
  const n = Number.parseInt(h, 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function fitText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let s = text;
  while (s.length > 1 && ctx.measureText(`${s}…`).width > maxWidth) {
    s = s.slice(0, -1);
  }
  return `${s}…`;
}

function shortSocketState(state: string): string {
  const s = state.toLowerCase();
  if (s === "established") return "EST";
  if (s === "listen") return "LISTEN";
  if (s === "timewait" || s === "time_wait") return "TIME WAIT";
  if (s === "closewait" || s === "close_wait") return "CLOSE WAIT";
  if (s === "synsent" || s === "syn_sent") return "SYN SENT";
  if (s === "synrecv" || s === "syn_recv") return "SYN RECV";
  return state.toUpperCase().slice(0, 8);
}

function shortGpuName(name: string | null | undefined): string {
  if (!name) return "GPU";
  const cleaned = name
    .replace(/^NVIDIA\s+/i, "")
    .replace(/^GeForce\s+/i, "")
    .replace(/^AMD\s+/i, "")
    .trim();
  if (!cleaned) return "GPU";
  return cleaned.length > 17 ? `${cleaned.slice(0, 16)}…` : cleaned;
}

function drawGrid(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  view: ViewState,
): void {
  const s = view.scale;
  if (s <= 0) return;
  const wLeft = -view.tx / s;
  const wRight = (width - view.tx) / s;
  const wTop = -view.ty / s;
  const wBottom = (height - view.ty) / s;
  let worldStep = 64;
  while (worldStep * s < 38) worldStep *= 2;
  while (worldStep * s > 130) worldStep /= 2;
  const startX = Math.floor(wLeft / worldStep) * worldStep;
  const startY = Math.floor(wTop / worldStep) * worldStep;
  const minor = new Path2D();
  const major = new Path2D();
  let count = 0;
  for (let wx = startX; wx <= wRight; wx += worldStep) {
    const sx = Math.round(wx * s + view.tx) + 0.5;
    const isMajor = Math.round(wx / worldStep) % 5 === 0;
    const path = isMajor ? major : minor;
    path.moveTo(sx, 0);
    path.lineTo(sx, height);
    if (++count > 600) break;
  }
  for (let wy = startY; wy <= wBottom; wy += worldStep) {
    const sy = Math.round(wy * s + view.ty) + 0.5;
    const isMajor = Math.round(wy / worldStep) % 5 === 0;
    const path = isMajor ? major : minor;
    path.moveTo(0, sy);
    path.lineTo(width, sy);
  }
  ctx.lineWidth = 1;
  ctx.strokeStyle = "rgba(120, 140, 165, 0.045)";
  ctx.stroke(minor);
  ctx.strokeStyle = "rgba(120, 140, 165, 0.09)";
  ctx.stroke(major);

  ctx.strokeStyle = "rgba(100, 116, 139, 0.22)";
  ctx.beginPath();
  for (let x = 60; x < width; x += 120) {
    ctx.moveTo(x + 0.5, 0);
    ctx.lineTo(x + 0.5, 5);
  }
  for (let y = 60; y < height; y += 120) {
    ctx.moveTo(0, y + 0.5);
    ctx.lineTo(5, y + 0.5);
  }
  ctx.stroke();
}

function drawReticles(ctx: CanvasRenderingContext2D, width: number, height: number): void {
  const m = 10;
  const len = 14;
  ctx.save();
  ctx.strokeStyle = "rgba(148, 163, 184, 0.36)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(m, m + len);
  ctx.lineTo(m, m);
  ctx.lineTo(m + len, m);
  ctx.moveTo(width - m - len, m);
  ctx.lineTo(width - m, m);
  ctx.lineTo(width - m, m + len);
  ctx.moveTo(m, height - m - len);
  ctx.lineTo(m, height - m);
  ctx.lineTo(m + len, height - m);
  ctx.moveTo(width - m - len, height - m);
  ctx.lineTo(width - m, height - m);
  ctx.lineTo(width - m, height - m - len);
  ctx.stroke();

  ctx.strokeStyle = "rgba(34, 211, 238, 0.3)";
  ctx.beginPath();
  const cx = width / 2;
  ctx.moveTo(cx - 7, m);
  ctx.lineTo(cx + 7, m);
  ctx.moveTo(cx, m - 4);
  ctx.lineTo(cx, m + 4);
  ctx.stroke();
  ctx.restore();
}

function edgeGeometry(a: ScreenNode, b: ScreenNode): EdgeGeometry {
  const dir = b.sx >= a.sx ? 1 : -1;
  const x0 = a.sx + dir * (a.sr + 2);
  const y0 = a.sy;
  const x1 = b.sx - dir * (b.sr + 2);
  const y1 = b.sy;
  const dx = Math.abs(x1 - x0);
  const bend = Math.max(26, dx * 0.44) * dir;
  return {
    x0,
    y0,
    x1,
    y1,
    c1x: x0 + bend,
    c1y: y0,
    c2x: x1 - bend,
    c2y: y1,
  };
}

function bezierPoint(g: EdgeGeometry, t: number): { x: number; y: number } {
  const mt = 1 - t;
  const a = mt * mt * mt;
  const b = 3 * mt * mt * t;
  const c = 3 * mt * t * t;
  const d = t * t * t;
  return {
    x: a * g.x0 + b * g.c1x + c * g.c2x + d * g.x1,
    y: a * g.y0 + b * g.c1y + c * g.c2y + d * g.y1,
  };
}

function buildHoverFocus(nodeId: string, graph: TopologyGraph): Set<string> {
  const node = graph.nodeById.get(nodeId);
  const focus = new Set<string>([nodeId]);
  const neighbors = graph.adjacency.get(nodeId);
  if (neighbors) {
    for (const n of neighbors) focus.add(n);
  }
  if (node && (node.kind === "endpoint" || node.kind === "cluster")) {
    focus.add(HOST_NODE_ID);
  }
  return focus;
}

function buildSearchFocus(graph: TopologyGraph): Set<string> {
  const focus = new Set<string>();
  for (const id of graph.matches) {
    focus.add(id);
    const neighbors = graph.adjacency.get(id);
    if (neighbors) {
      for (const n of neighbors) focus.add(n);
    }
    const node = graph.nodeById.get(id);
    if (node && (node.kind === "endpoint" || node.kind === "cluster")) {
      focus.add(HOST_NODE_ID);
    }
  }
  return focus;
}

function polygonPath(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  radius: number,
  sides: number,
  rotation: number,
): void {
  ctx.beginPath();
  for (let i = 0; i < sides; i++) {
    const angle = rotation + (i / sides) * TAU;
    const x = cx + Math.cos(angle) * radius;
    const y = cy + Math.sin(angle) * radius;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.closePath();
}

function roundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
): void {
  const r = Math.min(radius, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function drawShieldBadge(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  size: number,
  color: string,
  alpha: number,
): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.globalAlpha = alpha;
  ctx.beginPath();
  ctx.moveTo(0, -size);
  ctx.lineTo(size * 0.82, -size * 0.58);
  ctx.lineTo(size * 0.82, size * 0.12);
  ctx.quadraticCurveTo(size * 0.82, size * 0.72, 0, size);
  ctx.quadraticCurveTo(-size * 0.82, size * 0.72, -size * 0.82, size * 0.12);
  ctx.lineTo(-size * 0.82, -size * 0.58);
  ctx.closePath();
  ctx.fillStyle = "#0C0904";
  ctx.fill();
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.2;
  ctx.stroke();
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(0, 0, size * 0.26, 0, TAU);
  ctx.fill();
  ctx.restore();
}

function drawHostNode(
  ctx: CanvasRenderingContext2D,
  sn: ScreenNode,
  node: HostNode,
  time: number,
  alpha: number,
  hovered: boolean,
  system: SystemInfo | null,
  gpu: GpuSnapshot | null,
): void {
  const R = Math.max(18, sn.sr * (hovered ? 1.05 : 1));
  const { sx, sy } = sn;
  ctx.save();
  ctx.globalAlpha = alpha;

  ctx.strokeStyle = "rgba(34, 211, 238, 0.3)";
  ctx.lineWidth = 1;
  ctx.setLineDash([4, 6]);
  ctx.lineDashOffset = -time * 7;
  ctx.beginPath();
  ctx.arc(sx, sy, R + 11, 0, TAU);
  ctx.stroke();
  ctx.setLineDash([]);

  ctx.strokeStyle = "rgba(6, 182, 212, 0.16)";
  ctx.lineWidth = 9;
  ctx.beginPath();
  ctx.arc(sx, sy, R, 0, TAU);
  ctx.stroke();

  ctx.fillStyle = "#0A1016";
  ctx.beginPath();
  ctx.arc(sx, sy, R, 0, TAU);
  ctx.fill();
  const grad = ctx.createRadialGradient(sx, sy, 0, sx, sy, R);
  grad.addColorStop(0, "rgba(34, 211, 238, 0.25)");
  grad.addColorStop(0.6, "rgba(6, 182, 212, 0.07)");
  grad.addColorStop(1, "rgba(6, 182, 212, 0)");
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.arc(sx, sy, R, 0, TAU);
  ctx.fill();

  ctx.strokeStyle = hovered ? "#7DD3FC" : "#22D3EE";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(sx, sy, R, 0, TAU);
  ctx.stroke();

  ctx.strokeStyle = "rgba(34, 211, 238, 0.6)";
  ctx.lineWidth = 1.5;
  for (let i = 0; i < 4; i++) {
    const a = time * 0.3 + (i * TAU) / 4;
    ctx.beginPath();
    ctx.arc(sx, sy, R + 5, a, a + 0.45);
    ctx.stroke();
  }

  const g = R * 0.34;
  ctx.strokeStyle = "rgba(224, 242, 254, 0.85)";
  ctx.lineWidth = 1.4;
  ctx.strokeRect(sx - g, sy - g, g * 2, g * 2);
  ctx.beginPath();
  ctx.moveTo(sx - g - 4, sy);
  ctx.lineTo(sx - g + 2, sy);
  ctx.moveTo(sx + g - 2, sy);
  ctx.lineTo(sx + g + 4, sy);
  ctx.moveTo(sx, sy - g - 4);
  ctx.lineTo(sx, sy - g + 2);
  ctx.moveTo(sx, sy + g - 2);
  ctx.lineTo(sx, sy + g + 4);
  ctx.stroke();
  ctx.fillStyle = "#22D3EE";
  ctx.beginPath();
  ctx.arc(sx, sy, Math.max(2, R * 0.12), 0, TAU);
  ctx.fill();

  const s = node.summary;
  const ramGb = (s.memoryUsedBytes / 1073741824).toFixed(1);
  let labelY = sy + R + 21;
  const gpuAvailable = Boolean(gpu?.available);
  const gpuName = gpuAvailable ? (gpu?.name?.trim() || null) : null;
  const gpuTempC = gpuAvailable ? (gpu?.temperatureC ?? null) : null;
  const hostLabel = system?.hostname?.trim() || "THIS PC";
  const osLabel = compactOsName(system?.osName);
  const policyLabel = POLICY_SHORT_LABELS[s.policyOwner];
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = "#F1F5F9";
  ctx.font = `700 12.5px ${UI_FONT}`;
  ctx.fillText(fitText(ctx, hostLabel, 150), sx, labelY);
  labelY += 16;
  ctx.font = `600 9.5px ${MONO_FONT}`;
  ctx.fillStyle = "rgba(148, 163, 184, 0.96)";
  ctx.fillText(`${s.cpuPercent.toFixed(1)}% CPU · ${ramGb} GB RAM`, sx, labelY);
  if (gpuName || gpuTempC != null) {
    labelY += 14;
    const temp = gpuTempC != null ? `${Math.round(gpuTempC)}°C` : "TEMP —";
    ctx.fillStyle = "rgba(125, 211, 252, 0.88)";
    ctx.fillText(fitText(ctx, `${shortGpuName(gpuName)} · ${temp}`, 150), sx, labelY);
  }
  labelY += 14;
  ctx.fillStyle = "rgba(245, 158, 11, 0.9)";
  ctx.fillText(fitText(ctx, `${osLabel} · ${policyLabel}`, 132), sx, labelY);
  if (hovered) {
    labelY += 14;
    ctx.fillStyle = "rgba(148, 163, 184, 0.75)";
    ctx.font = `500 9px ${MONO_FONT}`;
    ctx.fillText(`${s.connectedProcesses} ACTIVE PROCS · ENGINE ${s.enginePid}`, sx, labelY);
  }
  ctx.restore();
}

function drawProcessNode(
  ctx: CanvasRenderingContext2D,
  sn: ScreenNode,
  node: ProcessNode,
  time: number,
  alpha: number,
  hovered: boolean,
  showSecondary: boolean,
): void {
  const R = Math.max(6.5, sn.sr * (hovered ? 1.08 : 1));
  const { sx, sy } = sn;
  const color = node.haloColor;
  ctx.save();

  ctx.strokeStyle = color;
  ctx.globalAlpha = alpha * 0.13;
  ctx.lineWidth = 7;
  ctx.beginPath();
  ctx.arc(sx, sy, R + 2, 0, TAU);
  ctx.stroke();
  ctx.globalAlpha = alpha * 0.22;
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.arc(sx, sy, R + 4, 0, TAU);
  ctx.stroke();

  if (node.isSelected) {
    const pulse = 0.5 + 0.5 * Math.sin(time * 2.6);
    ctx.strokeStyle = TOPOLOGY_COLORS.selected;
    ctx.globalAlpha = alpha * (0.16 + pulse * 0.12);
    ctx.lineWidth = 6;
    ctx.beginPath();
    ctx.arc(sx, sy, R + 7, 0, TAU);
    ctx.stroke();
  }

  ctx.globalAlpha = alpha;
  ctx.fillStyle = "#0B0F14";
  ctx.beginPath();
  ctx.arc(sx, sy, R, 0, TAU);
  ctx.fill();
  ctx.fillStyle = color;
  ctx.globalAlpha = alpha * 0.13;
  ctx.beginPath();
  ctx.arc(sx, sy, R * 0.8, 0, TAU);
  ctx.fill();

  ctx.globalAlpha = alpha;
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.9;
  ctx.beginPath();
  ctx.arc(sx, sy, R, 0, TAU);
  ctx.stroke();

  if (R >= 8) {
    ctx.fillStyle = color;
    ctx.font = `700 ${clamp(R * 0.7, 9, 12).toFixed(1)}px ${MONO_FONT}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText((node.process.name.slice(0, 1) || "?").toUpperCase(), sx, sy + 0.5);
  }

  if (node.isSelected) {
    ctx.strokeStyle = TOPOLOGY_COLORS.selected;
    ctx.globalAlpha = alpha * 0.95;
    ctx.lineWidth = 2;
    ctx.setLineDash([5, 4]);
    ctx.lineDashOffset = -time * 20;
    ctx.beginPath();
    ctx.arc(sx, sy, R + 7, 0, TAU);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  if (node.isProtected) {
    drawShieldBadge(ctx, sx + R * 0.78, sy - R * 0.78, 4.2, TOPOLOGY_COLORS.protected, alpha);
  } else if (node.process.ecoQos === "eco") {
    ctx.globalAlpha = alpha;
    ctx.fillStyle = "#0B0F14";
    ctx.beginPath();
    ctx.arc(sx + R * 0.76, sy + R * 0.76, 3.8, 0, TAU);
    ctx.fill();
    ctx.fillStyle = TOPOLOGY_COLORS.eco;
    ctx.beginPath();
    ctx.arc(sx + R * 0.76, sy + R * 0.76, 2.3, 0, TAU);
    ctx.fill();
  }

  ctx.globalAlpha = alpha;
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  ctx.font = `600 12.5px ${UI_FONT}`;
  ctx.fillStyle = hovered ? "#FFFFFF" : node.isSelected ? "#FFE4D1" : "#DCE5F0";
  const labelY = sy - (showSecondary ? 6 : 0);
  ctx.fillText(fitText(ctx, node.process.name, 140), sx - R - 10, labelY);
  if (showSecondary) {
    ctx.font = `500 9.5px ${MONO_FONT}`;
    ctx.fillStyle = hexToRgba(color, 0.86);
    const flags = node.isProtected ? " · SHIELD" : "";
    ctx.fillText(
      fitText(
        ctx,
        `PID ${node.process.key.pid} · ${node.process.cpuPercent.toFixed(1)}%${flags}`,
        150,
      ),
      sx - R - 10,
      sy + 9,
    );
  }
  ctx.restore();
}

function drawEndpointNode(
  ctx: CanvasRenderingContext2D,
  sn: ScreenNode,
  node: EndpointNode,
  time: number,
  alpha: number,
  hovered: boolean,
  showSecondary: boolean,
): void {
  const R = Math.max(5.5, sn.sr * (hovered ? 1.12 : 1));
  const { sx, sy } = sn;
  const color = node.color;
  ctx.save();

  ctx.strokeStyle = color;
  ctx.globalAlpha = alpha * 0.12;
  ctx.lineWidth = 6;
  ctx.beginPath();
  ctx.arc(sx, sy, R + 2, 0, TAU);
  ctx.stroke();
  ctx.globalAlpha = alpha * 0.2;
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  ctx.arc(sx, sy, R + 3.5, 0, TAU);
  ctx.stroke();

  ctx.globalAlpha = alpha;
  ctx.fillStyle = "#0A0E13";
  ctx.strokeStyle = color;

  if (node.scope === "tailscale") {
    polygonPath(ctx, sx, sy, R * 1.14, 6, Math.PI / 6);
    ctx.fill();
    ctx.lineWidth = 1.7;
    polygonPath(ctx, sx, sy, R * 1.14, 6, Math.PI / 6);
    ctx.stroke();
    ctx.fillStyle = TOPOLOGY_COLORS.wan;
    ctx.beginPath();
    ctx.arc(sx, sy, Math.max(1.6, R * 0.3), 0, TAU);
    ctx.fill();
  } else if (node.scope === "listen") {
    const pulse = (time * 0.55 + (hashString(node.id) % 1000) / 1000) % 1;
    ctx.strokeStyle = color;
    ctx.globalAlpha = alpha * (1 - pulse) * 0.36;
    ctx.lineWidth = 1.2;
    polygonPath(ctx, sx, sy, R + 3 + pulse * 13, 4, Math.PI / 4);
    ctx.stroke();
    ctx.globalAlpha = alpha;
    polygonPath(ctx, sx, sy, R * 1.08, 4, Math.PI / 4);
    ctx.fillStyle = "#0E0C07";
    ctx.fill();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.7;
    polygonPath(ctx, sx, sy, R * 1.08, 4, Math.PI / 4);
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(sx, sy, Math.max(1.5, R * 0.26), 0, TAU);
    ctx.fill();
  } else if (node.scope === "lan") {
    const side = R * 1.55;
    const rr = Math.max(2, R * 0.32);
    roundedRectPath(ctx, sx - side / 2, sy - side / 2, side, side, rr);
    ctx.fill();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.6;
    roundedRectPath(ctx, sx - side / 2, sy - side / 2, side, side, rr);
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(sx, sy, Math.max(1.4, R * 0.22), 0, TAU);
    ctx.fill();
  } else if (node.scope === "loopback") {
    ctx.fillStyle = "#0C0F13";
    ctx.beginPath();
    ctx.arc(sx, sy, R * 0.86, 0, TAU);
    ctx.fill();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.3;
    ctx.setLineDash([3, 2.5]);
    ctx.beginPath();
    ctx.arc(sx, sy, R * 0.9, 0, TAU);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(sx, sy, Math.max(1.3, R * 0.2), 0, TAU);
    ctx.fill();
  } else {
    ctx.beginPath();
    ctx.arc(sx, sy, R, 0, TAU);
    ctx.fill();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.arc(sx, sy, R, 0, TAU);
    ctx.stroke();
    ctx.globalAlpha = alpha * 0.55;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(sx, sy, R + 3.2, 0, TAU);
    ctx.stroke();
    ctx.globalAlpha = alpha;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(sx, sy, Math.max(1.7, R * 0.28), 0, TAU);
    ctx.fill();
  }

  const labelX = sx + R + 10;
  ctx.globalAlpha = alpha;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.font = `600 12px ${MONO_FONT}`;
  ctx.fillStyle = hovered ? "#FFFFFF" : "#D7E2EE";
  ctx.fillText(fitText(ctx, node.label, 194), labelX, sy - (showSecondary ? 6 : 0));
  if (showSecondary) {
    ctx.font = `500 9px ${MONO_FONT}`;
    ctx.fillStyle = hexToRgba(color, 0.86);
    ctx.fillText(fitText(ctx, node.sublabel, 194), labelX, sy + 9);
  }
  ctx.restore();
}

function drawClusterNode(
  ctx: CanvasRenderingContext2D,
  sn: ScreenNode,
  node: ClusterNode,
  alpha: number,
  hovered: boolean,
  showSecondary: boolean,
): void {
  const R = Math.max(7, sn.sr * (hovered ? 1.1 : 1));
  const { sx, sy } = sn;
  const color = node.color;
  ctx.save();
  ctx.strokeStyle = color;
  ctx.globalAlpha = alpha * 0.14;
  ctx.lineWidth = 6;
  ctx.beginPath();
  ctx.arc(sx, sy, R + 2, 0, TAU);
  ctx.stroke();

  ctx.globalAlpha = alpha;
  ctx.fillStyle = "#0B0E13";
  ctx.beginPath();
  ctx.arc(sx, sy, R, 0, TAU);
  ctx.fill();
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.4;
  ctx.setLineDash([3.5, 3]);
  ctx.beginPath();
  ctx.arc(sx, sy, R, 0, TAU);
  ctx.stroke();
  ctx.setLineDash([]);

  ctx.fillStyle = "#CBD5E1";
  ctx.font = `700 ${clamp(R * 0.8, 9, 11).toFixed(1)}px ${MONO_FONT}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText("+", sx, sy);

  const labelX = sx + R + 10;
  ctx.textAlign = "left";
  ctx.font = `600 12px ${MONO_FONT}`;
  ctx.fillStyle = hovered ? "#FFFFFF" : "#CBD5E1";
  ctx.fillText(fitText(ctx, node.label, 176), labelX, sy - (showSecondary ? 6 : 0));
  if (showSecondary) {
    ctx.font = `500 9px ${MONO_FONT}`;
    ctx.fillStyle = hexToRgba(color, 0.86);
    ctx.fillText(fitText(ctx, node.sublabel, 192), labelX, sy + 9);
  }
  ctx.restore();
}

function drawHoverReticle(
  ctx: CanvasRenderingContext2D,
  sn: ScreenNode,
  color: string,
  alpha: number,
): void {
  const R = Math.max(12, sn.sr) + 12;
  ctx.save();
  ctx.globalAlpha = alpha * 0.9;
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.5;
  for (let i = 0; i < 4; i++) {
    const start = i * (Math.PI / 2) + Math.PI / 4 - 0.24;
    ctx.beginPath();
    ctx.arc(sn.sx, sn.sy, R, start, start + 0.48);
    ctx.stroke();
  }
  ctx.restore();
}

function drawScene(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  view: ViewState,
  liveNodes: Map<string, LiveNode>,
  graph: TopologyGraph,
  hoveredId: string | null,
  time: number,
  system: SystemInfo | null,
  gpu: GpuSnapshot | null,
): void {
  ctx.fillStyle = TOPOLOGY_COLORS.bg;
  ctx.fillRect(0, 0, width, height);

  const hostLive = liveNodes.get(HOST_NODE_ID);
  const hx = hostLive ? hostLive.x * view.scale + view.tx : width * 0.2;
  const hy = hostLive ? hostLive.y * view.scale + view.ty : height * 0.5;
  const ambient = ctx.createRadialGradient(hx, hy, 0, hx, hy, Math.max(width, height) * 0.62);
  ambient.addColorStop(0, "rgba(6, 182, 212, 0.06)");
  ambient.addColorStop(0.45, "rgba(6, 182, 212, 0.018)");
  ambient.addColorStop(1, "rgba(7, 8, 10, 0)");
  ctx.fillStyle = ambient;
  ctx.fillRect(0, 0, width, height);

  drawGrid(ctx, width, height, view);

  const screenNodes = new Map<string, ScreenNode>();
  for (const [id, live] of liveNodes) {
    const minR =
      live.node.kind === "host" ? 18 : live.node.kind === "process" ? 6.5 : 5.5;
    screenNodes.set(id, {
      live,
      node: live.node,
      sx: live.x * view.scale + view.tx,
      sy: live.y * view.scale + view.ty,
      sr: Math.max(minR, live.node.radius * view.scale),
    });
  }

  let focus: Set<string> | null = null;
  if (hoveredId && graph.nodeById.has(hoveredId)) {
    focus = buildHoverFocus(hoveredId, graph);
  } else if (graph.searchActive) {
    focus = buildSearchFocus(graph);
  }

  const showSecondary = view.scale >= 0.5;
  let processGapScreen = Infinity;
  let endpointGapScreen = Infinity;
  {
    let lastProcY: number | null = null;
    let lastTier2Y: number | null = null;
    const procYs: number[] = [];
    const tier2Ys: number[] = [];
    for (const sn of screenNodes.values()) {
      if (sn.node.kind === "process") procYs.push(sn.sy);
      else if (sn.node.kind === "endpoint" || sn.node.kind === "cluster") tier2Ys.push(sn.sy);
    }
    procYs.sort((a, b) => a - b);
    tier2Ys.sort((a, b) => a - b);
    for (const y of procYs) {
      if (lastProcY !== null) processGapScreen = Math.min(processGapScreen, y - lastProcY);
      lastProcY = y;
    }
    for (const y of tier2Ys) {
      if (lastTier2Y !== null) endpointGapScreen = Math.min(endpointGapScreen, y - lastTier2Y);
      lastTier2Y = y;
    }
  }
  const showProcessSecondary = showSecondary && processGapScreen >= 34;
  const showEndpointSecondary = showSecondary && endpointGapScreen >= 24;
  const edgeDraws: Array<{
    edge: TopologyEdge;
    geom: EdgeGeometry;
    alpha: number;
    dim: boolean;
    hot: boolean;
  }> = [];

  for (const edge of graph.edges) {
    const a = screenNodes.get(edge.from);
    const b = screenNodes.get(edge.to);
    if (!a || !b) continue;
    const alphaNode = Math.min(a.live.alpha, b.live.alpha);
    if (alphaNode <= 0.01) continue;
    const geom = edgeGeometry(a, b);
    const dim = focus !== null && !(focus.has(edge.from) && focus.has(edge.to));
    const hot = focus !== null && !dim;
    edgeDraws.push({ edge, geom, alpha: alphaNode, dim, hot });
  }

  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  for (const d of edgeDraws) {
    const { edge, geom, alpha, dim, hot } = d;
    const dimFactor = dim ? 0.18 : 1;
    const baseAlpha =
      edge.kind === "host-process"
        ? 0.3
        : edge.kind === "process-cluster"
          ? 0.4
          : edge.established
            ? 0.55
            : 0.24;
    const opacity = hot ? 0.95 : baseAlpha;
    const lineWidth = hot ? 2.1 : 1.05;
    const trace = () => {
      ctx.beginPath();
      ctx.moveTo(geom.x0, geom.y0);
      ctx.bezierCurveTo(geom.c1x, geom.c1y, geom.c2x, geom.c2y, geom.x1, geom.y1);
    };
    if (hot || edge.established) {
      ctx.globalAlpha = alpha * dimFactor * (hot ? 0.16 : 0.06);
      ctx.strokeStyle = edge.color;
      ctx.lineWidth = lineWidth + 5;
      ctx.setLineDash([]);
      trace();
      ctx.stroke();
    }
    ctx.globalAlpha = alpha * dimFactor * opacity;
    ctx.strokeStyle = edge.color;
    ctx.lineWidth = lineWidth;
    ctx.setLineDash(edge.kind === "process-cluster" ? [3, 4] : []);
    trace();
    ctx.stroke();
  }
  ctx.setLineDash([]);

  for (const d of edgeDraws) {
    const { edge, geom, alpha, dim, hot } = d;
    if (!edge.established || edge.kind !== "process-endpoint") continue;
    const dimFactor = dim ? 0.18 : 1;
    const count = edge.socketCount > 2 ? 2 : 1;
    const h = hashString(edge.id);
    const phase = (h % 1000) / 1000;
    const speed = 0.16 + (((h >>> 10) % 1000) / 1000) * 0.15;
    for (let k = 0; k < count; k++) {
      const t = (((time * speed + phase + k / count) % 1) + 1) % 1;
      const p = bezierPoint(geom, t);
      const base = alpha * dimFactor * (hot ? 1 : 0.85);
      ctx.fillStyle = edge.color;
      ctx.globalAlpha = base * 0.14;
      ctx.beginPath();
      ctx.arc(p.x, p.y, 7, 0, TAU);
      ctx.fill();
      ctx.globalAlpha = base * 0.45;
      ctx.beginPath();
      ctx.arc(p.x, p.y, 3.6, 0, TAU);
      ctx.fill();
      ctx.globalAlpha = base;
      ctx.fillStyle = "#F0FDFF";
      ctx.beginPath();
      ctx.arc(p.x, p.y, 1.55, 0, TAU);
      ctx.fill();
    }
  }
  ctx.restore();

  const drawOne = (sn: ScreenNode, hovered: boolean) => {
    const { node, live } = sn;
    const alphaBase = live.alpha * (focus !== null && !focus.has(node.id) ? 0.18 : 1);
    if (alphaBase <= 0.011) return;
    if (node.kind === "host") {
      drawHostNode(ctx, sn, node, time, alphaBase, hovered, system, gpu);
    } else if (node.kind === "process") {
      drawProcessNode(ctx, sn, node, time, alphaBase, hovered, showProcessSecondary);
    } else if (node.kind === "endpoint") {
      drawEndpointNode(ctx, sn, node, time, alphaBase, hovered, showEndpointSecondary);
    } else {
      drawClusterNode(ctx, sn, node, alphaBase, hovered, showEndpointSecondary);
    }
  };

  let hoveredSn: ScreenNode | null = null;
  for (const sn of screenNodes.values()) {
    if (hoveredId === sn.node.id) {
      hoveredSn = sn;
      continue;
    }
    drawOne(sn, false);
  }
  if (hoveredSn) drawOne(hoveredSn, true);

  if (hoveredId) {
    const sn = screenNodes.get(hoveredId);
    if (sn) {
      const accent =
        sn.node.kind === "process"
          ? sn.node.isSelected
            ? TOPOLOGY_COLORS.selected
            : sn.node.haloColor
          : sn.node.color;
      drawHoverReticle(ctx, sn, accent, sn.live.alpha);
    }
  }

  drawReticles(ctx, width, height);
}

function StatCell({
  label,
  value,
  accent,
  title,
}: {
  label: string;
  value: string;
  accent?: string;
  title?: string;
}) {
  return (
    <div
      className="min-w-0 px-1.5 py-1"
      style={{ background: "#0D1117", border: "1px solid #1B222C" }}
      title={title}
    >
      <div className="text-[0.457rem] font-bold tracking-[0.12em]" style={{ color: "#5F6F82" }}>
        {label}
      </div>
      <div
        className="mt-0.5 truncate font-mono text-[0.653rem]"
        style={{ color: accent ?? "#DCE5F0" }}
      >
        {value}
      </div>
    </div>
  );
}

function ScopeDot({ scope, size = 7 }: { scope: EndpointScope; size?: number }) {
  const meta = SCOPE_META[scope];
  const isDiamond = scope === "listen";
  const isSquare = scope === "lan";
  return (
    <span
      style={{
        display: "inline-block",
        width: size,
        height: size,
        flex: "none",
        borderRadius: isDiamond || isSquare ? 1 : "50%",
        transform: isDiamond ? "rotate(45deg)" : undefined,
        background: meta.color,
        boxShadow: `0 0 7px ${hexToRgba(meta.color, 0.55)}`,
      }}
    />
  );
}

function ProcessTooltip({ node }: { node: ProcessNode }) {
  const p = node.process;
  const protectedTarget = p.protection.status === "protected";
  const protectionReason =
    p.protection.status === "protected" ? p.protection.reason : "";
  const sockets = node.sockets;
  const shown = sockets.slice(0, 5);
  const accent = node.isSelected ? TOPOLOGY_COLORS.selected : node.haloColor;
  return (
    <div>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div
            className="text-[0.523rem] font-bold tracking-[0.14em]"
            style={{ color: accent }}
          >
            {node.haloLabel}
          </div>
          <div className="mt-0.5 truncate text-[0.849rem] font-semibold" style={{ color: "#F1F5F9" }}>
            {p.name}
          </div>
          <div className="mt-0.5 font-mono text-[0.555rem]" style={{ color: "#7D8EA3" }}>
            PID {p.key.pid} ·{" "}
            {p.ecoQos === "eco"
              ? "ECOQOS ON"
              : p.ecoQos === "normal"
                ? "ECOQOS NORMAL"
                : "ECOQOS UNKNOWN"}
            {p.isElevated ? " · ELEVATED" : ""}
          </div>
        </div>
        {node.isSelected && (
          <span
            className="shrink-0 px-1.5 py-0.5 font-mono text-[0.523rem] font-bold"
            style={{
              border: "1px solid rgba(255,85,0,0.55)",
              background: "rgba(255,85,0,0.10)",
              color: "#FFB48A",
            }}
          >
            SELECTED
          </span>
        )}
      </div>
      <div
        className="mt-2 flex items-center gap-1.5 px-2 py-1.5"
        style={{
          background: protectedTarget
            ? "rgba(245,158,11,0.10)"
            : "rgba(16,185,129,0.07)",
          border: `1px solid ${protectedTarget ? "rgba(245,158,11,0.35)" : "rgba(16,185,129,0.22)"}`,
        }}
      >
        {protectedTarget ? (
          <ShieldAlert size={12} color={TOPOLOGY_COLORS.protected} />
        ) : (
          <ShieldCheck size={12} color={TOPOLOGY_COLORS.eco} />
        )}
        <span
          className="text-[0.555rem] font-semibold leading-tight"
          style={{ color: protectedTarget ? "#F5B94A" : "#7FD6A4" }}
        >
          {protectedTarget
            ? `Protected Target · ${protectionReason} · observation only`
            : "Standard Target · control enabled"}
        </span>
      </div>
      <div className="mt-2 grid grid-cols-3 gap-1.5">
        <StatCell
          label="CPU"
          value={`${p.cpuPercent.toFixed(1)}%`}
          accent={p.cpuPercent >= 50 ? TOPOLOGY_COLORS.selected : undefined}
        />
        <StatCell label="RAM" value={`${(p.memoryBytes / 1073741824).toFixed(2)} GB`} />
        <StatCell label="THREADS" value={String(p.threadCount)} />
      </div>
      <div
        className="mt-2 flex items-center justify-between text-[0.523rem] font-bold tracking-[0.12em]"
        style={{ color: "#5F6F82" }}
      >
        <span>SOCKETS IN VIEW</span>
        <span style={{ color: "#93A4B8" }}>{sockets.length}</span>
      </div>
      <div className="mt-1 flex flex-col gap-1">
        {shown.map((s, i) => {
          const scope = socketScope(s);
          const meta = SCOPE_META[scope];
          const rawEndpoint = formatAddressPort(s.remoteAddr ?? "—", s.remotePort ?? 0);
          const primary =
            scope === "listen"
              ? `LISTEN ${formatAddressPort(s.localAddr, s.localPort)}`
              : s.remoteResolved?.hostname ?? rawEndpoint;
          return (
            <div
              key={`${s.protocol}-${s.localAddr}-${s.localPort}-${s.remoteAddr ?? ""}-${s.remotePort ?? 0}-${i}`}
              className="flex items-center gap-1.5 text-[0.588rem]"
            >
              <ScopeDot scope={scope} />
              <span
                className="w-[2.091rem] shrink-0 font-mono text-[0.49rem]"
                style={{ color: meta.color }}
              >
                {s.protocol.toUpperCase()}
              </span>
              <span
                className="min-w-0 flex-1 truncate font-mono"
                style={{ color: "#D5DFEA" }}
                title={scope === "listen" ? primary : rawEndpoint}
              >
                {primary}
              </span>
              <span
                className="shrink-0 font-mono text-[0.49rem]"
                style={{ color: meta.color }}
              >
                {meta.shortLabel}
              </span>
              {s.state && (
                <span
                  className="shrink-0 font-mono text-[0.49rem]"
                  style={{ color: "#6F8096" }}
                >
                  {shortSocketState(s.state)}
                </span>
              )}
            </div>
          );
        })}
        {sockets.length === 0 && (
          <div className="text-[0.588rem]" style={{ color: "#64748B" }}>
            No sockets pass the active filters.
          </div>
        )}
        {sockets.length > shown.length && (
          <div className="font-mono text-[0.523rem]" style={{ color: "#7D8EA3" }}>
            +{sockets.length - shown.length} more sockets
          </div>
        )}
      </div>
      <div
        className="mt-2 border-t pt-1.5 text-[0.523rem] font-bold tracking-[0.12em]"
        style={{ borderColor: "#1B222C", color: "#FF9A66" }}
      >
        CLICK TO INSPECT IN DRAWER
      </div>
    </div>
  );
}

function EndpointTooltip({ node, graph }: { node: EndpointNode; graph: TopologyGraph }) {
  const meta = SCOPE_META[node.scope];
  const owners = node.processKeys
    .map((key) => graph.nodeById.get(`${PROCESS_ID_PREFIX}${key}`))
    .filter((n): n is ProcessNode => n !== undefined && n.kind === "process");
  const shownSockets = node.sockets.slice(0, 4);
  return (
    <div>
      <div className="flex items-center justify-between gap-2">
        <div
          className="flex items-center gap-1.5 text-[0.523rem] font-bold tracking-[0.14em]"
          style={{ color: meta.color }}
        >
          <ScopeDot scope={node.scope} size={8} />
          {meta.label}
        </div>
        <span className="font-mono text-[0.523rem]" style={{ color: "#6F8096" }}>
          {node.processKeys.length} PROC OWNER{node.processKeys.length === 1 ? "" : "S"}
        </span>
      </div>
      {node.hostname ? (
        <>
          <div
            className="mt-1 break-all font-mono text-[0.849rem] font-semibold"
            style={{ color: "#F1F5F9" }}
          >
            {node.hostname}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            {node.providerGroup && (
              <span className={`provider-pill ${providerTone(node.providerGroup)}`}>
                {node.providerGroup}
              </span>
            )}
            <span className="font-mono text-[0.555rem]" style={{ color: "#7D8EA3" }}>
              {formatAddressPort(node.address, node.port)}
            </span>
          </div>
        </>
      ) : (
        <>
          <div
            className="mt-1 break-all font-mono text-[0.849rem] font-semibold"
            style={{ color: "#F1F5F9" }}
          >
            {formatAddressPort(node.address, node.port)}
          </div>
          {node.providerGroup && (
            <div className="mt-1">
              <span className={`provider-pill ${providerTone(node.providerGroup)}`}>
                {node.providerGroup}
              </span>
            </div>
          )}
        </>
      )}
      <div className="mt-1 font-mono text-[0.555rem]" style={{ color: "#7D8EA3" }}>
        {node.protocols.map((p) => p.toUpperCase()).join(" / ")} · {node.socketCount} SOCKET
        {node.socketCount === 1 ? "" : "S"}
        {node.establishedCount > 0 ? ` · ${node.establishedCount} ESTABLISHED` : ""}
        {node.states.length > 0
          ? ` · ${node.states.map((s) => s.toUpperCase()).join("/")}`
          : ""}
      </div>
      <div className="mt-2 text-[0.523rem] font-bold tracking-[0.12em]" style={{ color: "#5F6F82" }}>
        CONNECTED PROCESSES
      </div>
      <div className="mt-1 flex flex-col gap-1">
        {owners.map((owner) => (
          <div key={owner.id} className="flex items-center gap-1.5 text-[0.621rem]">
            <span
              className="h-1.5 w-1.5 shrink-0 rounded-full"
              style={{
                background: owner.haloColor,
                boxShadow: `0 0 6px ${hexToRgba(owner.haloColor, 0.6)}`,
              }}
            />
            <span
              className="truncate"
              style={{ color: owner.isSelected ? "#FFE4D1" : "#D5DFEA" }}
            >
              {owner.process.name}
            </span>
            <span className="ml-auto shrink-0 font-mono text-[0.523rem]" style={{ color: "#6F8096" }}>
              PID {owner.process.key.pid}
            </span>
          </div>
        ))}
      </div>
      {node.sockets.length > 0 && (
        <>
          <div
            className="mt-2 text-[0.523rem] font-bold tracking-[0.12em]"
            style={{ color: "#5F6F82" }}
          >
            SOCKETS
          </div>
          <div className="mt-1 flex flex-col gap-1">
            {shownSockets.map((s, i) => (
              <div
                key={`${s.protocol}-${s.localPort}-${i}`}
                className="flex items-center gap-1.5 font-mono text-[0.555rem]"
              >
                <span style={{ color: meta.color, width: 30, flex: "none" }}>
                  {s.protocol.toUpperCase()}
                </span>
                <span className="min-w-0 flex-1 truncate" style={{ color: "#A9B8C9" }}>
                  {formatAddressPort(s.localAddr, s.localPort)} →{" "}
                  {s.remoteAddr
                    ? formatAddressPort(s.remoteAddr, s.remotePort ?? 0)
                    : "LISTEN"}
                </span>
              </div>
            ))}
            {node.sockets.length > shownSockets.length && (
              <div className="font-mono text-[0.523rem]" style={{ color: "#7D8EA3" }}>
                +{node.sockets.length - shownSockets.length} more
              </div>
            )}
          </div>
        </>
      )}
      <div
        className="mt-2 border-t pt-1.5 text-[0.523rem] font-bold tracking-[0.12em]"
        style={{ borderColor: "#1B222C", color: "#7DD3FC" }}
      >
        CLICK TO SELECT OWNING PROCESS
      </div>
    </div>
  );
}

function ClusterTooltip({ node }: { node: ClusterNode }) {
  return (
    <div>
      <div className="flex items-center justify-between gap-2">
        <div className="text-[0.523rem] font-bold tracking-[0.14em]" style={{ color: "#94A3B8" }}>
          COLLAPSED ENDPOINTS
        </div>
        <span className="font-mono text-[0.523rem]" style={{ color: "#6F8096" }}>
          ×{node.hiddenCount}
        </span>
      </div>
      <div className="mt-1 text-[0.849rem] font-semibold" style={{ color: "#F1F5F9" }}>
        +{node.hiddenCount} more
      </div>
      <div className="mt-0.5 truncate text-[0.588rem]" style={{ color: "#7D8EA3" }}>
        {node.processName}
      </div>
      <div className="mt-2 flex flex-col gap-1">
        {node.hidden.slice(0, 8).map((h, i) => {
          const meta = SCOPE_META[h.scope];
          return (
            <div
              key={`${h.scope}-${h.address}-${h.port}-${i}`}
              className="flex items-center gap-1.5 font-mono text-[0.555rem]"
            >
              <ScopeDot scope={h.scope} size={6} />
              <span
                className="min-w-0 flex-1 truncate"
                style={{ color: "#C8D4E2" }}
                title={formatAddressPort(h.address, h.port)}
              >
                {h.hostname
                  ? h.providerGroup
                    ? `${compactProviderLabel(h.providerGroup) ?? h.providerGroup} · ${h.hostname}`
                    : h.hostname
                  : h.providerGroup
                    ? `${compactProviderLabel(h.providerGroup) ?? h.providerGroup} (${h.socketCount})`
                    : formatAddressPort(h.address, h.port)}
              </span>
              <span style={{ color: meta.color }}>{meta.shortLabel}</span>
              <span style={{ color: "#6F8096" }}>×{h.socketCount}</span>
            </div>
          );
        })}
        {node.hidden.length > 8 && (
          <div className="font-mono text-[0.523rem]" style={{ color: "#7D8EA3" }}>
            +{node.hidden.length - 8} more endpoints
          </div>
        )}
      </div>
      <div
        className="mt-2 border-t pt-1.5 text-[0.523rem] font-bold tracking-[0.12em]"
        style={{ borderColor: "#1B222C", color: "#93C5FD" }}
      >
        SELECT OR SEARCH TO EXPAND ALL
      </div>
    </div>
  );
}

function HostTooltip({
  node,
  system,
  gpu,
}: {
  node: HostNode;
  system: SystemInfo | null;
  gpu: GpuSnapshot | null;
}) {
  const s = node.summary;
  const gpuAvailable = Boolean(gpu?.available);
  const gpuName = gpuAvailable ? (gpu?.name?.trim() || null) : null;
  const gpuTempC = gpuAvailable ? (gpu?.temperatureC ?? null) : null;
  const gpuUtilPct = gpuAvailable ? (gpu?.utilizationGpuPct ?? null) : null;
  const cpuName = system?.cpuName?.trim() || null;
  const osName = system?.osName?.trim() || null;
  const osBuild = system?.osBuild?.trim() || null;
  const hostname = system?.hostname?.trim() || null;
  const cpuShort = shortenHardwareName(cpuName, 24) ?? "—";
  const osShort = shortenHardwareName(osName, 22) ?? "—";
  return (
    <div>
      <div className="flex items-center justify-between gap-2">
        <div
          className="text-[0.523rem] font-bold tracking-[0.14em]"
          style={{ color: TOPOLOGY_COLORS.host }}
        >
          HOST CORE
        </div>
        <span className="font-mono text-[0.523rem]" style={{ color: "#6F8096" }}>
          ENGINE PID {s.enginePid}
        </span>
      </div>
      <div className="mt-1 text-[0.849rem] font-semibold" style={{ color: "#F1F5F9" }}>
        {hostname ?? "THIS PC"}
      </div>
      <div className="mt-0.5 font-mono text-[0.555rem]" style={{ color: "#7D8EA3" }}>
        {s.elevated ? "ELEVATED ENGINE" : "STANDARD ENGINE"} · {s.connectedProcesses} ACTIVE
        PROCESSES
      </div>
      <div className="mt-2 grid grid-cols-3 gap-1.5">
        <StatCell label="CPU" value={`${s.cpuPercent.toFixed(1)}%`} />
        <StatCell
          label="RAM"
          value={`${(s.memoryUsedBytes / 1073741824).toFixed(1)} / ${(s.memoryTotalBytes / 1073741824).toFixed(1)} GB`}
        />
        <StatCell
          label="GPU TEMP"
          value={gpuTempC != null ? `${Math.round(gpuTempC)}°C` : "—"}
          accent={TOPOLOGY_COLORS.host}
        />
      </div>
      <div className="mt-1.5 grid grid-cols-2 gap-1.5">
        <StatCell label="CPU MODEL" value={cpuShort} title={cpuName ?? undefined} />
        <StatCell
          label="LOGICAL CORES"
          value={system?.logicalCores != null ? String(system.logicalCores) : "—"}
        />
        <StatCell
          label="OS"
          value={osShort}
          title={osName ? `${osName}${osBuild ? ` · build ${osBuild}` : ""}` : undefined}
        />
        <StatCell label="HOSTNAME" value={hostname ?? "—"} />
        <StatCell label="GPU" value={shortGpuName(gpuName)} title={gpuName ?? undefined} />
        <StatCell
          label="GPU LOAD"
          value={gpuUtilPct != null ? `${Math.round(gpuUtilPct)}%` : "—"}
        />
        <StatCell
          label="POLICY OWNER"
          value={POLICY_LABELS[s.policyOwner]}
          accent={TOPOLOGY_COLORS.protected}
        />
        <StatCell
          label="PROTECTED TARGETS"
          value={String(s.protectedTargetCount)}
          accent={TOPOLOGY_COLORS.protected}
        />
      </div>
    </div>
  );
}

function TooltipContent({
  node,
  graph,
  system,
  gpu,
}: {
  node: TopologyNode;
  graph: TopologyGraph;
  system: SystemInfo | null;
  gpu: GpuSnapshot | null;
}) {
  if (node.kind === "process") return <ProcessTooltip node={node} />;
  if (node.kind === "endpoint") return <EndpointTooltip node={node} graph={graph} />;
  if (node.kind === "cluster") return <ClusterTooltip node={node} />;
  return <HostTooltip node={node} system={system} gpu={gpu} />;
}

function ToggleChip({
  label,
  active,
  color,
  onClick,
  title,
}: {
  label: string;
  active: boolean;
  color: string;
  onClick: () => void;
  title?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      aria-pressed={active}
      className="flex h-[1.5rem] shrink-0 items-center gap-1.5 px-1.5 text-[0.555rem] font-semibold tracking-[0.04em] transition-colors"
      style={{
        color: active ? "#E8EFF7" : "#7C8A9D",
        background: active ? hexToRgba(color, 0.14) : "rgba(13, 16, 21, 0.65)",
        border: `1px solid ${active ? hexToRgba(color, 0.55) : "#202833"}`,
        whiteSpace: "nowrap",
        cursor: "pointer",
      }}
    >
      <span
        style={{
          width: 5,
          height: 5,
          borderRadius: "50%",
          background: active ? color : "#3B4757",
          boxShadow: active ? `0 0 6px ${hexToRgba(color, 0.7)}` : undefined,
          flex: "none",
        }}
      />
      {label}
    </button>
  );
}

function Legend() {
  const scopes: Array<{ scope: EndpointScope; label: string }> = [
    { scope: "wan", label: "WAN" },
    { scope: "tailscale", label: "TS" },
    { scope: "lan", label: "LAN" },
    { scope: "loopback", label: "Loop" },
    { scope: "listen", label: "Listen" },
  ];
  const halos: Array<{ label: string; color: string }> = [
    { label: "Selected", color: TOPOLOGY_COLORS.selected },
    { label: "Protected", color: TOPOLOGY_COLORS.protected },
    { label: "Eco", color: TOPOLOGY_COLORS.eco },
    { label: "Ext", color: TOPOLOGY_COLORS.network },
  ];
  return (
    <>
      {scopes.map(({ scope, label }) => (
        <span
          key={scope}
          className="flex shrink-0 items-center gap-1 text-[0.49rem] font-bold tracking-[0.08em]"
          style={{ color: "#8A99AC" }}
        >
          <ScopeDot scope={scope} size={6} />
          {label.toUpperCase()}
        </span>
      ))}
      <span className="h-2.5 w-px shrink-0" style={{ background: "#222B37" }} />
      {halos.map((h) => (
        <span
          key={h.label}
          className="flex shrink-0 items-center gap-1 text-[0.49rem] font-bold tracking-[0.08em]"
          style={{ color: "#8A99AC" }}
        >
          <span
            style={{
              display: "inline-block",
              width: 6,
              height: 6,
              borderRadius: "50%",
              border: `1.5px solid ${h.color}`,
              boxShadow: `0 0 5px ${hexToRgba(h.color, 0.5)}`,
              flex: "none",
            }}
          />
          {h.label.toUpperCase()}
        </span>
      ))}
    </>
  );
}

export function TopologyView({
  snapshot,
  selectedKey,
  onSelectProcess,
}: TopologyViewProps): JSX.Element {
  const [filters, setFilters] = useState<TopologyFilters>(DEFAULT_TOPOLOGY_FILTERS);
  const [freezeLayout, setFreezeLayout] = useState(false);
  const [flowPaused, setFlowPaused] = useState(false);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [zoomPct, setZoomPct] = useState(100);

  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const sizeRef = useRef({ w: 0, h: 0 });
  const viewRef = useRef<ViewState>({
    scale: 1,
    tx: 0,
    ty: 0,
    fitted: false,
    userInteracted: false,
  });
  const graphRef = useRef<TopologyGraph | null>(null);
  const liveNodesRef = useRef<Map<string, LiveNode>>(new Map());
  const frozenTargetsRef = useRef<Map<string, { x: number; y: number }>>(new Map());
  const prevFrozenRef = useRef(false);
  const lastFitCountRef = useRef(-1);
  const hoverIdRef = useRef<string | null>(null);
  const pointerRef = useRef({ x: 0, y: 0 });
  const dragRef = useRef<DragState | null>(null);
  const flowTimeRef = useRef(0);
  const flowPausedRef = useRef(false);
  const freezeLayoutRef = useRef(false);
  const systemRef = useRef<SystemInfo | null>(null);
  const gpuRef = useRef<GpuSnapshot | null>(null);
  systemRef.current = snapshot?.system ?? null;
  gpuRef.current = snapshot?.gpu ?? null;

  const graph = useMemo(
    () => buildTopologyGraph(snapshot, selectedKey, filters),
    [snapshot, selectedKey, filters],
  );

  const fitView = useCallback((target?: TopologyGraph | null) => {
    const g = target ?? graphRef.current;
    const { w, h } = sizeRef.current;
    if (!g || g.nodes.length === 0 || w <= 0 || h <= 0) {
      viewRef.current = {
        scale: 1,
        tx: w / 2,
        ty: h / 2,
        fitted: true,
        userInteracted: false,
      };
      setZoomPct(100);
      return;
    }
    const { bounds } = g;
    const bw = Math.max(1, bounds.maxX - bounds.minX);
    const bh = Math.max(1, bounds.maxY - bounds.minY);
    const padLeft = TOPOLOGY_SAFE_INSETS.left;
    const padRight = TOPOLOGY_SAFE_INSETS.right;
    const padTop = TOPOLOGY_SAFE_INSETS.top;
    const padBottom = TOPOLOGY_SAFE_INSETS.bottom;
    const availW = Math.max(40, w - padLeft - padRight);
    const availH = Math.max(40, h - padTop - padBottom);
    const scale = clamp(Math.min(availW / bw, availH / bh), 0.2, 1.6);
    const cx = (bounds.minX + bounds.maxX) / 2;
    const cy = (bounds.minY + bounds.maxY) / 2;
    viewRef.current = {
      scale,
      tx: padLeft + availW / 2 - cx * scale,
      ty: padTop + availH / 2 - cy * scale,
      fitted: true,
      userInteracted: false,
    };
    setZoomPct(Math.round(scale * 100));
  }, []);

  useEffect(() => {
    graphRef.current = graph;
    const prev = liveNodesRef.current;
    const next = new Map<string, LiveNode>();
    const wasFrozen = prevFrozenRef.current;
    if (freezeLayout && !wasFrozen) {
      for (const [id, live] of prev) {
        frozenTargetsRef.current.set(id, { x: live.x, y: live.y });
      }
    } else if (!freezeLayout && wasFrozen) {
      frozenTargetsRef.current.clear();
    }
    prevFrozenRef.current = freezeLayout;
    freezeLayoutRef.current = freezeLayout;

    for (const node of graph.nodes) {
      let tx = node.x;
      let ty = node.y;
      if (freezeLayout) {
        const frozen = frozenTargetsRef.current.get(node.id);
        if (frozen) {
          tx = frozen.x;
          ty = frozen.y;
        } else {
          frozenTargetsRef.current.set(node.id, { x: tx, y: ty });
        }
      }
      const existing = prev.get(node.id);
      if (existing) {
        next.set(node.id, {
          node,
          x: existing.x,
          y: existing.y,
          alpha: existing.alpha,
        });
      } else {
        next.set(node.id, { node, x: tx, y: ty, alpha: 0 });
      }
    }
    liveNodesRef.current = next;

    if (hoverIdRef.current && !graph.nodeById.has(hoverIdRef.current)) {
      hoverIdRef.current = null;
      setHoveredId(null);
    }

    const view = viewRef.current;
    if (
      sizeRef.current.w > 0 &&
      graph.nodes.length > 0 &&
      !view.userInteracted &&
      !freezeLayout &&
      (!view.fitted || lastFitCountRef.current !== graph.nodes.length)
    ) {
      fitView(graph);
      lastFitCountRef.current = graph.nodes.length;
    }
  }, [graph, freezeLayout, fitView]);

  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return;
    const resize = () => {
      const rect = container.getBoundingClientRect();
      const w = Math.max(1, Math.floor(rect.width));
      const h = Math.max(1, Math.floor(rect.height));
      const dpr = Math.min(2.5, window.devicePixelRatio || 1);
      sizeRef.current = { w, h };
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
      if (!viewRef.current.userInteracted) {
        fitView();
        lastFitCountRef.current = graphRef.current?.nodes.length ?? -1;
      }
    };
    const observer = new ResizeObserver(resize);
    observer.observe(container);
    resize();
    return () => observer.disconnect();
  }, [fitView]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const mx = event.clientX - rect.left;
      const my = event.clientY - rect.top;
      const view = viewRef.current;
      const factor = Math.exp(-event.deltaY * 0.0015);
      const nextScale = clamp(view.scale * factor, 0.22, 4.5);
      const ratio = nextScale / view.scale;
      view.tx = mx - (mx - view.tx) * ratio;
      view.ty = my - (my - view.ty) * ratio;
      view.scale = nextScale;
      view.userInteracted = true;
      setZoomPct(Math.round(nextScale * 100));
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", onWheel);
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    let frameId = 0;
    let lastTs = performance.now();
    const loop = (ts: number) => {
      frameId = window.requestAnimationFrame(loop);
      const dt = Math.min(0.05, Math.max(0, (ts - lastTs) / 1000));
      lastTs = ts;
      if (!flowPausedRef.current) flowTimeRef.current += dt;
      const liveNodes = liveNodesRef.current;
      const lerp = 1 - Math.exp(-dt * 9.5);
      for (const live of liveNodes.values()) {
        let tx = live.node.x;
        let ty = live.node.y;
        if (freezeLayoutRef.current) {
          const frozen = frozenTargetsRef.current.get(live.node.id);
          if (frozen) {
            tx = frozen.x;
            ty = frozen.y;
          } else {
            tx = live.x;
            ty = live.y;
          }
        }
        live.x += (tx - live.x) * lerp;
        live.y += (ty - live.y) * lerp;
        if (live.alpha < 1) {
          live.alpha = Math.min(1, live.alpha + dt * 3.4);
        }
      }
      const { w, h } = sizeRef.current;
      if (w <= 0 || h <= 0) return;
      const dpr = Math.min(2.5, window.devicePixelRatio || 1);
      const expectedW = Math.round(w * dpr);
      const expectedH = Math.round(h * dpr);
      if (canvas.width !== expectedW || canvas.height !== expectedH) {
        canvas.width = expectedW;
        canvas.height = expectedH;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const graphNow = graphRef.current;
      if (!graphNow) {
        ctx.fillStyle = TOPOLOGY_COLORS.bg;
        ctx.fillRect(0, 0, w, h);
        return;
      }
      drawScene(
        ctx,
        w,
        h,
        viewRef.current,
        liveNodes,
        graphNow,
        hoverIdRef.current,
        flowTimeRef.current,
        systemRef.current,
        gpuRef.current,
      );
    };
    frameId = window.requestAnimationFrame(loop);
    return () => window.cancelAnimationFrame(frameId);
  }, []);

  const hitTest = useCallback((clientX: number, clientY: number): string | null => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    const sx = clientX - rect.left;
    const sy = clientY - rect.top;
    const view = viewRef.current;
    let bestId: string | null = null;
    let bestDist = Infinity;
    for (const [id, live] of liveNodesRef.current) {
      if (live.alpha < 0.2) continue;
      const nx = live.x * view.scale + view.tx;
      const ny = live.y * view.scale + view.ty;
      const minR =
        live.node.kind === "host" ? 18 : live.node.kind === "process" ? 6.5 : 5.5;
      const r = Math.max(minR, live.node.radius * view.scale) + 8;
      const dx = sx - nx;
      const dy = sy - ny;
      const d2 = dx * dx + dy * dy;
      if (d2 <= r * r && d2 < bestDist) {
        bestDist = d2;
        bestId = id;
      }
    }
    return bestId;
  }, []);

  const updateHover = useCallback((id: string | null) => {
    if (hoverIdRef.current === id) return;
    hoverIdRef.current = id;
    setHoveredId(id);
  }, []);

  const positionTooltip = useCallback((px: number, py: number) => {
    const el = tooltipRef.current;
    if (!el) return;
    const { w, h } = sizeRef.current;
    const tw = el.offsetWidth;
    const th = el.offsetHeight;
    let x = px + 20;
    let y = py + 18;
    if (x + tw > w - 10) x = px - tw - 18;
    if (y + th > h - 10) y = h - th - 10;
    x = clamp(x, 10, Math.max(10, w - tw - 10));
    y = clamp(y, 10, Math.max(10, h - th - 10));
    el.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
  }, []);

  const selectNode = useCallback(
    (node: TopologyNode) => {
      if (node.kind === "process") {
        onSelectProcess(node.process);
        return;
      }
      if (node.kind === "cluster") {
        const procNode = graphRef.current?.nodeById.get(
          `${PROCESS_ID_PREFIX}${node.processKey}`,
        );
        if (procNode && procNode.kind === "process") onSelectProcess(procNode.process);
        return;
      }
      if (node.kind === "endpoint") {
        const g = graphRef.current;
        if (!g) return;
        for (const key of node.processKeys) {
          const procNode = g.nodeById.get(`${PROCESS_ID_PREFIX}${key}`);
          if (procNode && procNode.kind === "process") {
            onSelectProcess(procNode.process);
            return;
          }
        }
      }
    },
    [onSelectProcess],
  );

  const handlePointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (event.button !== 0) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    try {
      canvas.setPointerCapture(event.pointerId);
    } catch {
      // Capture can fail if the pointer was already released.
    }
    const view = viewRef.current;
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startTx: view.tx,
      startTy: view.ty,
      moved: false,
      hitId: hitTest(event.clientX, event.clientY),
    };
    canvas.style.cursor = "grabbing";
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const px = event.clientX - rect.left;
    const py = event.clientY - rect.top;
    pointerRef.current = { x: px, y: py };
    const drag = dragRef.current;
    if (drag && drag.pointerId === event.pointerId) {
      const dx = event.clientX - drag.startX;
      const dy = event.clientY - drag.startY;
      if (!drag.moved && Math.hypot(dx, dy) > 3) {
        drag.moved = true;
        updateHover(null);
      }
      if (drag.moved) {
        const view = viewRef.current;
        view.tx = drag.startTx + dx;
        view.ty = drag.startTy + dy;
        view.userInteracted = true;
      }
      return;
    }
    const hitId = hitTest(event.clientX, event.clientY);
    updateHover(hitId);
    canvas.style.cursor = hitId ? "pointer" : "grab";
    if (hitId) positionTooltip(px, py);
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    const drag = dragRef.current;
    if (!canvas || !drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    try {
      canvas.releasePointerCapture(event.pointerId);
    } catch {
      // Ignore release failures.
    }
    if (!drag.moved && drag.hitId) {
      const node = graphRef.current?.nodeById.get(drag.hitId);
      if (node) selectNode(node);
    }
    const rect = canvas.getBoundingClientRect();
    const px = event.clientX - rect.left;
    const py = event.clientY - rect.top;
    pointerRef.current = { x: px, y: py };
    const hitId = hitTest(event.clientX, event.clientY);
    updateHover(hitId);
    canvas.style.cursor = hitId ? "pointer" : "grab";
    if (hitId) positionTooltip(px, py);
  };

  const handlePointerCancel = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current;
    if (drag && drag.pointerId === event.pointerId) dragRef.current = null;
    updateHover(null);
    const canvas = canvasRef.current;
    if (canvas) canvas.style.cursor = "grab";
  };

  const handlePointerLeave = () => {
    if (dragRef.current) return;
    updateHover(null);
    const canvas = canvasRef.current;
    if (canvas) canvas.style.cursor = "grab";
  };

  const toggleFlow = useCallback(() => {
    setFlowPaused((prev) => {
      const next = !prev;
      flowPausedRef.current = next;
      return next;
    });
  }, []);

  const toggleFreeze = useCallback(() => {
    setFreezeLayout((prev) => {
      const next = !prev;
      freezeLayoutRef.current = next;
      return next;
    });
  }, []);

  const updateFilters = useCallback((patch: Partial<TopologyFilters>) => {
    setFilters((prev) => ({ ...prev, ...patch }));
  }, []);

  const resetView = useCallback(() => {
    fitView(graphRef.current);
    lastFitCountRef.current = graphRef.current?.nodes.length ?? -1;
  }, [fitView]);

  useLayoutEffect(() => {
    if (hoveredId) positionTooltip(pointerRef.current.x, pointerRef.current.y);
  }, [hoveredId, graph, positionTooltip]);

  const hoveredNode = hoveredId ? (graph.nodeById.get(hoveredId) ?? null) : null;
  const captureLabel = snapshot
    ? new Date(snapshot.capturedAtMs).toLocaleTimeString([], { hour12: false })
    : "—";
  const system = snapshot?.system ?? null;
  const gpu = snapshot?.gpu ?? null;
  const cpuName = system?.cpuName?.trim() || null;
  const osName = system?.osName?.trim() || null;
  const hostname = system?.hostname?.trim() || null;
  const gpuOnline = Boolean(gpu?.available);
  const gpuName = gpuOnline ? (gpu?.name?.trim() || null) : null;
  const systemTitle = [
    `Host: ${hostname ?? "unavailable"}`,
    `CPU: ${cpuName ?? "unavailable"}${
      system?.logicalCores != null ? ` (${system.logicalCores} logical cores)` : ""
    }`,
    `OS: ${osName ?? "unavailable"}${
      system?.osBuild ? ` · build ${system.osBuild}` : ""
    }`,
    `GPU: ${gpuName ?? "unavailable"}`,
  ].join("\n");

  return (
    <section
      ref={containerRef}
      className="relative h-full min-h-0 w-full min-w-0 flex-1 overflow-hidden"
      style={{ background: TOPOLOGY_COLORS.bg, border: "1px solid #1B212A" }}
    >
      <canvas
        ref={canvasRef}
        className="absolute inset-0 block h-full w-full"
        style={{ cursor: "grab", touchAction: "none", userSelect: "none" }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        onPointerLeave={handlePointerLeave}
      />

      <div
        className="pointer-events-auto absolute left-3 right-3 top-3 z-10 flex items-center gap-2 px-2"
        style={{
          height: 40,
          flexWrap: "nowrap",
          whiteSpace: "nowrap",
          background: "rgba(9, 11, 14, 0.88)",
          border: "1px solid #1C232E",
          backdropFilter: "blur(10px)",
          overflow: "hidden",
        }}
      >
        <span
          className="mr-0.5 flex shrink-0 items-center gap-1.5 text-[0.523rem] font-bold tracking-[0.14em]"
          style={{ color: "#7D8EA3" }}
        >
          <span
            style={{
              width: 5,
              height: 5,
              borderRadius: "50%",
              background: TOPOLOGY_COLORS.wan,
              boxShadow: `0 0 8px ${TOPOLOGY_COLORS.wan}`,
              flex: "none",
            }}
          />
          TOPOLOGY
        </span>
        <div
          className="flex shrink-0 items-center gap-1.5"
          style={{ flexWrap: "nowrap" }}
        >
          <ToggleChip
            label="Established"
            active={filters.establishedOnly}
            color={TOPOLOGY_COLORS.wan}
            onClick={() => updateFilters({ establishedOnly: !filters.establishedOnly })}
            title="Show only established or connected sockets"
          />
          <ToggleChip
            label="WAN"
            active={filters.externalOnly}
            color={TOPOLOGY_COLORS.network}
            onClick={() => updateFilters({ externalOnly: !filters.externalOnly })}
            title="Show only WAN and Tailscale endpoints"
          />
          <ToggleChip
            label="Loopback"
            active={filters.showLoopback}
            color="#94A3B8"
            onClick={() => updateFilters({ showLoopback: !filters.showLoopback })}
            title="Include 127.x / ::1 loopback endpoints"
          />
          <ToggleChip
            label="Listeners"
            active={filters.showListeners}
            color={TOPOLOGY_COLORS.listen}
            onClick={() => updateFilters({ showListeners: !filters.showListeners })}
            title="Include listening ports"
          />
          <ToggleChip
            label="Freeze"
            active={freezeLayout}
            color={TOPOLOGY_COLORS.protected}
            onClick={toggleFreeze}
            title="Freeze node positions while telemetry updates"
          />
        </div>
        <div
          className="ml-auto flex min-w-0 flex-1 items-center justify-end gap-1.5"
          style={{ flexWrap: "nowrap" }}
        >
          <div
            className="flex h-[1.5rem] min-w-0 flex-1 items-center gap-1.5 px-2"
            style={{
              flex: "1 1 140px",
              maxWidth: 230,
              background: "rgba(9, 11, 14, 0.9)",
              border: `1px solid ${filters.search ? hexToRgba(TOPOLOGY_COLORS.wan, 0.5) : "#1C232E"}`,
            }}
          >
            <Search size={12} color={filters.search ? TOPOLOGY_COLORS.wan : "#687487"} />
            <input
              aria-label="Spotlight topology"
              placeholder="Spotlight process, IP or hostname…"
              value={filters.search}
              onChange={(event) => updateFilters({ search: event.target.value })}
              className="min-w-0 flex-1 border-0 bg-transparent p-0 text-[0.62rem] outline-none"
              style={{ color: "#ECEFF4" }}
            />
            {filters.search && (
              <button
                type="button"
                aria-label="Clear spotlight"
                onClick={() => updateFilters({ search: "" })}
                className="px-0.5 text-[0.784rem] leading-none"
                style={{
                  color: "#7D8EA3",
                  background: "transparent",
                  border: 0,
                  cursor: "pointer",
                }}
              >
                ×
              </button>
            )}
          </div>
          <button
            type="button"
            onClick={toggleFlow}
            title={flowPaused ? "Resume pulse flow" : "Pause pulse flow"}
            className="flex h-[1.5rem] shrink-0 items-center gap-1.5 px-2 text-[0.555rem] font-semibold tracking-[0.04em]"
            style={{
              color: flowPaused ? "#F5B94A" : "#B6C3D3",
              background: flowPaused ? "rgba(245, 158, 11, 0.12)" : "rgba(9, 11, 14, 0.9)",
              border: `1px solid ${flowPaused ? "rgba(245, 158, 11, 0.45)" : "#1C232E"}`,
              cursor: "pointer",
              whiteSpace: "nowrap",
            }}
          >
            {flowPaused ? <Play size={11} /> : <Pause size={11} />}
            {flowPaused ? "Resume" : "Pause"}
          </button>
          <button
            type="button"
            onClick={resetView}
            title="Fit constellation to view"
            className="flex h-[1.5rem] shrink-0 items-center gap-1.5 px-2 text-[0.555rem] font-semibold tracking-[0.04em]"
            style={{
              color: "#B6C3D3",
              background: "rgba(9, 11, 14, 0.9)",
              border: "1px solid #1C232E",
              cursor: "pointer",
              whiteSpace: "nowrap",
            }}
          >
            <RotateCcw size={11} />
            Reset
          </button>
        </div>
      </div>

      <div
        className="pointer-events-none absolute z-10 font-mono"
        style={{
          left: 14,
          right: 14,
          bottom: 12,
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          gap: 16,
          minHeight: 32,
          padding: "6px 10px",
          background: "rgba(9, 11, 14, 0.88)",
          border: "1px solid #1C232E",
          backdropFilter: "blur(10px)",
          userSelect: "none",
          overflow: "hidden",
          whiteSpace: "nowrap",
        }}
      >
        <div
          className="flex min-w-0 flex-1 items-center gap-2.5 overflow-hidden"
          style={{ flexWrap: "nowrap", whiteSpace: "nowrap" }}
        >
          <Legend />
          {graph.stats.collapsedIdle > 0 && (
            <span
              className="flex shrink-0 items-center gap-1 text-[0.49rem] font-bold tracking-[0.08em]"
              style={{ color: "#7D8EA3" }}
              title={`${graph.stats.visibleProcesses}/${graph.stats.totalProcesses} processes shown`}
            >
              <span
                style={{
                  width: 5,
                  height: 5,
                  borderRadius: "50%",
                  background: "#64748B",
                  flex: "none",
                }}
              />
              +{graph.stats.collapsedIdle} IDLE
            </span>
          )}
        </div>
        <div
          className="min-w-0 shrink-0 truncate text-right text-[0.555rem] font-semibold tracking-[0.08em]"
          style={{ color: "#8FA0B5", maxWidth: "48%" }}
          title={`${systemTitle}\nCapture ${captureLabel} · ${freezeLayout ? "Layout frozen" : "Layout live"} · ${flowPaused ? "Flow paused" : "Flow live"}`}
        >
          {graph.stats.nodeCount} NODES · {graph.stats.arcCount} ARCS · ZOOM {zoomPct}% · HOST{" "}
          {hostname ?? "—"}
        </div>
      </div>

      {!snapshot && (
        <div className="pointer-events-none absolute inset-0 z-[5] flex items-center justify-center">
          <div
            className="px-5 py-4 text-center"
            style={{
              background: "rgba(10, 12, 16, 0.85)",
              border: "1px solid #1E2631",
              backdropFilter: "blur(8px)",
            }}
          >
            <div
              className="text-[0.523rem] font-bold tracking-[0.18em]"
              style={{ color: "#5F6F82" }}
            >
              TELEMETRY STANDBY
            </div>
            <div className="mt-1.5 text-[0.849rem] font-semibold" style={{ color: "#E2E8F0" }}>
              Awaiting live snapshot
            </div>
            <div className="mt-1 text-[0.588rem]" style={{ color: "#7D8EA3" }}>
              The Topology constellation renders once the local engine streams processes and
              sockets.
            </div>
          </div>
        </div>
      )}

      {snapshot && graph.searchActive && graph.matches.size === 0 && (
        <div
          className="pointer-events-none absolute left-1/2 top-1/2 z-[5] -translate-x-1/2 -translate-y-1/2 px-3 py-2 text-center"
          style={{
            background: "rgba(10, 12, 16, 0.88)",
            border: "1px solid #2A3341",
            backdropFilter: "blur(8px)",
          }}
        >
          <div className="text-[0.523rem] font-bold tracking-[0.16em]" style={{ color: "#F59E0B" }}>
            NO SPOTLIGHT MATCH
          </div>
          <div className="mt-1 font-mono text-[0.653rem]" style={{ color: "#CBD5E1" }}>
            “{filters.search.trim()}”
          </div>
        </div>
      )}

      {snapshot && !graph.searchActive && graph.stats.visibleProcesses === 0 && (
        <div
          className="pointer-events-none absolute left-1/2 top-1/2 z-[5] -translate-x-1/2 -translate-y-1/2 px-3 py-2 text-center"
          style={{
            background: "rgba(10, 12, 16, 0.88)",
            border: "1px solid #2A3341",
            backdropFilter: "blur(8px)",
          }}
        >
          <div className="text-[0.523rem] font-bold tracking-[0.16em]" style={{ color: "#94A3B8" }}>
            NO PROCESSES IN FOCUS
          </div>
          <div className="mt-1 text-[0.588rem]" style={{ color: "#7D8EA3" }}>
            Adjust filters or spotlight to widen the constellation.
          </div>
        </div>
      )}

      {hoveredNode && (
        <div
          key={hoveredNode.id}
          ref={tooltipRef}
          className="pointer-events-none absolute left-0 top-0 z-20 w-[20.648rem] p-3"
          style={{
            maxWidth: "calc(100% - 20px)",
            background: "rgba(10, 12, 16, 0.96)",
            border: "1px solid #232C38",
            borderTop: `2px solid ${
              hoveredNode.kind === "process" && hoveredNode.isSelected
                ? TOPOLOGY_COLORS.selected
                : hoveredNode.color
            }`,
            boxShadow: "0 18px 60px rgba(0, 0, 0, 0.72)",
            backdropFilter: "blur(10px)",
            willChange: "transform",
          }}
        >
          <TooltipContent
            node={hoveredNode}
            graph={graph}
            system={snapshot?.system ?? null}
            gpu={snapshot?.gpu ?? null}
          />
        </div>
      )}
    </section>
  );
}
