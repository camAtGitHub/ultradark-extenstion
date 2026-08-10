// tests/unit/page-policy.test.ts
//
// Shared page policy: document themeability + enable/exclude/activation merge.
// Imports production exports only — no mirrored merge logic.
//
// Residual: full index.ts storage-fail abort is not unit-imported (worker side
// effects). Fail-safe decision is covered via onSettingsLoadFailure pure helper.

import { describe, it, expect } from "vitest";
import { JSDOM } from "jsdom";
import {
  isThemeableDocument,
  onSettingsLoadFailure,
  resolvePagePolicy,
} from "../../src/content/page-policy";
import type { Settings, SiteOverride } from "../../src/types/settings";
import { DEFAULTS } from "../../src/utils/defaults";
import { withinWindow } from "../../src/utils/schedule-window";
import {
  deleteSiteOverride,
  isAlwaysApplyDark,
  isMeaningfulSiteOverride,
  lookupSiteOverride,
  normalizeSiteOverride,
  originsDualMatch,
  resolveActivation,
  shouldBroadcastNightReeval,
  writeSiteOverride,
} from "../../src/utils/site-override";
import { originFromUrl } from "../../src/utils/storage";

function baseSettings(overrides: Partial<Settings> = {}): Settings {
  return {
    ...DEFAULTS,
    ...overrides,
    perSite: overrides.perSite ?? {},
    excludeRegex: overrides.excludeRegex ?? [],
    schedule: overrides.schedule ?? { ...DEFAULTS.schedule },
  };
}

function makeDom(url = "https://example.com/page"): JSDOM {
  return new JSDOM(`<!DOCTYPE html><html><head></head><body><h1>Hi</h1></body></html>`, {
    url,
    pretendToBeVisual: true,
  });
}

/** JSDOM exposes contentType as a getter-only property — redefine for tests. */
function setContentType(doc: Document, contentType: string): void {
  Object.defineProperty(doc, "contentType", {
    configurable: true,
    enumerable: true,
    get: () => contentType,
  });
}

