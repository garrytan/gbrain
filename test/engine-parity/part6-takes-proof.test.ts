/** Populated three-engine proof for the 6a take-read and salience members. */
import { expect } from 'bun:test';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const page = (title: string, frontmatter: Record<string, unknown> = {}) => ({
  type: 'note' as const,
  title,
  compiled_truth: `${title} body`,
  timeline: '',
  frontmatter,
});

async function seedOffGridTake(engine: Parameters<typeof createSource>[0], backend: Parameters<typeof createSource>[1]): Promise<void> {
  if (backend === 'rust') {
    const seedId = 'part6-takes-proof-off-grid';
    const store = (engine as RustEngine).openStore('part6-takes-proof off-grid fixture');
    await store.configureSeedFingerprintContext(seedId, 'native-v1');
    await store.importRelation(seedId, 'pages', [{
      id: '1000001', source_id: 'default', slug: 'notes/off-grid-seeded', type: 'note', title: 'Off-grid seeded',
      compiled_truth: 'Off-grid seeded body', timeline: '', frontmatter: '{}', knowledge_revision: '1',
      created_at: '2026-01-01 00:00:00+00', updated_at: '2026-01-01 00:00:00+00',
    }]);
    await store.importRelation(seedId, 'takes', [
      { id: '1000001', page_id: '1000001', row_num: '1', claim: 'seeded off-grid', kind: 'take', holder: 'fixture-holder',
        weight: '0.052', active: 't', created_at: '2026-01-01 00:00:00+00', updated_at: '2026-01-01 00:00:00+00' },
      { id: '1000002', page_id: '1000001', row_num: '2', claim: 'seeded on-grid', kind: 'take', holder: 'fixture-holder',
        weight: '0.05', active: 't', created_at: '2026-01-01 00:00:00+00', updated_at: '2026-01-01 00:00:00+00' },
    ]);
    return;
  }
  const seeded = await engine.putPage('notes/off-grid-seeded', page('Off-grid seeded'));
  await engine.addTakesBatch([
    { page_id: seeded.id, row_num: 1, claim: 'seeded off-grid', kind: 'take', holder: 'fixture-holder' },
    { page_id: seeded.id, row_num: 2, claim: 'seeded on-grid', kind: 'take', holder: 'fixture-holder', weight: 0.05 },
  ]);
  await engine.executeRaw('UPDATE takes SET weight=$2::real WHERE page_id=$1 AND row_num=1', [seeded.id, 0.052]);
}

parityTest('take weight health counts a populated real off-grid counterexample', {
  methods: ['countOffGridTakeWeights'],
}, async (engine, backend) => {
  await seedOffGridTake(engine, backend);
  const counts = await engine.countOffGridTakeWeights();
  expect(counts).toEqual({ off_grid: 1, total: 2 });
  return counts;
});

parityTest('take rows and health retain private, deleted, and other-source populated pages while reading exact rows and stamped trust', {
  methods: ['countOffGridTakeWeights', 'listTakeRowsForPage', 'readTakeRowTrust'],
}, async (engine, backend) => {
  await createSource(engine, backend, 'other');
  const publicPage = await engine.putPage('notes/public', page('Public'));
  const privatePage = await engine.putPage('notes/private', page('Private', { visibility: 'private' }));
  const deletedPage = await engine.putPage('notes/deleted', page('Deleted'));
  const otherPage = await engine.putPage('notes/other', page('Other'), { sourceId: 'other' });

  await engine.transaction(async tx => {
    await tx.applyTransactionSettings(['gbrain.write_trust_tier', 'gbrain.write_origin'], ['operator_curated', '"take-proof"']);
    await tx.addTakesBatch([
      { page_id: publicPage.id, row_num: 2, claim: 'on grid', kind: 'take', holder: 'fixture-holder', weight: 0.05 },
      { page_id: publicPage.id, row_num: 1, claim: 'stamped', kind: 'take', holder: 'fixture-holder', weight: 0.5 },
      { page_id: privatePage.id, row_num: 1, claim: 'private', kind: 'take', holder: 'fixture-holder', weight: 0.5 },
      { page_id: deletedPage.id, row_num: 1, claim: 'deleted', kind: 'take', holder: 'fixture-holder', weight: 0.5 },
      { page_id: otherPage.id, row_num: 1, claim: 'other source', kind: 'take', holder: 'fixture-holder', weight: 0.5 },
    ]);
  });
  await engine.softDeletePage('notes/deleted');

  const offGridCounts = await engine.countOffGridTakeWeights();
  const rows = await engine.listTakeRowsForPage(publicPage.id);
  const trust = await engine.readTakeRowTrust(publicPage.id, 1);
  const missing = await engine.readTakeRowTrust(publicPage.id, 99);
  expect(offGridCounts).toEqual({ off_grid: 0, total: 5 });
  expect(rows).toEqual([{ row_num: 1, claim: 'stamped' }, { row_num: 2, claim: 'on grid' }]);
  expect(trust).toMatchObject({ claim: 'stamped', trust_tier: 'operator_curated' });
  expect(missing).toBeNull();
  return { offGridCounts, rows, trust: trust && { claim: trust.claim, trust_tier: trust.trust_tier }, missing };
});

