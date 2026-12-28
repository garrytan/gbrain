/**
 * #14735: a fact saved before its page existed is in the database only, with no page and no row number. When the page
 * then states it, the page's row is that fact: it takes the row's number and keeps its id and trust tier. Stored a second
 * time instead, the first copy outlived every later correction of the row, and the next run of `extract_facts` wrote it
 * back into the page.
 *
 * A fact is the one a row states when claim, source and visibility are the same, the identity
 * planFactFenceAdoption adopts by. As there, a fact whose slug named another page when it was saved (#13121), one from a
 * page this page's readers may not read, and one held as suspicious stay as they are. So does a fact with a detail the row
 * states differently or leaves out (context, dates, typed claim, speaker): the row's fields replace the fact's. A fact the
 * writer may not end (`above`, trust/fence-guard.ts) is taken only by a row that changes none of its fields, and never when
 * it is private: the page must not lower it, restate it or show it to readers it did not have.
 */
import type { BrainEngine, NewFact } from '../engine.ts';
import { factOriginAllowedOnTargetSql } from '../access/member-facts.ts';
import { activationSuppressedSql, projectionEligibleSql } from '../eligibility/sql.ts';
import { withEngineScope } from '../engine-scope.ts';
import { readReusedSlugFacts } from '../engine-sql/old-slug-facts.ts';
import { normalizeClaimWhitespace } from '../facts-fence.ts';
import { withoutCallerAccess } from '../search/private-visibility.ts';
import { FENCE_SOURCE_DEFAULT } from './extract-from-fence.ts';

type StatedRow = NewFact & { row_num: number };
type SavedFact = Pick<NewFact, 'fact' | 'source' | 'visibility' | 'kind' | 'notability' | 'confidence' | 'context' | 'valid_from' | 'valid_until' | 'claim_metric' | 'claim_value' | 'claim_unit' | 'claim_period' | 'attributed_to'> & { id: number | string; above: boolean };

const identity = (f: Pick<NewFact, 'fact' | 'source' | 'visibility'>) => JSON.stringify([normalizeClaimWhitespace(f.fact), f.source || FENCE_SOURCE_DEFAULT, f.visibility ?? 'private']);
const second = (date: Date | string | null | undefined) => date == null ? null : Math.floor(new Date(date).getTime() / 1000);

function keepsDetail(saved: SavedFact, row: StatedRow): boolean {
  const same = (field: 'context' | 'claim_metric' | 'claim_value' | 'claim_unit' | 'claim_period' | 'attributed_to' | 'kind' | 'notability') => (saved[field] ?? null) === (row[field] ?? null);
  const from = row.valid_from == null || second(saved.valid_from) === second(row.valid_from), until = second(saved.valid_until) === second(row.valid_until);
  const details = ['context', 'claim_metric', 'claim_value', 'claim_unit', 'claim_period', 'attributed_to'] as const;
  if (saved.above) return saved.visibility === 'world' && saved.fact === row.fact && saved.source === row.source && from && until
    && Math.fround(Number(saved.confidence)) === Math.fround(row.confidence ?? 1) && ([...details, 'kind', 'notability'] as const).every(same);
  return (saved.valid_from == null || from) && (saved.valid_until == null || until) && details.every(field => saved[field] == null || same(field));
}

/** Gives each saved fact of `slug` that one of `rows` (rows no stored fact holds yet) states that row's number; returns the numbers taken. `above`: SQL over `f`, true for a fact the writer may not end. */
export async function adoptStatedFacts(tx: BrainEngine, sourceId: string, slug: string, rows: readonly StatedRow[], above: string): Promise<Set<number>> {
  const stated = rows.filter(row => row.entity_slug === slug && row.expired_at == null);
  if (!stated.length) return new Set();
  const saved = await withoutCallerAccess(() => withEngineScope(tx, () => tx.executeRaw<SavedFact>(`SELECT f.id, f.fact, f.source, f.visibility, f.kind, f.notability, f.confidence, f.context, f.valid_from, f.valid_until, ${above} AS above,
      f.claim_metric, f.claim_value, f.claim_unit, f.claim_period, f.attributed_to FROM facts f
    WHERE f.source_id = $1 AND f.entity_slug = $2 AND f.source_markdown_slug IS NULL AND f.row_num IS NULL AND f.expired_at IS NULL AND f.dimension IS NULL
      AND NOT ${activationSuppressedSql('facts', 'f')} AND ${projectionEligibleSql('facts', 'f', undefined)}
      AND EXISTS (SELECT 1 FROM pages p WHERE p.source_id = f.source_id AND p.slug = f.entity_slug AND ${factOriginAllowedOnTargetSql('f', 'p')})
    ORDER BY f.id FOR UPDATE OF f`, [sourceId, slug])));
  const moves: Array<{ id: number; row_num: number; fact: string }> = [];
  for (const row of stated) {
    const at = saved.findIndex(fact => identity(fact) === identity(row) && keepsDetail(fact, row));
    if (at >= 0) moves.push({ id: Number(saved.splice(at, 1)[0]!.id), row_num: row.row_num, fact: row.fact });
  }
  if (!moves.length) return new Set();
  const reused = await readReusedSlugFacts(tx, sourceId, slug, moves.map(move => move.id));
  const taken = await tx.executeRaw<{ row_num: number }>(`UPDATE facts f SET row_num = m.row_num, source_markdown_slug = $2, fact = m.fact
    FROM jsonb_to_recordset($3::text::jsonb) AS m(id bigint, row_num integer, fact text)
    WHERE f.id = m.id AND NOT EXISTS (SELECT 1 FROM facts h WHERE h.source_id = $1 AND h.source_markdown_slug = $2 AND h.row_num = m.row_num)
    RETURNING f.row_num`, [sourceId, slug, JSON.stringify(moves.filter(move => !reused.has(move.id)))]);
  return new Set(taken.map(row => Number(row.row_num)));
}
