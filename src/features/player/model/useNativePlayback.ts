import { useCallback, useEffect, useState, type RefObject } from "react";
import { useAppStore } from "../../../app/store";
import { api } from "../../../shared/api";
import { supportsNativePlayback } from "../../../shared/lib/platform";
import type { PlaybackEngine } from "../../../shared/types";
import { cachedProgress, rememberProgress } from "./progress";
import { usePlayerStore } from "./store";

export function wantsNativePlayback(engine: PlaybackEngine | undefined, supported: boolean) {
  return supported && (engine === "native" || engine === "automatic");
}

export function useNativePlayback(
  itemId: string | undefined,
  source: string | null,
  progressKey: string | null,
  engine: PlaybackEngine | undefined,
  playing: boolean,
  resumeRef: RefObject<number>,
) {
  const [failure, setFailure] = useState<{ itemId: string; source: string }>();
  const retry = useCallback(() => setFailure(undefined), []);
  useEffect(() => retry(), [itemId, source, engine, retry]);
  const failed = Boolean(failure && failure.itemId === itemId && failure.source === source);
  const native = wantsNativePlayback(engine, supportsNativePlayback) && !(engine === "automatic" && failed);

  useEffect(() => {
    if (!native || failed || !playing || !source || !itemId) return;
    const controller = new AbortController();
    const signal = controller.signal;
    const run = async () => {
      const player = usePlayerStore.getState();
      const settings = useAppStore.getState().settings;
      let position = player.currentTime;
      if (!position && settings.resumePlayback && progressKey) {
        const progress = cachedProgress(progressKey) ?? await api.getProgress(progressKey).catch(() => null);
        if (progress && progress.position > 5 &&
            (!progress.duration || progress.position < progress.duration - 8)) {
          position = progress.position;
        }
      }
      signal.throwIfAborted();
      const result = await api.playNative(source, position, player.muted ? 0 : player.volume, player.speed, signal);
      if (signal.aborted || usePlayerStore.getState().currentId !== itemId) return;
      if (progressKey && result.position > 3) {
        const progress = {
          filePath: progressKey,
          position: result.position,
          duration: result.duration,
          updatedAt: Math.floor(Date.now() / 1000),
        };
        rememberProgress(progress);
        void api.saveProgress(progress).catch(() => undefined);
      }
      player.setPosition(result.position, result.duration);
      if (result.reason === "failed") {
        resumeRef.current = result.position;
        throw new Error("Native playback failed");
      }
      if (result.reason === "ended" && useAppStore.getState().settings.autoplayNext) player.next(true);
      else player.setPlaying(false);
    };
    void run().catch(() => {
      if (signal.aborted || usePlayerStore.getState().currentId !== itemId) return;
      setFailure({ itemId, source });
      if (engine === "native") usePlayerStore.getState().setPlaying(false);
    });
    return () => controller.abort();
  }, [engine, failed, itemId, native, playing, progressKey, resumeRef, source]);

  return { native, error: native && failed ? "The native player could not play this item." : null,
    retry };
}
