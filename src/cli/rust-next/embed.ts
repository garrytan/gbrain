/**
 * Has the passages embedded that a rust-next brain has saved without an embedding, with the model its config names. A save never waits for this and
 * never fails because of it: a command starts it as a process of its own, `gbrain serve` does it as it runs, and `gbrain embed` does it now. The
 * engine says what is missing and lets one of them at a time do it.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../../core/atomic-write.ts';
import { numericStatusOf, wrappedErrorLayers } from '../../core/ai/errors.ts';
import { keptEmbedVectors } from '../../core/ai/embed-batch-plan.ts';
import { isEmbeddingZeroNormError } from '../../core/ai/embedding-guard.ts';
import { effectiveEmbeddingRatePerMTok } from '../../core/budget/reservation-cost.ts';
import { formatUsdAmount } from '../../core/budget/format-usd.ts';
import { writeStdoutFinal } from '../../core/cli-force-exit.ts';
import type { GBrainConfig } from '../../core/config.ts';
import { buildContextualPrefix, wrapChunkForEmbedding } from '../../core/embedding-context.ts';
import { requireConsent } from '../../core/consent.ts';
import { OperationError, opError } from '../../core/ops/contract.ts';
import { rustNextRefusal } from '../../core/rust-next/refusal.ts';
import { searchSettings } from '../../core/rust-next/search-settings.ts';
import { spawn } from '../../core/spawn.ts';
import { converse, rustNextConfig, type Conversation } from './client.ts';
import { columnOf } from './query.ts';

const BATCH = 100;
const BATCH_MS = 120_000;
/** Above this GBrain asks first. With a model whose price it doesn't know, it asks above so many passages. */
const ASK_ABOVE_USD = 0.5;
const ASK_ABOVE_PASSAGES = 10_000;
/** Roughly what a token takes in any script. */
const BYTES_PER_TOKEN = 3;
/** Roughly what the title before a passage adds to it. */
const TITLE_BYTES = 80;
/** How long a passage that the model refused is left alone, unless `gbrain embed` asks for it. */
const REFUSED_MS = 24 * 3_600_000;
/** How long nothing starts by itself after a failure. A server waits longer each time, up to the second one. */
const REST_MS = 5 * 60_000;
const REST_MOST_MS = 30 * 60_000;
const TICK_MS = 60_000;

interface Which { page: number; text_lsn: number; number: number }
interface Passage { which: Which; page: string; title: string; kind: string; text: string }
interface Left { passages: number; bytes: number }
/** A passage for which the model gives nothing usable, though it answers others. */
interface Refused { which: Which; page: string; why: string; at: string }
type State = 'done' | 'busy' | 'off' | 'failed' | 'needs_approval';
export interface Run { state: State; at: string; column?: string; embedded: number; left?: Left; est_usd?: number | null; why?: string; refused: Refused[] }

const FILE = 'embed.json';
const oneLine = (e: unknown) => String((e as Error)?.message ?? e).split('\n')[0]!.slice(0, 300);
const same = (a: Which, b: Which) => a.page === b.page && a.text_lsn === b.text_lsn && a.number === b.number;

/** What the last run left to say. */
export function lastRun(dir: string): Run | null {
  // silent-read-ok: no file means nothing was embedded here yet, and one that can't be read is written again by the next run.
  try { return JSON.parse(readFileSync(join(dir, FILE), 'utf8')) as Run; } catch { return null; }
}

/** The model of this brain, or why it has none. */
export function modelOf(config: GBrainConfig): { model: string; dimensions: number; column: string } | { off: string } {
  if (config.embedding_disabled) return { off: 'embedding_disabled is set in config.json' };
  const { embedding_model: model, embedding_dimensions: dimensions } = config;
  if (!model || !dimensions) return { off: 'config.json names no embedding_model with its embedding_dimensions' };
  return { model, dimensions, column: columnOf(model, dimensions) };
}

