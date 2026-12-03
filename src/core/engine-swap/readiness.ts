/**
 * The swap readiness evaluator (docs/designs/RUST_ENGINE.md "Swap readiness", D14): a pure function from the shadow
 * status document (`gbrain engine shadow status --json`, S3) to a verdict and one row per criterion.
 *
 * Fail closed: a missing or malformed field is `missing` and the verdict is NOT READY (a count that is negative or not an
 * integer, a negative lag, or a recall outside [0, 1] is malformed); a criterion is never omitted and
 * never passes on missing evidence. The one value a policy sets is criterion 1's minimum shadow duration: the caller
 * passes the policy in force (policy.ts `policyInForce`), and without one the design's default of 14 days applies.
 * Criterion 8 (speed) is measured and reported, never gating:
 * D23 (the maintainer's C1 ruling of 2026-11-19) makes the speed bar gate only turning Rust on by default, not the
 * opt-in swap.
 */
import { DEFAULT_SHADOW_MIN_DAYS, effectiveShadowMin, policyInForce, READINESS_POLICY, shadowMinLine, type ReadinessPolicy, type PolicyInForce } from './policy.ts';
import type { SwapRefusalReason } from './refusals.ts';
import { destinationAllowsManyWriters, destinationNote, type DestinationOptions } from './destination.ts';
import { describeShortfall, describeWriteBar, writeBar, type QualifyingWrites } from '../../shadow/write-bar.ts';
import { OBSERVATION_REFRESH_MS } from '../../shadow/writer-observations.ts';

/** The fields S5a reads; S3 owns the document. Counts are epoch-scoped totals unless the name says otherwise. */
export interface ShadowStatus {
  epoch_id?: string;
  /** ISO time the current epoch started; criterion 1 counts the minimum in force (14 days by default) from it. */
  epoch_started_at?: string;
  follower?: {
    state?: string;
    lag_ms?: number;
    lag_ms_p99_24h?: number;
    lag_ms_p99_epoch?: number;
    queue_depth?: number;
    applied_rows?: number;
    coverage_watermark?: { valid?: boolean; through?: string | null; invalidated_reason?: string | null };
    /** The last seal decision (shadow/follow-status.ts): why a session did or did not carry the watermark on. */
    seal?: { outcome?: string; reason?: string | null; at?: string };
  };
  /** `last_clean_full_pass_at`: when the newest full pass finished, if it was clean; null when it was not or none ran (shadow/follow-status.ts). */
  reconcile?: { state?: string; consecutive_clean_full_passes?: number; last_clean_full_pass_at?: string | null; next_full_pass_due?: string | null };
  write_comparisons?: {
    state?: string;
    sample_rate?: number;
    comparable?: number;
    unexplained_difference?: number;
    uncomparable?: number;
    capability_missing?: number;
    /** The brain's qualifying write calls by day (shadow/write-bar.ts): the source of criterion 5's bar. */
    qualifying_writes?: QualifyingWrites | null;
    /** Sampled writes outside the page and link pilot, by family (shadow/write-compare.ts). */
    capability_missing_by_family?: Record<string, number>;
    /** Sessions with an owed sample still unsettled, replays with no verdict and lost samples no tally has taken (shadow/follow-status.ts); the swap check waits for it to be absent. */
    unresolved_replays?: number;
    /** Write windows a crash of the serving process lost, of unknown sample count (shadow/follow-status.ts): no evidence for the rest of the epoch, never counted toward the write bar. */
    write_windows_lost?: number;
    uncomparable_by_reason?: Record<string, number>;
    /** Paths of pending markers (`write-pending.<session>.json`, at most 8): the serving process could not make an owed record durable; status reads no evidence until the step in `PENDING_MARKER_STEP` is done. */
    pending_markers?: string[];
  };
  fingerprints?: {
    /** Fact rows fingerprinted this epoch; criterion 7 reads no evidence unless it is a count above zero. */
    checked_rows?: number;
    /** Fact writes followed relation-level this epoch (no fingerprint checks them); named in the detail when criterion 7 reads no evidence. */
    relation_level_fact_writes?: number;
    mismatches?: number;
    probe?: { state?: 'pass' | 'fail' | 'not_run'; checked_at?: string; server_version?: string; collation?: string; locale_provider?: string | null; locale?: string | null; mismatches?: number };
  };
  allocators?: { verified?: boolean; checked_at?: string };
  seed?: { seed_id?: string; finished_at?: string | null; unseeded_gap_rows_total?: number };
  /** Read comparisons in the window: per operation class, successful comparisons against the class minimum. */
  reads?: {
    ops?: Array<{ op: string; successful: number; minimum: number }>;
    capability_missing_7d?: number;
    /** capability_missing_7d by reason (shadow/evidence.ts): the capability, or `<capability>:<refusal>` for a named refusal. */
    uncomparable_by_reason?: Record<string, number>;
    rust_error_unresolved_7d?: number;
    diverged_unexplained_7d?: number;
  };
  search?: {
    trigram_exact_disagreements?: number;
    keyword_title?: { ranker?: 'ts_rank' | 'default'; exact_disagreements?: number; e1_e2_at_least_both?: boolean };
    vector_recall_at_10?: number;
    primary_recall_at_10?: number;
  };
  privacy_diverged?: number;
  bench?: { pairs?: number; rust_no_worse?: boolean; filtered_vector_margin_met?: boolean; losses?: string[] };
  child?: { panics?: number; faults?: number };
  drills?: {
    backup_restore_passed?: boolean;
    eval_gates_e1_e3?: boolean;
    /** Why a half is not a pass (codes from src/shadow/drill-status.ts); printed in the criterion's detail. */
    backup_reason?: string;
    eval_gates_reason?: string;
  };
  eligibility?: {
    /** Writer hosts seen by durable writer observations in the last 7 days; null when no observation table exists. */
    writer_hosts_7d?: number | null;
    unknown_writer_paths?: number;
    /** Observed writers of an older build (no write_protocol, or one below 2) in the evidence epoch; counted in `unknown_writer_paths`. */
    legacy_write_writers?: number;
    /** The last time a writer whose write meter missed the warm transaction's writes (write_protocol below 3) was seen writing; null when none (criterion 5). */
    old_counter_last_seen?: string | null;
    /** The last time a writing session no process of this build claimed and no older row names was seen; null when none (criterion 5, no first-count cutoff). */
    unclaimed_writer_last_seen?: string | null;
    /** The newest trigger coverage gap recorded in the write bar's window; null when none (criterion 5, no first-count cutoff, no refresh slack). */
    coverage_gap_last_seen?: string | null;
    team_brain?: boolean;
    preview_target?: boolean;
  };
}

