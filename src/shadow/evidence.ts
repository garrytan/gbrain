/**
 * The shadow evidence the swap readiness check reads (plan a1; src/core/engine-swap/readiness.ts `ShadowStatus`):
 * `reads`, `search.trigram_exact_disagreements`, `search.keyword_title` and `child`, folded from the ledger, the usage
 * files and the fault history of the CURRENT evidence epoch (evidence-epoch.ts). Rows of another epoch, or of none,
 * count for nothing, so a new Rust build starts every count over.
 *
 * Missing evidence is absent, never zero: no epoch manifest, an unreadable or corrupt ledger or usage file (a torn LAST
 * line is skipped), no operation class used, or a search arm with no comparisons leaves that field out, and readiness
 * reads an absent field as NOT READY. The same holds for `privacy_diverged` (no comparison yet, or a privacy check in the
 * last 7 days that could not be settled) and for `search.vector_recall_at_10` / `search.primary_recall_at_10` (fewer than
 * `RECALL_MIN_SAMPLES` scored samples in the epoch; recall.ts).
 *
 * Counting rules (the lane owner's rulings):
 *   - successful = a `match` or a `collation_order` (explained: same rows in the C byte order Rust follows); stale,
 *     inconclusive, order_diff, errors and dropped attempts are not coverage.
 *   - every operation class used in the epoch is listed, with 0 successes when none compared; each needs
 *     `MIN_SUCCESSFUL_PER_OP` (an engineering default, printed with the status); readiness keeps the 10,000 total.
 *   - every rust_error (error, timeout, addon_unavailable) in the epoch's last 7 days is unresolved; only a new epoch clears it.
 *   - until the stable rerun exists, every inconclusive mismatch on an exactness comparison (exactness.ts) counts as
 *     unexplained, as does a `diff` (which will mean "diverged after rerun"); stale does not.
 *   - a mismatch while a relation was dirty (`stale`, reason `relation_dirty`) is not compared at all: not a match, not
 *     unexplained, it never makes a search arm's field present, and on a read under excludePrivate it leaves the privacy question open.
 *   - child.panics = `rust_internal_error` faults plus SIGABRT child exits; child.faults = child_exit + spawn_failed.
 */
import { effectiveShadowMin, policyInForce, READINESS_POLICY } from '../core/engine-swap/policy.ts';
import type { ShadowOutcome } from './classify.ts';
import { readEpoch, type EpochBuild, type EpochManifest } from './evidence-epoch.ts';
import { exactnessArm, RANKED_PRIVATE_EXCEPTION, SHADOW_KEYWORD_RANKER } from './exactness.ts';
import { readEvidenceIntegrity, type EvidenceIntegrity } from './evidence-integrity.ts';
import { eachLedgerDay, firstLedgerDay, readAllFaults, type ShadowFault, type ShadowLedgerRow } from './ledger.ts';
import { readEpochRecall, RECALL_MIN_SAMPLES } from './recall.ts';
import { zeroUsage, type OpUsage } from './mirror.ts';
import { readEpochUsage } from './usage.ts';

/** Successful comparisons each operation class used in the epoch needs. An engineering default, not a measured bound. */
export const MIN_SUCCESSFUL_PER_OP = 100;
/** Criterion 1's default duration (policy.ts READINESS_POLICY.shadow_min); callers pass the duration their policy gives. */
export const DEFAULT_READINESS_DAYS = 14;
export const RUST_ERROR_RULE = 'every rust_error (error, timeout, addon_unavailable) in the last 7 days of the epoch counts as unresolved; only a new epoch clears it';
export const PANICS_LABEL = 'panics or internal errors (conservative)';

const DAY_MS = 86_400_000;

