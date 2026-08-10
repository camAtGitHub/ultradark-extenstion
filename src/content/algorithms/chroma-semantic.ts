// File: src/content/algorithms/chroma-semantic.ts

/**
 * ============================================================================
 * CHROMA-SEMANTIC ENGINE v3 (var-first remap)
 * ============================================================================
 *
 * Hard-site / design-system engine: themes at the CSS-variable source, not via
 * nuclear gray paint. Degrades to Photon when budget is exceeded.
 *
 * Phase order:
 *  1. Framework / native dark → minimal passive-compatible exit (no Material paint)
 *  2. CSS variable hijack: remap existing colors in HSL (honest: not LCH) —
 *     lower L for bg-like names, raise L for text-like — style-tag only
 *  3. If hijack count ≥ threshold → special/media CSS only (skip DOM walk)
 *  4. Else limited semantic elevation CSS (roles as bias, not sole color source)
 *  5. Contrast fix only where WCAG AA fails (tracked Set for complete reset)
 *  6. MutationObserver with budget; hard fallback → reset + Photon
 *
 * Contract:
 *  - Does NOT re-apply brightness/contrast/sepia/grayscale (index applyFilterCss)
 *  - No catch-all `*:not(img)… { background + color !important }`
 *  - Reset removes all style tags, MO, activation attrs, contrast inlines
 *
 * ============================================================================
 */

import type { Settings } from "../../types/settings";
import { debugSync } from "../../utils/logger";
import { applyPhotonInverter } from "./photon-inverter";
import { getSettings, originFromUrl } from "../../utils/storage";
import {
  parseRgbFast,
  getRelativeLuminance,
  getContrastRatio,
  isTransparentFast,
} from "../../utils/color-utils";
import {
  detectFramework,
  type FrameworkInfo,
  clearActivationAttrs,
  getActivationAttrs,
} from "../../utils/native-dark";

// ============================================================================
// CONSTANTS & CONFIGURATION
// ============================================================================

/** Performance budgets (ms). Hard fallback after totalBudget. */
const PHASE_BUDGETS = {
  frameworkDetection: 5,
  cssVariableHijack: 15,
  semanticCss: 30,
  contrastScan: 80,
  totalBudget: 1000,
} as const;

/** Enough remapped theme vars to skip heavy semantic path */
export const HIJACK_THRESHOLD = 10;

/** Style tag IDs — every id must be removed by resetChromaSemantic */
export const STYLE_IDS = {
  variableHijack: "udr-chroma-variables",
  baseStyles: "udr-chroma-base",
  semanticStyles: "udr-chroma-semantic",
  specialStyles: "udr-chroma-special",
} as const;

const DIAG_SCRIPT_ID = "udr-chroma-diag-bridge" as const;

/** Soft elevation anchors for semantic CSS (bias only when vars insufficient) */
const ELEVATION = {
  canvas: "#121212",
  surface: "#1a1a1a",
  card: "#222222",
  input: "#2a2a2a",
  modal: "#2f2f2f",
  border: "#333333",
  text: "#e0e0e0",
  textMuted: "#a0a0a0",
  link: "#6cb6ff",
  linkVisited: "#b39ddb",
  heading: "#f0f0f0",
} as const;

/**
 * Variable name patterns → semantic category.
 * Order matters for categorizeVariableName (first match wins).
 */
const VARIABLE_PATTERNS: ReadonlyArray<{ category: VariableCategory; pattern: RegExp }> = [
  {
    category: "background",
    // bg as token: --bg, --color-bg, bg-, -bg-, page-bg, surface, canvas, …
    pattern: /background|(?:^|[-_])bg(?:[-_]|$)|surface|canvas|base-color|page-bg/i,
  },
  {
    category: "foreground",
    pattern: /foreground|(?:^|[-_])fg(?:[-_]|$)|text-color|font-color|body-color|on-surface/i,
  },
  { category: "border", pattern: /border|divider|separator|outline-color/i },
  { category: "shadow", pattern: /shadow/i },
  { category: "accent", pattern: /primary|accent|brand|interactive|link/i },
];

const COMMON_BG_VARS = [
  "--background",
  "--bg",
  "--bg-color",
  "--background-color",
  "--surface",
  "--surface-color",
  "--canvas",
  "--base",
  "--color-background",
  "--color-bg",
  "--theme-background",
  "--page-background",
  "--body-background",
  "--main-bg",
  "--card-bg",
  "--card-background",
  "--panel-bg",
] as const;

