// File: src/utils/storage.ts
import type { Settings, SiteOverride } from "../types/settings";
import { DEFAULTS } from "./defaults";
import { normalizeSiteOverride } from "./site-override";

const KEY = "settings";

function normalizePerSite(
  perSite: Record<string, SiteOverride> | undefined
): Record<string, SiteOverride> {
  const src = perSite && typeof perSite === "object" ? perSite : {};
  const out: Record<string, SiteOverride> = {};
  for (const [origin, raw] of Object.entries(src)) {
    out[origin] = normalizeSiteOverride(raw || {});
  }
  return out;
}

export async function getSettings(): Promise<Settings> {
  const got = await browser.storage.sync.get(KEY);
  const stored = (got[KEY] || {}) as Partial<Settings>;
  const merged = { ...DEFAULTS, ...stored } as Settings;
  // Defensive: ensure nested objects exist (do not overwrite present schedule times)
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
