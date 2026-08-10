# UltraDark Regression Testing Framework

Catches performance regressions and visual breakage across the three concrete engines before they reach users.

## Quick Start

```bash
# Run performance benchmarks (no browser needed)
npx vitest run tests/regression/perf/benchmarks.test.ts

# Or via the CLI runner
npx tsx tests/regression/run.ts perf

# View results
npx tsx tests/regression/run.ts report
```

## Why This Exists

The existing unit tests validate correctness (constants, contracts, feature flags) but don't catch:

- **Performance regressions** — a bug fix that accidentally makes `dom-walker` 3× slower on large DOMs
- **CSS bloat** — a new rule that doubles the injected stylesheet size
- **Cross-algorithm comparison drift** — one algorithm falling behind the others over time
- **Visual breakage** — a selector change that hides all buttons on a page

This framework fills those gaps with two tiers of testing.

## Algorithms under test

`ALL_ALGORITHMS` in `config.ts` lists **concrete engines only** (not `auto`):

| Mode               | Role                                      |
| ------------------ | ----------------------------------------- |
| `photon-inverter`  | Fast CSS double-flip failsafe             |
| `dom-walker`       | Quality HSL lightness transform           |
| `chroma-semantic`  | Smart semantic / CSS-variable remap       |

`auto` is a product alias that selects among these; it is not a separate benchmark target.

## Architecture

```
tests/regression/
├── config.ts                 # Central config: sites, thresholds, algorithms
├── run.ts                    # CLI orchestrator
├── perf/
│   ├── benchmarks.test.ts    # Vitest benchmark suite (Tier 1 + Tier 2)
│   ├── dom-fixtures.ts       # Synthetic DOM generators (small → SPA-scale)
│   ├── metrics.ts            # Collection, normalization, cross-algo ranking
│   ├── history.ts            # JSONL baseline storage + regression detection
│   └── setup.ts              # Browser API mocks for jsdom
├── visual/
│   └── capture.ts            # Playwright screenshot capture + pixel diff
├── .baselines/
│   ├── perf-history.jsonl    # Append-only performance history (git-tracked)
│   └── screenshots/          # Visual baselines (git-ignored, machine-specific)
│       ├── baseline/
│       ├── current/
│       └── diff/
└── README.md
```

## Performance Benchmarks (Tier 1 + 2)

### Tier 1: CSS Generation

Always reliable, no real browser needed. Benchmarks `buildCss()` (shared by non-photon paths) and `generatePhotonInverterCSS()` against multiple settings presets.

**What it catches:**

- Template generation time spikes
- CSS output size bloat
- Missing or extraneous rules after refactoring

### Tier 2: Algorithm Execution

Runs full `apply → reset` cycles against synthetic DOM fixtures of increasing complexity:

| Tier    | Nodes  | Depth | Simulates                         |
| ------- | ------ | ----- | --------------------------------- |
| small   | 400    | 10    | Lightweight text page             |
| medium  | 2000   | 22    | News site / docs                  |
| large   | 5000   | 37    | Heavy page                        |
| heavy   | 12000  | 43    | Post-scroll SPA                   |
| extreme | 85000  | 40    | Stress (YouTube-scale)            |

DOM fixtures use a deterministic PRNG so results are reproducible. Heavier tiers include obfuscated classes and deep wrapper nesting to simulate real SPA structures.

**Metrics tracked per algorithm per tier:**

| Metric           | What it measures                         | Why it matters                          |
| ---------------- | ---------------------------------------- | --------------------------------------- |
| `applyTimeMs`    | Wall-clock time to apply the algorithm   | Primary user-facing latency             |
| `resetTimeMs`    | Wall-clock time to clean up              | Algorithm switching performance         |
| `cssOutputBytes` | Size of injected CSS                     | Network/parse overhead, bloat detection |
| `domMutations`   | Elements with inline style modifications | Layout thrash risk                      |
| `perNodeApplyUs` | Microseconds per DOM node (normalized)   | **Cross-tier comparable** efficiency    |
| `cssPerNode`     | CSS bytes per DOM node (normalized)      | Scaling characteristics                 |

### Regression Detection

Each run is compared against the previous baseline. Thresholds are configurable in `config.ts`:

```typescript
REGRESSION_THRESHOLDS = {
  applyTimeMs: 0.25, // 25% slower → flag
  resetTimeMs: 0.3, // 30% slower → flag
  cssOutputBytes: 0.15, // 15% larger → flag
  domMutations: 0.1, // 10% more   → flag
  perNodeApplyUs: 0.25, // 25% slower per-node → flag
  cssPerNode: 0.15, // 15% more CSS per node → flag
};
```

Results are stored in an append-only JSONL file (`perf-history.jsonl`) with git hash and timestamp, so you can trace regressions back to specific commits.

### Cross-Algorithm Ranking

