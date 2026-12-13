// src/popup/index.ts
import type { ConcreteMode, Mode, Settings } from "../types/settings";
import { getSettings, setSettings } from "../utils/storage";
import { DEFAULTS, normalizeMode } from "../utils/defaults";
import { lookupSiteOverride } from "../utils/site-override";
import { isConcreteMode } from "../utils/theme-score";

const $ = (sel: string) => document.querySelector(sel) as HTMLElement;
const $$ = (sel: string) => document.querySelectorAll(sel);

/** Active tab URL for resolving per-origin autoWinner (http/https only). */
let activeTabUrl: string | null = null;

const MODE_BASE_TITLES: Record<string, string> = {
  "photon-inverter": "Fast — CSS double-flip failsafe",
  "dom-walker": "Quality — HSL lightness transform",
  "chroma-semantic": "Smart — semantic / CSS-variable remap",
  auto: "Auto — score engines and cache winner per site",
};

const MODE_SHORT: Record<ConcreteMode, string> = {
  "photon-inverter": "Photon Inverter",
  "dom-walker": "DOM Walker",
  "chroma-semantic": "Chroma Semantic",
};

async function captureActiveTabUrl(): Promise<void> {
  // Capture active tab so we can soft-highlight Auto's cached engine for this origin.
  try {
    const [tab] = await browser.tabs.query({
      active: true,
      currentWindow: true,
    });
    const url = tab?.url;
    if (url && (url.startsWith("http://") || url.startsWith("https://"))) {
      activeTabUrl = url;
    } else {
      activeTabUrl = null;
    }
  } catch {
    activeTabUrl = null;
  }
}

/**
 * When global mode is Auto, return the concrete engine cached for the active tab.
 * Cleared once the user picks an explicit algorithm (selectedMode !== "auto").
 */
function autoWinnerForActiveTab(st: Settings): ConcreteMode | null {
  if (st.mode !== "auto" || !activeTabUrl) {
    return null;
  }
  try {
    const looked = lookupSiteOverride(st.perSite, activeTabUrl);
    return isConcreteMode(looked.per.autoWinner) ? looked.per.autoWinner : null;
  } catch {
    return null;
  }
}

/**
 * Apply selection + optional translucent "auto-resolved" backlight on the
 * engine Auto actually used for the current origin.
 */
function applyModeButtonStates(
  modeButtons: NodeListOf<Element>,
  selectedMode: Mode,
  autoWinner: ConcreteMode | null
): void {
  modeButtons.forEach((btn) => {
    const el = btn as HTMLElement;
    const mode = el.dataset.mode || "";
    const isActive = mode === selectedMode;
    const isResolved =
      selectedMode === "auto" && autoWinner !== null && mode === autoWinner;

    el.classList.toggle("active", isActive);
    el.classList.toggle("auto-resolved", isResolved);

    const base = MODE_BASE_TITLES[mode] || "";
    if (mode === "auto" && selectedMode === "auto" && autoWinner) {
      el.title = `Auto — using ${MODE_SHORT[autoWinner]} for this site`;
    } else if (isResolved) {
      el.title = `Selected by Auto for this site — ${base}`;
    } else {
      el.title = base;
    }
  });
}

/**
 * Debounce function to limit how often a function can be called
 * @param func - The function to debounce
 * @param wait - Time to wait in milliseconds (default 250ms)
 * @returns Debounced function
 */
function debounce<T extends (...args: unknown[]) => void>(
  func: T,
  wait = 250
): (...args: Parameters<T>) => void {
  let timeout: ReturnType<typeof setTimeout> | null = null;

  return (...args: Parameters<T>) => {
    if (timeout) clearTimeout(timeout);
    timeout = setTimeout(() => {
      func(...args);
    }, wait);
  };
}

