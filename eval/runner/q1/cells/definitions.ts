/**
 * Q1 cell definitions (PLAN §7, preregistration docs/benchmarks/2026-10-06-scoreboard-preregistration.md).
 *
 * A cell is one system x configuration x set: one ingest realization per
 * conversation and one retrieval per question per policy, from which every
 * arm of the cell is derived. Each arm reports into one scoreboard cell
 * (`cells/<arm cell_id>/` in a receipt, eval/runner/scoreboard.ts).
 *
 *   CellDefinition   schema `gbrain-evals/q1-cell/v1` (eval/runner/q1/cells/schema.json):
 *     id             execution id, `<set>.<system>.<configuration>[.r<n>]`
 *     set, block     the set the cell selects questions from and the spend block it is charged to
 *     benchmark, split, selection, exclusions
 *                    which questions run: the split's conversations, then the selection
 *                    recipe (seeded, executed at run time so sealed ids never live here);
 *                    preregistered exclusions still run and are reported apart
 *     system         a kind id from eval/systems/kinds.json; `runner` says whether it is a
 *                    protocol v1 shim (one VM per conversation shard) or in process
 *     configuration  shipped-defaults | full-surface | recipe | common | common-embedder | baseline
 *     arms[]         ArmDefinition: mode (packed, native-default, own-answer, agent,
 *                    full-context, retrieval-only), policy, budget, readers and replicates,
 *                    the frontier-judge scope and the judge-repeat scope
 *     estimate       planned dollars, computed by `estimateCell` from the per-call prices in
 *                    eval/runner/budget-ledger.ts and the manifest's stated token assumptions
 *
 * `bun eval/runner/q1/cells/definitions.ts` regenerates q1-cells.json (the
 * manifest every `bun eval/runner/q1/cell.ts` command reads); a test fails when
 * the committed file is stale. A campaign manifest references a cell by its
 * `id` and a scoreboard cell by its arm `cell_id`.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CHAT_PRICE_OVERRIDES, type ChatPrice } from '../../budget-ledger.ts';
import { lookupEmbeddingPrice } from '../../../../node_modules/gbrain/src/core/embedding-pricing.ts';
import { FRONTIER_READERS, READER_WINDOWS } from '../../systems/baselines.ts';
import type { Outcome } from '../../memory-qa/outcomes.ts';
import { BG1_DEV_ALIAS_CONVERSATIONS, BG1_DEV_ALIAS_MISSPELLING_QUESTIONS, BG1_N_FINAL, BG1C_N_FINAL, BG1C2_N_FINAL, BGW_WORLDS_PER_WEEK, bgwSlotOf } from '../../memory-qa/bg1-names.ts';

export const CELL_SCHEMA = 'gbrain-evals/q1-cell/v1';
export const MANIFEST_SCHEMA = 'gbrain-evals/q1-cell-manifest/v1';
export const MANIFEST_PATH = resolve(import.meta.dir, 'q1-cells.json');
export const SCHEMA_PATH = resolve(import.meta.dir, 'schema.json');
export const PREREGISTRATION = 'docs/benchmarks/2026-10-06-scoreboard-preregistration.md';

export type Q1SetId = 'S1' | 'S1-sweep' | 'S2a' | 'S2b' | 'S3' | 'S4' | 'S4-slice' | 'S5' | 'S3-smoke' | 'S3-smoke-default' | 'S2b-ingest';
/** F6's own set (eval/runner/q1/cells/f6.ts): the D8 long-history reserve. */
export type SetId = Q1SetId | 'D8' | RS1SetId | BG1SetId | BG1CSetId | BG1C2SetId | SotaSetId | WeeklyLineSetId | CS1SetId;
/** RS1's sets (eval/runner/q1/cells/rs1.ts): the sealed set and stage 1's two public dev conversations. */
export type RS1SetId = 'RS1' | 'RS1-dev2';
/** BG1's sets (eval/runner/q1/cells/bg1.ts): the sealed changing-facts set, its full-context worlds and stage 1's three public dev worlds. */
export type BG1SetId = 'BG1' | 'BG1-fc10' | 'BG1-dev3';
/** BG1-C's sets (eval/runner/q1/cells/bg1c.ts): the sealed confirmation set and its one-world smoke on public dev world bg1-dev-01. */
export type BG1CSetId = 'BG1C' | 'BG1C-dev1';
/** BG1-C2's sets (eval/runner/q1/cells/bg1c2.ts): the fresh 40-world sealed confirmation set on v0.60.809.0 and its one-world smoke on bg1-dev-01. */
export type BG1C2SetId = 'BG1C2' | 'BG1C2-dev1';
/**
 * The weekly outcome line's sets (weekly-line.ts): one week's Set W worlds (BGW, or BGW-long for a W1-long batch), the pilot on
 * public dev world bg1-dev-01 (R111) and the grep agent's judge check on public dev worlds bg1-dev-02 and bg1-dev-03 (R78), and
 * the same two on the long public dev worlds ahead of a W1-long block (bg1-dev-long-01, and bg1-dev-long-02 and -03) and on
 * the alias public dev worlds of changing-facts-gen@3 (bg1-dev-alias-01, and bg1-dev-alias-02 and -03), and the alias
 * pilot's stage 2 on all three alias worlds, asking only their misspelling questions (BGW-misspell-alias).
 */
export type WeeklyLineSetId = 'BGW' | 'BGW-long' | 'BGW-pilot' | 'BGW-judge' | 'BGW-pilot-long' | 'BGW-judge-long' | 'BGW-pilot-alias' | 'BGW-judge-alias' | 'BGW-misspell-alias';
/**
 * The cost-and-speed experiment's sets (cs1.ts): the ten counted public dev worlds bg1-dev-01 to -10, the paid pilot on
 * bg1-dev-11 and the keyless capacity check on bg1-dev-12.
 */
export type CS1SetId = 'CS1' | 'CS1-pilot' | 'CS1-capacity';
/** The SOTA loop's sets (generateSotaDevCells, generateSotaLeaderCells). */
export type SotaSetId = 'SOTA-dev' | 'SOTA-leader-beam' | 'SOTA-leader-lme';
export type Q1BlockId = 'T1' | 'T2-S2a' | 'T2-S2b' | 'T2-S3' | 'T2-S4-S5';
/** F6's spend blocks (eval/runner/q1/cells/f6.ts), charged to F6's own cap; F6-P1 is the particle-1 add-on's (GBEV-31). */
export type F6BlockId = 'F6-S1' | 'F6-T2' | 'F6-D8' | 'F6-S4' | 'F6-dry' | 'F6-P1';
/** RS1's spend blocks (eval/runner/q1/cells/rs1.ts): stage 1 and the counted cells. */
export type RS1BlockId = 'RS1-S1' | 'RS1';
/** BG1's spend blocks (eval/runner/q1/cells/bg1.ts): stage 1 and the counted cells. */
export type BG1BlockId = 'BG1-S1' | 'BG1';
/** BG1-C's spend blocks (eval/runner/q1/cells/bg1c.ts): the smoke and the counted cells. */
export type BG1CBlockId = 'BG1C-smoke' | 'BG1C';
/** BG1-C2's spend blocks (eval/runner/q1/cells/bg1c2.ts): the smoke and the counted cells. */
export type BG1C2BlockId = 'BG1C2-smoke' | 'BG1C2';
/** The SOTA loop's spend blocks: the dev test and the leader cache, each its own paid window and ledger run. */
export type SotaBlockId = 'SOTA-dev' | 'SOTA-leader';
export type BN10BlockId = 'BN10-dry' | 'BN10' | 'BN10-agent-dry' | 'BN10-agent' | 'BN10-agent-particle' | 'BN10-agent-particle-dry';
export type WeeklyLineBlockId = 'BGW' | 'BGW-pilot' | 'BGW-judge';
/** The cost-and-speed experiment's spend blocks (cs1.ts): the counted cells, the paid pilot and the keyless capacity check. */
export type CS1BlockId = 'CS1' | 'CS1-pilot' | 'CS1-capacity';
export type BlockId = Q1BlockId | F6BlockId | RS1BlockId | BG1BlockId | BG1CBlockId | BG1C2BlockId | SotaBlockId | BN10BlockId | WeeklyLineBlockId | CS1BlockId;
export type Split = 'dev' | 'sealed' | 'all';

export type Selection =
  | { kind: 'all' }
  /** `per_conversation` questions from every conversation, round-robin over categories, each category in sha256(seed, id) order. */
  | { kind: 'per-conversation'; per_conversation: number; seed: string }
  /** `limit` questions round-robin over strata (category, or conversation then category), each stratum in sha256(seed, id) order; `min` reserves a floor per category first. */
  | { kind: 'stratified'; limit: number; stratify: 'category' | 'conversation-category'; seed: string; min?: Record<string, number> }
  /** The shootout's slice: `selectQuestions(questions, limit, seed)` from eval/runner/memory-qa/run.ts. */
  | { kind: 'shootout-slice'; limit: number; seed: number }
  /** Exactly these question ids, which every one must be in the loaded split; dev ids only, since sealed ids never live in a manifest. */
  | { kind: 'ids'; ids: string[] };

export type ArmMode = 'packed' | 'native-default' | 'own-answer' | 'agent' | 'full-context' | 'retrieval-only';

/**
 * F6: the retrieval an arm's policy names exactly, so arms of one cell retrieve apart: the op (gbrain query or recall),
 * its arguments, and the six-key search overlay the shim applies before the call (eval/systems/gbrain-defaults/shim.py
 * f6_policy). Q1 arms carry none and keep their mode's policy.
 */
