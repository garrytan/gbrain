/**
 * Contract: writer lists paginate by id, omit credential hashes and retain revoked registrations.
 * Regression: revocation must not erase audit rows. Missing receipt identifiers return null, not another principal's row.
 * These cases use typed members, with no raw SQL seam.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import type { WriteRequestGroupInsert } from '../../src/core/engine-sql/persistence-journal.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const id = '00000000-0000-4000-8000-000000000001';
const principal = '00000000-0000-4000-8000-000000000010';
const request = '00000000-0000-4000-8000-000000000011';
const worktree = '00000000-0000-4000-8000-000000000012';
async function seedQueuedRequest(engine: BrainEngine, backend: string) {
  const source = backend === 'rust'
    ? await (engine as RustEngine).openStore('insertWriteRequestGroup').brain.readSourceState('default')
    : await engine.readSourceMembership('default');
  if (backend === 'rust') await (engine as RustEngine).openStore('insertWriteRequestGroup').brain.lockPersistenceCounters(['journal-positive']);
  else await engine.lockPersistenceCounters(['journal-positive']);
  const group: WriteRequestGroupInsert = { principalKind: 'local_cli', principalId: principal, operation: 'put', sourceId: 'default',
    sourceIncarnation: source.incarnation, worktreeId: null, topologyGeneration: null, authority: { fixture: 'journal-positive' },
    admitterVersion: 'fixture', admitterHostId: null, counterKeys: ['journal-positive'], items: [{ requestId: request, pageId: null,
      slug: 'notes/journal-positive', digest: 'journal-positive', intent: { claim: 'journal-positive' }, intentBytes: 12, terminalReservation: 100, clientRequestId: null }] };
  return (await engine.insertWriteRequestGroup(group))[0]!;
}
parityTest('writer registrations paginate without secrets and remain visible after revocation', {
  methods: ['insertLocalWriterRow', 'listLocalWriters', 'revokeLocalWriterRow', 'readLocalWriterRow'],
}, async engine => {
  const grant = { sourceIds: ['default'], operations: null, scopes: ['read'], slugPrefixes: null };
  await engine.insertLocalWriterRow({ id, lane: 'cli', credentialHash: 'fixture-hash', grant });
  const rows = await engine.listLocalWriters({ before: null, limit: 1 });
  expect(rows.length).toBe(1);
  expect('credential_hash' in rows[0]).toBe(false);
  expect(await engine.revokeLocalWriterRow(id)).toBe(true);
  const writer = await engine.readLocalWriterRow(id);
  expect(writer!.revoked_at).toBeInstanceOf(Date);
  const after = await engine.listLocalWriters({ before: null, limit: 1 });
  expect(after[0].revoked_at).toBeInstanceOf(Date);
  return { rows: rows.map(r => ({ id: r.id, lane: r.lane, grant: r.grant_ceiling })), before: await engine.listLocalWriters({ before: id, limit: 5 }), revoked: after[0].revoked_at !== null };
});
parityTest('missing requests and topology receipts do not invent principal state', {
  methods: ['readWriteRequestProgress', 'countOutstandingBySource', 'readTopologyChange', 'listTopologyRecoveries'],
}, async engine => {
  const progress = await engine.readWriteRequestProgress(id);
  const count = await engine.countOutstandingBySource('local_cli', id);
  const receipt = await engine.readTopologyChange(id, id);
  const recoveries = await engine.listTopologyRecoveries(id, null, 10);
  expect({ progress, count, receipt, recoveries }).toEqual({ progress: null, count: [], receipt: null, recoveries: [] });
  return { progress, count, receipt, recoveries };
});
parityTest('journal progress, outstanding counts and recovery scans return populated typed rows', {
  methods: ['insertWriteRequestGroup', 'readWriteRequestProgress', 'countOutstandingBySource', 'insertTopologyChange', 'listTopologyRecoveries'],
}, async (engine, backend) => {
  const queued = await seedQueuedRequest(engine, backend);
  if (backend === 'rust') {
    await (engine as RustEngine).openStore('listTopologyRecoveries').brain.insertWorktree({ id: worktree, ownerHostId: principal });
  } else {
    await engine.executeRaw('INSERT INTO persistence_worktrees(id,owner_host_id) VALUES ($1::uuid,$2::uuid)', [worktree, principal]);
  }
  const topology = await engine.insertTopologyChange({ principalId: principal, requestId: id, digest: 'recovering-fixture', operation: 'remove',
    sourceId: 'default', sourceIncarnation: null, worktreeIds: [worktree], state: 'recovering', recovery: { worktreeId: worktree }, terminalBytes: 20, outcome: null });
  const progress = await engine.readWriteRequestProgress(queued.id);
  const outstanding = await engine.countOutstandingBySource('local_cli', principal);
  const recoveries = await engine.listTopologyRecoveries(principal, null, 10);
  expect(progress).toMatchObject({ state: 'queued', outcome: null });
  expect(outstanding).toEqual([{ source_id: 'default', n: 1 }]);
  expect(recoveries.map(row => ({ id: row.id, digest: row.digest, recovery: row.recovery }))).toEqual([{ id: topology.id, digest: 'recovering-fixture', recovery: { worktreeId: worktree } }]);
  return { progress: progress!.state, outstanding, recoveries: recoveries.map(row => row.digest) };
});
