import { expect, it } from "vitest";
import { cueAt, parseCues, webTracks } from "./tracks";

it("handles SRT counters, overlaps, numeric cues and seeking back without interpreting markup", () => {
  const cues = parseCues(
    "1\r\n00:01:02,500 --> 00:01:04,100\r\n42\r\n\r\n2\r\n00:01:03,000 --> 00:01:06,100\r\n<i>Text</i>\n<img src=x>",
  );
  expect(cueAt(cues, 66.1)).toBe("");
  expect(cueAt(cues, 63)).toBe("42\nText");
  expect(cueAt(cues, 62.5)).toBe("42");
  expect(cueAt(cues, 62)).toBe("");
});

it("supports WebVTT cue IDs, settings, and hours, ignoring malformed cues", () => {
  const cues = parseCues(
    "\uFEFFWEBVTT\n\nNOTE ignored\n\nname\n01:03.500 --> 01:05.000 align:start\nhello &amp; hi\n\n01:01:00.000 --> 01:03:00.000\nEND\n\n01:44.000 --> 01:33.000\nBAD",
  );
  expect(cueAt(cues, 64)).toBe("hello & hi");
  expect(cueAt(cues, 3670)).toBe("END");
  expect(cues).toHaveLength(2);
});

it("switches only audible and caption tracks and keeps metadata intact", () => {
  const audioTracks = [{ enabled: true }, { enabled: false, language: "fr" }];
  const textTracks = [
    { kind: "metadata", mode: "hidden" },
    { kind: "subtitles", mode: "disabled" },
  ];
  const video = { audioTracks, textTracks } as unknown as HTMLVideoElement;
  webTracks(video, { kind: "audio", index: 1 });
  expect(audioTracks.map((x) => x.enabled)).toEqual([false, true]);
  const tracks = webTracks(video, { kind: "subtitle", index: 1 });
  expect(tracks.map((t) => t.selected)).toEqual([false, true, true]);
  expect(textTracks[0].mode).toBe("hidden");
  webTracks(video, { kind: "subtitle", index: -1 });
  expect(textTracks[1].mode).toBe("disabled");
});
