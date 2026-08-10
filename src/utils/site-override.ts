// File: src/utils/site-override.ts
// Normalize legacy SiteOverride fields + origin key dual-read / write migration.

import type { SiteActivation, SiteDarkApply, SiteOverride } from "../types/settings";

/**
 * Map legacy enabled/exclude/forceDarkMode onto activation/darkApply.
 * Does not drop unknown future keys; shallow-clones the input.
 *
 * Migration rules:
 * - exclude === true → activation: "disabled"
 * - enabled === true && !exclude → activation: "always"
 * - enabled === false && !exclude → inherit (leave activation unset)
 * - forceDarkMode === true → darkApply: "always-apply"
 */
export function normalizeSiteOverride(raw: SiteOverride): SiteOverride {
  if (!raw || typeof raw !== "object") {
    return {};
  }

  const out: SiteOverride = { ...raw };

  if (!out.activation) {
    if (out.exclude === true) {
      out.activation = "disabled";
    } else if (out.enabled === true) {
      out.activation = "always";
    }
    // enabled === false && !exclude: inherit (do not set activation)
  }

  // Explicit darkApply wins; only fill from legacy when missing
  if (!out.darkApply && out.forceDarkMode === true) {
    out.darkApply = "always-apply";
  }

  return out;
}

/**
 * Resolve effective activation for policy decisions.
 * Prefer explicit activation; fall back to legacy flags.
 */
export function resolveActivation(per: SiteOverride): SiteActivation | "inherit" {
  const a = per.activation;
  if (a === "disabled" || a === "always" || a === "night") {
    return a;
  }
  if (per.exclude === true) {
    return "disabled";
  }
  if (per.enabled === true) {
    return "always";
  }
  // enabled === false or missing → inherit global
  return "inherit";
}

/** Whether dark detection should be forced off for this site (always apply). */
export function isAlwaysApplyDark(per: SiteOverride): boolean {
  if (per.darkApply === "always-apply") {
    return true;
  }
  if (per.darkApply === "skip-dark") {
    return false;
  }
  // Legacy
  return per.forceDarkMode === true;
}

/** Canonical origin key (port-preserving). Accepts full URL or origin string. */
export function canonicalOrigin(urlOrOrigin: string): string {
  try {
    return new URL(urlOrOrigin).origin;
  } catch {
    return urlOrOrigin;
  }
}

/**
 * Hostname-only key used by older writers that dropped non-default ports.
 * Returns null when it equals the canonical origin (no dual-read needed).
 */
export function legacyHostnameKey(urlOrOrigin: string): string | null {
  try {
    const u = new URL(urlOrOrigin);
    const legacy = `${u.protocol}//${u.hostname}`;
    return legacy !== u.origin ? legacy : null;
  } catch {
    return null;
  }
}

/**
 * Whether two origin/URL strings refer to the same per-site entry under dual-match.
 *
 * Matches only when:
 * - exact string equality, or
 * - same canonical URL.origin, or
 * - one side is the pure hostname-only legacy form of the other
 *   (e.g. `http://localhost` ↔ `http://localhost:3000`).
 *
 * Does **not** match two distinct ported origins that merely share a host
 * (e.g. `http://localhost:3000` ↛ `http://localhost:5173`).
 */
