/**
 * Amended R138 3-family blind model-panel calibration + fail-closed event_ordering equivalence audit
 * for BEAM-10M 40-turn gbrain-agent (Phase 3a 1d, GST-4551).
 *
 * Checks both primary gating judges (openai:gpt-6.2-astra and anthropic:claude-opus-5-5) strictly on
 * public BEAM-1M dev outputs (zero sealed S1 text):
 *   1. 3-class BEAM rubric calibration ({complete (1.0), partial (0.5), none (0.0)}, minPerClass = 5,
 *      >= 100 decided items, kappa >= 0.60, <= 15% cant_tell drop, <= 1% failed votes per voter,
 *      3 distinct provider families via R138 seating xai:grok-4.7 as 4th family) with per-arm
 *      confusion matrices and binary >=0.5 agreement (read_per_arm: true).
 *   2. Fail-closed binary Cohen's kappa >= 0.60 gate for BEAM event_ordering equivalence calls
 *      ({yes, no}) via checkEventOrderingEquivalence in eval/runner/bn10/agent-gates.ts.
 *
 * Subcommands:
 *   cross-grade --arm <arm>=<cellOutDir>... --reader <provider:model> --judge <provider:model>
 *     --out <dir> --budget-ledger <file> --run-id <id> --lease-usd <n> --ledger-cap-usd <n>
 *     (--keyless-upstream <url> | --paid-window <unit> --window-cap-usd <n>)
 *   items  --arm <arm>=<cellOutDir>... [--extra <arm>=<crossGradeDir>...] --out <dir>
 *     [--per-judge 130] [--eo-per-judge 130] [--allow-keyless]
 *   label  --out <dir> --budget-ledger <file> --budget-usd <n>
 *     (--paid-window <unit> --window-cap-usd <n> | --keyless-upstream <url>)
 *   reask  --out <dir> --budget-ledger <file> --budget-usd <n>
 *     (--paid-window <unit> --window-cap-usd <n> | --keyless-upstream <url>)
 *   import --out <dir> --file <replies.jsonl> [--keyless]
 *   report --out <dir> [--keyless]
 */
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { ledgerPaths, ledgerStatus } from '../budget-ledger.ts';
import type { MemoryQuestion } from '../memory-qa/corpus.ts';
import { BEAM_EQUIVALENCE_SYSTEM, BEAM_EQUIVALENCE_USER, beamEventOrdering, instrumentFor, parseEquivalence } from '../memory-qa/instruments.ts';
import { chatCacheKey, ChatClient, judgeTemperature, UNCACHED_JUDGE_FINISHES } from '../memory-qa/qa-v2.ts';
import { RecordLog, type AnswerRecord, type JudgmentRecord } from '../memory-qa/records.ts';
import { DEFAULT_ROUTE_CAPS, keylessKeys, keylessUpstream, MeteringProxy, usageSplit } from '../metering-proxy.ts';
import { requireRs1Window } from '../paid-arm.ts';
import { attestPreregistration } from '../prereg.ts';
import { DEFAULT_ROUTE_CLASSES } from '../shootout-cell.ts';
import { claimOut, keylessUpstreamArg } from '../q1/calibration-cell.ts';
import { metering, type MeterLine } from '../q1/cell.ts';
import { BN10_AGENT_JUDGES, OPUS } from '../q1/cells/bn10.ts';
import { PER_READER_JUDGE_SETTINGS } from '../q1/cells/definitions.ts';
import { atPinned, leaseArgs, readCalls, tallyCalls } from '../q1/bn10-judges.ts';
import { openRereadLease } from '../q1/reread-cell.ts';
import { checkIdentity, checkInstruments, checkPair, checkWindowRoom, exitFor, frontierId, judgeTasks, preflightKeys, stopCode, tieLedger, type Task } from '../q1/rejudge-systems.ts';
import { seededRandom } from '../stats/paired.ts';
import { CANT_TELL, familyOf, majority, PANEL_DISCLOSURE, panelFor, panelJudgeCheck, panelPrompt, parsePanelReply, R131_PANEL, type PanelItem, type PanelLabel, type PanelMember, type PanelTask, type Vote } from '../stats/panel.ts';
import { flag, labelRun } from '../stats/panel-run.ts';
import { checkEventOrderingEquivalence, EVENT_ORDERING_EQUIVALENCE_LABELS, EVENT_ORDERING_EQUIVALENCE_TASK, type EquivalenceLabel } from './agent-gates.ts';

const ROOT = resolve(import.meta.dir, '../../..');
export const AGENT_PREREGISTRATION = 'docs/benchmarks/2026-12-01-beam10m-agent-preregistration.md';
export const ASTRA = BN10_AGENT_JUDGES[OPUS]; // 'openai:gpt-6.2-astra'
export const JUDGES = [ASTRA, OPUS] as const;
export type AgentJudge = (typeof JUDGES)[number];

export const FOURTH: PanelMember = { model: 'xai:grok-4.7', family: 'xai' };
export const LEDGER_PANEL: readonly PanelMember[] = [...R131_PANEL];
export const SEED = 20261201;
export const DEFAULT_PER_JUDGE = 130;
export const CLASS_FLOOR = 15;
export const MIN_PER_CLASS = 5;
export const CHUNK_SIZE = 25;
export const BROKEN = 'reply breaks the JSON contract';
export const REASK_LINE = 'Output ONLY the single JSON object with no leading text.';

export const RUBRIC_LABELS = ['complete', 'partial', 'none'] as const;
export type RubricLabel = (typeof RUBRIC_LABELS)[number];
const SCORE_TO_LABEL: Record<string, RubricLabel> = { '1': 'complete', '0.5': 'partial', '0': 'none' };

export const RUBRIC_TASK: PanelTask = {
  instructions: [
    'Judge whether the answer satisfies the BEAM rubric criterion for the question.',
    'Label "complete" if it fully satisfies the criterion (equivalent to BEAM score 1.0), "partial" if it partly satisfies it (0.5), or "none" if it fails, contradicts, or misses it (0.0).',
    'Accept paraphrases, synonyms, and equivalent numbers/dates. Ignore tone or length unless the criterion requires a format.',
  ].join('\n'),
  labels: RUBRIC_LABELS,
};

