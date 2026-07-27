# Plan: Unify FOUC page policy (code-review fixes)

**Goal:** Keep the FOUC fix behavior (optimistic dim + fast disable/media tear-down) while **deleting the parallel policy stack**. One page-policy module decides “should we theme this document?” for both `document_start` early bootstrap and `document_idle` main tick.

**Branch context:** Uncommitted FOUC gate work on `wire-sliders-again` (`early-bootstrap.ts`, index gates, tests). This plan **restructures** that work; it does not re-litigate brightness vs invert.

**Review blockers this plan addresses:**

1. Enable/exclude policy implemented twice (`shouldKeepOptimisticShield` ≈ `effectiveSettingsFrom` + `!use.enabled || excluded`)
2. Bespoke `loadSettingsForEarlyGate` reimplements `getSettings` with cast-heavy probing
3. Redundant `removeShield` + `removePreInjectCss` + `cleanupIfNeeded` triples
4. Misnamed `isDocumentEligibleForEarlyShield` used in main pipeline
5. Conflicting media eligibility (contentType allowlist vs path denylist)

---

## Phase 0: Documentation Discovery (DONE)

### Sources consulted

| Source                                                        | Finding                                                                                                                             |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `src/content/early-bootstrap.ts`                              | Parallel policy: eligibility, `isEffectivelyEnabled`, `shouldKeepOptimisticShield`, `loadSettingsForEarlyGate`, `runEarlyBootstrap` |
| `src/content/early.ts`                                        | Thin entry: `runEarlyBootstrap()` only                                                                                              |
| `src/content/index.ts` L161–183, L189–210, L570–596, L728–740 | Local `effectiveSettingsFrom`; media + enable gates; redundant tear-down; `cleanupIfNeeded`                                         |
| `src/content/instant-shield.ts`                               | Canonical apply/remove for `#udr-shield` / `#udr-preinject`                                                                         |
| `src/utils/storage.ts`                                        | Canonical `getSettings()` + DEFAULTS merge; `KEY = "settings"` (private)                                                            |
| `src/utils/regex.ts`                                          | `urlExcluded(url, patterns)`                                                                                                        |
| `src/utils/defaults.ts`                                       | `DEFAULTS`                                                                                                                          |
| `src/types/settings.d.ts`                                     | `Settings`, `SiteOverride`                                                                                                          |
| `tests/unit/early-bootstrap.test.ts`                          | Real production gate tests (media, global off, per-site, excludeRegex)                                                              |
| `tests/unit/shield-optimization.test.ts`                      | Real `instant-shield` DOM tests                                                                                                     |
| `tests/unit/slider-reapply.test.ts`                           | Does **not** test `effectiveSettingsFrom` (mirrors other logic)                                                                     |
| `docs/optimizations_and_info.md` L15–24                       | Current FOUC architecture notes                                                                                                     |
| `plans/01-fouc-shield-restore.md`                             | Historical FOUC restore — **stale** Allowed APIs (shield no longer lives only in index); still useful anti-patterns                 |
| `scripts/build-scripts.cjs` L68–79                            | esbuild IIFE: `early.ts` → `dist/src/content/early.js`                                                                              |
| `manifest.json` L19–29                                        | early @ `document_start`, index @ `document_idle`                                                                                   |
| `AGENTS.md`                                                   | `npx vitest run path/to/file.test.ts`; lint/format; build order                                                                     |

### Allowed APIs (exist today — use these, do not invent)

