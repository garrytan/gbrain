/**
 * The brain server's scope for a remote caller's member call whose privacy, sources or row locks come from arguments the
 * client chose (lane L3, slices h0, g0, g1, g2, g3 and g4; coordinator rulings EMBER-L3-a1-hand, EMBER-L3-a1-guards, EMBER-L3-noclaim and
 * EMBER-L3-served-findings). The server does not
 * trust those arguments. Before the member runs, it sets them from the call's frame:
 *  - every member's page privacy flag (`excludePrivate`) is the remote page privacy flag: true when the client sent
 *    true, else the brain's remote read policy for this caller (`resolveExcludePrivatePages(engine, true)`, under the
 *    caller access record the served session set, resolved once per call). A call is never looser than that policy or
 *    than the client's own flag, and on a brain whose operator relaxed privacy for remote reads it reads as in process;
 *    an inbound-link read counts only links whose origin page is in the target's source (`originSameSource`), and a
 *    target the caller may not read answers nothing;
 *    a fact read's `worldOnly` is what an in-process remote caller sends (`worldOnlyFacts(true)`), and its `remote` is
 *    true; a purge-withdrawal read is world-only unless the caller may read private facts; a brief read sent with no page policy (`none`) is served the caller's (`caller`);
 *  - the sources are the argument ∩ the source grant of the call's member claim (member-claim.ts), the grant read as in
 *    process (ops/context.ts sourceScopeOpts): a non-empty allowlist is the grant, else the claim's scalar source is,
 *    except that a listed empty allowlist grants no source (in process, an empty grant also names no source and refuses). The
 *    grant never replaces a source the caller named: a scalar source, a list entry, a ref or a target outside the grant
 *    is left out, an empty source list stays empty, and only a list left out (or null) is the grant. A page id the
 *    caller may not read (its source outside the grant, or the page hidden from the caller:
 *    persistence/page-visibility.ts remotePageAccess) is dropped, as is a relationship-note subject the caller may not
 *    read;
 *  - the closed answer: a call with no member claim names no grant (a remote operation on the client sends its caller's
 *    claim, on the served wire and on the owner socket alike: operation-load.ts, member-claim.ts memberClaimOf), and a
 *    call whose argument ∩ grant is empty, or that has no ref or id left, reads nothing. It gets the answer of a scope
 *    with no readable source, which never says a page exists or is readable: no rows, no page, a zero count, every
 *    probe false, the empty watermark, every slug named private-only, "nothing readable" (true) from the unscoped-read
 *    probe and "hidden" from the hidden-page probe; a read of a principal, the write visibility probe and the owner-only
 *    source config are refused instead. A member never runs with an empty source list, which some members read as
 *    every source. The one exception is the link-target list of a record read (`referrerSources`), which both stores
 *    read as "no source": its readable pages still answer their status.
 * Group B (slice g1) adds: a source list left out (or null) is the grant; a reflex read's page policy is `caller` unless
 * the client sent `floor`; the notifier rows hide the owner's pid and trace path and show a fixed host id; a scope source
 * config answers only its scope mark, and its locked forms are refused; the pinned questions are refused while the brain
 * hides private pages from remote callers (as in process); the belief coverage events of a source outside the grant
 * are none; the fact cache watermark of a source outside the grant is the empty watermark. The guest ref pages
 * (coordinator rulings EMBER-L3:0912-PST red 2 and EMBER-L3-g1-cap:1313-PST note 3c) read under the caller's remote read
 * policy and the grant, with the caller's own page check on each row.
 * The typed reads of the remote write path (coordinator rulings EMBER-L3-a1-hazards:1722-PST and
 * EMBER-L3-g1-split:1727-PST) name a source or a principal: a source read (worktree binding, admission source,
 * membership) answers null for a source outside the grant, the shared skill pack roots keep only granted sources, the
 * owner-only source config refuses a source outside the grant (access/owner-only.ts sourceIsOwnerOnly reads a refusal
 * as owner-only, so it fails closed) and answers only the owner-only mark, and a principal read (a token or OAuth
 * client grant, a writer slug fence, write requests) refuses any principal but the caller's own: a remote credential
 * (an OAuth client or a legacy token) whose id is the claim's client id.
 * Slice g2 adds the six typed reads that were pending rows: the identity and name-variant candidates read in granted
 * sources under the caller's page policy; a backlinks target's sources are the granted ones whose page the caller may
 * read; a version's writer is never answered (no member maps a version id to its page), so the caller quotes every remote
 * `replaced_because`; a private-only slug read also names each slug with no page row in a granted source; and a write
 * visibility probe refuses a source outside the grant and answers its two brain-wide bits as true.
 * Slice g3 adds the sixteen reads of group D , which answer by a slug, a prefix, a title or a page list the client named:
 * a read of a source outside the grant answers nothing, and every other answers only pages the caller may read (the
 * page check of the grant's sources, as get_page does). Six of them take the caller's page policy inside the read, so
 * the policy applies before their ranking and their limit and in the one snapshot that reads the page: the prefix
 * candidates (whose `connection_count` also counts a link only when its other page is live, in a granted source and
 * readable), the prefix titles (limit 3), the seed titles (limit 2), the entity anchored pages (limit 10; an entity the
 * caller may not read answers as a missing one), the page title and the page reference date. These run under `caller`
 * whatever the client sent, as does `readPrefixDirs`; `listNameVariantCandidates` is answered by the caller-scoped
 * `listVisibleNameVariantCandidates` under the page policy of the call. The two limited slug reads
 * (`findExactBasenameCandidates`, `readLiveSlugs`) check their slugs first (`slugProbe`) and take at most 64 slugs of at
 * most 4096 bytes. The title, alias, identity and text-mention list reads (`listLivePageTitles`, `listPageAliasNames`,
 * `readPageAliasRows`, `readTextMentionPages`, `readEntityIdentityIdsForPages`) have no limit, so they drop the rows
 * of unreadable pages after the read and no hidden row displaces a readable one. The identity read also sends no stored group id (`groupIdsOfTheAnswer`): the id of an
 * automatic group hashes every member, so each remote row carries an id of the answer's own.
 * Slice g4 adds the three reads of group F that name a member, a credential or a write request (remote-identity-scope.ts,
 * joined to this table): the folder access read takes its readers from the caller's bound identity and sends the rules and
 * coverage of granted sources only, the member directory read answers one member by id (the caller's own row, or a member
 * a page the caller may read names, without the email), and the write attribution names answer only a request of a page
 * the caller may read and the principals of those requests and the caller's own credential; any other id refuses the call.
 * Part 2 of slice g4 adds group C, the reads that name the hits of a search (remote-hit-scope.ts: the held-hit read keeps the page
 * ids of readable pages and sends no type or title word, the segment region read keeps the hits whose page is readable; three more
 * reads join the page-id guard of remote-member-policy.ts), and group E, the reads of the fact pool (remote-pool-scope.ts: the
 * pool scope is set by the server, the typed claim read answers by its output; `listFactHoldingRefs` and `listFactSourcePages`
 * join the fact-id guard of remote-fact-guard.ts, whose readable-fact check is remote-fact-readable.ts).
 * A review of part 2 found four more allowlisted fact readers that no row listed and no guard named (`listPooledFactRows`,
 * `listSlotRows`, `listFactsForRelevance`, `matchSavedFacts`); remote-pool-scope.ts sets their pool scope as for the others.
 * Every list of a remote call is bounded before a scope reads for it (`boundedClientLists`): at most 16384 distinct entries, no
 * string in a list over 4096 bytes and 16 MiB of strings in all; a prefix read takes at most 64 patterns and the seed read at most 64 types.
 * A belief history read is judged by the store in the read itself (by the rule the caller's own reader applies, belief/history.ts
 * remoteVisibleBeliefRows: page and link events only), before the limit and the cursor: no row, id, stub or marker of a
 * hidden event crosses, and a slug, subject key, key list or time window that names only hidden events answers exactly like a
 * missing one. What stays disclosed: the gaps in the ids of the readable rows, and the time the read takes. A soft-deleted page answers `[]`.
 * Two losses fail closed: on a brain whose operator relaxed privacy for remote reads, the six natively filtered reads,
 * `readPrefixDirs` and the take rows of a caller whose takes allow-list is wider than `world` answer less than get_page
 * does; and a connection count under a policy needs the other page of a link to be live.
 * The snapshot residual (accepted): a member that checks first and reads after (`findExactBasenameCandidates`,
 * `readLiveSlugs`, the belief history slug check) and the unlimited reads filtered after the read answer a page as the
 * check saw it, when its readers change between the check and the read.
 * `readPageHiddenFromCaller` and `readAnyPageHiddenFromCaller` keep the policy part the client chose (`read` or `access`; anything else is `read`): both
 * run under the caller's access record, and the in-process subagent path sends `access`. For a source outside the grant
 * it answers true (hidden) without a read. Within the grant it still tells its caller whether a page it may not read
 * exists, as it does in process.
 * A local caller's call runs unchanged. remote-member-policy.ts routes the members of ARG_SCOPES here on both served
 * call paths (a call frame and a call in a transaction the caller holds).
 */
import { currentMemberClaim } from '../../member-claim.ts';
import { callerIsOwner, isPrivatePageForCaller, resolveExcludePrivatePages, worldOnlyFacts } from '../../search/private-visibility.ts';
import { phrasePattern } from '../../search/exact-scan.ts';
import { isScopeSourceConfig } from '../../sources-load.ts';
import { isOwnerOnlySourceConfig, OWNER_ONLY_FLAG } from '../../access/owner-only.ts';
import { opError } from '../../ops/contract.ts';
import { throwIfRequestAborted } from '../../request-signal.ts';
import { remoteVisibleBeliefRows, type RemoteBeliefRowFields } from '../../belief/history.ts';
import { heldRowsForCaller } from '../../eligibility/fence-overlay.ts';
import { sanitizeRemoteBody } from '../../remote-body.ts';
import { overlayCanonicalBodiesTyped } from '../../page-state/snapshot.ts';
import type { BrainEngine } from '../../engine.ts';
import { hitScopes } from './remote-hit-scope.ts';
import { identityScopes } from './remote-identity-scope.ts';
import { poolScopes } from './remote-pool-scope.ts';

type Member = (...args: unknown[]) => Promise<unknown>;
type Raw = Record<string, unknown>;
export type Grant = ReadonlySet<string>;

/**
 * A scope's verdict: the arguments the member runs with (and, when the scope changed the positions an answer row names,
 * how a row maps back onto the client's arguments; when the caller's own row check applies after the read, which rows
 * it keeps), or the answer given without a read.
 */
