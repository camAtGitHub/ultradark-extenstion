# Plan: Restore FOUC / Flash-of-White Shield

> **Superseded for policy layer:** enable/exclude/media decisions and early storage gate are unified in `plans/02-fouc-page-policy-unify.md` (`page-policy.ts`). This historical plan still describes FOUC shield intent; Allowed APIs / “zero storage in early” greps are outdated (storage is allowed **after** optimistic paint).

**Goal:** Stop the white first-paint flash on navigation by reinstating a paint-blocking anti-FOUC path. Prefer proven historical patterns over inventing new APIs.

**Branch context:** UltraDark MV2 Firefox extension. Content script currently `run_at: document_start` but only injects shield **after** `await getCachedSettings()`.

---

## Phase 0: Documentation Discovery (DONE)

### Sources consulted

| Source                                   | Finding                                                                                                       |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `docs/optimizations_and_info.md` L15–20  | “Instant Shield (Anti-FOUW)” intent: `applyShield()` before document ready; remove after algorithm first pass |
| `src/content/index.ts`                   | Current `applyShield` / `removeShield` / `tick` order                                                         |
| `src/content/pre-inject.css`             | Orphan FOUC CSS (not in manifest)                                                                             |
| `manifest.json`                          | JS-only content script @ `document_start` — **no** `"css"`                                                    |
| `scripts/build-scripts.cjs`              | Builds only `index.js` content entry                                                                          |
| `tests/unit/shield-optimization.test.ts` | Spec stubs only — does **not** call production code                                                           |
| `src/utils/dark-detection.ts`            | Guard aborts if `#udr-shield` / `#udr-preinject` present                                                      |
| Git `3df30b1`                            | Working FOUC fix: manifest `"css": ["src/content/pre-inject.css"]` @ `document_start`                         |
| Git `c86717d`                            | **Regression:** removed manifest CSS + build copy; gated pre-inject behind runtime JS                         |
| Git `1ea0681`                            | JS Instant Shield — still after settings await                                                                |
| Git `c09aa554`                           | **Correct fix (abandoned):** `early.ts` sync shield+preinject @ `document_start`; main @ `document_idle`      |
| Git `5d6d584`                            | Opt-7 fade via opacity on `<style>` (ineffective for page paint)                                              |
| Git `deb3ab1`                            | Renames shield id during detection only — does not fix early paint                                            |
| Git `9df1e95`                            | Adds post-shield waits / recheck (secondary latency, not first white)                                         |

### Root cause (evidence-based)

1. **Primary:** Shield runs only after `await getCachedSettings()` → `browser.storage.sync`. First paint can be white before any dark CSS exists.
2. **Structural:** Manifest CSS content-script (`pre-inject.css`) removed in `c86717d` to “gate” injection. That removed the only **paint-blocking** layer.
3. **Secondary:** `removeShield()` fades opacity on a non-rendered `<style>` node (Opt-7) — page invert snaps off; handoff can flash.
4. **Secondary:** Some passive/framework early-returns may leave shield or skip clean handoff.

```
WORKING (3df30b1):
  Browser injects pre-inject.css @ document_start → dark canvas immediately

ABANDONED GOOD PATH (c09aa554):
  early.js: applyShield() + ensurePreInjectCss() SYNC @ document_start
  index.js: algorithms @ document_idle

CURRENT:
  document_start JS starts
  await storage  →  [WHITE PAINT WINDOW]
  applyShield (if enabled)
  wait DOM / detect
  algorithm → removeShield
```

### Allowed APIs (existing — do not invent)

| API                                              | Path                           | Notes                                                                                          |
| ------------------------------------------------ | ------------------------------ | ---------------------------------------------------------------------------------------------- |
| `applyShield()` / `removeShield()`               | `src/content/index.ts` (local) | Move/export via shared module                                                                  |
| `ensurePreInjectCss()` / `removePreInjectCss()`  | same                           | Keep IDs `#udr-shield`, `#udr-preinject`                                                       |
| `PRE_INJECT_CSS`                                 | same / `pre-inject.css`        | `#1a1a1a` bg + `#e0e0e0` text                                                                  |
| `isAlreadyDarkTheme()`                           | `src/utils/dark-detection.ts`  | Returns false if shield/preinject IDs present — **rename ID** for detection, don’t remove node |
| `waitForDocumentReady()` / `waitForWindowLoad()` | `src/utils/document-ready.ts`  | Keep for algorithm timing only                                                                 |
| `getSettings()` / `getCachedSettings()`          | storage                        | Must **not** block first paint protection                                                      |
| Manifest content_scripts                         | `manifest.json`                | May add second JS entry + optional CSS                                                         |
| esbuild IIFE build                               | `scripts/build-scripts.cjs`    | Copy pattern from `c09aa554` for early bundle                                                  |

