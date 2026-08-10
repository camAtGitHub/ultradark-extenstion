// File: src/content/page-policy.ts
//
// Pure page-policy decisions shared by document_start early bootstrap and
// document_idle main tick. No storage I/O, no DOM inject/remove.

import type { Settings, SiteOverride } from "../types/settings";
import { urlExcluded } from "../utils/regex";
import { withinWindow } from "../utils/schedule-window";
import { lookupSiteOverride, resolveActivation } from "../utils/site-override";

/**
 * Bare media file extensions as final path segment.
 * Matched against pathname only (not query/search) when contentType is empty.
 */
const MEDIA_PATH_RE =
  /\.(m?jpe?g|png|gif|webp|bmp|ico|svg|mp4|webm|mkv|avi|mov|m4v|mp3|wav|ogg|oga|flac|pdf)$/i;

/** Anchored HTML-family MIME types (optional charset parameters allowed). */
const HTML_CONTENT_TYPE_RE = /^(text\/html|application\/xhtml\+xml)(\s*;|$)/i;

export type PagePolicy = {
  /** Effective Settings after per-site override merge (control bits stay from base). */
  effective: Settings;
  excluded: boolean;
  /** Per-site override blob for this origin (may be empty). */
  per: SiteOverride;
  /**
   * True when hard-gate + activation + exclude policy says theme this URL.
   * Hard gate: global `enabled === false` ⇒ always false (master wins).
   * Night: only inside schedule start/end (ignores schedule.enabled).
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

// Re-export shared lookup for content/optimizer consumers.
export { lookupSiteOverride };

/**
 * Merge global settings with per-site overrides and exclude rules for a URL.
 *
 * Origin keys use URL.origin (port-preserving) with dual-read fallback for
 * older hostname-only keys (see lookupSiteOverride / isMeaningfulSiteOverride).
 *
 * Policy:
 * 1. Global enabled === false → never apply (hard master gate)
 * 2. activation disabled / exclude / regex → never apply
 * 3. activation night → only inside schedule start/end (ignores schedule.enabled)
 * 4. always | inherit → apply when master on
 *
 * Pair with `isThemeableDocument` at call sites.
 *
 * Optional `now` is for tests (night window). Defaults to current local time.
 */
export function resolvePagePolicy(base: Settings, url: string, now?: Date): PagePolicy {
  let per: SiteOverride = {};
  let regexExcluded = false;
  const patterns = Array.isArray(base.excludeRegex) ? base.excludeRegex : [];

  try {
    per = lookupSiteOverride(base.perSite, url).per;
    try {
      regexExcluded = urlExcluded(url, patterns);
    } catch {
      regexExcluded = false;
    }
  } catch {
    per = {};
    try {
      regexExcluded = urlExcluded(url, patterns);
    } catch {
      regexExcluded = false;
    }
  }

  const rawOverride =
    per.override && typeof per.override === "object" && !Array.isArray(per.override)
      ? per.override
      : {};

  // Strip control fields from override so they cannot flip effective.enabled
  // while the hard gate or activation policy decides shouldApply.
  const CONTROL_KEYS = new Set([
    "enabled",
    "perSite",
    "excludeRegex",
    "schedule",
    "openSitesPopupByDefault",
  ]);
  const themeOverride: Partial<Settings> = {};
  for (const [k, v] of Object.entries(rawOverride)) {
    if (!CONTROL_KEYS.has(k)) {
      (themeOverride as Record<string, unknown>)[k] = v;
    }
  }

  const effective: Settings = {
    ...base,
    ...themeOverride,
    // Master control bits always come from base (diagnostics stay honest)
    enabled: base.enabled,
  };

  const activation = resolveActivation(per);
  const excluded = activation === "disabled" || per.exclude === true || regexExcluded === true;

  // Hard gate: global master off ⇒ never theme any page.
  if (base.enabled !== true) {
    return {
      effective,
      excluded,
      per,
      shouldApply: false,
    };
  }

  if (excluded) {
    return {
      effective,
      excluded: true,
      per,
      shouldApply: false,
    };
  }

  if (activation === "night") {
    const start = base.schedule?.start ?? "23:00";
    const end = base.schedule?.end ?? "07:00";
    const inWindow = withinWindow(start, end, now ?? new Date());
    return {
      effective,
      excluded: false,
      per,
      shouldApply: inWindow,
    };
  }

  // inherit | always → apply when master on
  return {
    effective,
    excluded: false,
    per,
    shouldApply: true,
  };
}
