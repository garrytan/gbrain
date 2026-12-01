/**
 * The shadow status document: the one object `gbrain engine shadow status --json` prints and the engine swap reads
 * (src/core/engine-swap/readiness.ts `ShadowStatus` names the fields the swap uses; every other field is ignored).
 * One builder, so the swap never reads a second format.
 */
import { existsSync } from 'node:fs';
import type { BrainEngine } from '../core/engine.ts';
import type { EngineConfig } from '../core/types.ts';
import { buildDrillStatus } from './drill-status.ts';
import { buildBenchStatus } from './bench.ts';
import { buildEligibilityStatus } from './eligibility.ts';
import { buildEvidenceStatus, privacyPauses, swapReadinessMinimum, type EvidenceStatus } from './evidence.ts';
import { readEpoch, readEpochState } from './evidence-epoch.ts';
import { readEvidenceIntegrity } from './evidence-integrity.ts';
import { buildFollowStatus } from './follow-status.ts';
import { eachLedgerDay, firstLedgerDay, readAllFaults, readFaults, readShadowSummary } from './ledger.ts';
import { storageReport, type StorageReport } from './managed-gate.ts';
import { readSeedRecord, seedRecordPath, type SeedRecord } from './seed.ts';
import { seedPartialView, type SeedPartialView } from './seed-progress.ts';
import { readShadowState, shadowBrainKey, shadowDirFor, shadowStatePath } from './state.ts';

export type ShadowStatusDocument = Awaited<ReturnType<typeof shadowStatusDocument>>;

/**
 * Builds the status document for one shadow directory from the files the shadow writes. `engine` is the primary the
 * caller already holds open (the swap): only then does the document carry eligibility's writer fields, from one
 * read-only SELECT. Without it, or when that SELECT fails, they are left out and readiness reads them as missing.
 */
export async function shadowStatusDocument(brain: { key: string; dir: string }, now: Date = new Date(), engine?: BrainEngine) {
  const state = readShadowState(brain.dir);
  const summary = existsSync(brain.dir) ? readShadowSummary(brain.dir) : null;
  const faults = existsSync(brain.dir) ? readFaults(brain.dir, 5) : [];
  const totals: Record<string, number> = {};
  for (const counts of Object.values(summary?.by_op ?? {})) {
    for (const [outcome, n] of Object.entries(counts)) totals[outcome] = (totals[outcome] ?? 0) + (n ?? 0);
  }
  // The only awaited read comes first. The follower and evidence fields are then read back to back from one epoch: a
  // rotation between them (a new Rust candidate) retries, and an epoch that keeps moving leaves both out (NOT READY),
  // so criteria 1 and 7 can never pass on the previous candidate's checks. The drill record is checked against that
  // same epoch manifest (criterion 10), so a drill of the previous candidate never passes either.
  const eligibility = await buildEligibilityStatus({ dir: brain.dir, state, engine, now, stateRequired: true, epoch: readEpochState(brain.dir) }); // one manifest read, shared: eligibility never re-reads it
  const epochBound = (): {
    follow: ReturnType<typeof buildFollowStatus>; evidence: ReturnType<typeof buildEvidenceStatus>; drills: ReturnType<typeof buildDrillStatus>;
  } | null => {
    for (let attempt = 0; attempt < EPOCH_READ_ATTEMPTS; attempt++) {
      const epoch = readEpoch(brain.dir);
      const before = epoch?.epoch_id ?? null;
      const follow = buildFollowStatus(brain.dir, state, now);
      const evidence = buildEvidenceStatus({ dir: brain.dir, now, ...swapReadinessMinimum(now, state?.storage?.managed) });
      const drills = buildDrillStatus(brain.dir, epoch);
      const after = readEpoch(brain.dir)?.epoch_id ?? null;
      if (before === after && follow.epoch_id === after && (evidence.evidence?.epoch_id ?? null) === after) return { follow, evidence, drills };
    }
    return null;
  };
  const bound = epochBound();
  return {
    schema_version: 1 as const, brain: brain.key, enabled: state?.enabled === true, state, directory: brain.dir,
    totals, by_op: summary?.by_op ?? {}, serving: summary?.primary ?? null, child_shed: summary?.child_shed ?? 0,
    children: summary?.children ?? 0, recent_faults: faults, storage: storageReport(state?.storage),
    ...(bound ? bound.follow : { ...buildFollowStatus(brain.dir, state, now), epoch_id: null, epoch_started_at: null }),
    ...(bound ? {} : { evidence_epoch_unstable: true as const }),
    seed: seedStatus(readSeedRecord(brain.dir), brain.dir), // the seed block carries the recorded storage mode
    ...eligibility,
    ...(bound ? bound.evidence : ({} as EvidenceStatus)),
    // Unbound: the epoch kept moving, so the evidence fields above are left out and the swap cannot be READY; the drills
    // block is then one read against whatever epoch is current, only so `status` can still print its reasons.
    ...(bound ? bound.drills : buildDrillStatus(brain.dir)),
    ...buildBenchStatus({ dir: brain.dir, primaryEngine: state?.primary_engine ?? null }),
  };
}

