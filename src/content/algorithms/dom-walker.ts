// File: src/content/algorithms/dom-walker.ts

/**
 * Algorithm 2: "DOM Walker" (Quality default)
 *
 * Strategy: Bounded DOM traversal & computed-style HSL lightness transform
 * Complexity: O(n) where n is DOM nodes
 * Use Case: Standard websites, blogs, documentation where readability is key
 *
 * Contract:
 * - BG: if L > 50 invert L; FG: if L < 50 invert L; preserve H/S
 * - Transparent nodes left transparent (canvas + opaque ancestors provide backdrop)
 * - Does NOT apply brightness/contrast filters (index applyFilterCss owns those)
 * - Photon fallback only when !document.body or node/time budget exceeded
 */

import type { Settings } from "../../types/settings";
import { debugSync } from "../../utils/logger";
import { applyPhotonInverter } from "./photon-inverter";
import { parseRgbFast, isTransparentFast } from "../../utils/color-utils";

/** Style tag id for html/body dark canvas foundation */
export const WALKER_BASE_STYLE_ID = "udr-walker-base";

/** Lightness threshold (0–100). BG inverts above; FG inverts below. Mid-tones unchanged. */
export const LIGHTNESS_THRESHOLD = 50;

/** Fallback dark canvas when html/body computed bg is transparent */
const CANVAS_FALLBACK_DARK = "#121212";

/** rAF batch size for main walk */
const BATCH_SIZE = 500;

/** Soft budgets: if exceeded after a batch, degrade to Photon after full reset */
const NODE_BUDGET = 40_000;
const TIME_BUDGET_MS = 4_000;

/** Maximum number of elements queued in pendingMutations; excess is silently dropped */
const MAX_PENDING_MUTATIONS = 2000;

const processedElements = new Set<HTMLElement>();
let mutationObserver: MutationObserver | null = null;
let mutationDebounceTimer: number | null = null;
let batchRafId: number | null = null;
let interactionScrollTimer: number | null = null;
let interactionInputTimer: number | null = null;
let isUserInteracting = false;
let scrollHandler: (() => void) | null = null;
let inputHandler: (() => void) | null = null;
let pendingMutations: Element[] = [];

/** Active apply generation — ignore stale rAF callbacks after reset */
let applyGeneration = 0;

/**
 * Color conversion utilities
 */
export interface RGB {
  r: number;
  g: number;
  b: number;
}

export interface HSL {
  h: number; // 0-360
  s: number; // 0-100
  l: number; // 0-100
}

/**
 * Convert RGB to HSL
 */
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

/**
 * Convert HSL to RGB
 */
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

/**
 * Invert lightness while preserving hue and saturation.
 *
 * Mid-tone policy (threshold = LIGHTNESS_THRESHOLD, default 50):
 * - Background: invert only when L > threshold (light → dark). Dark and mid bg unchanged.
 * - Foreground: invert only when L < threshold (dark → light). Light and mid fg unchanged.
 *
 * Returns null when no transform applies (caller must not write an inline).
 */
export function invertLightness(rgb: RGB, isBackground: boolean): string | null {
  const hsl = rgbToHsl(rgb.r, rgb.g, rgb.b);

  if (isBackground) {
    if (hsl.l <= LIGHTNESS_THRESHOLD) {
      return null;
    }
    hsl.l = 100 - hsl.l;
  } else {
    if (hsl.l >= LIGHTNESS_THRESHOLD) {
      return null;
    }
    hsl.l = 100 - hsl.l;
  }

  const newRgb = hslToRgb(hsl.h, hsl.s, hsl.l);
  return `rgb(${newRgb.r}, ${newRgb.g}, ${newRgb.b})`;
}

/**
 * Compute inverted bg string for canvas base, or null if already dark.
 * Transparent → fixed dark canvas foundation.
 */
export function canvasColorForBackground(bgColor: string): string | null {
  if (isTransparentFast(bgColor)) {
    return CANVAS_FALLBACK_DARK;
  }
  const rgb = parseRgbFast(bgColor);
  if (!rgb) {
    return null;
  }
  return invertLightness(rgb, true);
}

function removeWalkerCanvasBase(): void {
  const existing = document.getElementById(WALKER_BASE_STYLE_ID);
  if (existing && existing.parentNode) {
    existing.parentNode.removeChild(existing);
  }
}

/**
 * Ensure html/body have a dark canvas when computed bg is light or transparent.
 * Uses a single style tag rather than random inlines so reset is deterministic.
 */
