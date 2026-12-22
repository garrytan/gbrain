/**
 * #12154: the people label check stops buying an answer it cannot read.
 *
 * Protects: a candidate whose answer cannot be read (prose, or cut at the output cap) is asked at most three times for
 * the same evidence and model, the phase warns instead of reporting ok, and new evidence or another model asks again.
 * Fails when: every cycle pays for the same unreadable answer.
 * Seams: chat transport; PGLite, and Postgres through testBackends().
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { configureGateway, resetGateway, __setChatTransportForTests } from '../src/core/ai/gateway.ts';
import { recordPeopleLabelConsent, synthesizePeopleCyclePhase } from '../src/core/people/synthesize.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const PROSE = 'Alice looks like someone the writer knows well.';
const CUT = '{"label":"person","aliases":["Al';
const GOOD = '{"label":"person","aliases":[]}';
let calls = 0;
let reply: { text: string; stopReason: 'end' | 'length' } = { text: PROSE, stopReason: 'end' };

beforeAll(() => {
  configureGateway({ env: { ANTHROPIC_API_KEY: 'sk-test-people', OPENAI_API_KEY: 'sk-test-people' } });
  __setChatTransportForTests(async opts => {
    calls++;
    return { text: reply.text, blocks: [{ type: 'text', text: reply.text }], stopReason: reply.stopReason, model: opts.model ?? 'anthropic:claude-haiku-5-5', providerId: 'anthropic',
      usage: { input_tokens: 100, output_tokens: 200, cache_read_tokens: 0, cache_creation_tokens: 0 } };
  });
});
afterAll(() => { __setChatTransportForTests(null); resetGateway(); });

for (const kind of testBackends()) {
  describe(`people labels, unreadable answers (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); close = () => engine.disconnect(); }
    }, 120_000);
    afterAll(async () => { await close?.(); });
    const addFact = (i: number, days: number) => engine.executeRaw(`INSERT INTO facts(source_id,entity_slug,fact,kind,source,visibility,confidence,source_markdown_slug,created_at)
      VALUES('default','alice-example',$1,'fact','cli:extract-conversation-facts','private',0.9,$2,$3::timestamptz)`,
      [`alice-example note ${i}`, `conversations/day-${days}/chat-example`, new Date(Date.now() - days * 86_400_000).toISOString()]);
    beforeEach(async () => {
      calls = 0;
      for (const table of ['facts', 'people_candidate_labels', 'op_checkpoints']) await engine.executeRaw(`DELETE FROM ${table}`);
      await engine.unsetConfig('cycle.synthesize_people.model');
      for (const [i, d] of [12, 12, 8, 8, 2].entries()) await addFact(i, d);
      await engine.setConfig('cycle.synthesize_people.enabled', 'true');
      await recordPeopleLabelConsent(engine);
    });
    const cycles = async (count: number) => {
      let last = await synthesizePeopleCyclePhase(engine, false);
      for (let i = 1; i < count; i++) last = await synthesizePeopleCyclePhase(engine, false);
      return last;
    };

    for (const [name, text, stopReason] of [['prose', PROSE, 'end'], ['an answer cut at the output cap', CUT, 'length']] as const) {
      test(`${name} is bought three times, then held`, async () => {
        reply = { text, stopReason };
        const first = await cycles(1);
        expect(first.status).toBe('warn');
        const last = await cycles(4);
        expect(calls).toBe(3);
        expect(last.status).toBe('warn');
        expect(last.details).toMatchObject({ held: 1, candidates: 0, spent_usd: 0 });
        expect(last.summary).toContain('1 held');
      });
    }

    test('new evidence or another model asks again, and a readable answer clears the count', async () => {
      reply = { text: PROSE, stopReason: 'end' };
      await cycles(4);
      expect(calls).toBe(3);
      await addFact(9, 1);
      await cycles(1);
      expect(calls).toBe(4);
      await cycles(3);
      expect(calls).toBe(6);
      await engine.setConfig('cycle.synthesize_people.model', 'openai:gpt-6.1-terra');
      await recordPeopleLabelConsent(engine);
      reply = { text: GOOD, stopReason: 'end' };
      const done = await cycles(1);
      expect(calls).toBe(7);
      expect(done).toMatchObject({ status: 'ok', details: { labelled: 1, held: 0 } });
    });
  });
}
