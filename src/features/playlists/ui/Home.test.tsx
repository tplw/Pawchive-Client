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

  it("limits mounted rows and local URL requests to the viewport", async () => {
    const width = vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(720);
    const height = vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(480);
    try {
      const [creator] = await api.listFavoriteCreators();
      const [playlist] = await api.listPlaylists();
      vi.mocked(api.listFavoriteCreators).mockResolvedValue(
        Array.from({ length: 100 }, (_, id) => ({ ...creator, id: String(id) })),
      );
      vi.mocked(api.listPlaylists).mockResolvedValue(
        Array.from({ length: 100 }, (_, id) => ({ ...playlist, id })),
      );
      wrapper(<div id="main-scroll"><HomePage /></div>);
      await screen.findAllByText("Ada Lovelace");
      expect(screen.getAllByText("Ada Lovelace").length).toBeLessThan(24);
      expect(screen.getAllByText("Watch later").length).toBeLessThan(24);
    } finally {
      width.mockRestore();
      height.mockRestore();
    }
  });

  it("shows playlists and favorite creators", async () => {
    wrapper(<HomePage />);
    expect(await screen.findByText("Watch later")).toBeInTheDocument();
    expect(await screen.findByText("Ada Lovelace")).toBeInTheDocument();
    expect(screen.getByText("Your playlists")).toBeInTheDocument();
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
