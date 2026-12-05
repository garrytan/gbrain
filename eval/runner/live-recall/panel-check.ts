/**
 * R131/R138 blind model-panel check of live recall phase 2's counted judges (default: GPT-6 Astra on claude-opus-5-5
 * and particle-1 answers per docs/benchmarks/2026-11-30-r131-live-recall-panel-check-preregistration.md; configurable
 * via --judge, --models, --total/--per-model, --exclude-family, --min-families, --preregistration, --scorecard, and
 * --external-votes for R138 3-family refresh runs such as readme-refresh-v060806-live-recall).
 *
 *   bun eval/runner/live-recall/panel-check.ts items --run <phase 2 run dir> [--run <dir2>] --out <dir>
 *       [--judge <provider:model>] [--models <csv>] [--per-model <n> | --total <n>]
 *       [--exclude-family <csv>] [--min-families <n>] [--scorecard <path>]
 *   bun eval/runner/live-recall/panel-check.ts label --run <phase 2 run dir> [--run <dir2>] --out <dir>
 *       --budget-ledger <file> --budget-usd <n>
 *       (--paid-window <unit> --window-cap-usd <n> | --keyless-upstream <loopback url>)
 *       [--pilot <n>] [--judge <provider:model>] [--models <csv>] [--per-model <n> | --total <n>]
 *       [--exclude-family <csv>] [--min-families <n>] [--preregistration <path>]
 *       [--scorecard <path>] [--external-votes <jsonl>]
 *
 * It runs on the machine that holds the run, because the questions, gold answers and answers come from private
 * notes. A voter sees the question, the gold answer and the answer with every page slug and bracketed citation
 * replaced, and no page text. API-routed voters (Google, OpenAI, Anthropic) run through stats/panel-run.ts (paid
 * window, ledger, lock, vote log); seated 4th-family backup voters without a ledger route (xai:grok-4.7,
 * deepseek:deepseek-v4-pro) are read from --external-votes (strict JSONL matching parsePanelReply) generated locally
 * from prompts.local.jsonl without private text leaving the host.
 *
 * Everything item-level stays in --out, which only its owner can read: items.local.json, prompts.local.jsonl, the vote
 * log and panel-check.local.json (pilot.local.json for a pilot). What may leave the machine is summary.json
 * (pilot-summary.json for a pilot), which it also prints: counts, kappa and interval, per-model and per-arm metrics,
 * failed votes and voter token usage. A keyless run adds `.keyless` before each file's extension.
 */
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { ledgerStatus } from '../budget-ledger.ts';
import { loadManifest } from '../prereg.ts';
import { cohenKappa } from '../stats/agreement.ts';
import { seededRandom } from '../stats/paired.ts';
import { CANT_TELL, familyOf, labelWithPanel, PANEL_MAX_FAILED_SHARE, panelFor, panelJudgeCheck, panelPrompt, parsePanelReply, type PanelForOptions, type PanelItem, type PanelMember, type PanelTask, type Voter } from '../stats/panel.ts';
import { flag, labelRun, pilotItems } from '../stats/panel-run.ts';
import type { AnswerRecord, JudgeRecord, Task } from './task-arms.ts';
import { assertJudge, judgeFor, normalizeModelId, SUPPORTED_MODELS } from './task-judge.ts';
import { loadRecords, paths, readRun, runTasksOf } from './tasks.ts';

const ROOT = resolve(import.meta.dir, '../../..');
export const PREREGISTRATION = 'docs/benchmarks/2026-11-30-r131-live-recall-panel-check-preregistration.md';
export const COUNTED_SCORECARD = 'docs/benchmarks/2026-11-09-live-recall-phase2/scorecard.json';
export const JUDGE = 'gpt-6-astra';
export const PANEL_JUDGE = 'openai:gpt-6-astra';
export const MODELS = ['claude-opus-5-5', 'particle-1'] as const;
export const PER_MODEL = 60;
export const SEED = 4259;
export const MIN_PER_CLASS = 10;
const API_FAMILIES = new Set(['google', 'openai', 'anthropic']);
const KNOWN_FAMILIES = new Set(['anthropic', 'openai', 'google', 'xai', 'deepseek', 'meta', 'particle']);
const SHA256_HEX = /^[0-9a-f]{64}$/;

/** Validates --judge <provider>:<model> so a mismatched provider prefix can never misclassify the judge's family. */
export function validatePanelJudge(spec: string): string {
  const at = spec.indexOf(':');
  if (at <= 0 || at === spec.length - 1) throw new Error('--judge must be <provider>:<model>, got ' + JSON.stringify(spec));
  const prefix = spec.slice(0, at);
  const bareModel = spec.slice(at + 1);
  const prefixFamily = familyOf(prefix + ':');
  const modelFamily = familyOf(bareModel);
  if (!KNOWN_FAMILIES.has(prefixFamily)) {
    throw new Error('--judge has unknown provider ' + JSON.stringify(prefix) + '; expected one of ' + [...KNOWN_FAMILIES].join(', '));
  }
  if (KNOWN_FAMILIES.has(modelFamily) && prefixFamily !== modelFamily) {
    throw new Error('--judge provider ' + JSON.stringify(prefix) + ' (' + prefixFamily + ') does not match model ' + JSON.stringify(bareModel) + ' (' + modelFamily + ')');
  }
  return spec;
}

