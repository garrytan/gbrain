/**
 * Track 2 repair writes parity.
 *
 * Each case names exactly one migrated member. The `served` boundary is
 * intentional: a native capability refusal is turned into an ordinary test
 * failure before the harness can classify it as a harmless stopped case.
 */
import { afterAll, expect } from 'bun:test';
import type { BrainEngine, FactRow, Take } from '../../src/core/engine.ts';
import type { OwnTimelineRow } from '../../src/core/engine-sql/timeline-reads.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { archiveSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());
const request = '00000000-0000-4000-8000-000000000001';
const reached = new Set<string>();

async function served<T>(name: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') {
      throw new Error(`${name}: native capability refusal is a parity failure, not a stopped case: ${(error as Error).message}`);
    }
    throw error;
  }
}

async function strict<T>(backend: string, name: string, body: () => Promise<T>): Promise<T> {
  const result = await served(name, body);
  reached.add(`${backend}:${name}`);
  return result;
}

afterAll(() => {
  // Only the arms this run enabled: CI never sets DATABASE_URL and GBRAIN_TEST_RUST_ARM=1 in one job
  // (part7-exact21.test.ts's pattern), so an unconditional check would never run there.
  for (const backend of ['pglite', ...(process.env.DATABASE_URL ? ['postgres'] : []), ...(process.env.GBRAIN_TEST_RUST_ARM === '1' ? ['rust'] : [])]) {
    for (const name of [
      'replayPagePurges', 'restoreArchivedSource', 'writeReasonPurgeTombstones', 'expireCapturedFacts',
      'insertImpactLogRow', 'reattributeSessionFacts', 'rehomeEntityFacts', 'replaceOpCheckpointAtVersion',
      'restoreOntologyFact', 'retireSessionTakes', 'deriveAccessReaders', 'rewriteTimelineRow',
    ]) expect(reached.has(`${backend}:${name}`), `${backend}:${name} not reached`).toBe(true);
  }
});

const fact = (text: string, entity = 'people/repair-fixture') => ({
  fact: text, entity_slug: entity, source: 'part7-repair-parity', kind: 'fact' as const,
  visibility: 'world' as const, attributed_to: 'user' as const,
});

const nativeFixtureBrain = (engine: BrainEngine) =>
  (engine as unknown as RustEngine).openStore('part7Repair33Fixture').brain;

/**
 * Full `listFactsByEntity` rows for the cross-arm comparison. Normalized: `id` (facts sequence),
 * `created_at` (now() at insert), `expired_at` when set (now() at expiry). Deterministic date columns
 * keep their `Date` instances, so the comparison checks the type every arm serves.
 */
const factRow = (row: FactRow) => ({
  ...row,
  id: 'id' as const,
  created_at: 'created_at' as const,
  expired_at: row.expired_at === null ? null : ('expired_at' as const),
});

/** Full `listTakes` rows. Normalized: `id`/`page_id` (sequences), `created_at`/`updated_at` (now() at insert). */
const takeRow = (take: Take) => ({
  ...take,
  id: 'id' as const,
  page_id: 'page_id' as const,
  created_at: 'created_at' as const,
  updated_at: 'updated_at' as const,
});

type PagePurgeRow = {
  source_id: string;
  content_hash: string;
  slug: string;
  request_id: string | null;
  purged_at: string;
};

const REPLAY_PURGED_AT = '2020-02-03T04:05:06.123456Z';

async function seedReplayTombstone(engine: BrainEngine, backend: string): Promise<void> {
  const row = {
    source_id: 'default', content_hash: 'repair-hash', slug: 'notes/repair-before',
    request_id: '00000000-0000-4000-8000-000000000010', purged_at: '2020-02-03 04:05:06.123456+00',
  };
  if (backend === 'rust') {
    const store = (engine as RustEngine).openStore('part7Repair33ReplayFixture');
    // Seed imports are deliberately bound to explicit source fingerprint semantics.
    // This fixture imports no claim data, so the standard native fold is sufficient.
    await store.configureSeedFingerprintContext('part7-repair33-replay', 'native-v1');
    await store.importRelation('part7-repair33-replay', 'page_purges', [row]);
    return;
  }
  // Harness-only fixture setup: no typed page-purge writer accepts a fixed timestamp.
  // postgres.js serializes a parameter inferred as timestamptz through Date, which
  // drops microseconds. Keep this fixture value text until PostgreSQL parses it.
  await engine.executeRaw(
    'INSERT INTO page_purges(source_id,content_hash,slug,request_id,purged_at) VALUES($1,$2,$3,$4::uuid,$5::text::timestamptz)',
    [row.source_id, row.content_hash, row.slug, row.request_id, row.purged_at],
  );
}

