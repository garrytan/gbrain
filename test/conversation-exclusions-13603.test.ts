/**
 * gbrain#13603: a conversation that matches an exclusion never reaches a chat
 * model, whichever step reads it. One test per way in: extract_atoms on
 * transcript files and meeting files, on imported conversation pages, by hand
 * and through the drain, on the batch route, on an explicit retry of a failed
 * transcript or conversation page, and synthesize on both input kinds.
 *
 * The names a model sees count as much as the text, the exclusions are read
 * again right before each call, and a synthesis prompt or its tools never
 * quote another conversation that is excluded.
 *
 * Only the owner's own list excludes anything. A setting that
 * cannot be read sends nothing, and so does a budget that cannot be read.
 * Runs on PGLite and, with DATABASE_URL, Postgres.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { __setChatTransportForTests, __setGenerateTextTransportForTests, configureGateway, resetGateway, type ChatOpts, type ChatResult } from '../src/core/ai/gateway.ts';
import { registerGuardrailProvider, unregisterGuardrailProvider } from '../src/core/guardrails.ts';
import { countExtractAtomsBacklog, runPhaseExtractAtoms } from '../src/core/cycle/extract-atoms.ts';
import { EXCLUDE_PATTERNS_KEY, exclusionRulesId, isExcludedConversation, isExcludedPage, loadConversationExclusions, loadSynthesisExclusions } from '../src/core/cycle/conversation-exclusions.ts';
import { buildLinkManifest, buildManifestContext } from '../src/core/cycle/link-manifest.ts';
import { makeSubagentHandler } from '../src/core/minions/handlers/subagent.ts';
import { buildBrainTools } from '../src/core/minions/tools/brain-allowlist.ts';
import type { MinionJobContext, SubagentHandlerData } from '../src/core/minions/types.ts';
import type { Page } from '../src/core/types.ts';
import { EXTRACT_ATOMS_ROUTE_KEY } from '../src/core/cycle/extract-atoms-batch-route.ts';
import { atomSendDecision } from '../src/core/cycle/extract-atoms-limits.ts';
import { runExtractAtomsDrainForSource } from '../src/core/cycle/extract-atoms-drain.ts';
import { computeExtractAtomsBacklogCheck } from '../src/commands/doctor/checks/extraction-sync.ts';
import { runDreamRetriage } from '../src/commands/dream-retriage.ts';
import { runPhaseSynthesize } from '../src/core/cycle/synthesize.ts';
import { retryManagedAtomBatch } from '../src/core/persistence/atom-retry.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { sha256 } from '../src/core/persistence/digest.ts';
import { ensureCorpusSpoolDir, sessionCorpusFileName } from '../src/core/context/corpus-segments.ts';
import { BatchLane } from '../src/core/ai/batch/lane.ts';
import { setSourceGrant, sourceIncarnation } from '../src/core/ai/batch/ledger.ts';
import { FakeBatches } from './helpers/fake-anthropic-batches.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const MODEL = 'anthropic:claude-haiku-5-5';
/** The owner's list every world here starts with. */
const OWN = '["medical","therapy"]';
const BUDGET_KEY = 'cycle.extract_atoms.budget_usd';
const text = (word: string) => `[user]\nMade-up ${word} conversation about planning a visit.\n\n${'[assistant]\nNoted, we will look at it again in two weeks.\n\n'.repeat(60)}`;

interface World { engine: BrainEngine; ctx: OperationContext; root: string; corpus: string; meetings: string; sent: string[] }

/** The made-up word each model call was sent. */
const wordIn = (o: ChatOpts) => /Made-up (\S+) conversation/.exec(JSON.stringify(o.messages))?.[1] ?? 'other';
const reply = (body: string): ChatResult => ({ text: body, blocks: [{ type: 'text', text: body }], stopReason: 'end',
  usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: MODEL, providerId: 'anthropic' });

const file = (w: World, word: string, dir = w.corpus) =>
  writeFileSync(dir === w.corpus ? join(ensureCorpusSpoolDir(dir), sessionCorpusFileName(`sess-${word}`, 'default')) : join(dir, `2026-12-01-${word}.txt`), text(word));
