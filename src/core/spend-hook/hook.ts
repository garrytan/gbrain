/**
 * Runs the program `spend.hook` names (setting.ts), before and after every paid model call. GBrain tells it what is
 * about to run and what the call used; the program decides, and keeps any count of its own. GBrain adds up no dollars.
 *
 * It gets one line of JSON on stdin. An empty answer or one without `"stop": true` lets the call go; `{"stop":true,
 * "reason":"…"}` refuses it, and every later call of the same feature in the same run. The event names the model, the
 * sizes, a list-price guess and who asked, never the text of a page, question or prompt.
 *
 * A hook that crashes, hangs or answers something unreadable is asked once more, then counts as "stop": a person who
 * installed a limit wants it to hold. GBrain's own example (example.ts), which an upgrade may have installed, isn't asked
 * about a call none of its limits covers, and a search goes on when it's too slow to answer. Loaded by ai/invocation-guard.ts only when a hook is set.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AIAttribution, AIInvocation, AIInvocationUsage } from '../ai/invocation-guard.ts';
import { BudgetExhausted, loadPricingOverrides } from '../budget/budget-tracker.ts';
import { priceChatUsage } from '../budget/chat-pricing.ts';
import { priceFor, usageCostUsd, type BudgetKind, type PricingOverrides } from '../budget/reservation-cost.ts';
import { gbrainPath } from '../config.ts';
import { spawn } from '../spawn.ts';
import { exampleLimitsCover, runsShippedExample } from './example.ts';
import { currentSpendRun, exampleProgramPath, SPEND_HOOK_KEY, SPEND_HOOK_RETRY_MS, type SpendHookSetting, type SpendRun } from './setting.ts';

const TIMEOUT_MS = 2_000;
const MAX_OUTPUT = 64 * 1024;
const REMOVE = `gbrain config unset ${SPEND_HOOK_KEY}`;
/** What the program inherits. Provider keys and everything else in GBrain's environment stay out. */
const ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TMPDIR', 'TEMP', 'TMP', 'GBRAIN_HOME',
  'SystemRoot', 'PATHEXT', 'COMSPEC', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'];

/**
 * The hook said stop, or nobody could ask it. A pause, not a failure: the same work may run once the hook allows it.
 * It keeps the name and tag of `BudgetExhausted`, so everything that ends early when money runs out ends early here too.
 */
export class SpendHookStop extends BudgetExhausted {
  readonly code = 'spend_hook_stop';
  constructor(message: string, readonly feature: string, /** The hook itself failed. */ readonly broken: boolean, model: string) {
    super(message, { reason: 'hook', spent: 0, cap: 0, modelId: model });
  }
}

export interface SpendHookEvent {
  v: 1;
  event: 'before' | 'after' | 'test';
  /** The same in "before", in its second try, and in "after". */
  id: string;
  feature: string;
  kind: AIInvocation['kind'];
  model: string;
  input_tokens: number | null;
  max_output_tokens: number | null;
  estimate_usd: number | null;
  run: { id: string | null; command: string | null; job: string | null; source: string | null; limit_usd: number | null };
  caller: { remote: boolean; client: string | null };
  outcome?: 'ok' | 'error';
  usage?: { input_tokens: number; output_tokens: number; cache_read_tokens: number | null; cache_write_tokens: number | null } | null;
  cost_usd?: number | null;
  ms?: number;
}

const KIND: Record<AIInvocation['kind'], BudgetKind> = {
  chat: 'chat', transcription: 'chat', embedding: 'embed', multimodal: 'embed', rerank: 'rerank', decide: 'decide', web_search: 'chat',
};

/** What a failed program said: the line that names the error (Bun and Node print source lines before it), or the end. */
const errorLine = (err: string): string => (/^(?:\w*[Ee]rror|E[A-Z]{3,})\b.*$/m.exec(err)?.[0] ?? err.trim().slice(-300)).slice(0, 300);

/** One run of the program. Rejects with what went wrong; resolves with its whole output. */
function runHook(argv: string[], event: SpendHookEvent): Promise<string> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = {};
    for (const name of ENV) if (process.env[name] !== undefined) env[name] = process.env[name];
    let program = argv[0]!;
    if (argv.includes(exampleProgramPath())) {
      env.BUN_BE_BUN = '1'; // a compiled gbrain runs the script itself; Bun ignores it
      if (!existsSync(program)) program = process.execPath; // the gbrain or Bun that installed it was moved by an upgrade
    }
    let out = '';
    let err = '';
    const child = spawn(program, argv.slice(1), { shell: false, stdio: ['pipe', 'pipe', 'pipe'], env });
    const fail = (why: string) => { clearTimeout(timer); reject(new Error(why)); };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      child.stdout?.destroy();
      child.stderr?.destroy();
      fail(`it gave no answer within ${TIMEOUT_MS / 1000} seconds`);
    }, TIMEOUT_MS);
    child.on('error', error => fail(`it couldn't be started (${error.message})`));
    child.stdout?.on('data', (chunk: Buffer) => { if (out.length <= MAX_OUTPUT) out += chunk.toString('utf8'); });
    child.stderr?.on('data', (chunk: Buffer) => { err = (err + chunk.toString('utf8')).slice(-4000); });
    child.on('close', (code, signal) => {
      if (code !== 0) return fail(`it ended with ${code === null ? `signal ${signal}` : `exit code ${code}`}${err.trim() ? `: ${errorLine(err)}` : ''}`);
      clearTimeout(timer);
      resolve(out);
    });
    child.stdin?.on('error', () => {}); // a program that answers without reading its input is fine
    child.stdin?.end(`${JSON.stringify(event)}\n`);
  });
}

