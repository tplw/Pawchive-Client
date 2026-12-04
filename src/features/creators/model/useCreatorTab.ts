import { loadSessionValue, useSessionValue } from "./useSessionValue";

export type CreatorTab = "posts" | "about" | "announcements" | "similar";

const TABS: CreatorTab[] = ["posts", "about", "announcements", "similar"];
const STORAGE_PREFIX = "pawchive-creator-tab:";

function storageKey(service: string, creatorId: string): string {
  return `${STORAGE_PREFIX}${service}:${creatorId}`;
}

export function loadCreatorTab(
  service: string,
  creatorId: string,
): CreatorTab {
  return loadSessionValue(storageKey(service, creatorId), TABS, "posts");
}

export function saveCreatorTab(
  service: string,
  creatorId: string,
  tab: CreatorTab,
): void {
  try {
    window.sessionStorage.setItem(storageKey(service, creatorId), tab);
  } catch {
    // Session storage can be unavailable in restricted webviews.
  }
}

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
