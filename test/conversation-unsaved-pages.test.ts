/**
 * `gbrain extract-conversation-facts` pays the model for a conversation before it saves its facts. When nothing can be
 * saved (a full disk), the run must stop instead of paying for every conversation left and keeping none.
 *
 * Protects, with one worker (PGLite, and Postgres when DATABASE_URL is set) and with several (Postgres):
 * - the run stops after UNSAVED_PAGES_STOP failed saves in a row, and the next run reads everything that is unfinished;
 * - a save that fails now and then, and conversations the extraction model fails on, do not stop it.
 * Seams: the extractor is injected (no model call); the failing disk is a trigger on `facts`. Synthetic data only.
 */
import { describe, expect, test } from 'bun:test';
import { runExtractConversationFactsCore, type ExtractConversationFactsCoreOpts } from '../src/commands/extract-conversation-facts.ts';
import { AITransientError } from '../src/core/ai/errors.ts';
import { __setChatTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { UNSAVED_PAGES_STOP } from '../src/core/facts/conversation-unsaved-pages.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { testBackends } from './helpers/test-backends.ts';

const PAGES = 40;

for (const backend of testBackends()) describe(`[${backend}] a conversation run whose saves fail`, () => {
  const brain = (run: (engine: BrainEngine, extract: (opts?: Partial<ExtractConversationFactsCoreOpts>) => Promise<{ asked: number; error: any; result: any }>) => Promise<void>) => async () => {
    const { engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? process.env.DATABASE_URL : undefined);
    try {
      await engine.setConfig('embedding_disabled', 'true');
      for (let i = 0; i < PAGES; i++) await engine.putPage(`meetings/talk-${String(i).padStart(2, '0')}`, { type: 'meeting', title: `Talk ${i}`, frontmatter: { date: '2026-02-10' },
        compiled_truth: `**Alice Example:** Can you send me the notes of talk ${i} before the review?\n**Owner Example:** Yes, I will send them on Thursday with the appendix.\n**Alice Example:** Good. I review plans on Mondays, so that works.\n` } as never, { sourceId: 'default' });
      await run(engine, async opts => {
        let asked = 0;
        const outcome = await runExtractConversationFactsCore(engine, { sourceId: 'default', types: ['meeting'], sleepMs: 0, overrideDisabled: true, noEmbed: true,
          extractor: async ({ turnText }) => { asked++; return [{ fact: `Alice-example asked for the notes of ${/talk \d+/.exec(turnText)![0]}.`, kind: 'fact', confidence: 0.9, entity_slug: null, source: 'test', notability: 'high' }] as never; },
          ...opts }).then(result => ({ result, error: null }), error => ({ result: null, error }));
        return { asked, ...outcome };
      });
    } finally { await close(); }
  };
  const failSaves = (engine: BrainEngine, when: string) => engine.executeRaw(`CREATE FUNCTION disk_full() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF ${when} THEN RAISE EXCEPTION 'could not extend file: No space left on device' USING ERRCODE='53100'; END IF; RETURN NEW; END $$`)
    .then(() => engine.executeRaw('CREATE TRIGGER disk_full BEFORE INSERT ON facts FOR EACH ROW EXECUTE FUNCTION disk_full()'));
  const saved = async (engine: BrainEngine) => (await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM facts WHERE source='cli:extract-conversation-facts'"))[0]!.n;

  for (const workers of backend === 'postgres' ? [1, 4] : [1]) test(`stops with ${workers} worker(s), and the next run saves every conversation`, brain(async (engine, extract) => {
    await failSaves(engine, 'true');
    const stopped = await extract({ workers });
    expect(stopped.error).toMatchObject({ code: 'item_failures_systemic', message: expect.stringContaining('No space left on device') });
    expect(stopped.asked).toBeLessThan(UNSAVED_PAGES_STOP + workers);
    expect(await saved(engine)).toBe(0);

    await engine.executeRaw('DROP TRIGGER disk_full ON facts');
    const next = await extract({ workers });
    expect(next.error).toBeNull();
    expect(next.asked).toBe(PAGES);
    expect(await saved(engine)).toBe(PAGES);
  }), 60_000);

  test('goes on when only some saves fail', brain(async (engine, extract) => {
    await failSaves(engine, "NEW.fact ~ 'talk \\d*[1-9]\\.$' AND NEW.fact !~ '5\\.$'");
    const run = await extract();
    expect(run.error).toBeNull();
    expect(run.asked).toBe(PAGES);
    expect(run.result.pages_failed).toBe(PAGES - 8);
    expect(await saved(engine)).toBe(8);
  }), 60_000);

  test('goes on when the model fails on conversations', brain(async (engine, extract) => {
    let calls = 0;
    configureGateway({ chat_model: 'google:gemini-4-neon', embedding_dimensions: 1536, env: { GOOGLE_GENERATIVE_AI_API_KEY: 'test-only' } });
    __setChatTransportForTests(async () => { calls++; throw new AITransientError('the model is unavailable'); });
    try {
      const run = await extract({ extractor: undefined });
      expect(run.error).toBeNull();
      expect(run.result.pages_failed).toBe(PAGES);
      expect(calls).toBeGreaterThanOrEqual(PAGES);
    } finally { __setChatTransportForTests(null); resetGateway(); }
  }), 60_000);
});
