/**
 * #4224 — entity identity ops (federation v1, MANUAL-ONLY).
 *
 * Three ops over the entity_identities table (migration v137):
 *   - entity_identity_link   (write, localOnly) — link a page into a group
 *   - entity_identity_unlink (write, localOnly) — remove a page from a group
 *   - entity_identity_list   (read)             — inspect groups/members
 *
 * The identity KEY is (source_id, slug) — see src/core/entity-identity.ts
 * and docs/architecture/brains-and-sources.md. There is NO auto-matching:
 * every row is an explicit human assertion (these ops, or gbrain dedupe
 * confirm, whose rows these ops refuse to move), which is why the write ops
 * are localOnly (identity merges change what retrieval unions together
 * across sources — too sharp for a remote agent surface in v1).
 *
 * Read scoping: entity_identity_list honors a federated grant
 * (ctx.auth.allowedSources) and a remote scalar scope by restricting MEMBER
 * visibility. A trusted local caller sees the full cross-source group even
 * when a .gbrain-source dotfile sets a scalar scope — cross-source IS the
 * feature (same posture as the engine's scalar getLinks branch).
 */

import type { Operation } from './contract.ts';
import { sourceScopeOpts, readPolicyOpts } from './context.ts';
import {
  IdentityPageNotFoundError,
  isEntityId,
  linkEntityIdentity,
  unlinkEntityIdentity,
  listEntityIdentities,
} from '../entity-identity.ts';
import { isValidSourceId } from '../source-id.ts';
import { opError, type OperationError } from './contract.ts';
import { invalidParam } from './op-fix.ts';

/**
 * Duplicate people PR 2 (review round 2, d5): a member that gbrain dedupe confirm linked is the projection of a recorded
 * decision, so the hand-link ops never move or remove it; gbrain dedupe reject records the decision and removes the link.
 * A company the sync linked ('dedupe:auto') is moved by hand like any other link, and the next sweep leaves it there; it
 * is not unlinked by hand, since the next sweep would link it again: gbrain dedupe reject keeps the pair apart.
 */
async function refuseDedupeMember(ctx: Parameters<Operation['handler']>[0], slug: string, sourceId: string, op: string): Promise<void> {
  const member = (await listEntityIdentities(ctx.engine, { slug, slugSourceId: sourceId, sourceId }))
    .find(m => m.slug === slug && m.source_id === sourceId
      && (m.established_by === 'dedupe:confirm' || (m.established_by === 'dedupe:auto' && op === 'entity_identity_unlink')));
  if (!member) return;
  const auto = member.established_by === 'dedupe:auto';
  throw opError('identity_link_owned_by_dedupe', auto
    ? `${op}: ${sourceId}:${slug} was linked into ${member.entity_id} by the sync, as a company that shares an id with its copies, so it is not unlinked by hand; nothing changed.`
    : `${op}: ${sourceId}:${slug} was linked into ${member.entity_id} by gbrain dedupe confirm, so it is not moved or removed by hand; nothing changed.`,
    `Run gbrain dedupe reject ${member.entity_id} on the brain host to record that the pages are different people or companies and remove the link.`,
    { fix: { ask_user: true, argv: ['gbrain', 'dedupe', 'reject', member.entity_id], consent: [], actor: 'user', requires_exclusive: false,
      why: 'Records the "different people or companies" decision (in git on a brain with a repository) and removes the confirmed link.',
      user_message: `${sourceId}:${slug} is in the group ${auto ? 'the sync linked as one company' : 'you confirmed as one person or company'} (${member.entity_id}). Should I record that they are different people or companies?`,
      verify: { argv: ['gbrain', 'doctor', '--only', 'entity_duplicates', '--json'] } } });
}

/** Member-visibility restriction for list/union reads (fail-closed remote). */
function identityReadScope(ctx: Parameters<Operation['handler']>[0]): string[] | undefined {
  const scope = sourceScopeOpts(ctx);
  if (scope.sourceIds && scope.sourceIds.length > 0) return scope.sourceIds;
  // Remote scalar (legacy bearer / pre-federated client): restrict to it.
  if (ctx.remote !== false && scope.sourceId) return [scope.sourceId];
  // Trusted local: full cross-source view (the point of identity groups).
  return undefined;
}

// A malformed entity_id or source_id, and a slug with no live page in the source, are the caller's mistakes: they are
// refused before anything changes. They used to escape as plain Errors, which every caller read as internal_error.
function resolveWriteSourceId(ctx: Parameters<Operation['handler']>[0], p: Record<string, unknown>, op: string): string {
  const sourceId = (p.source_id as string | undefined) ?? ctx.sourceId ?? 'default';
  if (!isValidSourceId(sourceId)) {
    throw invalidParam(ctx, op, 'source_id', `${op}: source_id is not a source id (1-32 lowercase letters, digits or inner hyphens); nothing changed.`,
      { example: 'default' });
  }
  return sourceId;
}

function entityIdParam(ctx: Parameters<Operation['handler']>[0], value: unknown, op: string): string {
  if (typeof value === 'string' && isEntityId(value)) return value.trim();
  throw invalidParam(ctx, op, 'entity_id', `${op}: entity_id is not an identity handle (lowercase letters, digits and . _ / -, starting with a letter or digit, at most 128 characters); nothing changed.`,
    { example: 'alice-example' });
}

