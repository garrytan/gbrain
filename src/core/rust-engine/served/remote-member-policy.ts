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
 * id to its page and checks it against the caller's read scope (persistence/page-visibility.ts remotePageAccess, under the
 * caller's access record and remote mark, which the served session set for this call). One id that names no page the
 * caller may read refuses the whole call with `permission_denied`, and nothing is stamped. The same page-id pre-check guards
 * the reads keyed by page ids the client chose (PAGE_ID_GUARDS), with reason `read_out_of_scope`.
 *
 * Two members answer by their output or their lookup form, not by page ids: `nextLivePageAfter` (served/remote-scan-guard.ts) steps
 * past pages the caller may not read, and `readAccessMembers` answers one member by id and refuses the list and email forms, which
 * would hand a remote caller the member directory.
 *
 * The reflex reads take their page privacy from the client's scope (ARG_NARROWINGS): a remote caller that sends `none`
 * (no page policy) is served `caller` (the caller's own page policy, which itself relaxes only when an operator relaxed
 * privacy for remote reads); `caller` and `floor` pass as sent. Their `sourceIds` stay as the client chose them.
 *
 * The members whose page privacy, fact visibility and sources come from arguments the client chose
 * (served/remote-arg-scope.ts ARG_SCOPES: getPage and the group-A members of the A1 pin file) run with the server's
 * page policy and the claim's source grant instead; a page id or ref outside that grant is left out.
 *
 * A local caller's call, and every member off the table, runs unchanged.
 */
import { opError } from '../../ops/contract.ts';
import { isRemoteCaller } from '../../remote-caller.ts';
import type { BrainEngine } from '../../engine.ts';
import { retrievalEventPolicy } from './retrieval-event-policy.ts';
import { nextReadablePage } from './remote-scan-guard.ts';
import { remoteArgScope } from './remote-arg-scope.ts';

type Member = (...args: unknown[]) => Promise<unknown>;
/** The page ids one call names, read from its arguments; a value that is not a list of safe integers is refused. */
type PageIds = (args: readonly unknown[]) => unknown;

/**
 * The page-id pre-check: every page id the call names must name a page the caller may read, else the whole call is
 * refused with `permission_denied` and nothing runs. An empty id list runs the member (its own empty answer).
 */
interface PageIdGuard { ids: PageIds; reason: string; what: string }

const one: PageIds = args => [args[0]];
const list: PageIds = args => args[0];
const read = (what: string, ids: PageIds): PageIdGuard => ({ ids, reason: 'read_out_of_scope', what });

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
  readGuestMarks: read('The guest marks read', list),
  readOldestVersionAttribution: read('The first-writer attribution read', one),
};

/** A remote caller's arguments for a member, narrowed before it runs; a shape it does not recognise passes as sent (the member refuses it). */
type Narrowing = (args: readonly unknown[]) => unknown[];

const callerPrivacy: Narrowing = args => {
  const scope = args[0];
  if (typeof scope !== 'object' || scope === null || (scope as { privacy?: unknown }).privacy !== 'none') return [...args];
  return [{ ...scope, privacy: 'caller' }, ...args.slice(1)];
};

/** The closed narrowing table: members a remote caller reaches whose scope carries a privacy the client chose. */
const ARG_NARROWINGS: Readonly<Record<string, Narrowing>> = {
  readReflexPages: callerPrivacy,
  readReflexLiveKeys: callerPrivacy,
};

/** The owner's call target for `member` on `engine` (the engine or a transaction handle): the remote caller's check first, else the member itself. */
export function remoteMemberPolicy(engine: object, member: string, method: Member): Member {
  const plain: Member = (...args) => method.apply(engine, args);
  if (member === 'insertRetrievalEvents') return retrievalEventPolicy(engine, plain, isRemoteCaller);
  const narrow = Object.hasOwn(ARG_NARROWINGS, member) ? ARG_NARROWINGS[member]! : undefined;
  if (narrow) return (...args) => (isRemoteCaller() ? plain(...narrow(args)) : plain(...args));
  const scoped = remoteArgScope(engine, member, plain, isRemoteCaller);
  if (scoped) return scoped;
  // Output-aware guards (served/remote-scan-guard.ts): the answer, not the arguments, is checked.
  if (member === 'nextLivePageAfter') return (...args) => (isRemoteCaller() ? nextReadablePage(engine, plain)(...args) : plain(...args));
  if (member === 'readAccessMembers') return async (...args) => (isRemoteCaller() && !byMemberId(args[0]) ? Promise.reject(directoryRefused()) : plain(...args));
  const guard = Object.hasOwn(PAGE_ID_GUARDS, member) ? PAGE_ID_GUARDS[member]! : undefined;
  if (!guard) return plain;
  return async (...args) => {
    if (!isRemoteCaller()) return plain(...args);
    const raw = guard.ids(args);
    const ids = Array.isArray(raw) ? (raw as unknown[]) : [raw];
    if (!ids.every(id => typeof id === 'number' && Number.isSafeInteger(id))) throw refused(member, guard, ids.length, 'an id is not a page id');
    if (ids.length === 0) return plain(...args);
    const typed = engine as BrainEngine;
    const refs = await typed.listPageRefsByIds([...new Set(ids as number[])]);
    const { remotePageAccess } = await import('../../persistence/page-visibility.ts');
    const { readable } = await remotePageAccess(typed, refs.map(r => ({ source_id: r.source_id, slug: r.slug })));
    const allowed = new Set(refs.filter(r => readable.has(`${r.source_id}\u0000${r.slug}`)).map(r => r.id));
    const outside = (ids as number[]).filter(id => !allowed.has(id)).length;
    if (outside > 0) throw refused(member, guard, ids.length, `${outside} of the ids name no page the caller may read`);
    if (member === 'readBriefPageVersions') return readableVersions(typed, refs[0]!, await plain(...args));
    return plain(...args);
  };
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

/** The one lookup form a remote caller may make of the member table: one member by id (household placement reads the member each stored reader names). */
const byMemberId = (by: unknown): boolean => typeof by === 'object' && by !== null && typeof (by as { id?: unknown }).id === 'string'
  && !('email' in by) && !('includeRemoved' in by);

function directoryRefused(): Error {
  return opError('permission_denied', 'The member directory read was refused: a remote caller reads one member by id, never the list or an email lookup, so nothing was read.',
    'A remote caller names a member id; this is a client bug if it repeats.',
    { reason: 'member_directory_out_of_scope', retryable: false, detail: 'member=readAccessMembers via=served form=list_or_email read=nothing' });
}

function refused(member: string, guard: PageIdGuard, count: number, why: string): Error {
  const stamp = guard.reason === 'stamp_out_of_scope';
  return opError('permission_denied', `${guard.what} was refused: ${why}, so nothing ${stamp ? 'was stamped' : 'was read'}.`,
    stamp ? 'A remote caller stamps only pages it read; this is a client bug if it repeats.'
      : 'A remote caller reads only pages it may read; this is a client bug if it repeats.',
    { reason: guard.reason, retryable: false, detail: `member=${member} via=served ids=${count} ${stamp ? 'written' : 'read'}=nothing` });
}
