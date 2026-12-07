import { opError, OperationError } from '../ops/contract.ts';

const DOCS = 'docs/guides/published-works.md';
const anchor = (code: string) => `${DOCS}#${code}`;

export function worksSourceMissing(wanted?: string): OperationError {
  return opError(
    'works_source_missing',
    wanted
      ? `No published-works source named "${wanted}" is registered; nothing was changed.`
      : 'No published-works source is registered on this brain; nothing was changed.',
    'Register one with: gbrain sources add my-works --kind published-works',
    {
      docs: anchor('works_source_missing'),
      fix: {
        argv: ['gbrain', 'sources', 'add', wanted ?? 'my-works', '--kind', 'published-works'],
        consent: [],
        actor: 'agent',
        why: 'Registers a published-works catalog source with zero-AI deterministic defaults.',
        requires_exclusive: false,
      },
    },
  );
}

export function worksAmbiguousSource(ids: readonly string[]): OperationError {
  return opError(
    'works_ambiguous_source',
    `Multiple published-works sources are registered (${ids.join(', ')}) and --source was omitted; nothing was changed.`,
    `Run gbrain works list --json and retry with --source ${ids[0] ?? 'my-works'} (registered: ${ids.join(', ')}).`,
    {
      docs: anchor('works_ambiguous_source'),
      fix: {
        argv: ['gbrain', 'works', 'list', '--json'],
        consent: [],
        actor: 'agent',
        why: 'Lists registered published-works sources so you can pass --source <id>.',
        requires_exclusive: false,
      },
    },
  );
}

export function worksAmbiguousFeedFlags(sourceId = '<id>'): OperationError {
  return opError(
    'works_ambiguous_feed_flags',
    'Combining multiple feed flags with per-feed ownership, role, or match-host flags on sources add is ambiguous; nothing was registered.',
    `Register one feed on sources add (or register an empty container), then add each additional feed with gbrain works feeds add --source ${sourceId}.`,
    {
      docs: anchor('works_ambiguous_feed_flags'),
      fix: {
        argv: ['gbrain', 'works', 'feeds', 'add', '--source', sourceId],
        consent: [],
        actor: 'agent',
        why: 'Adds each feed with its own explicit ownership, role, and subtype.',
        requires_exclusive: false,
      },
    },
  );
}

export type OwnerSlugInvalidReason = 'missing' | 'private' | 'restricted_source' | 'not_person';

export function worksOwnerSlugInvalid(ownerSlug: string, reason: OwnerSlugInvalidReason): OperationError {
  const detail: Record<OwnerSlugInvalidReason, string> = {
    missing: `Owner page "${ownerSlug}" does not exist.`,
    private: `Owner page "${ownerSlug}" is private or sits under a restricted folder and cannot be linked from visibility: world catalog pages.`,
    restricted_source: `Owner page "${ownerSlug}" lives in a restricted or non-public source and cannot be linked from visibility: world catalog pages.`,
    not_person: `Owner page "${ownerSlug}" does not have type: person.`,
  };
  return opError(
    'works_owner_slug_invalid',
    `${detail[reason]} Nothing was registered.`,
    'Create or publish a public type: person page in a federated public source, or omit --owner-slug.',
    { reason, docs: anchor('works_owner_slug_invalid') },
  );
}

export function worksPrivateFeedRejected(safeLabel: string): OperationError {
  return opError(
    'works_private_feed_rejected',
    `Rejected private or secret-bearing feed URL for ${safeLabel}; nothing was registered or written.`,
    'Supply the publisher\'s public feed URL without userinfo, auth query parameters, or subscriber path tokens.',
    { docs: anchor('works_private_feed_rejected') },
  );
}

export function worksPublicStatusUnverified(targetLabel: string, sourceId?: string): OperationError {
  const srcFlag = sourceId ? ` --source ${sourceId}` : '';
  return opError(
    'works_public_status_unverified',
    `Could not positively verify that ${targetLabel} is publicly listed (unlisted, private, or unverifiable); item was held with zero bytes written.`,
    `Configure --token-env for YouTube Data API verification, ingest via a registered public channel/playlist feed, or pass --confirm-public on single-item gbrain works add <url>${srcFlag}.`,
    { docs: anchor('works_public_status_unverified') },
  );
}

