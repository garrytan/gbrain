/**
 * Work the process that holds a local brain does for a CLI, and the conversation the two have about it. Used by a hosted
 * sync (source-sync-run.ts, #13297) and by a hosted command (command-run.ts).
 *
 * - `start` (each caller's own) registers the run; the first `poll` begins the work. Each `poll` returns the output after
 *   `after` (the entries before it are acknowledged and dropped), waiting briefly for some.
 * - `answer` replies to a question the work asks the CLI's terminal; `stop` cancels the work as Ctrl-C does.
 *
 * Every action needs the `cli` registration that started the run, verified on each call. A run whose CLI is gone or stops
 * polling is cancelled, as a CLI that dies takes its own work with it, and the owner's disconnect cancels and awaits every
 * run.
 */
import { AsyncResource } from 'node:async_hooks';
import type { BrainEngine } from '../engine.ts';
import { redactConnectionInfo } from '../audit/redact-connection-info.ts';
import { isPidAlive } from '../autopilot-lock.ts';
import { installOutputCapture, OutputCapture, withOutputCapture } from '../cli-socket/output-capture.ts';
import { serializeOperationError } from '../cli-socket/protocol.ts';
import { lastCommittedProgressAt, lastForwardProgressAt } from '../forward-progress.ts';
import { OperationError, opError } from '../ops/contract.ts';
import { trustedCliRequired } from '../ops/op-fix.ts';
import { CALLER_ENV, type CallerEnv } from '../session-cwd.ts';
import { SyncLockBusyError } from '../sync-lock.ts';
import { currentVerifiedLocalWriter, type VerifiedLocalWriter } from './identity.ts';
import { isWriteRequestId } from './types.ts';

/** `final`: a hosted command's result document. `json`: a hosted sync's. */
export type HostedStream = 'stdout' | 'stderr' | 'json' | 'final';
export type HostedFailure =
  | { kind: 'operation'; error: Record<string, unknown> }
  | { kind: 'lock_busy'; message: string; lock_key: string }
  | { kind: 'error'; message: string };
export interface HostedPoll {
  output: Array<[HostedStream, string]>;
  next: number;
  /** Changes when the owner committed work or made progress since the last poll (the CLI's own deadline extends on it). */
  committed_at: number;
  progress_at: number;
  question?: string;
  /** The work ends by itself after a stop, so the CLI waits for what it reports. */
  stops?: true;
  done?: { exit_code: number | null; failure?: HostedFailure };
}

const POLL_WAIT_MS = 1_000;
const POLL_BYTES = 1024 * 1024;
const TICK_MS = 1_000;
/** Test seam: ticks without a poll before a run is cancelled. Ticks, not wall clock: a busy event loop delays the polls and the ticks alike. */
export const hostedRunAbandon = { ticks: 60, tickMs: TICK_MS };

/** The CLI process a run belongs to. */
export interface HostedClient { owner: string; brain: string; pid: number }

export class HostedRun extends OutputCapture {
  /**
   * `owner`: the CLI registration that started the run; no other one may read, answer or stop it. `cli`: that CLI's process.
   */
  constructor(readonly owner: string, readonly brain: string, readonly cli: number) { super(); }
  /** The work, until the first poll starts it: a CLI that ended while its start was on the way never polls. */
  begin?: () => void;
  readonly controller = new AbortController();
  readonly entries: Array<[HostedStream, string]> = [];
  dropped = 0;
  quietTicks = 0;
  stops = false;
  question?: { text: string; answer: (text: string | null) => void };
  done?: HostedPoll['done'];
  settled: Promise<void> = Promise.resolve();
  private waiting = new Set<() => void>();

  override push(stream: HostedStream, text: string): void {
    this.entries.push([stream, text]);
    this.wake();
  }
  /** Asks the CLI's terminal; null when nobody answers. */
  ask(text: string): Promise<string | null> {
    return new Promise(resolve => {
      this.question = { text, answer: reply => { this.question = undefined; resolve(reply); } };
      this.wake();
      if (this.controller.signal.aborted) this.question.answer(null);
    });
  }
  /** A CLI that a signal ended may not have reached a busy owner with its stop; its process being gone says the same. */
  get orphaned(): boolean { return !isPidAlive(this.cli); }
  wake(): void {
    for (const settle of [...this.waiting]) settle();
  }
  async news(after: number): Promise<void> {
    if (this.done || this.question || this.dropped + this.entries.length > after) return;
    await new Promise<void>(resolve => {
      const settle = () => { clearTimeout(timer); this.waiting.delete(settle); resolve(); };
      const timer = setTimeout(settle, POLL_WAIT_MS);
      this.waiting.add(settle);
    });
  }
}

const runs = new Map<string, HostedRun>();
export const hasHostedRun = (id: string): boolean => runs.has(id);

/** The verified CLI registration behind this administration call; no other lane may run work here. */
export function hostedCaller(what: string): VerifiedLocalWriter {
  const writer = currentVerifiedLocalWriter();
  if (!writer || writer.remote || writer.principal.kind !== 'local_cli') throw trustedCliRequired(`${what} requires a current trusted CLI registration.`);
  return writer;
}

