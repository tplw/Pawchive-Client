# Glossary

Domain terms used in code, docs and architecture reviews. Keep entries short and
prefer these names over synonyms.

## Post media

The attachment set for a single post after the fast pass and, when needed, the
enriched pass. It is what post screens render and act on.

## Fast pass

`get_post` returning immediately with provider links still marked
`resolving: true`. It must not wait for provider metadata.

## Enriched pass

`resolve_post_attachments` replacing resolving placeholders with real provider
metadata. It is not cancellable. When it receives the post key, it seeds the
ten-minute post media cache.

## Post media module

The module that owns the fast/enriched protocol, the merge, the enrichment
error fallback and the attachment selectors. Callers ask it for post media; they
do not call the two commands in sequence themselves.

## Playable media

Audio or video attachments. Actionable playable media additionally excludes
locked and unavailable attachments.

## Source recovery

The ordered fallback after a media element error: direct HLS download, fresh
local loopback URL, fresh provider resolution, direct proxy, transcode, then
fail. The decision is pure; the player hook executes the chosen action.

## Download plan

The files selected from a post, playlist or creator batch before anything is
queued. The plan owns media-kind, lock, preview, existing-file and duplicate
filtering; the executor only reserves paths and schedules records.

## Download location

The rule that resolves a saved download path against the current download root:
recorded path first, then the creator folder named by the old path, then the
flat file. It also supplies the creator folder a retry writes into.

## Transfer loop

The shared response-body copy used by downloads, media cache and transcode. It
owns cancellation, the 60-second idle read timeout, the byte cap, write errors
and throttled progress; callers own file naming, temporary cleanup and
short-body policy.

## Resolution kind

The backend classifier for how a provider URL is resolved: MEGA resolver,
Proton resolver, shared remote resolver, or no provider resolution.

## Cache invalidation policy

The event-to-query-family mapping in `shared/query/invalidation.ts`. Callers
name what changed; the policy decides which cached families must refresh.
