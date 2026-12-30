import { useEffect, useRef, useState, type RefObject } from "react";
import { api } from "../../../shared/api";
import { isLinux } from "../../../shared/lib/platform";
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

/** Shared by the resolver and both decoders for one remote queue item. */
export class PlaybackConnection {
  pending = false;

  defer(error?: unknown) {
    if (navigator.onLine !== false) return false;
    if (error !== undefined) {
      const code = (error as { code?: string } | null)?.code;
      if (code !== "network" && code !== "timeout") return false;
    }
    this.pending = true;
    return true;
  }
}

type Options = {
  id?: string;
  source: string | null;
  video: RefObject<HTMLVideoElement | null>;
  native: boolean;
  waiting: boolean;
  diagnostics: boolean;
  connection?: PlaybackConnection;
  play: () => void;
  retry: () => void;
  stop: (message: string) => void;
};

export function useStreamHealth(options: Options) {
  const { id, source, native, video, diagnostics, connection } = options;
  const actions = useRef(options);
  useEffect(() => {
    actions.current = options;
  });
  const [statsText, setStatsText] = useState("");
  const recovery = useRef({ attempted: false, since: 0 });
  useEffect(() => {
    recovery.current = { attempted: false, since: 0 };
  }, [id]);

  useEffect(() => {
    setStatsText("");
    if (!id || (!source && !connection)) return;
    const loopback = source?.startsWith("http://127.0.0.1:");
    let active = true;
    let polling = false;
    let restartedDecoder = false;
    let issue = 0;
    let sample: { bytes: number; at: number } | undefined;
    let rate: number | undefined;
    let position = usePlayerStore.getState().currentTime;
    let advanced = Date.now();
    let lastDelivery = advanced;
    let lowReported = 0;
    const refresh = () => {
      if (!active || usePlayerStore.getState().currentId !== id) return;
      actions.current.retry();
    };
    const reset = () => {
      advanced = Date.now();
      recovery.current.since = 0;
    };
    const blocked = () => [404, 429, 509].includes(issue);
    const reconnect = () => {
      const state = usePlayerStore.getState();
      if (!connection || !active || !state.playing || state.currentId !== id ||
          navigator.onLine === false || blocked()) return;
      if (!connection.pending) {
        // Joining a different network should not discard a healthy buffer.
        const time = native ? state.currentTime : video.current?.currentTime;
        if (!source || time !== position || Date.now() - advanced < 2000 || recovery.current.attempted) return;
      }
      connection.pending = false;
      recovery.current = { attempted: true, since: 0 };
      reset();
      refresh();
    };
    const poll = () => {
      if (!source || !active || usePlayerStore.getState().currentId !== id) return;
      const state = usePlayerStore.getState();
      const now = Date.now();
      const element = video.current;
      const time = native ? state.currentTime : (element?.currentTime ?? 0);
      // Only continuous progress earns another recovery attempt. A long
      // pause or a second stall must not reset the retry limit.
      if (!state.playing || now - advanced > 2000) recovery.current.since = 0;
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
      // A network outage must not spend either the retry or the watchdog.
      if (connection && navigator.onLine === false && !blocked()) return;
      // Give the range reader a chance to renew a rejected request. Only
      // replace the registration if playback and byte delivery both stopped.
      if (connection && stalled && idle >= 3000 && now - lastDelivery >= 2000 && [401, 403, 410].includes(issue) &&
          !connection.pending && !recovery.current.attempted && !element?.seeking) {
        reconnect();
        return;
      }
      // WebKitGTK can stall at HAVE_CURRENT_DATA even after the entire
      // MP4 has arrived. Restart decoding once without dropping the source
      // or changing the deadline for the normal network recovery.
      if (isLinux && !native && stalled && !restartedDecoder && !blocked() &&
          !connection?.pending && element?.currentSrc === source && !element.paused &&
          !element.seeking && !element.error && time > 0 &&
          element.readyState === HTMLMediaElement.HAVE_CURRENT_DATA &&
          contiguousEnd(element) - time >= 2 * state.speed) {
        restartedDecoder = true;
        element.pause();
        actions.current.play();
      }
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
        ((actions.current.diagnostics && !document.hidden) ||
          (state.playing && (stalled || actions.current.waiting)))
      ) {
        polling = true;
        void api
          .streamStats(source)
          .then((result) => {
            if (!active || !result) return;
            const [bytes, status] = result;
            if (sample && bytes > sample.bytes) lastDelivery = now;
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
      const dropped = !native && actions.current.diagnostics
        ? element?.getVideoPlaybackQuality?.().droppedVideoFrames : undefined;
      const stats = actions.current.diagnostics
        ? [
            loopback && rate !== undefined ? "Network  " + rate.toFixed(2) + " Mbps" : "",
            dropped !== undefined ? "Dropped frames  " + dropped : "",
            providerHealth(issue),
          ]
            .filter(Boolean)
            .join("\n")
        : "";
      setStatsText(stats);
      // Native drivers have their own decoder watchdog. Let Automatic
      // switch engines before applying the WebView retry limit.
      if (!native && stalled && idle >= 20000) {
        advanced = now;
        if (recovery.current.attempted || blocked()) {
          actions.current.stop(
            providerHealth(issue) || "Playback stopped responding. Retry or download the file.",
          );
        } else {
          recovery.current = { attempted: true, since: 0 };
          refresh();
        }
      }
    };
    let timer: number | undefined;
    const updateTimer = () => {
      window.clearInterval(timer);
      const playing = usePlayerStore.getState().playing;
      if (source && (playing || (diagnostics && !document.hidden))) {
        timer = window.setInterval(poll, playing ? 1000 : 5000);
      }
    };
    updateTimer();
    document.addEventListener("visibilitychange", updateTimer);
    const network = connection && (navigator as Navigator & { connection?: EventTarget }).connection;
    let handoffTimer: number | undefined;
    const networkChanged = () => {
      reconnect();
      // WebKit may still report progress from the old buffer during a handoff.
      window.clearTimeout(handoffTimer);
      handoffTimer = window.setTimeout(reconnect, 3500);
    };
    if (connection) window.addEventListener("online", networkChanged);
    network?.addEventListener?.("change", networkChanged);
    const unsubscribe = usePlayerStore.subscribe((current, previous) => {
      if (current.playing === previous.playing) return;
      reset();
      updateTimer();
      if (connection?.pending && current.playing) reconnect();
    });
    if (loopback) window.addEventListener("pawchive:rebound", refresh);
    window.addEventListener("pawchive:seek", reset);
    return () => {
      active = false;
      window.clearInterval(timer);
      unsubscribe();
      document.removeEventListener("visibilitychange", updateTimer);
      window.clearTimeout(handoffTimer);
      window.removeEventListener("online", networkChanged);
      network?.removeEventListener?.("change", networkChanged);
      window.removeEventListener("pawchive:rebound", refresh);
      window.removeEventListener("pawchive:seek", reset);
    };
  }, [id, source, native, video, connection, diagnostics]);

  return { stats: diagnostics ? statsText : "" };
}