describe("isThemeableDocument", () => {
  it("allows normal HTML pages", () => {
    const dom = makeDom("https://example.com/article");
    setContentType(dom.window.document, "text/html");
    expect(isThemeableDocument(dom.window.document, dom.window.location)).toBe(true);
    dom.window.close();
  });

  it("allows application/xhtml+xml", () => {
    const dom = makeDom("https://example.com/doc.xhtml");
    setContentType(dom.window.document, "application/xhtml+xml");
    expect(isThemeableDocument(dom.window.document, dom.window.location)).toBe(true);
    dom.window.close();
  });

  it("allows text/html with charset parameter", () => {
    const dom = makeDom("https://example.com/page");
    setContentType(dom.window.document, "text/html; charset=utf-8");
    expect(isThemeableDocument(dom.window.document, dom.window.location)).toBe(true);
    dom.window.close();
  });

  it("rejects image content types (raw camera / image documents)", () => {
    const dom = makeDom("https://camera.local/stream");
    setContentType(dom.window.document, "image/jpeg");
    expect(isThemeableDocument(dom.window.document, dom.window.location)).toBe(false);
    dom.window.close();
  });

  it("rejects multipart MJPEG stream content types", () => {
    const dom = makeDom("https://camera.local/video.cgi");
    setContentType(dom.window.document, "multipart/x-mixed-replace");
    expect(isThemeableDocument(dom.window.document, dom.window.location)).toBe(false);
    dom.window.close();
  });

  it("rejects video content types", () => {
    const dom = makeDom("https://cdn.example.com/clip");
    setContentType(dom.window.document, "video/mp4");
    expect(isThemeableDocument(dom.window.document, dom.window.location)).toBe(false);
    dom.window.close();
  });

  it("rejects image/svg+xml and application/xml", () => {
    for (const ct of ["image/svg+xml", "application/xml", "text/xml"]) {
      const dom = makeDom("https://example.com/doc");
      setContentType(dom.window.document, ct);
      expect(isThemeableDocument(dom.window.document, dom.window.location)).toBe(false);
      dom.window.close();
    }
  });

  it("rejects MIME substring traps that are not real HTML", () => {
    // Anchored allowlist must not match text/htmlish or application/vnd.ms-htmlhelp
    for (const ct of ["text/htmlish", "application/vnd.ms-htmlhelp", "xhtml+xml"]) {
      const dom = makeDom("https://example.com/doc");
      setContentType(dom.window.document, ct);
      expect(isThemeableDocument(dom.window.document, dom.window.location)).toBe(false);
      dom.window.close();
    }
  });

  it("allows HTML contentType even when path looks like media", () => {
    const dom = makeDom("https://example.com/photo.jpg");
    setContentType(dom.window.document, "text/html");
    expect(isThemeableDocument(dom.window.document, dom.window.location)).toBe(true);
    dom.window.close();
  });

  it("does not false-deny HTML pages with media filenames only in query", () => {
    const dom = makeDom("https://example.com/view?img=foo.png");
    setContentType(dom.window.document, "");
    expect(isThemeableDocument(dom.window.document, dom.window.location)).toBe(true);
    dom.window.close();
  });

  it("rejects bare media file paths when contentType is empty", () => {
    const cases = [
      "https://cam.local/live.mjpeg",
      "https://cam.local/shot.jpg",
      "https://cdn.example.com/a.png",
      "https://files.example.com/doc.pdf",
    ];
    for (const url of cases) {
      const dom = makeDom(url);
      setContentType(dom.window.document, "");
      expect(isThemeableDocument(dom.window.document, dom.window.location)).toBe(false);
      dom.window.close();
    }
  });

  it("allows empty contentType + non-media path", () => {
    const dom = makeDom("https://example.com/article/read");
    setContentType(dom.window.document, "");
    expect(isThemeableDocument(dom.window.document, dom.window.location)).toBe(true);
    dom.window.close();
  });

  it.each([
    "about:",
    "view-source:",
    "chrome:",
    "resource:",
    "moz-extension:",
    "chrome-extension:",
  ])("rejects denylisted protocol %s", (protocol: string) => {
    const dom = makeDom("https://example.com/");
    const fakeLoc = {
      protocol,
      pathname: "/",
      search: "",
      href: `${protocol}//x`,
    } as Location;
    expect(isThemeableDocument(dom.window.document, fakeLoc)).toBe(false);
    dom.window.close();
  });

  it("rejects application/pdf contentType", () => {
    const dom = makeDom("https://files.example.com/report");
    setContentType(dom.window.document, "application/pdf");
    expect(isThemeableDocument(dom.window.document, dom.window.location)).toBe(false);
    dom.window.close();
  });
});

