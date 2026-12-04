import type {
  AppSettings,
  CreatorFilter,
  MediaFilter,
  PostSummary,
} from "../types";

export type { CreatorFilter } from "../types";

const EMPTY_FILTER: CreatorFilter = {
  audioOnly: false,
  mediaFilter: "all",
  hideUnavailable: false,
  overrideGlobalKeywords: false,
  keywords: [],
};

const FILTER_PREFIX = "pawchive-creator-filter:";

/**
 * The main Settings media filter acts as the default for creators that have
 * not customized their filter. It is kept in memory and refreshed whenever
 * the persisted app settings load or change.
 */
let globalMediaFilterDefault: MediaFilter = "all";

export function setGlobalMediaFilterDefault(value: MediaFilter): void {
  globalMediaFilterDefault = value;
}

export function getGlobalMediaFilterDefault(): MediaFilter {
  return globalMediaFilterDefault;
}

export function effectiveMediaFilter(
  settings: Pick<AppSettings, "mediaFilter" | "hideNoMedia">,
): MediaFilter {
  if (settings.mediaFilter !== "all") return settings.mediaFilter;
  return settings.hideNoMedia ? "filesAndPictures" : "all";
}

/**
 * Apply the main media filter to every saved creator filter. This
 * intentionally overwrites existing per-creator overrides so the setting is
 * consistent across all creators, then leaves the new value as the default for
 * creators without a saved filter.
 */
export function applyMediaFilterToCreators(value: MediaFilter): void {
  globalMediaFilterDefault = value;
  try {
    for (const key of storedFilterKeys()) {
      const raw = window.localStorage.getItem(key);
      if (!raw) continue;
      try {
        const next: CreatorFilter = {
          ...normalizeCreatorFilter(JSON.parse(raw), value),
          mediaFilter: value,
        };
        if (filterHasStoredRules(next)) {
          window.localStorage.setItem(key, JSON.stringify(next));
        } else {
          window.localStorage.removeItem(key);
        }
      } catch {
        // Ignore malformed entries; they will be replaced on the next save.
      }
    }
  } catch {
    // Filters still work for the current session if storage is unavailable.
  }
}

function storedFilterKeys(): string[] {
  const keys: string[] = [];
  for (let index = 0; index < window.localStorage.length; index += 1) {
    const key = window.localStorage.key(index);
    if (key?.startsWith(FILTER_PREFIX)) keys.push(key);
  }
  return keys;
}

function normalizeCreatorFilter(
  parsed: unknown,
  fallbackMediaFilter: MediaFilter = globalMediaFilterDefault,
): CreatorFilter {
  const value =
    parsed && typeof parsed === "object"
      ? (parsed as Partial<CreatorFilter> & { hideNoMedia?: unknown })
      : {};
  const mediaFilter: MediaFilter =
    value.mediaFilter === "filesAndPictures" ||
    value.mediaFilter === "filesOnly" ||
    value.mediaFilter === "all"
      ? value.mediaFilter
      : value.hideNoMedia === true
        ? "filesAndPictures"
        : fallbackMediaFilter;
  return {
    audioOnly: Boolean(value.audioOnly),
    mediaFilter,
    hideUnavailable: Boolean(value.hideUnavailable),
    overrideGlobalKeywords: Boolean(value.overrideGlobalKeywords),
    ...(typeof value.firstImageOnly === "boolean"
      ? { firstImageOnly: value.firstImageOnly }
      : {}),
    ...(typeof value.autoComicMode === "boolean"
      ? { autoComicMode: value.autoComicMode }
      : {}),
    keywords: Array.isArray(value.keywords)
      ? value.keywords
          .filter((keyword): keyword is string => typeof keyword === "string")
          .map((keyword) => keyword.trim())
          .filter(Boolean)
          .slice(0, 100)
      : [],
    ...(typeof value.asmr === "boolean" ? { asmr: value.asmr } : {}),
  };
}

function isValidFilterKey(key: string): boolean {
  const separator = key.indexOf(":");
  if (separator <= 0 || separator === key.length - 1) return false;
  return (
    key.slice(0, separator).length <= 40 &&
    key.slice(separator + 1).length <= 200
  );
}

function filterHasStoredRules(filter: CreatorFilter): boolean {
  return (
    filter.audioOnly ||
    filter.mediaFilter !== globalMediaFilterDefault ||
    filter.hideUnavailable ||
    filter.overrideGlobalKeywords ||
    typeof filter.firstImageOnly === "boolean" ||
    typeof filter.autoComicMode === "boolean" ||
    filter.keywords.length > 0 ||
    typeof filter.asmr === "boolean"
  );
}

function storageKey(service: string, creatorId: string): string {
  return `${FILTER_PREFIX}${service}:${creatorId}`;
}

export function loadCreatorFilter(
  service: string,
  creatorId: string,
): CreatorFilter {
  try {
    const raw = window.localStorage.getItem(storageKey(service, creatorId));
    if (!raw) {
      return { ...EMPTY_FILTER, mediaFilter: globalMediaFilterDefault };
    }
    return normalizeCreatorFilter(JSON.parse(raw));
  } catch {
    return { ...EMPTY_FILTER, mediaFilter: globalMediaFilterDefault };
  }
}

/** Snapshot every saved creator filter for a settings backup. */
export function exportCreatorFilters(): Record<string, CreatorFilter> {
  const filters: Record<string, CreatorFilter> = {};
  try {
    for (const key of storedFilterKeys()) {
      const raw = window.localStorage.getItem(key);
      if (!raw) continue;
      const id = key.slice(FILTER_PREFIX.length);
      if (!isValidFilterKey(id)) continue;
      try {
        filters[id] = normalizeCreatorFilter(JSON.parse(raw));
      } catch {
        // Skip one malformed entry instead of failing the whole backup.
      }
    }
  } catch {
    // Storage is unavailable; return whatever was collected.
  }
  return filters;
}

