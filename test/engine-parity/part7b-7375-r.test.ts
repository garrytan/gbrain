/**
 * Part 7b parity, group r (the statements the repair and purge-replay callers ran through executeRaw): each member answers
 * the same on PGLite, Postgres and the Rust store, through the public BrainEngine surface only. A typed refusal on any arm is
 * a failure (`strict`, setup included), except where a case says a member is held on Rust.
 */
import { afterAll, expect } from 'bun:test';
import { parityArms, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { PRINCIPAL, journalRequest, seedRequests } from '../helpers/part7b-7375-journal.ts';
import { createSource } from './harness.ts';
import type { BrainEngine } from '../../src/core/engine.ts';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = ['readRepairCursor', 'writeRepairCursor', 'deleteRepairCursor', 'readJournalCounterTotals', 'listRequestStates',
  'readLivePageIdText', 'readLivePageRevisionText', 'readWriteRequestRowByRequestId', 'listRequestStatesByIds', 'listAdmittedRequestIds'] as const;

async function strict<T>(backend: ParityBackend, member: string, body: () => Promise<T>): Promise<T> {
  try { const result = await body(); reached.add(`${backend}:${member}`); return result; }
  catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`${member}: typed refusal is a parity failure`);
    throw error;
  }
}
/** Every selected arm must have run every member through `strict`. */
afterAll(() => { for (const backend of selected()) for (const member of MEMBERS) expect(reached.has(`${backend}:${member}`), `${backend}:${member} not reached`).toBe(true); });

const A = '80000000-0000-4000-8000-0000000000a1', B = '80000000-0000-4000-8000-0000000000a2', C = '80000000-0000-4000-8000-0000000000a3';

parityTest('the repair cursor is written, replaced, read and dropped under its fingerprint', {
  methods: ['readRepairCursor', 'writeRepairCursor', 'deleteRepairCursor'],
}, async (e, b) => {
  const none = await strict(b, 'readRepairCursor', () => e.readRepairCursor('fp-one'));
  await strict(b, 'writeRepairCursor', () => e.writeRepairCursor('fp-one', { kind: 'k', scope: { source_ids: ['default'] }, cursor: { after: 5 }, run_id: 'run-1' }));
  await strict(b, 'writeRepairCursor', () => e.writeRepairCursor('fp-two', { kind: 'k', cursor: null, run_id: 'run-2' }));
  const first = await strict(b, 'readRepairCursor', () => e.readRepairCursor('fp-one'));
  await strict(b, 'writeRepairCursor', () => e.writeRepairCursor('fp-one', { kind: 'k', cursor: { after: 9 }, run_id: 'run-1' }));
  const replaced = await strict(b, 'readRepairCursor', () => e.readRepairCursor('fp-one'));
  await strict(b, 'deleteRepairCursor', () => e.deleteRepairCursor('fp-one'));
  await strict(b, 'deleteRepairCursor', () => e.deleteRepairCursor('fp-never'));
  const dropped = await strict(b, 'readRepairCursor', () => e.readRepairCursor('fp-one'));
  const kept = await strict(b, 'readRepairCursor', () => e.readRepairCursor('fp-two'));
  expect({ none, dropped }).toEqual({ none: null, dropped: null });
  expect(first).toEqual([{ kind: 'k', scope: { source_ids: ['default'] }, cursor: { after: 5 }, run_id: 'run-1' }]);
  expect(replaced).toEqual([{ kind: 'k', cursor: { after: 9 }, run_id: 'run-1' }]);
  expect(kept).toEqual([{ kind: 'k', cursor: null, run_id: 'run-2' }]);
  return { none, first, replaced, dropped, kept };
});

parityTest('readJournalCounterTotals and listRequestStates read the counters and states the journal holds', {
  methods: ['readJournalCounterTotals', 'listRequestStates', 'insertWriteRequestGroup'],
}, async (e, b) => {
  await seedRequests(e, b, [{ requestId: A, slug: 'notes/a' }, { requestId: B, slug: 'notes/b' }]);
  const totals = await strict(b, 'readJournalCounterTotals', () => e.readJournalCounterTotals(['fixture-r', 'absent']));
  const none = await strict(b, 'readJournalCounterTotals', () => e.readJournalCounterTotals([]));
  const states = await strict(b, 'listRequestStates', () => e.listRequestStates('local_cli', PRINCIPAL, [A, B, C]));
  const other = await strict(b, 'listRequestStates', () => e.listRequestStates('local_cli', '80000000-0000-4000-8000-0000000000bb', [A]));
  const empty = await strict(b, 'listRequestStates', () => e.listRequestStates('local_cli', PRINCIPAL, []));
  const byId = (rows: Array<{ request_id: string; state: string }>) => rows.map(r => `${r.request_id}:${r.state}`).sort();
  expect(totals.map(t => t.key)).toEqual(['fixture-r']);
  expect(none).toEqual([]);
  expect(byId(states)).toEqual([`${A}:queued`, `${B}:queued`]);
  expect([other, empty]).toEqual([[], []]);
  return { totals: totals.map(t => ({ key: t.key, ids: Number(t.lifetime_ids), bytes: Number(t.terminal_bytes) })), states: byId(states) };
});

