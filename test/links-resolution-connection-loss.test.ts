/**
 * The link resolver treats a failed basename-index read or keyword lookup as "no match". When the failure was a lost
 * database connection, a page's links were then derived without its resolvable targets: the links effect deleted the
 * correct edges as obsolete and completed, so nothing put them back. A lost connection now fails the derivation, which
 * the caller retries; any other failure still reads as no match. PGLite always, Postgres when DATABASE_URL is set.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { makeResolver } from '../src/core/link-extraction.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { due, passes } from './pathological/effects-fixture.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const TARGET = 'notes/deep/harbor-ledger';
const PAGE = 'notes/m-1';
const note = (slug: string, body: string) => `---\ntype: note\ntitle: ${slug}\n---\n\n${body}\n`;
const failure = (code: string, message = `write ${code} 192.0.2.1:5432`) => Object.assign(new Error(message), { code });
const lost: Array<[string, () => Error]> = [
  ['CONNECTION_CLOSED', () => failure('CONNECTION_CLOSED')],
  ['ECONNRESET', () => failure('ECONNRESET')],
  ['57P01', () => failure('57P01', 'terminating connection due to administrator command')],
];

describe('the resolver and a read that fails', () => {
  const basename = (error: Error) => makeResolver({} as BrainEngine,
    { mode: 'live', sourceId: 'default', basenameIndex: async () => { throw error; } }).resolveBasenameMatches!('harbor-ledger');
  const keyword = (error: Error) => makeResolver({
    findByTitleFuzzy: async () => null,
    searchKeyword: async () => { throw error; },
  } as unknown as BrainEngine, { mode: 'live' }).resolve('!!');

  for (const [name, make] of lost) {
    test(`a basename index read lost to ${name} is not an empty index`, async () => {
      const error = make();
      await expect(basename(error)).rejects.toBe(error);
    });
    test(`a keyword lookup lost to ${name} is not an unresolved name`, async () => {
      const error = make();
      await expect(keyword(error)).rejects.toBe(error);
    });
  }
  test('a basename index that fails for another reason still matches nothing', async () => {
    expect(await basename(new Error('index unavailable'))).toEqual([]);
  });
  test('a keyword lookup that fails for another reason is still unresolved', async () => {
    expect(await keyword(new Error('search unavailable'))).toBeNull();
  });
});

for (const backend of testBackends()) describe(`[${backend}] a links effect that loses its connection while resolving`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  for (const [name, make] of lost) test(`${name} during the basename index read: the page keeps its link and the effect runs again`, () => managedBrain(async ({ engine, ctx }) => {
    await engine.setConfig('link_resolution.global_basename', 'true');
    const remote = { remote: true as const, transport: 'http' as const, config: ctx.config, sourceId: 'default', logger: ctx.logger,
      auth: { token: 'fixture', clientId: 'fixture-client', scopes: ['read', 'write'], sourceId: 'default' } };
    const call = async (op: string, args: Record<string, unknown>) => {
      const response = await dispatchToolCall(engine, op, args, remote as never);
      return JSON.parse((response.content[0] as { text: string }).text) as { state?: string; revision?: string };
    };
    const put = async (slug: string, body: string) => {
      const { revision } = await call('get_page', { slug });
      expect((await call('put_page', { request_id: randomUUID(), slug, content: note(slug, body), ...(revision ? { expected_revision: revision } : {}) })).state).toBe('committed');
      await disposePersistenceConsumer(engine);
    };
    const edges = async () => (await engine.executeRaw<{ slug: string }>(`SELECT t.slug FROM links l JOIN pages f ON f.id=l.from_page_id JOIN pages t ON t.id=l.to_page_id
      WHERE f.slug=$1 AND l.link_source='mcp-remote-mention' ORDER BY t.slug`, [PAGE])).map(row => row.slug);
    const effect = async () => (await engine.executeRaw<{ state: string; removed: number | null }>(`SELECT state, (outcome->>'removed')::int AS removed
      FROM persistence_effects WHERE kind='links' AND data->>'slug'=$1 ORDER BY id DESC LIMIT 1`, [PAGE]))[0];

    await put(TARGET, 'The target.');
    await put(PAGE, 'See [[harbor-ledger]].');
    await due(engine);
    await passes(engine, ctx.config, 3);
    expect(await edges()).toEqual([TARGET]);

    await put(PAGE, 'See [[harbor-ledger]]. One more sentence; the link is unchanged.');
    const real = engine.executeRaw;
    let drops = 0;
    // Not bound: a transaction's engine inherits this method and must run it on its own connection.
    (engine as { executeRaw: unknown }).executeRaw = function (this: BrainEngine, sql: string, ...rest: unknown[]) {
      if (!drops && /array_agg\(slug\)/.test(sql)) { drops++; return Promise.reject(make()); }
      return (real as (...args: unknown[]) => Promise<unknown>).call(this, sql, ...rest);
    };
    try {
      await due(engine);
      await passes(engine, ctx.config, 1);
    } finally { (engine as { executeRaw: unknown }).executeRaw = real; }
    expect(drops).toBe(1);
    expect(await edges()).toEqual([TARGET]);
    expect(await effect()).toEqual({ state: 'queued', removed: null });

    await due(engine);
    await passes(engine, ctx.config, 2);
    expect(await effect()).toEqual({ state: 'committed', removed: 0 });
    expect(await edges()).toEqual([TARGET]);
  }, { databaseUrl }), 180_000);
});