function identityPageMissing(error: unknown, op: string): unknown {
  if (!(error instanceof IdentityPageNotFoundError)) return error;
  const missing: OperationError = opError('page_not_found', `${op}: no page ${error.slug} in source ${error.sourceId}; nothing changed.`,
    'The identity key is (source_id, slug): pass the slug of an existing page (resolve_slugs finds it) and, when the page is not in the default source, its source_id.');
  return missing;
}

const entity_identity_link: Operation = {
  name: 'entity_identity_link',
  idempotent: false,
  outputRedaction: 'no_stored_text',
  description:
    'Link a page into a cross-source entity identity group (v1 manual-only; no auto-matching). ' +
    'The identity key is (source_id, slug); a page belongs to at most one group and re-linking moves it. ' +
    'Set canonical=true to mark the group\'s primary page (demotes any previous canonical).',
  params: {
    entity_id: { type: 'string', required: true, description: "Opaque identity handle grouping the members, e.g. 'alice-chen'. Lowercase [a-z0-9._/-], max 128 chars." },
    slug: { type: 'string', required: true, description: 'Slug of the member page to link.' },
    source_id: { type: 'string', description: "Source the member page lives in. Defaults to the routed source ('default')." },
    confidence: { type: 'number', description: 'Assertion confidence in [0,1]. Default 1.0 (manual assertions are certain).' },
    canonical: { type: 'boolean', description: "Mark this member as the identity's canonical/primary page (at most one per group)." },
  },
  mutating: true,
  scope: 'write',
  localOnly: true,
  cliHints: { name: 'entity-identity-link', positional: ['entity_id', 'slug'] },
  handler: async (ctx, p) => {
    const sourceId = resolveWriteSourceId(ctx, p, 'entity_identity_link');
    const entityId = entityIdParam(ctx, p.entity_id, 'entity_identity_link');
    if (ctx.dryRun) {
      return { dry_run: true, action: 'entity_identity_link', entity_id: p.entity_id, slug: p.slug, source_id: sourceId };
    }
    await refuseDedupeMember(ctx, p.slug as string, sourceId, 'entity_identity_link');
    const member = await linkEntityIdentity(ctx.engine, {
      entityId,
      slug: p.slug as string,
      sourceId,
      confidence: p.confidence as number | undefined,
      canonical: p.canonical as boolean | undefined,
      establishedBy: 'manual',
    }).catch(error => { throw identityPageMissing(error, 'entity_identity_link'); });
    return { linked: true, member };
  },
};

const entity_identity_unlink: Operation = {
  name: 'entity_identity_unlink',
  idempotent: false,
  outputRedaction: 'no_stored_text',
  description: 'Remove a page from a cross-source entity identity group (v1 manual-only).',
  params: {
    entity_id: { type: 'string', required: true, description: 'Identity handle the member currently belongs to.' },
    slug: { type: 'string', required: true, description: 'Slug of the member page to unlink.' },
    source_id: { type: 'string', description: "Source the member page lives in. Defaults to the routed source ('default')." },
  },
  mutating: true,
  scope: 'write',
  localOnly: true,
  cliHints: { name: 'entity-identity-unlink', positional: ['entity_id', 'slug'] },
  handler: async (ctx, p) => {
    const sourceId = resolveWriteSourceId(ctx, p, 'entity_identity_unlink');
    const entityId = entityIdParam(ctx, p.entity_id, 'entity_identity_unlink');
    if (ctx.dryRun) {
      return { dry_run: true, action: 'entity_identity_unlink', entity_id: p.entity_id, slug: p.slug, source_id: sourceId };
    }
    await refuseDedupeMember(ctx, p.slug as string, sourceId, 'entity_identity_unlink');
    const removed = await unlinkEntityIdentity(ctx.engine, {
      entityId,
      slug: p.slug as string,
      sourceId,
    });
    return { unlinked: removed, entity_id: p.entity_id, slug: p.slug, source_id: sourceId };
  },
};

const entity_identity_list: Operation = {
  name: 'entity_identity_list',
  mutating: false,
  idempotent: true,
  outputRedaction: 'no_stored_text',
  description:
    'List cross-source entity identity groups and their member pages. Filter by entity_id or by a member slug. ' +
    'Federated callers only see members in sources their grant covers.',
  params: {
    entity_id: { type: 'string', description: 'Restrict to one identity group.' },
    slug: { type: 'string', description: 'Restrict to the group(s) containing a page with this slug.' },
  },
  scope: 'read',
  cliHints: { name: 'entity-identity-list' },
  handler: async (ctx, p) => {
    const members = await listEntityIdentities(ctx.engine, {
      entityId: p.entity_id === undefined || p.entity_id === '' ? undefined : entityIdParam(ctx, p.entity_id, 'entity_identity_list'),
      slug: p.slug as string | undefined,
      allowedSources: identityReadScope(ctx),
      excludePrivate: (await readPolicyOpts(ctx)).excludePrivate,
    });
    // Group for readability: one object per entity_id.
    const groups = new Map<string, typeof members>();
    for (const m of members) {
      const g = groups.get(m.entity_id) ?? [];
      g.push(m);
      groups.set(m.entity_id, g);
    }
    return {
      identities: [...groups.entries()].map(([entity_id, ms]) => ({
        entity_id,
        canonical: ms.find(m => m.canonical) ?? null,
        members: ms,
      })),
    };
  },
};

export const entityIdentityOperations: Operation[] = [
  entity_identity_link,
  entity_identity_unlink,
  entity_identity_list,
];
