/** A principal-local request ID must not make a foreign receipt appear in checkpoint status. */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { WriteRequestGroupInsert } from '../src/core/engine-sql/persistence-journal.ts';
import { listIncompleteSyncReceipts } from '../src/core/persistence/checkpoint-validation.ts';

const WORKTREE = '50000000-0000-4000-8000-000000000001';
const FOREIGN_WORKTREE = '50000000-0000-4000-8000-000000000002';
const REQUEST_ID = '51000000-0000-4000-8000-000000000001';
let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.executeRaw('INSERT INTO persistence_worktrees(id) VALUES($1::uuid),($2::uuid)', [WORKTREE, FOREIGN_WORKTREE]);
  await engine.lockPersistenceCounters(['checkpoint-isolation']);
});

afterAll(async () => {
  await engine.disconnect();
});

async function insert(principalId: string, worktreeId: string, slug: string): Promise<void> {
  const incarnation = (await engine.readSourceMembership('default'))!.incarnation;
  const group: WriteRequestGroupInsert = {
    principalKind: 'local_cli', principalId, operation: 'submit_job', sourceId: 'default', sourceIncarnation: incarnation,
    worktreeId, topologyGeneration: null, authority: {}, admitterVersion: 'fixture', admitterHostId: null,
    counterKeys: ['checkpoint-isolation'],
    items: [{ requestId: REQUEST_ID, pageId: null, slug, digest: `${principalId}-digest`,
      intent: { kind: 'managed_sync_import', runId: 'fixture-run', index: 2 }, intentBytes: 1, terminalReservation: 1, clientRequestId: null }],
  };
  await engine.insertWriteRequestGroup(group);
}

test('checkpoint receipt rows preserve internal request identity when principals reuse a request ID', async () => {
  await insert('foreign-principal', FOREIGN_WORKTREE, 'notes/foreign');
  await insert('selected-principal', WORKTREE, 'notes/selected');
  const spec = { worktreeId: WORKTREE, runId: 'fixture-run', superseded: [], ranges: [] };

  expect((await engine.readIncompleteSyncReceiptRows(spec)).map(row => row.slug)).toEqual(['notes/selected']);
  expect((await listIncompleteSyncReceipts(engine, WORKTREE, 'fixture-run')).map(row => row.slug)).toEqual(['notes/selected']);
});
