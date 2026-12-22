/**
 * gbrain#13603: a conversation that matches an exclusion never reaches a chat
 * model, whichever step reads it. One test per way in: extract_atoms on
 * transcript files and meeting files, on imported conversation pages, by hand
 * and through the drain, on the batch route, on an explicit retry of a failed
 * transcript or conversation page, and synthesize on both input kinds.
 *
 * The built-in words stay on next to the owner's own list, a setting that
 * cannot be read sends nothing, and so does a budget that cannot be read.
 * Runs on PGLite and, with DATABASE_URL, Postgres.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { __setChatTransportForTests, configureGateway, resetGateway, type ChatOpts, type ChatResult } from '../src/core/ai/gateway.ts';
import { countExtractAtomsBacklog, runPhaseExtractAtoms } from '../src/core/cycle/extract-atoms.ts';
import { DISABLED_DEFAULT_EXCLUSIONS_KEY, EXCLUDE_PATTERNS_KEY, loadConversationExclusions } from '../src/core/cycle/conversation-exclusions.ts';
import { EXTRACT_ATOMS_ROUTE_KEY } from '../src/core/cycle/extract-atoms-batch-route.ts';
import { runExtractAtomsDrainForSource } from '../src/core/cycle/extract-atoms-drain.ts';
import { runDreamRetriage } from '../src/commands/dream-retriage.ts';
import { runPhaseSynthesize } from '../src/core/cycle/synthesize.ts';
import { retryManagedAtomBatch } from '../src/core/persistence/atom-retry.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { sha256 } from '../src/core/persistence/digest.ts';
import { ensureCorpusSpoolDir, sessionCorpusFileName } from '../src/core/context/corpus-segments.ts';
import { FakeBatches } from './helpers/fake-anthropic-batches.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const MODEL = 'anthropic:claude-haiku-5-5';
const BUDGET_KEY = 'cycle.extract_atoms.budget_usd';
const text = (word: string) => `[user]\nMade-up ${word} conversation about planning a visit.\n\n${'[assistant]\nNoted, we will look at it again in two weeks.\n\n'.repeat(60)}`;

interface World { engine: BrainEngine; ctx: OperationContext; root: string; corpus: string; meetings: string; sent: string[] }

/** The made-up word each model call was sent. */
const wordIn = (o: ChatOpts) => /Made-up (\S+) conversation/.exec(JSON.stringify(o.messages))?.[1] ?? 'other';
const reply = (body: string): ChatResult => ({ text: body, blocks: [{ type: 'text', text: body }], stopReason: 'end',
  usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: MODEL, providerId: 'anthropic' });

const file = (w: World, word: string, dir = w.corpus) =>
  writeFileSync(dir === w.corpus ? join(ensureCorpusSpoolDir(dir), sessionCorpusFileName(`sess-${word}`, 'default')) : join(dir, `2026-12-01-${word}.txt`), text(word));