function ensureWalkerCanvasBase(): void {
  removeWalkerCanvasBase();

  const rules: string[] = [];

  const html = document.documentElement;
  if (html) {
    const htmlBg = getComputedStyle(html).backgroundColor;
    const htmlCanvas = canvasColorForBackground(htmlBg);
    if (htmlCanvas) {
      rules.push(`html { background-color: ${htmlCanvas} !important; }`);
    }
  }

  const body = document.body;
  if (body) {
    const bodyBg = getComputedStyle(body).backgroundColor;
    const bodyCanvas = canvasColorForBackground(bodyBg);
    if (bodyCanvas) {
      rules.push(`body { background-color: ${bodyCanvas} !important; }`);
    }
  }

  if (rules.length === 0) {
    return;
  }

  const style = document.createElement("style");
  style.id = WALKER_BASE_STYLE_ID;
  style.textContent = rules.join("\n");
  const parent = document.head || document.documentElement;
  parent.appendChild(style);
  debugSync("[DOM Walker] Canvas base installed:", rules.length, "rules");
}

interface StyleChange {
  el: HTMLElement;
  bg?: string;
  color?: string;
  borderColor?: string;
}

/**
 * Read computed styles and plan HSL transforms (no writes).
 * Transparent backgrounds are left alone — never painted with parent color.
 */
function planStyleChanges(el: HTMLElement, computed: CSSStyleDeclaration): StyleChange | null {
  const change: StyleChange = { el };
  let hasChanges = false;

  const bgColor = computed.backgroundColor;
  if (bgColor && !isTransparentFast(bgColor)) {
    const rgb = parseRgbFast(bgColor);
    if (rgb) {
      const inverted = invertLightness(rgb, true);
      if (inverted) {
        change.bg = inverted;
        hasChanges = true;
      }
    }
  }

  const textColor = computed.color;
  if (textColor && !isTransparentFast(textColor)) {
    const rgb = parseRgbFast(textColor);
    if (rgb) {
      const inverted = invertLightness(rgb, false);
      if (inverted) {
        change.color = inverted;
        hasChanges = true;
      }
    }
  }

  const borderColor = computed.borderColor;
  if (borderColor && !isTransparentFast(borderColor)) {
    const rgb = parseRgbFast(borderColor);
    if (rgb) {
      // Borders use foreground-style invert (dark borders → light)
      const inverted = invertLightness(rgb, false);
      if (inverted) {
        change.borderColor = inverted;
        hasChanges = true;
      }
    }
  }

  return hasChanges ? change : null;
}

function applyStyleChanges(changes: StyleChange[]): void {
  for (const change of changes) {
    if (change.bg) change.el.style.backgroundColor = change.bg;
    if (change.color) change.el.style.color = change.color;
    if (change.borderColor) change.el.style.borderColor = change.borderColor;
  }
}

/**
 * Process a batch of elements (mutation path)
 */
function processBatch(elements: Element[], startIndex: number, batchSize: number): number {
  const endIndex = Math.min(startIndex + batchSize, elements.length);
  let scanned = 0;

  const styleReads: Array<{ el: HTMLElement; computed: CSSStyleDeclaration }> = [];

  for (let i = startIndex; i < endIndex; i++) {
    const element = elements[i];
    if (!(element instanceof HTMLElement)) continue;
    if (processedElements.has(element)) continue;
    styleReads.push({ el: element, computed: getComputedStyle(element) });
    scanned++;
  }

  const changes: StyleChange[] = [];

  for (const { el, computed } of styleReads) {
    const planned = planStyleChanges(el, computed);
    if (planned) {
      changes.push(planned);
    }
    processedElements.add(el);
  }

  applyStyleChanges(changes);
  return scanned;
}

function clearInteractionTimers(): void {
  if (interactionScrollTimer !== null) {
    clearTimeout(interactionScrollTimer);
    interactionScrollTimer = null;
  }
  if (interactionInputTimer !== null) {
    clearTimeout(interactionInputTimer);
    interactionInputTimer = null;
  }
  isUserInteracting = false;
}

function cancelBatchRaf(): void {
  if (batchRafId !== null) {
    cancelAnimationFrame(batchRafId);
    batchRafId = null;
  }
}

/**
 * Complete reset: base style tag, processed inlines, observers, timers, queues.
 * Safe if never applied.
 */