export interface RetrievalIdentity {
  op: 'query' | 'recall';
  args: Record<string, number | boolean>;
  overlay: Record<string, boolean | string>;
}
export const OVERLAY_KEYS = ['search.evidence_date_header', 'search.evidence_titles', 'search.fact_source_pages', 'search.query_budget_unit', 'search.query_facts_block', 'search.saved_facts_supersede'] as const;
const RETRIEVAL_ARGS: Record<RetrievalIdentity['op'], readonly string[]> = { query: ['limit', 'autocut', 'expand', 'token_budget'], recall: ['budget_tokens'] };
const canonicalJson = (v: unknown): string => Array.isArray(v) ? `[${v.map(canonicalJson).join(',')}]`
  : v && typeof v === 'object' ? `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`).join(',')}}` : JSON.stringify(v);
/** sha256 of an identity's canonical JSON, the overlay's included. */
export const retrievalSha = (r: RetrievalIdentity) => createHash('sha256').update(canonicalJson(r)).digest('hex');
/**
 * The key an arm's retrievals are staged under (`<question>|<key>`): its policy mode, or for an arm with a retrieval
 * identity `<mode>@<op>-<12 hex of its identity hash>`, so two arms share a retrieval only when they name the same one.
 */
export function policyKey(a: Pick<ArmDefinition, 'policy' | 'retrieval'>): string | null {
  if (!a.policy) return null;
  return a.retrieval ? `${a.policy}@${a.retrieval.op}-${retrievalSha(a.retrieval).slice(0, 12)}` : a.policy;
}

export interface ArmDefinition {
  id: string;
  /** The scoreboard cell this arm writes: `<cell id>.<arm id>`. */
  cell_id: string;
  /** The scoreboard set (cohort) the arm reports into; a sub-selection gets its own set (S1-sweep, S4-slice). */
  set: SetId;
  arm: 'component' | 'whole-system' | 'diagnostic';
  mode: ArmMode;
  policy: 'fixed-evidence' | 'vendor-default' | null;
  /** F6 arms: the exact retrieval this arm's policy sends (RetrievalIdentity); absent on every Q1 arm. */
  retrieval?: RetrievalIdentity;
  budget: number | null;
  /** Own-answer arms: which answer route (gbrain `synthesize` or `think`). */
  variant?: 'synthesize' | 'think';
  /** A sub-selection of the cell's questions; null runs them all. */
  questions: Selection | null;
  readers: string[];
  reader_replicates: Record<string, number>;
  /**
   * Frontier judges re-judging this arm's answers (replicate 0) under their own instrument ids: every answer of `readers`
   * (null: every reader), or a seeded sample of `sample` questions. With `per_reader` (RS1) each answer gets exactly one
   * frontier judge, `judge_by_reader[its reader]` where the arm carries its own map (RS1's R78 map, rs1.ts rs1JudgeOf),
   * else frontierJudgeOf(its reader); `judges` is the derived set of those judges, and `settings` pins every one of
   * their calls (PER_READER_JUDGE_SETTINGS), required with a map.
   */
  frontier: { judges: string[]; readers: string[] | null; sample: number | null; per_reader?: true; judge_by_reader?: Record<string, string>; settings?: JudgeSettings } | null;
  /** Judge-only repeats on fixed answers (eval/runner/judge-repeat.ts), planned here, run after the cell. */
  judge_repeats: { count: number; readers: string[] | null } | null;
  label: string;
  anchor?: boolean;
}

export interface CellEstimate { usd: number; lines: Record<string, number> }

export interface CellDefinition {
  schema: typeof CELL_SCHEMA;
  id: string;
  set: SetId;
  block: BlockId;
  benchmark: string;
  split: Split;
  selection: Selection;
  exclusions: Array<{ question_id: string; reason: string }>;
  system: string;
  configuration: string;
  runner: 'shim' | 'in-process';
  /** 1 for the counted realization; 2 for the disclosed LoCoMo ingestion replicate. */
  ingest_replicate: number;
  effort: 'medium';
  canonical_instrument: string;
  /**
   * False when no answer gets the canonical instrument's judge, so each answer's one grade is its per-reader gating judge:
   * BG1-C (BG1's descriptive gemini-3.8-flash view) and the SOTA loop's dev and leader cells (LongMemEval-S's gpt-4o and
   * BEAM-1M's gpt-4.1-mini). Absent on every other cell, whose answers all get the canonical judge.
   */
  descriptive_view?: false;
  /** Write-start-to-queryable probes: the last session plus `sample` sessions per conversation, seeded. */
  probes: { sample: number; seed: string; /** Probe only this many seeded conversations (null: all). */ conversations?: number | null;
    /**
     * Cost and speed (docs/benchmarks/2026-11-24-cost-speed-preregistration.md): hold the last N sessions back from the bulk
     * import; `sample` then picks bulk-import probes from the rest, and after the import each held-back session is written
     * on an idle system as a counted write-to-queryable probe, behind a probe-label calibration window. Absent: no held-back probes.
     */
    held_back?: number };
  /**
   * Cost and speed: the CS1 worlds whose stack stays up with no traffic after its questions, for `ms` (one cycle of the
   * system's longest scheduled background job, held between `min_ms` and `max_ms`), and the scheduled jobs that set it,
   * each with its shipped cadence in minutes (null when it runs on an event, not a schedule) and where that was read.
   * Absent: no idle window.
   */
  idle_window?: { worlds: string[]; ms: number; min_ms: number; max_ms: number; jobs: Array<{ job: string; cadence_minutes: number | null; source: string; trigger?: string }> };
  /** Cost and speed: sample the stack's resident memory and disk after the bulk import drains, through the probes, the questions and the idle window. Absent: no hosting samples. */
  hosting_samples?: true;
  /**
   * How answers are graded. `key-match` (cost and speed): no model judges any answer; each is scored after the run by
   * the changing-facts battleground's deterministic matcher (eval/runner/bg1/match.ts), so the cell has no canonical
   * judge (descriptive_view false) and no arm has frontier judges or judge repeats. Absent: model judges grade answers.
   */
  scoring?: 'key-match';
  /** Dev smoke cells: only these conversations of the split run (the set's `only_conversations`). */
  only_conversations?: string[];
  /** Ingest probes: write only the first N sessions of each conversation (a fixed fraction, for a system too slow or costly to ingest whole on a smoke). */
  ingest_sessions?: number;
  /** VM units: conversations per launch (a shim cell on S1 launches one VM per conversation). */
  shards: number;
  expected_hours: number;
  /** Stack or in-process F6 launch environment and config (`GBRAIN_FULL_SURFACE=1` for gbrain's full-surface cell; `in-process` for in-process F6 agent cells). */
  launch?: { env: Record<string, string>; config: 'recipe' | 'common' | 'shipped-0.31' | 'observations' | 'read-route' | 'in-process' };
  /**
   * RS1, BG1 and BG1-C: the cell's conversations are the custodian's kept list (eval/runner/memory-qa/corpus.ts rs1Kept, bg1Kept),
   * in slot order, and launch unit (shard) i runs kept conversations i x kept_units to (i + 1) x kept_units - 1. A Set W cell
   * too long for one VM splits its week's worlds the same way (weeklyUnitWorlds), and its expected_hours are one unit's.
   */
  kept_units?: number;
  /** Shim cells: tar the stack's named volumes into the realization once ingest is complete (the launcher sets SHOOTOUT_SNAPSHOT_DIR). */
  snapshot_command?: string;
  /** Shim cells: load that snapshot into a fresh stack before a resumed cell runs (the launcher sets SHOOTOUT_RESTORE_DIR). */
  restore_command?: string;
  arms: ArmDefinition[];
  estimate: CellEstimate;
  /** Each launch unit's lease when it is set apart from the estimate per shard (LEASE_OVERRIDES, A20), and why. */
  lease?: { usd: number; basis: string };
  /** A23: the cell's runs answer again every answer with one of `outcomes` (default harness_invalid) recorded before this instant (REANSWER_OVERRIDES), and why. */
  reanswer_invalid_before?: { at: string; basis: string; outcomes?: Outcome[] };
  /**
   * Set W cells (the weekly outcome line, weekly-line.ts): the week the cell runs, its Tuesday launch, its world end (the
   * Sunday before), the Set W batch its worlds come from and the worlds themselves in slot order. Required on a bgw cell
   * and absent on every other.
   */
  week?: { launch: string; world_end: string; batch: string; worlds: string[] };
  /** The weekly line's gbrain cell: the gbrain release and commit it runs, the newest release on gbrain's master at launch. */
  gbrain_build?: { release: string; commit: string };
  /** Verified read-only brain-snapshot reuse for an in-process gbrain-defaults cell (e.g. bn10-agent-particle reusing bn10-agent's verified v0.60.793.0 brain build). */
  brain_snapshot_reuse?: { source_cell: string; read_only: true };
  /** A23: these shards rerun their conversations fresh, never using or carrying from a realization ingested before this instant (FRESH_OVERRIDES), and why. */
  fresh_before?: { at: string; shards: number[]; basis: string };
}

export interface SetFacts {
  id: SetId; benchmark: string; split: Split; questions: number; conversations: number; corpus_tokens: number; messages: number;
  block: BlockId; selection: Selection; exclusions: Array<{ question_id: string; reason: string }>; role: 'headline' | 'public' | 'smoke'; exposure: 'E0' | 'E2' | 'E3'; label: string;
  /** Smoke sets: the dev conversations that run (the rest of the split is never loaded). */
  only_conversations?: string[];
  /** Sessions per conversation, where an ingest probe writes a prefix of them. */
  sessions?: number;
}

export interface Manifest {
  schema: typeof MANIFEST_SCHEMA;
  generated_by: string;
  preregistration: string;
  readers: string[];
  effort: 'medium';
  prices: Record<string, { input: number; output: number; cache_read?: number; cache_write?: number }>;
  assumptions: typeof ASSUMPTIONS;
  sets: SetFacts[];
  blocks: Array<{ id: BlockId; label: string; plan_usd: number; estimate_usd: number; cap_usd: number }>;
  cells: CellDefinition[];
  /** Paid dev smokes (`generateSmokeCells`): dev conversations only, outside every block total. */
  smoke_cells: CellDefinition[];
  /** Cells outside the counted list, the block totals and the publication, run only by a unit-selection campaign that names them (F6's particle-1 add-on, A6). */
  addon_cells?: CellDefinition[];
  /** Q1's manifest: the SOTA loop's rates behind its addon_cells' estimates. */
  sota_assumptions?: typeof SOTA_ASSUMPTIONS;
  total_usd: number;
  plan_total_usd: number;
  cap_usd: number;
}

// ─── Sets (preregistration "Data, exposure and custody") ─────────────

const BEAM10M_EXCLUSION = { question_id: '10m-1:abstention:0', reason: 'exposed in another thread\'s audit (eval/decisions/splits/beam-10m.json exclusions); run and reported apart, never in the confirmatory cohort' };

export const SETS: Record<Q1SetId, SetFacts> = {
  S1: { id: 'S1', benchmark: 'beam-10m', split: 'sealed', questions: 200, conversations: 10, corpus_tokens: 110_000_000, messages: 70_000, block: 'T1', selection: { kind: 'all' }, exclusions: [BEAM10M_EXCLUSION], role: 'headline', exposure: 'E0', label: 'BEAM-10M' },
  'S1-sweep': { id: 'S1-sweep', benchmark: 'beam-10m', split: 'sealed', questions: 100, conversations: 10, corpus_tokens: 110_000_000, messages: 70_000, block: 'T1', selection: { kind: 'stratified', limit: 100, stratify: 'conversation-category', seed: 'q1-sweep' }, exclusions: [BEAM10M_EXCLUSION], role: 'public', exposure: 'E0', label: 'BEAM-10M, 2k/16k sweep subset' },
  S2a: { id: 'S2a', benchmark: 'beam-100k', split: 'sealed', questions: 140, conversations: 14, corpus_tokens: 2_000_000, messages: 1_400, block: 'T2-S2a', selection: { kind: 'per-conversation', per_conversation: 10, seed: 'q1-beam-100k' }, exclusions: [], role: 'public', exposure: 'E2', label: 'BEAM-100K sealed' },
  S2b: { id: 'S2b', benchmark: 'beam-1m', split: 'sealed', questions: 240, conversations: 24, corpus_tokens: 24_000_000, messages: 16_000, block: 'T2-S2b', selection: { kind: 'per-conversation', per_conversation: 10, seed: 'q1-beam-1m' }, exclusions: [], role: 'public', exposure: 'E2', label: 'BEAM-1M sealed' },
  S3: { id: 'S3', benchmark: 'locomo', split: 'all', questions: 200, conversations: 10, corpus_tokens: 260_000, messages: 5_900, block: 'T2-S3', selection: { kind: 'stratified', limit: 200, stratify: 'category', seed: 'q1-locomo', min: { adversarial: 40 } }, exclusions: [], role: 'public', exposure: 'E2', label: 'LoCoMo' },
  S4: { id: 'S4', benchmark: 'lme-s', split: 'dev', questions: 500, conversations: 500, corpus_tokens: 57_500_000, messages: 250_000, block: 'T2-S4-S5', selection: { kind: 'all' }, exclusions: [], role: 'public', exposure: 'E3', label: 'LongMemEval-S' },
  'S4-slice': { id: 'S4-slice', benchmark: 'lme-s', split: 'dev', questions: 100, conversations: 100, corpus_tokens: 11_500_000, messages: 50_000, block: 'T2-S4-S5', selection: { kind: 'shootout-slice', limit: 100, seed: 42 }, exclusions: [], role: 'public', exposure: 'E3', label: 'LongMemEval-S, shootout slice' },
  S5: { id: 'S5', benchmark: 'lme-m', split: 'dev', questions: 100, conversations: 100, corpus_tokens: 150_000_000, messages: 500_000, block: 'T2-S4-S5', selection: { kind: 'all' }, exclusions: [], role: 'public', exposure: 'E3', label: 'LongMemEval-M' },
  'S3-smoke': { id: 'S3-smoke', benchmark: 'locomo', split: 'dev', questions: 20, conversations: 1, corpus_tokens: 20_474, messages: 675, block: 'T2-S3', selection: { kind: 'stratified', limit: 20, stratify: 'category', seed: 'q1-smoke' }, exclusions: [], role: 'smoke', exposure: 'E2', label: 'LoCoMo dev smoke (conv-44, 20 questions)', only_conversations: ['conv-44'] },
  'S3-smoke-default': { id: 'S3-smoke-default', benchmark: 'locomo', split: 'dev', questions: 20, conversations: 1, corpus_tokens: 20_474, messages: 675, block: 'T2-S3', selection: { kind: 'stratified', limit: 20, stratify: 'category', seed: 'q1-smoke' }, exclusions: [], role: 'smoke', exposure: 'E2', label: 'LoCoMo dev smoke, own default amount (conv-44, 20 questions, claude-sonnet-5-5)', only_conversations: ['conv-44'] },
  'S2b-ingest': { id: 'S2b-ingest', benchmark: 'beam-1m', split: 'dev', questions: 10, conversations: 1, corpus_tokens: 926_773, messages: 2_182, sessions: 928, block: 'T2-S2b', selection: { kind: 'stratified', limit: 10, stratify: 'category', seed: 'q1-ingest-probe' }, exclusions: [], role: 'smoke', exposure: 'E2', label: 'BEAM-1M dev ingest probe (1m-16, retrieval only)', only_conversations: ['1m-16'] },
};

/**
 * F6's sets beyond Q1's (preregistration docs/benchmarks/2026-10-29-f6-current-master-preregistration.md). D8 is the
 * long-history reserve in owner custody (loader beam-d8, eval/runner/memory-qa/corpus.ts): its question, token and
 * message counts are placeholders until the custodian reports the aggregates, and its selection limit is a parameter.
 */
export const F6_SETS: Record<'D8', SetFacts> = {
  D8: { id: 'D8', benchmark: 'beam-d8', split: 'sealed', questions: 300, conversations: 10, corpus_tokens: 4_226_928, messages: 18_938, block: 'F6-D8', selection: { kind: 'stratified', limit: 300, stratify: 'conversation-category', seed: 'f6-d8' }, exclusions: [], role: 'headline', exposure: 'E0', label: 'D8 long-history reserve' },
};
/**
 * RS1's sets (docs/benchmarks/2026-11-08-rs1-narrow-preregistration.md). RS1 is the sealed set in owner custody (loader
 * beam-rs1) at its cap of 33 kept conversations, minted with BEAM's generator at about 1.07M cl100k tokens and 20
 * questions each; its message count is a placeholder (33 times the public BEAM-1M mean) until the custodian reports the
 * aggregates. RS1-dev2 is stage 1's two public BEAM-1M dev conversations, counted in cl100k over their turn contents.
 */
export const RS1_SETS: Record<RS1SetId, SetFacts> = {
  RS1: { id: 'RS1', benchmark: 'beam-rs1', split: 'sealed', questions: 660, conversations: 33, corpus_tokens: 35_310_000, messages: 67_012, block: 'RS1', selection: { kind: 'all' }, exclusions: [], role: 'headline', exposure: 'E0', label: 'RS1 narrowed set (kept conversations, cap 33)' },
  'RS1-dev2': { id: 'RS1-dev2', benchmark: 'beam-1m', split: 'dev', questions: 40, conversations: 2, corpus_tokens: 1_966_206, messages: 4_322, block: 'RS1-S1', selection: { kind: 'all' }, exclusions: [], role: 'smoke', exposure: 'E2', label: 'RS1 stage 1, two public BEAM-1M dev conversations', only_conversations: ['1m-20', '1m-28'] },
};
/**
 * BG1's sets (docs/benchmarks/2026-11-09-changing-facts-battleground-preregistration.md). BG1 is the sealed set in owner
 * custody (loader bg1) at N_final, the first 30 kept worlds (BG1_N_FINAL, Amendment 7; the cap is 40), 64 questions
 * each, about 200,000 cl100k tokens and about 150
 * sessions per world; its message count is a placeholder (about 13 turns a session) until the custodian reports the
 * aggregates. BG1-fc10 is the full-context reference's worlds: the first 10 kept worlds of BG1 (inside wave A),
 * descriptive. BG1-dev3 is stage 1's three public dev worlds (loader bg1-dev), sized the same way until they are rendered.
 */
export const BG1_SETS: Record<BG1SetId, SetFacts> = {
  BG1: { id: 'BG1', benchmark: 'bg1', split: 'sealed', questions: BG1_N_FINAL * 64, conversations: BG1_N_FINAL, corpus_tokens: BG1_N_FINAL * 200_000, messages: BG1_N_FINAL * 2_000, block: 'BG1', selection: { kind: 'all' }, exclusions: [], role: 'headline', exposure: 'E0', label: 'BG1 changing-facts set (the first 30 kept worlds, N_final)', sessions: 150 },
  'BG1-fc10': { id: 'BG1-fc10', benchmark: 'bg1', split: 'sealed', questions: 640, conversations: 10, corpus_tokens: 2_000_000, messages: 20_000, block: 'BG1', selection: { kind: 'all' }, exclusions: [], role: 'headline', exposure: 'E0', label: 'BG1 full-context reference, the first 10 kept worlds (descriptive)', sessions: 150 },
  'BG1-dev3': { id: 'BG1-dev3', benchmark: 'bg1-dev', split: 'dev', questions: 192, conversations: 3, corpus_tokens: 600_000, messages: 6_000, block: 'BG1-S1', selection: { kind: 'all' }, exclusions: [], role: 'smoke', exposure: 'E2', label: 'BG1 stage 1, three public dev worlds', only_conversations: ['bg1-dev-01', 'bg1-dev-02', 'bg1-dev-03'], sessions: 150 },
};
/**
 * BG1-C's sets (docs/benchmarks/2026-11-19-changing-facts-confirmation-preregistration.md). BG1C is the sealed
 * confirmation set in owner custody (loader bg1c) at its preregistered N, the first 40 kept worlds (BG1C_N_FINAL), sized
 * as BG1's worlds are (64 questions, about 200,000 cl100k tokens and about 150 sessions a world, and BG1's placeholder
 * message count). BG1C-dev1 is the smoke: public dev world bg1-dev-01 (loader bg1-dev) at the counted settings.
 */
export const BG1C_SETS: Record<BG1CSetId, SetFacts> = {
  BG1C: { id: 'BG1C', benchmark: 'bg1c', split: 'sealed', questions: BG1C_N_FINAL * 64, conversations: BG1C_N_FINAL, corpus_tokens: BG1C_N_FINAL * 200_000, messages: BG1C_N_FINAL * 2_000, block: 'BG1C', selection: { kind: 'all' }, exclusions: [], role: 'headline', exposure: 'E0', label: 'BG1-C changing-facts confirmation set (the first 40 kept worlds)', sessions: 150 },
  'BG1C-dev1': { id: 'BG1C-dev1', benchmark: 'bg1-dev', split: 'dev', questions: 64, conversations: 1, corpus_tokens: 200_000, messages: 2_000, block: 'BG1C-smoke', selection: { kind: 'all' }, exclusions: [], role: 'smoke', exposure: 'E2', label: 'BG1-C smoke, public dev world bg1-dev-01 at the counted settings', only_conversations: ['bg1-dev-01'], sessions: 150 },
};
/** BG1-C2's sets (docs/benchmarks/2026-12-06-bg1-c2-v060809-preregistration.md): fresh 40 kept worlds (slots 101-166) and its one-world smoke on bg1-dev-01. */
export const BG1C2_SETS: Record<BG1C2SetId, SetFacts> = {
  BG1C2: { id: 'BG1C2', benchmark: 'bg1c2', split: 'sealed', questions: BG1C2_N_FINAL * 64, conversations: BG1C2_N_FINAL, corpus_tokens: BG1C2_N_FINAL * 200_000, messages: BG1C2_N_FINAL * 2_000, block: 'BG1C2', selection: { kind: 'all' }, exclusions: [], role: 'headline', exposure: 'E0', label: 'BG1-C2 changing-facts confirmation set (first 40 kept worlds from slots 101 to 166)', sessions: 150 },
  'BG1C2-dev1': { id: 'BG1C2-dev1', benchmark: 'bg1-dev', split: 'dev', questions: 64, conversations: 1, corpus_tokens: 200_000, messages: 2_000, block: 'BG1C2-smoke', selection: { kind: 'all' }, exclusions: [], role: 'smoke', exposure: 'E2', label: 'BG1-C2 smoke, public dev world bg1-dev-01 at the counted settings', only_conversations: ['bg1-dev-01'], sessions: 150 },
};
/**
 * The weekly outcome line's set (docs/benchmarks/2026-11-23-weekly-outcome-line-preregistration.md): one week's worlds of
 * Set W (loader bgw), sized as BG1's worlds are. The worlds themselves are the cell's `week`, not the set's.
 */
export const WEEKLY_LINE_SETS: Record<WeeklyLineSetId, SetFacts> = {
  BGW: { id: 'BGW', benchmark: 'bgw', split: 'sealed', questions: BGW_WORLDS_PER_WEEK * 64, conversations: BGW_WORLDS_PER_WEEK, corpus_tokens: BGW_WORLDS_PER_WEEK * 200_000, messages: BGW_WORLDS_PER_WEEK * 2_000, block: 'BGW', selection: { kind: 'all' }, exclusions: [], role: 'headline', exposure: 'E0', label: 'weekly outcome line, one week of Set W worlds', sessions: 150 },
  'BGW-long': { id: 'BGW-long', benchmark: 'bgw', split: 'sealed', questions: BGW_WORLDS_PER_WEEK * 64, conversations: BGW_WORLDS_PER_WEEK, corpus_tokens: BGW_WORLDS_PER_WEEK * 1_000_000, messages: BGW_WORLDS_PER_WEEK * 10_000, block: 'BGW', selection: { kind: 'all' }, exclusions: [], role: 'headline', exposure: 'E0', label: 'weekly outcome line, one week of W1-long worlds (about 1,000,000 tokens each)', sessions: 750 },
  'BGW-pilot': { id: 'BGW-pilot', benchmark: 'bg1-dev', split: 'dev', questions: 64, conversations: 1, corpus_tokens: 200_000, messages: 2_000, block: 'BGW-pilot', selection: { kind: 'all' }, exclusions: [], role: 'smoke', exposure: 'E2', label: 'weekly outcome line pilot, public dev world bg1-dev-01 at the counted settings', only_conversations: ['bg1-dev-01'], sessions: 150 },
  'BGW-judge': { id: 'BGW-judge', benchmark: 'bg1-dev', split: 'dev', questions: 128, conversations: 2, corpus_tokens: 400_000, messages: 4_000, block: 'BGW-judge', selection: { kind: 'all' }, exclusions: [], role: 'smoke', exposure: 'E2', label: "weekly outcome line, the grep agent's judge check on public dev worlds bg1-dev-02 and bg1-dev-03", only_conversations: ['bg1-dev-02', 'bg1-dev-03'], sessions: 150 },
  'BGW-pilot-long': { id: 'BGW-pilot-long', benchmark: 'bg1-dev', split: 'dev', questions: 64, conversations: 1, corpus_tokens: 1_000_000, messages: 10_000, block: 'BGW-pilot', selection: { kind: 'all' }, exclusions: [], role: 'smoke', exposure: 'E2', label: 'weekly outcome line long pilot, public dev world bg1-dev-long-01 (about 1,000,000 tokens) at the counted settings', only_conversations: ['bg1-dev-long-01'], sessions: 750 },
  'BGW-judge-long': { id: 'BGW-judge-long', benchmark: 'bg1-dev', split: 'dev', questions: 128, conversations: 2, corpus_tokens: 2_000_000, messages: 20_000, block: 'BGW-judge', selection: { kind: 'all' }, exclusions: [], role: 'smoke', exposure: 'E2', label: "weekly outcome line, the grep agent's long judge check on public dev worlds bg1-dev-long-02 and bg1-dev-long-03 (about 1,000,000 tokens each)", only_conversations: ['bg1-dev-long-02', 'bg1-dev-long-03'], sessions: 750 },
  'BGW-pilot-alias': { id: 'BGW-pilot-alias', benchmark: 'bg1-dev', split: 'dev', questions: 64, conversations: 1, corpus_tokens: 200_000, messages: 2_000, block: 'BGW-pilot', selection: { kind: 'all' }, exclusions: [], role: 'smoke', exposure: 'E2', label: 'weekly outcome line alias pilot, public dev world bg1-dev-alias-01 (changing-facts-gen@3, described subjects) at the counted settings', only_conversations: ['bg1-dev-alias-01'], sessions: 150 },
  'BGW-judge-alias': { id: 'BGW-judge-alias', benchmark: 'bg1-dev', split: 'dev', questions: 128, conversations: 2, corpus_tokens: 400_000, messages: 4_000, block: 'BGW-judge', selection: { kind: 'all' }, exclusions: [], role: 'smoke', exposure: 'E2', label: "weekly outcome line, the grep agent's alias judge check on public dev worlds bg1-dev-alias-02 and bg1-dev-alias-03 (changing-facts-gen@3)", only_conversations: ['bg1-dev-alias-02', 'bg1-dev-alias-03'], sessions: 150 },
  'BGW-misspell-alias': { id: 'BGW-misspell-alias', benchmark: 'bg1-dev', split: 'dev', questions: BG1_DEV_ALIAS_MISSPELLING_QUESTIONS.length, conversations: 3, corpus_tokens: 600_000, messages: 6_000, block: 'BGW-pilot', selection: { kind: 'ids', ids: [...BG1_DEV_ALIAS_MISSPELLING_QUESTIONS] }, exclusions: [], role: 'smoke', exposure: 'E2', label: "weekly outcome line alias pilot's stage 2, public dev worlds bg1-dev-alias-01 to -03 ingested whole, asking only the 34 questions whose evidence names their subject by its misspelling", only_conversations: [...BG1_DEV_ALIAS_CONVERSATIONS], sessions: 150 },
};
/** The weekly line's blocks on public dev worlds: the pilot and the grep agent's judge check (weekly-line.ts generateWeeklyLinePilotCells). */
export const WEEKLY_PILOT_BLOCK_IDS: readonly WeeklyLineBlockId[] = ['BGW-pilot', 'BGW-judge'];
/** A cell of the weekly line, counted (block BGW) or on its public dev worlds (the pilot and the judge check). */
export const isWeeklyLineCell = (def: Pick<CellDefinition, 'block'>) => def.block === 'BGW' || (WEEKLY_PILOT_BLOCK_IDS as readonly string[]).includes(def.block);
/**
 * The SOTA loop dev test's conversations (decision D2a): the four public BEAM-1M dev conversations with the most
 * answerable questions (eval/data/answerability/beam-1m.json, supported or partial), ties broken by id. All four are in
 * the nightly dev pool (eval/data/nightly/devset-v2.json, beam-1m-hard), whose other conversations the leader cache covers.
 */
export const SOTA_DEV_CONVERSATIONS = ['1m-2', '1m-24', '1m-25', '1m-3'];
/**
 * Every answerable question of those conversations, in id order. The list is written out because the cell runner's VM
 * receives only its EXECUTES paths, not eval/data/answerability; test/eval/gbrain-agent.test.ts checks it against that file.
 */
export const SOTA_DEV_IDS: string[] = Object.entries({
  '1m-2': ['event_ordering:0', 'event_ordering:1', 'information_extraction:0', 'information_extraction:1',
    'instruction_following:0', 'instruction_following:1', 'knowledge_update:0', 'knowledge_update:1',
    'multi_session_reasoning:0', 'multi_session_reasoning:1', 'preference_following:0', 'preference_following:1',
    'summarization:0', 'summarization:1', 'temporal_reasoning:0', 'temporal_reasoning:1'],
  '1m-24': ['contradiction_resolution:0', 'contradiction_resolution:1', 'event_ordering:0', 'event_ordering:1',
    'information_extraction:0', 'information_extraction:1', 'instruction_following:0', 'instruction_following:1',
    'knowledge_update:0', 'multi_session_reasoning:0', 'multi_session_reasoning:1', 'preference_following:0',
    'preference_following:1', 'summarization:0', 'summarization:1', 'temporal_reasoning:0', 'temporal_reasoning:1'],
  '1m-25': ['contradiction_resolution:0', 'contradiction_resolution:1', 'event_ordering:0', 'event_ordering:1',
    'information_extraction:0', 'information_extraction:1', 'instruction_following:0', 'instruction_following:1',
    'knowledge_update:0', 'knowledge_update:1', 'multi_session_reasoning:0', 'multi_session_reasoning:1',
    'preference_following:0', 'preference_following:1', 'summarization:0', 'temporal_reasoning:0'],
  '1m-3': ['contradiction_resolution:1', 'event_ordering:0', 'event_ordering:1', 'information_extraction:0',
    'information_extraction:1', 'instruction_following:0', 'instruction_following:1', 'knowledge_update:0',
    'knowledge_update:1', 'multi_session_reasoning:0', 'multi_session_reasoning:1', 'preference_following:0',
    'preference_following:1', 'summarization:0', 'summarization:1', 'temporal_reasoning:0', 'temporal_reasoning:1'],
}).flatMap(([conversation, questions]) => questions.map(q => `${conversation}:${q}`)).sort();
/**
 * The SOTA loop's leader cache on BEAM-1M (decision D5a, sota/leader.ts): the nightly pool's questions (devset-v2,
 * beam-1m-hard) outside the dev test, whose grep-agent rows the dev test already buys. Written out for the same reason as
 * SOTA_DEV_IDS; test/eval/gbrain-agent.test.ts checks the two lists against the pool.
 */
export const SOTA_LEADER_BEAM_CONVERSATIONS = ['1m-20', '1m-28', '1m-30', '1m-32'];
export const SOTA_LEADER_BEAM_IDS: string[] = Object.entries({
  '1m-20': ['contradiction_resolution:1', 'event_ordering:0', 'event_ordering:1', 'information_extraction:0', 'information_extraction:1',
    'instruction_following:0', 'instruction_following:1', 'knowledge_update:0', 'knowledge_update:1', 'multi_session_reasoning:0',
    'multi_session_reasoning:1', 'preference_following:0', 'preference_following:1', 'temporal_reasoning:0', 'temporal_reasoning:1'],
  '1m-28': ['contradiction_resolution:0', 'contradiction_resolution:1', 'event_ordering:0', 'event_ordering:1', 'information_extraction:0',
    'information_extraction:1', 'instruction_following:0', 'instruction_following:1', 'knowledge_update:0', 'knowledge_update:1',
    'multi_session_reasoning:0', 'preference_following:0', 'preference_following:1', 'summarization:1', 'temporal_reasoning:0', 'temporal_reasoning:1'],
  '1m-30': ['contradiction_resolution:0', 'contradiction_resolution:1', 'event_ordering:0', 'event_ordering:1', 'information_extraction:0',
    'information_extraction:1', 'instruction_following:0', 'instruction_following:1', 'knowledge_update:0', 'knowledge_update:1',
    'multi_session_reasoning:0', 'preference_following:0', 'preference_following:1', 'summarization:1', 'temporal_reasoning:1'],
  '1m-32': ['contradiction_resolution:0', 'event_ordering:0', 'event_ordering:1', 'information_extraction:0', 'information_extraction:1',
    'instruction_following:0', 'instruction_following:1', 'knowledge_update:0', 'knowledge_update:1', 'multi_session_reasoning:1',
    'preference_following:0', 'preference_following:1', 'summarization:1', 'temporal_reasoning:1'],
}).flatMap(([conversation, questions]) => questions.map(q => `${conversation}:${q}`)).sort();
/** The SOTA loop's leader cache on LongMemEval-S: every question of the nightly pool (devset-v2, lme-s-hard). */
export const SOTA_LEADER_LME_IDS: string[] = ['001be529', '031748ae_abs', '08f4fc43', '09ba9854_abs', '0a995998', '0bc8ad93', '10d9b85a', '1a1907b4',
  '2133c1b5', '2bf43736', '35a27287', '370a8ff4', '37f165cf', '3b6f954b', '51c32626', '5d3d2817', '61f8c8f8', '6d550036', '7024f17c', '71017277',
  '7405e8b1', '75f70248', '81507db6', '88432d0a', '8e91e7d9', '92a0aa75', '9a707b81', '9bbe84a2', '9ee3ecd6', 'a2f3aa27', 'a3838d2b', 'a96c20ee_abs',
  'bf659f65', 'c14c00dd', 'd851d5ba', 'dd2973ad', 'e3038f8c', 'e3fc4d6e', 'gpt4_0a05b494', 'gpt4_1a1dc16d', 'gpt4_2f8be40d', 'gpt4_59149c77',
  'gpt4_68e94287', 'gpt4_731e37d7', 'gpt4_7abb270c', 'gpt4_7bc6cf22', 'gpt4_7fce9456', 'gpt4_85da3956', 'gpt4_a1b77f9c', 'gpt4_d6585ce9'];
/**
 * The SOTA loop's sets. The BEAM-1M sets' token and message counts are estimates, their conversation count times the
 * per-conversation mean of RS1-dev2's two measured public BEAM-1M conversations, until ingest receipts measure them;
 * SOTA-leader-lme's are S4's per-conversation means.
 */
export const SOTA_SETS: Record<SotaSetId, SetFacts> = {
  'SOTA-dev': { id: 'SOTA-dev', benchmark: 'beam-1m', split: 'dev', questions: SOTA_DEV_IDS.length, conversations: SOTA_DEV_CONVERSATIONS.length, corpus_tokens: Math.round(RS1_SETS['RS1-dev2'].corpus_tokens / 2 * SOTA_DEV_CONVERSATIONS.length),
    messages: Math.round(RS1_SETS['RS1-dev2'].messages / 2 * SOTA_DEV_CONVERSATIONS.length), block: 'SOTA-dev', selection: { kind: 'ids', ids: SOTA_DEV_IDS }, exclusions: [], role: 'smoke', exposure: 'E2',
    label: 'SOTA loop dev test: the answerable questions of four public BEAM-1M dev conversations', only_conversations: SOTA_DEV_CONVERSATIONS },
  'SOTA-leader-beam': { id: 'SOTA-leader-beam', benchmark: 'beam-1m', split: 'dev', questions: SOTA_LEADER_BEAM_IDS.length, conversations: SOTA_LEADER_BEAM_CONVERSATIONS.length,
    corpus_tokens: Math.round(RS1_SETS['RS1-dev2'].corpus_tokens / 2 * SOTA_LEADER_BEAM_CONVERSATIONS.length), messages: Math.round(RS1_SETS['RS1-dev2'].messages / 2 * SOTA_LEADER_BEAM_CONVERSATIONS.length),
    block: 'SOTA-leader', selection: { kind: 'ids', ids: SOTA_LEADER_BEAM_IDS }, exclusions: [], role: 'smoke', exposure: 'E2',
    label: 'SOTA loop leader cache: the grep agent on the nightly BEAM-1M pool questions the dev test leaves out', only_conversations: SOTA_LEADER_BEAM_CONVERSATIONS },
  'SOTA-leader-lme': { id: 'SOTA-leader-lme', benchmark: 'lme-s', split: 'dev', questions: SOTA_LEADER_LME_IDS.length, conversations: SOTA_LEADER_LME_IDS.length,
    corpus_tokens: SOTA_LEADER_LME_IDS.length * SETS.S4.corpus_tokens / SETS.S4.conversations, messages: SOTA_LEADER_LME_IDS.length * SETS.S4.messages / SETS.S4.conversations,
    block: 'SOTA-leader', selection: { kind: 'ids', ids: SOTA_LEADER_LME_IDS }, exclusions: [], role: 'smoke', exposure: 'E3',
    label: 'SOTA loop leader cache: the whole history on the nightly LongMemEval-S pool questions' },
};
/**
 * The cost-and-speed experiment's sets (docs/benchmarks/2026-11-24-cost-speed-preregistration.md, "Workload data" and
 * "Pilot (R111)"), all public dev worlds of the changing-facts battleground (loader bg1-dev), each counted from its world
 * file: sessions, messages, and cl100k_base tokens over every turn's content (the preregistration's 180,720 mean over the
 * ten counted worlds). CS1 is the ten counted worlds, 1,540 sessions, with the seeded 20 of each world's 64 questions;
 * CS1-pilot is bg1-dev-11 (159 sessions, of which its cells write the first 60) with 4 seeded questions; CS1-capacity is
 * bg1-dev-12 (154 sessions), the keyless capacity check, with the counted 20. sessions is a world's mean.
 */
export const CS1_SETS: Record<CS1SetId, SetFacts> = {
  CS1: { id: 'CS1', benchmark: 'bg1-dev', split: 'dev', questions: 200, conversations: 10, corpus_tokens: 1_807_195, messages: 44_801, block: 'CS1', selection: { kind: 'per-conversation', per_conversation: 20, seed: 'cost-speed-1' }, exclusions: [], role: 'public', exposure: 'E2',
    label: 'cost and speed, ten public dev worlds bg1-dev-01 to bg1-dev-10 (20 seeded questions each)', only_conversations: Array.from({ length: 10 }, (_, i) => `bg1-dev-${String(i + 1).padStart(2, '0')}`), sessions: 154 },
  'CS1-pilot': { id: 'CS1-pilot', benchmark: 'bg1-dev', split: 'dev', questions: 4, conversations: 1, corpus_tokens: 183_055, messages: 4_518, block: 'CS1-pilot', selection: { kind: 'per-conversation', per_conversation: 4, seed: 'cost-speed-1' }, exclusions: [], role: 'smoke', exposure: 'E2',
    label: 'cost and speed pilot, public dev world bg1-dev-11 (its first 60 sessions written, 4 seeded questions)', only_conversations: ['bg1-dev-11'], sessions: 159 },
  'CS1-capacity': { id: 'CS1-capacity', benchmark: 'bg1-dev', split: 'dev', questions: 20, conversations: 1, corpus_tokens: 183_107, messages: 4_468, block: 'CS1-capacity', selection: { kind: 'per-conversation', per_conversation: 20, seed: 'cost-speed-1' }, exclusions: [], role: 'smoke', exposure: 'E2',
    label: 'cost and speed keyless capacity check, public dev world bg1-dev-12 written whole against the fake upstream', only_conversations: ['bg1-dev-12'], sessions: 154 },
};
/** Every set a cell may name: Q1's, F6's, RS1's, BG1's, BG1-C's, the SOTA loop's, the weekly line's and cost and speed's. */
export const ALL_SETS: Record<SetId, SetFacts> = { ...SETS, ...F6_SETS, ...RS1_SETS, ...BG1_SETS, ...BG1C_SETS, ...BG1C2_SETS, ...SOTA_SETS, ...WEEKLY_LINE_SETS, ...CS1_SETS };

/** PLAN §7 block lines (the approved estimate the re-priced manifest is compared with). */
export const PLAN_BLOCKS: Record<Q1BlockId, { label: string; plan_usd: number }> = {
  T1: { label: 'T1 S1 headline (complete)', plan_usd: 3995 },
  'T2-S2a': { label: 'T2 S2a BEAM-100K', plan_usd: 585 },
  'T2-S2b': { label: 'T2 S2b BEAM-1M', plan_usd: 1720 },
  'T2-S3': { label: 'T2 S3 LoCoMo', plan_usd: 730 },
  'T2-S4-S5': { label: 'T2 S4, S5', plan_usd: 420 },
};
export const PLAN_SHARED_USD = 260;
export const CAP_USD = 8500;

// ─── Token and price assumptions (PLAN §7, re-priced from the dev smokes) ──

/** Where the measured assumptions come from. */
export const MEASURED_ON = 'paid dev smokes, 2026-10-07 (docs/benchmarks/2026-10-06-scoreboard/dev-smokes/)';

export const ASSUMPTIONS = {
  /** Reader prompt tokens besides the evidence (the reading template and the question), in the reader's own tokens, measured on the no-memory smoke (182 and 133). */
  reader_input_overhead_tokens: { default: 180, 'openai:gpt-6.1-sol': 130 } as Record<string, number>,
  /**
   * Reader input tokens per budget token of a packed arm. The pack fills until the largest calibrated reader count
   * reaches the budget; the Claude readers bind (1.45-1.47 tokens per cl100k token against GPT-6.1's 1.00 per o200k
   * token, and o200k counts 0.974 of cl100k on these packs), so GPT-6.1 reads about two thirds of the budget.
   */
  reader_tokens_per_budget_token: { default: 1, 'openai:gpt-6.1-sol': 0.66 } as Record<string, number>,
  /** Reader tokens per local cl100k_base token for unbudgeted text (a system's own default amount, a whole history): the calibration factor times the reader's encoding ratio. */
  reader_tokens_per_cl100k: { default: 1.47, 'anthropic:claude-opus-5-5': 1.47, 'anthropic:claude-sonnet-5-5': 1.45, 'openai:gpt-6.1-sol': 0.975 } as Record<string, number>,
  /** Mean output tokens per answer at effort medium on the 8k component smokes (nine systems, 20 questions each). */
  reader_output_tokens: { default: 400, 'anthropic:claude-opus-5-5': 720, 'anthropic:claude-sonnet-5-5': 395, 'openai:gpt-6.1-sol': 155 } as Record<string, number>,
  /** Delivered evidence at a system's own default amount, in cl100k_base tokens, measured on the LoCoMo dev own-default smokes; the temporal graph (not measured) keeps the 8,000 assumption. */
  vendor_default_tokens: { 'gbrain-defaults': 23_800, 'ext-extract-first': 1_200, 'ext-memory-bank': 10_400, 'ext-graph-pipeline': 2_200, 'ext-markdown-kb': 2_300, 'ext-verbatim-session': 8_000, 'baseline-hybrid': 7_100, default: 8_000 } as Record<string, number>,
  /**
   * Ingest dollars per million ingested tokens, without probe polling, by `system:configuration[:family]`: the BEAM-1M
   * dev probes for the BEAM configurations (whole conversation, or its first 93 sessions), the LoCoMo dev smokes for the
   * LoCoMo recipes; a configuration nothing measured keeps the shootout's pilot rate (PLAN §7). The temporal graph's
   * common configuration was the pilot's $17.50 until wave 1 measured it on S1 (A20): $305 a shard projected, of
   * which $8.30 is reading, judging and probes, puts ingest at $296.70 a shard, 1.541 times the pilot rate.
   */
  ingest_usd_per_mtok: {
    'ext-extract-first:common': 2.8, 'ext-extract-first:recipe': 95, 'ext-memory-bank:recipe': 1.72, 'ext-memory-bank:common': 1.4,
    'ext-graph-pipeline:recipe': 18.4, 'ext-graph-pipeline:recipe:beam': 3.5, 'ext-graph-pipeline:common': 1.4, 'ext-graph-pipeline:common:beam': 3.98, 'ext-temporal-graph:common': 26.97, 'ext-temporal-graph:recipe': 90,
    'ext-markdown-kb:recipe': 0, 'ext-markdown-kb:common': 0.1, 'ext-verbatim-session:recipe': 0, 'ext-verbatim-session:common': 0.1,
    'gbrain-defaults:shipped-defaults': 0.12, 'gbrain-defaults:full-surface': 0.12, 'gbrain-defaults:common-embedder': 0.13, 'baseline-hybrid:baseline': 0.14,
  } as Record<string, number>,
  /** gbrain's own calls per retrieval (query embedding, LLM expansion with claude-haiku-4-5, rerank), dollars per query, measured (20 queries). */
  gbrain_query_usd: 0.00176,
  /**
   * Write-start-to-queryable probes poll retrieval while a conversation is written, for systems whose retrieval calls
   * paid models. A found probe costs one or two polls; a missed one polls until /finish reports ready, at most its
   * 15-minute deadline. So spend grows with the conversation's write time up to a ceiling: dollars per million
   * conversation tokens, capped per conversation. gbrain on conv-44: 18 probes found at the first poll, 3 missed,
   * 732 polls at $0.00176 before the drain fix (the cap), about 75 after it (6.5 per million tokens).
   */
  probe_usd: { 'gbrain-defaults': { per_mtok: 6.5, max_per_conversation: 1.3 }, 'ext-temporal-graph': { per_mtok: 1.7, max_per_conversation: 0.13 } } as Record<string, { per_mtok: number; max_per_conversation: number }>,
  /** Canonical judge tokens per call (LongMemEval and LoCoMo measured: 367 in, 2 out); BEAM judges every rubric item (3 assumed, not measured). */
  judge: { lme: { model: 'openai:gpt-4o-2024-08-06', calls: 1, input: 370, output: 2 }, beam: { model: 'openai:gpt-4.1-mini', calls: 3, input: 900, output: 60 } },
  frontier_judge_output_tokens: 60,
  /**
   * Agent loops (file agent, `think`, agent runtime): input tokens per question per reader (a number for every reader,
   * or a map by reader with a `default`), back-solved from the PLAN §7 block lines where nothing measured them; measured
   * entries are cache-weighted (cached reads and writes at their price ratio to plain input).
   */
  agent: {
    'baseline-file-agent': { S1: 130_000, S2a: 30_000, S2b: 73_000, S3: { 'anthropic:claude-opus-5-5': 9_700, 'openai:gpt-6.1-sol': 7_800, 'anthropic:claude-sonnet-5-5': 4_950, default: 9_700 }, output: 2_000,
      output_S3: { 'anthropic:claude-opus-5-5': 860, 'openai:gpt-6.1-sol': 210, 'anthropic:claude-sonnet-5-5': 460, default: 860 } },
    // A23: the ten S1 full-surface shards measured $0.20 an answer net of ingest, probes and judging (363 answers),
    // 1.84 times the 36,000/1,000-token line, so every set's think tokens are scaled by 1.84.
    think: { S1: 66_200, S2a: 38_600, S2b: 55_200, S3: 36_800, output: 1_840 },
    'ext-agent-runtime': { S3: 7_000, output: 2_000 },
  } as Record<string, Record<string, number | Record<string, number>>>,
  /** gbrain `synthesize` answers with its configured default model (claude-opus-4-7 at gbrain's pinned price) over its default delivery. */
  synthesize: { model: 'anthropic:claude-opus-4-7', input: 34_700, output: 850, price: { input: 5, output: 25 } },
  /** Ingest wall time per million tokens (hours) by `system:configuration` where the dev smokes measured it, else by runner, for the schedule and the /finish wait; a shim cell on S1 runs one conversation per VM. */
  hours_per_mtok: { shim: 4, 'in-process': 0.05, 'ext-extract-first:recipe': 110, 'ext-extract-first:common': 1.74, 'ext-memory-bank:recipe': 2.32, 'ext-graph-pipeline:recipe': 5.6, 'ext-graph-pipeline:recipe:beam': 4.93, 'ext-graph-pipeline:common:beam': 3.56,
    'ext-temporal-graph:common': 3.53, 'ext-temporal-graph:recipe': 6.6, 'ext-markdown-kb:recipe': 0.53, 'ext-verbatim-session:recipe': 0.15, 'gbrain-defaults:shipped-defaults': 0.9 } as Record<string, number>,
  vcpu: { shim: 8, 'in-process': 8 },
};

/**
 * F6's rates (eval/runner/q1/cells/f6.ts), each a named assumption the dry run replaces with a measurement. They live
 * apart from ASSUMPTIONS so Q1's manifest stays byte-identical.
 */
export const F6_ASSUMPTIONS = {
  /** gbrain at the F6 pin, v0.60.493.0. */
  gbrain_sha: '0ccf2bdd4f42ed50be4cfb515eaa804ddb4b7049',
  /** The pin's package.json engines floor is Bun >= 1.4.4; Q1's image ships 1.4.2. */
  bun_image: 'oven/bun:1.4.4-slim@sha256:1846adf22496bd711036aae8be147e57bdebbaea2e5264e3e0b5af1db187d9a4',
  /**
   * extract-conversation-facts with gbrain's default extraction model at the budget-ledger price (claude-haiku-5-5,
   * $0.10 in and $0.50 out per million): model input and output tokens per conversation token, measured in the F6 dry
   * run (BEAM-1M 1m-16: 3,998,207 in and 1,070,067 out over 926,773 conversation tokens; gbrain's own ledger charged
   * $0.99855 of the $1 cap the 0.22 $/Mtok placeholder rates gave).
   */
  extraction: { model: 'anthropic:claude-haiku-5-5', input_per_token: 4.31, output_per_token: 1.15 },
  /** Saved facts per million conversation tokens (dry run: 4,620 saved over 926,773 tokens) and tokens per fact (placeholder), embedded with voyage:voyage-4. */
  facts_per_mtok: 4_985, tokens_per_fact: 30, embedding_model: 'voyage:voyage-4',
  /** The extraction cap each conversation's build carries (GBRAIN_F6_EXTRACT_CAP_USD): this multiple of its extraction estimate, at least $1. */
  extraction_cap_multiple: 2,
  /** Ingest dollars per million tokens beyond extraction, metered in the F6 dry run on 1m-16: gbrain's embeddings ($0.0718), the temporal graph's 0.31.2 shipped defaults ($3.717). */
  ingest_usd_per_mtok: { 'gbrain-defaults:f6-master': 0.08, 'ext-temporal-graph:shipped-0.31': 4.01 } as Record<string, number>,
  /** Ingest hours per million tokens, F6 dry run on 1m-16: gbrain's page ingest plus serial extraction on PGLite (6,392 s), the temporal graph (7,546 s). */
  hours_per_mtok: { 'gbrain-defaults:f6-master': 1.92, 'ext-temporal-graph:shipped-0.31': 2.26 } as Record<string, number>,
  /**
   * The file agent's first-turn reservation per reader, dollars, as the metering proxy held it in Q1 (gpt-6.1-sol and
   * claude-opus-5-5 measured; any other reader, claude-sonnet-5-5 included, is held at Opus's, which its lower prices keep it under).
   */
  agent_first_turn_usd: { 'openai:gpt-6.1-sol': 5.52, 'anthropic:claude-opus-5-5': 3.05, default: 3.05 } as Record<string, number>,
  /** gbrain's own calls per recall, dollars (assumed equal to query's measured gbrain_query_usd). */
  gbrain_recall_usd: 0.00176,
  /**
   * Extraction dollars per million conversation tokens as gbrain's own budget ledger charges them, which is what
   * `--max-cost-usd` counts against: the dry run charged $0.99855 and $0.991868 over 926,773 tokens (1.077 and 1.070),
   * rounded up.
   */
  gbrain_ledger_extraction_usd_per_mtok: 1.08,
  /**
   * The largest conversation's size over the set's mean, rounded up: D8 and S1 from the custodian's chat-file byte
   * sizes (aggregates only); S2b, S2a, S3 and S4-slice from cl100k tokens per conversation of the public files over
   * the set's split and selection; a one-conversation set is 1.
   */
  max_conversation_ratio: { S1: 1.22, D8: 2.17, S2b: 1.07, S2a: 1.07, S3: 1.19, 'S4-slice': 1.02, 'S2b-ingest': 1, 'S3-smoke': 1 } as Record<string, number>,
  /** Lease sizing: bytes per packed token, the reading template's bytes, and the judge prompt's bytes (the proxy reserves input at bytes + 64). */
  lease: { bytes_per_token: 4.2, template_bytes: 4_000, judge_bytes: 12_000, margin: 1.25 },
};

/**
 * The BEAM-10M re-measure's build and rates (eval/runner/q1/cells/bn10.ts, docs/benchmarks/2026-11-19-beam10m-newest-preregistration.md):
 * gbrain's newest release at launch on F6's build path. The rates are F6's measured f6-master ones until the dry run on
 * 1m-16 measures them at this pin; they live apart so the other manifests stay byte-identical.
 */
export const BN10_ASSUMPTIONS = {
  gbrain_sha: '7f162344652afc725793dd476945716e09d26104',
  gbrain_version: 'v0.60.748.0',
  bun_image: F6_ASSUMPTIONS.bun_image,
  ingest_usd_per_mtok: { 'gbrain-defaults:bn10-newest': 0.08 } as Record<string, number>,
  hours_per_mtok: { 'gbrain-defaults:bn10-newest': 1.92 } as Record<string, number>,
};

/**
 * BEAM-10M 40-turn gbrain-agent assumptions (A1 / GST-4551): in-process GbrainAgentSystem with GBRAIN_F6=1
 * conversation fact extraction, query (with token_budget so search.query_facts_block activates), search, get_page and
 * recall at gbrain's pinned master release. Kept separate from BN10_ASSUMPTIONS so the frozen single-shot bn10-newest
 * cells stay unchanged, and from ASSUMPTIONS so q1-cells.json stays byte-identical.
 */
export const BN10_AGENT_ASSUMPTIONS = {
  gbrain_sha: 'e463caf114003cae24ad9570b7064a32a6934c31',
  gbrain_version: 'v0.60.793.0',
  /** Deterministic content SHA-256 of the installed node_modules/gbrain v0.60.793.0 package tree (regressionPackageHash). */
  gbrain_package_sha256: '221a4a41a3b76ecb0bf508a1702293331c3d4516a2f955c198b0c80883464ff9',
  bun_image: F6_ASSUMPTIONS.bun_image,
  ingest_usd_per_mtok: { 'gbrain-defaults:bn10-agent': 0.08, 'gbrain-defaults:bn10-agent-particle': 0.08 } as Record<string, number>,
  hours_per_mtok: { 'gbrain-defaults:bn10-agent': 1.92, 'gbrain-defaults:bn10-agent-particle': 1.92 } as Record<string, number>,
  /** Agent input/output tokens per answer until Stage-0 measures actual trajectories: Q1's measured file-agent rates on S1 (130k) and S2b (73k). */
  agent: {
    'gbrain-defaults': { S1: 130_000, 'S2b-ingest': 73_000, output: 2_000 },
    'baseline-file-agent': { S1: 130_000, 'S2b-ingest': 73_000, output: 2_000 },
  } as Record<string, Record<string, number | Record<string, number>>>,
  /** gbrain tool calls per answer, each priced at ASSUMPTIONS.gbrain_query_usd until Stage-0 measures actual counts. */
  gbrain_tool_calls_per_answer: 10,
};

/**
 * RS1's rates (eval/runner/q1/cells/rs1.ts), each a named assumption stage 1 replaces with a measurement. They live apart
 * from ASSUMPTIONS and F6_ASSUMPTIONS so Q1's and F6's manifests stay byte-identical.
 */
export const RS1_ASSUMPTIONS = {
  /**
   * gbrain's newest release at wave A's launch: the highest version tag on gbrain's master, v0.60.740.0, read on
   * 2026-11-18. The pin holds for every RS1 counted cell, wave B's regenerated cells and every particle-1 re-read.
   */
  gbrain_sha: '82fdd00001833d0cbcc03c3952c3b5635d79dd92',
  gbrain_version: 'v0.60.740.0',
  /** v0.60.740.0's engines floor is still Bun >= 1.4.4, the same image F6 built on. */
  bun_image: F6_ASSUMPTIONS.bun_image,
  /** F6's measured f6-master rates until stage 1 measures rs1-stable on its two public conversations. */
  ingest_usd_per_mtok: { 'gbrain-defaults:rs1-stable': 0.08 } as Record<string, number>,
  hours_per_mtok: { 'gbrain-defaults:rs1-stable': 1.92 } as Record<string, number>,
  /**
   * The largest conversation's size over the set's mean, rounded up: RS1 from validate.ts's length gate (1.07M cl100k
   * tokens +/- 15%, so no kept conversation is more than 1.15 / 0.85 of any mean); RS1-dev2 from the public files.
   */
  max_conversation_ratio: { RS1: 1.36, 'RS1-dev2': 1.01 } as Record<string, number>,
  /**
   * The mean conversation size the extraction cap is sized from: RS1's is validate.ts's length gate centre (1.07M cl100k
   * tokens), fixed by the preregistration rather than read from the set's facts. The amendment that regenerates wave B's
   * cells at N_final changes RS1's conversation count, and a cap derived from the set's facts would then move
   * GBRAIN_F6_EXTRACT_CAP_USD, an identity field of wave A's units, so verdict.ts would refuse wave A's receipts.
   */
  conversation_tokens: { RS1: 1_070_000 } as Record<string, number>,
  /**
   * The canonical gpt-4.1-mini judgment per answer on RS1's sets, $0.0028 (F6 dry run). It sizes RS1's estimates and
   * leases; Q1's and F6's keep their token assumptions.
   */
  judge_usd_per_answer: { canonical: 0.0028 },
  /**
   * A gating judgment's tokens on RS1's sets: BEAM's three rubric calls of 900 input tokens, and 582 output tokens per call
   * (reasoning included), back-solved so that an even gpt-6.1-sol and claude-opus-5-5 mix gives GST-1365 census B's
   * measured $113.31 over 3,301 answers. Priced at each judge's own rate (rs1GatingJudgeUsd), so gpt-6-astra costs about
   * $0.114 an answer and claude-opus-5-5 about $0.046, until the judge check measures each judge's tokens.
   */
  gating_judge: { calls: 3, input: 900, output: 582 },
};

/** One RS1 gating judgment's dollars per answer at the judge's own price (RS1_ASSUMPTIONS.gating_judge). */
export const rs1GatingJudgeUsd = (judge: string) => { const g = RS1_ASSUMPTIONS.gating_judge; const p = priceOf(judge); return g.calls * (g.input * p.input + g.output * p.output) / 1e6; };

/**
 * The SOTA loop dev test's rates (generateSotaDevCells), each a named assumption the dev test replaces with a
 * measurement. They live apart from ASSUMPTIONS, which Q1's, F6's, RS1's and BG1's manifests carry, so those stay
 * byte-identical.
 */
export const SOTA_ASSUMPTIONS = {
  /**
   * Agent input and output tokens per question per reader: the file agent's S2b line (ASSUMPTIONS.agent), for both
   * agents, since both read BEAM-1M conversations with the same loop and nothing has measured the gbrain agent yet.
   */
  agent: {
    'baseline-file-agent': { 'SOTA-dev': 73_000, 'SOTA-leader-beam': 73_000, output: 2_000 },
    'gbrain-defaults': { 'SOTA-dev': 73_000, output: 2_000 },
  } as Record<string, Record<string, number | Record<string, number>>>,
  /** gbrain tool calls per answer, each priced at ASSUMPTIONS.gbrain_query_usd (which includes an expansion call, so it overstates a call at today's defaults); assumed, not measured. */
  gbrain_tool_calls_per_answer: 10,
  /** The gbrain agent's ingest, in process: the gbrain-defaults shim's measured shipped-defaults rates (ASSUMPTIONS ingest_usd_per_mtok and hours_per_mtok) until the dev test measures its own. */
  ingest_usd_per_mtok: { 'gbrain-defaults:agent-tools': ASSUMPTIONS.ingest_usd_per_mtok['gbrain-defaults:shipped-defaults'] } as Record<string, number>,
  hours_per_mtok: { 'gbrain-defaults:agent-tools': ASSUMPTIONS.hours_per_mtok['gbrain-defaults:shipped-defaults'] } as Record<string, number>,
};

/** An embedding model's list price per million tokens (gbrain's own price table, as budget-ledger prices embeddings). */
function embeddingPrice(model: string): number {
  const p = lookupEmbeddingPrice(model);
  if (p.kind !== 'known') throw new Error(`no embedding price for ${model}`);
  return p.pricePerMTok;
}

/** Extraction dollars for `tokens` conversation tokens at gbrain's own ledger rate (what its --max-cost-usd counts). */
export const f6ExtractionLedgerUsd = (tokens: number) => tokens * F6_ASSUMPTIONS.gbrain_ledger_extraction_usd_per_mtok / 1e6;

/** Extraction dollars for `tokens` conversation tokens under F6_ASSUMPTIONS. */
export function f6ExtractionUsd(tokens: number): number {
  const x = F6_ASSUMPTIONS.extraction, p = priceOf(x.model);
  return tokens * (x.input_per_token * p.input + x.output_per_token * p.output) / 1e6;
}

// ─── BG1 ─────────────────────────────────────────────────────────────

/** BG1's benchmarks: the sealed set (bg1), BG1-C's sealed confirmation set (bg1c) and the public dev worlds (bg1-dev). */
export const isBg1Benchmark = (benchmark: string) => benchmark === 'bg1' || benchmark === 'bg1c' || benchmark === 'bg1c2' || benchmark === 'bg1-dev';

/**
 * The changing-facts benchmarks whose cells spend only inside a granted paid window: BG1's (isBg1Benchmark) and Set W
 * (bgw), the weekly outcome line's worlds. Every gate that guards money or sealed data uses this; BG1's measured rates and
 * hours (bg1Rates) stay isBg1Benchmark's, because a weekly cell carries its own estimate and hours (weekly-line.ts).
 */
export const isWindowedBenchmark = (benchmark: string) => isBg1Benchmark(benchmark) || benchmark === 'bgw';

/**
 * BG1's rates (eval/runner/q1/cells/bg1.ts and eval/runner/bg1/pricing.ts), each a named assumption stage 1 replaces
 * with a measurement on the three dev worlds. They live apart from Q1's, F6's and RS1's so those manifests stay
 * byte-identical. gbrain runs RS1's stable tag and rs1-stable configuration (shimLaunch), with no tuning on BG1.
 */
export const BG1_ASSUMPTIONS = {
  /**
   * Ingest dollars per million tokens beyond gbrain's extraction (its own estimate line): BEAM's long-session rates as
   * the plan priced them (memory-bank 1.737, extract-first 2.772, hybrid search 0.14), F6's dry-run temporal graph
   * (4.01) and rs1-stable's embeddings (0.08). BG1's sessions are short chats, so stage 1 measures them on BG1's worlds.
   */
  ingest_usd_per_mtok: { 'gbrain-defaults:rs1-stable': 0.08, 'ext-memory-bank:recipe': 1.737, 'ext-extract-first:common': 2.772, 'ext-temporal-graph:shipped-0.31': 4.01, 'baseline-hybrid:baseline': 0.14 } as Record<string, number>,
  /** Ingest (VM) hours per million tokens: F6's dry run for gbrain and the temporal graph, BEAM's for the servers; hybrid search's flat per-world VM share as half an hour per million tokens. */
  hours_per_mtok: { 'gbrain-defaults:rs1-stable': 1.92, 'ext-memory-bank:recipe': 2.32, 'ext-extract-first:common': 1.74, 'ext-temporal-graph:shipped-0.31': 2.26, 'baseline-hybrid:baseline': 0.5 } as Record<string, number>,
  /** The largest world's size over the set's mean, rounded up: the generator's 140 to 160 sessions at its length target. */
  max_conversation_ratio: { BG1: 1.15, 'BG1-fc10': 1.15, 'BG1-dev3': 1.15 } as Record<string, number>,
  /** Gating judge dollars per call, measured in RS1's judge check (GST-1886) at the pinned settings: gpt-6-astra $0.022, claude-opus-5-5 $0.016. */
  judge_usd_per_call: { 'openai:gpt-6-astra': 0.022, 'anthropic:claude-opus-5-5': 0.016 } as Record<string, number>,
  /** The canonical judge's tokens per call (one short-answer verdict, thinking included), at its list price. */
  canonical_judge_tokens: { input: 600, output: 250 },
};

/** The longest a launch unit's VM may run, and the VM hours a unit asks for: its expected hours with half again as margin, plus two. */
export const CELL_VM_MAX_HOURS = 72;
export const cellVmHours = (expectedHours: number) => Math.ceil(expectedHours * 1.5) + 2;

/**
 * A Set W cell's launch unit `index`: its week's worlds in slot order, kept_units of them at a time, or all of them when the
 * cell runs as one unit. Every world of the week falls in exactly one unit.
 */
export function weeklyUnitWorlds(def: Pick<CellDefinition, 'id' | 'week' | 'shards' | 'kept_units'>, index: number): string[] {
  if (!def.week) throw new Error(`${def.id} is not a Set W cell, so it has no week to split into launch units`);
  if (!(Number.isInteger(index) && index >= 0 && index < def.shards)) throw new Error(`${def.id} runs as ${def.shards} launch unit${def.shards === 1 ? '' : 's'}, and unit ${index} is not one of them`);
  const worlds = [...def.week.worlds].sort((a, b) => bgwSlotOf(a)! - bgwSlotOf(b)!);
  return def.shards === 1 ? worlds : worlds.slice(index * def.kept_units!, (index + 1) * def.kept_units!);
}

/**
 * Stage 1's measured rates (the preregistration's Amendment 5), which price BG1's counted cells (benchmark bg1: sets BG1
 * and BG1-fc10) from the stage 2 freeze on. Stage 1's own cells (bg1-dev) keep BG1_ASSUMPTIONS, so stage 1's estimate
 * and cap stay as they ran. Each rate comes from the provider usage fields of stage 1's metering logs or from its lease
 * logs, over the three dev worlds at 180,704 cl100k tokens a world:
 *   - ingest: each system's API dollars outside the readers and judges, per million tokens, the temporal-graph library's
 *     queries included (no line prices them apart). gbrain keeps its embeddings line, because its extraction, fact
 *     embeddings and system-query lines already sum to its measured total;
 *   - hours: each unit's VM wall hours (ingest and both readers' questions) per million tokens, so a unit's timeout
 *     covers its question phase as well as its build;
 *   - judges: dollars per call for each gating judge and for the canonical judge;
 *   - the full-context reference's reads per world and reader: Opus as measured, and Sol at its cached rate scaled by
 *     Opus's measured over modelled cost (stage 1's Sol reads missed the cache, a harness fault fixed for stage 2).
 */
export const BG1_MEASURED = {
  ingest_usd_per_mtok: { 'gbrain-defaults:rs1-stable': 0.08, 'ext-memory-bank:recipe': 1.851499, 'ext-extract-first:common': 20.088763, 'ext-temporal-graph:shipped-0.31': 15.929683, 'baseline-hybrid:baseline': 0.136887 } as Record<string, number>,
  hours_per_mtok: { 'gbrain-defaults:rs1-stable': 4.69, 'ext-memory-bank:recipe': 4.63, 'ext-extract-first:common': 13.1, 'ext-temporal-graph:shipped-0.31': 5.72, 'baseline-hybrid:baseline': 1.55, 'baseline-none:baseline': 0.92 } as Record<string, number>,
  judge_usd_per_call: { 'openai:gpt-6-astra': 0.005397, 'anthropic:claude-opus-5-5': 0.002411 } as Record<string, number>,
  canonical_judge_usd_per_call: 0.000401,
  full_context_read_usd_per_world: { 'anthropic:claude-opus-5-5': 8.27044, 'openai:gpt-6.1-sol': 2.297107 } as Record<string, number>,
};
/** BG1's rates for a benchmark: the measured ones for the sealed sets' counted cells (BG1's and BG1-C's), the assumed ones for stage 1's dev worlds. */
export const bg1Rates = (benchmark: string) => (benchmark === 'bg1' || benchmark === 'bg1c' || benchmark === 'bg1c2' ? BG1_MEASURED : BG1_ASSUMPTIONS);

/**
 * BG1's gating judge for a reader (R78; GST-767): never the reader's own family and never particle-1. Anthropic readers
 * are judged by gpt-6-astra, OpenAI and particle readers by claude-opus-5-5; any other reader is refused. BG1's arms
 * carry it as frontier.judge_by_reader, so definitions.ts frontierJudgeOf keeps the crew's BEAM rule for everything else.
 */
export function bg1JudgeOf(reader: string): string {
  const family = reader.split(':')[0];
  if (family === 'anthropic') return 'openai:gpt-6-astra';
  if (family === 'openai' || family === 'particle') return 'anthropic:claude-opus-5-5';
  throw new Error(`no BG1 gating judge is preregistered for ${reader} (anthropic readers: openai:gpt-6-astra; openai and particle readers: anthropic:claude-opus-5-5)`);
}
/** Every BG1 reader's gating judge: the live readers and particle-1's re-read. */
export const BG1_JUDGE_BY_READER: Record<string, string> = Object.fromEntries(['anthropic:claude-opus-5-5', 'openai:gpt-6.1-sol', 'particle:particle-1'].map(r => [r, bg1JudgeOf(r)]));
/**
 * Every BG1-C reader's gating judge, by the same rule (bg1JudgeOf): gpt-6.2-sol replaces gpt-6.1-sol as the live GPT
 * reader. It is a map of its own, so BG1's map and the manifests that record it keep their bytes.
 */
export const BG1C_JUDGE_BY_READER: Record<string, string> = Object.fromEntries(['anthropic:claude-opus-5-5', 'openai:gpt-6.2-sol', 'particle:particle-1'].map(r => [r, bg1JudgeOf(r)]));

/**
 * BG1-C2's cross-family gating judge per reader (R78 / R116 / R138 / GST-767): openai:gpt-6.2-astra grades
 * claude-opus-5-5, particle:particle-1 and gemini:gemini-4-neon; anthropic:claude-opus-5-5 grades openai:gpt-6.2-sol.
 */
export function bg1c2JudgeOf(reader: string): string {
  const family = reader.split(':')[0];
  if (family === 'anthropic' || family === 'particle' || family === 'gemini') return 'openai:gpt-6.2-astra';
  if (family === 'openai') return 'anthropic:claude-opus-5-5';
  throw new Error(`no BG1-C2 gating judge is preregistered for ${reader} (anthropic, particle and gemini readers: openai:gpt-6.2-astra; openai readers: anthropic:claude-opus-5-5)`);
}
export const BG1C2_JUDGE_BY_READER: Record<string, string> = Object.fromEntries(
  ['anthropic:claude-opus-5-5', 'particle:particle-1', 'openai:gpt-6.2-sol', 'gemini:gemini-4-neon'].map(r => [r, bg1c2JudgeOf(r)]),
);

// ─── Prices ──────────────────────────────────────────────────────────

/**
 * List price per million tokens from eval/runner/budget-ledger.ts; a dated snapshot bills at its family's price. These are
 * the rates the cell manifests record, for requests at the default cache lifetime: a cache-write rate equal to the input
 * rate, a missing long-prompt tier and OpenAI's 12-hour cache lifetime, which no cell selects, are left out, so a frozen
 * manifest keeps its bytes when the ledger only states them.
 */
export function priceOf(model: string): { input: number; output: number; cache_read?: number; cache_write?: number; long?: Omit<NonNullable<ChatPrice['long']>, 'cache_write_12h'> } {
  const p = CHAT_PRICE_OVERRIDES[model] ?? CHAT_PRICE_OVERRIDES[model.replace(/-\d{4}-?\d{2}-?\d{2}$/, '')];
  if (!p) throw new Error(`no price for ${model} in CHAT_PRICE_OVERRIDES (eval/runner/budget-ledger.ts); register its per-million-token rates there before planning`);
  const { cache_write_12h: _12h, long, ...rates } = p;
  if (rates.cache_write === rates.input) delete rates.cache_write;
  if (!long) return rates;
  const { cache_write_12h: _long12h, ...longRates } = long;
  return { ...rates, long: longRates };
}

/** The reader token model's per-reader tables (ASSUMPTIONS). */
export type ReaderTokenTable = 'reader_input_overhead_tokens' | 'reader_tokens_per_budget_token' | 'reader_tokens_per_cl100k' | 'reader_output_tokens';
const asSol61 = (table: ReaderTokenTable) => ({ 'openai:gpt-6.2-sol': ASSUMPTIONS[table]['openai:gpt-6.1-sol'] });
/**
 * Readers added to the reader token model after ASSUMPTIONS went into the committed manifests, kept apart so those
 * manifests keep their bytes: gpt-6.2-sol at gpt-6.1-sol's parameters (BG1-C's preregistration, "Budget"), until BG1-C's
 * launch amendment B reprices it from measured usage.
 */
export const READER_TOKENS_EXTRA: Record<ReaderTokenTable, Record<string, number>> = {
  reader_input_overhead_tokens: asSol61('reader_input_overhead_tokens'), reader_tokens_per_budget_token: asSol61('reader_tokens_per_budget_token'),
  reader_tokens_per_cl100k: asSol61('reader_tokens_per_cl100k'), reader_output_tokens: asSol61('reader_output_tokens'),
};
/** A reader's value in one table of the reader token model: its ASSUMPTIONS key, else its READER_TOKENS_EXTRA key, else the table's default. */
export const readerTokens = (table: ReaderTokenTable, reader: string): number => ASSUMPTIONS[table][reader] ?? READER_TOKENS_EXTRA[table][reader] ?? ASSUMPTIONS[table].default;

const call = (model: string, input: number, output: number) => { const p = priceOf(model); return (input * p.input + output * p.output) / 1e6; };
const byReader = (table: Record<string, number>, reader: string) => table[reader] ?? table.default;
/**
 * The reader token model for a cell's estimate: READER_TOKENS_EXTRA counts only in BG1-C's blocks, so every other cell
 * set that reads one of its readers keeps the table's default, as its committed manifest was priced.
 */
const cellTokens = (table: ReaderTokenTable, reader: string, block?: string) => block !== undefined && (BG1C_BLOCK_IDS as readonly string[]).includes(block) ? readerTokens(table, reader) : byReader(ASSUMPTIONS[table], reader);
const outTokens = (reader: string, block?: string) => cellTokens('reader_output_tokens', reader, block);
const overhead = (reader: string, block?: string) => cellTokens('reader_input_overhead_tokens', reader, block);
const perCl100k = (reader: string, block?: string) => cellTokens('reader_tokens_per_cl100k', reader, block);
/**
 * One answer's reader dollars in BG1's money model (eval/runner/bg1/pricing.ts): `cl100k` evidence tokens at the
 * reader's tokens per cl100k token, plus its prompt overhead, and its mean output, at list price.
 */
export const bg1ReadUsd = (reader: string, cl100k: number) => call(reader, cl100k * readerTokens('reader_tokens_per_cl100k', reader) + readerTokens('reader_input_overhead_tokens', reader), readerTokens('reader_output_tokens', reader));
const agentTokens = (v: number | Record<string, number> | undefined, reader: string) => typeof v === 'number' ? v : v ? byReader(v, reader) ?? 0 : 0;

// ─── Estimates ───────────────────────────────────────────────────────

function armQuestions(def: Pick<CellDefinition, 'set'>, arm: ArmDefinition): number {
  return ALL_SETS[arm.set].questions || ALL_SETS[def.set].questions;
}

function judgeCost(benchmark: string, judge?: string): number {
  const j = benchmark.startsWith('beam') ? ASSUMPTIONS.judge.beam : ASSUMPTIONS.judge.lme;
  return j.calls * call(judge ?? j.model, j.input, judge ? ASSUMPTIONS.frontier_judge_output_tokens : j.output);
}

/** Full context per conversation per reader: the history written to the cache once, read from it by later questions; nothing when it cannot fit. */
function fullContextCost(set: SetFacts, reader: string, questions: number): number {
  const history = set.corpus_tokens / set.conversations * perCl100k(reader);
  const w = READER_WINDOWS[reader];
  if (history + overhead(reader) + 1024 > w.max_input_tokens) return 0;
  const p = priceOf(reader);
  const perConv = questions / set.conversations;
  const conv = (history * (p.cache_write ?? p.input) + Math.max(0, perConv - 1) * history * (p.cache_read ?? p.input)) / 1e6 + perConv * call(reader, overhead(reader), outTokens(reader));
  return conv * set.conversations;
}

/**
 * Whether a cell's gbrain stack runs F6's build (GBRAIN_F6=1 in its launch environment: conversation fact extraction under
 * a recorded cap, the fact index, retrieval identities): F6's f6-master and RS1's rs1-stable. Extraction estimates, lease
 * peaks and the extraction cap key on this, not on a configuration name.
 */
export const runsF6 = (def: Pick<CellDefinition, 'launch'>) => def.launch?.env.GBRAIN_F6 === '1';

/** A cell's ingest dollars per million tokens: BG1's own on a BG1 benchmark (bg1Rates), else for its benchmark family, then its configuration (Q1's, F6's, RS1's, the SOTA loop's), else 0. */
export function ingestRate(def: Pick<CellDefinition, 'system' | 'configuration' | 'benchmark'>): number {
  const family = def.benchmark.startsWith('beam') ? 'beam' : def.benchmark;
  const key = `${def.system}:${def.configuration}`;
  if (isBg1Benchmark(def.benchmark)) return bg1Rates(def.benchmark).ingest_usd_per_mtok[key] ?? (key === 'gbrain-defaults:f6-extract' ? 3.5 : 0);
  return ASSUMPTIONS.ingest_usd_per_mtok[`${key}:${family}`] ?? ASSUMPTIONS.ingest_usd_per_mtok[key] ?? F6_ASSUMPTIONS.ingest_usd_per_mtok[key] ?? RS1_ASSUMPTIONS.ingest_usd_per_mtok[key] ?? BN10_ASSUMPTIONS.ingest_usd_per_mtok[key] ?? BN10_AGENT_ASSUMPTIONS.ingest_usd_per_mtok[key] ?? SOTA_ASSUMPTIONS.ingest_usd_per_mtok[key] ?? 0;
}

/**
 * RS1's per-row frontier judge (GST-767; CREW.md's BEAM judge rule): one frontier judge per answer, never the reader's own
 * family and never particle-1. Anthropic and particle readers are judged by gpt-6.1-sol, OpenAI readers by
 * claude-opus-5-5; any other reader is refused, since no judge is preregistered for it.
 */
export function frontierJudgeOf(reader: string): string {
  const family = reader.split(':')[0];
  if (family === 'anthropic' || family === 'particle') return 'openai:gpt-6.1-sol';
  if (family === 'openai' || family === 'gemini') return 'anthropic:claude-opus-5-5';
  throw new Error(`no per-reader frontier judge is preregistered for ${reader} (anthropic and particle readers: openai:gpt-6.1-sol; openai and gemini readers: anthropic:claude-opus-5-5)`);
}

/** The request settings every per-reader judge is pinned to (GBEV-3, 2026-11-08, gate reply e1): medium effort, an 8,000-token output cap. */
export const PER_READER_JUDGE_SETTINGS = { effort: 'medium', max_tokens: 8000 } as const;
/**
 * The judge route's output cap for each pinned frontier judge of `arms` (metering-proxy `judge@<provider>:<model>` route
 * caps). The proxy's default judge cap is 2,048 tokens and refuses a request that states more, so a campaign or re-read
 * whose judges are pinned adds these caps; every other judge on the route keeps the default, and arms without pinned
 * settings (Q1, F6) add none.
 */
export const pinnedJudgeRouteCaps = (arms: ReadonlyArray<Pick<ArmDefinition, 'frontier'>>): Record<string, number> =>
  Object.fromEntries(arms.flatMap(a => (a.frontier?.settings ? a.frontier.judges.map(j => [`judge@${j}`, a.frontier!.settings!.max_tokens] as const) : [])));
export type JudgeSettings = { effort: string; max_tokens: number };

/** The frontier judges one answer of `reader` gets on this arm (replicate 0, in the sample): none, the per-reader judge, or every listed judge. */
export function frontierJudgesFor(arm: Pick<ArmDefinition, 'frontier'>, reader: string): string[] {
  const f = arm.frontier;
  if (!f || (f.readers && !f.readers.includes(reader))) return [];
  if (!f.per_reader) return f.judges;
  if (!f.judge_by_reader) return [frontierJudgeOf(reader)];
  const j = f.judge_by_reader[reader];
  if (!j) throw new Error(`no per-reader judge is mapped for ${reader} on this arm (mapped: ${Object.keys(f.judge_by_reader).join(', ')})`);
  return [j];
}

export function estimateCell(def: Omit<CellDefinition, 'estimate'>): CellEstimate {
  const set = ALL_SETS[def.set];
  const lines: Record<string, number> = {};
  const add = (k: string, v: number) => { if (v) lines[k] = (lines[k] ?? 0) + v; };
  const measured = def.set in RS1_SETS ? RS1_ASSUMPTIONS.judge_usd_per_answer : null;
  const tokens = def.ingest_sessions ? set.corpus_tokens * Math.min(1, def.ingest_sessions / Math.max(1, set.sessions ?? def.ingest_sessions)) : set.corpus_tokens;
  const reusesSnapshot = def.brain_snapshot_reuse?.read_only === true;
  if (!reusesSnapshot) {
    add('ingest', ingestRate(def) * tokens / 1e6);
    const probe = ASSUMPTIONS.probe_usd[def.system];
    if (probe) add('ingest_probes', Math.min(probe.max_per_conversation, probe.per_mtok * tokens / set.conversations / 1e6) * Math.min(set.conversations, def.probes.conversations ?? set.conversations));
    if (runsF6(def)) {
      add('extraction', f6ExtractionUsd(tokens));
      add('fact_embeddings', tokens / 1e6 * F6_ASSUMPTIONS.facts_per_mtok * F6_ASSUMPTIONS.tokens_per_fact * embeddingPrice(F6_ASSUMPTIONS.embedding_model) / 1e6);
    }
  }
  const policies = new Map(def.arms.filter(a => a.policy).map(a => [policyKey(a)!, a.retrieval?.op ?? 'query']));
  if (def.system === 'gbrain-defaults') for (const op of policies.values()) add('system_queries', set.questions * (op === 'recall' ? F6_ASSUMPTIONS.gbrain_recall_usd : ASSUMPTIONS.gbrain_query_usd));
  for (const arm of def.arms) {
    const n = armQuestions(def, arm);
    const answers = (reader: string) => n * (arm.reader_replicates[reader] ?? 1);
    for (const r of arm.readers) {
      if (arm.mode === 'packed') add('readers', answers(r) * call(r, arm.budget! * cellTokens('reader_tokens_per_budget_token', r, def.block) + overhead(r, def.block), outTokens(r, def.block)));
      else if (arm.mode === 'native-default') add('readers', answers(r) * call(r, byReader(ASSUMPTIONS.vendor_default_tokens, def.system) * perCl100k(r, def.block) + overhead(r, def.block), outTokens(r, def.block)));
      else if (arm.mode === 'full-context') add('full_context', fullContextCost(set, r, n));
      else if (arm.mode === 'agent') {
        const isBn10Agent = def.configuration === 'bn10-agent' || def.configuration === 'bn10-agent-particle' || def.block === 'BN10-agent' || def.block === 'BN10-agent-dry' || def.block === 'BN10-agent-particle' || def.block === 'BN10-agent-particle-dry';
        const a = isBn10Agent ? BN10_AGENT_ASSUMPTIONS.agent[def.system] : (def.set in SOTA_SETS ? SOTA_ASSUMPTIONS.agent : ASSUMPTIONS.agent)[def.system];
        add('agent', n * call(r, agentTokens(a[def.set], r), agentTokens(a[`output_${def.set}`] ?? a.output, r)));
        if (def.system === 'gbrain-defaults' && (def.set in SOTA_SETS || isBn10Agent)) {
          add('system_queries', n * (isBn10Agent ? BN10_AGENT_ASSUMPTIONS.gbrain_tool_calls_per_answer : SOTA_ASSUMPTIONS.gbrain_tool_calls_per_answer) * ASSUMPTIONS.gbrain_query_usd);
        }
      }
      else if (arm.mode === 'own-answer' && arm.variant === 'think') { const a = ASSUMPTIONS.agent.think; add('own_answer', n * call(r, agentTokens(a[def.set], r), agentTokens(a[`output_${def.set}`] ?? a.output, r))); }
    }
    if (arm.mode === 'own-answer' && arm.variant === 'synthesize') { const s = ASSUMPTIONS.synthesize; add('own_answer', n * (s.input * s.price.input + s.output * s.price.output) / 1e6); }
    if (arm.mode === 'retrieval-only') continue;
    const judged = arm.readers.reduce((s, r) => s + answers(r), 0);
    if (def.descriptive_view !== false) add('judges', judged * (measured?.canonical ?? judgeCost(def.benchmark)));
    if (arm.frontier?.per_reader) for (const r of arm.frontier.readers ?? arm.readers) add('frontier_judges', (arm.frontier.sample !== null ? Math.min(n, arm.frontier.sample) : n) * (measured ? rs1GatingJudgeUsd(frontierJudgesFor(arm, r)[0]) : judgeCost(def.benchmark, frontierJudgesFor(arm, r)[0])));
    else if (arm.frontier) {
      const fr = arm.frontier.readers ?? arm.readers;
      const items = arm.frontier.sample !== null ? Math.min(n, arm.frontier.sample) * fr.length : n * fr.length;
      for (const j of arm.frontier.judges) add('frontier_judges', items * judgeCost(def.benchmark, j));
    }
    if (arm.judge_repeats) add('judge_repeats', arm.judge_repeats.count * n * (arm.judge_repeats.readers ?? arm.readers).length * judgeCost(def.benchmark));
  }
  const rounded = Object.fromEntries(Object.entries(lines).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, Math.round(v * 100) / 100]));
  return { usd: Math.round(Object.values(lines).reduce((s, v) => s + v, 0) * 100) / 100, lines: rounded };
}

// ─── Generation (PLAN §7 cells) ──────────────────────────────────────

/**
 * Q1's counted readers and its single-reader anchor, frozen by the scoreboard preregistration (PREREGISTRATION), whose
 * campaign is sealed and published. They predate the frontier-first rule (2026-11-01) and stay as frozen; a new Q1
 * campaign amends its preregistration first.
 */
export const COUNTED_READERS = ['anthropic:claude-opus-5-5', 'openai:gpt-6.1-sol', 'anthropic:claude-sonnet-5-5'] as const;
export const SONNET = 'anthropic:claude-sonnet-5-5';
export const READERS = [...COUNTED_READERS];
export const FRONTIER_JUDGES = ['anthropic:claude-opus-5-5', 'openai:gpt-6.1-sol'];
const EXT_BEAM = ['ext-extract-first', 'ext-memory-bank', 'ext-graph-pipeline', 'ext-temporal-graph', 'ext-markdown-kb', 'ext-verbatim-session'];
const EXT_LME = ['ext-markdown-kb', 'ext-verbatim-session'];
const PASSIVE_BASELINES = ['baseline-recency', 'baseline-hybrid', 'baseline-none'];
/**
 * Headline configuration per system and benchmark family (preregistration "External configurations"). The shootout's
 * pilots put the extract-first server and the temporal graph on common for BEAM. The dev smokes' BEAM-1M probe puts the
 * graph pipeline on common for S1 only: its recipe projects 54 hours per BEAM-10M conversation, past the 48-hour rule,
 * and fits on the smaller BEAM sets.
 */
const COMMON_ON_BEAM = new Set(['ext-extract-first', 'ext-temporal-graph']);
const COMMON_ON_S1 = new Set(['ext-graph-pipeline']);
const headlineConfig = (system: string, family: 'beam' | 'locomo' | 'lme', set?: SetId) =>
  system === 'gbrain-defaults' ? 'shipped-defaults' : system.startsWith('baseline-') ? 'baseline'
  : family === 'beam' && (COMMON_ON_BEAM.has(system) || (set === 'S1' && COMMON_ON_S1.has(system))) ? 'common' : 'recipe';
const SHIMS = new Set(['gbrain-defaults', ...EXT_BEAM]);
export { EXT_BEAM, PASSIVE_BASELINES, headlineConfig };

const short = (system: string) => system.replace(/^ext-|^baseline-/, '');
const familyOf = (b: string): 'beam' | 'locomo' | 'lme' => b.startsWith('beam') ? 'beam' : b === 'locomo' ? 'locomo' : 'lme';

export interface ArmSpec extends Partial<ArmDefinition> { id: string; mode: ArmMode }

/** Leases set apart from the estimate per shard, for cells wave 1 measured running past their leases (A20, A22). */
export const LEASE_OVERRIDES: Record<string, { usd: number; basis: string }> = {
  's1.ext-temporal-graph.common': { usd: 350, basis: 'A20: wave 1 projects $305 a shard; the lease holds 15% over it, since a stop mid-ingest wastes the shard' },
  's1.gbrain-defaults.shipped-defaults': { usd: 27, basis: 'A20: every wave-1 shard used up its $18.17 lease while reading' },
  's1.ext-verbatim-session.recipe': { usd: 19, basis: 'A23: per-answer costs measured on public BEAM-1M dev text (1m-16, 6 questions, metered) project a shard to $13.88 against its $8.17 lease. Frontier judging costs 3.6 times its line ($0.0256 an item), canonical BEAM judging 2.0 times (about 20 calls an answer), and the whole sessions of the native default 1.5 times (18,380 Claude tokens and 1,062 output against 11,940 and 720). Sessions up to 1.5 times larger on S1 put a shard near $15.70, and the lease holds about 22% over that' },
  's1.gbrain-defaults.full-surface': { usd: 20, basis: 'A23: every S1 full-surface shard committed $11.15 to $11.36 of its $11.38 lease, and each think call reserves about $0.82 (max_tokens 16,000 on Opus), so the last answers were refused. At the measured $0.24 an answer with judging, a 60-answer shard needs about $17 plus one reservation; the lease holds about 13% over that' },
  's1.ext-memory-bank.recipe': { usd: 32, basis: 'A23: the A17 shards measured $23.87 to $27.91 against the $27.60 estimate; c0, c1 and c3 rerun fresh, and the lease holds about 15% over the highest' },
  's2b.gbrain-defaults.shipped-defaults': { usd: 160, basis: 'A23: gbrain shipped-defaults shards measured about 1.36 times their estimate on S1 ($21.81 to $26.87 against $18.17), which puts this cell near $159' },
  's2b.baseline-full-context.baseline': { usd: 20, basis: 'A23: two S2b conversations fit gpt-6.1-sol. Its first call on each reserves about $5.40 (the byte-count input bound at the long-context cache-write rate) and the ten calls on one conversation spend about $5.20 with prompt caching, so the 20 answers need about $11 plus one reservation; the $1.37 estimate priced the average conversation, which fits no reader' },
  's1.ext-graph-pipeline.common': { usd: 65, basis: 'A22: nine wave-1 shards used up their $50.70 leases; ingest measured $3.67 to $4.22 per million tokens across a BEAM-1M dev conversation puts a shard at $53.34 at the highest rate, and the lease holds about 22% over it' },
};

/** The A23 freeze: every record a ruling sends back was made before it, and no A23 unit starts before it. */
export const A23_FREEZE_AT = '2026-10-26T00:00:00Z';

/** Cells whose earlier failed answers a ruling sends back to be answered again (A23). */
export const REANSWER_OVERRIDES: Record<string, { at: string; basis: string; outcomes?: Outcome[] }> = {
  's1.gbrain-defaults.full-surface': { at: A23_FREEZE_AT, basis: 'A23: 237 of the 600 think answers were recorded harness_invalid because the metering proxy refused gbrain\'s own think call once the $11.38 lease could not cover its reservation; that is a harness fault, so those answers are answered again at the $20 lease and the 363 others are kept' },
  's1.gbrain-defaults.shipped-defaults': { at: A23_FREEZE_AT, outcomes: ['harness_invalid'], basis: 'A24: the 19 answers A23 priced as missing on c4 and c5 are recorded harness_invalid answers in the component-b8000 arm, and a resume counts a recorded answer as answered, so A23\'s unit would have skipped them. They are answered again; every other answer is kept' },
  's2b.baseline-full-context.baseline': { at: A23_FREEZE_AT, outcomes: ['reader_error'], basis: 'A23: the metering proxy refused all 60 requests of the 20 gpt-6.1-sol answers (3 attempts each, 0 forwarded, $0) because one reading reserves about $5.40 against the $1.37 lease, and the A22 runner recorded each refusal as a reader_error. That is a harness fault, so those answers are answered again at the $20 lease and every other answer is kept' },
};

/** Shards whose conversations a ruling reruns fresh, carrying nothing from before the freeze (A23). */
export const FRESH_OVERRIDES: Record<string, { at: string; shards: number[]; basis: string }> = {
  's1.ext-temporal-graph.common': { at: A23_FREEZE_AT, shards: [8, 9], basis: 'A24: A23 prices c8 and c9 as fresh reruns. Their A17 realizations hold 120 rows recorded ingest_degraded, a final outcome a resume would carry; this keeps a resumed unit from carrying them, and a unit already ingesting after the freeze keeps its own realization' },
  's1.ext-memory-bank.recipe': { at: A23_FREEZE_AT, shards: [0, 1, 3], basis: 'A23: the store kept its data in an anonymous volume, so every A17 snapshot tar was empty, and the restored realizations (A17 c0-a2, c1-a2, c3-a2; A22 c1-a3, c3-a2) answered from an empty store. Their 11 rows and 45 answers are harness-invalid, and the three conversations are ingested again on a named volume and answered from scratch' },
};

/**
 * A launch unit's timeout never passes 72 hours (cell.ts plan). A shim cell whose ingest projects past that in one VM
 * runs as conversation shards of at most 48 hours each, as S1's shim cells do (A23: the S2b graph-pipeline and
 * temporal-graph cells project 119 and 85 hours, and a 72-hour timeout would have stopped each one mid-ingest).
 */
const UNIT_LIMIT_HOURS = 72;

/** Expected hours set apart from the ingest-rate schedule, for units whose question phase dominates their wall time (A22). */
export const HOURS_OVERRIDES: Record<string, { hours: number; basis: string }> = {
  's1.baseline-hybrid.baseline': { hours: 9, basis: 'A22: concurrent embedding ingests S1 in about 0.9 hours; the sequential question phase (2,200 answers, canonical and frontier judging) takes about 8' },
  'bg1-dev3.ext-extract-first.common': { hours: 5, basis: 'BG1 stage 1 (2026-11-10): ingest measured 95 and 106 minutes on bg1-dev-01 and bg1-dev-02, so three worlds and the questions outrun a 5-hour timeout (GBEV-3 decision D, stage1c)' },
};

/** A system's ingest hours per million corpus tokens: for its benchmark family, then its configuration (Q1's, then F6's, RS1's and the SOTA loop's), then its runner's default. */
export function hoursPerMtok(system: string, configuration: string, benchmark: string, runner: 'shim' | 'in-process'): number {
  const family = benchmark.startsWith('beam') ? 'beam' : benchmark;
  const bg1 = isBg1Benchmark(benchmark) ? bg1Rates(benchmark).hours_per_mtok[`${system}:${configuration}`] : undefined;
  if (bg1 !== undefined) return bg1;
  return ASSUMPTIONS.hours_per_mtok[`${system}:${configuration}:${family}`] ?? ASSUMPTIONS.hours_per_mtok[`${system}:${configuration}`] ?? F6_ASSUMPTIONS.hours_per_mtok[`${system}:${configuration}`] ?? RS1_ASSUMPTIONS.hours_per_mtok[`${system}:${configuration}`] ?? BN10_ASSUMPTIONS.hours_per_mtok[`${system}:${configuration}`] ?? BN10_AGENT_ASSUMPTIONS.hours_per_mtok[`${system}:${configuration}`] ?? SOTA_ASSUMPTIONS.hours_per_mtok[`${system}:${configuration}`] ?? ASSUMPTIONS.hours_per_mtok[runner];
}

/** One cell. `extra`: F6 cells name their own block, probes and launch environment, BG1's gbrain cell its frozen launch, and the SOTA loop's gbrain agent its runner (Q1 cells pass none of these). */
export function makeCell(set: SetId, system: string, configuration: string, armSpecs: ArmSpec[],
  extra: { ingest_replicate?: number; block?: BlockId; probes?: CellDefinition['probes']; launch?: NonNullable<CellDefinition['launch']>; launchEnv?: Record<string, string>; keptUnits?: number; shards?: number; runner?: CellDefinition['runner']; descriptiveView?: false; brainSnapshotReuse?: NonNullable<CellDefinition['brain_snapshot_reuse']> } = {}): CellDefinition {
  const s = ALL_SETS[set];
  const id = `${set.toLowerCase()}.${system}.${configuration}${extra.ingest_replicate && extra.ingest_replicate > 1 ? `.r${extra.ingest_replicate}` : ''}`;
  const runner = extra.runner ?? (SHIMS.has(system) ? 'shim' as const : 'in-process' as const);
  const arms: ArmDefinition[] = armSpecs.map(a => {
    const component = a.mode === 'packed';
    return {
      id: a.id, cell_id: `${id}.${a.id}`, set: a.set ?? set,
      arm: a.arm ?? (component ? 'component' : a.mode === 'retrieval-only' ? 'diagnostic' : 'whole-system'), mode: a.mode,
      policy: a.policy !== undefined ? a.policy : component || a.mode === 'retrieval-only' ? 'fixed-evidence' : a.mode === 'native-default' ? 'vendor-default' : null,
      ...(a.retrieval ? { retrieval: a.retrieval } : {}),
      budget: a.budget ?? null, ...(a.variant ? { variant: a.variant } : {}),
      questions: a.questions ?? null, readers: a.readers ?? (a.mode === 'retrieval-only' ? [] : READERS), reader_replicates: a.reader_replicates ?? {},
      frontier: a.frontier ?? null, judge_repeats: a.judge_repeats ?? null, label: a.label ?? a.id, ...(a.anchor ? { anchor: true } : {}),
    };
  });
  const baseLaunch = runner === 'shim' ? (extra.launch ?? shimLaunch(system, configuration)) : (extra.launch ?? null);
  const launch = baseLaunch && extra.launchEnv ? { ...baseLaunch, env: { ...baseLaunch.env, ...extra.launchEnv } } : baseLaunch;
  const perMtok = hoursPerMtok(system, configuration, s.benchmark, runner);
  const single = perMtok * s.corpus_tokens / 1e6;
  const shards = extra.shards ?? (extra.keptUnits ? Math.ceil(s.conversations / extra.keptUnits) : runner === 'shim' && (set === 'S1' || set === 'D8') ? s.conversations : runner === 'shim' && single > UNIT_LIMIT_HOURS ? Math.min(s.conversations, Math.ceil(single / 48)) : 1);
  const hours = Math.max(1, Math.ceil(single / shards));
  const base = { schema: CELL_SCHEMA as typeof CELL_SCHEMA, id, set, block: extra.block ?? s.block, benchmark: s.benchmark, split: s.split, selection: s.selection, exclusions: s.exclusions, system, configuration, runner,
    ingest_replicate: extra.ingest_replicate ?? 1, effort: 'medium' as const, canonical_instrument: s.benchmark, ...(extra.descriptiveView === false ? { descriptive_view: false as const } : {}), ...(extra.brainSnapshotReuse ? { brain_snapshot_reuse: extra.brainSnapshotReuse } : {}), probes: extra.probes ?? { sample: 20, seed: `q1-probes-${set.toLowerCase()}`, conversations: set === 'S4' || set === 'S4-slice' || set === 'S5' ? 50 : null },
    ...(s.only_conversations ? { only_conversations: s.only_conversations } : {}), ...(extra.keptUnits ? { kept_units: extra.keptUnits } : {}), shards, expected_hours: HOURS_OVERRIDES[id]?.hours ?? Math.min(48, hours), ...(launch ? (runner === 'shim' ? shimCommands(system, launch) : { launch }) : {}), arms };
  return { ...base, estimate: estimateCell(base), ...(LEASE_OVERRIDES[id] ? { lease: LEASE_OVERRIDES[id] } : {}), ...(REANSWER_OVERRIDES[id] ? { reanswer_invalid_before: REANSWER_OVERRIDES[id] } : {}), ...(FRESH_OVERRIDES[id] ? { fresh_before: FRESH_OVERRIDES[id] } : {}) };
}

/** How a shim cell's stack starts: bootstrap.sh --config and any environment the configuration needs. */
export function shimLaunch(system: string, configuration: string): NonNullable<CellDefinition['launch']> {
  if (configuration === 'f6-master') return { env: { GBRAIN_BUN_IMAGE: F6_ASSUMPTIONS.bun_image, GBRAIN_F6: '1', GBRAIN_SHA: F6_ASSUMPTIONS.gbrain_sha }, config: 'recipe' };
  if (configuration === 'rs1-stable') return { env: { GBRAIN_BUN_IMAGE: RS1_ASSUMPTIONS.bun_image, GBRAIN_F6: '1', GBRAIN_F6_BUILD_PROBLEMS: 'record', GBRAIN_IDLE_UPKEEP: 'off', GBRAIN_SHA: RS1_ASSUMPTIONS.gbrain_sha }, config: 'recipe' };
  if (configuration === 'bn10-newest') return { env: { GBRAIN_BUN_IMAGE: BN10_ASSUMPTIONS.bun_image, GBRAIN_F6: '1', GBRAIN_SHA: BN10_ASSUMPTIONS.gbrain_sha }, config: 'recipe' };
  if (configuration === 'shipped-0.31') return { env: {}, config: 'shipped-0.31' };
  return { env: configuration === 'full-surface' ? { GBRAIN_FULL_SURFACE: '1' } : {}, config: configuration === 'common' || configuration === 'common-embedder' ? 'common' : 'recipe' };
}

/** Launch configurations with their own bundle directory (<bundle>/<config>/docker-compose.yml), which every bootstrap call names: the temporal graph's 0.31.2 defaults and the memory-bank server with observations on. */
export const OWN_BUNDLE_CONFIGS: readonly string[] = ['shipped-0.31', 'observations', 'read-route'];

/** `KEY=value ` for a launch environment, in key order. */
export const launchPrefix = (launch: NonNullable<CellDefinition['launch']>) => Object.entries(launch.env).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v} `).join('');

