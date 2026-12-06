/**
 * R138 blind 3-family model-panel calibration for BG1-C2's two gating judges:
 *   - openai:gpt-6.2-astra (grading claude-opus-5-5, particle-1, and gemini-4-neon answers; excludes OpenAI + Google)
 *   - anthropic:claude-opus-5-5 (grading gpt-6.2-sol answers; excludes Anthropic + OpenAI)
 *
 *   bun eval/runner/bg1/panel-check.ts items --receipts <out dir>... --judge <provider:model> --out <dir>
 *       [--benchmark bg1-dev|bg1c2] [--readers <csv>] [--total <n>] [--seed <n>]
 *       [--exclude-family <csv>] [--min-families <n>] [--preregistration <path>]
 *   bun eval/runner/bg1/panel-check.ts label --receipts <out dir>... --judge <provider:model> --out <dir>
 *       --budget-ledger <file> --budget-usd <n>
 *       (--paid-window <unit> --window-cap-usd <n> | --keyless-upstream <loopback url>)
 *       [--benchmark bg1-dev|bg1c2] [--readers <csv>] [--total <n>] [--seed <n>]
 *       [--exclude-family <csv>] [--min-families <n>] [--preregistration <path>]
 *       [--external-votes <jsonl>] [--pilot <n>]
 *
 * Each voter sees only the question, reference answer (gold value, accepted forms, wrong/stale values, ordered rule),
 * and the candidate response — never the system/arm, answering model, or judge verdict (R78/R131/R138).
 * API-routed voters (Google, OpenAI, Anthropic) run through stats/panel-run.ts (paid window, budget ledger, lock,
 * vote log). Non-API backup voters seated to satisfy --min-families 3 (e.g. xai:grok-4.7, deepseek:deepseek-v4-pro)
 * are supplied via --external-votes (strict JSONL pinned to each item's prompt_sha256 and source_fingerprint).
 */
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { ledgerStatus } from '../budget-ledger.ts';
import { loadCorpus, type MemoryQuestion } from '../memory-qa/corpus.ts';
import { BG1_ORDERED_RULE, BG1_UNORDERED_RULE, instrumentFor } from '../memory-qa/instruments.ts';
import { readRecords, type AnswerRecord, type JudgmentRecord } from '../memory-qa/records.ts';
import { loadManifest } from '../prereg.ts';
import { OPUS } from '../q1/cells/bg1.ts';
import { BG1C2_ALL_READERS, BG1C2_PREREGISTRATION } from '../q1/cells/bg1c2.ts';
import { bg1c2JudgeOf } from '../q1/cells/definitions.ts';
import { REREAD_RECEIPT_SCHEMA } from '../q1/reread-cell.ts';
import { cohenKappa } from '../stats/agreement.ts';
import { seededRandom } from '../stats/paired.ts';
import {
  CANT_TELL, familyOf, labelWithPanel, majority, PANEL_DISCLOSURE, PANEL_MAX_FAILED_SHARE, panelFor, panelJudgeCheck,
  panelPrompt, parsePanelReply, type PanelForOptions, type PanelItem, type PanelLabel, type PanelMember, type PanelTask, type Voter,
} from '../stats/panel.ts';
import { flag, labelRun, pilotItems } from '../stats/panel-run.ts';
import {
  CONFIRM2_GATING_JUDGES, CONFIRM2_PANEL_EXCLUDE_FAMILIES, CONFIRM2_PANEL_MIN_DRAWN,
  CONFIRM2_PANEL_SCHEMA, CONFIRM2_SYSTEM_ARMS,
} from './confirm.ts';
import { BG1_PRIMARY, BG1_SECONDARY, type Bg1Stratum } from './types.ts';

export const SCHEMA = CONFIRM2_PANEL_SCHEMA;
export const DEFAULT_PREREGISTRATION = BG1C2_PREREGISTRATION;
export const DEFAULT_TOTAL = CONFIRM2_PANEL_MIN_DRAWN;
export const DEFAULT_SEED = 20261206;
export const DEFAULT_MIN_FAMILIES = 3;
export const MIN_PER_CLASS = 1;
const ROOT = resolve(import.meta.dir, '../../..');
const API_FAMILIES = new Set(['google', 'openai', 'anthropic']);
const KNOWN_FAMILIES = new Set(['google', 'openai', 'anthropic', 'xai', 'deepseek', 'meta', 'particle']);
const PRIMARY_STRATA = new Set<string>(BG1_PRIMARY);
const SECONDARY_STRATA = new Set<string>(BG1_SECONDARY);
const SHA256_HEX = /^[0-9a-f]{64}$/;

export const BG1_PANEL_TASK: PanelTask = {
  instructions: [
    'Decide whether a candidate answer to a question about a long chat history where facts change over time is correct against the reference answer.',
    'The answer is correct when it gives the correct answer as its answer, in an accepted form or a clear paraphrase.',
    'It is not_correct when it gives a wrong/stale value or any other value as its answer, hedges between the correct value and a wrong one without choosing, or does not answer.',
    'When the reference answer specifies an ordered sequence rule, the candidate must include every required item in that order.',
    'Ignore formatting, markdown, extra explanation, or citation style; judge only the stated factual answer.',
    'Reply cant_tell only if the question or reference answer is too ambiguous to judge.',
  ].join(' '),
  labels: ['correct', 'not_correct'],
};

