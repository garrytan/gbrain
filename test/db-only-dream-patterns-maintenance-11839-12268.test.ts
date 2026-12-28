/**
 * Regression suite for #11839 (superseding #11842) and #12268:
 *  - prepared-maintenance: unbound DB-only sources (no_repo_configured and
 *    connector_database) succeed even when --dir is supplied, refuse if a
 *    canonical worktree binding is claimed after preflight, and preserve every
 *    managed-checkout owner/root refusal.
 *  - cycle + patterns: brainDir: null runs patterns database-only for DB-only
 *    and connector sources (both runPatternsPass and retryPendingAppends),
 *    skips unmanaged reverseWriteRefs cleanly, and mirrors synthesize.ts's
 *    no_brain_dir guard for checkout-backed sources.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runCycle } from '../src/core/cycle.ts';
import { runLintCore } from '../src/commands/lint.ts';
import { runPhasePatterns } from '../src/core/cycle/patterns.ts';
import * as derivedWriteThrough from '../src/core/cycle/derived-write-through.ts';
import {
  maintenancePreflight,
  publishMaintenancePage,
  prepareMaintenanceMutation,
} from '../src/core/persistence/prepared-maintenance.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { admitWrite, getWriteRequestById } from '../src/core/persistence/journal.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { __setMaintenanceWriteWaitForTests } from '../src/core/persistence/maintenance-wait.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { renderTimelineEntry } from '../src/core/timeline-write-through.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { configureGateway, resetGateway, __setChatTransportForTests } from '../src/core/ai/gateway.ts';
import { GROUNDING_APPENDS_KEY } from '../src/core/cycle/pattern-grounding.ts';
import { VERSION } from '../src/version.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const backends = testBackends();
const engines: Array<{ name: string; engine: BrainEngine }> = [];
const dataDir = mkdtempSync(join(tmpdir(), 'gbrain-db-only-maint-'));
let closePostgres: (() => Promise<void>) | undefined;
let restoreWriteWait: () => void = () => {};

beforeAll(async () => {
  restoreWriteWait = __setMaintenanceWriteWaitForTests(5_000);
  configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: {} });
  if (backends.includes('pglite')) {
    const engine = new PGLiteEngine();
    await engine.connect({ database_path: join(dataDir, 'pglite') });
    await engine.initSchema();
    engines.push({ name: 'pglite', engine });
  }
  if (backends.includes('postgres')) {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    engines.push({ name: 'postgres', engine: pg.engine });
    closePostgres = pg.close;
  }
}, 120_000);

afterAll(async () => {
  restoreWriteWait();
  for (const { engine } of engines) {
    await disposePersistenceConsumer(engine);
    await engine.disconnect();
  }
  await closePostgres?.();
  resetGateway();
  rmSync(dataDir, { recursive: true, force: true });
});

async function withSourceEnv(
  run: (ctx: {
    backend: string;
    engine: BrainEngine;
    dir: string;
    sourceId: string;
    enableManaged: () => Promise<void>;
  }) => Promise<void>,
  opts: {
    sourceId?: string;
    localPath?: string | ((dir: string) => string) | null;
    kind?: string | null;
    managed?: boolean;
    writeThrough?: boolean;
    repoPath?: string | ((dir: string) => string) | null;
  } = {},
) {
  for (const { name: backend, engine } of engines) {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-db-only-case-'));
    const sourceId = opts.sourceId ?? `dbonly-${randomUUID().slice(0, 8)}`;
    const localPath = typeof opts.localPath === 'function' ? opts.localPath(dir) : (opts.localPath ?? null);
    const repoPath = typeof opts.repoPath === 'function' ? opts.repoPath(dir) : (opts.repoPath ?? null);
    try {
      await withEnv({ GBRAIN_HOME: join(dir, 'home') }, async () => {
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.executeRaw('DELETE FROM config WHERE key IN ($1, $2, $3, $4, $5)', [
          'sync.repo_path',
          'dream.patterns.enabled',
          'dream.patterns.last_evidence_ts',
          `${GROUNDING_APPENDS_KEY}.${sourceId}`,
          'dream.quote_verify',
        ]);
        const configObj = opts.kind ? { kind: opts.kind } : {};
        if (sourceId === 'default') {
          await engine.executeRaw(
            'INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::jsonb) ON CONFLICT (id) DO UPDATE SET local_path=EXCLUDED.local_path, config=EXCLUDED.config, archived=false',
            [sourceId, localPath, configObj],
          );
        } else {
          await engine.executeRaw(
            'INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::jsonb)',
            [sourceId, localPath, configObj],
          );
        }
        await engine.setConfig('sync.write_through', opts.writeThrough === false ? 'false' : 'true');
        if (repoPath) await engine.setConfig('sync.repo_path', repoPath);
        await engine.setConfig('dream.patterns.enabled', 'true');
        await engine.setConfig('dream.quote_verify', 'true');
        await engine.setConfig('models.dream.patterns', 'anthropic:claude-sonnet-4-6');
        await engine.setConfig('agent.use_gateway_loop', 'true');
        const enableManaged = async () => {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        };
        if (opts.managed) await enableManaged();
        await run({ backend, engine, dir, sourceId, enableManaged });
      });
    } finally {
      await disposePersistenceConsumer(engine);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      if (sourceId === 'default') {
        await engine.transaction(async tx => {
          await tx.executeRaw("SELECT set_config('gbrain.topology_change','on',true)");
          await tx.executeRaw('DELETE FROM persistence_source_bindings WHERE source_id=$1', ['default']);
        });
        await engine.executeRaw("UPDATE sources SET local_path=NULL, config='{}'::jsonb WHERE id='default'");
        await engine.executeRaw("DELETE FROM config WHERE key='sync.repo_path'");
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

async function seedReflections(engine: BrainEngine, sourceId: string) {
  for (let i = 0; i < 3; i++) {
    await importFromContent(
      engine,
      `wiki/personal/reflections/conv-${i}`,
      `---\ntitle: Reflection ${i}\ntype: note\nraw_source: conv-${i}\n---\nRepeated theme "ship smaller slices" in session ${i}.\n`,
      { noEmbed: true, sourceId },
    );
  }
}

function stubPatternChild(slug: string, body: string) {
  let calls = 0;
  __setChatTransportForTests(async opts => {
    calls++;
    const write = calls === 1;
    return {
      text: write ? '' : `Wrote ${slug}.`,
      blocks: write
        ? [{
            type: 'tool-call',
            toolCallId: `pat-${calls}`,
            toolName: 'brain_put_page',
            input: {
              slug,
              content: `---\ntitle: Small slices\ntype: note\n---\n${body}\n`,
            },
          }]
        : [{ type: 'text', text: `Wrote ${slug}.` }],
      stopReason: write ? 'tool_calls' : 'end',
      usage: { input_tokens: 100, output_tokens: 100, cache_read_tokens: 0, cache_creation_tokens: 0 },
      model: opts.model!,
      providerId: 'anthropic',
    };
  });
}

describe('prepared-maintenance DB-only Catch-22 (#11839 / #11842)', () => {
  test('unbound non-connector DB-only source succeeds with --dir supplied and publishes database-only without touching --dir', async () => {
    await withSourceEnv(async ({ engine, dir, sourceId }) => {
      const suppliedDir = join(dir, 'supplied-dir');
      mkdirSync(suppliedDir);
      const authority = await maintenancePreflight(engine, sourceId, suppliedDir);
      expect(authority).not.toBeNull();
      expect(authority!.binding).toBeNull();
      expect(authority!.writer.databaseOnlyReason).toBe('no_repo_configured');

      const slug = 'wiki/personal/reflections/db-only-reflection';
      await publishMaintenancePage(
        engine,
        authority!,
        slug,
        '---\ntitle: DB-only reflection\ntype: note\n---\nPublished cleanly without a checkout.\n',
        { expectedRevision: null },
      );

      const page = await engine.readPageSnapshot(slug, { sourceId });
      expect(page?.page.compiled_truth).toContain('Published cleanly without a checkout.');
      expect(readdirSync(suppliedDir)).toEqual([]);
    }, { managed: true, localPath: null, writeThrough: true });
  }, 60_000);

  test('unbound connector source succeeds with --dir supplied (connector_database) without touching --dir', async () => {
    await withSourceEnv(async ({ engine, dir, sourceId }) => {
      const suppliedDir = join(dir, 'supplied-dir');
      mkdirSync(suppliedDir);

      const authority = await maintenancePreflight(engine, sourceId, suppliedDir);
      expect(authority).not.toBeNull();
      expect(authority!.binding).toBeNull();
      expect(authority!.writer.databaseOnlyReason).toBe('connector_database');

      const slug = 'wiki/personal/reflections/connector-reflection';
      await publishMaintenancePage(
        engine,
        authority!,
        slug,
        '---\ntitle: Connector reflection\ntype: note\n---\nPublished database-only for connector.\n',
        { expectedRevision: null },
      );

      const page = await engine.readPageSnapshot(slug, { sourceId });
      expect(page?.page.compiled_truth).toContain('Published database-only for connector.');
      expect(readdirSync(suppliedDir)).toEqual([]);
    }, {
      managed: true,
      kind: 'google',
      localPath: dir => {
        const stateDir = join(dir, 'connector-state');
        mkdirSync(stateDir);
        return stateDir;
      },
      writeThrough: true,
    });
  }, 60_000);

  for (const variant of [
    { label: 'no_repo_configured', kind: null as string | null, expectedReason: 'no_repo_configured' as const },
    { label: 'connector_database', kind: 'google' as string | null, expectedReason: 'connector_database' as const },
  ]) {
    test(`binding claimed after preflight refuses publication for ${variant.label} (validateMaintenance + prepareMaintenanceMutation)`, async () => {
      await withSourceEnv(async ({ engine, dir, sourceId }) => {
        const suppliedDir = join(dir, 'supplied-dir');
        const claimedRoot = join(dir, 'claimed-checkout');
        mkdirSync(suppliedDir);
        mkdirSync(claimedRoot);

        const authority = (await maintenancePreflight(engine, sourceId, suppliedDir))!;
        expect(authority.writer.databaseOnlyReason).toBe(variant.expectedReason);

        // Claim a canonical worktree after preflight succeeded database-only.
        await claimWorktree(engine, sourceId, claimedRoot);

        // 1. Admission-time check (validateMaintenance) refuses source_changed.
        let caught: unknown;
        try {
          await publishMaintenancePage(
            engine,
            authority,
            'wiki/personal/patterns/raced',
            '---\ntitle: Raced\ntype: note\n---\nShould not publish database-only after claim.\n',
            { expectedRevision: null },
          );
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(OperationError);
        expect((caught as OperationError).code).toBe('source_changed');
        expect(await engine.readPageSnapshot('wiki/personal/patterns/raced', { sourceId })).toBeNull();

        // 2. Commit-time check (prepareMaintenanceMutation.validate) also refuses
        // if an unbound request was already admitted before the binding landed.
        const slug = 'wiki/personal/patterns/raced-post-admit';
        const intent = {
          kind: 'managed_maintenance_page',
          content: '---\ntitle: Raced post admit\ntype: note\n---\nMust refuse at commit validation.\n',
          expected_revision: null,
        };
        const admitted = await admitWrite(engine, {
          principal: authority.writer.principal,
          requestId: randomUUID(),
          operation: 'submit_job',
          sourceId,
          sourceIncarnation: authority.writer.sourceIncarnation,
          slug,
          pageId: null,
          authority: authority.writer,
          callerIntent: intent,
          intent,
          worktreeId: null,
          topologyGeneration: null,
        });
        const row = (await getWriteRequestById(engine, admitted.id))!;
        const prepared = await prepareMaintenanceMutation(engine, row, { engine: engine.kind } as never);
        await expect(prepared.validate?.(engine)).rejects.toMatchObject({ code: 'source_changed' });
      }, { managed: true, kind: variant.kind, localPath: null, writeThrough: true });
    }, 60_000);
  }

  test('managed-checkout safety preserved: configured local_path, default sync.repo_path, and mismatched --dir still refuse', async () => {
    // 1. Unbound non-connector source with local_path set refuses owner_unavailable (binding_missing)
    await withSourceEnv(async ({ engine, dir, sourceId }) => {
      const configuredRoot = join(dir, 'configured-root');
      const otherDir = join(dir, 'other-dir');
      mkdirSync(otherDir);

      await expect(maintenancePreflight(engine, sourceId)).rejects.toMatchObject({
        code: 'owner_unavailable',
        reason: 'binding_missing',
      });
      await expect(maintenancePreflight(engine, sourceId, otherDir)).rejects.toMatchObject({
        code: 'owner_unavailable',
        reason: 'binding_missing',
      });

      // 2. Once claimed, mismatched --dir still refuses source_changed; matching root succeeds.
      await claimWorktree(engine, sourceId, configuredRoot);
      await expect(maintenancePreflight(engine, sourceId, otherDir)).rejects.toMatchObject({
        code: 'source_changed',
      });
      const ok = await maintenancePreflight(engine, sourceId, configuredRoot);
      expect(ok?.binding?.local_path).toBeTruthy();
      expect(ok?.writer.databaseOnlyReason).toBeUndefined();
    }, {
      managed: true,
      localPath: dir => {
        const configuredRoot = join(dir, 'configured-root');
        mkdirSync(configuredRoot);
        return configuredRoot;
      },
      writeThrough: true,
    });

    // 2b. File-rewriting lint --fix on a managed DB-only source MUST still refuse owner_unavailable
    // instead of overwriting live DB-only pages from an unverified --dir filesystem tree.
    await withSourceEnv(async ({ engine, dir, sourceId, enableManaged }) => {
      const slug = 'people/alice-example';
      await importFromContent(
        engine,
        slug,
        '---\ntitle: Alice Example\ntype: person\n---\nCanonical database-only content.\n',
        { noEmbed: true, sourceId },
      );
      await enableManaged();
      const unverifiedDir = join(dir, 'unverified-dir');
      mkdirSync(join(unverifiedDir, 'people'), { recursive: true });
      writeFileSync(
        join(unverifiedDir, 'people/alice-example.md'),
        '---\ntitle: Alice Example\ntype: person\n---\nOf course! Corrupted local file.\n',
      );
      await expect(runLintCore({ target: unverifiedDir, fix: true, engine, sourceId })).rejects.toMatchObject({
        code: 'owner_unavailable',
        reason: 'binding_missing',
      });
      await expect(runLintCore({ target: join(unverifiedDir, 'people/alice-example.md'), fix: true, engine, sourceId })).rejects.toMatchObject({
        code: 'owner_unavailable',
        reason: 'binding_missing',
      });
      const stillIntact = await engine.readPageSnapshot(slug, { sourceId });
      expect(stillIntact?.page.compiled_truth).toContain('Canonical database-only content.');
      expect(stillIntact?.page.compiled_truth).not.toContain('Corrupted local file');
    }, { managed: false, localPath: null, writeThrough: true });

    // 2c. File-rewriting lint --fix on an unbound connector source with --dir also refuses owner_unavailable.
    await withSourceEnv(async ({ engine, dir, sourceId }) => {
      const unverifiedDir = join(dir, 'unverified-connector-dir');
      mkdirSync(unverifiedDir, { recursive: true });
      writeFileSync(join(unverifiedDir, 'note.md'), '---\ntitle: Note\ntype: note\n---\nOf course!\n');
      await expect(runLintCore({ target: unverifiedDir, fix: true, engine, sourceId })).rejects.toMatchObject({
        code: 'owner_unavailable',
        reason: 'binding_missing',
      });
      await expect(runLintCore({ target: join(unverifiedDir, 'note.md'), fix: true, engine, sourceId })).rejects.toMatchObject({
        code: 'owner_unavailable',
        reason: 'binding_missing',
      });
    }, { managed: true, kind: 'google', localPath: null, writeThrough: true });

    // 2d. Preserves pre-PR sync.write_through=false behavior: lint --fix gets disabled_by_config rather than failing owner_unavailable.
    await withSourceEnv(async ({ engine, dir, sourceId }) => {
      const targetDir = join(dir, 'wt-off-dir');
      mkdirSync(targetDir, { recursive: true });
      const authority = await maintenancePreflight(engine, sourceId, targetDir, { requireOwner: true });
      expect(authority?.binding).toBeNull();
      expect(authority?.writer.databaseOnlyReason).toBe('disabled_by_config');
    }, { managed: true, localPath: null, writeThrough: false });

    // 3. Unbound default source with sync.repo_path configured still refuses owner_unavailable (binding_missing)
    await withSourceEnv(async ({ engine, dir }) => {
      const repoRoot = join(dir, 'default-repo');
      await expect(maintenancePreflight(engine, 'default')).rejects.toMatchObject({
        code: 'owner_unavailable',
        reason: 'binding_missing',
      });
      await expect(maintenancePreflight(engine, 'default', repoRoot)).rejects.toMatchObject({
        code: 'owner_unavailable',
        reason: 'binding_missing',
      });
    }, {
      sourceId: 'default',
      managed: true,
      localPath: null,
      repoPath: dir => {
        const repoRoot = join(dir, 'default-repo');
        mkdirSync(repoRoot);
        return repoRoot;
      },
      writeThrough: true,
    });
  }, 60_000);
});

describe('dream patterns with brainDir: null (#12268)', () => {
  for (const managed of [false, true]) {
    test(`${managed ? 'managed' : 'unmanaged'} DB-only source completes runCycle + runPhasePatterns with brainDir: null and skips unmanaged reverseWriteRefs`, async () => {
      await withSourceEnv(async ({ engine, sourceId, enableManaged }) => {
        await seedReflections(engine, sourceId);
        if (managed) await enableManaged();
        const reverseSpy = spyOn(derivedWriteThrough, 'reverseWriteDreamRefs');
        const patternSlug = 'wiki/personal/patterns/small-slices';
        stubPatternChild(
          patternSlug,
          'Recurring theme across [[wiki/personal/reflections/conv-0]], [[wiki/personal/reflections/conv-1]], [[wiki/personal/reflections/conv-2]]: "ship smaller slices".',
        );
        try {
          await withEnv({ ANTHROPIC_API_KEY: 'sk-ant-test' }, async () => {
            const report = await runCycle(engine, {
              brainDir: null,
              sourceId,
              phases: ['patterns'],
              onceForPhase: 'patterns',
            });
            const phase = report.phases.find(p => p.phase === 'patterns');
            expect(phase?.status).toBe('ok');
            expect(phase?.details.patterns_written).toBe(1);
            expect(phase?.details.reverse_write_count).toBe(0);
            expect(reverseSpy).not.toHaveBeenCalled();
            const saved = await engine.readPageSnapshot(patternSlug, { sourceId });
            expect(saved).not.toBeNull();
            expect(saved!.page.frontmatter).toMatchObject({
              dream_generated: true,
              raw_trace_exempt: true,
            });
            expect(typeof saved!.page.frontmatter.dream_cycle_date).toBe('string');
            expect(typeof saved!.page.frontmatter.quote_verified_at).toBe('string');
          });
        } finally {
          reverseSpy.mockRestore();
          __setChatTransportForTests(null);
        }
      }, { managed: false, localPath: null, writeThrough: true });
    }, 90_000);
  }

  test('managed DB-only source also succeeds when --dir is supplied (breaks both arms of #12268 Catch-22)', async () => {
    await withSourceEnv(async ({ engine, dir, sourceId, enableManaged }) => {
      const suppliedDir = join(dir, 'unrelated-default-dir');
      mkdirSync(suppliedDir);
      await seedReflections(engine, sourceId);
      await enableManaged();
      const patternSlug = 'wiki/personal/patterns/small-slices-with-dir';
      stubPatternChild(
        patternSlug,
        'Recurring theme across [[wiki/personal/reflections/conv-0]], [[wiki/personal/reflections/conv-1]], [[wiki/personal/reflections/conv-2]]: "ship smaller slices".',
      );
      try {
        await withEnv({ ANTHROPIC_API_KEY: 'sk-ant-test' }, async () => {
          const result = await runPhasePatterns(engine, {
            brainDir: suppliedDir,
            sourceId,
            dryRun: false,
            once: true,
            cycleDate: '2026-12-17',
          });
          expect(result.status).toBe('ok');
          expect(result.details.patterns_written).toBe(1);
          expect(result.details.reverse_write_count).toBe(0);
          expect(existsSync(join(suppliedDir, `${patternSlug}.md`))).toBe(false);
          expect(readdirSync(suppliedDir)).toEqual([]);
          const saved = await engine.readPageSnapshot(patternSlug, { sourceId });
          expect(saved).not.toBeNull();
        });
      } finally {
        __setChatTransportForTests(null);
      }
    }, { managed: false, localPath: null, writeThrough: true });
  }, 90_000);

  for (const managed of [false, true]) {
    test(`${managed ? 'managed' : 'unmanaged'} retryPendingAppends completes cleanly with brainDir: null without filesystem writes`, async () => {
      await withSourceEnv(async ({ engine, sourceId, enableManaged }) => {
        await seedReflections(engine, sourceId);
        const slug = 'wiki/personal/patterns/retry-null-dir';
        const rendered = renderTimelineEntry(
          {
            date: '2026-12-10',
            summary: 'You wrote "completely invented quote" here',
            source: 'wiki/personal/reflections/conv-0',
          },
          slug,
        )!;
        await importFromContent(
          engine,
          slug,
          `---\ntype: note\ntitle: Retry null dir\ndream_generated: true\nquote_verified_at: '2026-12-01'\n---\nExisting body.\n\n<!-- timeline -->\n## Timeline\n\n${rendered.block}\n`,
          { noEmbed: true, sourceId },
        );
        const page = (await engine.getPage(slug, { sourceId }))!;
        await engine.setConfig(
          `${GROUNDING_APPENDS_KEY}.${sourceId}`,
          JSON.stringify({
            version: 1,
            items: {
              [slug]: {
                content_hash: page.content_hash ?? null,
                producer: VERSION,
                code: 'transient',
                message: 'simulated earlier failure',
                attempts: 1,
                held_at: null,
                last_failed_at: '2026-12-16T00:00:00.000Z',
                appends: [{
                  slug,
                  requestId: `req-${randomUUID()}`,
                  block: rendered.block,
                  marker: '<!-- no marker -->',
                  entry: rendered.canonical,
                }],
                reflections: [0, 1, 2].map(i => ({ slug: `wiki/personal/reflections/conv-${i}` })),
              },
            },
          }),
        );
        if (managed) await enableManaged();
        // Stamp evidence watermark in the future so runPatternsPass skips on
        // no_new_evidence while retryPendingAppends STILL runs.
        const [srcRow] = managed
          ? await engine.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id=$1', [sourceId])
          : [];
        const evidenceKey = srcRow
          ? `dream.patterns.last_evidence_ts.${sourceId}.${srcRow.incarnation}`
          : 'dream.patterns.last_evidence_ts';
        await engine.setConfig(evidenceKey, '2099-01-01T00:00:00.000Z');

        const reverseSpy = spyOn(derivedWriteThrough, 'reverseWriteDreamRefs');
        try {
          const result = await runPhasePatterns(engine, {
            brainDir: null,
            sourceId,
            dryRun: false,
            once: false,
            cycleDate: '2026-12-17',
          });
          expect(result.status).toBe('skipped');
          expect(result.details.reason).toBe('no_new_evidence');
          expect(result.details.timeline_append_retry).toMatchObject({ pages: 1, entries: 1, quarantined: 1 });
          expect(reverseSpy).not.toHaveBeenCalled();

          const updated = (await engine.getPage(slug, { sourceId }))!;
          expect(updated.timeline).not.toContain('completely invented quote');
          const claims = updated.frontmatter.unverified_claims as Array<{ text: string; reason: string }>;
          expect(claims).toHaveLength(1);
          expect(claims[0]!.reason).toBe('quote_not_in_source');
        } finally {
          reverseSpy.mockRestore();
        }
      }, { managed: false, localPath: null, writeThrough: true });
    }, 90_000);
  }

  test('checkout-source no_brain_dir guard mirrors synthesize.ts while dry-run and connector sources pass through', async () => {
    // 1. Named checkout source with local_path set + brainDir: null + dryRun: false -> skipped no_brain_dir
    await withSourceEnv(async ({ engine, sourceId }) => {
      await seedReflections(engine, sourceId);

      const skippedRun = await runPhasePatterns(engine, {
        brainDir: null,
        sourceId,
        dryRun: false,
        once: true,
      });
      expect(skippedRun.status).toBe('skipped');
      expect(skippedRun.details.reason).toBe('no_brain_dir');

      // dryRun: true is allowed through (mirrors synthesize.ts:449)
      const dryRun = await runPhasePatterns(engine, {
        brainDir: null,
        sourceId,
        dryRun: true,
        once: true,
      });
      expect(dryRun.status).toBe('ok');
      expect(dryRun.details.dryRun).toBe(true);
    }, {
      managed: false,
      localPath: dir => join(dir, 'unmounted-checkout'),
    });

    // 2. Default source with sync.repo_path set + brainDir: null + dryRun: false -> skipped no_brain_dir
    await withSourceEnv(async ({ engine }) => {
      const skippedDefault = await runPhasePatterns(engine, {
        brainDir: null,
        sourceId: 'default',
        dryRun: false,
        once: true,
      });
      expect(skippedDefault.status).toBe('skipped');
      expect(skippedDefault.details.reason).toBe('no_brain_dir');
    }, {
      sourceId: 'default',
      managed: false,
      localPath: null,
      repoPath: dir => join(dir, 'unmounted-default'),
    });

    // 2b. Empty or whitespace-only brainDir fails cleanly with BRAINDIR_EMPTY
    await withSourceEnv(async ({ engine, sourceId }) => {
      for (const badDir of ['', '   ']) {
        const result = await runPhasePatterns(engine, {
          brainDir: badDir,
          sourceId,
          dryRun: false,
          once: true,
        });
        expect(result.status).toBe('fail');
        expect(result.error?.code).toBe('BRAINDIR_EMPTY');
      }
    }, { managed: false, localPath: null });

    // 3. Connector source with local_path (state dir) + brainDir: null + dryRun: false -> NOT skipped no_brain_dir
    await withSourceEnv(async ({ engine, sourceId, enableManaged }) => {
      await seedReflections(engine, sourceId);
      await enableManaged();
      const patternSlug = 'wiki/personal/patterns/connector-slices';
      stubPatternChild(
        patternSlug,
        'Recurring theme across [[wiki/personal/reflections/conv-0]], [[wiki/personal/reflections/conv-1]], [[wiki/personal/reflections/conv-2]]: "ship smaller slices".',
      );
      try {
        await withEnv({ ANTHROPIC_API_KEY: 'sk-ant-test' }, async () => {
          const result = await runPhasePatterns(engine, {
            brainDir: null,
            sourceId,
            dryRun: false,
            once: true,
            cycleDate: '2026-12-17',
          });
          expect(result.status).toBe('ok');
          expect(result.details.patterns_written).toBe(1);
          expect(result.details.reverse_write_count).toBe(0);
          expect(await engine.readPageSnapshot(patternSlug, { sourceId })).not.toBeNull();
        });
      } finally {
        __setChatTransportForTests(null);
      }
    }, {
      managed: false,
      kind: 'google',
      localPath: dir => {
        const stateDir = join(dir, 'gmail-state');
        mkdirSync(stateDir);
        return stateDir;
      },
      writeThrough: true,
    });
  }, 90_000);
});
