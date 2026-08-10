// File: src/utils/defaults.ts
import type { Mode, Settings } from "../types/settings";

/**
 * Normalize stored / UI mode strings to a valid v3 Mode.
 * Legacy oklch-cascade / perceptual-remap map to chroma-semantic.
 * Unknown values fall back to dom-walker.
 */
export function normalizeMode(m: string | undefined): Mode {
  if (m === "photon-inverter" || m === "dom-walker" || m === "chroma-semantic" || m === "auto") {
    return m;
  }
  if (m === "oklch-cascade" || m === "perceptual-remap") {
    return "chroma-semantic";
  }
  return "dom-walker";
}

export const DEFAULTS: Settings = {
  enabled: true,
  // Phase 1–4: walker is the quality default; Phase 7 flips product default to auto.
  mode: "dom-walker",
  brightness: 100, // Changed from 90. 100% is neutral inversion. <100 darkens an already inverted page.
  contrast: 105, // Changed from 110. 105% improves readability without being too harsh.
  sepia: 0,
  grayscale: 0,
  blueShift: 0,
  // Picture-balance optimizer (brightness+contrast); default off so sliders stay user-owned.
  optimizerEnabled: false,
  skipDarkSites: true,
  perSite: {},
  excludeRegex: [],
  schedule: { enabled: false, start: "23:00", end: "07:00" },
  openSitesPopupByDefault: false,
};

export const STYLE_TAG_ID = "udr-style";
export const DATA_ATTR_APPLIED = "data-udr-applied";
