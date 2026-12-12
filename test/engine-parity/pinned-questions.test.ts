/**
 * Contract: the pinned-question insert, the read of one pin and the listing are typed engine members that answer the same
 * on every engine, the Rust store included. An insert returns the new row, or null when the source already has a pin under
 * that slug (the first row stands); a read of an unknown pin is null; the listing is by source id in byte order, then by
 * creation, and keeps the archived pins out unless they are named by state or asked for.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Regression: a listing that orders sources by the database collation (not bytes) or lists archived pins would show a
 *    different `gbrain questions list` on one engine than another.
 *  - Why existing coverage misses it: test/questions-cli.test.ts runs the command on PGLite only.
 *  - Seam: none. Pins are written through the member; the state change that archives one has no typed writer yet, so the
 *    SQL arms archive a pin with one statement after the Rust arm has stopped on it (updatePinState is raw SQL).
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const insert = (engine: BrainEngine, sourceId: string, slug: string, over: Record<string, unknown> = {}) => engine.insertPinnedQuestion({
  sourceId, slug, question: `Question for ${slug}?`, scopeSlugPrefix: null, scopeEntity: null, state: 'active', inactiveReason: null,
  publishMode: 'publish', createdBy: 'cli', ...over,
});

/** A row with its id and instants named by form so two engines' rows compare by what they hold. */
const view = (row: Record<string, unknown> | null) => row && Object.fromEntries(Object.entries(row).map(([key, value]) =>
  [key, key === 'id' ? typeof value : value instanceof Date ? 'date' : value]));

describe('engine parity: pinned questions', () => {
  parityTest('an insert returns the new row once; a second insert under the same slug returns null; a read finds the pin or null', {
    methods: ['insertPinnedQuestion', 'readPinnedQuestion'],
  }, async (engine, backend) => {
    await createSource(engine, backend, 'pin-src');
    const first = await insert(engine, 'pin-src', 'questions/where-is-acme', { scopeSlugPrefix: 'companies/', scopeEntity: 'companies/acme-example' });
    const again = await insert(engine, 'pin-src', 'questions/where-is-acme', { question: 'Different words?' });
    expect(first).not.toBeNull();
    expect(again).toBeNull();
    const read = await engine.readPinnedQuestion('pin-src', 'questions/where-is-acme');
    expect(read).toMatchObject({ question: 'Question for questions/where-is-acme?', state: 'active', scope_entity: 'companies/acme-example', answer_revision: 0 });
    expect(await engine.readPinnedQuestion('pin-src', 'questions/missing')).toBeNull();
    expect(await engine.readPinnedQuestion('other-src', 'questions/where-is-acme')).toBeNull();
    const inactive = await insert(engine, 'pin-src', 'questions/paused', { state: 'inactive', inactiveReason: 'no_model_key', publishMode: 'draft', createdBy: 'mcp:test' });
    return { first: view(first), read: view(read), inactive: view(inactive) };
  });

  parityTest('the listing is by source id in byte order, then creation, and leaves archived pins out unless a state or the flag names them', {
    methods: ['insertPinnedQuestion', 'listPinnedQuestions', 'executeRaw'],
  }, async (engine, backend) => {
    for (const id of ['b-src', 'ab-src', 'a-z-src']) await createSource(engine, backend, id);
    // Created in this order; the listing orders by source id in byte order ('a-z-src' < 'ab-src' < 'b-src': the hyphen sorts before a letter, which a locale collation does not do), then by creation.
    for (const [src, slug] of [['b-src', 'q/one'], ['ab-src', 'q/two'], ['a-z-src', 'q/three'], ['b-src', 'q/four'], ['ab-src', 'q/five']] as const) {
      await insert(engine, src, slug);
    }
    const names = async (filter: Parameters<BrainEngine['listPinnedQuestions']>[0]) => (await engine.listPinnedQuestions(filter)).map(r => `${r.source_id}:${r.slug}`);
    const everything = await names({});
    expect(everything).toEqual(['a-z-src:q/three', 'ab-src:q/two', 'ab-src:q/five', 'b-src:q/one', 'b-src:q/four']);
    // Archive one pin; the listing reads the state the row holds. This statement is raw SQL, so the Rust arm has no writer for it yet.
    await engine.executeRaw(`UPDATE pinned_questions SET state = 'archived', archived_at = now() WHERE source_id = 'b-src' AND slug = 'q/one'`);
    const out = {
      everything: await names({}),
      withArchived: await names({ includeArchived: true }),
      sources: await names({ sourceIds: ['ab-src', 'b-src'] }),
      sourcesArchived: await names({ sourceIds: ['b-src'], includeArchived: true }),
      states: await names({ states: ['archived'] }),
      sourcesStates: await names({ sourceIds: ['ab-src', 'a-z-src'], states: ['active', 'archived'] }),
      none: await names({ sourceIds: ['nobody'] }),
      emptyStates: await names({ states: [] }),
    };
    expect(out.everything).not.toContain('b-src:q/one');
    expect(out.withArchived).toContain('b-src:q/one');
    return out;
  });

  parityTest('the listing returns whole rows, one per pin, with the table defaults', { methods: ['insertPinnedQuestion', 'listPinnedQuestions'] }, async (engine, backend) => {
    await createSource(engine, backend, 'row-src');
    await insert(engine, 'row-src', 'q/only', { scopeSlugPrefix: 'people/' });
    const rows = await engine.listPinnedQuestions({ sourceIds: ['row-src'] });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ origin: 'pin', revision: 1, answer_revision: 0, refresh_attempts: 0, answer: null, lease_token: null, archived_at: null });
    return rows.map(view);
  });
});