type Verdict = { args: unknown[]; mapRow?: (row: Raw) => Raw; keep?: (row: Raw) => boolean; mapAnswer?: (answer: unknown) => unknown } | { empty: unknown };
/**
 * The route a call came by: `served` (the served wire, the default) or `socket` (the owner socket, which only processes
 * of the brain host's own user reach).
 */
export type CallRoute = 'served' | 'socket';
/**
 * What the server knows of one remote call besides its arguments: the route it came by, and the brain's remote read
 * policy for the caller (`floor`: true when the caller may not read private pages; resolveExcludePrivatePages).
 */
type Call = { route: CallRoute | undefined; floor: boolean };
/** One member's scope for a remote caller with source grant `grant`, for the call `call`. */
export type ArgScope = (engine: BrainEngine, grant: Grant, args: unknown[], call: Call) => Promise<Verdict> | Verdict;
/** The helpers the scopes of remote-identity-scope.ts, remote-hit-scope.ts and remote-pool-scope.ts share with this table (those modules import only this file's types). */
export interface ScopeKit {
  obj: (given: unknown) => Raw;
  strings: (given: unknown) => string[];
  stringList: (member: string, what: string, given: unknown, noun: string, most?: number) => string[];
  refusedForm: (member: string, what: string, reason: string, why: string) => Error;
  readableRefKeys: (engine: BrainEngine, grant: Grant, refs: readonly { source_id: string; slug: string }[]) => Promise<Set<string>>;
  /** The page ids among a list of ids that name a page the caller may read in a granted source. */
  readableIds: (engine: BrainEngine, grant: Grant, given: unknown) => Promise<Set<number>>;
  /** The remote page privacy flag for a client's `excludePrivate` (hidePrivate). */
  hidePrivate: (given: unknown, floor: boolean) => boolean;
  /** Remove fence content a remote caller cannot receive from raw member rows. */
  projectRemoteTextRows: (engine: BrainEngine, rows: unknown) => Promise<unknown>;
  run: (...args: unknown[]) => Verdict;
  empty: (answer: unknown) => Verdict;
}

/** The source grant of the current claim: its allowlist (an empty one grants no source), else its scalar source; null with no claim. */
export function grantedSources(): Grant | null {
  const claim = currentMemberClaim();
  if (!claim) return null;
  const allowed = claim.allowedSources;
  return new Set(allowed ?? [claim.sourceId]);
}

/**
 * The sources whose core pages a remote caller reads: the claim's grant, plus the default source for a claim with no
 * allowlist (the default core block a bound caller reads in process: core-memory.ts sessionCoreSources). Empty with no
 * claim.
 */
export function coreGrant(): Grant {
  const grant = grantedSources();
  if (!grant) return new Set();
  return currentMemberClaim()?.allowedSources !== null ? grant : new Set([...grant, 'default']);
}

/**
 * The page refs (each with its page id) a remote caller may name by page id: those in the claim's grant, and a page of
 * the default source outside it only when it is a core page (`always_load`, the pages its core block lists:
 * coreGrant). Only the named pages are read for that check, never the whole core set. Every other page, and every page
 * for a call with no claim, is left out; the caller's page check still applies to each page kept.
 */
export async function pageIdRefsInGrant<R extends Ref & { id: number | string }>(engine: BrainEngine, refs: readonly R[]): Promise<R[]> {
  const grant = grantedSources() ?? new Set<string>();
  const extra = new Set([...coreGrant()].filter(id => !grant.has(id)));
  const asked = refs.filter(r => extra.has(r.source_id)).map(r => Number(r.id));
  const core = new Set(asked.length === 0 ? [] : await engine.filterPageIdsByFrontmatter(asked, { always_load: [true] }));
  return refs.filter(r => grant.has(r.source_id) || (extra.has(r.source_id) && core.has(Number(r.id))));
}

/** A plain record (what a decoded frame holds for an object). A view over bytes, a list, a map and an instance of another class are not. */
const isPlainRecord = (given: unknown): given is Raw => {
  if (typeof given !== 'object' || given === null || Array.isArray(given)) return false;
  const proto = Object.getPrototypeOf(given);
  return proto === Object.prototype || proto === null;
};
/** A copy of a plain record, else an empty one: a spread of anything else would enumerate it (a view over bytes: one property for each byte). */
const obj = (given: unknown): Raw => (isPlainRecord(given) ? { ...given } : {});
const strings = (given: unknown): string[] => (Array.isArray(given) ? given.filter((x): x is string => typeof x === 'string') : []);

/**
 * Typed store members return raw page columns for in-process composition. A served member boundary must use the same
 * fence projection as a remote page read before those columns cross the process boundary: the page's withdrawal ledger
 * overlaid first (as getPage overlays it: page-state/snapshot.ts overlayCanonicalBodiesTyped, with the ledger rows and
 * the subject-`*` purge marker of the page's snapshot), then the rows held from the caller and every non-world row
 * left out (sanitizeRemoteBody less heldRowsForCaller). The store keeps a withdrawn or purged fence row in the stored
 * Markdown, so without the overlay its text would cross. A row of a page with no snapshot left (gone since the read)
 * crosses with its text fields empty.
 */
export async function projectRemoteTextRows(engine: BrainEngine, rows: unknown): Promise<unknown> {
  if (!Array.isArray(rows)) return rows;
  return Promise.all(rows.map(async row => {
    if (!isPlainRecord(row) || typeof row.source_id !== 'string' || typeof row.slug !== 'string') return row;
    const compiled = typeof row.compiled_truth === 'string' ? row.compiled_truth : undefined;
    const timeline = typeof row.timeline === 'string' ? row.timeline : undefined;
    if (compiled === undefined && timeline === undefined) return row;
    const overlaid = await withdrawalOverlaid(engine, row.source_id, row.slug, compiled ?? '', timeline ?? '');
    if (overlaid === null) {
      return { ...row, ...(compiled === undefined ? {} : { compiled_truth: '' }), ...(timeline === undefined ? {} : { timeline: '' }) };
    }
    const omitRows = await heldRowsForCaller(engine, true, {
      sourceId: row.source_id,
      slug: row.slug,
      compiled_truth: overlaid.compiled_truth,
      timeline: timeline === undefined ? undefined : overlaid.timeline,
    });
    return {
      ...row,
      ...(compiled === undefined ? {} : { compiled_truth: sanitizeRemoteBody(overlaid.compiled_truth, { omitRows }) }),
      ...(timeline === undefined ? {} : { timeline: sanitizeRemoteBody(overlaid.timeline, { omitRows }) }),
    };
  }));
}

/**
 * One page's text with its withdrawal ledger overlaid, or null when the page has no snapshot. Text with no facts fence
 * has nothing to overlay and costs no read. Soft-deleted pages keep their ledger, so their snapshot is read too.
 */
async function withdrawalOverlaid(engine: BrainEngine, sourceId: string, slug: string, compiled: string, timeline: string):
  Promise<{ compiled_truth: string; timeline: string } | null> {
  if (!compiled.includes('gbrain:facts:begin') && !timeline.includes('gbrain:facts:begin')) return { compiled_truth: compiled, timeline };
  const snapshot = await engine.readPageSnapshot(slug, { sourceId, includeDeleted: true });
  if (!snapshot) return null;
  return overlayCanonicalBodiesTyped(engine, compiled, timeline, snapshot.withdrawals, { sourceId, marker: snapshot.globalPurges });
}

const run = (...args: unknown[]): Verdict => ({ args });
const empty = (answer: unknown): Verdict => ({ empty: answer });

/**
 * The `sourceId` / `sourceIds` of `opts` narrowed to the grant (the argument ∩ the grant, each source once), or null
 * when no granted source is left. A non-empty `sourceIds` wins and drops `sourceId`; a lone `sourceId` stays when granted; an empty
 * `sourceIds` with no `sourceId` names no source (null); a scope with neither (or a null list) reads every source, so it
 * is given the grant.
 */
export function narrowSources(opts: Raw, grant: Grant): Raw | null {
  const { sourceId, sourceIds, ...rest } = opts;
  if (Array.isArray(sourceIds) && sourceIds.length > 0) {
    const kept = [...new Set((sourceIds as unknown[]).filter((id): id is string => typeof id === 'string' && grant.has(id)))];
    return kept.length > 0 ? { ...rest, sourceIds: kept } : null;
  }
  if (typeof sourceId === 'string') return grant.has(sourceId) ? { ...rest, sourceId } : null;
  if (Array.isArray(sourceIds)) return null;
  return grant.size > 0 ? { ...rest, sourceIds: [...grant] } : null;
}

/**
 * A source list (a list field the member reads as "these sources") narrowed to the grant, each source once; a missing
 * list is the grant.
 */
function narrowList(given: unknown, grant: Grant): string[] {
  return Array.isArray(given) ? [...new Set(strings(given).filter(id => grant.has(id)))] : [...grant];
}

/**
 * A remote call's page privacy flag: true when the client sent true, else the brain's remote read policy for the
 * caller (`floor`). So a call is never looser than the brain's policy or than the client's own flag, and on a brain
 * whose operator relaxed privacy for remote reads it reads as in process.
 */
const hidePrivate = (given: unknown, floor: boolean): boolean => given === true || floor;

/** A page read scope or policy (PageReadScope, PageReadPolicy): sources narrowed, the remote page privacy flag set. */
function pageScope(given: unknown, grant: Grant, floor: boolean): Raw | null {
  const opts = obj(given);
  const narrowed = narrowSources(opts, grant);
  return narrowed && { ...narrowed, excludePrivate: hidePrivate(opts.excludePrivate, floor) };
}

/** Options whose `excludePrivate` the server sets to the remote page privacy flag (hidePrivate). */
const privateOff = (given: unknown, floor: boolean): Raw => {
  const opts = obj(given);
  return { ...opts, excludePrivate: hidePrivate(opts.excludePrivate, floor) };
};

/** A brief read's options: no page policy (`none`) becomes the caller's (`caller`); `caller` and `floor` pass. */
const briefOpts = (given: unknown): Raw => {
  const opts = obj(given);
  return opts.privacy === 'caller' || opts.privacy === 'floor' ? opts : { ...opts, privacy: 'caller' };
};

type Ref = { source_id: string; slug: string };
const refKey = (r: Ref) => `${r.source_id}\u0000${r.slug}`;

/**
 * At most this many slugs in one private-slug probe, each of at most this many bytes (UTF-8), at most this many slug
 * bytes over all its (source, slug) pairs, and at most this many pairs and slug bytes in one page access read.
 */
const MAX_PRIVATE_SLUGS = 64;
const MAX_SLUG_BYTES = 4096;
const MAX_PROBE_BYTES = 64 << 20;
const PAIR_BATCH = 1024;
/** At most this many (source, slug) pairs in one alias or text-mention read: the store reads once for every pair. */
const MAX_LISTED_PAIRS = 16 * PAIR_BATCH;
const BATCH_BYTES = 1 << 20;
/**
 * At most this many slug bytes over all the (source, slug) pairs of one list read: the store copies a slug for every pair it
 * reads, so the pair count alone (MAX_LISTED_PAIRS) would still let 16384 slugs of 4096 bytes cost 64 MiB.
 */
