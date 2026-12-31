import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { withRequestConfigSnapshot } from '../src/core/config-snapshot.ts';
import { operationsByName } from '../src/core/operations.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { withEnv } from './helpers/with-env.ts';

async function planMode(engine: Pick<BrainEngine, 'executeRaw'>): Promise<string> {
  return (await engine.executeRaw<{ mode: string }>(`SELECT current_setting('plan_cache_mode') AS mode`))[0]!.mode;
}

test('PGLite connects in force_generic_plan and transaction-local overrides restore the session mode', async () => {
  const engine = new PGLiteEngine();
  try {
    await engine.connect({ engine: 'pglite' });
    await engine.initSchema();
    expect(await planMode(engine)).toBe('force_generic_plan');
    const modes = await engine.transaction(async tx => {
      const start = await planMode(tx);
      await tx.executeRaw(`SET LOCAL plan_cache_mode = 'force_custom_plan'`);
      const custom = await planMode(tx);
      await tx.executeRaw(`SELECT set_config('plan_cache_mode', 'auto', true)`);
      const auto = await planMode(tx);
      return { start, custom, auto };
    });
    expect(modes).toEqual({ start: 'force_generic_plan', custom: 'force_custom_plan', auto: 'auto' });
    expect(await planMode(engine)).toBe('force_generic_plan');
  } finally {
    await engine.disconnect();
  }
}, 120_000);

test('GBRAIN_PGLITE_PLAN_CACHE_MODE=auto opts an open out of the generic default', async () => {
  const engine = await withEnv({ GBRAIN_PGLITE_PLAN_CACHE_MODE: 'auto' }, async () => {
    const e = new PGLiteEngine();
    await e.connect({ engine: 'pglite' });
    await e.initSchema();
    return e;
  });
  try {
    expect(await planMode(engine)).toBe('auto');
  } finally {
    await engine.disconnect();
  }
}, 120_000);

test('reconnect reapplies the PGLite session plan cache default', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-plan-cache-'));
  const databasePath = join(root, 'brain.pglite');
  const engine = new PGLiteEngine();
  try {
    await engine.connect({ engine: 'pglite', database_path: databasePath });
    await engine.initSchema();
    await engine.executeRaw(`SELECT set_config('plan_cache_mode', 'auto', false)`);
    expect(await planMode(engine)).toBe('auto');
    await engine.reconnect();
    expect(await planMode(engine)).toBe('force_generic_plan');
  } finally {
    await engine.disconnect().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);

test('generic, auto and custom session modes return the same query, search, recall, card and context_pack results', async () => {
  const engine = new PGLiteEngine();
  try {
    await engine.connect({ engine: 'pglite' });
    await engine.initSchema();
    await engine.putPage('people/alice-example', {
      type: 'person', title: 'Alice Example',
      compiled_truth: '# Alice Example\n\nAlice Example builds search infrastructure at Acme Example.',
    }, { sourceId: 'default' });
    await engine.putPage('projects/search-engine', {
      type: 'project', title: 'Search Engine',
      compiled_truth: '# Search Engine\n\nExample project notes about query planning and search latency.',
    }, { sourceId: 'default' });
    await engine.insertFact(
      { fact: 'Alice Example leads the search engine project at Acme Example.', kind: 'fact', entity_slug: 'people/alice-example', source: 'test' },
      { source_id: 'default' },
    );
    await engine.insertFact(
      { fact: 'Alice Example prefers generic query plans in PGLite.', kind: 'fact', entity_slug: 'people/alice-example', source: 'test' },
      { source_id: 'default' },
    );
    const ctx = {
      engine, remote: false, sourceId: 'default', config: { engine: 'pglite' },
      logger: { info() {}, warn() {}, error() {} }, dryRun: false,
    };
    const call = (op: string, params: Record<string, unknown>) =>
      withRequestConfigSnapshot(engine, () => operationsByName[op]!.handler(ctx as never, params as never));
    const snapshot = async () => JSON.parse(JSON.stringify({
      query: await call('query', { query: 'Alice Example search', limit: 10 }),
      search: await call('search', { query: 'Alice Example search', limit: 10 }),
      recall: await call('recall', { question: 'What does Alice Example lead?', entity: 'people/alice-example' }),
      context_pack: await call('context_pack', { entities: ['people/alice-example', 'projects/search-engine'], source_id: 'default' }),
      entity: await call('entity', { name: 'people/alice-example' }),
    }, (_key, value) => _key === 'latency_ms' ? undefined : value));
    let baseline: unknown;
    for (const mode of ['force_generic_plan', 'auto', 'force_custom_plan']) {
      await engine.executeRaw(`SELECT set_config('plan_cache_mode', $1, false)`, [mode]);
      const result = await snapshot();
      if (baseline === undefined) baseline = result;
      else expect(result).toEqual(baseline);
    }
  } finally {
    await engine.disconnect();
  }
}, 120_000);
