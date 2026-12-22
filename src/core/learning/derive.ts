/**
 * Nightly learning PR 1: the learning_derive cycle phase. One pass at the end of each cycle that records a pointer in
 * learning_items (learning/schema.ts) for every new thing the brain learned or wants to ask, read from tables that
 * already record what changed. It touches no phase code and copies no text: the learned read view (read.ts) renders
 * each pointer from its live target.
 *
 *   fact_added      machine-extracted facts (facts.source names an extractor) created in the window
 *   you_wrote       facts reconciled from a Facts fence row with no source cell (fence:reconcile); shown, never counted
 *   conflict_found  pending claim_conflicts proposals created in the window; older proposals stay a count
 *   page_filled     pages enrich wrote in the window, pointing at the page version that holds the prior revision; a page
 *                   whose enriched_at an older version already carries is a restored version (a revert), not a new fill
 *   promise_found   open loops of kind commitment_owed_to_me created in the window
 *   duplicate_to_confirm  the top five person groups of the dedupe preview, by owner contact (duplicates.ts)
 *
 * On a keyless brain whose owner resolves it also counts the thin pages the owner has recent contact with
 * (keylessThinContacts) into KEYLESS_THIN_CONTACTS_KEY, so learned can say a chat key would fill them; otherwise the
 * key is cleared.
 *
 * The window starts an hour before the previous pass (learning.derive.watermark), at most seven days back. Each kind
 * inserts at most MAX_PER_KIND rows per pass; a truncated pass keeps the old watermark, so the next pass continues.
 * Idempotent on the (kind, target_table, target_id) key. Never throws: a failure is a `warn` result, so it never fails
 * the cycle. A pending or expired pointer whose target row is gone (a purge) is pruned; a decided one stays for stats.
 * Pending items never shown expire after seven days, except duplicate questions, which stay open until answered. A claim
 * conflict answered through gbrain decide proposals is marked answered.
 */

import type { BrainEngine } from '../engine.ts';
import type { PhaseResult } from '../cycle.ts';
import { hasCapability } from '../engine-capabilities.ts';
import { AUDIT_ROW_SOURCES, CONVERSATION_FACTS_SOURCE_PREFIX } from '../facts/audit-sources.ts';
import { CAPTURE_LANES } from '../facts/capture-dedup.ts';
import { FENCE_SOURCE_DEFAULT } from '../facts/extract-from-fence.ts';
import { ENRICHED_BY } from '../../commands/enrich.ts';
import { CLAIM_CONFLICT_SWEEP_SQL, CONFLICT_BACKLOG_SQL, KEYLESS_THIN_CONTACTS_KEY, LEARNING_KINDS, learningTablePresent, notRecordedSql, type LearningKind } from './kinds.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { recordDuplicateQuestions } from './duplicates.ts';
import { keylessThinContacts } from '../cycle/enrich-thin.ts';
import { collapseFactReads } from '../facts/capture-dedup.ts';
import { applySlotEnds } from '../search/slot-ends.ts';
import type { FactAttribution, FactRow } from '../engine.ts';

export const LEARNING_WATERMARK_KEY = 'learning.derive.watermark';
export const LEARNING_WINDOW_MAX_MS = 7 * 86_400_000;
const WINDOW_OVERLAP_MS = 3_600_000;
export const MAX_PER_KIND = 500;
export const LEARNING_EXPIRY_MS = 7 * 86_400_000;

