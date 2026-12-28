import { AutomaticPlan } from "../model/automaticPlayback";
import { bufferReporter } from "../model/bufferReporter";
import { GestureSurface } from "./GestureSurface";
import { PlaybackConnection, useStreamHealth } from "../model/useStreamHealth";
import { playbackStats, recordPlaybackFailure, type TrackInfo } from "../model/diagnostics";
import { canFloat, togglePicture } from "../model/picture";
import { useNativePlayback, wantsNativePlayback } from "../model/useNativePlayback";
import { useNextMetadata } from "../model/useNextMetadata";
import { useMediaLease } from "../../../shared/lib/useMediaLease";
import { Lock, Unlock, Music2, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../../shared/api";
import { useIsLandscape } from "../../../shared/lib/orientation";
import { isIos, isMobile, supportsNativePlayback } from "../../../shared/lib/platform";
import { navigate } from "../../../shared/lib/router";
import { useAppStore } from "../../../app/store";
import {
  isPlayableMediaKind,
  playbackProgressKey,
} from "../model/queue";
import { usePlayerStore } from "../model/store";
import type { PlaylistItemInput, QueueItem } from "../../../shared/types";

import { Button, IconButton } from "../../../shared/ui";
import { PlaylistPicker } from "../../playlists/ui/PlaylistPicker";
import {
  CompactControls,
  ExpandedControls,
} from "./Controls";
import { CompactQueuePanel, QueuePanel } from "./Queue";
import { PlayerStage } from "./Stage";
import { useMediaSession } from "../model/useMediaSession";
import { usePlayerKeyboard } from "../model/usePlayerKeyboard";
import { useSeekEvent } from "../model/useSeekEvent";
import { useFullscreen } from "../../../shared/lib/useFullscreen";
import { useMediaSource } from "../model/useMediaSource";
import { usePlaybackProgress } from "../model/usePlaybackProgress";
import { useVlc } from "../model/useVlc";
import { useTranscode } from "../model/useTranscode";

function PlaybackStats({ item, native, track, speed, stream }: {
  item: QueueItem; native: boolean; track: TrackInfo; speed: number; stream: string;
}) {
  const currentTime = usePlayerStore((state) => state.currentTime);
  const duration = usePlayerStore((state) => state.duration);
  const buffered = usePlayerStore((state) => state.buffered);
  return (
    <output aria-label="Playback statistics" aria-live="off"
      className="pointer-events-none absolute left-3 z-20 whitespace-pre rounded-lg bg-black/80 px-3 py-2 font-mono text-[11px] leading-relaxed text-white"
      style={{ top: "calc(env(safe-area-inset-top, 0px) + 4rem)" }}>
      {playbackStats(item, native, track, duration, currentTime, buffered, speed)}
      {stream && "\n" + stream}
    </output>
  );
}

export function Player() {
  const videoRef = useRef<HTMLVideoElement>(null);
  const stageContainerRef = useRef<HTMLDivElement>(null);
  const resumeRef = useRef(0);
  // Which queue item the media element currently holds. `progressKey` can
  // change before the element has switched sources, so seek/save operations
  // must confirm the element really belongs to the item they refer to.
  const loadedItemRef = useRef<string | null>(null);
  const [resolved, setResolved] = useState<{ id: string; url: string } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [videoAspect, setVideoAspect] = useState<number | null>(null);
  const [videoReady, setVideoReady] = useState(false);
  const [stageBounds, setStageBounds] = useState({ width: 0, height: 0 });
  const [controlsVisible, setControlsVisible] = useState(true);
  const [locked, setLocked] = useState(false);
  const [showQueue, setShowQueue] = useState(false);
  const isLandscape = useIsLandscape();
  const [playlistItem, setPlaylistItem] = useState<PlaylistItemInput | null>(null);

  const queue = usePlayerStore((state) => state.queue);
  const currentId = usePlayerStore((state) => state.currentId);
  const playing = usePlayerStore((state) => state.playing);
  const volume = usePlayerStore((state) => state.volume);
  const muted = usePlayerStore((state) => state.muted);
  const speed = usePlayerStore((state) => state.speed);
  const expanded = usePlayerStore((state) => state.expanded);

  const setExpanded = usePlayerStore((state) => state.setExpanded);
  const setPlaying = usePlayerStore((state) => state.setPlaying);
  const setPosition = usePlayerStore((state) => state.setPosition);
  const setDuration = usePlayerStore((state) => state.setDuration);
  const setVolume = usePlayerStore((state) => state.setVolume);
  const setSpeed = usePlayerStore((state) => state.setSpeed);
  const next = usePlayerStore((state) => state.next);
  const previous = usePlayerStore((state) => state.previous);
  const clear = usePlayerStore((state) => state.clear);

  const settings = useAppStore((state) => state.settings);
  const saveSettings = useAppStore((state) => state.saveSettings);
  const lastSaved = useRef({
    volume: settings.volume,
    speed: settings.playbackSpeed,
  });

  useEffect(() => {
    setVolume(settings.volume);
    setSpeed(settings.playbackSpeed);
  }, [settings.playbackSpeed, settings.volume, setSpeed, setVolume]);

  const item = useMemo(() => {
    const current = queue.find((entry) => entry.id === currentId) ?? null;
    return current && isPlayableMediaKind(current.mediaKind) ? current : null;
  }, [queue, currentId]);
  // A selection changes during render, before the resolution effect runs.
  // Never pass the outgoing URL to the new item's playback effect.
  const itemId = item?.id;
  const source = resolved && resolved.id === itemId ? resolved.url : null;
  const setSource = useCallback((url: string | null) => {
    setResolved(itemId && url ? { id: itemId, url } : null);
  }, [itemId]);
  const progressKey = item ? playbackProgressKey(item) : null;
  const progressKeys = useMemo(
    () =>
      [...new Set([progressKey, item?.filePath, item?.localPath])].filter(
        (key): key is string => Boolean(key),
      ),
    [item?.filePath, item?.localPath, progressKey],
  );
  const isAudio = item?.mediaKind === "audio";
  const pendingSeek = useSeekEvent(videoRef, loadedItemRef);
  const connection = useMemo(() => item && !item.offlineOnly && !item.localPath
    ? new PlaybackConnection() : undefined, [item]);
  const recover = useRef<(() => void) | null>(null);
  const plan = useMemo(() => item && settings.playbackEngine === "automatic" && supportsNativePlayback
    ? new AutomaticPlan(item) : undefined, [item, settings.playbackEngine]);
  const [triedWeb, setTriedWeb] = useState<AutomaticPlan>();
  const webFirst = plan?.webFirst && triedWeb !== plan;
  const nativePlayback = useNativePlayback({
    recover, connection,
    itemId, source, progressKeys, resumeRef, pendingSeek, videoRef, audio: isAudio,
    engine: webFirst ? "webView" : settings.playbackEngine,
  });
  const useNative = nativePlayback.native;

  const retryNative = nativePlayback.retry;
  const { fullscreen, releaseFullscreen, toggleFullscreen } = useFullscreen();
  const { startTranscode, resetTranscode, transcodeText } = useTranscode({
    item,
    setSource,
    setLoading,
    setError,
    setPlaying,
  });
  const { onLoadedMetadata, onLoadedData, onError, retry, codecFailure, dismissVlc } = useMediaSource({
    item,
    connection,
    videoRef,
    pendingSeek,
    preferNative: wantsNativePlayback(settings.playbackEngine, supportsNativePlayback),
    tryOtherEngine: () => {
      if (!plan || !itemId || usePlayerStore.getState().currentId !== itemId) return false;
      plan.reject();
      if (!webFirst) return false;
      const video = videoRef.current;
      if (video && loadedItemRef.current === itemId && !video.seeking && Number.isFinite(video.currentTime)) {
        pendingSeek.current = { id: itemId, time: video.currentTime };
      }
      loadedItemRef.current = null;
      video?.pause();
      setLoading(true);
      setTriedWeb(plan);
      return true;
    },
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
  });
  useEffect(() => {
    const video = videoRef.current;
    if (useNative || !video || !source?.startsWith("http://127.0.0.1:")) return;
    const reportBuffer = bufferReporter(source);
    const report = () => {
      if (video.src !== source || (video.currentSrc && video.currentSrc !== source)) return;
      let ahead = 0;
      const ranges = video.buffered;
      for (let i = 0; !video.seeking && i < ranges.length; i++) {
        if (ranges.start(i) <= video.currentTime && video.currentTime < ranges.end(i)) {
          ahead = Math.floor((ranges.end(i) - video.currentTime) / (video.playbackRate || 1));
          break;
        }
      }
      reportBuffer(ahead, video.duration, video.playbackRate || 1);
    };
    const events = ["timeupdate", "progress", "waiting", "seeking", "play", "pause", "durationchange", "ratechange"];
    events.forEach((name) => video.addEventListener(name, report));
    return () => events.forEach((name) => video.removeEventListener(name, report));
  }, [source, useNative, videoRef]);

  const following = useMemo(() => {
    const index = queue.findIndex(entry => entry.id === itemId);
    return index >= 0 ? queue[index+1] : undefined;
  }, [queue,itemId]);
  useNextMetadata(videoRef.current, source, following, settings.autoplayNext && playing && (!useNative || !nativePlayback.waiting), useNative, settings.cacheMedia);
  useMediaLease(source ?? codecFailure?.url ?? null);
  const playVlc = useVlc(
    codecFailure?.url ?? null, item, settings.showVlcButton, () => dismissVlc(codecFailure),
  );
  const { saveProgress, onTimeUpdate, onProgress } = usePlaybackProgress({
    item: useNative ? null : item,
    videoRef,
    loadedItemRef,
    progressKey,
    progressKeys,
    resumeRef,
    setPosition,
  });
  const autoHideControls =
    expanded && !isAudio && (fullscreen || (isMobile && isLandscape));
  const hideStatusBar =
    isIos && expanded && !isAudio && (isLandscape || fullscreen);

  useEffect(() => {
    if (!isIos) return;
    void api.setStatusBarHidden(hideStatusBar).catch(() => undefined);
  }, [hideStatusBar]);

  useEffect(() => {
    if (!isIos) return;
    return () => {
      void api.setStatusBarHidden(false).catch(() => undefined);
    };
  }, []);

  useEffect(() => {
    if (!expanded) return;
    const container = stageContainerRef.current;
    if (!container) return;
    const update = () =>
      setStageBounds({
        width: container.clientWidth,
        height: Math.max(0, container.clientHeight),
      });
    update();
    const observer =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(update)
        : null;
    observer?.observe(container);
    window.addEventListener("resize", update);
    window.addEventListener("orientationchange", update);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", update);
      window.removeEventListener("orientationchange", update);
    };
  }, [expanded]);

  useEffect(() => {
    setControlsVisible(true);
    setLocked(false);
  }, [expanded, item?.id]);
  useEffect(() => {
    if (!autoHideControls) setControlsVisible(true);
  }, [autoHideControls]);

  useEffect(() => {
    // The buffering indicator lives in the controls, so keep them visible
    // while the stream is stalled.
    if (playing && (useNative ? nativePlayback.waiting : loading)) setControlsVisible(true);
  }, [loading, playing, useNative, nativePlayback.waiting]);

  const buffering = playing && (useNative && source ? nativePlayback.waiting : loading);
  const refreshSource = useCallback(() => {
    if (itemId && !pendingSeek.current) {
      const video = videoRef.current;
      const time = !useNative && loadedItemRef.current === itemId && video && !video.seeking
        ? video.currentTime : usePlayerStore.getState().currentTime;
      if (Number.isFinite(time) && time > 0) pendingSeek.current = { id: itemId, time };
    }
    retry();
  }, [itemId, pendingSeek, retry, useNative]);
  useEffect(() => { recover.current = refreshSource; }, [refreshSource]);
  useEffect(() => {
    if (!autoHideControls || !controlsVisible || showQueue || buffering) return;
    const timer = window.setTimeout(() => setControlsVisible(false), 4000);
    return () => window.clearTimeout(timer);
  }, [autoHideControls, controlsVisible, showQueue, item?.id, buffering]);

  useEffect(() => {
    const closeQueue = () => setShowQueue(false);
    window.addEventListener("pawchive:close-queue", closeQueue);
    window.addEventListener("hashchange", closeQueue);
    return () => {
      window.removeEventListener("pawchive:close-queue", closeQueue);
      window.removeEventListener("hashchange", closeQueue);
    };
  }, []);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.volume = muted ? 0 : volume;
    video.muted = muted;
  }, [volume, muted]);

  useEffect(() => {
    const video = videoRef.current;
    if (video) video.playbackRate = speed;
  }, [speed]);

  const playAttempt = useRef(0);
  const requestPlayback = useCallback(() => {
    const video = videoRef.current;
    if (useNative || connection?.pending || !video || !source || !itemId || !usePlayerStore.getState().playing) return;
    const attempt = ++playAttempt.current;
    void video.play().catch((reason: unknown) => {
      const state = usePlayerStore.getState();
      if (
        attempt !== playAttempt.current || videoRef.current !== video ||
        state.currentId !== itemId || !state.playing || video.src !== source
      ) return;
      // Decode failures use the media element's error recovery path.
      if (reason instanceof DOMException && reason.name === "NotSupportedError") return;
      setLoading(false);
      setPlaying(false);
      if (!(reason instanceof DOMException && reason.name === "AbortError")) {
        useAppStore.getState().toast("info", "Playback paused", "Press Play to retry.");
      }
    });
  }, [itemId, source, setPlaying, useNative, connection]);

  const stream = useStreamHealth({
    connection,
    id: itemId, source, video: videoRef, native: useNative, waiting: buffering,
    diagnostics: settings.playbackStats && expanded, play: requestPlayback, retry: refreshSource,
    stop: message => {
      setPlaying(false);
      setLoading(false);
      setError(message);
    },
  });
  useEffect(() => {
    if (playing && !useNative) requestPlayback();
    else {
      playAttempt.current++;
      videoRef.current?.pause();
    }
  }, [playing, requestPlayback, useNative]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (
        lastSaved.current.volume === volume &&
        lastSaved.current.speed === speed
      ) {
        return;
      }
      lastSaved.current = { volume, speed };
      void saveSettings({ volume, playbackSpeed: speed });
    }, 900);
    return () => window.clearTimeout(timer);
  }, [volume, speed, saveSettings]);

  useMediaSession(item);

  const forcePlayback = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    if (video.ended) {
      try {
        video.currentTime = 0;
      } catch {
        // Ignore seek errors and let play() decide.
      }
    }
    requestPlayback();
  }, [requestPlayback]);

  const togglePlayback = useCallback(() => {
    if (connection?.pending) {
      usePlayerStore.getState().toggle();
      return;
    }
    if (nativePlayback.error) {
      setPlaying(true);
      refreshSource();
      return;
    }
    if (useNative) {
      retryNative();
      usePlayerStore.getState().toggle();
      return;
    }
    const video = videoRef.current;
    if (!video) {
      usePlayerStore.getState().toggle();
      return;
    }
    // Use the actual element state, not just the store. If the UI and media
    // element ever drift out of sync, the first press still forces playback.
    if (video.paused) {
      setPlaying(true);
      forcePlayback();
    } else {
      setPlaying(false);
      video.pause();
    }
  }, [connection, forcePlayback, nativePlayback.error, refreshSource, retryNative, setPlaying, useNative]);

  const collapse = useCallback(() => {
    saveProgress();
    setShowQueue(false);
    releaseFullscreen();
    setExpanded(false);
  }, [releaseFullscreen, saveProgress, setExpanded]);

  const toggleExpanded = useCallback(() => {
    if (usePlayerStore.getState().expanded) {
      collapse();
    } else {
      setExpanded(true);
    }
  }, [collapse, setExpanded]);

  usePlayerKeyboard({
    togglePlayback,
    onToggleExpanded: toggleExpanded,
    onCollapse: collapse,
  });

  const stopPlayback = useCallback(() => {
    saveProgress();
    clear();
  }, [clear, saveProgress]);

  useEffect(() => {
    if (!error || !itemId || usePlayerStore.getState().currentId !== itemId) return;
    const video = videoRef.current;
    recordPlaybackFailure(source ? "webView" : "source", {
      width: video?.videoWidth, height: video?.videoHeight,
    }, video?.error?.code);
  }, [error, itemId, source]);

  if (!item) {
    return expanded ? (
      <div className="fixed inset-0 z-[80] grid place-items-center bg-[#0b0910] text-white">
        <div className="text-center">
          <div className="mx-auto grid h-16 w-16 place-items-center rounded-2xl bg-white/6 text-white/40">
            <Music2 className="h-7 w-7" />
          </div>
          <p className="mt-4 text-sm font-medium">Nothing is playing</p>
          <p className="mt-1 text-xs text-white/45">
            Open a post and play an audio or video attachment.
          </p>
          <Button
            variant="secondary"
            className="mt-4"
            onClick={collapse}
          >
            Close player
          </Button>
        </div>
      </div>
    ) : null;
  }

  const openOriginalPost = () => {
    if (!item.postId) return;
    if (expanded) collapse();
    navigate({
      name: "post",
      service: item.service,
      creatorId: item.creatorId,
      postId: item.postId,
    });
  };

  const openCreator = () => {
    if (!item.service || !item.creatorId) return;
    if (expanded) collapse();
    navigate({
      name: "creator",
      service: item.service,
      creatorId: item.creatorId,
    });
  };

  const stageAspect = useNative ? nativePlayback.aspect || 16 / 9 : videoAspect ?? 16 / 9;
  let stageWidth = stageBounds.width;
  let stageHeight = stageWidth / stageAspect;
  if (stageBounds.height > 0 && stageHeight > stageBounds.height) {
    stageHeight = stageBounds.height;
    stageWidth = stageHeight * stageAspect;
  }
  const videoStageStyle =
    expanded && !isAudio
      ? stageWidth > 0 && stageHeight > 0
        ? {
            width: `${Math.floor(stageWidth)}px`,
            height: `${Math.floor(stageHeight)}px`,
          }
        : { width: "100%", aspectRatio: "16 / 9" }
      : undefined;

  const onVideoClick = () => {
    if (expanded) {
      if (isAudio) return;
      if (showQueue) {
        setShowQueue(false);
        return;
      }
      // Pressing the media always toggles the controls in the expanded
      // player, including desktop fullscreen where auto-hide is optional.
      setControlsVisible((visible) => !visible);
      return;
    }
    setExpanded(true);
  };

  const mediaStage = (
    <PlayerStage
      expanded={expanded}
      isAudio={isAudio}
      item={item}
      videoRef={videoRef}
      source={useNative ? null : source}
      error={nativePlayback.error ?? error}
      videoReady={useNative ? nativePlayback.aspect > 0 : videoReady}
      videoStageStyle={videoStageStyle}
      onLoadedMetadata={onLoadedMetadata}
      onLoadedData={onLoadedData}
      onDurationChange={(nextDuration) => {
        if (loadedItemRef.current === item.id) setDuration(nextDuration);
      }}
      onTimeUpdate={() => {
        onTimeUpdate();
        const video = videoRef.current;
        if (video && nativePlayback.frameFallback && loadedItemRef.current === item.id &&
            video.getAttribute("src") === source && (!video.currentSrc || video.currentSrc === video.src)) {
          plan?.confirm(video);
        }
      }}
      onProgress={onProgress}
      onWaiting={() => {
        if (loadedItemRef.current === item.id) setLoading(true);
      }}
      onStalled={() => {
        // WebKit also emits stalled when it has filled its forward buffer.
        const video = videoRef.current;
        if (playing && loadedItemRef.current === item.id && video &&
            video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) setLoading(true);
      }}
      onCanPlay={() => {
        if (loadedItemRef.current !== item.id) return;
        setLoading(false);
        const video = videoRef.current;
        if (video && usePlayerStore.getState().playing && video.paused) {
          requestPlayback();
        }
      }}
      onPlaying={() => {
        if (loadedItemRef.current !== item.id) return;
        setLoading(false);
        setPlaying(true);
      }}
      onPlay={() => {
        if (loadedItemRef.current === item.id) setPlaying(true);
      }}
      onPause={() => {
        // A pause queued before a rapid resume no longer describes the element.
        if (useNative || connection?.pending || !videoRef.current?.paused) return;
        if (loadedItemRef.current !== item.id) return;
        setPlaying(false);
        saveProgress();
      }}
      onEnded={() => {
        if (loadedItemRef.current !== item.id) return;
        saveProgress();
        const state = usePlayerStore.getState();
        const index = state.queue.findIndex(
          (entry) => entry.id === state.currentId,
        );
        if (
          settings.autoplayNext &&
          index >= 0 &&
          index < state.queue.length - 1
        ) {
          state.next(true);
        } else {
          state.setPlaying(false);
        }
      }}
      onError={useNative ? () => undefined : onError}
      onClick={onVideoClick}
      onVlc={playVlc}
      onRetry={() => {
        resetTranscode();
        setPlaying(true);
        refreshSource();
      }}
    />
  );

  const openPlaylistPicker = () =>
    setPlaylistItem({
      service: item.service,
      creatorId: item.creatorId,
      postId: item.postId,
      mediaPath: item.filePath,
      mediaUrl: item.downloadUrl ?? item.url,
      title: item.title,
      creatorName: item.creatorName,
      thumbnailUrl: item.artwork,
      mediaKind: item.mediaKind,
    });

  const controls = (
    <CompactControls
      playing={playing}
      onTogglePlayback={togglePlayback}
      onPrevious={previous}
      onNext={() => next()}
      loading={buffering}
      error={nativePlayback.error ?? error}
      speed={speed}
      onSpeedChange={setSpeed}
      showQueue={showQueue}
      onToggleQueue={() => setShowQueue((visible) => !visible)}
      onExpand={() => setExpanded(true)}
      onStop={stopPlayback}
    />
  );

  const expandedControls = (
    <ExpandedControls
      item={item}
      playing={playing}
      onPrevious={previous}
      onNext={() => next()}
      onTogglePlayback={togglePlayback}
      loading={buffering}
      error={nativePlayback.error ?? error}
      transcodeText={transcodeText}
      queueLength={queue.length}
      showQueue={showQueue}
      onToggleQueue={() => setShowQueue((value) => !value)}
      onAddToPlaylist={openPlaylistPicker}
      fullscreen={fullscreen}
      onTogglePicture={useNative ? nativePlayback.togglePicture : !isAudio && videoReady && canFloat(videoRef.current) ? () => {
        const video = videoRef.current;
        if (video) void togglePicture(video).catch(() =>
          useAppStore.getState().toast("error", "Could not open picture-in-picture"));
      } : undefined}
      onToggleFullscreen={() => void toggleFullscreen()}
      onOpenPost={openOriginalPost}
      onOpenCreator={openCreator}
    />
  );

  return (
    <div
      data-player={expanded ? "expanded" : "compact"}
      className={
        expanded
          ? "fixed inset-0 z-[80] bg-[#0d0f10] text-white animate-fade-in"
          : "player-bar relative z-40 flex shrink-0 items-center gap-3 border-t border-line/70 bg-surface px-4 py-2.5"
      }
    >
      <div
        key="content"
        ref={stageContainerRef}
        className={
          expanded
            ? "absolute inset-0 flex items-center justify-center overflow-hidden bg-black"
            : "flex min-w-0 flex-1 items-center gap-3"
        }
      >
        {mediaStage}
        {expanded && settings.playbackStats && (
          <PlaybackStats item={item} native={useNative} speed={speed} stream={stream.stats}
            track={useNative ? nativePlayback.track : {
              width: videoRef.current?.videoWidth, height: videoRef.current?.videoHeight,
            }} />
        )}

        {expanded ? (
          <>
            {!locked && <GestureSurface key={item.id} gestures={isMobile && !isAudio && !showQueue} onClick={onVideoClick} />}
            {isMobile && !isAudio && (controlsVisible || locked) && (
              <IconButton
                label={locked ? "Unlock controls" : "Lock controls"}
                icon={locked ? Unlock : Lock}
                size="md"
                className="absolute left-3 z-30 h-10 w-10 rounded-full bg-black/55 text-white"
                style={{top:"calc(env(safe-area-inset-top, 0px) + 0.75rem)"}}
                onClick={() => {
                  setLocked(!locked);
                  setControlsVisible(true);
                  setShowQueue(false);
                }}
              />
            )}
            {controlsVisible && !locked ? (
              <IconButton
                label="Minimize player"
                icon={X}
                size="md"
                className="player-top-close absolute z-30 h-10 w-10 rounded-full bg-black/55 text-white backdrop-blur hover:bg-black/75 hover:text-white"
                onClick={collapse}
              />
            ) : null}
          </>
        ) : null}

        {!expanded ? (
          <div key="panel" className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={openOriginalPost}
                title="Open original post"
                className="min-w-0 truncate text-left text-[11px] font-bold text-ink transition hover:text-accent"
              >
                {item.title || item.fileName}
              </button>
              <button
                type="button"
                onClick={openCreator}
                title="Open creator profile"
                className="shrink-0 truncate text-left text-[9px] text-muted transition hover:text-accent"
              >
                {item.creatorName || item.fileName}
              </button>
              <span className="ml-auto shrink-0 text-[9px] uppercase tracking-wider text-muted">
                {isAudio ? "Audio" : "Video"}
              </span>
            </div>
            {transcodeText ? (
              <p className="mt-0.5 text-[9px] font-medium text-accent">
                {transcodeText}
              </p>
            ) : null}
            <div className="mt-1">{controls}</div>
          </div>
        ) : null}
      </div>

      {expanded && controlsVisible && !locked ? expandedControls : null}

      {expanded && showQueue ? <QueuePanel /> : null}
      {!expanded && showQueue ? (
        <CompactQueuePanel onClose={() => setShowQueue(false)} />
      ) : null}

      {playlistItem ? (
        <PlaylistPicker
          open
          item={playlistItem}
          onClose={() => setPlaylistItem(null)}
        />
      ) : null}
    </div>
  );
}
