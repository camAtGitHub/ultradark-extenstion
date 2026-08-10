// tests/unit/extension-worker.test.ts
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

/**
 * Blob-worker helper used so Firefox content scripts do not call
 * new Worker(moz-extension://...) directly.
 */

describe("createBlobWorkerFromUrl", () => {
  const originalFetch = globalThis.fetch;
  const originalWorker = globalThis.Worker;
  const originalBlob = globalThis.Blob;
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    globalThis.Worker = originalWorker;
    globalThis.Blob = originalBlob;
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  });

  it("returns null when fetch fails", async () => {
    globalThis.fetch = (async () =>
      ({
        ok: false,
        status: 404,
        text: async () => "",
      }) as Response) as typeof fetch;

    const { createBlobWorkerFromUrl } = await import("../../src/utils/extension-worker");
    const handle = await createBlobWorkerFromUrl("moz-extension://x/assets/optimizer-worker.js");
    expect(handle).toBeNull();
  });

  it("returns null when script body is empty", async () => {
    globalThis.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        text: async () => "",
      }) as Response) as typeof fetch;

    const { createBlobWorkerFromUrl } = await import("../../src/utils/extension-worker");
    const handle = await createBlobWorkerFromUrl("moz-extension://x/assets/optimizer-worker.js");
    expect(handle).toBeNull();
  });

  it("creates a Worker from a blob URL when fetch succeeds", async () => {
    const script = "self.onmessage = function () {};";
    let createdBlobUrl = "";
    let workerCtorArg = "";
    let revoked = false;

    globalThis.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        text: async () => script,
      }) as Response) as typeof fetch;

    globalThis.Blob = class MockBlob {
      constructor(public parts: unknown[], public options?: { type?: string }) {}
    } as unknown as typeof Blob;

    URL.createObjectURL = ((blob: Blob) => {
      createdBlobUrl = "blob:mock-worker";
      expect((blob as { parts: unknown[] }).parts[0]).toBe(script);
      return createdBlobUrl;
    }) as typeof URL.createObjectURL;

    URL.revokeObjectURL = ((url: string) => {
      if (url === createdBlobUrl) revoked = true;
    }) as typeof URL.revokeObjectURL;

    globalThis.Worker = class MockWorker {
      constructor(url: string | URL) {
        workerCtorArg = String(url);
      }
      terminate(): void {
        // no-op
      }
    } as unknown as typeof Worker;

    const { createBlobWorkerFromUrl } = await import("../../src/utils/extension-worker");
    const handle = await createBlobWorkerFromUrl("moz-extension://x/assets/optimizer-worker.js");

    expect(handle).not.toBeNull();
    expect(workerCtorArg).toBe("blob:mock-worker");
    expect(createdBlobUrl).toBe("blob:mock-worker");

    handle?.revoke();
    expect(revoked).toBe(true);
  });
});