| API                                                                          | Path                                                                | Notes                                           |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------- | ----------------------------------------------- |
| `getSettings()`                                                              | `src/utils/storage.ts`                                              | Canonical storage read + DEFAULTS merge         |
| `urlExcluded(url, patterns)`                                                 | `src/utils/regex.ts`                                                | Exclude list                                    |
| `DEFAULTS`                                                                   | `src/utils/defaults.ts`                                             | Settings fill                                   |
| `applyShield` / `removeShield` / `ensurePreInjectCss` / `removePreInjectCss` | `src/content/instant-shield.ts`                                     | Hard remove only                                |
| `effectiveSettingsFrom` body                                                 | `src/content/index.ts` L161–183                                     | **Copy then export** — canonical merge          |
| Eligibility body                                                             | `src/content/early-bootstrap.ts` L31–74                             | **Move/rename** — document themeability         |
| `runEarlyBootstrap` flow                                                     | `src/content/early-bootstrap.ts` L171–222                           | Orchestration only after extract                |
| `cleanupIfNeeded` body                                                       | `src/content/index.ts` L728–740                                     | Full cleanup when applied / FOUC shell when not |
| Test harness                                                                 | `tests/unit/early-bootstrap.test.ts`, `shield-optimization.test.ts` | JSDOM + real imports + `vi.waitFor`             |

### Anti-patterns (do NOT)

- Invent new browser APIs, manifest fields, or sync storage
- Await storage **before** optimistic shield apply on eligible HTML (reintroduces white FOUC when plugin is on)
- Reimplement `getSettings` / DEFAULTS merge in early (delete `loadSettingsForEarlyGate`)
- Keep both `shouldKeepOptimisticShield` **and** `effectiveSettingsFrom` as separate sources of truth
- Fade `style.opacity` on a `<style>` node for handoff (broken Opt-7 pattern)
- Import full `src/content/index.ts` in unit tests (worker + side effects)
- “Mirror” policy logic in tests — import production exports
- Use `originFromUrl` for per-site keys in content without an intentional migration (`originFromUrl` drops port; content currently uses `new URL(url).origin` — **keep `.origin` for this plan**)
- Expand `index.ts` past ~1000 lines (currently ~762) — extract, don’t grow
- Touch `src/content/index.ts.2` / `.3` / `.dom*` backup files

### Target architecture (after plan)

```
src/content/page-policy.ts          ← pure decisions
  isThemeableDocument(doc, loc)
  resolvePagePolicy(settings, url)  → { shouldApply, use, excluded, per }

src/content/instant-shield.ts       ← DOM inject/remove only (unchanged role)

src/content/early-bootstrap.ts      ← thin orchestration
  if !themeable → mark skip; return
  applyShield + ensurePreInjectCss
  getSettings() → if !shouldApply → remove shell

src/content/index.ts
  tick / handleSettingsUpdated:
    resolve policy once
    if !themeable || !shouldApply → abortThemeArtifacts(); return
    else continue algorithms
```

**Deleted after plan:**  
`loadSettingsForEarlyGate`, `shouldKeepOptimisticShield`, `isEffectivelyEnabled`, casted `browser` probing, `isDocumentEligibleForEarlyShield` name, redundant remove triples at gate sites.

---

## Phase 1: Extract `page-policy.ts` (pure decisions)

### What to implement

1. **Create** `src/content/page-policy.ts`.

2. **Copy** merge logic from `src/content/index.ts` L161–183 into an **exported** function:

   ```ts
   export function resolvePagePolicy(
     base: Settings,
     url: string
   ): {
     use: Settings;
     excluded: boolean;
     per: Settings["perSite"][string];
     shouldApply: boolean; // use.enabled && !excluded
   };
   ```

   - Body of merge/exclude: **copy** from `effectiveSettingsFrom` (same `new URL(url).origin`, same `per.override`, same `per.enabled` boolean override, same `urlExcluded`).
   - Add `shouldApply: use.enabled && !excluded`.
   - Harden URL parse with try/catch like early helpers (`early-bootstrap.ts` L85–93, L112–125): on bad URL, treat as `per = {}`, `excluded = urlExcluded if patterns work`, do not throw.

3. **Move** eligibility from `early-bootstrap.ts` L31–74 into:

   ```ts
   export function isThemeableDocument(doc: Document = document, loc: Location = location): boolean;
   ```

   - Rename only for this phase; **do not** change eligibility heuristics yet (Phase 4).
   - Optionally re-export temporary alias `isDocumentEligibleForEarlyShield = isThemeableDocument` **only if** needed for a soft cutover; prefer updating all call sites in Phase 2–3 and **no** alias.

