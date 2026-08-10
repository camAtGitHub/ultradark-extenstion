# Plan: UltraDark v3 Engine Rebuild

**Goal:** Rebuild the dark-mode engine stack into a shippable three-tier product: clean **Photon** (failsafe), finished **DOM Walker** (quality default), remapped **Chroma** (hard sites), plus **mode switch without reload**, **picture-balance optimizer** (brightness+contrast), **auto mode** that scores and caches per origin, and removal of AMOLED / oklch-cascade / perceptual-remap as user-facing modes. Keep FOUC, page-policy, and per-site storage schema.

**Execution model:** Subagent-driven. Human does not implement. Each phase is self-contained with sources, allowed APIs, verification, and anti-patterns. Prefer **worktree or branch** `rebuild/v3-engines` from current `wire-sliders-again` (or main after merge). Burnable branch — if quality fails, delete branch.

**North star:**

> Photon = fast double-flip CSS (early `e8798ef` spirit). Walker = bounded HSL lightness transform (primary quality). Chroma = smart var/semantic remap with degrade to Photon. Sliders + mode switches always update the live page without reload. Optional picture-balance jointly tunes brightness and contrast. Optional Auto tries engines, scores, caches winner per site. No AMOLED mode. No nuclear `* { background }` as default strategy. No silent contrast-only optimizer.

---

## Phase 0: Documentation Discovery (DONE)

### 0.1 Sources consulted (subagent fact-gathering)

| Source                                                                         | Finding                                                                                                                                  |
| ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `src/types/settings.d.ts`                                                      | `Mode` = 5 strings; `amoled`, `optimizerEnabled`; `OptimizerResult.suggestedContrast` only                                               |
| `src/utils/defaults.ts`                                                        | Default `mode: "photon-inverter"`, `optimizerEnabled: true`, `brightness: 100`, `contrast: 105`, `amoled: false`                         |
| `src/content/index.ts`                                                         | `applyCss` / `resetModeArtifacts` / fast slider path when `currentMode === effective.mode`; mode change → full `tick()` (reload symptom) |
| `src/content/algorithms/photon-inverter.ts`                                    | Brute-force `body * { #ffffff }` + JS white paint; `removePhotonInverter`                                                                |
| `src/content/style-template.ts`                                                | `buildCss({ invert, amoled, ... })`; invert path also forces `* { #fff }`                                                                |
| `src/content/algorithms/dom-walker.ts`                                         | HSL invert L>50 bg / L<50 text; `resetDomWalker` clears inlines; Photon if `!body`                                                       |
| `src/content/algorithms/chroma-semantic.ts`                                    | Material palette + vars; incomplete reset (WeakSet); double-applies sliders; Photon after 3000ms                                         |
| `oklch-cascade.ts` / `perceptual-remap.ts`                                     | Nuclear `*` rules; remove as modes in v3                                                                                                 |
| `src/content/optimizer-worker.ts`                                              | Median WCAG → **contrast only**; `BASE_CONTRAST_PERCENTAGE = 110`                                                                        |
| `src/content/instant-shield.ts`                                                | **Keep:** brightness 10% shield, hard remove, PRE_INJECT                                                                                 |
| `src/content/page-policy.ts`                                                   | **Keep:** `isThemeableDocument`, `resolvePagePolicy`, `onSettingsLoadFailure` asymmetric                                                 |
| `src/content/early-bootstrap.ts` / `early.ts`                                  | **Keep:** optimistic paint then gate                                                                                                     |
| `STORAGE_SCHEMA.md`, `plans/03-…`, `site-override.ts`                          | Per-site mode = `perSite[origin].override.mode`                                                                                          |
| `plans/01-fouc…`, `plans/02-fouc…`                                             | FOUC history; code is brightness-dim (plan 01 invert is stale)                                                                           |
| `.archive/consultant_recommendations/dark_theme_engines_design.md` @ `892ca20` | Original 3-tier + Chroma→Photon @ 200ms                                                                                                  |
| Git `e8798ef` photon                                                           | Clean CSS-only double-flip (restore target)                                                                                              |
| Git `b56852b` / `2d778ea`                                                      | Brute-force white introduced (never reintroduce as default)                                                                              |
| `docs/algo3-design-spec.md`                                                    | Chroma v2 phases (framework → vars → semantic → contrast) — reuse structure, not nuclear paint                                           |
| `tests/regression/config.ts`                                                   | `ALL_ALGORITHMS` five modes; update in final phases                                                                                      |
| `package.json` / `AGENTS.md`                                                   | `npm run test`, `npm run lint`, `npm run build`                                                                                          |

### 0.2 Allowed APIs (exist today — copy, do not invent)

