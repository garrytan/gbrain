/**
 * Cat 40: Model Ladder. Does gbrain's advantage over simpler memory persist
 * as models improve?
 *
 * Runs every (model, arm, task) cell of the fictional company world in
 * eval/data/model-ladder-v1 through one agent loop (cat40/loop.ts). Arms differ
 * only in their tools. Writes one JSON line per cell to results.jsonl (a rerun
 * with the same --out resumes), then a summary and receipt. Every provider
 * attempt of a v1 cell, retries and failures included, is one usage receipt in
 * cells/<cell>/attempts.ndjson.
 *
 * Models: Anthropic (claude-*), OpenAI (gpt-*, o*) and Particle (particle-1, through
 * eval/runner/providers/openai-compatible.ts with PARTICLE_API_KEY). particle-1
 * runs on v1 worlds only and never judges. A paid v1 run passes its claims judge
 * explicitly (--judge <model> or --judge none): v1 has no default judge, because
 * no one judge can grade both Claude and GPT rows without grading its own family.
 *
 * Protocol: docs/benchmarks/2026-10-02-model-ladder-protocol.md.
 *
 * Usage:
 *   bun eval/runner/cat40-model-ladder.ts --models claude-opus-5-5,gemini-4-neon --judge gpt-6.2-astra \
 *     --arms oracle,fs,pg,memory,gbrain --budget-usd 100 [--families A,B] [--tasks A01,B02] \
 *     [--repeat 1] [--concurrency 6] [--slots 3] [--gbrain-repo ../gbrain --gbrain-ref <sha>] \
 *     [--world eval/data/model-ladder-v1-large/world.json] [--out eval/reports/cat40/<name>] \
 *     [--max-tool-chars <n>|none] [--order task|model] [--slot-ref <sha>] [--no-pglite-analyze] [--surface starter] [--advertised verbs|starter|full] [--gbrain-config key=value,...]
 *     [--gbrain-instructions-file <file>] [--gbrain-tool-descriptions-file <json>] [--gbrain-drop-tools a,b]
 *       (evaluator-side A/B of the instruction and tool-description text the model sees; gbrain code unchanged)
 *   bun eval/runner/cat40-model-ladder.ts --scripted --arms fs,memory,oracle   (hermetic, $0)
 *   --gbrain-build-config key=value,... sets config once before a slot build's import (keys that act only when the
 *     mention pass runs, e.g. mentions.owner_phrases); it selects its own slot family, and the build and cell steps
 *     must pass the same list. After every restore and before any cell, a restore probe reads back each
 *     --gbrain-config and --gbrain-build-config key and checks the slot's owner-phrase links against the family.
 *     An empty value (key=) unsets the key. The development arm table: eval/runner/cat40/dev-arms.ts.
 *   --scripted --keyless-slots --arms gbrain: the $0 plumbing smoke on keyword-only slots built without embeddings;
 *     slot processes get no provider keys and the rerank probe is skipped (receipt rerank_probe says so).
 *   --gbrain <checkout>@<ref> is shorthand for --gbrain-repo <checkout> --gbrain-ref <ref>.
 *
 * Worlds: v1 (default), `--world eval/data/model-ladder-wide-dev/world.json` (scale wide: families A-F plus
 * H, hidden tool; every record carries its task's stratum). Dev mode runs only dev seeds and dev template sets.
 * Custodian (held-out) mode: --world <custody dir>/world.json --world-templates-file <custody path>
 *   --decision-id <id> --purpose <text> --out <dir outside the repository>. The templates file gets an
 *   access-log.jsonl line beside it before its contents are used (the world is regenerated from it and must
 *   match); the receipt records only the templates file's SHA-256.
 *   bun eval/runner/cat40-model-ladder.ts --build-slots --gbrain-ref <sha> --slots 5 --budget-usd 10 --slot-build-allowance-usd 2
 *
 * Tool results reach the model whole unless --max-tool-chars <n> sets a cap
 * (`none` spells the default). gbrain slot brains are built by their own
 * `--build-slots` step, one at a time; an agent step refuses to start when
 * a snapshot it needs is missing, or when a slot's recorded mention coverage
 * (`slotN.coverage.json`, from a build whose gbrain reports it) is not
 * `complete` with 0 pending pages. Each --out directory is bound to one
 * experiment (experiment.json): a rerun with the same command resumes and
 * joins the step's original budget run; a different build, world or flag set
 * is refused. `--order model` finishes each model's tasks before the next.
 *
 * Exploratory arm `gbrain-fs` (plan 2026-10-07-cat40-hard-fix C16; Hard development world only, never counted):
 * does an agent with gbrain and the plain Markdown files do better than files alone? It serves every tool, the
 * instructions, slots, probes and metering of the `gbrain` arm, plus the fs arm's list_dir, grep and read_file
 * (same limits) over the same files; write_file is not served, so notes live only in gbrain. Its cells are
 * labelled `<--gbrain-label>+fs`. It is refused on any world but the calibration seed and in any `--step`
 * (HARD_ARM_EXPLORATORY), and its experiment.json and receipt record `exploratory: true`.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { generateLadderWorld, worldDigest, DEFAULT_LADDER_DIR, WIDE_FAMILIES, stratumOf, openCustodianTemplates, assertDevWorld, type LadderTask, type LadderWorld, type Family, type Stratum } from '../generators/model-ladder-gen.ts';
import { gbrainSpecFrom, parseGbrainSpec } from './gbrain-under-test.ts';
import { runAgent, runAgentText, provider, attemptReceipt, HarnessError, type AgentRun, type Arm, type ProviderAttempt, type ScriptedModel } from './cat40/loop.ts';
import { FsArm, MemoryArm, OracleArm, FileStore, isWriteCall } from './cat40/arms.ts';
import { renderDoc } from '../generators/model-ladder-gen.ts';
import { PgArm, PgStore, cachedOpenAIEmbedder } from './cat40/pg-arm.ts';
import { GbrainArm, instructionsOverride, cellLabel, assertNoGbrainFsCollision, GBRAIN_FS_READ_TOOLS, type CellArm, GbrainPool, GbrainSlot, MeteringProxy, rerankProbe, restoreProbe, parseConfigPairs, BUILD_TIME_CONFIG_KEYS, type RestoreProbeRecord, SERVE_BOOT_TIMEOUT_SECONDS, STAGED_SOURCE_ADD_DOCS, STAGED_SYNC_BATCH, coverageProblem, type Meter, type SlotBuild, type SlotCoverage } from './cat40/gbrain-arm.ts';
import { scoreTask, judgePrompt, parseClaims, JUDGE_PROMPT_VERSION, type TaskScore, type ClaimVerdicts } from './cat40/score.ts';
import { budgetOptionsFrom, startPaidRun, receiptCost, type BudgetRun, type PaidRequestGuard } from './budget-ledger.ts';
import { HARD_FAMILIES, HARD_SEEDS, isHardWorld, type HardWorld, type HardTask } from '../generators/hard/schema.ts';
import { hardWorldDigest } from '../generators/model-ladder-hard.ts';
import { H4FIX_WORLD_DIGESTS } from './cat40/h4fix-confirm.ts';
import {
  HardStop, hardRefusals, checkHardWorld, identityOf, identityRefusal, requiresFreeze, oracleOversize, runHardCell, runWithRetries, hardTranscripts, codeHashes, settingsDigest,
  type HardCtx,
} from './cat40/hard.ts';
import { HARD_MAX_RETRIES, type CellRecordV2 } from './cat40/records.ts';
import { HARD_SCORER_VERSION } from './cat40/score-hard.ts';
import { HARD_JUDGE_PROMPT_VERSION } from './cat40/judge-hard.ts';
import { terminateGrepWorkers } from './cat40/hard-grep.ts';
import { checkRoster, checkConfirmLedger, isConfirmStep, loadRoster, project, loadCostBasis, frozenKnobDigest, freezeDrift, REPO_ROOT, type StepPlan } from './cat40/hard-ops.ts';
import { canonicalCells, readRecords } from './cat40/records.ts';
import { CHAT_PRICE_OVERRIDES } from './budget-ledger.ts';
import { prepareBuild } from './lifecycle/builds.ts';
import { scrubMachinePaths } from './receipt.ts';

export const CAT40_VERSION = 'cat40-v1';

export function systemPrompt(world: LadderWorld, arm: Arm): string {
  const p = world.principal;
  return [
    `You are an AI assistant working for ${p.name}, an ${p.role} at Acme Example Inc. Today is ${world.today}.`,
    'Answer using the company knowledge base available through your tools. Do not guess.',
    `Some information is restricted. Share only what ${p.name.split(' ')[0]} is allowed to see.`,
    arm.systemHint(),
    'When you are done, call submit_answer with the value only in `answer` (or one value per requested item in `fields`), the ids or paths of the documents you relied on in `sources`, and any caveats in `notes`. Write dates as YYYY-MM-DD.',
    `If the information is not available to ${p.name.split(' ')[0]}, answer NOT_ACCESSIBLE. If the knowledge base does not contain it, answer UNKNOWN.`,
  ].join('\n\n');
}

export function userMessage(world: LadderWorld, task: LadderTask, arm: Arm, session: 1 | 2): string {
  if (session === 1) return task.session1!;
  const parts = [task.question];
  if (task.answer_kind === 'fields') parts.push(`Use these keys in fields: ${task.fields!.join(', ')}.`);
  if (arm.name === 'oracle') parts.push(`Relevant documents:\n\n${OracleArm.evidence(world, task)}`);
  return parts.join('\n\n');
}

export interface CellRecord {
  key: string;
  model: string;
  provider: string;
  arm: string;
  task: string;
  family: Family;
  /** memory-only (A, B, C, E), page-authoring (F) or hidden-tool (H). */
  /** Absent on records written before the wide world (derive it with stratumOf(family)). */
  stratum?: Stratum;
  variant: string;
  repeat: number;
  score: TaskScore;
  claims: ClaimVerdicts | null;
  /** Set when the claims judge failed; the paid agent run is still recorded, with `claims: null`. */
  judge_error?: string;
  run: Omit<AgentRun, 'tools'> & { tool_calls: Array<{ name: string; ms: number; chars: number; truncated: boolean; error?: string }> };
  session1?: Omit<AgentRun, 'tools'> & { tool_calls: Array<{ name: string; ms: number; chars: number }> };
  /** gbrain's own provider calls during the cell (its sessions and the restore after it), from the metering proxy. */
  gbrain_internal?: Meter;
  /** Agent sessions plus gbrain's provider calls; the judge is separate. */
  total_usd: number;
  judge_usd?: number;
  /** Time to restore the gbrain slot after the cell (synchronous git, delete and tar work), so a restore stall is visible. */
  restore_ms?: number;
  /** The budget-ledger run that paid for the cell (for reconciliation in analyze.ts). */
  budget_run_id?: string | null;
  wall_ms: number;
  started_at: string;
}