export interface EvidenceStatus {
  reads?: {
    ops: Array<{ op: string; successful: number; minimum: number }>;
    capability_missing_7d: number;
    /** The capability_missing rows of the last 7 days by reason: the capability, or `<capability>:<refusal>` for a served member's named refusal. Never dropped silently. */
    uncomparable_by_reason: Record<string, number>;
    rust_error_unresolved_7d: number;
    diverged_unexplained_7d: number;
  };
  search?: {
    trigram_exact_disagreements?: number;
    keyword_title?: { ranker: typeof SHADOW_KEYWORD_RANKER; exact_disagreements: number };
    vector_recall_at_10?: number;
    primary_recall_at_10?: number;
  };
  privacy_diverged?: number;
  /** `privacy_pauses`: the epoch's privacy pause records (`privacyPauses`), present only when there are any. */
  child?: { panics: number; faults: number; privacy_pauses?: number };
  /** The epoch and the rules the counts follow; printed by the status and the report. Absent without an epoch. */
  evidence?: {
    epoch_id: string;
    epoch_started_at: string;
    readiness_days: number;
    earliest_ready_at: string;
    /** Set with a date shorter than the 14-day default when it does not apply to every brain (EvidenceOptions.readinessNote). */
    readiness_note?: string;
    /** The expiry of a shortened date's override (EvidenceOptions.readinessUntil); set only with that date. The text never
     * rounds the time up to it, since the brain is not ready then. */
    readiness_until?: string;
    min_successful_per_op: number;
    rust_error_rule: string;
    panics_label: string;
    /** The build that opened the epoch (commit, version, addon target); absent when the epoch predates the field: unknown, never guessed. */
    build?: EpochBuild;
    /** Comparisons per operation class explained as `collation_order` (exactness.ts), in the epoch; they also count as successful. */
    collation_order: Record<string, number>;
    /** `<op> <successful>/<minimum>` for each class under the minimum. */
    ops_lacking_samples: string[];
    /** Calls per operation class in the epoch, including those never compared. */
    usage: Record<string, OpUsage>;
    /** Vector recall samples scored in the epoch (the fields need `RECALL_MIN_SAMPLES`), and Rust's mean overlap with the primary's top ten (agreement, not recall). */
    recall_samples: number;
    /** The score files cannot be read whole, or hold a record that is not a recall record: the recall fields stay absent. */
    recall_unavailable: boolean;
    vector_overlap_with_primary?: number;
    /** What counts into `diverged_unexplained_7d`, with the one exception (exactness.ts); printed with the count. */
    unexplained_rule: string;
    /** Accepted ranked-search diffs (every extra Rust row passed the per-row privacy check), per member: reported, not counted as unexplained. */
    ranking_differences: Record<string, number>;
    /** Samples whose privacy check could not be settled in the last 7 days; any of them leaves `privacy_diverged` absent. */
    privacy_checks_unsettled_7d: number;
    /** Set when ledger rows of the epoch may be lost (evidence-integrity.ts): `reads`, `search` and `privacy_diverged` are then
     * left out, and readiness reads criteria 2 to 6 as missing. `durable`: a record says so, and it stays until a reseed. */
    evidence_missing?: { reason: string; durable: boolean };
  };
}

export interface EvidenceOptions {
  dir: string;
  now?: Date;
  /** The epoch manifest; default read from `<dir>/evidence/epoch.json`. */
  epoch?: EpochManifest | null;
  /** Days of shadowing criterion 1 needs; default 14. */
  readinessDays?: number;
  /** When those days stop applying (a dated override): days that end at or after it give the 14-day default instead. */
  readinessUntil?: string;
  /** Printed with a date that uses fewer than the 14-day default (`evidence.readiness_note`): the override's scope when the
   * mode `start` recorded is managed storage, which the override does not cover. */
  readinessNote?: string;
}

/** The label of a shortened earliest READY date when `start` recorded managed storage: the override is scoped to
 * brains without managed mode (policy.ts `policyInForce`), and the swap refuses a managed brain. */
export const MANAGED_READINESS_NOTE = 'applies only to brains without managed mode';

/**
 * Criterion 1's minimum for the earliest READY date in `status` and the saved report: the one the swap plan applies
 * (policy.ts `policyInForce`), so the date and the plan agree. The plan reads the storage mode live and refuses a
 * managed brain before criterion 1, so this is the minimum an unmanaged brain gets, whatever mode `start` recorded.
 * While an override is in force its days carry its expiry: days that end at or after it give 14 instead. When `start`
 * recorded managed storage (`recordedManaged` true), a shortened date carries MANAGED_READINESS_NOTE.
 */
export function swapReadinessMinimum(now: Date, recordedManaged?: boolean | null): Pick<EvidenceOptions, 'readinessDays' | 'readinessUntil' | 'readinessNote'> {
  const inForce = policyInForce(READINESS_POLICY, null, now, { managed: false });
  const min = effectiveShadowMin(inForce.policy, now);
  const until = inForce.override?.applies && !min.expired ? inForce.override.expires : undefined;
  return {
    readinessDays: min.required ? min.days : 0, ...(until ? { readinessUntil: until } : {}),
    ...(recordedManaged === true ? { readinessNote: MANAGED_READINESS_NOTE } : {}),
  };
}