export function bg1PanelReference(q: MemoryQuestion): string {
  const f = q.bg1;
  if (!f) throw new Error(`question ${q.id} has no BG1 fields`);
  const list = (xs: readonly string[]) => (xs.length ? xs.map(x => JSON.stringify(x)).join(f.ordered ? ' then ' : ', ') : '(none)');
  return [
    `Correct answer: ${q.answer ?? ''}`,
    `Accepted forms of the correct value: ${list(f.gold_values)}`,
    `Wrong values (earlier, corrected, withdrawn, unsigned or not yet in effect): ${f.stale_values.length ? f.stale_values.map(x => JSON.stringify(x)).join(', ') : '(none)'}`,
    f.ordered ? BG1_ORDERED_RULE : BG1_UNORDERED_RULE,
  ].join('\n');
}

export function validateJudge(judge: string): string {
  if (!CONFIRM2_GATING_JUDGES.includes(judge)) {
    throw new Error(`--judge must be one of ${CONFIRM2_GATING_JUDGES.join(', ')}, got ${judge}`);
  }
  return judge;
}

export function defaultReadersForJudge(judge: string): string[] {
  return BG1C2_ALL_READERS.filter(r => bg1c2JudgeOf(r) === judge);
}

export function requiredExcludeFamiliesForJudge(judge: string): readonly string[] {
  return CONFIRM2_PANEL_EXCLUDE_FAMILIES[validateJudge(judge)] ?? [];
}

export function validateExcludeFamilies(families: readonly string[]): string[] {
  for (const f of families) {
    if (!KNOWN_FAMILIES.has(f)) {
      const hint = f === 'gemini' ? ' (use "google")' : '';
      throw new Error(`--exclude-family contains unknown provider family ${JSON.stringify(f)}${hint}; expected one of ${[...KNOWN_FAMILIES].join(', ')}`);
    }
  }
  return [...families];
}

function realResolve(target: string): string {
  const abs = resolve(target);
  const parts: string[] = [];
  let cur = abs;
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    parts.unshift(cur.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
    cur = parent;
  }
  const base = existsSync(cur) ? realpathSync(cur) : cur;
  return parts.length ? join(base, ...parts) : base;
}

/** Sealed benchmark data (items.local.json, prompts.local.jsonl) must never be written inside the git checkout. */
export function assertSealedOutSafe(out: string, benchmark: string, root = ROOT): void {
  if (benchmark === 'bg1-dev') return;
  const realOut = realResolve(out);
  const realRoot = realResolve(root);
  if (realOut === realRoot || realOut.startsWith(realRoot + sep)) {
    throw new Error(`--out (${out}) must be outside the repository checkout when reading sealed ${benchmark} receipts so sealed questions and answers can never be staged in git`);
  }
}

/** Extract the system kind string from either real receipt.system ({ kind, configuration }) or a plain string. */
export function receiptSystemKind(receipt: Record<string, unknown>): string {
  const pick = (v: unknown): string | null => {
    if (typeof v === 'string' && v.length > 0) return v;
    if (v && typeof v === 'object' && typeof (v as { kind?: unknown }).kind === 'string' && (v as { kind: string }).kind.length > 0) {
      return (v as { kind: string }).kind;
    }
    return null;
  };
  return pick(receipt.system)
    ?? pick((receipt.source as Record<string, unknown> | undefined)?.system)
    ?? (typeof receipt.cell_id === 'string' && receipt.cell_id.length > 0 ? receipt.cell_id : 'unknown');
}

export interface Bg1Candidate {
  id: string;
  question_id: string;
  conversation: string;
  stratum: string;
  arm: string;
  reader: string;
  answer_id: string;
  answer_text: string;
  judge: string;
  judge_label: 'correct' | 'not_correct';
}

export interface Bg1Drawn {
  items: PanelItem[];
  verdicts: Array<{ id: string; label: 'correct' | 'not_correct'; arm: string; reader: string; stratum: string; conversation: string; question_id: string }>;
  eligible: number;
  by_arm: Record<string, number>;
  by_reader: Record<string, number>;
  by_stratum: Record<string, number>;
}

function collectCellDirs(receiptDirs: readonly string[]): Array<{ dir: string; receipt: Record<string, any> }> {
  const out: Array<{ dir: string; receipt: Record<string, any> }> = [];
  for (const root of receiptDirs) {
    const cellsDir = join(root, 'cells');
    if (!existsSync(cellsDir)) throw new Error(`${root} has no cells/ directory`);
    for (const d of readdirSync(cellsDir).sort()) {
      const dir = join(cellsDir, d);
      const rPath = join(dir, 'receipt.json');
      if (existsSync(rPath)) out.push({ dir, receipt: JSON.parse(readFileSync(rPath, 'utf8')) });
    }
  }
  return out;
}

export function fingerprintReceiptDirs(receiptDirs: readonly string[]): string {
  const cells = collectCellDirs(receiptDirs).sort((a, b) => (a.dir < b.dir ? -1 : 1));
  const h = createHash('sha256');
  for (const c of cells) {
    for (const name of ['receipt.json', 'answers.ndjson', 'judgments.ndjson']) {
      const p = join(c.dir, name);
      if (!existsSync(p)) continue;
      h.update(`${relative(resolve(c.dir, '../..'), p)}\0`).update(readFileSync(p)).update('\0');
    }
  }
  return h.digest('hex');
}

