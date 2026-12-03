/**
 * Pre-test setup: apply `bunfig.toml`'s `[test] timeout` to plain `bun test`
 * invocations without overriding an explicit CLI `--timeout` flag.
 *
 * Why this exists: Bun (verified through 1.4.4, oven-sh/bun#7789) ignores
 * `[test] timeout` in `bunfig.toml`, leaving plain `bun test` at 5000ms for
 * both tests and hooks. Calling `setDefaultTimeout()` once at preload top level
 * only covers the first test file in a sequential multi-file process because
 * Bun resets the default timeout between files. Registering an `onResolve`
 * hook that calls `setDefaultTimeout(timeoutMs)` only for top-level test
 * entrypoints (`!args.importer`) and returns `undefined` applies the configured
 * default across sequential, `--isolate`, `--parallel`, and `--rerun-each`
 * runs while letting Bun load ESM and CommonJS test files natively and leaving
 * per-file `setDefaultTimeout()` intact across dynamic imports.
 *
 * When the caller passes `--timeout` explicitly on the CLI (e.g. CI runners
 * passing `--timeout=60000`, `--timeout=120000`, `--timeout=180000`, or
 * `--timeout=300000`), or when the process argv cannot be read, this preload
 * fails closed and does nothing so explicit CLI timeouts are never shrunk.
 *
 * Imported by `bunfig.toml` via
 * `preload = [..., "./test/helpers/default-timeout-preload.ts"]`.
 */
import { plugin } from 'bun';
import { setDefaultTimeout } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const FALLBACK_TEST_TIMEOUT_MS = 60_000;

const TEST_FILE_FILTER = /(?:^|[/\\._])(?:test|spec)\.[cm]?[jt]sx?$/;

const CTL_KERN = 1;
const KERN_PROCARGS2 = 49;

const REQUIRED_VALUE_FLAGS = new Set([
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
  '--require',
  '--import',
  '--cwd',
  '--env-file',
  '--rerun-each',
  '--retry',
  '--max-concurrency',
  '--parallel-delay',
  '--tsconfig-override',
  '-d',
  '--define',
  '--drop',
  '--feature',
  '-l',
  '--loader',
  '--conditions',
  '--extension-order',
  '--main-fields',
  '--unhandled-rejections',
  '--console-depth',
  '--user-agent',
  '--title',
  '--redirect-warnings',
  '--disable-warning',
  '--dns-result-order',
  '--max-http-header-size',
  '--fetch-preconnect',
  '--install',
  '--jsx-factory',
  '--jsx-fragment',
  '--jsx-import-source',
  '--jsx-runtime',
  '--cpu-prof-name',
  '--cpu-prof-dir',
  '--cpu-prof-interval',
  '--heap-prof-name',
  '--heap-prof-dir',
  '--heap-prof-interval',
  '--watch-kill-signal',
  '--port',
  '--shell',
  '-F',
  '--filter',
  '--elide-lines',
  '-e',
  '--eval',
  '-p',
  '--print',
]);