export type CriterionState = 'pass' | 'fail' | 'missing' | 'reported';

export interface CriterionRow {
  n: number;
  name: string;
  state: CriterionState;
  /** What was measured, or which field was missing. */
  detail: string;
  /** Criterion 8 only: measured and reported, never gating (D23). */
  gating: boolean;
  /** Criterion 1: the minimum in force and its source. Criterion 5: one line per write type it does not compare, then the named loss. The text report prints them under the row; `detail` is unchanged. */
  lines?: string[];
}

export interface ReadinessVerdict {
  verdict: 'READY' | 'NOT READY';
  /** The refusal a run would give; null when READY. */
  reason: SwapRefusalReason | null;
  criteria: CriterionRow[];
  /** Fields the evaluator needed and did not find (dotted paths). */
  missing_fields: string[];
}

export const MAX_LAG_P99_MS = 60_000;
export const MIN_CLEAN_RECONCILES = 3;
/**
 * Criterion 1's freshness rule: the newest of those clean full passes finished less than 24 h ago. An evaluator rule like
 * caught-up following, never a policy value: `READINESS_POLICY` and `policyHash()` (an evidence-epoch input) do not
 * carry it. Only a finished full pass sets the time; a carried seal or a half-done pass never does (shadow/reconcile.ts).
 */
export const MAX_CLEAN_PASS_AGE_MS = 24 * 3_600_000;
export const MIN_TOTAL_READS = 10_000;
export const MIN_VECTOR_RECALL = 0.98;
export const MIN_BENCH_PAIRS = 100;

/** What a criterion 5 pass covers, said wherever write comparisons are shown (the shadow status line, this report). */
export const WRITE_COVERAGE_LIMIT = 'a criterion 5 pass covers the pilot page and link writes only';
/** The lane owner's wording for what criterion 5 leaves uncompared; the swap report appends it to the criterion 5 detail. */
export const WRITE_COVERAGE_NAMED = 'Criterion 5 covers the pilot page and link writes (putPage, deletePage, addLink, addLinksBatch, removeLink, refreshPageBody, setEmotionalWeightBatch, removeLinksByPagesAndSource, markPagesExtractedBatch, markPagesAttendanceBlocked, setPageEmbeddingSignature) only (#10350, #10360, #10382, #10390). These write types are not compared and get named lines in the swap report: chunks, tags, aliases, timeline entries, takes, facts, fact withdrawals, open loops, sources, owner-only marks and the decide store.';
/**
 * The named write types and the `capability_missing_by_family` keys each one reads, in the order of WRITE_COVERAGE_NAMED. A key is the first table of the
 * sampled member (`writeFamily`, src/shadow/write-compare.ts), so a type's line reads only the writes whose first table it is.
 * Fact withdrawals reads `fact_withdrawals`, the key forget's raw insert lands under; the withdrawals `updateSlug` moves are counted under `pages:updateSlug`, a page write.
 */
const WRITE_NAMED_TYPES: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['chunks', ['content_chunks']],
  ['tags', ['tags']],
  ['aliases', ['page_aliases']],
  ['timeline entries', ['timeline_entries']],
  ['takes', ['takes']],
  ['facts', ['facts']],
  ['fact withdrawals', ['fact_withdrawals']],
  ['open loops', ['open_loops']],
  ['sources', ['sources']],
  ['owner-only marks', ['owner_only_marks']],
  ['decide store', ['decide_state', 'decide_spend', 'decision_receipts', 'decide_calibrations', 'decide_proposals', 'decide_review_proposals', 'decide_review_queue', 'decide_sweep_deferred']],
];
/** A named loss, not a fix: what the sentence above does not say. It is the last line under criterion 5 and the last limit in the guide. */
export const WRITE_COVERAGE_LOSS = 'Named loss: only putPage, deletePage, addLink, addLinksBatch, removeLink, refreshPageBody, setEmotionalWeightBatch, removeLinksByPagesAndSource, markPagesExtractedBatch, markPagesAttendanceBlocked and setPageEmbeddingSignature are compared, so these other page and link writes are counted capability_missing and are not compared: pages:deletePages, pages:softDeletePage, pages:softDeletePages, pages:restorePage, pages:purgeDeletedPages, pages:updateSlug, pages:refreshPageOrigin, pages:updatePageContextualRetrievalState, pages:stripStaleFrontmatterKeys, pages:setChunkerVersion, pages:writeTextProjectionSeal, pages:sealImportedPage, pages:revertToVersion, pages:invalidateWithdrawnPages, pages:createSegmentedPageShell, pages:sealSegmentedPage, pages:flipBodyGeneration, links:replaceDerivedLinks, links:replaceDerivedLinksBatch. A write that touches several tables is counted under its first table only, so the side effects of deletePages, purgeDeletedPages and updateSlug (aliases, open loops, owner-only marks, fact withdrawals) land under pages:* keys, and a type\'s line above reads only the writes whose first table it is.';
/**
 * The tables a raw statement or a typed member outside the write map is counted under when no named type above reads them (`writeFamily`, src/shadow/write-compare.ts):
 * side rows the comparison never reads back, and the writing process's own bookkeeping. Each gets one line, then the members that write no row.
 */
export const WRITE_SIDE_TABLES: readonly string[] = ['wanted_links', 'link_transitions', 'page_retrievals', 'mention_index_status', 'page_mention_state', 'memory_proposals'];
export const WRITE_BOOKKEEPING_TABLES: readonly string[] = ['persistence_effects', 'persistence_requests', 'persistence_counters', 'persistence_consumers', 'op_checkpoints', 'op_checkpoint_paths',
  'sync_notifier_leases', 'sync_notifier_sources', 'sync_wanted_markers', 'session_context_state', 'write_gate_receipts'];
