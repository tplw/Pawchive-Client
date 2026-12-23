import { useEffect, useRef } from "react";
import { api } from "../../../shared/api";
import type { QueueItem } from "../../../shared/types";
import { rememberSize } from "../../media/model/metadata";
import { needsMediaResolution } from "./queue";

// Warm only provider metadata. No player token, password dialog or file transfer.
export function useNextMetadata(
  video: HTMLVideoElement | null,
  source: string | null,
  next: QueueItem | undefined,
  enabled: boolean,
) {
  const warmed = useRef<{ url: string; time: number } | null>(null);
  useEffect(() => {
    if (
      !enabled ||
      !video ||
      !source ||
      !next ||
      next.localPath ||
      next.offlineOnly ||
      !needsMediaResolution(next.url)
    )
      return;
    const connection = (navigator as Navigator & { connection?: { saveData?: boolean } })
      .connection;
    if (connection?.saveData) return;
    let request: AbortController | undefined;
    const check = () => {
      if (
        video.paused ||
        video.seeking ||
        document.hidden ||
        video.src !== source ||
        (video.currentSrc && video.currentSrc !== source)
      ) {
        request?.abort();
        request = undefined;
        return;
      }
      const remaining = (video.duration - video.currentTime) / (video.playbackRate || 1);
      if (
        !(remaining > 0 && remaining <= 20) ||
        request ||
        (warmed.current?.url === next.url && Date.now() - warmed.current.time < 30000)
      )
        return;
      for (let i = 0; i < video.buffered.length; i++) {
        if (
          video.buffered.start(i) > video.currentTime ||
          video.buffered.end(i) - video.currentTime <
            Math.min(5 * video.playbackRate, video.duration - video.currentTime)
        )
          continue;
        const controller = new AbortController();
        request = controller;
        warmed.current = { url: next.url, time: Date.now() };
        void api
          .getMediaSize(next.url, controller.signal)
          .then((size) => {
            if (size && !controller.signal.aborted) rememberSize(next.url, size);
          })
          .catch(() => undefined);
        return;
      }
    };
    const events = ["timeupdate", "pause", "seeking"];
    events.forEach((name) => video.addEventListener(name, check));
    document.addEventListener("visibilitychange", check);
    return () => {
      request?.abort();
      events.forEach((name) => video.removeEventListener(name, check));
      document.removeEventListener("visibilitychange", check);
    };
  }, [enabled, video, source, next]);
}