const cost = (left: Left, model: string) => {
  const rate = effectiveEmbeddingRatePerMTok(undefined, model);
  return rate === null ? null : (left.bytes + left.passages * TITLE_BYTES) / BYTES_PER_TOKEN / 1e6 * rate;
};
const isMuch = (left: Left, usd: number | null) => usd === null ? left.passages > ASK_ABOVE_PASSAGES : usd > ASK_ABOVE_USD;
const quote = (left: Left, usd: number | null, model: string) => `${left.passages} passages with ${model}, ${usd === null ? 'at a price GBrain doesn\'t know' : usd === 0 ? 'at no cost' : `about ${formatUsdAmount(usd)}`}`;

/** Whether the model may have refused what it was given, rather than the caller or everything. */
function mayBeTheText(e: unknown): boolean {
  for (const layer of wrappedErrorLayers(e)) {
    const status = numericStatusOf(layer);
    if (status !== undefined) return [400, 413, 422].includes(status) || status >= 500;
  }
  return false;
}

type Vector = Float32Array | { refused: string };

/** One vector for each text, or why the model gave none for it. Throws what stands in the way of every text: no connection, a wrong key, the owner's "stop". */
async function vectorsOf(texts: string[], model: string, dimensions: number, stop: AbortSignal): Promise<Vector[]> {
  const { embed } = await import('../../core/ai/gateway.ts');
  const call = (some: string[], maxRetries: number) => embed(some, { embeddingModel: model, dimensions, maxRetries, abortSignal: AbortSignal.any([stop, AbortSignal.timeout(BATCH_MS)]) });
  const out: Array<Vector | null> = texts.map(() => null);
  let answers = false;
  const some = async (at: number[], maxRetries: number): Promise<void> => {
    try {
      (await call(at.map(i => texts[i]!), maxRetries)).forEach((v, i) => { out[at[i]!] = v; });
    } catch (e) {
      keptEmbedVectors(e, at.length)?.forEach((v, i) => { if (v) out[at[i]!] = v; });
      if (isEmbeddingZeroNormError(e)) {
        for (const f of e.failures) out[at[f.index]!] = { refused: `the model gave no usable vector (${f.reason})` };
        return;
      }
      if (stop.aborted || !mayBeTheText(e)) throw e;
      // A model that takes a word takes texts, so what it refused is one of these.
      if (!answers) await call(['gbrain'], 0);
      answers = true;
      const left = at.filter(i => out[i] === null);
      if (left.length === 1) { out[left[0]!] = { refused: oneLine(e) }; return; }
      const half = Math.ceil(left.length / 2);
      for (const part of [left.slice(0, half), left.slice(half)]) if (part.length > 0) await some(part, 0);
    }
  };
  await some(texts.map((_, i) => i), 2);
  return out.map(v => v ?? { refused: 'the model gave no vector' });
}

interface How {
  /** Whether to go on, when it's much. */
  approve?: (left: Left, usd: number | null, model: string) => Promise<boolean>;
  /** Ask again for what the model refused lately. */
  again?: boolean;
  stop?: AbortSignal;
}