const MAX_LISTED_SLUG_BYTES = 16 << 20;
/**
 * At most this many patterns (or page types) in one prefix read: the resolver names two patterns for each directory, and
 * the read compares every pattern with every page, so a longer list is no call of the resolver and only costs the brain.
 */
const MAX_PATTERNS = 64;
/** The longest text outside a list (a phrase, a title, a pattern): no read takes a text this long. */
const MAX_SCALAR_BYTES = 64 << 10;
/** The most values (every array entry, object key, map and set member) one call may hold, so the walk of its arguments is bounded. */
const MAX_CALL_NODES = 16 * MAX_LISTED_PAIRS;

/**
 * The slugs among `slugs` with a page in one of `sources` that the caller may read, read a batch of pairs at a time (at
 * most PAIR_BATCH pairs and BATCH_BYTES slug bytes); a found slug is not read again, and a cancelled call stops before
 * its next batch.
 */
async function readableSlugs(engine: BrainEngine, sources: readonly string[], slugs: readonly string[]): Promise<Set<string>> {
  const { remotePageAccess } = await import('../../persistence/page-visibility.ts');
  const found = new Set<string>();
  let batch: Ref[] = [];
  let bytes = 0;
  const flush = async () => {
    throwIfRequestAborted();
    const { readable } = await remotePageAccess(engine, batch);
    for (const r of batch) if (readable.has(refKey(r))) found.add(r.slug);
    batch = [];
    bytes = 0;
  };
  for (const source_id of sources) {
    for (const slug of slugs) {
      if (found.has(slug)) continue;
      const size = Buffer.byteLength(slug, 'utf8');
      if (batch.length > 0 && bytes + size > BATCH_BYTES) await flush();
      batch.push({ source_id, slug });
      bytes += size;
      if (batch.length >= PAIR_BATCH) await flush();
    }
  }
  if (batch.length > 0) await flush();
  return found;
}

/**
 * The keys (`refKey`) of the refs among `refs` in a granted source that name a page the caller may read, read a batch
 * at a time (at most PAIR_BATCH refs and BATCH_BYTES slug bytes); a cancelled call stops before its next batch.
 */
async function readableRefKeys(engine: BrainEngine, grant: Grant, refs: readonly Ref[]): Promise<Set<string>> {
  const readable = new Set<string>();
  const granted = refs.filter(r => grant.has(r.source_id)).map(r => ({ source_id: r.source_id, slug: r.slug }));
  if (granted.length === 0) return readable;
  const { remotePageAccess } = await import('../../persistence/page-visibility.ts');
  let batch: Ref[] = [];
  let bytes = 0;
  const flush = async () => {
    throwIfRequestAborted();
    for (const key of (await remotePageAccess(engine, batch)).readable) readable.add(key);
    batch = [];
    bytes = 0;
  };
  for (const ref of granted) {
    const size = Buffer.byteLength(ref.slug, 'utf8');
    if (batch.length > 0 && (bytes + size > BATCH_BYTES || batch.length >= PAIR_BATCH)) await flush();
    batch.push(ref);
    bytes += size;
  }
  await flush();
  return readable;
}

/** The page ids among `given` that name a page the caller may read in a granted source, in their order. */
async function readableIds(engine: BrainEngine, grant: Grant, given: unknown): Promise<Set<number>> {
  const ids = (Array.isArray(given) ? given : []).filter((id): id is number => typeof id === 'number' && Number.isSafeInteger(id));
  if (ids.length === 0 || grant.size === 0) return new Set();
  const refs = (await engine.listPageRefsByIds([...new Set(ids)])).filter(r => grant.has(r.source_id));
  const readable = await readableRefKeys(engine, grant, refs);
  return new Set(refs.filter(r => readable.has(refKey(r))).map(r => Number(r.id)));
}

/** The refs (`{source_id, slug}`) among `given` in a granted source. */
const grantedRefs = (given: unknown, grant: Grant): Raw[] =>
  (Array.isArray(given) ? given : []).filter((r): r is Raw => typeof r === 'object' && r !== null && typeof (r as Raw).source_id === 'string' && grant.has((r as Raw).source_id as string));

/**
 * An inbound-link read `(slug, sourceId, opts)`: the target must be a page the caller may read in a granted source (in
 * process a remote entity card reads its page first); the caller's page policy applies, and a link's origin page must
 * be in the same source (`originSameSource`), as a remote entity card sends in process (verbs/entity-card.ts).
 */
const inbound = (answer: unknown): ArgScope => async (engine, grant, [slug, sourceId, opts, ...rest], { floor }) => {
  if (typeof sourceId !== 'string' || typeof slug !== 'string') return empty(answer);
  const target = { source_id: sourceId, slug };
  return (await readableRefKeys(engine, grant, [target])).has(refKey(target))
    ? run(slug, sourceId, { ...privateOff(opts, floor), originSameSource: true }, ...rest) : empty(answer);
};

/** A page-policy read keyed by one slug `(slug, policy, ...)`. */
const slugPolicy = (answer: unknown): ArgScope => (_e, grant, [slug, policy, ...rest], { floor }) => {
  const scope = pageScope(policy, grant, floor);
  return scope ? run(slug, scope, ...rest) : empty(answer);
};

/** A page-policy read keyed by refs `(refs, policy?)`: refs outside the grant are left out. */
const refsPolicy: ArgScope = (_e, grant, [refs, policy, ...rest], { floor }) => {
  const kept = grantedRefs(refs, grant);
  const scope = pageScope(policy, grant, floor);
  return kept.length > 0 && scope ? run(kept, scope, ...rest) : empty([]);
};

/**
 * A referrer read keyed by index-aligned targets: targets outside the grant are left out (with their slugs and, for
 * the record read, their result indexes, so an answer row still names the caller's own target), the referrer sources
 * are narrowed, and the caller's page policy applies.
 */
const referrers = (indexed: boolean): ArgScope => (_e, grant, [target, scope, ...rest], { floor }) => {
  const t = obj(target);
  const sources = Array.isArray(t.sources) ? (t.sources as unknown[]) : [];
  const keep = sources.map((s, i) => (typeof s === 'string' && grant.has(s) ? i : -1)).filter(i => i >= 0);
  const pick = (field: unknown) => (Array.isArray(field) ? keep.map(i => field[i]) : field);
  const s = obj(scope);
  const referrerSources = narrowList(s.referrerSources, grant);
  if (keep.length === 0 || referrerSources.length === 0) return empty([]);
  const next: Raw = { ...t, sources: pick(t.sources), slugs: pick(t.slugs), ...(indexed ? { indexes: pick(t.indexes) } : {}) };
  return run(next, { ...s, referrerSources, excludePrivate: hidePrivate(s.excludePrivate, floor) }, ...rest);
};

/** A source-list read `(sourceIds, ...)`: the list narrowed to the grant; a missing (or null) list is the grant. */
const sourceList = (map?: (row: Raw) => Raw): ArgScope => (_e, grant, [ids, ...rest]) => {
  const kept = narrowList(ids ?? undefined, grant);
  return kept.length > 0 ? { args: [kept, ...rest], ...(map ? { mapRow: map } : {}) } : empty([]);
};

/**
 * A filter whose `sourceIds` is the source list: narrowed to the grant; a missing (or null) list is the grant, and an
 * empty list reads no source, as in process.
 */
const filterSources: ArgScope = (_e, grant, [filter, ...rest]) => {
  const f = obj(filter);
  const sourceIds = narrowList(f.sourceIds ?? undefined, grant);
  return sourceIds.length > 0 ? run({ ...f, sourceIds }, ...rest) : empty([]);
};

/** A reflex read `(scope, ...)`: its sources narrowed, and any page policy but `caller` or `floor` served as `caller`. */
const reflex: ArgScope = (_e, grant, [scope, ...rest]) => {
  const s = obj(scope);
  const sourceIds = narrowList(s.sourceIds, grant);
  const privacy = s.privacy === 'floor' ? 'floor' : 'caller';
  return sourceIds.length > 0 ? run({ ...s, sourceIds, privacy }, ...rest) : empty([]);
};

/** The host id a remote caller sees for a notifier owner: fixed, so a freshness check still sees a live owner. */
const REMOTE_HOST = 'remote-host';
/** A notifier status row without the owner's host fields (as notifier/status.ts readNotifierBlock shows a remote caller). */
const hostFieldsHidden = (row: Raw): Raw => ({ ...row, owner_pid: null, trace_path: null, owner_host_id: row.owner_host_id ? REMOTE_HOST : row.owner_host_id ?? null });

/** A refusal of a member, or of one form of it, that no remote caller makes; nothing is read. */
function refusedForm(member: string, what: string, reason: string, why: string): Error {
  return opError('permission_denied', `${what} was refused: ${why}, so nothing was read.`,
    'The brain owner runs it on the brain host; this is a client bug if it repeats.',
    { reason, retryable: false, detail: `member=${member} via=served read=nothing` });
}

/**
 * A client list as a copy that holds only strings. A text, a binary value, a map, an object or a list with an entry that is not
 * a string is refused before any read: a store member spreads what it gets, so a lone text would become one entry for every
 * character. Only the copy goes on to the store.
 */
function stringList(member: string, what: string, given: unknown, noun: string, most?: number): string[] {
  if (!Array.isArray(given) || given.some(entry => typeof entry !== 'string')) {
    throw refusedForm(member, what, 'invalid_argument', `the ${noun} argument is not a list of strings`);
  }
  if (most !== undefined && given.length > most) {
    throw refusedForm(member, what, `too_many_${noun}`, `the list names more than ${most} entries`);
  }
  return [...given];
}

/**
 * A query argument as a copy of a plain record. An omitted or null one is empty; a binary view, a list, a map or an instance of another
 * class is refused before it is copied (a spread of a view over bytes makes one property for each byte).
 */
function recordArg(member: string, what: string, given: unknown, noun: string): Raw {
  if (given === undefined || given === null) return {};
  if (!isPlainRecord(given)) throw refusedForm(member, what, 'invalid_argument', `the ${noun} argument is not a plain record`);
  return { ...given };
}

/**
 * A source list argument narrowed to the grant, each source once. An omitted or null list is the whole grant; a text, a binary value, a
 * map, an object or a list with an entry that is not a text is refused before any read, so a malformed list never widens to the grant.
 */
function sourceListArg(member: string, what: string, given: unknown, grant: Grant): string[] {
  if (given === undefined || given === null) return [...grant];
  return [...new Set(stringList(member, what, given, 'sourceIds').filter(id => grant.has(id)))];
}

