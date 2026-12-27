import { api } from "../../../shared/api";
import type { PlaybackProgress } from "../../../shared/types";

/**
 * Latest watch positions for the current app session. The SQLite write is
 * asynchronous, so keeping the newest position in memory prevents a page
 * switch from racing the backend and resuming from an older position.
 */
const progressCache = new Map<string, PlaybackProgress>();
const pendingWrites = new Map<string, PlaybackProgress>();

export function rememberProgress(progress: PlaybackProgress): void {
  progressCache.delete(progress.filePath);
  progressCache.set(progress.filePath, progress);
  if (progressCache.size > 512) progressCache.delete(progressCache.keys().next().value!);
}

export function cachedProgress(key: string): PlaybackProgress | null {
  return progressCache.get(key) ?? null;
}

// Pause, page hide and queue changes can all save the same file before
// SQLite finishes. Send only the newest pending value after each write.
export async function persistProgress(progress: PlaybackProgress): Promise<void> {
  rememberProgress(progress);
  const key = progress.filePath;
  const writing = pendingWrites.has(key);
  pendingWrites.set(key, progress);
  if (writing) return;
  let current = progress;
  for (;;) {
    await api.saveProgress(current).catch(() => undefined);
    const next = pendingWrites.get(key);
    if (!next || current === next) break;
    current = next;
  }
  pendingWrites.delete(key);
}

/** Older installations may have saved a file path instead of the stable key.
 * A record at zero is an intentional restart and supersedes those old paths. */
export async function readProgress(keys: string[], cancelled: () => boolean) {
  for (const key of keys) {
    const cached = cachedProgress(key);
    if (cached) return cached;
    const stored = await api.getProgress(key).catch(() => null);
    if (cancelled()) return null;
    // Playback has already moved on if a save happened during this read.
    // Even seeking to that newer save would wind the running video back.
    if (cachedProgress(keys[0]) || cachedProgress(key)) return null;
    if (stored) {
      rememberProgress(stored);
      return stored;
    }
  }
  return null;
}

export function clearProgressCache(): void {
  progressCache.clear();
}
