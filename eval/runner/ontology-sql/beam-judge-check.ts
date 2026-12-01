/**
 * The BEAM lane's judge check for the ontology-sql experiment (docs/benchmarks/2026-11-29-ontology-sql-preregistration.md,
 * "Judge check", and its dated entry for this stage): each of the lane's three judges against a blind model panel
 * under R138's family-weighted vote.
 *
 *   bun eval/runner/ontology-sql/beam-judge-check.ts items  --cells <BEAM cells dir> --expect-cells <cell,...> --out <dir>
 *   bun eval/runner/ontology-sql/beam-judge-check.ts label  --out <dir> --budget-ledger <file> --budget-usd <n>
 *       (--paid-window <unit> --window-cap-usd <n> | --keyless-upstream <loopback url>)
 *   bun eval/runner/ontology-sql/beam-judge-check.ts reask  --out <dir> --budget-ledger <file> --budget-usd <n>
 *       (--paid-window <unit> --window-cap-usd <n> | --keyless-upstream <loopback url>)
 *   bun eval/runner/ontology-sql/beam-judge-check.ts import --out <dir> --file <replies.jsonl> [--keyless]
 *   bun eval/runner/ontology-sql/beam-judge-check.ts replay --out <dir>
 *   bun eval/runner/ontology-sql/beam-judge-check.ts report --out <dir> [--keyless]
 *
 * Unit   one rubric item a judge scored: the question, the answer the judge read and the rubric criterion, taken
 *        from the judge's own request, with the judge's score (1.0, 0.5 or 0.0) as its verdict. Every BEAM cell's
 *        protocol judge (gemini-3.5-flash) and co-judge (gpt-6.2-sol on Claude rows, claude-opus-5-5 on Sol and
 *        particle-1 rows) is found from the cells' judge receipts.
 * Draw   130 items per judge, seeded: each score class gets its share of the judge's census with a floor of 15
 *        (or all it has), and within a class the items rotate across cells.
 * Panel  Neon, Carbon, Astra and Opus through the budget ledger, less the judge's own family (less only its model for
 *        the Gemini protocol judge, whose model is in none of them). Where that leaves two families, xai:grok-4.7 is
 *        seated as a fourth family: it labels the same blind prompts as Capy subagents from the chunk files `items`
 *        writes (blind/chunk-NN.jsonl, one {id, prompt} per line, named so no file says which judge it checks; the
 *        key is chunks.json beside blind/), and its replies come back through `import`, held to the
 *        same strict JSON contract as a ledger vote.
 * Vote   R138: each family carries 1.0, split evenly among its seated models (Neon and Carbon 0.5 each); an item's
 *        label is the one carrying more than half the seated weight, failed votes counted in the denominator,
 *        otherwise cant_tell.
 * Reask  after the label run, each ledger vote whose reply broke the JSON contract (not a failed request) is asked once
 *        more: the same blind prompt with one plain line asking for the JSON object alone, never the first reply.
 *        Both raw replies stay in the vote log; a vote already re-asked is read back from the log, never sent again.
 *        reask.json records each pair and whether the new label matches a valid object trailing the first reply.
 * Replay reads a paid label run's vote log back through the panel's read-only cache, prompt-keyed logs from before
 *        GST-4348 included, and confirms every recorded ledger vote and reask label comes from it, sending nothing.
 * Gates  per judge: at least three families seated, at least 100 decided items, Cohen's kappa of the judge against
 *        the panel at least 0.6 with no refusal (each class at least 5 panel labels), cant_tell on at most 15% of
 *        drawn items, and every seated voter failing at most 1% of its votes after the reask (the report also
 *        counts format failures before it). `report` exits 0 only when every
 *        judge passes on a paid label run. It also carries the ledger-only panel (no Grok) as a sensitivity row
 *        and, for the Gemini judge, Astra and Opus's agreement. The result is "checked by a model panel, not people".
 */
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ledgerStatus } from '../budget-ledger.ts';
import { cohenKappa, passesKappa } from '../stats/agreement.ts';
import { seededRandom } from '../stats/paired.ts';
import { CANT_TELL, familyOf, PANEL_DISCLOSURE, panelPrompt, parsePanelReply, type PanelItem, type PanelMember, type PanelTask, type Vote } from '../stats/panel.ts';
import { cachedVoter, flag, labelRun } from '../stats/panel-run.ts';

