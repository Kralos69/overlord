import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDownRight,
  Check,
  Copy,
  FolderOpen,
  Pause,
  Play,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Skull,
  X,
} from "lucide-react";
import { processKey } from "../hooks/useTelemetry";
import { formatCreationTime, formatUptime, type CreationTimeMode } from "../lib/timeFormat";
import type { ActionJournalEntry, ActionKind, ProcessKey, ProcessSnapshot, SocketSnapshot } from "../types/protocol";
import { Oscilloscope, loadColor } from "./TelemetryStrip";

const STATUS_LABELS: Record<ActionJournalEntry["status"], string> = {
  pending: "PENDING",
  applied: "APPLIED",
  failed: "FAILED",
  rolledBack: "ROLLED BACK",
  driftDetected: "DRIFT DETECTED",
};

function actionTargetName(action: ActionKind): string {
  return action.kind === "gamingPosture" ? "Eco Sweep" : action.targetName;
}

function isReversibleAction(action: ActionKind): boolean {
  return action.kind === "setEcoQos" || action.kind === "suspendProcess";
}

function actionTargetKey(action: ActionKind): ProcessKey | null {
  return action.kind === "gamingPosture" ? null : action.target;
}

function actionTargetPid(action: ActionKind): number | null {
  return actionTargetKey(action)?.pid ?? null;
}

function actionHighlighted(action: ActionKind): boolean {
  switch (action.kind) {
    case "setEcoQos":
      return action.enabled;
    case "suspendProcess":
      return action.suspended;
    case "killProcess":
      return false;
    case "gamingPosture":
      return action.enabled;
  }
}

function actionSummary(action: ActionKind): string {
  switch (action.kind) {
    case "setEcoQos":
      return action.enabled ? "ECOQOS ON" : "ECOQOS OFF";
    case "suspendProcess":
      return action.suspended ? "SUSPENDED" : "RESUMED";
    case "killProcess":
      return action.killTree ? "KILL TREE" : "KILL";
    case "gamingPosture":
      return action.enabled ? "ECO SWEEP ON" : "ECO SWEEP OFF";
  }
}

function splitExecutablePath(path: string): { dir: string; file: string } {
  const idx = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
  if (idx <= 0) return { dir: "", file: path };
  return { dir: path.slice(0, idx), file: path.slice(idx) };
}

function actionDescription(action: ActionKind): string {
  switch (action.kind) {
    case "setEcoQos":
      return action.enabled ? "EcoQoS enabled" : "EcoQoS disabled";
    case "suspendProcess":
      return action.suspended ? "Process suspended" : "Process resumed";
    case "killProcess":
      return action.killTree ? "Process tree killed" : "Process killed";
    case "gamingPosture":
      return action.enabled
        ? `Eco Sweep enabled · ${action.affectedCount} background ${
            action.affectedCount === 1 ? "process" : "processes"
          } throttled`
        : `Eco Sweep reverted · ${action.affectedCount} background ${
            action.affectedCount === 1 ? "process" : "processes"
          } restored`;
  }
}

