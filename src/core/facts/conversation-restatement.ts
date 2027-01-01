/** #13291: a claim that several conversations hold is stored once. What happens to it when one of them is extracted again. */
import type { BrainEngine } from '../engine.ts';
import { handOverRestatedFacts } from '../engine-sql/restated-facts.ts';
import { RESTATING_PAGES, RESTATING_WINDOWS } from '../engine-sql/restating-tables.ts';
import type { SourceWindow } from '../page-body/derivations.ts';
import { sourceWindowKey } from '../page-body/derivations.ts';
import { CONVERSATION_FACTS_SOURCE_PREFIX } from './audit-sources.ts';

interface SharedFact { id: number; fact: string; visibility: string; /** Its window; `null` when none holds it. */ key: string | null }
type Claim = { fact: string; visibility?: string | null };
/** What a publication takes off the page: everything, nothing, or what these windows hold (ConversationSegmentsPublication). */
type Leaving = 'all' | 'none' | { moves: ReadonlyArray<{ from: string; to: SourceWindow }>; replace?: readonly string[]; live?: readonly string[] | null };

const CONVERSATION_FACT = `f.source LIKE '${CONVERSATION_FACTS_SOURCE_PREFIX}%'`;

export const saysThe = (old: SharedFact, row: Claim) => row.fact === old.fact && (row.visibility ?? 'private') === old.visibility;

/** The page's active facts that another page states too. */
export async function factsOthersState(tx: BrainEngine, sourceId: string, slug: string): Promise<SharedFact[]> {
  const rows = await tx.executeRaw<SharedFact>(`SELECT f.id, f.fact, f.visibility,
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

function leaves(fact: { key: string | null }, leaving: Leaving): boolean {
  if (typeof leaving === 'string') return leaving === 'all';
  if (fact.key === null) return !!leaving.live;
  const move = leaving.moves.find(m => m.from === fact.key);
  if (!move && leaving.moves.some(m => sourceWindowKey(m.to) === fact.key)) return true;
  const key = move ? sourceWindowKey(move.to) : fact.key;
  return !!leaving.replace?.includes(key) || !!leaving.live && !leaving.live.includes(key);
}

/** The page was read again: a fact of another page that it stated counts as stated here only where that text is still there, or this run found it again. */
export async function forgetRestated(tx: BrainEngine, sourceId: string, pageId: number, leaving: Leaving): Promise<void> {
  if (leaving === 'none') return;
  const rows = await tx.executeRaw<{ id: string; key: string | null }>(`SELECT d.derived_id AS id, substr(w.input_id, strpos(w.input_id, ':') + 1) AS key FROM derivation_inputs d
    JOIN facts f ON f.id = (CASE WHEN d.derived_id ~ '^[0-9]{1,18}$' THEN d.derived_id::bigint END)
    LEFT JOIN derivation_inputs w ON w.derived_table = 'facts' AND w.derived_id = d.derived_id AND w.input_table = '${RESTATING_WINDOWS}' AND starts_with(w.input_id, d.input_id || ':')
    WHERE d.input_table = '${RESTATING_PAGES}' AND d.input_id = $1 AND d.derived_table = 'facts' AND (w.input_id IS NOT NULL OR ${CONVERSATION_FACT})`, [String(pageId)]);
  const moved = (key: string | null) => typeof leaving === 'string' || key === null ? undefined : leaving.moves.find(m => m.from === key)?.to;
  const kept = rows.filter(row => !leaves(row, leaving)), changed = rows.filter(row => row.key !== null && (!kept.includes(row) || moved(row.key)));
  const edges = (list: typeof rows, key: (row: { key: string | null }) => string | null) => JSON.stringify(list.map(row => ({ id: row.id, input: `${pageId}:${key(row)}` })));
  if (changed.length) await tx.executeRaw(`DELETE FROM derivation_inputs d USING jsonb_to_recordset($1::text::jsonb) AS e(id text, input text)
    WHERE d.derived_table = 'facts' AND d.derived_id = e.id AND d.input_table = '${RESTATING_WINDOWS}' AND d.input_id = e.input`, [edges(changed, row => row.key)]);
  const at = kept.filter(row => moved(row.key));
  if (at.length) await tx.executeRaw(`INSERT INTO derivation_inputs(derived_table, derived_id, input_table, input_id, source_id)
    SELECT 'facts', e.id, '${RESTATING_WINDOWS}', e.input, $2 FROM jsonb_to_recordset($1::text::jsonb) AS e(id text, input text) ON CONFLICT DO NOTHING`, [edges(at, row => sourceWindowKey(moved(row.key)!)), sourceId]);
  const gone = [...new Set(rows.map(row => row.id))].filter(id => !kept.some(row => row.id === id));
  if (gone.length) await tx.executeRaw(`DELETE FROM derivation_inputs d WHERE d.derived_table = 'facts' AND d.derived_id = ANY($1::text[]) AND d.input_table = '${RESTATING_PAGES}' AND d.input_id = $2`, [gone, String(pageId)]);
}
