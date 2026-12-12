/**
 * BrainEngine parity: the 8.4 members (managed sync, sources and topology: the repair, rename and symbol reads, the
 * source status counts, the queue status reads and the withdrawal probe) are SERVED on every arm.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: each member this cut moved off raw SQL answers the same bytes on PGLite, Postgres and the Rust engine,
 *    and the Rust engine answers it instead of refusing it. getRawData with `excludePrivate` is served too (it
 *    refused the option before this cut).
 *  - Regression: a member the Rust engine stops serving (a lost registration, a store adapter that throws the typed
 *    `engine_capability_missing` refusal). A plain parityTest passes on that refusal (the harness counts it as a
 *    stopped case), so every call here goes through `served`, which turns a refusal into an ordinary failure on every
 *    arm, and the closing test pins that each member was reached.
 *  - Why existing coverage misses it: the per-area parity files compare answers, and a typed refusal ends a Rust case
 *    as `refused`, which the harness accepts for a served member that declines an option.
 *  - Seam: none. Fixtures come from putPage, sealChunks and the typed members; the queue rows go in through
 *    `executeRaw` (BrainEngine has no typed job writer on this base), so that case runs on the SQL arms only.
 */
import { afterAll, describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { createSource, parityArms } from './harness.ts';
import { chunk, installChunks } from './chunk-fixtures.ts';
import { seedJobs } from '../helpers/n3-seed.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();

async function served<T>(backend: string, name: string, call: () => Promise<T>): Promise<T> {
  try {
    const result = await call();
    reached.add(`${backend}:${name}`);
    return result;
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') {
      throw new Error(`${name}: native capability refusal is a parity failure, not a stopped case: ${(error as Error).message}`);
    }
    throw error;
  }
}

const MEMBERS = [
  'countChunksBySource', 'countJobsByStatus', 'countLivePagesBySource', 'detachPageOrigin', 'listLiveOriginPages',
  'listLiveSlugOrigins', 'listPathTwinSlugs', 'listRepairScanPages', 'listSymbolChunkIds', 'listWalkChunkRows',
  'readEmbedBackfillBySource', 'readEmbedBacklogRows', 'readFirstDue', 'readFirstLiveSlugAtPath', 'readLastSyncJob',
  'readRenameIdentityRows', 'readSourceJobCounts', 'getRawData',
];
// The queue members that count seeded jobs are reached on the SQL arms only; the empty-brain case reaches them on all three.

afterAll(() => {
  for (const backend of selected()) for (const name of MEMBERS) expect(reached.has(`${backend}:${name}`), `${backend}:${name} not reached`).toBe(true);
});

const note = (title: string, extra: Record<string, unknown> = {}) => ({ type: 'note' as const, title, compiled_truth: `${title} body`, timeline: '', frontmatter: {}, ...extra });
const originated = (title: string, source_path: string) => ({ ...note(title), source_path }) as never;

