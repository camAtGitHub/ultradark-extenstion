// src/background/index.ts
/// <reference types="web-ext-types" />
import { getSettings, setSettings, updateSettings, originFromUrl } from "../utils/storage";
import { applyScheduleTick } from "./scheduler";
import { debugSync, initDebugCache, info } from "../utils/logger";

(async () => {
  await initDebugCache();
  debugSync("Background script initialized");

  // Create alarm for scheduler (in case extension was reloaded)
  browser.alarms.create("udr-schedule", { periodInMinutes: 1 });
  debugSync("Scheduler alarm created");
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
});

browser.alarms.onAlarm.addListener((a) => {
  if (a.name === "udr-schedule") {
    debugSync("Running schedule check");
    applyScheduleTick();
  }
});

browser.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === "udr-test-schedule") {
    debugSync("Manual schedule test triggered");
    applyScheduleTick();
    return;
  }

  if (!tab?.url) return;
  const origin = originFromUrl(tab.url);
  debugSync("Context menu clicked:", info.menuItemId, "for", origin);
  const s = await getSettings();
  s.perSite[origin] ||= {};
  if (info.menuItemId === "udr-toggle-site") {
    // Use the same per-site states as the options page: exclude = "Disabled",
    // enabled: true = "Always on". Writing enabled: false meant "use global
    // setting" there, so toggling a site off did nothing.
    const site = s.perSite[origin];
    const currentlyOn = site.exclude !== true && (site.enabled === true || s.enabled);
    if (currentlyOn) {
      site.exclude = true;
      delete site.enabled;
    } else {
      site.exclude = false;
      site.enabled = true;
    }
  } else if (info.menuItemId === "udr-exclude-site") {
    s.perSite[origin].exclude = !(s.perSite[origin].exclude ?? false);
  }
  await setSettings(s);
  if (tab.id) browser.tabs.sendMessage(tab.id, { type: "udr:settings-updated" }).catch(() => {});
});

browser.runtime.onMessage.addListener(async (msg, sender) => {
  if (msg?.type === "udr:get-settings") {
    return getSettings();
  }
  if (msg?.type === "udr:set-settings") {
    debugSync("Settings updated via message");
    await setSettings(msg.payload);
    // Inform active tab to re-apply
    if (sender?.tab?.id) {
      browser.tabs.sendMessage(sender.tab.id, { type: "udr:settings-updated" }).catch(() => {});
    }
  }
  if (msg?.type === "udr:update-settings") {
    debugSync("Settings patched via message");
    await updateSettings(msg.payload);
    if (sender?.tab?.id) {
      browser.tabs.sendMessage(sender.tab.id, { type: "udr:settings-updated" }).catch(() => {});
    }
  }
  if (msg?.type === "udr:debug-mode-changed") {
    // Update debug cache in background script when debug mode changes
    const { updateDebugCache } = await import("../utils/logger");
    updateDebugCache(msg.enabled);
    debugSync("Debug mode changed to:", msg.enabled);
  }
});
