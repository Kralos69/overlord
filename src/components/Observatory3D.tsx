import { useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, JSX } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
import { RenderPass } from "three/examples/jsm/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/examples/jsm/postprocessing/UnrealBloomPass.js";
import { OutputPass } from "three/examples/jsm/postprocessing/OutputPass.js";
import type {
  EndpointScope,
  ProcessSnapshot,
  ProtectedReason,
  SocketSnapshot,
  TelemetrySnapshot,
} from "../types/protocol";

export interface Observatory3DProps {
  snapshot: TelemetrySnapshot | null;
  selectedKey: string | null; // `${pid}:${creationTime100ns}`
  onSelectProcess: (proc: ProcessSnapshot) => void;
}

type NetScope = "wan" | "tailscale" | "lan" | "listen";
type ProcVisualState = "selected" | "suspended" | "protected" | "network" | "eco" | "idle";
type PresetName = "isometric" | "overhead" | "core";

const BG = "#05070A";
const MONO = '"Cascadia Mono","JetBrains Mono","Consolas",ui-monospace,monospace';
const UI_SANS = '"Segoe UI Variable","Segoe UI",system-ui,sans-serif';

const CORE_Y = 2.4;
const INNER_ORBIT_RADIUS = 4.55;
const OUTER_ORBIT_RADIUS = 6.55;
const PROC_Y_MIN = 1.45;
const PROC_Y_MAX = 4.55;
const BEACON_RADIUS = 10.5;

const MAX_PROCESS_NODES = 28;
const INNER_TIER_CAP = 12;
const MAX_BEACONS = 18;
const MAX_ARCS = 56;
const MAX_CALLOUTS = 14;
const MAX_AUTO_PROCESS_CALLOUTS = 4;
const MAX_BEACON_CALLOUTS = 4;
const CALLOUT_SAFE_MARGIN = 12;
const CALLOUT_HUD_MARGIN = 12;
const CALLOUT_PILL_GAP = 6;

const COLOR_SELECTED = "#FF5500";
const COLOR_NETWORK = "#06B6D4";
const COLOR_ECO = "#10B981";
const COLOR_PROTECTED = "#F59E0B";
const COLOR_SUSPENDED_A = "#A855F7";
const COLOR_SUSPENDED_B = "#F59E0B";
const COLOR_IDLE = "#64748B";

const PROC_STATE_COLORS: Record<ProcVisualState, string> = {
  selected: COLOR_SELECTED,
  suspended: COLOR_SUSPENDED_A,
  protected: COLOR_PROTECTED,
  network: COLOR_NETWORK,
  eco: COLOR_ECO,
  idle: COLOR_IDLE,
};

const PROC_STATE_LABELS: Record<ProcVisualState, string> = {
  selected: "TARGET LOCKED",
  suspended: "SUSPENDED",
  protected: "PROTECTED ICE",
  network: "ACTIVE NET",
  eco: "ECOQOS",
  idle: "STANDARD",
};

const PROTECTED_REASON_LABELS: Record<ProtectedReason, string> = {
  systemCritical: "SYSTEM CRITICAL",
  protectedProcessLight: "PPL PROTECTED",
  antiCheatOrProtectedGame: "ANTI-CHEAT / GAME ICE",
  uncertainIdentity: "IDENTITY GUARD",
  selfProcess: "OVERLORD SELF",
};

const PROC_LEGEND: { state: ProcVisualState; label: string }[] = [
  { state: "selected", label: "TARGET LOCK" },
  { state: "network", label: "ACTIVE NET" },
  { state: "eco", label: "ECOQOS" },
  { state: "protected", label: "PROTECTED ICE" },
  { state: "suspended", label: "SUSPENDED" },
  { state: "idle", label: "STANDARD" },
];

const SCOPE_ORDER: NetScope[] = ["wan", "tailscale", "lan", "listen"];
const SCOPE_COLORS: Record<NetScope, string> = {
  wan: "#FF7A1A",
  tailscale: "#A78BFA",
  lan: "#22D3EE",
  listen: "#94A3B8",
};
const SCOPE_LABELS: Record<NetScope, string> = {
  wan: "WAN",
  tailscale: "TAILSCALE",
  lan: "LAN",
  listen: "LISTEN",
};
const SCOPE_SECTORS: Record<NetScope, { start: number; span: number; baseY: number }> = {
  wan: { start: -0.25, span: 2.35, baseY: 3.4 },
  tailscale: { start: 2.35, span: 1.2, baseY: 3.9 },
  lan: { start: 3.78, span: 1.15, baseY: 2.85 },
  listen: { start: 5.15, span: 0.7, baseY: 2.35 },
};

const C_CYAN = new THREE.Color("#06B6D4");
const C_ICE_BLUE = new THREE.Color("#38BDF8");
const C_EMERALD = new THREE.Color("#10B981");
const C_AMBER = new THREE.Color("#F59E0B");
const C_ORANGE = new THREE.Color("#FF5500");
const C_HOT = new THREE.Color("#FF3B1F");
const C_VIOLET = new THREE.Color(COLOR_SUSPENDED_A);
const C_SUSP_AMBER = new THREE.Color(COLOR_SUSPENDED_B);
const C_WHITE = new THREE.Color("#FFFFFF");
const C_DIM_SLATE = new THREE.Color("#1E293B");

const PRESETS: Record<
  PresetName,
  { label: string; position: [number, number, number]; target: [number, number, number] }
> = {
  isometric: { label: "ISOMETRIC", position: [14.2, 11.4, 14.8], target: [0, 2.3, 0] },
  overhead: { label: "OVERHEAD", position: [0.0, 21.5, 4.2], target: [0, 1.8, 0] },
  core: { label: "CORE FOCUS", position: [5.4, 4.0, 5.8], target: [0, CORE_Y, 0] },
};

// --- Custom GLSL Shaders ---

const SKYBOX_VERT = /* glsl */ `
  varying vec3 vSkyDir;

  void main() {
    vec4 worldPos = modelMatrix * vec4(position, 1.0);
    vSkyDir = worldPos.xyz - cameraPosition;
    gl_Position = projectionMatrix * viewMatrix * worldPos;
  }
`;

const SKYBOX_FRAG = /* glsl */ `
  varying vec3 vSkyDir;

  const float PI = 3.14159265359;

  float hash21(vec2 p) {
    p = fract(p * vec2(123.34, 456.21));
    p += dot(p, p + 45.32);
    return fract(p.x * p.y);
  }

  vec2 octEncode(vec3 n) {
    n /= max(abs(n.x) + abs(n.y) + abs(n.z), 1e-5);
    vec2 uv = n.xy;
    if (n.z < 0.0) {
      uv = (1.0 - abs(uv.yx)) * vec2(uv.x >= 0.0 ? 1.0 : -1.0, uv.y >= 0.0 ? 1.0 : -1.0);
    }
    return uv;
  }

  void main() {
    vec3 dir = normalize(vSkyDir);
    float h = clamp(dir.y, -1.0, 1.0);

    // True linear-space deep space: OutputPass applies ACES + sRGB afterward.
    vec3 zenithCol = vec3(0.002, 0.003, 0.006);
    vec3 horizonCol = vec3(0.008, 0.018, 0.032);
    float horizonBand = pow(1.0 - abs(h), 3.4);
    vec3 col = mix(zenithCol, horizonCol, horizonBand);
    col = min(col, vec3(0.06));

    // ~179 ultra-crisp pinpoint stars hashed on octahedral spherical cells.
    vec2 oct = octEncode(dir);
    vec2 gridCoord = (oct * 0.5 + 0.5) * 26.0;
    vec2 cellId = floor(gridCoord);
    vec2 cellLocal = fract(gridCoord) - 0.5;

    float starPresent = step(0.735, hash21(cellId + vec2(11.3, 7.7)));
    vec2 jitter = vec2(
      hash21(cellId + vec2(2.1, 5.3)),
      hash21(cellId + vec2(17.9, 3.4))
    ) - 0.5;
    vec2 starDelta = cellLocal - jitter * 0.68;

    float cellDx = max(fwidth(gridCoord.x), fwidth(gridCoord.y));
    float starRadius = max(0.0125, cellDx * 0.8);
    float starDist = length(starDelta);
    float starCore = 1.0 - smoothstep(starRadius * 0.35, starRadius * 1.55, starDist);

    float starSeed = hash21(cellId + vec2(31.7, 19.1));
    float starLum = mix(0.14, 0.44, starSeed * starSeed);
    vec3 starColor = mix(
      vec3(0.66, 0.84, 1.0),
      vec3(0.96, 0.99, 1.0),
      hash21(cellId + vec2(23.2, 41.8))
    );
    col += starColor * (starCore * starPresent * starLum);

    // 12 whisper-faint 30-degree celestial meridian hairlines.
    float lon = atan(dir.z, dir.x);
    float meridianStep = PI / 6.0;
    float meridianDist = abs(fract(lon / meridianStep + 0.5) - 0.5) * meridianStep;
    float meridianAA = max(fwidth(lon) * 1.2, 0.0011);
    float meridians = 1.0 - smoothstep(0.0, meridianAA, meridianDist);
    meridians *= smoothstep(0.015, 0.16, abs(dir.y));

    // Subtle horizon equator hairline.
    float equatorDist = abs(dir.y);
    float equatorAA = max(fwidth(dir.y) * 1.2, 0.0011);
    float equator = 1.0 - smoothstep(0.0, equatorAA, equatorDist);

    vec3 celestialLine = vec3(0.12, 0.24, 0.34);
    col = mix(col, celestialLine, meridians * 0.045);
    col = mix(col, celestialLine, equator * 0.06);

    gl_FragColor = vec4(col, 1.0);
  }
`;

function buildSkyDome(): {
  mesh: THREE.Mesh;
  geometry: THREE.SphereGeometry;
  material: THREE.ShaderMaterial;
} {
  const geometry = new THREE.SphereGeometry(100, 48, 32);
  const material = new THREE.ShaderMaterial({
    vertexShader: SKYBOX_VERT,
    fragmentShader: SKYBOX_FRAG,
    side: THREE.BackSide,
    depthWrite: false,
    depthTest: false,
    toneMapped: false,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.renderOrder = -1000;
  mesh.frustumCulled = false;
  return { mesh, geometry, material };
}

function createProceduralStudioEnvScene(): THREE.Scene {
  const envScene = new THREE.Scene();

  const shellGeo = new THREE.BoxGeometry(20, 14, 20);
  const shellMat = new THREE.MeshBasicMaterial({
    color: new THREE.Color(0.025, 0.04, 0.065),
    side: THREE.BackSide,
  });
  envScene.add(new THREE.Mesh(shellGeo, shellMat));

  const panels: {
    pos: [number, number, number];
    rot: [number, number, number];
    size: [number, number];
    color: [number, number, number];
  }[] = [
    { pos: [0, 6.6, 0], rot: [Math.PI / 2, 0, 0], size: [10, 8], color: [2.8, 5.6, 8.2] },
    { pos: [-8.2, 1.8, 1.5], rot: [0, Math.PI / 2, 0], size: [7, 5], color: [1.1, 3.4, 5.0] },
    { pos: [8.2, 1.4, -1.8], rot: [0, -Math.PI / 2, 0], size: [7, 4.6], color: [6.2, 2.7, 0.55] },
  ];

  for (const spec of panels) {
    const geo = new THREE.PlaneGeometry(spec.size[0], spec.size[1]);
    const mat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(spec.color[0], spec.color[1], spec.color[2]),
      side: THREE.DoubleSide,
    });
    const panel = new THREE.Mesh(geo, mat);
    panel.position.set(...spec.pos);
    panel.rotation.set(...spec.rot);
    envScene.add(panel);
  }

  return envScene;
}

const CORE_SPHERE_VERT = /* glsl */ `
  varying vec3 vNormal;
  varying vec3 vViewDir;
  varying vec3 vLocalPos;

  void main() {
    vLocalPos = position;
    vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
    vNormal = normalize(normalMatrix * normal);
    vViewDir = normalize(-mvPos.xyz);
    gl_Position = projectionMatrix * mvPos;
  }
`;

const CORE_SPHERE_FRAG = /* glsl */ `
  uniform float uTime;
  uniform float uLoad;
  uniform vec3 uColorPrimary;
  uniform vec3 uColorSecondary;

  varying vec3 vNormal;
  varying vec3 vViewDir;
  varying vec3 vLocalPos;

  void main() {
    vec3 N = normalize(vNormal);
    vec3 V = normalize(vViewDir);
    float ndotv = clamp(abs(dot(N, V)), 0.0, 1.0);

    // Sharp J.A.R.V.I.S. Fresnel rim
    float fresnel = pow(1.0 - ndotv, 2.35);

    // Horizontal holographic scanlines
    float scanA = 0.5 + 0.5 * sin(vLocalPos.y * 58.0 - uTime * (3.2 + uLoad * 3.0));
    float scanSharp = smoothstep(0.65, 0.98, scanA);

    // Spherical latitude / longitude micro-grid
    float lat = abs(fract(vLocalPos.y * 5.0 + 0.5) - 0.5);
    float latLine = 1.0 - smoothstep(0.0, 0.06, lat);
    float lonAngle = atan(vLocalPos.z, vLocalPos.x);
    float lon = abs(fract((lonAngle / 6.2831853) * 16.0 + uTime * 0.08) - 0.5);
    float lonLine = 1.0 - smoothstep(0.0, 0.05, lon);
    float grid = max(latLine * 0.65, lonLine * 0.45);

    // Traveling equatorial energy wave
    float wave = exp(-pow(vLocalPos.y - sin(uTime * 1.45) * 0.65, 2.0) * 14.0);
    float pulse = 0.88 + 0.12 * sin(uTime * (2.6 + uLoad * 3.5));

    vec3 col = mix(uColorPrimary, uColorSecondary, clamp(fresnel * 0.65 + wave * 0.35, 0.0, 1.0));
    float intensity = (0.22 + fresnel * 1.38 + scanSharp * 0.34 + grid * 0.38 + wave * 0.52) * pulse;
    float alpha = clamp(0.18 + fresnel * 0.72 + scanSharp * 0.14 + grid * 0.16 + wave * 0.2, 0.0, 0.92);

    // HDR rim boost so selective bloom picks up only the hero energy rim.
    gl_FragColor = vec4(col * intensity * 1.6, alpha);
  }
`;

// --- Data Structures ---

interface GyroRingState {
  pivot: THREE.Group;
  segments: THREE.MeshBasicMaterial[];
  railMat: THREE.MeshBasicMaterial;
  tickMat: THREE.LineBasicMaterial;
  baseTiltX: number;
  baseTiltZ: number;
  spinSign: number;
}

interface CoreRig {
  group: THREE.Group;
  sphereMat: THREE.ShaderMaterial;
  innerLattice: THREE.LineSegments;
  innerLatticeMat: THREE.LineBasicMaterial;
  tetherMat: THREE.MeshBasicMaterial;
  emitterRingMat: THREE.MeshBasicMaterial;
  coreLight: THREE.PointLight;
  cpuGyro: GyroRingState;
  memGyro: GyroRingState;
  gpuGyro: GyroRingState;
}

interface SharedNodeAssets {
  pickGeo: THREE.SphereGeometry;
  diamondGeo: THREE.OctahedronGeometry;
  diamondEdgeGeo: THREE.EdgesGeometry;
  innerPipGeo: THREE.OctahedronGeometry;
  targetRingGeo: THREE.TorusGeometry;
  innerRingGeo: THREE.TorusGeometry;
  groundRingGeo: THREE.RingGeometry;
  groundDotGeo: THREE.CircleGeometry;
  dropLineGeo: THREE.BufferGeometry;
  reticleArcGeo: THREE.TorusGeometry;
  reticleBracketsGeo: THREE.BufferGeometry;
  iceHexRingGeo: THREE.TorusGeometry;
  iceInnerHexGeo: THREE.TorusGeometry;
  icePrismGeo: THREE.CylinderGeometry;
  icePrismEdgeGeo: THREE.EdgesGeometry;
  stasisRingGeo: THREE.TorusGeometry;
  beaconDiamondGeo: THREE.OctahedronGeometry;
  beaconEdgeGeo: THREE.EdgesGeometry;
  beaconRingGeo: THREE.TorusGeometry;
  pulseGeo: THREE.SphereGeometry;
}

interface ProcessNodeState {
  key: string;
  proc: ProcessSnapshot;
  tier: "inner" | "outer";
  root: THREE.Group;
  bodyGroup: THREE.Group;
  pickMesh: THREE.Mesh;
  diamondMesh: THREE.Mesh;
  diamondMat: THREE.MeshStandardMaterial;
  diamondEdgeMat: THREE.LineBasicMaterial;
  innerPipMat: THREE.MeshBasicMaterial;
  targetRing: THREE.Mesh;
  targetRingMat: THREE.MeshBasicMaterial;
  innerRingMat: THREE.MeshBasicMaterial;
  dropLine: THREE.Line;
  dropLineMat: THREE.LineBasicMaterial;
  groundRing: THREE.Mesh;
  groundRingMat: THREE.MeshBasicMaterial;
  groundDotMat: THREE.MeshBasicMaterial;
  reticle: THREE.Group;
  reticleMat: THREE.MeshBasicMaterial;
  reticleBracketMat: THREE.LineBasicMaterial;
  iceCage: THREE.Group;
  iceRingTop: THREE.Mesh;
  iceRingBottom: THREE.Mesh;
  iceInnerRing: THREE.Mesh;
  iceShellMat: THREE.MeshBasicMaterial;
  iceEdgeMat: THREE.LineBasicMaterial;
  stasisRing: THREE.Mesh;
  stasisMat: THREE.MeshBasicMaterial;
  targetPos: THREE.Vector3;
  currentPos: THREE.Vector3;
  targetScale: number;
  currentScale: number;
  targetColor: THREE.Color;
  currentColor: THREE.Color;
  activityScore: number;
  bobPhase: number;
}

