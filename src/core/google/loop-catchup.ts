/**
 * loop-catchup — recovery passes for the open-loop engine that the Gmail
 * sweep runs besides its normal per-thread detection.
 *
 * Grace holds (#5868). `detectThreadLoop` withholds a loop while its grace
 * window (inbound 24h, outbound 72h) runs, and Gmail history never re-lists a
 * quiet thread, so a held thread used to stay unevaluated forever. The sweep
 * now records each grace hold in connector state (`loop_grace_holds`, capped
 * at GRACE_HOLDS_CAP, oldest pruned and logged) with the loop spec the
 * detection produced. Once due, an unchanged thread (the page still carries
 * the newest message id the spec was computed from) opens its loop from the
 * stored spec with no Gmail call; a changed or missing page, or a backfill
 * seed with no spec, is re-fetched (at most GRACE_REFETCH_PER_SWEEP per
 * sweep). Grace holds are not connector item holds: they never count as
 * failures, `connector_held_items` or `waiting` coverage. A one-shot backfill
 * seeds holds for email pages active in the last GRACE_BACKFILL_DAYS that
 * have no open deterministic loop, from stored pages only.
 *
 * Unread mail (#13281). A thread reaches the model through one job, and Gmail
 * names it again only when it changes, so a job that was never queued, died or
 * threw its answer away left the thread unread for good. A sweep now records
 * each eligible revision as `unread` before it saves its cursor, the job
 * records what it did with it, and `unreadThreads` is the difference: later
 * sweeps queue it again, and `waiting` counts it.
 *
 * Catch-up (#5867). Threads from before those records exist: a one-shot pass
 * re-candidates the source's email pages whose newest message falls in the
 * last LOOPS_EXTRACT_WINDOW_DAYS. Evidence that a thread is done is a
 * revision-bound outcome, not a completed job: the `loops_extract` handler
 * records `extracted` or `skipped:<reason>` per page revision
 * (`recordLoopsExtractOutcome`). A candidate is settled when its current
 * revision was `extracted`, when the catch-up itself produced an outcome for
 * it, or when it is not eligible. Dead-lettered catch-up jobs get one retry,
 * then are logged and settled here; `unreadThreads` goes on with them. The
 * done marker is written only when every candidate is settled; the enqueue
 * ceiling and the reads per sweep defer the rest to the next sweep.
 */

import type { BrainEngine } from '../engine.ts';
import { sanitizeForJsonb } from '../batch-rows.ts';
import { extractionJobs, type ExtractionJob } from '../engine-sql/older-mail.ts';
import { connectorStateKey } from '../persistence/connector-state.ts';
import { LOOPS_EXTRACT_ENQUEUE_CEILING, LOOPS_EXTRACT_JOB, LOOPS_EXTRACT_WINDOW_DAYS, isLoopsExtractionEnabled, loopExtractionEligibility } from './loops-extract.ts';
import { invalidateSuppressionCache, openDueGraceHold, type ThreadLoopVerdict } from './loop-detect.ts';
import { NO_EXCLUSION, pageLabelIds, type LoopsExclusionPolicy } from './loops-exclusion.ts';
import { muteRecheckThreads } from '../loops/loops-store.ts';
import { loopsSpendGate } from './loops-spend.ts';
import { hasExcludedGmailPageLabel, isExcludedGmailMessage, type GmailThreadData, type GoogleSourceState, type LoopGraceHold } from './types.ts';
import { hasBulkCategory } from './gmail-categories.ts';
import { isUsageLimit } from './sweep-shared.ts';

export const GRACE_HOLDS_CAP = 2_000;
export const GRACE_BACKFILL_DAYS = 14;
export const GRACE_REFETCH_PER_SWEEP = 100;
/** 2: every brain, not only managed ones, and once more for threads whose job was lost before `unread` was recorded (#13281). */
export const LOOPS_CATCHUP_VERSION = 2;
export const LOOPS_OUTCOMES_OP = 'loops-extract-outcomes';
const DAY_MS = 86_400_000;

type Log = (msg: string) => void;

// ── Grace holds (#5868) ──────────────────────────────────────────────────────

