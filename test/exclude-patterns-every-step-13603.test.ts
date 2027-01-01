/**
 * #13603: `dream.synthesize.exclude_patterns` names conversations a person keeps away from the models that read on their
 * own, and only dream synthesis followed it. Every background step follows it now: session files (sweep and both harvest
 * lanes), saved pages, conversation pages, atoms and chronicle events. A list that can't be read stops them all.
 * Seam: a chat transport that records what it is sent.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runConfig } from '../src/commands/config.ts';
import { runExtractConversationFactsCore } from '../src/commands/extract-conversation-facts.ts';
import { computeConversationFactsBacklogCheck } from '../src/commands/doctor/checks/search-eval.ts';
import { __setChatTransportForTests, configureGateway, resetGateway, type ChatResult } from '../src/core/ai/gateway.ts';
import { __drainCheckpointHarvestForTests, __resetCheckpointHarvestForTests, scheduleCheckpointHarvest } from '../src/core/context/checkpoint-harvest.ts';
import { appendSegmentLedger, bankWritebackTurn, ensureCorpusSpoolDir, segmentFileName, writeSegment } from '../src/core/context/corpus-segments.ts';
import { runPhaseChronicle } from '../src/core/cycle/chronicle.ts';
import { countExtractAtomsBacklog, runPhaseExtractAtoms } from '../src/core/cycle/extract-atoms.ts';
import { runPhasePatterns } from '../src/core/cycle/patterns.ts';
import { loadSynthConfig } from '../src/core/cycle/synthesize.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { runFactsBackstop } from '../src/core/facts/backstop.ts';
import { gateWritebackTurn } from '../src/core/facts/writeback-gate.ts';
import { makeFactsAbsorbHandler } from '../src/core/minions/handlers/facts-absorb.ts';
import type { MinionJobContext } from '../src/core/minions/types.ts';
import { operationsByName } from '../src/core/operations.ts';
import { runPersistenceEffects } from '../src/core/persistence/effects.ts';
import { localHostId } from '../src/core/persistence/identity.ts';
import { runMaintenanceSweep } from '../src/core/sweep.ts';
import { waitFor } from './helpers/wait-for.ts';
import { spoolPath } from './helpers/corpus-spool.ts';
import { managedBrain, type ManagedBrain } from './helpers/managed-brain.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const KEY = 'dream.synthesize.exclude_patterns';
const TYPES = 'cycle.conversation_facts_backfill.types';
const SECRET = 'We signed the widget-co contract on Monday and told nobody about it yet.';
const PLAIN = 'We moved the quarterly launch to November and told the whole team about it.';
/** How a person may write the list; `config set` stores it as it is typed. */
const LISTS = ['["widget-co"]', 'widget-co', 'acme-example, widget-co', '"widget-co"'];
const BROKEN = ['["widget-co"', '{"a":1}', '[1]', '["(widget-co"]'];

const sent: string[] = [];
const reached = (text: string) => sent.filter(prompt => prompt.includes(text)).length;
const answer = (): ChatResult => ({
  text: JSON.stringify({ facts: [{ fact: 'The launch moved to November.', kind: 'event', entity: null, confidence: 1, notability: 'high' }] }),
  blocks: [], stopReason: 'end', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 },
  model: 'anthropic:claude-haiku-4-5', providerId: 'anthropic',
});
async function listen(engine: BrainEngine) {
  sent.length = 0;
  const [column] = await engine.executeRaw<{ type: string }>(`SELECT format_type(atttypid, atttypmod) AS type FROM pg_attribute WHERE attrelid = 'facts'::regclass AND attname = 'embedding'`);
  configureGateway({ chat_model: 'anthropic:claude-haiku-4-5', embedding_dimensions: Number(/\d+/.exec(column!.type)![0]), env: { ANTHROPIC_API_KEY: 'test-key-placeholder' } });
  __setChatTransportForTests(async request => { sent.push(JSON.stringify(request)); return answer(); });
}
afterEach(() => { __setChatTransportForTests(null); resetGateway(); __resetCheckpointHarvestForTests(); });

