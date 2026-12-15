import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { AlertCircle, Boxes, ChevronDown, LoaderCircle } from "lucide-react";
import { ActionJournalPanel, InspectorDrawer } from "./components/JournalInspector";
import { CommandPalette, type PaletteAction } from "./components/CommandPalette";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { NetworkTable, ProcessTable } from "./components/Tables";
import { NavRail, type View } from "./components/NavRail";
import { TelemetryStrip } from "./components/TelemetryStrip";
import {
  DEFAULT_UI_SCALE,
  TopBar,
  UI_SCALE_OPTIONS,
  type UiScale,
} from "./components/TopBar";
import { TopologyView } from "./components/TopologyView";
import { DEFAULT_CADENCE, useTelemetry } from "./hooks/useTelemetry";
import {
  gameSafeQuit,
  killProcess,
  openFileLocation,
  parseUiError,
  rollbackAction,
  setEcoQos,
  setGamingPosture,
  suspendProcess,
} from "./lib/ipc";
import type { CreationTimeMode } from "./lib/timeFormat";
import type { ProcessSnapshot } from "./types/protocol";

const UI_SCALE_STORAGE_KEY = "overlord.uiScale";
const CREATION_MODE_STORAGE_KEY = "overlord.creationTimeMode";

function readStoredUiScale(): UiScale {
  if (typeof window === "undefined") return DEFAULT_UI_SCALE;
  try {
    const raw = Number(window.localStorage.getItem(UI_SCALE_STORAGE_KEY));
    return (UI_SCALE_OPTIONS as readonly number[]).includes(raw)
      ? (raw as UiScale)
      : DEFAULT_UI_SCALE;
  } catch {
    return DEFAULT_UI_SCALE;
  }
}

function readStoredCreationMode(): CreationTimeMode {
  if (typeof window === "undefined") return "utc";
  try {
    return window.localStorage.getItem(CREATION_MODE_STORAGE_KEY) === "raw" ? "raw" : "utc";
  } catch {
    return "utc";
  }
}

// Code-split Three.js + Observatory3D into its own chunk (no cold-start parse/boot cost).
const Observatory3D = lazy(() =>
  import("./components/Observatory3D").then((m) => ({ default: m.Observatory3D })),
);

const EMPTY_PROCESSES: ProcessSnapshot[] = [];
const VIEW_KEYS: Record<string, View> = {
  "1": "processes",
  "2": "network",
  "3": "journal",
  "4": "topology",
  "5": "observatory",
};
const isTypingTarget = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT" ||
    target.isContentEditable);
// Space pauses polling only when focus is not on a form control, link, button or editable node,
// so a focused button still activates normally on Space.
const isHotkeyBlockedTarget = (target: EventTarget | null) =>
  target instanceof Element &&
  (target.closest(
    "input, textarea, select, button, a, [contenteditable]:not([contenteditable='false'])",
  ) !== null ||
    (target instanceof HTMLElement && target.isContentEditable));

const VIEW_LABELS: Record<View, string> = {
  processes: "Process Inventory",
  network: "Network Socket Table",
  journal: "Action Journal",
  topology: "2D Topology",
  observatory: "3D Observatory",
};