/** Records or clears one thread's grace hold from its fresh detection verdict. */
export function recordGraceVerdict(state: GoogleSourceState, thread: GmailThreadData, verdict: ThreadLoopVerdict,
  slug: string | null, myAddresses: Set<string>, log: Log, exclusion: LoopsExclusionPolicy = NO_EXCLUSION): void {
  const holds = state.loop_grace_holds ??= {};
  if (verdict.held && loopExtractionEligibility(thread, myAddresses, exclusion).eligible) {
    // Message prose reaches the connector checkpoint's jsonb: sanitize it as the page render does.
    const spec = verdict.held.spec;
    holds[thread.threadId] = { due_ms: verdict.held.untilMs, slug, rev: thread.messages[thread.messages.length - 1]?.id ?? null,
      spec: { ...spec, summary: sanitizeForJsonb(spec.summary), counterpartyEmail: sanitizeForJsonb(spec.counterpartyEmail),
        evidence: spec.evidence.map(e => ({ ...e, ...(e.quote !== undefined ? { quote: sanitizeForJsonb(e.quote) } : {}) })) } };
    pruneGraceHolds(holds, log);
  } else {
    delete holds[thread.threadId];
  }
}

function pruneGraceHolds(holds: Record<string, LoopGraceHold>, log: Log): void {
  const ids = Object.keys(holds);
  if (ids.length <= GRACE_HOLDS_CAP) return;
  const excess = ids.sort((a, b) => holds[a].due_ms - holds[b].due_ms).slice(0, ids.length - GRACE_HOLDS_CAP);
  for (const id of excess) delete holds[id];
  log(`[google] loop grace holds over the ${GRACE_HOLDS_CAP} cap: pruned ${excess.length} oldest hold(s); those threads are re-evaluated when they change`);
}

/**
 * One-shot backfill: seeds a due hold (no spec, so it is re-fetched) for every
 * email page with activity in the last 14 days and no open deterministic
 * loop. Reads stored pages only. The caller sets `loop_grace_backfill_done`
 * after a non-aborted sweep.
 */
export async function seedGraceBackfill(engine: BrainEngine, sourceId: string, state: GoogleSourceState, log: Log, now = Date.now()): Promise<number> {
  if (state.loop_grace_backfill_done) return 0;
  const rows = await engine.executeRaw<{ slug: string; thread_id: string }>(
    `SELECT p.slug, p.frontmatter->>'thread_id' AS thread_id FROM pages p
      WHERE p.source_id=$1 AND p.type='email' AND p.deleted_at IS NULL
        AND p.frontmatter->>'thread_id' IS NOT NULL AND p.frontmatter->>'date' >= $2
        AND NOT EXISTS (SELECT 1 FROM open_loops l WHERE l.source_id=p.source_id AND l.thread_id=p.frontmatter->>'thread_id'
          AND l.status='open' AND l.loop_type IN ('unanswered_inbound','unanswered_outbound'))`,
    [sourceId, new Date(now - GRACE_BACKFILL_DAYS * DAY_MS).toISOString()]);
  const holds = state.loop_grace_holds ??= {};
  let seeded = 0;
  for (const row of rows) {
    if (holds[row.thread_id]) continue;
    holds[row.thread_id] = { due_ms: now, slug: row.slug, rev: null, spec: null };
    seeded++;
  }
  pruneGraceHolds(holds, log);
  log(`[google] loop grace backfill: ${seeded} thread(s) from the last ${GRACE_BACKFILL_DAYS} days held for re-evaluation`);
  return seeded;
}

/**
 * #5012: queues threads for a re-fetch through the grace-hold path (a due hold
 * with no spec). Every sweep: threads with loops an unmute queued for
 * re-check. Once: the newest thread of each of the WITHHELD_BACKFILL_SENDERS
 * senders with the most open reply-owed loops, so the withheld-senders record
 * covers loops opened before the automated-mail rule existed. `walkFromMs` is
 * the lower bound of an unfinished backfill walk: that walk runs after the
 * grace settle and fetches threads active since then itself, so they are not
 * queued twice.
 */
