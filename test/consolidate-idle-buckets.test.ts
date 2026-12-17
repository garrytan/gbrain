/**
 * An entity whose facts cannot form a take costs the consolidate phase only the reads that establish that. Such
 * entities stay unconsolidated forever, so every cycle visits all of them: it used to load claim shapes and trust
 * tiers, look up the entity page, read its highest take number and issue a tie cleanup for each one.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { runPhaseConsolidate } from '../src/core/cycle/phases/consolidate.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const SOURCE = 'idle-buckets';
const ENTITIES = 24;
const OLD = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
const vector = (hot: number) => `[${Array.from({ length: 1536 }, (_, i) => (i === hot ? 1 : 0)).join(',')}]`;

for (const backend of testBackends()) {
  describe(`consolidate on entities with nothing to promote (${backend})`, () => {
    let engine: BrainEngine;

    /** `embedded`: give the fact a current embedding pointing along axis `embedded`. */
    async function fact(entity: string, text: string, opts: { embedded?: number; mrr?: number } = {}): Promise<void> {
      const embedded = opts.embedded === undefined ? null : vector(opts.embedded);
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, valid_from, embedding, embedded_at, embedding_model, embedded_text_hash, claim_metric, claim_value, claim_unit, claim_period)
         VALUES ($1, $2, $3, 'fact', 'test', $4::timestamptz, $5::text::vector, $6::timestamptz, $7, $8, $9, $10::double precision, $11, $12)`,
        [SOURCE, entity, text, OLD, embedded, embedded ? OLD : null, embedded ? 'openai:text-embedding-3-large' : null,
          embedded ? new Bun.CryptoHasher('md5').update(text).digest('hex') : null,
          opts.mrr === undefined ? null : 'mrr', opts.mrr ?? null, opts.mrr === undefined ? null : 'USD', opts.mrr === undefined ? null : 'monthly']);
    }

    async function entity(slug: string): Promise<void> {
      await engine.putPage(slug, { type: 'company', title: slug, compiled_truth: 'An example company.', timeline: '', frontmatter: {}, content_hash: `h-${slug}` }, { sourceId: SOURCE });
    }

    async function clear(): Promise<void> {
      await engine.executeRaw('DELETE FROM derived_generations WHERE source_id = $1', [SOURCE]);
      await engine.executeRaw('DELETE FROM takes WHERE page_id IN (SELECT id FROM pages WHERE source_id = $1)', [SOURCE]);
      await engine.executeRaw('DELETE FROM facts WHERE source_id = $1', [SOURCE]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [SOURCE]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [SOURCE]);
    }

    beforeAll(async () => {
      if (backend === 'postgres') {
        const postgres = new PostgresEngine();
        await postgres.connect({ database_url: requirePostgresTestDatabase(), poolSize: 3 });
        engine = postgres;
      } else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        engine = pglite;
      }
      configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: { ...process.env } });
      await engine.initSchema();
    }, 180_000);

    afterAll(async () => {
      resetGateway();
      await engine.disconnect();
    });

    beforeEach(async () => {
      await clear();
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [SOURCE]);
    });

    afterEach(clear);

    /** Runs the phase and reports the SQL text of every `executeRaw` it issued. */
    async function consolidate() {
      const statements: string[] = [];
      const counted = new Proxy(engine, { get(target, key) {
        const member = Reflect.get(target, key, target);
        if (key === 'executeRaw') return async (...args: Parameters<BrainEngine['executeRaw']>) => {
          statements.push(String(args[0]));
          return target.executeRaw(...args);
        };
        return typeof member === 'function' ? member.bind(target) : member;
      } });
      return { result: await runPhaseConsolidate(counted, { sourceId: SOURCE }), statements };
    }

    test('facts without embeddings cost no statement of their own', async () => {
      for (let i = 0; i < ENTITIES; i++) {
        await entity(`companies/example-${i}`);
        for (const word of ['alpha', 'beta', 'gamma']) await fact(`companies/example-${i}`, `note ${word}`);
      }
      const { result, statements } = await consolidate();
      expect(result.status).toBe('ok');
      expect(result.details.buckets_processed).toBe(ENTITIES);
      expect(result.details.facts_consolidated).toBe(0);
      // Only what the phase reads once: nothing scales with the entities.
      expect(statements.length).toBeLessThan(15);
    }, 120_000);

    test('embedded facts that do not cluster never read the entity page or its takes', async () => {
      for (let i = 0; i < ENTITIES; i++) {
        await entity(`companies/example-${i}`);
        for (const [axis, word] of ['alpha', 'beta', 'gamma'].entries()) await fact(`companies/example-${i}`, `note ${word}`, { embedded: axis });
      }
      const { result, statements } = await consolidate();
      expect(result.status).toBe('ok');
      expect(result.details.buckets_processed).toBe(ENTITIES);
      expect(result.details.facts_consolidated).toBe(0);
      expect(statements.filter(sql => /FROM takes WHERE page_id/.test(sql))).toEqual([]);
      expect(statements.filter(sql => /DELETE FROM derived_generations/.test(sql))).toEqual([]);
    }, 120_000);

    test('two facts that cluster still become a take', async () => {
      await entity('companies/acme-example');
      for (const word of ['alpha', 'beta', 'gamma']) await fact('companies/acme-example', `Acme Example ships widgets ${word}`, { embedded: 0 });
      const { result } = await consolidate();
      expect(result.details.facts_consolidated).toBeGreaterThanOrEqual(2);
      expect(result.details.takes_written).toBeGreaterThanOrEqual(1);
    }, 120_000);

    test('facts on a page that names readers still never become a take', async () => {
      await entity('companies/acme-example');
      await entity('meetings/members-only');
      for (const word of ['alpha', 'beta', 'gamma']) await fact('companies/acme-example', `Acme Example note ${word}`);
      for (const word of ['alpha', 'beta', 'gamma']) await fact('companies/acme-example', `Acme Example ships widgets ${word}`, { embedded: 0 });
      await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"readable_by":["member-example"]}'::jsonb WHERE source_id = $1 AND slug = 'meetings/members-only'`, [SOURCE]);
      await engine.executeRaw(`UPDATE facts SET source_markdown_slug = 'meetings/members-only' WHERE source_id = $1 AND embedding IS NOT NULL`, [SOURCE]);
      const { result } = await consolidate();
      expect(result.status).toBe('ok');
      expect(result.details.buckets_processed).toBe(1);
      expect(result.details.facts_consolidated).toBe(0);
      expect(result.details.takes_written).toBe(0);
    }, 120_000);

    test('a held tie is cleared once its facts stop clustering', async () => {
      const slug = 'companies/acme-example';
      await entity(slug);
      await fact(slug, 'Acme Example monthly revenue is high', { embedded: 0, mrr: 100 });
      await fact(slug, 'Acme Example monthly revenue is low', { embedded: 0, mrr: 50 });
      await fact(slug, 'Acme Example has an office');
      const ties = () => engine.executeRaw(`SELECT 1 FROM derived_generations WHERE source_id = $1 AND state = 'held' AND held_reason = 'tie'`, [SOURCE]);
      expect((await consolidate()).result.details.clusters_held_same_instant).toBe(1);
      expect((await ties()).length).toBe(1);
      await engine.executeRaw('UPDATE facts SET embedded_text_hash = NULL WHERE source_id = $1', [SOURCE]);
      expect((await consolidate()).result.details.clusters_held_same_instant).toBe(0);
      expect((await ties()).length).toBe(0);
    }, 120_000);
  });
}
