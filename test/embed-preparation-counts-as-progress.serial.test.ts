import { afterAll, beforeAll, expect, test } from 'bun:test';
import { runEmbedCore } from '../src/commands/embed.ts';
import { __setEmbedTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { makeEmbedBackfillHandler } from '../src/core/minions/handlers/embed-backfill.ts';
import type { MinionJobContext } from '../src/core/minions/types.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const DIMS = 1536, PAGES = 6, PER_PAGE_MS = 600, WATCHDOG_S = '2';
const text = (i: number) => `Imported note ${i} about the garden.`;
beforeAll(() => {
  configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: DIMS, env: { ...process.env, OPENAI_API_KEY: 'sk-test-fake' } });
  __setEmbedTransportForTests(async ({ values }: { values: string[] }) =>
    ({ embeddings: values.map(() => new Array(DIMS).fill(0.001)), usage: { tokens: values.length * 4 } }) as never);
});
afterAll(() => { __setEmbedTransportForTests(null); resetGateway(); });

async function brain(backend: string): Promise<{ engine: BrainEngine; close(): Promise<void> }> {
  if (backend === 'postgres') return isolatedPersistencePostgres(requirePostgresTestDatabase());
  const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema();
  return { engine: lite, close: () => lite.disconnect() };
}

/** `engine` on a slow database: each page that gets its chunks takes 600 ms, 3.6 s in all. No single page comes near the 2 s watchdog. */
function slow(engine: BrainEngine): BrainEngine {
  const unready = async () => (await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM pages WHERE text_projection_revision IS DISTINCT FROM knowledge_revision'))[0]!.n;
  return new Proxy(engine, { get(target, key) {
    const value = Reflect.get(target, key, target);
    if (key === 'transaction') return async (run: (tx: BrainEngine) => Promise<unknown>) => {
      const before = await unready(), out = await target.transaction(run);
      if (await unready() < before) await Bun.sleep(PER_PAGE_MS);
      return out;
    };
    return typeof value === 'function' ? value.bind(target) : value;
  } });
}

/** `gbrain embed --stale --catch-up`: the chunks embedded, or why the run stopped. */
const command = async (engine: BrainEngine) => {
  const { reason, embedded } = await runEmbedCore(engine, { stale: true, quiet: true, catchUp: true });
  return reason ?? embedded;
};
/** The background job that syncs queue. It throws when its watchdog fires. */
const backfill = async (engine: BrainEngine) => {
  const { signal } = new AbortController(), nothing = async () => {};
  const job = { id: 1, name: 'embed-backfill', data: { sourceId: 'default' }, attempts_made: 0, idempotency_key: null, signal, shutdownSignal: signal, deadlineAtMs: null,
    updateProgress: nothing, updateTokens: nothing, log: nothing, isActive: async () => true, readInbox: async () => [] } as MinionJobContext;
  return (await makeEmbedBackfillHandler(engine)(job)).embedded;
};

for (const backend of testBackends()) for (const [name, chunked, run] of [
  ['embed --stale: chunking pages that have no chunks yet', false, command],
  ['embed --stale: rebuilding the projections of pages with chunks', true, command],
  ['embed-backfill job: rebuilding the projections of pages with chunks', true, backfill],
] as const) {
  test(`[${backend}] ${name} counts as progress for the stall watchdog`, async () => {
    const { engine, close } = await brain(backend);
    try {
      for (let i = 0; i < PAGES; i++) {
        await engine.putPage(`notes/bulk-${i}`, { type: 'note', title: `Bulk ${i}`, compiled_truth: text(i) });
        if (chunked) await engine.upsertChunks(`notes/bulk-${i}`, [{ chunk_index: 0, chunk_text: text(i), chunk_source: 'compiled_truth' }]);
      }
      expect(await withEnv({ GBRAIN_EMBED_STALL_ABORT_SECONDS: WATCHDOG_S }, () => run(slow(engine)))).toBe(PAGES);
    } finally { await close(); }
  }, 120_000);
}