export async function seedLoopRechecks(engine: BrainEngine, sourceId: string, state: GoogleSourceState, log: Log, now = Date.now(), walkFromMs: number | null = null): Promise<number> {
  const holds = state.loop_grace_holds ??= {};
  const seed = (rows: Array<{ thread_id: string; page_slug: string | null }>) => rows.reduce((n, r) => {
    if (holds[r.thread_id]) return n;
    holds[r.thread_id] = { due_ms: now, slug: r.page_slug, rev: null, spec: null };
    return n + 1;
  }, 0);
  const recheckRows = await muteRecheckThreads(engine, sourceId);
  const rechecks = seed(recheckRows);
  if (recheckRows.length > 0) invalidateSuppressionCache(engine);
  let backfill = 0;
  if (!state.loop_automated_backfill_done) {
    backfill = seed(await engine.executeRaw<{ thread_id: string; page_slug: string | null }>(
      `SELECT DISTINCT ON (counterparty_email) thread_id, page_slug, n, last_activity_at FROM (
         SELECT counterparty_email, thread_id, page_slug, last_activity_at,
                count(*) OVER (PARTITION BY counterparty_email) AS n
           FROM open_loops
          WHERE source_id = $1 AND status = 'open' AND loop_type = 'unanswered_inbound'
            AND counterparty_email IS NOT NULL AND thread_id IS NOT NULL) l
        ORDER BY counterparty_email, last_activity_at DESC`, [sourceId])
      .then((rows) => (rows as Array<{ thread_id: string; page_slug: string | null; n: number; last_activity_at: Date | string | null }>)
        .sort((a, b) => Number(b.n) - Number(a.n)).slice(0, WITHHELD_BACKFILL_SENDERS)
        .filter((r) => walkFromMs == null || r.last_activity_at == null || new Date(r.last_activity_at).getTime() < walkFromMs + DAY_MS)));
    state.loop_automated_backfill_done = true;
  }
  pruneGraceHolds(holds, log);
  if (rechecks + backfill > 0) log(`[google] loop re-checks queued: ${rechecks} unmuted thread(s), ${backfill} sender backfill thread(s)`);
  return rechecks + backfill;
}

export const WITHHELD_BACKFILL_SENDERS = 500;
export const WITHHELD_SENDERS_CAP = 2_000;

/** #5012: keeps the per-sender record of withheld reply-owed loops current with one fresh verdict. */
export function recordWithheldVerdict(state: GoogleSourceState, verdict: ThreadLoopVerdict, now = Date.now()): void {
  const record = state.loop_withheld_senders ??= {};
  for (const spec of verdict.open) if (spec.loopType === 'unanswered_inbound') delete record[spec.counterpartyEmail];
  if (!verdict.withheld) return;
  const key = sanitizeForJsonb(verdict.withheld.counterpartyEmail);
  const prior = record[key];
  record[key] = { reason: verdict.withheld.reason, count: (prior?.count ?? 0) + 1, last_ms: now };
  const keys = Object.keys(record);
  if (keys.length <= WITHHELD_SENDERS_CAP) return;
  for (const k of keys.sort((a, b) => record[a].last_ms - record[b].last_ms).slice(0, keys.length - WITHHELD_SENDERS_CAP)) delete record[k];
}

export type GraceRefetch = (threadId: string) => Promise<'ok' | 'gone' | 'failed'>;

/**
 * Settles due grace holds. Threads the sweep already processed this run were
 * re-detected there. An unchanged thread opens from its stored spec; others
 * are re-fetched through `refetch` (which re-records or clears the hold). A
 * failed re-fetch keeps the hold due for the next sweep.
 */
export async function settleDueGraceHolds(ctx: {
  engine: BrainEngine; sourceId: string; state: GoogleSourceState; log: Log; signal?: AbortSignal;
  processed: Set<string>; refetch: GraceRefetch; now?: number; exclusion?: LoopsExclusionPolicy;
}): Promise<{ opened: number; refetched: number; deferred: number } | 'aborted'> {
  const holds = ctx.state.loop_grace_holds ?? {};
  const now = ctx.now ?? Date.now();
  const due = Object.entries(holds).filter(([tid, h]) => h.due_ms <= now && !ctx.processed.has(tid)).sort((a, b) => a[1].due_ms - b[1].due_ms);
  const result = { opened: 0, refetched: 0, deferred: 0 };
  for (const [tid, hold] of due) {
    if (ctx.signal?.aborted) return 'aborted';
    if (hold.spec && hold.slug && await pageRevision(ctx.engine, ctx.sourceId, hold.slug) === hold.rev) {
      // #5445: an unresolved exclusion keeps the hold (and its spec) for the next sweep; nothing is published.
      const outcome = await openDueGraceHold(ctx.engine, ctx.sourceId, tid, hold.spec, hold.slug, ctx.exclusion ?? NO_EXCLUSION);
      if (outcome === 'deferred') { result.deferred++; continue; }
      if (outcome === 'opened') result.opened++;
      delete holds[tid];
      continue;
    }
    if (result.refetched >= GRACE_REFETCH_PER_SWEEP) { result.deferred++; continue; }
    result.refetched++;
    const outcome = await ctx.refetch(tid);
    if (outcome === 'gone') delete holds[tid];
    else if (outcome === 'ok' && holds[tid] === hold) delete holds[tid];
  }
  if (due.length > 0) {
    ctx.log(`[google] loop grace holds: ${due.length} due — ${result.opened} opened from stored data, ${result.refetched} re-fetched`
      + (result.deferred > 0 ? `, ${result.deferred} deferred to the next sweep` : ''));
  }
  return result;
}

