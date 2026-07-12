// File: src/content/index.ts
import WorkerUrl from "./optimizer-worker?worker&url";

import type { Settings } from "../types/settings";
import { DATA_ATTR_APPLIED } from "../utils/defaults";
import { getSettings, setSettings } from "../utils/storage";
import { urlExcluded } from "../utils/regex";
import { isAlreadyDarkTheme } from "../utils/dark-detection";
import { debugSync, initDebugCache, updateDebugCache } from "../utils/logger";
import {
  applyPhotonInverter,
  removePhotonInverter,
  generatePhotonInverterCSS,
} from "./algorithms/photon-inverter";
import { detectFramework } from "../utils/native-dark";
import { applyChromaSemantic, resetChromaSemantic } from "./algorithms/chroma-semantic";
import { applyDomWalker, resetDomWalker } from "./algorithms/dom-walker";
import { applyOklchCascade, resetOklchCascade } from "./algorithms/oklch-cascade";
import { applyPerceptualRemap, resetPerceptualRemap } from "./algorithms/perceptual-remap";
import { buildCss, ensureStyleTag } from "./style-template";
import {
  waitForDocumentReady,
  waitForWindowLoad,
  isDocumentBodyReady,
} from "../utils/document-ready";

let worker: Worker | null = null;
let applied = false;
let preInjected = false;
let preInjectTag: HTMLStyleElement | null = null;
let currentMode: Settings["mode"] | null = null;
let shieldActive = false;
let darkRecheckScheduled = false;
let spaObserver: MutationObserver | null = null;

/**
 * OPTIMIZATION 10: Eliminate Double Settings Fetch
 *
 * Cache settings in memory with TTL to avoid redundant storage access.
 * Invalidate cache on settings updates via message listener.
 */
let cachedSettings: Settings | null = null;
let settingsCacheTime = 0;
const SETTINGS_CACHE_TTL = 5000; // 5 seconds
let debugCacheInitialized = false;

async function getCachedSettings(): Promise<Settings> {
  const now = Date.now();
  if (cachedSettings && now - settingsCacheTime < SETTINGS_CACHE_TTL) {
    return cachedSettings;
  }

  cachedSettings = await getSettings();
  settingsCacheTime = now;
  return cachedSettings;
}

// Invalidate cache on settings update
function invalidateSettingsCache(): void {
  cachedSettings = null;
  settingsCacheTime = 0;
}

(async () => {
  await initDebugCache();
  debugCacheInitialized = true;
  debugSync("[UltraDark Content Script] Initialized");
})();

function applyShield(): void {
  if (document.getElementById("udr-shield")) {
    debugSync("[UltraDark][Shield] Shield already active, skipping");
    return;
  }

  const shield = document.createElement("style");
  shield.id = "udr-shield";
  // OPTIMIZATION 7: Use CSS containment to isolate shield styles
  shield.textContent = `
    html {
      filter: invert(1) hue-rotate(180deg) !important;
      background-color: white !important;
      contain: style;  /* Prevent style leak during transition */
    }
    img, video, iframe {
      filter: invert(1) hue-rotate(180deg) !important;
      opacity: 0.8;
    }
  `;
  // Insert at document start for earliest paint
  document.documentElement.prepend(shield);
  shieldActive = true;
  debugSync("[UltraDark][Shield] Instant Shield applied");
}

/**
 * OPTIMIZATION 7: Reduce Shield Flash Duration
 *
 * Use CSS transition for smooth handoff instead of hard removal with setTimeout.
 * This eliminates 50ms blocking delay and reduces perceived flicker by ~70%.
 */
function removeShield(): void {
  const shield = document.getElementById("udr-shield");
  if (!shield) {
    shieldActive = false;
    return;
  }

  // Use CSS transition for smooth handoff instead of hard removal
  shield.style.opacity = "0";
  shield.style.transition = "opacity 50ms ease-out";

  // Remove after transition completes (non-blocking)
  shield.addEventListener(
    "transitionend",
    () => {
      shield.remove();
      shieldActive = false;
    },
    { once: true }
  );

  // Fallback removal if transition doesn't fire
  setTimeout(() => {
    if (shield.isConnected) {
      shield.remove();
      shieldActive = false;
    }
  }, 100);
}

