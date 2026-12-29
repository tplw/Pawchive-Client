import { expect, it, vi } from "vitest";
import { prepareNext, rememberProbe, takePrepared } from "./preparedMedia";

const url = "https://cloud.example.com/s/video";
const media = {
  url: "http://127.0.0.1:1/media/probe", size: 100, name: "clip.mp4",
  kind: "video", provider: "nextcloud",
} as const;

it("hands off a probe once and respects recording and expiry", () => {
  vi.useFakeTimers();
  try {
    rememberProbe(url, media);
    expect(takePrepared(url, false, false)).toBe(media);
    expect(takePrepared(url, false, false)).toBeUndefined();
    rememberProbe(url, media);
    expect(takePrepared(url, true, false)).toBeUndefined();
    rememberProbe(url, media);
    vi.advanceTimersByTime(25_000);
    expect(takePrepared(url, false, false)).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it("keeps primed playback ahead of unrelated preview traffic", () => {
  prepareNext(url, media, true);
  for (let i = 0; i < 14; i++) rememberProbe(url + i, media);
  expect(takePrepared(url, true, false)).toBe(media);
  expect(takePrepared(url + 0, false, false)).toBeUndefined();
  expect(takePrepared(url + 13, true, true)).toBe(media);
});
