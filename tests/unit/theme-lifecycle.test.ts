// tests/unit/theme-lifecycle.test.ts
//
// Phase 2 + 7: pure decision helpers for content-script theme lifecycle.
// Does NOT import full index.ts (worker / browser side effects).

import { describe, it, expect } from "vitest";
import {
  resolveConcreteMode,
  shouldFastReapplySliders,
  shouldSwitchModeOnly,
} from "../../src/content/theme-lifecycle";
import type { ConcreteMode, Mode } from "../../src/types/settings";

describe("resolveConcreteMode", () => {
  it("maps auto without cache to dom-walker (provisional)", () => {
    expect(resolveConcreteMode("auto")).toBe("dom-walker");
    expect(resolveConcreteMode("auto", null)).toBe("dom-walker");
    expect(resolveConcreteMode("auto", undefined)).toBe("dom-walker");
  });

  it("maps auto with cache to cached concrete winner", () => {
    expect(resolveConcreteMode("auto", "chroma-semantic")).toBe("chroma-semantic");
    expect(resolveConcreteMode("auto", "photon-inverter")).toBe("photon-inverter");
    expect(resolveConcreteMode("auto", "dom-walker")).toBe("dom-walker");
  });

  it("leaves concrete modes unchanged (ignores cache)", () => {
    expect(resolveConcreteMode("photon-inverter")).toBe("photon-inverter");
    expect(resolveConcreteMode("dom-walker")).toBe("dom-walker");
    expect(resolveConcreteMode("chroma-semantic")).toBe("chroma-semantic");
    expect(resolveConcreteMode("photon-inverter", "dom-walker")).toBe("photon-inverter");
  });
});

