// tests/unit/photon-inverter-performance.test.ts
import { describe, it, expect } from "vitest";
import { generatePhotonInverterCSS } from "../../src/content/algorithms/photon-inverter";
import type { Settings } from "../../src/types/settings";
import { DEFAULTS } from "../../src/utils/defaults";

/**
 * Phase 3: Photon clean double-flip failsafe
 *
 * CSS generation must stay O(1) / cheap, include invert + media re-invert,
 * and must NOT reintroduce nuclear `body * { background-color: #ffffff }`.
 */
function photonSettings(overrides: Partial<Settings> = {}): Settings {
  return { ...DEFAULTS, mode: "photon-inverter", ...overrides };
}

describe("Photon Inverter - Clean Failsafe CSS (Phase 3)", () => {
  it("generatePhotonInverterCSS includes invert(100%) filter chain", () => {
    const css = generatePhotonInverterCSS(photonSettings());
    expect(css).toContain("invert(100%)");
    expect(css).toMatch(/hue-rotate\(\d+deg\)/);
  });

  it("generatePhotonInverterCSS includes media re-invert selectors", () => {
    const css = generatePhotonInverterCSS(photonSettings());
    expect(css).toContain("img");
    expect(css).toContain("video");
    expect(css).toContain("picture");
    expect(css).toContain("canvas");
    expect(css).toContain("iframe");
    expect(css).toContain("svg");
    expect(css).toContain('[style*="background-image"]');
    expect(css).toContain("filter: invert(100%) hue-rotate(180deg)");
  });

  it("generatePhotonInverterCSS keeps nested-media cancel rule", () => {
    const css = generatePhotonInverterCSS(photonSettings());
    expect(css).toMatch(/:is\(picture,\s*svg/);
    expect(css).toContain("filter: none");
  });

  it("does NOT contain brute-force body * white paint", () => {
    const css = generatePhotonInverterCSS(photonSettings());
    expect(css).not.toContain("Brute Force");
    expect(css).not.toMatch(/body\s*\*:not/);
    // No universal descendant selector forcing white
    expect(css).not.toMatch(/body\s+\*\s*\{[^}]*background-color:\s*#ffffff/i);
    expect(css).not.toMatch(/\*\s*:\s*not\s*\(\s*img\s*\)/);
  });

  it("sets surgical html/body white canvas only (not universal *)", () => {
    const css = generatePhotonInverterCSS(photonSettings());
    expect(css).toMatch(/html\s*\{[^}]*background-color:\s*#ffffff/is);
    expect(css).toMatch(/body\s*\{[^}]*background-color:\s*#ffffff/is);
    expect(css).toContain("min-height: 100vh");
  });

  it("embeds slider adjustments after invert when non-default", () => {
    const css = generatePhotonInverterCSS(
      photonSettings({
        brightness: 80,
        contrast: 120,
        sepia: 15,
        grayscale: 5,
        blueShift: 0,
      })
    );
    expect(css).toContain("invert(100%)");
    expect(css).toContain("hue-rotate(180deg)");
    expect(css).toContain("brightness(80%)");
    expect(css).toContain("contrast(120%)");
    expect(css).toContain("sepia(15%)");
    expect(css).toContain("grayscale(5%)");
  });

  it("generation stays cheap for repeated slider reapply", () => {
    const settings = photonSettings({ brightness: 90 });
    const start = performance.now();
    for (let i = 0; i < 200; i++) {
      generatePhotonInverterCSS(settings);
    }
    const elapsed = performance.now() - start;
    // Pure string build should be well under a frame budget even x200
    expect(elapsed).toBeLessThan(100);
  });
});
