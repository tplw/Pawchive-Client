import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../../shared/api";
import type { Attachment } from "../../../shared/types";
import {
  cachedImagePrefetched,
  clearImagePrefetchCache,
  markCachedImagePrefetched,
  markImagePrefetched,
  trackCachedImagePrefetch,
} from "./imagePrefetch";
import { useImageViewerSource } from "./useImageViewerSource";

const image: Attachment = {
  name: "full.jpeg",
  path: "/24/aa/full.jpeg",
  url: "https://file.pawchive.pw/data/24/aa/full.jpeg",
  thumbnailUrl: "https://img.pawchive.pw/thumbnail/data/4/aa/full.jpeg",
  downloadUrl: "https://file.pawchive.pw/data/24/aa/full.jpeg",
  kind: "image",
  provider: "pawchive",
  ext: "jpeg",
  previewOnly: false,
};

describe("image viewer source", () => {
  beforeEach(() => {
    vi.spyOn(api, "setActiveMedia").mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    clearImagePrefetchCache();
  });

  it.each([false, true])("renews saved archive images before display (missing local file: %s)", async local => {
    const url = "https://pawchive.pw/d/hash/old.jpeg#pawchive-refresh";
    const fresh = "http://127.0.0.1:9/media/restored";
    if (local) vi.spyOn(api, "localMediaUrl").mockRejectedValueOnce(new Error("missing"));
    const resolve = vi.spyOn(api, "resolveMedia").mockResolvedValue({
      url: fresh, name: image.name, size: 1024, kind: "image", provider: "pawchive",
    });
    const opened = vi.fn();
    vi.stubGlobal("XMLHttpRequest", class {
      open(_method: string, src: string) { opened(src); }
      onerror?: () => void;
      send() { this.onerror?.(); }
      abort() {}
    });
    const page = { ...image, url, thumbnailUrl: url, localPath: local ? "/gone.jpeg" : null };
    const { result } = renderHook(() => useImageViewerSource({ image: page, cacheMedia: false }));
    expect(result.current.displaySrc).not.toBe(url);
    await waitFor(() => expect(result.current.displaySrc).toBe(fresh));
    expect(resolve).toHaveBeenCalledWith(url, false, expect.any(AbortSignal));
    expect(opened).not.toHaveBeenCalledWith(url);
  });

  it("uses a downloaded local image without fetching the remote file", async () => {
    const localImage: Attachment = {
      ...image,
      localPath: "/tmp/Downloads/Ada/full.jpeg",
    };
    const localMediaUrl = vi
      .spyOn(api, "localMediaUrl")
      .mockResolvedValue("http://127.0.0.1/media/local");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() =>
      useImageViewerSource({ image: localImage, cacheMedia: false }),
    );

    expect(result.current.displaySrc).toBe(image.thumbnailUrl);
    await waitFor(() =>
      expect(result.current.displaySrc).toBe("http://127.0.0.1/media/local"),
    );
    expect(result.current.fetched).toBe(true);
    expect(localMediaUrl).toHaveBeenCalledWith(localImage.localPath);
    expect(fetchMock).not.toHaveBeenCalled();
    localMediaUrl.mockRestore();
  });

  it.each([image.url, "https://drive.google.com/file/d/preview"])(
    "does not issue a second request through a placeholder pointing to %s", thumbnailUrl => {
      const get = vi.fn();
      vi.stubGlobal("XMLHttpRequest", class {
        open = get;
        send() {}
        abort() {}
      });
      const { result } = renderHook(() =>
        useImageViewerSource({ image: { ...image, thumbnailUrl }, cacheMedia: false }));
      expect(get).toHaveBeenCalledTimes(1);
      expect(result.current.displaySrc).toBeNull();
    },
  );

  it("never renders the previous page under the next image name", () => {
    markImagePrefetched(image.url);
    const next = { ...image, url: image.url + "?page=2" };
    markImagePrefetched(next.url);
    const frames: (string | null)[] = [];
    const view = renderHook((page: Attachment) => {
      const result = useImageViewerSource({ image: page, cacheMedia: false });
      if (page === next) frames.push(result.displaySrc);
      return result;
    }, { initialProps: image });
    view.rerender(next);
    expect(frames).not.toContain(image.url);
    expect(view.result.current.displaySrc).toBe(next.url);
  });

  it("opens a prefetched image at full resolution without the thumbnail", () => {
    markImagePrefetched(image.url);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() =>
      useImageViewerSource({ image, cacheMedia: false }),
    );

    expect(result.current.displaySrc).toBe(image.url);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("opens a media-cache prefetched image at the cached URL", async () => {
    const cached = "http://127.0.0.1:1/media/cached.jpg";
    markCachedImagePrefetched(image.url, cached);
    const cacheMedia = vi.spyOn(api, "cacheMedia");

    const { result } = renderHook(() =>
      useImageViewerSource({ image, cacheMedia: true }),
    );

    expect(result.current.displaySrc).toBe(cached);
    await waitFor(() => expect(api.setActiveMedia).toHaveBeenCalledWith([cached]));
    expect(result.current.progress).toBeNull();
    expect(cacheMedia).not.toHaveBeenCalled();
    cacheMedia.mockRestore();
  });

  it("shows no transfer progress when the backend returns an existing cache entry", async () => {
    const cached = "http://127.0.0.1:1/media/disk.jpg";
    const cache = vi.spyOn(api, "cacheMedia").mockResolvedValue(cached);
    try {
      const { result } = renderHook(() => useImageViewerSource({ image, cacheMedia: true }));
      expect(result.current.progress).toBeNull();
      await waitFor(() => expect(result.current.displaySrc).toBe(cached));
      expect(result.current.progress).toBeNull();
    } finally {
      cache.mockRestore();
    }
  });

  it("does not reuse an expired or released image link", () => {
    const cached = "http://127.0.0.1:1/media/prefetch";
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
    try {
      markCachedImagePrefetched(image.url, cached);
      clock.mockReturnValue(32000);
      expect(cachedImagePrefetched(image.url)).toBeNull();
      markCachedImagePrefetched(image.url, cached);
      const view = renderHook(() => useImageViewerSource({ image, cacheMedia: true }));
      expect(view.result.current.displaySrc).toBe(cached);
      view.unmount();
      expect(cachedImagePrefetched(image.url)).toBeNull();
    } finally {
      clock.mockRestore();
    }
  });

  it("reuses an in-flight media-cache prefetch", async () => {
    const cached = "http://127.0.0.1:1/media/cached.jpg";
    let resolve!: (url: string) => void;
    const pending = new Promise<string>((done) => {
      resolve = done;
    });
    trackCachedImagePrefetch(image.url, pending);
    const cacheMedia = vi.spyOn(api, "cacheMedia");

    const { result } = renderHook(() =>
      useImageViewerSource({ image, cacheMedia: true }),
    );

    expect(result.current.displaySrc).toBe(image.thumbnailUrl);
    act(() => resolve(cached));
    await waitFor(() => expect(result.current.displaySrc).toBe(cached));
    expect(cacheMedia).not.toHaveBeenCalled();
    cacheMedia.mockRestore();
  });

  it("tracks the original once across rerenders and releases its blob", () => {
    const send = vi.fn();
    const abort = vi.fn();
    const release = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:full");
    let request!: XMLHttpRequest;
    vi.stubGlobal("XMLHttpRequest", class {
      constructor() { request = this as unknown as XMLHttpRequest; }
      open = vi.fn();
      send = send;
      abort = abort;
      status = 200;
      response = new Blob(["abc"]);
    });
    try {
      const { result, rerender, unmount } = renderHook(
        ({ current }) => useImageViewerSource({ image: current, cacheMedia: false }),
        { initialProps: { current: image } },
      );
      rerender({ current: { ...image } });
      expect(send).toHaveBeenCalledOnce();
      act(() => request.onprogress?.(new ProgressEvent("progress", {loaded: 3, total: 4, lengthComputable: true})));
      expect(result.current.progress).toBe(75);
      act(() => request.onload?.(new ProgressEvent("load")));
      expect(result.current.displaySrc).toBe("blob:full");
      expect(result.current.progress).toBe(100);
      unmount();
      expect(release).toHaveBeenCalledWith("blob:full");
    } finally {
      create.mockRestore();
      release.mockRestore();
    }
  });

  it("reuses recently fetched originals on revisits and releases them when closing", () => {
    const requests: XMLHttpRequest[] = [];
    const release = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const create = vi.spyOn(URL, "createObjectURL")
      .mockReturnValueOnce("blob:first").mockReturnValueOnce("blob:second");
    vi.stubGlobal("XMLHttpRequest", class {
      constructor() { requests.push(this as unknown as XMLHttpRequest); }
      open() {}
      send() {}
      abort() {}
      status = 200;
      response = new Blob(["abc"]);
    });
    try {
      const second = { ...image, url: image.url + "?second" };
      const view = renderHook((page: Attachment) => useImageViewerSource({ image: page, cacheMedia: false }), {
        initialProps: image,
      });
      act(() => requests[0].onload?.(new ProgressEvent("load")));
      expect(view.result.current.fetched).toBe(true);
      view.rerender(second);
      act(() => requests[1].onload?.(new ProgressEvent("load")));
      view.rerender(image);
      expect(view.result.current.displaySrc).toBe("blob:first");
      expect(view.result.current.fetched).toBe(true);
      expect(view.result.current.progress).toBeNull();
      expect(requests).toHaveLength(2);
      expect(release).not.toHaveBeenCalledWith("blob:first");
      view.unmount();
      expect(release).toHaveBeenCalledWith("blob:first");
      expect(release).toHaveBeenCalledWith("blob:second");
    } finally {
      create.mockRestore();
      release.mockRestore();
    }
  });

  it("falls back to the image element when transfer progress is blocked", () => {
    vi.stubGlobal("XMLHttpRequest", class {
      open() { throw new Error("blocked"); }
      abort = vi.fn();
    });
    const { result } = renderHook(() => useImageViewerSource({ image, cacheMedia: false }));
    expect(result.current.displaySrc).toBe(image.url);
    act(() => result.current.handleImageError());
    expect(result.current.displaySrc).toBe(image.thumbnailUrl);
    act(() => result.current.handleImageError());
    expect(result.current.failed).toBe(true);
  });

  it("falls back to native loading after a failed cache request", async () => {
    const cache = vi.spyOn(api, "cacheMedia").mockRejectedValue(new Error("unavailable"));
    const { result } = renderHook(() => useImageViewerSource({ image, cacheMedia: true }));
    await waitFor(() => expect(result.current.displaySrc).toBe(image.url));
    cache.mockRestore();
  });
});

