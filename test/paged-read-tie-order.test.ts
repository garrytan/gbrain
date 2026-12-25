/**
 * #12224: a read that sorts on a key several rows share and then cuts with LIMIT, OFFSET or a cursor
 * returns those rows in one fixed order, so paging lists every row once and a limited answer does not
 * change when an unrelated column of a tied row is rewritten.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: extraction_pending, list_pages (created_desc offset; updated_asc `next` over two
 *    sources), resolve_slugs, takes_search, jobs list and the entity card's open threads.
 * 2. Fails when: an ORDER BY loses its unique tail, or the updated_asc cursor loses the source id.
 * 3. Existing coverage: list-pages-truncation.test.ts pages one source; nothing covered the rest.
 * 4. Seams: none (operation handlers and MinionQueue). PGLite always, Postgres when DATABASE_URL is
 *    set (test/postgres-unit-arms.txt lane).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { operations, operationsByName, type OperationContext } from '../src/core/operations.ts';
import { listingTruncatedNotice, type ListPagesPagination } from '../src/core/ops/list-pages-pagination.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { allowedOpNames } from '../src/mcp/surface.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const TIED_AT = '2026-01-15T12:00:00.123456Z';
const COUNT = 24;
const nn = (i: number) => String(i).padStart(2, '0');

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  describe(`${backend}: reads over a tied sort key`, () => {
    let engine: BrainEngine; let close: () => Promise<void>;
    let pagination: ListPagesPagination | undefined;

    const call = async <T>(name: string, params: Record<string, unknown>, remote = false): Promise<T> => {
      pagination = undefined;
      const ctx = {
        engine, config: {} as never, logger: { info() {}, warn() {}, error() {}, debug() {} }, dryRun: false, remote, sourceId: 'default',
        ...(remote ? { auth: { token: 't', clientId: 'c', scopes: ['read'], allowedSources: ['default', 'beta'] }, takesHoldersAllowList: ['world'] } : {}),
        emitResponseMeta: (key: string, value: unknown) => { if (key === 'pagination') pagination = value as ListPagesPagination; },
      } as unknown as OperationContext;
      return await operationsByName[name]!.handler(ctx, params) as T;
    };
    const column = async <T>(sql: string): Promise<T[]> => (await engine.executeRaw<{ v: T }>(sql)).map(row => row.v);
    /** Rewrites every third row in place: no value changes, only the physical row order. */
    const shuffle = (table: string, set: string) => engine.executeRaw(`UPDATE ${table} SET ${set} WHERE id % 3 = 0`);
    const walk = async <T>(size: number, page: (offset: number, limit: number) => Promise<T[]>, between: () => Promise<unknown>): Promise<T[]> => {
      const seen: T[] = [];
      for (let offset = 0; offset < 500; offset += size) {
        const rows = await page(offset, size);
        seen.push(...rows);
        if (rows.length < size) break;
        await between();
      }
      return seen;
    };

    beforeAll(async () => {
      ({ engine, close } = await isolatedSharedSkillsEngine(databaseUrl));
      await engine.executeRaw(`INSERT INTO sources(id, name, config) VALUES ('beta', 'beta', '{"federated": true}')`);
      for (const sourceId of ['default', 'beta']) {
        for (let i = 0; i < COUNT; i++) {
          await importFromContent(engine, `people/stub-${nn((i * 7) % COUNT)}`,
            '---\ntitle: Quarterly Review\ntype: person\nprovenance: auto-extracted\nstatus: unverified\n---\n\nA stub.\n', { noEmbed: true, sourceId });
        }
      }
      await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'A person.', frontmatter: {} });
      await engine.executeRaw(`UPDATE pages SET created_at = $1::text::timestamptz, updated_at = $1::text::timestamptz`, [TIED_AT]);
      for (let i = 0; i < COUNT; i++) {
        await engine.executeRaw(`INSERT INTO takes(page_id, row_num, claim, kind, holder, weight, active)
          SELECT id, $1::int, 'widgets will outsell gadgets', 'take', 'world', 0.5, true FROM pages WHERE slug = 'people/alice-example'`, [i + 1]);
        await engine.executeRaw(`INSERT INTO open_loops(source_id, dedup_key, loop_type, counterparty_slug, summary, detector, last_activity_at)
          VALUES ('default', $1, 'commitment_owed_by_me', 'people/alice-example', $2, 'manual', $3::text::timestamptz)`, [`k-${i}`, `loop ${i}`, TIED_AT]);
        await engine.executeRaw(`INSERT INTO minion_jobs(name, status, submission_authority) VALUES ('tie', 'completed', '{}'::jsonb)`);
      }
      await engine.executeRaw(`UPDATE minion_jobs SET created_at = $1::text::timestamptz`, [TIED_AT]);
      for (const [table, set] of [['pages', 'title = title'], ['takes', 'claim = claim'], ['open_loops', 'summary = summary'], ['minion_jobs', 'name = name']] as const) await shuffle(table, set);
    }, 180_000);
    afterAll(async () => { await close?.(); });

    test('extraction_pending lists every stub once, newest id first', async () => {
      const all = await column<string>(`SELECT slug AS v FROM pages WHERE source_id = 'default' AND slug LIKE 'people/stub-%' ORDER BY id DESC`);
      for (const size of [5, 7]) {
        const seen = await walk(size, async (offset, limit) => (await call<{ pending: Array<{ slug: string }> }>(
          'extraction_pending', { include: ['pending'], limit, offset })).pending.map(row => row.slug),
        () => shuffle('pages', 'title = title'));
        expect(seen).toEqual(all);
      }
    });

    for (const remote of [false, true]) {
      test(`list_pages created_desc offset paging lists every page once (${remote ? 'remote' : 'local'})`, async () => {
        const all = await column<string>(`SELECT source_id || ':' || slug AS v FROM pages ORDER BY id DESC`);
        const seen = await walk(7, async (offset, limit) => (await call<Array<{ slug: string; source_id: string }>>(
          'list_pages', { sort: 'created_desc', source_id: '__all__', limit, offset }, remote)).map(row => `${row.source_id}:${row.slug}`),
        () => shuffle('pages', 'title = title'));
        expect(seen).toEqual(all);
      });

      test(`list_pages: following next over two sources lists every page once (${remote ? 'remote' : 'local'})`, async () => {
        const all = await column<string>(`SELECT source_id || ':' || slug AS v FROM pages ORDER BY slug, source_id`);
        for (const limit of [1, 2, 7]) {
          const seen: string[] = [];
          let params: Record<string, unknown> = { sort: 'updated_asc', source_id: '__all__', limit };
          for (let calls = 0; calls < 100; calls++) {
            const rows = await call<Array<{ slug: string; source_id: string }>>('list_pages', params, remote);
            seen.push(...rows.map(row => `${row.source_id}:${row.slug}`));
            if (!pagination?.truncated) break;
            params = { ...params, ...pagination.next };
          }
          expect(seen).toEqual(all);
        }
      });
    }

    test('list_pages: following next from an offset skips only that offset', async () => {
      const all = await column<string>(`SELECT source_id || ':' || slug AS v FROM pages ORDER BY slug, source_id`);
      const seen: string[] = [];
      let params: Record<string, unknown> = { sort: 'updated_asc', source_id: '__all__', limit: 7, offset: 3 };
      for (let calls = 0; calls < 100; calls++) {
        seen.push(...(await call<Array<{ slug: string; source_id: string }>>('list_pages', params)).map(row => `${row.source_id}:${row.slug}`));
        if (!pagination?.truncated) break;
        params = { ...params, ...pagination.next };
      }
      expect(seen).toEqual(all.slice(3));
    });

    test('the listing_truncated fix continues after the last row, source included', async () => {
      const last = (await call<Array<{ slug: string; source_id: string }>>('list_pages', { sort: 'updated_asc', source_id: '__all__', limit: 2 }))[1]!;
      expect(last.source_id).toBe('beta');
      expect(listingTruncatedNotice(pagination!, { source_id: '__all__', limit: 2 })?.fix?.mcp?.arguments).toEqual({
        source_id: '__all__', limit: 2, sort: 'updated_asc', updated_after: TIED_AT, updated_after_slug: last.slug, updated_after_source_id: 'beta',
      });
    });

    test('a starter client may send the continuation it was given', async () => {
      const result = await dispatchToolCall(engine, 'list_pages', {
        source_id: 'default', limit: 1, sort: 'updated_asc', updated_after: TIED_AT, updated_after_slug: 'people/stub-03', updated_after_source_id: 'default',
      }, { remote: true, transport: 'stdio', surface: 'starter', allowedOps: allowedOpNames(operations, 'starter'), sourceId: 'default' } as never);
      expect(result.isError, result.content[0]?.text).toBeFalsy();
      expect(result.content[0]!.text).toContain('people/stub-04');
    });

    test('a cursor without a source id still compares slugs only', async () => {
      const rows = await call<Array<{ slug: string; source_id: string }>>('list_pages', { source_id: '__all__', limit: 2, updated_after: TIED_AT, updated_after_slug: 'people/stub-03' });
      expect(rows.map(row => `${row.source_id}:${row.slug}`)).toEqual(['beta:people/stub-04', 'default:people/stub-04']);
    });

    test('a cursor source id without the slug is refused', async () => {
      await expect(call('list_pages', { updated_after: TIED_AT, updated_after_source_id: 'beta' })).rejects.toThrow(/updated_after_slug/);
    });

    test('resolve_slugs suggests the first tied slugs in byte order', async () => {
      const expected = [0, 1, 2, 3, 4].map(i => `people/stub-${nn(i)}`);
      for (let round = 0; round < 2; round++) {
        expect(await call<string[]>('resolve_slugs', { partial: 'Quarterly Review', source_id: 'default' })).toEqual(expected);
        await shuffle('pages', 'title = title');
      }
    });

    for (const remote of [false, true]) {
      test(`takes_search keeps the oldest tied takes (${remote ? 'remote' : 'local'})`, async () => {
        const ids = (await column<number>(`SELECT id AS v FROM takes ORDER BY id`)).map(Number);
        for (const limit of [3, 11, COUNT]) {
          const hits = await call<Array<{ take_id: number }>>('takes_search', { query: 'widgets will outsell gadgets', limit }, remote);
          expect(hits.map(hit => Number(hit.take_id))).toEqual(ids.slice(0, limit));
          await shuffle('takes', 'claim = claim');
        }
      });
    }

    test('jobs list: every limit is a prefix of one newest-first order, and offset pages join up', async () => {
      const queue = new MinionQueue(engine);
      const ids = (await column<number>(`SELECT id AS v FROM minion_jobs ORDER BY id DESC`)).map(Number);
      const list = async (offset: number, limit: number) => (await queue.getJobs({ limit, offset })).map(job => Number(job.id));
      for (const limit of [1, 5, 17]) expect(await list(0, limit)).toEqual(ids.slice(0, limit));
      expect(await walk(5, list, () => shuffle('minion_jobs', 'name = name'))).toEqual(ids);
    });

    test('the entity card shows the three newest tied open loops', async () => {
      const newest = (await column<number>(`SELECT id AS v FROM open_loops ORDER BY id DESC LIMIT 3`)).map(Number);
      for (let round = 0; round < 2; round++) {
        const out = await call<{ card?: { open_threads?: Array<{ loop_id: number }> } }>('entity', { name: 'people/alice-example' });
        expect((out.card?.open_threads ?? []).map(thread => Number(thread.loop_id))).toEqual(newest);
        await shuffle('open_loops', 'summary = summary');
      }
    });
  });
}
