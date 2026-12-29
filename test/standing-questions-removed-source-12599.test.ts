/**
 * #12599: a removed source's pinned questions stop costing money.
 *
 * Protects: removing a source drops its pins and their evidence and keeps every other source's; a pin left behind by an
 * older version, or pinned to an archived source, is not published or sent to the model by the standing_questions phase.
 * Fails when: the phase calls the model for a question whose source is gone or archived.
 * Seams: the pinned-questions fixture's stub model; PGLite, and Postgres through testBackends().
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { deleteSourceRow } from '../src/core/source-delete.ts';
import { pinQuestion } from '../src/core/questions/service.ts';
import { runPhaseStandingQuestions } from '../src/core/questions/phase.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { ENTITY, MODEL, QUESTION, localCtx, seedBrain, stubChat } from './helpers/pinned-questions-fixture.ts';

for (const kind of testBackends()) {
  describe(`standing questions of a removed source (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); close = () => engine.disconnect(); }
    }, 120_000);
    afterAll(async () => { await close?.(); });

    const run = (name: string, fn: () => Promise<void>) => test(name, async () => {
      await engine.executeRaw('DELETE FROM pinned_questions');
      await engine.setConfig('models.standing_questions', MODEL);
      await engine.setConfig('cycle.standing_questions.cooldown_days', '0');
      await withEnv({ ANTHROPIC_API_KEY: 'sk-test-questions' }, fn);
    }, 120_000);
    const pinned = async () => {
      const s = await seedBrain(engine);
      await pinQuestion(localCtx(engine, s.sourceId), { question: QUESTION, scope: { entity: ENTITY } }, { chat: stubChat().fn });
      return s.sourceId;
    };
    const rows = async (table: string, sourceId: string) => (await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE source_id = $1`, [sourceId]))[0]!.n;
    const phase = async () => {
      const chat = stubChat();
      const result = await runPhaseStandingQuestions(engine, { dryRun: false, chat: chat.fn });
      return { calls: chat.calls.length, details: result.details as { outcomes: Array<{ id: string }> } };
    };

    run('removing a source drops its pins and evidence, keeps the others, and the next cycle asks nothing for it', async () => {
      const gone = await pinned();
      const kept = await pinned();
      expect(await rows('question_evidence', gone)).toBeGreaterThan(0);
      expect(await deleteSourceRow(engine, gone)).toBe(true);
      const next = await phase();
      expect(next.details.outcomes.filter(o => o.id.startsWith(`${gone}:`))).toEqual([]);
      expect(next.calls).toBe(0);
      expect([await rows('pinned_questions', gone), await rows('question_evidence', gone)]).toEqual([0, 0]);
      expect(await rows('pinned_questions', kept)).toBe(1);
      expect(await rows('question_evidence', kept)).toBeGreaterThan(0);
    });

    for (const [change, apply] of [
      ['removed', (id: string) => deleteSourceRow(engine, id)],
      ['archived', (id: string) => engine.executeRaw('UPDATE sources SET archived = true WHERE id = $1', [id])],
    ] as const) run(`a source ${change} while an earlier question is answered is not asked, and the later ones are`, async () => {
      const sources = [await pinned(), await pinned(), await pinned()];
      await engine.executeRaw("UPDATE pinned_questions SET answer_revision = 0, last_attempt_at = now() - interval '1 day' * array_position($1::text[], source_id)", [[...sources].reverse()]);
      const chat = stubChat();
      let removed = false;
      const result = await runPhaseStandingQuestions(engine, { dryRun: false, chat: async request => {
        if (!removed) { removed = true; await apply(sources[1]!); }
        return chat.fn(request);
      } });
      const outcomes = (result.details as { outcomes: Array<{ id: string; status: string }> }).outcomes;
      expect(outcomes.map(o => [o.id.split(':')[0], o.status])).toEqual([[sources[0], 'published'], [sources[1], 'skipped'], [sources[2], 'published']]);
      expect(chat.calls.length).toBe(2);
    });

    run('a pin an older version left behind for a removed source costs nothing', async () => {
      const gone = await pinned();
      await engine.executeRaw(`CREATE TEMP TABLE left_pins AS SELECT * FROM pinned_questions WHERE source_id = '${gone}'`);
      await deleteSourceRow(engine, gone);
      await engine.executeRaw('DELETE FROM pinned_questions WHERE source_id = $1', [gone]);
      await engine.executeRaw('INSERT INTO pinned_questions SELECT * FROM left_pins');
      await engine.executeRaw('DROP TABLE left_pins');
      expect(await phase()).toMatchObject({ calls: 0, details: { outcomes: [] } });
    });

    run('an archived source\'s pin waits: kept, not asked', async () => {
      const archived = await pinned();
      await engine.executeRaw('UPDATE sources SET archived = true WHERE id = $1', [archived]);
      expect(await phase()).toMatchObject({ calls: 0, details: { outcomes: [] } });
      expect(await rows('pinned_questions', archived)).toBe(1);
    });
  });
}
