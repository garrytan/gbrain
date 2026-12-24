/**
 * Text an older gbrain held back because it read like an instruction comes back, as it was saved.
 *
 * `write_gate.external_mode=quarantine` (the default once), and a detector error on external text, kept such text out of memory: a fact or take went to `write_gate_holds`, a page was hidden (`frontmatter.quarantine`
 * with reason `instruction_like`). `gbrain post-upgrade` and the `bookkeeping_gc` maintenance phase release all of it.
 *
 * - As saved: the text and every field the writer passed are stored unchanged. The row keeps the tier and origin it was
 *   held with, so a stranger's words are never shown as the user's (`gbrain trust release` is the owner's confirmation
 *   and raises the tier; this never does). Its visibility is kept, and it is private when the page it came from, or the
 *   entity page it names, is private.
 * - Where its writer would have put it: the fence row the page already holds, the conversation page's facts, or a new row
 *   on the entity's page (through the page door on a managed brain, trust/release-publish.ts), else a database row.
 * - One transaction or one journaled request per item: the row is stored and the hold marked `released` together. The
 *   work list is what is still held, so an interrupted run continues and a finished item is never stored twice.
 * - Nothing is dropped. An item that can't be stored now stays held and is counted by its reason: its page is deleted
 *   (`page_deleted`), was never created (`page_missing`) or was never tied to one page (`page_unknown`), its row on the page was edited or removed since
 *   (`row_changed`), another fact or take is stored under its row number (`row_taken`), the user withdrew the fact
 *   (`withdrawn`), a take's inputs aren't fully known and one may be the owner's alone (`inputs_unknown`), the page is code or an image (`page_not_text`), or another error.
 * - The gate's default (`flag`) marks what comes back like any other save of it, and never holds it again.
 * - The owner's own `write_gate.external_mode` of `quarantine` or `reject`, or one that can't be read, leaves everything held.
 */
import type { BrainEngine, NewFact, TakeBatchInput } from '../engine.ts';
import type { GBrainConfig } from '../config.ts';
import { isEngineCapabilityRefusal } from '../engine-capability-refusal.ts';
import { lockedBeliefBatch } from '../belief/writers.ts';
import { isHoldingSlug, parseFactsFenceFor } from '../facts-fence.ts';
import { insertConversationFacts } from '../facts/conversation-publication.ts';
import { assertFactNotWithdrawn } from '../facts/single-prepare.ts';
import { nextFreeRowNum } from '../fence-repair/normalize.ts';
import { storedFenceRows } from '../fence-repair/import-step.ts';
import { printJunkQuarantineReleaseNotice, releaseHiddenPages } from '../junk-quarantine-release.ts';
import { queuePageProjection } from '../page-state/projections.ts';
import { maintenanceAttribution } from '../persistence/attribution.ts';
import { withCoordinatedWrite, withWriteAttribution } from '../persistence/context.ts';
import { managedPersistenceEnabled } from '../persistence/ownership.ts';
import { materializedPage, segmentedOverCeiling } from '../persistence/segmented-apply.ts';
import { QUARANTINE_KEY } from '../quarantine.ts';
import { parseTakesFence } from '../takes-fence.ts';
import { getWriteGateHold, releaseWriteGateHold, type WriteGateHold } from '../write-gate-store.ts';
import { flagReleased, heldFactWithdrawn, heldFromPrivate, heldInputsUnknown, heldTrust, ownerHoldsText, savedFact, savedHold, submitTrustRelease } from './release-publish.ts';
import { recordTaintEdges } from './taint.ts';

/** `write_gate_holds.decided_by` of an item released here. */
export const HELD_RELEASED_BY = 'upgrade';
const TAKES_FENCE_CHANNEL = 'derive:takes_fence';

export interface HeldText { facts: number; takes: number; pages: number }

export interface HeldTextRelease {
  /** Items this run gave back. */
  released: HeldText;
  /** Items still held after it, by reason; `not_reached` when the deadline ended the run. */
  kept: Record<string, number>;
  /** The first error that is not one of the named reasons. */
  first_error?: string;
  skipped?: 'owner_setting' | 'pre_schema' | 'engine_capability_missing';
}

const total = (n: HeldText) => n.facts + n.takes + n.pages;

/** What is held now. */
export async function countHeldText(engine: BrainEngine): Promise<HeldText> {
  const [row] = await engine.executeRaw<{ facts: number; takes: number; pages: number }>(
    `SELECT (SELECT count(*) FROM write_gate_holds WHERE status = 'held' AND kind = 'fact')::int AS facts,
      (SELECT count(*) FROM write_gate_holds WHERE status = 'held' AND kind = 'take')::int AS takes,
      (SELECT count(*) FROM pages p WHERE p.deleted_at IS NULL AND p.frontmatter ? '${QUARANTINE_KEY}' AND p.frontmatter->'${QUARANTINE_KEY}'->>'reason' = 'instruction_like')::int AS pages`);
  return { facts: Number(row?.facts ?? 0), takes: Number(row?.takes ?? 0), pages: Number(row?.pages ?? 0) };
}

