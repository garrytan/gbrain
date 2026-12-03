import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { runChildJobEntry } from '../src/core/minions/run-child.ts';
import { scopedSchemaVersion } from '../src/core/search/private-visibility.ts';

let engine: PGLiteEngine;
let dir: string;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ database_url: '' });
  await engine.initSchema();
  dir = mkdtempSync(join(tmpdir(), 'gbrain-run-child-scope-'));
});

afterAll(async () => {
  await engine.disconnect();
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
});

describe('runChildJobEntry engine scope', () => {
  test('the handler runs in the engine scope, so the read schema version is known', async () => {
    const queue = new MinionQueue(engine);
    await queue.add('probe', {});
    const job = await queue.claim('tok-scope', 30_000, 'default', ['probe']);
    if (!job) throw new Error('claim failed in test setup');
    let seen: number | undefined;
    const code = await runChildJobEntry(
      engine,
      { jobId: job.id, lockToken: 'tok-scope', resultPath: join(dir, 'out.json'), parentPid: 0 },
      { resolveHandler: () => async () => { seen = scopedSchemaVersion(); return {}; } },
    );
    expect(code).toBe(0);
    expect(typeof seen).toBe('number');
  });
});
