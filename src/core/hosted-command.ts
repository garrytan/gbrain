/**
 * A CLI command that runs inside the process that holds the brain (`gbrain serve`), for the terminal it was typed in.
 *
 * A local brain has one process at a time. While a serve holds it, the CLI hands its command over
 * (core/persistence/command-run.ts) instead of being refused. The command's code is the same as in a process of its own,
 * so what it takes from "its process" has to be the caller's: the streams it prints to, its exit code, its global flags,
 * who can answer a question, and what stops it. This scope carries those. Outside it every reader below keeps using the
 * real process.
 *
 * Nothing in the scope can end the serve or write to its stdout, which is JSON-RPC: `process.exit` ends the command, and
 * writes go to the caller.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { CliOptions } from './cli-options.ts';

/** What the calling CLI knows about itself; it travels with the command. */
export interface HostedCaller {
  /** The command word and its arguments, global flags removed. */
  argv: string[];
  cliOptions: CliOptions;
  /** Someone can answer a prompt in the caller's terminal. */
  interactive: boolean;
  humanStdout: boolean;
  humanStderr: boolean;
  jsonGuard: 'document' | 'ndjson' | null;
  /** The agent the caller runs under (interaction.ts ownerWriteAgentMarker). */
  agentMarker?: string;
  hostBrain: boolean;
  /** When the caller's own slow-read heartbeat started (read-heartbeat.ts). */
  slowReadStartedAt?: number;
}

export class HostedCommand {
  exitCode: number | null = null;
  exited = false;
  private readonly exitHooks: Array<(code: number) => void> = [];
  constructor(readonly caller: HostedCaller, private readonly io: {
    signal: AbortSignal;
    print(stream: 'stdout' | 'final', text: string): void;
    ask(question: string): Promise<string | null>;
    /** The command stops by itself when told to, so its caller waits for what it reports. */
    stopsItself(yes: boolean): void;
  }) {}
  /** Aborted when the caller asked for a stop or is gone. */
  get signal(): AbortSignal { return this.io.signal; }
  stdout(text: string): void { this.io.print('stdout', text); }
  /** The result document: it reaches the caller's stdout even where `--json` keeps other output off it. */
  final(text: string): void { this.io.print('final', text); }
  ask(question: string): Promise<string | null> { return this.io.ask(question); }
  onExit(hook: (code: number) => void): void { this.exitHooks.push(hook); }
  /** The first exit is the command's exit, also when something in between catches it. */
  exit(code: number): never {
    if (!this.exited) { this.exited = true; this.exitCode = code; }
    throw new HostedCommandExit(this.exitCode ?? code);
  }
  settle(code: number): void {
    for (const hook of this.exitHooks.splice(0)) hook(code);
  }
  /** `registerSignalOwner` inside the scope: one call when the caller stops, never a second. */
  ownStop(onStop: () => void): () => void {
    this.io.stopsItself(true);
    if (this.signal.aborted) onStop();
    else this.signal.addEventListener('abort', onStop, { once: true });
    return () => { this.io.stopsItself(false); this.signal.removeEventListener('abort', onStop); };
  }
}

/** Thrown by `process.exit` inside the scope; it ends the command and is no error to report. */
export class HostedCommandExit extends Error {
  constructor(readonly code: number) { super(`the command ended with exit code ${code}`); this.name = 'HostedCommandExit'; }
}

const store = new AsyncLocalStorage<HostedCommand>();

export function hostedCommand(): HostedCommand | undefined { return store.getStore(); }

export function withHostedCommand<T>(command: HostedCommand, fn: () => Promise<T>): Promise<T> {
  installHostedProcess();
  return store.run(command, fn);
}

let uninstall: (() => void) | undefined;

/** `process.exit` and `process.stdout.write` ask the scope first; outside it they are what they were. Idempotent. */
function installHostedProcess(): void {
  if (uninstall) return;
  const exit = process.exit, write = process.stdout.write;
  process.exit = ((code?: number | string | null): never => {
    const command = store.getStore();
    if (!command) return exit.call(process, code as number);
    return command.exit(Number(code ?? command.exitCode ?? 0) || 0);
  }) as typeof process.exit;
  process.stdout.write = function (this: NodeJS.WriteStream, chunk: unknown, ...rest: unknown[]): boolean {
    const command = store.getStore();
    if (!command) return (write as (...args: unknown[]) => boolean).call(this, chunk, ...rest);
    const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8');
    if (text) command.stdout(text);
    const callback = rest.find(arg => typeof arg === 'function') as (() => void) | undefined;
    if (callback) queueMicrotask(callback);
    return true;
  } as typeof process.stdout.write;
  uninstall = () => { process.exit = exit; process.stdout.write = write; };
}

/** Test-only: the patches are process-global, so a test that hosts a command in its own process takes them back out. */
export function _uninstallHostedProcessForTests(): void {
  uninstall?.();
  uninstall = undefined;
}