export function originsDualMatch(a: string | null, b: string | null): boolean {
  if (!a || !b) return false;
  if (a === b) return true;

  try {
    const aCanon = canonicalOrigin(a);
    const bCanon = canonicalOrigin(b);
    if (aCanon === bCanon) return true;

    // Pure hostname-only form of the other (ported) origin only.
    const aLegacyOfB = legacyHostnameKey(b); // null if b already hostname-only
    if (aLegacyOfB !== null && (a === aLegacyOfB || aCanon === aLegacyOfB)) {
      return true;
    }
    const bLegacyOfA = legacyHostnameKey(a);
    if (bLegacyOfA !== null && (b === bLegacyOfA || bCanon === bLegacyOfA)) {
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

/**
 * True when an entry carries real config (not an empty `{}` stub).
 * Empty objects must not block legacy dual-read fallback.
 */
export function isMeaningfulSiteOverride(per: SiteOverride | undefined | null): boolean {
  if (!per || typeof per !== "object") {
    return false;
  }
  if (per.activation === "disabled" || per.activation === "always" || per.activation === "night") {
    return true;
  }
  if (per.exclude === true) {
    return true;
  }
  if (per.enabled === true) {
    return true;
  }
  if (per.darkApply === "always-apply" || per.darkApply === "skip-dark") {
    return true;
  }
  if (per.forceDarkMode === true) {
    return true;
  }
  if (per.override && typeof per.override === "object" && !Array.isArray(per.override)) {
    if (Object.keys(per.override).length > 0) {
      return true;
    }
  }
  // Auto-mode winner cache alone is meaningful (site-level sibling of override).
  if (
    per.autoWinner === "photon-inverter" ||
    per.autoWinner === "dom-walker" ||
    per.autoWinner === "chroma-semantic"
  ) {
    return true;
  }
  return false;
}

export type SiteOverrideLookup = {
  /** Canonical URL.origin key writers should use. */
  canonical: string;
  /** Key where the entry was found (may be legacy). */
  foundKey: string;
  per: SiteOverride;
  /** Legacy hostname key if different from canonical, else null. */
  legacyKey: string | null;
};

/**
 * Lookup perSite entry: prefer meaningful canonical origin key; else legacy
 * protocol//hostname for pre-unification port-dropped keys.
 * Empty `{}` at canonical does not block legacy fallback.
 */
export function lookupSiteOverride(
  perSite: Record<string, SiteOverride> | undefined,
  urlOrOrigin: string
): SiteOverrideLookup {
  const canonical = canonicalOrigin(urlOrOrigin);
  const map = perSite && typeof perSite === "object" ? perSite : {};
  const legacyKey = legacyHostnameKey(urlOrOrigin);

  if (isMeaningfulSiteOverride(map[canonical])) {
    return { canonical, foundKey: canonical, per: map[canonical], legacyKey };
  }
  if (legacyKey && isMeaningfulSiteOverride(map[legacyKey])) {
    return { canonical, foundKey: legacyKey, per: map[legacyKey], legacyKey };
  }
  // Non-meaningful stubs: still surface canonical if present, else empty
  if (map[canonical]) {
    return { canonical, foundKey: canonical, per: map[canonical], legacyKey };
  }
  if (legacyKey && map[legacyKey]) {
    return { canonical, foundKey: legacyKey, per: map[legacyKey], legacyKey };
  }
  return { canonical, foundKey: canonical, per: {}, legacyKey };
}

/**
 * Write site override to the canonical key and delete any legacy hostname key.
 * When `merge` is true, shallow-merges with looked-up existing (incl. override knobs).
 * Returns the canonical key written.
 */
export function writeSiteOverride(
  perSite: Record<string, SiteOverride>,
  urlOrOrigin: string,
  patch: SiteOverride,
  merge = false
): string {
  const looked = lookupSiteOverride(perSite, urlOrOrigin);
  const next: SiteOverride = merge
    ? {
        ...looked.per,
        ...patch,
        override: {
          ...(looked.per.override || {}),
          ...(patch.override || {}),
        },
      }
    : patch;

  perSite[looked.canonical] = next;

  // Migrate: drop legacy hostname key so dual-read no longer shadows
  if (looked.legacyKey && looked.legacyKey !== looked.canonical) {
    delete perSite[looked.legacyKey];
  }
  // Drop empty stub at foundKey if it was a different non-legacy oddity
  if (looked.foundKey !== looked.canonical && looked.foundKey !== looked.legacyKey) {
    delete perSite[looked.foundKey];
  }

  return looked.canonical;
}

/**
 * Delete site entry at both canonical and legacy keys for a URL/origin.
 */
export function deleteSiteOverride(
  perSite: Record<string, SiteOverride>,
  urlOrOrigin: string
): void {
  const looked = lookupSiteOverride(perSite, urlOrOrigin);
  delete perSite[looked.canonical];
  if (looked.legacyKey) {
    delete perSite[looked.legacyKey];
  }
  if (looked.foundKey !== looked.canonical) {
    delete perSite[looked.foundKey];
  }
}

/**
 * Pure decision for night re-eval broadcast (schedule disabled path).
 * Broadcast only when in-window state transitions (or first observation).
 */
export function shouldBroadcastNightReeval(
  hasNightSites: boolean,
  inWindow: boolean,
  lastInWindow: boolean | null
): { broadcast: boolean; nextLast: boolean | null } {
  if (!hasNightSites) {
    return { broadcast: false, nextLast: null };
  }
  if (lastInWindow === null || lastInWindow !== inWindow) {
    return { broadcast: true, nextLast: inWindow };
  }
  return { broadcast: false, nextLast: lastInWindow };
}

export type { SiteActivation, SiteDarkApply };