const COMMON_TEXT_VARS = [
  "--foreground",
  "--text",
  "--text-color",
  "--color",
  "--fg",
  "--fg-color",
  "--color-text",
  "--color-foreground",
  "--body-text",
  "--font-color",
  "--primary-text",
] as const;

const COMMON_BORDER_VARS = [
  "--border",
  "--border-color",
  "--divider",
  "--separator",
  "--outline",
  "--outline-color",
] as const;

// ============================================================================
// TYPES
// ============================================================================

export type VariableCategory =
  | "background"
  | "foreground"
  | "border"
  | "shadow"
  | "accent"
  | "unknown";

export interface RGB {
  r: number;
  g: number;
  b: number;
}

export interface HSL {
  h: number;
  s: number;
  l: number;
}

interface ProcessingStats {
  startTime: number;
  elementsProcessed: number;
  variablesHijacked: number;
  frameworkDetected: string | null;
  nativeDarkModeActivated: boolean;
  contrastFixesApplied: number;
  fallbackTriggered: boolean;
  path: "native" | "variables" | "semantic" | "fallback" | null;
}

// ============================================================================
// STATE
// ============================================================================

/** Contrast-fixed elements — clearable Set (not WeakSet-only) for complete reset */
const contrastFixedElements = new Set<HTMLElement>();

let mutationObserver: MutationObserver | null = null;
let backgroundCache = new WeakMap<HTMLElement, string>();
let stats: ProcessingStats | null = null;
let detectedFramework: FrameworkInfo | null = null;
/** Active apply generation — ignore stale rAF after reset */
let applyGeneration = 0;
let contrastRafId: number | null = null;

// ============================================================================
// HSL HELPERS (honest HSL — not LCH; same spirit as walker)
// ============================================================================

export function rgbToHsl(r: number, g: number, b: number): HSL {
  r /= 255;
  g /= 255;
  b /= 255;

  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  let h = 0;
  let s = 0;
  const l = (max + min) / 2;

  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);

    switch (max) {
      case r:
        h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
        break;
      case g:
        h = ((b - r) / d + 2) / 6;
        break;
      case b:
        h = ((r - g) / d + 4) / 6;
        break;
    }
  }

  return { h: h * 360, s: s * 100, l: l * 100 };
}

export function hslToRgb(h: number, s: number, l: number): RGB {
  h /= 360;
  s /= 100;
  l /= 100;

  let r: number;
  let g: number;
  let b: number;

  if (s === 0) {
    r = g = b = l;
  } else {
    const hue2rgb = (p: number, q: number, t: number): number => {
      if (t < 0) t += 1;
      if (t > 1) t -= 1;
      if (t < 1 / 6) return p + (q - p) * 6 * t;
      if (t < 1 / 2) return q;
      if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
      return p;
    };

    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;

    r = hue2rgb(p, q, h + 1 / 3);
    g = hue2rgb(p, q, h);
    b = hue2rgb(p, q, h - 1 / 3);
  }

  return {
    r: Math.round(r * 255),
    g: Math.round(g * 255),
    b: Math.round(b * 255),
  };
}

function formatRgb(rgb: RGB): string {
  return `rgb(${rgb.r}, ${rgb.g}, ${rgb.b})`;
}

// ============================================================================
// PURE: VARIABLE CATEGORIZE + REMAP (exported for tests)
// ============================================================================

/**
 * Classify a CSS custom property name by semantic naming patterns.
 */
export function categorizeVariableName(name: string): VariableCategory {
  const bare = name.startsWith("--") ? name.slice(2) : name;
  for (const { category, pattern } of VARIABLE_PATTERNS) {
    if (pattern.test(bare) || pattern.test(name)) {
      return category;
    }
  }
  return "unknown";
}

/**
 * Remap a single color string for a variable category using HSL lightness.
 *
 * Not LCH — HSL only (same practical intent as design-spec "lower L / raise L").
 * Preserves relative differences: pure white and light-gray map to different darks
 * (never collapse all backgrounds to a single #121212).
 *
 * Returns null when no transform applies or the value is unparseable / transparent.
 */