/** A shim cell's launch record and its snapshot and restore commands (eval/systems/bootstrap.sh snapshot | restore). */
function shimCommands(system: string, launch: NonNullable<CellDefinition['launch']>) {
  const pre = launchPrefix(launch);
  return {
    launch,
    // A configuration with its own bundle directory (OWN_BUNDLE_CONFIGS) names it on every bootstrap call, or the call reaches the pinned stack.
    snapshot_command: `${pre}bash eval/systems/bootstrap.sh snapshot --system ${system}${OWN_BUNDLE_CONFIGS.includes(launch.config) ? ` --config ${launch.config}` : ''} --out "$SHOOTOUT_SNAPSHOT_DIR/${system}.tar"`,
    restore_command: `${pre}bash eval/systems/bootstrap.sh restore --system ${system} --config ${launch.config} --from "$SHOOTOUT_RESTORE_DIR/${system}.tar"`,
  };
}

const b8 = (extra: Partial<ArmSpec> = {}): ArmSpec => ({ id: 'component-b8000', mode: 'packed', budget: 8000, label: 'component, 8,000 tokens', ...extra });

/** Every Q1 cell, in campaign order. */
export function generateCells(): CellDefinition[] {
  const cells: CellDefinition[] = [];
  const sonnetRows = { judges: FRONTIER_JUDGES, readers: [SONNET], sample: null };
  const everyRow = { judges: FRONTIER_JUDGES, readers: null, sample: null };
  const repeatsSonnet = { count: 10, readers: [SONNET] };
  const repeatsAll = { count: 10, readers: null };
  const sweep = (readers: string[], set: SetId, questions: Selection | null, frontier: ArmDefinition['frontier']): ArmSpec[] => [2000, 16000].map(b => ({ id: `component-b${b}`, mode: 'packed' as const, budget: b, set, questions, readers, frontier, label: `component, ${b.toLocaleString('en-US')} tokens (sweep)` }));

  const think: ArmSpec = { id: 'whole-think', mode: 'own-answer', variant: 'think', label: 'gbrain think (full surface, each reader)', frontier: everyRow, judge_repeats: repeatsAll };
  const synthesize: ArmSpec = { id: 'whole-synthesize', mode: 'own-answer', variant: 'synthesize', readers: ['system-default'], label: 'gbrain synthesize (own answer, starter surface)' };
  /** `think` is a full-surface op, so it runs in its own cell on a stack started with GBRAIN_FULL_SURFACE=1; every starter-surface row keeps a starter-only stack. */
  const fullSurface = (set: SetId) => makeCell(set, 'gbrain-defaults', 'full-surface', [think]);

  // S1, BEAM-10M: the headline.
  const s1Sweep = SETS['S1-sweep'].selection;
  for (const system of ['gbrain-defaults', ...EXT_BEAM, ...PASSIVE_BASELINES]) {
    const arms: ArmSpec[] = [
      b8({ reader_replicates: { [SONNET]: 3 }, frontier: sonnetRows, judge_repeats: repeatsSonnet, ...(system === 'gbrain-defaults' ? { anchor: true } : {}) }),
      ...sweep(READERS, 'S1-sweep', s1Sweep, sonnetRows),
    ];
    if (system !== 'baseline-recency' && system !== 'baseline-none') arms.push({ id: 'whole-default', mode: 'native-default', label: 'whole system, own default amount', frontier: sonnetRows, ...(system === 'gbrain-defaults' ? { anchor: true } : {}) });
    if (system === 'gbrain-defaults') arms.push(synthesize);
    cells.push(makeCell('S1', system, headlineConfig(system, 'beam', 'S1'), arms));
    if (system === 'gbrain-defaults') cells.push(fullSurface('S1'));
  }
  cells.push(makeCell('S1', 'baseline-full-context', 'baseline', [{ id: 'whole-full-context', mode: 'full-context', label: 'whole history, where it fits', frontier: sonnetRows }]));
  cells.push(makeCell('S1', 'baseline-file-agent', 'baseline', [{ id: 'whole-agent', mode: 'agent', label: 'file agent, uncapped grep, 40 turns', frontier: everyRow, judge_repeats: repeatsAll }]));

  // T2 sets: per-set frontier sample of about 300 items across the set's judged arms.
  const t2 = (set: SetId, family: 'beam' | 'locomo') => {
    const out: CellDefinition[] = [];
    for (const system of ['gbrain-defaults', ...EXT_BEAM, ...PASSIVE_BASELINES]) {
      const arms: ArmSpec[] = [b8({ judge_repeats: repeatsSonnet, ...(system === 'gbrain-defaults' ? { anchor: true } : {}) })];
      if (set === 'S2b') arms.push(...sweep([SONNET], set, null, null));
      if (system === 'gbrain-defaults' && set !== 'S3') arms.push(synthesize);
      out.push(makeCell(set, system, headlineConfig(system, family), arms));
      if (system === 'gbrain-defaults') out.push(fullSurface(set));
    }
    if (set === 'S2b') out.push(makeCell(set, 'gbrain-defaults', 'common-embedder', [b8({ label: 'component diagnostic, text-embedding-3-large at 1,536 dimensions' })]));
    if (set === 'S2a' || set === 'S3') for (const system of EXT_BEAM.filter(s => headlineConfig(s, family) !== 'common')) out.push(makeCell(set, system, 'common', [b8({ label: 'component, 8,000 tokens, common configuration (diagnostic)' })]));
    out.push(makeCell(set, 'baseline-full-context', 'baseline', [{ id: 'whole-full-context', mode: 'full-context', label: 'whole history, where it fits' }]));
    out.push(makeCell(set, 'baseline-file-agent', 'baseline', [{ id: 'whole-agent', mode: 'agent', label: 'file agent, uncapped grep, 40 turns', frontier: everyRow, judge_repeats: repeatsAll }]));
    if (set === 'S3') {
      out.push(makeCell(set, 'ext-agent-runtime', 'recipe', [{ id: 'whole-agent', mode: 'agent', label: 'agent runtime, sessions as files' }]));
      for (const system of ['gbrain-defaults', ...EXT_BEAM, 'baseline-hybrid']) out.push(makeCell(set, system, headlineConfig(system, family), [{ id: 'retrieval-only', mode: 'retrieval-only', label: 'second ingest (disclosed replicate), retrieval only' }], { ingest_replicate: 2 }));
    }
    return withFrontierSample(out, set);
  };
  cells.push(...t2('S2b', 'beam'), ...t2('S2a', 'beam'), ...t2('S3', 'locomo'));

  // S4 and S5: LongMemEval regression and scale rows.
  const slice = SETS['S4-slice'].selection;
  cells.push(...withFrontierSample([
    makeCell('S4', 'gbrain-defaults', 'shipped-defaults', [
      b8({ readers: [SONNET], anchor: true, label: 'component, 8,000 tokens, 500-question regression (claude-sonnet-5-5 only)' }),
      b8({ id: 'component-b8000-slice', set: 'S4-slice', questions: slice, anchor: true, label: 'component, 8,000 tokens, shootout slice' }),
    ]),
    ...[...EXT_LME, ...PASSIVE_BASELINES].map(system => makeCell('S4-slice', system, headlineConfig(system, 'lme'), [b8()])),
  ], 'S4-slice'));
  cells.push(...withFrontierSample(['gbrain-defaults', ...EXT_LME, ...PASSIVE_BASELINES].map(system => makeCell('S5', system, headlineConfig(system, 'lme'), [b8({ ...(system === 'gbrain-defaults' ? { anchor: true } : {}) })])), 'S5'));
  return cells;
}

