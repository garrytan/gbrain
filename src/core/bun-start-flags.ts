/**
 * How gbrain starts itself under Bun. Bun reads `.env` and `bunfig.toml` from
 * the current directory, and `tsconfig.json` or `jsconfig.json` from there or
 * any folder above, before a script's first line runs. gbrain is started in
 * folders it knows nothing about, so none of them may count.
 *
 * `src/cli.ts` carries the same flags in its first line, which covers every
 * start through the `gbrain` link. These constants cover the starts that name
 * Bun and the script themselves; `spawn.ts` adds them to gbrain's own.
 *
 * The path that is always an empty file is `/dev/null`, and `C:/Windows/NUL` on
 * Windows: Bun opens any path that ends in `\NUL` as that device. It first asks
 * whether `--tsconfig-override` names a folder, and a plain `NUL` would ask the
 * folder gbrain is started in; only an administrator can create one in `C:\Windows`.
 * The first line is read in three ways, and Bun takes the last `--config` and
 * the last `--tsconfig-override` it is given:
 * - Linux hands the whole line to `env -S`, where `\_` separates two arguments
 *   and `\c` ends the list, so the rest of the line does not count.
 * - macOS splits the line at every space before `env` runs, so Bun gets each
 *   word as it is written, and the last two name `/dev/null`.
 * - Bun's Windows launcher honors the double quotes, so what follows
 *   the `NUL` flags is part of a `--conditions` value and those two count.
 * `--conditions` only adds names that no package uses.
 */
import { dirname, isAbsolute, normalize, resolve, sep } from 'path';
import { fileURLToPath } from 'node:url';

export const BUN_START_FLAGS: readonly string[] = sep === '\\'
  ? ['--no-env-file', '--config=C:/Windows/NUL', '--tsconfig-override=C:/Windows/NUL']
  : ['--no-env-file', '--config=/dev/null', '--tsconfig-override=/dev/null'];

/** gbrain's own `src` folder. Read from the URL: a Node host (the OpenClaw plugin) has no `import.meta.dir`. */
const srcRoot = (): string => resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Whether `program` is a Bun executable, `bun-profile` and `BUN.EXE` included. */
export const isBun = (program: unknown): boolean => typeof program === 'string' && /(?:^|[\\/])bun(?:-[a-z0-9-]+)?(?:\.exe)?$/i.test(program);

const isGbrainCli = (file: string): boolean => /[\\/]src[\\/]cli\.ts$/.test(file);

function isOwnScript(file: unknown): boolean {
  if (typeof file !== 'string' || !isAbsolute(file)) return false;
  if (file === process.argv[1]) return isGbrainCli(file);
  return /\.[cm]?[jt]s$/.test(file) && normalize(file).startsWith(srcRoot() + sep);
}

const nameOf = (arg: string): string => arg === '-c' ? '--config' : arg.split('=')[0]!;

/** The start flags `execArgv` does not already settle. Bun takes the last one it is given, and without a path (`--config=`, as older Windows launchers pass it) it reads the current folder's file all the same. */
export function missingBunStartFlags(execArgv: readonly string[]): string[] {
  return BUN_START_FLAGS.filter((flag) => {
    const name = nameOf(flag);
    const last = execArgv.findLast((a) => nameOf(a) === name || (name === '--no-env-file' && nameOf(a) === '--env-file'));
    return last === undefined || last === `${name}=`;
  });
}

/** Bun's own arguments `given`, with the start flags they lack in place of those that name no file. */
export function bunStartArgs(given: readonly string[]): string[] {
  const missing = missingBunStartFlags(given);
  return [...missing, ...given.filter((a) => !missing.some((flag) => nameOf(flag) === nameOf(a)))];
}

/** `argv` with the start flags wherever it runs one of gbrain's own scripts with Bun, also behind a wrapper such as tini. */
export function withBunStartFlags<T>(argv: readonly T[]): T[] {
  const at = argv.findIndex(isBun);
  if (at === -1) return [...argv];
  let script = at + 1;
  while (typeof argv[script] === 'string' && /^(?:run$|-)/.test(argv[script] as string)) script++;
  if (!isOwnScript(argv[script])) return [...argv];
  return [...argv.slice(0, at + 1), ...(bunStartArgs(argv.slice(at + 1, script) as unknown[] as string[]) as unknown[] as T[]), ...argv.slice(script)];
}
