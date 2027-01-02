/**
 * Trust on the canonical facts-fence re-projection (#5575 A5/I3, ENG-1),
 * called by persistence/canonical-projections.ts inside the page publication.
 *
 * A page publish re-projects its `## Facts` fence: rows that changed or
 * disappeared are expired and new rows inserted. Under the writer's declared
 * tier (the transaction's gbrain.write_trust_tier, `unknown` when undeclared):
 * - Guarded supersession: a row more trusted than the writer is never expired
 *   by it. The row is detached from its fence position and stays active; when
 *   the writer only renumbered it (same claim and visibility elsewhere in the
 *   fence, free slot) it moves there instead, and when the writer only made it
 *   private (same claim, world to private, GST-2487) it moves there and turns
 *   private in place, keeping its id and tier. Otherwise the new row at its old
 *   position is inserted contested with a `supersede_fact` proposal, or, when
 *   the writer removed it, a `forget` proposal asks the owner. A new world row
 *   that replaces a guarded non-world row, or restates the claim of a more
 *   trusted non-world fact of the page at any row number, is inserted at that
 *   row's visibility and its proposal carries the widening, which only the
 *   owner's accept applies (GST-2511); until then later writes of the same
 *   fence keep that contested row narrower. A private row that came from a
 *   page no longer there to be checked is kept private the same way.
 * - Operator open (#8194): only inside `gbrain repair open-facts`
 *   (persistence/context.ts withOpenFacts), a named private row whose cell is
 *   now world at the same row number and claim is guarded at any tier and
 *   moves back in place as world, keeping its id and tier. Every other
 *   widening keeps the rules above.
 * - Row gate (ENG-1): every new fence row is gated like other fact writers at
 *   the writer's tier; a held row is not inserted (the hold keeps it), a
 *   flagged row records its receipt after insert. A row that states a fact
 *   saved before the page existed is that fact (#14735), not a new row.
 * - Held removals (W1 #6783 §12 (a)): the same rule for a page's takes and
 *   timeline rows. A row more trusted than the writer is never deleted,
 *   replaced or deactivated by it; it stays as it is and a `forget` proposal
 *   asks the owner, whose accept applies the page's text to that row
 *   (trust/held-removals.ts).
 * - Ended repeats: a row held at a narrower visibility than its cell says, which an older version ended as a repeat of a
 *   private row, comes back as it was saved (endedHolds), never as a new row at the cell's visibility.
 */
import type { BrainEngine, NewFact } from '../engine.ts';
import { adoptStatedFacts } from '../facts/adopt-stated-facts.ts';
import { askedToWidenSql, factInputGoneSql } from '../facts/private-fact-pages.ts';
import { currentWriteTrust, openedFactRowSql } from '../persistence/context.ts';
import type { WriteGateConfig } from '../write-gate.ts';
import { decideFactWrite, recordFlaggedRow, recordWriteGateHold, type GatedRowDecision } from '../write-gate-store.ts';
import { gateInput } from './gate-outcomes.ts';
import { readsFile, waitingFactSql } from './deleted-lines.ts';
import { insertTrustProposal } from './proposals.ts';
import { recordContestedFact } from './supersede-handlers.ts';
import { compareTrust, guessKeepsFactSql, storedTrustTier, trustRankSql, type TrustTier, type WriteTrust } from './tier.ts';
import { withEngineScope } from '../engine-scope.ts';
import { claimOriginTier, type ClaimOrigin } from '../facts/claim-origin.ts';
import { claimOriginTrust } from './claim-origin-rows.ts';
import { factWithdrawnSql, rederiveHiddenSql } from '../eligibility/sql.ts';
import { OWNER_ONLY_READ_MODE_FN, ownerOnlyForm, ownerOnlySourceSql, ownerOnlyTimelineSql } from '../access/owner-only.ts';
import { recordSchemaVersionIfKnown, schemaVersionSeen } from '../migrate-pending.ts';
import { restoreFactRow, type FactPreimage } from '../generations/adapters/fact-rows.ts';
import { readFenceBlocks, type FenceBlocks } from '../generations/fence.ts';
import { holdingSlugSql, parseFactsFenceFor } from '../facts-fence.ts';


type FenceFact = NewFact & { row_num: number; claim_origin?: ClaimOrigin };
const WRITER_RANK = trustRankSql(`COALESCE(NULLIF(current_setting('gbrain.write_trust_tier', true), ''), 'unknown')`);

/** The owner was asked to widen fact `f` and has not agreed. */
const unansweredSql = (f: string) => askedToWidenSql(f, ['pending', 'rejected', 'undone']);

/** An unanswered widening proposal holds fact `f`, or one that was still open when the fact ended. */
const waitingWideningSql = (f: string) => `(${unansweredSql(f)} OR (${f}.expired_at IS NOT NULL AND ${askedToWidenSql(f)}))`;

/** Fact `f` keeps its narrower visibility though its fence row says `world`: the owner's missing answer holds it, or a page it came from is no longer there to be checked. */
const heldWideningSql = (f: string) => `${f}.visibility <> 'world' AND (${waitingWideningSql(f)} OR ${factInputGoneSql(f)})`;

const factsWhere = async (db: Pick<BrainEngine, 'executeRaw'>, sourceId: string, ids: readonly number[], holds: string): Promise<Set<number>> =>
  new Set(ids.length ? (await db.executeRaw<{ id: number }>(`SELECT f.id FROM facts f WHERE f.source_id = $1 AND f.id = ANY($2::bigint[]) AND ${holds}`, [sourceId, [...ids]])).map(r => Number(r.id)) : []);

/** The facts among `ids` that `heldWideningSql` holds. */
export const heldWidenings = (db: Pick<BrainEngine, 'executeRaw'>, sourceId: string, ids: readonly number[]): Promise<Set<number>> => factsWhere(db, sourceId, ids, heldWideningSql('f'));

/** Of them, those the owner's missing answer holds. One held only because a page it came from is gone is none of them: a row below it can come from that page too. */
export const askedWidenings = (db: Pick<BrainEngine, 'executeRaw'>, sourceId: string, ids: readonly number[]): Promise<Set<number>> => factsWhere(db, sourceId, ids, `f.visibility <> 'world' AND ${waitingWideningSql('f')}`);