/**
 * The preregistered paid dev smokes (re-pricing, token calibration and the shrink rule's dev strengths): every system's
 * 8k component arm with the three readers and the canonical judge on one LoCoMo dev conversation, gbrain synthesize, the
 * file agent and full context on the same questions, and a retrieval-only ingest of one BEAM-1M dev conversation for
 * each LLM-extracting system (the ingest-cost projection behind the 48-hour and 1.5x rules).
 */
export function generateSmokeCells(): CellDefinition[] {
  const synthesize: ArmSpec = { id: 'whole-synthesize', mode: 'own-answer', variant: 'synthesize', readers: ['system-default'], label: 'gbrain synthesize (own answer, starter surface)' };
  const cells = ['gbrain-defaults', ...EXT_BEAM, ...PASSIVE_BASELINES].map(system =>
    makeCell('S3-smoke', system, headlineConfig(system, 'locomo'), [b8({ label: 'component, 8,000 tokens (dev smoke)' }), ...(system === 'gbrain-defaults' ? [synthesize] : [])]));
  cells.push(makeCell('S3-smoke', 'baseline-file-agent', 'baseline', [{ id: 'whole-agent', mode: 'agent', label: 'file agent, uncapped grep, 40 turns (dev smoke)' }]));
  cells.push(makeCell('S3-smoke', 'baseline-full-context', 'baseline', [{ id: 'whole-full-context', mode: 'full-context', label: 'whole history (dev smoke)' }]));
  // Each system's own default amount (the S1 whole-default arm's evidence size), read by claude-sonnet-5-5 only: the
  // vendor-default token assumption. The temporal graph is left out: its LoCoMo recipe ingest costs many times the
  // plan, and its S1 row runs the common configuration.
  for (const system of ['gbrain-defaults', ...EXT_BEAM.filter(s => s !== 'ext-temporal-graph'), 'baseline-hybrid'])
    cells.push(makeCell('S3-smoke-default', system, headlineConfig(system, 'locomo'), [{ id: 'whole-default', mode: 'native-default', readers: [SONNET], label: 'whole system, own default amount (dev smoke, claude-sonnet-5-5)' }]));
  const probes: Array<[string, string]> = [['ext-extract-first', 'common'], ['ext-memory-bank', 'recipe'], ['ext-graph-pipeline', 'recipe'], ['ext-graph-pipeline', 'common'], ['ext-temporal-graph', 'common']];
  for (const [system, configuration] of probes) {
    const cell = makeCell('S2b-ingest', system, configuration, [{ id: 'retrieval-only', mode: 'retrieval-only', label: 'ingest-cost probe, retrieval only' }]);
    // The temporal graph's LoCoMo smoke ingested at many times the planned rate, and the graph pipeline's whole-
    // conversation probe was on course for about two days, so their BEAM-1M probes write the first tenth of the
    // conversation (93 of 928 sessions) and the projection scales from that prefix.
    cells.push(system === 'ext-temporal-graph' || system === 'ext-graph-pipeline' ? { ...cell, ingest_sessions: 93 } : cell);
  }
  return cells;
}

