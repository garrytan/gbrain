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
 * it is; a row whose page the caller may not read is left out, so the answer is the one a brain without that page gives
 * and nothing about the page, its existence included, crosses. A fact quoted only from such a page is therefore not
 * fenced by this read for that caller (a remote reader's fence by trust tier still applies, transcript-quote.ts quoteFacts).
 *
 * `readVersionHistoryPageRows` (ops/admin.ts get_versions with hideDeleted): the rows are the pages the version history
 * keeps. Its slug match reaches the store scoped to the sources the caller may read (the claim's grant, plus the default
 * source for a claim with no allowlist, whose core pages it reads): a member's source scope is narrowed to those
 * sources, and a scope naming none of them becomes one that matches nothing, so the store never matches the slug in a
 * source outside the grant. The ids it names are looked up by id, as the page check itself does. A row comes back only
 * when its page is a live page the caller may read; every other row is left out, so the history drops that page's
 * versions, the same as a deleted page.
 *
 * "A page the caller may read": its source is in the call's member claim grant (remote-arg-scope.ts pageIdRefsInGrant)
 * and persistence/page-visibility.ts remotePageAccess admits it under the caller's access record and remote mark, which
 * the served session set for this call (the rule the page-id reads in remote-member-policy.ts use). The check makes the
 * same sequence of store lookups (by name and count, each with input) whether or not a page the caller may not read is
 * among the rows (`readablePageIds`). That removes the extra lookups a hidden page cost; it does not claim the call's
 * time carries no signal at all (a batched lookup's own cost can still vary by row). A local caller's call runs unchanged.
 */
import { opError } from '../../ops/contract.ts';
import type { BrainEngine } from '../../engine.ts';
import { coreGrant, grantedSources, narrowSources } from './remote-arg-scope.ts';

type Member = (...args: unknown[]) => Promise<unknown>;

/**
 * The padding a check with nothing to look up sends instead, so every check makes the same store reads whatever rows
 * the read answered (constant work: a page the caller may not read costs what a missing page costs). Each padded answer
 * is dropped. The pad id is the largest 32-bit id (a larger number reaches the store as a float and is refused).
 */
const PAD_ID = 2_147_483_647;
const PAD_PAGE = { source_id: 'default', slug: 'gbrain-guard-pad/none' };
/** A source scope that matches no source (no source id has a slash), for a member scope naming no source it may read. */
const PAD_SOURCE = 'gbrain-guard-pad/none';

/**
 * The live pages among `ids` the caller may read: its source is in the claim's grant, or it is a core page of the
 * default source for a claim with no allowlist (remote-arg-scope.ts pageIdRefsInGrant's rule), and remotePageAccess
 * admits it. Always exactly three store lookups (page refs, the core-page filter, the caller's page access), padded
 * when there is nothing to ask, so the work does not depend on whether a hidden page exists.
 */
export async function readablePageIds(engine: BrainEngine, ids: readonly number[]): Promise<Set<number>> {
  const asked = [...new Set(ids)];
  const wanted = new Set(asked);
  const refs = (await engine.listPageRefsByIds(asked.length ? asked : [PAD_ID])).filter(r => wanted.has(Number(r.id)));
  const grant = grantedSources() ?? new Set<string>();
  const extra = new Set([...coreGrant()].filter(id => !grant.has(id)));
  const coreAsked = refs.filter(r => extra.has(r.source_id)).map(r => Number(r.id));
  const core = new Set(await engine.filterPageIdsByFrontmatter(coreAsked.length ? coreAsked : [PAD_ID], { always_load: [true] }));
  const inGrant = refs.filter(r => grant.has(r.source_id) || (extra.has(r.source_id) && core.has(Number(r.id))));
  const pages = inGrant.map(r => ({ source_id: r.source_id, slug: r.slug }));
  const { remotePageAccess } = await import('../../persistence/page-visibility.ts');
  const { readable } = await remotePageAccess(engine, pages.length ? pages : [PAD_PAGE]);
  return new Set(inGrant.filter(r => readable.has(`${r.source_id}\u0000${r.slug}`)).map(r => Number(r.id)));
}

interface QuotedMatch { id: number; page_id: number; source_id: string; slug: string; type: string; changed: boolean }

function refused(member: string, why: string, hint: string): Error {
  return opError('permission_denied', `${member} was refused: ${why}, so nothing was read.`, hint,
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
      throw refused(member, 'its page types or session prefixes are not the server\'s', 'A remote caller asks for the quoted pages with the server\'s own page types; this is a client bug if it repeats.');
    }
    const rows = await factGuarded(...args) as QuotedMatch[];
    const readable = await readablePageIds(engine as BrainEngine, rows.map(r => r.page_id));
    return rows.filter(r => readable.has(r.page_id));
  };
}

/**
 * The version history's page spec with its slug match scoped to the sources the caller may read (see the header): the
 * member's scope narrowed to them, or a scope that matches nothing when it names none of them.
 */
function specInGrant(member: string, spec: unknown): Record<string, unknown> {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw refused(member, 'its page spec is not an object', 'A remote caller sends the version history a page spec object; this is a client bug if it repeats.');
  }
  const asked = spec as Record<string, unknown>;
  const narrowed = narrowSources({ ...asked }, coreGrant());
  if (narrowed) return narrowed;
  const { sourceId: _one, sourceIds: _list, ...rest } = asked;
  return { ...rest, sourceIds: [PAD_SOURCE] };
}

/** The version history's page rows, only the live pages the caller may read. */
function versionHistoryRows(engine: object, member: string, plain: Member): Member {
  return async (spec, ...rest) => {
    const rows = await plain(specInGrant(member, spec), ...rest) as Array<{ id: number; deleted: boolean }>;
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
    : member === 'readVersionHistoryPageRows' ? versionHistoryRows(engine, member, base) : undefined;
  if (!guarded) return undefined;
  return (...args) => (isRemote() ? guarded(...args) : plain(...args));
}
