import type { PlayerTrack, TrackChoice } from "../../../shared/types";

type AudioTrack = { enabled: boolean; label?: string; language?: string };

export function webTracks(video: HTMLVideoElement, choice?: TrackChoice): PlayerTrack[] {
  const audio = (video as HTMLVideoElement & { audioTracks?: ArrayLike<AudioTrack> }).audioTracks;
  const result: PlayerTrack[] = [];
  const tracks = Array.from(audio ?? []);
  if (choice?.kind === "audio" && tracks[choice.index]) {
    tracks[choice.index].enabled = true;
    tracks.forEach((track, index) => {
      if (index !== choice.index) track.enabled = false;
    });
  }
  tracks.forEach((track, index) =>
    result.push({
      kind: "audio",
      index,
      label: track.label || track.language || "",
      selected: track.enabled,
    }),
  );
  Array.from(video.textTracks ?? []).forEach((track, index) => {
    if (track.kind !== "subtitles" && track.kind !== "captions") return;
    if (choice?.kind === "subtitle") track.mode = index === choice.index ? "showing" : "disabled";
    result.push({
      kind: "subtitle",
      index,
      label: track.label || track.language || "",
      selected: track.mode === "showing",
    });
  });
  return result;
}

interface Cue {
  start: number;
  end: number;
  text: string;
  latestEnd: number;
}

function seconds(time: string) {
  if (!/^(?:\d{2,6}:)?[0-5]\d:[0-5]\d[.,]\d{3}$/.test(time)) return NaN;
  return time
    .replace(",", ".")
    .split(":")
    .reduce((value, part) => value * 60 + Number(part), 0);
}

// Treat sidecars as text only. No HTML, URL resolution or external resources.
export function parseCues(raw: string): Cue[] {
  const cues: Cue[] = [];
  for (const block of raw.replace(/\r\n?/g, "\n").split(/\n(?:[ \t]*\n)+/)) {
    const lines = block.trim().split("\n");
    if (/^(?:NOTE|STYLE|REGION|WEBVTT)(?:\s|$)/.test(lines[0])) continue;
    const at = lines[0].includes("-->") ? 0 : 1;
    const match = /^(\S+)\s+-->\s+(\S+)/.exec(lines[at] ?? "");
    if (!match) continue;
    const start = seconds(match[1]),
      end = seconds(match[2]);
    if (!(end > start)) continue;
    const text = lines
      .slice(at + 1)
      .join("\n")
      .slice(0, 4096)
      .replace(/<[^<>]*>/g, "")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&nbsp;/g, " ")
      .replace(/&amp;/g, "&")
      .trim();
    if (text) cues.push({ start, end, text, latestEnd: end });
  }
  cues.sort((a, b) => a.start - b.start);
  for (let i = 1; i < cues.length; i++) cues[i].latestEnd = Math.max(cues[i - 1].latestEnd, cues[i].end);
  return cues;
}

export function cueAt(cues: Cue[], time: number) {
  let lo = 0,
    hi = cues.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (cues[mid].start <= time) lo = mid + 1;
    else hi = mid;
  }
  const visible: string[] = [];
  for (let i = lo - 1; i >= 0 && cues[i].latestEnd > time && visible.length < 4; --i) {
    if (cues[i].end > time) visible.push(cues[i].text);
  }
  return visible.reverse().join("\n");
}
