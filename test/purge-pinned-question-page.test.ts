/**
 * Purging a pinned question's page removes the pin and its evidence, so no reader serves the purged question.
 *
 * 1. Protects: after `delete_page { purge: true }` on a pin's `questions/...` page, questions_list, questions_status
 *    and context_pack no longer return the question or its answer, the standing-questions cycle has nothing to write
 *    back, the purge receipt counts the pin and evidence rows, and a pin of another question in the source stays.
 * 2. Fails when: the hard delete leaves `pinned_questions` and `question_evidence` (neither has a foreign key to
 *    pages), so local readers keep serving the purged question and answer and every cycle tries to re-create the page.
 * 3. Existing coverage: the pinned-question suites pin unpin and refresh; the purge suites pin the slug stores in
 *    SLUG_STORES, which did not include the pin tables.
 * 4. Real seams: pinQuestion with the stub chat, the delete_page op through MCP dispatch, questions_list,
 *    questions_status, pinnedAnswersForPack and the standing-questions phase; PGLite, no provider calls.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { seedBrain, stubChat, localCtx, QUESTION, ENTITY, MODEL, CANARY } from './helpers/pinned-questions-fixture.ts';
import { pinQuestion, listQuestions, questionStatus, pinnedAnswersForPack } from '../src/core/questions/service.ts';
import { runPhaseStandingQuestions } from '../src/core/questions/phase.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); await engine.setConfig('models.standing_questions', MODEL); }, 120_000);
afterAll(async () => { await engine.disconnect(); });

describe('purging a pinned question\'s page', () => {
  test('removes the pin and its evidence, and no reader serves the question or answer', () => withEnv({ ANTHROPIC_API_KEY: 'sk-test' }, async () => {
    const seeded = await seedBrain(engine);
    const ctx = localCtx(engine, seeded.sourceId);
    const chat = stubChat();
    const pinned = await pinQuestion(ctx, { question: QUESTION, scope: { entity: ENTITY } }, { chat: chat.fn });
    const kept = await pinQuestion(ctx, { question: 'Who funds acme-example?', scope: { entity: ENTITY } }, { chat: chat.fn });
    const slug = pinned.receipt.slug;
    const rows = async (s: string) => (await engine.executeRaw<{ pins: number; evidence: number }>(
      `SELECT (SELECT count(*)::int FROM pinned_questions WHERE source_id = $1 AND slug = $2) AS pins,
              (SELECT count(*)::int FROM question_evidence e JOIN pinned_questions q ON q.id = e.question_id WHERE q.source_id = $1 AND q.slug = $2) AS evidence`,
      [seeded.sourceId, s]))[0]!;
    const before = await rows(slug);
    expect(before.pins).toBe(1);
    expect(before.evidence).toBeGreaterThan(0);
    const keptBefore = await rows(kept.receipt.slug);

    const snap = await engine.readPageSnapshot(slug, { sourceId: seeded.sourceId });
    const out = await dispatchToolCall(engine, 'delete_page', { slug, source_id: seeded.sourceId, purge: true, expected_revision: snap!.revision },
      { remote: false, sourceId: seeded.sourceId }) as { isError?: boolean; content: Array<{ text: string }> };
    const text = out.content.map(c => c.text).join('');
    expect(out.isError ?? false).toBe(false);
    expect(await engine.executeRaw('SELECT 1 FROM pages WHERE source_id = $1 AND slug = $2', [seeded.sourceId, slug])).toHaveLength(0);
    expect(await rows(slug)).toEqual({ pins: 0, evidence: 0 });
    expect(text).toContain('"pinned_questions":1');
    expect(text).toContain(`"question_evidence":${before.evidence}`);

    const listed = await listQuestions(ctx, {});
    expect(listed.questions.map(q => q.id)).toEqual([kept.receipt.id]);
    await expect(questionStatus(ctx, { id: pinned.receipt.id })).rejects.toThrow();
    const pack = JSON.stringify(await pinnedAnswersForPack(ctx, [{ source_id: seeded.sourceId, slug: ENTITY }]));
    expect(pack).not.toContain(QUESTION);
    expect(pack).toContain('Who funds acme-example?');
    expect(pack).toContain(CANARY);
    // The cycle has no pin left to write back; the other pin is untouched.
    await runPhaseStandingQuestions(engine, {} as never);
    expect(await engine.executeRaw('SELECT 1 FROM pages WHERE source_id = $1 AND slug = $2', [seeded.sourceId, slug])).toHaveLength(0);
    expect(await rows(kept.receipt.slug)).toEqual(keptBefore);
  }), 180_000);
});