/**
 * On paid panel runs (upstream === null), verify every contributing source cell receipt is a valid paid BG1/BG1-C2
 * receipt under the pinned bg1 instrument and matching benchmark (never keyless rehearsal or dev/smoke on sealed bg1c2).
 */
export function verifyPaidSourceReceipts(
  receiptDirs: readonly string[],
  judge: string,
  readers: readonly string[],
  benchmark: string,
): void {
  const readerSet = new Set(readers);
  const expectedInst = instrumentFor(benchmark === 'bg1-dev' ? 'bg1-dev' : 'bg1');
  let checked = 0;
  for (const { dir, receipt } of collectCellDirs(receiptDirs)) {
    const answers = readRecords(join(dir, 'answers.ndjson'), 'answer')
      .filter((a: AnswerRecord) => a.replicate === 0 && readerSet.has(a.reader) && a.outcome === 'scored');
    if (answers.length === 0) continue;
    const judgments = readRecords(join(dir, 'judgments.ndjson'), 'judgment')
      .filter((j: JudgmentRecord) => j.judge_replicate === 0 && j.view === 'gating' && j.judge === judge && typeof j.score === 'number');
    const judgedIds = new Set(judgments.map(j => j.answer_id));
    const contributing = answers.filter(a => judgedIds.has(a.answer_id));
    if (contributing.length === 0) continue;
    checked++;
    if (receipt.run_status === 'invalid') {
      throw new Error(`paid panel check refuses invalid source receipt ${dir}`);
    }
    const isReread = receipt.schema === REREAD_RECEIPT_SCHEMA || 'keyless' in receipt;
    const paid = isReread ? receipt.keyless === false : receipt.upstream?.keyless === false;
    if (!paid) {
      throw new Error(`paid panel check refuses keyless or unverified source receipt ${dir}; only paid receipts may be calibrated`);
    }
    if (receipt.benchmark !== benchmark) {
      throw new Error(`paid panel check for benchmark ${benchmark} refuses source receipt ${dir} (benchmark=${String(receipt.benchmark ?? 'none')})`);
    }
    if (receipt.instrument?.id !== expectedInst.id) {
      throw new Error(`paid panel check requires ${expectedInst.id} instrument on ${dir}, got ${String(receipt.instrument?.id ?? 'none')}`);
    }
    if (receipt.instrument?.sha256 !== undefined && receipt.instrument.sha256 !== expectedInst.sha256) {
      throw new Error(`paid panel check found instrument sha256 mismatch on ${dir}`);
    }
    if (benchmark === 'bg1c2') {
      if (receipt.block && receipt.block !== 'BG1C2') {
        throw new Error(`paid panel check for sealed bg1c2 refuses source receipt ${dir} from block ${String(receipt.block)}`);
      }
      if (contributing.some(a => a.conversation.startsWith('bg1-dev-'))) {
        throw new Error(`paid panel check for sealed bg1c2 refuses dev-world answers in ${dir}`);
      }
    }
  }
  if (checked === 0) {
    throw new Error(`paid panel check found no eligible source cell receipts for ${judge}`);
  }
}

/**
 * Draws a deterministic stratified sample of scored answers graded by `judge` across arms, readers, and strata.
 * Excludes any answer whose reader shares the judge's provider family (GST-767) and deduplicates by answer_id.
 */
