// tests/unit/theme-score.test.ts
// Phase 7: pure dark-theme quality scoring and auto winner selection.

import { describe, it, expect } from "vitest";
import {
  AUTO_SCORE_GOOD,
  isConcreteMode,
  scoreThemeSample,
  selectAutoWinner,
} from "../../src/utils/theme-score";
import type { ThemeScoreSample } from "../../src/utils/theme-score";
import type { ConcreteMode } from "../../src/types/settings";

/** Helper: build N identical samples. */
function nSamples(sample: ThemeScoreSample, n: number): ThemeScoreSample[] {
  return Array.from({ length: n }, () => ({ ...sample }));
}

describe("scoreThemeSample", () => {
  it("returns low score for empty samples", () => {
    expect(scoreThemeSample([])).toBeLessThan(30);
  });

  it("scores a good dark page higher than a still-white page", () => {
    // Dark bg, light text, solid contrast (~12+ is a bit high but clearly dark)
    const goodDark: ThemeScoreSample[] = nSamples(
      { fg: "rgb(220, 220, 220)", bg: "rgb(30, 30, 34)" },
      20
    );
    // Still-white: white bg, dark text (engine failed to darken)
    const stillWhite: ThemeScoreSample[] = nSamples(
      { fg: "rgb(20, 20, 20)", bg: "rgb(255, 255, 255)" },
      20
    );

    const goodScore = scoreThemeSample(goodDark);
    const whiteScore = scoreThemeSample(stillWhite);

    expect(goodScore).toBeGreaterThan(whiteScore);
    expect(goodScore).toBeGreaterThanOrEqual(AUTO_SCORE_GOOD);
    expect(whiteScore).toBeLessThan(50);
  });

  it("penalizes pure-black crush relative to soft dark greys", () => {
    const softDark: ThemeScoreSample[] = nSamples(
      { fg: "rgb(230, 230, 230)", bg: "rgb(28, 28, 32)" },
      16
    );
    const crushed: ThemeScoreSample[] = nSamples(
      { fg: "rgb(255, 255, 255)", bg: "rgb(0, 0, 0)" },
      16
    );

    const softScore = scoreThemeSample(softDark);
    const crushScore = scoreThemeSample(crushed);

    expect(softScore).toBeGreaterThan(crushScore);
  });

  it("returns scores clamped to 0–100", () => {
    const s = scoreThemeSample(nSamples({ fg: "rgb(200, 200, 200)", bg: "rgb(40, 40, 40)" }, 10));
    expect(s).toBeGreaterThanOrEqual(0);
    expect(s).toBeLessThanOrEqual(100);
  });

  it("mixed page scores between pure dark and pure white", () => {
    const mixed: ThemeScoreSample[] = [
      ...nSamples({ fg: "rgb(220, 220, 220)", bg: "rgb(30, 30, 30)" }, 10),
      ...nSamples({ fg: "rgb(20, 20, 20)", bg: "rgb(250, 250, 250)" }, 10),
    ];
    const allDark = nSamples({ fg: "rgb(220, 220, 220)", bg: "rgb(30, 30, 30)" }, 20);
    const allWhite = nSamples({ fg: "rgb(20, 20, 20)", bg: "rgb(250, 250, 250)" }, 20);

    const mixedScore = scoreThemeSample(mixed);
    expect(mixedScore).toBeLessThan(scoreThemeSample(allDark));
    expect(mixedScore).toBeGreaterThan(scoreThemeSample(allWhite));
  });
});

describe("selectAutoWinner", () => {
  it("prefers first trial order mode that meets good threshold", () => {
    const scores: Partial<Record<ConcreteMode, number>> = {
      "dom-walker": 80,
      "chroma-semantic": 90,
      "photon-inverter": 50,
    };
    // Walker is first and already good — do not prefer higher chroma score.
    expect(selectAutoWinner(scores)).toBe("dom-walker");
  });

  it("falls through to higher-scoring later engine when early scores are low", () => {
    const scores: Partial<Record<ConcreteMode, number>> = {
      "dom-walker": 40,
      "chroma-semantic": 85,
      "photon-inverter": 60,
    };
    expect(selectAutoWinner(scores)).toBe("chroma-semantic");
  });

  it("picks highest score when none meet threshold", () => {
    const scores: Partial<Record<ConcreteMode, number>> = {
      "dom-walker": 40,
      "chroma-semantic": 55,
      "photon-inverter": 50,
    };
    expect(selectAutoWinner(scores)).toBe("chroma-semantic");
  });

  it("uses photon floor when scores empty", () => {
    expect(selectAutoWinner({})).toBe("photon-inverter");
  });

  it("respects custom goodThreshold", () => {
    const scores: Partial<Record<ConcreteMode, number>> = {
      "dom-walker": 60,
      "chroma-semantic": 70,
    };
    expect(selectAutoWinner(scores, { goodThreshold: 65 })).toBe("chroma-semantic");
    expect(selectAutoWinner(scores, { goodThreshold: 50 })).toBe("dom-walker");
  });

  it("selection prefers higher score over lower (ordering test)", () => {
    // Simulate trial outcomes: walker mediocre, chroma best, photon mid.
    const scores: Partial<Record<ConcreteMode, number>> = {
      "dom-walker": 45,
      "chroma-semantic": 68,
      "photon-inverter": 50,
    };
    // 68 < default T_good (72) so pick max = chroma
    expect(selectAutoWinner(scores)).toBe("chroma-semantic");
    expect(
      scoreThemeSample(nSamples({ fg: "rgb(220, 220, 220)", bg: "rgb(30, 30, 34)" }, 12))
    ).toBeGreaterThan(
      scoreThemeSample(nSamples({ fg: "rgb(20, 20, 20)", bg: "rgb(255, 255, 255)" }, 12))
    );
  });
});

describe("isConcreteMode", () => {
  it("accepts only the three engines", () => {
    expect(isConcreteMode("photon-inverter")).toBe(true);
    expect(isConcreteMode("dom-walker")).toBe(true);
    expect(isConcreteMode("chroma-semantic")).toBe(true);
    expect(isConcreteMode("auto")).toBe(false);
    expect(isConcreteMode(undefined)).toBe(false);
    expect(isConcreteMode(null)).toBe(false);
    expect(isConcreteMode("")).toBe(false);
  });
});

describe("user explicit mode never auto-overwritten (contract)", () => {
  it("resolveConcreteMode for explicit modes ignores cache", async () => {
    const { resolveConcreteMode } = await import("../../src/content/theme-lifecycle");
    // Explicit photon must stay photon even if site has chroma autoWinner.
    expect(resolveConcreteMode("photon-inverter", "chroma-semantic")).toBe("photon-inverter");
    expect(resolveConcreteMode("dom-walker", "photon-inverter")).toBe("dom-walker");
    expect(resolveConcreteMode("chroma-semantic", "dom-walker")).toBe("chroma-semantic");
  });
});