/** The outcomes that settle the privacy question of a private read: a completed comparison with an outcome (`stale` is the lagged mismatch; a `stale` row with reason `relation_dirty` is not compared and settles nothing; `diff` is the plain one and `order_diff` the reordered one). Each is booked for a private read only when its privacy check judged every extra Rust row: child.ts `judge` turns an incomplete one into `inconclusive`, reason `privacy_check_incomplete`, and a rerun that still differs with an incomplete check closes `skipped:privacy_check_incomplete`, never `differed`. Any non-clean privacy verdict is `inconclusive` or `privacy_diverged` before it can be written. Not `inconclusive`, `capability_missing`, `error`, `timeout`, `addon_unavailable`. */
export const PRIVACY_SETTLING_OUTCOMES = ['match', 'order_diff', 'collation_order', 'diff', 'privacy_diverged', 'stale'] as const satisfies readonly ShadowOutcome[];

const COMPARED = new Set(['match', 'order_diff', 'diff', 'stale', 'inconclusive', 'collation_order']);
const RUST_ERRORS = new Set(['error', 'timeout', 'addon_unavailable']);

interface ReadFold {
  matches: Map<string, number>;
  collation: Map<string, number>;
  ops: Set<string>;
  capability_missing_7d: number;
  uncomparable_by_reason: Record<string, number>;
  rust_error_unresolved_7d: number;
  diverged_unexplained_7d: number;
  compared: number;
  /** Accepted ranked-search diffs per member (the exception), never dropped silently. */
  ranking_differences: Record<string, number>;
  privacy_rows: number;
  privacy_unsettled_7d: number;
  arms: { trigram: { compared: number; bad: number }; keyword_title: { compared: number; bad: number } };
}

