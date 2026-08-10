// tests/unit/slider-reapply.test.ts
//
// Regression: popup slider changes must update page filter CSS without a full
// reload. Covers the pure pieces of the reconnect fix:
//   1. buildCss / generatePhotonInverterCSS embed new slider values
//   2. Fast-path decision (applied + same mode → filter-only reapply)
//   3. detectFramework ignores UltraDark's own color-scheme / markers

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { JSDOM } from "jsdom";
import { buildCss } from "../../src/content/style-template";
import { generatePhotonInverterCSS } from "../../src/content/algorithms/photon-inverter";
import { shouldFastReapplySliders } from "../../src/content/theme-lifecycle";
import { detectFramework } from "../../src/utils/native-dark";
import type { Settings } from "../../src/types/settings";
import { DEFAULTS } from "../../src/utils/defaults";

function baseSettings(overrides: Partial<Settings> = {}): Settings {
  return { ...DEFAULTS, ...overrides };
}

describe("Live slider reapply (reconnect)", () => {
  describe("shouldFastReapplySliders decision", () => {
    it("uses fast path when theme is applied and mode is unchanged", () => {
      expect(
        shouldFastReapplySliders({
          applied: true,
          currentMode: "chroma-semantic",
          nextMode: "chroma-semantic",
          darkPolicyChanged: false,
        })
      ).toBe(true);
      expect(
        shouldFastReapplySliders({
          applied: true,
          currentMode: "photon-inverter",
          nextMode: "photon-inverter",
          darkPolicyChanged: false,
        })
      ).toBe(true);
    });

    it("requires full tick when not yet applied", () => {
      expect(
        shouldFastReapplySliders({
          applied: false,
          currentMode: null,
          nextMode: "photon-inverter",
          darkPolicyChanged: false,
        })
      ).toBe(false);
      expect(
        shouldFastReapplySliders({
          applied: false,
          currentMode: "photon-inverter",
          nextMode: "photon-inverter",
          darkPolicyChanged: false,
        })
      ).toBe(false);
    });

    it("requires full tick when mode changes", () => {
      expect(
        shouldFastReapplySliders({
          applied: true,
          currentMode: "photon-inverter",
          nextMode: "chroma-semantic",
          darkPolicyChanged: false,
        })
      ).toBe(false);
      expect(
        shouldFastReapplySliders({
          applied: true,
          currentMode: "chroma-semantic",
          nextMode: "dom-walker",
          darkPolicyChanged: false,
        })
      ).toBe(false);
    });
  });

  describe("non-photon filter CSS (applyFilterCss / buildCss)", () => {
    it("embeds updated brightness, sepia, grayscale, and contrast", () => {
      const before = buildCss({
        brightness: 100,
        contrast: 105,
        sepia: 0,
        grayscale: 0,
        hueRotateDeg: 0,
        invert: false,
      });
      const after = buildCss({
        brightness: 80,
        contrast: 120,
        sepia: 40,
        grayscale: 25,
        hueRotateDeg: 36,
        invert: false,
      });

      expect(before).toContain("brightness(100%)");
      expect(after).toContain("brightness(80%)");
      expect(after).toContain("contrast(120%)");
      expect(after).toContain("sepia(40%)");
      expect(after).toContain("grayscale(25%)");
      expect(after).toContain("hue-rotate(36deg)");
      // Non-photon: adjustments only (no invert chain on html filter)
      expect(after).not.toMatch(/filter:\s*invert\(1\)/);
    });

    it("updates --udr-filter when only sepia changes (simulates live drag)", () => {
      const a = buildCss({
        brightness: 100,
        contrast: 105,
        sepia: 0,
        grayscale: 0,
        hueRotateDeg: 0,
        invert: false,
      });
      const b = buildCss({
        brightness: 100,
        contrast: 105,
        sepia: 55,
        grayscale: 0,
        hueRotateDeg: 0,
        invert: false,
      });

      expect(a).toContain("sepia(0%)");
      expect(b).toContain("sepia(55%)");
      expect(a).not.toEqual(b);
    });
  });

  describe("photon-inverter slider CSS", () => {
    it("includes slider adjustments after inversion when values are non-default", () => {
      const css = generatePhotonInverterCSS(
        baseSettings({
          mode: "photon-inverter",
          brightness: 85,
          contrast: 130,
          sepia: 20,
          grayscale: 10,
          blueShift: 50,
        })
      );

      expect(css).toContain("invert(100%)");
      expect(css).toContain("brightness(85%)");
      expect(css).toContain("contrast(130%)");
      expect(css).toContain("sepia(20%)");
      expect(css).toContain("grayscale(10%)");
      // blueShift 50% → +90deg on top of base 180
      expect(css).toContain("hue-rotate(270deg)");
    });

    it("changes filter string when brightness is dragged (no full algo reset needed)", () => {
      const low = generatePhotonInverterCSS(
        baseSettings({ mode: "photon-inverter", brightness: 70 })
      );
      const high = generatePhotonInverterCSS(
        baseSettings({ mode: "photon-inverter", brightness: 110 })
      );

      expect(low).toContain("brightness(70%)");
      expect(high).toContain("brightness(110%)");
      expect(low).not.toEqual(high);
    });

    it("uses clean double-flip canvas without nuclear body * white paint", () => {
      const css = generatePhotonInverterCSS(baseSettings({ mode: "photon-inverter" }));

      expect(css).toContain("invert(100%)");
      // Media re-invert present
      expect(css).toMatch(/img,\s*video,\s*picture,\s*canvas,\s*iframe,\s*svg/);
      expect(css).toContain("filter: invert(100%) hue-rotate(180deg)");
      // Nested-media cancel kept
      expect(css).toContain("filter: none");
      // Surgical canvas only — not universal descendant white-force
      expect(css).not.toMatch(/body\s*\*:not/);
      expect(css).not.toContain("Brute Force");
      expect(css).not.toMatch(/\*\s*:\s*not\s*\(/);
    });
  });

  describe("detectFramework ignores UltraDark self-markers", () => {
    let dom: JSDOM;

    beforeEach(() => {
      dom = new JSDOM(`<!DOCTYPE html><html><head></head><body></body></html>`);
      global.document = dom.window.document;
      global.window = dom.window as unknown as Window & typeof globalThis;

      (global as { getComputedStyle?: typeof getComputedStyle }).getComputedStyle = (
        el: Element
      ) => {
        const colorScheme =
          el === document.documentElement
            ? (document.documentElement.getAttribute("data-test-color-scheme") ?? "")
            : "";
        return {
          colorScheme,
          getPropertyValue: () => "",
        } as unknown as CSSStyleDeclaration;
      };
    });

    afterEach(() => {
      dom.window.close();
    });

    it("reports darkModeActivated when site has data-theme=dark and UDR is not applied", () => {
      document.documentElement.setAttribute("data-theme", "dark");
      const info = detectFramework();
      expect(info.darkModeActivated).toBe(true);
    });

    it("does NOT treat color-scheme:dark as native when udr-applied is set", () => {
      document.documentElement.setAttribute("udr-applied", "true");
      document.documentElement.setAttribute("data-udr-mode", "chroma-semantic");
      document.documentElement.setAttribute("data-test-color-scheme", "dark");

      const info = detectFramework();
      // Must not short-circuit into "already native dark" — that broke live sliders
      expect(info.darkModeActivated).toBe(false);
    });

    it("does NOT treat data-theme=dark as native when data-udr-mode is set", () => {
      document.documentElement.setAttribute("data-udr-mode", "dom-walker");
      document.documentElement.setAttribute("data-theme", "dark");

      const info = detectFramework();
      expect(info.darkModeActivated).toBe(false);
    });
  });
});
