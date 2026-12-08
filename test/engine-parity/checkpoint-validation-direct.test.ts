/** Contract: sync validation does not invent blockers for empty worktrees and excludes unbound requests. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const id = '50000000-0000-4000-8000-000000000001';
parityTest('sync checkpoint validation reports no blockers for missing worktrees', {
  methods: ['readIncompleteSyncReceipt', 'readIncompleteSyncReceiptRows', 'readOpenPassWork'],
}, async engine => {
  const spec = { worktreeId: id, runId: 'fixture-run', superseded: [], ranges: [] };
  const result = { receipt: await engine.readIncompleteSyncReceipt(spec), rows: await engine.readIncompleteSyncReceiptRows(spec),
    open: await engine.readOpenPassWork({ worktreeId: id, selfRequestId: id, ownRecovery: false }),
    recovery: await engine.readOpenPassWork({ worktreeId: id, selfRequestId: id, ownRecovery: true }) };
  expect(result).toEqual({ receipt: null, rows: [], open: null, recovery: null });
  return result;
});
parityTest('sync checkpoint validation accepts settled ranges without inventing receipts', {
  methods: ['readIncompleteSyncReceipt', 'readIncompleteSyncReceiptRows'],
}, async engine => {
  const spec = { worktreeId: id, runId: 'fixture-run', superseded: [id], ranges: [[0, 4], [7, 9]] as const };
  const result = { receipt: await engine.readIncompleteSyncReceipt(spec), rows: await engine.readIncompleteSyncReceiptRows(spec) };
  expect(result).toEqual({ receipt: null, rows: [] });
  return result;
});
