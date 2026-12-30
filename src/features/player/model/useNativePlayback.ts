import { playbackProgressKey } from "./queue";
import { isSignedMedia } from "./signedMedia";
import { bufferReporter } from "./bufferReporter";
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { useAppStore } from "../../../app/store";
import { api } from "../../../shared/api";
import { isMobile, supportsNativePlayback } from "../../../shared/lib/platform";
import type { NativeControls, NativeFailure, PlaybackEngine } from "../../../shared/types";
import { persistProgress, readProgress } from "./progress";
import { recordPlaybackFailure, type TrackInfo } from "./diagnostics";
import { usePlayerStore } from "./store";
import type { PlaybackConnection } from "./useStreamHealth";

export function wantsNativePlayback(engine: PlaybackEngine | undefined, supported: boolean) {
  return supported && (engine === "native" || engine === "automatic");
}

interface SessionOptions {
  connection?: PlaybackConnection;
  itemId: string | undefined;
  source: string | null;
  progressKeys: string[];
  engine: PlaybackEngine | undefined;
  resumeRef: RefObject<number>;
  pendingSeek: RefObject<{ id: string; time: number } | null>;
  videoRef: RefObject<HTMLVideoElement | null>;
  audio: boolean;
  recover: RefObject<(() => void) | null>;
}

// The WebView and the native surface share the same viewport. Keep the
// transparent part of the shell exactly aligned with the native video.
function bounds(stage: HTMLElement): NativeControls["rect"] {
  const { left, top, width, height } = stage.getBoundingClientRect();
  const scale = window.visualViewport?.scale || 1;
  const bar = stage.closest(".player-bar");
  const style = document.documentElement.style;
  if (bar) {
    const frame = bar.getBoundingClientRect();
    const barTop = frame.top + "px";
    const barBottom = frame.bottom + "px";
    const clip = `inset(${frame.top-top}px ${left+width-frame.right}px ${top+height-frame.bottom}px ${frame.left-left}px)`;
    if (style.getPropertyValue("--bar-top") !== barTop) style.setProperty("--bar-top", barTop);
    if (style.getPropertyValue("--bar-bottom") !== barBottom) style.setProperty("--bar-bottom", barBottom);
    if (stage.style.clipPath !== clip) stage.style.clipPath = clip;
  } else if (stage.style.clipPath) {
    stage.style.removeProperty("clip-path");
  }
  return [left * scale, top * scale, width * scale, height * scale];
}

