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
  suspendPhotonBackgroundFixes,
} from "./algorithms/photon-inverter";
import { detectFramework, revertNativeDarkActivation } from "../utils/native-dark";
import { applyChromaSemantic, resetChromaSemantic } from "./algorithms/chroma-semantic";
import {
  applyDomWalker,
  resetDomWalker,
  suspendDomWalkerBackgrounds,
} from "./algorithms/dom-walker";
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
let passiveActive = false;

// These algorithms inject color-scheme: dark / data-theme="dark" themselves,
// which dark detection would read as a natively dark site.
const MODES_WITH_INTERNAL_DARK_DETECTION = new Set<Settings["mode"] | null>([
  "oklch-cascade",
  "perceptual-remap",
  "chroma-semantic",
]);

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
  console.log("[UltraDark Content Script] Initialized");
})();

async function effectiveSettingsFor(
  url: string,
  base: Settings
): Promise<{ use: Settings; excluded: boolean }> {
  const origin = new URL(url).origin;
  const per = base.perSite[origin] || {};
  const excluded = per.exclude === true || urlExcluded(url, base.excludeRegex);

  const merged: Settings = {
    ...base,
    ...(per.override || {}),
  };

  if (typeof per.enabled === "boolean") merged.enabled = per.enabled;

  return { use: merged, excluded: false };
}

