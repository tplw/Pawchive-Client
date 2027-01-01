import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../../../app/store";
import { api } from "../../../shared/api";
import { DEFAULT_SETTINGS } from "../../../shared/lib/constants";
import { emptyCreatorFilter, loadCreatorFilter, saveCreatorFilter } from "../../../shared/lib/creatorFilters";
import type {
  CreatorPage,
  CreatorSummary,
  MediaKind,
  PostPage,
  PostSummary,
} from "../../../shared/types";
import { DOWNLOAD_SCHEDULES_KEY } from "../model/downloadSchedules";
import { CreatorDownloadDialog } from "./CreatorDownloadDialog";

vi.mock("../../../shared/api", () => ({
  api: {
    listCreators: vi.fn(),
    listFavoriteCreators: vi.fn(),
    getCreatorDownloadPosts: vi.fn(),
    downloadCreatorPosts: vi.fn(),
  },
}));

const creator = { service: "patreon", id: "42", name: "Ada" };

const creatorSummary: CreatorSummary = {
  id: "42",
  name: "Ada",
  service: "patreon",
  public_id: "ada",
  indexed: 1,
  updated: 2,
  favorited: 10,
  is_favorite: false,
  ever_imported: true,
};

function post(
  id: string,
  title: string,
  kind: MediaKind = "image",
  unavailable = false,
): PostSummary {
  return {
    id,
    service: "patreon",
    user: "42",
    creatorName: "Ada",
    title,
    excerpt: "",
    published: 1_700_000_000,
    added: 1_700_000_000,
    thumbnailUrl: null,
    attachmentCount: 1,
    mediaKinds: [kind],
    previewState: null,
    hasFull: null,
    imported: true,
    exceedsLimit: false,
    unavailable,
  } as PostSummary;
}

function wrapper(ui: React.ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>{ui}</QueryClientProvider>,
  );
}

function page(items: PostSummary[]): PostPage {
  return { items, offset: 0, hasMore: false };
}