| API                                                                                             | Path                             | Notes                                                              |
| ----------------------------------------------------------------------------------------------- | -------------------------------- | ------------------------------------------------------------------ |
| `getSettings` / `setSettings` / `updateSettings`                                                | `src/utils/storage.ts`           | Sync key `"settings"`                                              |
| `lookupSiteOverride` / `writeSiteOverride` / `deleteSiteOverride` / `normalizeSiteOverride`     | `src/utils/site-override.ts`     | Dual-read origin keys                                              |
| `resolvePagePolicy` / `isThemeableDocument` / `onSettingsLoadFailure`                           | `src/content/page-policy.ts`     | Pure; pair themeability + policy                                   |
| `applyShield` / `removeShield` / `ensurePreInjectCss` / `removePreInjectCss` / `isShieldActive` | `src/content/instant-shield.ts`  | Brightness shield only                                             |
| `runEarlyBootstrap`                                                                             | `src/content/early-bootstrap.ts` | Optimistic then gate                                               |
| `buildCss` / `ensureStyleTag`                                                                   | `src/content/style-template.ts`  | Will change signature (drop amoled)                                |
| `generatePhotonInverterCSS` / `applyPhotonInverter` / `removePhotonInverter`                    | `photon-inverter.ts`             | Rewrite body                                                       |
| `applyDomWalker` / `resetDomWalker`                                                             | `dom-walker.ts`                  | Extend quality                                                     |
| `applyChromaSemantic` / `resetChromaSemantic`                                                   | `chroma-semantic.ts`             | Remap strategy                                                     |
| `reapplySliderSettings` / `applyFilterCss` / `resetModeArtifacts` / `applyCss`                  | `index.ts`                       | Lifecycle contract rewrite                                         |
| `debugSync` / `initDebugCache`                                                                  | `src/utils/logger.ts`            | No `console.log` in product                                        |
| `parseRgbFast` / `isTransparentFast` / `getRelativeLuminance` / `getContrastRatio`              | `src/utils/color-utils.ts`       | Shared color math                                                  |
| `detectFramework` / `clearActivationAttrs` / `getActivationAttrs`                               | `src/utils/native-dark.ts`       | Framework dark                                                     |
| Vitest `describe`/`it`/`expect`                                                                 | existing `tests/unit/*`          | Copy patterns from `slider-reapply.test.ts`, `page-policy.test.ts` |

### 0.3 Anti-patterns (global for all phases)

- **Do not** reintroduce invert FOUC shield
- **Do not** `await getSettings()` before optimistic shield on themeable HTML
- **Do not** use nuclear `*:not(media) { background-color: … !important }` as default theming
- **Do not** force `body * { background-color: #ffffff !important }` as default Photon
- **Do not** invent storage keys outside `settings` / `isDebugMode`
- **Do not** invent WebExtension APIs; use existing polyfill patterns
- **Do not** leave inline styles uncleared on algo reset
- **Do not** route mode-switch through full cold `tick()` (dark detect / passive) when only mode/sliders changed
- **Do not** use `any`; explicit return types; relative imports only
- **Do not** mark phase done without verification checklist green

### 0.4 Product decisions (locked for this plan)

| Decision                   | Choice                                                                                                                                                                 |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| User modes                 | `photon-inverter` \| `dom-walker` \| `chroma-semantic` \| `auto`                                                                                                       |
| Default mode               | `auto` (falls back to walker after score, or walker if auto disabled mid-phase) — **Phase 1–4 default `dom-walker` until Auto ships; Phase 7 flips default to `auto`** |
| Default during engine work | `dom-walker`                                                                                                                                                           |
| AMOLED                     | **Remove** from UI + Settings (migrate ignore on read)                                                                                                                 |
| oklch / perceptual         | **Delete** as modes; files deleted or moved to archive; no imports                                                                                                     |
| Optimizer                  | Rework → picture balance `{ brightness, contrast }`; **default off**                                                                                                   |
| Per-site                   | Keep `override.mode` + sliders; auto writes chosen concrete mode into cache field (see Phase 7)                                                                        |
| FOUC / page-policy / early | **Minimal change keep**                                                                                                                                                |
| Branch                     | `rebuild/v3-engines`                                                                                                                                                   |

### 0.5 Algorithm contract (mandatory for all engines)

```text
apply(settings: Settings): void
  - Idempotent after reset
  - Must not re-apply brightness/contrast/sepia/grayscale/blueShift if index already applied applyFilterCss
    EXCEPT photon which owns full filter chain

reset(): void
  - Remove all style tags, observers, attrs, inline styles this algo wrote
  - Must be safe if never applied
  - Photon reset name may stay removePhotonInverter but dispatch table must call it

switch(A → B):
  reset(A) → apply(B)   // NO full tick unless enable/exclude/darkApply/schedule gate changed
```

### 0.6 Execution order for subagents

