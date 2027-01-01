import { DeferGridImages } from "./CardGrid";
import { useCallback, useContext, useEffect, useRef, useState, type ComponentProps } from "react";
import { useAppStore } from "../app/store";
import { api } from "./api";
import { artworkGeneration, readArtwork, recentArtworkUrl, storeArtwork, touchArtwork } from "./lib/artworkCache";
import { isMobile } from "./lib/platform";
import { useInView } from "./lib/useInView";

export function publicArtwork(url: string) {
  return /^https:\/\/(?:pawchive\.pw\/(?:icons|banners)\/|img\.pawchive\.pw\/thumbnail\/data\/)[^?#]+$/.test(
    url,
  );
}

async function preview(url: string, signal: AbortSignal) {
  const epoch = artworkGeneration();
  signal.throwIfAborted();
  const bytes = await api.getCardArtwork(url, signal);
  signal.throwIfAborted();
  const blob = new Blob([bytes]);
  const bitmap = await createImageBitmap(blob);
  try {
    signal.throwIfAborted();
    const limit = url.includes("/icons/") ? 160 : 720;
    const scale = Math.min(1, limit / Math.max(bitmap.width, bitmap.height));
    let result = blob;
    if (scale < 1 || blob.size > 128 * 1024) {
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const context = canvas.getContext("2d");
      if (!context) return blob;
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      result = await new Promise<Blob>((resolve) =>
        canvas.toBlob((value) => resolve(value ?? blob), "image/webp", 0.82),
      );
    }
    if (!signal.aborted) void storeArtwork(url, result, epoch).catch(() => undefined);
    return result;
  } finally {
    bitmap.close();
  }
}

type Job = {
  controller: AbortController;
  listeners: Map<(blob?: Blob) => void, { current: boolean }>;
};
const pending = new Map<string, Job>();
const waiting = new Set<string>();
let active = 0;

function drain() {
  while (waiting.size && active < (isMobile ? 2 : 4)) {
    let url = waiting.values().next().value!;
    for (const candidate of waiting) {
      if ([...pending.get(candidate)!.listeners.values()].some(priority => priority.current)) {
        url = candidate;
        break;
      }
    }
    waiting.delete(url);
    const job = pending.get(url)!;
    active++;
    void preview(url, job.controller.signal)
      .catch(() => undefined)
      .then((blob) => {
        for (const receive of job.listeners.keys()) receive(blob);
      })
      .finally(() => {
        active--;
        if (pending.get(url) === job) pending.delete(url);
        drain();
      });
  }
}

function subscribe(url: string, visible: { current: boolean }, receive: (blob?: Blob) => void) {
  let job = pending.get(url);
  if (!job) {
    job = { controller: new AbortController(), listeners: new Map() };
    pending.set(url, job);
    waiting.add(url);
  }
  job.listeners.set(receive, visible);
  drain();
  return () => {
    job.listeners.delete(receive);
    if (!job.listeners.size && pending.get(url) === job) {
      waiting.delete(url);
      pending.delete(url);
      job.controller.abort();
    }
  };
}

type Props = ComponentProps<"img"> & { src: string };
export function CardImage(props: Props) {
  const enabled = useAppStore((state) => state.settings.cacheMedia);
  if (
    !enabled ||
    !publicArtwork(props.src) ||
    typeof createImageBitmap === "undefined" ||
    typeof indexedDB === "undefined"
  )
    return props.loading === "eager" ? <img {...props} /> : <DirectImage {...props} />;
  return <CachedImage key={props.src} {...props} />;
}

function DirectImage({ ref: forwarded, ...props }: Props) {
  const { ref, inView } = useInView<HTMLImageElement>("0px", false);
  return <img {...props} fetchPriority={props.fetchPriority ?? (inView ? "high" : "auto")}
    ref={(node) => {
      ref.current = node;
      if (typeof forwarded === "function") forwarded(node);
      else if (forwarded) forwarded.current = node;
    }} />;
}

function CachedImage(props: Props) {
  // The grid already bounds the number of mounted cards. A recent local
  // hit can paint immediately, even during a jump. If evicted mid-load,
  // fall back to the usual lazy disk/network path.
  const [recent, setRecent] = useState(() => recentArtworkUrl(props.src));
  useEffect(() => {
    if (recent) touchArtwork(props.src);
  }, [recent, props.src]);
  return recent
    ? <img {...props} src={recent} loading="eager" onError={() => setRecent(undefined)} />
    : <PendingImage {...props} />;
}

function PendingImage({ src, ref: forwarded, ...props }: Props) {
  const jumping = useContext(DeferGridImages);
  const margin = src.includes("/thumbnail/") ? "1200px 0px" : "420px 0px";
  const { ref, inView } = useInView<HTMLImageElement>(margin, false);
  const { inView: visible } = useInView("0px", false, ref);
  const priority = useRef(false);
  useEffect(() => { priority.current = visible; }, [visible]);
  const [miss, setMiss] = useState(false);
  const ownedUrl = useRef<string | undefined>(undefined);
  const [source, setSource] = useState<string>();
  const show = useCallback((blob?: Blob) => {
    // Oversize or uncached results still need a card-owned URL.
    const shared = recentArtworkUrl(src);
    if (blob && !shared) ownedUrl.current = URL.createObjectURL(blob);
    setSource(shared ?? ownedUrl.current ?? src);
  }, [src]);
  useEffect(() => {
    if (!inView) return;
    let disposed = false;
    // Local reads do not need a slot in the bounded network queue.
    void readArtwork(src).catch(() => undefined).then((blob) => {
      if (disposed) return;
      if (blob) show(blob);
      else setMiss(true);
    });
    return () => {
      disposed = true;
      if (ownedUrl.current) URL.revokeObjectURL(ownedUrl.current);
      ownedUrl.current = undefined;
      setMiss(false);
      setSource(undefined);
    };
  }, [inView, show, src]);
  useEffect(() => {
    if (!inView || !miss || jumping) return;
    return subscribe(src, priority, blob => {
      show(blob);
      setMiss(false);
    });
  }, [inView, miss, jumping, show, src]);
  return (
    <img
      {...props}
      ref={(node) => {
        ref.current = node;
        if (typeof forwarded === "function") forwarded(node);
        else if (forwarded) forwarded.current = node;
      }}
      loading="eager"
      fetchPriority={visible ? "high" : "low"}
      src={source}
      onError={(event) => {
        if (source && source !== src) setSource(src);
        else props.onError?.(event);
      }}
    />
  );
}