/** Validates --exclude-family entries so typos like "gemini" instead of "google" never silently exclude nothing. */
export function validateExcludeFamilies(families: readonly string[]): string[] {
  for (const f of families) {
    if (!KNOWN_FAMILIES.has(f)) {
      const hint = f === 'gemini' ? ' (use "google")' : '';
      throw new Error('--exclude-family contains unknown provider family ' + JSON.stringify(f) + hint + '; expected one of ' + [...KNOWN_FAMILIES].join(', '));
    }
  }
  return [...families];
}

export const TASK: PanelTask = {
  instructions: [
    "Decide whether an answer to a question about a person's notes is correct, against a reference answer written by someone who read the notes.",
    'The answer is correct when it states every required fact listed with the reference answer; wording may differ, but the meaning must match.',
    'It is not correct when it leaves out any required fact or states something that conflicts with one; an answer that says it does not know is not correct unless it still states every required fact.',
    'Citations were replaced with [page] and are not part of the decision.',
  ].join(' '),
  labels: ['correct', 'not_correct'],
};

/** The answer with every bracketed citation that names a page, and every page slug the episode saw or cited, replaced. */
export function stripSlugs(answer: string, slugs: readonly string[]): string {
  const named = [...new Set(slugs.filter(Boolean))].sort((a, b) => b.length - a.length);
  let out = answer.replace(/\[[^\]\n]*\]/g, m => (m.includes('/') || named.some(s => m.includes(s)) ? '[page]' : m));
  for (const slug of named) out = out.replace(new RegExp('(?<![\\w/-])' + slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![\\w/-])', 'g'), '[page]');
  return out;
}

export function reference(gold: Task['gold_answer']): string {
  return [gold.text, '', 'Required facts:', ...gold.required_facts.map(f => '- ' + f.fact),
    ...(gold.acceptable_variants?.length ? ['', 'Acceptable variants of the reference answer:', ...gold.acceptable_variants.map(v => '- ' + v)] : [])].join('\n');
}

export interface DrawOptions {
  judge?: string;
  models?: readonly string[];
  perModel?: number;
  total?: number;
}

export interface Drawn {
  items: PanelItem[];
  verdicts: Array<{ id: string; label: string; model: string; arm: string }>;
  eligible: Record<string, number>;
  cellCounts: Record<string, { eligible: number; correct: number }>;
  byRunDir: Record<string, { models: string[]; eligible: Record<string, number>; cellCounts: Record<string, { eligible: number; correct: number }> }>;
}

const bareJudgeOf = (panelJudge: string): string => {
  const at = panelJudge.indexOf(':');
  return at >= 0 ? panelJudge.slice(at + 1) : panelJudge;
};

function quotasFor(models: readonly string[], perModel: number | undefined, total: number | undefined): number[] {
  if (perModel !== undefined && total !== undefined) throw new Error('pass either --per-model or --total, not both');
  if (perModel !== undefined) {
    if (!Number.isInteger(perModel) || perModel < 1) throw new Error('--per-model must be a positive integer, got ' + perModel);
    return models.map(() => perModel);
  }
  if (total !== undefined) {
    if (!Number.isInteger(total) || total < models.length) throw new Error('--total must be an integer >= ' + models.length + ', got ' + total);
    const base = Math.floor(total / models.length), rem = total % models.length;
    return models.map((_, i) => base + (i < rem ? 1 : 0));
  }
  return models.map(() => PER_MODEL);
}

/**
 * The seeded draw: per-model (default PER_MODEL, or evenly split from total) answered episodes per selected model
 * whose counted judgement by `judge` is ok and newer than the answer. Supports one or multiple source run dirs.
 */