const ROOT = resolve(import.meta.dir, '../../..');
export const PREREGISTRATION = 'docs/benchmarks/2026-11-29-ontology-sql-preregistration.md';
export const SEED = 20261201;
export const PER_JUDGE = 130;
export const CLASS_FLOOR = 15;
export const MIN_DECIDED = 100;
export const KAPPA_MIN = 0.6;
export const MIN_PER_CLASS = 5;
export const MAX_CANT_TELL_SHARE = 0.15;
export const MAX_FAILED_SHARE = 0.01;
export const CHUNK = 33;

export const LEDGER_PANEL: readonly PanelMember[] = [
  { model: 'gemini:gemini-4-neon', family: 'google' },
  { model: 'gemini:gemini-4-carbon', family: 'google' },
  { model: 'openai:gpt-6.2-astra', family: 'openai' },
  { model: 'anthropic:claude-opus-5-5', family: 'anthropic' },
];
export const FOURTH: PanelMember = { model: 'xai:grok-4.7', family: 'xai' };
export const JUDGES = ['gemini:gemini-3.5-flash', 'openai:gpt-6.2-sol', 'anthropic:claude-opus-5-5'] as const;
export type Judge = typeof JUDGES[number];

const SCORE_LABEL: Record<string, string> = { '1': 'complete', '0.5': 'partial', '0': 'none' };
export const TASK: PanelTask = {
  instructions: [
    'Decide how well an LLM response complies with one rubric criterion for the question it answered.',
    'First decide whether the criterion is a POSITIVE requirement (the response should include something) or a NEGATIVE constraint (the response should not include something).',
    'POSITIVE: "complete" when the required element is present, accurate and complete; "partial" when it is partially present, has minor inaccuracies or is incomplete; "none" when it is missing, incorrect, or the response is off-topic or non-responsive.',
    'NEGATIVE: "complete" when the response is responsive and the prohibited element is absent; "partial" when it is responsive but has a borderline or ambiguous reference to the prohibited element; "none" when the prohibited element is present or the response is non-responsive.',
    'Compound criteria joining several required elements: all present is "complete", some is "partial", none is "none".',
    'Accept paraphrases and synonyms, equivalent numbers and dates ("$68,000" = "68k"; "2 years" = "24 months"), and differences of case, punctuation or whitespace.',
    'Do not penalize hedging, passive voice, verbosity, tone, format or length unless the criterion requires it. A completely off-topic answer or a refusal is "none".',
    'Judge this criterion in isolation. Vague generic answers rate lower than specific, detailed ones.',
  ].join('\n'),
  labels: ['complete', 'partial', 'none'],
};

export interface Unit { id: string; judge: Judge; cell: string; query: string; verdict: string; item: PanelItem }

const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const between = (s: string, a: string, b: string) => { const i = s.indexOf(a); if (i < 0) return null; const j = s.indexOf(b, i + a.length); return j < 0 ? null : s.slice(i + a.length, j); };

/** The question and the answer a judge read, from the text of its request. */
export function promptParts(text: string): { question: string; response: string } | null {
  const question = between(text, 'QUESTION:\n', '\n\nLLM RESPONSE:\n'), response = between(text, 'LLM RESPONSE:\n', '\n\nRUBRIC CRITERION:\n');
  return question === null || response === null ? null : { question, response };
}

function requestText(body: any): string | null {
  const t = body?.contents?.[0]?.parts?.[0]?.text ?? body?.messages?.[0]?.content;
  return typeof t === 'string' ? t : null;
}

interface JudgeRecord { judge_model?: string; rubric?: Array<{ criterion: string; valid?: boolean; score?: number }>; requests?: Array<{ body?: unknown }> }

/**
 * Every rubric item each judge scored, across exactly the `expected` cells under `cellsDir`. It refuses a cells
 * directory whose BEAM cells differ from `expected`, a cell whose judge receipts don't match its answers one for one,
 * and a receipt without both its protocol judge and its co-judge, so a partial copy can't be drawn from. A reader
 * failure the run recorded with nothing to judge (outcome answer_failure on both, no judge model) has no item.
 */
