// src/utils/native-dark.ts
//
// Unified framework detection and native dark mode activation.
// Extracted from duplicated logic in perceptual-remap, oklch-cascade, chroma-semantic.
//
// Exports:
// - FRAMEWORK_PATTERNS: Shared framework detection patterns
// - FrameworkInfo: Detection result type
// - detectFramework(): Detects frameworks and native dark support
// - activateNativeDark(name: string): Attempts activation, returns success boolean
// - getActivationAttrs(): Returns attrs set by this activation (for per-algo reset)

import { parseRgbFast, getRelativeLuminance } from "./color-utils";

export interface FrameworkInfo {
  name: string;
  detected: boolean;
  hasNativeDarkMode: boolean;
  darkModeActivated: boolean;
}

export const FRAMEWORK_PATTERNS: ReadonlyArray<{
  pattern: RegExp;
  name: string;
  darkModeSelector?: string;
}> = [
  { pattern: /^--tw-/, name: "tailwind", darkModeSelector: ".dark" },
  { pattern: /^--bs-/, name: "bootstrap", darkModeSelector: '[data-bs-theme="dark"]' },
  { pattern: /^--bulma-/, name: "bulma", darkModeSelector: '[data-theme="dark"]' },
  { pattern: /^--color-|^--primer-/, name: "primer", darkModeSelector: '[data-color-mode="dark"]' },
  { pattern: /^--mdc-|^--md-/, name: "material" },
  { pattern: /^--chakra-/, name: "chakra", darkModeSelector: ".chakra-ui-dark" },
  { pattern: /^--radix-/, name: "radix" },
  { pattern: /^--shadcn-/, name: "shadcn" },
  { pattern: /^--next-/, name: "nextjs" },
];

/** Custom-property names declared in a rule's cssText, e.g. "--bs-body-bg". */
const CUSTOM_PROPERTY_NAME = /--[\w-]+(?=\s*:)/g;

let activationAttrs: Set<string> | null = null;
let restoreActivation: (() => void) | null = null;

export function getActivationAttrs(): Set<string> {
  return activationAttrs ?? new Set();
}

export function clearActivationAttrs(): void {
  activationAttrs = null;
  restoreActivation = null;
}

/**
 * Undo a successful activateNativeDark(): put every attribute and class it
 * touched back to the value the page had before, instead of deleting it
 * (a site's own data-theme="light" must survive us turning off).
 */
export function revertNativeDarkActivation(): void {
  restoreActivation?.();
  clearActivationAttrs();
}

/**
 * True when a computed `color-scheme` says the page renders dark only.
 * "light dark" / "dark light" means the page supports both and follows the
 * user's preference, so it says nothing about how it looks right now.
 */
export function isDarkOnlyColorScheme(colorScheme: string): boolean {
  const tokens = colorScheme.trim().split(/\s+/);
  return tokens.includes("dark") && !tokens.includes("light");
}

interface ActivationStrategy {
  attr?: string;
  cls?: string;
  alsoBody?: boolean;
}

/** Apply one strategy and return a function that restores the prior state. */
function applyStrategy(strategy: ActivationStrategy): () => void {
  const html = document.documentElement;
  const body = document.body;

  if (strategy.attr) {
    const attr = strategy.attr;
    const previous = html.getAttribute(attr);
    html.setAttribute(attr, "dark");
    return (): void => {
      if (previous === null) html.removeAttribute(attr);
      else html.setAttribute(attr, previous);
    };
  }

  const cls = strategy.cls as string;
  const htmlHad = html.classList.contains(cls);
  const bodyHad = body?.classList.contains(cls) ?? false;
  html.classList.add(cls);
  if (strategy.alsoBody) body?.classList.add(cls);
  return (): void => {
    if (!htmlHad) html.classList.remove(cls);
    if (strategy.alsoBody && !bodyHad) body?.classList.remove(cls);
  };
}