export function drawItems(dirOrDirs: string | readonly string[], perModelOrOpts: number | DrawOptions = PER_MODEL): Drawn {
  const dirs = typeof dirOrDirs === 'string' ? [dirOrDirs] : [...dirOrDirs];
  if (dirs.length === 0) throw new Error('drawItems requires at least one --run directory');
  const opts: DrawOptions = typeof perModelOrOpts === 'number' ? { perModel: perModelOrOpts } : perModelOrOpts;
  const models = opts.models ? [...opts.models] : [...MODELS];
  const bareJudge = opts.judge ? bareJudgeOf(opts.judge) : JUDGE;
  const quotas = quotasFor(models, opts.perModel, opts.total);
  const legacyDefault = opts.judge === undefined;

  const tasksByDir = new Map<string, Map<string, Task>>();
  const answersByKey = new Map<string, { dir: string; record: AnswerRecord }>();
  const judgesByKey = new Map<string, JudgeRecord>();
  const byRunDir: Drawn['byRunDir'] = {};
  for (const dir of dirs) {
    const tasks = new Map(runTasksOf(readRun(dir)).map(t => [t.id, t]));
    tasksByDir.set(dir, tasks);
    byRunDir[dir] = { models: [], eligible: {}, cellCounts: {} };
    for (const r of loadRecords(paths(dir).records).records) {
      if (r.kind === 'answer') {
        const prev = answersByKey.get(r.key);
        if (prev && prev.dir !== dir) throw new Error('duplicate episode key ' + r.key + ' across --run directories ' + prev.dir + ' and ' + dir);
        answersByKey.set(r.key, { dir, record: r });
      } else if (r.kind === 'judge') {
        judgesByKey.set(r.key, r);
      }
    }
  }

  const items: PanelItem[] = [], verdicts: Drawn['verdicts'] = [], eligible: Record<string, number> = {};
  const cellCounts: Record<string, { eligible: number; correct: number }> = {};
  for (let mIdx = 0; mIdx < models.length; mIdx++) {
    const model = models[mIdx]!;
    const quota = quotas[mIdx]!;
    if (legacyDefault) {
      if (judgeFor(model) !== bareJudge) throw new Error(model + "'s counted judge is " + judgeFor(model) + ', not ' + bareJudge);
    } else {
      assertJudge(bareJudge, model);
    }
    const pool = [...answersByKey.values()].filter(({ dir, record: a }) => {
      const j = judgesByKey.get(a.key);
      return a.model === model && a.status === 'answered' && tasksByDir.get(dir)!.has(a.task) && j?.judge === bareJudge && j.status === 'ok' && j.derived !== null && j.at >= a.at;
    }).sort((a, b) => (a.record.key < b.record.key ? -1 : 1));
    eligible[model] = pool.length;
    for (const { dir, record: a } of pool) {
      const key = a.form + '|' + a.arm + '|' + a.model;
      const isCorrect = judgesByKey.get(a.key)!.derived!.correct;
      const c = (cellCounts[key] ??= { eligible: 0, correct: 0 });
      c.eligible++;
      if (isCorrect) c.correct++;
      const dEntry = byRunDir[dir]!;
      if (!dEntry.models.includes(model)) dEntry.models.push(model);
      dEntry.eligible[model] = (dEntry.eligible[model] ?? 0) + 1;
      const dc = (dEntry.cellCounts[key] ??= { eligible: 0, correct: 0 });
      dc.eligible++;
      if (isCorrect) dc.correct++;
    }
    if (pool.length < quota) throw new Error(model + ' has ' + pool.length + ' eligible answers judged by ' + bareJudge + '; the draw needs ' + quota);
    const rng = seededRandom(SEED);
    for (let i = pool.length - 1; i > 0; i--) { const k = Math.floor(rng() * (i + 1)); [pool[i], pool[k]] = [pool[k]!, pool[i]!]; }
    for (const { dir, record: a } of pool.slice(0, quota)) {
      const task = tasksByDir.get(dir)!.get(a.task)!;
      const id = createHash('sha256').update(a.key).digest('hex').slice(0, 16);
      items.push({ id, question: task.forms[a.form], reference: reference(task.gold_answer), answer: stripSlugs(a.answer, [...a.cited, ...a.slugs_seen]) || '(empty)' });
      verdicts.push({ id, label: judgesByKey.get(a.key)!.derived!.correct ? 'correct' : 'not_correct', model, arm: a.arm });
    }
  }
  return { items, verdicts, eligible, cellCounts, byRunDir };
}

/** SHA-256 fingerprint of a live-recall source run directory's run.json and records.local.jsonl. */
export function fingerprintSourceRun(dir: string): string {
  const p = paths(dir);
  const h = createHash('sha256');
  h.update('run.json\0').update(readFileSync(p.run)).update('\0');
  h.update('records.local.jsonl\0').update(readFileSync(p.records)).update('\0');
  return h.digest('hex');
}

/** Deterministic SHA-256 fingerprint across one or more source run directories (matches fingerprintSourceRun for a single dir). */
export function fingerprintSourceRuns(dirs: readonly string[]): string {
  if (dirs.length === 1) return fingerprintSourceRun(dirs[0]!);
  const h = createHash('sha256');
  for (const dir of [...dirs].sort()) h.update(fingerprintSourceRun(dir)).update('\0');
  return h.digest('hex');
}

interface Phase2Scorecard {
  status?: string;
  stop?: string | null;
  run: { started_at: string; finished_at: string | null; runner_commit: string; harness_digest: string; gbrain_loaded_commit: string; tool_defs_digest: string; control: boolean; labellers: unknown };
  tasks: { sha_prefix: string; kept_at_run: number };
  cells: Record<string, Record<string, Record<string, { counted: number; rates: { no_answer: { k: number }; correct: { k: number } } }>>>;
}

/**
 * Verifies `--run` matches the counted live-recall phase 2 scorecard: top-level complete unstopped status, run
 * timestamps, identity hashes, task prefix and kept task count, non-control non-labeller mode, and per-cell eligible
 * and correct counts across every form, arm and selected model present in that scorecard or drawn from that dir.
 */