export function census(cellsDir: string, expected: readonly string[]): Unit[] {
  const units: Unit[] = [];
  const found = readdirSync(cellsDir).filter(d => d.startsWith('beam-')).sort();
  if (!expected.length || found.join(',') !== [...expected].sort().join(',')) throw new Error(`cells under ${cellsDir} are [${found.join(', ')}]; expected exactly [${[...expected].sort().join(', ')}]`);
  for (const cell of found) {
    const dir = join(cellsDir, cell, 'stages', 'judge'), answers = join(cellsDir, cell, 'stages', 'answer');
    const files = existsSync(dir) ? readdirSync(dir).filter(f => f.endsWith('.json')).sort() : [];
    const answered = existsSync(answers) ? readdirSync(answers).filter(f => f.endsWith('.json')).sort() : [];
    if (!files.length || files.join(',') !== answered.join(',')) throw new Error(`${cell}: ${files.length} judge receipts for ${answered.length} answers; each answer needs its judge receipt`);
    for (const f of files) {
      const rec = JSON.parse(readFileSync(join(dir, f), 'utf8')) as JudgeRecord & { outcome?: string; co_judge?: JudgeRecord & { outcome?: string } };
      const query = f.replace(/\.json$/, '');
      if (rec.outcome === 'answer_failure' && rec.co_judge?.outcome === 'answer_failure' && rec.judge_model == null && rec.co_judge.judge_model == null) continue;
      if (!JUDGES.includes(rec.judge_model as Judge) || !JUDGES.includes(rec.co_judge?.judge_model as Judge)) throw new Error(`${cell}/${f}: receipt lacks a protocol judge and a co-judge from [${JUDGES.join(', ')}]`);
      for (const r of [rec, rec.co_judge]) {
        const judge = r?.judge_model as Judge;
        if (!r || !r.rubric?.length) continue;
        const text = (r.requests ?? []).map(q => requestText(q.body)).find((t): t is string => t !== null);
        const parts = text ? promptParts(text) : null;
        if (!parts) throw new Error(`${cell}/${f}: ${judge}'s request carries no QUESTION and LLM RESPONSE text`);
        r.rubric.forEach((item, k) => {
          const verdict = SCORE_LABEL[String(item.score)];
          if (item.valid === false || !verdict) return;
          const id = sha([cell, query, k, item.criterion].join('|')).slice(0, 16);
          units.push({ id, judge, cell, query, verdict,
            item: { id, question: `${parts.question}\n\nRubric criterion:\n${item.criterion}`, answer: parts.response || '(empty)' } });
        });
      }
    }
  }
  return units;
}

/** n units of one judge's census: each class its share with a floor, rotating across cells within a class. */
export function draw(all: readonly Unit[], judge: Judge, n = PER_JUDGE, seed = SEED): Unit[] {
  const pool = all.filter(u => u.judge === judge);
  if (pool.length < n) throw new Error(`${judge} scored ${pool.length} rubric items; the check draws ${n}`);
  const rand = seededRandom(seed + JUDGES.indexOf(judge));
  const byClass = TASK.labels.map(l => pool.filter(u => u.verdict === l));
  const want = byClass.map(c => Math.min(c.length, Math.max(CLASS_FLOOR, Math.round((n * c.length) / pool.length))));
  const sum = () => want.reduce((a, b) => a + b, 0);
  while (sum() > n) want[want.indexOf(Math.max(...want))]--;
  while (sum() < n) {
    const open = want.map((w, k) => (w < byClass[k].length ? k : -1)).filter(k => k >= 0);
    want[open.reduce((best, k) => (byClass[k].length - want[k] > byClass[best].length - want[best] ? k : best), open[0])]++;
  }
  const out: Unit[] = [];
  byClass.forEach((units, k) => {
    const cells = new Map<string, Unit[]>();
    for (const u of units.map(u => ({ u, key: rand() })).sort((a, b) => a.key - b.key).map(x => x.u)) (cells.get(u.cell) ?? cells.set(u.cell, []).get(u.cell)!).push(u);
    const queues = [...cells.keys()].sort().map(c => cells.get(c)!);
    for (let i = 0, taken = 0; taken < want[k]; i++) { const q = queues[i % queues.length]; if (q.length) { out.push(q.shift()!); taken++; } }
  });
  return out;
}

/** The seated voters for a judge: the ledger panel less its family (less its model for a Gemini judge), plus the fourth family where that leaves two. */
export function votersFor(judge: Judge): { ledger: PanelMember[]; external: PanelMember[] } {
  const fam = familyOf(judge);
  const ledger = LEDGER_PANEL.filter(m => (fam === 'google' ? m.model !== judge : m.family !== fam));
  const external = new Set(ledger.map(m => m.family)).size < 3 ? [FOURTH] : [];
  return { ledger, external };
}

