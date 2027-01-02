/**
 * #6276: two statements whose correlated visibility subplans cross Postgres' JIT cost thresholds on larger
 * brains run with JIT off: the remote alias-resolving page read (`get_page`/`fetch`) and put_page's
 * similar-pages advisory, which is not issued at all while `put_page.similar_pages` is off (the default).
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { submitPageMutation } from '../../src/core/persistence/page-mutations.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { managedBrain } from '../helpers/managed-brain.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';

const url = process.env.DATABASE_URL;
const put = (ctx: Parameters<typeof submitPageMutation>[0], slug: string, title: string) => submitPageMutation(ctx, { operation: 'put_page',
  params: { slug, request_id: randomUUID(), content: `---\ntype: note\ntitle: ${title}\n---\n\nBody of ${slug}.\n` } });

/** Records `current_setting('jit')` on the statement's own connection just before each statement matching `match` runs. */
function watchJit(match: RegExp): { seen: string[]; restore: () => void } {
  const seen: string[] = [];
  const proto = PostgresEngine.prototype as unknown as { executeRaw: BrainEngine['executeRaw']; transaction: BrainEngine['transaction'] };
  const execute = proto.executeRaw, transaction = proto.transaction;
  proto.executeRaw = async function (this: BrainEngine, sql: string, params?: unknown[], opts?: unknown) {
    if (match.test(sql)) seen.push(((await execute.call(this, "SELECT current_setting('jit') AS jit", [])) as Array<{ jit: string }>)[0]!.jit);
    return execute.call(this, sql, params, opts as never);
  } as BrainEngine['executeRaw'];
  // The page read runs through the transaction handle's `unsafe`, not executeRaw: watch it there.
  proto.transaction = async function (this: BrainEngine, fn: (tx: BrainEngine) => Promise<unknown>) {
    return transaction.call(this, async (tx: BrainEngine) => {
      const sql = (tx as unknown as { sql: { unsafe: (q: string, p?: unknown, o?: unknown) => Promise<unknown> } & Record<string, unknown> }).sql;
      const unsafe = sql.unsafe;
      sql.unsafe = async (q: string, p?: unknown, o?: unknown) => {
        if (match.test(q)) seen.push(((await unsafe.call(sql, "SELECT current_setting('jit') AS jit")) as Array<{ jit: string }>)[0]!.jit);
        return unsafe.call(sql, q, p, o);
      };
      try { return await fn(tx); } finally { sql.unsafe = unsafe; }
    });
  } as BrainEngine['transaction'];
  return { seen, restore: () => { proto.executeRaw = execute; proto.transaction = transaction; } };
}

