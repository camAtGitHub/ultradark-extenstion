// File: src/content/theme-lifecycle.ts
//
// Pure decision helpers for content-script theme lifecycle (Phase 2 + 7).
// Keeps handleSettingsUpdated routing testable without importing index.ts
// (which has worker / browser side effects).

import type { ConcreteMode, Mode } from "../types/settings";
import { isConcreteMode } from "../utils/theme-score";

export type { ConcreteMode };

/**
 * Resolve user-facing mode to the concrete engine used for apply/reset.
 *
 * - non-auto → mode as concrete
 * - auto + valid cache → cached winner
 * - auto + no cache → "dom-walker" provisional (caller runs selector when cold)
 */
export function resolveConcreteMode(mode: Mode, cached?: ConcreteMode | null): ConcreteMode {
  if (mode !== "auto") {
    return mode;
  }
  if (isConcreteMode(cached)) {
    return cached;
  }
  return "dom-walker";
}

export interface LifecycleModeArgs {
  applied: boolean;
  currentMode: Mode | null;
  nextMode: Mode;
  darkPolicyChanged: boolean;
  /** Cached auto winner for currentMode when it is auto. */
  currentCached?: ConcreteMode | null;
  /** Cached auto winner for nextMode when it is auto. */
  nextCached?: ConcreteMode | null;
}

/**
 * Fast path: theme already live on the same concrete engine and dark policy
 * did not change — only refresh slider/filter CSS (no algo teardown).
 *
 * Concrete equality uses autoWinner cache when mode is auto so Auto(chroma)
 * does not false-equal walker, and slider drags never re-run selection.
 */
export function shouldFastReapplySliders(args: LifecycleModeArgs): boolean {
  const { applied, currentMode, nextMode, darkPolicyChanged, currentCached, nextCached } = args;
  if (!applied || darkPolicyChanged || currentMode === null) {
    return false;
  }
  return (
    resolveConcreteMode(currentMode, currentCached) === resolveConcreteMode(nextMode, nextCached)
  );
}

export interface SwitchModeArgs extends LifecycleModeArgs {
  shouldApply: boolean;
}

/**
 * Mode-switch path: theme already applied, policy still wants theming, dark
 * policy unchanged, but concrete engine differs — reset + applyCss without
 * full tick (no dark detect / framework passive / scheduleDarkRecheck).
 *
 * True when applied && shouldApply && !darkPolicyChanged && concrete(current) !== concrete(next).
 */
export function shouldSwitchModeOnly(args: SwitchModeArgs): boolean {
  const {
    applied,
    currentMode,
    nextMode,
    shouldApply,
    darkPolicyChanged,
    currentCached,
    nextCached,
  } = args;
  if (!applied || !shouldApply || darkPolicyChanged || currentMode === null) {
    return false;
  }
  return (
    resolveConcreteMode(currentMode, currentCached) !== resolveConcreteMode(nextMode, nextCached)
  );
}