4. **Do not** put storage I/O or DOM inject/remove in this file.

### Documentation references

- Merge pattern: `src/content/index.ts` L161–183
- Eligibility: `src/content/early-bootstrap.ts` L31–74
- Types: `src/types/settings.d.ts`
- Exclude: `src/utils/regex.ts` L48–52

### Verification checklist

- [ ] `page-policy.ts` exports `resolvePagePolicy` and `isThemeableDocument` only (plus types if needed)
- [ ] `grep -n "effectiveSettingsFrom\|shouldKeepOptimisticShield\|loadSettingsForEarlyGate" src/content/page-policy.ts` → no hits for deleted names
- [ ] File stays pure: no `browser.storage`, no `applyShield`/`removeShield`
- [ ] `npx vitest run tests/unit/page-policy.test.ts` (added in Phase 5; may land same PR as Phase 1)

### Anti-pattern guards

- Do not import algorithms, worker, or `index.ts`
- Do not switch to `originFromUrl` (port drop) without a separate migration plan
- Do not await anything

---

## Phase 2: Thin `early-bootstrap.ts` onto shared policy + `getSettings`

### What to implement

1. **Rewrite** `runEarlyBootstrap` orchestration to:

   ```
   if EARLY_ATTR set → return
   if !isThemeableDocument(doc, loc) → EARLY_ATTR=skip-media; return
   EARLY_ATTR=1; applyShield(); ensurePreInjectCss()
   void gate():
     try settings = await getSettings()
     catch / fail → leave optimistic (main tick decides) OR log + leave
     if !resolvePagePolicy(settings, url).shouldApply → remove shell; EARLY_ATTR=gated-off
   ```

2. **Import** `getSettings` from `../utils/storage` (Allowed API). Delete `loadSettingsForEarlyGate` entirely.

3. **Delete** from early-bootstrap (or leave as deprecated one-line wrappers only if tests need a soft cut — prefer delete):
   - `isEffectivelyEnabled`
   - `shouldKeepOptimisticShield`
   - `loadSettingsForEarlyGate`
   - `isDocumentEligibleForEarlyShield` (callers use `isThemeableDocument` from page-policy)
   - `StorageSettingsBlob` and cast-heavy `globalThis as unknown as { browser?: ... }`

4. Keep **`EARLY_ATTR`** and `runEarlyBootstrap` here (or move `EARLY_ATTR` to page-policy only if both need it — prefer keep attribute ownership in bootstrap).

5. **`early.ts` stays** one-liner calling `runEarlyBootstrap()` (build entry pattern from `scripts/build-scripts.cjs` L68–79).

### Documentation references

- Bootstrap flow to preserve: `src/content/early-bootstrap.ts` L171–222
- Storage: `src/utils/storage.ts` L7–15
- Shield DOM: `src/content/instant-shield.ts`
- Entry: `src/content/early.ts`
- Docs intent: `docs/optimizations_and_info.md` L15–24 (update names in Phase 6)

### Verification checklist

- [ ] `grep -n "loadSettingsForEarlyGate\|shouldKeepOptimisticShield\|isEffectivelyEnabled\|as unknown as" src/content/early-bootstrap.ts` → empty
- [ ] `grep -n "getSettings" src/content/early-bootstrap.ts` → present
- [ ] Optimistic apply still happens **before** any `await` on eligible HTML
- [ ] `npx vitest run tests/unit/early-bootstrap.test.ts` (updated imports in Phase 5)
- [ ] `npm run build:scripts` produces `dist/src/content/early.js` without error

### Anti-pattern guards

- Do not await `getSettings` before `applyShield` on themeable docs
- Do not reintroduce custom storage KEY string — use `getSettings` only
- Do not expand early into algorithm/dark-detection logic

---