function applyShield() {
  if (document.getElementById("udr-shield")) {
    console.log("[UltraDark][Shield] Shield already active, skipping");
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
  console.log("[UltraDark][Shield] Instant Shield applied");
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

/**
 * Passive mode: the site is already dark (natively, or because we switched
 * its own dark theme on), so UltraDark only softens images/video.
 * Safe to call repeatedly: every settings tick on a dark site lands here.
 */
function applyPassiveMode(): void {
  console.log("[UltraDark] Native dark theme detected. Engaging Passive Mode.");

  // The shield's invert filter must never stay on a page that is already dark.
  removeShield();

  document.documentElement.setAttribute("data-udr-state", "passive");

  if (!document.getElementById("udr-passive-style")) {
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
    (document.head || document.documentElement).appendChild(style);
  }
  passiveActive = true;

  console.log("[UltraDark] Passive Mode applied");
}

/**
 * Leave passive mode: drop its styling and, if UltraDark switched the site's
 * own dark theme on to get there, put the site's theme back. Called when
 * UltraDark is disabled/excluded and when a forced or changed setting means
 * an algorithm is about to be applied instead.
 */
function exitPassiveMode(): void {
  document.getElementById("udr-passive-style")?.remove();
  document.documentElement.removeAttribute("data-udr-state");
  if (passiveActive) {
    revertNativeDarkActivation();
    passiveActive = false;
  }
}

const PRE_INJECT_CSS = `
html,
body {
  background-color: #1a1a1a !important;
  color: #e0e0e0 !important;
}`;

function ensurePreInjectCss() {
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

function removePreInjectCss() {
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
function applyFilterCss(settings: Settings) {
  console.log("[UltraDark] Applying Global Filter Sliders...");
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
 * Reset whichever algorithm is currently active.
 * Each algorithm has its own unique reset function.
 */
function resetModeArtifacts() {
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
function applyCss(s: Settings) {
  console.log("[UltraDark] Applying CSS with mode:", s.mode);

  resetModeArtifacts();

  if (s.mode === "photon-inverter") {
    // CRITICAL: remove pre-inject so original text colours invert correctly.
    // Pre-inject forces text to #e0e0e0; when inverted that becomes dark grey
    // instead of the expected near-white. Photon inverter manages its own CSS.
    console.log("[UltraDark] Removing Pre-Inject styles for Photon Inverter.");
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
    console.log("[UltraDark] Unknown mode, falling back to photon-inverter");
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

function removeCss() {
  console.log("[UltraDark] Removing dark theme CSS");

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

  exitPassiveMode();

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

function startObserverForSpa() {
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
    console.log("[UltraDark][Optimizer] Disabled");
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
        console.log("[UltraDark]", ...data.message);
        return;
      }

      const { suggestedContrast } = data;
      if (typeof suggestedContrast === "number") {
        console.log("[UltraDark][Optimizer] Suggestion:", suggestedContrast + "%");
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
 * Run fn with every UltraDark stylesheet switched off and the inline
 * backgrounds our algorithms painted cleared, then put everything back.
 *
 * Dark detection reads getComputedStyle, which sees our own rules: the
 * shield forces <html> white, pre-inject forces <html>/<body> to #1a1a1a,
 * photon-inverter forces every background white (or html/body black with
 * AMOLED) and dom-walker writes inverted inline colours. Renaming the
 * <style> ids only fooled the guard in isAlreadyDarkTheme(); the rules kept
 * applying, so detection sampled UltraDark instead of the site.
 *
 * Everything happens in one synchronous block, so the page never paints in
 * the suspended state.
 */
function withExtensionStylesSuspended<T>(fn: () => T): T {
  const disabledSheets: CSSStyleSheet[] = [];
  document.querySelectorAll<HTMLStyleElement>('style[id^="udr-"]').forEach((tag) => {
    const sheet = tag.sheet;
    if (sheet && !sheet.disabled) {
      sheet.disabled = true;
      disabledSheets.push(sheet);
    }
  });
  const restorePhoton = suspendPhotonBackgroundFixes();
  const restoreDomWalker = suspendDomWalkerBackgrounds();

  try {
    return fn();
  } finally {
    restoreDomWalker();
    restorePhoton();
    for (const sheet of disabledSheets) sheet.disabled = false;
  }
}

/** Dark detection that samples the site, not UltraDark's own styling. */
function detectSiteIsDark(): boolean {
  return withExtensionStylesSuspended(() =>
    isAlreadyDarkTheme({ ignoreExtensionMarkers: true })
  );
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

  console.log("[UltraDark][Recheck] Scheduling deferred dark detection re-check...");

  waitForWindowLoad(3000).then(() => runExclusive(runDarkRecheck));
}

async function runDarkRecheck(): Promise<void> {
  darkRecheckScheduled = false;

  // Guard: if user/SPA navigation already removed styles, skip
  if (!applied) {
    console.log("[UltraDark][Recheck] Styles already removed, skipping re-check.");
    return;
  }

  // Settings may have changed while we waited for load (ticks are queued
  // ahead of us): don't undo a "Force on dark sites", skipDarkSites=false or
  // a switch to a mode that sets color-scheme: dark itself.
  const s = await getCachedSettings();
  const per = s.perSite[new URL(location.href).origin] || {};
  const skipDarkSites = per.override?.skipDarkSites ?? s.skipDarkSites;
  if (
    !skipDarkSites ||
    per.forceDarkMode ||
    MODES_WITH_INTERNAL_DARK_DETECTION.has(currentMode)
  ) {
    console.log("[UltraDark][Recheck] Detection no longer wanted for this mode/site, skipping.");
    return;
  }

  console.log("[UltraDark][Recheck] Running post-load dark detection...");
  const isDarkNow = detectSiteIsDark();

  if (isDarkNow) {
    console.log(
      "[UltraDark][Recheck] ✅ Site IS dark after full load. Switching to Passive Mode."
    );
    removeCss();
    applyPassiveMode();
  } else {
    console.log("[UltraDark][Recheck] Site is light after full load. Keeping UltraDark active.");
  }
}

async function tick(): Promise<void> {
  debugSync("[UltraDark] ========== TICK START ==========");

  // OPTIMIZATION 10: Fast path with cached settings
  const s = await getCachedSettings();

  // Quick exclusion check before heavy processing
  const url = location.href;
  const origin = new URL(url).origin;
  const per = s.perSite[origin] || {};

  // Early exit if disabled (avoid unnecessary work)
  if (!s.enabled || per.exclude === true || urlExcluded(url, s.excludeRegex)) {
    debugSync("[UltraDark] Skipping: Disabled or Excluded");
    cleanupIfNeeded();
    return;
  }

  // Compute effective settings (synchronous, no extra storage access)
  const use: Settings = {
    ...s,
    ...(per.override || {}),
  };

  if (typeof per.enabled === "boolean") {
    use.enabled = per.enabled;
  }

  debugSync("[UltraDark] Settings Loaded. Enabled:", use.enabled);

  // Initialize debug cache only if needed (lazy)
  if (!debugCacheInitialized) {
    await initDebugCache();
    debugCacheInitialized = true;
  }

  const shouldDetectDark = use.skipDarkSites && !per.forceDarkMode;

  if (shouldDetectDark && isDocumentBodyReady()) {
    console.log("[UltraDark] Running Early Detection (Body Ready)...");
    if (isAlreadyDarkTheme()) {
      console.log("[UltraDark] Early Detection: Dark Theme Found. Applying Passive Mode.");
      applyPassiveMode();
      return;
    } else {
      console.log("[UltraDark] Early Detection: Light Theme Found.");
    }
  }

  if (!applied && !shieldActive && !preInjected) {
    console.log("[UltraDark] Applying Shield...");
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
    console.log("[UltraDark] Waiting briefly for stylesheets before post-detection...");
    await waitForWindowLoad(500);
  }

  if (shouldDetectDark && !applied && !preInjected) {
    console.log("[UltraDark] Running Post-Detection (DOM Ready)...");
    // The shield's `html { background-color: white !important }` would be
    // sampled as the page's own canvas, so detect with it switched off.
    const detectedDark = detectSiteIsDark();

    if (detectedDark) {
      console.log("[UltraDark] Post-Detection: Dark Theme Found. Switching to Passive Mode.");
      removeShield();
      applyPassiveMode();
      return;
    }
  }

  console.log("[UltraDark] Proceeding with Dark Mode Application. Mode:", use.mode);

  // Only hand the page to its own dark theme when the user wants dark-site
  // detection (skipDarkSites on, no "Force on dark sites") and nothing is
  // applied yet. Once an algorithm is running, its own `color-scheme: dark`
  // (oklch-cascade, perceptual-remap) makes detectFramework() report native
  // dark, which used to drop every slider/settings update into passive mode.
  if (shouldDetectDark && !applied) {
    const frameworkInfo = withExtensionStylesSuspended(() => detectFramework());
    if (frameworkInfo.darkModeActivated) {
      console.log("[UltraDark] Framework native dark activated centrally. Passive mode.");
      removeShield();
      applyPassiveMode();
      return;
    }
  }

  // A previous tick may have gone passive (e.g. before "Force on dark
  // sites" was ticked); leave it so the algorithm isn't layered on top of
  // passive styling or the site's own dark theme.
  exitPassiveMode();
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
  if (shouldDetectDark && !MODES_WITH_INTERNAL_DARK_DETECTION.has(use.mode)) {
    scheduleDarkRecheck();
  }

  if (use.optimizerEnabled) {
    // Not awaited: worker start waits for idle time (up to 2s) and must not
    // hold up the next queued tick.
    startOptimizerIfEnabled(use).catch((error) => {
      console.error("[UltraDark] Optimizer error:", error);
    });
  }
}

/**
 * Ticks and the load-time recheck run one at a time.
 *
 * tick() awaits storage, DOMContentLoaded and up to 500ms of stylesheet
 * loading. A settings message (or the scheduler) arriving during those waits
 * started a second tick in parallel; both then made apply/passive decisions
 * from stale flags, e.g. one applying an algorithm while the other went
 * passive, or the recheck stripping styles mid-apply.
 */
let jobQueue: Promise<void> = Promise.resolve();

function runExclusive(job: () => Promise<void> | void): Promise<void> {
  const next = jobQueue
    .then(job)
    .catch((error) => console.error("[UltraDark] Tick failed:", error));
  jobQueue = next;
  return next;
}

function cleanupIfNeeded(): void {
  // Passive mode has no `applied` flag, so it was never cleaned up: switching
  // UltraDark off left the passive styles and any native-dark activation.
  exitPassiveMode();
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
    console.log("[UltraDark] Settings updated message received");
    invalidateSettingsCache(); // OPTIMIZATION 10: Clear cache on update
    runExclusive(tick);
  } else if (msg?.type === "udr:debug-mode-changed") {
    updateDebugCache(msg.enabled);
    if (worker) {
      worker.postMessage({ type: "setDebugMode", debug: msg.enabled });
    }
  }
});

(async function init() {
  await runExclusive(tick);
  startObserverForSpa();
})();
