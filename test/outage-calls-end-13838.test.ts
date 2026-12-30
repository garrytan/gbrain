/**
 * #13838, #6801: a Postgres that goes away. A call ends within a clear time and says what is wrong, a write says whether it
 * was saved, and the next call after the database is back works on the same engine. Before, each statement dialed for itself
 * behind a pause that grew to 20 s, so one read took a minute, and one on a connection that died without a word took
 * the five-minute statement budget.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from '#postgres';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { tellingOutage } from '../src/commands/serve-http-mcp.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { createDegradedEngine } from '../src/core/degraded-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { resolveMcpStdioSourceScope } from '../src/mcp/server.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { OutageProxy, type Outage } from './helpers/outage-proxy.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const OPTS = { remote: true, sourceId: 'default' } as const;
const NOT_SAVED = 'Nothing was saved';
const UNKNOWN = 'It isn\'t known whether this was saved';

async function call(engine: BrainEngine, name: string, args: Record<string, unknown>) {
  const start = performance.now();
  const result = await dispatchToolCall(engine, name, args, OPTS);
  let body: Record<string, any> = {};
  try { body = JSON.parse(result.content[0]!.text); } catch { /* a result, not an envelope */ }
  return { failed: result.isError === true, body, text: result.content[0]!.text, ms: performance.now() - start };
}

const page = (slug: string, request_id: string) => ({ slug, content: `# Note\n\nText of ${slug}.\n`, content_origin: 'user_said', request_id });