export function feedAuthorMismatch(feedId: string, feedAuthor: string, ownerTitle: string, sourceId: string): OperationError {
  return opError(
    'feed_author_mismatch',
    `Solo feed ${feedId} names author "${feedAuthor}", which does not match owner "${ownerTitle}"; feed was held and zero pages were stamped first_party.`,
    `Ask the user whether this feed is a shared channel (--ownership shared), third-party (--ownership third_party), or genuinely their own (--confirm-owner) on source ${sourceId}.`,
    {
      docs: anchor('feed_author_mismatch'),
      fix: {
        ask_user: true,
        consent: [],
        actor: 'user',
        why: 'Prevents miscrediting a third-party or shared multi-host feed as first_party.',
        user_message: `Feed ${feedId} reports author "${feedAuthor}", which differs from "${ownerTitle}". Should this feed be registered as --ownership shared, --ownership third_party, or confirmed as yours with --confirm-owner?`,
        requires_exclusive: false,
      },
    },
  );
}

export function worksFeedNotXml(safeHost: string, contentType: string): OperationError {
  return opError(
    'works_feed_not_xml',
    `Feed endpoint at ${safeHost} returned non-XML content (${contentType || 'unknown'}); feed cursor was not advanced.`,
    'Supply a public RSS/Atom XML feed URL, or pass the publication homepage URL for <link rel="alternate"> discovery.',
    { docs: anchor('works_feed_not_xml') },
  );
}

export function worksPodcastDirectoryUnsupported(safeHost: string): OperationError {
  return opError(
    'works_podcast_directory_unsupported',
    `Podcast directory ${safeHost} does not expose a public RSS feed link; no empty source was created.`,
    'Find the publisher\'s public RSS feed URL (or paste the show\'s Apple Podcasts URL) and pass it to --podcast-feed.',
    { docs: anchor('works_podcast_directory_unsupported') },
  );
}

export function worksFeedNotFound(safeHost: string): OperationError {
  return opError(
    'works_feed_not_found',
    `No public RSS or Atom <link rel="alternate"> feed was found on ${safeHost}; nothing was registered.`,
    'Pass the publication\'s direct public RSS or Atom XML feed URL instead.',
    { docs: anchor('works_feed_not_found') },
  );
}

export function worksImportFileChanged(checkpointId: string): OperationError {
  return opError(
    'works_import_file_changed',
    `Import file contents changed since checkpoint "${checkpointId}" was created; --resume refused and nothing was written.`,
    'Restore the original import file to resume this checkpoint, or start a fresh import without --resume.',
    { docs: anchor('works_import_file_changed') },
  );
}

export function worksAuthRequired(envVarName: string): OperationError {
  return opError(
    'connector_auth_required',
    `YouTube Data API key in environment variable ${envVarName} is missing or rejected; committed items were kept.`,
    `Set a valid YouTube Data API v3 key in ${envVarName} (sent via X-Goog-Api-Key header) and retry, or omit --token-env for keyless public RSS mode.`,
    { docs: anchor('connector_auth_required') },
  );
}

export function worksRateLimited(safeHost: string, retryAfterSec?: number): OperationError {
  const wait = retryAfterSec ? ` Retry after ~${retryAfterSec}s.` : '';
  return Object.assign(opError(
    'rate_limited',
    `Upstream host ${safeHost} rate-limited or returned quota exceeded.${wait} Healthy feeds kept their cursors.`,
    'Wait for the quota window to reset, then run gbrain sync again.',
    { docs: anchor('rate_limited') },
  ), retryAfterSec ? { retryAfterSec } : {});
}

/** The wait a `rate_limited` refusal asks for (an hour when the provider named none), or null for any other error. */
export function rateLimitWaitMs(err: unknown): number | null {
  if (!(err instanceof OperationError) || err.code !== 'rate_limited') return null;
  const sec = (err as { retryAfterSec?: number }).retryAfterSec;
  return (sec && sec > 0 ? sec : 3600) * 1000;
}

export function worksResponseTooLarge(safeHost: string, maxBytes: number): OperationError {
  const mb = (maxBytes / (1024 * 1024)).toFixed(0);
  return opError(
    'connector_response_too_large',
    `Response from ${safeHost} exceeded the ${mb} MB limit and was not read.`,
    'The oversized feed or caption was held without starving other feeds.',
    { docs: anchor('connector_response_too_large') },
  );
}

export function worksEngineCapabilityMissing(backend: string): OperationError {
  return opError(
    'engine_capability_missing',
    `Published-works sync requires SQL cursor capability (raw_sql), which engine backend "${backend}" does not report; nothing was fetched or written.`,
    'Run published-works commands on a PGLite or Postgres brain.',
    { reason: 'raw_sql', docs: 'docs/ENGINES.md#the-rust-engine-shell' },
  );
}
