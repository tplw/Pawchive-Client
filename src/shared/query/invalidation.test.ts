import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { queryKeys } from "./keys";
import {
  invalidateCreatorIndex,
  invalidateCreatorProfile,
  invalidateDownloadCompletion,
  invalidateDownloads,
  invalidateEverything,
  invalidateFavoriteCreator,
  invalidateFavoriteLists,
  invalidateFeedFilters,
  invalidatePlaylistItems,
  invalidatePlaylistList,
  invalidatePlaylistMetadata,
} from "./invalidation";

function client() {
  const queryClient = new QueryClient();
  const invalidate = vi
    .spyOn(queryClient, "invalidateQueries")
    .mockResolvedValue(undefined);
  return { queryClient, invalidate };
}

function keys(invalidate: ReturnType<typeof client>["invalidate"]) {
  return invalidate.mock.calls.map(([options]) => options?.queryKey);
}

describe("cache invalidation policy", () => {
  it("invalidates only downloads for a queue change", async () => {
    const { queryClient, invalidate } = client();
    await invalidateDownloads(queryClient);
    expect(keys(invalidate)).toEqual([["downloads"]]);
  });

  it("invalidates every local-file consumer when a download completes", async () => {
    const { queryClient, invalidate } = client();
    await invalidateDownloadCompletion(queryClient);
    expect(keys(invalidate)).toEqual(
      expect.arrayContaining([
        ["downloads"],
        ["playlist-items"],
        ["post"],
        ["post-attachments"],
      ]),
    );
  });

  it("keeps playlist item and metadata invalidation separate", async () => {
    const { queryClient, invalidate } = client();
    await invalidatePlaylistItems(queryClient, 7);
    expect(keys(invalidate)).toEqual(
      expect.arrayContaining([
        ["playlist-items", 7],
        ["playlist", 7],
        ["playlists"],
      ]),
    );

    invalidate.mockClear();
    await invalidatePlaylistMetadata(queryClient, 7);
    expect(keys(invalidate)).toEqual(
      expect.arrayContaining([["playlist", 7], ["playlists"]]),
    );
    expect(keys(invalidate)).not.toContainEqual(["playlist-items", 7]);
  });

  it("invalidates the playlist list for create and delete", async () => {
    const { queryClient, invalidate } = client();
    await invalidatePlaylistList(queryClient);
    expect(keys(invalidate)).toEqual([["playlists"]]);
  });

  it("refreshes every favorite-dependent view", async () => {
    const { queryClient, invalidate } = client();
    await invalidateFavoriteCreator(queryClient, "patreon", "42");
    expect(keys(invalidate)).toEqual(
      expect.arrayContaining([
        ["favorites", "creators"],
        ["creators"],
        ["creator", "patreon", "42"],
        ["search"],
        ["creator-similar"],
      ]),
    );

    invalidate.mockClear();
    await invalidateFavoriteLists(queryClient);
    expect(keys(invalidate)).toEqual(
      expect.arrayContaining([["favorites", "creators"], ["creators"]]),
    );
  });

  it("refreshes the creator index families together", async () => {
    const { queryClient, invalidate } = client();
    await invalidateCreatorIndex(queryClient);
    expect(keys(invalidate)).toEqual(
      expect.arrayContaining([
        ["creators"],
        ["creator"],
        ["creator-similar"],
        ["favorites", "creators"],
        ["posts"],
        ["search"],
        ["creator-posts"],
        ["post"],
      ]),
    );
  });

  it("refreshes profile cards and the profile row", async () => {
    const { queryClient, invalidate } = client();
    await invalidateCreatorProfile(queryClient, "patreon", "42");
    expect(keys(invalidate)).toEqual(
      expect.arrayContaining([
        ["favorites", "creators"],
        ["creators"],
        ["creator", "patreon", "42"],
      ]),
    );
  });

  it("refreshes every feed that applies content filters", async () => {
    const { queryClient, invalidate } = client();
    await invalidateFeedFilters(queryClient);
    expect(keys(invalidate)).toEqual(
      expect.arrayContaining([
        ["posts"],
        ["search"],
        ["creator-posts"],
        ["creator-similar"],
      ]),
    );
  });

  it("keeps a full reset as an explicit event", async () => {
    const { queryClient, invalidate } = client();
    await invalidateEverything(queryClient);
    expect(invalidate).toHaveBeenCalledWith();
  });

  it("uses the shared query key factories", () => {
    expect(queryKeys.downloads()).toEqual(["downloads"]);
    expect(queryKeys.playlistItems(7)).toEqual(["playlist-items", 7]);
  });
});

it("coalesces a completion burst and refreshes again after an in-flight scan", async () => {
  const client = new QueryClient();
  const key = queryKeys.offlineLibrary();
  client.setQueryData(key, []);
  const scans: Array<() => void> = [];
  const observer = new QueryObserver(client, {
    queryKey: key, staleTime: Infinity, networkMode: "always",
    queryFn: () => new Promise<string[]>(resolve => scans.push(() => resolve([]))),
  });
  const stop = observer.subscribe(() => {});
  try {
    const batch = Array.from({ length: 20 }, () => invalidateDownloadCompletion(client));
    await vi.waitFor(() => expect(scans).toHaveLength(1));
    const later = invalidateDownloadCompletion(client);
    expect(scans).toHaveLength(1);
    scans[0]();
    await vi.waitFor(() => expect(scans).toHaveLength(2));
    scans[1]();
    await Promise.all([...batch, later]);
    expect(scans).toHaveLength(2);
  } finally {
    stop();
    client.clear();
  }
});
