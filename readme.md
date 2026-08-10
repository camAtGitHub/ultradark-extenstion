// README.md

# UltraDark Reader (Firefox)

A fast, privacy-respecting dark-mode extension featuring:

- **Three engines + Auto**: Photon (Fast), DOM Walker (Quality), Chroma Semantic (Smart), or Auto (scores and caches the best engine per site)
- **Regex-based site exclusions** for precise control
- **Optional picture-balance optimizer** (brightness + contrast) — off by default
- **Worker thread offloading** so sampling stays off the critical path
- Per-site overrides (activation, algorithm, sliders), global sliders (brightness/contrast/sepia/grayscale/blue shift)
- Schedule-based auto-enable (night hours)
- Minimal permissions, no tracking, open source

---

## Quick Start

```bash
# 1) Install deps (creates placeholder icons automatically)
npm install

# 2) Dev (writes to dist/)
npm run dev

# 3) Build production
npm run build

# 4) Zip for AMO upload
npm run zip
```

### Load in Firefox

- Go to `about:debugging` → "This Firefox" → "Load Temporary Add-on"
- Select `dist/manifest.json`

> Tip: For Android (Fenix/Nightly with debug extensions), use `about:debugging` remote setup.

---

## Features

- **Global toggle** in popup
- **Modes**:
  - **Photon Inverter** — Fast CSS double-flip failsafe
  - **DOM Walker** — Quality HSL lightness transform (primary quality engine)
  - **Chroma Semantic** — Smart CSS-variable / semantic remap for hard sites
  - **Auto** — Tries engines, scores, caches winner per origin (`autoWinner`)
- **Picture balance** (optional): jointly nudges brightness and contrast from page samples; default off
- **Per-site**: Saved Sites popup + context menus — activation (always/night/disabled), algorithm, sliders, skip/force dark
- **Regex exclusions**: `Options → Regex Exclusions`, supports `/pattern/flags` or plain text
- **Schedule**: Night window (local time) toggles automatically
- **Privacy**: no remote calls, persists only to `browser.storage.sync`
- **No AMOLED mode** — pure-black AMOLED flag was removed in v3

---

## Permissions

- `storage` for settings
- `tabs`, `activeTab` for applying changes to the current tab
- `scripting` for content script interactions
- `alarms` for schedule polling
- `contextMenus` for per-site actions
- `host_permissions: "<all_urls>"` to operate everywhere (respected by regex/per-site exclusions)

---

## Architecture

- **MV2** (Firefox) background script: menus, schedule, messaging
- **Content script**: FOUC shield, page policy, CSS injection, SPA robustness, optional optimizer
- **Worker**: picture-balance samples → `{ suggestedBrightness, suggestedContrast }`
- **Options**: scheduling, regex editor, toolbar popup preference
- **Saved Sites** (`sites.html`): per-site activation, algorithms, and sliders
- **Popup**: quick controls, mode buttons, sliders

---

## Known Limitations / Edge Cases

- Extremely custom sites may require site-specific CSS overrides (future “Advanced CSS” field).
- PDFs in the browser’s viewer are not modified.
- Cross-origin iframes may not be fully stylable due to isolation.

---

## CI/CD Pipeline

This repository includes a GitHub Actions workflow (`.github/workflows/ci.yml`) that automatically:

- **Runs on**: Pushes to `main`/`master`, pull requests, and version tags (`v*.*.*`)
- **Build steps**:
  1. Installs dependencies via `npm ci`
  2. Runs linter (`npm run lint`)
  3. Runs test suite (`npm run test`)
  4. Builds the extension (`npm run build`)
  5. Verifies critical files exist in `dist/`
  6. Packages the extension into a ZIP file (`npm run zip`)
- **Artifacts**: Uploads both the ZIP file and the full `dist/` folder as workflow artifacts
- **Releases**: When a tag matching `v*.*.*` is pushed, automatically creates a GitHub release with the extension ZIP attached

### Retrieving Built Extension

1. Navigate to the **Actions** tab in GitHub
2. Click on the latest successful workflow run
3. Download the `ultradark-reader-dist` artifact (contains the ZIP file ready for AMO submission)

### Creating a Release

To trigger an automated release:

```bash
git tag v1.0.0
git push origin v1.0.0
```

The CI will build, test, and create a GitHub release with the packaged extension ZIP.

---

## Contributing

- Code style: ESLint + Prettier
- Tests: `vitest` → `npm test`
- PRs welcome.