### Anti-patterns (do NOT)

- Invent new browser APIs or non-existent manifest fields
- Await `storage` before first paint protection
- Fade a `<style>` element’s opacity expecting the page filter to fade
- Leave `#udr-shield` / `#udr-preinject` IDs visible during `isAlreadyDarkTheme()` (use rename trick from `deb3ab1`)
- Force permanent pre-inject on native-dark / disabled / excluded sites without tear-down
- Skip `removePreInjectCss()` for photon-inverter (breaks text inversion — documented in index.ts)
- Rely on current `tests/unit/shield-optimization.test.ts` constants as proof of FOUC fix

---

## Recommended approach

**Optimistic early shield + gated tear-down** (hybrid of `c09aa554` + current single-pipeline):

1. Extract shield/pre-inject helpers into a shared module (copy structure from commit `c09aa554` `instant-shield.ts`).
2. Apply shield **synchronously at document_start with zero awaits** (either module top of content script or tiny `early.js`).
3. After settings resolve: if disabled / excluded / passive-native-dark → **remove** shield+preinject; else continue algorithm and remove shield on handoff.
4. Fix `removeShield` to remove the style node immediately (or overlay-based fade if smoothness is still desired later).
5. Tests that exercise real DOM injection of production helpers.

**Why not only restore manifest CSS?**  
Manifest CSS is paint-blocking and simple (`3df30b1`), but always-on dark shell hurts disabled/excluded/native-dark cases (`c86717d` reason). Pair optimistic CSS/shield with **fast tear-down** after settings.

**Default recommendation:**  
Revive **`early.ts` + `instant-shield.ts`** pattern from `c09aa554` (proven in-repo), keep main algorithm script, ensure build+manifest wire both. Prefer both scripts at `document_start` with early running first (list early before index in manifest), **or** early @ `document_start` + index @ `document_idle` as in that commit.

---

## Phase 1: Extract shared Instant Shield module

### What to implement

1. **Create** `src/content/instant-shield.ts` by **copying the structure** from git history:
   - Source of truth: `git show c09aa554:src/content/instant-shield.ts`
   - Export: `applyShield`, `removeShield`, `isShieldActive`, `ensurePreInjectCss`, `removePreInjectCss`, `isPreInjectApplied`, `PRE_INJECT_CSS`, IDs `udr-shield` / `udr-preinject`
2. Keep shield CSS semantics from current `index.ts` (invert + hue-rotate + media re-invert). Prefer `document.documentElement.prepend` (current Opt-7) over append for earliest cascade.
3. **Fix removeShield:** remove style node immediately (and set any tracking flag). Do **not** rely on opacity transition on the style element for visual handoff (documented broken in Phase 0).
4. **Refactor** `src/content/index.ts` to import these helpers instead of local duplicates; delete local copies of PRE_INJECT_CSS / applyShield / removeShield / ensurePreInject / removePreInject.
5. Keep detection rename IDs (`_udr-shield-detection`) behavior in `tick` / `scheduleDarkRecheck` as in current `index.ts` and `deb3ab1`.

### Documentation references

- Copy pattern: `git show c09aa554:src/content/instant-shield.ts`
- Intent: `docs/optimizations_and_info.md` L15–20
- Current CSS body: `src/content/index.ts` `applyShield` (~L70–94)
- Photon pre-inject removal contract: comments in `applyCss` for photon-inverter

### Verification checklist

- [ ] `grep -n "function applyShield" src/content/` → only `instant-shield.ts` (or re-export)
- [ ] `index.ts` imports from `./instant-shield`
- [ ] IDs remain `udr-shield` and `udr-preinject` (detection guards depend on them)
- [ ] `npx vitest run tests/unit/dark-detection-extension-check.test.ts` still passes

### Anti-pattern guards

- Do not change detection guard IDs without updating `dark-detection.ts`
- Do not add parameters to storage APIs

