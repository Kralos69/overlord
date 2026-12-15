// Windows FILETIME helpers.
// FILETIME is a 64-bit count of 100-nanosecond intervals since 1601-01-01T00:00:00Z.
// The offset below is the exact number of 100ns ticks between 1601-01-01 and the
// Unix epoch (1970-01-01T00:00:00Z). BigInt keeps the full 64-bit precision.

export type CreationTimeMode = "utc" | "raw";

const FILETIME_EPOCH_OFFSET_100NS = 116444736000000000n;
const TICKS_PER_MILLISECOND = 10000n;

const pad = (value: number, width = 2) => String(value).padStart(width, "0");

export function parseFiletime100ns(value: string): bigint | null {
  const raw = value.trim();
  if (!raw || !/^\d+$/.test(raw)) return null;
  try {
    const ticks = BigInt(raw);
    if (ticks <= 0n) return null;
    return ticks;
  } catch {
    return null;
  }
}

export function filetimeToUnixMs(value: string): number | null {
  const ticks = parseFiletime100ns(value);
  if (ticks === null) return null;
  const unixMs = Number((ticks - FILETIME_EPOCH_OFFSET_100NS) / TICKS_PER_MILLISECOND);
  return Number.isFinite(unixMs) ? unixMs : null;
}

export function filetimeToDate(value: string): Date | null {
  const ms = filetimeToUnixMs(value);
  if (ms === null) return null;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** UTC ISO-8601 string (e.g. 2026-12-15T09:41:07.000Z), or null when unavailable. */
export function filetimeToUtcIso(value: string): string | null {
  const date = filetimeToDate(value);
  return date ? date.toISOString() : null;
}

/** True when the value is a usable non-zero Windows FILETIME. */
export function isValidFiletime(value: string): boolean {
  return parseFiletime100ns(value) !== null;
}

/**
 * Format a Windows FILETIME string for display.
 * - "0" or invalid input always returns "Unavailable".
 * - "utc" (default) returns an unambiguous UTC timestamp: "YYYY-MM-DD HH:MM:SS UTC".
 * - "raw" returns the original 100ns FILETIME string untouched.
 */
export function formatCreationTime(filetimeStr: string, mode: CreationTimeMode): string {
  if (!filetimeStr || filetimeStr.trim() === "0" || !isValidFiletime(filetimeStr)) {
    return "Unavailable";
  }
  const raw = filetimeStr.trim();
  if (mode === "raw") return raw;
  const date = filetimeToDate(raw);
  if (!date) return "Unavailable";
  return `${pad(date.getUTCFullYear(), 4)}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(
    date.getUTCHours(),
  )}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())} UTC`;
}

/** Compact relative duration since the FILETIME timestamp (process uptime). */
export function formatUptime(filetimeStr: string, nowMs: number = Date.now()): string {
  const createdMs = filetimeToUnixMs(filetimeStr);
  if (createdMs === null) return "Unavailable";
  const totalSeconds = Math.max(0, Math.floor((nowMs - createdMs) / 1000));
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}
