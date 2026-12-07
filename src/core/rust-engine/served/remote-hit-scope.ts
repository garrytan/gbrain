/**
 * The argument scopes of reads that name search hits or link origin pages (lane L3, slice g4, group C of the A1 pin file):
 * `readHeldHitRows`, `readSegmentRegions` and `readLinkContextOriginPages`. They are separate from remote-arg-scope.ts, which holds the table they join
 * (`ARG_SCOPES`) and the helpers it shares with them (`ScopeKit`): that file imports this one, so this one imports only the
 * types of that file.
 *
 *  - `readHeldHitRows(query)` reads the hold of each page id in `query.pageIds` and then counts the held files that could
 *    affect the read (those of `query.sourceIds`, by page id, page type and title word). The server keeps the page ids of pages
 *    the caller may read (in a granted source, under its page policy) and the source ids the grant holds. It sends no page type
 *    and no title word: the count would show whether a page the caller may not read is held, or what its title says, and the
 *    SQL cannot leave such a page out. So the count is the holds of the readable pages the query names. No granted source
 *    answers the count row alone, with a zero count (the shape the read has when nothing is held).
 *  - `readSegmentRegions(hits)` reads each named page and keeps only the chunks that belong to it (a chunk that is not on its
 *    named page has no row), so the pair is already checked in the store. The server keeps the hits whose page the caller may
 *    read; no hit left answers no row.
 *  - `readLinkContextOriginPages(ids)` keeps only readable page ids in granted sources before reading their context text.
 * The brain owner's credential (bound to config access.owner_member) is not exempt from the page check, as in process: it reads
 * what its page policy reads. The losses, each failing closed, are named in docs/designs/rust-engine/multi-user-server.md.
 */
import type { ArgScope, ScopeKit } from './remote-arg-scope.ts';

type Raw = Record<string, unknown>;
const PAGE_ID_TEXT = /^[0-9]{1,15}$/;
const safeInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);

/** The scopes of this module, built over the helpers of remote-arg-scope.ts. */
export function hitScopes(kit: ScopeKit): Record<'readHeldHitRows' | 'readSegmentRegions' | 'readLinkContextOriginPages', ArgScope> {
  const { obj, strings, readableIds, projectRemoteTextRows, run, empty } = kit;

  const readHeldHitRows: ArgScope = async (engine, grant, [query, ...rest]) => {
    const q = obj(query);
    const sourceIds = [...new Set(strings(q.sourceIds).filter(id => grant.has(id)))];
    if (sourceIds.length === 0) return empty([{ record: null, revision: null, could_affect: 0 }]);
    // The ids are the decimal text of page ids; only those of a page the caller may read keep their hold.
    const asked = strings(q.pageIds).filter(id => PAGE_ID_TEXT.test(id));
    const readable = await readableIds(engine, grant, asked.map(Number));
    return run({ pageIds: [...new Set(asked.filter(id => readable.has(Number(id))))], sourceIds, types: [], patterns: [] }, ...rest);
  };

  const readSegmentRegions: ArgScope = async (engine, grant, [hits, ...rest]) => {
    const list = (Array.isArray(hits) ? hits : []).map(h => obj(h)).filter((h): h is Raw & { pageId: number; chunkId: number } => safeInt(h.pageId) && safeInt(h.chunkId));
    const readable = await readableIds(engine, grant, list.map(h => h.pageId));
    const kept = list.filter(h => readable.has(h.pageId)).map(h => ({ pageId: h.pageId, chunkId: h.chunkId }));
    return kept.length > 0 ? run(kept, ...rest) : empty([]);
  };

  const readLinkContextOriginPages: ArgScope = async (engine, grant, [ids]) => {
    const readable = await readableIds(engine, grant, ids);
    return readable.size > 0
      ? { args: [[...readable]], mapAnswer: rows => projectRemoteTextRows(engine, rows) }
      : empty([]);
  };

  return { readHeldHitRows, readSegmentRegions, readLinkContextOriginPages };
}