export function drawBg1Items(opts: {
  receiptDirs: readonly string[];
  judge: string;
  readers?: readonly string[];
  questions: readonly MemoryQuestion[];
  total?: number;
  seed?: number;
  allowSmallTotal?: boolean;
}): Bg1Drawn {
  const judge = validateJudge(opts.judge);
  const judgeFamily = familyOf(judge);
  const readers = new Set(opts.readers?.length ? opts.readers : defaultReadersForJudge(judge));
  for (const r of readers) {
    if (familyOf(r) === judgeFamily) throw new Error(`reader ${r} shares judge ${judge}'s family (${judgeFamily})`);
  }
  const total = opts.total ?? DEFAULT_TOTAL;
  if (!Number.isInteger(total) || total < 1) throw new Error(`--total must be a positive integer, got ${total}`);
  if (!opts.allowSmallTotal && total < CONFIRM2_PANEL_MIN_DRAWN) {
    throw new Error(`--total must be at least ${CONFIRM2_PANEL_MIN_DRAWN} under BG1-C2 preregistration, got ${total}`);
  }
  const seed = opts.seed ?? DEFAULT_SEED;
  const qById = new Map(opts.questions.map(q => [q.id, q]));
  const cells = collectCellDirs(opts.receiptDirs);
  const seen = new Set<string>();
  const pool: Bg1Candidate[] = [];
  for (const { dir, receipt } of cells) {
    const arm = receiptSystemKind(receipt);
    const answers = readRecords(join(dir, 'answers.ndjson'), 'answer').filter((a: AnswerRecord) => a.replicate === 0 && readers.has(a.reader) && a.outcome === 'scored');
    const judgments = readRecords(join(dir, 'judgments.ndjson'), 'judgment').filter((j: JudgmentRecord) => j.judge_replicate === 0 && j.view === 'gating' && j.judge === judge && typeof j.score === 'number');
    const byAnswer = new Map(judgments.map(j => [j.answer_id, j]));
    for (const a of answers) {
      if (seen.has(a.answer_id)) continue;
      const j = byAnswer.get(a.answer_id);
      const q = qById.get(a.question_id);
      if (!j || !q?.bg1) continue;
      seen.add(a.answer_id);
      const id = createHash('sha256').update(`${arm}|${a.reader}|${a.question_id}|${a.answer_id}`).digest('hex').slice(0, 16);
      pool.push({
        id, question_id: a.question_id, conversation: a.conversation, stratum: q.bg1.stratum,
        arm, reader: a.reader, answer_id: a.answer_id, answer_text: a.text || '(empty)',
        judge, judge_label: j.score! >= 0.5 ? 'correct' : 'not_correct',
      });
    }
  }
  if (pool.length < total) {
    throw new Error(`only ${pool.length} eligible scored answers graded by ${judge} for readers [${[...readers].join(', ')}]; requested ${total}`);
  }
  // Two-level balanced stratification: rotate across (arm, reader) pairs first so every arm and every (arm, reader)
  // cell gets an equal share (never skewed by alphabetical bucket count > total), and within each pair rotate across
  // seeded-shuffled (stratum, judge_label) sub-buckets.
  const rng = seededRandom(seed);
  const shuffle = <T>(xs: T[]) => {
    for (let i = xs.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [xs[i], xs[j]] = [xs[j]!, xs[i]!]; }
    return xs;
  };
  const byPair = new Map<string, Map<string, Bg1Candidate[]>>();
  for (const c of pool.sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const pairKey = `${c.arm}|${c.reader}`;
    let sub = byPair.get(pairKey);
    if (!sub) { sub = new Map(); byPair.set(pairKey, sub); }
    const subKey = `${c.stratum}|${c.judge_label}`;
    (sub.get(subKey) ?? (sub.set(subKey, []), sub.get(subKey)!)).push(c);
  }
  // Interleave pairs by reader round-robin across arms so partial passes always balance arms AND readers evenly.
  const sortedArms = [...new Set(pool.map(c => c.arm))].sort();
  const sortedReaders = [...new Set(pool.map(c => c.reader))].sort();
  const pairOrder: string[] = [];
  for (let d = 0; d < sortedArms.length; d++) {
    for (let r = 0; r < sortedReaders.length; r++) {
      const key = `${sortedArms[(r + d) % sortedArms.length]}|${sortedReaders[r]}`;
      if (byPair.has(key)) pairOrder.push(key);
    }
  }
  const pairQueues = new Map<string, { keys: string[]; cursor: number; sub: Map<string, Bg1Candidate[]> }>();
  for (const pk of pairOrder) {
    const sub = byPair.get(pk)!;
    const keys = shuffle([...sub.keys()].sort());
    for (const sk of keys) shuffle(sub.get(sk)!);
    pairQueues.set(pk, { keys, cursor: 0, sub });
  }
  const picked: Bg1Candidate[] = [];
  while (picked.length < total) {
    let advanced = false;
    for (const pk of pairOrder) {
      if (picked.length >= total) break;
      const qState = pairQueues.get(pk)!;
      for (let tries = 0; tries < qState.keys.length; tries++) {
        const sk = qState.keys[(qState.cursor + tries) % qState.keys.length]!;
        const xs = qState.sub.get(sk)!;
        if (xs.length > 0) {
          picked.push(xs.shift()!);
          qState.cursor = (qState.cursor + tries + 1) % qState.keys.length;
          advanced = true;
          break;
        }
      }
    }
    if (!advanced) break;
  }
  const by_arm: Record<string, number> = {};
  const by_reader: Record<string, number> = {};
  const by_arm_reader: Record<string, number> = {};
  const by_stratum: Record<string, number> = {};
  const items: PanelItem[] = [];
  const verdicts: Bg1Drawn['verdicts'] = [];
  for (const c of picked) {
    const q = qById.get(c.question_id)!;
    items.push({ id: c.id, question: q.question, reference: bg1PanelReference(q), answer: c.answer_text });
    verdicts.push({ id: c.id, label: c.judge_label, arm: c.arm, reader: c.reader, stratum: c.stratum, conversation: c.conversation, question_id: c.question_id });
    by_arm[c.arm] = (by_arm[c.arm] ?? 0) + 1;
    by_reader[c.reader] = (by_reader[c.reader] ?? 0) + 1;
    by_arm_reader[`${c.arm}|${c.reader}`] = (by_arm_reader[`${c.arm}|${c.reader}`] ?? 0) + 1;
    by_stratum[c.stratum] = (by_stratum[c.stratum] ?? 0) + 1;
  }
  const missingArms = CONFIRM2_SYSTEM_ARMS.filter(a => !(by_arm[a] > 0));
  if (missingArms.length > 0) {
    throw new Error(`panel draw for ${judge} must cover all three systems (${CONFIRM2_SYSTEM_ARMS.join(', ')}); missing ${missingArms.join(', ')}`);
  }
  const missingReaders = [...readers].filter(r => !(by_reader[r] > 0));
  if (missingReaders.length > 0) {
    throw new Error(`panel draw for ${judge} is missing reader(s): ${missingReaders.join(', ')}`);
  }
  const missingPairs = CONFIRM2_SYSTEM_ARMS.flatMap(a => [...readers].filter(r => !(by_arm_reader[`${a}|${r}`] > 0)).map(r => `${a}|${r}`));
  if (missingPairs.length > 0) {
    throw new Error(`panel draw for ${judge} is missing (arm, reader) pairing(s): ${missingPairs.join(', ')}`);
  }
  const hasPrimary = Object.keys(by_stratum).some(s => PRIMARY_STRATA.has(s));
  const hasSecondary = Object.keys(by_stratum).some(s => SECONDARY_STRATA.has(s));
  if (!hasPrimary || !hasSecondary) {
    throw new Error(`panel draw for ${judge} must cover both question classes (primary S1-S5 and secondary S6-S8); got strata [${Object.keys(by_stratum).sort().join(', ')}]`);
  }
  return { items, verdicts, eligible: pool.length, by_arm, by_reader, by_stratum };
}