/**
 * The SOTA loop's dev test (decision D2a): the grep agent (baseline-file-agent) and the gbrain agent (gbrain-defaults in
 * process, systems/gbrain-agent.ts) on SOTA-dev's answerable public BEAM-1M questions. Each cell holds the frontier
 * readers in one arm and particle-1 in another, so the particle-1 rows run in their own paid window (`--arms
 * whole-agent-particle`). Each answer gets one grade, its frontier judge (descriptive_view false: no canonical
 * instrument judge, so no gpt-4.1-mini or gpt-4o call), the SOTA leader cache's judge for its reader (SOTA_LEADER_JUDGES), so sota/leader.ts import keeps every scored answer; particle-1's answers by claude-opus-5-5, the
 * crew's judge for particle-1 (GBEV-3, 2026-11-12). No write-to-queryable probes. Outside the counted list, the block totals and the publication (addon_cells).
 */
/** The SOTA leader cache's judge for each frontier reader, as nightly/adapters.ts judgeFor: claude-opus-5-5 for OpenAI readers, gpt-6.2-astra otherwise. */
export const SOTA_LEADER_JUDGES: Record<string, string> = Object.fromEntries(FRONTIER_READERS.map(r => [r, r.startsWith('openai:') ? 'anthropic:claude-opus-5-5' : 'openai:gpt-6.2-astra']));
export function generateSotaDevCells(): CellDefinition[] {
  const arms = (label: string): ArmSpec[] => [
    { id: 'whole-agent', mode: 'agent', label, readers: [...FRONTIER_READERS], frontier: { ...perReader([...FRONTIER_READERS]), judges: [...new Set(Object.values(SOTA_LEADER_JUDGES))].sort(), judge_by_reader: { ...SOTA_LEADER_JUDGES } } },
    { id: 'whole-agent-particle', mode: 'agent', label: `${label} (particle-1)`, readers: ['particle:particle-1'],
      frontier: { ...perReader(['particle:particle-1']), judges: ['anthropic:claude-opus-5-5'], judge_by_reader: { 'particle:particle-1': 'anthropic:claude-opus-5-5' } } },
  ];
  const extra = { block: 'SOTA-dev' as const, probes: { sample: 0, seed: 'sota-probes-dev', conversations: 0 }, runner: 'in-process' as const, descriptiveView: false as const };
  return [
    makeCell('SOTA-dev', 'baseline-file-agent', 'baseline', arms('file agent, uncapped grep, 40 turns'), extra),
    makeCell('SOTA-dev', 'gbrain-defaults', 'agent-tools', arms('gbrain agent: query, search and get_page, 40 turns'), extra),
  ];
}

