import * as windowApi from "../../../shared/lib/window";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../../shared/api";
import { useAppStore } from "../../../app/store";
import type { QueueItem } from "../../../shared/types";
import { usePlaybackReport } from "../model/diagnostics";
import { Player } from "./Player";
import * as stage from "./Stage";
import { clearProgressCache, rememberProgress } from "../model/progress";
import { usePlayerStore } from "../model/store";

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn().mockResolvedValue(() => undefined),
}));

const device = vi.hoisted(() => ({ mobile: false, ios: false, native: false }));
vi.mock("../../../shared/lib/platform", async (original) => ({
  ...await original<typeof import("../../../shared/lib/platform")>(),
  get supportsNativePlayback() { return device.native; },
  get isIos() { return device.ios; },
  get isMobile() { return device.mobile; },
}));

vi.mock("../../../shared/api", () => ({
  api: {
    getPost: vi.fn(),
    playNative: vi.fn(),
    syncNative: vi.fn(),
    getMediaSize: vi.fn().mockResolvedValue(null),
    cacheMedia: vi.fn().mockResolvedValue(""),
    validateMedia: vi.fn(),
    openInVlc: vi.fn(),
    streamStats: vi.fn().mockResolvedValue(null),
    reportMediaBuffer: vi.fn().mockResolvedValue(undefined),
    setActiveMedia: vi.fn().mockResolvedValue(undefined),
    getProgress: vi.fn(),
    getCachedMediaUrl: vi.fn().mockResolvedValue(null),
    saveProgress: vi.fn(),
    transcodeMedia: vi.fn(),
    resolveMedia: vi.fn(),
    localMediaUrl: vi.fn(),
    openExternal: vi.fn(),
    setMediaRotation: vi.fn().mockResolvedValue(undefined),
    setStatusBarHidden: vi.fn().mockResolvedValue(undefined),
  },
}));

const providerItem: QueueItem = {
  id: "patreon:1:3:https://cloud.example.com/s/abcdef123456",
  url: "https://cloud.example.com/s/abcdef123456",
  filePath: "https://cloud.example.com/s/abcdef123456",
  fileName: "share.mp4",
  mediaKind: "video",
  title: "A remote video",
  creatorName: "Ada",
  artwork: null,
  service: "patreon",
  creatorId: "1",
  postId: "3",
};

const item: QueueItem = {
  id: "patreon:1:2:/aa/bb/clip.mp4",
  url: "https://file.pawchive.pw/data/aa/bb/clip.mp4",
  filePath: "/aa/bb/clip.mp4",
  fileName: "clip.mp4",
  mediaKind: "video",
  title: "A video",
  creatorName: "Ada",
  artwork: null,
  service: "patreon",
  creatorId: "1",
  postId: "2",
};

const localItem: QueueItem = {
  ...item,
  id: "patreon:1:2:local:/downloads/clip.mp4",
  localPath: "/downloads/clip.mp4",
};