## Phase 3: Wire `index.ts` to `resolvePagePolicy` + single abort helper

### What to implement

1. **Delete** local `effectiveSettingsFrom` from `index.ts`.

2. **Import** from `./page-policy`:

   ```ts
   import { isThemeableDocument, resolvePagePolicy } from "./page-policy";
   ```

3. **Replace** media + enable gates in `tick` and `handleSettingsUpdated` with one pattern:

   ```ts
   if (!isThemeableDocument()) {
     abortThemeArtifacts();
     return;
   }
   const s = await getCachedSettings();
   const { use, excluded, per, shouldApply } = resolvePagePolicy(s, location.href);
   if (!shouldApply) {
     abortThemeArtifacts();
     return;
   }
   // continue with use / per ...
   ```

4. **Introduce** a single local abort helper (name optional: `abortThemeArtifacts`):

   ```ts
   function abortThemeArtifacts(): void {
     // One call: full theme off + FOUC shell off + worker/observer
     cleanupIfNeeded(); // already removes shield/preinject when !applied
     // If applied, removeCss already strips shield/preinject via removeCss path
   }
   ```

   **Critical:** Verify `removeCss` already calls `removeShield` + `removePreInjectCss` (index L328–329). Then gate paths should call **only** `cleanupIfNeeded()` (or a thin wrapper that always ensures shell gone).

   Delete the triple:

   ```ts
   removeShield();
   removePreInjectCss();
   cleanupIfNeeded();
   ```

   at every gate site — replace with one abort call.

5. **Optional harden `cleanupIfNeeded`:** always `removeShield` + `removePreInjectCss` even when `applied` is true (idempotent), so abort never depends on call-site order. Prefer this if `removeCss` path is ever skipped.

### Documentation references

- Current gates: `src/content/index.ts` L189–210, L570–596
- Cleanup: L728–740 and `removeCss` L292–338
- Call sites of `effectiveSettingsFrom`: only `handleSettingsUpdated` and `tick` (discovery confirmed)

### Verification checklist

- [ ] `grep -n "function effectiveSettingsFrom" src/content/index.ts` → empty
- [ ] `grep -n "isDocumentEligibleForEarlyShield" src/` → empty
- [ ] `grep -n "removeShield();\n.*removePreInjectCss();\n.*cleanupIfNeeded" src/content/index.ts` → empty (no triple)
- [ ] `tick` and `handleSettingsUpdated` both use `resolvePagePolicy(...).shouldApply`
- [ ] Per-site force-on when global off still works (covered by page-policy tests)
- [ ] `npx vitest run tests/unit/slider-reapply.test.ts tests/unit/shield-optimization.test.ts`

### Anti-pattern guards

- Do not re-check `s.enabled` instead of `shouldApply` / `use.enabled`
- Do not import early-bootstrap from index for policy (index imports page-policy only)
- Do not grow index with new eligibility heuristics — those live in page-policy

---

## Phase 4: Simplify document eligibility (contentType-first)

### What to implement

1. In `isThemeableDocument`, make heuristics **consistent**:

   **Recommended order (copy structure, tighten rules):**
   1. Protocol denylist (keep): `about:`, `view-source:`, `chrome:`, `resource:`, `moz-extension:`, `chrome-extension:`
   2. If `document.contentType` is a non-empty string:
      - Allow only HTML-family: `/html|xhtml/i` (drop broad `xml|svg` allow **or** keep xml/svg only when you intentionally theme those documents — default: **HTML only**)
      - Reject everything else (`image/*`, `video/*`, `multipart/*`, `application/pdf`, etc.)
   3. Path extension denylist (`MEDIA_PATH_RE`): **only when contentType is missing/empty** (document_start edge). When contentType is `text/html`, do **not** reject `*.pdf` / `*.svg` path segments.
   4. Default true when neither signals media

2. Update comments to state: path regex is a fallback for empty contentType, not a second source of truth.

### Documentation references