export function resetDomWalker(): void {
  // Invalidate any in-flight rAF batches from a prior apply
  applyGeneration += 1;
  cancelBatchRaf();

  pruneDetachedElements();
  processedElements.forEach((el) => {
    el.style.backgroundColor = "";
    el.style.color = "";
    el.style.borderColor = "";
  });
  processedElements.clear();

  removeWalkerCanvasBase();

  if (mutationObserver) {
    mutationObserver.disconnect();
    mutationObserver = null;
  }

  if (mutationDebounceTimer !== null) {
    clearTimeout(mutationDebounceTimer);
    mutationDebounceTimer = null;
  }

  pendingMutations = [];
  clearInteractionTimers();

  if (scrollHandler) {
    document.removeEventListener("scroll", scrollHandler);
    scrollHandler = null;
  }
  if (inputHandler) {
    document.removeEventListener("input", inputHandler);
    inputHandler = null;
  }
}

/**
 * Apply the DOM Walker algorithm to the page
 */
export function applyDomWalker(settings: Settings): void {
  debugSync("[DOM Walker] Starting DOM traversal");

  // Safety guard: Check if document.body exists
  if (!document.body) {
    debugSync("[DOM Walker] document.body not available, falling back to Photon Inverter");
    applyPhotonInverter(settings);
    return;
  }

  resetDomWalker();

  // Canvas foundation before walk so transparent regions sit on dark backdrop
  ensureWalkerCanvasBase();

  const generation = applyGeneration;
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT, null);
  const startTime = typeof performance !== "undefined" ? performance.now() : Date.now();
  let nodesProcessed = 0;
  let fellBackToPhoton = false;

  debugSync("[DOM Walker] Starting Lazy Traversal");

  function degradeToPhoton(reason: string): void {
    if (fellBackToPhoton) return;
    fellBackToPhoton = true;
    debugSync("[DOM Walker] Budget/fallback → Photon:", reason);
    resetDomWalker();
    applyPhotonInverter(settings);
  }

  function processNextBatch(): void {
    batchRafId = null;

    // Stale after reset/mode switch
    if (generation !== applyGeneration) {
      return;
    }

    let processedCount = 0;
    let node = walker.currentNode;

    // PHASE 1: Read all computed styles (batch reads)
    const styleReads: Array<{
      node: HTMLElement;
      computed: CSSStyleDeclaration;
    }> = [];

    while (node && processedCount < BATCH_SIZE) {
      if (node instanceof HTMLElement && !processedElements.has(node)) {
        styleReads.push({
          node,
          computed: getComputedStyle(node),
        });
        processedCount++;
      }
      node = walker.nextNode() as Node | null;
    }

    // PHASE 2: Calculate new values (no DOM access)
    const changes: StyleChange[] = [];

    for (const { node: el, computed } of styleReads) {
      const planned = planStyleChanges(el, computed);
      if (planned) {
        changes.push(planned);
      }
      processedElements.add(el);
    }

    // PHASE 3: Apply all style changes in batch (single reflow)
    applyStyleChanges(changes);

    nodesProcessed += styleReads.length;

    debugSync(
      "[DOM Walker] Processed batch:",
      styleReads.length,
      "elements,",
      changes.length,
      "style changes"
    );

    // Optional budget → Photon after complete walker reset
    const elapsed =
      (typeof performance !== "undefined" ? performance.now() : Date.now()) - startTime;
    if (nodesProcessed > NODE_BUDGET || elapsed > TIME_BUDGET_MS) {
      degradeToPhoton(
        nodesProcessed > NODE_BUDGET
          ? `nodes ${nodesProcessed} > ${NODE_BUDGET}`
          : `elapsed ${Math.round(elapsed)}ms > ${TIME_BUDGET_MS}ms`
      );
      return;
    }

    // Continue if more elements remain
    if (node) {
      batchRafId = requestAnimationFrame(processNextBatch);
    } else {
      debugSync("[DOM Walker] DOM traversal complete");
      setupOptimizedMutationObserver();
    }
  }

  // Start processing
  batchRafId = requestAnimationFrame(processNextBatch);
}

/**
 * OPTIMIZATION 5: Smarter MutationObserver
 *
 * Key changes:
 * 1. Debounce rapid mutations (React reconciliation can trigger 10+ in one frame)
 * 2. Limit descendant depth (most UI components are shallow)
 * 3. Skip processing during user interaction (scroll, input)
 * 4. Use requestIdleCallback for non-urgent processing
 */