const list = (values: readonly string[]) => values.map(v => `'${v}'`).join(', ');
/** Fact sources the machine extractors write: extract_facts (the facts drain writes through it) and the conversation-facts backfill. */
const CAPTURE_LANE_HIGH_SQL = `(f.source IN (${list(CAPTURE_LANES)}) AND f.notability = 'high')`;
const MACHINE_FACT_SQL = `(f.source = 'mcp:extract_facts' OR (f.source LIKE '${CONVERSATION_FACTS_SOURCE_PREFIX}%' AND f.source NOT IN (${list(AUDIT_ROW_SOURCES)})) OR ${CAPTURE_LANE_HIGH_SQL})`;
const FENCE_FACT_SQL = `f.source = '${FENCE_SOURCE_DEFAULT}'`;
const ENRICHED_AT = `p.frontmatter->>'enriched_at'`;
const ENRICHED_AT_SQL = `CASE WHEN ${ENRICHED_AT} ~ '^[1-9][0-9]{3}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]+)?Z$'
  THEN CASE WHEN substr(${ENRICHED_AT}, 9, 2)::int <= extract(day FROM (substr(${ENRICHED_AT}, 1, 7) || '-01')::date + interval '1 month' - interval '1 day')
  THEN (${ENRICHED_AT})::timestamptz END END`;

interface FactLearningCandidate {
  source_id: string;
  learning_kind: 'fact_added' | 'you_wrote';
  id: number;
  entity_slug: string | null;
  fact: string;
  kind: FactRow['kind'] | null;
  visibility: string;
  source_markdown_slug: string | null;
  attributed_to: FactAttribution | null;
  dimension: string | null;
  valid_from: Date | string | null;
  valid_until: Date | string | null;
  created_at: Date | string;
  expired_at: Date | string | null;
  fact_fingerprint: string;
}

/**
 * Records one item per new fact: facts a newer slot value ended are skipped (applySlotEnds), copies of one claim count
 * once (collapseFactReads), and a claim a pending or kept item already stands for is not recorded again. Copies with
 * another visibility or page keep an item each, because a reader may see only one of them; `readLearned` shows one.
 */