/** A held fact that ended while its fence row stayed, and the row it had on its page. */
export interface EndedHold { id: number; slug: string; row_num: number; fact: string; preimage: FactPreimage; /** The open fact that was saved at that row afterwards. */ opened: number | null }

/**
 * The held facts of a source (or of one page) that ended without an answer from the owner, or whose question closed when the fact was taken back. Before 0.60.898.0 the nightly
 * reconcile ended one as a repeat of a private fact with the same words, and its fence row still says `world`. The record
 * of that end names the row, so another row with the same words is never taken for it. Nor is a row somebody deleted or changed
 * and wrote again (rowStayed), and no fact counts once the owner has opened one in its words (on a holding page: of the same entity). `opened` names a fact only when
 * the row was saved again after the end, and nobody on the brain's own machine has saved it since.
 */
export const endedHolds = (db: Pick<BrainEngine, 'executeRaw'>, sourceId: string, slug?: string): Promise<EndedHold[]> => findEndedHolds(db, sourceId, slug ?? null);

/** endedHolds; with `ids`, these held facts however they ended, a forget included, whether or not they still have their row. */
async function findEndedHolds(db: Pick<BrainEngine, 'executeRaw'>, sourceId: string, slug: string | null, ids?: readonly number[]): Promise<EndedHold[]> {
  const found = await db.executeRaw<EndedHold & { generation: number | null; ended: string }>(`SELECT DISTINCT ON (c.source_markdown_slug, r.row_num) c.id, c.source_markdown_slug AS slug, r.row_num, c.fact, r.preimage,
      r.generation, c.expired_at::text AS ended,
      (SELECT o.id FROM facts o WHERE o.source_id = c.source_id AND o.source_markdown_slug = c.source_markdown_slug AND o.row_num = r.row_num AND o.fact = c.fact
          AND o.visibility = 'world' AND o.expired_at IS NULL AND o.created_at >= c.expired_at
          AND NOT EXISTS (SELECT 1 FROM persistence_requests q WHERE q.source_id = o.source_id AND q.operation = 'remember' AND q.state = 'committed'
            AND q.authority->>'remote' = 'false' AND q.outcome->>'id' = o.id::text)) AS opened
    FROM facts c CROSS JOIN LATERAL (${ids ? 'SELECT c.row_num, NULL::jsonb AS preimage, NULL::bigint AS generation WHERE c.row_num IS NOT NULL UNION ALL ' : ''}(SELECT (i.preimage->>'row_num')::integer AS row_num, i.preimage, i.generation_id AS generation FROM derived_generation_items i
      WHERE c.row_num IS NULL AND i.item_key = 'fact:' || c.id AND i.action = 'retired' ORDER BY i.generation_id DESC LIMIT 1)) r
    WHERE c.source_id = $1 AND ($2::text IS NULL OR c.source_markdown_slug = $2) AND c.expired_at IS NOT NULL AND c.superseded_by IS NULL
      AND c.visibility <> 'world' AND r.row_num IS NOT NULL AND ${ids ? `c.id = ANY($3::bigint[]) AND ${askedToWidenSql('c')}` : `c.row_num IS NULL AND r.preimage->>'expired_at' IS NULL AND (${unansweredSql('c')} OR (${askedToWidenSql('c')} AND ${factWithdrawnSql('c')}))`}
      AND NOT EXISTS (SELECT 1 FROM facts w WHERE w.source_id = c.source_id AND w.source_markdown_slug = c.source_markdown_slug AND w.fact = c.fact
        AND (NOT ${holdingSlugSql('c.source_markdown_slug')} OR w.entity_slug IS NOT DISTINCT FROM c.entity_slug)
        AND w.visibility = 'world' AND w.trust_tier = 'user_confirmed' AND (w.expired_at IS NULL OR w.expired_at > c.expired_at))
    ORDER BY c.source_markdown_slug, r.row_num, c.id DESC`, [sourceId, slug, ...(ids ? [[...ids]] : [])]);
  const holds: EndedHold[] = [];
  for (const { generation, ended, ...h } of found) {
    const hold = { ...h, id: Number(h.id), row_num: Number(h.row_num), opened: h.opened === null ? null : Number(h.opened) };
    if (await rowStayed(db, sourceId, hold, generation === null ? null : Number(generation), ended)) holds.push(hold);
  }
  return holds;
}

/** Whether every facts table the page is known to have had since the fact `hold` ended, in the record of that end and in the saved versions, has its row as it was. A text whose table can't be read says nothing. */
async function rowStayed(db: Pick<BrainEngine, 'executeRaw'>, sourceId: string, hold: Pick<EndedHold, 'slug' | 'row_num' | 'fact'>, generation: number | null, ended: string): Promise<boolean> {
  const has = (blocks: FenceBlocks) => {
    const read = [blocks.body, blocks.timeline].flatMap(block => block === null ? [] : [parseFactsFenceFor(block, { slug: hold.slug })]);
    return !read.length || read.some(r => r.warnings.length > 0 || r.facts.some(f => f.active && f.rowNum === hold.row_num && f.claim === hold.fact && f.visibility === 'world'));
  };
  const saves = generation === null ? [] : await db.executeRaw<{ fence: FenceBlocks }>(`WITH RECURSIVE since AS (SELECT id, superseded_by, completeness FROM derived_generations WHERE id = $1::bigint
      UNION ALL SELECT g.id, g.superseded_by, g.completeness FROM since s JOIN derived_generations g ON g.id = s.superseded_by AND g.id > s.id)
    SELECT completeness->'fence' AS fence FROM since WHERE jsonb_typeof(completeness->'fence') = 'object'`, [generation]);
  if (!saves.every(save => has(save.fence))) return false;
  const versions = await db.executeRaw<{ compiled_truth: string; timeline: string | null }>(`SELECT v.compiled_truth, v.timeline FROM page_versions v JOIN pages p ON p.id = v.page_id
    WHERE p.source_id = $1 AND p.slug = $2 AND v.snapshot_at >= $3::timestamptz AND v.compiled_truth IS NOT NULL AND v.is_deleted IS NOT TRUE`, [sourceId, hold.slug, ended]);
  return versions.every(version => {
    const read = readFenceBlocks(version, 'facts');
    return read.state !== 'parsed' || has(read.blocks);
  });
}

