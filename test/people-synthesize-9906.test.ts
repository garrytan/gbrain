/**
 * #9906: the optional synthesize_people cycle phase and the people_promotions_pending doctor check.
 *
 * Protects: the phase sends nothing until consent is recorded, after the model changes, for a source added after consent,
 * or past the daily cap; it stores one label per candidate for its current evidence and discards an answer for evidence
 * that changed during the call. It skips a guest source by its guest_sources row, stops sending when the check is turned
 * off mid-run, and prices a model that keeps reasoning at its reasoning headroom. The doctor check warns, without names, while a promote receipt is unsettled.
 * Seams: chat transport; PGLite, and Postgres through testBackends().
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { ChatOpts } from '../src/core/ai/gateway.ts';
import { configureGateway, resetGateway, __setChatTransportForTests } from '../src/core/ai/gateway.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { parseLabelAnswer, peopleLabelDisclosure, recordPeopleLabelConsent, synthesizePeopleCyclePhase } from '../src/core/people/synthesize.ts';
import { peoplePromotionsPendingCheck } from '../src/commands/doctor/checks/people-promotions.ts';
import { persistencePostgresTemplate } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

let engine: BrainEngine;
let calls: ChatOpts[] = [];
let onCall: () => Promise<void> = async () => {};
const answer = JSON.stringify({ label: 'person', aliases: ['Alice'] });
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();

async function seedPerson(sourceId: string, key = 'alice-example') {
  for (const [i, n] of [12, 12, 8, 8, 2].entries()) {
    await engine.executeRaw(`INSERT INTO facts(source_id,entity_slug,fact,kind,source,visibility,confidence,source_markdown_slug,created_at)
      VALUES($1,$2,$3,'fact','cli:extract-conversation-facts','private',0.9,$4,$5::timestamptz)`,
      [sourceId, key, `${key} note ${i}`, `conversations/day-${n}/chat-example`, daysAgo(n)]);
  }
}
const labels = (sourceId = 'default') => engine.executeRaw<{ label: string; suggested_aliases: unknown }>(
  'SELECT label, suggested_aliases FROM people_candidate_labels WHERE source_id = $1', [sourceId]);

beforeAll(() => {
  configureGateway({ env: { ANTHROPIC_API_KEY: 'sk-test-people', OPENAI_API_KEY: 'sk-test-people' } });
  __setChatTransportForTests(async opts => {
    calls.push(opts);
    await onCall();
    return { text: answer, blocks: [{ type: 'text', text: answer }], stopReason: 'end', model: opts.model ?? 'anthropic:claude-haiku-5-5', providerId: 'anthropic',
      usage: { input_tokens: 100, output_tokens: 20, cache_read_tokens: 0, cache_creation_tokens: 0 } };
  });
});
afterAll(() => { __setChatTransportForTests(null); resetGateway(); });

test('parseLabelAnswer keeps a known label and at most three aliases, and refuses anything else', () => {
  expect(parseLabelAnswer('{"label":"person","aliases":["A","B","C","D"]}')).toEqual({ label: 'person', aliases: ['A', 'B', 'C'] });
  expect(parseLabelAnswer('{"label":"friend"}')).toBeNull();
  expect(parseLabelAnswer('no json here')).toBeNull();
});

for (const backend of testBackends()) {
  describe(backend, () => {
    let pglite: PGLiteEngine | undefined;
    let template: Awaited<ReturnType<typeof persistencePostgresTemplate>> | undefined;
    let close: (() => Promise<void>) | undefined;
    beforeAll(async () => {
      if (backend === 'postgres') template = await persistencePostgresTemplate(requirePostgresTestDatabase());
      else { pglite = new PGLiteEngine(); await pglite.connect({}); await pglite.initSchema(); }
    }, 120_000);
    afterAll(async () => { await template?.dispose(); await pglite?.disconnect(); });
    beforeEach(async () => {
      calls = []; onCall = async () => {};
      if (pglite) { engine = pglite; await resetPgliteState(pglite); }
      else { const c = await template!.clone(); engine = c.engine; close = c.close; }
    }, 60_000);
    afterEach(async () => { if (close) { await disposePersistenceConsumer(engine); await close(); close = undefined; } });

    test('off by default and without consent: nothing is sent', async () => {
      await seedPerson('default');
      expect((await synthesizePeopleCyclePhase(engine, false)).details).toMatchObject({ reason: 'disabled' });
      await engine.setConfig('cycle.synthesize_people.enabled', 'true');
      expect((await synthesizePeopleCyclePhase(engine, false)).details).toMatchObject({ reason: 'consent_missing' });
      expect(calls).toHaveLength(0);
    });

    test('consent names the provider, model and sources; a later model change sends nothing', async () => {
      await seedPerson('default');
      await engine.setConfig('cycle.synthesize_people.enabled', 'true');
      const text = await recordPeopleLabelConsent(engine);
      expect(text).toContain('anthropic');
      expect(text).toContain('default');
      await engine.setConfig('cycle.synthesize_people.model', 'openai:gpt-6.1-terra');
      expect((await synthesizePeopleCyclePhase(engine, false)).details).toMatchObject({ reason: 'consent_stale' });
      expect(calls).toHaveLength(0);
    });

    test('labels the consented source once per evidence; a source added after consent sends nothing', async () => {
      await seedPerson('default');
      await engine.setConfig('cycle.synthesize_people.enabled', 'true');
      await recordPeopleLabelConsent(engine);
      await engine.executeRaw("INSERT INTO sources(id, name) VALUES('later-example', 'later-example')");
      await seedPerson('later-example', 'bob-example');
      const first = await synthesizePeopleCyclePhase(engine, false);
      expect(first.details).toMatchObject({ sources: 1, labelled: 1 });
      expect(calls).toHaveLength(1);
      expect(JSON.stringify(calls[0]!.messages)).not.toContain('bob-example');
      expect(await labels()).toEqual([{ label: 'person', suggested_aliases: ['Alice'] }]);
      expect(await labels('later-example')).toEqual([]);
      expect((await synthesizePeopleCyclePhase(engine, false)).details).toMatchObject({ labelled: 0, candidates: 0 });
      expect(calls).toHaveLength(1);
      expect((await peopleLabelDisclosure(engine)).consent.sources.map(s => s.id)).toContain('later-example');
    });

    test('an answer for evidence that changed during the call is discarded', async () => {
      await seedPerson('default');
      await engine.setConfig('cycle.synthesize_people.enabled', 'true');
      await recordPeopleLabelConsent(engine);
      onCall = async () => { await engine.executeRaw("UPDATE facts SET fact = 'alice-example moved away', last_written_at = now() WHERE id = (SELECT min(id) FROM facts)"); };
      expect((await synthesizePeopleCyclePhase(engine, false)).details).toMatchObject({ labelled: 0, discarded: 1 });
      expect(await labels()).toEqual([]);
    });

    test('a source listed in guest_sources is never consented, even without the guest config mirror', async () => {
      await engine.executeRaw("INSERT INTO sources(id, name) VALUES('guest-example', 'guest-example')");
      await engine.executeRaw("INSERT INTO guest_sources (source_id, writers, trust_ceiling) VALUES ('guest-example', '{}', 'external_untrusted')");
      await engine.setConfig('cycle.synthesize_people.enabled', 'true');
      await recordPeopleLabelConsent(engine);
      expect((await peopleLabelDisclosure(engine)).consent.sources.map(s => s.id)).toEqual(['default']);
    });

    test('turning the check off during a run sends nothing more', async () => {
      await seedPerson('default');
      await seedPerson('default', 'bob-example');
      await engine.setConfig('cycle.synthesize_people.enabled', 'true');
      await recordPeopleLabelConsent(engine);
      onCall = async () => { await engine.setConfig('cycle.synthesize_people.enabled', 'false'); };
      const result = await synthesizePeopleCyclePhase(engine, false);
      expect(calls).toHaveLength(1);
      expect([result.status, result.details?.stopped, result.details?.labelled]).toEqual(['ok', 'consent_changed', 1]);
    });

    test('every spelling of the extraction off switch stops the phase before any call', async () => {
      await seedPerson('default');
      await engine.setConfig('cycle.synthesize_people.enabled', 'true');
      await recordPeopleLabelConsent(engine);
      for (const off of ['off', 'NO', '0', ' False ']) {
        await engine.setConfig('facts.extraction_enabled', off);
        expect((await synthesizePeopleCyclePhase(engine, false)).details).toMatchObject({ sources: 0, labelled: 0 });
      }
      expect(calls).toHaveLength(0);
    });

    test('facts from a deleted conversation page are never sent', async () => {
      await seedPerson('default');
      for (const n of [12, 8, 2]) {
        await engine.putPage(`conversations/day-${n}/chat-example`, { type: 'conversation' as never, title: 'Conversation', compiled_truth: 'chat', timeline: '', frontmatter: {} }, { sourceId: 'default' });
      }
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE slug LIKE 'conversations/day-%'`);
      await engine.setConfig('cycle.synthesize_people.enabled', 'true');
      await recordPeopleLabelConsent(engine);
      expect((await synthesizePeopleCyclePhase(engine, false)).details).toMatchObject({ labelled: 0 });
      expect(calls).toHaveLength(0);
    });

    test('the cap prices a model that keeps reasoning with thinking off at its reasoning headroom', async () => {
      await seedPerson('default');
      await engine.setConfig('cycle.synthesize_people.model', 'google:gemini-3.5-flash-lite');
      await engine.setConfig('cycle.synthesize_people.max_daily_cost_usd', '0.01');
      await engine.setConfig('cycle.synthesize_people.enabled', 'true');
      await recordPeopleLabelConsent(engine);
      const result = await synthesizePeopleCyclePhase(engine, false);
      expect(result.details?.stopped).toBe('budget_exhausted');
      expect(calls).toHaveLength(0);
    });

    test('the daily cap stops the phase before any call', async () => {
      await seedPerson('default');
      await engine.setConfig('cycle.synthesize_people.enabled', 'true');
      await engine.setConfig('cycle.synthesize_people.max_daily_cost_usd', '0');
      await recordPeopleLabelConsent(engine);
      const result = await synthesizePeopleCyclePhase(engine, false);
      expect({ status: result.status, stopped: result.details?.stopped }).toEqual({ status: 'warn', stopped: 'budget_exhausted' });
      expect(calls).toHaveLength(0);
    });

    test('doctor warns, without names, while a promote receipt is unsettled', async () => {
      expect((await peoplePromotionsPendingCheck(engine)).status).toBe('ok');
      await engine.executeRaw(`INSERT INTO people_promotion_receipts (id, source_id, source_incarnation, candidate_id, digest, mode, target_slug, state, step, plan)
        VALUES ('0123456789abcdef', 'default', '1', 'cand-example', 'digest-example', 'create', 'people/alice-example', 'pending', 'moves', '{}'::jsonb)`);
      const check = await peoplePromotionsPendingCheck(engine);
      expect([check.status, check.details?.pending]).toEqual(['warn', 1]);
      expect(check.message).toContain('gbrain people undo 0123456789abcdef');
      expect(check.message).not.toContain('alice');
      expect((await peoplePromotionsPendingCheck(engine, ['other-example'])).status).toBe('ok');
    });
  });
}
