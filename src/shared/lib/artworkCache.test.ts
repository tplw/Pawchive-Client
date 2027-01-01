import { expect, it, vi } from "vitest";
import { clearArtwork, readArtwork, recentArtworkUrl } from "./artworkCache";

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

it("reuses recent previews, bounds retention and drops expired or cleared entries", async () => {
  let size = 16;
  const now = vi.spyOn(Date, "now").mockReturnValue(1000);
  const get = vi.fn(() => {
    const request = { result: { bytes: new ArrayBuffer(size), saved: 1000 }, onsuccess: () => {} };
    queueMicrotask(() => request.onsuccess());
    return request;
  });
  const transaction = () => {
    const tx = { objectStore: () => ({ get, clear() {} }), oncomplete: () => {} };
    queueMicrotask(() => tx.oncomplete());
    return tx;
  };
  vi.stubGlobal("indexedDB", { open() {
    const request = { result: { transaction }, onsuccess: () => {} };
    queueMicrotask(() => request.onsuccess());
    return request;
  } });
  try {
    const first = await readArtwork("first");
    const url = recentArtworkUrl("first");
    expect(url).toBeTruthy();
    vi.mocked(URL.revokeObjectURL).mockClear();
    expect(await readArtwork("first")).toBe(first);
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    expect(get).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 64; i++) await readArtwork(String(i));
    expect(recentArtworkUrl("first")).toBeUndefined();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(url);
    expect(await readArtwork("first")).not.toBe(first);
    await clearArtwork();
    get.mockClear();
    await readArtwork("first");
    expect(get).toHaveBeenCalledTimes(1);
    size = 128 * 1024;
    const large = await readArtwork("large");
    for (let i = 0; i < 24; i++) await readArtwork("other-" + i);
    expect(await readArtwork("large")).not.toBe(large);
    const pending = readArtwork("stale");
    await clearArtwork();
    expect(await pending).toBeUndefined();
    await readArtwork("first");
    now.mockReturnValue(1000 + 86400000);
    expect(recentArtworkUrl("first")).toBeUndefined();
    expect(await readArtwork("first")).toBeUndefined();
  } finally {
    now.mockRestore();
    vi.unstubAllGlobals();
  }
});
