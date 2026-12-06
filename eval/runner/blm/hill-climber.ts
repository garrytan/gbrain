/**
 * Bounded single-knob automated retrieval hill-climber for bitter-lesson-memory (M23, #737).
 *
 * Targets gbrain's -6.2 pp gap vs L2-hybrid on M23 (specifically S3 renamed entities:
 * 35.7% vs 55.5%, and S4 quietly changed facts: 63.8% overall / 29.7% changed vs 76.2% / 53.6%)
 * by mutating strictly ONE real retrieval, reranker, or packing/compaction knob per iteration.
 *
 * Safety & statistical invariants (R149):
 *   1. Locked ~30% unseen-seed world-level holdout split sealed by a SHA-256 manifest hash.
 *      Candidate search reads ONLY the ~70% train split; the guard fails closed if any holdout
 *      world ID appears in either requested worlds or returned evaluation rows during search.
 *      Holdout runs ONLY at final promotion verification.
 *   2. Strictly 1 knob mutated per iteration against the real M23 / gbrain knob space.
 *   3. Hard SQLite budget-ledger.ts cap guard (default and maximum ceiling enforced via code
 *      constant; never printed into public docs or public scorecards per R79).
 *   4. Strict auto-revert on any accuracy regression, >20% cost spike, >20% latency spike,
 *      false-blocker regression, or holdout verification failure.
 *   5. Supports --keyless and VCR cassette (--vcr-cassette) dry-run modes for deterministic
 *      zero-API CI verification.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  BudgetExceededError,
  BudgetRun,
  budgetOptionsFrom,
  installPaidRequestGuard,
  ledgerStatus,
  verifyLedger,
} from '../budget-ledger.ts';
import { GBRAIN_DEFAULT_QUERY_TOKEN_BUDGET } from '../systems/gbrain-agent.ts';
import { canonicalJson, sha256Hex, VcrRecorder, VcrReplayer } from '../vcr-replay.ts';
import { generateBlmWorld } from '../../generators/bitter-lesson-memory-gen.ts';
import {
  assertSafeWorldId,
  BLM_MAX_EVIDENCE_TOKENS,
  type BlmStratum,
} from './types.ts';

export const HILL_CLIMBER_SCHEMA = 'gbrain-evals/blm-hill-climber/v1' as const;
export const HOLDOUT_SPLIT_SCHEMA = 'gbrain-evals/blm-holdout-split/v1' as const;

/** Hard overnight paid-run ceiling enforced in CLI/config/ledger guards (never emitted to public docs). */
export const HILL_CLIMBER_MAX_CAP_USD = 150;
export const HILL_CLIMBER_DEFAULT_CAP_USD = 150;

/** Default R149 auto-revert spike thresholds (20% relative increase). */
export const DEFAULT_MAX_COST_SPIKE_PCT = 0.20;
export const DEFAULT_MAX_LATENCY_SPIKE_PCT = 0.20;
export const DEFAULT_HOLDOUT_FRACTION = 0.30;
export const MIN_HOLDOUT_FRACTION = 0.20;
export const MAX_HOLDOUT_FRACTION = 0.40;

/** Published M23 (#737) baseline gap anchors targeted by this hill-climber. */
export const M23_GAP_ANCHOR = Object.freeze({
  pr: 737,
  gbrain_f6_all_pct: 79.3,
  l2_hybrid_all_pct: 83.6,
  gap_pp: -6.2,
  s3_gbrain_f6_pct: 35.7,
  s3_l2_hybrid_pct: 55.5,
  s4_gbrain_f6_pct: 63.8,
  s4_changed_gbrain_f6_pct: 29.7,
  s4_l2_hybrid_pct: 76.2,
  s4_changed_l2_hybrid_pct: 53.6,
});

export type HillClimberGuardCode =
  | 'BUDGET_CAP_EXCEEDS_CEILING'
  | 'INVALID_BUDGET_CAP'
  | 'LEDGER_REQUIRED_FOR_PAID'
  | 'LEDGER_INVALID'
  | 'LEDGER_CAP_EXCEEDED'
  | 'HOLDOUT_MANIFEST_TAMPERED'
  | 'INVALID_HOLDOUT_SPLIT'
  | 'HOLDOUT_LEAK_IN_SEARCH_LOOP'
  | 'TRAIN_LEAK_IN_HOLDOUT_VERIFY'
  | 'SPLIT_WORLD_MISMATCH'
  | 'EMPTY_KNOB_MUTATION'
  | 'MULTI_KNOB_MUTATION_FORBIDDEN'
  | 'INVALID_KNOB_VALUE'
  | 'INVALID_METRICS'
  | 'VCR_STRICT_REQUIRED'
  | 'KEYLESS_NETWORK_FORBIDDEN';

export class HillClimberGuardError extends Error {
  constructor(
    readonly code: HillClimberGuardCode,
    message: string,
    readonly fix: string,
  ) {
    super(message);
    this.name = 'HillClimberGuardError';
  }
}

export type BlmKnobCategory = 'retrieval' | 'rerank' | 'compaction';

/**
 * Real retrieval, rerank, and packing/compaction knobs wired to gbrain's DB-plane
 * `search.*` config registry (gbrain/src/core/config.ts) and BLM Track B harness
 * options (eval/runner/systems/gbrain-agent.ts & eval/runner/blm/track-b.ts).
 */
export interface BlmRetrievalKnobProfile {
  'search.alias_token_hop': boolean;
  'search.qualified_aliases': boolean;
  'search.rank_priors': boolean;
  'search.searchLimit': number;
  'search.diverse_pool_depth': 'off' | number;
  'search.keyword_arm_confidence_floor': 'off' | number;
  'search.reranker.top_n_in': number;
  'search.autocut': boolean;
  'search.collapse': boolean;
  'search.return_unit': 'chunk' | 'window' | 'section' | 'auto';
  'search.return_window': number;
  'search.return_budget_conversation': number;
  default_query_token_budget: number;
  evidence_cap_tokens: number;
}

export type BlmKnobKey = keyof BlmRetrievalKnobProfile;
export type BlmKnobValue = BlmRetrievalKnobProfile[BlmKnobKey];

export interface BlmKnobSpec<K extends BlmKnobKey = BlmKnobKey> {
  readonly knob: K;
  readonly category: BlmKnobCategory;
  readonly target_strata: readonly BlmStratum[];
  readonly values: readonly BlmRetrievalKnobProfile[K][];
  readonly rationale: string;
}

/** Shipped gbrain balanced baseline posture matching pinned gbrain MODE_BUNDLES.balanced & M23 (#737). */
export const BLM_M23_BASELINE_PROFILE: Readonly<BlmRetrievalKnobProfile> = Object.freeze({
  'search.alias_token_hop': false,
  'search.qualified_aliases': false,
  'search.rank_priors': true,
  'search.searchLimit': 25,
  'search.diverse_pool_depth': 'off',
  'search.keyword_arm_confidence_floor': 'off',
  'search.reranker.top_n_in': 25,
  'search.autocut': false,
  'search.collapse': true,
  'search.return_unit': 'auto',
  'search.return_window': 1,
  'search.return_budget_conversation': 24_000,
  default_query_token_budget: GBRAIN_DEFAULT_QUERY_TOKEN_BUDGET,
  evidence_cap_tokens: BLM_MAX_EVIDENCE_TOKENS,
});

/** Ordered single-knob search space prioritizing M23's highest-gap strata (S3 aliases & S4 changes). */
export const BLM_M23_KNOB_SPACE: readonly BlmKnobSpec[] = Object.freeze([
  {
    knob: 'search.alias_token_hop',
    category: 'retrieval',
    target_strata: ['S3'],
    values: [false, true],
    rationale: 'Enable single-token alias hop so 1-word S3 codenames link to canonical entities.',
  },
  {
    knob: 'search.qualified_aliases',
    category: 'retrieval',
    target_strata: ['S3'],
    values: [false, true],
    rationale: 'Enable qualified alias resolution across multi-hop cross-channel renames.',
  },
  {
    knob: 'search.diverse_pool_depth',
    category: 'retrieval',
    target_strata: ['S4', 'S3'],
    values: ['off', 20, 40, 60],
    rationale: 'Diversify pre-rerank session pool so repeated stale S4 mentions do not crowd out the single late change.',
  },
  {
    knob: 'search.rank_priors',
    category: 'rerank',
    target_strata: ['S4'],
    values: [false, true],
    rationale: 'Preserve post-rerank supersede_penalty so current S4 facts outrank superseded rows.',
  },
  {
    knob: 'search.collapse',
    category: 'rerank',
    target_strata: ['S4', 'S2'],
    values: [false, true],
    rationale: 'Collapse near-duplicate routine notes so unique update turns surface higher.',
  },
  {
    knob: 'search.reranker.top_n_in',
    category: 'rerank',
    target_strata: ['S3', 'S4', 'S2'],
    values: [20, 25, 30, 50, 80],
    rationale: 'Widen cross-encoder candidate depth to catch low-lexical-overlap S2/S3/S4 turns.',
  },
  {
    knob: 'search.searchLimit',
    category: 'retrieval',
    target_strata: ['S3', 'S4', 'S2'],
    values: [10, 20, 25, 30, 50],
    rationale: 'Tune per-query recall breadth against evidence budget consumption.',
  },
  {
    knob: 'search.keyword_arm_confidence_floor',
    category: 'retrieval',
    target_strata: ['S2', 'S3'],
    values: ['off', 0.25, 0.5],
    rationale: 'Downweight weak keyword-arm noise on paraphrase and alias queries.',
  },
  {
    knob: 'search.autocut',
    category: 'rerank',
    target_strata: ['S4', 'S8'],
    values: [false, true],
    rationale: 'Evaluate score-discontinuity trimming vs preserving deep evidence rows.',
  },
  {
    knob: 'search.return_unit',
    category: 'compaction',
    target_strata: ['S4', 'S3', 'S8'],
    values: ['chunk', 'window', 'section', 'auto'],
    rationale: 'Tune delivered evidence grain to avoid truncating late-session S4 updates.',
  },
  {
    knob: 'search.return_window',
    category: 'compaction',
    target_strata: ['S4', 'S3'],
    values: [1, 2, 3],
    rationale: 'Adjust neighbor chunk radius packed around matched retrieval hits (gbrain requires >= 1).',
  },
  {
    knob: 'search.return_budget_conversation',
    category: 'compaction',
    target_strata: ['S4', 'S8'],
    values: [8_000, 16_000, 24_000],
    rationale: 'Tune per-query conversation packing budget to balance recall vs latency/cost.',
  },
  {
    knob: 'default_query_token_budget',
    category: 'compaction',
    target_strata: ['S3', 'S4'],
    values: [3_500, 5_500, 8_500, 12_000],
    rationale: 'Tune Track B query token_budget controlling gbrain query_facts_block packing.',
  },
  {
    knob: 'evidence_cap_tokens',
    category: 'compaction',
    target_strata: ['S3', 'S4', 'S8'],
    values: [30_000, 45_000, 60_000],
    rationale: 'Bound normalized per-question evidence delivery budget.',
  },
]);