async function catchUp(engine: Conversation, config: GBrainConfig, known: Refused[], how: How): Promise<Run> {
  const { model, dimensions, column } = modelOf(config) as { model: string; dimensions: number; column: string };
  const refused = how.again ? [] : known.filter(r => Date.now() - Date.parse(r.at) < REFUSED_MS);
  const stop = how.stop ?? new AbortController().signal;
  // As on the other engines, a passage is embedded with the title of its page, unless the settings say not to. An outline of the page, which costs a call for each, isn't made.
  const { contextual_retrieval: context, contextual_retrieval_disabled: bare } = searchSettings(config).knobs;
  const titled = (p: Passage) => (bare || context === 'none' ? p.text : wrapChunkForEmbedding(p.text, buildContextualPrefix(p.title, null), p.kind));
  let embedded = 0;
  const paid = new Set<string>();
  const end = (state: State, more: Partial<Run> = {}): Run => ({ state, at: new Date().toISOString(), column, embedded, refused, ...more });
  try {
    // What is saved meanwhile is a round of its own: its price is asked for again.
    for (;;) {
      const left = (await engine.ask({ op: 'left', column })).left as Left;
      const usd = cost(left, model);
      if (left.passages > 0 && isMuch(left, usd) && !(await how.approve?.(left, usd, model))) return end('needs_approval', { left, est_usd: usd });
      for (let sent = 0; ;) {
        const reply = await engine.ask({ op: 'unembedded', column, most: BATCH, skip: refused.map(r => r.which) });
        if (reply.busy === true) return end('busy', { left });
        const passages = reply.passages as Passage[];
        if (passages.length === 0) return end('done');
        if (sent >= left.passages) break;
        for (const { which: w } of passages) {
          const key = `${w.page} ${w.text_lsn} ${w.number}`;
          if (paid.has(key)) throw new Error('the engine asked again for a passage that it was just given');
          paid.add(key);
        }
        const vectors = await vectorsOf(passages.map(titled), model, dimensions, stop);
        const made = passages.flatMap(({ which }, i) => { const v = vectors[i]!; return v instanceof Float32Array ? [{ which, vector: [...v] }] : []; });
        if (made.length > 0) embedded += (await engine.ask({ op: 'embedded', column, made })).taken as number;
        passages.forEach(({ which, page }, i) => { const v = vectors[i]!; if (!(v instanceof Float32Array)) refused.push({ which, page, why: v.refused, at: new Date().toISOString() }); });
        sent += passages.length;
      }
    }
  } catch (e) {
    if (stop.aborted || (how.approve && e instanceof OperationError)) throw e;
    // The owner's "stop" ends a run like a failure does: what is missing stays missing, and is found again.
    return end('failed', { why: oneLine(e) });
  }
}

/** Embeds what is missing, and writes down how it went, unless somebody else is at it. */
export async function embedMissing(config: GBrainConfig, how: How = {}): Promise<Run> {
  const setup = modelOf(config);
  if ('off' in setup) return { state: 'off', at: new Date().toISOString(), embedded: 0, why: setup.off, refused: [] };
  const { dir } = rustNextConfig(config);
  const engine = await converse(rustNextConfig(config));
  try {
    const before = lastRun(dir);
    const run = await catchUp(engine, config, before?.column === setup.column ? before.refused : [], how);
    if (run.state !== 'busy') atomicWriteFileSync(join(dir, FILE), `${JSON.stringify(run, null, 2)}\n`, { mode: 0o600 });
    return run;
  } finally { engine.close(); }
}

/** Whether an answer says that pages lack an embedding. */
export const lacksEmbeddings = (meta: Record<string, unknown>) => ((meta.degraded ?? []) as Array<{ reason?: string }>).some(d => d.reason === 'embeddings_missing' || d.reason === 'no_embeddings');