export default function App() {
  const t = useTelemetry();
  const [view, setView] = useState<View>("processes");
  const [selectedTarget, setSelectedTarget] = useState<ProcessSnapshot | null>(null);
  const [palette, setPalette] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [postureBusy, setPostureBusy] = useState(false);
  const [toast, setToast] = useState<{ tone: "error" | "success"; message: string } | null>(null);
  const [uiScale, setUiScale] = useState<UiScale>(readStoredUiScale);
  const [creationTimeMode, setCreationTimeMode] = useState<CreationTimeMode>(readStoredCreationMode);
  const [armedConfirm, setArmedConfirm] = useState<{
    id: number;
    kind: "suspend" | "kill" | "killTree";
  } | null>(null);
  const snapshot = t.snapshot;
  const processes = snapshot?.processes ?? EMPTY_PROCESSES;
  const selectedKey = selectedTarget
    ? `${selectedTarget.key.pid}:${selectedTarget.key.creationTime100ns}`
    : null;
  // Always keep the inspector bound to the latest live snapshot for the selected identity.
  const selected = useMemo(() => {
    if (!selectedTarget) return null;
    return (
      processes.find(
        (p) =>
          p.key.pid === selectedTarget.key.pid &&
          p.key.creationTime100ns === selectedTarget.key.creationTime100ns,
      ) ?? null
    );
  }, [processes, selectedTarget]);

  useEffect(() => {
    const root = document.documentElement;
    root.style.fontSize = `${(16 * uiScale) / 100}px`;
    root.dataset.uiScale = String(uiScale);
    try {
      window.localStorage.setItem(UI_SCALE_STORAGE_KEY, String(uiScale));
    } catch {
      // Storage can be blocked; scaling still applies for this session.
    }
  }, [uiScale]);

  useEffect(() => {
    try {
      window.localStorage.setItem(CREATION_MODE_STORAGE_KEY, creationTimeMode);
    } catch {
      // Storage can be blocked; toggle still applies for this session.
    }
  }, [creationTimeMode]);

  const tell = useCallback((message: string, tone: "error" | "success" = "success") => {
    setToast({ tone, message });
    window.setTimeout(() => setToast(null), 4500);
  }, []);

  const cycleUiScale = useCallback(() => {
    setUiScale((current) => {
      const index = UI_SCALE_OPTIONS.indexOf(current);
      return UI_SCALE_OPTIONS[(index + 1) % UI_SCALE_OPTIONS.length];
    });
  }, []);

  const toggleCreationTimeMode = useCallback(() => {
    setCreationTimeMode((mode) => (mode === "utc" ? "raw" : "utc"));
  }, []);

  const toggle = useCallback(
    async (p: ProcessSnapshot) => {
      if (p.protection.status === "protected") return;
      const id = String(p.key.pid);
      setBusy(id);
      try {
        const e = await setEcoQos(p.key, p.ecoQos !== "eco");
        t.setJournal((xs) => [e, ...xs.filter((x) => x.id !== e.id)]);
        await t.refreshJournal();
        tell(`${p.name}: EcoQoS ${e.action.kind === "setEcoQos" && e.action.enabled ? "enabled" : "disabled"}`);
      } catch (e) {
        const x = parseUiError(e);
        t.setError(x);
        tell(`${x.code}: ${x.message}`, "error");
      } finally {
        setBusy(null);
      }
    },
    [t.setJournal, t.refreshJournal, t.setError, tell],
  );

  const toggleGamingPosture = useCallback(async () => {
    if (postureBusy) return;
    const active = Boolean(snapshot?.health.gamingPostureActive);
    const nextEnabled = !active;
    setPostureBusy(true);
    try {
      const report = await setGamingPosture(nextEnabled);
      await Promise.all([t.refresh(), t.refreshJournal()]);
      const affected = report.affectedCount;
      const skipped = report.skippedProtectedCount;
      const actionVerb = report.active ? "throttled" : "restored";
      tell(
        `Eco Sweep ${report.active ? "ON" : "OFF"} · ${affected} background ${
          affected === 1 ? "process" : "processes"
        } ${actionVerb} · ${skipped} protected ${
          skipped === 1 ? "target" : "targets"
        } safely skipped`,
      );
    } catch (e) {
      const x = parseUiError(e);
      t.setError(x);
      tell(`${x.code}: ${x.message}`, "error");
    } finally {
      setPostureBusy(false);
    }
  }, [postureBusy, snapshot, t.refresh, t.refreshJournal, t.setError, tell]);

  const suspend = useCallback(
    async (p: ProcessSnapshot, suspended: boolean) => {
      if (p.protection.status === "protected") {
        tell(`${p.name} is a Protected Target · observation only`, "error");
        return;
      }
      const id = String(p.key.pid);
      setBusy(id);
      try {
        const e = await suspendProcess(p.key, suspended);
        t.setJournal((xs) => [e, ...xs.filter((x) => x.id !== e.id)]);
        await Promise.all([t.refreshJournal(), t.refresh()]);
        tell(`${p.name} (PID ${p.key.pid}) ${suspended ? "suspended" : "resumed"}.`);
      } catch (e) {
        const x = parseUiError(e);
        t.setError(x);
        tell(`${x.code}: ${x.message}`, "error");
      } finally {
        setBusy(null);
      }
    },
    [t.setJournal, t.refreshJournal, t.refresh, t.setError, tell],
  );

  const kill = useCallback(
    async (p: ProcessSnapshot, killTree: boolean) => {
      if (p.protection.status === "protected") {
        tell(`${p.name} is a Protected Target · observation only`, "error");
        return;
      }
      const id = String(p.key.pid);
      setBusy(id);
      try {
        const e = await killProcess(p.key, killTree);
        t.setJournal((xs) => [e, ...xs.filter((x) => x.id !== e.id)]);
        await Promise.all([t.refreshJournal(), t.refresh()]);
        setSelectedTarget((prev) =>
          prev &&
          prev.key.pid === p.key.pid &&
          prev.key.creationTime100ns === p.key.creationTime100ns
            ? null
            : prev,
        );
        tell(
          `${p.name} (PID ${p.key.pid}) ${
            killTree ? "and its process tree terminated" : "terminated"
          }.`,
        );
      } catch (e) {
        const x = parseUiError(e);
        t.setError(x);
        tell(`${x.code}: ${x.message}`, "error");
      } finally {
        setBusy(null);
      }
    },
    [t.setJournal, t.refreshJournal, t.refresh, t.setError, tell],
  );

  const openLocation = useCallback(
    async (exePath: string) => {
      try {
        await openFileLocation(exePath);
        tell("Opened executable location in File Explorer.");
      } catch (e) {
        const x = parseUiError(e);
        t.setError(x);
        tell(`${x.code}: ${x.message}`, "error");
      }
    },
    [t.setError, tell],
  );

  const armTactical = useCallback(
    (kind: "suspend" | "kill" | "killTree", p: ProcessSnapshot) => {
      if (p.protection.status === "protected") {
        tell(`${p.name} is a Protected Target · observation only`, "error");
        return;
      }
      setView("processes");
      setSelectedTarget(p);
      setArmedConfirm({ id: Date.now(), kind });
    },
    [tell],
  );

  const rollback = useCallback(
    async (id: string, force: boolean) => {
      try {
        const e = await rollbackAction(id, force);
        t.setJournal((xs) => [e, ...xs.filter((x) => x.id !== e.id)]);
        await t.refreshJournal();
        if (e.status === "driftDetected") {
          tell(e.driftNote ?? "State drift detected. Choose Force Rollback to continue.", "error");
        } else {
          tell("Action rolled back.");
        }
      } catch (e) {
        const x = parseUiError(e);
        tell(`${x.code}: ${x.message}`, "error");
      }
    },
    [t.setJournal, t.refreshJournal, tell],
  );

  const gamingActive = Boolean(snapshot?.health.gamingPostureActive);
  const actions: PaletteAction[] = useMemo(() => {
    const nextUiScale =
      UI_SCALE_OPTIONS[(UI_SCALE_OPTIONS.indexOf(uiScale) + 1) % UI_SCALE_OPTIONS.length];
    return [
      {
        id: "eco-sweep",
        label: gamingActive ? "Eco Sweep · Turn Off" : "Eco Sweep · Turn On",
        detail: gamingActive
          ? `Active · ${snapshot?.health.gamingPostureCount ?? 0} background processes in EcoQoS`
          : "Apply Windows EcoQoS to background hogs · skip Protected Targets · 1-click revertible",
        icon: "eco",
        run: () => void toggleGamingPosture(),
      },
      {
        id: "ui-scale",
        label: `Toggle UI Scale (${uiScale}% → ${nextUiScale}%)`,
        detail: "Cycle 95% / 110% / 125% · Saved across launches",
        icon: "scale",
        run: cycleUiScale,
      },
      {
        id: "creation-time-mode",
        label: "Toggle Creation Time (UTC / Raw FILETIME)",
        detail: `Showing ${creationTimeMode === "utc" ? "UTC" : "raw 100ns FILETIME"} · global persistence`,
        icon: "clock",
        run: toggleCreationTimeMode,
      },
      ...(selected && selected.protection.status !== "protected"
        ? [
            {
              id: "selected-suspend",
              label: `${selected.suspended ? "Resume" : "Suspend"} ${selected.name}`,
              detail: `PID ${selected.key.pid} · Disruptive · confirm in Inspector`,
              icon: "suspend" as const,
              run: () => armTactical("suspend", selected),
            },
            {
              id: "selected-kill",
              label: `Kill ${selected.name}`,
              detail: `PID ${selected.key.pid} · Disruptive · confirm in Inspector`,
              icon: "kill" as const,
              run: () => armTactical("kill", selected),
            },
            {
              id: "selected-kill-tree",
              label: `Kill Tree ${selected.name}`,
              detail: `PID ${selected.key.pid} · Disruptive · confirm in Inspector`,
              icon: "kill" as const,
              run: () => armTactical("killTree", selected),
            },
          ]
        : []),
      {
        id: "quit-revert",
        label: "Clean Exit · Revert & Quit",
        detail: "Revert Eco Sweep & session EcoQoS changes, stop engine",
        icon: "shield",
        run: () => document.querySelector<HTMLButtonElement>(".quit-button")?.click(),
      },
      {
        id: "quit-keep",
        label: "Clean Exit · Keep Tweaks & Quit",
        detail: "Preserve Eco Sweep & EcoQoS changes, stop engine",
        icon: "shield",
        run: () => {
          document.querySelector<HTMLButtonElement>(".quit-button")?.click();
          window.setTimeout(() => document.querySelector<HTMLInputElement>(".check-row input")?.click(), 50);
        },
      },
      {
        id: "pause",
        label: t.cadence ? "Pause Live Telemetry" : "Resume Live Telemetry",
        detail: "Toggle snapshot polling",
        run: () => t.setCadence(t.cadence ? 0 : DEFAULT_CADENCE),
      },
      {
        id: "refresh",
        label: "Refresh Telemetry Now",
        detail: "Poll engine snapshot immediately",
        run: () => void t.refresh(),
      },
      {
        id: "view-processes",
        label: "Switch to Processes",
        detail: "Open live process inventory",
        run: () => setView("processes"),
      },
      {
        id: "view-network",
        label: "Switch to Network",
        detail: "Open socket table",
        run: () => setView("network"),
      },
      {
        id: "view-journal",
        label: "Switch to Action Journal",
        detail: "Review reversible changes",
        run: () => setView("journal"),
      },
      {
        id: "view-topology",
        label: "Switch to Topology (2D Constellation)",
        detail: "Open live 2D process and socket constellation",
        icon: "topology",
        run: () => setView("topology"),
      },
      {
        id: "view-observatory",
        label: "Switch to Observatory (3D Spatial)",
        detail: "Open Three.js 3D spatial machine observatory",
        icon: "observatory",
        run: () => setView("observatory"),
      },
      ...processes.map((p) => ({
        id: `inspect-${p.key.pid}-${p.key.creationTime100ns}`,
        label: `Inspect ${p.name}`,
        detail: `PID ${p.key.pid} · ${p.ecoQos.toUpperCase()}${
          p.suspended ? " · SUSPENDED" : ""
        }`,
        run: () => {
          setView("processes");
          setSelectedTarget(p);
        },
      })),
    ];
  }, [
    t.cadence,
    t.refresh,
    processes,
    gamingActive,
    snapshot?.health.gamingPostureCount,
    toggleGamingPosture,
    uiScale,
    cycleUiScale,
    creationTimeMode,
    toggleCreationTimeMode,
    selected,
    armTactical,
  ]);

  useEffect(() => {
    const inspect = (e: Event) => {
      const p = (e as CustomEvent<ProcessSnapshot>).detail;
      setView("processes");
      setSelectedTarget(p);
    };
    document.addEventListener("overlord:inspect", inspect);
    return () => document.removeEventListener("overlord:inspect", inspect);
  }, []);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPalette((x) => !x);
        return;
      }
      if (e.key === "Escape") setPalette(false);
      const modalOpen = document.querySelector(".modal-backdrop") !== null;
      if (!palette && !modalOpen && e.key in VIEW_KEYS && !isTypingTarget(e.target)) {
        setView(VIEW_KEYS[e.key]);
      }
      if (!palette && !modalOpen && e.code === "Space" && !isHotkeyBlockedTarget(e.target)) {
        e.preventDefault();
        t.setCadence((c) => (c ? 0 : DEFAULT_CADENCE));
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [palette, t.setCadence]);

  const quit = async (revert: boolean) => {
    await gameSafeQuit(revert);
  };
  const hardware = snapshot;
  const sockets = hardware?.sockets ?? [];
  const inspectorHidden = (view === "topology" || view === "observatory") && selected === null;

  return (
    <main className="app-shell">
      <TopBar
        health={hardware?.health ?? null}
        connected={t.connected}
        system={hardware?.system ?? null}
        gpu={hardware?.gpu ?? null}
        cadence={t.cadence}
        onCadence={t.setCadence}
        onPalette={() => setPalette(true)}
        onQuit={quit}
        onToggleGamingPosture={() => void toggleGamingPosture()}
        gamingBusy={postureBusy}
        uiScale={uiScale}
        onUiScale={setUiScale}
      />
      <TelemetryStrip snapshot={snapshot} history={t.history} connected={t.connected} />
      <div className={inspectorHidden ? "workspace no-inspector" : "workspace"}>
        <NavRail
          view={view}
          onView={setView}
          cadence={t.cadence}
          onPause={() => t.setCadence((c) => (c ? 0 : DEFAULT_CADENCE))}
          onRefresh={() => void t.refresh()}
        />
        <div className="main-area">
          {!t.connected && (
            <div className="connection-banner">
              <span>
                <AlertCircle size={15} />
                <b>ENGINE DISCONNECTED</b>
                <span>Browser preview · live system telemetry requires the Overlord desktop engine.</span>
              </span>
              <button onClick={() => void t.refresh()}>
                RETRY <ChevronDown size={12} />
              </button>
            </div>
          )}
          {t.error && (
            <div className="error-banner">
              <AlertCircle size={15} />
              <b>{t.error.code}</b>
              <span>{t.error.message}</span>
              <button onClick={() => t.setError(null)}>DISMISS</button>
            </div>
          )}
          <ErrorBoundary key={view} label={VIEW_LABELS[view]}>
            {view === "processes" ? (
              <ProcessTable
                items={processes}
                sockets={sockets}
                selected={selected}
                onSelect={setSelectedTarget}
                onToggle={toggle}
                busy={busy}
                creationTimeMode={creationTimeMode}
                uiScale={uiScale}
              />
            ) : view === "network" ? (
              <NetworkTable
                items={sockets}
                processes={processes}
                uiScale={uiScale}
                onSelect={(p) => {
                  setView("processes");
                  setSelectedTarget(p);
                }}
              />
            ) : view === "journal" ? (
              <ActionJournalPanel entries={t.journal} onRollback={(id, force) => void rollback(id, force)} />
            ) : (
              <div className="view-canvas">
                {view === "topology" ? (
                  <ErrorBoundary label="2D Topology">
                    <TopologyView
                      snapshot={snapshot}
                      selectedKey={selectedKey}
                      onSelectProcess={setSelectedTarget}
                    />
                  </ErrorBoundary>
                ) : (
                  <Suspense
                    fallback={
                      <div className="empty">
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                          <LoaderCircle className="spin" size={16} /> LOADING 3D OBSERVATORY
                        </span>
                      </div>
                    }
                  >
                    <ErrorBoundary label="3D Observatory">
                      <Observatory3D
                        snapshot={snapshot}
                        selectedKey={selectedKey}
                        onSelectProcess={setSelectedTarget}
                      />
                    </ErrorBoundary>
                  </Suspense>
                )}
              </div>
            )}
          </ErrorBoundary>
          <footer className="workspace-foot">
            <span>
              <i className={t.connected ? "live-dot" : "live-dot offline"} />
              {t.connected ? "LOCAL ENGINE CONNECTED" : "OFFLINE PREVIEW"} · ZERO DRIVERS · CAPTURE{" "}
              {hardware ? new Date(hardware.capturedAtMs).toLocaleTimeString([], { hour12: false }) : "—"}
            </span>
          </footer>
        </div>
        {!inspectorHidden && (
          <ErrorBoundary label="Process Inspector">
            <InspectorDrawer
              process={selected}
              sockets={sockets}
              journal={t.journal}
              procHistory={t.procHistory}
              onClose={() => setSelectedTarget(null)}
              onToggle={() => selected && void toggle(selected)}
              onSuspend={(p, suspended) => void suspend(p, suspended)}
              onKill={(p, killTree) => void kill(p, killTree)}
              onOpenFileLocation={(exePath) => void openLocation(exePath)}
              onRollback={(id, force) => void rollback(id, force)}
              busy={selected !== null && busy === String(selected.key.pid)}
              creationTimeMode={creationTimeMode}
              onCreationTimeMode={setCreationTimeMode}
              armedConfirm={armedConfirm}
              onArmedConfirmConsumed={() => setArmedConfirm(null)}
            />
          </ErrorBoundary>
        )}
      </div>
      {t.loading && !snapshot && (
        <div className="loading-overlay">
          <LoaderCircle className="spin" size={18} /> INITIALIZING TELEMETRY
        </div>
      )}
      {toast && (
        <div className={`toast ${toast.tone}`}>
          <span>{toast.tone === "error" ? <AlertCircle size={15} /> : <Boxes size={15} />}</span>
          {toast.message}
          <button onClick={() => setToast(null)}>×</button>
        </div>
      )}
      <CommandPalette
        open={palette}
        onClose={() => setPalette(false)}
        processes={processes}
        sockets={sockets}
        journal={t.journal}
        actions={actions}
        onToggle={toggle}
        onRollback={(id) => void rollback(id, false)}
      />
    </main>
  );
}