/** What a step reports for a list nobody can read, and what an excluded text is reported as. */
const UNREADABLE = 'exclude_patterns_unreadable';
const EXCLUDED = 'excluded_by_pattern';

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? process.env.DATABASE_URL : undefined;
  const classic = (name: string, run: (brain: { engine: BrainEngine; corpus: string }) => Promise<void>) => test(name, async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-excluded-'));
    try {
      await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
        const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
        try {
          const corpus = join(home, 'corpus'); mkdirSync(corpus);
          await engine.setConfig('dream.synthesize.session_corpus_dir', corpus);
          await engine.setConfig('memory.auto_writeback', 'all');
          await listen(engine);
          await run({ engine, corpus });
        } finally { await close(); }
      });
    } finally { rmSync(home, { recursive: true, force: true }); }
  }, 240_000);
  const managed = (name: string, run: (brain: ManagedBrain) => Promise<void>) => test(name, () => managedBrain(async brain => { await listen(brain.engine); await run(brain); }, { databaseUrl }), 240_000);

  describe(`excluded texts stay away from every model (${backend})`, () => {
    classic('sweep: an excluded session is not read, takes no place in the list and is not marked as read', async ({ engine, corpus }) => {
      for (const name of ['a', 'b', 'c']) writeFileSync(spoolPath(corpus, `${name}.txt`), `User: ${SECRET}\n`);
      writeFileSync(spoolPath(corpus, 'd.txt'), `User: ${PLAIN}\n`);
      for (const list of LISTS) {
        await engine.setConfig(KEY, list);
        const report = await runMaintenanceSweep(engine, { sourceId: 'default', batchLimit: 2 });
        expect(report.skipped).toContainEqual({ reason: EXCLUDED, count: 3 });
      }
      expect([reached('widget-co'), reached('quarterly launch')]).toEqual([0, 1]);
      await engine.unsetConfig(KEY);
      expect((await runMaintenanceSweep(engine, { sourceId: 'default' })).corpusIngested).toBe(3);
      expect(reached('widget-co')).toBeGreaterThan(0);
    });

    classic('sweep: capture that was switched off still retires an excluded turn', async ({ engine, corpus }) => {
      const turn = gateWritebackTurn(SECRET);
      if (!turn.ok) throw new Error(turn.reason);
      await bankWritebackTurn(ensureCorpusSpoolDir(corpus), 'sess-off', turn.normalized, turn.hash24, 'default');
      await engine.setConfig(KEY, 'widget-co');
      await engine.setConfig('memory.auto_writeback', 'off');
      expect((await runMaintenanceSweep(engine, { sourceId: 'default' })).skipped).toContainEqual({ reason: 'writeback_off', count: 1 });
      expect(sent).toEqual([]);
    });

    classic('harvest: neither a finished turn nor a compacted session is read', async ({ engine, corpus }) => {
      await engine.setConfig(KEY, 'widget-co');
      const harvest = async (text: string, session: string) => {
        const turn = gateWritebackTurn(text);
        if (!turn.ok) throw new Error(turn.reason);
        const banked = await bankWritebackTurn(corpus, session, turn.normalized, turn.hash24, 'default');
        scheduleCheckpointHarvest({ engine, sourceId: 'default', sessionId: session, corpusDir: corpus, file: banked.flushCorpusFile!, lane: 'writeback' });
        const segment = writeSegment(corpus, session, `User: ${text}\n`);
        appendSegmentLedger(corpus, session, segment.hash);
        scheduleCheckpointHarvest({ engine, sourceId: 'default', sessionId: session, corpusDir: corpus, file: segmentFileName(session, segment.hash) });
        await __drainCheckpointHarvestForTests();
      };
      await harvest(SECRET, 'sess-secret');
      await harvest(PLAIN, 'sess-plain');
      expect([reached('widget-co'), reached('quarterly launch')]).toEqual([0, 2]);
      const marks = readdirSync(corpus).filter(name => name.endsWith('.ingested'));
      expect([marks.filter(name => name.includes('sess-secret')).length, marks.filter(name => name.includes('sess-plain')).length]).toEqual([0, 2]);
    });

    classic('a saved page', async ({ engine }) => {
      const page = (text: string) => ({ slug: 'notes/plan', type: 'note' as const, compiled_truth: `${text}\n`.repeat(4), frontmatter: {} });
      const offer = (text: string, mode: 'inline' | 'queue') => runFactsBackstop(page(text), { engine, sourceId: 'default', source: 'sync:import', mode, sessionId: null });
      await engine.setConfig(KEY, 'widget-co');
      for (const mode of ['inline', 'queue'] as const) expect((await offer(SECRET, mode)).skipped).toBe(`eligibility_failed:${EXCLUDED}`);
      expect((await offer(PLAIN, 'inline')).skipped).toBeUndefined();
      expect([reached('widget-co'), reached('quarterly launch')]).toEqual([0, 1]);
      await engine.putPage('notes/plan', { ...page(SECRET), title: 'Plan' }, { sourceId: 'default' });
      await engine.setConfig(KEY, BROKEN[0]!);
      expect(await offer(SECRET, 'queue')).toMatchObject({ enqueued: true });
      await waitsForTheList(engine, 'notes/plan');
    });

    managed('a saved page of a managed brain: the receipt says why', async ({ engine, ctx }) => {
      await engine.setConfig(KEY, 'widget-co');
      const save = async (slug: string, text: string) => ((await operationsByName.put_page.handler(ctx, { slug, content: `---\ntype: note\ntitle: Plan\n---\n${`${text}\n`.repeat(4)}` })) as
        { facts_backstop?: { skipped?: string; queued?: boolean } }).facts_backstop;
      expect((await save('notes/secret', SECRET))?.skipped).toBe(EXCLUDED);
      expect((await save('notes/plain', PLAIN))?.skipped).toBeUndefined();
      await engine.setConfig(KEY, BROKEN[0]!);
      expect(await save('notes/secret-two', SECRET)).toMatchObject({ queued: true });
      await waitFor(async () => { await runPersistenceEffects(engine, { engine: engine.kind }, { hostId: localHostId(), limit: 10 }); return (await factsJobs(engine, 'notes/secret-two')).length > 0; }, { timeoutMs: 30_000 });
      await waitsForTheList(engine, 'notes/secret-two');
    });

    classic('a conversation page, and the limit counts only pages that are read', async ({ engine }) => {
      const talk = (text: string) => ['**Alice Example:** ' + text, '**Bob Example:** Good, I will write that down for the meeting.', '**Alice Example:** Thanks, see you there.', '**Bob Example:** See you.'].join('\n');
      for (const name of ['a', 'b']) await engine.putPage(`conversations/${name}`, { type: 'conversation', title: name, compiled_truth: talk(SECRET), frontmatter: { date: '2026-10-12' } }, { sourceId: 'default' });
      await engine.putPage('conversations/c', { type: 'conversation', title: 'c', compiled_truth: talk(PLAIN), frontmatter: { date: '2026-10-12' } }, { sourceId: 'default' });
      await engine.setConfig(KEY, 'widget-co');
      const result = await runExtractConversationFactsCore(engine, { sourceId: 'default', sleepMs: 0, limit: 1 });
      expect(result.pages_skipped_excluded).toBe(2);
      expect([reached('widget-co'), reached('quarterly launch')]).toEqual([0, 1]);
      await engine.setConfig(KEY, BROKEN[0]!);
      sent.length = 0;
      await expect(runExtractConversationFactsCore(engine, { sourceId: 'default', sleepMs: 0 })).rejects.toThrow(KEY);
      expect(sent).toEqual([]);
    });

    classic('atoms: transcripts and pages, with more excluded pages than one discovery reads', async ({ engine, corpus }) => {
      writeFileSync(join(corpus, '2026-10-12-secret.txt'), `User: ${SECRET}\n`.repeat(60));
      for (let i = 0; i < 12; i++) await engine.putPage(`notes/secret-${i}`, { type: 'note', title: `s${i}`, compiled_truth: `${SECRET} ${i}\n`.repeat(12) }, { sourceId: 'default' });
      await engine.putPage('notes/plain', { type: 'note', title: 'plain', compiled_truth: `${PLAIN}\n`.repeat(12) }, { sourceId: 'default' });
      await engine.executeRaw(`UPDATE pages SET updated_at = now() - interval '1 day' WHERE slug IN ('notes/secret-0', 'notes/secret-1', 'notes/secret-2', 'notes/secret-3')`);
      await engine.setConfig('cycle.extract_atoms.page_discovery_budget', '3');
      await engine.setConfig(KEY, 'widget-co');
      expect([await countExtractAtomsBacklog(engine, 'default'), await countExtractAtomsBacklog(engine)]).toEqual([1, 1]);
      const run = () => runPhaseExtractAtoms(engine, { sourceId: 'default', brainDir: corpus, _chat: async request => { sent.push(JSON.stringify(request)); return { ...answer(), text: '[]' }; } });
      const result = await run();
      expect(result.details).toMatchObject({ transcripts_excluded: 1, pages_excluded: 12 });
      expect(result.summary).toContain('12 page(s) left out');
      expect([reached('widget-co'), reached('quarterly launch')]).toEqual([0, 1]);
      await engine.setConfig(KEY, BROKEN[0]!);
      sent.length = 0;
      expect(await run()).toMatchObject({ status: 'fail', error: { code: UNREADABLE } });
      expect(sent).toEqual([]);
    });

    classic('dream patterns: a reflection on an excluded conversation', async ({ engine }) => {
      for (const [name, text] of [['a', SECRET], ['b', PLAIN], ['c', PLAIN], ['d', PLAIN]] as const) await engine.putPage(`wiki/personal/reflections/2026-10-12-${name}`, { type: 'note', title: name, compiled_truth: text }, { sourceId: 'default' });
      const considered = async () => (await runPhasePatterns(engine, { brainDir: null, dryRun: true })).details?.reflections_considered;
      expect(await considered()).toBe(4);
      await engine.setConfig(KEY, 'widget-co');
      expect(await considered()).toBe(3);
      await engine.setConfig(KEY, BROKEN[0]!);
      expect(await runPhasePatterns(engine, { brainDir: null, dryRun: true })).toMatchObject({ status: 'fail' });
    });

    managed('chronicle events', async ({ engine, ctx }) => {
      const today = new Date().toISOString().slice(0, 10);
      const save = (slug: string, text: string) => operationsByName.put_page.handler(ctx, { slug, content: `---\ntype: meeting\ntitle: Sync\ndate: ${today}\n---\n\n${`${text}\n`.repeat(4)}` });
      const judged: string[] = [];
      const run = async () => {
        await engine.executeRaw("UPDATE chronicle_page_state SET next_attempt_at=now()-interval '1 second', decided_at=now()-interval '1 hour' WHERE state='pending'");
        return (await runPhaseChronicle(engine, { judge: async input => { judged.push(JSON.stringify(input)); return { events: [] }; } })).details.reasons as Record<string, number>;
      };
      await save('meetings/secret', SECRET); await save('meetings/plain', PLAIN);
      await engine.setConfig(KEY, BROKEN[0]!);
      await run();
      expect(judged).toEqual([]);
      await engine.setConfig(KEY, 'widget-co');
      expect((await run())[EXCLUDED]).toBe(1);
      expect([judged.filter(text => text.includes('widget-co')).length, judged.filter(text => text.includes('quarterly launch')).length]).toEqual([0, 1]);
    });

    classic('a list nobody can read stops every step, and is fixed by writing it again', async ({ engine, corpus }) => {
      writeFileSync(spoolPath(corpus, 'a.txt'), `User: ${PLAIN}\n`);
      for (const list of BROKEN) {
        await engine.setConfig(KEY, list);
        expect((await runMaintenanceSweep(engine, { sourceId: 'default' })).skipped).toContainEqual({ reason: UNREADABLE, count: 1 });
        expect((await runFactsBackstop({ slug: 'notes/plan', type: 'note', compiled_truth: `${PLAIN}\n`.repeat(4), frontmatter: {} }, { engine, sourceId: 'default', source: 'sync:import', mode: 'inline', sessionId: null })).skipped)
          .toBe(`eligibility_failed:${UNREADABLE}`);
        await expect(loadSynthConfig(engine)).rejects.toThrow(KEY);
      }
      expect(sent).toEqual([]);
      for (const list of LISTS) { await engine.setConfig(KEY, list); expect((await loadSynthConfig(engine)).excludePatterns).toContain('widget-co'); }
      expect((await runMaintenanceSweep(engine, { sourceId: 'default' })).corpusIngested).toBe(1);
    });

    classic('the page types to read: any way of writing the list, and never more types than it names', async ({ engine }) => {
      await engine.setConfig('cycle.conversation_facts_backfill.enabled', 'true');
      const types = async () => (await computeConversationFactsBacklogCheck(engine)).details?.types;
      const all = await types();
      for (const [value, read] of [['meeting', ['meeting']], ['meeting,slack', ['meeting', 'slack']], [' meeting , slack ', ['meeting', 'slack']], ['"meeting"', ['meeting']], ['["meeting","slack"]', ['meeting', 'slack']], ['[]', all]] as const) {
        await set(engine, TYPES, value);
        expect([value, await types()]).toEqual([value, read]);
      }
      expect((await set(engine, TYPES, 'meeting,metings')).exit).toBe(1);
      await engine.setConfig(TYPES, 'metings');
      expect(await types()).toEqual([]);
    });
  });
}

