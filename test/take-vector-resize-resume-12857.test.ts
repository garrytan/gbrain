/**
 * #12857: the take-vector resize of migrations v142 and v144 survives being interrupted at any point.
 *
 * Protects: a run stopped before any statement of the resize leaves the old column, index and vectors whole, and the
 * next run finishes with the same takes, width and index an uninterrupted run gives. A brain an older release already
 * left between the column drop and its creation, or between the creation and its index, completes on the next schema
 * run, and a pass over a finished resize rewrites nothing and waits for no other session's writes.
 * Fails when: the resize commits its statements one by one, or its retry reads the column the interrupted run dropped.
 * Seams: an engine proxy that throws before the k-th resize statement. PGLite always, Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { LATEST_VERSION, MIGRATIONS, runMigrations } from '../src/core/migrate.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const INDEX = 'idx_takes_embedding_hnsw';
const INDEX_SQL = `CREATE INDEX ${INDEX} ON takes USING hnsw (embedding vector_cosine_ops) WHERE active AND embedding IS NOT NULL`;
const RESIZE_WRITE = /^\s*(?:UPDATE takes|ALTER TABLE takes|DROP INDEX|CREATE INDEX)/i;
const SLUG = 'people/alice-example';

/** `engine` that throws in place of the `at`-th resize statement (1-based), inside or outside a transaction. */
function interrupted(engine: BrainEngine, at: number): { engine: BrainEngine; fired: () => boolean } {
  let seen = 0, fired = false;
  const wrap = (target: BrainEngine): BrainEngine => new Proxy(target, {
    get(inner, key) {
      if (key === 'executeRaw') return async (sql: string, params?: unknown[]) => {
        if (RESIZE_WRITE.test(sql) && ++seen === at) { fired = true; throw new Error('interrupted'); }
        return inner.executeRaw(sql, params);
      };
      if (key === 'transaction') return (fn: (tx: BrainEngine) => Promise<unknown>) => inner.transaction(tx => fn(wrap(tx)));
      const value = Reflect.get(inner, key, inner);
      return typeof value === 'function' ? value.bind(inner) : value;
    },
  });
  return { engine: wrap(engine), fired: () => fired };
}

