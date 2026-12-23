/**
 * A CLI command that runs inside the process that holds the brain (`gbrain serve`), for the terminal it was typed in.
 *
 * A local brain has one process at a time. While a serve holds it, the CLI hands its command over
 * (core/persistence/command-run.ts) instead of being refused. The command's code is the same as in a process of its own,
 * so what it takes from "its process" has to be the caller's: the streams it prints to, its exit code, its global flags,
 * its directory and settings, who can answer a question, and what stops it. This scope carries those. Outside it every
 * reader below keeps using the real process.
 *
 * Nothing in the scope can end the serve or write to its stdout, which is JSON-RPC: `process.exit` ends the command, and
 * writes go to the caller. `process.env` answers with the caller's settings (`callerSettings`, its unset ones too; they
 * include the marks of an agent's shell, so an owner-only step sees who asks) and this process's other variables,
 * provider keys included: the serve holds the brain's provider connections. `isTTY` tells of the caller's terminal.
 *
 * Not carried, because the runtime reads them from the process itself: a relative path given to `fs` (resolve it against
 * `hookSessionCwd()`), `os.homedir()` (the serve takes no command from another home) and the local time zone (`timeZone`).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { CliOptions } from './cli-options.ts';

/** What the calling CLI knows about itself; it travels with the command. */
export interface HostedCaller {
  /** The command word and its arguments, global flags removed. */
  argv: string[];
  cliOptions: CliOptions;
  /** Which of the caller's streams are a terminal. */
  tty: { stdin: boolean; stdout: boolean; stderr: boolean };
  jsonGuard: 'document' | 'ndjson' | null;
  hostBrain: boolean;
  /** The directory the command was typed in. */
  cwd: string;
  /** `callerSettings()` of the calling CLI. */
  env: Record<string, string>;
  /** The time zone the caller's process runs in. */
  timeZone: string;
  /** When the caller's own slow-read heartbeat started (read-heartbeat.ts). */
  slowReadStartedAt?: number;
}

const SETTING = /^(GBRAIN_\w+|CI|CLAUDECODE|(CLAUDE|CODEX|OPENCODE|OPENCLAW)_\w+|OPENCODE|PATH|TZ|TERM|NO_COLOR|FORCE_COLOR|HERMES_HOME|GROK_HOME|GEMINI_\w+_(DIR|HOME))$/;

/** The variables of this process that say how a command behaves, as opposed to a provider's key: what a command run elsewhere has to see. */
export function callerSettings(): Record<string, string> {
  return Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => SETTING.test(entry[0]) && entry[1] !== undefined));
}

export const processTimeZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

export class HostedCommand {
  exitCode: number | null = null;
  exited = false;
  /** Over: what it left running in this process no longer acts for the caller. */
  settled = false;
  /** interaction.ts said once that prompts are off. */
  promptsOffNoted = false;
  /** What `process.env` is inside the scope. */
  readonly env: Record<string, string | undefined>;
  private readonly exitHooks: Array<(code: number) => void> = [];
  constructor(readonly caller: HostedCaller, private readonly io: {
    signal: AbortSignal;
    print(stream: 'stdout' | 'final', text: string): void;
    ask(question: string): Promise<string | null>;
    /** The command stops by itself when told to, so its caller waits for what it reports. */
    stopsItself(yes: boolean): void;
    /** The calling process has ended, whether or not `signal` says so yet. */
    callerGone(): boolean;
  }) {
    this.env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !SETTING.test(key))), ...caller.env };
  }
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
  /** Throws once the caller stopped the command or is gone. */
  throwIfStopped(): void {
    if (this.signal.aborted || this.io.callerGone()) throw Object.assign(new Error('The command was stopped.'), { name: 'AbortError' });
  }
  settle(code: number): void {
    this.settled = true;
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

/** What ends a provider request: the caller's own `signal` and, in a hosted command, the calling CLI's stop. Every request with a controller of its own listens to this. */
export function withCallerStop(signal: AbortSignal | undefined): AbortSignal | undefined {
  const stop = store.getStore()?.signal;
  return signal && stop ? AbortSignal.any([signal, stop]) : signal ?? stop;
}

/** For a loop that never waits: lets this process answer others and ends the hosted command if its caller is gone. Nothing outside one. */
export async function hostedPause(): Promise<void> {
  const command = store.getStore();
  if (!command) return;
  await new Promise(done => setImmediate(done));
  command.throwIfStopped();
}

export function withHostedCommand<T>(command: HostedCommand, fn: () => Promise<T>): Promise<T> {
  installHostedProcess();
  return store.run(command, fn);
}

let uninstall: (() => void) | undefined;

/** `process.exit`, `process.stdout.write`, `process.env`, `process.cwd` and `isTTY` ask the scope first; outside it they are what they were. Idempotent. */
function installHostedProcess(): void {
  if (uninstall) return;
  const exit = process.exit, write = process.stdout.write, env = process.env, cwd = process.cwd;
  const active = (): HostedCommand | undefined => { const command = store.getStore(); return command?.settled ? undefined : command; };
  const settings = (): NodeJS.ProcessEnv => active()?.env ?? env;
  /** A change never reaches this process, also from work a finished command left behind. */
  const changed = (): NodeJS.ProcessEnv => store.getStore()?.env ?? env;
  process.env = new Proxy(env, {
    get: (_, key) => Reflect.get(settings(), key),
    set: (_, key, value) => Reflect.set(changed(), key, store.getStore() ? String(value) : value),
    has: (_, key) => Reflect.has(settings(), key),
    deleteProperty: (_, key) => Reflect.deleteProperty(changed(), key),
    defineProperty: (_, key, descriptor) => Reflect.defineProperty(changed(), key, descriptor),
    ownKeys: () => Reflect.ownKeys(settings()),
    getOwnPropertyDescriptor: (_, key) => Reflect.getOwnPropertyDescriptor(settings(), key),
  });
  process.cwd = () => active()?.caller.cwd ?? cwd.call(process);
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
  const terminals = (['stdin', 'stdout', 'stderr'] as const).map(name => {
    const stream = process[name], was = stream.isTTY, own = Object.getOwnPropertyDescriptor(stream, 'isTTY');
    Object.defineProperty(stream, 'isTTY', { configurable: true, enumerable: true, get: () => { const command = active(); return command ? command.caller.tty[name] : was; } });
    return () => { if (own) Object.defineProperty(stream, 'isTTY', own); else delete (stream as { isTTY?: boolean }).isTTY; };
  });
  uninstall = () => { for (const restore of terminals) restore(); process.exit = exit; process.stdout.write = write; process.env = env; process.cwd = cwd; };
}

/** Test-only: the patches are process-global, so a test that hosts a command in its own process takes them back out. */
export function _uninstallHostedProcessForTests(): void {
  uninstall?.();
  uninstall = undefined;
}
