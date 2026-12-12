/**
 * The brain server's per-member policy for a remote caller's engine member call over the served wire. It runs on both
 * call paths: an ordinary call frame (owner-ipc/server.ts) and a call inside a transaction the caller holds
 * (served/session-calls.ts), against the engine or the transaction handle the call runs on, so no path skips it.
 *
 * The side write a remote caller may make (owner-ipc/routes.ts OWNER_IPC_REMOTE_SIDE_WRITES, ruled 2026-11-26):
 * `bumpPageRetrievals`, the usage stamp a remote read makes in process too, and `insertRetrievalEvents`, the retrieval event
 * a remote answer records for its caller (checked in retrieval-event-policy.ts: the call's claim, the pages it may read,
 * no other client's answer id).
 *
 * A stateful remote delta's session cursor (`readDeltaSessionRow`, `upsertSessionState` and the two session GC members) is bound
 * to the caller's own source and session namespace (session-state-policy.ts).
 *
 * The stamp feeds ranking and sampling (search stale-bias, brainstorm sampling, volunteered context), so a forged stamp
 * could move what other callers see. The brain server therefore stamps only page ids the caller may read: it resolves each
 * id to its page and checks it against the caller's read scope: its page must be in the source grant of the call's member claim
 * (remote-arg-scope.ts pageIdRefsInGrant) and readable to the caller (persistence/page-visibility.ts remotePageAccess, under the
 * caller's access record and remote mark, which the served session set for this call). A list of more than MAX_PAGE_IDS ids is
 * refused before any lookup, ids are looked up ID_BATCH at a time, and a cancelled call stops between batches. Three reads
 * (readPageRevisionAttribution, readPageTitlesById, readReferrerRecordPages) are `strict`: the page must be in a source the claim
 * grants, with no exception for the default core block. One id that names no page the
 * caller may read refuses the whole call with `permission_denied`, and nothing is stamped. The same page-id pre-check guards
 * the reads keyed by page ids the client chose (PAGE_ID_GUARDS), with reason `read_out_of_scope`, and the reads keyed by fact
 * ids the client chose (served/remote-fact-guard.ts) check each id against the facts the caller may read the same way. The guest marks read
 * also admits a soft-deleted page the caller may read.
 *
 * One member answers by its output, not by page ids: `nextLivePageAfter` (served/remote-scan-guard.ts) steps past pages the caller
 * may not read. `readAccessMembers` (which answers one member by id and refuses the list and email forms, as they would hand a
 * remote caller the member directory) is a scope of served/remote-identity-scope.ts, in ARG_SCOPES.
 *
 * The members whose page privacy, fact visibility, sources or row locks come from arguments the client chose
 * (served/remote-arg-scope.ts ARG_SCOPES: getPage and the members of the A1 pin file that slices g0 to g4 guard) run with the
 * server's page policy and the claim's source grant instead; a page id or ref outside that grant is left out.
 *
 * One snapshot (M11): in multi-user mode a guarded member a remote caller
 * reaches on an ordinary frame (the engine itself, not a transaction it holds) runs its check and its read in one read-only
 * transaction (`inOneSnapshot`), so a page hidden after the check is not read. The transaction always rolls back
 * (optimistic-transaction.ts `withRollbackOnly`): nothing commits, no commit position moves, no write conflict runs it again
 * (a read of a key another transaction holds on its run again fails `write_conflict`, a named loss), and no writer is held.
 * A call inside a transaction the caller holds (served/session-calls.ts) already reads that transaction's one snapshot. The
 * two side writes (OWNER_IPC_REMOTE_SIDE_WRITES) keep their check and their write in two snapshots: a page hidden in between
 * can still be stamped or recorded once (a named loss). With multi-user mode off no member principal exists, so the call runs
 * as before.
 * Two reads whose rows name pages with no page-policy predicate (served/remote-output-guard.ts, Ask B) run and come back
 * cut to the pages the caller may read: the recall fence's quoted page matches and the version history's page rows.
 *
 * Under a caller credential's trust floor (served/remote-trust-floor.ts, follow-ups D and D2), a remote read the server
 * cannot run under that floor is refused before every guard above, and the reads whose floor is an argument the client
 * chose run with the credential's floor raised into the arguments the member itself receives, after every guard above
 * has rewritten them, so no guard's rewrite can drop it.
 *
 * A member key's source-registry and config reads (served/remote-registry-guard.ts) are cut to its grant and to the
 * config keys a member may read.
 *
 * A remote member's page snapshot read always runs under the page policy, in a transaction it holds too. In process a
 * read inside a write transaction answers the raw row so a write can read back what it saved (store-members/pages.ts
 * pageScope). A remote caller cannot write inside a transaction it holds, and a `begin` frame that leaves `read_only` out
 * still opens one for writing here, so without this the member would read a private page by asking in such a transaction.
 *
 * A local `--as <member>` preview (no remote mark, a caller access record with `applyRemoteReadPolicy`) gets the page-id pre-check, the
 * scan step and the one snapshot on the read members too (`readsAs`), cut to the member's own source floor since it has no claim
 * and no grant; a side write and every other member keep the remote mark alone.
 * A local caller's call, and every member off the table, runs unchanged.
 */
