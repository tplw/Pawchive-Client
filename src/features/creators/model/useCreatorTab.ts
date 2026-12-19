import { useSessionValue } from "./useSessionValue";

export type CreatorTab = "posts" | "about" | "announcements" | "similar";

const TABS: CreatorTab[] = ["posts", "about", "announcements", "similar"];
const STORAGE_PREFIX = "pawchive-creator-tab:";

/** Keep each creator's selected tab across route changes and back navigation. */
export function useCreatorTab(service: string, creatorId: string) {
  return useSessionValue({
    prefix: STORAGE_PREFIX,
    service,
    creatorId,
    allowed: TABS,
    fallback: "posts",
  });
}