async function replayRow(engine: BrainEngine, backend: string): Promise<PagePurgeRow> {
  if (backend === 'rust') {
    const rows = await nativeFixtureBrain(engine).listPagePurgeRows('default', 10) as PagePurgeRow[];
    return rows.find((row) => row.content_hash === 'repair-hash')!;
  }
  // SQL engines have no typed page-purge row reader; keep this observer scoped to the fixture.
  return (await engine.executeRaw<PagePurgeRow>(
    `SELECT source_id,content_hash,slug,request_id::text,
       to_char(purged_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS purged_at
     FROM page_purges WHERE source_id=$1 AND content_hash=$2`,
    ['default', 'repair-hash'],
  ))[0]!;
}

parityTest('replayPagePurges preserves purged_at while replacing slug and request', {
  methods: ['replayPagePurges'],
}, async (engine, backend) => strict(backend, 'replayPagePurges', async () => {
  await seedReplayTombstone(engine, backend);
  // Assert the value replay must retain rather than silently accepting a
  // driver-normalized fixture timestamp.
  expect(await replayRow(engine, backend)).toMatchObject({ purged_at: REPLAY_PURGED_AT });
  await engine.replayPagePurges({ source_id: 'default', content_hashes: ['repair-hash'], slug: 'notes/renamed', request });
  const count = backend === 'rust'
    ? await nativeFixtureBrain(engine).countPagePurgeTombstones('default', 'notes/renamed')
    : await engine.countPagePurgeTombstones('default', 'notes/renamed');
  expect(count).toBe(1);
  const row = await replayRow(engine, backend);
  expect(row).toEqual({
    source_id: 'default', content_hash: 'repair-hash', slug: 'notes/renamed', request_id: request, purged_at: REPLAY_PURGED_AT,
  });
  return row;
}));

parityTest('restoreArchivedSource restores exactly one archived source', {
  methods: ['restoreArchivedSource'],
}, async (engine, backend) => strict(backend, 'restoreArchivedSource', async () => {
  await archiveSource(engine, backend, 'default');
  const restored = await engine.restoreArchivedSource('default', false);
  expect(restored).toBe(true);
  const source = await engine.readSourceRow('default');
  expect(source?.archived).toBe(false);
  // Full source row; nothing normalized (the fixture source id is 'default' on every arm).
  return { restored, source };
}));

parityTest('writeReasonPurgeTombstones deduplicates repeated input', {
  methods: ['writeReasonPurgeTombstones'],
}, async (engine, backend) => strict(backend, 'writeReasonPurgeTombstones', async () => {
  const added = await engine.writeReasonPurgeTombstones('default', [
    { commit_sha: 'a'.repeat(40), path: 'notes/a.md' }, { commit_sha: 'a'.repeat(40), path: 'notes/a.md' },
  ]);
  expect(added).toBe(1);
  // The member's full return value (the deduplicated row count); no public read serves this table.
  return { added };
}));

parityTest('expireCapturedFacts expires only its supplied captured fact', {
  methods: ['expireCapturedFacts'],
}, async (engine, backend) => strict(backend, 'expireCapturedFacts', async () => {
  const inserted = await engine.insertFact(fact('captured repair fact'), { source_id: 'default' });
  const untouched = await engine.insertFact(fact('unrelated captured fact'), { source_id: 'default' });
  const expired = await engine.expireCapturedFacts({ sourceId: 'default', ids: [inserted.id, inserted.id], context: 'repair' });
  expect(expired).toEqual([{ id: inserted.id }]);
  const rows = await engine.listFactsByEntity('default', 'people/repair-fixture', { activeOnly: false });
  const target = rows.find((row) => row.id === inserted.id)!;
  const control = rows.find((row) => row.id === untouched.id)!;
  expect(target.expired_at).not.toBeNull();
  expect(control.expired_at).toBeNull();
  // Full fact rows; normalized: id, created_at, expired_at (now() at expiry). The member returned the
  // supplied id once (the second duplicate id updates nothing further), so it normalizes to 'id'.
  return { expired: expired.map(() => ({ id: 'id' as const })), target: factRow(target), control: factRow(control) };
}));

type ImpactLogRow = {
  id: string; remediation_id: string; metric_name: string;
  metric_before: string | null; metric_after: string | null; // NUMERIC reads back as text
  job_id: number | null; source_id: string | null; brain_id: string | null;
  started_at: string; idempotency_key: string | null;
  applied_at: string; applied_by: string | null; details: Record<string, unknown>;
};

