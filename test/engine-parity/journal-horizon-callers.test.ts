/**
 * Contract: forecast journal and horizon callers use typed members on every engine.
 * Regression: raw SQL in either caller refuses on Rust before a journal can be read.
 * Existing coverage: member-only horizon tests do not execute the public callers.
 * Seam: typed page/take fixtures; fixed as-of date; generated ids and set times are not compared.
 */
import { describe, expect } from 'bun:test';
import { readForecastJournal } from '../../src/core/forecast-journal.ts';
import { clearTakeHorizon, readTakeHorizons, scanStatedHorizons, setTakeHorizon } from '../../src/core/takes-horizon.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

describe('journal and horizon public callers', () => {
  parityTest('a stated horizon scans, saves, reads and clears through typed members', {
    methods: ['putPage', 'addTakesBatch', 'findTakeId', 'readTakeClaim', 'upsertTakeHorizon', 'deleteTakeHorizon', 'listTakeHorizons', 'listHorizonScanRows'],
  }, async engine => {
    const page = await engine.putPage('notes/horizon-example', { type: 'note', title: 'Example', compiled_truth: 'Body.', timeline: '' });
    await engine.addTakesBatch([{ page_id: Number(page.id), row_num: 1, claim: 'The example will ship by the end of 2027', kind: 'bet', holder: 'alice-example', weight: 0.6, since_date: '2023-02-01' }]);
    const id = (await engine.findTakeId(Number(page.id), 1))!;
    const scan = await scanStatedHorizons(engine, { apply: true, sourceId: 'default' });
    expect(scan.written).toBe(1);
    expect((await readTakeHorizons(engine, [id])).get(id)).toMatchObject({ horizon_date: '2027-12-31', basis: 'stated', current: true });
    await setTakeHorizon(engine, id, '2028-01-02', 'owner');
    const saved = (await readTakeHorizons(engine, [id])).get(id)!;
    const result = { date: saved.horizon_date, basis: saved.basis, current: saved.current, cleared: await clearTakeHorizon(engine, id), remaining: (await readTakeHorizons(engine, [id])).size };
    expect(result).toEqual({ date: '2028-01-02', basis: 'owner', current: true, cleared: true, remaining: 0 });
    return result;
  });

  parityTest('the journal reads predictions with horizons and filters holders through typed members', {
    requires: 'raw_sql',
    methods: ['putPage', 'addTakesBatch', 'findTakeId', 'readTakeClaim', 'upsertTakeHorizon', 'readForecastPredictions', 'listTakeHorizons'],
  }, async engine => {
    const page = await engine.putPage('notes/journal-example', { type: 'note', title: 'Example', compiled_truth: 'Body.', timeline: '' });
    await engine.addTakesBatch([{ page_id: Number(page.id), row_num: 1, claim: 'The example will ship by the end of 2027', kind: 'bet', holder: 'alice-example', weight: 0.6, since_date: '2023-02-01' }]);
    const id = (await engine.findTakeId(Number(page.id), 1))!;
    await setTakeHorizon(engine, id, '2027-12-31', 'owner');
    const journal = await readForecastJournal(engine, { sourceId: 'default', asOf: new Date('2026-10-16T00:00:00Z') });
    const result = { totals: journal.totals, entries: journal.entries.map(entry => ({ slug: entry.page_slug, holder: entry.holder, state: entry.state, horizon: entry.horizon })), otherHolder: (await readForecastJournal(engine, { sourceId: 'default', holder: 'bob-example', asOf: new Date('2026-10-16T00:00:00Z') })).entries.length };
    expect(result.entries).toEqual([{ slug: 'notes/journal-example', holder: 'alice-example', state: 'open', horizon: { date: '2027-12-31', basis: 'owner', current: true } }]);
    expect(result.otherHolder).toBe(0);
    return result;
  });
});
