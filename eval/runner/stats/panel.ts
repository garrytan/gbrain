/**
 * The model panel that labels a judge check (R78 as amended by R131 and R138): Gemini 4 Neon, Gemini 4 Carbon, GPT-6.2
 * Astra and Claude Opus 5.5, less the judge under check, each labelling every item blind. Votes are weighted at 1.0
 * total weight per active provider family (0.5 each for Neon and Carbon when both sit on the panel). An item's label
 * is the label with strictly more than half of the active family weight; a 1.0-vs-1.0 tie, any split with no strict
 * family majority, or a majority that answers "can't tell", is `cant_tell` and doesn't count. The judge passes when
 * its kappa against the counted majority labels is at least 0.6 on at least 100 items. Publish the result as "checked
 * by a model panel, not people".
 *
 * Blind means a voter sees the task and the item and nothing else: not the judge's verdict, not the system or model
 * that wrote the answer, not the other voters' labels. Each voter takes the items in its own seeded order.
 *
 * A voter replies with one JSON object, {"label": "<one of the labels or cant_tell>", "reason": "<one sentence>"}, and
 * nothing outside it but optional whitespace or one ```json fence. Any other reply, or a call that fails, is a
 * failed vote: it stays in the denominator of the majority, so a panel with failures needs more agreement, and a
 * voter that fails on more than 1% of items refuses the whole check.
 *
 * This file makes no provider call. The caller passes a `Voter`, which in a paid run sends each prompt through a
 * ChatClient under an open budget ledger and a granted paid window.
 */
import { cohenKappa, passesKappa, type KappaResult } from './agreement.ts';
import { seededRandom } from './paired.ts';

export interface PanelMember { model: string; family: string }

export const R131_PANEL: readonly PanelMember[] = [
  { model: 'gemini:gemini-4-neon', family: 'google' },
  { model: 'gemini:gemini-4-carbon', family: 'google' },
  { model: 'openai:gpt-6.2-astra', family: 'openai' },
  { model: 'anthropic:claude-opus-5-5', family: 'anthropic' },
];
/** Independent 4th-family backup voters seated at weight 1.0 when exclusions leave fewer than 3 distinct provider families (R138, 2026-12-01). */
export const R138_BACKUP_PANEL: readonly PanelMember[] = [
  { model: 'xai:grok-4.7', family: 'xai' },
  { model: 'deepseek:deepseek-v4-pro', family: 'deepseek' },
  { model: 'meta:muse-spark-1.3', family: 'meta' },
];
export const CANT_TELL = 'cant_tell';
export const PANEL_MIN_LABELS = 100;
export const PANEL_KAPPA_MIN = 0.6;
export const PANEL_MAX_FAILED_SHARE = 0.01;
/** Maximum allowed share of items dropped as `cant_tell` before calibration fails (R138, 2026-12-01). */
export const PANEL_MAX_DROP_SHARE = 0.15;
export const PANEL_DISCLOSURE = 'checked by a model panel, not people';

export interface PanelForOptions {
  /** Additional provider families excluded from voting (for example a builder family under R142). */
  excludeFamilies?: readonly string[];
  /** Minimum distinct provider families required; when set (e.g. 3 under R138), independent backup families are seated in order to meet it. */
  minFamilies?: number;
  /** Backup voters to draw from when exclusions leave fewer than `minFamilies` distinct families (defaults to `R138_BACKUP_PANEL`). */
  backupVoters?: readonly PanelMember[];
}