describe("resolvePagePolicy", () => {
  const url = "https://example.com/page";

  it("global disabled → shouldApply false", () => {
    const { shouldApply, effective, excluded } = resolvePagePolicy(
      baseSettings({ enabled: false }),
      url
    );
    expect(shouldApply).toBe(false);
    expect(effective.enabled).toBe(false);
    expect(excluded).toBe(false);
  });

  it("global enabled → shouldApply true", () => {
    const { shouldApply, effective } = resolvePagePolicy(baseSettings({ enabled: true }), url);
    expect(shouldApply).toBe(true);
    expect(effective.enabled).toBe(true);
  });

  it("per-site activation disabled → shouldApply false", () => {
    const { shouldApply, excluded } = resolvePagePolicy(
      baseSettings({
        enabled: true,
        perSite: { "https://example.com": { activation: "disabled" } },
      }),
      url
    );
    expect(shouldApply).toBe(false);
    expect(excluded).toBe(true);
  });

  it("legacy per-site enabled: false alone is inherit (not force-off)", () => {
    // Old options "Use global setting" wrote enabled:false without exclude.
    const { shouldApply } = resolvePagePolicy(
      baseSettings({
        enabled: true,
        perSite: { "https://example.com": { enabled: false } },
      }),
      url
    );
    expect(shouldApply).toBe(true);
  });

  it("global off + per-site always → shouldApply false (master hard gate)", () => {
    const { shouldApply } = resolvePagePolicy(
      baseSettings({
        enabled: false,
        perSite: {
          "https://example.com": { activation: "always", enabled: true },
        },
      }),
      url
    );
    expect(shouldApply).toBe(false);
  });

  it("legacy per-site enabled: true while global false → shouldApply false", () => {
    const { shouldApply } = resolvePagePolicy(
      baseSettings({
        enabled: false,
        perSite: { "https://example.com": { enabled: true } },
      }),
      url
    );
    expect(shouldApply).toBe(false);
  });

  it("per-site exclude → excluded true, shouldApply false", () => {
    const { shouldApply, excluded } = resolvePagePolicy(
      baseSettings({
        enabled: true,
        perSite: { "https://example.com": { exclude: true } },
      }),
      url
    );
    expect(excluded).toBe(true);
    expect(shouldApply).toBe(false);
  });

  it("exclude wins over per-site always", () => {
    const { shouldApply, excluded } = resolvePagePolicy(
      baseSettings({
        enabled: true,
        perSite: {
          "https://example.com": { activation: "always", exclude: true },
        },
      }),
      url
    );
    expect(excluded).toBe(true);
    expect(shouldApply).toBe(false);
  });

  it("excludeRegex match → shouldApply false", () => {
    const { shouldApply, excluded } = resolvePagePolicy(
      baseSettings({
        enabled: true,
        excludeRegex: ["example\\.com"],
      }),
      url
    );
    expect(excluded).toBe(true);
    expect(shouldApply).toBe(false);
  });

  it("activation always + global on → shouldApply true", () => {
    const { shouldApply } = resolvePagePolicy(
      baseSettings({
        enabled: true,
        perSite: { "https://example.com": { activation: "always" } },
      }),
      url
    );
    expect(shouldApply).toBe(true);
  });

  it("activation night outside window → shouldApply false", () => {
    // 23:00–07:00 overnight; 12:00 local is outside
    const noon = new Date(2026, 0, 15, 12, 0, 0);
    const { shouldApply } = resolvePagePolicy(
      baseSettings({
        enabled: true,
        schedule: { enabled: false, start: "23:00", end: "07:00" },
        perSite: { "https://example.com": { activation: "night" } },
      }),
      url,
      noon
    );
    expect(shouldApply).toBe(false);
  });

  it("activation night inside window → shouldApply true (ignores schedule.enabled)", () => {
    const night = new Date(2026, 0, 15, 23, 30, 0);
    const { shouldApply } = resolvePagePolicy(
      baseSettings({
        enabled: true,
        schedule: { enabled: false, start: "23:00", end: "07:00" },
        perSite: { "https://example.com": { activation: "night" } },
      }),
      url,
      night
    );
    expect(shouldApply).toBe(true);
  });

  it("activation night early morning still inside overnight window", () => {
    const early = new Date(2026, 0, 16, 6, 0, 0);
    const { shouldApply } = resolvePagePolicy(
      baseSettings({
        enabled: true,
        schedule: { enabled: false, start: "23:00", end: "07:00" },
        perSite: { "https://example.com": { activation: "night" } },
      }),
      url,
      early
    );
    expect(shouldApply).toBe(true);
  });

  it("per.override merges into effective (brightness etc.)", () => {
    const { effective, shouldApply } = resolvePagePolicy(
      baseSettings({
        enabled: true,
        brightness: 100,
        contrast: 105,
        perSite: {
          "https://example.com": {
            override: { brightness: 80, contrast: 120 },
          },
        },
      }),
      url
    );
    expect(shouldApply).toBe(true);
    expect(effective.brightness).toBe(80);
    expect(effective.contrast).toBe(120);
    // Non-overridden fields stay from base
    expect(effective.mode).toBe(DEFAULTS.mode);
  });

  it("ignores non-plain-object per.override shapes", () => {
    const shapes: unknown[] = [null, ["brightness"], "bad", 42];
    for (const override of shapes) {
      const settings = baseSettings({
        enabled: true,
        brightness: DEFAULTS.brightness,
        perSite: {
          "https://example.com": { override: override as SiteOverride["override"] },
        },
      });
      expect(() => resolvePagePolicy(settings, url)).not.toThrow();
      const { effective, shouldApply } = resolvePagePolicy(settings, url);
      expect(shouldApply).toBe(true);
      expect(effective.brightness).toBe(DEFAULTS.brightness);
    }
  });

  it("bad URL does not throw", () => {
    expect(() => resolvePagePolicy(baseSettings({ enabled: true }), "not a url")).not.toThrow();
    const { shouldApply, per, excluded } = resolvePagePolicy(
      baseSettings({ enabled: true }),
      "not a url"
    );
    expect(per).toEqual({});
    expect(excluded).toBe(false);
    expect(shouldApply).toBe(true);
  });

  it("bad URL still applies excludeRegex", () => {
    const { shouldApply, excluded } = resolvePagePolicy(
      baseSettings({
        enabled: true,
        excludeRegex: ["not a url"],
      }),
      "not a url"
    );
    expect(excluded).toBe(true);
    expect(shouldApply).toBe(false);
  });

  it("uses port-preserving origin for perSite keys", () => {
    const portUrl = "https://example.com:8443/app";
    const withPort = resolvePagePolicy(
      baseSettings({
        enabled: true,
        perSite: { "https://example.com:8443": { activation: "always" } },
      }),
      portUrl
    );
    expect(withPort.shouldApply).toBe(true);
    expect(withPort.per.activation).toBe("always");
  });

  it("dual-reads legacy hostname-only keys for non-default ports", () => {
    const portUrl = "https://example.com:8443/app";
    // Pre-unification writers stored protocol//hostname without port
    const policy = resolvePagePolicy(
      baseSettings({
        enabled: true,
        perSite: { "https://example.com": { activation: "disabled" } },
      }),
      portUrl
    );
    expect(policy.per.activation).toBe("disabled");
    expect(policy.shouldApply).toBe(false);
  });

  it("empty {} at canonical does not block legacy dual-read", () => {
    const portUrl = "https://example.com:8443/app";
    const policy = resolvePagePolicy(
      baseSettings({
        enabled: true,
        perSite: {
          "https://example.com:8443": {},
          "https://example.com": { activation: "disabled", override: { brightness: 70 } },
        },
      }),
      portUrl
    );
    expect(policy.per.activation).toBe("disabled");
    expect(policy.effective.brightness).toBe(70);
    expect(policy.shouldApply).toBe(false);
  });

  it("prefers meaningful canonical origin when both keys exist", () => {
    const portUrl = "https://example.com:8443/app";
    const policy = resolvePagePolicy(
      baseSettings({
        enabled: true,
        perSite: {
          "https://example.com:8443": { activation: "always", override: { brightness: 50 } },
          "https://example.com": { activation: "disabled", override: { brightness: 90 } },
        },
      }),
      portUrl
    );
    expect(policy.per.activation).toBe("always");
    expect(policy.effective.brightness).toBe(50);
    expect(policy.shouldApply).toBe(true);
  });

  it("hard gate × night inside window still false when master off", () => {
    const night = new Date(2026, 0, 15, 23, 30, 0);
    const { shouldApply } = resolvePagePolicy(
      baseSettings({
        enabled: false,
        schedule: { enabled: false, start: "23:00", end: "07:00" },
        perSite: { "https://example.com": { activation: "night" } },
      }),
      url,
      night
    );
    expect(shouldApply).toBe(false);
  });

  it("activation night works when schedule.enabled is true", () => {
    const night = new Date(2026, 0, 15, 23, 30, 0);
    const noon = new Date(2026, 0, 15, 12, 0, 0);
    const base = baseSettings({
      enabled: true,
      schedule: { enabled: true, start: "23:00", end: "07:00" },
      perSite: { "https://example.com": { activation: "night" } },
    });
    expect(resolvePagePolicy(base, url, night).shouldApply).toBe(true);
    expect(resolvePagePolicy(base, url, noon).shouldApply).toBe(false);
  });

  it("override.enabled does not flip effective.enabled under hard gate", () => {
    const { effective, shouldApply } = resolvePagePolicy(
      baseSettings({
        enabled: false,
        perSite: {
          "https://example.com": {
            activation: "always",
            override: { enabled: true, brightness: 80 },
          },
        },
      }),
      url
    );
    expect(shouldApply).toBe(false);
    expect(effective.enabled).toBe(false);
    expect(effective.brightness).toBe(80);
  });

  it("coerces non-array excludeRegex without throwing", () => {
    const settings = {
      ...baseSettings({ enabled: true }),
      excludeRegex: "not-an-array" as unknown as string[],
    };
    expect(() => resolvePagePolicy(settings, url)).not.toThrow();
    expect(resolvePagePolicy(settings, url).shouldApply).toBe(true);
  });

  it("two consecutive resolvePagePolicy excludeRegex /gi both return excluded", () => {
    const settings = baseSettings({
      enabled: true,
      excludeRegex: ["/example\\.com/gi"],
    });
    const first = resolvePagePolicy(settings, url);
    const second = resolvePagePolicy(settings, url);
    expect(first.excluded).toBe(true);
    expect(first.shouldApply).toBe(false);
    expect(second.excluded).toBe(true);
    expect(second.shouldApply).toBe(false);
  });
});