export function verifyCountedPhase2Run(
  dir: string,
  drawn: Pick<Drawn, 'eligible' | 'cellCounts'>,
  scorecardPath = join(ROOT, COUNTED_SCORECARD),
  models: readonly string[] = MODELS,
  allowSubset = false,
): { ref: string; sha256: string; checkedModels: string[] } {
  const run = readRun(dir);
  const raw = readFileSync(scorecardPath, 'utf8');
  const sc = JSON.parse(raw) as Phase2Scorecard;
  const id = (run.identity ?? {}) as Record<string, unknown>;
  const problems: string[] = [];
  if (sc.status !== 'complete') problems.push('scorecard status is ' + JSON.stringify(sc.status) + ', expected "complete"');
  if (sc.stop !== undefined && sc.stop !== null) problems.push('scorecard stop is ' + JSON.stringify(sc.stop) + ', expected null');
  if (typeof sc.run.finished_at !== 'string' || !sc.run.finished_at) problems.push('scorecard run.finished_at is missing');
  if (id.control !== false) problems.push('identity.control is ' + JSON.stringify(id.control) + ', expected false');
  if (id.labellers !== null) problems.push('identity.labellers is ' + JSON.stringify(id.labellers) + ', expected null');
  for (const field of ['started_at', 'finished_at', 'runner_commit', 'harness_digest', 'gbrain_loaded_commit', 'tool_defs_digest'] as const) {
    if (id[field] !== sc.run[field]) problems.push('identity.' + field + ' is ' + JSON.stringify(id[field]) + ', expected ' + JSON.stringify(sc.run[field]));
  }
  if (typeof run.tasks_sha256 !== 'string' || !run.tasks_sha256.startsWith(sc.tasks.sha_prefix)) {
    problems.push('tasks_sha256 ' + JSON.stringify(run.tasks_sha256) + ' does not match counted prefix ' + sc.tasks.sha_prefix);
  }
  if (!Array.isArray(run.kept_ids) || run.kept_ids.length !== sc.tasks.kept_at_run) {
    problems.push('kept_ids has ' + (Array.isArray(run.kept_ids) ? run.kept_ids.length : 'invalid') + ' tasks, expected ' + sc.tasks.kept_at_run);
  }
  const scorecardModels = new Set<string>();
  for (const form of ['paraphrase', 'exact']) {
    for (const arm of Object.values(sc.cells[form] ?? {})) {
      for (const m of Object.keys(arm)) scorecardModels.add(m);
    }
  }
  const checkedModels = allowSubset ? models.filter(m => scorecardModels.has(m)) : [...models];
  if (allowSubset) {
    if (checkedModels.length === 0) problems.push('scorecard lists none of the selected models (' + models.join(', ') + ')');
    for (const m of models) {
      if ((drawn.eligible[m] ?? 0) > 0 && !scorecardModels.has(m)) {
        problems.push('dir has ' + drawn.eligible[m] + ' eligible answers for ' + m + ' not listed in its scorecard');
      }
    }
  }
  const expectedEligible: Record<string, number> = {};
  for (const form of ['paraphrase', 'exact']) {
    for (const [armName, arm] of Object.entries(sc.cells[form] ?? {})) {
      for (const model of checkedModels) {
        const cell = arm[model];
        if (!cell) continue;
        const wantEligible = cell.counted - cell.rates.no_answer.k;
        const wantCorrect = cell.rates.correct.k;
        expectedEligible[model] = (expectedEligible[model] ?? 0) + wantEligible;
        const got = drawn.cellCounts[form + '|' + armName + '|' + model] ?? { eligible: 0, correct: 0 };
        if (got.eligible !== wantEligible) problems.push('cell ' + form + '/' + armName + '/' + model + ' eligible is ' + got.eligible + ', expected ' + wantEligible);
        if (got.correct !== wantCorrect) problems.push('cell ' + form + '/' + armName + '/' + model + ' correct is ' + got.correct + ', expected ' + wantCorrect);
      }
    }
  }
  for (const model of checkedModels) {
    const gotEligible = drawn.eligible[model] ?? 0;
    if (gotEligible !== expectedEligible[model]) {
      problems.push('eligible[' + model + '] is ' + gotEligible + ', expected ' + expectedEligible[model]);
    }
  }
  if (problems.length) {
    const label = scorecardPath === join(ROOT, COUNTED_SCORECARD) ? COUNTED_SCORECARD : scorecardPath;
    throw new Error('--run (' + dir + ') does not match the counted live recall phase 2 scorecard (' + label + '): ' + problems.join('; '));
  }
  const rel = relative(ROOT, resolve(scorecardPath));
  const ref = !rel.startsWith('..') && !rel.startsWith('/') ? rel : 'local:' + basename(scorecardPath);
  return { ref, sha256: createHash('sha256').update(raw).digest('hex'), checkedModels };
}

