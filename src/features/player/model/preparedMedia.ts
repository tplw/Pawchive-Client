import type { ResolvedMedia } from "../../../shared/types";

// A registration is single-use. Keep the next queue item separate so
// browsing a large post cannot evict an already primed stream.
type PreparedMedia = ResolvedMedia & { cached?: boolean };
type Entry = { media: PreparedMedia; created: number };
const probes = new Map<string, Entry>();
let next: (Entry & { url: string; cache: boolean }) | undefined;

export function rememberProbe(url: string, media: ResolvedMedia) {
  probes.delete(url);
  probes.set(url, { media, created: Date.now() });
  if (probes.size > 12) probes.delete(probes.keys().next().value!);
}

export function prepareNext(url: string, media: PreparedMedia, cache: boolean) {
  next = { url, media, cache, created: Date.now() };
}

export function takePrepared(url: string, cache: boolean, encrypted: boolean) {
  const probe = probes.get(url);
  probes.delete(url);
  const primed = next;
  next = undefined;
  const entry = primed?.url === url && primed.cache === cache
    ? primed : !cache || encrypted ? probe : undefined;
  if (!entry) return;
  const age = Date.now() - entry.created;
  if (age >= 0 && age < 25_000) return entry.media;
}