describe("withinWindow", () => {
  it("overnight 23:00–07:00 includes late night", () => {
    const t = new Date(2026, 0, 15, 23, 30, 0);
    expect(withinWindow("23:00", "07:00", t)).toBe(true);
  });

  it("overnight 23:00–07:00 includes early morning", () => {
    const t = new Date(2026, 0, 16, 6, 59, 0);
    expect(withinWindow("23:00", "07:00", t)).toBe(true);
  });

  it("overnight 23:00–07:00 excludes midday", () => {
    const t = new Date(2026, 0, 15, 12, 0, 0);
    expect(withinWindow("23:00", "07:00", t)).toBe(false);
  });

  it("overnight ends at end (exclusive)", () => {
    const t = new Date(2026, 0, 16, 7, 0, 0);
    expect(withinWindow("23:00", "07:00", t)).toBe(false);
  });

  it("start is inclusive", () => {
    const t = new Date(2026, 0, 15, 23, 0, 0);
    expect(withinWindow("23:00", "07:00", t)).toBe(true);
  });

  it("same-day window: start inclusive, end exclusive", () => {
    const atStart = new Date(2026, 0, 15, 9, 0, 0);
    const inside = new Date(2026, 0, 15, 10, 0, 0);
    const atEnd = new Date(2026, 0, 15, 17, 0, 0);
    const outside = new Date(2026, 0, 15, 18, 0, 0);
    expect(withinWindow("09:00", "17:00", atStart)).toBe(true);
    expect(withinWindow("09:00", "17:00", inside)).toBe(true);
    expect(withinWindow("09:00", "17:00", atEnd)).toBe(false);
    expect(withinWindow("09:00", "17:00", outside)).toBe(false);
  });

  it("invalid times fall back to 23:00–07:00", () => {
    const night = new Date(2026, 0, 15, 23, 30, 0);
    const noon = new Date(2026, 0, 15, 12, 0, 0);
    expect(withinWindow("bad", "xx", night)).toBe(true);
    expect(withinWindow("bad", "xx", noon)).toBe(false);
  });
});

