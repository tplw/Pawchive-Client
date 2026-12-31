import type { PostSummary } from "../../../shared/types";

interface PostFeed {
  visibleIds: string[];
  allIds: string[];
  cursor: number;
  hasMore: boolean;
}

const FEED_LIMIT = 100;
const HISTORY_ID_LIMIT = 100_000;
const feeds = new Map<string, PostFeed>();

interface ActivePostFeed {
  visible: PostSummary[];
  positions: Map<string, number>;
  hasMore: boolean;
}

let activeFeed: ActivePostFeed | null = null;

function feedKey(service: string, creatorId: string): string {
  return `${service}:${creatorId}`;
}

/** Remember the visible order of the feed the user is currently browsing. */
export function rememberActivePostFeed(
  visible: PostSummary[],
  hasMore: boolean,
): void {
  activeFeed = { visible, hasMore, positions: new Map() };
}

export type ComicAnchor = { service: string; creatorId: string; postId: string };

// Each page of a post shares the very same anchor. Evict whole posts
// only, so reversing direction can reload the exact adjacent post. Keep
// some slack to avoid reallocating both arrays on every turn.
export function comicWindow(pages: ComicAnchor[], index: number) {
  let start = index > 128 ? index - 96 : 0;
  let end = pages.length - index > 129 ? index + 97 : pages.length;
  if (pages[start] === pages[0]) start = 0;
  if (pages[end - 1] === pages[pages.length - 1]) end = pages.length;
  while (start > 0 && pages[start - 1] === pages[start]) start--;
  while (end < pages.length && pages[end - 1] === pages[end]) end++;
  return { start, end };
}

// Do not index an entire feed on every new page. Remember a small window
// of recent lookups and check the creator and service on mixed feeds.
function activeWindow(anchor: ComicAnchor, direction: 1 | -1, limit: number): PostSummary[] {
  if (!activeFeed || limit <= 0) return [];
  const { positions, visible } = activeFeed;
  const match = (post: PostSummary) =>
    post.id === anchor.postId && post.service === anchor.service && post.user === anchor.creatorId;
  const cached = positions.get(anchor.postId);
  const index = cached !== undefined && match(visible[cached]) ? cached : visible.findIndex(match);
  if (index < 0) return [];
  const start = direction === 1 ? index + 1 : Math.max(0, index - limit);
  const end = direction === 1 ? Math.min(visible.length, start + limit) : index;
  positions.set(anchor.postId, index);
  for (let i = Math.max(start, index - 8); i < Math.min(end, index + 9); i++) {
    positions.set(visible[i].id, i);
  }
  while (positions.size > 128) positions.delete(positions.keys().next().value!);
  return visible.slice(start, end);
}

/** Posts after the current one in the active visible feed. */
export function nextPostsInActiveFeed(anchor: ComicAnchor, limit = Infinity): PostSummary[] {
  return activeWindow(anchor, 1, limit);
}

/** Posts before the current one, nearest last, in the active visible feed. */
export function previousPostsInActiveFeed(anchor: ComicAnchor, limit = Infinity): PostSummary[] {
  return activeWindow(anchor, -1, limit);
}

/** Preserve the selected feed's explanation when browsing adjacent posts. */
export function filterReasonInActiveFeed(anchor: ComicAnchor): string | undefined {
  const post = activeFeed?.visible.find(post =>
    post.id === anchor.postId && post.service === anchor.service && post.user === anchor.creatorId,
  );
  return post?.filteredOut ? post.filterReason ?? "Hidden by content filters" : undefined;
}

/** Whether the active feed has unloaded pages after its visible list. */
export function activeFeedHasMore(): boolean {
  return activeFeed?.hasMore ?? false;
}

/** Cheap pre-check before fetching a post's attachments for comic mode. */
export function postMayHaveImages(post: PostSummary): boolean {
  if (post.unavailable || post.attachmentCount === 0) return false;
  const kinds = post.mediaKinds ?? [];
  return kinds.length === 0 || kinds.includes("image");
}

/** Remember the currently filtered creator feed for post-to-post navigation. */
export function rememberPostFeed({
  service,
  creatorId,
  visible,
  all,
  hasMore,
}: {
  service: string;
  creatorId: string;
  visible: PostSummary[];
  all: PostSummary[];
  hasMore: boolean;
}): void {
  // Only the active feed needs summaries. Keep navigation history cheap
  // when a user switches away from a creator with a long backlog.
  const visibleIds = visible.map(post => post.id);
  const sameOrder = all.length === visibleIds.length && all.every((post, i) => post.id === visibleIds[i]);
  const key = feedKey(service, creatorId);
  feeds.delete(key);
  feeds.set(key, {
    visibleIds,
    allIds: sameOrder ? visibleIds : all.map(post => post.id),
    cursor: -1,
    hasMore,
  });
  // Count shared arrays only once. Never trim the current feed or change its order.
  let retained = 0;
  for (const feed of feeds.values()) {
    retained += feed.visibleIds.length + (feed.allIds === feed.visibleIds ? 0 : feed.allIds.length);
  }
  while (feeds.size > 1 && (feeds.size > FEED_LIMIT || retained > HISTORY_ID_LIMIT)) {
    const first = feeds.keys().next().value;
    if (first === undefined) break;
    const oldest = feeds.get(first)!;
    retained -= oldest.visibleIds.length + (oldest.allIds === oldest.visibleIds ? 0 : oldest.allIds.length);
    feeds.delete(first);
  }
  rememberActivePostFeed(visible, hasMore);
}

/** Used by tests and when a creator feed is no longer relevant. */
export function clearPostFeeds(): void {
  feeds.clear();
  activeFeed = null;
}

/**
 * Return the next/previous post inside the filtered creator feed. When the
 * current post is not in the feed, or the filtered feed ends before the raw
 * archive neighbor, fall back to the archive neighbor only when it is not a
 * known hidden post.
 */
export function neighborForPost({
  service,
  creatorId,
  postId,
  direction,
  fallbackId,
}: {
  service: string;
  creatorId: string;
  postId: string;
  direction: -1 | 1;
  fallbackId: string | null;
}): string | null {
  const feed = feeds.get(feedKey(service, creatorId));
  if (!feed) return fallbackId;
  const ids = feed.visibleIds;
  let index = feed.cursor;
  if (ids[index] !== postId) {
    if (ids[index + 1] === postId) index++;
    else if (ids[index - 1] === postId) index--;
    else index = ids.indexOf(postId);
    feed.cursor = index;
  }
  if (index < 0) return fallbackId;

  const visibleNeighbor = ids[index + direction] ?? null;
  if (visibleNeighbor) return visibleNeighbor;
  if (!fallbackId) return null;

  // A raw neighbor that exists in the unfiltered creator page but not in the
  // visible list was hidden by a creator filter.
  if (feed.allIds.includes(fallbackId)) return null;

  // If more pages exist, the raw neighbor may be a valid post beyond the
  // loaded page. Once the full feed is loaded, an unknown id is not safe.
  return feed.hasMore ? fallbackId : null;
}