---

## Phase 2: Synchronous document_start bootstrap (paint-critical)

### What to implement

**Option A (preferred — matches abandoned working fix):** dual content scripts

1. **Create** `src/content/early.ts` — copy from `git show c09aa554:src/content/early.ts`:
   - Idempotent via `data-udr-early` attribute
   - Sync: `applyShield()` + `ensurePreInjectCss()` — **no await, no storage**
2. **Update** root `manifest.json` content_scripts (copy shape from `c09aa554`):

```json
"content_scripts": [
  {
    "matches": ["<all_urls>"],
    "js": ["src/content/early.js"],
    "run_at": "document_start"
  },
  {
    "matches": ["<all_urls>"],
    "js": ["src/content/index.js"],
    "run_at": "document_idle"
  }
]
```

(If algorithm must stay at `document_start` for other reasons, list both at `document_start` with **early.js first** so it runs first.)

3. **Update** `scripts/build-scripts.cjs` — copy early esbuild block from `git show c09aa554:scripts/build-scripts.cjs`:
   - Bundle `src/content/early.ts` → `dist/src/content/early.js` (IIFE, same target as index)
4. Ensure Vite/manifest copy pipeline puts both scripts into `dist/manifest.json` (verify after `npm run build` that dist manifest lists both).

**Option B (minimal):** single script — at top of `index.ts` after imports, **before any async init**, call `applyShield()` + `ensurePreInjectCss()` synchronously, then run `tick()` which tears down if disabled. Still races storage less if shield is first line of side effects, but dual-script is stronger for idle split.

### Documentation references

- Early bootstrap: `git show c09aa554:src/content/early.ts`
- Manifest dual registration: `git show c09aa554:manifest.json`
- Build: `git show c09aa554:scripts/build-scripts.cjs` (early esbuild entry)
- Why CSS-only was removed: `git show c86717d` message + patch

### Verification checklist

- [ ] `dist/src/content/early.js` exists after `npm run build`
- [ ] `dist/manifest.json` lists `early.js` at `document_start`
- [ ] Early path has **zero** `await` / `getSettings` / `storage` calls (`grep` early.ts / early.js)
- [ ] Manual: cold-load a light page (e.g. example.com) — first paint is inverted/dark, not white

### Anti-pattern guards

- Do not put algorithm / worker / MutationObserver in early.ts
- Do not import heavy algorithm modules into early bundle (keep early tiny)
- Do not re-add unconditional manifest CSS alone without tear-down plan for disabled sites

---

## Phase 3: Gated tear-down + clean handoff in main pipeline

### What to implement

In `src/content/index.ts` `tick()` / cleanup:

1. After settings load:
   - If `!enabled` or excluded → `removeShield()` + `removePreInjectCss()` + return (no white flash for users who leave extension on is OK; disabled users must not stay inverted).
   - If early/passive dark detection wins → **always** `removeShield()` (and preinject as appropriate) before/with `applyPassiveMode()`.
2. Framework passive early-return (`detectFramework` path): call `removeShield()` before return (current gap).
3. On successful `applyCss`: keep `removeShield()` after algorithm applies (existing).
4. Photon path: keep `removePreInjectCss()` before photon apply (existing contract).
5. Sync module flags (`shieldActive` / `preInjected`) with DOM reality after early bootstrap (early may have set DOM before index’s flags exist — use `isShieldActive()` / `isPreInjectApplied()` from shared module).

### Documentation references

- Passive mode: `docs/optimizations_and_info.md` L44–51
- Detection rename during shield: current `tick()` post-detection + `deb3ab1`
- Photon pre-inject note in `applyCss` comments

### Verification checklist

- [ ] Disabled extension: no residual `#udr-shield` / `#udr-preinject` after load
- [ ] Native dark site + `skipDarkSites`: passive, no stuck invert
- [ ] Light site + enabled: shield → algorithm → no white intermediate if possible
- [ ] Photon mode: no pre-inject left when filter applied
- [ ] Live sliders still work (fast path from prior fix)

### Anti-pattern guards

- Do not call `isAlreadyDarkTheme()` while `#udr-shield` id is still registered (rename first)
- Do not leave shield up when returning passive

---

## Phase 4: Tests that exercise production shield helpers

### What to implement

