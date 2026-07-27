// tests/unit/page-policy.test.ts
//
// Shared page policy: document themeability + enable/exclude merge.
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

function baseSettings(overrides: Partial<Settings> = {}): Settings {
  return {
    ...DEFAULTS,
    ...overrides,
    perSite: overrides.perSite ?? {},
    excludeRegex: overrides.excludeRegex ?? [],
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

  it("per-site enabled: false → shouldApply false", () => {
    const { shouldApply, effective } = resolvePagePolicy(
      baseSettings({
        enabled: true,
        perSite: { "https://example.com": { enabled: false } },
      }),
      url
    );
    expect(shouldApply).toBe(false);
    expect(effective.enabled).toBe(false);
  });

  it("per-site enabled: true while global false → shouldApply true", () => {
    const { shouldApply, effective } = resolvePagePolicy(
      baseSettings({
        enabled: false,
        perSite: { "https://example.com": { enabled: true } },
      }),
      url
    );
    expect(shouldApply).toBe(true);
    expect(effective.enabled).toBe(true);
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

  it("exclude wins over per-site enabled: true", () => {
    const { shouldApply, excluded, effective } = resolvePagePolicy(
      baseSettings({
        enabled: false,
        perSite: {
          "https://example.com": { enabled: true, exclude: true },
        },
      }),
      url
    );
    expect(effective.enabled).toBe(true);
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

  it("uses port-preserving origin for perSite keys (not originFromUrl)", () => {
    const portUrl = "https://example.com:8443/app";
    const withPort = resolvePagePolicy(
      baseSettings({
        enabled: false,
        perSite: { "https://example.com:8443": { enabled: true } },
      }),
      portUrl
    );
    expect(withPort.shouldApply).toBe(true);
    expect(withPort.effective.enabled).toBe(true);

    // Key without port must not match a ported URL
    const withoutPortKey = resolvePagePolicy(
      baseSettings({
        enabled: false,
        perSite: { "https://example.com": { enabled: true } },
      }),
      portUrl
    );
    expect(withoutPortKey.shouldApply).toBe(false);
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

describe("onSettingsLoadFailure", () => {
  it("early leaves optimistic shell; main aborts", () => {
    expect(onSettingsLoadFailure("early")).toBe("leave-optimistic");
    expect(onSettingsLoadFailure("main")).toBe("abort");
  });
});
