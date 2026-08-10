# UltraDark Reader - Storage Schema Documentation

This document describes all keys and data structures used by UltraDark Reader in browser storage APIs.

> **Authoritative source:** `src/types/settings.d.ts` and `src/utils/defaults.ts` (Phase 1 sites schema).  
> Do not copy stale mode names (`architect` / `surgeon`) from older docs.

## Storage Types

UltraDark Reader uses two browser storage APIs:

- **`browser.storage.sync`** - Main extension settings that sync across devices
- **`browser.storage.local`** - Local-only settings (e.g., debug mode)

---

## browser.storage.sync

### Key: `settings`

**Type:** `Settings` object

**Purpose:** Stores all main extension configuration including global theme settings, per-site overrides, exclusion rules, scheduling, and toolbar popup preference.

**Structure:**

```typescript
{
  enabled: boolean,           // Global master on/off — false ⇒ never theme any page
  mode: Mode,                 // See Mode union below
  amoled: boolean,            // Use pure black (#000) for AMOLED displays
  brightness: number,         // 0-100: Brightness adjustment percentage
  contrast: number,           // 50-200: Contrast adjustment percentage
  sepia: number,              // 0-100: Sepia filter percentage
  grayscale: number,          // 0-100: Grayscale filter percentage
  blueShift: number,          // 0-100: Blue light reduction (hue rotation)
  optimizerEnabled: boolean,  // Enable dynamic contrast optimizer
  skipDarkSites: boolean,     // Skip theme when site is already dark
  perSite: {                  // Per-origin override configuration
    "[origin]": SiteOverride  // Keys: URL.origin (port-preserving)
  },
  excludeRegex: string[],     // Regex patterns to exclude URLs
  schedule: {
    enabled: boolean,         // When true, flips global enabled from time window
    start: string,            // "HH:MM" local time
    end: string               // "HH:MM" local time (overnight-aware)
  },
  openSitesPopupByDefault: boolean  // Toolbar opens sites.html when true
}
```

**Mode union (five algorithms):**

```typescript
type Mode =
  | "photon-inverter"
  | "dom-walker"
  | "chroma-semantic"
  | "oklch-cascade"
  | "perceptual-remap";
```

**SiteOverride:**

```typescript
type SiteActivation = "disabled" | "always" | "night";
type SiteDarkApply = "skip-dark" | "always-apply";

interface SiteOverride {
  activation?: SiteActivation; // preferred
  darkApply?: SiteDarkApply; // preferred
  override?: Partial<Settings>; // mode + slider knobs
  // legacy (still read/migrated; new UI writes activation/darkApply):
  enabled?: boolean;
  exclude?: boolean;
  forceDarkMode?: boolean;
}
```

**Default Values** (`DEFAULTS` — new installs only; existing stored keys are preserved):

```javascript
{
  enabled: true,
  mode: "photon-inverter",
  amoled: false,
  brightness: 100,
  contrast: 105,
  sepia: 0,
  grayscale: 0,
  blueShift: 0,
  optimizerEnabled: true,
  skipDarkSites: true,
  perSite: {},
  excludeRegex: [],
  schedule: { enabled: false, start: "23:00", end: "07:00" },
  openSitesPopupByDefault: false
}
```

**Example Value:**

```javascript
{
  enabled: true,
  mode: "photon-inverter",
  amoled: false,
  brightness: 100,
  contrast: 105,
  sepia: 0,
  grayscale: 0,
  blueShift: 0,
  optimizerEnabled: true,
  skipDarkSites: true,
  perSite: {
    "https://github.com": {
      activation: "always",
      darkApply: "skip-dark",
      override: {
        mode: "chroma-semantic",
        brightness: 95,
        contrast: 110
      }
    },
    "https://news.example.com": {
      activation: "night",
      darkApply: "always-apply"
    },
    "https://example.com": {
      activation: "disabled"
    }
  },
  excludeRegex: [
    "/^.*\\.google\\.com$/",
    "localhost"
  ],
  schedule: {
    enabled: false,
    start: "23:00",
    end: "07:00"
  },
  openSitesPopupByDefault: false
}
```

**What it affects:**

- **enabled**: Master switch. When `false`, **no** page is themed (per-site cannot force on).
- **mode**: Theme algorithm (`photon-inverter`, `dom-walker`, `chroma-semantic`, `oklch-cascade`, `perceptual-remap`)
- **amoled**: Changes background toward pure black where supported
- **brightness / contrast / sepia / grayscale / blueShift**: Slider knobs
- **optimizerEnabled**: Web worker contrast optimizer
- **skipDarkSites**: Global dark-site detection (overridden per-site by `darkApply`)
- **perSite**: Origin-keyed overrides written from Saved Sites popup / context menus
- **excludeRegex**: URL patterns to exclude from theming
- **schedule**: When `enabled`, mutates global `enabled` from start/end window. Per-site `activation: "night"` uses start/end **even if** `schedule.enabled` is false.
- **openSitesPopupByDefault**: `browser.browserAction.setPopup` path (`src/popup/sites.html` vs `src/popup/index.html`)

---

## browser.storage.local

### Key: `isDebugMode`

**Type:** `boolean`

**Purpose:** Controls whether detailed debug logging is output to the browser console. This setting is local-only and does not sync across devices.

**Default Value:** `false`

---

## Storage Access Patterns

### Reading Settings

```typescript
import { getSettings } from "../utils/storage";
const settings = await getSettings(); // Merged with DEFAULTS + normalized perSite
```

### Writing Settings

```typescript
import { setSettings } from "../utils/storage";
await setSettings(updatedSettings); // Replaces entire settings object
```

### Partial Updates

```typescript
import { updateSettings } from "../utils/storage";
await updateSettings({ brightness: 95 }); // Updates only specified fields
```

### Origin keys

```typescript
import { originFromUrl } from "../utils/storage";
// Returns new URL(url).origin — port-preserving; matches resolvePagePolicy
const origin = originFromUrl(tab.url);
```

---

## Per-Site Policy Priority

Resolved in `src/content/page-policy.ts` (`resolvePagePolicy`):

1. **Hard gate:** `base.enabled !== true` → never apply
2. **Activation disabled** / legacy `exclude` / **excludeRegex** → never apply
3. **Activation night** → apply only inside `withinWindow(schedule.start, schedule.end)` (ignores `schedule.enabled`)
4. **Activation always** or inherit → apply when master on
5. **override** shallow-merged into effective settings
6. **Dark detection** (content): skip when `darkApply === "always-apply"` or legacy `forceDarkMode`

Legacy migration on read (`normalizeSiteOverride`):

| Legacy                          | New                         |
| ------------------------------- | --------------------------- |
| `exclude === true`              | `activation: "disabled"`    |
| `enabled === true` && !exclude  | `activation: "always"`      |
| `enabled === false` && !exclude | inherit (no activation)     |
| `forceDarkMode === true`        | `darkApply: "always-apply"` |

---

## Migration Notes

- Settings are merged with defaults on every read; missing fields get DEFAULTS
- Existing `schedule.start` / `schedule.end` values are **not** rewritten on load
- New installs default schedule window is **23:00–07:00**
- Per-site UI lives in `src/popup/sites.html` (options page no longer lists sites)
- Regex patterns support plain strings and `/regex/flags` format

---

## Storage Quotas

- `browser.storage.sync`: 100KB total, 8KB per item (more than sufficient for typical usage)
- `browser.storage.local`: 10MB+ (varies by browser)

UltraDark Reader's typical storage usage: ~2-5 KB for settings, <1 KB for debug mode.
