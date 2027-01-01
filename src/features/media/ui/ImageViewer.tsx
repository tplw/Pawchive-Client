import { useReadingPosition } from "../model/readingPosition";
import {
  BookOpen,
  ChevronLeft,
  ChevronRight,
  LoaderCircle,
  Maximize,
  Minimize,
  X,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { cn } from "../../../shared/lib/format";
import { useFullscreen } from "../../../shared/lib/useFullscreen";
import { useStatusBarHidden } from "../../../shared/lib/useStatusBarHidden";
import { useIsLandscape, useMediaRotation } from "../../../shared/lib/orientation";
import { isIos, isMobile } from "../../../shared/lib/platform";
import { useAppStore } from "../../../app/store";
import type { Attachment } from "../../../shared/types";
import { Button, IconButton, lockBodyScroll, unlockBodyScroll } from "../../../shared/ui";
import { cachedImagePrefetched, isImagePrefetched, markImagePrefetched } from "../model/imagePrefetch";
import { oversizedImage, useComicPrefetch } from "../model/useComicPrefetch";
import { rememberDimensions } from "../model/metadata";
import { useImageViewerSource } from "../model/useImageViewerSource";
import { useImageViewerGestures } from "../model/useImageViewerGestures";
import { useImageViewerKeyboard } from "../model/useImageViewerKeyboard";
import { useImageViewerWheel } from "../model/useImageViewerWheel";

export function ImageViewer({
  images,
  index,
  onIndexChange,
  onClose,
  readingPost,
  offlineOnly = false,
  comicMode = false,
  onToggleComicMode,
  onNextPost,
  onPreviousPost,
  comicLoading = false,
  comicPreviousLoading = false,
  prefetchCount = 0,
  prefetchDirection = "next",
}: {
  images: Attachment[];
  index: number;
  onIndexChange: (index: number) => void;
  onClose: () => void;
  readingPost?: number;
  offlineOnly?: boolean;
  comicMode?: boolean;
  onToggleComicMode?: () => void;
  onNextPost?: () => void;
  onPreviousPost?: () => void;
  comicLoading?: boolean;
  comicPreviousLoading?: boolean;
  prefetchCount?: number;
  prefetchDirection?: "next" | "previous";
}) {
  const { fullscreen, releaseFullscreen, toggleFullscreen } = useFullscreen();
  const close = useCallback(() => {
    releaseFullscreen();
    onClose();
  }, [releaseFullscreen, onClose]);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [loaded, setLoaded] = useState<{ src: string; image: Attachment } | null>(null);
  const [previewLoaded, setPreviewLoaded] = useState<string>();
  const [showLoading, setShowLoading] = useState(false);
  const isLandscape = useIsLandscape();
  const cacheMedia = useAppStore((state) => state.settings.cacheMedia);
  const previousAutoHide = useRef(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const decoding = useRef(false);
  const previousFocus = useRef<HTMLElement | null>(null);
  const image = images[index];
  const autoHideControls = isLandscape && (isMobile || fullscreen);
  useMediaRotation(Boolean(image));
  useStatusBarHidden(Boolean(image) && isLandscape);
  const { displaySrc, thumbnailUrl, progress, failed, fetched, handleImageError, retry } =
    useImageViewerSource({ image, cacheMedia, offlineOnly });
  const imageLoaded = loaded?.image === image && loaded?.src === displaySrc;
  const { zoom, setZoom, pan, setPan } = useReadingPosition(
    readingPost, image, imageLoaded && !failed && displaySrc !== thumbnailUrl,
  );

  useLayoutEffect(() => {
    const element = imageRef.current;
    if (!element || !image || !displaySrc) return;
    const ready = () => setLoaded({ src: displaySrc, image });
    if (isIos && displaySrc !== thumbnailUrl && element.decode) {
      // WebKit may fire load before a large page is ready to paint.
      let active = true;
      decoding.current = true;
      void element.decode().then(() => {
        if (active) ready();
      }, () => {
        if (!active) return;
        decoding.current = false;
        if (element.complete && element.naturalWidth > 0) ready();
      });
      return () => {
        active = false;
        decoding.current = false;
      };
    }
    if (element.complete && element.naturalWidth > 0) ready();
  }, [displaySrc, image, thumbnailUrl]);

  const transferLabel = progress === null ? null : progress === 0 ? "Fetching image…" : `${progress}%`;
  const preview = isIos && !imageLoaded && !failed && displaySrc !== thumbnailUrl ? thumbnailUrl : undefined;
  const waitingForImage = !failed && !imageLoaded && !fetched && !(preview && previewLoaded === preview);
  useLayoutEffect(() => {
    setShowLoading(false);
    if (!waitingForImage) return;
    // Mobile decoders can spend several frames on a large, already fetched
    // page. Keep a longer fallback in case the browser evicted the bytes.
    const recentlyFetched = image?.url && (isImagePrefetched(image.url) || cachedImagePrefetched(image.url));
    const timer = window.setTimeout(() => setShowLoading(true), recentlyFetched ? 1200 : 180);
    return () => window.clearTimeout(timer);
  }, [image?.url, image?.localPath, index, waitingForImage]);

  const goNext = useCallback(() => {
    if (index < images.length - 1) {
      onIndexChange(index + 1);
      return;
    }
    if (comicMode) {
      if (comicLoading || comicPreviousLoading) return;
      if (onNextPost) onNextPost();
      return;
    }
    onIndexChange(0);
  }, [
    comicLoading,
    comicPreviousLoading,
    comicMode,
    images.length,
    index,
    onIndexChange,
    onNextPost,
  ]);
  const goPrevious = useCallback(() => {
    if (index > 0) {
      onIndexChange(index - 1);
      return;
    }
    if (comicMode && onPreviousPost && !comicLoading && !comicPreviousLoading) {
      onPreviousPost();
      return;
    }
    if (!comicMode) onIndexChange(images.length - 1);
  }, [
    comicLoading,
    comicMode,
    comicPreviousLoading,
    images.length,
    index,
    onIndexChange,
    onPreviousPost,
  ]);
  const showPrevious =
    index > 0 ||
    (comicMode && Boolean(onPreviousPost)) ||
    (!comicMode && images.length > 1);
  const showNext =
    index < images.length - 1 ||
    (comicMode && Boolean(onNextPost)) ||
    (!comicMode && images.length > 1);
  const previousIsPost = comicMode && index === 0 && Boolean(onPreviousPost);
  const nextIsPost =
    comicMode &&
    index === images.length - 1 &&
    Boolean(onNextPost);

  const gestures = useImageViewerGestures({
    zoom,
    pan,
    setZoom,
    setPan,
    onNext: goNext,
    onPrevious: goPrevious,
    onToggleControls: () => setControlsVisible((visible) => !visible),
  });
  useImageViewerKeyboard({
    rootRef,
    onNext: goNext,
    onPrevious: goPrevious,
    onClose: close,
    setZoom,
    setPan,
  });
  useImageViewerWheel({ rootRef, zoom, setZoom, setPan });

  useComicPrefetch(images, index, comicMode && !offlineOnly ? prefetchCount : 0, prefetchDirection, cacheMedia);

  useEffect(() => {
    if (previousAutoHide.current && !autoHideControls) {
      setControlsVisible(true);
    }
    previousAutoHide.current = autoHideControls;
  }, [autoHideControls]);

  useEffect(() => {
    if (!autoHideControls || !controlsVisible) return;
    const timer = window.setTimeout(() => setControlsVisible(false), 4000);
    return () => window.clearTimeout(timer);
  }, [autoHideControls, controlsVisible, index, zoom]);

  useEffect(() => {
    previousFocus.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    lockBodyScroll();
    const timer = window.setTimeout(() => rootRef.current?.focus(), 30);
    return () => {
      window.clearTimeout(timer);
      unlockBodyScroll();
      const target = previousFocus.current;
      if (target?.isConnected) {
        window.setTimeout(() => target.focus(), 0);
      }
    };
  }, []);

  if (!image) return null;
  const backdrop = isMobile || oversizedImage(image.localPath || image.url) ? thumbnailUrl : displaySrc;

  const transform = `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`;

  return createPortal(
    <div
      ref={rootRef}
      tabIndex={-1}
      className="fixed inset-0 z-[90] touch-none overflow-hidden bg-black text-white outline-none animate-fade-in"
      data-modal-open="true"
      role="dialog"
      aria-modal="true"
      aria-label="Image viewer"
      onClick={gestures.onRootClick}
      onTouchStart={gestures.onTouchStart}
      onTouchMove={gestures.onTouchMove}
      onTouchEnd={gestures.onTouchEnd}
      onTouchCancel={gestures.onTouchCancel}
    >
      {backdrop && !failed ? (
        <img
          key={`backdrop:${backdrop}`}
          src={backdrop}
          decoding="async"
          alt=""
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 h-full w-full scale-110 object-cover opacity-35 blur-2xl"
          draggable={false}
        />
      ) : null}

      <div className="absolute inset-0 flex items-center justify-center overflow-hidden">
        {preview && (
          <img
            key={preview}
            src={preview}
            alt=""
            aria-hidden="true"
            draggable={false}
            className="pointer-events-none absolute h-full w-full object-contain"
            style={{ transform, opacity: previewLoaded === preview ? 1 : 0 }}
            onLoad={() => setPreviewLoaded(preview)}
          />
        )}
        {displaySrc && !failed ? (
          <img
            key={isIos ? image.localPath || image.url : displaySrc}
            fetchPriority={isIos && displaySrc !== thumbnailUrl ? "high" : "auto"}
            ref={imageRef}
            src={displaySrc}
            alt={image.name}
            className="max-h-full max-w-full select-none object-contain"
            style={{
              transform,
              opacity: isIos && !imageLoaded ? 0 : 1,
            }}
            draggable={false}
            decoding="async"
            onLoad={({ currentTarget }) => {
              if (displaySrc === thumbnailUrl) setPreviewLoaded(thumbnailUrl);
              if (displaySrc !== thumbnailUrl) {
                rememberDimensions(image.localPath || image.url, currentTarget.naturalWidth, currentTarget.naturalHeight);
              }
              if (displaySrc === image.url) markImagePrefetched(image.url);
              if (!decoding.current) setLoaded({ src: displaySrc, image });
            }}
            onError={handleImageError}
          />
        ) : failed ? (
          <div className="px-6 text-center">
            <p className="text-sm font-medium text-white/80">
              This image could not be loaded
            </p>
            <p className="mt-1 text-xs text-white/45">{image.name}</p>
            {image.localPath && (
              <Button className="mt-4" onClick={retry}>Retry image</Button>
            )}
          </div>
        ) : null}
        {waitingForImage && showLoading ? (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <div className="flex flex-col items-center gap-2 rounded-xl border border-white/10 bg-black/45 px-4 py-3 text-white/70 backdrop-blur-sm">
              <LoaderCircle className="h-5 w-5 animate-spin" />
              <span className="text-[10px]">
                {transferLabel ?? (!displaySrc ? "Fetching image…" : comicMode ? "Loading page…" : "Loading image…")}
              </span>
            </div>
          </div>
        ) : null}
      </div>

      {controlsVisible ? (
        <div className="pointer-events-none absolute inset-x-0 top-0 flex items-start justify-between gap-3 bg-gradient-to-b from-black/80 to-transparent px-4 pb-10 pt-[calc(env(safe-area-inset-top)+0.75rem)]">
          <div className="min-w-0">
            <div className="flex min-w-0 items-center gap-2">
              <p className="truncate text-xs font-medium text-white/90">
                {image.name}
              </p>
              {!failed && transferLabel ? (
                <span className="shrink-0 text-[10px] tabular-nums text-white/55">
                  {transferLabel}
                </span>
              ) : null}
            </div>
            <p className="mt-0.5 text-[9px] uppercase tracking-[0.16em] text-white/40">
              {index + 1} / {images.length}
              {zoom > 1 ? ` · ${Math.round(zoom * 100)}%` : ""}
            </p>
          </div>
          <div className="pointer-events-auto flex items-center gap-1">
            {onToggleComicMode ? (
              <IconButton
                label={comicMode ? "Comic mode on" : "Comic mode"}
                icon={BookOpen}
                size="sm"
                active={comicMode}
                aria-pressed={comicMode}
                iconClassName={comicMode ? "text-accent" : undefined}
                className={cn(
                  !comicMode &&
                    "text-white/75 hover:bg-white/10 hover:text-white",
                )}
                onClick={onToggleComicMode}
              />
            ) : null}
            {!isMobile ? (
              <IconButton
                label={fullscreen ? "Exit fullscreen" : "Fullscreen"}
                icon={fullscreen ? Minimize : Maximize}
                size="sm"
                className="text-white/75 hover:bg-white/10 hover:text-white"
                onClick={() => void toggleFullscreen()}
              />
            ) : null}
            <IconButton
              label="Close viewer"
              icon={X}
              size="sm"
              className="text-white/75 hover:bg-white/10 hover:text-white"
              onClick={close}
            />
          </div>
        </div>
      ) : null}

      {controlsVisible && showPrevious ? (
        <button
          type="button"
          aria-label={previousIsPost ? "Previous post" : "Previous image"}
          onClick={goPrevious}
          disabled={(comicLoading || comicPreviousLoading) && previousIsPost}
          className="absolute left-3 top-1/2 z-10 grid h-11 w-11 -translate-y-1/2 place-items-center rounded-full border border-white/10 bg-black/35 text-white/70 backdrop-blur transition hover:bg-black/65 hover:text-white disabled:cursor-wait disabled:opacity-60"
        >
          {previousIsPost && comicPreviousLoading ? (
            <LoaderCircle className="h-5 w-5 animate-spin" />
          ) : (
            <ChevronLeft className="h-5 w-5" />
          )}
        </button>
      ) : null}
      {controlsVisible && showNext ? (
        <button
          type="button"
          aria-label={nextIsPost ? "Next post" : "Next image"}
          onClick={goNext}
          disabled={(comicLoading || comicPreviousLoading) && nextIsPost}
          className="absolute right-3 top-1/2 z-10 grid h-11 w-11 -translate-y-1/2 place-items-center rounded-full border border-white/10 bg-black/35 text-white/70 backdrop-blur transition hover:bg-black/65 hover:text-white disabled:cursor-wait disabled:opacity-60"
        >
          {nextIsPost && comicLoading ? (
            <LoaderCircle className="h-5 w-5 animate-spin" />
          ) : (
            <ChevronRight className="h-5 w-5" />
          )}
        </button>
      ) : null}
    </div>,
    document.body,
  );
}
