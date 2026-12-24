/**
 * Archived sources through embedding recovery: migration, embed and smoke never send, repair or change archived content,
 * and an explicit request for it is refused. Split from test/embedding-recovery.serial.test.ts to keep each serial file
 * well under the pool's per-file wall clock.
 */
import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';
import { testBackends } from './helpers/test-backends.ts';
import { truncateCascade } from './helpers/reset-pglite.ts';
import { configureGateway, resetGateway, __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';
import { planEmbeddingMigration, runSchemaTransition, readMigrationState, reconcilePageSignatures, verifySearchRoundTrip } from '../src/core/embedding-migration.ts';
import { embedStaleForSource } from '../src/core/embed-stale.ts';
import { authorizeMigrationBudget } from '../src/core/embedding-migration-budget.ts';
import { runEmbedCore } from '../src/commands/embed.ts';
import { prepareEmbeddingProjections } from '../src/core/embedding-readiness.ts';
import { withEnv } from './helpers/with-env.ts';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { clearFalseStampedSignatures, countFalseStampedChunks, invalidateStaleSignatureEmbeddingsGuarded } from '../src/core/embedding-invalidation.ts';
import { dimensions, embeddingRecoveryBrain, model } from './helpers/embedding-recovery-brain.ts';

const backends = testBackends();
for (const kind of backends) {
  describe(`embedding recovery safety: archived sources (${kind})`, () => {
    const brain = embeddingRecoveryBrain(kind);
    const { flow } = brain;
    let engine: BrainEngine;
    beforeAll(() => { engine = brain.engine; });
    async function seedArchivedEligibility(scenario: string) {
      const sourceId = 'synthetic-cycle6-archive';
      await engine.executeRaw('INSERT INTO sources(id,name) VALUES($1,$1) ON CONFLICT(id) DO UPDATE SET archived=false', [sourceId]);
      for (const source of ['default', sourceId]) {
        const text = source === sourceId ? 'Synthetic archived eligibility payload.' : 'Synthetic active eligibility payload.';
        await engine.putPage('eligibility', { type: 'note', title: 'Synthetic eligibility', compiled_truth: text }, { sourceId: source });
        await installFixtureChunks(engine, 'eligibility', [{ chunk_index: 0, chunk_source: 'compiled_truth', chunk_text: text,
          ...(source === sourceId && !['null', 'unsealed', 'chunkless'].includes(scenario)
            && { embedding: new Float32Array(dimensions).fill(0.1) }) }], { sourceId: source });
      }
      await engine.executeRaw('UPDATE pages SET embedding_signature=$1', [`${model}:${dimensions}`]);
      await engine.executeRaw(`UPDATE content_chunks cc SET model=$1,embedded_at='2025-01-01'::timestamptz,
        embedded_text_hash=md5(cc.chunk_text) FROM pages p WHERE p.id=cc.page_id AND p.source_id=$2`, [model, sourceId]);
      if (scenario === 'drift') await engine.executeRaw(`UPDATE content_chunks cc SET embedded_text_hash=md5('Synthetic obsolete content')
        FROM pages p WHERE p.id=cc.page_id AND p.source_id=$1`, [sourceId]);
      if (scenario === 'null-hash') await engine.executeRaw(`UPDATE content_chunks cc SET embedded_text_hash=NULL
        FROM pages p WHERE p.id=cc.page_id AND p.source_id=$1`, [sourceId]);
      if (scenario === 'signature') await engine.executeRaw("UPDATE pages SET embedding_signature='old:model:8' WHERE source_id=$1", [sourceId]);
      if (scenario === 'false-stamp') await engine.executeRaw(`UPDATE content_chunks cc SET model='old:model'
        FROM pages p WHERE p.id=cc.page_id AND p.source_id=$1`, [sourceId]);
      if (scenario === 'unsealed') await engine.executeRaw('UPDATE pages SET text_projection_revision=NULL WHERE source_id=$1', [sourceId]);
      if (scenario === 'chunkless') await engine.executeRaw('DELETE FROM content_chunks WHERE page_id IN (SELECT id FROM pages WHERE source_id=$1)', [sourceId]);
      await engine.executeRaw('UPDATE sources SET archived=true WHERE id=$1', [sourceId]);
      const snapshot = () => engine.executeRaw(`SELECT to_jsonb(p) AS page,
        (SELECT jsonb_agg(to_jsonb(cc) ORDER BY cc.id) FROM content_chunks cc WHERE cc.page_id=p.id) AS chunks
        FROM pages p WHERE p.source_id=$1 ORDER BY p.id`, [sourceId]);
      return { sourceId, snapshot };
    }
    describe('archived eligibility boundary', () => {
    afterEach(async () => {
      await truncateCascade(engine, ['pages']);
      await engine.executeRaw("UPDATE sources SET archived=false WHERE id='default'");
    });
    for (const scenario of ['drift', 'null', 'unsealed', 'chunkless', 'signature', 'false-stamp']) {
      test(`archived eligibility: migration refuses ${scenario} before authorization on repeated same-target attempts`, async () => {
        const { snapshot } = await seedArchivedEligibility(scenario);
        const before = await snapshot();
        const pages = await engine.executeRaw('SELECT to_jsonb(p) AS page FROM pages p ORDER BY id');
        const chunks = await engine.executeRaw('SELECT to_jsonb(cc) AS chunk FROM content_chunks cc ORDER BY id');
        const config = await engine.executeRaw('SELECT key,value FROM config ORDER BY key');
        let calls = 0;
        __setEmbedTransportForTests(async () => { calls++; throw new Error('Archived work must refuse before transport'); });
        for (let attempt = 0; attempt < 2; attempt++) {
          const result = await flow();
          expect(result.status).toBe('apply_failed');
          expect(JSON.stringify(result)).toContain('retained_vectors_blocked');
          expect(JSON.stringify(result)).toContain('gbrain sources restore');
          expect(calls).toBe(0);
          expect(await snapshot()).toEqual(before);
          expect(await engine.executeRaw('SELECT to_jsonb(p) AS page FROM pages p ORDER BY id')).toEqual(pages);
          expect(await engine.executeRaw('SELECT to_jsonb(cc) AS chunk FROM content_chunks cc ORDER BY id')).toEqual(chunks);
          expect(await engine.executeRaw('SELECT key,value FROM config ORDER BY key')).toEqual(config);
        }
      });
    }
    for (const scenario of ['unsealed', 'null', 'drift', 'signature', 'chunkless']) {
      test(`archived eligibility: plain stale repairs active work and honestly skips archived ${scenario}`, async () => {
        const { sourceId, snapshot } = await seedArchivedEligibility(scenario);
        const before = await snapshot();
        const inputs: string[] = [];
        __setEmbedTransportForTests(async ({ values }: { values: string[] }) => {
          inputs.push(...values);
          return { values, warnings: [], embeddings: values.map(() => Array.from({ length: dimensions }, () => 0.1)), usage: { tokens: 8 } };
        });
        const result = await runEmbedCore(engine, { stale: true, quiet: true, catchUp: true });
        expect(result.embedded).toBe(1);
        expect(result.failures).toBeGreaterThan(0);
        expect(result.failure_samples.join(' ')).toContain('archived');
        expect(inputs).toHaveLength(1);
        expect(inputs[0]).toContain('Synthetic active eligibility payload.');
        expect(await snapshot()).toEqual(before);
        const drainedInputs: string[] = [];
        const drained = await embedStaleForSource(engine, sourceId, { embeddingSignature: `${model}:${dimensions}`,
          embedFn: async texts => { drainedInputs.push(...texts); return texts.map(() => new Float32Array(dimensions).fill(0.1)); } });
        expect(drained.complete).toBe(false);
        expect(drained.blocked).toBeGreaterThan(0);
        expect(drainedInputs).toEqual([]);
        expect(await snapshot()).toEqual(before);
      });
    }
    test('archived eligibility: existing same-target authorization and uncertain debits survive repeated refusal', async () => {
      const { snapshot } = await seedArchivedEligibility('null');
      const plan = await planEmbeddingMigration(engine, { to: model, dim: dimensions });
      const debit = await authorizeMigrationBudget(engine, plan, 1);
      await debit({ kind: 'embedding', operation: 'synthetic-prior-attempt', model, maxInputTokens: 100 });
      const before = await snapshot();
      const config = await engine.executeRaw('SELECT key,value FROM config ORDER BY key');
      const budget = (await readMigrationState(engine)).state!.budget!;
      expect(budget.requests).toBe(1);
      expect(budget.debited_usd).toBeGreaterThan(0);
      let calls = 0;
      __setEmbedTransportForTests(async () => { calls++; throw new Error('Refusal must precede transport'); });
      for (let attempt = 0; attempt < 2; attempt++) {
        expect((await flow()).status).toBe('apply_failed');
        expect(calls).toBe(0);
        expect((await readMigrationState(engine)).state!.budget).toEqual(budget);
        expect(await engine.executeRaw('SELECT key,value FROM config ORDER BY key')).toEqual(config);
        expect(await snapshot()).toEqual(before);
      }
    });
    for (const scenario of ['current', 'null-hash']) {
      test(`archived eligibility: ${scenario} retained control permits live migration without archived smoke input`, async () => {
        const { snapshot } = await seedArchivedEligibility(scenario);
        const before = await snapshot();
        const inputs: string[] = [];
        __setEmbedTransportForTests(async ({ values }: { values: string[] }) => {
          inputs.push(...values);
          return { values, warnings: [], embeddings: values.map(() => Array.from({ length: dimensions }, (_, i) => (i + 1) / 10)), usage: { tokens: 8 } };
        });
        expect((await flow()).status).toBe('completed');
        expect(inputs.some(text => text.includes('Synthetic archived eligibility payload.'))).toBe(false);
        expect(inputs.some(text => text.includes('Synthetic active eligibility payload.'))).toBe(true);
        expect(await snapshot()).toEqual(before);
      });
    }
    for (const operation of ['drift', 'raw-signature', 'guarded-signature', 'guarded-restamp', 'false-stamp', 'reconcile'] as const) {
      for (const scoped of [false, true]) {
        test(`archived eligibility: ${operation} preserves raw archived rows with ${scoped ? 'active source scope' : 'brain scope'}`, async () => {
          const { snapshot } = await seedArchivedEligibility('current');
          await engine.executeRaw(`UPDATE content_chunks SET embedding=$1::vector, model=$2,
            embedded_at='2025-01-01'::timestamptz,embedded_text_hash=md5(chunk_text)`, ['[0.1,0.1,0.1,0.1,0.1,0.1,0.1,0.1]', model]);
          if (operation === 'drift') await engine.executeRaw("UPDATE content_chunks SET embedded_text_hash=md5('Synthetic obsolete content')");
          if (['raw-signature', 'guarded-signature', 'false-stamp'].includes(operation)) await engine.executeRaw("UPDATE content_chunks SET model='old:model'");
          if (operation !== 'drift' && operation !== 'false-stamp') await engine.executeRaw("UPDATE pages SET embedding_signature='old:model:8'");
          const before = await snapshot();
          const options = { signature: `${model}:${dimensions}`, ...(scoped && { sourceId: 'default' }) };
          if (operation === 'drift') expect(await engine.invalidateContentDriftEmbeddings(options)).toBe(1);
          if (operation === 'raw-signature') expect(await engine.invalidateStaleSignatureEmbeddings(options)).toBe(1);
          if (operation === 'guarded-signature') expect(await invalidateStaleSignatureEmbeddingsGuarded(engine, options)).toBe(1);
          if (operation === 'guarded-restamp') expect(await invalidateStaleSignatureEmbeddingsGuarded(engine, options)).toBe(0);
          if (operation === 'false-stamp') {
            expect((await countFalseStampedChunks(engine, model, dimensions)).pages).toBe(2);
            expect(await clearFalseStampedSignatures(engine, model, dimensions)).toBe(1);
            expect((await countFalseStampedChunks(engine, model, dimensions)).pages).toBe(1);
          }
          if (operation === 'reconcile') {
            const plan = await planEmbeddingMigration(engine, { to: model, dim: dimensions });
            expect(await reconcilePageSignatures(engine, plan)).toBe(1);
          }
          expect(await snapshot()).toEqual(before);
          const [active] = await engine.executeRaw<{ signature: string | null; embedded: boolean }>(`SELECT
            p.embedding_signature AS signature,cc.embedding IS NOT NULL AS embedded FROM pages p
            JOIN content_chunks cc ON cc.page_id=p.id WHERE p.source_id='default'`);
          if (['drift', 'raw-signature', 'guarded-signature'].includes(operation)) expect(active.embedded).toBe(false);
          if (['guarded-restamp', 'reconcile'].includes(operation)) expect(active.signature).toBe(options.signature);
          if (operation === 'false-stamp') expect(active.signature).toBeNull();
        });
      }
    }
    test('archived eligibility: smoke verification never sends archived-only current content', async () => {
      const { snapshot } = await seedArchivedEligibility('current');
      const before = await snapshot();
      let calls = 0;
      __setEmbedTransportForTests(async () => { calls++; throw new Error('No runnable smoke candidate'); });
      expect((await verifySearchRoundTrip(engine)).status).toBe('skipped');
      expect(calls).toBe(0);
      expect(await snapshot()).toEqual(before);
    });
    test('archived eligibility: smoke rechecks a candidate archived after selection without dispatching it', async () => {
      await seedArchivedEligibility('current');
      await engine.executeRaw(`UPDATE content_chunks cc SET embedding=$1::vector,model=$2,
        embedded_text_hash=md5(cc.chunk_text),embedded_at=now() FROM pages p WHERE p.id=cc.page_id AND p.source_id='default'`,
      ['[0.1,0.1,0.1,0.1,0.1,0.1,0.1,0.1]', model]);
      const before = await engine.executeRaw('SELECT to_jsonb(p) AS page FROM pages p ORDER BY id');
      const chunks = await engine.executeRaw('SELECT to_jsonb(cc) AS chunk FROM content_chunks cc ORDER BY id');
      let selected = false, calls = 0;
      const original = engine.executeRaw;
      engine.executeRaw = async function(this: BrainEngine, sql, params) {
        const rows = await original.call(this, sql, params);
        if (!selected && sql.includes('ORDER BY cc.id DESC')) {
          selected = true;
          await original.call(this, "UPDATE sources SET archived=true WHERE id='default'");
        }
        return rows;
      } as BrainEngine['executeRaw'];
      __setEmbedTransportForTests(async () => { calls++; throw new Error('Stale smoke candidate must not dispatch'); });
      try {
        expect((await verifySearchRoundTrip(engine)).status).toBe('skipped');
        expect(selected).toBe(true);
        expect(calls).toBe(0);
        expect(await engine.executeRaw('SELECT to_jsonb(p) AS page FROM pages p ORDER BY id')).toEqual(before);
        expect(await engine.executeRaw('SELECT to_jsonb(cc) AS chunk FROM content_chunks cc ORDER BY id')).toEqual(chunks);
      } finally { engine.executeRaw = original; }
    });
    test('archived eligibility: active unsealed recovery progresses without repairing archived unsupported media', async () => {
      const { sourceId, snapshot } = await seedArchivedEligibility('unsealed');
      await engine.executeRaw("UPDATE pages SET page_kind='image' WHERE source_id=$1", [sourceId]);
      await engine.executeRaw("UPDATE pages SET text_projection_revision=NULL WHERE source_id='default'");
      const before = await snapshot();
      const inputs: string[] = [];
      __setEmbedTransportForTests(async ({ values }) => {
        inputs.push(...values);
        return { values, warnings: [], embeddings: values.map(() => Array(dimensions).fill(0.1)), usage: { tokens: 8 } };
      });
      expect((await prepareEmbeddingProjections(engine)).blocked).toBe(2);
      const result = await runEmbedCore(engine, { stale: true, quiet: true, catchUp: true });
      expect(result.embedded).toBe(1);
      expect(result.failures).toBe(1);
      expect(inputs).toHaveLength(2);
      expect(inputs.some(text => text.includes('Synthetic archived eligibility payload.'))).toBe(false);
      expect((await prepareEmbeddingProjections(engine)).blocked).toBe(1);
      expect(await snapshot()).toEqual(before);
    });
    for (const guarded of [false, true]) {
      for (const includeNullSignature of [false, true]) {
        test(`archived eligibility: ${guarded ? 'guarded' : 'raw'} NULL-signature invalidation with includeNull=${includeNullSignature}`, async () => {
          const { snapshot } = await seedArchivedEligibility('current');
          await engine.executeRaw('UPDATE pages SET embedding_signature=NULL');
          await engine.executeRaw(`UPDATE content_chunks SET embedding=$1::vector,model='old:model'`, ['[0.1,0.1,0.1,0.1,0.1,0.1,0.1,0.1]']);
          const before = await snapshot();
          const opts = { signature: `${model}:${dimensions}`, includeNullSignature };
          expect(await (guarded ? invalidateStaleSignatureEmbeddingsGuarded(engine, opts) : engine.invalidateStaleSignatureEmbeddings(opts))).toBe(includeNullSignature ? 1 : 0);
          expect(await snapshot()).toEqual(before);
          expect(await engine.countStaleChunks({ signature: opts.signature, includeNullSignature: true })).toBe(2);
        });
      }
    }
    for (const path of ['plain', 'source', 'smoke'] as const) {
      test(`archived eligibility: ${path} provider runs without a source lock and archive wins final installation`, async () => {
        await seedArchivedEligibility('current');
        if (path === 'smoke') await engine.executeRaw(`UPDATE content_chunks cc SET embedding=$1::vector,model=$2,
          embedded_text_hash=md5(cc.chunk_text),embedded_at=now() FROM pages p WHERE p.id=cc.page_id AND p.source_id='default'`,
        ['[0.1,0.1,0.1,0.1,0.1,0.1,0.1,0.1]', model]);
        const before = await engine.executeRaw(`SELECT to_jsonb(p) AS page,
          (SELECT jsonb_agg(to_jsonb(cc) ORDER BY cc.id) FROM content_chunks cc WHERE cc.page_id=p.id) AS chunks
          FROM pages p WHERE source_id='default'`);
        let calls = 0;
        const archive = async (values: string[]) => {
          calls++;
          expect(values.some(text => text.includes('Synthetic archived eligibility payload.'))).toBe(false);
          await engine.transaction(async tx => {
            await tx.executeRaw("SET LOCAL statement_timeout='1s'");
            await tx.executeRaw("UPDATE sources SET archived=true WHERE id='default'");
          });
        };
        __setEmbedTransportForTests(async ({ values }) => {
          await archive(values);
          return { values, warnings: [], embeddings: values.map(() => Array(dimensions).fill(0.1)), usage: { tokens: 8 } };
        });
        if (path === 'plain') {
          const result = await runEmbedCore(engine, { stale: true, quiet: true, catchUp: true });
          expect(result.embedded).toBe(0);
          expect(result.failures).toBe(1);
          expect(result.failure_samples.join(' ')).toContain('archived');
        } else if (path === 'source') {
          const result = await embedStaleForSource(engine, 'default', { embeddingSignature: `${model}:${dimensions}`,
            embedFn: async texts => { await archive(texts); return texts.map(() => new Float32Array(dimensions).fill(0.1)); } });
          expect(result.embedded).toBe(0);
          expect(result.complete).toBe(false);
          expect(result.blocked).toBe(1);
        } else await verifySearchRoundTrip(engine);
        expect(calls).toBe(1);
        expect(await engine.executeRaw(`SELECT to_jsonb(p) AS page,
          (SELECT jsonb_agg(to_jsonb(cc) ORDER BY cc.id) FROM content_chunks cc WHERE cc.page_id=p.id) AS chunks
          FROM pages p WHERE source_id='default'`)).toEqual(before);
      });
    }
    for (const archiveFirst of [true, false]) {
      test.skipIf(kind !== 'postgres')(`archived eligibility: PostgreSQL serializes ${archiveFirst ? 'archive before invalidation' : 'invalidation before archive'}`, async () => {
        const { sourceId, snapshot } = await seedArchivedEligibility('drift');
        await engine.executeRaw('UPDATE sources SET archived=false WHERE id=$1', [sourceId]);
        const before = await snapshot();
        const other = new PostgresEngine();
        assertSafeE2eDatabaseUrl(process.env.DATABASE_URL!);
        await other.connect({ database_url: process.env.DATABASE_URL! });
        const original = engine.executeRaw;
        const started = Promise.withResolvers<number>();
        let mutation: Promise<number> | undefined;
        let archive: Promise<void> | undefined;
        let blocked = false;
        const observeWait = async (tx: BrainEngine, pid: number) => {
          for (let attempt = 0; attempt < 100; attempt++) {
            const [row] = await original.call(tx, 'SELECT EXISTS(SELECT 1 FROM pg_locks WHERE pid=$1 AND NOT granted) AS blocked', [pid]) as Array<{ blocked: boolean }>;
            if (row.blocked) return true;
            await Bun.sleep(10);
          }
          return false;
        };
        engine.executeRaw = async function(this: BrainEngine, sql, params) {
          if (!sql.startsWith('SELECT id FROM sources WHERE ($1::text')) return original.call(this, sql, params);
          if (archiveFirst) {
            const [backend] = await original.call(this, 'SELECT pg_backend_pid() AS pid') as Array<{ pid: number }>;
            started.resolve(backend.pid);
            return original.call(this, sql, params);
          }
          const rows = await original.call(this, sql, params);
          archive = other.transaction(async tx => {
            const [backend] = await tx.executeRaw<{ pid: number }>('SELECT pg_backend_pid() AS pid');
            started.resolve(backend.pid);
            await tx.executeRaw('UPDATE sources SET archived=true WHERE id=$1', [sourceId]);
          });
          blocked = await observeWait(this, await started.promise);
          return rows;
        } as BrainEngine['executeRaw'];
        try {
          if (archiveFirst) {
            await other.transaction(async tx => {
              await tx.executeRaw('UPDATE sources SET archived=true WHERE id=$1', [sourceId]);
              mutation = engine.invalidateContentDriftEmbeddings({ sourceId });
              const pid = await Promise.race([started.promise, mutation.then(() => null)]);
              expect(pid).not.toBeNull();
              if (pid !== null) blocked = await observeWait(tx, pid);
            });
          } else mutation = engine.invalidateContentDriftEmbeddings({ sourceId });
          expect(await mutation).toBe(archiveFirst ? 0 : 1);
          await archive;
          expect(blocked).toBe(true);
          if (archiveFirst) expect(await snapshot()).toEqual(before);
          else expect((await engine.executeRaw<{ present: boolean }>(`SELECT cc.embedding IS NOT NULL AS present
            FROM content_chunks cc JOIN pages p ON p.id=cc.page_id WHERE p.source_id=$1`, [sourceId]))[0].present).toBe(false);
          expect((await engine.executeRaw<{ archived: boolean }>('SELECT archived FROM sources WHERE id=$1', [sourceId]))[0].archived).toBe(true);
        } finally {
          await mutation?.catch(() => {});
          await archive?.catch(() => {});
          engine.executeRaw = original;
          await other.disconnect();
        }
      }, 20_000);
    }
    });
    describe('explicit archived admission', () => {
      afterEach(async () => {
        await truncateCascade(engine, ['pages']);
        await engine.executeRaw("UPDATE sources SET archived=false WHERE id='default'");
      });
      async function seedExplicit(scenario: string) {
        const sourceId = 'synthetic-explicit-archive';
        await engine.executeRaw('INSERT INTO sources(id,name) VALUES($1,$1) ON CONFLICT(id) DO UPDATE SET archived=false', [sourceId]);
        for (const source of ['default', sourceId]) {
          const slug = source === sourceId ? 'archived-target' : 'eligibility';
          const text = source === sourceId ? 'Synthetic archived eligibility payload.' : 'Synthetic active eligibility payload.';
          await engine.putPage(slug, { type: 'note', title: 'Synthetic eligibility', compiled_truth: text }, { sourceId: source });
          await installFixtureChunks(engine, slug, [{ chunk_index: 0, chunk_source: 'compiled_truth', chunk_text: text,
            ...(source === sourceId && scenario === 'current' && { embedding: new Float32Array(dimensions).fill(0.1) }) }], { sourceId: source });
        }
        await engine.executeRaw('UPDATE pages SET embedding_signature=$1', [`${model}:${dimensions}`]);
        if (scenario === 'unsealed') await engine.executeRaw('UPDATE pages SET text_projection_revision=NULL WHERE source_id=$1', [sourceId]);
        if (scenario === 'chunkless') await engine.executeRaw('DELETE FROM content_chunks WHERE page_id IN (SELECT id FROM pages WHERE source_id=$1)', [sourceId]);
        await engine.executeRaw('UPDATE sources SET archived=true WHERE id=$1', [sourceId]);
        const snapshot = () => engine.executeRaw(`SELECT to_jsonb(p) AS page,
          (SELECT jsonb_agg(to_jsonb(cc) ORDER BY cc.id) FROM content_chunks cc WHERE cc.page_id=p.id) AS chunks
          FROM pages p WHERE p.source_id=$1 ORDER BY p.id`, [sourceId]);
        return { sourceId, snapshot };
      }
      for (const route of ['slug', 'slugs', 'all'] as const) {
        for (const scenario of ['null', 'current', 'unsealed', 'chunkless']) {
          for (const scoped of [false, true]) {
            test(`${route} refuses ${scenario} archived work ${scoped ? 'within its source' : 'without hiding active work'}`, async () => {
              const { sourceId, snapshot } = await seedExplicit(scenario);
              const before = await snapshot();
              const inputs: string[] = [];
              __setEmbedTransportForTests(async ({ values }) => {
                inputs.push(...values);
                return { values, warnings: [], embeddings: values.map(() => Array(dimensions).fill(0.1)), usage: { tokens: 8 } };
              });
              const target = route === 'all' ? { all: true } : route === 'slugs'
                ? { slugs: scoped ? ['archived-target'] : ['archived-target', 'eligibility'] } : { slug: 'archived-target' };
              const result = await runEmbedCore(engine, { ...target, ...(scoped && { sourceId }), quiet: true });
              expect(result.failures).toBe(1);
              expect(result.failure_samples.join(' ')).toContain('archived');
              expect(result.failure_samples.join(' ')).toContain('gbrain sources restore');
              expect(result.failure_samples.join(' ')).not.toContain('Synthetic archived eligibility payload.');
              const live = !scoped && route !== 'slug';
              expect(result.embedded).toBe(live ? 1 : 0);
              expect(inputs).toHaveLength(live ? 1 : 0);
              if (live) expect(inputs[0]).toContain('Synthetic active eligibility payload.');
              expect(await snapshot()).toEqual(before);
              expect((await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM content_chunks cc
                JOIN pages p ON p.id=cc.page_id WHERE p.source_id='default' AND cc.embedding IS NOT NULL`))[0].n).toBe(live ? 1 : 0);
            });
          }
          test(`${route} preserves dry-run counts and archived ${scenario} bytes`, async () => {
            const { sourceId, snapshot } = await seedExplicit(scenario);
            const before = await snapshot();
            let calls = 0;
            __setEmbedTransportForTests(async () => { calls++; throw new Error('Dry run must not dispatch'); });
            const target = route === 'all' ? { all: true } : route === 'slugs' ? { slugs: ['archived-target'] } : { slug: 'archived-target' };
            const result = await runEmbedCore(engine, { ...target, sourceId, dryRun: true, quiet: true });
            expect(result.failures).toBe(0);
            expect(result.embedded).toBe(0);
            expect(result.would_embed).toBe(route === 'all' ? (['null', 'current'].includes(scenario) ? 1 : 0) : scenario === 'current' ? 0 : 1);
            expect(calls).toBe(0);
            expect(await snapshot()).toEqual(before);
          });
        }
        test(`${route} preserves active source-scoped admission with an identically named archive`, async () => {
          const { snapshot } = await seedArchivedEligibility('null');
          const before = await snapshot();
          const inputs: string[] = [];
          __setEmbedTransportForTests(async ({ values }) => {
            inputs.push(...values);
            return { values, warnings: [], embeddings: values.map(() => Array(dimensions).fill(0.1)), usage: { tokens: 8 } };
          });
          const target = route === 'all' ? { all: true } : route === 'slugs' ? { slugs: ['eligibility'] } : { slug: 'eligibility' };
          const result = await runEmbedCore(engine, { ...target, sourceId: 'default', quiet: true });
          expect(result.embedded).toBe(1);
          expect(result.failures).toBe(0);
          expect(inputs).toHaveLength(1);
          expect(inputs[0]).toContain('Synthetic active eligibility payload.');
          expect(await snapshot()).toEqual(before);
        });
        test(`${route} reports an archive racing installation without holding provider locks`, async () => {
          await seedArchivedEligibility('null');
          const before = await engine.executeRaw(`SELECT to_jsonb(p) AS page,
            (SELECT jsonb_agg(to_jsonb(cc) ORDER BY cc.id) FROM content_chunks cc WHERE cc.page_id=p.id) AS chunks
            FROM pages p WHERE p.source_id='default'`);
          let calls = 0;
          __setEmbedTransportForTests(async ({ values }) => {
            calls++;
            await engine.transaction(async tx => {
              await tx.executeRaw("SET LOCAL statement_timeout='1s'");
              await tx.executeRaw("UPDATE sources SET archived=true WHERE id='default'");
            });
            return { values, warnings: [], embeddings: values.map(() => Array(dimensions).fill(0.1)), usage: { tokens: 8 } };
          });
          const target = route === 'all' ? { all: true } : route === 'slugs' ? { slugs: ['eligibility'] } : { slug: 'eligibility' };
          const result = await runEmbedCore(engine, { ...target, sourceId: 'default', quiet: true });
          expect(calls).toBe(1);
          expect(result.embedded).toBe(0);
          expect(result.failures).toBe(1);
          expect(result.failure_samples.join(' ')).toContain('archived');
          expect(await engine.executeRaw(`SELECT to_jsonb(p) AS page,
            (SELECT jsonb_agg(to_jsonb(cc) ORDER BY cc.id) FROM content_chunks cc WHERE cc.page_id=p.id) AS chunks
            FROM pages p WHERE p.source_id='default'`)).toEqual(before);
        });
      }
      for (const route of ['slug', 'slugs'] as const) {
        for (const chunkless of [false, true]) {
          test(`${route} reports archive after ${chunkless ? 'chunkless' : 'sealed'} preparation before dispatch`, async () => {
            await seedArchivedEligibility('null');
            if (chunkless) await engine.executeRaw("DELETE FROM content_chunks WHERE page_id IN (SELECT id FROM pages WHERE source_id='default')");
            const before = await engine.executeRaw(`SELECT to_jsonb(p) AS page,
              (SELECT jsonb_agg(to_jsonb(cc) ORDER BY cc.id) FROM content_chunks cc WHERE cc.page_id=p.id) AS chunks
              FROM pages p WHERE p.source_id='default'`);
            const original = engine.transaction;
            let archived = false, calls = 0;
            engine.transaction = async function<T>(this: BrainEngine, run: (tx: BrainEngine) => Promise<T>): Promise<T> {
              const result = await original.call(this, run) as T;
              if (!archived && (result as { snapshot?: { page: { source_id: string } } })?.snapshot?.page.source_id === 'default') {
                archived = true;
                await engine.executeRaw("UPDATE sources SET archived=true WHERE id='default'");
              }
              return result;
            };
            __setEmbedTransportForTests(async () => { calls++; throw new Error('Prepared archived work must not dispatch'); });
            try {
              const target = route === 'slugs' ? { slugs: ['eligibility'] } : { slug: 'eligibility' };
              const result = await runEmbedCore(engine, { ...target, sourceId: 'default', quiet: true });
              expect(archived).toBe(true);
              expect(calls).toBe(0);
              expect(result.embedded).toBe(0);
              expect(result.failures).toBe(1);
              expect(result.failure_samples.join(' ')).toContain('archived');
              expect(await engine.executeRaw(`SELECT to_jsonb(p) AS page,
                (SELECT jsonb_agg(to_jsonb(cc) ORDER BY cc.id) FROM content_chunks cc WHERE cc.page_id=p.id) AS chunks
                FROM pages p WHERE p.source_id='default'`)).toEqual(before);
            } finally { engine.transaction = original; }
          });
        }
      }
    });
  });
}

if (backends.includes('pglite')) {
test('explicit archived admission: actual CLI refuses all three routes without leaking content or dispatching archives', async () => {
  const home = mkdtempSync(join(tmpdir(), 'explicit-archive-cli-'));
  const data = join(home, '.gbrain');
  mkdirSync(data);
  const database = join(data, 'brain.pglite');
  const calls = join(home, 'calls.jsonl');
  const preload = join(home, 'provider.ts');
  const privateBody = 'SYNTHETIC_ARCHIVED_CLI_BODY_NEVER_PRINT';
  const credential = 'synthetic-only-never-print';
  writeFileSync(join(data, 'config.json'), JSON.stringify({ engine: 'pglite', database_path: database,
    embedding_model: model, embedding_dimensions: dimensions, openai_api_key: credential }));
  writeFileSync(preload, `import { appendFileSync } from 'node:fs';
    import { __setEmbedTransportForTests } from ${JSON.stringify(join(import.meta.dir, '../src/core/ai/gateway.ts'))};
    globalThis.fetch = async () => { throw new Error('Synthetic fixture forbids network'); };
    __setEmbedTransportForTests(async ({values}) => {
      appendFileSync(${JSON.stringify(calls)}, JSON.stringify(values)+'\\n');
      return { values, warnings: [], embeddings: values.map(() => Array(8).fill(0.1)), usage: { tokens: 8 } };
    });`);
  const engine = new PGLiteEngine();
  const snapshot = () => engine.executeRaw(`SELECT to_jsonb(p) AS page,
    (SELECT jsonb_agg(to_jsonb(cc) ORDER BY cc.id) FROM content_chunks cc WHERE cc.page_id=p.id) AS chunks
    FROM pages p WHERE source_id='synthetic-archive'`);
  const env = { PATH: process.env.PATH, HOME: home, GBRAIN_HOME: home, GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_CI_DISABLE_TEST_ENV_FILE: '1' };
  const run = async (args: string[]) => {
    const child = Bun.spawn([process.execPath, '--no-env-file', '--preload', preload,
      join(import.meta.dir, '../src/cli.ts'), 'embed', ...args], { cwd: home, env, stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { stdout, stderr, code };
  };
  try {
    await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      resetGateway();
      configureGateway({ embedding_model: model, embedding_dimensions: dimensions, env: { OPENAI_API_KEY: credential } });
      await engine.connect({ database_path: database, embedding_dimensions: dimensions } as never);
      await engine.initSchema();
      await runSchemaTransition(engine, dimensions);
      await engine.setConfig('embedding_model', model);
      await engine.setConfig('embedding_dimensions', String(dimensions));
      await engine.executeRaw("INSERT INTO sources(id,name) VALUES('synthetic-archive','Synthetic archive')");
      for (const [sourceId, slug, text] of [['synthetic-archive', 'archived-target', privateBody], ['default', 'active-target', 'Synthetic active CLI control.']]) {
        await engine.putPage(slug, { type: 'note', title: 'Synthetic CLI control', compiled_truth: text }, { sourceId });
        await installFixtureChunks(engine, slug, [{ chunk_index: 0, chunk_source: 'compiled_truth', chunk_text: text }], { sourceId });
      }
      await engine.executeRaw("UPDATE sources SET archived=true WHERE id='synthetic-archive'");
      const before = await snapshot();
      await engine.disconnect();
      for (const args of [['archived-target'], ['--slugs', 'archived-target'], ['--all']]) {
        writeFileSync(calls, '');
        const dryRun = await run([...args, '--dry-run']);
        expect(dryRun.code).toBe(0);
        expect(readFileSync(calls, 'utf8')).toBe('');
        // An explicit backfill is paid work: authorized here so the archived-source refusal is what the run hits.
        const result = await run([...args, '--yes']);
        expect({ code: result.code, diagnostic: result.code === 1 ? '' : result.stderr }).toEqual({ code: 1, diagnostic: '' });
        expect(result.stderr).toContain('gbrain sources restore');
        expect(result.stdout + result.stderr).not.toContain(privateBody);
        expect(result.stdout + result.stderr).not.toContain(credential);
        const inputs: string[][] = readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
        expect(inputs.flat().some(text => text.includes(privateBody))).toBe(false);
        expect(inputs.length).toBe(args[0] === '--all' ? 1 : 0);
        await engine.connect({ database_path: database });
        expect(await snapshot()).toEqual(before);
        await engine.disconnect();
      }
      expect((await run(['active-target', '--yes'])).code).toBe(0);
    });
  } finally {
    await engine.disconnect();
    resetGateway();
    rmSync(home, { recursive: true, force: true });
  }
}, 120_000);
}
