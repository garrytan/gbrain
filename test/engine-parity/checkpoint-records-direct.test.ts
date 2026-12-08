/**
 * Checkpoint JSON record parity for the part 5 checkpoint member slice.
 * Contract: writes replace one parent's record, preserve operation/fingerprint isolation,
 * and participate in rollback. Reads report a valid timestamp and optional freshness.
 * Regression: a resumed operation must not read another operation's checkpoint.
 * Existing key-only checkpoint cases do not exercise JSON record members.
 * Seam: BrainEngine typed members only; no raw SQL or native-store fixture writes.
 */
import { describe, expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

describe('engine parity: checkpoint JSON records', () => {
  parityTest('records replace atomically and keep neighboring operations and fingerprints separate', {
    methods: ['writeOpCheckpointRecords', 'readOpCheckpointRecords', 'readOpCheckpointRecord'],
  }, async (engine) => {
    expect(await engine.readOpCheckpointRecord('parity-record', 'missing')).toBeNull();
    expect(await engine.readOpCheckpointRecords('parity-record', [])).toEqual([]);
    await engine.writeOpCheckpointRecords('parity-record', []);
    await engine.writeOpCheckpointRecords('parity-record', [
      { fingerprint: 'one', record: { page_id: 11, nested: ['a', true, null], label: 'é' } },
      { fingerprint: 'one-more', record: { page_id: 22 } },
    ]);
    await engine.writeOpCheckpointRecords('other-op', [{ fingerprint: 'one', record: { page_id: 33 } }]);
    await engine.writeOpCheckpointRecords('parity-record', [{ fingerprint: 'one', record: { page_id: 44 } }]);
    const records = await engine.readOpCheckpointRecords('parity-record', ['one', 'one-more', 'absent']);
    const row = await engine.readOpCheckpointRecord('parity-record', 'one', { freshWithinDays: 1 });
    expect(row).not.toBeNull();
    expect(row!.updated_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(Number.isFinite(Date.parse(row!.updated_at))).toBe(true);
    expect(row!.fresh).toBe(true);
    const noFreshness = await engine.readOpCheckpointRecord('parity-record', 'one');
    expect(noFreshness!.fresh).toBeNull();
    return {
      records: records.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
      one: row!.completed_keys,
      other: (await engine.readOpCheckpointRecord('other-op', 'one'))!.completed_keys,
      noFreshness: noFreshness!.fresh,
    };
  });

  parityTest('record writes roll back with the transaction', {
    methods: ['writeOpCheckpointRecords', 'readOpCheckpointRecords', 'readOpCheckpointRecord', 'transaction'],
  }, async (engine) => {
    await engine.writeOpCheckpointRecords('parity-rollback', [{ fingerprint: 'one', record: { value: 'before' } }]);
    await expect(engine.transaction(async (tx) => {
      await tx.writeOpCheckpointRecords('parity-rollback', [{ fingerprint: 'one', record: { value: 'after' } }]);
      expect(await tx.readOpCheckpointRecords('parity-rollback', ['one'])).toEqual([{ value: 'after' }]);
      throw new Error('rollback checkpoint parity');
    })).rejects.toThrow('rollback checkpoint parity');
    return {
      records: await engine.readOpCheckpointRecords('parity-rollback', ['one']),
      row: (await engine.readOpCheckpointRecord('parity-rollback', 'one'))!.completed_keys,
    };
  });
});