async function pageRevision(engine: BrainEngine, sourceId: string, slug: string): Promise<string | null | undefined> {
  const page = await engine.getPage(slug, { sourceId });
  if (!page) return undefined;
  const fm = page.frontmatter as Record<string, unknown> | undefined;
  if (hasExcludedGmailPageLabel(pageLabelIds(fm))) return undefined;
  const id = fm?.message_id;
  return typeof id === 'string' ? id : null;
}

// ── Revision-bound loops_extract outcomes (#5867, E9) ────────────────────────

export interface LoopsExtractOutcome {
  rev: number;
  outcome: string;
  /** The newest message a paid call has covered, whatever the page did since: a thread is never paid for twice up to here. */
  answered_ms?: number;
  catchup: boolean;
  at: string;
}

async function outcomesKey(engine: BrainEngine, sourceId: string): Promise<string | null> {
  const [row] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id=$1', [sourceId]);
  return row ? connectorStateKey(sourceId, row.incarnation) : null;
}

/** The outcome of an eligible revision no model has read yet. A sweep records it before it saves its cursor. */
export const LOOPS_UNREAD = 'unread';
/** Whether the thread has to be read is open: an excluded label could not be looked up, or the catch-up has not come to it. */
const LOOPS_UNCHECKED = 'unchecked';
const UNCHECKED = new Set([LOOPS_UNCHECKED, 'skipped:ineligible_excluded_label_unresolved']);
const NOT_READ = new Set([LOOPS_UNREAD, ...UNCHECKED, 'skipped:extraction_disabled', 'skipped:stale_revision', 'skipped:dead_letter']);
/** What a paid call answered. */
const ANSWERED = new Set(['extracted', 'skipped:refused']);

/**
 * Records extraction outcomes per page in one statement (no race with the sync
 * lease holder), pruning entries older than the extraction window so the row
 * stays bounded. A sweep sees the thread as it is now, so its verdict replaces
 * any other revision, but not what a job recorded for the same one; a job never
 * replaces a newer revision. `answered_ms` only grows.
 */
async function recordOutcomes(engine: BrainEngine, sourceId: string, entries: Record<string, Omit<LoopsExtractOutcome, 'at'>>, fromSweep: boolean): Promise<void> {
  const key = await outcomesKey(engine, sourceId);
  if (!key || Object.keys(entries).length === 0) return;
  const at = new Date().toISOString();
  const value = JSON.stringify(Object.fromEntries(Object.entries(entries).map(([slug, entry]) => [slug, { ...entry, ...(ANSWERED.has(entry.outcome) ? { answered_ms: entry.rev } : {}), at }])));
  await engine.executeRaw(`INSERT INTO op_checkpoints(op,fingerprint,completed_keys)
      VALUES($1,$2,jsonb_build_array(jsonb_build_object('version',1,'outcomes',$3::text::jsonb)))
    ON CONFLICT(op,fingerprint) DO UPDATE SET completed_keys=jsonb_build_array(jsonb_build_object('version',1,'outcomes',
      COALESCE((SELECT jsonb_object_agg(e.key,e.value) FROM jsonb_each(op_checkpoints.completed_keys->0->'outcomes') e
        WHERE (e.value->>'at')::timestamptz > now() - ($4::text || ' days')::interval),'{}'::jsonb)
      || COALESCE((SELECT jsonb_object_agg(n.key,(CASE WHEN e.key IS NULL OR CASE WHEN $5::boolean
            THEN (e.value->>'rev')::numeric <> (n.value->>'rev')::numeric OR e.value->>'outcome' IN ('${LOOPS_UNREAD}','${LOOPS_UNCHECKED}','skipped:page_missing') OR e.value->>'outcome' LIKE 'skipped:ineligible%'
            ELSE (e.value->>'rev')::numeric <= (n.value->>'rev')::numeric END THEN n.value ELSE e.value END)
          || jsonb_strip_nulls(jsonb_build_object('answered_ms',GREATEST((n.value->>'answered_ms')::numeric,(e.value->>'answered_ms')::numeric,
            CASE WHEN e.value->>'outcome' IN ('extracted','skipped:refused') THEN (e.value->>'rev')::numeric END))))
        FROM jsonb_each($3::text::jsonb) n LEFT JOIN jsonb_each(op_checkpoints.completed_keys->0->'outcomes') e ON e.key=n.key),'{}'::jsonb))), updated_at=now()`,
  [LOOPS_OUTCOMES_OP, key, value, String(LOOPS_EXTRACT_WINDOW_DAYS + 1), fromSweep]);
}

