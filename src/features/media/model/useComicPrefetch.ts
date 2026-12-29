import { useEffect, useRef } from "react";
import type { Attachment } from "../../../shared/types";
import { isIos, isMobile } from "../../../shared/lib/platform";
import { prefetchImage } from "./imagePrefetch";
import { knownDimensions, knownSize } from "./metadata";
import { needsArchiveRefresh, needsMediaResolution } from "./providers";

const pixelLimit = isMobile ? 12_000_000 : 24_000_000;

export function oversizedImage(key: string) {
  const dimensions = knownDimensions(key);
  return (knownSize(key) ?? 0) > (isMobile ? 12 : 24) * 1024 * 1024 ||
    Boolean(dimensions && dimensions.width * dimensions.height > pixelLimit);
}

type Connection = EventTarget & { saveData?: boolean; effectiveType?: string };

export function useComicPrefetch(
  images: Attachment[], index: number, limit: number, direction: "next" | "previous", cache: boolean,
) {
  const reading = useRef<{ url: string; time: number; interval: number } | null>(null);
  useEffect(() => {
    const current = images[index];
    if (limit <= 0 || !current) {
      reading.current = null;
      return;
    }
    const connection = (navigator as Navigator & { connection?: Connection }).connection;
    const previous = reading.current;
    const now = Date.now();
    if (!previous || previous.url !== current.url) {
      reading.current = { url: current.url, time: now, interval: previous ? now - previous.time : 0 };
    }
    const interval = reading.current?.interval ?? 0;
    let stop: (() => void) | undefined;
    const update = () => {
      stop?.();
      if (document.hidden || connection?.saveData || navigator.onLine === false) return;
      // Treat the user's count as a ceiling. A long pause, a very large
      // displayed page, or a slow network warrants only the nearest page.
      const slow = interval > 5000 || /2g/.test(connection?.effectiveType ?? "") ||
        oversizedImage(current.localPath || current.url);
      const count = Math.min(limit, slow ? 1 : interval > 0 && interval <= 2000 ? 5 : 2);
      const candidates = new Set<string>();
      // Share one decoded-pixel allowance across speculative browser
      // pages. Disk-only transfers don't retain image elements.
      let remaining = pixelLimit;
      for (let n = 1; n <= count; n++) {
        const item = images[index + (direction === "next" ? n : -n)];
        if (!item || item.localPath || item.locked || item.resolving || item.unavailable ||
            !item.url.startsWith("https://") || item.url === current.url ||
            (!cache && needsArchiveRefresh(item.url)) || needsMediaResolution(item.url) ||
            oversizedImage(item.url)) continue;
        if (!cache && !candidates.has(item.url)) {
          const size = knownDimensions(item.url);
          const pixels = size ? size.width * size.height : pixelLimit / 3;
          if (pixels > remaining) break;
          remaining -= pixels;
        }
        candidates.add(item.url);
      }
      // Limit outstanding decodes and cache transfers even when the reader
      // turns pages rapidly. Retain overlapping work between adjacent pages.
      const nearest = candidates.values().next().value;
      const urls = candidates.values();
      const held = new Map<string, () => void>();
      let active = 0;
      let stopped = false;
      stop = () => {
        stopped = true;
        for (const release of held.values()) release();
        held.clear();
      };
      const drain = () => {
        while (!stopped && active < 2) {
          const { value: url, done } = urls.next();
          if (done) return;
          const task = prefetchImage(url, cache);
          if (!task) continue;
          active++;
          held.set(url, task.release);
          const finish = () => {
            active--;
            if (cache || oversizedImage(url)) {
              task.release();
              held.delete(url);
            } else {
              // Dimensions often arrive only after the browser request.
              // Recheck in reading order even if the farther page won.
              let budget = pixelLimit;
              for (const [key, release] of held) {
                const size = knownDimensions(key);
                budget -= size ? size.width * size.height : pixelLimit / 3;
                if (budget < 0) {
                  release();
                  held.delete(key);
                  stopped = true;
                }
              }
            }
            drain();
          };
          void task.promise.then(() => {
            // Warm just the next page, after its pixel count is known.
            if (isIos && !stopped && url === nearest && !oversizedImage(url)) task.decode?.();
            finish();
          }, finish);
        }
      };
      drain();
    };
    update();
    document.addEventListener("visibilitychange", update);
    connection?.addEventListener?.("change", update);
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      stop?.();
      document.removeEventListener("visibilitychange", update);
      connection?.removeEventListener?.("change", update);
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, [images, index, limit, direction, cache]);
}
