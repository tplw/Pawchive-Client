import { useEffect, useState } from "react";
import { api } from "../../../shared/api";
import { scheduleMetadata } from "./metadata";
import { needsArchiveRefresh } from "./providers";

/** Resolve visible library previews through the same bounded queue as image metadata. */
export function useArchivePreview(url: string | null | undefined, visible: boolean) {
  const [resolved, setResolved] = useState<{ key: string; src: string }>();
  const key = visible && needsArchiveRefresh(url) ? url : null;
  useEffect(() => {
    if (!key) return;
    return scheduleMetadata(async signal => {
      const media = await api.resolveMedia(key, false, signal);
      if (!signal.aborted) setResolved({ key, src: media.url });
    });
  }, [key]);
  if (!visible || !url) return undefined;
  if (!key) return url;
  return resolved?.key === key ? resolved.src : undefined;
}