/** The SOTA loop's frontier plan: every answer judged by one frontier judge of another family, at the pinned settings. */
const perReader = (readers: string[]): NonNullable<ArmDefinition['frontier']> => ({ judges: [...new Set(readers.map(frontierJudgeOf))].sort(), readers: null, sample: null, per_reader: true, settings: { ...PER_READER_JUDGE_SETTINGS } });

/**
 * The SOTA loop's leader cache (decision D5a, eval/runner/sota/leader.ts): the strongest baseline on each nightly pool,
 * for the nightly's frontier readers. BEAM-1M's is the grep agent on the pool questions the dev test leaves out (the
 * dev test's own grep-agent rows cover the rest); LongMemEval-S's is the whole history, which fits both readers. One arm
 * per reader, so a stale leader row re-buys one reader only. Judged like the dev test.
 */
export function generateSotaLeaderCells(): CellDefinition[] {
  const short: Record<string, string> = { 'anthropic:claude-opus-5-5': 'opus', 'openai:gpt-6.2-sol': 'sol', 'gemini:gemini-4-neon': 'neon' };
  const arms = (id: string, mode: ArmMode, label: string): ArmSpec[] => FRONTIER_READERS.map(r => ({ id: `${id}-${short[r]}`, mode, label: `${label} (${r})`, readers: [r], frontier: perReader([r]) }));
  const extra = { block: 'SOTA-leader' as const, probes: { sample: 0, seed: 'sota-probes-leader', conversations: 0 }, runner: 'in-process' as const, descriptiveView: false as const };
  return [
    makeCell('SOTA-leader-beam', 'baseline-file-agent', 'baseline', arms('whole-agent', 'agent', 'file agent, uncapped grep, 40 turns'), extra),
    makeCell('SOTA-leader-lme', 'baseline-full-context', 'baseline', arms('whole-full-context', 'full-context', 'whole history'), extra),
  ];
}