async function init(): Promise<void> {
  const s = await getSettings();
  // Bind controls
  const toggle = $("#toggle") as HTMLInputElement;
  const optimizer = $("#optimizer") as HTMLInputElement;
  const skipDark = $("#skipDark") as HTMLInputElement;
  const modeButtons = $$(".mode-btn");

  const brightness = $("#brightness") as HTMLInputElement;
  const contrast = $("#contrast") as HTMLInputElement;
  const sepia = $("#sepia") as HTMLInputElement;
  const grayscale = $("#grayscale") as HTMLInputElement;
  const blueShift = $("#blueShift") as HTMLInputElement;

  const briV = $("#briV"),
    conV = $("#conV"),
    sepV = $("#sepV"),
    gryV = $("#gryV"),
    bluV = $("#bluV");

  function reflect(st: Settings): void {
    toggle.checked = st.enabled;
    optimizer.checked = st.optimizerEnabled;
    skipDark.checked = st.skipDarkSites;

    // Handle schedule state
    const toggleLabel = $(".toggle-main-label");
    const subtitle = $(".popup-subtitle");

    if (st.schedule?.enabled) {
      toggle.disabled = true;
      toggle.classList.add("disabled-toggle");
      toggleLabel.textContent = "Global Dark Mode (Auto)";
      subtitle.textContent = "Dark mode controller (Scheduled)";
    } else {
      toggle.disabled = false;
      toggle.classList.remove("disabled-toggle");
      toggleLabel.textContent = "Global Dark Mode";
      subtitle.textContent = "Dark mode controller";
    }

    // Update mode buttons: solid cyan on selection; translucent cyan on Auto's winner
    applyModeButtonStates(modeButtons, st.mode, autoWinnerForActiveTab(st));

    brightness.value = String(st.brightness);
    contrast.value = String(st.contrast);
    sepia.value = String(st.sepia);
    grayscale.value = String(st.grayscale);
    blueShift.value = String(st.blueShift);
    briV.textContent = `${st.brightness}%`;
    conV.textContent = `${st.contrast}%`;
    sepV.textContent = `${st.sepia}%`;
    gryV.textContent = `${st.grayscale}%`;
    bluV.textContent = `${st.blueShift}%`;

    // Update slider backgrounds
    updateSliderBackground(brightness, st.brightness, 50, 120);
    updateSliderBackground(contrast, st.contrast, 50, 200);
    updateSliderBackground(sepia, st.sepia, 0, 100);
    updateSliderBackground(grayscale, st.grayscale, 0, 100);
    updateSliderBackground(blueShift, st.blueShift, 0, 100);

    // Picture-balance may nudge sliders later; keep brightness/contrast editable.
    contrast.disabled = false;
    contrast.title = st.optimizerEnabled
      ? "Picture balance may nudge this; your value still wins until next analyze"
      : "";
    contrast.closest(".slider-row")?.classList.remove("disabled");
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

  reflect(s);

  toggle.onchange = async () => {
    s.enabled = toggle.checked;
    reflect(s);
    await setSettings(s);
    const [tab] = await browser.tabs.query({
      active: true,
      currentWindow: true,
    });
    if (tab?.id) browser.tabs.sendMessage(tab.id, { type: "udr:settings-updated" }).catch(() => {});
  };

  // Mode button click handler
  modeButtons.forEach((btn) => {
    btn.addEventListener("click", async () => {
      const raw = (btn as HTMLElement).dataset.mode;
      const mode: Mode = normalizeMode(raw);
      if (mode !== s.mode) {
        s.mode = mode;
        reflect(s);
        await setSettings(s);
        const [tab] = await browser.tabs.query({
          active: true,
          currentWindow: true,
        });
        if (tab?.id)
          browser.tabs.sendMessage(tab.id, { type: "udr:settings-updated" }).catch(() => {});
      }
    });
  });

  function bindRange(
    el: HTMLInputElement,
    key: keyof Settings,
    label: HTMLElement,
    min: number,
    max: number
  ): void {
    // Create a debounced version of the settings update function
    const debouncedUpdate = debounce(async (value: number) => {
      // @ts-expect-error - Settings type allows numeric values for slider keys
      s[key] = value;
      await setSettings(s);
      const [tab] = await browser.tabs.query({
        active: true,
        currentWindow: true,
      });
      if (tab?.id)
        browser.tabs.sendMessage(tab.id, { type: "udr:settings-updated" }).catch(() => {});
    }, 250); // 250ms debounce delay

    el.oninput = () => {
      const value = Number(el.value);
      // Update UI immediately for responsive feedback
      label.textContent = `${value}%`;
      updateSliderBackground(el, value, min, max);
      // But debounce the settings save and theme update
      debouncedUpdate(value);
    };
  }

  optimizer.onchange = skipDark.onchange = async () => {
    s.optimizerEnabled = optimizer.checked;
    s.skipDarkSites = skipDark.checked;
    // Sliders stay editable; reflect() only updates optional title hint.
    reflect(s);

    await setSettings(s);
    const [tab] = await browser.tabs.query({
      active: true,
      currentWindow: true,
    });
    if (tab?.id) browser.tabs.sendMessage(tab.id, { type: "udr:settings-updated" }).catch(() => {});
  };

  bindRange(brightness, "brightness", briV, 50, 120);
  bindRange(contrast, "contrast", conV, 50, 200);
  bindRange(sepia, "sepia", sepV, 0, 100);
  bindRange(grayscale, "grayscale", gryV, 0, 100);
  bindRange(blueShift, "blueShift", bluV, 0, 100);

  $("#openOptions").addEventListener("click", (e) => {
    e.preventDefault();
    browser.runtime.openOptionsPage();
  });

  // Reset Sliders button handler
  $("#resetSiteSettings").addEventListener("click", async () => {
    // Reset sliders to default values
    const defaultValues = {
      brightness: DEFAULTS.brightness,
      contrast: DEFAULTS.contrast,
      sepia: DEFAULTS.sepia,
      grayscale: DEFAULTS.grayscale,
      blueShift: DEFAULTS.blueShift,
    };

    // Update UI sliders and values
    brightness.value = String(defaultValues.brightness);
    contrast.value = String(defaultValues.contrast);
    sepia.value = String(defaultValues.sepia);
    grayscale.value = String(defaultValues.grayscale);
    blueShift.value = String(defaultValues.blueShift);

    briV.textContent = `${defaultValues.brightness}%`;
    conV.textContent = `${defaultValues.contrast}%`;
    sepV.textContent = `${defaultValues.sepia}%`;
    gryV.textContent = `${defaultValues.grayscale}%`;
    bluV.textContent = `${defaultValues.blueShift}%`;

    // Update slider backgrounds
    updateSliderBackground(brightness, defaultValues.brightness, 50, 120);
    updateSliderBackground(contrast, defaultValues.contrast, 50, 200);
    updateSliderBackground(sepia, defaultValues.sepia, 0, 100);
    updateSliderBackground(grayscale, defaultValues.grayscale, 0, 100);
    updateSliderBackground(blueShift, defaultValues.blueShift, 0, 100);

    // Update local settings object
    s.brightness = defaultValues.brightness;
    s.contrast = defaultValues.contrast;
    s.sepia = defaultValues.sepia;
    s.grayscale = defaultValues.grayscale;
    s.blueShift = defaultValues.blueShift;

    // IMPORTANT: Save to storage BEFORE notifying content script
    // This ensures content script loads the updated values from storage
    await setSettings(s);

    // Send message to active tab to apply new settings immediately
    const [tab] = await browser.tabs.query({
      active: true,
      currentWindow: true,
    });
    if (tab?.id) browser.tabs.sendMessage(tab.id, { type: "udr:settings-updated" }).catch(() => {});
  });

  // Per-site save/disable lives on sites.html (Saved Sites popup).
}

// Initialize popup by capturing active tab URL first, then setting up UI
(async () => {
  await captureActiveTabUrl();
  await init();
})();
