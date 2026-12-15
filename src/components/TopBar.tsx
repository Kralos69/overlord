import { useEffect, useState } from "react";
import { AlertTriangle, Check, Leaf, LoaderCircle, ShieldCheck } from "lucide-react";
import { CADENCE_OPTIONS, type Cadence } from "../hooks/useTelemetry";
import type { EngineHealth, GpuSnapshot, SystemInfo } from "../types/protocol";
import { shortGpuName, shortOsName } from "./TelemetryStrip";

export const UI_SCALE_OPTIONS = [95, 110, 125] as const;
export type UiScale = (typeof UI_SCALE_OPTIONS)[number];
export const DEFAULT_UI_SCALE: UiScale = 110;

const cadenceLabel = (c: Cadence) => (c === 0 ? "PAUSE" : `${(c / 1000).toFixed(1)}s`);

function OverlordEmblem() {
  return (
    <svg viewBox="0 0 32 32" width="24" height="24" aria-hidden="true">
      <polygon
        points="16,2.5 27.5,9 27.5,23 16,29.5 4.5,23 4.5,9"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.25"
      />
      <polygon
        points="16,7 23.5,11.2 23.5,20.8 16,25 8.5,20.8 8.5,11.2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1"
        opacity="0.45"
      />
      <line x1="16" y1="0.5" x2="16" y2="10" stroke="currentColor" strokeWidth="1" />
      <line x1="16" y1="22" x2="16" y2="31.5" stroke="currentColor" strokeWidth="1" />
      <line x1="0.5" y1="16" x2="10" y2="16" stroke="currentColor" strokeWidth="1" />
      <line x1="22" y1="16" x2="31.5" y2="16" stroke="currentColor" strokeWidth="1" />
      <circle cx="16" cy="16" r="2.2" fill="#FF5500" />
    </svg>
  );
}