/** A stratified ~300-item frontier re-judge per set: the sample spread over the set's judged arms that have no other frontier scope. */
function withFrontierSample(cells: CellDefinition[], set: SetId): CellDefinition[] {
  const open = cells.flatMap(c => c.arms.filter(a => a.set === set && !a.frontier && a.mode !== 'retrieval-only' && a.readers.length && a.readers[0] !== 'system-default'));
  const items = open.reduce((s, a) => s + a.readers.length, 0);
  const sample = items ? Math.max(1, Math.ceil(300 / items)) : 0;
  return cells.map(c => {
    const arms = c.arms.map(a => open.includes(a) ? { ...a, frontier: { judges: FRONTIER_JUDGES, readers: null, sample } } : a);
    const base = { ...c, arms };
    return { ...base, estimate: estimateCell(base) };
  });
}

export function buildManifest(): Manifest {
  const cells = generateCells();
  const blocks = (Object.keys(PLAN_BLOCKS) as Q1BlockId[]).map(id => {
    const estimate = Math.round(cells.filter(c => c.block === id).reduce((s, c) => s + c.estimate.usd, 0) * 100) / 100;
    return { id, label: PLAN_BLOCKS[id].label, plan_usd: PLAN_BLOCKS[id].plan_usd, estimate_usd: estimate, cap_usd: Math.round(estimate * 150) / 100 };
  });
  const models = [...READERS, ...FRONTIER_JUDGES, ASSUMPTIONS.judge.lme.model, ASSUMPTIONS.judge.beam.model, 'anthropic:claude-haiku-4-5'].map(m => [m, priceOf(m)] as const);
  return {
    schema: MANIFEST_SCHEMA, generated_by: 'bun eval/runner/q1/cells/definitions.ts', preregistration: PREREGISTRATION, readers: READERS, effort: 'medium',
    prices: Object.fromEntries(models.sort(([a], [b]) => (a < b ? -1 : 1))), assumptions: ASSUMPTIONS,
    sets: Object.values(SETS), blocks, cells, smoke_cells: generateSmokeCells(), addon_cells: [...generateSotaDevCells(), ...generateSotaLeaderCells()], sota_assumptions: SOTA_ASSUMPTIONS,
    total_usd: Math.round(blocks.reduce((s, b) => s + b.estimate_usd, 0) * 100) / 100,
    plan_total_usd: Object.values(PLAN_BLOCKS).reduce((s, b) => s + b.plan_usd, 0) + PLAN_SHARED_USD, cap_usd: CAP_USD,
  };
}

