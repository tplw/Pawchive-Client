import { api } from "../../../shared/api";
import type { QueueItem } from "../../../shared/types";
import { providerForHost } from "../../../shared/lib/providerHosts";
import { ARCHIVE_FRAGMENT } from "../../media/model/providers";

function archiveUrl(raw: string) {
  if (!/^https:\/\//i.test(raw)) return null;
  try {
    const url = new URL(raw);
    return providerForHost(url.hostname) === "pawchive" ? url : null;
  } catch {
    return null;
  }
}

function signedExpiry(url: string) {
  if (!url.includes("?")) return null;
  const params = archiveUrl(url)?.searchParams;
  return params?.has("s") ? params.get("e") : null;
}

export function isSignedMedia(url: string) {
  return Boolean(signedExpiry(url));
}

export function signedMediaExpiring(url: string) {
  const expires = signedExpiry(url) ?? "";
  return /^\d{10}$/.test(expires) && Number(expires) * 1000 < Date.now() + 30000;
}

// A saved reference identifies the resource but cannot authorize playback.
// Only Pawchive links use this fragment. Other providers can require their
// full query and fragment to identify a specific file in a shared folder.
function stablePath(path: string) {
  return isSignedMedia(path) ? path.split(/[?#]/, 1)[0] : path;
}

function archiveReference(url: string) {
  return isSignedMedia(url) ? "https://pawchive.pw" + new URL(url).pathname + ARCHIVE_FRAGMENT : url;
}

export function storedQueueItem(item: QueueItem): QueueItem {
  const url = archiveReference(item.url);
  const downloadUrl = item.downloadUrl && archiveReference(item.downloadUrl);
  const artwork = item.artwork && isSignedMedia(item.artwork) ? null : item.artwork;
  const filePath = stablePath(item.filePath);
  if (url === item.url && downloadUrl === item.downloadUrl && artwork === item.artwork &&
      filePath === item.filePath) return item;

  // Playlist entries can derive their id and filename from an absolute URL.
  const id = filePath !== item.filePath && item.id.endsWith(item.filePath)
    ? item.id.slice(0, -item.filePath.length) + filePath : item.id;
  const fileName = filePath !== item.filePath && item.filePath.endsWith(item.fileName)
    ? item.fileName.split(/[?#]/, 1)[0] : item.fileName;
  return { ...item, id, url, downloadUrl, artwork, filePath, fileName };
}

// Keep renewed credentials in the active player only. Attachment order and
// CDN host can both change, so match the stable file path within the post.
export async function renewSignedMedia(item: QueueItem, signal: AbortSignal) {
  const { service, creatorId, postId } = item;
  if (!service || !creatorId || !postId) throw new Error("This attachment is no longer available.");
  const { attachments, post } = await api.getPost({ service, creatorId, postId, refresh: true, signal });
  // Downloads can carry a local filename, and older playlist entries can
  // use a full URL as their path. Match those by the archive's remote path,
  // never by filename alone or by the position in the attachments array.
  const path = item.filePath === item.localPath ? item.downloadUrl || item.url : item.filePath;
  const remote = archiveUrl(path)?.pathname;
  const matches = attachments.filter(file =>
    file.kind === item.mediaKind && file.provider === "pawchive" &&
    !file.locked && !file.unavailable && !file.previewOnly && !file.resolving &&
    (remote
      ? archiveUrl(file.downloadUrl || file.url)?.pathname === remote || archiveUrl(file.url)?.pathname === remote
      : file.path === path),
  );
  if (matches.length !== 1 || post.service !== service || post.user !== creatorId || post.id !== postId) {
    throw new Error("This attachment is no longer available.");
  }
  return matches[0];
}