const KNOB_SPEC_MAP = new Map<BlmKnobKey, BlmKnobSpec>(
  BLM_M23_KNOB_SPACE.map(spec => [spec.knob, spec]),
);

export function knobProfileSha256(profile: BlmRetrievalKnobProfile): string {
  return sha256Hex(canonicalJson(profile));
}

export function validateKnobProfile(profile: BlmRetrievalKnobProfile): void {
  for (const spec of BLM_M23_KNOB_SPACE) {
    const val = profile[spec.knob];
    if (!(spec.values as readonly unknown[]).includes(val)) {
      throw new HillClimberGuardError(
        'INVALID_KNOB_VALUE',
        `knob ${spec.knob} has unsupported value ${JSON.stringify(val)}; allowed: ${spec.values.map(v => JSON.stringify(v)).join(', ')}`,
        `set ${spec.knob} to one of its declared M23 search-space values`,
      );
    }
  }
}

export interface TrackBKnobSettings {
  gbrainConfig: Record<string, string>;
  defaultQueryTokenBudget: number;
  evidenceCapTokens: number;
  profile_sha256: string;
}

/** Projects a validated knob profile into exact gbrain setConfig entries and BLM Track B options. */
export function knobProfileToTrackBSettings(profile: BlmRetrievalKnobProfile): TrackBKnobSettings {
  validateKnobProfile(profile);
  const gbrainConfig: Record<string, string> = {
    'search.alias_token_hop': String(profile['search.alias_token_hop']),
    'search.qualified_aliases': String(profile['search.qualified_aliases']),
    'search.rank_priors': String(profile['search.rank_priors']),
    'search.searchLimit': String(profile['search.searchLimit']),
    'search.diverse_pool_depth': String(profile['search.diverse_pool_depth']),
    'search.keyword_arm_confidence_floor': String(profile['search.keyword_arm_confidence_floor']),
    'search.reranker.top_n_in': String(profile['search.reranker.top_n_in']),
    'search.autocut': String(profile['search.autocut']),
    'search.collapse': String(profile['search.collapse']),
    'search.return_unit': profile['search.return_unit'],
    'search.return_window': String(profile['search.return_window']),
    'search.return_budget_conversation': String(profile['search.return_budget_conversation']),
  };
  return {
    gbrainConfig,
    defaultQueryTokenBudget: profile.default_query_token_budget,
    evidenceCapTokens: profile.evidence_cap_tokens,
    profile_sha256: knobProfileSha256(profile),
  };
}

export interface KnobDiffEntry {
  knob: BlmKnobKey;
  category: BlmKnobCategory;
  before: BlmKnobValue;
  after: BlmKnobValue;
}

export function diffKnobProfiles(
  base: BlmRetrievalKnobProfile,
  candidate: BlmRetrievalKnobProfile,
): KnobDiffEntry[] {
  const diffs: KnobDiffEntry[] = [];
  for (const spec of BLM_M23_KNOB_SPACE) {
    const before = base[spec.knob];
    const after = candidate[spec.knob];
    if (before !== after) {
      diffs.push({ knob: spec.knob, category: spec.category, before, after });
    }
  }
  return diffs;
}

/**
 * Enforces the R149 single-knob invariant: candidate must be valid and differ from base
 * in strictly ONE knob (throws fail-closed on 0 or >=2 changed knobs).
 */
export function assertSingleKnobMutation(
  base: BlmRetrievalKnobProfile,
  candidate: BlmRetrievalKnobProfile,
): KnobDiffEntry {
  validateKnobProfile(base);
  validateKnobProfile(candidate);
  const diffs = diffKnobProfiles(base, candidate);
  if (diffs.length === 0) {
    throw new HillClimberGuardError(
      'EMPTY_KNOB_MUTATION',
      'candidate knob profile is identical to incumbent (0 knobs changed)',
      'mutate exactly 1 knob per hill-climber iteration',
    );
  }
  if (diffs.length > 1) {
    const names = diffs.map(d => d.knob).join(', ');
    throw new HillClimberGuardError(
      'MULTI_KNOB_MUTATION_FORBIDDEN',
      `candidate mutated ${diffs.length} knobs simultaneously (${names}); single-knob hill-climber allows strictly 1 knob per iteration`,
      'split multi-knob changes into sequential 1-knob iterations so each gain is independently attributable and revertible',
    );
  }
  return diffs[0]!;
}

export interface SingleKnobMutation {
  knob: BlmKnobKey;
  value: BlmKnobValue;
}

export function applySingleKnobMutation(
  base: BlmRetrievalKnobProfile,
  mutation: SingleKnobMutation,
): BlmRetrievalKnobProfile {
  const spec = KNOB_SPEC_MAP.get(mutation.knob);
  if (!spec) {
    throw new HillClimberGuardError(
      'INVALID_KNOB_VALUE',
      `unknown M23 knob ${JSON.stringify(mutation.knob)}`,
      `use one of: ${BLM_M23_KNOB_SPACE.map(s => s.knob).join(', ')}`,
    );
  }
  const candidate: BlmRetrievalKnobProfile = {
    ...base,
    [mutation.knob]: mutation.value,
  };
  assertSingleKnobMutation(base, candidate);
  return candidate;
}