export const manifestText = (m: Manifest = buildManifest()) => JSON.stringify(m, null, 2) + '\n';

export function loadManifest(path = MANIFEST_PATH): Manifest {
  return JSON.parse(readFileSync(path, 'utf8')) as Manifest;
}

export const manifestSha256 = (path = MANIFEST_PATH) => createHash('sha256').update(readFileSync(path)).digest('hex');

// ─── Validation (mirrors schema.json) ───────────────────────────────

const ID = /^[a-z0-9][a-z0-9.-]{0,79}$/;
const MODES: readonly ArmMode[] = ['packed', 'native-default', 'own-answer', 'agent', 'full-context', 'retrieval-only'];

function selectionProblems(s: Selection, where: string): string[] {
  if (!s || typeof s !== 'object') return [`${where} must be an object`];
  if (s.kind === 'all') return [];
  if (s.kind === 'per-conversation') return Number.isInteger(s.per_conversation) && s.per_conversation > 0 && typeof s.seed === 'string' && s.seed ? [] : [`${where}: per-conversation needs a positive per_conversation and a seed`];
  if (s.kind === 'stratified') return Number.isInteger(s.limit) && s.limit > 0 && ['category', 'conversation-category'].includes(s.stratify) && typeof s.seed === 'string' && s.seed ? [] : [`${where}: stratified needs a positive limit, stratify category|conversation-category and a seed`];
  if (s.kind === 'shootout-slice') return Number.isInteger(s.limit) && s.limit > 0 && Number.isInteger(s.seed) ? [] : [`${where}: shootout-slice needs an integer limit and seed`];
  if (s.kind === 'ids') return Array.isArray(s.ids) && s.ids.length && s.ids.every(id => typeof id === 'string' && id) && new Set(s.ids).size === s.ids.length ? [] : [`${where}: ids needs a non-empty list of distinct question ids`];
  return [`${where}: unknown selection kind ${JSON.stringify((s as { kind?: unknown }).kind)}`];
}

export const F6_BLOCK_IDS: readonly F6BlockId[] = ['F6-S1', 'F6-T2', 'F6-D8', 'F6-S4', 'F6-dry', 'F6-P1'];
export const RS1_BLOCK_IDS: readonly RS1BlockId[] = ['RS1-S1', 'RS1'];
export const BG1_BLOCK_IDS: readonly BG1BlockId[] = ['BG1-S1', 'BG1'];
export const BG1C_BLOCK_IDS: readonly BG1CBlockId[] = ['BG1C-smoke', 'BG1C'];
export const BG1C2_BLOCK_IDS: readonly BG1C2BlockId[] = ['BG1C2-smoke', 'BG1C2'];
export const BN10_BLOCK_IDS: readonly BN10BlockId[] = ['BN10-dry', 'BN10', 'BN10-agent-dry', 'BN10-agent', 'BN10-agent-particle', 'BN10-agent-particle-dry'];
export const SOTA_BLOCK_IDS: readonly SotaBlockId[] = ['SOTA-dev', 'SOTA-leader'];
export const WEEKLY_LINE_BLOCK_IDS: readonly WeeklyLineBlockId[] = ['BGW', 'BGW-pilot', 'BGW-judge'];
export const CS1_BLOCK_IDS: readonly CS1BlockId[] = ['CS1', 'CS1-pilot', 'CS1-capacity'];

/** An arm's retrieval identity: only on gbrain cells whose stack runs F6 (GBRAIN_F6=1), on a packed, retrieval-only or native-default arm, naming a known op, its own arguments and all six overlay keys. */
function retrievalProblems(d: CellDefinition, a: ArmDefinition, w: string): string[] {
  const p: string[] = [];
  const r = a.retrieval!;
  if (d.system !== 'gbrain-defaults' || d.launch?.env.GBRAIN_F6 !== '1') p.push(`${w}: a retrieval identity runs only on a gbrain-defaults stack started with GBRAIN_F6=1`);
  if (a.mode !== 'packed' && a.mode !== 'retrieval-only' && a.mode !== 'native-default') p.push(`${w}: only packed, retrieval-only and native-default arms carry a retrieval identity`);
  if (!r || typeof r !== 'object' || !RETRIEVAL_ARGS[r.op]) return [...p, `${w}: retrieval.op must be query or recall`];
  const extra = Object.keys(r.args ?? {}).filter(k => !RETRIEVAL_ARGS[r.op].includes(k));
  if (extra.length) p.push(`${w}: ${r.op} takes no ${extra.join(', ')} (allowed: ${RETRIEVAL_ARGS[r.op].join(', ')})`);
  for (const k of ['limit', 'token_budget', 'budget_tokens']) if (k in (r.args ?? {}) && !(Number.isInteger(r.args[k]) && (r.args[k] as number) > 0)) p.push(`${w}: retrieval.args.${k} must be a positive integer`);
  const keys = Object.keys(r.overlay ?? {}).sort();
  if (keys.join() !== [...OVERLAY_KEYS].sort().join()) p.push(`${w}: retrieval.overlay must set exactly ${OVERLAY_KEYS.join(', ')}`);
  for (const [k, v] of Object.entries(r.overlay ?? {})) if (k === 'search.query_budget_unit' ? !['chunk', 'auto'].includes(v as string) : typeof v !== 'boolean') p.push(`${w}: retrieval.overlay ${k} has an invalid value ${JSON.stringify(v)}`);
  return p;
}

/**
 * A per-reader frontier plan (RS1): every reader in scope has a preregistered judge of another family that is not
 * particle-1, `judges` is exactly the derived set, and `per_reader` is never written false (Q1 and F6 manifests omit it).
 */
function perReaderProblems(a: ArmDefinition, w: string): string[] {
  const f = a.frontier!;
  if (f.per_reader !== true) return [`${w}: frontier.per_reader is true or absent`];
  const p: string[] = [];
  const derived = new Set<string>();
  for (const r of f.readers ?? a.readers) {
    let j: string;
    try { j = frontierJudgesFor(a, r)[0]; } catch (e) { p.push(`${w}: ${(e as Error).message}`); continue; }
    if (j.split(':')[0] === r.split(':')[0]) p.push(`${w}: ${j} would judge ${r}, a reader of its own family (GST-767)`);
    if (j.startsWith('particle:')) p.push(`${w}: particle-1 never judges a counted cell`);
    derived.add(j);
  }
  if ([...f.judges].sort().join() !== [...derived].sort().join()) p.push(`${w}: frontier.judges must be the per-reader judges of its readers (${[...derived].sort().join(', ')})`);
  if ((f.judge_by_reader || f.settings) && JSON.stringify(f.settings ?? null) !== JSON.stringify(PER_READER_JUDGE_SETTINGS)) p.push(`${w}: frontier.settings must pin the per-reader judges to ${JSON.stringify(PER_READER_JUDGE_SETTINGS)}, not ${JSON.stringify(f.settings ?? null)}`);
  return p;
}

/** Problems with one definition against the schema and the kind vocabulary; empty when it is runnable. */
export function definitionProblems(d: CellDefinition, kinds: ReadonlySet<string>): string[] {
  const p: string[] = [];
  if (d.schema !== CELL_SCHEMA) p.push(`schema must be ${CELL_SCHEMA}`);
  if (!ID.test(d.id ?? '')) p.push(`id ${JSON.stringify(d.id)} must be 1-80 characters of [a-z0-9.-]`);
  if (!ALL_SETS[d.set]) p.push(`set ${d.set} is unknown`);
  if (!(PLAN_BLOCKS as Record<string, unknown>)[d.block] && !([...F6_BLOCK_IDS, ...RS1_BLOCK_IDS, ...BG1_BLOCK_IDS, ...BG1C_BLOCK_IDS, ...BG1C2_BLOCK_IDS, ...SOTA_BLOCK_IDS, ...BN10_BLOCK_IDS, ...WEEKLY_LINE_BLOCK_IDS, ...CS1_BLOCK_IDS] as readonly string[]).includes(d.block)) p.push(`block ${d.block} is unknown`);
  if (!['dev', 'sealed', 'all'].includes(d.split)) p.push('split must be dev, sealed or all');
  p.push(...selectionProblems(d.selection, 'selection'));
  if (d.selection?.kind === 'ids' && d.split !== 'dev') p.push('an ids selection names dev questions only, since sealed ids never live in a manifest');
  if (!kinds.has(d.system)) p.push(`system ${d.system} is not a kind id in eval/systems/kinds.json`);
  if (!['shim', 'in-process'].includes(d.runner)) p.push('runner must be shim or in-process');
  if (!(Number.isInteger(d.ingest_replicate) && d.ingest_replicate >= 1)) p.push('ingest_replicate must be a positive integer');
  if (!(Number.isInteger(d.probes?.sample) && d.probes.sample >= 0 && d.probes.seed)) p.push('probes needs a sample size and a seed');
  if (d.ingest_sessions !== undefined && !(Number.isInteger(d.ingest_sessions) && d.ingest_sessions > 0)) p.push('ingest_sessions must be a positive whole number of sessions');
  if (d.only_conversations !== undefined && !(Array.isArray(d.only_conversations) && d.only_conversations.length && d.only_conversations.every(c => typeof c === 'string' && c) && d.split === 'dev')) p.push('only_conversations must list dev conversation ids on a dev-split cell');
  if (!Array.isArray(d.arms) || !d.arms.length) p.push('arms must list at least one arm');
  const keptUnitsOk = Number.isInteger(d.kept_units) && d.kept_units! > 0 && (d.benchmark === 'bgw'
    ? Array.isArray(d.week?.worlds) && d.shards > 1 && d.shards === Math.ceil(d.week!.worlds.length / d.kept_units!)
    : (d.benchmark === 'beam-rs1' || d.benchmark === 'bg1' || d.benchmark === 'bg1c' || d.benchmark === 'bg1c2') && d.shards === Math.ceil(ALL_SETS[d.set].conversations / d.kept_units!));
  if (d.kept_units !== undefined && !keptUnitsOk) p.push('kept_units runs a beam-rs1, bg1, bg1c or bg1c2 cell over the custodian\'s kept list, or a Set W cell over its week\'s worlds, in units of a positive number of conversations, one shard per unit');
  if (d.benchmark === 'bgw' && d.shards > 1 && d.kept_units === undefined) p.push('a Set W cell that runs as more than one launch unit names how many of its week\'s worlds each unit runs (kept_units)');
  if (d.scoring !== undefined && !(d.scoring === 'key-match' && d.descriptive_view === false && (d.arms ?? []).every(a => a.frontier === null && a.judge_repeats === null))) p.push('scoring is key-match or absent, and key-match only on a cell with no canonical judge (descriptive_view false) whose arms have no frontier judges or judge repeats, so no model judges any answer');
  if (d.descriptive_view !== undefined && d.scoring !== 'key-match' && !(d.descriptive_view === false && (d.arms ?? []).every(a => a.mode === 'retrieval-only' || (a.frontier?.per_reader === true && a.frontier.readers === null && a.frontier.sample === null && Object.values(a.reader_replicates ?? {}).every(n => n <= 1))))) p.push('descriptive_view is false or absent, and false only when every judged arm gives every answer its per-reader gating judge (frontier.per_reader over all readers, one replicate each, unsampled), so no answer goes ungraded without the canonical judge');
  if ((d.benchmark === 'bgw') !== (d.week !== undefined)) p.push('a Set W (bgw) cell names its week (launch, world_end, batch, worlds), and only a Set W cell does');
  if (d.week !== undefined) {
    const w = d.week.worlds;
    if (!(Array.isArray(w) && w.length >= 1 && w.length <= BGW_WORLDS_PER_WEEK && new Set(w).size === w.length && w.every(id => bgwSlotOf(id) !== null))) p.push(`week.worlds must list 1 to ${BGW_WORLDS_PER_WEEK} distinct Set W world ids (bgw- and four digits)`);
  }
  if (d.gbrain_build !== undefined && !(d.system === 'gbrain-defaults' && d.launch?.env.GBRAIN_SHA === d.gbrain_build.commit)) p.push('gbrain_build names the build of a gbrain cell, whose launch GBRAIN_SHA is its commit');
  if (d.brain_snapshot_reuse !== undefined && !(d.runner === 'in-process' && d.system === 'gbrain-defaults' && d.brain_snapshot_reuse.read_only === true && ID.test(d.brain_snapshot_reuse.source_cell ?? '') && d.brain_snapshot_reuse.source_cell !== d.id)) {
    p.push('brain_snapshot_reuse is only valid on an in-process gbrain-defaults cell with read_only: true and a valid distinct source_cell id');
  }
  if (d.system === 'gbrain-defaults' && runsF6(d)) {
    if (!(Number(d.launch?.env.GBRAIN_F6_EXTRACT_CAP_USD) > 0)) p.push('a gbrain cell on the F6 build (GBRAIN_F6=1) needs a positive GBRAIN_F6_EXTRACT_CAP_USD in its launch environment, the runaway cap on gbrain\'s own extraction');
    if (!(ingestRate(d) > 0)) p.push(`a gbrain cell on the F6 build needs a positive ingest rate for ${d.system}:${d.configuration} (F6_ASSUMPTIONS or RS1_ASSUMPTIONS ingest_usd_per_mtok), or its estimate and lease leave ingest out`);
  }
  const ids = new Set<string>();
  for (const a of d.arms ?? []) {
    const w = `arm ${a.id}`;
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(a.id ?? '') || ids.has(a.id)) p.push(`${w}: id must be unique, 1-40 characters of [a-z0-9-]`);
    ids.add(a.id);
    if (a.cell_id !== `${d.id}.${a.id}`) p.push(`${w}: cell_id must be ${d.id}.${a.id}`);
    if (!ALL_SETS[a.set]) p.push(`${w}: set ${a.set} is unknown`);
    if (a.retrieval !== undefined) p.push(...retrievalProblems(d, a, w));
    if (!MODES.includes(a.mode)) p.push(`${w}: mode must be one of ${MODES.join(', ')}`);
    if (a.mode === 'packed' && !(Number.isInteger(a.budget) && (a.budget as number) > 0)) p.push(`${w}: a packed arm needs a positive token budget`);
    if (a.mode !== 'packed' && a.budget !== null) p.push(`${w}: only packed arms carry a budget`);
    if ((a.mode === 'packed' || a.mode === 'retrieval-only') && a.policy !== 'fixed-evidence') p.push(`${w}: ${a.mode} arms retrieve under fixed-evidence`);
    if (a.mode === 'native-default' && a.policy !== 'vendor-default') p.push(`${w}: native-default arms retrieve under vendor-default`);
    if (a.mode === 'own-answer' && !a.variant) p.push(`${w}: own-answer arms name their variant (synthesize or think)`);
    if (a.mode !== 'retrieval-only' && !a.readers?.length) p.push(`${w}: a judged arm needs at least one reader`);
    if (a.questions) p.push(...selectionProblems(a.questions, `${w} questions`));
    for (const [r, n] of Object.entries(a.reader_replicates ?? {})) if (!a.readers.includes(r) || !(Number.isInteger(n) && n >= 1)) p.push(`${w}: reader_replicates.${r} must name one of its readers with a positive count`);
    if (a.frontier?.per_reader) p.push(...perReaderProblems(a, w));
  }
  return p;
}

if (import.meta.main) {
  writeFileSync(MANIFEST_PATH, manifestText());
  console.log(`${join('eval/runner/q1/cells', 'q1-cells.json')} written (${buildManifest().cells.length} cells)`);
}
