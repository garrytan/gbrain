/**
 * Re-read one packed arm of a Q1, F6, RS1 or BG1 cell with another reader (the particle-1 add-on, GBEV-31 / GST-1153; RS1's
 * particle-1 re-reads, GST-1886): every frozen context the source cell's readers read (`runs/<cell id>/contexts.ndjson`)
 * is sent byte for byte to the new reader, and each answer is judged with the cell's canonical instrument, plus, on an
 * arm with a per-reader frontier plan (RS1), the new reader's frontier judge. Nothing is retrieved or packed again.
 *
 *   bun eval/runner/q1/reread-cell.ts --cell <source cell id> --arm <arm id> --source <out>/runs/<cell id>... --reader particle:particle-1
 *     --out <dir> --budget-ledger <file> --run-id <id> --lease-usd <n> --ledger-cap-usd <n> [--manifest q1|f6|rs1|bg1|bg1c|bg1c2] [--half 1|2]
 *     (--keyless-upstream <url> | --paid-window <unit> --window-cap-usd <n>)
 *
 * A re-read that would spend real keys needs the granted paid window's unit and cap, and its --ledger-cap-usd never
 * exceeds that cap; without them, or without --keyless-upstream, it exits 2 before any lease or output.
 *
 * Each arm and reader gets its own --out (verify.json, the lease usage log and the keyless/paid marker sit at its root),
 * and each invocation its own --run-id: a lease closes when the run ends and never reopens. `--ledger-cap-usd` is the
 * ceiling on every lease of --budget-ledger together (A6: $100); a lease that would take the ledger's committed spend
 * past it is refused before any request.
 *
 * `--source` takes one staging root per shard (or per lease that ran a shard): the `runs/<cell id>` directory of a
 * cell's output, beside its published `cells/` copy, as the launcher pulls it (ubi-runner `--pull` brings back the
 * whole remote output, and every checkpoint copies it too).
 *
 * Before any request (prepareReread): the custody gate a sealed cell needs (as runCell), then the byte-for-byte check
 * of every source. Each frozen context of the arm must hash to its prompt_sha256 and to its context_sha256 (render-v2:
 * sha256 of the pack identity, a NUL and the prompt), which ties the bytes to the answers that read them; the
 * published run-configs must agree in every field but REREAD_LAUNCH_FIELDS, and their schedule must be the one this
 * tree selects (for a weekly cell split across VMs, the sources must be every launch unit, each with its own worlds' part
 * of the week's schedule: splitScheduleProblems); the published answers must be the staged ones;
 * and each scheduled question must have one frozen context that every stored answer of the arm read (a question whose
 * retrieval failed has none and keeps that failure, as the source cell recorded it). verify.json in --out holds the counts and each contexts file's
 * sha256; any problem refuses the whole run, and stdout carries only counts and hashes.
 *
 * The reading (runReread) is a packed arm's (cell.ts readPrompt): the frozen prompt on the `harness` slot through the
 * in-process lease proxy, an OpenAI-compatible reader through `chatWithReceipts`, `readerMaxTokens(reader)`, the
 * cell's effort, replicate 0. A reading the provider may have billed is final and never sent again, a budget refusal
 * stops the run (`budget_not_run`, not a try), and a resume skips answered ids. Each answer is judged by the cell's
 * canonical judge (replicate 0) and, on an arm with a per-reader frontier plan, by the new reader's frontier judge
 * (definitions.ts frontierJudgesFor, RS1's map on its arms, under `<instrument>@<judge>`); no other frontier judge runs, and an OpenAI-compatible
 * judge is refused. Output:
 * `--out/cells/<arm cell id>.reread-<reader>/` with answers.ndjson and judgments.ndjson in Q1's record schemas, and
 * receipt.json. A BG1 re-read's receipt (and verify.json) also carries `dataset`, the corpus record its schedule was
 * checked against, as BG1's cells write it into run-config.json, so BG1's verdict.ts checks it against the filled
 * manifest. The proxy, cell token, placeholder keys and keyless/paid marker are calibration-cell.ts's.
 *
 * BG1-C's judge check (eval/runner/bg1/bg1c-judge-check.ts) re-reads BG1's dev arms with gpt-6.2-sol, which their judge
 * map does not name, and grades each answer as a counted BG1-C row of that reader is graded: `gating` names the reader's
 * gating judge, which then grades alone, in the gating view at PER_READER_JUDGE_SETTINGS, with no canonical judge. A
 * gating judge from the reader's own family is refused, and the judge is part of the --out's identity, so a re-read
 * never resumes under another judging plan. Without `gating` nothing changes.
 *
 * The weekly line (`--manifest weekly`, #619 OV4): a weekly arm's re-read is graded by its reader's preregistered gating
 * judge (definitions.ts bg1JudgeOf: claude-opus-5-5 for particle-1) alone, as if named by `gating`, which the arm's own
 * judge map, naming only its live readers, would leave out; a `gating` naming another judge is refused. It opens only
 * the week's worlds (cell.ts weekScope). The line's pilot (`--manifest weekly-pilot`) re-reads the same way, on its dev
 * world.
 *
 * BG1-C (`--manifest bg1c`): no BG1-C answer gets the canonical Gemini view (descriptive_view false), so each answer is
 * graded by the new reader's gating judge alone, the receipt names no canonical judge, and the run reads no Gemini key.
 * A counted BG1-C cell's re-read names its half (`half`, `--half 1|2`), one of the cell set's re-read plans
 * (bg1c-cells.json reread_plans): its sources must stage only the kept worlds of that half's launch units, and its
 * answers and receipt go under the plan's id (the re-read cell id with .h1 or .h2), the receipt naming the plan, half
 * and units. One invocation re-reads one launch unit's sources, as a BG1 re-read does, so the first half is re-read
 * before units 5 to 8 exist. The smoke's re-read keeps the plain re-read cell id, and --half refuses on any other cell.
 */
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { BudgetRun, ledgerPaths, ledgerStatus } from '../budget-ledger.ts';
import type { FrozenContext } from '../memory-qa/arms.ts';
import { loadCorpus, readRs1Manifest, type Corpus, type MemoryQuestion } from '../memory-qa/corpus.ts';
import { instrumentFor, type Instrument } from '../memory-qa/instruments.ts';
import { DEFAULT_MAX_ATTEMPTS, type Outcome } from '../memory-qa/outcomes.ts';
import { ChatClient, hasChatRoute, judgeAnswer, type ChatLike } from '../memory-qa/qa-v2.ts';
import { answerId, answerRecord, judgmentKey, readRecords, RecordLog, sha256, type AnswerRecord, type WeeklyRunStamp } from '../memory-qa/records.ts';
import { DEFAULT_ROUTE_CAPS, keylessKeys, keylessUpstream, MeteringProxy, usageSplit } from '../metering-proxy.ts';
import { DEFAULT_ROUTE_CLASSES } from '../shootout-cell.ts';
import type { PackedContext } from '../systems/render-v2.ts';
import { claimOut, keylessUpstreamArg } from './calibration-cell.ts';
import { answerAppender, bg1CellManifest, bg1GeminiKey, custodyGate, devOnly, findCell, frontierInstrumentId, gatherStaging, JUDGED, latestBy, loadBG1CManifest, loadBG1C2Manifest, metering, needsCustody, onSlot, readerMaxTokens, readPrompt, refuseCompatJudges, requiredJudges, scheduledQuestions,
  readingConfig, REREAD_LAUNCH_FIELDS, selectCellQuestions, splitScheduleProblems, weekCorpusProblems, weeklyRunStamp, weekScope, type CellManifestId, type MeterLine, type RequiredJudge, type StagedRetrieval } from './cell.ts';
