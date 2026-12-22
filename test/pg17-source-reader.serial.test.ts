/**
 * Import of a PostgreSQL 17 brain that stays in use (src/core/pg-import/pg17-source-reader.ts, import-bundle.ts), checked
 * by comparing the source with the bundle row by row (canonical-diff.ts).
 *
 * Protects: a change, delete, rename or purge during the import arrives exactly once, whatever moment the import process is
 * killed at; a deleted row never comes back; and a source the import cannot follow is refused by name.
 * Needs a disposable PostgreSQL 17 server with pgvector and wal_level=logical in GBRAIN_TEST_PG17_URL. One command starts
 * one, runs this file and removes it: scripts/test-pg17-import.sh. Without the variable the whole file is skipped, or fails
 * when GBRAIN_TEST_REQUIRE_PG17 is 1.
 */
import { Database } from 'bun:sqlite';
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import postgres from '#postgres';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { bundleSide, canonicalDiff, type DiffReport } from '../src/core/pg-import/canonical-diff.ts';
import { ImportBundle } from '../src/core/pg-import/import-bundle.ts';
import { ImportError, parseLsn, type ImportErrorCode } from '../src/core/pg-import/import-destination.ts';
import { EXCLUDED_BECAUSE, IMPORT_MANIFEST } from '../src/core/pg-import/pg17-manifest.ts';
import { Pg17SourceReader, withPostgresSide, type ReaderEvent, type ReaderOptions } from '../src/core/pg-import/pg17-source-reader.ts';
import { contextFor, descriptor, executeOp, type World } from '../scripts/persistence/ops.ts';
import { buildLegacyBrain } from './fixtures/graduation/legacy-brain.ts';
import { persistencePostgresTemplate } from './helpers/persistence-postgres.ts';
import { random, vectorText, Workload } from './helpers/pg17-import-workload.ts';

const SERVER = process.env.GBRAIN_TEST_PG17_URL;
const CHILD = join(import.meta.dir, 'fixtures', 'pg17-import-child.ts');
const SEED = Number(process.env.GBRAIN_TEST_IMPORT_SEED ?? 20261222);
setDefaultTimeout(180_000);
if (!SERVER && process.env.GBRAIN_TEST_REQUIRE_PG17 === '1') throw new Error('GBRAIN_TEST_REQUIRE_PG17 is 1 and GBRAIN_TEST_PG17_URL names no server; run scripts/test-pg17-import.sh');

interface Source { url: string; engine: BrainEngine; load: Workload; bundlePath: string; finishFile: string }

