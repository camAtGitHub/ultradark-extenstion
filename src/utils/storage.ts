// File: src/utils/storage.ts
import type { Settings } from "../types/settings";
import { DEFAULTS } from "./defaults";

const KEY = "settings";

export async function getSettings(): Promise<Settings> {
  const got = await browser.storage.sync.get(KEY);
  const merged = { ...DEFAULTS, ...(got[KEY] || {}) } as Settings;
  // Defensive: ensure nested objects exist
  merged.perSite ||= {};
  merged.excludeRegex ||= [];
  merged.schedule ||= { enabled: false, start: "21:00", end: "07:00" };
  return merged;
}

export async function setSettings(s: Settings) {
  return browser.storage.sync.set({ [KEY]: s });
}

export async function updateSettings(patch: Partial<Settings>) {
  const s = await getSettings();
  const next = { ...s, ...patch, perSite: { ...s.perSite, ...(patch.perSite || {}) } };
  return setSettings(next);
}

export function originFromUrl(url: string): string {
  try {
    // Must match the content script's key (new URL(url).origin). The old
    // protocol//hostname form dropped the port, so overrides saved for
    // e.g. http://localhost:3000 were stored as http://localhost and never
    // applied. Default ports are omitted by .origin, so other keys are
    // unchanged.
    return new URL(url).origin;
  } catch {
    return url;
  }
}
