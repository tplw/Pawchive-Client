import { useLocalImageRetry } from "./useLocalImageRetry";
import { isIos } from "../../../shared/lib/platform";
import { newRequestId } from "../../../shared/lib/requestId";
import { useMediaLease } from "../../../shared/lib/useMediaLease";
import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Attachment } from "../../../shared/types";
import { api } from "../../../shared/api";
import { withProviderPassword } from "../../../shared/lib/providerPasswords";
import { isMegaFileUrl, needsImageResolution, providerForUrl } from "./providers";
import {
  cachedImagePrefetched,
  forgetCachedImage,
  isImagePrefetched,
  takeImagePrefetch,
  forgetImagePrefetched,
} from "./imagePrefetch";

async function resolveImage(url: string, signal: AbortSignal) {
  const media = await withProviderPassword(url, () => api.resolveMedia(url, false, signal), signal);
  return media.url;
}

/**
 * Load the current image for the viewer. Reuse cached images and
 * report transfer progress for a newly requested original. Resolved
 * provider links (MEGA, Drive, Dropbox, GoFile) go through the backend first.
 */
export function useImageViewerSource({
  image,
  cacheMedia,
  offlineOnly = false,
}: {
  image: Attachment | undefined;
  cacheMedia: boolean;
  offlineOnly?: boolean;
}) {
  const [progress, setProgress] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  const refreshLocal = useRef<(() => void) | null>(null);
  const triedDirect = useRef(false);
  const waitingForOriginal = useRef(false);
  const imageUrl = offlineOnly ? undefined : image?.url;
  const thumbnailUrl = !offlineOnly && image?.thumbnailUrl && image.thumbnailUrl !== imageUrl &&
    !needsImageResolution(image.thumbnailUrl) ? image.thumbnailUrl : undefined;
  const localPath = image?.localPath;
  const { attempt, retry } = useLocalImageRetry(localPath, failed);
  // WebKit can start processing a PNG as it arrives. An XHR blob delays
  // the decoder until the entire original has been buffered.
  const streamPng = isIos && image?.ext?.toLowerCase() === "png" &&
    image.provider === "pawchive" && !cacheMedia;
  // A page switch renders before the old request is cleaned up. Never
  // present that image or its transfer progress under the new page name.
  const key = localPath || imageUrl;
  const blobs = useRef(new Map<string, { src: string; size: number }>());
  const [source, setSource] = useState<{ key?: string; src: string | null; fetched: boolean }>();
  const setDisplaySrc = useCallback((src: string | null, fetched = false) => setSource({ key, src, fetched }), [key]);
  const current = source && source.key === key;
  const cached = !current && !localPath && imageUrl
    ? blobs.current.get(imageUrl)?.src ?? (cacheMedia ? cachedImagePrefetched(imageUrl) : null)
    : null;
  const ready = cached ?? (!current && !localPath && imageUrl && !cacheMedia && isImagePrefetched(imageUrl) ? imageUrl : null);
  const displaySrc = current ? source.src : ready ?? thumbnailUrl ?? null;
  const fetched = current ? source.fetched : Boolean(cached);
  useMediaLease(displaySrc);

  useEffect(() => {
    const retained = blobs.current;
    return () => {
      for (const { src } of retained.values()) URL.revokeObjectURL(src);
      retained.clear();
    };
  }, []);

  useEffect(() => {
    if (imageUrl && displaySrc) {
      return () => forgetCachedImage(imageUrl, displaySrc);
    }
  }, [imageUrl, displaySrc]);

  useEffect(() => {
    triedDirect.current = false;
    waitingForOriginal.current = false;
    if (localPath) {
      const controller = new AbortController();
      const { signal } = controller;
      let local = true;
      setProgress(null);
      setDisplaySrc(thumbnailUrl ?? null);
      setFailed(false);
      const loadLocal = (fresh: boolean) => void (fresh
        ? api.localMediaUrl(localPath, { fresh: true })
        : api.localMediaUrl(localPath))
        .catch(() => {
          local = false;
          if (signal.aborted || !imageUrl) return null;
          return needsImageResolution(imageUrl) ? resolveImage(imageUrl, signal) : imageUrl;
        })
        .then((url) => {
          if (!signal.aborted) {
            setDisplaySrc(url, local && Boolean(url));
            setFailed(!url);
          }
        })
        .catch(() => {
          if (!signal.aborted) setFailed(true);
        });
      refreshLocal.current = () => loadLocal(true);
      loadLocal(attempt?.fresh ?? false);
      return () => {
        refreshLocal.current = null;
        controller.abort();
      };
    }
    if (!imageUrl) {
      setDisplaySrc(null);
      setFailed(true);
      setProgress(null);
      return;
    }
    const retained = blobs.current.get(imageUrl);
    if (retained) {
      blobs.current.delete(imageUrl);
      blobs.current.set(imageUrl, retained);
      setProgress(null);
      setDisplaySrc(retained.src, true);
      setFailed(false);
      return;
    }
    // A completed media-cache prefetch already has a loopback URL. Use it
    // directly so enabling "cache viewed media" does not reintroduce the
    // thumbnail and fetch animation.
    if (cacheMedia) {
      const cached = cachedImagePrefetched(imageUrl);
      if (cached) {
        setProgress(null);
        setDisplaySrc(cached, true);
        setFailed(false);
        return;
      }
    }
    // A completed browser prefetch is already in the image cache. Use the
    // full URL directly so the thumbnail and the fetch progress never flash.
    if (!cacheMedia && isImagePrefetched(imageUrl)) {
      setProgress(null);
      const pending = takeImagePrefetch(imageUrl, false);
      setDisplaySrc(imageUrl, Boolean(pending));
      setFailed(false);
      return () => pending?.release();
    }
    let cancelled = false;
    const controller = new AbortController();
    setProgress(null);
    setDisplaySrc(thumbnailUrl ?? null);
    setFailed(false);

    waitingForOriginal.current = true;
    let transfer: XMLHttpRequest | undefined;
    let objectUrl: string | undefined;
    let finished = false;
    let reported = false;
    let hide: number | undefined;
    const fetching = window.setTimeout(() => {
      if (!cancelled && !finished && !reported) {
        reported = true;
        setProgress(0);
      }
    }, 180);
    const report = (loaded: number, total?: number | null) => {
      if (cancelled || finished || !total || loaded >= total) return;
      reported = true;
      setProgress(Math.min(99, Math.round(100 * loaded / total)));
    };
    const display = (src: string, completed: boolean) => {
      if (cancelled) return;
      finished = true;
      waitingForOriginal.current = false;
      setFailed(false);
      window.clearTimeout(fetching);
      setDisplaySrc(src, completed);
      if (completed && reported) {
        setProgress(100);
        hide = window.setTimeout(() => setProgress(null), 250);
      } else {
        setProgress(null);
      }
    };

    const loadFromNetwork = async (direct = false) => {
      let src = imageUrl;
      try {
        if (needsImageResolution(imageUrl)) src = await resolveImage(imageUrl, controller.signal);
      } catch {
        if (!cancelled) {
          finished = true;
          waitingForOriginal.current = false;
          setProgress(null);
          setFailed(!thumbnailUrl);
        }
        return;
      }
      if (cancelled) return;
      if (direct) return display(src, false);
      // Let the browser collect the Blob. No JS chunk list or second GET
      // is needed for progress. Cross-origin hosts may allow only <img>.
      try {
        const xhr = new XMLHttpRequest();
        transfer = xhr;
        xhr.open("GET", src);
        xhr.responseType = "blob";
        xhr.onprogress = event => report(event.loaded, event.total);
        xhr.onerror = () => display(src, false);
        xhr.onload = () => {
          if (cancelled || finished) return;
          if (xhr.status < 200 || xhr.status >= 300 || !xhr.response?.size) {
            display(src, false);
            return;
          }
          objectUrl = URL.createObjectURL(xhr.response);
          const size = xhr.response.size;
          // Keep a small, bounded set of recent originals for page turns and
          // revisits, even when persistent media caching is disabled.
          const limit = 32 * 1024 * 1024;
          if (size <= limit) {
            const retained = blobs.current;
            retained.set(imageUrl, { src: objectUrl, size });
            let total = [...retained.values()].reduce((sum, item) => sum + item.size, 0);
            while (retained.size > 3 || total > limit) {
              const oldest = retained.keys().next().value!;
              const item = retained.get(oldest)!;
              URL.revokeObjectURL(item.src);
              retained.delete(oldest);
              total -= item.size;
            }
            display(objectUrl, true);
            objectUrl = undefined;
          } else {
            display(objectUrl, true);
          }
        };
        xhr.send();
      } catch {
        display(src, false);
      }
    };

    let unlisten: (() => void) | undefined;
    let cacheRequestId: string | null = null;
    const pending = takeImagePrefetch(imageUrl, cacheMedia);
    if (pending && !cacheMedia) {
      void pending.promise.then(
        src => display(src, true),
        () => { if (!cancelled) void loadFromNetwork(); },
      );
    } else if (
      cacheMedia &&
      imageUrl.startsWith("https://") &&
      !isMegaFileUrl(imageUrl) && providerForUrl(imageUrl) !== "proton"
    ) {
      const requestId = pending ? pending.requestId : newRequestId();
      if (!pending && requestId) cacheRequestId = requestId;
      void listen<{
        requestId?: string | null;
        url: string;
        downloaded: number;
        total?: number | null;
      }>("media-cache://progress", ({payload}) => {
        if (requestId ? payload.requestId !== requestId : payload.url !== imageUrl || payload.requestId != null) return;
        report(payload.downloaded, payload.total);
      }).then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      }).catch(() => undefined);
      void (pending?.promise ?? api.cacheMedia(imageUrl, requestId))
        .then(url => display(url, true))
        .catch(() => {
          if (!cancelled) void loadFromNetwork(true);
        }).finally(() => { cacheRequestId = null; });
    } else {
      void loadFromNetwork(streamPng);
    }

    return () => {
      cancelled = true;
      controller.abort();
      window.clearTimeout(fetching);
      window.clearTimeout(hide);
      pending?.release();
      transfer?.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      unlisten?.();
      if (cacheRequestId) {
        void api.cancelRequest(cacheRequestId).catch(() => undefined);
      }
    };
  }, [attempt, cacheMedia, imageUrl, localPath, thumbnailUrl, setDisplaySrc, streamPng]);

  const handleImageError = useCallback(() => {
    if (localPath && fetched && refreshLocal.current) {
      const refresh = refreshLocal.current;
      refreshLocal.current = null;
      refresh();
      return;
    }
    if (waitingForOriginal.current && displaySrc === thumbnailUrl) {
      setDisplaySrc(null);
      return;
    }
    if (imageUrl && imageUrl === displaySrc) forgetImagePrefetched(imageUrl);
    if (imageUrl && blobs.current.get(imageUrl)?.src === displaySrc) {
      URL.revokeObjectURL(displaySrc);
      blobs.current.delete(imageUrl);
    }
    if (imageUrl && !needsImageResolution(imageUrl) && displaySrc !== imageUrl && !triedDirect.current) {
      triedDirect.current = true;
      setDisplaySrc(imageUrl);
      return;
    }
    triedDirect.current = true;
    if (thumbnailUrl && displaySrc !== thumbnailUrl) {
      setDisplaySrc(thumbnailUrl);
      return;
    }
    setFailed(true);
  }, [displaySrc, imageUrl, thumbnailUrl, setDisplaySrc, localPath, fetched]);

  return {
    displaySrc, thumbnailUrl, fetched,
    progress: current ? progress : null,
    failed: Boolean(current && failed),
    handleImageError, retry,
  };
}