export function useNativePlayback({
  itemId, source, progressKeys, engine, resumeRef, pendingSeek, videoRef, audio, recover, connection,
}: SessionOptions) {
  const refreshed = useRef(false);
  useEffect(() => { refreshed.current = false; }, [itemId]);
  const [failure, setFailure] = useState<{ itemId: string; source: string; cause?: NativeFailure }>();
  const retry = useCallback(() => setFailure(undefined), []);
  useEffect(() => retry(), [itemId, source, engine, retry]);
  const failed = Boolean(failure && failure.itemId === itemId && failure.source === source);
  const native = wantsNativePlayback(engine, supportsNativePlayback) && !(engine === "automatic" && failed);
  // Start SQLite alongside source resolution. Consume the result only
  // once so retries can restore a position saved by the preceding session.
  const initialProgress = useRef<ReturnType<typeof readProgress> | null>(null);
  useEffect(() => {
    if (!native || !itemId || !progressKeys.length || !useAppStore.getState().settings.resumePlayback) return;
    let cancelled = false;
    initialProgress.current = readProgress(progressKeys, () => cancelled);
    return () => {
      cancelled = true;
      initialProgress.current = null;
    };
  }, [native, itemId, progressKeys]);

  const [waiting, setWaiting] = useState(false);
  const [track, setTrack] = useState<TrackInfo>({});
  const [pictureAvailable, setPictureAvailable] = useState(false);
  const nextAudio = useRef<string | undefined>(undefined);
  const prepareAudio = useCallback((url: string) => {
    nextAudio.current = url;
    refresh.current();
  }, []);
  const pictureRequest = useRef(false);
  const togglePicture = useCallback(() => {
    pictureRequest.current = true;
    refresh.current();
  }, []);
  const [aspect, setAspect] = useState(0);
  const refresh = useRef<() => void>(() => {});
  const expanded = usePlayerStore(state => state.expanded);
  const diagnostics = useAppStore(state => state.settings.playbackStats);
  useEffect(() => { refresh.current(); }, [expanded, diagnostics]);

  useEffect(() => {
    nextAudio.current = undefined;
    setAspect(0);
    setTrack({});
    setPictureAvailable(false);
    pictureRequest.current = false;
    setWaiting(false);
    if (!native || failed || !source || !itemId) return;
    const [progressKey] = progressKeys;
    const stage = videoRef.current?.parentElement;
    let disposed = false;
    const active = () => usePlayerStore.getState().currentId === itemId && !disposed;
    const restoreStage = () => {
      stage?.style.removeProperty("clip-path");
      const root = document.documentElement;
      delete root.dataset.nativeVideo;
      root.style.removeProperty("--bar-top");
      root.style.removeProperty("--bar-bottom");
    };
    let controller: AbortController | undefined;
    let requestId: string | undefined;
    const item = isMobile ? usePlayerStore.getState().queue.find(entry => entry.id === itemId) : undefined;
    let sentQueue: ReturnType<typeof usePlayerStore.getState>["queue"] | undefined;
    let syncing = false;
    let queued = false;
    let registrationDelay = 20;
    let timer: number | undefined;
    let ended = false;
    let startPosition = 0;
    let latest: { position: number; duration: number } | undefined;
    let lastSaved: { position: number; duration: number } | undefined;
    let lastSave = Date.now();
    const reportBuffer = bufferReporter(source);
    let awaitingReady = false;
    let restarting = false;
    let nextBufferCheck = 0;
    let lastBufferChange = 0;
    let inPicture = false;
    let details: TrackInfo = {};

    const saveLatest = (confirmedRewind: boolean) => {
      if (!progressKey || !latest || (latest.position < 3 && !confirmedRewind) || lastSaved === latest) return;
      lastSaved = latest;
      lastSave = Date.now();
      void persistProgress({
        filePath: progressKey, position: latest.position, duration: latest.duration,
        updatedAt: Math.floor(lastSave / 1000),
      });
    };
    const save = () => saveLatest(false);

    const fail = (cause?: NativeFailure) => {
      if (!active()) return;
      controller?.abort();
      requestId = undefined;
      resumeRef.current = latest?.position ?? startPosition;
      const player = usePlayerStore.getState();
      player.setPosition(resumeRef.current, player.duration);
      if (engine === "automatic" && !pendingSeek.current && resumeRef.current > 0) {
        pendingSeek.current = { id: itemId, time: resumeRef.current };
      }
      if ((!cause || cause === "buffer" || cause === "startup" || cause === "seek") && connection?.defer()) {
        setWaiting(true);
        return;
      }
      const signed = isSignedMedia(source);
      const loopback = (engine === "native" || connection) && player.playing &&
        source.startsWith("http://127.0.0.1:");
      if ((signed || loopback) && !refreshed.current && recover.current &&
          (!cause || cause === "buffer" || cause === "startup" || (signed && cause === "seek"))) {
        refreshed.current = true;
        recover.current();
        return;
      }
      recordPlaybackFailure(engine === "automatic" ? "fallback" : "native", details, undefined, cause);
      setFailure({ itemId, source, cause });
      if (engine === "native") usePlayerStore.getState().setPlaying(false);
    };

    // Serialize IPC so rapid seeks cannot apply an older response after a
    // newer one. The pending seek survives until AVPlayer owns this session.
    const sync = async () => {
      if (!requestId || !active()) return;
      if (syncing) { queued = true; return; }
      window.clearTimeout(timer);
      syncing = true;
      const id = requestId;
      const player = usePlayerStore.getState();
      const pending = pendingSeek.current;
      let retryDelay: number | undefined;
      try {
        const rect: NativeControls["rect"] = stage && !audio ? bounds(stage) : [0, 0, 0, 0];
        // A zero rectangle tells the bridge to start an audio-only session.
        if (!audio && (!rect[2] || !rect[3])) return;
        const togglePicture = pictureRequest.current;
        pictureRequest.current = false;
        const prepared = nextAudio.current;
        const snapshot = await api.syncNative(id, {
          ...(prepared && { nextAudio: prepared }),
          ...(isMobile && { background: document.hidden, autoplay: useAppStore.getState().settings.autoplayNext }),
          ...(item && sentQueue !== player.queue && {
            title: item.title || item.fileName, artist: item.creatorName,
            saveData: (navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData,
            queue: {
              index: player.queue.findIndex(entry => entry.id === itemId),
              items: player.queue.map(entry => ({
                service: entry.service, creatorId: entry.creatorId, postId: entry.postId, mediaKind: entry.mediaKind,
                url: entry.url, localPath: entry.localPath, offlineOnly: entry.offlineOnly,
                title: entry.title || entry.fileName, creatorName: entry.creatorName,
                artwork: entry.offlineOnly ? null : entry.artwork, progressKey: playbackProgressKey(entry),
              })),
            },
          }),
          ...(togglePicture && { togglePicture }),
          rate: player.playing ? player.speed : 0,
          volume: player.muted ? 0 : player.volume,
          seek: pending?.id === itemId ? pending.time : null,
          diagnostics: useAppStore.getState().settings.playbackStats,
          rect,
        });
        if (!active() || requestId !== id || pendingSeek.current !== pending) return;
        // Play and the first layout travel separately. The decoder needs
        // that layout to start, so retry early only until it accepts one.
        if (!snapshot) {
          retryDelay = registrationDelay;
          registrationDelay = Math.min(250, registrationDelay * 3);
          return;
        }
        if (nextAudio.current === prepared) nextAudio.current = undefined;
        sentQueue = player.queue;
        if (snapshot.skip) {
          const index = player.queue.findIndex(entry => entry.id === itemId);
          if (snapshot.skip > 0) player.next();
          else if (index > 0) {
            usePlayerStore.setState({ currentId: player.queue[index - 1].id, playing: true,
              currentTime: 0, duration: 0, buffered: 0 });
          } else player.seek(0);
          return;
        }
        registrationDelay = 250;
        // Revealing the page before WebKit applies native transparency can
        // leave its opaque backing over the video until the next navigation.
        if (stage && !audio) {
          const mode = stage.closest(".player-bar") ? "compact" : "expanded";
          const root = document.documentElement;
          if (root.dataset.nativeVideo !== mode) root.dataset.nativeVideo = mode;
        }
        if (pending?.id === itemId) restarting = pending.time < 3;
        pendingSeek.current = null;
        setPictureAvailable(Boolean(snapshot.pictureAvailable));
        if (snapshot.pictureFailed) useAppStore.getState().toast("error", "Could not open picture-in-picture");
        inPicture = snapshot.picturePlaying != null;
        const remotePlaying = snapshot.remotePlaying ?? snapshot.picturePlaying;
        if (remotePlaying != null && remotePlaying !== player.playing &&
            player.playing === usePlayerStore.getState().playing) player.setPlaying(remotePlaying);
        // A pending seek or buffered range is not a watched position.
        if (!snapshot.waiting) {
          if (!latest || latest.position !== snapshot.position || latest.duration !== snapshot.duration) {
            latest = snapshot;
          }
          player.setPosition(snapshot.position, snapshot.duration, snapshot.buffered);
          if (restarting && snapshot.position < 3) saveLatest(true);
          restarting = false;
        } else {
          player.setPosition(usePlayerStore.getState().currentTime, snapshot.duration, snapshot.buffered);
        }
        const { width, height, bitrate, codec } = snapshot;
        if (width !== details.width || height !== details.height || bitrate !== details.bitrate || codec !== details.codec) {
          details = { width, height, bitrate, codec };
          setTrack(details);
        }
        setAspect(snapshot.aspect);
        awaitingReady = snapshot.waiting;
        setWaiting(snapshot.waiting && player.playing);
        const now = Date.now();
        if (player.playing || snapshot.buffered !== player.buffered || pending) lastBufferChange = now;
        // Reduce IPC once a paused decoder reaches its own read-ahead cap.
        nextBufferCheck = snapshot.buffered < 0 || (snapshot.duration > 0 && snapshot.buffered >= snapshot.duration)
          ? Infinity : now + (now - lastBufferChange >= 5000 ? 5000 : 1000);
        if (player.playing && Date.now() - lastSave >= 5000) save();
        const ahead = Math.max(0, Math.floor((snapshot.buffered - snapshot.position) / player.speed));
        if (snapshot.buffered >= 0 && source.startsWith("http://127.0.0.1:")) {
          reportBuffer(ahead, snapshot.duration, player.speed);
        }
      } catch {
        if (requestId === id) fail();
      } finally {
        syncing = false;
        if (queued) { queued = false; void sync(); }
        else if (requestId && active()) {
          // Controls, visibility and layout changes still sync immediately.
          // Idle paused playback needs no timer once read-ahead is complete.
          const responsive = inPicture || awaitingReady || !latest || pendingSeek.current;
          const delay = responsive ? (retryDelay ?? 250)
            : usePlayerStore.getState().playing ? (document.hidden ? 1000 : 250)
            : Math.max(250, nextBufferCheck - Date.now());
          // A headset or lock-screen command can resume a fully buffered mobile session.
          const interval = isMobile ? Math.min(delay, 1000) : delay;
          if (Number.isFinite(interval)) timer = window.setTimeout(sync, interval);
        }
      }
    };

    const run = async () => {
      if (controller || !active()) return;
      const player = usePlayerStore.getState();
      if (!player.playing) return;
      controller = new AbortController();
      const { signal } = controller;
      setWaiting(true);
      const initial = initialProgress.current;
      initialProgress.current = null;
      let position = ended ? 0 : player.currentTime;
      if (!ended && !position && useAppStore.getState().settings.resumePlayback && progressKey) {
        const progress = await (initial ?? readProgress(progressKeys, () => signal.aborted || !active()));
        if (progress && progress.position > 5 &&
            (!progress.duration || progress.position < progress.duration - 8)) position = progress.position;
      }
      if (signal.aborted || !active()) return;
      if (pendingSeek.current?.id === itemId) position = pendingSeek.current.time;
      latest = undefined;
      startPosition = position;
      if (position !== usePlayerStore.getState().currentTime) player.setPosition(position, player.duration);
      const state = usePlayerStore.getState();
      const result = await api.playNative(source, position, state.muted ? 0 : state.volume, state.speed, signal, id => {
        sentQueue = undefined;
        registrationDelay = 20;
        requestId = id;
        void sync();
      });
      if (signal.aborted || !active()) return;
      requestId = undefined;
      restoreStage();
      setPictureAvailable(false);
      setAspect(0);
      setWaiting(false);
      if (result.queueIndex != null) {
        const target = (sentQueue ?? player.queue)[result.queueIndex];
        controller = undefined;
        if (!target || !usePlayerStore.getState().queue.some(entry => entry.id === target.id)) {
          player.setPlaying(false);
          return;
        }
        latest = undefined;
        const playing = result.playing === true;
        usePlayerStore.setState({ currentId: target.id, playing, currentTime: result.position,
          duration: result.duration, buffered: 0 });
        if (target.id === itemId && playing) void run().catch(() => fail());
        return;
      }
      if (result.reason === "failed") return fail(result.failure);
      latest = result;
      player.setPosition(result.position, result.duration);
      ended = result.reason === "ended";
      save();
      if (ended && useAppStore.getState().settings.autoplayNext) player.next(true);
      else player.setPlaying(false);
      controller = undefined;
    };

    const unsubscribe = usePlayerStore.subscribe((state, previous) => {
      if (!active()) return;
      if (state.playing !== previous.playing) {
        if (!state.playing) save();
        else if (!controller) void run().catch(() => fail());
      }
      if ((isMobile && state.queue !== previous.queue) || state.playing !== previous.playing || state.speed !== previous.speed ||
          state.muted !== previous.muted || state.volume !== previous.volume) void sync();
    });
    refresh.current = sync;
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(sync) : null;
    if (stage) observer?.observe(stage);
    window.addEventListener("resize", sync);
    window.addEventListener("pawchive:seek", sync);
    window.addEventListener("pawchive:save-progress", save);
    window.addEventListener("pagehide", save);
    document.addEventListener("visibilitychange", sync);
    void run().catch(() => fail());
    return () => {
      disposed = true;
      unsubscribe();
      refresh.current = () => {};
      observer?.disconnect();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", sync);
      window.removeEventListener("resize", sync);
      window.removeEventListener("pawchive:seek", sync);
      window.removeEventListener("pawchive:save-progress", save);
      window.removeEventListener("pagehide", save);
      controller?.abort();
      save();
      restoreStage();
    };
  }, [audio, recover, connection, engine, failed, itemId, native, pendingSeek, progressKeys, resumeRef, source, videoRef]);

  return {
    prepareAudio, native, waiting, aspect, track, retry,
    togglePicture: pictureAvailable ? togglePicture : undefined,
    error: native && failed ? "The native player could not play this item." : null,
    frameFallback: engine === "automatic" && failed && failure?.cause === "frame",
  };
}