describe("shouldFastReapplySliders", () => {
  it("uses fast path when theme is applied and concrete mode is unchanged", () => {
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

  it("uses fast path when auto and dom-walker share walker without cache", () => {
    expect(
      shouldFastReapplySliders({
        applied: true,
        currentMode: "auto",
        nextMode: "dom-walker",
        darkPolicyChanged: false,
      })
    ).toBe(true);
    expect(
      shouldFastReapplySliders({
        applied: true,
        currentMode: "dom-walker",
        nextMode: "auto",
        darkPolicyChanged: false,
      })
    ).toBe(true);
  });

  it("does not fast-reapply when auto cache is chroma and next is walker", () => {
    expect(
      shouldFastReapplySliders({
        applied: true,
        currentMode: "auto",
        nextMode: "dom-walker",
        darkPolicyChanged: false,
        currentCached: "chroma-semantic",
        nextCached: "chroma-semantic",
      })
    ).toBe(false);
  });

  it("uses fast path for auto→auto with same cache (slider drag, no re-select)", () => {
    expect(
      shouldFastReapplySliders({
        applied: true,
        currentMode: "auto",
        nextMode: "auto",
        darkPolicyChanged: false,
        currentCached: "chroma-semantic",
        nextCached: "chroma-semantic",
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

  it("does not fast-reapply when concrete mode changes", () => {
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

  it("does not fast-reapply when dark policy changed (full tick)", () => {
    expect(
      shouldFastReapplySliders({
        applied: true,
        currentMode: "dom-walker",
        nextMode: "dom-walker",
        darkPolicyChanged: true,
      })
    ).toBe(false);
  });
});

describe("shouldSwitchModeOnly", () => {
  it("switches when applied + shouldApply + concrete modes differ", () => {
    expect(
      shouldSwitchModeOnly({
        applied: true,
        currentMode: "photon-inverter",
        nextMode: "dom-walker",
        shouldApply: true,
        darkPolicyChanged: false,
      })
    ).toBe(true);
    expect(
      shouldSwitchModeOnly({
        applied: true,
        currentMode: "dom-walker",
        nextMode: "chroma-semantic",
        shouldApply: true,
        darkPolicyChanged: false,
      })
    ).toBe(true);
    expect(
      shouldSwitchModeOnly({
        applied: true,
        currentMode: "chroma-semantic",
        nextMode: "photon-inverter",
        shouldApply: true,
        darkPolicyChanged: false,
      })
    ).toBe(true);
  });

  it("switches auto → photon without full tick (Phase 2 path)", () => {
    expect(
      shouldSwitchModeOnly({
        applied: true,
        currentMode: "auto",
        nextMode: "photon-inverter",
        shouldApply: true,
        darkPolicyChanged: false,
        currentCached: "dom-walker",
      })
    ).toBe(true);
  });

  it("switches auto (chroma cache) → walker", () => {
    expect(
      shouldSwitchModeOnly({
        applied: true,
        currentMode: "auto",
        nextMode: "dom-walker",
        shouldApply: true,
        darkPolicyChanged: false,
        currentCached: "chroma-semantic",
      })
    ).toBe(true);
  });

  it("does not switch when concrete modes are equal (auto ↔ walker, no cache)", () => {
    expect(
      shouldSwitchModeOnly({
        applied: true,
        currentMode: "auto",
        nextMode: "dom-walker",
        shouldApply: true,
        darkPolicyChanged: false,
      })
    ).toBe(false);
  });

  it("does not switch when not yet applied (full tick)", () => {
    expect(
      shouldSwitchModeOnly({
        applied: false,
        currentMode: null,
        nextMode: "photon-inverter",
        shouldApply: true,
        darkPolicyChanged: false,
      })
    ).toBe(false);
    expect(
      shouldSwitchModeOnly({
        applied: false,
        currentMode: "photon-inverter",
        nextMode: "dom-walker",
        shouldApply: true,
        darkPolicyChanged: false,
      })
    ).toBe(false);
  });

  it("does not switch when dark policy changed (full tick)", () => {
    expect(
      shouldSwitchModeOnly({
        applied: true,
        currentMode: "photon-inverter",
        nextMode: "dom-walker",
        shouldApply: true,
        darkPolicyChanged: true,
      })
    ).toBe(false);
  });

  it("does not switch when shouldApply is false", () => {
    expect(
      shouldSwitchModeOnly({
        applied: true,
        currentMode: "photon-inverter",
        nextMode: "dom-walker",
        shouldApply: false,
        darkPolicyChanged: false,
      })
    ).toBe(false);
  });

  it("does not switch when mode is unchanged (fast path owns that case)", () => {
    expect(
      shouldSwitchModeOnly({
        applied: true,
        currentMode: "chroma-semantic",
        nextMode: "chroma-semantic",
        shouldApply: true,
        darkPolicyChanged: false,
      })
    ).toBe(false);
  });
});

describe("lifecycle decision table (mutually exclusive paths)", () => {
  type Path = "fast" | "switch" | "tick";

  function decide(args: {
    applied: boolean;
    currentMode: Mode | null;
    nextMode: Mode;
    shouldApply: boolean;
    darkPolicyChanged: boolean;
    currentCached?: ConcreteMode | null;
    nextCached?: ConcreteMode | null;
  }): Path {
    if (
      shouldFastReapplySliders({
        applied: args.applied,
        currentMode: args.currentMode,
        nextMode: args.nextMode,
        darkPolicyChanged: args.darkPolicyChanged,
        currentCached: args.currentCached,
        nextCached: args.nextCached,
      })
    ) {
      return "fast";
    }
    if (shouldSwitchModeOnly(args)) {
      return "switch";
    }
    return "tick";
  }

  it("same mode applied → fast", () => {
    expect(
      decide({
        applied: true,
        currentMode: "dom-walker",
        nextMode: "dom-walker",
        shouldApply: true,
        darkPolicyChanged: false,
      })
    ).toBe("fast");
  });

  it("mode differs when applied → switch", () => {
    expect(
      decide({
        applied: true,
        currentMode: "photon-inverter",
        nextMode: "chroma-semantic",
        shouldApply: true,
        darkPolicyChanged: false,
      })
    ).toBe("switch");
  });

  it("auto → photon when applied → switch (no full tick)", () => {
    expect(
      decide({
        applied: true,
        currentMode: "auto",
        nextMode: "photon-inverter",
        shouldApply: true,
        darkPolicyChanged: false,
        currentCached: "dom-walker",
      })
    ).toBe("switch");
  });

  it("darkPolicyChanged → tick even if mode same", () => {
    expect(
      decide({
        applied: true,
        currentMode: "dom-walker",
        nextMode: "dom-walker",
        shouldApply: true,
        darkPolicyChanged: true,
      })
    ).toBe("tick");
  });

  it("darkPolicyChanged + mode change → tick (not switch)", () => {
    expect(
      decide({
        applied: true,
        currentMode: "photon-inverter",
        nextMode: "dom-walker",
        shouldApply: true,
        darkPolicyChanged: true,
      })
    ).toBe("tick");
  });

  it("!applied → tick", () => {
    expect(
      decide({
        applied: false,
        currentMode: null,
        nextMode: "photon-inverter",
        shouldApply: true,
        darkPolicyChanged: false,
      })
    ).toBe("tick");
  });

  it("auto ↔ walker when applied → fast (same concrete engine, no cache)", () => {
    expect(
      decide({
        applied: true,
        currentMode: "auto",
        nextMode: "dom-walker",
        shouldApply: true,
        darkPolicyChanged: false,
      })
    ).toBe("fast");
  });
});
