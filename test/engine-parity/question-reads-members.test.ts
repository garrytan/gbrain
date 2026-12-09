/**
 * BrainEngine parity — the two pinned-question fact reads that the Rust store already serves.
 *
 * The question page, pin-record, timeline and take reads remain separately named stops because the
 * Rust store does not retain their required generation or evidence-record data. These two fact
 * reads must instead return values equal to the SQL engines after their adapters are registered.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());
const SRC = 'default';
const OTHER = 'other';
const ENTITY = 'people/alice-example';

async function served<T>(run: () => Promise<T>): Promise<T | { refused: string | null }> {
  try { return await run(); }
  catch (e) { return { refused: (e as { code?: string } | null)?.code ?? null }; }
}

async function insert(engine: BrainEngine, sourceId: string, fact: string, entitySlug: string) {
  return engine.insertFact({
    fact,
    entity_slug: entitySlug,
    visibility: 'world',
    source: 'parity-question-reads',
    valid_from: new Date('2026-01-02T03:04:05.000Z'),
  }, { source_id: sourceId });
}

describe('engine parity: pinned-question fact reads', () => {
  parityTest(
    'listQuestionEvidenceFacts returns only live facts of the requested source and entities, newest first',
    { methods: ['insertFact', 'expireFact', 'listQuestionEvidenceFacts'] },
    async (engine, backend) => {
      await createSource(engine, backend, OTHER);
      const old = await insert(engine, SRC, 'Alice led the original launch.', ENTITY);
      const expired = await insert(engine, SRC, 'Alice led a retired launch.', ENTITY);
      await engine.expireFact(expired.id);
      await insert(engine, SRC, 'A different person led it.', 'people/bob-example');
      await insert(engine, OTHER, 'Alice led another source launch.', ENTITY);
      const newest = await insert(engine, SRC, 'Alice leads the current launch.', ENTITY);

      const read = await served(() => engine.listQuestionEvidenceFacts(SRC, [ENTITY, ENTITY, 'people/missing']));
      if ('refused' in read) {
        // This stays an assertion rather than a thrown refusal: unregistering the store member must make the Rust arm red.
        expect(read).toEqual({ refused: null });
        return read;
      }
      const rows = read;
      const none = await engine.listQuestionEvidenceFacts(SRC, []);
      const shape = rows.map(row => ({
        id: Number(row.id) === Number(newest.id) ? 'newest' : Number(row.id) === Number(old.id) ? 'old' : 'unexpected',
        fact: row.fact,
        entity: row.entity_slug,
        validFrom: row.valid_from === null || row.valid_from === undefined ? null : new Date(row.valid_from as string | number | Date).toISOString(),
        hash: /^[0-9a-f]{32}$/.test(row.hash),
      }));
      expect(shape).toEqual([
        { id: 'newest', fact: 'Alice leads the current launch.', entity: ENTITY, validFrom: '2026-01-02T03:04:05.000Z', hash: true },
        { id: 'old', fact: 'Alice led the original launch.', entity: ENTITY, validFrom: '2026-01-02T03:04:05.000Z', hash: true },
      ]);
      expect(none).toEqual([]);
      return { shape, none };
    },
  );

  parityTest(
    'hasNewQuestionFacts applies source, watermark, entity and expiration boundaries',
    { methods: ['insertFact', 'expireFact', 'hasNewQuestionFacts'] },
    async (engine, backend) => {
      await createSource(engine, backend, OTHER);
      const first = await insert(engine, SRC, 'Alice first fact.', ENTITY);
      const expired = await insert(engine, SRC, 'Alice expired fact.', ENTITY);
      await engine.expireFact(expired.id);
      const otherEntity = await insert(engine, SRC, 'Bob fact.', 'people/bob-example');
      const latest = await insert(engine, SRC, 'Alice latest fact.', ENTITY);
      await insert(engine, OTHER, 'Alice other-source fact.', ENTITY);
      const facts = {
        anyAfterFirst: await served(() => engine.hasNewQuestionFacts(SRC, Number(first.id), null)),
        entityAfterFirst: await served(() => engine.hasNewQuestionFacts(SRC, Number(first.id), ENTITY)),
        otherEntityAfterFirst: await served(() => engine.hasNewQuestionFacts(SRC, Number(first.id), 'people/bob-example')),
        expiredDoesNotCount: await served(() => engine.hasNewQuestionFacts(SRC, Number(otherEntity.id), ENTITY)),
        atLatest: await served(() => engine.hasNewQuestionFacts(SRC, Number(latest.id), null)),
        otherSourceHasNewerFact: await served(() => engine.hasNewQuestionFacts(OTHER, Number(latest.id), null)),
        missing: await served(() => engine.hasNewQuestionFacts(SRC, 0, 'people/missing')),
      };
      const refusal = Object.values(facts).find(value => typeof value !== 'boolean');
      if (refusal) {
        expect(refusal).toEqual({ refused: null });
        return facts;
      }
      expect(facts).toEqual({
        anyAfterFirst: true,
        entityAfterFirst: true,
        otherEntityAfterFirst: true,
        expiredDoesNotCount: true,
        atLatest: false,
        otherSourceHasNewerFact: true,
        missing: false,
      });
      return facts;
    },
  );
});
