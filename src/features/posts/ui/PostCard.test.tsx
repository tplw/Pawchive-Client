import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../../shared/api";
import { DEFAULT_SETTINGS } from "../../../shared/lib/constants";
import { useAppStore } from "../../../app/store";
import type { PostSummary } from "../../../shared/types";
import { PostCard } from "./PostCard";

vi.mock("../../../shared/api", () => ({
  api: {
    getPostSummary: vi.fn(),
  },
}));

const basePost: PostSummary = {
  id: "176606992",
  service: "patreon",
  user: "7825680",
  creatorName: "FUGTRUP",
  title: "Poster",
  excerpt: "",
  published: 1,
  added: 1,
  thumbnailUrl: null,
  attachmentCount: 2,
  mediaKinds: ["image"],
  mediaPending: true,
  previewState: null,
  hasFull: true,
  imported: true,
  exceedsLimit: false,
  unavailable: false,
};

function renderCard(post: PostSummary) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <PostCard post={post} />
    </QueryClientProvider>,
  );
}

describe("post card media state", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAppStore.setState({
      settings: { ...DEFAULT_SETTINGS, postCardSize: "medium" },
      toasts: [],
    });
  });

  it("does not offer play until a provider link resolves", async () => {
    vi.mocked(api.getPostSummary).mockResolvedValue({
      ...basePost,
      mediaKinds: ["image"],
      mediaPending: false,
    });

    renderCard(basePost);

    expect(screen.queryByRole("button", { name: /Play/ })).toBeNull();
    await waitFor(() => expect(api.getPostSummary).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: /Play/ })).toBeNull();
    expect(screen.getByTitle("image")).toBeInTheDocument();
  });

  it("offers play when a provider link resolves to video", async () => {
    const pending: PostSummary = {
      ...basePost,
      attachmentCount: 1,
      mediaKinds: [],
    };
    vi.mocked(api.getPostSummary).mockResolvedValue({
      ...pending,
      mediaKinds: ["video"],
      mediaPending: false,
    });

    renderCard(pending);

    expect(
      await screen.findByRole("button", { name: "Play Poster" }),
    ).toBeInTheDocument();
  });
});
