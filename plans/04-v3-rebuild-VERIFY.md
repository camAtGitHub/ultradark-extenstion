# UltraDark v3 Phase 9 — Full verification

**Branch:** `rebuild/v3-engines`  
**Date:** 2026-08-10  
**Scope:** Proof only — no feature work.

## Grep results

| Check | Expected | Result |
| ----- | -------- | ------ |
| `rg "oklch-cascade\|perceptual-remap" src/` | No live modes; migration map OK | **PASS** — only `src/utils/defaults.ts` legacy map → `chroma-semantic` |
| `rg "Brute Force Background Fix" src/` | No matches | **PASS** — none |
| `rg "amoled" src/types src/utils/defaults.ts src/popup` | No Settings field / UI | **PASS** — none |
| `rg "filter: invert" src/content/instant-shield.ts` | Must NOT match invert shield | **PASS** — none |
| `rg "brightness\\(" src/content/instant-shield.ts` | Must match dim shield | **PASS** — brightness FOUC shield present |
| `rg "suggestedContrast" src/content/optimizer-worker.ts` | Picture-balance fields | **PASS** — worker returns `suggestedBrightness` + `suggestedContrast` via `suggestPictureBalance` |

### Related surface checks

- `Mode` = `"photon-inverter" \| "dom-walker" \| "chroma-semantic" \| "auto"` (4 members)
- Algorithms dir: only `photon-inverter.ts`, `dom-walker.ts`, `chroma-semantic.ts`
- Default `mode: "auto"`, `optimizerEnabled: false`
- `amoled` only as migration strip in `src/utils/storage.ts` (delete legacy key)
- Untracked junk backups (`src/content/index.ts.2` etc.) still mention amoled — **not part of product build**; not under active modules

## Commands

| Command | Status |
| ------- | ------ |
| `npm run lint` | **GREEN** — 0 errors (3 pre-existing warnings: unused HEX regexes in color-utils; unused eslint-disable in get-settings test) |
| `npm run test` | **GREEN** — 36 files, **447** tests passed |
| `npm run build` | **GREEN** — vite + esbuild scripts (background, optimizer worker, content, early) |

## Manual smoke

**Not run in CI/agent (no browser).**

Checklist deferred to human QA before merge:

- [ ] Cold load light site: FOUC dim then Walker/Auto theme
- [ ] Slider drag live updates without F5
- [ ] Switch all 4 modes without F5; each reset clean
- [ ] Disable global: theme + shield gone
- [ ] Per-site mode override sticks after reload
- [ ] Auto caches winner for origin
- [ ] Optimizer off by default; when on, brightness and contrast may both move mildly
- [ ] Native dark site → passive (skip-dark)

## Product definition-of-done (code-side)

| Item | Status |
| ---- | ------ |
| Three concrete engines + Auto | Code present (phases 3–5, 7) |
| No AMOLED, no oklch/perceptual modes | Greps clean |
| Clean Photon (no global white paint default) | No "Brute Force Background Fix" |
| Walker quality path | Phase 4 + unit tests |
| Chroma without nuclear `*` | Phase 5 + unit tests |
| Mode switch without reload | Phase 2 lifecycle |
| Live sliders | Existing + lifecycle tests |
| Picture-balance optimizer default off | Phase 6; defaults confirm |
| Auto score+cache per site | Phase 7 |
| FOUC/page-policy preserved | Shield = brightness; page-policy tests |
| Per-site + autoWinner | Phase 7/8 |
| lint + test + build green | This phase |

## Phase commits (v3)

```
4c66378 v3 phase8: docs, schema, regression config for three-engine + auto
cb5e1b0 v3 phase7: auto mode with score-and-cache per site
57db263 v3 phase6: picture-balance optimizer (brightness+contrast), default off
6e43cd5 v3 phase5: chroma var-first remap with complete reset and photon fallback
8d29d88 v3 phase4: walker quality default with canvas base and complete reset
661dfcd v3 phase3: restore clean photon double-flip failsafe (no global white paint)
91811af v3 phase2: mode switch via reset+apply without full tick
0983ffa v3 phase1: shrink modes to 3+auto, remove amoled and oklch/perceptual
```

## Residual risks

- Manual browser smoke not executed in agent environment
- Perf benchmark suite may report threshold noise vs historical baselines (tests still pass; no algorithm reintroduced to “fix” benchmarks)
- Untracked backup/scratch files under `src/` should not be shipped (gitignored or deleted before release packaging)