parityTest('held take-fence reads expose populated resolved rows only for the exact held source, kind, and owner generation', {
  methods: ['recordHeldGenerationRow', 'listHeldFenceTakeRows'],
}, async (engine, backend) => {
  await createSource(engine, backend, 'held-source');
  const heldPage = await engine.putPage('notes/held', page('Held', { visibility: 'private' }), { sourceId: 'held-source' });
  const otherPage = await engine.putPage('notes/other', page('Other'), { sourceId: 'held-source' });
  await engine.addTakesBatch([
    { page_id: heldPage.id, row_num: 2, claim: 'second held', kind: 'bet', holder: 'alice', weight: 0.7, active: false },
    { page_id: heldPage.id, row_num: 1, claim: 'first held', kind: 'take', holder: 'fixture-holder', weight: 0.4, source: 'fixture' },
    { page_id: otherPage.id, row_num: 1, claim: 'other page', kind: 'take', holder: 'fixture-holder', weight: 0.9 },
  ]);
  await engine.resolveTake(heldPage.id, 1, { quality: 'correct', resolvedBy: 'fixture' });

  const spec = { sourceId: 'held-source', kind: 'take_fence', ownerKey: 'page:notes/held', pageId: heldPage.id };
  expect(await engine.listHeldFenceTakeRows(spec)).toEqual([]);
  await engine.recordHeldGenerationRow(
    { sourceId: spec.sourceId, kind: spec.kind, ownerKey: spec.ownerKey },
    { holdId: 'take-proof-hold', runId: null, inputPin: null, inputSize: null, setHash: 'take-proof-set', reason: 'fence_absent', context: '{}', proposal: null, proposalBytes: 0 },
  );

  const rows = await engine.listHeldFenceTakeRows(spec);
  const wrongOwner = await engine.listHeldFenceTakeRows({ ...spec, ownerKey: 'page:notes/other' });
  const wrongSource = await engine.listHeldFenceTakeRows({ ...spec, sourceId: 'default' });
  expect(rows.map(row => ({ row_num: row.row_num, claim: row.claim, active: row.active, resolved_quality: row.resolved_quality, resolved_outcome: row.resolved_outcome, resolved_by: row.resolved_by }))).toEqual([
    { row_num: 1, claim: 'first held', active: true, resolved_quality: 'correct', resolved_outcome: true, resolved_by: 'fixture' },
    { row_num: 2, claim: 'second held', active: false, resolved_quality: null, resolved_outcome: null, resolved_by: null },
  ]);
  expect(rows[0]!.resolved_at).not.toBeNull();
  expect(wrongOwner).toEqual([]);
  expect(wrongSource).toEqual([]);
  return { rows: rows.map(row => ({ row_num: row.row_num, claim: row.claim, kind: row.kind, holder: row.holder, weight: row.weight, active: row.active,
    resolved: row.resolved_at !== null, resolved_quality: row.resolved_quality, resolved_outcome: row.resolved_outcome, resolved_by: row.resolved_by })), wrongOwner, wrongSource };
});

parityTest('salience take health counts active zero-weight pages and nonzero pages despite private, deleted, inactive, and source boundaries', {
  methods: ['countZeroWeightWithTakes'],
}, async (engine, backend) => {
  await createSource(engine, backend, 'other');
  const publicZero = await engine.putPage('notes/public-zero', page('Public zero'));
  const privateZero = await engine.putPage('notes/private-zero', page('Private zero', { visibility: 'private' }));
  const deletedZero = await engine.putPage('notes/deleted-zero', page('Deleted zero'));
  const inactiveZero = await engine.putPage('notes/inactive-zero', page('Inactive zero'));
  const otherZero = await engine.putPage('notes/other-zero', page('Other zero'), { sourceId: 'other' });
  const publicNonzero = await engine.putPage('notes/public-nonzero', page('Public nonzero'));
  const privateNonzero = await engine.putPage('notes/private-nonzero', page('Private nonzero', { visibility: 'private' }));
  const deletedNonzero = await engine.putPage('notes/deleted-nonzero', page('Deleted nonzero'));

  await engine.addTakesBatch([
    { page_id: publicZero.id, row_num: 1, claim: 'public active', kind: 'take', holder: 'fixture' },
    { page_id: privateZero.id, row_num: 1, claim: 'private active', kind: 'take', holder: 'fixture' },
    { page_id: deletedZero.id, row_num: 1, claim: 'deleted active', kind: 'take', holder: 'fixture' },
    { page_id: inactiveZero.id, row_num: 1, claim: 'inactive only', kind: 'take', holder: 'fixture', active: false },
    { page_id: otherZero.id, row_num: 1, claim: 'other active', kind: 'take', holder: 'fixture' },
  ]);
  await engine.setEmotionalWeightBatch([
    { slug: 'notes/public-nonzero', source_id: 'default', weight: 0.4 },
    { slug: 'notes/private-nonzero', source_id: 'default', weight: 0.5 },
    { slug: 'notes/deleted-nonzero', source_id: 'default', weight: 0.6 },
  ]);
  await engine.softDeletePage('notes/deleted-zero');
  await engine.softDeletePage('notes/deleted-nonzero');

  const counts = await engine.countZeroWeightWithTakes();
  expect(counts).toEqual({ zero_weight_with_takes: 4, nonzero_weight: 3 });
  return counts;
});