/**
 * Preregistered sensitivity on claude-opus-5-5 rows inside openai:gpt-6.2-astra's panel: recompute the weighted
 * family majority label excluding anthropic:claude-opus-5-5's own vote (leaving Grok 4.7 + DeepSeek V4 Pro, weight 1.0 each).
 */
export function opusSelfVoteExcludedSensitivity(
  labels: readonly PanelLabel[],
  voters: readonly PanelMember[],
  verdictById: ReadonlyMap<string, { label: 'correct' | 'not_correct'; reader: string }>,
) {
  const active = voters.filter(v => v.model !== OPUS);
  const activeModels = new Set(active.map(v => v.model));
  const opusLabels = labels.filter(l => verdictById.get(l.id)?.reader === OPUS);
  const decided: Array<{ panel: string; judge: string }> = [];
  for (const l of opusLabels) {
    const label = majority(l.votes.filter(v => activeModels.has(v.model)), active);
    if (label !== CANT_TELL) decided.push({ panel: label, judge: verdictById.get(l.id)!.label });
  }
  const dropped = opusLabels.length - decided.length;
  const k = cohenKappa(decided.map(d => d.panel), decided.map(d => d.judge), { classes: BG1_PANEL_TASK.labels, minPerClass: 1 });
  const fp = decided.filter(d => d.panel === 'not_correct' && d.judge === 'correct').length;
  const fn = decided.filter(d => d.panel === 'correct' && d.judge === 'not_correct').length;
  const agree = decided.filter(d => d.panel === d.judge).length;
  return {
    excluded_voter: OPUS,
    active_voters: active.map(v => v.model),
    total: opusLabels.length,
    decided: decided.length,
    dropped,
    drop_rate: opusLabels.length ? Math.round((dropped / opusLabels.length) * 1e4) / 1e4 : null,
    agree,
    judge_false_pos: fp,
    judge_false_neg: fn,
    error_rate: decided.length ? Math.round(((fp + fn) / decided.length) * 1e4) / 1e4 : null,
    kappa: k.kappa,
    ci95: k.ci95,
    counts: k.counts,
    refusal: k.refusal,
  };
}

export function verifyRegisteredVoters(preregistration: string, voters: readonly PanelMember[], root = ROOT): void {
  const repoPath = (p: string) => relative(root, resolve(root, p));
  const target = repoPath(preregistration).replace(/-addenda\.md$/i, '.md');
  const entry = loadManifest(root).find(e => repoPath(e.preregistration) === target) as { id: string; models?: Array<{ model: string; role?: string }> } | undefined;
  if (!entry) throw new Error(`no preregistration registry entry found for ${target}`);
  const registered = new Set<string>();
  for (const m of entry.models ?? []) {
    registered.add(m.model);
    if (!m.model.includes(':')) {
      const fam = familyOf(m.model);
      registered.add(`${fam}:${m.model}`);
      if (fam === 'google') registered.add(`gemini:${m.model}`);
    }
  }
  const missing = voters.map(v => v.model).filter(m => !registered.has(m));
  if (missing.length > 0) {
    throw new Error(`panel seats voter(s) not listed in preregistration registry ${entry.id}: ${missing.join(', ')}; amend docs/benchmarks/preregistrations.d/ before running`);
  }
}

interface ExternalVoteEntry { prompt_sha256: string; source_fingerprint: string | null; text: string | null; error: string | null }
export interface LoadedExternalVotes {
  voter: Voter;
  sha256: string;
  models: string[];
  verifyCoverage: (items: readonly PanelItem[], sourceFingerprint: string, requireSourceFingerprint: boolean) => void;
}

