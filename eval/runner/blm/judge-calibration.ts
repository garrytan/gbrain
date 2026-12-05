/**
 * R138 judge calibration for the bitter-lesson-memory S8 prose judges (gpt-6.2-astra on Anthropic and Google rows,
 * gemini-4-neon on OpenAI rows), checked by a model panel, not people.
 *
 *   bun eval/runner/blm/judge-calibration.ts items --sources <dir,...> --worlds <dir,...> --out <dir>
 *   bun eval/runner/blm/judge-calibration.ts label --out <dir> --budget-ledger <file> --budget-usd <n>
 *       --paid-window <unit> --window-cap-usd <n> [--xai-votes <file>]
 *
 * `items` reads every saved reader submission (submissions.ndjson) in the source run folders, keeps the S8 free-text
 * answers the scorer would send to the prose judge (judge_eligible: answered, structurally valid, no exact canonical or
 * alias match) and writes them as blind panel items (items.jsonl: question, reference answer, submitted answer; the arm
 * and reader stay in meta.jsonl) plus the panel prompt of each item (prompts.jsonl) for a voter without an API route.
 * It makes no call.
 *
 * `label` checks each judge on the items it may grade (reader family other than its own): the judge's verdicts come
 * from makeBlmProseJudge, the exact judge the paid runner uses, and the panel is panelFor(judge, 'family',
 * { minFamilies: 3 }) labelling every item blind. Votes from a seated voter with no API route (xai:grok-4.7) are read from
 * --xai-votes ({"id", "text"} lines); a missing one is a failed vote. Every API call goes through the paid-request guard
 * on the given ledger. Verdicts and votes are cached in the out folder, so a rerun sends only what it lacks.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { BudgetRun, installPaidRequestGuard } from '../budget-ledger.ts';
import { paidWindowArgs } from '../paid-arm.ts';
import type { AgentAnswer } from '../systems/file-agent.ts';
import { cohenKappa } from '../stats/agreement.ts';
import { CANT_TELL, familyOf, labelWithPanel, panelFor, panelJudgeCheck, panelPrompt, type PanelItem, type PanelMember, type PanelTask, type Voter } from '../stats/panel.ts';
import { cachedVoter, flag } from '../stats/panel-run.ts';
import { makeBlmProseJudge } from './run.ts';
import { scoreBlmAnswer } from './scorer.ts';
import type { BlmQuestion, BlmWorld } from './types.ts';

export const JUDGES = ['openai:gpt-6.2-astra', 'gemini:gemini-4-neon'] as const;
export const CLASSES = ['correct', 'incorrect'] as const;
export const MIN_PER_CLASS = 10;
export const SEED = 20261203;
export const PANEL_OPTIONS = { minFamilies: 3 } as const;
export const TASK: PanelTask = {
  instructions: [
    'Decide whether the answer to label conveys the same core factual answer as the reference answer to the question.',
    'Wording, extra correct detail and paraphrase do not matter; a missing, wrong or contradictory core fact makes it incorrect.',
  ].join(' '),
  labels: [...CLASSES],
};

interface ItemMeta { id: string; source: string; world_id: string; question_id: string; arm: string; reader: string; reader_family: string }
interface SavedSubmission { reader: string; arm: string; question_id: string; stratum: string; answer: AgentAnswer }

const readLines = <T>(path: string): T[] => existsSync(path)
  ? readFileSync(path, 'utf8').split('\n').filter(l => l.trim()).map(l => JSON.parse(l) as T)
  : [];

function answerText(answer: AgentAnswer): string {
  const sub = answer.blm_submission;
  return [`canonical_value: ${JSON.stringify(sub?.canonical_value ?? null)}`, `answer: ${sub?.answer_prose ?? ''}`].join('\n');
}

function referenceText(q: BlmQuestion): string {
  return q.acceptable_aliases?.length ? `${q.canonical_answer} (also accepted: ${q.acceptable_aliases.join('; ')})` : String(q.canonical_answer);
}

export async function buildItems(sources: readonly string[], worldDirs: readonly string[]): Promise<{ items: PanelItem[]; meta: ItemMeta[]; inputs: Array<{ id: string; question: BlmQuestion; answer: AgentAnswer }> }> {
  const worlds = new Map<string, BlmWorld>();
  const worldFor = (worldId: string): BlmWorld => {
    const hit = worlds.get(worldId);
    if (hit) return hit;
    const path = worldDirs.map(d => join(d, `${worldId}.json`)).find(existsSync);
    if (!path) throw new Error(`no world file for ${worldId} in ${worldDirs.join(', ')}`);
    const w = JSON.parse(readFileSync(path, 'utf8')) as BlmWorld;
    worlds.set(worldId, w);
    return w;
  };
  const items: PanelItem[] = [], meta: ItemMeta[] = [], inputs: Array<{ id: string; question: BlmQuestion; answer: AgentAnswer }> = [];
  const seen = new Set<string>();
  for (const source of sources) {
    const latest = new Map<string, SavedSubmission>();
    for (const s of readLines<SavedSubmission>(join(source, 'submissions.ndjson'))) latest.set(`${s.reader}\0${s.arm}\0${s.question_id}`, s);
    for (const s of [...latest.values()].sort((a, b) => `${a.question_id}${a.arm}${a.reader}`.localeCompare(`${b.question_id}${b.arm}${b.reader}`))) {
      if (s.stratum !== 'S8') continue;
      const worldId = s.question_id.replace(/-S\d+-\d+$/, '');
      const q = worldFor(worldId).questions.find(x => x.question_id === s.question_id);
      if (!q || q.answer_kind !== 'free_text') continue;
      const score = await scoreBlmAnswer(q, s.answer);
      if (!score.judge_eligible) continue;
      const id = createHash('sha256').update([source, s.reader, s.arm, s.question_id].join('\0')).digest('hex').slice(0, 16);
      if (seen.has(id)) continue;
      seen.add(id);
      items.push({ id, question: q.prompt, reference: referenceText(q), answer: answerText(s.answer) });
      meta.push({ id, source, world_id: worldId, question_id: q.question_id, arm: s.arm, reader: s.reader, reader_family: familyOf(s.reader) });
      inputs.push({ id, question: q, answer: s.answer });
    }
  }
  return { items, meta, inputs };
}

function fileVoter(path: string | undefined): Voter {
  const texts = new Map(readLines<{ id: string; text: string }>(path ?? '').map(v => [v.id, v.text]));
  return async (member, _prompt, item) => {
    const text = texts.get(item.id);
    if (text === undefined) throw new Error(`no ${member.model} vote for item ${item.id}`);
    return text;
  };
}

async function label(argv: readonly string[], out: string): Promise<void> {
  const ledgerPath = flag(argv, '--budget-ledger');
  const budgetUsd = Number(flag(argv, '--budget-usd'));
  const window = paidWindowArgs(argv);
  if (!ledgerPath || !(budgetUsd > 0)) throw new Error('label needs --budget-ledger <file> and --budget-usd <n>');
  if (!window) throw new Error('label spends real keys, so it needs --paid-window <unit> and --window-cap-usd <n>');
  if (budgetUsd > window.cap_usd) throw new Error(`--budget-usd ${budgetUsd} is above paid window ${window.unit}'s cap`);
  const items = readLines<PanelItem>(join(out, 'items.jsonl'));
  const meta = new Map(readLines<ItemMeta>(join(out, 'meta.jsonl')).map(m => [m.id, m]));
  const subs = new Map<string, { q: BlmQuestion; answer: AgentAnswer }>(readLines<{ id: string; question: BlmQuestion; answer: AgentAnswer }>(join(out, 'judge-inputs.jsonl')).map(r => [r.id, { q: r.question, answer: r.answer }]));
  const xai = fileVoter(flag(argv, '--xai-votes'));
  const api = cachedVoter(out, null, TASK.labels);
  const voter: Voter = (member: PanelMember, prompt, item) => member.family === 'xai' ? xai(member, prompt, item) : api.voter(member, prompt, item);
  const run = BudgetRun.open({ runner: 'blm-judge-calibration', budgetUsd, ledgerPath });
  const guard = installPaidRequestGuard(run);
  const checks: Record<string, unknown> = {};
  try {
    for (const judge of JUDGES) {
      const eligible = items.filter(i => meta.get(i.id)!.reader_family !== familyOf(judge));
      const verdictPath = join(out, `verdicts-${judge.replace(/[^a-z0-9.-]+/gi, '_')}.jsonl`);
      const verdicts = new Map(readLines<{ id: string; label: string }>(verdictPath).map(v => [v.id, v.label]));
      const judgeFn = makeBlmProseJudge(judge, ((url, init) => globalThis.fetch(url, init)) as typeof fetch, process.env);
      for (const item of eligible) {
        if (verdicts.has(item.id) || guard.exhausted) continue;
        const input = subs.get(item.id)!;
        try {
          const v = await judgeFn({ question: input.q, submission: input.answer.blm_submission! });
          const lbl = v.pass ? 'correct' : 'incorrect';
          verdicts.set(item.id, lbl);
          appendFileSync(verdictPath, JSON.stringify({ id: item.id, label: lbl, reason: v.reason }) + '\n');
        } catch (e) {
          console.error(`[blm-judge-calibration] ${judge} no verdict on ${item.id}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      const { voters, labels } = await labelWithPanel({ judge, task: TASK, items: eligible, voter, seed: SEED, panelOptions: PANEL_OPTIONS });
      const check = panelJudgeCheck({ judge, panelOptions: PANEL_OPTIONS, voters, labels, verdicts, classes: CLASSES, minPerClass: MIN_PER_CLASS });
      const perArm: Record<string, unknown> = {};
      for (const arm of [...new Set(eligible.map(i => meta.get(i.id)!.arm))].sort()) {
        const decided = labels.filter(l => l.label !== CANT_TELL && verdicts.has(l.id) && meta.get(l.id)!.arm === arm);
        const k = cohenKappa(decided.map(l => l.label), decided.map(l => verdicts.get(l.id)!), { classes: CLASSES, minPerClass: 1 });
        perArm[arm] = { counted: decided.length, agree: decided.filter(l => l.label === verdicts.get(l.id)).length, kappa: k.kappa ?? null, refusal: k.refusal ? k.reason : null };
      }
      const panelClasses = Object.fromEntries([...CLASSES, CANT_TELL].map(c => [c, labels.filter(l => l.label === c).length]));
      checks[judge] = { ...check, panel_label_counts: panelClasses, per_arm: perArm, panel_families: [...new Set(voters.map(v => v.family))] };
      writeFileSync(join(out, `labels-${judge.replace(/[^a-z0-9.-]+/gi, '_')}.json`), JSON.stringify(labels, null, 2) + '\n');
      console.log(`[blm-judge-calibration] ${judge}: passes=${check.passes} counted=${check.counted} kappa=${check.kappa.kappa?.toFixed(3) ?? 'n/a'} drop=${(check.drop_rate * 100).toFixed(1)}% failures=${JSON.stringify(check.failures)}`);
    }
  } finally {
    guard.uninstall();
    run.close();
  }
  const receipt = {
    schema_version: 'blm-judge-calibration/v1',
    checked_by: 'model_panel',
    disclosure: 'checked by a model panel, not people',
    task: TASK,
    seed: SEED,
    min_per_class: MIN_PER_CLASS,
    items: items.length,
    items_sha256: createHash('sha256').update(readFileSync(join(out, 'items.jsonl'))).digest('hex'),
    budget_run_id: run.runId,
    paid_window: window.unit,
    checks,
    passed: JUDGES.every(j => (checks[j] as { passes?: boolean } | undefined)?.passes === true),
  };
  writeFileSync(join(out, 'calibration.json'), JSON.stringify(receipt, null, 2) + '\n');
  console.log(`[blm-judge-calibration] passed=${receipt.passed} -> ${join(out, 'calibration.json')}`);
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const out = resolve(flag(argv, '--out') ?? '');
  if (!flag(argv, '--out')) throw new Error('--out <dir> is required');
  mkdirSync(out, { recursive: true });
  if (argv[0] === 'items') {
    const sources = (flag(argv, '--sources') ?? '').split(',').filter(Boolean).map(s => resolve(s));
    const worldDirs = (flag(argv, '--worlds') ?? '').split(',').filter(Boolean).map(s => resolve(s));
    const { items, meta, inputs } = await buildItems(sources, worldDirs);
    writeFileSync(join(out, 'judge-inputs.jsonl'), inputs.map(i => JSON.stringify(i)).join('\n') + '\n');
    writeFileSync(join(out, 'items.jsonl'), items.map(i => JSON.stringify(i)).join('\n') + '\n');
    writeFileSync(join(out, 'meta.jsonl'), meta.map(m => JSON.stringify(m)).join('\n') + '\n');
    writeFileSync(join(out, 'prompts.jsonl'), items.map(i => JSON.stringify({ id: i.id, prompt: panelPrompt(TASK, i) })).join('\n') + '\n');
    const byFamily: Record<string, number> = {};
    for (const m of meta) byFamily[m.reader_family] = (byFamily[m.reader_family] ?? 0) + 1;
    console.log(JSON.stringify({ items: items.length, by_reader_family: byFamily }));
  } else if (argv[0] === 'label') {
    await label(argv, out);
  } else {
    throw new Error('usage: judge-calibration.ts items|label ...');
  }
}