/** The part of a `start` every hosted run needs; null when it is malformed. */
export function readHostedStart(params: Record<string, unknown>): { args: string[]; cwd: string; env: CallerEnv; brain: string | null; brainId: string; pid: number; interactive: boolean } | null {
  const { args, cwd, env, brain, brain_id, interactive, pid } = params;
  if (!Array.isArray(args) || args.length > 1_000 || args.some(arg => typeof arg !== 'string' || arg.length > 32_768 || arg.includes('\0'))
    || typeof cwd !== 'string' || typeof interactive !== 'boolean' || brain !== null && typeof brain !== 'string' || typeof brain_id !== 'string' || !Number.isSafeInteger(pid)
    || typeof env !== 'object' || env === null || Object.entries(env).some(([key, value]) => !(CALLER_ENV as readonly string[]).includes(key) || typeof value !== 'string' || value.length > 4_096)
    || (params.dry_run === true) !== args.includes('--dry-run')) return null;
  return { args, cwd, env: env as CallerEnv, brain, brainId: brain_id, pid: pid as number, interactive };
}

/** `poll`, `answer` and `stop`, for the registration that started the run. */
export async function controlHostedRun(params: Record<string, unknown>, owner: string, refusals: { invalid(): OperationError; gone(): OperationError }): Promise<Record<string, unknown>> {
  if (!isWriteRequestId(params.run_id)) throw refusals.invalid();
  const run = runs.get(params.run_id);
  if (run?.owner !== owner) throw refusals.gone();
  run.quietTicks = 0;
  switch (params.action) {
    case 'stop': run.controller.abort(new Error('SIGINT')); run.question?.answer(null); return {};
    case 'answer':
      if (typeof params.yes === 'boolean') run.question?.answer(params.yes ? 'y' : 'n');
      else if (params.text === null || typeof params.text === 'string') run.question?.answer(params.text);
      else throw refusals.invalid();
      return {};
    case 'poll': {
      const after = params.after;
      if (typeof after !== 'number' || !Number.isSafeInteger(after) || after < run.dropped) throw refusals.invalid();
      if (!run.orphaned) run.begin?.();
      run.entries.splice(0, after - run.dropped);
      run.dropped = after;
      await run.news(after);
      run.quietTicks = 0;
      const output: HostedPoll['output'] = [];
      for (let bytes = 0; output.length < run.entries.length && bytes < POLL_BYTES;) {
        const entry = run.entries[output.length]!;
        output.push(entry);
        bytes += Buffer.byteLength(entry[1]);
      }
      const all = output.length === run.entries.length;
      return { output, next: after + output.length, committed_at: lastCommittedProgressAt(), progress_at: lastForwardProgressAt(), ...(run.stops ? { stops: true as const } : {}),
        ...(all && run.question ? { question: run.question.text } : {}), ...(all && run.done ? { done: run.done } : {}) } satisfies HostedPoll;
    }
    default: throw refusals.invalid();
  }
}

/** Registers a run; `work` starts with its first poll, prints into it and returns the exit code it leaves. */
export function hostRun(engine: BrainEngine, id: string, client: HostedClient, work: (run: HostedRun) => Promise<number | null>): void {
  const run = new HostedRun(client.owner, client.brain, client.pid);
  runs.set(id, run);
  const cancel = async () => { run.controller.abort(new Error('SIGINT')); run.question?.answer(null); await run.settled; };
  const unregister = engine.registerBeforeDisconnect(cancel);
  const ticker = setInterval(() => {
    if (++run.quietTicks < hostedRunAbandon.ticks && !run.orphaned) return;
    if (!run.done && !run.begin) { void cancel(); return; }
    if (run.begin) unregister();
    clearInterval(ticker);
    runs.delete(id);
  }, hostedRunAbandon.tickMs);
  ticker.unref?.();
  const settle = async () => {
    installOutputCapture();
    let done: HostedPoll['done'];
    try {
      // Stopped before it began: nothing ran.
      done = { exit_code: run.controller.signal.aborted ? 130 : await withOutputCapture(run, () => work(run)) };
    } catch (error) {
      done = { exit_code: null, failure: failureOf(error) };
    }
    unregister();
    run.done = done;
    run.wake();
  };
  // The first poll runs in its own caller's shell; the work keeps the one its start named.
  run.begin = AsyncResource.bind(() => { run.begin = undefined; run.settled = settle(); });
}

function failureOf(error: unknown): HostedFailure {
  if (error instanceof OperationError) return { kind: 'operation', error: serializeOperationError(error) };
  if (error instanceof SyncLockBusyError) return { kind: 'lock_busy', message: error.message, lock_key: error.lockKey };
  return { kind: 'error', message: redactConnectionInfo(error instanceof Error ? error.message : String(error)) };
}

/** A CLI whose process the owner cannot see (another PID namespace) could end without a trace; it keeps its own path. */
export const hostedClientVisible = (pid: number): boolean => isPidAlive(pid);
