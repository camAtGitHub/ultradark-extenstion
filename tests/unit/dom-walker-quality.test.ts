// tests/unit/dom-walker-quality.test.ts
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { JSDOM } from "jsdom";
import {
  invertLightness,
  rgbToHsl,
  hslToRgb,
  canvasColorForBackground,
  applyDomWalker,
  resetDomWalker,
  WALKER_BASE_STYLE_ID,
  LIGHTNESS_THRESHOLD,
  type RGB,
} from "../../src/content/algorithms/dom-walker";
import type { Settings } from "../../src/types/settings";
import { DEFAULTS } from "../../src/utils/defaults";

function rgb(r: number, g: number, b: number): RGB {
  return { r, g, b };
}

/** Parse "rgb(r, g, b)" from invertLightness result */
function parseResult(s: string | null): RGB | null {
  if (!s) return null;
  const m = /^rgb\((\d+),\s*(\d+),\s*(\d+)\)$/.exec(s);
  if (!m) return null;
  return { r: +m[1], g: +m[2], b: +m[3] };
}

describe("DOM Walker — invertLightness (HSL contract)", () => {
  it("exports threshold 50 mid-tone policy", () => {
    expect(LIGHTNESS_THRESHOLD).toBe(50);
  });

  it("light background (white L≈100) → dark (near black)", () => {
    const out = invertLightness(rgb(255, 255, 255), true);
    const parsed = parseResult(out);
    expect(parsed).not.toBeNull();
    const hsl = rgbToHsl(parsed!.r, parsed!.g, parsed!.b);
    expect(hsl.l).toBeLessThan(10);
  });

  it("light gray background (L>50) → inverted dark gray", () => {
    // rgb(204,204,204) ≈ L 80
    const out = invertLightness(rgb(204, 204, 204), true);
    const parsed = parseResult(out);
    expect(parsed).not.toBeNull();
    const hsl = rgbToHsl(parsed!.r, parsed!.g, parsed!.b);
    // 100 - 80 = 20
    expect(hsl.l).toBeGreaterThan(15);
    expect(hsl.l).toBeLessThan(30);
  });

  it("dark background (L≤50) unchanged → null (no inline write)", () => {
    expect(invertLightness(rgb(0, 0, 0), true)).toBeNull();
    expect(invertLightness(rgb(30, 30, 30), true)).toBeNull();
    // Mid-tone policy: L ≤ threshold leaves bg alone.
    // rgb(127,127,127) has L ≈ 49.8 (strictly ≤ 50). Note: round-trip hslToRgb(0,0,50)
    // yields rgb(128,…) with L ≈ 50.2 which *does* invert — documented threshold is exclusive
    // on the light side (L > 50).
    const midish = rgb(127, 127, 127);
    expect(rgbToHsl(midish.r, midish.g, midish.b).l).toBeLessThanOrEqual(LIGHTNESS_THRESHOLD);
    expect(invertLightness(midish, true)).toBeNull();
  });

  it("dark text (black L≈0) → light (near white)", () => {
    const out = invertLightness(rgb(0, 0, 0), false);
    const parsed = parseResult(out);
    expect(parsed).not.toBeNull();
    const hsl = rgbToHsl(parsed!.r, parsed!.g, parsed!.b);
    expect(hsl.l).toBeGreaterThan(90);
  });

  it("dark gray text (L<50) → light gray", () => {
    // rgb(51,51,51) ≈ L 20
    const out = invertLightness(rgb(51, 51, 51), false);
    const parsed = parseResult(out);
    expect(parsed).not.toBeNull();
    const hsl = rgbToHsl(parsed!.r, parsed!.g, parsed!.b);
    // 100 - 20 = 80
    expect(hsl.l).toBeGreaterThan(70);
    expect(hsl.l).toBeLessThan(90);
  });

  it("light / mid foreground (L≥50) unchanged → null", () => {
    expect(invertLightness(rgb(255, 255, 255), false)).toBeNull();
    expect(invertLightness(rgb(200, 200, 200), false)).toBeNull();
    // rgb(128,128,128) L≈50.2 ≥ threshold → no fg invert
    const midish = rgb(128, 128, 128);
    expect(rgbToHsl(midish.r, midish.g, midish.b).l).toBeGreaterThanOrEqual(LIGHTNESS_THRESHOLD);
    expect(invertLightness(midish, false)).toBeNull();
  });

  it("preserves hue and saturation on bg invert", () => {
    // Pure red at high lightness
    const src = hslToRgb(0, 100, 75);
    const out = invertLightness(src, true);
    const parsed = parseResult(out);
    expect(parsed).not.toBeNull();
    const hsl = rgbToHsl(parsed!.r, parsed!.g, parsed!.b);
    expect(hsl.h).toBeCloseTo(0, 0);
    expect(hsl.s).toBeCloseTo(100, 0);
    expect(hsl.l).toBeCloseTo(25, 0);
  });

  it("preserves hue and saturation on fg invert", () => {
    const src = hslToRgb(210, 80, 25);
    const out = invertLightness(src, false);
    const parsed = parseResult(out);
    expect(parsed).not.toBeNull();
    const hsl = rgbToHsl(parsed!.r, parsed!.g, parsed!.b);
    expect(hsl.h).toBeCloseTo(210, 0);
    expect(hsl.s).toBeCloseTo(80, 0);
    expect(hsl.l).toBeCloseTo(75, 0);
  });

  it("rgbToHsl / hslToRgb round-trip for primary colors", () => {
    for (const c of [rgb(255, 0, 0), rgb(0, 255, 0), rgb(0, 0, 255), rgb(128, 128, 128)]) {
      const hsl = rgbToHsl(c.r, c.g, c.b);
      const back = hslToRgb(hsl.h, hsl.s, hsl.l);
      expect(back.r).toBeCloseTo(c.r, 0);
      expect(back.g).toBeCloseTo(c.g, 0);
      expect(back.b).toBeCloseTo(c.b, 0);
    }
  });
});