/** Generates deterministic single-knob neighbors not yet visited in this hill-climb run. */
export function generateSingleKnobNeighbors(
  current: BlmRetrievalKnobProfile,
  visitedHashes: ReadonlySet<string>,
  space: readonly BlmKnobSpec[] = BLM_M23_KNOB_SPACE,
): Array<{ mutation: SingleKnobMutation; profile: BlmRetrievalKnobProfile; profile_sha256: string }> {
  const out: Array<{ mutation: SingleKnobMutation; profile: BlmRetrievalKnobProfile; profile_sha256: string }> = [];
  for (const spec of space) {
    const curVal = current[spec.knob];
    for (const nextVal of spec.values) {
      if (nextVal === curVal) continue;
      const profile: BlmRetrievalKnobProfile = { ...current, [spec.knob]: nextVal };
      const hash = knobProfileSha256(profile);
      if (visitedHashes.has(hash)) continue;
      out.push({
        mutation: { knob: spec.knob, value: nextVal },
        profile,
        profile_sha256: hash,
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Locked ~30% unseen-seed world-level holdout split
// ---------------------------------------------------------------------------

export interface LockedHoldoutManifest {
  schema: typeof HOLDOUT_SPLIT_SCHEMA;
  split_seed: string;
  holdout_fraction: number;
  all_world_ids: string[];
  train_world_ids: string[];
  holdout_world_ids: string[];
  manifest_sha256: string;
}

function computeHoldoutManifestHash(
  payload: Omit<LockedHoldoutManifest, 'manifest_sha256'>,
): string {
  return sha256Hex(canonicalJson(payload));
}

/**
 * Deterministically partitions world IDs into a ~70% train / ~30% unseen-seed holdout
 * split sealed by a SHA-256 manifest hash. Split operates strictly at world granularity
 * so no world's questions ever straddle train and holdout.
 */
export function createLockedHoldoutSplit(opts: {
  worldIds: readonly string[];
  splitSeed: string;
  holdoutFraction?: number;
}): LockedHoldoutManifest {
  if (typeof opts.splitSeed !== 'string' || !opts.splitSeed.trim()) {
    throw new HillClimberGuardError(
      'INVALID_HOLDOUT_SPLIT',
      'splitSeed must be a non-empty string',
      'pass a deterministic split seed (for example "blm-m23-holdout-v1")',
    );
  }
  const frac = opts.holdoutFraction ?? DEFAULT_HOLDOUT_FRACTION;
  if (!Number.isFinite(frac) || frac < MIN_HOLDOUT_FRACTION || frac > MAX_HOLDOUT_FRACTION) {
    throw new HillClimberGuardError(
      'INVALID_HOLDOUT_SPLIT',
      `holdoutFraction must be in [${MIN_HOLDOUT_FRACTION}, ${MAX_HOLDOUT_FRACTION}] (got ${String(frac)})`,
      `use default ${DEFAULT_HOLDOUT_FRACTION} (~30% unseen-seed holdout)`,
    );
  }

  const unique: string[] = [];
  const seen = new Set<string>();
  for (const rawId of opts.worldIds) {
    const id = assertSafeWorldId(rawId);
    if (seen.has(id)) {
      throw new HillClimberGuardError(
        'INVALID_HOLDOUT_SPLIT',
        `duplicate world_id ${JSON.stringify(id)} in holdout split input`,
        'pass unique world IDs to createLockedHoldoutSplit',
      );
    }
    seen.add(id);
    unique.push(id);
  }

  if (unique.length < 2) {
    throw new HillClimberGuardError(
      'INVALID_HOLDOUT_SPLIT',
      `locked holdout split requires at least 2 worlds (got ${unique.length})`,
      'supply at least 2 distinct worlds so both train and holdout splits are non-empty',
    );
  }

  const ordered = unique
    .map(id => ({
      id,
      orderHash: createHash('sha256').update(`${opts.splitSeed}:${id}`, 'utf8').digest('hex'),
    }))
    .sort((a, b) => (a.orderHash < b.orderHash ? -1 : a.orderHash > b.orderHash ? 1 : (a.id < b.id ? -1 : 1)));

  const holdoutCount = Math.max(1, Math.min(unique.length - 1, Math.round(unique.length * frac)));
  const holdoutIds = ordered.slice(0, holdoutCount).map(x => x.id).sort();
  const trainIds = ordered.slice(holdoutCount).map(x => x.id).sort();
  const allIds = [...unique].sort();

  const body: Omit<LockedHoldoutManifest, 'manifest_sha256'> = {
    schema: HOLDOUT_SPLIT_SCHEMA,
    split_seed: opts.splitSeed,
    holdout_fraction: frac,
    all_world_ids: allIds,
    train_world_ids: trainIds,
    holdout_world_ids: holdoutIds,
  };
  return {
    ...body,
    manifest_sha256: computeHoldoutManifestHash(body),
  };
}

/** Verifies structural disjointness and cryptographic manifest hash of a locked holdout split. */
export function verifyHoldoutManifest(manifest: LockedHoldoutManifest): void {
  if (!manifest || manifest.schema !== HOLDOUT_SPLIT_SCHEMA) {
    throw new HillClimberGuardError(
      'HOLDOUT_MANIFEST_TAMPERED',
      `invalid holdout manifest schema: ${JSON.stringify(manifest?.schema)}`,
      'regenerate the split via createLockedHoldoutSplit',
    );
  }
  if (
    !Number.isFinite(manifest.holdout_fraction) ||
    manifest.holdout_fraction < MIN_HOLDOUT_FRACTION ||
    manifest.holdout_fraction > MAX_HOLDOUT_FRACTION
  ) {
    throw new HillClimberGuardError(
      'HOLDOUT_MANIFEST_TAMPERED',
      `holdout_fraction ${String(manifest.holdout_fraction)} outside [${MIN_HOLDOUT_FRACTION}, ${MAX_HOLDOUT_FRACTION}]`,
      'keep holdout_fraction within the locked ~30% policy band',
    );
  }
  if (!manifest.train_world_ids.length || !manifest.holdout_world_ids.length) {
    throw new HillClimberGuardError(
      'HOLDOUT_MANIFEST_TAMPERED',
      'both train_world_ids and holdout_world_ids must be non-empty',
      'regenerate the split via createLockedHoldoutSplit',
    );
  }

  const trainSet = new Set(manifest.train_world_ids);
  const holdoutSet = new Set(manifest.holdout_world_ids);
  if (trainSet.size !== manifest.train_world_ids.length || holdoutSet.size !== manifest.holdout_world_ids.length) {
    throw new HillClimberGuardError(
      'HOLDOUT_MANIFEST_TAMPERED',
      'duplicate world IDs found inside train_world_ids or holdout_world_ids',
      'regenerate the split via createLockedHoldoutSplit',
    );
  }
  for (const id of holdoutSet) {
    if (trainSet.has(id)) {
      throw new HillClimberGuardError(
        'HOLDOUT_MANIFEST_TAMPERED',
        `world ${JSON.stringify(id)} appears in both train_world_ids and holdout_world_ids`,
        'train and holdout splits must be strictly disjoint',
      );
    }
  }
  const union = [...trainSet, ...holdoutSet].sort();
  const expectedAll = [...manifest.all_world_ids].sort();
  if (union.length !== expectedAll.length || union.some((id, i) => id !== expectedAll[i])) {
    throw new HillClimberGuardError(
      'HOLDOUT_MANIFEST_TAMPERED',
      'train_world_ids U holdout_world_ids does not match all_world_ids',
      'regenerate the split via createLockedHoldoutSplit',
    );
  }

  const { manifest_sha256, ...body } = manifest;
  const recomputed = computeHoldoutManifestHash(body);
  if (manifest_sha256 !== recomputed) {
    throw new HillClimberGuardError(
      'HOLDOUT_MANIFEST_TAMPERED',
      `holdout manifest hash mismatch: recorded=${manifest_sha256}, recomputed=${recomputed}`,
      'do not edit a sealed holdout split manifest; generate a fresh manifest before starting search',
    );
  }
}

// ---------------------------------------------------------------------------
// Hard budget-ledger.ts cap guard (<= HILL_CLIMBER_MAX_CAP_USD)
// ---------------------------------------------------------------------------

/** Enforces the hard overnight cap ceiling (0 < cap <= HILL_CLIMBER_MAX_CAP_USD). */
export function assertHillClimberBudgetCap(capUsd?: number): number {
  const resolved = capUsd === undefined ? HILL_CLIMBER_DEFAULT_CAP_USD : capUsd;
  if (typeof resolved !== 'number' || !Number.isFinite(resolved) || resolved <= 0) {
    throw new HillClimberGuardError(
      'INVALID_BUDGET_CAP',
      `hill-climber budget cap must be a finite positive number, got ${String(resolved)}`,
      `pass a positive cap <= ${HILL_CLIMBER_MAX_CAP_USD}`,
    );
  }
  if (resolved > HILL_CLIMBER_MAX_CAP_USD) {
    throw new HillClimberGuardError(
      'BUDGET_CAP_EXCEEDS_CEILING',
      `hill-climber budget cap (${resolved}) exceeds hard ceiling (${HILL_CLIMBER_MAX_CAP_USD})`,
      `set capUsd <= ${HILL_CLIMBER_MAX_CAP_USD}`,
    );
  }
  return resolved;
}

export interface PaidLedgerGateResult {
  ledgerPath: string;
  budgetRunId: string;
  runBudgetUsd: number;
  remainingUsd: number;
}

/** Verifies an active SQLite budget-ledger.ts run satisfies the hard hill-climber cap ceiling. */
export function verifyHillClimberPaidLedger(opts: {
  ledgerPath?: string;
  budgetRunId?: string;
  capUsd?: number;
  minRemainingUsd?: number;
  allowExhausted?: boolean;
}): PaidLedgerGateResult {
  const capUsd = assertHillClimberBudgetCap(opts.capUsd);
  if (!opts.ledgerPath || !opts.budgetRunId) {
    throw new HillClimberGuardError(
      'LEDGER_REQUIRED_FOR_PAID',
      'paid hill-climber runs require an initialized SQLite budget-ledger.ts file and open --budget-run-id',
      'open a run in budget-ledger.ts with budget <= ceiling and pass budgetLedgerPath + budgetRunId, or run in keyless/vcr mode',
    );
  }
  const verify = verifyLedger(opts.ledgerPath);
  if (!verify.ok) {
    throw new HillClimberGuardError(
      'LEDGER_INVALID',
      `budget-ledger verification failed: ${verify.problems.join('; ')}`,
      'repair or reinitialize the SQLite budget ledger before launching paid runs',
    );
  }
  const status = ledgerStatus({ ledgerPath: opts.ledgerPath, runId: opts.budgetRunId });
  if (status.state !== 'sqlite' || !status.run) {
    throw new HillClimberGuardError(
      'LEDGER_INVALID',
      `budget run ${JSON.stringify(opts.budgetRunId)} not found in SQLite ledger ${opts.ledgerPath}`,
      'open a new SQLite budget run before starting a paid hill-climb',
    );
  }
  if (status.run.finished_at !== null) {
    throw new HillClimberGuardError(
      'LEDGER_INVALID',
      `budget run ${JSON.stringify(opts.budgetRunId)} is already closed`,
      'open a fresh budget run for this hill-climb session',
    );
  }
  if (status.run.budget_usd > capUsd + 1e-9 || status.run.budget_usd > HILL_CLIMBER_MAX_CAP_USD + 1e-9) {
    throw new HillClimberGuardError(
      'LEDGER_CAP_EXCEEDED',
      `SQLite ledger run budget (${status.run.budget_usd}) exceeds hill-climber ceiling (${Math.min(capUsd, HILL_CLIMBER_MAX_CAP_USD)})`,
      `open a budget run within the ${HILL_CLIMBER_MAX_CAP_USD} hard ceiling`,
    );
  }
  const minRem = opts.minRemainingUsd ?? 0;
  if (!opts.allowExhausted && (status.run.remaining_usd <= 0 || status.run.remaining_usd < minRem - 1e-9)) {
    throw new HillClimberGuardError(
      'LEDGER_CAP_EXCEEDED',
      `SQLite ledger run ${opts.budgetRunId} remaining balance (${status.run.remaining_usd.toFixed(4)}) is below required ${minRem.toFixed(4)}`,
      'stop the hill-climb run without issuing further paid calls',
    );
  }
  return {
    ledgerPath: status.ledger,
    budgetRunId: opts.budgetRunId,
    runBudgetUsd: status.run.budget_usd,
    remainingUsd: status.run.remaining_usd,
  };
}

// ---------------------------------------------------------------------------
// Evaluation contract & strict auto-revert gate
// ---------------------------------------------------------------------------

export interface HillClimbEvaluation {
  /** World IDs actually evaluated (audited fail-closed against train/holdout isolation). */
  world_ids: string[];
  overall_accuracy: number;
  /** Mean per-question or per-evaluation dollar cost (used for >20% spike check). */
  mean_cost_usd: number;
  /** Mean per-question latency in ms (used for >20% spike check). */
  mean_latency_ms: number;
  /** Optional total API spend incurred by this evaluation call (0 in keyless/VCR mode). */
  eval_spend_usd?: number;
  /** Optional per-stratum accuracy map (e.g. S3, S4). */
  by_stratum?: Partial<Record<BlmStratum, number>>;
  /** Optional per-world accuracy map (audited fail-closed for holdout world leakage). */
  per_world?: Record<string, number>;
  /** Optional false-blocker / false-positive rate (reverts on increase). */
  false_blocker_rate?: number;
}

export type HillClimbRevertReason =
  | 'accuracy_regression'
  | 'cost_spike'
  | 'latency_spike'
  | 'false_blocker_regression'
  | 'no_improvement'
  | 'budget_cap_reached';

/** Validates all numeric evaluation fields fail-closed so NaN/Infinity/negative values never slip past revert gates. */
export function assertValidHillClimbEvaluation(evalResult: HillClimbEvaluation, label = 'evaluation'): void {
  if (!evalResult || typeof evalResult !== 'object') {
    throw new HillClimberGuardError('INVALID_METRICS', label + ' must be an object', 'return a valid HillClimbEvaluation object');
  }
  const checkUnit = (v: unknown, name: string): void => {
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) {
      throw new HillClimberGuardError(
        'INVALID_METRICS',
        label + '.' + name + ' must be a finite number in [0, 1], got ' + String(v),
        'guard against division by zero or unparsed scores before returning evaluation metrics',
      );
    }
  };
  const checkNonNeg = (v: unknown, name: string): void => {
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
      throw new HillClimberGuardError(
        'INVALID_METRICS',
        label + '.' + name + ' must be a finite non-negative number, got ' + String(v),
        'emit finite non-negative cost, latency, and spend telemetry',
      );
    }
  };
  checkUnit(evalResult.overall_accuracy, 'overall_accuracy');
  checkNonNeg(evalResult.mean_cost_usd, 'mean_cost_usd');
  checkNonNeg(evalResult.mean_latency_ms, 'mean_latency_ms');
  if (evalResult.eval_spend_usd !== undefined) {
    checkNonNeg(evalResult.eval_spend_usd, 'eval_spend_usd');
  }
  if (evalResult.false_blocker_rate !== undefined) {
    checkUnit(evalResult.false_blocker_rate, 'false_blocker_rate');
  }
  if (evalResult.by_stratum !== undefined) {
    for (const [k, v] of Object.entries(evalResult.by_stratum)) {
      if (v !== undefined) checkUnit(v, 'by_stratum.' + k);
    }
  }
  if (evalResult.per_world !== undefined) {
    for (const [k, v] of Object.entries(evalResult.per_world)) {
      checkUnit(v, 'per_world.' + k);
    }
  }
}

export type HillClimbObjective = 'overall' | 's3_s4_weighted';

export interface AutoRevertPolicy {
  maxCostSpikePct?: number;
  maxLatencySpikePct?: number;
  maxFalseBlockerIncrease?: number;
  minAccuracyGain?: number;
  objective?: HillClimbObjective;
}

export interface AutoRevertDecision {
  accepted: boolean;
  revert_reasons: HillClimbRevertReason[];
  accuracy_delta_vs_incumbent: number;
  objective_delta_vs_incumbent: number;
  cost_delta_pct_vs_incumbent: number;
  cost_delta_pct_vs_baseline: number;
  latency_delta_pct_vs_incumbent: number;
  latency_delta_pct_vs_baseline: number;
  false_blocker_delta_vs_incumbent: number | null;
}

export function relativeIncreasePct(candidate: number, reference: number): number {
  if (reference > 0) return (candidate - reference) / reference;
  if (candidate > 0) return Number.POSITIVE_INFINITY;
  return 0;
}

function objectiveScore(evalResult: HillClimbEvaluation, objective: HillClimbObjective): number {
  if (objective === 's3_s4_weighted') {
    const s3 = evalResult.by_stratum?.S3;
    const s4 = evalResult.by_stratum?.S4;
    if (typeof s3 === 'number' && typeof s4 === 'number') {
      return 0.5 * evalResult.overall_accuracy + 0.25 * s3 + 0.25 * s4;
    }
  }
  return evalResult.overall_accuracy;
}

function assertValidAutoRevertPolicy(policy?: AutoRevertPolicy): void {
  if (!policy) return;
  if (policy.maxCostSpikePct !== undefined && (!Number.isFinite(policy.maxCostSpikePct) || policy.maxCostSpikePct < 0)) {
    throw new HillClimberGuardError('INVALID_METRICS', `policy.maxCostSpikePct must be finite and >= 0, got ${String(policy.maxCostSpikePct)}`, 'pass a finite non-negative maxCostSpikePct');
  }
  if (policy.maxLatencySpikePct !== undefined && (!Number.isFinite(policy.maxLatencySpikePct) || policy.maxLatencySpikePct < 0)) {
    throw new HillClimberGuardError('INVALID_METRICS', `policy.maxLatencySpikePct must be finite and >= 0, got ${String(policy.maxLatencySpikePct)}`, 'pass a finite non-negative maxLatencySpikePct');
  }
  if (policy.maxFalseBlockerIncrease !== undefined && (!Number.isFinite(policy.maxFalseBlockerIncrease) || policy.maxFalseBlockerIncrease < 0)) {
    throw new HillClimberGuardError('INVALID_METRICS', `policy.maxFalseBlockerIncrease must be finite and >= 0, got ${String(policy.maxFalseBlockerIncrease)}`, 'pass a finite non-negative maxFalseBlockerIncrease');
  }
  if (policy.minAccuracyGain !== undefined && !Number.isFinite(policy.minAccuracyGain)) {
    throw new HillClimberGuardError('INVALID_METRICS', `policy.minAccuracyGain must be finite, got ${String(policy.minAccuracyGain)}`, 'pass a finite minAccuracyGain');
  }
}

/**
 * Evaluates a candidate against incumbent (and initial baseline) under strict R149 auto-revert rules:
 * reverts on any accuracy drop, >20% cost spike, >20% latency spike, false-blocker regression,
 * or lack of improvement (when requireImprovement is true).
 */
export function evaluateAutoRevertGate(input: {
  baseline: HillClimbEvaluation;
  incumbent: HillClimbEvaluation;
  candidate: HillClimbEvaluation;
  requireImprovement: boolean;
  policy?: AutoRevertPolicy;
}): AutoRevertDecision {
  assertValidHillClimbEvaluation(input.baseline, 'baseline');
  assertValidHillClimbEvaluation(input.incumbent, 'incumbent');
  assertValidHillClimbEvaluation(input.candidate, 'candidate');
  assertValidAutoRevertPolicy(input.policy);
  const maxCost = input.policy?.maxCostSpikePct ?? DEFAULT_MAX_COST_SPIKE_PCT;
  const maxLatency = input.policy?.maxLatencySpikePct ?? DEFAULT_MAX_LATENCY_SPIKE_PCT;
  const maxFalseBlocker = input.policy?.maxFalseBlockerIncrease ?? 0;
  const minGain = input.policy?.minAccuracyGain ?? 1e-9;
  const objective = input.policy?.objective ?? 'overall';
  const eps = 1e-12;

  // Require comparable telemetry so omitting false_blocker_rate or S3/S4 strata cannot weaken the gate.
  if ((input.incumbent.false_blocker_rate !== undefined || input.baseline.false_blocker_rate !== undefined) && input.candidate.false_blocker_rate === undefined) {
    throw new HillClimberGuardError(
      'INVALID_METRICS',
      'candidate omitted false_blocker_rate while baseline/incumbent reported it',
      'report false_blocker_rate on every candidate evaluation whenever baseline or incumbent reports it',
    );
  }
  if (objective === 's3_s4_weighted') {
    const incHasStrata = typeof input.incumbent.by_stratum?.S3 === 'number' && typeof input.incumbent.by_stratum?.S4 === 'number';
    const candHasStrata = typeof input.candidate.by_stratum?.S3 === 'number' && typeof input.candidate.by_stratum?.S4 === 'number';
    if (incHasStrata !== candHasStrata) {
      throw new HillClimberGuardError(
        'INVALID_METRICS',
        's3_s4_weighted objective requires comparable S3 and S4 by_stratum metrics on both incumbent and candidate',
        'report by_stratum.S3 and by_stratum.S4 consistently across all evaluations',
      );
    }
  }

  const accDelta = input.candidate.overall_accuracy - input.incumbent.overall_accuracy;
  const objDelta = objectiveScore(input.candidate, objective) - objectiveScore(input.incumbent, objective);
  const costVsInc = relativeIncreasePct(input.candidate.mean_cost_usd, input.incumbent.mean_cost_usd);
  const costVsBase = relativeIncreasePct(input.candidate.mean_cost_usd, input.baseline.mean_cost_usd);
  const latVsInc = relativeIncreasePct(input.candidate.mean_latency_ms, input.incumbent.mean_latency_ms);
  const latVsBase = relativeIncreasePct(input.candidate.mean_latency_ms, input.baseline.mean_latency_ms);
  const refFb = input.incumbent.false_blocker_rate ?? input.baseline.false_blocker_rate;
  const fbDelta =
    input.candidate.false_blocker_rate !== undefined && refFb !== undefined
      ? input.candidate.false_blocker_rate - refFb
      : null;

  const reasons: HillClimbRevertReason[] = [];
  if (accDelta < -eps) {
    reasons.push('accuracy_regression');
  }
  if (costVsInc > maxCost + eps || costVsBase > maxCost + eps) {
    reasons.push('cost_spike');
  }
  if (latVsInc > maxLatency + eps || latVsBase > maxLatency + eps) {
    reasons.push('latency_spike');
  }
  if (fbDelta !== null && fbDelta > maxFalseBlocker + eps) {
    reasons.push('false_blocker_regression');
  }
  if (input.requireImprovement && reasons.length === 0 && objDelta <= minGain) {
    reasons.push('no_improvement');
  }

  return {
    accepted: reasons.length === 0,
    revert_reasons: reasons,
    accuracy_delta_vs_incumbent: accDelta,
    objective_delta_vs_incumbent: objDelta,
    cost_delta_pct_vs_incumbent: costVsInc,
    cost_delta_pct_vs_baseline: costVsBase,
    latency_delta_pct_vs_incumbent: latVsInc,
    latency_delta_pct_vs_baseline: latVsBase,
    false_blocker_delta_vs_incumbent: fbDelta,
  };
}

// ---------------------------------------------------------------------------
// Hill-climber orchestrator
// ---------------------------------------------------------------------------

export type HillClimberMode = 'keyless' | 'vcr' | 'paid';

export type HillClimberEvaluator = (ctx: {
  phase: 'train' | 'holdout';
  iteration: number;
  profile: BlmRetrievalKnobProfile;
  trackBSettings: TrackBKnobSettings;
  worldIds: readonly string[];
  vcr?: VcrReplayer;
  /** Attached open SQLite BudgetRun when mode === 'paid'. */
  budgetRun?: BudgetRun;
}) => Promise<HillClimbEvaluation> | HillClimbEvaluation;

export interface RunHillClimberOptions {
  mode: HillClimberMode;
  manifest: LockedHoldoutManifest;
  baselineProfile?: BlmRetrievalKnobProfile;
  evaluate: HillClimberEvaluator;
  /** Optional explicit ordered sequence of single-knob mutations (each validated fail-closed). */
  candidateQueue?: readonly SingleKnobMutation[];
  /** Optional raw candidate profiles to validate against the single-knob constraint. */
  candidateProfiles?: readonly BlmRetrievalKnobProfile[];
  maxIterations?: number;
  /** Hard cap <= HILL_CLIMBER_MAX_CAP_USD (default 150). */
  budgetCapUsd?: number;
  /** Required when mode === 'paid'. */
  budgetLedgerPath?: string;
  /** Required when mode === 'paid'. */
  budgetRunId?: string;
  /** Estimated cost per train evaluation for pre-step budget gating. */
  estimatedEvalCostUsd?: number;
  /** Optional estimated cost per holdout verification evaluation (defaults to estimatedEvalCostUsd). */
  estimatedHoldoutEvalCostUsd?: number;
  /** Optional loaded VCR replayer (or cassette path) for $0-tool-cost replay. */
  vcrReplayer?: VcrReplayer;
  vcrCassettePath?: string;
  policy?: AutoRevertPolicy;
  /** Minimum holdout accuracy delta over baseline required for promotion (default 0: no regression). */
  minHoldoutGain?: number;
  /** Run holdout verification even if train had 0 accepted steps (default false). */
  verifyHoldoutWhenUnchanged?: boolean;
}

export interface HillClimbStepRecord {
  iteration: number;
  mutation: KnobDiffEntry;
  candidate_profile_sha256: string;
  incumbent_profile_sha256_after: string;
  decision: 'accepted' | 'reverted';
  revert_reasons: HillClimbRevertReason[];
  metrics: HillClimbEvaluation;
  accuracy_delta_vs_incumbent: number;
  cost_delta_pct_vs_incumbent: number;
  cost_delta_pct_vs_baseline: number;
  latency_delta_pct_vs_incumbent: number;
  latency_delta_pct_vs_baseline: number;
}

export interface HoldoutVerificationResult {
  ran: boolean;
  decision: 'promoted' | 'reverted' | 'skipped_no_train_gain';
  revert_reasons: HillClimbRevertReason[];
  holdout_world_ids: string[];
  baseline_metrics: HillClimbEvaluation | null;
  candidate_metrics: HillClimbEvaluation | null;
  accuracy_delta: number | null;
  cost_delta_pct: number | null;
  latency_delta_pct: number | null;
}

export interface HillClimberReport {
  schema: typeof HILL_CLIMBER_SCHEMA;
  mode: HillClimberMode;
  split_manifest: LockedHoldoutManifest;
  baseline_profile: BlmRetrievalKnobProfile;
  baseline_profile_sha256: string;
  train_incumbent_profile: BlmRetrievalKnobProfile;
  train_incumbent_profile_sha256: string;
  final_profile: BlmRetrievalKnobProfile;
  final_profile_sha256: string;
  promoted: boolean;
  reverted_to_baseline: boolean;
  accepted_mutations: KnobDiffEntry[];
  baseline_train_metrics: HillClimbEvaluation;
  /** Train metrics of the best train-phase incumbent (kept separately when holdout reverts to baseline). */
  train_incumbent_metrics: HillClimbEvaluation;
  /** Train metrics of the actually selected final_profile (baseline_train_metrics when reverted_to_baseline is true). */
  final_train_metrics: HillClimbEvaluation;
  steps: HillClimbStepRecord[];
  holdout_verification: HoldoutVerificationResult;
  stopped_reason: 'exhausted_candidates' | 'max_iterations' | 'budget_cap_reached';
  /** Internal operational spend telemetry; stripped by toPublicHillClimbSummary() per R79. */
  internal_budget: {
    cap_usd: number;
    tracked_spend_usd: number;
    ledger_path: string | null;
    budget_run_id: string | null;
  };
  vcr_cassette_sha256: string | null;
}

export interface PublicHillClimbSummary {
  schema: typeof HILL_CLIMBER_SCHEMA;
  mode: HillClimberMode;
  split_manifest_sha256: string;
  train_world_count: number;
  holdout_world_count: number;
  baseline_profile_sha256: string;
  final_profile_sha256: string;
  promoted: boolean;
  reverted_to_baseline: boolean;
  accepted_knobs: KnobDiffEntry[];
  train_accuracy_before: number;
  train_accuracy_after: number;
  train_accuracy_delta: number;
  holdout_ran: boolean;
  holdout_decision: HoldoutVerificationResult['decision'];
  holdout_revert_reasons: HillClimbRevertReason[];
  holdout_accuracy_delta: number | null;
  holdout_cost_delta_pct: number | null;
  holdout_latency_delta_pct: number | null;
  steps_attempted: number;
  steps_accepted: number;
  steps_reverted: number;
  stopped_reason: HillClimberReport['stopped_reason'];
  vcr_cassette_sha256: string | null;
}

/** R79 public-safe projection: strips all total dollar spend and budget cap fields. */
export function toPublicHillClimbSummary(report: HillClimberReport): PublicHillClimbSummary {
  return {
    schema: report.schema,
    mode: report.mode,
    split_manifest_sha256: report.split_manifest.manifest_sha256,
    train_world_count: report.split_manifest.train_world_ids.length,
    holdout_world_count: report.split_manifest.holdout_world_ids.length,
    baseline_profile_sha256: report.baseline_profile_sha256,
    final_profile_sha256: report.final_profile_sha256,
    promoted: report.promoted,
    reverted_to_baseline: report.reverted_to_baseline,
    accepted_knobs: report.promoted ? report.accepted_mutations : [],
    train_accuracy_before: report.baseline_train_metrics.overall_accuracy,
    train_accuracy_after: report.final_train_metrics.overall_accuracy,
    train_accuracy_delta: report.final_train_metrics.overall_accuracy - report.baseline_train_metrics.overall_accuracy,
    holdout_ran: report.holdout_verification.ran,
    holdout_decision: report.holdout_verification.decision,
    holdout_revert_reasons: [...report.holdout_verification.revert_reasons],
    holdout_accuracy_delta: report.holdout_verification.accuracy_delta,
    holdout_cost_delta_pct: report.holdout_verification.cost_delta_pct,
    holdout_latency_delta_pct: report.holdout_verification.latency_delta_pct,
    steps_attempted: report.steps.length,
    steps_accepted: report.steps.filter(s => s.decision === 'accepted').length,
    steps_reverted: report.steps.filter(s => s.decision === 'reverted').length,
    stopped_reason: report.stopped_reason,
    vcr_cassette_sha256: report.vcr_cassette_sha256,
  };
}

function assertSplitEvaluationIsolation(
  phase: 'train' | 'holdout',
  evalResult: HillClimbEvaluation,
  trainSet: ReadonlySet<string>,
  holdoutSet: ReadonlySet<string>,
): void {
  const rawIds = evalResult.world_ids ?? [];
  const perWorldKeys = Object.keys(evalResult.per_world ?? {});
  const reportedWorlds = new Set<string>([...rawIds, ...perWorldKeys]);
  const activeSet = phase === 'train' ? trainSet : holdoutSet;
  const forbiddenSet = phase === 'train' ? holdoutSet : trainSet;

  for (const wid of reportedWorlds) {
    if (forbiddenSet.has(wid)) {
      if (phase === 'train') {
        throw new HillClimberGuardError(
          'HOLDOUT_LEAK_IN_SEARCH_LOOP',
          `fail-closed holdout isolation violation: holdout world ${JSON.stringify(wid)} appeared inside train search-loop evaluation`,
          'restrict candidate search evaluations strictly to manifest.train_world_ids',
        );
      }
      throw new HillClimberGuardError(
        'TRAIN_LEAK_IN_HOLDOUT_VERIFY',
        `holdout verification received train world ${JSON.stringify(wid)}`,
        'run final promotion verification strictly on manifest.holdout_world_ids',
      );
    }
  }

  const evalSet = new Set(rawIds);
  if (rawIds.length !== evalSet.size) {
    throw new HillClimberGuardError(
      'SPLIT_WORLD_MISMATCH',
      `${phase} evaluation world_ids contains duplicate entries (${rawIds.length} entries, ${evalSet.size} unique)`,
      `report each locked ${phase}_world_ids entry exactly once`,
    );
  }
  if (evalSet.size !== activeSet.size || [...activeSet].some(w => !evalSet.has(w))) {
    throw new HillClimberGuardError(
      'SPLIT_WORLD_MISMATCH',
      `${phase} evaluation world_ids (${[...evalSet].sort().join(', ')}) do not match manifest.${phase}_world_ids (${[...activeSet].sort().join(', ')})`,
      `evaluate on the exact locked ${phase}_world_ids set`,
    );
  }
  for (const key of perWorldKeys) {
    if (!activeSet.has(key)) {
      throw new HillClimberGuardError(
        'SPLIT_WORLD_MISMATCH',
        `${phase} evaluation per_world includes unknown world ${JSON.stringify(key)} outside manifest.${phase}_world_ids`,
        `restrict per_world keys strictly to manifest.${phase}_world_ids`,
      );
    }
  }
}

// Reference-counted process-wide offline fetch guard so concurrent keyless/VCR runs
// never restore globalThis.fetch out of order or leave a stale throwing guard installed.
let offlineFetchGuardDepth = 0;
let savedRealFetch: typeof fetch | null = null;
const offlineBlockedListeners = new Set<() => void>();

function acquireOfflineFetchGuard(mode: string, onBlocked?: () => void): () => void {
  if (onBlocked) offlineBlockedListeners.add(onBlocked);
  if (offlineFetchGuardDepth === 0) {
    savedRealFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      for (const listener of offlineBlockedListeners) listener();
      throw new HillClimberGuardError(
        'KEYLESS_NETWORK_FORBIDDEN',
        `${mode} hill-climber mode refused outbound network fetch`,
        'keyless and vcr modes must never contact external APIs',
      );
    }) as unknown as typeof fetch;
  }
  offlineFetchGuardDepth += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (onBlocked) offlineBlockedListeners.delete(onBlocked);
    offlineFetchGuardDepth = Math.max(0, offlineFetchGuardDepth - 1);
    if (offlineFetchGuardDepth === 0 && savedRealFetch !== null) {
      globalThis.fetch = savedRealFetch;
      savedRealFetch = null;
    }
  };
}

