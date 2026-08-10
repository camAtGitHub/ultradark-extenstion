// src/background/index.ts
/// <reference types="web-ext-types" />
import { getSettings, setSettings, updateSettings, originFromUrl } from "../utils/storage";
import { applyScheduleTick } from "./scheduler";
import {
  deleteSiteOverride,
  isMeaningfulSiteOverride,
  lookupSiteOverride,
  resolveActivation,
  writeSiteOverride,
} from "../utils/site-override";
import { debugSync, initDebugCache, info } from "../utils/logger";

const MAIN_POPUP = "src/popup/index.html";
const SITES_POPUP = "src/popup/sites.html";

async function applyPopupPath(openSitesPopupByDefault?: boolean): Promise<void> {
  try {
    let openSites = openSitesPopupByDefault;
    if (typeof openSites !== "boolean") {
      const s = await getSettings();
      openSites = s.openSitesPopupByDefault === true;
    }
    const popup = openSites ? SITES_POPUP : MAIN_POPUP;
    await browser.browserAction.setPopup({ popup });
    debugSync("browserAction popup set to", popup);
  } catch (e) {
    debugSync("Failed to set browserAction popup", e);
  }
}

(async () => {
  await initDebugCache();
  debugSync("Background script initialized");

  // Create alarm for scheduler (in case extension was reloaded)
  browser.alarms.create("udr-schedule", { periodInMinutes: 1 });
  debugSync("Scheduler alarm created");

  await applyPopupPath();
})();

browser.runtime.onInstalled.addListener(() => {
  info("Extension installed/updated");
  // Initialize context menus
  browser.contextMenus.create({
    id: "udr-toggle-site",
    title: "UltraDark: Toggle on this site",
    contexts: ["page", "browser_action"],
  });
  browser.contextMenus.create({
    id: "udr-exclude-site",
    title: "UltraDark: Exclude this site",
    contexts: ["page", "browser_action"],
  });
  browser.contextMenus.create({
    id: "udr-test-schedule",
    title: "UltraDark: Test schedule (debug)",
    contexts: ["browser_action"],
  });

  // Alarm to check schedule every minute
  browser.alarms.create("udr-schedule", { periodInMinutes: 1 });

  void applyPopupPath();
});

browser.alarms.onAlarm.addListener((a) => {
  if (a.name === "udr-schedule") {
    debugSync("Running schedule check");
    void applyScheduleTick();
  }
});

// Keep toolbar popup path in sync when settings change (including from popup/content).
browser.storage.onChanged.addListener((changes, area) => {
  if (area !== "sync" || !changes.settings) return;
  const next = changes.settings.newValue as { openSitesPopupByDefault?: boolean } | undefined;
  if (next && typeof next.openSitesPopupByDefault === "boolean") {
    void applyPopupPath(next.openSitesPopupByDefault);
  } else {
    void applyPopupPath();
  }
});

browser.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === "udr-test-schedule") {
    debugSync("Manual schedule test triggered");
    void applyScheduleTick();
    return;
  }

  if (!tab?.url) return;
  // Unified origin key with dual-read / migrate-on-write (legacy hostname keys)
  const origin = originFromUrl(tab.url);
  debugSync("Context menu clicked:", info.menuItemId, "for", origin);
  const s = await getSettings();
  const looked = lookupSiteOverride(s.perSite, tab.url);
  const existing = looked.per;

  if (info.menuItemId === "udr-toggle-site") {
    // Toggle site force-on vs inherit. Night counts as "on-like" for toggle-off
    // so we do not silently convert night → always.
    const act = resolveActivation(existing);
    const currentlyOnLike = act === "always" || act === "night";
    if (currentlyOnLike) {
      // Clear force activation → inherit; keep override/darkApply if present
      const next = { ...existing };
      delete next.activation;
      delete next.enabled;
      next.exclude = false;
      if (!isMeaningfulSiteOverride(next)) {
        deleteSiteOverride(s.perSite, tab.url);
      } else {
        writeSiteOverride(s.perSite, tab.url, next, false);
      }
    } else {
      // inherit or disabled → force always on (migrates legacy → canonical)
      writeSiteOverride(
        s.perSite,
        tab.url,
        {
          ...existing,
          activation: "always",
          enabled: true,
          exclude: false,
        },
        false
      );
    }
  } else if (info.menuItemId === "udr-exclude-site") {
    const act = resolveActivation(existing);
    const currentlyExcluded = act === "disabled";
    if (currentlyExcluded) {
      // Un-exclude → inherit (do not invent always; preserve override knobs)
      const next = { ...existing };
      delete next.activation;
      delete next.exclude;
      next.enabled = false;
      if (!isMeaningfulSiteOverride(next)) {
        deleteSiteOverride(s.perSite, tab.url);
      } else {
        writeSiteOverride(s.perSite, tab.url, next, false);
      }
    } else {
      // Disable site (keeps existing override knobs; migrate to canonical)
      writeSiteOverride(
        s.perSite,
        tab.url,
        {
          ...existing,
          activation: "disabled",
          exclude: true,
          enabled: false,
        },
        false
      );
    }
  }
  await setSettings(s);
  // Notify all tabs for this origin (not only the context-menu tab)
  try {
    const tabs = await browser.tabs.query({});
    for (const t of tabs) {
      if (!t.id || !t.url) continue;
      try {
        if (originFromUrl(t.url) !== origin) continue;
      } catch {
        continue;
      }
      browser.tabs.sendMessage(t.id, { type: "udr:settings-updated" }).catch(() => {});
    }
  } catch {
    if (tab.id) browser.tabs.sendMessage(tab.id, { type: "udr:settings-updated" }).catch(() => {});
  }
});

browser.runtime.onMessage.addListener(async (msg, sender) => {
  if (msg?.type === "udr:get-settings") {
    return getSettings();
  }
  if (msg?.type === "udr:set-settings") {
    debugSync("Settings updated via message");
    await setSettings(msg.payload);
    await applyPopupPath(msg.payload?.openSitesPopupByDefault);
    // Inform active tab to re-apply
    if (sender?.tab?.id) {
      browser.tabs.sendMessage(sender.tab.id, { type: "udr:settings-updated" }).catch(() => {});
    }
  }
  if (msg?.type === "udr:update-settings") {
    debugSync("Settings patched via message");
    await updateSettings(msg.payload);
    if (typeof msg.payload?.openSitesPopupByDefault === "boolean") {
      await applyPopupPath(msg.payload.openSitesPopupByDefault);
    }
    if (sender?.tab?.id) {
      browser.tabs.sendMessage(sender.tab.id, { type: "udr:settings-updated" }).catch(() => {});
    }
  }
  if (msg?.type === "udr:refresh-popup-path") {
    await applyPopupPath();
  }
  if (msg?.type === "udr:debug-mode-changed") {
    // Update debug cache in background script when debug mode changes
    const { updateDebugCache } = await import("../utils/logger");
    updateDebugCache(msg.enabled);
    debugSync("Debug mode changed to:", msg.enabled);
  }
});
