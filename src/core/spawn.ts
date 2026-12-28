/**
 * The one module in src/ that launches subprocesses, so that none of them
 * opens a console window on Windows (#4992). Contributed by
 * @rokas-tarasevicius (PR #6105); wave 14 lands it as a ratchet, so sites
 * still importing child_process directly are listed in
 * scripts/check-windows-hide.ts and migrate one by one.
 *
 * On Windows a `detached: true` child has no console (Bun starts it with
 * DETACHED_PROCESS). Every console program such a process launches without
 * `windowsHide` gets a new, visible console window that takes keyboard focus:
 * git, PowerShell, or the CLI re-executing itself. Any gbrain command can run
 * that way (the Stop-hook push, the backup check, the job supervisor, its
 * worker and every job child), so each wrapper here defaults
 * `windowsHide: true`. An explicit `windowsHide: false` is kept, for a launcher
 * that must show a window. The option does nothing on other platforms.
 *
 * The wrappers also add Bun's start flags (bun-start-flags.ts) when gbrain runs
 * one of its own scripts, so a child never reads the settings files of the
 * folder it starts in.
 *
 * The wrappers look up `child_process` and `Bun` at call time, so a test's
 * `spyOn(childProcess, 'spawn')` or `spyOn(Bun, 'spawn')` still sees the call.
 * `scripts/check-windows-hide.ts` (in `bun run verify`) fails on any other
 * runtime use of `child_process` or `Bun.spawn*` in src/ outside its
 * not-yet-migrated list.
 *
 * Trade-off (Windows only): with every stdio stream piped or ignored, libuv
 * turns `windowsHide` into CREATE_NO_WINDOW and the child gets a windowless
 * console of its own, so a program that prompts on the console directly
 * prompts invisibly. gbrain's networked git calls set GIT_TERMINAL_PROMPT=0
 * (and git-remote.ts SSH_ASKPASS_REQUIRE=never); launches with inherited
 * stdio still attach to the terminal.
 */
import * as childProcess from 'node:child_process';
import { promisify } from 'node:util';
import { withBunStartFlags } from './bun-start-flags.ts';

export type {
  ChildProcess,
  ExecFileException,
  ExecFileSyncOptionsWithStringEncoding,
  SpawnOptions,
} from 'node:child_process';

type Options = { windowsHide?: boolean } | null | undefined;

/** Call a launcher past its overloads; each wrapper keeps the original's type. */
function launch(fn: unknown, ...args: unknown[]): unknown {
  return (fn as (...a: unknown[]) => unknown)(...args);
}

/** `options` with `windowsHide` defaulted to true. */
function hidden(options: unknown): object {
  const given = options as Options;
  return { ...given, windowsHide: given?.windowsHide ?? true };
}

/** Node's `(file, args?, options?)` overloads as `[file, args, hidden options]`, with Bun's start flags for gbrain's own scripts. */
function command(file: string, rest: unknown[]): [unknown, unknown[], object] {
  const [first, second] = rest;
  const [args, options] = Array.isArray(first) || first == null ? [first ?? [], second] : [[], first];
  const [program, ...args2] = withBunStartFlags<unknown>([file, ...args]);
  return [program, args2, hidden(options)];
}

/** A trailing callback, removed from `rest`. */
function takeCallback(rest: unknown[]): unknown[] {
  return typeof rest[rest.length - 1] === 'function' ? [rest.pop()] : [];
}

export const spawn = ((file: string, ...rest: unknown[]) =>
  launch(childProcess.spawn, ...command(file, rest))) as typeof childProcess.spawn;

export const spawnSync = ((file: string, ...rest: unknown[]) =>
  launch(childProcess.spawnSync, ...command(file, rest))) as typeof childProcess.spawnSync;

export const execFileSync = ((file: string, ...rest: unknown[]) =>
  launch(childProcess.execFileSync, ...command(file, rest))) as typeof childProcess.execFileSync;

export const execSync = ((line: string, options?: unknown) =>
  launch(childProcess.execSync, line, hidden(options))) as typeof childProcess.execSync;

export const execFile = ((file: string, ...rest: unknown[]) => {
  const callback = takeCallback(rest);
  return launch(childProcess.execFile, ...command(file, rest), ...callback);
}) as typeof childProcess.execFile;

export const exec = ((line: string, ...rest: unknown[]) => {
  const callback = takeCallback(rest);
  return launch(childProcess.exec, line, hidden(rest[0]), ...callback);
}) as typeof childProcess.exec;

// `promisify(execFile)` / `promisify(exec)` resolve `{ stdout, stderr }`
// through Node's custom promisified forms; keep that shape for the wrappers.
Object.defineProperty(execFile, promisify.custom, {
  value: (file: string, ...rest: unknown[]) =>
    launch(promisify(childProcess.execFile), ...command(file, rest)),
});
Object.defineProperty(exec, promisify.custom, {
  value: (line: string, options?: unknown) =>
    launch(promisify(childProcess.exec), line, hidden(options)),
});

export const bunSpawn = ((first: unknown, options?: unknown) =>
  Array.isArray(first)
    ? launch(Bun.spawn, withBunStartFlags(first), hidden(options))
    : launch(Bun.spawn, hidden({ ...(first as object), cmd: withBunStartFlags((first as { cmd: unknown[] }).cmd) }))) as typeof Bun.spawn;

export const bunSpawnSync = ((first: unknown, options?: unknown) =>
  Array.isArray(first)
    ? launch(Bun.spawnSync, withBunStartFlags(first), hidden(options))
    : launch(Bun.spawnSync, hidden({ ...(first as object), cmd: withBunStartFlags((first as { cmd: unknown[] }).cmd) }))) as typeof Bun.spawnSync;

const CLAUDE_BINARY_NAMES = new Set(['claude', 'claude.exe', 'claude.cmd']);

export function isClaudeBinary(bin: string | undefined): boolean {
  if (!bin) return false;
  const base = bin.split(/[\\/]/).pop()?.toLowerCase() ?? '';
  return CLAUDE_BINARY_NAMES.has(base);
}