export function ActionJournalPanel({
  entries,
  onRollback,
}: {
  entries: ActionJournalEntry[];
  onRollback: (id: string, force: boolean) => void;
}) {
  return (
    <section className="pane journal-pane">
      <div className="pane-head">
        <div>
          <div className="eyebrow">WRITE AHEAD LOG · LOCAL</div>
          <h2>
            Action Journal <small>{entries.length}</small>
          </h2>
        </div>
        <span className="badge green">
          <ShieldCheck size={11} /> AUDIT READY
        </span>
      </div>
      <div className="journal-list">
        {entries.length === 0 && (
          <div className="empty journal-empty">
            No control actions recorded. Changes made in this session appear here.
          </div>
        )}
        {entries.map((e) => {
          const reverted = e.status === "rolledBack";
          return (
            <article className="journal-entry" key={e.id}>
              <div className="journal-mark">
                <i className={`status-dot ${e.status}`} />
              </div>
              <div className="journal-body">
                <div className="journal-meta">
                  <span className={`status-text ${e.status}`}>{STATUS_LABELS[e.status]}</span>
                  <time className="mono">{new Date(e.createdAtMs).toLocaleTimeString([], { hour12: false })}</time>
                  <span className="tier">{e.safetyTier.toUpperCase()}</span>
                </div>
                <strong>{actionTargetName(e.action)}</strong>
                <div className={`journal-diff ${reverted ? "reverted" : ""}`.trim()}>
                  {e.action.kind === "gamingPosture" ? (
                    <>
                      <span className="mono dim">
                        {e.action.affectedCount}{" "}
                        {e.action.affectedCount === 1 ? "PROCESS" : "PROCESSES"}
                      </span>
                      <ArrowDownRight size={13} />
                      <span
                        className={
                          reverted
                            ? "diff-reverted"
                            : actionHighlighted(e.action)
                              ? "signal-green"
                              : "dim"
                        }
                      >
                        {actionSummary(e.action)}
                      </span>
                      {reverted && <span className="reverted-cue">Reverted</span>}
                    </>
                  ) : (
                    <>
                      <span className="mono dim">PID {actionTargetPid(e.action) ?? "—"}</span>
                      <span>
                        {e.action.kind === "killProcess"
                          ? e.action.killTree
                            ? "TREE"
                            : "SINGLE"
                          : e.priorEcoQos ?? "unknown"}
                      </span>
                      <ArrowDownRight size={13} />
                      <span
                        className={
                          reverted
                            ? "diff-reverted"
                            : e.action.kind === "killProcess"
                              ? "signal-amber"
                              : actionHighlighted(e.action)
                                ? "signal-green"
                                : "dim"
                        }
                      >
                        {actionSummary(e.action)}
                      </span>
                      {reverted && <span className="reverted-cue">Reverted</span>}
                    </>
                  )}
                </div>
                {e.error && <p className="error-inline">{e.error}</p>}
                {e.status === "driftDetected" && <DriftCard id={e.id} onRollback={onRollback} />}
                {e.status === "applied" && isReversibleAction(e.action) && (
                  <button type="button" className="rollback" onClick={() => onRollback(e.id, false)}>
                    <RotateCcw size={12} /> Rollback
                  </button>
                )}
                {e.action.kind === "killProcess" && (
                  <span className="audit-chip irreversible">
                    <ShieldAlert size={11} /> Irreversible audit
                  </span>
                )}
                {e.action.kind === "gamingPosture" && (
                  <span className="audit-chip">
                    ECO SWEEP · {e.action.affectedCount} AFFECTED
                  </span>
                )}
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}

function DriftCard({
  id,
  onRollback,
}: {
  id: string;
  onRollback: (id: string, force: boolean) => void;
}) {
  const [dismiss, setDismiss] = useState(false);
  if (dismiss) return null;
  return (
    <div className="drift-card">
      <AlertTriangle size={15} />
      <div>
        <b>State drift detected</b>
        <p>The target changed since this action. Force rollback restores the recorded prior state.</p>
        <div className="drift-actions">
          <button type="button" onClick={() => onRollback(id, true)}>
            Force rollback
          </button>
          <button type="button" onClick={() => setDismiss(true)}>
            Dismiss
          </button>
        </div>
      </div>
    </div>
  );
}

export function InspectorDrawer({
  process: p,
  sockets,
  journal,
  procHistory,
  onClose,
  onToggle,
  onSuspend,
  onKill,
  onOpenFileLocation,
  onRollback,
  busy,
  creationTimeMode,
  onCreationTimeMode,
  armedConfirm,
  onArmedConfirmConsumed,
}: {
  process: ProcessSnapshot | null;
  sockets: SocketSnapshot[];
  journal: ActionJournalEntry[];
  procHistory: Map<string, number[]>;
  onClose: () => void;
  onToggle: () => void;
  onSuspend: (p: ProcessSnapshot, suspended: boolean) => void;
  onKill: (p: ProcessSnapshot, killTree: boolean) => void;
  onOpenFileLocation: (exePath: string) => void;
  onRollback: (id: string, force: boolean) => void;
  busy: boolean;
  creationTimeMode: CreationTimeMode;
  onCreationTimeMode: (mode: CreationTimeMode) => void;
  armedConfirm: { id: number; kind: "suspend" | "kill" | "killTree" } | null;
  onArmedConfirmConsumed: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [suspendConfirm, setSuspendConfirm] = useState(false);
  const [killConfirm, setKillConfirm] = useState<"single" | "tree" | null>(null);
  const copyTimer = useRef<number | null>(null);
  const identityKey = p ? processKey(p.key.pid, p.key.creationTime100ns) : null;

  useEffect(() => {
    setCopied(false);
    setSuspendConfirm(false);
    setKillConfirm(null);
  }, [identityKey]);

  useEffect(() => {
    if (!armedConfirm) return;
    if (p && p.protection.status !== "protected") {
      if (armedConfirm.kind === "suspend") {
        setKillConfirm(null);
        setSuspendConfirm(true);
      } else {
        setSuspendConfirm(false);
        setKillConfirm(armedConfirm.kind === "killTree" ? "tree" : "single");
      }
    }
    onArmedConfirmConsumed();
  }, [armedConfirm, p, onArmedConfirmConsumed]);

  useEffect(
    () => () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    },
    [],
  );

  if (!p) {
    return (
      <aside className="inspector empty-inspector">
        <div className="inspector-head">
          <div>
            <div className="eyebrow">PROCESS INSPECTOR</div>
            <h3>No target</h3>
          </div>
        </div>
        <div className="inspect-placeholder">
          <span>◎</span>
          <p>Select a process to inspect identity, resource use and socket ownership.</p>
          <small>↑ ↓ TO STEP THROUGH INVENTORY</small>
        </div>
      </aside>
    );
  }

  const protectedTarget = p.protection.status === "protected";
  const protectionLabel = p.protection.status === "protected" ? p.protection.reason : "standard";
  const createdDisplay = formatCreationTime(p.key.creationTime100ns, creationTimeMode);
  const alternateCreation =
    creationTimeMode === "utc"
      ? p.key.creationTime100ns
      : formatCreationTime(p.key.creationTime100ns, "utc");
  const owned = sockets.filter(
    (s) =>
      s.owner?.pid === p.key.pid &&
      s.owner.creationTime100ns === p.key.creationTime100ns,
  );
  const ownJournal = journal.filter((e) => {
    const target = actionTargetKey(e.action);
    return (
      target !== null &&
      target.pid === p.key.pid &&
      target.creationTime100ns === p.key.creationTime100ns
    );
  });
  const series = procHistory.get(identityKey ?? "") ?? [];
  const scopeMax = Math.max(
    10,
    Math.ceil(Math.max(p.cpuPercent, ...series, 0) / 10) * 10,
  );
  const exePathParts = p.exePath ? splitExecutablePath(p.exePath) : null;

  const copyPath = () => {
    if (!p.exePath) return;
    void navigator.clipboard?.writeText(p.exePath);
    setCopied(true);
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopied(false), 1400);
  };

  const requestSuspend = () => {
    if (protectedTarget || busy) return;
    setKillConfirm(null);
    setSuspendConfirm(true);
  };

  const confirmSuspend = () => {
    if (protectedTarget || busy) return;
    setSuspendConfirm(false);
    onSuspend(p, !p.suspended);
  };

  const requestKill = (tree: boolean) => {
    if (protectedTarget || busy) return;
    setSuspendConfirm(false);
    setKillConfirm(tree ? "tree" : "single");
  };

  const confirmKill = () => {
    if (protectedTarget || busy || !killConfirm) return;
    const tree = killConfirm === "tree";
    setKillConfirm(null);
    onKill(p, tree);
  };

  return (
    <aside className="inspector">
      <div className="inspector-head">
        <div className="truncate">
          <div className="eyebrow">PROCESS INSPECTOR</div>
          <h3 title={p.name}>{p.name}</h3>
        </div>
        <button
          type="button"
          className="inspector-close"
          onClick={onClose}
          aria-label="Close inspector"
          title="Close inspector"
        >
          <X size={13} />
          <span>Close</span>
        </button>
      </div>

      <div className="identity-card">
        <span className="app-icon large">{p.name.slice(0, 1).toUpperCase()}</span>
        <div className="truncate">
          <b className="mono">PID {p.key.pid}</b>
          <small className="mono">{p.exePath?.split("\\").at(-1) ?? "IDENTITY LOCKED"}</small>
        </div>
      </div>

      <div className="tag-row">
        <span className={p.isElevated ? "badge amber" : "badge std"}>
          {p.isElevated ? "ELEVATED" : "STANDARD"}
        </span>
        <span className={protectedTarget ? "badge observe" : "badge green"}>
          {protectedTarget ? "OBSERVATION ONLY" : "STANDARD TARGET"}
        </span>
        <span className={p.ecoQos === "eco" ? "badge green" : "badge std"}>
          {p.ecoQos === "eco" ? "ECO ACTIVE" : "STD"}
        </span>
        {p.suspended && (
          <span className="badge suspended" title="All threads are suspended">
            SUSPENDED
          </span>
        )}
      </div>

      {protectedTarget && (
        <div className="observation-banner">
          <ShieldAlert size={15} />
          <div>
            <b>Protected Target · Observation-Only Shield</b>
            <small>{protectionLabel} · inspection only · control actions locked</small>
          </div>
        </div>
      )}

      <div className="inspect-section">
        <label>
          LIVE CPU · 24S SCOPE <span className="scope-now">{p.cpuPercent.toFixed(1)}% NOW</span>
        </label>
        <div className="inspector-scope">
          <Oscilloscope
            values={series}
            slots={24}
            max={scopeMax}
            color={loadColor(p.cpuPercent)}
            floorMax={10}
          />
        </div>
      </div>

      <div className="inspect-section">
        <label>LIVE READOUT</label>
        <div className="readout-grid">
          <div>
            <small>CPU</small>
            <b className="mono">{p.cpuPercent.toFixed(1)}%</b>
          </div>
          <div>
            <small>MEMORY</small>
            <b className="mono">{(p.memoryBytes / 1073741824).toFixed(2)} GB</b>
          </div>
          <div>
            <small>OPEN SOCKETS</small>
            <b className="mono signal-cyan">{owned.length}</b>
          </div>
          <div>
            <small>ECOQOS</small>
            <b className={`mono ${p.ecoQos === "eco" ? "signal-green" : "dim"}`}>
              {p.ecoQos.toUpperCase()}
            </b>
          </div>
        </div>
      </div>

      <div className="inspect-section">
        <label>EXECUTABLE PATH</label>
        <button
          type="button"
          className={`path-copy ${copied ? "copied" : ""}`}
          disabled={!p.exePath}
          onClick={copyPath}
          title={p.exePath ?? "Executable path unavailable"}
        >
          <span className="path-text">
            {exePathParts ? (
              <>
                <span className="path-dir">{exePathParts.dir}</span>
                <span className="path-file">{exePathParts.file}</span>
              </>
            ) : (
              "Path unavailable"
            )}
          </span>
          <span className="copy-tag">
            {copied ? (
              <>
                <Check size={11} /> COPIED
              </>
            ) : (
              <>
                <Copy size={11} /> COPY
              </>
            )}
          </span>
        </button>
        {p.exePath && (
          <button
            type="button"
            className="open-location-btn"
            onClick={() => onOpenFileLocation(p.exePath as string)}
            title={`Open ${p.exePath} in File Explorer`}
          >
            <FolderOpen size={14} /> OPEN FILE LOCATION
          </button>
        )}
      </div>

      <div className="tactical-card">
        <div className="eyebrow">
          TACTICAL CONTROL{" "}
          <span className={protectedTarget ? "signal-amber" : "signal-green"}>
            {protectedTarget ? "OBSERVATION ONLY" : "SAFE + DISRUPTIVE"}
          </span>
        </div>

        {protectedTarget && (
          <div className="shield-block">
            <ShieldAlert size={15} />
            <div>
              <b>Observation-Only Shield</b>
              <small>{protectionLabel} · EcoQoS, suspend and kill actions are blocked</small>
            </div>
          </div>
        )}

        <div className="tactical-row">
          <div>
            <b>EcoQoS</b>
            <small>Reduce scheduling priority and power · Safe</small>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={p.ecoQos === "eco"}
            aria-label="Toggle EcoQoS"
            className={`switch ${p.ecoQos === "eco" ? "checked" : ""}`}
            disabled={protectedTarget || busy}
            title={protectedTarget ? "Protected targets are observation-only" : "Toggle EcoQoS"}
            onClick={onToggle}
          >
            <i />
          </button>
        </div>

        <div className="tactical-divider" />

        <div className="tactical-row">
          <div>
            <b>Suspend / Resume</b>
            <small>Freeze or resume all threads · Disruptive</small>
          </div>
          <button
            type="button"
            className="tactical-btn warn"
            disabled={protectedTarget || busy}
            title={
              protectedTarget
                ? "Protected targets are observation-only"
                : p.suspended
                  ? "Resume process threads"
                  : "Suspend process threads"
            }
            onClick={requestSuspend}
          >
            {p.suspended ? <Play size={13} /> : <Pause size={13} />}
            {p.suspended ? "RESUME" : "SUSPEND"}
          </button>
        </div>

        {suspendConfirm && !protectedTarget && (
          <div className="inline-confirm">
            <span>
              Confirm {p.suspended ? "resume" : "suspend"} <b>{p.name}</b>{" "}
              <span className="mono">PID {p.key.pid}</span>?
            </span>
            <div className="confirm-actions">
              <button
                type="button"
                className="tactical-btn warn"
                disabled={busy}
                onClick={confirmSuspend}
              >
                {p.suspended ? "CONFIRM RESUME" : "CONFIRM SUSPEND"}
              </button>
              <button
                type="button"
                className="tactical-btn ghost"
                disabled={busy}
                onClick={() => setSuspendConfirm(false)}
              >
                CANCEL
              </button>
            </div>
          </div>
        )}

        <div className="tactical-divider" />

        <div className="tactical-row">
          <div>
            <b>Kill Process</b>
            <small>Terminate process or tree · Disruptive · irreversible</small>
          </div>
          <div className="tactical-btn-group">
            <button
              type="button"
              className="tactical-btn danger"
              disabled={protectedTarget || busy}
              title={
                protectedTarget ? "Protected targets are observation-only" : "Terminate this process"
              }
              onClick={() => requestKill(false)}
            >
              <Skull size={13} /> KILL
            </button>
            <button
              type="button"
              className="tactical-btn danger"
              disabled={protectedTarget || busy}
              title={
                protectedTarget
                  ? "Protected targets are observation-only"
                  : "Terminate this process and its children"
              }
              onClick={() => requestKill(true)}
            >
              <Skull size={13} /> KILL TREE
            </button>
          </div>
        </div>

        {killConfirm && !protectedTarget && (
          <div className="inline-confirm danger">
            <span>
              Irreversible: terminate <b>{p.name}</b>{" "}
              <span className="mono">PID {p.key.pid}</span>
              {killConfirm === "tree" ? " and its entire process tree" : ""}?
            </span>
            <div className="confirm-actions">
              <button
                type="button"
                className="tactical-btn danger"
                disabled={busy}
                onClick={confirmKill}
              >
                {killConfirm === "tree" ? "CONFIRM KILL TREE" : "CONFIRM KILL"}
              </button>
              <button
                type="button"
                className="tactical-btn ghost"
                disabled={busy}
                onClick={() => setKillConfirm(null)}
              >
                CANCEL
              </button>
            </div>
          </div>
        )}

        {protectedTarget && (
          <small className="disabled-reason">
            <ShieldAlert size={11} /> Locked · Protected Targets are observation-only
          </small>
        )}
      </div>

      <div className="inspect-section">
        <label>HARDWARE METADATA</label>
        <div className="spec-grid">
          <div className="spec-cell">
            <small>PID</small>
            <b className="mono">{p.key.pid}</b>
          </div>
          <div className="spec-cell">
            <small>PARENT PID</small>
            <b className="mono">{p.parentPid}</b>
          </div>
          <div className="spec-cell span-2">
            <div className="creation-head">
              <small>CREATION TIME</small>
              <div className="creation-toggle" role="group" aria-label="Creation time format">
                <button
                  type="button"
                  className={creationTimeMode === "utc" ? "active" : ""}
                  aria-pressed={creationTimeMode === "utc"}
                  onClick={() => onCreationTimeMode("utc")}
                  title="Show exact UTC creation time"
                >
                  UTC
                </button>
                <button
                  type="button"
                  className={creationTimeMode === "raw" ? "active" : ""}
                  aria-pressed={creationTimeMode === "raw"}
                  onClick={() => onCreationTimeMode("raw")}
                  title="Show raw Windows FILETIME (100ns ticks)"
                >
                  RAW
                </button>
              </div>
            </div>
            <b
              className="mono spec-long"
              title={
                creationTimeMode === "utc"
                  ? `FILETIME (100ns): ${p.key.creationTime100ns}`
                  : `UTC: ${formatCreationTime(p.key.creationTime100ns, "utc")}`
              }
            >
              {createdDisplay}
            </b>
            <span className="creation-sub">
              UPTIME {formatUptime(p.key.creationTime100ns)}
              {alternateCreation ? ` · ${creationTimeMode === "utc" ? "RAW" : "UTC"} ${alternateCreation}` : ""}
            </span>
          </div>
          <div className="spec-cell">
            <small>THREADS</small>
            <b className="mono">{p.threadCount}</b>
          </div>
          <div className="spec-cell">
            <small>ELEVATION</small>
            <b className={`mono ${p.isElevated ? "signal-amber" : ""}`}>
              {p.isElevated === null ? "UNKNOWN" : p.isElevated ? "ELEVATED" : "STANDARD"}
            </b>
          </div>
          <div className="spec-cell span-2">
            <small>PROTECTION REASON</small>
            <b className={`mono ${protectedTarget ? "signal-amber" : "dim"}`}>
              {protectionLabel}
            </b>
          </div>
        </div>
      </div>

      <div className="inspect-section">
        <label>
          OPEN SOCKETS <span className="signal-cyan">{owned.length}</span>
        </label>
        {owned.length ? (
          owned.map((s, i) => (
            <div className="socket-item" key={`${s.protocol}-${s.localAddr}-${s.localPort}-${i}`}>
              <span className="protocol">{s.protocol.toUpperCase()}</span>
              <div>
                <b className="mono">
                  {s.localAddr}:{s.localPort}
                </b>
                <small className="mono">
                  {s.remoteAddr ? `${s.remoteAddr}:${s.remotePort}` : "LISTENING"}
                  {s.remoteResolved?.hostname ? ` · ${s.remoteResolved.hostname}` : ""}
                  {s.state ? ` · ${s.state.toUpperCase()}` : ""}
                </small>
              </div>
            </div>
          ))
        ) : (
          <div className="subtle-note">No sockets bound to this process identity.</div>
        )}
      </div>

      <div className="inspect-section">
        <label>
          TARGET ACTIONS <span>{ownJournal.length}</span>
        </label>
        {ownJournal.length ? (
          ownJournal.slice(0, 6).map((e) => (
            <div className="target-action" key={e.id}>
              <i className={`status-dot ${e.status}`} />
              <div className="target-action-copy">
                <span>
                  {actionDescription(e.action)}{" "}
                  <em className={`status-text ${e.status}`}>{STATUS_LABELS[e.status]}</em>
                </span>
                <small className="mono">
                  {new Date(e.createdAtMs).toLocaleTimeString([], { hour12: false })}
                </small>
              </div>
              {e.status === "applied" && isReversibleAction(e.action) && (
                <button type="button" onClick={() => onRollback(e.id, false)}>
                  UNDO
                </button>
              )}
              {e.action.kind === "killProcess" && (
                <span className="audit-chip irreversible" style={{ marginTop: 0 }}>
                  AUDIT
                </span>
              )}
            </div>
          ))
        ) : (
          <div className="subtle-note">No journal entries for this process.</div>
        )}
      </div>
    </aside>
  );
}
