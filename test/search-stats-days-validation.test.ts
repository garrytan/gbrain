import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runSearch } from '../src/commands/search.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
});

async function run(args: string[]): Promise<{ exitCode: number | null; out: string }> {
  let exitCode: number | null = null;
  let out = '';
  const origExit = process.exit;
  const origLog = console.log;
  const origErr = console.error;
  (process.exit as unknown as (code?: number) => void) = ((code?: number) => {
    exitCode = code ?? 0;
    throw new Error('exit-' + code);
  }) as never;
  console.log = (...a: unknown[]) => { out += a.join(' ') + '\n'; };
  console.error = (...a: unknown[]) => { out += a.join(' ') + '\n'; };
  try {
    await runSearch(engine, args);
  } catch { /* exit captured */ }
  finally {
    process.exit = origExit;
    console.log = origLog;
    console.error = origErr;
  }
  return { exitCode, out };
}

describe('search stats --days validation', () => {
  for (const bad of [['-7'], ['0'], ['abc'], ['7x'], ['9007199254740993'], ['9'.repeat(400)], []]) {
    test(`rejects --days ${bad.join('') || '(missing)'}`, async () => {
      const r = await run(['stats', '--days', ...bad]);
      expect(r.exitCode).toBe(1);
      expect(r.out).toContain('Invalid --days');
    });
  }

  test('accepts a valid --days', async () => {
    const r = await run(['stats', '--days', '30']);
    expect(r.exitCode).toBeNull();
    expect(r.out).toContain('last 30 days');
  });
});