/** Every family key a line above names on its own. With `raw_sql`, the lost-line reasons and each `no_row:`, `unmapped:`, `pages:` or `links:` key of a sampled member, the write tally keeps each one past its cap on other families (`reservedWriteFamily`, src/shadow/write-compare.ts), so a sampled one never reads "not sampled" and never folds into `other`. */
export const WRITE_NAMED_FAMILIES: ReadonlySet<string> = new Set([...WRITE_NAMED_TYPES.flatMap(([, keys]) => keys), ...WRITE_SIDE_TABLES, ...WRITE_BOOKKEEPING_TABLES]);
const NO_ROW_PREFIX = 'no_row:';
/** Said under the lines: a sampled count is a write that was named, not compared. */
export const WRITE_NOT_VERIFIED = 'named, not verified: each count on these lines is a sampled write that was not compared; none counts toward the comparable count or the write bar';
/** The second named loss: the writes `writeFamily` names by the first table they write and nothing compares. The last line under criterion 5. */
export const WRITE_TABLE_LOSS = 'Named loss: raw SQL statements and typed members outside the write map are counted under the first table they write, named, not verified: timeline_entries, takes, fact_withdrawals and sources (their lines above); the side tables wanted_links, link_transitions, page_retrievals, mention_index_status, page_mention_state and memory_proposals; the process bookkeeping tables persistence_effects, persistence_requests, persistence_counters, persistence_consumers, op_checkpoints, op_checkpoint_paths, sync_notifier_leases, sync_notifier_sources, sync_wanted_markers, session_context_state and write_gate_receipts; and a typed member that only sets transaction settings or takes locks, under no_row: and its name (no_row:declarePersistence); a raw statement that writes no row is not sampled. A raw statement the parser cannot read stays raw_sql, and a typed member with no known statements is counted under unmapped: and its name.';
/**
 * Named losses of the Rust write path itself, not of the comparison: what a Rust brain does differently after the swap.
 * They follow the two named losses under criterion 5 and close the guide's limits.
 */
export const RUST_WRITE_LOSSES: readonly string[] = [
  'Named loss: on a Rust brain that another process holds open (a running gbrain serve or any open engine), a gbrain put, add_tag, remove_tag or import from a second process runs in the process that holds the brain and answers as PGLite does, unless a setting that write reads (the schema pack of the target source, the content checks, the chunk or fence cap, the content classifier) differs between the two processes: then it refuses engine_capability_missing (reason owner_settings) and nothing is written; every other journaled save from a second process (remember, forget, timeline and take writes, delete, restore, append, edit, put_pages, capture, revert) refuses engine_capability_missing (reason transactions) at write admission, because a transaction does not cross the owner socket, and no page is written; add_link and remove_link refuse with reason owner_link_writes. Writes from the process that holds the brain are unaffected.',
  'Named loss: on a Rust brain a write whose process died after it claimed the write and before it committed holds later writes to sources with no owner for its publication lease (365 s by default), because abandoned claims are released at once on PGLite only and dead owners are detected on Postgres only; meanwhile each put ends write_pending (exit 10), and the first write after the lease ends replays the dead write, then the queued ones. Nothing is lost.',
  'Named loss: embedding vectors on a Rust brain install only into a plain float vector column; half-precision columns are refused (engine_capability_missing) instead of stored, so such a page stays unembedded. As on the other chunk writes, a batch with a vector of another width than the configured embedding_dimensions (1536 when unset), or with a value too large for a 32-bit float, is refused whole (invalid_argument) and nothing in it is stored.',
  'Named loss: on a Rust brain, every page read (get_page) checks for sync holds by listing every source, reading the state of each one, one after another, and reading every sync-hold record in the brain before it keeps the ones for that page, so one read costs one store call for the source list, one per source, plus one scan of all hold records.',
  'Named loss: on a Rust brain that holds a page stored under a slug with capitals, deleted or not (a seeded or migrated brain; gbrain put stores slugs in lowercase), a page read by that exact spelling refuses engine_capability_missing, even when a live page with the lowercase slug exists; read the page by its lowercase slug.',
];
/** And on which brains: a PGLite brain's single connection cannot bound the read a sampled write waits for, so it samples no writes and criterion 5 stays missing. */
export const WRITE_PGLITE_LIMIT = 'PGLite brains record no write comparisons';
/** And by whom: only the shadow child that owns the Rust store records; a client child adds no evidence and can never make criterion 5 pass. */
export const WRITE_CLIENT_LIMIT = 'client shadow children record no write comparisons';

/** And at what load: the child replays one sample at a time, so a brain that writes faster than it replays never has all its samples settled. */
export const WRITE_SETTLE_LIMIT = 'the child keeps up only below ~19 samples/s on this VM; a brain that writes faster has no moment with all samples settled, so the swap check refuses';
/** What criterion 5 says when the swap check waited 60 s (`SWAP_SETTLE_WAIT_MS`, plan.ts) and never read a moment with every sample settled. */
export const BRAIN_BUSY = 'brain busy: no 60 s lull with all samples settled; retry when idle';
/** What an operator does about a pending marker (`write-pending.<session>.json` in the shadow state directory): the serving process could not write an owed record down, so no one knows how many samples it holds. Nothing clears it automatically. */
export const PENDING_MARKER_STEP = "confirm the disk is healthy, then delete the marker file, then restart shadow; on a managed or owner-operated brain, this step goes through Capy Workflow Improver, never to the brain's owner by hand";

const DAY_MS = 86_400_000;

type Check = { state: CriterionState; detail: string; lines?: string[] };

function num(v: unknown): v is number { return typeof v === 'number' && Number.isFinite(v); }
/** A count: a non-negative integer. A negative or fractional count is malformed, so it reads as missing evidence. */
function count(v: unknown): v is number { return num(v) && Number.isInteger(v) && v >= 0; }
/** A duration or lag in ms: finite and not negative. */
function nonNegative(v: unknown): v is number { return num(v) && v >= 0; }
/** A recall or other fraction: within [0, 1]. */
function fraction(v: unknown): v is number { return num(v) && v >= 0 && v <= 1; }

