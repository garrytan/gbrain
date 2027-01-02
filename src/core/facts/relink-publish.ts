/**
 * `gbrain facts relink` publication (#5836): one coordinator request per
 * entity page moves unlinked facts onto that page's `## Facts` fence by id.
 *
 * The request runs through the same write coordinator remember uses on every
 * brain (managed or not), so a relinked fact ends exactly where a fresh
 * remember with that entity would put it: a fence row in the page body (and
 * the canonical file when the source is bound and writes through), indexed by
 * the fact's own row with `entity_slug`, `source_markdown_slug` and `row_num`
 * set together. The coordinator journals the request, so a crash replays or
 * refuses it as a unit; there is no half-adopted state for extract_facts to
 * trip over.
 *
 * Each fact's whole row is pinned by hash at admission. Preparation and the
 * locked validation classify every pinned fact the same way or the request
 * is refused as `revision_conflict`. An exact duplicate of an active fact on
 * the page (or of an earlier fact in the same request) that also says its
 * dates and typed claim (restatement.ts) is retired the way phantom merge
 * retires duplicates: moved to the entity, expired and detached, never
 * deleted. Relink never supersedes anything; similar facts
 * stay active for the conflict sweep, which the request queues in the same
 * transaction.
 */

import type { BrainEngine } from '../engine.ts';
import type { GBrainConfig } from '../config.ts';
import { opError, OperationError, type OperationContext } from '../ops/contract.ts';
import { serializePageToMarkdown } from '../markdown.ts';
import { isConnectorPage } from './connector-pages.ts';
import { factsFenceSection, formatFenceDate, parseFactsFence, upsertFactRow } from '../facts-fence.ts';
import { withHeldFactsFence } from './unfenced-facts.ts';
import { digest } from '../persistence/digest.ts';
import type { PreparedMutation } from '../persistence/coordinator.ts';
import type { WriteRequest } from '../persistence/model.ts';
import { readFacts, type FactSnapshot } from '../persistence/prepared-maintenance.ts';
import { withTrustKeep } from '../persistence/context.ts';
import { decideSingleFact } from './single-prepare.ts';
import { carryRestatements } from './derivation-inputs.ts';
import { isExtractedSource } from './audit-sources.ts';
import { figureDate, savedDetails, saysAllOf, type SavedFact } from './restatement.ts';
import { isFactWithdrawn } from './withdrawal.ts';
import { appendContextNote } from './subject-infer.ts';
import { normalizeTargetFences } from '../fence-repair/import-step.ts';
import { refuseUnparsedRewrite } from '../fence-repair/refusal.ts';
import { pageFencesNormalized } from '../fence-repair/report.ts';
import { segmentedOverCeiling, wholeBodySnapshot } from '../persistence/segmented-apply.ts';
import { withPendingFenceRows } from '../eligibility/fence-overlay.ts';
import { isTrustTier, minTrust, type TrustTier } from '../trust/tier.ts';
import { storedClaimOrigin, type ClaimOrigin } from './claim-origin.ts';

export const RELINK_OPERATION = 'relink_facts';

/** One fact in a relink request: its pinned row hash and how its subject was found. */
export interface RelinkIntentFact { id: number; hash: string; tier: string; model: string | null; note: string }
export interface RelinkIntent { kind: 'relink_facts'; run_id: string; queue_conflict: boolean; facts: RelinkIntentFact[] }

export interface RelinkGroupOutcome {
  /** `row_num` null: the page is one a connector writes, so the fact names it and its Facts table is left alone. */
  linked: Array<{ id: number; row_num: number | null }>;
  deduped: Array<{ id: number; duplicate_of: number }>;
  skipped: Array<{ id: number; reason: RelinkSkipReason }>;
  queued: number;
}

/** The whole-row hash a relink request pins at admission. */
export function relinkFactHash(snapshot: FactSnapshot): string {
  return digest(snapshot.value);
}

export type RelinkSkipReason = 'revision_conflict' | 'withdrawn' | 'claim_unfenceable' | 'visibility_conflict';

type Classified =
  | { id: number; action: 'link'; value: Record<string, unknown>; origin?: ClaimOrigin; trustTier?: TrustTier; flagged?: boolean }
  | { id: number; action: 'retire'; duplicateOf: number }
  | { id: number; action: 'skip'; reason: RelinkSkipReason };

