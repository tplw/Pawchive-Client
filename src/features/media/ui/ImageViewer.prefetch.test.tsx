import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../../../app/store";
import { api } from "../../../shared/api";
import { useStatusBarHidden } from "../../../shared/lib/useStatusBarHidden";
import { DEFAULT_SETTINGS } from "../../../shared/lib/constants";
import type { Attachment } from "../../../shared/types";
import { clearImagePrefetchCache, markCachedImagePrefetched, takeImagePrefetch } from "../model/imagePrefetch";
import { rememberDimensions, rememberSize } from "../model/metadata";
import { ImageViewer } from "./ImageViewer";

vi.mock("../../../shared/lib/platform", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../shared/lib/platform")>(),
  isMobile: true,
  isIos: true,
}));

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
  decode = vi.fn().mockResolvedValue(undefined);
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
    vi.spyOn(api, "setMediaRotation").mockResolvedValue(undefined);
    vi.spyOn(api, "setStatusBarHidden").mockResolvedValue(undefined);
    useAppStore.setState({ settings: DEFAULT_SETTINGS });
  });
  afterEach(() => {
    clearImagePrefetchCache();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("allows rotation from portrait until the last viewer closes", () => {
    const first = render(<ImageViewer {...viewer} index={0} />);
    const second = render(<ImageViewer {...viewer} index={1} />);
    first.unmount();
    expect(api.setMediaRotation).toHaveBeenCalledExactlyOnceWith(true);
    second.unmount();
    expect(api.setMediaRotation).toHaveBeenLastCalledWith(false);
  });

  it("hides the iOS status bar in landscape and restores it on rotation and close", () => {
    const matchMedia = vi.spyOn(window, "matchMedia");
    const portrait = window.matchMedia("(orientation: landscape)");
    matchMedia.mockReturnValue(portrait);
    const view = render(<ImageViewer {...viewer} index={0} />);
    const rotate = (matches: boolean) => {
      matchMedia.mockReturnValue({ ...portrait, matches });
      act(() => window.dispatchEvent(new Event("resize")));
    };
    rotate(true);
    expect(api.setStatusBarHidden).toHaveBeenLastCalledWith(true);
    rotate(false);
    expect(api.setStatusBarHidden).toHaveBeenLastCalledWith(false);
    rotate(true);
    view.unmount();
    expect(api.setStatusBarHidden).toHaveBeenLastCalledWith(false);
  });

  it("keeps the status bar hidden while another immersive view is open", () => {
    const player = renderHook(() => useStatusBarHidden(true));
    const reader = renderHook(() => useStatusBarHidden(true));
    expect(api.setStatusBarHidden).toHaveBeenCalledExactlyOnceWith(true);
    reader.unmount();
    expect(api.setStatusBarHidden).toHaveBeenCalledTimes(1);
    player.unmount();
    expect(api.setStatusBarHidden).toHaveBeenLastCalledWith(false);
  });

  it("streams an iOS PNG immediately and keeps the preview until the original decodes", async () => {
    vi.useFakeTimers();
    const png = { ...page("full"), name: "full.png", ext: "png", url: "https://file.pawchive.pw/data/full.png" };
    let finish!: () => void;
    const decoding = new Promise<void>(resolve => { finish = resolve; });
    const decode = vi.fn(() => decoding);
    Object.defineProperty(HTMLImageElement.prototype, "decode", { configurable: true, value: decode });
    try {
      render(<ImageViewer {...viewer} images={[png]} index={0} />);
      const original = screen.getByAltText(png.name);
      expect(original).toHaveAttribute("src", png.url);
      expect(get).not.toHaveBeenCalled();
      expect(decode).toHaveBeenCalledOnce();
      const preview = original.parentElement!.querySelector('img[alt=""]')!;
      expect(preview).toHaveAttribute("src", png.thumbnailUrl);
      fireEvent.load(preview);
      fireEvent.load(original);
      act(() => vi.advanceTimersByTime(2000));
      expect(original).toHaveStyle({ opacity: "0" });
      expect(screen.queryByText("Loading page…")).toBeNull();
      await act(async () => finish());
      expect(original).not.toHaveStyle({ opacity: "0" });
      expect(preview).not.toBeInTheDocument();
    } finally {
      Reflect.deleteProperty(HTMLImageElement.prototype, "decode");
    }
  });

  it("starts decoding the next iOS page early and keeps its preview during handoff", async () => {
    const view = render(<ImageViewer {...viewer} index={0} />);
    const next = pending.get(images[1].url)!;
    await act(async () => next.onload?.());
    expect(next.decode).toHaveBeenCalledOnce();
    view.rerender(<ImageViewer {...viewer} index={2} />);
    const preview = screen.getByAltText("c");
    expect(preview).toHaveAttribute("src", images[2].thumbnailUrl);
    const decode = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(preview, "decode", { value: decode });
    await act(async () => pending.get(images[2].url)!.onload?.());
    expect(screen.getByAltText("c")).toBe(preview);
    expect(preview).toHaveAttribute("src", images[2].url);
    expect(preview).toHaveAttribute("fetchpriority", "high");
    expect(decode).toHaveBeenCalledOnce();
    view.rerender(<ImageViewer {...viewer} index={3} />);
    expect(screen.getByAltText("d")).not.toBe(preview);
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

  it.each([false, true])("does not show a loading overlay for cached images (comic mode %s)", async (comicMode) => {
    vi.useFakeTimers();
    useAppStore.setState({ settings: { ...DEFAULT_SETTINGS, cacheMedia: true } });
    const cached = "http://127.0.0.1:1/media/cached.jpg";
    markCachedImagePrefetched(images[1].url, cached);
    vi.spyOn(api, "cacheMedia").mockResolvedValue(cached);
    const view = render(<ImageViewer {...viewer} comicMode={comicMode} index={0} />);
    await act(async () => {});
    view.rerender(<ImageViewer {...viewer} comicMode={comicMode} index={1} />);
    act(() => vi.advanceTimersByTime(1500));
    expect(screen.queryByText("Loading page…")).toBeNull();
    expect(screen.getByAltText("b")).toHaveAttribute("src", "http://127.0.0.1:1/media/cached.jpg");
  });

  it("keeps a completed browser preload alive while its page is displayed", async () => {
    const view = render(<ImageViewer {...viewer} index={0} />);
    await act(async () => pending.get(images[1].url)!.onload?.());
    view.rerender(<ImageViewer {...viewer} index={1} />);
    await act(async () => {});
    const retained = takeImagePrefetch(images[1].url, false);
    expect(retained).not.toBeNull();
    retained?.release();
    expect(screen.getByAltText("b")).toHaveAttribute("src", images[1].url);
    view.unmount();
    await act(async () => {});
    expect(takeImagePrefetch(images[1].url, false)).toBeNull();
  });

  it("does not show a spinner when a pending prefetch finishes before decoding", async () => {
    vi.useFakeTimers();
    const view = render(<ImageViewer {...viewer} index={0} />);
    const b = pending.get(images[1].url)!;
    view.rerender(<ImageViewer {...viewer} index={1} />);
    act(() => vi.advanceTimersByTime(200));
    await act(async () => b.onload?.());
    act(() => vi.advanceTimersByTime(1500));
    expect(screen.queryByText("Loading page…")).toBeNull();
    expect(screen.queryByText("100%")).toBeNull();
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

  it("keeps a shared mobile pixel budget across high-resolution comic pages", () => {
    const pages = ["current", "near", "far"].map(page);
    for (const p of pages) rememberDimensions(p.url, 2500, 4000);
    render(<ImageViewer {...viewer} images={pages} index={0} />);
    expect(starts).toEqual([pages[1].url]);
  });

  it("releases the farther page when dimensions arrive out of order", async () => {
    const pages = ["start", "nearer", "farther"].map(page);
    render(<ImageViewer {...viewer} images={pages} index={0} />);
    for (const p of [pages[2], pages[1]]) {
      const image = pending.get(p.url)!;
      Object.assign(image, { naturalWidth: 3000, naturalHeight: 2500 });
      await act(async () => image.onload?.());
    }
    expect(takeImagePrefetch(pages[2].url, false)).toBeNull();
    const next = takeImagePrefetch(pages[1].url, false);
    expect(next).not.toBeNull();
    next?.release();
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
