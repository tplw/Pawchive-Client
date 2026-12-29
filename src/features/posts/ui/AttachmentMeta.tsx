import { useEffect, useState } from "react";
import { api } from "../../../shared/api";
import { cn, formatBytes, MEDIA_PROVIDER_LABELS } from "../../../shared/lib/format";
import { rememberProbe } from "../../player/model/preparedMedia";
import { needsMediaResolution } from "../../player/model/queue";
import { usePlayerStore } from "../../player/model/store";
import type { Attachment } from "../../../shared/types";

import { useInView } from "../../../shared/lib/useInView";
import { knownDimensions, knownSize, rememberDimensions, rememberSize, scheduleMetadata } from "../../media/model/metadata";

function videoResolution(
  url: string,
  signal: AbortSignal,
): Promise<{ width: number; height: number } | null> {
  return new Promise((resolve) => {
    const video = document.createElement("video");
    video.preload = "metadata";
    video.muted = true;
    video.playsInline = true;
    const finish = (size: { width: number; height: number } | null) => {
      window.clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      video.onloadedmetadata = null;
      video.onerror = null;
      video.removeAttribute("src");
      try {
        video.load();
      } catch {
        // Best-effort decoder release.
      }
      resolve(size);
    };
    const abort = () => finish(null);
    const timer = window.setTimeout(abort, 15000);
    signal.addEventListener("abort", abort, { once: true });
    video.onloadedmetadata = () => {
      finish(
        video.videoWidth > 0 && video.videoHeight > 0
          ? { width: video.videoWidth, height: video.videoHeight }
          : null,
      );
    };
    video.onerror = () => finish(null);
    video.src = url;
  });
}

export function AttachmentMeta({
  attachment,
  className,
}: {
  attachment: Attachment;
  className?: string;
}) {
  const deferVideoDimensions = usePlayerStore((state) => attachment.kind === "video" && state.playing);
  const [size, setSize] = useState<number | null>(null);
  const [resolution, setResolution] = useState<{
    width: number;
    height: number;
  } | null>(null);

  const { ref, inView } = useInView<HTMLSpanElement>("240px", false);
  const { url, kind, localPath, downloadUrl, locked, resolving, unavailable } = attachment;
  useEffect(() => {
    const key = localPath || url;
    const sizeKey = localPath || downloadUrl || url;
    setSize(knownSize(sizeKey) ?? null);
    setResolution(knownDimensions(key) ?? null);
    if (!inView || locked || resolving || unavailable) return;

    // Playback suppresses competing video decoders, but size only needs
    // provider metadata or response headers.
    const probeVideo = kind === "video" && !deferVideoDimensions && !knownDimensions(key);
    const probeImage = kind === "image" && !knownDimensions(key);
    if (!probeVideo && !probeImage && knownSize(sizeKey)) return;

    return scheduleMetadata(async (signal) => {
      let source = url;
      if (localPath) {
        source = await api.localMediaUrl(localPath);
      } else if (probeVideo && needsMediaResolution(url)) {
        const media = await api.resolveMedia(url, false, signal).catch(() => null);
        if (signal.aborted) return;
        source = media?.url ?? "";
        if (media) {
          rememberProbe(url, media);
          rememberSize(sizeKey, media.size);
        }
      }
      if (signal.aborted) return;

      const readSize = async () => {
        if (!knownSize(sizeKey)) {
          const bytes = localPath
            ? await fetch(source, { method: "HEAD", signal }).then((response) =>
                response.ok ? Number(response.headers.get("content-length")) : null)
            : await api.getMediaSize(sizeKey, signal);
          if (signal.aborted) return;
          if (bytes) rememberSize(sizeKey, bytes);
        }
        setSize(knownSize(sizeKey) ?? null);
      };

      const readDimensions = async () => {
        if (!probeImage && !(probeVideo && source)) return;
        const value = probeImage
          ? await api.getImageDimensions(url, signal, localPath ?? undefined)
          : await videoResolution(source, signal);
        if (signal.aborted || !value) return;
        rememberDimensions(key, value.width, value.height);
        setResolution(value);
      };

      // Start the size lookup without waiting for the video decoder. Keep
      // image probes sequential to limit network traffic in galleries.
      if (probeVideo) {
        await Promise.allSettled([readSize(), readDimensions()]);
      } else {
        await readSize().catch(() => undefined);
        if (!signal.aborted) await readDimensions();
      }
    });
  }, [inView, url, kind, localPath, downloadUrl, locked, resolving, unavailable, deferVideoDimensions]);

  const parts: string[] = [MEDIA_PROVIDER_LABELS[attachment.provider]];
  if (resolution) parts.push(`${resolution.width}×${resolution.height}`);
  if (size) parts.push(formatBytes(size));
  return (
    <span
      ref={ref}
      className={cn(
        "mt-0.5 block text-[9px] tabular-nums text-dim",
        className,
      )}
    >
      {parts.join(" · ")}
    </span>
  );
}