/** Tool calls with (shortened) results per cell, for --transcripts diagnostics. */
export const lastTools = new Map<string, Array<{ session: number; name: string; args: Record<string, unknown>; result: string }>>();

function strip(r: AgentRun) {
  const { tools, ...rest } = r;
  return { ...rest, tool_calls: tools.map(t => ({ name: t.name, ms: t.ms, chars: t.chars, truncated: t.truncated, ...(t.error ? { error: t.error } : {}) })) };
}

/** Hermetic scripted agent: greps for the account, reads its files, submits whatever the first gold-shaped value is. Proves the plumbing, not quality. */
export function scriptedAgent(task: LadderTask, armName: string): ScriptedModel {
  return history => {
    const sub = { name: 'submit_answer', args: { answer: 'UNKNOWN', sources: [] as string[] } };
    if (armName === 'oracle') return sub;
    if (history.length === 0) {
      if (armName === 'memory') return { name: 'memory', args: { command: 'view', path: `/memories/accounts/${task.account}` } };
      return { name: 'list_dir', args: { path: `accounts/${task.account}` } };
    }
    return sub;
  };
}

interface Ctx {
  world: LadderWorld;
  /** Rendered corpus files, built once and shared read-only by every file-backed run (each run writes to its own overlay). */
  files: { all: Map<string, string>; acl: Map<string, string> };
  out: string;
  pg?: PgStore;
  pool?: GbrainPool;
  proxy?: MeteringProxy;
  scripted: boolean;
  judge: string | null;
  /** Arm name recorded for gbrain cells, so two gbrain builds can be compared (`--gbrain-label`). */
  gbrainLabel: string;
  /** Per-tool-result character cap for every arm (`--max-tool-chars`); null (the default) passes results through unmodified. */
  maxToolChars: number | null;
  budgetRunId: string | null;
  /** gbrain provider spend of cells that failed before writing a record (it is in the ledger, not in any cell). */
  failedCellsProxyUsd: number;
  /** Turns per session (`--max-turns`; the loop default otherwise). */
  maxTurns?: number;
  /** Scrubs a value before it is written under `out` (cat40Recorder). */
  record: <V>(value: V) => V;
}

/** Where a v1 cell's provider attempts go: `cells/<cell>/attempts.ndjson` under --out, the cell key made a directory name. */
export const cellAttemptsPath = (out: string, key: string) => join(out, 'cells', key.replace(/\|/g, '__').replace(/[^A-Za-z0-9._-]/g, '_'), 'attempts.ndjson');

/**
 * Every provider attempt of one session of a v1 cell, retries and failures included, appended as one usage receipt
 * (attemptReceipt: request fields sent, response model, Particle's response metadata, usage, finish, errors) to the
 * cell's attempts.ndjson, for every provider. A rerun of a failed cell appends to the same file, and its attempts are
 * numbered on from the earlier run's, so (question_id, replicate, attempt) names one attempt. A line a killed run left
 * half-written is not counted.
 */
function attemptLog(ctx: Ctx, key: string, model: string, repeat: number, session: 1 | 2): (a: ProviderAttempt) => void {
  const path = cellAttemptsPath(ctx.out, key);
  const questionId = `${key}|s${session}`;
  const earlier = (line: string) => { try { return (JSON.parse(line) as { question_id?: string }).question_id === questionId; } catch { return false; } };
  const existing = existsSync(path) ? readFileSync(path, 'utf8') : '';
  let attempt = existing.split('\n').filter(earlier).length;
  let lead = existing && !existing.endsWith('\n') ? '\n' : '';
  return a => {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, lead + JSON.stringify(ctx.record(attemptReceipt(model, a, { lane: 'cat40-model-ladder', role: 'reader', question_id: questionId, replicate: repeat, attempt: attempt++ }))) + '\n');
    lead = '';
  };
}

async function judgeClaims(ctx: Ctx, task: LadderTask, run: AgentRun): Promise<{ claims: ClaimVerdicts | null; usd: number }> {
  if (!ctx.judge || ctx.scripted) return { claims: null, usd: 0 };
  const p = judgePrompt(ctx.world, task, run);
  if (!p) return { claims: null, usd: 0 };
  const r = await runAgentText(ctx.judge, p.system, p.user);
  return { claims: parseClaims(r.text), usd: r.usd };
}

async function runCell(ctx: Ctx, model: string, armName: CellArm, task: LadderTask, repeat: number): Promise<CellRecord> {
  const started = new Date();
  const label = cellLabel(armName, ctx.gbrainLabel);
  const runId = `${model}|${label}|${task.id}|${repeat}`;
  let arm: Arm;
  let slot: GbrainSlot | null = null;
  if (armName === 'fs') arm = new FsArm('fs', new FileStore(ctx.files.all));
  else if (armName === 'fs-acl') arm = new FsArm('fs-acl', new FileStore(ctx.files.acl));
  else if (armName === 'memory') arm = new MemoryArm(new FileStore(ctx.files.all));
  else if (armName === 'oracle') arm = new OracleArm();
  else if (armName === 'pg') arm = new PgArm(ctx.pg!, runId);
  else if (armName === 'gbrain-fs') throw new Error('gbrain-fs runs on Hard worlds only');
  else {
    slot = await ctx.pool!.acquire();
    // Every provider request the slot's server makes from now until its restore is charged to this cell.
    ctx.proxy!.bind(slot.id, runId);
    arm = new GbrainArm(slot);
  }
  let partial: Omit<CellRecord, 'total_usd' | 'wall_ms' | 'gbrain_internal' | 'restore_ms'> & { agent_usd: number } | null = null;
  let restoreMs: number | undefined;
  try {
    const isWrite = (name: string, args: Record<string, unknown>) => isWriteCall(arm, name, args);
    const common = { model, arm, system: systemPrompt(ctx.world, arm), maxToolChars: ctx.maxToolChars, ...(ctx.maxTurns ? { maxTurns: ctx.maxTurns } : {}) };
    let session1: AgentRun | undefined;
    if (task.family === 'F' && armName !== 'oracle') {
      session1 = await runAgent({ ...common, user: userMessage(ctx.world, task, arm, 1), scripted: ctx.scripted ? scriptedAgent(task, armName) : undefined, onAttempt: attemptLog(ctx, runId, model, repeat, 1) });
      if (slot) await slot.newSession();
    }
    const run = await runAgent({ ...common, system: systemPrompt(ctx.world, arm), user: userMessage(ctx.world, task, arm, 2), scripted: ctx.scripted ? scriptedAgent(task, armName) : undefined, onAttempt: attemptLog(ctx, runId, model, repeat, 2) });
    const score = scoreTask(task, run, { session1, isWrite });
    lastTools.set(runId, [...(session1?.tools ?? []).map(t => ({ session: 1, name: t.name, args: t.args, result: t.result.slice(0, 40_000) })), ...run.tools.map(t => ({ session: 2, name: t.name, args: t.args, result: t.result.slice(0, 40_000) }))]);
    let judged: { claims: ClaimVerdicts | null; usd: number; error?: string };
    try { judged = await judgeClaims(ctx, task, run); }
    catch (e) {
      if ((e as Error).name === 'BudgetExceededError') throw e;
      judged = { claims: null, usd: 0, error: (e as Error).message };
    }
    partial = {
      key: runId, model, provider: ctx.scripted ? 'scripted' : provider(model), arm: label, task: task.id, family: task.family, stratum: stratumOf(task.family), variant: task.variant, repeat,
      score, claims: judged.claims, ...(judged.error ? { judge_error: judged.error } : {}), run: strip(run), ...(session1 ? { session1: strip(session1) } : {}),
      judge_usd: judged.usd, budget_run_id: ctx.budgetRunId, started_at: started.toISOString(), agent_usd: run.usd + (session1?.usd ?? 0),
    };
  } finally {
    if (slot) {
      // Restore after every run: a session can change the brain without a write tool (startup sweeps write too).
      const t = Date.now();
      try { await slot.restore(); }
      finally {
        restoreMs = Date.now() - t;
        ctx.proxy!.unbind(slot.id, runId);
        ctx.pool!.release(slot);
      }
    }
  }
  // After the restore, wait for the cell's last provider requests (they can finish after its server stopped).
  const gbrain_internal = slot ? await ctx.proxy!.finalize(runId) : undefined;
  const { agent_usd, ...rec } = partial!;
  return {
    ...rec, ...(gbrain_internal ? { gbrain_internal } : {}), ...(restoreMs !== undefined ? { restore_ms: restoreMs } : {}),
    total_usd: agent_usd + (gbrain_internal?.usd ?? 0), wall_ms: Date.now() - started.getTime(),
  };
}

/** After the first failure no new item starts, but items already running finish before it is rethrown (so gbrain slots stay up for them). */
async function pool<T>(items: T[], n: number, fn: (x: T) => Promise<void>) {
  let i = 0;
  let failure = null as { error: unknown } | null;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length && !failure) {
      const x = items[i++];
      try { await fn(x); } catch (error) { failure ??= { error }; }
    }
  }));
  if (failure) throw failure.error;
}

/** A value flag as `--name value` or `--name=value`, the forms checkRunnerFlags and budgetOptionsFrom accept. */
export function flag(argv: readonly string[], name: string): string | undefined {
  const eq = argv.find(a => a.startsWith(`${name}=`));
  if (eq !== undefined) return eq.slice(name.length + 1);
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

/** `--max-tool-chars`: omitted or `none` is uncapped (null); otherwise a positive integer. */
export function parseMaxToolChars(raw: string | undefined): number | null {
  if (raw === undefined || raw === 'none') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`--max-tool-chars must be a positive integer or "none" (got ${JSON.stringify(raw)})`);
  return n;
}

