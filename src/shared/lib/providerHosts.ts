import type { MediaProvider } from "../types";

/**
 * One host table shared by provider classification and the Nextcloud
 * exclusion check. Keep this list in sync with the Rust classifier.
 */
export function providerForHost(host: string): MediaProvider | null {
  const normalized = host.toLowerCase().replace(/\.$/, "");
  if (normalized === "pawchive.pw" || normalized.endsWith(".pawchive.pw")) {
    return "pawchive";
  }
  if (/^(?:www\.)?mega\.(?:nz|co\.nz|io)$/.test(normalized)) {
    return "mega";
  }
  if (
    normalized === "drive.proton.me" ||
    normalized === "www.drive.proton.me"
  ) {
    return "proton";
  }
  if (
    normalized === "drive.google.com" ||
    normalized === "drive.usercontent.google.com" ||
    normalized === "docs.google.com"
  ) {
    return "googleDrive";
  }
  if (
    normalized === "dropbox.com" ||
    normalized.endsWith(".dropbox.com") ||
    normalized.endsWith(".dropboxusercontent.com")
  ) {
    return "dropbox";
  }
  if (normalized === "gofile.io" || normalized.endsWith(".gofile.io")) {
    return "gofile";
  }
  return null;
}