/**
 * Whether the text of a page still says `world` in the words of a private fact among `reached`, though what stands there is held narrower and
 * nobody told it for everyone. Taking that fact back then covers `world` too, or its words would stay with everyone who reads the page. `reached` are
 * the facts in its words that its withdrawal reaches.
 */
export async function heldRowSaysWorld(db: Pick<BrainEngine, 'executeRaw'>, sourceId: string, reached: ReadonlyArray<{ id: number; visibility: string; live: boolean; slug: string | null; fact: string }>): Promise<boolean> {
  const [schema] = await db.executeRaw<{ present: boolean }>("SELECT pg_catalog.to_regclass('public.trust_proposals') IS NOT NULL AND pg_catalog.to_regclass('public.derived_generation_items') IS NOT NULL AS present");
  const narrower = reached.filter(f => f.visibility !== 'world');
  if (!schema?.present || !narrower.length) return false;
  const asked = new Set((await db.executeRaw<{ id: number }>(`SELECT f.id FROM facts f WHERE f.id = ANY($1::bigint[]) AND ${askedToWidenSql('f')}`, [narrower.map(f => f.id)])).map(f => Number(f.id)));
  if (!asked.size) return false;
  const ended = await findEndedHolds(db, sourceId, null, narrower.filter(f => !f.live && asked.has(f.id)).map(f => f.id));
  const held = [...narrower.filter(f => f.live && asked.has(f.id)), ...ended];
  const pages = new Map((await db.executeRaw<Parameters<typeof readFenceBlocks>[0] & { slug: string }>('SELECT slug, compiled_truth, timeline, body_storage FROM pages WHERE source_id = $1 AND slug = ANY($2::text[]) AND deleted_at IS NULL',
    [sourceId, [...new Set(held.flatMap(f => f.slug ?? []))]])).map(page => [page.slug, page]));
  const says = held.some(({ slug, fact }) => {
    const page = slug === null ? undefined : pages.get(slug), read = page && readFenceBlocks(page, 'facts');
    if (!read || read.state === 'absent') return false;
    if (read.state !== 'parsed') return true;
    return [read.blocks.body, read.blocks.timeline].some(block => {
      const table = block === null ? null : parseFactsFenceFor(block, { slug: slug! });
      return table !== null && (table.warnings.length > 0 || table.facts.some(f => f.active && f.claim === fact && f.visibility === 'world'));
    });
  });
  if (!says) return false;
  const opened = new Set(ended.map(hold => hold.opened)), world = reached.filter(f => f.visibility === 'world');
  if (world.some(f => f.live && !opened.has(f.id))) return false;
  for (const slug of new Set(world.flatMap(f => f.live ? [] : f.slug ?? []))) {
    const page = pages.get(slug) ?? (await db.executeRaw<Parameters<typeof readFenceBlocks>[0]>('SELECT compiled_truth, timeline, body_storage FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL', [sourceId, slug]))[0];
    const read = page && readFenceBlocks(page, 'facts');
    if (read?.state !== 'parsed') continue;
    const words = new Set(world.map(f => f.fact));
    const rows = [read.blocks.body, read.blocks.timeline].flatMap(block => block === null ? [] : parseFactsFenceFor(block, { slug }).facts).filter(f => f.active && f.visibility === 'world' && words.has(f.claim));
    if ((await rowsOpenBefore(db, sourceId, slug, rows.map(f => ({ row_num: f.rowNum, fact: f.claim })), world.map(f => f.id))).length) return false;
  }
  return true;
}

const asksForWorld = (row: { visibility?: string | null; expired_at?: unknown }) => row.visibility === 'world' && row.expired_at == null;

/** Of `holds`, the one whose row this is. */
export const holdOfRow = (holds: readonly EndedHold[], row: { row_num: number; fact: string; visibility?: string | null; expired_at?: unknown }): EndedHold | undefined =>
  asksForWorld(row) ? holds.find(h => h.row_num === row.row_num && h.fact === row.fact) : undefined;

/** Puts the ended holds of these free rows back as they were saved; one that was taken back gets its row back and stays ended. Returns the row numbers they took. */
export async function returnEndedHolds(tx: BrainEngine, sourceId: string, slug: string, free: readonly FenceFact[]): Promise<Set<number>> {
  const back = new Set<number>();
  if (!free.some(asksForWorld)) return back;
  const holds = await endedHolds(tx, sourceId, slug);
  for (const row of free) {
    const hold = holdOfRow(holds, row);
    if (!hold || (await tx.executeRaw('SELECT 1 FROM facts WHERE source_id = $1 AND source_markdown_slug = $2 AND row_num = $3', [sourceId, slug, row.row_num])).length) continue;
    if (await restoreFactRow(tx, sourceId, { ...hold.preimage })) back.add(row.row_num);
  }
  const left = free.filter(row => asksForWorld(row) && !back.has(row.row_num));
  const gone = left.length ? await tx.executeRaw<{ id: number }>(`SELECT c.id FROM facts c WHERE c.source_id = $1 AND c.source_markdown_slug = $2 AND c.fact = ANY($3::text[]) AND c.row_num IS NULL AND c.expired_at IS NOT NULL
    AND c.visibility <> 'world' AND ${askedToWidenSql('c')} AND ${factWithdrawnSql('c')}`, [sourceId, slug, left.map(row => row.fact)]) : [];
  for (const hold of gone.length ? await findEndedHolds(tx, sourceId, slug, gone.map(f => Number(f.id))) : []) {
    if (!left.some(row => holdOfRow([hold], row))) continue;
    const kept = await tx.executeRaw(`UPDATE facts SET row_num = $4 WHERE id = $3 AND source_id = $1 AND row_num IS NULL
      AND NOT EXISTS (SELECT 1 FROM facts o WHERE o.source_id = $1 AND o.source_markdown_slug = $2 AND o.row_num = $4) RETURNING id`, [sourceId, slug, hold.id, hold.row_num]);
    if (kept.length) back.add(hold.row_num);
  }
  return back;
}

/** New rows stored narrower than their cell says, by row number: `copy` is the more trusted private fact that a row restates, `beside` the row of one that is written with it. */
export type HeldRestatements = Map<number, { from: string; copy?: { id: number; trust_tier: string }; beside?: number }>;

