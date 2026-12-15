import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Box,
  Clock,
  Command,
  CornerDownLeft,
  Leaf,
  Network,
  PauseCircle,
  RotateCcw,
  Search,
  Share2,
  ShieldCheck,
  Skull,
  Zap,
  ZoomIn,
} from "lucide-react";
import type { ActionJournalEntry, ProcessSnapshot, SocketSnapshot } from "../types/protocol";

export type PaletteAction = {
  id: string;
  label: string;
  detail: string;
  run: () => void;
  icon?:
    | "shield"
    | "zap"
    | "topology"
    | "observatory"
    | "eco"
    | "scale"
    | "clock"
    | "suspend"
    | "kill";
};

type BaseItem = { id: string; label: string; detail: string; score: number };
type Item =
  | (BaseItem & { kind: "action"; run: () => void; icon?: string })
  | (BaseItem & { kind: "process"; process: ProcessSnapshot })
  | (BaseItem & { kind: "journal"; entry: ActionJournalEntry })
  | (BaseItem & { kind: "socket"; socket: SocketSnapshot; owner: ProcessSnapshot | undefined });

function fuzzyScore(text: string, query: string): number | null {
  const hay = text.toLowerCase();
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return 0;
  let total = 0;
  for (const token of tokens) {
    let cursor = 0;
    let prev = -2;
    let tokenScore = 0;
    for (const ch of token) {
      const found = hay.indexOf(ch, cursor);
      if (found === -1) return null;
      tokenScore += 1;
      if (found === prev + 1) tokenScore += 2;
      const before = found > 0 ? hay[found - 1] : " ";
      if (before === " " || before === "-" || before === ":" || before === "_") {
        tokenScore += 1.5;
      }
      prev = found;
      cursor = found + 1;
    }
    total += tokenScore;
  }
  return total;
}

function journalTarget(entry: ActionJournalEntry): { label: string; pid: number } {
  if (entry.action.kind === "gamingPosture") return { label: "Eco Sweep", pid: 0 };
  return { label: entry.action.targetName, pid: entry.action.target.pid };
}

function findOwner(socket: SocketSnapshot, processes: ProcessSnapshot[]) {
  if (socket.owner) {
    const exact = processes.find(
      (p) =>
        p.key.pid === socket.owner!.pid &&
        p.key.creationTime100ns === socket.owner!.creationTime100ns,
    );
    if (exact) return exact;
  }
  return processes.find((p) => p.key.pid === socket.ownerPid);
}

const kindLabel = (kind: Item["kind"]) =>
  kind === "action" ? "CMD" : kind === "process" ? "PROC" : kind === "socket" ? "SOCKET" : "ROLLBACK";

