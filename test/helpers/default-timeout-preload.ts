/**
 * Pre-test setup: apply `bunfig.toml`'s `[test] timeout` to plain `bun test`
 * invocations without overriding an explicit CLI `--timeout` flag.
 *
 * Why this exists: Bun (verified through 1.4.4, oven-sh/bun#7789) ignores
 * `[test] timeout` in `bunfig.toml`, leaving plain `bun test` at 5000ms for
 * both tests and hooks. Calling `setDefaultTimeout()` once at preload top level
 * only covers the first test file in a sequential multi-file process because
 * Bun resets the default timeout between files. Registering an `onLoad` hook
 * that calls `setDefaultTimeout(timeoutMs)` as each test file loads applies the
 * configured default across every file in sequential and `--parallel` runs
 * while keeping line numbers unmodified and letting per-file
 * `setDefaultTimeout()` and per-test/per-hook timeouts win.
 *
 * When the caller passes `--timeout` explicitly on the CLI (e.g. CI runners
 * passing `--timeout=60000`, `--timeout=120000`, or `--timeout=3600000`),
 * this preload does nothing so CLI flags always win with zero `onLoad` work.
 *
 * Imported by `bunfig.toml` via
 * `preload = [..., "./test/helpers/default-timeout-preload.ts"]`.
 */
import { plugin } from 'bun';
import { setDefaultTimeout } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const FALLBACK_TEST_TIMEOUT_MS = 60_000;

const TEST_FILE_FILTER = /[._](?:test|spec)\.[cm]?[jt]sx?$/;

const VALUE_TAKING_FLAGS = new Set([
  '-t',
  '--test-name-pattern',
  '--reporter',
  '--reporter-outfile',
  '--coverage-reporter',
  '--coverage-dir',
  '--path-ignore-patterns',
  '--seed',
  '--shard',
  '--timings',
  '--preload',
  '-r',
  '-c',
  '--config',
  '--cwd',
  '--env-file',
  '--rerun-each',
  '--retry',
  '--max-concurrency',
  '--parallel-delay',
]);

/** Extract `[test] timeout` from bunfig.toml content, or null if absent/invalid. */
export function parseBunfigTestTimeout(toml: string): number | null {
  let inTestSection = false;
  for (const rawLine of toml.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const section = /^\[([^\]]+)\]$/.exec(line);
    if (section) {
      inTestSection = section[1]!.trim() === 'test';
      continue;
    }
    if (!inTestSection) continue;
    const match = /^timeout\s*=\s*(\d[\d_]*)$/.exec(line);
    if (!match) continue;
    const parsed = Number(match[1]!.replace(/_/g, ''));
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  return null;
}

/** Whether a `bun test` argv explicitly passed `--timeout` before `--`. */
export function hasExplicitTimeoutArg(argv: readonly string[]): boolean {
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') break;
    if (VALUE_TAKING_FLAGS.has(arg)) {
      i++;
      continue;
    }
    if (arg === '--timeout' || arg.startsWith('--timeout=')) return true;
  }
  return false;
}

/** Pick Bun's loader for a matched test/spec file path. */
export function loaderForTestPath(filePath: string): 'ts' | 'tsx' | 'js' | 'jsx' {
  const dot = filePath.lastIndexOf('.');
  const ext = dot === -1 ? '' : filePath.slice(dot + 1).toLowerCase();
  if (ext === 'tsx') return 'tsx';
  if (ext === 'jsx') return 'jsx';
  if (ext === 'js' || ext === 'mjs' || ext === 'cjs') return 'js';
  return 'ts';
}

function readArgvForPid(pid: number): string[] | null {
  try {
    if (process.platform === 'linux') {
      return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
    }
    if (process.platform === 'darwin') {
      const result = spawnSync('ps', ['-ww', '-o', 'args=', '-p', String(pid)], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      if (result.status === 0 && result.stdout.trim()) {
        return result.stdout.trim().split(/\s+/);
      }
    }
  } catch {
    return null;
  }
  return null;
}

function callerPassedTimeoutFlag(): boolean {
  const selfArgv = readArgvForPid(process.pid);
  if (!selfArgv) return false;
  if (selfArgv.includes('--test-worker')) {
    const parentArgv = process.ppid > 1 ? readArgvForPid(process.ppid) : null;
    if (parentArgv) return hasExplicitTimeoutArg(parentArgv);
    return selfArgv.some(arg => arg.startsWith('--timeout=') && arg !== '--timeout=5000');
  }
  return hasExplicitTimeoutArg(selfArgv);
}

function resolveConfiguredTimeoutMs(): number {
  try {
    const bunfigPath = resolve(import.meta.dir, '..', '..', 'bunfig.toml');
    const parsed = parseBunfigTestTimeout(readFileSync(bunfigPath, 'utf8'));
    if (parsed !== null) return parsed;
  } catch {
    // Fall back to the default when bunfig.toml is unreachable.
  }
  return FALLBACK_TEST_TIMEOUT_MS;
}

if (!callerPassedTimeoutFlag()) {
  const timeoutMs = resolveConfiguredTimeoutMs();
  setDefaultTimeout(timeoutMs);
  plugin({
    name: 'gbrain-default-test-timeout',
    setup(build) {
      build.onLoad({ filter: TEST_FILE_FILTER, namespace: 'file' }, (args) => {
        setDefaultTimeout(timeoutMs);
        return {
          contents: readFileSync(args.path, 'utf8'),
          loader: loaderForTestPath(args.path),
        };
      });
    },
  });
}