/**
 * Runs the bounded single-knob retrieval hill-climber with locked train/holdout isolation,
 * hard budget-ledger cap enforcement, and strict auto-revert.
 */
export async function runBlmHillClimber(opts: RunHillClimberOptions): Promise<HillClimberReport> {
  verifyHoldoutManifest(opts.manifest);
  const capUsd = assertHillClimberBudgetCap(opts.budgetCapUsd);
  const baselineProfile: BlmRetrievalKnobProfile = { ...(opts.baselineProfile ?? BLM_M23_BASELINE_PROFILE) };
  validateKnobProfile(baselineProfile);
  const baselineSha = knobProfileSha256(baselineProfile);

  const vcr = opts.vcrReplayer
    ?? (opts.vcrCassettePath ? VcrReplayer.fromFile(opts.vcrCassettePath, { strict: true }) : undefined);

  if (opts.mode === 'vcr') {
    if (!vcr) {
      throw new HillClimberGuardError(
        'VCR_STRICT_REQUIRED',
        'mode="vcr" requires vcrReplayer or vcrCassettePath',
        'supply a verified VCR cassette or strict VcrReplayer instance',
      );
    }
    if (!vcr.strict) {
      throw new HillClimberGuardError(
        'VCR_STRICT_REQUIRED',
        'mode="vcr" refuses a non-strict VcrReplayer (strict must be true to prevent silent live fallback)',
        'construct VcrReplayer with { strict: true }',
      );
    }
  } else if (opts.mode === 'keyless' && vcr && !vcr.strict) {
    throw new HillClimberGuardError(
      'VCR_STRICT_REQUIRED',
      'mode="keyless" refuses a non-strict VcrReplayer',
      'construct VcrReplayer with { strict: true }',
    );
  }

  const minNextSpend = opts.estimatedEvalCostUsd ?? 0;
  if (!Number.isFinite(minNextSpend) || minNextSpend < 0 || (opts.mode === 'paid' && minNextSpend <= 0)) {
    throw new HillClimberGuardError(
      'INVALID_BUDGET_CAP',
      opts.mode === 'paid'
        ? `paid mode requires a positive finite estimatedEvalCostUsd, got ${String(opts.estimatedEvalCostUsd)}`
        : 'estimatedEvalCostUsd must be finite and non-negative, got ' + String(minNextSpend),
      'pass a positive finite estimatedEvalCostUsd for paid runs',
    );
  }
  const holdoutEvalCost = opts.estimatedHoldoutEvalCostUsd ?? minNextSpend;
  if (!Number.isFinite(holdoutEvalCost) || holdoutEvalCost < 0 || (opts.mode === 'paid' && holdoutEvalCost <= 0)) {
    throw new HillClimberGuardError(
      'INVALID_BUDGET_CAP',
      opts.mode === 'paid'
        ? `paid mode requires a positive finite estimatedHoldoutEvalCostUsd, got ${String(holdoutEvalCost)}`
        : 'estimatedHoldoutEvalCostUsd must be finite and non-negative, got ' + String(holdoutEvalCost),
      'pass a positive finite estimatedHoldoutEvalCostUsd for paid runs',
    );
  }

  let effectiveCapUsd = capUsd;
  let paidBudgetRun: BudgetRun | undefined;
  if (opts.mode === 'paid') {
    const initialLedger = verifyHillClimberPaidLedger({
      ledgerPath: opts.budgetLedgerPath,
      budgetRunId: opts.budgetRunId,
      capUsd,
      minRemainingUsd: minNextSpend,
    });
    effectiveCapUsd = Math.min(capUsd, initialLedger.runBudgetUsd);
    paidBudgetRun = BudgetRun.join({
      runId: initialLedger.budgetRunId,
      ledgerPath: initialLedger.ledgerPath,
    });
  }

  let trackedSpendUsd = 0;

  const checkBudgetBeforeEval = (phase: 'train' | 'holdout', reserveHoldoutEvals = 0): boolean => {
    const neededUsd = phase === 'train'
      ? minNextSpend + holdoutEvalCost * reserveHoldoutEvals
      : holdoutEvalCost;
    if (opts.mode === 'paid') {
      const live = verifyHillClimberPaidLedger({
        ledgerPath: opts.budgetLedgerPath,
        budgetRunId: opts.budgetRunId,
        capUsd,
        allowExhausted: true,
      });
      if (live.remainingUsd <= 0 || live.remainingUsd < neededUsd - 1e-9) {
        return false;
      }
    }
    if (trackedSpendUsd + neededUsd > effectiveCapUsd + 1e-9) {
      return false;
    }
    return true;
  };

  const trainSet = new Set(opts.manifest.train_world_ids);
  const holdoutSet = new Set(opts.manifest.holdout_world_ids);
  // Physically isolate VCR cassette views by split so train search never holds holdout entries.
  const trainVcr = vcr ? vcr.filterExcludingNamespaces(holdoutSet) : undefined;
  const holdoutVcr = vcr ? vcr.filterExcludingNamespaces(trainSet) : undefined;

  const releaseOfflineFetch = opts.mode !== 'paid' ? acquireOfflineFetchGuard(opts.mode) : null;
  const paidTransportGuard = paidBudgetRun ? installPaidRequestGuard(paidBudgetRun) : null;

  try {
  const runGuardedEval = async (
    phase: 'train' | 'holdout',
    iteration: number,
    profile: BlmRetrievalKnobProfile,
  ): Promise<HillClimbEvaluation> => {
    const worldIds = phase === 'train'
      ? [...opts.manifest.train_world_ids]
      : [...opts.manifest.holdout_world_ids];
    const phaseVcr = phase === 'train' ? trainVcr : holdoutVcr;
    const trackBSettings = knobProfileToTrackBSettings(profile);
    if (phaseVcr) phaseVcr.reset();

    const stepEstUsd = phase === 'train' ? minNextSpend : holdoutEvalCost;
    let reservationId: string | null = null;
    let ledgerActualBefore = 0;
    if (paidBudgetRun) {
      ledgerActualBefore = paidBudgetRun.summary().actual_usd;
      try {
        reservationId = paidBudgetRun.reserve(stepEstUsd, `hill-climb:${phase}:iter=${iteration}`);
      } catch (e) {
        if (e instanceof BudgetExceededError) {
          throw new HillClimberGuardError('LEDGER_CAP_EXCEEDED', e.message, 'stop the hill-climb run without issuing further paid calls');
        }
        throw e;
      }
    }

    try {
      const res = await opts.evaluate({
        phase,
        iteration,
        profile,
        trackBSettings,
        worldIds,
        ...(phaseVcr ? { vcr: phaseVcr } : {}),
        ...(paidBudgetRun ? { budgetRun: paidBudgetRun } : {}),
      });
      assertValidHillClimbEvaluation(res, phase + '(iter=' + String(iteration) + ')');
      if (opts.mode === 'paid' && res.eval_spend_usd === undefined) {
        throw new HillClimberGuardError(
          'INVALID_METRICS',
          `${phase}(iter=${iteration}).eval_spend_usd is required in paid mode`,
          'return measured finite non-negative eval_spend_usd on every paid evaluation',
        );
      }
      assertSplitEvaluationIsolation(phase, res, trainSet, holdoutSet);
      const stepSpend = res.eval_spend_usd ?? 0;
      if (paidBudgetRun && reservationId) {
        const transportMetered = Math.max(0, paidBudgetRun.summary().actual_usd - ledgerActualBefore - stepEstUsd);
        const settleDelta = Math.max(0, stepSpend - transportMetered);
        paidBudgetRun.settle(reservationId, { usd: settleDelta });
        reservationId = null;
        trackedSpendUsd += Math.max(stepSpend, transportMetered);
      } else {
        trackedSpendUsd += stepSpend;
      }
      return res;
    } catch (err) {
      if (paidBudgetRun && reservationId) {
        // Fail closed: charge the reserved estimate when an evaluation fails so spend is never undercounted.
        try { paidBudgetRun.settle(reservationId, null); } catch { /* ignore double settle */ }
        reservationId = null;
      }
      throw err;
    }
  };

  // Gate baseline train evaluation BEFORE invoking the evaluator even once.
  if (!checkBudgetBeforeEval('train', 0)) {
    throw new HillClimberGuardError(
      'LEDGER_CAP_EXCEEDED',
      `baseline train evaluation estimate (${minNextSpend.toFixed(4)}) exceeds remaining budget cap (${effectiveCapUsd.toFixed(4)})`,
      'raise the estimate-to-budget headroom within the ceiling or lower evaluation cost',
    );
  }

  // Evaluate baseline on train split only.
  const baselineTrain = await runGuardedEval('train', 0, baselineProfile);
  let incumbentProfile: BlmRetrievalKnobProfile = { ...baselineProfile };
  let incumbentSha = baselineSha;
  let incumbentTrain: HillClimbEvaluation = baselineTrain;

  const visited = new Set<string>([baselineSha]);
  const steps: HillClimbStepRecord[] = [];
  const acceptedMutations: KnobDiffEntry[] = [];
  const maxIterations = opts.maxIterations ?? 20;
  let stoppedReason: HillClimberReport['stopped_reason'] = 'exhausted_candidates';

  const explicitProfileMode = opts.candidateProfiles !== undefined;
  const explicitQueueMode = opts.candidateQueue !== undefined;
  let queueCursor = 0;

  for (let iter = 1; iter <= maxIterations; iter++) {
    const reserveEvals = holdoutEvalCost > 0 ? 2 : 0;
    if (!checkBudgetBeforeEval('train', reserveEvals)) {
      stoppedReason = 'budget_cap_reached';
      break;
    }

    let candidateProfile: BlmRetrievalKnobProfile | null = null;
    let mutationDiff: KnobDiffEntry | null = null;

    if (explicitProfileMode) {
      if (queueCursor >= opts.candidateProfiles!.length) {
        stoppedReason = 'exhausted_candidates';
        break;
      }
      candidateProfile = opts.candidateProfiles![queueCursor++]!;
      mutationDiff = assertSingleKnobMutation(incumbentProfile, candidateProfile);
    } else if (explicitQueueMode) {
      while (queueCursor < opts.candidateQueue!.length) {
        const nextMut = opts.candidateQueue![queueCursor++]!;
        if (incumbentProfile[nextMut.knob] === nextMut.value) continue;
        const cand = applySingleKnobMutation(incumbentProfile, nextMut);
        const candSha = knobProfileSha256(cand);
        if (visited.has(candSha)) continue;
        candidateProfile = cand;
        mutationDiff = assertSingleKnobMutation(incumbentProfile, cand);
        break;
      }
      if (!candidateProfile) {
        stoppedReason = 'exhausted_candidates';
        break;
      }
    } else {
      const neighbors = generateSingleKnobNeighbors(incumbentProfile, visited);
      if (!neighbors.length) {
        stoppedReason = 'exhausted_candidates';
        break;
      }
      const next = neighbors[0]!;
      candidateProfile = next.profile;
      mutationDiff = assertSingleKnobMutation(incumbentProfile, candidateProfile);
    }

    const candidateSha = knobProfileSha256(candidateProfile);
    visited.add(candidateSha);

    let candidateTrain: HillClimbEvaluation;
    try {
      candidateTrain = await runGuardedEval('train', iter, candidateProfile);
    } catch (err) {
      if (err instanceof HillClimberGuardError && err.code === 'LEDGER_CAP_EXCEEDED') {
        stoppedReason = 'budget_cap_reached';
        break;
      }
      throw err;
    }
    const gate = evaluateAutoRevertGate({
      baseline: baselineTrain,
      incumbent: incumbentTrain,
      candidate: candidateTrain,
      requireImprovement: true,
      policy: opts.policy,
    });

    if (gate.accepted) {
      incumbentProfile = { ...candidateProfile };
      incumbentSha = candidateSha;
      incumbentTrain = candidateTrain;
      acceptedMutations.push(mutationDiff!);
    }

    steps.push({
      iteration: iter,
      mutation: mutationDiff!,
      candidate_profile_sha256: candidateSha,
      incumbent_profile_sha256_after: incumbentSha,
      decision: gate.accepted ? 'accepted' : 'reverted',
      revert_reasons: gate.revert_reasons,
      metrics: candidateTrain,
      accuracy_delta_vs_incumbent: gate.accuracy_delta_vs_incumbent,
      cost_delta_pct_vs_incumbent: gate.cost_delta_pct_vs_incumbent,
      cost_delta_pct_vs_baseline: gate.cost_delta_pct_vs_baseline,
      latency_delta_pct_vs_incumbent: gate.latency_delta_pct_vs_incumbent,
      latency_delta_pct_vs_baseline: gate.latency_delta_pct_vs_baseline,
    });

    if (trackedSpendUsd >= effectiveCapUsd - 1e-9 && iter < maxIterations) {
      stoppedReason = 'budget_cap_reached';
      break;
    }
    if (iter === maxIterations) {
      stoppedReason = 'max_iterations';
    }
  }

  // Final promotion verification on the locked ~30% holdout split ONLY after search finishes.
  let holdoutVerification: HoldoutVerificationResult;
  let promoted = false;
  let revertedToBaseline = false;
  let finalProfile: BlmRetrievalKnobProfile = { ...baselineProfile };
  let finalSha = baselineSha;

  const trainChanged = incumbentSha !== baselineSha;
  if (!trainChanged && !opts.verifyHoldoutWhenUnchanged) {
    holdoutVerification = {
      ran: false,
      decision: 'skipped_no_train_gain',
      revert_reasons: [],
      holdout_world_ids: [...opts.manifest.holdout_world_ids],
      baseline_metrics: null,
      candidate_metrics: null,
      accuracy_delta: null,
      cost_delta_pct: null,
      latency_delta_pct: null,
    };
  } else if (!checkBudgetBeforeEval('holdout')) {
    stoppedReason = 'budget_cap_reached';
    promoted = false;
    revertedToBaseline = trainChanged;
    finalProfile = { ...baselineProfile };
    finalSha = baselineSha;
    holdoutVerification = {
      ran: false,
      decision: trainChanged ? 'reverted' : 'skipped_no_train_gain',
      revert_reasons: trainChanged ? ['budget_cap_reached'] : [],
      holdout_world_ids: [...opts.manifest.holdout_world_ids],
      baseline_metrics: null,
      candidate_metrics: null,
      accuracy_delta: null,
      cost_delta_pct: null,
      latency_delta_pct: null,
    };
  } else {
    let holdoutBase: HillClimbEvaluation | null = null;
    let holdoutCand: HillClimbEvaluation | null = null;
    let holdoutBudgetExhausted = false;
    try {
      holdoutBase = await runGuardedEval('holdout', steps.length + 1, baselineProfile);
      if (trainChanged && !checkBudgetBeforeEval('holdout')) {
        holdoutBudgetExhausted = true;
      } else {
        holdoutCand = trainChanged
          ? await runGuardedEval('holdout', steps.length + 2, incumbentProfile)
          : holdoutBase;
      }
    } catch (err) {
      if (err instanceof HillClimberGuardError && err.code === 'LEDGER_CAP_EXCEEDED') {
        holdoutBudgetExhausted = true;
      } else {
        throw err;
      }
    }
    if (holdoutBudgetExhausted || !holdoutBase || !holdoutCand) {
      stoppedReason = 'budget_cap_reached';
      promoted = false;
      revertedToBaseline = trainChanged;
      finalProfile = { ...baselineProfile };
      finalSha = baselineSha;
      holdoutVerification = {
        ran: false,
        decision: trainChanged ? 'reverted' : 'skipped_no_train_gain',
        revert_reasons: trainChanged ? ['budget_cap_reached'] : [],
        holdout_world_ids: [...opts.manifest.holdout_world_ids],
        baseline_metrics: holdoutBase,
        candidate_metrics: null,
        accuracy_delta: null,
        cost_delta_pct: null,
        latency_delta_pct: null,
      };
    } else {

      const minHoldoutGain = opts.minHoldoutGain ?? 0;
      if (!Number.isFinite(minHoldoutGain)) {
        throw new HillClimberGuardError('INVALID_METRICS', 'minHoldoutGain must be finite, got ' + String(minHoldoutGain), 'pass a finite minHoldoutGain');
      }
      const holdoutGate = evaluateAutoRevertGate({
        baseline: holdoutBase,
        incumbent: holdoutBase,
        candidate: holdoutCand,
        requireImprovement: false,
        policy: opts.policy,
      });

      const holdoutReasons = [...holdoutGate.revert_reasons];
      if (
        trainChanged &&
        holdoutGate.accuracy_delta_vs_incumbent < minHoldoutGain - 1e-12 &&
        !holdoutReasons.includes('accuracy_regression')
      ) {
        holdoutReasons.push('accuracy_regression');
      }

      if (trainChanged && holdoutReasons.length === 0) {
        promoted = true;
        revertedToBaseline = false;
        finalProfile = { ...incumbentProfile };
        finalSha = incumbentSha;
        holdoutVerification = {
          ran: true,
          decision: 'promoted',
          revert_reasons: [],
          holdout_world_ids: [...opts.manifest.holdout_world_ids],
          baseline_metrics: holdoutBase,
          candidate_metrics: holdoutCand,
          accuracy_delta: holdoutGate.accuracy_delta_vs_incumbent,
          cost_delta_pct: holdoutGate.cost_delta_pct_vs_baseline,
          latency_delta_pct: holdoutGate.latency_delta_pct_vs_baseline,
        };
      } else {
        promoted = false;
        revertedToBaseline = trainChanged;
        finalProfile = { ...baselineProfile };
        finalSha = baselineSha;
        holdoutVerification = {
          ran: true,
          decision: trainChanged ? 'reverted' : 'skipped_no_train_gain',
          revert_reasons: holdoutReasons,
          holdout_world_ids: [...opts.manifest.holdout_world_ids],
          baseline_metrics: holdoutBase,
          candidate_metrics: holdoutCand,
          accuracy_delta: holdoutGate.accuracy_delta_vs_incumbent,
          cost_delta_pct: holdoutGate.cost_delta_pct_vs_baseline,
          latency_delta_pct: holdoutGate.latency_delta_pct_vs_baseline,
        };
      }
    }
  }

  return {
    schema: HILL_CLIMBER_SCHEMA,
    mode: opts.mode,
    split_manifest: opts.manifest,
    baseline_profile: baselineProfile,
    baseline_profile_sha256: baselineSha,
    train_incumbent_profile: incumbentProfile,
    train_incumbent_profile_sha256: incumbentSha,
    final_profile: finalProfile,
    final_profile_sha256: finalSha,
    promoted,
    reverted_to_baseline: revertedToBaseline,
    accepted_mutations: acceptedMutations,
    baseline_train_metrics: baselineTrain,
    train_incumbent_metrics: incumbentTrain,
    final_train_metrics: revertedToBaseline ? baselineTrain : incumbentTrain,
    steps,
    holdout_verification: holdoutVerification,
    stopped_reason: stoppedReason,
    internal_budget: {
      cap_usd: effectiveCapUsd,
      tracked_spend_usd: trackedSpendUsd,
      ledger_path: opts.budgetLedgerPath ?? null,
      budget_run_id: opts.budgetRunId ?? null,
    },
    vcr_cassette_sha256: vcr ? vcr.cassette.footer.cassette_sha256 : null,
  };
  } finally {
    if (paidTransportGuard) paidTransportGuard.uninstall();
    if (releaseOfflineFetch) releaseOfflineFetch();
  }
}

