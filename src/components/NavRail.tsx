import { Activity, BookOpen, Box, Network, Pause, Play, RefreshCw, Share2, ShieldCheck } from "lucide-react";
import type { ReactNode } from "react";

export type View = "processes" | "network" | "journal" | "topology" | "observatory";

type NavLink = { id: View; label: string; icon: ReactNode; key: string; tag?: string };

// Add new instrument views to this list and View.
const NAV_LINKS: NavLink[] = [
  { id: "processes", label: "Processes", icon: <Activity size={16} />, key: "1" },
  { id: "network", label: "Network", icon: <Network size={16} />, key: "2" },
  { id: "journal", label: "Action Journal", icon: <BookOpen size={16} />, key: "3" },
  { id: "topology", label: "Topology", icon: <Share2 size={16} />, key: "4" },
  { id: "observatory", label: "Observatory", icon: <Box size={16} />, key: "5", tag: "3D" },
];

export function NavRail({
  view,
  onView,
  cadence,
  onPause,
  onRefresh,
}: {
  view: View;
  onView: (v: View) => void;
  cadence: number;
  onPause: () => void;
  onRefresh: () => void;
}) {
  return (
    <nav className="nav-rail" aria-label="Primary instruments">
      <div className="rail-block">
        <div className="rail-label">INSTRUMENTS</div>
        <div className="nav-links">
          {NAV_LINKS.map(({ id, label, icon, key, tag }) => (
            <button
              key={id}
              type="button"
              title={`${label}${tag ? ` ${tag}` : ""} · ${key}`}
              className={view === id ? "nav-item active" : "nav-item"}
              aria-current={view === id ? "page" : undefined}
              onClick={() => onView(id)}
            >
              <span className="nav-marker" />
              {icon}
              <span className="nav-text">
                {label}
                {tag && <span className="nav-tag">{tag}</span>}
              </span>
              <kbd>{key}</kbd>
            </button>
          ))}
        </div>
      </div>
      <div className="rail-controls">
        <div className="rail-label">SESSION</div>
        <button className="nav-item compact" onClick={onRefresh} title="Refresh telemetry">
          <RefreshCw size={14} />
          <span className="nav-text">Refresh</span>
        </button>
        <button
          className="nav-item compact"
          onClick={onPause}
          title={cadence ? "Pause telemetry" : "Resume telemetry"}
        >
          {cadence ? <Pause size={14} /> : <Play size={14} />}
          <span className="nav-text">{cadence ? "Pause" : "Resume"}</span>
          <kbd>SPC</kbd>
        </button>
        <div className="rail-safety">
          <ShieldCheck size={15} />
          <span>
            SAFE TIER
            <br />
            <b>ACTIVE</b>
          </span>
        </div>
      </div>
    </nav>
  );
}