import { bg1JudgeOf, frontierJudgesFor, isWeeklyLineCell, isWindowedBenchmark, PER_READER_JUDGE_SETTINGS, pinnedJudgeRouteCaps, policyKey, type ArmDefinition, type CellDefinition } from './cells/definitions.ts';
import { loadRS1Manifest } from './cells/rs1.ts';
import { exitCodeOf, refuse, renderMessage, ScoreboardError } from './scoreboard-errors.ts';
import { BG1C_SET, BG1C2_SET, bg1SealedSet, bg1UnitConversations, readBg1Manifest, type Bg1Manifest } from '../memory-qa/corpus.ts';

export const REREAD_VERIFY_SCHEMA = 'gbrain-evals/q1-reread-verify/v1';
export const REREAD_RECEIPT_SCHEMA = 'gbrain-evals/q1-reread-receipt/v1';
const FRONT = ['bun', 'eval/runner/q1/reread-cell.ts'];

/** The re-read cell: the source arm's cell id and the reader, so no answer id meets one of the source cell's. */
export const rereadCellId = (armCellId: string, reader: string) => `${armCellId}.reread-${reader.replace(/[^a-z0-9.-]+/gi, '-')}`;

/**
 * The provider keys a re-read's lease proxy holds: placeholders when keyless; otherwise the shell's keys, and for a
 * windowed cell (BG1, BG1-C, BG1-C2, Set W) Gemini's only from BG1_GEMINI_API_KEY (never shell GEMINI_API_KEY) and
 * only when its answers get the Gemini view or a BG1-C2 re-read runs a gemini: reader, so no BG1-C or Set W re-read
 * carries a Gemini key.
 */
export function rereadKeys(def: Pick<CellDefinition, 'benchmark' | 'descriptive_view'> & { block?: string }, keyless: boolean, env: Record<string, string | undefined> = process.env, reader?: string): Record<string, string | undefined> {
  if (keyless) return keylessKeys();
  const bg1c2GeminiReader = !!reader && reader.startsWith('gemini:') && (def.benchmark === 'bg1c2' || def.block === 'BG1C2' || def.block === 'BG1C2-smoke');
  return { ...env, ...(isWindowedBenchmark(def.benchmark) ? { GEMINI_API_KEY: def.descriptive_view === false ? (bg1c2GeminiReader ? bg1GeminiKey(env) : undefined) : bg1GeminiKey(env) } : {}) };
}

/** The arm a re-read reads: one whose readers read frozen packed contexts (packed or native-default). */
export function rereadArm(def: CellDefinition, armId: string): ArmDefinition {
  const arm = def.arms.find(a => a.id === armId);
  if (!arm || !(arm.mode === 'packed' || arm.mode === 'native-default')) throw refuse({ code: 'USAGE', message: `cell ${def.id} has no packed arm ${armId}`,
    why: 'a re-read sends the frozen contexts of a packed (or native-default) arm, and only those arms freeze one', fix: { next: 'run', argv: ['bun', 'eval/runner/q1/cell.ts', 'show', '--cell', def.id] } });
  return arm;
}

/** One planned reading: the frozen context the source answers read, or none when the question's retrieval failed. */
export interface PlannedRead { question: MemoryQuestion; realization_id: string; context_sha256: string; outcome: Outcome; context: FrozenContext | null }

export interface RereadVerify {
  schema: typeof REREAD_VERIFY_SCHEMA; ok: boolean; cell: string; arm: string; arm_cell_id: string; reader: string;
  sources: Array<{ path: string; contexts_sha256: string | null; contexts_records: number; arm_records: number; config_sha256: string | null }>;
  counts: {
    contexts_checked: number; contexts_matched: number; scheduled_questions: number; questions_with_context: number; questions_without_context: number;
    stored_answers_cross_checked: number; published_answers: number; contexts_not_read: number;
  };
  source_config_sha256: string | null;
  problems: string[];
  /** BG1 only: the dataset the schedule was checked against, the corpus record BG1's cells write into run-config.json; the re-read receipt carries it for verdict.ts. */
  dataset?: Corpus['source'];
}

const noContext = (outcome: string) => sha256(`no-context|${outcome}`);
const armOf = (key: string) => key.slice(key.lastIndexOf('|') + 1);
const questionOf = (key: string) => key.slice(key.indexOf('|') + 1, key.lastIndexOf('|'));
const answerIdentity = (xs: AnswerRecord[]) => xs.map(a => JSON.stringify(a)).sort().join('\n');

export { readingConfig, REREAD_LAUNCH_FIELDS } from './cell.ts';

/**
 * The byte-for-byte check of every source and the reading plan. Problems are counted, never named by question, since
 * the sources hold sealed text; the plan is returned only when there are none.
 */
