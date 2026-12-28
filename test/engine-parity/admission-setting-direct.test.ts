/** Contract: admission diagnostics report config and dating-record values independently with operation and key fences. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('admission setting reads preserve absent values and independent config and dated record state', {
  methods: ['readSyncAdmissionSettingRow', 'setConfig', 'writeSyncAdmissionStamp'],
}, async engine => {
  const key = 'fixture.admission'; const op = 'fixture-admission'; const fingerprint = 'fixture';
  expect(await engine.readSyncAdmissionSettingRow(key, op, fingerprint)).toEqual({ stored: null, row_value: null, set_at: null });
  await engine.setConfig(key, 'restricted');
  expect(await engine.readSyncAdmissionSettingRow(key, op, fingerprint)).toEqual({ stored: 'restricted', row_value: null, set_at: null });
  const at = await engine.writeSyncAdmissionStamp(op, fingerprint, 'open');
  expect(await engine.readSyncAdmissionSettingRow(key, op, fingerprint)).toEqual({ stored: 'restricted', row_value: 'open', set_at: at });
  expect(await engine.readSyncAdmissionSettingRow(key, op, 'other')).toEqual({ stored: 'restricted', row_value: null, set_at: null });
  return { stored: 'restricted', row_value: 'open' };
});
parityTest('admission setting record reads render JSON scalar values like SQL text extraction', {
  methods: ['readSyncAdmissionSettingRow', 'writeOpCheckpointRecords'],
}, async engine => {
  await engine.writeOpCheckpointRecords('fixture-admission', [{ fingerprint: 'fixture', record: { value: { nested: true }, set_at: 17 } }]);
  const row = await engine.readSyncAdmissionSettingRow('missing.fixture', 'fixture-admission', 'fixture');
  expect(JSON.parse(row.row_value!)).toEqual({ nested: true }); expect(row.set_at).toBe('17');
  return { stored: row.stored, value: JSON.parse(row.row_value!), at: row.set_at };
});