describe("DOM Walker — canvasColorForBackground", () => {
  it("transparent → fixed dark canvas", () => {
    expect(canvasColorForBackground("transparent")).toBe("#121212");
    expect(canvasColorForBackground("rgba(0, 0, 0, 0)")).toBe("#121212");
  });

  it("light opaque → inverted dark rgb string", () => {
    const out = canvasColorForBackground("rgb(255, 255, 255)");
    expect(out).toMatch(/^rgb\(/);
    const parsed = parseResult(out);
    expect(parsed).not.toBeNull();
    expect(parsed!.r).toBeLessThan(20);
  });

  it("already-dark opaque → null (no canvas override)", () => {
    expect(canvasColorForBackground("rgb(10, 10, 10)")).toBeNull();
  });
});

describe("DOM Walker — reset clears canvas base + inlines", () => {
  const settings: Settings = { ...DEFAULTS, mode: "dom-walker" };
  let dom: JSDOM;

  function installGlobals(html: string): void {
    dom = new JSDOM(html, { pretendToBeVisual: true });
    const win = dom.window;

    (globalThis as unknown as { document: Document }).document = win.document;
    (globalThis as unknown as { window: Window & typeof globalThis }).window =
      win as unknown as Window & typeof globalThis;
    (globalThis as unknown as { getComputedStyle: typeof getComputedStyle }).getComputedStyle =
      win.getComputedStyle.bind(win);
    (globalThis as unknown as { HTMLElement: typeof HTMLElement }).HTMLElement =
      win.HTMLElement as unknown as typeof HTMLElement;
    (globalThis as unknown as { Element: typeof Element }).Element =
      win.Element as unknown as typeof Element;
    (globalThis as unknown as { Node: typeof Node }).Node = win.Node as unknown as typeof Node;
    (globalThis as unknown as { NodeFilter: typeof NodeFilter }).NodeFilter =
      win.NodeFilter as unknown as typeof NodeFilter;
    (globalThis as unknown as { MutationObserver: typeof MutationObserver }).MutationObserver =
      win.MutationObserver as unknown as typeof MutationObserver;

    // Sync rAF so walk completes inside applyDomWalker
    (
      globalThis as unknown as { requestAnimationFrame: typeof requestAnimationFrame }
    ).requestAnimationFrame = (cb: FrameRequestCallback): number => {
      cb(0);
      return 1;
    };
    (
      globalThis as unknown as { cancelAnimationFrame: typeof cancelAnimationFrame }
    ).cancelAnimationFrame = (): void => {};
    (
      win as unknown as { requestAnimationFrame: typeof requestAnimationFrame }
    ).requestAnimationFrame = globalThis.requestAnimationFrame;
    (win as unknown as { cancelAnimationFrame: typeof cancelAnimationFrame }).cancelAnimationFrame =
      globalThis.cancelAnimationFrame;
  }

  function uninstallGlobals(): void {
    resetDomWalker();
    if (dom) {
      dom.window.close();
    }
    const g = globalThis as unknown as Record<string, unknown>;
    delete g.document;
    delete g.window;
  }

  beforeEach(() => {
    installGlobals(`<!DOCTYPE html><html><head></head><body></body></html>`);
  });

  afterEach(() => {
    uninstallGlobals();
  });

  it("installs #udr-walker-base when html/body bg is light/transparent", () => {
    applyDomWalker(settings);
    const tag = document.getElementById(WALKER_BASE_STYLE_ID);
    expect(tag).not.toBeNull();
    expect(tag!.tagName.toLowerCase()).toBe("style");
    expect(tag!.textContent || "").toMatch(/background-color/i);
  });

  it("reset removes #udr-walker-base", () => {
    applyDomWalker(settings);
    expect(document.getElementById(WALKER_BASE_STYLE_ID)).not.toBeNull();

    resetDomWalker();
    expect(document.getElementById(WALKER_BASE_STYLE_ID)).toBeNull();
  });

  it("reset clears processed inline backgroundColor/color/borderColor", () => {
    document.body.innerHTML = `<div id="card">Hello</div>`;
    const card = document.getElementById("card") as HTMLElement;

    applyDomWalker(settings);

    // Element is in processedElements after walk; plant inlines then reset must clear them
    card.style.backgroundColor = "rgb(1, 2, 3)";
    card.style.color = "rgb(4, 5, 6)";
    card.style.borderColor = "rgb(7, 8, 9)";

    resetDomWalker();

    expect(card.style.backgroundColor).toBe("");
    expect(card.style.color).toBe("");
    expect(card.style.borderColor).toBe("");
    expect(document.getElementById(WALKER_BASE_STYLE_ID)).toBeNull();
  });

  it("reset is safe when never applied", () => {
    // Fresh apply generation only — no applyDomWalker
    uninstallGlobals();
    installGlobals(`<!DOCTYPE html><html><head></head><body></body></html>`);
    expect(() => resetDomWalker()).not.toThrow();
    expect(document.getElementById(WALKER_BASE_STYLE_ID)).toBeNull();
  });

  it("double reset after apply is clean", () => {
    applyDomWalker(settings);
    resetDomWalker();
    resetDomWalker();
    expect(document.getElementById(WALKER_BASE_STYLE_ID)).toBeNull();
  });
});

describe("DOM Walker — DEFAULTS mode is quality default", () => {
  it("DEFAULTS.mode is auto (Phase 7 product default)", () => {
    expect(DEFAULTS.mode).toBe("auto");
  });
});
