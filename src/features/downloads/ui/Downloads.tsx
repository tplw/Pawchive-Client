import { useDownloadVerification } from "../model/useDownloadVerification";
import { useDownloadReconciliation } from "../model/useDownloadReconciliation";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  CalendarClock,
  Download,
  FolderOpen,
  ListPlus,
  ListX,
  RefreshCw,
  Search,
  Users,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api } from "../../../shared/api";
import { errorMessage } from "../../../shared/lib/constants";
import { cn } from "../../../shared/lib/format";
import { type DownloadSort, type MediaFilter } from "../model/downloadFilters";
import { DownloadFilters } from "./DownloadFilters";
import { OfflineLibrary } from "./OfflineLibrary";
import { DownloadRow } from "./DownloadRow";
import { CreatorDownloadDialog } from "./CreatorDownloadDialog";
import { DownloadSchedules } from "./DownloadSchedules";
import { useDownloadSchedules } from "../model/downloadSchedules";
import { queryKeys } from "../../../shared/query/keys";
import {
  invalidateDownloadCompletion,
  invalidateDownloads,
} from "../../../shared/query/invalidation";
import { useAppStore } from "../../../app/store";
import { isMobile } from "../../../shared/lib/platform";
import { PlaylistPicker } from "../../playlists/ui/PlaylistPicker";
import { Button, ConfirmDialog, EmptyState, Skeleton } from "../../../shared/ui";
import type { PlaylistItemInput } from "../../../shared/types";

const DOWNLOAD_CHUNK = 80;


type StatusFilter = "all" | "active" | "completed" | "failed" | "cancelled" | "paused";
const STATUS_LABELS: Record<StatusFilter, string> = {
  all: "All",
  active: "Active",
  completed: "Completed",
  paused: "Paused",
  failed: "Failed",
  cancelled: "Cancelled",
};