interface ProviderBeaconInfo {
  key: string;
  scope: NetScope;
  providerGroup: string;
  label: string;
  socketCount: number;
  establishedCount: number;
  established: boolean;
  owners: Set<string>;
  hostnames: Set<string>;
  sampleIps: Set<string>;
}

interface BeaconVisualState {
  info: ProviderBeaconInfo;
  pos: THREE.Vector3;
  spinner: THREE.Object3D;
  diamond: THREE.Object3D;
}

interface ArcState {
  key: string;
  procKey: string;
  beaconKey: string;
  curve: THREE.QuadraticBezierCurve3;
  tubeMat: THREE.MeshBasicMaterial;
  pulses: THREE.Mesh[];
  phase: number;
  speed: number;
  baseOpacity: number;
  established: boolean;
}

interface ResolvedEndpointSummary {
  provider: string;
  detail: string;
  scope: NetScope;
  count: number;
}

interface ObservatoryStats {
  fps: number;
  nodes: number;
  arcs: number;
  beacons: number;
  collapsed: number;
}

interface CalloutCandidate {
  id: string;
  title: string;
  meta: string;
  accent: string;
  worldPos: THREE.Vector3;
  priority: number;
  kind: "process" | "beacon";
  emphasized: boolean;
}

interface ProjectedCallout {
  candidate: CalloutCandidate;
  slot: number;
  px: number;
  py: number;
  ly: number;
  elbowX: number;
  endX: number;
  pillX: number;
  pillY: number;
  width: number;
  height: number;
  side: "left" | "right";
}

interface ScreenRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

// --- Pure Helpers ---

function procKey(proc: ProcessSnapshot): string {
  return `${proc.key.pid}:${proc.key.creationTime100ns}`;
}

function resolveProcState(
  proc: ProcessSnapshot,
  isSelected: boolean,
  hasActiveNet: boolean,
): ProcVisualState {
  if (isSelected) return "selected";
  if (proc.suspended) return "suspended";
  if (proc.protection.status === "protected") return "protected";
  if (hasActiveNet) return "network";
  if (proc.ecoQos === "eco") return "eco";
  return "idle";
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  const gb = bytes / 1073741824;
  if (gb >= 1) return `${gb.toFixed(2)} GB`;
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

function hash01(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 10000) / 10000;
}

