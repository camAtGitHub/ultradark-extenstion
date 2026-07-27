// File: src/content/early-bootstrap.ts
//
// document_start FOUC protection: optimistic dim shield on themeable HTML,
// then a fast getSettings() gate so disabled / excluded pages do not stick dim
// until document_idle (or forever on infinite media streams).

import { getSettings } from "../utils/storage";
import { debugSync } from "../utils/logger";
import {
  applyShield,
  ensurePreInjectCss,
  removePreInjectCss,
  removeShield,
} from "./instant-shield";
import { isThemeableDocument, onSettingsLoadFailure, resolvePagePolicy } from "./page-policy";

export const EARLY_ATTR = "data-udr-early";

/**
 * Run optimistic FOUC shield at document_start, then immediately race a
 * storage read so disabled / excluded pages do not stay dimmed until
 * document_idle (or forever on infinite MJPEG streams).
 *
 * Media / non-HTML documents never receive the shield.
 */
export function runEarlyBootstrap(doc: Document = document, loc: Location = location): void {
  const root = doc.documentElement;
  if (!root) {
    return;
  }

  if (root.hasAttribute(EARLY_ATTR)) {
    debugSync("[UltraDark][Early] document_start bootstrap already applied");
    return;
  }

  if (!isThemeableDocument(doc, loc)) {
    root.setAttribute(EARLY_ATTR, "skip-media");
    debugSync(
      "[UltraDark][Early] Skipping shield for non-HTML/media document",
      (doc as Document & { contentType?: string }).contentType || loc.href
    );
    return;
  }

  // Optimistic paint protection BEFORE any storage await.
  root.setAttribute(EARLY_ATTR, "1");
  applyShield();
  ensurePreInjectCss();
  debugSync("[UltraDark][Early] Applied shield and pre-inject CSS at document_start");

  // Fast gate: do not wait for document_idle main script.
  void gateOptimisticShield(loc.href, root);
}

async function gateOptimisticShield(url: string, root: Element): Promise<void> {
  try {
    const settings = await getSettings();
    const { shouldApply } = resolvePagePolicy(settings, url);
    if (shouldApply) {
      debugSync("[UltraDark][Early] Settings allow shield; keeping until algorithm handoff");
      return;
    }

    removeShield();
    removePreInjectCss();
    root.setAttribute(EARLY_ATTR, "gated-off");
    debugSync("[UltraDark][Early] Gated off (disabled/excluded) — removed shield and pre-inject");
  } catch {
    // Fail-safe: early leaves optimistic shell; main idle aborts if still unknown.
    // See onSettingsLoadFailure("early") — residual asymmetry is intentional.
    if (onSettingsLoadFailure("early") === "leave-optimistic") {
      debugSync("[UltraDark][Early] Storage unavailable for early gate; leaving optimistic shield");
    }
  }
}