async function deriveFactLearningItems(
  engine: BrainEngine,
  opts: { since: string; cap: number; runId: string; dryRun: boolean },
): Promise<{ rows: Array<{ kind: string }>; truncated: boolean }> {
  const cap = Math.max(0, opts.cap);
  if (cap === 0) return { rows: [], truncated: false };
  const batchLimit = Math.max(cap + 1, 50);
  const surviving: FactLearningCandidate[] = [];
  const acceptedByKind = new Map<'fact_added' | 'you_wrote', FactLearningCandidate[]>([
    ['fact_added', []],
    ['you_wrote', []],
  ]);
  let afterId = 0;
  let truncated = false;

  while (true) {
    const raw = await engine.executeRaw<FactLearningCandidate & { id: number | string }>(`
      SELECT f.source_id,
             CASE WHEN ${FENCE_FACT_SQL} THEN 'you_wrote' ELSE 'fact_added' END AS learning_kind,
             f.id, f.entity_slug, f.fact, f.kind, f.visibility, f.source_markdown_slug, f.attributed_to,
             f.dimension, f.valid_from, f.valid_until, f.created_at, f.expired_at,
             gbrain_fact_fingerprint(f.fact) AS fact_fingerprint
        FROM facts f
       WHERE f.created_at >= $1::timestamptz AND f.id > $2::bigint
         AND f.expired_at IS NULL AND f.superseded_by IS NULL
         AND (f.valid_until IS NULL OR f.valid_until > now())
         AND (${FENCE_FACT_SQL} OR ${MACHINE_FACT_SQL})
         AND ${notRecordedSql("'fact_added', 'you_wrote'", 'facts', 'f.id')}
       ORDER BY f.id LIMIT $3`, [opts.since, afterId, batchLimit]);
    if (!raw.length) break;
    const candidates: FactLearningCandidate[] = raw.map(r => ({ ...r, id: Number(r.id) }));
    afterId = candidates[candidates.length - 1]!.id;

    const sourceIds = [...new Set(candidates.map(r => r.source_id))];
    const fingerprints = [...new Set(candidates.map(r => r.fact_fingerprint))];
    const existingRaw = await engine.executeRaw<FactLearningCandidate & { id: number | string }>(`
      SELECT f.source_id, li.kind AS learning_kind, f.id, f.entity_slug, f.fact, f.kind, f.visibility, f.source_markdown_slug, f.attributed_to,
             f.dimension, f.valid_from, f.valid_until, f.created_at, f.expired_at,
             gbrain_fact_fingerprint(f.fact) AS fact_fingerprint
        FROM learning_items li
        JOIN facts f ON f.id = li.target_id
       WHERE li.target_table = 'facts' AND li.kind IN ('fact_added', 'you_wrote')
         AND li.state IN ('pending', 'kept')
         AND f.source_id = ANY($1::text[])
         AND f.expired_at IS NULL AND f.superseded_by IS NULL
         AND (f.valid_until IS NULL OR f.valid_until > now())
         AND gbrain_fact_fingerprint(f.fact) = ANY($2::text[])`, [sourceIds, fingerprints]);
    const existingCandidates: FactLearningCandidate[] = existingRaw.map(r => ({ ...r, id: Number(r.id) }));
    const activeExisting = existingCandidates.length
      ? await applySlotEnds(
          engine,
          { sourceIds: [...new Set(existingCandidates.map(r => r.source_id))], worldOnly: false, excludePrivate: false },
          existingCandidates,
          { activeOnly: true },
        )
      : [];
    const existingByKind = new Map<'fact_added' | 'you_wrote', FactLearningCandidate[]>([
      ['fact_added', []],
      ['you_wrote', []],
    ]);
    const existingIds = new Set<number>();
    for (const item of activeExisting) {
      existingIds.add(item.id);
      existingByKind.get(item.learning_kind)?.push(item);
    }

    for (const learningKind of ['fact_added', 'you_wrote'] as const) {
      const group = candidates.filter(c => c.learning_kind === learningKind);
      if (!group.length) continue;
      const afterSlots = await applySlotEnds(
        engine,
        { sourceIds: [...new Set(group.map(r => r.source_id))], worldOnly: false, excludePrivate: false },
        group,
        { activeOnly: true },
      );
      if (!afterSlots.length) continue;
      const priorAccepted = acceptedByKind.get(learningKind) ?? [];
      const priorIds = new Set<number>([...existingIds, ...priorAccepted.map(r => r.id)]);
      const combined = [...(existingByKind.get(learningKind) ?? []), ...priorAccepted, ...afterSlots];
      const collapsed = await collapseFactReads(engine, combined);
      const audience = (r: FactLearningCandidate) => JSON.stringify([r.visibility, r.source_markdown_slug]);
      for (const shown of collapsed) {
        const groupIds = shown.collapsed_ids ?? [shown.id];
        const recorded = new Set(combined.filter(r => priorIds.has(r.id) && groupIds.includes(r.id)).map(audience));
        // The oldest copy first: the one `gbrain repair duplicate-facts` keeps, so retiring the others leaves its item in place.
        for (const rep of afterSlots.filter(r => groupIds.includes(r.id))) {
          if (recorded.has(audience(rep))) continue;
          if (priorAccepted.length >= cap) {
            truncated = true;
            break;
          }
          recorded.add(audience(rep));
          surviving.push(rep);
          priorAccepted.push(rep);
        }
        if (truncated) break;
      }
      if (truncated) break;
    }
    if (truncated || raw.length < batchLimit) break;
  }
  if (!surviving.length) return { rows: [], truncated };
  if (opts.dryRun) {
    return { rows: surviving.map(r => ({ kind: r.learning_kind })), truncated };
  }
  const payload = surviving.map(r => ({
    source_id: r.source_id,
    kind: r.learning_kind,
    target_id: r.id,
    subject_slug: r.entity_slug,
  }));
  const inserted = await engine.executeRaw<{ kind: string }>(`
    INSERT INTO learning_items (run_id, source_id, kind, target_table, target_id, subject_slug, subject_source_id, prior_revision)
    SELECT $1::uuid, u.source_id, u.kind, 'facts', u.target_id, u.subject_slug, u.source_id, NULL::text
      FROM jsonb_to_recordset($2::text::jsonb) AS u(source_id text, kind text, target_id bigint, subject_slug text)
    ON CONFLICT (kind, target_table, target_id) DO NOTHING
    RETURNING kind`, [opts.runId, JSON.stringify(payload)]);
  return { rows: inserted, truncated };
}