```
Phase 1  Branch + Mode type shrink + delete dead modes + drop AMOLED (types/UI/tests compile)
Phase 2  Content lifecycle: mode switch without tick; complete reset
Phase 3  Photon clean failsafe
Phase 4  DOM Walker quality (default)
Phase 5  Chroma remap (not nuclear paint)
Phase 6  Picture-balance optimizer
Phase 7  Auto mode + per-site cache
Phase 8  Docs, regression config, STORAGE_SCHEMA, cleanup
Phase 9  Full verification (lint, test, build, anti-pattern greps)
```

Each phase ends with: `npm run test` (or targeted), relevant greps, and a short commit.

---

## Phase 1: Types, UI surface, delete dead modes, drop AMOLED

### What to implement

1. **Branch** `rebuild/v3-engines` from current work branch.
2. **Shrink `Mode`** in `src/types/settings.d.ts` to:
   ```ts
   export type Mode = "photon-inverter" | "dom-walker" | "chroma-semantic" | "auto";
   ```
   Keep `"auto"` in the type from Phase 1 but **treat as alias of `dom-walker` in router until Phase 7** (document in comment).
3. **Remove `amoled`** from `Settings` and `DEFAULTS`. Migration in `getSettings`: if stored object has `amoled`, strip it (do not fail).
4. **Delete algorithm files** (or quarantine to `.archive/algorithms/`):
   - `src/content/algorithms/oklch-cascade.ts`
   - `src/content/algorithms/perceptual-remap.ts`
5. **Update router** in `src/content/index.ts`:
   - Remove imports/branches for oklch/perceptual
   - Map `auto` → `dom-walker` temporarily (Phase 7 replaces)
6. **Popup HTML/TS** (`index.html`, `index.ts`, `sites.html`, `sites.ts`):
   - Mode buttons: Photon, Walker, Chroma, Auto only
   - Remove `#amoled` control and handlers
   - Update `ALL_MODES` / `modeLabel` / `isMode`
7. **`buildCss`**: drop `amoled` parameter and AMOLED CSS block; update all callers.
8. **Regression** `tests/regression/config.ts` `ALL_ALGORITHMS` + settings objects.
9. **Grep-fix** remaining `oklch-cascade`, `perceptual-remap`, `settings.amoled`, `amoled:` across `src/` and `tests/`.

### Documentation references

- Mode buttons pattern: `src/popup/index.html` mode-btn `data-mode` (copy structure, change values)
- Sites modes: `src/popup/sites.ts` `ALL_MODES` + `modeLabel`
- Defaults: `src/utils/defaults.ts`
- Storage merge: `src/utils/storage.ts` `getSettings` DEFAULTS merge — extend strip for amoled
- Plan 03 write rules for override knobs: `plans/03-sites-popup-and-per-site-schema.md`

### Verification checklist

- [ ] `rg "oklch-cascade|perceptual-remap" src/` → no matches (except comments/archive)
- [ ] `rg "amoled" src/` → no Settings field / UI (archive comments OK)
- [ ] `Mode` type has exactly 4 members
- [ ] `npx vitest run tests/unit/page-policy.test.ts tests/unit/get-settings.test.ts` green
- [ ] `npm run build` succeeds
- [ ] Popup HTML has 4 mode buttons; no AMOLED checkbox

### Anti-pattern guards

- Do not delete FOUC / page-policy modules
- Do not rename `override.mode` storage path
- Do not implement Auto scoring in this phase
- Do not rewrite Photon/Walker algorithms yet beyond compile fixes

### Commit message suggestion

`v3 phase1: shrink modes to 3+auto, remove amoled and oklch/perceptual`

---

## Phase 2: Content lifecycle — mode switch without reload

### What to implement

**Problem (evidence):** `handleSettingsUpdated` only fast-paths when `currentMode === effective.mode`. Mode change calls full `tick()`, which re-runs dark detection / framework passive / recheck — often no-ops or wrong after another algo injected `color-scheme: dark`.

**Solution:** Split paths.

1. Extract pure helpers (prefer testable module `src/content/theme-lifecycle.ts` or keep in index if smaller):

   ```ts
   export function shouldFastReapplySliders(args: {
     applied: boolean;
     currentMode: Mode | null;
     nextMode: Mode;
     darkPolicyChanged: boolean;
   }): boolean;

   export function shouldSwitchModeOnly(args: {
     applied: boolean;
     currentMode: Mode | null;
     nextMode: Mode;
     shouldApply: boolean;
     darkPolicyChanged: boolean;
   }): boolean;
   // true when applied && shouldApply && !darkPolicyChanged && currentMode !== nextMode
   ```

