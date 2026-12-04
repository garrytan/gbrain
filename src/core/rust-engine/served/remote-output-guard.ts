/**
 * Output guards for two typed reads a remote caller reaches over the served wire whose rows name pages by id with no
 * page-policy predicate (multi-user trunk Ask B; coordinator ruling EMBER-mu2-Dgo:1347-PST). Both were on
 * owner-ipc/routes.ts OWNER_IPC_REMOTE_DENY; the brain server now runs each one and hands back only what the caller may
 * read, so a remote recall quotes facts and a remote get_versions hides deleted pages again.
 *
 * `listFactQuotedPageMatches` (search/transcript-quote.ts factsFromQuotedPages, the recall fence): the fact ids pass the
 * fact-id pre-check first (served/remote-fact-guard.ts: every id must name a fact the caller may read, else the whole call
 * is refused). The page types and session prefixes must be the server's own (transcript-quote.ts quotedPageMatchSpec),
 * so a client cannot probe a page's type with a list of its choosing. A row whose page the caller may read comes back as
 * it is. A fact whose matched pages include one the caller may not read keeps one row with no page in it (`page_id` 0,
 * empty source, slug and type, `changed` true): the fact stays fenced as quoted text, as it is in process, and the hidden
 * page's id, source, slug, type and count never cross.
 *
 * `readVersionHistoryPageRows` (ops/admin.ts get_versions with hideDeleted): the rows are the pages the version history
 * keeps. A row comes back only when its page is a live page the caller may read; every other row is left out, so the
 * history drops that page's versions, the same as a deleted page.
 *
 * "A page the caller may read": its source is in the call's member claim grant (remote-arg-scope.ts pageIdRefsInGrant)
 * and persistence/page-visibility.ts remotePageAccess admits it under the caller's access record and remote mark, which
 * the served session set for this call. The same check guards the page-id reads in remote-member-policy.ts. A local
 * caller's call runs unchanged.
 */
import { opError } from '../../ops/contract.ts';
import type { BrainEngine } from '../../engine.ts';
import { pageIdRefsInGrant } from './remote-arg-scope.ts';

type Member = (...args: unknown[]) => Promise<unknown>;

/** The live pages among `ids` the caller may read (grant and page policy). */
export async function readablePageIds(engine: BrainEngine, ids: readonly number[]): Promise<Set<number>> {
  if (ids.length === 0) return new Set();
  const refs = await pageIdRefsInGrant(engine, await engine.listPageRefsByIds([...new Set(ids)]));
  const { remotePageAccess } = await import('../../persistence/page-visibility.ts');
  const { readable } = await remotePageAccess(engine, refs.map(r => ({ source_id: r.source_id, slug: r.slug })));
  return new Set(refs.filter(r => readable.has(`${r.source_id}\u0000${r.slug}`)).map(r => Number(r.id)));
}

interface QuotedMatch { id: number; page_id: number; source_id: string; slug: string; type: string; changed: boolean }

function refused(member: string, why: string): Error {
  return opError('permission_denied', `${member} was refused: ${why}, so nothing was read.`,
    'A remote caller asks for the quoted pages with the server\'s own page types; this is a client bug if it repeats.',
    { reason: 'read_out_of_scope', retryable: false, detail: `member=${member} via=served read=nothing` });
}

const sameList = (a: unknown, b: readonly unknown[]): boolean =>
  Array.isArray(a) && a.length === b.length && a.every((x, i) => (Array.isArray(b[i]) ? sameList(x, b[i] as unknown[]) : x === b[i]));

/** The quoted page matches with every page the caller may not read taken out (see the header). */
function quotedMatches(engine: object, member: string, factGuarded: Member): Member {
  return async (...args) => {
    const q = args[0] as { pageTypes?: unknown; backstop?: unknown } | null;
    const { quotedPageMatchSpec } = await import('../../search/transcript-quote.ts');
    const spec = quotedPageMatchSpec();
    if (!q || typeof q !== 'object' || !sameList(q.pageTypes, spec.pageTypes) || !sameList(q.backstop, spec.backstop)) {
      throw refused(member, 'its page types or session prefixes are not the server\'s');
    }
    const rows = await factGuarded(...args) as QuotedMatch[];
    const readable = await readablePageIds(engine as BrainEngine, rows.map(r => r.page_id));
    const hidden = new Set(rows.filter(r => !readable.has(r.page_id)).map(r => r.id));
    const kept = rows.filter(r => readable.has(r.page_id));
    const out = [...kept, ...[...hidden].map(id => ({ id, page_id: 0, source_id: '', slug: '', type: '', changed: true }))];
    return out.sort((a, b) => a.id - b.id || a.page_id - b.page_id);
  };
}

/** The version history's page rows, only the live pages the caller may read. */
function versionHistoryRows(engine: object, plain: Member): Member {
  return async (...args) => {
    const rows = await plain(...args) as Array<{ id: number; deleted: boolean }>;
    const readable = await readablePageIds(engine as BrainEngine, rows.filter(r => !r.deleted).map(r => r.id));
    return rows.filter(r => !r.deleted && readable.has(r.id));
  };
}

/** The members this module guards. */
export const OUTPUT_GUARDED_MEMBERS: readonly string[] = Object.freeze(['listFactQuotedPageMatches', 'readVersionHistoryPageRows']);

/**
 * The output-guarded call target for `member`, or undefined for a member off the table. `base` is the member after any
 * argument guard (the fact-id pre-check for the quoted matches); `plain` is the bare member.
 */
export function remoteOutputGuard(engine: object, member: string, base: Member, plain: Member, isRemote: () => boolean): Member | undefined {
  const guarded = member === 'listFactQuotedPageMatches' ? quotedMatches(engine, member, base)
    : member === 'readVersionHistoryPageRows' ? versionHistoryRows(engine, base) : undefined;
  if (!guarded) return undefined;
  return (...args) => (isRemote() ? guarded(...args) : plain(...args));
}