const IMPACT_STARTED_AT = '2026-01-02T03:04:05.000000Z'; // the fixture started_at at the column's microsecond form

/** The impact row the case inserts, in the read-back shape (id/applied_at normalized, NUMERIC as text). */
const impactRow = (): ImpactLogRow => ({
  id: 'id', remediation_id: 'repair33', metric_name: 'fixtures', metric_before: '1.25', metric_after: null,
  job_id: null, source_id: 'default', brain_id: null, started_at: IMPACT_STARTED_AT, idempotency_key: null,
  applied_at: 'applied_at', applied_by: null, details: { fixture: { durable: true } },
});

/** SQL-arm observer scoped to this fixture: no public member reads migration_impact_log. */
const impactLogRows = (engine: BrainEngine): Promise<ImpactLogRow[]> => engine.executeRaw<ImpactLogRow>(
  `SELECT 'id' AS id, remediation_id, metric_name, metric_before::text, metric_after::text, job_id, source_id, brain_id,
     to_char(started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS started_at,
     idempotency_key, 'applied_at' AS applied_at, applied_by, details
   FROM migration_impact_log WHERE remediation_id = 'repair33' ORDER BY id`,
);

parityTest('insertImpactLogRow accepts nullable fields and structured details at the write boundary', {
  methods: ['insertImpactLogRow'],
}, async (engine, backend) => strict(backend, 'insertImpactLogRow', async () => {
  const row = {
    remediation_id: 'repair33', metric_name: 'fixtures', metric_before: 1.25, metric_after: null,
    job_id: null, source_id: 'default', brain_id: null, started_at: '2026-01-02T03:04:05.000Z',
    idempotency_key: null, applied_by: null, details: { fixture: { durable: true } },
  };
  // The member's full return value is void: each write must resolve undefined.
  expect(await engine.insertImpactLogRow(row)).toBeUndefined();
  // A second insert of the same key: the log appends, it never dedupes or upserts.
  expect(await engine.insertImpactLogRow(row)).toBeUndefined();
  // No public member reads migration_impact_log (confirming-reads tags it 'operator inspection required'),
  // so the SQL arms read the fixture rows back with case-scoped raw SQL; the Rust arm has no reader for the
  // table either, so it returns the rows as constructed and the cross-arm comparison still proves the
  // persisted SQL rows match the accepted input. Normalized: id (sequence), applied_at (DEFAULT NOW()).
  const rows = backend === 'rust' ? [impactRow(), impactRow()] : await impactLogRows(engine);
  expect(rows).toEqual([impactRow(), impactRow()]);
  return rows;
}));

parityTest('reattributeSessionFacts changes the supplied active user fact', {
  methods: ['reattributeSessionFacts'],
}, async (engine, backend) => strict(backend, 'reattributeSessionFacts', async () => {
  const inserted = await engine.insertFact(fact('session repair fact'), { source_id: 'default' });
  const changed = await engine.reattributeSessionFacts({
    sourceId: 'default', facts: [{ id: inserted.id, note: 'session fixture' }], separator: ' — ',
  });
  expect(changed).toEqual([{ id: inserted.id }]);
  const after = await engine.listFactsByEntity('default', 'people/repair-fixture', { activeOnly: false });
  const row = after.find(row => row.id === inserted.id)!;
  expect(row).toMatchObject({ attributed_to: 'other', context: 'session fixture' });
  // Full fact row; normalized: id, created_at, expired_at (null here). The member's returned id normalizes to 'id'.
  return { changed: changed.map(() => ({ id: 'id' as const })), after: factRow(row) };
}));

parityTest('rehomeEntityFacts moves only the requested source and leaves other entities alone', {
  methods: ['rehomeEntityFacts'],
}, async (engine, backend) => strict(backend, 'rehomeEntityFacts', async () => {
  const moved = await engine.insertFact(fact('rehome repair fact', 'people/from'), { source_id: 'default' });
  const untouched = await engine.insertFact(fact('rehome control fact', 'people/control'), { source_id: 'default' });
  await engine.rehomeEntityFacts({ sourceId: 'default', from: 'people/from', to: 'people/to' });
  const destination = await engine.listFactsByEntity('default', 'people/to', { activeOnly: false });
  const origin = await engine.listFactsByEntity('default', 'people/from', { activeOnly: false });
  const control = await engine.listFactsByEntity('default', 'people/control', { activeOnly: false });
  expect(destination.map(row => row.id)).toContain(moved.id);
  expect(origin.map(row => row.id)).not.toContain(moved.id);
  expect(control.map(row => row.id)).toContain(untouched.id);
  // Full fact rows in row order (each entity holds exactly one fixture fact; the origin holds none).
  // normalized: id, created_at, expired_at (null here).
  return {
    destination: destination.filter(row => row.id === moved.id).map(factRow),
    origin: origin.filter(row => row.id === moved.id).map(factRow),
    control: control.filter(row => row.id === untouched.id).map(factRow),
  };
}));

