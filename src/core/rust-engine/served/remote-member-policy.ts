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
 * also admits a soft-deleted page the caller may read (coordinator ruling EMBER-L3-g1-cap:1313-PST, note 3a).
 *
 * One member answers by its output, not by page ids: `nextLivePageAfter` (served/remote-scan-guard.ts) steps past pages the caller
 * may not read. `readAccessMembers` (which answers one member by id and refuses the list and email forms, as they would hand a
 * remote caller the member directory) is a scope of served/remote-identity-scope.ts, in ARG_SCOPES.
 *
 * The members whose page privacy, fact visibility, sources or row locks come from arguments the client chose
 * (served/remote-arg-scope.ts ARG_SCOPES: getPage and the members of the A1 pin file that slices g0 to g4 guard) run with the
 * server's page policy and the claim's source grant instead; a page id or ref outside that grant is left out.
 *
 * One snapshot (M11, coordinator ruling EMBER-L3-M11-A:2355-PST, fix A): in multi-user mode a guarded member a remote caller
 * reaches on an ordinary frame (the engine itself, not a transaction it holds) runs its check and its read in one read-only
 * transaction (`inOneSnapshot`), so a page hidden after the check is not read. The transaction always rolls back: nothing
 * commits, no commit position moves, no write conflict runs it again, and no writer is held. A call inside a transaction the
 * caller holds (served/session-calls.ts) already reads that transaction's one snapshot. The two side writes
 * (OWNER_IPC_REMOTE_SIDE_WRITES) keep their check and their write in two snapshots: a page hidden in between can still be
 * stamped or recorded once (a named loss). With multi-user mode off no member principal exists, so the call runs as before.
 *
 * A local caller's call, and every member off the table, runs unchanged.
 */
import { opError } from '../../ops/contract.ts';
import { isRemoteCaller } from '../../remote-caller.ts';
import { requestSignal, throwIfRequestAborted } from '../../request-signal.ts';
import type { BrainEngine } from '../../engine.ts';
import { retrievalEventPolicy } from './retrieval-event-policy.ts';
import { nextReadablePage } from './remote-scan-guard.ts';
import { grantedSources, pageIdRefsInGrant, remoteArgScope, type CallRoute } from './remote-arg-scope.ts';
import { remoteFactIdGuard } from './remote-fact-guard.ts';
import { OWNER_IPC_REMOTE_SIDE_WRITES } from '../owner-ipc/routes.ts';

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
 * The owner's call target for `member` on `engine` (the engine or a transaction handle): the remote caller's check first,
 * else the member itself. `route` is how the call came (the served wire unless the owner socket says otherwise).
 */
export function remoteMemberPolicy(engine: object, member: string, method: Member, route: CallRoute = 'served'): Member {
  const guarded = guardedCall(engine, member, method, route);
  if (!guarded) return (...args) => method.apply(engine, args);
  if (OWNER_IPC_REMOTE_SIDE_WRITES.has(member)) return guarded;
  return (...args) => (oneSnapshot(engine)
    ? inOneSnapshot(engine as BrainEngine, tx => guardedCall(tx, member, method, route)!(...args))
    : guarded(...args));
}

/**
 * True when a remote caller's guarded call on `engine` runs in one snapshot: multi-user mode (the only mode with member
 * principals), on the engine itself (a transaction handle already reads one snapshot).
 */
function oneSnapshot(engine: object): boolean {
  const e = engine as { multiuser?: unknown; _txScope?: unknown };
  return isRemoteCaller() && e.multiuser === true && e._txScope == null;
}

/**
 * Runs `run` once on a read-only transaction of `engine` and always rolls it back (the callback ends by throwing `end`), so
 * the check and the read share one snapshot and nothing commits. `run`'s own answer or error is the result; a second run
 * (the store running the callback again) is never made.
 */
async function inOneSnapshot(engine: BrainEngine, run: (tx: BrainEngine) => Promise<unknown>): Promise<unknown> {
  const end = new Error('one snapshot read ended');
  let outcome: { ok: true; value: unknown } | { ok: false; error: unknown } | undefined;
  try {
    await engine.transaction(async (tx) => {
      if (!outcome) {
        try { outcome = { ok: true, value: await run(tx) }; } catch (error) { outcome = { ok: false, error }; }
      }
      throw end;
    }, { readOnly: true, signal: requestSignal() });
  } catch (error) {
    if (error !== end || !outcome) throw error;
  }
  if (!outcome) throw end;
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

/** The remote caller's check for `member` on `engine`, or undefined when the member has none (it runs unchanged). */
function guardedCall(engine: object, member: string, method: Member, route: CallRoute): Member | undefined {
  const plain: Member = (...args) => method.apply(engine, args);
  if (member === 'insertRetrievalEvents') return retrievalEventPolicy(engine, plain, isRemoteCaller);
  const scoped = remoteArgScope(engine, member, plain, isRemoteCaller, route);
  if (scoped) return scoped;
  // Output-aware guards (served/remote-scan-guard.ts): the answer, not the arguments, is checked.
  if (member === 'nextLivePageAfter') return (...args) => (isRemoteCaller() ? nextReadablePage(engine, plain)(...args) : plain(...args));
  // The fact-id pre-check (served/remote-fact-guard.ts): memory_recall's date and own-page reads name fact ids the client chose.
  const factGuarded = remoteFactIdGuard(engine, member, plain, isRemoteCaller);
  if (factGuarded) return factGuarded;
  const guard = Object.hasOwn(PAGE_ID_GUARDS, member) ? PAGE_ID_GUARDS[member]! : undefined;
  if (!guard) return undefined;
  return async (...args) => {
    if (!isRemoteCaller()) return plain(...args);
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
    const refs = guard.strict ? listed.filter(r => granted?.has(r.source_id)) : await pageIdRefsInGrant(typed, listed);
    const { remotePageAccess } = await import('../../persistence/page-visibility.ts');
    throwIfRequestAborted();
    const { readable } = await remotePageAccess(typed, refs.map(r => ({ source_id: r.source_id, slug: r.slug })));
    const allowed = new Set(refs.filter(r => readable.has(`${r.source_id}\u0000${r.slug}`)).map(r => Number(r.id)));
    if (guard.deleted) for (const id of await readableDeleted(typed, (ids as number[]).filter(id => !allowed.has(id)))) allowed.add(id);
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
 * and own page check), the rule a guest stamp reads in process (guests/stamp-readable.ts).
 */
async function readableDeleted(engine: BrainEngine, ids: number[]): Promise<number[]> {
  if (ids.length === 0) return [];
  const scoped = remoteArgScope(engine, 'readGuestRefPages', (...args) => engine.readGuestRefPages(...(args as Parameters<BrainEngine['readGuestRefPages']>)), () => true)!;
  return ((await scoped([...new Set(ids)], [], false)) as Array<{ id: number | string }>).map(r => Number(r.id));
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
