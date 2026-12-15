/**
 * Dec-14 outside small-fix wave (DB-backed doctor regressions, PGLite + Postgres parity):
 *   - #11666: conversation_format_coverage reports unknown health when a capped window hides eligible pages
 *   - #11537: embedding_env_override warns comparison unknown when a DB config value is missing
 *   - #11662: sync_soak_counters keeps connection=ok when op_checkpoints is unreadable
 *   - #11543: partial frontmatter scans suggest gbrain doctor --only <check> --budget-ms 0 alongside GBRAIN_DOCTOR_FM_TIMEOUT_MS
 *   - #11669: calibration_freshness compares exact elapsed ms against the 7-day limit
 *   - #11663: fence-only git_held_files maps to fences repair rather than frontmatter in remediation plans
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { buildChecks, type Check } from '../src/commands/doctor.ts';
import { REQUIRE_PARSEABLE_FLAG_CONFIG_KEY } from '../src/core/facts/conversation-types.ts';
import { computeConversationFormatCoverageCheck } from '../src/commands/doctor/checks/conversation-coverage.ts';
import { checkEmbeddingEnvOverride } from '../src/commands/doctor/checks/search-eval.ts';
import { frontmatterEntry } from '../src/commands/doctor/checks/content-quality.ts';
import { checkCalibrationFreshness } from '../src/commands/doctor/checks/calibration.ts';
import { gitHeldFilesCheck } from '../src/commands/doctor/checks/git-holds.ts';
import { projectionResidentEntry } from '../src/commands/doctor/checks/projection-readiness.ts';
import { pgvectorEntry } from '../src/commands/doctor/checks/schema-health.ts';
import { runDoctorRegistry } from '../src/commands/doctor/registry.ts';
import { runRemediationPlan } from '../src/commands/doctor/remediate.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { capture } from './helpers/wave-scenarios.ts';

const backends = testBackends();
const scratchRoot = mkdtempSync(join(tmpdir(), 'gbrain-dec14-wave-db-'));
const noProgress = new Proxy({}, { get: () => () => undefined }) as DoctorContext['progress'];

const git = (root: string, ...args: string[]) =>
  execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const MALFORMED_TAKES_FILE = [
  '---',
  'title: Synthetic Fence Hold',
  '---',
  'A synthetic page with a malformed takes fence.',
  '',
  '<!--- gbrain:takes:begin -->',
  '| # | claim | kind | who | weight | since | source |',
  '|---|---|---|---|---|---|---|',
  '| 1 | Synthetic claim | take | Alice Example | 0.7 | 2026-01 | chat |',
  '<!--- gbrain:takes:end -->',
  '',
].join('\n');

afterAll(() => {
  rmSync(scratchRoot, { recursive: true, force: true });
});

for (const backend of backends) {
  describe(`[${backend}] Dec-14 outside small-fix wave (DB-backed doctor checks)`, () => {
    let engine: BrainEngine;
    let closeEngine: () => Promise<void>;

    beforeAll(async () => {
      if (backend === 'pglite') {
        const pgLite = new PGLiteEngine();
        await pgLite.connect({});
        await pgLite.initSchema();
        engine = pgLite;
        closeEngine = async () => {
          await disposePersistenceConsumer(pgLite);
          await pgLite.disconnect();
        };
      } else {
        const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = pg.engine;
        closeEngine = async () => {
          await disposePersistenceConsumer(pg.engine);
          await pg.close();
        };
      }
    }, 120_000);

    afterAll(async () => {
      await closeEngine();
    });

    test('#11666 conversation_format_coverage reports unknown when 50 excluded or strict-mode unflagged meetings hide an older eligible meeting', async () => {
      await engine.executeRaw("DELETE FROM pages WHERE type = 'meeting'");
      await engine.setConfig(REQUIRE_PARSEABLE_FLAG_CONFIG_KEY, 'true');
      try {
        await engine.executeRaw(
          `INSERT INTO pages (slug, type, title, compiled_truth, frontmatter, updated_at)
           SELECT 'meetings/unflagged-' || i, 'meeting', 'Unflagged ' || i, 'Summary only.',
                  '{}'::jsonb,
                  now() - ((50 - i) || ' seconds')::interval
           FROM generate_series(1, 49) i`,
        );
        const underCap = await computeConversationFormatCoverageCheck(engine);
        expect(underCap.status).toBe('ok');

        await engine.executeRaw(
          `INSERT INTO pages (slug, type, title, compiled_truth, frontmatter, updated_at)
           VALUES
             ('meetings/unflagged-50', 'meeting', 'Unflagged 50', 'Summary only.', '{}'::jsonb, now() + interval '1 second'),
             ('meetings/older-eligible', 'meeting', 'Older Eligible', 'Alice: hello\nBob: hi', '{"conversation_parseable": true}'::jsonb, now() - interval '1 day')`,
        );
        const capped = await computeConversationFormatCoverageCheck(engine);
        expect(capped).toMatchObject({
          name: 'conversation_format_coverage',
          status: 'warn',
          details: { health: 'unknown', reason: 'bound', bound: 'sample', exact: false, sampled: 0, limit: 50 },
        });
      } finally {
        await engine.executeRaw("DELETE FROM pages WHERE type = 'meeting'");
        await engine.unsetConfig(REQUIRE_PARSEABLE_FLAG_CONFIG_KEY);
      }
    });

    test('#11537 embedding_env_override warns comparison unknown when DB config value is missing', async () => {
      const savedModel = await engine.getConfig('embedding_model');
      const savedDim = await engine.getConfig('embedding_dimensions');
      try {
        await engine.executeRaw("DELETE FROM config WHERE key = 'embedding_dimensions'");
        const missingDim = await withEnv(
          { GBRAIN_EMBEDDING_MODEL: undefined, GBRAIN_EMBEDDING_DIMENSIONS: '1536' },
          () => checkEmbeddingEnvOverride(engine),
        );
        expect(missingDim.status).toBe('warn');
        expect(missingDim.message).not.toContain('agree');
        expect(missingDim.message).toContain('embedding_dimensions');
        expect(missingDim.details).toMatchObject({ health: 'unknown', unknown: ['embedding_dimensions'] });

        await engine.executeRaw("DELETE FROM config WHERE key = 'embedding_model'");
        const missingModel = await withEnv(
          { GBRAIN_EMBEDDING_MODEL: 'example-embed-1', GBRAIN_EMBEDDING_DIMENSIONS: undefined },
          () => checkEmbeddingEnvOverride(engine),
        );
        expect(missingModel.status).toBe('warn');
        expect(missingModel.message).not.toContain('agree');
        expect(missingModel.message).toContain('embedding_model');
        expect(missingModel.details).toMatchObject({ health: 'unknown', unknown: ['embedding_model'] });

        await engine.setConfig('embedding_model', 'stored-embed-1');
        const mixed = await withEnv(
          { GBRAIN_EMBEDDING_MODEL: 'override-embed-2', GBRAIN_EMBEDDING_DIMENSIONS: '1536' },
          () => checkEmbeddingEnvOverride(engine),
        );
        expect(mixed.status).toBe('warn');
        expect(mixed.details).toMatchObject({
          mismatches: [{ key: 'GBRAIN_EMBEDDING_MODEL', env: 'override-embed-2', db: 'stored-embed-1' }],
          unknown: ['embedding_dimensions'],
        });

        await engine.setConfig('embedding_dimensions', '1536');
        const agreeing = await withEnv(
          { GBRAIN_EMBEDDING_MODEL: undefined, GBRAIN_EMBEDDING_DIMENSIONS: '1536' },
          () => checkEmbeddingEnvOverride(engine),
        );
        expect(agreeing.status).toBe('ok');
      } finally {
        if (savedModel !== null) await engine.setConfig('embedding_model', savedModel);
        else await engine.unsetConfig('embedding_model');
        if (savedDim !== null) await engine.setConfig('embedding_dimensions', savedDim);
        else await engine.unsetConfig('embedding_dimensions');
      }
    });

    test('#11543 partial frontmatter scan names --budget-ms 0 alongside GBRAIN_DOCTOR_FM_TIMEOUT_MS and passes without deadline', async () => {
      const folder = mkdtempSync(join(scratchRoot, 'fm-retry-'));
      const sourceId = `fm-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      await engine.executeRaw('INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)', [sourceId, folder]);
      try {
        const makeCtx = (entryDeadlineAt?: number) => ({
          engine,
          args: ['--json'],
          jsonOutput: true,
          fastMode: false,
          doFix: false,
          dryRun: false,
          scope: 'brain',
          orphanRatioSourceId: undefined,
          progress: noProgress,
          skillsDirResolution: { dir: null, source: 'none' },
          skillsDir: null,
          autoFixReport: null,
          schemaVersion: 0,
          connectionFailed: false,
          only: null,
          tier: 'standard',
          entryDeadlineAt,
        } as unknown as DoctorContext);

        const partialChecks = await withEnv({ GBRAIN_DOCTOR_FM_TIMEOUT_MS: '60000' }, () =>
          frontmatterEntry.run(makeCtx(Date.now() - 1)),
        ) as Check[];
        for (const name of ['frontmatter_integrity', 'frontmatter_repairable']) {
          const check = partialChecks.find(c => c.name === name);
          expect(check?.status).toBe('warn');
          expect(check!.message).toContain(`gbrain doctor --only ${name} --budget-ms 0`);
          expect(check!.message).toContain('GBRAIN_DOCTOR_FM_TIMEOUT_MS');
        }

        const cleanChecks = await withEnv({ GBRAIN_DOCTOR_FM_TIMEOUT_MS: '60000' }, () =>
          frontmatterEntry.run(makeCtx(undefined)),
        ) as Check[];
        for (const name of ['frontmatter_integrity', 'frontmatter_repairable']) {
          expect(cleanChecks.find(c => c.name === name)?.status).toBe('ok');
        }
      } finally {
        await engine.executeRaw('DELETE FROM sources WHERE id = $1', [sourceId]);
      }
    });

    test('#11669 calibration_freshness warns at 180h (7.5d) and stays ok at 166h', async () => {
      const holder = 'self';
      await engine.executeRaw('DELETE FROM calibration_profiles WHERE holder = $1', [holder]);
      try {
        await engine.executeRaw(
          `INSERT INTO calibration_profiles (source_id, holder, generated_at, total_resolved, domain_scorecards, pattern_statements, voice_gate_passed, voice_gate_attempts, active_bias_tags, model_id)
           VALUES ('default', $1, now() - interval '180 hours', 5, '{}'::jsonb, ARRAY[]::text[], true, 1, ARRAY[]::text[], 'synthetic-test')`,
          [holder],
        );
        const stale = await checkCalibrationFreshness(engine, { remote: false });
        expect(stale.status).toBe('warn');
        expect(stale.message).toContain('stale at >7d');

        await engine.executeRaw(
          `UPDATE calibration_profiles SET generated_at = now() - interval '166 hours' WHERE holder = $1`,
          [holder],
        );
        const fresh = await checkCalibrationFreshness(engine, { remote: false });
        expect(fresh.status).toBe('ok');
      } finally {
        await engine.executeRaw('DELETE FROM calibration_profiles WHERE holder = $1', [holder]);
      }
    });

    test('#11663 fence-only git_held_files plans fences repair, not frontmatter, in doctor --remediation-plan', async () => {
      const home = mkdtempSync(join(scratchRoot, 'fence-hold-home-'));
      const sourceId = `fh-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const root = join(home, sourceId);
      mkdirSync(join(root, 'notes'), { recursive: true });
      git(root, 'init', '-q');
      git(root, 'config', 'user.name', 'Example');
      git(root, 'config', 'user.email', 'example@example.invalid');
      writeFileSync(join(root, 'notes/fence-only.md'), MALFORMED_TAKES_FILE);
      git(root, 'add', '-A');
      git(root, 'commit', '-qm', 'add malformed fence file');

      await withEnv({ GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home }, async () => {
        try {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
          await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{}')", [sourceId, root]);
          await claimWorktree(engine, sourceId, root);
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
          const syncRes = await performManagedSync(engine, { sourceId, noPull: true, noEmbed: true, noExtract: true });
          expect(syncRes.held_count).toBe(1);

          const heldCheck = await gitHeldFilesCheck(engine, [sourceId]);
          expect(heldCheck.status).toBe('warn');
          expect(heldCheck.details).toMatchObject({ held: 1, fences: 1 });

          const planJson = JSON.parse(
            (await capture(() => runRemediationPlan(engine, ['--remediation-plan', '--no-embed', '--json']))).out,
          ) as { findings: Array<{ check_id: string; class: string; repair_kind?: string; command?: string }> };
          const gitFinding = planJson.findings.find(f => f.check_id === 'git_held_files');
          expect(gitFinding).toBeDefined();
          expect(gitFinding!.repair_kind).toBe('fences');
          expect(gitFinding!.class).not.toBe('explicit_kind_required');
          expect(gitFinding!.command ?? '').not.toContain('repair frontmatter');
        } finally {
          await disposePersistenceConsumer(engine);
          await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
          await engine.executeRaw('DELETE FROM op_checkpoints');
          await engine.executeRaw('DELETE FROM sources WHERE id = $1', [sourceId]);
        }
      });
    }, 180_000);

    test('#11673 quick tier after standard skips inapplicable projectionResidentEntry without doctor_last_known warning or duplicate last-known', async () => {
      const ctxFor = (tier: 'standard' | 'quick'): DoctorContext => ({
        engine,
        args: ['--tier', tier, '--json'],
        jsonOutput: true,
        fastMode: false,
        doFix: false,
        dryRun: false,
        scope: 'brain',
        orphanRatioSourceId: undefined,
        progress: noProgress,
        skillsDirResolution: { dir: null, source: 'none' },
        skillsDir: null,
        autoFixReport: null,
        schemaVersion: 0,
        connectionFailed: false,
        only: null,
        tier,
        lastKnown: 'cli',
      } as unknown as DoctorContext);

      await engine.executeRaw('DELETE FROM op_checkpoints');
      try {
        await runDoctorRegistry(ctxFor('standard'), [projectionResidentEntry, pgvectorEntry]);
        const quick = await runDoctorRegistry(ctxFor('quick'), [projectionResidentEntry, pgvectorEntry]);
        expect(quick.find(c => c.name === 'doctor_last_known')).toBeUndefined();
        expect(quick.filter(c => c.name === 'text_projection_readiness')).toHaveLength(1);
      } finally {
        await engine.executeRaw('DELETE FROM op_checkpoints');
      }
    }, 60_000);

  });

  describe(`[${backend}] #11662 sync_soak_counters isolated schema drop`, () => {
    let isolatedEngine: BrainEngine;
    let closeIsolated: () => Promise<void>;

    beforeAll(async () => {
      if (backend === 'pglite') {
        const pgLite = new PGLiteEngine();
        await pgLite.connect({});
        await pgLite.initSchema();
        isolatedEngine = pgLite;
        closeIsolated = async () => {
          await disposePersistenceConsumer(pgLite);
          await pgLite.disconnect();
        };
      } else {
        const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        isolatedEngine = pg.engine;
        closeIsolated = async () => {
          await disposePersistenceConsumer(pg.engine);
          await pg.close();
        };
      }
    }, 120_000);

    afterAll(async () => {
      await closeIsolated();
    });

    test('#11662 unreadable op_checkpoints reports sync_soak_counters unknown without losing connection=ok', async () => {
      const args = ['--only', 'connection,sync_soak_counters', '--budget-ms', '0', '--json'];
      const before = await buildChecks(isolatedEngine, args);
      expect(before.find(c => c.name === 'connection')?.status).toBe('ok');
      expect(before.find(c => c.name === 'sync_soak_counters')?.status).toBe('ok');

      await isolatedEngine.executeRaw('DROP TABLE op_checkpoints CASCADE');
      const after = await buildChecks(isolatedEngine, args);
      expect(after.find(c => c.name === 'connection')?.status).toBe('ok');
      expect(after.find(c => c.name === 'sync_soak_counters')).toMatchObject({
        status: 'warn',
        details: { health: 'unknown' },
      });
    }, 120_000);
  });
}