function activateNativeDark(fwName: string): boolean {
  const strategies: ActivationStrategy[] = [
    { attr: "data-theme" },
    { attr: "data-mode" },
    { attr: "data-color-scheme" },
    { cls: "dark" },
  ];

  if (fwName === "bootstrap") {
    strategies.unshift({ attr: "data-bs-theme" });
  }
  if (fwName === "chakra") {
    strategies.unshift({ cls: "chakra-ui-dark", alsoBody: true });
  }

  for (const strategy of strategies) {
    let restore: (() => void) | null = null;
    try {
      restore = applyStrategy(strategy);
      const bodyBg = getComputedStyle(document.body).backgroundColor;
      const rgb = parseRgbFast(bodyBg);
      if (rgb && getRelativeLuminance(rgb.r, rgb.g, rgb.b) < 0.2) {
        // Record what this activation set, and how to undo exactly that.
        activationAttrs = new Set<string>();
        if (strategy.attr) activationAttrs.add(strategy.attr);
        if (strategy.cls) activationAttrs.add(`class:${strategy.cls}`);
        restoreActivation = restore;
        return true;
      }
    } catch {
      /* ignore */
    }
    // This strategy did not darken the page: undo it before trying the next,
    // so failed attempts never stack up or clobber the site's own values.
    restore?.();
  }

  clearActivationAttrs();
  return false;
}

export function detectFramework(): FrameworkInfo {
  const info: FrameworkInfo = {
    name: "unknown",
    detected: false,
    hasNativeDarkMode: false,
    darkModeActivated: false,
  };
  const html = document.documentElement;

  // Check existing dark mode indicators first (fast path)
  for (const attr of ["data-theme", "data-mode", "data-color-scheme"]) {
    if (html.getAttribute(attr) === "dark") {
      info.hasNativeDarkMode = true;
      info.darkModeActivated = true;
      return info;
    }
  }
  const cs = getComputedStyle(html).colorScheme;
  if (isDarkOnlyColorScheme(cs)) {
    info.hasNativeDarkMode = true;
    info.darkModeActivated = true;
    return info;
  }

  // Detect framework via CSS vars or stylesheet patterns
  const rootStyle = getComputedStyle(html);
  for (const fw of FRAMEWORK_PATTERNS) {
    // Check root CSS vars
    for (const suffix of ["-bg", "-background", "-primary"]) {
      if (rootStyle.getPropertyValue(`--${fw.name}${suffix}`).trim()) {
        info.name = fw.name;
        info.detected = true;
        break;
      }
    }
    if (info.detected) break;
  }

  // Fallback: scan stylesheets for :root vars (limited scope)
  if (!info.detected) {
    try {
      const sheets = document.styleSheets;
      outer: for (let i = 0; i < Math.min(sheets.length, 5); i++) {
        try {
          const rules = sheets[i].cssRules;
          if (!rules) continue;
          for (let j = 0; j < Math.min(rules.length, 50); j++) {
            const r = rules[j];
            if (
              r instanceof CSSStyleRule &&
              (r.selectorText === ":root" || r.selectorText === "html")
            ) {
              // FRAMEWORK_PATTERNS are anchored (/^--bs-/), so test each
              // declared custom-property name, not the whole rule text
              // (":root { --bs-… }" never starts with "--").
              const varNames = r.cssText.match(CUSTOM_PROPERTY_NAME) ?? [];
              for (const fw of FRAMEWORK_PATTERNS) {
                if (varNames.some((name) => fw.pattern.test(name))) {
                  info.name = fw.name;
                  info.detected = true;
                  break outer;
                }
              }
            }
          }
        } catch {
          /* ignore */
          continue;
        }
      }
    } catch {
      /* ignore */
    }
  }

  // Check for native dark mode support via selector scanning
  if (info.detected) {
    const cfg = FRAMEWORK_PATTERNS.find((f) => f.name === info.name);
    if (cfg?.darkModeSelector) {
      try {
        const allSheets = document.styleSheets;
        for (let si = 0; si < allSheets.length; si++) {
          try {
            const sheetRules = allSheets[si].cssRules;
            if (!sheetRules) continue;
            for (let ri = 0; ri < sheetRules.length; ri++) {
              if (
                sheetRules[ri] instanceof CSSStyleRule &&
                (sheetRules[ri] as CSSStyleRule).selectorText.includes(cfg.darkModeSelector)
              ) {
                info.hasNativeDarkMode = true;
                break;
              }
            }
          } catch {
            /* ignore */
            continue;
          }
          if (info.hasNativeDarkMode) break;
        }
      } catch {
        /* ignore */
      }
    }
  }

  // Attempt activation if supported but not active
  if (info.hasNativeDarkMode && !info.darkModeActivated) {
    info.darkModeActivated = activateNativeDark(info.name);
  }

  return info;
}
