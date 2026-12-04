import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { QueueItem } from "../../../shared/types";
import { api } from "../../../shared/api";
import { useAppStore } from "../../../app/store";
import { playbackErrorMessage } from "../../../shared/lib/playbackErrors";
import { isMegaFileUrl, needsMediaResolution, providerForUrl } from "./queue";
import { withProviderPassword } from "../../../shared/lib/providerPasswords";

export function isHlsUrl(url: string): boolean {
  return /\.m3u8(?:$|[?#])/i.test(url);
}

const UNSUPPORTED_MEDIA =
  "This media could not be played. The file may be temporarily unavailable, or its container or codec may not be supported by this device.";
const INTERRUPTED_MEDIA =
  "The stream was interrupted. Check the connection and retry.";
const GENERIC_MEDIA_ERROR = "The media could not be played.";

/**
 * Resolve and load the current queue item into the persistent video element.
 * Owns source, loading and error state plus the resume position handshake with
 * the metadata event.
 */
export function useMediaSource({
  item,
  videoRef,
  resumeRef,
  loadedItemRef,
  source,
  setSource,
  setLoading,
  setError,
  setVideoAspect,
  setVideoReady,
  setPosition,
  setDuration,
  setPlaying,
  startTranscode,
}: {
  item: QueueItem | null;
  videoRef: RefObject<HTMLVideoElement | null>;
  resumeRef: RefObject<number>;
  loadedItemRef: RefObject<string | null>;
  source: string | null;
  setSource: (source: string | null) => void;
  setLoading: (loading: boolean) => void;
  setError: (error: string | null) => void;
  setVideoAspect: (aspect: number | null) => void;
  setVideoReady: (ready: boolean) => void;
  setPosition: (current: number, duration: number) => void;
  setDuration: (duration: number) => void;
  setPlaying: (playing: boolean) => void;
  startTranscode: () => Promise<boolean>;
}) {
  const toast = useAppStore((state) => state.toast);
  const settings = useAppStore((state) => state.settings);
  const hlsFallbackRef = useRef<string | null>(null);
  const proxyFallbackRef = useRef<string | null>(null);
  const providerFallbackRef = useRef<string | null>(null);
  const localFallbackRef = useRef<string | null>(null);
  const previousItemRef = useRef<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);

  useEffect(() => {
    setVideoReady(false);
  }, [item?.id, source, setVideoReady]);

  useEffect(() => {
    hlsFallbackRef.current = null;
    proxyFallbackRef.current = null;
    providerFallbackRef.current = null;
    localFallbackRef.current = null;
  }, [item?.id]);

  useEffect(() => {
    if (!item) {
      setSource(null);
      setLoading(false);
      setError(null);
      setVideoAspect(null);
      loadedItemRef.current = null;
      return;
    }
    let cancelled = false;
    const requestController = new AbortController();
    // Read at load time so changing these settings does not restart the
    // current source and lose the playback position.
    const { cacheMedia } = useAppStore.getState().settings;
    setSource(null);
    setError(null);
    setLoading(true);
    setVideoAspect(null);
    if (previousItemRef.current !== item.id) {
      previousItemRef.current = item.id;
      resumeRef.current = 0;
    }
    loadedItemRef.current = null;

    const loadRemote = () => {
      // MEGA links are encrypted pages, while Drive, Dropbox and GoFile hide
      // the direct file behind provider-specific APIs. The backend resolves
      // them and returns a loopback URL with the same HTTP Range support as
      // locally cached Pawchive media.
      if (needsMediaResolution(item.url)) {
        void withProviderPassword(
          item.url,
          () => api.resolveMedia(item.url),
          requestController.signal,
        )
          .then((media) => {
            if (!cancelled) setSource(media.url);
          })
          .catch((validationError) => {
            if (cancelled) return;
            // The new source never loaded. Stop the outgoing media so it
            // cannot keep playing behind the error overlay.
            videoRef.current?.pause();
            setLoading(false);
            setError(
              playbackErrorMessage(validationError, providerForUrl(item.url)),
            );
          });
        return;
      }
      void api
        .validateMedia(item.url)
        .then((url) => {
          if (!cancelled) setSource(url);
        })
        .catch((validationError) => {
          if (cancelled) return;
          videoRef.current?.pause();
          setLoading(false);
          setError(
            playbackErrorMessage(validationError, providerForUrl(item.url)),
          );
        });
    };

    if (item.localPath) {
      void api
        .localMediaUrl(item.localPath)
        .then((url) => {
          if (!cancelled) setSource(url);
        })
        .catch(() => {
          if (!cancelled) loadRemote();
        });
    } else if (isMegaFileUrl(item.url)) {
      loadRemote();
    } else if (
      cacheMedia &&
      !isHlsUrl(item.url) &&
      item.url.startsWith("https://")
    ) {
      void api
        .getCachedMediaUrl(item.downloadUrl ?? item.url)
        .then((cached) => {
          if (cancelled) return;
          if (cached) {
            setSource(cached);
            return;
          }
          loadRemote();
          // Do not cache while streaming: the cache download would compete
          // with playback and make the first view slower.
        })
        .catch(() => {
          if (!cancelled) loadRemote();
        });
    } else {
      loadRemote();
    }

    return () => {
      cancelled = true;
      requestController.abort();
    };
  }, [
    item,
    loadedItemRef,
    resumeRef,
    setError,
    setLoading,
    setSource,
    setVideoAspect,
    videoRef,
    reloadToken,
  ]);

  const retry = useCallback(() => {
    const video = videoRef.current;
    if (video && Number.isFinite(video.currentTime) && video.currentTime > 0) {
      resumeRef.current = video.currentTime;
    }
    hlsFallbackRef.current = null;
    proxyFallbackRef.current = null;
    providerFallbackRef.current = null;
    localFallbackRef.current = null;
    setError(null);
    setLoading(true);
    setReloadToken((value) => value + 1);
  }, [
    hlsFallbackRef,
    localFallbackRef,
    providerFallbackRef,
    proxyFallbackRef,
    resumeRef,
    setError,
    setLoading,
    videoRef,
  ]);

  const onLoadedMetadata = useCallback(() => {
    const video = videoRef.current;
    if (!video || !item) return;
    loadedItemRef.current = item.id;
    if (video.videoWidth > 0 && video.videoHeight > 0) {
      setVideoAspect(video.videoWidth / video.videoHeight);
    }
    const total = Number.isFinite(video.duration) ? video.duration : 0;
    setDuration(total);
    const resume = resumeRef.current;
    resumeRef.current = 0;
    if (
      settings.resumePlayback &&
      resume > 5 &&
      (!total || resume < total - 8)
    ) {
      try {
        video.currentTime = resume;
        setPosition(resume, total);
      } catch {
        // Start from the beginning when seeking is unsupported.
      }
    }
    setLoading(false);
  }, [
    item,
    loadedItemRef,
    resumeRef,
    setDuration,
    setLoading,
    setPosition,
    setVideoAspect,
    settings.resumePlayback,
    videoRef,
  ]);

  const onError = useCallback(() => {
    const code = videoRef.current?.error?.code;

    // A queued item starts with no source while local or provider resolution
    // is still in flight. A late error from the outgoing element must not
    // fail the item that is still loading.
    if (!source) return;

    const fail = (finalMessage: string) => {
      setError(finalMessage);
      setLoading(false);
      setPlaying(false);
      toast("error", "Playback failed", finalMessage);
    };

    const rememberPosition = () => {
      const video = videoRef.current;
      if (video && Number.isFinite(video.currentTime) && video.currentTime > 0) {
        resumeRef.current = video.currentTime;
      }
    };

    // Some webviews (notably WebView2) have no native HLS support. When the
    // archive gave us a direct download URL, retry once with that before
    // surfacing an error.
    if (
      item &&
      isHlsUrl(item.url) &&
      item.downloadUrl &&
      item.downloadUrl !== item.url &&
      !isHlsUrl(item.downloadUrl) &&
      hlsFallbackRef.current !== item.id
    ) {
      hlsFallbackRef.current = item.id;
      loadedItemRef.current = null;
      setSource(item.downloadUrl);
      setError(null);
      setLoading(true);
      setPlaying(true);
      return;
    }

    const recoverable =
      code === undefined ||
      code === 0 ||
      code === MediaError.MEDIA_ERR_NETWORK ||
      code === MediaError.MEDIA_ERR_DECODE ||
      code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED;

    // A downloaded item can fail once when the app resumes or reopens because
    // the webview dropped its loopback connection. Mint a new loopback URL and
    // reload once before treating the file as missing or unsupported.
    if (
      recoverable &&
      item &&
      item.localPath &&
      source?.startsWith("http://127.0.0.1") &&
      localFallbackRef.current !== item.id
    ) {
      const localPath = item.localPath;
      localFallbackRef.current = item.id;
      rememberPosition();
      loadedItemRef.current = null;
      setError(null);
      setLoading(true);
      setPlaying(true);
      void api
        .localMediaUrl(localPath, { fresh: true })
        .then((url) => {
          if (localFallbackRef.current !== item.id) return;
          setSource(url);
        })
        .catch(() => {
          if (localFallbackRef.current !== item.id) return;
          fail("The downloaded file could not be opened. It may have been moved or deleted.");
        });
      return;
    }

    // A provider-backed loopback source can fail because a cached direct URL
    // or token expired. Re-resolve once, bypassing the provider metadata
    // cache, before treating the error as a codec problem.
    if (
      recoverable &&
      item &&
      source?.startsWith("http://127.0.0.1") &&
      !item.localPath &&
      needsMediaResolution(item.url) &&
      providerFallbackRef.current !== item.id
    ) {
      providerFallbackRef.current = item.id;
      rememberPosition();
      loadedItemRef.current = null;
      setError(null);
      setLoading(true);
      setPlaying(true);
      void withProviderPassword(item.url, () => api.resolveMedia(item.url, true))
        .then((media) => {
          if (providerFallbackRef.current !== item.id) return;
          setSource(media.url);
        })
        .catch((providerError) => {
          if (providerFallbackRef.current !== item.id) return;
          fail(playbackErrorMessage(providerError, providerForUrl(item.url)));
        });
      return;
    }

    const directUrl = item?.downloadUrl ?? item?.url;
    const canProxy =
      Boolean(item) &&
      Boolean(directUrl?.startsWith("https://")) &&
      !item?.localPath &&
      !isHlsUrl(item?.url ?? "") &&
      !source?.startsWith("http://127.0.0.1") &&
      (code === undefined ||
        code === 0 ||
        code === MediaError.MEDIA_ERR_ABORTED ||
        code === MediaError.MEDIA_ERR_NETWORK ||
        code === MediaError.MEDIA_ERR_DECODE ||
        code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED);

    const message =
      code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED
        ? UNSUPPORTED_MEDIA
        : code === MediaError.MEDIA_ERR_NETWORK
          ? INTERRUPTED_MEDIA
          : code === MediaError.MEDIA_ERR_DECODE
            ? "The media stream could not be decoded. Retrying may help if the file was interrupted."
            : GENERIC_MEDIA_ERROR;

    if (canProxy && item && directUrl) {
      rememberPosition();
      proxyFallbackRef.current = item.id;
      loadedItemRef.current = null;
      setError(null);
      setLoading(true);
      setPlaying(true);
      void withProviderPassword(directUrl, () => api.resolveMedia(directUrl))
        .then((media) => {
          if (proxyFallbackRef.current !== item.id) return;
          setSource(media.url);
        })
        .catch((proxyError) => {
          if (proxyFallbackRef.current !== item.id) return;
          fail(
            playbackErrorMessage(proxyError, providerForUrl(item.url)),
          );
        });
      return;
    }

    if (
      settings.transcodeMedia &&
      item &&
      item.url.startsWith("https://") &&
      (code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED ||
        code === MediaError.MEDIA_ERR_DECODE)
    ) {
      loadedItemRef.current = null;
      // Keep the position like the provider and proxy fallbacks do, so the
      // transcoded source resumes where playback failed.
      rememberPosition();
      void startTranscode().then((attempted) => {
        // A transcode was already attempted for this item and its output
        // failed the same way. Surface the error instead of leaving an
        // endless loading spinner with no retry.
        if (!attempted) fail(message);
      });
      return;
    }

    fail(message);
  }, [
    hlsFallbackRef,
    item,
    localFallbackRef,
    loadedItemRef,
    providerFallbackRef,
    proxyFallbackRef,
    resumeRef,
    setError,
    setLoading,
    setPlaying,
    setSource,
    settings.transcodeMedia,
    source,
    startTranscode,
    toast,
    videoRef,
  ]);

  return { onLoadedMetadata, onError, retry };
}