2. **`switchMode(settings)` path:**
   - `resetModeArtifacts()` (complete)
   - Resolve concrete mode (`auto` → walker until Phase 7)
   - `applyCss(settings)` **without** re-entering dark-detect / passive / scheduleDarkRecheck
   - Do **not** call `ensurePreInjectCss` unless needed; photon must `removePreInjectCss` as today
   - Keep shield removal at end of apply as today

3. **`handleSettingsUpdated`:**
   - policy off / non-themeable → abort (unchanged)
   - darkApply/skipDarkSites changed → full `tick()`
   - same mode → `reapplySliderSettings`
   - different mode → `switchMode` (new)
   - not applied yet → full `tick()`

4. **Harden `removeCss` / each reset** (prep for Phase 3–5):
   - Ensure passive style + `data-udr-state` cleared
   - Document checklist: every style id each algo may create must be listed in its reset

5. **Tests** — extend `tests/unit/slider-reapply.test.ts` or new `tests/unit/theme-lifecycle.test.ts`:
   - Fast path same mode
   - Mode switch path returns true when applied + mode differs
   - Full tick when dark policy changed
   - Copy decision-table style from existing slider-reapply tests

### Documentation references

- Fast path comments: `src/content/index.ts` ~L211–221
- `resetModeArtifacts` / `applyCss`: `src/content/index.ts` ~L228–298
- Slider reapply tests: `tests/unit/slider-reapply.test.ts`
- Passive false-positive note in index comments (oklch/chroma color-scheme)

### Verification checklist

- [ ] Pure decision helpers unit-tested without importing full `index.ts` (worker side effects)
- [ ] Mode switch does not call `isAlreadyDarkTheme` / `detectFramework` (grep test or spy design)
- [ ] `npm run test -- tests/unit/slider-reapply.test.ts tests/unit/theme-lifecycle.test.ts` green
- [ ] Manual smoke (if browser available): switch Photon↔Walker without F5; styles swap

### Anti-pattern guards

- Do not remove dark detection from **cold** `tick()` / first paint
- Do not leave previous algo style tags when switching
- Do not set `applied=true` without successful apply

### Commit message suggestion

`v3 phase2: mode switch via reset+apply without full tick`

---

## Phase 3: Photon clean failsafe

### What to implement

Restore **e8798ef spirit** with current slider integration and nested-media cancel (keep useful later fixes only).

1. **`generatePhotonInverterCSS`:**
   - `html { background-color: #ffffff; filter: invert(100%) hue-rotate(180+blueShift) [sliders]; min-height: 100vh }`
   - Media re-invert: `img, video, picture, canvas, iframe, svg, [style*="background-image"]`
   - Keep nested-media cancel rule from current file if present
   - **DELETE** brute-force `body * { background-color: #ffffff !important }`
   - **DELETE** AMOLED block (already removed field)
   - Optional surgical canvas only: `html, body { background-color: #fff }` — **not** `*`

2. **`fixTransparentBackgrounds`:**
   - Either remove entirely (prefer CSS-only failsafe), or keep as **idle** progressive fix **only** for transparent non-positioned elements, never absolute/fixed, never force whole tree white via CSS
   - If kept: cap nodes / rAF batch as today; skip if small page

3. **`style-template.ts` `backgroundFix` when invert:**
   - Align with Photon: **no** `* { #fff }`; only `html` (and optionally `body`) white canvas
   - Non-invert path unchanged (adjustment filters only)

4. **Tests:**
   - `generatePhotonInverterCSS` snapshot/string asserts: must **not** contain `body *` white rule
   - Must contain `invert(100%)` and media re-invert
   - Update `tests/unit/slider-reapply.test.ts` photon CSS expectations if any
   - Update `tests/unit/photon-inverter-performance.test.ts` if it encodes white-force

### Documentation references

- Clean structure summary: Phase 0 / git `e8798ef` (documented in discovery)
- Current anti-pattern location: `photon-inverter.ts` L139–143 “Brute Force Background Fix”
- Nested media cancel: keep from current photon file
- `buildCss` invert path: `style-template.ts` L95–108

### Verification checklist

- [ ] `rg "Brute Force|body \\*:not" src/content/algorithms/photon-inverter.ts` → no white-force
- [ ] `rg "background-color: #fff !important" src/content/style-template.ts` — only html/body if any, not `*`
- [ ] Unit tests for CSS generation green
- [ ] Photon remains fallback target for Walker/Chroma

### Anti-pattern guards

- Do not reintroduce AMOLED black under invert
- Do not strip hue-rotate (keep brand color correction + blueShift)
- Do not make Photon the quality default in UI labels (still “Fast / Failsafe”)

### Commit message suggestion

`v3 phase3: restore clean photon double-flip failsafe (no global white paint)`

---

## Phase 4: DOM Walker quality (default engine)

### What to implement

Walker becomes the **quality default** (`DEFAULTS.mode = "dom-walker"` until Phase 7).

