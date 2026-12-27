import type { MediaProvider } from "../../../shared/types";
import { isNextcloudShareUrl } from "../../../shared/lib/providerUrls";
import { providerForHost } from "../../../shared/lib/providerHosts";

// Mirrors infra/archive_links.rs. This identifies a saved resource only.
export const ARCHIVE_FRAGMENT = "#pawchive-refresh";

export function needsArchiveRefresh(url: string | null | undefined): boolean {
  return Boolean(url?.startsWith("https://pawchive.pw/") && url.endsWith(ARCHIVE_FRAGMENT) && !url.includes("?"));
}

export function needsImageResolution(url: string): boolean {
  return needsArchiveRefresh(url) || needsMediaResolution(url);
}

const MEGA_FILE_PATTERN =
  /^https:\/\/(?:www\.)?mega\.(?:nz|co\.nz|io)\/(?:file\/[a-z0-9_-]+#|#![a-z0-9_-]+!)/i;
const MEGA_FOLDER_FILE_PATTERN =
  /^https:\/\/(?:www\.)?mega\.(?:nz|co\.nz|io)\/(?:folder\/[a-z0-9_-]+#[^/]+\/file\/[a-z0-9_-]+|#F![a-z0-9_-]+![^!]+![a-z0-9_-]+)/i;

/** MEGA links need backend decryption before the webview can play them. */
export function isMegaFileUrl(url: string): boolean {
  return MEGA_FILE_PATTERN.test(url) || MEGA_FOLDER_FILE_PATTERN.test(url);
}

/** Providers whose links need a backend lookup before playback. */
export function needsMediaResolution(url: string): boolean {
  const provider = providerForUrl(url);
  return (
    provider === "mega" ||
    provider === "proton" ||
    provider === "googleDrive" ||
    provider === "dropbox" ||
    provider === "gofile" ||
    provider === "nextcloud"
  );
}

/** Mirror of the backend provider classifier for URLs built in the UI. */
export function providerForUrl(url: string): MediaProvider {
  let host = "";
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return "pawchive";
  }
  const known = providerForHost(host);
  if (known) return known;
  if (isNextcloudShareUrl(url)) {
    return "nextcloud";
  }
  return "external";
}