const note = (title: string) => ({ type: 'note' as const, title, compiled_truth: 'body', timeline: '' });
const D = ['80000000-0000-4000-8000-0000000000d1', '80000000-0000-4000-8000-0000000000d2', '80000000-0000-4000-8000-0000000000d3'];

parityTest('page and journal lookups by slug and by request id answer the same: id, revision, row, states, admitted ids', {
  methods: ['readLivePageIdText', 'readLivePageRevisionText', 'readWriteRequestRowByRequestId', 'listRequestStatesByIds', 'listAdmittedRequestIds', 'putPage', 'softDeletePage'],
}, async (e, b) => {
  await createSource(e, b, 'work');
  await e.putPage('notes/live', note('live'), { sourceId: 'work' });
  await e.putPage('notes/gone', note('gone'), { sourceId: 'work' });
  await e.softDeletePage('notes/gone', { sourceId: 'work' });
  await journalRequest(e, b, { operation: 'put_page', sourceId: 'work', slug: 'notes/live', requestId: D[0]!, done: { state: 'committed', outcome: { status: 'created_or_updated' } } });
  await journalRequest(e, b, { operation: 'put_page', sourceId: 'work', slug: 'notes/live', requestId: D[1]! });
  const id = await strict(b, 'readLivePageIdText', () => e.readLivePageIdText('work', 'notes/live'));
  const gone = await strict(b, 'readLivePageIdText', () => e.readLivePageIdText('work', 'notes/gone'));
  const other = await strict(b, 'readLivePageIdText', () => e.readLivePageIdText('default', 'notes/live'));
  const revision = await strict(b, 'readLivePageRevisionText', () => e.readLivePageRevisionText('work', 'notes/live'));
  const noRevision = await strict(b, 'readLivePageRevisionText', () => e.readLivePageRevisionText('work', 'notes/gone'));
  const row = await strict(b, 'readWriteRequestRowByRequestId', () => e.readWriteRequestRowByRequestId(D[0]!));
  const missing = await strict(b, 'readWriteRequestRowByRequestId', () => e.readWriteRequestRowByRequestId(D[2]!));
  const states = await strict(b, 'listRequestStatesByIds', () => e.listRequestStatesByIds([D[0]!, D[1]!, D[2]!]));
  const noStates = await strict(b, 'listRequestStatesByIds', () => e.listRequestStatesByIds([]));
  const admitted = await strict(b, 'listAdmittedRequestIds', () => e.listAdmittedRequestIds([D[1]!, D[2]!]));
  expect({ gone, other, noRevision, missing, noStates }).toEqual({ gone: null, other: null, noRevision: null, missing: null, noStates: [] });
  expect(typeof id).toBe('string');
  expect(admitted).toEqual([D[1]!]);
  // The revision is a random uuid per page: arms agree on its shape and that a second read returns the same one.
  const again = await strict(b, 'readLivePageRevisionText', () => e.readLivePageRevisionText('work', 'notes/live'));
  return { idIsText: typeof id, revisionIsUuid: /^[0-9a-f-]{36}$/.test(revision ?? ''), revisionStable: revision === again, row: row && { request_id: String(row.request_id), operation: row.operation, state: row.state, slug: row.slug, source_id: row.source_id },
    states: states.map(r => `${r.request_id}:${r.state}`).sort(), admitted };
});