import { opError } from '../../ops/contract.ts';
import { isRemoteCaller } from '../../remote-caller.ts';
import { inNonOwnerMemberSession } from '../store-members/private-provenance.ts';
import { requestSignal, throwIfRequestAborted } from '../../request-signal.ts';
import type { BrainEngine } from '../../engine.ts';
import { retrievalEventPolicy } from './retrieval-event-policy.ts';
import { sessionStatePolicy } from './session-state-policy.ts';
import { nextReadablePage } from './remote-scan-guard.ts';
import { grantedSources, pageIdRefsInGrant, remoteArgScope, type CallRoute } from './remote-arg-scope.ts';
import { remoteFactIdGuard } from './remote-fact-guard.ts';
import { OWNER_IPC_REMOTE_READS, OWNER_IPC_REMOTE_SIDE_WRITES } from '../owner-ipc/routes.ts';
import { currentCallerAccess, isPrivatePageForCaller, readsAsRemoteCaller, resolveExcludePrivatePages } from '../../search/private-visibility.ts';
import { boundMemberId, hiddenPersonalSources } from '../../access/member-sources.ts';
import { withRollbackOnly } from '../optimistic-transaction.ts';
import { remoteTrustFloor, remoteTrustFloorGate } from './remote-trust-floor.ts';
import { remoteRegistryGuard } from './remote-registry-guard.ts';
import { remoteOutputGuard } from './remote-output-guard.ts';

type Member = (...args: unknown[]) => Promise<unknown>;
/** The page ids one call names, read from its arguments; a value that is not a list of safe integers is refused. */
type PageIds = (args: readonly unknown[]) => unknown;

/**
 * The page-id pre-check: every page id the call names must name a page the caller may read, else the whole call is
 * refused with `permission_denied` and nothing runs. An empty id list runs the member (its own empty answer).
 */
interface PageIdGuard { ids: PageIds; reason: string; what: string; deleted?: true; strict?: true }

/**
 * At most this many ids in one page-id guarded call, and this many in one lookup (a GUESS: the same bound as the pair
 * lists of remote-arg-scope.ts, MAX_LISTED_PAIRS and PAIR_BATCH; the callers send the pages of one search or one record
 * list, a few hundred at most). A longer list is refused before any lookup; the lookup runs a batch at a time.
 */
const MAX_PAGE_IDS = 16384;
const ID_BATCH = 1024;

const one: PageIds = args => [args[0]];
const list: PageIds = args => args[0];
const read = (what: string, ids: PageIds): PageIdGuard => ({ ids, reason: 'read_out_of_scope', what });
/** A read of a page the claim's grant holds, with no exception for the default core block (the three reads of slice g4). */
const strict = (what: string, ids: PageIds): PageIdGuard => ({ ...read(what, ids), strict: true });

/** The closed guard table: members a remote caller reaches whose answer is keyed by page ids the client chose. */
const PAGE_ID_GUARDS: Readonly<Record<string, PageIdGuard>> = {
  bumpPageRetrievals: { ids: list, reason: 'stamp_out_of_scope', what: 'The retrieval stamp' },
  readPageFeedbackWeights: read('The feedback weights read', list),
  readBriefPageVersions: read('The page versions read', one),
  readPageDateFieldsByIds: read('The page dates read', list),
  readSegmentedPageHead: read('The segmented page head read', one),
  readSegmentedVersionBodyBytes: read('The segmented body size read', one),
  readBodyManifestMeta: read('The body manifest read', one),
  readBodyManifestRows: read('The body manifest read', one),
  // A guest mark rides on a soft-deleted page the caller may read too, as get_page include_deleted reads it.
  readGuestMarks: { ...read('The guest marks read', list), deleted: true },
  readOldestVersionAttribution: read('The first-writer attribution read', one),
  readPageRevisionAttribution: strict('The page revision attribution read', one),
  readPageTitlesById: strict('The page titles read', list),
  readReferrerRecordPages: strict('The referrer record pages read', list),
};