const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const jsonl = (rows: unknown[]) => rows.map(r => JSON.stringify(r)).join('\n') + '\n';
const readJsonl = <T>(path: string): T[] => existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(l => l.trim()).map(l => JSON.parse(l) as T) : [];
const pyFormat = (template: string, ...args: string[]) => { let i = 0; return template.replace(/\{\}/g, () => args[i++] ?? ''); };

export interface RubricUnit {
  id: string;
  kind: 'rubric';
  judge: AgentJudge;
  arm: string;
  reader: string;
  question_id: string;
  criterion_index: number;
  verdict: RubricLabel;
  item: PanelItem;
}

export interface EoUnit {
  id: string;
  kind: 'event_ordering';
  judge: AgentJudge;
  arm: string;
  reader: string;
  question_id: string;
  verdict: EquivalenceLabel;
  item: PanelItem;
}

export type PanelUnit = RubricUnit | EoUnit;

export interface JudgeCallHealth {
  attempted: number;
  scored: number;
  failed: number;
  truncated: number;
  failed_or_truncated_rate: number;
}

export const MAX_JUDGE_CALL_FAILURE_RATE = 0.01;

export const DEFAULT_REQUIRED_ARMS_BY_JUDGE: Record<AgentJudge, readonly string[]> = {
  [ASTRA]: ['whole-agent', 'baseline-file-agent'],
  [OPUS]: ['whole-agent', 'baseline-file-agent', 'whole-agent-particle'],
};

export interface ItemsManifest {
  schema: 'gbrain-evals/bn10-agent-r138-items/v1';
  preregistration: string;
  allow_keyless?: boolean;
  seed: number;
  per_judge: number;
  eo_per_judge: number;
  rubric_census: Record<AgentJudge, number>;
  eo_census: Record<AgentJudge, number>;
  judge_call_health?: Record<AgentJudge, JudgeCallHealth>;
  census_sha256: string;
  rubric_drawn: Record<AgentJudge, RubricUnit[]>;
  eo_drawn: Record<AgentJudge, EoUnit[]>;
}

export function loadBeam1mDevQuestionMap(dataRoot = process.env.GBRAIN_EVALS_DATA ?? join(homedir(), 'datasets', 'gbrain-evals')): Map<string, MemoryQuestion> {
  const split = JSON.parse(readFileSync(join(ROOT, 'eval/decisions/splits/beam-1m.json'), 'utf8')) as { dev: string[] };
  const byId = new Map<string, MemoryQuestion>();
  for (const convId of split.dev) {
    const num = convId.replace(/^1m-/, '');
    const p = join(dataRoot, 'beam', 'chats', '1M', num, 'probing_questions', 'probing_questions.json');
    if (!existsSync(p)) continue;
    const raw = JSON.parse(readFileSync(p, 'utf8')) as Record<string, Array<{ question: string; answer?: string; ideal_response?: string; ideal_answer?: string; ideal_summary?: string; rubric?: string[] }>>;
    for (const [category, arr] of Object.entries(raw)) {
      if (!Array.isArray(arr)) continue;
      arr.forEach((q, idx) => {
        const id = `${convId}:${category}:${idx}`;
        const ans = q.answer ?? q.ideal_response ?? q.ideal_answer ?? q.ideal_summary ?? '';
        byId.set(id, {
          id,
          conversation: convId,
          category,
          question: q.question,
          answer: ans,
          gold: ans ? [ans] : [],
          abstention: category === 'abstention',
          rubric: q.rubric ?? [],
        });
      });
    }
  }
  return byId;
}

export function votersFor(judge: AgentJudge): { all: PanelMember[]; ledger: PanelMember[]; external: PanelMember[] } {
  const all = panelFor(judge, 'family', { minFamilies: 3 });
  const ledger = all.filter(m => LEDGER_PANEL.some(l => l.model === m.model));
  const external = all.filter(m => !LEDGER_PANEL.some(l => l.model === m.model));
  return { all, ledger, external };
}

interface ArmSource {
  arm: string;
  dir: string;
  answers: AnswerRecord[];
  judgments: JudgmentRecord[];
  qaCacheDirs: string[];
}

