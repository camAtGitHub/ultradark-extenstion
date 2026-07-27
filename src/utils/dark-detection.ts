// File: src/utils/dark-detection.ts
import { debugSync } from "./logger";
import { parseRgbFast, isTransparentFast, getRelativeLuminance } from "./color-utils";

/** Relative luminance below this counts as a dark surface (WCAG-style 0–1). */
const DARK_THRESHOLD = 0.3;

/** Content surfaces: dark if weighted dark ratio reaches this. */
const CONTENT_DARK_RATIO_THRESHOLD = 0.4;

/**
 * Root-only (html/body) path: higher bar so shell/chrome alone cannot
 * casually mark a light content site as "already dark" (skip-dark false positive).
 */
const ROOT_ONLY_DARK_RATIO_THRESHOLD = 0.75;

const MAX_SAMPLES = 28;

/** Minimum content weight before we trust content-first decision. */
const MIN_CONTENT_WEIGHT = 0.5;

/** Absolute minimum any sample weight path before we treat result as low-confidence. */
const MIN_SAMPLE_WEIGHT = 0.5;

/** Style tag ids UltraDark injects (including temporary renames used during probe). */
const UDR_STYLE_PROBE_IDS = [
  "udr-style",
  "udr-shield",
  "udr-preinject",
  "_udr-shield-detection",
  "_udr-shield-hidden",
  "_udr-preinject-hidden",
] as const;

interface SampleBucket {
  darkWeight: number;
  totalWeight: number;
  count: number;
}

function emptyBucket(): SampleBucket {
  return { darkWeight: 0, totalWeight: 0, count: 0 };
}

/**
 * Temporarily disable UltraDark FOUC / theme stylesheets so getComputedStyle
 * reflects the site's own backgrounds, not our forced dark shell.
 * Callers that only rename IDs leave the CSS active — that is not isolation.
 */
function isStyleElement(el: Element | null): el is HTMLStyleElement {
  // Avoid `instanceof HTMLStyleElement` — not defined in some Node/vitest globals
  return !!el && el.tagName === "STYLE";
}

function withUdrStylesDisabled<T>(fn: () => T): T {
  const disabled: HTMLStyleElement[] = [];

  for (const id of UDR_STYLE_PROBE_IDS) {
    const el = document.getElementById(id);
    if (isStyleElement(el) && !el.disabled) {
      el.disabled = true;
      disabled.push(el);
    }
  }

  // Catch any other udr- / _udr- style tags (algo-specific, etc.)
  document.querySelectorAll("style[id]").forEach((node) => {
    const id = (node as HTMLElement).id || "";
    if (!id.startsWith("udr-") && !id.startsWith("_udr-")) return;
    if (!isStyleElement(node) || node.disabled) return;
    if (disabled.includes(node)) return;
    node.disabled = true;
    disabled.push(node);
  });

  try {
    return fn();
  } finally {
    for (const el of disabled) {
      el.disabled = false;
    }
  }
}

/**
 * Detect whether the page is *already* a dark theme (native / author CSS).
 *
 * Policy (content-first, conservative about TRUE for skip-dark):
 * 1. If content surfaces (main, article, large children, …) have enough samples,
 *    they alone decide. Light content ⇒ light site even if html/body look dark.
 * 2. Roots (html/body) only decide when content evidence is missing — with a
 *    high bar so a dark shell cannot veto a white recipe page.
 * 3. color-scheme alone is not enough to claim "already dark".
 * 4. During the probe, disable UltraDark style tags so we don't sample our FOUC shell.
 *
 * Returns true only when confident the site is already dark (UltraDark should skip).
 * Returns false for light, unknown, or low-confidence (UltraDark may apply).
 */