function truncateText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen - 1)}…`;
}

function formatSocketCount(count: number): string {
  return `${count} ${count === 1 ? "SOCKET" : "SOCKETS"}`;
}

function compactGpuName(raw: string): string {
  const clean = raw.trim();
  if (!clean) return "GPU";
  const rtx = /\b(RTX|GTX)\s*([A-Z]?\d{3,4}[A-Z]?(?:\s*(?:Ti|SUPER))?)/i.exec(clean);
  if (rtx) {
    return `${rtx[1]!.toUpperCase()} ${rtx[2]!.replace(/\s+/g, " ").trim().toUpperCase()}`;
  }
  const rx = /\bRX\s*(\d{3,4}[A-Z]?(?:\s*(?:XTX|XT|GRE))?)/i.exec(clean);
  if (rx) {
    return `RX ${rx[1]!.replace(/\s+/g, " ").trim().toUpperCase()}`;
  }
  const intel = /\b(ARC|IRIS|UHD)\b(?:\s+GRAPHICS)?(?:\s+([A-Z]?\d{3,4}))?/i.exec(clean);
  if (intel) {
    const model = intel[2] ? ` ${intel[2].toUpperCase()}` : "";
    return `${intel[1]!.toUpperCase()}${model}`;
  }
  const stripped = clean
    .replace(/\((r|tm)\)/gi, " ")
    .replace(/\b(nvidia|geforce|amd|radeon|intel|graphics|gpu)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  const chosen = stripped || clean;
  const upper = chosen.toUpperCase();
  if (upper.length <= 18) return upper;
  const cut = upper.slice(0, 18);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace >= 9 ? cut.slice(0, lastSpace) : cut).trim();
}

function compactHost(raw: string): string {
  const clean = raw.trim().toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
  if (clean.length <= 18) return clean;
  const parts = clean.split(".").filter(Boolean);
  if (parts.length >= 3) {
    const root = extractRootDomain(clean);
    const candidate = `${parts[0]}.${root}`;
    if (candidate.length <= 20) return candidate;
    return root;
  }
  return truncateText(clean, 20);
}

function thermalColorInto(pct: number, out: THREE.Color): THREE.Color {
  const p = THREE.MathUtils.clamp(pct, 0, 100);
  if (p < 50) return out.lerpColors(C_CYAN, C_AMBER, p / 50);
  return out.lerpColors(C_AMBER, C_ORANGE, (p - 50) / 50);
}

function gpuTempColorInto(tempC: number, out: THREE.Color): THREE.Color {
  const t = THREE.MathUtils.clamp((tempC - 38) / 46, 0, 1);
  if (t < 0.5) return out.lerpColors(C_ICE_BLUE, C_AMBER, t * 2);
  return out.lerpColors(C_AMBER, C_HOT, (t - 0.5) * 2);
}

function classifyIpScope(raw: string): NetScope | "loopback" {
  const addr = raw.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  if (!addr) return "wan";
  if (addr === "::1" || addr === "localhost" || addr.startsWith("127.")) return "loopback";
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(addr) || addr.startsWith("fd7a:")) {
    return "tailscale";
  }
  if (
    addr.startsWith("10.") ||
    addr.startsWith("192.168.") ||
    addr.startsWith("169.254.") ||
    addr.startsWith("fe80:")
  ) {
    return "lan";
  }
  const v4 = /^172\.(\d+)\./.exec(addr);
  if (v4) {
    const second = Number(v4[1]);
    if (second >= 16 && second <= 31) return "lan";
  }
  if (addr.startsWith("fc") || addr.startsWith("fd")) return "lan";
  return "wan";
}

function mapEndpointScope(scope: EndpointScope, fallbackIp: string): NetScope | "loopback" {
  if (scope === "loopback") return "loopback";
  if (scope === "wan" || scope === "tailscale" || scope === "lan" || scope === "listen") {
    return scope;
  }
  return classifyIpScope(fallbackIp);
}

function extractRootDomain(hostname: string): string {
  const clean = hostname.trim().toLowerCase().replace(/\.$/, "");
  const parts = clean.split(".").filter(Boolean);
  if (parts.length <= 2) return clean;
  const tail = parts.slice(-2).join(".");
  if (tail === "co.uk" || tail === "com.au" || tail === "co.jp") {
    return parts.slice(-3).join(".");
  }
  return tail;
}

function inferProviderFromIp(ip: string, scope: NetScope): string {
  if (scope === "tailscale") return "Tailscale";
  if (scope === "lan") return "Local Network";
  if (scope === "listen") return "Listen Ports";

  const clean = ip.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  if (
    clean.startsWith("1.1.1.") ||
    clean.startsWith("1.0.0.") ||
    clean.startsWith("162.159.") ||
    /^104\.(1[6-9]|2\d|3[01])\./.test(clean) ||
    /^172\.(6[4-9]|7[01])\./.test(clean)
  ) {
    return "Cloudflare";
  }
  if (
    clean.startsWith("8.8.") ||
    clean.startsWith("142.250.") ||
    clean.startsWith("142.251.") ||
    clean.startsWith("172.217.") ||
    clean.startsWith("216.58.")
  ) {
    return "Google";
  }
  if (
    clean.startsWith("155.133.") ||
    clean.startsWith("162.254.") ||
    clean.startsWith("185.25.") ||
    clean.startsWith("208.78.164.")
  ) {
    return "Steam / Valve";
  }
  if (
    clean.startsWith("13.107.") ||
    clean.startsWith("20.") ||
    clean.startsWith("40.") ||
    clean.startsWith("52.96.") ||
    clean.startsWith("140.82.") ||
    clean.startsWith("204.79.")
  ) {
    return "Microsoft / GitHub";
  }
  if (clean.startsWith("151.101.") || clean.startsWith("199.232.")) {
    return "Fastly";
  }
  if (
    clean.startsWith("3.") ||
    clean.startsWith("18.") ||
    clean.startsWith("34.") ||
    clean.startsWith("35.") ||
    clean.startsWith("52.") ||
    clean.startsWith("54.")
  ) {
    return "AWS Cloud";
  }
  if (clean.startsWith("23.") || /^104\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(clean)) {
    return "Akamai";
  }
  const v4Prefix = /^(\d+\.\d+)\./.exec(clean);
  if (v4Prefix) return `WAN ${v4Prefix[1]}.*`;
  return `WAN ${truncateText(clean, 14)}`;
}

function resolveSocketProvider(
  s: SocketSnapshot,
): { scope: NetScope; providerGroup: string; detail: string; established: boolean } | null {
  const state = (s.state ?? "").toUpperCase();
  const remote = s.remoteAddr;
  const listening =
    !remote ||
    state === "LISTEN" ||
    state === "LISTENING" ||
    remote === "0.0.0.0" ||
    remote === "::" ||
    s.remoteResolved?.scope === "listen";

  if (listening) {
    return {
      scope: "listen",
      providerGroup: "Listen Ports",
      detail: `${s.protocol.toUpperCase()} :${s.localPort}`,
      established: false,
    };
  }

  const resolved = s.remoteResolved;
  const mappedScope = resolved
    ? mapEndpointScope(resolved.scope, resolved.ip || remote)
    : classifyIpScope(remote);
  if (mappedScope === "loopback") return null;

  const established =
    state === "ESTABLISHED" || state === "" || s.protocol === "udp4" || s.protocol === "udp6";

  const rawGroup = resolved?.providerGroup?.trim() ?? "";
  const genericGroup =
    !rawGroup ||
    /^(unknown|other|unclassified|none|wan|internet|external|direct)$/i.test(rawGroup);

  let providerGroup: string;
  if (!genericGroup) {
    providerGroup = rawGroup;
  } else if (resolved?.hostname && resolved.hostname.trim().length > 0) {
    providerGroup = extractRootDomain(resolved.hostname);
  } else {
    providerGroup = inferProviderFromIp(resolved?.ip || remote, mappedScope);
  }

  const hostLabel = resolved?.hostname?.trim();
  const portSuffix = s.remotePort ? `:${s.remotePort}` : "";
  const detail = hostLabel ? `${hostLabel}${portSuffix}` : `${remote}${portSuffix}`;

  return {
    scope: mappedScope,
    providerGroup,
    detail,
    established,
  };
}

function computeProviderBeacons(sockets: SocketSnapshot[]): {
  beacons: ProviderBeaconInfo[];
  activeNetKeys: Set<string>;
} {
  const map = new Map<string, ProviderBeaconInfo>();
  const activeNetKeys = new Set<string>();

  for (const s of sockets) {
    const ownerKey = s.owner ? `${s.owner.pid}:${s.owner.creationTime100ns}` : null;
    const info = resolveSocketProvider(s);
    if (!info) continue;

    if (info.scope !== "listen" && ownerKey) {
      activeNetKeys.add(ownerKey);
    }

    const beaconKey = `${info.scope}|${info.providerGroup.toLowerCase()}`;
    let beacon = map.get(beaconKey);
    if (!beacon) {
      beacon = {
        key: beaconKey,
        scope: info.scope,
        providerGroup: info.providerGroup,
        label: info.providerGroup,
        socketCount: 0,
        establishedCount: 0,
        established: false,
        owners: new Set<string>(),
        hostnames: new Set<string>(),
        sampleIps: new Set<string>(),
      };
      map.set(beaconKey, beacon);
    }

    if (ownerKey) beacon.owners.add(ownerKey);
    beacon.socketCount += 1;
    if (info.established) {
      beacon.established = true;
      beacon.establishedCount += 1;
    }
    if (s.remoteResolved?.hostname) {
      beacon.hostnames.add(s.remoteResolved.hostname);
    }
    if (s.remoteAddr) {
      beacon.sampleIps.add(s.remoteAddr);
    }
  }

  const byScope: Record<NetScope, ProviderBeaconInfo[]> = {
    wan: [],
    tailscale: [],
    lan: [],
    listen: [],
  };
  for (const b of map.values()) {
    b.label = b.socketCount > 1 ? `${b.providerGroup} (${b.socketCount})` : b.providerGroup;
    byScope[b.scope].push(b);
  }

  const scopeQuotas: Record<NetScope, number> = {
    wan: 11,
    tailscale: 3,
    lan: 3,
    listen: 1,
  };

  const beacons: ProviderBeaconInfo[] = [];
  for (const scope of SCOPE_ORDER) {
    const sorted = byScope[scope].sort(
      (a, b) =>
        b.establishedCount - a.establishedCount ||
        b.socketCount - a.socketCount ||
        a.providerGroup.localeCompare(b.providerGroup),
    );
    beacons.push(...sorted.slice(0, scopeQuotas[scope]));
  }

  return { beacons: beacons.slice(0, MAX_BEACONS), activeNetKeys };
}

function disposeMaterial(mat: THREE.Material): void {
  const withMaps = mat as THREE.Material & {
    map?: THREE.Texture | null;
    alphaMap?: THREE.Texture | null;
    emissiveMap?: THREE.Texture | null;
  };
  withMaps.map?.dispose();
  withMaps.alphaMap?.dispose();
  withMaps.emissiveMap?.dispose();
  mat.dispose();
}

function disposeObject(root: THREE.Object3D, skipGeometries?: Set<THREE.BufferGeometry>): void {
  root.traverse((child) => {
    const obj = child as THREE.Mesh;
    if (obj.geometry && (!skipGeometries || !skipGeometries.has(obj.geometry))) {
      obj.geometry.dispose();
    }
    const mat = (obj as THREE.Mesh & { material?: THREE.Material | THREE.Material[] }).material;
    if (Array.isArray(mat)) {
      for (const m of mat) disposeMaterial(m);
    } else if (mat) {
      disposeMaterial(mat);
    }
  });
}

// --- Shared Geometry Factory ---

function createSharedAssets(): { assets: SharedNodeAssets; set: Set<THREE.BufferGeometry> } {
  const diamondGeo = new THREE.OctahedronGeometry(0.24, 0);
  diamondGeo.scale(0.84, 1.55, 0.84);
  const diamondEdgeGeo = new THREE.EdgesGeometry(diamondGeo);

  const innerPipGeo = new THREE.OctahedronGeometry(0.11, 0);
  innerPipGeo.scale(0.84, 1.45, 0.84);

  const targetRingGeo = new THREE.TorusGeometry(0.43, 0.013, 8, 48);
  targetRingGeo.rotateX(Math.PI / 2);

  const innerRingGeo = new THREE.TorusGeometry(0.32, 0.007, 6, 36);
  innerRingGeo.rotateX(Math.PI / 2);

  const groundRingGeo = new THREE.RingGeometry(0.14, 0.21, 32);
  groundRingGeo.rotateX(-Math.PI / 2);

  const groundDotGeo = new THREE.CircleGeometry(0.055, 16);
  groundDotGeo.rotateX(-Math.PI / 2);

  const dropLineGeo = new THREE.BufferGeometry();
  dropLineGeo.setAttribute("position", new THREE.Float32BufferAttribute([0, 0, 0, 0, 1, 0], 3));

  const reticleArcGeo = new THREE.TorusGeometry(0.62, 0.016, 6, 14, Math.PI * 0.34);
  reticleArcGeo.rotateX(Math.PI / 2);

  // 4 crisp corner targeting brackets in XZ plane around radius 0.78
  const bracketPts: number[] = [];
  const br = 0.78;
  const bl = 0.16;
  for (let i = 0; i < 4; i++) {
    const a = (i / 4) * Math.PI * 2 + Math.PI / 4;
    const cx = Math.cos(a) * br;
    const cz = Math.sin(a) * br;
    const tx = -Math.sin(a);
    const tz = Math.cos(a);
    const rx = -Math.cos(a);
    const rz = -Math.sin(a);
    // Tangent wing + inward chevron wing
    bracketPts.push(cx, 0, cz, cx + tx * bl, 0, cz + tz * bl);
    bracketPts.push(cx, 0, cz, cx + rx * bl * 0.9, 0, cz + rz * bl * 0.9);
    // Vertical tick for 3D lock silhouette
    bracketPts.push(cx, -0.1, cz, cx, 0.1, cz);
  }
  const reticleBracketsGeo = new THREE.BufferGeometry();
  reticleBracketsGeo.setAttribute("position", new THREE.Float32BufferAttribute(bracketPts, 3));

  // Netrunner hexagonal ICE barrier geometry (6 radial segments = crisp hexagon)
  const iceHexRingGeo = new THREE.TorusGeometry(0.56, 0.014, 4, 6);
  iceHexRingGeo.rotateX(Math.PI / 2);

  const iceInnerHexGeo = new THREE.TorusGeometry(0.49, 0.01, 4, 6);

  const icePrismGeo = new THREE.CylinderGeometry(0.54, 0.54, 0.86, 6, 1, true);
  const icePrismEdgeGeo = new THREE.EdgesGeometry(icePrismGeo);

  const stasisRingGeo = new THREE.TorusGeometry(0.51, 0.012, 6, 24);
  stasisRingGeo.rotateX(Math.PI / 2);

  // Outer provider beacon geometry
  const beaconDiamondGeo = new THREE.OctahedronGeometry(0.18, 0);
  beaconDiamondGeo.scale(0.95, 1.55, 0.95);
  const beaconEdgeGeo = new THREE.EdgesGeometry(beaconDiamondGeo);
  const beaconRingGeo = new THREE.TorusGeometry(0.32, 0.013, 6, 32);

  const pickGeo = new THREE.SphereGeometry(0.56, 10, 8);
  const pulseGeo = new THREE.SphereGeometry(0.068, 8, 8);

  const assets: SharedNodeAssets = {
    pickGeo,
    diamondGeo,
    diamondEdgeGeo,
    innerPipGeo,
    targetRingGeo,
    innerRingGeo,
    groundRingGeo,
    groundDotGeo,
    dropLineGeo,
    reticleArcGeo,
    reticleBracketsGeo,
    iceHexRingGeo,
    iceInnerHexGeo,
    icePrismGeo,
    icePrismEdgeGeo,
    stasisRingGeo,
    beaconDiamondGeo,
    beaconEdgeGeo,
    beaconRingGeo,
    pulseGeo,
  };

  const set = new Set<THREE.BufferGeometry>(Object.values(assets));
  return { assets, set };
}

// --- Static World + J.A.R.V.I.S. Core Sphere + 3 Gyroscopic Rings ---

function buildGyroRing(
  radius: number,
  segmentCount: number,
  tickCount: number,
  tiltX: number,
  tiltZ: number,
  spinSign: number,
  initialColor: THREE.Color,
): GyroRingState {
  const pivot = new THREE.Group();
  pivot.rotation.set(tiltX, 0, tiltZ);

  // Fine structural gimbal rail
  const railGeo = new THREE.TorusGeometry(radius, 0.011, 8, 96);
  railGeo.rotateX(Math.PI / 2);
  const railMat = new THREE.MeshBasicMaterial({
    color: initialColor.clone(),
    transparent: true,
    opacity: 0.32,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    toneMapped: false,
  });
  pivot.add(new THREE.Mesh(railGeo, railMat));

  // Secondary delicate offset rail for holographic instrument depth
  const subRailGeo = new THREE.TorusGeometry(radius + 0.06, 0.006, 6, 96);
  subRailGeo.rotateX(Math.PI / 2);
  pivot.add(new THREE.Mesh(subRailGeo, railMat));

  // Radial micro-ticks
  const tickPts: number[] = [];
  for (let i = 0; i < tickCount; i++) {
    const a = (i / tickCount) * Math.PI * 2;
    const major = i % 4 === 0;
    const r0 = radius + (major ? 0.05 : 0.075);
    const r1 = radius + (major ? 0.145 : 0.115);
    tickPts.push(Math.cos(a) * r0, 0, Math.sin(a) * r0, Math.cos(a) * r1, 0, Math.sin(a) * r1);
  }
  const tickGeo = new THREE.BufferGeometry();
  tickGeo.setAttribute("position", new THREE.Float32BufferAttribute(tickPts, 3));
  const tickMat = new THREE.LineBasicMaterial({
    color: initialColor.clone(),
    transparent: true,
    opacity: 0.42,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    toneMapped: false,
  });
  pivot.add(new THREE.LineSegments(tickGeo, tickMat));

  // Segmented live telemetry load arcs
  const segments: THREE.MeshBasicMaterial[] = [];
  const step = (Math.PI * 2) / segmentCount;
  const arcLen = step * 0.68;
  for (let i = 0; i < segmentCount; i++) {
    const segGeo = new THREE.TorusGeometry(radius, 0.024, 6, 8, arcLen);
    segGeo.rotateX(Math.PI / 2);
    const segMat = new THREE.MeshBasicMaterial({
      color: initialColor.clone(),
      transparent: true,
      opacity: 0.12,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      toneMapped: false,
    });
    const segMesh = new THREE.Mesh(segGeo, segMat);
    segMesh.rotation.y = i * step;
    pivot.add(segMesh);
    segments.push(segMat);
  }

  return {
    pivot,
    segments,
    railMat,
    tickMat,
    baseTiltX: tiltX,
    baseTiltZ: tiltZ,
    spinSign,
  };
}

function buildReferenceRings(): THREE.Group {
  const group = new THREE.Group();
  group.name = "ReferenceRings";

  const ringSpecs = [
    { radius: 2.25, opacity: 0.28, segments: 128 },
    { radius: 4.55, opacity: 0.26, segments: 128 },
    { radius: 6.55, opacity: 0.24, segments: 144 },
    { radius: 10.5, opacity: 0.2, segments: 160 },
    { radius: 13.2, opacity: 0.16, segments: 180 },
  ];

  for (const spec of ringSpecs) {
    const pts: number[] = [];
    for (let i = 0; i < spec.segments; i++) {
      const a = (i / spec.segments) * Math.PI * 2;
      pts.push(Math.cos(a) * spec.radius, 0, Math.sin(a) * spec.radius);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(pts, 3));
    const mat = new THREE.LineBasicMaterial({
      color: new THREE.Color("#2E86A3"),
      transparent: true,
      opacity: spec.opacity,
      depthWrite: false,
      blending: THREE.NormalBlending,
      toneMapped: false,
    });
    const ring = new THREE.LineLoop(geo, mat);
    ring.position.y = 0;
    group.add(ring);
  }

  // 4 subtle cardinal axis ticks on the outer perimeter ring
  const cardinalPts: number[] = [];
  for (let i = 0; i < 4; i++) {
    const a = (i / 4) * Math.PI * 2;
    const c = Math.cos(a);
    const s = Math.sin(a);
    cardinalPts.push(c * 12.85, 0, s * 12.85, c * 13.52, 0, s * 13.52);
  }
  const cardinalGeo = new THREE.BufferGeometry();
  cardinalGeo.setAttribute("position", new THREE.Float32BufferAttribute(cardinalPts, 3));
  const cardinalMat = new THREE.LineBasicMaterial({
    color: new THREE.Color("#7DD3FC"),
    transparent: true,
    opacity: 0.28,
    depthWrite: false,
    blending: THREE.NormalBlending,
    toneMapped: false,
  });
  group.add(new THREE.LineSegments(cardinalGeo, cardinalMat));

  // Thin radial bearing tick marks around beacon orbit and outer perimeter
  const bearingPts: number[] = [];
  const addTickRing = (
    radius: number,
    count: number,
    majorEvery: number,
    minorLen: number,
    majorLen: number,
  ) => {
    for (let i = 0; i < count; i++) {
      const a = (i / count) * Math.PI * 2;
      const major = i % majorEvery === 0;
      const len = major ? majorLen : minorLen;
      const c = Math.cos(a);
      const s = Math.sin(a);
      bearingPts.push(c * radius, 0, s * radius, c * (radius + len), 0, s * (radius + len));
    }
  };
  addTickRing(10.5, 72, 6, 0.14, 0.3);
  addTickRing(13.2, 36, 9, 0.1, 0.2);
  const bearingGeo = new THREE.BufferGeometry();
  bearingGeo.setAttribute("position", new THREE.Float32BufferAttribute(bearingPts, 3));
  const bearingMat = new THREE.LineBasicMaterial({
    color: new THREE.Color("#2E86A3"),
    transparent: true,
    opacity: 0.18,
    depthWrite: false,
    blending: THREE.NormalBlending,
    toneMapped: false,
  });
  group.add(new THREE.LineSegments(bearingGeo, bearingMat));

  return group;
}

function buildCoreRig(scene: THREE.Scene): CoreRig {
  const group = new THREE.Group();
  scene.add(group);

  // Floor core emitter rings & ultra-thin vertical tether beam up to Core Sphere
  const emitterRingMat = new THREE.MeshBasicMaterial({
    color: C_CYAN.clone(),
    transparent: true,
    opacity: 0.62,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    toneMapped: false,
  });
  for (const r of [0.55, 1.05, 1.65]) {
    const eGeo = new THREE.TorusGeometry(r, 0.012, 6, 64);
    eGeo.rotateX(Math.PI / 2);
    const eMesh = new THREE.Mesh(eGeo, emitterRingMat);
    eMesh.position.y = 0.02;
    group.add(eMesh);
  }

  const tetherMat = new THREE.MeshBasicMaterial({
    color: C_CYAN.clone(),
    transparent: true,
    opacity: 0.42,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    toneMapped: false,
  });
  const tetherGeo = new THREE.CylinderGeometry(0.014, 0.032, CORE_Y - 0.85, 12, 1, true);
  const tetherMesh = new THREE.Mesh(tetherGeo, tetherMat);
  tetherMesh.position.y = (CORE_Y - 0.85) * 0.5 + 0.02;
  group.add(tetherMesh);

  // 2. Central J.A.R.V.I.S. / Palantir Core Sphere at (0, 2.4, 0)
  const coreGroup = new THREE.Group();
  coreGroup.position.set(0, CORE_Y, 0);
  group.add(coreGroup);

  // Dark obsidian solid inner nucleus for contrast
  const nucleusMesh = new THREE.Mesh(
    new THREE.SphereGeometry(0.72, 48, 32),
    new THREE.MeshStandardMaterial({
      color: 0x060a10,
      metalness: 0.92,
      roughness: 0.22,
      emissive: 0x041520,
      emissiveIntensity: 0.45,
    }),
  );
  coreGroup.add(nucleusMesh);

  // Inner counter-rotating icosahedral holographic wireframe lattice
  const icoGeo = new THREE.IcosahedronGeometry(0.81, 1);
  const icoEdges = new THREE.EdgesGeometry(icoGeo);
  icoGeo.dispose();
  const innerLatticeMat = new THREE.LineBasicMaterial({
    color: C_ICE_BLUE.clone(),
    transparent: true,
    opacity: 0.52,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    toneMapped: false,
  });
  const innerLattice = new THREE.LineSegments(icoEdges, innerLatticeMat);
  coreGroup.add(innerLattice);

  // Translucent custom GLSL Fresnel + scanline energy sphere
  const sphereMat = new THREE.ShaderMaterial({
    vertexShader: CORE_SPHERE_VERT,
    fragmentShader: CORE_SPHERE_FRAG,
    uniforms: {
      uTime: { value: 0 },
      uLoad: { value: 0.15 },
      uColorPrimary: { value: C_CYAN.clone() },
      uColorSecondary: { value: C_ICE_BLUE.clone() },
    },
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.FrontSide,
    toneMapped: false,
  });
  const energySphere = new THREE.Mesh(new THREE.SphereGeometry(0.94, 64, 48), sphereMat);
  coreGroup.add(energySphere);

  // 3 Sleek Tilted Counter-Rotating Gyroscopic Hardware Rings
  const cpuGyro = buildGyroRing(1.32, 16, 32, 0.46, 0.24, 1, C_CYAN);
  const memGyro = buildGyroRing(1.68, 20, 40, -0.52, 0.36, -1, C_EMERALD);
  const gpuGyro = buildGyroRing(2.04, 16, 48, 0.26, -0.48, 1, C_ICE_BLUE);
  coreGroup.add(cpuGyro.pivot);
  coreGroup.add(memGyro.pivot);
  coreGroup.add(gpuGyro.pivot);

  const coreLight = new THREE.PointLight(0x06b6d4, 18, 18, 1.8);
  coreLight.position.set(0, 0, 0);
  coreGroup.add(coreLight);

  return {
    group,
    sphereMat,
    innerLattice,
    innerLatticeMat,
    tetherMat,
    emitterRingMat,
    coreLight,
    cpuGyro,
    memGyro,
    gpuGyro,
  };
}

// --- Process Node Builder (Diamond Crystal + Target Ring + ICE Cage + Lock Reticle) ---

function createProcessNode(
  proc: ProcessSnapshot,
  key: string,
  tier: "inner" | "outer",
  initialPos: THREE.Vector3,
  assets: SharedNodeAssets,
): ProcessNodeState {
  const root = new THREE.Group();
  root.position.set(initialPos.x, 0, initialPos.z);

  // Ground anchor ring + central dot flat on y = 0.02
  const groundRingMat = new THREE.MeshBasicMaterial({
    color: COLOR_IDLE,
    transparent: true,
    opacity: 0.45,
    side: THREE.DoubleSide,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    toneMapped: false,
  });
  const groundRing = new THREE.Mesh(assets.groundRingGeo, groundRingMat);
  groundRing.position.y = 0.022;
  root.add(groundRing);

  const groundDotMat = new THREE.MeshBasicMaterial({
    color: COLOR_IDLE,
    transparent: true,
    opacity: 0.72,
    side: THREE.DoubleSide,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    toneMapped: false,
  });
  const groundDot = new THREE.Mesh(assets.groundDotGeo, groundDotMat);
  groundDot.position.y = 0.025;
  root.add(groundDot);

  // Ultra-thin vertical laser drop-line from y = 0.025 up to bodyGroup.position.y
  const dropLineMat = new THREE.LineBasicMaterial({
    color: COLOR_IDLE,
    transparent: true,
    opacity: 0.24,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    toneMapped: false,
  });
  const dropLine = new THREE.Line(assets.dropLineGeo, dropLineMat);
  dropLine.position.y = 0.025;
  dropLine.scale.y = Math.max(0.2, initialPos.y - 0.025);
  root.add(dropLine);

  // Floating glyph assembly at y = currentPos.y
  const bodyGroup = new THREE.Group();
  bodyGroup.position.y = initialPos.y;
  root.add(bodyGroup);

  // Invisible generous hit-sphere for smooth raycasting
  const pickMesh = new THREE.Mesh(assets.pickGeo, new THREE.MeshBasicMaterial({ visible: false }));
  pickMesh.userData.nodeKey = key;
  bodyGroup.add(pickMesh);

  // Octahedral diamond crystal body
  const diamondMat = new THREE.MeshStandardMaterial({
    color: 0x0b1119,
    emissive: COLOR_IDLE,
    emissiveIntensity: 0.55,
    metalness: 0.85,
    roughness: 0.22,
    flatShading: true,
  });
  const diamondMesh = new THREE.Mesh(assets.diamondGeo, diamondMat);
  diamondMesh.userData.nodeKey = key;
  bodyGroup.add(diamondMesh);

  // Crisp luminous wireframe diamond edges (NormalBlending avoids overlap haze)
  const diamondEdgeMat = new THREE.LineBasicMaterial({
    color: COLOR_IDLE,
    transparent: true,
    opacity: 0.9,
    depthWrite: false,
    blending: THREE.NormalBlending,
    toneMapped: false,
  });
  diamondMesh.add(new THREE.LineSegments(assets.diamondEdgeGeo, diamondEdgeMat));

  // Glowing inner core crystal pip
  const innerPipMat = new THREE.MeshBasicMaterial({
    color: COLOR_IDLE,
    transparent: true,
    opacity: 0.92,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    toneMapped: false,
  });
  bodyGroup.add(new THREE.Mesh(assets.innerPipGeo, innerPipMat));

  // Horizontal luminous target ring + inner hairline ring
  const targetRingMat = new THREE.MeshBasicMaterial({
    color: COLOR_IDLE,
    transparent: true,
    opacity: 0.72,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    toneMapped: false,
  });
  const targetRing = new THREE.Mesh(assets.targetRingGeo, targetRingMat);
  bodyGroup.add(targetRing);

  const innerRingMat = new THREE.MeshBasicMaterial({
    color: COLOR_IDLE,
    transparent: true,
    opacity: 0.42,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    toneMapped: false,
  });
  bodyGroup.add(new THREE.Mesh(assets.innerRingGeo, innerRingMat));

  // Target-Lock Reticle (visible when selected) — HDR accent for selective bloom
  const reticle = new THREE.Group();
  reticle.visible = false;
  const reticleHdrColor = new THREE.Color(COLOR_SELECTED).multiplyScalar(3.6);
  const reticleMat = new THREE.MeshBasicMaterial({
    color: reticleHdrColor,
    transparent: true,
    opacity: 0.96,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    toneMapped: false,
  });
  for (let i = 0; i < 4; i++) {
    const arc = new THREE.Mesh(assets.reticleArcGeo, reticleMat);
    arc.rotation.y = (i / 4) * Math.PI * 2;
    reticle.add(arc);
  }
  const reticleBracketMat = new THREE.LineBasicMaterial({
    color: reticleHdrColor,
    transparent: true,
    opacity: 0.95,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    toneMapped: false,
  });
  reticle.add(new THREE.LineSegments(assets.reticleBracketsGeo, reticleBracketMat));
  bodyGroup.add(reticle);

  // Netrunner Hexagonal ICE Barrier Cage (visible for Protected Targets when ICE SHIELDS ON)
  const iceCage = new THREE.Group();
  iceCage.visible = false;
  const iceHdrColor = new THREE.Color(COLOR_PROTECTED).multiplyScalar(2.4);
  const iceEdgeMat = new THREE.LineBasicMaterial({
    color: iceHdrColor,
    transparent: true,
    opacity: 0.85,
    depthWrite: false,
    blending: THREE.NormalBlending,
    toneMapped: false,
  });
  const iceRingMat = new THREE.MeshBasicMaterial({
    color: iceHdrColor,
    transparent: true,
    opacity: 0.82,
    depthWrite: false,
    blending: THREE.NormalBlending,
    toneMapped: false,
  });
  const iceShellMat = new THREE.MeshBasicMaterial({
    color: COLOR_PROTECTED,
    transparent: true,
    opacity: 0.13,
    side: THREE.DoubleSide,
    depthWrite: false,
    blending: THREE.NormalBlending,
    toneMapped: false,
  });

  const icePrismMesh = new THREE.Mesh(assets.icePrismGeo, iceShellMat);
  iceCage.add(icePrismMesh);
  iceCage.add(new THREE.LineSegments(assets.icePrismEdgeGeo, iceEdgeMat));

  const iceRingTop = new THREE.Mesh(assets.iceHexRingGeo, iceRingMat);
  iceRingTop.position.y = 0.44;
  iceCage.add(iceRingTop);

  const iceRingBottom = new THREE.Mesh(assets.iceHexRingGeo, iceRingMat);
  iceRingBottom.position.y = -0.44;
  iceCage.add(iceRingBottom);

  const iceInnerRing = new THREE.Mesh(assets.iceInnerHexGeo, iceRingMat);
  iceInnerRing.rotation.x = 0.55;
  iceCage.add(iceInnerRing);

  bodyGroup.add(iceCage);

  // Suspended Stasis Ring (visible when proc.suspended)
  const stasisMat = new THREE.MeshBasicMaterial({
    color: COLOR_SUSPENDED_A,
    transparent: true,
    opacity: 0.85,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    toneMapped: false,
  });
  const stasisRing = new THREE.Mesh(assets.stasisRingGeo, stasisMat);
  stasisRing.visible = false;
  stasisRing.rotation.x = 0.45;
  bodyGroup.add(stasisRing);

  return {
    key,
    proc,
    tier,
    root,
    bodyGroup,
    pickMesh,
    diamondMesh,
    diamondMat,
    diamondEdgeMat,
    innerPipMat,
    targetRing,
    targetRingMat,
    innerRingMat,
    dropLine,
    dropLineMat,
    groundRing,
    groundRingMat,
    groundDotMat,
    reticle,
    reticleMat,
    reticleBracketMat,
    iceCage,
    iceRingTop,
    iceRingBottom,
    iceInnerRing,
    iceShellMat,
    iceEdgeMat,
    stasisRing,
    stasisMat,
    targetPos: initialPos.clone(),
    currentPos: initialPos.clone(),
    targetScale: 1,
    currentScale: 0.5,
    targetColor: new THREE.Color(COLOR_IDLE),
    currentColor: new THREE.Color(COLOR_IDLE),
    activityScore: 0,
    bobPhase: hash01(key) * Math.PI * 2,
  };
}

// --- HUD Styles ---

const PANEL_STYLE: CSSProperties = {
  background: "rgba(6, 10, 15, 0.78)",
  border: "1px solid rgba(56, 84, 110, 0.55)",
  backdropFilter: "blur(14px)",
  WebkitBackdropFilter: "blur(14px)",
  boxShadow: "0 12px 36px rgba(0, 0, 0, 0.52)",
};

const CONTROL_BTN_STYLE: CSSProperties = {
  fontFamily: MONO,
  fontSize: 11,
  fontWeight: 700,
  letterSpacing: "0.06em",
  color: "#CBD5E1",
  background: "rgba(8, 13, 20, 0.86)",
  border: "1px solid rgba(56, 84, 110, 0.72)",
  padding: "6px 8px",
  cursor: "pointer",
  lineHeight: 1.1,
  whiteSpace: "nowrap",
  transition: "border-color 140ms ease, background 140ms ease, color 140ms ease, box-shadow 140ms ease",
};

const CALLOUT_INDICES = Array.from({ length: MAX_CALLOUTS }, (_, i) => i);

export function Observatory3D({
  snapshot,
  selectedKey,
  onSelectProcess,
}: Observatory3DProps): JSX.Element {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const topLeftHudRef = useRef<HTMLDivElement | null>(null);
  const topRightHudRef = useRef<HTMLDivElement | null>(null);
  const bottomStatsHudRef = useRef<HTMLDivElement | null>(null);
  const bottomDockHudRef = useRef<HTMLDivElement | null>(null);
  const snapshotRef = useRef<TelemetrySnapshot | null>(snapshot);
  const selectedKeyRef = useRef<string | null>(selectedKey);
  const onSelectRef = useRef(onSelectProcess);

  const [webglError, setWebglError] = useState<string | null>(null);
  const [preset, setPreset] = useState<PresetName>("isometric");
  const [autoOrbit, setAutoOrbit] = useState(true);
  const [iceShields, setIceShields] = useState(true);
  const [calloutsEnabled, setCalloutsEnabled] = useState(true);
  const [bloomEnabled, setBloomEnabled] = useState(true);
  const [canvasWidth, setCanvasWidth] = useState<number>(() =>
    typeof window !== "undefined" ? window.innerWidth : 1280,
  );
  const [legendOpen, setLegendOpen] = useState<boolean | null>(null);
  const legendExpanded = legendOpen ?? canvasWidth >= 1050;

  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const [hoverPos, setHoverPos] = useState<{ x: number; y: number } | null>(null);
  const [stats, setStats] = useState<ObservatoryStats>({
    fps: 0,
    nodes: 0,
    arcs: 0,
    beacons: 0,
    collapsed: 0,
  });

  const autoOrbitRef = useRef(autoOrbit);
  const iceShieldsRef = useRef(iceShields);
  const calloutsEnabledRef = useRef(calloutsEnabled);
  const bloomEnabledRef = useRef(bloomEnabled);

  const apiRef = useRef<{
    goPreset: (name: PresetName) => void;
    setAutoOrbit: (on: boolean) => void;
  } | null>(null);

  // Pooled DOM refs for 60fps 45° Palantir Leader-Line Callouts (zero React re-renders)
  const svgGroupsRef = useRef<(SVGGElement | null)[]>([]);
  const svgDotsRef = useRef<(SVGCircleElement | null)[]>([]);
  const svgRingsRef = useRef<(SVGCircleElement | null)[]>([]);
  const svgLinesRef = useRef<(SVGPolylineElement | null)[]>([]);
  const pillDivsRef = useRef<(HTMLDivElement | null)[]>([]);
  const pillTitleRef = useRef<(HTMLSpanElement | null)[]>([]);
  const pillMetaRef = useRef<(HTMLSpanElement | null)[]>([]);

  snapshotRef.current = snapshot;
  selectedKeyRef.current = selectedKey;
  onSelectRef.current = onSelectProcess;
  autoOrbitRef.current = autoOrbit;
  iceShieldsRef.current = iceShields;
  calloutsEnabledRef.current = calloutsEnabled;
  bloomEnabledRef.current = bloomEnabled;

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({
        antialias: true,
        alpha: false,
        powerPreference: "high-performance",
      });
      const gl = renderer.getContext();
      if (!gl || (typeof gl.isContextLost === "function" && gl.isContextLost())) {
        renderer.dispose();
        throw new Error("WebGL2 context unavailable");
      }
    } catch (err) {
      setWebglError(err instanceof Error ? err.message : "WebGL2 context creation failed");
      return;
    }

    let disposed = false;
    const canvas = renderer.domElement;
    canvas.style.display = "block";
    canvas.style.position = "absolute";
    canvas.style.inset = "0";
    canvas.style.width = "100%";
    canvas.style.height = "100%";
    canvas.style.cursor = "grab";
    canvas.style.touchAction = "none";
    container.appendChild(canvas);

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    let viewW = Math.max(1, container.clientWidth || 800);
    let viewH = Math.max(1, container.clientHeight || 520);
    renderer.setPixelRatio(dpr);
    renderer.setSize(viewW, viewH, false);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.06;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(BG);

    const camera = new THREE.PerspectiveCamera(44, viewW / viewH, 0.1, 160);
    camera.position.set(...PRESETS.isometric.position);
    camera.lookAt(...PRESETS.isometric.target);

    // Calibrated cinematic lighting
    scene.add(new THREE.HemisphereLight(0x88b8de, 0x05070a, 0.65));
    const keyLight = new THREE.DirectionalLight(0xdbeafe, 2.0);
    keyLight.position.set(10, 15, 9);
    scene.add(keyLight);
    const fillLight = new THREE.DirectionalLight(0x06b6d4, 1.15);
    fillLight.position.set(-12, 8, 6);
    scene.add(fillLight);
    const rimLight = new THREE.DirectionalLight(0xff7a1a, 1.05);
    rimLight.position.set(-5, 6, -13);
    scene.add(rimLight);

    // Tiny zero-asset procedural PMREM studio environment for crisp diamond speculars
    let envRT: THREE.WebGLRenderTarget | null = null;
    try {
      const envScene = createProceduralStudioEnvScene();
      const pmrem = new THREE.PMREMGenerator(renderer);
      try {
        envRT = pmrem.fromScene(envScene, 0.04, 0.1, 100);
        scene.environment = envRT.texture;
        scene.environmentIntensity = 0.55;
      } finally {
        pmrem.dispose();
        disposeObject(envScene);
      }
    } catch {
      scene.environment = null;
      envRT?.dispose();
      envRT = null;
    }

    // Procedural GLSL deep-space sky dome, centered on the camera every frame
    const skyDome = buildSkyDome();
    skyDome.mesh.position.copy(camera.position);
    scene.add(skyDome.mesh);

    // Selective postprocessing bloom with 4x MSAA HalfFloat composer + safe fallback
    let composer: EffectComposer | null = null;
    let composerTarget: THREE.WebGLRenderTarget | null = null;
    let renderPass: RenderPass | null = null;
    let bloomPass: UnrealBloomPass | null = null;
    let outputPass: OutputPass | null = null;

    const buildComposer = (samples: 0 | 4) => {
      const target =
        samples === 4
          ? new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 4 })
          : new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 0 });
      let comp: EffectComposer | null = null;
      let rp: RenderPass | null = null;
      let bp: UnrealBloomPass | null = null;
      let op: OutputPass | null = null;
      try {
        comp = new EffectComposer(renderer, target);
        comp.setPixelRatio(dpr);
        comp.setSize(viewW, viewH);
        rp = new RenderPass(scene, camera);
        bp = new UnrealBloomPass(new THREE.Vector2(viewW, viewH), 0.24, 0.24, 0.82);
        op = new OutputPass();
        comp.addPass(rp);
        comp.addPass(bp);
        comp.addPass(op);
        return { comp, target, rp, bp, op };
      } catch (err) {
        op?.dispose();
        bp?.dispose();
        rp?.dispose();
        comp?.dispose();
        target.dispose();
        throw err;
      }
    };

    try {
      const gl = renderer.getContext();
      const isWebGL2 =
        typeof WebGL2RenderingContext !== "undefined" && gl instanceof WebGL2RenderingContext;
      const maxSamples = isWebGL2 ? Number(gl.getParameter(gl.MAX_SAMPLES) ?? 0) : 0;
      const wantedSamples = isWebGL2 && maxSamples >= 4 ? 4 : 0;
      let built: ReturnType<typeof buildComposer>;
      try {
        built = buildComposer(wantedSamples);
      } catch (err) {
        if (wantedSamples === 4) {
          built = buildComposer(0);
        } else {
          throw err;
        }
      }
      composer = built.comp;
      composerTarget = built.target;
      renderPass = built.rp;
      bloomPass = built.bp;
      outputPass = built.op;
    } catch {
      composer = null;
      composerTarget = null;
      renderPass = null;
      bloomPass = null;
      outputPass = null;
    }

    const { assets: sharedAssets, set: sharedGeoSet } = createSharedAssets();
    const coreRig = buildCoreRig(scene);
    const referenceRings = buildReferenceRings();
    scene.add(referenceRings);

    const processGroup = new THREE.Group();
    scene.add(processGroup);
    const networkGroup = new THREE.Group();
    scene.add(networkGroup);

    const processNodes = new Map<string, ProcessNodeState>();
    let beaconVisuals: BeaconVisualState[] = [];
    let arcs: ArcState[] = [];
    let activeNetKeys = new Set<string>();
    let collapsedCount = 0;
    let netSig = "";
    let lastSnapshot: TelemetrySnapshot | null | undefined = undefined;
    let lastSyncSelection: string | null | undefined = undefined;

    const hwAnim = {
      cpuPct: 0,
      memFrac: 0,
      gpuUtil: 0,
      gpuTempC: 45,
      gpuVramFrac: 0,
    };

    const tmpColorA = new THREE.Color();
    const tmpColorB = new THREE.Color();
    const tmpColorC = new THREE.Color();
    const tmpVec = new THREE.Vector3();
    const tmpProj = new THREE.Vector3();

    const controls = new OrbitControls(camera, canvas);
    controls.enableDamping = true;
    controls.dampingFactor = 0.075;
    controls.enablePan = false;
    controls.minDistance = 4.6;
    controls.maxDistance = 30;
    controls.minPolarAngle = 0.09;
    controls.maxPolarAngle = Math.PI * 0.482;
    controls.rotateSpeed = 0.65;
    controls.zoomSpeed = 0.85;
    controls.autoRotateSpeed = 0.48;
    controls.target.set(...PRESETS.isometric.target);
    controls.autoRotate = autoOrbitRef.current;
    controls.update();

    interface CameraTransition {
      fromPos: THREE.Vector3;
      toPos: THREE.Vector3;
      fromTarget: THREE.Vector3;
      toTarget: THREE.Vector3;
      t: number;
    }
    let transition: CameraTransition | null = null;

    apiRef.current = {
      goPreset: (name) => {
        const def = PRESETS[name];
        transition = {
          fromPos: camera.position.clone(),
          toPos: new THREE.Vector3(...def.position),
          fromTarget: controls.target.clone(),
          toTarget: new THREE.Vector3(...def.target),
          t: 0,
        };
        controls.autoRotate = false;
      },
      setAutoOrbit: (on) => {
        controls.autoRotate = on && transition === null;
      },
    };

    const handleControlStart = () => {
      transition = null;
      if (autoOrbitRef.current) {
        autoOrbitRef.current = false;
        controls.autoRotate = false;
        setAutoOrbit(false);
      }
    };
    controls.addEventListener("start", handleControlStart);

    function syncNetwork(snap: TelemetrySnapshot | null, beacons: ProviderBeaconInfo[]) {
      const byScope: Record<NetScope, ProviderBeaconInfo[]> = {
        wan: [],
        tailscale: [],
        lan: [],
        listen: [],
      };
      for (const b of beacons) byScope[b.scope].push(b);

      const beaconPosMap = new Map<string, THREE.Vector3>();
      SCOPE_ORDER.forEach((scope, si) => {
        const sector = SCOPE_SECTORS[scope];
        const list = byScope[scope];
        list.forEach((b, i) => {
          const frac = list.length <= 1 ? 0.5 : i / (list.length - 1);
          const angle = sector.start + frac * sector.span;
          const y = THREE.MathUtils.clamp(
            sector.baseY + Math.sin(i * 1.75 + si * 1.1) * 0.55,
            2.15,
            4.75,
          );
          beaconPosMap.set(
            b.key,
            new THREE.Vector3(Math.cos(angle) * BEACON_RADIUS, y, Math.sin(angle) * BEACON_RADIUS),
          );
        });
      });

      interface ArcDesc {
        key: string;
        procKey: string;
        beaconKey: string;
        scope: NetScope;
        established: boolean;
        start: THREE.Vector3;
        ctrl: THREE.Vector3;
        end: THREE.Vector3;
      }

      const arcDescs: ArcDesc[] = [];
      const selected = selectedKeyRef.current;

      for (const b of beacons) {
        if (arcDescs.length >= MAX_ARCS) break;
        const end = beaconPosMap.get(b.key);
        if (!end) continue;
        const owners = Array.from(b.owners)
          .filter((k) => processNodes.has(k))
          .sort((a, bKey) => {
            const selDiff = Number(bKey === selected) - Number(a === selected);
            if (selDiff !== 0) return selDiff;
            const nodeA = processNodes.get(a);
            const nodeB = processNodes.get(bKey);
            return (nodeB?.activityScore ?? 0) - (nodeA?.activityScore ?? 0) || a.localeCompare(bKey);
          })
          .slice(0, 3);

        for (const ownerKey of owners) {
          if (arcDescs.length >= MAX_ARCS) break;
          const node = processNodes.get(ownerKey);
          if (!node) continue;
          const start = node.targetPos.clone();
          const mid = start.clone().add(end).multiplyScalar(0.5);
          const radial = new THREE.Vector3(mid.x, 0, mid.z);
          if (radial.lengthSq() < 1e-4) radial.set(1, 0, 0);
          radial.normalize();
          const lift = b.scope === "listen" ? 0.95 : 1.75 + hash01(`${ownerKey}:${b.key}`) * 0.65;
          const ctrl = mid.clone().addScaledVector(radial, 1.25).add(new THREE.Vector3(0, lift, 0));
          arcDescs.push({
            key: `${ownerKey}->${b.key}`,
            procKey: ownerKey,
            beaconKey: b.key,
            scope: b.scope,
            established: b.established,
            start,
            ctrl,
            end,
          });
        }
      }

      const sigParts: string[] = [];
      for (const b of beacons) {
        const pos = beaconPosMap.get(b.key);
        if (!pos) continue;
        const hostSig = Array.from(b.hostnames).sort().join(",");
        sigParts.push(
          `b:${b.key}:${b.socketCount}:${b.established ? 1 : 0}:${hostSig}:${pos.x.toFixed(2)},${pos.y.toFixed(2)},${pos.z.toFixed(2)}`,
        );
      }
      for (const d of arcDescs) {
        sigParts.push(
          `a:${d.key}:${d.established ? 1 : 0}:${d.start.x.toFixed(2)},${d.start.y.toFixed(2)},${d.start.z.toFixed(2)}:${d.end.x.toFixed(2)},${d.end.y.toFixed(2)}`,
        );
      }
      if (!snap) sigParts.push("none");
      const sig = sigParts.join("|");
      if (sig === netSig) return;
      netSig = sig;

      const prevPhases = new Map<string, number>();
      for (const arc of arcs) {
        if (arc.pulses.length > 0) prevPhases.set(arc.key, arc.phase);
      }

      disposeObject(networkGroup, sharedGeoSet);
      networkGroup.clear();
      arcs = [];
      beaconVisuals = [];

      if (!snap) return;

      // Outer resolved provider beacons
      for (const b of beacons) {
        const pos = beaconPosMap.get(b.key);
        if (!pos) continue;
        const scopeCol = new THREE.Color(SCOPE_COLORS[b.scope]);

        const bRoot = new THREE.Group();
        bRoot.position.set(pos.x, 0, pos.z);
        networkGroup.add(bRoot);

        // Ground pip + drop-line on outer orbital ring
        const gDot = new THREE.Mesh(
          sharedAssets.groundDotGeo,
          new THREE.MeshBasicMaterial({
            color: scopeCol,
            transparent: true,
            opacity: 0.72,
            side: THREE.DoubleSide,
            depthWrite: false,
            blending: THREE.AdditiveBlending,
            toneMapped: false,
          }),
        );
        gDot.position.y = 0.024;
        bRoot.add(gDot);

        const gRing = new THREE.Mesh(
          sharedAssets.groundRingGeo,
          new THREE.MeshBasicMaterial({
            color: scopeCol,
            transparent: true,
            opacity: 0.35,
            side: THREE.DoubleSide,
            depthWrite: false,
            blending: THREE.AdditiveBlending,
            toneMapped: false,
          }),
        );
        gRing.position.y = 0.022;
        bRoot.add(gRing);

        const dLine = new THREE.Line(
          sharedAssets.dropLineGeo,
          new THREE.LineBasicMaterial({
            color: scopeCol,
            transparent: true,
            opacity: 0.2,
            depthWrite: false,
            blending: THREE.AdditiveBlending,
            toneMapped: false,
          }),
        );
        dLine.position.y = 0.025;
        dLine.scale.y = Math.max(0.2, pos.y - 0.025);
        bRoot.add(dLine);

        // Beacon crystal diamond + wireframe edges + orbital halo ring
        const bBody = new THREE.Group();
        bBody.position.y = pos.y;
        bRoot.add(bBody);

        const bDiamond = new THREE.Mesh(
          sharedAssets.beaconDiamondGeo,
          new THREE.MeshStandardMaterial({
            color: 0x0a0f16,
            emissive: scopeCol,
            emissiveIntensity: b.established ? 1.55 : 0.7,
            metalness: 0.8,
            roughness: 0.24,
            flatShading: true,
          }),
        );
        bDiamond.add(
          new THREE.LineSegments(
            sharedAssets.beaconEdgeGeo,
            new THREE.LineBasicMaterial({
              color: scopeCol.clone().lerp(C_WHITE, 0.35),
              transparent: true,
              opacity: 0.9,
              depthWrite: false,
              blending: THREE.NormalBlending,
              toneMapped: false,
            }),
          ),
        );
        bBody.add(bDiamond);

        const bRing = new THREE.Mesh(
          sharedAssets.beaconRingGeo,
          new THREE.MeshBasicMaterial({
            color: scopeCol,
            transparent: true,
            opacity: b.established ? 0.78 : 0.42,
            depthWrite: false,
            blending: THREE.AdditiveBlending,
            toneMapped: false,
          }),
        );
        bRing.lookAt(0, pos.y, 0);
        bBody.add(bRing);

        beaconVisuals.push({
          info: b,
          pos: pos.clone(),
          spinner: bRing,
          diamond: bDiamond,
        });
      }

      // 3D Fiber-Optic Laser Arcs + 60fps Additive Light-Pulse Particles
      for (const d of arcDescs) {
        const curve = new THREE.QuadraticBezierCurve3(d.start, d.ctrl, d.end);
        const tubeGeo = new THREE.TubeGeometry(curve, 32, d.established ? 0.017 : 0.01, 6, false);
        const scopeCol = new THREE.Color(SCOPE_COLORS[d.scope]);
        const baseOpacity = d.established ? 0.28 : 0.13;
        const tubeMat = new THREE.MeshBasicMaterial({
          color: scopeCol,
          transparent: true,
          opacity: baseOpacity,
          depthWrite: false,
          blending: THREE.AdditiveBlending,
          toneMapped: false,
        });
        networkGroup.add(new THREE.Mesh(tubeGeo, tubeMat));

        const pulses: THREE.Mesh[] = [];
        let phase = hash01(d.key);
        if (d.established) {
          phase = prevPhases.get(d.key) ?? phase;
          const pulseColor = scopeCol.clone().lerp(C_WHITE, 0.65).multiplyScalar(1.5);
          for (let pIdx = 0; pIdx < 2; pIdx++) {
            const pMat = new THREE.MeshBasicMaterial({
              color: pulseColor,
              transparent: true,
              opacity: 0.95,
              depthWrite: false,
              blending: THREE.AdditiveBlending,
              toneMapped: false,
            });
            const pulse = new THREE.Mesh(sharedAssets.pulseGeo, pMat);
            pulse.position.copy(curve.getPointAt((phase + pIdx * 0.5) % 1));
            networkGroup.add(pulse);
            pulses.push(pulse);
          }
        }

        arcs.push({
          key: d.key,
          procKey: d.procKey,
          beaconKey: d.beaconKey,
          curve,
          tubeMat,
          pulses,
          phase,
          speed: 0.24 + hash01(`${d.key}:spd`) * 0.18,
          baseOpacity,
          established: d.established,
        });
      }
    }

    function syncSnapshot(snap: TelemetrySnapshot | null) {
      if (!snap) {
        activeNetKeys = new Set<string>();
        collapsedCount = 0;
        for (const [, node] of processNodes) {
          processGroup.remove(node.root);
          disposeObject(node.root, sharedGeoSet);
        }
        processNodes.clear();
        syncNetwork(null, []);
        return;
      }

      const computed = computeProviderBeacons(snap.sockets);
      activeNetKeys = computed.activeNetKeys;
      const beacons = computed.beacons;

      const processes = snap.processes;
      let maxMem = 1;
      for (const p of processes) maxMem = Math.max(maxMem, p.memoryBytes);
      const selected = selectedKeyRef.current;

      const scored = processes.map((p) => {
        const key = procKey(p);
        const isSelected = key === selected;
        const isNet = activeNetKeys.has(key);
        const isSuspended = p.suspended;
        const isEco = p.ecoQos === "eco";
        const isProtected = p.protection.status === "protected";
        const memNorm = Math.sqrt(Math.max(0, p.memoryBytes) / maxMem);
        const cpuNorm = Math.min(Math.max(0, p.cpuPercent) / 35, 1);
        const activity = memNorm * 0.58 + cpuNorm * 0.42;

        let priority = activity;
        if (isSelected) priority += 1e9;
        else if (isNet) priority += 1e6;
        else if (isSuspended) priority += 5e5;
        else if (isEco) priority += 2e5;
        else if (isProtected && activity > 0.15) priority += 1e5;

        return { p, key, priority, activity, isSelected, isNet, isSuspended };
      });

      scored.sort((a, b) => b.priority - a.priority);
      const chosen = scored.slice(0, MAX_PROCESS_NODES);
      collapsedCount = Math.max(0, processes.length - chosen.length);

      // Split into Inner Orbital Tier (highest priority / selected / active network) & Outer Tier
      const innerList = chosen.slice(0, Math.min(INNER_TIER_CAP, chosen.length));
      const outerList = chosen.slice(innerList.length);

      // Deterministic sort within each tier for zero positional jumping on snapshot updates
      innerList.sort((a, b) => a.key.localeCompare(b.key));
      outerList.sort((a, b) => a.key.localeCompare(b.key));

      const chosenKeys = new Set<string>();
      const placeTier = (
        list: typeof chosen,
        tier: "inner" | "outer",
        radius: number,
        angleOffset: number,
      ) => {
        list.forEach((item, idx) => {
          const { p, key, activity } = item;
          chosenKeys.add(key);

          const angle = (idx / Math.max(list.length, 1)) * Math.PI * 2 + angleOffset;
          const elevBase = tier === "inner" ? PROC_Y_MIN + 0.45 : PROC_Y_MIN;
          const elevSpan = tier === "inner" ? PROC_Y_MAX - elevBase : PROC_Y_MAX - 0.5 - elevBase;
          const targetY = THREE.MathUtils.clamp(
            elevBase + activity * elevSpan + (hash01(`${key}:y`) - 0.5) * 0.32,
            PROC_Y_MIN,
            PROC_Y_MAX,
          );
          const targetPos = new THREE.Vector3(Math.cos(angle) * radius, targetY, Math.sin(angle) * radius);

          let node = processNodes.get(key);
          if (!node) {
            node = createProcessNode(p, key, tier, targetPos, sharedAssets);
            processNodes.set(key, node);
            processGroup.add(node.root);
          }

          node.proc = p;
          node.tier = tier;
          node.activityScore = activity;
          node.targetPos.copy(targetPos);
          node.targetScale = THREE.MathUtils.clamp(0.82 + activity * 0.52, 0.82, 1.35);

          const state = resolveProcState(p, key === selected, activeNetKeys.has(key));
          node.targetColor.set(PROC_STATE_COLORS[state]);
        });
      };

      placeTier(innerList, "inner", INNER_ORBIT_RADIUS, 0.25);
      placeTier(outerList, "outer", OUTER_ORBIT_RADIUS, 0.62);

      for (const [key, node] of Array.from(processNodes.entries())) {
        if (!chosenKeys.has(key)) {
          processGroup.remove(node.root);
          disposeObject(node.root, sharedGeoSet);
          processNodes.delete(key);
        }
      }

      syncNetwork(snap, beacons);
    }

    // --- Raycaster Picking & Hover ---
    const raycaster = new THREE.Raycaster();
    const pointerNdc = new THREE.Vector2();
    let pointerDown: { x: number; y: number; button: number } | null = null;
    let pointerMoved = false;
    let hoveredNodeKey: string | null = null;

    const pickAt = (clientX: number, clientY: number): string | null => {
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      pointerNdc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
      pointerNdc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(pointerNdc, camera);
      const pickables: THREE.Object3D[] = [];
      for (const node of processNodes.values()) pickables.push(node.pickMesh);
      if (pickables.length === 0) return null;
      const hits = raycaster.intersectObjects(pickables, false);
      if (hits.length === 0) return null;
      return (hits[0]?.object.userData.nodeKey as string | undefined) ?? null;
    };

    const updateHover = (key: string | null, clientX: number, clientY: number) => {
      if (key !== hoveredNodeKey) {
        hoveredNodeKey = key;
        setHoveredKey(key);
      }
      canvas.style.cursor = key ? "pointer" : "grab";
      if (key) {
        const rect = canvas.getBoundingClientRect();
        const cardW = 300;
        const cardH = 310;
        const rawX = clientX - rect.left + 20;
        const rawY = clientY - rect.top - 24;
        const x = Math.max(14, Math.min(rawX, Math.max(14, rect.width - cardW - 14)));
        const y = Math.max(14, Math.min(rawY, Math.max(14, rect.height - cardH - 14)));
        setHoverPos((prev) => (prev && prev.x === x && prev.y === y ? prev : { x, y }));
      }
    };

    const onPointerMove = (ev: PointerEvent) => {
      if (pointerDown) {
        if (Math.hypot(ev.clientX - pointerDown.x, ev.clientY - pointerDown.y) > 6) {
          pointerMoved = true;
        }
        if (pointerMoved) return;
      }
      updateHover(pickAt(ev.clientX, ev.clientY), ev.clientX, ev.clientY);
    };

    const onPointerDown = (ev: PointerEvent) => {
      pointerDown = { x: ev.clientX, y: ev.clientY, button: ev.button };
      pointerMoved = false;
    };

    const onPointerUp = (ev: PointerEvent) => {
      const down = pointerDown;
      pointerDown = null;
      const moved =
        pointerMoved || (down ? Math.hypot(ev.clientX - down.x, ev.clientY - down.y) > 6 : false);
      pointerMoved = false;
      if (!down || down.button !== 0 || ev.button !== 0 || moved) return;
      const key = pickAt(ev.clientX, ev.clientY);
      if (!key) return;
      const node = processNodes.get(key);
      if (node) onSelectRef.current(node.proc);
    };

    const onPointerCancel = () => {
      pointerDown = null;
      pointerMoved = false;
    };

    const onPointerLeave = () => {
      if (hoveredNodeKey !== null) {
        hoveredNodeKey = null;
        setHoveredKey(null);
      }
      canvas.style.cursor = "grab";
    };

    canvas.addEventListener("pointermove", onPointerMove);
    canvas.addEventListener("pointerdown", onPointerDown);
    canvas.addEventListener("pointerup", onPointerUp);
    canvas.addEventListener("pointercancel", onPointerCancel);
    canvas.addEventListener("pointerleave", onPointerLeave);

    // Real DOM tracking for the four corner HUD exclusion boxes.
    let hudExclusions: ScreenRect[] = [];
    const measureHudExclusions = () => {
      const containerRect = container.getBoundingClientRect();
      const hudNodes = [
        topLeftHudRef.current,
        topRightHudRef.current,
        bottomStatsHudRef.current,
        bottomDockHudRef.current,
      ];
      const next: ScreenRect[] = [];
      for (const node of hudNodes) {
        if (!node) continue;
        const rect = node.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        next.push({
          x: rect.left - containerRect.left - CALLOUT_HUD_MARGIN,
          y: rect.top - containerRect.top - CALLOUT_HUD_MARGIN,
          w: rect.width + CALLOUT_HUD_MARGIN * 2,
          h: rect.height + CALLOUT_HUD_MARGIN * 2,
        });
      }
      hudExclusions = next;
    };

    const handleResize = () => {
      viewW = Math.max(1, container.clientWidth);
      viewH = Math.max(1, container.clientHeight);
      camera.aspect = viewW / viewH;
      camera.updateProjectionMatrix();
      renderer.setSize(viewW, viewH, false);
      if (composer) {
        composer.setSize(viewW, viewH);
        bloomPass?.resolution.set(viewW, viewH);
      }
      setCanvasWidth((prev) => (prev === viewW ? prev : viewW));
      measureHudExclusions();
    };
    const resizeObserver = new ResizeObserver(handleResize);
    resizeObserver.observe(container);
    window.addEventListener("resize", handleResize);

    const hudResizeObserver = new ResizeObserver(() => measureHudExclusions());
    for (const node of [
      topLeftHudRef.current,
      topRightHudRef.current,
      bottomStatsHudRef.current,
      bottomDockHudRef.current,
    ]) {
      if (node) hudResizeObserver.observe(node);
    }
    setCanvasWidth((prev) => (prev === viewW ? prev : viewW));
    measureHudExclusions();

    // --- 45° Palantir Leader-Line Callout Projection (Imperative DOM Pool) ---
    function hideAllCallouts() {
      for (let i = 0; i < MAX_CALLOUTS; i++) {
        const g = svgGroupsRef.current[i];
        const div = pillDivsRef.current[i];
        if (g) g.style.display = "none";
        if (div) div.style.display = "none";
      }
    }

    const pillSizeCache = new Map<string, { w: number; h: number }>();

    function updateProjectedCallouts(sel: string | null, hov: string | null) {
      if (!calloutsEnabledRef.current || viewW < 320 || viewH < 260) {
        hideAllCallouts();
        return;
      }

      const candidates: CalloutCandidate[] = [];
      const includedProcs = new Set<string>();
      const seenProcNames = new Set<string>();
      const compactLayout = viewW < 960;
      const autoProcCap = compactLayout ? 2 : MAX_AUTO_PROCESS_CALLOUTS;
      const beaconCap = compactLayout ? 2 : MAX_BEACON_CALLOUTS;
      let autoProcessCount = 0;

      const pushProcessCandidate = (node: ProcessNodeState, priority: number, emphasized: boolean) => {
        if (includedProcs.has(node.key)) return;
        const nameKey = node.proc.name.trim().toLowerCase();
        if (!emphasized) {
          if (seenProcNames.has(nameKey) || autoProcessCount >= autoProcCap) return;
          autoProcessCount += 1;
        }
        includedProcs.add(node.key);
        seenProcNames.add(nameKey);
        const isSel = node.key === sel;
        const state = resolveProcState(node.proc, isSel, activeNetKeys.has(node.key));
        const meta = node.proc.suspended
          ? "SUSPENDED"
          : `${node.proc.cpuPercent.toFixed(1)}% · ${formatBytes(node.proc.memoryBytes)}`;
        candidates.push({
          id: `p:${node.key}`,
          title: truncateText(node.proc.name, 18),
          meta,
          accent: PROC_STATE_COLORS[state],
          worldPos: new THREE.Vector3(
            node.currentPos.x,
            node.bodyGroup.position.y + 0.32,
            node.currentPos.z,
          ),
          priority,
          kind: "process",
          emphasized,
        });
      };

      if (sel) {
        const selNode = processNodes.get(sel);
        if (selNode) pushProcessCandidate(selNode, 1000, true);
      }
      if (hov && hov !== sel) {
        const hovNode = processNodes.get(hov);
        if (hovNode) pushProcessCandidate(hovNode, 900, true);
      }

      // Auto process callouts: unique lowercase process names only, capped cleanly.
      const topProcs = Array.from(processNodes.values())
        .filter((n) => !includedProcs.has(n.key))
        .sort(
          (a, b) =>
            Number(activeNetKeys.has(b.key)) - Number(activeNetKeys.has(a.key)) ||
            b.activityScore - a.activityScore,
        );
      for (const n of topProcs) {
        if (autoProcessCount >= autoProcCap) break;
        pushProcessCandidate(n, 400 + n.activityScore * 100, false);
      }

      // Top outer resolved provider beacons (prioritizing those connected to selected/hovered)
      const focusedBeaconKeys = new Set<string>();
      for (const a of arcs) {
        if (a.procKey === sel || a.procKey === hov) focusedBeaconKeys.add(a.beaconKey);
      }
      const topBeacons = [...beaconVisuals]
        .sort(
          (a, b) =>
            Number(focusedBeaconKeys.has(b.info.key)) - Number(focusedBeaconKeys.has(a.info.key)) ||
            b.info.socketCount - a.info.socketCount,
        )
        .slice(0, beaconCap);

      for (const bv of topBeacons) {
        const isFocused = focusedBeaconKeys.has(bv.info.key);
        const firstHost = bv.info.hostnames.values().next().value as string | undefined;
        const meta = firstHost
          ? compactHost(firstHost)
          : `${SCOPE_LABELS[bv.info.scope]} · ${formatSocketCount(bv.info.socketCount)}`;
        const baseTitle = bv.info.providerGroup.trim() || bv.info.label;
        const title =
          bv.info.socketCount > 1
            ? `${truncateText(baseTitle, 15)} (${bv.info.socketCount})`
            : truncateText(baseTitle, 20);
        candidates.push({
          id: `b:${bv.info.key}`,
          title,
          meta,
          accent: SCOPE_COLORS[bv.info.scope],
          worldPos: new THREE.Vector3(bv.pos.x, bv.pos.y + 0.24, bv.pos.z),
          priority: isFocused ? 750 : 250 + bv.info.socketCount * 4,
          kind: "beacon",
          emphasized: isFocused,
        });
      }

      candidates.sort((a, b) => b.priority - a.priority);
      const limited = candidates.slice(0, MAX_CALLOUTS);

      // Populate + measure actual pill sizes into the DOM pool (cached per text pair).
      for (let i = 0; i < MAX_CALLOUTS; i++) {
        const c = limited[i];
        const div = pillDivsRef.current[i];
        const titleEl = pillTitleRef.current[i];
        const metaEl = pillMetaRef.current[i];
        if (!c || !div || !titleEl || !metaEl) continue;
        if (titleEl.textContent !== c.title) titleEl.textContent = c.title;
        if (metaEl.textContent !== c.meta) metaEl.textContent = c.meta;
        const sizeKey = `${c.title}\u0000${c.meta}`;
        if (!pillSizeCache.has(sizeKey)) {
          div.style.display = "flex";
          div.style.transform = "translate3d(-9999px, -9999px, 0)";
          const w = Math.ceil(div.offsetWidth) + 3;
          const h = Math.ceil(div.offsetHeight) + 2;
          if (pillSizeCache.size > 400) pillSizeCache.clear();
          pillSizeCache.set(sizeKey, { w: Math.max(48, w), h: Math.max(22, h) });
        }
      }

      const safeLeft = CALLOUT_SAFE_MARGIN;
      const safeRight = viewW - CALLOUT_SAFE_MARGIN;
      const safeTop = CALLOUT_SAFE_MARGIN;
      const safeBottom = viewH - CALLOUT_SAFE_MARGIN;
      const shelf = viewW < 640 ? 14 : 22;
      const diagBase = viewW < 640 ? 14 : 22;

      const overlaps = (a: ScreenRect, b: ScreenRect, pad: number) =>
        a.x < b.x + b.w + pad &&
        a.x + a.w + pad > b.x &&
        a.y < b.y + b.h + pad &&
        a.y + a.h + pad > b.y;

      const placedRects: ScreenRect[] = [];
      const placedBySlot = new Map<number, ProjectedCallout>();
      const verticalSteps = [
        0, -1, 1, -2, 2, -3, 3, -4, 4, -5, 5, -6, 6, -7, 7, -8, 8, -9, 9, -10, 10, -11, 11, -12, 12,
      ];

      for (let i = 0; i < limited.length; i++) {
        const c = limited[i]!;
        if (placedRects.length >= MAX_CALLOUTS) break;
        const size = pillSizeCache.get(`${c.title}\u0000${c.meta}`);
        if (!size) continue;
        if (size.w > safeRight - safeLeft || size.h > safeBottom - safeTop) continue;

        tmpProj.copy(c.worldPos).project(camera);
        if (tmpProj.z < -1 || tmpProj.z > 1) continue;
        const px = (tmpProj.x * 0.5 + 0.5) * viewW;
        const py = (-tmpProj.y * 0.5 + 0.5) * viewH;
        if (px < 8 || px > viewW - 8 || py < 8 || py > viewH - 8) continue;
        const dotRect: ScreenRect = { x: px - 2, y: py - 2, w: 4, h: 4 };
        if (hudExclusions.some((e) => overlaps(dotRect, e, 0))) continue;

        const preferLeft = px > viewW - 240 ? true : px < 240 ? false : px > viewW * 0.5;
        const sideOrder: ("left" | "right")[] = preferLeft ? ["left", "right"] : ["right", "left"];
        const anchorY = py - size.h / 2;
        const stepY = size.h + CALLOUT_PILL_GAP;

        let placed: ProjectedCallout | null = null;
        for (const side of sideOrder) {
          if (placed) break;
          const rawX = side === "right" ? px + diagBase + shelf : px - diagBase - shelf - size.w;
          const pillX = THREE.MathUtils.clamp(rawX, safeLeft, safeRight - size.w);
          for (const step of verticalSteps) {
            const pillY = THREE.MathUtils.clamp(
              anchorY + step * stepY,
              safeTop,
              safeBottom - size.h,
            );
            const rect: ScreenRect = { x: pillX, y: pillY, w: size.w, h: size.h };
            if (hudExclusions.some((e) => overlaps(rect, e, 0))) continue;
            if (placedRects.some((p) => overlaps(rect, p, CALLOUT_PILL_GAP))) continue;
            const ly = pillY + size.h / 2;
            const dy = Math.abs(py - ly);
            const diagStep = Math.min(34, Math.max(12, dy));
            let elbowX: number;
            let endX: number;
            if (side === "right") {
              endX = pillX;
              elbowX = Math.min(px + diagStep, Math.max(px, endX - 2));
            } else {
              endX = pillX + size.w;
              elbowX = Math.max(px - diagStep, Math.min(px, endX + 2));
            }
            placed = {
              candidate: c,
              slot: i,
              px,
              py,
              ly,
              elbowX,
              endX,
              pillX,
              pillY,
              width: size.w,
              height: size.h,
              side,
            };
            break;
          }
        }
        if (placed) {
          placedBySlot.set(i, placed);
          placedRects.push({
            x: placed.pillX,
            y: placed.pillY,
            w: placed.width,
            h: placed.height,
          });
        }
      }

      for (let i = 0; i < MAX_CALLOUTS; i++) {
        const g = svgGroupsRef.current[i];
        const dot = svgDotsRef.current[i];
        const ring = svgRingsRef.current[i];
        const line = svgLinesRef.current[i];
        const div = pillDivsRef.current[i];
        const titleEl = pillTitleRef.current[i];
        const metaEl = pillMetaRef.current[i];

        const item = placedBySlot.get(i);
        if (!item || !g || !dot || !ring || !line || !div || !titleEl || !metaEl) {
          if (g) g.style.display = "none";
          if (div) div.style.display = "none";
          continue;
        }

        const { candidate, px, py, ly, elbowX, endX, pillX, pillY, side } = item;

        g.style.display = "block";
        dot.setAttribute("cx", px.toFixed(1));
        dot.setAttribute("cy", py.toFixed(1));
        dot.setAttribute("fill", candidate.accent);
        ring.setAttribute("cx", px.toFixed(1));
        ring.setAttribute("cy", py.toFixed(1));
        ring.setAttribute("stroke", candidate.accent);
        line.setAttribute(
          "points",
          `${px.toFixed(1)},${py.toFixed(1)} ${elbowX.toFixed(1)},${ly.toFixed(1)} ${endX.toFixed(1)},${ly.toFixed(1)}`,
        );
        line.setAttribute("stroke", candidate.accent);
        line.setAttribute("stroke-opacity", candidate.emphasized ? "0.95" : "0.62");

        div.style.display = "flex";
        div.style.transform = `translate3d(${pillX.toFixed(1)}px, ${pillY.toFixed(1)}px, 0)`;
        div.style.borderColor = candidate.emphasized ? `${candidate.accent}CC` : `${candidate.accent}55`;
        div.style.borderLeftColor = side === "right" ? candidate.accent : `${candidate.accent}55`;
        div.style.borderRightColor = side === "left" ? candidate.accent : `${candidate.accent}55`;
        div.style.borderLeftWidth = side === "right" ? "2.5px" : "1px";
        div.style.borderRightWidth = side === "left" ? "2.5px" : "1px";
        div.style.boxShadow = candidate.emphasized
          ? `0 0 18px ${candidate.accent}33, 0 6px 18px rgba(0,0,0,0.6)`
          : "0 4px 14px rgba(0,0,0,0.5)";

        if (titleEl.textContent !== candidate.title) titleEl.textContent = candidate.title;
        if (metaEl.textContent !== candidate.meta) metaEl.textContent = candidate.meta;
        titleEl.style.color = candidate.emphasized ? "#F8FAFC" : "#DDE7F2";
        metaEl.style.color = candidate.accent;
      }
    }

    // --- Animation Loop ---
    let raf = 0;
    let lastFrame = performance.now();
    let fpsWindowStart = lastFrame;
    let fpsFrames = 0;
    let lastHudMeasure = 0;

    const animate = (now: number) => {
      if (disposed) return;
      raf = requestAnimationFrame(animate);
      const dt = Math.min(0.05, Math.max(0.001, (now - lastFrame) / 1000));
      lastFrame = now;
      const t = now / 1000;
      if (now - lastHudMeasure > 500) {
        lastHudMeasure = now;
        measureHudExclusions();
      }

      const snap = snapshotRef.current;
      const sel = selectedKeyRef.current;
      if (snap !== lastSnapshot || sel !== lastSyncSelection) {
        lastSnapshot = snap;
        lastSyncSelection = sel;
        syncSnapshot(snap);
      }

      // Smooth cubic ease-in-out camera preset transitions
      if (transition) {
        transition.t = Math.min(1, transition.t + dt / 0.85);
        const k =
          transition.t < 0.5
            ? 4 * transition.t * transition.t * transition.t
            : 1 - Math.pow(-2 * transition.t + 2, 3) / 2;
        camera.position.lerpVectors(transition.fromPos, transition.toPos, k);
        controls.target.lerpVectors(transition.fromTarget, transition.toTarget, k);
        if (transition.t >= 1) {
          transition = null;
          controls.autoRotate = autoOrbitRef.current;
        }
      }
      controls.update();

      // Keep the procedural sky dome centered on the camera
      skyDome.mesh.position.copy(camera.position);

      // --- Layer 1: J.A.R.V.I.S. Core Sphere + 3 Gyroscopic Rings ---
      const rawCpu = THREE.MathUtils.clamp(snap?.cpuTotalPercent ?? 0, 0, 100);
      const memTotal = snap?.memoryTotalBytes ?? 0;
      const memUsed = snap?.memoryUsedBytes ?? 0;
      const rawMem = memTotal > 0 ? THREE.MathUtils.clamp(memUsed / memTotal, 0, 1) : 0;
      const gpu = snap?.gpu;
      const gpuAvail = gpu?.available === true;
      const rawGpuUtil = gpuAvail ? THREE.MathUtils.clamp(gpu.utilizationGpuPct ?? 0, 0, 100) : 0;
      const rawGpuTemp = gpuAvail ? (gpu.temperatureC ?? 45) : 45;
      const rawGpuVram =
        gpuAvail && gpu && gpu.memoryTotalBytes && gpu.memoryTotalBytes > 0 && gpu.memoryUsedBytes != null
          ? THREE.MathUtils.clamp(gpu.memoryUsedBytes / gpu.memoryTotalBytes, 0, 1)
          : 0;
      const hwEase = 1 - Math.exp(-dt * 3.5);
      hwAnim.cpuPct += (rawCpu - hwAnim.cpuPct) * hwEase;
      hwAnim.memFrac += (rawMem - hwAnim.memFrac) * hwEase;
      hwAnim.gpuUtil += (rawGpuUtil - hwAnim.gpuUtil) * hwEase;
      hwAnim.gpuTempC += (rawGpuTemp - hwAnim.gpuTempC) * (1 - Math.exp(-dt * 2.4));
      hwAnim.gpuVramFrac += (rawGpuVram - hwAnim.gpuVramFrac) * hwEase;

      const combinedLoad = THREE.MathUtils.clamp(
        (hwAnim.cpuPct * 0.55 + hwAnim.gpuUtil * 0.45) / 100,
        0,
        1,
      );
      const thermalDrive = Math.max(hwAnim.cpuPct, (hwAnim.gpuTempC - 35) * 2.0, hwAnim.gpuUtil);
      thermalColorInto(thermalDrive, tmpColorA);
      gpuTempColorInto(hwAnim.gpuTempC, tmpColorB);

      // Update central J.A.R.V.I.S. core sphere
      coreRig.sphereMat.uniforms.uTime!.value = t;
      coreRig.sphereMat.uniforms.uLoad!.value = combinedLoad;
      (coreRig.sphereMat.uniforms.uColorPrimary!.value as THREE.Color).copy(tmpColorA);
      (coreRig.sphereMat.uniforms.uColorSecondary!.value as THREE.Color).copy(tmpColorB);

      coreRig.innerLattice.rotation.y -= dt * (0.28 + combinedLoad * 0.55);
      coreRig.innerLattice.rotation.x += dt * 0.14;
      coreRig.innerLatticeMat.color.copy(tmpColorA).lerp(C_WHITE, 0.28);
      coreRig.tetherMat.color.copy(tmpColorA);
      coreRig.emitterRingMat.color.copy(tmpColorA);
      coreRig.coreLight.color.copy(tmpColorA);
      coreRig.coreLight.intensity = 14 + combinedLoad * 14 + Math.sin(t * 2.8) * 1.5;

      // Helper to update each gyroscopic hardware ring
      const updateGyro = (
        gyro: GyroRingState,
        fraction: number,
        color: THREE.Color,
        speed: number,
        wobbleAmp: number,
      ) => {
        gyro.pivot.rotation.y += dt * speed * gyro.spinSign;
        gyro.pivot.rotation.x = gyro.baseTiltX + Math.sin(t * 0.45 + gyro.baseTiltZ) * wobbleAmp;
        gyro.railMat.color.copy(color);
        gyro.tickMat.color.copy(color);
        const litCount = fraction * gyro.segments.length;
        for (let i = 0; i < gyro.segments.length; i++) {
          const segMat = gyro.segments[i]!;
          const lit = THREE.MathUtils.clamp(litCount - i, 0, 1);
          segMat.color.copy(C_DIM_SLATE).lerp(color, 0.25 + lit * 0.75);
          segMat.opacity = 0.08 + lit * 0.86;
        }
      };

      // Ring 1: CPU Load Gyro
      thermalColorInto(hwAnim.cpuPct, tmpColorC);
      updateGyro(coreRig.cpuGyro, hwAnim.cpuPct / 100, tmpColorC, 0.28 + (hwAnim.cpuPct / 100) * 0.85, 0.06);

      // Ring 2: Memory Matrix Gyro
      tmpColorC.lerpColors(C_EMERALD, C_AMBER, THREE.MathUtils.clamp((hwAnim.memFrac - 0.55) / 0.35, 0, 1));
      updateGyro(coreRig.memGyro, hwAnim.memFrac, tmpColorC, 0.22 + hwAnim.memFrac * 0.35, 0.05);

      // Ring 3: GPU Core Gyro
      const gpuRingFrac = Math.max(hwAnim.gpuUtil / 100, hwAnim.gpuVramFrac * 0.85);
      updateGyro(coreRig.gpuGyro, gpuRingFrac, tmpColorB, 0.18 + (hwAnim.gpuUtil / 100) * 0.95, 0.045);

      // --- Layer 2: Active Process Diamond Glyphs + ICE Cages + Target-Lock Reticles ---
      const hovKey = hoveredNodeKey;
      const showIce = iceShieldsRef.current;
      const posEase = 1 - Math.exp(-dt * 3.8);
      const scaleEase = 1 - Math.exp(-dt * 5.0);
      const colEase = 1 - Math.exp(-dt * 6.5);
      const suspendedPulse = 0.5 + 0.5 * Math.sin(t * 4.4);

      for (const [key, node] of processNodes) {
        const isSel = key === sel;
        const isHov = key === hovKey;
        const isProtected = node.proc.protection.status === "protected";
        const isSuspended = node.proc.suspended;

        node.currentPos.lerp(node.targetPos, posEase);
        node.currentScale += (node.targetScale - node.currentScale) * scaleEase;

        const bob = Math.sin(t * 1.15 + node.bobPhase) * 0.055;
        const displayY = node.currentPos.y + bob;

        node.root.position.set(node.currentPos.x, 0, node.currentPos.z);
        node.bodyGroup.position.y = displayY;
        const focusBoost = isSel ? 1.14 : isHov ? 1.1 : 1.0;
        node.bodyGroup.scale.setScalar(node.currentScale * focusBoost);

        // Vertical laser drop-line exact height to floor anchor
        node.dropLine.scale.y = Math.max(0.1, displayY - 0.025);

        // Semantic color with Violet/Amber live pulse for suspended processes
        const state = resolveProcState(node.proc, isSel, activeNetKeys.has(key));
        if (state === "suspended") {
          node.targetColor.lerpColors(C_VIOLET, C_SUSP_AMBER, suspendedPulse);
        } else {
          node.targetColor.set(PROC_STATE_COLORS[state]);
        }
        node.currentColor.lerp(node.targetColor, colEase);

        node.diamondMat.emissive.copy(node.currentColor);
        const targetEmissive = isSel ? 1.35 : isHov ? 1.2 : 0.52;
        node.diamondMat.emissiveIntensity +=
          (targetEmissive - node.diamondMat.emissiveIntensity) * (1 - Math.exp(-dt * 10));
        node.diamondEdgeMat.color.copy(node.currentColor).lerp(C_WHITE, isSel || isHov ? 0.45 : 0.25);
        node.innerPipMat.color.copy(node.currentColor).lerp(C_WHITE, 0.55);

        node.targetRingMat.color.copy(node.currentColor);
        node.targetRingMat.opacity +=
          ((isSel || isHov ? 0.95 : 0.65) - node.targetRingMat.opacity) * (1 - Math.exp(-dt * 8));
        node.innerRingMat.color.copy(node.currentColor);
        node.targetRing.rotation.y += dt * (isSel ? 1.1 : 0.35);

        node.dropLineMat.color.copy(node.currentColor);
        node.dropLineMat.opacity +=
          ((isSel || isHov ? 0.72 : 0.24) - node.dropLineMat.opacity) * (1 - Math.exp(-dt * 8));

        node.groundRingMat.color.copy(node.currentColor);
        node.groundRingMat.opacity +=
          ((isSel || isHov ? 0.9 : 0.44) - node.groundRingMat.opacity) * (1 - Math.exp(-dt * 8));
        node.groundDotMat.color.copy(node.currentColor);
        const gScale = isSel || isHov ? 1.35 : 1.0;
        node.groundRing.scale.setScalar(gScale);

        // Diamond gentle spin
        node.diamondMesh.rotation.y += dt * (isSuspended ? 0.15 : 0.55);

        // Target-Lock Reticle
        node.reticle.visible = isSel;
        if (isSel) {
          node.reticle.rotation.y += dt * 1.15;
          node.reticle.scale.setScalar(1.0 + Math.sin(t * 4.2) * 0.055);
        }

        // Netrunner Hexagonal ICE Barrier Cage
        const iceActive = isProtected && showIce;
        node.iceCage.visible = iceActive;
        if (iceActive) {
          node.iceCage.rotation.y += dt * 0.42;
          node.iceRingTop.rotation.y += dt * 0.75;
          node.iceRingBottom.rotation.y -= dt * 0.75;
          node.iceInnerRing.rotation.z += dt * 0.95;
          node.iceInnerRing.rotation.y -= dt * 0.5;
          node.iceShellMat.opacity = 0.11 + 0.05 * Math.sin(t * 3.1 + node.bobPhase);
          node.iceEdgeMat.opacity = 0.72 + 0.2 * Math.sin(t * 2.5 + node.bobPhase);
        }

        // Suspended Stasis Ring
        node.stasisRing.visible = isSuspended;
        if (isSuspended) {
          node.stasisRing.rotation.z -= dt * 1.1;
          node.stasisRing.rotation.y += dt * 0.7;
          node.stasisMat.color.lerpColors(C_VIOLET, C_SUSP_AMBER, suspendedPulse);
        }
      }

      // --- Layer 3: Outer Provider Beacons + Fiber-Optic Arcs + 60fps Additive Light Pulses ---
      for (const bv of beaconVisuals) {
        bv.spinner.rotateZ(dt * 0.52);
        bv.diamond.rotation.y += dt * 0.48;
      }

      const anyFocus = Boolean(hovKey || sel);
      for (const arc of arcs) {
        const highlighted = arc.procKey === hovKey || arc.procKey === sel;
        const targetOp = highlighted ? 0.94 : anyFocus ? arc.baseOpacity * 0.32 : arc.baseOpacity;
        arc.tubeMat.opacity += (targetOp - arc.tubeMat.opacity) * (1 - Math.exp(-dt * 8));

        if (arc.pulses.length > 0) {
          arc.phase = (arc.phase + dt * arc.speed * (highlighted ? 1.55 : 1.0)) % 1;
          for (let i = 0; i < arc.pulses.length; i++) {
            const pulse = arc.pulses[i]!;
            const pT = (arc.phase + i * 0.5) % 1;
            arc.curve.getPointAt(pT, tmpVec);
            pulse.position.copy(tmpVec);
            const pScale =
              (highlighted ? 1.65 : anyFocus ? 0.7 : 1.0) * (0.85 + 0.25 * Math.sin(t * 7 + pT * 20));
            pulse.scale.setScalar(pScale);
          }
        }
      }

      // Render via MSAA composer (selective bloom toggled per pass) or direct fallback
      if (composer) {
        if (bloomPass) bloomPass.enabled = bloomEnabledRef.current;
        composer.render(dt);
      } else {
        renderer.render(scene, camera);
      }

      // Update 45° Palantir HUD Callouts
      updateProjectedCallouts(sel, hovKey);

      // Throttled telemetry HUD stats
      fpsFrames += 1;
      if (now - fpsWindowStart >= 500) {
        const fps = Math.round((fpsFrames * 1000) / (now - fpsWindowStart));
        fpsWindowStart = now;
        fpsFrames = 0;
        const next: ObservatoryStats = {
          fps,
          nodes: processNodes.size,
          arcs: arcs.length,
          beacons: beaconVisuals.length,
          collapsed: collapsedCount,
        };
        setStats((prev) =>
          prev.fps === next.fps &&
          prev.nodes === next.nodes &&
          prev.arcs === next.arcs &&
          prev.beacons === next.beacons &&
          prev.collapsed === next.collapsed
            ? prev
            : next,
        );
      }
    };

    raf = requestAnimationFrame(animate);

    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      resizeObserver.disconnect();
      hudResizeObserver.disconnect();
      window.removeEventListener("resize", handleResize);
      canvas.removeEventListener("pointermove", onPointerMove);
      canvas.removeEventListener("pointerdown", onPointerDown);
      canvas.removeEventListener("pointerup", onPointerUp);
      canvas.removeEventListener("pointercancel", onPointerCancel);
      canvas.removeEventListener("pointerleave", onPointerLeave);
      controls.removeEventListener("start", handleControlStart);
      controls.dispose();

      scene.environment = null;
      envRT?.dispose();
      envRT = null;

      bloomPass?.dispose();
      outputPass?.dispose();
      renderPass?.dispose();
      composer?.dispose();
      composerTarget?.dispose();
      composerTarget = null;

      if (skyDome.mesh.parent === scene) scene.remove(skyDome.mesh);
      skyDome.geometry.dispose();
      skyDome.material.dispose();

      if (referenceRings.parent === scene) scene.remove(referenceRings);
      disposeObject(referenceRings);

      disposeObject(scene, sharedGeoSet);
      for (const geo of sharedGeoSet) geo.dispose();
      scene.clear();

      processNodes.clear();
      beaconVisuals = [];
      arcs = [];
      apiRef.current = null;

      renderer.dispose();
      renderer.forceContextLoss();
      if (canvas.parentNode === container) container.removeChild(canvas);
    };
  }, []);

  useEffect(() => {
    apiRef.current?.setAutoOrbit(autoOrbit);
  }, [autoOrbit]);

  const hoveredProc = useMemo(() => {
    if (!snapshot || !hoveredKey) return null;
    return snapshot.processes.find((p) => procKey(p) === hoveredKey) ?? null;
  }, [snapshot, hoveredKey]);

  const hoveredSocketsInfo = useMemo(() => {
    if (!snapshot || !hoveredProc) {
      return { total: 0, activeNet: false, endpoints: [] as ResolvedEndpointSummary[] };
    }
    let total = 0;
    let activeNet = false;
    const epMap = new Map<string, ResolvedEndpointSummary>();

    for (const s of snapshot.sockets) {
      if (
        !s.owner ||
        s.owner.pid !== hoveredProc.key.pid ||
        s.owner.creationTime100ns !== hoveredProc.key.creationTime100ns
      ) {
        continue;
      }
      total += 1;
      const res = resolveSocketProvider(s);
      if (!res) continue;
      if (res.scope !== "listen") activeNet = true;
      const k = `${res.scope}|${res.providerGroup}|${res.detail}`;
      const existing = epMap.get(k);
      if (existing) {
        existing.count += 1;
      } else {
        epMap.set(k, {
          provider: res.providerGroup,
          detail: res.detail,
          scope: res.scope,
          count: 1,
        });
      }
    }

    const endpoints = Array.from(epMap.values())
      .sort((a, b) => Number(a.scope === "listen") - Number(b.scope === "listen") || b.count - a.count)
      .slice(0, 4);

    return { total, activeNet, endpoints };
  }, [snapshot, hoveredProc]);

  const choosePreset = (name: PresetName) => {
    setPreset(name);
    setAutoOrbit(false);
    autoOrbitRef.current = false;
    apiRef.current?.goPreset(name);
  };

  if (webglError) {
    return (
      <div
        style={{
          position: "relative",
          width: "100%",
          height: "100%",
          minHeight: 520,
          background: BG,
          display: "grid",
          placeItems: "center",
          overflow: "hidden",
          color: "#E2E8F0",
          fontFamily: UI_SANS,
        }}
      >
        <div style={{ ...PANEL_STYLE, padding: "24px 28px", maxWidth: 460, textAlign: "center" }}>
          <div style={{ fontFamily: MONO, fontSize: 13, letterSpacing: "0.14em", color: COLOR_PROTECTED, fontWeight: 700 }}>
            OBSERVATORY 3D // WEBGL2 OFFLINE
          </div>
          <div style={{ marginTop: 12, fontSize: 13, lineHeight: 1.6, color: "#CBD5E1" }}>
            Hardware WebGL2 acceleration could not be initialized, so the 3D Intelligence Deck is offline.
            Telemetry tables and process controls remain fully operational.
          </div>
          <div style={{ marginTop: 14, fontFamily: MONO, fontSize: 11, color: "#94A0B2" }}>
            {webglError}
          </div>
        </div>
      </div>
    );
  }

  const cpuPct = snapshot?.cpuTotalPercent ?? 0;
  const memPct =
    snapshot && snapshot.memoryTotalBytes > 0
      ? (snapshot.memoryUsedBytes / snapshot.memoryTotalBytes) * 100
      : 0;
  const gpuAvailable = snapshot?.gpu.available === true;
  const gpuPct = gpuAvailable ? (snapshot?.gpu.utilizationGpuPct ?? 0) : 0;
  const gpuTemp = gpuAvailable ? (snapshot?.gpu.temperatureC ?? null) : null;
  const gpuName = snapshot?.gpu.name?.trim() || "GPU";
  const gpuBadgeLabel = gpuAvailable
    ? compactGpuName(gpuName)
    : snapshot?.gpu.name?.trim()
      ? "GPU N/A"
      : "GPU";
  const gamingPostureActive = snapshot?.health.gamingPostureActive === true;

  const hoverState: ProcVisualState | null = hoveredProc
    ? resolveProcState(hoveredProc, procKey(hoveredProc) === selectedKey, hoveredSocketsInfo.activeNet)
    : null;
  const hoverAccent = hoverState ? PROC_STATE_COLORS[hoverState] : COLOR_IDLE;

  return (
    <div
      style={{
        position: "relative",
        width: "100%",
        height: "100%",
        minHeight: 520,
        background: BG,
        overflow: "hidden",
        color: "#E2E8F0",
        fontFamily: UI_SANS,
        userSelect: "none",
      }}
    >
      {/* WebGL2 Canvas Mount */}
      <div ref={containerRef} style={{ position: "absolute", inset: 0, background: BG }} />

      {/* Subtle cinematic edge vignette */}
      <div
        style={{
          position: "absolute",
          inset: 0,
          pointerEvents: "none",
          background:
            "radial-gradient(ellipse at 50% 46%, rgba(5,7,10,0) 46%, rgba(2,4,7,0.62) 100%)",
        }}
      />

      {/* 45° Palantir Leader-Line SVG + HTML Projected Callout Overlay */}
      <svg
        style={{
          position: "absolute",
          inset: 0,
          width: "100%",
          height: "100%",
          pointerEvents: "none",
          overflow: "visible",
          zIndex: 2,
        }}
      >
        {CALLOUT_INDICES.map((i) => (
          <g
            key={i}
            ref={(el) => {
              svgGroupsRef.current[i] = el;
            }}
            style={{ display: "none" }}
          >
            <circle
              ref={(el) => {
                svgRingsRef.current[i] = el;
              }}
              r={5.5}
              fill="none"
              strokeWidth={1.1}
              strokeOpacity={0.5}
            />
            <circle
              ref={(el) => {
                svgDotsRef.current[i] = el;
              }}
              r={2.6}
            />
            <polyline
              ref={(el) => {
                svgLinesRef.current[i] = el;
              }}
              fill="none"
              strokeWidth={1.25}
              strokeLinejoin="miter"
            />
          </g>
        ))}
      </svg>

      <div
        style={{
          position: "absolute",
          inset: 0,
          pointerEvents: "none",
          overflow: "hidden",
          zIndex: 3,
        }}
      >
        {CALLOUT_INDICES.map((i) => (
          <div
            key={i}
            ref={(el) => {
              pillDivsRef.current[i] = el;
            }}
            style={{
              display: "none",
              position: "absolute",
              left: 0,
              top: 0,
              alignItems: "center",
              gap: 8,
              padding: "4px 9px",
              background: "rgba(5, 9, 14, 0.88)",
              borderStyle: "solid",
              borderWidth: 1,
              backdropFilter: "blur(8px)",
              WebkitBackdropFilter: "blur(8px)",
              whiteSpace: "nowrap",
              willChange: "transform",
            }}
          >
            <span
              ref={(el) => {
                pillTitleRef.current[i] = el;
              }}
              style={{
                fontFamily: MONO,
                fontSize: 12,
                fontWeight: 700,
                letterSpacing: "0.03em",
                color: "#E2ECF7",
              }}
            />
            <span
              ref={(el) => {
                pillMetaRef.current[i] = el;
              }}
              style={{
                fontFamily: MONO,
                fontSize: 11,
                fontWeight: 600,
                letterSpacing: "0.04em",
                opacity: 0.92,
              }}
            />
          </div>
        ))}
      </div>

      {/* Top-Left: Intelligence Deck Identity + Live Core Hardware Strip */}
      <div
        ref={topLeftHudRef}
        style={{
          position: "absolute",
          left: 16,
          top: 14,
          pointerEvents: "none",
          display: "flex",
          flexDirection: "column",
          gap: 8,
          zIndex: 4,
        }}
      >
        <div style={{ ...PANEL_STYLE, padding: "10px 15px" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <span
              style={{
                width: 8,
                height: 8,
                borderRadius: "50%",
                background: snapshot ? COLOR_ECO : COLOR_IDLE,
                boxShadow: snapshot ? `0 0 12px ${COLOR_ECO}` : "none",
              }}
            />
            <span
              style={{
                fontFamily: MONO,
                fontSize: 13,
                fontWeight: 700,
                letterSpacing: "0.14em",
                color: "#ECF3FA",
              }}
            >
              OBSERVATORY DECK <span style={{ color: "#94A0B2" }}>//</span>{" "}
              <span style={{ color: COLOR_NETWORK }}>NETRUNNER ICE</span>
            </span>
            {gamingPostureActive && (
              <span
                style={{
                  fontFamily: MONO,
                  fontSize: 11,
                  fontWeight: 700,
                  letterSpacing: "0.08em",
                  color: "#A7F3D0",
                  background: "rgba(16, 185, 129, 0.18)",
                  border: "1px solid rgba(16, 185, 129, 0.65)",
                  padding: "2px 7px",
                }}
              >
                ECO SWEEP
              </span>
            )}
          </div>
          <div
            style={{
              marginTop: 5,
              fontFamily: MONO,
              fontSize: 11,
              letterSpacing: "0.06em",
              color: "#94A0B2",
            }}
          >
            {snapshot
              ? `${snapshot.processes.length} PROCS · ${snapshot.sockets.length} SOCKETS · ${stats.beacons} BEACONS · +${stats.collapsed} COLLAPSED`
              : "AWAITING LIVE TELEMETRY STREAM"}
          </div>
        </div>

        <div
          style={{
            ...PANEL_STYLE,
            padding: "9px 14px",
            display: "flex",
            gap: 16,
            alignItems: "center",
          }}
        >
          <div>
            <div style={{ fontFamily: MONO, fontSize: 10, letterSpacing: "0.1em", color: "#94A0B2", fontWeight: 700 }}>
              CPU GYRO
            </div>
            <div style={{ fontFamily: MONO, fontSize: 14, fontWeight: 700, color: "#E6F0FA", marginTop: 2 }}>
              {cpuPct.toFixed(1)}%
            </div>
          </div>
          <div style={{ width: 1, height: 26, background: "rgba(56, 84, 110, 0.55)" }} />
          <div>
            <div style={{ fontFamily: MONO, fontSize: 10, letterSpacing: "0.1em", color: "#94A0B2", fontWeight: 700 }}>
              MEM MATRIX
            </div>
            <div style={{ fontFamily: MONO, fontSize: 14, fontWeight: 700, color: "#E6F0FA", marginTop: 2 }}>
              {memPct.toFixed(0)}%
            </div>
          </div>
          <div style={{ width: 1, height: 26, background: "rgba(56, 84, 110, 0.55)" }} />
          <div>
            <div
              title={snapshot?.gpu.name?.trim() || "GPU"}
              style={{
                fontFamily: MONO,
                fontSize: 10,
                letterSpacing: "0.08em",
                color: "#94A0B2",
                fontWeight: 700,
                whiteSpace: "nowrap",
                pointerEvents: "auto",
                cursor: "help",
              }}
            >
              {gpuBadgeLabel}
            </div>
            <div style={{ fontFamily: MONO, fontSize: 14, fontWeight: 700, color: "#E6F0FA", marginTop: 2 }}>
              {gpuPct.toFixed(0)}%{gpuTemp != null ? ` · ${gpuTemp.toFixed(0)}°C` : ""}
            </div>
          </div>
        </div>
      </div>

      {/* Top-Right: Zero-GPU Guarantee + Semantic Legend */}
      <div
        ref={topRightHudRef}
        style={{
          position: "absolute",
          right: 16,
          top: 14,
          display: "flex",
          flexDirection: "column",
          alignItems: "flex-end",
          gap: 6,
          pointerEvents: "none",
          zIndex: 4,
        }}
      >
        <div
          style={{
            ...PANEL_STYLE,
            padding: "6px 11px",
            display: "flex",
            alignItems: "center",
            gap: 7,
          }}
        >
          <span
            style={{
              width: 7,
              height: 7,
              borderRadius: "50%",
              background: COLOR_ECO,
              boxShadow: `0 0 10px ${COLOR_ECO}`,
            }}
          />
          <span
            style={{
              fontFamily: MONO,
              fontSize: 10,
              fontWeight: 700,
              letterSpacing: "0.07em",
              color: "#A7F3D0",
              whiteSpace: "nowrap",
            }}
          >
            0% GPU WHEN TAB CLOSED
          </span>
        </div>

        <div
          style={{
            ...PANEL_STYLE,
            padding: "7px 10px",
            display: "flex",
            flexDirection: "column",
            gap: 4,
            minWidth: 136,
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 10,
            }}
          >
            <span
              style={{
                fontFamily: MONO,
                fontSize: 10,
                letterSpacing: "0.12em",
                color: "#94A0B2",
                fontWeight: 700,
              }}
            >
              GLYPH ENCODING
            </span>
            <button
              type="button"
              onClick={() => setLegendOpen(!legendExpanded)}
              title={legendExpanded ? "Collapse glyph legend" : "Expand glyph legend"}
              style={{
                pointerEvents: "auto",
                fontFamily: MONO,
                fontSize: 9,
                fontWeight: 700,
                letterSpacing: "0.08em",
                color: "#CBD5E1",
                background: "rgba(8, 13, 20, 0.86)",
                border: "1px solid rgba(56, 84, 110, 0.72)",
                padding: "2px 5px",
                cursor: "pointer",
                lineHeight: 1.1,
              }}
            >
              {legendExpanded ? "HIDE" : "SHOW"}
            </button>
          </div>
          {legendExpanded &&
            PROC_LEGEND.map((item) => (
              <div key={item.state} style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span
                  style={{
                    width: 7,
                    height: 7,
                    transform: "rotate(45deg)",
                    background: PROC_STATE_COLORS[item.state],
                    boxShadow: `0 0 8px ${PROC_STATE_COLORS[item.state]}99`,
                  }}
                />
                <span
                  style={{
                    fontFamily: MONO,
                    fontSize: 10,
                    fontWeight: 600,
                    letterSpacing: "0.05em",
                    color: "#CBD5E1",
                  }}
                >
                  {item.label}
                </span>
              </div>
            ))}
        </div>
      </div>

      {/* Bottom HUD Row: Compact Stats Strip + Single-Row Control Dock */}
      <div
        style={{
          position: "absolute",
          left: 16,
          right: 16,
          bottom: 14,
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          gap: 12,
          flexWrap: "nowrap",
          pointerEvents: "none",
          zIndex: 5,
        }}
      >
        <div
          ref={bottomStatsHudRef}
          style={{
            ...PANEL_STYLE,
            padding: "8px 12px",
            display: "flex",
            alignItems: "center",
            gap: 8,
            flexWrap: "nowrap",
            whiteSpace: "nowrap",
            minWidth: 0,
            overflow: "hidden",
            pointerEvents: "none",
          }}
        >
          <span style={{ fontFamily: MONO, fontSize: 11, fontWeight: 700, letterSpacing: "0.05em", color: "#E6F0FA" }}>
            {stats.fps} FPS
          </span>
          <span style={{ fontFamily: MONO, fontSize: 11, color: "#94A0B2" }}>·</span>
          <span style={{ fontFamily: MONO, fontSize: 11, fontWeight: 700, letterSpacing: "0.05em", color: COLOR_NETWORK }}>
            {stats.nodes} NODES
          </span>
          <span style={{ fontFamily: MONO, fontSize: 11, color: "#94A0B2" }}>·</span>
          <span style={{ fontFamily: MONO, fontSize: 11, fontWeight: 700, letterSpacing: "0.05em", color: "#A78BFA" }}>
            {stats.arcs} ARCS
          </span>
          <span style={{ fontFamily: MONO, fontSize: 11, color: "#94A0B2" }}>·</span>
          <span style={{ fontFamily: MONO, fontSize: 11, fontWeight: 700, letterSpacing: "0.05em", color: "#FF7A1A" }}>
            {stats.beacons} BEACONS
          </span>
        </div>

        <div
          ref={bottomDockHudRef}
          style={{
            ...PANEL_STYLE,
            padding: "5px 6px",
            display: "flex",
            alignItems: "center",
            flexWrap: "nowrap",
            flexShrink: 0,
            gap: 5,
            pointerEvents: "auto",
          }}
        >
          {(
            [
              { name: "isometric", label: "ISO", title: "Isometric view" },
              { name: "overhead", label: "TOP", title: "Overhead view" },
              { name: "core", label: "CORE", title: "Core focus" },
            ] as { name: PresetName; label: string; title: string }[]
          ).map(({ name, label, title }) => {
            const active = preset === name;
            return (
              <button
                key={name}
                type="button"
                title={title}
                onClick={() => choosePreset(name)}
                style={{
                  ...CONTROL_BTN_STYLE,
                  color: active ? "#ECFEFF" : "#CBD5E1",
                  borderColor: active ? "rgba(6, 182, 212, 0.9)" : "rgba(56, 84, 110, 0.72)",
                  background: active ? "rgba(8, 52, 68, 0.88)" : "rgba(8, 13, 20, 0.86)",
                  boxShadow: active ? "0 0 18px rgba(6, 182, 212, 0.28)" : "none",
                }}
              >
                {label}
              </button>
            );
          })}

          <div style={{ width: 1, height: 20, background: "rgba(56, 84, 110, 0.7)", margin: "0 1px" }} />

          <button
            type="button"
            title="Toggle ICE shields"
            onClick={() => setIceShields((v) => !v)}
            style={{
              ...CONTROL_BTN_STYLE,
              color: iceShields ? "#FDE68A" : "#94A0B2",
              borderColor: iceShields ? "rgba(245, 158, 11, 0.9)" : "rgba(56, 84, 110, 0.72)",
              background: iceShields ? "rgba(69, 39, 8, 0.84)" : "rgba(8, 13, 20, 0.86)",
              boxShadow: iceShields ? "0 0 16px rgba(245, 158, 11, 0.24)" : "none",
            }}
          >
            ICE
          </button>

          <button
            type="button"
            title="Toggle callout labels"
            onClick={() => setCalloutsEnabled((v) => !v)}
            style={{
              ...CONTROL_BTN_STYLE,
              color: calloutsEnabled ? "#E0F2FE" : "#94A0B2",
              borderColor: calloutsEnabled ? "rgba(56, 189, 248, 0.9)" : "rgba(56, 84, 110, 0.72)",
              background: calloutsEnabled ? "rgba(12, 46, 70, 0.84)" : "rgba(8, 13, 20, 0.86)",
              boxShadow: calloutsEnabled ? "0 0 16px rgba(56, 189, 248, 0.24)" : "none",
            }}
          >
            LABELS
          </button>

          <button
            type="button"
            title="Toggle bloom"
            onClick={() => setBloomEnabled((v) => !v)}
            style={{
              ...CONTROL_BTN_STYLE,
              color: bloomEnabled ? "#DDD6FE" : "#94A0B2",
              borderColor: bloomEnabled ? "rgba(167, 139, 250, 0.9)" : "rgba(56, 84, 110, 0.72)",
              background: bloomEnabled ? "rgba(42, 24, 74, 0.84)" : "rgba(8, 13, 20, 0.86)",
              boxShadow: bloomEnabled ? "0 0 16px rgba(167, 139, 250, 0.24)" : "none",
            }}
          >
            BLOOM
          </button>

          <button
            type="button"
            title="Toggle auto-orbit"
            onClick={() => {
              const next = !autoOrbit;
              setAutoOrbit(next);
              autoOrbitRef.current = next;
            }}
            style={{
              ...CONTROL_BTN_STYLE,
              color: autoOrbit ? "#A7F3D0" : "#94A0B2",
              borderColor: autoOrbit ? "rgba(16, 185, 129, 0.9)" : "rgba(56, 84, 110, 0.72)",
              background: autoOrbit ? "rgba(6, 48, 35, 0.84)" : "rgba(8, 13, 20, 0.86)",
              boxShadow: autoOrbit ? "0 0 16px rgba(16, 185, 129, 0.24)" : "none",
            }}
          >
            ORBIT
          </button>
        </div>
      </div>

      {/* Hover Floating HUD Dossier Card */}
      {hoveredProc && hoverState && hoverPos && (
        <div
          style={{
            position: "absolute",
            left: hoverPos.x,
            top: hoverPos.y,
            width: 292,
            pointerEvents: "none",
            zIndex: 8,
            background: "rgba(5, 9, 14, 0.92)",
            border: `1px solid ${hoverAccent}66`,
            borderLeft: `3px solid ${hoverAccent}`,
            backdropFilter: "blur(16px)",
            WebkitBackdropFilter: "blur(16px)",
            boxShadow: `0 16px 46px rgba(0, 0, 0, 0.7), 0 0 28px ${hoverAccent}28`,
            padding: "13px 14px",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <strong
              style={{
                fontSize: 14,
                fontWeight: 700,
                color: "#F1F5F9",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              {hoveredProc.name}
            </strong>
            <span
              style={{
                fontFamily: MONO,
                fontSize: 10,
                fontWeight: 700,
                letterSpacing: "0.07em",
                color: hoverAccent,
                border: `1px solid ${hoverAccent}66`,
                background: `${hoverAccent}18`,
                padding: "2px 6px",
                whiteSpace: "nowrap",
              }}
            >
              {PROC_STATE_LABELS[hoverState]}
            </span>
          </div>

          <div
            style={{
              marginTop: 5,
              fontFamily: MONO,
              fontSize: 11,
              color: "#94A0B2",
              letterSpacing: "0.04em",
            }}
          >
            PID {hoveredProc.key.pid} · {hoveredProc.threadCount} THREADS
            {hoveredProc.suspended ? " · SUSPENDED" : ""}
          </div>

          <div style={{ height: 1, background: "rgba(56, 84, 110, 0.45)", margin: "10px 0" }} />

          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", rowGap: 9, columnGap: 12 }}>
            <div>
              <div style={{ fontFamily: MONO, fontSize: 10, letterSpacing: "0.1em", color: "#94A0B2", fontWeight: 700 }}>
                CPU LOAD
              </div>
              <div style={{ fontFamily: MONO, fontSize: 13, fontWeight: 700, color: "#E6F0FA", marginTop: 2 }}>
                {hoveredProc.cpuPercent.toFixed(1)}%
              </div>
            </div>
            <div>
              <div style={{ fontFamily: MONO, fontSize: 10, letterSpacing: "0.1em", color: "#94A0B2", fontWeight: 700 }}>
                MEMORY
              </div>
              <div style={{ fontFamily: MONO, fontSize: 13, fontWeight: 700, color: "#E6F0FA", marginTop: 2 }}>
                {formatBytes(hoveredProc.memoryBytes)}
              </div>
            </div>
            <div>
              <div style={{ fontFamily: MONO, fontSize: 10, letterSpacing: "0.1em", color: "#94A0B2", fontWeight: 700 }}>
                ECOQOS
              </div>
              <div
                style={{
                  fontFamily: MONO,
                  fontSize: 12,
                  fontWeight: 700,
                  color: hoveredProc.ecoQos === "eco" ? COLOR_ECO : "#CBD5E1",
                  marginTop: 2,
                }}
              >
                {hoveredProc.ecoQos.toUpperCase()}
              </div>
            </div>
            <div>
              <div style={{ fontFamily: MONO, fontSize: 10, letterSpacing: "0.1em", color: "#94A0B2", fontWeight: 700 }}>
                ICE / GUARD
              </div>
              <div
                style={{
                  fontFamily: MONO,
                  fontSize: 11,
                  fontWeight: 700,
                  color: hoveredProc.protection.status === "protected" ? COLOR_PROTECTED : "#CBD5E1",
                  marginTop: 3,
                }}
              >
                {hoveredProc.protection.status === "protected"
                  ? PROTECTED_REASON_LABELS[hoveredProc.protection.reason]
                  : "STANDARD"}
              </div>
            </div>
            <div>
              <div style={{ fontFamily: MONO, fontSize: 10, letterSpacing: "0.1em", color: "#94A0B2", fontWeight: 700 }}>
                SOCKETS
              </div>
              <div
                style={{
                  fontFamily: MONO,
                  fontSize: 12,
                  fontWeight: 700,
                  color: hoveredSocketsInfo.total > 0 ? COLOR_NETWORK : "#CBD5E1",
                  marginTop: 2,
                }}
              >
                {hoveredSocketsInfo.total}
              </div>
            </div>
            <div>
              <div style={{ fontFamily: MONO, fontSize: 10, letterSpacing: "0.1em", color: "#94A0B2", fontWeight: 700 }}>
                PRIVILEGE
              </div>
              <div
                style={{
                  fontFamily: MONO,
                  fontSize: 12,
                  fontWeight: 700,
                  color: hoveredProc.isElevated ? COLOR_PROTECTED : "#CBD5E1",
                  marginTop: 2,
                }}
              >
                {hoveredProc.isElevated === null
                  ? "UNKNOWN"
                  : hoveredProc.isElevated
                    ? "ELEVATED"
                    : "USER"}
              </div>
            </div>
          </div>

          {hoveredSocketsInfo.endpoints.length > 0 && (
            <>
              <div style={{ height: 1, background: "rgba(56, 84, 110, 0.45)", margin: "10px 0 8px" }} />
              <div style={{ fontFamily: MONO, fontSize: 10, letterSpacing: "0.1em", color: "#94A0B2", fontWeight: 700, marginBottom: 5 }}>
                RESOLVED ENDPOINTS
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                {hoveredSocketsInfo.endpoints.map((ep) => (
                  <div
                    key={`${ep.scope}-${ep.provider}-${ep.detail}`}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      fontFamily: MONO,
                      fontSize: 11,
                    }}
                  >
                    <span
                      style={{
                        color: SCOPE_COLORS[ep.scope],
                        fontWeight: 700,
                        whiteSpace: "nowrap",
                      }}
                    >
                      {truncateText(ep.provider, 15)}
                    </span>
                    <span
                      style={{
                        color: "#CBD5E1",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                        textAlign: "right",
                      }}
                    >
                      {truncateText(ep.detail, 22)}
                      {ep.count > 1 ? ` ×${ep.count}` : ""}
                    </span>
                  </div>
                ))}
              </div>
            </>
          )}

          <div
            style={{
              marginTop: 10,
              fontFamily: MONO,
              fontSize: 10,
              fontWeight: 700,
              letterSpacing: "0.11em",
              color: hoverAccent,
            }}
          >
            CLICK GLYPH TO LOCK TARGET
          </div>
        </div>
      )}

      {/* Empty Telemetry State */}
      {!snapshot && (
        <div
          style={{
            position: "absolute",
            left: "50%",
            top: "56%",
            transform: "translate(-50%, -50%)",
            pointerEvents: "none",
            textAlign: "center",
            padding: "16px 24px",
            border: "1px solid rgba(56, 84, 110, 0.6)",
            background: "rgba(5, 8, 12, 0.74)",
            backdropFilter: "blur(10px)",
            zIndex: 4,
          }}
        >
          <div style={{ fontFamily: MONO, fontSize: 13, fontWeight: 700, letterSpacing: "0.18em", color: "#B8C8DA" }}>
            AWAITING TELEMETRY FEED
          </div>
          <div style={{ marginTop: 6, fontFamily: MONO, fontSize: 11, color: "#94A0B2", letterSpacing: "0.06em" }}>
            Core Gyro Matrix · Process Glyphs · Resolved Fiber-Optic Arcs
          </div>
        </div>
      )}
    </div>
  );
}
