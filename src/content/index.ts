// File: src/content/index.ts
import WorkerUrl from "./optimizer-worker?worker&url";

import type { ConcreteMode, Settings } from "../types/settings";
import { DATA_ATTR_APPLIED } from "../utils/defaults";
import { getSettings, setSettings } from "../utils/storage";
import { isAlreadyDarkTheme } from "../utils/dark-detection";
import { debugSync, initDebugCache, updateDebugCache } from "../utils/logger";
import { createBlobWorkerFromUrl } from "../utils/extension-worker";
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
import {
  AUTO_SCORE_GOOD,
  AUTO_TIME_BUDGET_MS,
  AUTO_TRIAL_ORDER,
  isConcreteMode,
  scoreThemeSample,
  selectAutoWinner,
} from "../utils/theme-score";

let worker: Worker | null = null;
/** Revoke blob: URL created for the optimizer worker (Firefox content-script path). */
let workerRevoke: (() => void) | null = null;
let applied = false;
/** User-facing mode from settings (may be "auto"). */
let currentMode: Settings["mode"] | null = null;
/** Concrete engine currently live on the page (never "auto"). */
let currentConcreteMode: ConcreteMode | null = null;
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
 * Look up per-origin autoWinner for Auto mode resolution.
 */
function lookupAutoWinner(settings: Settings): ConcreteMode | null {
  try {
    const looked = lookupSiteOverride(settings.perSite, location.href);
    return isConcreteMode(looked.per.autoWinner) ? looked.per.autoWinner : null;
  } catch {
    return null;
  }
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
 * invert is driven by concrete engine (never by settings.mode === "auto").
 */
function applyFilterCss(settings: Settings, concrete?: ConcreteMode): void {
  debugSync("[UltraDark] Applying Global Filter Sliders...");
  const engine =
    concrete ??
    currentConcreteMode ??
    resolveConcreteMode(settings.mode, lookupAutoWinner(settings));
  const tag = ensureStyleTag();
  const css = buildCss({
    brightness: settings.brightness,
    contrast: settings.contrast,
    sepia: settings.sepia,
    grayscale: settings.grayscale,
    hueRotateDeg: hueRotateFromBlueShift(settings.blueShift),
    invert: engine === "photon-inverter",
  });

  tag.textContent = css;
}

/**
 * Lightweight slider / filter refresh when UltraDark is already applied.
 *
 * Used by the settings-updated fast path so dragging popup sliders updates the
 * page without re-running dark detection, framework passive exits, or full
 * algorithm teardown (which previously caused live updates to no-op until F5).
 * Does not re-run auto engine selection.
 */
function reapplySliderSettings(settings: Settings): void {
  const concrete =
    currentConcreteMode ?? resolveConcreteMode(settings.mode, lookupAutoWinner(settings));
  debugSync(
    "[UltraDark] Fast reapply of slider settings. Mode:",
    settings.mode,
    "concrete:",
    concrete
  );

  // Photon owns the full filter chain (including invert).
  if (concrete === "photon-inverter") {
    const tag = ensureStyleTag();
    tag.textContent = generatePhotonInverterCSS(settings);
  } else {
    // All non-photon modes use applyFilterCss as the single source of truth
    // for brightness/contrast/sepia/grayscale/blueShift.
    applyFilterCss(settings, concrete);
  }

  // data-udr-mode must be the CONCRETE engine for CSS selectors (chroma rules).
  document.documentElement.setAttribute("data-udr-mode", concrete);
  currentMode = settings.mode;
  currentConcreteMode = concrete;
}

/**
 * Switch engine while theme is already live: reset previous algo + apply new
 * mode CSS without cold-path dark detection, framework passive, or
 * scheduleDarkRecheck (those remain on full tick / first paint only).
 *
 * applyCss already calls resetModeArtifacts then routes the concrete engine.
 * Photon removes pre-inject; we do not re-ensure pre-inject on a live switch.
 * Explicit user modes never overwrite autoWinner.
 */
function switchMode(settings: Settings): void {
  const nextCached = lookupAutoWinner(settings);
  const nextConcrete = resolveConcreteMode(settings.mode, nextCached);
  debugSync(
    "[UltraDark] Mode switch without full tick:",
    currentMode,
    "→",
    settings.mode,
    "(concrete:",
    currentConcreteMode,
    "→",
    nextConcrete + ")"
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

  // Prefer live concrete for current; cached autoWinner for next auto resolve.
  const nextCached = isConcreteMode(per.autoWinner) ? per.autoWinner : null;
  const currentCached = currentMode === "auto" ? (currentConcreteMode ?? nextCached) : null;

  const lifecycleArgs = {
    applied,
    currentMode,
    nextMode: effective.mode,
    darkPolicyChanged,
    currentCached,
    nextCached,
  };

  // Fast path: same concrete engine already live — only refresh slider CSS.
  // Never re-runs auto selection on slider drag.
  // Skip when darkApply / skipDarkSites changed so dark detection re-runs.
  if (shouldFastReapplySliders(lifecycleArgs)) {
    reapplySliderSettings(effective);
    return;
  }

  // Mode switch: applied + policy wants theming + engine differs — no full tick.
  // Auto→Photon and Photon→Auto (with cache) use this path.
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
 * Uses currentConcreteMode (not user mode) so auto resets the real engine.
 */
function resetModeArtifacts(): void {
  const concrete =
    currentConcreteMode ?? (currentMode !== null ? resolveConcreteMode(currentMode) : null);
  if (concrete === "photon-inverter") {
    removePhotonInverter();
  } else if (concrete === "dom-walker") {
    resetDomWalker();
  } else if (concrete === "chroma-semantic") {
    resetChromaSemantic();
  }
  currentMode = null;
  currentConcreteMode = null;
}

/**
 * Apply a single concrete engine (no auto selection). Caller owns reset.
 */
function applyConcreteEngine(s: Settings, concrete: ConcreteMode): void {
  if (concrete === "photon-inverter") {
    // CRITICAL: remove pre-inject so original text colours invert correctly.
    debugSync("[UltraDark] Removing Pre-Inject styles for Photon Inverter.");
    removePreInjectCss();
    applyPhotonInverter(s);
  } else if (concrete === "chroma-semantic") {
    applyFilterCss(s, concrete);
    applyChromaSemantic(s);
  } else {
    // dom-walker (default / provisional)
    applyFilterCss(s, "dom-walker");
    applyDomWalker(s);
  }
}

/**
 * Reset only the named concrete engine (trial teardown between auto candidates).
 */
function resetConcreteEngine(concrete: ConcreteMode): void {
  if (concrete === "photon-inverter") {
    removePhotonInverter();
  } else if (concrete === "dom-walker") {
    resetDomWalker();
  } else if (concrete === "chroma-semantic") {
    resetChromaSemantic();
  }
}

/**
 * Synchronous contrast samples for auto scoring (no rAF — time budget tight).
 */
function collectThemeSamplesSync(): Array<{ fg: string; bg: string }> {
  const samples: Array<{ fg: string; bg: string }> = [];
  const MAX = 60;
  const sel = "p,span,li,a,td,th,h1,h2,h3,body,main,article,div";
  const elements = document.querySelectorAll(sel);
  const bodyBg = document.body
    ? getComputedStyle(document.body).backgroundColor
    : "rgb(255,255,255)";
  const limit = Math.min(elements.length, MAX);
  for (let i = 0; i < limit; i++) {
    const el = elements[i];
    const cs = getComputedStyle(el);
    let bg = cs.backgroundColor;
    if (bg === "rgba(0, 0, 0, 0)" || bg === "transparent" || !bg) {
      bg = bodyBg;
    }
    samples.push({ fg: cs.color, bg });
  }
  return samples;
}

/**
 * Cold auto selection: try engines in order, score, stop on good, respect budget.
 * Leaves the winning engine applied. Does not write storage (caller persists).
 */
function runAutoSelection(s: Settings): ConcreteMode {
  const start = performance.now();
  const scores: Partial<Record<ConcreteMode, number>> = {};
  let lastApplied: ConcreteMode | null = null;

  for (const candidate of AUTO_TRIAL_ORDER) {
    if (lastApplied !== null && performance.now() - start >= AUTO_TIME_BUDGET_MS) {
      debugSync(
        "[UltraDark][Auto] Time budget exceeded after",
        Math.round(performance.now() - start) + "ms; stopping trials"
      );
      break;
    }

    if (lastApplied !== null) {
      resetConcreteEngine(lastApplied);
    }

    debugSync("[UltraDark][Auto] Trying engine:", candidate);
    applyConcreteEngine(s, candidate);
    lastApplied = candidate;

    const samples = collectThemeSamplesSync();
    const score = scoreThemeSample(samples);
    scores[candidate] = score;
    debugSync("[UltraDark][Auto] Score for", candidate + ":", score);

    if (score >= AUTO_SCORE_GOOD) {
      debugSync("[UltraDark][Auto] Good enough score; stopping at", candidate);
      break;
    }
  }

  const winner = selectAutoWinner(scores);
  debugSync("[UltraDark][Auto] Winner:", winner, "scores:", JSON.stringify(scores));

  // Ensure winner is the live engine if last trial was not the winner.
  if (lastApplied !== winner) {
    if (lastApplied !== null) {
      resetConcreteEngine(lastApplied);
    }
    applyConcreteEngine(s, winner);
  }

  return winner;
}

/**
 * Persist autoWinner under the site override without wiping override knobs.
 * Only called from auto selection — never overwrites user explicit mode.
 */
async function persistAutoWinner(winner: ConcreteMode): Promise<void> {
  try {
    const currentSettings = await getSettings();
    writeSiteOverride(
      currentSettings.perSite,
      location.href,
      { autoWinner: winner },
      true // merge: keep activation/darkApply/override; set autoWinner
    );
    await setSettings(currentSettings);
    invalidateSettingsCache();
    debugSync("[UltraDark][Auto] Cached autoWinner:", winner);
  } catch (error) {
    debugSync("[UltraDark][Auto] Failed to cache autoWinner:", error);
  }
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
 *   - dom-walker, chroma-semantic:
 *     applyFilterCss() is called FIRST to apply the user's slider preferences
 *     (brightness, contrast, sepia, grayscale, blueShift) as a CSS filter on
 *     <html>. The algorithm then runs and must NOT re-apply those values.
 *
 *   - auto: use per-origin autoWinner cache, else score-and-select engines.
 *     data-udr-mode is always the CONCRETE engine (CSS selectors).
 *     Explicit user modes never overwrite autoWinner.
 */
function applyCss(s: Settings): void {
  debugSync("[UltraDark] Applying CSS with mode:", s.mode);

  resetModeArtifacts();

  let concrete: ConcreteMode;
  let shouldCacheWinner = false;

  if (s.mode === "auto") {
    const cached = lookupAutoWinner(s);
    if (cached) {
      concrete = cached;
      debugSync("[UltraDark][Auto] Using cached winner:", concrete);
      applyConcreteEngine(s, concrete);
    } else {
      concrete = runAutoSelection(s);
      shouldCacheWinner = true;
    }
  } else {
    concrete = s.mode;
    applyConcreteEngine(s, concrete);
  }

  if (isShieldActive()) {
    removeShield();
  }

  // CONCRETE engine for CSS selectors (chroma [data-udr-mode="chroma-semantic"] etc.).
  document.documentElement.setAttribute("data-udr-mode", concrete);
  currentMode = s.mode;
  currentConcreteMode = concrete;
  document.documentElement.setAttribute("udr-applied", "true");
  (document.documentElement as HTMLElement & { [DATA_ATTR_APPLIED]: string })[DATA_ATTR_APPLIED] =
    "1";
  applied = true;

  if (shouldCacheWinner) {
    void persistAutoWinner(concrete);
  }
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

/**
 * Spawn the optimizer Worker.
 *
 * Prefer blob: URL workers. Direct `new Worker(moz-extension://…)` from a
 * content script frequently fails in Firefox with an empty ErrorEvent
 * (no message, lineno 0) even when the file is web_accessible.
 */
async function spawnOptimizerWorker(): Promise<Worker | null> {
  const handle = await createBlobWorkerFromUrl(WorkerUrl);
  if (handle) {
    workerRevoke = handle.revoke;
    debugSync("[UltraDark][Optimizer] Started blob worker from", WorkerUrl);
    return handle.worker;
  }

  // Last resort: direct extension URL (works in some Chromium builds).
  try {
    debugSync("[UltraDark][Optimizer] Blob worker unavailable; trying direct URL");
    return new Worker(WorkerUrl);
  } catch (err) {
    debugSync("[UltraDark][Optimizer] Direct Worker URL failed:", err);
    return null;
  }
}

function handleOptimizerResult(
  s: Settings,
  suggestedBrightness: number,
  suggestedContrast: number
): void {
  const nextBrightness = Math.min(120, Math.max(50, Math.round(suggestedBrightness)));
  const nextContrast = Math.min(200, Math.max(50, Math.round(suggestedContrast)));

  debugSync(
    "[UltraDark][Optimizer] Picture balance:",
    nextBrightness + "% brightness,",
    nextContrast + "% contrast"
  );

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
  reapplySliderSettings(next);
  s.brightness = nextBrightness;
  s.contrast = nextContrast;
  scheduleOptimizerPersist(nextBrightness, nextContrast);
}

async function initializeOptimizerWorker(s: Settings): Promise<void> {
  if (worker) return;

  try {
    const spawned = await spawnOptimizerWorker();
    if (!spawned) {
      console.warn("[UltraDark][Optimizer] Could not start worker — picture balance skipped");
      workerInitPromise = null;
      return;
    }
    worker = spawned;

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

      handleOptimizerResult(s, suggestedBrightness, suggestedContrast);
    };

    worker.onerror = (err: ErrorEvent) => {
      console.error(
        "[UltraDark] Worker error:",
        err.message || "(no message)",
        err.filename || WorkerUrl,
        "line",
        err.lineno || 0,
        err.error || ""
      );
      // Tear down so a later settings update can retry.
      try {
        worker?.terminate();
      } catch {
        // ignore
      }
      worker = null;
      if (workerRevoke) {
        workerRevoke();
        workerRevoke = null;
      }
      workerInitPromise = null;
    };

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
    if (workerRevoke) {
      workerRevoke();
      workerRevoke = null;
    }
    worker = null;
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
  // Use concrete engine (auto may resolve to chroma).
  const modesWithInternalDarkDetection = new Set<ConcreteMode>(["chroma-semantic"]);
  if (
    shouldDetectDark &&
    currentConcreteMode !== null &&
    !modesWithInternalDarkDetection.has(currentConcreteMode)
  ) {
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
  try {
    worker?.terminate();
  } catch {
    // ignore
  }
  worker = null;
  if (workerRevoke) {
    workerRevoke();
    workerRevoke = null;
  }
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