/** Verifies every seated voter appears in the preregistration registry entry when that entry declares a model list. */
export function verifyRegisteredVoters(preregistration: string, voters: readonly PanelMember[], root = ROOT): void {
  if (!existsSync(join(root, 'docs/benchmarks/preregistrations.json'))) return;
  const repoPath = (p: string) => relative(root, resolve(root, p));
  const target = repoPath(preregistration).replace(/-addenda.md$/i, '.md');
  const matches = loadManifest(root).filter(e => repoPath(e.preregistration) === target);
  if (matches.length === 0) return;
  const entry = (matches.find(e => e.id.includes('live-recall')) ?? matches[0]) as { id: string; models?: Array<{ model: string; role?: string }> };
  if (!Array.isArray(entry.models) || entry.models.length === 0) return;
  const registered = new Set<string>();
  for (const m of entry.models) {
    if (typeof m?.model !== 'string') continue;
    registered.add(m.model);
    if (!m.model.includes(':')) {
      const fam = familyOf(m.model);
      if (fam) registered.add(fam + ':' + m.model);
      if (fam === 'google') registered.add('gemini:' + m.model);
    }
  }
  const missing = voters.map(v => v.model).filter(m => !registered.has(m));
  if (missing.length > 0) {
    throw new Error('panel seats voter(s) not listed in preregistration registry ' + entry.id + ': ' + missing.join(', ') + '; amend docs/benchmarks/preregistrations.d/ before running');
  }
}

interface ExternalVoteEntry {
  prompt_sha256: string;
  source_fingerprint: string | null;
  text: string | null;
  error: string | null;
}

export interface LoadedExternalVotes {
  voter: Voter;
  sha256: string;
  models: string[];
  verifyCoverage: (items: readonly PanelItem[], sourceFingerprint: string, requireSourceFingerprint: boolean) => void;
}

/**
 * Loads external votes JSONL ({id, model, prompt_sha256, source_fingerprint?, label, reason} | {..., text} | {..., error})
 * for non-API seated backup voters. Rejects duplicate (model, id) rows, pins every vote to its exact prompt_sha256
 * (and source_fingerprint when present or required on paid runs), and verifies complete coverage before any paid API call.
 */
export function loadExternalVoter(path: string, expectedModels: readonly string[]): LoadedExternalVotes {
  if (!existsSync(path)) throw new Error('--external-votes file does not exist: ' + path);
  const raw = readFileSync(path, 'utf8');
  const fileSha = createHash('sha256').update(raw).digest('hex');
  const allowed = new Set(expectedModels);
  const byModelItem = new Map<string, ExternalVoteEntry>();
  const lines = raw.split('\n').filter(l => l.trim());
  for (let i = 0; i < lines.length; i++) {
    let row: Record<string, unknown>;
    try { row = JSON.parse(lines[i]!) as Record<string, unknown>; } catch {
      throw new Error('--external-votes line ' + (i + 1) + ' is not valid JSON');
    }
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('--external-votes line ' + (i + 1) + ' must be a JSON object');
    const id = typeof row.id === 'string' ? row.id : null;
    const model = typeof row.model === 'string' ? row.model : null;
    if (!id || !model) throw new Error('--external-votes line ' + (i + 1) + ' requires string id and model');
    if (!allowed.has(model)) continue;
    const key = model + '\0' + id;
    if (byModelItem.has(key)) throw new Error('--external-votes line ' + (i + 1) + ' duplicates (' + model + ', ' + id + ')');
    const promptSha = typeof row.prompt_sha256 === 'string' ? row.prompt_sha256 : null;
    if (!promptSha || !SHA256_HEX.test(promptSha)) {
      throw new Error('--external-votes line ' + (i + 1) + ' requires 64-hex prompt_sha256 matching prompts.local.jsonl');
    }
    const sourceFp = typeof row.source_fingerprint === 'string' ? row.source_fingerprint : null;
    if (sourceFp !== null && !SHA256_HEX.test(sourceFp)) {
      throw new Error('--external-votes line ' + (i + 1) + ' has invalid source_fingerprint');
    }
    const err = typeof row.error === 'string' && row.error.length > 0 ? row.error : null;
    const text = err !== null
      ? null
      : typeof row.text === 'string'
        ? row.text
        : (typeof row.label === 'string' && typeof row.reason === 'string' ? JSON.stringify({ label: row.label, reason: row.reason }) : '');
    byModelItem.set(key, { prompt_sha256: promptSha, source_fingerprint: sourceFp, text, error: err });
  }
  const verifyCoverage = (items: readonly PanelItem[], sourceFingerprint: string, requireSourceFingerprint: boolean): void => {
    for (const model of expectedModels) {
      let failed = 0;
      for (const item of items) {
        const entry = byModelItem.get(model + '\0' + item.id);
        if (!entry) throw new Error('--external-votes is missing vote for ' + model + ' on item ' + item.id);
        const wantPromptSha = createHash('sha256').update(panelPrompt(TASK, item)).digest('hex');
        if (entry.prompt_sha256 !== wantPromptSha) {
          throw new Error('--external-votes prompt_sha256 mismatch for ' + model + ' on item ' + item.id + ' (stale or mismatched prompts.local.jsonl)');
        }
        if (requireSourceFingerprint && entry.source_fingerprint === null) {
          throw new Error('--external-votes line for ' + model + ' on item ' + item.id + ' must include source_fingerprint on paid runs');
        }
        if (entry.source_fingerprint !== null && entry.source_fingerprint !== sourceFingerprint) {
          throw new Error('--external-votes source_fingerprint mismatch for ' + model + ' on item ' + item.id);
        }
        if (entry.error !== null) { failed++; continue; }
        if (parsePanelReply(entry.text ?? '', TASK.labels) === null) {
          throw new Error('--external-votes reply for ' + model + ' on item ' + item.id + ' fails the strict JSON panel contract (needs {label, reason} or explicit error)');
        }
      }
      if (items.length > 0 && failed / items.length > PANEL_MAX_FAILED_SHARE) {
        throw new Error('--external-votes for ' + model + ' already has ' + failed + '/' + items.length + ' failed votes (above ' + (PANEL_MAX_FAILED_SHARE * 100) + '% cap)');
      }
    }
  };
  const voter: Voter = async (member: PanelMember, prompt: string, item: PanelItem): Promise<string> => {
    const entry = byModelItem.get(member.model + '\0' + item.id);
    if (!entry) throw new Error('no external vote for ' + member.model + ' on item ' + item.id);
    const wantPromptSha = createHash('sha256').update(prompt).digest('hex');
    if (entry.prompt_sha256 !== wantPromptSha) {
      throw new Error('external vote prompt_sha256 mismatch for ' + member.model + ' on item ' + item.id);
    }
    if (entry.error !== null) throw new Error('external voter failed: ' + entry.error);
    return entry.text ?? '';
  };
  return { voter, sha256: fileSha, models: [...expectedModels], verifyCoverage };
}

