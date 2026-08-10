// src/options/index.ts
import { getSettings, setSettings } from "../utils/storage";
import { compileRegexList } from "../utils/regex";
import { withinWindow } from "../utils/schedule-window";

async function applyBrowserActionPopup(openSites: boolean): Promise<void> {
  try {
    const popup = openSites ? "src/popup/sites.html" : "src/popup/index.html";
    await browser.browserAction.setPopup({ popup });
  } catch {
    // browserAction may be unavailable in some contexts
  }
  // Also notify background so it stays in sync
  try {
    await browser.runtime.sendMessage({
      type: "udr:refresh-popup-path",
    });
  } catch {
    // ignore
  }
}

async function loadAndReflect(): Promise<void> {
  const s = await getSettings();

  // Load debug mode setting from local storage
  const debugModeResult = await browser.storage.local.get("isDebugMode");
  (document.getElementById("debugMode") as HTMLInputElement).checked =
    debugModeResult.isDebugMode === true;

  (document.getElementById("openSitesPopupByDefault") as HTMLInputElement).checked =
    s.openSitesPopupByDefault === true;

  (document.getElementById("schedEnabled") as HTMLInputElement).checked = s.schedule.enabled;
  (document.getElementById("schedStart") as HTMLInputElement).value = s.schedule.start;
  (document.getElementById("schedEnd") as HTMLInputElement).value = s.schedule.end;

  // Handle schedule status
  const statusText = document.getElementById("scheduleStatus") as HTMLSpanElement;

  if (s.schedule?.enabled) {
    const isActive = withinWindow(s.schedule.start, s.schedule.end);
    statusText.textContent = isActive ? " (Currently active)" : " (Outside scheduling hours)";
    statusText.style.display = "inline";
  } else {
    statusText.style.display = "none";
  }

  const regexList = document.getElementById("regexList") as HTMLTextAreaElement;
  regexList.value = s.excludeRegex.join("\n");
}

function bind(): void {
  // Debug mode toggle
  const debugMode = document.getElementById("debugMode") as HTMLInputElement;
  debugMode.onchange = async () => {
    await browser.storage.local.set({ isDebugMode: debugMode.checked });

    // Notify background script that debug mode changed
    browser.runtime
      .sendMessage({
        type: "udr:debug-mode-changed",
        enabled: debugMode.checked,
      })
      .catch(() => {}); // Ignore errors

    // Notify all tabs that debug mode changed
    const tabs = await browser.tabs.query({});
    for (const tab of tabs) {
      if (tab.id) {
        browser.tabs
          .sendMessage(tab.id, {
            type: "udr:debug-mode-changed",
            enabled: debugMode.checked,
          })
          .catch(() => {}); // Ignore errors for tabs without content script
      }
    }
  };

  const openSitesPopup = document.getElementById("openSitesPopupByDefault") as HTMLInputElement;
  openSitesPopup.onchange = async () => {
    const s = await getSettings();
    s.openSitesPopupByDefault = openSitesPopup.checked;
    await setSettings(s);
    await applyBrowserActionPopup(s.openSitesPopupByDefault);
  };

  const openSitesPage = document.getElementById("openSitesPage") as HTMLButtonElement;
  openSitesPage.onclick = async () => {
    const url = browser.runtime.getURL("src/popup/sites.html");
    try {
      await browser.windows.create({
        url,
        type: "popup",
        width: 400,
        height: 600,
      });
    } catch {
      try {
        await browser.tabs.create({ url });
      } catch {
        // ignore
      }
    }
  };

  const schedEnabled = document.getElementById("schedEnabled") as HTMLInputElement;
  const schedStart = document.getElementById("schedStart") as HTMLInputElement;
  const schedEnd = document.getElementById("schedEnd") as HTMLInputElement;

  schedEnabled.onchange = async () => {
    const s = await getSettings();
    s.schedule.enabled = schedEnabled.checked;
    await setSettings(s);
    // Reload to update status and global toggle state
    void loadAndReflect();
  };
  schedStart.onchange = schedEnd.onchange = async () => {
    const s = await getSettings();
    s.schedule.start = schedStart.value;
    s.schedule.end = schedEnd.value;
    await setSettings(s);
    // Reload to update status
    void loadAndReflect();
  };

  // Auto-save regex on blur or when test is clicked
  const regexList = document.getElementById("regexList") as HTMLTextAreaElement;
  regexList.addEventListener("blur", async () => {
    const raw = regexList.value
      .split("\n")
      .map((x) => x.trim())
      .filter(Boolean);
    const s = await getSettings();
    s.excludeRegex = raw;
    await setSettings(s);
  });

  (document.getElementById("testBtn") as HTMLButtonElement).onclick = async () => {
    const raw = (document.getElementById("regexList") as HTMLTextAreaElement).value
      .split("\n")
      .map((x) => x.trim())
      .filter(Boolean);
    const testUrl = (document.getElementById("testUrl") as HTMLInputElement).value.trim();
    const badge = document.getElementById("testResult")!;

    if (!testUrl) {
      badge.style.display = "block";
      badge.className = "badge error";
      badge.textContent = "Please enter a URL to test";
      return;
    }

    try {
      const regexes = compileRegexList(raw);
      const excluded = regexes.some((re) => re.test(testUrl));
      badge.style.display = "block";
      badge.className = excluded ? "badge success" : "badge info";
      badge.textContent = excluded
        ? "✓ URL matches exclusion rules"
        : "URL does not match any rules";

      // Auto-save regex patterns when testing
      const s = await getSettings();
      s.excludeRegex = raw;
      await setSettings(s);
    } catch (err) {
      badge.style.display = "block";
      badge.className = "badge error";
      badge.textContent = `Error: ${(err as Error).message || "Invalid regex pattern"}`;
    }
  };

  // Reset all settings to defaults
  (document.getElementById("resetSettings") as HTMLButtonElement).onclick = async () => {
    const confirmed = confirm(
      "Are you sure you want to reset ALL settings to defaults?\n\n" +
        "This will:\n" +
        "• Clear all per-site overrides\n" +
        "• Remove all regex exclusions\n" +
        "• Restore default theme settings\n" +
        "• Keep debug mode setting\n\n" +
        "This action cannot be undone."
    );

    if (!confirmed) return;

    // Import DEFAULTS from defaults.ts
    const { DEFAULTS } = await import("../utils/defaults");

    // Reset sync storage to defaults
    await setSettings({ ...DEFAULTS, perSite: {} });

    await applyBrowserActionPopup(DEFAULTS.openSitesPopupByDefault);

    // Reload the UI to reflect changes
    await loadAndReflect();

    // Notify all tabs to update
    const tabs = await browser.tabs.query({});
    for (const tab of tabs) {
      if (tab.id) {
        browser.tabs
          .sendMessage(tab.id, {
            type: "udr:settings-updated",
          })
          .catch(() => {});
      }
    }

    alert(
      "Settings have been reset to defaults. All tabs will be refreshed with the default theme."
    );
  };
}

void loadAndReflect();
bind();
