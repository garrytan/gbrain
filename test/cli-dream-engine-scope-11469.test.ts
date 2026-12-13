import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { createEngine } from '../src/core/engine-factory.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { run as runCliDream } from '../src/cli/commands/dream.ts';
import { runDream } from '../src/commands/dream.ts';
import type { CliDispatchContext } from '../src/cli/command-table.ts';
import { schemaVersionSeen } from '../src/core/migrate-pending.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { withLocalScope } from '../src/core/engine-scope-store.ts';
import { persistencePostgresTemplate } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

function unitVec(dim = 0): string {
  const arr = new Array<number>(1536).fill(0);
  arr[dim] = 1;
  return '[' + arr.join(',') + ']';
}

function runForegroundCliDream(
  homeDir: string,
  pgUrl: string | undefined,
  args: string[],
): { stdout: string; stderr: string; status: number } {
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    GBRAIN_HOME: homeDir,
    DATABASE_URL: pgUrl ?? '',
    GBRAIN_DATABASE_URL: pgUrl ?? '',
  };
  const result = spawnSync('bun', ['run', 'src/cli.ts', 'dream', ...args], {
    cwd: process.cwd(),
    encoding: 'utf8',
    env,
    timeout: 60_000,
  });
  return {
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    status: result.status ?? -1,
  };
}

async function seedWorldEntityAndFacts(
  engine: BrainEngine,
  opts: {
    sourceId: string;
    entitySlug: string;
    evidenceSlug: string | null;
    claim: string;
    entityVisibility?: 'world' | 'private';
    evidenceVisibility?: 'world' | 'private';
    createEvidencePage?: boolean;
    vecDim?: number;
  },
): Promise<void> {
  const {
    sourceId,
    entitySlug,
    evidenceSlug,
    claim,
    entityVisibility = 'world',
    evidenceVisibility = 'world',
    createEvidencePage = true,
    vecDim = 0,
  } = opts;

  await engine.putPage(entitySlug, {
    type: 'person',
    title: `Entity ${entitySlug}`,
    compiled_truth: `Profile for ${entitySlug}.`,
    timeline: '',
    frontmatter: entityVisibility === 'private' ? { visibility: 'private' } : {},
  }, { sourceId });

  if (evidenceSlug && createEvidencePage) {
    await engine.putPage(evidenceSlug, {
      type: 'note',
      title: `Evidence ${evidenceSlug}`,
      compiled_truth: `Evidence note for ${entitySlug}.`,
      timeline: '',
      frontmatter: evidenceVisibility === 'private' ? { visibility: 'private' } : {},
    }, { sourceId });
  }

  const vec = unitVec(vecDim);
  const hash = createHash('md5').update(claim).digest('hex');
  for (const daysAgo of [4, 3, 2]) {
    const validFrom = new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000).toISOString();
    await engine.executeRaw(
      `INSERT INTO facts (
         source_id, entity_slug, fact, kind, source, visibility, confidence,
         valid_from, embedding, embedded_at, embedding_model, embedded_text_hash,
         attributed_to, trust_tier, source_markdown_slug
       ) VALUES (
         $1, $2, $3, 'fact', 'test', 'world', 0.9,
         $4::timestamptz, $5::vector, $4::timestamptz, 'openai:text-embedding-3-large', $6,
         'user', 'user_confirmed', $7
       )`,
      [sourceId, entitySlug, claim, validFrom, vec, hash, evidenceSlug],
    );
  }
}

