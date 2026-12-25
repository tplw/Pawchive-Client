import { useEffect, useRef } from "react";
import { api } from "../../../shared/api";
import type { QueueItem, ResolvedMedia } from "../../../shared/types";
import { rememberSize } from "../../media/model/metadata";
import { usePlayerStore } from "./store";
import { isHlsUrl } from "./sourceRecovery";
import { needsMediaResolution } from "./queue";

// Single-use handoff. The server scopes buffered bytes to this exact token.
let prepared: { url: string; cache: boolean; expires: number; media: ResolvedMedia } | undefined;

export function takePrepared(url: string, cache: boolean) {
  const entry = prepared;
  prepared = undefined;
  if (entry?.url === url && entry.cache === cache && entry.expires > Date.now()) return entry.media;
}
export function useNextMetadata(
  video: HTMLVideoElement | null,
  source: string | null,
  next: QueueItem | undefined,
  enabled: boolean,
  native: boolean,
  cache: boolean,
) {
  const warmed = useRef<{ url: string; time: number } | null>(null);
  useEffect(() => {
    if (
      !enabled ||
      (!native && !video) ||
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
    if (native) {
      if (isHlsUrl(next.url)) return;
      const checkNative = () => {
        const { currentTime, duration, speed, buffered, playing } = usePlayerStore.getState();
        const remaining = (duration - currentTime) / speed;
        if (document.hidden || !playing || !(remaining > 0 && remaining <= 20) ||
            buffered < Math.min(duration, currentTime + 5 * speed)) {
          request?.abort();
          request = undefined;
          return;
        }
        if (request || (warmed.current?.url === next.url && Date.now() - warmed.current.time < 30000)) return;
        const controller = new AbortController();
        request = controller;
        const time = Date.now();
        warmed.current = { url: next.url, time };
        void (async () => {
          if (cache && (await api.getCachedMediaUrl(next.url) ||
              (next.downloadUrl && await api.getCachedMediaUrl(next.downloadUrl)))) return;
          if (controller.signal.aborted) return;
          const media = await api.resolveMedia(next.url, false, controller.signal, cache, true);
          if (controller.signal.aborted) return;
          prepared = { url: next.url, cache, expires: time + 25000, media };
          if (media.size) rememberSize(next.url, media.size);
        })().catch(() => undefined);
      };
      const unsubscribe = usePlayerStore.subscribe(checkNative);
      document.addEventListener("visibilitychange", checkNative);
      checkNative();
      return () => {
        unsubscribe();
        document.removeEventListener("visibilitychange", checkNative);
        request?.abort();
      };
    }
    if (!video) return;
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
  }, [enabled, video, source, next, native, cache]);
}
