// src/popup/sites.ts
// Saved Sites popup: primary UI for per-domain activation, darkApply, and knobs.
//
// Persistence rules:
// - Header "Save site settings" upserts the active tab origin.
//   details-for-active → UI; else existing entry; else globals (new create).
// - Header "Disable Site" sets activation: "disabled" for the active tab (immediate).
// - Details edits on an already-listed site auto-save (debounced + serialized).
// - Origin keys use originFromUrl → URL.origin (matches resolvePagePolicy).

import type {
  Mode,
  Settings,
  SiteActivation,
  SiteDarkApply,
  SiteOverride,
} from "../types/settings";
import { DEFAULTS, normalizeMode } from "../utils/defaults";
import { getSettings, setSettings, originFromUrl } from "../utils/storage";
import {
  deleteSiteOverride,
  isMeaningfulSiteOverride,
  lookupSiteOverride,
  originsDualMatch,
  resolveActivation,
  writeSiteOverride,
} from "../utils/site-override";

/** querySelector wrapper — sel must include # for ids (e.g. "#siteSearch"). */
const $ = (sel: string): HTMLElement => document.querySelector(sel) as HTMLElement;
const $$ = (sel: string): NodeListOf<Element> => document.querySelectorAll(sel);

function inputValue(id: string, fallback = "0"): string {
  const el = document.getElementById(id) as HTMLInputElement | null;
  return el ? el.value : fallback;
}

const ALL_MODES: Mode[] = ["photon-inverter", "dom-walker", "chroma-semantic", "auto"];

/** UI activation includes inherit ("Use global") so we do not coerce legacy stubs to always. */
type UiActivation = SiteActivation | "inherit";

interface SiteData {
  domain: string;
  favicon: string;
  /** Cached auto engine winner (site-level); display-only for Auto badge. */
  autoWinner?: string;
  settings: {
    mode: Mode;
    activation: UiActivation;
    darkApply: SiteDarkApply;
    brightness: number;
    contrast: number;
    sepia: number;
    grayscale: number;
    blueShift: number;
  };
}

let activeTabOrigin: string | null = null;
let selectedDomain: string | null = null;
let allSites: SiteData[] = [];
let filteredSites: SiteData[] = [];
let currentView: "listings" | "details" = "listings";
/** Suppress auto-save while populating detail controls. */
let suppressAutoSave = false;

/** Serialize getSettings → setSettings writes to avoid RMW races. */
let writeChain: Promise<void> = Promise.resolve();

/** Debounce timer for auto-save. */
let autoSaveTimer: ReturnType<typeof setTimeout> | null = null;
/** Origin captured when auto-save was scheduled (not re-read at fire time). */
let pendingAutoSaveOrigin: string | null = null;
const AUTO_SAVE_DEBOUNCE_MS = 200;

function enqueueWrite(fn: () => Promise<void>): Promise<void> {
  writeChain = writeChain.then(fn, fn);
  return writeChain;
}

/**
 * Prefer activeTabOrigin (canonical ported key) when the stored/list domain
 * dual-matches it so writes migrate eagerly off legacy hostname keys.
 * Uses originsDualMatch (does not equate distinct ports on the same host).
 */
function writeKeyForDomain(domain: string): string {
  if (activeTabOrigin && originsDualMatch(domain, activeTabOrigin)) {
    return activeTabOrigin;
  }
  return domain;
}

function isMode(value: string | undefined): value is Mode {
  return !!value && (ALL_MODES as string[]).includes(value);
}

function concreteModeShort(winner: string | undefined): string | null {
  switch (winner) {
    case "photon-inverter":
      return "Photon";
    case "dom-walker":
      return "Walker";
    case "chroma-semantic":
      return "Chroma";
    default:
      return null;
  }
}

function modeLabel(mode: Mode, autoWinner?: string): string {
  switch (mode) {
    case "photon-inverter":
      return "Photon";
    case "dom-walker":
      return "DOM";
    case "chroma-semantic":
      return "Chroma";
    case "auto": {
      const short = concreteModeShort(autoWinner);
      return short ? `Auto (${short})` : "Auto";
    }
    default:
      return mode;
  }
}