export const recordLoopsExtractOutcome = (engine: BrainEngine, sourceId: string, slug: string, entry: { rev: number; outcome: string; catchup: boolean }): Promise<void> =>
  recordOutcomes(engine, sourceId, { [slug]: entry }, false);

/** What a sweep decided about each thread it landed: `unread`, or `skipped:ineligible_<reason>`. */
export async function recordSweepVerdicts(engine: BrainEngine, sourceId: string, verdicts: Map<string, { rev: number; outcome: string }>): Promise<void> {
  await recordOutcomes(engine, sourceId, Object.fromEntries([...verdicts].map(([slug, v]) => [slug, { ...v, catchup: false }])), true);
  verdicts.clear();
}

export async function readLoopsExtractOutcomes(engine: BrainEngine, sourceId: string): Promise<Record<string, LoopsExtractOutcome>> {
  const key = await outcomesKey(engine, sourceId);
  if (!key) return {};
  const [row] = await engine.executeRaw<{ outcomes: Record<string, LoopsExtractOutcome> | null }>(
    `SELECT completed_keys->0->'outcomes' AS outcomes FROM op_checkpoints WHERE op=$1 AND fingerprint=$2`, [LOOPS_OUTCOMES_OP, key]);
  return row?.outcomes ?? {};
}

