/**
 * gskills G8: `known_names` (CLI `gbrain known-names`): every name the brain
 * knows a person by (page title, frontmatter aliases, declared aliases, X
 * handles), for a caller that must keep those names out of text it is about to
 * publish. The caller compares on its own machine; the brain keeps no copy,
 * writes no file and never logs a name (the request log records the call, never its result).
 *
 * The list is exactly what the same caller could read page by page: live
 * person-like pages (or the `types` asked for) in the sources it may read,
 * under its read policy when untrusted, minus pages a purge holds for
 * re-derivation. Retired pages contribute former names (`former: true`).
 *
 * Contract (docs/guides/known-names.md): every reply carries `schema`,
 * `brain_scope` (the cache key: brain identity, caller partition, source scope,
 * types) and `digest` (sha256 over the canonical serialization of the whole
 * list). `if_digest` + `brain_scope` matching answers `unchanged`. Pages are
 * cut by encoded size; `next_cursor` is opaque (scope, digest, ordinal) and a
 * list that changed between pages refuses `known_names_changed`. Anything that
 * would make an empty or partial list look clean refuses instead.
 */
import { createHash } from 'node:crypto';
import type { Operation, OperationContext } from './contract.ts';
import { opError } from './contract.ts';
import { invalidParam, readFix } from './op-fix.ts';
import { assertExplicitSourceLive, federatedSearchScope, parseSourceIdParam, readPolicyOpts } from './context.ts';
import { ALL_SOURCES } from '../source-id.ts';
import { hasScope } from '../scope.ts';
import { appliesRemoteReadPolicy, currentCallerAccess } from '../search/private-visibility.ts';
import { frontmatterHandle } from '../by-mention.ts';
import type { KnownNamesRow } from '../engine-sql/known-names.ts';
import { encodedFrameBytes, resultByteCap } from '../egress-budget.ts';
import { resolveReadEligibility } from '../eligibility/policy.ts';
import { assertUnscopedReadReachesPages } from '../sources-not-readable.ts';

export const KNOWN_NAMES_SCHEMA = 'gbrain.known_names.v1';
export const KNOWN_NAMES_SCOPE = 'known_names';
/** In get_brain_identity.capabilities when the server has this op (a hidden tool and a missing one answer the same unknown_tool). */
export const KNOWN_NAMES_CAPABILITY = 'known_names_v1';
export const KNOWN_NAMES_MAX_TYPES = 20;
/** The trusted local CLI has no transport cap; its pages stay well under the persistence IPC frame (32 MiB). */
export const KNOWN_NAMES_LOCAL_PAGE_BYTES = 8 * 1024 * 1024;
/** Share of a transport's result cap one page may use: the envelope, notices and _meta take the rest. */
const REMOTE_PAGE_SHARE = 0.75;
const TYPE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,63}$/;
const HEX64 = /^[0-9a-f]{64}$/;

export type KnownNameKind = 'title' | 'alias' | 'handle';
const KIND_ORDER: Record<KnownNameKind, number> = { title: 0, alias: 1, handle: 2 };

export interface KnownName { text: string; kind: KnownNameKind; single_token: boolean }
export interface KnownPerson { slug: string; source_id: string; former?: true; names: KnownName[] }

/** Code-point order, independent of SQL collation and of UTF-16 surrogate order. */
export function codePointCompare(a: string, b: string): number {
  const x = [...a]; const y = [...b];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = x[i]!.codePointAt(0)! - y[i]!.codePointAt(0)!;
    if (d !== 0) return d;
  }
  return x.length - y.length;
}

/** NFKC, whitespace collapsed and trimmed: the text a name is returned as. */
function displayText(raw: string): string {
  return raw.normalize('NFKC').replace(/\s+/g, ' ').trim();
}

