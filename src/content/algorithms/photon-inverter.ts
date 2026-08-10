// File: src/content/algorithms/photon-inverter.ts

/**
 * Algorithm 1: "Photon Inverter" (Clean Double-Flip Failsafe)
 *
 * Strategy: CSS-only double flip — invert(100%) + hue-rotate(180deg) for color
 * correction. White html/body canvas becomes black after invert. Media is
 * re-inverted so images/video keep natural colors.
 *
 * Complexity: O(1) for apply (browser composite). No nuclear `body * { #fff }`.
 * Use Case: Fast failsafe / low-power / huge static pages.
 *
 * Based on the dark-theme-snippet bookmarklet approach (e8798ef spirit).
 */

import type { Settings } from "../../types/settings";
import { STYLE_TAG_ID } from "../../utils/defaults";
import { debugSync } from "../../utils/logger";
import { ensureStyleTag } from "../style-template";

const DARK_THEME_SNIPPET_ID = "dark-theme-snippet";
/** Legacy attr from pre-v3 JS white-paint path; cleaned on remove only. */
const DATA_FIX_ATTR = "data-photon-fix";

/**
 * Generate clean double-flip CSS with slider integration.
 *
 * Canvas: html (+ body) forced white so invert yields black — NOT universal `*`.
 * Media: re-invert so photos/video look normal; nested media cancel avoids double.
 */
export function generatePhotonInverterCSS(settings: Settings): string {
  const baseHue = 180;
  const userHue = Math.round((settings.blueShift / 100) * 180);

  const adjustments: string[] = [];
  if (settings.brightness !== 100) adjustments.push(`brightness(${settings.brightness}%)`);
  if (settings.contrast !== 100) adjustments.push(`contrast(${settings.contrast}%)`);
  if (settings.sepia > 0) adjustments.push(`sepia(${settings.sepia}%)`);
  if (settings.grayscale > 0) adjustments.push(`grayscale(${settings.grayscale}%)`);

  // Invert first, then hue-correct (+ blueShift), then optional slider tweaks.
  const filters =
    `invert(100%) hue-rotate(${baseHue + userHue}deg) ${adjustments.join(" ")}`.trim();

  debugSync("[Photon Inverter] Applying clean double-flip CSS...");
  return `
    /* Force document canvas white so invert yields black (surgical, not body *) */
    html {
      background-color: #ffffff !important;
      filter: ${filters} !important;
      min-height: 100vh;
    }

    body {
      background-color: #ffffff !important;
    }

    /* Media re-inversion — restore original colors after html invert */
    img, video, picture, canvas, iframe, svg, [style*="background-image"] {
      filter: invert(100%) hue-rotate(180deg) !important;
    }

    /* Cancel for media nested inside media — parent already counter-inverted */
    :is(picture, svg, video, canvas, iframe) :is(img, video, picture, canvas, svg) {
      filter: none !important;
    }
  `;
}

/**
 * Apply the Photon Inverter algorithm to the page (CSS-only failsafe).
 */
export function applyPhotonInverter(settings: Settings): void {
  debugSync("[Photon Inverter] Applying dark theme (clean double-flip)");

  const css = generatePhotonInverterCSS(settings);
  const styleTag = ensureStyleTag();
  styleTag.textContent = css;

  document.documentElement.setAttribute("data-udr-mode", "photon-inverter");
  debugSync("[Photon Inverter] Applied successfully");
}

/**
 * Remove the Photon Inverter styles and any legacy DOM white-paint attrs.
 */
export function removePhotonInverter(): void {
  debugSync("[Photon Inverter] Removing dark theme");

  const legacyTag = document.getElementById(DARK_THEME_SNIPPET_ID);
  if (legacyTag?.parentNode) {
    legacyTag.parentNode.removeChild(legacyTag);
  }

  const styleTag = document.getElementById(STYLE_TAG_ID);
  if (styleTag?.parentNode) {
    styleTag.parentNode.removeChild(styleTag);
  }

  // Legacy cleanup: pre-v3 painted transparent nodes white via inline style.
  const fixedElements = document.querySelectorAll(`[${DATA_FIX_ATTR}]`);
  fixedElements.forEach((el) => {
    (el as HTMLElement).style.backgroundColor = "";
    el.removeAttribute(DATA_FIX_ATTR);
  });

  debugSync(`[Photon Inverter] Cleaned up`);
}
