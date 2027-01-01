/** #13291: a claim that several conversations hold is stored once. What happens to it when one of them is extracted again. */
import type { BrainEngine } from '../engine.ts';
import { HANDED_OVER, handOverRestatedFacts, RESTATING_PAGES } from '../engine-sql/restated-facts.ts';
import type { SourceWindow } from '../page-body/derivations.ts';
import { sourceWindowKey } from '../page-body/derivations.ts';
import { CONVERSATION_FACTS_SOURCE_PREFIX } from './audit-sources.ts';

interface SharedFact { id: number; fact: string; visibility: string; /** Its window; `null` when none holds it. */ key: string | null; handed: boolean }
type Claim = { fact: string; visibility?: string | null };
/** What a publication takes off the page: everything, nothing, or what these windows hold (ConversationSegmentsPublication). */
type Leaving = 'all' | 'none' | { moves: ReadonlyArray<{ from: string; to: SourceWindow }>; replace?: readonly string[]; live?: readonly string[] | null };

const CONVERSATION_FACT = `f.source LIKE '${CONVERSATION_FACTS_SOURCE_PREFIX}%'`;

export const saysThe = (old: SharedFact, row: Claim) => row.fact === old.fact && (row.visibility ?? 'private') === old.visibility;

/** The page's active facts that another page states too. */
export async function factsOthersState(tx: BrainEngine, sourceId: string, slug: string): Promise<SharedFact[]> {
  const rows = await tx.executeRaw<SharedFact>(`SELECT f.id, f.fact, f.visibility, COALESCE(f.write_origin, '{}'::jsonb) ? '${HANDED_OVER}' AS handed,
      (f.source_window->>'occurrence_id') || ':' || (f.source_window->>'window_ordinal') || ':' || (f.source_window->>'window_text_sha') AS key
    FROM facts f WHERE f.source_id = $1 AND f.source_markdown_slug = $2 AND ${CONVERSATION_FACT} AND f.expired_at IS NULL
      AND EXISTS (SELECT 1 FROM derivation_inputs d WHERE d.derived_table = 'facts' AND d.derived_id = f.id::text AND d.input_table = '${RESTATING_PAGES}')`, [sourceId, slug]);
  return rows.map(row => ({ ...row, id: Number(row.id) }));
}

/** Before the page's old facts are cleared: what it no longer says passes to a page that still does. */
export async function passOnDropped(tx: BrainEngine, sourceId: string, slug: string, shared: readonly SharedFact[], says: readonly Claim[], leaving: Leaving): Promise<void> {
  const facts = shared.filter(old => leaves(old, leaving) && !says.some(row => saysThe(old, row))).map(old => old.id);
  if (facts.length) await handOverRestatedFacts(tx.executeRaw.bind(tx), { sourceId, facts, droppedBy: slug });
}

function leaves(fact: SharedFact, leaving: Leaving): boolean {
  if (typeof leaving === 'string') return leaving === 'all';
  if (fact.key === null) return !!leaving.live && !fact.handed;
  const move = leaving.moves.find(m => m.from === fact.key);
  if (!move && leaving.moves.some(m => sourceWindowKey(m.to) === fact.key)) return true;
  const key = move ? sourceWindowKey(move.to) : fact.key;
  return !!leaving.replace?.includes(key) || !!leaving.live && !leaving.live.includes(key);
}

/** The page was read again in full, so only what this run finds in it counts as stated there. */
export async function forgetRestated(tx: BrainEngine, pageId: number): Promise<void> {
  await tx.executeRaw(`DELETE FROM derivation_inputs d USING facts f WHERE d.input_table = '${RESTATING_PAGES}' AND d.input_id = $1::text AND d.derived_table = 'facts'
    AND d.derived_id = f.id::text AND ${CONVERSATION_FACT}`, [String(pageId)]);
}
