import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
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
import type { DownloadRecord } from "../../../shared/types";
import { DOWNLOAD_SCHEDULES_KEY } from "../model/downloadSchedules";
import { DownloadsPage } from "./Downloads";

vi.mock("../../../shared/api", () => ({
  api: {
    pauseDownload: vi.fn(),
    prioritizeDownload: vi.fn(),
    downloadConcurrency: vi.fn().mockResolvedValue(1),
    listDownloads: vi.fn(),
    downloadHistory: vi.fn(),
    repairDownload: vi.fn(),
    deleteDownload: vi.fn(),
    verifyDownloads: vi.fn(),
    getCreator: vi.fn(),
    localMediaUrl: vi.fn(),
    setActiveMedia: vi.fn().mockResolvedValue(undefined),
    openDownloadsFolder: vi.fn(),
    clearAllDownloads: vi.fn(),
    retryDownload: vi.fn(),
    listCreators: vi.fn(),
    listFavoriteCreators: vi.fn(),
    getCreatorDownloadPosts: vi.fn(),
    downloadCreatorPosts: vi.fn(),
  },
}));

function record(overrides: Partial<DownloadRecord>): DownloadRecord {
  return {
    id: "a",
    url: "https://file.pawchive.pw/data/aa/bb/clip.mp4",
    filePath: "/tmp/clip.mp4",
    fileName: "clip.mp4",
    mediaKind: "video",
    title: "Active video",
    creatorName: "Ada",
    service: "patreon",
    creatorId: "1",
    postId: "2",
    playlistId: null,
    thumbnailUrl: null,
    totalBytes: 100,
    downloadedBytes: 50,
    status: "downloading",
    error: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function wrapper(ui: React.ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>{ui}</QueryClientProvider>,
  );
}

describe("downloads page", () => {
  beforeEach(() => {

    vi.clearAllMocks();
    window.localStorage.clear();
    useAppStore.setState({
      settings: { ...DEFAULT_SETTINGS, showOfflineLibrary: true },
      toasts: [],
    });
    vi.mocked(api.listDownloads).mockResolvedValue([
      record({ id: "active", title: "Active video", createdAt: 3 }),
      record({
        id: "done",
        title: "Done audio",
        mediaKind: "audio",
        fileName: "done.mp3",
        status: "completed",
        downloadedBytes: 100,
        createdAt: 2,
      }),
      record({
        id: "failed",
        title: "Failed file",
        mediaKind: "document",
        fileName: "failed.pdf",
        status: "failed",
        error: "expired",
        createdAt: 1,
      }),
    ]);
    vi.mocked(api.downloadHistory).mockImplementation(async ({ status, search, offset }) => {
      const rows = await api.listDownloads();
      const matches = rows.filter((row) =>
        (status === "all" || status === row.status) && row.title.toLowerCase().includes(search));
      return {
        items: matches.slice(offset, offset + 80), total: matches.length,
        counts: { all: rows.length, completed: rows.filter(r => r.status === "completed").length,
          failed: rows.filter(r => r.status === "failed").length },
      };
    });
    vi.mocked(api.localMediaUrl).mockResolvedValue("http://127.0.0.1/media");
    vi.mocked(api.openDownloadsFolder).mockResolvedValue(undefined);
    vi.mocked(api.clearAllDownloads).mockResolvedValue(3);
    vi.mocked(api.retryDownload).mockResolvedValue(record({}));
    vi.mocked(api.listCreators).mockResolvedValue({
      items: [
        {
          id: "42",
          name: "Ada",
          service: "patreon",
          public_id: "ada",
          indexed: 1,
          updated: 2,
          favorited: 10,
          is_favorite: false,
          ever_imported: true,
        },
      ],
      offset: 0,
      total: 1,
      hasMore: false,
      synced: true,
    });
    vi.mocked(api.listFavoriteCreators).mockResolvedValue([]);
    vi.mocked(api.getCreatorDownloadPosts).mockResolvedValue({
      items: [],
      offset: 0,
      hasMore: false,
    });
    vi.mocked(api.downloadCreatorPosts).mockResolvedValue({
      posts: 0,
      queued: 0,
      skipped: 0,
      locked: 0,
      failed: 0,
      folder: "Ada",
    });
  });

  it("keeps a disconnected drive visible without offering playback or removal", async () => {
    vi.mocked(api.listDownloads).mockResolvedValue([
      record({ status: "completed", fileHealth: "disconnected" }),
    ]);
    wrapper(<DownloadsPage />);
    expect(await screen.findByText(/Reconnect the drive/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Play")).toBeNull();
    expect(screen.queryByLabelText("Delete file")).toBeNull();
    expect(screen.getByRole("button", { name: "Check again" })).toBeEnabled();
  });

  it("allows deleting a missing download from history", async () => {
    vi.mocked(api.listDownloads).mockResolvedValue([
      record({ status: "completed", fileHealth: "missing" }),
    ]);
    vi.mocked(api.deleteDownload).mockImplementationOnce(async () => {
      vi.mocked(api.listDownloads).mockResolvedValue([]);
    });
    wrapper(<DownloadsPage />);
    await screen.findByText(/File missing/);
    expect(screen.getByRole("button", { name: "Download again" })).toBeEnabled();
    fireEvent.click(screen.getByLabelText("Delete file"));
    const dialog = screen.getByRole("dialog", { name: "Delete downloaded file?" });
    expect(api.deleteDownload).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete file" }));
    await waitFor(() => expect(api.deleteDownload).toHaveBeenCalledWith("a"));
    await waitFor(() => expect(screen.queryByText(/File missing/)).toBeNull());
  });

  it("reads only one history page and requests the next offset on demand", async () => {
    vi.mocked(api.listDownloads).mockResolvedValue(Array.from({ length: 81 }, (_, i) =>
      record({ id: String(i), title: "Audio " + i, status: "completed", mediaKind: "audio" })));
    wrapper(<DownloadsPage />);
    await screen.findByText("Audio 0");
    expect(screen.queryByText("Audio 80")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    await screen.findByText("Audio 80");
    expect(screen.queryByText("Audio 0")).toBeNull();
    expect(api.downloadHistory).toHaveBeenCalledWith(expect.objectContaining({ offset: 80 }));
  });

  it("makes the duplicate note available to screen readers without a leading separator", async () => {
    vi.mocked(api.listDownloads).mockResolvedValue([
      record({ status: "completed", title: "Original", fileName: "original.mp4", creatorName: "", service: "", duplicate: true }),
    ]);
    wrapper(<DownloadsPage />);
    const button = await screen.findByRole("button", { name: "Play Original" });
    expect(button).toHaveAccessibleDescription("original.mp4 · Duplicate copy");
    expect(screen.getByText("original.mp4 · Duplicate copy")).toBeInTheDocument();
  });

  it("verifies changed downloads and offers repair without playing or deleting damaged bytes", async () => {
    vi.mocked(api.listDownloads).mockResolvedValue([
      record({ status: "completed", needsVerification: true }),
      record({ id: "unchanged", status: "completed", title: "Unchanged", duplicate: true }),
    ]);
    vi.mocked(api.verifyDownloads).mockImplementationOnce(async () => {
      vi.mocked(api.listDownloads).mockResolvedValue([record({ status: "completed", fileHealth: "changed" })]);
      return true;
    });
    wrapper(<DownloadsPage />);
    expect(await screen.findByText(/Duplicate copy/)).toBeInTheDocument();
    await waitFor(() => expect(api.verifyDownloads).toHaveBeenCalledWith(["a"], expect.any(AbortSignal)));
    await screen.findByText(/differs from the original download/);
    expect(screen.queryByLabelText("Play")).toBeNull();
    expect(api.repairDownload).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Download again" }));
    await waitFor(() => expect(api.repairDownload).toHaveBeenCalledWith("a", null));
  });

  it("cancels an integrity scan when leaving Downloads", async () => {
    vi.mocked(api.listDownloads).mockResolvedValue([record({ status: "completed", needsVerification: true })]);
    const scan = vi.mocked(api.verifyDownloads).mockImplementationOnce(() => new Promise(() => {}));
    const view = wrapper(<DownloadsPage />);
    await waitFor(() => expect(scan).toHaveBeenCalledTimes(1));
    const signal = scan.mock.calls[0][1];
    view.unmount();
    expect(signal.aborted).toBe(true);
  });

  it("offers a new copy for a truncated file without deleting the original", async () => {
    vi.mocked(api.listDownloads).mockResolvedValue([record({ status: "completed", fileHealth: "incomplete" })]);
    wrapper(<DownloadsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Download again" }));
    await waitFor(() => expect(api.repairDownload).toHaveBeenCalledWith("a", null));
    expect(screen.queryByLabelText("Play")).toBeNull();
  });

  it("opens a local library of completed posts without online enrichment", async () => {
    wrapper(<DownloadsPage />);
    expect(screen.queryByLabelText("Simultaneous downloads")).toBeNull();
    expect(api.downloadConcurrency).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Offline library" }));
    expect(await screen.findByText("Done audio")).toBeInTheDocument();
    expect(api.listDownloads).toHaveBeenCalledWith(true);
    expect(screen.queryByText("Active video")).toBeNull();
    expect(screen.queryByText("Failed file")).toBeNull();
  });

  it("refreshes folder-only files without offering history deletion", async () => {
    const file = record({ status: "completed", id: "local:1", url: "local:1", title: "Folder audio", mediaKind: "audio" });
    vi.mocked(api.listDownloads).mockResolvedValue([]);
    wrapper(<DownloadsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Offline library" }));
    await screen.findByText("No downloaded files match.");
    vi.mocked(api.listDownloads).mockResolvedValue([file]);
    fireEvent.click(screen.getByRole("button", { name: "Refresh library" }));
    await screen.findByText("Folder audio");
    expect(screen.getByRole("button", { name: "Play" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Delete file" })).toBeNull();
  });

  it("remembers each offline grouping across remounts and ignores invalid values", async () => {
    localStorage.setItem("pawchive-offline-grouping", "invalid");
    let view = wrapper(<DownloadsPage />);
    const open = async () => {
      fireEvent.click(await screen.findByRole("button", { name: "Offline library" }));
      return screen.getByLabelText("Group by");
    };
    let select = await open();
    expect(select).toHaveValue("none");
    for (const value of ["creator", "none", "post"]) {
      fireEvent.change(select, { target: { value } });
      view.unmount();
      view = wrapper(<DownloadsPage />);
      select = await open();
      expect(select).toHaveValue(value);
    }
  });

  it("browses ungrouped offline images across posts in filtered sort order", async () => {
    const photo = (id: string, title: string, createdAt: number) => record({
      id, title, createdAt, creatorId: id, postId: id, mediaKind: "image",
      fileName: id + ".jpg", filePath: "/tmp/" + id + ".jpg", status: "completed",
    });
    vi.mocked(api.listDownloads).mockResolvedValue([
      photo("c", "Trip three", 5), photo("b", "Trip two", 2),
      record({ id: "video", title: "Trip video", status: "completed", createdAt: 3 }),
      photo("hidden", "Other", 4), photo("a", "Trip one", 1),
    ]);
    vi.mocked(api.localMediaUrl).mockImplementation(async path => "http://127.0.0.1/media" + path);
    localStorage.setItem("pawchive-offline-grouping", "none");
    wrapper(<DownloadsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Offline library" }));
    fireEvent.change(screen.getByLabelText("Search offline library"), { target: { value: "Trip" } });
    fireEvent.change(screen.getByLabelText("Sort downloads"), { target: { value: "oldest" } });
    fireEvent.click((await screen.findAllByRole("button", { name: "View image" }))[1]);
    await waitFor(() => expect(screen.getByAltText("Trip two")).toHaveAttribute("src", "http://127.0.0.1/media/tmp/b.jpg"));
    fireEvent.click(screen.getByRole("button", { name: "Next image" }));
    await waitFor(() => expect(screen.getByAltText("Trip three")).toHaveAttribute("src", "http://127.0.0.1/media/tmp/c.jpg"));
    vi.mocked(api.localMediaUrl).mockResolvedValueOnce("http://127.0.0.1/media/renewed");
    fireEvent.error(screen.getByAltText("Trip three"));
    await waitFor(() => expect(screen.getByAltText("Trip three")).toHaveAttribute("src", "http://127.0.0.1/media/renewed"));
    fireEvent.error(screen.getByAltText("Trip three"));
    expect(screen.getByText("This image could not be loaded")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry image" }));
    await waitFor(() => expect(screen.getByAltText("Trip three")).toHaveAttribute("src", "http://127.0.0.1/media/tmp/c.jpg"));
    expect(api.localMediaUrl).toHaveBeenCalledWith("/tmp/c.jpg", { fresh: true });
    fireEvent.click(screen.getByRole("button", { name: "Previous image" }));
    await waitFor(() => expect(screen.getByAltText("Trip two")).toHaveAttribute("src", "http://127.0.0.1/media/tmp/b.jpg"));
  });

  it("reveals more offline files and groups without a button", async () => {
    vi.mocked(api.listDownloads).mockResolvedValue(Array.from({ length: 35 }, (_, index) =>
      record({ id: String(index), title: "Local file " + index, postId: String(index),
        mediaKind: "audio", status: "completed", createdAt: index }),
    ));
    wrapper(<DownloadsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Offline library" }));
    expect(await screen.findByText("Local file 0")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Show more/ })).toBeNull();

    const grouping = screen.getByLabelText("Group by");
    fireEvent.change(grouping, { target: { value: "post" } });
    await waitFor(() => expect(document.querySelectorAll("summary")).toHaveLength(35));
    fireEvent.change(grouping, { target: { value: "creator" } });
    fireEvent.click(screen.getByText(/patreon · 35 files/));
    expect(await screen.findByText("Local file 0")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Show more/ })).toBeNull();
  });

  it("loads the next offline batch when its scroll sentinel approaches the viewport", async () => {
    const observers = new Map<Element, IntersectionObserverCallback>();
    vi.stubGlobal("IntersectionObserver", class {
      constructor(private callback: IntersectionObserverCallback) {}
      observe(target: Element) { observers.set(target, this.callback); }
      unobserve(target: Element) { observers.delete(target); }
      disconnect() {}
    });
    vi.mocked(api.listDownloads).mockResolvedValue(Array.from({ length: 35 }, (_, index) =>
      record({ id: String(index), title: "Scroll file " + index,
        mediaKind: "audio", status: "completed", createdAt: index }),
    ));
    try {
      const view = wrapper(<DownloadsPage />);
      fireEvent.click(await screen.findByRole("button", { name: "Offline library" }));
      await screen.findByText("Scroll file 34");
      expect(screen.queryByText("Scroll file 0")).toBeNull();
      const sentinel = view.container.querySelector("section > div.h-px[aria-hidden=true]")!;
      expect(sentinel).toBeInTheDocument();
      act(() => observers.get(sentinel)?.(
        [{ target: sentinel, isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      ));
      expect(await screen.findByText("Scroll file 0")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /Show more/ })).toBeNull();
      view.unmount();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("groups offline files by service and creator, or filters and sorts a flat list", async () => {
    vi.mocked(api.listDownloads).mockResolvedValue([
      record({ id: "1", title: "Clip", status: "completed", createdAt: 3 }),
      record({ id: "2", title: "Song", postId: "3", status: "completed", mediaKind: "audio", createdAt: 2 }),
      record({ id: "3", title: "Other service", service: "fanbox", status: "completed" }),
      record({ id: "4", title: "Pending" }),
    ]);
    wrapper(<DownloadsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Offline library" }));
    await screen.findByText("Song");
    const grouping = screen.getByLabelText("Group by");
    expect(grouping).toHaveValue("none");
    fireEvent.change(grouping, { target: { value: "post" } });
    expect(document.querySelectorAll("summary")).toHaveLength(3);
    fireEvent.change(grouping, { target: { value: "creator" } });
    expect(document.querySelectorAll("summary")).toHaveLength(2);
    fireEvent.click(screen.getByText(/patreon · 2 files/));
    expect(screen.getByText("Song")).toBeInTheDocument();
    fireEvent.change(grouping, { target: { value: "none" } });
    expect(document.querySelector("summary")).toBeNull();
    expect(screen.queryByText("Pending")).toBeNull();
    fireEvent.change(screen.getByLabelText("Sort downloads"), { target: { value: "oldest" } });
    expect(screen.getByText("Other service").compareDocumentPosition(screen.getByText("Clip")) &
      Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Filter by media type"), { target: { value: "audio" } });
    expect(screen.queryByText("Clip")).toBeNull();
    expect(screen.getByText("Song")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Search offline library"), { target: { value: "clip title" } });
    expect(screen.getByText("No downloaded files match.")).toBeInTheDocument();
  });

  it("routes queue controls to the selected transfer", async () => {
    vi.mocked(api.listDownloads).mockResolvedValue([
      record({ id: "later", status: "queued" }),
      record({ id: "held", status: "paused" }),
    ]);
    wrapper(<DownloadsPage />);
    fireEvent.click(await screen.findByLabelText("Move to front of queue"));
    await waitFor(() => expect(api.prioritizeDownload).toHaveBeenCalledWith("later"));
    fireEvent.click(screen.getByLabelText("Resume download"));
    await waitFor(() => expect(api.retryDownload).toHaveBeenCalledWith("held"));
    fireEvent.click(screen.getByLabelText("Pause download"));
    await waitFor(() => expect(api.pauseDownload).toHaveBeenCalledWith("later"));
  });

  it("shows stats and filters by search and status", async () => {
    wrapper(<DownloadsPage />);

    expect(await screen.findByText("Active video")).toBeInTheDocument();
    expect(screen.getByText("Done audio")).toBeInTheDocument();
    expect(screen.getByText("Failed file")).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText("Search downloads…"), {
      target: { value: "done" },
    });
    expect(screen.getByText("Done audio")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText("Active video")).not.toBeInTheDocument());
    expect(screen.queryByText("Failed file")).not.toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText("Search downloads…"), {
      target: { value: "" },
    });
    await screen.findByText("Active video");
    fireEvent.click(screen.getByRole("button", { name: "Completed 1" }));
    expect(screen.getByText("Done audio")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText("Active video")).not.toBeInTheDocument());
    expect(screen.queryByText("Failed file")).not.toBeInTheDocument();
  });

  it("hides service labels in download rows when source tags are hidden", async () => {
    useAppStore.setState({
      settings: { ...DEFAULT_SETTINGS, hideSourceTags: true },
      toasts: [],
    });

    wrapper(<DownloadsPage />);

    expect(await screen.findByText("Active video")).toBeInTheDocument();
    expect(screen.queryByText(/Patreon/)).not.toBeInTheDocument();
    expect(screen.getByText(/clip\.mp4/)).toBeInTheDocument();
  });

  it("shows scheduled creator downloads", async () => {
    window.localStorage.setItem(
      DOWNLOAD_SCHEDULES_KEY,
      JSON.stringify([
        {
          id: "scheduled",
          creator: { service: "patreon", id: "42", name: "Ada" },
          filters: {
            fromDate: "",
            toDate: "",
            maxPosts: 50,
            keywords: [],
            mediaKinds: ["image", "video", "audio"],
            skipUnavailable: false,
            skipExisting: true,
            order: "newest",
          },
          frequency: "daily",
          time: "09:00",
          weekday: 1,
          enabled: true,
          createdAt: Date.now(),
          lastRunAt: null,
          nextRunAt: Date.now() + 3_600_000,
        },
      ]),
    );

    wrapper(<DownloadsPage />);

    fireEvent.click(
      await screen.findByRole("button", { name: "Scheduled downloads" }),
    );
    const dialog = await screen.findByRole("dialog", {
      name: "Scheduled downloads",
    });
    expect(within(dialog).getByText("Ada")).toBeInTheDocument();
    expect(within(dialog).getByText(/Daily at 09:00/)).toBeInTheDocument();
  });

  it("retries every failed download exactly once and skips cancelled downloads", async () => {
    vi.mocked(api.listDownloads).mockResolvedValue([
      record({ id: "first", status: "failed" }),
      record({ id: "cancel", status: "cancelled" }),
      record({ id: "second", status: "failed" }),
    ]);
    wrapper(<DownloadsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Retry failed" }));
    await waitFor(() => expect(api.retryDownload).toHaveBeenCalledTimes(2));
    expect(api.retryDownload).toHaveBeenCalledWith("first");
    expect(api.retryDownload).toHaveBeenCalledWith("second");
  });

  it("hides Clear completed even when completed downloads exist", async () => {
    wrapper(<DownloadsPage />);
    await screen.findByText("Done audio");
    expect(
      screen.queryByRole("button", { name: "Clear completed" }),
    ).not.toBeInTheDocument();
  });

  it("explains that clearing downloads keeps the media files", async () => {
    wrapper(<DownloadsPage />);
    await screen.findByText("Active video");

    fireEvent.click(screen.getByRole("button", { name: "Clear all" }));

    expect(
      await screen.findByText(/Files already downloaded stay on disk/),
    ).toBeInTheDocument();
  });

  it("edits a scheduled creator download from its settings", async () => {
    window.localStorage.setItem(
      DOWNLOAD_SCHEDULES_KEY,
      JSON.stringify([
        {
          id: "scheduled",
          creator: { service: "patreon", id: "42", name: "Ada" },
          filters: {
            fromDate: "",
            toDate: "",
            maxPosts: 50,
            keywords: [],
            mediaKinds: ["image", "video", "audio"],
            skipUnavailable: false,
            skipExisting: true,
            order: "newest",
          },
          frequency: "daily",
          time: "09:00",
          weekday: 1,
          enabled: true,
          createdAt: Date.now(),
          lastRunAt: null,
          nextRunAt: Date.now() + 3_600_000,
        },
      ]),
    );

    wrapper(<DownloadsPage />);

    fireEvent.click(
      await screen.findByRole("button", { name: "Scheduled downloads" }),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Schedule settings" }),
    );

    fireEvent.change(screen.getByLabelText("Time"), {
      target: { value: "18:30" },
    });
    fireEvent.click(
      screen.getByRole("switch", { name: "Skip already downloaded" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() => {
      const stored = JSON.parse(
        window.localStorage.getItem(DOWNLOAD_SCHEDULES_KEY) ?? "[]",
      );
      expect(stored[0].time).toBe("18:30");
      expect(stored[0].filters.skipExisting).toBe(false);
    });
  });

  it("includes today exactly once in creator date presets", async () => {
    wrapper(<DownloadsPage />);
    await screen.findByText("Active video");
    fireEvent.click(screen.getByRole("button", { name: "Choose creator" }));
    fireEvent.click(await screen.findByText("Ada"));
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(2026, 2, 31, 12));
      for (const [days, from] of [[30, "2026-03-02"], [90, "2026-01-01"]] as const) {
        fireEvent.click(screen.getByRole("button", { name: `Last ${days} days` }));
        expect(screen.getByLabelText("From date")).toHaveValue(from);
        expect(screen.getByLabelText("To date")).toHaveValue("2026-03-31");
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens the creator download dialog", async () => {
    wrapper(<DownloadsPage />);
    await screen.findByText("Active video");

    fireEvent.click(screen.getByRole("button", { name: "Choose creator" }));

    await waitFor(() =>
      expect(screen.getByText("Download from creator")).toBeInTheDocument(),
    );
    expect(
      screen.getByPlaceholderText("Search creators by name…"),
    ).toBeInTheDocument();
    expect(await screen.findByText("Ada")).toBeInTheDocument();
  });
});