/** After a command has answered: a process of its own that catches up, for which nobody waits. */
export function embedLater(config: GBrainConfig): void {
  if ('off' in modelOf(config) || rests(rustNextConfig(config).dir)) return;
  const runtime = /[/\\](bun|node)(\.exe)?$/.test(process.execPath) ? [process.argv[1]!] : [];
  const child = spawn(process.execPath, [...runtime, '--brain', 'host', 'embed', '--background'], { detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
}

const rests = (dir: string) => {
  const last = lastRun(dir);
  return last?.state === 'failed' && Date.now() - Date.parse(last.at) < REST_MS;
};

/** For a server: catches up when it is told that something was saved or is missing, and looks by itself every minute. */
export function keepEmbedded(config: GBrainConfig, current: () => GBrainConfig): { wake: () => void; close: () => void } {
  if ('off' in modelOf(config)) return { wake() {}, close() {} };
  const stop = new AbortController();
  let [running, again, failures, notBefore, told] = [false, false, 0, 0, ''];
  const wake = async () => {
    if (running) { again = true; return; }
    if (stop.signal.aborted || Date.now() < notBefore) return;
    running = true;
    let run: Pick<Run, 'state' | 'why' | 'left'>;
    try { run = await embedMissing(current(), { stop: stop.signal }); } catch (e) { run = { state: 'failed', why: oneLine(e) }; }
    running = false;
    if (stop.signal.aborted) return;
    const waits = run.state === 'failed' || run.state === 'needs_approval';
    failures = waits ? failures + 1 : 0;
    notBefore = waits ? Date.now() + Math.min(REST_MOST_MS, TICK_MS * 2 ** (failures - 1)) : 0;
    const say = run.state === 'failed' ? `Embedding failed: ${run.why}. Saved pages are found by their words until it works again.`
      : run.state === 'needs_approval' ? `${run.left!.passages} passages wait for an embedding. Run \`gbrain embed\` to see what it costs and start it.` : '';
    if (say && say !== told) process.stderr.write(`[gbrain serve] ${say}\n`);
    told = say;
    if (again) { again = false; void wake(); }
  };
  const timer = setInterval(() => void wake(), TICK_MS);
  timer.unref();
  void wake();
  return { wake: () => void wake(), close: () => { stop.abort(); clearInterval(timer); } };
}

const FLAGS = ['--dry-run', '--json', '--yes', '--background', '--stale'];

/** `gbrain embed`: what is missing, now. `--dry-run` only says what that is. `--background` is how a command starts it. */
export async function runRustNextEmbed(config: GBrainConfig, args: string[]): Promise<void> {
  const other = args.find(a => !FLAGS.includes(a));
  if (other !== undefined) throw rustNextRefusal(`gbrain embed ${other}`);
  const json = args.includes('--json');
  const { configureGateway } = await import('../../core/ai/gateway.ts');
  configureGateway((await import('../../core/ai/build-gateway-config.ts')).buildGatewayConfig(config));
  if (args.includes('--background')) {
    if (!rests(rustNextConfig(config).dir)) await embedMissing(config);
    return;
  }
  const setup = modelOf(config);
  if ('off' in setup) throw opError('config_error', `Nothing can be embedded: ${setup.off}.`, 'Name the model that made this brain\'s embeddings in config.json, with embedding_model and embedding_dimensions.');
  const { model, column } = setup;
  const refusedLines = (refused: Refused[]) => refused.map(r => `Not embedded, ${r.page}, passage ${r.which.number}: ${r.why}\n`).join('');
  if (args.includes('--dry-run')) {
    const { dir } = rustNextConfig(config);
    const engine = await converse(rustNextConfig(config));
    let left: Left;
    try { left = (await engine.ask({ op: 'left', column })).left as Left; } finally { engine.close(); }
    const [usd, last] = [cost(left, model), lastRun(dir)];
    if (json) return writeStdoutFinal(`${JSON.stringify({ dry_run: true, model, column, left, est_usd: usd, last_run: last }, null, 2)}\n`);
    const failed = last?.state === 'failed' ? `The last try failed at ${last.at}: ${last.why}\n` : '';
    return writeStdoutFinal(`${left.passages === 0 ? 'Every saved passage has its embedding.' : `To embed: ${quote(left, usd, model)}, at most.`}\n${failed}${refusedLines(last?.refused ?? [])}`);
  }
  const run = await embedMissing(config, { again: true, approve: async (left, usd) => {
    const what = quote(left, usd, model);
    await requireConsent({ command: 'embed', effects: ['paid'], actor: 'agent', what: `Embedding: ${what}`, why: `This sends the saved passages to the model: ${what}.`, risk: 'Spends money with the model\'s provider. Search by words works without it.',
      user_message: `Embed ${what}? This sends these passages to the model's provider and may cost money.`, argv: ['gbrain', 'embed', '--yes'], preview_argv: ['gbrain', 'embed', '--dry-run'], est_usd: usd, args });
    return true;
  } });
  if (run.state === 'failed') throw opError('internal_error', `Embedding stopped after ${run.embedded} passages: ${run.why}`, 'Pages stay saved and are found by their words. Check that the model runs and its key is right, then run `gbrain embed` again.');
  await writeStdoutFinal(json ? `${JSON.stringify(run, null, 2)}\n` : run.state === 'busy' ? 'Another gbrain is embedding right now.\n' : `Embedded: ${run.embedded}. ${run.refused.length === 0 ? 'Nothing is missing.' : `The model took all but ${run.refused.length}.`}\n${refusedLines(run.refused)}`);
}
