/**
 * Days in SQL: a date a caller names is a bound value (#12516), and a day starts at midnight UTC (#12809).
 *
 * Protects: on Postgres a dated relationship read (`get_links`, `get_backlinks`, `traverse_graph`, the search walks, with
 * and without a `since`/`until` cutoff) keeps the same prepared statements whatever `as_of` or `during` names, and still
 * answers for that date; `get_stats --since`, `chronicle-backfill --since`, the brief's 30-day window, the extract
 * rollups and the single-value preview read the same UTC days whatever time zone the database session has.
 * Seams: the operations' handlers, engine members and exported readers, on a real brain per engine. The Postgres zone
 * arms connect to a database whose own TimeZone is set, as an operator's is.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runExtractExplain } from '../src/commands/extract-explain.ts';
import { runExtractStatus } from '../src/commands/extract-status.ts';
import { CHRONICLE_EXTRACTOR_VERSION } from '../src/core/chronicle/contract.ts';
import { assembleBrief, BRIEF_EDIT_MAX_AGE_MS } from '../src/core/context/proactive-brief.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { listRecordedHaltReasons7d } from '../src/core/engine-sql/doctor-derived.ts';
import { previewSingleValue } from '../src/core/link-single-value.ts';
import { temporalRelationshipFilterSql, type EdgeTemporalOpts } from '../src/core/link-validity.ts';
import { operations, type OperationContext } from '../src/core/operations.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { bundledPackPath } from '../src/core/schema-pack/bundled-assets.ts';
import { __setPackLocatorForTests, _resetPackCacheForTests, _resetPackLocatorForTests } from '../src/core/schema-pack/index.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const DAY_MS = 86_400_000;
const utcDay = (offset: number) => new Date(Date.now() + offset * DAY_MS).toISOString().slice(0, 10);

const call = (engine: BrainEngine, name: string, params: Record<string, unknown>, remote = false): Promise<any> =>
  operations.find(o => o.name === name)!.handler({ engine, config: {}, logger: { info() {}, warn() {}, error() {}, debug() {} }, dryRun: false, remote, sourceId: 'default' } as unknown as OperationContext, params);

const put = async (engine: BrainEngine, slug: string, type: string, body = `${slug} page.`): Promise<number> => {
  await engine.putPage(slug, { type: type as never, title: slug, compiled_truth: body, timeline: '', frontmatter: {} });
  const [row] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', [slug]);
  return Number(row!.id);
};

/** Alice worked at acme-example from 2024-02-01 until 2024-05-01 and at widget-co from then on. */
const seedJobs = async (engine: BrainEngine) => {
  const alice = await put(engine, 'people/alice-example', 'person');
  const acme = await put(engine, 'companies/acme-example', 'company');
  const widget = await put(engine, 'companies/widget-co', 'company');
  for (const [to, id, start, end] of [['companies/acme-example', acme, '2024-02-01', '2024-05-01'], ['companies/widget-co', widget, '2024-05-01', null]] as const) {
    await engine.addLink('people/alice-example', to, 'job', 'works_at', 'markdown');
    for (const [kind, on] of [['start', start], ['end', end]] as const) if (on) {
      await engine.executeRaw(
        `INSERT INTO link_transitions (source_id, from_page_id, to_page_id, link_type, kind, occurred_on, producer, origin_page_id)
         VALUES ('default', $1, $2, 'works_at', $3, $4::text::date, 'timeline', $1)`, [alice, id, kind, on]);
    }
  }
  const { refreshRelationships, relationshipKeysForPages } = await import('../src/core/link-relationships.ts');
  await refreshRelationships(engine, await relationshipKeysForPages(engine, [alice]));
  return { alice };
};