/** The fence cell a relinked row renders as. */
function fenceRow(v: Record<string, unknown>, rowNum: number, context: string, origin?: ClaimOrigin) {
  return {
    rowNum, claim: String(v.fact), kind: v.kind as never, confidence: Number(v.confidence ?? 1),
    visibility: v.visibility as never, notability: (v.notability ?? 'medium') as never,
    validFrom: v.valid_from == null ? undefined : fenceInstant(v.valid_from)!,
    validUntil: v.valid_until ? fenceInstant(v.valid_until)! : undefined,
    source: v.source == null ? undefined : String(v.source),
    context,
    ...(v.claim_metric ? { claimMetric: String(v.claim_metric) } : {}),
    ...(v.claim_value != null ? { claimValue: Number(v.claim_value) } : {}),
    ...(v.claim_unit ? { claimUnit: String(v.claim_unit) } : {}),
    ...(v.claim_period ? { claimPeriod: String(v.claim_period) } : {}),
    ...(origin ? { origin } : {}),
    ...(v.attributed_to === 'user' || v.attributed_to === 'assistant' || v.attributed_to === 'other' ? { attributedTo: v.attributed_to as 'user' | 'assistant' | 'other' } : {}),
  };
}

/**
 * A stored validity instant as its fence cell. Whole seconds keep formatFenceDate's shapes; milliseconds are kept, since
 * the page projection writes the cell back to the row. Null for an instant finer than a millisecond, which no cell carries.
 */
function fenceInstant(value: unknown): string | null {
  const text = String(value);
  const date = new Date(text);
  if (/\.\d{3}\d*[1-9]/.test(text) || !Number.isFinite(date.getTime())) return null;
  return date.getUTCMilliseconds() ? date.toISOString() : formatFenceDate(date);
}

/**
 * A claim the fence cannot carry unchanged (wrapped in ~~, or otherwise not
 * parsing back to the same active claim and visibility, or a validity instant
 * a cell cannot hold) would be expired and re-inserted as a different fact, or
 * have its dates rounded, by the page projection, so it is never moved.
 */
function roundTrips(v: Record<string, unknown>, context: string, origin?: ClaimOrigin): boolean {
  if (v.valid_from != null && fenceInstant(v.valid_from) === null || v.valid_until != null && fenceInstant(v.valid_until) === null) return false;
  const parsed = parseFactsFence(upsertFactRow('', fenceRow(v, 1, context, origin)).body);
  const cell = parsed.facts[0];
  return parsed.warnings.length === 0 && parsed.facts.length === 1 && cell!.active && cell!.claim === String(v.fact)
    && cell!.visibility === v.visibility && (cell!.context ?? '') === context;
}

function isActiveUnlinked(v: Record<string, unknown>, now: number): boolean {
  return v.entity_slug === null && v.row_num === null && v.source_markdown_slug === null && v.expired_at === null
    && (v.valid_until === null || new Date(String(v.valid_until)).getTime() > now);
}