/** The first private row without a note above `rowNum` that states `fact` of `entity`, while no row without a note states it for everyone. */
export function privateRowAbove<T extends FenceFact>(rows: readonly T[], fact: string, entity: string | null, rowNum = Infinity): T | undefined {
  const own = rows.filter(r => !r.claim_origin && r.expired_at == null && r.fact === fact && (r.entity_slug ?? null) === entity);
  return own.some(r => r.visibility === 'world') ? undefined : own.find(r => r.visibility === 'private' && r.row_num < rowNum);
}

/**
 * GST-2511: the new world rows that restate the claim of a non-world fact of this page more trusted than the writer, or than
 * whoever the row's own note names. GST-2900: so does a row restating such a fact of its own entity kept on another page (or
 * on none), while no world fact of that entity states it (restatedPrivateCopy's rule for remember). And so does a row whose
 * note names who said it, below a private one without a note that is written with it: a new brain reads both at once, and
 * the facts of a restored page are still ended here.
 */
export async function restatedPrivateRows(tx: BrainEngine, sourceId: string, slug: string, rows: readonly FenceFact[]): Promise<HeldRestatements> {
  const held: HeldRestatements = new Map();
  const restated = rows.filter(r => r.visibility === 'world');
  if (!restated.length) return held;
  if (schemaVersionSeen(tx) === undefined) await recordSchemaVersionIfKnown(tx);
  for (const copy of await withEngineScope(tx, () => tx.listTrustedPrivateCopies(sourceId, slug, restated.map(r => ({ row_num: r.row_num, fact: r.fact, entity: r.entity_slug ?? null,
    said_by: r.claim_origin ? claimOriginTier(r.claim_origin) : null }))))) held.set(Number(copy.row_num), { from: copy.visibility, copy: { id: Number(copy.id), trust_tier: copy.trust_tier } });
  for (const row of restated.filter(r => r.claim_origin && !held.has(r.row_num))) {
    const own = privateRowAbove(rows, row.fact, row.entity_slug ?? null, row.row_num);
    if (own) held.set(row.row_num, { from: 'private', beside: own.row_num });
  }
  return held;
}

/**
 * Of `rows`, the numbers of those whose fact was open for everyone when it ended while the row stayed (rowStayed). A narrower
 * fact in the same words with a question to widen it speaks against a row when it had the same row, or when it had ended
 * before somebody less trusted than the owner's page saved the open fact. With `among`, only these facts are looked at.
 */
export async function rowsOpenBefore(db: Pick<BrainEngine, 'executeRaw'>, sourceId: string, slug: string, rows: ReadonlyArray<{ row_num: number; fact: string }>, among?: readonly number[]): Promise<number[]> {
  if (!rows.length) return [];
  const retired = (f: string) => `derived_generation_items i WHERE i.item_key = 'fact:' || ${f}.id AND i.action = 'retired'`;
  const found = await db.executeRaw<{ row_num: number; fact: string; generation: number; ended: string }>(`SELECT DISTINCT ON (r.row_num) r.row_num, r.fact, o.generation_id AS generation, w.expired_at::text AS ended
    FROM jsonb_to_recordset($3::text::jsonb) AS r(row_num integer, fact text)
    JOIN facts w ON w.source_id = $1 AND w.source_markdown_slug = $2 AND w.fact = r.fact AND w.expired_at IS NOT NULL${among ? ' AND w.id = ANY($4::bigint[])' : ''}
    CROSS JOIN LATERAL (SELECT i.generation_id, i.preimage FROM ${retired('w')} ORDER BY i.generation_id DESC LIMIT 1) o
    WHERE (o.preimage->>'row_num')::integer = r.row_num AND o.preimage->>'visibility' = 'world' AND o.preimage->>'expired_at' IS NULL
      AND NOT EXISTS (SELECT 1 FROM facts c JOIN trust_proposals tp ON tp.related_table = 'facts' AND tp.related_id = c.id AND tp.before_state->'visibility' IS NOT NULL
        WHERE c.source_id = $1 AND c.source_markdown_slug = $2 AND c.fact = r.fact AND c.visibility <> 'world'
          AND (c.row_num = r.row_num OR EXISTS (SELECT 1 FROM ${retired('c')} AND (i.preimage->>'row_num')::integer = r.row_num)
            OR c.row_num IS NULL AND NOT EXISTS (SELECT 1 FROM ${retired('c')})
            OR ${trustRankSql('w.trust_tier')} < ${trustRankSql("'operator_curated'")} AND EXISTS (SELECT 1 FROM derived_generations g, ${retired('c')} AND g.id = i.generation_id AND g.created_at <= w.created_at)))
    ORDER BY r.row_num, w.id DESC`, [sourceId, slug, JSON.stringify(rows.map(r => ({ row_num: r.row_num, fact: r.fact }))), ...(among ? [[...among]] : [])]);
  const open: number[] = [];
  for (const row of found) if (await rowStayed(db, sourceId, { slug, row_num: Number(row.row_num), fact: row.fact }, Number(row.generation), row.ended)) open.push(Number(row.row_num));
  return open;
}

const rowAt = async (db: BrainEngine, sourceId: string, slug: string, rowNum: number, live = '') => (await db.executeRaw<{ id: number; trust_tier: string }>(
  `SELECT id, trust_tier FROM facts WHERE source_id = $1 AND source_markdown_slug = $2 AND row_num = $3${live}`, [sourceId, slug, rowNum]))[0];
const liveRowAt = (db: BrainEngine, sourceId: string, slug: string, rowNum: number) => rowAt(db, sourceId, slug, rowNum, ' AND expired_at IS NULL');

/** After their insert: asks the owner to widen each row of `held` that restates a private fact. */
export async function askToWiden(db: BrainEngine, sourceId: string, slug: string, held: HeldRestatements): Promise<string[]> {
  const refs: string[] = [];
  for (const [rowNum, { from, copy: stored, beside }] of held) {
    const copy = stored ?? (beside === undefined ? undefined : await rowAt(db, sourceId, slug, beside));
    const restatement = copy ? await liveRowAt(db, sourceId, slug, rowNum) : undefined;
    if (!copy || !restatement) continue;
    refs.push((await recordContestedFact(db, { sourceId, oldId: Number(copy.id), oldTier: storedTrustTier(copy.trust_tier), newId: Number(restatement.id),
      newTier: storedTrustTier(restatement.trust_tier), guard: 'fence_projection', visibility: { from, to: 'world' } })).proposal_ref);
  }
  return refs;
}