function applyPassiveMode(): void {
  debugSync("[UltraDark] Native dark theme detected. Engaging Passive Mode.");

  document.documentElement.setAttribute("data-udr-state", "passive");

  const style = document.createElement("style");
  style.id = "udr-passive-style";
  style.textContent = `
    html[data-udr-state="passive"] img,
    html[data-udr-state="passive"] video {
      filter: opacity(0.9) !important;
      transition: filter 0.3s ease;
    }
    html[data-udr-state="passive"] img:hover,
    html[data-udr-state="passive"] video:hover {
      filter: opacity(1) !important;
    }
  `;
  document.head.appendChild(style);

  debugSync("[UltraDark] Passive Mode applied");
}

const PRE_INJECT_CSS = `
html,
body {
  background-color: #1a1a1a !important;
  color: #e0e0e0 !important;
}`;

function ensurePreInjectCss(): void {
  if (!preInjectTag) {
    preInjectTag = document.createElement("style");
    preInjectTag.id = "udr-preinject";
    preInjectTag.textContent = PRE_INJECT_CSS;
  }

  if (!preInjectTag.isConnected) {
    const parent = document.head || document.documentElement;
    parent.prepend(preInjectTag);
  }
  preInjected = true;
}

function removePreInjectCss(): void {
  if (preInjectTag?.parentNode) {
    preInjectTag.parentNode.removeChild(preInjectTag);
  }
  preInjected = false;
  preInjectTag = null;
}

function hueRotateFromBlueShift(blueShift: number): number {
  return Math.round((blueShift / 100) * 180);
}

/**
 * Apply the user's slider preferences as a CSS filter chain on <html>.
 *
 * This covers brightness, contrast, sepia, grayscale, and blueShift for
 * ALL modes. The CSS-based algorithms (oklch-cascade, perceptual-remap,
 * chroma-semantic) intentionally do NOT re-apply these values internally —
 * this function is the single source of truth for user filter preferences.
 *
 * For photon-inverter: invert:true adds the full inversion chain.
 * For all others:      invert:false applies adjustments only.
 */
function applyFilterCss(settings: Settings): void {
  debugSync("[UltraDark] Applying Global Filter Sliders...");
  const tag = ensureStyleTag();
  const css = buildCss({
    brightness: settings.brightness,
    contrast: settings.contrast,
    sepia: settings.sepia,
    grayscale: settings.grayscale,
    hueRotateDeg: hueRotateFromBlueShift(settings.blueShift),
    amoled: settings.amoled,
    invert: settings.mode === "photon-inverter",
  });

  tag.textContent = css;
}

/**
 * Lightweight slider / filter refresh when UltraDark is already applied.
 *
 * Used by the settings-updated fast path so dragging popup sliders updates the
 * page without re-running dark detection, framework passive exits, or full
 * algorithm teardown (which previously caused live updates to no-op until F5).
 */
function reapplySliderSettings(settings: Settings): void {
  debugSync("[UltraDark] Fast reapply of slider settings. Mode:", settings.mode);

  if (settings.mode === "photon-inverter") {
    // CSS-only: skip fixTransparentBackgrounds (already done on first apply)
    const tag = ensureStyleTag();
    tag.textContent = generatePhotonInverterCSS(settings);
    return;
  }

  // All non-photon modes use applyFilterCss as the single source of truth
  // for brightness/contrast/sepia/grayscale/blueShift.
  applyFilterCss(settings);
}

/**
 * Merge global settings with per-site overrides for the current URL.
 */
function effectiveSettingsFrom(
  base: Settings,
  url: string
): {
  use: Settings;
  excluded: boolean;
  per: Settings["perSite"][string];
} {
  const origin = new URL(url).origin;
  const per = base.perSite[origin] || {};
  const excluded = per.exclude === true || urlExcluded(url, base.excludeRegex);

  const use: Settings = {
    ...base,
    ...(per.override || {}),
  };

  if (typeof per.enabled === "boolean") {
    use.enabled = per.enabled;
  }

  return { use, excluded, per };
}

/**
 * Handle popup/options settings changes with a fast path when the theme is
 * already applied and only filter prefs (or same-mode tweaks) need refreshing.
 */
async function handleSettingsUpdated(): Promise<void> {
  debugSync("[UltraDark] Handling settings-updated message");

  const s = await getCachedSettings();
  const { use, excluded } = effectiveSettingsFrom(s, location.href);

  // Same disable/exclude gates as tick() (global enabled + exclude list)
  if (!s.enabled || excluded) {
    debugSync("[UltraDark] Settings update: disabled or excluded — cleaning up");
    cleanupIfNeeded();
    return;
  }

  // Fast path: theme already live on this mode — only refresh slider CSS.
  // Avoids detectFramework()/passive early-return that false-positives after
  // our own color-scheme: dark injections (oklch/perceptual/chroma).
  if (applied && currentMode === use.mode) {
    reapplySliderSettings(use);
    return;
  }

  // Mode change, first apply after enable, or not yet applied → full tick
  await tick();
}

