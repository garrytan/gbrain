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
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { CapabilityReport } from '../src/core/capability.ts';
import { runConfig } from '../src/commands/config.ts';
import { runExtractConversationFactsCore } from '../src/commands/extract-conversation-facts.ts';
import { __setChatTransportForTests, __setGenerateTextTransportForTests, configureGateway, resetGateway, type ChatOpts, type ChatResult } from '../src/core/ai/gateway.ts';
import { CORPUS_EXCLUDED_SUFFIX, CORPUS_UNINGESTED_RETENTION_FACTOR, corpusBacklog, gcCorpusTurnFiles, noteFactsSwitch } from '../src/core/context/corpus-segments.ts';
import { EXCLUDE_PATTERNS_KEY } from '../src/core/cycle/conversation-exclusions.ts';
import { readDerivedCoverageRowSql } from '../src/core/engine-sql/derived-coverage.ts';
import { runFactsCatchUp } from '../src/core/facts/catch-up.ts';
import { recordFactsSkip } from '../src/core/facts/durable-coverage.ts';
import { pageSendCheck, sessionGate } from '../src/core/facts/exclusions.ts';
import { isSegmentedPage } from '../src/core/page-body/page-shape.ts';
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

interface World { engine: BrainEngine; ctx: OperationContext; root: string; corpus: string; sent: string[]; onCall: { run?: () => Promise<void | ChatResult['stopReason']> } }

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
const forget = (w: World, slug: string) => w.engine.executeRaw('DELETE FROM page_extraction_state WHERE page_id = (SELECT id FROM pages WHERE slug = $1)', [slug]);
const backstop = (w: World, slug: string, mode: 'inline' | 'queue' = 'inline') => w.engine.getPage(slug, { sourceId: 'default' }).then(p =>
  runFactsBackstop({ slug, type: p!.type, frontmatter: p!.frontmatter, ...(isSegmentedPage(p!) ? { compiled_truth: body('lead'), segmentedPageId: Number(p!.id) } : { compiled_truth: p!.compiled_truth }) }, { engine: w.engine, sourceId: 'default', sessionId: null, source: 'sync:import', mode }));
