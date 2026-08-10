// File: src/content/index.ts
import WorkerUrl from "./optimizer-worker?worker&url";

import type { Settings } from "../types/settings";
import { DATA_ATTR_APPLIED } from "../utils/defaults";
import { getSettings, setSettings } from "../utils/storage";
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
import { buildCss, ensureStyleTag } from "./style-template";
import {
  waitForDocumentReady,
  waitForWindowLoad,
  isDocumentBodyReady,
} from "../utils/document-ready";
import {
  applyShield,
  removeShield,
  isShieldActive,
  ensurePreInjectCss,
  removePreInjectCss,
} from "./instant-shield";
import { isThemeableDocument, onSettingsLoadFailure, resolvePagePolicy } from "./page-policy";
import { isAlwaysApplyDark, lookupSiteOverride, writeSiteOverride } from "../utils/site-override";
import {
  resolveConcreteMode,
  shouldFastReapplySliders,
  shouldSwitchModeOnly,
} from "./theme-lifecycle";

let worker: Worker | null = null;
let applied = false;
let currentMode: Settings["mode"] | null = null;
let darkRecheckScheduled = false;
let spaObserver: MutationObserver | null = null;
/** Last applied dark-detection policy so live darkApply changes force full tick. */
let lastAlwaysApply: boolean | null = null;
let lastSkipDarkSites: boolean | null = null;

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

/**
 * Enter passive mode for native-dark sites. Always tears down optimistic
 * FOUC shield + pre-inject so the page is not left inverted.
 */