export interface FenceGuard<T extends FenceFact> {
  /** The fence rows to insert (held and rejected rows removed, moved rows removed). */
  rows: T[];
  /** After the caller's expiry and insert: proposals for contested rows (their tp refs), receipts for flagged rows. */
  finish(tx: BrainEngine): Promise<string[]>;
}

/**
 * Before the caller expires stale fence rows: detaches rows the writer may
 * not supersede. `expired()` runs the caller's expiry; then guarded renumbers
 * move and new rows are gated.
 */
export async function guardFenceRows<T extends FenceFact>(tx: BrainEngine, input: { sourceId: string; slug: string; /** The page's permanent id, when the caller read it (a held row is bound to it). */ pageId?: number; incoming: string; rows: T[]; cfg: (db: BrainEngine) => Promise<WriteGateConfig>;
  /** #8819: rows the fence never held, which this write keeps as they are. */ kept?: readonly number[] },
  expire: () => Promise<unknown>): Promise<FenceGuard<T>> {
  const { sourceId, slug, incoming } = input;
  // GST-2511: a contested row a widening proposal stored narrower (pending, rejected or undone) is held at its visibility
  // while the fence still asks for world at its position. GST-2891: whatever the writer's tier: re-deriving the unchanged
  // row (a sync after an unrelated edit, a re-put) is not the owner's accept, which alone applies the widening.
  // So is a private row that came from a page no longer there to be checked (factInputGoneSql). One that was taken back keeps its place too:
  // a new one would say its words again at the cell's visibility.
  const held = `${heldWideningSql('f')}
    AND EXISTS (SELECT 1 FROM jsonb_to_recordset($3::text::jsonb) AS w(row_num integer, fact text, visibility text)
      WHERE w.row_num = f.row_num AND w.fact = f.fact AND w.visibility = 'world')`;
  // #8194: a row `gbrain repair open-facts` opens (withOpenFacts: only private to world, same row number and claim) is guarded at
  // any tier, so it is detached before the expiry and moves back in place as world, keeping its id and tier.
  const opened = openedFactRowSql('f', '$3');
  // A more trusted row, or one a guess may not end (guessKeepsFact).
  const above = `(${trustRankSql('f.trust_tier')} > ${WRITER_RANK} OR ${guessKeepsFactSql('f')})`;
  const guarded = (await tx.executeRaw<{ id: number; row_num: number; fact: string; visibility: string; trust_tier: string; above: boolean; held: boolean; opened: boolean }>(
    `SELECT f.id, f.row_num, f.fact, f.visibility, f.trust_tier, (f.expired_at IS NULL AND ${above}) AS above, (${held}) AS held, ${opened} AS opened FROM facts f
      WHERE f.source_id = $1 AND f.source_markdown_slug = $2 AND f.row_num IS NOT NULL AND (f.expired_at IS NULL OR (${held} AND ${factWithdrawnSql('f')}))
        AND (COALESCE(f.source, '') NOT LIKE 'cli:extract-conversation-facts%'
          OR EXISTS (SELECT 1 FROM jsonb_to_recordset($3::text::jsonb) AS c(row_num integer) WHERE c.row_num = f.row_num))
        AND NOT EXISTS (SELECT 1 FROM jsonb_to_recordset($3::text::jsonb) AS n(row_num integer, fact text, visibility text)
          WHERE n.row_num = f.row_num AND n.fact = f.fact AND n.visibility = f.visibility)
        AND (${above} OR (${held}) OR ${opened})
      ORDER BY f.row_num FOR UPDATE`, [sourceId, slug, incoming])).filter(row => !input.kept?.includes(Number(row.id)));
  if (guarded.length) await tx.executeRaw('UPDATE facts SET row_num = NULL WHERE id = ANY($1::bigint[])', [guarded.map(g => Number(g.id))]);
  await expire();
  // A fence with no rows and nothing guarded has nothing to place or gate (#6007: no reads on a fence-free publish).
  if (!input.rows.length && !guarded.length) return { rows: [], async finish() { return []; } };
  // One row more, with no number, when a fact of this page has no row yet: only then is there one to adopt (#14735). And one when a fact lost its row: only then can its line be back. And one when a held fact ended: only then can it come back.
  const taken = await tx.executeRaw<{ row_num: number | null; lost: 'row' | 'hold' | null }>(
    `SELECT row_num, NULL::text AS lost FROM facts WHERE source_id = $1 AND source_markdown_slug = $2 AND row_num IS NOT NULL AND expired_at IS NULL
      UNION ALL SELECT NULL::integer, 'row' WHERE EXISTS (SELECT 1 FROM facts WHERE source_id = $1 AND source_markdown_slug = $2 AND row_num IS NULL AND expired_at IS NULL)
      UNION ALL SELECT NULL::integer, 'hold' WHERE EXISTS (SELECT 1 FROM facts c WHERE c.source_id = $1 AND c.source_markdown_slug = $2 AND c.row_num IS NULL AND c.expired_at IS NOT NULL AND c.visibility <> 'world' AND ${askedToWidenSql('c')})
      UNION ALL SELECT NULL::integer, NULL WHERE EXISTS (SELECT 1 FROM facts WHERE source_id = $1 AND entity_slug = $2 AND source_markdown_slug IS NULL AND row_num IS NULL AND expired_at IS NULL)`, [sourceId, slug]);
  const occupied = new Set(taken.flatMap(r => r.row_num == null ? [] : [Number(r.row_num)]));
  let rows = input.rows;
  const contested: typeof guarded = [];
  const moves: Array<{ id: number; row_num: number; visibility: string }> = [];
  // A row whose own fact is held narrower than its cell takes in no other fact. Such a row, or one whose note says who said it, opens no other fact in its words either.
  const isHeld = (r: FenceFact) => guarded.some(g => g.held && !g.opened && Number(g.row_num) === r.row_num && g.fact === r.fact);
  const asks = (r: FenceFact) => r.claim_origin != null || isHeld(r);
  for (const g of guarded) {
    const free = rows.filter(r => r.fact === g.fact && !occupied.has(r.row_num));
    const reopened = g.opened ? free.find(r => r.row_num === Number(g.row_num) && r.visibility === 'world') : undefined;
    if (reopened) {
      moves.push({ id: Number(g.id), row_num: reopened.row_num, visibility: 'world' });
      occupied.add(reopened.row_num);
      rows = rows.filter(r => r !== reopened);
      continue;
    }
    // A held fact keeps its own row, also when it is more trusted than the writer: an ended fact in its words can still have the number of another row.
    if (!g.above || g.held) {
      const target = free.find(r => r.row_num === Number(g.row_num));
      if (!target) { if (g.above) contested.push(g); continue; }
      moves.push({ id: Number(g.id), row_num: target.row_num, visibility: g.visibility });
      occupied.add(target.row_num);
      rows = rows.filter(r => r !== target);
      continue;
    }
    const active = free.filter(r => r.expired_at == null && !isHeld(r));
    // The owner made its own row private, unless the page still states it for everyone in a row that doesn't ask: then the rows moved.
    const closed = g.visibility === 'world' && !active.some(r => r.visibility === 'world' && !asks(r)) ? active.find(r => r.row_num === Number(g.row_num) && r.visibility === 'private') : undefined;
    const target = closed ?? active.find(r => r.visibility === g.visibility) ?? (g.visibility === 'world' ? active.find(r => r.visibility === 'private') : undefined);
    if (!target) { contested.push(g); continue; }
    moves.push({ id: Number(g.id), row_num: target.row_num, visibility: target.visibility ?? g.visibility });
    occupied.add(target.row_num);
    rows = rows.filter(r => r !== target);
  }
  // #6574: every guarded row moves in one statement; each starts detached (row_num NULL), so no move collides with another.
  if (moves.length) await tx.executeRaw(`UPDATE facts f SET row_num = m.row_num, visibility = m.visibility FROM jsonb_to_recordset($1::text::jsonb) AS m(id bigint, row_num integer, visibility text)
    WHERE f.id = m.id`, [JSON.stringify(moves)]);
  const back = taken.some(r => r.lost === 'row') ? await rejoinLostRows(tx, sourceId, slug, rows.filter(r => !occupied.has(r.row_num)), input.rows.filter(r => !asks(r))) : new Set<number>();
  for (const rowNum of back) occupied.add(rowNum);
  if (back.size) rows = rows.filter(r => !back.has(r.row_num));
  const returned = taken.some(r => r.lost === 'hold') ? await returnEndedHolds(tx, sourceId, slug, rows.filter(r => !occupied.has(r.row_num))) : new Set<number>();
  for (const rowNum of returned) occupied.add(rowNum);
  if (returned.size) rows = rows.filter(r => !returned.has(r.row_num));
  // #14735: a fact saved before its page existed is the fact a new row states; it takes the row instead of a second copy.
  const adopted = taken.some(r => r.row_num == null && !r.lost) ? await adoptStatedFacts(tx, sourceId, slug, rows.filter(r => !occupied.has(r.row_num)), above) : new Set<number>();
  for (const rowNum of adopted) occupied.add(rowNum);
  if (adopted.size) rows = rows.filter(r => !adopted.has(r.row_num));
  const gated: Array<{ row: T; decision: GatedRowDecision }> = [];
  const inserted: T[] = [];
  // Only new rows are gated; owner-tier writers (tool_observed and above) never are, so they read no gate config.
  let trust: WriteTrust | null = null;
  const writerTrust = async (db: BrainEngine) => trust ??= await currentWriteTrust(db) ?? { tier: 'unknown', origin: null };
  // A row whose cell says an agent saved it or it came from outside is gated at that trust, whoever writes the page (facts/claim-origin.ts).
  const below = (t: WriteTrust) => compareTrust(t.tier, 'tool_observed') < 0;
  const added = rows.filter(r => !occupied.has(r.row_num));
  const cfg = added.length && (below(await writerTrust(tx)) || added.some(r => r.claim_origin)) ? await input.cfg(tx) : null;
  // Only a row this write inserts at a guarded row's old position replaces it; a moved row never does.
  const fresh = new Set(rows.filter(r => !occupied.has(r.row_num)).map(r => r.row_num));
  // GST-2511: a new world row that replaces a guarded non-world row, or restates a more trusted private claim
  // (restatedPrivateRows), is inserted at that row's visibility; its proposal carries the widening, which only the owner's
  // accept applies.
  const widened: HeldRestatements = new Map();
  for (const g of contested) {
    const at = rows.find(r => r.row_num === Number(g.row_num) && fresh.has(r.row_num));
    if (at && g.visibility !== 'world' && at.visibility === 'world') widened.set(at.row_num, { from: g.visibility });
  }
  for (const [rowNum, hold] of await restatedPrivateRows(tx, sourceId, slug, rows.filter(r => fresh.has(r.row_num) && !widened.has(r.row_num)))) widened.set(rowNum, hold);
  if (widened.size) rows = rows.map(r => fresh.has(r.row_num) && widened.has(r.row_num) ? { ...r, visibility: widened.get(r.row_num)!.from } : r);
  for (const row of rows) {
    if (!cfg || occupied.has(row.row_num)) { inserted.push(row); continue; }
    const rowTrust = claimOriginTrust(await writerTrust(tx), row.claim_origin);
    if (!below(rowTrust)) { inserted.push(row); continue; }
    const decision = decideFactWrite({ fact: row.fact, context: row.context ?? null, source: row.source ?? null }, { sourceId, slug, pageId: input.pageId,
      payload: { fact: row.fact, kind: row.kind, visibility: row.visibility, entity_slug: row.entity_slug, source: row.source, context: row.context ?? null, row_num: row.row_num },
      input: gateInput(rowTrust, null), cfg });
    if (decision.action === 'hold') { await recordWriteGateHold(tx, decision.hold!); continue; }
    if (decision.action === 'reject') continue;
    inserted.push(row);
    if (decision.assessment.verdict === 'flag') gated.push({ row, decision });
  }
  return {
    rows: inserted,
    async finish(db) {
      const refs: string[] = [];
      const at = (rowNum: number) => liveRowAt(db, sourceId, slug, rowNum);
      for (const g of contested) {
        const replacement = fresh.has(Number(g.row_num)) ? await at(Number(g.row_num)) : undefined;
        if (replacement) {
          refs.push((await recordContestedFact(db, { sourceId, oldId: Number(g.id), oldTier: storedTrustTier(g.trust_tier), newId: Number(replacement.id),
            newTier: storedTrustTier(replacement.trust_tier), guard: 'fence_projection', rewordedInFile: readsFile(await writerTrust(db)),
            ...(widened.has(Number(g.row_num)) ? { visibility: { from: widened.get(Number(g.row_num))!.from, to: 'world' } } : {}) })).proposal_ref);
        } else {
          const { id } = await insertTrustProposal(db, { action: 'forget', sourceId, target: { table: 'facts', id: Number(g.id) }, proposer: 'fence_projection',
            before: { guard: 'fence_projection', fact: { id: Number(g.id), tier: storedTrustTier(g.trust_tier) }, writer_tier: (await writerTrust(db)).tier, slug, ...(readsFile(await writerTrust(db)) ? { from_file: true } : {}) } });
          refs.push(`tp${id}`);
        }
      }
      refs.push(...await askToWiden(db, sourceId, slug, widened));
      for (const { row, decision } of gated) {
        const stored = await at(row.row_num);
        if (stored) await recordFlaggedRow(db, decision, { table: 'facts', id: Number(stored.id), sourceId });
      }
      return refs;
    },
  };
}