1. **Core transform (keep contract):**
   - BG: if L > threshold → invert L (start threshold 50; consider soft band 40–60 with partial invert later if tests allow)
   - FG: if L < threshold → invert L
   - Preserve H/S; use `parseRgbFast` / `isTransparentFast` from color-utils (already)

2. **Canvas foundation (new, required):**
   - Before walk: ensure `html`/`body` get dark canvas if computed bg is light (inline or single style tag `#udr-walker-base`)
   - Reset must remove base tag + all inlines

3. **Transparency:**
   - Do **not** paint transparent nodes with parent color by default (hides images/overlays)
   - Leave transparent; rely on canvas + opaque ancestors
   - Optional: only fix text contrast when transparent over known dark canvas

4. **Batching / MO:** keep rAF batches, attribute observation for style/class, scroll deferral patterns already in file; fix any incomplete reset of timers/handlers (already mostly good)

5. **Photon fallback:** only `!document.body` or explicit budget (e.g. > N nodes processed with elapsed > budget) → `applyPhotonInverter` after `resetDomWalker`

6. **Do not** call `applyFilterCss` sliders inside walker (index owns filters for non-photon)

7. **Tests:**
   - Pure `invertLightness` cases (light bg → dark, dark text → light, mid-tone policy documented)
   - Reset clears inlines (jsdom)
   - Prefer extracting pure functions to test without full DOM if needed

### Documentation references

- Spec: `.archive/consultant_recommendations/dark_theme_engines_design.md` § DOM Walker (HSL rules)
- First implementation patterns: git `064b00a` / current `dom-walker.ts`
- Batch read/write: `tests/unit/dom-walker-batch-styles.test.ts` (pattern)
- color-utils: `src/utils/color-utils.ts`

### Verification checklist

- [ ] `DEFAULTS.mode === "dom-walker"` (or auto→walker mapping)
- [ ] Reset removes `#udr-walker-base` if introduced + all processed inlines
- [ ] No import of deleted oklch/perceptual
- [ ] Unit tests for invert math green
- [ ] Fallback to photon when no body

### Anti-pattern guards

- Do not replace Walker with Material gray palette
- Do not write nuclear CSS `*` rules in Walker
- Do not skip `resetDomWalker` on mode switch

### Commit message suggestion

`v3 phase4: walker quality default with canvas base and complete reset`

---

## Phase 5: Chroma remap (opus path without nuclear paint)

### What to implement

Reposition Chroma as **hard-site / design-system** engine, not global gray paint.

1. **Phase order (from `docs/algo3-design-spec.md`, adapted):**
   1. Framework / native dark → passive exit if activated (use `detectFramework` from `native-dark.ts`)
   2. CSS variable hijack: **remap** values in LCH/HSL (lower L for bg-like names, raise L for text-like) — **do not** map all bg vars to single `#121212`
   3. If hijack count ≥ threshold → skip heavy DOM walk; inject special/media CSS only
   4. Else limited semantic classification (roles) with **elevation bias**, not sole color source
   5. Contrast fix only where AA fails
   6. MutationObserver with budget; degrade → Photon

2. **Remove / ban:**
   - Catch-all `* { background + color !important }` patterns
   - Double-application of brightness/contrast/sepia/grayscale on `html` or media that duplicates `applyFilterCss`
   - Incomplete reset: track styled elements in a `Set` (not only WeakSet) **or** only use injectable style tags so reset is style-tag removal only (prefer **CSS-variable + style tags over inlines** for resetability)

3. **Reset must:**
   - Remove all chroma style ids
   - `clearActivationAttrs` / revert framework classes
   - Clear any inline map
   - Disconnect MO

4. **Budget:** progressive; hard fallback to Photon (e.g. 500–1500ms total) after `resetChromaSemantic` then `applyPhotonInverter`

5. **Tests:**
   - Variable remap pure function: light `#ffffff` bg var → dark-ish, not fixed single gray for all roles
   - Reset removes known style ids (jsdom)
   - No double-filter: chroma generated CSS must not include full page `filter: brightness` when sliders owned by index

### Documentation references

- `docs/algo3-design-spec.md` phases 1–6
- `src/utils/native-dark.ts` framework detection
- Current hijack patterns in `chroma-semantic.ts` (rewrite mapping, keep structure)
- Anti double-apply: `index.ts` applyFilterCss contract comments

### Verification checklist

- [ ] `rg "\\*:not\\(img\\)" src/content/algorithms/chroma-semantic.ts` → no nuclear catch-all bg+color
- [ ] Reset test: style tags gone after reset
- [ ] Fallback path calls photon after chroma reset
- [ ] `npm run test` subset for chroma/color-utils green

### Anti-pattern guards