export function remapVariableColor(value: string, category: VariableCategory): string | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("var(") || trimmed.includes("url(")) {
    return null;
  }

  // Shadows may contain rgba(...) tokens — dim opacity, keep structure when possible
  if (category === "shadow") {
    if (!/rgba?\s*\(/i.test(trimmed) && !trimmed.startsWith("#")) {
      return null;
    }
    if (/rgba\s*\(/i.test(trimmed)) {
      return trimmed.replace(
        /rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([\d.]+)\s*\)/gi,
        (_m, r, g, b, a) => {
          const alpha = Math.min(0.45, parseFloat(a) * 0.55);
          return `rgba(0, 0, 0, ${alpha.toFixed(3)})`;
        }
      );
    }
    const rgb = parseRgbFast(trimmed);
    if (!rgb) return null;
    return "rgba(0, 0, 0, 0.35)";
  }

  if (isTransparentFast(trimmed)) {
    return null;
  }

  const rgb = parseRgbFast(trimmed);
  if (!rgb) {
    return null;
  }

  const hsl = rgbToHsl(rgb.r, rgb.g, rgb.b);

  switch (category) {
    case "background": {
      // Light surfaces → dark band while preserving relative elevation.
      // Linear map L∈(45,100] → L∈[38,8] so pure white and light-gray stay distinct
      // (never collapse every bg token to a single Material #121212).
      if (hsl.l <= 45) {
        return null; // already dark enough
      }
      const t = (hsl.l - 45) / 55; // 0 at L=45, 1 at L=100
      hsl.l = 38 - t * 30; // → 38 … 8
      // Soften extreme saturation on near-white neutrals
      if (hsl.s < 8) hsl.s = 0;
      return formatRgb(hslToRgb(hsl.h, hsl.s, hsl.l));
    }
    case "foreground": {
      // Dark text → light; already light text left alone
      if (hsl.l >= 55) {
        return null;
      }
      hsl.l = 100 - hsl.l;
      if (hsl.l > 92) hsl.l = 88;
      if (hsl.l < 62) hsl.l = 62;
      return formatRgb(hslToRgb(hsl.h, hsl.s, hsl.l));
    }
    case "border": {
      // Light borders → dark gray band; very dark borders → slight lift for visibility
      if (hsl.l > 50) {
        hsl.l = Math.max(18, Math.min(40, 100 - hsl.l));
        hsl.s = Math.min(hsl.s, 15);
        return formatRgb(hslToRgb(hsl.h, hsl.s, hsl.l));
      }
      if (hsl.l < 12) {
        hsl.l = 28;
        return formatRgb(hslToRgb(hsl.h, Math.min(hsl.s, 12), hsl.l));
      }
      return null;
    }
    case "accent": {
      // Preserve hue; pull lightness into a readable band on dark surfaces
      if (hsl.l < 35) {
        hsl.l = 55;
        return formatRgb(hslToRgb(hsl.h, hsl.s, hsl.l));
      }
      if (hsl.l > 78) {
        hsl.l = 62;
        return formatRgb(hslToRgb(hsl.h, hsl.s, hsl.l));
      }
      return null;
    }
    case "unknown":
    default:
      return null;
  }
}

// ============================================================================
// UTILITIES
// ============================================================================

function isOverBudget(startTime: number, budget: number): boolean {
  return performance.now() - startTime > budget;
}

function lightenColor(r: number, g: number, b: number, percent: number): string {
  const newR = Math.min(255, Math.round(r * (1 + percent / 100) + (255 - r) * (percent / 100)));
  const newG = Math.min(255, Math.round(g * (1 + percent / 100) + (255 - g) * (percent / 100)));
  const newB = Math.min(255, Math.round(b * (1 + percent / 100) + (255 - b) * (percent / 100)));
  return `rgb(${newR}, ${newG}, ${newB})`;
}

function ensureStyleTag(id: string): HTMLStyleElement {
  let style = document.getElementById(id) as HTMLStyleElement | null;
  if (!style) {
    style = document.createElement("style");
    style.id = id;
    const parent = document.head || document.documentElement;
    parent.appendChild(style);
  }
  return style;
}

function removeStyleTag(id: string): void {
  const tag = document.getElementById(id);
  if (tag && tag.parentNode) {
    tag.parentNode.removeChild(tag);
  }
}

/**
 * Revert framework attrs/classes recorded by native-dark activation, then clear.
 */
function revertFrameworkActivation(): void {
  const attrs = getActivationAttrs();
  const html = document.documentElement;
  for (const entry of attrs) {
    if (entry.startsWith("class:")) {
      const cls = entry.slice(6);
      html.classList.remove(cls);
      document.body?.classList.remove(cls);
    } else {
      html.removeAttribute(entry);
    }
  }
  clearActivationAttrs();
}

