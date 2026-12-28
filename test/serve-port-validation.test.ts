import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { curatedFlagError } from '../src/cli/help/validate.ts';
import * as listen from '../src/commands/serve-http-listen.ts';
import { runCliBatch } from './helpers/cli-spawn.ts';

const RANGE = 'an integer from 1 to 65535';
const refusal = (v: string) => `--port must be ${RANGE}; got '${v}'.`;
const MISSING = `--port requires a value: ${RANGE}.`;
const OUT_OF_RANGE = ['0', '-1', '70000', '1e3', '1.5'];
const MALFORMED = ['abc', '3131abc'];

function expectInvalidParams(err: unknown, message: string) {
  expect((err as { code?: string })?.code).toBe('invalid_params');
  expect((err as Error)?.message).toBe(message);
}

describe('curatedFlagError for serve --port', () => {
  test.each([...OUT_OF_RANGE, ...MALFORMED])('refuses --port %p with invalid_params', async (value) => {
    const err = await curatedFlagError('serve', ['--http', '--port', value]);
    expectInvalidParams(err, refusal(value));
    const eqErr = await curatedFlagError('serve', ['--http', `--port=${value}`]);
    expectInvalidParams(eqErr, refusal(value));
  });

  test('refuses missing --port value', async () => {
    for (const args of [['--http', '--port'], ['--http', '--port', '--bind', '127.0.0.1'], ['--http', '--port=']]) {
      const err = await curatedFlagError('serve', args);
      expectInvalidParams(err, MISSING);
    }
  });

  test('refuses serve --http -- --port 0 past bare double-dash', async () => {
    const err = await curatedFlagError('serve', ['--http', '--', '--port', '0']);
    expectInvalidParams(err, refusal('0'));
  });

  test('accepts boundary ports 1, 3131, and 65535', async () => {
    for (const port of ['1', '3131', '65535']) {
      expect(await curatedFlagError('serve', ['--http', '--port', port])).toBeNull();
    }
  });
});

describe('parseServePort and listenOrRefuse boundary', () => {
  test('parseServePort defaults to 3131 and accepts 1..65535', () => {
    const parse = (listen as { parseServePort?: (args: readonly string[]) => number }).parseServePort;
    expect(typeof parse).toBe('function');
    expect(parse!(['--http'])).toBe(3131);
    expect(parse!(['--http', '--port', '1'])).toBe(1);
    expect(parse!(['--http', '--port', '65535'])).toBe(65535);
  });

  test.each([...OUT_OF_RANGE, ...MALFORMED])('parseServePort refuses %p', (value) => {
    const parse = (listen as { parseServePort?: (args: readonly string[]) => number }).parseServePort;
    expect(typeof parse).toBe('function');
    let caught: unknown;
    try { parse!(['--http', '--port', value]); } catch (e) { caught = e; }
    expectInvalidParams(caught, refusal(value));
    let eqCaught: unknown;
    try { parse!(['--http', `--port=${value}`]); } catch (e) { eqCaught = e; }
    expectInvalidParams(eqCaught, refusal(value));
  });

  test('parseServePort accepts --port=4000 and refuses empty --port=', () => {
    expect(listen.parseServePort(['--http', '--port=4000'])).toBe(4000);
    let caught: unknown;
    try { listen.parseServePort(['--http', '--port=']); } catch (e) { caught = e; }
    expectInvalidParams(caught, MISSING);
  });

  test('listenOrRefuse at port 65535 never suggests invalid port 65536', async () => {
    const fakeServer = Object.assign(new EventEmitter(), { listening: false, close() {} }) as unknown as Server;
    const app = Object.assign((_req: unknown, _res: unknown) => {}, {
      listen: () => {
        queueMicrotask(() => fakeServer.emit('error', new Error('EADDRINUSE')));
        return fakeServer;
      },
    });
    let caught: unknown;
    try { await listen.listenOrRefuse(app as never, 65535, '127.0.0.1'); } catch (e) { caught = e; }
    const fix = (caught as { fix?: { argv?: string[] } })?.fix;
    expect(fix?.argv).toBeDefined();
    expect(fix?.argv).not.toContain('65536');
    expect(fix?.argv).toContain('<port>');
  });
});

describe('CLI serve --http --port refuses before opening the brain', () => {
  let root: string;
  beforeAll(() => { root = mkdtempSync(join(tmpdir(), 'gbrain-serve-port-')); });
  afterAll(() => { rmSync(root, { recursive: true, force: true }); });

  test('exits 2 with invalid_params on out-of-range ports even with no initialized brain', async () => {
    const env = { HOME: root, GBRAIN_HOME: root };
    const results = await runCliBatch(
      OUT_OF_RANGE.map(v => ['serve', '--http', '--bind', '256.256.256.256', '--port', v, '--json']),
      { env, cwd: root },
    );
    for (let i = 0; i < OUT_OF_RANGE.length; i++) {
      const r = results[i]!;
      expect(r.exitCode).toBe(2);
      const doc = JSON.parse(r.stdout);
      expect(doc.code).toBe('invalid_params');
      expect(doc.message).toBe(refusal(OUT_OF_RANGE[i]!));
    }
  }, 60_000);
});
