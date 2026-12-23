/**
 * gbrain#13603, facts: a conversation that matches an exclusion is never sent
 * for fact extraction, whichever way it comes in: saved session files in the
 * sweep, synced and saved meeting, email and Slack pages, conversation pages
 * with speaker lines, their raw transcript files and the parser's model
 * fallback. The exclusions are read again right before each call; when they
 * cannot be read nothing is sent, and nothing is marked as done.
 *
 * What is left out is recorded per page with its reason, and saved sessions
 * that waited while facts were off go through the exclusions once they are on.
 * Runs on PGLite and, with DATABASE_URL, Postgres.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { CapabilityReport } from '../src/core/capability.ts';
import { runExtractConversationFactsCore } from '../src/commands/extract-conversation-facts.ts';
import { __setChatTransportForTests, configureGateway, resetGateway, type ChatOpts, type ChatResult } from '../src/core/ai/gateway.ts';
import { CORPUS_EXCLUDED_SUFFIX, CORPUS_UNINGESTED_RETENTION_FACTOR, corpusBacklog, gcCorpusTurnFiles, noteFactsSwitch } from '../src/core/context/corpus-segments.ts';
import { DISABLED_DEFAULT_EXCLUSIONS_KEY, EXCLUDE_PATTERNS_KEY } from '../src/core/cycle/conversation-exclusions.ts';
import { readDerivedCoverageRowSql } from '../src/core/engine-sql/derived-coverage.ts';
import { runFactsCatchUp } from '../src/core/facts/catch-up.ts';
import { runFactsBackstop } from '../src/core/facts/backstop.ts';
import { __resetFactsQueueForTests, getFactsQueue } from '../src/core/facts/queue.ts';
import { makeFactsAbsorbHandler } from '../src/core/minions/handlers/facts-absorb.ts';
import type { MinionJobContext } from '../src/core/minions/types.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { CORPUS_INGESTED_SUFFIX, runMaintenanceSweep, type SweepReport } from '../src/core/sweep.ts';
import { spoolPath } from './helpers/corpus-spool.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const MODEL = 'anthropic:claude-haiku-5-5';
const KEYED: CapabilityReport = { embeddings: { available: false }, extraction: { available: true, provider: 'anthropic' }, search: 'keyword-only', mode: 'keyed' };
const DAY = 24 * 60 * 60 * 1000;

interface World { engine: BrainEngine; ctx: OperationContext; root: string; corpus: string; sent: string[]; onCall: { run?: () => Promise<void> } }

const wordIn = (o: ChatOpts) => /Made-up (\S+) talk/.exec(JSON.stringify(o.messages))?.[1] ?? 'other';
const session = (word: string, turns = 1) => Array.from({ length: turns }, (_, i) =>
  `[user]\nMade-up ${word} talk, part ${i}, about planning a visit.\n\n[assistant]\nNoted, we will look at part ${i} again in two weeks.\n`).join('\n');
const body = (word: string) => `Made-up ${word} talk about planning a visit. ${'We agreed to look at the plan again in two weeks. '.repeat(20)}`;
const speakers = (word: string, day = '2026-12-01') => Array.from({ length: 6 }, (_, i) =>
  `**${i % 2 ? 'Bob Example' : 'Alice Example'}** (${day} 10:0${i}): Made-up ${word} talk, line ${i}, about planning a visit in the spring.`).join('\n\n');

const sweep = (w: World, extra: Record<string, unknown> = {}) => runMaintenanceSweep(w.engine, { sourceId: 'default', capabilities: KEYED, budgetMs: 60_000, ...extra });
const skipped = (r: SweepReport, reason: string) => r.skipped.find(s => s.reason === reason)?.count ?? 0;
const file = (w: World, name: string, text: string) => { const path = spoolPath(w.corpus, name); writeFileSync(path, text); return path; };
const put = async (w: World, slug: string, type: string, text: string, extra = '') => {
  await operationsByName.put_page!.handler(w.ctx, { slug, content: `---\ntype: ${type}\ntitle: A page\ndate: 2026-12-01\n${extra}---\n${text}\n` });
  return (await w.engine.getPage(slug, { sourceId: 'default' }))!;
};
const record = async (w: World, slug: string, pipeline: 'facts_backstop' | 'conversation_facts' = 'facts_backstop') => {
  const row = await readDerivedCoverageRowSql(w.engine, Number((await w.engine.getPage(slug, { sourceId: 'default' }))!.id), pipeline);
  return row && { outcome: row.outcome, reason: row.last_error_code };
};
const backstop = (w: World, slug: string, mode: 'inline' | 'queue' = 'inline') => w.engine.getPage(slug, { sourceId: 'default' }).then(p =>
  runFactsBackstop({ slug, type: p!.type, compiled_truth: p!.compiled_truth, frontmatter: p!.frontmatter }, { engine: w.engine, sourceId: 'default', sessionId: null, source: 'sync:import', mode }));
const conversations = (w: World, extra: Record<string, unknown> = {}) => runExtractConversationFactsCore(w.engine, { sourceId: 'default', sleepMs: 0, ...extra });
const failing = (engine: BrainEngine, key: string) => {
  const real = engine.getConfig.bind(engine);
  return spyOn(engine, 'getConfig').mockImplementation(async k => { if (k === key) throw new Error('connection lost'); return real(k); });
};

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  const world = async (run: (w: World) => Promise<void>) => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-facts-exclusions-'));
    const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
    try {
      const [root, corpus] = ['content', 'corpus'].map(name => join(home, name)) as [string, string];
      for (const dir of [root, corpus]) mkdirSync(dir);
      await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
        await engine.setConfig('dream.synthesize.session_corpus_dir', corpus);
        // Pages are saved with facts off, so only the step under test sends anything.
        await engine.setConfig('facts.extraction_enabled', 'false');
        configureGateway({ chat_model: MODEL, embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: { ANTHROPIC_API_KEY: 'sk-test' } } as never);
        const sent: string[] = [];
        const onCall: World['onCall'] = {};
        __setChatTransportForTests(async (o: ChatOpts): Promise<ChatResult> => {
          sent.push(wordIn(o));
          await onCall.run?.();
          const text = '{"facts":[]}';
          return { text, blocks: [{ type: 'text', text }], stopReason: 'end', usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: MODEL, providerId: 'anthropic' };
        });
        const ctx = { engine, config: { engine: engine.kind, embedding_disabled: true }, sourceId: 'default', remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as OperationContext;
        try { await run({ engine, ctx, root, corpus, sent, onCall }); } finally { __setChatTransportForTests(null); __resetFactsQueueForTests(); resetGateway(); }
      });
    } finally { await close(); rmSync(home, { recursive: true, force: true }); }
  };
  const factsOn = (w: World) => w.engine.setConfig('facts.extraction_enabled', 'true');

  describe(`#13603 excluded conversations never reach the facts model (${backend})`, () => {
    test('saved sessions: an excluded one waits unsent, with every file of its session, and a changed list lets it in', async () => {
      await world(async w => {
        await factsOn(w);
        const excluded = file(w, 'sess-a.txt', session('medical'));
        const sibling = file(w, 'sess-a.seg-0123456789abcdef.txt', session('sibling'));
        const ordinary = file(w, 'sess-b.txt', session('ordinary'));
        const report = await sweep(w);
        expect(w.sent).toEqual(['ordinary']);
        expect(skipped(report, 'excluded_conversation')).toBe(2);
        for (const path of [excluded, sibling]) {
          expect(existsSync(path + CORPUS_INGESTED_SUFFIX)).toBe(false);
          expect(existsSync(path + CORPUS_EXCLUDED_SUFFIX)).toBe(true);
        }
        expect(existsSync(ordinary + CORPUS_INGESTED_SUFFIX)).toBe(true);
        expect(corpusBacklog(join(w.corpus, 'sourced'), DAY).pending).toBe(0);

        w.sent.length = 0;
        expect(skipped(await sweep(w), 'excluded_conversation')).toBe(2);
        expect(w.sent).toEqual([]);
        await w.engine.setConfig(DISABLED_DEFAULT_EXCLUSIONS_KEY, '["medical"]');
        await sweep(w);
        expect(w.sent.sort()).toEqual(['medical', 'sibling']);
        for (const path of [excluded, sibling]) expect(existsSync(path + CORPUS_EXCLUDED_SUFFIX)).toBe(false);
      });
    }, 180_000);

    test('saved sessions: excluded files do not fill the batch', async () => {
      await world(async w => {
        await factsOn(w);
        for (let i = 0; i < 4; i++) file(w, `sess-a${i}.txt`, session('therapy'));
        file(w, 'sess-z.txt', session('ordinary'));
        for (let i = 0; i < 3; i++) await sweep(w, { batchLimit: 2 });
        expect(w.sent).toEqual(['ordinary']);
      });
    }, 180_000);

    test('saved sessions: exclusions that cannot be read send nothing and finish nothing', async () => {
      await world(async w => {
        await factsOn(w);
        const paths = ['medical', 'ordinary'].map(word => file(w, `sess-${word}.txt`, session(word)));
        const broken = failing(w.engine, EXCLUDE_PATTERNS_KEY);
        try {
          const report = await sweep(w);
          expect(skipped(report, 'exclusions_unreadable')).toBe(2);
        } finally { broken.mockRestore(); }
        expect(w.sent).toEqual([]);
        for (const path of paths) for (const suffix of [CORPUS_INGESTED_SUFFIX, CORPUS_EXCLUDED_SUFFIX]) expect(existsSync(path + suffix)).toBe(false);
        await sweep(w);
        expect(w.sent).toEqual(['ordinary']);
      });
    }, 180_000);

    test('saved sessions: a word added during a run stops the rest of that session, and the run goes on', async () => {
      await world(async w => {
        await factsOn(w);
        const long = file(w, 'sess-a.txt', session('long', 900));
        file(w, 'sess-b.txt', session('ordinary'));
        w.onCall.run = async () => { w.onCall.run = undefined; await w.engine.setConfig(EXCLUDE_PATTERNS_KEY, '["long"]'); };
        const report = await sweep(w);
        expect(w.sent).toEqual(['long', 'ordinary']);
        expect(skipped(report, 'excluded_conversation')).toBe(1);
        expect(existsSync(long + CORPUS_INGESTED_SUFFIX)).toBe(false);
      });
    }, 180_000);

    test('saved sessions that waited while facts were off go through the exclusions once they are on', async () => {
      await world(async w => {
        for (const word of ['medical', 'ordinary']) file(w, `sess-${word}.txt`, session(word));
        expect(skipped(await sweep(w), 'extraction_disabled')).toBe(2);
        expect(w.sent).toEqual([]);
        await factsOn(w);
        const report = await sweep(w);
        expect(w.sent).toEqual(['ordinary']);
        expect(skipped(report, 'excluded_conversation')).toBe(1);
      });
    }, 180_000);

    test('while facts are off no unread session file is deleted, and afterwards it gets the full time again', async () => {
      await world(async w => {
        const old = file(w, 'sess-old.txt', session('ordinary'));
        const now = Date.now();
        const age = (path: string, days: number) => utimesSync(path, new Date(now - days * DAY), new Date(now - days * DAY));
        age(old, 400);
        await sweep(w);
        const collect = (at: number) => gcCorpusTurnFiles(join(w.corpus, 'sourced'), 30 * DAY, at, w.corpus);
        collect(now);
        expect(existsSync(old)).toBe(true);
        const done = file(w, 'sess-done.txt', session('ordinary'));
        writeFileSync(done + CORPUS_INGESTED_SUFFIX, JSON.stringify({ ingested_at: new Date(now - 40 * DAY).toISOString() }));
        age(done, 40);
        collect(now);
        expect(existsSync(done)).toBe(false); // a finished file goes as before
        noteFactsSwitch(w.corpus, true, now);
        collect(now + 30 * CORPUS_UNINGESTED_RETENTION_FACTOR * DAY - 1000);
        expect(existsSync(old)).toBe(true);
        collect(now + 30 * CORPUS_UNINGESTED_RETENTION_FACTOR * DAY + 1000);
        expect(existsSync(old)).toBe(false);
      });
    }, 180_000);

    test('meetings, email and Slack pages: excluded ones are recorded and not sent; a note with the same word is sent', async () => {
      await world(async w => {
        const talks: Array<[string, string]> = [['meetings/a', 'meeting'], ['emails/a', 'email'], ['slack/a', 'slack']];
        for (const [slug, type] of talks) await put(w, slug, type, `${body('medical')} ${slug}`);
        await put(w, 'notes/a', 'note', body('medical'));
        await put(w, 'meetings/b', 'meeting', body('weekly'));
        await factsOn(w);
        for (const [slug] of talks) expect(await backstop(w, slug)).toMatchObject({ skipped: 'excluded_conversation' });
        expect(w.sent).toEqual([]);
        for (const slug of ['notes/a', 'meetings/b']) await backstop(w, slug);
        expect(w.sent).toEqual(['medical', 'weekly']);

        w.sent.length = 0;
        for (const [slug] of talks) {
          expect(await backstop(w, slug, 'queue')).toMatchObject({ enqueued: false, skipped: 'excluded_conversation' });
          expect(await record(w, slug)).toEqual({ outcome: 'skipped_policy', reason: 'excluded_conversation' });
        }
        await getFactsQueue().shutdown();
        expect(w.sent).toEqual([]);
      });
    }, 180_000);

    test('a note made from an excluded conversation is not sent, also through another note or after the conversation was deleted', async () => {
      await world(async w => {
        await factsOn(w);
        await put(w, 'meetings/a', 'meeting', body('therapy'));
        await put(w, 'meetings/b', 'meeting', body('weekly'));
        const note = async (slug: string, word: string, origin: string) => {
          await put(w, slug, 'note', body(word), `${origin}\n`);
          return backstop(w, slug);
        };
        const HELD = { skipped: 'excluded_conversation' };
        w.sent.length = 0;
        expect(await note('notes/a', 'first', 'derived_from: meetings/a.md')).toMatchObject(HELD);
        expect(await note('notes/b', 'second', 'derived_from: [meetings/b, notes/a]')).toMatchObject(HELD);
        await w.engine.softDeletePage('meetings/a', { sourceId: 'default' });
        expect(await note('notes/c', 'third', 'source_slug: meetings/a')).toMatchObject(HELD);
        await note('notes/d', 'fourth', 'derived_from: meetings/b');
        await note('notes/e', 'fifth', 'derived_from: notes/e');
        expect(w.sent).toEqual(['fourth', 'fifth']);
      });
    }, 180_000);

    test('a page: exclusions that cannot be read send nothing, and the page waits instead of being finished', async () => {
      await world(async w => {
        await factsOn(w);
        const page = await put(w, 'meetings/a', 'meeting', body('weekly'));
        const absorb = makeFactsAbsorbHandler(w.engine);
        const job = { id: 1, name: 'facts-absorb', attempts_made: 0, signal: new AbortController().signal,
          data: { slug: 'meetings/a', sourceId: 'default', source: 'sync:import', page_id: Number(page.id), revision: page.knowledge_revision } } as unknown as MinionJobContext;
        const broken = failing(w.engine, EXCLUDE_PATTERNS_KEY);
        try { await expect(absorb(job)).rejects.toThrow('exclusions_unreadable'); } finally { broken.mockRestore(); }
        expect(w.sent).toEqual([]);
        expect(await record(w, 'meetings/a')).toEqual({ outcome: 'deferred', reason: 'exclusions_unreadable' });
      });
    }, 180_000);

    test('a page skipped because facts are off is recorded with that reason', async () => {
      await world(async w => {
        await put(w, 'meetings/a', 'meeting', body('weekly'));
        expect(await backstop(w, 'meetings/a', 'queue')).toMatchObject({ skipped: 'extraction_disabled' });
        expect(await record(w, 'meetings/a')).toEqual({ outcome: 'skipped_policy', reason: 'extraction_disabled' });
      });
    }, 180_000);

    test('conversation pages with speaker lines: excluded ones are counted and recorded, do not fill --limit, and come back when the list changes', async () => {
      await world(async w => {
        for (const slug of ['a', 'b']) await put(w, `conversations/${slug}`, 'conversation', speakers('therapy'));
        await put(w, 'conversations/z', 'conversation', speakers('ordinary'));
        await factsOn(w);
        const result = await conversations(w, { limit: 1 });
        expect(w.sent).toEqual(['ordinary']);
        expect(result.pages_skipped_excluded).toBe(2);
        for (const slug of ['a', 'b']) expect(await record(w, `conversations/${slug}`, 'conversation_facts')).toEqual({ outcome: 'skipped_policy', reason: 'excluded_conversation' });

        w.sent.length = 0;
        expect((await conversations(w)).pages_skipped_excluded).toBe(2);
        expect(w.sent).toEqual([]);
        await w.engine.setConfig(DISABLED_DEFAULT_EXCLUSIONS_KEY, '["therapy"]');
        expect((await conversations(w)).pages_skipped_excluded ?? 0).toBe(0);
        expect(w.sent).toEqual(['therapy', 'therapy']);
        expect((await record(w, 'conversations/a', 'conversation_facts'))?.reason).not.toBe('excluded_conversation');
      });
    }, 180_000);

    test('conversation pages: a word only in the raw transcript file or the timeline excludes too', async () => {
      await world(async w => {
        mkdirSync(join(w.root, 'raw'));
        writeFileSync(join(w.root, 'raw', 'a.txt'), speakers('medical'));
        await put(w, 'conversations/a', 'conversation', speakers('summary'), 'raw_transcript: raw/a.txt\n');
        await put(w, 'conversations/b', 'conversation', `${speakers('dated')}\n\n<!-- timeline -->\n\n## Timeline\n\n- **2026-12-01** | A medical visit`);
        await w.engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [w.root]);
        await factsOn(w);
        const result = await conversations(w);
        expect(w.sent).toEqual([]);
        expect(result.pages_skipped_excluded).toBe(2);
      });
    }, 180_000);

    test("conversation pages: the parser's model fallback sends no excluded page either", async () => {
      await world(async w => {
        await w.engine.setConfig('conversation_parser.llm_fallback_enabled', 'true');
        await put(w, 'conversations/a', 'conversation', body('medical'));
        await put(w, 'conversations/b', 'conversation', body('unparsed'));
        await factsOn(w);
        await conversations(w).catch(() => undefined);
        expect(w.sent).not.toContain('medical');
        expect(w.sent).toContain('unparsed');
      });
    }, 180_000);

    test('conversation pages: exclusions that cannot be read end the run with nothing sent', async () => {
      await world(async w => {
        await put(w, 'conversations/a', 'conversation', speakers('ordinary'));
        await factsOn(w);
        const broken = failing(w.engine, EXCLUDE_PATTERNS_KEY);
        try { await expect(conversations(w)).rejects.toThrow(); } finally { broken.mockRestore(); }
        expect(w.sent).toEqual([]);
        await conversations(w);
        expect(w.sent).toEqual(['ordinary']);
      });
    }, 180_000);

    test('conversation pages: a word added during a run stops the pages after it', async () => {
      await world(async w => {
        for (const word of ['first', 'second']) await put(w, `conversations/${word}`, 'conversation', speakers(word));
        await factsOn(w);
        w.onCall.run = async () => { w.onCall.run = undefined; await w.engine.setConfig(EXCLUDE_PATTERNS_KEY, '["first", "second"]'); };
        const result = await conversations(w);
        expect(w.sent).toHaveLength(1);
        expect(result.pages_skipped_excluded).toBe(1);
      });
    }, 180_000);

    test('facts catch-up: counts first, then makes the skipped facts once, and never sends an excluded conversation', async () => {
      await world(async w => {
        for (const [slug, type, word] of [['meetings/a', 'meeting', 'weekly'], ['notes/a', 'note', 'medical'], ['meetings/x', 'meeting', 'therapy']] as const) {
          await put(w, slug, type, body(word));
          await backstop(w, slug, 'queue'); // facts are off: recorded
        }
        await put(w, 'conversations/a', 'conversation', speakers('ordinary'));
        await put(w, 'conversations/x', 'conversation', speakers('medical'));
        const since = new Date(Date.now() - DAY);

        expect(await runFactsCatchUp(w.engine, { sourceId: 'default' })).toMatchObject({ applied: false, pages: 2, conversations: 0, excluded: 1, by_reason: { extraction_disabled: 2 } });
        const preview = await runFactsCatchUp(w.engine, { sourceId: 'default', since });
        expect(preview).toMatchObject({ pages: 2, conversations: 1, excluded: 2, by_reason: { extraction_disabled: 2, changed_since: 1 } });
        expect(preview.estimated_usd).toBeGreaterThan(0);
        await expect(runFactsCatchUp(w.engine, { sourceId: 'default', since, apply: true, maxUsd: 1 })).rejects.toThrow('switched off');
        expect(w.sent).toEqual([]);

        await factsOn(w);
        await expect(runFactsCatchUp(w.engine, { sourceId: 'default', since, apply: true })).rejects.toThrow('limit in dollars');
        const run = await runFactsCatchUp(w.engine, { sourceId: 'default', since, apply: true, maxUsd: 5 });
        expect(run).toMatchObject({ done: 3, failed: [], stopped: null, excluded: 2, origin_not_recorded: 1 });
        expect(run.spent_usd).toBeGreaterThan(0);
        expect(w.sent.sort()).toEqual(['medical', 'ordinary', 'weekly']); // the note is not a conversation
        expect(await record(w, 'meetings/x')).toEqual({ outcome: 'skipped_policy', reason: 'excluded_conversation' });

        w.sent.length = 0;
        expect(await runFactsCatchUp(w.engine, { sourceId: 'default', since, apply: true, maxUsd: 5 })).toMatchObject({ pages: 0, done: 0 });
        expect(w.sent).toEqual([]);
        await w.engine.setConfig(DISABLED_DEFAULT_EXCLUSIONS_KEY, '["therapy"]');
        await runFactsCatchUp(w.engine, { sourceId: 'default', apply: true, maxUsd: 5 });
        expect(w.sent).toEqual(['therapy']);
      });
    }, 180_000);

    test('facts catch-up: excluded pages do not fill --limit, and unreadable exclusions stop it', async () => {
      await world(async w => {
        for (const n of ['a', 'b']) { await put(w, `meetings/${n}`, 'meeting', `${body('therapy')} ${n}`); await backstop(w, `meetings/${n}`, 'queue'); }
        for (const n of ['y', 'z']) { await put(w, `meetings/${n}`, 'meeting', `${body('weekly')} ${n}`); await backstop(w, `meetings/${n}`, 'queue'); }
        await factsOn(w);
        const broken = failing(w.engine, EXCLUDE_PATTERNS_KEY);
        try { await expect(runFactsCatchUp(w.engine, { sourceId: 'default', apply: true, maxUsd: 5 })).rejects.toThrow('exclusions cannot be read'); } finally { broken.mockRestore(); }
        expect(w.sent).toEqual([]);
        expect(await runFactsCatchUp(w.engine, { sourceId: 'default', limit: 1, apply: true, maxUsd: 5 })).toMatchObject({ pages: 1, done: 1, has_more: true });
        expect(w.sent).toEqual(['weekly']);
      });
    }, 180_000);

    test('facts catch-up: the amount is a hard stop, and the pages it did not reach stay listed', async () => {
      await world(async w => {
        for (const n of ['a', 'b', 'c']) { await put(w, `meetings/${n}`, 'meeting', `${body('weekly')} ${n}`); await backstop(w, `meetings/${n}`, 'queue'); }
        await factsOn(w);
        expect(await runFactsCatchUp(w.engine, { sourceId: 'default', apply: true, maxUsd: 0.000001 })).toMatchObject({ done: 0, stopped: 'budget', failed: [] });
        expect(w.sent).toEqual([]);
        expect(await runFactsCatchUp(w.engine, { sourceId: 'default' })).toMatchObject({ pages: 3, by_reason: { extraction_disabled: 3 } });
      });
    }, 180_000);

    test('facts catch-up on a managed brain: a page saved while facts were off is recorded and caught up', async () => {
      await managedBrain(async ({ engine, ctx, root }) => {
        configureGateway({ chat_model: MODEL, embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: { ANTHROPIC_API_KEY: 'sk-test' } } as never);
        const sent: string[] = [];
        __setChatTransportForTests(async (o: ChatOpts): Promise<ChatResult> => {
          sent.push(wordIn(o));
          const text = '{"facts":[{"fact":"The plan is looked at again in two weeks.","kind":"commitment","entity":null,"confidence":1,"notability":"high"}]}';
          return { text, blocks: [{ type: 'text', text }], stopReason: 'end', usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: MODEL, providerId: 'anthropic' };
        });
        try {
          const w = { engine, ctx, root } as World;
          await engine.setConfig('facts.extraction_enabled', 'false');
          await put(w, 'meetings/a', 'meeting', body('weekly'));
          await put(w, 'meetings/x', 'meeting', body('medical'));
          expect(await record(w, 'meetings/a')).toEqual({ outcome: 'skipped_policy', reason: 'extraction_disabled' });
          await engine.setConfig('facts.extraction_enabled', 'true');
          expect(await runFactsCatchUp(engine, { sourceId: 'default', apply: true, maxUsd: 5 })).toMatchObject({ pages: 1, done: 1, excluded: 1, facts_inserted: 1, failed: [] });
          expect(sent).toEqual(['weekly']);
          expect(await runFactsCatchUp(engine, { sourceId: 'default' })).toMatchObject({ pages: 0, excluded: 1 });
        } finally { __setChatTransportForTests(null); resetGateway(); }
      }, { databaseUrl });
    }, 180_000);
  });
}