- Do not ship fake “LCH” without honest comment if still HSL-based
- Do not activate native dark then also paint Material gray on top
- Do not leave `color-scheme: dark` without reset cleanup (breaks mode switch / detection)

### Commit message suggestion

`v3 phase5: chroma var-first remap with complete reset and photon fallback`

---

## Phase 6: Picture-balance optimizer

### What to implement

Replace contrast-only worker with joint **brightness + contrast** suggestion.

1. **Types** (`settings.d.ts`):

   ```ts
   export interface OptimizerResult {
     suggestedBrightness: number; // e.g. 80–120
     suggestedContrast: number; // 50–200
   }
   // Keep OptimizerSample { fg, bg }
   ```

   Optionally rename UI label to “Auto picture balance”; keep `optimizerEnabled` key for storage compatibility **or** rename with migration (prefer keep key, change behavior).

2. **Worker algorithm** (`optimizer-worker.ts`):
   - Sample luminances of fg/bg (existing parse + relLuminance)
   - Derive metrics: median contrast ratio, median bg luminance, median fg luminance
   - **Targets (document constants):** e.g. contrast median in ~5–8; bg L not crushed (~0.05–0.15 after theme); fg L comfortable (~0.7–0.9)
   - Output small adjustments from current settings (pass current brightness/contrast into analyze message)
   - **Never** only set contrast to 110 as “OK”
   - Cap deltas (e.g. ±15 brightness, ±20 contrast per run)

3. **Content apply path** (`index.ts`):
   - Pass `{ type: "analyze", samples, brightness, contrast }`
   - On result: clamp, apply via `reapplySliderSettings` or `applyCss` without clobbering mode
   - Persist: same dual path as today (per-site override contrast/brightness if present, else global)
   - **Default `optimizerEnabled: false`**

4. **Popup:**
   - Optimizer on does **not** permanently disable contrast slider (or only disable while “balancing…”); user can override
   - Prefer: when enabled, show “Auto” badge but keep sliders editable; next analyze may nudge

5. **Tests:**
   - Pure `suggestPictureBalance(metrics, current) → { brightness, contrast }` table-driven
   - Low contrast → raise contrast and/or brightness, not crush brightness
   - High harsh contrast → lower contrast, not lower brightness to pure black
   - Extract pure function to `src/utils/picture-balance.ts` so worker and tests share logic (worker can duplicate thin wrapper if worker bundling forbids import — prefer shared module if build allows)

### Documentation references

- Current decision table: `optimizer-worker.ts` L171–192 (replace entirely)
- Persistence: `index.ts` optimizer onmessage + `writeSiteOverride`
- Defaults: `optimizerEnabled: true` → false
- Test patterns: Phase 0 optimizer discovery + `tests/contrast.test.ts` luminance math

### Verification checklist

- [ ] `BASE_CONTRAST_PERCENTAGE = 110` alone is gone as “success” path
- [ ] `OptimizerResult` has brightness + contrast
- [ ] DEFAULTS.optimizerEnabled === false
- [ ] Unit tests for suggest function green
- [ ] Popup no longer claims contrast-only

### Anti-pattern guards

- Do not sample before theme applied
- Do not write storage on every tiny nudge without debounce
- Do not re-enable silent global contrast jumps users hate

### Commit message suggestion

`v3 phase6: picture-balance optimizer (brightness+contrast), default off`

---

## Phase 7: Auto mode + per-site winner cache

### What to implement

1. **Concrete mode resolution:**

   ```ts
   type ConcreteMode = "photon-inverter" | "dom-walker" | "chroma-semantic";
   function resolveConcreteMode(mode: Mode, cached?: ConcreteMode): ConcreteMode;
   ```

   - `auto` + cache → cached
   - `auto` + no cache → run selector (below)
   - non-auto → as selected

2. **Scoring (after trial apply):**
   - Sample N elements (reuse contrast sample selectors)
   - Metrics: % of large opaque bgs still light (L > 0.5); median text contrast; optional pure-black crush rate
   - Score 0–100; higher better
   - Pure function `scoreThemeSample(samples): number` in `src/utils/theme-score.ts`

3. **Auto selection algorithm (cold or when auto + no cache):**
   - Order: try `dom-walker` → score → if score ≥ T_good stop; else reset → try `chroma-semantic` → score; else reset → `photon-inverter`
   - Time budget total (e.g. 400ms) — if exceeded, keep best so far or photon
   - **Cache** winner:
     ```ts
     // Preferred: store under site override without fighting user mode
     perSite[origin].autoWinner?: ConcreteMode  // new optional field on SiteOverride
     // When user mode is "auto", effective concrete = autoWinner ?? select()
     // When user picks explicit mode, do not overwrite autoWinner unless "re-run auto"
     ```
   - Add `autoWinner?: "photon-inverter" | "dom-walker" | "chroma-semantic"` to `SiteOverride` in types + STORAGE_SCHEMA

