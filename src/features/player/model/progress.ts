import type { PlaybackProgress } from "../../../shared/types";

/**
 * Latest watch positions for the current app session. The SQLite write is
 * asynchronous, so keeping the newest position in memory prevents a page
 * switch from racing the backend and resuming from an older position.
 */
const progressCache = new Map<string, PlaybackProgress>();

export function rememberProgress(progress: PlaybackProgress): void {
  progressCache.delete(progress.filePath);
  progressCache.set(progress.filePath, progress);
  if (progressCache.size > 512) progressCache.delete(progressCache.keys().next().value!);
}

export function cachedProgress(key: string): PlaybackProgress | null {
  return progressCache.get(key) ?? null;
}

export function clearProgressCache(): void {
  progressCache.clear();
}