- Current eligibility: `src/content/early-bootstrap.ts` L20–74 (before move) / `page-policy.ts` after Phase 1
- User bug: raw MJPEG / image documents — primarily `contentType`
- Docs: `docs/optimizations_and_info.md` media-skip bullet

### Verification checklist

- [ ] `text/html` + path ending `.jpg` still themeable (path heuristic does not override HTML contentType)
- [ ] `image/jpeg` not themeable
- [ ] `multipart/x-mixed-replace` not themeable
- [ ] empty contentType + `.mjpeg` path not themeable
- [ ] `npx vitest run tests/unit/page-policy.test.ts tests/unit/early-bootstrap.test.ts`

### Anti-pattern guards

- Do not invent URL keyword matching (`/stream`, `/camera`) — brittle false positives
- Do not leave contentType allow `svg` while path denies `.svg`

---

## Phase 5: Tests (production imports only)

### What to implement

1. **Create** `tests/unit/page-policy.test.ts` by **copying harness patterns** from:
   - Pure gate cases: `tests/unit/early-bootstrap.test.ts` L91–157
   - Media eligibility + `setContentType`: same file L25–89
   - `baseSettings` style: `tests/unit/slider-reapply.test.ts` / DEFAULTS merge

2. **Cover** `resolvePagePolicy`:
   - global disabled → `shouldApply false`
   - global enabled → `shouldApply true`
   - per-site `enabled: false` → false
   - per-site `enabled: true` while global false → true
   - per-site `exclude: true` → `excluded true`, `shouldApply false`
   - `excludeRegex` match → false
   - `per.override` merges into `use` (brightness etc.) — **missing today**
   - bad URL does not throw

3. **Cover** `isThemeableDocument` (Phase 4 rules):
   - HTML contentType allow
   - image / multipart / video reject
   - HTML contentType + media-looking path still allow
   - empty contentType + media path reject
   - about: reject

4. **Update** `tests/unit/early-bootstrap.test.ts`:
   - Import eligibility from `page-policy` **or** only test `runEarlyBootstrap` integration
   - Mock `browser.storage.sync.get` still works with real `getSettings` (must return `{ settings: {...} }` shape — same as today)
   - Remove imports of deleted symbols

5. Keep `tests/unit/shield-optimization.test.ts` unchanged except renames if any.

### Documentation references

- AGENTS.md: `npx vitest run path/to/file.test.ts`
- Storage shape: `src/utils/storage.ts` L7–9 (`got[KEY]` where KEY is `"settings"`)
- Mock pattern: `tests/unit/early-bootstrap.test.ts` gated-off test with `vi.fn().mockResolvedValue`

### Verification checklist

```bash
npx vitest run tests/unit/page-policy.test.ts \
  tests/unit/early-bootstrap.test.ts \
  tests/unit/shield-optimization.test.ts \
  tests/unit/slider-reapply.test.ts
```

- [ ] All pass
- [ ] No test file reimplements merge logic locally (import production)

### Anti-pattern guards

- Do not import `src/content/index.ts` in unit tests
- Do not leave tests for deleted APIs failing “expected” — update or delete those cases
- Do not use `any` outside tests (AGENTS); tests may use mocks freely

---

## Phase 6: Docs + verification

### What to implement

1. **Update** `docs/optimizations_and_info.md` Instant Shield bullets to name:
   - `page-policy.ts` (`isThemeableDocument`, `resolvePagePolicy`)
   - early uses `getSettings` **after** optimistic paint protection
   - main and early share the same `shouldApply`

2. **Optional note** in `plans/01-fouc-shield-restore.md` header: superseded for policy layer by `plans/02-fouc-page-policy-unify.md` (do not rewrite entire historical plan).

3. **Run full verification** (below).

### Documentation references

- Current FOUC docs: `docs/optimizations_and_info.md` L15–24
- Build: `scripts/build-scripts.cjs`, AGENTS.md build order

### Verification checklist (final)

