import { isSignedMedia } from "./signedMedia";
import { bufferReporter } from "./bufferReporter";
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { useAppStore } from "../../../app/store";
import { api } from "../../../shared/api";
import { supportsNativePlayback } from "../../../shared/lib/platform";
import type { NativeControls, NativeFailure, PlaybackEngine } from "../../../shared/types";
import { cachedProgress, rememberProgress } from "./progress";
import { recordPlaybackFailure, type TrackInfo } from "./diagnostics";
import { usePlayerStore } from "./store";

export function wantsNativePlayback(engine: PlaybackEngine | undefined, supported: boolean) {
  return supported && (engine === "native" || engine === "automatic");
}

interface SessionOptions {
  itemId: string | undefined;
  source: string | null;
  progressKey: string | null;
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
  const root = document.documentElement;
  if (bar) {
    const frame = bar.getBoundingClientRect();
    root.style.setProperty("--bar-top", frame.top + "px");
    root.style.setProperty("--bar-bottom", frame.bottom + "px");
    stage.style.clipPath = `inset(${frame.top-top}px ${left+width-frame.right}px ${top+height-frame.bottom}px ${frame.left-left}px)`;
  } else {
    stage.style.removeProperty("clip-path");
  }
  return [left * scale, top * scale, width * scale, height * scale];
}

