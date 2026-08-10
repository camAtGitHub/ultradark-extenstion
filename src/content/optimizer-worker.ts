// src/content/optimizer-worker.ts
// Offloads fg/bg sampling metrics → picture-balance (brightness + contrast).
import type { OptimizerSample, OptimizerResult } from "../types/settings";
import {
  median,
  suggestPictureBalance,
  type PictureBalanceMetrics,
} from "../utils/picture-balance";

interface CanvasContext {
  fillStyle: string;
}

interface GlobalWithCanvas {
  __udr_canvas__?: CanvasContext;
}

// Debug mode is passed from the content script via message
let debugMode = false;

// Worker-safe debug logging - sends messages back to content script
function debugLog(...args: unknown[]): void {
  if (debugMode) {
    postMessage({ type: "debug", message: args });
  }
}

function parseColor(c: string): [number, number, number] | null {
  // Handles rgb(a) or hex
  debugLog("[Optimizer] Parsing color:", c);
  const ctx =
    (globalThis as GlobalWithCanvas).__udr_canvas__ ||
    (() => {
      const cnv = new OffscreenCanvas(1, 1);
      const context = cnv.getContext("2d") as CanvasContext;
      (globalThis as GlobalWithCanvas).__udr_canvas__ = context;
      return (globalThis as GlobalWithCanvas).__udr_canvas__;
    })();
  if (!ctx) {
    debugLog("[Optimizer] Failed to get canvas context");
    return null;
  }
  ctx.fillStyle = c;
  const v = ctx.fillStyle.trim(); // trim any whitespace
  debugLog("[Optimizer] Canvas normalized color to:", v);

  // Try rgba() format first
  const rgbaMatch = v.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/i);
  if (rgbaMatch) {
    const parsed: [number, number, number] = [
      Number(rgbaMatch[1]),
      Number(rgbaMatch[2]),
      Number(rgbaMatch[3]),
    ];
    debugLog("[Optimizer] Parsed color from rgba():", c, "→", parsed);
    return parsed;
  }

  // Try hex format (#rgb or #rrggbb)
  const HEX_COLOR_REGEX = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;
  const hexMatch = v.match(HEX_COLOR_REGEX);
  if (hexMatch) {
    const hex = hexMatch[1];
    let r: number, g: number, b: number;

    if (hex.length === 3) {
      r = parseInt(hex.charAt(0).repeat(2), 16);
      g = parseInt(hex.charAt(1).repeat(2), 16);
      b = parseInt(hex.charAt(2).repeat(2), 16);
    } else {
      r = parseInt(hex.substring(0, 2), 16);
      g = parseInt(hex.substring(2, 4), 16);
      b = parseInt(hex.substring(4, 6), 16);
    }

    const parsed: [number, number, number] = [r, g, b];
    debugLog("[Optimizer] Parsed color from hex:", c, "→", parsed);
    return parsed;
  }

  debugLog("[Optimizer] Failed to parse color:", c, "(normalized to:", v, ")");
  return null;
}

function relLuminance([r, g, b]: [number, number, number]): number {
  const srgb = [r, g, b]
    .map((v) => v / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
  const luminance = 0.2126 * srgb[0] + 0.7152 * srgb[1] + 0.0722 * srgb[2];
  debugLog("[Optimizer] Calculated luminance for RGB", [r, g, b], "→", luminance.toFixed(4));
  return luminance;
}

function contrastRatio(fg: [number, number, number], bg: [number, number, number]): number {
  const L1 = relLuminance(fg);
  const L2 = relLuminance(bg);
  const light = Math.max(L1, L2);
  const dark = Math.min(L1, L2);
  const ratio = (light + 0.05) / (dark + 0.05);
  debugLog(
    "[Optimizer] Contrast ratio:",
    ratio.toFixed(2),
    "(FG:",
    fg,
    "L=" + L1.toFixed(4),
    ", BG:",
    bg,
    "L=" + L2.toFixed(4) + ")"
  );
  return ratio;
}

// Must use self.onmessage: esbuild wraps this file in a strict-mode IIFE, so a bare
// `onmessage = ...` throws ReferenceError (assignment to undeclared variable) and the
// Worker fires a generic error event with no useful message.
self.onmessage = (ev: MessageEvent) => {
  const { type, samples, debug, brightness, contrast } = ev.data as {
    type: string;
    samples?: OptimizerSample[];
    debug?: boolean;
    brightness?: number;
    contrast?: number;
  };

  // Handle debug mode updates
  if (type === "setDebugMode") {
    debugMode = debug ?? false;
    debugLog("[Optimizer] Debug mode", debugMode ? "enabled" : "disabled");
    return;
  }

  if (type !== "analyze" || !Array.isArray(samples) || samples.length === 0) {
    debugLog("[Optimizer] Invalid message received:", { type, samplesLength: samples?.length });
    return;
  }

  const currentBrightness = typeof brightness === "number" ? brightness : 100;
  const currentContrast = typeof contrast === "number" ? contrast : 105;

  debugLog("[Optimizer] ═══════════════════════════════════════════════════════");
  debugLog(
    "[Optimizer] Starting picture-balance analysis with",
    samples.length,
    "samples; current B/C:",
    currentBrightness,
    "/",
    currentContrast
  );

  const ratios: number[] = [];
  const bgLs: number[] = [];
  const fgLs: number[] = [];

  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    debugLog("[Optimizer] Sample", i + 1, "/", samples.length, "- FG:", s.fg, "BG:", s.bg);
    const fg = parseColor(s.fg);
    const bg = parseColor(s.bg);
    if (!fg || !bg) {
      debugLog("[Optimizer] Skipping sample", i + 1, "- failed to parse colors");
      continue;
    }
    const fgL = relLuminance(fg);
    const bgL = relLuminance(bg);
    const ratio = contrastRatio(fg, bg);
    ratios.push(ratio);
    fgLs.push(fgL);
    bgLs.push(bgL);
  }

  if (ratios.length === 0) {
    debugLog("[Optimizer] No valid samples - analysis aborted");
    return;
  }

  debugLog("[Optimizer] Successfully analyzed", ratios.length, "samples out of", samples.length);

  const metrics: PictureBalanceMetrics = {
    medianContrast: median(ratios),
    medianBgL: median(bgLs),
    medianFgL: median(fgLs),
  };

  debugLog("[Optimizer] Metrics:");
  debugLog("[Optimizer]   - medianContrast:", metrics.medianContrast.toFixed(2));
  debugLog("[Optimizer]   - medianBgL:", metrics.medianBgL.toFixed(4));
  debugLog("[Optimizer]   - medianFgL:", metrics.medianFgL.toFixed(4));

  const res: OptimizerResult = suggestPictureBalance(metrics, {
    brightness: currentBrightness,
    contrast: currentContrast,
  });

  debugLog(
    "[Optimizer] Final decision: brightness =",
    res.suggestedBrightness + "%",
    "contrast =",
    res.suggestedContrast + "%"
  );
  debugLog("[Optimizer] Sending result back to content script...");
  debugLog("[Optimizer] ═══════════════════════════════════════════════════════");

  postMessage(res);
  debugLog("[Optimizer] Result message posted successfully");
};
