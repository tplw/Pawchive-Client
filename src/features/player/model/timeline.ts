import { createContext, useEffect, useMemo, type RefObject } from "react";

import { nativePlayerName } from "../../../shared/lib/platform";
import { api } from "../../../shared/api";
import { usePlayerStore } from "./store";

type Frames = Map<number, HTMLCanvasElement>;
export const Timeline = createContext<{
  frames: Frames;
  setScrubbing: (active: boolean) => void;
} | null>(null);

// Reuse frames already decoded by this player. Never seek a second decoder
// into a remote file just to show a thumbnail. Keep at most ~2 MiB of pixels.
export function useTimeline(
  videoRef: RefObject<HTMLVideoElement | null>,
  source: string | null,
  setScrubbing: (active: boolean) => void,
  session?: string,
) {
  const timeline = useMemo(
    () => ({ frames: new Map<number, HTMLCanvasElement>(), setScrubbing, source, session }),
    [session, source, setScrubbing],
  );
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !source) return;
    const { frames } = timeline;
    let previous = -Infinity;
    const capture = () => {
      if (
        !video.videoWidth ||
        !video.videoHeight ||
        video.seeking ||
        video.readyState < 2 ||
        video.currentSrc !== video.src ||
        video.getAttribute("src") !== source ||
        Math.abs(video.currentTime - previous) < 5 ||
        document.hidden
      )
        return;
      previous = video.currentTime;
      const frame = document.createElement("canvas");
      frame.width = 144;
      frame.height = 80;
      const context = frame.getContext("2d");
      if (!context) return;
      const scale = Math.min(frame.width / video.videoWidth, frame.height / video.videoHeight);
      const w = video.videoWidth * scale,
        h = video.videoHeight * scale;
      try {
        context.drawImage(video, (frame.width - w) / 2, (frame.height - h) / 2, w, h);
        if (frames.size >= 48) frames.delete(frames.keys().next().value!);
        frames.set(previous, frame);
      } catch {
        // Some protected video surfaces cannot be drawn to a canvas.
        video.removeEventListener("timeupdate", capture);
      }
    };
    video.addEventListener("timeupdate", capture);
    return () => {
      video.removeEventListener("timeupdate", capture);
      frames.clear();
    };
  }, [source, timeline, videoRef]);
  useEffect(() => {
    if (!session || nativePlayerName === "Media Foundation") return;
    const { frames } = timeline;
    let previous = -Infinity;
    let pending = false;
    let disposed = false;
    const timer = window.setInterval(async () => {
      const { currentTime, playing } = usePlayerStore.getState();
      if (
        document.hidden ||
        pending ||
        !playing ||
        currentTime <= 0 ||
        Math.abs(currentTime - previous) < 5
      )
        return;
      pending = true;
      try {
        const jpeg = await api.nativePreview(session);
        if (!jpeg || disposed || Math.abs(usePlayerStore.getState().currentTime - currentTime) > 2)
          return;
        const image = new Image();
        image.src = "data:image/jpeg;base64," + jpeg;
        await image.decode();
        if (disposed) return;
        const frame = document.createElement("canvas");
        frame.width = 144;
        frame.height = 80;
        frame.getContext("2d")?.drawImage(image, (144 - image.width) / 2, (80 - image.height) / 2);
        if (frames.size >= 48) frames.delete(frames.keys().next().value!);
        frames.set(currentTime, frame);
        previous = currentTime;
      } catch {
        // Unsupported or unavailable frames leave the timestamp visible.
        previous = currentTime;
      } finally {
        pending = false;
      }
    }, 1000);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      frames.clear();
    };
  }, [session, timeline]);
  return timeline;
}

export function nearbyFrame(frames: Frames | undefined, time: number) {
  let closest: HTMLCanvasElement | undefined;
  let distance = 3;
  frames?.forEach((frame, at) => {
    if (Math.abs(time - at) < distance) {
      distance = Math.abs(time - at);
      closest = frame;
    }
  });
  return closest;
}