function findOpaqueBackground(element: HTMLElement): string | null {
  const cached = backgroundCache.get(element);
  if (cached) return cached;

  let current: HTMLElement | null = element;
  while (current) {
    const bg = getComputedStyle(current).backgroundColor;
    if (bg && !isTransparentFast(bg)) {
      const parsed = parseRgbFast(bg);
      if (parsed) {
        backgroundCache.set(element, bg);
        return bg;
      }
    }
    current = current.parentElement;
  }
  return ELEVATION.canvas;
}

function setModeMarkers(): void {
  document.documentElement.setAttribute("data-udr-mode", "chroma-semantic");
  document.documentElement.setAttribute("udr-applied", "true");
}

// ============================================================================
// PHASE 2: CSS VARIABLE HIJACK (remap, not fixed palette dump)
// ============================================================================

/**
 * Scan root vars + limited stylesheets; inject remapped :root overrides.
 * Returns hijack count.
 */
function hijackCSSVariables(): number {
  debugSync("[Chroma v3] Phase 2: CSS variable remap");

  const overrides: string[] = [];
  const processedVars = new Set<string>();
  let hijackCount = 0;

  const tryRemap = (varName: string, value: string, forced?: VariableCategory): void => {
    if (processedVars.has(varName) || !value) return;
    const category = forced ?? categorizeVariableName(varName);
    if (category === "unknown") return;
    const remapped = remapVariableColor(value, category);
    if (!remapped) return;
    overrides.push(`${varName}: ${remapped} !important;`);
    processedVars.add(varName);
    hijackCount++;
  };

  const rootStyle = getComputedStyle(document.documentElement);

  for (const varName of COMMON_BG_VARS) {
    tryRemap(varName, rootStyle.getPropertyValue(varName).trim(), "background");
  }
  for (const varName of COMMON_TEXT_VARS) {
    tryRemap(varName, rootStyle.getPropertyValue(varName).trim(), "foreground");
  }
  for (const varName of COMMON_BORDER_VARS) {
    tryRemap(varName, rootStyle.getPropertyValue(varName).trim(), "border");
  }

  // Stylesheet pass when still sparse
  if (hijackCount < HIJACK_THRESHOLD) {
    try {
      const sheets = document.styleSheets;
      const sheetLimit = Math.min(sheets.length, 12);

      for (let i = 0; i < sheetLimit; i++) {
        try {
          const rules = sheets[i].cssRules;
          if (!rules) continue;
          const ruleLimit = Math.min(rules.length, 120);

          for (let j = 0; j < ruleLimit; j++) {
            const rule = rules[j];
            if (
              !(rule instanceof CSSStyleRule) ||
              (rule.selectorText !== ":root" && rule.selectorText !== "html")
            ) {
              continue;
            }

            const style = rule.style;
            for (let k = 0; k < style.length; k++) {
              const prop = style[k];
              if (!prop.startsWith("--") || processedVars.has(prop)) continue;
              const value = style.getPropertyValue(prop).trim();
              tryRemap(prop, value);
            }
          }
        } catch {
          // CORS stylesheet — skip
          continue;
        }
      }
    } catch (e) {
      debugSync("[Chroma v3] Error scanning stylesheets for variables:", e);
    }
  }

  if (overrides.length > 0) {
    const style = ensureStyleTag(STYLE_IDS.variableHijack);
    style.textContent = `:root {\n  ${overrides.join("\n  ")}\n}`;
    debugSync("[Chroma v3] Remapped", hijackCount, "CSS variables");
  }

  if (stats) {
    stats.variablesHijacked = hijackCount;
  }

  return hijackCount;
}

// ============================================================================
// BASE + SPECIAL (CSS-only; no slider filter duplication)
// ============================================================================

/**
 * Minimal canvas foundation when variables alone may not paint body.
 * No nuclear `* { background + color }`.
 */