/**
 * Facts of the page that lost their row and stay saved. One that waits for the owner (trust/deleted-lines.ts) takes the
 * free row that states it again, with its id and trust, and turns private there when the row is private. A world one whose
 * claim, in any spelling with its fingerprint, the page states only as private turns private too, so the line's new
 * visibility holds for the old copy. Returns the rows taken.
 */
async function rejoinLostRows(tx: BrainEngine, sourceId: string, slug: string, free: readonly FenceFact[], lines: readonly FenceFact[]): Promise<Set<number>> {
  const live = JSON.stringify(lines.filter(r => r.expired_at == null).map(r => ({ fact: r.fact, visibility: r.visibility, entity: r.entity_slug ?? null })));
  const lost = await tx.executeRaw<{ id: number; fact: string; visibility: string; entity_slug: string | null; waits: boolean; narrowed: boolean }>(`SELECT f.id, f.fact, f.visibility, f.entity_slug, ${waitingFactSql('f')} AS waits,
      f.visibility = 'world' AND COALESCE((SELECT bool_and(n.visibility = 'private') FROM jsonb_to_recordset($3::text::jsonb) AS n(fact text, visibility text, entity text)
        WHERE n.entity IS NOT DISTINCT FROM f.entity_slug AND (n.fact = f.fact OR gbrain_fact_fingerprint(n.fact) = gbrain_fact_fingerprint(f.fact))), false) AS narrowed
    FROM facts f WHERE f.source_id = $1 AND f.source_markdown_slug = $2 AND f.row_num IS NULL AND f.expired_at IS NULL ORDER BY f.id FOR UPDATE`, [sourceId, slug, live]);
  const taken = new Set<number>();
  const moves = lost.flatMap(f => {
    const same = f.waits ? free.filter(r => r.fact === f.fact && r.expired_at == null && (r.entity_slug ?? null) === f.entity_slug && !taken.has(r.row_num)) : [];
    const row = same.find(r => r.visibility === f.visibility) ?? (f.narrowed ? same[0] : undefined);
    if (row) taken.add(row.row_num);
    return row || f.narrowed ? [{ id: Number(f.id), row_num: row?.row_num ?? null, visibility: f.narrowed ? 'private' : f.visibility }] : [];
  });
  if (moves.length) await tx.executeRaw(`UPDATE facts f SET row_num = m.row_num, visibility = m.visibility FROM jsonb_to_recordset($1::text::jsonb) AS m(id bigint, row_num integer, visibility text)
    WHERE f.id = m.id`, [JSON.stringify(moves)]);
  return taken;
}

