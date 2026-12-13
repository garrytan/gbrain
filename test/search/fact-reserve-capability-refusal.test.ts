/**
 * The facts block (`applyFactsBlock`) reads a slot value's window through `slotWindows`, whose entity lookup
 * uses `listReadablePageSlugs`. An engine that refuses that read (`engine_capability_missing`, as the Rust engine
 * does for a read it does not model) must stop the search that needs it: the block's own fail-open catches
 * used to turn the refusal into an empty window map and then into the unchanged results, so a search on that
 * engine looked healthy and was wrong. Any other read failure still falls open, and an engine that serves the
 * read (PGLite, Postgres) answers exactly as before. The block's entity-page read (`listReadableEntityPages`) follows
 * the same rule.
 *
 * The facts arm (`applyFactsArm`, the default arm without a token budget) lets two error classes through each of its
 * fail-open catches: a refused capability, and the end of the caller's deadline (a statement deadline, a cancelled
 * statement, the read deadline or a preparation's deadline or abort). Its catches used to answer either one as if the
 * read had found nothing: no row count, no entity page, no superseded stamp, or the page rows unchanged. Any other
 * error still falls open as before.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { capabilityMissing } from '../../src/core/rust-engine/errors.ts';
import { valueHash } from '../../src/core/chronicle/ontology.ts';
import { applyFactsArm, applyFactsBlock } from '../../src/core/search/facts-arm.ts';
import { ReadDeadlineError } from '../../src/core/read-deadline.ts';
import { StatementDeadlineError } from '../../src/core/statement-deadline.ts';
import { PreparationDeadlineError } from '../../src/core/persistence/bounded-reads.ts';
import { persistencePostgresTemplate } from '../helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from '../helpers/test-backends.ts';
import { newSource, page, putPage } from '../helpers/pinned-questions-fixture.ts';

const QUESTION = 'Dana Example started as a night clerk and became a day manager';
const CONVERSATION = 'cli:extract-conversation-facts:v1';
type Row = { result_type?: string; chunk_text?: string; slug?: string; page_slug?: string; superseded_claim?: unknown; fact_row?: { observed?: string; observed_unavailable?: true } };

/** `base` with `member` rejecting with `error()`; every other member is the real one. */
const rejecting = (base: BrainEngine, member: string, error: () => Error): BrainEngine => new Proxy(base, { get(target, prop) {
  if (prop === member) return () => Promise.reject(error());
  const v = (target as unknown as Record<string, unknown>)[prop as string];
  return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
} }) as BrainEngine;