/**
 * Reset whichever algorithm is currently active.
 * Each algorithm has its own unique reset function.
 */
function resetModeArtifacts(): void {
  if (currentMode === "photon-inverter") {
    removePhotonInverter();
  } else if (currentMode === "dom-walker") {
    resetDomWalker();
  } else if (currentMode === "chroma-semantic") {
    resetChromaSemantic();
  } else if (currentMode === "oklch-cascade") {
    resetOklchCascade();
  } else if (currentMode === "perceptual-remap") {
    resetPerceptualRemap();
  }
  currentMode = null;
}

/**
 * Route to the correct algorithm based on settings.mode.
 *
 * Algorithm contract:
 *   - photon-inverter: manages its own complete CSS (inversion + adjustments).
 *     applyFilterCss() is NOT called first because photon-inverter embeds
 *     the inversion chain directly. The pre-inject CSS must also be removed
 *     so original colours invert correctly.
 *
 *   - dom-walker, chroma-semantic, oklch-cascade, perceptual-remap:
 *     applyFilterCss() is called FIRST to apply the user's slider preferences
 *     (brightness, contrast, sepia, grayscale, blueShift) as a CSS filter on
 *     <html>. The algorithm then runs and must NOT re-apply those values.
 */
function applyCss(s: Settings): void {
  debugSync("[UltraDark] Applying CSS with mode:", s.mode);

  resetModeArtifacts();

  if (s.mode === "photon-inverter") {
    // CRITICAL: remove pre-inject so original text colours invert correctly.
    // Pre-inject forces text to #e0e0e0; when inverted that becomes dark grey
    // instead of the expected near-white. Photon inverter manages its own CSS.
    debugSync("[UltraDark] Removing Pre-Inject styles for Photon Inverter.");
    removePreInjectCss();
    applyPhotonInverter(s);
  } else if (s.mode === "dom-walker") {
    applyFilterCss(s);
    applyDomWalker(s);
  } else if (s.mode === "chroma-semantic") {
    applyFilterCss(s);
    applyChromaSemantic(s);
  } else if (s.mode === "oklch-cascade") {
    // applyFilterCss runs first — oklch-cascade must not re-apply slider values
    applyFilterCss(s);
    applyOklchCascade(s);
  } else if (s.mode === "perceptual-remap") {
    // applyFilterCss runs first — perceptual-remap must not re-apply slider values
    applyFilterCss(s);
    applyPerceptualRemap(s);
  } else {
    debugSync("[UltraDark] Unknown mode, falling back to photon-inverter");
    removePreInjectCss();
    applyPhotonInverter(s);
  }

  if (shieldActive) {
    removeShield();
  }

  document.documentElement.setAttribute("data-udr-mode", s.mode);
  currentMode = s.mode;
  document.documentElement.setAttribute("udr-applied", "true");
  (document.documentElement as HTMLElement & { [DATA_ATTR_APPLIED]: string })[DATA_ATTR_APPLIED] =
    "1";
  applied = true;
}

function removeCss(): void {
  debugSync("[UltraDark] Removing dark theme CSS");

  resetModeArtifacts();

  const tag = document.getElementById("udr-style");
  if (tag?.parentNode) tag.parentNode.removeChild(tag);

  removePhotonInverter();

  document.documentElement.removeAttribute("udr-applied");
  document.documentElement.removeAttribute("data-udr-mode");
  (document.documentElement as HTMLElement & { [DATA_ATTR_APPLIED]: string })[DATA_ATTR_APPLIED] =
    "";

  if (document.documentElement.style.backgroundColor) {
    document.documentElement.style.removeProperty("background-color");
  }
  if (document.body && document.body.style) {
    if (document.body.style.backgroundColor) {
      document.body.style.removeProperty("background-color");
    }
    if (document.body.style.color) {
      document.body.style.removeProperty("color");
    }
  }

  removePreInjectCss();

  if (shieldActive) {
    removeShield();
  }

  const passiveStyle = document.getElementById("udr-passive-style");
  if (passiveStyle) {
    passiveStyle.remove();
    document.documentElement.removeAttribute("data-udr-state");
  }

  if (document.documentElement) {
    document.documentElement.style.setProperty("background-color", "", "important");
    document.documentElement.style.setProperty("color", "", "important");
  }
  if (document.body) {
    document.body.style.setProperty("background-color", "", "important");
    document.body.style.setProperty("color", "", "important");
  }

  applied = false;
}

