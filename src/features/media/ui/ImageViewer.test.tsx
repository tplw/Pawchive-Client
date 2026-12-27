import * as windowApi from "../../../shared/lib/window";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../../../app/store";
import { api } from "../../../shared/api";
import { DEFAULT_SETTINGS } from "../../../shared/lib/constants";
import type { Attachment } from "../../../shared/types";
import { clearImagePrefetchCache, markImagePrefetched } from "../model/imagePrefetch";
import { Modal } from "../../../shared/ui";
import { ImageViewer } from "./ImageViewer";

vi.mock("../../../shared/api", () => ({
  api: {
    setActiveMedia: vi.fn().mockResolvedValue(undefined),
    cacheMedia: vi
      .fn()
      .mockResolvedValue("http://127.0.0.1:1/media/cached.jpg"),
  },
}));

const transfer = vi.hoisted(() => ({ progress: null as number | null }));
vi.mock("../model/useImageViewerSource", () => ({
  useImageViewerSource: () => ({
    displaySrc: "https://example.com/page.jpg",
    progress: transfer.progress,
    failed: false,
    handleImageError: vi.fn(),
  }),
}));

function image(name: string): Attachment {
  return {
    name,
    path: `/${name}`,
    url: `https://example.com/${name}`,
    thumbnailUrl: `https://example.com/thumb-${name}`,
    downloadUrl: `https://example.com/${name}`,
    kind: "image",
    provider: "pawchive",
    ext: "jpg",
    previewOnly: false,
  };
}