/** Folds the epoch's ledger rows one file at a time; null when a ledger file cannot be read whole, `tail_cut` when one ends in a cut-off line. */
function foldLedger(dir: string, epoch: EpochManifest, now: number): ReadFold | null | 'tail_cut' {
  const fold: ReadFold = {
    matches: new Map(), collation: new Map(), ops: new Set(), capability_missing_7d: 0, uncomparable_by_reason: {}, rust_error_unresolved_7d: 0, diverged_unexplained_7d: 0,
    compared: 0, ranking_differences: {}, privacy_rows: 0, privacy_unsettled_7d: 0, arms: { trigram: { compared: 0, bad: 0 }, keyword_title: { compared: 0, bad: 0 } },
  };
  const pending = new Map<string, ShadowLedgerRow>();
  const closed = new Set<string>();
  const count = (r: ShadowLedgerRow): void => {
    fold.ops.add(r.op);
    const t = Date.parse(r.ts);
    const recent = !(t < now - 7 * DAY_MS); // an unreadable time counts as recent: fail closed
    const arm = exactnessArm(r.op);
    // A completion row whose first privacy question was never answered (child.ts `rerunOne`) settles nothing, whatever the rerun showed.
    const privacyOpen = r.privacy_open === true;
    const rerunDone = !privacyOpen && (r.rerun === 'matched' || r.rerun === 'differed');
    // A ranked vector search counts only for a read under excludePrivate, and not when every extra row passed the check (the one exception).
    const accepted = arm === 'private_ranked' && r.outcome === 'diff' && r.reason === 'extra_rows_cleared';
    const diffCounts = arm !== 'private_ranked' || (r.private_read === true && !accepted);
    const unexplained = arm !== null && ((r.outcome === 'diff' && diffCounts) || (r.outcome === 'inconclusive' && r.rerun !== 'matched'));
    const leak = r.outcome === 'privacy_diverged'; // a row the caller may not read is never explained: criterion 3 fails with criterion 6
    if (accepted) fold.ranking_differences[r.op] = (fold.ranking_differences[r.op] ?? 0) + 1;
    // A mismatch while a relation was dirty (stale, reason relation_dirty) is not a comparison: the store was known to differ.
    const knownStale = r.outcome === 'stale' && r.reason === 'relation_dirty';
    const compared = COMPARED.has(r.outcome) && !knownStale;
    if (compared) fold.compared++;
    if (r.outcome === 'privacy_diverged') fold.privacy_rows++;
    // The privacy question of a read made under excludePrivate is open by default, and only an ALLOWLIST settles it: a row of such a read settles it when a rerun completed
    // (matched or differed), or when its outcome is one that completed a comparison (PRIVACY_SETTLING_OUTCOMES) and no rerun is pending or skipped. Everything else is open,
    // whatever reason it carries or lacks, including an outcome nobody has written yet. A reason alone also opens it (older rows without the private-read marker).
    // A relation_dirty row is not compared (above), so it settles no privacy question either: the store was known to differ, and a privacy check can say clean without identifying every row.
    const settled = !privacyOpen && (rerunDone || (!knownStale && (PRIVACY_SETTLING_OUTCOMES as readonly string[]).includes(r.outcome) && r.rerun !== 'pending' && !r.rerun?.startsWith('skipped:')));
    const open = (r.private_read === true || privacyOpen) && !settled;
    if (recent && !rerunDone && (open || (r.outcome === 'inconclusive' && (r.reason?.startsWith('privacy_check_') || r.rerun?.startsWith('skipped:privacy_check_'))))) fold.privacy_unsettled_7d++;
    if (r.outcome === 'match' || r.outcome === 'collation_order') fold.matches.set(r.op, (fold.matches.get(r.op) ?? 0) + 1);
    if (r.outcome === 'collation_order') fold.collation.set(r.op, (fold.collation.get(r.op) ?? 0) + 1);
    if (recent && r.outcome === 'capability_missing') {
      fold.capability_missing_7d++;
      const why = typeof r.reason === 'string' && r.reason ? r.reason : 'unknown';
      fold.uncomparable_by_reason[why] = (fold.uncomparable_by_reason[why] ?? 0) + 1;
    }
    if (recent && RUST_ERRORS.has(r.outcome)) fold.rust_error_unresolved_7d++;
    if (recent && (unexplained || leak)) fold.diverged_unexplained_7d++;
    // A stale row (behind or dirty) says the store differed when it was read: it is no evidence for or against a search arm.
    if ((arm === 'trigram' || arm === 'keyword_title') && compared && r.outcome !== 'stale') {
      fold.arms[arm].compared++;
      if (unexplained) fold.arms[arm].bad++;
    }
  };
  const state = eachLedgerDay(dir, firstLedgerDay(epoch.started_at), (rows) => {
    for (const r of rows) {
      if (r?.epoch_id !== epoch.epoch_id || typeof r.op !== 'string') continue;
      // An unresolved row (`rerun: 'pending'`) is written before its rerun starts and is replaced by the completion row with the
      // same sample id; one that never gets a completion (a crash, a restart) is counted as it stands: unexplained.
      const sid = typeof r.sid === 'string' ? r.sid : null;
      if (sid && r.rerun === 'pending') { if (!closed.has(sid)) pending.set(sid, r); continue; }
      if (sid) { closed.add(sid); pending.delete(sid); }
      count(r);
    }
  });
  if (state === 'unreadable') return null;
  if (state === 'tail_cut') return 'tail_cut';
  for (const r of pending.values()) count(r);
  return fold;
}

/** Child health from the whole fault history, in the epoch. A fault with no epoch tag counts when it is not older than the epoch. */
function foldChild(dir: string, epoch: EpochManifest): { panics: number; faults: number; privacy_pauses: number } | null {
  const faults = readAllFaults(dir);
  if (faults === null) return null;
  const started = Date.parse(epoch.started_at);
  let panics = 0;
  let count = 0;
  for (const f of faults) {
    if (!(f?.epoch_id !== undefined ? f.epoch_id === epoch.epoch_id : Date.parse(f?.ts) >= started)) continue;
    if (f.kind === 'rust_internal_error') panics++;
    else if (f.kind === 'child_exit') { count++; if (/signal=SIGABRT|code=134\b/.test(f.detail ?? '')) panics++; }
    else if (f.kind === 'spawn_failed') count++;
  }
  return { panics, faults: count, privacy_pauses: privacyPauses(faults, epoch.epoch_id) };
}

/** The privacy pauses of an epoch. Both pause records count: the child's own (`op=...`, one per child session) and the serving
 * process's (`privacy_diverged: ...`, supervisor.ts, tagged by the manifest unless the child did not serve the read). Either alone
 * turns the epoch NOT READY; one pause writes both, so the count is the larger tally. The swap plan's evidence token reads the same
 * (status-document.ts `readConfiguredEpochId`), so a pause that lands after the plan read its status refuses. */
