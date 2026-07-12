// File: src/content/instant-shield.ts
import { debugSync } from "../utils/logger";

export const SHIELD_ID = "udr-shield";
export const PREINJECT_ID = "udr-preinject";

export const PRE_INJECT_CSS = `
html,
body {
  background-color: #1a1a1a !important;
  color: #e0e0e0 !important;
}`;

/**
 * Instant invert shield to block white first-paint (FOUC).
 * Uses documentElement.prepend for earliest cascade participation.
 */
export function applyShield(): boolean {
  if (document.getElementById(SHIELD_ID)) {
    debugSync("[UltraDark][Shield] Shield already active, skipping");
    return false;
  }

  const shield = document.createElement("style");
  shield.id = SHIELD_ID;
  // contain: style isolates shield styles; media re-invert avoids double-invert
  shield.textContent = `
    html {
      filter: invert(1) hue-rotate(180deg) !important;
      background-color: white !important;
      contain: style;
    }
    img, video, iframe {
      filter: invert(1) hue-rotate(180deg) !important;
      opacity: 0.8;
    }
  `;
  // Insert at document start for earliest paint
  document.documentElement.prepend(shield);
  debugSync("[UltraDark][Shield] Instant Shield applied");
  return true;
}

/**
 * Hard-remove the shield style node immediately.
 * Do NOT fade opacity on a non-rendered <style> — that does not animate page
 * invert and only delays handoff (broken Opt-7 pattern).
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
