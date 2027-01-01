import { useQuery } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import type { Attachment, PostDetail } from "../../../shared/types";
import {
  degradePostMedia,
  mergePostMedia,
  needsEnrichment,
  postAttachmentsQuery,
  postDetailQuery,
} from "./postMedia";

export interface PostMediaState {
  /** Fast detail at first, merged detail once enrichment lands. */
  detail: PostDetail | undefined;
  attachments: Attachment[];
  /** The post is showing its fast form; no enriched result is available yet. */
  isFast: boolean;
  isEnriching: boolean;
  /** Enrichment failed; detail has been degraded to the fast attachments. */
  enrichmentError: unknown;
  /** Error from the fast pass, if the post itself could not load. */
  error: unknown;
  isLoading: boolean;
  isError: boolean;
  /** Retry the fast pass after a post load error. */
  refetchPost: () => Promise<void>;
  /** Refetch provider metadata, for example after unlocking a link. */
  refetchAttachments: () => Promise<void>;
}

/**
 * Compose the two post media passes behind one staged result. The fast detail
 * renders immediately; enriched attachments replace it when they arrive.
 */
export function usePostMedia(
  service: string,
  creatorId: string,
  postId: string,
): PostMediaState {
  const post = useQuery(postDetailQuery(service, creatorId, postId));
  const fastAttachments = post.data?.attachments;
  // Only provider work needs a signature. A resolved gallery can contain
  // hundreds of URLs that would otherwise be serialized on every render.
  const pending = useMemo(() => needsEnrichment(fastAttachments) ? fastAttachments : undefined,
    [fastAttachments]);
  const enrich = Boolean(pending);
  const options = useMemo(() => postAttachmentsQuery(service, creatorId, postId, pending ?? []),
    [service, creatorId, postId, pending]);
  const attachmentsQuery = useQuery({ ...options, enabled: enrich });

  const detail = useMemo(() => {
    if (!post.data) return undefined;
    if (attachmentsQuery.isError) {
      return degradePostMedia({
        ...post.data,
        attachments: attachmentsQuery.data ?? post.data.attachments,
      });
    }
    return mergePostMedia(post.data, attachmentsQuery.data);
  }, [post.data, attachmentsQuery.data, attachmentsQuery.isError]);
  const refetchEnrichment = attachmentsQuery.refetch;
  const refetchPostQuery = post.refetch;

  const refetchPost = useCallback(async () => {
    await refetchPostQuery();
  }, [refetchPostQuery]);

  const refetchAttachments = useCallback(async () => {
    if (!enrich) return;
    const result = await refetchEnrichment();
    if (result.isError) throw result.error;
  }, [enrich, refetchEnrichment]);

  return {
    detail,
    attachments: detail?.attachments ?? [],
    isFast: Boolean(post.data) && attachmentsQuery.data === undefined,
    isEnriching: enrich && attachmentsQuery.isFetching,
    enrichmentError: attachmentsQuery.error ?? null,
    error: post.error ?? null,
    isLoading: post.isLoading,
    isError: post.isError && !post.data,
    refetchPost,
    refetchAttachments,
  };
}
