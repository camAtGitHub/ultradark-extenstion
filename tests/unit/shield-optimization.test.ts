// tests/unit/shield-optimization.test.ts
//
// Phase 4 FOUC shield: exercise real production helpers from instant-shield.ts
// under JSDOM (not placeholder constants / mock objects).

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { JSDOM } from "jsdom";
import {
  applyShield,
  removeShield,
  isShieldActive,
  ensurePreInjectCss,
  removePreInjectCss,
  isPreInjectApplied,
  PRE_INJECT_CSS,
  SHIELD_ID,
  PREINJECT_ID,
  SHIELD_BRIGHTNESS_PERCENT,
} from "../../src/content/instant-shield";

describe("Instant Shield (production helpers)", () => {
  let dom: JSDOM;

  beforeEach(() => {
    dom = new JSDOM(`
      <!DOCTYPE html>
      <html>
        <head></head>
        <body>
          <div id="content">Test content</div>
        </body>
      </html>
    `);
    global.document = dom.window.document;
    global.window = dom.window as unknown as Window & typeof globalThis;
  });

  afterEach(() => {
    removeShield();
    removePreInjectCss();
    dom.window.close();
    delete (global as { document?: Document }).document;
    delete (global as { window?: Window & typeof globalThis }).window;
  });

  it("applyShield() creates #udr-shield with dim brightness filter (not invert)", () => {
    const created = applyShield();

    expect(created).toBe(true);
    const shield = document.getElementById(SHIELD_ID);
    expect(shield).not.toBeNull();
    expect(shield?.tagName.toLowerCase()).toBe("style");
    // Dim shield: light stays dark, native-dark stays dark (invert would flash white)
    expect(shield?.textContent).toContain(`brightness(${SHIELD_BRIGHTNESS_PERCENT}%)`);
    expect(shield?.textContent).not.toContain("invert(");
    expect(shield?.textContent).not.toContain("hue-rotate");
    // Earliest cascade: prepended onto documentElement
    expect(document.documentElement.firstChild).toBe(shield);
  });

  it("second applyShield() is idempotent (returns false, single node)", () => {
    expect(applyShield()).toBe(true);
    expect(applyShield()).toBe(false);

    const nodes = document.querySelectorAll(`#${SHIELD_ID}`);
    expect(nodes.length).toBe(1);
  });

  it("removeShield() removes node from DOM immediately", () => {
    applyShield();
    expect(document.getElementById(SHIELD_ID)).not.toBeNull();

    const removed = removeShield();
    expect(removed).toBe(true);
    expect(document.getElementById(SHIELD_ID)).toBeNull();
    // Second remove is a no-op
    expect(removeShield()).toBe(false);
  });

  it("ensurePreInjectCss() creates #udr-preinject with dark bg rules matching PRE_INJECT_CSS", () => {
    const created = ensurePreInjectCss();

    expect(created).toBe(true);
    const tag = document.getElementById(PREINJECT_ID) as HTMLStyleElement | null;
    expect(tag).not.toBeNull();
    expect(tag?.tagName.toLowerCase()).toBe("style");
    expect(tag?.textContent).toBe(PRE_INJECT_CSS);
    expect(tag?.textContent).toContain("background-color: #1a1a1a");
    expect(tag?.textContent).toContain("color: #e0e0e0");
  });

  it("ensurePreInjectCss() is idempotent when already connected", () => {
    expect(ensurePreInjectCss()).toBe(true);
    expect(ensurePreInjectCss()).toBe(false);
    expect(document.querySelectorAll(`#${PREINJECT_ID}`).length).toBe(1);
  });

  it("tear-down leaves no shield or preinject tags", () => {
    applyShield();
    ensurePreInjectCss();
    expect(document.getElementById(SHIELD_ID)).not.toBeNull();
    expect(document.getElementById(PREINJECT_ID)).not.toBeNull();

    removeShield();
    removePreInjectCss();

    expect(document.getElementById(SHIELD_ID)).toBeNull();
    expect(document.getElementById(PREINJECT_ID)).toBeNull();
    expect(document.querySelectorAll(`#${SHIELD_ID}, #${PREINJECT_ID}`).length).toBe(0);
  });

  it("isShieldActive / isPreInjectApplied reflect DOM", () => {
    expect(isShieldActive()).toBe(false);
    expect(isPreInjectApplied()).toBe(false);

    applyShield();
    expect(isShieldActive()).toBe(true);
    expect(isPreInjectApplied()).toBe(false);

    ensurePreInjectCss();
    expect(isShieldActive()).toBe(true);
    expect(isPreInjectApplied()).toBe(true);

    removeShield();
    expect(isShieldActive()).toBe(false);
    expect(isPreInjectApplied()).toBe(true);

    removePreInjectCss();
    expect(isShieldActive()).toBe(false);
    expect(isPreInjectApplied()).toBe(false);
  });

  it("early bootstrap path is sync: applyShield + ensurePreInjectCss without browser.storage", () => {
    // early.ts calls these two helpers with zero awaits and no storage.
    // Verify the paint-critical pair works with no browser globals.
    const hadBrowser = "browser" in globalThis;
    const previousBrowser = (globalThis as { browser?: unknown }).browser;
    // Ensure storage is not available / not required
    delete (globalThis as { browser?: unknown }).browser;

    try {
      const shieldOk = applyShield();
      const preinjectOk = ensurePreInjectCss();

      expect(shieldOk).toBe(true);
      expect(preinjectOk).toBe(true);
      expect(isShieldActive()).toBe(true);
      expect(isPreInjectApplied()).toBe(true);
      expect(document.getElementById(SHIELD_ID)).not.toBeNull();
      expect(document.getElementById(PREINJECT_ID)).not.toBeNull();
    } finally {
      if (hadBrowser) {
        (globalThis as { browser?: unknown }).browser = previousBrowser;
      }
    }
  });
});
