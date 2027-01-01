import { act, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CardImage, publicArtwork } from "./CardImage";
import { api } from "./api";
import * as artworkCache from "./lib/artworkCache";
import { useAppStore } from "../app/store";

vi.mock("./api", () => ({ api: { getCardArtwork: vi.fn() } }));
const url = "https://pawchive.pw/icons/patreon/42";
const settings = useAppStore.getState().settings;
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  useAppStore.setState({ settings });
});

it("bypasses signed, external and provider URLs", () => {
  expect(publicArtwork(url)).toBe(true);
  for (const value of [url + "?token=x", url + "#key", "https://other.example/icons/id"]) {
    expect(publicArtwork(value)).toBe(false);
  }
});

it("shares a visible request until its last consumer unmounts", async () => {
  vi.stubGlobal("indexedDB", {
    open: () => {
      throw new Error("storage disabled");
    },
  });
  vi.stubGlobal("createImageBitmap", vi.fn());
  vi.mocked(api.getCardArtwork).mockImplementation((_, signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))));
  useAppStore.setState({ settings: { ...settings, cacheMedia: true } });
  const first = render(<CardImage src={url} alt="first" />);
  const second = render(<CardImage src={url} alt="second" />);
  await waitFor(() => expect(api.getCardArtwork).toHaveBeenCalledTimes(1));
  const signal = vi.mocked(api.getCardArtwork).mock.calls[0][1];
  first.unmount();
  expect(signal.aborted).toBe(false);
  second.unmount();
  expect(signal.aborted).toBe(true);
});

it("loads cached artwork while network preview slots are busy", async () => {
  vi.stubGlobal("indexedDB", {});
  vi.stubGlobal("createImageBitmap", vi.fn());
  vi.stubGlobal("URL", Object.assign(class extends URL {}, {
    createObjectURL: () => "blob:cached-artwork",
    revokeObjectURL: vi.fn(),
  }));
  const hit = url + "-cached";
  vi.spyOn(artworkCache, "readArtwork").mockImplementation(async (src) =>
    src === hit ? new Blob(["cached"]) : undefined,
  );
  vi.mocked(api.getCardArtwork).mockImplementation((_, signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))));
  useAppStore.setState({ settings: { ...settings, cacheMedia: true } });
  const view = render(
    <>
      {[1, 2, 3, 4].map((i) => <CardImage key={i} src={url + i} alt="" />)}
      <CardImage src={hit} alt="cached" />
    </>,
  );
  try {
    await waitFor(() => expect(view.getByAltText("cached")).toHaveAttribute("src", "blob:cached-artwork"));
  } finally {
    view.unmount();
  }
});

it("keeps network misses deferred while showing local artwork during jumps", async () => {
  vi.stubGlobal("indexedDB", {});
  vi.stubGlobal("createImageBitmap", vi.fn());
  vi.stubGlobal("URL", Object.assign(class extends URL {}, {
    createObjectURL: () => "blob:local", revokeObjectURL: vi.fn(),
  }));
  vi.spyOn(artworkCache, "readArtwork").mockImplementation(async src =>
    src === url ? new Blob(["local"]) : undefined);
  useAppStore.setState({ settings: { ...settings, cacheMedia: true } });
  vi.mocked(api.getCardArtwork).mockImplementation((_, signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))));
  const { DeferGridImages } = await import("./CardGrid");
  const cards = (jump: boolean) => (
    <DeferGridImages value={jump}>
      <CardImage src={url} alt="local" />
      <CardImage src={url + "missing"} alt="missing" />
    </DeferGridImages>
  );
  const view = render(cards(true));
  await waitFor(() => expect(view.getByAltText("local")).toHaveAttribute("src", "blob:local"));
  expect(api.getCardArtwork).not.toHaveBeenCalled();
  view.rerender(cards(false));
  await waitFor(() => expect(api.getCardArtwork).toHaveBeenCalledTimes(1));
});

it("promotes a visible image ahead of pending overscan previews", async () => {
  const observers = new Map<string, (target: Element) => void>();
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: (entries: { target: Element; isIntersecting: boolean }[]) => void,
      options: IntersectionObserverInit) {
      observers.set(options.rootMargin!, target => callback([{ target, isIntersecting: true }]));
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.stubGlobal("indexedDB", {});
  vi.stubGlobal("createImageBitmap", vi.fn());
  vi.spyOn(artworkCache, "readArtwork").mockResolvedValue(undefined);
  vi.mocked(api.getCardArtwork).mockImplementation((_, signal) =>
    new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))));
  useAppStore.setState({ settings: { ...settings, cacheMedia: true } });
  const cards = (ids: number[]) => ids.map(i => <CardImage key={i} src={url + i} alt={String(i)} />);
  const view = render(cards([1, 2, 3, 4, 5, 6]));
  act(() => {
    for (const node of view.container.querySelectorAll("img")) observers.get("420px 0px")!(node);
  });
  await waitFor(() => expect(api.getCardArtwork).toHaveBeenCalledTimes(4));
  act(() => observers.get("0px")!(view.getByAltText("6")));
  view.rerender(cards([2, 3, 4, 5, 6]));
  await waitFor(() => expect(api.getCardArtwork).toHaveBeenNthCalledWith(5, url + 6, expect.any(AbortSignal)));
});

it("loads creator icons in a dialog outside the main scroll area", async () => {
  vi.stubGlobal("indexedDB", {});
  vi.stubGlobal("createImageBitmap", vi.fn());
  vi.stubGlobal("URL", Object.assign(class extends URL {}, {
    createObjectURL: () => "blob:avatar", revokeObjectURL: vi.fn(),
  }));
  vi.spyOn(artworkCache, "readArtwork").mockResolvedValue(new Blob(["icon"]));
  vi.stubGlobal("IntersectionObserver", class {
    constructor(private callback: IntersectionObserverCallback, private options: IntersectionObserverInit) {}
    observe(target: Element) {
      const isIntersecting = !this.options.root || this.options.root.contains(target);
      this.callback([{ target, isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
    }
    unobserve() {}
    disconnect() {}
  });
  useAppStore.setState({ settings: { ...settings, cacheMedia: true } });
  const view = render(<><main id="main-scroll" /><div role="dialog"><CardImage src={url} alt="creator" /></div></>);
  await waitFor(() => expect(view.getByAltText("creator")).toHaveAttribute("src", "blob:avatar"));
});

it("shows recent previews on remount without waiting for intersection and releases them on clear", async () => {
  const observe = vi.fn();
  vi.stubGlobal("IntersectionObserver", class {
    observe = observe;
    unobserve() {}
    disconnect() {}
  });
  vi.stubGlobal("indexedDB", { open() { throw new Error("storage disabled"); } });
  vi.stubGlobal("createImageBitmap", vi.fn());
  useAppStore.setState({ settings: { ...settings, cacheMedia: true } });
  const src = "https://img.pawchive.pw/thumbnail/data/recent";
  await artworkCache.storeArtwork(src, new Blob(["preview"]), artworkCache.artworkGeneration())
    .catch(() => undefined);
  try {
    const view = render(<CardImage src={src} alt="recent" />);
    expect(view.getByAltText("recent")).toHaveAttribute("src", "blob:test");
    expect(observe).not.toHaveBeenCalled();
    expect(api.getCardArtwork).not.toHaveBeenCalled();
    view.unmount();
  } finally {
    vi.stubGlobal("indexedDB", undefined);
    await artworkCache.clearArtwork();
  }
  expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:test");
});
