/** SQL reference evidence for the op_checkpoint_paths composite foreign key. */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite' } as never);
  await engine.initSchema();
}, 60_000);

afterAll(async () => { await engine?.disconnect(); });

test('checkpoint paths require their composite checkpoint parent', async () => {
  await expect(engine.executeRaw(`INSERT INTO op_checkpoint_paths(op,fingerprint,path)
    VALUES('managed-sync','checkpoint-fingerprint','pages/a.md')`)).rejects.toThrow(/foreign key|constraint/i);

  await engine.executeRaw(`INSERT INTO op_checkpoints(op,fingerprint,completed_keys)
    VALUES('managed-sync','checkpoint-fingerprint','[]'::jsonb)`);
  await engine.executeRaw(`INSERT INTO op_checkpoint_paths(op,fingerprint,path)
    VALUES('managed-sync','checkpoint-fingerprint','pages/a.md')`);
  await engine.executeRaw(`DELETE FROM op_checkpoints
    WHERE op='managed-sync' AND fingerprint='checkpoint-fingerprint'`);
  const rows = await engine.executeRaw<{ count: number }>('SELECT COUNT(*)::int AS count FROM op_checkpoint_paths');
  expect(rows[0]!.count).toBe(0);
});
