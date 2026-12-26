import { api } from "../../../shared/api";
import type { QueueItem } from "../../../shared/types";
import { providerForUrl } from "./queue";

function signedExpiry(url: string) {
  if (!url.startsWith("https://") || providerForUrl(url) !== "pawchive") return null;
  try {
    const params = new URL(url).searchParams;
    return params.has("s") ? params.get("e") : null;
  } catch {
    return null;
  }
}

export function isSignedMedia(url: string) {
  return Boolean(signedExpiry(url));
}

export function signedMediaExpiring(url: string) {
  const expires = signedExpiry(url) ?? "";
  return /^\d{10}$/.test(expires) && Number(expires) * 1000 < Date.now() + 30000;
}

// Keep renewed credentials in the active player only. Attachment order and
// CDN host can both change, so match the stable file path within the post.
export async function renewSignedMedia(item: QueueItem, signal: AbortSignal) {
  const { service, creatorId, postId } = item;
  const { attachments, post } = await api.getPost({ service, creatorId, postId, refresh: true, signal });
  const attachment = attachments.find(file =>
    file.path === item.filePath && file.kind === item.mediaKind && file.provider === "pawchive" &&
    !file.locked && !file.unavailable && !file.previewOnly && !file.resolving,
  );
  if (!attachment || post.service !== service || post.user !== creatorId || post.id !== postId) {
    throw new Error("This attachment is no longer available.");
  }
  return attachment;
}