// ---------------------------------------------------------------------------
// Deterministic keyless + VCR dry-run harness for CI verification ($0 API)
// ---------------------------------------------------------------------------

export interface KeylessDryRunOptions {
  worldCount?: number;
  splitSeed?: string;
  vcrCassettePath?: string;
  outputDir?: string;
  capUsd?: number;
  maxIterations?: number;
}

export interface KeylessDryRunResult {
  report: HillClimberReport;
  public_summary: PublicHillClimbSummary;
  cassette_sha256: string;
  network_fetches_blocked: number;
}

/**
 * Deterministic keyless dry-run exercising real BLM world generation, locked 70/30
 * holdout split, VCR record + strict replay, single-knob search, and holdout verification
 * under a blocking fetch guard (0 outbound network calls, $0 API spend).
 */
export async function runKeylessHillClimbDryRun(opts: KeylessDryRunOptions = {}): Promise<KeylessDryRunResult> {
  const capUsd = assertHillClimberBudgetCap(opts.capUsd);
  const worldCount = Math.max(4, opts.worldCount ?? 7);
  const splitSeed = opts.splitSeed ?? 'blm-m23-keyless-dryrun-v1';
  const maxIterations = opts.maxIterations ?? 4;

  let blockedFetches = 0;
  const releaseFetchGuard = acquireOfflineFetchGuard('keyless', () => {
    blockedFetches += 1;
  });

  try {
    const worlds = Array.from({ length: worldCount }, (_, i) =>
      generateBlmWorld({
        worldId: `blm-dry-${String(i + 1).padStart(2, '0')}`,
        split: 'dev',
        seed: 20261206 + i * 31,
        sessionCount: 16,
        targetTokensPerSession: 180,
      }),
    );
    const worldById = new Map(worlds.map(w => [w.world_id, w]));
    const manifest = createLockedHoldoutSplit({
      worldIds: worlds.map(w => w.world_id),
      splitSeed,
      holdoutFraction: DEFAULT_HOLDOUT_FRACTION,
    });

    // Load or deterministically record a VCR cassette for saved tool responses over these worlds.
    let replayer: VcrReplayer;
    if (opts.vcrCassettePath && existsSync(opts.vcrCassettePath)) {
      replayer = VcrReplayer.fromFile(opts.vcrCassettePath, { strict: true });
    } else {
      const recorder = new VcrRecorder({
        cassetteId: `blm-m23-dryrun-${splitSeed}`,
        namespace: 'blm-m23-dryrun',
        metadata: { split_manifest_sha256: manifest.manifest_sha256, world_count: worlds.length },
        filePath: opts.vcrCassettePath,
        nowIso: () => '2026-12-06T00:00:00.000Z',
        clockMs: () => 0,
      });
      for (const w of worlds) {
        const s3Qs = w.questions.filter(q => q.stratum === 'S3' || q.stratum === 'S4');
        for (const q of s3Qs) {
          await recorder.recordCall(
            'query',
            { world_id: w.world_id, question_id: q.question_id, stratum: q.stratum },
            () => JSON.stringify({
              world_id: w.world_id,
              question_id: q.question_id,
              stratum: q.stratum,
              gold_sessions: q.gold_sessions,
              has_aliases: (q.entity_aliases?.length ?? 0) > 0,
              s4_changed: q.s4_changed === true,
            }),
            { namespace: w.world_id, scope: q.question_id },
          );
        }
      }
      const cassette = recorder.finalize(opts.vcrCassettePath);
      replayer = VcrReplayer.fromCassette(cassette, { strict: true });
    }

    const report = await runBlmHillClimber({
      mode: opts.vcrCassettePath ? 'vcr' : 'keyless',
      manifest,
      vcrReplayer: replayer,
      budgetCapUsd: capUsd,
      maxIterations,
      candidateQueue: [
        { knob: 'search.alias_token_hop', value: true },
        { knob: 'search.diverse_pool_depth', value: 40 },
        { knob: 'search.reranker.top_n_in', value: 80 },
        { knob: 'search.searchLimit', value: 50 },
      ],
      evaluate: async ({ profile, worldIds, vcr }) => {
        const perWorld: Record<string, number> = {};
        let s3Hits = 0;
        let s3Total = 0;
        let s4Hits = 0;
        let s4Total = 0;
        let totalHits = 0;
        let totalQs = 0;

        for (const wid of worldIds) {
          const world = worldById.get(wid)!;
          const targetQs = world.questions.filter(q => q.stratum === 'S3' || q.stratum === 'S4');
          let wHits = 0;
          for (const q of targetQs) {
            const payload = JSON.parse(
              await vcr!.call('query', { world_id: wid, question_id: q.question_id, stratum: q.stratum }, {
                namespace: wid,
                scope: q.question_id,
              }),
            ) as { stratum: BlmStratum; has_aliases: boolean; s4_changed: boolean };

            let correct = false;
            if (payload.stratum === 'S3') {
              s3Total += 1;
              correct = profile['search.alias_token_hop'] || !payload.has_aliases;
              if (correct) s3Hits += 1;
            } else {
              s4Total += 1;
              correct = !payload.s4_changed || profile['search.diverse_pool_depth'] !== 'off';
              if (correct) s4Hits += 1;
            }
            if (correct) wHits += 1;
          }
          perWorld[wid] = targetQs.length ? wHits / targetQs.length : 1;
          totalHits += wHits;
          totalQs += targetQs.length;
        }

        // Model deterministic cost/latency effects of reranker/searchLimit knobs.
        const costMultiplier = profile['search.reranker.top_n_in'] >= 80 ? 1.35 : 1.04;
        const latencyMultiplier = profile['search.searchLimit'] >= 50 ? 1.32 : 1.05;

        return {
          world_ids: [...worldIds],
          overall_accuracy: totalQs ? totalHits / totalQs : 0,
          mean_cost_usd: 0.05 * costMultiplier,
          mean_latency_ms: 400 * latencyMultiplier,
          eval_spend_usd: 0,
          by_stratum: {
            S3: s3Total ? s3Hits / s3Total : 0,
            S4: s4Total ? s4Hits / s4Total : 0,
          },
          per_world: perWorld,
        };
      },
    });

    const publicSummary = toPublicHillClimbSummary(report);
    if (opts.outputDir) {
      mkdirSync(opts.outputDir, { recursive: true });
      writeFileSync(join(opts.outputDir, 'public-summary.json'), JSON.stringify(publicSummary, null, 2) + '\n');
    }

    return {
      report,
      public_summary: publicSummary,
      cassette_sha256: replayer.cassette.footer.cassette_sha256,
      network_fetches_blocked: blockedFetches,
    };
  } finally {
    releaseFetchGuard();
  }
}

