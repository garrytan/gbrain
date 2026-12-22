/**
 * #12154: the people label check stops buying an answer it cannot read.
 *
 * Protects: a candidate whose answer cannot be read (prose, or cut at the output cap) is asked at most three times for
 * the same evidence and model, the phase warns instead of reporting ok, and new evidence or another model asks again.
 * A failed read of the counts, a candidate missing from one bounded listing, or an idle week does not reset them.
 * Fails when: every cycle pays for the same unreadable answer.
 * Seams: chat transport; PGLite, and Postgres through testBackends().
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { configureGateway, resetGateway, __setChatTransportForTests } from '../src/core/ai/gateway.ts';
import { purgeStaleCheckpoints } from '../src/core/op-checkpoint.ts';
import { recordPeopleLabelConsent, synthesizePeopleCyclePhase } from '../src/core/people/synthesize.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const PROSE = 'Alice looks like someone the writer knows well.';
const CUT = '{"label":"person","aliases":["Al';
const GOOD = '{"label":"person","aliases":[]}';
let calls = 0;
let onCall: (() => Promise<unknown>) | undefined;
let reply: { text: string; stopReason: 'end' | 'length' } = { text: PROSE, stopReason: 'end' };

beforeAll(() => {
  configureGateway({ env: { ANTHROPIC_API_KEY: 'sk-test-people', OPENAI_API_KEY: 'sk-test-people' } });
  __setChatTransportForTests(async opts => {
    calls++;
    await onCall?.();
    if (reply.text === 'throw') throw new Error('provider unavailable');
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
    const addFact = (i: number, days: number, who = 'alice-example') => engine.executeRaw(`INSERT INTO facts(source_id,entity_slug,fact,kind,source,visibility,confidence,source_markdown_slug,created_at)
      VALUES('default',$4,$1,'fact','cli:extract-conversation-facts','private',0.9,$2,$3::timestamptz)`,
      [`${who} note ${i}`, `conversations/day-${days}/chat-example`, new Date(Date.now() - days * 86_400_000).toISOString(), who]);
    beforeEach(async () => {
      calls = 0;
      for (const table of ['facts', 'people_candidate_labels', 'op_checkpoints']) await engine.executeRaw(`DELETE FROM ${table}`);
      await engine.unsetConfig('cycle.synthesize_people.model');
      await engine.unsetConfig('people.candidates.min_facts');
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

    test('a failed read of the counts fails the phase before it pays, and keeps the hold', async () => {
      reply = { text: PROSE, stopReason: 'end' };
      await cycles(3);
      const executeRaw = engine.executeRaw;
      engine.executeRaw = ((sql: string, params?: unknown[]) => sql.includes('FROM op_checkpoint_paths')
        ? Promise.reject(new Error('statement timeout')) : executeRaw.call(engine, sql, params)) as BrainEngine['executeRaw'];
      try { await expect(synthesizePeopleCyclePhase(engine, false)).rejects.toThrow('statement timeout'); } finally { engine.executeRaw = executeRaw; }
      await cycles(1);
      expect(calls).toBe(3);
    });

    test('an answer is counted before it is bought, so a count that cannot be saved buys nothing', async () => {
      reply = { text: PROSE, stopReason: 'end' };
      await cycles(2);
      const executeRawDirect = engine.executeRawDirect;
      engine.executeRawDirect = ((sql: string, params?: unknown[]) => sql.includes('INSERT INTO op_checkpoints')
        ? Promise.reject(new Error('disk full')) : executeRawDirect.call(engine, sql, params)) as BrainEngine['executeRawDirect'];
      try { expect(await cycles(2)).toMatchObject({ status: 'fail', details: { stopped: 'unreadable_count_not_saved', spent_usd: 0 } }); } finally { engine.executeRawDirect = executeRawDirect; }
      expect(calls).toBe(2);
      await cycles(3);
      expect(calls).toBe(3);
    });

    for (const [name, change, undo, details] of [
      ['the check is switched off', "UPDATE config SET value = 'false' WHERE key = 'cycle.synthesize_people.enabled'", "UPDATE config SET value = 'true' WHERE key = 'cycle.synthesize_people.enabled'", { stopped: 'consent_changed' }],
      ['the source is archived', "UPDATE sources SET archived = true WHERE id = 'default'", "UPDATE sources SET archived = false WHERE id = 'default'", { labelled: 0 }],
      ['a note is withdrawn', "UPDATE facts SET expired_at = now() WHERE fact = 'alice-example note 4'", "UPDATE facts SET expired_at = NULL WHERE fact = 'alice-example note 4'", { discarded: 1 }],
    ] as const) {
      test(`nothing is sent or counted when ${name} while the count is being saved`, async () => {
        reply = { text: PROSE, stopReason: 'end' };
        const executeRawDirect = engine.executeRawDirect;
        let changed = false;
        engine.executeRawDirect = (async (sql: string, params?: unknown[]) => {
          const rows = await executeRawDirect.call(engine, sql, params);
          if (!changed && sql.includes('INSERT INTO op_checkpoints')) { changed = true; await engine.executeRaw(change); }
          return rows;
        }) as BrainEngine['executeRawDirect'];
        try { expect((await cycles(1)).details).toMatchObject(details); } finally { engine.executeRawDirect = executeRawDirect; await engine.executeRaw(undo); }
        expect([changed, calls]).toEqual([true, 0]);
        await cycles(4);
        expect(calls).toBe(3);
      });
    }

    test('a held candidate stays held when a new note is withdrawn before it is asked about again', async () => {
      reply = { text: PROSE, stopReason: 'end' };
      await cycles(3);
      await addFact(9, 1);
      const executeRawDirect = engine.executeRawDirect;
      engine.executeRawDirect = (async (sql: string, params?: unknown[]) => {
        const rows = await executeRawDirect.call(engine, sql, params);
        if (sql.includes('INSERT INTO op_checkpoints')) await engine.executeRaw("UPDATE facts SET expired_at = now() WHERE fact = 'alice-example note 9'");
        return rows;
      }) as BrainEngine['executeRawDirect'];
      try { expect((await cycles(1)).details).toMatchObject({ discarded: 1 }); } finally { engine.executeRawDirect = executeRawDirect; }
      expect((await cycles(1)).details).toMatchObject({ held: 1, candidates: 0 });
      expect(calls).toBe(3);
    });

    test('a count that cannot be taken back fails the phase', async () => {
      reply = { text: PROSE, stopReason: 'end' };
      await engine.setConfig('cycle.synthesize_people.max_daily_cost_usd', '0');
      const executeRawDirect = engine.executeRawDirect;
      let saves = 0;
      engine.executeRawDirect = ((sql: string, params?: unknown[]) => sql.includes('INSERT INTO op_checkpoints') && ++saves > 1
        ? Promise.reject(new Error('disk full')) : executeRawDirect.call(engine, sql, params)) as BrainEngine['executeRawDirect'];
      try { expect(await cycles(1)).toMatchObject({ status: 'fail', details: { stopped: 'unreadable_count_not_saved' } }); } finally {
        engine.executeRawDirect = executeRawDirect;
        await engine.unsetConfig('cycle.synthesize_people.max_daily_cost_usd');
      }
      expect(calls).toBe(0);
    });

    test('a call that was not made or that failed is not counted', async () => {
      await engine.setConfig('cycle.synthesize_people.max_daily_cost_usd', '0');
      expect((await cycles(4)).details).toMatchObject({ stopped: 'budget_exhausted', held: 0 });
      await engine.unsetConfig('cycle.synthesize_people.max_daily_cost_usd');
      reply = { text: 'throw', stopReason: 'end' };
      for (let i = 0; i < 4; i++) await synthesizePeopleCyclePhase(engine, false).catch(() => {});
      reply = { text: GOOD, stopReason: 'end' };
      expect(await cycles(1)).toMatchObject({ status: 'ok', details: { labelled: 1, held: 0 } });
    });

    test('a readable answer that is not used is not counted as an unreadable one', async () => {
      reply = { text: PROSE, stopReason: 'end' };
      await cycles(2);
      reply = { text: GOOD, stopReason: 'end' };
      onCall = () => engine.executeRaw("UPDATE sources SET archived = true WHERE id = 'default'");
      try { expect((await cycles(1)).details).toMatchObject({ discarded: 1 }); } finally { onCall = undefined; }
      await engine.executeRaw("UPDATE sources SET archived = false WHERE id = 'default'");
      expect((await cycles(1)).details).toMatchObject({ labelled: 1, held: 0 });
    });

    test('a held candidate that drops out of one listing while another is counted stays held', async () => {
      reply = { text: PROSE, stopReason: 'end' };
      await cycles(3);
      for (const [i, d] of [12, 12, 8, 8, 2, 2].entries()) await addFact(i, d, 'bob-example');
      await engine.setConfig('people.candidates.min_facts', '6');
      await cycles(1);
      expect(calls).toBe(4);
      await engine.setConfig('people.candidates.min_facts', '5');
      expect((await cycles(1)).details).toMatchObject({ held: 1, candidates: 1 });
      expect(calls).toBe(5);
    });

    test('the hold outlives the checkpoint purge while its source exists', async () => {
      reply = { text: PROSE, stopReason: 'end' };
      await cycles(3);
      await engine.executeRaw("UPDATE op_checkpoints SET updated_at = now() - interval '30 days'");
      await purgeStaleCheckpoints(engine);
      await cycles(1);
      expect(calls).toBe(3);
      await engine.executeRaw("UPDATE op_checkpoints SET fingerprint = 'removed-source', updated_at = now() - interval '30 days'");
      expect(await purgeStaleCheckpoints(engine)).toBe(1);
    });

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