export function loadExternalVoter(path: string, expectedModels: readonly string[]): LoadedExternalVotes {
  if (!existsSync(path)) throw new Error(`--external-votes file does not exist: ${path}`);
  const raw = readFileSync(path, 'utf8');
  const fileSha = createHash('sha256').update(raw).digest('hex');
  const allowed = new Set(expectedModels);
  const byModelItem = new Map<string, ExternalVoteEntry>();
  const lines = raw.split('\n').filter(l => l.trim());
  for (let i = 0; i < lines.length; i++) {
    let row: Record<string, unknown>;
    try { row = JSON.parse(lines[i]!) as Record<string, unknown>; } catch { throw new Error(`--external-votes line ${i + 1} is not valid JSON`); }
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error(`--external-votes line ${i + 1} must be a JSON object`);
    const id = typeof row.id === 'string' ? row.id : null;
    const model = typeof row.model === 'string' ? row.model : null;
    if (!id || !model) throw new Error(`--external-votes line ${i + 1} requires string id and model`);
    if (!allowed.has(model)) continue;
    const key = `${model}\0${id}`;
    if (byModelItem.has(key)) throw new Error(`--external-votes line ${i + 1} duplicates (${model}, ${id})`);
    const promptSha = typeof row.prompt_sha256 === 'string' ? row.prompt_sha256 : null;
    if (!promptSha || !SHA256_HEX.test(promptSha)) throw new Error(`--external-votes line ${i + 1} requires 64-hex prompt_sha256`);
    const sourceFp = typeof row.source_fingerprint === 'string' ? row.source_fingerprint : null;
    if (sourceFp !== null && !SHA256_HEX.test(sourceFp)) throw new Error(`--external-votes line ${i + 1} has invalid source_fingerprint`);
    const err = typeof row.error === 'string' && row.error.length > 0 ? row.error : null;
    const text = err !== null ? null
      : typeof row.text === 'string' ? row.text
        : (typeof row.label === 'string' && typeof row.reason === 'string' ? JSON.stringify({ label: row.label, reason: row.reason }) : '');
    byModelItem.set(key, { prompt_sha256: promptSha, source_fingerprint: sourceFp, text, error: err });
  }
  const verifyCoverage = (items: readonly PanelItem[], sourceFingerprint: string, requireSourceFingerprint: boolean): void => {
    for (const model of expectedModels) {
      let failed = 0;
      for (const item of items) {
        const entry = byModelItem.get(`${model}\0${item.id}`);
        if (!entry) throw new Error(`--external-votes is missing vote for ${model} on item ${item.id}`);
        const wantPromptSha = createHash('sha256').update(panelPrompt(BG1_PANEL_TASK, item)).digest('hex');
        if (entry.prompt_sha256 !== wantPromptSha) throw new Error(`--external-votes prompt_sha256 mismatch for ${model} on item ${item.id}`);
        if (requireSourceFingerprint && entry.source_fingerprint === null) throw new Error(`--external-votes line for ${model} on item ${item.id} must include source_fingerprint on paid runs`);
        if (entry.source_fingerprint !== null && entry.source_fingerprint !== sourceFingerprint) throw new Error(`--external-votes source_fingerprint mismatch for ${model} on item ${item.id}`);
        if (entry.error !== null) { failed++; continue; }
        if (parsePanelReply(entry.text ?? '', BG1_PANEL_TASK.labels) === null) throw new Error(`--external-votes reply for ${model} on item ${item.id} breaks the JSON panel contract`);
      }
      if (items.length > 0 && failed / items.length > PANEL_MAX_FAILED_SHARE) {
        throw new Error(`--external-votes for ${model} already has ${failed}/${items.length} failed votes (above ${PANEL_MAX_FAILED_SHARE * 100}% cap)`);
      }
    }
  };
  const voter: Voter = async (member, prompt, item) => {
    const entry = byModelItem.get(`${member.model}\0${item.id}`);
    if (!entry) throw new Error(`no external vote for ${member.model} on item ${item.id}`);
    const wantPromptSha = createHash('sha256').update(prompt).digest('hex');
    if (entry.prompt_sha256 !== wantPromptSha) throw new Error(`external vote prompt_sha256 mismatch for ${member.model} on item ${item.id}`);
    if (entry.error !== null) throw new Error(`external voter failed: ${entry.error}`);
    return entry.text ?? '';
  };
  return { voter, sha256: fileSha, models: [...expectedModels], verifyCoverage };
}

function usageByVoter(path: string): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  if (!existsSync(path)) return out;
  for (const line of readFileSync(path, 'utf8').split('\n').filter(Boolean)) {
    const v = JSON.parse(line) as { model: string; usage: Record<string, unknown> | null };
    const sum = (out[v.model] ??= { votes: 0 });
    sum.votes++;
    for (const [k, val] of Object.entries(v.usage ?? {})) if (typeof val === 'number') sum[k] = (sum[k] ?? 0) + val;
  }
  return out;
}

function flags(argv: string[], name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) if (argv[i] === name && argv[i + 1] !== undefined) out.push(argv[i + 1]!);
  return out;
}

const local = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });

