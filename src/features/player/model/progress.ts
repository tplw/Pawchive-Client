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
  const [key] = keys;
  if (!key) return null;
  const latest = cachedProgress(key);
  if (latest) return latest;
  // Stop before the first session hit. An older SQLite row for that
  // same path must never replace it.
  const hit = keys.findIndex(path => cachedProgress(path) !== null);
  const paths = hit < 0 ? keys : keys.slice(0, hit);
  const stored = await api.getProgress(key, paths.slice(1)).catch(() => null);
  if (cancelled() || paths.some(path => cachedProgress(path))) return null;
  if (stored) rememberProgress(stored);
  return stored ?? (hit < 0 ? null : cachedProgress(keys[hit]));
}

export function clearProgressCache(): void {
  progressCache.clear();
}