async function classify(db: BrainEngine, row: WriteRequest, intent: RelinkIntent, lock: boolean): Promise<Classified[]> {
  const inDatabase = await isConnectorPage(db, row.source_id, row.slug);
  const current = await readFacts(db, row.source_id, intent.facts.map(f => f.id), lock, 'target', row.slug);
  const savedAt = new Map((await db.executeRaw<{ id: number | string; created_at: Date | string }>('SELECT id, created_at FROM facts WHERE source_id=$1 AND id=ANY($2::bigint[])', [row.source_id, intent.facts.map(f => f.id)]))
    .map(r => [Number(r.id), r.created_at]));
  const now = Date.now();
  const seen = new Map<string, Array<{ id: number; visibility: string; saved: SavedFact }>>();
  const out: Classified[] = [];
  for (const f of intent.facts) {
    const snap = current.find(c => c.id === f.id);
    if (!snap || relinkFactHash(snap) !== f.hash || !isActiveUnlinked(snap.value, now)) {
      out.push({ id: f.id, action: 'skip', reason: 'revision_conflict' });
      continue;
    }
    const v = snap.value;
    const visibility = v.visibility as 'private' | 'world';
    const origin = storedClaimOrigin(snap);
    if (!inDatabase && !roundTrips(v, appendContextNote(v.context as string | null, f.note), origin)) {
      out.push({ id: f.id, action: 'skip', reason: 'claim_unfenceable' });
      continue;
    }
    if (await isFactWithdrawn(db, row.source_id, visibility, String(v.fact), row.slug)) {
      out.push({ id: f.id, action: 'skip', reason: 'withdrawn' });
      continue;
    }
    // The page projection indexes one active fence row per (claim, source, dates, typed claim), whatever
    // its visibility; a second one would be expired right after it was linked.
    const saved = { ...v, created_at: savedAt.get(f.id)! } as unknown as SavedFact;
    const extracted = isExtractedSource(v.source as string | null);
    const same = (await db.executeRaw<SavedFact & { id: number | string; visibility: string }>(
      `SELECT id, visibility, fact, valid_from, valid_until, created_at, claim_metric, claim_value, claim_unit, claim_period FROM facts WHERE source_id=$1 AND source_markdown_slug=$2 AND row_num IS NOT NULL
         AND expired_at IS NULL AND fact=$3 AND source IS NOT DISTINCT FROM $4 ORDER BY id`,
      [row.source_id, row.slug, String(v.fact), v.source ?? null])).find(r => extracted || saysAllOf(r, saved));
    if (same) {
      out.push(same.visibility === visibility ? { id: f.id, action: 'retire', duplicateOf: Number(same.id) }
        : { id: f.id, action: 'skip', reason: 'visibility_conflict' });
      continue;
    }
    // B-10: an ontology observation the page already holds at the same key would collide on
    // idx_facts_ontology_stint_dedup once linked; it retires as that row's duplicate instead.
    if (v.dimension != null) {
      const [held] = await db.executeRaw<{ id: number | string }>(
        `SELECT t.id FROM facts m JOIN facts t ON t.source_id = m.source_id AND t.dimension = m.dimension AND t.value_hash = m.value_hash
             AND t.valid_from = m.valid_from AND t.id <> m.id
           WHERE m.source_id=$1 AND m.id=$3 AND t.entity_slug=$2 AND t.source_markdown_slug=$2
           ORDER BY (t.expired_at IS NULL) DESC, t.id LIMIT 1`, [row.source_id, row.slug, f.id]);
      if (held) {
        out.push({ id: f.id, action: 'retire', duplicateOf: Number(held.id) });
        continue;
      }
    }
    const exact = await decideSingleFact(db, row.source_id,
      { entity_slug: row.slug, fact: String(v.fact), kind: v.kind as never, visibility, ...(extracted ? {} : { stated: savedDetails(saved) }) }, null, null, null, { dropOnly: true });
    if (exact.status === 'duplicate' && exact.candidate) {
      out.push({ id: f.id, action: 'retire', duplicateOf: Number(exact.candidate.id) });
      continue;
    }
    const key = JSON.stringify([String(v.fact), v.source ?? null]);
    const earlier = seen.get(key)?.find(e => extracted || saysAllOf(e.saved, saved));
    if (earlier !== undefined) {
      out.push(earlier.visibility === visibility ? { id: f.id, action: 'retire', duplicateOf: earlier.id }
        : { id: f.id, action: 'skip', reason: 'visibility_conflict' });
      continue;
    }
    seen.set(key, [...(seen.get(key) ?? []), { id: f.id, visibility, saved }]);
    out.push({ id: f.id, action: 'link', value: { ...v, valid_from: v.valid_from ?? figureDate(saved, saved.created_at, saved.valid_until) }, ...(origin ? { origin } : {}), ...(isTrustTier(snap.trust_tier) ? { trustTier: snap.trust_tier } : {}), ...(snap.flagged ? { flagged: true } : {}) });
  }
  return out;
}

const classKey = (c: Classified[]) => JSON.stringify(c.map(x => x.action === 'link' ? [x.id, 'link']
  : x.action === 'retire' ? [x.id, 'retire', x.duplicateOf] : [x.id, 'skip', x.reason]));