function applyBaseStyles(): void {
  const style = ensureStyleTag(STYLE_IDS.baseStyles);
  style.textContent = `
    /* Chroma v3 — canvas foundation (no catch-all * bg+color) */
    html[udr-applied="true"][data-udr-mode="chroma-semantic"] {
      color-scheme: dark;
      background-color: ${ELEVATION.canvas};
      color: ${ELEVATION.text};
    }
    html[udr-applied="true"][data-udr-mode="chroma-semantic"] body {
      background-color: ${ELEVATION.canvas};
      color: ${ELEVATION.text};
    }
    html[udr-applied="true"][data-udr-mode="chroma-semantic"] a {
      color: ${ELEVATION.link};
    }
    html[udr-applied="true"][data-udr-mode="chroma-semantic"] a:visited {
      color: ${ELEVATION.linkVisited};
    }
    html[udr-applied="true"][data-udr-mode="chroma-semantic"] ::selection {
      background-color: ${ELEVATION.link};
      color: ${ELEVATION.canvas};
    }
  `;
}

/**
 * Media / form / code special handling.
 * Intentionally does NOT apply settings.brightness/contrast/sepia/grayscale —
 * those live in index applyFilterCss.
 */
function applySpecialElementStyles(): void {
  debugSync("[Chroma v3] Special / media CSS");

  const style = ensureStyleTag(STYLE_IDS.specialStyles);
  style.textContent = `
    /* Chroma v3 — special elements (no slider filter chain) */

    html[udr-applied="true"][data-udr-mode="chroma-semantic"] canvas {
      opacity: 0.95;
    }

    html[udr-applied="true"][data-udr-mode="chroma-semantic"] pre,
    html[udr-applied="true"][data-udr-mode="chroma-semantic"] code {
      background-color: #1e1e1e;
      color: #d4d4d4;
      border-color: ${ELEVATION.border};
    }

    html[udr-applied="true"][data-udr-mode="chroma-semantic"] input,
    html[udr-applied="true"][data-udr-mode="chroma-semantic"] textarea,
    html[udr-applied="true"][data-udr-mode="chroma-semantic"] select {
      background-color: ${ELEVATION.input};
      color: ${ELEVATION.text};
      border-color: #444444;
    }

    html[udr-applied="true"][data-udr-mode="chroma-semantic"] input::placeholder,
    html[udr-applied="true"][data-udr-mode="chroma-semantic"] textarea::placeholder {
      color: ${ELEVATION.textMuted};
    }

    html[udr-applied="true"][data-udr-mode="chroma-semantic"] input:focus,
    html[udr-applied="true"][data-udr-mode="chroma-semantic"] textarea:focus,
    html[udr-applied="true"][data-udr-mode="chroma-semantic"] select:focus,
    html[udr-applied="true"][data-udr-mode="chroma-semantic"] button:focus {
      outline: 2px solid ${ELEVATION.link};
      outline-offset: 2px;
    }

    html[udr-applied="true"][data-udr-mode="chroma-semantic"] ::-webkit-scrollbar {
      width: 12px;
      height: 12px;
    }
    html[udr-applied="true"][data-udr-mode="chroma-semantic"] ::-webkit-scrollbar-track {
      background: ${ELEVATION.canvas};
    }
    html[udr-applied="true"][data-udr-mode="chroma-semantic"] ::-webkit-scrollbar-thumb {
      background: ${ELEVATION.input};
      border-radius: 6px;
    }
  `;
}

// ============================================================================
// PHASE 4-ish: LIMITED SEMANTIC ELEVATION CSS (not sole color source)
// ============================================================================

/**
 * Role-based elevation bias via style tag only — no per-element Material gray walk.
 * BAN: catch-all * background + color.
 */