/** How often the document re-reads the epoch-bound fields when the epoch rotates under it before it gives up. */
const EPOCH_READ_ATTEMPTS = 3;

/** The `seed` block of the status document: null fields until a seed finished. */
export function seedStatus(record: SeedRecord | null, dir?: string): {
  seed_id: string | null; finished_at: string | null; unseeded_gap_rows_total: number | null; storage: StorageReport | null;
  /** A seed that did not finish (read-only: the store is never opened); null when there is none. */
  partial: SeedPartialView | null;
} {
  return {
    seed_id: record?.seed_id ?? null, finished_at: record?.finished_at ?? null, unseeded_gap_rows_total: record?.unseeded_gap_rows_total ?? null,
    storage: storageReport(record?.storage),
    partial: dir === undefined ? null : seedPartialView(dir, finishedSeedState(dir, record)),
  };
}

/** Whether `seed.json` exists and this build can read it. */
export function finishedSeedState(dir: string, record: SeedRecord | null = readSeedRecord(dir)): 'readable' | 'unreadable' | 'absent' {
  return record ? 'readable' : existsSync(seedRecordPath(dir)) ? 'unreadable' : 'absent';
}

/** The evidence token of the configured brain: the epoch id its epoch file names, with `:evidence_missing` added when the
 * epoch's integrity records say rows were lost (evidence-integrity.ts), else `:ledger_not_whole` when one of its ledger
 * day files ends in a cut-off line (a writer that writes no loss record, such as a client child, died mid-append), else
 * `:ledger_unreadable` when a day file or the ledger folder cannot be read (the status then has no reads), read
 * synchronously from files alone (no database, no wait); null when no shadow runs for the brain or no readable manifest exists. The swap plan re-checks it after its
 * last wait against the token of the status it judges (plan.ts `evidenceToken`), so a loss record, or a day file left cut off
 * or unreadable, that lands during that wait refuses; the loss records are read before and after the ledger scan, so one
 * published during the scan refuses too, and so does a new epoch published during it (`:epoch_changed`: the epoch file is
 * read again after the scan). Otherwise `:privacy_paused` when the epoch has a privacy pause record, so a pause that lands
 * during that wait refuses too. A day file deleted or cut back at a line end during that wait
 * changes no token: such a hand edit is not seen there (a running evidence writer records it when it next appends or ends). */
export function readConfiguredEpochId(config: () => Pick<EngineConfig, 'engine' | 'database_path' | 'database_url'> | null): string | null {
  const c = config();
  const key = c ? shadowBrainKey(c) : null;
  if (!key) return null;
  const dir = shadowDirFor(key);
  if (!existsSync(shadowStatePath(dir))) return null;
  const epoch = readEpoch(dir);
  if (!epoch) return null;
  if (!readEvidenceIntegrity(dir, epoch.epoch_id).intact) return `${epoch.epoch_id}:evidence_missing`;
  const ledger = eachLedgerDay(dir, firstLedgerDay(epoch.started_at), () => {});
  // Read again after the scan: a loss record published while the day files were read still makes the token missing.
  if (!readEvidenceIntegrity(dir, epoch.epoch_id).intact) return `${epoch.epoch_id}:evidence_missing`;
  // And the epoch file again: a new epoch published while the day files were read makes this token another epoch's.
  if (readEpoch(dir)?.epoch_id !== epoch.epoch_id) return `${epoch.epoch_id}:epoch_changed`;
  if (ledger === 'tail_cut' || ledger === 'unreadable') return `${epoch.epoch_id}:${ledger === 'tail_cut' ? 'ledger_not_whole' : 'ledger_unreadable'}`;
  // Last, the epoch's privacy pause records (evidence.ts `privacyPauses`): a pause that lands after the plan read its status refuses.
  const faults = readAllFaults(dir);
  return faults !== null && privacyPauses(faults, epoch.epoch_id) > 0 ? `${epoch.epoch_id}:privacy_paused` : epoch.epoch_id;
}

/**
 * The swap's reader: the status document of the configured brain's shadow, or null when no shadow was ever started
 * for it (no `state.json`), which the swap reports as `no_shadow`. A shadow that was stopped, or whose `state.json`
 * cannot be parsed, still has a document; its follower reads `stopped` and the criteria fail on that evidence.
 */
export async function readConfiguredShadowStatus(
  config: () => Pick<EngineConfig, 'engine' | 'database_path' | 'database_url'> | null,
  now: Date = new Date(),
  engine?: BrainEngine,
): Promise<ShadowStatusDocument | null> {
  const c = config();
  const key = c ? shadowBrainKey(c) : null;
  if (!key) return null;
  const dir = shadowDirFor(key);
  if (!existsSync(shadowStatePath(dir))) return null;
  return shadowStatusDocument({ key, dir }, now, engine);
}