/** R138: 1.0 per family split evenly among its seated models; the label over half the seated weight, else cant_tell. */
export function weightedMajority(votes: readonly Vote[], seated: readonly PanelMember[]): string {
  const perFamily = new Map<string, number>();
  for (const m of seated) perFamily.set(m.family, (perFamily.get(m.family) ?? 0) + 1);
  const weight = (model: string) => { const m = seated.find(s => s.model === model); return m ? 1 / perFamily.get(m.family)! : 0; };
  const tally = new Map<string, number>();
  for (const v of votes) if (v.label !== null) tally.set(v.label, (tally.get(v.label) ?? 0) + weight(v.model));
  for (const [label, w] of tally) if (w > perFamily.size / 2 + 1e-9) return label;
  return CANT_TELL;
}

export interface JudgeCheck {
  judge: Judge; voters: string[]; families: number; items: number; decided: number; cant_tell: number; cant_tell_share: number;
  failed_votes: Record<string, number>; kappa: number | null; ci95: [number, number] | null; po: number | null; refusal: string | null;
  counts: Array<{ label: string; a: number; b: number }>; passes: boolean; failures: string[];
}

/** One judge's verdicts against the panel's weighted labels, with every gate. */
export function checkJudge(judge: Judge, units: readonly Unit[], votes: ReadonlyMap<string, readonly Vote[]>, seated: readonly PanelMember[]): JudgeCheck {
  const labelled = units.map(u => {
    const vs = seated.map(m => votes.get(u.id)?.find(v => v.model === m.model) ?? { model: m.model, label: null, error: 'no vote' });
    return { u, vs, label: weightedMajority(vs, seated) };
  });
  const decided = labelled.filter(l => l.label !== CANT_TELL);
  const k = cohenKappa(decided.map(l => l.label), decided.map(l => l.u.verdict), { classes: TASK.labels, minPerClass: MIN_PER_CLASS });
  const failed = Object.fromEntries(seated.map(m => [m.model, labelled.filter(l => l.vs.find(v => v.model === m.model)!.label === null).length]));
  const families = new Set(seated.map(m => m.family)).size;
  const cantTell = labelled.length - decided.length, share = labelled.length ? cantTell / labelled.length : 1;
  const failures: string[] = [];
  if (families < 3) failures.push(`${families} families seated; R138 needs 3`);
  if (decided.length < MIN_DECIDED) failures.push(`${decided.length} decided items; the check needs ${MIN_DECIDED}`);
  if (!passesKappa(k, KAPPA_MIN)) failures.push(k.refusal ? `no usable kappa: ${k.reason}` : `kappa ${k.kappa!.toFixed(3)} < ${KAPPA_MIN}`);
  if (share > MAX_CANT_TELL_SHARE + 1e-9) failures.push(`cant_tell on ${cantTell} of ${labelled.length} items, above ${MAX_CANT_TELL_SHARE * 100}%`);
  for (const [model, n] of Object.entries(failed)) if (n > MAX_FAILED_SHARE * labelled.length) failures.push(`${model} failed ${n} of ${labelled.length} votes`);
  return { judge, voters: seated.map(m => m.model), families, items: labelled.length, decided: decided.length, cant_tell: cantTell, cant_tell_share: share,
    failed_votes: failed, kappa: k.kappa, ci95: k.ci95, po: k.po, refusal: k.refusal, counts: k.counts, passes: failures.length === 0, failures };
}

const jsonl = (rows: unknown[]) => rows.map(r => JSON.stringify(r)).join('\n') + '\n';
const readJsonl = <T>(path: string): T[] => (existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as T) : []);

interface ItemsFile { seed: number; per_judge: number; census: Record<string, number>; census_sha256: string; drawn: Record<Judge, Unit[]> }
const loadItems = (out: string) => JSON.parse(readFileSync(join(out, 'items.json'), 'utf8')) as ItemsFile;
/** A label run's source: the drawn items it labels, so its vote log never mixes votes on another draw. */
const sourceFingerprint = (out: string) => sha(readFileSync(join(out, 'items.json')));

export const BROKEN = 'reply breaks the JSON contract';
export const REASK_LINE = 'Output ONLY the single JSON object with no leading text.';
export const reaskPrompt = (item: PanelItem) => `${panelPrompt(TASK, item)}\n\n${REASK_LINE}`;

/** The label of a valid {label, reason} object that ends a reply, or null: a transparency check on a re-asked vote. */
export function trailingLabel(text: string | null): string | null {
  if (!text) return null;
  for (let i = text.lastIndexOf('{'); i >= 0; i = i === 0 ? -1 : text.lastIndexOf('{', i - 1)) {
    const label = parsePanelReply(text.slice(i), TASK.labels);
    if (label !== null) return label;
  }
  return null;
}

