/**
 * The facts of two pages that become one (moveSlugBindings puts them under one name right after this). A page's facts have row
 * numbers, and both pages count from 1, so two different facts can want one number. The page whose text survives keeps its
 * numbers, because its text states them. A fact of the other page
 *
 * - that is the same fact about the same subject becomes one with it, and what refers to either refers to that one
 *   (engine-sql/fact-fold.ts); a private one never becomes one with a fact the surviving text states for everyone;
 * - that its own text stated, and the surviving text states differently, ends as an edit in place ends it (never one the owner
 *   confirmed): it stays as history;
 * - that has ended needs no number;
 * - gets the next free number in every other case.
 */
import type { BrainEngine } from '../engine.ts';
import { foldFacts, type FactFold } from '../engine-sql/fact-fold.ts';
import { pageFenceRowKeys } from '../generations/fence-evidence.ts';
import { compareTrust, isOwnerHeld, storedTrustTier } from '../trust/tier.ts';

interface FactRow { id: number; row_num: number; fact: string; about: string | null; visibility: string; ended: boolean; trust: string | null; says: string }

/** Where a fact stands, who wrote it, and what the fact became (which the one that stays takes over) do not make two facts different; nor does who may read it, which is settled below. */
const PLACE = ['id', 'row_num', 'source_markdown_slug', 'entity_slug', 'visibility', 'expired_at', 'superseded_by', 'consolidated_at', 'consolidated_into', 'embedding', 'embedding_model', 'embedded_at', 'embedded_text_hash',
  'source_session', 'write_request_id', 'write_principal_kind', 'write_principal_id', 'last_write_request_id', 'last_write_principal_kind', 'last_write_principal_id', 'last_written_at', 'created_at', 'trust_tier', 'write_origin'];

/** Settles the row numbers both pages use, inside the caller's transaction, whose facts keep their trust. Both page rows exist. `staying`: facts that stay with the old page and are left as they are. */
export async function settlePageFacts(tx: BrainEngine, sourceId: string, oldSlug: string, newSlug: string, staying: readonly number[]): Promise<void> {
  const read = async (slug: string) => (await tx.executeRaw<FactRow>(`SELECT f.id, f.row_num, f.fact, CASE WHEN f.entity_slug = $4 THEN $5 ELSE f.entity_slug END AS about, f.visibility, f.expired_at IS NOT NULL AS ended, to_jsonb(f)->>'trust_tier' AS trust,
      ((to_jsonb(f) - $3::text[]) || jsonb_build_object('about', CASE WHEN f.entity_slug = $4 THEN $5 ELSE f.entity_slug END))::text AS says
    FROM facts f WHERE f.source_id = $1 AND f.source_markdown_slug = $2 AND f.row_num IS NOT NULL ORDER BY f.row_num, f.id`, [sourceId, slug, PLACE, oldSlug, newSlug]))
    .map(row => ({ ...row, id: Number(row.id), row_num: Number(row.row_num) }));
  const old = (await read(oldSlug)).filter(row => !staying.includes(row.id));
  if (!old.length) return;
  const now = await read(newSlug);
  /** What each page's text states, as `row number, claim`. */
  const stated = async (slug: string) => {
    const page = await tx.readPageSnapshot(slug, { sourceId, includeDeleted: true });
    return new Set(page ? [...await pageFenceRowKeys(tx, page.page, slug, sourceId)].map(key => key.slice(0, key.lastIndexOf('\u0000'))) : []);
  };
  const oldText = await stated(oldSlug), newText = await stated(newSlug);
  const isIn = (text: ReadonlySet<string>, row: FactRow) => text.has(`${row.row_num}\u0000${row.fact}`);
  const byRow = new Map(now.map(row => [row.row_num, row])), textRows = [...newText].map(key => Number(key.slice(0, key.indexOf('\u0000'))));

  const folds: FactFold[] = [], readers: Array<{ id: number; visibility: string }> = [], history: number[] = [], replaced: number[] = [], renumbered: Array<{ id: number; row_num: number }> = [];
  let next = Math.max(0, ...old.map(row => row.row_num), ...now.map(row => row.row_num), ...textRows) + 1;
  for (const x of old) {
    const y = byRow.get(x.row_num);
    if (!y) {
      // The surviving text gives the number to another fact that is not stored yet.
      if (textRows.includes(x.row_num) && !isIn(newText, x)) {
        if (x.ended) history.push(x.id);
        else if (!isIn(oldText, x)) renumbered.push({ id: x.id, row_num: next++ });
      }
      continue;
    }
    const words = x.fact === y.fact, same = words && x.about === y.about, equal = x.says === y.says, inText = isIn(newText, y);
    const opens = inText && y.visibility === 'world' && x.visibility !== 'world';
    if (same && !opens && x.ended === y.ended && (equal || inText)) {
      const trust = compareTrust(storedTrustTier(x.trust), storedTrustTier(y.trust));
      const keepOld = trust > 0 || (trust === 0 && (equal ? x.id < y.id : true));
      const [keep, drop] = keepOld ? [x, y] : [y, x];
      folds.push({ drop: drop.id, keep: keep.id });
      const visibility = inText ? y.visibility : x.visibility === 'world' && y.visibility === 'world' ? 'world' : 'private';
      if (keep.visibility !== visibility) readers.push({ id: keep.id, visibility });
    } else if (x.ended) history.push(x.id);
    else if (y.ended && !inText) history.push(y.id);
    else if (inText && !isOwnerHeld(x.trust) && (equal || (isIn(oldText, x) && (same || !words)))) replaced.push(x.id);
    else renumbered.push({ id: x.id, row_num: next++ });
  }
  await foldFacts(tx, folds);
  if (readers.length) await tx.executeRaw('UPDATE facts f SET visibility = x.visibility FROM jsonb_to_recordset($1::text::jsonb) AS x(id bigint, visibility text) WHERE f.id = x.id', [JSON.stringify(readers)]);
  if (history.length) await tx.executeRaw('UPDATE facts SET row_num = NULL WHERE id = ANY($1::bigint[])', [history]);
  if (replaced.length) await tx.executeRaw('UPDATE facts SET row_num = NULL, expired_at = now() WHERE id = ANY($1::bigint[])', [replaced]);
  if (renumbered.length) await tx.executeRaw('UPDATE facts f SET row_num = x.row_num FROM jsonb_to_recordset($1::text::jsonb) AS x(id bigint, row_num int) WHERE f.id = x.id', [JSON.stringify(renumbered)]);
}