/** One SELECT per kind, each yielding the pointer columns. $1 = window start, $2 = row cap. */
const PRODUCERS: Array<{ kinds: LearningKind[]; select: string }> = [
  { kinds: ['conflict_found'], select: `
    SELECT d.source_id, 'conflict_found' AS kind, 'decide_proposals' AS target_table, d.id AS target_id,
           n.entity_slug AS subject_slug, d.source_id AS subject_source_id, NULL::text AS prior_revision
      FROM decide_proposals d JOIN facts n ON n.id = d.new_fact_id AND n.source_id = d.source_id
     WHERE ${CLAIM_CONFLICT_SWEEP_SQL} AND d.status = 'pending' AND d.created_at >= $1::timestamptz
       AND EXISTS (SELECT 1 FROM sources s WHERE s.id = d.source_id)
       AND ${notRecordedSql("'conflict_found'", 'decide_proposals', 'd.id')}
     ORDER BY d.id LIMIT $2` },
  { kinds: ['page_filled'], select: `
    SELECT p.source_id, 'page_filled' AS kind, 'page_versions' AS target_table, v.id AS target_id,
           p.slug AS subject_slug, p.source_id AS subject_source_id, v.knowledge_revision::text AS prior_revision
      FROM pages p
      JOIN LATERAL (SELECT pv.id, pv.knowledge_revision FROM page_versions pv
                     WHERE pv.page_id = p.id AND pv.frontmatter->>'enriched_at' IS DISTINCT FROM p.frontmatter->>'enriched_at'
                       AND pv.snapshot_at >= ${ENRICHED_AT_SQL} - interval '5 minutes'
                     ORDER BY pv.id DESC LIMIT 1) v ON TRUE
     WHERE p.updated_at >= $1::timestamptz AND p.deleted_at IS NULL AND p.frontmatter->>'enriched_by' = '${ENRICHED_BY}'
       AND ${ENRICHED_AT_SQL} >= $1::timestamptz
       AND NOT EXISTS (SELECT 1 FROM page_versions o WHERE o.page_id = p.id AND o.id < v.id AND o.frontmatter->>'enriched_at' = p.frontmatter->>'enriched_at')
       AND ${notRecordedSql("'page_filled'", 'page_versions', 'v.id')}
     ORDER BY v.id LIMIT $2` },
  { kinds: ['promise_found'], select: `
    SELECT l.source_id, 'promise_found' AS kind, 'open_loops' AS target_table, l.id AS target_id,
           l.counterparty_slug AS subject_slug, l.source_id AS subject_source_id, NULL::text AS prior_revision
      FROM open_loops l
     WHERE l.loop_type = 'commitment_owed_to_me' AND l.status = 'open' AND l.created_at >= $1::timestamptz
       AND ${notRecordedSql("'promise_found'", 'open_loops', 'l.id')}
     ORDER BY l.id LIMIT $2` },
];

const PRUNE_SQL = `DELETE FROM learning_items li WHERE li.state IN ('pending', 'expired') AND (
     (li.target_table = 'facts' AND NOT EXISTS (SELECT 1 FROM facts t WHERE t.id = li.target_id))
  OR (li.target_table = 'decide_proposals' AND NOT EXISTS (SELECT 1 FROM decide_proposals t WHERE t.id = li.target_id))
  OR (li.target_table = 'open_loops' AND NOT EXISTS (SELECT 1 FROM open_loops t WHERE t.id = li.target_id))
  OR (li.target_table = 'page_versions' AND NOT EXISTS (SELECT 1 FROM page_versions t WHERE t.id = li.target_id))
  OR (li.target_table = 'pages' AND NOT EXISTS (SELECT 1 FROM pages t WHERE t.id = li.target_id)))
  RETURNING li.id`;

