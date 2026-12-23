import { useEffect, useState, type ComponentProps } from "react";
import { useAppStore } from "../app/store";
import { api } from "./api";
import { artworkGeneration, readArtwork, storeArtwork } from "./lib/artworkCache";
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
  listeners: Set<(blob?: Blob) => void>;
};
const pending = new Map<string, Job>();
const waiting = new Set<string>();
let active = 0;

function drain() {
  while (waiting.size && active < (isMobile ? 2 : 4)) {
    const url = waiting.values().next().value!;
    waiting.delete(url);
    const job = pending.get(url)!;
    active++;
    void preview(url, job.controller.signal)
      .catch(() => undefined)
      .then((blob) => {
        for (const receive of job.listeners) receive(blob);
      })
      .finally(() => {
        active--;
        if (pending.get(url) === job) pending.delete(url);
        drain();
      });
  }
}

function subscribe(url: string, receive: (blob?: Blob) => void) {
  let job = pending.get(url);
  if (!job) {
    job = { controller: new AbortController(), listeners: new Set() };
    pending.set(url, job);
    waiting.add(url);
  }
  job.listeners.add(receive);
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
    return <img {...props} />;
  return <CachedImage key={props.src} {...props} />;
}

function CachedImage({ src, ref: forwarded, ...props }: Props) {
  const { ref, inView } = useInView<HTMLImageElement>("240px 0px", false);
  const [source, setSource] = useState<string>();
  useEffect(() => {
    if (!inView) return;
    let objectUrl: string | undefined;
    let disposed = false;
    let cancel: (() => void) | undefined;
    const show = (blob?: Blob) => {
      if (blob) objectUrl = URL.createObjectURL(blob);
      setSource(objectUrl ?? src);
    };
    // Local reads do not need a slot in the bounded network queue.
    void readArtwork(src).catch(() => undefined).then((blob) => {
      if (disposed) return;
      if (blob) show(blob);
      else cancel = subscribe(src, show);
    });
    return () => {
      disposed = true;
      cancel?.();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      setSource(undefined);
    };
  }, [inView, src]);
  return (
    <img
      {...props}
      ref={(node) => {
        ref.current = node;
        if (typeof forwarded === "function") forwarded(node);
        else if (forwarded) forwarded.current = node;
      }}
      loading="eager"
      src={source}
      onError={(event) => {
        if (source && source !== src) setSource(src);
        else props.onError?.(event);
      }}
    />
  );
}