const page = async (w: World, word: string, type = 'conversation', slug = `${type}s/${word}`) => {
  await operationsByName.put_page!.handler(w.ctx, { slug, content: `---\ntype: ${type}\ntitle: ${slug}\ndate: 2026-12-01\n---\n${text(word)}\n${slug}\n` });
  return (await w.engine.getPage(slug, { sourceId: 'default' }))!;
};
const atoms = (w: World, extra: Record<string, unknown> = {}) => runPhaseExtractAtoms(w.engine, { sourceId: 'default', brainDir: w.root, ...extra });
const failing = (engine: BrainEngine, key: string) => {
  const real = engine.getConfig.bind(engine);
  return spyOn(engine, 'getConfig').mockImplementation(async k => { if (k === key) throw new Error('connection lost'); return real(k); });
};

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  const world = (run: (w: World) => Promise<void>) => managedBrain(async ({ engine, ctx, root }) => {
    const [corpus, meetings] = ['corpus', 'meetings'].map(name => join(dirname(root), name));
    for (const dir of [corpus, meetings]) mkdirSync(dir!);
    await engine.setConfig('dream.synthesize.session_corpus_dir', corpus!);
    await engine.setConfig('dream.synthesize.meeting_transcripts_dir', meetings!);
    await engine.setConfig('dream.synthesize.cooldown_hours', '0');
    configureGateway({ chat_model: MODEL, env: { ANTHROPIC_API_KEY: 'sk-test' } } as never);
    const sent: string[] = [];
    __setChatTransportForTests(async (o: ChatOpts) => { sent.push(wordIn(o)); return reply('{"atoms":[],"score":0.01,"content_type":"other","segments":[],"entities":[],"reasons":["x"]}'); });
    try { await run({ engine, ctx, root, corpus: corpus!, meetings: meetings!, sent }); } finally { __setChatTransportForTests(null); resetGateway(); }
  }, { databaseUrl });

  describe(`#13603 excluded conversations never reach a model (${backend})`, () => {
    test('extract_atoms: session files and meeting files', async () => {
      await world(async w => {
        for (const word of ['medical', 'ordinary']) file(w, word);
        for (const word of ['therapy', 'weekly']) file(w, word, w.meetings);
        await atoms(w);
        expect(w.sent.sort()).toEqual(['ordinary', 'weekly']);
      });
    }, 180_000);

    test('extract_atoms: imported conversation pages, in the phase, the drain and the backlog count', async () => {
      await world(async w => {
        for (const word of ['medical', 'therapy', 'ordinary']) await page(w, word);
        await page(w, 'medical', 'note');
        expect(await countExtractAtomsBacklog(w.engine, 'default')).toBe(2);
        expect(await countExtractAtomsBacklog(w.engine)).toBe(2);
        const drained = await runExtractAtomsDrainForSource(w.engine, { sourceId: 'default', windowSeconds: 60, brainDir: w.root });
        expect(w.sent.sort()).toEqual(['medical', 'ordinary']); // the note is not a conversation
        expect(drained).toMatchObject({ status: 'ok', stopped: 'drained', remaining: 0 });
      });
    }, 180_000);

    test('extract_atoms: more excluded pages than the discovery window still leave room for the others', async () => {
      await world(async w => {
        await w.engine.setConfig('cycle.extract_atoms.page_discovery_budget', '2');
        for (const slug of ['conversations/old', 'conversations/older']) await page(w, 'medical', 'conversation', slug);
        await page(w, 'ordinary');
        for (let i = 0; i < 5; i++) await page(w, 'medical', 'conversation', `conversations/m${i}`);
        await atoms(w);
        expect(w.sent).toEqual(['ordinary']);
      });
    }, 180_000);

    test('extract_atoms: the batch route sends no excluded conversation', async () => {
      await world(async w => {
        await w.engine.setConfig(EXTRACT_ATOMS_ROUTE_KEY, 'batch');
        await w.engine.setConfig('models.dream.extract_atoms', MODEL);
        const fake = new FakeBatches();
        for (const word of ['medical', 'ordinary']) { file(w, word); await page(w, word); }
        await atoms(w, { _batchDeps: { transport: () => fake } });
        const batched = JSON.stringify(fake.created);
        expect(batched).toContain('Made-up ordinary');
        expect(batched).not.toContain('Made-up medical');
        expect(w.sent).not.toContain('medical');
      });
    }, 180_000);

    test('an explicit retry refuses an excluded transcript and an excluded conversation page', async () => {
      await world(async w => {
        const failed = async (items: Record<string, unknown>) => {
          await runPhaseExtractAtoms(w.engine, { sourceId: 'default', _pages: [], _transcripts: [], ...items, _chat: async () => reply('not valid output') });
          await disposePersistenceConsumer(w.engine);
          const [row] = await w.engine.executeRaw<{ id: string }>(
            "SELECT completed_keys->0->>'requestId' AS id FROM op_checkpoints WHERE op='managed-atoms' AND completed_keys->0->>'failure' IS NOT NULL ORDER BY updated_at DESC LIMIT 1");
          expect(row?.id).toBeTruthy();
          return row!.id;
        };
        const transcript = (word: string) => { file(w, word); const filePath = join(ensureCorpusSpoolDir(w.corpus), sessionCorpusFileName(`sess-${word}`, 'default'));
          return { _transcripts: [{ filePath, content: text(word), contentHash: sha256(text(word)) }] }; };
        for (const items of [transcript('medical'), { _pages: [await page(w, 'therapy').then(p => ({ slug: p.slug, content: p.compiled_truth, contentHash: p.content_hash! }))] }]) {
          const id = await failed(items);
          await expect(retryManagedAtomBatch(w.engine, 'default', id, `job:${id}`)).rejects.toThrow('matches an exclusion');
        }
        expect(w.sent).toEqual([]);
        const id = await failed(transcript('ordinary'));
        const restore = failing(w.engine, EXCLUDE_PATTERNS_KEY);
        try { await expect(retryManagedAtomBatch(w.engine, 'default', id, 'job:unreadable')).rejects.toThrow('could not be read'); } finally { restore.mockRestore(); }
        expect(w.sent).toEqual([]);
        await retryManagedAtomBatch(w.engine, 'default', id, 'job:ordinary');
        expect(w.sent).toEqual(['ordinary']);
      });
    }, 180_000);

    test('synthesize: files and conversation pages, with an own list that names no built-in word', async () => {
      await world(async w => {
        await w.engine.setConfig(EXCLUDE_PATTERNS_KEY, '["acmeword"]');
        for (const word of ['medical', 'acmeword', 'ordinary']) file(w, word);
        for (const word of ['therapy', 'imported']) await page(w, word);
        const result = await runPhaseSynthesize(w.engine, { brainDir: w.root, dryRun: false, sourceId: 'default' });
        expect(result.status).toBe('ok');
        expect(w.sent.sort()).toEqual(['imported', 'ordinary']);
        w.sent.length = 0;
        const inputFile = join(w.root, '..', 'one-file.txt');
        writeFileSync(inputFile, text('medical'));
        await runPhaseSynthesize(w.engine, { brainDir: w.root, dryRun: false, sourceId: 'default', inputFile });
        expect(w.sent).toEqual([]);
      });
    }, 180_000);

    test('dream retriage: the same list, and nothing when it cannot be read', async () => {
      await world(async w => {
        for (const word of ['medical', 'ordinary']) file(w, word);
        await page(w, 'therapy');
        const log = spyOn(console, 'log').mockImplementation(() => {});
        try {
          const restore = failing(w.engine, EXCLUDE_PATTERNS_KEY);
          try { await runDreamRetriage(w.engine, ['--yes', '--json']); } finally { restore.mockRestore(); }
          expect(w.sent).toEqual([]);
          await runDreamRetriage(w.engine, ['--yes', '--json']);
        } finally { log.mockRestore(); process.exitCode = 0; }
        expect(w.sent).toEqual(['ordinary']);
      });
    }, 180_000);

    test('a list that cannot be read, parsed or compiled sends nothing from either step', async () => {
      await world(async w => {
        file(w, 'ordinary');
        await page(w, 'imported');
        const both = async () => {
          const extract = await atoms(w);
          expect(extract).toMatchObject({ status: 'warn', details: { reason: 'send_limits_unreadable' } });
          expect((await runPhaseSynthesize(w.engine, { brainDir: w.root, dryRun: false, sourceId: 'default' })).status).toBe('fail');
          expect(w.sent).toEqual([]);
        };
        for (const value of ['two words, acmeword', '{"a":1}', '["ok",3]', '["(unclosed"]']) { await w.engine.setConfig(EXCLUDE_PATTERNS_KEY, value); await both(); }
        await w.engine.unsetConfig(EXCLUDE_PATTERNS_KEY);
        for (const key of [EXCLUDE_PATTERNS_KEY, DISABLED_DEFAULT_EXCLUSIONS_KEY]) {
          const restore = failing(w.engine, key);
          try { await both(); } finally { restore.mockRestore(); }
        }
        await atoms(w);
        expect(w.sent.sort()).toEqual(['imported', 'ordinary']);
      });
    }, 180_000);

    test('a budget that cannot be read or is not an amount sends nothing; 0 stays an off switch', async () => {
      await world(async w => {
        file(w, 'ordinary');
        const restore = failing(w.engine, BUDGET_KEY);
        try { expect(await atoms(w)).toMatchObject({ status: 'warn', details: { reason: 'send_limits_unreadable' } }); } finally { restore.mockRestore(); }
        for (const value of ['none', '-1', '0']) { await w.engine.setConfig(BUDGET_KEY, value); expect((await atoms(w)).status).toBe('warn'); }
        expect(w.sent).toEqual([]);
        await w.engine.unsetConfig(BUDGET_KEY);
        await atoms(w);
        expect(w.sent).toEqual(['ordinary']);
      });
    }, 180_000);
  });
}