function loadPublicDevArm(arm: string, dir: string, allowKeyless: boolean): ArmSource {
  const root = resolve(dir);
  const cellsDir = join(root, 'cells');
  if (!existsSync(cellsDir)) throw new Error(`arm ${arm}: missing cells/ at ${root}`);
  const answers: AnswerRecord[] = [];
  const judgments: JudgmentRecord[] = [];
  for (const entry of readdirSync(cellsDir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort()) {
    const cdir = join(cellsDir, entry);
    const recPath = join(cdir, 'receipt.json');
    if (!existsSync(recPath)) throw new Error(`arm ${arm}: missing receipt.json in ${cdir}`);
    const rec = JSON.parse(readFileSync(recPath, 'utf8')) as { split?: string; set?: string; benchmark?: string; upstream?: { keyless?: boolean } };
    if (rec.split !== 'dev' || rec.set === 'S1' || rec.benchmark === 'beam-10m') {
      throw new Error(`arm ${arm} (${entry}): refused non-dev or sealed receipt (split=${rec.split}, set=${rec.set}, benchmark=${rec.benchmark}); R138 calibration runs strictly on public BEAM-1M dev outputs`);
    }
    if (!allowKeyless && rec.upstream?.keyless === true) {
      throw new Error(`arm ${arm} (${entry}): refused keyless rehearsal receipt; pass paid public dev pilot outputs`);
    }
    answers.push(...readJsonl<AnswerRecord>(join(cdir, 'answers.ndjson')));
    judgments.push(...readJsonl<JudgmentRecord>(join(cdir, 'judgments.ndjson')));
  }
  const qaCacheDirs = [
    join(root, 'cache', 'qa'),
    join(root, 'cache', 'qa', 'paid'),
    join(root, '..', 'qa-cache'),
    join(root, '..', 'qa-cache', 'paid'),
    join(homedir(), '.cache', 'gbrain-evals', 'qa-cache'),
    join(homedir(), '.cache', 'gbrain-evals', 'qa-cache', 'paid'),
    ...(process.env.GBRAIN_EVALS_QA_CACHE ? [resolve(process.env.GBRAIN_EVALS_QA_CACHE), join(resolve(process.env.GBRAIN_EVALS_QA_CACHE), 'paid')] : []),
  ].filter(d => existsSync(d));
  return { arm, dir: root, answers, judgments, qaCacheDirs };
}

export async function extractEventOrderingPairsFromCache(
  arm: string,
  answer: AnswerRecord,
  judge: AgentJudge,
  q: MemoryQuestion,
  qaCacheDirs: readonly string[],
): Promise<EoUnit[]> {
  if (q.category !== 'event_ordering' || !q.rubric?.length) return [];
  const inst = instrumentFor('beam-1m');
  const temperature = judgeTemperature(judge, inst);
  const pairs: EoUnit[] = [];
  const lookupCache = (prompt: string, system: string): string | null => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const key = chatCacheKey(judge, prompt, {
        maxTokens: PER_READER_JUDGE_SETTINGS.max_tokens,
        effort: PER_READER_JUDGE_SETTINGS.effort,
        outputFloor: PER_READER_JUDGE_SETTINGS.max_tokens,
        uncachedFinishes: UNCACHED_JUDGE_FINISHES,
        replicate: 0,
        temperature,
        system,
        ...(attempt ? { attempt } : {}),
      });
      for (const dir of qaCacheDirs) {
        const p = join(dir, `${key}.json`);
        if (existsSync(p)) {
          const cached = JSON.parse(readFileSync(p, 'utf8')) as { text?: string };
          if (typeof cached.text === 'string') {
            const parsed = parseEquivalence(cached.text);
            if (parsed.ok) return cached.text;
          }
        }
      }
    }
    return null;
  };

  let cacheMiss = false;
  let pairIndex = 0;
  try {
    await beamEventOrdering(q.rubric, answer.text, async call => {
      const raw = lookupCache(call.prompt, call.system ?? BEAM_EQUIVALENCE_SYSTEM);
      if (raw === null) {
        cacheMiss = true;
        throw new Error('cache_miss');
      }
      const parsed = parseEquivalence(raw);
      if (!parsed.ok) {
        cacheMiss = true;
        throw new Error('parse_fail');
      }
      const verdict: EquivalenceLabel = parsed.value === 1 ? 'yes' : 'no';
      // Recover the two snippets from BEAM_EQUIVALENCE_USER prompt
      const m = /^First snippet:\s*([\s\S]*?)\s*\n\n\s*Second snippet:\s*([\s\S]*)$/.exec(call.prompt.trim());
      const firstSnippet = m ? m[1]!.trim() : call.prompt;
      const secondSnippet = m ? m[2]!.trim() : '';
      if (firstSnippet.length > 0 && secondSnippet.length > 0) {
        const id = 'eo-' + sha([arm, answer.answer_id, sha(answer.text).slice(0, 12), judge, pairIndex, firstSnippet, secondSnippet].join('|')).slice(0, 14);
        pairIndex++;
        pairs.push({
          id,
          kind: 'event_ordering',
          judge,
          arm,
          reader: answer.reader,
          question_id: q.id,
          verdict,
          item: {
            id,
            question: `Reference event snippet:\n${firstSnippet}`,
            answer: `Candidate response event snippet:\n${secondSnippet}`,
          },
        });
      }
      return { value: parsed.value, raw };
    });
  } catch {
    if (!cacheMiss) throw new Error('unexpected error extracting event_ordering pairs');
  }
  return pairs;
}