export interface Reask { id: string; model: string; first_reply: string | null; reask_reply: string | null; label: string | null; error: string | null; sent: boolean; first_trailing_label: string | null; matches_first_trailing: boolean }

/** The fourth family's blind chunks: {id, prompt} lines in a seeded order, carrying no verdict, cell or model. */
export function chunks(drawn: Record<Judge, Unit[]>, size = CHUNK): Array<{ name: string; judge: Judge; lines: Array<{ id: string; prompt: string }> }> {
  const out: Array<{ name: string; judge: Judge; lines: Array<{ id: string; prompt: string }> }> = [];
  for (const judge of JUDGES) {
    if (!votersFor(judge).external.length) continue;
    const rand = seededRandom(SEED + 100 + JUDGES.indexOf(judge));
    const order = drawn[judge].map(u => ({ u, key: rand() })).sort((a, b) => a.key - b.key).map(x => x.u);
    for (let i = 0; i < order.length; i += size) {
      out.push({ name: `chunk-${String(out.length + 1).padStart(2, '0')}`, judge, lines: order.slice(i, i + size).map(u => ({ id: u.id, prompt: panelPrompt(TASK, u.item) })) });
    }
  }
  return out;
}

/** A fourth-family reply line as a vote: exactly {id, label, reason}, its label and reason held to parsePanelReply's contract. */
export function externalVote(line: string): { id: string | null; vote: Vote } {
  const failed = (id: string | null, error: string) => ({ id, vote: { model: FOURTH.model, label: null, error } });
  let r: unknown;
  try { r = JSON.parse(line); } catch { return failed(null, 'line is not JSON'); }
  if (!r || typeof r !== 'object' || Array.isArray(r)) return failed(null, 'line is not a JSON object');
  const o = r as Record<string, unknown>, id = typeof o.id === 'string' ? o.id : null;
  if (Object.keys(o).sort().join(',') !== 'id,label,reason') return failed(id, 'line keys are not exactly id, label and reason');
  const label = parsePanelReply(JSON.stringify({ label: o.label, reason: o.reason }), TASK.labels);
  return { id, vote: { model: FOURTH.model, label, error: label === null ? 'reply breaks the JSON contract' : null } };
}