describe('engine parity: 8.4 members are served', () => {
  parityTest('the page origin, twin and rename reads', { methods: [
    'listLiveOriginPages', 'listRepairScanPages', 'listLiveSlugOrigins', 'listPathTwinSlugs', 'readFirstLiveSlugAtPath',
    'readRenameIdentityRows', 'detachPageOrigin', 'readPageIdInSource', 'putPage',
  ] }, async (engine: BrainEngine, backend) => {
    await createSource(engine, backend, 'sync84', {}, '/var/brain/sync84');
    await engine.putPage('notes/a', originated('A', 'notes/a.md'), { sourceId: 'sync84' });
    await engine.putPage('notes/b', originated('B', 'notes/b.md'), { sourceId: 'sync84' });
    await engine.putPage('notes/free', note('Free'), { sourceId: 'sync84' });
    await engine.putPage('notes/default', originated('Default', 'notes/default.md'));
    const idOf = async (slug: string) => (await engine.readPageIdInSource(slug, 'sync84'))!;
    const ids = [await idOf('notes/a'), await idOf('notes/b'), await idOf('notes/free')];
    const scan = (rows: Array<{ slug: string; source_path: string | null; source_uri: string | null; deleted: boolean; database_only_reason: string | null; revision: string }>) =>
      rows.map(r => ({ slug: r.slug, source_path: r.source_path, source_uri: r.source_uri, deleted: r.deleted, reason: r.database_only_reason, revision: typeof r.revision }));
    const out = {
      origin: (await served(backend, 'listLiveOriginPages', () => engine.listLiveOriginPages('sync84', ['notes/b.md', 'notes/none.md']))).map(r => r.source_path),
      originNone: await served(backend, 'listLiveOriginPages', () => engine.listLiveOriginPages('sync84', [])),
      scanAfter: scan(await served(backend, 'listRepairScanPages', () => engine.listRepairScanPages('sync84', { afterId: 0, limit: 2 }))),
      scanLegacy: scan(await served(backend, 'listRepairScanPages', () => engine.listRepairScanPages('sync84', { afterId: 0, limit: 10, legacy: true }))),
      scanSlugs: scan(await served(backend, 'listRepairScanPages', () => engine.listRepairScanPages('sync84', { slugs: ['notes/a', 'notes/free', 'notes/none'] }))),
      scanIds: scan(await served(backend, 'listRepairScanPages', () => engine.listRepairScanPages('sync84', { ids }))),
      slugOrigins: await served(backend, 'listLiveSlugOrigins', async () => (await engine.listLiveSlugOrigins(['notes/a', 'notes/free', 'notes/none'], 'sync84')).map(r => ({ ...r }))),
      slugOriginsAll: (await served(backend, 'listLiveSlugOrigins', () => engine.listLiveSlugOrigins(['notes/default']))).map(r => ({ ...r })),
      twins: await served(backend, 'listPathTwinSlugs', async () => (await engine.listPathTwinSlugs('sync84', ['notes/b.md', 'notes/a.md'])).map(r => ({ ...r }))),
      firstAt: [
        await served(backend, 'readFirstLiveSlugAtPath', () => engine.readFirstLiveSlugAtPath('notes/default.md')),
        await served(backend, 'readFirstLiveSlugAtPath', () => engine.readFirstLiveSlugAtPath('notes/none.md')),
      ],
      rename: (await served(backend, 'readRenameIdentityRows', async () => (await engine.readRenameIdentityRows('sync84', ['notes/a.md'], ['notes/free'])).map(r => ({ ...r })))).length,
    };
    await served(backend, 'detachPageOrigin', () => engine.detachPageOrigin(ids[0]!, 'part8-84 test'));
    await served(backend, 'detachPageOrigin', () => engine.detachPageOrigin(0, 'a page id below one names no page'));
    const detached = scan(await engine.listRepairScanPages('sync84', { ids: [ids[0]!] }));
    const result = { ...out, detached };
    expect(result.origin).toEqual(['notes/b.md']);
    expect(result.originNone).toEqual([]);
    expect(result.firstAt).toEqual(['notes/default', null]);
    expect(result.twins).toEqual([]);
    expect(result.detached[0]).toMatchObject({ slug: 'notes/a', source_path: null, reason: 'part8-84 test' });
    return result;
  });

  parityTest('the symbol and walk chunk reads', { methods: ['listSymbolChunkIds', 'listWalkChunkRows', 'putPage', 'sealChunks'] }, async (engine: BrainEngine, backend) => {
    await createSource(engine, backend, 'code84');
    for (const [slug, sourceId] of [['src/run', 'default'], ['src/run', 'code84'], ['src/other', 'default']] as const) {
      await engine.putPage(slug, { type: 'code', page_kind: 'code', title: `${slug} (typescript)`, compiled_truth: 'function run() {}', timeline: '' } as never, { sourceId });
      await installChunks(engine, slug, [
        chunk(0, 'function run() {}', { language: 'typescript', symbol_name: 'run', symbol_type: 'function', symbol_name_qualified: slug === 'src/other' ? 'other' : 'run' }),
        chunk(1, 'function more() {}', { language: 'typescript', symbol_name: 'more', symbol_type: 'function', symbol_name_qualified: 'more' }),
      ], { sourceId });
    }
    const near = await served(backend, 'listSymbolChunkIds', () => engine.listSymbolChunkIds('near_symbol', ['run', 'more']));
    const nearIn = await served(backend, 'listSymbolChunkIds', () => engine.listSymbolChunkIds('near_symbol', ['run'], 'code84'));
    const targets = await served(backend, 'listSymbolChunkIds', () => engine.listSymbolChunkIds('edge_targets', ['run', 'more', 'other']));
    const none = await served(backend, 'listSymbolChunkIds', () => engine.listSymbolChunkIds('edge_targets', []));
    const rows = await served(backend, 'listWalkChunkRows', () => engine.listWalkChunkRows([...targets].reverse()));
    const empty = await served(backend, 'listWalkChunkRows', () => engine.listWalkChunkRows([]));
    const out = {
      near: near.length, nearIn: nearIn.length, targets: targets.length, none,
      walk: rows.map(r => ({ slug: r.slug, source_id: r.source_id, chunk_index: r.chunk_index, text: r.chunk_text, src: r.chunk_source })),
      walkInOrder: rows.map(r => r.chunk_id).join() === [...targets].reverse().join(),
      empty,
    };
    expect(out).toMatchObject({ near: 2, nearIn: 1, targets: 6, none: [], walkInOrder: true, empty: [] });
    return out;
  });

  parityTest('the source status counts and an empty queue answer alike', { methods: [
    'countLivePagesBySource', 'countChunksBySource', 'readEmbedBacklogRows', 'readFirstDue', 'countJobsByStatus', 'readSourceJobCounts',
    'readEmbedBackfillBySource', 'readLastSyncJob', 'putPage', 'sealChunks',
  ] }, async (engine: BrainEngine, backend) => {
    await createSource(engine, backend, 'count84', {}, '/var/brain/count84');
    await engine.putPage('notes/one', note('One'), { sourceId: 'count84' });
    await engine.putPage('notes/two', note('Two'), { sourceId: 'count84' });
    await engine.putPage('notes/three', note('Three'));
    await installChunks(engine, 'notes/one', [chunk(0, 'one text'), chunk(1, 'more text')], { sourceId: 'count84' });
    const column = 'embedding';
    const out = {
      pages: (await served(backend, 'countLivePagesBySource', () => engine.countLivePagesBySource())).map(r => ({ source_id: r.source_id, n: Number(r.n) })).sort((a, b) => a.source_id.localeCompare(b.source_id)),
      chunks: (await served(backend, 'countChunksBySource', () => engine.countChunksBySource(column))).map(r => ({ source_id: r.source_id, total: Number(r.total), embedded: Number(r.embedded) })),
      backlog: await served(backend, 'readEmbedBacklogRows', async () => (await engine.readEmbedBacklogRows(column, ['count84', 'default'])).map(r => ({ ...r, oldest: r.oldest instanceof Date ? 'Date' : r.oldest }))),
      due: await served(backend, 'readFirstDue', async () => (await engine.readFirstDue(['count84', 'nowhere'])).map(r => ({ ...r }))),
      byStatus: await served(backend, 'countJobsByStatus', async () => (await engine.countJobsByStatus()).map(r => ({ ...r }))),
      byFilter: await served(backend, 'countJobsByStatus', async () => (await engine.countJobsByStatus({ name: 'embed-backfill', queue: 'default', statuses: ['waiting', 'active'] })).map(r => ({ ...r }))),
      jobCounts: await served(backend, 'readSourceJobCounts', async () => (await engine.readSourceJobCounts(86400)).map(r => ({ ...r }))),
      backfill: await served(backend, 'readEmbedBackfillBySource', async () => (await engine.readEmbedBackfillBySource(['count84', 'default'])).map(r => ({ ...r }))),
      lastSync: await served(backend, 'readLastSyncJob', () => engine.readLastSyncJob('count84', null)),
      lastSyncFresh: await served(backend, 'readLastSyncJob', () => engine.readLastSyncJob('count84', new Date(0).toISOString())),
    };
    expect(out.pages).toEqual([{ source_id: 'count84', n: 2 }, { source_id: 'default', n: 1 }]);
    expect(out.chunks).toEqual([{ source_id: 'count84', total: 2, embedded: 0 }]);
    expect(out).toMatchObject({ byStatus: [], jobCounts: [], lastSync: null, lastSyncFresh: null });
    return out;
  });

  parityTest('seeded queue rows count by source the way the status reports read them', { methods: [
    'countJobsByStatus', 'readSourceJobCounts', 'readEmbedBackfillBySource', 'readLastSyncJob',
  ], requires: 'raw_sql' }, async (engine: BrainEngine, backend) => {
    await createSource(engine, backend, 'queue84');
    await seedJobs(engine, [
      { name: 'sync', status: 'waiting', data: { sourceId: 'queue84' } },
      { name: 'sync', status: 'failed', created: '-1 hour', finished: '-1 hour', data: { sourceId: 'queue84' }, errorText: 'boom' },
      { name: 'sync', status: 'dead', created: '-3 days', finished: '-3 days', data: { sourceId: 'queue84' }, errorText: 'old' },
      { name: 'embed-backfill', status: 'active', started: '-5 minutes', lockUntil: '1 hour', data: { sourceId: 'queue84' } },
      { name: 'embed-backfill', status: 'waiting', data: { sourceId: 'queue84' } },
      { name: 'embed-backfill', status: 'completed', started: '-2 hours', finished: '-1 hour', data: { sourceId: 'queue84' } },
      { name: 'sync', status: 'completed', started: '-30 minutes', finished: '-20 minutes', data: { sourceId: 'queue84' } },
    ]);
    const date = (v: unknown) => (v instanceof Date ? 'date' : v);
    const out = {
      byStatus: await served(backend, 'countJobsByStatus', async () => (await engine.countJobsByStatus()).map(r => ({ ...r }))),
      byFilter: await served(backend, 'countJobsByStatus', async () => (await engine.countJobsByStatus({ name: 'embed-backfill', statuses: ['waiting', 'active'] })).map(r => ({ ...r }))),
      byQueue: await served(backend, 'countJobsByStatus', async () => (await engine.countJobsByStatus({ queue: 'nowhere' })).map(r => ({ ...r }))),
      jobCounts: await served(backend, 'readSourceJobCounts', async () => (await engine.readSourceJobCounts(86400)).map(r => ({ ...r }))),
      backfill: await served(backend, 'readEmbedBackfillBySource', async () => (await engine.readEmbedBackfillBySource(['queue84', 'nowhere'])).map(r => ({ ...r, last_completed_at: date(r.last_completed_at) }))),
      lastSync: await served(backend, 'readLastSyncJob', async () => { const r = await engine.readLastSyncJob('queue84', null); return r === null ? null : Object.fromEntries(Object.entries(r).map(([k, v]) => [k, date(v)])); }),
    };
    expect(out.jobCounts).toHaveLength(1);
    return out;
  });

  parityTest('getRawData with excludePrivate hides a private page and shows an open one', { methods: ['getRawData', 'putRawData', 'putPage'] }, async (engine: BrainEngine, backend) => {
    await engine.putPage('notes/open', note('Open'));
    await engine.putPage('notes/hidden', note('Hidden', { frontmatter: { visibility: 'private' } }));
    await engine.putRawData('notes/open', 'crawler', { n: 1 });
    await engine.putRawData('notes/hidden', 'crawler', { n: 2 });
    const rows = (r: Array<{ source: string; data: unknown }>) => r.map(x => ({ source: x.source, data: x.data }));
    const out = {
      openAll: rows(await served(backend, 'getRawData', () => engine.getRawData('notes/open'))),
      openPolicy: rows(await served(backend, 'getRawData', () => engine.getRawData('notes/open', undefined, { excludePrivate: true }))),
      hiddenAll: rows(await served(backend, 'getRawData', () => engine.getRawData('notes/hidden'))),
      hiddenPolicy: rows(await served(backend, 'getRawData', () => engine.getRawData('notes/hidden', undefined, { excludePrivate: true }))),
    };
    expect(out.openPolicy).toEqual(out.openAll);
    return out;
  });
});