export function verifySources(def: CellDefinition, arm: ArmDefinition, sources: string[], corpus: Corpus, reader: string, weeklyRun?: WeeklyRunStamp): { verify: RereadVerify; plan: PlannedRead[] | null } {
  const problems: string[] = [];
  const counts = { contexts_checked: 0, contexts_matched: 0, scheduled_questions: 0, questions_with_context: 0, questions_without_context: 0, stored_answers_cross_checked: 0, published_answers: 0, contexts_not_read: 0 };
  const verify: RereadVerify = { schema: REREAD_VERIFY_SCHEMA, ok: false, cell: def.id, arm: arm.id, arm_cell_id: arm.cell_id, reader, sources: [], counts, source_config_sha256: null, problems,
    ...(isWindowedBenchmark(def.benchmark) ? { dataset: corpus.source } : {}) };
  const contexts: FrozenContext[] = [];
  const configs = new Map<string, string>();
  const staged: AnswerRecord[] = [];
  const retrievals = new Map<string, StagedRetrieval>();
  const seen = new Set<string>();
  const split = !!def.week && def.shards > 1;
  const units: Array<{ worlds: string[]; config: string | null }> = [];
  for (const [i, given] of sources.entries()) {
    const root = resolve(given);
    const out = dirname(dirname(root));
    const contextsPath = join(root, 'contexts.ndjson');
    const src = { path: root, contexts_sha256: null as string | null, contexts_records: 0, arm_records: 0, config_sha256: null as string | null };
    verify.sources.push(src);
    if (basename(root) !== def.id || basename(dirname(root)) !== 'runs') { problems.push(`source ${i} is not a runs/${def.id} staging root`); continue; }
    if (!existsSync(contextsPath) || !existsSync(join(root, 'realizations.ndjson'))) { problems.push(`source ${i} has no contexts.ndjson or realizations.ndjson`); continue; }
    const bytes = readFileSync(contextsPath);
    src.contexts_sha256 = sha256(bytes);
    let malformed = 0;
    for (const line of bytes.toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      let c: FrozenContext;
      try { c = JSON.parse(line) as FrozenContext; } catch { malformed++; continue; }
      src.contexts_records++;
      if (typeof c.key !== 'string' || armOf(c.key) !== arm.id) continue;
      src.arm_records++;
      counts.contexts_checked++;
      if (typeof c.prompt === 'string' && sha256(c.prompt) === c.prompt_sha256 && c.meta?.context_sha256 === sha256(`${c.meta.identity_sha256}\u0000${c.prompt}`)) { counts.contexts_matched++; contexts.push(c); }
    }
    if (malformed) problems.push(`source ${i}: ${malformed} contexts.ndjson line(s) are not JSON`);
    const config = join(out, 'cells', arm.cell_id, 'run-config.json');
    const configText = existsSync(config) ? readFileSync(config, 'utf8') : null;
    if (configText !== null) { src.config_sha256 = sha256(configText); configs.set(configText, src.config_sha256); }
    else problems.push(`source ${i} has no published run-config.json for ${arm.cell_id}`);
    const mine: AnswerRecord[] = [];
    const stagedHere = gatherStaging(def.id, [out]);
    if (split) units.push({ worlds: [...stagedHere.keys()], config: configText });
    for (const [conv, s] of stagedHere) {
      if (seen.has(conv)) { problems.push(`source ${i} stages a conversation another source stages too`); continue; }
      seen.add(conv);
      const dir = join(s.root, 'r', s.rid);
      mine.push(...readRecords(join(dir, 'answers.ndjson'), 'answer').filter(a => a.cell_id === arm.cell_id));
      for (const [k, r] of latestBy<StagedRetrieval>(join(dir, 'retrievals.ndjson'), r => r.key)) retrievals.set(k, r);
    }
    const otherRun = weeklyRun ? mine.filter(a => a.weekly_run?.run_id !== weeklyRun.run_id || a.weekly_run?.week !== weeklyRun.week).length : 0;
    if (otherRun) problems.push(`source ${i}: ${otherRun} staged answer${otherRun === 1 ? ' was' : 's were'} not written by weekly run ${weeklyRun!.run_id}`);
    staged.push(...mine);
    const published = readRecords(join(out, 'cells', arm.cell_id, 'answers.ndjson'), 'answer');
    counts.published_answers += published.length;
    const publishedQs = new Set(published.map(a => a.question_id));
    if (answerIdentity(published) !== answerIdentity(mine.filter(a => publishedQs.has(a.question_id)))) problems.push(`source ${i}: the published answers of ${arm.cell_id} are not its staged answers`);
    const stagedQs = new Set(mine.map(a => a.question_id)).size;
    if (stagedQs !== publishedQs.size) problems.push(`source ${i}: ${stagedQs} questions have staged answers and ${publishedQs.size} published ones; republish its cells (bun eval/runner/q1/cell.ts merge)`);
  }
  if (counts.contexts_matched !== counts.contexts_checked) problems.push(`${counts.contexts_checked - counts.contexts_matched} of ${counts.contexts_checked} frozen contexts of arm ${arm.id} do not hash to their prompt_sha256 and context_sha256`);
  const readings = new Set([...configs.keys()].map(t => (configs.size > 1 || split ? readingConfig(t, split) : null) ?? t));
  if (readings.size > 1) problems.push(`the sources publish ${readings.size} different run configurations for ${arm.cell_id}, comparing every field but cell.${REREAD_LAUNCH_FIELDS.join(', cell.')}${split ? ', and each launch unit\'s scheduled_sha256 and dataset.files' : ''}`);
  if (problems.length) return { verify, plan: null };

  const [configText] = readings;
  verify.source_config_sha256 = configs.size > 1 || split ? sha256(configText) : configs.get(configText)!;
  const config = JSON.parse(configText) as { limit: number | null; scheduled_sha256?: string };
  const selected = scheduledQuestions(def, corpus, config.limit);
  const schedule = split ? splitScheduleProblems(def, selected, corpus.source.files, units)
    : sha256(selected.map(q => q.id).join('\n')) !== config.scheduled_sha256 ? [`this tree schedules ${selected.length} questions for ${def.id}, not the schedule its run-config.json froze`] : [];
  if (schedule.length) {
    problems.push(...schedule);
    return { verify, plan: null };
  }
  const scheduled = arm.questions ? selectCellQuestions(selected, arm.questions) : selected;
  counts.scheduled_questions = scheduled.length;
  const byQuestion = new Map<string, AnswerRecord[]>();
  for (const a of staged) byQuestion.set(a.question_id, [...(byQuestion.get(a.question_id) ?? []), a]);
  const read = new Set<FrozenContext>();
  const key = policyKey(arm);
  const missing = { answers: 0, split: 0, context: 0, ambiguous: 0, retrieval: 0 };
  const plan: PlannedRead[] = [];
  for (const q of scheduled) {
    const answers = byQuestion.get(q.id) ?? [];
    if (!answers.length) { missing.answers++; continue; }
    counts.stored_answers_cross_checked += answers.length;
    const shas = new Set(answers.map(a => a.context_sha256));
    if (shas.size > 1) { missing.split++; continue; }
    const [sha] = shas;
    const frozen = contexts.filter(c => questionOf(c.key) === q.id && c.meta.context_sha256 === sha);
    const base = { question: q, realization_id: answers[0].realization_id, context_sha256: sha };
    if (!frozen.length) {
      const outcomes = new Set(answers.map(a => a.outcome));
      const [outcome] = outcomes;
      if (outcomes.size === 1 && !JUDGED.has(outcome) && sha === noContext(outcome)) { counts.questions_without_context++; plan.push({ ...base, outcome, context: null }); }
      else missing.context++;
      continue;
    }
    if (new Set(frozen.map(c => c.prompt_sha256)).size > 1) { missing.ambiguous++; continue; }
    const outcome = key ? retrievals.get(`${q.id}|${key}`)?.outcome : undefined;
    if (!outcome || !JUDGED.has(outcome)) { missing.retrieval++; continue; }
    frozen.forEach(c => read.add(c));
    counts.questions_with_context++;
    plan.push({ ...base, outcome, context: frozen[0] });
  }
  counts.contexts_not_read = contexts.filter(c => !read.has(c)).length;
  if (missing.answers) problems.push(`${missing.answers} of ${scheduled.length} scheduled questions have no stored answer of ${arm.cell_id}`);
  if (missing.split) problems.push(`${missing.split} questions have stored answers that read different contexts`);
  if (missing.context) problems.push(`${missing.context} questions have no frozen context matching their stored answers' context_sha256`);
  if (missing.ambiguous) problems.push(`${missing.ambiguous} questions have two different frozen prompts under one context_sha256`);
  if (missing.retrieval) problems.push(`${missing.retrieval} questions with a frozen context have no scored retrieval behind it`);
  verify.ok = !problems.length;
  return { verify, plan: problems.length ? null : plan };
}