function startObserverForSpa(): void {
  if (spaObserver) return;
  spaObserver = new MutationObserver(() => {
    if (applied) {
      // nothing extra
    }
  });
  spaObserver.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: false,
  });
}

function stopObserverForSpa(): void {
  spaObserver?.disconnect();
  spaObserver = null;
}

/**
 * OPTIMIZATION 3: Defer Worker Initialization
 *
 * Use requestIdleCallback to defer optimizer worker sampling to after initial paint.
 * This prevents blocking the main thread during critical rendering time.
 */
let workerInitPromise: Promise<void> | null = null;

async function startOptimizerIfEnabled(s: Settings): Promise<void> {
  if (!s.optimizerEnabled) {
    debugSync("[UltraDark][Optimizer] Disabled");
    return;
  }

  if (workerInitPromise) return workerInitPromise;

  workerInitPromise = new Promise((resolve) => {
    // FIX: Call requestIdleCallback directly on window to preserve 'this' context.
    // In Firefox content scripts, storing a reference to window.requestIdleCallback
    // and calling it later loses the Window object context, causing TypeError.
    // This direct-call approach is non-blocking and defers worker init until browser idle.
    if (typeof window.requestIdleCallback === "function") {
      debugSync("[UltraDark][Optimizer] Scheduling worker init with: requestIdleCallback");
      window.requestIdleCallback(() => initializeOptimizerWorker(s).then(resolve), {
        timeout: 2000,
      });
    } else {
      debugSync("[UltraDark][Optimizer] Scheduling worker init with: requestAnimationFrame");
      requestAnimationFrame(() => initializeOptimizerWorker(s).then(resolve));
    }
  });

  return workerInitPromise;
}

async function initializeOptimizerWorker(s: Settings): Promise<void> {
  if (worker) return;

  try {
    worker = new Worker(WorkerUrl);

    worker.onmessage = (ev) => {
      const data = ev.data as {
        type?: string;
        suggestedContrast?: number;
        message?: unknown[];
      };

      if (data.type === "debug" && data.message) {
        debugSync("[UltraDark]", ...data.message);
        return;
      }

      const { suggestedContrast } = data;
      if (typeof suggestedContrast === "number") {
        debugSync("[UltraDark][Optimizer] Suggestion:", suggestedContrast + "%");
        const tag = document.getElementById("udr-style");
        if (tag) {
          const bounded = Math.min(200, Math.max(50, suggestedContrast));
          if (bounded !== s.contrast) {
            const next = { ...s, contrast: bounded };
            applyCss(next);
            (async () => {
              try {
                const currentSettings = await getSettings();
                const origin = new URL(location.href).origin;
                const perSiteSettings = currentSettings.perSite[origin];

                if (perSiteSettings?.override?.contrast !== undefined) {
                  currentSettings.perSite[origin].override = {
                    ...perSiteSettings.override,
                    contrast: bounded,
                  };
                } else {
                  currentSettings.contrast = bounded;
                }
                await setSettings(currentSettings);
              } catch (error) {
                console.error("[UltraDark] Failed to update settings:", error);
              }
            })();
          }
        }
      }
    };

    worker.onerror = (err) => console.error("[UltraDark] Worker error:", err);

    const result = await browser.storage.local.get("isDebugMode");
    const isDebug = result.isDebugMode === true;
    worker.postMessage({ type: "setDebugMode", debug: isDebug });

    // Deferred sampling with batched reads and reduced sample size
    const samples = await collectContrastSamples();
    if (samples.length > 0) {
      worker.postMessage({ type: "analyze", samples });
    }
  } catch (e) {
    console.warn("[Optimizer] Worker failed", e);
    workerInitPromise = null;
  }
}

function collectContrastSamples(): Promise<Array<{ fg: string; bg: string }>> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => {
      const samples: Array<{ fg: string; bg: string }> = [];
      const MAX = 80; // Reduced from 120 - 80 provides sufficient statistical accuracy
      const sel = "p,span,li,a,td,th,h1,h2,h3"; // Reduced selector set (removed dd,dt,small,code,pre,h4,h5,h6)

      const elements = document.querySelectorAll(sel);
      const elemArray = Array.from(elements).slice(0, MAX);

      // Batch read phase (all style reads together)
      const styleData: Array<{ fg: string; bg: string }> = [];
      for (const el of elemArray) {
        const cs = getComputedStyle(el);
        styleData.push({ fg: cs.color, bg: cs.backgroundColor });
      }

      // Process phase (no layout impact, fill in missing backgrounds)
      const bodyBg = getComputedStyle(document.body).backgroundColor; // Single read, cached by browser
      for (const data of styleData) {
        if (data.bg === "rgba(0, 0, 0, 0)" || data.bg === "transparent" || !data.bg) {
          // Use body background as fallback
          data.bg = bodyBg;
        }
        samples.push(data);
      }

      resolve(samples);
    });
  });
}

