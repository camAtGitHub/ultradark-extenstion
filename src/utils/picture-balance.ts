// File: src/utils/picture-balance.ts
// Pure picture-balance suggestion for the optional optimizer (worker + tests).
// Jointly nudges brightness and contrast from page metrics — never force-sets
// contrast to a fixed "OK" value (e.g. 110).

import type { OptimizerResult } from "../types/settings";

/** Median contrast ratio and fg/bg relative luminances from themed samples. */
export interface PictureBalanceMetrics {
  medianContrast: number;
  medianBgL: number;
  medianFgL: number;
}

/** Current slider percentages when analyze runs. */
export interface PictureBalanceCurrent {
  brightness: number;
  contrast: number;
}

// --- Targets (document constants for Phase 6 picture-balance) ---
/** Preferred median WCAG contrast ratio band after theme. */
export const TARGET_CONTRAST_MIN = 5;
export const TARGET_CONTRAST_MAX = 8;
/** Dark-theme background L: not crushed black, not washed grey. */
export const TARGET_BG_L_MIN = 0.05;
export const TARGET_BG_L_MAX = 0.15;
/** Foreground L: readable light text without pure white glare. */
export const TARGET_FG_L_MIN = 0.7;
export const TARGET_FG_L_MAX = 0.9;

/** Max absolute delta applied in a single analyze pass. */
export const MAX_BRIGHTNESS_DELTA = 15;
export const MAX_CONTRAST_DELTA = 20;

export const BRIGHTNESS_MIN = 50;
export const BRIGHTNESS_MAX = 120;
export const CONTRAST_MIN = 50;
export const CONTRAST_MAX = 200;

export function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

/** Sorted median; empty → 0. */
export function median(values: number[]): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

/**
 * Suggest next brightness/contrast from sample metrics and current sliders.
 * Small deltas only; clamps to slider ranges. In-band contrast leaves contrast
 * at the current value (does not snap to 110 or any fixed default).
 */
export function suggestPictureBalance(
  metrics: PictureBalanceMetrics,
  current: PictureBalanceCurrent
): OptimizerResult {
  let dBrightness = 0;
  let dContrast = 0;

  const { medianContrast, medianBgL, medianFgL } = metrics;

  // --- Contrast ratio band (~5–8) ---
  if (medianContrast < TARGET_CONTRAST_MIN) {
    // Low readability: raise contrast; optional mild brightness lift (never crush).
    const deficit = TARGET_CONTRAST_MIN - medianContrast;
    dContrast += Math.round(deficit * 8);
    // Help washed-dark pages without lowering brightness.
    if (medianBgL <= TARGET_BG_L_MAX) {
      dBrightness += Math.round(deficit * 2);
    }
  } else if (medianContrast > TARGET_CONTRAST_MAX) {
    // Harsh: ease contrast down only — do not drive brightness to pure black.
    const excess = medianContrast - TARGET_CONTRAST_MAX;
    dContrast -= Math.round(excess * 4);
  }
  // else: contrast in band → leave current contrast alone (no 110 "success" snap).

  // --- Background L (crushed vs too bright for dark theme) ---
  if (medianBgL < TARGET_BG_L_MIN) {
    dBrightness += Math.round((TARGET_BG_L_MIN - medianBgL) * 100);
  } else if (medianBgL > TARGET_BG_L_MAX) {
    dBrightness -= Math.round((medianBgL - TARGET_BG_L_MAX) * 50);
  }

  // --- Foreground L (dim text vs glare) ---
  if (medianFgL < TARGET_FG_L_MIN) {
    dBrightness += Math.round((TARGET_FG_L_MIN - medianFgL) * 40);
  } else if (medianFgL > TARGET_FG_L_MAX) {
    dBrightness -= Math.round((medianFgL - TARGET_FG_L_MAX) * 40);
  }

  dBrightness = clamp(dBrightness, -MAX_BRIGHTNESS_DELTA, MAX_BRIGHTNESS_DELTA);
  dContrast = clamp(dContrast, -MAX_CONTRAST_DELTA, MAX_CONTRAST_DELTA);

  const suggestedBrightness = clamp(
    Math.round(current.brightness + dBrightness),
    BRIGHTNESS_MIN,
    BRIGHTNESS_MAX
  );
  const suggestedContrast = clamp(
    Math.round(current.contrast + dContrast),
    CONTRAST_MIN,
    CONTRAST_MAX
  );

  return {
    suggestedBrightness,
    suggestedContrast,
  };
}