const OPTIONAL_VALUE_FLAGS = new Set([
  '-c',
  '--config',
  '--bail',
  '--changed',
  '--parallel',
  '--inspect',
  '--inspect-wait',
  '--inspect-brk',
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

function scanCliFlags(
  argv: readonly string[],
  predicate: (arg: string, nextArg: string | undefined) => boolean,
): boolean {
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') break;
    if (REQUIRED_VALUE_FLAGS.has(arg)) {
      i++;
      continue;
    }
    if (OPTIONAL_VALUE_FLAGS.has(arg)) {
      if (i + 1 < argv.length && !argv[i + 1]!.startsWith('-')) i++;
      continue;
    }
    if (predicate(arg, argv[i + 1])) return true;
  }
  return false;
}

/** Whether a `bun test` argv explicitly passed `--timeout` before `--`. */
export function hasExplicitTimeoutArg(argv: readonly string[]): boolean {
  return scanCliFlags(argv, (arg) => arg === '--timeout' || arg.startsWith('--timeout='));
}

function hasTestWorkerFlag(argv: readonly string[]): boolean {
  return scanCliFlags(argv, (arg) => arg === '--test-worker');
}

function hasNonDefaultTimeoutArg(argv: readonly string[]): boolean {
  return scanCliFlags(
    argv,
    (arg, next) =>
      (arg.startsWith('--timeout=') && arg !== '--timeout=5000') ||
      (arg === '--timeout' && next !== '5000'),
  );
}

/** Parse Linux `/proc/<pid>/cmdline` while preserving empty arguments like `-t ""`. */
export function parseLinuxCmdline(raw: string): string[] | null {
  if (raw.length === 0) return null;
  const trimmed = raw.endsWith('\0') ? raw.slice(0, -1) : raw;
  return trimmed.split('\0');
}

/** Parse macOS `sysctl(CTL_KERN, KERN_PROCARGS2, pid)` bytes into exact argv tokens. */
export function parseDarwinProcArgs2(bytes: Uint8Array): string[] | null {
  if (bytes.byteLength < 5) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const argc = view.getInt32(0, true);
  if (argc <= 0 || argc > 65_536) return null;

  let offset = 4;
  while (offset < bytes.byteLength && bytes[offset] !== 0) offset++;
  if (offset >= bytes.byteLength) return null;

  while (offset < bytes.byteLength && bytes[offset] === 0) offset++;
  if (offset >= bytes.byteLength) return null;

  const decoder = new TextDecoder();
  const argv: string[] = [];
  for (let i = 0; i < argc; i++) {
    if (offset >= bytes.byteLength) return null;
    let end = offset;
    while (end < bytes.byteLength && bytes[end] !== 0) end++;
    if (end >= bytes.byteLength) return null;
    argv.push(decoder.decode(bytes.subarray(offset, end)));
    offset = end + 1;
  }
  return argv;
}

/** Parse a Windows `GetCommandLineW()` string using `CommandLineToArgvW` rules. */
export function parseWindowsCommandLine(cmdLine: string): string[] | null {
  const args: string[] = [];
  const len = cmdLine.length;
  let i = 0;

  while (i < len && (cmdLine[i] === ' ' || cmdLine[i] === '\t')) i++;
  if (i >= len) return null;

  let first = '';
  let inQuotes = false;
  while (i < len) {
    const ch = cmdLine[i]!;
    if (ch === '"') {
      inQuotes = !inQuotes;
      i++;
      continue;
    }
    if (!inQuotes && (ch === ' ' || ch === '\t')) break;
    first += ch;
    i++;
  }
  args.push(first);

  while (i < len) {
    while (i < len && (cmdLine[i] === ' ' || cmdLine[i] === '\t')) i++;
    if (i >= len) break;

    let current = '';
    let quoted = false;
    while (i < len) {
      const ch = cmdLine[i]!;
      if (!quoted && (ch === ' ' || ch === '\t')) break;
      if (ch === '\\') {
        let slashes = 0;
        while (i < len && cmdLine[i] === '\\') {
          slashes++;
          i++;
        }
        if (i < len && cmdLine[i] === '"') {
          current += '\\'.repeat(Math.floor(slashes / 2));
          if (slashes % 2 === 1) {
            current += '"';
            i++;
          }
        } else {
          current += '\\'.repeat(slashes);
        }
        continue;
      }
      if (ch === '"') {
        if (quoted && i + 1 < len && cmdLine[i + 1] === '"') {
          current += '"';
          i += 2;
        } else {
          quoted = !quoted;
          i++;
        }
        continue;
      }
      current += ch;
      i++;
    }
    args.push(current);
  }

  return args.length > 0 ? args : null;
}

function readDarwinArgv(pid: number): string[] | null {
  try {
    const { dlopen, FFIType, ptr } = require('bun:ffi') as typeof import('bun:ffi');
    const lib = dlopen('libSystem.B.dylib', {
      sysctl: {
        args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64],
        returns: FFIType.i32,
      },
    });
    try {
      const mib = new Int32Array([CTL_KERN, KERN_PROCARGS2, pid]);
      const size = new BigUint64Array(1);
      if (lib.symbols.sysctl(ptr(mib), 3, null, ptr(size), null, 0) !== 0) return null;
      const needed = Number(size[0]);
      if (!Number.isSafeInteger(needed) || needed <= 0 || needed > 4 * 1024 * 1024) return null;
      const buf = new Uint8Array(needed + 64);
      size[0] = BigInt(buf.byteLength);
      if (lib.symbols.sysctl(ptr(mib), 3, ptr(buf), ptr(size), null, 0) !== 0) return null;
      const actual = Number(size[0]);
      if (!Number.isSafeInteger(actual) || actual <= 0 || actual > buf.byteLength) return null;
      return parseDarwinProcArgs2(buf.subarray(0, actual));
    } finally {
      lib.close();
    }
  } catch {
    return null;
  }
}

function readWindowsSelfArgv(): string[] | null {
  try {
    const { dlopen, FFIType, read } = require('bun:ffi') as typeof import('bun:ffi');
    const kernel32 = dlopen('kernel32.dll', {
      GetCommandLineW: { args: [], returns: FFIType.ptr },
    });
    try {
      const cmdPtr = kernel32.symbols.GetCommandLineW();
      if (!cmdPtr) return null;
      const units: number[] = [];
      const MAX_UTF16_UNITS = 65_536;
      let terminated = false;
      for (let i = 0; i < MAX_UTF16_UNITS; i++) {
        const code = read.u16(cmdPtr, i * 2);
        if (code === 0) {
          terminated = true;
          break;
        }
        units.push(code);
      }
      if (!terminated) return null;
      const cmdLine = new TextDecoder('utf-16le').decode(Uint16Array.from(units));
      return parseWindowsCommandLine(cmdLine);
    } finally {
      kernel32.close();
    }
  } catch {
    return null;
  }
}

function readArgvForPid(pid: number): string[] | null {
  try {
    if (process.platform === 'linux') {
      return parseLinuxCmdline(readFileSync(`/proc/${pid}/cmdline`, 'utf8'));
    }
    if (process.platform === 'darwin') {
      return readDarwinArgv(pid);
    }
    if (process.platform === 'win32' && pid === process.pid) {
      return readWindowsSelfArgv();
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Determine whether the caller explicitly passed `--timeout`.
 * Fails closed (`true`) when the current process argv cannot be read so an
 * unreadable command line never shrinks an explicit CLI `--timeout` down to 60s.
 */
export function callerPassedTimeoutFlag(
  readArgv: (pid: number) => string[] | null = readArgvForPid,
  pid: number = process.pid,
  ppid: number = process.ppid,
): boolean {
  const selfArgv = readArgv(pid);
  if (!selfArgv) return true;
  if (hasTestWorkerFlag(selfArgv)) {
    const parentArgv = ppid > 1 ? readArgv(ppid) : null;
    if (parentArgv) return hasExplicitTimeoutArg(parentArgv);
    return hasNonDefaultTimeoutArg(selfArgv);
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
      build.onResolve({ filter: TEST_FILE_FILTER }, (args) => {
        if (!args.importer) setDefaultTimeout(timeoutMs);
        return undefined;
      });
    },
  });
}