function applyPassiveMode(): void {
  debugSync("[UltraDark] Native dark theme detected. Engaging Passive Mode.");

  removeShield();
  removePreInjectCss();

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

function hueRotateFromBlueShift(blueShift: number): number {
  return Math.round((blueShift / 100) * 180);
}

/**
 * Apply the user's slider preferences as a CSS filter chain on <html>.
 *
 * This covers brightness, contrast, sepia, grayscale, and blueShift for
 * ALL modes. Non-photon algorithms intentionally do NOT re-apply these
 * values internally — this function is the single source of truth for
 * user filter preferences.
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

  // Photon owns the full filter chain (including invert). Compare concrete so
  // auto (→ walker) never hits the photon path.
  if (resolveConcreteMode(settings.mode) === "photon-inverter") {
    // Photon owns full filter chain; regenerate clean double-flip CSS only.
    const tag = ensureStyleTag();
    tag.textContent = generatePhotonInverterCSS(settings);
  } else {
    // All non-photon modes use applyFilterCss as the single source of truth
    // for brightness/contrast/sepia/grayscale/blueShift.
    applyFilterCss(settings);
  }

  // Keep user-facing mode marker in sync (e.g. auto ↔ dom-walker same engine).
  document.documentElement.setAttribute("data-udr-mode", settings.mode);
  currentMode = settings.mode;
}

/**
 * Switch engine while theme is already live: reset previous algo + apply new
 * mode CSS without cold-path dark detection, framework passive, or
 * scheduleDarkRecheck (those remain on full tick / first paint only).
 *
 * applyCss already calls resetModeArtifacts then routes the concrete engine.
 * Photon removes pre-inject; we do not re-ensure pre-inject on a live switch.
 */
function switchMode(settings: Settings): void {
  debugSync(
    "[UltraDark] Mode switch without full tick:",
    currentMode,
    "→",
    settings.mode,
    "(concrete:",
    resolveConcreteMode(settings.mode) + ")"
  );
  applyCss(settings);
}

/**
 * Abort theming for this document (plan vocabulary for gate sites).
 * Delegates to cleanupIfNeeded: full theme off when applied, FOUC shell +
 * passive chrome always stripped (idempotent).
 */
function abortThemeArtifacts(): void {
  cleanupIfNeeded();
  lastAlwaysApply = null;
  lastSkipDarkSites = null;
}

/**
 * Handle popup/options settings changes with a fast path when the theme is
 * already applied and only filter prefs (or same-mode tweaks) need refreshing.
 * Mode changes use switchMode (reset+apply) instead of full tick when dark
 * policy is unchanged and theme is already applied.
 */
async function handleSettingsUpdated(): Promise<void> {
  debugSync("[UltraDark] Handling settings-updated message");

  if (!isThemeableDocument()) {
    debugSync("[UltraDark] Settings update: non-HTML/media document — cleaning up");
    abortThemeArtifacts();
    return;
  }

  let s: Settings;
  try {
    s = await getCachedSettings();
  } catch (err) {
    // Fail-safe: main aborts when policy unknown (see onSettingsLoadFailure("main")).
    // Not unit-imported via full index.ts (worker side effects); pure helper is tested.
    if (onSettingsLoadFailure("main") === "abort") {
      debugSync("[UltraDark] Settings update: storage failed — aborting theme", err);
      abortThemeArtifacts();
    }
    return;
  }

  const { effective, per, shouldApply } = resolvePagePolicy(s, location.href);

  if (!shouldApply) {
    debugSync("[UltraDark] Settings update: disabled or excluded — cleaning up");
    abortThemeArtifacts();
    return;
  }

  const alwaysApply = isAlwaysApplyDark(per);
  const darkPolicyChanged =
    lastAlwaysApply !== null &&
    (lastAlwaysApply !== alwaysApply || lastSkipDarkSites !== effective.skipDarkSites);

  const lifecycleArgs = {
    applied,
    currentMode,
    nextMode: effective.mode,
    darkPolicyChanged,
  };

  // Fast path: same concrete engine already live — only refresh slider CSS.
  // Skip when darkApply / skipDarkSites changed so dark detection re-runs.
  // Avoids detectFramework()/passive early-return that false-positives after
  // our own color-scheme: dark injections (chroma-semantic).
  if (shouldFastReapplySliders(lifecycleArgs)) {
    reapplySliderSettings(effective);
    return;
  }

  // Mode switch: applied + policy wants theming + engine differs — no full tick.
  if (
    shouldSwitchModeOnly({
      ...lifecycleArgs,
      shouldApply,
    })
  ) {
    switchMode(effective);
    return;
  }

  // darkPolicyChanged, first apply after enable, or not yet applied → full tick
  await tick();
}

/**
 * Reset whichever algorithm is currently active.
 * Each algorithm has its own unique reset function.
 * Checklist: every style id / observer / inline each algo wrote must be cleared
 * by its reset (prep for Phase 3–5 engine rewrites).
 */
function resetModeArtifacts(): void {
  if (currentMode !== null) {
    const concrete = resolveConcreteMode(currentMode);
    if (concrete === "photon-inverter") {
      removePhotonInverter();
    } else if (concrete === "dom-walker") {
      // Phase 1–6: auto aliases dom-walker (Phase 7 replaces with scoring).
      resetDomWalker();
    } else if (concrete === "chroma-semantic") {
      resetChromaSemantic();
    }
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
 *   - dom-walker, chroma-semantic, auto:
 *     applyFilterCss() is called FIRST to apply the user's slider preferences
 *     (brightness, contrast, sepia, grayscale, blueShift) as a CSS filter on
 *     <html>. The algorithm then runs and must NOT re-apply those values.
 *
 *   - auto (Phase 1): treated as dom-walker until Phase 7 implements scoring.
 */
function applyCss(s: Settings): void {
  debugSync("[UltraDark] Applying CSS with mode:", s.mode);

  resetModeArtifacts();

  // Phase 1: auto → dom-walker (Phase 7 replaces with per-origin scoring/cache).
  const effectiveMode = s.mode === "auto" ? "dom-walker" : s.mode;

  if (effectiveMode === "photon-inverter") {
    // CRITICAL: remove pre-inject so original text colours invert correctly.
    // Pre-inject forces text to #e0e0e0; when inverted that becomes dark grey
    // instead of the expected near-white. Photon inverter manages its own CSS.
    debugSync("[UltraDark] Removing Pre-Inject styles for Photon Inverter.");
    removePreInjectCss();
    applyPhotonInverter(s);
  } else if (effectiveMode === "dom-walker") {
    applyFilterCss(s);
    applyDomWalker(s);
  } else if (effectiveMode === "chroma-semantic") {
    applyFilterCss(s);
    applyChromaSemantic(s);
  } else {
    debugSync("[UltraDark] Unknown mode, falling back to dom-walker");
    applyFilterCss(s);
    applyDomWalker(s);
  }

  if (isShieldActive()) {
    removeShield();
  }

  // Persist user-facing mode (including "auto") on the marker; engine may be walker.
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
  removeShield();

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
        suggestedBrightness?: number;
        suggestedContrast?: number;
        message?: unknown[];
      };

      if (data.type === "debug" && data.message) {
        debugSync("[UltraDark]", ...data.message);
        return;
      }

      const { suggestedBrightness, suggestedContrast } = data;
      if (typeof suggestedBrightness !== "number" || typeof suggestedContrast !== "number") {
        return;
      }

      // Clamp to slider ranges (defense in depth; pure util already clamps).
      const nextBrightness = Math.min(120, Math.max(50, Math.round(suggestedBrightness)));
      const nextContrast = Math.min(200, Math.max(50, Math.round(suggestedContrast)));

      debugSync(
        "[UltraDark][Optimizer] Picture balance:",
        nextBrightness + "% brightness,",
        nextContrast + "% contrast"
      );

      // Ignore no-op / sub-threshold nudges so we do not thrash storage.
      const briChanged = nextBrightness !== s.brightness;
      const conChanged = nextContrast !== s.contrast;
      if (!briChanged && !conChanged) {
        return;
      }

      if (!applied) {
        return;
      }

      const next: Settings = {
        ...s,
        brightness: nextBrightness,
        contrast: nextContrast,
      };
      // Keep filter CSS live without cold tick / mode teardown.
      reapplySliderSettings(next);
      s.brightness = nextBrightness;
      s.contrast = nextContrast;

      // Debounced persist: one write after a short settle (single-run analyze
      // still benefits if message storms; avoids every tiny intermediate nudge).
      scheduleOptimizerPersist(nextBrightness, nextContrast);
    };

    worker.onerror = (err) => console.error("[UltraDark] Worker error:", err);

    const result = await browser.storage.local.get("isDebugMode");
    const isDebug = result.isDebugMode === true;
    worker.postMessage({ type: "setDebugMode", debug: isDebug });

    // Deferred sampling with batched reads and reduced sample size
    const samples = await collectContrastSamples();
    if (samples.length > 0) {
      worker.postMessage({
        type: "analyze",
        samples,
        brightness: s.brightness,
        contrast: s.contrast,
      });
    }
  } catch (e) {
    console.warn("[Optimizer] Worker failed", e);
    workerInitPromise = null;
  }
}

