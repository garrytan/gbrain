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
 * Windows has no path that is always an empty file, so there only `.env` is
 * switched off. In the first line, `\_` separates two arguments and `\c` ends
 * the list for `env -S`; Bun's Windows launcher passes the text on as it is,
 * and its last `--config=` puts the default back.
 */
import { isAbsolute, relative, resolve } from 'path';

export const BUN_START_FLAGS: readonly string[] = process.platform === 'win32'
  ? ['--no-env-file']
  : ['--no-env-file', '--config=/dev/null', '--tsconfig-override=/dev/null'];

const SRC_ROOT = resolve(import.meta.dir, '..');

const isBun = (program: unknown): boolean => typeof program === 'string' && /(?:^|[\\/])bun(?:\.exe)?$/i.test(program);

const isGbrainCli = (file: string): boolean => /[\\/]src[\\/]cli\.ts$/.test(file);

function isOwnScript(file: unknown): boolean {
  if (typeof file !== 'string' || !isAbsolute(file)) return false;
  if (file === process.argv[1]) return isGbrainCli(file);
  const rel = relative(SRC_ROOT, file);
  return /\.[cm]?[jt]s$/.test(rel) && !rel.startsWith('..') && !isAbsolute(rel);
}

/** The start flags `execArgv` does not already settle. */
export function missingBunStartFlags(execArgv: readonly string[]): string[] {
  return BUN_START_FLAGS.filter((flag) => {
    const name = flag.split('=')[0]!;
    return !execArgv.some((a) => a.split('=')[0] === name || (name === '--no-env-file' && a.split('=')[0] === '--env-file')
      || (name === '--config' && a === '-c'));
  });
}

/** `argv` with the start flags wherever it runs one of gbrain's own scripts with Bun, also behind a wrapper such as tini. */
export function withBunStartFlags<T>(argv: readonly T[]): T[] {
  const at = argv.findIndex((program, i) => isBun(program) && isOwnScript(argv[i + 1]));
  return at === -1 ? [...argv] : [...argv.slice(0, at + 1), ...(BUN_START_FLAGS as readonly unknown[] as T[]), ...argv.slice(at + 1)];
}