export function TopBar({
  health,
  connected,
  system,
  gpu,
  cadence,
  onCadence,
  onPalette,
  onQuit,
  onToggleGamingPosture,
  gamingBusy,
  uiScale,
  onUiScale,
}: {
  health: EngineHealth | null;
  connected: boolean;
  system?: SystemInfo | null;
  gpu?: GpuSnapshot | null;
  cadence: Cadence;
  onCadence: (cadence: Cadence) => void;
  onPalette: () => void;
  onQuit: (revert: boolean) => Promise<void>;
  onToggleGamingPosture: () => void;
  gamingBusy: boolean;
  uiScale: UiScale;
  onUiScale: (scale: UiScale) => void;
}) {
  const [confirm, setConfirm] = useState(false);
  const [revert, setRevert] = useState(true);
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<string | null>(null);

  const cpuName = system?.cpuName?.trim() || null;
  const osName = system?.osName?.trim() || null;
  const hostname = system?.hostname?.trim() || null;
  const logicalCores = system?.logicalCores ?? null;
  const gpuName = gpu?.available ? (gpu.name?.trim() || null) : null;
  const osShort = shortOsName(osName) ?? "OS";
  const gpuShort = shortGpuName(gpuName) ?? "GPU";
  const systemTitle = [
    `Host: ${hostname ?? "unavailable"}`,
    `CPU: ${cpuName ?? "unavailable"}${logicalCores != null ? ` (${logicalCores} logical cores)` : ""}`,
    `OS: ${osName ?? "unavailable"}${system?.osBuild ? ` · build ${system.osBuild}` : ""}`,
    `GPU: ${gpuName ?? "unavailable"}`,
  ].join("\n");

  useEffect(() => {
    if (!confirm) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) setConfirm(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [confirm, busy]);

  const startQuit = async () => {
    setBusy(true);
    setReport("Stopping telemetry · resolving session changes…");
    try {
      await onQuit(revert);
      setReport("Engine stopped cleanly. Safe to exit Overlord.");
    } catch (e) {
      setReport(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const clean = report?.includes("cleanly") ?? false;

  return (
    <>
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark">
            <OverlordEmblem />
          </span>
          <div>
            <b>OVERLORD</b>
            <small>LOCAL SYSTEM INSTRUMENT</small>
          </div>
          <i
            className={`live-dot ${connected ? "" : "offline"}`}
            title={connected ? "Local engine connected" : "Engine offline"}
          />
        </div>
        <div className="top-system" title={systemTitle}>
          <span className="sys-host">{hostname ?? "HOST"}</span>
          <i className="sep" />
          {logicalCores != null && <span className="sys-cores">{logicalCores}T</span>}
          {logicalCores != null && <i className="sep" />}
          <span className="sys-os">{osShort}</span>
          <i className="sep" />
          <span className="sys-gpu">{gpuShort}</span>
        </div>
        <div
          className="safe-pill"
          title={`${health?.protectedTargetCount ?? 0} protected targets · zero-driver policy telemetry`}
        >
          <b>{health?.zeroDriverMode !== false ? "0 DRIVERS" : "DRIVERS ?"}</b>
          <i className="sep" />
          <b>0 HOOKS</b>
        </div>
        <div className="top-spacer" />
        <div className="top-actions">
          <span className={health?.elevated ? "elevation elevated" : "elevation"}>
            {health?.elevated ? "ELEVATED" : "STANDARD"}
          </span>
          <label className="top-cadence" title="Telemetry update cadence">
            <span>CADENCE</span>
            <select
              aria-label="Telemetry cadence"
              value={cadence}
              onChange={(e) => onCadence(Number(e.target.value) as Cadence)}
            >
              {CADENCE_OPTIONS.map((c) => (
                <option key={c} value={c}>
                  {cadenceLabel(c)}
                </option>
              ))}
            </select>
          </label>
          <div className="scale-toggle" role="group" aria-label="UI scale">
            <span>UI</span>
            {UI_SCALE_OPTIONS.map((scale) => (
              <button
                key={scale}
                type="button"
                className={uiScale === scale ? "active" : ""}
                aria-pressed={uiScale === scale}
                onClick={() => onUiScale(scale)}
                title={`Set UI scale to ${scale}%`}
              >
                {scale}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="palette-hint"
            onClick={onPalette}
            title="Open command palette (Ctrl+K)"
          >
            <kbd>CTRL</kbd>
            <span>+</span>
            <kbd>K</kbd>
          </button>
          <button
            type="button"
            className={health?.gamingPostureActive ? "gaming-button active" : "gaming-button"}
            aria-pressed={Boolean(health?.gamingPostureActive)}
            disabled={gamingBusy}
            onClick={onToggleGamingPosture}
            title={
              health?.gamingPostureActive
                ? `Eco Sweep active · ${health.gamingPostureCount} background ${
                    health.gamingPostureCount === 1 ? "process" : "processes"
                  } in EcoQoS. Click to restore.`
                : "Apply Windows EcoQoS to background hogs (browsers, updaters, chat apps) while skipping all Protected Targets; 1-click revertible"
            }
          >
            {gamingBusy ? (
              <LoaderCircle className="spin" size={14} />
            ) : (
              <i className="gaming-led" />
            )}
            {health?.gamingPostureActive ? (
              <>
                <Leaf size={14} /> ECO SWEEP{" "}
                <span className="gaming-count">· {health.gamingPostureCount}</span>
              </>
            ) : (
              <>
                <Leaf size={14} /> ECO SWEEP
              </>
            )}
          </button>
          <button
            type="button"
            className="quit-button"
            onClick={() => {
              setReport(null);
              setConfirm(true);
            }}
          >
            <ShieldCheck size={14} /> CLEAN EXIT
          </button>
        </div>
      </header>
      {confirm && (
        <div
          className="modal-backdrop"
          onMouseDown={(e) => e.target === e.currentTarget && !busy && setConfirm(false)}
        >
          <div className="quit-modal" role="dialog" aria-modal="true" aria-labelledby="quit-title">
            <div className="modal-icon">
              <ShieldCheck size={20} />
            </div>
            <div className="eyebrow">CONTROLLED SHUTDOWN</div>
            <h2 id="quit-title">Clean Exit</h2>
            <p>Stop telemetry and close the privileged engine in an orderly sequence.</p>
            <label className="check-row">
              <input
                type="checkbox"
                checked={revert}
                onChange={(e) => setRevert(e.target.checked)}
              />
              <span>
                <b>Revert Eco Sweep &amp; session EcoQoS changes before exit</b>
                <small>Restore the prior scheduling state recorded in this session.</small>
              </span>
            </label>
            {report && (
              <div className={`shutdown-report ${clean ? "success" : ""}`}>
                <i className={`live-dot ${clean ? "" : "offline"}`} />
                {report}
              </div>
            )}
            <div className="modal-actions">
              <button className="secondary-button" disabled={busy} onClick={() => setConfirm(false)}>
                Cancel
              </button>
              <button className="confirm-quit" disabled={busy} onClick={() => void startQuit()}>
                {busy ? <LoaderCircle className="spin" size={15} /> : <Check size={15} />}{" "}
                {busy ? "SHUTTING DOWN" : "CONFIRM CLEAN EXIT"}
              </button>
            </div>
            <div className="quit-note">
              <AlertTriangle size={12} /> Ensure game launchers are closed before stopping the engine.
            </div>
          </div>
        </div>
      )}
    </>
  );
}