const MODE_BASE_TITLES: Record<string, string> = {
  "photon-inverter": "Fast — CSS double-flip failsafe",
  "dom-walker": "Quality — HSL lightness transform",
  "chroma-semantic": "Smart — semantic / CSS-variable remap",
  auto: "Auto — score engines and cache winner per site",
};

/**
 * Solid cyan on the selected mode; translucent cyan on Auto's cached winner
 * (only while Auto remains selected — disappears if the user picks an engine).
 */
function applyModeButtonStates(selectedMode: Mode, autoWinner?: string): void {
  const winner =
    selectedMode === "auto" &&
    (autoWinner === "photon-inverter" ||
      autoWinner === "dom-walker" ||
      autoWinner === "chroma-semantic")
      ? autoWinner
      : null;
  const short = concreteModeShort(winner || undefined);

  $$(".mode-btn").forEach((btn) => {
    const el = btn as HTMLElement;
    const mode = el.dataset.mode || "";
    const isActive = mode === selectedMode;
    const isResolved = winner !== null && mode === winner;

    el.classList.toggle("active", isActive);
    el.classList.toggle("auto-resolved", isResolved);

    const base = MODE_BASE_TITLES[mode] || "";
    if (mode === "auto" && selectedMode === "auto" && short) {
      el.title = `Auto — using ${short} for this site`;
    } else if (isResolved) {
      el.title = `Selected by Auto for this site — ${base}`;
    } else {
      el.title = base;
    }
  });
}

function activationFromOverride(ov: SiteOverride): UiActivation {
  return resolveActivation(ov);
}

function darkApplyFromOverride(ov: SiteOverride): SiteDarkApply {
  if (ov.darkApply === "always-apply" || ov.darkApply === "skip-dark") {
    return ov.darkApply;
  }
  if (ov.forceDarkMode === true) {
    return "always-apply";
  }
  return "skip-dark";
}

function overrideToSiteData(domain: string, ov: SiteOverride): SiteData {
  const override = ov.override || {};
  const mode = normalizeMode(typeof override.mode === "string" ? override.mode : undefined);
  return {
    domain,
    favicon: getFaviconForDomain(domain),
    autoWinner: typeof ov.autoWinner === "string" ? ov.autoWinner : undefined,
    settings: {
      mode,
      activation: activationFromOverride(ov),
      darkApply: darkApplyFromOverride(ov),
      brightness:
        typeof override.brightness === "number" ? override.brightness : DEFAULTS.brightness,
      contrast: typeof override.contrast === "number" ? override.contrast : DEFAULTS.contrast,
      sepia: typeof override.sepia === "number" ? override.sepia : DEFAULTS.sepia,
      grayscale: typeof override.grayscale === "number" ? override.grayscale : DEFAULTS.grayscale,
      blueShift: typeof override.blueShift === "number" ? override.blueShift : DEFAULTS.blueShift,
    },
  };
}

function readDetailsFromUi(): SiteData["settings"] {
  let mode: Mode = DEFAULTS.mode;
  $$(".mode-btn").forEach((btn) => {
    const btnEl = btn as HTMLElement;
    if (btnEl.classList.contains("active") && isMode(btnEl.dataset.mode)) {
      mode = btnEl.dataset.mode;
    }
  });

  const activationInput = document.querySelector(
    'input[name="siteActivation"]:checked'
  ) as HTMLInputElement | null;
  const darkInput = document.querySelector(
    'input[name="siteDarkApply"]:checked'
  ) as HTMLInputElement | null;

  const rawAct = activationInput?.value || "always";
  const activation: UiActivation =
    rawAct === "disabled" || rawAct === "night" || rawAct === "always" || rawAct === "inherit"
      ? rawAct
      : "always";
  const darkApply: SiteDarkApply =
    darkInput?.value === "always-apply" ? "always-apply" : "skip-dark";

  return {
    mode,
    activation,
    darkApply,
    brightness: Number(inputValue("brightness", "100")),
    contrast: Number(inputValue("contrast", "105")),
    sepia: Number(inputValue("sepia", "0")),
    grayscale: Number(inputValue("grayscale", "0")),
    blueShift: Number(inputValue("blueShift", "0")),
  };
}

