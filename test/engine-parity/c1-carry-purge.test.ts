/**
 * C1 carry parity: the purge and timeline members a fresh Rust brain's import, reimport and purge reach, on every arm
 * (PGLite always; Postgres with DATABASE_URL; Rust through test/engine-parity/harness.ts): the source's purge flags,
 * the fact and take tombstone writers, a named purge probe's item list, the belief-event check, a page's own timeline
 * rows (read in order and removed), and the source row a sources check locks.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: each member returns the same value on every arm, with a positive effect and a control in each case.
 *  - Regression: on a Rust brain each member stopped with a typed `engine_capability_missing`, so the import, purge
 *    or sources check that reached it stopped.
 *  - Why existing coverage misses it: the families' parity files reach these members only after another member Rust
 *    refuses, and count that refusal as an expected stop.
 *  - Seam: none. Real engines, typed members; belief events are seeded through the shared part 7b seed helper.
 *    Generated row ids are compared by relation.
 *
 * Strict: a typed `engine_capability_missing` anywhere in a case is a failure, and the completion check below proves
 * every selected arm reached every member (transactions included).
 */
import { afterAll, describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { seedBeliefEvent } from '../helpers/part7b-7375-seed.ts';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = ['readSourcePurgeFlags', 'insertFactPurge', 'insertTakePurge', 'listPurgeProbeItems', 'removeTimelineRows',
  'listStoredTimelineRowsOrdered', 'lockSourceRow', 'hasBeliefEvents'] as const;

/** The engine, with each member call recorded as reached on success and a typed refusal turned into a failure (transactions included). */
function strict(engine: BrainEngine, backend: string): BrainEngine {
  const wrap = (target: BrainEngine): BrainEngine => new Proxy(target, {
    get(next, prop, receiver) {
      const value = Reflect.get(next, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        if ((prop === 'transaction' || prop === 'transactionDirect') && typeof args[0] === 'function') {
          const run = args[0] as (tx: BrainEngine) => unknown;
          args = [(tx: BrainEngine) => run(wrap(tx)), ...args.slice(1)];
        }
        const result = (value as (...a: unknown[]) => unknown).apply(target, args);
        if (!(result instanceof Promise)) return result;
        return result.then(done => { reached.add(`${backend}:${prop}`); return done; }, (error: unknown) => {
          if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`${prop}: typed refusal is a parity failure`);
          throw error;
        });
      };
    },
  });
  return wrap(engine);
}

afterAll(() => {
  for (const backend of selected()) for (const member of MEMBERS) expect(reached.has(`${backend}:${member}`), `${backend}:${member} not reached`).toBe(true);
});

const REQ = 'a0000000-0000-4000-8000-0000000000a1';
const note = (title: string, body: string) => ({ type: 'note' as const, title, compiled_truth: body, timeline: '' });
/** A probe item with its generated row id replaced, so arms compare by relation; sorted after the replacement. */
const byRelation = (items: string[]) => items.map(item => item.replace(/^([a-z_]+):\d+ /, '$1:# ')).sort();

