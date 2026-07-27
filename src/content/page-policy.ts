// File: src/content/page-policy.ts
//
// Pure page-policy decisions shared by document_start early bootstrap and
// document_idle main tick. No storage I/O, no DOM inject/remove.

import type { Settings, SiteOverride } from "../types/settings";
import { urlExcluded } from "../utils/regex";

/**
 * Bare media file extensions as final path segment.
 * Matched against pathname only (not query/search) when contentType is empty.
 */
const MEDIA_PATH_RE =
  /\.(m?jpe?g|png|gif|webp|bmp|ico|svg|mp4|webm|mkv|avi|mov|m4v|mp3|wav|ogg|oga|flac|pdf)$/i;

/** Anchored HTML-family MIME types (optional charset parameters allowed). */
const HTML_CONTENT_TYPE_RE = /^(text\/html|application\/xhtml\+xml)(\s*;|$)/i;

export type PagePolicy = {
  /** Effective Settings after per-site override merge and enabled override. */
  effective: Settings;
  excluded: boolean;
  /** Per-site override blob for this origin (may be empty). */
  per: SiteOverride;
  /**
   * True when enable/exclude policy says theme this URL:
   * `effective.enabled && !excluded`.
   * Does **not** include document themeability — callers must also gate with
   * `isThemeableDocument` (media / protocol skip is orthogonal to settings).
   */
  shouldApply: boolean;
};

/**
 * When settings storage cannot be read, decide FOUC/theme fail-safe.
 *
 * Asymmetry is intentional:
 * - early: leave optimistic shield (main idle still decides; avoids white FOUC)
 * - main: abort theming (prefer tear-down over stuck dim when policy unknown)
 */
export type SettingsLoadFailureAction = "leave-optimistic" | "abort";

export function onSettingsLoadFailure(context: "early" | "main"): SettingsLoadFailureAction {
  return context === "early" ? "leave-optimistic" : "abort";
}

/**
 * Whether this document is a candidate for UltraDark theming / FOUC shield.
 *
 * Rules (contentType-first):
 * 1. Protocol denylist (about:, chrome:, extension pages, …)
 * 2. If document.contentType is non-empty: allow only HTML-family MIME
 *    (`text/html`, `application/xhtml+xml`)
 * 3. Pathname-only extension denylist only when contentType is missing/empty
 *    (document_start edge; query string ignored). HTML contentType is never
 *    overridden by path.
 * 4. Default true when neither signal indicates media
 */
export function isThemeableDocument(doc: Document = document, loc: Location = location): boolean {
  try {
    const protocol = loc.protocol || "";
    if (
      protocol === "about:" ||
      protocol === "view-source:" ||
      protocol === "chrome:" ||
      protocol === "resource:" ||
      protocol === "moz-extension:" ||
      protocol === "chrome-extension:"
    ) {
      return false;
    }
  } catch {
    // location may throw in rare sandboxes
  }

  let contentType = "";
  try {
    // Firefox/Chromium set contentType on image/media documents.
    const ct = (doc as Document & { contentType?: string }).contentType;
    if (typeof ct === "string" && ct.length > 0) {
      contentType = ct;
      // Anchored HTML MIME only; reject image/*, video/*, multipart/*, pdf, xml, svg, etc.
      if (!HTML_CONTENT_TYPE_RE.test(ct)) {
        return false;
      }
      // Known HTML contentType: do not let media-looking paths override.
      return true;
    }
  } catch {
    // ignore
  }

  // Path regex is a fallback for empty/missing contentType only (pathname, not search).
  if (!contentType) {
    try {
      const pathname = loc.pathname || "";
      if (MEDIA_PATH_RE.test(pathname)) {
        return false;
      }
    } catch {
      // ignore
    }
  }

  return true;
}

/**
 * Merge global settings with per-site overrides and exclude rules for a URL.
 *
 * Uses `new URL(url).origin` (port-preserving) to match content-script keys —
 * not originFromUrl (which drops port).
 *
 * `shouldApply` is enable/exclude only; pair with `isThemeableDocument` at call sites.
 */
export function resolvePagePolicy(base: Settings, url: string): PagePolicy {
  let per: SiteOverride = {};
  let excluded = false;
  const patterns = Array.isArray(base.excludeRegex) ? base.excludeRegex : [];

  try {
    const origin = new URL(url).origin;
    per = (base.perSite && base.perSite[origin]) || {};
    const perExclude = per.exclude === true;
    let regexExcluded = false;
    try {
      regexExcluded = urlExcluded(url, patterns);
    } catch {
      regexExcluded = false;
    }
    excluded = perExclude || regexExcluded;
  } catch {
    // Bad URL: no per-site entry; still try exclude patterns if possible.
    per = {};
    try {
      excluded = urlExcluded(url, patterns);
    } catch {
      excluded = false;
    }
  }

  const override =
    per.override && typeof per.override === "object" && !Array.isArray(per.override)
      ? per.override
      : {};

  const effective: Settings = {
    ...base,
    ...override,
  };

  if (typeof per.enabled === "boolean") {
    effective.enabled = per.enabled;
  }

  return {
    effective,
    excluded,
    per,
    shouldApply: effective.enabled && !excluded,
  };
}