/**
 * Whether `member`'s read rule applies to this call: a remote caller's, or a local `--as <member>` preview's. The preview keeps
 * the local write route (its remote mark is off) and carries the member's read policy in its caller access record, which
 * rides every owner-socket and served-wire call. Only a read member is read as the preview's member: a side write
 * (`bumpPageRetrievals`) and every member outside OWNER_IPC_REMOTE_READS keep the remote mark alone.
 */
const readsAs = (member: string): boolean => isRemoteCaller() || (readsAsRemoteCaller() && OWNER_IPC_REMOTE_READS.has(member));

/** A --as preview's own source floor (it has no claim and no grant): the refs among `refs` whose source is not another member's personal source; the owner keeps all. */
async function previewFloor(engine: BrainEngine, refs: readonly { source_id: string; slug: string }[]): Promise<Set<string>> {
  const key = (r: { source_id: string; slug: string }): string => `${r.source_id}\u0000${r.slug}`;
  const access = currentCallerAccess();
  if (access.owner) return new Set(refs.map(key));
  const hidden = await hiddenPersonalSources(engine, [...new Set(refs.map(r => r.source_id))], boundMemberId(access.identity) ?? '', false);
  return new Set(refs.filter(r => !hidden.has(r.source_id)).map(key));
}

/**
 * The owner's call target for `member` on `engine` (the engine or a transaction handle): the remote caller's check first,
 * else the member itself. `route` is how the call came (the served wire unless the owner socket says otherwise).
 */
export function remoteMemberPolicy(engine: object, member: string, method: Member, route: CallRoute = 'served', memberKey = false): Member {
  const guarded = guardedCall(engine, member, method, route, memberKey);
  if (OWNER_IPC_REMOTE_SIDE_WRITES.has(member)) return guarded;
  // Refuse an unfilterable credential-floor read before even inspecting the engine's snapshot capability.
  return remoteTrustFloorGate(member, (...args) => (oneSnapshot(engine, member)
    ? inOneSnapshot(engine as BrainEngine, tx => guardedCall(tx, member, method, route, memberKey)(...args))
    : guarded(...args)), isRemoteCaller);
}

/**
 * True when a remote caller's guarded call on `engine` runs in one snapshot: multi-user mode (the only mode with member
 * principals), on the engine itself (a transaction handle already reads one snapshot).
 */
function oneSnapshot(engine: object, member: string): boolean {
  const e = engine as { multiuser?: unknown; _txScope?: unknown };
  return readsAs(member) && e.multiuser === true && e._txScope == null;
}

/**
 * Runs `run` once on a read-only transaction of `engine` that always rolls back (optimistic-transaction.ts
 * `withRollbackOnly`), so the check and the read share one snapshot and nothing commits. `run`'s own answer or error is the
 * result: a read that meets another transaction's key lock ends `write_conflict` and is not run again.
 */
function inOneSnapshot(engine: BrainEngine, run: (tx: BrainEngine) => Promise<unknown>): Promise<unknown> {
  return engine.transaction(run, withRollbackOnly({ signal: requestSignal() }));
}

/** Both guard families run inside the same admission snapshot; the trust gate runs before all reads. */
function guardedCall(engine: object, member: string, method: Member, route: CallRoute, memberKey: boolean): Member {
  const floored = remoteTrustFloor(member, (...args) => method.apply(engine, args), isRemoteCaller);
  const scoped = guardedMember(engine, member, floored, route) ?? floored;
  const registry = remoteRegistryGuard(engine, member, scoped, memberKey);
  return remoteTrustFloorGate(member, registry ?? scoped, isRemoteCaller);
}

