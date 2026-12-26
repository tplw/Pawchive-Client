import { useEffect, useRef, useState, type RefObject } from "react";
import { api } from "../../../shared/api";
import { usePlayerStore } from "./store";

export function providerHealth(code: number) {
  switch (code) {
    case 200:
      return "Sequential stream · distant seeks may take longer";
    case 401:
    case 403:
    case 410:
      return "Link expired or access denied";
    case 404:
      return "File unavailable";
    case 429:
      return "Provider is rate limiting requests";
    case 509:
      return "Provider transfer quota reached";
    case 408:
      return "Provider timed out";
    default:
      return code >= 500 ? "Provider temporarily unavailable" : "";
  }
}

export function contiguousEnd(video: HTMLMediaElement) {
  const { currentTime, buffered } = video;
  for (let i = 0; i < buffered.length; i++) {
    if (buffered.start(i) <= currentTime && currentTime < buffered.end(i)) return buffered.end(i);
  }
  return 0;
}

type Options = {
  id?: string;
  source: string | null;
  video: RefObject<HTMLVideoElement | null>;
  native: boolean;
  waiting: boolean;
  playing: boolean;
  diagnostics: boolean;
  retry: () => void;
  stop: (message: string) => void;
};

export function useStreamHealth(options: Options) {
  const { id, source, native, playing, video, waiting, diagnostics } = options;
  const actions = useRef(options);
  useEffect(() => {
    actions.current = options;
  });
  const [health, setHealth] = useState({ message: "", stats: "" });
  const recovery = useRef({ attempted: false, since: 0 });
  useEffect(() => {
    recovery.current = { attempted: false, since: 0 };
  }, [id]);

  useEffect(() => {
    setHealth({ message: "", stats: "" });
    if (!id || !source) return;
    const loopback = source.startsWith("http://127.0.0.1:");
    let active = true;
    let polling = false;
    let lastPoll = -Infinity;
    let issue = 0;
    let sample: { bytes: number; at: number } | undefined;
    let rate: number | undefined;
    let position = usePlayerStore.getState().currentTime;
    let advanced = Date.now();
    let lowReported = 0;
    const refresh = () => {
      if (!active || usePlayerStore.getState().currentId !== id) return;
      actions.current.retry();
    };
    const reset = () => {
      advanced = Date.now();
    };
    const poll = () => {
      if (!active || usePlayerStore.getState().currentId !== id) return;
      const state = usePlayerStore.getState();
      const now = Date.now();
      const element = video.current;
      const time = native ? state.currentTime : (element?.currentTime ?? 0);
      if (time !== position || !state.playing || (!native && element?.ended)) {
        position = time;
        advanced = now;
        if (state.playing && recovery.current.attempted) {
          if (!recovery.current.since) recovery.current.since = now;
          if (now - recovery.current.since >= 30000) recovery.current.attempted = false;
        }
      }
      const idle = now - advanced;
      const stalled = state.playing && idle >= 2000;
      if (
        loopback &&
        state.playing &&
        (stalled ||
          actions.current.waiting ||
          (state.buffered >= 0 && state.buffered - time < 4 * state.speed)) &&
        now - lowReported >= 5000
      ) {
        lowReported = now;
        void api.reportMediaBuffer(source, 0).catch(() => undefined);
      }
      if (
        loopback &&
        !polling &&
        (actions.current.diagnostics ||
          (state.playing && (stalled || actions.current.waiting || now - lastPoll >= 5000)))
      ) {
        lastPoll = now;
        polling = true;
        void api
          .streamStats(source)
          .then((result) => {
            if (!active || !result) return;
            const [bytes, status] = result;
            issue = status;
            if (sample && now > sample.at)
              rate = (Math.max(0, bytes - sample.bytes) * 8) / (now - sample.at) / 1000;
            sample = { bytes, at: now };
          })
          .catch(() => undefined)
          .finally(() => {
            polling = false;
          });
      }
      const ahead = state.buffered - time;
      const message =
        (stalled || actions.current.waiting || actions.current.diagnostics
          ? providerHealth(issue)
          : "") ||
        (stalled && ahead > 2
          ? "Waiting for the decoder"
          : stalled && rate === 0
            ? "Waiting for the provider"
            : stalled
              ? "Slow stream · buffering"
              : "");
      const dropped = !native ? element?.getVideoPlaybackQuality?.().droppedVideoFrames : undefined;
      const stats = actions.current.diagnostics
        ? [
            loopback && rate !== undefined ? "Network  " + rate.toFixed(2) + " Mbps" : "",
            dropped !== undefined ? "Dropped frames  " + dropped : "",
            message,
          ]
            .filter(Boolean)
            .join("\n")
        : "";
      setHealth((old) => (old.message === message && old.stats === stats ? old : { message, stats }));
      // Native drivers have their own decoder watchdog. Let Automatic
      // switch engines before applying the WebView retry limit.
      if (!native && stalled && idle >= 20000) {
        advanced = now;
        if (recovery.current.attempted || [404, 429, 509].includes(issue)) {
          actions.current.stop(
            providerHealth(issue) || "Playback stopped responding. Retry or download the file.",
          );
        } else {
          recovery.current = { attempted: true, since: 0 };
          refresh();
        }
      }
    };
    const timer = window.setInterval(poll, 1000);
    if (loopback) window.addEventListener("pawchive:rebound", refresh);
    window.addEventListener("pawchive:seek", reset);
    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener("pawchive:rebound", refresh);
      window.removeEventListener("pawchive:seek", reset);
    };
  }, [id, source, native, video]);

  const label = !playing
    ? ""
    : !source && waiting
      ? recovery.current.attempted
        ? "Reconnecting…"
        : "Connecting…"
      : (diagnostics && !waiting ? "" : health.message) || (waiting ? "Buffering…" : "");
  return { label, stats: diagnostics ? health.stats : "" };
}
