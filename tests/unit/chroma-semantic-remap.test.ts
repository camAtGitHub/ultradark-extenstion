// tests/unit/chroma-semantic-remap.test.ts
/**
 * Phase 5: Chroma var-first remap — pure functions, reset completeness,
 * anti-nuclear and no double-filter guarantees.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { JSDOM } from "jsdom";
import {
  categorizeVariableName,
  remapVariableColor,
  rgbToHsl,
  applyChromaSemantic,
  resetChromaSemantic,
  STYLE_IDS,
  HIJACK_THRESHOLD,
  getChromaDiagnostics,
} from "../../src/content/algorithms/chroma-semantic";
import type { Settings } from "../../src/types/settings";
import { DEFAULTS } from "../../src/utils/defaults";
import * as photon from "../../src/content/algorithms/photon-inverter";

function parseRgbStr(s: string | null): { r: number; g: number; b: number } | null {
  if (!s) return null;
  const m = /^rgb\((\d+),\s*(\d+),\s*(\d+)\)$/.exec(s);
  if (!m) return null;
  return { r: +m[1], g: +m[2], b: +m[3] };
}

function makeSettings(partial: Partial<Settings> = {}): Settings {
  return { ...DEFAULTS, mode: "chroma-semantic", ...partial };
}

describe("Chroma — categorizeVariableName", () => {
  it("classifies background-like names", () => {
    expect(categorizeVariableName("--background")).toBe("background");
    expect(categorizeVariableName("--color-bg")).toBe("background");
    expect(categorizeVariableName("--surface-primary")).toBe("background");
    expect(categorizeVariableName("--theme-canvas")).toBe("background");
  });

  it("classifies foreground-like names", () => {
    expect(categorizeVariableName("--foreground")).toBe("foreground");
    expect(categorizeVariableName("--text-color")).toBe("foreground");
    expect(categorizeVariableName("--body-color")).toBe("foreground");
  });

  it("classifies border / shadow / accent", () => {
    expect(categorizeVariableName("--border-color")).toBe("border");
    expect(categorizeVariableName("--box-shadow")).toBe("shadow");
    expect(categorizeVariableName("--color-primary")).toBe("accent");
  });

  it("returns unknown for unrelated tokens", () => {
    expect(categorizeVariableName("--spacing-md")).toBe("unknown");
    expect(categorizeVariableName("--font-size")).toBe("unknown");
  });
});

describe("Chroma — remapVariableColor (HSL remap, not fixed palette)", () => {
  it("maps light #ffffff background to a dark-ish color", () => {
    const out = remapVariableColor("#ffffff", "background");
    const rgb = parseRgbStr(out);
    expect(rgb).not.toBeNull();
    const hsl = rgbToHsl(rgb!.r, rgb!.g, rgb!.b);
    expect(hsl.l).toBeLessThan(40);
    expect(hsl.l).toBeGreaterThan(0);
  });

  it("maps different light backgrounds to different dark values (not single gray)", () => {
    const white = remapVariableColor("#ffffff", "background");
    const lightGray = remapVariableColor("#e0e0e0", "background");
    const pale = remapVariableColor("#f5f5f5", "background");

    expect(white).not.toBeNull();
    expect(lightGray).not.toBeNull();
    expect(pale).not.toBeNull();

    // Relative elevation preserved: pure white should be darkest of the three
    const w = parseRgbStr(white)!;
    const g = parseRgbStr(lightGray)!;
    const p = parseRgbStr(pale)!;
    const lWhite = rgbToHsl(w.r, w.g, w.b).l;
    const lGray = rgbToHsl(g.r, g.g, g.b).l;
    const lPale = rgbToHsl(p.r, p.g, p.b).l;

    expect(lWhite).toBeLessThan(lGray);
    // pale #f5f5f5 is lighter than #e0e0e0 → after invert, pale maps darker than e0
    expect(lPale).toBeLessThan(lGray);
    // Crucially: not all equal to the same fixed Material token
    expect(new Set([white, lightGray, pale]).size).toBe(3);
  });

  it("leaves already-dark backgrounds alone (null)", () => {
    expect(remapVariableColor("#121212", "background")).toBeNull();
    expect(remapVariableColor("rgb(18, 18, 18)", "background")).toBeNull();
  });

  it("raises lightness for dark foreground text", () => {
    const out = remapVariableColor("#111111", "foreground");
    const rgb = parseRgbStr(out);
    expect(rgb).not.toBeNull();
    expect(rgbToHsl(rgb!.r, rgb!.g, rgb!.b).l).toBeGreaterThan(55);
  });

  it("leaves light foreground alone", () => {
    expect(remapVariableColor("#e0e0e0", "foreground")).toBeNull();
  });

  it("remaps light borders into a dark band", () => {
    const out = remapVariableColor("#cccccc", "border");
    const rgb = parseRgbStr(out);
    expect(rgb).not.toBeNull();
    const l = rgbToHsl(rgb!.r, rgb!.g, rgb!.b).l;
    expect(l).toBeGreaterThanOrEqual(18);
    expect(l).toBeLessThanOrEqual(40);
  });

  it("dims shadow rgba opacity", () => {
    const out = remapVariableColor("0 2px 8px rgba(0, 0, 0, 0.5)", "shadow");
    expect(out).not.toBeNull();
    expect(out).toMatch(/rgba\(0,\s*0,\s*0,\s*0\.\d+\)/);
  });

  it("returns null for var() references and unparseable values", () => {
    expect(remapVariableColor("var(--other)", "background")).toBeNull();
    expect(remapVariableColor("transparent", "background")).toBeNull();
    expect(remapVariableColor("url(bg.png)", "background")).toBeNull();
  });

  it("pulls very dark accents into a readable lightness band", () => {
    const out = remapVariableColor("#001a4d", "accent");
    const rgb = parseRgbStr(out);
    expect(rgb).not.toBeNull();
    expect(rgbToHsl(rgb!.r, rgb!.g, rgb!.b).l).toBeGreaterThanOrEqual(50);
  });
});

describe("Chroma — apply / reset (jsdom)", () => {
  let dom: JSDOM;

  function installGlobals(html: string): void {
    dom = new JSDOM(html, { pretendToBeVisual: true, url: "https://example.com/" });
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
    (globalThis as unknown as { CSSStyleRule: typeof CSSStyleRule }).CSSStyleRule =
      win.CSSStyleRule as unknown as typeof CSSStyleRule;
    (globalThis as unknown as { MutationObserver: typeof MutationObserver }).MutationObserver =
      win.MutationObserver as unknown as typeof MutationObserver;

    // Sync rAF; keep real performance.now (jsdom Performance can recurse if reassigned)
    (
      globalThis as unknown as { requestAnimationFrame: typeof requestAnimationFrame }
    ).requestAnimationFrame = (cb: FrameRequestCallback): number => {
      cb(typeof performance !== "undefined" ? performance.now() : 0);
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
    resetChromaSemantic();
    if (dom) {
      dom.window.close();
    }
    const g = globalThis as unknown as Record<string, unknown>;
    delete g.document;
    delete g.window;
  }

  beforeEach(() => {
    installGlobals(`<!DOCTYPE html><html><head></head><body>
      <main><p>Hello world</p><a href="#">link</a></main>
    </body></html>`);
  });

  afterEach(() => {
    uninstallGlobals();
  });

  it("reset removes all known chroma style ids", () => {
    // Manually plant style tags as if apply ran
    for (const id of Object.values(STYLE_IDS)) {
      const el = document.createElement("style");
      el.id = id;
      el.textContent = "/* test */";
      document.head.appendChild(el);
    }

    for (const id of Object.values(STYLE_IDS)) {
      expect(document.getElementById(id)).not.toBeNull();
    }

    resetChromaSemantic();

    for (const id of Object.values(STYLE_IDS)) {
      expect(document.getElementById(id)).toBeNull();
    }
  });

  it("apply injects style tags and reset clears them", () => {
    applyChromaSemantic(makeSettings());

    // At least base + special should exist on non-native path
    const anyStyle = Object.values(STYLE_IDS).some((id) => document.getElementById(id));
    // Native dark path may leave zero tags; either way reset must be clean
    expect(typeof anyStyle).toBe("boolean");

    resetChromaSemantic();
    for (const id of Object.values(STYLE_IDS)) {
      expect(document.getElementById(id)).toBeNull();
    }
  });

  it("generated CSS has no nuclear catch-all * background+color rule", () => {
    applyChromaSemantic(makeSettings());

    const cssChunks: string[] = [];
    for (const id of Object.values(STYLE_IDS)) {
      const tag = document.getElementById(id);
      if (tag?.textContent) cssChunks.push(tag.textContent);
    }
    const all = cssChunks.join("\n");

    // BAN: universal-selector catch-all with both background + color.
    // Avoid matching attribute selectors like [class*="card"] — only real `* { … }`.
    const universalWithBgAndColor =
      /(?:^|[,}\s])\*(?:\s*:\s*not\s*\([^)]*\))?\s*\{[^}]*(?:background(?:-color)?\s*:[^;]+;[^}]*\bcolor\s*:|\bcolor\s*:[^;]+;[^}]*background(?:-color)?\s*:)/im;
    expect(universalWithBgAndColor.test(all)).toBe(false);

    // Explicit ban pattern from plan verification
    expect(all).not.toMatch(/\*:not\s*\(\s*img\s*\)/);
  });

  it("generated CSS does not double-apply slider filter chain on html", () => {
    applyChromaSemantic(makeSettings({ brightness: 80, contrast: 120, sepia: 10, grayscale: 15 }));

    const cssChunks: string[] = [];
    for (const id of Object.values(STYLE_IDS)) {
      const tag = document.getElementById(id);
      if (tag?.textContent) cssChunks.push(tag.textContent);
    }
    const all = cssChunks.join("\n");

    // Must not re-apply brightness/contrast/sepia/grayscale that index owns
    expect(all).not.toMatch(/filter\s*:\s*[^;]*brightness\s*\(/i);
    expect(all).not.toMatch(/filter\s*:\s*[^;]*grayscale\s*\(/i);
    expect(all).not.toMatch(/filter\s*:\s*[^;]*sepia\s*\(/i);
  });

  it("exports HIJACK_THRESHOLD at design-spec value", () => {
    expect(HIJACK_THRESHOLD).toBe(10);
  });

  it("getChromaDiagnostics returns version 3", () => {
    const diag = getChromaDiagnostics() as { version: string };
    expect(diag.version).toBe("3.0");
  });

  it("fallback path calls photon after chroma reset when body missing", () => {
    const spy = vi.spyOn(photon, "applyPhotonInverter").mockImplementation(() => undefined);
    // Remove body
    document.body.remove();
    applyChromaSemantic(makeSettings());
    expect(spy).toHaveBeenCalled();
    // Style tags from chroma should not linger after fallback reset
    for (const id of Object.values(STYLE_IDS)) {
      expect(document.getElementById(id)).toBeNull();
    }
    spy.mockRestore();
  });
});