/** Collects missing dotted paths while the criteria read the document. */
class Reader {
  readonly missing: string[] = [];
  constructor(private readonly doc: ShadowStatus | null) {}
  /** The value at `path`, or undefined (recorded as missing) when it is absent or not of the expected kind. */
  get<T>(path: string, ok: (v: unknown) => boolean): T | undefined {
    const cur = this.peek<unknown>(path);
    if (cur === undefined || cur === null || !ok(cur)) { if (!this.missing.includes(path)) this.missing.push(path); return undefined; }
    return cur as T;
  }
  /** The value at `path` or undefined, never recorded as missing (a field that only adds detail). */
  peek<T>(path: string): T | undefined {
    let cur: unknown = this.doc;
    for (const key of path.split('.')) {
      // Own data properties only: an inherited or accessor key (e.g. __proto__) is never evidence.
      cur = cur !== null && typeof cur === 'object' ? Object.getOwnPropertyDescriptor(cur, key)?.value : undefined;
      if (cur === undefined) break;
    }
    return cur as T | undefined;
  }
  n(path: string): number | undefined { return this.get<number>(path, num); }
  count(path: string): number | undefined { return this.get<number>(path, count); }
  nonNegative(path: string): number | undefined { return this.get<number>(path, nonNegative); }
  fraction(path: string): number | undefined { return this.get<number>(path, fraction); }
  b(path: string): boolean | undefined { return this.get<boolean>(path, v => typeof v === 'boolean'); }
  s(path: string): string | undefined { return this.get<string>(path, v => typeof v === 'string' && v.length > 0); }
  /** An optional text field: its value, or undefined without recording it as missing. */
  optional(path: string): string | undefined {
    let cur: unknown = this.doc;
    for (const key of path.split('.')) cur = cur !== null && typeof cur === 'object' ? Object.getOwnPropertyDescriptor(cur, key)?.value : undefined;
    return typeof cur === 'string' ? cur : undefined;
  }
}

function missingCheck(fields: string[]): Check { return { state: 'missing', detail: `no evidence: ${fields.join(', ')}` }; }

/** Runs `body` and turns any field it found missing into a `missing` row. */
function guarded(r: Reader, body: () => Check): Check {
  const before = r.missing.length;
  const out = body();
  return r.missing.length > before ? missingCheck(r.missing.slice(before)) : out;
}

const hours = (ms: number): string => (ms / 3_600_000).toFixed(1);

/** The age in ms of the newest clean full pass, or why it does not count (none, not a time, not before now, too old). */
function cleanPassAge(at: unknown, now: Date): number | string {
  if (at === null) return 'no clean full pass has finished in the epoch';
  if (typeof at !== 'string' || !Number.isFinite(Date.parse(at))) return `the last clean full pass finish time is not a time: ${String(at)}`;
  const age = now.getTime() - Date.parse(at);
  if (age < 0) return `the last clean full pass finish time is not before now: ${at}`;
  if (age >= MAX_CLEAN_PASS_AGE_MS) return `last clean full pass finished ${hours(age)} h ago (needs under ${MAX_CLEAN_PASS_AGE_MS / 3_600_000} h)`;
  return age;
}

function shadowDuration(r: Reader, now: Date, min: { required: boolean; days: number }): Check {
  return guarded(r, () => {
    const started = r.s('epoch_started_at');
    const p99 = r.nonNegative('follower.lag_ms_p99_epoch');
    const clean = r.count('reconcile.consecutive_clean_full_passes');
    // Caught-up following needs current evidence too: a document without it never reads as caught up.
    const state = r.s('follower.state');
    const lag = r.nonNegative('follower.lag_ms');
    const queue = r.count('follower.queue_depth');
    const watermark = r.b('follower.coverage_watermark.valid');
    // null is evidence (no clean full pass); a document without the field (an older build) is not.
    const lastClean = r.peek<unknown>('reconcile.last_clean_full_pass_at');
    if (lastClean === undefined && !r.missing.includes('reconcile.last_clean_full_pass_at')) r.missing.push('reconcile.last_clean_full_pass_at');
    if (started === undefined || p99 === undefined || clean === undefined || state === undefined || lag === undefined || queue === undefined || watermark === undefined || lastClean === undefined) {
      return { state: 'missing', detail: '' };
    }
    const t = Date.parse(started);
    if (!Number.isFinite(t)) return { state: 'fail', detail: `epoch_started_at is not a time: ${started}` };
    const days = (now.getTime() - t) / DAY_MS;
    const fails: string[] = [];
    // The duration is the only part of criterion 1 a policy sets (policy.ts); lag and clean reconciles always apply.
    if (min.required && days < min.days) fails.push(`${days.toFixed(1)} of ${min.days} days in the epoch`);
    if (p99 >= MAX_LAG_P99_MS) fails.push(`follower lag p99 ${p99} ms (needs under ${MAX_LAG_P99_MS})`);
    if (clean < MIN_CLEAN_RECONCILES) fails.push(`${clean} of ${MIN_CLEAN_RECONCILES} consecutive clean reconcile passes`);
    const fresh = cleanPassAge(lastClean, now);
    if (typeof fresh === 'string') fails.push(fresh);
    return fails.length
      ? { state: 'fail', detail: fails.join('; ') }
      : { state: 'pass', detail: `${days.toFixed(1)} days (minimum ${min.required ? `${min.days}` : 'not required'}), lag p99 ${p99} ms, ${clean} clean reconciles, last clean full pass ${hours(fresh as number)} h ago` };
  });
}

function readCoverage(r: Reader): Check {
  return guarded(r, () => {
    const ops = r.get<Array<{ op: string; successful: number; minimum: number }>>('reads.ops', v => Array.isArray(v) && v.length > 0);
    const capMissing = r.count('reads.capability_missing_7d');
    if (ops === undefined || capMissing === undefined) return { state: 'missing', detail: '' };
    const malformed = ops.filter(o => !o || typeof o.op !== 'string' || !count(o.successful) || !count(o.minimum) || o.minimum === 0);
    if (malformed.length) return { state: 'missing', detail: `no evidence: reads.ops has ${malformed.length} malformed row(s)` };
    const total = ops.reduce((s, o) => s + o.successful, 0);
    const short = ops.filter(o => o.successful < o.minimum).map(o => `${o.op} ${o.successful}/${o.minimum}`);
    const fails: string[] = [];
    if (total < MIN_TOTAL_READS) fails.push(`${total} of ${MIN_TOTAL_READS} successful reads`);
    if (short.length) fails.push(`under the minimum: ${short.join(', ')}`);
    if (capMissing > 0) {
      const byReason = r.peek<Record<string, unknown>>('reads.uncomparable_by_reason') ?? {};
      const named = Object.entries(byReason).filter(([, n]) => num(n) && (n as number) > 0).map(([k, n]) => `${k} ${n}`);
      fails.push(`${capMissing} capability_missing in the last 7 days${named.length ? ` (by reason: ${named.join(', ')})` : ''}`);
    }
    return fails.length ? { state: 'fail', detail: fails.join('; ') } : { state: 'pass', detail: `${total} successful reads over ${ops.length} operation classes` };
  });
}