describe('without a database', () => {
  test('a write to a server that started without its database reports the outage and that nothing was saved', async () => {
    const down = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED', syscall: 'connect' });
    const engine = createDegradedEngine({ initialError: down, reconnect: async () => { throw down; }, minIntervalMs: 0 });
    for (const [name, args] of [['put_page', page('notes/a', randomUUID())], ['remember', { fact: 'Alice Example likes tea', content_origin: 'user_said' }]] as const) {
      const { failed, body } = await call(engine, name, args);
      expect(failed).toBe(true);
      expect(body.message).toContain('ECONNREFUSED');
      expect(body.message).toContain(NOT_SAVED);
      expect(body.not_admitted).toBe(true);
    }
  });

  test('over HTTP a token that cannot be checked is not called a bad one, and the client is told about the outage', async () => {
    const answer = async (error: Error) => {
      const sent: { status?: number; body?: any; header?: string } = {};
      const res = { set: (name: string) => { sent.header = name; }, status: (n: number) => { sent.status = n; return res; }, json: (body: unknown) => { sent.body = body; } };
      await requireBearerAuth({ verifier: tellingOutage({ verifyAccessToken: async () => { throw error; } }) })(
        { headers: { authorization: 'Bearer example' } } as never, res as never, () => { throw new Error('let through'); });
      return sent;
    };
    const down = await answer(Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED', syscall: 'connect' }));
    expect(down.status).toBe(500);
    expect(down.header).toBeUndefined();
    expect(down.body.error_description).toContain('nothing was saved');
    const other = await answer(new Error('unrelated'));
    expect(other.body.error_description).toBe('Internal Server Error');
  });
});

if (testBackends().includes('postgres')) describe('postgres goes away', () => {
  let brain: Awaited<ReturnType<typeof isolatedPersistencePostgres>>;
  let proxy: OutageProxy;
  let engine: PostgresEngine;

  beforeAll(async () => {
    brain = await isolatedPersistencePostgres(requirePostgresTestDatabase());
    const url = new URL(brain.databaseUrl);
    proxy = new OutageProxy({ host: url.hostname, port: Number(url.port || 5432) });
    await proxy.listen();
    engine = new PostgresEngine();
    await engine.connect({ database_url: proxy.through(brain.databaseUrl), poolSize: 4 });
    expect((await call(engine, 'put_page', page('notes/before', randomUUID()))).failed).toBe(false);
  }, 60_000);
  afterAll(async () => {
    await proxy?.restore();
    await engine?.disconnect();
    await proxy?.close();
    await brain?.close();
  });

  // One failed case leaves the server up for the next.
  afterEach(async () => { await proxy.restore(); await Bun.sleep(700); });

  const versions = async (slug: string) => Number((await brain.engine.executeRaw<{ n: number }>(
    'SELECT count(*)::int AS n FROM pages WHERE slug=$1', [slug]))[0]!.n);
  const requests = async (id: string) => (await brain.engine.executeRaw<{ state: string }>(
    'SELECT state FROM persistence_requests WHERE request_id::text=$1', [id])).map(r => r.state);

  for (const [outage, firstMs] of [['refuse', 5_000], ['reset', 8_000], ['hang', 18_000], ['freeze', 28_000]] as Array<[Outage, number]>) {
    test(`${outage}: every call ends, writes say nothing was saved, and the same engine works again`, async () => {
      const slug = `notes/${outage}`, id = randomUUID();
      await proxy.fail(outage);
      const first = await call(engine, 'get_page', { slug: 'notes/before' });
      expect(first.failed).toBe(true);
      expect(first.ms).toBeLessThan(firstMs);
      for (const [name, args] of [['recall', { query: 'text' }], ['search', { query: 'text' }], ['list_pages', {}]] as const) {
        const read = await call(engine, name, args);
        expect(read.failed).toBe(true);
        expect(read.ms).toBeLessThan(6_000);
      }
      const write = await call(engine, 'put_page', page(slug, id));
      expect(write.failed).toBe(true);
      expect(write.ms).toBeLessThan(6_000);
      expect(write.body.message).toContain(NOT_SAVED);
      expect(write.body.not_admitted).toBe(true);
      expect(await versions(slug)).toBe(0);
      // A source nobody could read is not `default`.
      expect((await withEnv({ GBRAIN_SOURCE: undefined }, () => resolveMcpStdioSourceScope(engine, '/'))).unread).toBeDefined();

      await proxy.restore();
      await Bun.sleep(1_000);
      expect((await call(engine, 'get_page', { slug: 'notes/before' })).failed).toBe(false);
      expect((await call(engine, 'put_page', page(slug, id))).failed).toBe(false);
      expect(await versions(slug)).toBe(1);
      expect((await withEnv({ GBRAIN_SOURCE: undefined }, () => resolveMcpStdioSourceScope(engine, '/'))).unread).toBeUndefined();
    }, 90_000);
  }

  test('a server that is back within a second is waited for', async () => {
    await proxy.fail('refuse');
    setTimeout(() => { void proxy.restore(); }, 600);
    await call(engine, 'get_page', { slug: 'notes/before' });
    const write = await call(engine, 'put_page', page('notes/restart', randomUUID()));
    expect(write.failed).toBe(false);
    expect(write.ms).toBeLessThan(5_000);
  }, 30_000);

  test('a write whose commit went out before the database disappeared is never called lost, and its repeat saves it once', async () => {
    const id = randomUUID(), args = page('notes/cut', id);
    // The values of the insert: a prepared statement is sent without its text.
    const cut = proxy.cutAfter(new RegExp(`${id}[^]*Text of notes/cut`), /commit\0/i);
    const write = call(engine, 'put_page', args);
    await cut;
    const { failed, text, body, ms } = await write;
    expect(ms).toBeLessThan(20_000);
    expect(failed).toBe(true);
    expect(text).not.toContain(NOT_SAVED);
    expect(body.not_admitted).toBeUndefined();
    expect(text).toContain('request_id');
    expect(await requests(id)).toHaveLength(1);

    await proxy.restore();
    await Bun.sleep(1_000);
    // The accepted request may still be claimed by the attempt that lost its connection; until that ends its repeat says so.
    let repeat = await call(engine, 'put_page', args);
    for (const start = performance.now(); repeat.failed && performance.now() - start < 80_000;) {
      expect(repeat.body.code).toBe('write_pending');
      repeat = await call(engine, 'put_page', args);
    }
    expect(repeat.failed).toBe(false);
    expect(await requests(id)).toHaveLength(1);
    expect(await versions('notes/cut')).toBe(1);
  }, 120_000);

  test('a slow statement on a server that answers keeps running', async () => {
    const sql = postgres(proxy.through(brain.databaseUrl), { max: 1, silence_timeout: 1, inflight_timeout: 20, onnotice: () => {} });
    try {
      expect(await sql`SELECT 1 AS n FROM pg_sleep(3)`).toHaveLength(1);
    } finally { await sql.end({ timeout: 0 }); }
  }, 30_000);
});