export function useNativePlayback({
  itemId, source, progressKey, engine, resumeRef, pendingSeek, videoRef, audio, recover,
}: SessionOptions) {
  const refreshed = useRef(false);
  useEffect(() => { refreshed.current = false; }, [itemId]);
  const [failure, setFailure] = useState<{ itemId: string; source: string }>();
  const retry = useCallback(() => setFailure(undefined), []);
  useEffect(() => retry(), [itemId, source, engine, retry]);
  const failed = Boolean(failure && failure.itemId === itemId && failure.source === source);
  const native = wantsNativePlayback(engine, supportsNativePlayback) && !(engine === "automatic" && failed);
  const [waiting, setWaiting] = useState(false);
  const [track, setTrack] = useState<TrackInfo>({});
  const [pictureAvailable, setPictureAvailable] = useState(false);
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
    setAspect(0);
    setTrack({});
    setPictureAvailable(false);
    pictureRequest.current = false;
    setWaiting(false);
    if (!native || failed || !source || !itemId) return;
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
    let syncing = false;
    let queued = false;
    let ended = false;
    let startPosition = 0;
    let latest: { position: number; duration: number } | undefined;
    let lastSaved: { position: number; duration: number } | undefined;
    let lastSave = Date.now();
    const reportBuffer = bufferReporter(source);
    let awaitingReady = false;
    let nextBufferCheck = 0;
    let lastBufferChange = 0;
    let inPicture = false;
    let details: TrackInfo = {};

    const save = () => {
      if (!progressKey || !latest || latest.position < 3 || lastSaved === latest) return;
      lastSaved = latest;
      lastSave = Date.now();
      const progress = {
        filePath: progressKey, position: latest.position, duration: latest.duration,
        updatedAt: Math.floor(lastSave / 1000),
      };
      rememberProgress(progress);
      void api.saveProgress(progress).catch(() => undefined);
    };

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
      recordPlaybackFailure(engine === "automatic" ? "fallback" : "native", details, undefined, cause);
      const signed = isSignedMedia(source);
      const loopback = engine === "native" && player.playing && source.startsWith("http://127.0.0.1:");
      if ((signed || loopback) && !refreshed.current && recover.current &&
          (!cause || cause === "buffer" || cause === "startup" || (signed && cause === "seek"))) {
        refreshed.current = true;
        recover.current();
        return;
      }
      setFailure({ itemId, source });
      if (engine === "native") usePlayerStore.getState().setPlaying(false);
    };

    // Serialize IPC so rapid seeks cannot apply an older response after a
    // newer one. The pending seek survives until AVPlayer owns this session.
    const sync = async () => {
      if (!requestId || !active()) return;
      if (syncing) { queued = true; return; }
      syncing = true;
      const id = requestId;
      const player = usePlayerStore.getState();
      const pending = pendingSeek.current;
      try {
        const rect: NativeControls["rect"] = stage && !audio ? bounds(stage) : [0, 0, 0, 0];
        // A zero rectangle tells the bridge to start an audio-only session.
        if (!audio && (!rect[2] || !rect[3])) return;
        const togglePicture = pictureRequest.current;
        pictureRequest.current = false;
        const snapshot = await api.syncNative(id, {
          ...(togglePicture && { togglePicture }),
          rate: player.playing ? player.speed : 0,
          volume: player.muted ? 0 : player.volume,
          seek: pending?.id === itemId ? pending.time : null,
          diagnostics: useAppStore.getState().settings.playbackStats,
          rect,
        });
        if (!snapshot || !active() || requestId !== id || pendingSeek.current !== pending) return;
        // Revealing the page before WebKit applies native transparency can
        // leave its opaque backing over the video until the next navigation.
        if (stage && !audio) {
          const mode = stage.closest(".player-bar") ? "compact" : "expanded";
          const root = document.documentElement;
          if (root.dataset.nativeVideo !== mode) root.dataset.nativeVideo = mode;
        }
        pendingSeek.current = null;
        setPictureAvailable(Boolean(snapshot.pictureAvailable));
        if (snapshot.pictureFailed) useAppStore.getState().toast("error", "Could not open picture-in-picture");
        inPicture = snapshot.picturePlaying != null;
        if (snapshot.picturePlaying != null && snapshot.picturePlaying !== player.playing &&
            player.playing === usePlayerStore.getState().playing) player.setPlaying(snapshot.picturePlaying);
        // A pending seek or buffered range is not a watched position.
        if (!snapshot.waiting) {
          if (!latest || latest.position !== snapshot.position || latest.duration !== snapshot.duration) {
            latest = snapshot;
            player.setPosition(snapshot.position, snapshot.duration);
          }
        } else if (snapshot.duration > 0 && snapshot.duration !== player.duration) {
          player.setDuration(snapshot.duration);
        }
        const { width, height, bitrate, codec } = snapshot;
        if (width !== details.width || height !== details.height || bitrate !== details.bitrate || codec !== details.codec) {
          details = { width, height, bitrate, codec };
          setTrack(details);
        }
        setAspect(snapshot.aspect);
        awaitingReady = snapshot.waiting;
        setWaiting(snapshot.waiting && player.playing);
        if (snapshot.buffered !== player.buffered) player.setBuffered(snapshot.buffered);
        const now = Date.now();
        if (player.playing || snapshot.buffered !== player.buffered || pending) lastBufferChange = now;
        // Reduce IPC once a paused decoder reaches its own read-ahead cap.
        nextBufferCheck = snapshot.buffered < 0 || snapshot.buffered >= snapshot.duration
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
      }
    };

    const run = async () => {
      if (controller || !active()) return;
      const player = usePlayerStore.getState();
      if (!player.playing) return;
      controller = new AbortController();
      const { signal } = controller;
      setWaiting(true);
      let position = ended ? 0 : player.currentTime;
      if (!ended && !position && useAppStore.getState().settings.resumePlayback && progressKey) {
        const progress = cachedProgress(progressKey) ?? await api.getProgress(progressKey).catch(() => null);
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
        requestId = id;
        void sync();
      });
      if (signal.aborted || !active()) return;
      requestId = undefined;
      restoreStage();
      setPictureAvailable(false);
      setAspect(0);
      setWaiting(false);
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
      if (state.playing !== previous.playing || state.speed !== previous.speed ||
          state.muted !== previous.muted || state.volume !== previous.volume) void sync();
    });
    refresh.current = sync;
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(sync) : null;
    if (stage) observer?.observe(stage);
    window.addEventListener("resize", sync);
    window.addEventListener("pawchive:seek", sync);
    window.addEventListener("pawchive:save-progress", save);
    window.addEventListener("pagehide", save);
    const timer = window.setInterval(() => {
      if (requestId && (usePlayerStore.getState().playing || inPicture || awaitingReady ||
          !latest || pendingSeek.current || Date.now() >= nextBufferCheck)) void sync();
    }, 250);
    void run().catch(() => fail());
    return () => {
      disposed = true;
      unsubscribe();
      refresh.current = () => {};
      observer?.disconnect();
      window.clearInterval(timer);
      window.removeEventListener("resize", sync);
      window.removeEventListener("pawchive:seek", sync);
      window.removeEventListener("pawchive:save-progress", save);
      window.removeEventListener("pagehide", save);
      controller?.abort();
      save();
      restoreStage();
    };
  }, [audio, recover, engine, failed, itemId, native, pendingSeek, progressKey, resumeRef, source, videoRef]);

  return { native, togglePicture: pictureAvailable ? togglePicture : undefined, waiting, aspect, track, error: native && failed ? "The native player could not play this item." : null, retry };
}
