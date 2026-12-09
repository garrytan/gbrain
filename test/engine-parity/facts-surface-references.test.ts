/** Populated witnesses for part 7.1 fact reference reads, not name-only surface entries. */
import { describe, expect } from 'bun:test';
import { testBackends } from '../helpers/test-backends.ts';
import { parityArms, createSource } from './harness.ts';

const { parityTest } = parityArms(testBackends());
const ENTITY = 'people/alice-example';
const PAGE = 'notes/surface-example';
const note = (title: string) => ({ type: 'note' as const, title, compiled_truth: 'Example.', timeline: '' });

describe('engine parity: part 7.1 fact surface references', () => {
  parityTest('populated fact references preserve source, holding page, entity and event day', {
    methods: ['readFactForForget', 'listFactSourcePages', 'listFactHoldingRefs', 'listTypedClaimFactsAtPages',
      'readFactWrittenDates', 'factsOrAliasesMayMatch', 'readLiveFactEntityPage'],
  }, async engine => {
    await engine.putPage(ENTITY, { ...note('Alice Example'), type: 'person' });
    await engine.putPage(PAGE, note('Surface example'));
    const inserted = await engine.insertFacts([{ fact: 'Alice Example has a team of twelve.', kind: 'fact', visibility: 'world',
      entity_slug: ENTITY, source_markdown_slug: PAGE, row_num: 1, source: 'chat', claim_metric: 'team-size',
      claim_value: 12, claim_unit: 'people', claim_period: '2026', valid_from: new Date('2026-01-02T12:00:00Z') }], { source_id: 'default' });
    const id = inserted.ids[0]!;
    const forget = await engine.readFactForForget(id);
    expect(forget).toMatchObject({ source_id: 'default', entity_slug: ENTITY, source_markdown_slug: PAGE, row_num: 1, visibility: 'world' });
    expect(await engine.readFactForForget(-1)).toBeNull();
    const sourcePages = await engine.listFactSourcePages([id, -1]);
    expect(sourcePages).toHaveLength(1);
    expect(sourcePages[0]).toMatchObject({ id, slug: PAGE, title: 'Surface example', type: 'note' });
    expect(await engine.listFactSourcePages([])).toEqual([]);
    expect(await engine.listFactHoldingRefs([id, -1])).toEqual([{ id, source_id: 'default', slug: PAGE, entity_slug: ENTITY }]);
    const claims = await engine.listTypedClaimFactsAtPages([PAGE], [ENTITY]);
    expect(claims).toHaveLength(1);
    expect(claims[0]).toMatchObject({ id, source_markdown_slug: PAGE, source_id: 'default', entity_slug: ENTITY, claim_metric: 'team-size', claim_period: '2026' });
    expect(await engine.listTypedClaimFactsAtPages(['notes/missing-example'], [ENTITY])).toEqual([]);
    const dates = await engine.readFactWrittenDates([id, -1]);
    expect(dates.map(row => ({ id: Number(row.id), d: row.d }))).toEqual([{ id, d: '2026-01-02' }]);
    expect(await engine.factsOrAliasesMayMatch('default', ['alice'], [])).toBe(true);
    expect(await engine.factsOrAliasesMayMatch('default', ['alic'], [])).toBe(false);
    expect(await engine.factsOrAliasesMayMatch('missing-source', ['alice'], [])).toBe(false);
    expect(await engine.readLiveFactEntityPage('default', ENTITY)).toEqual({ slug: ENTITY, type: 'person' });
    expect(await engine.readLiveFactEntityPage('missing-source', ENTITY)).toBeNull();
    return { sourcePage: sourcePages.map(row => ({ slug: row.slug, title: row.title, type: row.type })),
      refs: (await engine.listFactHoldingRefs([id])).map(({ id: _, ...row }) => row),
      claims: claims.map(row => ({ entity: row.entity_slug, metric: row.claim_metric, period: row.claim_period })), day: dates[0]!.d };
  });

  parityTest('both unarchived source readers include populated sources in byte order', {
    methods: ['listUnarchivedSourceRows', 'listAllUnarchivedSourceIds'],
  }, async (engine, backend) => {
    await createSource(engine, backend, 'surface-z');
    await createSource(engine, backend, 'surface-a');
    const first = await engine.listUnarchivedSourceRows();
    const second = await engine.listAllUnarchivedSourceIds();
    expect(first).toEqual(second);
    expect(first.map(row => row.id)).toEqual(['default', 'surface-a', 'surface-z']);
    return first;
  });
  parityTest('claim conflicts count only same-source same-period different-value pairs', {
    methods: ['listClaimConflictPairs', 'countClaimConflictPairs'],
  }, async engine => {
    await engine.putPage(ENTITY, { ...note('Alice Example'), type: 'person' });
    for (const [period, value] of [['2026', 12], ['2026', 14], ['2025', 10]] as const) {
      await engine.insertFact({ fact: `Team size ${value} in ${period}.`, kind: 'fact', visibility: 'world',
        entity_slug: ENTITY, source: 'chat', claim_metric: 'team-size', claim_value: value,
        claim_unit: 'people', claim_period: period, valid_from: new Date('2026-01-02T12:00:00Z') }, { source_id: 'default' });
    }
    const pairs = await engine.listClaimConflictPairs('default', [], 10);
    expect(pairs).toHaveLength(1);
    expect(pairs[0]).toMatchObject({ entity_slug: ENTITY, claim_metric: 'team-size', claim_period: '2026' });
    expect(Number((await engine.countClaimConflictPairs('default', []))?.n)).toBe(1);
    expect(await engine.listClaimConflictPairs('default', [], 0)).toEqual([]);
    expect(Number((await engine.countClaimConflictPairs('another-source', []))?.n)).toBe(0);
    return pairs.map(row => ({ entity: row.entity_slug, metric: row.claim_metric, period: row.claim_period,
      newer: Number(row.new_value), older: Number(row.old_value) }));
  });

});