export async function buildCensus(
  armSpecs: ReadonlyArray<{ arm: string; dir: string }>,
  extraSpecs: ReadonlyArray<{ arm: string; dir: string }>,
  qMap: ReadonlyMap<string, MemoryQuestion>,
  allowKeyless = false,
): Promise<{ rubric: RubricUnit[]; eo: EoUnit[]; judge_call_health: Record<AgentJudge, JudgeCallHealth> }> {
  const arms = armSpecs.map(s => loadPublicDevArm(s.arm, s.dir, allowKeyless));
  const extraByArm = new Map<string, { judgments: JudgmentRecord[]; qaCacheDirs: string[] }>();
  for (const e of extraSpecs) {
    const root = resolve(e.dir);
    const jPath = join(root, 'judgments.ndjson');
    const cur = extraByArm.get(e.arm) ?? { judgments: [], qaCacheDirs: [] };
    cur.judgments.push(...readJsonl<JudgmentRecord>(jPath));
    const cdir = join(root, 'cache', 'qa');
    if (existsSync(cdir)) cur.qaCacheDirs.push(cdir);
    extraByArm.set(e.arm, cur);
  }

  const rubric: RubricUnit[] = [];
  const eo: EoUnit[] = [];
  const seenRubric = new Set<string>();
  const seenEo = new Set<string>();
  const healthCounts: Record<AgentJudge, { attempted: number; scored: number; failed: number; truncated: number; bad: number }> = {
    [ASTRA]: { attempted: 0, scored: 0, failed: 0, truncated: 0, bad: 0 },
    [OPUS]: { attempted: 0, scored: 0, failed: 0, truncated: 0, bad: 0 },
  };

  for (const src of arms) {
    const answerById = new Map(src.answers.filter(a => a.outcome === 'scored').map(a => [a.answer_id, a]));
    const extra = extraByArm.get(src.arm);
    const allJudgments = [...src.judgments, ...(extra?.judgments ?? [])];
    const qaDirs = [...src.qaCacheDirs, ...(extra?.qaCacheDirs ?? [])];

    for (const j of allJudgments) {
      if (j.judge_replicate !== 0) continue;
      if (!JUDGES.includes(j.judge as AgentJudge)) continue;
      if (!atPinned(j)) continue;
      const judge = j.judge as AgentJudge;
      const ans = answerById.get(j.answer_id);
      if (!ans) continue;
      if (familyOf(ans.reader) === familyOf(judge)) continue; // never own-family
      const q = qMap.get(ans.question_id);
      if (!q || !q.rubric?.length) continue;

      const hc = healthCounts[judge];
      hc.attempted += 1;
      const isTrunc = j.detail?.truncated === true;
      const isOk = j.outcome === 'scored' && j.parse_ok === true;
      if (isTrunc) hc.truncated += 1;
      if (isOk) hc.scored += 1;
      else hc.failed += 1;
      if (!isOk || isTrunc) hc.bad += 1;
      if (!isOk) continue;

      const scores = Array.isArray(j.detail?.rubric_scores) ? (j.detail!.rubric_scores as number[]) : [];
      if (scores.length === q.rubric.length) {
        q.rubric.forEach((criterion, k) => {
          const verdict = SCORE_TO_LABEL[String(scores[k])];
          if (!verdict) return;
          const id = 'rb-' + sha([src.arm, ans.answer_id, sha(ans.text).slice(0, 12), judge, k, criterion].join('|')).slice(0, 14);
          if (seenRubric.has(id)) return;
          seenRubric.add(id);
          rubric.push({
            id,
            kind: 'rubric',
            judge,
            arm: src.arm,
            reader: ans.reader,
            question_id: q.id,
            criterion_index: k,
            verdict,
            item: {
              id,
              question: `${q.question}\n\nRubric criterion:\n${criterion}`,
              answer: ans.text || '(empty)',
            },
          });
        });
      }

      if (q.category === 'event_ordering') {
        const eoPairs = await extractEventOrderingPairsFromCache(src.arm, ans, judge, q, qaDirs);
        for (const p of eoPairs) {
          if (seenEo.has(p.id)) continue;
          seenEo.add(p.id);
          eo.push(p);
        }
      }
    }
  }
  const judge_call_health = Object.fromEntries(JUDGES.map(j => {
    const hc = healthCounts[j];
    return [j, { attempted: hc.attempted, scored: hc.scored, failed: hc.failed, truncated: hc.truncated, failed_or_truncated_rate: hc.attempted > 0 ? Math.round((hc.bad / hc.attempted) * 1e6) / 1e6 : 0 }];
  })) as Record<AgentJudge, JudgeCallHealth>;
  return { rubric, eo, judge_call_health };
}

export function checkJudgeHealthAndRequiredArms(
  perArm: Record<string, { decided: number }>,
  health: JudgeCallHealth | undefined,
  requiredArms: readonly string[],
): string[] {
  const failures: string[] = [];
  if (health && health.attempted > 0 && health.failed_or_truncated_rate > MAX_JUDGE_CALL_FAILURE_RATE) {
    failures.push(`pre-draw judge failed/truncated rate ${(health.failed_or_truncated_rate * 100).toFixed(2)}% (${health.failed} failed, ${health.truncated} truncated of ${health.attempted}) exceeds ${(MAX_JUDGE_CALL_FAILURE_RATE * 100).toFixed(0)}%`);
  }
  for (const arm of requiredArms) {
    const entry = perArm[arm];
    if (!entry || entry.decided <= 0) {
      failures.push(`required arm ${JSON.stringify(arm)} missing from per-arm calibration (decided=${entry?.decided ?? 0})`);
    }
  }
  return failures;
}

export function drawStratified<T extends { judge: AgentJudge; arm: string; verdict: string }>(
  all: readonly T[],
  judge: AgentJudge,
  labels: readonly string[],
  targetN: number,
  seed: number,
  floor = CLASS_FLOOR,
): T[] {
  const pool = all.filter(u => u.judge === judge);
  if (!pool.length) return [];
  const n = Math.min(targetN, pool.length);
  const rand = seededRandom(seed + JUDGES.indexOf(judge));
  const byClass = labels.map(l => pool.filter(u => u.verdict === l));
  const want = byClass.map(c => Math.min(c.length, Math.max(Math.min(floor, c.length), Math.round((n * c.length) / pool.length))));
  const sum = () => want.reduce((a, b) => a + b, 0);
  while (sum() > n) want[want.indexOf(Math.max(...want))]--;
  while (sum() < n) {
    const open = want.map((w, k) => (w < byClass[k].length ? k : -1)).filter(k => k >= 0);
    if (!open.length) break;
    want[open.reduce((best, k) => (byClass[k].length - want[k] > byClass[best].length - want[best] ? k : best), open[0])]++;
  }
  const out: T[] = [];
  byClass.forEach((units, k) => {
    const byArm = new Map<string, T[]>();
    for (const u of units.map(u => ({ u, key: rand() })).sort((a, b) => a.key - b.key).map(x => x.u)) {
      (byArm.get(u.arm) ?? byArm.set(u.arm, []).get(u.arm)!).push(u);
    }
    const queues = [...byArm.keys()].sort().map(a => byArm.get(a)!);
    for (let i = 0, taken = 0; taken < want[k]; i++) {
      const q = queues[i % queues.length]!;
      if (q.length) { out.push(q.shift()!); taken++; }
    }
  });
  return out;
}

function taskFor(u: PanelUnit): PanelTask {
  return u.kind === 'rubric' ? RUBRIC_TASK : EVENT_ORDERING_EQUIVALENCE_TASK;
}

function reaskPromptFor(u: PanelUnit): string {
  return `${panelPrompt(taskFor(u), u.item)}\n\n${REASK_LINE}`;
}

function parseExternalLine(line: string, unitById: ReadonlyMap<string, PanelUnit>): { id: string | null; vote: Vote } {
  const failed = (id: string | null, error: string) => ({ id, vote: { model: FOURTH.model, label: null, error } });
  let obj: unknown;
  try { obj = JSON.parse(line); } catch { return failed(null, 'line is not JSON'); }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return failed(null, 'line is not a JSON object');
  const o = obj as Record<string, unknown>;
  const id = typeof o.id === 'string' ? o.id : null;
  const u = id ? unitById.get(id) : undefined;
  if (!u) return failed(id, 'unknown item id');
  if (Object.keys(o).sort().join(',') !== 'id,label,reason') return failed(id, 'line keys are not exactly id, label and reason');
  const label = parsePanelReply(JSON.stringify({ label: o.label, reason: o.reason }), taskFor(u).labels);
  return { id, vote: { model: FOURTH.model, label, error: label === null ? 'reply breaks the JSON contract' : null } };
}

