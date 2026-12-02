/**
 * `gbrain serve --http --port` range check. On master the curated CLI check
 * only required a number, so `--port 0`, `1e3`, `-1` and `70000` reached serve
 * after it connected to the brain. Both readers then used `parseInt(x) || 3131`:
 * `0` became 3131 and `1e3` became 1, while `-1` and `70000` went on to the
 * issuer URL or listen and failed there with a misleading error. (`abc`,
 * `3131abc` and a missing value were already refused by the CLI check, exit 2.)
 *
 * Now serve's help spec declares `--port` as an integer from 1 to 65535, so the
 * CLI refuses a bad value with `invalid_params` (exit 2) before it connects, for
 * the full server and the status-only server alike. `parseServePort` gives
 * direct callers of `runServe` and `runHttpStatusServe` the same refusal.
 *
 * `runServe` arms process-wide effects (the wake drainer, keyword reruns)
 * before it reads the port, so its cases run in a disposable child process.
 * The status-only and CLI cases pass an unresolvable --bind, so a reader that
 * does not refuse fails on listen instead of binding a real port.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { curatedFlagError } from '../src/cli/help/validate.ts';
// A namespace import, so on a tree without the helper each case fails instead of the whole file.
import * as listen from '../src/commands/serve-http-listen.ts';
import { runHttpStatusServe } from '../src/commands/serve-http-status.ts';
import type { StatusModeState } from '../src/mcp/status-mode.ts';
import { runCliBatch, type CliResult } from './helpers/cli-spawn.ts';

const RANGE = 'an integer from 1 to 65535';
const refusal = (value: string) => `--port must be ${RANGE}; got '${value}'.`;
const MISSING = `--port requires a value: ${RANGE}.`;
// Values the curated CLI check passed on master, then the ones it already refused.
const OUT_OF_RANGE = ['0', '-1', '70000', '1e3', '1.5'];
const MALFORMED = ['abc', '3131abc'];
const NO_BIND = '256.256.256.256';

function expectRefusal(e: unknown, message: string) {
  expect((e as { code?: string }).code).toBe('invalid_params');
  expect((e as Error).message).toBe(message);
}

describe('parseServePort (direct callers)', () => {
  test.each([...OUT_OF_RANGE, ...MALFORMED])('refuses --port %p with invalid_params', (value) => {
    let caught: unknown;
    try { listen.parseServePort(['--http', '--port', value]); } catch (e) { caught = e; }
    expectRefusal(caught, refusal(value));
  });

  test('a missing value is refused', () => {
    for (const args of [['--port'], ['--port', '--bind', '0.0.0.0'], ['--port', '']]) {
      let caught: unknown;
      try { listen.parseServePort(args); } catch (e) { caught = e; }
      expectRefusal(caught, MISSING);
    }
  });

  test('a valid port is used and an absent flag keeps 3131', () => {
    expect(listen.parseServePort(['--port', '1'])).toBe(1);
    expect(listen.parseServePort(['--port', '65535'])).toBe(65535);
    expect(listen.parseServePort(['--http'])).toBe(3131);
  });
});

describe('curated serve help (the CLI check before connect)', () => {
  test.each(OUT_OF_RANGE)('refuses --port %p in both forms', async (value) => {
    for (const args of [['--http', '--port', value], ['--http', `--port=${value}`]]) {
      const e = await curatedFlagError('serve', args);
      expect(e?.code).toBe('invalid_params');
      expect(e?.message).toBe(refusal(value));
    }
  });

  test('accepts 1, 65535 and an absent flag', async () => {
    expect(await curatedFlagError('serve', ['--http', '--port', '1'])).toBeNull();
    expect(await curatedFlagError('serve', ['--http', '--port=65535'])).toBeNull();
    expect(await curatedFlagError('serve', ['--http'])).toBeNull();
  });

  test('a number flag without bounds still takes any number', async () => {
    expect(await curatedFlagError('serve', ['--stdio-idle-timeout', '1.5'])).toBeNull();
  });
});

describe('runHttpStatusServe (status-only server)', () => {
  const state = { reason: 'no_brain', recovered: false } as unknown as StatusModeState;
  const deps = { log: () => {}, exit: () => {}, tickMs: 60_000 };

  test.each(OUT_OF_RANGE)('refuses --port %p before binding', async (value) => {
    let caught: unknown;
    try { await runHttpStatusServe(state, ['--http', '--bind', NO_BIND, '--port', value], async () => null, deps); } catch (e) { caught = e; }
    expectRefusal(caught, refusal(value));
  });
});

describe('runServe (full server), in a disposable process', () => {
  const CASES = [['--port', '0'], ['--port', '1e3'], ['--port', '70000'], ['--port', '4444'], []];
  const script = `
    const { runServe } = await import(${JSON.stringify(join(import.meta.dir, '../src/commands/serve.ts'))});
    const engine = { kind: 'pglite', disconnect: async () => {} };
    const out = [];
    for (const extra of ${JSON.stringify(CASES)}) {
      let port = null;
      const opts = { exit: () => {}, log: () => {}, stallWatchdogMs: 0, sweepEnabled: false, factsDrain: false, mcpLogPrune: false,
        armCorpusDrain: () => null, runServeHttp: async (_e, o) => { port = o.port; } };
      try { await runServe(engine, ['--http', ...extra], opts); out.push({ port }); }
      catch (e) { out.push({ port, code: e.code, message: e.message }); }
    }
    process.stderr.write('RESULT ' + JSON.stringify(out) + '\\n');
    process.exit(0);`;
  let home: string;
  beforeAll(() => { home = mkdtempSync(join(tmpdir(), 'gbrain-serve-port-run-')); });
  afterAll(() => rmSync(home, { recursive: true, force: true }));

  test('refuses out-of-range values before starting; a valid or absent port reaches the server', async () => {
    const proc = Bun.spawn({
      cmd: [process.execPath, '--no-env-file', '-e', script],
      cwd: home,
      env: { ...process.env, HOME: home, GBRAIN_HOME: home, GBRAIN_SKIP_STARTUP_HOOKS: '1' },
      stdin: 'ignore', stdout: 'ignore', stderr: 'pipe',
    });
    const kill = setTimeout(() => proc.kill(9), 60_000);
    const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]).finally(() => clearTimeout(kill));
    expect(exitCode).toBe(0);
    const line = stderr.split('\n').find(l => l.startsWith('RESULT '));
    expect(line).toBeDefined();
    expect(JSON.parse(line!.slice('RESULT '.length))).toEqual([
      { port: null, code: 'invalid_params', message: refusal('0') },
      { port: null, code: 'invalid_params', message: refusal('1e3') },
      { port: null, code: 'invalid_params', message: refusal('70000') },
      { port: 4444 },
      { port: 3131 },
    ]);
  }, 90_000);
});

describe('serve --http --port over the CLI', () => {
  // A home with no brain: on master a value past the CLI check reached the status-only server.
  // serve reads --port after a bare `--` too, so the CLI checks it there as well.
  const CASES: [string, string[]][] = [
    ['0', ['--port', '0']],
    ['70000', ['--port=70000']],
    ['-1', ['--port', '-1']],
    ['0', ['--fail-fast', '--', '--port', '0']],
  ];
  let home: string;
  let results: CliResult[];
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-serve-port-cli-'));
    results = await runCliBatch(CASES.map(([, port]) => ['serve', '--http', '--bind', NO_BIND, ...port]), { home, timeoutMs: 60_000 });
  }, 150_000);
  afterAll(() => rmSync(home, { recursive: true, force: true }));

  test.each(CASES.map(([value, port], i) => [port.join(' '), value, i] as const))('%s exits 2 with invalid_params before connecting', (_, value, i) => {
    const r = results[i]!;
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toContain(`Error [invalid_params]: ${refusal(value)}`);
    expect(r.stderr).toContain('Fix: Pass an integer from 1 to 65535, e.g. --port 3131.');
    expect(r.stderr).not.toContain('serve_port_in_use');
    expect(r.stderr).not.toContain('[gbrain serve]');
  });
});

describe('serve_port_in_use fix', () => {
  // A listener that fails as on a taken port.
  const taken = Object.assign(() => {}, {
    listen() {
      const server = Object.assign(new EventEmitter(), { listening: false, close() {} });
      setTimeout(() => server.emit('error', new Error('listen EADDRINUSE')), 0);
      return server as unknown as Server;
    },
  });
  const fixFor = (port: number) => listen.listenOrRefuse(taken, port, '127.0.0.1')
    .then(() => null, (e: { code?: string; fix?: { argv?: string[]; inputs?: unknown } }) => e);

  test('suggests the next port, and a free port in range at 65535', async () => {
    const next = await fixFor(3131);
    expect(next?.code).toBe('serve_port_in_use');
    expect(next?.fix?.argv?.slice(-2)).toEqual(['--port', '3132']);
    expect(next?.fix?.inputs).toBeUndefined();
    const top = await fixFor(65535);
    expect(top?.fix?.argv?.slice(-2)).toEqual(['--port', '<port>']);
    expect(top?.fix?.inputs).toEqual([{ name: 'port', how: 'A free port from 1 to 65535.' }]);
  });
});