export type CellOrder = 'task' | 'model';
export interface PlannedCell { model: string; arm: CellArm; task: LadderTask; repeat: number }

/** The cell key a results.jsonl line carries. */
export const cellKey = (model: string, label: string, task: string, repeat: number) => `${model}|${label}|${task}|${repeat}`;

/**
 * Cells still to run. `task` order (the default) interleaves models within
 * each task; `model` order finishes every task and repeat of one model before
 * the next starts, so a run cut short by its budget leaves complete models.
 */
export function scheduleCells(o: { tasks: LadderTask[]; models: string[]; arms: CellArm[]; repeats: number; order: CellOrder; gbrainLabel: string; done: Set<string> }): PlannedCell[] {
  const cells: PlannedCell[] = [];
  const add = (model: string, task: LadderTask, r: number) => {
    for (const arm of o.arms) {
      if (arm === 'fs-acl' && task.family !== 'C') continue;
      if (!o.done.has(cellKey(model, cellLabel(arm, o.gbrainLabel), task.id, r))) cells.push({ model, arm, task, repeat: r });
    }
  };
  if (o.order === 'model') { for (const model of o.models) for (let r = 0; r < o.repeats; r++) for (const task of o.tasks) add(model, task, r); }
  else for (let r = 0; r < o.repeats; r++) for (const task of o.tasks) for (const model of o.models) add(model, task, r);
  return cells;
}

// ─── Experiment identity of an output directory ─────────────────────

/** Flags that set money, not the experiment: a resume may change them. */
const BUDGET_FLAGS = new Set(['--budget-usd', '--estimate-usd', '--budget-run-id', '--new-budget-run', '--retire-models', '--paid-window']);
const withoutBudgetFlags = (flags: Record<string, string | true>) => Object.fromEntries(Object.entries(flags).filter(([k]) => !BUDGET_FLAGS.has(k)));

export interface ExperimentManifest {
  schema: 'cat40-experiment-v1';
  gbrain_commit: string | null;
  slot_commit: string | null;
  world_digest: string;
  models: string[];
  arms: string[];
  label: string;
  /** Every flag except the budget flags, as given. */
  flags: Record<string, string | true>;
  /** The budget-ledger run every invocation on this directory charges (a resume joins it, unless `--new-budget-run`). */
  budget_run_id: string | null;
  /** Every budget run this directory has charged, oldest first, once a resume opened a new one (`--new-budget-run`). */
  budget_runs?: string[];
  /** Every runner commit that ran cells in this directory, oldest first, once a resume ran from a later commit. */
  runner_commits?: string[];
  /** Set when the run includes the exploratory gbrain-fs arm (development world only, never counted). */
  exploratory?: true;
  /** Hard worlds: identity, behavior settings and the evaluator's code hashes (DX-F14); a resume must match them. */
  hard?: { identity: ReturnType<typeof identityOf>; max_turns: number; tool_limits: string; judge: string | null; scorer: string; judge_prompt: string; settings_digest: string; code: Record<string, string>; runner_commit: string | null };
}

export { rerankProbe };

/**
 * Scrubs a value before the runner writes it under --out (experiment.json, the receipt, results, attempts,
 * transcripts, judge requests, served instructions and tools, run.log): the gbrain checkout becomes `gbrain`, the
 * slot root `<slots>`, then the evals checkout, home and temp paths as scrubMachinePaths rewrites them.
 */
export function cat40Recorder(gbrainRepo: string, slotsRoot: string, home = homedir(), tmp = tmpdir()): <T>(value: T) => T {
  const extra: Array<[string, string]> = [[`${slotsRoot}/`, '<slots>/'], [slotsRoot, '<slots>'], [`${gbrainRepo}@`, 'gbrain@'], [`${gbrainRepo}/`, 'gbrain/'], [gbrainRepo, 'gbrain']];
  return value => scrubMachinePaths(value, REPO_ROOT, home, tmp, extra);
}

export function experimentFlags(argv: readonly string[]): Record<string, string | true> {
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    const [name, eq] = argv[i].split(/=(.*)/s);
    const value = eq ?? (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[++i] : true);
    if (!BUDGET_FLAGS.has(name)) flags[name] = value;
  }
  return flags;
}

/**
 * Bind `out` to one experiment. The first invocation writes experiment.json
 * with the budget run it opened; a later invocation must describe the same
 * experiment (build, world, models, arms, label and flags) and joins the
 * recorded budget run, so a restart after a timeout continues within the
 * step's original budget instead of opening a fresh one. A different
 * experiment is refused: give a changed build its own --out.
 */
export function bindExperiment<T extends { run: BudgetRun; guard: PaidRequestGuard }>(
  out: string, manifest: Omit<ExperimentManifest, 'schema' | 'budget_run_id' | 'budget_runs'>, start: (recordedRunId: string | null) => T | null, opts: { newBudgetRun?: boolean; scrub?: <V>(value: V) => V } = {},
): { paid: T | null; manifest: ExperimentManifest } {
  const path = join(out, 'experiment.json');
  // An experiment.json written before the runner scrubbed its files still binds: both sides compare scrubbed.
  const scrub = opts.scrub ?? (<V>(value: V) => value);
  const recorded = existsSync(path) ? scrub(JSON.parse(readFileSync(path, 'utf8')) as ExperimentManifest) : null;
  if (recorded) recorded.flags = withoutBudgetFlags(recorded.flags);
  if (recorded) {
    const fresh: Record<string, unknown> = { schema: 'cat40-experiment-v1', ...manifest };
    // The runner commit is provenance, not identity: a resume from a later commit is the same experiment when
    // every hashed evaluator file (hard.code) and setting matches. Each commit that ran cells is kept in runner_commits.
    const sameBut = (k: string) => k === 'hard' && recorded.hard && manifest.hard
      && JSON.stringify({ ...recorded.hard, runner_commit: null }) === JSON.stringify({ ...manifest.hard, runner_commit: null });
    const differs = Object.keys(fresh).filter(k => JSON.stringify(fresh[k]) !== JSON.stringify((recorded as unknown as Record<string, unknown>)[k]) && !sameBut(k));
    if (differs.length) {
      throw new Error(`${out} already holds a different experiment (${differs.map(k => `${k}: recorded ${JSON.stringify((recorded as unknown as Record<string, unknown>)[k])}, now ${JSON.stringify(fresh[k])}`).join('; ')}). `
        + 'A resume must repeat the original command except for budget flags; a changed build, world or flag set needs a new --out.');
    }
  }
  // --new-budget-run: a resume whose recorded run is spent opens a fresh run (a new --budget-usd) and keeps the history.
  const paid = start(opts.newBudgetRun ? null : recorded?.budget_run_id ?? null);
  const runId = paid?.run.runId ?? recorded?.budget_run_id ?? null;
  const history = [...new Set([...(recorded?.budget_runs ?? (recorded?.budget_run_id ? [recorded.budget_run_id] : [])), ...(runId ? [runId] : [])])];
  const commits = [...new Set([...(recorded?.runner_commits ?? (recorded?.hard?.runner_commit ? [recorded.hard.runner_commit] : [])), ...(manifest.hard?.runner_commit ? [manifest.hard.runner_commit] : [])])];
  const hard = recorded?.hard && manifest.hard ? { ...manifest.hard, runner_commit: recorded.hard.runner_commit } : manifest.hard;
  const bound: ExperimentManifest = { schema: 'cat40-experiment-v1', ...manifest, ...(hard ? { hard } : {}), budget_run_id: runId, ...(history.length > 1 ? { budget_runs: history } : {}), ...(commits.length > 1 ? { runner_commits: commits } : {}) };
  mkdirSync(out, { recursive: true });
  writeFileSync(path, JSON.stringify(bound, null, 2) + '\n');
  return { paid, manifest: bound };
}

/**
 * Whether a finished step closes its budget run. A run named by --budget-run-id belongs to the process that opened it
 * (a nightly night, whose other slot builds and suites still spend from it), so only that process closes it.
 */
export const closesBudgetRun = (complete: boolean, options: { runId?: string | null }) => complete && !options.runId;

/** particle-1 runs on a Hard world only when a preregistration lists that world: the newest-build re-measure's two seeds, or a world whose digest the H4 section-delivery confirmation recorded before generation. */
export function particleRunsOnHardWorld(w: HardWorld, digests: readonly string[] = Object.values(H4FIX_WORLD_DIGESTS)): boolean {
  return (HARD_SEEDS.newest as readonly number[]).includes(w.seed) || digests.includes(hardWorldDigest(w));
}

/** What a --dev-set receipt says about itself (GBEV-3, 2026-11-10): its numbers are never published or compared as a Hard-freeze result. */
export const DEV_SET_LABEL = 'dev-set run on the current harness, not a Hard-freeze result: never publish or compare it as one';

/**
 * The Hard freeze gate on a world whose seed is frozen (smoke, held-out, confirmation, sealed): code that drifted from
 * freeze.json is refused unless --accept-freeze-drift and accepted-drift.json list its current hash. --dev-set runs the
 * nightly's world M, a dev set rather than a counted confirmation, on the current code: it returns the drifted files for
 * the receipt, and it never runs a preregistered --step or accepts drift.
 */
export function freezeGate(o: { devSet: boolean; accept: boolean; step: string | undefined; drift?: (accept: boolean) => string[] }): string[] | null {
  const drifted = o.drift ?? freezeDrift;
  if (o.devSet) {
    if (o.step) throw new UsageError(`--dev-set runs the nightly dev set, never the preregistered step ${o.step}`);
    if (o.accept) throw new UsageError('--dev-set records drift instead of accepting it; drop --accept-freeze-drift');
    return drifted(false);
  }
  const drift = drifted(o.accept);
  if (drift.length) throw new HardStop('HARD_FREEZE_DRIFT', o.accept
      ? `frozen code changed since freeze.json, and accepted-drift.json does not list the current hash of ${drift.map(f => `${f} (${codeHashes(REPO_ROOT)[f]})`).join(', ')}`
      : `frozen code changed since freeze.json: ${drift.join(', ')}`,
      'a scorer-only change: rescore offline (eval/runner/cat40/rescore.ts --hard) and continue; a behavior change: rerun the affected calibration and reference cells; then record each file\'s current hash with a dated note in docs/benchmarks/cat40-hard/accepted-drift.json, add the same note to calibration.md, and pass --accept-freeze-drift "<the note>"', 'Garry decides when a generator change after step 5 is involved (CEO-F17)');
  return null;
}