describe('C1 carry: purge and timeline members', () => {
  parityTest('the fact and take tombstone writers store once per key, and the purge flags and belief-event check see only their source', {
    methods: ['readSourcePurgeFlags', 'insertFactPurge', 'insertTakePurge', 'hasBeliefEvents', 'putPage', 'getPage', 'addTakesBatch'],
  }, async (raw, backend) => {
    const e = strict(raw, backend);
    await createSource(raw, backend as never, 'other');
    await e.putPage('notes/taken', note('Taken', 'A page with takes.'));
    await e.putPage('notes/bare', note('Bare', 'A page without takes.'));
    const taken = Number((await e.getPage('notes/taken'))!.id);
    const bare = Number((await e.getPage('notes/bare'))!.id);
    await e.addTakesBatch([
      { page_id: taken, row_num: 1, claim: 'The harbor reopens in spring', kind: 'take', holder: 'people/alice-example', weight: 0.6 },
      { page_id: taken, row_num: 2, claim: 'The harbor reopens in spring', kind: 'take', holder: 'people/charlie-example', weight: 0.4 },
    ]);
    const fresh = { flags: await e.readSourcePurgeFlags('default'), belief: await e.hasBeliefEvents('default') };
    const fact = { sourceId: 'default', visibility: 'world', subject: 'notes/taken', factHash: 'fact-hash-1', requestId: REQ, actor: 'parity', reason: 'test' };
    const facts = {
      first: await e.insertFactPurge(fact),
      again: await e.insertFactPurge({ ...fact, actor: 'someone-else', reason: 'retry' }),
      otherVisibility: await e.insertFactPurge({ ...fact, visibility: 'private', requestId: null, actor: null, reason: null }),
    };
    const afterFact = await e.readSourcePurgeFlags('default');
    const takes = {
      byHash: await e.insertTakePurge({ sourceId: 'default', subject: 'notes/taken', claimHash: 'take-hash-1', requestId: REQ }),
      byHashAgain: await e.insertTakePurge({ sourceId: 'default', subject: 'notes/taken', claimHash: 'take-hash-1', requestId: null }),
      byPage: await e.insertTakePurge({ sourceId: 'other', subject: 'notes/taken', pageId: taken, requestId: null }),
      byPageAgain: await e.insertTakePurge({ sourceId: 'other', subject: 'notes/taken', pageId: taken, requestId: null }),
      noTakes: await e.insertTakePurge({ sourceId: 'other', subject: 'notes/bare', pageId: bare, requestId: null }),
    };
    await seedBeliefEvent(raw, backend as never, 'other', { eventType: 'fact.asserted', subjectKind: 'fact', subjectKey: '["fact","notes/taken"]', slug: 'notes/taken', claimFp: 'fp-1' });
    const after = {
      flags: await e.readSourcePurgeFlags('default'), other: await e.readSourcePurgeFlags('other'), missing: await e.readSourcePurgeFlags('no-such-source'),
      belief: { default: await e.hasBeliefEvents('default'), other: await e.hasBeliefEvents('other') },
    };
    const answers = { fresh, facts, afterFact, takes, after };
    expect(answers).toEqual({
      fresh: { flags: { facts: false, takes: false }, belief: false },
      facts: { first: true, again: false, otherVisibility: true },
      afterFact: { facts: true, takes: false },
      takes: { byHash: true, byHashAgain: false, byPage: true, byPageAgain: false, noTakes: false },
      after: {
        flags: { facts: true, takes: true }, other: { facts: false, takes: true }, missing: { facts: false, takes: false },
        belief: { default: false, other: true },
      },
    });
    return answers;
  });

  parityTest('listPurgeProbeItems names the source rows that carry a needle in link context, timeline text and raw data, and none for a miss', {
    methods: ['listPurgeProbeItems', 'putPage', 'addLink', 'addTimelineEntry', 'putRawData'],
  }, async (raw, backend) => {
    const e = strict(raw, backend);
    await createSource(raw, backend as never, 'other');
    await e.putPage('notes/doomed', note('Doomed', 'The harbor ledger.'));
    await e.putPage('notes/keeper', note('Keeper', 'The keeper page.'));
    await e.putPage('notes/doomed', note('Doomed elsewhere', 'Another source.'), { sourceId: 'other' });
    await e.addLink('notes/doomed', 'notes/keeper', 'Mentions the Harbor Ledger here');
    await e.addLink('notes/keeper', 'notes/doomed', 'no needle in this context');
    await e.addTimelineEntry('notes/doomed', { date: '2026-03-04', source: 'note', summary: 'Opened the harbor ledger', detail: '' });
    await e.addTimelineEntry('notes/doomed', { date: '2026-01-02', source: 'note', summary: 'plain', detail: 'detail names the HARBOR LEDGER' });
    await e.addTimelineEntry('notes/keeper', { date: '2026-02-03', source: 'note', summary: 'nothing to see', detail: '' });
    await e.addTimelineEntry('notes/doomed', { date: '2026-05-06', source: 'note', summary: 'harbor ledger in the other source', detail: '' }, { sourceId: 'other' });
    await e.putRawData('notes/doomed', 'crm', { note: 'the harbor ledger, quoted "exactly"' });
    await e.putRawData('notes/keeper', 'crm', { note: 'unrelated' });
    const probe = (table: 'links' | 'timeline_entries' | 'raw_data', needles: string[], sourceId = 'default') =>
      e.listPurgeProbeItems({ kind: 'named', table, sourceId, needles });
    const answers = {
      links: byRelation(await probe('links', ['harbor ledger'])),
      timeline: byRelation(await probe('timeline_entries', ['harbor ledger'])),
      timelineOther: byRelation(await probe('timeline_entries', ['harbor ledger'], 'other')),
      raw: byRelation(await probe('raw_data', ['harbor ledger'])),
      rawEscaped: byRelation(await probe('raw_data', ['quoted "exactly"'])),
      miss: await probe('timeline_entries', ['no such words']),
      noNeedles: await probe('links', ['']),
    };
    expect(answers).toEqual({
      links: ['link:# notes/doomed -> notes/keeper'],
      timeline: ['timeline:# notes/doomed 2026-01-02', 'timeline:# notes/doomed 2026-03-04'],
      timelineOther: ['timeline:# notes/doomed 2026-05-06'],
      raw: ['raw_data:# notes/doomed crm'],
      rawEscaped: ['raw_data:# notes/doomed crm'],
      miss: [],
      noNeedles: [],
    });
    return answers;
  });

  parityTest('listStoredTimelineRowsOrdered reads the page own rows by date then id, and removeTimelineRows deletes only the rows that still match', {
    methods: ['listStoredTimelineRowsOrdered', 'removeTimelineRows', 'putPage', 'getPage', 'addTimelineEntry'],
  }, async (raw, backend) => {
    const e = strict(raw, backend);
    await e.putPage('people/alice-example', note('Alice', 'A person.'));
    await e.putPage('people/charlie-example', note('Charlie', 'Another person.'));
    const page = Number((await e.getPage('people/alice-example'))!.id);
    const other = Number((await e.getPage('people/charlie-example'))!.id);
    await e.addTimelineEntry('people/alice-example', { date: '2026-02-03', source: 'cal', summary: 'second', detail: 'd2' });
    await e.addTimelineEntry('people/alice-example', { date: '2026-01-02', source: 'cal', summary: 'first', detail: 'd1' });
    await e.addTimelineEntry('people/alice-example', { date: '2026-02-03', source: 'note', summary: 'second, later id', detail: '' });
    await e.addTimelineEntry('people/charlie-example', { date: '2026-01-01', source: 'cal', summary: 'other page', detail: 'o1' });
    const rows = await e.listStoredTimelineRowsOrdered(page);
    const shape = (list: typeof rows) => list.map(({ id: _id, ...rest }) => rest);
    const ids = rows.map(r => r.id);
    const removal = (r: (typeof rows)[number], over: Record<string, unknown> = {}) =>
      ({ id: r.id, date: r.date, source: r.source, summary: r.summary, detail: r.detail ?? '', removed: false, ...over });
    const otherRow = (await e.listStoredTimelineRowsOrdered(other))[0]!;
    const removed = await e.removeTimelineRows(page, [
      removal(rows[0]!, { removed: true }),
      removal(rows[1]!, { detail: 'edited since' }),
      removal(otherRow),
    ]);
    const after = await e.listStoredTimelineRowsOrdered(page);
    const answers = {
      before: shape(rows), idsAscendWithinDate: ids[1]! < ids[2]!, removed, after: shape(after),
      otherKept: shape(await e.listStoredTimelineRowsOrdered(other)), missing: await e.listStoredTimelineRowsOrdered(2_000_000),
    };
    expect(answers).toEqual({
      before: [
        { date: '2026-01-02', source: 'cal', summary: 'first', detail: 'd1' },
        { date: '2026-02-03', source: 'cal', summary: 'second', detail: 'd2' },
        { date: '2026-02-03', source: 'note', summary: 'second, later id', detail: '' },
      ],
      idsAscendWithinDate: true,
      removed: [{ date: '2026-01-02', removed: true }],
      after: [
        { date: '2026-02-03', source: 'cal', summary: 'second', detail: 'd2' },
        { date: '2026-02-03', source: 'note', summary: 'second, later id', detail: '' },
      ],
      otherKept: [{ date: '2026-01-01', source: 'cal', summary: 'other page', detail: 'o1' }],
      missing: [],
    });
    return answers;
  });

  parityTest('lockSourceRow answers the source row inside a transaction, and null for an unknown source', {
    methods: ['transaction', 'lockSourceRow'],
  }, async (raw, backend) => {
    const e = strict(raw, backend);
    await createSource(raw, backend as never, 'checked', { role: 'notes' }, '/srv/brain/checked');
    const answers = await e.transaction(async tx => ({
      checked: await tx.lockSourceRow('checked'),
      default: (await tx.lockSourceRow('default'))?.archived,
      missing: await tx.lockSourceRow('no-such-source'),
    }));
    expect(answers).toEqual({
      checked: { id: 'checked', local_path: '/srv/brain/checked', config: { role: 'notes' }, archived: false },
      default: false,
      missing: null,
    });
    return answers;
  });
});
