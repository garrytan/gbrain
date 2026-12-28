/** Contract: topology receipt insert preserves JSON and scope; digest reads cannot cross source or request fences. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
async function refusal(run: () => Promise<unknown>) { try { await run(); return null; } catch (error) { const e = error as {code?: unknown; constraint?: unknown; constraint_name?: unknown}; return {code:e.code,constraint:e.constraint_name ?? e.constraint}; } }
const principal = 'f0000000-0000-4000-8000-000000000001';
const request = 'f0000000-0000-4000-8000-000000000002';
parityTest('topology receipts preserve source request digests and nested outcome data', {
  methods: ['insertTopologyChange', 'readTopologyChangeDigest', 'readTopologyChange'],
}, async engine => {
  expect(await engine.readTopologyChangeDigest(request, 'default')).toBeNull();
  const row = await engine.insertTopologyChange({ principalId: principal, requestId: request, digest: 'fixture-digest',
    operation: 'remove', sourceId: 'default', sourceIncarnation: null, worktreeIds: [], state: 'committed',
    terminalBytes: 20, outcome: { nested: { enabled: true }, ids: [1,2] } });
  expect(row.digest).toBe('fixture-digest'); expect(row.outcome).toEqual({ nested: { enabled: true }, ids: [1,2] });
  expect(await engine.readTopologyChangeDigest(request, 'default')).toBe('fixture-digest');
  expect(await engine.readTopologyChangeDigest(request, 'other')).toBeNull();
  expect(await engine.readTopologyChangeDigest(principal, 'default')).toBeNull();
  const stored = (await engine.readTopologyChange(principal, request))!;
  expect(stored.outcome).toEqual(row.outcome);
  return { digest: stored.digest, source: stored.source_id, state: stored.state, outcome: stored.outcome };
});
parityTest('topology receipt insertion rejects duplicate principal request keys without replacing the first digest', {
  methods: ['insertTopologyChange', 'readTopologyChangeDigest'],
}, async engine => {
  const row = { principalId: principal, requestId: request, digest: 'first', operation: 'remove', sourceId: 'default',
    sourceIncarnation: null, worktreeIds: [], state: 'committed' as const, terminalBytes: 20, outcome: null };
  await engine.insertTopologyChange(row);
  expect(await refusal(() => engine.insertTopologyChange({ ...row, digest: 'replacement' }))).toEqual({ code: '23505', constraint: 'persistence_topology_changes_principal_id_request_id_key' });
  expect(await engine.readTopologyChangeDigest(request, 'default')).toBe('first');
  return await engine.readTopologyChangeDigest(request, 'default');
});
