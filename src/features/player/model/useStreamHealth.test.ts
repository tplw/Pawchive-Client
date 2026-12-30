import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../../shared/api";
import { usePlayerStore } from "./store";
import { PlaybackConnection, providerHealth, useStreamHealth } from "./useStreamHealth";

vi.mock("../../../shared/lib/platform", () => ({ isLinux: true }));

vi.mock("../../../shared/api", () => ({
  api: { reportMediaBuffer: vi.fn().mockResolvedValue(undefined), streamStats: vi.fn() },
}));

function mount(remote = false) {
  const options = {
    id: "a",
    source: "http://127.0.0.1:3000/media/a",
    video: { current: document.createElement("video") },
    native: false,
    waiting: true,
    connection: remote ? new PlaybackConnection() : undefined,
    diagnostics: true,
    playing: true,
    retry: vi.fn(),
    play: vi.fn(),
    stop: vi.fn(),
  };
  const view = renderHook(() => useStreamHealth(options));
  return { ...view, ...options };
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe("stream recovery", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    vi.mocked(api.streamStats).mockResolvedValue([0, 0]);
    usePlayerStore.setState({ currentId: "a", playing: true, buffered: 0 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([401, 403, 410])("refreshes a stalled expired stream once on HTTP %i", async code => {
    vi.mocked(api.streamStats).mockResolvedValue([1234, code]);
    const view = mount(true);
    await advance(4000);
    expect(view.retry).toHaveBeenCalledOnce();
    await advance(8000);
    expect(view.retry).toHaveBeenCalledOnce();
  });

  it("does not replace a stream that is still advancing after a rejected range", async () => {
    vi.mocked(api.streamStats).mockResolvedValue([1234, 403]);
    const view = mount(true);
    for (let second = 1; second <= 6; second++) {
      view.video.current.currentTime = second;
      await advance(1000);
    }
    expect(view.retry).not.toHaveBeenCalled();
  });

  it("restarts a frozen Linux decoder once without dropping the buffered file", async () => {
    const view = mount();
    const video = view.video.current;
    video.currentTime = 0.17;
    Object.defineProperties(video, {
      currentSrc: { value: view.source },
      readyState: { value: HTMLMediaElement.HAVE_CURRENT_DATA },
      paused: { value: false },
      buffered: { value: { length: 1, start: () => 0, end: () => 12 } },
    });
    await advance(2000);
    expect(video.pause).not.toHaveBeenCalled();
    await advance(1000);
    expect(video.pause).toHaveBeenCalledOnce();
    expect(view.play).toHaveBeenCalledOnce();
    expect(video.currentTime).toBe(0.17);
    await advance(15000);
    expect(view.play).toHaveBeenCalledOnce();
    expect(view.retry).not.toHaveBeenCalled();
    await advance(3000);
    expect(view.retry).toHaveBeenCalledOnce();
  });

  it.each(["paused", "seeking", "new-source", "not-buffered", "playing", "offline"] as const)(
    "leaves the Linux decoder alone when %s", async reason => {
      const view = mount(true);
      const video = view.video.current;
      video.currentTime = 0.17;
      Object.defineProperties(video, {
        currentSrc: { value: reason === "new-source" ? "other" : view.source },
        readyState: { value: reason === "playing" ? 4 : 2 },
        paused: { value: reason === "paused" },
        seeking: { value: reason === "seeking" },
        buffered: { value: { length: 1, start: () => 0, end: () => reason === "not-buffered" ? 0.2 : 12 } },
      });
      if (reason === "offline") view.connection!.pending = true;
      await advance(5000);
      expect(video.pause).not.toHaveBeenCalled();
      expect(view.play).not.toHaveBeenCalled();
    },
  );

  it("keeps downloads throttled during a stall, refreshes once and stops a repeat stall", async () => {
    const view = mount();
    await advance(19000);
    expect(api.reportMediaBuffer).toHaveBeenCalledTimes(4);
    expect(view.retry).not.toHaveBeenCalled();
    await advance(1000);
    expect(view.retry).toHaveBeenCalledTimes(1);
    await advance(20000);
    expect(view.stop).toHaveBeenCalledWith(expect.stringContaining("Retry"));
    expect(view.retry).toHaveBeenCalledTimes(1);
  });

  it("does not count a long pause as sustained playback after a retry", async () => {
    const view = mount();
    await advance(20000);
    expect(view.retry).toHaveBeenCalledTimes(1);
    view.video.current.currentTime = 1;
    await advance(1000);
    usePlayerStore.setState({ playing: false });
    await advance(40000);
    usePlayerStore.setState({ playing: true });
    view.video.current.currentTime = 2;
    await advance(21000);
    expect(view.retry).toHaveBeenCalledTimes(1);
    expect(view.stop).toHaveBeenCalledTimes(1);
  });

  it("does not reload on pause, progress, or after switching queue items", async () => {
    const view = mount();
    usePlayerStore.setState({ playing: false });
    await advance(22000);
    usePlayerStore.setState({ playing: true });
    await advance(15000);
    view.video.current.currentTime = 3;
    await advance(10000);
    window.dispatchEvent(new Event("pawchive:rebound"));
    expect(view.retry).toHaveBeenCalledTimes(1);
    usePlayerStore.setState({ currentId: "b" });
    window.dispatchEvent(new Event("pawchive:rebound"));
    await advance(23000);
    expect(view.retry).toHaveBeenCalledTimes(1);
    expect(view.stop).not.toHaveBeenCalled();
  });

  it("shows throughput, dropped frames and hard quota without retrying", async () => {
    vi.mocked(api.streamStats).mockResolvedValueOnce([0, 0]).mockResolvedValue([1000000, 509]);
    const view = mount();
    Object.defineProperty(view.video.current, "getVideoPlaybackQuality", {
      value: () => ({ droppedVideoFrames: 4 }),
    });
    await advance(3000);
    expect(view.result.current.stats).toContain("8.00 Mbps");
    expect(view.result.current.stats).toContain("Dropped frames  4");
    expect(view.result.current.stats).toContain("quota");
    await advance(18000);
    expect(view.retry).not.toHaveBeenCalled();
    expect(view.stop).toHaveBeenCalledWith(providerHealth(509));
  });

  it("suspends the offline watchdog and retries once after reconnection", async () => {
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    try {
      const view = mount(true);
      await advance(55000);
      expect(view.retry).not.toHaveBeenCalled();
      expect(view.stop).not.toHaveBeenCalled();
      online.mockReturnValue(true);
      window.dispatchEvent(new Event("online"));
      window.dispatchEvent(new Event("online"));
      expect(view.retry).toHaveBeenCalledTimes(1);
    } finally { online.mockRestore(); }
  });

  it("only retries a network change when the current remote stream has stalled", async () => {
    const connection = new EventTarget();
    Object.defineProperty(navigator, "connection", { value: connection, configurable: true });
    try {
      const view = mount(true);
      await advance(3000);
      view.video.current.currentTime = 12;
      connection.dispatchEvent(new Event("change"));
      expect(view.retry).not.toHaveBeenCalled();
      await advance(4000);
      connection.dispatchEvent(new Event("change"));
      connection.dispatchEvent(new Event("change"));
      expect(view.retry).toHaveBeenCalledTimes(1);
      view.unmount();
      connection.dispatchEvent(new Event("change"));
      expect(view.retry).toHaveBeenCalledTimes(1);
    } finally { Reflect.deleteProperty(navigator, "connection"); }
  });
});
