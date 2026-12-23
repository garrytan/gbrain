/**
 * What a read says when it hands over something private: one notice naming the pages, facts and answers in the result that
 * only their owner can read, so the agent knows it and can decide about what it writes next (private-mark.ts). It names
 * only what the result already holds and changes nothing else in it. When the check fails, the notice says so.
 */
import type { BrainEngine } from './engine.ts';
import type { Notice } from './agent-output.ts';
import { PRIVATE_REPEATS } from './private-mark.ts';
import { collectPageItems, factSlot, refKey, thinkSlot, type PageRef } from './access/page-items.ts';
import { currentCallerAccess, privacyPartSql } from './search/private-visibility.ts';

const SHOWN = 25;
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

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

/** The notice for `result`, or none when nothing in it is private. `retrieval`: a search's own meta, whose saved facts ride the answer. */
export async function privateItemsNotices(engine: BrainEngine, op: { outputRedaction?: unknown }, result: unknown, sourceId: string | undefined, retrieval?: unknown): Promise<Notice[]> {
  if (op.outputRedaction === 'no_stored_text') return [];
  try {
    const source = sourceId ?? 'default';
    const evidence = thinkSlot(result, result);
    const refs = new Map<string, PageRef>();
    const privateFacts = new Set<number>(), askFacts = new Set<number>();
    for (const slot of [...collectPageItems(result, source), ...(evidence?.ref ? [evidence] : [])]) {
      for (const ref of slot.ref ? [slot.ref, ...(slot.also ?? [])] : []) {
        if (ref.kind === 'fact') askFacts.add(ref.id); else refs.set(refKey(ref), ref);
      }
    }
    collectFacts(result, privateFacts, askFacts);
    collectFacts(retrieval, privateFacts, askFacts);
    const access = currentCallerAccess();
    const pages = [...refs.values()];
    const named = pages.filter((r): r is Extract<PageRef, { kind: 'page' }> => r.kind === 'page');
    const ids = pages.flatMap(r => r.kind === 'page_id' ? [r.id] : []);
    const rows = pages.length && !(access.hidePrivate && access.applyRemoteReadPolicy && !access.privateReadableSources.length)
      ? await engine.executeRaw<{ source_id: string; slug: string }>(
        `SELECT p.source_id, p.slug FROM pages p
          WHERE (p.id = ANY($3::int[]) OR (p.source_id, p.slug) IN (SELECT u.s, u.g FROM unnest($1::text[], $2::text[]) AS u(s, g)))
            AND NOT ${privacyPartSql('p')} ORDER BY p.slug, p.source_id`,
        [named.map(r => r.source_id), named.map(r => r.slug), ids]) : [];
    if (askFacts.size) {
      for (const f of await engine.executeRaw<{ id: number | string }>(`SELECT f.id FROM facts f WHERE f.id = ANY($1::bigint[]) AND f.visibility = 'private'`, [[...askFacts]])) privateFacts.add(Number(f.id));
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