```bash
# Unit
npx vitest run tests/unit/page-policy.test.ts \
  tests/unit/early-bootstrap.test.ts \
  tests/unit/shield-optimization.test.ts \
  tests/unit/slider-reapply.test.ts \
  tests/global-disable.test.ts

# Lint / format
npm run lint
npm run format:check   # or npm run format if needed

# Bundle
npm run build
# expect dist/src/content/early.js and index.js
```

**Anti-pattern greps:**

```bash
# No parallel policy leftovers
grep -n "shouldKeepOptimisticShield\|isEffectivelyEnabled\|loadSettingsForEarlyGate\|isDocumentEligibleForEarlyShield" src/ tests/ && exit 1 || true

# No cast-heavy browser reimplementation in early path
grep -n "as unknown as" src/content/early-bootstrap.ts src/content/page-policy.ts && exit 1 || true

# early.ts still has no direct storage await before bootstrap call
grep -n "getSettings\|storage" src/content/early.ts && exit 1 || true

# removeShield still hard-remove (no opacity fade)
grep -n "style.opacity" src/content/instant-shield.ts && exit 1 || true
```

**Manual QA (Firefox temporary add-on):**

1. Global disable ON → navigate HTML page → no stuck dim (brief flash OK, gone within storage latency)
2. Global disable ON → open raw MJPEG / `image/jpeg` URL → never dimmed
3. Global enable ON → light HTML page → FOUC shield then real algorithm (no white first paint regression)
4. Per-site exclude → no shield stick after gate
5. Popup toggle off on live tab → cleanup still works (`udr:settings-updated`)

### Anti-pattern guards

- Do not bump version/manifest solely in this refactor unless release process requires it
- Do not “fix” unrelated dark-detection changes in the same commit if avoidable — keep FOUC policy commits focused

---

## Phase ordering & commits

| Phase | Deliverable                                       | Suggested commit message                                                 |
| ----- | ------------------------------------------------- | ------------------------------------------------------------------------ |
| 1     | `page-policy.ts` + tests can land together with 5 | `refactor(content): extract shared page-policy for enable/exclude/media` |
| 2     | early uses getSettings + policy                   | `fix(fouc): gate early shield via shared policy and getSettings`         |
| 3     | index uses policy + single abort                  | `refactor(content): use resolvePagePolicy in tick and settings-updated`  |
| 4     | eligibility tighten                               | `fix(fouc): contentType-first themeable document check`                  |
| 5     | tests                                             | (merge into 1–4 commits or one `test: page-policy coverage`)             |
| 6     | docs + greps + build                              | `docs: document unified FOUC page policy`                                |

Prefer **more small commits** (AGENTS.md) over one megacommit.

---

## Out of scope (explicit)

- Changing `SHIELD_BRIGHTNESS_PERCENT` (10%)
- Migrating popup/background to port-aware origins (`originFromUrl` vs `.origin`)
- Schedule evaluation inside content scripts
- Manifest CSS reintroduction
- E2E paint-timing automation
- Cleaning backup files `index.ts.2` etc.

---

## Success criteria

1. **One** enable/exclude/media decision path for early + main
2. Early still paints shield **before** storage await on themeable HTML
3. Disabled / excluded / media never leave a stuck dim (fast gate + idle abort)
4. No duplicate settings loader; no cast-heavy browser fork
5. Tests import production policy; suite green; build produces early.js
6. `index.ts` does not grow past 1k lines

---

## Confidence / residual risks

| Risk                                                       | Mitigation                                                                                                        |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `getSettings` in early slightly larger bundle              | Acceptable; esbuild already bundles defaults/regex; measure via `npm run build:scripts`                           |
| Storage failure leaves optimistic shield                   | Documented; main tick still tears down on idle; media never applied                                               |
| Port origin inconsistency with popup                       | Out of scope; both content paths keep `.origin`                                                                   |
| Historical plan `01` greps require “zero storage in early” | Superseded: zero storage **before paint**, storage **after** optimistic apply is required for disable correctness |