function buildSiteOverride(settings: SiteData["settings"]): SiteOverride {
  const ov: SiteOverride = {
    darkApply: settings.darkApply,
    override: {
      mode: settings.mode,
      brightness: settings.brightness,
      contrast: settings.contrast,
      sepia: settings.sepia,
      grayscale: settings.grayscale,
      blueShift: settings.blueShift,
    },
    forceDarkMode: settings.darkApply === "always-apply",
  };

  if (settings.activation === "inherit") {
    // Use global: no activation force; clear legacy force-on/exclude
    delete ov.activation;
    ov.enabled = false;
    ov.exclude = false;
  } else {
    ov.activation = settings.activation;
    ov.exclude = settings.activation === "disabled";
    ov.enabled = settings.activation === "always";
  }

  return ov;
}

/** Notify tabs whose URL matches the mutated origin (or all tabs if origin null). */
async function notifyOriginTabs(origin: string | null): Promise<void> {
  try {
    const tabs = await browser.tabs.query({});
    for (const tab of tabs) {
      if (!tab.id || !tab.url) continue;
      if (origin) {
        try {
          if (originFromUrl(tab.url) !== origin) continue;
        } catch {
          continue;
        }
      }
      browser.tabs.sendMessage(tab.id, { type: "udr:settings-updated" }).catch(() => {});
    }
  } catch {
    // ignore
  }
}

/**
 * Persist full site patch under the canonical origin key and delete any legacy
 * hostname key (migrate-on-write so dual-read cannot shadow old knobs).
 */
async function persistSite(origin: string, patch: SiteOverride): Promise<void> {
  let writtenKey = origin;
  await enqueueWrite(async () => {
    const s = await getSettings();
    // Preserve autoWinner (site-level sibling) — UI patches must not wipe cache.
    const looked = lookupSiteOverride(s.perSite, origin);
    const next: SiteOverride =
      looked.per.autoWinner && !patch.autoWinner
        ? { ...patch, autoWinner: looked.per.autoWinner }
        : patch;
    writtenKey = writeSiteOverride(s.perSite, origin, next, false);
    await setSettings(s);
  });
  await notifyOriginTabs(writtenKey);
}

function isHttpUrl(url: string): boolean {
  return url.startsWith("http://") || url.startsWith("https://");
}

function isInternalUrl(url: string): boolean {
  return (
    url.startsWith("moz-extension://") ||
    url.startsWith("chrome-extension://") ||
    url.startsWith("about:") ||
    url.startsWith("chrome:") ||
    url.startsWith("resource:")
  );
}

async function resolveActiveOrigin(): Promise<string | null> {
  try {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    if (!tab?.url) {
      return null;
    }
    if (isInternalUrl(tab.url) || !isHttpUrl(tab.url)) {
      return null;
    }
    // Unified with resolvePagePolicy: URL.origin via originFromUrl
    return originFromUrl(tab.url);
  } catch {
    return null;
  }
}

async function init(): Promise<void> {
  activeTabOrigin = await resolveActiveOrigin();
  await loadSites();
  setupEventListeners();
  renderSiteList();
}

async function loadSites(): Promise<void> {
  try {
    const s = await getSettings();
    // No dummy seed — empty storage shows real empty state
    allSites = Object.entries(s.perSite || {}).map(([domain, ov]) =>
      overrideToSiteData(domain, ov)
    );
  } catch {
    allSites = [];
  }

  prioritizeCurrentDomain();
  filteredSites = [...allSites];
}