/** Summed numeric usage fields per voter, from the vote log. */
function usageByVoter(path: string): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  if (!existsSync(path)) return out;
  for (const line of readFileSync(path, 'utf8').split('\n').filter(Boolean)) {
    const v = JSON.parse(line) as { model: string; usage: Record<string, unknown> | null };
    const sum = (out[v.model] ??= { votes: 0 });
    sum.votes!++;
    for (const [k, n] of Object.entries(v.usage ?? {})) if (typeof n === 'number') sum[k] = (sum[k] ?? 0) + n;
  }
  return out;
}

function flags(argv: readonly string[], name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) if (argv[i] === name && argv[i + 1] !== undefined) out.push(argv[i + 1]!);
  return out;
}

const local = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value, null, 1) + '\n', { mode: 0o600 });

export async function main(argv: string[]) {
  const [cmd] = argv;
  const dirs = flags(argv, '--run');
  const out = flag(argv, '--out');
  if ((cmd !== 'label' && cmd !== 'items') || dirs.length === 0 || !out) {
    throw new Error('usage: panel-check.ts (items|label) --run <run dir> [--run <dir2>] --out <dir> ...');
  }
  const panelJudge = validatePanelJudge(flag(argv, '--judge') ?? PANEL_JUDGE);
  const rawModels = flag(argv, '--models');
  const selectedModels = rawModels === undefined
    ? [...MODELS]
    : rawModels.split(',').map(s => normalizeModelId(s.trim())).filter(Boolean);
  if (selectedModels.length === 0) throw new Error('--models must name at least one model');
  for (const m of selectedModels) {
    if (!(SUPPORTED_MODELS as readonly string[]).includes(m)) {
      throw new Error('--models contains unsupported model ' + m + ' (supported: ' + SUPPORTED_MODELS.join(', ') + ')');
    }
  }
  const perModelRaw = flag(argv, '--per-model');
  const totalRaw = flag(argv, '--total');
  const excludeFamilies = validateExcludeFamilies(
    flags(argv, '--exclude-family')
      .flatMap(v => v.split(','))
      .map(s => s.trim().toLowerCase())
      .filter(Boolean),
  );
  const minFamiliesRaw = flag(argv, '--min-families');
  const minFamilies = minFamiliesRaw !== undefined ? Number(minFamiliesRaw) : undefined;
  const panelOptions: PanelForOptions = {
    ...(excludeFamilies.length ? { excludeFamilies } : {}),
    ...(minFamilies !== undefined ? { minFamilies } : {}),
  };
  const voters = panelFor(panelJudge, 'family', panelOptions);
  const externalVoters = voters.filter(m => !API_FAMILIES.has(m.family));
  const apiVoters = voters.filter(m => API_FAMILIES.has(m.family));
  const preregistrationArg = flag(argv, '--preregistration');
  const preregistration = preregistrationArg ?? PREREGISTRATION;
  const scorecards = flags(argv, '--scorecard');
  if (scorecards.length > 0 && scorecards.length !== dirs.length) {
    throw new Error('--scorecard count (' + scorecards.length + ') must match --run count (' + dirs.length + ')');
  }

  const drawOpts: DrawOptions = {
    ...(flag(argv, '--judge') !== undefined ? { judge: panelJudge } : {}),
    models: selectedModels,
    ...(perModelRaw !== undefined ? { perModel: Number(perModelRaw) } : {}),
    ...(totalRaw !== undefined ? { total: Number(totalRaw) } : {}),
  };
  const drawn = drawItems(dirs, drawOpts);
  const sourceFingerprint = fingerprintSourceRuns(dirs);

  const verifyAllScorecards = (): Array<{ ref: string; sha256: string }> => {
    const verified: Array<{ ref: string; sha256: string }> = [];
    const covered = new Set<string>();
    for (let i = 0; i < dirs.length; i++) {
      const d = dirs[i]!;
      const scPath = scorecards[i] ? resolve(scorecards[i]!) : join(ROOT, COUNTED_SCORECARD);
      const sub = drawn.byRunDir[d]!;
      const res = verifyCountedPhase2Run(d, sub, scPath, selectedModels, dirs.length > 1);
      for (const m of res.checkedModels) covered.add(m);
      verified.push({ ref: res.ref, sha256: res.sha256 });
    }
    const uncovered = selectedModels.filter(m => !covered.has(m));
    if (uncovered.length > 0) throw new Error('selected model(s) not verified by any --scorecard: ' + uncovered.join(', '));
    return verified;
  };

  if (cmd === 'items') {
    if (preregistrationArg !== undefined) verifyRegisteredVoters(preregistration, voters);
    const verifiedScorecards = scorecards.length > 0 ? verifyAllScorecards() : [];
    mkdirSync(out, { recursive: true, mode: 0o700 });
    chmodSync(out, 0o700);
    local(join(out, 'items.local.json'), drawn.items);
    const promptsBody = drawn.items.map(item => {
      const prompt = panelPrompt(TASK, item);
      const prompt_sha256 = createHash('sha256').update(prompt).digest('hex');
      return JSON.stringify({ id: item.id, source_fingerprint: sourceFingerprint, prompt_sha256, prompt });
    }).join('\n') + '\n';
    writeFileSync(join(out, 'prompts.local.jsonl'), promptsBody, { mode: 0o600 });
    const promptsSha = createHash('sha256').update(promptsBody).digest('hex');
    console.log(JSON.stringify({
      preregistration,
      judge: panelJudge,
      models: selectedModels,
      voters: voters.map(m => m.model),
      api_voters: apiVoters.map(m => m.model),
      external_voters: externalVoters.map(m => m.model),
      ...(excludeFamilies.length ? { exclude_families: excludeFamilies } : {}),
      ...(minFamilies !== undefined ? { min_families: minFamilies } : {}),
      ...(verifiedScorecards.length ? { scorecards: verifiedScorecards } : {}),
      seed: SEED,
      eligible: drawn.eligible,
      items: drawn.items.length,
      source_fingerprint: sourceFingerprint,
      prompts_sha256: promptsSha,
    }));
    return;
  }

  mkdirSync(out, { recursive: true, mode: 0o700 });
  chmodSync(out, 0o700);
  const extVotesPath = flag(argv, '--external-votes');
  if (externalVoters.length > 0 && !extVotesPath) {
    throw new Error('panel seats non-API backup voter(s) (' + externalVoters.map(m => m.model).join(', ') + '); pass --external-votes <jsonl> generated from items/prompts.local.jsonl');
  }
  const extLoaded = externalVoters.length > 0 ? loadExternalVoter(extVotesPath!, externalVoters.map(m => m.model)) : null;
  const externalSet = new Set(externalVoters.map(m => m.model));

  const pilot = flag(argv, '--pilot');
  const items = pilot === undefined ? drawn.items : pilotItems(drawn.items, Number(pilot));
  let verifiedScorecards: Array<{ ref: string; sha256: string }> = [];
  await labelRun(argv, out, {
    what: 'live recall panel-check label',
    runner: 'r131-live-recall-panel',
    preregistration,
    root: ROOT,
    labels: TASK.labels,
    sourceFingerprint,
    voters,
    externalVoters,
    verifySource: ({ upstream }) => {
      if (extLoaded) extLoaded.verifyCoverage(items, sourceFingerprint, upstream === null);
      if (upstream !== null) return;
      verifyRegisteredVoters(preregistration, voters);
      verifiedScorecards = verifyAllScorecards();
    },
  }, async r => {
    local(join(out, 'items' + r.suffix + '.local.json'), drawn.items);
    const combinedVoter: Voter = (member, prompt, item) => (externalSet.has(member.model) ? extLoaded!.voter(member, prompt, item) : r.voter(member, prompt, item));
    const panel = await labelWithPanel({ judge: panelJudge, task: TASK, items, voter: combinedVoter, seed: SEED, panelOptions });
    if (r.exhausted()) {
      console.error('paused at the ledger cap (' + r.ledgerPath + '): no report written; extend the cap or open a budget within what the ledger has left, and rerun');
      process.exitCode = 8;
      return;
    }
    const status = ledgerStatus({ ledgerPath: r.ledgerPath, runId: r.runId });
    const failedVotes = Object.fromEntries(panel.voters.map(m => [m.model, panel.labels.filter(l => l.votes.find(v => v.model === m.model)?.label == null).length]));
    const voterSources = Object.fromEntries(panel.voters.map(m => [m.model, externalSet.has(m.model) ? 'external' : 'api']));
    const base = {
      preregistration, attestation: r.attestation, window: r.window && { unit: r.window.unit }, keyless: r.upstream !== null, source_fingerprint: r.sourceFingerprint, judge: panelJudge, voters: panel.voters.map(m => m.model), voter_sources: voterSources,
      ...(extLoaded ? { external_votes: { sha256: extLoaded.sha256, models: extLoaded.models } } : {}),
      ...(verifiedScorecards.length ? { scorecards: verifiedScorecards } : {}),
      ...(excludeFamilies.length ? { exclude_families: excludeFamilies } : {}),
      ...(minFamilies !== undefined ? { min_families: minFamilies } : {}),
      seed: SEED, eligible: drawn.eligible, items: items.length, failed_votes: failedVotes, votes_sent_this_run: r.sent(),
      usage: usageByVoter(join(out, r.upstream === null ? 'votes.jsonl' : 'votes.keyless.jsonl')),
    };
    const spend = { window: r.window, ledger: { run_committed_usd: status.run?.committed_usd ?? null, ledger_committed_usd: status.totals.committed_usd } };
    if (pilot !== undefined) {
      local(join(out, 'pilot' + r.suffix + '.local.json'), { ...base, ...spend, errors: panel.labels.flatMap(l => l.votes.filter(v => v.error).map(v => ({ id: l.id, model: v.model, error: v.error }))) });
      writeFileSync(join(out, 'pilot-summary' + r.suffix + '.json'), JSON.stringify(base, null, 1) + '\n');
      console.log(JSON.stringify(base));
      if (Object.values(failedVotes).some(n => n > 0)) process.exitCode = 7;
      return;
    }
    const verdicts = new Map(drawn.verdicts.map(v => [v.id, v.label]));
    const check = panelJudgeCheck({ judge: panelJudge, panelOptions, voters: panel.voters, labels: panel.labels, verdicts, classes: TASK.labels, minPerClass: MIN_PER_CLASS });
    const answeredBy = new Map(drawn.verdicts.map(v => [v.id, v.model]));
    const armOf = new Map(drawn.verdicts.map(v => [v.id, v.arm]));
    const counted = panel.labels.filter(l => l.label !== CANT_TELL);
    const perModel = Object.fromEntries(selectedModels.map(model => {
      const rows = counted.filter(l => answeredBy.get(l.id) === model);
      const k = cohenKappa(rows.map(l => l.label), rows.map(l => verdicts.get(l.id)!), { classes: TASK.labels, minPerClass: 1 });
      return [model, { n: k.n, kappa: k.kappa, ci95: k.ci95, counts: k.counts, refusal: k.refusal }];
    }));
    const arms = [...new Set(drawn.verdicts.map(v => v.arm))].sort();
    const perArm = Object.fromEntries(arms.map(arm => {
      const rows = counted.filter(l => armOf.get(l.id) === arm);
      const k = cohenKappa(rows.map(l => l.label), rows.map(l => verdicts.get(l.id)!), { classes: TASK.labels, minPerClass: 1 });
      const fp = rows.filter(l => l.label === 'not_correct' && verdicts.get(l.id) === 'correct').length;
      const fn = rows.filter(l => l.label === 'correct' && verdicts.get(l.id) === 'not_correct').length;
      const agree = rows.filter(l => l.label === verdicts.get(l.id)).length;
      return [arm, { n: k.n, agree, judge_false_pos: fp, judge_false_neg: fn, error_rate: rows.length ? Math.round(((fp + fn) / rows.length) * 1e4) / 1e4 : null, kappa: k.kappa, ci95: k.ci95, counts: k.counts, refusal: k.refusal }];
    }));
    const agreement = Object.fromEntries(TASK.labels.flatMap(p => TASK.labels.map(j => ['panel_' + p + '__judge_' + j, counted.filter(l => l.label === p && verdicts.get(l.id) === j).length])));
    const { disclosure, ...published } = check;
    const summary = { ...base, check: { ...published, kappa: { n: check.kappa.n, kappa: check.kappa.kappa, ci95: check.kappa.ci95, po: check.kappa.po, counts: check.kappa.counts, refusal: check.kappa.refusal } }, agreement, per_answering_model: perModel, per_arm: perArm };
    local(join(out, 'panel-check' + r.suffix + '.local.json'), { ...summary, ...spend, check: { ...summary.check, disclosure }, task: TASK, labels: panel.labels.map(l => ({ id: l.id, answered_by: answeredBy.get(l.id), arm: armOf.get(l.id), label: l.label, judge: verdicts.get(l.id), votes: l.votes })) });
    writeFileSync(join(out, 'summary' + r.suffix + '.json'), JSON.stringify(summary, null, 1) + '\n');
    console.log(JSON.stringify(summary));
    if (!check.passes) process.exitCode = 7;
  });
}

if (import.meta.main) main(process.argv.slice(2)).catch(e => { console.error(e instanceof Error ? e.message : String(e)); process.exit(2); });
