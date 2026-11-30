import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { run } from '../src/cli/commands/trust.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await resetPgliteState(engine);
});

async function exitCodeOf(args: string[]): Promise<number | string | undefined> {
  const prior = process.exitCode;
  const log = console.log;
  const err = console.error;
  console.log = () => {};
  console.error = () => {};
  process.exitCode = 0;
  try {
    await run(engine, args, {} as never);
    return process.exitCode;
  } finally {
    console.log = log;
    console.error = err;
    process.exitCode = prior;
  }
}

test('trust marker preview refuses a source flag without its value', async () => {
  expect(await exitCodeOf(['backfill', '--repair-unknown-markers', '--source'])).toBe(2);
});

test('omitting the source flag still previews all sources', async () => {
  expect(await exitCodeOf(['backfill', '--repair-unknown-markers'])).toBe(0);
});