for (const backend of testBackends()) describe(`[${backend}] a relationship read of a named date`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let alice: number;

  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!, 'instance', 1));
    else {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
      close = () => engine.disconnect();
    }
    ({ alice } = await seedJobs(engine));
    await engine.executeRaw(`UPDATE pages SET effective_date = '2024-01-15T00:00:00Z'`);
  }, 120_000);
  afterAll(async () => { await close?.(); });

  /** Where Alice works on the date or in the window, by each kind of read. */
  const reads: Array<[string, (temporal: EdgeTemporalOpts, params: Record<string, unknown>) => Promise<string[]>]> = [
    ['get_links', async (_, params) => (await call(engine, 'get_links', { slug: 'people/alice-example', ...params })).map((l: { to_slug: string }) => l.to_slug)],
    ['get_backlinks', async (_, params) => (await Promise.all(['companies/acme-example', 'companies/widget-co'].map(async slug =>
      (await call(engine, 'get_backlinks', { slug, ...params })).map(() => slug)))).flat()],
    ['getLinks, a page of it', async temporal => (await engine.getLinks('people/alice-example', { page: { afterId: 0, limit: 10, relationship: { policy: temporal, keep: 'match' } } })).map(l => l.to_slug)],
    ['traverseGraph', async temporal => (await engine.traverseGraph('people/alice-example', 1, { temporal })).map(n => n.slug).filter(s => s !== 'people/alice-example')],
    ['traversePaths, in both directions', async temporal => {
      const paths = [];
      for (const direction of ['out', 'both'] as const) paths.push((await engine.traversePathsDetailed('people/alice-example', { depth: 1, direction, temporal })).paths.map(p => p.to_slug).sort());
      expect(paths[1]).toEqual(paths[0]!);
      return paths[0]!;
    }],
    ['relationalFanout', async temporal => (await engine.relationalFanout(['people/alice-example'], { depth: 1, temporal })).map(r => r.slug).filter(s => s !== 'people/alice-example')],
    ['relationalChainHop', async temporal => (await engine.relationalChainHop([alice], { linkTypes: ['works_at'], toward: 'object', subjectTypes: ['person'], objectTypes: ['company'], degreeLinkTypes: ['works_at'], neighborCap: 10, temporal })).map(e => e.to_slug)],
    ['the search filter with a cutoff', async temporal => {
      const params: unknown[] = [alice];
      const filter = temporalRelationshipFilterSql('l', { ...temporal, beforeDate: '2100-01-01T00:00:00Z' }, params);
      return (await engine.executeRaw<{ slug: string }>(`SELECT t.slug FROM links l JOIN pages t ON t.id = l.to_page_id WHERE l.from_page_id = $1 AND ${filter}`, params)).map(r => r.slug);
    }],
  ];
  const ACME = 'companies/acme-example', WIDGET = 'companies/widget-co';
  const month = (m: number) => `2024-${String(m).padStart(2, '0')}`;

  test.each(reads)('%s answers for the date and leaves no statement per date', async (_name, read) => {
    const statements = async () => backend === 'postgres'
      ? Number((await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM pg_prepared_statements WHERE $1::int = 1', [1]))[0]!.n) : 0;
    const onDays = async () => {
      for (const [day, slugs] of [['2024-03-15', [ACME]], ['2024-04-30', [ACME]], ['2024-05-01', [WIDGET]], ['2026-01-01', [WIDGET]]] as const) {
        expect([day, (await read({ asOf: day }, { as_of: day })).sort()]).toEqual([day, [...slugs]]);
      }
    };
    const inWindows = async (from: number) => {
      for (let m = from; m < from + 3; m++) {
        expect([m, (await read({ during: { from: `${month(m)}-01`, until: `${month(m + 1)}-01` } }, { during: month(m) })).sort()]).toEqual([m, m < 5 ? [ACME] : [WIDGET]]);
      }
    };
    await onDays();
    await inWindows(2);
    const before = await statements();
    for (let day = 10; day < 30; day++) expect(await read({ asOf: `2024-06-${day}` }, { as_of: `2024-06-${day}` })).toEqual([WIDGET]);
    await inWindows(6);
    expect(await statements() - before).toBe(0);
  }, 60_000);

  test('an ended relationship, an open-ended window and a day beside a window read the same with and without a cutoff or an origin rule of the caller', async () => {
    for (const temporal of [
      { status: 'ended', asOf: '2024-05-01' }, { during: { from: '9999-01-01', until: '10000-01-01' } }, { asOf: '2024-03-15', during: { from: '2024-03-01', until: '2024-06-01' } },
    ] satisfies EdgeTemporalOpts[]) {
      const expected = temporal.during ? temporal.asOf ? [ACME, WIDGET] : [WIDGET] : [ACME];
      const originRule = { excludePrivate: true, originPublicFilter: (alias: string) => `${alias}.id > 0` };
      for (const cutoff of [{}, { beforeDate: '2100-01-01T00:00:00Z' }, originRule, { ...originRule, beforeDate: '2100-01-01T00:00:00Z' }]) {
        const params: unknown[] = [alice];
        const filter = temporalRelationshipFilterSql('l', { ...temporal, ...cutoff }, params);
        const rows = await engine.executeRaw<{ slug: string }>(`SELECT t.slug FROM links l JOIN pages t ON t.id = l.to_page_id WHERE l.from_page_id = $1 AND ${filter} ORDER BY 1`, params);
        expect([temporal, Object.keys(cutoff), rows.map(r => r.slug)]).toEqual([temporal, Object.keys(cutoff), expected]);
      }
    }
    expect(() => temporalRelationshipFilterSql('l', { asOf: "2024-01-01'; DROP TABLE links; --" }, [])).toThrow();
  });
});