export function privacyPauses(faults: readonly ShadowFault[], epochId: string): number {
  let own = 0;
  let serving = 0;
  for (const f of faults) if (f.kind === 'privacy_pause' && f.epoch_id === epochId) { if (/^op=/.test(f.detail ?? '')) own++; else serving++; }
  return Math.max(own, serving);
}

/** The `reads`, `search` and `child` fields of the status document, plus the `evidence` block the status prints. */
export function buildEvidenceStatus(o: EvidenceOptions): EvidenceStatus {
  const now = (o.now ?? new Date()).getTime();
  const epoch = o.epoch === undefined ? readEpoch(o.dir) : o.epoch;
  if (!epoch) return {};
  const out: EvidenceStatus = {};
  // The integrity records are read before and after the fold: a loss that lands while the ledger is read still makes this status missing.
  const before = readEvidenceIntegrity(o.dir, epoch.epoch_id);
  const usageLines = readEpochUsage(o.dir, epoch.epoch_id);
  const folded = usageLines === null ? null : foldLedger(o.dir, epoch, now);
  const after = readEvidenceIntegrity(o.dir, epoch.epoch_id);
  // A ledger that cannot be read whole (the usage file read) is named too: the swap plan's re-check reads the same (status-document.ts).
  const missing = evidenceMissing(before, after, folded === 'tail_cut' ? 'ledger_tail_cut' : usageLines !== null && folded === null ? 'ledger_unreadable' : null);
  const fold = folded === 'tail_cut' ? null : folded; // with rows lost, the fold's counts are shown but count toward no criterion
  const usage: Record<string, OpUsage> = {};
  for (const line of usageLines ?? []) {
    for (const [op, u] of Object.entries(line.ops)) {
      const into = (usage[op] ??= zeroUsage());
      for (const key of Object.keys(into) as Array<keyof OpUsage>) into[key] += Number(u?.[key]) || 0;
    }
  }
  let lacking: string[] = [];
  const collation: Record<string, number> = fold ? Object.fromEntries([...fold.collation].sort(([a], [b]) => (a < b ? -1 : 1))) : {};
  if (fold && !missing) {
    const ops = [...new Set([...Object.keys(usage), ...fold.ops])].sort().map((op) => ({ op, successful: fold.matches.get(op) ?? 0, minimum: MIN_SUCCESSFUL_PER_OP }));
    lacking = ops.filter((r) => r.successful < r.minimum).map((r) => `${r.op} ${r.successful}/${r.minimum}`);
    if (ops.length > 0) {
      out.reads = {
        ops, capability_missing_7d: fold.capability_missing_7d,
        uncomparable_by_reason: Object.fromEntries(Object.entries(fold.uncomparable_by_reason).sort(([a], [b]) => (a < b ? -1 : 1))),
        rust_error_unresolved_7d: fold.rust_error_unresolved_7d,
        diverged_unexplained_7d: fold.diverged_unexplained_7d,
      };
    }
    if (fold.compared + fold.privacy_rows > 0 && fold.privacy_unsettled_7d === 0) out.privacy_diverged = fold.privacy_rows;
    const search: NonNullable<EvidenceStatus['search']> = {};
    if (fold.arms.trigram.compared > 0) search.trigram_exact_disagreements = fold.arms.trigram.bad;
    if (fold.arms.keyword_title.compared > 0) search.keyword_title = { ranker: SHADOW_KEYWORD_RANKER, exact_disagreements: fold.arms.keyword_title.bad };
    if (Object.keys(search).length > 0) out.search = search;
  }
  const child = foldChild(o.dir, epoch);
  if (child) {
    out.child = { panics: child.panics, faults: child.faults, ...(child.privacy_pauses > 0 ? { privacy_pauses: child.privacy_pauses } : {}) };
    if (out.privacy_diverged !== undefined) out.privacy_diverged = Math.max(out.privacy_diverged, child.privacy_pauses);
  }
  const recall = readEpochRecall(o.dir, epoch.epoch_id);
  const mean = (pick: (l: { vector: number; primary: number; overlap: number }) => number): number => recall!.reduce((n, l) => n + pick(l), 0) / recall!.length;
  if (recall && recall.length >= RECALL_MIN_SAMPLES && !missing) out.search = { ...out.search, vector_recall_at_10: mean((l) => l.vector), primary_recall_at_10: mean((l) => l.primary) };
  const started = Date.parse(epoch.started_at);
  const asked = o.readinessDays ?? DEFAULT_READINESS_DAYS;
  const until = o.readinessUntil === undefined ? null : Date.parse(o.readinessUntil);
  const days = until !== null && (!Number.isFinite(until) || started + asked * DAY_MS >= until) ? DEFAULT_READINESS_DAYS : asked;
  out.evidence = {
    epoch_id: epoch.epoch_id, epoch_started_at: epoch.started_at, readiness_days: days,
    earliest_ready_at: new Date(started + days * DAY_MS).toISOString(),
    ...(o.readinessNote && days < DEFAULT_READINESS_DAYS ? { readiness_note: o.readinessNote } : {}),
    ...(until !== null && days < DEFAULT_READINESS_DAYS ? { readiness_until: new Date(until!).toISOString() } : {}), min_successful_per_op: MIN_SUCCESSFUL_PER_OP,
    rust_error_rule: RUST_ERROR_RULE, panics_label: PANICS_LABEL, ops_lacking_samples: lacking, usage, collation_order: collation,
    ...(epoch.build ? { build: epoch.build } : {}),
    recall_samples: recall?.length ?? 0, recall_unavailable: recall === null, ...(recall?.length ? { vector_overlap_with_primary: mean((l) => l.overlap) } : {}),
    privacy_checks_unsettled_7d: fold?.privacy_unsettled_7d ?? 0,
    unexplained_rule: RANKED_PRIVATE_EXCEPTION, ranking_differences: fold?.ranking_differences ?? {},
    ...(missing ? { evidence_missing: missing } : {}),
  };
  return out;
}