/** The checks of a member a remote caller reaches for its own rows: its retrieval event, or its delta session cursor (session-state-policy.ts). */
function sideWritePolicy(engine: object, member: string, plain: Member, isRemote: () => boolean): Member | undefined {
  if (member === 'insertRetrievalEvents') return retrievalEventPolicy(engine, plain, isRemote);
  if (member === 'upsertSessionState') return sessionStatePolicy(member, plain, isRemote);
  if (member === 'ageOutSessionState') return sessionStatePolicy(member, plain, isRemote);
  if (member === 'capSessionStatePerClient') return sessionStatePolicy(member, plain, isRemote);
  if (member === 'readDeltaSessionRow') return sessionStatePolicy(member, plain, isRemote);
  return undefined;
}

function guardedMember(engine: object, member: string, plain: Member, route: CallRoute): Member | undefined {
  const sideWrite = sideWritePolicy(engine, member, plain, isRemoteCaller);
  if (sideWrite) return sideWrite;
  // The page policy, whatever transaction carries the read and whatever flag the client sent (see the header).
  if (member === 'readPageSnapshot') {
    const read = plain;
    plain = (...args) => (readsAsRemoteCaller() && inNonOwnerMemberSession()
      ? read(args[0], { ...(args[1] as object | undefined), excludePrivate: true }, ...args.slice(2)) : read(...args));
  }
  const scoped = remoteArgScope(engine, member, plain, isRemoteCaller, route);
  if (scoped) return scoped;
  // Output-aware guards (served/remote-scan-guard.ts): the answer, not the arguments, is checked.
  if (member === 'nextLivePageAfter') return (...args) => (isRemoteCaller() ? nextReadablePage(engine, plain)(...args)
    : readsAs(member) ? nextReadablePage(engine, plain, refs => previewFloor(engine as BrainEngine, refs))(...args) : plain(...args));
  // The fact-id pre-check (served/remote-fact-guard.ts): memory_recall's date and own-page reads name fact ids the client chose.
  const factGuarded = remoteFactIdGuard(engine, member, plain, isRemoteCaller);
  // Output guards (served/remote-output-guard.ts, Ask B): rows that name pages are cut to the pages the caller may read.
  const outputGuarded = remoteOutputGuard(engine, member, factGuarded ?? plain, plain, isRemoteCaller);
  if (outputGuarded) return outputGuarded;
  if (factGuarded) return factGuarded;
  const guard = Object.hasOwn(PAGE_ID_GUARDS, member) ? PAGE_ID_GUARDS[member]! : undefined;
  if (!guard) return undefined;
  return async (...args) => {
    const remote = isRemoteCaller();
    if (!remote && !readsAs(member)) return plain(...args);
    const raw = guard.ids(args);
    const ids = Array.isArray(raw) ? (raw as unknown[]) : [raw];
    if (!ids.every(id => typeof id === 'number' && Number.isSafeInteger(id))) throw refused(member, guard, ids.length, 'an id is not a page id');
    if (ids.length === 0) return plain(...args);
    if (ids.length > MAX_PAGE_IDS) throw refused(member, guard, ids.length, `it names more than ${MAX_PAGE_IDS} ids`, 'too_many_ids');
    const typed = engine as BrainEngine;
    // A page outside the claim's grant is refused even when the page policy lets the caller read it (pageIdRefsInGrant:
    // only the default core block counts too, for a caller with no allowlist; a call with no claim reads no page). A strict
    // guard has no core exception: the page's source must be one the claim grants.
    const listed = await listRefs(typed, [...new Set(ids as number[])]);
    const granted = grantedSources();
    // A --as preview has no claim and no grant: its source floor is the member's (personal sources of another member cut).
    const floor = remote ? null : await previewFloor(typed, listed);
    const refs = floor ? listed.filter(r => floor.has(`${r.source_id}\u0000${r.slug}`))
      : guard.strict ? listed.filter(r => granted?.has(r.source_id)) : await pageIdRefsInGrant(typed, listed);
    const { remotePageAccess } = await import('../../persistence/page-visibility.ts');
    throwIfRequestAborted();
    const { readable } = await remotePageAccess(typed, refs.map(r => ({ source_id: r.source_id, slug: r.slug })));
    const allowed = new Set(refs.filter(r => readable.has(`${r.source_id}\u0000${r.slug}`)).map(r => Number(r.id)));
    if (guard.deleted) for (const id of await readableDeleted(typed, (ids as number[]).filter(id => !allowed.has(id)), remote)) allowed.add(id);
    const outside = (ids as number[]).filter(id => !allowed.has(id)).length;
    if (outside > 0) throw refused(member, guard, ids.length, `${outside} of the ids name no page the caller may read`);
    throwIfRequestAborted();
    if (member === 'readBriefPageVersions') return readableVersions(typed, refs[0]!, await plain(...args));
    return plain(...args);
  };
}