4. **Mode switch / tick:**
   - If effective.mode === `auto`, resolve concrete before `applyCss`
   - Fast slider reapply uses concrete current engine (track `currentConcreteMode` separately from settings.mode)

5. **UI:**
   - Auto button in popup/sites
   - Sites list badge: `Auto (Walker)` when winner known
   - Optional: “Re-detect for this site” clears `autoWinner` and re-runs

6. **Tests:**
   - `resolveConcreteMode` cases
   - `scoreThemeSample` ordering (good dark page > still-white page)
   - Selection prefers higher score
   - User explicit mode never auto-overwritten

### Documentation references

- SiteOverride write: `site-override.ts` `writeSiteOverride`
- Policy merge: only theme override fields — ensure `autoWinner` not stripped incorrectly (it is site-level sibling, not under Settings.override)
- Phase 0 product: try→score→stick

### Verification checklist

- [ ] `Mode` includes `auto`; concrete engines 3 only
- [ ] `autoWinner` persisted and dual-read safe
- [ ] Unit tests for score + resolve
- [ ] Mode switch Auto→Photon works without reload (Phase 2 path)
- [ ] DEFAULTS.mode can become `auto` after tests pass

### Anti-pattern guards

- Do not run all 3 engines on every slider drag
- Do not confuse settings.mode `auto` with data-udr-mode concrete attribute (set `data-udr-mode` to **concrete** engine for CSS selectors)
- Do not block first paint forever — budget + photon floor

### Commit message suggestion

`v3 phase7: auto mode with score-and-cache per site`

---

## Phase 8: Docs, schema, regression, cleanup

### What to implement

1. **STORAGE_SCHEMA.md** — rewrite Mode union, remove amoled, document optimizer picture-balance, `autoWinner`, defaults
2. **docs/optimizations_and_info.md** — algorithms section: 3 engines + auto; FOUC keep; remove stale “dom-walker deprecated” / wrong applyFilterCss claims
3. **readme.md** — features list: modes, auto, per-site, no AMOLED
4. **tests/regression/config.ts** — `ALL_ALGORITHMS` = three concrete modes; default mode walker or auto; drop amoled presets
5. **tests/regression/perf/benchmarks.test.ts** — remove oklch/perceptual loaders
6. **Archive** old design notes if helpful; leave `plans/04-v3-rebuild.md` as authority
7. **Popup copy** — short tooltips: Fast / Quality / Smart / Auto
8. Remove dead exports, unused diag if desired (optional)

### Documentation references

- `STORAGE_SCHEMA.md` structure
- `tests/regression/README.md` for algo list mentions
- `AGENTS.md` test/lint/build

### Verification checklist

- [ ] Docs match types
- [ ] Regression config imports only existing modules
- [ ] `npm run build` green

### Anti-pattern guards

- Do not leave STORAGE_SCHEMA claiming 5 algorithms
- Do not document invert FOUC

### Commit message suggestion

`v3 phase8: docs, schema, regression config for three-engine + auto`

---

## Phase 9: Full verification (mandatory before merge)

### What to implement

No features — proof only.

1. **Anti-pattern greps:**

   ```bash
   rg "oklch-cascade|perceptual-remap" src/
   rg "Brute Force Background Fix" src/
   rg "amoled" src/types src/utils/defaults.ts src/popup
   rg "filter: invert" src/content/instant-shield.ts   # must NOT match invert shield
   rg "brightness\\(" src/content/instant-shield.ts    # must match
   rg "suggestedContrast" src/content/optimizer-worker.ts  # should be picture-balance fields
   ```

2. **Commands (AGENTS.md):**

   ```bash
   npm run lint
   npm run test
   npm run build
   ```

3. **Manual smoke checklist (document results in commit or PR body):**
   - [ ] Cold load light site: FOUC dim then Walker/Auto theme
   - [ ] Slider drag live updates without F5
   - [ ] Switch all 4 modes without F5; each reset clean
   - [ ] Disable global: theme + shield gone
   - [ ] Per-site mode override sticks after reload
   - [ ] Auto caches winner for origin
   - [ ] Optimizer off by default; when on, brightness and contrast may both move mildly
   - [ ] Native dark site → passive (skip-dark)

4. **Fix any failures** with the smallest change; do not open Phase 10 feature creep.

### Verification checklist

- [ ] lint green
- [ ] test green
- [ ] build green
- [ ] greps clean
- [ ] smoke notes recorded

### Anti-pattern guards

- Do not “fix” tests by deleting them
- Do not reintroduce fifth algorithm to make benchmarks pass

### Commit message suggestion

`v3 phase9: verification green — three engines, auto, lifecycle, picture-balance`

---

## Subagent execution guide (for orchestrator)