const renamePage = async (w: World, from: string, to: string) => { await w.engine.updateSlug(from, to, { sourceId: 'default' }); };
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
        await engine.setConfig(EXCLUDE_PATTERNS_KEY, '["medical","therapy"]');
        // Pages are saved with facts off, so only the step under test sends anything.
        await engine.setConfig('facts.extraction_enabled', 'false');
        configureGateway({ chat_model: MODEL, embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: { ANTHROPIC_API_KEY: 'sk-test' } } as never);
        const sent: string[] = [];
        const onCall: World['onCall'] = {};
        __setChatTransportForTests(async (o: ChatOpts): Promise<ChatResult> => {
          sent.push(wordIn(o));
          const stopReason = await onCall.run?.() || 'end';
          const text = '{"facts":[]}';
          return { text, blocks: [{ type: 'text', text }], stopReason, usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: MODEL, providerId: 'anthropic' };
        });
        const ctx = { engine, config: { engine: engine.kind, embedding_disabled: true }, sourceId: 'default', remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as OperationContext;
        try { await run({ engine, ctx, root, corpus, sent, onCall }); } finally { __setChatTransportForTests(null); __resetFactsQueueForTests(); resetGateway(); }
      });
    } finally { await close(); rmSync(home, { recursive: true, force: true }); }
  };
  const factsOn = (w: World) => w.engine.setConfig('facts.extraction_enabled', 'true');

  describe(`#13603 excluded conversations never reach the facts model (${backend})`, () => {
    test('without an own list every session and conversation page is used', async () => {
      await world(async w => {
        await w.engine.unsetConfig(EXCLUDE_PATTERNS_KEY);
        await factsOn(w);
        file(w, 'sess-a.txt', session('medical'));
        await sweep(w);
        await put(w, 'meetings/a', 'meeting', body('therapy'));
        await backstop(w, 'meetings/a');
        expect([...new Set(w.sent)].sort()).toEqual(['medical', 'therapy']);
        const edited = pageSendCheck(w.engine, 'default', { slug: 'meetings/a', type: 'meeting', texts: ['read before'], unchanged: () => false });
        expect(await edited()).toBe('send'); // the check for edits belongs to the list
        await w.engine.setConfig(EXCLUDE_PATTERNS_KEY, '["acmeword"]');
        expect(await edited()).toBe('exclusions_unreadable');
      });
    }, 180_000);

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
        await w.engine.setConfig(EXCLUDE_PATTERNS_KEY, '["therapy"]');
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
        w.onCall.run = async () => { w.onCall.run = undefined; await w.engine.setConfig(EXCLUDE_PATTERNS_KEY, '["medical","therapy","long"]'); };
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
        const collect = (at: number) => gcCorpusTurnFiles(join(w.corpus, 'sourced'), 30 * DAY, at, w.corpus);
        const full = 30 * CORPUS_UNINGESTED_RETENTION_FACTOR * DAY;
        collect(now); // no sweep has looked yet
        await sweep(w);
        collect(now);
        expect(existsSync(old)).toBe(true);
        const done = file(w, 'sess-done.txt', session('ordinary'));
        writeFileSync(done + CORPUS_INGESTED_SUFFIX, JSON.stringify({ ingested_at: new Date(now - 40 * DAY).toISOString() }));
        age(done, 40);
        collect(now);
        expect(existsSync(done)).toBe(false); // a finished file goes as before
        const seenOn = (from: number, to: number) => { for (let at = from; at <= to; at += 2 * DAY) noteFactsSwitch(w.corpus, true, at); };
        seenOn(now, now + full);
        collect(now + full - 1000);
        expect(existsSync(old)).toBe(true);
        // A sweep refreshes the record in the same file, so one that overlaps with the switch writes into the removed file.
        const marker = join(w.corpus, 'sourced', 'facts-on.json');
        const before = statSync(marker).ino;
        noteFactsSwitch(w.corpus, true, now + full);
        expect(statSync(marker).ino).toBe(before);
        const blocked = ['facts-on', 'facts-switch'].map(name => join(w.corpus, 'sourced', `${name}.json.tmp-${process.pid}`));
        for (const path of blocked) mkdirSync(path); // no new record can be written, as on a full disk
        await runConfig(w.engine, ['set', 'facts.extraction_enabled', 'false']); // counts at once, before any sweep
        for (const path of blocked) rmSync(path, { recursive: true });
        collect(now + full + 1000);
        expect(existsSync(old)).toBe(true);
        seenOn(now + full, now + 2 * full);
        collect(now + 2 * full + 9 * DAY); // nobody has looked for more than a week
        expect(existsSync(old)).toBe(true);
        seenOn(now + 2 * full + 10 * DAY, now + 2 * full + 12 * DAY); // so the time starts again
        collect(now + 2 * full + 13 * DAY);
        expect(existsSync(old)).toBe(true);
        seenOn(now + 2 * full + 14 * DAY, now + 3 * full + 12 * DAY);
        collect(now + 3 * full + 13 * DAY);
        expect(existsSync(old)).toBe(false);
      });
    }, 180_000);

    test('a session file that was replaced after it was read is tested by the text that was read', async () => {
      await world(async w => {
        await factsOn(w);
        const path = file(w, 'sess-a.txt', session('medical'));
        const real = w.engine.getConfig.bind(w.engine);
        let reads = 0;
        const between = spyOn(w.engine, 'getConfig').mockImplementation(async k => {
          if (k === EXCLUDE_PATTERNS_KEY && ++reads === 2) writeFileSync(path, session('remainder')); // the sweep has read the file and is about to ask
          return real(k);
        });
        try { expect(skipped(await sweep(w), 'excluded_conversation')).toBe(1); } finally { between.mockRestore(); }
        expect(reads).toBeGreaterThan(1);
        expect(readFileSync(path, 'utf8')).toContain('remainder');
        expect(w.sent).toEqual([]);
        expect(await sessionGate(w.engine, path, session('medical')).hold()).toBe('excluded_conversation');
        expect(await sessionGate(w.engine, path, session('remainder')).hold()).toBeUndefined();
      });
    }, 180_000);

    test('a word added during a call also stops the fallback model and the next piece of a page the parser reads by model', async () => {
      for (const route of ['fallback', 'parser'] as const) for (const change of ['none', 'added'] as const) {
        await world(async w => {
          await factsOn(w);
          configureGateway({ chat_model: MODEL, chat_fallback_chain: ['anthropic:claude-sonnet-5-5'], embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: { ANTHROPIC_API_KEY: 'sk-test' } } as never);
          __setChatTransportForTests(null);
          let calls = 0;
          __setGenerateTextTransportForTests((async () => {
            if (++calls === 1) {
              if (change === 'added') await w.engine.setConfig(EXCLUDE_PATTERNS_KEY, '["medical","therapy","canary"]');
              if (route === 'fallback') throw new Error('the provider is down');
            }
            return { content: [{ type: 'text', text: route === 'parser' ? '[]' : '{"facts":[]}' }], finishReason: 'stop', usage: { inputTokens: 10, outputTokens: 10 } };
          }) as never);
          try {
            if (route === 'fallback') {
              await put(w, 'meetings/a', 'meeting', body('canary'));
              calls = 0;
              await backstop(w, 'meetings/a');
            } else {
              await w.engine.setConfig('conversation_parser.llm_fallback_enabled', 'true');
              await put(w, 'conversations/a', 'conversation', Array.from({ length: 250 }, (_, i) => `Made-up canary talk without speakers, ${change}, line ${i}.`).join('\n'));
              calls = 0;
              const result = await conversations(w);
              if (change === 'added') expect(result.pages_skipped_excluded).toBe(1);
            }
          } finally { __setGenerateTextTransportForTests(null); }
          expect([route, change, change === 'none' ? calls > 1 : calls]).toEqual([route, change, change === 'none' ? true : 1]);
        });
      }
    }, 360_000);

    test('a meeting that is deleted, retyped or edited during a call is not sent again', async () => {
      const timeline = '\n\n<!-- timeline -->\n\n## Timeline\n\n- **2026-12-01** | A canary visit';
      const changes: Record<string, (w: World) => Promise<unknown>> = {
        none: async () => undefined,
        deleted: w => w.engine.softDeletePage('meetings/a', { sourceId: 'default' }),
        gone: w => w.engine.deletePage('meetings/a', { sourceId: 'default' }),
        retyped: w => w.engine.executeRaw("UPDATE pages SET type='note' WHERE slug='meetings/a'"),
        timeline: w => w.engine.executeRaw("UPDATE pages SET timeline='' WHERE slug='meetings/a'"),
        edited: w => w.engine.executeRaw("UPDATE pages SET timeline='', compiled_truth='Another text.' WHERE slug='meetings/a'"),
      };
      for (const [name, change] of Object.entries(changes)) {
        await world(async w => {
          await put(w, 'meetings/a', 'meeting', `${body('weekly')}${timeline}`);
          await factsOn(w);
          w.onCall.run = async () => {
            w.onCall.run = undefined;
            await change(w);
            if (name !== 'none') await w.engine.setConfig(EXCLUDE_PATTERNS_KEY, '["medical","therapy","canary"]');
            return 'length';
          };
          await backstop(w, 'meetings/a');
          expect([name, w.sent.length]).toEqual([name, name === 'none' ? 2 : 1]);
        });
      }
      await world(async w => { // changed after it was read, before the first call
        const page = await put(w, 'meetings/a', 'meeting', `${body('weekly')}${timeline}`);
        await factsOn(w);
        await changes.timeline!(w);
        await w.engine.setConfig(EXCLUDE_PATTERNS_KEY, '["medical","therapy","canary"]');
        const read = { slug: page.slug, type: page.type, compiled_truth: page.compiled_truth, frontmatter: page.frontmatter, revision: page.knowledge_revision };
        const run = (revision = read.revision) => runFactsBackstop({ ...read, revision }, { engine: w.engine, sourceId: 'default', sessionId: null, source: 'sync:import', mode: 'inline' });
        expect(await run()).toMatchObject({ skipped_reason: 'exclusions_unreadable' });
        expect(w.sent).toEqual([]);
        await run((await w.engine.getPage('meetings/a', { sourceId: 'default' }))!.knowledge_revision);
        expect(w.sent).toEqual(['weekly']);
      });
    }, 360_000);

    test('a page stored in segments is tested whole: a word far down, a pattern across the whole text, and the notes made from it', async () => {
      await world(async w => {
        await w.engine.setConfig('pages.segmented_storage', 'on');
        await w.engine.setConfig(EXCLUDE_PATTERNS_KEY, '["medical","therapy","^start-[\\\\s\\\\S]*-finish$"]');
        const long = (word: string, last: string) => Array.from({ length: 1700 }, (_, i) => `Made-up ${word} talk, paragraph ${i}. ${'We look at the plan again in two weeks. '.repeat(20)}`).join('\n\n') + `\n\n${last}`;
        await put(w, 'meetings/word', 'meeting', long('first', 'A medical visit.'));
        await put(w, 'meetings/span', 'meeting', `start-${long('second', 'And that was the -finish')}`);
        await put(w, 'meetings/fine', 'meeting', long('third', 'The end.'));
        await put(w, 'meetings/off', 'meeting', long('fourth', 'The end.'), 'facts_backstop: false\n');
        for (const name of ['word', 'span', 'fine', 'off']) expect(isSegmentedPage((await w.engine.getPage(`meetings/${name}`, { sourceId: 'default' }))!)).toBe(true);
        await put(w, 'notes/span', 'note', body('note'), 'derived_from: meetings/span\n');
        await put(w, 'notes/fine', 'note', body('allowed'), 'derived_from: meetings/fine\n');
        await factsOn(w);
        const preview = await runFactsCatchUp(w.engine, { sourceId: 'default', since: new Date(Date.now() - DAY) });
        expect(preview).toMatchObject({ pages: 2, excluded: 3 }); // facts_backstop: false is never listed
        for (const slug of ['meetings/word', 'meetings/span', 'notes/span']) expect(await backstop(w, slug)).toMatchObject({ skipped: 'excluded_conversation' });
        expect(w.sent).toEqual([]);
        for (const slug of ['meetings/fine', 'notes/fine']) await backstop(w, slug);
        expect(new Set(w.sent)).toEqual(new Set(['third', 'allowed']));
      });
    }, 360_000);

    test('conversation pages stored in segments: an excluded one is left out, and one that is edited during the run is not sent on', async () => {
      const talk = (word: string, last: string) => Array.from({ length: 9000 }, (_, i) => `**${i % 2 ? 'Bob Example' : 'Alice Example'}** (2026-11-${String(1 + Math.floor(i / 400)).padStart(2, '0')} ${String(8 + Math.floor((i % 400) / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}): Made-up ${word} talk, line ${i}, about planning a visit in the spring and what to bring along for it.`).join('\n\n') + `\n\n${last}`;
      for (const change of ['none', 'edited'] as const) {
        await world(async w => {
          await w.engine.setConfig('pages.segmented_storage', 'on');
          await put(w, 'conversations/x', 'conversation', talk('excluded', '**Bob Example** (2026-11-30 09:00): A medical visit.'));
          await put(w, 'conversations/a', 'conversation', talk('long', '**Bob Example** (2026-11-30 09:00): A canary visit.'));
          expect(isSegmentedPage((await w.engine.getPage('conversations/a', { sourceId: 'default' }))!)).toBe(true);
          await factsOn(w);
          if (change === 'edited') w.onCall.run = async () => {
            w.onCall.run = undefined;
            await put(w, 'conversations/a', 'conversation', talk('long', 'The end.'));
            await w.engine.setConfig(EXCLUDE_PATTERNS_KEY, '["medical","therapy","canary"]');
          };
          const result = await conversations(w, { workers: 1 }).catch(() => undefined);
          expect(w.sent).not.toContain('excluded');
          if (change === 'none') expect(result?.pages_skipped_excluded).toBe(1);
          expect([change, change === 'none' ? w.sent.length > 1 : w.sent.length]).toEqual([change, change === 'none' ? true : 1]);
        });
      }
    }, 360_000);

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
        await put(w, 'meetings/c', 'meeting', body('therapy'));
        await renamePage(w, 'meetings/c', 'meetings/moved');
        expect(await note('notes/f', 'renamed', 'derived_from: meetings/c')).toMatchObject(HELD);
        await put(w, 'meetings/c', 'meeting', body('weekly')); // another page takes the old slug
        expect(await note('notes/g', 'reused', 'derived_from: meetings/c')).toMatchObject(HELD);
        w.sent.length = 0;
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
        await w.engine.setConfig(EXCLUDE_PATTERNS_KEY, '["medical"]');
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
        w.onCall.run = async () => { w.onCall.run = undefined; await w.engine.setConfig(EXCLUDE_PATTERNS_KEY, '["medical","therapy","first", "second"]'); };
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
        await put(w, 'conversations/old', 'conversation', speakers('older'));
        await forget(w, 'conversations/old'); // saved by a version that kept no record
        const since = new Date(Date.now() - DAY);

        expect(await runFactsCatchUp(w.engine, { sourceId: 'default' })).toMatchObject({ applied: false, pages: 2, conversations: 1, excluded: 2, by_reason: { extraction_disabled: 3 } });
        const preview = await runFactsCatchUp(w.engine, { sourceId: 'default', since });
        expect(preview).toMatchObject({ pages: 2, conversations: 2, excluded: 2, by_reason: { extraction_disabled: 3, changed_since: 1 } });
        expect(preview.estimated_usd).toBeGreaterThan(0);
        await expect(runFactsCatchUp(w.engine, { sourceId: 'default', since, apply: true, maxUsd: 1 })).rejects.toThrow('switched off');
        expect(w.sent).toEqual([]);

        await factsOn(w);
        for (const maxUsd of [NaN, 0, -1, Infinity]) await expect(runFactsCatchUp(w.engine, { sourceId: 'default', since, apply: true, maxUsd })).rejects.toThrow('spending limit');
        const run = await runFactsCatchUp(w.engine, { sourceId: 'default', since, apply: true, maxUsd: 5 });
        expect(run).toMatchObject({ done: 4, failed: [], stopped: null, excluded: 2, origin_not_recorded: 1 });
        expect(run.spent_usd).toBeGreaterThan(0);
        expect(w.sent.sort()).toEqual(['medical', 'older', 'ordinary', 'weekly']); // the note is not a conversation
        expect(await record(w, 'meetings/x')).toEqual({ outcome: 'skipped_policy', reason: 'excluded_conversation' });

        w.sent.length = 0;
        expect(await runFactsCatchUp(w.engine, { sourceId: 'default', since, apply: true, maxUsd: 5 })).toMatchObject({ pages: 0, conversations: 0, done: 0 });
        expect(w.sent).toEqual([]);
        await w.engine.setConfig(EXCLUDE_PATTERNS_KEY, '["medical"]');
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

    test('facts catch-up: a page both pipelines could read is paid for once, whichever of them skipped it', async () => {
      await world(async w => {
        const since = new Date(Date.now() - DAY);
        const catchUp = async (expected: string[], extra = {}) => {
          w.sent.length = 0;
          const run = await runFactsCatchUp(w.engine, { sourceId: 'default', apply: true, ...extra });
          expect(run.failed).toEqual([]);
          expect(w.sent.sort()).toEqual(expected);
          return run;
        };
        await put(w, 'personal/dated', 'conversation', speakers('dated'));
        await forget(w, 'personal/dated');
        await put(w, 'personal/off', 'conversation', speakers('off')); // facts are off: recorded by the page write
        await put(w, 'personal/both', 'conversation', speakers('medical'));
        await forget(w, 'personal/both');
        await factsOn(w);
        await conversations(w, { slug: 'personal/both' }); // excluded: recorded by the conversation extractor
        expect(await record(w, 'personal/both', 'conversation_facts')).toEqual({ outcome: 'skipped_policy', reason: 'excluded_conversation' });
        await w.engine.setConfig(EXCLUDE_PATTERNS_KEY, '["therapy"]');
        expect(await catchUp(['medical', 'off'])).toMatchObject({ pages: 0, conversations: 2, done: 2 });
        expect(await catchUp(['dated'], { since })).toMatchObject({ pages: 0, conversations: 1, done: 1 });
        // Read by the page write, then excluded, skipped by the extractor and allowed again: nothing is missing.
        await put(w, 'personal/read', 'note', speakers('written'));
        await forget(w, 'personal/read');
        await catchUp(['written'], { since });
        await w.engine.executeRaw("UPDATE pages SET type='conversation' WHERE slug='personal/read'");
        expect((await record(w, 'personal/read'))?.outcome).toStartWith('covered');
        await w.engine.setConfig(EXCLUDE_PATTERNS_KEY, '["written"]');
        await conversations(w, { slug: 'personal/read' });
        expect(await record(w, 'personal/read', 'conversation_facts')).toEqual({ outcome: 'skipped_policy', reason: 'excluded_conversation' });
        await w.engine.setConfig(EXCLUDE_PATTERNS_KEY, '["therapy"]');
        await catchUp([]);
        await catchUp([], { since });
        // Edited since, the same page is missing its facts.
        const before = (await w.engine.getPage('personal/read', { sourceId: 'default' }))!;
        await w.engine.putPage(before.slug, { ...before, content_hash: undefined, compiled_truth: speakers('rewritten') }, { sourceId: 'default' });
        await catchUp(['rewritten']);
        // Skipped by the extractor, and no longer a page it reads: the page write takes it.
        await put(w, 'personal/prose', 'conversation', body('plain'), 'conversation_parseable: false\n');
        await forget(w, 'personal/prose');
        await recordFactsSkip(w.engine, 'default', 'personal/prose', 'excluded_conversation', 'conversation_facts');
        expect(await catchUp(['plain'])).toMatchObject({ pages: 1, conversations: 0, done: 1 });
        // A meeting the conversation extractor has read is not read again as a page.
        await put(w, 'meetings/read', 'meeting', speakers('read'));
        await forget(w, 'meetings/read');
        await conversations(w, { slug: 'meetings/read' });
        await catchUp([], { since });
        expect(await runFactsCatchUp(w.engine, { sourceId: 'default', since })).toMatchObject({ pages: 0, conversations: 0, has_more: false });
      });
    }, 180_000);

    test('facts catch-up: conversations already done do not fill --limit, and an edited one comes back', async () => {
      await world(async w => {
        for (const word of ['first', 'second', 'third']) await put(w, `conversations/${word}`, 'conversation', speakers(word));
        const since = new Date(Date.now() - DAY);
        await factsOn(w);
        for (const word of ['first', 'second', 'third']) {
          w.sent.length = 0;
          expect(await runFactsCatchUp(w.engine, { sourceId: 'default', since, limit: 1, apply: true })).toMatchObject({ conversations: 1, done: 1, failed: [] });
          expect(w.sent).toEqual([word]);
        }
        expect(await runFactsCatchUp(w.engine, { sourceId: 'default', since, limit: 1 })).toMatchObject({ conversations: 0, has_more: false });
        const before = (await w.engine.getPage('conversations/second', { sourceId: 'default' }))!;
        await w.engine.putPage(before.slug, { ...before, content_hash: undefined, compiled_truth: speakers('edited') }, { sourceId: 'default' });
        w.sent.length = 0;
        await runFactsCatchUp(w.engine, { sourceId: 'default', since, limit: 1, apply: true });
        expect(w.sent).toEqual(['edited']);
      });
    }, 180_000);

    test('facts catch-up: the amount is a hard stop, and the pages it did not reach stay listed', async () => {
      await world(async w => {
        for (const n of ['a', 'b', 'c']) { await put(w, `meetings/${n}`, 'meeting', `${body('weekly')} ${n}`); await backstop(w, `meetings/${n}`, 'queue'); }
        await factsOn(w);
        expect(await runFactsCatchUp(w.engine, { sourceId: 'default', apply: true, maxUsd: 0.000001 })).toMatchObject({ done: 0, stopped: 'budget', failed: [] });
        expect(w.sent).toEqual([]);
        expect(await runFactsCatchUp(w.engine, { sourceId: 'default' })).toMatchObject({ pages: 3, by_reason: { extraction_disabled: 3 } });
        // The estimate follows the model that is set.
        const cheap = (await runFactsCatchUp(w.engine, { sourceId: 'default' })).estimated_usd!;
        await w.engine.setConfig('facts.extraction_model', 'anthropic:claude-opus-5-5');
        const dear = await runFactsCatchUp(w.engine, { sourceId: 'default' });
        expect(dear).toMatchObject({ model: 'anthropic:claude-opus-5-5', limit_usd: null });
        expect(dear.estimated_usd!).toBeGreaterThan(cheap * 3);
        const price = (rate: number, model = 'anthropic:claude-opus-5-5') => w.engine.setConfig('pricing.overrides', JSON.stringify({ [model]: { input: rate, output: rate } }));
        await price(100_000);
        expect(await runFactsCatchUp(w.engine, { sourceId: 'default', apply: true, maxUsd: 1 })).toMatchObject({ done: 0, stopped: 'budget', limit_usd: 1 });
        // A page of dense text can bill several times the estimate, so a call starts only if its worst case fits.
        await w.engine.setConfig('pricing.overrides', JSON.stringify({ 'anthropic:claude-opus-5-5': { input: 100, output: 0 } }));
        const each = (await runFactsCatchUp(w.engine, { sourceId: 'default' })).estimated_usd! / 3;
        expect(await runFactsCatchUp(w.engine, { sourceId: 'default', apply: true, maxUsd: each * 1.5 })).toMatchObject({ done: 0, stopped: 'budget', spent_usd: 0 });
        expect(w.sent).toEqual([]);
        await w.engine.setConfig('facts.extraction_model', 'anthropic:claude-unknown-9');
        expect(await runFactsCatchUp(w.engine, { sourceId: 'default' })).toMatchObject({ model: 'anthropic:claude-unknown-9', estimated_usd: null });
        await expect(runFactsCatchUp(w.engine, { sourceId: 'default', apply: true, maxUsd: 5 })).rejects.toThrow('No price is known');
        expect(w.sent).toEqual([]);
        expect(await runFactsCatchUp(w.engine, { sourceId: 'default', apply: true })).toMatchObject({ done: 3, stopped: null, limit_usd: null }); // no amount named: no limit, and no price needed
        expect(w.sent).toHaveLength(3);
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
          await engine.setConfig(EXCLUDE_PATTERNS_KEY, '["medical"]');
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
