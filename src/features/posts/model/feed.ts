import { uniqueBy } from "../../../shared/query/pagination";
import type { BlockedCreator, PostPage, PostSummary } from "../../../shared/types";

/** Filter blocked creators and deduplicate posts by service, creator and id. */
export function visiblePosts(
  posts: Iterable<PostSummary>,
  blocked: BlockedCreator[] | null | undefined,
): PostSummary[] {
  const key = (service: string, id: string) => service.toLowerCase() + "\0" + id.toLowerCase();
  const excluded = blocked?.length ? new Set(blocked.map(item => key(item.service, item.id))) : null;
  return uniqueBy(
    excluded ? [...posts].filter(post => !excluded.has(key(post.service, post.user))) : posts,
    post => `${post.service}:${post.user}:${post.id}`,
  );
}

// Detail pages remount on every turn. Share one selection per immutable
// query snapshot without keeping old pages alive after cache eviction.
const selections = new WeakMap<PostPage[], {
  blocked: BlockedCreator[] | undefined;
  service: string;
  items: PostSummary[];
}>();

export function discoverItems(pages: PostPage[], blocked: BlockedCreator[] | undefined, service: string) {
  const saved = selections.get(pages);
  if (saved && saved.blocked === blocked && saved.service === service) return saved.items;
  const posts = visiblePosts(pages.flatMap(page => page.items), blocked);
  const items = service ? posts.filter(post => post.service === service) : posts;
  selections.set(pages, { blocked, service, items });
  return items;
}

export function needsMediaSummary(post: PostSummary, enrichMedia: boolean, resolveDriveInfo: boolean) {
  return post.attachmentCount > 0 &&
    ((enrichMedia && !post.mediaKinds?.length) || (resolveDriveInfo && post.mediaPending === true));
}

export function unavailableReason(reason?: string | null) {
  const message = "Media is unavailable";
  return reason?.includes(message) ? reason : [reason, message].filter(Boolean).join(" · ");
}
