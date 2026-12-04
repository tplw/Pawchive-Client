import type { CreatorPostSort } from "../../../shared/types";
import { loadSessionValue, useSessionValue } from "./useSessionValue";

const SORTS: CreatorPostSort[] = ["newest", "oldest"];
const STORAGE_PREFIX = "pawchive-creator-sort:";

function storageKey(service: string, creatorId: string): string {
  return `${STORAGE_PREFIX}${service}:${creatorId}`;
}

export function loadCreatorSort(
  service: string,
  creatorId: string,
): CreatorPostSort {
  return loadSessionValue(storageKey(service, creatorId), SORTS, "newest");
}

export function saveCreatorSort(
  service: string,
  creatorId: string,
  sort: CreatorPostSort,
): void {
  try {
    window.sessionStorage.setItem(storageKey(service, creatorId), sort);
  } catch {
    // Session storage can be unavailable in restricted webviews.
  }
}

/** Keep each creator's post sort across route changes and back navigation. */
export function useCreatorSort(service: string, creatorId: string) {
  return useSessionValue({
    prefix: STORAGE_PREFIX,
    service,
    creatorId,
    allowed: SORTS,
    fallback: "newest",
  });
}