/** `gating`: the reader's gating judge, which then grades alone (BG1-C's judge check; see the header). `half`: a counted BG1-C cell's re-read plan by half. */
export interface RereadOptions { sources: string[]; reader: string; out: string; manifest?: CellManifestId; env?: Record<string, string | undefined>; keyless?: boolean; gating?: string; half?: 1 | 2 }
/** `bg1Manifest`: a BG1-C half's filled manifest, whose kept list names each launch unit's worlds (default: corpus.ts readBg1Manifest for BG1-C). */
export interface RereadDeps { corpus?: Corpus; reader?: ChatLike; judge?: ChatLike; instrument?: Instrument; bg1Manifest?: Bg1Manifest }
/** `cell_id`: the re-read cell the answers and receipt go under; `half`: the BG1-C re-read plan it runs, else null. */
export interface PreparedReread { def: CellDefinition; arm: ArmDefinition; reader: string; out: string; manifest: CellManifestId | null; keyless: boolean; instrument: Instrument; dataset: Corpus['source']; verify: RereadVerify; plan: PlannedRead[]; gating: string | null;
  cell_id: string; half: { id: string; half: 1 | 2; units: number[] } | null }

/** Everything before the first request: the judge refusal, custody, a BG1-C half's plan and units, one re-read per --out, the --out claim, the corpus and the byte-for-byte check (verify.json). */
export function prepareReread(def: CellDefinition, arm: ArmDefinition, opts: RereadOptions, deps: Pick<RereadDeps, 'corpus' | 'instrument' | 'bg1Manifest'> = {}): PreparedReread {
  const env = opts.env ?? process.env;
  const out = resolve(opts.out);
  const instrument = deps.instrument ?? instrumentFor(def.canonical_instrument);
  let preregistered: string | null = null;
  if (def.week || isWeeklyLineCell(def)) {
    try { preregistered = bg1JudgeOf(opts.reader); }
    catch (e) { throw refuse({ code: 'USAGE', message: `${arm.cell_id} is a weekly-line arm, and ${(e as Error).message}`, why: "a weekly re-read is graded by its reader's preregistered gating judge alone", fix: { next: 'report', user_message: 're-read with particle:particle-1, whose gating judge is anthropic:claude-opus-5-5' } }); }
    if (opts.gating && opts.gating !== preregistered) throw refuse({ code: 'USAGE', message: `${arm.cell_id} is a weekly-line arm, so ${opts.reader}'s re-read is graded by its preregistered gating judge ${preregistered}, not ${opts.gating}`,
      why: "a weekly re-read is graded by its reader's preregistered gating judge alone (definitions.ts bg1JudgeOf)", fix: { next: 'run', argv: [...FRONT, '--cell', def.id, '--manifest', bg1CellManifest(def), '--reader', opts.reader] } });
  }
  const gating = opts.gating ?? preregistered ?? undefined;
  let frontier: string[];
  try { frontier = !gating && arm.frontier?.per_reader ? frontierJudgesFor(arm, opts.reader) : []; }
  catch (e) { throw refuse({ code: 'USAGE', message: `${arm.cell_id} judges each reader with its family's frontier judge: ${(e as Error).message}`, why: 'a re-read answer on a per-reader frontier arm is scored by both judge views, so a reader without a preregistered judge would be read and never fully scored', fix: { next: 'report', user_message: 're-read with particle:particle-1, whose frontier judge is openai:gpt-6.1-sol' } }); }
  if (gating && gating.split(':')[0] === opts.reader.split(':')[0]) throw refuse({ code: 'USAGE', message: `${gating} would grade ${opts.reader}, a reader of its own family`,
    why: 'no judge grades its own family\'s answers (R78; GST-767)', fix: { next: 'report', user_message: 'name the reader\'s preregistered gating judge (definitions.ts bg1JudgeOf)' } });
  refuseCompatJudges(arm.cell_id, gating ? [gating] : [instrument.canonical_judge, ...frontier]);
  if (def.benchmark === 'beam-rs1' && (deps.corpus ? deps.corpus.source.revision === 'unfilled' : readRs1Manifest().manifest.status !== 'filled')) throw refuse({ code: 'PREFLIGHT_FAILED', message: `beam-rs1: the RS1 manifest is unfilled, so ${arm.cell_id} cannot be re-read`,
    why: 'a re-read is scored only against the filled manifest\'s pinned bytes, and verdict.ts checks the re-read receipt\'s dataset against it', fix: { next: 'ask_user', user_message: 'the custodian fills the RS1 manifest before any RS1 re-read' } });
  if (!hasChatRoute(opts.reader)) throw refuse({ code: 'USAGE', message: `reader ${opts.reader} has no chat route`, why: 'a re-read sends each frozen prompt to one provider:model reader', fix: { next: 'run', argv: [...FRONT, '--reader', 'particle:particle-1'] } });
  const sealed = def.benchmark === 'bg1' || def.benchmark === 'bg1c' || def.benchmark === 'bg1c2' || def.benchmark === 'bgw' ? bg1SealedSet(def.benchmark, env) : null;
  if (sealed && (deps.corpus ? deps.corpus.source.revision === 'unfilled' : readBg1Manifest(undefined, sealed).manifest.status !== 'filled')) throw refuse({ code: 'PREFLIGHT_FAILED', message: `${sealed.benchmark}: the ${sealed.label} manifest is unfilled, so ${arm.cell_id} cannot be re-read`,
    why: 'a re-read is scored only against the filled manifest\'s pinned bytes, and BG1\'s verdict.ts checks every receipt\'s dataset against it', fix: { next: 'ask_user', user_message: `the custodian fills the ${sealed.label} manifest before any ${sealed.label} re-read` } });
  const isBg1c2 = def.block === 'BG1C2';
  const halves = def.block === 'BG1C' || isBg1c2;
  const halfManifest = isBg1c2 ? 'bg1c2' : 'bg1c';
  const halfLabel = isBg1c2 ? 'BG1-C2' : 'BG1-C';
  const halfSet = isBg1c2 ? BG1C2_SET : BG1C_SET;
  if (halves !== (opts.half !== undefined)) throw refuse({ code: 'USAGE', message: halves ? `${def.id} is a counted ${halfLabel} cell, so its re-read names its half (--half 1 or 2)` : `--half is for a counted BG1-C cell's re-read (or BG1-C2's), and ${def.id} is not one`,
    why: `${halfLabel} re-reads each half of its kept worlds apart, so the first half is read at the look before units 5 to 8 run`, fix: { next: 'run', argv: [...FRONT, '--cell', def.id, '--manifest', halfManifest, ...(halves ? ['--half', '1'] : [])] } });
  const planned = opts.half === undefined ? null : (isBg1c2 ? loadBG1C2Manifest().reread_plans : loadBG1CManifest().reread_plans).find(r => r.arm_cell_id === arm.cell_id && r.reader === opts.reader && r.half === opts.half) ?? null;
  if (opts.half !== undefined && !planned) throw refuse({ code: 'USAGE', message: `${halfManifest} plans no re-read of ${arm.cell_id} by ${opts.reader} for half ${opts.half}`,
    why: `a ${halfLabel} re-read runs only as its cell set plans it`, fix: { next: 'run', argv: ['bun', 'eval/runner/q1/cell.ts', 'plan', '--manifest', halfManifest, '--json'] } });
  const half = planned ? { id: planned.id, half: planned.half as 1 | 2, units: [...planned.units] } : null;
  const cellId = half?.id ?? rereadCellId(arm.cell_id, opts.reader);
  if (!deps.corpus && needsCustody(def)) custodyGate(def, out, env, `q1 reread ${arm.cell_id} with ${opts.reader}`);
  // RS1 kept cells load only the conversations the sources staged (one launch unit's); later slots may never have been minted.
  const week = weekScope(def, env);
  const staged = def.kept_units || week ? new Set(opts.sources.flatMap(s => [...gatherStaging(def.id, [dirname(dirname(resolve(s)))]).keys()])) : null;
  const offWeek = week ? [...staged!].filter(w => !week.includes(w)) : [];
  if (week && (offWeek.length || !staged!.size)) throw refuse({ code: 'USAGE', message: `${staged!.size ? `the sources stage ${offWeek.join(', ')}, outside` : 'the sources stage no world of'} week ${def.week!.launch}'s worlds (${week.join(', ')}) of ${def.id}`,
    why: "a weekly re-read reads only its own week's answers", fix: { next: 'run', argv: [...FRONT, '--cell', def.id, '--manifest', 'weekly', '--source', "<out>/runs/<cell id> of this week's unit>"] } });
  if (half) {
    const kept = deps.bg1Manifest ?? readBg1Manifest(undefined, halfSet).manifest;
    const worlds = new Set(half.units.flatMap(i => bg1UnitConversations(kept, i, def.kept_units!, halfSet)));
    const outside = [...staged!].filter(w => !worlds.has(w)).length;
    if (outside || !staged!.size) throw refuse({ code: 'USAGE', message: `${staged!.size ? `${outside} of the ${staged!.size} worlds` : 'no world'} the sources stage ${staged!.size ? 'are' : 'is'} outside half ${half.half}'s launch units (${half.units.join(', ')}) of ${def.id}`,
      why: `re-read plan ${half.id} reads only its half's kept worlds, so each half's answers are read and scored apart`, fix: { next: 'run', argv: [...FRONT, '--cell', def.id, '--manifest', halfManifest, '--half', String(half.half), '--source', '<out>/runs/<cell id> of one of those units>'] } });
  }
  const others = existsSync(join(out, 'cells')) ? readdirSync(join(out, 'cells')).sort().filter(d => d !== cellId) : [];
  if (others.length) throw refuse({ code: 'USAGE', message: `${out} already holds ${others.join(', ')}; give each arm and reader its own --out`,
    why: 'verify.json, the lease usage log and the keyless/paid marker sit at the --out root, and each re-read receipt points at them', fix: { next: 'run', argv: [...FRONT, '--out', '<a fresh directory>'] } });
  mkdirSync(out, { recursive: true });
  claimOut(out, !!opts.keyless, 'reread');
  const corpus = deps.corpus ?? loadCorpus(def.benchmark, undefined, week ? new Set(week) : staged ?? devOnly(def) ?? undefined, { keyless: !!opts.keyless });
  const offCorpus = weekCorpusProblems(def, corpus);
  if (offCorpus) throw refuse({ code: 'PREFLIGHT_FAILED', message: offCorpus, why: "a weekly re-read verifies its sources against exactly its week's worlds", fix: { next: 'report' } });
  const { verify, plan } = verifySources(def, arm, opts.sources, corpus, opts.reader, weeklyRunStamp(def, env));
  const frozen = join(out, 'reread-source.json');
  const resuming = existsSync(frozen);
  if (!plan) {
    if (!resuming) writeFileSync(join(out, 'verify.json'), JSON.stringify(verify, null, 2) + '\n');
    throw refuse({ code: 'PREFLIGHT_FAILED', message: `re-read of ${arm.cell_id} refused before any request: ${verify.problems.join('; ')}`,
      why: 'a re-read sends exactly the bytes the source readers read, so every frozen context, answer and schedule must check out first',
      fix: { next: 'report', user_message: resuming ? `the sources no longer verify; ${join(out, 'verify.json')} still holds the check the answers in ${out} were read under` : `the counts are in ${join(out, 'verify.json')}` } });
  }
  const identity = JSON.stringify({ arm_cell_id: arm.cell_id, reader: opts.reader, effort: def.effort, config_sha256: verify.source_config_sha256, contexts_sha256: verify.sources.map(s => s.contexts_sha256).sort(), ...(gating ? { gating } : {}), ...(half ? { half: half.id } : {}) }) + '\n';
  if (resuming && readFileSync(frozen, 'utf8') !== identity) throw refuse({ code: 'USAGE', message: `${out} holds a re-read of other sources, another run configuration or another effort; give this run a fresh --out`,
    why: 'a resume keeps the answers already in --out, so it must read the sources they were read from', fix: { next: 'run', argv: [...FRONT, '--out', '<a fresh directory>'] } });
  writeFileSync(join(out, 'verify.json'), JSON.stringify(verify, null, 2) + '\n');
  if (!resuming) writeFileSync(frozen, identity);
  return { def, arm, reader: opts.reader, out, manifest: opts.manifest ?? null, keyless: !!opts.keyless, instrument, dataset: corpus.source, verify, plan, gating: gating ?? null, cell_id: cellId, half };
}