export function DownloadsPage() {
  const queryClient = useQueryClient();
  const toast = useAppStore((state) => state.toast);
  const reportError = useAppStore((state) => state.reportError);
  const blockedCreators = useAppStore(
    (state) => state.settings.blockedCreators ?? [],
  );
  const showOfflineLibrary = useAppStore(state => state.settings.showOfflineLibrary);
  const [offline, setOffline] = useState(() => !navigator.onLine);
  const [creatorDownloadOpen, setCreatorDownloadOpen] = useState(false);
  const [schedulesOpen, setSchedulesOpen] = useState(false);
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [playlistItems, setPlaylistItems] = useState<PlaylistItemInput[]>([]);
  const [playlistOpen, setPlaylistOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [mediaFilter, setMediaFilter] = useState<MediaFilter>("all");
  const [sort, setSort] = useState<DownloadSort>("newest");
  const [offset, setOffset] = useState(0);
  const schedules = useDownloadSchedules();
  const filter = { offset, media: mediaFilter, status: statusFilter, search: search.trim(), sort };
  const hasFilters = Boolean(filter.search) || statusFilter !== "all" || mediaFilter !== "all";
  const downloads = useQuery({
    enabled: !offline,
    queryKey: [...queryKeys.downloadHistory(), filter, blockedCreators],
    queryFn: () => api.downloadHistory(filter),
    placeholderData: keepPreviousData,
    refetchOnWindowFocus: "always",
    refetchInterval: query =>
      query.state.data?.items.some(row => row.fileHealth === "disconnected") ? 15_000 : false,
    staleTime: 0,
  });
  const active = useQuery({
    enabled: !offline,
    queryKey: queryKeys.activeDownloads(),
    queryFn: () => api.listDownloads(false, true),
    refetchOnWindowFocus: "always",
  });
  const progress = useMemo(() => new Map(active.data?.map((row) => [row.id, row])), [active.data]);
  const counts = downloads.data?.counts ?? {};
  const total = downloads.data?.total ?? 0;
  const visibleItems = downloads.data?.items ?? [];
  useDownloadVerification(offline || downloads.isPlaceholderData ? [] : visibleItems);

  // The last entry on a page can disappear when completed or removed.
  useEffect(() => {
    if (downloads.data && !downloads.isPlaceholderData && offset > 0 && offset >= total) {
      setOffset(Math.max(0, Math.ceil(total / DOWNLOAD_CHUNK) - 1) * DOWNLOAD_CHUNK);
    }
  }, [downloads.data, downloads.isPlaceholderData, offset, total]);

  const changePage = (next: number) => {
    setOffset(next);
    document.getElementById("main-scroll")?.scrollTo({ top: 0 });
  };

  // Bulk actions deliberately cover the whole library, independent of the
  // current page or filter. Collect all pages before mutating queue membership.
  const collect = async (status: "failed" | "completed") => {
    const rows = [];
    let page;
    do {
      page = await api.downloadHistory({ status, search: "", media: "all", sort: "newest", offset: rows.length });
      rows.push(...page.items);
    } while (page.items.length && rows.length < page.total);
    return rows;
  };

  useDownloadReconciliation(offline);

  const clearAll = useMutation({
    mutationFn: () => api.clearAllDownloads(),
    onSuccess: (count) => {
      toast(
        "success",
        "Download list cleared",
        `${count} item${count === 1 ? "" : "s"} removed. Files stay on disk.`,
      );
      void invalidateDownloadCompletion(queryClient);
    },
    onError: (error) => reportError(error, "Could not clear all downloads"),
  });

  const openFolder = useMutation({
    mutationFn: () => api.openDownloadsFolder(),
    onError: (error) => reportError(error, "Could not open downloads folder"),
  });

  const retryFailed = useMutation({
    mutationFn: async () => {
      const items = await collect("failed");
      let retried = 0;
      let failed = 0;
      for (const item of items) {
        try {
          await api.retryDownload(item.id);
          retried += 1;
        } catch {
          failed += 1;
        }
      }
      return { retried, failed };
    },
    onSuccess: ({ retried, failed }) => {
      toast(
        retried > 0 ? "success" : "error",
        retried > 0 ? "Retrying downloads" : "Could not retry downloads",
        retried > 0
          ? `${retried} failed download${retried === 1 ? "" : "s"} requeued${
              failed > 0 ? ` · ${failed} could not be retried` : ""
            }.`
          : "None of the failed downloads could be requeued.",
      );
      void invalidateDownloads(queryClient);
    },
    onError: (error) =>
      reportError(error, "Could not retry failed downloads"),
  });
  const addAllToPlaylist = useMutation({
    mutationFn: () => collect("completed"),
    onError: (error) => reportError(error, "Could not read downloads"),
    onSuccess: (completedItems) => {
      const entries = completedItems.map((record): PlaylistItemInput => {
        let mediaPath = record.url;
        try {
          const url = new URL(record.url);
          if (url.pathname.startsWith("/data/")) {
            mediaPath = decodeURIComponent(url.pathname)
              .replace(/^\/data\/?/, "")
              .replace(/^\/+/, "");
          }
        } catch {
          // Keep the full URL as a unique playlist key if parsing fails.
        }
        return {
          service: record.service,
          creatorId: record.creatorId,
          postId: record.postId,
          mediaPath,
          mediaUrl: record.url,
          title: record.title || record.fileName,
          creatorName: record.creatorName,
          thumbnailUrl:
            record.thumbnailUrl ??
            (record.mediaKind === "image" ? record.url : null),
          mediaKind: record.mediaKind,
        };
      });
      setPlaylistItems(entries);
      setPlaylistOpen(true);
    },
  });

  const clearFilters = () => {
    setOffset(0);
    setSearch("");
    setStatusFilter("all");
    setMediaFilter("all");
  };

  if (offline) return <OfflineLibrary onClose={() => setOffline(false)} />;

  return (
    <div className="mx-auto max-w-5xl pb-10">
      <div className="mb-4 flex flex-wrap items-center justify-end gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            onClick={() => setCreatorDownloadOpen(true)}
          >
            <Users className="h-3.5 w-3.5" /> Choose creator
          </Button>
          {showOfflineLibrary && <Button size="sm" variant="secondary" onClick={() => setOffline(true)}>Offline library</Button>}
          <Button
            variant="secondary"
            size="sm"
            aria-label="Scheduled downloads"
            onClick={() => setSchedulesOpen(true)}
          >
            <CalendarClock className="h-3.5 w-3.5" /> Schedules
            {schedules.length > 0 ? (
              <span className="rounded-full bg-accent/12 px-1.5 py-0.5 text-[9px] font-semibold text-accent">
                {schedules.length}
              </span>
            ) : null}
          </Button>
          {!isMobile ? (
            <Button
              variant="secondary"
              size="sm"
              loading={openFolder.isPending}
              onClick={() => openFolder.mutate()}
            >
              <FolderOpen className="h-3.5 w-3.5" /> Open folder
            </Button>
          ) : null}
        </div>
      </div>

      <DownloadSchedules
        open={schedulesOpen}
        onClose={() => setSchedulesOpen(false)}
      />

      {downloads.isLoading ? (
        <div className="space-y-3" role="status" aria-label="Loading downloads">
          <Skeleton className="h-12 w-full" />
          {Array.from({ length: 5 }, (_, i) => (
            <div key={i} className="flex items-center gap-3 rounded-xl border border-line/70 p-3">
              <Skeleton className="h-14 w-14 shrink-0" />
              <div className="flex-1 space-y-2">
                <Skeleton className="h-3 w-2/3" />
                <Skeleton className="h-2 w-1/3" />
              </div>
            </div>
          ))}
        </div>
      ) : downloads.isError ? (
        <EmptyState
          icon={AlertCircle}
          title="Could not load downloads"
          message={errorMessage(downloads.error)}
          action={
            <Button variant="secondary" onClick={() => void downloads.refetch()}>
              Try again
            </Button>
          }
        />
      ) : !counts.all ? (
        <EmptyState
          icon={Download}
          title="No downloads yet"
          message="Choose a creator or download a post or playlist to build your offline library."
        />
      ) : (
        <>
          <section className="rounded-xl2 border border-line/70 bg-card/40 p-3">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-52 flex-1">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
                <input
                  value={search}
                  onChange={(event) => { setOffset(0); setSearch(event.target.value); }}
                  placeholder="Search downloads…"
                  spellCheck={false}
                  className="h-9 w-full rounded-lg border border-line bg-base pl-9 pr-3 text-xs text-ink outline-none transition placeholder:text-dim focus:border-accent/70"
                />
              </div>
              <DownloadFilters
                mediaFilter={mediaFilter} setMediaFilter={(value) => { setOffset(0); setMediaFilter(value); }}
                sort={sort} setSort={(value) => { setOffset(0); setSort(value); }}
              />
            </div>
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap gap-1">
                {(Object.keys(STATUS_LABELS) as StatusFilter[]).map((value) => (
                  <button
                    key={value}
                    type="button"
                    onClick={() => { setOffset(0); setStatusFilter(value); }}
                    aria-pressed={statusFilter === value}
                    className={cn(
                      "rounded-md px-2 py-1 text-[10px] font-medium transition",
                      statusFilter === value
                        ? "bg-accent/12 text-accent"
                        : "text-muted hover:bg-elevated hover:text-ink",
                    )}
                  >
                    {STATUS_LABELS[value]} {counts[value] ?? 0}
                  </button>
                ))}
              </div>
              <div className="flex flex-wrap items-center gap-1">
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={!counts.completed}
                  onClick={() => addAllToPlaylist.mutate()}
                  loading={addAllToPlaylist.isPending}
                >
                  <ListPlus className="h-3.5 w-3.5" /> Add completed
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!counts.failed}
                  loading={retryFailed.isPending}
                  onClick={() => retryFailed.mutate()}
                >
                  <RefreshCw className="h-3.5 w-3.5" /> Retry failed
                </Button>
                <Button
                  variant="danger"
                  size="sm"
                  disabled={!counts.all}
                  loading={clearAll.isPending}
                  onClick={() => setConfirmClearAll(true)}
                >
                  <ListX className="h-3.5 w-3.5" /> Clear all
                </Button>
              </div>
            </div>
          </section>

          <div className="mb-2 mt-5 flex items-center justify-between gap-2">
            <p className="text-[10px] font-semibold uppercase tracking-[0.18em] text-accent/80">
              {total} download
              {total === 1 ? "" : "s"}
            </p>
            {hasFilters ? (
              <button
                type="button"
                onClick={clearFilters}
                className="text-[10px] text-muted transition hover:text-ink"
              >
                Clear filters
              </button>
            ) : null}
          </div>

          {total === 0 ? (
            <EmptyState
              icon={Search}
              title="No downloads match"
              message="Try a different search, media type or status filter."
              action={
                <Button variant="secondary" onClick={clearFilters}>
                  Clear filters
                </Button>
              }
            />
          ) : (
            <div className="space-y-2" aria-busy={downloads.isFetching}>
              {visibleItems.map((record) => {
                const current = record.status === "queued" || record.status === "downloading"
                  ? progress.get(record.id) : undefined;
                return <DownloadRow key={record.id} record={current ?? record} />;
              })}
              {total > DOWNLOAD_CHUNK && (
                <nav className="flex items-center justify-center gap-3 py-3 text-xs text-muted" aria-label="Download history">
                  <Button size="sm" variant="secondary" disabled={!offset || downloads.isPlaceholderData}
                    onClick={() => changePage(offset - DOWNLOAD_CHUNK)}>Previous</Button>
                  <span>{offset + 1}–{Math.min(offset + DOWNLOAD_CHUNK, total)} of {total}</span>
                  <Button size="sm" variant="secondary" disabled={offset + DOWNLOAD_CHUNK >= total || downloads.isPlaceholderData}
                    onClick={() => changePage(offset + DOWNLOAD_CHUNK)}>Next</Button>
                </nav>
              )}
            </div>
          )}
        </>
      )}

      <CreatorDownloadDialog
        open={creatorDownloadOpen}
        onClose={() => setCreatorDownloadOpen(false)}
      />
      <PlaylistPicker
        open={playlistOpen}
        items={playlistItems}
        onClose={() => setPlaylistOpen(false)}
      />

      <ConfirmDialog
        open={confirmClearAll}
        title="Clear all downloads?"
        message="This removes every download record from Pawchive. Files already downloaded stay on disk, and in-progress downloads are cancelled. This cannot be undone."
        confirmLabel="Clear all"
        danger
        onConfirm={() => clearAll.mutate()}
        onClose={() => setConfirmClearAll(false)}
      />
    </div>
  );
}