export async function main(argv: string[], deps: { questions?: readonly MemoryQuestion[] } = {}) {
  const [cmd] = argv;
  const receiptDirs = flags(argv, '--receipts').map(d => resolve(d));
  const out = flag(argv, '--out');
  const judgeArg = flag(argv, '--judge');
  if ((cmd !== 'items' && cmd !== 'label') || receiptDirs.length === 0 || !out || !judgeArg) {
    throw new Error('usage: eval/runner/bg1/panel-check.ts (items|label) --receipts <out dir>... --judge <openai:gpt-6.2-astra|anthropic:claude-opus-5-5> --out <dir> [--benchmark bg1-dev|bg1c2] [--readers <csv>] [--total <n>] [--min-families 3] [--exclude-family <csv>] [--external-votes <jsonl>] [--preregistration <path>]');
  }
  const judge = validateJudge(judgeArg);
  const benchmark = flag(argv, '--benchmark') ?? 'bg1-dev';
  assertSealedOutSafe(out, benchmark);
  const rawReaders = flag(argv, '--readers');
  const readers = rawReaders ? rawReaders.split(',').map(s => s.trim()).filter(Boolean) : defaultReadersForJudge(judge);
  const total = flag(argv, '--total') !== undefined ? Number(flag(argv, '--total')) : DEFAULT_TOTAL;
  const seed = flag(argv, '--seed') !== undefined ? Number(flag(argv, '--seed')) : DEFAULT_SEED;
  const userExcluded = validateExcludeFamilies(flags(argv, '--exclude-family').flatMap(v => v.split(',')).map(s => s.trim().toLowerCase()).filter(Boolean));
  const excludeFamilies = [...new Set([...requiredExcludeFamiliesForJudge(judge), ...userExcluded])].sort();
  const minFamilies = flag(argv, '--min-families') !== undefined ? Number(flag(argv, '--min-families')) : DEFAULT_MIN_FAMILIES;
  if (!Number.isInteger(minFamilies) || minFamilies < 3) throw new Error(`--min-families must be an integer >= 3 under R138, got ${minFamilies}`);
  const panelOptions: PanelForOptions = { excludeFamilies, minFamilies };
  const voters = panelFor(judge, 'family', panelOptions);
  const apiVoters = voters.filter(m => API_FAMILIES.has(m.family));
  const externalVoters = voters.filter(m => !API_FAMILIES.has(m.family));
  const preregistration = flag(argv, '--preregistration') ?? DEFAULT_PREREGISTRATION;
  const questions = deps.questions ?? loadCorpus(benchmark).questions;
  const drawn = drawBg1Items({ receiptDirs, judge, readers, questions, total, seed });
  const sourceFingerprint = fingerprintReceiptDirs(receiptDirs);

  if (cmd === 'items') {
    verifyRegisteredVoters(preregistration, voters);
    mkdirSync(out, { recursive: true, mode: 0o700 });
    chmodSync(out, 0o700);
    local(join(out, 'items.local.json'), drawn.items);
    const promptsBody = drawn.items.map(item => {
      const prompt = panelPrompt(BG1_PANEL_TASK, item);
      const prompt_sha256 = createHash('sha256').update(prompt).digest('hex');
      return JSON.stringify({ id: item.id, source_fingerprint: sourceFingerprint, prompt_sha256, prompt });
    }).join('\n') + '\n';
    writeFileSync(join(out, 'prompts.local.jsonl'), promptsBody, { mode: 0o600 });
    console.log(JSON.stringify({
      schema: SCHEMA, preregistration, benchmark, judge, readers,
      voters: voters.map(m => m.model), api_voters: apiVoters.map(m => m.model), external_voters: externalVoters.map(m => m.model),
      exclude_families: excludeFamilies, min_families: minFamilies,
      seed, eligible: drawn.eligible, items: drawn.items.length, by_arm: drawn.by_arm, by_reader: drawn.by_reader, by_stratum: drawn.by_stratum,
      source_fingerprint: sourceFingerprint, prompts_sha256: createHash('sha256').update(promptsBody).digest('hex'),
    }));
    return;
  }

  mkdirSync(out, { recursive: true, mode: 0o700 });
  chmodSync(out, 0o700);
  const extVotesPath = flag(argv, '--external-votes');
  if (externalVoters.length > 0 && !extVotesPath) {
    throw new Error(`panel seats non-API backup voter(s) (${externalVoters.map(m => m.model).join(', ')}); pass --external-votes <jsonl> generated from items/prompts.local.jsonl`);
  }
  const extLoaded = externalVoters.length > 0 ? loadExternalVoter(extVotesPath!, externalVoters.map(m => m.model)) : null;
  const externalSet = new Set(externalVoters.map(m => m.model));
  const pilot = flag(argv, '--pilot');
  const items = pilot === undefined ? drawn.items : pilotItems(drawn.items, Number(pilot));

  await labelRun(argv, out, {
    what: 'BG1-C2 R138 panel-check label',
    runner: 'r138-bg1-panel',
    preregistration,
    root: ROOT,
    labels: BG1_PANEL_TASK.labels,
    sourceFingerprint,
    voters,
    externalVoters,
    verifySource: ({ upstream }) => {
      if (extLoaded) extLoaded.verifyCoverage(items, sourceFingerprint, upstream === null);
      if (upstream !== null) return;
      verifyPaidSourceReceipts(receiptDirs, judge, readers, benchmark);
      verifyRegisteredVoters(preregistration, voters);
    },
  }, async r => {
    local(join(out, `items${r.suffix}.local.json`), drawn.items);
    const combinedVoter: Voter = (member, prompt, item) => (externalSet.has(member.model) ? extLoaded!.voter(member, prompt, item) : r.voter(member, prompt, item));
    const panel = await labelWithPanel({ judge, task: BG1_PANEL_TASK, items, voter: combinedVoter, seed, panelOptions });
    if (r.exhausted()) {
      console.error(`paused at the ledger cap (${r.ledgerPath}): no report written`);
      process.exitCode = 8;
      return;
    }
    const status = ledgerStatus({ ledgerPath: r.ledgerPath, runId: r.runId });
    const failedVotes = Object.fromEntries(panel.voters.map(m => [m.model, panel.labels.filter(l => l.votes.find(v => v.model === m.model)?.label == null).length]));
    const voterSources = Object.fromEntries(panel.voters.map(m => [m.model, externalSet.has(m.model) ? 'external' : 'api']));
    const base = {
      schema: SCHEMA, preregistration, benchmark, attestation: r.attestation, window: r.window && { unit: r.window.unit },
      keyless: r.upstream !== null, source_fingerprint: r.sourceFingerprint, judge, readers,
      voters: panel.voters.map(m => m.model), voter_sources: voterSources,
      ...(extLoaded ? { external_votes: { sha256: extLoaded.sha256, models: extLoaded.models } } : {}),
      exclude_families: excludeFamilies, min_families: minFamilies,
      seed, eligible: drawn.eligible, items: items.length, failed_votes: failedVotes, votes_sent_this_run: r.sent(),
      usage: usageByVoter(join(out, r.upstream === null ? 'votes.jsonl' : 'votes.keyless.jsonl')),
    };
    if (pilot !== undefined) {
      local(join(out, `pilot${r.suffix}.local.json`), { ...base, ledger: { run_committed_usd: status.run?.committed_usd ?? null }, errors: panel.labels.flatMap(l => l.votes.filter(v => v.error).map(v => ({ id: l.id, model: v.model, error: v.error }))) });
      writeFileSync(join(out, `pilot-summary${r.suffix}.json`), JSON.stringify(base, null, 2) + '\n');
      console.log(JSON.stringify(base));
      if (Object.values(failedVotes).some(n => n > 0)) process.exitCode = 7;
      return;
    }
    const verdictById = new Map(drawn.verdicts.map(v => [v.id, v]));
    const verdicts = new Map(drawn.verdicts.map(v => [v.id, v.label]));
    const check = panelJudgeCheck({ judge, panelOptions, voters: panel.voters, labels: panel.labels, verdicts, classes: BG1_PANEL_TASK.labels, minPerClass: MIN_PER_CLASS });
    const counted = panel.labels.filter(l => l.label !== CANT_TELL);
    const groupMetrics = (keys: readonly string[], pick: (id: string) => string) => Object.fromEntries(keys.map(key => {
      const rows = counted.filter(l => pick(l.id) === key);
      const k = cohenKappa(rows.map(l => l.label), rows.map(l => verdicts.get(l.id)!), { classes: BG1_PANEL_TASK.labels, minPerClass: 1 });
      const fp = rows.filter(l => l.label === 'not_correct' && verdicts.get(l.id) === 'correct').length;
      const fn = rows.filter(l => l.label === 'correct' && verdicts.get(l.id) === 'not_correct').length;
      const agree = rows.filter(l => l.label === verdicts.get(l.id)).length;
      return [key, { n: k.n, agree, judge_false_pos: fp, judge_false_neg: fn, error_rate: rows.length ? Math.round(((fp + fn) / rows.length) * 1e4) / 1e4 : null, kappa: k.kappa, ci95: k.ci95, counts: k.counts, refusal: k.refusal }];
    }));
    const arms = [...new Set(drawn.verdicts.map(v => v.arm))].sort();
    const strata = [...new Set(drawn.verdicts.map(v => v.stratum))].sort();
    const includeOpusSens = judge === 'openai:gpt-6.2-astra' && panel.voters.some(v => v.model === OPUS) && drawn.verdicts.some(v => v.reader === OPUS);
    const summary = {
      ...base,
      disclosure: PANEL_DISCLOSURE,
      check: {
        ...check,
        kappa: { n: check.kappa.n, kappa: check.kappa.kappa, ci95: check.kappa.ci95, po: check.kappa.po, counts: check.kappa.counts, refusal: check.kappa.refusal },
      },
      per_arm: groupMetrics(arms, id => verdictById.get(id)!.arm),
      per_reader: groupMetrics(readers, id => verdictById.get(id)!.reader),
      per_stratum: groupMetrics(strata, id => verdictById.get(id)!.stratum),
      ...(includeOpusSens ? { opus_self_vote_excluded: opusSelfVoteExcludedSensitivity(panel.labels, panel.voters, verdictById) } : {}),
    };
    local(join(out, `panel-check${r.suffix}.local.json`), { ...summary, ledger: { run_committed_usd: status.run?.committed_usd ?? null }, labels: panel.labels.map(l => ({ id: l.id, ...verdictById.get(l.id), panel_label: l.label, votes: l.votes })) });
    writeFileSync(join(out, `summary${r.suffix}.json`), JSON.stringify(summary, null, 2) + '\n');
    console.log(JSON.stringify(summary));
    if (!check.passes) process.exitCode = 7;
  });
}

if (import.meta.main) main(process.argv.slice(2)).catch(e => { console.error(e instanceof Error ? e.message : String(e)); process.exit(2); });