export interface ParsedHillClimberCliArgs {
  keyless: boolean;
  paid: boolean;
  vcrCassettePath?: string;
  outputDir?: string;
  capUsd: number;
  maxIterations: number;
  splitSeed: string;
  worldCount: number;
  budgetRunId?: string;
  budgetLedgerPath?: string;
}

export function parseHillClimberCliArgs(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): ParsedHillClimberCliArgs {
  const flag = (name: string): string | undefined => {
    const eq = argv.find(a => a.startsWith(`--${name}=`));
    if (eq) return eq.slice(name.length + 3);
    const idx = argv.indexOf(`--${name}`);
    return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : undefined;
  };
  const keyless = argv.includes('--keyless');
  const paid = argv.includes('--paid');
  if (keyless && paid) {
    throw new HillClimberGuardError(
      'INVALID_BUDGET_CAP',
      'cannot combine --keyless and --paid in one hill-climber run',
      'pass either --keyless for dry-run CI verification or --paid with a SQLite budget run',
    );
  }
  const rawCap = flag('cap-usd');
  const capUsd = assertHillClimberBudgetCap(rawCap !== undefined ? Number(rawCap) : undefined);
  const rawIters = flag('max-iterations');
  const maxIterations = rawIters !== undefined ? Number(rawIters) : 4;
  if (!Number.isInteger(maxIterations) || maxIterations < 1) {
    throw new Error(`--max-iterations must be a positive integer, got ${String(rawIters)}`);
  }
  const rawWorlds = flag('worlds');
  const worldCount = rawWorlds !== undefined ? Number(rawWorlds) : 7;
  if (!Number.isInteger(worldCount) || worldCount < 2) {
    throw new Error(`--worlds must be an integer >= 2, got ${String(rawWorlds)}`);
  }
  const budgetOpts = budgetOptionsFrom(argv, env);
  return {
    keyless: keyless || !paid,
    paid,
    vcrCassettePath: flag('vcr-cassette'),
    outputDir: flag('output'),
    capUsd,
    maxIterations,
    splitSeed: flag('split-seed') ?? 'blm-m23-keyless-dryrun-v1',
    worldCount,
    budgetRunId: flag('budget-run-id'),
    budgetLedgerPath: flag('budget-ledger') ?? budgetOpts.ledgerPath,
  };
}

if (import.meta.main) {
  const args = parseHillClimberCliArgs(process.argv.slice(2));
  if (args.paid) {
    verifyHillClimberPaidLedger({
      ledgerPath: args.budgetLedgerPath,
      budgetRunId: args.budgetRunId,
      capUsd: args.capUsd,
    });
    console.error('hill-climber paid execution requires wiring an experiment evaluator via runBlmHillClimber(); use --keyless for deterministic dry-run');
    process.exit(2);
  }
  const result = await runKeylessHillClimbDryRun({
    worldCount: args.worldCount,
    splitSeed: args.splitSeed,
    vcrCassettePath: args.vcrCassettePath,
    outputDir: args.outputDir,
    capUsd: args.capUsd,
    maxIterations: args.maxIterations,
  });
  console.log(JSON.stringify(result.public_summary, null, 2));
}
