// File: src/utils/schedule-window.ts
// Pure local-time schedule window helper — safe for content + background.

/**
 * Parse "HH:MM" into hours/minutes. Returns null on invalid input.
 */
function parseHm(value: string): { h: number; m: number } | null {
  if (typeof value !== "string" || !value.includes(":")) {
    return null;
  }
  const [hs, ms] = value.split(":");
  const h = Number(hs);
  const m = Number(ms);
  if (!Number.isFinite(h) || !Number.isFinite(m) || h < 0 || h > 23 || m < 0 || m > 59) {
    return null;
  }
  return { h, m };
}

/**
 * Returns true if `now` is within [start, end) for local time.
 * Handles overnight windows (e.g. 23:00 → 07:00).
 * Invalid start/end strings fall back to 23:00 / 07:00 (DEFAULTS schedule).
 */
export function withinWindow(start: string, end: string, now: Date = new Date()): boolean {
  const sp = parseHm(start) ?? { h: 23, m: 0 };
  const ep = parseHm(end) ?? { h: 7, m: 0 };
  const s = new Date(now);
  const e = new Date(now);
  s.setHours(sp.h, sp.m, 0, 0);
  e.setHours(ep.h, ep.m, 0, 0);

  if (e <= s) {
    // overnight window, e.g., 23:00 -> 07:00
    return now >= s || now < e;
  }
  return now >= s && now < e;
}