function pruneDetachedElements(): void {
  for (const el of processedElements) {
    if (!el.isConnected) {
      processedElements.delete(el);
    }
  }
}

function setupOptimizedMutationObserver(): void {
  if (mutationObserver) {
    mutationObserver.disconnect();
  }

  // Register interaction listeners (stored for later removal in resetDomWalker)
  scrollHandler = (): void => {
    isUserInteracting = true;
    if (interactionScrollTimer !== null) {
      clearTimeout(interactionScrollTimer);
    }
    interactionScrollTimer = window.setTimeout(() => {
      isUserInteracting = false;
      interactionScrollTimer = null;
    }, 150);
  };
  inputHandler = (): void => {
    isUserInteracting = true;
    if (interactionInputTimer !== null) {
      clearTimeout(interactionInputTimer);
    }
    interactionInputTimer = window.setTimeout(() => {
      isUserInteracting = false;
      interactionInputTimer = null;
    }, 100);
  };
  document.addEventListener("scroll", scrollHandler, { passive: true });
  document.addEventListener("input", inputHandler, { passive: true });

  mutationObserver = new MutationObserver((mutations) => {
    // Collect new elements with limited descendant depth
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        if (node instanceof HTMLElement) {
          if (pendingMutations.length >= MAX_PENDING_MUTATIONS) continue;
          pendingMutations.push(node);

          // Limit descendant collection to 2 levels deep (covers most UI patterns)
          const directChildren = node.children;
          for (let i = 0; i < directChildren.length && i < 20; i++) {
            const child = directChildren[i];
            if (child instanceof HTMLElement) {
              if (pendingMutations.length >= MAX_PENDING_MUTATIONS) break;
              pendingMutations.push(child);

              // Second level (grandchildren)
              const grandchildren = child.children;
              for (let j = 0; j < grandchildren.length && j < 10; j++) {
                if (pendingMutations.length >= MAX_PENDING_MUTATIONS) break;
                if (grandchildren[j] instanceof HTMLElement) {
                  pendingMutations.push(grandchildren[j] as HTMLElement);
                }
              }
            }
          }
        }
      }

      if (
        mutation.type === "attributes" &&
        mutation.target instanceof HTMLElement &&
        (mutation.attributeName === "style" || mutation.attributeName === "class")
      ) {
        // Re-process style/class changes: allow already-processed nodes to be re-queued
        // by clearing them from the processed set first so plan runs again.
        if (pendingMutations.length < MAX_PENDING_MUTATIONS) {
          processedElements.delete(mutation.target);
          pendingMutations.push(mutation.target);
        }
      }
    }

    // Debounce processing
    if (mutationDebounceTimer !== null) {
      clearTimeout(mutationDebounceTimer);
    }

    mutationDebounceTimer = window.setTimeout(
      () => {
        processPendingMutations();
      },
      isUserInteracting ? 100 : 16
    ); // Longer delay during interaction
  });

  // Safety check before attaching observer
  if (document.body) {
    mutationObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["style", "class"],
      characterData: false, // Don't observe text changes
    });

    debugSync("[DOM Walker] Optimized MutationObserver attached to body");
  } else {
    debugSync("[DOM Walker] document.body disappeared, cannot attach MutationObserver");
  }
}

function processPendingMutations(): void {
  if (pendingMutations.length === 0) return;

  const elements = pendingMutations;
  pendingMutations = [];
  mutationDebounceTimer = null;

  pruneDetachedElements(); // idle — safe to prune here

  // Deduplicate (same element might be added multiple times)
  const unique = [...new Set(elements)].filter((el) => !processedElements.has(el));

  if (unique.length === 0) return;

  debugSync("[DOM Walker] Processing", unique.length, "new elements");

  // FIX: Call requestIdleCallback directly on window to preserve 'this' context.
  // In Firefox content scripts, storing a reference to window.requestIdleCallback
  // and calling it later loses the Window object context, causing TypeError.
  // This direct-call approach is non-blocking and defers mutation processing until browser idle.
  if (typeof window.requestIdleCallback === "function") {
    debugSync("[DOM Walker] Scheduling work with: requestIdleCallback");
    window.requestIdleCallback(() => {
      processBatch(unique, 0, unique.length);
    });
  } else {
    debugSync("[DOM Walker] Scheduling work with: requestAnimationFrame");
    requestAnimationFrame(() => {
      processBatch(unique, 0, unique.length);
    });
  }
}
