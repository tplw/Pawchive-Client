import type { CreatorPostSort } from "../../../shared/types";
import { useSessionValue } from "./useSessionValue";

const SORTS: CreatorPostSort[] = ["newest", "oldest"];
const STORAGE_PREFIX = "pawchive-creator-sort:";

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