describe("normalizeSiteOverride / resolveActivation", () => {
  it("maps exclude → disabled", () => {
    const n = normalizeSiteOverride({ exclude: true });
    expect(n.activation).toBe("disabled");
    expect(resolveActivation(n)).toBe("disabled");
  });

  it("maps enabled: true → always", () => {
    const n = normalizeSiteOverride({ enabled: true });
    expect(n.activation).toBe("always");
    expect(resolveActivation(n)).toBe("always");
  });

  it("does not map enabled: false alone to disabled", () => {
    const n = normalizeSiteOverride({ enabled: false, exclude: false });
    expect(n.activation).toBeUndefined();
    expect(resolveActivation(n)).toBe("inherit");
  });

  it("maps forceDarkMode → always-apply", () => {
    const n = normalizeSiteOverride({ forceDarkMode: true });
    expect(n.darkApply).toBe("always-apply");
  });

  it("keeps explicit activation over legacy", () => {
    const n = normalizeSiteOverride({
      activation: "night",
      enabled: true,
      exclude: false,
    });
    expect(n.activation).toBe("night");
  });

  it("exclude wins over enabled: true for resolveActivation", () => {
    expect(resolveActivation({ enabled: true, exclude: true })).toBe("disabled");
  });

  it("does not overwrite explicit skip-dark with forceDarkMode", () => {
    const n = normalizeSiteOverride({
      darkApply: "skip-dark",
      forceDarkMode: true,
    });
    expect(n.darkApply).toBe("skip-dark");
    expect(isAlwaysApplyDark(n)).toBe(false);
  });

  it("treats empty object as non-meaningful", () => {
    expect(isMeaningfulSiteOverride({})).toBe(false);
    expect(isMeaningfulSiteOverride(undefined)).toBe(false);
    expect(isMeaningfulSiteOverride({ override: {} })).toBe(false);
    expect(isMeaningfulSiteOverride({ activation: "night" })).toBe(true);
  });

  it("treats autoWinner-only entry as meaningful", () => {
    expect(isMeaningfulSiteOverride({ autoWinner: "dom-walker" })).toBe(true);
    expect(isMeaningfulSiteOverride({ autoWinner: "chroma-semantic" })).toBe(true);
    expect(isMeaningfulSiteOverride({ autoWinner: "photon-inverter" })).toBe(true);
  });
});

