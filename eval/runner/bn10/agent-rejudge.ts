/**
 * Custody re-judging for BEAM-10M 40-turn gbrain-agent comparators (Phase 3a 1e, GST-4551).
 *
 * Re-judges frozen S1 replicate-0 answers in owner custody under BN10_AGENT_JUDGES at
 * PER_READER_JUDGE_SETTINGS (effort: "medium", max_tokens: 8000) so primary and cross-build
 * paired contrasts share identical current-generation frontier judges:
 *   - q1-file-agent-opus   : Q1 s1.baseline-file-agent.baseline.whole-agent (Opus 5.5) -> openai:gpt-6.2-astra
 *   - bn10-whole-opus      : bn10-newest s1.gbrain-defaults.bn10-newest.whole (Opus 5.5) -> openai:gpt-6.2-astra
 *   - bn10-whole-particle  : bn10-newest reread whole (particle-1) -> anthropic:claude-opus-5-5
 *   - bn10-p-opus          : bn10-newest s1.gbrain-defaults.bn10-newest.p (Opus 5.5) -> openai:gpt-6.2-astra
 *   - bn10-p-particle      : bn10-newest reread p (particle-1) -> anthropic:claude-opus-5-5
 *
 * Never uses PARTICLE_API_KEY; never leaks sealed question IDs, answer IDs, or text outside custody.
 *
 * Usage:
 *   bun eval/runner/bn10/agent-rejudge.ts plan|run|summary --q1 <q1 receipt dir> [--bn10-results <dir>]
 *     [--bn10-reread <dir>] [--sets <csv>] --out <custody dir>
 *     [--budget-ledger <file> --run-id <id> --lease-usd <n> --ledger-cap-usd <n> --concurrency <n>
 *      (--keyless-upstream <url> | --paid-window <unit> --window-cap-usd <n>)]
 */
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { ledgerPaths, ledgerStatus } from '../budget-ledger.ts';
import type { MemoryQuestion } from '../memory-qa/corpus.ts';
import { instrumentFor, PASS_THRESHOLD } from '../memory-qa/instruments.ts';
import { PRODUCT_FAILURES, type Outcome } from '../memory-qa/outcomes.ts';
import { ChatClient } from '../memory-qa/qa-v2.ts';
import { RecordLog, type AnswerRecord, type JudgmentRecord } from '../memory-qa/records.ts';
import { DEFAULT_ROUTE_CAPS, keylessKeys, keylessUpstream, MeteringProxy, usageSplit } from '../metering-proxy.ts';
import { requireRs1Window, type PaidWindow } from '../paid-arm.ts';
import { attestPreregistration } from '../prereg.ts';
import { DEFAULT_ROUTE_CLASSES } from '../shootout-cell.ts';
import { claimOut, keylessUpstreamArg } from '../q1/calibration-cell.ts';
import { JUDGED, metering, type MeterLine } from '../q1/cell.ts';
import { BN10_AGENT_JUDGES, OPUS, PARTICLE } from '../q1/cells/bn10.ts';
import { PER_READER_JUDGE_SETTINGS } from '../q1/cells/definitions.ts';
import { atPinned, callCount, leaseArgs, PROVIDER_KEYS, rate, readCalls, tallyCalls, type LeaseArgs } from '../q1/bn10-judges.ts';
import { openRereadLease } from '../q1/reread-cell.ts';
import { checkIdentity, checkInstruments, checkPair, checkWindowRoom, exitFor, frontierId, judgeTasks, preflightKeys, questionsFor, stopCode, tieLedger, type JudgeRun, type StopCode, type Task } from '../q1/rejudge-systems.ts';
import { exitCodeOf, refuse, renderMessage, ScoreboardError } from '../q1/scoreboard-errors.ts';

const ROOT = resolve(import.meta.dir, '../../..');
const FRONT = ['bun', 'eval/runner/bn10/agent-rejudge.ts'];
export const AGENT_PREREGISTRATION = 'docs/benchmarks/2026-12-01-beam10m-agent-preregistration.md';
export const AGENT_REJUDGE_SCHEMA = 'gbrain-evals/bn10-agent-rejudge-aggregates/v1';

