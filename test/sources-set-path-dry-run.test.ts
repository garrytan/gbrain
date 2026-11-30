import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runSetPath } from '../src/commands/sources-set-path.ts';

let engine: PGLiteEngine;
let dir: string;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  dir = mkdtempSync(join(tmpdir(), 'gb-setpath-dry-'));
});

afterAll(async () => {
  await engine.disconnect();
  rmSync(dir, { recursive: true, force: true });
});

test('set-path --dry-run on a classic source does not change local_path', async () => {
  const log = console.log;
  console.log = () => {};
  let error: unknown = null;
  try {
    await runSetPath(engine, ['default', dir, '--dry-run']);
  } catch (e) {
    error = e;
  } finally {
    console.log = log;
  }
  const rows = await engine.executeRaw<{ local_path: string | null }>(
    `SELECT local_path FROM sources WHERE id = 'default'`,
  );
  expect(error).toBeNull();
  expect(rows[0]?.local_path ?? null).toBeNull();
});
