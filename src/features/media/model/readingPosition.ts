import { useLayoutEffect, useRef, useState } from "react";
import type { Attachment } from "../../../shared/types";
import { clampPan } from "./useImageViewerGestures";

const storageKey = "pawchive-comic-positions";
const limit = 64;
type Position = { post: number; page: number; zoom: number; x: number; y: number };

// A local lookup tag only. Never write a path, URL, title, or provider
// credentials into the reading history.
function tag(value: string): number {
  let n = 2166136261;
  for (let i = 0; i < value.length; i++) n = Math.imul(n ^ value.charCodeAt(i), 16777619);
  return n >>> 0;
}

export function comicKey(post: { service: string; creatorId: string; postId: string }) {
  return tag(JSON.stringify([post.service, post.creatorId, post.postId]));
}

function positions(): Position[] {
  try {
    const entries: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "[]");
    if (!Array.isArray(entries)) return [];
    return entries.slice(-limit).filter(row =>
      Number.isInteger(row?.post) && Number.isInteger(row.page) &&
      Number.isFinite(row.zoom) && row.zoom >= 1 && row.zoom <= 5 &&
      Number.isFinite(row.x) && Number.isFinite(row.y))
      .map(({ post, page, zoom, x, y }) => ({ post, page, zoom, x, y }));
  } catch {
    return [];
  }
}

export function resumeComicIndex(post: number, images: Attachment[]) {
  const saved = positions().find(entry => entry.post === post);
  if (!saved) return 0;
  let found = -1;
  for (let i = 0; i < images.length; i++) {
    const item = images[i];
    if (saved.page !== tag(item.path)) continue;
    if (found !== -1 || item.locked || item.resolving || item.unavailable) return 0;
    found = i;
  }
  return Math.max(0, found);
}

function write(position: Position) {
  const entries = positions().filter(row => row.post !== position.post);
  entries.push(position);
  try {
    localStorage.setItem(storageKey, JSON.stringify(entries.slice(-limit)));
  } catch {
    // Storage may be disabled. Keep the open viewer usable.
  }
}

export function useReadingPosition(post: number | undefined, image: Attachment | undefined, loaded: boolean) {
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const latest = useRef<Position | null>(null);
  const path = image?.path;
  const identity = image?.localPath || image?.url;
  useLayoutEffect(() => {
    if (zoom <= 1) setPan({ x: 0, y: 0 });
  }, [zoom]);
  useLayoutEffect(() => {
    const page = post !== undefined && path ? tag(path) : undefined;
    const saved = page !== undefined
      ? positions().find(row => row.post === post && row.page === page)
      : undefined;
    setZoom(saved?.zoom ?? 1);
    setPan(saved ? clampPan({
      x: saved.x * window.innerWidth, y: saved.y * window.innerHeight,
    }, saved.zoom) : { x: 0, y: 0 });
  }, [identity, path, post]);

  // Save on leaving a post or hiding the viewer, not on every gesture.
  useLayoutEffect(() => {
    if (post === undefined) return;
    const flush = () => {
      if (latest.current) write(latest.current);
      latest.current = null;
    };
    const hidden = () => { if (document.hidden) flush(); };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", hidden);
      flush();
    };
  }, [post]);

  useLayoutEffect(() => {
    if (!path || post === undefined || !loaded) return;
    latest.current = {
      post, page: tag(path), zoom,
      x: pan.x / Math.max(1, window.innerWidth),
      y: pan.y / Math.max(1, window.innerHeight),
    };
  }, [loaded, path, post, zoom, pan]);
  return { zoom, setZoom, pan, setPan };
}