function zeroCounts(r: Reader, fields: Array<[string, string]>): Check {
  return guarded(r, () => {
    const vals = fields.map(([path, label]) => [r.count(path), label] as const);
    if (vals.some(([v]) => v === undefined)) return { state: 'missing', detail: '' };
    const bad = vals.filter(([v]) => (v as number) > 0).map(([v, label]) => `${v} ${label}`);
    return bad.length ? { state: 'fail', detail: bad.join('; ') } : { state: 'pass', detail: `zero ${fields.map(([, l]) => l).join(', zero ')}` };
  });
}

function searchArms(r: Reader): Check {
  return guarded(r, () => {
    const trigram = r.count('search.trigram_exact_disagreements');
    const ranker = r.get<string>('search.keyword_title.ranker', v => v === 'ts_rank' || v === 'default');
    const recall = r.fraction('search.vector_recall_at_10');
    const primary = r.fraction('search.primary_recall_at_10');
    if (trigram === undefined || ranker === undefined || recall === undefined || primary === undefined) return { state: 'missing', detail: '' };
    const fails: string[] = [];
    if (trigram > 0) fails.push(`${trigram} trigram disagreements`);
    if (ranker === 'ts_rank') {
      const d = r.count('search.keyword_title.exact_disagreements');
      if (d === undefined) return { state: 'missing', detail: '' };
      if (d > 0) fails.push(`${d} keyword/title disagreements under ts_rank`);
    } else {
      const e = r.b('search.keyword_title.e1_e2_at_least_both');
      if (e === undefined) return { state: 'missing', detail: '' };
      if (!e) fails.push('default ranker without E1 and E2 at least equal to PGLite and Postgres');
    }
    if (recall < MIN_VECTOR_RECALL) fails.push(`vector recall@10 ${recall} (needs at least ${MIN_VECTOR_RECALL})`);
    if (recall < primary) fails.push(`vector recall@10 ${recall} below the primary's ${primary}`);
    return fails.length ? { state: 'fail', detail: fails.join('; ') } : { state: 'pass', detail: `trigram exact, ${ranker} ranker, recall@10 ${recall}` };
  });
}

/** The per-type lines for criterion 5: each named type with its sampled count, or "not sampled"; the side tables, the bookkeeping tables and the members that write no row; then every other sampled key; then that none of it is compared, the two named losses and the losses of the Rust write path. */
function uncoveredWriteLines(byFamily: Record<string, unknown>): string[] {
  const count = (k: string): number => { const n = byFamily[k]; return num(n) && n > 0 ? n : 0; };
  const named = new Set(WRITE_NAMED_TYPES.flatMap(([, keys]) => keys));
  const lines = WRITE_NAMED_TYPES.map(([type, keys]) => {
    const seen = keys.filter(count).map((k) => `${k} ${count(k)}`);
    return seen.length ? `${type}: sampled ${keys.reduce((n, k) => n + count(k), 0)} (${seen.join(', ')})` : `${type}: not sampled`;
  });
  const group = (type: string, keys: readonly string[]): string => {
    const seen = keys.filter(count);
    for (const k of keys) named.add(k);
    return seen.length ? `${type}: sampled ${seen.reduce((n, k) => n + count(k), 0)} (${seen.map((k) => `${k} ${count(k)}`).join(', ')})` : `${type}: not sampled`;
  };
  lines.push(group('side tables', WRITE_SIDE_TABLES), group('process bookkeeping', WRITE_BOOKKEEPING_TABLES), group('no row written', Object.keys(byFamily).filter((k) => k.startsWith(NO_ROW_PREFIX))));
  const other = Object.keys(byFamily).filter((k) => !named.has(k) && count(k)).map((k) => `${k} ${count(k)}`);
  return [...lines, `other write families sampled: ${other.length ? other.join(', ') : 'none'}`, WRITE_NOT_VERIFIED, WRITE_COVERAGE_LOSS, WRITE_TABLE_LOSS, ...RUST_WRITE_LOSSES];
}

/**
 * Criterion 5: zero unexplained differences on at least the brain's own write bar of compared writes (write-bar.ts:
 * min(1000, max(100, window x W, K)), the window being criterion 1's shadow minimum in force).
 */
/** Criterion 5's extra failure on a brain that can opt in: its shadow must compare every write (D1). */
export const SAMPLED_WRITES_DETAIL = 'the shadow compared a sample of writes; restart it so it compares every write';

/** What the plan knows about the brain beyond the shadow document; every field is optional so older callers read as before. */
export interface ReadinessOptions extends DestinationOptions {
  /** The brain can opt in to the swap (storage read as unmanaged): criterion 5 then needs a write sample rate of 1. */
  optInBrain?: boolean;
}