/** The reason to stop, or null for go. Throws when the answer can't be read. */
function readAnswer(output: string): string | null {
  const text = output.trim();
  if (!text) return null;
  let answer: unknown;
  try { answer = JSON.parse(text); } catch { throw new Error(`it printed something that isn't JSON: ${text.slice(0, 120)}`); }
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) throw new Error(`it printed something that isn't a JSON object: ${text.slice(0, 120)}`);
  const { stop, reason } = answer as { stop?: unknown; reason?: unknown };
  if (stop === undefined || stop === false) return null;
  if (stop !== true) throw new Error(`"stop" must be true or false, and it printed: ${text.slice(0, 120)}`);
  return typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 500) : 'no reason given';
}

/** The example gave no answer in time, or waited too long for its count file. */
const TOO_SLOW = /^it gave no answer within|database is locked/;

/** Asks twice before giving up on a program that fails. `goWhenSlow`: one slow try lets the call go, uncounted. */
async function ask(setting: SpendHookSetting, event: SpendHookEvent, goWhenSlow: boolean): Promise<{ stop: string; broken: boolean } | null> {
  if ('broken' in setting) return { stop: setting.broken, broken: true };
  let why = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const stop = readAnswer(await runHook(setting.argv, event));
      return stop === null ? null : { stop, broken: false };
    } catch (error) { why = (error as Error).message; }
    if (goWhenSlow && TOO_SLOW.test(why)) {
      sayOnce(`The example spending program was too slow, so this ${event.feature} call went ahead and isn't counted: ${why}.`);
      return null;
    }
  }
  return { stop: `${setting.argv[0]}: ${why}`, broken: true };
}

/** `gbrain config set spend.hook`: the program must start and give a readable answer. Its answer isn't used. */
export async function testSpendHook(argv: string[]): Promise<void> {
  readAnswer(await runHook(argv, {
    v: 1, event: 'test', id: randomUUID(), feature: 'test', kind: 'chat', model: 'test', input_tokens: null, max_output_tokens: null,
    estimate_usd: null, run: { id: null, command: 'config', job: null, source: null, limit_usd: null }, caller: { remote: false, client: null },
  }));
}

/** What the hook stopped, one small file per feature on this machine until that feature is let through again. `gbrain doctor` shows them. */
export interface SpendHookWait { feature: string; since: string; last: string; reason: string; broken: boolean }
const waitDir = () => gbrainPath('spend-hook-stops');
const waitFile = (feature: string) => join(waitDir(), `${feature.replace(/[^A-Za-z0-9_.-]+/g, '_').slice(0, 100)}.json`);

function readWait(file: string): SpendHookWait | null {
  try { return JSON.parse(readFileSync(file, 'utf8')) as SpendHookWait; } catch { return null; } // silent-read-ok: only for display; a missing or half-written file is written again at the next stop
}

export function readSpendHookWaits(): SpendHookWait[] {
  let names: string[];
  try { names = readdirSync(waitDir()); } catch { return []; } // silent-read-ok: no folder means nothing was stopped
  return names.map(name => readWait(join(waitDir(), name))).filter((w): w is SpendHookWait => w !== null).sort((a, b) => a.since.localeCompare(b.since));
}

