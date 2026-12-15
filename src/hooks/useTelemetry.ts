import { useCallback, useEffect, useRef, useState } from "react";
import type { ActionJournalEntry, TelemetrySnapshot } from "../types/protocol";
import { getSnapshot, listJournal, parseUiError, tauriAvailable, type UiError } from "../lib/ipc";

export const CADENCE_OPTIONS = [1000, 1500, 2500, 0] as const;
export type Cadence = (typeof CADENCE_OPTIONS)[number];

export const DEFAULT_CADENCE: Cadence = 1500;
const CPU_EMA_ALPHA = 0.35;
export const HISTORY_LIMIT = 60;
export const PROCESS_HISTORY_LIMIT = 24;

export interface TelemetrySample {
  ts: number;
  cpuPct: number;
  ramPct: number;
  gpuTempC: number | null;
  gpuUtilPct: number | null;
  gpuPowerW: number | null;
  socketCount: number;
  establishedCount: number;
}

export const processKey = (pid: number, creationTime100ns: string) =>
  `${pid}:${creationTime100ns}`;

export function useTelemetry() {
  const [snapshot, setSnapshot] = useState<TelemetrySnapshot | null>(null);
  const [journal, setJournal] = useState<ActionJournalEntry[]>([]);
  const [history, setHistory] = useState<TelemetrySample[]>([]);
  const [procHistory, setProcHistory] = useState<Map<string, number[]>>(() => new Map());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<UiError | null>(null);
  const [cadence, setCadence] = useState<Cadence>(DEFAULT_CADENCE);
  const [connected, setConnected] = useState(tauriAvailable());
  const busy = useRef(false);
  const cpuEma = useRef<Map<string, number>>(new Map());
  const historyRef = useRef<TelemetrySample[]>([]);
  const procHistoryRef = useRef<Map<string, number[]>>(new Map());
  const journalLoaded = useRef(false);

  const refresh = useCallback(async () => {
    if (!tauriAvailable()) {
      setConnected(false);
      setLoading(false);
      return;
    }
    if (busy.current) return;
    busy.current = true;
    try {
      const raw = await getSnapshot();
      const nextEma = new Map<string, number>();
      const nextProcHistory = new Map<string, number[]>();
      const processes = raw.processes.map((p) => {
        const id = processKey(p.key.pid, p.key.creationTime100ns);
        const previous = cpuEma.current.get(id);
        const cpuPercent =
          previous === undefined
            ? p.cpuPercent
            : previous + CPU_EMA_ALPHA * (p.cpuPercent - previous);
        nextEma.set(id, cpuPercent);

        const prior = procHistoryRef.current.get(id);
        const series = prior ? [...prior, cpuPercent] : [cpuPercent];
        if (series.length > PROCESS_HISTORY_LIMIT) {
          series.splice(0, series.length - PROCESS_HISTORY_LIMIT);
        }
        nextProcHistory.set(id, series);

        return cpuPercent === p.cpuPercent ? p : { ...p, cpuPercent };
      });
      // Replace the maps on every tick so exited processes are pruned.
      cpuEma.current = nextEma;
      procHistoryRef.current = nextProcHistory;
      setProcHistory(nextProcHistory);

      const ramPct =
        raw.memoryTotalBytes > 0 ? (raw.memoryUsedBytes / raw.memoryTotalBytes) * 100 : 0;
      const sample: TelemetrySample = {
        ts: raw.capturedAtMs || Date.now(),
        cpuPct: raw.cpuTotalPercent,
        ramPct,
        gpuTempC: raw.gpu.available ? raw.gpu.temperatureC : null,
        gpuUtilPct: raw.gpu.available ? raw.gpu.utilizationGpuPct : null,
        gpuPowerW: raw.gpu.available ? raw.gpu.powerWatts : null,
        socketCount: raw.sockets.length,
        establishedCount: raw.sockets.filter(
          (s) => (s.state ?? "").toLowerCase() === "established",
        ).length,
      };
      const nextHistory = [...historyRef.current, sample];
      if (nextHistory.length > HISTORY_LIMIT) {
        nextHistory.splice(0, nextHistory.length - HISTORY_LIMIT);
      }
      historyRef.current = nextHistory;
      setHistory(nextHistory);

      setSnapshot({ ...raw, processes });
      setConnected(true);
      setError(null);
    } catch (e) {
      setError(parseUiError(e));
      setConnected(false);
    } finally {
      busy.current = false;
      setLoading(false);
    }
  }, []);

  const refreshJournal = useCallback(async () => {
    if (!tauriAvailable()) return;
    try {
      setJournal(await listJournal(100));
    } catch (e) {
      setError(parseUiError(e));
    }
  }, []);

  useEffect(() => {
    if (!tauriAvailable()) {
      setConnected(false);
      setLoading(false);
      return;
    }
    void refresh();
    if (!cadence) return;
    const id = window.setInterval(() => void refresh(), cadence);
    return () => window.clearInterval(id);
  }, [cadence, refresh]);

  useEffect(() => {
    if (journalLoaded.current) return;
    journalLoaded.current = true;
    void refreshJournal();
  }, [refreshJournal]);

  return {
    snapshot,
    journal,
    setJournal,
    history,
    procHistory,
    refresh,
    refreshJournal,
    loading,
    error,
    setError,
    connected,
    cadence,
    setCadence,
  };
}
