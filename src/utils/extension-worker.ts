// File: src/utils/extension-worker.ts
/**
 * Create a classic Worker for use from Firefox content scripts.
 *
 * `new Worker(browser.runtime.getURL(...))` often fails in content scripts with a
 * blank ErrorEvent (message empty, lineno 0). Loading the script text and
 * constructing a blob: Worker is the reliable workaround.
 */

import { debugSync } from "./logger";

export interface ExtensionWorkerHandle {
  worker: Worker;
  /** Revoke the blob URL (call after terminate). */
  revoke: () => void;
}

/**
 * Fetch an extension-packaged worker script and start it as a blob Worker.
 *
 * @param absoluteOrGetUrl Fully resolved moz-extension:// URL (e.g. from getURL).
 */
export async function createBlobWorkerFromUrl(
  absoluteOrGetUrl: string
): Promise<ExtensionWorkerHandle | null> {
  try {
    const res = await fetch(absoluteOrGetUrl);
    if (!res.ok) {
      debugSync(
        "[UltraDark][Worker] Failed to fetch worker script:",
        absoluteOrGetUrl,
        res.status
      );
      return null;
    }
    const code = await res.text();
    if (!code || code.length < 20) {
      debugSync("[UltraDark][Worker] Worker script empty or too short");
      return null;
    }
    const blob = new Blob([code], { type: "text/javascript" });
    const blobUrl = URL.createObjectURL(blob);
    try {
      const worker = new Worker(blobUrl);
      return {
        worker,
        revoke: (): void => {
          try {
            URL.revokeObjectURL(blobUrl);
          } catch {
            // ignore
          }
        },
      };
    } catch (err) {
      try {
        URL.revokeObjectURL(blobUrl);
      } catch {
        // ignore
      }
      debugSync("[UltraDark][Worker] new Worker(blob) failed:", err);
      return null;
    }
  } catch (err) {
    debugSync("[UltraDark][Worker] createBlobWorkerFromUrl failed:", err);
    return null;
  }
}
