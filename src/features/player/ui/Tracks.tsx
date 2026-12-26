import { useEffect, useRef, useState, type RefObject } from "react";
import { api } from "../../../shared/api";
import { Button, Modal } from "../../../shared/ui";
import type { PlayerTrack, TrackChoice } from "../../../shared/types";
import { cueAt, parseCues, webTracks } from "../model/tracks";
import { usePlayerStore } from "../model/store";

type Sidecar = { name: string; cues: ReturnType<typeof parseCues> };

export function Tracks({
  open,
  close,
  videoRef,
  native,
  sessionId,
  source,
  expanded,
  controlsVisible,
}: {
  open: boolean;
  close: () => void;
  videoRef: RefObject<HTMLVideoElement | null>;
  native: boolean;
  sessionId?: string;
  source: string | null;
  expanded: boolean;
  controlsVisible: boolean;
}) {
  const [tracks, setTracks] = useState<PlayerTrack[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [file, setFile] = useState<Sidecar>();
  const [enabled, setEnabled] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const generation = useRef(0);
  const time = usePlayerStore((state) => state.currentTime);
  const cue = expanded && enabled && file ? cueAt(file.cues, time) : "";
  const audio = tracks.filter((t) => t.kind === "audio");
  const subtitles = tracks.filter((t) => t.kind === "subtitle");

  useEffect(() => {
    if (!open) return;
    const id = ++generation.current;
    const video = videoRef.current;
    setError("");
    setTracks([]);
    setBusy(false);
    if (native && sessionId) {
      setBusy(true);
      void api
        .nativeTracks(sessionId)
        .then((result) => {
          if (id === generation.current) setTracks(result);
        })
        .catch(() => {
          if (id === generation.current) setError("Embedded tracks are unavailable.");
        })
        .finally(() => {
          if (id === generation.current) setBusy(false);
        });
    }
    const update = () => {
      if (!native && video && source && video.getAttribute("src") === source)
        setTracks(webTracks(video));
    };
    update();
    video?.addEventListener("loadedmetadata", update);
    video?.textTracks?.addEventListener?.("addtrack", update);
    return () => {
      generation.current = id + 1;
      video?.removeEventListener("loadedmetadata", update);
      video?.textTracks?.removeEventListener?.("addtrack", update);
    };
  }, [open, native, sessionId, source, videoRef]);

  const choose = async (choice: TrackChoice, sidecar?: Sidecar, id = generation.current) => {
    if (generation.current !== id) return;
    setBusy(true);
    setError("");
    try {
      const video = videoRef.current;
      if (native && sessionId && (!sidecar || subtitles.some((track) => track.selected))) {
        const result = await api.nativeTracks(sessionId, choice);
        if (id !== generation.current) return;
        setTracks(result);
      } else if (!native && video) setTracks(webTracks(video, choice));
      if (choice.kind === "subtitle") {
        if (sidecar) setFile(sidecar);
        setEnabled(Boolean(sidecar));
      }
    } catch {
      if (id === generation.current) setError("The player could not switch tracks.");
    } finally {
      if (id === generation.current) setBusy(false);
    }
  };

  const loadFile = async (input: File) => {
    const id = generation.current;
    if (!/\.(srt|vtt)$/i.test(input.name) || input.size > 5 * 1024 * 1024) {
      setError("Choose an SRT or WebVTT file up to 5 MiB.");
      return;
    }
    setBusy(true);
    try {
      const cues = parseCues(await input.text());
      if (!cues.length) throw new Error();
      await choose({ kind: "subtitle", index: -1 }, { name: input.name, cues }, id);
    } catch {
      if (id === generation.current) {
        setBusy(false);
        setError("No readable subtitle cues found. Choose a UTF-8 SRT or WebVTT file.");
      }
    }
  };
  const selectClass = "mt-1 w-full rounded-lg border border-line bg-base px-3 py-2 text-sm text-ink";

  return (
    <>
      {cue && (
        <div
          className="pointer-events-none absolute inset-x-4 z-20 whitespace-pre-line break-words text-center text-[clamp(16px,3.4vmin,32px)] font-medium leading-relaxed text-white"
          style={{
            bottom: controlsVisible
              ? "min(46%, calc(9rem + env(safe-area-inset-bottom)))"
              : "calc(6% + env(safe-area-inset-bottom))",
          }}
        >
          <span className="box-decoration-clone rounded bg-black/75 px-2 py-0.5">{cue}</span>
        </div>
      )}
      <Modal open={open} onClose={close} title="Audio and subtitles">
        <div className="space-y-4 text-sm">
          <label className="block">
            Audio
            <select
              className={selectClass}
              disabled={busy || audio.length < 2}
              value={audio.find((t) => t.selected)?.index ?? -1}
              onChange={(e) => void choose({ kind: "audio", index: Number(e.target.value) })}
            >
              {!audio.some((t) => t.selected) && (
                <option value={-1} disabled>
                  Default
                </option>
              )}
              {audio.map((track, i) => (
                <option key={track.index} value={track.index}>
                  {track.label || "Audio " + (i + 1)}
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            Subtitles
            <select
              className={selectClass}
              disabled={busy || (!file && !subtitles.length)}
              value={enabled ? "file" : (subtitles.find((t) => t.selected)?.index ?? -1)}
              onChange={(e) => {
                const local = e.target.value === "file";
                void choose(
                  { kind: "subtitle", index: local ? -1 : Number(e.target.value) },
                  local ? file : undefined,
                );
              }}
            >
              <option value={-1}>Off</option>
              {subtitles.map((track, i) => (
                <option key={track.index} value={track.index}>
                  {track.label || "Subtitles " + (i + 1)}
                </option>
              ))}
              {file && <option value="file">{file.name}</option>}
            </select>
          </label>
          <input
            type="file"
            ref={picker}
            hidden
            accept=".srt,.vtt,text/vtt,application/x-subrip"
            aria-label="Subtitle file"
            onChange={(event) => {
              const input = event.target.files?.[0];
              event.target.value = "";
              if (input) void loadFile(input);
            }}
          />
          <Button variant="secondary" size="sm" onClick={() => picker.current?.click()} disabled={busy}>
            Load SRT or WebVTT
          </Button>
          <p className="text-xs text-muted">
            Embedded tracks depend on the playback engine. Local subtitles stay in this player for the
            current item.
          </p>
          {error && (
            <p role="alert" className="text-xs text-accent">
              {error}
            </p>
          )}
        </div>
      </Modal>
    </>
  );
}