function applySemanticElevationCss(): void {
  debugSync("[Chroma v3] Semantic elevation CSS (bias)");

  const style = ensureStyleTag(STYLE_IDS.semanticStyles);
  style.textContent = `
    /* Chroma v3 — elevation bias for structural roles (not nuclear *) */
    html[udr-applied="true"][data-udr-mode="chroma-semantic"] main,
    html[udr-applied="true"][data-udr-mode="chroma-semantic"] article,
    html[udr-applied="true"][data-udr-mode="chroma-semantic"] [role="main"] {
      background-color: ${ELEVATION.surface};
    }

    html[udr-applied="true"][data-udr-mode="chroma-semantic"] section,
    html[udr-applied="true"][data-udr-mode="chroma-semantic"] aside,
    html[udr-applied="true"][data-udr-mode="chroma-semantic"] [class*="card"],
    html[udr-applied="true"][data-udr-mode="chroma-semantic"] [class*="panel"] {
      background-color: ${ELEVATION.card};
    }

    html[udr-applied="true"][data-udr-mode="chroma-semantic"] nav,
    html[udr-applied="true"][data-udr-mode="chroma-semantic"] header,
    html[udr-applied="true"][data-udr-mode="chroma-semantic"] [role="navigation"],
    html[udr-applied="true"][data-udr-mode="chroma-semantic"] [role="banner"] {
      background-color: ${ELEVATION.surface};
    }

    html[udr-applied="true"][data-udr-mode="chroma-semantic"] [role="dialog"],
    html[udr-applied="true"][data-udr-mode="chroma-semantic"] [aria-modal="true"],
    html[udr-applied="true"][data-udr-mode="chroma-semantic"] dialog {
      background-color: ${ELEVATION.modal};
      color: ${ELEVATION.text};
    }

    html[udr-applied="true"][data-udr-mode="chroma-semantic"] h1,
    html[udr-applied="true"][data-udr-mode="chroma-semantic"] h2,
    html[udr-applied="true"][data-udr-mode="chroma-semantic"] h3,
    html[udr-applied="true"][data-udr-mode="chroma-semantic"] h4,
    html[udr-applied="true"][data-udr-mode="chroma-semantic"] h5,
    html[udr-applied="true"][data-udr-mode="chroma-semantic"] h6 {
      color: ${ELEVATION.heading};
    }

    html[udr-applied="true"][data-udr-mode="chroma-semantic"] table,
    html[udr-applied="true"][data-udr-mode="chroma-semantic"] th,
    html[udr-applied="true"][data-udr-mode="chroma-semantic"] td {
      border-color: ${ELEVATION.border};
    }
  `;
}

// ============================================================================
// CONTRAST FIX (AA only; tracked for reset)
// ============================================================================

function validateAndFixContrast(element: HTMLElement): boolean {
  const computed = getComputedStyle(element);
  const fgColor = parseRgbFast(computed.color);
  if (!fgColor) return false;

  const bgColorStr = findOpaqueBackground(element);
  const bgColor = parseRgbFast(bgColorStr || ELEVATION.canvas);
  if (!bgColor) return false;

  const fgLuminance = getRelativeLuminance(fgColor.r, fgColor.g, fgColor.b);
  const bgLuminance = getRelativeLuminance(bgColor.r, bgColor.g, bgColor.b);
  const contrast = getContrastRatio(fgLuminance, bgLuminance);
  const requiredContrast = 4.5;

  if (contrast >= requiredContrast) {
    return false;
  }

  let lightenAmount = 10;
  let newColor = lightenColor(fgColor.r, fgColor.g, fgColor.b, lightenAmount);
  let newParsed = parseRgbFast(newColor);
  let newContrast = contrast;

  for (let i = 0; i < 5 && newContrast < requiredContrast && newParsed; i++) {
    lightenAmount += 15;
    newColor = lightenColor(fgColor.r, fgColor.g, fgColor.b, lightenAmount);
    newParsed = parseRgbFast(newColor);
    if (newParsed) {
      const newLuminance = getRelativeLuminance(newParsed.r, newParsed.g, newParsed.b);
      newContrast = getContrastRatio(newLuminance, bgLuminance);
    }
  }

  if (newParsed && newParsed.r > 242 && newParsed.g > 242 && newParsed.b > 242) {
    newColor = ELEVATION.heading;
  }

  element.style.color = newColor;
  contrastFixedElements.add(element);

  if (stats) {
    stats.contrastFixesApplied++;
  }

  return true;
}

function runContrastScan(limit: number): void {
  debugSync("[Chroma v3] Contrast scan (AA only)");
  const textSelectors = "p, span, li, a, h1, h2, h3, h4, h5, h6, td, th, label, small";
  const textElements = document.querySelectorAll(textSelectors);
  const textLimit = Math.min(textElements.length, limit);

  for (let i = 0; i < textLimit; i++) {
    const element = textElements[i] as HTMLElement;
    if (element.textContent && element.textContent.trim().length > 0) {
      validateAndFixContrast(element);
    }
  }
}

// ============================================================================
// MUTATION OBSERVER (contrast-only; budget-aware)
// ============================================================================

