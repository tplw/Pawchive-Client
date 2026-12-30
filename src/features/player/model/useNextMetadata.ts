import { useEffect, useRef } from "react";
import { api } from "../../../shared/api";
import type { QueueItem } from "../../../shared/types";
import { rememberSize } from "../../media/model/metadata";
import { usePlayerStore } from "./store";
import { isHlsUrl } from "./sourceRecovery";
import { needsMediaResolution, providerForUrl } from "./queue";
import { renewSignedMedia, signedMediaExpiring } from "./signedMedia";
import { needsArchiveRefresh } from "../../media/model/providers";
import { prepareNext } from "./preparedMedia";

export function useNextMetadata(
  video: HTMLVideoElement | null,
  source: string | null,
  next: QueueItem | undefined,
  enabled: boolean,
  native: boolean,
  cache: boolean,
  prepareAudio: (url: string) => void,
) {
  const warmed = useRef<{ url: string; time: number; primed: boolean } | null>(null);
  useEffect(() => {
    if (!enabled || (!native && !video) || !source || !next) return;
    if (!next.localPath && (next.offlineOnly || isHlsUrl(next.url))) return;
    const connection = (navigator as Navigator & { connection?: { saveData?: boolean } })
      .connection;
    if (!next.localPath && connection?.saveData) return;
    let request: AbortController | undefined;
    const stop = () => {
      if (request) warmed.current = null;
      request?.abort();
      request = undefined;
    };

    const prepare = (prime: boolean) => {
      const key = next.localPath || next.url;
      if (!prime && (next.localPath || !needsMediaResolution(next.url))) return;
      const last = warmed.current;
      const time = Date.now();
      if (last?.url === key && time - last.time < 24000 && (last.primed || !prime)) return;
      // Do not start a second provider lookup while a size probe is in flight.
      if (request) return;
      const controller = new AbortController();
      const { signal } = controller;
      request = controller;
      warmed.current = { url: key, time, primed: prime };
      const stage = (url: string) => {
        if (!signal.aborted && native && next.mediaKind === "audio") prepareAudio(url);
      };
      void (async () => {
        if (next.localPath) {
          // The local URL cache shares the validation promise with playback.
          stage(await api.localMediaUrl(next.localPath));
          return;
        }
        if (!prime) {
          const size = await api.getMediaSize(next.url, signal);
          if (size && !signal.aborted) rememberSize(next.url, size);
          return;
        }
        if (cache) {
          const cached = await api.getCachedMediaUrl(next.url) ||
            (next.downloadUrl && next.downloadUrl !== next.url && await api.getCachedMediaUrl(next.downloadUrl));
          if (cached && !signal.aborted) {
            prepareNext(next.url, {
              url: cached, name: next.fileName, size: 0, kind: next.mediaKind,
              provider: providerForUrl(next.url), cached: true,
            }, cache);
            stage(cached);
            return;
          }
        }
        if (signal.aborted) return;
        const renew = needsArchiveRefresh(next.url) || needsArchiveRefresh(next.downloadUrl) ||
          signedMediaExpiring(next.url);
        const url = renew ? (await renewSignedMedia(next, signal)).url : next.url;
        if (signal.aborted || isHlsUrl(url)) return;
        const media = await api.resolveMedia(url, false, signal, cache, true);
        if (signal.aborted) return;
        prepareNext(next.url, media, cache);
        stage(media.url);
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
            (!next.localPath && buffered < Math.min(duration, currentTime + 5 * speed))) return stop();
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
      if (next.localPath) return prepare(true);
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
      stop();
      events.forEach((name) => video.removeEventListener(name, check));
      document.removeEventListener("visibilitychange", check);
    };
  }, [enabled, video, source, next, native, cache, prepareAudio]);
}