/** A text argument: a string, or one of the other forms refused before any read. */
function textArg(member: string, what: string, given: unknown, noun: string): string {
  if (typeof given !== 'string') throw refusedForm(member, what, 'invalid_argument', `the ${noun} argument is not a text`);
  return given;
}

/**
 * The distinct client slugs of a list read, each at most MAX_SLUG_BYTES, with `sources` copies of every slug (one for each
 * source the store reads them in) at most MAX_LISTED_SLUG_BYTES, and with `sources` times the distinct slugs at most
 * MAX_LISTED_PAIRS when the store reads every (source, slug) pair. A list that passes a bound is refused before any read.
 */
function boundedListSlugs(member: string, what: string, slugs: unknown, sources: number, byPair: boolean): string[] {
  const distinct = [...new Set(stringList(member, what, slugs, 'slugs'))];
  let bytes = 0;
  for (const slug of distinct) {
    const size = Buffer.byteLength(slug, 'utf8');
    if (size > MAX_SLUG_BYTES) throw refusedForm(member, what, 'slug_too_long', `a slug is longer than ${MAX_SLUG_BYTES} bytes`);
    bytes += size;
  }
  if (byPair && sources * distinct.length > MAX_LISTED_PAIRS) {
    throw refusedForm(member, what, 'probe_too_large', `its source and slug pairs pass ${MAX_LISTED_PAIRS}`);
  }
  if (sources * bytes > MAX_LISTED_SLUG_BYTES) {
    throw refusedForm(member, what, 'probe_too_large', `its source and slug bytes pass ${MAX_LISTED_SLUG_BYTES}`);
  }
  return distinct;
}

/**
 * The lists of one remote call's arguments, bounded before anything reads for the call (the scopes below take slugs, refs,
 * patterns, keys and ids from lists the client chose, and every one of them reaches a native read): no list names more than
 * MAX_LISTED_PAIRS distinct entries (a repeated entry counts once, as in boundedListSlugs) or more than MAX_LISTED_SLUG_BYTES
 * entries, no string inside a list is longer than MAX_SLUG_BYTES bytes, and the strings of all the lists together are at
 * most MAX_LISTED_SLUG_BYTES bytes (every entry of an object list counts one byte too, so the walk is bounded as well).
 * A text outside a list (a phrase, a title) is at most MAX_SCALAR_BYTES bytes and counts toward a byte total of its own; a binary value
 * counts its bytes and is not walked; the call holds at most MAX_CALL_NODES values in all. A call that passes a bound is refused.
 */
function boundedClientLists(member: string, args: readonly unknown[]): void {
  const tooLarge = (why: string) => refusedForm(member, 'The call', 'probe_too_large', why);
  let bytes = 0;
  const charge = (n: number) => {
    bytes += n;
    if (bytes > MAX_LISTED_SLUG_BYTES) throw tooLarge(`its lists pass ${MAX_LISTED_SLUG_BYTES} bytes`);
  };
  let nodes = 0;
  const count = (n: number) => {
    nodes += n;
    if (nodes > MAX_CALL_NODES) throw tooLarge(`it holds more than ${MAX_CALL_NODES} values`);
  };
  // The texts outside a list have a total of their own, so they never take from the lists' budget.
  let scalarBytes = 0;
  const text = (value: string, listed: boolean) => {
    const size = Buffer.byteLength(value, 'utf8');
    if (listed && size > MAX_SLUG_BYTES) throw refusedForm(member, 'The call', 'slug_too_long', `a list entry is longer than ${MAX_SLUG_BYTES} bytes`);
    if (size > MAX_SCALAR_BYTES) throw refusedForm(member, 'The call', 'argument_too_long', `a text is longer than ${MAX_SCALAR_BYTES} bytes`);
    if (!listed) {
      scalarBytes += size;
      if (scalarBytes > MAX_LISTED_SLUG_BYTES) throw tooLarge(`its texts pass ${MAX_LISTED_SLUG_BYTES} bytes`);
    } else charge(size);
  };
  const stack: Array<{ node: unknown; listed: boolean }> = [];
  const visit = (node: unknown, listed: boolean) => {
    count(1);
    stack.push({ node, listed });
  };
  for (const arg of args) visit(arg, false);
  while (stack.length > 0) {
    const { node, listed } = stack.pop()!;
    if (typeof node === 'string') {
      text(node, listed);
    } else if (ArrayBuffer.isView(node) || node instanceof ArrayBuffer) {
      // A decoded binary value is one value: its bytes are charged, and none of them is visited.
      charge(node.byteLength);
    } else if (Array.isArray(node)) {
      if (node.length > MAX_LISTED_SLUG_BYTES) throw tooLarge(`a list names more than ${MAX_LISTED_SLUG_BYTES} entries`);
      count(node.length);
      const distinct = new Set<unknown>();
      let objects = 0;
      for (const item of node) {
        if (typeof item === 'object' && item !== null) {
          objects += 1;
          charge(1);
          stack.push({ node: item, listed: true });
        } else {
          if (typeof item === 'string') text(item, true);
          else charge(8);
          distinct.add(item);
        }
        if (objects + distinct.size > MAX_LISTED_PAIRS) throw tooLarge(`a list names more than ${MAX_LISTED_PAIRS} entries`);
      }
    } else if (node instanceof Map) {
      count(2 * node.size);
      for (const [key, value] of node) stack.push({ node: key, listed }, { node: value, listed });
    } else if (node instanceof Set) {
      count(node.size);
      for (const value of node) stack.push({ node: value, listed });
    } else if (typeof node === 'object' && node !== null) {
      for (const key in node) {
        if (!Object.hasOwn(node, key)) continue;
        visit((node as Raw)[key], listed);
      }
    }
  }
}

/** The patterns (or types) of a prefix read as a checked copy: a list of at most MAX_PATTERNS strings, else refused before any read. */
function boundedPatterns(member: string, what: string, noun: 'patterns' | 'types', given: unknown): string[] {
  return stringList(member, what, given, noun, MAX_PATTERNS);
}

/**
 * The query of a name-variant read as a checked copy: the page types, slug patterns and probes are lists of at most
 * MAX_PATTERNS strings and the limit is a finite number, else refused before any read.
 */
function variantQuery(member: string, what: string, q: unknown): { types: string[]; slugPatterns: string[]; probes: string[]; limit: number } {
  const asked = recordArg(member, what, q, 'query');
  if (typeof asked.limit !== 'number' || !Number.isFinite(asked.limit)) {
    throw refusedForm(member, what, 'invalid_argument', 'the limit argument is not a number');
  }
  return {
    types: boundedPatterns(member, what, 'types', asked.types),
    slugPatterns: boundedPatterns(member, what, 'patterns', asked.slugPatterns),
    probes: boundedPatterns(member, what, 'patterns', asked.probes),
    limit: asked.limit,
  };
}

/**
 * The query of a belief history read as a checked copy: only the fields the read names go on to the store, the subject keys are a
 * list of strings or null, and each other field is a text, a number, a flag or null, else refused before any read.
 */
function beliefQuery(asked: Raw): Raw {
  const what = 'The belief history read';
  const out: Raw = {};
  for (const field of ['slug', 'subjectKey', 'recordedAfter', 'recordedUntil', 'afterId', 'beforeId', 'descending']) {
    const value = asked[field];
    if (value === undefined) continue;
    if (value !== null && !['string', 'number', 'boolean'].includes(typeof value)) {
      throw refusedForm('readBeliefHistoryRows', what, 'invalid_argument', `the ${field} argument is not a plain value`);
    }
    out[field] = value;
  }
  const keys = asked.subjectKeys;
  if (keys !== undefined && keys !== null) out.subjectKeys = stringList('readBeliefHistoryRows', what, keys, 'subjectKeys');
  else if (keys === null) out.subjectKeys = null;
  return out;
}

/** A read keyed by one source `(sourceId, ...)`: a source outside the grant answers null and is not read. */
const oneSource: ArgScope = (_e, grant, [sourceId, ...rest]) =>
  (typeof sourceId === 'string' && grant.has(sourceId) ? run(sourceId, ...rest) : empty(null));

/**
 * The rows of a list answer whose page the caller may read in a granted source, in their order (the rows' slugs are
 * checked a bounded batch at a time: readableRefKeys). `ref` names a row's page. An answer that is not a list stands.
 */
async function readableRows(engine: BrainEngine, grant: Grant, answer: unknown, ref: (row: unknown) => Ref): Promise<unknown> {
  if (!Array.isArray(answer) || answer.length === 0) return answer;
  const readable = await readableRefKeys(engine, grant, answer.map(ref));
  return answer.filter(row => readable.has(refKey(ref(row))));
}

/**
 * The identity group ids of one answer, replaced by ids of the answer's own. A stored id can encode the whole group (an
 * automatic group is `dedupe-auto/` plus a hash of every member's source and slug, and a hand-named one names whatever its
 * author chose), so one sent beside a readable member would let a caller test a guess at a member it may not read. Every
 * caller of the read only compares the ids within the one answer (the pages of one identity are the same group), so each
 * distinct stored id becomes `g1`, `g2`, ... in the order the answer first meets it: the same token for the readable members of
 * a group, and nothing of the stored id. An automatic group keeps its `dedupe-auto/` prefix, the one thing the dedupe command
 * reads from an id (a group the company sweep made is left out of its confirm); the kind says nothing of the members.
 */
function groupIdsOfTheAnswer(rows: unknown): unknown {
  if (!Array.isArray(rows)) return rows;
  const tokens = new Map<string, string>();
  return rows.map(row => {
    const stored = String((row as Raw).entity_id);
    if (!tokens.has(stored)) tokens.set(stored, `${stored.startsWith('dedupe-auto/') ? 'dedupe-auto/' : ''}g${tokens.size + 1}`);
    return { ...(row as Raw), entity_id: tokens.get(stored) };
  });
}

const slugOf = (row: unknown): string => (typeof row === 'string' ? row : String((row as Raw).slug));

/**
 * A read keyed by one source `(sourceId, ...)` that answers pages by slug (a row, or the slug itself): a source outside
 * the grant answers `answer` and is not read; each page the caller may not read is dropped from the answer. Only reads
 * with no limit use it, so a dropped row never displaces a readable one.
 */
const sourceRows = (member: string, what: string, answer: unknown): ArgScope => (engine, grant, [sourceId, slugs, ...rest]) => {
  if (typeof sourceId !== 'string' || !grant.has(sourceId)) return empty(answer);
  const distinct = boundedListSlugs(member, what, slugs, 1, false);
  return { args: [sourceId, distinct, ...rest], mapAnswer: (rows: unknown) => readableRows(engine, grant, rows, row => ({ source_id: sourceId, slug: slugOf(row) })) };
};