After benchmarks complete, algorithms are ranked per tier on every metric. The composite rank (sum of per-metric ranks) gives a quick "which algorithm is winning" overview:

```
── medium tier rankings (lower = better) ──
#1  photon-inverter      apply=1 reset=1 css=2 mutations=1
#2  chroma-semantic      apply=2 reset=2 css=1 mutations=2
#3  dom-walker           apply=3 reset=3 css=3 mutations=3
```

### Normalized Metrics for Cross-System Comparison

Raw timing varies wildly between machines. The **per-node** metrics (`perNodeApplyUs`, `cssPerNode`) normalize by DOM size, making them comparable across tiers. The **cross-algorithm ranking** normalizes further by comparing algorithms against each other rather than against absolute numbers — so "photon is 1.5× faster than walker on medium DOMs" holds regardless of machine speed.

### jsdom Limitations

Some engine paths depend on browser APIs that jsdom only partially supports (`CSS.supports()`, real CSS cascade, layout). When an algorithm throws in jsdom, the benchmark logs a warning and continues — it's not a test failure. Full visual coverage is Tier 3 (Playwright + real Firefox).

## Visual Regression (Tier 3)

Uses Playwright with Firefox to capture actual screenshots of test sites with each algorithm active, then pixel-diffs against stored baselines.

### Setup

```bash
npm install --save-dev playwright @playwright/test pixelmatch pngjs
npx playwright install firefox
```

### Usage

```bash
# First run: captures baselines
npx tsx tests/regression/visual/capture.ts --update

# Subsequent runs: compares against baselines
npx tsx tests/regression/visual/capture.ts

# Test specific site/algorithm
npx tsx tests/regression/visual/capture.ts --site=ubereats-au --algo=dom-walker
```

### Default Test Sites

Configured in `config.ts`, easy to add more:

| Site           | Tags                   | Why it's here                        |
| -------------- | ---------------------- | ------------------------------------ |
| IMDB Top 250   | media, list-heavy      | Complex list layouts, media elements |
| The Register   | news, text-heavy       | Text-heavy, traditional layout       |
| Uber Eats AU   | spa, react, obfuscated | The SPA that broke scrolling         |
| GitHub Explore | spa, dark-native       | Already-dark detection edge case     |
| Wikipedia      | static, text-heavy     | Baseline "should always look good"   |
| Stack Overflow | list-heavy, mixed      | Mixed content, user-generated styles |

### Adding a New Test Site

```typescript
// In config.ts, add to TEST_SITES:
{
  name: "my-site",
  url: "https://example.com",
  waitFor: ".main-content",      // Optional: wait for this selector
  viewport: { width: 1440, height: 900 },  // Optional
  tags: ["spa", "custom-scrollbars"],       // Optional: for filtering
}
```

## CLI Reference

```
npx tsx tests/regression/run.ts <command> [flags]

perf              Run performance benchmarks
visual [flags]    Run visual regression
  --update        Save current screenshots as new baselines
  --site=NAME     Filter to one site
  --algo=NAME     Filter to one algorithm
report            Show latest performance comparison table
history           Show trend over last 10 runs per algorithm
reset [--force]   Clear all baselines
```

## Integration with Existing Tests

The performance benchmarks run alongside existing vitest tests:

```bash
# Run everything (existing + regression)
npm test

# Run only regression benchmarks
npx vitest run tests/regression/

# Run only existing unit tests (exclude regression)
npx vitest run tests/unit/ tests/algorithms.test.ts
```

## Workflow Recommendations

1. **Before making algorithm changes:** Run `perf` to record a baseline
2. **After changes:** Run `perf` again — regression detection compares automatically
3. **For visual changes:** Run `visual --update` to set new baselines, then commit the `perf-history.jsonl`
4. **In PR review:** Check the regression report output for any flagged metrics
5. **Periodically:** Run `history` to spot gradual drift across commits

## Example of Benchmark Results

The tiers are based upon a sampling of websites the author accessed on a typical work day.

Summary of what the benchmarks reveal (historical multi-engine table reduced to the three v3 engines; re-run `perf` for current numbers):

**Scaling behavior** (µs/node — lower is better; illustrative):

| Algorithm       | small (400) | medium (2K) | large (5K) | heavy (12K) | extreme (85K) | Pattern                           |
| --------------- | ----------- | ----------- | ---------- | ----------- | ------------- | --------------------------------- |
| photon-inverter | ~70         | ~18         | ~4         | ~2          | ~2            | Flat after warmup — CSS-heavy     |
| chroma-semantic | ~450        | ~44         | ~18        | ~15         | ~11           | Amortized CSS / var remap         |
| dom-walker      | ~480        | ~140        | ~67        | ~69         | ~60           | Linear O(n) inline work           |

No algorithm should show O(n²) behavior at the extreme tier. The small tier’s inflated µs/node values are why timing regression is skipped on that tier — fixed-cost overhead divided by a tiny node count.