export type AgentRejudgeSetId =
  | 'q1-file-agent-opus'
  | 'bn10-whole-opus'
  | 'bn10-whole-particle'
  | 'bn10-p-opus'
  | 'bn10-p-particle';

export interface AgentRejudgeSetSpec {
  id: AgentRejudgeSetId;
  label: string;
  reader: string;
  judge: string;
  source: 'q1-file-agent' | 'bn10-shard-whole' | 'bn10-shard-p' | 'bn10-reread-whole' | 'bn10-reread-p';
  cell_id: string;
}

export const ALL_AGENT_REJUDGE_SETS: readonly AgentRejudgeSetSpec[] = [
  { id: 'q1-file-agent-opus', label: "Q1's S1 baseline-file-agent (Opus 5.5)", reader: OPUS, judge: BN10_AGENT_JUDGES[OPUS], source: 'q1-file-agent', cell_id: 's1.baseline-file-agent.baseline.whole-agent' },
  { id: 'bn10-whole-opus', label: 'bn10-newest S1 whole (Opus 5.5)', reader: OPUS, judge: BN10_AGENT_JUDGES[OPUS], source: 'bn10-shard-whole', cell_id: 's1.gbrain-defaults.bn10-newest.whole' },
  { id: 'bn10-whole-particle', label: 'bn10-newest S1 whole (particle-1)', reader: PARTICLE, judge: BN10_AGENT_JUDGES[PARTICLE], source: 'bn10-reread-whole', cell_id: 's1.gbrain-defaults.bn10-newest.whole.reread-particle-particle-1' },
  { id: 'bn10-p-opus', label: 'bn10-newest S1 P (Opus 5.5)', reader: OPUS, judge: BN10_AGENT_JUDGES[OPUS], source: 'bn10-shard-p', cell_id: 's1.gbrain-defaults.bn10-newest.p' },
  { id: 'bn10-p-particle', label: 'bn10-newest S1 P (particle-1)', reader: PARTICLE, judge: BN10_AGENT_JUDGES[PARTICLE], source: 'bn10-reread-p', cell_id: 's1.gbrain-defaults.bn10-newest.p.reread-particle-particle-1' },
] as const;

export const DEFAULT_AGENT_REJUDGE_SETS: readonly AgentRejudgeSetId[] = ['q1-file-agent-opus', 'bn10-whole-opus', 'bn10-whole-particle'];

const r4 = (x: number | null) => (x === null ? null : Math.round(x * 1e4) / 1e4);
const scored = (j: JudgmentRecord | undefined): j is JudgmentRecord & { score: number } => !!j && j.parse_ok && j.outcome === 'scored' && typeof j.score === 'number';
const committedUsd = (ledgerPath: string) => existsSync(ledgerPaths(ledgerPath).ledger) ? ledgerStatus({ ledgerPath }).totals.committed_usd : 0;

function readNdjson<T>(path: string): T[] {
  if (existsSync(path)) return readFileSync(path, 'utf8').split('\n').filter(l => l.trim()).map(l => JSON.parse(l) as T);
  if (existsSync(path + '.gz')) return gunzipSync(readFileSync(path + '.gz')).toString('utf8').split('\n').filter(l => l.trim()).map(l => JSON.parse(l) as T);
  return [];
}

interface CampaignSchedule {
  scheduled: Array<{ question_id: string; conversation: string }>;
  exclusions: Array<{ question_id: string }>;
}

