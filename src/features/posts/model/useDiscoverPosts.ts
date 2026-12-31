import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useEffect, useMemo } from "react";
import { useAppStore } from "../../../app/store";
import { api } from "../../../shared/api";
import { queryKeys } from "../../../shared/query/keys";
import { nextOffset } from "../../../shared/query/pagination";
import type { DiscoverFeed, PostPage, PostSummary } from "../../../shared/types";
import { needsMediaSummary, unavailableReason, visiblePosts } from "./feed";
import { rememberActivePostFeed, type ComicAnchor } from "./postNavigation";

export const DiscoverFeedContext = createContext<DiscoverFeed | undefined>(undefined);

// Post detail observes the same pages without refreshing or reordering the grid.
export function useDiscoverPosts({ feed, service }: DiscoverFeed, enabled: boolean) {
  const blocked = useAppStore(state => state.settings.blockedCreators);
  const query = useInfiniteQuery({
    queryKey: feed === "popular" ? queryKeys.postsPopular() : queryKeys.postsDiscover(),
    queryFn: ({ pageParam, signal }) => feed === "popular"
      ? api.getPopularPosts({ offset: pageParam, signal })
      : api.getRecentPosts({ offset: pageParam, signal }),
    initialPageParam: 0,
    getNextPageParam: last => nextOffset(last, 50),
    enabled,
    staleTime: 60_000,
  });
  const select = useCallback((pages: PostPage[]) => {
    const posts = visiblePosts(pages.flatMap(page => page.items), blocked);
    return service ? posts.filter(post => post.service === service) : posts;
  }, [blocked, service]);
  const items = useMemo(() => select(query.data?.pages ?? []), [query.data, select]);
  return { query, items, select };
}

export function useDiscoverNeighbors(origin: DiscoverFeed, anchor: ComicAnchor) {
  const { query, items, select } = useDiscoverPosts(origin, false);
  const client = useQueryClient();
  const hideUnavailable = useAppStore(state => state.settings.hideUnavailablePosts);
  const showFiltered = useAppStore(state => state.settings.showFilteredPosts === "general");
  const resolveDrive = useAppStore(state => state.settings.fetchDriveInfo === "general");

  // Popular cards can disappear after their metadata arrives. Respect the same
  // cached result without resolving every item ahead of the reader.
  function neighbor(posts: PostSummary[], index: number, step: -1 | 1) {
    for (let i = index + step; i >= 0 && i < posts.length; i += step) {
      const post = posts[i];
      if (hideUnavailable && needsMediaSummary(post, origin.feed === "popular", resolveDrive)) {
        const key = resolveDrive ? queryKeys.resolvedPostSummary : queryKeys.postSummary;
        if (client.getQueryData<PostSummary>(key(post.service, post.user, post.id))?.unavailable) {
          if (!showFiltered) continue;
          return { ...post, filteredOut: true, filterReason: unavailableReason(post.filterReason) };
        }
      }
      return post;
    }
  }

  const index = items.findIndex(post =>
    post.id === anchor.postId && post.service === anchor.service && post.user === anchor.creatorId);
  useEffect(() => {
    if (index >= 0) rememberActivePostFeed(items, query.hasNextPage);
  }, [index, items, query.hasNextPage]);

  async function loadNext() {
    const route = useAppStore.getState().route;
    // A page can contain only blocked creators or other services.
    let offset = query.data?.pages[query.data.pages.length - 1]?.offset ?? -1;
    for (let attempt = 0; attempt < 3; attempt++) {
      const result = await query.fetchNextPage({ cancelRefetch: false, throwOnError: true });
      if (useAppStore.getState().route !== route) return;
      const pages = result.data?.pages;
      const last = pages?.[pages.length - 1];
      if (!pages || !last || last.offset <= offset) return;
      offset = last.offset;
      const next = neighbor(select(pages), index, 1);
      if (next || !result.hasNextPage) return next;
    }
    return "continue" as const;
  }

  return {
    previous: index >= 0 ? neighbor(items, index, -1) : undefined,
    next: index >= 0 ? neighbor(items, index, 1) : undefined,
    loadNext: index >= 0 && query.hasNextPage ? loadNext : undefined,
    loading: query.isFetchingNextPage,
  };
}