export async function prepareRelinkMutation(engine: BrainEngine, row: WriteRequest, config: GBrainConfig): Promise<PreparedMutation> {
  const intent = row.intent as unknown as RelinkIntent | null;
  const rerun = `The next gbrain facts relink --source ${row.source_id} run re-plans from current state; preview it with --dry-run (no model calls, no writes).`;
  const changed = (message: string) => opError('revision_conflict', message,
    `${row.slug} or one of its facts changed while relink request ${row.request_id} was being prepared, so nothing was written. ${rerun}`);
  if (row.operation !== RELINK_OPERATION || intent?.kind !== 'relink_facts' || !Array.isArray(intent.facts) || row.authority.remote) {
    throw opError('permission_denied', 'Unsupported relink intent.',
      `Request ${row.request_id} is not a trusted local relink this gbrain version can publish, so nothing was written. Facts relink runs only from gbrain facts relink on the brain host.`);
  }
  const snapshot = await wholeBodySnapshot(engine, await engine.readPageSnapshot(row.slug, { sourceId: row.source_id }), 'relink facts fence write');
  if (!snapshot || snapshot.page.id !== row.page_id) {
    throw opError('page_identity_changed', 'The relink target page changed.',
      `${row.slug} in ${row.source_id} was deleted or replaced after relink request ${row.request_id} was accepted, so nothing was written. ${rerun}`);
  }
  const observedRevision = snapshot.revision;
  const planned = await classify(engine, row, intent, false);
  const byId = new Map(intent.facts.map(f => [f.id, f]));
  const links = planned.filter((c): c is Extract<Classified, { action: 'link' }> => c.action === 'link');
  const fencedLinks = await isConnectorPage(engine, row.source_id, row.slug) ? [] : links;

  let body = snapshot.page.compiled_truth;
  let timeline = snapshot.page.timeline;
  let normalized: Record<string, unknown> = {};
  const rowNums = new Map<number, number>();
  if (fencedLinks.length) {
    // #6188 (D20): Tier 1 normalizes the entity's stored fence in this write; a residual refuses typed `target_fence_malformed`.
    const target = await normalizeTargetFences(engine, { sourceId: row.source_id, slug: row.slug, kind: 'facts', page: snapshot.page });
    ({ compiled_truth: body, timeline } = await withHeldFactsFence(engine, row.source_id, row.slug, { compiled_truth: target.page.compiled_truth, timeline: target.page.timeline }));
    if (target.fixes.length) normalized = { fences_normalized: pageFencesNormalized({ sourceId: row.source_id, slug: row.slug, fixes: target.fixes,
      writer: row.principal_kind, path: snapshot.page.source_path ?? null, remote: row.authority.remote }) };
    const section = factsFenceSection({ compiled_truth: body, timeline });
    const fenced = { compiled_truth: body, timeline: timeline ?? '' };
    const max = await engine.maxFenceRowNum(row.source_id, row.slug);
    let next = Math.max(max, 0, ...[fenced.compiled_truth, fenced.timeline].flatMap(text => parseFactsFence(text).facts.map(f => f.rowNum))) + 1;
    for (const link of fencedLinks) {
      const v = link.value;
      const rowNum = next++;
      rowNums.set(link.id, rowNum);
      // #6385 R12: a fence that does not parse cleanly refuses typed (`fence_malformed` below) instead of losing rows.
      fenced[section] = refuseUnparsedRewrite(fenced, row.slug, row.source_id,
        () => upsertFactRow(fenced[section], fenceRow(v, rowNum, appendContextNote(v.context as string | null, byId.get(link.id)!.note), link.origin)).body);
    }
    ({ compiled_truth: body, timeline } = fenced);
  }
  const pendingNums: number[] = [];
  let pendingTier: TrustTier | null = null;
  let pendingUnconfirmed = false;
  for (const link of fencedLinks) {
    if (link.trustTier && link.trustTier !== 'user_confirmed') {
      pendingNums.push(rowNums.get(link.id)!);
      pendingTier = pendingTier ? minTrust(pendingTier, link.trustTier) : link.trustTier;
      if (link.flagged === true) pendingUnconfirmed = true;
    }
  }
  const prepareRelinkPage = async () => (await import('../persistence/page-prepare.ts')).preparePageMutation(engine, { ...row, intent: {
    content: serializePageToMarkdown({ ...snapshot.page, compiled_truth: body, timeline }, snapshot.tags), expected_revision: observedRevision, force: false,
  } }, config);
  const page = fencedLinks.length
    ? await (pendingNums.length && pendingTier
      ? withPendingFenceRows({ sourceId: row.source_id, slug: row.slug, rowNums: pendingNums, tier: pendingTier, unconfirmed: pendingUnconfirmed }, prepareRelinkPage)
      : prepareRelinkPage())
    : undefined;
  if (page && page.observedRevision !== observedRevision) throw changed('The relink target page changed during preparation.');

  const validate = async (tx: BrainEngine) => {
    if (classKey(await classify(tx, row, intent, true)) !== classKey(planned)) {
      throw changed('A relinked fact changed during preparation.');
    }
    await page?.validate?.(tx);
  };
  // Linking places a fact; it does not author it, so its rows keep the tier and write origin they were written with.
  const apply = (tx: BrainEngine): Promise<Record<string, unknown>> => withTrustKeep(tx, ['facts'], async () => {
    const outcome: RelinkGroupOutcome = { linked: [], deduped: [], skipped: [], queued: 0 };
    // Rows take their fence positions before the page projection runs, so the
    // projection matches them by (source, page, row_num) instead of inserting twins.
    for (const c of planned) {
      const f = byId.get(c.id)!;
      if (c.action === 'link') {
        const rowNum = rowNums.get(c.id) ?? null;
        const context = appendContextNote(c.value.context as string | null, f.note);
        const moved = rowNum !== null ? await tx.placeRelinkedFact(row.source_id, { factId: c.id, action: 'link', slug: row.slug, rowNum, context })
          : (await tx.executeRaw(`UPDATE facts SET entity_slug=$3, context=$4 WHERE source_id=$1 AND id=$2 AND entity_slug IS NULL AND row_num IS NULL
              AND source_markdown_slug IS NULL AND expired_at IS NULL RETURNING id`, [row.source_id, c.id, row.slug, context])).length === 1;
        if (!moved) throw changed('A relinked fact was moved by another writer.');
        outcome.linked.push({ id: c.id, row_num: rowNum });
      } else if (c.action === 'retire') {
        const [current] = await tx.executeRaw<{ context: string | null }>('SELECT context FROM facts WHERE source_id=$1 AND id=$2', [row.source_id, c.id]);
        const retired = await tx.placeRelinkedFact(row.source_id, { factId: c.id, action: 'retire', slug: row.slug,
          context: appendContextNote(current?.context ?? null, `${f.note} (duplicate of #${c.duplicateOf})`) });
        if (!retired) throw changed('A relinked fact was moved by another writer.');
        if (c.duplicateOf != null) await carryRestatements(tx, row.source_id, [{ from: c.id, to: Number(c.duplicateOf) }]);
        outcome.deduped.push({ id: c.id, duplicate_of: c.duplicateOf });
      } else {
        outcome.skipped.push({ id: c.id, reason: c.reason });
      }
    }
    const published = page ? await page.apply(tx) : {};
    for (const c of planned) {
      if (c.action === 'skip') continue;
      const f = byId.get(c.id)!;
      await tx.executeRaw(`INSERT INTO fact_relink_attempts (source_id, fact_id, outcome, reason, tier, model, target_slug, run_id, attempted_at)
        VALUES ($1, $2, $3, NULL, $4, $5, $6, $7, now())
        ON CONFLICT (source_id, fact_id) DO UPDATE SET outcome=EXCLUDED.outcome, reason=NULL, tier=EXCLUDED.tier, model=EXCLUDED.model,
          target_slug=EXCLUDED.target_slug, run_id=EXCLUDED.run_id, attempted_at=EXCLUDED.attempted_at`,
      [row.source_id, c.id, c.action === 'link' ? 'linked' : 'deduped', f.tier, f.model, row.slug, intent.run_id]);
    }
    if (intent.queue_conflict && outcome.linked.length) {
      const { enqueueRelinked } = await import('../ai/decide/proposals-store.ts');
      outcome.queued = await enqueueRelinked(tx, row.source_id, outcome.linked.map(l => l.id));
    }
    return { ...published, status: 'relinked', slug: row.slug, ...outcome, ...normalized };
  });
  if (!page) return { observedRevision, validate, apply };
  return { ...page, exclusiveSources: page.exclusiveSources, validate, apply };
}

