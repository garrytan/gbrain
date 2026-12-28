import { expect, test } from 'bun:test';
import postgres from '#postgres';
import { registerPostgresTests } from '../helpers/test-backends.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { installFixtureChunks } from '../helpers/page-projection.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { resolveActiveEmbeddingColumnFromEngine } from '../../src/core/search/embedding-column.ts';
import { EMBEDDING_RESTAMP_CURSOR_KEY, restampCurrentSpaceSignatures } from '../../src/core/embedding-restamp.ts';
import { hasDatabase } from './helpers.ts';

await registerPostgresTests(() => import('../embedding-restamp-w3.test.ts'));

function collectPlanNodes(node: Record<string, unknown>, out: Array<Record<string, unknown>> = []): Array<Record<string, unknown>> {
  out.push(node);
  const plans = node.Plans as Array<Record<string, unknown>> | undefined;
  if (Array.isArray(plans)) for (const child of plans) collectPlanNodes(child, out);
  return out;
}

if (hasDatabase()) {
  test('[postgres] bounded window uses pages_pkey without Seq Scan and banks cursor progress before a statement_timeout', async () => {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    let slow: PostgresEngine | undefined;
    let locker: ReturnType<typeof postgres> | undefined;
    let releaseLock: (() => void) | undefined;
    try {
      const { engine } = pg;
      const col = (await resolveActiveEmbeddingColumnFromEngine(engine, { fallbackToLegacy: true })).name;
      const [{ dim }] = await engine.executeRaw<{ dim: number }>(
        `SELECT atttypmod AS dim FROM pg_attribute WHERE attrelid = 'content_chunks'::regclass AND attname = $1 AND attnum > 0`, [col]);
      const dims = Number(dim);
      const model = 'openai:example-embedding';
      const signature = `${model}:${dims}`;

      const prefixIds: number[] = [];
      for (let i = 0; i < 40; i++) {
        const slug = `source-a/pg-prefix-${String(i).padStart(2, '0')}`;
        await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `# ${slug}\n\nbody` });
        await installFixtureChunks(engine, slug, [{ chunk_index: 0, chunk_text: `${slug} c0`, chunk_source: 'compiled_truth' }]);
        const [row] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = $1 AND source_id = 'default'`, [slug]);
        prefixIds.push(Number(row!.id));
      }
      const tailIds: number[] = [];
      const tailSlugs = ['source-a/pg-tail-0', 'source-a/pg-tail-1', 'source-a/pg-tail-2', 'source-a/pg-tail-3'];
      for (const slug of tailSlugs) {
        await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `# ${slug}\n\nbody` });
        await installFixtureChunks(engine, slug, [{
          chunk_index: 0, chunk_text: `${slug} c0`, chunk_source: 'compiled_truth',
          embedding: new Float32Array(dims).fill(0.25), model,
        }]);
        const [row] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = $1 AND source_id = 'default'`, [slug]);
        tailIds.push(Number(row!.id));
      }
      await engine.executeRaw('ANALYZE pages; ANALYZE content_chunks;');

      // Verify EXPLAIN (FORMAT JSON) plan for the bounded page-window query uses pages_pkey, never Seq Scan on pages.
      const captured: Array<{ sql: string; params?: unknown[] }> = [];
      const hasOwn = Object.prototype.hasOwnProperty.call(engine, 'executeRaw');
      const orig = engine.executeRaw;
      (engine as unknown as Record<string, unknown>).executeRaw = function (this: unknown, sql: string, params?: unknown[]) {
        captured.push({ sql, params });
        return orig.call(this, sql, params);
      };
      try {
        const probe = (await restampCurrentSpaceSignatures(engine, signature, { scanWindow: 20, maxScanPages: 20 }))!;
        expect(probe).toMatchObject({ pages: 0, scanned: 20, cursor: prefixIds[19], capped: true, failed_runs: 0 });
      } finally {
        if (hasOwn) (engine as unknown as Record<string, unknown>).executeRaw = orig;
        else delete (engine as unknown as Record<string, unknown>).executeRaw;
      }

      const windowQuery = captured.find(q => /WITH\s+page_window\s+AS\s+MATERIALIZED/i.test(q.sql));
      expect(windowQuery).toBeDefined();
      const [planRow] = await engine.executeRaw<{ 'QUERY PLAN': Array<{ Plan: Record<string, unknown> }> }>(
        `EXPLAIN (FORMAT JSON) ${windowQuery!.sql}`, windowQuery!.params);
      const nodes = collectPlanNodes(planRow!['QUERY PLAN'][0]!.Plan);
      expect(nodes.some(n => n['Index Name'] === 'pages_pkey')).toBe(true);
      expect(nodes.some(n => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'pages')).toBe(false);
      expect(nodes.some(n => n['Relation Name'] === 'content_chunks')).toBe(false);

      // Reset cursor and prove a real Postgres statement_timeout (SQLSTATE 57014) on batch 3 keeps batches 1..2 banked.
      await engine.executeRaw('DELETE FROM config WHERE key = $1', [EMBEDDING_RESTAMP_CURSOR_KEY]);
      const prevTimeout = process.env.GBRAIN_STATEMENT_TIMEOUT;
      process.env.GBRAIN_STATEMENT_TIMEOUT = '500ms';
      slow = new PostgresEngine();
      try {
        await slow.connect({ engine: 'postgres', database_url: pg.databaseUrl, poolSize: 3 });
      } finally {
        if (prevTimeout === undefined) delete process.env.GBRAIN_STATEMENT_TIMEOUT;
        else process.env.GBRAIN_STATEMENT_TIMEOUT = prevTimeout;
      }

      // Hold a row lock on the first tail page so the guarded stamp transaction in batch 3 hits Postgres statement_timeout.
      locker = postgres(pg.databaseUrl, { max: 1, prepare: false });
      let lockAcquired!: () => void;
      const locked = new Promise<void>(resolve => { lockAcquired = resolve; });
      const hold = new Promise<void>(resolve => { releaseLock = resolve; });
      const lockTask = locker.begin(async sql => {
        await sql`SET LOCAL statement_timeout = 0`;
        await sql`SELECT id FROM pages WHERE id = ${tailIds[0]!} FOR UPDATE`;
        lockAcquired();
        await hold;
      });
      await locked;

      const timedOut = (await restampCurrentSpaceSignatures(slow, signature, { scanWindow: 20, maxScanPages: 50 }))!;
      const unlock = releaseLock as (() => void) | undefined;
      unlock?.();
      releaseLock = undefined;
      await lockTask;

      expect(timedOut.error).toMatch(/statement timeout/i);
      expect(timedOut.failed_runs).toBe(1);
      expect(timedOut.cursor).toBe(prefixIds[39]);
      const banked = JSON.parse((await engine.getConfig(EMBEDDING_RESTAMP_CURSOR_KEY))!);
      expect(banked).toMatchObject({ signature, cursor: prefixIds[39] });

      // Next run resumes from prefixIds[39], scans only the 4 tail pages, restamps all 4, wraps to 0, and clears failure state.
      const recovered = (await restampCurrentSpaceSignatures(slow, signature, { scanWindow: 20, maxScanPages: 50 }))!;
      expect(recovered).toMatchObject({ pages: 4, chunks: 4, scanned: 4, capped: false, cursor: 0, failed_runs: 0 });
      for (const slug of tailSlugs) {
        const [row] = await engine.executeRaw<{ s: string | null }>(`SELECT embedding_signature AS s FROM pages WHERE slug = $1 AND source_id = 'default'`, [slug]);
        expect(row?.s).toBe(signature);
      }
    } finally {
      releaseLock?.();
      await locker?.end().catch(() => undefined);
      await slow?.disconnect().catch(() => undefined);
      await pg.close();
    }
  }, 60_000);
}
