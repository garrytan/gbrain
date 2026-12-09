/** Contract: sync validation selects matching open worktree requests and excludes other worktrees. */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import type { WriteRequestGroupInsert } from '../../src/core/engine-sql/persistence-journal.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const id = '50000000-0000-4000-8000-000000000001';
const other = '50000000-0000-4000-8000-000000000002';
async function seed(engine: BrainEngine, backend: string) {
  const incarnation = backend === 'rust'
    ? (await (engine as RustEngine).openStore('insertWriteRequestGroup').brain.readSourceState('default')).incarnation
    : (await engine.readSourceMembership('default'))!.incarnation;
  if (backend === 'rust') {
    const brain = (engine as RustEngine).openStore('insertWriteRequestGroup').brain;
    await brain.insertWorktree({ id }); await brain.insertWorktree({ id: other }); await brain.lockPersistenceCounters(['checkpoint-fixture']);
  } else {
    await engine.executeRaw('INSERT INTO persistence_worktrees(id) VALUES($1::uuid),($2::uuid)', [id, other]);
    await engine.lockPersistenceCounters(['checkpoint-fixture']);
  }
  const group = (worktreeId: string, requestId: string): WriteRequestGroupInsert => ({ principalKind: 'local_cli', principalId: 'checkpoint-fixture', operation: 'submit_job', sourceId: 'default', sourceIncarnation: incarnation,
    worktreeId, topologyGeneration: null, authority: {}, admitterVersion: 'fixture', admitterHostId: null, counterKeys: ['checkpoint-fixture'], items: [{ requestId, pageId: null, slug: `notes/${requestId}`, digest: 'fixture', intent: { kind: 'managed_sync_import', runId: 'fixture-run', index: 2 }, intentBytes: 1, terminalReservation: 1, clientRequestId: null }] });
  const [matching] = await engine.insertWriteRequestGroup(group(id, '51000000-0000-4000-8000-000000000001'));
  await engine.insertWriteRequestGroup(group(other, '51000000-0000-4000-8000-000000000002'));
  return matching.request_id;
}
parityTest('sync checkpoint validation selects a matching open receipt and excludes other worktrees', {
  methods: ['readIncompleteSyncReceipt', 'readIncompleteSyncReceiptRows', 'readOpenPassWork'],
}, async (engine, backend) => {
  const requestId = await seed(engine, backend);
  const spec = { worktreeId: id, runId: 'fixture-run', superseded: [], ranges: [] };
  const result = { receipt: await engine.readIncompleteSyncReceipt(spec), rows: await engine.readIncompleteSyncReceiptRows(spec),
    open: await engine.readOpenPassWork({ worktreeId: id, selfRequestId: id, ownRecovery: false }),
    wrong: await engine.readIncompleteSyncReceipt({ ...spec, worktreeId: other }) };
  expect(result.receipt).toBe(requestId);
  expect(result.rows.map(row => row.request_id)).toEqual([requestId]);
  expect(result.open).toBe(requestId);
  expect(result.wrong).toBe('51000000-0000-4000-8000-000000000002');
  return { receipt: result.receipt, rows: result.rows.map(row => row.request_id), open: result.open, wrong: result.wrong };
});

parityTest('checkpoint reads accept brace-wrapped and compact UUIDs, including self-request exclusion', {
  methods: ['readIncompleteSyncReceipt', 'readIncompleteSyncReceiptRows', 'readOpenPassWork'],
}, async (engine, backend) => {
  const requestId = await seed(engine, backend);
  const forms = [
    { worktreeId: `{${id}}`, selfRequestId: `{${requestId}}` },
    { worktreeId: id.replaceAll('-', ''), selfRequestId: requestId.replaceAll('-', '') },
  ];
  const results = await Promise.all(forms.map(async ({ worktreeId, selfRequestId }) => {
    const spec = { worktreeId, runId: 'fixture-run', superseded: [], ranges: [] };
    return {
      receipt: await engine.readIncompleteSyncReceipt(spec),
      rows: (await engine.readIncompleteSyncReceiptRows(spec)).map(row => row.request_id),
      open: await engine.readOpenPassWork({ worktreeId, selfRequestId: id, ownRecovery: false }),
      selfExcluded: await engine.readOpenPassWork({ worktreeId, selfRequestId, ownRecovery: false }),
    };
  }));
  for (const result of results) {
    expect(result.receipt).toBe(requestId);
    expect(result.rows).toEqual([requestId]);
    expect(result.open).toBe(requestId);
    expect(result.selfExcluded).toBeNull();
  }
  return results;
});