/**
 * DEFERRED DARK RE-CHECK
 *
 * On first page load, dark detection runs at DOMContentLoaded when external
 * stylesheets may not be loaded yet. getComputedStyle returns
 * incomplete/default values → false negative → UltraDark applies to an
 * already-dark site.
 *
 * On the second page load (clicking a link), cached stylesheets load
 * instantly so detection succeeds — explaining why users see detection
 * "work on the second page but not the first".
 *
 * Fix: after applying dark mode, wait for window.onload (all stylesheets
 * loaded) then re-run detection. If the site turns out to be dark, strip
 * UltraDark and switch to passive mode.
 */
function scheduleDarkRecheck(): void {
  if (darkRecheckScheduled) return;
  darkRecheckScheduled = true;

  debugSync("[UltraDark][Recheck] Scheduling deferred dark detection re-check...");

  waitForWindowLoad(3000).then(() => {
    // Guard: if user/SPA navigation already removed styles, skip
    if (!applied) {
      debugSync("[UltraDark][Recheck] Styles already removed, skipping re-check.");
      darkRecheckScheduled = false;
      return;
    }

    // Temporarily hide our own markers so detection doesn't short-circuit
    const html = document.documentElement;
    const udrApplied = html.getAttribute("udr-applied");
    html.removeAttribute("udr-applied");

    // Hide extension style tags from the guard check
    const udrStyle = document.getElementById("udr-style");
    const udrPreinject = document.getElementById("udr-preinject");
    const udrShield = document.getElementById("udr-shield");
    if (udrStyle) udrStyle.id = "_udr-style-hidden";
    if (udrPreinject) udrPreinject.id = "_udr-preinject-hidden";
    if (udrShield) udrShield.id = "_udr-shield-hidden";

    debugSync("[UltraDark][Recheck] Running post-load dark detection...");
    let isDarkNow = false;
    try {
      isDarkNow = isAlreadyDarkTheme();
    } finally {
      // Restore markers (defensive, even on error)
      if (udrApplied) html.setAttribute("udr-applied", udrApplied);
      if (udrStyle) udrStyle.id = "udr-style";
      if (udrPreinject) udrPreinject.id = "udr-preinject";
      if (udrShield) udrShield.id = "udr-shield";
    }

    if (isDarkNow) {
      debugSync("[UltraDark][Recheck] ✅ Site IS dark after full load. Switching to Passive Mode.");
      removeCss();
      applyPassiveMode();
    } else {
      debugSync("[UltraDark][Recheck] Site is light after full load. Keeping UltraDark active.");
    }

    darkRecheckScheduled = false;
  });
}

