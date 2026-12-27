import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../../../app/store";
import { api } from "../../../shared/api";
import { DEFAULT_SETTINGS } from "../../../shared/lib/constants";
import type { Attachment } from "../../../shared/types";
import { clearImagePrefetchCache } from "../model/imagePrefetch";
import { rememberDimensions, rememberSize } from "../model/metadata";
import { ImageViewer } from "./ImageViewer";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn().mockResolvedValue(() => {}) }));

const get = vi.fn();
class Transfer {
  open(_method: string, src: string) { get(src); }
  send() {}
  abort() {}
}
const starts: string[] = [];
const pending = new Map<string, Preload>();
class Preload {
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  name = "";
  set src(url: string) {
    this.name = url;
    starts.push(url);
    pending.set(url, this);
  }
  removeAttribute() { pending.delete(this.name); }
}
function page(name: string): Attachment {
  const url = "https://file.pawchive.pw/data/" + name + ".jpg";
  return { name, path: "/" + name, url, thumbnailUrl: url + "?thumb", kind: "image", provider: "pawchive", ext: "jpg", previewOnly: false };
}
const images = ["a", "b", "c", "d", "e", "f"].map(page);
const viewer = { onIndexChange: vi.fn(), onClose: vi.fn(), prefetchCount: 2, images, comicMode: true };

describe("comic image requests", () => {
  beforeEach(() => {
    starts.length = 0;
    pending.clear();
    vi.stubGlobal("Image", Preload);
    vi.stubGlobal("XMLHttpRequest", Transfer);
    vi.spyOn(api, "setActiveMedia").mockResolvedValue(undefined);
    useAppStore.setState({ settings: DEFAULT_SETTINGS });
  });
  afterEach(() => {
    clearImagePrefetchCache();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("joins a pending browser image and keeps overlapping pages in flight once", async () => {
    const view = render(<ImageViewer {...viewer} index={0} />);
    expect(starts).toEqual([images[1].url, images[2].url]);
    const b = pending.get(images[1].url)!;
    view.rerender(<ImageViewer {...viewer} index={1} />);
    expect(get.mock.calls).toEqual([[images[0].url]]);
    expect(starts).toEqual([images[1].url, images[2].url, images[3].url]);
    await act(async () => b.onload?.());
    expect(screen.getByAltText("b")).toHaveAttribute("src", images[1].url);
    expect(get).toHaveBeenCalledTimes(1);
    view.unmount();
    await act(async () => {});
    expect(pending.has(images[2].url)).toBe(false);
    expect(pending.has(images[3].url)).toBe(false);
  });

  it("avoids duplicate speculative work, huge images, restricted pages and offline requests", () => {
    const large = page("wall");
    const big = page("book");
    rememberDimensions(large.url, 12000, 16000);
    rememberSize(big.url, 96 * 1024 * 1024);
    const list = [images[0], images[1], large, big, images[1], { ...images[4], unavailable: true }];
    const view = render(<ImageViewer {...viewer} images={list} index={0} prefetchCount={5} />);
    expect(starts).toEqual([images[1].url]);
    view.rerender(<ImageViewer {...viewer} index={2} offlineOnly />);
    expect(starts).toEqual([images[1].url]);
  });

  it("cancels abandoned cache requests and transfers ownership to the page being viewed", async () => {
    useAppStore.setState({ settings: { ...DEFAULT_SETTINGS, cacheMedia: true } });
    const cache = vi.spyOn(api, "cacheMedia").mockImplementation(() => new Promise(() => {}));
    const cancel = vi.spyOn(api, "cancelRequest").mockResolvedValue(true);
    const view = render(<ImageViewer {...viewer} index={0} />);
    const [, b, c] = cache.mock.calls.map(call => call[1]);
    expect(b).toEqual(expect.any(String));
    expect(c).toEqual(expect.any(String));
    view.rerender(<ImageViewer {...viewer} index={1} prefetchCount={0} />);
    await act(async () => {});
    expect(cache).toHaveBeenCalledTimes(3);
    expect(cancel).toHaveBeenCalledWith(c);
    expect(cancel).not.toHaveBeenCalledWith(b);
    view.unmount();
    await act(async () => {});
    expect(cancel).toHaveBeenCalledWith(b);
  });

  it("uses reading speed to adjust how far ahead it looks and limits simultaneous requests", async () => {
    vi.useFakeTimers();
    const view = render(<ImageViewer {...viewer} index={0} prefetchCount={5} />);
    expect(starts).toHaveLength(2);
    await act(async () => { pending.get(images[1].url)!.onload?.(); });
    expect(starts).toHaveLength(2);
    vi.advanceTimersByTime(600);
    view.rerender(<ImageViewer {...viewer} index={1} prefetchCount={5} />);
    expect(starts).toEqual([images[1].url, images[2].url, images[3].url]);
    await act(async () => { pending.get(images[2].url)!.onload?.(); });
    expect(starts[starts.length - 1]).toBe(images[4].url);
    vi.advanceTimersByTime(8000);
    view.rerender(<ImageViewer {...viewer} index={2} prefetchCount={5} />);
    await act(async () => {});
    expect(pending.has(images[3].url)).toBe(true);
    expect(pending.has(images[4].url)).toBe(false);
    expect(starts).not.toContain(images[5].url);
  });

  it("stops speculative work in the background and resumes in the foreground", async () => {
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    render(<ImageViewer {...viewer} index={0} />);
    expect(starts).toEqual([]);
    hidden.mockReturnValue(false);
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    expect(starts).toEqual([images[1].url, images[2].url]);
    hidden.mockReturnValue(true);
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(pending.size).toBe(0);
  });
});