/** The re-read lease proxy's output caps: Q1's defaults, the arm's pinned judges' caps, and the gating judge's at PER_READER_JUDGE_SETTINGS, which grades every answer of a gated re-read (a weekly arm's map names no particle-1 judge, so its pinned caps leave it out). */
export const rereadRouteCaps = (p: Pick<PreparedReread, 'arm' | 'gating'> & { reader?: string }): Record<string, number> => {
  const readerJudges = !p.gating && p.reader && p.arm.frontier?.per_reader && p.arm.frontier.settings
    ? frontierJudgesFor(p.arm, p.reader).map(j => [`judge@${j}`, p.arm.frontier!.settings!.max_tokens] as const)
    : [];
  return { ...DEFAULT_ROUTE_CAPS, ...pinnedJudgeRouteCaps([p.arm]), ...Object.fromEntries(readerJudges), ...(p.gating ? { [`judge@${p.gating}`]: PER_READER_JUDGE_SETTINGS.max_tokens } : {}) };
};

export interface RereadResult { cell_id: string; dir: string; status: 'complete' | 'partial'; stopped: string | null; receipt: Record<string, unknown> }

/** Read and judge the plan, resuming from --out, then write receipt.json; `lease` names the lease and its proxy's usage log for the receipt. */
export async function runReread(p: PreparedReread, opts: { providerProxy?: string | null; env?: Record<string, string | undefined>; maxAttempts?: number; lease?: { usd: number; usageLog: string } } = {},
  deps: Pick<RereadDeps, 'reader' | 'judge'> = {}): Promise<RereadResult> {
  const { def, arm, reader, instrument, plan } = p;
  const env = opts.env ?? process.env;
  const maxAttempts = opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const cellId = p.cell_id;
  const weeklyRun = weeklyRunStamp(def, env);
  const dir = join(p.out, 'cells', cellId);
  mkdirSync(dir, { recursive: true });
  const answers = new RecordLog(join(dir, 'answers.ndjson'), 'answer', weeklyRun);
  const judgments = new RecordLog(join(dir, 'judgments.ndjson'), 'judgment', weeklyRun);
  const appendAnswer = answerAppender(dir, answers, maxAttempts);
  const meters = join(dir, 'meters.ndjson');
  const meter = metering(opts.providerProxy ?? null, { meter: (m: MeterLine) => appendFileSync(meters, JSON.stringify(m) + '\n') }, env);
  const chat = new ChatClient(join(p.out, 'cache', 'qa'));
  const readerChat = onSlot(deps.reader ?? chat, meter, 'harness');
  const judgeChat = onSlot(deps.judge ?? chat, meter, 'judge');
  const planned: RequiredJudge[] = p.gating ? [{ judge: p.gating, instrument_id: frontierInstrumentId(instrument.id, p.gating), view: 'gating', settings: { ...PER_READER_JUDGE_SETTINGS } }] : requiredJudges(arm, { reader, replicate: 0 }, instrument, def);
  const judgedBy = (id: string, judge: string) => judgments.has(judgmentKey({ answer_id: id, instrument_sha256: instrument.sha256, judge, judge_replicate: 0 }));
  const judged = (id: string) => planned.every(j => judgedBy(id, j.judge));
  const idOf = (x: PlannedRead) => answerId(cellId, x.question.id, reader, 0);
  let stopped: string | null = null;

  const one = async (x: PlannedRead) => {
    const id = { cell_id: cellId, realization_id: x.realization_id, question_id: x.question.id, conversation: x.question.conversation, system: def.system, arm: arm.arm, reader, replicate: 0, effort: def.effort, context_sha256: x.context_sha256 };
    const aid = idOf(x);
    if (!answers.has(aid)) {
      if (!x.context) answers.append(answerRecord(id, { text: '', outcome: x.outcome, usage: { input: 0, output: 0, cache_read: 0, cache_write: 0 }, latency_ms: 0, provider_input_tokens: null }));
      else {
        const reading = await readPrompt(readerChat, meter, { reader, prompt: x.context.prompt, question_id: x.question.id, replicate: 0, effort: def.effort, key: `read:${aid.slice(0, 16)}`, outcome: x.outcome });
        if (reading.budget !== undefined) {
          if (reading.payload) appendAnswer(answerRecord(id, reading.payload), reading.budget);
          stopped = `budget: ${reading.budget.slice(0, 200)}`;
          return;
        }
        const pack = { delivered: x.context.meta.delivered } as PackedContext;
        appendAnswer(answerRecord(id, reading.payload!), reading.error, reading.error === undefined ? pack : null, reading.final);
      }
    }
    const a = answers.get(aid);
    if (!a || !JUDGED.has(a.outcome)) return;
    for (const j of planned) {
      if (judgedBy(aid, j.judge)) continue;
      const r = await meter.around('judge', `judge:${aid.slice(0, 16)}:${j.judge}`, 'judge', () => judgeAnswer(judgeChat, instrument, x.question, a.text, { judge: j.judge, judgeReplicate: 0, maxAttempts, ...(j.settings ? { settings: j.settings } : {}), ...(j.view ? { view: j.view } : {}) }));
      if (r.error !== undefined) { if (/budget/i.test(String((r.error as Error).message))) stopped = `budget: ${String((r.error as Error).message).slice(0, 200)}`; return; }
      judgments.append({ answer_id: aid, ...r.value!, instrument_id: j.instrument_id });
    }
  };
  const needs = (x: PlannedRead) => { const a = answers.get(idOf(x)); return !a || (JUDGED.has(a.outcome) && !judged(a.answer_id)); };
  for (let pass = 0; pass < maxAttempts && !stopped; pass++) {
    const todo = pass === 0 ? plan : plan.filter(needs);
    if (!todo.length) break;
    for (const x of todo) { if (stopped) break; await one(x); }
  }

  const order = new Map(plan.map((x, i) => [idOf(x), i]));
  const all = answers.all().sort((a, b) => (order.get(a.answer_id) ?? 0) - (order.get(b.answer_id) ?? 0));
  const canonical = new Map(judgments.all().filter(j => j.instrument_id === instrument.id && j.judge_replicate === 0).map(j => [j.answer_id, j]));
  const scores = all.map(a => canonical.get(a.answer_id)?.score).filter((s): s is number => typeof s === 'number');
  const view = planned.find(j => j.view === 'gating');
  const viewScores = view ? all.map(a => judgments.all().find(j => j.answer_id === a.answer_id && j.instrument_id === view.instrument_id && j.judge_replicate === 0)?.score).filter((s): s is number => typeof s === 'number') : [];
  const mean = (xs: number[]) => xs.length ? Math.round(xs.reduce((s, x) => s + x, 0) / xs.length * 1e6) / 1e6 : null;
  const outcomes: Record<string, number> = {};
  for (const a of all) outcomes[a.outcome] = (outcomes[a.outcome] ?? 0) + 1;
  const unjudged = all.filter(a => JUDGED.has(a.outcome) && !judged(a.answer_id)).length;
  const status = !stopped && all.length === plan.length && !unjudged ? 'complete' as const : 'partial' as const;
  const spent = existsSync(meters) ? readFileSync(meters, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as MeterLine) : [];
  const usd = (phase: MeterLine['phase']) => Math.round(spent.filter(m => m.phase === phase).reduce((s, m) => s + m.usd, 0) * 1e6) / 1e6;
  const sum = (k: keyof AnswerRecord['usage']) => all.reduce((s, a) => s + a.usage[k], 0);
  const receipt = {
    schema: REREAD_RECEIPT_SCHEMA, cell_id: cellId, run_status: status, stopped, keyless: p.keyless,
    source: { cell: def.id, manifest: p.manifest, arm: arm.id, arm_cell_id: arm.cell_id, config_sha256: p.verify.source_config_sha256, config_sha256s: [...new Set(p.verify.sources.map(s => s.config_sha256))].sort(), contexts: p.verify.sources.map(s => ({ sha256: s.contexts_sha256, records: s.contexts_records, arm_records: s.arm_records })) },
    ...(p.half ? { half: { plan: p.half.id, half: p.half.half, units: p.half.units } } : {}),
    set: arm.set, benchmark: def.benchmark, split: def.split, block: def.block, dataset: p.dataset,
    system: { kind: def.system, configuration: def.configuration },
    arm: { id: arm.id, arm: arm.arm, mode: arm.mode, policy: arm.policy, budget: arm.budget, label: arm.label },
    readers: [reader], reader_replicates: {}, effort: def.effort, max_tokens: readerMaxTokens(reader),
    instrument: { id: instrument.id, sha256: instrument.sha256, judge: p.gating || def.descriptive_view === false ? null : instrument.canonical_judge },
    frontier: view ? { per_reader: true, judge_by_reader: { [reader]: view.judge }, instrument_ids: [view.instrument_id] } : null,
    verify: p.verify.counts,
    ...(p.verify.dataset ? { dataset: p.verify.dataset } : {}),
    counts: { answers: all.length, answers_promised: plan.length, judgments: judgments.size, unjudged, outcomes, truncated: all.filter(a => a.truncated).length },
    per_reader_mean: { [reader]: mean(scores) },
    ...(view ? { per_reader_frontier_mean: { [reader]: mean(viewScores) } } : {}),
    usage: { input: sum('input'), output: sum('output'), cache_read: sum('cache_read'), cache_write: sum('cache_write') },
    spend: { source: opts.providerProxy ? 'metering proxy' : null, reader_usd: usd('reader'), judge_usd: usd('judge') },
    lease: opts.lease ? { usd: opts.lease.usd, ...(existsSync(opts.lease.usageLog) ? usageSplit(opts.lease.usageLog) : {}) } : null,
    files: { answers: 'answers.ndjson', judgments: 'judgments.ndjson', verify: '../../verify.json' },
  };
  writeFileSync(join(dir, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
  return { cell_id: cellId, dir, status, stopped, receipt };
}

/**
 * The re-read's lease on the add-on's own ledger. Each lease opens its own run and raises that ledger's cap by its own
 * amount, so the cap A6 sets on all the leases together is checked here: a lease that would take the ledger's committed
 * spend (open reservations included) past `capUsd` is refused before it opens. A lease still open under the same run id
 * re-attaches: its own spend was inside its amount when it opened, so only the rest of the ledger's spend is added to it.
 */
export function openRereadLease(o: { runId: string; leaseUsd: number; ledgerPath: string; capUsd: number; runner?: string }): BudgetRun {
  const status = existsSync(ledgerPaths(o.ledgerPath).ledger) ? ledgerStatus({ ledgerPath: o.ledgerPath, runId: o.runId }) : null;
  const spent = status ? status.totals.committed_usd - (status.run && !status.run.finished_at ? status.run.committed_usd : 0) : 0;
  if (!(o.capUsd > 0) || spent + o.leaseUsd > o.capUsd + 1e-9) throw refuse({ code: 'USAGE', message: `a $${o.leaseUsd.toFixed(2)} lease on ${o.ledgerPath}, which holds $${spent.toFixed(2)} committed, would pass its $${o.capUsd.toFixed(2)} ceiling`,
    why: 'every re-read lease of the add-on ledger shares one ceiling (A6: $100), and a refused lease sends nothing', fix: { next: 'ask_user', user_message: 'the re-reads would pass their preregistered ceiling; tell GBEV-3 before any more run' } });
  return BudgetRun.openLease({ runId: o.runId, leaseUsd: o.leaseUsd, ledgerPath: o.ledgerPath, runner: o.runner ?? 'q1-reread-cell' });
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const one = (n: string) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const sources = argv.flatMap((a, i) => (a === '--source' && argv[i + 1] ? [argv[i + 1]] : []));
  const [cellArg, armArg, reader, outArg, ledger, runId, leaseUsd, ledgerCap] = [one('--cell'), one('--arm'), one('--reader'), one('--out'), one('--budget-ledger'), one('--run-id'), Number(one('--lease-usd')), Number(one('--ledger-cap-usd'))];
  if (!cellArg || !armArg || !sources.length || !reader || !outArg || !ledger || !runId || !(leaseUsd > 0) || !(ledgerCap > 0)) {
    console.error(`usage: ${FRONT.join(' ')} --cell <source cell id> --arm <arm id> --source <out>/runs/<cell id>... --reader <provider:model> --out <dir> --budget-ledger <file> --run-id <id> --lease-usd <n> --ledger-cap-usd <n> [--manifest q1|f6|rs1|bg1|bg1c|bg1c2] [--half 1|2] (--keyless-upstream <url> | --paid-window <unit> --window-cap-usd <n>)`);
    process.exit(2);
  }
  let keyless: string | null;
  try { keyless = keylessUpstreamArg(argv); }
  catch (e) { console.error((e as Error).message); process.exit(2); }
  const windowCap = Number(one('--window-cap-usd'));
  if (!keyless && (!one('--paid-window') || !(windowCap > 0))) { console.error('a re-read without --keyless-upstream spends real keys, so it needs --paid-window <unit> and --window-cap-usd <n> from the granted paid window'); process.exit(2); }
  if (!keyless && ledgerCap > windowCap) { console.error(`--ledger-cap-usd ${ledgerCap} is above the paid window's cap of ${windowCap}; the ledger cap never exceeds the window`); process.exit(2); }
  if (keyless) for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'PARTICLE_API_KEY', 'VOYAGE_API_KEY']) delete process.env[k];
  const manifest = one('--manifest') as CellManifestId | undefined;
  const halfArg = one('--half');
  if (halfArg !== undefined && halfArg !== '1' && halfArg !== '2') { console.error(`--half takes 1 or 2, not ${halfArg}`); process.exit(2); }
  try {
    const def = findCell(cellArg, undefined, manifest);
    const stage1 = manifest === 'rs1' && def.block === 'RS1-S1' ? loadRS1Manifest().stage1_reread_cap_usd : null;
    if (stage1 !== null && ledgerCap > stage1 + 1e-9) throw refuse({ code: 'USAGE', message: `a $${ledgerCap.toFixed(2)} --ledger-cap-usd for stage 1 re-read ${def.id} is above the $${stage1.toFixed(2)} stage 1 keeps for its re-reads`,
      why: 'stage 1\'s $60 cap covers the dry-run campaign and its particle-1 re-reads together: the campaign is capped at $60 less the re-reads\' estimate, and the re-reads share one ledger capped at that estimate', fix: { next: 'run', user_message: `rerun with --ledger-cap-usd ${stage1.toFixed(2)} or less, on the one ledger every stage 1 re-read shares` } });
    const arm = rereadArm(def, armArg);
    const out = resolve(outArg);
    const keys = rereadKeys(def, !!keyless, process.env, reader);
    const prepared = prepareReread(def, arm, { sources, reader, out, manifest, keyless: !!keyless, ...(halfArg ? { half: Number(halfArg) as 1 | 2 } : {}) });
    const [cellToken, controlToken] = [randomUUID(), randomUUID()];
    Object.assign(process.env, { SHOOTOUT_CELL_TOKEN: cellToken, SHOOTOUT_PROXY_CONTROL_TOKEN: controlToken });
    const lease = openRereadLease({ runId, leaseUsd, ledgerPath: resolve(ledger), capUsd: ledgerCap });
    const usageLog = join(out, 'usage.ndjson');
    const proxy = new MeteringProxy({ ...(keyless ? { upstream: keylessUpstream(keyless) } : {}), cellToken, controlToken,
      policy: { lease, usageLog, env: keys, routeCaps: { caps: rereadRouteCaps(prepared), slots: { ...DEFAULT_ROUTE_CLASSES }, defaultClass: 'extraction' } } });
    proxy.start();
    try {
      const res = await runReread(prepared, { providerProxy: `http://127.0.0.1:${proxy.port}`, lease: { usd: leaseUsd, usageLog } });
      const r = res.receipt as { counts: unknown; lease: unknown; per_reader_mean: unknown; effort: string; max_tokens: number };
      console.log(JSON.stringify({ cell: res.cell_id, status: res.status, stopped: res.stopped, keyless: !!keyless, verify: prepared.verify.counts, contexts_sha256: prepared.verify.sources.map(s => s.contexts_sha256),
        effort: r.effort, max_tokens: r.max_tokens, counts: r.counts, per_reader_mean: r.per_reader_mean, lease: r.lease }, null, 2));
      process.exitCode = res.status === 'complete' ? 0 : 4;
    } finally {
      proxy.stop();
      lease.close();
    }
  } catch (e) {
    if (e instanceof ScoreboardError) { process.stderr.write(renderMessage(e.op) + '\n'); process.exit(exitCodeOf(e.op)); }
    throw e;
  }
}
