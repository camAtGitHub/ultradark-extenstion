// File: src/content/theme-lifecycle.ts
//
// Pure decision helpers for content-script theme lifecycle (Phase 2).
// Keeps handleSettingsUpdated routing testable without importing index.ts
// (which has worker / browser side effects).

import type { Mode } from "../types/settings";

/**
 * Resolve user-facing mode to the concrete engine used for apply/reset.
 * Phase 1–6: auto is an alias of dom-walker (Phase 7 replaces with scoring).
 */
export function resolveConcreteMode(mode: Mode): Exclude<Mode, "auto"> {
  return mode === "auto" ? "dom-walker" : mode;
}

export interface LifecycleModeArgs {
  applied: boolean;
  currentMode: Mode | null;
  nextMode: Mode;
  darkPolicyChanged: boolean;
}

/**
 * Fast path: theme already live on the same concrete engine and dark policy
 * did not change — only refresh slider/filter CSS (no algo teardown).
 *
 * Concrete equality: auto and dom-walker share the walker engine until Phase 7.
 */
export function shouldFastReapplySliders(args: LifecycleModeArgs): boolean {
  const { applied, currentMode, nextMode, darkPolicyChanged } = args;
  if (!applied || darkPolicyChanged || currentMode === null) {
    return false;
  }
  return resolveConcreteMode(currentMode) === resolveConcreteMode(nextMode);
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
  const { applied, currentMode, nextMode, shouldApply, darkPolicyChanged } = args;
  if (!applied || !shouldApply || darkPolicyChanged || currentMode === null) {
    return false;
  }
  return resolveConcreteMode(currentMode) !== resolveConcreteMode(nextMode);
}
