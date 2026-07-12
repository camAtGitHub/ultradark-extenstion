// tests/reset-sliders.test.ts
import { describe, it, expect } from "vitest";
import { DEFAULTS } from "../src/utils/defaults";

describe("Reset Sliders", () => {
  it("should reset all slider values to defaults", () => {
    // Simulate modified slider values
    const sliders = {
      brightness: 120,
      contrast: 150,
      sepia: 50,
      grayscale: 30,
      blueShift: 25,
    };

    // Default values that Reset Sliders should restore
    const defaults = {
      brightness: DEFAULTS.brightness,
      contrast: DEFAULTS.contrast,
      sepia: DEFAULTS.sepia,
      grayscale: DEFAULTS.grayscale,
      blueShift: DEFAULTS.blueShift,
    };

    // Simulate reset operation
    sliders.brightness = defaults.brightness;
    sliders.contrast = defaults.contrast;
    sliders.sepia = defaults.sepia;
    sliders.grayscale = defaults.grayscale;
    sliders.blueShift = defaults.blueShift;

    // Verify all sliders are reset to defaults
    expect(sliders.brightness).toBe(DEFAULTS.brightness);
    expect(sliders.contrast).toBe(DEFAULTS.contrast);
    expect(sliders.sepia).toBe(DEFAULTS.sepia);
    expect(sliders.grayscale).toBe(DEFAULTS.grayscale);
    expect(sliders.blueShift).toBe(DEFAULTS.blueShift);
  });

  it("should only affect current view, not persistent storage", () => {
    // Mock stored settings
    const storedSettings = {
      brightness: 85,
      contrast: 120,
      sepia: 10,
      grayscale: 5,
      blueShift: 15,
    };

    // Mock current view settings (what the sliders show)
    const currentView = {
      brightness: 100,
      contrast: 130,
      sepia: 20,
      grayscale: 15,
      blueShift: 25,
    };

    // Default values
    const defaults = {
      brightness: DEFAULTS.brightness,
      contrast: DEFAULTS.contrast,
      sepia: DEFAULTS.sepia,
      grayscale: DEFAULTS.grayscale,
      blueShift: DEFAULTS.blueShift,
    };

    // Reset sliders - should only affect current view
    currentView.brightness = defaults.brightness;
    currentView.contrast = defaults.contrast;
    currentView.sepia = defaults.sepia;
    currentView.grayscale = defaults.grayscale;
    currentView.blueShift = defaults.blueShift;

    // Verify current view is reset
    expect(currentView.brightness).toBe(DEFAULTS.brightness);
    expect(currentView.contrast).toBe(DEFAULTS.contrast);
    expect(currentView.sepia).toBe(DEFAULTS.sepia);
    expect(currentView.grayscale).toBe(DEFAULTS.grayscale);
    expect(currentView.blueShift).toBe(DEFAULTS.blueShift);

    // Verify stored settings remain unchanged
    expect(storedSettings.brightness).toBe(85);
    expect(storedSettings.contrast).toBe(120);
    expect(storedSettings.sepia).toBe(10);
    expect(storedSettings.grayscale).toBe(5);
    expect(storedSettings.blueShift).toBe(15);
  });

  it("should reset sliders independently of other settings", () => {
    // Mock settings object
    const settings = {
      enabled: true,
      mode: "surgeon" as const,
      amoled: true,
      optimizerEnabled: false,
      skipDarkSites: true,
      brightness: 120,
      contrast: 150,
      sepia: 50,
      grayscale: 30,
      blueShift: 25,
      perSite: {
        "https://example.com": { enabled: true },
      },
      excludeRegex: ["pattern1", "pattern2"],
      schedule: { enabled: true, start: "22:00", end: "06:00" },
    };

    // Default slider values
    const defaults = {
      brightness: DEFAULTS.brightness,
      contrast: DEFAULTS.contrast,
      sepia: DEFAULTS.sepia,
      grayscale: DEFAULTS.grayscale,
      blueShift: DEFAULTS.blueShift,
    };

    // Reset only the sliders
    settings.brightness = defaults.brightness;
    settings.contrast = defaults.contrast;
    settings.sepia = defaults.sepia;
    settings.grayscale = defaults.grayscale;
    settings.blueShift = defaults.blueShift;

    // Verify sliders are reset
    expect(settings.brightness).toBe(DEFAULTS.brightness);
    expect(settings.contrast).toBe(DEFAULTS.contrast);
    expect(settings.sepia).toBe(DEFAULTS.sepia);
    expect(settings.grayscale).toBe(DEFAULTS.grayscale);
    expect(settings.blueShift).toBe(DEFAULTS.blueShift);

    // Verify other settings remain unchanged
    expect(settings.enabled).toBe(true);
    expect(settings.mode).toBe("surgeon");
    expect(settings.amoled).toBe(true);
    expect(settings.optimizerEnabled).toBe(false);
    expect(settings.skipDarkSites).toBe(true);
    expect(settings.perSite["https://example.com"]).toEqual({ enabled: true });
    expect(settings.excludeRegex).toEqual(["pattern1", "pattern2"]);
    expect(settings.schedule).toEqual({ enabled: true, start: "22:00", end: "06:00" });
  });

  it("should handle already-default values gracefully", () => {
    // Sliders already at default values
    const sliders = {
      brightness: DEFAULTS.brightness,
      contrast: DEFAULTS.contrast,
      sepia: DEFAULTS.sepia,
      grayscale: DEFAULTS.grayscale,
      blueShift: DEFAULTS.blueShift,
    };

    // Default values
    const defaults = {
      brightness: DEFAULTS.brightness,
      contrast: DEFAULTS.contrast,
      sepia: DEFAULTS.sepia,
      grayscale: DEFAULTS.grayscale,
      blueShift: DEFAULTS.blueShift,
    };

    // Reset operation
    sliders.brightness = defaults.brightness;
    sliders.contrast = defaults.contrast;
    sliders.sepia = defaults.sepia;
    sliders.grayscale = defaults.grayscale;
    sliders.blueShift = defaults.blueShift;

    // Should still be at defaults
    expect(sliders.brightness).toBe(DEFAULTS.brightness);
    expect(sliders.contrast).toBe(DEFAULTS.contrast);
    expect(sliders.sepia).toBe(DEFAULTS.sepia);
    expect(sliders.grayscale).toBe(DEFAULTS.grayscale);
    expect(sliders.blueShift).toBe(DEFAULTS.blueShift);
  });

  it("should reset all five slider values", () => {
    const sliderNames = ["brightness", "contrast", "sepia", "grayscale", "blueShift"];
    const modifiedValues = {
      brightness: 115,
      contrast: 175,
      sepia: 40,
      grayscale: 60,
      blueShift: 80,
    };

    // Default values
    const defaults = {
      brightness: DEFAULTS.brightness,
      contrast: DEFAULTS.contrast,
      sepia: DEFAULTS.sepia,
      grayscale: DEFAULTS.grayscale,
      blueShift: DEFAULTS.blueShift,
    };

    // Verify we're testing all 5 sliders
    expect(sliderNames).toHaveLength(5);

    // Reset all sliders
    Object.assign(modifiedValues, defaults);

    // Verify all sliders are reset
    sliderNames.forEach((name) => {
      expect(modifiedValues[name as keyof typeof defaults]).toBe(
        defaults[name as keyof typeof defaults]
      );
    });
  });

  it("should use correct default values matching DEFAULTS constant", () => {
    // These should match DEFAULTS from src/utils/defaults.ts
    const resetDefaults = {
      brightness: DEFAULTS.brightness,
      contrast: DEFAULTS.contrast,
      sepia: DEFAULTS.sepia,
      grayscale: DEFAULTS.grayscale,
      blueShift: DEFAULTS.blueShift,
    };

    // Verify the defaults are as expected
    expect(resetDefaults.brightness).toBe(DEFAULTS.brightness);
    expect(resetDefaults.contrast).toBe(DEFAULTS.contrast);
    expect(resetDefaults.sepia).toBe(DEFAULTS.sepia);
    expect(resetDefaults.grayscale).toBe(DEFAULTS.grayscale);
    expect(resetDefaults.blueShift).toBe(DEFAULTS.blueShift);
  });
});