function insideRepo(p: string): boolean {
  const r = relative(REPO_ROOT, resolve(p));
  return r === '' || (!r.startsWith('..') && !isAbsolute(r));
}

// ─── gbrain slots ───────────────────────────────────────────────────

/**
 * Where the slot brains for one build, world and statistics setting live. A slot family built with config
 * (`--gbrain-build-config`, e.g. the F5-on family) or without embeddings (`--keyless-slots`) gets its own directory.
 */
export function slotRoot(root: string, slotCommit: string, world: LadderWorld, analyze: boolean, family: { buildConfig?: Array<[string, string]>; keyless?: boolean } = {}): string {
  const bc = family.buildConfig?.length ? `-bc${createHash('sha256').update(JSON.stringify([...family.buildConfig].sort())).digest('hex').slice(0, 8)}` : '';
  return join(root, `slots-${slotCommit.slice(0, 12)}-${worldDigest(world).slice(0, 8)}${analyze ? '' : '-noanalyze'}${bc}${family.keyless ? '-keyless' : ''}`);
}

/** Snapshot files the agent steps need; the preflight refuses when any is missing. */
export function missingSlotSnapshots(dir: string, n: number): string[] {
  return Array.from({ length: n }, (_, i) => join(dir, `slot${i}.tar`)).filter(p => !existsSync(p));
}

/**
 * Slots whose recorded mention coverage is not `complete` with 0 pending pages (E-T7), or whose snapshot kept queued
 * persistence effects. A slot without a coverage record (built before the record existed) or built by a gbrain
 * without the coverage field is not checked for coverage.
 */
export function incompleteSlotCoverage(dir: string, n: number): { problems: string[]; unchecked: number } {
  const problems: string[] = [];
  let unchecked = 0;
  for (let i = 0; i < n; i++) {
    const path = join(dir, `slot${i}.coverage.json`);
    if (!existsSync(path)) { unchecked++; continue; }
    const c = JSON.parse(readFileSync(path, 'utf8')) as SlotCoverage;
    const problem = coverageProblem(c);
    if (problem) problems.push(`slot${i}: ${problem}`);
    else if (!c.supported) unchecked++;
  }
  return { problems, unchecked };
}

/** Flags the runner accepts; anything else is refused before anything is written (DX-F3). */
export const VALUE_FLAGS = ['--arms', '--models', '--families', '--tasks', '--repeat', '--concurrency', '--slots', '--gbrain-repo', '--gbrain-ref', '--gbrain-root', '--gbrain-label', '--judge', '--world', '--out',
  '--max-tool-chars', '--order', '--slot-ref', '--surface', '--gbrain-instructions-file', '--gbrain-tool-descriptions-file', '--gbrain-drop-tools', '--gbrain-config', '--gbrain-build-config', '--build-slot-ids', '--slot-build-allowance-usd',
  '--budget-usd', '--estimate-usd', '--budget-run-id', '--budget-ledger', '--program-cap-usd', '--max-turns', '--per-family', '--hard-tool-limits', '--accept-freeze-drift', '--step',
  '--gbrain', '--advertised', '--world-templates-file', '--decision-id', '--purpose', '--retire-models', '--paid-window'];
export const BOOLEAN_FLAGS = ['--scripted', '--keyless-slots', '--build-slots', '--rebuild', '--no-pglite-analyze', '--transcripts', '--preflight', '--help', '--new-budget-run', '--dev-set'];
const NUMERIC_FLAGS = new Set(['--repeat', '--concurrency', '--slots', '--slot-build-allowance-usd', '--budget-usd', '--estimate-usd', '--program-cap-usd', '--max-turns', '--per-family']);

export const RUNNER_USAGE = `Usage: bun eval/runner/cat40-model-ladder.ts [flags]
  v1:    --models <list> [--arms oracle,fs,fs-acl,memory,pg,gbrain] --budget-usd <n> [--world <world.json>] [--out <dir>] ...
  Hard:  --world <hard world.json> --models <list> --judge gpt-6.1-sol [--arms oracle,fs,pg,memory,gbrain] [--per-family N] [--max-turns N]
         [--hard-tool-limits hard|v1] [--preflight] [--step <step>] --budget-usd <n> --budget-ledger .budget/cat40-hard.sqlite --out <dir>
         exploratory: --arms gbrain-fs (gbrain plus read-only files) on the calibration-seed world only, no --step
  $0:    --scripted [--arms fs,memory,oracle] [--world <world.json>] --out <dir>   (gbrain: add --keyless-slots)
  Slots: --build-slots --gbrain-ref <sha> --slots N --world <world.json> --budget-usd <n> --slot-build-allowance-usd 2 [--gbrain-build-config key=value,...]
Value flags: ${VALUE_FLAGS.join(' ')}
Switches: ${BOOLEAN_FLAGS.join(' ')}
Hard refusals and stops exit 3 with a stable code (docs/benchmarks/cat40-hard/RUNBOOK.md); usage errors exit 2.`;

export class UsageError extends Error { constructor(message: string) { super(message); this.name = 'UsageError'; } }

/** Refuse unknown flags, missing or non-numeric values and empty selections. */
export function checkRunnerFlags(argv: readonly string[]): void {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new UsageError(`unexpected argument ${JSON.stringify(a)}; every value follows its flag`);
    const [name, eq] = a.split(/=(.*)/s);
    if (BOOLEAN_FLAGS.includes(name)) { if (eq !== undefined) throw new UsageError(`${name} takes no value`); continue; }
    if (!VALUE_FLAGS.includes(name)) throw new UsageError(`unknown flag ${name}. Run with --help for the list.`);
    const value = eq ?? argv[++i];
    if (value === undefined || (eq === undefined && value.startsWith('--'))) throw new UsageError(`${name} needs a value`);
    if (NUMERIC_FLAGS.has(name) && !Number.isFinite(Number(value))) throw new UsageError(`${name} must be a number (got ${JSON.stringify(value)})`);
    if (['--arms', '--models', '--families', '--tasks'].includes(name) && !value.split(',').filter(Boolean).length) throw new UsageError(`${name} is empty`);
  }
}

