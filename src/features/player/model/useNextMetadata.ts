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
  const warmed = useRef<{ url: string; time: number; primed: boolean } | null>(null);
  useEffect(() => {
    if (
      !enabled ||
      (!native && !video) ||
      !source ||
      !next ||
      next.localPath ||
      next.offlineOnly ||
      isHlsUrl(next.url) ||
      !needsMediaResolution(next.url)
    )
      return;
    const connection = (navigator as Navigator & { connection?: { saveData?: boolean } })
      .connection;
    if (connection?.saveData) return;
    let request: AbortController | undefined;
    const stop = () => {
      request?.abort();
      request = undefined;
    };

    const prepare = (prime: boolean) => {
      const last = warmed.current;
      const time = Date.now();
      if (last?.url === next.url && time - last.time < 30000 && (last.primed || !prime)) return;
      // Do not start a second provider lookup while a size probe is in flight.
      if (request) return;
      const controller = new AbortController();
      const { signal } = controller;
      request = controller;
      warmed.current = { url: next.url, time, primed: prime };
      void (async () => {
        if (!prime) {
          const size = await api.getMediaSize(next.url, signal);
          if (size && !signal.aborted) rememberSize(next.url, size);
          return;
        }
        if (cache && (await api.getCachedMediaUrl(next.url) ||
            (next.downloadUrl && next.downloadUrl !== next.url && await api.getCachedMediaUrl(next.downloadUrl)))) return;
        if (signal.aborted) return;
        const media = await api.resolveMedia(next.url, false, signal, cache, true);
        if (signal.aborted) return;
        prepared = { url: next.url, cache, expires: time + 25000, media };
        if (media.size) rememberSize(next.url, media.size);
      })().catch(() => undefined).finally(() => {
        if (request === controller) request = undefined;
      });
    };
    if (native) {
      const checkNative = () => {
        const { currentTime, duration, speed, buffered, playing } = usePlayerStore.getState();
        const remaining = (duration - currentTime) / speed;
        if (document.hidden || !playing || !(remaining > 0 && remaining <= 20) ||
            buffered < Math.min(duration, currentTime + 5 * speed)) return stop();
        prepare(true);
      };
      const unsubscribe = usePlayerStore.subscribe(checkNative);
      document.addEventListener("visibilitychange", checkNative);
      checkNative();
      return () => {
        unsubscribe();
        document.removeEventListener("visibilitychange", checkNative);
        stop();
      };
    }
    if (!video) return;
    const check = () => {
      const rate = video.playbackRate || 1;
      const remaining = (video.duration - video.currentTime) / rate;
      if (video.paused || video.seeking || document.hidden || video.src !== source ||
          (video.currentSrc && video.currentSrc !== source) || !(remaining > 0 && remaining <= 20)) return stop();
      const ranges = video.buffered;
      for (let i = 0; i < ranges.length; i++) {
        const end = ranges.end(i);
        if (ranges.start(i) <= video.currentTime && end >= Math.min(video.duration, video.currentTime + 5 * rate)) {
          // WebView decides how much to read ahead. Only spend bandwidth on
          // the next file once this one is buffered all the way to its end.
          prepare(end >= video.duration);
          return;
        }
      }
      stop();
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
