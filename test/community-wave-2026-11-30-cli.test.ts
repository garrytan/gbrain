/**
 * Community small-fix wave 2026-11-30: CLI and operation input checks.
 * #10727 extraction_pending include type, #10728 trust marker-repair --source,
 * #10769 sources set-path --dry-run on a classic source. Synthetic data only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { run as runTrust } from '../src/cli/commands/trust.ts';
import { runSetPath } from '../src/commands/sources-set-path.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

let engine: PGLiteEngine;
let dir: string;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  dir = mkdtempSync(join(tmpdir(), 'gb-wave-1130-'));
}, 60_000);

afterAll(async () => {
  await engine.disconnect();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  await resetPgliteState(engine);
});

async function quiet<T>(fn: () => Promise<T>): Promise<{ value?: T; error?: unknown; logs: string[]; exitCode: number | string | undefined }> {
  const logs: string[] = [];
  const [log, err, prior, out, errw] = [console.log, console.error, process.exitCode, process.stdout.write, process.stderr.write];
  console.log = (...a: unknown[]) => { logs.push(a.map(String).join(' ')); };
  console.error = (...a: unknown[]) => { logs.push(a.map(String).join(' ')); };
  const capture = ((chunk: string | Uint8Array) => { logs.push(String(chunk)); return true; }) as typeof process.stdout.write;
  process.stdout.write = capture;
  process.stderr.write = capture;
  process.exitCode = 0;
  try {
    return { value: await fn(), logs, exitCode: process.exitCode };
  } catch (error) {
    return { error, logs, exitCode: process.exitCode };
  } finally {
    console.log = log;
    console.error = err;
    process.stdout.write = out;
    process.stderr.write = errw;
    process.exitCode = prior;
  }
}

describe('extraction_pending include (#10727)', () => {
  const op = operationsByName['extraction_pending']!;
  const ctx = () => ({ engine, config: {}, logger: { info() {}, warn() {}, error() {}, debug() {} }, dryRun: false, remote: true, sourceId: 'default' }) as unknown as OperationContext;

  for (const include of [17, true, { pending: true }]) {
    test(`include ${JSON.stringify(include)} is refused as invalid_params`, async () => {
      const out = await quiet(() => op.handler(ctx(), { include }));
      expect(out.value).toBeUndefined();
      expect((out.error as { code?: string } | undefined)?.code).toBe('invalid_params');
    });
  }

  test('an omitted or null include still returns the default lists', async () => {
    for (const params of [{}, { include: null }]) {
      const out = await op.handler(ctx(), params) as Record<string, unknown>;
      expect(out.include).toEqual(['pending', 'unattributed']);
      expect(out.possible_duplicates).toBeUndefined();
    }
  });
});

describe('trust backfill --repair-unknown-markers --source (#10728)', () => {
  test('a --source with no value refuses with exit 2', async () => {
    for (const args of [['backfill', '--repair-unknown-markers', '--source'], ['backfill', '--repair-unknown-markers', '--source', '--json']]) {
      const out = await quiet(() => runTrust(engine, args, {} as never));
      expect(out.error).toBeUndefined();
      expect(out.exitCode).toBe(2);
      expect(out.logs.join('\n')).toContain('--source needs a source id.');
    }
  });

  test('omitting --source still previews every source', async () => {
    const out = await quiet(() => runTrust(engine, ['backfill', '--repair-unknown-markers'], {} as never));
    expect(out.error).toBeUndefined();
    expect(out.exitCode).toBe(0);
  });
});

describe('sources set-path --dry-run on a classic source (#10769)', () => {
  const localPath = async () => (await engine.executeRaw<{ local_path: string | null }>(`SELECT local_path FROM sources WHERE id = 'default'`))[0]?.local_path ?? null;

  test('--dry-run previews the change and leaves local_path alone', async () => {
    const before = await localPath();
    const out = await quiet(() => runSetPath(engine, ['default', dir, '--dry-run']));
    expect(out.error).toBeUndefined();
    expect(await localPath()).toBe(before);
    expect(out.logs.join('\n')).toContain('Dry run');
    expect(out.logs.join('\n')).toContain(dir);
  });

  test('without --dry-run the path is still set', async () => {
    const out = await quiet(() => runSetPath(engine, ['default', dir]));
    expect(out.error).toBeUndefined();
    expect(await localPath()).toBe(dir);
  });
});
