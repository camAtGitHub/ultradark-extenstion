// File: src/background/scheduler.ts
import { getSettings, setSettings } from "../utils/storage";
import { withinWindow } from "../utils/schedule-window";
import { resolveActivation, shouldBroadcastNightReeval } from "../utils/site-override";
import { debugSync } from "../utils/logger";

// Re-export pure helper so existing imports from scheduler keep working.
export { withinWindow };

/** Last observed in-window state for night re-eval edge detection (null = unset). */
let lastNightInWindow: boolean | null = null;

async function notifyAllTabs(): Promise<void> {
  try {
    const tabs = await browser.tabs.query({});
    debugSync(`[Scheduler] Notifying ${tabs.length} tabs`);
    for (const t of tabs) {
      if (t.id) browser.tabs.sendMessage(t.id, { type: "udr:settings-updated" }).catch(() => {});
    }
  } catch {
    // ignore
  }
}

export function hasNightActivationSites(
  perSite: Record<string, { activation?: string; enabled?: boolean; exclude?: boolean }>
): boolean {
  for (const conf of Object.values(perSite || {})) {
    if (resolveActivation(conf) === "night") {
      return true;
    }
  }
  return false;
}

/**
 * Minute tick:
 * - If schedule.enabled: flip global enabled from time window; notify on change.
 * - If schedule disabled but any site uses activation "night": broadcast only
 *   when the in-window edge transitions (not every minute).
 */
export async function applyScheduleTick(): Promise<void> {
  debugSync("[Scheduler] Running schedule check");
  const s = await getSettings();
  const inWindow = withinWindow(s.schedule.start, s.schedule.end);
  debugSync(
    `[Scheduler] Time window ${s.schedule.start}-${s.schedule.end}, inWindow: ${inWindow}, schedule.enabled: ${s.schedule?.enabled}, current enabled: ${s.enabled}`
  );

  if (s.schedule?.enabled) {
    // Auto-toggle the global 'enabled' bit when schedule is enabled.
    const nextEnabled = inWindow;
    if (nextEnabled !== s.enabled) {
      debugSync(`[Scheduler] Changing enabled from ${s.enabled} to ${nextEnabled}`);
      s.enabled = nextEnabled;
      await setSettings(s);
      await notifyAllTabs();
    } else {
      debugSync("[Scheduler] No global enabled change needed");
    }
    // Keep night edge state aligned when global schedule drives the window
    lastNightInWindow = inWindow;
    return;
  }

  // Schedule master off: night-only sites need boundary re-evaluation only on edges.
  const hasNight = hasNightActivationSites(s.perSite);
  const decision = shouldBroadcastNightReeval(hasNight, inWindow, lastNightInWindow);
  lastNightInWindow = decision.nextLast;
  if (decision.broadcast) {
    debugSync(
      `[Scheduler] Night window edge (inWindow=${inWindow}) — broadcasting re-eval`
    );
    await notifyAllTabs();
  } else {
    debugSync("[Scheduler] Schedule disabled — no night edge, skip broadcast");
  }
}

/** Test helper: reset edge-detect state between unit cases. */
export function resetNightInWindowState(): void {
  lastNightInWindow = null;
}