function buildPerArmStats(units: readonly RubricUnit[], labelsById: ReadonlyMap<string, PanelLabel>) {
  const arms = [...new Set(units.map(u => u.arm))].sort();
  return Object.fromEntries(arms.map(arm => {
    const mine = units.filter(u => u.arm === arm);
    const matrix: Record<string, Record<string, number>> = {
      complete: { complete: 0, partial: 0, none: 0 },
      partial: { complete: 0, partial: 0, none: 0 },
      none: { complete: 0, partial: 0, none: 0 },
    };
    let decided = 0, exact = 0, binaryAgree = 0, falsePass = 0, falseFail = 0, completePartialSwaps = 0;
    for (const u of mine) {
      const pl = labelsById.get(u.id);
      if (!pl || pl.label === CANT_TELL) continue;
      decided++;
      matrix[pl.label]![u.verdict] = (matrix[pl.label]![u.verdict] ?? 0) + 1;
      if (pl.label === u.verdict) exact++;
      const pPass = pl.label !== 'none', jPass = u.verdict !== 'none';
      if (pPass === jPass) binaryAgree++;
      else if (jPass && !pPass) falsePass++;
      else falseFail++;
      if ((pl.label === 'complete' && u.verdict === 'partial') || (pl.label === 'partial' && u.verdict === 'complete')) completePartialSwaps++;
    }
    return [arm, {
      items: mine.length,
      decided,
      cant_tell: mine.length - decided,
      exact_agreement: decided ? Math.round((exact / decided) * 1e4) / 1e4 : null,
      binary_ge_half_agreement: decided ? Math.round((binaryAgree / decided) * 1e4) / 1e4 : null,
      false_pass: falsePass,
      false_fail: falseFail,
      complete_partial_swaps: completePartialSwaps,
      confusion_panel_x_judge: matrix,
    }];
  }));
}

function parseNamed(argv: readonly string[], name: string): Array<{ arm: string; dir: string }> {
  const out: Array<{ arm: string; dir: string }> = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== name || !argv[i + 1]) continue;
    const raw = argv[i + 1]!;
    const eq = raw.indexOf('=');
    if (eq <= 0) throw new Error(`${name} expects <arm>=<dir>, got ${raw}`);
    out.push({ arm: raw.slice(0, eq), dir: raw.slice(eq + 1) });
  }
  return out;
}