function loadS1Schedule(q1Root: string): { scheduled: Array<{ question_id: string; conversation: string }>; excluded: Set<string>; allIds: string[] } {
  const path = join(q1Root, 'campaign.json');
  if (!existsSync(path)) throw refuse({ code: 'INPUT_MISSING', message: `missing ${path}`, why: 'Q1 custody receipt holds the frozen S1 schedule', fix: { next: 'report' } });
  const c = JSON.parse(readFileSync(path, 'utf8')) as { sets: Array<{ id: string } & CampaignSchedule> };
  const s1 = c.sets.find(s => s.id === 'S1');
  if (!s1) throw refuse({ code: 'INPUT_MISSING', message: `${path} has no S1 set`, why: 'S1 schedule required', fix: { next: 'report' } });
  const excluded = new Set(s1.exclusions.map(e => e.question_id));
  const scheduled = s1.scheduled.filter(q => !excluded.has(q.question_id)).sort((a, b) => a.question_id.localeCompare(b.question_id));
  return { scheduled, excluded, allIds: s1.scheduled.map(q => q.question_id) };
}

export function assertLoopbackKeylessUrl(urlStr: string): string {
  let parsed: URL;
  try { parsed = new URL(urlStr); } catch {
    throw refuse({ code: 'PREFLIGHT_FAILED', message: `invalid --keyless-upstream URL: ${JSON.stringify(urlStr)}`, why: 'keyless re-judge rehearsals may only talk to a local loopback fake upstream', fix: { next: 'report' } });
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  if (parsed.protocol !== 'http:' || !isLoopback || parsed.username || parsed.password) {
    throw refuse({ code: 'PREFLIGHT_FAILED', message: `refused non-loopback --keyless-upstream URL (${parsed.protocol}//${parsed.host}): sealed S1 answers and criteria cannot leave loopback during keyless rehearsals`, why: 'keyless re-judge must target an http://127.0.0.1, http://localhost, or http://[::1] fake server only', fix: { next: 'report' } });
  }
  return urlStr;
}

function loadAnswersForSpec(spec: AgentRejudgeSetSpec, roots: { q1: string; bn10Results?: string; bn10Reread?: string }): AnswerRecord[] {
  const byQ = new Map<string, AnswerRecord>();
  const ingest = (cellDir: string) => {
    const recPath = join(cellDir, 'receipt.json');
    if (!existsSync(recPath)) {
      throw refuse({ code: 'PREFLIGHT_FAILED', message: `missing receipt.json at ${recPath}`, why: 'source comparator cells must present a paid receipt.json before re-judging', fix: { next: 'report' } });
    }
    const rec = JSON.parse(readFileSync(recPath, 'utf8')) as { run_status?: string; keyless?: boolean; upstream?: { keyless?: boolean } };
    if (rec.run_status === 'invalid') return;
    if (rec.keyless === true || rec.upstream?.keyless === true) {
      throw refuse({ code: 'PREFLIGHT_FAILED', message: `keyless receipt at ${recPath}`, why: 'never re-judge a keyless rehearsal', fix: { next: 'report' } });
    }
    if (rec.upstream !== undefined && rec.upstream.keyless !== false) {
      throw refuse({ code: 'PREFLIGHT_FAILED', message: `receipt at ${recPath} lacks affirmative upstream.keyless === false`, why: 'producer receipts with an upstream block must explicitly affirm paid provenance', fix: { next: 'report' } });
    }
    for (const a of readNdjson<AnswerRecord>(join(cellDir, 'answers.ndjson'))) {
      if (a.reader !== spec.reader || a.replicate !== 0) continue;
      byQ.set(a.question_id, a);
    }
  };
  if (spec.source === 'q1-file-agent') {
    ingest(join(roots.q1, 'cells', spec.cell_id));
  } else if (spec.source === 'bn10-shard-whole' || spec.source === 'bn10-shard-p') {
    if (!roots.bn10Results) throw refuse({ code: 'USAGE', message: `set ${spec.id} requires --bn10-results <dir>`, why: 'bn10-newest S1 shard outputs live under --bn10-results', fix: { next: 'report' } });
    for (const shard of readdirSync(roots.bn10Results).filter(d => d.startsWith('s1.gbrain-defaults.bn10-newest.c')).sort()) {
      const shardDir = join(roots.bn10Results, shard);
      for (const attempt of readdirSync(shardDir).sort()) {
        const cellDir = join(shardDir, attempt, 'cells', spec.cell_id);
        if (existsSync(join(cellDir, 'answers.ndjson')) || existsSync(join(cellDir, 'answers.ndjson.gz'))) ingest(cellDir);
      }
    }
  } else {
    if (!roots.bn10Reread) throw refuse({ code: 'USAGE', message: `set ${spec.id} requires --bn10-reread <dir>`, why: 'bn10-newest particle-1 reread outputs live under --bn10-reread', fix: { next: 'report' } });
    const sub = spec.source === 'bn10-reread-whole' ? 'whole' : 'p';
    ingest(join(roots.bn10Reread, sub, 'cells', spec.cell_id));
  }
  return [...byQ.values()];
}

export interface SetCounts {
  scheduled: number;
  excluded: number;
  missing: number;
  product_failures: number;
  not_judged: number;
  to_judge: number;
}

export function buildAgentRejudgeTasks(
  specs: readonly AgentRejudgeSetSpec[],
  roots: { q1: string; bn10Results?: string; bn10Reread?: string },
): { tasks: Task[]; counts: Record<string, SetCounts>; setOf: Map<string, AgentRejudgeSetId>; scheduleIds: string[] } {
  const { scheduled, excluded, allIds } = loadS1Schedule(roots.q1);
  const inst = instrumentFor('beam-10m');
  const tasks: Task[] = [];
  const counts: Record<string, SetCounts> = {};
  const setOf = new Map<string, AgentRejudgeSetId>();

  for (const spec of specs) {
    checkPair(spec.judge, spec.reader);
    const answers = new Map(loadAnswersForSpec(spec, roots).map(a => [a.question_id, a]));
    const c: SetCounts = { scheduled: scheduled.length, excluded: excluded.size, missing: 0, product_failures: 0, not_judged: 0, to_judge: 0 };
    for (const q of scheduled) {
      const a = answers.get(q.question_id);
      if (!a) { c.missing++; continue; }
      if (PRODUCT_FAILURES.has(a.outcome as Outcome)) { c.product_failures++; continue; }
      if (!JUDGED.has(a.outcome as Outcome)) { c.not_judged++; continue; }
      c.to_judge++;
      if (setOf.has(a.answer_id)) {
        throw refuse({ code: 'PREFLIGHT_FAILED', message: `duplicate answer_id ${a.answer_id} across ${setOf.get(a.answer_id)} and ${spec.id}`, why: 'each re-judged set must have distinct answer_ids', fix: { next: 'report' } });
      }
      setOf.set(a.answer_id, spec.id);
      tasks.push({
        answer_id: a.answer_id,
        question_id: a.question_id,
        set: 'S1',
        cell: spec.cell_id,
        system: spec.source,
        reader: spec.reader,
        text: a.text,
        judge: spec.judge,
        instrument: inst.id,
        instrument_id: frontierId(inst.id, spec.judge),
        instrument_sha256: inst.sha256,
        settings: { ...PER_READER_JUDGE_SETTINGS },
        view: 'gating',
      });
    }
    counts[spec.id] = c;
  }
  return { tasks, counts, setOf, scheduleIds: allIds };
}

export function guardNoSealedIds(text: string, scheduleIds: readonly string[], tasks: readonly Pick<Task, 'answer_id'>[]): void {
  if (scheduleIds.some(id => text.includes(id))) {
    throw refuse({ code: 'PREFLIGHT_FAILED', message: 'aggregate output would contain a sealed question id; nothing written', why: 'only aggregates leave custody', fix: { next: 'report' } });
  }
  if (tasks.some(t => text.includes(t.answer_id))) {
    throw refuse({ code: 'PREFLIGHT_FAILED', message: 'aggregate output would contain a sealed answer id; nothing written', why: 'only aggregates leave custody', fix: { next: 'report' } });
  }
}

export function summarizeAgentRejudge(
  specs: readonly AgentRejudgeSetSpec[],
  built: ReturnType<typeof buildAgentRejudgeTasks>,
  judgments: readonly JudgmentRecord[],
  calls: Record<string, { calls: number; truncated: number }>,
  keyless: boolean | null,
) {
  const byKey = new Map<string, JudgmentRecord>();
  for (const j of judgments) {
    if (j.judge_replicate !== 0 || !atPinned(j)) continue;
    byKey.set(`${j.answer_id}|${j.judge}`, j);
  }
  const mean = (xs: number[]) => (xs.length ? r4(xs.reduce((a, b) => a + b, 0) / xs.length) : null);
  const sets = Object.fromEntries(specs.map(spec => {
    const mine = built.tasks.filter(t => built.setOf.get(t.answer_id) === spec.id);
    const c = built.counts[spec.id]!;
    const done = mine.flatMap(t => {
      const hit = byKey.get(`${t.answer_id}|${t.judge}`);
      return hit ? [hit] : [];
    });
    const ok = done.filter(scored).map(j => j.score);
    const withFailures = [...ok, ...Array<number>(c.product_failures).fill(0)];
    const eo = done.filter(j => scored(j) && typeof j.detail?.tau_b !== 'undefined').map(j => j.score!);
    const rubricOnly = done.filter(j => scored(j) && typeof j.detail?.tau_b === 'undefined').map(j => j.score!);
    const judgeErrors = done.length - ok.length;
    const denominatorDropped = judgeErrors + c.not_judged + c.missing;
    return [spec.id, {
      label: spec.label,
      reader: spec.reader,
      judge: spec.judge,
      ...c,
      judged: done.length,
      scored: ok.length,
      judge_errors: judgeErrors,
      denominator_dropped: denominatorDropped,
      truncated: done.filter(j => j.detail?.truncated === true).length,
      remaining: mine.length - done.length,
      complete: done.length === mine.length && judgeErrors === 0 && c.not_judged === 0 && c.missing === 0 && ok.length + c.product_failures === c.scheduled,
      mean_judged: mean(ok),
      mean_with_product_failures: mean(withFailures),
      rubric_only_scored: rubricOnly.length,
      rubric_only_mean_judged: mean(rubricOnly),
      event_ordering_scored: eo.length,
      event_ordering_mean_judged: mean(eo),
      pass: rate(withFailures.filter(v => v >= PASS_THRESHOLD).length, withFailures.length),
    }];
  }));
  const truncation = Object.fromEntries(Object.entries(calls).map(([j, c]) => [j, rate(c.truncated, c.calls)]));
  const out = {
    schema: AGENT_REJUDGE_SCHEMA,
    preregistration: AGENT_PREREGISTRATION,
    keyless,
    settings: { ...PER_READER_JUDGE_SETTINGS },
    view: 'gating',
    pass_threshold: PASS_THRESHOLD,
    sets,
    truncation,
    complete: Object.values(sets).every(s => s.complete),
  };
  const text = JSON.stringify(out);
  guardNoSealedIds(text, built.scheduleIds, built.tasks);
  return out;
}

async function runRejudgeWindow(o: {
  tasks: readonly Task[];
  question: (t: Task) => MemoryQuestion;
  out: string;
  logPath: string;
  keyless: string | null;
  window: PaidWindow | null;
  lease: LeaseArgs;
  extra?: Record<string, unknown>;
}): Promise<{ run: JudgeRun; stop: StopCode }> {
  for (const t of o.tasks) checkPair(t.judge, t.reader);
  checkInstruments(o.tasks);
  const attestation = o.keyless ? null : attestPreregistration(AGENT_PREREGISTRATION, ROOT);
  if (!o.keyless) await preflightKeys(o.tasks.map(t => t.judge));
  const { ledger, runId, leaseUsd, capUsd, concurrency } = o.lease;
  tieLedger(o.out, ledger);
  if (o.window) checkWindowRoom(o.window, ledger, runId, leaseUsd);
  const [cellToken, controlToken] = [randomUUID(), randomUUID()];
  const proxyEnv = o.keyless ? keylessKeys() : { ...process.env };
  delete proxyEnv.PARTICLE_API_KEY;
  delete process.env.PARTICLE_API_KEY;
  Object.assign(process.env, { SHOOTOUT_CELL_TOKEN: cellToken, SHOOTOUT_PROXY_CONTROL_TOKEN: controlToken });
  const lease = openRereadLease({ runId, leaseUsd, ledgerPath: ledger, capUsd, runner: 'bn10-agent-rejudge' });
  const usageLog = join(o.out, `usage-${runId}.ndjson`);
  const pinnedCaps = Object.fromEntries(o.tasks.flatMap(t => (t.settings ? [[`judge@${t.judge}`, t.settings.max_tokens]] : [])));
  const proxy = new MeteringProxy({
    ...(o.keyless ? { upstream: keylessUpstream(o.keyless) } : {}),
    cellToken,
    controlToken,
    policy: { lease, usageLog, env: proxyEnv, routeCaps: { caps: { ...DEFAULT_ROUTE_CAPS, ...pinnedCaps }, slots: { ...DEFAULT_ROUTE_CLASSES }, defaultClass: 'extraction' } },
  });
  proxy.start();
  try {
    const meter = metering(`http://127.0.0.1:${proxy.port}`, { meter: (m: MeterLine) => appendFileSync(join(o.out, 'meters.ndjson'), JSON.stringify(m) + '\n') }, process.env);
    const client = tallyCalls(new ChatClient(join(o.out, 'cache', 'qa'), undefined, undefined, { holdMayHaveBilled: true }), join(o.out, 'calls.ndjson'));
    const run = await judgeTasks(o.tasks, o.question, new RecordLog(o.logPath, 'judgment'), {
      client,
      around: (key, fn) => meter.around('judge', key, 'judge', fn),
      concurrency,
      stopFile: join(o.out, 'STOP'),
    });
    const stop = stopCode(run, committedUsd(ledger), capUsd);
    const receipt = {
      schema: 'gbrain-evals/bn10-agent-rejudge-receipt/v1',
      runner: 'bn10-agent-rejudge',
      run_id: runId,
      keyless: !!o.keyless,
      attestation,
      window: o.window,
      ...o.extra,
      counts: { tasks: o.tasks.length, judged: run.judged, remaining: run.remaining, request_errors: run.request_errors, held_may_have_billed: run.held },
      last_error: run.last_error,
      stop,
      spend: existsSync(usageLog) ? { source: 'lease usage log', ...usageSplit(usageLog) } : null,
      lease: { usd: leaseUsd, cap_usd: capUsd, ledger_committed_usd: committedUsd(ledger) },
    };
    mkdirSync(join(o.out, 'receipts'), { recursive: true });
    writeFileSync(join(o.out, 'receipts', `bn10-agent-rejudge-${runId}.json`), JSON.stringify(receipt, null, 2) + '\n');
    return { run, stop };
  } finally {
    proxy.stop();
    lease.close();
  }
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const sub = argv[0];
  const one = (n: string) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const positive = (n: string) => (Number(one(n)) > 0 ? Number(one(n)) : null);
  try {
    const outArg = one('--out');
    const q1Arg = one('--q1');
    if (!['plan', 'run', 'summary'].includes(sub) || !outArg || !q1Arg) {
      throw refuse({ code: 'USAGE', message: `usage: ${FRONT.join(' ')} plan|run|summary --q1 <dir> [--bn10-results <dir>] [--bn10-reread <dir>] [--sets <csv>] --out <dir> ...`, why: 'requires subcommand, --q1 and --out', fix: { next: 'report' } });
    }
    const setIds = (one('--sets')?.split(',').map(s => s.trim()).filter(Boolean) ?? [...DEFAULT_AGENT_REJUDGE_SETS]) as AgentRejudgeSetId[];
    const specs = setIds.map(id => {
      const hit = ALL_AGENT_REJUDGE_SETS.find(s => s.id === id);
      if (!hit) throw refuse({ code: 'USAGE', message: `unknown set ${id}`, why: `allowed sets: ${ALL_AGENT_REJUDGE_SETS.map(s => s.id).join(', ')}`, fix: { next: 'report' } });
      return hit;
    });
    const paid = sub === 'run';
    const keyless = paid ? keylessUpstreamArg(argv) : null;
    if (keyless) assertLoopbackKeylessUrl(keyless);
    const window = paid ? requireRs1Window(argv, { what: `agent-rejudge.ts ${sub} without --keyless-upstream`, keyless: !!keyless, caps: () => [{ label: '--ledger-cap-usd', usd: positive('--ledger-cap-usd') }, { label: '--lease-usd', usd: positive('--lease-usd') }] }) : null;
    const lease = paid ? leaseArgs(one, sub) : null;
    if (keyless || !paid) for (const k of PROVIDER_KEYS) delete process.env[k];
    delete process.env.PARTICLE_API_KEY;

    const out = resolve(outArg);
    mkdirSync(out, { recursive: true });
    const qLookup = questionsFor(['S1'], out, process.env, { id: 'bn10-agent-rejudge', purpose: `BEAM-10M agent Phase 3a 1e (${sub}): re-judge frozen S1 comparator answers under BN10_AGENT_JUDGES` });
    const question = (t: Task) => qLookup(t.set, t.question_id);
    const roots = { q1: resolve(q1Arg), bn10Results: one('--bn10-results') ? resolve(one('--bn10-results')!) : undefined, bn10Reread: one('--bn10-reread') ? resolve(one('--bn10-reread')!) : undefined };
    const built = buildAgentRejudgeTasks(specs, roots);
    const logPath = join(out, 'judgments.ndjson');
    const writeAgg = () => {
      const marker = existsSync(join(out, 'upstream.json')) ? JSON.parse(readFileSync(join(out, 'upstream.json'), 'utf8')).keyless === true : null;
      const agg = summarizeAgentRejudge(specs, built, readNdjson<JudgmentRecord>(logPath), readCalls(join(out, 'calls.ndjson')), marker);
      const json = JSON.stringify(agg, null, 2) + '\n';
      writeFileSync(join(out, 'aggregates.json'), json);
      if (one('--aggregates')) writeFileSync(resolve(one('--aggregates')!), json);
      return agg;
    };

    if (sub === 'summary') {
      const idPath = join(out, 'identity-rejudge.json');
      if (!existsSync(idPath)) throw refuse({ code: 'PREFLIGHT_FAILED', message: `missing ${idPath}`, why: 'summary requires frozen text-bearing task identity from run before aggregating', fix: { next: 'report' } });
      checkIdentity(idPath, built.tasks, false);
      const a = writeAgg();
      console.log(JSON.stringify(a, null, 2));
      process.exit(a.complete ? 0 : 4);
    }

    if (sub === 'plan') {
      const plan = Object.fromEntries(specs.map(s => {
        const mine = built.tasks.filter(t => built.setOf.get(t.answer_id) === s.id);
        return [s.id, { label: s.label, reader: s.reader, judge: s.judge, ...built.counts[s.id], judgments: mine.length, calls: callCount(mine, question), event_ordering_answers: mine.filter(t => question(t).category === 'event_ordering').length }];
      }));
      console.log(JSON.stringify({ preregistration: AGENT_PREREGISTRATION, settings: PER_READER_JUDGE_SETTINGS, sets: plan, total: { judgments: built.tasks.length, calls: callCount(built.tasks, question) } }, null, 2));
      process.exit(0);
    }

    claimOut(out, !!keyless, 'bn10-agent-rejudge');
    checkIdentity(join(out, 'identity-rejudge.json'), built.tasks);
    const { run, stop } = await runRejudgeWindow({ tasks: built.tasks, question, out, logPath, keyless, window, lease: lease!, extra: { sets: built.counts } });
    const a = writeAgg();
    console.log(JSON.stringify({ subcommand: sub, stop, judged: run.judged, remaining: run.remaining, request_errors: run.request_errors, held_may_have_billed: run.held, complete: a.complete, aggregates: a }, null, 2));
    process.exit(exitFor(stop, run.remaining) || (a.complete ? 0 : 4));
  } catch (e) {
    if (e instanceof ScoreboardError) { process.stderr.write(renderMessage(e.op) + '\n'); process.exit(exitCodeOf(e.op)); }
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(2);
  }
}