interface HeldPage { id: number; slug: string; compiled_truth: string; timeline: string }

/** The live page an item belongs to, as text; `null` when there is none. */
async function pageOf(engine: BrainEngine, hold: WriteGateHold): Promise<HeldPage | null> {
  let slug: string | undefined = hold.slug || undefined;
  if (hold.page_id !== null) {
    slug = (await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE id = $1 AND source_id = $2 AND deleted_at IS NULL', [hold.page_id, hold.source_id]))[0]?.slug;
  }
  const snapshot = slug ? await engine.readPageSnapshot(slug, { sourceId: hold.source_id }) : null;
  if (!snapshot) return null;
  const page = segmentedOverCeiling(snapshot.page) ? { compiled_truth: '', timeline: '' } : await materializedPage(engine, snapshot.page);
  return { id: Number(snapshot.page.id), slug: slug!, compiled_truth: page.compiled_truth, timeline: page.timeline ?? '' };
}

const CONVERSATION_FACT = /^cli:extract-conversation-facts/;
const sameText = (a: unknown, b: unknown) => String(a ?? '').replace(/\s+/g, ' ').trim() === String(b ?? '').replace(/\s+/g, ' ').trim();

/** The way back for one item: its own row on the page, the conversation page, the page door, or a database row (on a managed brain where the door has no page for it). */
type Way = 'fence' | 'conversation' | 'door' | 'database';

function wayOf(hold: WriteGateHold, page: HeldPage | null, managed: boolean): Way | 'row_changed' {
  const p = hold.payload;
  if (hold.kind === 'take') {
    if (hold.write_origin?.channel !== TAKES_FENCE_CHANNEL) return managed ? 'door' : 'database';
    const row = parseTakesFence(`${page?.compiled_truth ?? ''}\n${page?.timeline ?? ''}`).takes.find(t => t.rowNum === Number(p.row_num));
    return row && sameText(row.claim, p.claim) && row.holder === p.holder ? 'fence' : 'row_changed';
  }
  if (page && CONVERSATION_FACT.test(String(p.source ?? ''))) return 'conversation';
  if (typeof p.row_num !== 'number') return managed ? 'door' : 'database';
  const row = [page?.compiled_truth, page?.timeline].flatMap(text => text ? parseFactsFenceFor(text, { slug: page!.slug }).facts : []).find(f => f.rowNum === p.row_num);
  return row?.active && sameText(row.claim, p.fact) && sameText(row.context, p.context) && row.visibility === (p.visibility ?? 'private') ? 'fence' : 'row_changed';
}

async function storeFact(tx: BrainEngine, hold: WriteGateHold, page: HeldPage | null, way: Way): Promise<number | null | 'withdrawn' | 'row_taken'> {
  if (await heldFactWithdrawn(tx, hold, page?.slug ?? null)) return 'withdrawn';
  const fact: NewFact = savedFact(hold, page?.slug ?? null, way !== 'fence' && await heldFromPrivate(tx, hold, [page?.slug]));
  const same = await tx.executeRaw(`SELECT 1 FROM facts WHERE source_id = $1 AND fact = $2 AND entity_slug IS NOT DISTINCT FROM $3 AND visibility = $4 AND expired_at IS NULL
      AND ($5::text IS NULL OR source_markdown_slug = $5) LIMIT 1`,
  [hold.source_id, fact.fact, fact.entity_slug ?? null, fact.visibility ?? 'private', way === 'database' ? null : page!.slug]);
  if (same.length) return null;
  if (way === 'conversation') return (await insertConversationFacts(tx, hold.source_id, page!.slug, [fact as Parameters<typeof insertConversationFacts>[3][number]], { skipRelinkCarry: true })).ids[0] ?? 'withdrawn';
  await assertFactNotWithdrawn(tx, hold.source_id, { fact: fact.fact, kind: fact.kind ?? 'fact', visibility: fact.visibility ?? 'private', entity_slug: fact.entity_slug ?? null });
  if (way === 'database') return (await tx.insertFact(fact, { source_id: hold.source_id })).id; // gbrain-allow-direct-insert: a held fact stored as its writer would have, inside an attributed transaction
  return (await tx.insertFacts([{ ...fact, row_num: Number(hold.payload.row_num), source_markdown_slug: page!.slug }], { source_id: hold.source_id })).ids[0] ?? 'row_taken'; // gbrain-allow-direct-insert: the row of a fence cell the page already holds
}

async function storeTake(tx: BrainEngine, hold: WriteGateHold, page: HeldPage, way: Way): Promise<number | null | 'row_taken'> {
  const p = hold.payload;
  const stored = await tx.executeRaw<{ same: boolean }>(`SELECT claim = $2 AND holder = $3 AND active AS same FROM takes
    WHERE page_id = $1 AND (row_num = $4 OR $4::int IS NULL AND claim = $2 AND holder = $3 AND active) FOR UPDATE`, [page.id, p.claim, p.holder, way === 'fence' ? Number(p.row_num) : null]);
  if (stored.length) return stored[0]!.same ? null : 'row_taken';
  const rowNum = way === 'fence' ? Number(p.row_num) : nextFreeRowNum(page, await storedFenceRows(tx, hold.source_id, page.slug, page.id));
  await tx.addTakesBatch([{ ...p, page_id: page.id, row_num: rowNum } as unknown as TakeBatchInput]);
  const [row] = await tx.executeRaw<{ id: number }>('SELECT id FROM takes WHERE page_id = $1 AND row_num = $2', [page.id, rowNum]);
  return Number(row!.id);
}

/** Stores one item and marks it released in one transaction; returns the reason when it stays held. */
async function releaseInPlace(engine: BrainEngine, hold: WriteGateHold, managed: boolean, way: Way): Promise<'released' | string> {
  const trust = heldTrust(hold);
  const attribution = { ...await maintenanceAttribution(engine), trust };
  return engine.transaction(async tx => {
    await tx.executeRaw('SELECT id FROM write_gate_holds WHERE id = $1 FOR UPDATE', [hold.id]);
    const run = async () => {
      const entity = typeof hold.payload.entity_slug === 'string' ? hold.payload.entity_slug : '';
      if (await ownerHoldsText(tx)) return 'owner_setting';
      const first = await pageOf(tx, hold);
      if (!first && hold.page_id !== null) return 'page_deleted';
      return lockedBeliefBatch(tx, { sourceId: hold.source_id, slugs: [first?.slug ?? '', entity], op: 'trust_release', remote: false, cause: { hold: `wh${hold.id}` } }, async () => {
        const page = first && await pageOf(tx, hold);
        const now = await getWriteGateHold(tx, hold.id);
        if (now?.status !== 'held' || now.last_seen_at !== hold.last_seen_at || page?.id !== first?.id || page?.slug !== first?.slug || wayOf(hold, page, managed) !== (way === 'database' && managed ? 'door' : way)) return 'changed_meanwhile';
        const id = hold.kind === 'fact' ? await storeFact(tx, hold, page, way) : await storeTake(tx, hold, page!, way);
        if (typeof id === 'string') return id;
        if (id !== null) await flagReleased(tx, hold, id);
        if (id !== null) await recordTaintEdges(tx, { table: hold.kind === 'fact' ? 'facts' : 'takes', id, sourceId: hold.source_id }, trust.origin?.taint_inputs ?? []);
        await releaseWriteGateHold(tx, hold.id, HELD_RELEASED_BY);
        if (way === 'fence') await queuePageProjection(tx, hold.source_id, page!.slug, 'held_text_released');
        return 'released';
      });
    };
    return managed ? withCoordinatedWrite(tx, [hold.source_id], run, attribution) : withWriteAttribution(tx, attribution, run);
  });
}

async function releaseOne(engine: BrainEngine, id: number, managed: boolean, config?: GBrainConfig): Promise<'released' | string> {
  const stored = await getWriteGateHold(engine, id);
  if (stored?.status !== 'held') return 'decided';
  const hold = await savedHold(engine, stored);
  if (hold.page_id === null && hold.page_candidates?.length) return 'page_unknown';
  if (hold.kind === 'take' && heldInputsUnknown(hold)) return 'inputs_unknown';
  const page = await pageOf(engine, hold);
  if (!page && (hold.page_id !== null || hold.kind === 'take')) return 'page_deleted';
  // Held before the page its writer was about to create existed, e.g. a member's own page: it waits for that page instead of landing on the entity's.
  if (!page && hold.slug && hold.slug !== hold.payload.entity_slug && !isHoldingSlug(hold.slug) && !('entity' in stored.payload)) return 'page_missing';
  if (hold.kind === 'fact' && await heldFactWithdrawn(engine, hold, page?.slug ?? null)) return 'withdrawn';
  let way = wayOf(hold, page, managed);
  if (way === 'row_changed') return way;
  if (way === 'door') {
    const done = await submitTrustRelease(engine, id, HELD_RELEASED_BY, config, undefined, { asSaved: true });
    if (done !== null) return done ? 'released' : 'decided';
    way = 'database';
  }
  return releaseInPlace(engine, hold, managed, way);
}

/** Gives back everything held for reading like an instruction; see the module comment. */
export async function releaseHeldText(engine: BrainEngine, opts: { deadlineMs?: number; now?: () => number; config?: GBrainConfig } = {}): Promise<HeldTextRelease> {
  const out: HeldTextRelease = { released: { facts: 0, takes: 0, pages: 0 }, kept: {} };
  const keep = (reason: string, n = 1) => { out.kept[reason] = (out.kept[reason] ?? 0) + n; };
  let before: HeldText;
  try {
    if (!(await engine.executeRaw<{ ok: boolean }>("SELECT pg_catalog.to_regclass('write_gate_holds') IS NOT NULL AS ok"))[0]?.ok) return { ...out, skipped: 'pre_schema' };
    before = await countHeldText(engine);
  } catch (error) { // capability-refusal-ok: a raw-SQL refusal becomes the typed skipped result, never "nothing is held".
    if (isEngineCapabilityRefusal(error)) return { ...out, skipped: 'engine_capability_missing' };
    throw error;
  }
  if (!total(before)) return out;
  if (await ownerHoldsText(engine)) return { ...out, kept: { owner_setting: total(before) }, skipped: 'owner_setting' };
  const now = opts.now ?? Date.now;
  const started = now();
  const late = () => opts.deadlineMs !== undefined && now() - started >= opts.deadlineMs;
  const managed = await managedPersistenceEnabled(engine);
  const holds = await engine.executeRaw<{ id: string; kind: 'fact' | 'take' }>("SELECT id::text AS id, kind FROM write_gate_holds WHERE status = 'held' ORDER BY id");
  for (const [index, { id, kind }] of holds.entries()) {
    if (index > 0 && late()) { keep('not_reached', holds.length - index); break; }
    let result: string;
    try { result = await releaseOne(engine, Number(id), managed, opts.config); } catch (error) {
      const code = (error as { code?: unknown })?.code;
      result = typeof code === 'string' && /^[a-z_]+$/.test(code) ? code : 'error';
      out.first_error ??= (error instanceof Error ? error.message : String(error)).split('\n')[0]!.slice(0, 300);
    }
    if (result === 'released') out.released[kind === 'fact' ? 'facts' : 'takes']++;
    else if (result !== 'decided') keep(result);
  }
  if (before.pages) {
    const left = opts.deadlineMs === undefined ? undefined : Math.max(0, opts.deadlineMs - (now() - started));
    const pages = await releaseHiddenPages(engine, 'instruction_like', { deadlineMs: left, now: opts.now });
    out.released.pages = pages.released;
    if (pages.failed.length) { keep('page_failed', pages.failed.length); out.first_error ??= pages.failed[0]!.error; }
    if (pages.remaining) keep('not_reached', pages.remaining);
    const other = (await countHeldText(engine)).pages - pages.failed.length - pages.remaining;
    if (other > 0) keep('page_not_text', other);
  }
  return out;
}

/** `gbrain post-upgrade`: gives back pages hidden for a built-in junk pattern, then text held for reading like an instruction. */
export async function printReleaseNotices(engine: BrainEngine): Promise<void> {
  await printJunkQuarantineReleaseNotice(engine);
  await printHeldTextReleaseNotice(engine);
}

/** `gbrain post-upgrade`: a two-minute pass and its result in numbers. Best-effort: never blocks an upgrade; maintenance continues it. */
export async function printHeldTextReleaseNotice(engine: BrainEngine): Promise<void> {
  try {
    const { released, kept, first_error, skipped } = await releaseHeldText(engine, { deadlineMs: 120_000 });
    if (total(released)) console.log(`\n[memory] ${released.facts} fact(s), ${released.takes} take(s) and ${released.pages} page(s) an older gbrain held back because they read like an instruction are in your memory again, unchanged and labeled with where they came from.`);
    const left = Object.entries(kept).filter(([reason]) => reason !== 'owner_setting');
    if (skipped === 'owner_setting') console.log(`\n[memory] ${kept.owner_setting} item(s) stay held back because write_gate.external_mode is set. Give them back: gbrain config unset write_gate.external_mode, then gbrain post-upgrade`);
    else if (left.length) console.log(`[memory] ${left.reduce((n, [, count]) => n + count, 0)} item(s) are still held, none is lost (${left.map(([reason, count]) => `${reason}: ${count}`).join(', ')}${first_error ? `; first error: ${first_error}` : ''}). Maintenance tries again; gbrain trust review lists them.`);
  } catch (error) {
    console.error(`[gbrain] Text an older gbrain held back was not given back yet (${error instanceof Error ? error.message.split('\n')[0] : String(error)}). Nothing is lost. Retry: gbrain post-upgrade`);
  }
}
