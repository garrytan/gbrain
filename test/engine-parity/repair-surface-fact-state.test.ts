/** Populated repair-state witnesses for the strict part 7.4 surface audit. */
import { describe, expect } from 'bun:test';
import { testBackends } from '../helpers/test-backends.ts';
import { parityArms } from './harness.ts';

const { parityTest } = parityArms(testBackends());
const PAGE = 'notes/repair-surface';
const ENTITY = 'people/alice-example';
const note = { type: 'note' as const, title: 'Repair example', compiled_truth: 'Repair body.', timeline: '' };

describe('engine parity: repair fact surface state', () => {
  parityTest('fact id reads distinguish positioned, attributed, dated and expired rows', {
    methods: ['listFactRowsByIds', 'listExpiredFactIds', 'listUnexpiredFactIds', 'lockFactRows', 'readMaxFactRowNum',
      'readFactRestorePage', 'hasDatabaseOnlyClaim', 'hasActiveAuditMarker', 'listFactsOnValidDay', 'listOtherAttributedFactIds',
      'listFenceRewriteRows', 'expireCapturedFacts'],
  }, async engine => {
    await engine.putPage(PAGE, note);
    const placed = await engine.insertFacts([{ fact: 'A positioned example.', source: 'audit-example', row_num: 7,
      source_markdown_slug: PAGE, entity_slug: ENTITY, attributed_to: 'other', valid_from: new Date('2026-02-03T12:00:00Z') }], { source_id: 'default' });
    const id = placed.ids[0]!;
    const loose = await engine.insertFact({ fact: 'A database-only example.', source: 'chat', entity_slug: ENTITY,
      valid_from: new Date('2026-02-04T12:00:00Z') }, { source_id: 'default' });
    const ids = [id, loose.id];
    expect((await engine.listFactRowsByIds(['default'], [id, -1])).map(row => Number(row.id))).toEqual([id]);
    expect(await engine.listFactRowsByIds(['another-source'], ids)).toEqual([]);
    expect(await engine.listExpiredFactIds('default', ids)).toEqual([]);
    expect((await engine.listUnexpiredFactIds(ids)).sort((a, b) => a - b)).toEqual([...ids].sort((a, b) => a - b));
    await engine.transaction(async tx => { await tx.lockFactRows('default', ids); });
    expect(await engine.readMaxFactRowNum('default', PAGE)).toBe(7);
    expect(await engine.readMaxFactRowNum('another-source', PAGE)).toBeNull();
    expect(await engine.readFactRestorePage('default', PAGE)).toMatchObject({ compiled_truth: 'Repair body.', max_row: 7 });
    expect(await engine.readFactRestorePage('another-source', PAGE)).toBeNull();
    expect(await engine.hasDatabaseOnlyClaim('default', ENTITY, 'A database-only example.')).toBe(true);
    expect(await engine.hasDatabaseOnlyClaim('default', ENTITY, 'A positioned example.')).toBe(false);
    expect(await engine.hasActiveAuditMarker('default', PAGE, ['audit-example'])).toBe(true);
    expect(await engine.hasActiveAuditMarker('default', PAGE, ['missing-example'])).toBe(false);
    const day = await engine.listFactsOnValidDay('default', '2026-02-03');
    expect(day.map(row => Number(row.id))).toEqual([id]);
    expect(await engine.listFactsOnValidDay('another-source', '2026-02-03')).toEqual([]);
    expect((await engine.listOtherAttributedFactIds('default', ids)).map(row => Number(row.id))).toEqual([id]);
    expect(await engine.listOtherAttributedFactIds('another-source', ids)).toEqual([]);
    expect((await engine.listFenceRewriteRows('default', [id])).map(row => ({ fact: row.fact, row: Number(row.row_num) })))
      .toEqual([{ fact: 'A positioned example.', row: 7 }]);
    expect(await engine.expireCapturedFacts('another-source', ids, 'repair-note')).toEqual([]);
    const changed = await engine.expireCapturedFacts('default', ids, 'repair-note');
    expect(changed.map(row => Number(row.id))).toEqual([loose.id]);
    expect((await engine.listExpiredFactIds('default', ids)).map(row => Number(row.id))).toEqual([loose.id]);
    expect(await engine.listUnexpiredFactIds(ids)).toEqual([id]);
    expect((await engine.listFactRowsByIds(['default'], [loose.id]))[0]!.context).toContain('repair-note');
    return { maxRow: 7, datedFacts: day.map(row => row.fact), expired: changed.length, positionedRetained: true };
  });

  parityTest('source clone and repair identity reads agree with canonical brain identity', {
    methods: ['readSourceCloneRow', 'readRepairBrainId'],
  }, async engine => {
    const source = await engine.readSourceCloneRow('default');
    expect(source).not.toBeNull();
    expect(source!.local_path).toBeNull();
    expect(await engine.readSourceCloneRow('missing-example')).toBeNull();
    const id = await engine.readRepairBrainId();
    expect(id).toBe(await engine.readPersistenceBrainId());
    expect(typeof id).toBe('string');
    return { sourceExists: true, brainMatches: true };
  });
});