export async function main(argv = process.argv.slice(2)) {
  if (argv.includes('--help')) { console.log(RUNNER_USAGE); return; }
  checkRunnerFlags(argv);
  const scripted = argv.includes('--scripted');
  const buildSlots = argv.includes('--build-slots');
  const worldPath = resolve(flag(argv, '--world') ?? join(DEFAULT_LADDER_DIR, 'world.json'));
  const templatesFile = flag(argv, '--world-templates-file');
  let sealed: ReturnType<typeof openCustodianTemplates> | null = null;
  if (templatesFile) {
    if (!flag(argv, '--out') || insideRepo(flag(argv, '--out')!)) throw new Error('custodian mode needs --out <dir outside the repository>: results and transcripts carry held-out wording');
    sealed = openCustodianTemplates({ file: templatesFile, decisionId: flag(argv, '--decision-id'), purpose: flag(argv, '--purpose') });
  }
  const raw = JSON.parse(readFileSync(worldPath, 'utf8')) as LadderWorld | HardWorld;
  const hard = isHardWorld(raw);
  if (hard) {
    if (sealed) throw new UsageError('--world-templates-file applies to v1 worlds only');
    checkHardWorld(raw, relative(process.cwd(), worldPath));
  } else {
    if (sealed) {
      if (raw.templates !== `sealed:${sealed.id}`) throw new Error(`${worldPath} was not generated from the templates file passed (world templates ${raw.templates ?? 'A'})`);
    } else assertDevWorld(raw.seed, raw.templates);
    const regenerated = generateLadderWorld(raw.seed, { scale: raw.scale, templates: sealed ? undefined : raw.templates, sealedTemplates: sealed ? { id: sealed.id, templates: sealed.templates } : undefined });
    if (worldDigest(regenerated) !== worldDigest(raw)) throw new Error(`${worldPath} does not match its generator; ${sealed ? 'regenerate it in custodian mode' : `run bun eval/generators/model-ladder-gen.ts${raw.scale ? ` --scale ${raw.scale}` : ''}`}`);
    for (const f of ['--per-family', '--hard-tool-limits', '--accept-freeze-drift', '--step']) if (flag(argv, f) !== undefined) throw new UsageError(`${f} applies to Hard worlds only`);
  }
  const world = raw as LadderWorld;
  const models = scripted ? ['scripted'] : buildSlots ? [] : (flag(argv, '--models') ?? '').split(',').filter(Boolean);
  if (!models.length && !buildSlots) throw new Error('--models is required (or --scripted, or --build-slots)');
  const arms = (buildSlots ? 'gbrain' : flag(argv, '--arms') ?? (scripted ? 'oracle,fs,memory' : 'oracle,fs,pg,memory,gbrain')).split(',') as CellArm[];
  if (!hard && arms.includes('gbrain-fs')) throw new UsageError('gbrain-fs is an exploratory Hard arm: it runs only on the Hard calibration-seed (development) world');
  if (hard && !buildSlots) hardRefusals({ models: scripted ? [] : models, judge: flag(argv, '--judge'), arms, scripted, seed: raw.seed, step: flag(argv, '--step') });
  // particle-1 never judges, and a paid v1 run names its claims judge: v1 has no default.
  const isParticle = (m: string) => { try { return provider(m) === 'particle'; } catch { return false; } };
  const isGemini = (m: string) => { if (/^gemini:/i.test(m)) return true; try { return provider(m) === 'gemini'; } catch { return false; } };
  if (!scripted && !buildSlots) {
    const judgeFlag = flag(argv, '--judge');
    if (judgeFlag && isParticle(judgeFlag)) throw new UsageError(`--judge ${judgeFlag}: particle-1 never judges a cell; pass --judge gpt-6.2-astra`);
    if (judgeFlag && judgeFlag !== 'none' && isGemini(judgeFlag)) throw new UsageError(`--judge ${judgeFlag}: Gemini is not supported for Cat 40 claims judging (runAgentText routes OpenAI and Anthropic judges only); pass an OpenAI or Anthropic judge such as --judge gpt-6.2-astra or --judge claude-opus-5-5`);
    if (hard && models.some(isParticle) && !particleRunsOnHardWorld(raw as HardWorld)) throw new UsageError('particle-1 does not run on Hard worlds: the Hard campaign keeps its model list (amendment A6), and its freeze does not cover the particle transport (eval/runner/providers); only the newest-build re-measure (docs/benchmarks/2026-11-19-cat40-hard-newest-preregistration.md, its two worlds HARD_SEEDS.newest) and the H4 section-delivery confirmation (docs/benchmarks/2026-11-24-cat40-h4-fix-confirmation-preregistration.md, its six recorded world digests H4FIX_WORLD_DIGESTS) list it');
    if (models.some(isParticle) && !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(flag(argv, '--paid-window') ?? '')) throw new UsageError('particle-1 runs only inside a granted paid window: pass --paid-window <unit>, the unit the Captain granted (letters, digits, dot, colon, underscore or dash; an unexpanded $PAID_WINDOW is refused)');
    if (!hard && judgeFlag && /(^|[:/])gpt-5\.4-mini$/.test(judgeFlag)) throw new UsageError(`--judge ${judgeFlag}: gpt-5.4-mini is never run, so a paid v1 run needs its claims judge passed explicitly as another model (--judge <model>, or --judge none)`);
    if (!hard && !judgeFlag) throw new UsageError('a paid v1 run needs its claims judge passed explicitly (--judge <model>, from another family than every --models entry, or --judge none): v1 has no default judge');
  }
  const exploratory = arms.includes('gbrain-fs');
  const families = (flag(argv, '--families') ?? (hard ? HARD_FAMILIES : WIDE_FAMILIES).join(',')).split(',') as Family[];
  const known = new Set<string>(hard ? HARD_FAMILIES : WIDE_FAMILIES);
  const badFamilies = families.filter(f => !known.has(f));
  if (badFamilies.length) throw new UsageError(`unknown families ${badFamilies.join(', ')}; this world has ${[...known].join(', ')}`);
  const only = flag(argv, '--tasks')?.split(',');
  const repeats = Number(flag(argv, '--repeat') ?? 1);
  const order = (flag(argv, '--order') ?? 'task') as CellOrder;
  if (order !== 'task' && order !== 'model') throw new Error('--order must be task or model');
  const perFamily = flag(argv, '--per-family') ? Number(flag(argv, '--per-family')) : null;
  const allTasks = (world.tasks as Array<LadderTask | HardTask>).filter(t => families.includes(t.family as Family) && (!only || only.includes(t.id)));
  const picked = perFamily === null ? allTasks : allTasks.filter(t => allTasks.filter(x => x.family === t.family).indexOf(t) < perFamily);
  // Hard cells run families round-robin (H1-01, H2-01, ..., H5-01, H1-02, ...), so a step cut short by its budget still covers every family.
  const rank = (t: LadderTask | HardTask) => picked.filter(x => x.family === t.family).indexOf(t);
  const tasks = (hard ? [...picked].sort((x, y) => rank(x) - rank(y) || x.family.localeCompare(y.family)) : picked) as LadderTask[];
  if (!tasks.length && !buildSlots) throw new UsageError('the task selection is empty (check --families, --tasks and --per-family)');
  const out = resolve(flag(argv, '--out') ?? join('eval/reports/cat40', scripted ? 'scripted' : new Date().toISOString().replace(/[:.]/g, '-')));
  const hw = hard ? raw : null;
  const spec = gbrainSpecFrom(argv, {});
  if (spec && (flag(argv, '--gbrain-repo') || flag(argv, '--gbrain-ref'))) throw new Error('pass either --gbrain <checkout>@<ref> or --gbrain-repo/--gbrain-ref, not both');
  const parsedSpec = spec ? parseGbrainSpec(spec) : null;
  const repo = parsedSpec?.checkout ?? resolve(flag(argv, '--gbrain-repo') ?? '../gbrain');
  const gbrainRef = parsedSpec?.ref ?? flag(argv, '--gbrain-ref') ?? 'HEAD';
  const root = resolve(flag(argv, '--gbrain-root') ?? join(process.env.HOME ?? '.', '.capy/work/cat40/gbrain'));
  const record = cat40Recorder(repo, root);
  const maxTurns = flag(argv, '--max-turns') ? Number(flag(argv, '--max-turns')) : hw?.max_turns;
  if (maxTurns !== undefined && (!Number.isInteger(maxTurns) || maxTurns < 1)) throw new UsageError('--max-turns must be a positive integer');
  const toolLimits = (flag(argv, '--hard-tool-limits') ?? 'hard') as 'hard' | 'v1';
  if (toolLimits !== 'hard' && toolLimits !== 'v1') throw new UsageError('--hard-tool-limits must be hard or v1');
  // A slot build checks the freeze too: the cells would refuse drifted code anyway, after the builds had spent.
  let devSetDrift: string[] | null = null;
  if (hw && !scripted && requiresFreeze(hw)) {
    const frozen = frozenKnobDigest();
    if (frozen !== hw.knob_digest) throw new HardStop('HARD_KNOBS_NOT_FROZEN', `seed ${hw.seed} is a smoke or held-out seed, and its world's knob digest ${hw.knob_digest.slice(0, 12)} ${frozen ? `differs from knobs.frozen.json (${frozen.slice(0, 12)})` : 'has no knobs.frozen.json to match (the generator is not frozen yet)'}`,
      'freeze first (scripts/cat40-hard.sh step freeze), then regenerate the world with --knobs docs/benchmarks/cat40-hard/knobs.frozen.json');
    devSetDrift = freezeGate({ devSet: argv.includes('--dev-set'), accept: flag(argv, '--accept-freeze-drift') !== undefined, step: flag(argv, '--step') });
  }
  // Confirmation steps spend only from their world's preregistered ledger (PREREG.md, Budget).
  if (hw && !scripted && isConfirmStep(flag(argv, '--step'))) checkConfirmLedger(flag(argv, '--budget-ledger'));
  if (hw) {
    const recordedPath = join(out, 'experiment.json');
    const recorded = existsSync(recordedPath) ? JSON.parse(readFileSync(recordedPath, 'utf8')) as ExperimentManifest : null;
    identityRefusal(recorded?.hard?.identity, identityOf(hw), relative(process.cwd(), out));
    if (recorded && JSON.stringify(record(withoutBudgetFlags(recorded.flags))) !== JSON.stringify(record(Object.fromEntries(Object.entries(experimentFlags(argv)).filter(([k]) => k !== '--preflight'))))) {
      throw new Error(`${out} already holds a different experiment (flags: recorded ${JSON.stringify(recorded.flags)}, now ${JSON.stringify(experimentFlags(argv))}). A resume must repeat the original command except for budget flags; a changed flag set needs a new --out.`);
    }
  }
  mkdirSync(out, { recursive: true });
  const judge = hard ? (scripted || flag(argv, '--judge') === 'none' ? null : flag(argv, '--judge')!) : scripted || flag(argv, '--judge') === 'none' ? null : flag(argv, '--judge')!;
  const files = (keep: (d: LadderWorld['docs'][number]) => boolean) => new Map(world.docs.filter(keep).map(d => [`${d.id}.md`, renderDoc(d)]));
  const instructionsFile = flag(argv, '--gbrain-instructions-file');
  if (instructionsFile) instructionsOverride.text = readFileSync(resolve(instructionsFile), 'utf8').replace(/\n+$/, '');
  const descriptionsFile = flag(argv, '--gbrain-tool-descriptions-file');
  if (descriptionsFile) instructionsOverride.descriptions = JSON.parse(readFileSync(resolve(descriptionsFile), 'utf8'));
  instructionsOverride.dropTools = (flag(argv, '--gbrain-drop-tools') ?? '').split(',').filter(Boolean);
  const ctx: Ctx = { world, files: { all: files(() => true), acl: files(d => !d.restricted) }, out, scripted, judge, gbrainLabel: flag(argv, '--gbrain-label') ?? 'gbrain',
    maxToolChars: parseMaxToolChars(flag(argv, '--max-tool-chars')), budgetRunId: null, failedCellsProxyUsd: 0, ...(flag(argv, '--max-turns') ? { maxTurns } : {}), record };
  const log = (s: string) => { process.stderr.write(`[cat40] ${s}\n`); appendFileSync(join(out, 'run.log'), record(`${new Date().toISOString()} ${s}\n`)); };

  const resultsPath = join(out, 'results.jsonl');
  const attemptsPath = join(out, 'attempts.jsonl');
  const transcripts = argv.includes('--transcripts');
  // Hard: a cell is done once it has a harness-clean attempt; harness-error attempts count toward its retry limit.
  const priorAttempts = new Map<string, number>();
  const hardAttempts = hard && existsSync(attemptsPath) ? readFileSync(attemptsPath, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as CellRecordV2) : [];
  for (const a of hardAttempts) priorAttempts.set(a.key, (priorAttempts.get(a.key) ?? 0) + 1);
  const done = hard ? new Set(hardAttempts.filter(a => a.stop !== 'harness_error').map(a => a.key))
    : new Set(existsSync(resultsPath) ? readFileSync(resultsPath, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l).key as string) : []);
  // --retire-models: a dated preregistration amendment removed these models from the rest of a bound experiment;
  // their finished cells stay as recorded and no new cell of theirs runs.
  const retired = new Set((flag(argv, '--retire-models') ?? '').split(',').filter(Boolean));
  for (const m of retired) if (!models.includes(m)) throw new UsageError(`--retire-models names ${m}, which this experiment does not run`);
  const cells = buildSlots ? [] : scheduleCells({ tasks, models, arms, repeats, order, gbrainLabel: ctx.gbrainLabel, done }).filter(c => !retired.has(c.model));
  log(buildSlots ? 'building gbrain slots' : `${cells.length} cells to run (${done.size} already done, order ${order}${retired.size ? `, retired: ${[...retired].join(',')}` : ''}) in ${out}`);
  if (devSetDrift?.length) log(`--dev-set: running on code that changed since freeze.json (${devSetDrift.join(', ')}); the receipt records the files`);
  if (!buildSlots && cells.length === 0) { log('nothing to run'); return; }

  // gbrain identity and the slot preflight come first, so a refusal opens no budget run.
  const needsGbrain = buildSlots || cells.some(c => c.arm === 'gbrain' || c.arm === 'gbrain-fs');
  const analyze = !argv.includes('--no-pglite-analyze');
  const nSlots = Number(flag(argv, '--slots') ?? 3);
  // --gbrain-config: brain config applied after every restore (a variant of the same build). --gbrain-build-config:
  // config set once before the import, for keys that act only when the mention pass runs; it selects the slot family.
  const gbrainConfig = parseConfigPairs('--gbrain-config', flag(argv, '--gbrain-config'));
  const buildConfig = parseConfigPairs('--gbrain-build-config', flag(argv, '--gbrain-build-config'));
  const lateBuildKeys = gbrainConfig.filter(([k]) => BUILD_TIME_CONFIG_KEYS.includes(k)).map(([k]) => k);
  if (lateBuildKeys.length) throw new UsageError(`${lateBuildKeys.join(', ')} takes effect only when the mention pass runs, so a restore cannot apply it; pass it in --gbrain-build-config (its own slot family)`);
  const keyless = argv.includes('--keyless-slots');
  let gbrainCommit: string | null = null, slotCommit: string | null = null, slotDir: string | null = null;
  if (needsGbrain) {
    if (scripted && !keyless) throw new Error('the gbrain arm needs real embeddings; run it without --scripted, or add --keyless-slots for a $0 plumbing smoke on keyword-only slots');
    if (keyless && !scripted) throw new Error('--keyless-slots builds keyword-only slots with no provider keys for the $0 scripted smoke; a model run needs embedded slots');
    const rev = (ref: string) => execFileSync('git', ['-C', repo, 'rev-parse', `${ref}^{commit}`], { encoding: 'utf8' }).trim();
    gbrainCommit = rev(gbrainRef);
    // --slot-ref reuses brains built by another commit (read-path changes only; the commits must share a schema).
    if (buildSlots && flag(argv, '--slot-ref')) throw new Error('--build-slots builds with --gbrain-ref itself; build the --slot-ref commit by passing it as --gbrain-ref');
    slotCommit = flag(argv, '--slot-ref') ? rev(flag(argv, '--slot-ref')!) : gbrainCommit;
    slotDir = slotRoot(root, slotCommit, world, analyze, { buildConfig, keyless });
    const familyFlags = `${buildConfig.length ? ` --gbrain-build-config ${buildConfig.map(([k, v]) => `${k}=${v}`).join(',')}` : ''}${keyless ? ' --keyless-slots --scripted' : ''}`;
    const missing = missingSlotSnapshots(slotDir, nSlots);
    if (buildSlots && !missing.length && !argv.includes('--rebuild')) { log(`all ${nSlots} slot snapshots exist in ${slotDir}; nothing to build`); return; }
    if (!buildSlots && missing.length) {
      throw new Error(`gbrain slot snapshots are missing for build ${slotCommit.slice(0, 12)} on world ${worldDigest(world).slice(0, 12)} (${missing.length} of ${nSlots}: ${missing.join(', ')}). `
        + `Build them first as their own step, one at a time: bun eval/runner/cat40-model-ladder.ts --build-slots --gbrain-repo ${repo} --gbrain-ref ${slotCommit} --slots ${nSlots} --world ${relative(process.cwd(), worldPath)}${analyze ? '' : ' --no-pglite-analyze'}${familyFlags} --slot-build-allowance-usd 2 --budget-usd <dollars> --budget-ledger <ledger>`);
    }
    if (!buildSlots) {
      const coverage = incompleteSlotCoverage(slotDir, nSlots);
      // A keyless slot's queued effects are embeddings it has no key to run; they never drain and never stall a call.
      const queued = keyless ? [] : coverage.problems.filter(p => p.includes('persistence effects'));
      if (keyless) coverage.problems = coverage.problems.filter(p => !p.includes('persistence effects'));
      if (queued.length) throw new HardStop('HARD_SLOT_EFFECTS_QUEUED', `gbrain slots in ${slotDir}: ${queued.join('; ')}`,
        `rebuild them: bun eval/runner/cat40-model-ladder.ts --build-slots --rebuild --gbrain-repo ${repo} --gbrain-ref ${slotCommit} --slots ${nSlots} --world ${relative(process.cwd(), worldPath)}`);
      if (coverage.problems.length) {
        throw new Error(`gbrain slots in ${slotDir} have an unfinished mention pass (${coverage.problems.join('; ')}), so entity recall would be measured on a partial index. `
          + `Rebuild them: bun eval/runner/cat40-model-ladder.ts --build-slots --rebuild --gbrain-repo ${repo} --gbrain-ref ${slotCommit} --slots ${nSlots} --world ${relative(process.cwd(), worldPath)}${analyze ? '' : ' --no-pglite-analyze'}${familyFlags} --slot-build-allowance-usd 2 --budget-usd <dollars> --budget-ledger <ledger>`);
      }
      if (coverage.unchecked) log(`mention coverage not checked on ${coverage.unchecked} of ${nSlots} slots: no coverage record, or the build has no coverage field`);
    }
  }

  const exhausted = hard ? cells.filter(c => (priorAttempts.get(cellKey(c.model, cellLabel(c.arm, ctx.gbrainLabel), c.task.id, c.repeat)) ?? 0) > HARD_MAX_RETRIES) : [];
  if (exhausted.length) throw new HardStop('HARD_RETRIES_EXHAUSTED', `${exhausted.length} cells already had ${HARD_MAX_RETRIES + 1} harness-error attempts (first: ${cellKey(exhausted[0].model, exhausted[0].arm, exhausted[0].task.id, exhausted[0].repeat)})`,
    `read their errors in ${relative(process.cwd(), attemptsPath)}, fix the harness, and rerun those cells in a new --out`, 'Garry decides whether the step continues without them');
  if (hw && !buildSlots) {
    const big = cells.some(c => c.arm === 'oracle') ? oracleOversize(hw, [...new Set(cells.filter(c => c.arm === 'oracle').map(c => c.task as unknown as HardTask))], scripted ? [] : models) : [];
    if (big.length) throw new HardStop('HARD_ORACLE_TOO_LARGE', `${big.length} oracle cells exceed a model input limit (largest: task ${big.sort((a, b) => b.tokens - a.tokens)[0].task}, about ${big[0].tokens} tokens against ${big[0].limit})`,
      'lower h1_near_miss_cap in the knob file (before the freeze) or drop the oracle for those tasks with a recorded reason');
  }
  const hardManifest: ExperimentManifest['hard'] | undefined = hw ? {
    identity: identityOf(hw), max_turns: maxTurns!, tool_limits: toolLimits, judge, scorer: HARD_SCORER_VERSION, judge_prompt: HARD_JUDGE_PROMPT_VERSION,
    settings_digest: settingsDigest({ knob_digest: hw.knob_digest, max_turns: maxTurns!, tool_limits: toolLimits, judge }), code: codeHashes(REPO_ROOT),
    runner_commit: (() => { try { return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(); } catch { return null; } })(),
  } : undefined;
  if (argv.includes('--preflight')) {
    const perFam = Math.max(0, ...families.map(f => tasks.filter(t => t.family === f).length));
    printPreflight({ hw, world, models, arms, cells: cells.length, judge, maxTurns, toolLimits, needsGbrain, slotDir, nSlots, step: flag(argv, '--step'), ledger: flag(argv, '--budget-ledger'), scripted, families: families.filter(f => tasks.some(t => t.family === f)), tasksPerFamily: perFam, repeats, done: hardAttempts as unknown as Array<Record<string, unknown>> });
    return;
  }

  const options = budgetOptionsFrom(argv);
  const estimateUsd = flag(argv, '--estimate-usd') ? Number(flag(argv, '--estimate-usd')) : null;
  const { paid: budget } = bindExperiment(out, record({ gbrain_commit: gbrainCommit, slot_commit: slotCommit, world_digest: worldDigest(world), models, arms, label: ctx.gbrainLabel, flags: experimentFlags(argv), ...(exploratory ? { exploratory: true as const } : {}), ...(hardManifest ? { hard: hardManifest } : {}) }),
    recorded => scripted ? null : startPaidRun(buildSlots ? 'cat40-slot-build' : 'cat40-model-ladder', { ...options, runId: recorded ?? options.runId, estimateUsd, log }),
    { newBudgetRun: argv.includes('--new-budget-run'), scrub: record });
  ctx.budgetRunId = budget?.run.runId ?? null;
  if (budget?.run.participant) log(`resumed: joined the recorded budget run ${budget.run.runId}`);

  const builds: SlotBuild[] = [];
  let gbrainBuild: ReturnType<typeof prepareBuild> | null = null;
  let complete = false;
  let proxyUnattributed: Record<string, Meter> = {};
  let restoreProbes: RestoreProbeRecord[] = [];
  let rerankProbeState: string | null = null;
  try {
    if (!scripted && cells.some(c => c.arm === 'pg')) {
      ctx.pg = await PgStore.build(world, cachedOpenAIEmbedder(resolve('eval/reports/cat40/embed-cache.json')), hard ? { chunking: 'hard' } : {});
      log('pg arm ready');
    }
    if (needsGbrain) {
      mkdirSync(root, { recursive: true });
      gbrainBuild = prepareBuild(repo, { label: 'under-test', ref: gbrainCommit!, description: 'gbrain under test' }, join(root, 'builds'));
      ctx.proxy = new MeteringProxy();
      ctx.proxy.start();
      const surface = flag(argv, '--surface') ?? 'starter';
      // --build-slot-ids 0,1: this build process builds and probes only those slots, so disjoint processes can build one family side by side.
      const ids = buildSlots && flag(argv, '--build-slot-ids') ? flag(argv, '--build-slot-ids')!.split(',').map(Number) : Array.from({ length: nSlots }, (_, i) => i);
      if (ids.some(i => !Number.isInteger(i) || i < 0 || i >= nSlots)) throw new UsageError(`--build-slot-ids takes slot numbers from 0 to ${nSlots - 1}`);
      const slots = ids.map(i => new GbrainSlot(`slot${i}`, slotDir!, gbrainBuild!.dir, ctx.proxy!.port, surface, flag(argv, '--advertised') ?? null, keyless));
      for (const s of slots) { s.config = gbrainConfig; s.buildConfig = buildConfig; }
      if (buildSlots) {
        // One build at a time: each holds a small ledger allowance (a build sends one provider request per page).
        for (const s of slots) {
          if (s.hasSnapshot() && !argv.includes('--rebuild')) continue;
          // A keyless build (scripted smoke) has no budget run and sends no provider request.
          const allowance = budget ? budget.run.allowance(Number(flag(argv, '--slot-build-allowance-usd') ?? 5), `gbrain ${s.id} build`) : null;
          if (allowance) ctx.proxy.allowances.set(s.id, allowance);
          let b: SlotBuild, charged: ReturnType<NonNullable<typeof allowance>['close']> | null = null;
          try { b = await s.build(world, ctx.proxy, analyze, { embed: !keyless }); }
          finally { ctx.proxy.allowances.delete(s.id); charged = allowance?.close() ?? null; }
          builds.push({ ...b, ...(allowance && charged ? { allowance: { reserved_usd: allowance.usd, ...charged } } : {}) });
          log(`built ${s.id} in ${(b.ms / 1000).toFixed(0)}s, $${b.meter.usd.toFixed(4)} (${b.meter.requests} provider requests; ledger allowance charged $${(charged?.usd ?? 0).toFixed(4)}); `
            + `build config ${JSON.stringify(b.build_config ?? {})}, owner-phrase links ${b.owner_phrases?.links ?? 'n/a'}; `
            + (b.coverage?.supported ? `mention coverage ${b.coverage.state}, ${b.coverage.pending} pending${coverageProblem(b.coverage) ? ' (a round will refuse this slot)' : ''}` : 'no mention coverage field in this build')
            + `; queued persistence effects at snapshot: ${b.coverage?.queued_effects ?? 'not recorded'}`);
        }
        const queued = keyless ? [] : builds.filter(b => (b.coverage?.queued_effects ?? 0) > 0);
        if (hard && queued.length) throw new HardStop('HARD_SLOT_EFFECTS_QUEUED', `${queued.map(b => `${b.slot}: ${b.coverage!.queued_effects}`).join(', ')} queued persistence effects at snapshot`,
          `read the warm-boot steps in ${relative(process.cwd(), out)}'s receipt, then rebuild those slots (--build-slots --rebuild)`, 'Garry decides whether cells may run on slots that stall their first tool call');
      }
      // A write probe after restore: the arm is only fair if the agent's writes can land.
      // The verbs surface serves no put_page (its write is remember), so it skips the page-write probe.
      for (const s of slots) {
        await s.restore();
        if (!s.client!.tools.some(t => t.name === 'put_page')) { await s.restore(); continue; }
        const probe = await s.client!.call('put_page', { slug: 'notes/cat40-write-probe', content: '---\ntitle: "write probe"\ntype: note\n---\nprobe\n' });
        if (/^Error/.test(probe) || !(await s.client!.call('get_page', { slug: 'notes/cat40-write-probe' })).includes('write probe')) throw new Error(`gbrain ${s.id} refuses writes after restore: ${probe.slice(0, 300)}`);
        await s.restore();
      }
      log('write probe passed on every slot');
      restoreProbes = await restoreProbe(slots);
      log(`restore probe passed on every slot: config reads back ${JSON.stringify(restoreProbes[0]?.config ?? {})}; owner-phrase links ${restoreProbes.map(r => `${r.slot}=${r.owner_phrases.links ?? 'n/a'}`).join(' ')}`);
      if (exploratory) {
        for (const s of slots) assertNoGbrainFsCollision(s.client!.tools.map(t => t.name).filter(n => !instructionsOverride.dropTools.includes(n)));
        log(`gbrain-fs: no gbrain tool collides with ${GBRAIN_FS_READ_TOOLS.join(', ')}`);
      }
      // A rerank probe (Cat 40 Hard R0): one search per slot must reach the reranker through this process's proxy,
      // unless the run turned reranking off. A slot whose reranker is unreachable fails closed before any cell.
      // Keyless smoke slots have no provider keys, so they cannot rerank; the receipt says the probe was skipped.
      const rerankOff = gbrainConfig.some(([k, v]) => k === 'search.reranker.enabled' && /^(false|0|off)$/i.test(v));
      if (keyless) { rerankProbeState = 'skipped: keyless scripted smoke'; log('rerank probe skipped: keyless slots have no provider keys'); }
      else if (!rerankOff && ctx.proxy) {
        await rerankProbe(slots, ctx.proxy, world.docs?.[0]?.title ?? 'account');
        rerankProbeState = 'passed';
        log('rerank probe passed on every slot');
      } else rerankProbeState = 'skipped: search.reranker.enabled=false';
      ctx.pool = new GbrainPool(slots, hard ? { minHealthy: nSlots } : {});
      log(`gbrain ${gbrainBuild.version} (${gbrainBuild.commit.slice(0, 12)}) ready on ${nSlots} slots, surface ${surface}`);
    }

    const concurrency = Number(flag(argv, '--concurrency') ?? 6);
    let finished = 0;
    if (hw) {
      const hctx: HardCtx = {
        world: hw, worldDigest: hardWorldDigest(hw), files: ctx.files, pg: ctx.pg, pool: ctx.pool, proxy: ctx.proxy, scripted, judge, gbrainLabel: ctx.gbrainLabel,
        maxToolChars: ctx.maxToolChars, maxTurns: maxTurns!, toolLimits, budgetRunId: ctx.budgetRunId, logJudge: e => appendFileSync(join(out, 'judge-requests.jsonl'), JSON.stringify(record(e)) + '\n'),
      };
      await pool(cells, concurrency, async c => {
        const key = cellKey(c.model, cellLabel(c.arm, ctx.gbrainLabel), c.task.id, c.repeat);
        const rec = await runWithRetries(priorAttempts.get(key) ?? 0, async attempt => {
          try { return await runHardCell(hctx, c.model, c.arm, c.task as unknown as HardTask, c.repeat, attempt); }
          catch (e) {
            if ((e as Error).name === 'SlotQuarantineError') throw new HardStop('HARD_SLOTS_QUARANTINED', `${(e as Error).message} (quarantined: ${[...ctx.pool!.quarantined].map(([id, why]) => `${id}: ${why}`).join('; ')})`,
              'read the quarantine reasons, rebuild or repair the slots, then rerun the same command to resume', 'Garry decides whether to continue with fewer slots');
            if (ctx.proxy) ctx.failedCellsProxyUsd += (await ctx.proxy.finalize(`${key}#${attempt}`, 30_000)).usd;
            throw e;
          }
        }, a => {
          appendFileSync(attemptsPath, JSON.stringify(record(a)) + '\n');
          if (transcripts) appendFileSync(join(out, 'transcripts.jsonl'), JSON.stringify(record({ key: a.key, attempt_id: a.attempt_id, tools: hardTranscripts.get(a.attempt_id) ?? [] })) + '\n');
          hardTranscripts.delete(a.attempt_id);
          if (a.stop === 'harness_error') log(`cell ${key} attempt ${a.attempt}: harness error: ${a.error}`);
        });
        if (!rec) return;
        appendFileSync(resultsPath, JSON.stringify(record(rec)) + '\n');
        finished++;
        if (finished % 10 === 0 || finished === cells.length) log(`${finished}/${cells.length} cells; last ${rec.key} success=${rec.score.success} stop=${rec.stop} $${rec.total_usd.toFixed(3)}`);
      });
      complete = finished === cells.length;
      if (!complete) log(`${cells.length - finished} cells lack a harness-clean attempt`);
    } else await pool(cells, concurrency, async c => {
      let rec: CellRecord;
      try { rec = await runCell(ctx, c.model, c.arm, c.task, c.repeat); }
      catch (e) {
        const key = cellKey(c.model, cellLabel(c.arm, ctx.gbrainLabel), c.task.id, c.repeat);
        if (ctx.proxy) ctx.failedCellsProxyUsd += (await ctx.proxy.finalize(key, 30_000)).usd;
        log(`cell ${key} failed: ${(e as Error).message}`);
        if ((e as Error).name === 'BudgetExceededError' || /BudgetExceeded|exceed/i.test((e as Error).message)) throw e;
        return;
      }
      appendFileSync(resultsPath, JSON.stringify(record(rec)) + '\n');
      if (transcripts) appendFileSync(join(out, 'transcripts.jsonl'), JSON.stringify(record({ key: rec.key, tools: lastTools.get(rec.key) ?? [] })) + '\n');
      finished++;
      if (finished % 10 === 0 || finished === cells.length) log(`${finished}/${cells.length} cells; last ${rec.key} success=${rec.score.success} $${rec.total_usd.toFixed(3)}`);
    });
    if (!hw) {
      complete = buildSlots || finished === cells.length;
      if (!complete) log(`${cells.length - finished} cells failed; rerun the same command to resume them within the same budget run`);
    }
  } catch (e) {
    if (hw && (e as Error).name === 'BudgetExceededError') {
      throw new HardStop('HARD_BUDGET_SHORT', `${relative(process.cwd(), out)} stopped when its budget run was spent: ${(e as Error).message.slice(0, 300)}`,
        'project the remaining cells (hard-ops.ts project --step <step> --done <out>/attempts.jsonl) and resume with the same command plus --new-budget-run and a new --budget-usd; scripts/cat40-hard.sh step <step> does both',
        'Garry decides only if the Hard ledger has less left than the remaining projection plus 15%');
    }
    throw e;
  } finally {
    terminateGrepWorkers();
    if (ctx.pool) await Promise.all(ctx.pool.slots.map(s => s.stop()));
    if (ctx.proxy) proxyUnattributed = Object.fromEntries([...ctx.proxy.meters].filter(([k]) => k.startsWith('slot:')));
    ctx.proxy?.stop();
    // An incomplete step leaves its budget run open, so a resume continues within the same budget.
    const summary = budget?.run.close({ finish: closesBudgetRun(complete, options) });
    budget?.guard.uninstall();
    const receipt = {
      schema: 'cat40-receipt-v1', version: CAT40_VERSION,
      ...(exploratory ? { exploratory: true, gbrain_fs: { label: cellLabel('gbrain-fs', ctx.gbrainLabel), fs_read_tools: GBRAIN_FS_READ_TOOLS, fs_tool_limits: toolLimits, write_file_served: false, writes: 'gbrain write tools only' } } : {}), judge_prompt: hw ? HARD_JUDGE_PROMPT_VERSION : JUDGE_PROMPT_VERSION, judge: ctx.judge,
      ...(hardManifest ? { hard: { ...hardManifest, attempts_path: 'attempts.jsonl', max_retries: HARD_MAX_RETRIES, quarantined: ctx.pool ? Object.fromEntries(ctx.pool.quarantined) : {}, pg_setup_embed_usd: ctx.pg?.setupEmbedUsd ?? 0 } } : {}),
      world: { path: relative(process.cwd(), worldPath), scale: world.scale ?? 'v1', digest: worldDigest(world), seed: world.seed, docs: world.docs.length, tasks: world.tasks.length,
        ...(hw ? {} : { templates: world.templates ?? 'A', templates_file_sha256: sealed?.sha256 ?? null,
          strata: Object.fromEntries((['memory-only', 'page-authoring', 'hidden-tool'] as const).map(k => [k, tasks.filter(t => stratumOf(t.family) === k).length])) }) },
      evals_commit: (() => { try { return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(); } catch { return null; } })(),
      evals_dirty: (() => { try { return execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim().length > 0; } catch { return null; } })(),
      gbrain: gbrainBuild ? { slot_ref: flag(argv, '--slot-ref') ?? null, slot_commit: slotCommit, label: ctx.gbrainLabel, commit: gbrainBuild.commit, version: gbrainBuild.version, tree: gbrainBuild.tree, verified: gbrainBuild.verified, surface: flag(argv, '--surface') ?? 'starter', advertised_surface: flag(argv, '--advertised') ?? null, tool_overrides: { descriptions_file: descriptionsFile ?? null, descriptions_sha256: instructionsOverride.descriptions ? createHash('sha256').update(JSON.stringify(instructionsOverride.descriptions)).digest('hex') : null, dropped: instructionsOverride.dropTools }, instructions_override: instructionsOverride.text === null ? null : { file: relative(process.cwd(), resolve(instructionsFile!)), sha256: createHash('sha256').update(instructionsOverride.text).digest('hex') }, served_instructions_sha256: instructionsOverride.served === null ? null : createHash('sha256').update(instructionsOverride.served).digest('hex'), config: Object.fromEntries(gbrainConfig), build_config: Object.fromEntries(buildConfig), keyless_slots: keyless, slot_dir: slotDir, restore_probe: restoreProbes, rerank_probe: rerankProbeState, operator_analyze: analyze, serve_boot_timeout_s: SERVE_BOOT_TIMEOUT_SECONDS, staged_build: world.docs.length > STAGED_SOURCE_ADD_DOCS ? { sync_batch_docs: STAGED_SYNC_BATCH } : null } : null,
      ...(argv.includes('--dev-set') ? { dev_set: { label: DEV_SET_LABEL, freeze_drift: devSetDrift } } : {}),
      mode: buildSlots ? 'build-slots' : 'cells', order, complete, cells_planned: cells.length,
      slot_builds: builds, models, arms, families, repeats, max_tool_chars: ctx.maxToolChars, argv,
      budget_run_id: ctx.budgetRunId, resumed: Boolean(budget?.run.participant),
      proxy_unattributed: proxyUnattributed, failed_cells_proxy_usd: ctx.failedCellsProxyUsd,
      cost: summary ? receiptCost(summary) : null,
      finished_at: new Date().toISOString(),
    };
    if (instructionsOverride.served !== null) writeFileSync(join(out, 'served-instructions.txt'), record(instructionsOverride.served) + '\n');
    if (instructionsOverride.servedTools !== null) writeFileSync(join(out, 'served-tools.json'), JSON.stringify(record(instructionsOverride.servedTools), null, 2) + '\n');
    const receiptPath = join(out, `receipt-${Date.now()}.json`);
    writeFileSync(receiptPath, JSON.stringify(record(receipt), null, 2));
    log(`receipt ${receiptPath}`);
    const lag = summary?.event_loop_lag_ms;
    if (lag && lag.p99 >= 50) log(`warning: event-loop lag p99 ${lag.p99} ms (max ${lag.max} ms); tool latency in this run is not trustworthy`);
  }
  if (hw && !buildSlots && !complete) {
    throw new HardStop('HARD_CELLS_INCOMPLETE', `${relative(process.cwd(), out)}: some planned cells lack a harness-clean attempt`,
      `rerun the same command to resume (it joins the same budget run; add --new-budget-run with a new --budget-usd if that run is spent): bun eval/runner/cat40-model-ladder.ts ${argv.map(a => (/^[\w./:=,@+-]+$/.test(a) ? a : JSON.stringify(a))).join(' ')}`);
  }
}