/**
 * A read keyed by a source list and a slug list `(sourceIds, slugs)` whose rows name their (source, slug): the sources
 * are narrowed to the grant, and each row of a page the caller may not read is dropped. The store reads once for every
 * (source, slug) pair, so the distinct sources of the grant times the distinct slugs may not pass MAX_LISTED_PAIRS: a
 * longer pair list is refused before any read. The rows are bounded by the pages that exist.
 */
const sourcesRows = (member: string, what: string, inStore = false): ArgScope => (engine, grant, [sourceIds, slugs, ...rest]) => {
  const sources = sourceListArg(member, what, sourceIds, grant);
  if (sources.length === 0) return empty([]);
  const distinct = boundedListSlugs(member, what, slugs, sources.length, true);
  // A member that bounds its rows (a byte total) judges the caller's page policy in the store, before the bound counts a row: the
  // client's own options are replaced, and the filter is on whatever the brain's read floor is, so a page the caller may not read
  // adds nothing to the bound and the bound cannot tell it from an absent page. The filter below stays as the second layer.
  return { args: [sources, distinct, ...(inStore ? [{ excludePrivate: true }] : rest)], mapAnswer: (rows: unknown) => readableRows(engine, grant, rows, row => ({ source_id: String((row as Raw).source_id), slug: slugOf(row) })) };
};

/**
 * A limited existence read keyed by one source and a slug list `(sourceId, slugs, ...)` (the member stops after two
 * slugs): the slugs are checked first, so a page the caller may not read never takes one of its places. At most
 * MAX_PRIVATE_SLUGS slugs of at most MAX_SLUG_BYTES bytes each are taken, and a source outside the grant is not read.
 */
const slugProbe = (member: string, what: string): ArgScope => async (engine, grant, [sourceId, slugs, ...rest]) => {
  if (typeof sourceId !== 'string' || !grant.has(sourceId)) return empty([]);
  const list = stringList(member, what, slugs, 'slugs', MAX_PRIVATE_SLUGS);
  if (list.some(slug => Buffer.byteLength(slug, 'utf8') > MAX_SLUG_BYTES)) throw refusedForm(member, what, 'slug_too_long', `a slug is longer than ${MAX_SLUG_BYTES} bytes`);
  const readable = await readableRefKeys(engine, grant, [...new Set(list)].map(slug => ({ source_id: sourceId, slug })));
  const kept = list.filter(slug => readable.has(refKey({ source_id: sourceId, slug })));
  return kept.length > 0 ? run(sourceId, kept, ...rest) : empty([]);
};

/**
 * A read of one page `(sourceId, slug)` whose page policy runs in the read itself (the trailing privacy argument is
 * always `caller`): null for a page the caller may not read, a soft-deleted page, or a source outside the grant.
 */
const policyPage: ArgScope = (_e, grant, [sourceId, slug]) =>
  (typeof sourceId === 'string' && grant.has(sourceId) && typeof slug === 'string' && Buffer.byteLength(slug, 'utf8') <= MAX_SLUG_BYTES
    ? run(sourceId, slug, 'caller')
    : empty(null));

/** The principal kinds a remote caller writes as (served/remote-claim.ts claimedPrincipal). */
const REMOTE_PRINCIPAL_KINDS: readonly string[] = ['oauth_client', 'legacy_token'];

/**
 * A read keyed by a principal the client named: only the caller's own (its claim's client id, which is its OAuth client
 * or legacy token id) runs; another principal, a local writer or a call with no claim is refused, so nothing is read
 * (one exception: a stdio process's own write receipts on the owner socket, ownStdioReceipts). A refusal, not an empty
 * answer: a missing slug fence or grant reads as unfenced or revoked to its callers.
 */
function ownPrincipal(member: string, what: string, kind: unknown, id: unknown): void {
  const mine = currentMemberClaim()?.principal;
  if (kind !== undefined && !REMOTE_PRINCIPAL_KINDS.includes(kind as string)) throw principalRefused(member, what);
  if (typeof id !== 'string' || !mine || id !== mine.id || (kind !== undefined && kind !== mine.kind)) throw principalRefused(member, what);
}
/**
 * True for a stdio MCP process's own write receipts on the owner socket: the claim names no credential (client id
 * `local`, member-claim.ts memberClaimOf), the principal is `local_stdio`, and its id is a live stdio registration of
 * this brain (put_pages reads its batch and polls its receipts as that writer: persistence/page-batch.ts readBatch).
 * The caller checks it before and after the read, so a registration revoked during the read gets no answer.
 * The served wire never admits a local principal.
 */
async function ownStdioReceipts(engine: BrainEngine, route: CallRoute | undefined, kind: unknown, id: unknown): Promise<boolean> {
  if (route !== 'socket' || kind !== 'local_stdio' || typeof id !== 'string' || currentMemberClaim()?.clientId !== 'local' || currentMemberClaim()?.principal !== undefined) return false;
  const row = await engine.readLocalWriterRow(id);
  return row !== undefined && row.lane === 'stdio' && row.revoked_at == null;
}
const principalRefused = (member: string, what: string) =>
  refusedForm(member, `The ${what} read`, 'principal_not_caller', 'a remote caller reads only its own credential\'s grant, slug fence and write requests');

/** A row-lock form is host-only; an empty or unlocked options record remains the ordinary read. */
function refuseLock(member: string, what: string, opts: unknown, reason: string): void {
  const lock = recordArg(member, `The ${what} read`, opts, 'options').lock;
  if (lock) {
    throw refusedForm(member, `The locked ${what} read`, reason, 'a remote caller takes no row lock on the brain');
  }
}

/** A source config as a remote caller sees it: only the owner-only mark (access/owner-only.ts isOwnerOnlySourceConfig). */
const ownerOnlyMark = (answer: unknown): unknown =>
  (answer && typeof answer === 'object' ? { config: isOwnerOnlySourceConfig((answer as Raw).config) ? { [OWNER_ONLY_FLAG]: true } : {} } : answer);