function setupMutationObserver(settings: Settings, generation: number): void {
  if (mutationObserver) {
    mutationObserver.disconnect();
    mutationObserver = null;
  }

  const pending: HTMLElement[] = [];
  let scheduled = false;

  const processPending = (): void => {
    scheduled = false;
    if (generation !== applyGeneration) return;

    if (stats && isOverBudget(stats.startTime, PHASE_BUDGETS.totalBudget)) {
      debugSync("[Chroma v3] Budget exceeded during MO → Photon");
      triggerFallback(settings);
      return;
    }

    const batch = pending.splice(0, 40);
    for (const el of batch) {
      if (el.isConnected && el.textContent && el.textContent.trim().length > 0) {
        validateAndFixContrast(el);
      }
    }

    if (pending.length > 0) {
      scheduled = true;
      contrastRafId = requestAnimationFrame(processPending);
    }
  };

  mutationObserver = new MutationObserver((mutations) => {
    if (generation !== applyGeneration) return;

    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        if (node instanceof HTMLElement) {
          pending.push(node);
          const children = node.children;
          const limit = Math.min(children.length, 15);
          for (let i = 0; i < limit; i++) {
            const child = children[i];
            if (child instanceof HTMLElement) {
              pending.push(child);
            }
          }
        }
      }
    }

    if (pending.length > 200) {
      pending.splice(0, pending.length - 200);
    }

    if (pending.length > 0 && !scheduled) {
      scheduled = true;
      if (typeof window.requestIdleCallback === "function") {
        window.requestIdleCallback(() => processPending(), { timeout: 100 });
      } else {
        contrastRafId = requestAnimationFrame(processPending);
      }
    }
  });

  if (document.body) {
    mutationObserver.observe(document.body, {
      childList: true,
      subtree: true,
    });
    debugSync("[Chroma v3] MutationObserver attached (contrast-only)");
  }
}

// ============================================================================
// FALLBACK
// ============================================================================

function triggerFallback(settings: Settings): void {
  debugSync("[Chroma v3] Fallback → Photon Inverter");
  if (stats) {
    stats.fallbackTriggered = true;
    stats.path = "fallback";
  }
  resetChromaSemantic();
  applyPhotonInverter(settings);
}

// ============================================================================
// PUBLIC API
// ============================================================================

/**
 * Apply Chroma-Semantic (var-first remap). Idempotent after reset.
 */
export function applyChromaSemantic(settings: Settings): void {
  const startTime = performance.now();

  debugSync("[Chroma v3] ════════════════════════════════════════════");
  debugSync("[Chroma v3] Starting Chroma-Semantic (var-first remap)");
  debugSync("[Chroma v3] ════════════════════════════════════════════");

  resetChromaSemantic();

  applyGeneration += 1;
  const generation = applyGeneration;

  stats = {
    startTime,
    elementsProcessed: 0,
    variablesHijacked: 0,
    frameworkDetected: null,
    nativeDarkModeActivated: false,
    contrastFixesApplied: 0,
    fallbackTriggered: false,
    path: null,
  };

  if (!document.body) {
    debugSync("[Chroma v3] No document.body → Photon");
    triggerFallback(settings);
    return;
  }

  // ── Phase 1: Framework / native dark ────────────────────────────────────
  detectedFramework = detectFramework();
  stats.frameworkDetected = detectedFramework.name;
  stats.nativeDarkModeActivated = detectedFramework.darkModeActivated;

  if (detectedFramework.darkModeActivated) {
    // Passive-compatible: mark applied, do NOT Material-gray paint over native dark.
    // Index may already be in passive for skipDarkSites; when force-apply path
    // reaches here, we leave the site's native theme alone.
    debugSync("[Chroma v3] Native dark activated — minimal exit (no gray paint)");
    stats.path = "native";
    setModeMarkers();
    const elapsed = performance.now() - startTime;
    debugSync("[Chroma v3] Complete (native) in", elapsed.toFixed(2), "ms");
    return;
  }

  // ── Phase 2: Variable remap ─────────────────────────────────────────────
  const hijackCount = hijackCSSVariables();

  if (isOverBudget(startTime, PHASE_BUDGETS.totalBudget)) {
    triggerFallback(settings);
    return;
  }

  // Always set markers before CSS that depends on [udr-applied]
  setModeMarkers();
  applyBaseStyles();
  applySpecialElementStyles();

  if (hijackCount >= HIJACK_THRESHOLD) {
    debugSync("[Chroma v3] Variable fast path (", hijackCount, "vars) — skip semantic CSS");
    stats.path = "variables";
    // Light contrast pass only
    if (!isOverBudget(startTime, PHASE_BUDGETS.totalBudget)) {
      runContrastScan(80);
    }
    setupMutationObserver(settings, generation);
    const elapsed = performance.now() - startTime;
    debugSync("[Chroma v3] Complete (variables) in", elapsed.toFixed(2), "ms");
    return;
  }

  // ── Phase 3–4: Limited semantic elevation CSS + contrast ────────────────
  debugSync("[Chroma v3] Sparse vars (", hijackCount, ") — semantic elevation CSS");
  stats.path = "semantic";
  applySemanticElevationCss();

  if (isOverBudget(startTime, PHASE_BUDGETS.totalBudget)) {
    triggerFallback(settings);
    return;
  }

  runContrastScan(200);
  stats.elementsProcessed = stats.contrastFixesApplied;

  if (isOverBudget(startTime, PHASE_BUDGETS.totalBudget)) {
    triggerFallback(settings);
    return;
  }

  setupMutationObserver(settings, generation);

  const elapsed = performance.now() - startTime;
  debugSync("[Chroma v3] ════════════════════════════════════════════");
  debugSync("[Chroma v3] Complete (semantic path)");
  debugSync("[Chroma v3] Time:", elapsed.toFixed(2), "ms");
  debugSync("[Chroma v3] Variables remapped:", stats.variablesHijacked);
  debugSync("[Chroma v3] Contrast fixes:", stats.contrastFixesApplied);
  debugSync("[Chroma v3] Framework:", stats.frameworkDetected ?? "none");
  debugSync("[Chroma v3] ════════════════════════════════════════════");
}

