import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useAppStore } from "../../../app/store";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../../shared/api";
import { HomePage } from "./Home";

vi.mock("../../../shared/api", () => ({
  api: {
    listPlaylists: vi.fn(),
    listFavoriteCreators: vi.fn(),
    listPlaylistItems: vi.fn(),
    resolveMedia: vi.fn(),
    downloadPlaylist: vi.fn(),
    setFavoriteCreator: vi.fn(),
  },
}));

function wrapper(ui: React.ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

describe("home page", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.listPlaylists).mockResolvedValue([
      {
        id: 1,
        name: "Watch later",
        description: "Clips",
        itemCount: 2,
        coverUrl: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ]);
    vi.mocked(api.listFavoriteCreators).mockResolvedValue([
      {
        id: "42",
        name: "Ada Lovelace",
        service: "patreon",
        public_id: "ada",
        favorited: 12,
        is_favorite: true,
      },
    ]);
  });

  it("shows playlists and favorite creators", async () => {
    wrapper(<HomePage />);
    expect(await screen.findByText("Watch later")).toBeInTheDocument();
    expect(await screen.findByText("Ada Lovelace")).toBeInTheDocument();
    expect(screen.getByText("Your playlists")).toBeInTheDocument();
  });

  it("renews temporary playlist covers without giving the browser a stored reference", async () => {
    const coverUrl = "https://pawchive.pw/d/hash/photo.jpg#pawchive-refresh";
    vi.mocked(api.listPlaylists).mockResolvedValueOnce([{
      id: 1, name: "Gallery", description: "", itemCount: 1, coverUrl, createdAt: 1, updatedAt: 1,
    }]);
    const url = "http://127.0.0.1:9/media/cover";
    vi.mocked(api.resolveMedia).mockResolvedValueOnce({ name: "photo.jpg", size: 400, kind: "image", provider: "pawchive", url });
    const view = wrapper(<HomePage />);
    await screen.findByText("Gallery");
    expect(view.container.querySelector('img[src*="pawchive-refresh"]')).toBeNull();
    await waitFor(() => expect(view.container.querySelector(`img[src="${url}"]`)).toBeInTheDocument());
    expect(api.resolveMedia).toHaveBeenCalledTimes(1);
  });

  it.each(["Enter", " "])("leaves %s on a nested playlist button to the button", async (key) => {
    wrapper(<HomePage />);
    const button = await screen.findByLabelText("Download playlist");
    expect(fireEvent.keyDown(button, { key })).toBe(true);
  });

  it("reports zero queued downloads without claiming success", async () => {
    useAppStore.setState({ toasts: [] });
    vi.mocked(api.downloadPlaylist).mockResolvedValue(0);
    wrapper(<HomePage />);
    fireEvent.click(await screen.findByLabelText("Download playlist"));
    await waitFor(() => expect(useAppStore.getState().toasts[0]).toMatchObject({
      kind: "info", title: "No files queued",
    }));
  });
});