describe.skipIf(!SERVER)('import of a PostgreSQL 17 brain in use', () => {
  let home: string, previousHome: string | undefined;
  let template: Awaited<ReturnType<typeof persistencePostgresTemplate>>;
  const cleanups: (() => Promise<unknown>)[] = [];

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'pg17-import-'));
    previousHome = process.env.GBRAIN_HOME;
    process.env.GBRAIN_HOME = join(home, 'home');
    configureGateway({ embedding_model: 'synthetic:test', embedding_dimensions: 1024, env: {} });
    template = await persistencePostgresTemplate(SERVER!, 2, async engine => {
      await buildLegacyBrain(engine, { root: join(home) });
      const load = new Workload(await urlOf(engine), random(1));
      await load.seed(60);
      await load.close();
    });
  });
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
  afterAll(async () => {
    await template?.dispose();
    resetGateway();
    if (previousHome === undefined) delete process.env.GBRAIN_HOME; else process.env.GBRAIN_HOME = previousHome;
    if (home) rmSync(home, { recursive: true, force: true });
  });

  async function urlOf(engine: BrainEngine): Promise<string> {
    const [{ name }] = await engine.executeRaw<{ name: string }>('SELECT current_database() AS name') as [{ name: string }];
    const url = new URL(SERVER!);
    url.pathname = `/${name}`;
    return url.toString();
  }

  async function source(seed = SEED, dims = 1024): Promise<Source> {
    const { engine, close } = await template.clone();
    const url = await urlOf(engine);
    const load = new Workload(url, random(seed), dims);
    const dir = mkdtempSync(join(home, 'run-'));
    cleanups.push(async () => { await load.close(); await close(); });
    return { url, engine, load, bundlePath: join(dir, 'import.sqlite'), finishFile: join(dir, 'finish') };
  }

  function openBundle(path: string): ImportBundle {
    const bundle = ImportBundle.open(path);
    cleanups.push(async () => bundle.close());
    return bundle;
  }

  async function openReader(url: string, bundle: ImportBundle, options: ReaderOptions = {}): Promise<Pg17SourceReader> {
    const reader = await Pg17SourceReader.open(url, bundle, options);
    cleanups.push(() => reader.close());
    return reader;
  }

  const compare = (url: string, bundle: ImportBundle) => withPostgresSide(url, async side => canonicalDiff(side, await bundleSide(bundle)));
  const summary = ({ verdict, first }: DiffReport) => ({ verdict, first });
  /** Every compared row matches. Some tables of a brain are always left out, so its verdict is never `same`. */
  const SAME = { verdict: 'incomplete' as const, first: undefined };
  const refusal = (code: ImportErrorCode) => ({ name: 'ImportError', code });

  function expectPurged(bundlePath: string, load: Workload): void {
    expect(load.purged.length).toBeGreaterThan(0);
    const bytes = readFileSync(bundlePath);
    expect(load.purged.filter(marker => bytes.includes(marker))).toEqual([]);
    // An open bundle keeps its rollback journal, which must be empty: it would hold the deleted rows.
    const journal = `${bundlePath}-journal`;
    expect(existsSync(journal) ? statSync(journal).size : 0).toBe(0);
  }

  async function expectNothingLeft(engine: BrainEngine): Promise<void> {
    expect(await engine.executeRaw('SELECT slot_name FROM pg_replication_slots WHERE database = current_database()')).toHaveLength(0);
    expect(await engine.executeRaw('SELECT pubname FROM pg_publication')).toHaveLength(0);
  }

  test('changes made before, during and after the base copy all arrive', async () => {
    const { url, engine, load, bundlePath } = await source();
    const bundle = openBundle(bundlePath);
    const relations: Record<string, number> = {};
    const reader = await openReader(url, bundle, { batchRows: 25, onEvent: async event => {
      if (event.kind === 'base_batch' && ['content_chunks', 'pages', 'tags'].includes(event.relation)) await load.run(10);
      if (event.kind === 'relation_done') { relations[event.relation] = event.rows; if (event.relation === 'facts') await load.run(10); }
    } });
    await expect(reader.catchUp()).rejects.toMatchObject(refusal('base_not_complete'));
    await load.sql.unsafe("INSERT INTO config (key, value) VALUES ('', 'a key without text')");
    // Committed after the slot and before the snapshot, so both carry them.
    await load.run(30);
    load.truncate = false;
    await reader.copyBase();
    load.truncate = true;
    expect({ relations: Object.keys(relations).length, pages: relations.pages! >= 60, chunks: relations.content_chunks! >= 60 }).toEqual({ relations: 185, pages: true, chunks: true });

    const world: World = { engine, config: { engine: 'postgres', embedding_disabled: true } as GBrainConfig, remotes: [], auth: new Map(), observations: new Map() };
    try {
      const write = async (id: string, kind: 'put_page' | 'delete_page', args: Record<string, string>) =>
        expect(await executeOp(world, descriptor(id, kind, 'local', 'managed-wiki', args))).toMatchObject({ status: 'committed' });
      await write('during-1', 'put_page', { slug: 'notes/during-import', content: '---\ntype: note\ntitle: During\n---\n\nWritten through the write path.\n' });
      await write('during-2', 'delete_page', { slug: 'notes/managed-0', expected_revision: '$current' });
    } finally {
      await disposePersistenceConsumer(engine);
    }
    const [from, to] = await engine.executeRaw<{ id: number }>('SELECT id FROM content_chunks ORDER BY id LIMIT 2') as [{ id: number }, { id: number }];
    await engine.executeRaw("INSERT INTO code_edges_chunk (from_chunk_id, to_chunk_id, from_symbol_qualified, to_symbol_qualified, edge_type) VALUES ($1, $2, 'a.one', 'b.two', 'calls')", [from.id, to.id]);
    await engine.executeRaw("INSERT INTO code_edges_symbol (from_chunk_id, from_symbol_qualified, to_symbol_qualified, edge_type) VALUES ($1, 'a.one', 'c.three', 'calls')", [from.id]);
    await load.run(150);
    expect(await reader.catchUp()).toBeGreaterThan(150);
    await load.run(40);
    await reader.finish();

    const report = await compare(url, bundle);
    expect(summary(report)).toEqual(SAME);
    expect(report.engines).toEqual({ expected: expect.stringMatching(/^PostgreSQL 17\./), actual: 'import bundle' });
    expect({ relations: report.relations.length, rows: report.rows > 300 }).toEqual({ relations: 185, rows: true });
    for (const kind of ['insert', 'edit', 'rename', 'soft_delete', 'purge', 'access', 'embed', 'key_change', 'rolled_back', 'truncate']) expect({ kind, ran: (load.counts[kind] ?? 0) > 0 }).toEqual({ kind, ran: true });
    expectPurged(bundlePath, load);
    expect([...bundle.rows('pages')].some(r => r.values.some(v => v?.includes('Written through the write path.')))).toBe(true);
    expect(['code_edges_chunk', 'code_edges_symbol', 'git_canonical_brain'].filter(t => [...bundle.rows(t)].length === 0)).toEqual([]);
    const settings = [...bundle.rows('config')].map(r => r.key[0]);
    expect({ empty: settings[0], version: settings.includes('version') }).toEqual({ empty: '', version: false });

    const end = bundle.end()!;
    const [page] = await engine.executeRaw<{ last: string }>('SELECT last_value::text AS last FROM pages_id_seq');
    expect(end.sequences.find(s => s.name === 'pages_id_seq')).toEqual({ name: 'pages_id_seq', lastValue: page!.last, isCalled: true });
    expect(end.sequences.map(s => s.name)).toEqual(expect.arrayContaining(['graph_generation_seq', 'page_body_occurrence_id_seq', 'page_generation_clock_seq']));
    expect(end.floors.page_generation_clock).toHaveLength(1);
    await expectNothingLeft(engine);
    await reader.finish();
    await expect(reader.catchUp()).rejects.toMatchObject(refusal('already_complete'));
  });

  test('2560-dimension vectors and half vectors arrive with every value', async () => {
    const { url, engine, load, bundlePath } = await source(SEED + 1, 2560);
    for (const [table, type] of [['content_chunks', 'vector'], ['facts', 'halfvec']] as const) {
      const indexes = await engine.executeRaw<{ name: string }>(`SELECT i.indexrelid::regclass::text AS name FROM pg_index i, pg_attribute a WHERE i.indrelid = $1::regclass AND a.attrelid = i.indrelid AND a.attname = 'embedding' AND (a.attnum = ANY(i.indkey) OR pg_get_indexdef(i.indexrelid) LIKE '%embedding%')`, [table]);
      for (const { name } of indexes) await engine.executeRaw(`DROP INDEX ${name}`);
      await load.sql.unsafe(`UPDATE ${table} SET embedding = NULL`);
      await engine.executeRaw(`ALTER TABLE ${table} ALTER COLUMN embedding TYPE ${type}(2560) USING NULL::${type}(2560)`);
    }
    await load.sql.unsafe(`UPDATE facts SET embedding = '${vectorText(2560, 3)}'::halfvec`);
    await load.seed(10);
    const bundle = openBundle(bundlePath);
    const reader = await openReader(url, bundle);
    await reader.copyBase();
    await load.run(80);
    await load.sql.unsafe(`UPDATE facts SET embedding = '${vectorText(2560, 4)}'::halfvec WHERE id = (SELECT min(id) FROM facts)`);
    await reader.finish();
    expect(summary(await compare(url, bundle))).toEqual(SAME);
    const { relations } = (await bundle.state())!.plan;
    for (const [relation, type] of [['content_chunks', 'vector(2560)'], ['facts', 'halfvec(2560)']] as const) {
      const { columns } = relations.find(r => r.relation === relation)!;
      const at = columns.findIndex(c => c.name === 'embedding');
      const counts = new Set([...bundle.rows(relation)].flatMap(r => r.values[at] ? [r.values[at]!.split(',').length] : []));
      expect({ relation, type: columns[at]!.type, counts }).toEqual({ relation, type, counts: new Set([2560]) });
    }
  });

  /**
   * Runs `during` while the commit of `statement` is in the WAL and still invisible, and `release` ends that. A commit that
   * waits for a standby is flushed first and becomes visible only when the wait ends.
   */
  async function whileCommitIsInvisible(load: Workload, statement: string, during: (admin: postgres.Sql, release: () => Promise<void>) => Promise<void>): Promise<void> {
    const admin = postgres(SERVER!, { max: 1, prepare: false });
    const configure = async (settings: Record<string, string>) => {
      for (const [name, value] of Object.entries(settings)) await admin.unsafe(`ALTER SYSTEM SET ${name} = '${value}'`);
      await admin.unsafe('SELECT pg_reload_conf()');
      await Bun.sleep(300);
    };
    await configure({ synchronous_commit: 'local', synchronous_standby_names: 'absent' });
    try {
      await load.sql.unsafe("SET synchronous_commit = 'on'");
      const waiting = load.sql.unsafe(statement).then(() => null, error => error);
      for (let i = 0; ; i++) {
        const [row] = await admin.unsafe("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event = 'SyncRep'");
        if (row!.n === 1) break;
        if (i > 100) throw new Error('the commit never waited for the standby');
        await Bun.sleep(50);
      }
      await during(admin, async () => {
        await configure({ synchronous_standby_names: '' });
        expect(await waiting).toBeNull();
      });
    } finally {
      await admin.unsafe('ALTER SYSTEM RESET ALL');
      await admin.unsafe('SELECT pg_reload_conf()');
      await admin.end();
    }
  }

  test('a commit the base snapshot could not see yet arrives, although it was already in the WAL', async () => {
    const { url, engine, load, bundlePath } = await source();
    const bundle = openBundle(bundlePath);
    const reader = await openReader(url, bundle);
    await whileCommitIsInvisible(load, "INSERT INTO config(key, value) VALUES ('load.late', 'x')", async (admin, release) => {
      const [{ lsn }] = await admin.unsafe('SELECT pg_current_wal_flush_lsn()::text AS lsn') as unknown as [{ lsn: string }];
      expect(await engine.executeRaw("SELECT 1 FROM config WHERE key = 'load.late'")).toHaveLength(0);
      await reader.copyBase();
      expect([...bundle.rows('config')].map(r => r.key[0])).not.toContain('load.late');
      await release();
      expect(parseLsn((await bundle.state())!.cursor) < parseLsn(lsn)).toBe(true);
    });
    expect(await reader.catchUp()).toBe(1);
    await reader.finish();
    expect(summary(await compare(url, bundle))).toEqual(SAME);
  });

  test('a TRUNCATE that is open when the base copy starts does not empty the table under its snapshot', async () => {
    const { url, load, bundlePath } = await source();
    await load.sql`INSERT INTO loop_suppressions(source_id, kind, value) SELECT 'default', 'sender', 'truncated-' || i FROM generate_series(1, 50) i`;
    const bundle = openBundle(bundlePath);
    const reader = await openReader(url, bundle);
    let copied: Promise<void> | undefined;
    await load.sql.begin(async tx => {
      await tx`DELETE FROM loop_suppressions WHERE value LIKE 'truncated-1%'`;
      await tx`TRUNCATE loop_suppressions`;
      await tx`INSERT INTO loop_suppressions(source_id, kind, value) VALUES ('default', 'sender', 'after')`;
      copied = reader.copyBase();
      await Bun.sleep(1000);
    });
    await copied;
    await reader.finish();
    expect(summary(await compare(url, bundle))).toEqual(SAME);
    expect([...bundle.rows('loop_suppressions')].map(r => r.key)).toHaveLength(1);
  });

  /** Copies until `stop` says so after a stored batch, then dies there; false once the whole base is copied. */
  async function copyUntil(url: string, bundle: ImportBundle, batchRows: number, stop: (relation: string) => boolean | Promise<boolean>): Promise<boolean> {
    const reader = await Pg17SourceReader.open(url, bundle, { batchRows, onEvent: async event => {
      if (event.kind === 'base_batch' && await stop(event.relation)) throw new Error('stopped here');
    } });
    try { await reader.copyBase(); return false; } catch (error) {
      if (!(error as Error).message.includes('stopped here')) throw error;
      return true;
    } finally { await reader.close(); }
  }

  const rangesOf = async (bundle: ImportBundle, relation: string) => (await bundle.state())!.progress.get(relation)!;

  test('rows changed between two snapshots of one table arrive once, on whichever side of the join they are', async () => {
    const { url, load, bundlePath } = await source();
    const { sql } = load;
    const key = (n: number, suffix = '') => `join.${String(n).padStart(2, '0')}${suffix}`;
    for (let n = 1; n <= 99; n++) await sql`INSERT INTO config(key, value) VALUES (${key(n)}, ${`${key(n)}-original-${load.noise()}`})`;
    const move = (from: string, to: string) => sql`UPDATE config SET key = ${to} WHERE key = ${from}`;
    const write = (k: string, value: string) => sql`UPDATE config SET value = ${value} WHERE key = ${k}`;
    const remove = (k: string) => sql`DELETE FROM config WHERE key = ${k}`;
    const add = (k: string) => sql`INSERT INTO config(key, value) VALUES (${k}, ${`${k}-again-${load.noise()}`})`;
    /** `a` starts ten keys that are copied, `b` ten that are not. */
    const change = async (a: number, b: number) => {
      for (const n of [a, b]) {
        await write(key(n), 'updated');
        await remove(key(n + 1));
        await move(key(n + 2), key(n + 2, 'x'));
        await remove(key(n + 3)); await add(key(n + 3));
        await add(key(n + 3, 'new'));
      }
      await move(key(a + 4), key(b + 4, 'from-copied'));
      await move(key(b + 4), key(a + 4, 'from-later'));
      await move(key(b + 5), key(a + 5, 'then-deleted')); await remove(key(a + 5, 'then-deleted'));
      await move(key(b + 6), key(a + 6, 'then-updated')); await write(key(a + 6, 'then-updated'), 'updated after the move');
      await move(key(b + 7), key(a + 7, 'there')); await move(key(a + 7, 'there'), key(b + 7, 'and-back'));
      await move(key(a + 8), 'join.swap'); await move(key(b + 8), key(a + 8)); await move('join.swap', key(b + 8));
      await sql.begin(async tx => {
        await tx`UPDATE config SET key = ${key(a + 9, 'one-transaction')} WHERE key = ${key(b + 9)}`;
        await tx`UPDATE config SET key = ${key(b + 9, 'one-transaction')} WHERE key = ${key(a + 9, 'one-transaction')}`;
      });
    };

    const bundle = openBundle(bundlePath);
    const reached = (n: number) => async (relation: string) => relation === 'config' && ((await rangesOf(bundle, 'config')).ranges.at(-1)?.through?.[0] ?? '') >= key(n);
    expect(await copyUntil(url, bundle, 3, reached(30))).toBe(true);
    await change(1, 70);
    expect(await copyUntil(url, bundle, 3, reached(60))).toBe(true);
    await change(40, 85);
    const reader = await openReader(url, bundle, { batchRows: 3 });
    await reader.copyBase();
    expect((await rangesOf(bundle, 'config')).ranges).toHaveLength(3);
    await reader.catchUp();
    expect((await rangesOf(bundle, 'config')).rereads.map(r => r.key[0])).toEqual(expect.arrayContaining([key(5, 'from-later'), key(44, 'from-later')]));
    // The rows that were read again follow later changes like any other.
    await write(key(5, 'from-later'), 'updated last');
    await remove(key(44, 'from-later'));
    await reader.finish();
    expect(summary(await compare(url, bundle))).toEqual(SAME);
    const keys = [...bundle.rows('config')].map(r => r.key[0]);
    expect(keys.filter(k => [key(2), key(71), key(41), key(86), key(44, 'from-later'), key(6, 'then-deleted'), 'join.swap'].includes(k!))).toEqual([]);
    const bytes = readFileSync(bundlePath);
    expect([key(2), key(41), key(75), key(90)].filter(k => bytes.includes(`${k}-original-`))).toEqual([]);
  });

  /** A large page, and a function that adds one row to the list of its body segments. */
  async function segmentedPage(load: Workload): Promise<(occurrence: number, staging: string | null) => Promise<unknown>> {
    const page = await load.sql.begin(tx => load.insertPage(tx));
    const digest = Buffer.alloc(32, 1);
    await load.sql`INSERT INTO page_segment_texts(source_id, sha256, body, byte_len, line_count) VALUES ('default', ${digest}, 'a', 1, 1)`;
    return (occurrence, staging) => load.sql`INSERT INTO page_body_manifest(page_id, occurrence_id, gen_from, seq, region, source_id, sha256, byte_start, byte_len, line_start, line_count, cut_kind, entry_state, static_proj_bytes, static_proj_lines, hash_state, staging_id)
      VALUES (${page}, ${occurrence}, 1, ${occurrence}, 'truth', 'default', ${digest}, 0, 1, 0, 1, 'eof', '{}', 0, 0, 'x', ${staging})`;
  }

  /** Large pages: PostgreSQL leaves the generated last key column, `staging_key`, out of the change stream. */
  test('rows that share everything the change stream says about their key follow every change', async () => {
    const { url, load, bundlePath } = await source();
    const { sql } = load;
    const [a, b] = ['00000000-0000-4000-8000-0000000000aa', '00000000-0000-4000-8000-0000000000bb'];
    const add = await segmentedPage(load);
    for (let n = 1; n <= 20; n++) for (const staging of [null, a]) await add(n, staging);
    const change = async (n: number) => {
      await sql`UPDATE page_body_manifest SET line_count = 7 WHERE occurrence_id = ${n} AND staging_id = ${a}`;
      await sql`DELETE FROM page_body_manifest WHERE occurrence_id = ${n + 1} AND staging_id IS NULL`;
      await sql`UPDATE page_body_manifest SET staging_id = NULL WHERE occurrence_id = ${n + 1} AND staging_id = ${a}`;
      await sql`DELETE FROM page_body_manifest WHERE occurrence_id = ${n + 2}`;
      await sql`UPDATE page_body_manifest SET staging_id = ${b} WHERE occurrence_id = ${n + 3} AND staging_id = ${a}`;
      await add(n + 3, a);
    };
    const bundle = openBundle(bundlePath);
    // Batches of three rows end between the two rows of an occurrence.
    expect(await copyUntil(url, bundle, 3, async relation => relation === 'page_body_manifest' && (await rangesOf(bundle, relation)).ranges[0]!.through?.[1] === '8')).toBe(true);
    await change(1);
    await sql`UPDATE page_body_manifest SET line_count = 9 WHERE occurrence_id = 8`;
    await change(12);
    const reader = await openReader(url, bundle);
    await reader.copyBase();
    await change(5);
    await reader.catchUp();
    await change(16);
    await reader.finish();
    const report = await compare(url, bundle);
    expect(summary(report)).toEqual(SAME);
    expect(report.relations.find(r => r.relation === 'page_body_manifest')!.rows).toBe(32);
  });

  test('a row that must be read again waits until its commit is visible', async () => {
    const { url, load, bundlePath } = await source();
    const add = await segmentedPage(load);
    await add(1, null);
    const bundle = openBundle(bundlePath);
    const reader = await openReader(url, bundle);
    await reader.copyBase();
    await whileCommitIsInvisible(load, 'UPDATE page_body_manifest SET line_count = 7', async (_admin, release) => {
      let done = false;
      const following = reader.catchUp().then(changes => { done = true; return changes; });
      await Bun.sleep(700);
      expect(done).toBe(false);
      await release();
      expect(await following).toBe(1);
    });
    await reader.finish();
    expect(summary(await compare(url, bundle))).toEqual(SAME);
  });

  test('a TRUNCATE between two snapshots of one table empties only what was read before it', async () => {
    const { url, load, bundlePath } = await source();
    const add = (from: number, to: number) => load.sql`INSERT INTO context_volunteer_events(id, source_id, slug, match_arm, confidence) SELECT i, 'default', 'x', 'alias', 0.5 FROM generate_series(${from}::int, ${to}::int) i`;
    await add(1, 40);
    const bundle = openBundle(bundlePath);
    let batches = 0;
    expect(await copyUntil(url, bundle, 10, relation => relation === 'context_volunteer_events' && ++batches === 2)).toBe(true);
    await load.sql`TRUNCATE context_volunteer_events`;
    await add(5, 30);
    const reader = await openReader(url, bundle);
    await reader.copyBase();
    expect([...bundle.rows('context_volunteer_events')]).toHaveLength(30);
    await reader.finish();
    expect(summary(await compare(url, bundle))).toEqual(SAME);
    expect([...bundle.rows('context_volunteer_events')]).toHaveLength(26);
  });

  test('a base copy stopped every few batches while rows change and move ends equal to the source', async () => {
    const { url, load, bundlePath } = await source(SEED + 3000);
    const next = random(SEED + 3001);
    await load.run(80);
    for (let i = 0; i < 60; i++) await load.moveKeys();
    const bundle = openBundle(bundlePath);
    let stops = 0;
    for (let left = 2; await copyUntil(url, bundle, 7, () => --left <= 0); left = 1 + Math.floor(next() * 6)) {
      stops++;
      await load.run(3);
      await load.moveKeys();
    }
    const progress = [...(await bundle.state())!.progress.values()];
    const reader = await openReader(url, bundle);
    await reader.catchUp();
    const rereads = [...(await bundle.state())!.progress].map(([relation, p]) => [relation, p.rereads.length] as const).filter(([, n]) => n);
    console.log(`stopped ${stops} times, inside a table ${progress.reduce((n, p) => n + p.ranges.length - 1, 0)} times; rows read again: ${JSON.stringify(Object.fromEntries(rereads))}; source transactions: ${JSON.stringify(load.counts)}; seed ${SEED}`);
    expect(stops).toBeGreaterThan(10);
    expect(Object.fromEntries(rereads).config).toBeGreaterThan(0);
    await load.run(30);
    await reader.finish();
    expect(summary(await compare(url, bundle))).toEqual(SAME);
    expectPurged(bundlePath, load);
  });

  test('a table that takes longer than the time between kills is still copied, each row once', async () => {
    const s = await source();
    const total = 6000;
    await s.load.sql`INSERT INTO context_volunteer_events(source_id, slug, match_arm, confidence) SELECT 'default', 'x', 'alias', 0.5 FROM generate_series(1, ${total}::int)`;
    const stored: number[] = [];
    // Each run dies after 60 batches of 20 rows; the table alone is 300 batches.
    for (let killed = true; killed;) {
      if (stored.length === 20) throw new Error(`no end after 20 runs: ${stored.join(' ')}`);
      writeFileSync(s.finishFile, '');
      const { code, signal, stderr } = await (await child(s, ['base_batch', '60'])).ended;
      killed = signal === 'SIGKILL';
      if (!killed) expect({ code, stderr }).toEqual({ code: 0, stderr: expect.any(String) });
      const bundle = ImportBundle.open(s.bundlePath);
      stored.push([...bundle.rows('context_volunteer_events')].length);
      bundle.close();
    }
    console.log(`rows of the large table stored after each run: ${stored.join(' ')}`);
    const inside = stored.filter(n => n > 0 && n < total);
    expect(inside.length).toBeGreaterThan(3);
    // A run that stays inside the table adds exactly its 60 batches: nothing is read twice, and at most one batch can be lost.
    for (let i = 1; i < inside.length; i++) expect(inside[i]! - inside[i - 1]!).toBe(1200);
    expect(stored.at(-1)).toBe(total);
    expect(summary(await compare(s.url, openBundle(s.bundlePath)))).toEqual(SAME);
  });

  async function child(s: Source, kill: string[] = []) {
    const proc = Bun.spawn([process.execPath, CHILD, s.bundlePath, s.finishFile, ...kill], { env: { ...process.env, GBRAIN_TEST_PG17_URL: s.url }, stdout: 'pipe', stderr: 'pipe' });
    const stderr = new Response(proc.stderr).text();
    return { proc, ended: proc.exited.then(async code => ({ code, signal: proc.signalCode, stderr: proc.signalCode ? '' : await stderr })) };
  }

  async function printed(stdout: ReadableStream<Uint8Array>, line: string): Promise<void> {
    let text = '';
    // The reader stays open: closing it would close the pipe the import still prints to.
    for (const reader = stdout.getReader(); ;) {
      const { done, value } = await reader.read();
      if (done) throw new Error(`the import ended without printing ${line}`);
      if ((text += Buffer.from(value).toString()).includes(line)) return;
    }
  }

  async function finishAndCompare(s: Source): Promise<void> {
    writeFileSync(s.finishFile, '');
    expect(await (await child(s)).ended).toEqual({ code: 0, signal: null, stderr: expect.any(String) });
    const bundle = openBundle(s.bundlePath);
    expect(summary(await compare(s.url, bundle))).toEqual(SAME);
    expectPurged(s.bundlePath, s.load);
    await expectNothingLeft(s.engine);
  }

  const KILLS: [event: ReaderEvent['kind'], count: number][] = [
    ['slot_created', 1], ['base_batch', 1], ['base_batch', 15], ['relation_done', 1], ['relation_done', 110], ['relation_done', 185],
    ['batch_applied', 1], ['batch_applied', 4], ['slot_advanced', 1], ['slot_advanced', 3], ['completed', 1],
  ];
  test.each(KILLS)('SIGKILL at %s number %i loses nothing and repeats nothing', async (event, count) => {
    const s = await source(SEED + count);
    if (event === 'completed') { await s.load.run(40); writeFileSync(s.finishFile, ''); }
    const killed = (await child(s, [event, String(count)])).ended;
    let done = false;
    void killed.then(() => { done = true; });
    while (!done && event !== 'completed') await s.load.step();
    expect(await killed).toMatchObject({ signal: 'SIGKILL' });
    if (event !== 'completed') await s.load.run(40);
    await finishAndCompare(s);
  });

  test('an import killed again and again at random moments ends equal to the source', async () => {
    const s = await source(SEED + 1000);
    const next = random(SEED + 2000);
    await s.load.seed(400);
    let writing = true;
    const writer = (async () => { while (writing) { await s.load.step(); await Bun.sleep(3); } })();
    const phases: string[] = [];
    try {
      for (let i = 0; i < 25; i++) {
        const { proc, ended } = await child(s);
        // The first runs die while the slot is made or the tables are copied, the later ones anywhere in the change stream.
        await printed(proc.stdout, i < 12 ? 'started' : 'following');
        await Bun.sleep(next() * (i < 12 ? 40 * (i + 1) : 600));
        proc.kill('SIGKILL');
        expect(await ended).toMatchObject({ signal: 'SIGKILL' });
        const db = existsSync(s.bundlePath) ? new Database(s.bundlePath) : null;
        try {
          const phase = (db?.query("SELECT value FROM meta WHERE name = 'phase'").get() as { value: string } | null)?.value ?? 'empty';
          phases.push(`${phase}/${(db?.query('SELECT count(*) AS n FROM ranges WHERE through IS NULL').get() as { n: number } | null)?.n ?? 0}`);
        } catch { phases.push('empty'); } finally { db?.close(); }
      }
    } finally {
      writing = false;
      await writer;
    }
    console.log(`killed at: ${phases.join(' ')}; source transactions: ${JSON.stringify(s.load.counts)}; seed ${SEED}`);
    expect(phases).toContain('open/185');
    expect(phases.filter(p => p !== 'open/185').length).toBeGreaterThan(3);
    await finishAndCompare(s);
  });

  describe('refuses a source it cannot follow', () => {
    async function copied(): Promise<Source & { bundle: ImportBundle; slot: string }> {
      const s = await source();
      const bundle = openBundle(s.bundlePath);
      const reader = await Pg17SourceReader.open(s.url, bundle);
      await reader.copyBase();
      await s.load.run(20);
      await reader.catchUp();
      await reader.close();
      return { ...s, bundle, slot: (await bundle.state())!.plan.slot };
    }

    test('a slot that is gone or that moved past the bundle', async () => {
      const gone = await copied();
      await gone.engine.executeRaw('SELECT pg_drop_replication_slot($1)', [gone.slot]);
      await expect(Pg17SourceReader.open(gone.url, gone.bundle)).rejects.toMatchObject(refusal('slot_lost'));
      await Pg17SourceReader.discard(gone.url, gone.bundle);
      await expectNothingLeft(gone.engine);

      const moved = await copied();
      await moved.load.run(5);
      await moved.engine.executeRaw('SELECT pg_replication_slot_advance($1, pg_current_wal_flush_lsn())', [moved.slot]);
      await expect(Pg17SourceReader.open(moved.url, moved.bundle)).rejects.toMatchObject(refusal('slot_ahead_of_destination'));
    });

    test('a slot that another import moved after its position was checked and before it was read', async () => {
      const s = await copied();
      // A run that stored a batch and died before it moved the slot: the next one moves it first, then reads.
      await s.load.run(5);
      const died = await openReader(s.url, s.bundle, { onEvent: event => { if (event.kind === 'batch_applied') throw new Error('the process ran into trouble'); } });
      await expect(died.catchUp()).rejects.toMatchObject(refusal('interrupted'));
      await s.load.run(5);
      const [{ lsn }] = await s.engine.executeRaw<{ lsn: string }>('SELECT pg_current_wal_flush_lsn()::text AS lsn') as [{ lsn: string }];
      let moved = false;
      const reader = await openReader(s.url, s.bundle, { onEvent: async event => {
        if (event.kind !== 'slot_advanced' || moved) return;
        moved = true;
        await s.engine.executeRaw('SELECT pg_replication_slot_advance($1, $2::text::pg_lsn)', [s.slot, lsn]);
      } });
      await expect(reader.catchUp()).rejects.toMatchObject(refusal('slot_ahead_of_destination'));
      expect(moved).toBe(true);
    });

    test('a database URL it cannot read and a version that is not a number, without repeating either', async () => {
      const s = await source();
      const bundle = openBundle(s.bundlePath);
      for (const [password, port] of [['hush#word', 'x'], ['hush@word:x,y', '1']]) {
        const bad = `postgresql://u:${password}@127.0.0.1:${port}/d`;
        for (const attempt of [() => Pg17SourceReader.open(bad, bundle), () => withPostgresSide(bad, async () => null)]) {
          const error = await attempt().then(() => null, (e: Error) => e);
          expect(error).toMatchObject(refusal('invalid_url'));
          expect(inspect(error, { depth: 9, showHidden: true })).not.toContain('hush');
        }
      }
      await s.engine.executeRaw("UPDATE config SET value = 'private-setting' WHERE key = 'version'");
      const error = await Pg17SourceReader.open(s.url, bundle).then(() => null, (e: Error) => e);
      expect(error).toMatchObject(refusal('schema_version_mismatch'));
      expect(error!.message).not.toContain('private-setting');
      const later = await copied();
      await later.engine.executeRaw("UPDATE config SET value = 'private-setting' WHERE key = 'version'");
      const changed = await Pg17SourceReader.open(later.url, later.bundle).then(() => null, (e: Error) => e);
      expect(changed).toMatchObject(refusal('schema_changed'));
      expect(changed!.message).not.toContain('private-setting');
    });

    test('a database URL, without any part of it in the error, the output or a comparison', async () => {
      const s = await copied();
      const secret = 'hush@/?#,:%', role = `hush_${Date.now()}`;
      await s.engine.executeRaw(`CREATE ROLE ${role} LOGIN SUPERUSER PASSWORD '${secret}'`);
      cleanups.push(() => s.engine.executeRaw(`DROP ROLE ${role}`));
      const good = new URL(s.url), at = good.host;
      [good.username, good.password] = [role, encodeURIComponent(secret)];
      const edited = (edit: (url: URL) => void) => { const url = new URL(s.url); edit(url); return url.toString(); };
      const word = 'hush';
      const unreadable = [
        ...['pw@hush/x', 'pw@hush?x', 'pw@hush#x', '5432,HUSH/x', ',&HUSH?', '5432,HUSH/x@y', 'a@hush,b', 'hush/x', 'hush?x', 'hush#x', 'hush%'].map(password => `postgresql://u:${password}@${at}/d`),
        `postgresql://u:${word}@one.invalid,two.invalid:70000/hush`, 'postgresql://hush:hush', 'hush', '',
        `${s.url}?target_session_attrs=hush`, `${s.url}?sslmode=verify-ca&sslrootcert=/hush/ca.pem`,
      ];
      const refused = [
        `postgresql://hush:${word}@hush.invalid/hush`, `postgresql://hush:${word}@127.0.0.1:1/hush`, `${s.url}?hush=1`,
        edited(url => { url.pathname = '/hush'; }), edited(url => { [url.username, url.password] = ['hush', 'hush']; }),
      ];
      // A process of its own, so that everything it prints counts, an error nobody caught included.
      const script = `
        import { inspect } from 'node:util';
        const at = path => import(${JSON.stringify(join(import.meta.dir, '../src/core/pg-import/'))} + path);
        const [{ Pg17SourceReader: Reader, withPostgresSide }, { ImportBundle }, { bundleSide, canonicalDiff }] = await Promise.all(['pg17-source-reader.ts', 'import-bundle.ts', 'canonical-diff.ts'].map(at));
        const { bad, good, open, fresh } = JSON.parse(process.env.URLS);
        const copy = ImportBundle.open(open), empty = ImportBundle.open(fresh);
        for (const url of bad) for (const run of [() => Reader.open(url, empty), () => Reader.open(url, copy), () => Reader.discard(url, copy), () => withPostgresSide(url, async () => null)]) {
          const error = await run().then(() => null, e => e);
          console.log('CODE', error?.code, error?.cause?.code); console.log(inspect(error, { depth: 9, showHidden: true }), String(error?.stack));
        }
        const reader = await Reader.open(good, copy); await reader.finish(); await reader.close();
        console.log('REPORT', JSON.stringify(await withPostgresSide(good, async side => canonicalDiff(side, await bundleSide(copy)))));
        process.exit(0);`;
      s.bundle.close();
      const child = Bun.spawn([process.execPath, '-e', script], {
        stdout: 'pipe', stderr: 'pipe',
        env: { ...process.env, PGHOST: 'hush.invalid', URLS: JSON.stringify({ bad: [...unreadable, ...refused], good: good.toString(), open: s.bundlePath, fresh: join(home, `${role}.sqlite`) }) },
      });
      const [out, err, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      expect({ exit, shown: `${out}${err}`.split('\n').filter(line => /hush/i.test(line)) }).toEqual({ exit: 0, shown: [] });
      const codes = out.split('\n').filter(line => line.startsWith('CODE')).map(line => line.split(' ').slice(1));
      expect(codes).toHaveLength(4 * (unreadable.length + refused.length));
      expect(codes.slice(0, 4 * unreadable.length).every(([code]) => code === 'invalid_url')).toBe(true);
      expect(codes.slice(4 * unreadable.length).map(([code, cause]) => (cause === 'undefined' ? code : cause)))
        .toEqual(['ENOTFOUND', 'ECONNREFUSED', '42704', '3D000', '28000'].flatMap(code => Array(4).fill(code)));
      expect(out).toContain('REPORT {"verdict":"incomplete"');
    });

    test('a publication that lost a table, a kind of change or rows, also when it was put back', async () => {
      const s = await copied();
      const reader = await openReader(s.url, s.bundle);
      await s.engine.executeRaw(`ALTER PUBLICATION ${s.slot} SET (publish = 'insert')`);
      await s.load.sql.unsafe("UPDATE pages SET title = 'not in the stream' WHERE id = (SELECT min(id) FROM pages)");
      await s.engine.executeRaw(`ALTER PUBLICATION ${s.slot} SET (publish = 'insert, update, delete, truncate')`);
      await expect(reader.finish()).rejects.toMatchObject(refusal('slot_lost'));
      expect((await s.bundle.state())!.phase).toBe('open');
      await expect(Pg17SourceReader.open(s.url, s.bundle)).rejects.toMatchObject(refusal('slot_lost'));

      for (const alter of ['DROP TABLE tags', 'SET TABLE tags WHERE (id > 5)', 'ADD TABLES IN SCHEMA public']) {
        const other = await copied();
        await other.engine.executeRaw(`ALTER PUBLICATION ${other.slot} ${alter}`);
        await expect(Pg17SourceReader.open(other.url, other.bundle)).rejects.toMatchObject(refusal('slot_lost'));
      }
    });

    test('a table this build does not know, at the start, later and in a comparison', async () => {
      const s = await source();
      const bundle = openBundle(s.bundlePath);
      for (const create of ['CREATE TABLE from_elsewhere (id INTEGER PRIMARY KEY)', 'CREATE TABLE from_elsewhere (id INTEGER PRIMARY KEY) PARTITION BY RANGE (id)']) {
        await s.engine.executeRaw(create);
        await expect(Pg17SourceReader.open(s.url, bundle)).rejects.toMatchObject({ ...refusal('tables_unknown'), message: expect.stringContaining('from_elsewhere') });
        await expectNothingLeft(s.engine);
        await s.engine.executeRaw('DROP TABLE from_elsewhere');
      }
      const later = await copied();
      const reader = await openReader(later.url, later.bundle);
      await later.engine.executeRaw('CREATE TABLE from_elsewhere (id INTEGER PRIMARY KEY)');
      await expect(reader.finish()).rejects.toMatchObject(refusal('tables_unknown'));
      await expect(withPostgresSide(later.url, async side => side.relations.length)).rejects.toMatchObject(refusal('tables_unknown'));
      await later.engine.executeRaw('DROP TABLE from_elsewhere');
      await reader.finish();
      expect(summary(await compare(later.url, later.bundle))).toEqual(SAME);
    });

    test('a copied table with a child table, whose rows would count as its own', async () => {
      const s = await source();
      await s.engine.executeRaw('CREATE SCHEMA elsewhere');
      await s.engine.executeRaw('CREATE TABLE elsewhere.more_config () INHERITS (public.config)');
      await expect(Pg17SourceReader.open(s.url, openBundle(s.bundlePath))).rejects.toMatchObject({ ...refusal('table_not_replicable'), message: expect.stringContaining('config shares its rows with elsewhere.more_config') });
      await expectNothingLeft(s.engine);
    });

    test('a copied table whose definition was written again, and says what to do', async () => {
      for (const again of ['VACUUM FULL', 'ALTER']) {
        const s = await copied();
        // VACUUM FULL writes the columns again only where one was added with a default after the table was made.
        const [grown] = await s.engine.executeRaw<{ name: string }>(`SELECT attrelid::regclass::text AS name FROM pg_attribute
          WHERE atthasmissing AND attrelid::regclass::text = ANY($1::text[]) ORDER BY 1 LIMIT 1`, [(await s.bundle.state())!.plan.relations.map(r => r.relation)]);
        await s.engine.executeRaw(again === 'ALTER' ? 'ALTER TABLE tags ALTER COLUMN tag SET STATISTICS 200' : `VACUUM FULL ${grown!.name}`);
        await expect(Pg17SourceReader.open(s.url, s.bundle)).rejects.toMatchObject({ ...refusal('schema_changed'), message: expect.stringContaining('discard this import, start a new one') });
      }
    });

    test('a column added, resized or rewritten during the import, with or without later writes', async () => {
      const added = await copied();
      const running = await openReader(added.url, added.bundle);
      await added.engine.executeRaw("ALTER TABLE tags ADD COLUMN extra TEXT DEFAULT 'x'");
      await expect(running.finish()).rejects.toMatchObject(refusal('schema_changed'));
      await added.load.run(10);
      await added.load.seed(1);
      await expect(running.catchUp()).rejects.toMatchObject(refusal('schema_changed'));
      await expect(Pg17SourceReader.open(added.url, added.bundle)).rejects.toMatchObject(refusal('schema_changed'));
      expect((await added.bundle.state())!.phase).toBe('open');

      for (const rewrite of ['ALTER COLUMN embedding TYPE vector(1024) USING NULL::vector(1024)', 'DROP COLUMN embedding, ADD COLUMN embedding vector(1024)']) {
        const same = await copied();
        await same.engine.executeRaw(`ALTER TABLE takes ${rewrite}`);
        await expect(Pg17SourceReader.open(same.url, same.bundle)).rejects.toMatchObject(refusal('schema_changed'));
      }

      const resized = await copied();
      await resized.engine.executeRaw('ALTER TABLE takes ALTER COLUMN embedding TYPE vector(3) USING NULL::vector(3)');
      await expect(Pg17SourceReader.open(resized.url, resized.bundle)).rejects.toMatchObject(refusal('schema_changed'));
    });

    test('another database, and a bundle another process has open', async () => {
      const [a, b] = [await copied(), await source()];
      await expect(Pg17SourceReader.open(b.url, a.bundle)).rejects.toMatchObject(refusal('different_source'));
      await expect(Pg17SourceReader.discard(b.url, a.bundle)).rejects.toMatchObject(refusal('different_source'));
      const second = Bun.spawnSync([process.execPath, CHILD, a.bundlePath, a.finishFile], { env: { ...process.env, GBRAIN_TEST_PG17_URL: a.url } });
      expect({ failed: second.exitCode !== 0, reason: second.stderr.toString().includes('bundle_in_use') }).toEqual({ failed: true, reason: true });
    });

    test('a table without a key, a missing table and another schema version', async () => {
      const s = await source();
      await s.engine.executeRaw('ALTER TABLE tags REPLICA IDENTITY NOTHING');
      await expect(Pg17SourceReader.open(s.url, openBundle(`${s.bundlePath}-1`))).rejects.toMatchObject(refusal('table_not_replicable'));
      await s.engine.executeRaw('ALTER TABLE tags REPLICA IDENTITY DEFAULT');
      await s.engine.executeRaw('ALTER TABLE raw_data RENAME TO raw_data_moved');
      await expect(Pg17SourceReader.open(s.url, openBundle(`${s.bundlePath}-2`))).rejects.toMatchObject(refusal('tables_missing'));
      await s.engine.executeRaw('ALTER TABLE raw_data_moved RENAME TO raw_data');
      await s.engine.executeRaw("UPDATE config SET value = '1' WHERE key = 'version'");
      await expect(Pg17SourceReader.open(s.url, openBundle(`${s.bundlePath}-3`))).rejects.toMatchObject(refusal('schema_version_mismatch'));
      await expectNothingLeft(s.engine);
    });

    test('a finish while a writer is still running, a transaction that never ends, and a finish that cannot seal', async () => {
      const s = await copied();
      let late = 0;
      const reader = await openReader(s.url, s.bundle, { openTransactionTimeoutMs: 1000, onEvent: async event => {
        if (event.kind === 'slot_advanced' && late++ === 0) await s.load.seed(1);
      } });
      await expect(reader.finish()).rejects.toMatchObject(refusal('source_not_quiet'));
      await s.load.sql.begin(async tx => {
        await s.load.insertPage(tx);
        await expect(reader.finish()).rejects.toMatchObject(refusal('transactions_still_open'));
      });
      const seal = s.bundle.seal.bind(s.bundle);
      s.bundle.seal = async () => { throw new Error('the disk is full'); };
      await expect(reader.finish()).rejects.toMatchObject(refusal('interrupted'));
      await expectNothingLeft(s.engine);
      await expect(compare(s.url, s.bundle)).rejects.toThrow('not complete');
      s.bundle.seal = seal;
      await reader.finish();
      expect(summary(await compare(s.url, s.bundle))).toEqual(SAME);
    });
  });

  test('a database URL that names more than one host is used', async () => {
    const { url, engine, bundlePath } = await source();
    const { host } = new URL(url);
    const reader = await openReader(url.replace(host, `${host},${host}`), openBundle(bundlePath));
    await reader.copyBase();
    await reader.finish();
    await expectNothingLeft(engine);
  });

  describe('a role without superuser rights', () => {
    /** Creates a login role on a fresh source. `owner` owns every table and free sequence of the schema. */
    async function withRole(attributes: string, grants: (role: string, database: string) => string[], owner?: 'self' | 'group') {
      const s = await source();
      const [role, database] = [`import_test_${crypto.randomUUID().slice(0, 8)}`, new URL(s.url).pathname.slice(1)];
      const admin = postgres(s.url, { max: 1, prepare: false, onnotice: () => {} });
      const roles = owner === 'group' ? [role, `${role}_owner`] : [role];
      // Runs after the database is dropped, because cleanups run in reverse order.
      cleanups.unshift(async () => {
        const server = postgres(SERVER!, { max: 1, prepare: false });
        for (const name of roles) await server.unsafe(`DROP ROLE ${name}`);
        await server.end();
      });
      cleanups.push(() => admin.end());
      await admin.unsafe(`CREATE ROLE ${role} LOGIN PASSWORD 'synthetic' NOSUPERUSER ${attributes}`);
      if (owner === 'group') await admin.unsafe(`CREATE ROLE ${role}_owner NOLOGIN; GRANT ${role}_owner TO ${role}`);
      if (owner) await admin.unsafe(`DO $$ DECLARE r record; BEGIN
        GRANT CREATE ON SCHEMA public TO ${roles.at(-1)};
        FOR r IN SELECT c.relname, c.relkind FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND (c.relkind = 'r' OR (c.relkind = 'S' AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype IN ('a', 'i')))) LOOP
          EXECUTE format('ALTER %s public.%I OWNER TO ${roles.at(-1)}', CASE WHEN r.relkind = 'S' THEN 'SEQUENCE' ELSE 'TABLE' END, r.relname);
        END LOOP;
        REVOKE CREATE ON SCHEMA public FROM ${roles.at(-1)}; END $$`);
      for (const grant of grants(role, database)) await admin.unsafe(grant);
      const url = new URL(s.url);
      [url.username, url.password] = [role, 'synthetic'];
      return { ...s, admin, role, database, roleUrl: url.toString() };
    }
    const create = (role: string, database: string) => [`GRANT CREATE ON DATABASE ${database} TO ${role}`];
    const read = (role: string) => [`GRANT USAGE ON SCHEMA public TO ${role}`, `GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${role}`, `GRANT SELECT ON ALL SEQUENCES IN SCHEMA public TO ${role}`];

    test.each(['self', 'group'] as const)('that owns the tables (%s), with REPLICATION and CREATE, imports everything', async owner => {
      const s = await withRole('REPLICATION', create, owner);
      const bundle = openBundle(s.bundlePath);
      const reader = await openReader(s.roleUrl, bundle);
      expect((await s.admin.unsafe('SELECT rolsuper OR rolbypassrls AS powerful FROM pg_roles WHERE rolname = $1', [s.role]))[0]!.powerful).toBe(false);
      await reader.copyBase();
      await s.load.run(40);
      await reader.finish();
      const report = await compare(s.url, bundle);
      expect({ ...summary(report), enough: report.rows > 200 }).toEqual({ ...SAME, enough: true });
      await expectNothingLeft(s.engine);
    });

    const REFUSED: [name: string, attributes: string, grants: (role: string, database: string) => string[], owner: 'self' | undefined, missing: string[]][] = [
      ['only SELECT', '', read, undefined, ['REPLICATION attribute', 'CREATE on the database', 'ownership of the copied tables', 'row-level security']],
      ['SELECT, REPLICATION and CREATE', 'REPLICATION', (r, d) => [...read(r), ...create(r, d)], undefined, ['ownership of the copied tables', 'row-level security']],
      ['BYPASSRLS but no ownership', 'REPLICATION BYPASSRLS', (r, d) => [...read(r), ...create(r, d)], undefined, ['ownership of the copied tables']],
      ['ownership but no REPLICATION', '', create, 'self', ['REPLICATION attribute']],
      ['ownership but no CREATE', 'REPLICATION', () => [], 'self', ['CREATE on the database']],
      ['a policy forced on the owner', 'REPLICATION', (r, d) => [...create(r, d), 'ALTER TABLE pages FORCE ROW LEVEL SECURITY'], 'self', ['row-level security, as the owner of a table without FORCE ROW LEVEL SECURITY or with BYPASSRLS: pages']],
      ['one sequence it may not read', 'REPLICATION', (r, d) => [...create(r, d), `REVOKE SELECT ON SEQUENCE pages_id_seq FROM ${r}`], 'self', ['SELECT on pages_id_seq']],
      ['one table it may not read', 'REPLICATION', (r, d) => [...create(r, d), `REVOKE SELECT ON page_versions FROM ${r}`], 'self', ['SELECT on page_versions']],
    ];
    test.each(REFUSED)('is refused with %s, and the error names what is missing', async (_name, attributes, grants, owner, missing) => {
      const s = await withRole(attributes, grants, owner);
      const bundle = openBundle(s.bundlePath);
      const error = await Pg17SourceReader.open(s.roleUrl, bundle).then(() => null, (e: ImportError) => e);
      expect(error).toMatchObject(refusal('missing_rights'));
      const named = error!.message.split('\n').filter(line => line.startsWith('  - '));
      expect({ named: named.length, each: missing.filter(m => !named.some(line => line.includes(m))) }).toEqual({ named: missing.length, each: [] });
      expect(await bundle.state()).toBeNull();
      await expectNothingLeft(s.engine);
    });

    test('hears no private key in the error of a resumed copy that cannot read on', async () => {
      const { roleUrl, admin, bundlePath } = await withRole('REPLICATION', create, 'self');
      await admin.unsafe(`INSERT INTO oauth_clients (client_id, client_name) VALUES ('!private-key', 'x')`);
      const bundle = openBundle(bundlePath);
      const stopped = await openReader(roleUrl, bundle, { batchRows: 1, onEvent: event => { if (event.kind === 'base_batch' && event.relation === 'oauth_clients') throw new Error('the process ran into trouble'); } });
      await expect(stopped.copyBase()).rejects.toMatchObject(refusal('interrupted'));
      expect([...bundle.rows('oauth_clients')].map(r => r.key)).toEqual([['!private-key']]);
      const reader = await openReader(roleUrl, bundle);
      await admin.unsafe('ALTER TABLE oauth_clients ENABLE ROW LEVEL SECURITY; ALTER TABLE oauth_clients FORCE ROW LEVEL SECURITY');
      const error = await reader.copyBase().then(() => null, (e: Error) => e);
      expect(error).toMatchObject({ ...refusal('interrupted'), cause: { code: '42501' } });
      expect(inspect(error, { depth: 9, showHidden: true })).not.toContain('private-key');
    });

    test('cannot take over an import another role started, and hears it before anything is read', async () => {
      const s = await withRole('REPLICATION BYPASSRLS', read);
      const bundle = openBundle(s.bundlePath);
      await (await Pg17SourceReader.open(s.url, bundle)).close();
      await expect(Pg17SourceReader.open(s.roleUrl, bundle)).rejects.toThrow('owns publication');
      expect((await bundle.state())!.progress.size).toBe(0);
    });
  });

  describe('what a failure leaves on the source', () => {
    test('nothing, when the start fails before, at or after the slot', async () => {
      const s = await source();
      const open = (options: ReaderOptions) => Pg17SourceReader.open(s.url, bundle, options);
      const bundle = openBundle(s.bundlePath);
      await s.load.sql.begin(async tx => {
        await s.load.insertPage(tx);
        await expect(open({ openTransactionTimeoutMs: 800 })).rejects.toMatchObject(refusal('transactions_still_open'));
      });
      await expectNothingLeft(s.engine);
      const failed = await open({ onEvent: () => { throw new Error('the process ran into trouble'); } }).then(() => null, (e: Error) => e);
      expect(failed!.message).toBe('the process ran into trouble');
      await expectNothingLeft(s.engine);
      // The same bundle starts again once the reason is gone.
      const reader = await openReader(s.url, bundle);
      await reader.copyBase();
      await reader.finish();
      expect(summary(await compare(s.url, bundle))).toEqual(SAME);
    });

    async function expectNamedAndRemovable(s: Source, error: ImportError | null): Promise<void> {
      const [slot] = await s.engine.executeRaw<{ name: string }>('SELECT slot_name AS name FROM pg_replication_slots WHERE database = current_database()');
      expect(slot).toBeDefined();
      expect(error).toBeInstanceOf(ImportError);
      expect(error!.remains).toMatchObject({ slot: slot!.name, publication: slot!.name, verified: true });
      for (const statement of error!.remains!.remove) {
        expect(error!.message).toContain(statement);
        await s.engine.executeRaw(statement);
      }
      await expectNothingLeft(s.engine);
    }

    test('a named slot and publication with the statements that remove them, when a failed start cannot clean up', async () => {
      const s = await source();
      const role = `import_test_${crypto.randomUUID().slice(0, 8)}`;
      const admin = postgres(SERVER!, { max: 1, prepare: false });
      try {
        await admin.unsafe(`CREATE ROLE ${role} LOGIN SUPERUSER PASSWORD 'synthetic'`);
        const url = new URL(s.url);
        [url.username, url.password] = [role, 'synthetic'];
        const error = await Pg17SourceReader.open(url.toString(), openBundle(s.bundlePath), { onEvent: async () => {
          await admin.unsafe(`ALTER ROLE ${role} NOSUPERUSER NOREPLICATION`);
          throw new Error('the process ran into trouble');
        } }).then(() => null, (e: ImportError) => e);
        expect(error!.message).toContain('the process ran into trouble');
        expect(error!.message).toContain('Removing what the start created failed');
        await expectNamedAndRemovable(s, error);
      } finally {
        await admin.unsafe(`DROP ROLE ${role}`);
        await admin.end();
      }
    });

    test.each(['may', 'may not'])('the same names and statements, when a killed start is resumed by a role that lost its rights and %s ask which server this is', async asks => {
      const s = await source();
      expect(await (await child(s, ['slot_created', '1'])).ended).toMatchObject({ signal: 'SIGKILL' });
      const bundle = openBundle(s.bundlePath);
      expect((await bundle.state())!.phase).toBe('starting');
      const role = `import_test_${crypto.randomUUID().slice(0, 8)}`;
      const admin = postgres(SERVER!, { max: 1, prepare: false });
      try {
        await admin.unsafe(`CREATE ROLE ${role} LOGIN PASSWORD 'synthetic' NOREPLICATION IN ROLE pg_read_all_data`);
        const url = new URL(s.url);
        [url.username, url.password] = [role, 'synthetic'];
        await s.engine.executeRaw(asks === 'may' ? `GRANT EXECUTE ON FUNCTION pg_control_system() TO ${role}` : 'REVOKE EXECUTE ON FUNCTION pg_control_system() FROM PUBLIC');
        const error = await Pg17SourceReader.open(url.toString(), bundle).then(() => null, (e: ImportError) => e);
        expect(error).toMatchObject(refusal(asks === 'may' ? 'missing_rights' : 'interrupted'));
        await expectNamedAndRemovable(s, error);
      } finally {
        await s.engine.executeRaw(`DROP OWNED BY ${role}`);
        await admin.unsafe(`DROP ROLE ${role}`);
        await admin.end();
      }
    });

    test('nothing, when an import that was cut short after its last row is opened again', async () => {
      const s = await source();
      const bundle = openBundle(s.bundlePath);
      const cut = await openReader(s.url, bundle, { onEvent: event => { if (event.kind === 'completed') throw new Error('the process ran into trouble'); } });
      await cut.copyBase();
      await expect(cut.finish()).rejects.toMatchObject(refusal('interrupted'));
      expect({ phase: (await bundle.state())!.phase, sealed: bundle.sealed }).toEqual({ phase: 'complete', sealed: false });
      await openReader(s.url, bundle);
      await expectNothingLeft(s.engine);
      expect(summary(await compare(s.url, bundle))).toEqual(SAME);
    });

    test('the slot of another import that goes on from a copy of a bundle, when the finished one is opened or discarded', async () => {
      const s = await source();
      expect(await (await child(s, ['slot_created', '1'])).ended).toMatchObject({ signal: 'SIGKILL' });
      const copy = `${s.bundlePath}-copy`;
      copyFileSync(s.bundlePath, copy);
      const finished = openBundle(s.bundlePath);
      const first = await openReader(s.url, finished);
      await first.copyBase();
      await first.finish();
      const other = await openReader(s.url, openBundle(copy));
      await other.copyBase();
      await openReader(s.url, finished);
      await Pg17SourceReader.discard(s.url, finished);
      await s.load.run(5);
      await other.finish();
      await expectNothingLeft(s.engine);
    });

    test('the same names and statements, when a later step is refused', async () => {
      const s = await source();
      const bundle = openBundle(s.bundlePath);
      const reader = await openReader(s.url, bundle);
      await reader.copyBase();
      await s.engine.executeRaw('ALTER TABLE tags ADD COLUMN extra TEXT');
      const error = await reader.finish().then(() => null, (e: ImportError) => e);
      expect(error).toMatchObject(refusal('schema_changed'));
      await expectNamedAndRemovable(s, error);
      const gone = await Pg17SourceReader.open(s.url, bundle).then(() => null, (e: ImportError) => e);
      expect({ code: gone!.code, remains: gone!.remains }).toEqual({ code: 'slot_lost', remains: undefined });
    });
  });

  test('text arrives whole through a connection that asks for another encoding', async () => {
    const { url, engine, bundlePath } = await source();
    await engine.executeRaw("INSERT INTO config (key, value) VALUES ('clé', 'café \\ 茶')");
    const other = new URL(url);
    other.searchParams.set('client_encoding', 'LATIN1');
    other.searchParams.set('standard_conforming_strings', 'off');
    const bundle = openBundle(bundlePath);
    const reader = await openReader(other.toString(), bundle);
    await reader.copyBase();
    await engine.executeRaw("UPDATE config SET value = value || ' ü' WHERE key = 'clé'");
    await reader.finish();
    expect([...bundle.rows('config')].find(r => r.key[0] === 'clé')!.values).toContain('café \\ 茶 ü');
    expect(summary(await compare(url, bundle))).toEqual(SAME);
    expect(summary(await compare(other.toString(), bundle))).toEqual(SAME);
  });

  test('a comparison holds off a TRUNCATE that would empty a table under its snapshot', async () => {
    const { url, load, bundlePath } = await source();
    const bundle = openBundle(bundlePath);
    const reader = await openReader(url, bundle);
    await reader.copyBase();
    await reader.finish();
    await load.sql`INSERT INTO context_volunteer_events(session_id, source_id, slug, match_arm, confidence, rationale) VALUES ('late', 'default', 'x', 'alias', 0.5, 'late')`;
    const actual = await bundleSide(bundle);
    const report = await withPostgresSide(url, async side => {
      await expect(load.sql.begin(async tx => { await tx`SET LOCAL lock_timeout = '300ms'`; await tx`TRUNCATE context_volunteer_events`; })).rejects.toMatchObject({ code: '55P03' });
      return canonicalDiff(side, actual);
    });
    expect(report.first).toMatchObject({ relation: 'context_volunteer_events', kind: 'missing_row' });
  });

  test('a comparison of a table with many vectors keeps their text out of the sort on the source', async () => {
    const { url, engine, load, bundlePath } = await source();
    await load.sql.unsafe(`INSERT INTO content_chunks(page_id, chunk_index, chunk_text, chunk_source, embedding)
      SELECT (SELECT min(id) FROM pages WHERE slug LIKE 'load/%'), n, 'Chunk ' || n, 'compiled_truth', $1::text::vector FROM generate_series(1000, 3999) n`, [vectorText(1024, 1)]);
    const bundle = openBundle(bundlePath);
    const reader = await openReader(url, bundle);
    await reader.copyBase();
    await reader.finish();
    // Room for the 500 rows one FETCH returns, but not for the text of all 3,000 vectors.
    expect(3000 * vectorText(1024, 1).length).toBeGreaterThan(20_000_000);
    const [{ database }] = await engine.executeRaw<{ database: string }>('SELECT current_database() AS database') as [{ database: string }];
    await engine.executeRaw(`ALTER DATABASE ${database} SET work_mem = '64kB'`);
    await engine.executeRaw(`ALTER DATABASE ${database} SET temp_file_limit = '10MB'`);
    expect(summary(await compare(url, bundle))).toEqual(SAME);
  });

  test('data the import leaves out is named in the bundle and keeps a comparison from saying the same', async () => {
    const { url, engine, bundlePath } = await source();
    const bundle = openBundle(bundlePath);
    const reader = await openReader(url, bundle);
    await reader.copyBase();
    for (const create of [
      'CREATE SCHEMA elsewhere', 'CREATE TABLE elsewhere.notes (id SERIAL PRIMARY KEY)', 'CREATE SEQUENCE loose_seq',
      'CREATE MATERIALIZED VIEW page_titles AS SELECT id, title FROM pages', 'CREATE VIEW plain_view AS SELECT id FROM pages',
    ]) await engine.executeRaw(create);
    await engine.executeRaw("SELECT lo_from_bytea(0, 'x')");
    await reader.finish();
    const unsupported = [['large objects', 1], ['materialized view public.page_titles', null], ['sequence public.loose_seq', null], ['table elsewhere.notes', null]];
    const report = await compare(url, bundle);
    expect(summary(report)).toEqual(SAME);
    for (const { leftOut } of [bundle.end()!, report]) expect(leftOut.filter(l => l.state === 'unsupported').map(l => [l.name, l.rows])).toEqual(unsupported);
  });

  test('every table is reported as copied, empty or excluded, and an excluded one with its rows and the reason', async () => {
    const { url, engine, bundlePath } = await source();
    await engine.executeRaw("INSERT INTO page_facts_reconcile (page_id, outcome) SELECT id, 'complete' FROM pages ORDER BY id LIMIT 2");
    const bundle = openBundle(bundlePath);
    const reader = await openReader(url, bundle);
    await reader.copyBase();
    await reader.finish();
    const report = await compare(url, bundle);
    expect(summary(report)).toEqual(SAME);
    const live = async (table: string, where = 'true') => Number((await engine.executeRaw<{ n: string }>(`SELECT count(*)::text AS n FROM "${table}" WHERE ${where}`))[0]!.n);
    // Of `config`, the version and the state of the running engine stay behind.
    const [engineRows, all] = [report.leftOut.filter(l => l.name.startsWith('config ')), await live('config')];
    expect(engineRows).toEqual([{ name: 'config (rows of the running engine)', state: 'excluded', reason: EXCLUDED_BECAUSE.retired, rows: all - report.relations.find(r => r.relation === 'config')!.rows }]);
    expect(engineRows[0]!.rows).toBe(await live('config', "key IN ('engine', 'version', 'graduation.deferred_indexes', 'schema.replay_fingerprint') OR key LIKE 'search.chunk\\_fts%' OR key LIKE 'search.vector\\_halfvec%'"));
    const tables = IMPORT_MANIFEST.filter(e => e.engines.postgres);
    const states = new Map<string, { state: string; rows: number | null }>([...report.relations.map(r => [r.relation, r] as const), ...report.leftOut.filter(l => !engineRows.includes(l)).map(l => [l.name, l] as const)]);
    expect([...states.keys()].sort()).toEqual(tables.map(e => e.table));
    for (const { table, copied } of tables) {
      const { state, rows } = states.get(table)!;
      const n = await live(table) - (table === 'config' ? engineRows[0]!.rows! : 0);
      expect({ table, state, rows }).toEqual({ table, state: !copied ? 'excluded' : n ? 'copied' : 'empty', rows: n });
    }
    expect(bundle.end()!.leftOut).toHaveLength(28);
    const byName = (l: { name: string }, m: { name: string }) => (l.name < m.name ? -1 : 1);
    expect([...bundle.end()!.leftOut].sort(byName)).toEqual(report.leftOut);
    for (const { reason } of report.leftOut) expect(reason).toMatch(/^(derived rows|locks, leases)/);
    expect(bundle.end()!.leftOut.find(l => l.name === 'page_facts_reconcile')).toMatchObject({ rows: 2 });
    expect(['page_projection_jobs', 'chunk_fts'].map(t => report.leftOut.find(l => l.name === t)!.reason)).toEqual(Array(2).fill(EXCLUDED_BECAUSE.rebuildable));
  });

  test('the diff names each fault put into a finished import', async () => {
    const { url, load, bundlePath } = await source();
    await load.sql.unsafe("UPDATE pages SET frontmatter = frontmatter || '{\"readable_by\": [\"alice@example.com\"]}' WHERE slug LIKE 'load/%' AND id % 7 = 0");
    const bundle = openBundle(bundlePath);
    const reader = await openReader(url, bundle);
    await reader.copyBase();
    const [victim] = await load.sql<{ id: number }[]>`SELECT id FROM pages WHERE slug LIKE 'load/%' ORDER BY id LIMIT 1`;
    const deletedRow = [...bundle.rows('pages')].find(r => r.key[0] === String(victim!.id))!;
    await load.sql`DELETE FROM pages WHERE id = ${victim!.id}`;
    await reader.finish();
    const { relations } = (await bundle.state())!.plan;
    const columnAt = (relation: string, column: string) => relations.find(r => r.relation === relation)!.columns.findIndex(c => c.name === column);
    const pages = [...bundle.rows('pages')];
    bundle.close();

    const report = async (name: string, edit: (db: Database, id: (relation: string) => number) => void, against: 'source' | 'bundle' = 'source') => {
      const path = `${bundlePath}-${name}`;
      copyFileSync(bundlePath, path);
      const db = new Database(path);
      edit(db, relation => (db.query('SELECT id FROM relations WHERE relation = ?').get(relation) as { id: number }).id);
      db.close();
      const actual = await bundleSide(openBundle(path));
      if (against === 'source') return withPostgresSide(url, side => canonicalDiff(side, actual));
      const original = openBundle(bundlePath);
      try { return await canonicalDiff(await bundleSide(original), actual); } finally { original.close(); }
    };
    const setValue = (db: Database, id: number, key: string, at: number, value: string | null) => {
      const row = JSON.parse((db.query('SELECT row FROM rows WHERE relation = ? AND key = ?').get(id, Buffer.from(key)) as { row: string }).row) as (string | null)[];
      row[at] = value;
      expect(db.query('UPDATE rows SET row = ? WHERE relation = ? AND key = ?').run(JSON.stringify(row), id, Buffer.from(key)).changes).toBe(1);
    };

    const clean = await report('clean', () => {});
    expect(summary(clean)).toEqual(SAME);
    expect(clean.rows).toBeGreaterThan(200);

    const target = pages[5]!.key[0]!;
    expect((await report('missing', (db, id) => { db.query('DELETE FROM rows WHERE relation = ? AND key = ?').run(id('pages'), Buffer.from(target)); })).first)
      .toEqual({ relation: 'pages', kind: 'missing_row', key: target, access: false });
    expect((await report('field', (db, id) => setValue(db, id('pages'), target, columnAt('pages', 'title'), 'Another title'))).first)
      .toMatchObject({ relation: 'pages', kind: 'changed_field', key: target, column: 'title', access: false });
    const back = (db: Database, id: (relation: string) => number) => { db.query('INSERT INTO rows VALUES (?, ?, ?)').run(id('pages'), deletedRow.keyBytes, JSON.stringify(deletedRow.values)); };
    expect((await report('resurrected', back, 'bundle')).first).toEqual({ relation: 'pages', kind: 'resurrected_row', key: deletedRow.key[0], access: false });
    expect((await report('resurrected-live', back)).first).toEqual({ relation: 'pages', kind: 'extra_row', key: deletedRow.key[0], access: false });
    const readersAt = columnAt('pages', 'page_readers');
    const restricted = pages.find(p => p.values[readersAt] !== null)!;
    expect((await report('access', (db, id) => setValue(db, id('pages'), restricted.key[0]!, readersAt, null))).first)
      .toMatchObject({ relation: 'pages', kind: 'changed_field', key: restricted.key[0], column: 'page_readers', access: true, actual: 'null' });
    const softDeleted = pages.find(p => p.values[columnAt('pages', 'deleted_at')] !== null)!;
    expect((await report('undeleted', (db, id) => setValue(db, id('pages'), softDeleted.key[0]!, columnAt('pages', 'deleted_at'), null))).first)
      .toMatchObject({ relation: 'pages', kind: 'resurrected_row', key: softDeleted.key[0], column: 'deleted_at' });
    expect((await report('dimension', (db, id) => {
      const { key } = db.query('SELECT key FROM rows WHERE relation = ? ORDER BY key LIMIT 1 OFFSET 8').get(id('content_chunks')) as { key: Uint8Array };
      setValue(db, id('content_chunks'), Buffer.from(key).toString(), columnAt('content_chunks', 'embedding'), vectorText(1023, 1));
    })).first).toMatchObject({ relation: 'content_chunks', kind: 'dimension_mismatch', column: 'embedding', expected: '1024 dimensions', actual: '1023 dimensions' });
    expect((await report('declared', (db, id) => {
      const { columns } = db.query('SELECT columns FROM relations WHERE id = ?').get(id('content_chunks')) as { columns: string };
      db.query('UPDATE relations SET columns = ? WHERE id = ?').run(columns.replace('"vector(1024)"', '"vector(2560)"'), id('content_chunks'));
    })).first).toMatchObject({ relation: 'content_chunks', kind: 'dimension_mismatch', expected: 'vector(1024)', actual: 'vector(2560)' });
  });
});
