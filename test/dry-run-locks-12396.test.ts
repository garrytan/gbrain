/**
 * #12396: `extract-conversation-facts --dry-run` and `enrich --dry-run` skip per-page
 * DB locks so read-only engine enforcement (#12116) does not fail every page.
 *
 * 1. Protects: running both commands in `dryRun: true` mode against `createReadOnlyEngine`
 *    produces the exact same preview counts as on a writable engine, with zero failed pages
 *    and zero rows written to `gbrain_cycle_locks`.
 * 2. Fails when: either command still calls `withRefreshingLock` during `dryRun: true`,
 *    causing ReadOnlyEngineViolationError on `acquireCycleLock`.
 * 3. Runs against BOTH PGLite and isolated Docker Postgres (when DATABASE_URL is set).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { createReadOnlyEngine } from '../src/core/read-only-engine.ts';
import { runExtractConversationFactsCore } from '../src/commands/extract-conversation-facts.ts';
import { runEnrichCore } from '../src/commands/enrich.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

const tmpHome = mkdtempSync(join(tmpdir(), 'gbrain-dry-run-locks-12396-'));
const engines: BrainEngine[] = [];
let closePostgres: (() => Promise<void>) | undefined;
let seq = 0;

beforeAll(async () => {
  await withEnv({ GBRAIN_HOME: tmpHome, GBRAIN_PGLITE_SNAPSHOT: undefined }, async () => {
    const lite = new PGLiteEngine();
    await lite.connect({});
    await lite.initSchema();
    engines.push(lite);

    if (process.env.DATABASE_URL) {
      const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL);
      engines.push(pg.engine);
      closePostgres = pg.close;
    }
  });
}, 180_000);

afterAll(async () => {
  await engines[0]?.disconnect();
  await closePostgres?.();
  rmSync(tmpHome, { recursive: true, force: true });
});

async function seedDryRunCorpus(engine: BrainEngine, sourceId: string): Promise<void> {
  await engine.executeRaw(
    "INSERT INTO sources (id, name, config) VALUES ($1, $1, '{}'::jsonb) ON CONFLICT (id) DO NOTHING",
    [sourceId],
  );
  const convBody = [
    '**Alice Example** (2026-10-01 9:00 AM): The widget launch moves to November.',
    '**Bob Example** (2026-10-01 9:01 AM): Agreed, I will tell Acme Example about the schedule.',
    '**Alice Example** (2026-10-01 9:02 AM): Please also book the design review next Tuesday.',
  ].join('\n');

  await engine.putPage('conversations/team-sync', {
    type: 'conversation',
    title: 'Team sync',
    compiled_truth: convBody,
  }, { sourceId });

  await engine.putPage('people/alice-example', {
    type: 'person',
    title: 'Alice Example',
    compiled_truth: 'Alice Example runs the widget programme.',
  }, { sourceId });

  await engine.addLink(
    'conversations/team-sync',
    'people/alice-example',
    'Alice Example runs the widget launch and design review at Acme Example.',
    'mentions',
    undefined,
    undefined,
    undefined,
    { fromSourceId: sourceId, toSourceId: sourceId },
  );
  await engine.executeRaw(
    `INSERT INTO facts (source_id, entity_slug, fact, context, confidence, source, visibility)
     VALUES ($1, $2, $3, $4, 0.95, 'chat', 'world'),
            ($1, $2, $5, $6, 0.95, 'chat', 'world')`,
    [
      sourceId,
      'people/alice-example',
      'Alice Example leads the Acme Example widget programme scheduled for November.',
      'Stated during the October team sync with Bob Example regarding launch timelines and review scheduling.',
      'Alice Example owns the design review milestone and coordinates deliverables with Acme Example stakeholders.',
      'Additional verified context from team sync notes documenting ownership across engineering and partner teams.',
    ],
  );
}

for (const backend of ['pglite', 'postgres'] as const) {
  const engineOf = () => engines.find((e) => e.kind === backend)!;

  describe('[' + backend + '] #12396 dry-run preview skips per-page locks on read-only engine', () => {
    test.skipIf(backend === 'postgres' && !process.env.DATABASE_URL)(
      'extract-conversation-facts --dry-run matches writable preview on read-only engine with 0 failed pages and 0 locks',
      async () => {
        const engine = engineOf();
        const sourceId = 'ecf-dr-' + backend + '-' + (++seq);
        await seedDryRunCorpus(engine, sourceId);

        const writableRes = await runExtractConversationFactsCore(engine, {
          sourceId,
          dryRun: true,
        });
        const roEngine = createReadOnlyEngine(engine, 'connect:read_only');
        const roRes = await runExtractConversationFactsCore(roEngine, {
          sourceId,
          dryRun: true,
        });

        expect(roRes.pages_failed).toBe(0);
        expect(roRes.failed_pages).toEqual([]);
        expect(roRes.pages_processed).toBe(1);
        expect(roRes.segments_processed).toBeGreaterThanOrEqual(1);
        expect(roRes.pages_processed).toBe(writableRes.pages_processed);
        expect(roRes.segments_processed).toBe(writableRes.segments_processed);

        const locks = await engine.executeRaw<{ id: string }>(
          'SELECT id FROM gbrain_cycle_locks WHERE id LIKE $1',
          ['%:' + sourceId + ':%'],
        );
        expect(locks).toEqual([]);
      },
    );

    test.skipIf(backend === 'postgres' && !process.env.DATABASE_URL)(
      'enrich --dry-run matches writable preview on read-only engine with 0 failed pages and 0 locks',
      async () => {
        const engine = engineOf();
        const sourceId = 'enr-dr-' + backend + '-' + (++seq);
        await seedDryRunCorpus(engine, sourceId);

        const writableRes = await runEnrichCore(engine, {
          sourceId,
          dryRun: true,
          minContextChars: 40,
        });
        const roEngine = createReadOnlyEngine(engine, 'connect:read_only');
        const roRes = await runEnrichCore(roEngine, {
          sourceId,
          dryRun: true,
          minContextChars: 40,
        });

        expect(roRes.pages_failed).toBe(0);
        expect(roRes.candidates_considered).toBeGreaterThanOrEqual(1);
        expect(roRes.would_enrich).toBeGreaterThanOrEqual(1);
        expect(roRes.would_enrich).toBe(writableRes.would_enrich);
        expect(roRes.candidates_considered).toBe(writableRes.candidates_considered);

        const locks = await engine.executeRaw<{ id: string }>(
          'SELECT id FROM gbrain_cycle_locks WHERE id LIKE $1',
          ['enrich:' + sourceId + ':%'],
        );
        expect(locks).toEqual([]);
      },
    );

    test.skipIf(backend === 'postgres' && !process.env.DATABASE_URL)(
      'real (non-dry-run) runs still require acquiring the per-page lock (refused by read-only engine)',
      async () => {
        const engine = engineOf();
        const sourceId = 'real-lock-' + backend + '-' + (++seq);
        await seedDryRunCorpus(engine, sourceId);
        const roEngine = createReadOnlyEngine(engine, 'connect:read_only');

        const ecfReal = await runExtractConversationFactsCore(roEngine, {
          sourceId,
          dryRun: false,
          extractor: async () => [],
        });
        expect(ecfReal.pages_failed).toBeGreaterThanOrEqual(1);
        expect(ecfReal.failed_pages.some((f) => f.error.includes('acquireCycleLock'))).toBe(true);

        const enrichReal = await runEnrichCore(roEngine, {
          sourceId,
          dryRun: false,
          minContextChars: 40,
          synthesizeFn: async () => 'SKIP',
        });
        expect(enrichReal.pages_failed).toBeGreaterThanOrEqual(1);
      },
    );
  });
}