/**
 * Items never shown expire after LEARNING_EXPIRY_MS, so the note never piles up. A shown item stays pending (it counts
 * toward the bar unless undone), and a duplicate question stays open until it is answered (duplicates.ts holds five).
 */
const EXPIRE_SQL = `UPDATE learning_items SET state = 'expired', decided_at = now(), decided_by = 'expiry'
  WHERE state = 'pending' AND shown_at IS NULL AND created_at < $1::timestamptz AND kind <> 'duplicate_to_confirm' RETURNING id`;
/** A claim conflict answered through gbrain decide proposals (accepted, rejected or gone stale) is answered here too. */
const ANSWERED_CONFLICTS_SQL = `UPDATE learning_items li SET state = 'answered', decided_at = now(), decided_by = 'decide'
  FROM decide_proposals d WHERE li.kind = 'conflict_found' AND li.state = 'pending' AND li.target_table = 'decide_proposals'
    AND d.id = li.target_id AND d.status <> 'pending' RETURNING li.id`;

/** The learning_derive phase. `runId` is the cycle's run id (src/core/cycle.ts mints one per cycle). */
export async function runPhaseLearningDerive(engine: BrainEngine, opts: { runId: string; dryRun: boolean; now?: Date; maxPerKind?: number }): Promise<PhaseResult> {
  const cap = opts.maxPerKind ?? MAX_PER_KIND;
  const skipped = (reason: string, summary: string): PhaseResult =>
    ({ phase: 'learning_derive', status: 'skipped', duration_ms: 0, summary, details: { reason, run_id: opts.runId } });
  if (!hasCapability(engine, 'raw_sql')) return skipped('engine_capability_missing', "skipped: this brain's engine has no learning ledger yet");
  try {
    if (!await learningTablePresent(engine)) return skipped('learning_table_missing', 'skipped: the learning_items table is missing (run gbrain apply-migrations)');
    const now = opts.now ?? new Date();
    const watermark = Date.parse(await engine.getConfig(LEARNING_WATERMARK_KEY) ?? '');
    const floor = now.getTime() - LEARNING_WINDOW_MAX_MS;
    const since = new Date(Number.isFinite(watermark) ? Math.max(watermark - WINDOW_OVERLAP_MS, floor) : floor).toISOString();
    const counts: Record<string, number> = Object.fromEntries(LEARNING_KINDS.filter(k => k !== 'duplicate_to_confirm').map(k => [k, 0]));
    const truncated: LearningKind[] = [];
    const failed: Array<{ kinds: LearningKind[]; error: string }> = [];
    try {
      const factOut = await deriveFactLearningItems(engine, { since, cap, runId: opts.runId, dryRun: opts.dryRun });
      for (const r of factOut.rows) counts[r.kind] = (counts[r.kind] ?? 0) + 1;
      if (factOut.truncated) truncated.push('fact_added', 'you_wrote');
    } catch (e) {
      rethrowCapabilityRefusal(e);
      failed.push({ kinds: ['fact_added', 'you_wrote'], error: e instanceof Error ? e.message : String(e) });
    }
    for (const producer of PRODUCERS) {
      let rows: Array<{ kind: string }>;
      try {
        rows = opts.dryRun
          ? await engine.executeRaw<{ kind: string }>(`SELECT kind FROM (${producer.select}) c`, [since, cap])
          : await engine.executeRaw<{ kind: string }>(`INSERT INTO learning_items (run_id, source_id, kind, target_table, target_id, subject_slug, subject_source_id, prior_revision)
              SELECT $3::uuid, c.source_id, c.kind, c.target_table, c.target_id, c.subject_slug, c.subject_source_id, c.prior_revision FROM (${producer.select}) c
              ON CONFLICT (kind, target_table, target_id) DO NOTHING RETURNING kind`, [since, cap, opts.runId]);
      } catch (e) {
        rethrowCapabilityRefusal(e);
        failed.push({ kinds: producer.kinds, error: e instanceof Error ? e.message : String(e) });
        continue;
      }
      for (const r of rows) counts[r.kind] = (counts[r.kind] ?? 0) + 1;
      if (rows.length >= cap) truncated.push(...producer.kinds);
    }
    const [backlog] = await engine.executeRaw<{ n: number | string }>(CONFLICT_BACKLOG_SQL, [null]);
    const pruned = opts.dryRun ? 0 : (await engine.executeRaw(PRUNE_SQL)).length;
    const expired = opts.dryRun ? 0 : (await engine.executeRaw(EXPIRE_SQL, [new Date(now.getTime() - LEARNING_EXPIRY_MS).toISOString()])).length;
    const answered = opts.dryRun ? 0 : (await engine.executeRaw(ANSWERED_CONFLICTS_SQL)).length;
    if (!opts.dryRun && truncated.length === 0 && failed.length === 0) await engine.setConfig(LEARNING_WATERMARK_KEY, now.toISOString());
    let duplicates: Awaited<ReturnType<typeof recordDuplicateQuestions>> | undefined;
    try {
      duplicates = await recordDuplicateQuestions(engine, opts);
    } catch (e) {
      rethrowCapabilityRefusal(e);
      failed.push({ kinds: ['duplicate_to_confirm'], error: e instanceof Error ? e.message : String(e) });
    }
    let thinContacts: Awaited<ReturnType<typeof keylessThinContacts>> = null;
    try {
      thinContacts = await keylessThinContacts(engine);
      if (!opts.dryRun) {
        if (thinContacts?.count) await engine.setConfig(KEYLESS_THIN_CONTACTS_KEY, JSON.stringify({ ...thinContacts, recorded_at: now.toISOString() }));
        else await engine.unsetConfig(KEYLESS_THIN_CONTACTS_KEY);
      }
    } catch (e) {
      rethrowCapabilityRefusal(e);
      console.warn('[learning_derive] the keyless thin-contact count was not updated: ' + (e instanceof Error ? e.message : String(e)));
    }
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    const conflictBacklog = Number(backlog?.n ?? 0);
    for (const f of failed) console.warn(`[learning_derive] ${f.kinds.join('/')} not recorded this pass: ${f.error}`);
    return {
      phase: 'learning_derive', status: failed.length ? 'warn' : 'ok', duration_ms: 0,
      summary: `${opts.dryRun ? 'dry-run: would record' : 'recorded'} ${total} learning item(s)${duplicates?.recorded ? ` and ${duplicates.recorded} possible duplicate person group(s) to confirm` : ''}${conflictBacklog ? `; ${conflictBacklog} older claim conflict(s) wait as a count` : ''}${failed.length ? `; not recorded: ${failed.flatMap(f => f.kinds).join(', ')}` : ''}`,
      details: { run_id: opts.runId, since, dry_run: opts.dryRun, recorded: counts, conflict_backlog: conflictBacklog, pruned, expired, answered, truncated, ...(duplicates ? { duplicates } : {}), ...(thinContacts ? { thin_contacts: thinContacts } : {}), ...(failed.length ? { failed } : {}) },
    };
  } catch (e) {
    rethrowCapabilityRefusal(e);
    const message = e instanceof Error ? e.message : String(e);
    console.warn(`[learning_derive] the learning ledger was not updated this pass: ${message}`);
    return { phase: 'learning_derive', status: 'warn', duration_ms: 0, summary: `learning ledger not updated: ${message}`, details: { run_id: opts.runId, error: message } };
  }
}