/** The page revision a loops_extract job analyzed: its payload, else the page's newest message date. */
export async function loopsExtractRevision(engine: BrainEngine, sourceId: string, slug: string, payloadRev: unknown): Promise<number | null> {
  if (typeof payloadRev === 'number' && Number.isFinite(payloadRev)) return payloadRev;
  const page = await engine.getPage(slug, { sourceId });
  const date = (page?.frontmatter as Record<string, unknown> | undefined)?.date;
  const ms = typeof date === 'string' ? Date.parse(date) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

// ── Mail no model has read yet (#13281) ──────────────────────────────────────

/** Jobs one revision gets by itself: one, a second after an hour, then one a day. `gbrain sync --full` starts another at any time. */
export const LOOPS_JOBS_PER_REVISION = 5;
/** A paused job is the user's: it runs once they resume it, so no other one takes its place. */
const PENDING = new Set(['waiting', 'delayed', 'active', 'waiting-children', 'paused']);

export interface ThreadRead {
  /**
   * `read`: nothing is left to do. `set_aside`: older mail on PGLite that waits for `gbrain loops read-older`.
   * `unchecked`: the catch-up decides whether it has to be read.
   */
  state: 'read' | 'queued' | 'set_aside' | 'unchecked' | 'idle';
  /** When a sweep queues it again; null once its jobs are used up or the user cancelled one. */
  dueMs: number | null;
  /** The key of its next job: the plain one names the first job, which a finished one still holds. */
  key: string;
}
export interface UnreadThread extends ThreadRead { slug: string; threadId: string; newestMs: number }

/** Where one revision stands, from its record and from the jobs of its page. Everything that queues a paid read asks this first. */
function threadRead(sourceId: string, slug: string, rev: number, record: LoopsExtractOutcome | undefined, jobs: ExtractionJob[], now: number): ThreadRead {
  const own = jobs.filter(j => j.slug === slug && j.rev === rev);
  const plain = `loops:${sourceId}:${slug}:${rev}`;
  const taken = new Set(jobs.map(j => j.idempotency_key));
  let n = own.length + 1;
  while (taken.has(`${plain}:${n}`)) n++;
  const key = own.length === 0 ? plain : `${plain}:${n}`;
  const answered = Math.max(record?.answered_ms ?? 0, record && ANSWERED.has(record.outcome) ? record.rev : 0, ...jobs.filter(j => j.slug === slug).map(j => j.answered_ms ?? 0));
  const settled = record?.rev === rev && !NOT_READ.has(record.outcome);
  if (answered >= rev || settled) return { state: 'read', dueMs: null, key };
  if (own.some(j => j.note === 'held')) return { state: 'set_aside', dueMs: null, key };
  if (own.some(j => PENDING.has(j.status))) return { state: 'queued', dueMs: null, key };
  const wasOff = record?.rev === rev && record.outcome === 'skipped:extraction_disabled';
  const ended = own.filter(j => j.note !== 'void' && !(wasOff && j.status === 'completed')).sort((a, b) => a.ended_ms - b.ended_ms);
  const tries = ended.filter(j => j.note !== 'not_run' && j.status !== 'cancelled').length;
  const last = ended.at(-1);
  const dueMs = !last ? 0
    : tries >= LOOPS_JOBS_PER_REVISION || ended.some(j => j.status === 'cancelled' && j.note !== 'not_run') ? null
      : last.note === 'not_run' ? (Math.floor(last.ended_ms / DAY_MS) + 1) * DAY_MS
        : last.ended_ms + (tries === 1 ? DAY_MS / 24 : DAY_MS);
  return { state: record?.rev === rev && UNCHECKED.has(record.outcome) ? 'unchecked' : 'idle', dueMs: dueMs !== null && dueMs <= now ? 0 : dueMs, key };
}

/**
 * Threads of the extraction window whose current revision no model has read:
 * what the sweeps recorded as `unread` and no job has settled since. It covers
 * every way a read gets lost: a sweep that stopped before it queued the thread,
 * a used-up daily amount, a missing key, a dead job, and a label that changed
 * during the call. The page says which revision is current: its newest message
 * can have been deleted since.
 */
export async function unreadThreads(engine: BrainEngine, sourceId: string, now = Date.now()): Promise<UnreadThread[]> {
  const records = await readLoopsExtractOutcomes(engine, sourceId);
  const slugs = Object.keys(records).filter(slug => NOT_READ.has(records[slug]!.outcome));
  if (slugs.length === 0) return [];
  const pages = await engine.executeRaw<{ slug: string; thread_id: string; date: string | null }>(
    `SELECT slug, frontmatter->>'thread_id' AS thread_id, frontmatter->>'date' AS date FROM pages
      WHERE source_id=$1 AND slug=ANY($2::text[]) AND deleted_at IS NULL AND frontmatter->>'thread_id' IS NOT NULL`, [sourceId, slugs]);
  const jobs = await extractionJobs(engine, sourceId, pages.map(p => p.slug));
  return pages.map(({ slug, thread_id: threadId, date }) => {
    const current = Date.parse(date ?? '');
    const newestMs = Number.isFinite(current) ? current : records[slug]!.rev;
    return { slug, threadId, newestMs, ...threadRead(sourceId, slug, newestMs, records[slug], jobs, now) };
  }).filter(t => t.state !== 'read' && t.newestMs >= now - LOOPS_EXTRACT_WINDOW_DAYS * DAY_MS);
}

/** Of a sweep's candidates, the ones to queue now, each with its job key. A thread that was read, is queued or waits for its next try is left out; `full` does not wait. */
export async function threadsToQueue<T extends { slug: string; newestMs: number }>(engine: BrainEngine, sourceId: string, candidates: T[], full: boolean, now = Date.now()): Promise<Array<T & { key: string }>> {
  const records = await readLoopsExtractOutcomes(engine, sourceId);
  const jobs = await extractionJobs(engine, sourceId, [...new Set(candidates.map(c => c.slug))]);
  return candidates.flatMap(c => {
    const { state, dueMs, key } = threadRead(sourceId, c.slug, c.newestMs, records[c.slug], jobs, now);
    return state === 'idle' && (full || dueMs === 0) ? [{ ...c, key }] : [];
  });
}

// ── 30-day catch-up (#5867) ──────────────────────────────────────────────────

export interface LoopsEnqueueReport {
  enqueued: number;
  deferred: number;
  skipped_reason: string | null;
}

/** The pending loops_extract depth for one source (waiting, delayed, active). */
export async function pendingLoopsExtractDepth(engine: BrainEngine, sourceId: string): Promise<number> {
  try {
    const rows = await engine.executeRaw<{ n: string }>(
      `SELECT count(*)::text AS n FROM minion_jobs
        WHERE name = $1 AND status IN ('waiting', 'delayed', 'active') AND data->>'sourceId' = $2 AND data->>'older_mail' IS DISTINCT FROM 'approved'`, [LOOPS_EXTRACT_JOB, sourceId]);
    return parseInt(rows[0]?.n ?? '0', 10) || 0;
  } catch {
    return 0;
  }
}

/** From a stored page's labels alone: mail the user wrote in, or not bulk mail. */
const mayNeedReading = (labels: string[]) => !hasExcludedGmailPageLabel(labels) && (labels.includes('SENT') || !hasBulkCategory(labels));

/**
 * One catch-up pass for a source. Returns null when the catch-up is
 * already done. Never throws for an individual candidate: a failed Gmail read
 * leaves the candidate for the next sweep.
 */
export async function runLoopsCatchup(ctx: {
  engine: BrainEngine; sourceId: string; state: GoogleSourceState; log: Log; signal?: AbortSignal;
  myAddresses: Set<string>; fetchThread: (threadId: string) => Promise<GmailThreadData | null>; now?: number;
  /** Pages this sweep already queues through the normal enqueue. */
  inFlight: Set<string>;
  /** #5445: the sweep's resolved label exclusion; unresolved fails closed for every candidate. */
  exclusion?: LoopsExclusionPolicy;
}): Promise<LoopsEnqueueReport | null> {
  if (ctx.state.loops_catchup?.done && ctx.state.loops_catchup.version === LOOPS_CATCHUP_VERSION) return null;
  const now = ctx.now ?? Date.now();
  const skip = (reason: string, message: string): LoopsEnqueueReport => {
    ctx.log(`[google] loops catch-up skipped (${reason}): ${message}; nothing queued, it runs on a later sweep`);
    return { enqueued: 0, deferred: 0, skipped_reason: reason };
  };
  if (!(await isLoopsExtractionEnabled(ctx.engine))) return skip('extraction_disabled', 'loops.extraction_enabled is off');
  const started = ctx.state.loops_catchup?.version === LOOPS_CATCHUP_VERSION ? ctx.state.loops_catchup : undefined;
  const since = now - LOOPS_EXTRACT_WINDOW_DAYS * DAY_MS;
  const pages = await ctx.engine.executeRaw<{ slug: string; thread_id: string; date: string; labels: unknown; message_ids: unknown }>(
    `SELECT slug, frontmatter->>'thread_id' AS thread_id, frontmatter->>'date' AS date,
            frontmatter->'labels' AS labels, frontmatter->'message_ids' AS message_ids
      FROM pages
      WHERE source_id=$1 AND type='email' AND deleted_at IS NULL AND frontmatter->>'thread_id' IS NOT NULL AND frontmatter->>'date' >= $2
        AND COALESCE(frontmatter->>'extract_atoms', '') <> 'false'
      ORDER BY frontmatter->>'date' DESC`, [ctx.sourceId, new Date(Math.max(started?.floor_ms ?? since, since)).toISOString()]);
  const candidates = pages.map(p => ({ ...p, rev: Date.parse(p.date) })).filter(p => Number.isFinite(p.rev));
  const outcomes = await readLoopsExtractOutcomes(ctx.engine, ctx.sourceId);
  const jobs = await extractionJobs(ctx.engine, ctx.sourceId, candidates.map(c => c.slug));
  const readOf = (c: { slug: string; rev: number }) => threadRead(ctx.sourceId, c.slug, c.rev, outcomes[c.slug], jobs, now);
  // Counted as missing until this pass has come to them, also when it stops below: without a key, for example.
  await recordSweepVerdicts(ctx.engine, ctx.sourceId, new Map(candidates.filter(c => outcomes[c.slug]?.rev !== c.rev && readOf(c).state !== 'read' && mayNeedReading(pageLabelIds({ labels: c.labels })))
    .map(c => [c.slug, { rev: c.rev, outcome: LOOPS_UNCHECKED }])));
  const exclusion = ctx.exclusion ?? NO_EXCLUSION;
  if (exclusion.unresolved.length > 0) {
    return skip('excluded_label_unresolved', `loop exclusion labels ${exclusion.unresolved.map((t) => JSON.stringify(t)).join(', ')} did not resolve`);
  }
  const { isAvailable } = await import('../ai/gateway.ts');
  if (!isAvailable('chat')) return skip('chat_unavailable', 'no configured chat model / API key');
  const spend = await loopsSpendGate(ctx.engine, now);
  if (!spend.ok) return skip(spend.reason, spend.message);

  const cu = ctx.state.loops_catchup = started ?? { version: LOOPS_CATCHUP_VERSION, floor_ms: since, retried: [], done: false };
  const { MinionQueue } = await import('../minions/queue.ts');
  const queue = new MinionQueue(ctx.engine);
  const statusOf = new Map(jobs.map(j => [j.idempotency_key, j.status]));
  let budget = Math.max(0, LOOPS_EXTRACT_ENQUEUE_CEILING - await pendingLoopsExtractDepth(ctx.engine, ctx.sourceId));
  const report: LoopsEnqueueReport = { enqueued: 0, deferred: 0, skipped_reason: null };
  let unsettled = 0;
  let reads = 0;
  const settle = (slug: string, rev: number, outcome: string) => recordLoopsExtractOutcome(ctx.engine, ctx.sourceId, slug, { rev, outcome, catchup: true });
  const enqueue = async (c: { slug: string; thread_id: string; rev: number }, key: string) => {
    await queue.add(LOOPS_EXTRACT_JOB, { slug: c.slug, sourceId: ctx.sourceId, threadId: c.thread_id, newestMs: c.rev, catchup: true },
      { priority: 6, idempotency_key: key }, { spendAuthorization: spend.record });
    budget--;
    report.enqueued++;
  };
  for (const c of candidates) {
    if (ctx.signal?.aborted) { unsettled++; break; }
    const read = readOf(c);
    if (read.state === 'read' || read.state === 'set_aside') continue;
    if (ctx.inFlight.has(c.slug) || read.state === 'queued') { unsettled++; continue; }
    const key = `loops-catchup:${ctx.sourceId}:${c.slug}:${c.rev}`;
    const status = statusOf.get(`${key}:retry`) ?? statusOf.get(key);
    // It has had a job, so it has to be read: `unreadThreads` takes it from here. A dead job of this pass is tried again at once, one time.
    if (read.dueMs !== 0 && status !== 'dead' && status !== 'failed' || status === 'completed' || status === 'cancelled') { await settle(c.slug, c.rev, LOOPS_UNREAD); continue; }
    if (status === 'dead' || status === 'failed') {
      if (cu.retried.includes(c.slug) || statusOf.has(`${key}:retry`)) {
        ctx.log(`[google] loops catch-up: ${c.slug} dead-lettered after its retry; giving up on this revision`);
        await settle(c.slug, c.rev, 'skipped:dead_letter');
        continue;
      }
      if (budget <= 0) { report.deferred++; unsettled++; continue; }
      cu.retried.push(c.slug);
      await enqueue(c, `${key}:retry`);
      unsettled++;
      continue;
    }
    if (budget <= 0 || reads >= GRACE_REFETCH_PER_SWEEP) { report.deferred++; unsettled++; continue; }
    reads++;
    let thread: GmailThreadData | null;
    try {
      thread = await ctx.fetchThread(c.thread_id);
    } catch (e) {
      unsettled++;
      if (isUsageLimit(e)) {
        ctx.log(`[google] loops catch-up stopped at a usage limit (${e instanceof Error ? e.message : String(e)}); the rest is read on a later sweep`);
        break;
      }
      ctx.log(`[google] loops catch-up: could not read thread for ${c.slug} (${e instanceof Error ? e.message : String(e)}); retried next sweep`);
      continue;
    }
    if (!thread) { await settle(c.slug, c.rev, 'skipped:thread_not_found'); continue; }
    const visibleMessages = thread.messages.filter((m) => !isExcludedGmailMessage(m.labelIds));
    const staleLabels = hasExcludedGmailPageLabel(pageLabelIds({ labels: c.labels }));
    const storedMsgIds = Array.isArray(c.message_ids) ? c.message_ids.filter((id): id is string => typeof id === 'string') : [];
    const visibleMsgIds = new Set(visibleMessages.map((m) => m.id));
    const staleMsgIds = storedMsgIds.length > 0
      && !thread.messages.some((m) => m.omitted)
      && (visibleMessages.length > 0 || (thread.excludedMessageCount ?? 0) > 0)
      && storedMsgIds.some((id) => !visibleMsgIds.has(id));
    if (staleLabels || staleMsgIds) {
      if (visibleMessages.length > 0 && hasExcludedGmailPageLabel(visibleMessages.flatMap((m) => m.labelIds))) {
        await settle(c.slug, c.rev, 'skipped:excluded_gmail_label');
        continue;
      }
      const holds = ctx.state.loop_grace_holds ??= {};
      const existing = holds[c.thread_id];
      if (!existing || existing.spec !== null || existing.rev !== null || existing.due_ms > now) {
        holds[c.thread_id] = { due_ms: now, slug: c.slug, rev: null, spec: null };
        pruneGraceHolds(holds, ctx.log);
      }
      ctx.log(`[google] loops catch-up: ${c.slug} stored page is stale (excluded Gmail labels or deleted messages); queued re-render for next sweep`);
      unsettled++;
      continue;
    }
    const verdict = loopExtractionEligibility(thread, ctx.myAddresses, exclusion);
    if (!verdict.eligible) { await settle(c.slug, c.rev, `skipped:ineligible_${verdict.reason}`); continue; }
    await settle(c.slug, c.rev, LOOPS_UNREAD);
    await enqueue(c, key);
    unsettled++;
  }
  if (unsettled === 0) cu.done = true;
  ctx.log(`[google] loops catch-up (last ${LOOPS_EXTRACT_WINDOW_DAYS} days): enqueued ${report.enqueued} thread(s)`
    + (report.deferred > 0 ? `, deferred ${report.deferred} to a later sweep (at most ${GRACE_REFETCH_PER_SWEEP} thread reads a sweep and ${LOOPS_EXTRACT_ENQUEUE_CEILING} queued jobs)` : '')
    + (cu.done ? '; catch-up complete' : `; ${unsettled} thread(s) not settled yet`));
  return report;
}