describe("player", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    device.mobile = false;
    device.ios = false;
    device.native = false;
    clearProgressCache();
    useAppStore.setState({
      toasts: [],
      route: { name: "home" },
      previousRoute: null,
    });
    usePlayerStore.setState({
      queue: [item],
      currentId: item.id,
      playing: true,
      volume: 1,
      muted: false,
      speed: 1,
      expanded: false,
      currentTime: 0,
      duration: 0,
      buffered: 0,
    });
    vi.mocked(api.validateMedia).mockResolvedValue(item.url);
    vi.mocked(api.getProgress).mockResolvedValue({
      filePath: item.filePath,
      position: 30,
      duration: 120,
      updatedAt: 1700000000,
    });
    vi.mocked(api.saveProgress).mockResolvedValue(undefined);
    vi.mocked(api.playNative).mockReset();
    vi.mocked(api.transcodeMedia).mockReset();
  });

  it("refreshes a native cloud session once at its last confirmed playback time", async () => {
    const settings = useAppStore.getState().settings;
    device.native = true;
    useAppStore.setState({ settings: { ...settings, playbackEngine: "native" } });
    usePlayerStore.setState({ queue: [providerItem], currentId: providerItem.id, currentTime: 14 });
    const media = { name: "clip.mp4", size: 100, kind: "video" as const, provider: "googleDrive" as const };
    const resolve = vi.mocked(api.resolveMedia).mockReset();
    for (const key of ["old", "fresh"]) {
      resolve.mockResolvedValueOnce({ ...media, url: "http://127.0.0.1:1/media/" + key });
      vi.mocked(api.playNative).mockResolvedValueOnce({ reason: "failed", failure: "buffer", position: 86, duration: 120 });
    }
    try {
      render(<Player />);
      await waitFor(() => expect(usePlayerStore.getState().playing).toBe(false));
      expect(resolve).toHaveBeenCalledTimes(2);
      expect(resolve.mock.calls[1][1]).toBe(true);
      expect(vi.mocked(api.playNative).mock.calls[1].slice(0, 2)).toEqual(["http://127.0.0.1:1/media/fresh", 14]);
    } finally {
      useAppStore.setState({ settings });
    }
  });

  it("keeps the player paused across a loopback address change", async () => {
    const local = vi.mocked(api.localMediaUrl).mockReset();
    const base = "http://127.0.0.1:1/media/";
    local.mockResolvedValueOnce(base + "old").mockResolvedValueOnce(base + "new");
    usePlayerStore.setState({ queue: [localItem], currentId: localItem.id, playing: false });
    render(<Player />);
    const video = document.querySelector("video")!;
    await waitFor(() => expect(video.src).toBe(base + "old"));
    fireEvent.loadedMetadata(video);
    video.currentTime = 17;
    fireEvent(window, new Event("pawchive:rebound"));
    await waitFor(() => expect(video.src).toBe(base + "new"));
    fireEvent.loadedMetadata(video);
    expect(video.currentTime).toBe(17);
    expect(usePlayerStore.getState().playing).toBe(false);
  });

  it.each(["continue", "pause", "switch"] as const)("holds a failed cloud connection until online (%s)", async action => {
    const online = vi.spyOn(window.navigator, "onLine", "get").mockReturnValue(false);
    const resolve = vi.mocked(api.resolveMedia).mockReset()
      .mockRejectedValueOnce({ code: "network", message: "Disconnected", retryable: true })
      .mockResolvedValue({ name: "clip.mp4", kind: "video", size: 100, provider: "nextcloud", url: "http://127.0.0.1:1/media/reconnected" });
    usePlayerStore.setState({ currentId: providerItem.id, queue: [providerItem], currentTime: 41 });
    const view = render(<Player />);
    try {
      await act(async () => {});
      expect(resolve).toHaveBeenCalledTimes(1);
      expect(usePlayerStore.getState().playing).toBe(true);
      if (action === "pause") fireEvent.click(screen.getByLabelText("Pause"));
      if (action === "switch") act(() => usePlayerStore.getState().playItems([item]));
      online.mockReturnValue(true);
      await act(async () => {
        window.dispatchEvent(new Event("online"));
        window.dispatchEvent(new Event("online"));
      });
      if (action === "switch") {
        expect(resolve).toHaveBeenCalledTimes(1);
        expect(document.querySelector("video")?.src).toBe(item.url);
        return;
      }
      if (action === "pause") {
        expect(resolve).toHaveBeenCalledTimes(1);
        expect(usePlayerStore.getState().playing).toBe(false);
        fireEvent.click(screen.getByLabelText("Play"));
      }
      const video = document.querySelector("video")!;
      await waitFor(() => expect(video.src).toContain("/reconnected"));
      expect(resolve).toHaveBeenCalledTimes(2);
      expect(resolve.mock.calls[1][1]).toBe(true);
      fireEvent.loadedMetadata(video);
      expect(video.currentTime).toBe(41);
    } finally {
      online.mockRestore();
      view.unmount();
    }
  });

  it("preserves the displayed WebView position if a cloud stream breaks while offline", async () => {
    const online = vi.spyOn(window.navigator, "onLine", "get").mockReturnValue(true);
    const base = "http://127.0.0.1:1/media/";
    const resolve = vi.mocked(api.resolveMedia).mockReset();
    for (const name of ["old", "new"]) {
      resolve.mockResolvedValueOnce({ name, kind: "video", size: 100, provider: "nextcloud", url: base + name });
    }
    usePlayerStore.setState({ currentId: providerItem.id, queue: [providerItem] });
    const view = render(<Player />);
    try {
      const video = document.querySelector("video")!;
      await waitFor(() => expect(video.src).toBe(base + "old"));
      fireEvent.loadedMetadata(video);
      video.currentTime = 46;
      fireEvent.timeUpdate(video);
      online.mockReturnValue(false);
      fireEvent(window, new Event("offline"));
      Object.defineProperty(video, "error", { configurable: true, value: { code: 2 } });
      await act(async () => { fireEvent.error(video); });
      expect(resolve).toHaveBeenCalledTimes(1);
      video.currentTime = 0;
      online.mockReturnValue(true);
      fireEvent(window, new Event("online"));
      await waitFor(() => expect(video.src).toBe(base + "new"));
      fireEvent.loadedMetadata(video);
      expect(video.currentTime).toBe(46);
    } finally {
      online.mockRestore();
      view.unmount();
    }
  });

  it("does not auto-retry a known missing attachment after going online", async () => {
    const online = vi.spyOn(window.navigator, "onLine", "get").mockReturnValue(false);
    const resolve = vi.mocked(api.resolveMedia).mockReset()
      .mockRejectedValue({ code: "unavailable", message: "Gone", retryable: false });
    usePlayerStore.setState({ currentId: providerItem.id, queue: [providerItem] });
    const view = render(<Player />);
    try {
      await waitFor(() => expect(usePlayerStore.getState().playing).toBe(false));
      online.mockReturnValue(true);
      fireEvent(window, new Event("online"));
      expect(resolve).toHaveBeenCalledTimes(1);
    } finally {
      view.unmount();
      online.mockRestore();
    }
  });

  it("reconnects an offline native stream at its last displayed frame", async () => {
    const settings = useAppStore.getState().settings;
    const online = vi.spyOn(window.navigator, "onLine", "get").mockReturnValue(true);
    device.native = true;
    useAppStore.setState({ settings: { ...settings, playbackEngine: "automatic" } });
    usePlayerStore.setState({ currentId: providerItem.id, queue: [providerItem], currentTime: 38 });
    const layout = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(0, 0, 96, 56));
    const resolve = vi.mocked(api.resolveMedia).mockReset();
    for (const name of ["old", "fresh"]) {
      resolve.mockResolvedValueOnce({ name, kind: "video", size: 100, provider: "nextcloud", url: "http://127.0.0.1:1/media/" + name });
    }
    let fail!: () => void;
    vi.mocked(api.playNative).mockImplementationOnce((_u, _p, _v, _r, _signal, start) => {
      start("live");
      return new Promise(done => { fail = () => done({ reason: "failed", failure: "buffer", position: 80, duration: 120 }); });
    }).mockImplementationOnce(() => new Promise(() => {}));
    vi.mocked(api.syncNative).mockResolvedValue({ position: 46, duration: 120, buffered: 86, waiting: false, aspect: 1.5 });
    const view = render(<Player />);
    try {
      await waitFor(() => expect(usePlayerStore.getState().currentTime).toBe(46));
      online.mockReturnValue(false);
      await act(async () => fail());
      expect(resolve).toHaveBeenCalledTimes(1);
      expect(document.querySelector("video")).not.toHaveAttribute("src");
      online.mockReturnValue(true);
      fireEvent(window, new Event("online"));
      await waitFor(() => expect(api.playNative).toHaveBeenCalledTimes(2));
      expect(vi.mocked(api.playNative).mock.calls[1].slice(0, 2)).toEqual(["http://127.0.0.1:1/media/fresh", 46]);
    } finally {
      view.unmount();
      online.mockRestore();
      layout.mockRestore();
      vi.mocked(api.playNative).mockReset();
      useAppStore.setState({ settings });
    }
  });

  it("stops playback when a provider file has disappeared", async () => {
    usePlayerStore.setState({queue:[providerItem], currentId:providerItem.id});
    vi.mocked(api.resolveMedia).mockRejectedValueOnce({code:"not_found",message:"File unavailable",retryable:false});
    render(<Player />);
    await waitFor(() => expect(api.resolveMedia).toHaveBeenCalled());
    await waitFor(() => expect(usePlayerStore.getState().playing).toBe(false));
    expect(api.playNative).not.toHaveBeenCalled();
  });

  it.each(["Escape", "close button"])("preserves application fullscreen on %s", async (action) => {
    const setFullscreen = vi.fn().mockResolvedValue(undefined);
    const win = vi.spyOn(windowApi, "currentWindow").mockReturnValue({
      isFullscreen: async () => true, setFullscreen, onResized: async () => () => {},
    } as unknown as ReturnType<typeof windowApi.currentWindow>);
    try {
      usePlayerStore.setState({expanded:true});
      await act(async () => { render(<Player />); });
      if (action === "Escape") fireEvent.keyDown(window, { key: "Escape" });
      else fireEvent.click(screen.getByLabelText("Minimize player"));
      expect(usePlayerStore.getState().expanded).toBe(false);
      expect(setFullscreen).not.toHaveBeenCalled();
    } finally { win.mockRestore(); }
  });

  it.each(["automatic", "native"] as const)("%s starts native playback and applies its failure policy", async (engine) => {
    const settings = useAppStore.getState().settings;
    device.native = true;
    useAppStore.setState({ settings: { ...settings, playbackEngine: engine, resumePlayback: true } });
    vi.mocked(api.playNative).mockResolvedValueOnce({ reason: "failed", failure: "frame", position: 30, duration: 120 });
    try {
      render(<Player />);
      await waitFor(() => expect(api.playNative).toHaveBeenCalledWith(
        item.url, 30, expect.any(Number), expect.any(Number), expect.any(AbortSignal), expect.any(Function),
      ));
      const video = document.querySelector("video")!;
      await waitFor(() => expect(usePlaybackReport.getState().report).toContain("Native playback failed"));
      expect(usePlaybackReport.getState().report).toContain("No displayable frame");
      expect(usePlaybackReport.getState().report).not.toContain(item.url);
      expect(usePlaybackReport.getState().report).not.toContain(item.fileName);
      if (engine === "automatic") {
        await waitFor(() => expect(video.src).toBe(item.url));
        fireEvent.loadedMetadata(video);
        expect(video.currentTime).toBe(30);
        expect(usePlayerStore.getState().playing).toBe(true);
      } else {
        await waitFor(() => expect(usePlayerStore.getState().playing).toBe(false));
        expect(video).not.toHaveAttribute("src");
      }
    } finally {
      useAppStore.setState({ settings });
    }
  });

  it("updates the native buffer while paused without seeking or resuming", async () => {
    const settings = useAppStore.getState().settings;
    device.native = true;
    const layout = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(0, 0, 96, 56));
    useAppStore.setState({ settings: { ...settings, playbackEngine: "native" } });
    vi.mocked(api.playNative).mockImplementation((_url, _time, _vol, _rate, _signal, start) => {
      start("paused");
      return new Promise(() => {});
    });
    const url = "http://127.0.0.1:1/media/native";
    vi.mocked(api.validateMedia).mockResolvedValueOnce(url);
    let buffered = 15;
    vi.mocked(api.syncNative).mockImplementation(async () => ({
      waiting: false, position: 12, duration: 120, buffered, aspect: 1.5,
    }));
    const view = render(<Player />);
    try {
      await waitFor(() => expect(usePlayerStore.getState().buffered).toBe(15));
      act(() => usePlayerStore.getState().setPlaying(false));
      await waitFor(() => expect(api.syncNative).toHaveBeenLastCalledWith("paused", expect.objectContaining({ rate: 0 })));
      buffered = 35;
      await waitFor(() => expect(usePlayerStore.getState().buffered).toBe(35), { timeout: 2500 });
      expect(api.reportMediaBuffer).toHaveBeenCalledWith(url, 3, 120);
      expect(api.reportMediaBuffer).toHaveBeenCalledWith(url, 23, 120);
      expect(usePlayerStore.getState()).toMatchObject({ playing: false, currentTime: 12 });
      expect(api.syncNative).toHaveBeenLastCalledWith("paused", expect.objectContaining({ rate: 0, seek: null }));
    } finally {
      view.unmount();
      layout.mockRestore();
      vi.mocked(api.playNative).mockReset();
      vi.mocked(api.syncNative).mockReset();
      useAppStore.setState({ settings });
    }
  });

  it("starts WebM in a capable WebView in Automatic and tries native once on a decoder error", async () => {
    const settings = useAppStore.getState().settings;
    const webm = { ...item, id: "webm-probe", fileName: "clip.webm", url: item.url.replace("mp4", "webm") };
    const canPlay = vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockReturnValue("probably");
    device.native = true;
    useAppStore.setState({ settings: { ...settings, playbackEngine: "automatic", resumePlayback: false } });
    usePlayerStore.setState({ queue: [webm], currentId: webm.id });
    vi.mocked(api.validateMedia).mockResolvedValue(webm.url);
    vi.mocked(api.playNative).mockImplementation(() => new Promise(() => {}));
    const view = render(<Player />);
    try {
      const video = document.querySelector("video")!;
      await waitFor(() => expect(video.src).toBe(webm.url));
      expect(api.playNative).not.toHaveBeenCalled();
      fireEvent.loadedMetadata(video);
      video.currentTime = 18;
      fireEvent.timeUpdate(video);
      Object.defineProperty(video, "error", { configurable: true, value: { code: 4 } });
      fireEvent.error(video);
      await waitFor(() => expect(api.playNative).toHaveBeenCalledTimes(1));
      expect(vi.mocked(api.playNative).mock.calls[0].slice(0, 2)).toEqual([webm.url, 18]);
      expect(video).not.toHaveAttribute("src");
      expect(api.resolveMedia).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      canPlay.mockRestore();
      vi.mocked(api.playNative).mockReset();
      useAppStore.setState({ settings });
    }
  });

  it.each(["frame", "buffer"] as const)("only remembers a proven WebView fallback for a %s failure", async failure => {
    const settings = useAppStore.getState().settings;
    const clip = { ...item, id: "fallback-" + failure, fileName: "unusual.mov", url: item.url.replace("mp4", "mov") };
    device.native = true;
    useAppStore.setState({ settings: { ...settings, playbackEngine: "automatic", resumePlayback: false } });
    usePlayerStore.setState({ queue: [clip], currentId: clip.id });
    vi.mocked(api.validateMedia).mockResolvedValue(clip.url);
    const play = vi.mocked(api.playNative).mockResolvedValueOnce({ reason: "failed", failure, position: 0, duration: 120 })
      .mockImplementation(() => new Promise(() => {}));
    let view = render(<Player />);
    try {
      const video = document.querySelector("video")!;
      await waitFor(() => expect(video.src).toBe(clip.url));
      fireEvent.loadedMetadata(video);
      video.currentTime = 8;
      Object.defineProperties(video, {
        videoWidth: { value: 640, configurable: true },
        played: { value: { length: 1, start: () => 0, end: () => 8 }, configurable: true },
      });
      fireEvent.timeUpdate(video);
      view.unmount();
      view = render(<Player />);
      await act(async () => {});
      expect(play).toHaveBeenCalledTimes(failure === "frame" ? 1 : 2);
      if (failure === "frame") expect(document.querySelector("video")?.src).toBe(clip.url);
      view.unmount();
      useAppStore.setState({ settings: { ...settings, playbackEngine: "native" } });
      view = render(<Player />);
      await waitFor(() => expect(play).toHaveBeenCalledTimes(failure === "frame" ? 2 : 3));
    } finally {
      view.unmount();
      play.mockReset();
      useAppStore.setState({ settings });
    }
  });

  it.each([false, true])("updates the timeline without rerendering the video stage (expanded %s)", async expanded => {
    const renderStage = vi.spyOn(stage, "PlayerStage");
    usePlayerStore.setState({ expanded });
    const view = render(<Player />);
    try {
      const video = document.querySelector("video")!;
      await waitFor(() => expect(video.src).toBe(item.url));
      Object.defineProperties(video, {
        duration: { configurable: true, value: 120 },
        buffered: { configurable: true, value: { length: 1, start: () => 0, end: () => video.currentTime + 5 } },
      });
      fireEvent.loadedMetadata(video);
      renderStage.mockClear();
      const notify = vi.fn();
      const unsubscribe = usePlayerStore.subscribe(notify);
      try {
        for (let t = 1; t <= 20; ++t) {
          video.currentTime = t;
          fireEvent.timeUpdate(video);
          fireEvent.progress(video);
        }
      } finally { unsubscribe(); }
      expect(screen.getByLabelText("Seek")).toHaveValue("20");
      expect(usePlayerStore.getState()).toMatchObject({ currentTime: 20, duration: 120, buffered: 25 });
      expect(notify).toHaveBeenCalledTimes(20);
      expect(renderStage).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      renderStage.mockRestore();
    }
  });

  it("only rewrites the native video cutout when the player bar moves", async () => {
    const settings = useAppStore.getState().settings;
    device.native = true;
    const layout = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(0, 40, 96, 56));
    const style = document.documentElement.style;
    const writes = vi.spyOn(style, "setProperty");
    useAppStore.setState({ settings: { ...settings, playbackEngine: "native" } });
    vi.mocked(api.playNative).mockImplementationOnce((_url, _time, _vol, _rate, _signal, start) => {
      start("cutout");
      return new Promise(() => {});
    });
    vi.mocked(api.syncNative).mockResolvedValue({
      waiting: false, position: 20, duration: 120, buffered: 120, aspect: 1.5,
    });
    const view = render(<Player />);
    try {
      await waitFor(() => expect(style.getPropertyValue("--bar-top")).toBe("40px"));
      writes.mockClear();
      await act(async () => { fireEvent(window, new Event("resize")); });
      expect(writes.mock.calls.filter(([name]) => name.startsWith("--bar-"))).toHaveLength(0);
      layout.mockReturnValue(new DOMRect(0, 64, 96, 56));
      await act(async () => { fireEvent(window, new Event("resize")); });
      expect(style.getPropertyValue("--bar-top")).toBe("64px");
      expect(style.getPropertyValue("--bar-bottom")).toBe("120px");
      expect(api.syncNative).toHaveBeenLastCalledWith("cutout", expect.objectContaining({ rect: [0, 64, 96, 56] }));
    } finally {
      view.unmount();
      writes.mockRestore();
      layout.mockRestore();
      useAppStore.setState({ settings });
    }
    expect(style.getPropertyValue("--bar-top")).toBe("");
  });

  it("sends the initial layout promptly when the native session registers after Play", async () => {
    const settings = useAppStore.getState().settings;
    device.native = true;
    useAppStore.setState({ settings: { ...settings, playbackEngine: "automatic" } });
    const layout = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(0, 0, 96, 56));
    vi.mocked(api.playNative).mockImplementationOnce((_url, _time, _vol, _rate, _signal, start) => {
      start("startup");
      return new Promise(() => {});
    });
    const sync = vi.mocked(api.syncNative).mockResolvedValueOnce(null).mockResolvedValue({
      waiting: true, position: 0, duration: 120, buffered: 6, aspect: 1.5,
    });
    vi.useFakeTimers();
    const view = render(<Player />);
    try {
      await act(async () => {});
      expect(sync).toHaveBeenCalledTimes(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(50); });
      expect(sync).toHaveBeenCalledTimes(2);
      expect(sync).toHaveBeenLastCalledWith("startup", expect.objectContaining({ rect: [0, 0, 96, 56] }));
      expect(usePlayerStore.getState().buffered).toBe(6);
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      expect(sync).toHaveBeenCalledTimes(2);
    } finally {
      view.unmount();
      vi.useRealTimers();
      layout.mockRestore();
      useAppStore.setState({ settings });
    }
  });

  it("slows the background native bridge and stops idle polls once paused and buffered", async () => {
    const settings = useAppStore.getState().settings;
    device.native = true;
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const layout = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(0, 0, 96, 56));
    useAppStore.setState({ settings: { ...settings, playbackEngine: "native", playbackStats: false } });
    vi.mocked(api.playNative).mockImplementationOnce((_url, _time, _vol, _rate, _signal, start) => {
      start("throttle");
      return new Promise(() => {});
    });
    const sync = vi.mocked(api.syncNative).mockResolvedValue({
      waiting: false, position: 15, duration: 120, buffered: 120, aspect: 1.5,
    });
    vi.useFakeTimers();
    const view = render(<Player />);
    try {
      await act(async () => {});
      await act(async () => { await vi.advanceTimersByTimeAsync(1200); });
      expect(sync.mock.calls.length).toBeGreaterThanOrEqual(4);
      hidden.mockReturnValue(true);
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
      sync.mockClear();
      await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
      expect(sync).toHaveBeenCalledTimes(4);
      hidden.mockReturnValue(false);
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
      expect(sync).toHaveBeenCalledTimes(5);
      await act(async () => { usePlayerStore.getState().pause(); });
      sync.mockClear();
      await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
      expect(sync).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      await act(async () => { usePlayerStore.getState().seek(27); });
      expect(sync).toHaveBeenCalledWith("throttle", expect.objectContaining({ seek: 27, rate: 0 }));
    } finally {
      view.unmount();
      vi.useRealTimers();
      hidden.mockRestore();
      layout.mockRestore();
      useAppStore.setState({ settings });
    }
  });

  it("resumes from the last played position after closing while native video buffers", async () => {
    const settings = useAppStore.getState().settings;
    device.native = true;
    const layout = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(0, 0, 96, 56));
    useAppStore.setState({ settings: { ...settings, playbackEngine: "native", resumePlayback: true } });
    vi.mocked(api.playNative).mockImplementation((_url, _time, _vol, _rate, _signal, start) => {
      start("video");
      return new Promise(() => {});
    });
    vi.mocked(api.syncNative)
      .mockResolvedValueOnce({ waiting: false, position: 38, duration: 120, buffered: 48, aspect: 1.5 })
      .mockResolvedValue({ waiting: true, position: 67, duration: 120, buffered: 80, aspect: 1.5 });
    const first = render(<Player />);
    try {
      await waitFor(() => expect(usePlayerStore.getState().buffered).toBe(48));
      fireEvent(window, new Event("resize"));
      await waitFor(() => expect(usePlayerStore.getState().buffered).toBe(80));
      expect(usePlayerStore.getState().currentTime).toBe(38);
      first.unmount();
      expect(api.saveProgress).toHaveBeenCalledWith(expect.objectContaining({ position: 38 }));
      usePlayerStore.setState({ currentTime: 0, duration: 0, buffered: 0 });
      const second = render(<Player />);
      await waitFor(() => expect(api.playNative).toHaveBeenCalledTimes(2));
      expect(vi.mocked(api.playNative).mock.calls[1][1]).toBe(38);
      second.unmount();
      expect(api.saveProgress).toHaveBeenCalledTimes(1);
    } finally {
      layout.mockRestore();
      vi.mocked(api.playNative).mockReset();
      useAppStore.setState({ settings });
    }
  });

  it("keeps a confirmed native rewind on reopen, without saving the pending seek", async () => {
    const settings = useAppStore.getState().settings;
    device.native = true;
    useAppStore.setState({ settings: { ...settings, playbackEngine: "native", resumePlayback: true } });
    const layout = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(0, 0, 96, 56));
    const play = vi.mocked(api.playNative).mockImplementation((_source, _time, _volume, _speed, _signal, start) => {
      start("rewind");
      return new Promise(() => {});
    });
    let confirmed = false;
    let seeking = false;
    vi.mocked(api.syncNative).mockImplementation(async (_id, controls) => {
      if (controls.seek === 0) seeking = true;
      return { waiting: seeking && !confirmed, position: seeking ? 0 : 38, duration: 120, buffered: 44, aspect: 1.5 };
    });
    const first = render(<Player />);
    try {
      await waitFor(() => expect(usePlayerStore.getState().currentTime).toBe(38));
      act(() => usePlayerStore.getState().pause());
      await waitFor(() => expect(api.saveProgress).toHaveBeenLastCalledWith(expect.objectContaining({ position: 38 })));
      await act(async () => usePlayerStore.getState().seek(0));
      expect(seeking).toBe(true);
      expect(api.saveProgress).toHaveBeenCalledTimes(1);
      confirmed = true;
      await act(async () => { fireEvent(window, new Event("resize")); });
      first.unmount();
      expect(api.saveProgress).toHaveBeenLastCalledWith(expect.objectContaining({ position: 0 }));
      usePlayerStore.setState({ currentTime: 0, duration: 0, playing: true });
      render(<Player />);
      await waitFor(() => expect(play).toHaveBeenCalledTimes(2));
      expect(play.mock.calls[1][1]).toBe(0);
      expect(api.getProgress).toHaveBeenCalledTimes(1);
    } finally {
      layout.mockRestore();
      play.mockReset();
      vi.mocked(api.syncNative).mockReset();
      useAppStore.setState({ settings });
    }
  });

  it("ignores a queued pause event after WebView has already resumed", async () => {
    const view = render(<Player />);
    const video = view.container.querySelector("video")!;
    await waitFor(() => expect(video.src).toBe(item.url));
    fireEvent.loadedMetadata(video);
    Object.defineProperty(video, "paused", { configurable: true, value: false });
    fireEvent.pause(video);
    expect(usePlayerStore.getState().playing).toBe(true);
    Object.defineProperty(video, "paused", { value: true });
    fireEvent.pause(video);
    expect(usePlayerStore.getState().playing).toBe(false);
  });

  it("keeps a confirmed WebView rewind ahead of an older file-path resume point", async () => {
    const view = render(<Player />);
    const video = view.container.querySelector("video")!;
    await waitFor(() => expect(video.src).toBe(item.url));
    Object.defineProperty(video, "duration", { configurable: true, value: 120 });
    fireEvent.loadedMetadata(video);
    expect(video.currentTime).toBe(30);
    fireEvent.pause(video);
    Object.defineProperty(video, "seeking", { configurable: true, value: true });
    act(() => usePlayerStore.getState().seek(0));
    fireEvent(window, new Event("pawchive:save-progress"));
    expect(api.saveProgress).toHaveBeenLastCalledWith(expect.objectContaining({ position: 30 }));
    Object.defineProperty(video, "seeking", { configurable: true, value: false });
    fireEvent.seeked(video);
    view.unmount();
    // The pause write can still be in flight when the rewind is confirmed.
    await waitFor(() => expect(api.saveProgress).toHaveBeenLastCalledWith(expect.objectContaining({ position: 0 })));
    const next = render(<Player />).container.querySelector("video")!;
    await waitFor(() => expect(next.src).toBe(item.url));
    fireEvent.loadedMetadata(next);
    expect(next.currentTime).toBe(0);
    expect(api.getProgress).toHaveBeenCalledTimes(1);
  });

  it("keeps the latest position when several saves overlap a slow write", async () => {
    let complete!: () => void;
    const save = vi.mocked(api.saveProgress).mockImplementationOnce(
      () => new Promise<void>(resolve => { complete = resolve; }),
    );
    const view = render(<Player />);
    const video = view.container.querySelector("video")!;
    await waitFor(() => expect(video.src).toBe(item.url));
    fireEvent.loadedMetadata(video);
    for (const position of [32, 35, 38]) {
      video.currentTime = position;
      fireEvent(window, new Event("pawchive:save-progress"));
    }
    try {
      expect(save).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => complete());
    }
    expect(save.mock.calls.map(([progress]) => progress.position)).toEqual([32, 38]);
  });

  it("waits for video layout and falls back without saving an unrendered frame", async () => {
    const settings = useAppStore.getState().settings;
    device.native = true;
    useAppStore.setState({ settings: { ...settings, playbackEngine: "automatic", resumePlayback: true } });
    let fail!: () => void;
    vi.mocked(api.playNative).mockImplementationOnce((_url, _time, _vol, _rate, _signal, start) => {
      start("stalled");
      return new Promise(resolve => {
        fail = () => resolve({ reason: "failed", position: 60, duration: 120 });
      });
    });
    vi.mocked(api.syncNative).mockResolvedValue({
      waiting: true, position: 54, duration: 120, buffered: 90, aspect: 0,
    });
    const layout = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(0, 0, 0, 0));
    const view = render(<Player />);
    try {
      await waitFor(() => expect(api.playNative).toHaveBeenCalled());
      expect(api.syncNative).not.toHaveBeenCalled();
      layout.mockReturnValue(new DOMRect(0, 0, 96, 56));
      fireEvent(window, new Event("resize"));
      await waitFor(() => expect(usePlayerStore.getState().buffered).toBe(90));
      await act(async () => fail());
      const video = view.container.querySelector("video")!;
      await waitFor(() => expect(video.src).toBe(item.url));
      expect(api.saveProgress).not.toHaveBeenCalled();
      fireEvent.loadedMetadata(video);
      expect(video.currentTime).toBe(30);
    } finally {
      layout.mockRestore();
      view.unmount();
      useAppStore.setState({ settings });
    }
  });

  it("uses the same native session for the compact and expanded controls", async () => {
    const settings = useAppStore.getState().settings;
    device.native = true;
    const layout = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(0, 0, 96, 56));
    useAppStore.setState({ settings: { ...settings, playbackEngine: "native", playbackStats: true } });
    vi.mocked(api.playNative).mockImplementationOnce((_url, _time, _vol, _rate, _signal, start) => {
      start("session");
      return new Promise(() => {});
    });
    vi.mocked(api.syncNative).mockImplementation(async (_, controls) => ({
      pictureAvailable: true, waiting: false, position: controls.seek ?? 42, duration: 120, buffered: 80, aspect: 1.5, width: 1920, height: 1280, bitrate: 4000000, codec: "avc1",
    }));
    const view = render(<Player />);
    try {
      await waitFor(() => expect(usePlayerStore.getState().currentTime).toBe(42));
      expect(usePlayerStore.getState().buffered).toBe(80);
      expect(document.querySelector("video")).not.toHaveAttribute("src");
      fireEvent.click(screen.getByLabelText("Expand video player"));
      const stats = screen.getByLabelText("Playback statistics");
      expect(stats).toHaveTextContent("1920 × 1280");
      expect(stats).toHaveTextContent("4.00 Mbps");
      expect(stats).toHaveTextContent("38.0 s · full");
      expect(stats).toHaveTextContent("AVPlayer / H.264");
      fireEvent.click(screen.getByLabelText("Picture-in-picture"));
      await waitFor(() => expect(api.syncNative).toHaveBeenCalledWith("session", expect.objectContaining({togglePicture:true})));
      fireEvent.click(screen.getByLabelText("Minimize player"));
      act(() => usePlayerStore.getState().setPlaying(false));
      await waitFor(() => expect(api.syncNative).toHaveBeenCalledWith("session", expect.objectContaining({ rate: 0 })));
      act(() => usePlayerStore.getState().seek(64));
      await waitFor(() => expect(api.syncNative).toHaveBeenCalledWith("session", expect.objectContaining({ seek: 64 })));
      act(() => {
        usePlayerStore.getState().setVolume(0.3);
        usePlayerStore.getState().setSpeed(1.5);
        usePlayerStore.getState().setPlaying(true);
      });
      await waitFor(() => expect(api.syncNative).toHaveBeenCalledWith("session", expect.objectContaining({ rate: 1.5, volume: 0.3 })));
      expect(api.playNative).toHaveBeenCalledTimes(1);
      expect(api.saveProgress).toHaveBeenCalledWith(expect.objectContaining({ position: 42 }));
    } finally {
      layout.mockRestore();
      view.unmount();
      expect(vi.mocked(api.playNative).mock.calls[0][4].aborted).toBe(true);
      useAppStore.setState({ settings });
    }
  });

  it("restores the track and position reached during locked playback", async () => {
    device.mobile = device.native = true;
    const song = { ...item, mediaKind: "audio" as const, artwork: "https://pawchive.pw/icons/test/1" };
    const next = { ...song, id: "second", title: "Second" };
    usePlayerStore.setState({ queue: [song, next], currentId: song.id });
    useAppStore.setState({ settings: { ...useAppStore.getState().settings, playbackEngine: "native" } });
    vi.mocked(api.syncNative).mockResolvedValue(null);
    vi.mocked(api.playNative).mockImplementationOnce(async (_, _time, _vol, _rate, _signal, start) => {
      start("locked");
      return { reason: "closed", queueIndex: 1, position: 19, duration: 80, playing: true };
    }).mockImplementationOnce(() => new Promise(() => {}));
    render(<Player />);
    await waitFor(() => expect(usePlayerStore.getState().currentId).toBe("second"));
    await waitFor(() => expect(api.playNative).toHaveBeenCalledTimes(2));
    expect(usePlayerStore.getState().currentTime).toBe(19);
    expect(api.syncNative).toHaveBeenCalledWith("locked", expect.objectContaining({
      queue: expect.objectContaining({ index: 0, items: expect.arrayContaining([
        expect.objectContaining({ title: song.title, artwork: song.artwork }),
      ]) }),
    }));
  });

  it("publishes mobile now playing metadata and accepts a lock-screen pause", async () => {
    device.native = true;
    device.mobile = true;
    const song = { ...item, mediaKind: "audio" as const };
    usePlayerStore.setState({ queue: [song], currentId: song.id });
    useAppStore.setState({ settings: { ...useAppStore.getState().settings, playbackEngine: "native" } });
    vi.mocked(api.playNative).mockImplementationOnce((_, _time, _vol, _rate, _signal, start) => {
      start("lock");
      return new Promise(() => {});
    });
    vi.mocked(api.syncNative).mockResolvedValue({
      waiting: false, position: 12, duration: 90, buffered: 90, aspect: 0, remotePlaying: false,
    });
    render(<Player />);
    await waitFor(() => expect(api.syncNative).toHaveBeenCalledWith("lock", expect.objectContaining({
      title: song.title, artist: song.creatorName,
    })));
    await waitFor(() => expect(usePlayerStore.getState().playing).toBe(false));
  });

  it("keeps native audio on the artwork and advances the queue on completion", async () => {
    const settings = useAppStore.getState().settings;
    device.native = true;
    useAppStore.setState({ settings: { ...settings, playbackEngine: "native", autoplayNext: true } });
    const song = { ...item, id: "song", mediaKind: "audio" as const };
    usePlayerStore.setState({ queue: [song, item], currentId: song.id });
    let finish!: () => void;
    vi.mocked(api.playNative).mockImplementationOnce((_url, _time, _vol, _rate, _signal, start) => {
      start("audio");
      return new Promise(resolve => {
        finish = () => resolve({ reason: "ended", position: 120, duration: 120 });
      });
    }).mockImplementationOnce(() => new Promise(() => {}));
    vi.mocked(api.syncNative).mockResolvedValue({
      waiting: false, position: 60, duration: 120, buffered: 80, aspect: 0,
    });
    const view = render(<Player />);
    try {
      await waitFor(() => expect(usePlayerStore.getState().currentTime).toBe(60));
      expect(api.syncNative).toHaveBeenCalledWith("audio", expect.objectContaining({ rect: [0, 0, 0, 0] }));
      expect(document.documentElement.dataset.nativeVideo).toBeUndefined();
      await act(async () => finish());
      await waitFor(() => expect(api.playNative).toHaveBeenCalledTimes(2));
      expect(usePlayerStore.getState().currentId).toBe(item.id);
      expect(usePlayerStore.getState().playing).toBe(true);
    } finally {
      view.unmount();
      useAppStore.setState({ settings });
    }
  });

  it("reuses the same media element over 50 consecutive video selections", async () => {
    const queue = Array.from({ length: 50 }, (_, i) => ({
      ...item, id: String(i), url: item.url + i, filePath: item.filePath + i,
    }));
    vi.mocked(api.validateMedia).mockImplementation(async url => url);
    usePlayerStore.setState({ queue, currentId: queue[0].id });
    render(<Player />);
    const video = document.querySelector("video")!;
    for (const entry of queue) {
      await waitFor(() => expect(video.src).toBe(entry.url), { interval: 5 });
      expect(document.querySelectorAll("video")).toHaveLength(1);
      fireEvent.loadedMetadata(video);
      act(() => usePlayerStore.getState().next(true));
    }
    expect(usePlayerStore.getState().playing).toBe(false);
  });

  it("primes a native queue item once and reuses its registered URL on handoff", async () => {
    const settings = useAppStore.getState().settings;
    device.native = true;
    const layout = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(0, 0, 96, 56));
    useAppStore.setState({ settings: { ...settings, autoplayNext: true, cacheMedia: false, playbackEngine: "native" } });
    usePlayerStore.setState({ queue: [item, providerItem] });
    vi.mocked(api.playNative).mockImplementation((_url, _time, _vol, _rate, _signal, start) => {
      start("session");
      return new Promise(() => {});
    });
    vi.mocked(api.syncNative).mockResolvedValue({
      waiting: false, position: 45, duration: 60, buffered: 47, aspect: 1.5,
    });
    const url = "http://127.0.0.1:1234/media/primed";
    vi.mocked(api.resolveMedia).mockResolvedValueOnce({
      url, size: 4096, kind: "video", name: "share.mp4", provider: "nextcloud",
    });
    const view = render(<Player />);
    try {
      await waitFor(() => expect(usePlayerStore.getState().buffered).toBe(47));
      expect(api.resolveMedia).not.toHaveBeenCalled();
      act(() => usePlayerStore.getState().setBuffered(55));
      await waitFor(() => expect(api.resolveMedia).toHaveBeenCalledWith(
        providerItem.url, false, expect.any(AbortSignal), false, true,
      ));
      act(() => usePlayerStore.getState().next(true));
      await waitFor(() => expect(vi.mocked(api.playNative).mock.calls[1]?.[0]).toBe(url));
      expect(api.resolveMedia).toHaveBeenCalledTimes(1);
    } finally {
      view.unmount();
      layout.mockRestore();
      vi.mocked(api.playNative).mockReset();
      useAppStore.setState({ settings });
    }
  });

  it("stages the next native audio decoder when local playback has no buffer estimate", async () => {
    device.native = true;
    device.mobile = true;
    const song = { ...item, mediaKind: "audio" as const };
    const next = { ...localItem, mediaKind: "audio" as const, offlineOnly: true };
    usePlayerStore.setState({ queue: [song, next], currentId: song.id });
    useAppStore.setState({ settings: { ...useAppStore.getState().settings, playbackEngine: "native", autoplayNext: true } });
    const url = "http://127.0.0.1:1/media/ready";
    vi.mocked(api.localMediaUrl).mockResolvedValue(url);
    vi.mocked(api.playNative).mockImplementationOnce((_url, _time, _vol, _rate, _signal, start) => {
      start("staging");
      return new Promise(() => {});
    });
    vi.mocked(api.syncNative).mockResolvedValue({ waiting: false, position: 45, duration: 60, buffered: 45, aspect: 0 });
    const view = render(<Player />);
    try {
      await waitFor(() => expect(api.syncNative).toHaveBeenCalledWith("staging", expect.objectContaining({ nextAudio: url })));
      expect(api.playNative).toHaveBeenCalledTimes(1);
      expect(usePlayerStore.getState().currentId).toBe(song.id);
    } finally {
      view.unmount();
      vi.mocked(api.localMediaUrl).mockReset();
    }
  });

  it("prepares the next downloaded track before the current one finishes", async () => {
    const settings = useAppStore.getState().settings;
    useAppStore.setState({ settings: { ...settings, autoplayNext: true } });
    usePlayerStore.setState({ queue: [item, { ...localItem, offlineOnly: true }] });
    vi.mocked(api.localMediaUrl).mockResolvedValue("http://127.0.0.1:1234/media/next-local");
    const view = render(<Player />);
    try {
      const video = document.querySelector("video")!;
      await waitFor(() => expect(video.src).toBe(item.url));
      Object.defineProperties(video, {
        duration: { value: 60 }, paused: { value: false, configurable: true },
        buffered: { value: { length: 1, start: () => 0, end: () => 60 } },
      });
      video.currentTime = 53;
      fireEvent.timeUpdate(video);
      expect(api.localMediaUrl).toHaveBeenCalledWith(localItem.localPath);
      expect(video.src).toBe(item.url);
      act(() => usePlayerStore.getState().next(true));
      await waitFor(() => expect(video.src).toContain("/next-local"));
      expect(api.resolveMedia).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      vi.mocked(api.localMediaUrl).mockReset();
      useAppStore.setState({ settings });
    }
  });

  it("warms the next provider only with enough contiguous playback ahead", async () => {
    const settings = useAppStore.getState().settings;
    useAppStore.setState({ settings: { ...settings, autoplayNext: true } });
    try {
      usePlayerStore.setState({ queue: [item, providerItem] });
      render(<Player />);
      const video = document.querySelector("video")!;
      await waitFor(() => expect(video.src).toBe(item.url));
      let end = 47;
      Object.defineProperties(video, {
        duration: { value: 60 }, paused: { value: false, configurable: true },
        buffered: { value: { length: 1, start: () => 0, end: () => end } },
      });
      video.currentTime = 45;
      fireEvent.timeUpdate(video);
      expect(api.getMediaSize).not.toHaveBeenCalled();
      end = 55;
      fireEvent.timeUpdate(video);
      fireEvent.timeUpdate(video);
      expect(api.getMediaSize).toHaveBeenCalledTimes(1);
      expect(api.getMediaSize).toHaveBeenCalledWith(providerItem.url, expect.any(AbortSignal));
      Object.defineProperty(video, "paused", { value: true });
      fireEvent.pause(video);
      expect(vi.mocked(api.getMediaSize).mock.calls[0][1]?.aborted).toBe(true);
    } finally {
      useAppStore.setState({ settings });
    }
  });

  it("hands off a fully buffered WebView stream to the primed cloud item without resolving twice", async () => {
    const settings = useAppStore.getState().settings;
    const url = "http://127.0.0.1:1234/media/primed-web";
    useAppStore.setState({ settings: { ...settings, playbackEngine: "webView", autoplayNext: true, cacheMedia: false } });
    usePlayerStore.setState({ queue: [item, providerItem] });
    vi.mocked(api.resolveMedia).mockResolvedValueOnce({
      url, size: 4096, kind: "video", name: "share.mp4", provider: "nextcloud",
    });
    const view = render(<Player />);
    try {
      const video = document.querySelector("video")!;
      await waitFor(() => expect(video.src).toBe(item.url));
      Object.defineProperties(video, {
        duration: { value: 60 }, paused: { value: false, configurable: true },
        buffered: { value: { length: 1, start: () => 0, end: () => 60 } },
      });
      video.currentTime = 30;
      fireEvent.timeUpdate(video);
      expect(api.resolveMedia).not.toHaveBeenCalled();
      video.currentTime = 48;
      fireEvent.timeUpdate(video);
      fireEvent.timeUpdate(video);
      await waitFor(() => expect(api.resolveMedia).toHaveBeenCalledWith(
        providerItem.url, false, expect.any(AbortSignal), false, true,
      ));
      expect(api.getMediaSize).not.toHaveBeenCalled();
      act(() => usePlayerStore.getState().next(true));
      await waitFor(() => expect(video.src).toBe(url));
      expect(api.resolveMedia).toHaveBeenCalledTimes(1);
    } finally {
      view.unmount();
      vi.mocked(api.resolveMedia).mockReset();
      useAppStore.setState({ settings });
    }
  });

  it("continues buffering the current source when paused", async () => {
    render(<Player />);
    const video = document.querySelector("video")!;
    await waitFor(() => expect(video.src).toBe(item.url));
    expect(video.preload).toBe("auto");
    act(() => usePlayerStore.getState().setPlaying(false));
    expect(video.preload).toBe("auto");
    expect(video.src).toBe(item.url);
    expect(usePlayerStore.getState().playing).toBe(false);
  });

  it("reports playback duration when metadata arrives or speed changes within a buffer band", async () => {
    const url = "http://127.0.0.1:1/media/adaptive";
    vi.mocked(api.validateMedia).mockResolvedValueOnce(url);
    render(<Player />);
    const video = document.querySelector("video")!;
    await waitFor(() => expect(video.src).toBe(url));
    fireEvent.progress(video);
    Object.defineProperty(video, "duration", { configurable: true, value: 600 });
    fireEvent.durationChange(video);
    expect(api.reportMediaBuffer).toHaveBeenLastCalledWith(url, 0, 600);
    video.playbackRate = 2;
    fireEvent.rateChange(video);
    expect(api.reportMediaBuffer).toHaveBeenLastCalledWith(url, 0, 300);
    const calls = vi.mocked(api.reportMediaBuffer).mock.calls.length;
    fireEvent.progress(video);
    expect(api.reportMediaBuffer).toHaveBeenCalledTimes(calls);
  });

  it("does not redownload a completed video to fill the cache", async () => {
    const settings = useAppStore.getState().settings;
    useAppStore.setState({ settings: { ...settings, cacheMedia: true } });
    try {
      vi.mocked(api.resolveMedia).mockResolvedValueOnce({
        url: "http://127.0.0.1:1/media/cache", name: "clip.mp4", size: 10, kind: "video", provider: "pawchive",
      });
      render(<Player />);
      const video = document.querySelector("video")!;
      await waitFor(() => expect(video.getAttribute("src")).toBeTruthy());
      fireEvent.loadedMetadata(video);
      Object.defineProperty(video, "buffered", { configurable: true, value: {
        length: 2, start: (i: number) => i ? 90 : 0, end: (i: number) => i ? 120 : 9,
      } });
      video.currentTime = 5;
      Object.defineProperty(video, "paused", { configurable: true, value: false });
      fireEvent.progress(video);
      expect(api.reportMediaBuffer).toHaveBeenCalledWith(video.src, 4);
      expect(usePlayerStore.getState().buffered).toBe(9);
      fireEvent.ended(video);
      expect(api.cacheMedia).not.toHaveBeenCalled();
      expect(video.src).toContain("/media/cache");
    } finally {
      act(() => useAppStore.setState({ settings }));
    }
  });

  it("falls back to validated direct playback when cache streaming fails", async () => {
    const settings = useAppStore.getState().settings;
    useAppStore.setState({ settings: { ...settings, cacheMedia: true } });
    try {
      const url = "http://127.0.0.1:1/media/failed";
      vi.mocked(api.resolveMedia).mockResolvedValueOnce({
        url, name: "clip.mp4", size: 10, kind: "video", provider: "pawchive",
      });
      render(<Player />);
      const video = document.querySelector("video")!;
      await waitFor(() => expect(video.src).toBe(url));
      fireEvent.error(video);
      await waitFor(() => expect(video.src).toBe(item.url));
      expect(api.validateMedia).toHaveBeenCalledWith(item.url);
      fireEvent.error(video);
      expect(api.resolveMedia).toHaveBeenCalledTimes(1);
    } finally {
      act(() => useAppStore.setState({ settings }));
    }
  });

  it("skips the plaintext cache lookup for Proton playback", async () => {
    const settings = useAppStore.getState().settings;
    useAppStore.setState({ settings: { ...settings, cacheMedia: true } });
    try {
      const url = "https://drive.proton.me/urls/token?pawchive_node=vol~one#pass";
      const source = "http://127.0.0.1:1/media/start";
      vi.mocked(api.resolveMedia).mockResolvedValueOnce({
        url: source, name: "clip.mp4", size: 10, kind: "video", provider: "proton",
      });
      usePlayerStore.setState({ queue: [{ ...item, url, filePath: url }] });
      render(<Player />);
      await waitFor(() => expect(document.querySelector("video")?.src).toBe(source));
      expect(api.getCachedMediaUrl).not.toHaveBeenCalled();
    } finally {
      act(() => useAppStore.setState({ settings }));
    }
  });

  it("keeps the external VLC action off desktop", async () => {
    usePlayerStore.setState({ expanded: true });
    render(<Player />);
    await waitFor(() => expect(document.querySelector("video")?.src).toBe(item.url));
    expect(screen.queryByRole("button", { name: "Open in VLC" })).toBeNull();
  });

  it("keeps VLC out of normal controls and network errors", async () => {
    device.mobile = true;
    const url = "http://127.0.0.1:1/media/leased";
    vi.mocked(api.localMediaUrl).mockResolvedValue(url);
    usePlayerStore.setState({ queue: [localItem], currentId: localItem.id, expanded: true });
    render(<Player />);
    const video = document.querySelector("video")!;
    await waitFor(() => expect(video.src).toBe(url));
    expect(screen.queryByRole("button", { name: "Open in VLC" })).toBeNull();
    Object.defineProperty(video, "error", { configurable: true, value: { code: 2 } });
    fireEvent.error(video);
    await waitFor(() => expect(api.localMediaUrl).toHaveBeenCalledTimes(2));
    fireEvent.error(video);
    await screen.findByRole("button", { name: "Retry" });
    expect(screen.queryByRole("button", { name: "Open in VLC" })).toBeNull();
  });

  it("offers VLC without loading an MKV when iOS reports no Matroska support", async () => {
    device.mobile = device.ios = true;
    const mkv = { ...item, fileName: "clip.MKV", url: item.url.replace(".mp4", ".mkv") };
    vi.mocked(api.validateMedia).mockResolvedValueOnce(mkv.url);
    usePlayerStore.setState({ queue: [mkv], expanded: true });
    render(<Player />);
    const button = await screen.findByRole("button", { name: "Open in VLC" });
    expect(document.querySelector("video")?.getAttribute("src")).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(api.openInVlc).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(api.openInVlc).toHaveBeenCalledWith(mkv.url, null, false);
  });

  it("lets iOS try MKV files when the player reports support", async () => {
    device.mobile = device.ios = true;
    const canPlay = vi.spyOn(HTMLMediaElement.prototype, "canPlayType")
      .mockImplementation(type => type === "video/matroska" ? "maybe" : "");
    try {
      usePlayerStore.setState({ queue: [{ ...item, fileName: "clip.mkv" }], expanded: true });
      render(<Player />);
      await waitFor(() => expect(document.querySelector("video")?.src).toBe(item.url));
      expect(screen.queryByRole("button", { name: "Open in VLC" })).toBeNull();
    } finally {
      canPlay.mockRestore();
    }
  });

  it("hands a downloaded file to VLC only after a decode error", async () => {
    device.mobile = true;
    const url = "http://127.0.0.1:1/media/leased";
    vi.mocked(api.localMediaUrl).mockResolvedValueOnce(url);
    usePlayerStore.setState({ queue: [localItem], currentId: localItem.id, expanded: true });
    render(<Player />);
    const video = document.querySelector("video")!;
    await waitFor(() => expect(video.src).toBe(url));
    Object.defineProperty(video, "error", { configurable: true, value: { code: 3 } });
    fireEvent.error(video);
    fireEvent.click(await screen.findByRole("button", { name: "Open in VLC" }));
    expect(api.localMediaUrl).toHaveBeenCalledTimes(1);
    expect(api.openInVlc).toHaveBeenCalledWith(url, localItem.localPath, false);
    expect(usePlayerStore.getState().playing).toBe(false);
  });

  it("keeps the current loopback file leased while paused and releases it on close", async () => {
    const url = "http://127.0.0.1:1/media/leased";
    vi.mocked(api.localMediaUrl).mockResolvedValueOnce(url);
    usePlayerStore.setState({ queue: [localItem], currentId: localItem.id });
    const view = render(<Player />);
    await waitFor(() => expect(api.setActiveMedia).toHaveBeenCalledWith([url]));
    act(() => usePlayerStore.getState().setPlaying(false));
    expect(api.setActiveMedia).toHaveBeenLastCalledWith([url]);
    view.unmount();
    await waitFor(() => expect(api.setActiveMedia).toHaveBeenLastCalledWith([]));
  });

  it("saves progress before navigating to another page", async () => {
    render(<Player />);
    const video = document.querySelector("video") as HTMLVideoElement;
    await waitFor(() => expect(video.src).toBe(item.url));
    Object.defineProperty(video, "currentTime", {
      configurable: true,
      value: 42,
    });
    Object.defineProperty(video, "duration", {
      configurable: true,
      value: 120,
    });
    fireEvent.loadedMetadata(video);
    window.dispatchEvent(new Event("pawchive:save-progress"));
    await waitFor(() =>
      expect(api.saveProgress).toHaveBeenCalledWith(
        expect.objectContaining({
          filePath: "aa/bb/clip.mp4",
          position: 42,
          duration: 120,
        }),
      ),
    );
  });

  it("returns to Play after autoplay permission is denied", async () => {
    vi.mocked(HTMLMediaElement.prototype.play).mockRejectedValueOnce(
      new DOMException("User gesture required", "NotAllowedError"),
    );
    render(<Player />);
    await waitFor(() => expect(usePlayerStore.getState().playing).toBe(false));
    expect(screen.getByLabelText("Play")).toBeInTheDocument();
  });

  it("forces playback when the media element is paused but the UI says playing", async () => {
    render(<Player />);
    await waitFor(() => expect(document.querySelector("video")?.src).toBe(item.url));
    const video = document.querySelector("video") as HTMLVideoElement;
    expect(video).not.toBeNull();
    Object.defineProperty(video, "paused", {
      configurable: true,
      value: true,
    });
    const play = vi.spyOn(video, "play").mockResolvedValue(undefined);
    fireEvent.click(screen.getByLabelText("Pause"));
    expect(play).toHaveBeenCalled();
  });

  it.each([false, true])(
    "toggles mute with M when expanded is %s",
    async (expanded) => {
      usePlayerStore.setState({ expanded });
      render(<Player />);
      await waitFor(() => expect(document.querySelector("video")?.src).toBe(item.url));

      fireEvent.keyDown(window, { key: "m" });
      expect(usePlayerStore.getState().muted).toBe(true);

      fireEvent.keyDown(window, { key: "m" });
      expect(usePlayerStore.getState().muted).toBe(false);
    },
  );

  it.each([false, true])(
    "pauses with K when expanded is %s",
    async (expanded) => {
      usePlayerStore.setState({ expanded });
      render(<Player />);
      await waitFor(() => expect(document.querySelector("video")?.src).toBe(item.url));
      const video = document.querySelector("video") as HTMLVideoElement;
      Object.defineProperty(video, "paused", {
        configurable: true,
        value: false,
      });

      fireEvent.keyDown(window, { key: "k" });
      expect(usePlayerStore.getState().playing).toBe(false);
    },
  );

  it.each([false, true])(
    "pauses with Space when expanded is %s",
    async (expanded) => {
      usePlayerStore.setState({ expanded });
      render(<Player />);
      await waitFor(() => expect(document.querySelector("video")?.src).toBe(item.url));
      const video = document.querySelector("video") as HTMLVideoElement;
      Object.defineProperty(video, "paused", {
        configurable: true,
        value: false,
      });

      fireEvent.keyDown(window, { key: " " });
      expect(usePlayerStore.getState().playing).toBe(false);
    },
  );

  it("leaves Space available to focused buttons", async () => {
    render(<Player />);
    const video = document.querySelector("video") as HTMLVideoElement;
    await waitFor(() => expect(video.src).toBe(item.url));
    Object.defineProperty(video, "paused", { configurable: true, value: false });
    const button = screen.getByLabelText("Pause");
    button.focus();
    expect(fireEvent.keyDown(button, { key: " " })).toBe(true);
    expect(usePlayerStore.getState().playing).toBe(true);
  });

  it("expands the player with F when minimized", async () => {
    render(<Player />);
    await waitFor(() => expect(document.querySelector("video")?.src).toBe(item.url));

    fireEvent.keyDown(window, { key: "f" });
    expect(usePlayerStore.getState().expanded).toBe(true);
  });

  it("minimizes the player with F when expanded", async () => {
    usePlayerStore.setState({ expanded: true });
    render(<Player />);
    await waitFor(() => expect(document.querySelector("video")?.src).toBe(item.url));

    fireEvent.keyDown(window, { key: "f" });
    expect(usePlayerStore.getState().expanded).toBe(false);
  });

  it("ignores playback keys while typing", async () => {
    render(<Player />);
    await waitFor(() => expect(document.querySelector("video")?.src).toBe(item.url));
    const input = document.createElement("input");
    document.body.appendChild(input);
    input.focus();

    fireEvent.keyDown(input, { key: "m" });
    fireEvent.keyDown(input, { key: "k" });
    fireEvent.keyDown(input, { key: " " });

    expect(usePlayerStore.getState().muted).toBe(false);
    expect(usePlayerStore.getState().playing).toBe(true);
    input.remove();
  });

  it("ignores WebKit network stalls while paused or still able to play", async () => {
    render(<Player />);
    const video = document.querySelector("video")!;
    await waitFor(() => expect(video.src).toBe(item.url));
    fireEvent.loadedMetadata(video);
    Object.defineProperty(video, "readyState", { configurable: true, value: 4 });
    fireEvent.stalled(video);
    expect(screen.queryByLabelText("Buffering")).toBeNull();
    Object.defineProperty(video, "readyState", { configurable: true, value: 2 });
    fireEvent.waiting(video);
    expect(screen.getByLabelText("Buffering")).toBeVisible();
    act(() => usePlayerStore.getState().setPlaying(false));
    fireEvent.stalled(video);
    expect(screen.queryByLabelText("Buffering")).toBeNull();
  });

  it("shows the buffering animation beside the media time", async () => {
    usePlayerStore.setState({ expanded: true });
    render(<Player />);
    const spinner = await screen.findByRole("status", { name: "Buffering" });
    const time = screen.getByText(/0:00 \/ 0:00/);
    expect(time.parentElement).toContainElement(spinner);
    expect(
      time.compareDocumentPosition(spinner) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("opens the original post from the compact player title", async () => {
    window.location.hash = "#/home";
    render(<Player />);
    await waitFor(() => expect(document.querySelector("video")?.src).toBe(item.url));
    fireEvent.click(screen.getByTitle("Open original post"));
    expect(window.location.hash).toBe("#/post/patreon/1/2");
  });

  it("minimizes the player and opens the post from the expanded title", async () => {
    window.location.hash = "#/home";
    usePlayerStore.setState({ expanded: true });
    render(<Player />);
    await waitFor(() => expect(document.querySelector("video")?.src).toBe(item.url));
    fireEvent.click(screen.getByTitle("Open original post"));
    expect(window.location.hash).toBe("#/post/patreon/1/2");
    expect(usePlayerStore.getState().expanded).toBe(false);
  });

  it("expands the player when the compact thumbnail is clicked", async () => {
    render(<Player />);
    await waitFor(() => expect(document.querySelector("video")?.src).toBe(item.url));
    const video = document.querySelector("video") as HTMLVideoElement;
    expect(video).not.toBeNull();
    fireEvent.click(video);
    expect(usePlayerStore.getState().expanded).toBe(true);
  });

  it.each(["video", "audio"] as const)("minimizes mobile %s with a downward swipe and keeps the decoder", async mediaKind => {
    device.mobile = true;
    usePlayerStore.setState({ expanded: true, queue: [{ ...item, mediaKind }] });
    render(<Player />);
    const video = document.querySelector("video")!;
    await waitFor(() => expect(video.src).toBe(item.url));
    const surface = screen.getByLabelText("Toggle player controls");
    vi.spyOn(surface, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 400, 800));
    fireEvent.touchStart(surface, { touches: [{ clientX: 184, clientY: 120 }] });
    fireEvent.touchMove(surface, { touches: [{ clientX: 188, clientY: 300 }] });
    expect(surface.closest<HTMLElement>("[data-player]")!.style.getPropertyValue("--player-drag")).toBe("");
    fireEvent.touchEnd(surface, { changedTouches: [{ clientX: 188, clientY: 300 }] });
    expect(usePlayerStore.getState().expanded).toBe(false);
    expect(usePlayerStore.getState().playing).toBe(true);
    expect(document.querySelector("video")).toBe(video);
    expect(video.src).toBe(item.url);
  });

  it("allows rotation only during expanded mobile video, including queue changes", async () => {
    device.mobile = true;
    render(<Player />);
    await waitFor(() => expect(document.querySelector("video")?.src).toBe(item.url));
    expect(api.setMediaRotation).not.toHaveBeenCalled();
    act(() => usePlayerStore.setState({ expanded: true }));
    expect(api.setMediaRotation).toHaveBeenLastCalledWith(true);
    act(() => usePlayerStore.setState({ queue: [{ ...item, mediaKind: "audio" }] }));
    expect(api.setMediaRotation).toHaveBeenLastCalledWith(false);
    act(() => usePlayerStore.setState({ queue: [item] }));
    act(() => usePlayerStore.setState({ expanded: false }));
    expect(vi.mocked(api.setMediaRotation).mock.calls).toEqual([[true], [false], [true], [false]]);
  });

  it("keeps mobile playback controls accessible without a lock button", async () => {
    device.mobile = true;
    usePlayerStore.setState({ expanded: true });
    render(<Player />);
    await waitFor(() => expect(document.querySelector("video")?.src).toBe(item.url));
    expect(screen.queryByLabelText("Lock controls")).toBeNull();
    expect(screen.queryByLabelText("Unlock controls")).toBeNull();
    expect(screen.getByLabelText("Toggle player controls")).toBeInTheDocument();
    expect(screen.getByLabelText("Pause")).toBeInTheDocument();
    expect(usePlayerStore.getState().playing).toBe(true);
  });

  it("hides and restores the player ui when the media is pressed", async () => {
    usePlayerStore.setState({ expanded: true });
    render(<Player />);
    await waitFor(() => expect(document.querySelector("video")?.src).toBe(item.url));

    const toggle = screen.getByLabelText("Toggle player controls");
    expect(screen.getByTitle("Open original post")).toBeTruthy();

    fireEvent.click(toggle);
    expect(screen.queryByTitle("Open original post")).toBeNull();

    fireEvent.click(toggle);
    expect(screen.getByTitle("Open original post")).toBeTruthy();
  });

  const signed = {
    ...item, url: "https://t1.pawchive.pw/v/hash/master.m3u8?e=1&s=old",
    downloadUrl: "https://t1.pawchive.pw/d/hash/clip.mp4?e=1&s=old",
  };
  const renewed = {
    url: signed.url.replace("old", "new"),
    downloadUrl: signed.downloadUrl.replace("old", "new"),
    path: item.filePath, kind: item.mediaKind, provider: "pawchive",
    name: item.fileName, ext: "mp4", thumbnailUrl: null, previewOnly: false,
  } as const;
  function setupSigned(otherDownload = renewed.downloadUrl) {
    usePlayerStore.setState({ queue: [signed], currentId: signed.id });
    vi.mocked(api.validateMedia).mockImplementation(async url => url);
    vi.mocked(api.getPost).mockResolvedValueOnce({
      post: {
        id: item.postId, user: item.creatorId, service: item.service, title: item.title,
        content: "", embed: null, shared_file: false, added: null, published: null,
        edited: null, file: null, attachments: [],
      },
      creator: null, next: null, prev: null,
      attachments: [{ ...renewed, path: "/other.mp4", url: item.url, downloadUrl: otherDownload }, renewed],
    });
  }

  it("renews restored playback before opening it and keeps fresh links out of storage", async () => {
    setupSigned();
    await usePlayerStore.persist.rehydrate();
    render(<Player />);
    await waitFor(() => expect(api.validateMedia).toHaveBeenCalledWith(renewed.url));
    expect(api.validateMedia).toHaveBeenCalledTimes(1);
    expect(api.getPost).toHaveBeenCalledWith(expect.objectContaining({ refresh: true, postId: item.postId }));
    expect(document.querySelector("video")?.src).toBe(renewed.url);
    expect(window.localStorage.getItem("pawchive-player")).not.toContain("&s=");
  });

  it("refreshes an expired archive source when the local copy is gone", async () => {
    setupSigned();
    vi.mocked(api.localMediaUrl).mockRejectedValueOnce(new Error("missing"));
    const expired = { ...signed, url: signed.url.replace("e=1", "e=1600000000"), localPath: "/gone.mp4" };
    usePlayerStore.setState({ queue: [expired] });
    render(<Player />);
    await waitFor(() => expect(api.validateMedia).toHaveBeenCalledWith(renewed.url));
    expect(api.validateMedia).not.toHaveBeenCalledWith(expired.url);
  });

  it("does not renew an offline-only queue entry when the local copy is gone", async () => {
    vi.mocked(api.localMediaUrl).mockRejectedValueOnce(new Error("missing"));
    usePlayerStore.setState({ queue: [{ ...signed, localPath: "/gone.mp4", offlineOnly: true }] });
    await usePlayerStore.persist.rehydrate();
    usePlayerStore.getState().play();
    render(<Player />);
    await waitFor(() => expect(api.localMediaUrl).toHaveBeenCalled());
    expect(api.getPost).not.toHaveBeenCalled();
    expect(api.validateMedia).not.toHaveBeenCalled();
    expect(usePlayerStore.getState().playing).toBe(false);
  });

  it.each(["download", "playlist"])("matches a restored %s by its original archive download path", async kind => {
    setupSigned(item.url);
    const original = signed.downloadUrl.replace("t1.", "t2.");
    const copy = kind === "download"
      ? { filePath: "/Downloads/clip.mp4", localPath: "/Downloads/clip.mp4" }
      : { filePath: original };
    if (kind === "download") vi.mocked(api.localMediaUrl).mockRejectedValueOnce(new Error("missing"));
    usePlayerStore.setState({ queue: [{ ...signed, ...copy, url: original, downloadUrl: null }] });
    await usePlayerStore.persist.rehydrate();
    render(<Player />);
    await waitFor(() => expect(api.validateMedia).toHaveBeenCalledWith(renewed.url));
    expect(document.querySelector("video")?.src).toBe(renewed.url);
  });

  it("does not guess which attachment to play when an old download path is ambiguous", async () => {
    setupSigned();
    usePlayerStore.setState({ queue: [{ ...signed, url: signed.downloadUrl, filePath: signed.downloadUrl }] });
    await usePlayerStore.persist.rehydrate();
    usePlayerStore.getState().play();
    render(<Player />);
    await waitFor(() => expect(usePlayerStore.getState().playing).toBe(false));
    expect(api.getPost).toHaveBeenCalledTimes(1);
    expect(api.validateMedia).not.toHaveBeenCalled();
  });

  it("uses the renewed download link when a signed video needs transcoding", async () => {
    const settings = useAppStore.getState().settings;
    useAppStore.setState({ settings: { ...settings, transcodeMedia: true } });
    setupSigned();
    usePlayerStore.setState({ queue: [{ ...signed, url: signed.url.replace("e=1", "e=1600000000") }] });
    vi.mocked(api.transcodeMedia).mockResolvedValue("http://127.0.0.1:1/media/converted");
    const view = render(<Player />);
    try {
      const video = document.querySelector("video")!;
      await waitFor(() => expect(video.src).toBe(renewed.url));
      Object.defineProperty(video, "error", { configurable: true, value: { code: 4 } });
      fireEvent.error(video);
      await waitFor(() => expect(video.src).toBe(renewed.downloadUrl));
      fireEvent.error(video);
      await waitFor(() => expect(api.transcodeMedia).toHaveBeenCalled());
      expect(api.transcodeMedia).toHaveBeenCalledWith(renewed.downloadUrl, expect.any(String));
    } finally {
      view.unmount();
      useAppStore.setState({ settings });
    }
  });

  it("replaces an expired queue link before opening it", async () => {
    setupSigned();
    const expired = { ...signed, url: signed.url.replace("e=1", "e=1600000000") };
    usePlayerStore.setState({ queue: [expired] });
    render(<Player />);
    await waitFor(() => expect(document.querySelector("video")?.src).toBe(renewed.url));
    expect(api.validateMedia).not.toHaveBeenCalledWith(expired.url);
  });

  it("never substitutes another attachment for a missing signed file", async () => {
    setupSigned();
    const missing = { ...signed, filePath: "/gone.mp4", url: signed.url.replace("e=1", "e=1600000000") };
    usePlayerStore.setState({ queue: [missing] });
    render(<Player />);
    await waitFor(() => expect(usePlayerStore.getState().playing).toBe(false));
    expect(api.validateMedia).not.toHaveBeenCalled();
  });

  it("renews a paused signed stream once and keeps its fresh download fallback", async () => {
    setupSigned();
    usePlayerStore.setState({ playing: false });
    render(<Player />);
    const video = document.querySelector("video")!;
    await waitFor(() => expect(video.src).toBe(signed.url));
    fireEvent.loadedMetadata(video);
    video.currentTime = 4;
    Object.defineProperty(video, "error", { configurable: true, value: { code: 2 } });
    fireEvent.error(video);
    await waitFor(() => expect(video.src).toBe(renewed.url));
    expect(api.getPost).toHaveBeenCalledWith(expect.objectContaining({ refresh: true, postId: "2" }));
    video.currentTime = 0;
    fireEvent.loadedMetadata(video);
    expect(video.currentTime).toBe(4);
    expect(usePlayerStore.getState().playing).toBe(false);
    fireEvent.error(video);
    await waitFor(() => expect(video.src).toBe(renewed.downloadUrl));
    video.currentTime = 0;
    fireEvent.loadedMetadata(video);
    expect(video.currentTime).toBe(4);
    expect(api.getPost).toHaveBeenCalledTimes(1);
    expect(usePlayerStore.getState().playing).toBe(false);
  });

  it.each(["automatic", "native"] as const)("renews signed playlists in %s mode at the confirmed position", async playbackEngine => {
    const settings = useAppStore.getState().settings;
    device.native = true;
    useAppStore.setState({ settings: { ...settings, playbackEngine } });
    usePlaybackReport.setState({ report: null });
    setupSigned();
    usePlayerStore.setState({ currentTime: 52 });
    vi.mocked(api.playNative)
      .mockResolvedValueOnce({ reason: "failed", failure: "buffer", position: 91, duration: 120 })
      .mockImplementationOnce(() => new Promise(() => {}));
    try {
      render(<Player />);
      await waitFor(() => expect(api.playNative).toHaveBeenCalledTimes(2));
      expect(vi.mocked(api.playNative).mock.calls[1].slice(0, 2)).toEqual([renewed.url, 52]);
      expect(api.getPost).toHaveBeenCalledTimes(1);
      expect(usePlayerStore.getState().queue[0].url).toBe(signed.url);
      expect(usePlaybackReport.getState().report).toBeNull();
    } finally {
      useAppStore.setState({ settings });
    }
  });

  it("falls back to the direct download when HLS playback is unsupported", async () => {
    const hlsItem: QueueItem = {
      ...item,
      id: "patreon:1:2:/d/hash/clip.mp4",
      url: "https://t1.pawchive.pw/v/hash/master.m3u8?e=1&s=abc",
      downloadUrl: "https://t1.pawchive.pw/d/hash/clip.mp4?e=1&s=xyz",
      filePath: "/d/hash/clip.mp4",
    };
    usePlayerStore.setState({ queue: [hlsItem], currentId: hlsItem.id });
    vi.mocked(api.validateMedia).mockResolvedValue(hlsItem.url);

    render(<Player />);
    const video = document.querySelector("video") as HTMLVideoElement;
    await waitFor(() => expect(video.src).toBe(hlsItem.url));

    fireEvent.loadedMetadata(video);
    video.currentTime = 52;
    fireEvent.error(video);

    await waitFor(() => expect(video.src).toBe(hlsItem.downloadUrl));
    video.currentTime = 0;
    fireEvent.loadedMetadata(video);
    expect(video.currentTime).toBe(52);
  });

  it("keeps keyboard skipping without adding skip buttons or custom PiP", async () => {
    const original = useAppStore.getState().settings;
    const view = render(<Player />);
    try {
      const video = document.querySelector("video") as HTMLVideoElement;
      await waitFor(() => expect(video.src).toBe(item.url));
      fireEvent.loadedMetadata(video);
      fireEvent.loadedData(video);
      act(() => usePlayerStore.setState({ currentTime: 5, duration: 40 }));
      expect(screen.queryByLabelText(/^Skip (back|forward)/)).toBeNull();
      fireEvent.click(screen.getByLabelText("Expand player"));
      act(() => useAppStore.setState({ settings: { ...original, skipSeconds: 30 } }));
      fireEvent.keyDown(window, { key: "ArrowRight" });
      expect(video.currentTime).toBe(35);
      fireEvent.keyDown(window, { key: "ArrowLeft" });
      expect(video.currentTime).toBe(5);
      expect(screen.queryByLabelText(/^Skip (back|forward)/)).toBeNull();
      expect(screen.queryByLabelText("Picture-in-picture")).toBeNull();
      expect(document.querySelector("video")).toBe(video);
    } finally {
      view.unmount();
      useAppStore.setState({ settings: original });
    }
  });

  it("shows the playing video instead of the artwork in the mini player", async () => {
    const artworkItem: QueueItem = {
      ...item,
      artwork: "https://img.pawchive.pw/thumbnail/data/aa/bb/cover.jpg",
    };
    usePlayerStore.setState({ queue: [artworkItem], currentId: artworkItem.id });
    vi.mocked(api.validateMedia).mockResolvedValue(artworkItem.url);

    render(<Player />);
    const video = document.querySelector("video") as HTMLVideoElement;
    const stage = video.parentElement as HTMLElement;
    expect(stage.querySelector("img")).not.toBeNull();

    await waitFor(() => expect(video.src).toBe(artworkItem.url));
    fireEvent.loadedData(video);
    expect(stage.querySelector("img")).toBeNull();
  });

  it("retries direct media through the loopback proxy after a network error", async () => {
    vi.stubGlobal("MediaError", {
      MEDIA_ERR_SRC_NOT_SUPPORTED: 4,
      MEDIA_ERR_DECODE: 3,
      MEDIA_ERR_NETWORK: 2,
    });
    try {
      const proxied = "http://127.0.0.1:1/media/proxy";
      vi.mocked(api.resolveMedia).mockResolvedValue({
        url: proxied,
        name: "clip.mp4",
        size: 10,
        kind: "video",
        provider: "pawchive",
      });
      render(<Player />);
      const video = document.querySelector("video") as HTMLVideoElement;
      await waitFor(() => expect(video.src).toBe(item.url), { timeout: 3000 });
      Object.defineProperty(video, "error", {
        configurable: true,
        value: { code: 2 },
      });

      fireEvent.error(video);

      await waitFor(
        () => expect(api.resolveMedia).toHaveBeenCalledWith(item.url),
        { timeout: 3000 },
      );
      await waitFor(() => expect(video.src).toBe(proxied), { timeout: 3000 });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("retries a direct source through the proxy after a codec-style error", async () => {
    vi.stubGlobal("MediaError", {
      MEDIA_ERR_SRC_NOT_SUPPORTED: 4,
      MEDIA_ERR_DECODE: 3,
      MEDIA_ERR_NETWORK: 2,
    });
    try {
      useAppStore.setState({
        settings: {
          ...useAppStore.getState().settings,
          transcodeMedia: false,
        },
      });
      const proxied = "http://127.0.0.1:1/media/proxy";
      vi.mocked(api.resolveMedia).mockResolvedValue({
        url: proxied,
        name: "clip.mp4",
        size: 10,
        kind: "video",
        provider: "pawchive",
      });
      render(<Player />);
      const video = document.querySelector("video") as HTMLVideoElement;
      await waitFor(() => expect(video.src).toBe(item.url), { timeout: 3000 });
      Object.defineProperty(video, "error", {
        configurable: true,
        value: { code: 4 },
      });

      fireEvent.error(video);

      await waitFor(
        () => expect(api.resolveMedia).toHaveBeenCalledWith(item.url),
        { timeout: 3000 },
      );
      await waitFor(() => expect(video.src).toBe(proxied), { timeout: 3000 });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([3, 4])("refreshes a Proton MOV on iOS before reporting media error %i", async code => {
    device.mobile = device.ios = true;
    const url = "https://drive.proton.me/urls/token?pawchive_node=vol~one#pass";
    const mov = { ...providerItem, url, filePath: url, fileName: "IMG_3674.MOV" };
    const first = "http://127.0.0.1:1/media/original";
    const second = "http://127.0.0.1:1/media/refreshed";
    const media = { name: mov.fileName, size: 100, kind: "video" as const, provider: "proton" as const };
    vi.mocked(api.resolveMedia).mockReset()
      .mockResolvedValueOnce({ ...media, url: first })
      .mockResolvedValueOnce({ ...media, url: second });
    usePlayerStore.setState({ queue: [mov], currentId: mov.id, expanded: true });
    render(<Player />);
    const video = document.querySelector("video")!;
    await waitFor(() => expect(video.src).toBe(first));
    Object.defineProperty(video, "error", { configurable: true, value: { code } });
    fireEvent.error(video);
    // A second event for the outgoing source must not exhaust the new URL.
    fireEvent.error(video);
    await waitFor(() => expect(api.resolveMedia).toHaveBeenLastCalledWith(url, true));
    await waitFor(() => expect(video.src).toBe(second));
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Open in VLC" })).toBeNull();
    fireEvent.error(video);
    await screen.findByRole("button", { name: "Retry" });
    expect(screen.queryByRole("button", { name: "Open in VLC" })).toBeNull();
    expect(api.resolveMedia).toHaveBeenCalledTimes(2);
  });

  it("retries a failed Drive MOV with fresh metadata and starts playback", async () => {
    device.mobile = device.ios = true;
    const url = "https://drive.google.com/file/d/example/view";
    const mov = { ...providerItem, url, filePath: url, fileName: "clip.mov" };
    const media = { name: mov.fileName, size: 100, kind: "video" as const, provider: "googleDrive" as const };
    const loopback = "http://127.0.0.1:1/media/";
    const resolve = vi.mocked(api.resolveMedia).mockReset();
    for (const id of ["old", "refresh", "retry"]) resolve.mockResolvedValueOnce({ ...media, url: loopback + id });
    usePlayerStore.setState({ queue: [mov], currentId: mov.id, expanded: true, playing: true });
    render(<Player />);
    const video = document.querySelector("video")!;
    Object.defineProperty(video, "error", { configurable: true, value: { code: 4 } });
    for (const id of ["old", "refresh"]) {
      await waitFor(() => expect(video.src).toBe(loopback + id));
      fireEvent.error(video);
    }
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
    await waitFor(() => expect(video.src).toBe(loopback + "retry"));
    expect(usePlayerStore.getState().playing).toBe(true);
    expect(resolve.mock.calls[2][1]).toBe(true);
  });

  it("re-resolves a provider source once before reporting a codec error", async () => {
    vi.stubGlobal("MediaError", {
      MEDIA_ERR_SRC_NOT_SUPPORTED: 4,
      MEDIA_ERR_DECODE: 3,
      MEDIA_ERR_NETWORK: 2,
    });
    try {
      useAppStore.setState({
        settings: {
          ...useAppStore.getState().settings,
          transcodeMedia: false,
        },
      });
      const first = "http://127.0.0.1:1/media/first";
      const second = "http://127.0.0.1:1/media/second";
      const resolved = (url: string) => ({
        url,
        name: "share.mp4",
        size: 10,
        kind: "video" as const,
        provider: "nextcloud" as const,
      });
      vi.mocked(api.resolveMedia)
        .mockResolvedValueOnce(resolved(first))
        .mockResolvedValueOnce(resolved(second));
      usePlayerStore.setState({
        queue: [providerItem],
        currentId: providerItem.id,
      });

      render(<Player />);
      const video = document.querySelector("video") as HTMLVideoElement;
      await waitFor(() => expect(video.src).toBe(first), { timeout: 3000 });
      Object.defineProperty(video, "error", {
        configurable: true,
        value: { code: 4 },
      });

      fireEvent.error(video);

      await waitFor(
        () =>
          expect(api.resolveMedia).toHaveBeenLastCalledWith(
            providerItem.url,
            true,
          ),
        { timeout: 3000 },
      );
      await waitFor(() => expect(video.src).toBe(second), { timeout: 3000 });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("transcodes unsupported media when the fallback is enabled", async () => {
    vi.stubGlobal("MediaError", {
      MEDIA_ERR_SRC_NOT_SUPPORTED: 4,
      MEDIA_ERR_DECODE: 3,
      MEDIA_ERR_NETWORK: 2,
    });
    try {
      useAppStore.setState({
        settings: {
          ...useAppStore.getState().settings,
          transcodeMedia: true,
        },
      });
      const proxied = "http://127.0.0.1:1/media/proxy";
      vi.mocked(api.resolveMedia).mockResolvedValue({
        url: proxied,
        name: "clip.mp4",
        size: 10,
        kind: "video",
        provider: "pawchive",
      });
      const transcoded = "http://127.0.0.1:1/media/transcoded";
      vi.mocked(api.transcodeMedia).mockResolvedValue(transcoded);

      render(<Player />);
      const video = document.querySelector("video") as HTMLVideoElement;
      await waitFor(() => expect(video.src).toBe(item.url), { timeout: 3000 });
      Object.defineProperty(video, "error", {
        configurable: true,
        value: { code: 4 },
      });

      // A direct-source codec-style error gets one proxy retry first.
      fireEvent.error(video);
      await waitFor(() => expect(video.src).toBe(proxied), { timeout: 3000 });

      // If the proxied source still reports the same error, transcode.
      fireEvent.error(video);

      await waitFor(
        () =>
          expect(api.transcodeMedia).toHaveBeenCalledWith(
            item.url,
            expect.any(String),
          ),
        { timeout: 3000 },
      );
      await waitFor(() => expect(video.src).toBe(transcoded), {
        timeout: 3000,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("surfaces an error when the transcoded source also fails", async () => {
    vi.stubGlobal("MediaError", {
      MEDIA_ERR_SRC_NOT_SUPPORTED: 4,
      MEDIA_ERR_DECODE: 3,
      MEDIA_ERR_NETWORK: 2,
    });
    try {
      useAppStore.setState({
        settings: {
          ...useAppStore.getState().settings,
          transcodeMedia: true,
        },
      });
      const proxied = "http://127.0.0.1:1/media/proxy";
      vi.mocked(api.resolveMedia).mockResolvedValue({
        url: proxied,
        name: "clip.mp4",
        size: 10,
        kind: "video",
        provider: "pawchive",
      });
      const transcoded = "http://127.0.0.1:1/media/transcoded";
      vi.mocked(api.transcodeMedia).mockResolvedValue(transcoded);

      render(<Player />);
      const video = document.querySelector("video") as HTMLVideoElement;
      await waitFor(() => expect(video.src).toBe(item.url), { timeout: 3000 });
      Object.defineProperty(video, "error", {
        configurable: true,
        value: { code: 4 },
      });

      // Direct source fails, proxy fails, transcode runs and succeeds.
      fireEvent.error(video);
      await waitFor(() => expect(video.src).toBe(proxied), { timeout: 3000 });
      fireEvent.error(video);
      await waitFor(() => expect(video.src).toBe(transcoded), {
        timeout: 3000,
      });

      // The transcoded source fails the same way. An error with a retry must
      // surface instead of an endless loading spinner.
      fireEvent.error(video);
      const retry = await screen.findByRole("button", { name: "Retry" }, {
        timeout: 3000,
      });
      expect(retry).toBeTruthy();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("offers VLC on a decode failure and keeps retry available after a native error", async () => {
    device.mobile = true;
    const url = "http://127.0.0.1:1/media/download";
    const local = { ...localItem, offlineOnly: true };
    vi.mocked(api.localMediaUrl).mockResolvedValueOnce(url);
    vi.mocked(api.openInVlc).mockRejectedValueOnce(new Error("unplayable"));
    usePlayerStore.setState({ queue: [local], currentId: local.id, expanded: true });
    render(<Player />);
    const video = document.querySelector("video") as HTMLVideoElement;
    await waitFor(() => expect(video.src).toBe(url));
    Object.defineProperty(video, "error", { configurable: true, value: { code: 3 } });
    fireEvent.error(video);
    await screen.findByRole("button", { name: "Open in VLC" });
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    const settings = useAppStore.getState().settings;
    act(() => useAppStore.setState({ settings: { ...settings, showVlcButton: false } }));
    expect(screen.queryByRole("button", { name: "Open in VLC" })).toBeNull();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    act(() => useAppStore.setState({ settings }));
    fireEvent.click(screen.getByRole("button", { name: "Open in VLC" }));
    await screen.findByRole("button", { name: "Retry" });
    expect(api.openInVlc).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(api.resolveMedia).not.toHaveBeenCalled();
  });

  it("retries source resolution when loading failed", async () => {
    vi.mocked(api.validateMedia)
      .mockRejectedValueOnce(new Error("temporary network failure"))
      .mockResolvedValue(item.url);

    render(<Player />);
    const retry = await screen.findByRole("button", { name: "Retry" });
    fireEvent.click(retry);

    await waitFor(() => expect(api.validateMedia).toHaveBeenCalledTimes(2));
    const video = document.querySelector("video") as HTMLVideoElement;
    await waitFor(() => expect(video.src).toBe(item.url));
  });

  it("retries a downloaded file once before surfacing an error", async () => {
    vi.stubGlobal("MediaError", {
      MEDIA_ERR_SRC_NOT_SUPPORTED: 4,
      MEDIA_ERR_DECODE: 3,
      MEDIA_ERR_NETWORK: 2,
    });
    try {
      vi.mocked(api.localMediaUrl)
        .mockResolvedValueOnce("http://127.0.0.1:1/media/first")
        .mockResolvedValueOnce("http://127.0.0.1:1/media/second");
      usePlayerStore.setState({
        queue: [localItem],
        currentId: localItem.id,
        playing: true,
      });

      render(<Player />);
      const video = document.querySelector("video") as HTMLVideoElement;
      await waitFor(() =>
        expect(video.src).toBe("http://127.0.0.1:1/media/first"),
      );
      Object.defineProperty(video, "error", {
        configurable: true,
        value: { code: 4 },
      });

      // A transient loopback failure must mint a fresh local URL and reload
      // instead of declaring a playable file unsupported.
      fireEvent.error(video);
      await waitFor(
        () =>
          expect(api.localMediaUrl).toHaveBeenCalledWith(localItem.localPath, {
            fresh: true,
          }),
        { timeout: 3000 },
      );
      await waitFor(() =>
        expect(video.src).toBe("http://127.0.0.1:1/media/second"),
        { timeout: 3000 },
      );
      expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("ignores media errors that arrive while the item is still loading", async () => {
    let release: ((url: string) => void) | undefined;
    vi.mocked(api.localMediaUrl).mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    usePlayerStore.setState({
      queue: [localItem],
      currentId: localItem.id,
      playing: true,
    });

    render(<Player />);
    const video = document.querySelector("video") as HTMLVideoElement;
    Object.defineProperty(video, "error", {
      configurable: true,
      value: { code: 4 },
    });
    // The outgoing element errors while the fresh item's URL is still being
    // resolved. The queued item must not be failed by the stale error.
    fireEvent.error(video);

    await act(async () => {
      release?.("http://127.0.0.1:1/media/late");
    });
    await waitFor(() =>
      expect(video.src).toBe("http://127.0.0.1:1/media/late"),
      { timeout: 3000 },
    );
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("starts a single native progress read while the source is unresolved", async () => {
    device.native = true;
    const settings = useAppStore.getState().settings;
    useAppStore.setState({ settings: { ...settings, playbackEngine: "native", resumePlayback: true } });
    vi.mocked(api.validateMedia).mockImplementationOnce(() => new Promise(() => {}));
    const view = render(<Player />);
    try {
      await act(async () => {});
      expect(api.validateMedia).toHaveBeenCalled();
      expect(api.getProgress).toHaveBeenCalledTimes(1);
    } finally {
      view.unmount();
      useAppStore.setState({ settings });
    }
  });

  it("checks the normalized legacy key for custom download roots", async () => {
    const filePath = "/srv/downloads/clip.mp4";
    const local = { ...item, filePath, localPath: filePath };
    usePlayerStore.setState({ queue: [local], currentId: local.id });
    vi.mocked(api.localMediaUrl).mockResolvedValueOnce("http://127.0.0.1/media/custom");
    render(<Player />);
    await waitFor(() => expect(api.getProgress).toHaveBeenCalledWith(
      "aa/bb/clip.mp4", [filePath, "srv/downloads/clip.mp4"],
    ));
  });

  it("restores the last playback position after metadata loads", async () => {
    render(<Player />);
    await waitFor(() =>
      expect(api.getProgress).toHaveBeenCalledWith("aa/bb/clip.mp4", [item.filePath]),
    );
    const video = document.querySelector("video");
    expect(video).not.toBeNull();
    // The progress request and source resolution run independently. A real
    // metadata event cannot belong to this item until its URL is installed.
    await waitFor(() => expect(video?.src).toBe(item.url));
    Object.defineProperty(video, "duration", {
      configurable: true,
      value: 120,
    });
    fireEvent.loadedMetadata(video as HTMLVideoElement);
    await waitFor(() =>
      expect((video as HTMLVideoElement).currentTime).toBeCloseTo(30, 1),
    );
  });

  it("resumes cached progress after switching to another item", async () => {
    const next: QueueItem = {
      ...item,
      id: "patreon:1:3:/cc/dd/next.mp4",
      url: "https://file.pawchive.pw/data/cc/dd/next.mp4",
      filePath: "/cc/dd/next.mp4",
      fileName: "next.mp4",
      title: "Next video",
    };
    rememberProgress({
      filePath: "cc/dd/next.mp4",
      position: 40,
      duration: 120,
      updatedAt: 1700000000,
    });
    vi.mocked(api.validateMedia).mockImplementation(async (url) => url);

    render(<Player />);
    const video = document.querySelector("video") as HTMLVideoElement;
    await waitFor(() => expect(video.src).toBe(item.url));
    fireEvent.loadedMetadata(video);

    act(() => {
      usePlayerStore.setState({ queue: [item, next], currentId: next.id });
    });
    await waitFor(() => expect(video.src).toBe(next.url));

    Object.defineProperty(video, "duration", {
      configurable: true,
      value: 120,
    });
    fireEvent.loadedMetadata(video);
    await waitFor(() => expect(video.currentTime).toBeCloseTo(40, 1));
  });

  it("pauses the outgoing track and ignores its metadata during a switch", async () => {
    const next = { ...item, id: "next", url: item.url + "?next", filePath: "next.mp4" };
    vi.mocked(api.getProgress).mockResolvedValue(null);
    let release!: (url: string) => void;
    vi.mocked(api.validateMedia)
      .mockResolvedValueOnce(item.url)
      .mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    render(<Player />);
    const video = document.querySelector("video") as HTMLVideoElement;
    await waitFor(() => expect(video.src).toBe(item.url));
    fireEvent.loadedMetadata(video);
    vi.mocked(video.pause).mockClear();
    vi.mocked(video.play).mockClear();
    act(() => usePlayerStore.setState({ queue: [item, next], currentId: next.id }));
    expect(video.pause).toHaveBeenCalled();
    expect(video.play).not.toHaveBeenCalled();
    Object.defineProperty(video, "duration", { configurable: true, value: 90 });
    fireEvent.loadedMetadata(video);
    expect(usePlayerStore.getState().duration).toBe(0);
    video.currentTime = 12;
    act(() => usePlayerStore.getState().seek(2));
    expect(video.currentTime).toBe(12);
    await act(async () => release(next.url));
    await waitFor(() => expect(video.src).toBe(next.url));
    Object.defineProperty(video, "currentSrc", { configurable: true, value: item.url });
    fireEvent.loadedMetadata(video);
    fireEvent.error(video);
    expect(api.resolveMedia).not.toHaveBeenCalled();
    expect(usePlayerStore.getState().duration).toBe(0);
    Object.defineProperty(video, "currentSrc", { configurable: true, value: next.url });
    fireEvent.loadedMetadata(video);
    expect(video.currentTime).toBe(2);
    expect(usePlayerStore.getState().duration).toBe(90);
  });

  it("ignores late playback events from an outgoing queue item", async () => {
    const next: QueueItem = {
      ...item,
      id: "patreon:1:3:/cc/dd/next.mp4",
      url: "https://file.pawchive.pw/data/cc/dd/next.mp4",
      filePath: "/cc/dd/next.mp4",
      fileName: "next.mp4",
      title: "Next video",
    };
    vi.mocked(api.validateMedia).mockImplementation(async (url) => url);

    render(<Player />);
    const video = document.querySelector("video") as HTMLVideoElement;
    await waitFor(() => expect(video.src).toBe(item.url));

    act(() => {
      usePlayerStore.setState({ queue: [item, next], currentId: next.id });
    });
    await waitFor(() => expect(video.src).toBe(next.url));

    Object.defineProperty(video, "currentTime", {
      configurable: true,
      value: 71,
    });
    Object.defineProperty(video, "duration", {
      configurable: true,
      value: 120,
    });
    Object.defineProperty(video, "buffered", {
      configurable: true,
      value: { length: 1, end: () => 90 },
    });
    fireEvent.durationChange(video);
    fireEvent.timeUpdate(video);
    fireEvent.progress(video);

    expect(usePlayerStore.getState()).toMatchObject({
      currentTime: 0,
      duration: 0,
      buffered: 0,
    });
  });

  it("keeps a new save when a stale resume read completes", async () => {
    let finish!: () => void;
    const filePath = "aa/bb/clip.mp4";
    vi.mocked(api.getProgress).mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({ filePath, position: 20, duration: 120, updatedAt: 1 });
    }));
    render(<Player />);
    const video = document.querySelector("video")!;
    await waitFor(() => expect(video.src).toBe(item.url));
    fireEvent.loadedMetadata(video);
    Object.defineProperty(video, "readyState", { configurable: true, value: 2 });
    video.currentTime = 48;
    window.dispatchEvent(new Event("pawchive:save-progress"));
    video.currentTime = 49;
    await act(async () => finish());
    expect(video.currentTime).toBe(49);
  });
});