function getFaviconForDomain(domain: string): string {
  const faviconMap: Record<string, string> = {
    github: "🔮",
    stackoverflow: "🏷️",
    youtube: "▶️",
    reddit: "🤖",
    amazon: "📦",
    notion: "📝",
    figma: "🎨",
    google: "🔍",
    twitter: "🐦",
    linkedin: "💼",
    medium: "📰",
  };

  try {
    const host = domain
      .replace(/^https?:\/\//, "")
      .split("/")[0]
      .split(":")[0];
    const subdomain = host.split(".")[0];
    return faviconMap[subdomain] || "🌐";
  } catch {
    return "🌐";
  }
}

function prioritizeCurrentDomain(): void {
  if (!activeTabOrigin) return;

  const looked = lookupSiteOverride(
    Object.fromEntries(allSites.map((s) => [s.domain, { activation: "always" as const }])),
    activeTabOrigin
  );
  const currentIndex = allSites.findIndex(
    (site) =>
      site.domain === activeTabOrigin ||
      site.domain === looked.foundKey ||
      site.domain === looked.canonical
  );
  if (currentIndex > 0) {
    const [current] = allSites.splice(currentIndex, 1);
    allSites.unshift(current);
  }
}

function displayHost(domain: string): string {
  try {
    return new URL(domain).host;
  } catch {
    return domain.replace(/^https?:\/\//, "");
  }
}

function activationBadge(activation: UiActivation): string {
  if (activation === "disabled") {
    return '<span class="badge badge-disabled">OFF</span>';
  }
  if (activation === "night") {
    return '<span class="badge badge-night">NIGHT</span>';
  }
  if (activation === "inherit") {
    return '<span class="badge badge-mode">GLOBAL</span>';
  }
  return '<span class="badge badge-enabled">ON</span>';
}

function renderSiteList(): void {
  const siteList = $("#siteList");
  const emptyState = $("#emptyState");
  const siteDetails = $("#siteDetails");

  if (filteredSites.length === 0) {
    siteList.innerHTML = "";
    emptyState.classList.add("visible");
    if (currentView !== "details") {
      siteDetails.classList.remove("visible");
    }
    return;
  }

  emptyState.classList.remove("visible");

  siteList.innerHTML = filteredSites
    .map(
      (site) => `
    <div class="site-card${site.domain === selectedDomain ? " active" : ""}" data-domain="${escapeAttr(site.domain)}" tabindex="0" role="button" aria-label="Edit settings for ${escapeAttr(displayHost(site.domain))}">
      <span class="site-card-icon">${site.favicon}</span>
      <div class="site-card-content">
        <div class="site-card-domain">${escapeHtml(displayHost(site.domain))}</div>
        <div class="site-card-meta">
          ${activationBadge(site.settings.activation)}
          <span class="badge badge-mode">${modeLabel(site.settings.mode, site.autoWinner)}</span>
          <span>Bri: ${site.settings.brightness}%</span>
        </div>
      </div>
      <div class="site-card-badges">
      </div>
      <span class="site-card-chevron">›</span>
    </div>
  `
    )
    .join("");

  setupSiteCardListeners();
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapeAttr(text: string): string {
  return escapeHtml(text);
}

function setupSiteCardListeners(): void {
  $$(".site-card").forEach((card) => {
    card.addEventListener("click", () => {
      const domain = (card as HTMLElement).dataset.domain;
      if (domain) selectSite(domain);
    });

    card.addEventListener("keydown", (e: Event) => {
      const keyboardEvent = e as KeyboardEvent;
      if (keyboardEvent.key === "Enter" || keyboardEvent.key === " ") {
        e.preventDefault();
        const domain = (card as HTMLElement).dataset.domain;
        if (domain) selectSite(domain);
      }
    });
  });
}

function selectSite(domain: string): void {
  // Flush pending edits for previous site before switching (capture origin at schedule time)
  void flushPendingAutoSave().then(() => {
    selectSiteNow(domain);
  });
}

function selectSiteNow(domain: string): void {
  const site = allSites.find((s) => s.domain === domain);
  if (!site) return;

  selectedDomain = domain;
  suppressAutoSave = true;

  $$(".site-card").forEach((card) => {
    const cardEl = card as HTMLElement;
    if (cardEl.dataset.domain === domain) {
      cardEl.classList.add("active");
    } else {
      cardEl.classList.remove("active");
    }
  });

  const siteDetails = $("#siteDetails");
  siteDetails.classList.add("visible");
  document.body.classList.add("modal-open");

  currentView = "details";
  const backLink = $("#backLink") as HTMLAnchorElement;
  backLink.title = "Back to site list";

  $("#detailFavicon").textContent = site.favicon;
  // Display host only; identity for save/delete uses selectedDomain
  $("#detailDomain").textContent = displayHost(site.domain);
  $("#detailDomain").dataset.origin = site.domain;

  applyModeButtonStates(site.settings.mode, site.autoWinner);

  const activationRadios = document.querySelectorAll(
    'input[name="siteActivation"]'
  ) as NodeListOf<HTMLInputElement>;
  activationRadios.forEach((r) => {
    r.checked = r.value === site.settings.activation;
  });

  const darkRadios = document.querySelectorAll(
    'input[name="siteDarkApply"]'
  ) as NodeListOf<HTMLInputElement>;
  darkRadios.forEach((r) => {
    r.checked = r.value === site.settings.darkApply;
  });

  const brightness = $("#brightness") as HTMLInputElement;
  const contrast = $("#contrast") as HTMLInputElement;
  const sepia = $("#sepia") as HTMLInputElement;
  const grayscale = $("#grayscale") as HTMLInputElement;
  const blueShift = $("#blueShift") as HTMLInputElement;

  const briV = $("#briV");
  const conV = $("#conV");
  const sepV = $("#sepV");
  const gryV = $("#gryV");
  const bluV = $("#bluV");

  brightness.value = String(site.settings.brightness);
  contrast.value = String(site.settings.contrast);
  sepia.value = String(site.settings.sepia);
  grayscale.value = String(site.settings.grayscale);
  blueShift.value = String(site.settings.blueShift);

  briV.textContent = `${site.settings.brightness}%`;
  conV.textContent = `${site.settings.contrast}%`;
  sepV.textContent = `${site.settings.sepia}%`;
  gryV.textContent = `${site.settings.grayscale}%`;
  bluV.textContent = `${site.settings.blueShift}%`;

  updateSliderBackground(brightness, site.settings.brightness, 50, 120);
  updateSliderBackground(contrast, site.settings.contrast, 50, 200);
  updateSliderBackground(sepia, site.settings.sepia, 0, 100);
  updateSliderBackground(grayscale, site.settings.grayscale, 0, 100);
  updateSliderBackground(blueShift, site.settings.blueShift, 0, 100);

  // Allow auto-save after paint
  setTimeout(() => {
    suppressAutoSave = false;
  }, 0);
}

function updateSliderBackground(
  slider: HTMLInputElement,
  value: number,
  min: number,
  max: number
): void {
  const percent = ((value - min) / (max - min)) * 100;
  const accent = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim();
  const track = getComputedStyle(document.documentElement)
    .getPropertyValue("--slider-track")
    .trim();
  slider.style.background = `linear-gradient(to right, ${accent} 0%, ${accent} ${percent}%, ${track} ${percent}%, ${track} 100%)`;
}

function showSaveIndicator(message = "Saved"): void {
  const indicator = $("#saveIndicator");
  const label = indicator.querySelector("span");
  if (label) label.textContent = message;
  indicator.classList.add("visible");
  setTimeout(() => {
    indicator.classList.remove("visible");
  }, 1500);
}

let listFeedbackTimer: ReturnType<typeof setTimeout> | null = null;

/** Toast above the site list (stays on listings view). */
function showListFeedback(message: string, kind: "saved" | "disabled" = "saved"): void {
  const el = document.getElementById("listFeedback");
  if (!el) return;
  el.textContent = message;
  el.classList.toggle("list-feedback-disabled", kind === "disabled");
  el.classList.add("visible");
  if (listFeedbackTimer) clearTimeout(listFeedbackTimer);
  listFeedbackTimer = setTimeout(() => {
    el.classList.remove("visible");
    listFeedbackTimer = null;
  }, 2500);
}

/** Stay on the list, mark the card, and scroll it into view so adds are obvious. */
function showSiteInList(origin: string): void {
  // Close details so the list is visible (modal hides the list).
  currentView = "listings";
  selectedDomain = null;
  const siteDetails = $("#siteDetails");
  siteDetails.classList.remove("visible");
  document.body.classList.remove("modal-open");
  const backLink = $("#backLink") as HTMLAnchorElement;
  backLink.title = "Back to main";

  // Prefer the domain key that actually exists in the loaded list.
  const match =
    allSites.find((s) => s.domain === origin || originsDualMatch(s.domain, origin))?.domain ||
    origin;
  selectedDomain = match;
  renderSiteList();

  requestAnimationFrame(() => {
    const cards = document.querySelectorAll(".site-card");
    let card: HTMLElement | null = null;
    cards.forEach((el) => {
      if ((el as HTMLElement).dataset.domain === match) {
        card = el as HTMLElement;
      }
    });
    if (!card) return;
    card.classList.add("active", "just-added");
    card.scrollIntoView({ block: "nearest", behavior: "smooth" });
    setTimeout(() => {
      card?.classList.remove("just-added");
    }, 1300);
  });
}

function blurActiveButton(): void {
  const active = document.activeElement;
  if (active instanceof HTMLElement) {
    active.blur();
  }
}

/**
 * Debounced auto-save for details of an already-listed site.
 * Captures origin at schedule time; re-reads UI immediately before write.
 */
function scheduleAutoSaveSelectedSite(): void {
  if (suppressAutoSave || !selectedDomain) return;
  const origin = selectedDomain;
  pendingAutoSaveOrigin = origin;
  if (autoSaveTimer) clearTimeout(autoSaveTimer);
  autoSaveTimer = setTimeout(() => {
    autoSaveTimer = null;
    const captured = pendingAutoSaveOrigin;
    pendingAutoSaveOrigin = null;
    if (captured) void autoSaveSelectedSite(captured);
  }, AUTO_SAVE_DEBOUNCE_MS);
}

/** Flush any pending debounced auto-save (call before back/select navigation). */
async function flushPendingAutoSave(): Promise<void> {
  if (autoSaveTimer) {
    clearTimeout(autoSaveTimer);
    autoSaveTimer = null;
  }
  const captured = pendingAutoSaveOrigin;
  pendingAutoSaveOrigin = null;
  if (captured) {
    await autoSaveSelectedSite(captured);
  }
}

async function autoSaveSelectedSite(origin: string): Promise<void> {
  // Re-read UI right before write so last user gesture wins.
  // If user navigated away mid-edit, still save the captured origin from UI.
  const settings = readDetailsFromUi();
  // Dual-match active tab: write under canonical activeTabOrigin to migrate legacy keys
  const writeKey = writeKeyForDomain(origin);
  const site = allSites.find(
    (s) => s.domain === origin || s.domain === writeKey || originsDualMatch(s.domain, writeKey)
  );
  if (site) {
    site.settings = settings;
  }

  await persistSite(writeKey, buildSiteOverride(settings));
  await loadSites();
  filteredSites = applyFilter(inputValue("siteSearch", ""));
  renderSiteList();
  // After migrate, selectedDomain may need to follow canonical key
  if (selectedDomain && originsDualMatch(selectedDomain, writeKey)) {
    selectedDomain = writeKey;
  }
  if (selectedDomain && allSites.some((s) => s.domain === selectedDomain)) {
    $$(".site-card").forEach((card) => {
      const cardEl = card as HTMLElement;
      if (cardEl.dataset.domain === selectedDomain) {
        cardEl.classList.add("active");
      }
    });
  }
  showSaveIndicator();
}

function applyFilter(queryRaw: string): SiteData[] {
  const query = queryRaw.toLowerCase().trim();
  if (!query) return [...allSites];
  return allSites.filter((site) => site.domain.toLowerCase().includes(query));
}

function defaultSettingsFromGlobal(s: Settings): SiteData["settings"] {
  return {
    mode: s.mode,
    activation: "always",
    darkApply: "skip-dark",
    brightness: s.brightness,
    contrast: s.contrast,
    sepia: s.sepia,
    grayscale: s.grayscale,
    blueShift: s.blueShift,
  };
}

/**
 * Resolve settings for header Save on active origin:
 * 1. Details open for active site (dual-match selectedDomain ↔ origin) → UI
 * 2. Existing perSite / list entry → keep those knobs (do not clobber with globals)
 * 3. Else globals with activation always (new create)
 */
async function settingsForActiveSave(origin: string): Promise<SiteData["settings"]> {
  // Dual-match: legacy list key http://localhost vs active http://localhost:3000
  // (does not equate distinct ports, e.g. :3000 vs :5173)
  if (currentView === "details" && originsDualMatch(selectedDomain, origin)) {
    return readDetailsFromUi();
  }

  const s = await getSettings();
  // Dual-read: prefer meaningful canonical, else legacy hostname key
  const looked = lookupSiteOverride(s.perSite, origin);
  if (isMeaningfulSiteOverride(looked.per)) {
    const fromList = allSites.find(
      (site) =>
        site.domain === looked.foundKey ||
        site.domain === looked.canonical ||
        originsDualMatch(site.domain, origin)
    );
    if (fromList) {
      return { ...fromList.settings };
    }
    return overrideToSiteData(looked.canonical, looked.per).settings;
  }

  const listed = allSites.find(
    (site) => site.domain === origin || originsDualMatch(site.domain, origin)
  );
  if (listed) {
    return { ...listed.settings };
  }

  return defaultSettingsFromGlobal(s);
}

async function handleSaveSiteSettings(): Promise<void> {
  await flushPendingAutoSave();
  const origin = activeTabOrigin || (await resolveActiveOrigin());
  activeTabOrigin = origin;
  if (!origin) {
    alert("Cannot save settings for this page. Navigate to an http(s) website first.");
    return;
  }

  const settings = await settingsForActiveSave(origin);
  await persistSite(origin, buildSiteOverride(settings));
  await loadSites();
  // Clear search so the newly saved site is not filtered out of view.
  clearSiteSearchFilter();
  showSiteInList(origin);
  showListFeedback(`Saved ${displayHost(origin)}`, "saved");
  blurActiveButton();
}

function clearSiteSearchFilter(): void {
  const searchInput = document.getElementById("siteSearch") as HTMLInputElement | null;
  if (searchInput) {
    searchInput.value = "";
  }
  filteredSites = applyFilter("");
}

async function handleDisableSite(): Promise<void> {
  await flushPendingAutoSave();
  const origin = activeTabOrigin || (await resolveActiveOrigin());
  activeTabOrigin = origin;
  if (!origin) {
    alert("Cannot disable this page. Navigate to an http(s) website first.");
    return;
  }

  await enqueueWrite(async () => {
    const s = await getSettings();
    const looked = lookupSiteOverride(s.perSite, origin);
    const existing = looked.per;
    const existingData = allSites.find(
      (site) => site.domain === origin || site.domain === looked.foundKey
    );
    const baseSettings = existingData
      ? { ...existingData.settings, activation: "disabled" as UiActivation }
      : {
          ...defaultSettingsFromGlobal(s),
          activation: "disabled" as UiActivation,
        };

    // Preserve override knobs; write canonical and drop legacy key
    const patch: SiteOverride = {
      ...existing,
      activation: "disabled",
      exclude: true,
      enabled: false,
      darkApply: existing.darkApply || baseSettings.darkApply,
      override: existing.override || {
        mode: baseSettings.mode,
        brightness: baseSettings.brightness,
        contrast: baseSettings.contrast,
        sepia: baseSettings.sepia,
        grayscale: baseSettings.grayscale,
        blueShift: baseSettings.blueShift,
      },
    };

    writeSiteOverride(s.perSite, origin, patch, false);
    await setSettings(s);
  });
  await notifyOriginTabs(origin);
  await loadSites();
  // Clear search so the newly disabled site is not filtered out of view.
  clearSiteSearchFilter();
  showSiteInList(origin);
  showListFeedback(`Disabled ${displayHost(origin)} — added to saved sites`, "disabled");
  blurActiveButton();
}

function setupEventListeners(): void {
  const searchInput = $("#siteSearch") as HTMLInputElement;
  searchInput.addEventListener("input", () => {
    filteredSites = applyFilter(searchInput.value);
    renderSiteList();
  });

  $$(".mode-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const mode: Mode = normalizeMode((btn as HTMLElement).dataset.mode);
      // Keep soft backlight only while Auto stays selected; explicit pick clears it.
      const site = allSites.find((s) => s.domain === selectedDomain);
      applyModeButtonStates(mode, site?.autoWinner);
      scheduleAutoSaveSelectedSite();
    });
  });

  document.querySelectorAll('input[name="siteActivation"]').forEach((el) => {
    el.addEventListener("change", () => {
      scheduleAutoSaveSelectedSite();
    });
  });

  document.querySelectorAll('input[name="siteDarkApply"]').forEach((el) => {
    el.addEventListener("change", () => {
      scheduleAutoSaveSelectedSite();
    });
  });

  const brightness = $("#brightness") as HTMLInputElement;
  const contrast = $("#contrast") as HTMLInputElement;
  const sepia = $("#sepia") as HTMLInputElement;
  const grayscale = $("#grayscale") as HTMLInputElement;
  const blueShift = $("#blueShift") as HTMLInputElement;

  const briV = $("#briV");
  const conV = $("#conV");
  const sepV = $("#sepV");
  const gryV = $("#gryV");
  const bluV = $("#bluV");

  function bindSlider(el: HTMLInputElement, label: HTMLElement, min: number, max: number): void {
    el.addEventListener("input", () => {
      const value = Number(el.value);
      label.textContent = `${value}%`;
      updateSliderBackground(el, value, min, max);
    });

    el.addEventListener("change", () => {
      scheduleAutoSaveSelectedSite();
    });
  }

  bindSlider(brightness, briV, 50, 120);
  bindSlider(contrast, conV, 50, 200);
  bindSlider(sepia, sepV, 0, 100);
  bindSlider(grayscale, gryV, 0, 100);
  bindSlider(blueShift, bluV, 0, 100);

  const deleteBtn = $("#deleteSite") as HTMLButtonElement;
  deleteBtn.addEventListener("click", async () => {
    const domain = selectedDomain || $("#detailDomain").dataset.origin;
    if (!domain) return;

    const confirmDelete = confirm(`Delete settings for ${displayHost(domain)}?`);
    if (!confirmDelete) return;

    await flushPendingAutoSave();
    await enqueueWrite(async () => {
      const s = await getSettings();
      deleteSiteOverride(s.perSite, domain);
      await setSettings(s);
    });
    await notifyOriginTabs(domain);

    selectedDomain = null;
    currentView = "listings";
    const siteDetails = $("#siteDetails");
    siteDetails.classList.remove("visible");
    document.body.classList.remove("modal-open");
    ($("#backLink") as HTMLAnchorElement).title = "Back to main";

    await loadSites();
    filteredSites = applyFilter(searchInput.value);
    renderSiteList();
  });

  ($("#saveSiteSettings") as HTMLButtonElement).addEventListener("click", () => {
    void handleSaveSiteSettings().catch(() => {
      // Avoid uncaught rejection in popup if storage/tab APIs fail
    });
  });

  ($("#disableSite") as HTMLButtonElement).addEventListener("click", () => {
    void handleDisableSite().catch(() => {
      // Avoid uncaught rejection in popup if storage/tab APIs fail
    });
  });

  const backLink = $("#backLink") as HTMLAnchorElement;
  backLink.addEventListener("click", (e) => {
    e.preventDefault();
    void (async () => {
      if (currentView === "details") {
        await flushPendingAutoSave();
        currentView = "listings";
        selectedDomain = null;
        const siteDetails = $("#siteDetails");
        siteDetails.classList.remove("visible");
        document.body.classList.remove("modal-open");
        backLink.title = "Back to main";
        renderSiteList();
      } else {
        window.location.href = "index.html";
      }
    })();
  });
}

void init();