/**
 * Restore creator filters from a settings backup. Replacing also clears
 * filters that are not in the backup so a full restore is predictable.
 * Writes are rolled back if storage rejects any of them, so a failed import
 * does not leave the user with a cleared filter set. Returns the number of
 * custom rules that were stored.
 */
export function importCreatorFilters(
  filters: Record<string, CreatorFilter>,
  options: { replace?: boolean } = {},
): number {
  const entries = Object.entries(filters ?? {})
    .filter(([key]) => isValidFilterKey(key))
    .slice(0, 5000);
  const previous = snapshotStoredFilters();
  try {
    if (options.replace !== false) {
      for (const key of storedFilterKeys()) {
        window.localStorage.removeItem(key);
      }
    }
    let imported = 0;
    for (const [key, filter] of entries) {
      const separator = key.indexOf(":");
      if (
        writeCreatorFilter(
          key.slice(0, separator),
          key.slice(separator + 1),
          normalizeCreatorFilter(filter),
        )
      ) {
        imported += 1;
      }
    }
    return imported;
  } catch (error) {
    try {
      restoreStoredFilters(previous);
    } catch {
      // Nothing else can be done when storage itself is unavailable.
    }
    throw error instanceof Error
      ? error
      : new Error("Could not save creator filters");
  }
}

function snapshotStoredFilters(): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  for (const key of storedFilterKeys()) {
    const value = window.localStorage.getItem(key);
    if (value !== null) entries.push([key, value]);
  }
  return entries;
}

function restoreStoredFilters(entries: Array<[string, string]>): void {
  for (const key of storedFilterKeys()) {
    window.localStorage.removeItem(key);
  }
  for (const [key, value] of entries) {
    window.localStorage.setItem(key, value);
  }
}

/** Write one filter and report whether it is a stored custom rule. */
function writeCreatorFilter(
  service: string,
  creatorId: string,
  filter: CreatorFilter,
): boolean {
  if (filterHasStoredRules(filter)) {
    window.localStorage.setItem(
      storageKey(service, creatorId),
      JSON.stringify(filter),
    );
    return true;
  }
  window.localStorage.removeItem(storageKey(service, creatorId));
  return false;
}

export function saveCreatorFilter(
  service: string,
  creatorId: string,
  filter: CreatorFilter,
): void {
  try {
    writeCreatorFilter(service, creatorId, filter);
  } catch {
    // Filters still work for the current session if storage is unavailable.
  }
}

export function creatorFilterActive(filter: CreatorFilter): boolean {
  return (
    filter.audioOnly ||
    filter.mediaFilter !== getGlobalMediaFilterDefault() ||
    filter.hideUnavailable ||
    filter.overrideGlobalKeywords ||
    typeof filter.firstImageOnly === "boolean" ||
    typeof filter.autoComicMode === "boolean" ||
    filter.keywords.length > 0 ||
    filter.asmr === true
  );
}

/** Creator override for comic mode's first-image setting. */
export function firstImageOnlyForCreator(
  service: string,
  creatorId: string,
  globalDefault: boolean,
): boolean {
  return loadCreatorFilter(service, creatorId).firstImageOnly ?? globalDefault;
}

/** Creator override for starting comic mode automatically. */
export function autoComicModeForCreator(
  service: string,
  creatorId: string,
  globalDefault: boolean,
): boolean {
  return loadCreatorFilter(service, creatorId).autoComicMode ?? globalDefault;
}

export function creatorNameLooksAsmr(name: string): boolean {
  return /\basmr\b/i.test(name);
}

/** Detect ASMR creators from their name, profile text and recent post titles. */
export function detectAsmrCreator(
  name: string,
  description: string | null | undefined,
  posts: PostSummary[],
): boolean {
  const haystack = [
    name,
    description ?? "",
    ...posts
      .slice(0, 40)
      .map((post) => `${post.title} ${post.excerpt}`),
  ]
    .join(" ")
    .toLowerCase();
  return /\basmr\b/.test(haystack) || haystack.includes("a.s.m.r");
}

export function postMatchesCreatorFilter(
  post: PostSummary,
  filter: CreatorFilter,
  globalKeywords: string[] = [],
): boolean {
  if (
    filter.audioOnly &&
    post.mediaPending !== true &&
    !post.mediaKinds.includes("audio")
  ) {
    return false;
  }
  if (
    filter.mediaFilter === "filesAndPictures" &&
    post.attachmentCount === 0 &&
    post.mediaKinds.length === 0
  ) {
    return false;
  }
  if (
    filter.mediaFilter === "filesOnly" &&
    post.mediaPending !== true &&
    !post.mediaKinds.some((kind) => kind !== "image")
  ) {
    return false;
  }
  if (filter.hideUnavailable && post.unavailable) {
    return false;
  }
  const haystack =
    `${post.title} ${post.excerpt} ${post.creatorName ?? ""}`.toLowerCase();
  if (
    !filter.overrideGlobalKeywords &&
    globalKeywords.some(
      (keyword) =>
        keyword.trim() && haystack.includes(keyword.trim().toLowerCase()),
    )
  ) {
    return false;
  }
  return !filter.keywords.some((keyword) =>
    haystack.includes(keyword.toLowerCase()),
  );
}

export function parseFilterKeywords(value: string): string[] {
  const seen = new Set<string>();
  return value
    .split(/[,\n]/)
    .map((keyword) => keyword.trim())
    .filter(Boolean)
    .filter((keyword) => {
      const key = keyword.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 100);
}