describe("writeSiteOverride autoWinner merge", () => {
  it("merge preserves override knobs when writing autoWinner only", () => {
    const perSite: Record<string, SiteOverride> = {
      "https://example.com": {
        activation: "always",
        override: { mode: "auto", brightness: 90 },
      },
    };
    writeSiteOverride(perSite, "https://example.com", { autoWinner: "chroma-semantic" }, true);
    expect(perSite["https://example.com"]?.autoWinner).toBe("chroma-semantic");
    expect(perSite["https://example.com"]?.override?.brightness).toBe(90);
    expect(perSite["https://example.com"]?.override?.mode).toBe("auto");
    expect(perSite["https://example.com"]?.activation).toBe("always");
  });
});

describe("writeSiteOverride migration", () => {
  it("writes canonical and deletes legacy hostname key", () => {
    const perSite: Record<string, { activation?: string; override?: { brightness?: number } }> = {
      "https://example.com": { activation: "always", override: { brightness: 80 } },
    };
    const key = writeSiteOverride(
      perSite,
      "https://example.com:8443/x",
      { activation: "night", override: { brightness: 90 } },
      false
    );
    expect(key).toBe("https://example.com:8443");
    expect(perSite["https://example.com:8443"]?.activation).toBe("night");
    expect(perSite["https://example.com:8443"]?.override?.brightness).toBe(90);
    expect(perSite["https://example.com"]).toBeUndefined();
  });

  it("lookup prefers origin over legacy when both meaningful", () => {
    const perSite = {
      "https://example.com:8443": { activation: "always" as const },
      "https://example.com": { activation: "disabled" as const },
    };
    const looked = lookupSiteOverride(perSite, "https://example.com:8443/app");
    expect(looked.foundKey).toBe("https://example.com:8443");
    expect(looked.per.activation).toBe("always");
  });

  it("deleteSiteOverride removes both canonical and legacy keys", () => {
    const perSite: Record<string, { activation?: string }> = {
      "https://example.com:8443": { activation: "always" },
      "https://example.com": { activation: "disabled" },
    };
    deleteSiteOverride(perSite, "https://example.com:8443/app");
    expect(perSite["https://example.com:8443"]).toBeUndefined();
    expect(perSite["https://example.com"]).toBeUndefined();
  });
});

