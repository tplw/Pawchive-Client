import { useCallback } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "../../../shared/api";
import { invalidateDownloads } from "../../../shared/query/invalidation";
import { withProviderPassword } from "../../../shared/lib/providerPasswords";
import type { CreatorDownloadRequest } from "../../../shared/types";
type DownloadRequest = Parameters<typeof api.startDownload>[0];

/**
 * Start downloads and refresh the download list consistently. Every entry
 * point (post detail, playlist page, home page) shares the same invalidation.
 */
export function useDownloadActions() {
  const queryClient = useQueryClient();
  const refreshDownloads = useCallback(() => {
    void invalidateDownloads(queryClient);
  }, [queryClient]);

  const startDownload = useCallback(
    async (request: DownloadRequest) => {
      const record = await withProviderPassword(request.url, () =>
        api.startDownload(request),
      );
      refreshDownloads();
      return record;
    },
    [refreshDownloads],
  );

  const downloadPost = useCallback(
    async (service: string, creatorId: string, postId: string) => {
      const count = await withProviderPassword("", () =>
        api.downloadPost(service, creatorId, postId),
      );
      refreshDownloads();
      return count;
    },
    [refreshDownloads],
  );

  const downloadPlaylist = useCallback(
    async (playlistId: number) => {
      const count = await withProviderPassword("", () =>
        api.downloadPlaylist(playlistId),
      );
      refreshDownloads();
      return count;
    },
    [refreshDownloads],
  );

  const downloadCreatorPosts = useCallback(
    async (request: CreatorDownloadRequest) => {
      const result = await api.downloadCreatorPosts(request);
      refreshDownloads();
      return result;
    },
    [refreshDownloads],
  );

  return {
    startDownload,
    downloadPost,
    downloadPlaylist,
    downloadCreatorPosts,
    refreshDownloads,
  };
}