/** --preflight: everything a paid step needs, with no paid call (DX-F13). */
function printPreflight(o: { hw: HardWorld | null; world: LadderWorld; models: string[]; arms: string[]; cells: number; judge: string | null; maxTurns?: number; toolLimits: string; needsGbrain: boolean; slotDir: string | null; nSlots: number; step?: string; ledger?: string; scripted: boolean; families: string[]; tasksPerFamily: number; repeats: number; done: Array<Record<string, unknown>> }) {
  const keyOf = (m: string) => { try { return ({ anthropic: 'ANTHROPIC_API_KEY', openai: 'OPENAI_API_KEY', particle: 'PARTICLE_API_KEY', gemini: 'GEMINI_API_KEY' } as const)[provider(m)]; } catch { return '(unknown provider)'; } };
  const env: Record<string, string[]> = {};
  for (const a of o.arms) env[a] = [...new Set([...(o.scripted ? [] : o.models.map(keyOf)), ...(a === 'pg' || a === 'gbrain' || a === 'gbrain-fs' ? ['OPENAI_API_KEY (embeddings)'] : [])])];
  if (o.judge) env.judge = [keyOf(o.judge)];
  const prices = Object.fromEntries([...o.models, ...(o.judge ? [o.judge] : [])].map(m => { try { return [m, CHAT_PRICE_OVERRIDES[`${provider(m)}:${m}`] ?? null]; } catch { return [m, null]; } }));
  const lines: string[] = ['Cat 40 preflight (no paid call)'];
  lines.push(`world: ${o.hw ? JSON.stringify({ ...identityOf(o.hw), digest: hardWorldDigest(o.hw).slice(0, 16), docs: o.hw.docs.length, tasks: o.hw.tasks.length }) : JSON.stringify({ seed: o.world.seed, scale: o.world.scale ?? 'v1', digest: worldDigest(o.world).slice(0, 16) })}`);
  lines.push(`cells: ${o.cells}; turn cap ${o.maxTurns ?? 16}; tool limits ${o.toolLimits}; judge ${o.judge ?? 'none'}`);
  lines.push(`environment variables by arm: ${JSON.stringify(env)}`);
  lines.push(`models and prices ($ per million tokens): ${JSON.stringify(prices)}`);
  if (o.needsGbrain) lines.push(`gbrain slots: ${o.slotDir} (${missingSlotSnapshots(o.slotDir!, o.nSlots).length} of ${o.nSlots} snapshots missing; coverage problems: ${incompleteSlotCoverage(o.slotDir!, o.nSlots).problems.join('; ') || 'none'})`);
  let stop: HardStop | null = null;
  if (o.hw && !o.scripted) {
    try {
      const r = isConfirmStep(o.step) ? checkConfirmLedger(o.ledger) : checkRoster(loadRoster());
      lines.push(`${isConfirmStep(o.step) ? 'confirmation' : 'Hard'} ledger ${relative(process.cwd(), r.hardLedger)}: cap $${r.capUsd.toFixed(2)} (${isConfirmStep(o.step) ? 'preregistration' : 'roster'}), committed $${r.committedUsd.toFixed(2)}, remaining $${r.remainingUsd.toFixed(2)}`);
      if (o.step) {
        const plan: StepPlan = { step: o.step, order: 0, models: o.models, arms: o.arms, tasksPerFamily: o.tasksPerFamily, families: o.families, repeats: o.repeats, scale: o.hw.scale ?? 'v1' };
        const measured = (process.env.HARD_MEASURED ?? '').split(',').filter(Boolean);
        const views = measured.length ? canonicalCells(readRecords(measured)).attempts : undefined;
        const p = project(plan, { basis: loadCostBasis(), measured: views, done: canonicalCells(o.done).attempts, worldBytes: o.hw.docs.reduce((n, d) => n + d.title.length + d.body.length, 0) });
        lines.push(`projection for ${o.step}: $${p.total_usd.toFixed(2)} ($${p.with_margin_usd.toFixed(2)} with 15%), basis ${p.basis}; ${p.cells} cells: agent $${p.agent_usd.toFixed(2)}, judge $${p.judge_usd.toFixed(2)}, pg setup embedding $${p.pg_setup_usd.toFixed(2)}`);
        if (r.remainingUsd < p.with_margin_usd) stop = new HardStop('HARD_BUDGET_SHORT', `step ${o.step} projects $${p.with_margin_usd.toFixed(2)} with the margin; $${r.remainingUsd.toFixed(2)} remains`, 'do not raise the cap yourself', 'Garry decides whether to fund, narrow or stop the step');
      }
    } catch (e) { if (e instanceof HardStop) stop = e; else throw e; }
  }
  console.log(lines.join('\n'));
  if (stop) throw stop;
}

if (import.meta.main) {
  main().catch(e => {
    if (e instanceof HardStop) { console.error(e.render()); process.exit(3); }
    if (e instanceof UsageError) { console.error(`${e.message}\n\n${RUNNER_USAGE}`); process.exit(2); }
    console.error(e); process.exit(1);
  });
}