/** The closed table: members whose privacy or sources come from arguments a remote client chose. */
const ARG_SCOPES: Readonly<Record<string, ArgScope>> = {
  // Slice g4: the folder access, member directory and write attribution reads (remote-identity-scope.ts).
  ...identityScopes({ obj, strings, stringList, refusedForm, readableRefKeys, readableIds, hidePrivate, projectRemoteTextRows, run, empty }),
  // Slice g4, group C: the held hit and segment region reads (remote-hit-scope.ts).
  ...hitScopes({ obj, strings, stringList, refusedForm, readableRefKeys, readableIds, hidePrivate, projectRemoteTextRows, run, empty }),
  // Slice g4, group E: the reads of the fact pool and the typed claim read (remote-pool-scope.ts).
  ...poolScopes({ obj, strings, stringList, refusedForm, readableRefKeys, readableIds, hidePrivate, projectRemoteTextRows, run, empty }),
  listPendingCoreEditNotices: async (engine, grant, [given]) => {
    const coreSources = coreGrant();
    const sources = narrowList(given, coreSources);
    if (sources.length === 0) return empty([]);
    // The member has a fixed fifty-row cap. Filter its bounded answer in this call's admission snapshot.
    const rows = await engine.listPendingCoreEditNotices(sources);
    const eligible = [];
    for (const row of rows) {
      if (grant.has(row.source_id)) eligible.push(row);
      else if (row.source_id === 'default' && coreSources.has('default')) {
        const page = await engine.getPage(row.slug, { sourceId: 'default' });
        if (page?.frontmatter?.always_load === true) eligible.push(row);
      }
    }
    const readable = await readableRefKeys(engine, coreSources, eligible);
    return empty(eligible.filter(row => readable.has(refKey(row))));
  },
  listPagesTitledIn: (_e, grant, [query, given], { floor }) => {
    const scope = pageScope(given, grant, floor);
    return scope ? run(query, scope) : empty([]);
  },
  readSourceRow: (_e, grant, [sourceId]) => {
    if (typeof sourceId !== 'string' || !grant.has(sourceId)) return empty(null);
    return { args: [sourceId], mapAnswer: answer => {
      if (!answer || typeof answer !== 'object') return null;
      const row = answer as Raw;
      return { id: row.id, local_path: null, archived: row.archived, config: isOwnerOnlySourceConfig(row.config) ? { [OWNER_ONLY_FLAG]: true } : {} };
    } };
  },
  readEntityCardRows: (_e, grant, [sourceId, match, opts], { floor }) =>
    typeof sourceId === 'string' && grant.has(sourceId)
      ? { args: [sourceId, match, privateOff(opts, floor)], mapAnswer: rows => projectRemoteTextRows(_e, rows) }
      : empty([]),
  getPage: (_e, grant, [slug, opts, ...rest], { floor }) => {
    const narrowed = narrowSources(obj(opts), grant);
    if (!narrowed) return empty(null);
    return run(slug, { ...narrowed, excludePrivate: hidePrivate(obj(opts).excludePrivate, floor) }, ...rest);
  },
  readPageSnapshot: (_e, grant, [slug, opts, ...rest], { floor }) => {
    const narrowed = narrowSources(obj(opts), grant);
    if (!narrowed) return empty(null);
    return run(slug, { ...narrowed, excludePrivate: hidePrivate(obj(opts).excludePrivate, floor) }, ...rest);
  },
  countInboundLinks: inbound(0),
  readEntityInboundEdges: inbound([]),
  countWorldFacts: (_e, grant, [opts, ...rest], { floor }) => {
    const o = obj(opts);
    return typeof o.sourceId === 'string' && grant.has(o.sourceId) ? run({ ...o, worldOnly: worldOnlyFacts(true), excludePrivate: hidePrivate(o.excludePrivate, floor) }, ...rest) : empty(0);
  },
  readEntityNewestFacts: (_e, grant, [q, ...rest]) => {
    const o = obj(q);
    return typeof o.sourceId === 'string' && grant.has(o.sourceId) ? run({ ...o, remote: true, worldOnly: worldOnlyFacts(true) }, ...rest) : empty([]);
  },
  // A caller bound to one source with no allowlist reads the default core block too, as in process (core-memory.ts
  // sessionCoreSources); private core pages stay out either way. A call with no claim names no grant and reads nothing.
  listCorePageRows: (_e, grant, [spec, ...rest], { floor }) => {
    const s = obj(spec);
    if (grant.size === 0) return empty([]);
    // An empty list reads no source, as in process; only an absent list means the whole core grant.
    const sourceIds = narrowList(s.sourceIds, coreGrant());
    if (sourceIds.length === 0) return empty([]);
    // A withdrawn page's stored body is its text before the withdrawal (forget): only the caller's snapshot read applies
    // it (core-memory.ts listCorePages), so the row crosses with no text.
    return { args: [{ ...s, sourceIds, excludePrivate: hidePrivate(s.excludePrivate, floor), forCaller: true }, ...rest], mapRow: row => (row.withdrawn === true ? { ...row, compiled_truth: null } : row) };
  },
  listEntityIdentityRows: (_e, grant, [filter, ...rest], { floor }) => {
    const f = obj(filter);
    const allowedSources = narrowList(f.allowedSources, grant);
    if (allowedSources.length === 0 || (f.slugSourceId !== undefined && !(typeof f.slugSourceId === 'string' && grant.has(f.slugSourceId)))) return empty([]);
    return run({ ...f, allowedSources, excludePrivate: hidePrivate(f.excludePrivate, floor) }, ...rest);
  },
  listExactRescanChunks: async (engine, grant, [pageIds, opts, ...rest], { floor }) => {
    const ok = await readableIds(engine, grant, pageIds);
    const kept = (Array.isArray(pageIds) ? pageIds : []).filter(id => ok.has(id as number));
    return kept.length > 0 ? run(kept, privateOff(opts, floor), ...rest) : empty([]);
  },
  readExactSnippetChunks: async (engine, grant, [keys, opts, ...rest], { floor }) => {
    const list = Array.isArray(keys) ? (keys as unknown[]) : [];
    const ok = await readableIds(engine, grant, list.map(k => obj(k).pageId));
    const at = list.map((k, i) => (ok.has(obj(k).pageId as number) ? i : -1)).filter(i => i >= 0);
    // The answer's `i` is the 1-based position of a key in the list sent; mapRow puts it back on the client's list.
    return at.length > 0 ? { args: [at.map(i => list[i]), privateOff(opts, floor), ...rest], mapRow: row => ({ ...row, i: at[Number(row.i) - 1]! + 1 }) } : empty([]);
  },
  // In process `worldOnly` is the snapshot's own view (page-state/snapshot.ts); a caller that may not read private facts
  // gets the world-only rows whatever it sent.
  listGlobalPurgeWithdrawals: (_e, grant, [sourceId, hashes, worldOnly, ...rest]) =>
    typeof sourceId === 'string' && grant.has(sourceId) ? run(sourceId, hashes, worldOnly === true || worldOnlyFacts(true), ...rest) : empty([]),
  listReadablePageSlugs: (_e, grant, [sourceId, slugs, scope, ...rest], { floor }) => {
    const s = pageScope(scope, grant, floor);
    return typeof sourceId === 'string' && grant.has(sourceId) && s ? run(sourceId, slugs, s, ...rest) : empty([]);
  },
  listRecordMetadataRows: async (engine, grant, [pageIds, scope, ...rest], { floor }) => {
    const ok = await readableIds(engine, grant, pageIds);
    const kept = (Array.isArray(pageIds) ? pageIds : []).filter(id => ok.has(id as number));
    const s = obj(scope);
    const referrerSources = narrowList(s.referrerSources, grant);
    // An empty `referrerSources` reads no link target in either store, so the readable pages still answer their status.
    return kept.length > 0 ? run(kept, { ...s, referrerSources, excludePrivate: hidePrivate(s.excludePrivate, floor) }, ...rest) : empty({ status: [], links: [] });
  },
  // The subjects are granted and readable, and the store read keeps only links whose target lives in a granted source and whose
  // link origin page lives in a granted source and is readable to the caller: each client list is narrowed to the grant, and left out
  // it is the grant. An assertion from a page outside the grant adds no row, so the row count never tells the caller it exists. A row
  // carries no date and the stored relationship state is not read, so no row or date depends on a page the caller may not read.
  listRelationshipNoteRows: async (engine, grant, [subjects, opts, ...rest], { floor }) => {
    const granted = grantedRefs(subjects, grant).filter((r): r is Raw & Ref => typeof r.slug === 'string');
    const readable = await readableRefKeys(engine, grant, granted);
    const kept = granted.filter(r => readable.has(refKey(r)));
    return kept.length > 0 ? run(kept, { ...privateOff(opts, floor), targetSources: narrowList(obj(opts).targetSources, grant), originSources: narrowList(obj(opts).originSources, grant) }, ...rest) : empty([]);
  },
  probePageTypes: (_e, grant, [sets, scope, ...rest], { floor }) => {
    const s = pageScope(scope, grant, floor);
    if (s) return run(sets, s, ...rest);
    // A scope that reads no page: every probe is false, and a non-empty set lists the types found, none.
    const list = Array.isArray(sets) ? (sets as unknown[]) : [];
    return empty({ present: list.map(() => false), available: list.some(set => Array.isArray(set) && set.length > 0) ? [] : null });
  },
  probeTargetRows: slugPolicy([]),
  resolveChainAnchorRows: slugPolicy([]),
  readAdmittedPageDateFields: refsPolicy,
  readPageSynopses: refsPolicy,
  readBriefEditPage: (_e, grant, [sourceId, slug, maxBytes, opts, ...rest]) =>
    typeof sourceId === 'string' && grant.has(sourceId) ? run(sourceId, slug, maxBytes, briefOpts(opts), ...rest) : empty(null),
  readBriefEntityPages: (_e, grant, [sourceId, slugs, opts, ...rest]) =>
    typeof sourceId === 'string' && grant.has(sourceId) ? run(sourceId, slugs, briefOpts(opts), ...rest) : empty([]),
  readBriefTimelineEntry: async (engine, grant, [pageId, since, opts, ...rest]) =>
    (await readableIds(engine, grant, [pageId])).has(pageId as number) ? run(pageId, since, briefOpts(opts), ...rest) : empty(null),
  readLongPageSizes: (_e, grant, [ids, scope, ...rest], { floor }) => {
    const s = pageScope(scope, grant, floor);
    return s ? run(ids, s, ...rest) : empty([]);
  },
  readPageHiddenFromCaller: (_e, grant, [sourceId, slug, opts, ...rest]) => {
    if (!(typeof sourceId === 'string' && grant.has(sourceId))) return empty(true);
    const policy = obj(opts).policy === 'access' ? 'access' : 'read';
    return run(sourceId, slug, { ...obj(opts), policy }, ...rest);
  },
  readAnyPageHiddenFromCaller: (_e, grant, [sourceId, opts, ...rest]) => {
    if (!(typeof sourceId === 'string' && grant.has(sourceId))) return empty(true);
    const policy = obj(opts).policy === 'access' ? 'access' : 'read';
    return run(sourceId, { ...obj(opts), policy }, ...rest);
  },
  readReferrerGroupRows: referrers(false),
  readReferrerRecordCandidates: referrers(true),
  // The observed referrer types an unknown-type refusal of get_backlinks names: the same target and referrer scope.
  readReferrerTypes: referrers(false),
  // The pages of one source due for a mention scan since a count time: a source outside the grant counts nothing, and
  // only pages the caller may read are counted (mentions/coverage.ts sends excludePrivate for a remote caller in process).
  countMentionDueSince: (_e, grant, [sourceId, since, mentionVersion, opts, ...rest]) =>
    typeof sourceId === 'string' && grant.has(sourceId) ? run(sourceId, since, mentionVersion, privateOff(opts, true), ...rest) : empty(0),
  readSiblingGroupRows: (_e, grant, [sourceId, slugs, opts, ...rest], { floor }) =>
    typeof sourceId === 'string' && grant.has(sourceId) ? run(sourceId, slugs, privateOff(opts, floor), ...rest) : empty([]),
  // The probe asks whether the caller's readable sources hold nothing while others do: the sources it named that are in
  // its grant. When none is left it gets the closed answer, true, with no read.
  readSourcesNotReadable: (_e, grant, [readable, opts, ...rest], { floor }) => {
    const kept = [...new Set(strings(readable).filter(id => grant.has(id)))];
    return kept.length > 0 ? run(kept, privateOff(opts, floor), ...rest) : empty(true);
  },
  // A loop's evidence (a verbatim quote, a message id) and its mail thread id are trusted-local only: the remote open_loops
  // op shows none (ops/loops.ts loopView). The dedup key goes blank too, as a mail loop's key carries the thread id.
  listOpenLoops: async (engine, grant, args, call) => {
    const verdict = await filterSources(engine, grant, args, call);
    return 'args' in verdict ? { ...verdict, mapRow: row => ({ ...row, evidence: [], thread_id: null, dedup_key: '' }) } : verdict;
  },
  // Request index metadata is a doctor/maintenance read. The owner receives the native answer; any other remote caller
  // is refused before the store sees caller-selected index names.
  readRequestIndexStates: (_engine, _grant, args) => {
    if (!callerIsOwner()) {
      throw refusedForm('readRequestIndexStates', 'The request index state read', 'index_state_owner_only', 'request index states are a brain-owner maintenance read');
    }
    return run(...args);
  },
  // In process a remote caller that may not read private pages reads no pin unless its credential is bound to the brain
  // owner (questions/service.ts requireOwnerCapable, GST-2059); the pins of its granted sources only. This server cannot
  // see a slug fence or a delegation, which also refuse in process, and the owner read's question-page filter
  // (questions/store.ts listPins readablePage) runs in the caller's process.
  listPinnedQuestions: (engine, grant, args, call) => {
    // A call with no claim gets the closed answer first: its forced floor must not turn it into a refusal.
    if (grant.size === 0) return empty([]);
    if (call.floor && !callerIsOwner()) {
      throw refusedForm('listPinnedQuestions', 'The pinned questions read', 'question_owner_only', 'pinned questions are owner-private and this caller cannot read private pages');
    }
    return filterSources(engine, grant, args, call);
  },
  // A remote delta places its window with these source-wide marks (belief/coverage-report.ts coverageAt), so a granted
  // source answers them as in process; a source outside the grant has none.
  readBeliefCoverageEvents: (_e, grant, [sourceId, ...rest]) =>
    typeof sourceId === 'string' && grant.has(sourceId) ? run(sourceId, ...rest) : empty([]),
  // The access-rules digest covers every source: a granted source still answers it whole.
  readFactCacheWatermark: (_e, grant, [sourceId, ...rest]) =>
    typeof sourceId === 'string' && grant.has(sourceId) ? run(sourceId, ...rest) : empty({ withdrawals: 0, latest_withdrawn_at: null, access_rules: '' }),
  readNotifierStatusRows: sourceList(hostFieldsHidden),
  readReflexLiveKeys: reflex,
  readReflexPages: reflex,
  // A remote caller asks only whether a source is a scope source (access/attest-sources.ts markedScopeSources); the
  // row locks are for grant writes on the brain host.
  readScopeSourceConfigs: (_e, grant, [ids, lock]) => {
    if (lock !== undefined && lock !== null) {
      throw refusedForm('readScopeSourceConfigs', 'The locked scope source read', 'scope_source_lock_refused', 'a remote caller takes no row lock on the brain');
    }
    const kept = strings(ids).filter(id => grant.has(id));
    return kept.length > 0 ? { args: [kept], mapRow: row => ({ id: row.id, config: isScopeSourceConfig(row.config) ? { qm_scope: true } : {} }) } : empty([]);
  },
  // The counts include volunteered pages the caller may not read in a granted source; no slug crosses.
  readVolunteerUsage: sourceList(),
  // A guest stamp asks which referenced pages, live or soft-deleted, the caller may read (guests/stamp-readable.ts
  // readableGuestRefs). An id whose page is outside the grant and a key outside the grant are left out; the page policy
  // is the remote page privacy flag, as get_page include_deleted reads; and each row
  // passes the caller's own page check after the read, as in process. A page awaiting re-derivation (a purge hid it, or
  // marked it) is left out, as get_page answers it as missing even with include_deleted (ops/get-page-projection.ts).
  // The marks are read one page at a time (one native read in the queue per call), then the pages are read again in one
  // batch: a page gone by then (deleted after the read, when its mark went with it) is left out too, so it fails closed.
  readGuestRefPages: async (engine, grant, [ids, keys, hide], { floor }) => {
    const list = (Array.isArray(ids) ? ids : []).filter((v): v is number => typeof v === 'number' && Number.isSafeInteger(v));
    const inGrant = list.length === 0 ? new Set<number>()
      : new Set((await engine.listPageRefsByIds([...new Set(list)])).filter(r => grant.has(r.source_id)).map(r => Number(r.id)));
    const keptIds = list.filter(v => inGrant.has(v));
    const keptKeys = grantedRefs(keys, grant).filter(r => typeof r.slug === 'string').map(r => ({ source_id: r.source_id, slug: r.slug }));
    if (keptIds.length === 0 && keptKeys.length === 0) return empty([]);
    const excludePrivate = hidePrivate(hide, floor);
    return { args: [keptIds, keptKeys, excludePrivate], ...(excludePrivate ? { keep: (row: Raw) => !isPrivatePageForCaller(row) } : {}),
      mapAnswer: async (rows: unknown) => {
        if (!Array.isArray(rows) || rows.length === 0) return rows;
        const pageIds = [...new Set(rows.map(row => Number((row as Raw).id)))];
        const marked = new Set<number>();
        for (const pageId of pageIds) if (await engine.pageAwaitsRederive(pageId)) marked.add(pageId);
        const present = new Set((await engine.listPageRefsByIds(pageIds)).map(r => Number(r.id)));
        return rows.filter(row => present.has(Number((row as Raw).id)) && !marked.has(Number((row as Raw).id)));
      } };
  },
  getWorktreeBinding: oneSource,
  readAdmissionSource: oneSource,
  readSourceIncarnationArchived: oneSource,
  readSourceMembership: (_e, grant, [sourceId, opts, ...rest]) => {
    refuseLock('readSourceMembership', 'source membership', opts, 'source_membership_lock_refused');
    return typeof sourceId === 'string' && grant.has(sourceId) ? run(sourceId, opts, ...rest) : empty(null);
  },
  listSharedSkillPackRoots: (_e, grant, args) => (grant.size > 0 ? { args, keep: row => grant.has(row.source_id as string) } : empty([])),
  readOwnerOnlySourceConfig: (_e, grant, [sourceId, ...rest]) => {
    if (!(typeof sourceId === 'string' && grant.has(sourceId))) {
      throw refusedForm('readOwnerOnlySourceConfig', 'The source config read', 'source_not_granted', 'the source is outside this caller\'s grant');
    }
    return { args: [sourceId, ...rest], mapAnswer: ownerOnlyMark };
  },
  readAccessTokenWriteGrant: (_e, _grant, [id, opts, ...rest]) => {
    ownPrincipal('readAccessTokenWriteGrant', 'token grant', 'legacy_token', id);
    refuseLock('readAccessTokenWriteGrant', 'token grant', opts, 'token_grant_lock_refused');
    return run(id, opts, ...rest);
  },
  readOAuthClientWriteGrant: (_e, _grant, [id, opts, ...rest]) => {
    ownPrincipal('readOAuthClientWriteGrant', 'OAuth client grant', 'oauth_client', id);
    refuseLock('readOAuthClientWriteGrant', 'OAuth client grant', opts, 'oauth_client_grant_lock_refused');
    return run(id, opts, ...rest);
  },
  readWriterSlugFence: (_e, _grant, [principal, ...rest]) => {
    const p = obj(principal);
    ownPrincipal('readWriterSlugFence', 'writer slug fence', p.kind, p.id);
    return run(principal, ...rest);
  },
  readMemoryProposal: async (e, grant, [kind, id, requestId], { route }) => {
    const stdio = await ownStdioReceipts(e, route, kind, id);
    if (!stdio) ownPrincipal('readMemoryProposal', 'memory proposal', kind, id);
    if (grant.size === 0) return empty(null);
    return { args: [kind, id, requestId], mapAnswer: async answer => {
      if (stdio && !(await ownStdioReceipts(e, route, kind, id))) throw principalRefused('readMemoryProposal', 'memory proposal');
      return answer && grant.has((answer as Raw).source_id as string) ? answer : null;
    } };
  },
  listWriteRequestRows: async (e, grant, [kind, id, sourceId, filter], { route }) => {
    const stdio = await ownStdioReceipts(e, route, kind, id);
    if (!stdio) ownPrincipal('listWriteRequestRows', 'write request', kind, id);
    if (typeof sourceId !== 'string' || !grant.has(sourceId)) return empty([]);
    return { args: [kind, id, sourceId, filter], mapAnswer: async answer => {
      if (stdio && !(await ownStdioReceipts(e, route, kind, id))) throw principalRefused('listWriteRequestRows', 'write request');
      return answer;
    } };
  },
  readWriteRequest: async (e, grant, [kind, id, requestId], { route }) => {
    const stdio = await ownStdioReceipts(e, route, kind, id);
    if (!stdio) ownPrincipal('readWriteRequest', 'write request', kind, id);
    if (grant.size === 0) return empty(null);
    return { args: [kind, id, requestId], mapAnswer: async answer => {
      if (stdio && !(await ownStdioReceipts(e, route, kind, id))) throw principalRefused('readWriteRequest', 'write request');
      return answer && grant.has((answer as Raw).source_id as string) ? answer : null;
    } };
  },
  readWriteRequestsByRequestIds: async (e, grant, [kind, id, ...rest], { route }) => {
    const stdio = await ownStdioReceipts(e, route, kind, id);
    if (!stdio) ownPrincipal('readWriteRequestsByRequestIds', 'write request', kind, id);
    if (grant.size === 0) return empty([]);
    return { args: [kind, id, ...rest], mapAnswer: async answer => {
      if (stdio && !(await ownStdioReceipts(e, route, kind, id))) throw principalRefused('readWriteRequestsByRequestIds', 'write request');
      return (answer as Raw[]).filter(row => grant.has(row.source_id as string));
    } };
  },
  // Slice g2 (the six reads that were pending rows): whois and the entity card's name-variant arm read candidates in
  // granted sources under the caller's page policy (quarantined pages stay out with `remote`).
  listExactIdentityCandidates: (_e, grant, [opts, ...rest], { floor }) => {
    const o = obj(opts);
    const sourceIds = narrowList(o.sourceIds, grant);
    return sourceIds.length > 0 ? run({ ...o, sourceIds, remote: { excludePrivate: hidePrivate(obj(o.remote).excludePrivate, floor) } }, ...rest) : empty([]);
  },
  listNameVariantCardCandidates: (_e, grant, [sourceId, q, opts, ...rest], { floor }) =>
    typeof sourceId === 'string' && grant.has(sourceId) ? run(sourceId, variantQuery('listNameVariantCardCandidates', 'The name variant card read', q), privateOff(opts, floor), ...rest) : empty([]),
  // A backlinks target's source (ops/backlinks-paged.ts targetSource): only granted sources whose page the caller may read.
  // A slug longer than any page slug is refused before any read; each granted source is checked once, so the check
  // reads at most MAX_CLAIM_SOURCES (member-claim.ts) refs of at most MAX_SLUG_BYTES each, in bounded batches (readableRefKeys).
  listReferrerTargetSources: async (engine, grant, [slug, sources, ...rest]) => {
    if (typeof slug !== 'string') return empty([]);
    if (Buffer.byteLength(slug, 'utf8') > MAX_SLUG_BYTES) {
      throw refusedForm('listReferrerTargetSources', 'The backlinks target check', 'slug_too_long', `the slug is longer than ${MAX_SLUG_BYTES} bytes`);
    }
    const refs = narrowList(sources, grant).map(source_id => ({ source_id, slug }));
    const readable = await readableRefKeys(engine, grant, refs);
    const kept = refs.filter(r => readable.has(refKey(r))).map(r => r.source_id);
    return kept.length > 0 ? run(slug, kept, ...rest) : empty([]);
  },
  // No member maps a version id to its page, so the server cannot check the caller may read it: a remote caller gets no
  // writer, and ops/admin.ts remoteReasons then quotes every replaced_because (stricter than in process, never wider).
  listVersionReasonWriters: () => empty([]),
  // get_page's fuzzy candidates drop the slugs named here (ops/pages.ts dropPrivateSlugs). The scope is narrowed to the
  // grant, and a slug with no page there that the caller may read is named too, so a slug of another source, a missing
  // slug and a private page in the trash answer alike (fail closed: the caller drops them all); a scope with no granted
  // source names every slug.
  // In process the list is get_page's few fuzzy candidates; a longer list or a longer slug is refused before any read,
  // and the (source, slug) pairs are checked a bounded batch at a time, so a wide grant never makes the owner build
  // every pair at once.
  readPrivateOnlySlugs: (engine, grant, [slugs, scope, ...rest]) => {
    const list = strings(slugs);
    if (list.length > MAX_PRIVATE_SLUGS) {
      throw refusedForm('readPrivateOnlySlugs', 'The private-slug probe', 'too_many_slugs', `the list names more than ${MAX_PRIVATE_SLUGS} slugs`);
    }
    if (list.some(slug => Buffer.byteLength(slug, 'utf8') > MAX_SLUG_BYTES)) {
      throw refusedForm('readPrivateOnlySlugs', 'The private-slug probe', 'slug_too_long', `a slug is longer than ${MAX_SLUG_BYTES} bytes`);
    }
    const s = narrowSources(obj(scope), grant);
    if (!s) return empty(list);
    const sources = Array.isArray(s.sourceIds) ? (s.sourceIds as string[]) : [s.sourceId as string];
    if (sources.length * list.reduce((n, slug) => n + Buffer.byteLength(slug, 'utf8'), 0) > MAX_PROBE_BYTES) {
      throw refusedForm('readPrivateOnlySlugs', 'The private-slug probe', 'probe_too_large', `its source and slug pairs pass ${MAX_PROBE_BYTES} bytes`);
    }
    return { args: [list, s, ...rest], mapAnswer: async (hidden: unknown) => {
      const readable = await readableSlugs(engine, sources, list);
      const named = new Set(strings(hidden));
      for (const slug of list) if (!readable.has(slug)) named.add(slug);
      return list.filter(slug => named.has(slug)).filter((slug, i, all) => all.indexOf(slug) === i);
    } };
  },
  // A remote write's page check (persistence/page-visibility.ts authorizePageVisibility). A source outside the grant is
  // refused, which that caller reads as no probe and then as owner-only (sourceIsOwnerOnly refuses too), so it fails
  // closed. Within the grant the two brain-wide bits answer true (the caller then looks them up for its own writer).
  readWriteVisibilityProbe: (_e, grant, [sourceId, ...rest]) => {
    if (!(typeof sourceId === 'string' && grant.has(sourceId))) {
      throw refusedForm('readWriteVisibilityProbe', 'The write visibility probe', 'source_not_granted', 'the source is outside this caller\'s grant');
    }
    return { args: [sourceId, ...rest], mapAnswer: (answer: unknown) => (answer && typeof answer === 'object' ? { ...(answer as Raw), any_labelled: true, owner_only_any: true } : answer) };
  },
  // Slice g3 (the sixteen reads that were pending rows, group D): a read by a slug, a prefix or a title answers only pages
  // the caller may read in a granted source. A limited slug read checks its slugs first (slugProbe); the unlimited list reads
  // drop the rows of unreadable pages after the read, so none displaces a readable one; six take the policy in the read.
  findExactBasenameCandidates: slugProbe('findExactBasenameCandidates', 'The basename check'),
  readLiveSlugs: slugProbe('readLiveSlugs', 'The live slug check'),
  listLivePageTitles: sourceRows('listLivePageTitles', 'The page title list read', []),
  listPageAliasNames: sourceRows('listPageAliasNames', 'The page alias name read', []),
  // The page policy of these six runs in the read itself (the trailing privacy argument is always `caller`, whatever the
  // client sent), before the ranking and the limit: a page the caller may not read cannot take a place, move a count or
  // be named, and the policy check and the data read are one snapshot.
  readPrefixCandidates: (_e, grant, [sourceId, q]) => {
    if (typeof sourceId !== 'string' || !grant.has(sourceId)) return empty([]);
    const what = 'The prefix candidate read';
    const asked = recordArg('readPrefixCandidates', what, q, 'query');
    let patterns: Raw;
    if ('patterns' in asked) patterns = { patterns: boundedPatterns('readPrefixCandidates', what, 'patterns', asked.patterns) };
    else {
      const pattern = textArg('readPrefixCandidates', what, asked.pattern, 'pattern');
      if (Buffer.byteLength(pattern, 'utf8') > MAX_SLUG_BYTES) {
        throw refusedForm('readPrefixCandidates', what, 'pattern_too_long', `the pattern is longer than ${MAX_SLUG_BYTES} bytes`);
      }
      patterns = { pattern };
    }
    return run(sourceId, { ...patterns, privacy: 'caller', countSources: [...grant] });
  },
  readPrefixTitleMatches: (_e, grant, [sourceId, patterns, title]) => {
    if (typeof sourceId !== 'string' || !grant.has(sourceId)) return empty([]);
    const kept = boundedPatterns('readPrefixTitleMatches', 'The prefix title read', 'patterns', patterns);
    return run(sourceId, kept, textArg('readPrefixTitleMatches', 'The prefix title read', title, 'title'), 'caller');
  },
  readSeedTitleSlugs: (_e, grant, [sourceId, types, title]) => {
    if (typeof sourceId !== 'string' || !grant.has(sourceId)) return empty([]);
    const kept = boundedPatterns('readSeedTitleSlugs', 'The seed title read', 'types', types);
    return run(sourceId, kept, textArg('readSeedTitleSlugs', 'The seed title read', title, 'title'), 'caller');
  },
  readPageAliasRows: sourcesRows('readPageAliasRows', 'The page alias read'),
  readTextMentionPages: sourcesRows('readTextMentionPages', 'The text-mention read', true),
  readPageTitle: policyPage,
  readPageReferenceDate: policyPage,
  readEntityIdentityIdsForPages: (engine, grant, [pages, ...rest]) => {
    if (!Array.isArray(pages)) throw refusedForm('readEntityIdentityIdsForPages', 'The identity read', 'invalid_argument', 'the pages argument is not a list');
    // Only the two fields the read names go on to the store.
    const kept = pages
      .filter((p): p is Raw => typeof p === 'object' && p !== null && typeof (p as Raw).sourceId === 'string' && typeof (p as Raw).slug === 'string' && grant.has((p as Raw).sourceId as string))
      .map(p => ({ sourceId: p.sourceId as string, slug: p.slug as string }));
    // The store reads every listed source with every listed slug, so the bounds of the alias read hold here too.
    const reads = new Set(kept.map(p => p.sourceId as string)).size;
    boundedListSlugs('readEntityIdentityIdsForPages', 'The identity read', kept.map(p => p.slug), reads, true);
    return kept.length > 0
      ? { args: [kept, ...rest], mapAnswer: async (rows: unknown) => groupIdsOfTheAnswer(await readableRows(engine, grant, rows, row => ({ source_id: String((row as Raw).source_id), slug: slugOf(row) }))) }
      : empty([]);
  },
  // The entity page must be one the caller may read, else its title and the pages that name it stay unsaid; the anchored
  // pages are then the ones it may read, taken before the order and the limit; a link anchors a page only when the page that
  // authored it is one the caller may read in its grant (the grant goes with the call).
  readEntityAnchoredPages: (_e, grant, [sourceId, entitySlug]) =>
    (typeof sourceId === 'string' && grant.has(sourceId) && typeof entitySlug === 'string' && Buffer.byteLength(entitySlug, 'utf8') <= MAX_SLUG_BYTES
      ? run(sourceId, entitySlug, 'caller', [...grant])
      : empty({ entity: null, pages: [] })),
  // A prefix directory is named only by a page the caller may read: the page policy runs in the read itself, so the
  // two directories it answers are never taken by private ones.
  readPrefixDirs: (_e, grant, [sourceId, patterns]) => {
    if (typeof sourceId !== 'string' || !grant.has(sourceId)) return empty([]);
    return run(sourceId, boundedPatterns('readPrefixDirs', 'The prefix directory read', 'patterns', patterns), 'caller');
  },
  // The caller-scoped form of the same read (excludePrivate: the page policy the call is under).
  listNameVariantCandidates: async (engine, grant, [sourceId, q], { floor }) =>
    (typeof sourceId === 'string' && grant.has(sourceId) ? empty(await engine.listVisibleNameVariantCandidates(sourceId, variantQuery('listNameVariantCandidates', 'The name variant read', q), { excludePrivate: hidePrivate(undefined, floor) })) : empty([])),
  // The store judges each event in the read itself (`remote`, page and link events only, and `grantedSources`: a link to or from a page of a source outside the grant is hidden: belief/history.ts remoteVisibleBeliefRows, in
  // engine-sql/trust-tier-reads.ts and the Rust store), before the limit and the cursor apply. A hidden event takes no place in the page,
  // moves no cursor and leaves no marker, so a subject key, key list, time window or cursor that holds only hidden events answers
  // as one that matches nothing. A slug that names a page the caller may not read, or a source outside its grant, answers as a page
  // with no history does. The server forces `remote` whatever the client sent (a `takesHolders` has no effect: no take event is read), and keeps the same rule over the
  // rows it gets back (defence in depth; it drops none).
  readBeliefHistoryRows: async (engine, grant, [spec]) => {
    const asked = recordArg('readBeliefHistoryRows', 'The belief history read', spec, 'query');
    if (typeof asked.sourceId !== 'string' || !grant.has(asked.sourceId)) return empty([]);
    if (asked.slug !== null && asked.slug !== undefined) {
      if (typeof asked.slug !== 'string' || Buffer.byteLength(asked.slug, 'utf8') > MAX_SLUG_BYTES) return empty([]);
      const page = { source_id: asked.sourceId, slug: asked.slug };
      if (!(await readableRefKeys(engine, grant, [page])).has(refKey(page))) return empty([]);
    }
    const limit = typeof asked.limit === 'number' && Number.isFinite(asked.limit) ? Math.min(Math.max(Math.trunc(asked.limit), 1), 10_000) : 1000;
    const rows = await engine.readBeliefHistoryRows({ ...beliefQuery(asked), sourceId: asked.sourceId, limit, remote: true, grantedSources: [...grant] } as never) as unknown as Array<Raw & RemoteBeliefRowFields>;
    return empty(await remoteVisibleBeliefRows(engine, rows));
  },
  scanExactBatch: (_e, grant, [opts, ...rest], { floor }) => {
    const o = obj(opts);
    const s = narrowSources(o, grant);
    if (s) return run({ ...s, excludePrivate: hidePrivate(o.excludePrivate, floor), remote: true }, ...rest);
    // A scope that reads no page answers no rows; null stays the answer for a phrase with no searchable word.
    return empty(typeof o.phrase === 'string' && phrasePattern(o.phrase) ? [] : null);
  },
};

