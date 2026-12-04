import { providerForHost } from "./providerHosts";

const NEXTCLOUD_SHARE_PATH =
  /^(?:\/[^/]+)*\/(?:index\.php\/)?s\/[a-z0-9][a-z0-9_-]{5,127}(?:\/download)?\/?$/i;
const NEXTCLOUD_TOKEN = /^[a-z0-9][a-z0-9_-]{5,127}$/i;

function isKnownProviderHost(host: string): boolean {
  return providerForHost(host) !== null;
}

/** Nextcloud is self-hosted, so the public share-link shape identifies it. */
export function isNextcloudShareUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (!/^https?:$/.test(parsed.protocol) || parsed.port !== "") return false;
  if (isKnownProviderHost(parsed.hostname.toLowerCase())) return false;
  if (NEXTCLOUD_SHARE_PATH.test(parsed.pathname)) return true;
  if (/\/public\.php\/?$/i.test(parsed.pathname)) {
    const service = parsed.searchParams.get("service");
    const token = parsed.searchParams.get("t") ?? "";
    return (
      (!service || service.toLowerCase() === "files") &&
      NEXTCLOUD_TOKEN.test(token)
    );
  }
  return false;
}
