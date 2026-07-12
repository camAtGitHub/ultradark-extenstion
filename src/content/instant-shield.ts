// File: src/content/instant-shield.ts
import { debugSync } from "../utils/logger";

export const SHIELD_ID = "udr-shield";
export const PREINJECT_ID = "udr-preinject";

/**
 * FOUC shield dims the page instead of inverting it.
 *
 * Why brightness, not invert:
 * - Invert turns light pages dark (good) but turns native-dark pages bright
 *   when skip/detection is wrong — a painful white flash.
 * - brightness(10%) makes light pages dark *and* keeps already-dark pages dark.
 * - Media re-invert is unnecessary (no invert chain).
 */
export const SHIELD_BRIGHTNESS_PERCENT = 10;

export const PRE_INJECT_CSS = `
html,
body {
  background-color: #1a1a1a !important;
  color: #e0e0e0 !important;
}`;

/**
 * Instant dim shield to block white first-paint (FOUC).
 * Uses documentElement.prepend for earliest cascade participation.
 */
export function applyShield(): boolean {
  if (document.getElementById(SHIELD_ID)) {
    debugSync("[UltraDark][Shield] Shield already active, skipping");
    return false;
  }

  const shield = document.createElement("style");
  shield.id = SHIELD_ID;
  // Dim everything; dark canvas underneath for any unfiltered paint.
  // contain: style isolates shield styles from the rest of the cascade.
  shield.textContent = `
    html {
      filter: brightness(${SHIELD_BRIGHTNESS_PERCENT}%) !important;
      background-color: #0a0a0a !important;
      contain: style;
    }
  `;
  // Insert at document start for earliest paint
  document.documentElement.prepend(shield);
  debugSync(
    "[UltraDark][Shield] Instant dim shield applied (brightness",
    SHIELD_BRIGHTNESS_PERCENT + "%)"
  );
  return true;
}

/**
 * Hard-remove the shield style node immediately.
 * Do NOT fade opacity on a non-rendered <style> — that does not animate page
 * filters and only delays handoff (broken Opt-7 pattern).
 */
export function removeShield(): boolean {
  const shield = document.getElementById(SHIELD_ID);
  if (shield) {
    shield.remove();
    debugSync("[UltraDark][Shield] Shield removed, handover complete");
    return true;
  }

  debugSync("[UltraDark][Shield] No shield to remove");
  return false;
}

export function isShieldActive(): boolean {
  return Boolean(document.getElementById(SHIELD_ID));
}

export function ensurePreInjectCss(): boolean {
  const existing = document.getElementById(PREINJECT_ID) as HTMLStyleElement | null;
  if (existing) {
    if (!existing.isConnected) {
      (document.head || document.documentElement).prepend(existing);
      debugSync("[UltraDark][PreInject] Re-attached existing pre-inject style");
      return true;
    }
    return false;
  }

  const preInjectTag = document.createElement("style");
  preInjectTag.id = PREINJECT_ID;
  preInjectTag.textContent = PRE_INJECT_CSS;
  const parent = document.head || document.documentElement;
  parent.prepend(preInjectTag);
  debugSync("[UltraDark][PreInject] Applied pre-inject CSS");
  return true;
}

export function removePreInjectCss(): boolean {
  const preInjectTag = document.getElementById(PREINJECT_ID);
  if (preInjectTag?.parentNode) {
    preInjectTag.parentNode.removeChild(preInjectTag);
    debugSync("[UltraDark][PreInject] Removed pre-inject CSS");
    return true;
  }
  return false;
}

export function isPreInjectApplied(): boolean {
  return Boolean(document.getElementById(PREINJECT_ID));
}
