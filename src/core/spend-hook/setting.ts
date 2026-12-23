/**
 * `spend.hook`: a program the user names, run before and after every paid model call (hook.ts). This file holds what
 * every call needs to know first: whether a hook is set, and which run the call belongs to.
 *
 * The setting lives only in this machine's ~/.gbrain/config.json, like `minions.terminal_hook`. It is never read from
 * the shared database, MCP or job data, so nobody who can only write there chooses what runs. Each machine that makes
 * paid calls needs its own. It is read again whenever the file changes, so a running server follows a change.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { configPath, gbrainPath } from '../config.ts';
import type { PricingOverrides } from '../budget/reservation-cost.ts';

export const SPEND_HOOK_KEY = 'spend.hook';

/** The argv a value names. Throws with what is wrong. */
export function parseSpendHook(raw: unknown): string[] {
  let value = raw;
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw); } catch { throw new Error(`${SPEND_HOOK_KEY} must be a JSON array, e.g. '["/full/path/my-hook"]'`); }
  }
  if (!Array.isArray(value) || value.length === 0 || !value.every(a => typeof a === 'string' && a.length > 0 && !a.includes('\0'))) {
    throw new Error(`${SPEND_HOOK_KEY} must be a JSON array of strings: the program and its arguments, no shell, e.g. '["/full/path/my-hook"]'`);
  }
  if (!isAbsolute(value[0] as string)) throw new Error(`${SPEND_HOOK_KEY}: name the program by its full path (got '${value[0]}')`);
  return value as string[];
}

/** The user's copy of the example program (examples/spend-limits/), which move-caps.ts puts there when he had set limits in GBrain. */
export const exampleProgramPath = (): string => gbrainPath('spend-limits.mjs');

/** `argv`, or why the stored value can't be used. A hook nobody can read stops paid calls; it never lets them pass. */
export type SpendHookSetting = { argv: string[] } | { broken: string };

let cached: { path: string; stamp: string; setting: SpendHookSetting | null } | null = null;

export function readSpendHook(): SpendHookSetting | null {
  const path = configPath();
  let stamp: string;
  try { const s = statSync(path, { bigint: true }); stamp = `${s.mtimeNs}:${s.size}:${s.ino}`; } catch { return null; } // silent-read-ok: no config file on this machine names no hook
  if (cached?.path === path && cached.stamp === stamp) return cached.setting;
  let setting: SpendHookSetting | null;
  try {
    const raw = (JSON.parse(readFileSync(path, 'utf8')) as { spend?: { hook?: unknown } } | null)?.spend?.hook;
    setting = raw == null ? null : { argv: parseSpendHook(raw) };
  } catch (error) {
    setting = { broken: error instanceof SyntaxError ? `${path} is not valid JSON` : (error as Error).message };
  }
  cached = { path, stamp, setting };
  return setting;
}

/** One command, job, tool call or background write: the unit the hook sees as `run`, and the reach of its "stop". */
export interface SpendRun {
  id: string;
  command?: string | null;
  job?: string | null;
  source?: string | null;
  /** What the person typed as `--max-usd`. */
  limitUsd?: number | null;
  /** The call came over MCP or HTTP; `client` names who. */
  remote?: boolean;
  client?: string | null;
  /** The brain, for the user's own model prices (`pricing.overrides`) in the estimates. */
  engine?: { getConfig(key: string): Promise<string | null | undefined> } | null;
  pricing?: Promise<PricingOverrides | undefined>;
  /** Features the hook stopped in this run: their next call gets the same error without asking again. */
  readonly stopped: Map<string, { error: Error; at: number }>;
  /** A paid call of this run went ahead. */
  paid?: boolean;
}

/** After a "stop" the same work asks again this much later: a waiting job, a page's embedding, a run that is still going. */
export const SPEND_HOOK_RETRY_MS = 60 * 60 * 1000;

/** What a command says when the hook ended its run. */
export const SPEND_HOOK_ENDED = 'Your spend.hook stopped the paid calls. What is done is saved; run the same command again once the hook allows them.';

const runs = new AsyncLocalStorage<SpendRun>();

/** Runs `fn` as a run of its own. */
export function withSpendRun<T>(run: Omit<SpendRun, 'stopped' | 'pricing'>, fn: () => T): T {
  return runs.run({ ...run, stopped: new Map() }, fn);
}

export function currentSpendRun(): SpendRun | undefined { return runs.getStore(); }

/**
 * Makes the rest of this process one run, for a CLI command. Processes that stay up (a server, autopilot, a job worker)
 * don't: each call, cycle and job they work on is a run of its own.
 */
export function enterCommandSpendRun(command: string, args: readonly string[]): void {
  if (command === 'serve' || command === 'autopilot' || (command === 'jobs' && ['work', 'supervisor', 'run-child'].includes(args[0] ?? ''))) return;
  runs.enterWith({ id: `command:${randomUUID()}`, command, limitUsd: typedLimitUsd(args), stopped: new Map() });
}

/** Names the brain of a run that started before it was connected (a CLI command). */
export function nameSpendRunEngine(engine: SpendRun['engine']): void {
  const run = runs.getStore();
  if (run && !run.engine) run.engine = engine;
}

/** The amount in a command's `--max-usd` (or one of its other spellings); null for none, `off`, or one that isn't a number. */
export function typedLimitUsd(args: readonly string[]): number | null {
  for (let i = 0; i < args.length; i++) {
    const match = /^--(?:max-usd|max-cost|max-cost-usd|budget-usd)(?:=(.*))?$/.exec(args[i]!);
    if (!match) continue;
    const usd = Number.parseFloat(match[1] ?? args[i + 1] ?? '');
    return Number.isFinite(usd) ? usd : null;
  }
  return null;
}

/** Whether `error`, or what caused it, is the hook's "stop" (`SpendHookStop`, hook.ts): a pause, never a failure of the work. */
export function isSpendHookStop(error: unknown): error is Error {
  return spendHookStopIn(error) !== null;
}

/** The hook's "stop" in an error's chain of causes. */
export function spendHookStopIn(error: unknown): Error | null {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current && typeof current === 'object'; depth++) {
    if ((current as { code?: unknown }).code === 'spend_hook_stop' && current instanceof Error) return current;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}
