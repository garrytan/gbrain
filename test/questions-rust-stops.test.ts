/**
 * The pinned-question members the Rust store cannot serve refuse by name: the seven reads that return or compare
 * pages.generation and the two reads of pin answers and evidence records. The three pin members and the two fact reads
 * it can serve are in the store's member table.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: each unserved question member refuses on the Rust engine with a typed engine_capability_missing that
 *    names the member, before any engine call; the served ones are not refused; the questions callers still run on
 *    PGLite through the typed members.
 *  - Regression: these sites sent raw SQL, so a Rust brain refused them as a bare `executeRaw` raw_sql refusal that
 *    named neither the read nor what was missing.
 *  - Why existing coverage misses it: the parity file (test/engine-parity/question-reads.test.ts) counts these as
 *    stops; it does not pin the refusal.
 *  - Seam: the Rust engine's refusing member (no store is opened: the refusal runs before any work), an engine
 *    double with a recording `executeRaw` for the row-lock variant of getPin, and a PGLite brain for the refresh.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { RustEngine } from '../src/core/rust-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { getPin } from '../src/core/questions/store.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { pinQuestion, refreshQuestion } from '../src/core/questions/service.ts';
import { STORE_MEMBERS } from '../src/core/rust-engine/store-members/index.ts';
import { ENTITY, QUESTION, localCtx, seedBrain, stubChat } from './helpers/pinned-questions-fixture.ts';

const GENERATION_READS = ['listQuestionCandidatePages', 'listQuestionEvidenceTimeline', 'listQuestionEvidenceTakes', 'readQuestionPageRow',
  'readQuestionEvidenceClock', 'hasNewQuestionPages', 'lockQuestionEvidenceRows'] as const;
const PIN_RECORD_READS = ['listQuestionEvidenceJoin', 'listPublishedQuestionAnswers'] as const;

interface Refusal { code?: string; message: string; detail?: string }

async function refusal(member: string): Promise<Refusal> {
  const fn = (RustEngine.prototype as unknown as Record<string, ((...a: unknown[]) => Promise<unknown>) | undefined>)[member];
  expect(typeof fn).toBe('function');
  try {
    await fn!.call(Object.create(RustEngine.prototype));
  } catch (e) {
    return e as Refusal;
  }
  throw new Error(`${member} did not refuse`);
}

describe('pinned-question stops on the Rust engine', () => {
  test.each([...GENERATION_READS])('%s refuses by name before any work (the store keeps no page generation counter)', async (member: string) => {
    const e = await refusal(member);
    expect(e.code).toBe('engine_capability_missing');
    expect(e.message).toContain(member);
    expect(e.detail).toContain('written=nothing');
  });

  test.each([...PIN_RECORD_READS])('%s refuses by name before any work (the store keeps no pin answer or evidence records)', async (member: string) => {
    const e = await refusal(member);
    expect(e.code).toBe('engine_capability_missing');
    expect(e.message).toContain(member);
  });

  test('the store serves the reads and the pin records it can, so those members are not refused', () => {
    for (const member of ['listQuestionEvidenceFacts', 'hasNewQuestionFacts', 'insertPinnedQuestion', 'readPinnedQuestion', 'listPinnedQuestions']) {
      expect(Object.hasOwn(STORE_MEMBERS, member)).toBe(true);
    }
    for (const member of [...GENERATION_READS, ...PIN_RECORD_READS]) expect(Object.hasOwn(STORE_MEMBERS, member)).toBe(false);
  });

  test('an engine with raw SQL runs the pin store statement', async () => {
    const sent: string[] = [];
    const engine = { capabilities: new Set(['raw_sql']), executeRaw: async (sql: string) => { sent.push(sql); return []; } } as unknown as BrainEngine;
    expect(await getPin(engine, 'default', 'questions/x', { forUpdate: true })).toBeNull();
    expect(sent.length).toBe(1);
  });
});

describe('the public refresh caller reads its evidence through the typed members', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 120_000);
  afterAll(async () => { await engine?.disconnect(); }, 60_000);

  test('the public refresh caller spends once and publishes on ordinary SQL evidence reads', async () => {
    const s = await seedBrain(engine);
    const r = await pinQuestion(localCtx(engine, s.sourceId), { question: QUESTION, scope: { entity: ENTITY }, defer: true });
    const chat = stubChat();
    const refreshed = await refreshQuestion(localCtx(engine, s.sourceId), { id: r.receipt.id, full: true }, { chat: chat.fn });
    expect(refreshed.refresh).toMatchObject({ status: 'published' });
    expect(chat.calls).toHaveLength(1);
  });
});