/** A conversation whose text has no excluded word: only its file name, slug or title does. */
const plain = `[user]\nMade-up neutral conversation about planning a visit.\n\n${'[assistant]\nNoted, we will look at it again in two weeks.\n\n'.repeat(60)}`;
const plainPage = async (w: World, slug: string, title = 'A talk', type = 'conversation') => {
  await operationsByName.put_page!.handler(w.ctx, { slug, content: `---\ntype: ${type}\ntitle: ${title}\ndate: 2026-12-01\n---\n${plain}` });
  return (await w.engine.getPage(slug, { sourceId: 'default' }))!;
};
const page = async (w: World, word: string, type = 'conversation', slug = `${type}s/${word}`) => {
  const old = await w.engine.getPage(slug, { sourceId: 'default' });
  await operationsByName.put_page!.handler(w.ctx, { slug, ...(old ? { expected_revision: old.knowledge_revision } : {}), content: `---\ntype: ${type}\ntitle: ${slug}\ndate: 2026-12-01\n---\n${text(word)}\n${slug}\n` });
  return (await w.engine.getPage(slug, { sourceId: 'default' }))!;
};
const atoms = (w: World, extra: Record<string, unknown> = {}) => runPhaseExtractAtoms(w.engine, { sourceId: 'default', brainDir: w.root, ...extra });
const failing = (engine: BrainEngine, key: string) => {
  const real = engine.getConfig.bind(engine);
  return spyOn(engine, 'getConfig').mockImplementation(async k => { if (k === key) throw new Error('connection lost'); return real(k); });
};

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  const inWorld = (run: (w: World) => Promise<void>) => async ({ engine, ctx, root }: Pick<World, 'engine' | 'ctx' | 'root'>) => {
    const [corpus, meetings] = ['corpus', 'meetings'].map(name => join(dirname(root), name));
    for (const dir of [corpus, meetings]) mkdirSync(dir!);
    await engine.setConfig(EXCLUDE_PATTERNS_KEY, OWN);
    await engine.setConfig('dream.synthesize.session_corpus_dir', corpus!);
    await engine.setConfig('dream.synthesize.meeting_transcripts_dir', meetings!);
    await engine.setConfig('dream.synthesize.cooldown_hours', '0');
    configureGateway({ chat_model: MODEL, env: { ANTHROPIC_API_KEY: 'sk-test' } } as never);
    const sent: string[] = [];
    __setChatTransportForTests(async (o: ChatOpts) => { sent.push(wordIn(o)); return reply('{"atoms":[],"score":0.01,"content_type":"other","segments":[],"entities":[],"reasons":["x"]}'); });
    try { await run({ engine, ctx, root, corpus: corpus!, meetings: meetings!, sent }); } finally { __setChatTransportForTests(null); resetGateway(); }
  };
  const world = (run: (w: World) => Promise<void>) => managedBrain(inWorld(run), { databaseUrl });
  /** A brain without a writer: nothing but the check itself stops a page that changed during the run. */
  const plainWorld = async (run: (w: World) => Promise<void>) => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-plain-brain-'));
    const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
    try {
      const root = join(home, 'content'); mkdirSync(root);
      await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => inWorld(run)({ engine, root,
        ctx: { engine, config: { engine: engine.kind, embedding_disabled: true }, sourceId: 'default', remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as OperationContext }));
    } finally { await close(); rmSync(home, { recursive: true, force: true }); }
  };

  describe(`#13603 excluded conversations never reach a model (${backend})`, () => {
    test('extract_atoms: session files and meeting files', async () => {
      await world(async w => {
        for (const word of ['medical', 'ordinary']) file(w, word);
        for (const word of ['therapy', 'weekly']) file(w, word, w.meetings);
        await atoms(w);
        expect(w.sent.sort()).toEqual(['ordinary', 'weekly']);
      });
    }, 180_000);

    test('extract_atoms: without an own list every conversation is used', async () => {
      await world(async w => {
        await w.engine.unsetConfig(EXCLUDE_PATTERNS_KEY);
        file(w, 'medical');
        await page(w, 'therapy');
        await atoms(w);
        expect(w.sent.sort()).toEqual(['medical', 'therapy']);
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

    test('extract_atoms: meetings, Slack, email, iMessage and raw transcripts are conversations too; notes and other sources are not', async () => {
      await world(async w => {
        const put = (slug: string, type: string, word: string, extra = '') => operationsByName.put_page!.handler(w.ctx, { slug, content: `---\ntype: ${type}\ntitle: A page\ndate: 2026-12-01\n${extra}---\n${text(word)}\n${slug}\n` });
        const talks: Array<[string, string, string?]> = [['meetings/a', 'meeting'], ['slack/a', 'slack'], ['slack/b', 'slack-thread'], ['emails/a', 'email'], ['messages/a', 'imessage'],
          ['sources/meetings/2026-12-01-a-transcript', 'source'], ['archive/a', 'note', 'transcript_import:\n  harness: other\n']];
        for (const [slug, type, extra] of talks) await put(slug, type, 'medical', extra);
        for (const slug of ['notes/a', 'sources/a']) await put(slug, slug.startsWith('notes') ? 'note' : 'source', 'therapy');
        await put('meetings/b', 'meeting', 'weekly');
        expect(await countExtractAtomsBacklog(w.engine, 'default')).toBe(3);
        await atoms(w);
        expect(w.sent.sort()).toEqual(['therapy', 'therapy', 'weekly']);
        w.sent.length = 0;
        const direct = await Promise.all(talks.map(async ([slug]) => { const p = (await w.engine.getPage(slug, { sourceId: 'default' }))!; return { slug, content: p.compiled_truth, contentHash: p.content_hash! }; }));
        await atoms(w, { _transcripts: [], _pages: direct });
        expect(w.sent).toEqual([]);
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
          await w.engine.setConfig(EXCLUDE_PATTERNS_KEY, '[]');
          await runPhaseExtractAtoms(w.engine, { sourceId: 'default', _pages: [], _transcripts: [], ...items, _chat: async () => reply('not valid output') });
          await w.engine.setConfig(EXCLUDE_PATTERNS_KEY, OWN);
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

    test('synthesize: files and conversation pages', async () => {
      await world(async w => {
        await w.engine.setConfig(EXCLUDE_PATTERNS_KEY, '["medical","therapy","acmeword"]');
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

    test('synthesize without an own list: the two default words are looked for in the text, not in names or the timeline', async () => {
      await world(async w => {
        await w.engine.unsetConfig(EXCLUDE_PATTERNS_KEY);
        for (const word of ['medical', 'ordinary']) file(w, word);
        mkdirSync(join(w.corpus, 'therapy'));
        writeFileSync(join(w.corpus, 'therapy', '2026-12-01-a.txt'), text('inside'));
        await plainPage(w, 'conversations/medical-visit', 'A therapy talk');
        await runPhaseSynthesize(w.engine, { brainDir: w.root, dryRun: false, sourceId: 'default' });
        expect([...new Set(w.sent)].sort()).toEqual(['inside', 'neutral', 'ordinary']);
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
        await w.engine.setConfig(EXCLUDE_PATTERNS_KEY, OWN);
        const restore = failing(w.engine, EXCLUDE_PATTERNS_KEY);
        try { await both(); } finally { restore.mockRestore(); }
        await atoms(w);
        expect(w.sent.sort()).toEqual(['imported', 'ordinary']);
      });
    }, 180_000);

    test('a budget that cannot be read or is not an amount sends nothing; 0 stays an off switch', async () => {
      await world(async w => {
        file(w, 'ordinary');
        const restore = failing(w.engine, BUDGET_KEY);
        try { expect(await atoms(w)).toMatchObject({ status: 'warn', details: { reason: 'send_limits_unreadable' } }); } finally { restore.mockRestore(); }
        for (const value of ['none', '-1', '   ', '0']) { await w.engine.setConfig(BUDGET_KEY, value); expect((await atoms(w)).status).toBe('warn'); }
        expect(w.sent).toEqual([]);
        await w.engine.unsetConfig(BUDGET_KEY);
        await atoms(w);
        expect(w.sent).toEqual(['ordinary']);
      });
    }, 180_000);

    test('a word only in the file name, the slug or the title excludes too, in every step', async () => {
      await world(async w => {
        for (const name of ['2026-12-01-medical-results.txt', '2026-12-02-my_medical_notes.txt']) writeFileSync(join(w.meetings, name), `${plain}${name.length}`);
        mkdirSync(join(w.meetings, 'therapy'));
        writeFileSync(join(w.meetings, 'therapy', '2026-12-03-weekly.txt'), `${plain}folder`);
        await plainPage(w, 'conversations/therapy-check-in');
        const titled = await plainPage(w, 'conversations/2026-12-04', 'Weekly therapy talk');
        expect(await countExtractAtomsBacklog(w.engine, 'default')).toBe(0);
        await atoms(w);
        await atoms(w, { _transcripts: [], _pages: [{ slug: titled.slug, content: titled.compiled_truth, contentHash: titled.content_hash! }] });
        await runPhaseSynthesize(w.engine, { brainDir: w.root, dryRun: false, sourceId: 'default' });
        const inputFile = join(w.root, '..', 'medical-one.txt');
        writeFileSync(inputFile, plain);
        await runPhaseSynthesize(w.engine, { brainDir: w.root, dryRun: false, sourceId: 'default', inputFile });
        const log = spyOn(console, 'log').mockImplementation(() => {});
        try { await runDreamRetriage(w.engine, ['--yes', '--json']); } finally { log.mockRestore(); process.exitCode = 0; }
        expect(w.sent).toEqual([]);
        file(w, 'ordinary');
        await atoms(w);
        expect(w.sent).toEqual(['ordinary']);
      });
    }, 180_000);

    test('extract_atoms reads the exclusions again before each call: one added, unreadable, or a page that became a conversation', async () => {
      await world(async w => {
        const texts = ['first', 'acmeword'].map(word => ({ filePath: join(w.meetings, `2026-12-01-${word}.txt`), content: text(word), contentHash: sha256(text(word)) }));
        for (const word of ['first', 'acmeword']) file(w, word, w.meetings);
        const during = async (change: () => Promise<unknown>, items: Record<string, unknown>) => {
          w.sent.length = 0;
          await atoms(w, { _pages: [], _transcripts: texts, dryRun: true, ...items, _chat: async (o: ChatOpts) => { w.sent.push(wordIn(o)); await change(); return reply('{"atoms":[]}'); } });
          return w.sent;
        };
        expect(await during(async () => {}, {})).toEqual(['first', 'acmeword']);
        expect(await during(() => w.engine.setConfig(EXCLUDE_PATTERNS_KEY, '["medical","therapy","acmeword"]'), {})).toEqual(['first']);
        await w.engine.setConfig(EXCLUDE_PATTERNS_KEY, OWN);
        let restore: ReturnType<typeof failing> | undefined;
        try { expect(await during(async () => { restore ??= failing(w.engine, EXCLUDE_PATTERNS_KEY); }, {})).toEqual(['first']); } finally { restore?.mockRestore(); }
        const note = await page(w, 'medical', 'note', 'notes/visit');
        const asInput = [{ slug: note.slug, content: note.compiled_truth, contentHash: note.content_hash! }];
        expect(await during(async () => {}, { _transcripts: [], _pages: asInput })).toEqual(['medical']);
        await page(w, 'medical', 'conversation', 'notes/visit');
        expect(await during(async () => {}, { _transcripts: [], _pages: asInput })).toEqual([]);
      });
    }, 180_000);

    test('extract_atoms: page discovery that cannot read the exclusions stops the files as well', async () => {
      await world(async w => {
        file(w, 'ordinary');
        const real = w.engine.getConfig.bind(w.engine);
        let reads = 0;
        const spy = spyOn(w.engine, 'getConfig').mockImplementation(async k => { if (k === EXCLUDE_PATTERNS_KEY && ++reads > 1) throw new Error('connection lost'); return real(k); });
        try { await atoms(w); } finally { spy.mockRestore(); }
        expect(reads).toBeGreaterThan(1);
        expect(w.sent).toEqual([]);
      });
    }, 180_000);

    test('the batch route tests each item again before it is counted and uploaded', async () => {
      for (const change of [
        (w: World) => w.engine.setConfig(EXCLUDE_PATTERNS_KEY, '["medical","therapy","acmeword"]'),
        async (w: World) => { failing(w.engine, EXCLUDE_PATTERNS_KEY); },
      ]) await world(async w => {
        await w.engine.setConfig(EXTRACT_ATOMS_ROUTE_KEY, 'batch');
        await w.engine.setConfig('models.dream.extract_atoms', MODEL);
        file(w, 'acmeword', w.meetings);
        await page(w, 'acmeword');
        await setSourceGrant(w.engine, 'default', (await sourceIncarnation(w.engine, 'default'))!, 1);
        class Late extends FakeBatches { counted: unknown[] = []; override async countTokens(...args: unknown[]): Promise<number> { this.counted.push(args); return 50; } }
        const fake = new Late();
        const real = BatchLane.prototype.submit;
        let captured = 0;
        const spy = spyOn(BatchLane.prototype, 'submit').mockImplementation(async function (this: BatchLane, ...args) { await change(w); const report = await real.apply(this, args); captured = report.captured; return report; });
        try { await atoms(w, { _batchDeps: { transport: () => fake } }); } finally { spy.mockRestore(); }
        expect(captured).toBe(2);
        expect(fake.created).toEqual([]);
        expect(fake.counted).toEqual([]);
        expect(w.sent).toEqual([]);
      });
    }, 180_000);

    test('an excluded page that changes while it is read is not remembered as allowed', async () => {
      await world(async w => {
        const before = await page(w, 'medical');
        const real = w.engine.executeRaw as (...a: unknown[]) => Promise<any>;
        const swap = (body: string, revision: string) => w.engine.transaction(async tx => {
          await tx.executeRaw(`SELECT set_config('gbrain.write_sources','["default"]',true)`);
          await tx.executeRaw('UPDATE pages SET compiled_truth=$2, knowledge_revision=$3::uuid WHERE id=$1', [before.id, body, revision]);
        });
        const [{ revision }] = await w.engine.executeRaw<{ revision: string }>('SELECT knowledge_revision::text AS revision FROM pages WHERE id=$1', [before.id]) as [{ revision: string }];
        let swapped = false; // `this` stays the caller's: a transaction inherits the spy and must keep its own connection.
        const spy = spyOn(w.engine, 'executeRaw').mockImplementation(async function (this: unknown, sql: string, ...rest: unknown[]) {
          if (!swapped && /compiled_truth/.test(sql) && sql.includes('p.id = ANY($1::int[])')) { swapped = true; await swap(text('clean'), crypto.randomUUID()); }
          return real.call(this, sql, ...rest);
        } as never);
        try { await countExtractAtomsBacklog(w.engine, 'default'); } finally { spy.mockRestore(); }
        expect((await w.engine.getPage('conversations/medical', { sourceId: 'default' }))!.compiled_truth).toContain('Made-up clean');
        await swap(before.compiled_truth, revision);
        expect(await countExtractAtomsBacklog(w.engine, 'default')).toBe(0);
      });
    }, 180_000);

    test("a synthesis prompt's link list never quotes an excluded conversation", async () => {
      await plainWorld(async w => {
        await page(w, 'medical', 'conversation', 'conversations/alice-example');
        await plainPage(w, 'conversations/therapy-alice-example');
        await page(w, 'ordinary', 'person', 'people/alice-example');
        const list = async () => buildLinkManifest(w.engine, await buildManifestContext(w.engine, 'default'),
          { entities: ['Alice Example', 'therapy alice example'], segments: [{ quote: 'x', note: 'planning a visit' }] }, 'talk', { outputRoot: 'wiki', sourceId: 'default' });
        const { block, slugs } = await list();
        expect(slugs).toEqual(['people/alice-example']);
        expect(block).not.toMatch(/medical|therapy/);
        await w.engine.executeRaw("INSERT INTO sources (id, name) VALUES ('other-source', 'other-source')");
        await w.engine.putPage('people/alice-example', { type: 'conversation', title: 'A medical talk', compiled_truth: text('medical') }, { sourceId: 'other-source' });
        expect((await list()).slugs).toEqual(['people/alice-example']); // another source's page with the same slug says nothing about this one
        const restore = failing(w.engine, EXCLUDE_PATTERNS_KEY);
        try { expect((await list()).block).toBe(''); } finally { restore.mockRestore(); }
      });
    }, 180_000);

    test("a synthesis child's tools never return an excluded conversation", async () => {
      await world(async w => {
        await page(w, 'medical', 'conversation', 'conversations/visit-a');
        await plainPage(w, 'conversations/therapy-visit');
        await page(w, 'ordinary', 'conversation', 'conversations/visit-b');
        await page(w, 'linking', 'note', 'notes/visit');
        await operationsByName.add_link!.handler(w.ctx, { from: 'notes/visit', to: 'conversations/visit-a', link_type: 'mentions', context: 'the medical visit' });
        await operationsByName.add_link!.handler(w.ctx, { from: 'notes/visit', to: 'conversations/visit-b', link_type: 'mentions', context: 'the other visit' });
        const calls: Array<[string, Record<string, unknown>]> = [
          ['brain_get_page', { slug: 'conversations/visit-a', include_content: true }], ['brain_get_page', { slug: 'conversations/therapy-visit' }],
          ['brain_get_page', { slug: 'conversations/visit-b', include_content: true }], ['brain_get_page', { slug: 'notes/visit', include_content: true }],
          ['brain_search', { query: 'planning a visit' }], ['brain_query', { query: 'planning a visit' }], ['brain_list_pages', { type: 'conversation' }],
          ['brain_resolve_slugs', { partial: 'visit' }], ['brain_get_backlinks', { slug: 'conversations/visit-a' }], ['brain_traverse_graph', { slug: 'notes/visit' }],
          ['brain_get_recent_salience', {}], ['brain_get_ingest_log', {}], ['brain_find_anomalies', {}],
        ];
        const outputs = async (hideExcludedConversations: boolean) => {
          const tools = buildBrainTools({ subagentId: 1, engine: w.engine, config: { engine: w.engine.kind } as never, sourceId: 'default', hideExcludedConversations });
          const out: string[] = [];
          for (const [name, input] of calls) {
            const tool = tools.find(t => t.name === name)!;
            out.push(await tool.execute(input, { engine: w.engine, jobId: 1, remote: true } as never).then(r => JSON.stringify(r) ?? '', (e: Error) => `refused: ${e.message}`));
          }
          return out;
        };
        const NOTE = calls.findIndex(([, input]) => input.slug === 'notes/visit' && input.include_content); // its own text may name the page; a note isn't a conversation
        const leaks = (list: string[]) => list.filter((o, i) => (i === NOTE ? /Made-up medical/ : /Made-up medical|medical visit|visit-a|therapy-visit/).test(o)).length;
        expect(leaks(await outputs(false))).toBeGreaterThan(5);
        const hidden = await outputs(true);
        expect(leaks(hidden)).toBe(0);
        expect(hidden[0]).toStartWith('refused:');
        expect(hidden[1]).toStartWith('refused:');
        for (const i of [2, 3, 4, 6]) expect(hidden[i]).toContain('visit');
        expect(hidden[2]).toContain('Made-up ordinary');
        const restore = failing(w.engine, EXCLUDE_PATTERNS_KEY);
        try { for (const o of await outputs(true)) expect(o).toStartWith('refused:'); } finally { restore.mockRestore(); }
        await w.engine.unsetConfig(EXCLUDE_PATTERNS_KEY);
        expect(leaks(await outputs(true))).toBe(leaks(await outputs(false)));
      });
    }, 180_000);

    test('a queued synthesis child is refused before any call when the exclusions changed since it was queued', async () => {
      await world(async w => {
        await w.engine.setConfig('agent.use_gateway_loop', 'true');
        await w.engine.setConfig('models.dream.synthesize', MODEL);
        await w.engine.setConfig('models.dream.triage', MODEL);
        file(w, 'acmeword');
        const words: string[] = [];
        __setChatTransportForTests(async (o: ChatOpts) => {
          const triage = String(o.system ?? '').startsWith('You triage');
          words.push(triage ? 'triage' : 'child');
          if (triage) await w.engine.setConfig(EXCLUDE_PATTERNS_KEY, '["medical","therapy","acmeword"]');
          return reply('{"score":0.9,"content_type":"reflection","segments":[],"entities":[],"reasons":["x"]}');
        });
        const result = await runPhaseSynthesize(w.engine, { brainDir: w.root, dryRun: false, sourceId: 'default' });
        expect(words).toEqual(['triage']);
        const [job] = await w.engine.executeRaw<{ data: string | SubagentHandlerData; error_text: string | null }>("SELECT data, error_text FROM minion_jobs WHERE name='subagent' ORDER BY id DESC LIMIT 1");
        expect(job?.error_text).toContain('conversation_exclusions_changed');
        expect(result.status).not.toBe('ok');

        const data = typeof job!.data === 'string' ? JSON.parse(job!.data) as SubagentHandlerData : job!.data;
        const child = async (change: Partial<SubagentHandlerData>) => {
          words.length = 0;
          const [row] = await w.engine.executeRaw<{ id: number }>(`INSERT INTO minion_jobs (submission_authority, name, status, data, queue, priority, created_at)
            VALUES ('{"version":1,"kind":"application"}'::jsonb, 'subagent', 'active', '{}'::jsonb, 'default', 0, now()) RETURNING id`);
          const full = JSON.parse(JSON.stringify({ ...data, ...change })) as SubagentHandlerData;
          const ctx = { id: row!.id, name: 'subagent', data: full, attempts_made: 1, signal: new AbortController().signal, deadlineAtMs: null, shutdownSignal: new AbortController().signal,
            updateProgress: async () => {}, updateTokens: async () => {}, log: async () => {}, isActive: async () => true, readInbox: async () => [] } as unknown as MinionJobContext;
          return makeSubagentHandler({ engine: w.engine, config: { engine: w.engine.kind } as never })(ctx).then(() => 'ran', (e: Error) => e.message);
        };
        const old = { exclusion_rules: undefined, dream_output: undefined, corpus_source: undefined };
        for (const prompt of ['the second part', 'other text']) expect(await child({ ...old, oneshot_slug_suffix: 'abc123', prompt })).toContain('conversation_exclusions_changed'); // queued by an older build
        const restore = failing(w.engine, EXCLUDE_PATTERNS_KEY);
        try { expect(await child({ ...old, oneshot_slug_suffix: 'abc123', prompt: 'other text' })).toContain('could not be read'); } finally { restore.mockRestore(); }
        expect(words).toEqual([]);
        await child({ exclusion_rules: exclusionRulesId(await loadConversationExclusions(w.engine)) });
        expect(words[0]).toBe('child');

        await w.engine.setConfig(EXCLUDE_PATTERNS_KEY, OWN);
        words.length = 0;
        await runPhaseSynthesize(w.engine, { brainDir: w.root, dryRun: false, sourceId: 'default' });
        expect(words).toContain('child'); // allowed again: the refused conversation is queued again

        await w.engine.unsetConfig(EXCLUDE_PATTERNS_KEY);
        await child({ ...old, oneshot_slug_suffix: 'abc123', prompt: 'other text' });
        expect(words[0]).toBe('child'); // without an own list a job an older build queued still runs
      });
    }, 180_000);

    test('a running synthesis child sends nothing more once the exclusions change or cannot be read, on every route', async () => {
      await world(async w => {
        await w.engine.setConfig('models.dream.synthesize', MODEL);
        await w.engine.setConfig('models.dream.triage', MODEL);
        await page(w, 'acmeword', 'conversation', 'conversations/visit-a');
        const toolUse = { type: 'tool_use', id: 'call-1', name: 'brain_get_page', input: { slug: 'conversations/visit-a', include_content: true } };
        const classified: number[] = [];
        let calls = 0;
        registerGuardrailProvider({ id: 'made-up', classify: async () => { classified.push(calls); return { action: 'pass' }; } } as never);
        for (const route of ['gateway', 'direct', 'oneshot'] as const) {
          for (const change of ['added', 'unreadable', 'none'] as const) {
            await w.engine.setConfig('agent.use_gateway_loop', route === 'direct' ? 'false' : 'true');
            await w.engine.setConfig(EXCLUDE_PATTERNS_KEY, OWN);
            let broken: ReturnType<typeof failing> | undefined;
            calls = 0;
            classified.length = 0;
            const afterFirst = async () => {
              if (++calls > 1) return false;
              if (change === 'added') await w.engine.setConfig(EXCLUDE_PATTERNS_KEY, '["medical","therapy","acmeword"]');
              if (change === 'unreadable') broken = failing(w.engine, EXCLUDE_PATTERNS_KEY);
              return true;
            };
            // The provider SDK is replaced, not the gateway's chat(): the check has to hold on the path a real call takes.
            __setChatTransportForTests(null);
            __setGenerateTextTransportForTests((async () => {
              const first = await afterFirst();
              const content = first && route === 'gateway' ? [{ type: 'tool-call', toolCallId: toolUse.id, toolName: toolUse.name, input: toolUse.input }] : [{ type: 'text', text: first ? 'no usable answer' : 'done' }];
              return { content, finishReason: first && route === 'gateway' ? 'tool-calls' : 'stop', usage: { inputTokens: 10, outputTokens: 10 } };
            }) as never);
            const client = { create: async () => {
              const first = await afterFirst();
              return { id: 'm', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', content: first ? [toolUse] : [{ type: 'text', text: 'done' }],
                stop_reason: first ? 'tool_use' : 'end_turn', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 10 } };
            } };
            const [row] = await w.engine.executeRaw<{ id: number }>(`INSERT INTO minion_jobs (submission_authority, name, status, data, queue, priority, created_at)
              VALUES ('{"version":1,"kind":"application"}'::jsonb, 'subagent', 'active', '{}'::jsonb, 'default', 0, now()) RETURNING id`);
            const data = { prompt: 'Read the page.', model: MODEL, source_id: 'default', oneshot_slug_suffix: 'abc123', allowed_slug_prefixes: ['wiki/*'], ...(route === 'oneshot' ? { mode: 'oneshot' } : {}),
              exclusion_rules: exclusionRulesId(await loadConversationExclusions(w.engine)) } as unknown as SubagentHandlerData;
            const ctx = { id: row!.id, name: 'subagent', data, attempts_made: 1, signal: new AbortController().signal, deadlineAtMs: null, shutdownSignal: new AbortController().signal,
              updateProgress: async () => {}, updateTokens: async () => {}, log: async () => {}, isActive: async () => true, readInbox: async () => [] } as unknown as MinionJobContext;
            const outcome = await makeSubagentHandler({ engine: w.engine, client: client as never, config: { engine: w.engine.kind } as never })(ctx).then(() => 'ran', (e: Error) => e.message);
            broken?.mockRestore();
            __setGenerateTextTransportForTests(null);
            expect([route, change, change === 'none' ? calls > 1 : calls]).toEqual([route, change, change === 'none' ? true : 1]);
            if (route !== 'direct') expect(classified.some(n => n > 0)).toBe(change === 'none'); // a content classifier the owner added gets nothing more either
            if (change !== 'none') expect(outcome).toContain(change === 'added' ? 'conversation_exclusions_changed' : 'could not be read');
          }
        }
        unregisterGuardrailProvider('made-up');
      });
    }, 180_000);

    test('a pattern with ^ or $ is tested on each text by itself, in every step', async () => {
      await world(async w => {
        await w.engine.setConfig(EXCLUDE_PATTERNS_KEY, '["medical","therapy","^private:","canary$"]');
        const put = async (slug: string, body: string, timeline = '') => { await operationsByName.put_page!.handler(w.ctx, { slug, content: `---\ntype: conversation\ntitle: A talk\ndate: 2026-12-01\n---\n${body}${timeline}` });
          return (await w.engine.getPage(slug, { sourceId: 'default' }))!; };
        const pages = [await put('conversations/start', `private: ${text('hidden')}`), await put('endvisit', `${text('hidden')}canary`, '\n\n<!-- timeline -->\n\n- **2026-12-01** | Someone called\n')];
        writeFileSync(join(w.meetings, '2026-12-01-a.txt'), `private: ${text('hidden')}`);
        await atoms(w);
        await atoms(w, { _transcripts: [], _pages: pages.map(p => ({ slug: p.slug, content: p.compiled_truth, contentHash: p.content_hash! })) });
        await runPhaseSynthesize(w.engine, { brainDir: w.root, dryRun: false, sourceId: 'default' });
        expect(w.sent).toEqual([]);
        const { block } = await buildLinkManifest(w.engine, await buildManifestContext(w.engine, 'default'), { entities: ['endvisit', 'start'], segments: [] }, 'talk', { outputRoot: 'wiki', sourceId: 'default' });
        expect(block).toBe('');
        const get = buildBrainTools({ subagentId: 1, engine: w.engine, config: { engine: w.engine.kind } as never, sourceId: 'default', hideExcludedConversations: true }).find(t => t.name === 'brain_get_page')!;
        for (const { slug } of pages) await expect(get.execute({ slug, include_content: true }, { engine: w.engine, jobId: 1, remote: true } as never)).rejects.toThrow('No page is available');
      });
    }, 180_000);

    test("a word only in a page's timeline keeps the whole page from synthesis and retriage", async () => {
      await world(async w => {
        await operationsByName.put_page!.handler(w.ctx, { slug: 'conversations/weekly', content: `---\ntype: conversation\ntitle: A talk\ndate: 2026-12-01\n---\n${text('weekly')}\n\n<!-- timeline -->\n\n- **2026-12-01** | A therapy appointment\n` });
        const stored = (await w.engine.getPage('conversations/weekly', { sourceId: 'default' }))!;
        expect(stored.compiled_truth).not.toContain('therapy');
        expect(stored.timeline).toContain('therapy');
        await page(w, 'ordinary');
        const log = spyOn(console, 'log').mockImplementation(() => {});
        try { await runDreamRetriage(w.engine, ['--yes', '--json', '--force']); } finally { log.mockRestore(); process.exitCode = 0; }
        await runPhaseSynthesize(w.engine, { brainDir: w.root, dryRun: false, sourceId: 'default' });
        expect([...new Set(w.sent)]).toEqual(['ordinary']);
      });
    }, 180_000);

    test("a page that is cleaned, renamed or purged while a synthesis child's tool runs is left out", async () => {
      await world(async w => {
        const get = buildBrainTools({ subagentId: 1, engine: w.engine, config: { engine: w.engine.kind } as never, sourceId: 'default', hideExcludedConversations: true }).find(t => t.name === 'brain_get_page')!;
        const call = (slug: string) => get.execute({ slug, include_content: true }, { engine: w.engine, jobId: 1, remote: true } as never).then(r => JSON.stringify(r), (e: Error) => `refused: ${e.message}`);
        const write = (sql: string, slug: string) => w.engine.transaction(async tx => {
          await tx.executeRaw(`SELECT set_config('gbrain.write_sources','["default"]',true)`);
          await tx.executeRaw(sql, [slug]);
        });
        const changes: Array<[string, (slug: string) => Promise<unknown>]> = [['visit-cleaned', slug => page(w, 'cleaned', 'conversation', slug)],
          ['visit-renamed', slug => write("UPDATE pages SET slug = 'moved' WHERE slug = $1", slug)], ['visit-purged', slug => write('DELETE FROM pages WHERE slug = $1', slug)]];
        for (const [slug, change] of changes) {
          await page(w, 'medical', 'conversation', slug);
          const handler = operationsByName.get_page!.handler;
          let ran = 0;
          const spy = spyOn(operationsByName.get_page!, 'handler').mockImplementation(async (ctx, params) => { const out = await handler(ctx, params); expect(JSON.stringify(out)).toContain('Made-up medical'); await change(slug); ran++; return out; });
          try { expect(await call(slug)).toStartWith('refused: No page is available'); } finally { spy.mockRestore(); }
          expect(ran).toBe(1);
        }
        await page(w, 'unchanged', 'conversation', 'visit-unchanged');
        expect(await call('visit-unchanged')).toContain('Made-up unchanged');
      });
    }, 180_000);

    test("a page that changes after it was picked for a prompt's link list is tested again", async () => {
      await world(async w => {
        await page(w, 'ordinary', 'conversation', 'conversations/alice-example');
        const real = w.engine.getPage.bind(w.engine);
        const spy = spyOn(w.engine, 'getPage').mockImplementation(async (slug, opts) => { spy.mockRestore(); await page(w, 'medical', 'conversation', 'conversations/alice-example'); return real(slug, opts); });
        const list = await buildLinkManifest(w.engine, await buildManifestContext(w.engine, 'default'), { entities: ['Alice Example'], segments: [] }, 'talk', { outputRoot: 'wiki', sourceId: 'default' });
        spy.mockRestore();
        expect(list.block).not.toMatch(/medical/);
        expect(list.slugs).toEqual([]);
      });
    }, 180_000);

    test('a page deleted, cleaned or retyped after it was captured is tested by what would be sent', async () => {
      await world(async w => {
        const [first, gone] = [await page(w, 'first'), await page(w, 'acmeword')];
        const input = [first, gone].map(p => ({ slug: p.slug, content: p.compiled_truth, contentHash: p.content_hash! }));
        await atoms(w, { _transcripts: [], _pages: input, dryRun: true, _chat: async (o: ChatOpts) => { w.sent.push(wordIn(o)); await w.engine.setConfig(EXCLUDE_PATTERNS_KEY, '["medical","therapy","acmeword"]'); await w.engine.softDeletePage(gone.slug, { sourceId: 'default' }); return reply('{"atoms":[]}'); } });
        expect(w.sent).toEqual(['first']);
        expect(await atomSendDecision(w.engine, { kind: 'page', ...input[1]! }, null)).toBe('excluded'); // a brain without a writer sends what it captured
      });
      for (const change of [(w: World) => page(w, 'cleaned', 'conversation', 'conversations/acmeword'), (w: World) => page(w, 'acmeword', 'note', 'conversations/acmeword')]) await world(async w => {
        await w.engine.setConfig(EXTRACT_ATOMS_ROUTE_KEY, 'batch');
        await w.engine.setConfig('models.dream.extract_atoms', MODEL);
        await page(w, 'acmeword');
        const fake = new FakeBatches(), real = BatchLane.prototype.submit;
        let captured = 0;
        const spy = spyOn(BatchLane.prototype, 'submit').mockImplementation(async function (this: BatchLane, ...args) { await change(w); await w.engine.setConfig(EXCLUDE_PATTERNS_KEY, '["medical","therapy","acmeword"]'); const report = await real.apply(this, args); captured = report.captured; return report; });
        try { await atoms(w, { _batchDeps: { transport: () => fake } }); } finally { spy.mockRestore(); }
        expect(captured).toBe(1);
        expect(fake.created).toEqual([]);
      });
    }, 180_000);

    test('a page deleted or retyped during a run is not sent, wherever its word was', async () => {
      const put = (w: World, n: string, type: string, title: string, body: string, events: string) => w.engine.getPage(`conversations/${n}`, { sourceId: 'default' }).then(old => operationsByName.put_page!.handler(w.ctx, { slug: `conversations/${n}`,
        ...(old ? { expected_revision: old.knowledge_revision } : {}), content: `---\ntype: ${type}\ntitle: ${title}\ndate: 2026-12-01\n---\n${body}${events ? `\n\n<!-- timeline -->\n\n- **2026-12-01** | ${events}\n` : ''}` }));
      const gone = (w: World, n: string) => w.engine.softDeletePage(`conversations/${n}`, { sourceId: 'default' });
      const cases: Array<[string, string, string, (w: World, n: string) => Promise<unknown>]> = [['Acmeword consult', text('one'), '', gone], ['A talk', text('one'), 'Discussed acmeword', gone],
        ['A talk', text('acmeword'), '', (w, n) => put(w, n, 'note', 'A talk', text('clean'), '')],
        ['A talk', text('acmeword'), '', (w, n) => w.engine.executeRaw("UPDATE pages SET type='note' WHERE slug=$1", [`conversations/${n}`])]]; // a retype leaves the content hash as it was
      for (const [title, body, events, change] of cases) await plainWorld(async w => {
        for (const n of ['a', 'b']) await put(w, n, 'conversation', title, `${body}\nPart ${n}.`, events);
        let calls = 0;
        await atoms(w, { dryRun: true, _chat: async () => { calls++; await w.engine.setConfig(EXCLUDE_PATTERNS_KEY, '["medical","therapy","acmeword"]'); for (const n of ['a', 'b']) await change(w, n); return reply('{"atoms":[]}'); } });
        expect(calls).toBe(1);
      });
    }, 180_000);

    test("a folder's name counts for a file given by hand and on a retry too", async () => {
      await world(async w => {
        mkdirSync(join(w.meetings, 'therapy'));
        const filePath = join(w.meetings, 'therapy', '2026-12-03-weekly.txt');
        writeFileSync(filePath, plain);
        await runPhaseSynthesize(w.engine, { brainDir: w.root, dryRun: false, sourceId: 'default', inputFile: filePath });
        expect(w.sent).toEqual([]);
        await w.engine.setConfig(EXCLUDE_PATTERNS_KEY, '["medical"]');
        await atoms(w, { _pages: [], _transcripts: [{ filePath, content: plain, contentHash: sha256(plain) }], _chat: async () => reply('not valid output') });
        await disposePersistenceConsumer(w.engine);
        await w.engine.setConfig(EXCLUDE_PATTERNS_KEY, OWN);
        const [row] = await w.engine.executeRaw<{ id: string }>("SELECT completed_keys->0->>'requestId' AS id FROM op_checkpoints WHERE op='managed-atoms' AND completed_keys->0->>'failure' IS NOT NULL");
        await expect(retryManagedAtomBatch(w.engine, 'default', row!.id, 'job:folder')).rejects.toThrow('matches an exclusion');
        expect(w.sent).toEqual([]);
      });
    }, 180_000);

    test('the run and doctor say how many pages were left out, by type, without naming the words', async () => {
      await world(async w => {
        await w.engine.setConfig(EXCLUDE_PATTERNS_KEY, '["medical","therapy","secretname"]');
        for (const [word, type] of [['medical', 'meeting'], ['therapy', 'meeting'], ['medical', 'email'], ['secretname', 'conversation'], ['medical', 'note'], ['ordinary', 'meeting']] as const) await page(w, word, type);
        const left = { total: 4, by_type: { conversation: 1, email: 1, meeting: 2 } };
        const ran = await atoms(w);
        expect(ran.details?.excluded_conversations).toMatchObject(left);
        expect(ran.summary).toContain('dream.synthesize.exclude_patterns');
        const check = await computeExtractAtomsBacklogCheck(w.engine);
        expect(check.details?.excluded_conversations).toMatchObject(left);
        expect(check.message).toContain('meeting 2');
        expect(JSON.stringify([ran.summary, ran.details, check])).not.toContain('secretname');
        await w.engine.setConfig(EXCLUDE_PATTERNS_KEY, '[]');
        w.sent.length = 0;
        await atoms(w);
        expect(w.sent.sort()).toEqual(['medical', 'medical', 'secretname', 'therapy']);
      });
    }, 180_000);

    test('synthesis triage and retriage stop when the exclusions change during the pass', async () => {
      await world(async w => {
        for (const word of ['first', 'acmeword', 'third']) file(w, word);
        await w.engine.setConfig('dream.triage.concurrency', '1');
        const run = async (step: () => Promise<unknown>) => {
          const sent: string[] = [];
          __setChatTransportForTests(async (o: ChatOpts) => { sent.push(wordIn(o)); await w.engine.setConfig(EXCLUDE_PATTERNS_KEY, '["medical","therapy","acmeword","first","third"]'); return reply('{"score":0.01,"content_type":"other","segments":[],"entities":[],"reasons":["x"]}'); });
          await step().catch(() => {});
          await w.engine.setConfig(EXCLUDE_PATTERNS_KEY, OWN);
          return sent.length;
        };
        expect(await run(() => runPhaseSynthesize(w.engine, { brainDir: w.root, dryRun: false, sourceId: 'default' }))).toBe(1);
        const log = spyOn(console, 'log').mockImplementation(() => {});
        try { expect(await run(() => runDreamRetriage(w.engine, ['--yes', '--json', '--force']))).toBe(1); } finally { log.mockRestore(); process.exitCode = 0; }
      });
    }, 180_000);
  });
}

describe('#13603 which words are excluded', () => {
  const load = (settings: Record<string, string>) => loadConversationExclusions({ getConfig: async key => settings[key] ?? null } as BrainEngine);

  test("only the owner's own list counts: without one, or with an empty one, nothing is excluded", async () => {
    expect(await load({})).toEqual([]);
    expect(await load({ [EXCLUDE_PATTERNS_KEY]: '[]' })).toEqual([]);
    expect(await load({ [EXCLUDE_PATTERNS_KEY]: '["acmeword","medical","acmeword"]' })).toEqual(['acmeword', 'medical']);
    expect(await load({ [EXCLUDE_PATTERNS_KEY]: 'acmeword, other-word' })).toEqual(['acmeword', 'other-word']);
  });

  test('without a list no page is held back: not one stored in segments, nor one that changed since it was read', async () => {
    const stored = { id: 7, slug: 'conversations/a', type: 'conversation', title: 'A talk', compiled_truth: null, timeline: null, body_storage: 'segmented', frontmatter: {}, knowledge_revision: 'new' } as unknown as Page;
    const item = { kind: 'page', slug: stored.slug, content: 'read before', contentHash: 'x', identity: { pageId: 7, revision: 'old' } } as const;
    const decide = (value: string | null) => atomSendDecision({ getConfig: async () => value } as unknown as BrainEngine, item, stored);
    expect(isExcludedPage(stored, [])).toBe(false);
    expect(isExcludedPage(stored, ['acmeword'])).toBe(true);
    expect(await decide(null)).toBe('send');
    expect(await decide('["acmeword"]')).toBe('excluded');
  });

  test('synthesis keeps its two default words when no list is set, and an own list replaces them', async () => {
    const synthesis = (value: string | null) => loadSynthesisExclusions({ getConfig: async () => value } as unknown as BrainEngine);
    expect(await synthesis(null)).toEqual(['medical', 'therapy']);
    expect(await synthesis('["acmeword"]')).toEqual(['acmeword']);
    expect(await synthesis('[]')).toEqual([]);
    expect(exclusionRulesId(await synthesis('["medical","therapy"]'))).not.toBe(exclusionRulesId(await synthesis(null))); // an own list covers more than the defaults
    await expect(synthesis('two words, acmeword')).rejects.toThrow('is not a list of patterns');
  });

  test('a word that ends in a hyphen matches before a space, a stop and the end', () => {
    for (const body of ['visit dr- today', 'visit dr-.', 'visit dr-', 'visit dr-smith']) expect(isExcludedConversation([body], ['dr-'])).toBe(true);
    expect(isExcludedConversation(['visit adr- today'], ['dr-'])).toBe(false);
  });
});
