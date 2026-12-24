/**
 * What a read says when it hands over something private: one notice naming the pages, facts and answers in the result that
 * only their owner can read, so the agent knows it and can decide about what it writes next (private-mark.ts). It names
 * only what the result already holds and changes nothing else in it. When the check fails, the notice says so.
 */
import type { BrainEngine } from './engine.ts';
import type { Notice } from './agent-output.ts';
import { PRIVATE_REPEATS } from './private-mark.ts';
import { collectPageItems, factSlot, refKey, thinkSlot, type PageRef } from './access/page-items.ts';
import type { OperationContext } from './ops/contract.ts';
import { currentCallerAccess, privacyPartSql, privatePagesFilterForCaller } from './search/private-visibility.ts';

const SHOWN = 25;
/** Who read it: the sources its reads may reach, and whether the caller's read rules apply (every remote caller, a local `--as` read). */
export type ItemReader = Pick<OperationContext, 'remote' | 'sourceId'> & Partial<Pick<OperationContext, 'auth' | 'localFederatedSourceIds' | 'explicitReadBinding'>>;
const readSources = (r: ItemReader): string[] => r.auth?.allowedSources?.length ? r.auth.allowedSources
  : [...new Set([r.sourceId ?? 'default', ...(r.localFederatedSourceIds ?? []), ...(r.explicitReadBinding?.sourceIds ?? [])])];
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The result without frontmatter: whoever wrote a page chose what stands there, so nothing in it counts as an item of the result. */
function withoutFrontmatter(v: unknown, depth = 0): unknown {
  if (Array.isArray(v)) return v.map(x => withoutFrontmatter(x, depth + 1));
  if (!isObj(v) || v instanceof Date || depth > 8) return v;
  return Object.fromEntries(Object.entries(v).filter(([k]) => k !== 'frontmatter').map(([k, x]) => [k, withoutFrontmatter(x, depth + 1)]));
}

/** Fact rows anywhere in the result: those that say their visibility are counted as they are, the others are looked up. */
function collectFacts(v: unknown, privateIds: Set<number>, ask: Set<number>, depth = 0): void {
  if (depth > 8) return;
  if (Array.isArray(v)) { for (const x of v) collectFacts(x, privateIds, ask, depth + 1); return; }
  if (!isObj(v)) return;
  for (const [k, x] of Object.entries(v)) {
    if ((k !== 'facts' && k !== 'recent_facts' && k !== 'saved_facts') || !Array.isArray(x)) { collectFacts(x, privateIds, ask, depth + 1); continue; }
    for (const f of x) {
      const ref = factSlot(f)?.ref;
      if (ref?.kind !== 'fact') continue;
      const { visibility } = f as Record<string, unknown>;
      if (visibility === 'private') privateIds.add(ref.id);
      else if (typeof visibility !== 'string') ask.add(ref.id);
    }
  }
}

/**
 * The notice for `result`, or none when nothing in it is private. It names only pages this reader may read, whatever the
 * result says. `retrieval`: a search's own meta, whose saved facts ride the answer.
 */
export async function privateItemsNotices(engine: BrainEngine, op: { outputRedaction?: unknown }, result: unknown, reader: ItemReader, retrieval?: unknown): Promise<Notice[]> {
  if (op.outputRedaction === 'no_stored_text') return [];
  try {
    const source = reader.sourceId ?? 'default';
    const items = withoutFrontmatter(result);
    const evidence = thinkSlot(result, result);
    const refs = new Map<string, PageRef>();
    const privateFacts = new Set<number>(), askFacts = new Set<number>();
    for (const slot of [...collectPageItems(items, source), ...(evidence?.ref ? [evidence] : [])]) {
      for (const ref of slot.ref ? [slot.ref, ...(slot.also ?? [])] : []) {
        if (ref.kind === 'fact') askFacts.add(ref.id); else refs.set(refKey(ref), ref);
      }
    }
    collectFacts(items, privateFacts, askFacts);
    collectFacts(retrieval, privateFacts, askFacts);
    const access = currentCallerAccess();
    const ruled = reader.remote !== false || access.applyRemoteReadPolicy;
    const sources = readSources(reader);
    const pages = [...refs.values()];
    const named = pages.filter((r): r is Extract<PageRef, { kind: 'page' }> => r.kind === 'page');
    const ids = pages.flatMap(r => r.kind === 'page_id' ? [r.id] : []);
    const rows = pages.length
      ? await engine.executeRaw<{ source_id: string; slug: string }>(
        `SELECT p.source_id, p.slug FROM pages p
          WHERE (p.id = ANY($3::int[]) OR (p.source_id, p.slug) IN (SELECT u.s, u.g FROM unnest($1::text[], $2::text[]) AS u(s, g)))
            AND NOT ${privacyPartSql('p')}${ruled ? ` AND p.source_id = ANY($4::text[]) AND ${privatePagesFilterForCaller('p')}` : ''} ORDER BY p.slug, p.source_id`,
        [named.map(r => r.source_id), named.map(r => r.slug), ids, ...(ruled ? [sources] : [])]) : [];
    if (askFacts.size) {
      for (const f of await engine.executeRaw<{ id: number | string }>(`SELECT f.id FROM facts f WHERE f.id = ANY($1::bigint[]) AND f.visibility = 'private'${ruled ? ' AND f.source_id = ANY($2::text[])' : ''}`,
        [[...askFacts], ...(ruled ? [access.owner ? sources : sources.filter(s => access.privateFactSources.includes(s))] : [])])) privateFacts.add(Number(f.id));
    }
    if (!rows.length && !privateFacts.size) return [];
    const names = rows.slice(0, SHOWN).map(r => r.source_id === source ? r.slug : `${r.source_id}:${r.slug}`);
    const more = rows.length > SHOWN ? ` and ${rows.length - SHOWN} more` : '';
    const what = [...(names.length ? [`${rows.length === 1 ? 'page' : 'pages'} ${names.join(', ')}${more}`] : []),
      ...(privateFacts.size ? [`${privateFacts.size === 1 ? 'fact' : 'facts'} ${[...privateFacts].sort((a, b) => a - b).slice(0, SHOWN).join(', ')}`] : [])].join('; ');
    return [{ code: 'private_items', kind: 'info', why: `Private in this result (only the owner can get it through GBrain): ${what}. Everything else in it is open to anyone the owner has added. ${PRIVATE_REPEATS}` }];
  } catch { // capability-refusal-ok: the read already succeeded and is served unchanged; the notice says it was not checked
    return [{ code: 'private_items', kind: 'info', why: 'GBrain could not check whether something in this result is private. Before you write it down elsewhere or share it, read the page and look for visibility: private.' }];
  }
}