for (const backend of testBackends()) describe(`[${backend}] a UTC day in a database with its own time zone`, () => {
  let owner: BrainEngine;
  let close: () => Promise<void>;
  let databaseUrl: string;
  let root: string;
  let alice: number;

  /** The brain as a session of `zone` sees it. */
  const inZone = async <T>(zone: string, run: (engine: BrainEngine) => Promise<T>): Promise<T> => {
    let engine = owner;
    if (backend === 'postgres') {
      await owner.executeRaw(`ALTER DATABASE "${new URL(databaseUrl).pathname.slice(1)}" SET timezone TO '${zone}'`);
      engine = new PostgresEngine();
      await engine.connect({ database_url: databaseUrl, poolSize: 1 } as never);
    } else await owner.executeRaw(`SET TIME ZONE '${zone}'`);
    try {
      const [row] = await engine.executeRaw<{ zone: string }>(`SELECT current_setting('TimeZone') AS zone`);
      expect(row!.zone).toBe(zone);
      return await run(engine);
    } finally {
      if (engine !== owner) await engine.disconnect();
      else await owner.executeRaw(`SET TIME ZONE 'UTC'`);
    }
  };

  beforeAll(async () => {
    if (backend === 'postgres') ({ engine: owner, close, databaseUrl } = await isolatedPersistencePostgres(process.env.DATABASE_URL!, 'instance', 1));
    else {
      owner = new PGLiteEngine();
      await owner.connect({});
      await owner.initSchema();
      close = () => owner.disconnect();
    }
    ({ alice } = await seedJobs(owner));
    await owner.executeRaw(`UPDATE pages SET created_at = '2020-01-01T00:00:00Z', updated_at = '2020-01-01T00:00:00Z', effective_date = NULL`);
    root = mkdtempSync(join(tmpdir(), 'gbrain-utc-days-'));
    const body = 'Alice and Bob reviewed the launch plan and agreed on the next steps for the beta release. '.repeat(3);
    for (const [slug, at] of [['meetings/evening-before', '2026-05-31T22:00:00Z'], ['meetings/last-minute', '2026-05-31T23:59:59Z'], ['meetings/midnight', '2026-06-01T00:00:00Z'], ['meetings/early', '2026-06-01T03:00:00Z'], ['meetings/afternoon', '2026-06-01T16:00:00Z']]) {
      const id = await put(owner, slug!, 'meeting', body);
      await owner.executeRaw('UPDATE pages SET created_at = $2::text::timestamptz, updated_at = $2::text::timestamptz, effective_date = NULL WHERE id = $1', [id, at]);
    }
  }, 120_000);
  afterAll(async () => {
    _resetPackLocatorForTests();
    _resetPackCacheForTests();
    rmSync(root, { recursive: true, force: true });
    await close?.();
  });

  const ZONES = ['UTC', 'America/Los_Angeles', 'Asia/Tokyo'];

  test.each(ZONES)('in %s, get_stats and chronicle-backfill count the pages since a UTC midnight', zone => inZone(zone, async engine => {
    for (const [since, pages] of [['2026-06-01', 3], ['2026-05-31', 5], ['2026-06-01T03:00', 2], ['2026-06-01 16:00:00', 1], ['2026-06-01T03:00:00Z', 2], ['2026-06-01T00:00:00+09:00', 5]] as const) {
      const stats = await call(engine, 'get_stats', { by: 'type', since });
      expect([since, stats.total_pages ?? stats.total?.pages, stats.since]).toEqual([since, pages, since]);
    }
    const batch = { types: ['meeting'], slugPatterns: [], extractorVersion: CHRONICLE_EXTRACTOR_VERSION, since: '2026-06-01', afterId: 0 };
    for (const scope of [{}, { sourceId: 'default' }, { sourceIds: ['default'] }]) {
      expect((await engine.readChronicleBackfillBatch({ ...batch, ...scope } as never)).map(p => p.slug)).toEqual(['meetings/midnight', 'meetings/early', 'meetings/afternoon']);
    }
    expect(await call(engine, 'chronicle_backfill', { dry_run: true, since: '2026-06-01' })).toMatchObject({ scanned: 3 });
    expect(await call(engine, 'chronicle_backfill', { dry_run: true, since: '2026-05-31' })).toMatchObject({ scanned: 5 });
  }), 60_000);

  // At any hour one of these two is on another day than UTC.
  test.each(['Etc/GMT+12', 'Pacific/Kiritimati'])('in %s, today and the days counted back from it are UTC days', async zone => {
    const today = new Date().toISOString().slice(0, 10);
    const jobs = new Map((await owner.executeRaw<{ slug: string; id: number }>(`SELECT slug, id FROM pages WHERE slug LIKE 'companies/%'`)).map(r => [r.slug, Number(r.id)]));
    const setRanges = (slug: string, ranges: string) => owner.executeRaw(`UPDATE link_relationships SET valid_ranges = $3::text::datemultirange WHERE from_page_id = $1 AND to_page_id = $2`, [alice, jobs.get(slug)!, ranges]);
    writeFileSync(join(root, 'pack.json'), JSON.stringify({
      api_version: 'gbrain-schema-pack-v1', name: 'single-value-fixture', version: '1.0.0', extends: 'gbrain-base',
      page_types: [], frontmatter_links: [], link_types: [{ name: 'works_at', cardinality: 'one_per_from' }],
    }));
    __setPackLocatorForTests(name => (name === 'single-value-fixture' ? join(root, 'pack.json') : bundledPackPath(name)));
    _resetPackCacheForTests();
    await owner.setConfig('schema_pack', 'single-value-fixture');
    await owner.executeRaw('DELETE FROM extract_rollup_7d');
    for (const [day, halts] of [[utcDay(-7), 3], [utcDay(-8), 50]] as const) {
      await owner.executeRaw(`INSERT INTO extract_rollup_7d (kind, source_id, day, halt_count, halt_reasons) VALUES ('meeting', 'default', $1::text::date, $2, jsonb_build_object('budget', $2::int))`, [day, halts]);
    }
    await owner.executeRaw(`DELETE FROM timeline_entries`);

    await inZone(zone, async engine => {
      expect((await listRecordedHaltReasons7d(engine.executeRaw.bind(engine) as never)).map(r => [r.kind, r.reason, Number(r.n)])).toEqual([['meeting', 'budget', 3]]);
      const printed = async (run: () => Promise<void>) => {
        const log = spyOn(console, 'log').mockImplementation(() => {});
        try { await run(); return JSON.parse(log.mock.calls.map(c => c.join(' ')).join('\n')); } finally { log.mockRestore(); }
      };
      expect(JSON.stringify(await printed(() => runExtractStatus(engine, ['--json'])))).toContain('"halt_count":3');
      expect(JSON.stringify(await printed(() => runExtractExplain(engine, ['--explain', 'meeting', '--json'])))).toContain('"halt_count":3');

      // Two jobs from today on are two live values; one that ended today is not live any more.
      await setRanges('companies/acme-example', `{[2024-02-01,)}`);
      await setRanges('companies/widget-co', `{[${today},)}`);
      expect((await previewSingleValue(engine)).groups).toHaveLength(1);
      await setRanges('companies/acme-example', `{[2024-02-01,${today})}`);
      await setRanges('companies/widget-co', `{[2024-05-01,)}`);
      expect((await previewSingleValue(engine)).groups).toHaveLength(0);

      const now = Date.now();
      const brief = async () => (await assembleBrief(engine, {
        trigger: 'lexicon', local: true, clock: { now, stopAt: now + 10_000 }, counterparties: [{ slug: 'people/alice-example', source_id: 'default', display: 'Alice', confidence: 1 }],
      }))?.items.map(i => i.text) ?? null;
      const windowDay = new Date(now - BRIEF_EDIT_MAX_AGE_MS).toISOString().slice(0, 10);
      const dayBefore = new Date(now - BRIEF_EDIT_MAX_AGE_MS - DAY_MS).toISOString().slice(0, 10);
      await engine.addTimelineEntry('people/alice-example', { date: dayBefore, source: 'test', summary: 'Too old' } as never, { sourceId: 'default' });
      expect(await brief()).toBeNull();
      await engine.addTimelineEntry('people/alice-example', { date: windowDay, source: 'test', summary: 'Just inside' } as never, { sourceId: 'default' });
      expect(String(await brief())).toContain('Just inside');
    });
    expect(new Date().toISOString().slice(0, 10)).toBe(today);
  }, 60_000);
});
