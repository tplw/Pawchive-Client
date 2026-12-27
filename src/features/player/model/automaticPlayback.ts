import { nativePlayerName } from "../../../shared/lib/platform";
import type { QueueItem } from "../../../shared/types";
import { providerForUrl } from "./queue";
import { isHlsUrl } from "./sourceRecovery";

type Candidate = Pick<QueueItem, "id" | "fileName" | "mediaKind" | "localPath" | "url">;
const lifetime = 7 * 86400000;
const successes = new Map<string, { group: string; expires: number }>();

function activeHint(group: string) {
  try {
    const remaining = Number(localStorage.getItem(group)) - Date.now();
    return remaining > 0 && remaining <= lifetime;
  } catch {
    return false;
  }
}

// Decide once per selection. The current decoder must never change merely
// because a preference was learned, expired or cleared during playback.
export class AutomaticPlan {
  readonly webFirst: boolean;
  private readonly group: string;
  private readonly id: string;
  private readonly video: boolean;
  private recorded = false;

  constructor(item: Candidate) {
    const provider = item.localPath ? "local" : providerForUrl(item.url);
    const format = !item.localPath && isHlsUrl(item.url) ? "m3u8"
      : /\.(webm|mp4|m4v|mov|mkv|avi|ogv|wmv|mp3|aac|flac|wav|m4a|ogg|opus|wma|aiff)$/i
        .exec(item.fileName)?.[1].toLowerCase();
    this.video = item.mediaKind === "video";
    this.id = item.id;
    this.group = format ? ["pawchive-engine-hint", nativePlayerName, provider, this.video ? "video" : "audio", format].join(":") : "";
    const previous = successes.get(this.id);
    this.webFirst = Boolean(this.group && (
      (previous?.group === this.group && previous.expires > Date.now()) ||
      activeHint(this.group) ||
      (nativePlayerName === "AVPlayer" && this.video && format === "webm" &&
        document.createElement("video").canPlayType('video/webm; codecs="vp9"'))
    ));
  }

  // A seek, network failure, or an advancing audio clock over black video
  // is insufficient evidence. The caller only offers native frame failures.
  confirm(video: Pick<HTMLVideoElement, "played" | "seeking" | "videoWidth">) {
    if (this.recorded || !this.group || this.webFirst || video.seeking || (this.video && !video.videoWidth)) return;
    const ranges = video.played;
    for (let i = 0; i < ranges.length; i++) {
      if (ranges.end(i) - ranges.start(i) < 5) continue;
      this.recorded = true;
      const now = Date.now();
      const expires = now + lifetime;
      // Keep file identities only in bounded, process-local memory. Only
      // persist a broad format preference after two distinct successes.
      const proven = Array.from(successes).some(([id, entry]) =>
        id !== this.id && entry.group === this.group && entry.expires > now);
      successes.delete(this.id);
      successes.set(this.id, { group: this.group, expires });
      if (successes.size > 128) successes.delete(successes.keys().next().value!);
      if (proven) {
        try { localStorage.setItem(this.group, String(expires)); } catch { /* storage unavailable */ }
      }
      return;
    }
  }

  reject() {
    this.recorded = true;
    successes.delete(this.id);
    if (this.group) {
      try { localStorage.removeItem(this.group); } catch { /* storage unavailable */ }
    }
  }
}