/** `base` with `getConfig(key)` rejecting with `error()`; every other key and member is the real one. */
const rejectingConfig = (base: BrainEngine, key: string, error: () => Error): BrainEngine => new Proxy(base, { get(target, prop) {
  if (prop === 'getConfig') return (k: string) => (k === key ? Promise.reject(error()) : target.getConfig(k));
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

  describe(`applyFactsArm with a refused or deadline-ended read (${backend})`, () => {
    let engine: BrainEngine;
    let sourceId: string;
    let close: (() => Promise<void>) | undefined;
    let dispose: (() => Promise<void>) | undefined;
    const PAGE_ROW = { slug: 'notes/dana-history', page_id: 1, title: 'Dana history', type: 'note', chunk_text: 'Dana Example history',
      chunk_source: 'compiled_truth', chunk_id: 1, chunk_index: 0, score: 1, stale: false };

    const arm = async (eng: BrainEngine, rowCap: () => Promise<number> = async () => 10) => (await applyFactsArm(eng, QUESTION,
      [{ ...PAGE_ROW, source_id: sourceId }] as never, { sourceIds: [sourceId], remote: false, rowCap })) as Row[];
    const facts = (rows: Row[]) => rows.filter(r => r.result_type === 'fact');

    // Each error class a catch of the arm must let through.
    const STOPS: Array<[string, () => Error]> = [
      ['a refused capability', () => capabilityMissing('facts', 'probe')],
      ['a statement deadline', () => new StatementDeadlineError(5)],
      ['a cancelled statement (57014)', () => Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' })],
      ['the read deadline', () => new ReadDeadlineError()],
      ['a preparation deadline', () => new PreparationDeadlineError('facts', null)],
      ['a preparation clock abort (claim_lost)', () => Object.assign(new Error('the claim was lost'), { code: 'claim_lost' })],
    ];
    // The reads behind each catch of the arm: the caller's row count, the entity pages, the observation dates, the
    // quoted-page check (the outer catch) and the superseded-claim lookup. The brain time zone read is a separate case.
    const READS = ['listReadableEntityPages', 'listAdmittedPageDateFields', 'listFactQuotedPageMatches', 'listTypedClaimFactsAtPages'];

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
      await putPage(engine, sourceId, 'dana-example', page('person', 'Dana Example', 'Dana Example works at the store.'));
      for (const [text, from, role] of [['Dana Example started as a night clerk.', '2020-06-01', 'Night Clerk'], ['Dana Example became a day manager.', '2022-06-01', 'Day Manager']] as const) {
        await engine.executeRaw(
          `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status, claim_metric)
           VALUES ($1, 'dana-example', $2, 'fact', $3, 'world', 1, $4::timestamptz, 'role', $5, $6, 'active', 'role')`,
          [sourceId, text, CONVERSATION, from + 'T00:00:00Z', role, valueHash(role)]);
      }
      // The newer fact was said on a dated meeting page, so the observation-date read runs.
      await putPage(engine, sourceId, 'meetings/dana-review', page('meeting', 'Dana review', 'Dana Example review.', 'date: 2022-05-20\n'));
      await engine.executeRaw(`UPDATE facts SET source_markdown_slug = 'meetings/dana-review' WHERE source_id = $1 AND value = 'Day Manager'`, [sourceId]);
    }, 120_000);
    afterAll(async () => { await engine?.disconnect(); await close?.(); await dispose?.(); });

    test('an engine that serves every read adds the facts after the page row, each naming its entity page', async () => {
      const rows = await arm(engine);
      expect(rows[0]!.slug).toBe(PAGE_ROW.slug);
      expect(facts(rows).length).toBe(2);
      expect(facts(rows).map(r => r.page_slug)).toEqual(['dana-example', 'dana-example']);
      expect(facts(rows).map(r => r.fact_row?.observed)).toEqual(['2022-05-20', undefined]);
    });

    for (const [what, error] of STOPS) {
      for (const read of READS) {
        test(`${what} in ${read} rejects with that error`, async () => {
          const thrown = error();
          await expect(arm(rejecting(engine, read, () => thrown))).rejects.toBe(thrown);
        });
      }
      test(`${what} in the brain time zone read rejects with that error`, async () => {
        const thrown = error();
        await expect(arm(rejectingConfig(engine, 'brain.timezone', () => thrown))).rejects.toBe(thrown);
      });
      test(`${what} in the caller's row count rejects with that error`, async () => {
        const thrown = error();
        await expect(arm(engine, () => Promise.reject(thrown))).rejects.toBe(thrown);
      });
    }

    // Any other error keeps its fail-open answer.
    test('any other entity-page read error returns the facts without naming their page', async () => {
      const rows = await arm(rejecting(engine, 'listReadableEntityPages', () => new Error('transient read failure')));
      expect(facts(rows).length).toBe(2);
      expect(facts(rows).map(r => r.page_slug)).toEqual([undefined, undefined]);
    });

    test('any other observation-date read error returns the facts marked observed_unavailable', async () => {
      const rows = await arm(rejecting(engine, 'listAdmittedPageDateFields', () => new Error('transient read failure')));
      expect(facts(rows).map(r => r.fact_row?.observed_unavailable)).toEqual([true, true]);
    });

    test('any other brain time zone read error returns the facts with their observation dates', async () => {
      const rows = await arm(rejectingConfig(engine, 'brain.timezone', () => new Error('transient read failure')));
      expect(facts(rows).map(r => r.fact_row?.observed)).toEqual(['2022-05-20', undefined]);
    });

    test('any other quoted-page check error returns the page rows unchanged', async () => {
      const rows = await arm(rejecting(engine, 'listFactQuotedPageMatches', () => new Error('transient read failure')));
      expect(rows.map(r => r.slug)).toEqual([PAGE_ROW.slug]);
    });

    test('any other superseded-claim lookup error returns the facts, no page row stamped', async () => {
      const rows = await arm(rejecting(engine, 'listTypedClaimFactsAtPages', () => new Error('transient read failure')));
      expect(facts(rows).length).toBe(2);
      expect(rows.some(r => r.superseded_claim)).toBe(false);
    });

    test("any other row-count error returns the page rows unchanged", async () => {
      const rows = await arm(engine, () => Promise.reject(new Error('transient read failure')));
      expect(rows.map(r => r.slug)).toEqual([PAGE_ROW.slug]);
    });
  });
}