1. **Replace or extend** `tests/unit/shield-optimization.test.ts` to import real functions from `instant-shield.ts` under JSDOM (pattern: `tests/unit/dark-detection-extension-check.test.ts` / `tests/unit/slider-reapply.test.ts`).
2. Required cases:
   - `applyShield()` creates `#udr-shield` with invert filter CSS
   - Second `applyShield()` is idempotent
   - `removeShield()` removes node from DOM
   - `ensurePreInjectCss()` creates `#udr-preinject` with dark bg rules matching `PRE_INJECT_CSS` / `pre-inject.css`
   - Tear-down leaves no tags
3. Optional: unit test that “early bootstrap” function applies both without calling storage (pure sync).
4. Keep dark-detection guard tests; add `#udr-shield` guard case if missing.

### Documentation references

- JSDOM setup: `tests/unit/dark-detection-extension-check.test.ts`
- Shield IDs contract: `src/utils/dark-detection.ts` GUARD block
- CSS content expectations: `src/content/pre-inject.css`

### Verification checklist

- [ ] `npx vitest run tests/unit/shield-optimization.test.ts` — tests call real exports
- [ ] `npm run test -- tests/unit/slider-reapply.test.ts tests/unit/dark-detection-extension-check.test.ts`
- [ ] No tests that only assert magic numbers without DOM

### Anti-pattern guards

- Do not leave “expect(true).toBe(true)” placeholders as sole coverage for FOUC

---

## Phase 5: Docs + final verification

### What to implement

1. Update `docs/optimizations_and_info.md` Instant Shield section:
   - State that protection is **synchronous at document_start** (early script / optimistic inject)
   - State that settings gate **tear-down**, not first paint
   - Note removeShield is hard remove (not style opacity fade)
2. Optionally note in `AGENTS.md` / `TESTING_GUIDE.md` manual FOUC check steps
3. Keep `pre-inject.css` in sync with `PRE_INJECT_CSS` constant (single source preferred: constant is source of truth; css file mirrors or is deleted to avoid drift)

### Final verification (must pass)

```bash
npm run build
# Confirm dist:
#   dist/src/content/early.js
#   dist/src/content/index.js
#   dist/manifest.json content_scripts includes early @ document_start

npm run lint
npx vitest run tests/unit/shield-optimization.test.ts tests/unit/dark-detection-extension-check.test.ts tests/unit/slider-reapply.test.ts
```

**Manual (Firefox load temporary add-on from `dist/`):**

1. Light site cold navigation → no white flash; brief invert/dark then algorithm polish
2. Toggle extension off → flash may occur once; subsequent loads not inverted
3. Native dark site with Skip Dark Sites → passive, no double-invert
4. Photon + other algorithms still apply correctly
5. Popup sliders still live-update

### Anti-pattern grep checks

```bash
# Early path must not touch storage
grep -n "storage\|getSettings\|getCachedSettings" src/content/early.ts && exit 1 || true

# removeShield must not depend on style.opacity for correctness
grep -n "style.opacity" src/content/instant-shield.ts || true

# Manifest must register early
grep -n "early" manifest.json dist/manifest.json
```

---

## Implementation order (for `/do` or sequential agents)

| Order | Phase                                                   | Self-contained?    |
| ----- | ------------------------------------------------------- | ------------------ |
| 1     | Phase 1 — extract `instant-shield.ts`, refactor imports | Yes                |
| 2     | Phase 2 — early bootstrap + build + manifest            | Depends on Phase 1 |
| 3     | Phase 3 — gated tear-down / passive / flags             | Depends on 1–2     |
| 4     | Phase 4 — real unit tests                               | Depends on Phase 1 |
| 5     | Phase 5 — docs + build/manual verification              | Depends on 1–4     |

---

## Out of scope

- Redesigning dark algorithms
- Changing default mode / slider defaults
- Full paint-timing e2e in CI (manual + unit DOM tests sufficient for this plan)
- Reintroducing always-on manifest CSS **without** tear-down (rejected trade-off from `c86717d`)

---

## Success criteria

1. On a normal light page with UltraDark enabled, users do not see a white first paint flash on load/navigation.
2. Disabled / excluded / native-dark (skip) paths do not stay stuck inverted.
3. Shield helpers are shared, tested against real DOM, and built into dist.
4. Historical lessons preserved: paint protection is **sync**; settings only **confirm or tear down**.