export function isAlreadyDarkTheme(): boolean {
  const html = document.documentElement;
  const body = document.body;

  debugSync("[UltraDark Dark Detection] ========== DETECTION START ==========");
  debugSync("[UltraDark Dark Detection] URL:", window.location.href);

  if (!html || !body) {
    debugSync("[UltraDark Dark Detection] ⛔ Body/HTML missing. Result: FALSE");
    return false;
  }

  // GUARD: If our final theme markers are present, do not claim "native dark"
  // (would false-passive and block re-apply). FOUC ids may be renamed by callers;
  // sampling still disables those sheets via withUdrStylesDisabled.
  const hasUdrStyle = !!document.getElementById("udr-style");
  const hasUdrPreinject = !!document.getElementById("udr-preinject");
  const hasUdrShield = !!document.getElementById("udr-shield");
  const hasUdrAppliedAttr = html.getAttribute("udr-applied") === "true";

  debugSync("[UltraDark Dark Detection] Checking Extension Markers...");
  if (hasUdrStyle || hasUdrPreinject || hasUdrShield || hasUdrAppliedAttr) {
    debugSync(
      "[UltraDark Dark Detection] ✅ Extension styles detected. Aborting detection to prevent false positives."
    );
    return false;
  }

  return withUdrStylesDisabled(() => probeNativeDarkTheme(html, body));
}

function probeNativeDarkTheme(html: HTMLElement, body: HTMLElement): boolean {
  const colorScheme = window.getComputedStyle(html).colorScheme;
  debugSync("[UltraDark Dark Detection] color-scheme:", colorScheme || "(empty)");

  debugSync("[UltraDark Dark Detection] 🔍 Sampling visual elements for luminance...");

  const content = emptyBucket();
  const root = emptyBucket();
  let skippedTransparent = 0;
  let skippedHidden = 0;

  const resolveEffectiveBackground = (
    el: Element,
    styleMap: Map<Element, CSSStyleDeclaration>
  ): string | null => {
    let current: Element | null = el;
    let hop = 0;
    const MAX_HOPS = 5;

    while (current && hop < MAX_HOPS) {
      const style = styleMap.get(current) ?? window.getComputedStyle(current as Element);
      const bg = style.backgroundColor;
      if (!isTransparentFast(bg)) {
        return bg;
      }
      current = current.parentElement;
      hop++;
    }
    return null;
  };

  const processElement = (
    el: Element,
    source: string,
    styleMap: Map<Element, CSSStyleDeclaration>
  ): void => {
    const bg = resolveEffectiveBackground(el, styleMap);
    if (!bg) {
      skippedTransparent++;
      return;
    }

    const rgb = parseRgbFast(bg);
    if (!rgb) {
      skippedTransparent++;
      return;
    }

    const lum = getRelativeLuminance(rgb.r, rgb.g, rgb.b);
    const rect = el.getBoundingClientRect();
    const area = Math.max(1, rect.width * rect.height);
    const viewport = Math.max(1, window.innerWidth * window.innerHeight);
    // Cap root weight harder so content can outvote chrome (max 1.0 for roots).
    const isRootEl = el === html || el === body;
    const rawWeight = Math.min(3, Math.max(0.5, area / viewport));
    const areaWeight = isRootEl ? Math.min(1, rawWeight) : rawWeight;

    debugSync(
      `[UltraDark Dark Detection] Sample <${el.tagName.toLowerCase()}${
        el.className && typeof el.className === "string" ? "." + el.className.split(" ")[0] : ""
      }> (${source}): RGB(${rgb.r}, ${rgb.g}, ${rgb.b}) | Luminance: ${lum.toFixed(
        3
      )} | Weight: ${areaWeight.toFixed(2)} | bucket=${isRootEl ? "root" : "content"}`
    );

    const bucket = isRootEl ? root : content;
    if (lum < DARK_THRESHOLD) {
      bucket.darkWeight += areaWeight;
    }
    bucket.totalWeight += areaWeight;
    bucket.count += 1;
  };

  // Content-first selectors — do NOT list html/body here; roots sampled separately.
  const contentSelectors = [
    "main",
    '[role="main"]',
    "article",
    ".container",
    "#app",
    "#root",
    ".app-container",
    "header",
    ".navbar",
    ".sidebar",
    ".content",
    ".wrapper",
    ".main-content",
    ".page",
  ];

  const elementsToSample: Array<{ el: Element; source: string }> = [];
  const seen = new Set<Element>();

  // Always include roots in the sample list (separate bucket).
  elementsToSample.push({ el: html, source: "html" });
  seen.add(html);
  elementsToSample.push({ el: body, source: "body" });
  seen.add(body);

  for (const sel of contentSelectors) {
    const elements = document.querySelectorAll(sel);
    elements.forEach((el) => {
      if (seen.has(el) || elementsToSample.length >= MAX_SAMPLES) return;
      // Never put html/body into content via a weird selector match
      if (el === html || el === body) return;
      seen.add(el);
      elementsToSample.push({ el, source: sel });
    });
  }

  for (const child of Array.from(body.children)) {
    if (elementsToSample.length >= MAX_SAMPLES) break;
    if (seen.has(child)) continue;
    seen.add(child);
    elementsToSample.push({ el: child, source: "body-child" });
  }

  const styleCache = new Map<Element, CSSStyleDeclaration>();
  for (const { el, source } of elementsToSample) {
    if (source !== "body" && source !== "html") {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        skippedHidden++;
        continue;
      }
    }
    styleCache.set(el, window.getComputedStyle(el));
  }

  for (const { el, source } of elementsToSample) {
    if (styleCache.has(el)) {
      processElement(el, source, styleCache);
    }
  }

  // Fallback: if no content samples, try more body children
  if (content.count === 0) {
    debugSync("[UltraDark Dark Detection] ⚠️ No content samples. Expanding body-child fallback...");
    const children = Array.from(body.children);
    const limit = Math.min(children.length, 5);
    for (let i = 0; i < limit; i++) {
      const child = children[i];
      if (!styleCache.has(child)) {
        styleCache.set(child, window.getComputedStyle(child));
      }
      processElement(child, `body-child[${i}]`, styleCache);
    }
  }

  debugSync(
    `[UltraDark Dark Detection] Stats: content=${content.count} w=${content.totalWeight.toFixed(
      2
    )} darkW=${content.darkWeight.toFixed(2)} | root=${root.count} w=${root.totalWeight.toFixed(
      2
    )} darkW=${root.darkWeight.toFixed(2)} | skipped transp=${skippedTransparent} hidden=${skippedHidden}`
  );

  return decideFromBuckets(content, root, colorScheme);
}