const factsJobs = async (engine: BrainEngine, slug: string) =>
  (await engine.executeRaw<{ id: number; data: Record<string, unknown> }>("SELECT id, data FROM minion_jobs WHERE name = 'facts-absorb'")).filter(job => job.data.slug === slug);

/** The page's one queued facts job is put off while nobody can read the list, and read once the list can be. */
async function waitsForTheList(engine: BrainEngine, slug: string) {
  sent.length = 0;
  const jobs = await factsJobs(engine, slug);
  expect(jobs).toHaveLength(1);
  const signal = new AbortController().signal;
  const run = () => makeFactsAbsorbHandler(engine)({ id: Number(jobs[0]!.id), name: 'facts-absorb', data: jobs[0]!.data, attempts_made: 0, idempotency_key: null, signal, deadlineAtMs: null, shutdownSignal: signal,
    updateProgress: async () => {}, updateTokens: async () => {}, log: async () => {}, isActive: async () => true, readInbox: async () => [] } as unknown as MinionJobContext);
  await expect(run()).rejects.toMatchObject({ reason: UNREADABLE });
  expect(sent).toEqual([]);
  await engine.setConfig(KEY, 'acme-example');
  await engine.executeRaw("UPDATE page_extraction_state SET next_retry_at = now() - interval '1 second' WHERE next_retry_at IS NOT NULL");
  await run();
  expect(reached('widget-co')).toBe(1);
}

/** `gbrain config set`, with the way out it takes. */
async function set(engine: BrainEngine, key: string, value: string) {
  let exit: number | null = null;
  const errors: string[] = [];
  const spies = [spyOn(console, 'log').mockImplementation(() => {}), spyOn(console, 'error').mockImplementation((...words: unknown[]) => { errors.push(words.join(' ')); }),
    spyOn(process, 'exit').mockImplementation(((code?: number) => { exit = code ?? 0; throw new Error('exit'); }) as never)];
  try { await runConfig(engine, ['set', key, value]); } catch (error) { if ((error as Error).message !== 'exit') throw error; } finally { for (const spy of spies) spy.mockRestore(); }
  return { exit: exit as number | null, errors: errors.join('\n') };
}

test('config set refuses a list it could not read later and keeps the saved one', async () => {
  const { engine, close } = await isolatedSharedSkillsEngine();
  try {
    expect((await set(engine, KEY, '["widget-co"]')).exit).toBeNull();
    for (const list of BROKEN) expect(await set(engine, KEY, list)).toMatchObject({ exit: 1, errors: expect.stringContaining(KEY) });
    expect(await engine.getConfig(KEY)).toBe('["widget-co"]');
  } finally { await close(); }
}, 120_000);
