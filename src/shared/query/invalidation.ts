import type { QueryClient } from "@tanstack/react-query";
import { queryKeys } from "./keys";

/**
 * Cache write policy. Callers name the event that happened; this module owns
 * which query families that event can change.
 */

export function invalidateDownloads(queryClient: QueryClient) {
  return queryClient.invalidateQueries({ queryKey: queryKeys.downloads() });
}

/** A download finished, changed local paths, or was cleared. */
export function invalidateDownloadCompletion(queryClient: QueryClient) {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.downloads() }),
    queryClient.invalidateQueries({ queryKey: queryKeys.playlistItems() }),
    queryClient.invalidateQueries({ queryKey: queryKeys.postAll() }),
    queryClient.invalidateQueries({ queryKey: queryKeys.postAttachmentsAll() }),
  ]);
}

export function invalidatePlaylistItems(
  queryClient: QueryClient,
  playlistId: number,
) {
  return Promise.all([
    queryClient.invalidateQueries({
      queryKey: queryKeys.playlistItems(playlistId),
    }),
    queryClient.invalidateQueries({
      queryKey: queryKeys.playlist(playlistId),
    }),
    queryClient.invalidateQueries({ queryKey: queryKeys.playlists() }),
  ]);
}

/** Rename or thumbnail changes, without touching the item list. */
export function invalidatePlaylistMetadata(
  queryClient: QueryClient,
  playlistId: number,
) {
  return Promise.all([
    queryClient.invalidateQueries({
      queryKey: queryKeys.playlist(playlistId),
    }),
    queryClient.invalidateQueries({ queryKey: queryKeys.playlists() }),
  ]);
}

export function invalidatePlaylistList(queryClient: QueryClient) {
  return queryClient.invalidateQueries({ queryKey: queryKeys.playlists() });
}

export function invalidateAllPlaylistItems(queryClient: QueryClient) {
  return queryClient.invalidateQueries({ queryKey: queryKeys.playlistItems() });
}

export function invalidateFavoriteCreator(
  queryClient: QueryClient,
  service: string,
  creatorId: string,
) {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.favoritesCreators() }),
    queryClient.invalidateQueries({ queryKey: queryKeys.creators() }),
    queryClient.invalidateQueries({
      queryKey: queryKeys.creator(service, creatorId),
    }),
    queryClient.invalidateQueries({ queryKey: queryKeys.searchAll() }),
    queryClient.invalidateQueries({ queryKey: queryKeys.creatorSimilarAll() }),
  ]);
}

export function invalidateFavoriteLists(queryClient: QueryClient) {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.favoritesCreators() }),
    queryClient.invalidateQueries({ queryKey: queryKeys.creators() }),
  ]);
}

export function invalidateCreatorIndex(queryClient: QueryClient) {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.creators() }),
    queryClient.invalidateQueries({ queryKey: queryKeys.creatorAll() }),
    queryClient.invalidateQueries({ queryKey: queryKeys.creatorSimilarAll() }),
    queryClient.invalidateQueries({ queryKey: queryKeys.favoritesCreators() }),
    queryClient.invalidateQueries({ queryKey: queryKeys.postsAll() }),
    queryClient.invalidateQueries({ queryKey: queryKeys.searchAll() }),
    queryClient.invalidateQueries({ queryKey: queryKeys.creatorPostsAll() }),
    queryClient.invalidateQueries({ queryKey: queryKeys.postAll() }),
  ]);
}

export function invalidateCreatorProfile(
  queryClient: QueryClient,
  service: string,
  creatorId: string,
) {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.favoritesCreators() }),
    queryClient.invalidateQueries({ queryKey: queryKeys.creators() }),
    queryClient.invalidateQueries({
      queryKey: queryKeys.creator(service, creatorId),
    }),
  ]);
}

/** Content filters, blocked creators and settings that change feed results. */
export function invalidateFeedFilters(queryClient: QueryClient) {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.postsAll() }),
    queryClient.invalidateQueries({ queryKey: queryKeys.searchAll() }),
    queryClient.invalidateQueries({ queryKey: queryKeys.creatorPostsAll() }),
    queryClient.invalidateQueries({ queryKey: queryKeys.creatorSimilarAll() }),
  ]);
}

export function invalidateEverything(queryClient: QueryClient) {
  return queryClient.invalidateQueries();
}
