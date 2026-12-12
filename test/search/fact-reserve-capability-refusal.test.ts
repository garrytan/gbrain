/**
 * The facts block (`applyFactsBlock`) reads a slot value's window through `slotWindows`, whose entity lookup
 * uses `listReadablePageSlugs`. An engine that refuses that read (`engine_capability_missing`, as the Rust engine
 * does for a read it does not model) must stop the search that needs it: the block's own fail-open catches
 * used to turn the refusal into an empty window map and then into the unchanged results, so a search on that
 * engine looked healthy and was wrong. Any other read failure still falls open, and an engine that serves the
 * read (PGLite, Postgres) answers exactly as before. The block's entity-page read (`listReadableEntityPages`) follows
 * the same rule.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { capabilityMissing } from '../../src/core/rust-engine/errors.ts';
import { valueHash } from '../../src/core/chronicle/ontology.ts';
import { applyFactsBlock } from '../../src/core/search/facts-arm.ts';
import { persistencePostgresTemplate } from '../helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from '../helpers/test-backends.ts';
import { newSource } from '../helpers/pinned-questions-fixture.ts';

const QUESTION = 'Dana Example started as a night clerk and became a day manager';
const CONVERSATION = 'cli:extract-conversation-facts:v1';
type Row = { result_type?: string; chunk_text?: string };

/** `base` with `member` rejecting with `error()`; every other member is the real one. */
const rejecting = (base: BrainEngine, member: string, error: () => Error): BrainEngine => new Proxy(base, { get(target, prop) {
  if (prop === member) return () => Promise.reject(error());
  const v = (target as unknown as Record<string, unknown>)[prop as string];
  return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
} }) as BrainEngine;

for (const backend of testBackends()) {
  describe(`applyFactsBlock with a refused slot-window read (${backend})`, () => {
    let engine: BrainEngine;
    let sourceId: string;
    let close: (() => Promise<void>) | undefined;
    let dispose: (() => Promise<void>) | undefined;

    const block = async (eng: BrainEngine) => ((await applyFactsBlock(eng, QUESTION, [],
      { sourceIds: [sourceId], remote: false, budget: 5500, tokenBudget: 5500, rowCap: async () => 50 })) as Row[])
      .filter(r => r.result_type === 'fact').map(r => r.chunk_text ?? '');

    beforeAll(async () => {
      if (backend === 'postgres') {
        const template = await persistencePostgresTemplate(requirePostgresTestDatabase());
        const c = await template.clone();
        engine = c.engine; close = c.close; dispose = template.dispose;
      } else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
      }
      sourceId = await newSource(engine);
      for (const [text, from, role] of [['Dana Example started as a night clerk.', '2020-06-01', 'Night Clerk'], ['Dana Example became a day manager.', '2022-06-01', 'Day Manager']] as const) {
        await engine.executeRaw(
          `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status)
           VALUES ($1, 'dana-example', $2, 'fact', $3, 'world', 1, $4::timestamptz, 'role', $5, $6, 'active')`,
          [sourceId, text, CONVERSATION, from + 'T00:00:00Z', role, valueHash(role)]);
      }
    }, 120_000);
    afterAll(async () => { await engine?.disconnect(); await close?.(); await dispose?.(); });

    test('an engine that serves the read returns the dated facts', async () => {
      const rows = await block(engine);
      expect(rows.length).toBe(2);
      expect(rows.some(r => r.includes('night clerk'))).toBe(true);
    });

    test('a refused engine capability rejects with the refusal', async () => {
      await expect(block(rejecting(engine, 'listReadablePageSlugs', () => capabilityMissing('facts', 'listReadablePageSlugs'))))
        .rejects.toMatchObject({ code: 'engine_capability_missing' });
    });

    test('any other lookup error still returns the dated facts', async () => {
      const rows = await block(rejecting(engine, 'listReadablePageSlugs', () => new Error('transient read failure')));
      expect(rows.length).toBe(2);
    });

    // The entity-page read that names a fact's page (`listReadableEntityPages`) follows the same rule: a refusal used to
    // become an empty set, so the facts came back without their page and the search looked healthy.
    test('a refused entity-page read rejects with the refusal', async () => {
      await expect(block(rejecting(engine, 'listReadableEntityPages', () => capabilityMissing('pages', 'listReadableEntityPages'))))
        .rejects.toMatchObject({ code: 'engine_capability_missing' });
    });

    test('any other entity-page read error still returns the dated facts', async () => {
      const rows = await block(rejecting(engine, 'listReadableEntityPages', () => new Error('transient read failure')));
      expect(rows.length).toBe(2);
    });
  });
}