function noteWait(feature: string, stop: { stop: string; broken: boolean } | null): void {
  const file = waitFile(feature);
  try {
    if (!stop) return rmSync(file, { force: true });
    const now = new Date().toISOString();
    mkdirSync(waitDir(), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ feature, since: readWait(file)?.since ?? now, last: now, reason: stop.stop, broken: stop.broken } satisfies SpendHookWait)}\n`);
  } catch { /* silent-read-ok: only a display record; a full or read-only disk must not change the answer */ }
}

const warned = new Set<string>();
/** The owner reads a line once per process. */
function sayOnce(line: string): void {
  if (warned.has(line)) return;
  if (warned.size > 100) warned.clear();
  warned.add(line);
  process.stderr.write(`[spend.hook] ${line}\n`);
}

function stopError(stop: { stop: string; broken: boolean }, feature: string, model: string, run: SpendRun | undefined): SpendHookStop {
  const why = stop.broken
    ? `The spending hook doesn't work, so no paid model call was made for ${feature}. ${stop.stop}. Fix it, or remove it: ${REMOVE}`
    : `Your spending hook stopped ${feature}: ${stop.stop}. What was finished is saved; run it again once the hook allows it.`;
  // The owner reads this once per reason, also when the work it stopped ends quietly.
  sayOnce(why);
  if (run?.remote) return new SpendHookStop("Stopped by the owner's rule: this needs a paid model call, and the owner of this brain doesn't allow it right now.", feature, stop.broken, model);
  return new SpendHookStop(why, feature, stop.broken, model);
}

const featureOf = (call: AIInvocation, by: AIAttribution | null, run: SpendRun | undefined): string =>
  by?.effect ?? by?.phase?.replace(/^cycle:/, '') ?? by?.job_name ?? run?.job ?? run?.command ?? call.operation;

function costOf(call: AIInvocation, usage: AIInvocationUsage, overrides: PricingOverrides | undefined): number | null {
  if (call.estimatedCostUsd !== undefined) return call.estimatedCostUsd;
  if (KIND[call.kind] !== 'chat') return usageCostUsd(call.model, usage.inputTokens, usage.outputTokens, KIND[call.kind], overrides);
  return priceChatUsage({ modelId: call.model, uncachedInputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens, cacheWriteTokens: usage.cacheWriteTokens, cacheWrite5mTokens: usage.cacheWrite5mTokens,
    cacheWrite1hTokens: usage.cacheWrite1hTokens, cacheWriteTtl: call.cacheWriteTtl, overrides, route: call.route });
}

/**
 * Asks the hook about `call`. Throws `SpendHookStop` when it says stop; otherwise returns what to run once the call is
 * over (`null` usage: unknown). A free model is never asked about.
 */
export async function askSpendHook(setting: SpendHookSetting, call: AIInvocation, by: AIAttribution | null):
Promise<((outcome: 'ok' | 'error', usage: AIInvocationUsage | null) => Promise<void>) | null> {
  const run = currentSpendRun();
  const overrides = await (run?.engine ? run.pricing ??= loadPricingOverrides(run.engine as Parameters<typeof loadPricingOverrides>[0]) : undefined);
  const price = priceFor(call.model, KIND[call.kind], overrides)?.pricing;
  if (price && price.input === 0 && price.output === 0) return null;
  const feature = featureOf(call, by, run);
  // A chat's maximum is the model's whole context window, which says nothing about this request.
  const input = call.estimatedInputTokens ?? (call.kind === 'chat' ? null : call.maxInputTokens ?? null);
  const estimate = input === null && call.estimatedCostUsd === undefined ? null
    : costOf(call, { inputTokens: input ?? 0, outputTokens: call.maxOutputTokens ?? 0 }, overrides);
  const event: SpendHookEvent = {
    v: 1, event: 'before', id: randomUUID(), feature, kind: call.kind, model: call.model,
    input_tokens: input, max_output_tokens: call.maxOutputTokens ?? null, estimate_usd: estimate,
    run: { id: run?.id ?? null, command: run?.command ?? null, job: run?.job ?? null, source: by?.source_id ?? run?.source ?? null, limit_usd: run?.limitUsd ?? null },
    caller: { remote: run?.remote === true, client: run?.client ?? null },
  };
  const example = runsShippedExample(setting);
  if (example && !exampleLimitsCover(event)) {
    noteWait(feature, null);
    if (run) run.paid = true;
    return null;
  }
  const before = run?.stopped.get(feature);
  if (before && Date.now() - before.at < SPEND_HOOK_RETRY_MS) throw before.error;
  const stop = await ask(setting, event, example && (call.forSearch === true || call.kind === 'rerank'));
  noteWait(feature, stop);
  if (stop) {
    const error = stopError(stop, feature, call.model, run);
    run?.stopped.set(feature, { error, at: Date.now() });
    throw error;
  }
  if (run) run.paid = true;
  const started = Date.now();
  return async (outcome, usage) => {
    if ('broken' in setting) return;
    try {
      await runHook(setting.argv, {
        ...event, event: 'after', outcome, ms: Date.now() - started, cost_usd: usage && costOf(call, usage, overrides),
        usage: usage && { input_tokens: usage.inputTokens, output_tokens: usage.outputTokens,
          cache_read_tokens: usage.cacheReadTokens ?? null, cache_write_tokens: usage.cacheWriteTokens ?? null },
      });
    } catch (error) {
      process.stderr.write(`[spend.hook] The hook didn't take the "after" event of ${feature}: ${(error as Error).message}. The call itself is unaffected.\n`);
    }
  };
}
