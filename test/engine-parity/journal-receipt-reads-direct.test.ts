/**
 * Contract: writer lists paginate by id, omit credential hashes and retain revoked registrations.
 * Regression: revocation must not erase audit rows. Missing receipt identifiers return null, not another principal's row.
 * These cases use typed members, with no raw SQL seam.
 */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const id = '00000000-0000-4000-8000-000000000001';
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
