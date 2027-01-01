import { api } from "../../../shared/api";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MediaThumbnail } from "./MediaThumbnail";

describe("media thumbnail", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("starts the video preview when the artwork fails after mount", async () => {
    const view = render(<MediaThumbnail kind="video" thumbnailUrl="https://example.org/missing.jpg"
      mediaUrl="https://example.org/clip.mp4" />);
    fireEvent.error(view.container.querySelector("img")!);
    await waitFor(() => expect(view.container.querySelector("video")?.src).toContain("clip.mp4"));
  });

  it.each(["image", "video"] as const)("renews a saved archive %s before showing a preview", async kind => {
    const mediaUrl = `https://pawchive.pw/d/hash/file.${kind === "video" ? "mp4" : "jpg"}#pawchive-refresh`;
    const local = "http://127.0.0.1:9/media/refreshed";
    const resolve = vi.spyOn(api, "resolveMedia").mockResolvedValue({
      url: local, kind, name: "sample", provider: "pawchive", size: 1024,
    });
    const view = render(<MediaThumbnail mediaUrl={mediaUrl} kind={kind} thumbnailUrl={kind === "image" ? mediaUrl : null} />);
    expect(view.container.innerHTML).not.toContain("#pawchive-refresh");
    await waitFor(() => expect(view.container.querySelector("img, video")?.getAttribute("src")).toContain(local));
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it("resolves provider images only near the viewport and refreshes once", async () => {
    const mediaUrl = "https://www.dropbox.com/s/abc/photo.jpg";
    const media = { name: "photo.jpg", size: 1024, kind: "image" as const, provider: "dropbox" as const };
    const resolve = vi.spyOn(api, "resolveMedia")
      .mockResolvedValueOnce({ ...media, url: "http://127.0.0.1/media/first" })
      .mockResolvedValueOnce({ ...media, url: "http://127.0.0.1/media/second" });
    let visible!: () => void;
    vi.stubGlobal("IntersectionObserver", class {
      constructor(private cb: (entries: {target: Element; isIntersecting: boolean}[]) => void) {}
      observe(target: Element) {
        visible = () => this.cb([{target, isIntersecting: true}]);
      }
      unobserve() {}
      disconnect() {}
    });
    try {
      const view = render(<MediaThumbnail kind="image" mediaUrl={mediaUrl} />);
      expect(resolve).not.toHaveBeenCalled();
      expect(view.container.querySelector("img")).toBeNull();
      act(visible);
      const image = () => view.container.querySelector("img")!;
      await waitFor(() => expect(image().src).toContain("/first"));
      fireEvent.error(image());
      await waitFor(() => expect(image().src).toContain("/second"));
      fireEvent.error(image());
      await waitFor(() => expect(image()).toBeNull());
      expect(resolve).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("only registers the visible ends of a 300-image provider gallery", async () => {
    const urls = Array.from({ length: 300 }, (_, i) => `https://www.dropbox.com/s/abc/${i}.jpg`);
    const resolve = vi.spyOn(api, "resolveMedia").mockResolvedValue({
      name: "photo.jpg", size: 1024, kind: "image", provider: "dropbox", url: "http://127.0.0.1/media/token",
    });
    const created = vi.fn();
    const show: (() => void)[] = [];
    vi.stubGlobal("IntersectionObserver", class {
      constructor(private cb: (entries: { target: Element; isIntersecting: boolean }[]) => void) {
        created();
      }
      observe(target: Element) {
        show.push(() => this.cb([{ target, isIntersecting: true }]));
      }
      unobserve() {}
      disconnect() {}
    });
    try {
      const view = render(<>{urls.map(url => <MediaThumbnail key={url} kind="image" mediaUrl={url} />)}</>);
      expect(resolve).not.toHaveBeenCalled();
      expect(created).toHaveBeenCalledTimes(1);
      act(() => { show[0](); show[299](); });
      await waitFor(() => expect(view.container.querySelectorAll("img")).toHaveLength(2));
      expect(resolve.mock.calls.map(([url]) => url)).toEqual([urls[0], urls[299]]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("opens only nearby local images without starting remote previews", async () => {
    const local = vi.spyOn(api, "localMediaUrl").mockResolvedValue("http://127.0.0.1/media/local");
    const show: (() => void)[] = [];
    vi.stubGlobal("IntersectionObserver", class {
      constructor(private cb: (entries: { target: Element; isIntersecting: boolean }[]) => void) {}
      observe(target: Element) {
        show.push(() => this.cb([{ target, isIntersecting: true }]));
      }
      unobserve() {}
      disconnect() {}
    });
    try {
      const view = render(<>{Array.from({ length: 300 }, (_, i) =>
        <MediaThumbnail key={i} kind="image" localPath={`/downloads/${i}.jpg`} thumbnailUrl="preview.jpg" />
      )}</>);
      expect(local).not.toHaveBeenCalled();
      expect(view.container.querySelector("img[src]")).toBeNull();
      act(() => { show[0](); show[299](); });
      expect(view.container.querySelector('img[src="preview.jpg"]')).toBeNull();
      await waitFor(() => expect(view.container.querySelectorAll('img[src$="/local"]')).toHaveLength(2));
      expect(local.mock.calls.map(([path]) => path)).toEqual(["/downloads/0.jpg", "/downloads/299.jpg"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("shows an image that is already cached", () => {
    vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(
      true,
    );

    const { container } = render(
      <MediaThumbnail
        kind="image"
        thumbnailUrl="https://img.pawchive.pw/thumbnail/data/aa/bb/image.jpg"
        mediaUrl="https://file.pawchive.pw/data/aa/bb/image.jpg"
      />,
    );

    const image = container.querySelector("img");
    expect(image).not.toBeNull();
    expect(image).toHaveClass("opacity-100");
  });

  it("falls back to the thumbnail if refreshing a missing local image fails", async () => {
    vi.spyOn(api, "localMediaUrl").mockResolvedValueOnce("local.jpg")
      .mockRejectedValueOnce(new Error("missing"));
    const { container } = render(
      <MediaThumbnail kind="image" localPath="/tmp/a.jpg" thumbnailUrl="preview.jpg" />,
    );
    const image = container.querySelector("img")!;
    await waitFor(() => expect(image).toHaveAttribute("src", "local.jpg"));
    fireEvent.error(image);
    await waitFor(() => expect(image).toHaveAttribute("src", "preview.jpg"));
  });
});

it("recovers an offline thumbnail when the local server restarts after both attempts fail", async () => {
  const local = vi.spyOn(api, "localMediaUrl").mockResolvedValueOnce("old.jpg")
    .mockResolvedValueOnce("expired.jpg").mockResolvedValue("rebound.jpg");
  try {
    const { container } = render(<MediaThumbnail kind="image" localPath="/Downloads/photo.jpg" />);
    const image = () => container.querySelector("img");
    await waitFor(() => expect(image()).toHaveAttribute("src", "old.jpg"));
    fireEvent.error(image()!);
    await waitFor(() => expect(image()).toHaveAttribute("src", "expired.jpg"));
    fireEvent.error(image()!);
    expect(image()).toBeNull();
    fireEvent(window, new Event("pawchive:rebound"));
    await waitFor(() => expect(image()).toHaveAttribute("src", "rebound.jpg"));
  } finally {
    local.mockRestore();
  }
});