export async function main(argv: string[]) {
  const [cmd] = argv;
  const outArg = flag(argv, '--out');
  if (!outArg || !['cross-grade', 'items', 'label', 'reask', 'import', 'report'].includes(cmd ?? '')) {
    throw new Error('usage: bun eval/runner/bn10/agent-judge-check.ts cross-grade|items|label|reask|import|report --out <dir> ...');
  }
  const out = resolve(outArg);
  mkdirSync(out, { recursive: true });
  delete process.env.PARTICLE_API_KEY;

  if (cmd === 'cross-grade') {
    const armSpecs = parseNamed(argv, '--arm');
    const reader = flag(argv, '--reader');
    const judge = flag(argv, '--judge');
    if (!armSpecs.length || !reader || !judge) throw new Error('cross-grade needs --arm <arm>=<dir>... --reader <m> --judge <m>');
    checkPair(judge, reader);
    const keyless = keylessUpstreamArg(argv);
    const positive = (n: string) => { const v = Number(flag(argv, n)); return v > 0 ? v : null; };
    const window = requireRs1Window(argv, { what: 'bn10-agent R138 cross-grade', keyless: !!keyless, caps: () => [{ label: '--ledger-cap-usd', usd: positive('--ledger-cap-usd') }, { label: '--lease-usd', usd: positive('--lease-usd') }] });
    const lease = leaseArgs(n => flag(argv, n), 'cross-grade');
    const attestation = keyless ? null : attestPreregistration(AGENT_PREREGISTRATION, ROOT);
    if (!keyless) await preflightKeys([judge]);
    const qMap = loadBeam1mDevQuestionMap();
    const inst = instrumentFor('beam-1m');
    const tasks: Task[] = [];
    for (const s of armSpecs) {
      const src = loadPublicDevArm(s.arm, s.dir, !!keyless);
      for (const a of src.answers) {
        if (a.reader !== reader || a.replicate !== 0 || a.outcome !== 'scored') continue;
        if (!qMap.has(a.question_id)) continue;
        tasks.push({
          answer_id: a.answer_id,
          question_id: a.question_id,
          set: 'S2b-ingest',
          cell: a.cell_id,
          system: s.arm,
          reader: a.reader,
          text: a.text,
          judge,
          instrument: inst.id,
          instrument_id: frontierId(inst.id, judge),
          instrument_sha256: inst.sha256,
          settings: { ...PER_READER_JUDGE_SETTINGS },
          view: 'gating',
        });
      }
    }
    checkInstruments(tasks);
    claimOut(out, !!keyless, 'bn10-agent-cross-grade');
    checkIdentity(join(out, 'identity-cross-grade.json'), tasks);
    tieLedger(out, lease.ledger);
    if (window) checkWindowRoom(window, lease.ledger, lease.runId, lease.leaseUsd);
    const [cellToken, controlToken] = [randomUUID(), randomUUID()];
    const proxyEnv = keyless ? keylessKeys() : { ...process.env };
    delete proxyEnv.PARTICLE_API_KEY;
    Object.assign(process.env, { SHOOTOUT_CELL_TOKEN: cellToken, SHOOTOUT_PROXY_CONTROL_TOKEN: controlToken });
    const l = openRereadLease({ runId: lease.runId, leaseUsd: lease.leaseUsd, ledgerPath: lease.ledger, capUsd: lease.capUsd, runner: 'bn10-agent-cross-grade' });
    const usageLog = join(out, `usage-${lease.runId}.ndjson`);
    const proxy = new MeteringProxy({
      ...(keyless ? { upstream: keylessUpstream(keyless) } : {}),
      cellToken,
      controlToken,
      policy: { lease: l, usageLog, env: proxyEnv, routeCaps: { caps: { ...DEFAULT_ROUTE_CAPS, [`judge@${judge}`]: PER_READER_JUDGE_SETTINGS.max_tokens }, slots: { ...DEFAULT_ROUTE_CLASSES }, defaultClass: 'extraction' } },
    });
    proxy.start();
    try {
      const meter = metering(`http://127.0.0.1:${proxy.port}`, { meter: (m: MeterLine) => appendFileSync(join(out, 'meters.ndjson'), JSON.stringify(m) + '\n') }, process.env);
      const client = tallyCalls(new ChatClient(join(out, 'cache', 'qa'), undefined, undefined, { holdMayHaveBilled: true }), join(out, 'calls.ndjson'));
      const run = await judgeTasks(tasks, t => qMap.get(t.question_id)!, new RecordLog(join(out, 'judgments.ndjson'), 'judgment'), {
        client,
        around: (key, fn) => meter.around('judge', key, 'judge', fn),
        concurrency: lease.concurrency,
        stopFile: join(out, 'STOP'),
      });
      const committed = existsSync(ledgerPaths(lease.ledger).ledger) ? ledgerStatus({ ledgerPath: lease.ledger }).totals.committed_usd : 0;
      const stop = stopCode(run, committed, lease.capUsd);
      const receipt = {
        schema: 'gbrain-evals/bn10-agent-cross-grade/v1',
        keyless: !!keyless,
        attestation,
        window,
        reader,
        judge,
        counts: { tasks: tasks.length, judged: run.judged, remaining: run.remaining, request_errors: run.request_errors },
        stop,
        spend: existsSync(usageLog) ? usageSplit(usageLog) : null,
        ledger_committed_usd: committed,
      };
      writeFileSync(join(out, 'cross-grade-receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
      console.log(JSON.stringify(receipt, null, 2));
      process.exitCode = exitFor(stop, run.remaining);
    } finally {
      proxy.stop();
      l.close();
    }
    return;
  }

  if (cmd === 'items') {
    const armSpecs = parseNamed(argv, '--arm');
    const extraSpecs = parseNamed(argv, '--extra');
    if (!armSpecs.length) throw new Error('items needs --arm <arm>=<cellOutDir>...');
    if (existsSync(join(out, 'items.json'))) throw new Error(`${out}/items.json exists: draw into a fresh --out`);
    const perJudge = Number(flag(argv, '--per-judge') ?? DEFAULT_PER_JUDGE);
    const eoPerJudge = Number(flag(argv, '--eo-per-judge') ?? DEFAULT_PER_JUDGE);
    const allowKeyless = argv.includes('--allow-keyless');
    const qMap = loadBeam1mDevQuestionMap();
    const { rubric, eo, judge_call_health } = await buildCensus(armSpecs, extraSpecs, qMap, allowKeyless);
    const rubricDrawn = Object.fromEntries(JUDGES.map(j => [j, drawStratified(rubric, j, RUBRIC_LABELS, perJudge, SEED, CLASS_FLOOR)])) as Record<AgentJudge, RubricUnit[]>;
    const eoDrawn = Object.fromEntries(JUDGES.map(j => [j, drawStratified(eo, j, EVENT_ORDERING_EQUIVALENCE_LABELS, eoPerJudge, SEED + 50, 10)])) as Record<AgentJudge, EoUnit[]>;
    const manifest: ItemsManifest = {
      schema: 'gbrain-evals/bn10-agent-r138-items/v1',
      preregistration: AGENT_PREREGISTRATION,
      allow_keyless: allowKeyless,
      seed: SEED,
      per_judge: perJudge,
      eo_per_judge: eoPerJudge,
      rubric_census: Object.fromEntries(JUDGES.map(j => [j, rubric.filter(u => u.judge === j).length])) as Record<AgentJudge, number>,
      eo_census: Object.fromEntries(JUDGES.map(j => [j, eo.filter(u => u.judge === j).length])) as Record<AgentJudge, number>,
      judge_call_health,
      census_sha256: sha(JSON.stringify({ rubric, eo })),
      rubric_drawn: rubricDrawn,
      eo_drawn: eoDrawn,
    };
    writeFileSync(join(out, 'items.json'), JSON.stringify(manifest, null, 1) + '\n');
    mkdirSync(join(out, 'blind'), { recursive: true });
    // Export blind chunk files for 4th family (xai:grok-4.7) with zero judge/arm/model metadata
    const allExternalUnits: PanelUnit[] = [];
    const seen = new Set<string>();
    for (const j of JUDGES) {
      for (const u of [...rubricDrawn[j], ...eoDrawn[j]]) {
        if (!seen.has(u.id)) { seen.add(u.id); allExternalUnits.push(u); }
      }
    }
    const rand = seededRandom(SEED + 200);
    const shuffled = allExternalUnits.map(u => ({ u, key: rand() })).sort((a, b) => a.key - b.key).map(x => x.u);
    const chunkList: Array<{ file: string; items: number; sha256: string }> = [];
    for (let i = 0; i < shuffled.length; i += CHUNK_SIZE) {
      const slice = shuffled.slice(i, i + CHUNK_SIZE);
      const name = `chunk-${String(chunkList.length + 1).padStart(2, '0')}`;
      const body = jsonl(slice.map(u => ({ id: u.id, prompt: panelPrompt(taskFor(u), u.item) })));
      writeFileSync(join(out, 'blind', `${name}.jsonl`), body);
      chunkList.push({ file: `blind/${name}.jsonl`, items: slice.length, sha256: sha(body) });
    }
    writeFileSync(join(out, 'chunks.json'), JSON.stringify({ voter: FOURTH.model, chunks: chunkList }, null, 2) + '\n');
    console.log(JSON.stringify({
      rubric_census: manifest.rubric_census,
      rubric_drawn: Object.fromEntries(JUDGES.map(j => [j, Object.fromEntries(RUBRIC_LABELS.map(l => [l, rubricDrawn[j].filter(u => u.verdict === l).length]))])),
      eo_census: manifest.eo_census,
      eo_drawn: Object.fromEntries(JUDGES.map(j => [j, Object.fromEntries(EVENT_ORDERING_EQUIVALENCE_LABELS.map(l => [l, eoDrawn[j].filter(u => u.verdict === l).length]))])),
      chunks: chunkList,
    }, null, 2));
    return;
  }

  const manifest = JSON.parse(readFileSync(join(out, 'items.json'), 'utf8')) as ItemsManifest;
  const allUnitsMap = new Map<string, PanelUnit>();
  for (const j of JUDGES) for (const u of [...manifest.rubric_drawn[j], ...manifest.eo_drawn[j]]) allUnitsMap.set(u.id, u);
  const sourceFingerprint = sha(readFileSync(join(out, 'items.json')));
  const suffix = argv.includes('--keyless') ? '.keyless' : '';

  if (cmd === 'import') {
    const file = flag(argv, '--file');
    if (!file) throw new Error('import needs --file <replies.jsonl>');
    const extPath = join(out, `external-votes${suffix}.jsonl`);
    const seen = new Set(readJsonl<{ id: string }>(extPath).map(v => v.id));
    const rows: Array<{ id: string } & Vote> = [];
    const problems: string[] = [];
    for (const line of readFileSync(resolve(file), 'utf8').split('\n').filter(l => l.trim())) {
      const { id, vote } = parseExternalLine(line, allUnitsMap);
      if (id === null || !allUnitsMap.has(id)) { problems.push(`unknown id ${id}`); continue; }
      if (seen.has(id)) { problems.push(`${id} already has a vote`); continue; }
      seen.add(id);
      rows.push({ id, ...vote });
    }
    if (rows.length) appendFileSync(extPath, jsonl(rows));
    console.log(JSON.stringify({ imported: rows.length, failed: rows.filter(r => r.label === null).length, problems }, null, 2));
    if (problems.length) process.exitCode = 3;
    return;
  }

  const allLabels = [...RUBRIC_LABELS, ...EVENT_ORDERING_EQUIVALENCE_LABELS];

  if (cmd === 'label') {
    await labelRun(argv, out, {
      what: 'bn10-agent R138 judge-check label',
      runner: 'bn10-agent-r138-label',
      preregistration: AGENT_PREREGISTRATION,
      root: ROOT,
      labels: allLabels,
      sourceFingerprint,
      voters: LEDGER_PANEL,
    }, async r => {
      const votes: Record<string, Vote[]> = {};
      await Promise.all(LEDGER_PANEL.map(async (member, v) => {
        const mineMap = new Map<string, PanelUnit>();
        for (const j of JUDGES) {
          if (!votersFor(j).ledger.some(m => m.model === member.model)) continue;
          for (const u of [...manifest.rubric_drawn[j], ...manifest.eo_drawn[j]]) mineMap.set(u.id, u);
        }
        const mine = [...mineMap.values()];
        const rand = seededRandom(SEED + 1000 + v);
        const ordered = mine.map(u => ({ u, key: rand() })).sort((a, b) => a.key - b.key).map(x => x.u);
        for (const u of ordered) {
          let vote: Vote;
          try {
            const text = await r.voter(member, panelPrompt(taskFor(u), u.item), u.item);
            const label = parsePanelReply(text, taskFor(u).labels);
            vote = { model: member.model, label, error: label === null ? BROKEN : null };
          } catch (e) {
            vote = { model: member.model, label: null, error: e instanceof Error ? e.message : String(e) };
          }
          (votes[u.id] ??= []).push(vote);
        }
      }));
      if (r.exhausted()) { console.error(`paused at ledger cap (${r.ledgerPath})`); process.exitCode = 8; return; }
      const status = ledgerStatus({ ledgerPath: r.ledgerPath, runId: r.runId });
      writeFileSync(join(out, `ledger-votes${r.suffix}.json`), JSON.stringify({
        attestation: r.attestation,
        window: r.window && { unit: r.window.unit, cap_usd: r.window.cap_usd },
        keyless: r.upstream !== null,
        votes_sent_this_run: r.sent(),
        ledger: { run_id: r.runId, run_committed_usd: status.run?.committed_usd ?? null, total_committed_usd: status.totals.committed_usd },
        votes,
      }, null, 1) + '\n');
      console.log(JSON.stringify({ voted_items: Object.keys(votes).length, votes_sent: r.sent(), run_committed_usd: status.run?.committed_usd ?? null, total_committed_usd: status.totals.committed_usd }, null, 2));
    });
    return;
  }

  if (cmd === 'reask') {
    await labelRun(argv, out, {
      what: 'bn10-agent R138 judge-check reask',
      runner: 'bn10-agent-r138-reask',
      preregistration: AGENT_PREREGISTRATION,
      root: ROOT,
      labels: allLabels,
      sourceFingerprint,
      voters: LEDGER_PANEL,
      retries: 0,
    }, async r => {
      const ledger = JSON.parse(readFileSync(join(out, `ledger-votes${r.suffix}.json`), 'utf8')) as { votes: Record<string, Vote[]> };
      const rows: Array<{ id: string; model: string; label: string | null; error: string | null }> = [];
      for (const [id, vs] of Object.entries(ledger.votes)) {
        const u = allUnitsMap.get(id);
        if (!u) continue;
        for (const v of vs) {
          if (v.error !== BROKEN) continue;
          const member = LEDGER_PANEL.find(m => m.model === v.model);
          if (!member) continue;
          let text: string | null = null;
          let error: string | null = null;
          try { text = await r.voter(member, reaskPromptFor(u), u.item); } catch (e) { error = e instanceof Error ? e.message : String(e); }
          const label = text === null ? null : parsePanelReply(text, taskFor(u).labels);
          rows.push({ id, model: v.model, label, error: label === null ? (error ?? BROKEN) : null });
        }
      }
      if (r.exhausted()) { console.error(`paused at ledger cap (${r.ledgerPath})`); process.exitCode = 8; return; }
      const status = ledgerStatus({ ledgerPath: r.ledgerPath, runId: r.runId });
      writeFileSync(join(out, `reask${r.suffix}.json`), JSON.stringify({ line: REASK_LINE, votes_sent: r.sent(), run_committed_usd: status.run?.committed_usd ?? null, rows }, null, 2) + '\n');
      console.log(JSON.stringify({ reasked: rows.length, fixed: rows.filter(x => x.label !== null).length, run_committed_usd: status.run?.committed_usd ?? null }, null, 2));
    });
    return;
  }

  // report
  const ledger = JSON.parse(readFileSync(join(out, `ledger-votes${suffix}.json`), 'utf8')) as { keyless: boolean; votes: Record<string, Vote[]>; ledger?: Record<string, unknown> };
  const reaskPath = join(out, `reask${suffix}.json`);
  const reasks = existsSync(reaskPath) ? (JSON.parse(readFileSync(reaskPath, 'utf8')) as { rows: Array<{ id: string; model: string; label: string | null; error: string | null }> }).rows : [];
  const reaskMap = new Map(reasks.map(x => [`${x.id}|${x.model}`, x]));
  const merged = new Map<string, Vote[]>();
  for (const [id, vs] of Object.entries(ledger.votes)) {
    merged.set(id, vs.map(v => {
      const fixed = v.error === BROKEN ? reaskMap.get(`${id}|${v.model}`) : undefined;
      return fixed ? { model: v.model, label: fixed.label, error: fixed.error } : v;
    }));
  }
  for (const ev of readJsonl<{ id: string } & Vote>(join(out, `external-votes${suffix}.jsonl`))) {
    const arr = merged.get(ev.id) ?? [];
    arr.push({ model: ev.model, label: ev.label, error: ev.error });
    merged.set(ev.id, arr);
  }

  const requiredArmsArg = flag(argv, '--require-arms');
  const explicitRequiredArms = requiredArmsArg ? requiredArmsArg.split(',').map(s => s.trim()).filter(Boolean) : null;
  const judgeReports = JUDGES.map(judge => {
    const seated = votersFor(judge).all;
    const rubricUnits = manifest.rubric_drawn[judge];
    const rubricLabels: PanelLabel[] = rubricUnits.map(u => {
      const vs = seated.map(m => merged.get(u.id)?.find(v => v.model === m.model) ?? { model: m.model, label: null, error: 'missing vote' });
      return { id: u.id, votes: vs, label: majority(vs, seated) };
    });
    const rubricVerdicts = new Map(rubricUnits.map(u => [u.id, u.verdict]));
    const rubricCheck = panelJudgeCheck({
      judge,
      exclude: 'family',
      panelOptions: { minFamilies: 3 },
      voters: seated,
      labels: rubricLabels,
      verdicts: rubricVerdicts,
      classes: RUBRIC_LABELS,
      minPerClass: MIN_PER_CLASS,
    });
    const labelsById = new Map(rubricLabels.map(l => [l.id, l]));
    const perArm = buildPerArmStats(rubricUnits, labelsById);
    const callHealth = manifest.judge_call_health?.[judge];
    const extraFailures = checkJudgeHealthAndRequiredArms(perArm, callHealth, explicitRequiredArms ?? DEFAULT_REQUIRED_ARMS_BY_JUDGE[judge]);

    const eoUnits = manifest.eo_drawn[judge];
    const eoLabels: PanelLabel[] = eoUnits.map(u => {
      const vs = seated.map(m => merged.get(u.id)?.find(v => v.model === m.model) ?? { model: m.model, label: null, error: 'missing vote' });
      return { id: u.id, votes: vs, label: majority(vs, seated) };
    });
    const eoVerdicts = new Map(eoUnits.map(u => [u.id, u.verdict]));
    const eoCheck = checkEventOrderingEquivalence({
      judge,
      voters: seated,
      labels: eoLabels,
      verdicts: eoVerdicts,
    });

    return {
      judge,
      read_per_arm: true,
      rubric: rubricCheck,
      per_arm: perArm,
      ...(callHealth ? { judge_call_health: callHealth } : {}),
      ...(extraFailures.length ? { gate_failures: extraFailures } : {}),
      event_ordering: eoCheck,
      passes: rubricCheck.passes && eoCheck.passes && extraFailures.length === 0,
    };
  });

  const passes = !ledger.keyless && manifest.allow_keyless !== true && judgeReports.every(r => r.passes);
  const report = {
    schema: 'gbrain-evals/bn10-agent-r138-judge-check/v1',
    preregistration: AGENT_PREREGISTRATION,
    keyless: ledger.keyless,
    disclosure: PANEL_DISCLOSURE,
    fourth_family: { model: FOURTH.model, route: 'blind Capy subagents labelling blind/chunk-*.jsonl' },
    ledger: ledger.ledger ?? null,
    judges: judgeReports,
    passes,
  };
  writeFileSync(join(out, `judge-check${suffix}.json`), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({
    passes,
    disclosure: PANEL_DISCLOSURE,
    judges: judgeReports.map(j => ({
      judge: j.judge,
      rubric_pass: j.rubric.passes,
      rubric_kappa: j.rubric.kappa.kappa,
      rubric_counted: j.rubric.counted,
      rubric_drop_rate: j.rubric.drop_rate,
      rubric_failures: j.rubric.failures,
      eo_pass: j.event_ordering.passes,
      eo_kappa: j.event_ordering.kappa.kappa,
      eo_counted: j.event_ordering.counted,
      eo_drop_rate: j.event_ordering.drop_rate,
      eo_sample_limited: j.event_ordering.sample_limited,
      eo_failures: j.event_ordering.failures,
    })),
  }, null, 2));
  if (!passes) process.exitCode = 7;
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch(e => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(2);
  });
}