for (const backend of testBackends()) {
  describe(`foreground CLI dream engine scope (#11469) [${backend}]`, () => {
    let rootDir = '';
    let templatePgliteDir = '';
    let pgliteEngine: PGLiteEngine | null = null;
    let pgTemplate: Awaited<ReturnType<typeof persistencePostgresTemplate>> | null = null;

    beforeAll(async () => {
      rootDir = mkdtempSync(join(tmpdir(), `gbrain-dream-scope-${backend}-`));
      if (backend === 'postgres') {
        pgTemplate = await persistencePostgresTemplate(requirePostgresTestDatabase());
      } else {
        templatePgliteDir = join(rootDir, 'pglite-template');
        mkdirSync(templatePgliteDir, { recursive: true });
        pgliteEngine = new PGLiteEngine();
        await pgliteEngine.connect({ database_path: templatePgliteDir });
        await pgliteEngine.initSchema();
        await pgliteEngine.disconnect();
      }
    }, 120_000);

    afterAll(async () => {
      if (pgliteEngine) {
        await disposePersistenceConsumer(pgliteEngine).catch(() => {});
        await pgliteEngine.disconnect().catch(() => {});
      }
      await pgTemplate?.dispose();
      rmSync(rootDir, { recursive: true, force: true });
    });

    async function withTestBrain<T>(
      run: (ctx: {
        homeDir: string;
        pgUrl: string | undefined;
        seedWith: (fn: (eng: BrainEngine) => Promise<void>) => Promise<void>;
        readWith: <R>(fn: (eng: BrainEngine) => Promise<R>) => Promise<R>;
        openRawEngine: (opts: { migrate: boolean }) => Promise<BrainEngine>;
      }) => Promise<T>,
    ): Promise<T> {
      const homeDir = mkdtempSync(join(rootDir, 'home-'));
      mkdirSync(join(homeDir, '.gbrain'), { recursive: true });
      const configPath = join(homeDir, '.gbrain', 'config.json');

      if (backend === 'postgres') {
        const cloned = await pgTemplate!.clone();
        const pgUrl = new URL(requirePostgresTestDatabase());
        const [{ db }] = await cloned.engine.executeRaw<{ db: string }>('SELECT current_database() AS db');
        pgUrl.pathname = `/${db}`;
        const urlStr = pgUrl.toString();
        await cloned.engine.disconnect();
        writeFileSync(configPath, JSON.stringify({
          engine: 'postgres',
          database_url: urlStr,
          embedding_model: 'openai:text-embedding-3-large',
          embedding_dimensions: 1536,
        }));
        try {
          return await run({
            homeDir,
            pgUrl: urlStr,
            async seedWith(fn) {
              const eng = new PostgresEngine();
              await eng.connect({ database_url: urlStr, poolSize: 4 });
              try { await fn(eng); } finally { await eng.disconnect(); }
            },
            async readWith(fn) {
              const eng = new PostgresEngine();
              await eng.connect({ database_url: urlStr, poolSize: 4 });
              try { return await fn(eng); } finally { await eng.disconnect(); }
            },
            async openRawEngine(opts) {
              const eng = new PostgresEngine();
              await eng.connect({ database_url: urlStr, poolSize: 4 });
              if (opts.migrate) await eng.initSchema();
              return eng;
            },
          });
        } finally {
          await cloned.close();
          rmSync(homeDir, { recursive: true, force: true });
        }
      }

      const testPgliteDir = mkdtempSync(join(rootDir, 'pglite-run-'));
      cpSync(templatePgliteDir, testPgliteDir, { recursive: true });
      writeFileSync(configPath, JSON.stringify({
        engine: 'pglite',
        database_path: testPgliteDir,
        embedding_model: 'openai:text-embedding-3-large',
        embedding_dimensions: 1536,
      }));
      try {
        return await run({
          homeDir,
          pgUrl: undefined,
          async seedWith(fn) {
            const eng = await createEngine({ engine: 'pglite', database_path: testPgliteDir });
            await eng.connect({ database_path: testPgliteDir });
            try {
              await fn(eng);
            } finally {
              await disposePersistenceConsumer(eng).catch(() => {});
              await eng.disconnect();
            }
          },
          async readWith(fn) {
            const eng = await createEngine({ engine: 'pglite', database_path: testPgliteDir });
            await eng.connect({ database_path: testPgliteDir });
            try {
              return await fn(eng);
            } finally {
              await disposePersistenceConsumer(eng).catch(() => {});
              await eng.disconnect();
            }
          },
          async openRawEngine(opts) {
            const eng = await createEngine({ engine: 'pglite', database_path: testPgliteDir });
            await eng.connect({ database_path: testPgliteDir });
            if (opts.migrate) await eng.initSchema();
            return eng;
          },
        });
      } finally {
        rmSync(testPgliteDir, { recursive: true, force: true });
        rmSync(homeDir, { recursive: true, force: true });
      }
    }

    test('consolidates all 7 readable groups in brain when an unrelated empty imessage source exists, keeping source separation', async () => {
      await withTestBrain(async ({ homeDir, pgUrl, seedWith, readWith }) => {
        await seedWith(async setupEng => {
          await setupEng.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
          await setupEng.setConfig('sync.write_through', 'false');
          await setupEng.setConfig('access.owner_member', 'alice-example');
          await setupEng.executeRaw(
            `INSERT INTO sources (id, name, config) VALUES
              ('brain', 'brain', '{}'::jsonb),
              ('imsg-empty', 'imsg-empty', '{"kind":"imessage"}'::jsonb),
              ('other-source', 'other-source', '{}'::jsonb)
             ON CONFLICT (id) DO NOTHING`,
          );

          for (let i = 1; i <= 7; i++) {
            await seedWorldEntityAndFacts(setupEng, {
              sourceId: 'brain',
              entitySlug: `people/alice-example-${i}`,
              evidenceSlug: `notes/evidence-${i}`,
              claim: `Acme milestone ${i} launches next quarter`,
              vecDim: i,
            });
          }
          await seedWorldEntityAndFacts(setupEng, {
            sourceId: 'other-source',
            entitySlug: 'people/other-example',
            evidenceSlug: 'notes/other-evidence',
            claim: 'Widget-co maintains an independent schedule',
            vecDim: 9,
          });
          await setupEng.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
        });

        const res = runForegroundCliDream(homeDir, pgUrl, ['--source', 'brain', '--phase', 'consolidate', '--once', '--json']);
        expect(res.status).toBe(0);
        const report = JSON.parse(res.stdout) as {
          status: string;
          phases: Array<{ phase: string; status: string; details: Record<string, unknown> }>;
        };
        const consolidate = report.phases.find(p => p.phase === 'consolidate');
        expect(consolidate).toBeDefined();
        expect(consolidate!.status).toBe('ok');
        expect(consolidate!.details.takes_written).toBe(7);
        expect(consolidate!.details.facts_consolidated).toBe(21);
        expect(consolidate!.details.buckets_failed ?? 0).toBe(0);

        await readWith(async verifyEng => {
          const brainTakes = await verifyEng.executeRaw<{ slug: string; claim: string }>(
            `SELECT p.slug, t.claim FROM takes t JOIN pages p ON p.id = t.page_id WHERE p.source_id = 'brain' ORDER BY p.slug`,
          );
          expect(brainTakes).toHaveLength(7);

          const brainFacts = await verifyEng.executeRaw<{ consolidated: number; total: number }>(
            `SELECT COUNT(*) FILTER (WHERE consolidated_at IS NOT NULL AND consolidated_into IS NOT NULL)::int AS consolidated,
                    COUNT(*)::int AS total
               FROM facts WHERE source_id = 'brain'`,
          );
          expect(brainFacts[0]).toEqual({ consolidated: 21, total: 21 });

          const otherTakes = await verifyEng.executeRaw<{ count: number }>(
            `SELECT COUNT(*)::int AS count FROM takes t JOIN pages p ON p.id = t.page_id WHERE p.source_id = 'other-source'`,
          );
          expect(otherTakes[0]!.count).toBe(0);
          const otherConsolidated = await verifyEng.executeRaw<{ count: number }>(
            `SELECT COUNT(*)::int AS count FROM facts WHERE source_id = 'other-source' AND consolidated_at IS NOT NULL`,
          );
          expect(otherConsolidated[0]!.count).toBe(0);
        });
      });
    }, 120_000);

    test('preserves excludePrivate and missing-evidence page_not_found blocks alongside an owner_only source', async () => {
      await withTestBrain(async ({ homeDir, pgUrl, seedWith, readWith }) => {
        await seedWith(async setupEng => {
          await setupEng.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
          await setupEng.setConfig('sync.write_through', 'false');
          await setupEng.setConfig('access.owner_member', 'alice-example');
          await setupEng.executeRaw(
            `INSERT INTO sources (id, name, config) VALUES
              ('brain', 'brain', '{}'::jsonb),
              ('vault-owner-only', 'vault-owner-only', '{"owner_only":true}'::jsonb)
             ON CONFLICT (id) DO NOTHING`,
          );

          await seedWorldEntityAndFacts(setupEng, {
            sourceId: 'brain',
            entitySlug: 'people/world-ok',
            evidenceSlug: 'notes/world-evidence',
            claim: 'Acme ships quarterly roadmap updates',
            vecDim: 1,
          });
          await seedWorldEntityAndFacts(setupEng, {
            sourceId: 'brain',
            entitySlug: 'people/private-dest',
            evidenceSlug: 'notes/world-evidence-for-priv-dest',
            claim: 'Private destination should never receive a take',
            entityVisibility: 'private',
            vecDim: 2,
          });
          await seedWorldEntityAndFacts(setupEng, {
            sourceId: 'brain',
            entitySlug: 'people/world-with-private-evidence',
            evidenceSlug: 'notes/private-evidence',
            claim: 'Private evidence must block consolidation',
            evidenceVisibility: 'private',
            vecDim: 3,
          });
          await seedWorldEntityAndFacts(setupEng, {
            sourceId: 'brain',
            entitySlug: 'people/world-with-missing-evidence',
            evidenceSlug: 'notes/deleted-or-missing-evidence',
            claim: 'Missing evidence must block consolidation',
            createEvidencePage: false,
            vecDim: 4,
          });
          await setupEng.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
        });

        const res = runForegroundCliDream(homeDir, pgUrl, ['--source', 'brain', '--phase', 'consolidate', '--once', '--json']);
        const parsed = JSON.parse(res.stdout) as {
          phases: Array<{ phase: string; status: string; details: Record<string, unknown> }>;
        };
        const consolidate = parsed.phases.find(p => p.phase === 'consolidate');
        expect(consolidate).toBeDefined();
        expect(consolidate!.details.takes_written).toBe(1);
        expect(consolidate!.details.facts_consolidated).toBe(3);
        expect(consolidate!.details.buckets_failed).toBe(3);
        const failures = (consolidate!.details.bucket_failures ?? []) as Array<{ entity_slug: string; code: string }>;
        expect(failures.map(f => f.entity_slug).sort()).toEqual([
          'people/private-dest',
          'people/world-with-missing-evidence',
          'people/world-with-private-evidence',
        ]);
        expect(failures.every(f => f.code === 'page_not_found')).toBe(true);

        await readWith(async verifyEng => {
          const takes = await verifyEng.executeRaw<{ slug: string }>(
            `SELECT p.slug FROM takes t JOIN pages p ON p.id = t.page_id WHERE p.source_id = 'brain' ORDER BY p.slug`,
          );
          expect(takes.map(t => t.slug)).toEqual(['people/world-ok']);
        });
      });
    }, 120_000);

    test('unknown-schema engine and unscoped runDream both fail closed when an owner_only source exists', async () => {
      await withTestBrain(async ({ homeDir, pgUrl, seedWith, readWith, openRawEngine }) => {
        await seedWith(async setupEng => {
          await setupEng.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
          await setupEng.setConfig('sync.write_through', 'false');
          await setupEng.executeRaw(
            `INSERT INTO sources (id, name, config) VALUES
              ('brain', 'brain', '{}'::jsonb),
              ('vault-owner-only', 'vault-owner-only', '{"owner_only":true}'::jsonb)
             ON CONFLICT (id) DO NOTHING`,
          );
          await seedWorldEntityAndFacts(setupEng, {
            sourceId: 'brain',
            entitySlug: 'people/schema-guard',
            evidenceSlug: 'notes/schema-guard-evidence',
            claim: 'Schema guard verifies unknown-schema refusal',
            vecDim: 5,
          });
          await setupEng.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
        });

        await withEnv(
          {
            GBRAIN_HOME: homeDir,
            DATABASE_URL: pgUrl ?? '',
            GBRAIN_DATABASE_URL: pgUrl ?? '',
          },
          async () => {
            const origLog = console.log;
            let capturedJson = '';
            const captureLogs = () => {
              capturedJson = '';
              console.log = (...args: unknown[]) => {
                capturedJson += args.map(String).join(' ') + '\n';
              };
            };

            try {
              // Control A: engine whose schema version is truly unknown (fresh connect without initSchema/hasPendingMigrations)
              const unknownSchemaEng = await openRawEngine({ migrate: false });
              expect(schemaVersionSeen(unknownSchemaEng)).toBeUndefined();
              captureLogs();
              const unknownCtx: CliDispatchContext = {
                connectEngine: async () => unknownSchemaEng,
                dbMarkerBrainId: () => undefined,
                SELECTED_CONFIG_BY_ENGINE: new WeakMap(),
                cliModuleUrl: import.meta.url,
              };
              try {
                await withLocalScope(() => runCliDream(['--source', 'brain', '--phase', 'consolidate', '--once', '--json'], unknownCtx));
              } finally {
                console.log = origLog;
                await disposePersistenceConsumer(unknownSchemaEng).catch(() => {});
                await unknownSchemaEng.disconnect().catch(() => {});
              }
              const docA = JSON.parse(capturedJson) as {
                phases: Array<{ phase: string; details: { takes_written?: number; buckets_failed?: number; bucket_failures?: Array<{ code: string }> } }>;
              };
              const phaseA = docA.phases.find(p => p.phase === 'consolidate')!;
              expect(phaseA.details.takes_written).toBe(0);
              expect(phaseA.details.buckets_failed).toBe(1);
              expect(phaseA.details.bucket_failures?.[0]?.code).toBe('page_not_found');

              // Control B: known-schema engine called via runDream WITHOUT withEngineScope (unscoped control) still fails closed
              const knownEng = await openRawEngine({ migrate: true });
              expect(typeof schemaVersionSeen(knownEng)).toBe('number');
              captureLogs();
              try {
                await withLocalScope(() => runDream(knownEng, ['--source', 'brain', '--phase', 'consolidate', '--once', '--json']));
              } finally {
                console.log = origLog;
                await disposePersistenceConsumer(knownEng).catch(() => {});
              }
              const docB = JSON.parse(capturedJson) as {
                phases: Array<{ phase: string; details: { takes_written?: number; buckets_failed?: number; bucket_failures?: Array<{ code: string }> } }>;
              };
              const phaseB = docB.phases.find(p => p.phase === 'consolidate')!;
              expect(phaseB.details.takes_written).toBe(0);
              expect(phaseB.details.buckets_failed).toBe(1);
              expect(phaseB.details.bucket_failures?.[0]?.code).toBe('page_not_found');

              const takesBefore = await knownEng.executeRaw<{ count: number }>(
                `SELECT COUNT(*)::int AS count FROM takes t JOIN pages p ON p.id = t.page_id WHERE p.source_id = 'brain'`,
              );
              expect(takesBefore[0]!.count).toBe(0);

              // Positive arm: src/cli/commands/dream.ts run() with known-schema engine commits cleanly
              captureLogs();
              const knownCtx: CliDispatchContext = {
                connectEngine: async () => knownEng,
                dbMarkerBrainId: () => undefined,
                SELECTED_CONFIG_BY_ENGINE: new WeakMap(),
                cliModuleUrl: import.meta.url,
              };
              try {
                await withLocalScope(() => runCliDream(['--source', 'brain', '--phase', 'consolidate', '--once', '--json'], knownCtx));
              } finally {
                console.log = origLog;
                await disposePersistenceConsumer(knownEng).catch(() => {});
                await knownEng.disconnect().catch(() => {});
              }
              const docC = JSON.parse(capturedJson) as {
                phases: Array<{ phase: string; status: string; details: { takes_written?: number; facts_consolidated?: number } }>;
              };
              const phaseC = docC.phases.find(p => p.phase === 'consolidate')!;
              expect(phaseC.status).toBe('ok');
              expect(phaseC.details.takes_written).toBe(1);
              expect(phaseC.details.facts_consolidated).toBe(3);
            } finally {
              console.log = origLog;
            }
          },
        );

        await readWith(async verifyEng => {
          const takesAfter = await verifyEng.executeRaw<{ slug: string }>(
            `SELECT p.slug FROM takes t JOIN pages p ON p.id = t.page_id WHERE p.source_id = 'brain'`,
          );
          expect(takesAfter.map(t => t.slug)).toEqual(['people/schema-guard']);
        });
      });
    }, 120_000);
  });
}