export type RelinkGroupResult =
  | { ok: true; outcome: RelinkGroupOutcome }
  | { ok: false; reason: 'revision_conflict' | 'fence_malformed' | 'page_file_missing' | 'unfenceable' | 'no_page' | 'page_too_large'; message: string };

/**
 * Admit and wait for one entity page's relink request. Local and trusted
 * only. The request id derives from the run and the pinned facts, so a retry
 * inside one run replays its receipt and a later run never reuses it.
 */
export async function submitRelinkGroup(engine: BrainEngine, config: GBrainConfig, sourceId: string, slug: string,
  intent: RelinkIntent): Promise<RelinkGroupResult> {
  const { initializeLocalPersistence, requestPrincipalForContext } = await import('../persistence/page-mutations.ts');
  const { submissionAuthority } = await import('../persistence/authority.ts');
  const { admitWrite, getWriteRequest } = await import('../persistence/journal.ts');
  const { assertPersistenceAccepting, waitForWrite, writeResponse } = await import('../persistence/service.ts');
  const { resolveFactWriteTarget } = await import('../persistence/fact-write-target.ts');
  const ctx = { engine, sourceId, remote: false as const, config, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
  assertPersistenceAccepting(engine);
  await initializeLocalPersistence(ctx);
  const principal = await requestPrincipalForContext(ctx);
  const [source] = await engine.executeRaw<{ incarnation: string; archived: boolean; local_path: string | null; kind: string | null }>(
    "SELECT incarnation, archived, local_path, config->>'kind' AS kind FROM sources WHERE id = $1", [sourceId]);
  if (!source || source.archived) {
    throw opError('source_changed', 'The relink source is not active.', `Source ${sourceId} is archived or not registered; run gbrain facts relink with --source set to an active source.`,
      { fix: { argv: ['gbrain', 'sources', 'list', '--json'], consent: [], actor: 'agent', why: 'Lists the registered sources and whether each is archived.', requires_exclusive: false } });
  }
  const snapshot = await engine.readPageSnapshot(slug, { sourceId });
  if (!snapshot) return { ok: false, reason: 'no_page', message: `${slug} no longer exists` };
  if (segmentedOverCeiling(snapshot.page)) return { ok: false, reason: 'page_too_large', message: `${slug} exceeds the whole-body relink limit` };
  let target: Awaited<ReturnType<typeof resolveFactWriteTarget>>;
  try {
    target = await resolveFactWriteTarget(engine, sourceId, source, { fileBacked: Boolean(snapshot.page.source_path), remote: false });
  } catch (error) {
    if (error instanceof OperationError && error.code === 'owner_unavailable') return { ok: false, reason: 'unfenceable', message: error.message };
    throw error;
  }
  if (target.kind === 'unbound') return { ok: false, reason: 'unfenceable', message: `source ${sourceId} writes through to ${target.root} but has no canonical owner` };
  const authority = await submissionAuthority(ctx, RELINK_OPERATION, sourceId, source.incarnation, slug);
  if (target.databaseOnlyReason) authority.databaseOnlyReason = target.databaseOnlyReason;
  const key = digest({ sourceId, slug, run: intent.run_id, facts: intent.facts.map(f => [f.id, f.hash]) });
  const requestId = `${key.slice(0, 8)}-${key.slice(8, 12)}-4${key.slice(13, 16)}-a${key.slice(17, 20)}-${key.slice(20, 32)}`;
  try {
    const row = await getWriteRequest(engine, principal, requestId) ?? await admitWrite(engine, {
      principal, operation: RELINK_OPERATION, sourceId, sourceIncarnation: source.incarnation, slug, pageId: snapshot.page.id,
      requestId, callerIntent: intent as unknown as Record<string, unknown>, intent: intent as unknown as Record<string, unknown>, authority,
      worktreeId: target.binding?.worktree_id ?? null, topologyGeneration: target.binding?.topology_generation ?? null,
    });
    const finished = await waitForWrite(engine, row, config, 60_000);
    writeResponse(finished);
    return { ok: true, outcome: finished.outcome as unknown as RelinkGroupOutcome };
  } catch (error) {
    if (!(error instanceof OperationError)) throw error;
    const message = error.message;
    if (error.code === 'page_body_segmented') {
      const current = await engine.readPageSnapshot(slug, { sourceId });
      if (!current) return { ok: false, reason: 'no_page', message };
      if (segmentedOverCeiling(current.page) || /exceeds|ceiling|too large|size limit|24 MiB/i.test(message)) {
        return { ok: false, reason: 'page_too_large', message };
      }
      return { ok: false, reason: 'revision_conflict', message };
    }
    if (error.canonicalCode === 'invalid_fence' || /fence_malformed/.test(message)) return { ok: false, reason: 'fence_malformed', message };
    if (error.code === 'owner_unavailable') return { ok: false, reason: 'unfenceable', message };
    if (error.code === 'source_changed' && /removed outside/.test(message)) return { ok: false, reason: 'page_file_missing', message };
    if (['revision_conflict', 'page_identity_changed', 'source_changed'].includes(error.code)) return { ok: false, reason: 'revision_conflict', message };
    throw error;
  }
}