describe("originsDualMatch", () => {
  it("matches exact and same canonical origin", () => {
    expect(originsDualMatch("https://a.com", "https://a.com")).toBe(true);
    expect(originsDualMatch("https://a.com:8443/x", "https://a.com:8443")).toBe(true);
  });

  it("matches pure hostname-only legacy ↔ ported origin", () => {
    expect(originsDualMatch("http://localhost", "http://localhost:3000")).toBe(true);
    expect(originsDualMatch("http://localhost:3000", "http://localhost")).toBe(true);
    expect(originsDualMatch("https://example.com", "https://example.com:8443")).toBe(true);
  });

  it("does not match two distinct ported origins on the same host", () => {
    expect(originsDualMatch("http://localhost:3000", "http://localhost:5173")).toBe(false);
    expect(originsDualMatch("https://example.com:8443", "https://example.com:9443")).toBe(false);
  });

  it("does not match unrelated hosts", () => {
    expect(originsDualMatch("http://localhost:3000", "http://other:3000")).toBe(false);
    expect(originsDualMatch(null, "http://localhost")).toBe(false);
  });
});

describe("shouldBroadcastNightReeval", () => {
  it("broadcasts on first observation and window edges only", () => {
    const first = shouldBroadcastNightReeval(true, true, null);
    expect(first.broadcast).toBe(true);
    expect(first.nextLast).toBe(true);

    const same = shouldBroadcastNightReeval(true, true, true);
    expect(same.broadcast).toBe(false);
    expect(same.nextLast).toBe(true);

    const edge = shouldBroadcastNightReeval(true, false, true);
    expect(edge.broadcast).toBe(true);
    expect(edge.nextLast).toBe(false);
  });

  it("no broadcast without night sites; resets last", () => {
    const r = shouldBroadcastNightReeval(false, true, true);
    expect(r.broadcast).toBe(false);
    expect(r.nextLast).toBe(null);
  });
});

describe("isAlwaysApplyDark", () => {
  it("always-apply wins", () => {
    expect(isAlwaysApplyDark({ darkApply: "always-apply" })).toBe(true);
  });

  it("explicit skip-dark beats legacy forceDarkMode", () => {
    expect(isAlwaysApplyDark({ darkApply: "skip-dark", forceDarkMode: true })).toBe(false);
  });

  it("legacy forceDarkMode when darkApply missing", () => {
    expect(isAlwaysApplyDark({ forceDarkMode: true })).toBe(true);
    expect(isAlwaysApplyDark({ forceDarkMode: false })).toBe(false);
    expect(isAlwaysApplyDark({})).toBe(false);
  });
});

describe("originFromUrl", () => {
  it("preserves non-default ports (URL.origin)", () => {
    expect(originFromUrl("https://example.com:8443/app")).toBe("https://example.com:8443");
    expect(originFromUrl("https://example.com/app")).toBe("https://example.com");
  });
});

describe("onSettingsLoadFailure", () => {
  it("early leaves optimistic shell; main aborts", () => {
    expect(onSettingsLoadFailure("early")).toBe("leave-optimistic");
    expect(onSettingsLoadFailure("main")).toBe("abort");
  });
});

describe("DEFAULTS schedule", () => {
  it("uses 23:00–07:00 and openSitesPopupByDefault false", () => {
    expect(DEFAULTS.schedule.start).toBe("23:00");
    expect(DEFAULTS.schedule.end).toBe("07:00");
    expect(DEFAULTS.openSitesPopupByDefault).toBe(false);
  });
});