export function CommandPalette({
  open,
  onClose,
  processes,
  sockets,
  journal,
  actions,
  onToggle,
  onRollback,
}: {
  open: boolean;
  onClose: () => void;
  processes: ProcessSnapshot[];
  sockets: SocketSnapshot[];
  journal: ActionJournalEntry[];
  actions: PaletteAction[];
  onToggle: (p: ProcessSnapshot) => void;
  onRollback: (id: string) => void;
}) {
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);

  const filtered: Item[] = useMemo(() => {
    const term = q.trim();
    const out: Item[] = [];
    const scoreFor = (label: string, detail: string) => {
      if (!term) return 0;
      return fuzzyScore(`${label} ${detail}`, term);
    };

    for (const a of actions) {
      const score = scoreFor(a.label, a.detail);
      if (score !== null) {
        out.push({ ...a, kind: "action", score });
      }
    }

    if (term) {
      for (const p of processes) {
        const detail = `PID ${p.key.pid} · ${p.ecoQos.toUpperCase()}${
          p.suspended ? " · SUSPENDED" : ""
        } · Inspect`;
        const score = scoreFor(p.name, `${detail} ${p.exePath ?? ""}`);
        if (score !== null) {
          out.push({
            id: `p-${p.key.pid}-${p.key.creationTime100ns}`,
            label: `Inspect ${p.name}`,
            detail,
            kind: "process",
            process: p,
            score: score + 0.5,
          });
        }
      }
      sockets.forEach((s, i) => {
        const local = `${s.localAddr}:${s.localPort}`;
        const remote = s.remoteAddr ? `${s.remoteAddr}:${s.remotePort}` : "LISTEN";
        const owner = findOwner(s, processes);
        const label = `${s.protocol.toUpperCase()} ${local}`;
        const resolvedNote = s.remoteResolved?.hostname
          ? ` · ${s.remoteResolved.hostname}`
          : s.remoteResolved?.providerGroup
            ? ` · ${s.remoteResolved.providerGroup}`
            : "";
        const detail = `${owner?.name ?? `PID ${s.ownerPid}`} → ${remote}${resolvedNote} · ${s.state ?? "—"}`;
        const score = scoreFor(label, `${detail} ${s.ownerPid}`);
        if (score !== null) {
          out.push({
            id: `s-${i}-${s.protocol}-${s.localPort}-${s.ownerPid}`,
            label,
            detail,
            kind: "socket",
            socket: s,
            owner,
            score,
          });
        }
      });
      for (const e of journal) {
        if (e.status !== "applied") continue;
        const target = journalTarget(e);
        const label = `Rollback ${target.label}`;
        const detail = `PID ${target.pid} · Action Journal`;
        const score = scoreFor(label, `${detail} ${e.id}`);
        if (score !== null) {
          out.push({
            id: `j-${e.id}`,
            label,
            detail,
            kind: "journal",
            entry: e,
            score,
          });
        }
      }
      out.sort((a, b) => b.score - a.score);
      return out.slice(0, 50);
    }

    for (const p of processes.slice(0, 12)) {
      out.push({
        id: `p-${p.key.pid}-${p.key.creationTime100ns}`,
        label: `Inspect ${p.name}`,
        detail: `PID ${p.key.pid} · ${p.ecoQos.toUpperCase()}${
          p.suspended ? " · SUSPENDED" : ""
        } · Inspect`,
        kind: "process",
        process: p,
        score: 0,
      });
    }
    sockets.slice(0, 8).forEach((s, i) => {
      const local = `${s.localAddr}:${s.localPort}`;
      const remote = s.remoteAddr ? `${s.remoteAddr}:${s.remotePort}` : "LISTEN";
      const owner = findOwner(s, processes);
      out.push({
        id: `s-${i}-${s.protocol}-${s.localPort}-${s.ownerPid}`,
        label: `${s.protocol.toUpperCase()} ${local}`,
        detail: `${owner?.name ?? `PID ${s.ownerPid}`} → ${remote} · ${s.state ?? "—"}`,
        kind: "socket",
        socket: s,
        owner,
        score: 0,
      });
    });
    for (const e of journal.filter((entry) => entry.status === "applied").slice(0, 5)) {
      const target = journalTarget(e);
      out.push({
        id: `j-${e.id}`,
        label: `Rollback ${target.label}`,
        detail: `PID ${target.pid} · Action Journal`,
        kind: "journal",
        entry: e,
        score: 0,
      });
    }
    return out;
  }, [actions, journal, processes, sockets, q]);

  useEffect(() => {
    if (open) {
      setQ("");
      setActive(0);
    }
  }, [open]);

  useEffect(() => setActive(0), [q]);

  const runItem = useCallback(
    (x: Item) => {
      if (x.kind === "action") {
        x.run();
      } else if (x.kind === "process") {
        document.dispatchEvent(new CustomEvent("overlord:inspect", { detail: x.process }));
      } else if (x.kind === "socket") {
        if (x.owner) {
          document.dispatchEvent(new CustomEvent("overlord:inspect", { detail: x.owner }));
        }
      } else {
        onRollback(x.entry.id);
      }
      onClose();
    },
    [onClose, onRollback],
  );

  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        setActive((x) => (x + 1) % Math.max(1, filtered.length));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setActive((x) => (x - 1 + Math.max(1, filtered.length)) % Math.max(1, filtered.length));
      } else if (e.key === "Enter") {
        e.preventDefault();
        const x = filtered[active];
        if (x) runItem(x);
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [open, onClose, filtered, active, runItem]);

  useEffect(() => {
    if (!open) return;
    document.querySelector<HTMLElement>(".palette-item.active")?.scrollIntoView({ block: "nearest" });
  }, [active, open, filtered]);

  if (!open) return null;

  return (
    <div
      className="modal-backdrop palette-backdrop"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="palette" role="dialog" aria-modal="true" aria-label="Command palette">
        <div className="palette-search">
          <Search size={16} />
          <input
            autoFocus
            aria-label="Search commands, processes, sockets and rollbacks"
            placeholder="Search commands, processes, sockets, rollbacks…"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
          <kbd>ESC</kbd>
        </div>
        <div className={`palette-results-shell ${filtered.length > 7 ? "scrollable" : ""}`.trim()}>
          <div className="palette-results">
            {filtered.map((x, i) => (
            <button
              key={x.id}
              type="button"
              className={active === i ? "palette-item active" : "palette-item"}
              onMouseEnter={() => setActive(i)}
              onClick={() => runItem(x)}
            >
              <span className="palette-icon">
                {x.kind === "process" ? (
                  <Zap size={15} />
                ) : x.kind === "journal" ? (
                  <RotateCcw size={14} />
                ) : x.kind === "socket" ? (
                  <Network size={14} />
                ) : x.icon === "shield" ? (
                  <ShieldCheck size={15} />
                ) : x.icon === "topology" ? (
                  <Share2 size={14} />
                ) : x.icon === "observatory" ? (
                  <Box size={14} />
                ) : x.icon === "eco" ? (
                  <Leaf size={15} />
                ) : x.icon === "scale" ? (
                  <ZoomIn size={15} />
                ) : x.icon === "clock" ? (
                  <Clock size={15} />
                ) : x.icon === "suspend" ? (
                  <PauseCircle size={15} />
                ) : x.icon === "kill" ? (
                  <Skull size={15} />
                ) : (
                  <Command size={15} />
                )}
              </span>
              <span className="palette-copy">
                <b>{x.label}</b>
                <small>{x.detail}</small>
              </span>
              {x.kind === "process" && (
                <span
                  className="palette-eco"
                  title="Toggle EcoQoS"
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggle(x.process);
                    onClose();
                  }}
                >
                  ECOQOS
                </span>
              )}
              <span className="palette-kind">{kindLabel(x.kind)}</span>
              <CornerDownLeft size={13} className="enter-hint" />
            </button>
          ))}
            {!filtered.length && <div className="empty">No matching commands, processes, sockets or rollbacks</div>}
          </div>
          <div className="palette-results-fade" aria-hidden="true" />
        </div>
        <div className="palette-footer">
          <span>
            <kbd>↑↓</kbd> Navigate
          </span>
          <span>
            <kbd>↵</kbd> Run
          </span>
          <span>
            <kbd>Esc</kbd> Close
          </span>
        </div>
      </div>
    </div>
  );
}