describe("creator download dialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    useAppStore.setState({ settings: DEFAULT_SETTINGS, toasts: [] });
    vi.mocked(api.listCreators).mockResolvedValue({
      items: [creatorSummary],
      offset: 0,
      total: 1,
      hasMore: false,
      synced: true,
    } satisfies CreatorPage);
    vi.mocked(api.listFavoriteCreators).mockResolvedValue([]);
    vi.mocked(api.getCreatorDownloadPosts).mockResolvedValue(
      page([post("1", "First post"), post("2", "Second post", "video")]),
    );
    vi.mocked(api.downloadCreatorPosts).mockResolvedValue({
      posts: 1,
      queued: 2,
      skipped: 0,
      locked: 0,
      failed: 0,
      folder: "Ada",
    });
  });

  it("scans and queues only the selected posts", async () => {
    const onClose = vi.fn();
    wrapper(
      <CreatorDownloadDialog
        open
        onClose={onClose}
        creator={creator}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Scan posts" }));
    expect(
      await screen.findByText(/2 of 2 posts selected/),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Rescan" }),
    ).toBeInTheDocument();

    const firstRow = screen.getByText("First post").closest("label");
    expect(firstRow).not.toBeNull();
    fireEvent.click(firstRow!);
    expect(screen.getByText(/1 of 2 posts selected/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Download 1 post" }));

    await waitFor(() =>
      expect(api.downloadCreatorPosts).toHaveBeenCalledWith({
        service: "patreon",
        creatorId: "42",
        postIds: ["2"],
        mediaKinds: ["image", "video", "audio"],
        skipExisting: true,
      }),
    );
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });

  it("applies blacklist words before selecting posts", async () => {
    vi.mocked(api.getCreatorDownloadPosts).mockResolvedValue(
      page([
        post("1", "First post"),
        post("2", "Spoiler page", "video"),
      ]),
    );
    wrapper(
      <CreatorDownloadDialog open onClose={() => undefined} creator={creator} />,
    );

    fireEvent.change(
      screen.getByRole("textbox", { name: /Skip posts containing/i }),
      { target: { value: "spoiler" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Scan posts" }));

    expect(
      await screen.findByText(/1 of 1 posts selected/),
    ).toBeInTheDocument();
    expect(screen.queryByText("Spoiler page")).not.toBeInTheDocument();
  });

  it("keeps creator keywords separate from download-only keywords and rescans when toggled", async () => {
    const saved = { ...emptyCreatorFilter(), keywords: ['"art"'], overrideGlobalKeywords: true };
    saveCreatorFilter("patreon", "42", saved);
    useAppStore.setState({ settings: { ...DEFAULT_SETTINGS, hiddenKeywords: ["global"] } });
    vi.mocked(api.getCreatorDownloadPosts).mockResolvedValue(page([
      post("1", "Art preview"), post("2", "Cart preview"),
      post("3", "Spoiler page"), post("4", "Global preview"),
    ]));
    wrapper(<CreatorDownloadDialog open onClose={() => undefined} creator={creator} />);

    const toggle = screen.getByRole("switch", { name: "Use creator keyword filters" });
    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(screen.queryByText('"art"', { exact: true })).toBeNull();
    const extra = screen.getByRole("textbox", { name: /Skip posts containing/i });
    expect(extra).toHaveValue("");
    fireEvent.change(extra, { target: { value: "spoiler" } });
    fireEvent.click(screen.getByRole("button", { name: "Scan posts" }));
    await screen.findByText(/2 of 2 posts selected/);
    expect(screen.queryByText("Art preview")).toBeNull();
    expect(screen.getByText("Cart preview")).toBeInTheDocument();
    expect(screen.getByText("Global preview")).toBeInTheDocument();

    fireEvent.click(toggle);
    expect(screen.getByRole("button", { name: "Download 2 posts" })).toBeDisabled();
    expect(extra).toHaveValue("spoiler");
    fireEvent.click(screen.getByRole("button", { name: "Rescan" }));
    await screen.findByText(/3 of 3 posts selected/);
    expect(screen.getByText("Art preview")).toBeInTheDocument();
    expect(screen.queryByText("Spoiler page")).toBeNull();
    expect(loadCreatorFilter("patreon", "42")).toEqual(saved);
  });

  it("includes effective creator keywords when scheduling from the creator picker", async () => {
    saveCreatorFilter("patreon", "42", { ...emptyCreatorFilter(), keywords: ["Sketch"] });
    useAppStore.setState({ settings: { ...DEFAULT_SETTINGS, hiddenKeywords: ["global"] } });
    wrapper(<CreatorDownloadDialog open onClose={() => undefined} />);
    fireEvent.click(await screen.findByText("Ada"));
    fireEvent.change(screen.getByRole("textbox", { name: /Skip posts containing/i }),
      { target: { value: "sketch, teaser" } });
    fireEvent.click(screen.getByRole("button", { name: "Schedule" }));
    fireEvent.click(screen.getByRole("button", { name: "Save schedule" }));
    const stored = JSON.parse(window.localStorage.getItem(DOWNLOAD_SCHEDULES_KEY) ?? "[]");
    expect(stored[0].filters.keywords).toEqual(["global", "sketch", "teaser"]);
  });

  it("selects a creator from the search step", async () => {
    wrapper(<CreatorDownloadDialog open onClose={() => undefined} />);

    fireEvent.click(await screen.findByText("Ada"));
    expect(screen.getByText("Scan posts")).toBeInTheDocument();
  });

  it("fills both ends of preset date ranges", () => {
    wrapper(
      <CreatorDownloadDialog open onClose={() => undefined} creator={creator} />,
    );
    const from = screen.getByLabelText("From date") as HTMLInputElement;
    const to = screen.getByLabelText("To date") as HTMLInputElement;

    fireEvent.click(screen.getByRole("button", { name: "Last 30 days" }));
    expect(from.value).not.toBe("");
    expect(to.value).not.toBe("");
    expect(new Date(from.value).getTime()).toBeLessThan(
      new Date(to.value).getTime(),
    );

    fireEvent.click(screen.getByRole("button", { name: "All time" }));
    expect(from.value).toBe("");
    expect(to.value).toBe("");
  });

  it("does not select unavailable posts", async () => {
    vi.mocked(api.getCreatorDownloadPosts).mockResolvedValue(
      page([
        post("1", "Available post"),
        post("2", "Missing post", "image", true),
      ]),
    );
    wrapper(
      <CreatorDownloadDialog open onClose={() => undefined} creator={creator} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Scan posts" }));

    expect(
      await screen.findByText(/1 of 2 posts selected/),
    ).toBeInTheDocument();
    const missing = screen.getByText("Missing post").closest("label");
    expect(missing).not.toBeNull();
    const checkbox = within(missing!).getByRole("checkbox");
    expect(checkbox).toBeDisabled();
    fireEvent.click(checkbox);
    expect(screen.getByText(/1 of 2 posts selected/)).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Download 1 post" }),
    ).toBeInTheDocument();
  });

  it("keeps media types when maximum posts changes", () => {
    wrapper(
      <CreatorDownloadDialog open onClose={() => undefined} creator={creator} />,
    );

    const images = screen.getByText("Images").closest("button");
    expect(images).not.toBeNull();
    expect(images).toHaveAttribute("aria-pressed", "true");

    fireEvent.change(screen.getByRole("spinbutton"), {
      target: { value: "2" },
    });

    expect(images).toHaveAttribute("aria-pressed", "true");
  });

  it("loads popular creators by default", async () => {
    wrapper(<CreatorDownloadDialog open onClose={() => undefined} />);
    await screen.findByText("Ada");

    expect(api.listCreators).toHaveBeenCalledWith(
      expect.objectContaining({ sort: "popular" }),
    );
  });

  it("saves a daily schedule with the current creator and filters", () => {
    wrapper(
      <CreatorDownloadDialog open onClose={() => undefined} creator={creator} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Schedule" }));
    expect(screen.getByText("Schedule recurring download")).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("switch", { name: "Skip already downloaded" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save schedule" }));

    const stored = JSON.parse(
      window.localStorage.getItem(DOWNLOAD_SCHEDULES_KEY) ?? "[]",
    );
    expect(stored).toHaveLength(1);
    expect(stored[0].creator).toMatchObject({
      service: "patreon",
      id: "42",
      name: "Ada",
    });
    expect(stored[0].frequency).toBe("daily");
    expect(stored[0].time).toBe("09:00");
    expect(stored[0].filters.mediaKinds).toEqual([
      "image",
      "video",
      "audio",
    ]);
    expect(stored[0].filters.fromDate).toBe("");
    expect(stored[0].filters.skipExisting).toBe(false);
  });

  it("puts favorite creators before the rest of the search results", async () => {
    vi.mocked(api.listFavoriteCreators).mockResolvedValue([
      {
        ...creatorSummary,
        id: "1",
        name: "Favorite creator",
        public_id: "favorite",
        is_favorite: true,
      },
    ]);

    wrapper(<CreatorDownloadDialog open onClose={() => undefined} />);

    const favorite = await screen.findByText("Favorite creator");
    const other = await screen.findByText("Ada");
    expect(
      favorite.compareDocumentPosition(other) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
});
