// tests/unit/dark-detection-content-first.test.ts
//
// Content-first dark detection: light content must win over dark roots
// (recipe-site false positive: white article, dark html/body → must be LIGHT).

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { JSDOM } from "jsdom";
import { isAlreadyDarkTheme, decideFromBuckets } from "../../src/utils/dark-detection";

function installDom(html: string): JSDOM {
  const dom = new JSDOM(html, {
    url: "https://recipe.example/",
    pretendToBeVisual: true,
  });
  global.document = dom.window.document;
  global.window = dom.window as unknown as Window & typeof globalThis;
  global.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);

  Object.defineProperty(dom.window, "innerWidth", {
    value: 1024,
    configurable: true,
  });
  Object.defineProperty(dom.window, "innerHeight", {
    value: 768,
    configurable: true,
  });

  // Large rects so samples get meaningful weights (mirrors performance test helper)
  dom.window.Element.prototype.getBoundingClientRect = function (this: Element) {
    const tag = (this as HTMLElement).tagName;
    if (tag === "HTML" || tag === "BODY") {
      return {
        width: 1024,
        height: 768,
        top: 0,
        left: 0,
        right: 1024,
        bottom: 768,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect;
    }
    return {
      width: 800,
      height: 600,
      top: 0,
      left: 0,
      right: 800,
      bottom: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect;
  };

  return dom;
}

describe("decideFromBuckets (pure policy)", () => {
  it("content light + roots dark → light (recipe false-positive shape)", () => {
    // Mirrors log: roots weight ~3+3 dark, article 0.5 light — old model said dark
    const content = { darkWeight: 0, totalWeight: 0.5, count: 1 };
    const root = { darkWeight: 6, totalWeight: 6, count: 2 };
    expect(decideFromBuckets(content, root)).toBe(false);
  });

  it("content dark majority → dark", () => {
    const content = { darkWeight: 2.5, totalWeight: 3, count: 3 };
    const root = { darkWeight: 0, totalWeight: 2, count: 2 };
    expect(decideFromBuckets(content, root)).toBe(true);
  });

  it("root-only needs high confidence to call dark", () => {
    // 50% dark roots — not enough for root-only path
    expect(
      decideFromBuckets(
        { darkWeight: 0, totalWeight: 0, count: 0 },
        { darkWeight: 1, totalWeight: 2, count: 2 }
      )
    ).toBe(false);

    // Both roots dark → 100% ≥ 75%
    expect(
      decideFromBuckets(
        { darkWeight: 0, totalWeight: 0, count: 0 },
        { darkWeight: 2, totalWeight: 2, count: 2 }
      )
    ).toBe(true);
  });

  it("color-scheme alone does not force dark", () => {
    expect(
      decideFromBuckets(
        { darkWeight: 0, totalWeight: 0, count: 0 },
        { darkWeight: 0, totalWeight: 0, count: 0 },
        "dark"
      )
    ).toBe(false);
  });
});

describe("isAlreadyDarkTheme content-first (DOM)", () => {
  let dom: JSDOM;

  afterEach(() => {
    dom?.window.close();
    delete (global as { document?: Document }).document;
    delete (global as { window?: Window & typeof globalThis }).window;
    delete (global as { getComputedStyle?: typeof getComputedStyle }).getComputedStyle;
  });

  it("recipe-like: white article, dark html/body shells → LIGHT (not already dark)", () => {
    // Ground truth: site CSS is white; roots may still compute dark (shell / pollution).
    // Content-first must not passive-skip.
    dom = installDom(`<!DOCTYPE html>
      <html style="background-color: rgb(10, 10, 10);">
        <head></head>
        <body style="background-color: rgb(26, 26, 26); color: #212529;">
          <article class="comment" style="background-color: rgb(249, 249, 249);">
            <h1>White recipe</h1>
            <p>Ingredients…</p>
          </article>
        </body>
      </html>`);

    expect(isAlreadyDarkTheme()).toBe(false);
  });

  it("real light site matching disabled-plugin CSS (body #fff) → LIGHT", () => {
    dom = installDom(`<!DOCTYPE html>
      <html>
        <head>
          <style>
            body {
              margin: 0;
              color: #212529;
              background-color: #fff;
            }
            article { background-color: #fff; }
          </style>
        </head>
        <body>
          <article class="comment">
            <h1>Recipe</h1>
          </article>
        </body>
      </html>`);

    expect(isAlreadyDarkTheme()).toBe(false);
  });

  it("dark content surfaces → already dark", () => {
    dom = installDom(`<!DOCTYPE html>
      <html style="background-color: rgb(20, 20, 20);">
        <body style="background-color: rgb(20, 20, 20);">
          <main style="background-color: rgb(18, 18, 18);">
            <article style="background-color: rgb(22, 22, 22);">Dark app</article>
          </main>
        </body>
      </html>`);

    expect(isAlreadyDarkTheme()).toBe(true);
  });

  it("does not sample FOUC shell colors when renamed preinject/shield still in DOM", () => {
    // Callers rename ids so the old guard is skipped; sheets must still be disabled
    // so body #fff wins over injected #1a1a1a.
    dom = installDom(`<!DOCTYPE html>
      <html>
        <head></head>
        <body style="background-color: #fff; color: #212529;">
          <article class="comment" style="background-color: #f9f9f9;">Recipe</article>
        </body>
      </html>`);

    const pre = document.createElement("style");
    pre.id = "_udr-preinject-hidden";
    pre.textContent =
      "html, body { background-color: #1a1a1a !important; color: #e0e0e0 !important; }";
    document.documentElement.prepend(pre);

    const shield = document.createElement("style");
    shield.id = "_udr-shield-detection";
    shield.textContent =
      "html { background-color: #0a0a0a !important; filter: brightness(10%) !important; }";
    document.documentElement.prepend(shield);

    // With sheets disabled during probe, site remains light
    expect(isAlreadyDarkTheme()).toBe(false);
  });
});