it("renews an evicted local token once and never falls back online in offline mode", async () => {
  const path = "/Downloads/page.jpg";
  const page = { ...image, localPath: path };
  const local = vi.spyOn(api, "localMediaUrl").mockResolvedValueOnce("old").mockResolvedValue("new");
  try {
    const { result } = renderHook(() => useImageViewerSource({ image: page, cacheMedia: false, offlineOnly: true }));
    await waitFor(() => expect(result.current.displaySrc).toBe("old"));
    act(() => result.current.handleImageError());
    await waitFor(() => expect(result.current.displaySrc).toBe("new"));
    expect(local).toHaveBeenLastCalledWith(path, { fresh: true });
    act(() => result.current.handleImageError());
    expect(result.current.failed).toBe(true);
    expect(local).toHaveBeenCalledTimes(2);
  } finally {
    local.mockRestore();
  }
});

it("retries a failed offline lookup on foreground without reloading a working image", async () => {
  const page = { ...image, localPath: "/Downloads/photo.jpg" };
  const local = vi.spyOn(api, "localMediaUrl").mockRejectedValueOnce(new Error("unavailable"))
    .mockResolvedValue("resumed.jpg");
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  const notify = () => act(() => { document.dispatchEvent(new Event("visibilitychange")); });
  try {
    const { result } = renderHook(() => useImageViewerSource({ image: page, cacheMedia: false, offlineOnly: true }));
    await waitFor(() => expect(result.current.failed).toBe(true));
    notify();
    expect(local).toHaveBeenCalledTimes(1);
    visibility.mockReturnValue("visible");
    notify();
    await waitFor(() => expect(result.current.displaySrc).toBe("resumed.jpg"));
    expect(local).toHaveBeenLastCalledWith(page.localPath, { fresh: true });
    notify();
    expect(local).toHaveBeenCalledTimes(2);
  } finally {
    visibility.mockRestore();
    local.mockRestore();
  }
});