/** The member wrapped in its scope for a remote caller, or undefined when the member is not in the table. */
export function remoteArgScope(engine: object, member: string, plain: Member, isRemote: () => boolean, route: CallRoute = 'served'): Member | undefined {
  const scope = Object.hasOwn(ARG_SCOPES, member) ? ARG_SCOPES[member]! : undefined;
  if (!scope) return undefined;
  return async (...args) => {
    if (!isRemote()) return plain(...args);
    // A call with no claim names no grant: every scope gives the closed answer for the empty grant.
    const grant = grantedSources() ?? new Set<string>();
    // The arguments of the call are bounded before any scope reads for it, with a grant or without one.
    boundedClientLists(member, args);
    // The brain's remote read policy for the caller, resolved once per call (no page is read with no granted source).
    const floor = grant.size > 0 ? await resolveExcludePrivatePages(engine as BrainEngine, true) : true;
    const verdict = await scope(engine as BrainEngine, grant, args, { route, floor });
    if ('empty' in verdict) return verdict.empty;
    if (grant.size === 0) throw new Error(`the ${member} scope ran a read with no granted source`);
    const read = await plain(...verdict.args);
    const { keep, mapRow, mapAnswer } = verdict;
    const rows = keep && Array.isArray(read) ? read.filter(row => keep(row as Raw)) : read;
    const mapped = mapRow && Array.isArray(rows) ? rows.map(row => mapRow(row as Raw)) : rows;
    return mapAnswer ? mapAnswer(mapped) : mapped;
  };
}