function writeComparisons(r: Reader, now: Date, policy: ReadinessPolicy, optInBrain: boolean): Check {
  const out = guarded(r, () => {
    const state = r.s('write_comparisons.state');
    const comparable = r.count('write_comparisons.comparable');
    const unexplained = r.count('write_comparisons.unexplained_difference');
    const history = r.get<QualifyingWrites>('write_comparisons.qualifying_writes',
      v => typeof v === 'object' && v !== null && typeof (v as QualifyingWrites).by_day === 'object' && (v as QualifyingWrites).by_day !== null);
    if (state === undefined || comparable === undefined || unexplained === undefined || history === undefined) return { state: 'missing', detail: '' };
    // A shadow that cannot compare writes never passes (S3 rule: capability_missing refuses, like a missing field).
    if (state === 'capability_missing') {
      const lostWindows = r.peek<number>('write_comparisons.write_windows_lost');
      if (num(lostWindows) && lostWindows > 0) return { state: 'missing', detail: `no evidence: ${lostWindows} write window(s) lost in a crash, sample count unknown; no evidence for the rest of this epoch; never counted toward the write bar` };
      const unsettled = r.peek<number>('write_comparisons.unresolved_replays');
      const markers = r.peek<string[]>('write_comparisons.pending_markers');
      if (Array.isArray(markers) && markers.length) return { state: 'missing', detail: `no evidence: a pending marker holds the write count closed (${markers.join(', ')}); ${PENDING_MARKER_STEP}` };
      if (num(unsettled) && unsettled > 0) return { state: 'missing', detail: BRAIN_BUSY }; // the swap check already waited for a lull (plan.ts)
      return { state: 'missing', detail: 'no evidence: write_comparisons.state is capability_missing' };
    }
    const min = effectiveShadowMin(policy, now);
    const bar = writeBar(history, min.required ? min.days : DEFAULT_SHADOW_MIN_DAYS, now);
    // Lines an earlier counter wrote may undercount W (it missed the warm transaction's writes), and a low W lowers the bar: no evidence until they leave the window.
    // A known unexplained difference still fails: only the bar is untrusted, not the comparisons.
    const untrusted = (detail: string): Check => (unexplained > 0
      ? { state: 'fail', detail: `${unexplained} unexplained differences; the write bar is not judged: ${detail.replace(/^no evidence: /, '')}` }
      : { state: 'missing', detail });
    if (bar.unmarked_in_window > 0) {
      return untrusted(`no evidence: ${bar.unmarked_in_window} write-count line(s) in the ${bar.window_days}-day window came from an earlier gbrain write counter that could undercount, so the write bar cannot be trusted yet; restart every gbrain process on this brain onto this version, and the check opens once those lines are older than the window`);
    }
    // A process of that earlier build that writes only in the warm transaction leaves no line at all, but the writer evidence still sees it write.
    const oldWriter = r.peek<string | null>('eligibility.old_counter_last_seen');
    // last_seen refreshes at most once per OBSERVATION_REFRESH_MS, so that writer may have written until that long after it.
    const oldAt = typeof oldWriter === 'string' ? Date.parse(oldWriter) + OBSERVATION_REFRESH_MS : Number.NaN;
    const firstAt = history.first_seen ? Date.parse(history.first_seen) : Number.NaN;
    const windowStart = Date.parse(new Date(now.getTime() - (bar.window_days - 1) * 86_400_000).toISOString().slice(0, 10));
    if (Number.isFinite(oldAt) && oldAt >= windowStart && !(oldAt < firstAt)) {
      return untrusted(`no evidence: a gbrain process of an earlier build, whose write counter could undercount, was seen writing to this brain at ${oldWriter}${history.first_seen ? `, after or less than 10 minutes before this version's first write count (${history.first_seen})` : ', and no process of this version has counted a write yet'}, so the write bar cannot be trusted yet; restart every gbrain process on this brain onto this version, and the check opens once that time is older than the ${bar.window_days}-day window`);
    }
    // A session no process of this version claimed, or a coverage gap, names no build: its writes may be uncounted whenever they happened.
    // A session's last_seen refreshes at most once per OBSERVATION_REFRESH_MS, so it may have written until that long after; a gap's time is exact.
    const unclaimed = r.peek<string | null>('eligibility.unclaimed_writer_last_seen');
    const unclaimedAt = typeof unclaimed === 'string' ? Date.parse(unclaimed) + OBSERVATION_REFRESH_MS : Number.NaN;
    if (Number.isFinite(unclaimedAt) && unclaimedAt >= windowStart) {
      return untrusted(`no evidence: a writing session no process of this version claimed was seen at ${unclaimed}, so its writes may be missing from the write count; restart every gbrain process on this brain onto this version, and the check opens once that time is older than the ${bar.window_days}-day window`);
    }
    const gap = r.peek<string | null>('eligibility.coverage_gap_last_seen');
    const gapAt = typeof gap === 'string' ? Date.parse(gap) : Number.NaN;
    if (Number.isFinite(gapAt) && gapAt >= windowStart) {
      return untrusted(`no evidence: a writer trigger coverage gap was recorded at ${gap}, so writes may be missing from the write count; the check opens once that time is older than the ${bar.window_days}-day window`);
    }
    const how = describeWriteBar(bar);
    const fails: string[] = [];
    // An older or hand-written shadow state on an opt-in brain may sample writes; its comparisons then never count.
    const rate = r.peek<number>('write_comparisons.sample_rate');
    if (optInBrain && typeof rate === 'number' && rate < 1) fails.push(SAMPLED_WRITES_DETAIL);
    if (comparable < bar.bar) {
      fails.push(`${comparable} of ${bar.bar} compared writes`);
      fails.push(describeShortfall(history, bar, comparable, r.peek<string>('epoch_started_at'), {
        uncomparable: r.peek<number>('write_comparisons.uncomparable') ?? 0, capability_missing: r.peek<number>('write_comparisons.capability_missing') ?? 0 }, now));
    }
    if (unexplained > 0) fails.push(`${unexplained} unexplained differences`);
    return fails.length
      ? { state: 'fail', detail: `${fails.join('; ')} (${how})` }
      : { state: 'pass', detail: `${comparable} compared writes, at least ${bar.bar}, zero unexplained (${how})` };
  });
  // The coverage limit rides on every outcome. Only page and link writes are compared; every other write family is capability_missing.
  const byFamily = r.peek<Record<string, number>>('write_comparisons.capability_missing_by_family') ?? {};
  const named = Object.entries(byFamily).filter(([, n]) => num(n) && n > 0).map(([f, n]) => `${f} ${n}`);
  const limit = `${WRITE_COVERAGE_LIMIT}; ${WRITE_PGLITE_LIMIT}; ${WRITE_CLIENT_LIMIT}; every other write family is capability_missing${named.length ? ` (sampled so far: ${named.join(', ')})` : ''}; ${WRITE_SETTLE_LIMIT}; ${WRITE_COVERAGE_NAMED}`;
  return { ...out, detail: out.detail ? `${out.detail}; ${limit}` : limit, lines: uncoveredWriteLines(typeof byFamily === 'object' && byFamily !== null ? byFamily : {}) };
}

function fingerprintsAndAllocators(r: Reader): Check {
  return guarded(r, () => {
    const mismatches = r.count('fingerprints.mismatches');
    const probe = r.get<string>('fingerprints.probe.state', v => v === 'pass' || v === 'fail' || v === 'not_run');
    const allocators = r.b('allocators.verified');
    if (mismatches === undefined || probe === undefined || allocators === undefined) return { state: 'missing', detail: '' };
    if (probe === 'not_run') return { state: 'missing', detail: 'no evidence: fingerprints.probe.state is not_run' };
    const fails: string[] = [];
    if (probe === 'fail') fails.push('the fingerprint probe failed (collation or server semantics differ)');
    if (mismatches > 0) fails.push(`${mismatches} fingerprint mismatches`);
    if (!allocators) fails.push('allocator verification has not passed');
    if (fails.length) return { state: 'fail', detail: fails.join('; ') };
    // Zero mismatches over zero checked rows proves nothing, so criterion 7 never passes on it: a follower killed before
    // it wrote its counts, or an epoch whose fact writes were rechecked only table-level, shows zero checked rows.
    const tableLevel = r.peek<unknown>('fingerprints.relation_level_fact_writes');
    const checked = r.peek<unknown>('fingerprints.checked_rows');
    if (tableLevel !== undefined && !count(tableLevel)) return { state: 'missing', detail: 'no evidence: fingerprints.relation_level_fact_writes is not a count' };
    if (!(count(checked) && checked > 0)) {
      if (count(tableLevel) && tableLevel > 0) return { state: 'missing', detail: `no evidence: ${tableLevel} fact writes this epoch were rechecked table-level and no fact row was fingerprinted` };
      return { state: 'missing', detail: 'no evidence: zero fact rows were fingerprinted this epoch' };
    }
    return { state: 'pass', detail: 'zero fingerprint mismatches, probe passed, allocators verified' };
  });
}

/** Criterion 8: measured and reported, never gating for the opt-in swap (D23). */
function speed(r: Reader): Check {
  const pairs = r.n('bench.pairs');
  const noWorse = r.b('bench.rust_no_worse');
  const margin = r.b('bench.filtered_vector_margin_met');
  const losses = r.get<string[]>('bench.losses', v => Array.isArray(v));
  // Missing speed evidence never blocks; drop it from the missing list so the verdict does not count it.
  for (const p of ['bench.pairs', 'bench.rust_no_worse', 'bench.filtered_vector_margin_met', 'bench.losses']) {
    const i = r.missing.indexOf(p); if (i >= 0) r.missing.splice(i, 1);
  }
  if (pairs === undefined || noWorse === undefined) return { state: 'reported', detail: 'not measured yet (reported, not gating: D23)' };
  // A loss line that says "not measured" is a gap in the evidence, not a slowdown: say "slower" only when a measured loss exists.
  const onlyUnmeasured = !noWorse && !!losses?.length && losses.every(l => / not measured\b/.test(l));
  const parts = [`${pairs} paired samples`, noWorse ? 'Rust no worse on every class' : onlyUnmeasured ? 'Rust not shown to be no worse (rows not measured)' : 'Rust slower on at least one class'];
  if (margin !== undefined) parts.push(margin ? 'filtered vector margin met' : 'filtered vector margin not met');
  if (losses?.length) parts.push(`losses: ${losses.join(', ')}`);
  if (pairs < MIN_BENCH_PAIRS) parts.push(`under ${MIN_BENCH_PAIRS} pairs, inconclusive`);
  return { state: 'reported', detail: `${parts.join('; ')} (reported, not gating: D23)` };
}

/** Where the eval half can first pass: the FINAL file for the Nov 26 tag lands about two days after the tag. */
const EVAL_GATES_TIMING = 'it can first pass about Sat Nov 28 (the final eval file lands about 2 days after the Nov 26 tag), 3 days before Dec 1';

function drills(r: Reader): Check {
  return guarded(r, () => {
    const backup = r.b('drills.backup_restore_passed');
    const evals = r.b('drills.eval_gates_e1_e3');
    if (backup === undefined || evals === undefined) return { state: 'missing', detail: '' };
    const fails: string[] = [];
    const why = (reason: string | undefined): string => (reason && /^[a-z0-9_:., -]{1,200}$/i.test(reason) ? ` (${reason})` : '');
    const backupReason = r.optional('drills.backup_reason');
    const evalsReason = r.optional('drills.eval_gates_reason');
    if (!backup) fails.push(`no passed backup and restore drill on the shadow store${why(backupReason)}`);
    if (!evals) fails.push(`the release does not carry eval gates E1 to E3${why(evalsReason)}${evalsReason === 'eval_gates_missing' ? `; ${EVAL_GATES_TIMING}` : ''}`);
    return fails.length ? { state: 'fail', detail: fails.join('; ') } : { state: 'pass', detail: 'restore drill passed; E1 to E3 carried' };
  });
}

type Eligibility = Check & { reason?: SwapRefusalReason };

/** `note`: what criterion 11 adds about the destination (destination.ts `destinationNote`), or null for nothing. */
function eligibility(r: Reader, manyWritersOk = false, note: string | null = null): Eligibility {
  const team = r.b('eligibility.team_brain');
  if (team === true) return { state: 'fail', detail: 'a mounted team brain, not a personal brain', reason: 'team_brain' };
  const hosts = r.get<number | null>('eligibility.writer_hosts_7d', v => num(v));
  const unknown = r.count('eligibility.unknown_writer_paths');
  const preview = r.b('eligibility.preview_target');
  if (hosts === undefined || hosts === null || unknown === undefined) {
    return { state: 'missing', detail: 'no durable writer observations for the last 7 days', reason: 'writer_coverage_unknown' };
  }
  // Exactly one observed writer host: zero (or a non-count) is no writer evidence, never "one host".
  if (!Number.isInteger(hosts) || hosts < 1) return { state: 'missing', detail: `no writer host observed in the last 7 days (${hosts})`, reason: 'writer_coverage_unknown' };
  if (hosts > 1 && !manyWritersOk) return { state: 'fail', detail: `${hosts} writer hosts in the last 7 days${note ? `; ${note}` : ''}`, reason: 'multiple_writer_hosts' };
  if (unknown > 0) {
    const legacy = r.peek<number>('eligibility.legacy_write_writers');
    return { state: 'fail', detail: `${unknown} write path(s) with no observation${num(legacy) && legacy > 0 ? ` (${legacy} observed writer(s) of an older build that keeps no per-session write-sample record: no write_protocol 2)` : ''}`, reason: 'writer_coverage_unknown' };
  }
  if (team === undefined || preview === undefined) return { state: 'missing', detail: `no evidence: ${[team === undefined ? 'eligibility.team_brain' : '', preview === undefined ? 'eligibility.preview_target' : ''].filter(Boolean).join(', ')}` };
  if (!preview) return { state: 'fail', detail: 'the shadow host is not on a preview target' };
  if (hosts > 1) return { state: 'pass', detail: `${hosts} writer hosts, ${note ?? 'accepted: the destination is a served multi-user Rust brain'}; no unknown write path, a personal brain on a preview target` };
  return { state: 'pass', detail: 'one writer host, no unknown write path, a personal brain on a preview target' };
}

/** Follower not caught up: a state other than following (stopped, needs_reseed, ...), lag, a queue, or an invalid coverage watermark (S3 rule). */
function followerBehind(doc: ShadowStatus | null): boolean {
  const f = doc?.follower;
  if (!f) return false;
  return (typeof f.state === 'string' && f.state !== 'following') || (num(f.lag_ms) && f.lag_ms > 0) || (num(f.queue_depth) && f.queue_depth > 0) || f.coverage_watermark?.valid === false;
}

/**
 * The plan's own gap count (engine-swap/seed-gap-recheck.ts), which replaces the seed's number: `fresh` counted on the
 * primary now; `unknown` when that count failed, which is missing evidence, never the stale seed number.
 */
export type GapEvidence = { source: 'fresh'; total: number; summary: string; observed_at: string } | { source: 'unknown'; error: string };

/** Criterion 1 under the plan's gap count: a fail or a missing row, or null when the fresh count found no gap. */
function freshGapCheck(r: Reader, gaps: GapEvidence): Check | null {
  if (gaps.source === 'unknown') {
    if (!r.missing.includes('seed_gaps.fresh')) r.missing.push('seed_gaps.fresh');
    return { state: 'missing', detail: `no evidence: seed_gaps.fresh (the gap count on the primary failed: ${gaps.error})` };
  }
  return gaps.total > 0 ? { state: 'fail', detail: `${gaps.total} unseeded gap rows (counted on the primary at ${gaps.observed_at}: ${gaps.summary})` } : null;
}

export const CRITERIA: ReadonlyArray<{ n: number; name: string }> = [
  { n: 1, name: 'shadow duration, follower lag and clean reconciles' },
  { n: 2, name: 'read comparison coverage' },
  { n: 3, name: 'no rust_error or unexplained diverged' },
  { n: 4, name: 'search arms agree' },
  { n: 5, name: 'write comparisons' },
  { n: 6, name: 'no privacy_diverged' },
  { n: 7, name: 'fingerprints and allocators' },
  { n: 8, name: 'speed (reported, not gating: D23)' },
  { n: 9, name: 'no panics or child faults' },
  { n: 10, name: 'restore drill and eval gates' },
  { n: 11, name: 'eligibility' },
];

/**
 * Evaluates every criterion against the shadow status. `doc` null means no shadow runs for this brain: every gating
 * criterion is `missing` and the verdict is NOT READY (`no_shadow`). `policy` is the readiness policy in force for this
 * brain (the swap plan resolves it); without one, criterion 1 needs the design's default and no override applies. `opts`
 * carries the destination evidence for criterion 11 only; without it, or with the multi-user switch off, the result is
 * what it was before it existed. Its `optInBrain` makes criterion 5 fail a shadow that samples writes (SAMPLED_WRITES_DETAIL).
 */
export function evaluateReadiness(doc: ShadowStatus | null, now: Date = new Date(), policy?: PolicyInForce, gaps?: GapEvidence, opts?: ReadinessOptions): ReadinessVerdict {
  const inForce = policy ?? policyInForce({ ...READINESS_POLICY, overrides: [] }, null, now, { managed: true });
  const r = new Reader(doc);
  // Writers on many hosts stop refusing only for a served multi-user Rust destination with the switch on (destination.ts).
  const elig = eligibility(r, destinationAllowsManyWriters(opts), destinationNote(opts));
  const checks: Check[] = [
    shadowDuration(r, now, effectiveShadowMin(inForce.policy, now)),
    readCoverage(r),
    zeroCounts(r, [['reads.rust_error_unresolved_7d', 'unresolved rust_error'], ['reads.diverged_unexplained_7d', 'unexplained diverged']]),
    searchArms(r),
    writeComparisons(r, now, inForce.policy, opts?.optInBrain === true),
    zeroCounts(r, [['privacy_diverged', 'privacy_diverged']]),
    fingerprintsAndAllocators(r),
    speed(r),
    zeroCounts(r, [['child.panics', 'panics'], ['child.faults', 'child faults']]),
    drills(r),
    elig,
  ];
  // A seeded gap is unfinished evidence: never ready while rows are unseeded (S3 rule).
  const gap = r.count('seed.unseeded_gap_rows_total');
  if (checks[0]!.state === 'pass') {
    if (gap === undefined) checks[0] = missingCheck(['seed.unseeded_gap_rows_total']);
    else if (gaps) checks[0] = freshGapCheck(r, gaps) ?? checks[0]!;
    else if (gap > 0) checks[0] = { state: 'fail', detail: `${gap} unseeded gap rows` };
  }
  // Caught-up following can never be waived: a lagging follower fails criterion 1 whatever its p99 says (S3 rule).
  if (checks[0]!.state === 'pass' && followerBehind(doc)) {
    const f = doc!.follower!;
    // The reason an invalid watermark names, and the last seal's: a brain served only by short writing sessions shows
    // why it stays invalid (the close did not seal, for example writes_since_verified) instead of only "invalid".
    const code = (v: unknown): string | null => (typeof v === 'string' && /^[a-z0-9_:.-]{1,80}$/i.test(v) ? v : null);
    const why = f.coverage_watermark?.valid === false ? code(f.coverage_watermark?.invalidated_reason) : null;
    const seal = f.coverage_watermark?.valid === false && code(f.seal?.outcome) ? `; last seal ${code(f.seal!.outcome)}${code(f.seal!.reason) ? ` (${code(f.seal!.reason)})` : ''}` : '';
    const state = code(f.state);
    checks[0] = { state: 'fail', detail: `the follower is ${state === 'following' || state === 'behind' || state === 'invalid' ? 'behind' : `not following (state ${state ?? 'unknown'})`}: lag ${f.lag_ms ?? 0} ms, queue ${f.queue_depth ?? 0}, coverage watermark ${f.coverage_watermark?.valid === false ? `invalid${why ? ` (${why})` : ''}` : 'valid'}${seal}` };
  }
  checks[0] = { ...checks[0]!, lines: [shadowMinLine(inForce, now)] };
  const criteria = CRITERIA.map((c, i) => ({ ...c, state: checks[i]!.state, detail: checks[i]!.detail, gating: c.n !== 8, ...(checks[i]!.lines ? { lines: checks[i]!.lines } : {}) }));
  const ready = criteria.every(c => !c.gating || c.state === 'pass');
  let reason: SwapRefusalReason | null = null;
  if (!ready) {
    if (doc === null) reason = 'no_shadow';
    else if (elig.reason) reason = elig.reason;
    else if (doc?.fingerprints?.probe?.state === 'fail') reason = 'fingerprint_semantics_differ';
    else if (followerBehind(doc)) reason = 'follower_behind';
    else reason = 'not_ready';
  }
  return { verdict: ready ? 'READY' : 'NOT READY', reason, criteria, missing_fields: [...r.missing] };
}
