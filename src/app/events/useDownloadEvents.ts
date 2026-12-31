import { useEffect } from "react";
import { listen } from "@tauri-apps/api/event";
import { queryClient } from "../../shared/lib/queryClient";
import { queryKeys } from "../../shared/query/keys";
import {
  invalidateDownloadCompletion,
  invalidateDownloads,
} from "../../shared/query/invalidation";
import { useAppStore } from "../store";
import { mergeDownloadProgress } from "../../features/downloads/model/downloadEvents";
import type { DownloadRecord } from "../../shared/types";

/** Batch progress into the active queue, leaving history pages untouched. */
export function useDownloadEvents() {
  const toast = useAppStore((state) => state.toast);

  useEffect(() => {
    let disposed = false;
    let unlistenProgress: (() => void) | undefined;
    let unlistenComplete: (() => void) | undefined;
    let unlistenError: (() => void) | undefined;
    const pending = new Map<string, DownloadRecord>();
    let timer: number | undefined;
    let completion: number | undefined;
    const flush = () => {
      timer = undefined;
      if (disposed || !pending.size) return;
      queryClient.setQueryData<DownloadRecord[]>(
        queryKeys.activeDownloads(),
        (records) => {
          let next = records;
          for (const update of pending.values()) next = mergeDownloadProgress(next, update);
          return next;
        },
      );
      pending.clear();
    };
    void listen<DownloadRecord>("download://progress", ({ payload }) => {
      if (disposed || !payload?.id) return;
      pending.set(payload.id, payload);
      timer ??= window.setTimeout(flush, 120);
    }).then((fn) => {
      if (disposed) fn();
      else unlistenProgress = fn;
    });
    void listen<DownloadRecord>("download://complete", () => {
      if (disposed) return;
      // Tauri delivers each completion in its own event. Bound the delay even
      // when a large batch finishes continuously.
      completion ??= window.setTimeout(() => {
        completion = undefined;
        window.clearTimeout(timer);
        flush();
        void invalidateDownloadCompletion(queryClient);
      }, 120);
    }).then((fn) => {
      if (disposed) fn();
      else unlistenComplete = fn;
    });
    void listen<DownloadRecord>("download://error", (event) => {
      pending.delete(event.payload.id);
      toast(
        "error",
        "Download failed",
        event.payload.error ?? event.payload.fileName,
      );
      void invalidateDownloads(queryClient);
    }).then((fn) => {
      if (disposed) fn();
      else unlistenError = fn;
    });
    return () => {
      disposed = true;
      window.clearTimeout(completion);
      window.clearTimeout(timer);
      pending.clear();
      unlistenProgress?.();
      unlistenComplete?.();
      unlistenError?.();
    };
  }, [toast]);
}
