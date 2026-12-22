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
import { dirname, isAbsolute, normalize, resolve, sep } from 'path';
import { fileURLToPath } from 'node:url';

export const BUN_START_FLAGS: readonly string[] = process.platform === 'win32'
  ? ['--no-env-file']
  : ['--no-env-file', '--config=/dev/null', '--tsconfig-override=/dev/null'];

/** gbrain's own `src` folder. Read from the URL: a Node host (the OpenClaw plugin) has no `import.meta.dir`. */
const srcRoot = (): string => resolve(dirname(fileURLToPath(import.meta.url)), '..');

const isBun = (program: unknown): boolean => typeof program === 'string' && /(?:^|[\\/])bun(?:-[a-z0-9-]+)?(?:\.exe)?$/i.test(program);

const isGbrainCli = (file: string): boolean => /[\\/]src[\\/]cli\.ts$/.test(file);

function isOwnScript(file: unknown): boolean {
  if (typeof file !== 'string' || !isAbsolute(file)) return false;
  if (file === process.argv[1]) return isGbrainCli(file);
  return /\.[cm]?[jt]s$/.test(file) && normalize(file).startsWith(srcRoot() + sep);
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
  const at = argv.findIndex(isBun);
  if (at === -1) return [...argv];
  let script = at + 1;
  while (typeof argv[script] === 'string' && /^(?:run$|-)/.test(argv[script] as string)) script++;
  if (!isOwnScript(argv[script])) return [...argv];
  const missing = missingBunStartFlags(argv.slice(at + 1, script) as unknown[] as string[]);
  return [...argv.slice(0, at + 1), ...(missing as unknown[] as T[]), ...argv.slice(at + 1)];
}