/** Members the Rust store keeps no data for (see the DECISION list): each case runs on the SQL arms and ends on the typed refusal on Rust. */
async function heldSeed(e: BrainEngine, b: ParityBackend) {
  await createSource(e, b, 'work');
  await e.putPage('notes/live', note('live'), { sourceId: 'work' });
  await journalRequest(e, b, { operation: 'extract_facts', sourceId: 'work', slug: 'people/x', digest: 'e'.repeat(64),
    intent: { kind: 'managed_facts_entity', inputDigest: 'dig-1', batchKey: 'batch-1' }, done: { state: 'conflict', errorCode: 'revision_conflict', errorMessage: 'moved' } });
  const refused = await journalRequest(e, b, { operation: 'put_page', sourceId: 'work', slug: 'notes/live', digest: 'a'.repeat(64),
    done: { state: 'failed', errorCode: 'writer_coordinator_required', errorMessage: 'a writer holds the key' } });
  await journalRequest(e, b, { operation: 'put_page', sourceId: 'work', slug: 'notes/live', digest: 'a'.repeat(64), done: { state: 'committed', outcome: { status: 'created_or_updated' } } });
  return refused;
}

parityTest('listFactExtractionRequests lists the entity requests of the given input digests (held on Rust)', { methods: ['listFactExtractionRequests'] }, async (e, b) => {
  await heldSeed(e, b);
  const rows = await e.listFactExtractionRequests(['work'], ['dig-1']);
  const none = await e.listFactExtractionRequests(['work'], ['dig-none']);
  expect(none).toEqual([]);
  return { rows, none };
});

parityTest('readFactsAbsorbRun reads no run for a key no job holds (held on Rust)', { methods: ['readFactsAbsorbRun'] }, async (e) => {
  const none = await e.readFactsAbsorbRun('facts-absorb:none');
  expect(none).toBeNull();
  return { none };
});

parityTest('listLostCallerWrites and countCompactedCallerRefusals census the refused caller writes (held on Rust)', { methods: ['listLostCallerWrites', 'countCompactedCallerRefusals'] }, async (e, b) => {
  await heldSeed(e, b);
  const lost = await e.listLostCallerWrites(['work'], ['put_page']);
  const none = await e.listLostCallerWrites(['work'], ['edit_page']);
  const compacted = await e.countCompactedCallerRefusals(['work'], ['put_page']);
  expect(none).toEqual([]);
  return { lost: lost.map(r => ({ slug: r.slug, operation: r.operation, reason: r.reason, unpinned: r.unpinned, stale: r.stale_revision })), compacted };
});

parityTest('listCommittedSlugSpans and listCommittedDigestSpans span the committed requests of a slug (held on Rust)', { methods: ['listCommittedSlugSpans', 'listCommittedDigestSpans'] }, async (e, b) => {
  await heldSeed(e, b);
  const slugs = await e.listCommittedSlugSpans(['work'], ['notes/live', 'notes/none'], ['delete_page']);
  const digests = await e.listCommittedDigestSpans(['work'], ['notes/live'], ['a'.repeat(64), 'z'.repeat(64)]);
  return { slugs: slugs.map(s => ({ slug: s.slug, removal: s.removal, write: s.write !== null })), digests: digests.map(d => ({ slug: d.slug, digest: d.digest, same: d.same !== null })) };
});

parityTest('listLaterRequestCounts and listSupersedingRequests count what came after a refused request (held on Rust)', { methods: ['listLaterRequestCounts', 'listSupersedingRequests'] }, async (e, b) => {
  const refused = await heldSeed(e, b);
  const later = await e.listLaterRequestCounts([refused.id]);
  const superseding = await e.listSupersedingRequests([refused.id]);
  return { later, superseding: superseding.map(r => ({ state: r.state, operation: r.operation, same_intent: r.same_intent })) };
});

parityTest('readPageUpdatedAfter says whether a page changed after a moment (held on Rust)', { methods: ['readPageUpdatedAfter'] }, async (e, b) => {
  await createSource(e, b, 'work');
  await e.putPage('notes/live', note('live'), { sourceId: 'work' });
  const past = await e.readPageUpdatedAfter('work', 'notes/live', '2000-01-01T00:00:00Z');
  const future = await e.readPageUpdatedAfter('work', 'notes/live', '2999-01-01T00:00:00Z');
  const none = await e.readPageUpdatedAfter('work', 'notes/none', '2000-01-01T00:00:00Z');
  return { past, future, none };
});

parityTest('the planner nested-loop setting is read, turned off and put back inside a transaction (no planner on Rust)', { methods: ['readPlannerNestLoop', 'disablePlannerNestLoop', 'restorePlannerNestLoop'] }, async (e) => {
  return e.transaction(async tx => {
    const prior = await tx.readPlannerNestLoop();
    await tx.disablePlannerNestLoop();
    const off = await tx.readPlannerNestLoop();
    await tx.restorePlannerNestLoop(prior);
    const back = await tx.readPlannerNestLoop();
    expect({ off, back }).toEqual({ off: 'off', back: prior });
    return { prior, off, back };
  });
});