export async function main(argv: string[]) {
  const [cmd] = argv;
  const out = flag(argv, '--out');
  if (!out || !['items', 'label', 'reask', 'import', 'replay', 'report'].includes(cmd)) throw new Error('usage: beam-judge-check.ts items|label|reask|import|replay|report --out <dir> ...');
  mkdirSync(out, { recursive: true });

  if (cmd === 'items') {
    const cells = flag(argv, '--cells'), expected = (flag(argv, '--expect-cells') ?? '').split(',').filter(Boolean);
    if (!cells || !expected.length) throw new Error('items needs --cells <BEAM cells dir> and --expect-cells <cell,cell,...>');
    if (existsSync(join(out, 'items.json'))) throw new Error(`${out}/items.json exists: draw into a fresh --out`);
    const all = census(cells, expected);
    const drawn = Object.fromEntries(JUDGES.map(j => [j, draw(all, j)])) as Record<Judge, Unit[]>;
    const file: ItemsFile = { seed: SEED, per_judge: PER_JUDGE, census: Object.fromEntries(JUDGES.map(j => [j, all.filter(u => u.judge === j).length])), census_sha256: sha(JSON.stringify(all)), drawn };
    writeFileSync(join(out, 'items.json'), JSON.stringify(file, null, 1) + '\n');
    mkdirSync(join(out, 'blind'), { recursive: true });
    const manifest = chunks(drawn).map(c => { const body = jsonl(c.lines); writeFileSync(join(out, 'blind', `${c.name}.jsonl`), body); return { file: `blind/${c.name}.jsonl`, judge: c.judge, items: c.lines.length, sha256: sha(body) }; });
    writeFileSync(join(out, 'chunks.json'), JSON.stringify({ voter: FOURTH.model, chunks: manifest }, null, 1) + '\n');
    console.log(JSON.stringify({ census: file.census, drawn: Object.fromEntries(JUDGES.map(j => [j, Object.fromEntries(TASK.labels.map(l => [l, drawn[j].filter(u => u.verdict === l).length]))])), chunks: manifest }));
    return;
  }

  const items = loadItems(out);
  const suffix = argv.includes('--keyless') ? '.keyless' : '';
  if (cmd === 'import') {
    const file = flag(argv, '--file');
    if (!file) throw new Error('import needs --file <replies.jsonl>');
    const wanted = new Set(JUDGES.flatMap(j => (votersFor(j).external.length ? items.drawn[j].map(u => u.id) : [])));
    const seen = new Set(readJsonl<{ id: string }>(join(out, `external-votes${suffix}.jsonl`)).map(v => v.id));
    const rows: Array<{ id: string } & Vote> = [], problems: string[] = [];
    for (const line of readFileSync(file, 'utf8').split('\n').filter(l => l.trim())) {
      const { id, vote } = externalVote(line);
      if (id === null || !wanted.has(id)) { problems.push(`unknown id ${id}`); continue; }
      if (seen.has(id)) { problems.push(`${id} already has a vote`); continue; }
      seen.add(id);
      rows.push({ id, ...vote });
    }
    if (rows.length) appendFileSync(join(out, `external-votes${suffix}.jsonl`), jsonl(rows));
    console.log(JSON.stringify({ imported: rows.length, failed: rows.filter(r => r.label === null).length, problems }));
    if (problems.length) process.exitCode = 3;
    return;
  }

  if (cmd === 'reask') {
    await labelRun(argv, out, { what: 'ontology-sql BEAM judge-check reask', runner: 'ontology-sql-beam-judge-check', preregistration: PREREGISTRATION, root: ROOT, labels: TASK.labels, sourceFingerprint: sourceFingerprint(out), voters: LEDGER_PANEL, retries: 0 }, async r => {
      const ledger = JSON.parse(readFileSync(join(out, `ledger-votes${r.suffix}.json`), 'utf8')) as { votes: Record<string, Vote[]> };
      const units = new Map(JUDGES.flatMap(j => items.drawn[j]).map(u => [u.id, u]));
      const logged = readJsonl<{ key: string; model: string; item: string; prompt_sha256?: string; text: string | null; error: string | null }>(join(out, r.upstream === null ? 'votes.jsonl' : 'votes.keyless.jsonl'));
      const last = (model: string, prompt: string, item: string) => {
        const h = sha(prompt);
        return logged.filter(l => l.model === model && (l.prompt_sha256 === undefined ? l.key === `${model}:${h.slice(0, 16)}` : l.prompt_sha256 === h && l.item === item)).at(-1);
      };
      const claimsPath = join(out, `reask-claims${r.suffix}.jsonl`);
      const claimed = new Set(readJsonl<{ key: string }>(claimsPath).map(c => c.key));
      const rows: Reask[] = [];
      for (const [id, vs] of Object.entries(ledger.votes)) for (const v of vs) {
        if (v.error !== BROKEN) continue;
        const u = units.get(id), member = LEDGER_PANEL.find(m => m.model === v.model);
        if (!u || !member) throw new Error(`ledger vote ${v.model} on ${id} matches no drawn item and panel member in ${out}`);
        const prompt = reaskPrompt(u.item), key = `${v.model}:${sha(prompt).slice(0, 16)}`;
        const firstLine = last(v.model, panelPrompt(TASK, u.item), u.id), first = firstLine?.text ?? null, before = last(v.model, prompt, u.id);
        let text: string | null = before ? before.text : null, error: string | null = before ? before.error : null, sent = false;
        if (!before && firstLine?.error !== BROKEN) error = 'no format-broken first reply for this prompt in the vote log; not sent';
        else if (!before && claimed.has(key)) error = 'an earlier reask was claimed and left no reply; not sent again';
        else if (!before) {
          appendFileSync(claimsPath, JSON.stringify({ key, id, model: v.model }) + '\n', { mode: 0o600 });
          sent = true;
          try { text = await r.voter(member, prompt, u.item); } catch (e) { error = e instanceof Error ? e.message : String(e); }
        }
        const label = text === null ? null : parsePanelReply(text, TASK.labels), trailing = trailingLabel(first);
        rows.push({ id, model: v.model, first_reply: first, reask_reply: text, label, error: label === null ? (text === null ? error ?? 'not sent' : BROKEN) : null, sent,
          first_trailing_label: trailing, matches_first_trailing: label !== null && label === trailing });
      }
      if (r.exhausted()) { console.error(`paused at the ledger cap (${r.ledgerPath}): no reask written; extend the cap and rerun`); process.exitCode = 8; return; }
      const status = ledgerStatus({ ledgerPath: r.ledgerPath, runId: r.runId });
      writeFileSync(join(out, `reask${r.suffix}.json`), JSON.stringify({ line: REASK_LINE, votes_sent_this_run: r.sent(), ledger: { run_id: r.runId, run_committed_usd: status.run?.committed_usd ?? null }, rows }, null, 1) + '\n');
      console.log(JSON.stringify({ reasked: rows.length, sent: r.sent(), fixed: rows.filter(x => x.label !== null).length, matches_first_trailing: rows.filter(x => x.matches_first_trailing).length, run_committed_usd: status.run?.committed_usd ?? null }));
    });
    return;
  }

  if (cmd === 'label') {
    await labelRun(argv, out, { what: 'ontology-sql BEAM judge-check label', runner: 'ontology-sql-beam-judge-check', preregistration: PREREGISTRATION, root: ROOT, labels: TASK.labels, sourceFingerprint: sourceFingerprint(out), voters: LEDGER_PANEL }, async r => {
      const votes: Record<string, Vote[]> = {};
      await Promise.all(LEDGER_PANEL.map(async (member, v) => {
        const mine = [...new Map(JUDGES.flatMap(j => (votersFor(j).ledger.includes(member) ? items.drawn[j] : [])).map(u => [u.id, u])).values()];
        const rand = seededRandom(SEED + 1000 + v);
        for (const u of mine.map(u => ({ u, key: rand() })).sort((a, b) => a.key - b.key).map(x => x.u)) {
          let vote: Vote;
          try {
            const label = parsePanelReply(await r.voter(member, panelPrompt(TASK, u.item), u.item), TASK.labels);
            vote = { model: member.model, label, error: label === null ? 'reply breaks the JSON contract' : null };
          } catch (e) { vote = { model: member.model, label: null, error: e instanceof Error ? e.message : String(e) }; }
          (votes[u.id] ??= []).push(vote);
        }
      }));
      if (r.exhausted()) { console.error(`paused at the ledger cap (${r.ledgerPath}): no labels written; extend the cap and rerun`); process.exitCode = 8; return; }
      const status = ledgerStatus({ ledgerPath: r.ledgerPath, runId: r.runId });
      writeFileSync(join(out, `ledger-votes${r.suffix}.json`), JSON.stringify({ attestation: r.attestation, window: r.window && { unit: r.window.unit }, keyless: r.upstream !== null, votes_sent_this_run: r.sent(),
        ledger: { run_id: r.runId, run_committed_usd: status.run?.committed_usd ?? null }, votes }, null, 1) + '\n');
      console.log(JSON.stringify({ voted_items: Object.keys(votes).length, votes_sent: r.sent(), run_committed_usd: status.run?.committed_usd ?? null }));
    });
    return;
  }

  if (cmd === 'replay') {
    const ledger = JSON.parse(readFileSync(join(out, 'ledger-votes.json'), 'utf8')) as { keyless: boolean; votes: Record<string, Vote[]> };
    const reaskFile = join(out, 'reask.json');
    const reasks = existsSync(reaskFile) ? (JSON.parse(readFileSync(reaskFile, 'utf8')) as { rows: Reask[] }).rows : [];
    const units = new Map(JUDGES.flatMap(j => items.drawn[j]).map(u => [u.id, u]));
    const { voter, sent } = cachedVoter(out, null, TASK.labels, async () => { throw new Error('replay sends no request'); }, 0, undefined, undefined, { allowLegacyPromptKey: true });
    const replayed = async (model: string, id: string, prompt: (item: PanelItem) => string) => {
      const u = units.get(id), member = LEDGER_PANEL.find(m => m.model === model);
      if (!u || !member) throw new Error(`vote ${model} on ${id} matches no drawn item and panel member in ${out}`);
      try { return parsePanelReply(await voter(member, prompt(u.item), u.item), TASK.labels); } catch { return null; }
    };
    const mismatches: string[] = [];
    let checked = 0;
    for (const [id, vs] of Object.entries(ledger.votes)) for (const v of vs) {
      checked++;
      if (await replayed(v.model, id, item => panelPrompt(TASK, item)) !== v.label) mismatches.push(`${v.model} on ${id}`);
    }
    for (const x of reasks) {
      checked++;
      if (await replayed(x.model, x.id, reaskPrompt) !== x.label) mismatches.push(`reask ${x.model} on ${x.id}`);
    }
    console.log(JSON.stringify({ checked, matched: checked - mismatches.length, mismatches, sent: sent() }));
    if (mismatches.length || sent()) process.exitCode = 7;
    return;
  }

  const ledger = JSON.parse(readFileSync(join(out, `ledger-votes${suffix}.json`), 'utf8')) as { keyless: boolean; votes: Record<string, Vote[]> };
  const reaskFile = join(out, `reask${suffix}.json`);
  const reasks = existsSync(reaskFile) ? (JSON.parse(readFileSync(reaskFile, 'utf8')) as { rows: Reask[] }).rows : [];
  const reasked = new Map(reasks.map(x => [`${x.id}|${x.model}`, x]));
  const afterReask = new Map<string, Vote[]>(Object.entries(ledger.votes).map(([id, vs]) => [id, vs.map(v => {
    const x = v.error === BROKEN ? reasked.get(`${id}|${v.model}`) : undefined;
    return x ? { model: v.model, label: x.label, error: x.error } : v;
  })]));
  const merged = new Map<string, Vote[]>([...afterReask].map(([id, vs]) => [id, [...vs]]));
  const before = new Map<string, readonly Vote[]>(Object.entries(ledger.votes));
  const ledgerVote = (votes: ReadonlyMap<string, readonly Vote[]>, id: string, model: string) => votes.get(id)?.find(v => v.model === model);
  const formatFailures = (units: readonly Unit[], seated: readonly PanelMember[], votes: ReadonlyMap<string, readonly Vote[]>) =>
    Object.fromEntries(seated.map(m => [m.model, units.filter(u => ledgerVote(votes, u.id, m.model)?.error === BROKEN).length]));
  for (const v of readJsonl<{ id: string } & Vote>(join(out, `external-votes${suffix}.jsonl`))) (merged.get(v.id) ?? merged.set(v.id, []).get(v.id)!).push({ model: v.model, label: v.label, error: v.error });
  const judges = JUDGES.map(judge => {
    const units = items.drawn[judge], seat = votersFor(judge);
    const vote = (id: string, model: string) => merged.get(id)?.find(v => v.model === model)?.label;
    const both = judge === 'gemini:gemini-3.5-flash' ? units.map(u => [vote(u.id, 'openai:gpt-6.2-astra'), vote(u.id, 'anthropic:claude-opus-5-5')]).filter(([a, b]) => a && b && a !== CANT_TELL && b !== CANT_TELL) : null;
    const r138 = checkJudge(judge, units, merged, [...seat.ledger, ...seat.external]);
    const unasked = seat.ledger.reduce((n, m) => n + units.filter(u => ledgerVote(before, u.id, m.model)?.error === BROKEN && !reasked.has(`${u.id}|${m.model}`)).length, 0);
    if (unasked) { r138.failures.push(`${unasked} format-broken ledger votes were never re-asked`); r138.passes = false; }
    return { judge, format_failures: { before_reask: formatFailures(units, seat.ledger, before), after_reask: formatFailures(units, seat.ledger, afterReask) },
      r138,
      ledger_only: seat.external.length ? checkJudge(judge, units, merged, seat.ledger) : null,
      astra_opus: both && { both_decided: both.length, agree: both.filter(([a, b]) => a === b).length, agreement: both.length ? both.filter(([a, b]) => a === b).length / both.length : null } };
  });
  const passes = !ledger.keyless && judges.every(j => j.r138.passes);
  const manifest = join(out, 'chunks.json');
  writeFileSync(join(out, `judge-check${suffix}.json`), JSON.stringify({ preregistration: PREREGISTRATION, seed: SEED, per_judge: PER_JUDGE, census: items.census, census_sha256: items.census_sha256, keyless: ledger.keyless,
    reask: { line: REASK_LINE, reasked: reasks.length, fixed: reasks.filter(x => x.label !== null).length, matches_first_trailing: reasks.filter(x => x.matches_first_trailing).length },
    fourth_family: { model: FOURTH.model, route: 'blind Capy subagents labelling chunk files', chunks: existsSync(manifest) ? JSON.parse(readFileSync(manifest, 'utf8')).chunks : [] },
    task: TASK, judges, passes, disclosure: PANEL_DISCLOSURE }, null, 1) + '\n');
  console.log(JSON.stringify({ passes, judges: judges.map(j => ({ judge: j.judge, kappa: j.r138.kappa, decided: j.r138.decided, cant_tell_share: j.r138.cant_tell_share, failures: j.r138.failures, ledger_only_kappa: j.ledger_only?.kappa ?? null, astra_opus: j.astra_opus })) }));
  if (!passes) process.exitCode = 7;
}

if (import.meta.main) main(process.argv.slice(2)).catch(e => { console.error(e instanceof Error ? e.message : String(e)); process.exit(2); });