### Branch setup (once)

```bash
cd /home/cam-test/repos/UltraDark
git checkout -b rebuild/v3-engines
```

### Per-phase subagent prompt template

```text
You are implementing UltraDark v3 Phase N from plans/04-v3-rebuild.md.
Workspace: /home/cam-test/repos/UltraDark
Branch: rebuild/v3-engines

Rules from AGENTS.md: no any; explicit returns; relative imports; debugSync not console.log;
do not throw; npm run test after significant change; format/lint before commit.

Read Phase N completely. Use ONLY Allowed APIs from Phase 0.
Do not implement later phases.
After work: run verification checklist for Phase N.
Commit with the suggested message if checks pass.
Report: files changed, checklist results, residual risks.
```

### Parallelism

| Safe parallel                                             | Must be serial                                                      |
| --------------------------------------------------------- | ------------------------------------------------------------------- |
| Phase 1 UI HTML vs types (same PR still serial preferred) | Phases 1→2→3→4→5→6→7→8→9 in order                                   |
| Phase 8 docs after 7                                      | Phase 3 Photon and Phase 4 Walker both need Phase 2 lifecycle first |

**Recommended:** one phase per subagent, serial, verify, commit, next.

### Definition of done (product)

- [ ] Three concrete engines + Auto
- [ ] No AMOLED, no oklch/perceptual modes
- [ ] Clean Photon without global white paint
- [ ] Walker default-quality path
- [ ] Chroma without nuclear `*`
- [ ] Mode switch without reload
- [ ] Live sliders
- [ ] Picture-balance optimizer default off
- [ ] Auto score+cache per site
- [ ] FOUC/page-policy preserved
- [ ] Per-site schema preserved/extended only with `autoWinner`
- [ ] lint + test + build green

---

## Risk register

| Risk                                  | Mitigation                                                                           |
| ------------------------------------- | ------------------------------------------------------------------------------------ |
| Chroma remap still weak on SPAs       | Auto falls back to Photon; per-site manual override                                  |
| Auto flickers during try engines      | Shield stays until first complete apply; budget; prefer Walker first                 |
| Incomplete reset regressions          | Phase 2 + per-engine reset tests; style-tag-first Chroma                             |
| Storage migration breaks old users    | Strip unknown modes to walker; strip amoled; map oklch/perceptual → chroma or walker |
| Optimizer still hated                 | Default off; small deltas; dual knobs                                                |
| Scope creep (HDR, gradients, bitwise) | Explicitly out of v3                                                                 |

## Out of scope (v3)

- New sixth algorithm
- True CIELAB canvas filters
- Computer-vision image classification
- MV3 migration
- Full Playwright e2e suite (optional stretch if time)
- Redesigning FOUC to something other than brightness dim

---

## Appendix A: File touch map

| Area           | Files                                                                                             |
| -------------- | ------------------------------------------------------------------------------------------------- |
| Types/defaults | `src/types/settings.d.ts`, `src/utils/defaults.ts`, `STORAGE_SCHEMA.md`                           |
| Storage/site   | `src/utils/storage.ts`, `src/utils/site-override.ts`                                              |
| Lifecycle      | `src/content/index.ts`, optional `src/content/theme-lifecycle.ts`                                 |
| Engines        | `photon-inverter.ts`, `dom-walker.ts`, `chroma-semantic.ts`; delete oklch/perceptual              |
| Style          | `src/content/style-template.ts`                                                                   |
| Optimizer      | `optimizer-worker.ts`, optional `src/utils/picture-balance.ts`                                    |
| Auto           | `src/utils/theme-score.ts`, site-override field, index resolve                                    |
| FOUC (keep)    | `instant-shield.ts`, `early-bootstrap.ts`, `early.ts`, `page-policy.ts`                           |
| UI             | `popup/index.html/ts`, `popup/sites.html/ts`, `popup/style.css` / `sites.css` as needed           |
| Tests          | unit lifecycle, photon CSS, walker, chroma reset, picture-balance, theme-score; regression config |
| Docs           | `readme.md`, `docs/optimizations_and_info.md`, this plan                                          |

## Appendix B: Mode migration map

| Stored old mode    | v3 concrete                 |
| ------------------ | --------------------------- |
| `photon-inverter`  | photon-inverter             |
| `dom-walker`       | dom-walker                  |
| `chroma-semantic`  | chroma-semantic             |
| `oklch-cascade`    | chroma-semantic (or walker) |
| `perceptual-remap` | chroma-semantic (or walker) |
| missing / unknown  | dom-walker                  |
| `auto`             | resolve + cache             |

Implement migration in `getSettings` or single `normalizeMode(m: string): Mode` used by storage + UI.

---

_End of plan. Execute phases 1–9 via subagents on branch `rebuild/v3-engines`._