/** The refs of the pages `ids` name, looked up ID_BATCH ids at a time; a cancelled call stops before its next batch. */
async function listRefs(engine: BrainEngine, ids: readonly number[]): ReturnType<BrainEngine['listPageRefsByIds']> {
  const out: Awaited<ReturnType<BrainEngine['listPageRefsByIds']>> = [];
  for (let at = 0; at < ids.length; at += ID_BATCH) {
    throwIfRequestAborted();
    out.push(...await engine.listPageRefsByIds(ids.slice(at, at + ID_BATCH)));
  }
  return out;
}

/**
 * The ids among `ids` (each outside the live read check) whose page, live or soft-deleted, the caller may read: the
 * guest ref pages read under its server scope (remote-arg-scope.ts: the claim's grant, the caller's remote read policy
 * and own page check), the rule a guest stamp reads in process (guests/stamp-readable.ts). A `--as` preview has no claim
 * and no grant, so it reads them under its own floor instead: not another member's personal source, and the member's page
 * privacy (the same decision the live pages of the guard take).
 */
async function readableDeleted(engine: BrainEngine, ids: number[], remote: boolean): Promise<number[]> {
  if (ids.length === 0) return [];
  const unique = [...new Set(ids)];
  if (remote) {
    const scoped = remoteArgScope(engine, 'readGuestRefPages', (...args) => engine.readGuestRefPages(...(args as Parameters<BrainEngine['readGuestRefPages']>)), () => true)!;
    return ((await scoped(unique, [], false)) as Array<{ id: number | string }>).map(r => Number(r.id));
  }
  const listed = await listRefs(engine, unique);
  const floor = await previewFloor(engine, listed);
  const inFloor = listed.filter(r => floor.has(`${r.source_id}\u0000${r.slug}`)).map(r => Number(r.id));
  if (inFloor.length === 0) return [];
  const excludePrivate = await resolveExcludePrivatePages(engine, false);
  const rows = await engine.readGuestRefPages(inFloor, [], excludePrivate);
  const readable: number[] = [];
  for (const r of rows) {
    // As the remote scope does (remote-arg-scope.ts readGuestRefPages): a page awaiting re-derivation is not read.
    if (!(excludePrivate && isPrivatePageForCaller(r)) && !await engine.pageAwaitsRederive(Number(r.id))) readable.push(Number(r.id));
  }
  return readable;
}

/**
 * The page versions read answers a page the caller may read, but a snapshot carries its own privacy: a private draft of
 * a page made public later must not cross. The rows stop before the first snapshot the caller's own versions read
 * (getVersions with the caller's privacy) does not list, so the brief's newest-first walk sees only readable history.
 */
async function readableVersions(engine: BrainEngine, ref: { source_id: string; slug: string }, rows: unknown): Promise<unknown> {
  if (!Array.isArray(rows) || rows.length === 0) return rows;
  const visible = await engine.getVersions(ref.slug, { sourceId: ref.source_id, excludePrivate: true, includeBody: false });
  const ids = new Set(visible.map(v => Number(v.id)));
  const firstHidden = rows.findIndex(r => !ids.has(Number((r as { id?: unknown }).id)));
  return firstHidden === -1 ? rows : rows.slice(0, firstHidden);
}

function refused(member: string, guard: PageIdGuard, count: number, why: string, reason = guard.reason): Error {
  const stamp = guard.reason === 'stamp_out_of_scope';
  return opError('permission_denied', `${guard.what} was refused: ${why}, so nothing ${stamp ? 'was stamped' : 'was read'}.`,
    stamp ? 'A remote caller stamps only pages it read; this is a client bug if it repeats.'
      : 'A remote caller reads only pages it may read; this is a client bug if it repeats.',
    { reason, retryable: false, detail: `member=${member} via=served ids=${count} ${stamp ? 'written' : 'read'}=nothing` });
}
