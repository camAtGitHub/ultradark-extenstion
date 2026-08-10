// File: src/utils/theme-score.ts
// Pure dark-theme quality scoring for Auto mode engine selection (Phase 7).

import type { ConcreteMode } from "../types/settings";
import { getContrastRatio, getRelativeLuminance, parseRgbFast } from "./color-utils";

/** Sample pair after a trial engine apply (computed styles). */
export interface ThemeScoreSample {
  fg: string;
  bg: string;
}

/** Score at or above this stops further engine trials. */
export const AUTO_SCORE_GOOD = 72;

/** Total wall-clock budget for trial apply + score (ms). */
export const AUTO_TIME_BUDGET_MS = 400;

/**
 * Trial order: quality walker first, then chroma for hard sites, photon floor.
 * Photon is always available as failsafe if time runs out.
 */
export const AUTO_TRIAL_ORDER: ConcreteMode[] = [
  "dom-walker",
  "chroma-semantic",
  "photon-inverter",
];

/**
 * Pure-black crush: relative luminance at or below this.
 * Soft dark greys (e.g. rgb(28,28,32) ≈ L 0.012) must NOT count as crush.
 */
const CRUSH_L_MAX = 0.004;

/** Background considered still "light" (failed darken). */
const LIGHT_BG_L = 0.5;

/** Preferred dark-theme background band (not crushed, not washed). */
const SOFT_DARK_L_MIN = 0.008;
const SOFT_DARK_L_MAX = 0.25;

/**
 * Score a themed page sample set from 0–100. Higher = better dark theme.
 *
 * Favors:
 * - Few light large backgrounds (page actually darkened)
 * - Adequate text contrast (readable, not washed)
 * - Avoid pure-black crush (ink voids)
 *
 * Empty / unparseable samples return a low neutral score so selection can
 * fall through to photon floor rather than trusting garbage metrics.
 */
export function scoreThemeSample(samples: ThemeScoreSample[]): number {
  if (!samples || samples.length === 0) {
    return 15;
  }

  let lightBgCount = 0;
  let opaqueBgCount = 0;
  let crushCount = 0;
  let softDarkCount = 0;
  const contrasts: number[] = [];

  for (const s of samples) {
    const bg = parseRgbFast(s.bg);
    const fg = parseRgbFast(s.fg);
    if (!bg) {
      continue;
    }
    opaqueBgCount += 1;
    const bgL = getRelativeLuminance(bg.r, bg.g, bg.b);
    if (bgL > LIGHT_BG_L) {
      lightBgCount += 1;
    }
    if (bgL <= CRUSH_L_MAX) {
      crushCount += 1;
    }
    if (bgL >= SOFT_DARK_L_MIN && bgL <= SOFT_DARK_L_MAX) {
      softDarkCount += 1;
    }
    if (fg) {
      const fgL = getRelativeLuminance(fg.r, fg.g, fg.b);
      contrasts.push(getContrastRatio(fgL, bgL));
    }
  }

  if (opaqueBgCount === 0) {
    return 15;
  }

  const lightFrac = lightBgCount / opaqueBgCount;
  const crushFrac = crushCount / opaqueBgCount;
  const softDarkFrac = softDarkCount / opaqueBgCount;
  const medianContrast = median(contrasts);

  // Base: assume mid quality, then reward/penalize.
  let score = 50;

  // Light backgrounds dominate score (still-white page).
  score -= lightFrac * 50;

  // Dark page with few light bgs earns a bonus.
  if (lightFrac < 0.15) {
    score += 22;
  } else if (lightFrac < 0.35) {
    score += 10;
  }

  // Soft dark greys (quality dark theme, not ink voids).
  score += softDarkFrac * 18;

  // Contrast: target ~4.5–12; very low hurts more than slightly high.
  if (medianContrast >= 4.5 && medianContrast <= 12) {
    score += 20;
  } else if (medianContrast >= 3 && medianContrast < 4.5) {
    score += 10;
  } else if (medianContrast > 12 && medianContrast <= 18) {
    score += 12;
  } else if (medianContrast > 0 && medianContrast < 3) {
    score -= 18;
  } else if (medianContrast > 18) {
    score -= 6;
  }

  // Pure-black crush (inky voids only — near #000).
  score -= crushFrac * 22;
  if (crushFrac > 0.5) {
    score -= 10;
  }

  return clampScore(score);
}

/**
 * Choose the auto winner from scored trials.
 *
 * - Prefer first engine in trial order that meets `goodThreshold`.
 * - Else highest score (ties keep earlier trial order).
 * - Empty scores → photon-inverter floor.
 */
export function selectAutoWinner(
  scores: Partial<Record<ConcreteMode, number>>,
  options?: {
    goodThreshold?: number;
    trialOrder?: ConcreteMode[];
  }
): ConcreteMode {
  const goodThreshold = options?.goodThreshold ?? AUTO_SCORE_GOOD;
  const trialOrder = options?.trialOrder ?? AUTO_TRIAL_ORDER;

  let bestMode: ConcreteMode | null = null;
  let bestScore = -1;

  for (const mode of trialOrder) {
    const score = scores[mode];
    if (typeof score !== "number" || Number.isNaN(score)) {
      continue;
    }
    if (score >= goodThreshold) {
      return mode;
    }
    if (score > bestScore) {
      bestScore = score;
      bestMode = mode;
    }
  }

  return bestMode ?? "photon-inverter";
}

/** True when value is a concrete engine id. */
export function isConcreteMode(value: unknown): value is ConcreteMode {
  return value === "photon-inverter" || value === "dom-walker" || value === "chroma-semantic";
}

function median(values: number[]): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function clampScore(n: number): number {
  if (n < 0) {
    return 0;
  }
  if (n > 100) {
    return 100;
  }
  return Math.round(n);
}