/** Debounce storage writes from picture-balance so rapid results do not spam sync. */
let optimizerPersistTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleOptimizerPersist(brightness: number, contrast: number): void {
  if (optimizerPersistTimer !== null) {
    clearTimeout(optimizerPersistTimer);
  }
  optimizerPersistTimer = setTimeout(() => {
    optimizerPersistTimer = null;
    void persistOptimizerSliders(brightness, contrast);
  }, 400);
}

async function persistOptimizerSliders(brightness: number, contrast: number): Promise<void> {
  try {
    const currentSettings = await getSettings();
    // Dual-read legacy+canonical; if site already overrides brightness or contrast,
    // write both there; else update global sliders.
    const looked = lookupSiteOverride(currentSettings.perSite, location.href);
    const ov = looked.per?.override;
    const hasSiteSlider =
      ov !== undefined && (ov.contrast !== undefined || ov.brightness !== undefined);

    if (hasSiteSlider && looked.per) {
      writeSiteOverride(
        currentSettings.perSite,
        location.href,
        {
          ...looked.per,
          override: {
            ...(looked.per.override || {}),
            brightness,
            contrast,
          },
        },
        false
      );
    } else {
      currentSettings.brightness = brightness;
      currentSettings.contrast = contrast;
    }
    await setSettings(currentSettings);
    invalidateSettingsCache();
  } catch (error) {
    console.error("[UltraDark] Failed to update settings from optimizer:", error);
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

  // Never theme raw media / non-HTML documents (MJPEG streams, image docs, etc.).
  // early.ts already skips these; also strip any leftover shield if present.
  if (!isThemeableDocument()) {
    debugSync("[UltraDark] Skipping: non-HTML/media document");
    abortThemeArtifacts();
    return;
  }

  // OPTIMIZATION 10: Fast path with cached settings
  let s: Settings;
  try {
    s = await getCachedSettings();
  } catch (err) {
    // Fail-safe: main aborts when policy unknown (see onSettingsLoadFailure("main")).
    // Prefer tear-down over stuck dim. Pure decision tested without importing index.
    if (onSettingsLoadFailure("main") === "abort") {
      debugSync("[UltraDark] Skipping: storage unavailable — aborting FOUC shell", err);
      abortThemeArtifacts();
    }
    return;
  }

  const url = location.href;
  const { effective, per, shouldApply } = resolvePagePolicy(s, url);

  // Early exit when policy says not to theme (master off, disabled, night out of window, regex).
  // shouldApply is computed by resolvePagePolicy (hard gate + activation + exclude).
  if (!shouldApply) {
    debugSync("[UltraDark] Skipping: Disabled or Excluded");
    abortThemeArtifacts();
    return;
  }

  debugSync("[UltraDark] Settings Loaded. Enabled:", effective.enabled);

  // Initialize debug cache only if needed (lazy)
  if (!debugCacheInitialized) {
    await initDebugCache();
    debugCacheInitialized = true;
  }

  // Explicit darkApply wins over legacy forceDarkMode (see isAlwaysApplyDark).
  const alwaysApply = isAlwaysApplyDark(per);
  lastAlwaysApply = alwaysApply;
  lastSkipDarkSites = effective.skipDarkSites === true;
  const shouldDetectDark = effective.skipDarkSites && !alwaysApply;

  if (shouldDetectDark && isDocumentBodyReady()) {
    debugSync("[UltraDark] Running Early Detection (Body Ready)...");
    // Rename shield/preinject IDs so dark-detection guards don't abort
    const earlyShield = document.getElementById("udr-shield");
    const earlyPreinject = document.getElementById("udr-preinject");
    if (earlyShield) earlyShield.id = "_udr-shield-detection";
    if (earlyPreinject) earlyPreinject.id = "_udr-preinject-hidden";
    let earlyDark = false;
    try {
      earlyDark = isAlreadyDarkTheme();
    } finally {
      if (earlyShield) earlyShield.id = "udr-shield";
      if (earlyPreinject) earlyPreinject.id = "udr-preinject";
    }
    if (earlyDark) {
      debugSync("[UltraDark] Early Detection: Dark Theme Found. Applying Passive Mode.");
      // Tear down live theme first (e.g. always-apply → skip-dark re-tick)
      // so invert/filters do not remain under passive chrome.
      if (applied) {
        removeCss();
      }
      // applyPassiveMode removes shield + preinject
      applyPassiveMode();
      return;
    } else {
      debugSync("[UltraDark] Early Detection: Light Theme Found.");
    }
  }

  // Early bootstrap may already have applied shield; only inject if missing
  if (!applied && !isShieldActive()) {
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

  // Post-detect while shield/preinject may still be on DOM (rename IDs only)
  if (shouldDetectDark && !applied) {
    debugSync("[UltraDark] Running Post-Detection (DOM Ready)...");
    // Temporarily hide the shield/preinject IDs so isAlreadyDarkTheme()'s guard
    // doesn't abort. The <style> elements stay in the DOM — the inversion
    // filter keeps rendering — only getElementById("udr-shield") returns null.
    // CSS filters don't affect getComputedStyle readings, so luminance
    // sampling sees the site's real colours, not the inverted ones.
    const shield = document.getElementById("udr-shield");
    const preinject = document.getElementById("udr-preinject");
    if (shield) shield.id = "_udr-shield-detection";
    if (preinject) preinject.id = "_udr-preinject-hidden";
    let detectedDark = false;
    try {
      detectedDark = isAlreadyDarkTheme();
    } finally {
      if (shield) shield.id = "udr-shield";
      if (preinject) preinject.id = "udr-preinject";
    }

    if (detectedDark) {
      debugSync("[UltraDark] Post-Detection: Dark Theme Found. Switching to Passive Mode.");
      if (applied) {
        removeCss();
      }
      // applyPassiveMode removes shield + preinject
      applyPassiveMode();
      return;
    }
  }

  debugSync("[UltraDark] Proceeding with Dark Mode Application. Mode:", effective.mode);

  // Only hand off to passive/native dark when we have NOT already applied UltraDark.
  // Once applied, algorithms may inject color-scheme: dark / data-theme attrs that
  // would false-positive detectFramework() and skip re-apply (breaking live sliders
  // and mode switches until full page reload).
  if (!applied && shouldDetectDark) {
    const frameworkInfo = detectFramework();
    if (frameworkInfo.darkModeActivated) {
      debugSync("[UltraDark] Framework native dark activated centrally. Passive mode.");
      // applyPassiveMode removes shield + preinject
      applyPassiveMode();
      return;
    }
  }

  ensurePreInjectCss();
  applyCss(effective);

  // APPROACH B: Schedule a deferred re-check at window.onload as a safety net.
  // If the 500ms wait above wasn't enough (slow connection, large stylesheets),
  // this catches it once everything is fully loaded and gracefully transitions
  // to passive mode if the site turns out to be dark.
  //
  // SKIP for chroma-semantic — it injects color-scheme: dark / data-theme="dark"
  // as a core mechanism, which would fool isAlreadyDarkTheme() into thinking the
  // site is natively dark. It already handles native dark detection internally
  // via detectFramework() BEFORE injecting anything.
  const modesWithInternalDarkDetection = new Set(["chroma-semantic"]);
  if (shouldDetectDark && !modesWithInternalDarkDetection.has(effective.mode)) {
    scheduleDarkRecheck();
  }

  if (effective.optimizerEnabled) {
    try {
      await startOptimizerIfEnabled(effective);
    } catch (error) {
      console.error("[UltraDark] Optimizer error:", error);
    }
  }
}

function cleanupIfNeeded(): void {
  if (applied) {
    removeCss();
  }
  // Always strip FOUC shell (idempotent). removeCss already does this when
  // applied, but keep unconditional removes so abort never depends on order.
  removePreInjectCss();
  removeShield();
  // Passive chrome can exist without applied===true (early passive path).
  const passiveStyle = document.getElementById("udr-passive-style");
  if (passiveStyle) {
    passiveStyle.remove();
  }
  document.documentElement.removeAttribute("data-udr-state");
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
      abortThemeArtifacts();
    });
  } else if (msg?.type === "udr:debug-mode-changed") {
    updateDebugCache(msg.enabled);
    if (worker) {
      worker.postMessage({ type: "setDebugMode", debug: msg.enabled });
    }
  }
});

(async function init() {
  try {
    await tick();
    startObserverForSpa();
  } catch (err) {
    console.error("[UltraDark] init failed:", err);
    abortThemeArtifacts();
  }
})();