/** The model's own name, lowercased: no `route:` prefix and no `vendor/` segment (`openrouter:openai/gpt-6.2-astra` is `gpt-6.2-astra`). */
const bare = (model: string) => model.slice(model.indexOf(':') + 1).replace(/^[^/]*\//, '').toLowerCase();

/** The provider family of a `provider:model`, `route:vendor/model`, `vendor/model` or bare model name. */
export function familyOf(model: string): string {
  const id = model.slice(model.indexOf(':') + 1), slash = id.indexOf('/');
  const name = bare(model), provider = (slash > 0 ? id.slice(0, slash) : model.includes(':') ? model.slice(0, model.indexOf(':')) : '').toLowerCase();
  if (provider === 'anthropic' || name.startsWith('claude')) return 'anthropic';
  if (provider === 'openai' || name.startsWith('gpt') || /^o\d/.test(name)) return 'openai';
  if (provider === 'gemini' || provider === 'google' || name.startsWith('gemini')) return 'google';
  if (provider === 'xai' || name.startsWith('grok')) return 'xai';
  if (provider === 'deepseek' || name.startsWith('deepseek')) return 'deepseek';
  if (provider === 'meta' || name.startsWith('muse') || name.startsWith('llama')) return 'meta';
  if (provider === 'particle' || name.startsWith('particle')) return 'particle';
  return provider || name;
}

/**
 * The voters for a judge: the panel less the judge's own family (`exclude: 'family'`, the default), or less only the
 * judge's own model line (`'model'`, R131's minimum, which a Gemini judge needs to keep three voters without a backup;
 * a snapshot or version suffix on either name still counts as the same model). When `options.minFamilies` or
 * `options.backupVoters` is supplied (R138), independent backup families (`R138_BACKUP_PANEL` by default) are seated at
 * weight 1.0 until at least `minFamilies` (default 3 when backups are supplied) distinct provider families sit.
 * Refuses fewer than three voters, unmet `minFamilies`, a particle-1 judge, a suspended gpt-4o judge, or an unknown family.
 */
export function panelFor(judge: string, exclude: 'family' | 'model' = 'family', options: PanelForOptions = {}): PanelMember[] {
  const family = familyOf(judge);
  if (family === 'particle') throw new Error(`${judge} can't be a judge under check: particle-1 never judges a counted cell`);
  if (/gpt-?4o/.test(bare(judge))) throw new Error(`${judge} is suspended (gpt-4o and gpt-4o-mini, 2026-11-21)`);
  const targetFamilies = options.minFamilies ?? (options.backupVoters !== undefined ? 3 : 0);
  if (targetFamilies !== 0 && (!Number.isInteger(targetFamilies) || targetFamilies < 1)) throw new Error(`minFamilies must be a positive integer, got ${targetFamilies}`);
  const backups = options.backupVoters ?? (targetFamilies > 0 ? R138_BACKUP_PANEL : []);
  const knownRoster = [...R131_PANEL, ...backups];
  if (!knownRoster.some(m => m.family === family)) throw new Error(`${judge} has no known family (${family}), so the panel can't leave its own family out`);
  const extraExcluded = new Set((options.excludeFamilies ?? []).map(f => f.toLowerCase()));
  const sameModel = (m: PanelMember) => bare(judge).startsWith(bare(m.model)) || bare(m.model).startsWith(bare(judge));
  const allowed = (m: PanelMember) => !extraExcluded.has(m.family.toLowerCase()) && (exclude === 'family' ? m.family !== family : !sameModel(m));
  const voters = R131_PANEL.filter(allowed);
  if (targetFamilies > 0) {
    const seatedFamilies = new Set(voters.map(m => m.family));
    const seatedModels = new Set(voters.map(m => m.model));
    for (const candidate of backups) {
      if (seatedFamilies.size >= targetFamilies) break;
      if (!allowed(candidate) || seatedFamilies.has(candidate.family) || seatedModels.has(candidate.model)) continue;
      voters.push(candidate);
      seatedFamilies.add(candidate.family);
      seatedModels.add(candidate.model);
    }
    if (seatedFamilies.size < targetFamilies) {
      throw new Error(`a panel for ${judge} less its ${exclude} has ${seatedFamilies.size} distinct provider families; it needs ${targetFamilies}`);
    }
  }
  if (voters.length < 3) throw new Error(`a panel for ${judge} less its ${exclude} has ${voters.length} voters; it needs 3 (try exclude 'model' or minFamilies: 3)`);
  return voters;
}

export interface PanelTask {
  /** What the voter decides, written for someone who sees only this item. */
  instructions: string;
  labels: readonly string[];
}
/** One item to label. Put nothing in it that names the judge's verdict, the answering system or its model. */
export interface PanelItem { id: string; question: string; answer: string; reference?: string }

export function panelPrompt(task: PanelTask, item: PanelItem): string {
  const labels = [...task.labels, CANT_TELL].map(l => JSON.stringify(l)).join(', ');
  return [
    task.instructions.trim(),
    '',
    'Question:', item.question,
    ...(item.reference === undefined ? [] : ['', 'Reference answer:', item.reference]),
    '',
    'Answer to label:', item.answer,
    '',
    `Labels: ${labels}. Use "${CANT_TELL}" only when the item doesn't let you decide.`,
    'Reply with exactly one JSON object and nothing else: {"label": "<label>", "reason": "<one sentence>"}',
  ].join('\n');
}

/** The label of a strict-JSON reply, or null when the reply breaks the contract. */
export function parsePanelReply(text: string, labels: readonly string[]): string | null {
  const body = text.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n\s*```$/, '$1').trim();
  let reply: unknown;
  try { reply = JSON.parse(body); } catch { return null; }
  if (!reply || typeof reply !== 'object' || Array.isArray(reply)) return null;
  const keys = Object.keys(reply).sort();
  if (keys.length !== 2 || keys[0] !== 'label' || keys[1] !== 'reason') return null;
  const { label, reason } = reply as { label: unknown; reason: unknown };
  if (typeof reason !== 'string' || typeof label !== 'string') return null;
  return label === CANT_TELL || labels.includes(label) ? label : null;
}

export interface Vote { model: string; label: string | null; error: string | null }

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
const lcm = (a: number, b: number): number => (a / gcd(a, b)) * b;

/**
 * Each seated voter's share of its provider family's 1.0 vote (R138): 0.5 each when Gemini 4 Neon and Gemini 4 Carbon
 * both sit, 1.0 for every solo-family voter. Refuses duplicate seated models.
 */
export function familyWeights(seated: readonly PanelMember[]): Record<string, number> {
  const counts = new Map<string, number>();
  const models = new Set<string>();
  for (const m of seated) {
    if (models.has(m.model)) throw new Error(`${m.model} is seated more than once`);
    models.add(m.model);
    counts.set(m.family, (counts.get(m.family) ?? 0) + 1);
  }
  return Object.fromEntries(seated.map(m => [m.model, 1 / counts.get(m.family)!]));
}

/**
 * The label with strictly more than half of the active provider families' weight (R138), with each active family
 * holding 1.0 total weight split evenly across its seated voters and failed votes kept in the denominator; a 1.0-vs-1.0
 * family tie, any split with no strict family majority, or a `cant_tell` majority returns `cant_tell`.
 */
export function majority(votes: readonly Vote[], seated: readonly PanelMember[]): string {
  if (seated.length === 0) return CANT_TELL;
  const familyCounts = new Map<string, number>();
  const seenSeated = new Set<string>();
  for (const m of seated) {
    if (seenSeated.has(m.model)) throw new Error(`${m.model} is seated more than once`);
    seenSeated.add(m.model);
    familyCounts.set(m.family, (familyCounts.get(m.family) ?? 0) + 1);
  }
  const scale = [...familyCounts.values()].reduce(lcm, 1);
  const total = familyCounts.size * scale;
  const weightOf = new Map<string, number>(seated.map(m => [m.model, scale / familyCounts.get(m.family)!]));
  const seenVotes = new Set<string>();
  const tally = new Map<string, number>();
  for (const v of votes) {
    if (seenVotes.has(v.model)) throw new Error(`duplicate vote from ${v.model}`);
    seenVotes.add(v.model);
    const w = weightOf.get(v.model);
    if (w === undefined) throw new Error(`vote from ${v.model}, which is not a seated voter`);
    if (v.label !== null) tally.set(v.label, (tally.get(v.label) ?? 0) + w);
  }
  for (const [label, weight] of tally) if (label !== CANT_TELL && weight * 2 > total) return label;
  return CANT_TELL;
}

export type Voter = (member: PanelMember, prompt: string, item: PanelItem) => Promise<string>;

export interface PanelLabel { id: string; votes: Vote[]; label: string }

/** Fraction of items dropped as `cant_tell` (R138 calibration drop-rate metric). */
export function panelDropRate(labels: readonly Pick<PanelLabel, 'label'>[]): number {
  if (labels.length === 0) return 0;
  return labels.filter(l => l.label === CANT_TELL).length / labels.length;
}

/** Every item labelled by every voter for `judge`, each voter taking the items in its own seeded order. */
export async function labelWithPanel(input: { judge: string; task: PanelTask; items: readonly PanelItem[]; voter: Voter; seed: number; exclude?: 'family' | 'model'; panelOptions?: PanelForOptions }): Promise<{ voters: PanelMember[]; labels: PanelLabel[] }> {
  const voters = panelFor(input.judge, input.exclude, input.panelOptions);
  const ids = new Set<string>();
  for (const item of input.items) {
    if (ids.has(item.id)) throw new Error(`panel item ${item.id} appears twice`);
    ids.add(item.id);
  }
  const votes = new Map(input.items.map(i => [i.id, [] as Vote[]]));
  await Promise.all(voters.map(async (member, v) => {
    const random = seededRandom(input.seed + v);
    const order = input.items.map(item => ({ item, key: random() })).sort((x, y) => x.key - y.key).map(x => x.item);
    for (const item of order) {
      let vote: Vote;
      try {
        const text = await input.voter(member, panelPrompt(input.task, item), item);
        const label = parsePanelReply(text, input.task.labels);
        vote = { model: member.model, label, error: label === null ? 'reply breaks the JSON contract' : null };
      } catch (e) {
        vote = { model: member.model, label: null, error: e instanceof Error ? e.message : String(e) };
      }
      votes.get(item.id)!.push(vote);
    }
  }));
  return {
    voters,
    labels: input.items.map(item => {
      const vs = voters.map(m => votes.get(item.id)!.find(v => v.model === m.model)!);
      return { id: item.id, votes: vs, label: majority(vs, voters) };
    }),
  };
}

export interface PanelCheck {
  judge: string;
  voters: string[];
  items: number;
  counted: number;
  cant_tell: number;
  drop_rate: number;
  no_verdict: number;
  failed_votes: Record<string, number>;
  kappa: KappaResult<string>;
  passes: boolean;
  failures: string[];
  disclosure: typeof PANEL_DISCLOSURE;
}

/**
 * The judge's verdicts against the panel's counted majority labels. `minPerClass` is the plan's per-class minimum
 * on the panel labels; the plan must state one. Fails on fewer than PANEL_MIN_LABELS counted items, a `cant_tell` drop
 * rate above PANEL_MAX_DROP_SHARE (15%, R138), a kappa below PANEL_KAPPA_MIN or refused, seated voters that aren't
 * exactly `panelFor(judge, exclude, panelOptions)`, each once, votes from anyone not seated, labels disagreeing with
 * family-weighted majority, a judge with no verdict on more than PANEL_MAX_FAILED_SHARE of the decided items, or a
 * voter whose failed votes pass that share.
 */
export function panelJudgeCheck(input: { judge: string; exclude?: 'family' | 'model'; panelOptions?: PanelForOptions; voters: readonly PanelMember[]; labels: readonly PanelLabel[]; verdicts: ReadonlyMap<string, string>; classes: readonly string[]; minPerClass: number }): PanelCheck {
  if (!Number.isInteger(input.minPerClass) || input.minPerClass < 1) throw new Error(`panelJudgeCheck needs the plan's minPerClass as a whole number of at least 1, got ${input.minPerClass}`);
  const failed = Object.fromEntries(input.voters.map(m => [m.model, input.labels.filter(l => l.votes.find(v => v.model === m.model)?.label == null).length]));
  const decided = input.labels.filter(l => l.label !== CANT_TELL);
  const cantTell = input.labels.length - decided.length;
  const dropRate = panelDropRate(input.labels);
  const counted = decided.filter(l => input.verdicts.has(l.id));
  const kappa = cohenKappa(counted.map(l => l.label), counted.map(l => input.verdicts.get(l.id)!), { classes: input.classes, minPerClass: input.minPerClass });
  const failures: string[] = [];
  const exclude = input.exclude ?? 'family';
  let eligible: string[] = [];
  try { eligible = panelFor(input.judge, exclude, input.panelOptions).map(m => m.model); } catch (e) { failures.push(e instanceof Error ? e.message : String(e)); }
  for (const m of input.voters) if (!eligible.includes(m.model)) failures.push(`${m.model} isn't eligible to vote on a check of ${input.judge} (exclude ${exclude})`);
  const seated = new Set(input.voters.map(m => m.model));
  for (const model of eligible) if (!seated.has(model)) failures.push(`${model} is eligible to vote on a check of ${input.judge} but is not seated`);
  for (const model of seated) if (input.voters.filter(m => m.model === model).length > 1) failures.push(`${model} is seated more than once`);
  for (const model of new Set(input.labels.flatMap(l => l.votes.map(v => v.model)))) if (!seated.has(model)) failures.push(`the labels carry votes from ${model}, which is not a seated voter`);
  if (failures.length === 0) {
    let mismatched = 0;
    for (const l of input.labels) {
      if (l.label !== majority(l.votes, input.voters)) mismatched++;
    }
    if (mismatched > 0) failures.push(`${mismatched} item label(s) do not match family-weighted majority`);
  }
  if (counted.length < PANEL_MIN_LABELS) failures.push(`${counted.length} counted items; the check needs ${PANEL_MIN_LABELS}`);
  if (input.labels.length > 0 && cantTell * 100 > input.labels.length * Math.round(PANEL_MAX_DROP_SHARE * 100)) {
    failures.push(`drop rate ${(dropRate * 100).toFixed(1)}% (${cantTell} of ${input.labels.length} cant_tell) exceeds ${(PANEL_MAX_DROP_SHARE * 100).toFixed(0)}%`);
  }
  if (!passesKappa(kappa, PANEL_KAPPA_MIN)) failures.push(kappa.refusal ? `no usable kappa: ${kappa.reason}` : `kappa ${kappa.kappa!.toFixed(3)} < ${PANEL_KAPPA_MIN}`);
  const missing = decided.length - counted.length;
  if (missing > PANEL_MAX_FAILED_SHARE * decided.length) failures.push(`the judge gave no verdict on ${missing} of ${decided.length} decided items`);
  for (const [model, n] of Object.entries(failed)) if (n > PANEL_MAX_FAILED_SHARE * input.labels.length) failures.push(`${model} failed ${n} of ${input.labels.length} votes`);
  return {
    judge: input.judge, voters: input.voters.map(m => m.model), items: input.labels.length, counted: counted.length,
    cant_tell: cantTell, drop_rate: dropRate, no_verdict: missing, failed_votes: failed,
    kappa, passes: failures.length === 0, failures, disclosure: PANEL_DISCLOSURE,
  };
}
