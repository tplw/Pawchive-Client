import { nativePlayerName } from "../../../shared/lib/platform";
import { APP_VERSION } from "../../../shared/lib/version";
import { create } from "zustand";
import type { NativeFailure, NativeSnapshot, QueueItem } from "../../../shared/types";
import { providerForUrl } from "./queue";
import { knownSize } from "../../media/model/metadata";
import { usePlayerStore } from "./store";

export type TrackInfo = Pick<NativeSnapshot, "width" | "height" | "bitrate" | "codec">;

const formats = new Map([["avc1", "H.264"], ["hvc1", "HEVC"], ["hev1", "HEVC"], ["av01", "AV1"], ["vp09", "VP9"]]);

export function playbackStats(
  item: QueueItem, native: boolean, track: TrackInfo, duration: number,
  currentTime: number, buffered: number, speed: number,
) {
  const seconds = Math.max(0, buffered - currentTime) / speed;
  const full = duration > 0 && buffered >= duration - 0.1;
  const health = full ? "complete" : seconds >= 20 ? "full" : seconds >= 4 ? "healthy" : "low";
  const size = knownSize(item.url);
  const bitrate = track.bitrate || (size && duration > 0 ? size * 8 / duration : 0);
  const codec = track.codec && /^[A-Za-z0-9]{1,4}$/.test(track.codec)
    ? " / " + (formats.get(track.codec) ?? track.codec) : "";
  return [
    "Decoder  " + (native ? nativePlayerName : "WebView") + codec,
    item.mediaKind === "audio" ? "Audio only" : "Resolution  " + (track.width && track.height ? track.width + " × " + track.height : "—"),
    "Est. bitrate  " + (bitrate ? (bitrate / 1e6).toFixed(2) + " Mbps" : "—"),
    buffered < 0 ? "Buffer  —" : "Buffer  " + seconds.toFixed(1) + " s · " + health,
  ].join("\n");
}

const causes: Record<NativeFailure, string> = {
  frame: "No displayable frame",
  startup: "Timed out opening the stream",
  buffer: "Playback stalled",
  seek: "Seek did not finish",
  surface: "Video surface unavailable",
};

// Keep only a single session-local report. Never include raw errors, URLs or item identifiers.
export const usePlaybackReport = create<{ report: string | null }>(() => ({ report: null }));

export function recordPlaybackFailure(
  reason: "native" | "fallback" | "source" | "webView",
  track: TrackInfo, code?: number, cause?: NativeFailure,
) {
  const state = usePlayerStore.getState();
  const item = state.queue.find(entry => entry.id === state.currentId);
  if (!item) return;
  const native = reason === "native" || reason === "fallback";
  const detail = {
    native: "Native playback failed",
    fallback: "Native playback failed, switching to WebView",
    source: "Unable to open media",
    webView: ["WebView playback failed", "Playback aborted", "Network error", "Decode error", "Unsupported source"][code ?? 0] ?? "WebView playback failed",
  }[reason];
  const report = [
    "Pawchive " + APP_VERSION + " · " + new Date().toISOString(), cause ? detail + " · " + causes[cause] : detail,
    "Source  " + (item.localPath ? "download" : providerForUrl(item.url)),
    "Position  " + state.currentTime.toFixed(1) + " / " + state.duration.toFixed(1) + " s · " + state.speed + "×",
    playbackStats(item, native, track, state.duration, state.currentTime, state.buffered, state.speed),
  ].join("\n");
  usePlaybackReport.setState({ report });
}
