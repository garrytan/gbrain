/**
 * Removing a source removes its pinned questions and their evidence rows. A pin's question page lives in its source,
 * so it goes with the source; the pin row used to stay (pinned_questions has no foreign key to sources): `gbrain
 * questions list` kept listing it, and the cycle's standing_questions phase kept trying to publish its page and to
 * refresh its answer, a model call each cooldown, for a source that no longer exists. Another source's pins stay.
 *
 * Classic PGLite brain (the removal every classic path shares) and a managed brain (the source lifecycle); the model
 * is the pinned-questions fixture's stub, so no provider is called.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { pinQuestion } from '../src/core/questions/service.ts';
import { runPhaseStandingQuestions } from '../src/core/questions/phase.ts';
import { listPins } from '../src/core/questions/store.ts';
import { removeSource } from '../src/core/sources-ops.ts';
import { runManagedSourceLifecycle } from '../src/core/persistence/source-lifecycle.ts';
import { ENTITY, MODEL, localCtx, seedBrain, stubChat } from './helpers/pinned-questions-fixture.ts';
import { managedBrain } from './helpers/managed-brain.ts';

const REMOVED_QUESTION = 'Which city does acme-example build widgets in, for the removed source?';
const KEPT_QUESTION = 'Who leads acme-example engineering, for the kept source?';

const pinsOf = async (engine: BrainEngine, sourceId: string) =>
  (await listPins(engine, { includeArchived: true })).filter(pin => pin.source_id === sourceId);
const evidenceOf = async (engine: BrainEngine, sourceId: string) =>
  Number((await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM question_evidence WHERE source_id = $1', [sourceId]))[0]!.n);

describe('classic brain', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await engine.setConfig('models.standing_questions', MODEL);
    await engine.setConfig('cycle.standing_questions.cooldown_days', '0');
  }, 120_000);
  afterAll(async () => { await engine.disconnect(); });

  test('removing a source drops its pins and evidence, and the standing_questions phase no longer asks the model about them', async () => {
    const removed = (await seedBrain(engine)).sourceId;
    const kept = (await seedBrain(engine)).sourceId;
    const answered = stubChat();
    await pinQuestion(localCtx(engine, removed), { question: REMOVED_QUESTION, scope: { entity: ENTITY } }, { chat: answered.fn });
    await pinQuestion(localCtx(engine, kept), { question: KEPT_QUESTION, scope: { entity: ENTITY } }, { chat: answered.fn });
    expect(await pinsOf(engine, removed)).toHaveLength(1);
    expect(await evidenceOf(engine, removed)).toBeGreaterThan(0);

    await removeSource(engine, { id: removed, confirmDestructive: true });

    expect(await pinsOf(engine, removed)).toEqual([]);
    expect(await evidenceOf(engine, removed)).toBe(0);
    expect((await pinsOf(engine, kept)).map(pin => pin.question)).toEqual([KEPT_QUESTION]);
    expect(await evidenceOf(engine, kept)).toBeGreaterThan(0);

    const cycle = stubChat();
    await runPhaseStandingQuestions(engine, { dryRun: false, chat: cycle.fn });
    expect(cycle.calls.filter(user => user.includes(REMOVED_QUESTION))).toEqual([]);
  }, 60_000);
});

test('managed brain: the lifecycle remove drops the removed source\'s pins and keeps another source\'s', async () => {
  await managedBrain(async ({ engine, root }) => {
    for (const id of ['gone', 'kept']) {
      const checkout = join(root, '..', id);
      mkdirSync(checkout);
      expect(await runManagedSourceLifecycle(engine, { operation: 'add', sourceId: id, path: checkout })).toMatchObject({ state: 'committed' });
      // A pin and an evidence row as a refresh records them (the question page itself is a page of the source).
      const [pin] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO pinned_questions (source_id, slug, question, created_by) VALUES ($1, 'questions/what-next', $2, 'test') RETURNING id`,
        [id, `What comes next for ${id}?`]);
      await engine.executeRaw(
        `INSERT INTO question_evidence (question_id, answer_revision, sentence_id, kind, source_id, page_slug) VALUES ($1, 1, 's1', 'page', $2, 'notes/one')`,
        [pin!.id, id]);
    }
    expect(await runManagedSourceLifecycle(engine, { operation: 'remove', sourceId: 'gone', confirmDestructive: true })).toMatchObject({ state: 'committed' });
    expect(await pinsOf(engine, 'gone')).toEqual([]);
    expect(await evidenceOf(engine, 'gone')).toBe(0);
    expect(await pinsOf(engine, 'kept')).toHaveLength(1);
    expect(await evidenceOf(engine, 'kept')).toBe(1);
  });
}, 120_000);
