// tests/unit/get-settings.test.ts
//
// Integration-style unit test for getSettings: DEFAULTS merge, schedule preserve,
// openSitesPopupByDefault default, and normalizePerSite wiring.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULTS } from "../../src/utils/defaults";

describe("getSettings", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let syncGet: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    syncGet = vi.fn();
    (globalThis as { browser?: unknown }).browser = {
      storage: {
        sync: {
          get: syncGet,
          set: vi.fn().mockResolvedValue(undefined),
        },
      },
    };
  });

  afterEach(() => {
    delete (globalThis as { browser?: unknown }).browser;
    vi.resetModules();
  });

  it("fills openSitesPopupByDefault and schedule defaults when missing", async () => {
    syncGet.mockResolvedValue({
      settings: {
        enabled: true,
        mode: "photon-inverter",
        // schedule and openSitesPopupByDefault intentionally omitted
      },
    });

    const { getSettings } = await import("../../src/utils/storage");
    const s = await getSettings();

    expect(s.openSitesPopupByDefault).toBe(DEFAULTS.openSitesPopupByDefault);
    expect(s.schedule.start).toBe(DEFAULTS.schedule.start);
    expect(s.schedule.end).toBe(DEFAULTS.schedule.end);
    expect(s.schedule.enabled).toBe(DEFAULTS.schedule.enabled);
    expect(s.perSite).toEqual({});
  });

  it("preserves existing schedule times (does not rewrite 21:00)", async () => {
    syncGet.mockResolvedValue({
      settings: {
        enabled: true,
        schedule: { enabled: true, start: "21:00", end: "06:00" },
        openSitesPopupByDefault: true,
      },
    });

    const { getSettings } = await import("../../src/utils/storage");
    const s = await getSettings();

    expect(s.schedule.start).toBe("21:00");
    expect(s.schedule.end).toBe("06:00");
    expect(s.schedule.enabled).toBe(true);
    expect(s.openSitesPopupByDefault).toBe(true);
  });

  it("normalizes legacy perSite entries on read", async () => {
    syncGet.mockResolvedValue({
      settings: {
        enabled: true,
        perSite: {
          "https://example.com": { enabled: true, forceDarkMode: true },
          "https://news.example": { exclude: true },
        },
      },
    });

    const { getSettings } = await import("../../src/utils/storage");
    const s = await getSettings();

    expect(s.perSite["https://example.com"].activation).toBe("always");
    expect(s.perSite["https://example.com"].darkApply).toBe("always-apply");
    expect(s.perSite["https://news.example"].activation).toBe("disabled");
  });

  it("strips legacy amoled and normalizes legacy mode strings", async () => {
    syncGet.mockResolvedValue({
      settings: {
        enabled: true,
        mode: "oklch-cascade",
        amoled: true,
        perSite: {
          "https://legacy.example": {
            override: { mode: "perceptual-remap", brightness: 90 },
          },
        },
      },
    });

    const { getSettings } = await import("../../src/utils/storage");
    const s = await getSettings();

    expect(s.mode).toBe("chroma-semantic");
    expect("amoled" in s).toBe(false);
    expect(s.perSite["https://legacy.example"].override?.mode).toBe("chroma-semantic");
    expect(s.perSite["https://legacy.example"].override?.brightness).toBe(90);
  });
});
