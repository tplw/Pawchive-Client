import { expect, it, vi } from "vitest";
import { readArtwork } from "./artworkCache";

it("tries IndexedDB again after a transient open failure", async () => {
  const open = vi.fn(() => {
    const request = { error: new Error("transient"), onerror: () => {} };
    queueMicrotask(() => request.onerror());
    return request;
  });
  vi.stubGlobal("indexedDB", { open });
  try {
    await expect(readArtwork("a")).rejects.toThrow("transient");
    await expect(readArtwork("b")).rejects.toThrow("transient");
    expect(open).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllGlobals();
  }
});
