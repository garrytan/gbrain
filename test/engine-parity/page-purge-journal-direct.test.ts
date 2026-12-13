/** Contract: purge journal scans keep source, sequence, and redaction boundaries. Native fixture seeds use held counter/source reads only. */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import type { WriteRequestGroupInsert } from '../../src/core/engine-sql/persistence-journal.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const one = '80000000-0000-4000-8000-000000000001';
const two = '80000000-0000-4000-8000-000000000002';
async function setup(engine: BrainEngine, backend: string) {
  let incarnation: string;
  if (backend === 'rust') {
    const { brain } = (engine as RustEngine).openStore('insertWriteRequestGroup');
    incarnation = (await brain.readSourceState('default')).incarnation;
    await brain.lockPersistenceCounters(['fixture-group']);
  } else {
    incarnation = (await engine.readSourceMembership('default'))!.incarnation;
    await engine.lockPersistenceCounters(['fixture-group']);
  }
  const group: WriteRequestGroupInsert = { principalKind: 'local_cli', principalId: one, operation: 'put', sourceId: 'default',
    sourceIncarnation: incarnation, worktreeId: null, topologyGeneration: null, authority: { attestedOp: 'fixture' },
    admitterVersion: 'fixture', admitterHostId: null, counterKeys: ['fixture-group'], items: [one, two].map((requestId, i) => ({
      requestId, pageId: null, slug: `notes/${i}`, digest: `digest-${i}`, intent: { body: `body-${i}` }, intentBytes: 10 + i,
      terminalReservation: 10000, clientRequestId: null })) };
  return group;
}
parityTest('page purge journal scans retain source fences and keyset bounds', {
  methods: ['insertWriteRequestGroup', 'listRequestsForSlugs', 'readJournalCeiling', 'sweepJournalChunk', 'readEffectBytes'],
}, async (engine, backend) => {
  const requests = await engine.insertWriteRequestGroup(await setup(engine, backend));
  const ceiling = await engine.readJournalCeiling('default');
  expect(ceiling).toBe(String(requests[1].sequence));
  expect(await engine.readJournalCeiling('missing')).toBeNull();
  const slugs = await engine.listRequestsForSlugs('default', ['notes/0'], 10, '0');
  expect(slugs.map(r => r.id)).toEqual([requests[0].id]);
  expect(await engine.listRequestsForSlugs('missing', ['notes/0'], 10, '0')).toEqual([]);
  const query = { sourceId: 'default', needles: ['body-0'], after: '0', ceiling, limit: 1, ids: null, exclude: null };
  const chunk = await engine.sweepJournalChunk(query);
  expect(chunk.scanned).toBe(1);
  expect(chunk.rows.map(r => ({ pending: r.pending, matched: r.matched, hits: r.hits }))).toEqual([{ pending: true, matched: true, hits: [0] }]);
  const next = await engine.sweepJournalChunk({ ...query, after: chunk.last! });
  expect(next.rows.map(r => ({ pending: r.pending, matched: r.matched, hits: r.hits }))).toEqual([{ pending: true, matched: false, hits: [] }]);
  expect(await engine.readEffectBytes(requests[0].id)).toBe(0);
  return { first: chunk.rows.map(r => ({ pending: r.pending, matched: r.matched, hits: r.hits })), next: next.rows.map(r => ({ pending: r.pending, matched: r.matched, hits: r.hits })) };
});
parityTest('page purge receipt redaction clears intent and clamps terminal byte release', {
  methods: ['insertWriteRequestGroup', 'redactWriteRequestRow', 'releaseTerminalBytes', 'listRequestsForSlugs', 'listWriteRequestsByRequestIds'],
}, async (engine, backend) => {
  const requests = await engine.insertWriteRequestGroup(await setup(engine, backend));
  await engine.redactWriteRequestRow({ id: requests[0].id, terminalReservation: 100, outcome: { redacted: true }, errorDetail: null });
  const rows = await engine.listWriteRequestsByRequestIds([one]);
  expect(rows[0].intent).toBeNull();
  expect(rows[0].compacted).toBe(true);
  expect(rows[0].outcome).toEqual({ redacted: true });
  expect(await engine.listRequestsForSlugs('default', ['notes/0'], 10, '0')).toEqual([]);
  await engine.releaseTerminalBytes('fixture-group', 999999);
  const counters = backend === 'rust' ? await (engine as RustEngine).openStore('releaseTerminalBytes').brain.readCounterRows(['fixture-group']) : await engine.readCounterRows(['fixture-group']);
  expect(Number(counters[0].terminal_bytes)).toBe(0);
  return { intent: rows[0].intent, compacted: rows[0].compacted, outcome: rows[0].outcome, retained: Number(rows[0].terminal_reservation), counter: Number(counters[0].terminal_bytes) };
});

// Gemini paths r1 MF-2 (red only; the fix waits for a ruling). redactWriteRequestRow decodes its outcome and error detail
// text through jsonb_param (persistence.rs:398, serde_json::from_str). A stored object whose first key is serde_json's
// reserved raw-value name reads back changed on the Rust engine, where Postgres and PGLite keep it as written.
const RESERVED = '$serde_json::private::RawValue';
for (const [label, value] of [
  ['top-level', { [RESERVED]: 'not JSON' }],
  ['nested', { nested: [{ [RESERVED]: 'not JSON' }] }],
] as const) {
  parityTest(`Part8 a reserved key in a redacted outcome and error detail reads back as written: ${label}`, {
    methods: ['insertWriteRequestGroup', 'redactWriteRequestRow', 'listWriteRequestsByRequestIds'],
  }, async (engine, backend) => {
    const requests = await engine.insertWriteRequestGroup(await setup(engine, backend));
    await engine.redactWriteRequestRow({ id: requests[0].id, terminalReservation: 100, outcome: value, errorDetail: value });
    const rows = await engine.listWriteRequestsByRequestIds([one]);
    expect(rows[0].outcome).toEqual(value);
    expect(rows[0].error_detail).toEqual(value);
    return { outcome: rows[0].outcome, error_detail: rows[0].error_detail };
  });
}
