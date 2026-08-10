// tests/unit/picture-balance.test.ts
// Table-driven unit tests for pure picture-balance suggestion.

import { describe, it, expect } from "vitest";
import {
  suggestPictureBalance,
  median,
  clamp,
  MAX_BRIGHTNESS_DELTA,
  MAX_CONTRAST_DELTA,
  BRIGHTNESS_MIN,
  BRIGHTNESS_MAX,
  CONTRAST_MIN,
  CONTRAST_MAX,
  type PictureBalanceMetrics,
  type PictureBalanceCurrent,
} from "../../src/utils/picture-balance";

const BASE_CURRENT: PictureBalanceCurrent = {
  brightness: 100,
  contrast: 105,
};

/** Comfortable dark-theme metrics (in-band contrast, OK bg/fg L). */
const OK_METRICS: PictureBalanceMetrics = {
  medianContrast: 6.5,
  medianBgL: 0.1,
  medianFgL: 0.8,
};

describe("picture-balance helpers", () => {
  it("median returns middle of sorted values", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([1])).toBe(1);
    expect(median([])).toBe(0);
  });

  it("clamp bounds values", () => {
    expect(clamp(5, 0, 10)).toBe(5);
    expect(clamp(-1, 0, 10)).toBe(0);
    expect(clamp(99, 0, 10)).toBe(10);
  });
});

describe("suggestPictureBalance", () => {
  const cases: Array<{
    name: string;
    metrics: PictureBalanceMetrics;
    current?: PictureBalanceCurrent;
    assert: (out: { suggestedBrightness: number; suggestedContrast: number }) => void;
  }> = [
    {
      name: "in-band metrics leave contrast at current (no 110 snap)",
      metrics: OK_METRICS,
      assert: (out) => {
        expect(out.suggestedContrast).toBe(BASE_CURRENT.contrast);
        expect(out.suggestedBrightness).toBe(BASE_CURRENT.brightness);
        expect(out.suggestedContrast).not.toBe(110);
      },
    },
    {
      name: "low contrast raises contrast and does not crush brightness",
      metrics: {
        medianContrast: 2.0,
        medianBgL: 0.1,
        medianFgL: 0.8,
      },
      assert: (out) => {
        expect(out.suggestedContrast).toBeGreaterThan(BASE_CURRENT.contrast);
        expect(out.suggestedBrightness).toBeGreaterThanOrEqual(BASE_CURRENT.brightness);
        expect(out.suggestedBrightness).toBeGreaterThan(70);
      },
    },
    {
      name: "high harsh contrast lowers contrast without black brightness",
      metrics: {
        medianContrast: 14,
        medianBgL: 0.1,
        medianFgL: 0.85,
      },
      assert: (out) => {
        expect(out.suggestedContrast).toBeLessThan(BASE_CURRENT.contrast);
        // Must not drive brightness toward pure black
        expect(out.suggestedBrightness).toBeGreaterThanOrEqual(85);
      },
    },
    {
      name: "crushed background raises brightness",
      metrics: {
        medianContrast: 6.5,
        medianBgL: 0.01,
        medianFgL: 0.8,
      },
      assert: (out) => {
        expect(out.suggestedBrightness).toBeGreaterThan(BASE_CURRENT.brightness);
        expect(out.suggestedContrast).toBe(BASE_CURRENT.contrast);
      },
    },
    {
      name: "dim foreground raises brightness",
      metrics: {
        medianContrast: 6.0,
        medianBgL: 0.1,
        medianFgL: 0.4,
      },
      assert: (out) => {
        expect(out.suggestedBrightness).toBeGreaterThan(BASE_CURRENT.brightness);
      },
    },
    {
      name: "glare foreground mildly lowers brightness",
      metrics: {
        medianContrast: 6.0,
        medianBgL: 0.1,
        medianFgL: 0.98,
      },
      assert: (out) => {
        expect(out.suggestedBrightness).toBeLessThan(BASE_CURRENT.brightness);
      },
    },
    {
      name: "per-run brightness delta is capped",
      metrics: {
        medianContrast: 1.0,
        medianBgL: 0.0,
        medianFgL: 0.2,
      },
      assert: (out) => {
        expect(out.suggestedBrightness - BASE_CURRENT.brightness).toBeLessThanOrEqual(
          MAX_BRIGHTNESS_DELTA
        );
        expect(out.suggestedBrightness - BASE_CURRENT.brightness).toBeGreaterThanOrEqual(
          -MAX_BRIGHTNESS_DELTA
        );
      },
    },
    {
      name: "per-run contrast delta is capped",
      metrics: {
        medianContrast: 1.0,
        medianBgL: 0.1,
        medianFgL: 0.8,
      },
      assert: (out) => {
        expect(out.suggestedContrast - BASE_CURRENT.contrast).toBeLessThanOrEqual(
          MAX_CONTRAST_DELTA
        );
        expect(out.suggestedContrast - BASE_CURRENT.contrast).toBeGreaterThanOrEqual(
          -MAX_CONTRAST_DELTA
        );
      },
    },
    {
      name: "output stays within slider ranges at high current",
      metrics: {
        medianContrast: 1.5,
        medianBgL: 0.0,
        medianFgL: 0.3,
      },
      current: { brightness: 120, contrast: 200 },
      assert: (out) => {
        expect(out.suggestedBrightness).toBeLessThanOrEqual(BRIGHTNESS_MAX);
        expect(out.suggestedBrightness).toBeGreaterThanOrEqual(BRIGHTNESS_MIN);
        expect(out.suggestedContrast).toBeLessThanOrEqual(CONTRAST_MAX);
        expect(out.suggestedContrast).toBeGreaterThanOrEqual(CONTRAST_MIN);
      },
    },
    {
      name: "output stays within slider ranges at low current",
      metrics: {
        medianContrast: 16,
        medianBgL: 0.5,
        medianFgL: 0.99,
      },
      current: { brightness: 50, contrast: 50 },
      assert: (out) => {
        expect(out.suggestedBrightness).toBeLessThanOrEqual(BRIGHTNESS_MAX);
        expect(out.suggestedBrightness).toBeGreaterThanOrEqual(BRIGHTNESS_MIN);
        expect(out.suggestedContrast).toBeLessThanOrEqual(CONTRAST_MAX);
        expect(out.suggestedContrast).toBeGreaterThanOrEqual(CONTRAST_MIN);
      },
    },
  ];

  it.each(cases)("$name", ({ metrics, current, assert }) => {
    const out = suggestPictureBalance(metrics, current ?? BASE_CURRENT);
    assert(out);
  });

  it("never returns only contrast=110 as success for OK metrics at 105", () => {
    const out = suggestPictureBalance(OK_METRICS, BASE_CURRENT);
    // Legacy bug: OK path forced BASE_CONTRAST_PERCENTAGE = 110
    expect(out).toEqual({
      suggestedBrightness: 100,
      suggestedContrast: 105,
    });
  });
});