/**
 * Diagnostics for console / tests.
 */
export function getChromaDiagnostics(): object {
  const diag = {
    version: "3.0",
    url: typeof location !== "undefined" ? location.href : "",
    framework: detectedFramework,
    stats,
    styleTagsPresent: Object.fromEntries(
      Object.entries(STYLE_IDS).map(([k, id]) => [k, !!document.getElementById(id)])
    ),
    contrastFixedCount: contrastFixedElements.size,
    bodyBg:
      typeof document !== "undefined" && document.body
        ? getComputedStyle(document.body).backgroundColor
        : null,
    htmlAttrs:
      typeof document !== "undefined"
        ? {
            udrApplied: document.documentElement.getAttribute("udr-applied"),
            udrMode: document.documentElement.getAttribute("data-udr-mode"),
            dataTheme: document.documentElement.getAttribute("data-theme"),
            colorScheme: getComputedStyle(document.documentElement).colorScheme,
          }
        : null,
  };
  return diag;
}

// Console bridge (message-based for content-script isolation)
if (typeof window !== "undefined") {
  try {
    window.addEventListener("message", async (event) => {
      if (event.data?.type === "UDR_CHROMA_DIAG_REQUEST") {
        const origin = originFromUrl(location.href);
        const settings = await getSettings();
        const siteSettings = settings.perSite?.[origin];
        const diag = {
          ...getChromaDiagnostics(),
          origin,
          siteSettings,
          hasSiteOverride: !!siteSettings,
          globalSettings: {
            enabled: settings.enabled,
            mode: settings.mode,
            brightness: settings.brightness,
            contrast: settings.contrast,
            optimizerEnabled: settings.optimizerEnabled,
          },
        };
        window.postMessage({ type: "UDR_CHROMA_DIAG_RESPONSE", diag }, "*");
      }
    });
  } catch {
    // Diagnostics are non-critical
  }
}

/**
 * Complete reset: style tags, MO, contrast inlines, framework activation, color-scheme.
 * Safe if never applied.
 */
export function resetChromaSemantic(): void {
  debugSync("[Chroma v3] Resetting Chroma-Semantic");

  applyGeneration += 1;

  if (contrastRafId !== null) {
    cancelAnimationFrame(contrastRafId);
    contrastRafId = null;
  }

  if (mutationObserver) {
    mutationObserver.disconnect();
    mutationObserver = null;
  }

  for (const id of Object.values(STYLE_IDS)) {
    removeStyleTag(id);
  }

  // Clear contrast inlines tracked in Set (complete, not WeakSet-only)
  contrastFixedElements.forEach((el) => {
    try {
      el.style.removeProperty("color");
    } catch {
      /* detached / inert */
    }
  });
  contrastFixedElements.clear();

  backgroundCache = new WeakMap();

  document.getElementById(DIAG_SCRIPT_ID)?.remove();

  // color-scheme was set by base styles; clear inline if any leftover
  try {
    document.documentElement.style.removeProperty("color-scheme");
  } catch {
    /* ignore */
  }

  revertFrameworkActivation();

  stats = null;
  detectedFramework = null;

  debugSync("[Chroma v3] Reset complete");
}