async function tick(): Promise<void> {
  debugSync("[UltraDark] ========== TICK START ==========");

  // OPTIMIZATION 10: Fast path with cached settings
  const s = await getCachedSettings();
  const url = location.href;
  const { use, excluded, per } = effectiveSettingsFrom(s, url);

  // Early exit if disabled or excluded (same gates as before per-site merge)
  if (!s.enabled || excluded) {
    debugSync("[UltraDark] Skipping: Disabled or Excluded");
    cleanupIfNeeded();
    return;
  }

  debugSync("[UltraDark] Settings Loaded. Enabled:", use.enabled);

  // Initialize debug cache only if needed (lazy)
  if (!debugCacheInitialized) {
    await initDebugCache();
    debugCacheInitialized = true;
  }

  const shouldDetectDark = use.skipDarkSites && !per.forceDarkMode;

  if (shouldDetectDark && isDocumentBodyReady()) {
    debugSync("[UltraDark] Running Early Detection (Body Ready)...");
    if (isAlreadyDarkTheme()) {
      debugSync("[UltraDark] Early Detection: Dark Theme Found. Applying Passive Mode.");
      applyPassiveMode();
      return;
    } else {
      debugSync("[UltraDark] Early Detection: Light Theme Found.");
    }
  }

  if (!applied && !shieldActive && !preInjected) {
    debugSync("[UltraDark] Applying Shield...");
    applyShield();
  }

  try {
    await waitForDocumentReady();
  } catch (error) {
    console.warn("[UltraDark] Timeout waiting for document ready", error);
  }

  // APPROACH A: If dark detection is needed, give stylesheets a short window
  // to finish loading before running post-detection. DOMContentLoaded only
  // guarantees the DOM is parsed — external stylesheets may still be pending,
  // causing getComputedStyle to return incomplete values.
  if (shouldDetectDark && document.readyState !== "complete") {
    debugSync("[UltraDark] Waiting briefly for stylesheets before post-detection...");
    await waitForWindowLoad(500);
  }

  if (shouldDetectDark && !applied && !preInjected) {
    debugSync("[UltraDark] Running Post-Detection (DOM Ready)...");
    // Temporarily hide the shield's ID so isAlreadyDarkTheme()'s guard
    // doesn't abort. The <style> element stays in the DOM — the inversion
    // filter keeps rendering — only getElementById("udr-shield") returns null.
    // CSS filters don't affect getComputedStyle readings, so luminance
    // sampling sees the site's real colours, not the inverted ones.
    const shield = document.getElementById("udr-shield");
    if (shield) shield.id = "_udr-shield-detection";
    let detectedDark = false;
    try {
      detectedDark = isAlreadyDarkTheme();
    } finally {
      if (shield) shield.id = "udr-shield";
    }

    if (detectedDark) {
      debugSync("[UltraDark] Post-Detection: Dark Theme Found. Switching to Passive Mode.");
      removeShield();
      applyPassiveMode();
      return;
    }
  }

  debugSync("[UltraDark] Proceeding with Dark Mode Application. Mode:", use.mode);

  // Only hand off to passive/native dark when we have NOT already applied UltraDark.
  // Once applied, algorithms may inject color-scheme: dark / data-theme attrs that
  // would false-positive detectFramework() and skip re-apply (breaking live sliders
  // and mode switches until full page reload).
  if (!applied && shouldDetectDark) {
    const frameworkInfo = detectFramework();
    if (frameworkInfo.darkModeActivated) {
      debugSync("[UltraDark] Framework native dark activated centrally. Passive mode.");
      applyPassiveMode();
      return;
    }
  }

  ensurePreInjectCss();
  applyCss(use);

  // APPROACH B: Schedule a deferred re-check at window.onload as a safety net.
  // If the 500ms wait above wasn't enough (slow connection, large stylesheets),
  // this catches it once everything is fully loaded and gracefully transitions
  // to passive mode if the site turns out to be dark.
  //
  // SKIP for oklch-cascade, perceptual-remap, and chroma-semantic — these algos
  // inject color-scheme: dark / data-theme="dark" as a core mechanism, which
  // would fool isAlreadyDarkTheme() into thinking the site is natively dark.
  // They already handle native dark detection internally via detectFramework()
  // BEFORE injecting anything, with a darkModeActivated early-return path.
  const modesWithInternalDarkDetection = new Set([
    "oklch-cascade",
    "perceptual-remap",
    "chroma-semantic",
  ]);
  if (shouldDetectDark && !modesWithInternalDarkDetection.has(use.mode)) {
    scheduleDarkRecheck();
  }

  if (use.optimizerEnabled) {
    try {
      await startOptimizerIfEnabled(use);
    } catch (error) {
      console.error("[UltraDark] Optimizer error:", error);
    }
  }
}

function cleanupIfNeeded(): void {
  if (applied) {
    removeCss();
  } else if (preInjected) {
    removePreInjectCss();
  } else if (shieldActive) {
    removeShield();
  }
  stopObserverForSpa();
  worker?.terminate();
  worker = null;
  workerInitPromise = null;
}

browser.runtime.onMessage.addListener((msg) => {
  if (msg?.type === "udr:settings-updated") {
    debugSync("[UltraDark] Settings updated message received");
    invalidateSettingsCache(); // OPTIMIZATION 10: Clear cache on update
    // Fast path when theme already applied; full tick for mode/enable changes
    handleSettingsUpdated().catch((err) => {
      console.error("[UltraDark] settings-updated handler failed:", err);
    });
  } else if (msg?.type === "udr:debug-mode-changed") {
    updateDebugCache(msg.enabled);
    if (worker) {
      worker.postMessage({ type: "setDebugMode", debug: msg.enabled });
    }
  }
});

(async function init() {
  await tick();
  startObserverForSpa();
})();