/**
 * Why the epoch's read evidence is not whole, or null: a loss record, an unreadable record or an interrupted writer
 * (evidence-integrity.ts; `durable`: it stays until a reseed opens a new epoch), or a ledger file that ends in a cut-off
 * line (`ledger_tail_cut`; a writer mid-append clears on the next read, one that died mid-write does not), or a ledger file
 * or folder that cannot be read (`ledger_unreadable`: not a plain file, a garbled line, a folder that cannot be listed).
 */
function evidenceMissing(before: EvidenceIntegrity, after: EvidenceIntegrity, ledger: 'ledger_tail_cut' | 'ledger_unreadable' | null): { reason: string; durable: boolean } | null {
  if (!before.intact) return { reason: before.reason, durable: true };
  if (!after.intact) return { reason: after.reason, durable: true };
  return ledger ? { reason: ledger, durable: false } : null;
}

/** The status and report lines for the evidence: the epoch and earliest READY date, each count, and the rules behind them. */
export function renderEvidenceStatus(s: EvidenceStatus): string[] {
  const e = s.evidence;
  if (!e) return ['  evidence epoch: none yet (the shadow child opens one when it starts on a seeded store); read, search and child evidence are missing'];
  // The text rounds the time up to the next whole minute, so no reader runs the plan before the days end; the JSON keeps it
  // exact. When rounding up reaches the override's expiry, the brain is not ready at the rounded time, so the text prints
  // the exact time to the millisecond instead (HH:MM:SS.mmm; days that end at or after the expiry already give the 14-day
  // date). Rounding up to the second could reach the expiry too (07:59:59.999 to 08:00:00), so no rounding is used there.
  const exact = Date.parse(e.earliest_ready_at);
  const rounded = Math.ceil(exact / 60_000) * 60_000;
  const until = e.readiness_until === undefined ? null : Date.parse(e.readiness_until);
  const keepSeconds = until !== null && rounded >= until;
  const ready = new Date(keepSeconds ? exact : rounded).toISOString();
  const note = e.readiness_note ? `; ${e.readiness_note}` : '';
  // In that last minute the window is short, so the text names when the override ends too.
  const end = keepSeconds ? new Date(until!).toISOString() : '';
  const ends = keepSeconds ? `; the ${e.readiness_days}-day override ends ${end.slice(0, 10)} ${end.slice(11, 23)} UTC, then 14 days apply` : '';
  const lines = e.evidence_missing ? [`  evidence missing (${e.evidence_missing.reason}): ledger rows of this epoch may be lost, so reads, search and privacy read as no evidence; ${e.evidence_missing.durable ? 'a reseed starts a new epoch' : 'read the status again (a writer may be mid-append); if it stays, a reseed starts a new epoch'}`] : [];
  lines.push(`  evidence epoch ${e.epoch_id}: started ${e.epoch_started_at}; earliest READY ${ready.slice(0, 10)} ${ready.slice(11, keepSeconds ? 23 : 16)} UTC (${e.readiness_days} days after the start, if every other criterion passes${ends}${note})`);
  const b = e.build;
  lines.push(b ? `  build: commit ${b.gbrain_commit ?? 'unknown (unstamped build)'}, gbrain ${b.gbrain_version}, addon target ${b.addon_target ?? 'unknown'}` : '  build: not recorded (the epoch began before the build fields; consumers treat it as unknown)');
  if (!s.reads) lines.push('  reads: no evidence (no operation class used yet, or the ledger or usage files cannot be read)');
  else {
    lines.push(`  reads: ${s.reads.ops.reduce((n, r) => n + r.successful, 0)} successful over ${s.reads.ops.length} operation classes; each class needs ${e.min_successful_per_op} successful comparisons (an engineering default)`);
    for (const l of e.ops_lacking_samples) {
      const u = e.usage[l.split(' ')[0]!];
      lines.push(`    lacking samples: ${l}${u ? ` (offered ${u.offered}, sampled out ${u.sampled_out}, shed ${u.shed}, in transaction ${u.skipped_in_transaction}, unmirrorable ${u.unmirrorable})` : ''}`);
    }
    lines.push(`  unresolved rust_error in the last 7 days: ${s.reads.rust_error_unresolved_7d} (${e.rust_error_rule})`);
    lines.push(`  unexplained diverged in the last 7 days: ${s.reads.diverged_unexplained_7d}; capability_missing in the last 7 days: ${s.reads.capability_missing_7d}`);
    const why = Object.entries(s.reads.uncomparable_by_reason ?? {}).map(([k, n]) => `${k} ${n}`);
    if (why.length) lines.push(`    capability_missing by reason: ${why.join(', ')}`);
    lines.push(`    rule: ${e.unexplained_rule}`);
    const ranked = Object.entries(e.ranking_differences).map(([op, n]) => `${op} ${n}`);
    lines.push(`  ranking differences accepted under that exception (reported, not unexplained): ${ranked.length ? ranked.join(', ') : 'none'}`);
  }
  lines.push(s.privacy_diverged === undefined
    ? `  privacy: no evidence (nothing compared yet, or ${e.privacy_checks_unsettled_7d} privacy check(s) in the last 7 days could not be settled)`
    : `  privacy: ${s.privacy_diverged} divergence(s) (a Rust row the caller may not read, judged by the primary's read policy)`);
  const recall = (v: number | undefined): string => (v === undefined ? 'no evidence' : v.toFixed(3));
  lines.push(e.recall_unavailable ? '  vector recall@10: unavailable (a score file cannot be read whole, or holds a record that is not a recall record)' : `  vector recall@10 (exact reference on the primary): Rust ${recall(s.search?.vector_recall_at_10)}, primary ${recall(s.search?.primary_recall_at_10)}; ${e.recall_samples} scored sample(s) (needs ${RECALL_MIN_SAMPLES})${e.vector_overlap_with_primary === undefined ? '' : `; Rust's overlap with the primary ${e.vector_overlap_with_primary.toFixed(3)}`}`);
  const collation = Object.entries(e.collation_order).map(([op, n]) => `${op} ${n}`);
  if (collation.length) lines.push(`  collation_order (explained and counted as successful: same rows, in the C byte order Rust follows; ICU and glibc hosts sort differently): ${collation.join(', ')}`);
  const arm = (name: string, v: number | undefined): string => `${name} ${v ?? 'no comparisons'}`;
  lines.push(`  search disagreements: ${arm('trigram', s.search?.trigram_exact_disagreements)}; ${arm(`keyword/title (${SHADOW_KEYWORD_RANKER})`, s.search?.keyword_title?.exact_disagreements)}`);
  lines.push(s.child ? `  child: ${e.panics_label} ${s.child.panics}; faults (exits, failed spawns) ${s.child.faults}` : '  child: no fault evidence (the fault history cannot be read)');
  return lines;
}