for (const backend of testBackends()) describe(`${backend}: interrupted take-vector resize`, () => {
  let engine: BrainEngine, close: () => Promise<void>;
  let pageId: number;

  const column = async () => (await engine.executeRaw<{ attnum: number; type: string }>(
    `SELECT attnum::int AS attnum, format_type(atttypid, atttypmod) AS type FROM pg_attribute
      WHERE attrelid = 'public.takes'::regclass AND attname = 'embedding' AND NOT attisdropped`))[0] ?? null;
  const index = async () => (await engine.executeRaw<{ oid: number; def: string }>(
    `SELECT indexrelid::int AS oid, pg_get_indexdef(indexrelid) AS def FROM pg_index WHERE indexrelid = to_regclass($1)`, [INDEX]))[0] ?? null;
  const rows = () => engine.executeRaw<Record<string, unknown>>(
    `SELECT id::int AS id, row_num, claim, kind, holder, weight::text AS weight, since_date, source, active, resolved_quality, created_at::text AS created_at,
            embedded_at IS NOT NULL AS stamped FROM takes WHERE page_id = $1 ORDER BY row_num`, [pageId]);
  const vectors = async () => Number((await engine.executeRaw<{ n: number }>('SELECT count(embedding)::int AS n FROM takes WHERE page_id = $1', [pageId]))[0]!.n);
  /** The state both migrations exist for: the config asks for 768 while the column and its two vectors are 1536 wide. */
  const seedOldWidth = async () => {
    await engine.executeRaw(`DROP INDEX IF EXISTS ${INDEX}`);
    await engine.executeRaw('ALTER TABLE takes DROP COLUMN IF EXISTS embedding');
    await engine.executeRaw('ALTER TABLE takes ADD COLUMN embedding VECTOR(1536)');
    await engine.executeRaw(INDEX_SQL);
    await engine.executeRaw('UPDATE takes SET embedding = $1::vector, embedded_at = now() WHERE page_id = $2', [`[${Array(1536).fill(0.01).join(',')}]`, pageId]);
  };

  beforeAll(async () => {
    ({ engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined));
    pageId = (await engine.putPage(SLUG, { type: 'person', title: 'Alice Example', compiled_truth: 'Alice Example ships widgets.', timeline: '' })).id;
    await engine.addTakesBatch([
      { page_id: pageId, row_num: 1, claim: 'Alice Example ships weekly', kind: 'take', holder: 'world', weight: 0.7, since_date: '2026-01-01', source: 'notes' },
      { page_id: pageId, row_num: 2, claim: 'Alice Example joins Acme Example', kind: 'bet', holder: 'world', weight: 0.6, source: 'notes' },
    ]);
    await engine.resolveTake(pageId, 2, { quality: 'correct', outcome: true, resolvedBy: 'system' });
  }, 180_000);
  afterAll(async () => { await close(); });
  beforeEach(async () => { await engine.setConfig('embedding_dimensions', '768'); await seedOldWidth(); }, 60_000);

  for (const version of [142, 144]) {
    const migration = MIGRATIONS.find(m => m.version === version)!;

    test(`v${version}: stopped before any of its statements, the old vectors stay and the next run matches an uninterrupted one`, async () => {
      await migration.handler!(engine);
      const control = { rows: await rows(), type: (await column())!.type, index: (await index())!.def };
      expect(control.type).toBe('vector(768)');
      expect(control.rows.map(r => r.stamped)).toEqual([false, false]);

      let stops = 0;
      for (let at = 1; ; at++) {
        await seedOldWidth();
        const before = { rows: await rows(), column: await column(), index: await index() };
        const stop = interrupted(engine, at);
        const run = migration.handler!(stop.engine);
        if (await run.then(() => true, () => false)) { expect(stop.fired()).toBe(false); break; }
        stops++;
        expect({ at, rows: await rows(), column: await column(), index: await index(), vectors: await vectors() }).toEqual({ at, ...before, vectors: 2 });
        await migration.handler!(engine);
        expect({ at, rows: await rows(), type: (await column())!.type, index: (await index())!.def }).toEqual({ at, ...control });
      }
      expect(stops).toBeGreaterThanOrEqual(4);
    }, 120_000);

    test(`v${version}: a brain already left without the column completes on the next schema run, and a second run changes nothing`, async () => {
      const before = (await rows()).map(r => ({ ...r, stamped: false }));
      await engine.executeRaw(`DROP INDEX ${INDEX}`);
      await engine.executeRaw('UPDATE takes SET embedding = NULL, embedded_at = NULL');
      await engine.executeRaw('ALTER TABLE takes DROP COLUMN embedding');
      await engine.setConfig('version', String(version - 1));

      await runMigrations(engine);
      expect(await engine.getConfig('version')).toBe(String(LATEST_VERSION));
      expect((await column())?.type).toBe('vector(768)');
      expect((await index())?.def).toContain('USING hnsw (embedding vector_cosine_ops) WHERE (active AND (embedding IS NOT NULL))');
      expect(await rows()).toEqual(before);

      const done = { column: await column(), index: await index() };
      await migration.handler!(engine);
      await runMigrations(engine);
      expect({ column: await column(), index: await index() }).toEqual(done);
    }, 180_000);

    test(`v${version}: a brain already left with the new column but no index gets the index and keeps its vectors`, async () => {
      await engine.executeRaw(`DROP INDEX ${INDEX}`);
      await engine.executeRaw('ALTER TABLE takes DROP COLUMN embedding');
      await engine.executeRaw('ALTER TABLE takes ADD COLUMN embedding VECTOR(768)');
      await engine.executeRaw('UPDATE takes SET embedding = $1::vector, embedded_at = now() WHERE page_id = $2', [`[${Array(768).fill(0.01).join(',')}]`, pageId]);
      const attnum = (await column())!.attnum;
      await migration.handler!(engine);
      expect(await column()).toEqual({ attnum, type: 'vector(768)' });
      expect(await vectors()).toBe(2);
      expect((await index())?.def).toContain('USING hnsw');
    }, 60_000);

    if (backend === 'postgres') test(`v${version}: a finished resize passes while another session is writing takes, and a needed one names the lock and changes nothing`, async () => {
      const width = async (dims: number) => engine.setConfig('embedding_dimensions', String(dims));
      let release = () => {};
      const held = new Promise<void>(resolve => { release = resolve; });
      let locked = () => {};
      const ready = new Promise<void>(resolve => { locked = resolve; });
      const writer = engine.transaction(async tx => { await tx.executeRaw('LOCK TABLE takes IN ROW EXCLUSIVE MODE'); locked(); await held; });
      await ready;
      try {
        await withEnv({ GBRAIN_SCHEMA_LOCK_TIMEOUT_SECONDS: '0.3' }, async () => {
          const before = { rows: await rows(), column: await column(), index: await index() };
          await width(1536);
          await migration.handler!(engine);
          await width(768);
          await expect(migration.handler!(engine)).rejects.toMatchObject({ code: 'schema_lock_blocked' });
          expect({ rows: await rows(), column: await column(), index: await index() }).toEqual(before);
        });
      } finally { release(); await writer; }
    }, 60_000);

    test(`v${version}: a width past the hnsw limit completes without the index`, async () => {
      await engine.setConfig('embedding_dimensions', '3072');
      await engine.executeRaw('ALTER TABLE takes DROP COLUMN embedding');
      await migration.handler!(engine);
      expect((await column())?.type).toBe('vector(3072)');
      expect(await index()).toBeNull();
    }, 60_000);
  }
});
