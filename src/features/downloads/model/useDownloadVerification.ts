import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "../../../shared/api";
import { invalidateDownloadCompletion } from "../../../shared/query/invalidation";
import type { DownloadRecord } from "../../../shared/types";

// Check only displayed records. A stable batch survives unrelated progress
// updates. Do not scan a drive when the user has left or hidden the page.
export function useDownloadVerification(rows: DownloadRecord[]) {
  const client = useQueryClient();
  const batch = JSON.stringify(rows.filter(row => row.needsVerification && row.status === "completed")
    .slice(0, 8).map(row => row.id));
  useEffect(() => {
    if (batch === "[]") return;
    let timer: number;
    let request: AbortController | undefined;
    const stop = () => {
      window.clearTimeout(timer);
      request?.abort();
    };
    const update = () => {
      stop();
      if (document.hidden) return;
      timer = window.setTimeout(() => {
        const controller = new AbortController();
        request = controller;
        void api.verifyDownloads(JSON.parse(batch), controller.signal).then(updated => {
          if (updated && !controller.signal.aborted) void invalidateDownloadCompletion(client);
        }).catch(() => {
          // A drive can disappear during a check. Inspect it on the next refresh.
        });
      }, 350);
    };
    update();
    document.addEventListener("visibilitychange", update);
    return () => {
      document.removeEventListener("visibilitychange", update);
      stop();
    };
  }, [batch, client]);
}