/**
 * Pure decision policy — content first, roots only as high-bar fallback.
 * Exported for unit tests.
 */
export function decideFromBuckets(
  content: SampleBucket,
  root: SampleBucket,
  colorScheme = ""
): boolean {
  // --- Content-first path ---
  if (content.count >= 1 && content.totalWeight >= MIN_CONTENT_WEIGHT) {
    const contentRatio = content.darkWeight / content.totalWeight;
    debugSync(
      `[UltraDark Dark Detection] 🗳️ Content-first: dark/total=${content.darkWeight.toFixed(
        2
      )}/${content.totalWeight.toFixed(2)} (${(contentRatio * 100).toFixed(0)}%) | roots ignored for majority`
    );

    if (contentRatio >= CONTENT_DARK_RATIO_THRESHOLD) {
      debugSync("[UltraDark Dark Detection] ✅ Result: TRUE (content majority dark)");
      return true;
    }

    debugSync(
      "[UltraDark Dark Detection] ✅ Result: FALSE (content majority light — light site even if roots dark)"
    );
    return false;
  }

  // --- Root-only fallback (no reliable content) ---
  if (root.totalWeight >= MIN_SAMPLE_WEIGHT) {
    const rootRatio = root.darkWeight / root.totalWeight;
    debugSync(
      `[UltraDark Dark Detection] 🗳️ Root-only fallback: dark/total=${root.darkWeight.toFixed(
        2
      )}/${root.totalWeight.toFixed(2)} (${(rootRatio * 100).toFixed(0)}%) | need ≥${
        ROOT_ONLY_DARK_RATIO_THRESHOLD * 100
      }%`
    );

    if (rootRatio >= ROOT_ONLY_DARK_RATIO_THRESHOLD) {
      debugSync("[UltraDark Dark Detection] ✅ Result: TRUE (root-only high confidence dark)");
      return true;
    }

    debugSync("[UltraDark Dark Detection] ✅ Result: FALSE (root-only not confidently dark)");
    return false;
  }

  // color-scheme alone is insufficient (frameworks inject it; canvas may still be light)
  if (colorScheme === "dark" || colorScheme === "dark light") {
    debugSync(
      "[UltraDark Dark Detection] ⚠️ color-scheme suggests dark but no solid samples. Result: FALSE (conservative)"
    );
    return false;
  }

  debugSync(
    "[UltraDark Dark Detection] ⚠️ Low-confidence / no samples. Result: FALSE (treat as light / allow apply)"
  );
  return false;
}
