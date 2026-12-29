import type {
  AppSettings,
  CreatorFilter,
  MediaFilter,
  PostSummary,
} from "../types";

export type { CreatorFilter } from "../types";

export function emptyCreatorFilter(): CreatorFilter {
  return {
    audioOnly: false,
    mediaFilter: "all",
    hideUnavailable: false,
    overrideGlobalKeywords: false,
    keywords: [],
  };
}

const FILTER_PREFIX = "pawchive-creator-filter:";

export function effectiveMediaFilter(
  settings: Pick<AppSettings, "mediaFilter" | "hideNoMedia">,
): MediaFilter {
  if (settings.mediaFilter !== "all") return settings.mediaFilter;
  return settings.hideNoMedia ? "filesAndPictures" : "all";
}

export interface ResolvedCreatorFilter extends CreatorFilter {
  /** Global keywords to apply, already emptied when the creator overrides them. */
  globalKeywords: string[];
  /** True when pending provider posts must be resolved before filtering. */
  resolveDriveInfo: boolean;
}

/**
 * Resolve the stored per-creator overrides against the main settings. This is
 * the only place that decides whether a field follows the main setting or the
 * creator override.
 */
export function resolveCreatorFilter({
  filter,
  settings,
  autoAudioOnly = false,
}: {
  filter: CreatorFilter;
  settings: Pick<
    AppSettings,
    | "mediaFilter"
    | "hideNoMedia"
    | "hideUnavailablePosts"
    | "showFilteredPosts"
    | "fetchDriveInfo"
    | "hiddenKeywords"
  >;
  autoAudioOnly?: boolean;
}): ResolvedCreatorFilter {
  const audioOnly = filter.audioOnly || autoAudioOnly;
  const fetchDriveInfo =
    filter.fetchDriveInfo ?? settings.fetchDriveInfo !== "off";
  return {
    ...filter,
    audioOnly,
    mediaFilter: filter.mediaFilterOverride
      ? filter.mediaFilter
      : effectiveMediaFilter(settings),
    hideUnavailable: filter.hideUnavailableOverride
      ? filter.hideUnavailable
      : settings.hideUnavailablePosts,
    showFilteredPosts:
      filter.showFilteredPosts ?? settings.showFilteredPosts !== "off",
    fetchDriveInfo,
    globalKeywords: filter.overrideGlobalKeywords
      ? []
      : settings.hiddenKeywords ?? [],
    resolveDriveInfo: fetchDriveInfo || audioOnly,
  };
}

function storedFilterKeys(): string[] {
  const keys: string[] = [];
  for (let index = 0; index < window.localStorage.length; index += 1) {
    const key = window.localStorage.key(index);
    if (key?.startsWith(FILTER_PREFIX)) keys.push(key);
  }
  return keys;
}

function normalizeCreatorFilter(parsed: unknown): CreatorFilter {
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
        : "all";
  return {
    audioOnly: Boolean(value.audioOnly),
    mediaFilter,
    hideUnavailable: value.hideUnavailable === true,
    // Older saved filters have no override flag. They keep following the main
    // settings by default instead of freezing the value last written by the
    // old global rewrite.
    ...(value.mediaFilterOverride === true
      ? { mediaFilterOverride: true }
      : {}),
    ...(value.hideUnavailableOverride === true
      ? { hideUnavailableOverride: true }
      : {}),
    ...(typeof value.showFilteredPosts === "boolean"
      ? { showFilteredPosts: value.showFilteredPosts }
      : {}),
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
    ...(typeof value.fetchDriveInfo === "boolean"
      ? { fetchDriveInfo: value.fetchDriveInfo }
      : {}),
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
    filter.mediaFilterOverride === true ||
    filter.hideUnavailableOverride === true ||
    typeof filter.showFilteredPosts === "boolean" ||
    filter.overrideGlobalKeywords ||
    typeof filter.firstImageOnly === "boolean" ||
    typeof filter.autoComicMode === "boolean" ||
    typeof filter.fetchDriveInfo === "boolean" ||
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
      return emptyCreatorFilter();
    }
    return normalizeCreatorFilter(JSON.parse(raw));
  } catch {
    return emptyCreatorFilter();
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
  const normalized = normalizeCreatorFilter(filter);
  if (filterHasStoredRules(normalized)) {
    window.localStorage.setItem(
      storageKey(service, creatorId),
      JSON.stringify(normalized),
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
    filter.mediaFilterOverride === true ||
    filter.hideUnavailableOverride === true ||
    typeof filter.showFilteredPosts === "boolean" ||
    filter.overrideGlobalKeywords ||
    typeof filter.firstImageOnly === "boolean" ||
    typeof filter.autoComicMode === "boolean" ||
    typeof filter.fetchDriveInfo === "boolean" ||
    filter.keywords.length > 0 ||
    typeof filter.asmr === "boolean"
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
  return creatorPostFilterReason(post, filter, globalKeywords) === undefined;
}

export function creatorPostFilterReason(
  post: PostSummary,
  filter: CreatorFilter,
  globalKeywords: string[] = [],
): string | undefined {
  const reasons: string[] = [];
  if (filter.audioOnly && !post.mediaKinds.includes("audio")) {
    reasons.push(post.mediaPending ? "Audio not confirmed" : "No audio");
  }
  if (filter.mediaFilter === "filesAndPictures" && !post.attachmentCount && !post.mediaKinds.length) {
    reasons.push("No files or pictures");
  }
  if (filter.mediaFilter === "filesOnly" && !post.mediaPending &&
      !post.mediaKinds.some(kind => kind !== "image")) {
    reasons.push(post.mediaKinds.length ? "Images only" : "No files or pictures");
  }
  if (filter.hideUnavailable && post.unavailable) reasons.push("Media is unavailable");
  const keywords = filter.overrideGlobalKeywords ? filter.keywords : [...globalKeywords, ...filter.keywords];
  const fields = [
    ["title", post.title.toLowerCase()],
    ["excerpt", post.excerpt.toLowerCase()],
    ["creator name", post.creatorName?.toLowerCase() ?? ""],
  ];
  const haystack = fields.map(([, value]) => value).join(" ");
  for (const raw of new Set(keywords.map(keyword => keyword.trim()))) {
    const exact = /^["“].*["”]$/u.test(raw);
    const word = exact ? raw.slice(1, -1).trim() : raw;
    const needle = word.toLowerCase();
    if (!needle || !haystack.includes(needle)) continue;
    const field = fields.find(([, value]) => exact ? wholeMatch(value, needle) : value.includes(needle));
    if (field || !exact) reasons.push(`Keyword "${word}" in ${field?.[0] ?? "post text"}`);
  }
  return reasons.length ? reasons.join(" · ") : undefined;
}

function wholeMatch(value: string, needle: string) {
  for (let i = value.indexOf(needle); i >= 0; i = value.indexOf(needle, i + 1)) {
    if (!/[\p{L}\p{N}_]$/u.test(value.slice(0, i)) &&
        !/^[\p{L}\p{N}_]/u.test(value.slice(i + needle.length))) return true;
  }
  return false;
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