function decoded(value: unknown): unknown {
  if (typeof value !== 'string' || !/^[[{"]/.test(value)) return value;
  try { return JSON.parse(value) as unknown; } catch { return value; }
}

function strings(value: unknown): string[] {
  const v = decoded(value);
  return (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]).filter((s): s is string => typeof s === 'string');
}

const canonicalOrder = (a: KnownName, b: KnownName) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || codePointCompare(a.text, b.text);

/**
 * One page's names in canonical order (kind, then code point), deduplicated by case-folded text. The spelling that
 * stays is the first in canonical order, so the same records give the same names whatever order the rows came in.
 */
export function personNames(row: Pick<KnownNamesRow, 'title' | 'fm_aliases' | 'aliases' | 'handles'>): KnownName[] {
  const all: KnownName[] = [];
  const add = (raw: string | null | undefined, kind: KnownNameKind) => {
    const text = displayText(raw ?? '');
    if (text) all.push({ text, kind, single_token: !/\s/.test(text) });
  };
  add(row.title, 'title');
  for (const a of strings(row.fm_aliases)) add(a, 'alias');
  for (const a of strings(row.aliases)) add(a, 'alias');
  for (const h of strings(row.handles)) { const handle = frontmatterHandle(h); if (handle) add(`@${handle}`, 'handle'); }
  const seen = new Set<string>();
  return all.sort(canonicalOrder).filter(n => !seen.has(n.text.toLowerCase()) && seen.add(n.text.toLowerCase()) !== undefined);
}

/** The people in canonical order (source_id, then slug, by code point); a page with no name is left out. */
export function canonicalPeople(rows: readonly KnownNamesRow[]): KnownPerson[] {
  return rows
    .map(r => ({ slug: r.slug, source_id: r.source_id, ...(r.retired === true ? { former: true as const } : {}), names: personNames(r) }))
    .filter(p => p.names.length > 0)
    .sort((a, b) => codePointCompare(a.source_id, b.source_id) || codePointCompare(a.slug, b.slug));
}

/** Schema v1 serialization: one JSON line per person, hashed with the scope it was read under. */
export function knownNamesDigest(brainScope: string, people: readonly KnownPerson[]): string {
  const hash = createHash('sha256').update(`${KNOWN_NAMES_SCHEMA}\n${brainScope}\n`);
  for (const p of people) hash.update(JSON.stringify([p.source_id, p.slug, p.former ? 1 : 0, p.names.map(n => [n.kind, n.text])]) + '\n');
  return hash.digest('hex');
}

interface CursorState { s: string; d: string; o: number }

function encodeCursor(state: CursorState): string {
  return Buffer.from(JSON.stringify({ v: 1, ...state })).toString('base64url');
}

function decodeCursor(raw: string): CursorState | null {
  try {
    const bytes = Buffer.from(raw, 'base64url');
    if (bytes.length === 0 || bytes.toString('base64url') !== raw) return null;
    const v = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>;
    if (v.v !== 1 || typeof v.s !== 'string' || typeof v.d !== 'string' || !Number.isSafeInteger(v.o) || (v.o as number) < 1) return null;
    if (!HEX64.test(v.s) || !HEX64.test(v.d)) return null;
    return { s: v.s, d: v.d, o: v.o as number };
  } catch { return null; }
}

function unavailable(reason: string, message: string, why: string): Error {
  return opError('known_names_unavailable', message,
    'Treat the brain as unable to check names right now: do not publish on the strength of this answer.',
    { reason, why, fix: readFix('Read-only: shows the brain, engine and schema pack this connection reads.', { argv: ['gbrain', 'doctor', '--json'], mcp: { tool: 'get_brain_identity', arguments: {} } }) });
}

/** A self-registered (dynamic client registration) OAuth client: a third-party app, never the owner's own credential. */
async function selfRegisteredClient(ctx: OperationContext): Promise<boolean> {
  if (ctx.auth?.principal?.kind !== 'oauth_client') return false;
  const row = await ctx.engine.readOauthClient(ctx.auth.clientId);
  return row === null || row.registered_via === 'dcr';
}

/**
 * Who may pull the list in bulk, and the cache partition it is read under. The trusted local CLI and the brain owner
 * may. On a brain that serves one person (no member restriction) every credential the owner minted from the CLI or
 * registered as an operator is the owner's own, so it may too; a self-registered third-party app may not. Everything
 * else needs the known_names scope (or admin), which only an operator grants.
 */
async function assertMayRead(ctx: OperationContext): Promise<string> {
  if (!appliesRemoteReadPolicy(ctx.remote)) return 'local';
  const access = currentCallerAccess();
  const unbound = access.identity.length === 0 && access.audience === null && access.audienceIdentities.length === 0;
  const partition = access.owner ? 'owner' : unbound ? 'unbound' : `member:${[...access.identity].sort().join(',')}`;
  if (ctx.remote === false) return partition;
  const scopes = ctx.auth?.scopes ?? [];
  if (access.owner || hasScope(scopes, KNOWN_NAMES_SCOPE)) return partition;
  if (unbound && !access.restricted && !await selfRegisteredClient(ctx)) return partition;
  throw opError('known_names_not_granted',
    'Listing every person name the brain knows needs the brain owner\'s own connection or the known_names scope, and this connection has neither.',
    'Ask the brain owner to grant this connection the known_names scope; until then treat names as unchecked and do not publish.',
    {
      why: 'A member-bound credential could otherwise pull every readable person name in bulk; the owner grants that to the connections that need it.',
      fix: { argv: ['gbrain', 'auth', 'rescope', ...(ctx.auth?.principal?.kind === 'oauth_client' ? ['--client', ctx.auth.clientId] : ['--token', '<token name>']), '--scopes', [...new Set([...scopes, KNOWN_NAMES_SCOPE])].join(',')],
        consent: [], actor: 'user', requires_exclusive: false, ask_user: true,
        why: 'Run on the brain host by its owner: keeps this connection\'s scopes and adds known_names. An operation snapshot on the grant is unchanged.' },
    });
}

function parseTypes(ctx: OperationContext, raw: unknown): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  const list = typeof raw === 'string' ? raw.split(',').map(t => t.trim()).filter(Boolean) : raw;
  const ok = Array.isArray(list) && list.length >= 1 && list.length <= KNOWN_NAMES_MAX_TYPES && list.every(t => typeof t === 'string' && TYPE_NAME.test(t));
  if (!ok) throw invalidParam(ctx, 'known_names', 'types', `known_names: types must be a list of 1-${KNOWN_NAMES_MAX_TYPES} page type names`, { example: ['person', 'company'] });
  return [...new Set(list as string[])].sort(codePointCompare);
}

const known_names: Operation = {
  name: 'known_names',
  mutating: false,
  idempotent: true,
  outputRedaction: 'retrieval',
  scope: 'read',
  description: 'Every name the brain knows a person by (title, aliases, X handles) on the pages this caller may read, with a digest for caching, '
    + 'so a skill or document can be checked for private names on the caller\'s own machine before it is shared. '
    + 'Pass if_digest and brain_scope from the last complete read to get unchanged instead of the list. An error means the names could not be checked.',
  params: {
    source_id: { type: 'string', description: "One source; default every source this caller may read ('__all__')." },
    types: { type: 'array', minItems: 1, items: { type: 'string' }, description: "Page types; default the schema pack's person-like types, e.g. ['person','company']." },
    if_digest: { type: 'string', description: 'digest of the last complete read; with a matching brain_scope the reply is unchanged.' },
    brain_scope: { type: 'string', description: 'brain_scope of the last complete read.' },
    cursor: { type: 'string', description: 'next_cursor of the previous page.' },
  },
  handler: async (ctx, p) => {
    // First engine call: an engine without raw SQL (Rust) refuses engine_capability_missing here, before anything else reads.
    const brainId = await ctx.engine.readPersistenceBrainId();
    const partition = await assertMayRead(ctx);
    const types = parseTypes(ctx, p.types);
    const ifDigest = p.if_digest === undefined || p.if_digest === null ? undefined : String(p.if_digest);
    const askedScope = p.brain_scope === undefined || p.brain_scope === null ? undefined : String(p.brain_scope);
    const cursor = p.cursor === undefined || p.cursor === null ? undefined : decodeCursor(String(p.cursor));
    if (p.cursor !== undefined && p.cursor !== null && !cursor) throw invalidParam(ctx, 'known_names', 'cursor', 'known_names: cursor is not a next_cursor this op returned', { example: 'eyJ2IjoxLCJzIjoi...' });

    if (!brainId) throw unavailable('identity_unavailable', 'This brain has no stored identity, so a names list could not be bound to it.', 'A list that is not bound to one brain could be mistaken for another brain\'s list.');

    const sourceIdParam = parseSourceIdParam(p.source_id, 'known_names', { allowAll: true }) ?? ALL_SOURCES;
    const requested = federatedSearchScope(ctx, sourceIdParam);
    // The trusted local CLI's "every source" is the whole brain, except through a resident owner whose registration
    // names its sources: there it stays inside that grant.
    const granted = ctx.auth?.allowedSources;
    // A remote default read with no deliberate source grant (a local stdio connection, a legacy token) covers only the
    // sources it may read by default; a pin adds the sources its binding admits for explicit reads.
    const ambient = appliesRemoteReadPolicy(ctx.remote) && sourceIdParam === ALL_SOURCES && granted === undefined && (ctx.auth === undefined || ctx.auth.hasSourceGrant === false);
    const binding = ambient ? ctx.explicitReadBinding : undefined;
    const scope = binding ? { sourceIds: [...new Set([binding.sourceId, ...binding.sourceIds])].sort(codePointCompare) }
      : requested.sourceId === undefined && requested.sourceIds === undefined && granted !== undefined && granted.length > 0 ? { sourceIds: granted } : requested;
    await assertExplicitSourceLive(ctx, p.source_id === undefined ? undefined : sourceIdParam);
    const hidden = new Set(appliesRemoteReadPolicy(ctx.remote) ? (currentCallerAccess().hiddenSources ?? []) : []);
    const sourceIds = scope.sourceIds ?? (scope.sourceId !== undefined
      ? [scope.sourceId]
      : (await ctx.engine.listAllSources()).map(r => r.id).filter(id => !hidden.has(id)).sort(codePointCompare));
    const scopeKey = scope.sourceIds ? [...scope.sourceIds].sort(codePointCompare) : scope.sourceId !== undefined ? [scope.sourceId] : ['*'];
    const eligibility = await resolveReadEligibility(ctx);
    const policy = { ...(!appliesRemoteReadPolicy(ctx.remote) ? {} : await readPolicyOpts(ctx, scope)),
      ...(eligibility.floor ? { minTrust: eligibility.floor } : {}), ...(eligibility.suppressFlagged ? { suppressFlagged: true } : {}) };
    // A source outside that default read that holds pages this caller could read might hold anyone, so the read refuses
    // rather than answer for part of the brain. Pages the caller cannot read never count, so the refusal reveals nothing hidden.
    if (ambient) {
      const reached = new Set(sourceIds);
      const untrusted = { excludePrivate: policy.excludePrivate, minTrust: policy.minTrust, suppressFlagged: policy.suppressFlagged };
      if ((await ctx.engine.countPagesBy({ untrusted })).bySourceType.some(r => r.pages > 0 && !reached.has(r.source_id) && !hidden.has(r.source_id))) {
        throw unavailable('source_bound', binding
          ? `This connection is bound to source ${binding.sourceId} (${binding.via}) and cannot read every source that holds pages, so the list would cover part of the brain.`
          : 'This connection reads only its default and federated sources by default and cannot read every source that holds pages, so the list would cover part of the brain.',
          'A person in a source this connection cannot read would be missing from a list that reads as complete.');
      }
    }

    // `person` (the default) means each source's person-like types from its schema pack; any other type is taken as named.
    const extra = (types ?? []).filter(t => t !== 'person');
    let filter: { types: string[]; per_source: Array<{ source_id: string; types: string[] }> } = { types: extra, per_source: [] };
    if ((!types || types.includes('person')) && sourceIds.length) {
      const { resolvePersonTypes } = await import('../schema-pack/entity-types.ts');
      const resolution = await resolvePersonTypes(ctx.engine, sourceIds);
      if (resolution.status !== 'resolved') throw unavailable('pack_unavailable', 'The schema pack of a source in scope did not load, so which pages are people is unknown.', 'An unknown person type would read as nobody, an empty list that looks clean.');
      const withExtra = (list: string[]) => [...new Set([...list, ...extra])].sort(codePointCompare);
      filter = { types: withExtra(resolution.filter.types), per_source: resolution.filter.per_source.map(ps => ({ source_id: ps.source_id, types: withExtra(ps.types) })) };
    }
    const brainScope = createHash('sha256').update(JSON.stringify([KNOWN_NAMES_SCHEMA, brainId, partition, scopeKey, types ?? 'person'])).digest('hex');

    const rows = sourceIds.length ? await ctx.engine.listKnownNames({ sourceIds, types: filter, policy }) : [];
    const people = canonicalPeople(rows);
    // An unscoped remote connection whose readable sources hold nothing while other sources hold pages gets the
    // existing sources_not_readable refusal, never an empty list that reads as "no one to hide".
    if (people.length === 0 && ctx.remote !== false) await assertUnscopedReadReachesPages('known_names', p, ctx);
    const digest = knownNamesDigest(brainScope, people);
    const head = { schema: KNOWN_NAMES_SCHEMA, brain_scope: brainScope, digest, total_people: people.length };

    if (cursor && (cursor.s !== brainScope || cursor.d !== digest)) {
      throw opError('known_names_changed', 'The names list changed (or the scope did) since the first page was read, so the pages would not fit together.',
        'Start again without cursor and discard the pages read so far.', { retryable: true });
    }
    if (cursor && cursor.o >= people.length) {
      throw invalidParam(ctx, 'known_names', 'cursor', 'known_names: cursor points past the end of this names list', { example: 'eyJ2IjoxLCJzIjoi...' });
    }
    if (!cursor && ifDigest !== undefined && askedScope === brainScope && ifDigest === digest) {
      return { ...head, complete: true, unchanged: true, next_cursor: null };
    }

    const start = cursor ? cursor.o : 0;
    // Sized as the reply travels: the result is JSON text inside a JSON-RPC frame, so each person costs its doubly encoded bytes.
    const cap = ctx.remote === false ? KNOWN_NAMES_LOCAL_PAGE_BYTES : Math.floor(await resultByteCap({ remote: true, transport: ctx.transport, engine: ctx.engine, config: ctx.config }) * REMOTE_PAGE_SHARE);
    const page: KnownPerson[] = [];
    let bytes = encodedFrameBytes({ content: [{ type: 'text', text: JSON.stringify({ ...head, complete: false, next_cursor: encodeCursor({ s: brainScope, d: digest, o: people.length }), people: [] }) }] });
    for (let i = start; i < people.length; i++) {
      const size = Buffer.byteLength(JSON.stringify(JSON.stringify(people[i]))) + 1;
      if (bytes + size > cap) {
        if (page.length > 0) break;
        throw unavailable('person_too_large', 'One person carries more names than fit in a reply on this connection.', 'Returning part of a person\'s names would read as a complete list.');
      }
      page.push(people[i]!);
      bytes += size;
    }
    const end = start + page.length;
    const complete = end >= people.length;
    return { ...head, complete, next_cursor: complete ? null : encodeCursor({ s: brainScope, d: digest, o: end }), people: page };
  },
  cliHints: { name: 'known-names' },
};

export const knownNamesOperations: Operation[] = [known_names];
