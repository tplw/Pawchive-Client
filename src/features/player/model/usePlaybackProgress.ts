import { contiguousEnd } from "./useStreamHealth";
import { useCallback, useEffect, type RefObject } from "react";
import type { QueueItem } from "../../../shared/types";
import { useAppStore } from "../../../app/store";
import { usePlayerStore } from "./store";
import { persistProgress, readProgress } from "./progress";

/**
 * Save and restore playback positions for the current queue item.
 * Positions are cached in memory, persisted through the backend and refreshed
 * every five seconds while media is playing.
 */
export function usePlaybackProgress({
  item,
  videoRef,
  loadedItemRef,
  progressKey,
  progressKeys,
  resumeRef,
  setPosition,
}: {
  item: QueueItem | null;
  videoRef: RefObject<HTMLVideoElement | null>;
  loadedItemRef: RefObject<string | null>;
  progressKey: string | null;
  progressKeys: string[];
  resumeRef: RefObject<number>;
  setPosition: (current: number, duration: number) => void;
}) {
  const playing = usePlayerStore((state) => state.playing);
  const setBuffered = usePlayerStore((state) => state.setBuffered);

  useEffect(() => {
    if (!item) return;
    let cancelled = false;
    // Read at load time so changing this setting does not restart the current
    // source and lose the playback position.
    const { resumePlayback } = useAppStore.getState().settings;
    if (!resumePlayback || progressKeys.length === 0) return;

    const onSeek = () => {
      cancelled = true;
    };
    window.addEventListener("pawchive:seek", onSeek);
    void readProgress(progressKeys, () => cancelled).then((progress) => {
      if (cancelled || !progress || progress.position <= 5) return;
      const video = videoRef.current;
      // The element still holds the outgoing item until its metadata
      // loads. Only seek directly when it belongs to this item; otherwise
      // stash the position for onLoadedMetadata to apply.
      if (!video || loadedItemRef.current !== item.id || video.readyState < 1) {
        resumeRef.current = progress.position;
        return;
      }
      const total = Number.isFinite(video.duration) ? video.duration : 0;
      if (total && progress.position >= total - 8) return;
      try {
        video.currentTime = progress.position;
        setPosition(progress.position, total);
      } catch {
        // Seeking can fail for unusual containers; start from the beginning.
      }
    });

    return () => {
      window.removeEventListener("pawchive:seek", onSeek);
      cancelled = true;
    };
  }, [
    item,
    loadedItemRef,
    progressKeys,
    resumeRef,
    setPosition,
    videoRef,
  ]);

  const saveProgress = useCallback((confirmedRewind = false) => {
    if (!progressKey || !item || loadedItemRef.current !== item.id) return;
    const video = videoRef.current;
    if (video?.seeking) return;
    const state = usePlayerStore.getState();
    const position =
      video && Number.isFinite(video.currentTime)
        ? video.currentTime
        : state.currentTime;
    const total =
      video && Number.isFinite(video.duration) ? video.duration : state.duration;
    if (!Number.isFinite(position) || position < 0 || (position < 3 && !confirmedRewind)) return;
    void persistProgress({
      filePath: progressKey,
      position,
      duration: Number.isFinite(total) ? total : 0,
      updatedAt: Math.floor(Date.now() / 1000),
    });
  }, [item, loadedItemRef, progressKey, videoRef]);

  useEffect(() => {
    if (!item || !playing) return;
    const timer = window.setInterval(saveProgress, 5000);
    return () => window.clearInterval(timer);
  }, [item, playing, saveProgress]);

  useEffect(() => {
    if (item) return saveProgress;
  }, [item, saveProgress]);

  useEffect(() => {
    if (!item) return;
    const video = videoRef.current;
    let restarting = false;
    const onSeek = (event: Event) => {
      restarting = (event as CustomEvent<number>).detail < 3;
    };
    const onSeeked = () => {
      if (restarting && video && video.currentTime < 3) saveProgress(true);
      restarting = false;
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") saveProgress();
    };
    const onSave = () => saveProgress();
    window.addEventListener("pawchive:seek", onSeek);
    video?.addEventListener("seeked", onSeeked);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pawchive:save-progress", onSave);
    window.addEventListener("pagehide", onSave);
    window.addEventListener("beforeunload", onSave);
    return () => {
      window.removeEventListener("pawchive:seek", onSeek);
      video?.removeEventListener("seeked", onSeeked);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pawchive:save-progress", onSave);
      window.removeEventListener("pagehide", onSave);
      window.removeEventListener("beforeunload", onSave);
    };
  }, [item, saveProgress, videoRef]);

  const onTimeUpdate = useCallback(() => {
    const video = videoRef.current;
    if (!video || !item || loadedItemRef.current !== item.id) return;
    if (video.seeking) return;
    setPosition(video.currentTime, video.duration);
    setBuffered(contiguousEnd(video));
  }, [item, loadedItemRef, setPosition, setBuffered, videoRef]);

  const onProgress = useCallback(() => {
    const video = videoRef.current;
    if (video && item && loadedItemRef.current === item.id) {
      setBuffered(contiguousEnd(video));
    }
  }, [item, loadedItemRef, setBuffered, videoRef]);

  return { saveProgress, onTimeUpdate, onProgress };
}