describe.skipIf(!url)('JIT off for statements past the JIT cost thresholds (#6276)', () => {
  test('the similar-pages advisory is not issued while off, and runs with JIT off when on', async () => {
    await managedBrain(async ({ engine, ctx }) => {
      const watch = watchJit(/WITH hits AS/);
      try {
        await put(ctx, 'companies/acme-example', 'Acme Example');
        expect(watch.seen).toEqual([]);
        await engine.setConfig('put_page.similar_pages', 'true');
        const written = await put(ctx, 'companies/acme-example-2', 'Acme Example') as Record<string, any>;
        expect((written.outcome ?? written).similar_pages.candidates).toContainEqual(expect.objectContaining({ slug: 'companies/acme-example' }));
        expect(watch.seen.length).toBeGreaterThan(0);
        expect(watch.seen.every(jit => jit === 'off')).toBe(true);
      } finally { watch.restore(); }
    }, { databaseUrl: url });
  }, 180_000);

  test('the remote alias-resolving page read runs with JIT off; other reads keep the server setting', async () => {
    await managedBrain(async ({ engine, ctx }) => {
      await put(ctx, 'notes/jit-example', 'JIT example');
      await disposePersistenceConsumer(engine);
      const watch = watchJit(/WITH chosen AS/);
      try {
        expect((await engine.readPageSnapshot('notes/jit-example', { sourceId: 'default', resolveAlias: true, excludePrivate: true }))?.page.slug).toBe('notes/jit-example');
        expect(watch.seen).toEqual(['off']);
        expect(((await engine.executeRaw("SELECT current_setting('jit') AS jit", [])) as Array<{ jit: string }>)[0]!.jit).toBe('on');
      } finally { watch.restore(); }
    }, { databaseUrl: url });
  }, 180_000);

  test('#14919: a page read for a reader without private access runs with JIT off without alias resolution too, and the owner keeps the server setting', async () => {
    await managedBrain(async ({ engine, ctx }) => {
      await put(ctx, 'people/alice-example', 'Alice Example');
      await disposePersistenceConsumer(engine);
      const watch = watchJit(/WITH chosen AS/);
      try {
        expect((await engine.getPage('people/alice-example', { sourceId: 'default', excludePrivate: true }))?.slug).toBe('people/alice-example');
        expect(watch.seen).toEqual(['off']);
        expect(((await engine.executeRaw("SELECT current_setting('jit') AS jit", [])) as Array<{ jit: string }>)[0]!.jit).toBe('on');
      } finally { watch.restore(); }
    }, { databaseUrl: url });
  }, 180_000);

  test('search backlink counts run with JIT off, alone and inside a caller transaction that keeps its setting', async () => {
    await managedBrain(async ({ engine, ctx }) => {
      await put(ctx, 'notes/jit-target', 'JIT target');
      const [page] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE slug='notes/jit-target'", []);
      const watch = watchJit(/COUNT\(DISTINCT l\.from_page_id\)/);
      try {
        expect((await engine.getBacklinkCounts([page!.id])).get(page!.id)).toBe(0);
        expect(watch.seen).toEqual(['off']);
        const after = await engine.transaction(async tx => {
          await tx.getBacklinkCounts([page!.id]);
          return ((await tx.executeRaw("SELECT current_setting('jit') AS jit", [])) as Array<{ jit: string }>)[0]!.jit;
        });
        expect(watch.seen).toEqual(['off', 'off']);
        expect(after).toBe('on');
        expect(((await engine.executeRaw("SELECT current_setting('jit') AS jit", [])) as Array<{ jit: string }>)[0]!.jit).toBe('on');
      } finally { watch.restore(); }
    }, { databaseUrl: url });
  }, 180_000);

  test('getHealth runs its aggregate, linkable-scope and most-connected statements with JIT off', async () => {
    await managedBrain(async ({ engine, ctx }) => {
      await put(ctx, 'people/jit-person', 'JIT person');
      const watch = watchJit(/WITH entity_pages AS|WITH linkable_pages AS MATERIALIZED|AS link_count/);
      try {
        expect((await engine.getHealth()).page_count).toBeGreaterThan(0);
        expect(watch.seen.length).toBeGreaterThanOrEqual(3);
        expect(watch.seen.every(jit => jit === 'off')).toBe(true);
        expect(((await engine.executeRaw("SELECT current_setting('jit') AS jit", [])) as Array<{ jit: string }>)[0]!.jit).toBe('on');
      } finally { watch.restore(); }
    }, { databaseUrl: url });
  }, 180_000);

  // Value: protects=an agent's search, query or recall that finds nothing is answered without compiling the check that follows it;
  // fails_when=the check of sources-not-readable.ts loses jitOff; why_new=no test looks at that statement's plan; seam=none.
  // jit_above_cost=0 makes Postgres compile whatever it may, so neither the brain's size nor the machine's speed matters.
  test('the check after an empty remote read is not compiled (#13166)', async () => {
    const brain = await isolatedPersistencePostgres(url!);
    const engine = new PostgresEngine();
    try {
      const jitUrl = new URL(brain.databaseUrl);
      jitUrl.searchParams.set('options', '-c jit=on -c jit_above_cost=0');
      await engine.connect({ database_url: jitUrl.toString().replace(/\+/g, '%20'), poolSize: 2 } as never);
      const [server] = await engine.executeRaw<{ available: boolean }>('SELECT pg_jit_available() AS available');
      if (!server!.available) return; // a server built without LLVM compiles nothing
      await engine.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth) VALUES ('default', 'notes/harbour', 'note', 'Harbour', 'Cranes.')`);
      const executeRaw = engine.executeRaw.bind(engine);
      const ownExecuteRaw = engine.executeRaw;
      const compiles = async (sql: string, params?: unknown[], opts?: unknown) => {
        const [row] = await executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params, opts as never);
        const plan = row!['QUERY PLAN'];
        return 'JIT' in ((typeof plan === 'string' ? JSON.parse(plan) : plan) as Array<Record<string, unknown>>)[0]!;
      };
      expect(await compiles('SELECT count(*) FROM pages')).toBe(true);
      const seen: Record<string, boolean[]> = {};
      for (const op of ['search', 'query', 'recall']) {
        // A transaction's engine inherits this override, so the statement it sends must go to the engine it came from (its
        // transaction's connection). Sending it to the outer engine instead puts a statement of an open transaction on a
        // pooled connection: the fact search's keyword read and its nearest-vector read then hold both connections of this
        // two-connection pool.
        engine.executeRaw = (async function (this: PostgresEngine, sql: string, params?: unknown[], opts?: unknown) {
          if (sql.includes('AS refuse')) (seen[op] ??= []).push(await compiles(sql, params, opts));
          return ownExecuteRaw.call(this, sql, params, opts as never);
        }) as typeof engine.executeRaw;
        const out = await dispatchToolCall(engine, op, { query: 'zzqnothing' }, { remote: true, transport: 'stdio', sourceId: 'default', takesHoldersAllowList: ['world'] });
        expect(out.isError ?? false).toBe(false);
      }
      expect(seen).toEqual({ search: [false], query: [false], recall: [false] });
    } finally { await engine.disconnect(); await brain.close(); }
  }, 180_000);
});
