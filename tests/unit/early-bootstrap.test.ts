// tests/unit/early-bootstrap.test.ts
//
// FOUC early path: media skip + global-disable fast gate must not leave
// brightness dim on pages the plugin should not touch.
// Policy decisions live in page-policy.ts; this file covers orchestration.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { JSDOM } from "jsdom";
import { runEarlyBootstrap, EARLY_ATTR } from "../../src/content/early-bootstrap";
import {
  SHIELD_ID,
  PREINJECT_ID,
  removeShield,
  removePreInjectCss,
} from "../../src/content/instant-shield";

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

describe("runEarlyBootstrap", () => {
  let dom: JSDOM;

  beforeEach(() => {
    dom = makeDom("https://example.com/page");
    global.document = dom.window.document;
    global.window = dom.window as unknown as Window & typeof globalThis;
    setContentType(dom.window.document, "text/html");
  });

  afterEach(() => {
    removeShield();
    removePreInjectCss();
    delete (globalThis as { browser?: unknown }).browser;
    dom.window.close();
    delete (global as { document?: Document }).document;
    delete (global as { window?: Window & typeof globalThis }).window;
  });

  it("applies shield optimistically when storage is unavailable", async () => {
    delete (globalThis as { browser?: unknown }).browser;

    runEarlyBootstrap(document, window.location);

    // Optimistic apply first
    expect(document.documentElement.getAttribute(EARLY_ATTR)).toBe("1");
    expect(document.getElementById(SHIELD_ID)).not.toBeNull();
    expect(document.getElementById(PREINJECT_ID)).not.toBeNull();

    // Await gate settlement (getSettings throws without browser)
    await vi.waitFor(() => {
      // Gate catches and leaves optimistic shell
      expect(document.documentElement.getAttribute(EARLY_ATTR)).toBe("1");
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(document.getElementById(SHIELD_ID)).not.toBeNull();
    expect(document.getElementById(PREINJECT_ID)).not.toBeNull();
    expect(document.documentElement.getAttribute(EARLY_ATTR)).toBe("1");
  });

  it("leaves optimistic shield when storage get rejects", async () => {
    const get = vi.fn().mockRejectedValue(new Error("storage unavailable"));
    (globalThis as { browser: unknown }).browser = {
      storage: { sync: { get } },
    };

    runEarlyBootstrap(document, window.location);
    expect(document.getElementById(SHIELD_ID)).not.toBeNull();

    await vi.waitFor(() => {
      expect(get).toHaveBeenCalled();
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(document.getElementById(SHIELD_ID)).not.toBeNull();
    expect(document.getElementById(PREINJECT_ID)).not.toBeNull();
    expect(document.documentElement.getAttribute(EARLY_ATTR)).toBe("1");
  });

  it("does not apply shield on media documents", () => {
    setContentType(document, "image/jpeg");

    runEarlyBootstrap(document, window.location);

    expect(document.documentElement.getAttribute(EARLY_ATTR)).toBe("skip-media");
    expect(document.getElementById(SHIELD_ID)).toBeNull();
    expect(document.getElementById(PREINJECT_ID)).toBeNull();
  });

  it("removes shield promptly when global enabled is false", async () => {
    const get = vi.fn().mockResolvedValue({
      settings: { enabled: false, perSite: {}, excludeRegex: [] },
    });
    (globalThis as { browser: unknown }).browser = {
      storage: { sync: { get } },
    };

    runEarlyBootstrap(document, window.location);

    // Optimistic apply first
    expect(document.getElementById(SHIELD_ID)).not.toBeNull();

    // Wait for async gate
    await vi.waitFor(() => {
      expect(document.getElementById(SHIELD_ID)).toBeNull();
    });
    expect(document.getElementById(PREINJECT_ID)).toBeNull();
    expect(document.documentElement.getAttribute(EARLY_ATTR)).toBe("gated-off");
    expect(get).toHaveBeenCalledWith("settings");
  });

  it("keeps shield when settings say enabled", async () => {
    const get = vi.fn().mockResolvedValue({
      settings: { enabled: true, perSite: {}, excludeRegex: [] },
    });
    (globalThis as { browser: unknown }).browser = {
      storage: { sync: { get } },
    };

    runEarlyBootstrap(document, window.location);
    await vi.waitFor(() => {
      expect(get).toHaveBeenCalled();
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(document.getElementById(SHIELD_ID)).not.toBeNull();
    expect(document.documentElement.getAttribute(EARLY_ATTR)).toBe("1");
  });

  it("keeps shield when global off but per-site force-on", async () => {
    const get = vi.fn().mockResolvedValue({
      settings: {
        enabled: false,
        perSite: { "https://example.com": { enabled: true } },
        excludeRegex: [],
      },
    });
    (globalThis as { browser: unknown }).browser = {
      storage: { sync: { get } },
    };

    runEarlyBootstrap(document, window.location);
    await vi.waitFor(() => {
      expect(get).toHaveBeenCalled();
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(document.getElementById(SHIELD_ID)).not.toBeNull();
    expect(document.getElementById(PREINJECT_ID)).not.toBeNull();
    expect(document.documentElement.getAttribute(EARLY_ATTR)).toBe("1");
  });

  it("is idempotent when already bootstrapped", () => {
    document.documentElement.setAttribute(EARLY_ATTR, "1");
    runEarlyBootstrap(document, window.location);
    expect(document.getElementById(SHIELD_ID)).toBeNull();
  });

  it("gates off when per-site exclude is set", async () => {
    const get = vi.fn().mockResolvedValue({
      settings: {
        enabled: true,
        perSite: { "https://example.com": { exclude: true } },
        excludeRegex: [],
      },
    });
    (globalThis as { browser: unknown }).browser = {
      storage: { sync: { get } },
    };

    runEarlyBootstrap(document, window.location);
    await vi.waitFor(() => {
      expect(document.documentElement.getAttribute(EARLY_ATTR)).toBe("gated-off");
    });
    expect(document.getElementById(SHIELD_ID)).toBeNull();
  });
});
