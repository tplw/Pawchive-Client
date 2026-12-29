import { api } from "../../../shared/api";
import { newRequestId } from "../../../shared/lib/requestId";
import { rememberDimensions } from "./metadata";

const PREFETCH_LIMIT = 256;
const prefetchedImages = new Set<string>();
// Resolve older prefetches through cacheMedia again before the backend's
// 30-second handoff window closes. A disk hit mints a fresh URL.
const cachedImages = new Map<string, { localUrl: string; created: number }>();
interface PendingImage {
  promise: Promise<string>;
  requestId?: string;
  users: number;
  cancel?: () => void;
  decode?: () => void;
  promote?: () => void;
}

const browser = new Map<string, PendingImage>();
const disk = new Map<string, PendingImage>();

function trim<T>(values: {
  size: number;
  keys(): IterableIterator<T>;
  delete(key: T): unknown;
}) {
  while (values.size > PREFETCH_LIMIT) {
    const first = values.keys().next().value;
    if (first === undefined) break;
    values.delete(first);
  }
}

/** Mark a full image as loaded and ready for the viewer's image element. */
export function markImagePrefetched(url: string): void {
  prefetchedImages.add(url);
  trim(prefetchedImages);
}

export function isImagePrefetched(url: string): boolean {
  return prefetchedImages.has(url);
}

/** Drop an optimistic prefetch after the image failed to load. */
export function forgetImagePrefetched(url: string): void {
  prefetchedImages.delete(url);
}

/** Record a completed media-cache prefetch and its loopback URL. */
export function markCachedImagePrefetched(
  url: string,
  localUrl: string,
): void {
  cachedImages.set(url, { localUrl, created: Date.now() });
  trim(cachedImages);
}

export function cachedImagePrefetched(url: string): string | null {
  const cached = cachedImages.get(url);
  if (!cached) return null;
  const age = Date.now() - cached.created;
  if (age >= 0 && age < 20_000) return cached.localUrl;
  cachedImages.delete(url);
  return null;
}

export function forgetCachedImage(url: string, localUrl: string): void {
  if (cachedImages.get(url)?.localUrl === localUrl) cachedImages.delete(url);
}

function retain(transfers: Map<string, PendingImage>, url: string, entry: PendingImage) {
  entry.users++;
  let held = true;
  const release = () => {
    if (!held) return;
    held = false;
    entry.users--;
    // Effect cleanup runs before the incoming viewer can adopt the page.
    // Allow that handoff, then cancel only truly abandoned requests.
    queueMicrotask(() => {
      if (entry.users || transfers.get(url) !== entry) return;
      transfers.delete(url);
      entry.cancel?.();
    });
  };
  return { promise: entry.promise, decode: entry.decode, requestId: entry.requestId, release };
}

export function takeImagePrefetch(url: string, cached: boolean) {
  const transfers = cached ? disk : browser;
  const entry = transfers.get(url);
  if (!entry) return null;
  entry.promote?.();
  return retain(transfers, url, entry);
}

function track(transfers: Map<string, PendingImage>, url: string, entry: PendingImage) {
  transfers.set(url, entry);
  void entry.promise.then(localUrl => {
    if (transfers.get(url) !== entry) return;
    if (transfers === disk) {
      transfers.delete(url);
      markCachedImagePrefetched(url, localUrl);
    } else {
      // WebKit drops no-store resources as soon as the last image is
      // released. Keep the original element alive within the lookahead.
      entry.cancel = undefined;
      markImagePrefetched(url);
    }
  }, () => {
    if (transfers.get(url) === entry) transfers.delete(url);
  });
  return retain(transfers, url, entry);
}

export function trackCachedImagePrefetch(url: string, promise: Promise<string>, requestId?: string) {
  return track(disk, url, {
    promise, requestId, users: 0,
    cancel: requestId ? () => { void api.cancelRequest(requestId).catch(() => undefined); } : undefined,
  });
}

export function prefetchImage(url: string, cached: boolean) {
  const transfers = cached ? disk : browser;
  const existing = transfers.get(url);
  if (existing) return retain(transfers, url, existing);
  if (cached ? cachedImagePrefetched(url) : isImagePrefetched(url)) return null;
  if (cached) {
    const id = newRequestId();
    return trackCachedImagePrefetch(url, api.cacheMedia(url, id), id);
  }
  const image = new Image();
  image.decoding = "async";
  image.fetchPriority = "low";
  const promise = new Promise<string>((resolve, reject) => {
    image.onload = () => {
      rememberDimensions(url, image.naturalWidth, image.naturalHeight);
      resolve(url);
    };
    image.onerror = () => reject(new Error("Image unavailable"));
    image.src = url;
  });
  return track(browser, url, {
    promise, users: 0,
    decode: () => { void image.decode?.().catch(() => undefined); },
    promote: () => { image.fetchPriority = "high"; },
    cancel: () => {
      image.onload = image.onerror = null;
      image.removeAttribute?.("src");
    },
  });
}

/** Used by tests. Only session state is held here. */
export function clearImagePrefetchCache(): void {
  prefetchedImages.clear();
  cachedImages.clear();
  browser.clear();
  disk.clear();
}
