// File: src/utils/storage.ts
import type { Settings, SiteOverride } from "../types/settings";
import { DEFAULTS, normalizeMode } from "./defaults";
import { normalizeSiteOverride } from "./site-override";

const KEY = "settings";

function normalizePerSite(
  perSite: Record<string, SiteOverride> | undefined
): Record<string, SiteOverride> {
  const src = perSite && typeof perSite === "object" ? perSite : {};
  const out: Record<string, SiteOverride> = {};
  for (const [origin, raw] of Object.entries(src)) {
    const ov = normalizeSiteOverride(raw || {});
    // Normalize legacy mode strings inside per-site override knobs.
    if (ov.override && typeof ov.override.mode === "string") {
      ov.override = { ...ov.override, mode: normalizeMode(ov.override.mode) };
    }
    out[origin] = ov;
  }
  return out;
}

export async function getSettings(): Promise<Settings> {
  const got = await browser.storage.sync.get(KEY);
  // Partial may still carry legacy fields (amoled, old mode strings) from storage.
  const stored = { ...((got[KEY] || {}) as Record<string, unknown>) };
  // Migration: strip legacy amoled flag if present (do not fail).
  delete stored.amoled;
  const merged = { ...DEFAULTS, ...stored } as Settings;
  // Defensive: ensure nested objects exist (do not overwrite present schedule times)
  merged.mode = normalizeMode(typeof merged.mode === "string" ? merged.mode : undefined);
  merged.perSite = normalizePerSite(merged.perSite);
  merged.excludeRegex = Array.isArray(merged.excludeRegex) ? merged.excludeRegex : [];
  if (!merged.schedule || typeof merged.schedule !== "object") {
    merged.schedule = { ...DEFAULTS.schedule };
  } else {
    merged.schedule = {
      enabled: merged.schedule.enabled ?? DEFAULTS.schedule.enabled,
      start: merged.schedule.start ?? DEFAULTS.schedule.start,
      end: merged.schedule.end ?? DEFAULTS.schedule.end,
    };
  }
  if (typeof merged.openSitesPopupByDefault !== "boolean") {
    merged.openSitesPopupByDefault = DEFAULTS.openSitesPopupByDefault;
  }
  return merged;
}

export async function setSettings(s: Settings): Promise<void> {
  await browser.storage.sync.set({ [KEY]: s });
}

export async function updateSettings(patch: Partial<Settings>): Promise<void> {
  const s = await getSettings();
  const next = { ...s, ...patch, perSite: { ...s.perSite, ...(patch.perSite || {}) } };
  await setSettings(next);
}

/**
 * Canonical per-site key: URL.origin (port-preserving).
 * Matches resolvePagePolicy lookups — use this for all perSite writes.
 */
export function originFromUrl(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}