parityTest('listProvenAttributionBatch and fillProvenAttribution fill what one committed request proves, once (held on Rust)', { methods: ['listProvenAttributionBatch', 'fillProvenAttribution'] }, async (e, b) => {
  await createSource(e, b, 'work');
  await e.putPage('notes/proved', note('proved'), { sourceId: 'work' });
  await e.putPage('notes/unproved', note('unproved'), { sourceId: 'work' });
  const revision = (await e.readLivePageRevisionText('work', 'notes/proved'))!;
  const requestRow = await journalRequest(e, b, { operation: 'put_page', sourceId: 'work', slug: 'notes/proved', requestId: D[0]!, done: { state: 'committed', outcome: { status: 'created_or_updated', revision } } });
  const id = Number((await e.readLivePageIdText('work', 'notes/proved'))!);
  const rows = (await e.listProvenAttributionBatch('pages', ['work'], id, id)) as unknown as Array<{ source_id: string; slug: string; target_id: number; request_id: string; principal_kind: string; principal_id: string }>;
  const filled = await e.fillProvenAttribution('pages', ['work'], id, id);
  const again = await e.fillProvenAttribution('pages', ['work'], id, id);
  const after = await e.listProvenAttributionBatch('pages', ['work'], id, id);
  expect({ again, after }).toEqual({ again: [], after: [] });
  // The row id and the request's own id are generated per arm: compare what they name.
  expect(rows.map(r => r.target_id)).toEqual([id]);
  return { rows: rows.map(r => ({ source_id: r.source_id, slug: r.slug, principal_kind: r.principal_kind, principal_id: r.principal_id, requestIsId: r.request_id === requestRow.id })), filled: filled.map(n => n === id), again, after };
});

/** The restore replay runs only against a restored PGLite or Postgres database; the Rust store keeps no restore archive, so each case ends on the typed refusal there (belief_ledger). */
parityTest('the purge replay reads find the page an intent names, its facts, takes and tombstones (held on Rust)', {
  methods: ['readReplayedPage', 'listFactsByFingerprint', 'listTakesByFingerprint', 'listPagesBySlugsOrIds', 'readKnownFactBeliefKey', 'hasPurgeTombstoneForRequest', 'hasCoverageBeliefEvent'],
}, async (e, b) => {
  await createSource(e, b, 'work');
  await e.putPage('notes/live', note('live'), { sourceId: 'work' });
  const hash = (await e.getPage('notes/live', { sourceId: 'work' }))!.content_hash!;
  const page = await e.readReplayedPage({ source_id: 'work', content_hashes: [hash], lifetimes: [], slug: 'notes/live' }, false);
  const none = await e.readReplayedPage({ source_id: 'work', content_hashes: ['nope'], lifetimes: [], slug: 'notes/live' }, false);
  const facts = await e.listFactsByFingerprint('work', 'fp', 'world', '*');
  const takes = await e.listTakesByFingerprint('work', 'fp', '*');
  const pages = await e.listPagesBySlugsOrIds('work', ['notes/live', 'notes/none'], []);
  const key = await e.readKnownFactBeliefKey('work', 'fp');
  const tomb = await e.hasPurgeTombstoneForRequest(D[2]!);
  const covered = await e.hasCoverageBeliefEvent('work', '00000000-0000-4000-8000-000000000000');
  expect({ none, facts, takes, key, tomb, covered }).toEqual({ none: null, facts: [], takes: [], key: null, tomb: false, covered: false });
  return { page: page && { slug: page.slug, source_path: page.source_path }, pages: pages.map(p => p.slug) };
});

parityTest('the restore tombstone and coverage reads list what the database holds (held on Rust)', {
  methods: ['setWriteSources', 'listRestoreCoverageEvents', 'listFactPurgeTombstones', 'listTakePurgeTombstones', 'listPagePurgeTombstones', 'listAllSourceIncarnations'],
}, async (e) => {
  return e.transaction(async tx => {
    await tx.setWriteSources(['default']);
    const coverage = await tx.listRestoreCoverageEvents();
    const facts = await tx.listFactPurgeTombstones();
    const takes = await tx.listTakePurgeTombstones();
    const pages = await tx.listPagePurgeTombstones();
    const sources = await tx.listAllSourceIncarnations();
    expect({ coverage, facts, takes, pages }).toEqual({ coverage: [], facts: [], takes: [], pages: [] });
    return { sources: sources.map(s => s.id).sort() };
  });
});
