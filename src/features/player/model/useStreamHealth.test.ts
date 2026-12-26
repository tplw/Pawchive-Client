import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../../shared/api";
import { usePlayerStore } from "./store";
import { providerHealth, useStreamHealth } from "./useStreamHealth";

vi.mock("../../../shared/api", () => ({
  api: { reportMediaBuffer: vi.fn().mockResolvedValue(undefined), streamStats: vi.fn() },
}));

function mount() {
  const options = {
    id: "a",
    source: "http://127.0.0.1:3000/media/a",
    video: { current: document.createElement("video") },
    native: false,
    waiting: true,
    diagnostics: true,
    playing: true,
    retry: vi.fn(),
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
});