describe("image viewer comic mode", () => {
  afterEach(() => {
    transfer.progress = null;
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    act(() => useAppStore.setState({ settings: DEFAULT_SETTINGS }));
    clearImagePrefetchCache();
  });

  it.each(["Escape", "close button"])("preserves application fullscreen on %s", async (action) => {
    const setFullscreen = vi.fn().mockResolvedValue(undefined);
    const win = vi.spyOn(windowApi, "currentWindow").mockReturnValue({
      isFullscreen: async () => true, setFullscreen, onResized: async () => () => {},
    } as unknown as ReturnType<typeof windowApi.currentWindow>);
    try {
      const close = vi.fn();
      await act(async () => { render(<ImageViewer images={[image("a")]} index={0} onIndexChange={vi.fn()} onClose={close} />); });
      if (action === "Escape") fireEvent.keyDown(window, { key: "Escape" });
      else fireEvent.click(screen.getByLabelText("Close viewer"));
      expect(close).toHaveBeenCalledOnce();
      expect(setFullscreen).not.toHaveBeenCalled();
    } finally { win.mockRestore(); }
  });

  it("keeps fetched pages navigable during background post loading", () => {
    const change = vi.fn();
    render(<ImageViewer images={[image("a"), image("b")]} comicMode comicLoading index={0} onIndexChange={change} onClose={vi.fn()} />);
    const next = screen.getByRole("button", {name:"Next image"});
    fireEvent.click(next);
    expect(change).toHaveBeenCalledWith(1);
    expect(next.querySelector(".animate-spin")).toBeNull();
  });

  it("leaves arrow keys to a dialog above the viewer", async () => {
    const change = vi.fn();
    render(
      <>
        <ImageViewer
          images={[image("one.jpg"), image("two.jpg")]}
          index={0}
          onIndexChange={change}
          onClose={vi.fn()}
        />
        <Modal open title="Prompt" onClose={vi.fn()}>
          <input aria-label="Password" />
        </Modal>
      </>,
    );
    await screen.findByAltText("one.jpg");
    fireEvent.keyDown(screen.getByLabelText("Password"), { key: "ArrowRight" });
    expect(change).not.toHaveBeenCalled();
  });

  it.each([false, true])("avoids a loading flash while decoding a prefetched image (comic %s)", (comicMode) => {
    vi.useFakeTimers();
    try {
      const page = image("page.jpg");
      markImagePrefetched(page.url);
      render(<ImageViewer images={[page]} index={0} comicMode={comicMode} onIndexChange={vi.fn()} onClose={vi.fn()} />);
      act(() => vi.advanceTimersByTime(400));
      expect(screen.queryByText(/Loading (page|image)/)).toBeNull();
      fireEvent.load(screen.getByAltText(page.name));
    } finally { vi.useRealTimers(); }
  });

  it("keeps fetch information beside the name after the thumbnail loads", () => {
    transfer.progress = 42;
    render(<ImageViewer images={[image("one.jpg")]} index={0} onIndexChange={vi.fn()} onClose={vi.fn()} />);
    fireEvent.load(screen.getByAltText("one.jpg"));
    expect(screen.getByText("42%")).toBeInTheDocument();
    expect(screen.queryByText("Loading image…")).toBeNull();
  });

  it("shows a loading overlay for slow images until they decode", async () => {
    render(
      <ImageViewer
        images={[image("one.jpg")]}
        index={0}
        onIndexChange={() => undefined}
        onClose={() => undefined}
      />,
    );

    expect(screen.queryByText("Loading image…")).not.toBeInTheDocument();
    expect(await screen.findByText("Loading image…")).toBeInTheDocument();
    fireEvent.load(screen.getByAltText("one.jpg"));
    expect(screen.queryByText("Loading image…")).not.toBeInTheDocument();
  });

  it("prefetches the next two images when enabled", () => {    const sources: string[] = [];
    class FakeImage {
      decoding = "";
      set src(value: string) {
        sources.push(value);
      }
    }
    vi.stubGlobal("Image", FakeImage);

    render(
      <ImageViewer
        images={[image("one.jpg"), image("two.jpg"), image("three.jpg")]}
        index={0}
        onIndexChange={() => undefined}
        onClose={() => undefined}
        comicMode
        onToggleComicMode={() => undefined}
        onNextPost={() => undefined}
        prefetchCount={2}
      />,
    );

    expect(sources).toEqual([
      "https://example.com/two.jpg",
      "https://example.com/three.jpg",
    ]);
  });

  it("prefetches previous images when the reading direction is previous", () => {
    const sources: string[] = [];
    class FakeImage {
      decoding = "";
      set src(value: string) {
        sources.push(value);
      }
    }
    vi.stubGlobal("Image", FakeImage);

    render(
      <ImageViewer
        images={[image("one.jpg"), image("two.jpg"), image("three.jpg")]}
        index={2}
        onIndexChange={() => undefined}
        onClose={() => undefined}
        comicMode
        onToggleComicMode={() => undefined}
        onNextPost={() => undefined}
        prefetchCount={2}
        prefetchDirection="previous"
      />,
    );

    expect(sources).toEqual([
      "https://example.com/two.jpg",
      "https://example.com/one.jpg",
    ]);
  });

  it("prefetches through the media cache when caching is enabled", async () => {
    useAppStore.setState({
      settings: { ...DEFAULT_SETTINGS, cacheMedia: true },
    });

    await act(async () => {
      render(
        <ImageViewer
          images={[image("one.jpg"), image("two.jpg"), image("three.jpg")]}
          index={0}
          onIndexChange={() => undefined}
          onClose={() => undefined}
          comicMode
          onToggleComicMode={() => undefined}
          onNextPost={() => undefined}
          prefetchCount={2}
        />,
      );
    });

    expect(api.cacheMedia).toHaveBeenCalledWith("https://example.com/two.jpg", expect.any(String));
    expect(api.cacheMedia).toHaveBeenCalledWith("https://example.com/three.jpg", expect.any(String));
  });

  it("advances to the next post when the last image is reached", () => {
    const nextPost = vi.fn();
    const onIndexChange = vi.fn();
    render(
      <ImageViewer
        images={[image("one.jpg"), image("two.jpg")]}
        index={1}
        onIndexChange={onIndexChange}
        onClose={() => undefined}
        comicMode
        onToggleComicMode={() => undefined}
        onNextPost={nextPost}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Next post" }));

    expect(nextPost).toHaveBeenCalledTimes(1);
    expect(onIndexChange).not.toHaveBeenCalled();
  });

  it("moves to the previous post from the first image", () => {
    const previousPost = vi.fn();
    const onIndexChange = vi.fn();
    render(
      <ImageViewer
        images={[image("one.jpg"), image("two.jpg")]}
        index={0}
        onIndexChange={onIndexChange}
        onClose={() => undefined}
        comicMode
        onToggleComicMode={() => undefined}
        onNextPost={() => undefined}
        onPreviousPost={previousPost}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Previous post" }));

    expect(previousPost).toHaveBeenCalledTimes(1);
    expect(onIndexChange).not.toHaveBeenCalled();
  });

  it("still advances within the current post before loading the next one", () => {
    const nextPost = vi.fn();
    const onIndexChange = vi.fn();
    render(
      <ImageViewer
        images={[image("one.jpg"), image("two.jpg")]}
        index={0}
        onIndexChange={onIndexChange}
        onClose={() => undefined}
        comicMode
        onToggleComicMode={() => undefined}
        onNextPost={nextPost}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Next image" }));

    expect(onIndexChange).toHaveBeenCalledWith(1);
    expect(nextPost).not.toHaveBeenCalled();
  });

  it("toggles comic mode from the viewer controls", () => {
    const toggle = vi.fn();
    render(
      <ImageViewer
        images={[image("one.jpg")]}
        index={0}
        onIndexChange={() => undefined}
        onClose={() => undefined}
        comicMode
        onToggleComicMode={toggle}
        onNextPost={() => undefined}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Comic mode on" }));
    expect(toggle).toHaveBeenCalledTimes(1);
  });
});