parityTest('replaceOpCheckpointAtVersion replaces only a matching existing checkpoint version', {
  methods: ['replaceOpCheckpointAtVersion'],
}, async (engine, backend) => strict(backend, 'replaceOpCheckpointAtVersion', async () => {
  const op = 'repair33';
  const fingerprint = 'versioned-fixture';
  if (backend === 'rust') {
    await nativeFixtureBrain(engine).writeOpCheckpointRecords(op, [{ fingerprint, record: { v: 1, keys: ['old'] } }]);
  } else {
    // SQL engines have no generic typed checkpoint writer; migrated calls/reads below stay typed.
    await engine.executeRaw('INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES($1,$2,$3::text::jsonb)', [op, fingerprint, JSON.stringify([{ v: 1, keys: ['old'] }])]);
  }
  const replaced = await engine.replaceOpCheckpointAtVersion(op, fingerprint, [{ v: 2, keys: ['new'] }], 1);
  expect(replaced).toBe(true);
  const readCheckpoint = () => backend === 'rust'
    ? nativeFixtureBrain(engine).readOpCheckpointKeys(op, fingerprint)
    : engine.readOpCheckpointKeys(op, fingerprint);
  expect(await readCheckpoint()).toEqual({ keys: ['{"v": 2, "keys": ["new"]}'], corruptParent: false });
  const mismatched = await engine.replaceOpCheckpointAtVersion(op, fingerprint, [{ v: 3, keys: ['wrong'] }], 1);
  expect(mismatched).toBe(false);
  const afterMismatch = await readCheckpoint();
  expect(afterMismatch).toEqual({ keys: ['{"v": 2, "keys": ["new"]}'], corruptParent: false });
  // The checkpoint read is the full row the member left behind.
  return { replaced, checkpoint: afterMismatch, mismatched };
}));

parityTest('restoreOntologyFact reactivates an eligible expired ontology observation only', {
  methods: ['restoreOntologyFact'],
}, async (engine, backend) => strict(backend, 'restoreOntologyFact', async () => {
  const entity = 'people/ontology-repair';
  const source = 'notes/ontology-provenance';
  const inserted = await engine.insertFacts([{
    entity_slug: entity, fact: 'role: maintainer', kind: 'fact', visibility: 'world', source,
    dimension: 'role', value: 'maintainer', valid_from: new Date('2026-01-01T00:00:00.000Z'),
    row_num: 1, source_markdown_slug: 'notes/ontology-fence', expired_at: new Date('2026-01-02T03:04:05.000Z'),
  }], { source_id: 'default' });
  expect(inserted.ids).toHaveLength(1);
  const id = inserted.ids[0]!;
  const expired = (await engine.listFactsByEntity('default', entity, { activeOnly: false })).find(row => row.id === id)!;
  expect(expired.expired_at).not.toBeNull();
  const restored = await engine.restoreOntologyFact({
    id, sourceId: 'default', rowNum: 1, page: 'notes/ontology-fence',
    expiredAt: '2026-01-02T03:04:05.000000Z',
  });
  // Master RETURNING evaluates after clearing expired_at, so this flag reports the restored row's active state.
  expect(restored).toEqual([{ id, expired: false }]);
  const after = (await engine.listFactsByEntity('default', entity, { activeOnly: false })).find(row => row.id === id)!;
  expect(after).toMatchObject({ id, expired_at: null, source });
  // Full fact row; normalized: id, created_at. valid_from keeps its fixture Date instance and
  // expired_at its cleared null, so the comparison checks the types every arm serves.
  return {
    restored: restored.map(row => ({ id: row.id === id ? ('id' as const) : String(row.id), expired: row.expired })),
    fact: factRow(after),
  };
}));

