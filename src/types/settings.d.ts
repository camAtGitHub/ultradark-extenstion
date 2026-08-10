// File: src/types/settings.d.ts
export type Mode =
  | "photon-inverter"
  | "dom-walker"
  | "chroma-semantic"
  | "oklch-cascade"
  | "perceptual-remap";

export interface Schedule {
  enabled: boolean;
  start: string; // "22:00"
  end: string; // "07:00"
}

/** When/if this site themes (relative to global master + schedule window). */
export type SiteActivation = "disabled" | "always" | "night";

/** skip-dark = respect dark detection; always-apply = force even on dark sites */
export type SiteDarkApply = "skip-dark" | "always-apply";

export interface SiteOverride {
  /** When/if this site themes (relative to global master + schedule window). */
  activation?: SiteActivation;
  /** Dark-site handling for this origin. Default: inherit global skipDarkSites. */
  darkApply?: SiteDarkApply;
  /**
   * Theme knobs for this origin. Prefer only: mode, brightness, contrast,
   * sepia, grayscale, blueShift. Shallow-merged over global Settings.
   */
  override?: Partial<Settings>;

  // --- legacy (migrate then stop writing) ---
  enabled?: boolean;
  exclude?: boolean;
  forceDarkMode?: boolean;
}

export interface Settings {
  enabled: boolean;
  mode: Mode;
  amoled: boolean;
  brightness: number; // 0..100 (%)
  contrast: number; // 50..200 (%)
  sepia: number; // 0..100 (%) -> applied as CSS sepia() filter via buildCss
  grayscale: number; // 0..100 (%)
  blueShift: number; // 0..100 (%) -> hue rotation scaled internally
  optimizerEnabled: boolean;
  skipDarkSites: boolean; // Auto-detect if sites are already dark
  perSite: Record<string, SiteOverride>;
  excludeRegex: string[];
  schedule: Schedule;
  /**
   * When true, toolbar opens sites.html; else index.html.
   * Applied via browser.browserAction.setPopup in background.
   */
  openSitesPopupByDefault: boolean;
}

export interface OptimizerSample {
  fg: string;
  bg: string;
}

export interface OptimizerResult {
  suggestedContrast: number; // 50..200
}