describe('#13603 which words are excluded', () => {
  const load = (settings: Record<string, string>) => loadConversationExclusions({ getConfig: async key => settings[key] ?? null } as BrainEngine);

  test('the built-in words stay on next to an own list, an empty one included', async () => {
    expect(await load({})).toEqual(['medical', 'therapy']);
    expect(await load({ [EXCLUDE_PATTERNS_KEY]: '["acmeword","medical"]' })).toEqual(['medical', 'therapy', 'acmeword']);
    expect(await load({ [EXCLUDE_PATTERNS_KEY]: '[]' })).toEqual(['medical', 'therapy']);
    expect(await load({ [EXCLUDE_PATTERNS_KEY]: 'acmeword, other-word' })).toEqual(['medical', 'therapy', 'acmeword', 'other-word']);
  });

  test('only the named setting turns a built-in word off, and a mistake there leaves it on', async () => {
    expect(await load({ [DISABLED_DEFAULT_EXCLUSIONS_KEY]: '["medical"]' })).toEqual(['therapy']);
    expect(await load({ [DISABLED_DEFAULT_EXCLUSIONS_KEY]: '["medicla"]' })).toEqual(['medical', 'therapy']);
    expect(await load({ [DISABLED_DEFAULT_EXCLUSIONS_KEY]: '{"medical":true}' })).toEqual(['medical', 'therapy']);
  });
});