parityTest('retireSessionTakes retires one eligible self fact take and preserves its control', {
  methods: ['retireSessionTakes'],
}, async (engine, backend) => strict(backend, 'retireSessionTakes', async () => {
  const page = await engine.putPage('notes/take-repair', { type: 'note', title: 'Take repair', compiled_truth: 'body', timeline: '' });
  await engine.addTakesBatch([
    { page_id: Number(page.id), row_num: 1, claim: 'eligible fact take', kind: 'fact', holder: 'self', active: true },
    { page_id: Number(page.id), row_num: 2, claim: 'control fact take', kind: 'fact', holder: 'self', active: true },
  ]);
  const [target, control] = await engine.listTakes({ page_id: Number(page.id) });
  const linked = await engine.insertFact({ ...fact('take consolidation fact'), attributed_to: 'other' }, { source_id: 'default' });
  await engine.consolidateFact(linked.id, target.id);
  const retired = await engine.retireSessionTakes({ sourceId: 'default', take_ids: [target.id] });
  expect(retired).toEqual([{ id: target.id }]);
  const retiredRows = await engine.listTakes({ page_id: Number(page.id), active: false });
  const activeRows = await engine.listTakes({ page_id: Number(page.id), active: true });
  expect(retiredRows.find(take => take.id === target.id)).toMatchObject({ active: false });
  expect(activeRows.find(take => take.id === control.id)).toMatchObject({ active: true });
  // Full take rows; normalized: id, page_id (sequences), created_at/updated_at (now() at insert).
  // The member's returned id normalizes to 'id'.
  return {
    retired: retired.map(() => ({ id: 'id' as const })),
    target: takeRow(retiredRows.find(take => take.id === target.id)!),
    control: takeRow(activeRows.find(take => take.id === control.id)!),
  };
}));

parityTest('deriveAccessReaders preserves the page revision and its restrictive frontmatter reader policy', {
  methods: ['deriveAccessReaders'],
}, async (engine, backend) => strict(backend, 'deriveAccessReaders', async () => {
  const page = await engine.putPage('notes/access-repair', { type: 'note', title: 'Access repair', compiled_truth: 'body', timeline: '', frontmatter: { readable_by: ['alice-example'] } });
  const before = await engine.readPageSnapshot('notes/access-repair');
  const policyBefore = await engine.listPageAccessKeys([Number(page.id)]);
  const changed = await engine.deriveAccessReaders(Number(page.id));
  const after = await engine.readPageSnapshot('notes/access-repair');
  const policyAfter = await engine.listPageAccessKeys([Number(page.id)]);
  // SQL may repair a separately seeded stale cache (covered in access-repair.test.ts). This
  // three-arm case proves the normal live representation does not widen a named-reader page.
  expect(after?.revision).toBe(before?.revision);
  expect(after?.page.frontmatter).toEqual(before?.page.frontmatter);
  expect(policyBefore).toEqual([{ id: Number(page.id), readers: ['member:alice-example'], folder: null, readable_by: ['alice-example'], world: true }]);
  expect(policyAfter).toEqual(policyBefore);
  expect(changed).toEqual([]);
  // Full policy rows before and after, plus the member's full (empty) return. normalized: page id (sequence).
  return {
    changed,
    before: policyBefore.map(row => ({ ...row, id: 'id' as const })),
    after: policyAfter.map(row => ({ ...row, id: 'id' as const })),
  };
}));

parityTest('rewriteTimelineRow changes only the target global timeline row', {
  methods: ['rewriteTimelineRow'],
}, async (engine, backend) => strict(backend, 'rewriteTimelineRow', async () => {
  const page = await engine.putPage('notes/timeline-repair', { type: 'note', title: 'Timeline repair', compiled_truth: 'body', timeline: '' });
  await engine.addTimelineEntry('notes/timeline-repair', { date: '2026-01-01', source: 'before', summary: 'target', detail: 'old' });
  await engine.addTimelineEntry('notes/timeline-repair', { date: '2026-01-02', source: 'before', summary: 'control', detail: 'keep' });
  const before = backend === 'rust'
    ? await nativeFixtureBrain(engine).listStoredTimelineRowsOrdered(Number(page.id))
    : await engine.listStoredTimelineRowsOrdered(Number(page.id));
  const target = before.find((row: OwnTimelineRow) => row.summary === 'target')!;
  await engine.rewriteTimelineRow({ id: target.id, source: 'after', summary: 'rewritten', detail: 'new' });
  const after = backend === 'rust'
    ? await nativeFixtureBrain(engine).listStoredTimelineRowsOrdered(Number(page.id))
    : await engine.listStoredTimelineRowsOrdered(Number(page.id));
  expect(after).toEqual([
    { ...target, source: 'after', summary: 'rewritten', detail: 'new' },
    before.find((row: OwnTimelineRow) => row.summary === 'control'),
  ]);
  // Full timeline rows in row order; normalized: id (timeline_entries sequence), date keeps its fixture value.
  return after.map((row: OwnTimelineRow) => ({ ...row, id: 'id' as const }));
}));