/** The page's live fence facts more trusted than the writer: the rows its field rewrite could lower. */
export async function factsAboveWriter(tx: BrainEngine, sourceId: string, slug: string): Promise<Array<{ id: number; tier: TrustTier }>> {
  return (await tx.executeRaw<{ id: number; trust_tier: string }>(`SELECT id, trust_tier FROM facts WHERE source_id = $1 AND source_markdown_slug = $2
      AND row_num IS NOT NULL AND expired_at IS NULL AND ${trustRankSql('trust_tier')} > ${WRITER_RANK}`, [sourceId, slug]))
    .map(r => ({ id: Number(r.id), tier: storedTrustTier(r.trust_tier) }));
}

/** What a lower-tier write would have done to a held take or timeline row. */
export type HeldChange = 'removed' | 'replaced' | 'deactivated' | 'detail_changed';
export type HeldTable = 'takes' | 'timeline_entries';
/** `gone` false: a removed row whose line the page still has in another form. */
export interface HeldRow { id: number; tier: TrustTier; change: HeldChange; gone?: boolean }

const OPEN_CONTEST = (table: HeldTable) => `EXISTS (SELECT 1 FROM trust_proposals tp WHERE tp.status = 'pending' AND tp.action = 'forget'
  AND tp.target_table = '${table}' AND tp.target_id = x.id)`;

/**
 * Of `ids`, the rows a write may not delete or overwrite, locked: rows more trusted than `writer` (the transaction's
 * declared tier when omitted) and, with `pending`, rows an open contest already holds. A reconcile that restates the
 * page text passes `pending`: the held row is absent from that text by design. `preview` takes no lock.
 */
export async function heldRows(tx: BrainEngine, table: HeldTable, ids: readonly number[], opts: { writer?: TrustTier; pending?: boolean; preview?: boolean } = {}): Promise<Map<number, TrustTier>> {
  if (!ids.length) return new Map();
  const writer = opts.writer ? trustRankSql('$2::text') : WRITER_RANK;
  const rows = await tx.executeRaw<{ id: number; trust_tier: string }>(`SELECT x.id, x.trust_tier FROM ${table} x WHERE x.id = ANY($1::bigint[])
      AND (${trustRankSql('x.trust_tier')} > ${writer}${opts.pending ? ` OR ${OPEN_CONTEST(table)}` : ''}) ORDER BY x.id${opts.preview ? '' : ' FOR UPDATE'}`,
  opts.writer ? [[...ids], opts.writer] : [[...ids]]);
  return new Map(rows.map(r => [Number(r.id), storedTrustTier(r.trust_tier)]));
}

