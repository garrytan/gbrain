/**
 * Early direct checkpoint contract, independent of the later attemptStore wrapper.
 * Mirrors engine-sql/fence-repair-records.ts, engine-sql/write-misc.ts and the
 * native persistence/op_checkpoint.rs first-insert/read/list implementations.
 * The fixture is written through the available typed insert; no SQL, mock or
 * unavailable version-replacement member participates in the scenario.
 */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

parityTest('direct checkpoint insert keeps its first version and source listings isolate operation and source in byte order', {
  methods: ['insertOpCheckpointIfAbsent', 'readOpCheckpointRecord', 'listSourceCheckpointRecords'],
}, async (engine) => {
  const op = 'direct-source-checkpoint-first-write';
  const first = { source_id: 'default', v: 1, state: 'claimed' };
  const laterRecord = { source_id: 'side', v: 2, state: 'not-the-first-record' };
  const before = {
    parent: await engine.readOpCheckpointRecord(op, 'B'),
    all: await engine.listSourceCheckpointRecords(op, null),
  };
  const inserted = await engine.insertOpCheckpointIfAbsent(op, 'B', [first, laterRecord]);
  const original = await engine.readOpCheckpointRecord(op, 'B');
  const refusedOverwrite = await engine.insertOpCheckpointIfAbsent(op, 'B', [{ source_id: 'side', v: 9, state: 'overwritten' }]);
  const kept = await engine.readOpCheckpointRecord(op, 'B');
  const added = [
    await engine.insertOpCheckpointIfAbsent(op, 'b', [{ source_id: 'default', v: 3 }]),
    await engine.insertOpCheckpointIfAbsent(op, 'A', [{ source_id: 'side', v: 4 }]),
    await engine.insertOpCheckpointIfAbsent(op, 'orphan', [{ v: 5 }]),
    await engine.insertOpCheckpointIfAbsent(op, 'empty', []),
    await engine.insertOpCheckpointIfAbsent(`${op}-other`, 'B', [{ source_id: 'side', v: 6 }]),
  ];
  const answers = {
    before, inserted, refusedOverwrite, added,
    original: original?.completed_keys,
    kept: kept?.completed_keys,
    stampKept: typeof original?.updated_at === 'string' && original.updated_at === kept?.updated_at,
    freshnessUnasked: kept?.fresh,
    all: await engine.listSourceCheckpointRecords(op, null),
    defaultOnly: await engine.listSourceCheckpointRecords(op, ['default']),
    sideOnly: await engine.listSourceCheckpointRecords(op, ['side']),
    noSources: await engine.listSourceCheckpointRecords(op, []),
    missingSource: await engine.listSourceCheckpointRecords(op, ['missing']),
    missingOp: await engine.listSourceCheckpointRecords(`${op}-missing`, null),
    otherOp: (await engine.readOpCheckpointRecord(`${op}-other`, 'B'))?.completed_keys,
    missingFingerprint: await engine.readOpCheckpointRecord(op, 'missing'),
  };
  expect(answers).toEqual({
    before: { parent: null, all: [] }, inserted: true, refusedOverwrite: false,
    added: [true, true, true, true, true],
    original: [first, laterRecord], kept: [first, laterRecord], stampKept: true, freshnessUnasked: null,
    all: [
      { fingerprint: 'A', record: { source_id: 'side', v: 4 } },
      { fingerprint: 'B', record: first },
      { fingerprint: 'b', record: { source_id: 'default', v: 3 } },
      { fingerprint: 'empty', record: null },
      { fingerprint: 'orphan', record: { v: 5 } },
    ],
    defaultOnly: [{ fingerprint: 'B', record: first }, { fingerprint: 'b', record: { source_id: 'default', v: 3 } }],
    sideOnly: [{ fingerprint: 'A', record: { source_id: 'side', v: 4 } }],
    noSources: [], missingSource: [], missingOp: [],
    otherOp: [{ source_id: 'side', v: 6 }], missingFingerprint: null,
  });
  return answers;
});
