import { useMediaLease } from "../../../shared/lib/useMediaLease";
import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Attachment } from "../../../shared/types";
import { api } from "../../../shared/api";
import { withProviderPassword } from "../../../shared/lib/providerPasswords";
import { isMegaFileUrl, needsArchiveRefresh, needsImageResolution, providerForUrl } from "./providers";
import {
  cachedImagePrefetched,
  forgetCachedImage,
  isImagePrefetched,
  pendingCachedImagePrefetch,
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
  const [displaySrc, setDisplaySrc] = useState<string | null>(null);
  useMediaLease(displaySrc);
  const [progress, setProgress] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  const triedDirect = useRef(false);
  const waitingForOriginal = useRef(false);
  const imageUrl = offlineOnly ? undefined : image?.url;
  const thumbnailUrl = offlineOnly || needsArchiveRefresh(image?.thumbnailUrl) ? undefined : image?.thumbnailUrl;
  const localPath = image?.localPath;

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
      setProgress(null);
      setDisplaySrc(thumbnailUrl ?? null);
      setFailed(false);
      void api
        .localMediaUrl(localPath)
        .catch(() => {
          if (signal.aborted || !imageUrl) return null;
          return needsImageResolution(imageUrl) ? resolveImage(imageUrl, signal) : imageUrl;
        })
        .then((url) => {
          if (!signal.aborted) {
            setDisplaySrc(url);
            setFailed(!url);
          }
        })
        .catch(() => {
          if (!signal.aborted) setFailed(true);
        });
      return () => controller.abort();
    }
    if (!imageUrl) return;
    // A completed media-cache prefetch already has a loopback URL. Use it
    // directly so enabling "cache viewed media" does not reintroduce the
    // thumbnail and fetch animation.
    if (cacheMedia) {
      const cached = cachedImagePrefetched(imageUrl);
      if (cached) {
        setProgress(null);
        setDisplaySrc(cached);
        setFailed(false);
        return;
      }
    }
    // A completed browser prefetch is already in the image cache. Use the
    // full URL directly so the thumbnail and the fetch progress never flash.
    if (!cacheMedia && isImagePrefetched(imageUrl)) {
      setProgress(null);
      setDisplaySrc(imageUrl);
      setFailed(false);
      return;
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
      setDisplaySrc(src);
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
          if (cancelled) return;
          if (xhr.status < 200 || xhr.status >= 300 || !xhr.response?.size) {
            display(src, false);
            return;
          }
          objectUrl = URL.createObjectURL(xhr.response);
          display(objectUrl, true);
        };
        xhr.send();
      } catch {
        display(src, false);
      }
    };

    let unlisten: (() => void) | undefined;
    let cacheRequestId: string | null = null;
    if (
      cacheMedia &&
      imageUrl.startsWith("https://") &&
      !isMegaFileUrl(imageUrl) && providerForUrl(imageUrl) !== "proton"
    ) {
      const pending = pendingCachedImagePrefetch(imageUrl);
      const requestId = pending ? undefined : (
        typeof crypto !== "undefined" && "randomUUID" in crypto
          ? crypto.randomUUID()
          : `${Date.now()}-${Math.random().toString(36).slice(2)}`
      );
      cacheRequestId = requestId ?? null;
      void listen<{
        requestId?: string | null;
        url: string;
        downloaded: number;
        total?: number | null;
      }>("media-cache://progress", ({payload}) => {
        if (pending ? payload.url !== imageUrl || payload.requestId != null : payload.requestId !== requestId) return;
        report(payload.downloaded, payload.total);
      }).then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      }).catch(() => undefined);
      // A comic prefetch belongs to the reader, so only cancel requests
      // started here when the current page changes.
      void (pending ?? api.cacheMedia(imageUrl, requestId))
        .then(url => display(url, true))
        .catch(() => {
          if (!cancelled) void loadFromNetwork(true);
        });
    } else {
      void loadFromNetwork();
    }

    return () => {
      cancelled = true;
      controller.abort();
      window.clearTimeout(fetching);
      window.clearTimeout(hide);
      transfer?.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      unlisten?.();
      if (cacheRequestId) {
        void api.cancelRequest(cacheRequestId).catch(() => undefined);
      }
    };
  }, [cacheMedia, imageUrl, localPath, thumbnailUrl]);

  const handleImageError = useCallback(() => {
    if (waitingForOriginal.current && displaySrc === thumbnailUrl) {
      setDisplaySrc(null);
      return;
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
  }, [displaySrc, imageUrl, thumbnailUrl]);

  return {
    displaySrc,
    progress,
    failed,
    handleImageError,
  };
}