/**
 * Of a page's timeline rows `ids`, those a write leaves out of the page's text: rows `get_timeline` filters for a reader who
 * reads the page: by their inputs (access/owner-only.ts), a diary page or source label, or a `needs_rederive` mark. A page in
 * an owner-only source is filtered with its text, so its rows aren't withheld by their inputs. Every row is withheld on a
 * schema without the read mode (v328) and for a login that can't read every mark. `own`: filtered by more than a diary page or
 * label, which a person can also write in the page. `lock` holds the rows, so a mark that lands meanwhile is read or waits.
 */
export async function withheldTimelineRows(engine: BrainEngine, ids: readonly number[], lock = false): Promise<Array<{ id: number; own: boolean }>> {
  if (!ids.length) return [];
  if (lock) await engine.executeRaw('SELECT id FROM timeline_entries WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE', [[...ids]]);
  if (schemaVersionSeen(engine) === undefined) await recordSchemaVersionIfKnown(engine);
  const form = ownerOnlyForm(schemaVersionSeen(engine));
  if (form !== 'mode') return ids.map(id => ({ id, own: true }));
  return engine.executeRaw<{ id: number; own: boolean }>(`SELECT w.id, w.own FROM (SELECT x.id,
      (${ownerOnlyTimelineSql('x', form)} AND NOT ${ownerOnlySourceSql('p.source_id')}
        OR NOT ${rederiveHiddenSql('timeline_entries', 'x')}
        OR NOT (SELECT gbrain_owner_only_reads_complete('public.needs_rederive', 'r')) OR (SELECT ${OWNER_ONLY_READ_MODE_FN}()) = 'source') AS own,
      (COALESCE(x.source, '') ILIKE '%life/diary/%' OR p.slug ILIKE 'life/diary/%') AS diary
      FROM timeline_entries x JOIN pages p ON p.id = x.page_id WHERE x.id = ANY($1::bigint[])) w WHERE w.own OR w.diary`, [[...ids]]);
}

/**
 * The page's takes a fence re-projection would delete (`gone` row numbers), replace (claim, kind or holder differ at the
 * same row number) or deactivate, that are more trusted than the writer, locked before any of those statements run.
 */
export async function guardFenceTakes(tx: BrainEngine, pageId: number, incoming: ReadonlyArray<{ rowNum: number; claim: string; kind: string; holder: string; active: boolean }>,
  gone: readonly number[], opts: { pending?: boolean } = {}): Promise<Array<HeldRow & { page_id: number; row_num: number }>> {
  return guardTakeRows(tx, incoming.map(t => ({ page_id: pageId, row_num: t.rowNum, claim: t.claim, kind: t.kind, holder: t.holder, active: t.active })),
    gone.map(rowNum => ({ page_id: pageId, row_num: rowNum })), opts);
}

/** guardFenceTakes over several pages' rows at once (a reconcile batch); `pending` also holds rows an open contest holds. Locks the pages first, in lockPageKeys order. */
export async function guardTakeRows(tx: BrainEngine, incoming: ReadonlyArray<{ page_id: number; row_num: number; claim: string; kind: string; holder: string; active: boolean }>,
  gone: ReadonlyArray<{ page_id: number; row_num: number }>, opts: { pending?: boolean } = {}): Promise<Array<HeldRow & { page_id: number; row_num: number }>> {
  if (!incoming.length && !gone.length) return [];
  const rows = await tx.executeRaw<{ id: number; page_id: number; row_num: number; trust_tier: string; change: HeldChange }>(`WITH p AS MATERIALIZED (SELECT id FROM pages WHERE id = ANY($3::integer[]) ORDER BY source_id COLLATE "C", slug COLLATE "C" FOR KEY SHARE)
    SELECT x.id, x.page_id, x.row_num, x.trust_tier,
      CASE WHEN n.row_num IS NULL THEN 'removed' WHEN (x.claim, x.kind, x.holder) IS DISTINCT FROM (n.claim, n.kind, n.holder) THEN 'replaced'
        ELSE 'deactivated' END AS change
    FROM p JOIN takes x ON x.page_id = p.id
    LEFT JOIN jsonb_to_recordset($1::text::jsonb) AS n(page_id integer, row_num integer, claim text, kind text, holder text, active boolean)
      ON n.page_id = x.page_id AND n.row_num = x.row_num
    LEFT JOIN jsonb_to_recordset($2::text::jsonb) AS g(page_id integer, row_num integer) ON g.page_id = x.page_id AND g.row_num = x.row_num
    WHERE (${trustRankSql('x.trust_tier')} > ${WRITER_RANK}${opts.pending ? ` OR ${OPEN_CONTEST('takes')}` : ''})
      AND (g.row_num IS NOT NULL OR (n.row_num IS NOT NULL
        AND ((x.claim, x.kind, x.holder) IS DISTINCT FROM (n.claim, n.kind, n.holder) OR (x.active AND NOT n.active))))
    ORDER BY x.page_id, x.row_num FOR UPDATE OF x`,
  [JSON.stringify(incoming), JSON.stringify(gone), [...new Set([...incoming, ...gone].map(r => r.page_id))]]);
  return rows.map(r => ({ id: Number(r.id), page_id: Number(r.page_id), row_num: Number(r.row_num), tier: storedTrustTier(r.trust_tier), change: r.change }));
}

/** Files the owner's `forget` proposal for each held row (an open one is reused); returns their tp refs. A row a file read finds removed waits as `from_file` (trust/deleted-lines.ts). */
export async function contestHeldRows(tx: BrainEngine, input: { sourceId: string; slug: string; table: HeldTable; proposer: string; writer?: TrustTier; rows: readonly HeldRow[] }): Promise<string[]> {
  if (!input.rows.length) return [];
  const trust = await currentWriteTrust(tx), writer = input.writer ?? trust?.tier ?? 'unknown', fromFile = input.proposer === 'fence_projection' && readsFile(trust);
  const refs: string[] = [];
  for (const row of input.rows) {
    const { id } = await insertTrustProposal(tx, { action: 'forget', sourceId: input.sourceId, target: { table: input.table, id: row.id }, proposer: input.proposer,
      before: { guard: input.proposer, change: row.change, row: { id: row.id, tier: row.tier }, writer_tier: writer, slug: input.slug, ...(fromFile && row.change === 'removed' && row.gone !== false ? { from_file: true } : {}) } });
    refs.push(`tp${id}`);
  }
  return refs;
}
