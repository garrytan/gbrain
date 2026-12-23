/**
 * #13533: a fact or take taken from a page marked `embed_skip` is never sent to the embedding provider.
 *
 * 1. Protects: extract_facts, the fact backfill, the takes pass, `gbrain embed --stale`, remember, turn extraction and the
 *    code and image imports send no text of a marked page: also when the marker came after the claims were saved, comes
 *    between two provider requests, or the claim is filed elsewhere and only records the marked page as its origin. Claims
 *    from other pages are still sent, an edited fact on a marked page still replaces the old one, and an engine that can't
 *    tell whether a claim is from a marked page sends none.
 * 2. Fails when: a recording stand-in for the provider receives such a claim, or a run never ends.
 * 3. PGLite and, with DATABASE_URL, Postgres. Synthetic data only.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { runEmbedCore } from '../src/commands/embed.ts';
import { __setChatTransportForTests, __setEmbedTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { pinDepth, publishChronicleGeneration } from '../src/core/chronicle/publish.ts';
import { runPhaseExtractAtoms } from '../src/core/cycle/extract-atoms.ts';
import { runPhaseSynthesizeConcepts } from '../src/core/cycle/synthesize-concepts.ts';
import { __testing as patternsTesting } from '../src/core/cycle/patterns.ts';
import { runPhaseSynthesize } from '../src/core/cycle/synthesize.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import { embedStaleFacts } from '../src/core/embed-facts.ts';
import { planStaleImageWork } from '../src/core/embed-stale-images.ts';
import { embedStaleTakes } from '../src/core/embed-takes.ts';
import { extractFactsFromTurnWithOutcome } from '../src/core/facts/extract.ts';
import { prepareFactEmbedding } from '../src/core/facts/single-prepare.ts';
import { writeSingleFact } from '../src/core/facts/write-single.ts';
import { importCodeFile, importFromContent, importFromFile, importImageFile } from '../src/core/import-file.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const DIMS = 1536;
const MODEL = 'openai:text-embedding-3-large';
const sent: string[] = [];
let afterRequest: (() => Promise<void>) | undefined;
beforeAll(() => {
  configureGateway({ embedding_model: MODEL, embedding_dimensions: DIMS, embedding_multimodal_model: 'voyage:voyage-multimodal-3',
    env: { OPENAI_API_KEY: 'fixture-key', ANTHROPIC_API_KEY: 'fixture-key', VOYAGE_API_KEY: 'fixture-key' } });
  __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
    sent.push(...values);
    await afterRequest?.();
    return { embeddings: values.map(() => new Array<number>(DIMS).fill(0.001)), usage: { tokens: 0 } };
  }) as never);
});
afterEach(() => { afterRequest = undefined; __setChatTransportForTests(null); });
afterAll(() => { __setEmbedTransportForTests(null); resetGateway(); });

const MARKED = 'people/alice-example';
const PLAIN = 'people/charlie-example';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

const factsPage = (claims: string[], marker = '', source = 'manual', context = '') => `---
type: person
title: Example
${marker}---

Plain words about an example person.

## Facts

<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
${claims.map((claim, i) => `| ${i + 1} | ${claim} | fact | 1.0 | world | high | 2026-01-01 |  | ${source} | ${context} |`).join('\n')}
<!--- gbrain:facts:end -->
`;
const load = (engine: BrainEngine, slug: string, content: string) => importFromContent(engine, slug, content, { noEmbed: true, preserveGateMarkers: true });
const mark = (engine: BrainEngine, slug: string) =>
  engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"embed_skip": true}'::jsonb WHERE slug = $1`, [slug]);
const pageId = async (engine: BrainEngine, slug: string) => (await engine.getPage(slug, { sourceId: 'default' }))!.id;
const extract = (engine: BrainEngine, slugs: string[], deferEmbedding = false) => runExtractFacts(engine, { slugs, deferEmbedding });
const backfill = (engine: BrainEngine, batchSize = 100) => embedStaleFacts(engine, { sourceId: 'default', yes: true, maxCostUsd: 1, batchSize });
const addTake = async (engine: BrainEngine, slug: string, row: number, claim: string) =>
  engine.addTakesBatch([{ page_id: await pageId(engine, slug), row_num: row, claim, kind: 'bet', holder: 'garry', weight: 0.5 }]);
const factId = async (engine: BrainEngine, fact: string) =>
  Number((await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact = $1', [fact]))[0]!.id);
const derivedFrom = (engine: BrainEngine, table: 'facts' | 'takes', id: number, page: number) => engine.executeRaw(
  `INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ($1, $2, 'pages', $3, 'default')`, [table, String(id), String(page)]);

async function claim(engine: BrainEngine, root: string, managed: boolean): Promise<void> {
  mkdirSync(root, { recursive: true });
  await engine.executeRaw(`UPDATE sources SET local_path = $1 WHERE id = 'default'`, [root]);
  await engine.setConfig('sync.write_through', 'true');
  await claimWorktree(engine, 'default', root);
  await engine.executeRaw('UPDATE persistence_brain SET enabled = $1 WHERE singleton = 1', [managed]);
}

async function world(databaseUrl: string | undefined, run: (engine: BrainEngine, dir: string) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-13533-claims-'));
  try {
    mkdirSync(join(home, '.gbrain'));
    await withEnv({ GBRAIN_HOME: home, ANTHROPIC_API_KEY: 'fixture-key', DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
      try {
        await engine.setConfig('embedding_model', MODEL);
        await engine.setConfig('embedding_dimensions', String(DIMS));
        sent.length = 0;
        await run(engine, home);
      } finally { await disposePersistenceConsumer(engine); await close(); }
    });
  } finally { rmSync(home, { recursive: true, force: true }); }
}

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  describe(`#13533 a claim from an embed_skip page is never sent to the embedding provider (${backend})`, () => {
    test('extract_facts saves the facts of a marked page and sends only those of other pages', async () => {
      await world(databaseUrl, async engine => {
        await load(engine, MARKED, factsPage(['Alice likes markedtea'], 'embed_skip: true\n'));
        await load(engine, PLAIN, factsPage(['Charlie likes plaintea']));
        const result = await extract(engine, [MARKED, PLAIN]);
        expect(result.factsInserted).toBe(2);
        expect(result.warnings).toEqual([]);
        expect(sent).toEqual(['Charlie likes plaintea']);
      });
    }, 120_000);

    test('claims saved before the marker came are left out of the backfill, the takes pass and embed --stale', async () => {
      await world(databaseUrl, async engine => {
        for (const [slug, word] of [[MARKED, 'marked'], [PLAIN, 'plain']] as const) {
          await load(engine, slug, factsPage([`A ${word}tea fact`]));
          await addTake(engine, slug, 1, `A ${word}bet take`);
        }
        await extract(engine, [MARKED, PLAIN], true);
        await mark(engine, MARKED);
        expect(sent).toEqual([]);
        expect(await backfill(engine)).toMatchObject({ embedded: 1, failures: 0, remaining: 0, stopped: 'complete' });
        expect(await embedStaleTakes(engine)).toMatchObject({ embedded: 1, failures: 0 });
        expect([...sent].sort()).toEqual(['A plainbet take', 'A plaintea fact']);
        await engine.executeRaw('UPDATE facts SET embedding = NULL');
        await engine.executeRaw('UPDATE takes SET embedding = NULL');
        sent.length = 0;
        await runEmbedCore(engine, { stale: true, takes: true });
        expect(sent.filter(text => text.includes('marked'))).toEqual([]);
        expect(sent).toContain('A plainbet take');
      });
    }, 120_000);

    test('a claim filed on another page is left out when it records the marked page as its origin', async () => {
      await world(databaseUrl, async engine => {
        await load(engine, MARKED, factsPage([]));
        await load(engine, 'notes/marked-derived', '---\ntype: note\ntitle: Derived\n---\n\nWords.\n');
        await load(engine, 'notes/new-name', '---\ntype: note\ntitle: New\n---\n\nWords.\n');
        await engine.executeRaw(`INSERT INTO slug_rename_history (source_id, old_slug, new_slug) VALUES ('default', 'notes/old-name', 'notes/new-name')`);
        await load(engine, 'notes/by-context', factsPage(['From markedcontext'], '', 'mcp:put_page', MARKED));
        await load(engine, 'notes/by-session', factsPage(['From markedsession']));
        await load(engine, 'notes/by-rename', factsPage(['From markedrename'], '', 'mcp:put_page', 'notes/old-name'));
        await load(engine, 'notes/by-edge', factsPage(['From markededge']));
        await load(engine, PLAIN, factsPage(['From plainorigin'], '', 'mcp:put_page', PLAIN));
        for (const slug of [MARKED, 'notes/marked-derived', 'notes/new-name']) await mark(engine, slug);
        await extract(engine, ['notes/by-context', 'notes/by-rename', PLAIN]);
        expect(sent).toEqual(['From plainorigin']);

        await extract(engine, ['notes/by-session', 'notes/by-edge'], true);
        await engine.executeRaw('UPDATE facts SET source_session = $1 WHERE id = $2', [`put_page:${MARKED}`, await factId(engine, 'From markedsession')]);
        const derived = await pageId(engine, 'notes/marked-derived');
        await derivedFrom(engine, 'facts', await factId(engine, 'From markededge'), derived);
        await engine.executeRaw('UPDATE facts SET embedding = NULL');
        await addTake(engine, PLAIN, 1, 'A markededge take');
        await addTake(engine, PLAIN, 2, 'A plain take');
        const [take] = await engine.executeRaw<{ id: number }>(`SELECT id FROM takes WHERE claim = 'A markededge take'`);
        await derivedFrom(engine, 'takes', Number(take!.id), derived);
        sent.length = 0;
        expect(await backfill(engine)).toMatchObject({ embedded: 1, stopped: 'complete' });
        await embedStaleTakes(engine);
        expect(sent).toEqual(['From plainorigin', 'A plain take']);
      });
    }, 120_000);

    test('a marker that arrives after the first provider request stops the rest of the page', async () => {
      await world(databaseUrl, async engine => {
        await load(engine, MARKED, factsPage(['Fact one', 'Fact two', 'Fact three']));
        for (const row of [1, 2, 3]) await addTake(engine, MARKED, row, `Take ${row}`);
        await extract(engine, [MARKED], true);
        afterRequest = () => mark(engine, MARKED).then(() => {});
        const facts = await backfill(engine, 1);
        expect(sent).toEqual(['Fact one']);
        expect(facts.attempted).toBe(1);
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter - 'embed_skip' WHERE slug = $1`, [MARKED]);
        sent.length = 0;
        expect(await embedStaleTakes(engine, { batchSize: 1 })).toMatchObject({ failures: 0 });
        expect(sent).toHaveLength(1);
      });
    }, 120_000);

    test('a marker that arrives while a batch waits for its turn takes only that page out of it', async () => {
      await world(databaseUrl, async engine => {
        await load(engine, MARKED, factsPage(['Alice likes markedtea']));
        await load(engine, PLAIN, factsPage(['Charlie likes plaintea']));
        await addTake(engine, MARKED, 1, 'A markedbet take');
        await addTake(engine, PLAIN, 1, 'A plainbet take');
        await extract(engine, [MARKED, PLAIN], true);
        /** Marks the page right after the `nth` read of the stale rows, so the read before the request decides. */
        const markAfter = (member: 'listStaleFactEmbeddingBatch' | 'listStaleTakes', nth: number) => {
          let reads = 0;
          return new Proxy(engine, { get(target, prop) {
            const value = Reflect.get(target, prop, target) as unknown;
            if (typeof value !== 'function') return value;
            if (prop !== member) return value.bind(target);
            return async (...args: unknown[]) => {
              const rows = await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
              if (++reads === nth) await mark(engine, MARKED);
              return rows;
            };
          } });
        };
        expect(await backfill(markAfter('listStaleFactEmbeddingBatch', 1))).toMatchObject({ attempted: 1, embedded: 1, failures: 0 });
        expect(sent).toEqual(['Charlie likes plaintea']);
        for (const read of [1, 2]) {
          await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter - 'embed_skip' WHERE slug = $1`, [MARKED]);
          await engine.executeRaw('UPDATE takes SET embedding = NULL');
          sent.length = 0;
          expect(await embedStaleTakes(markAfter('listStaleTakes', read))).toMatchObject({ embedded: 1, failures: 0 });
          expect(sent).toEqual(['A plainbet take']);
        }
      });
    }, 120_000);

    test('an engine that does not say where a claim is from sends none, and the run ends', async () => {
      await world(databaseUrl, async engine => {
        await load(engine, PLAIN, factsPage(['Fact one', 'Fact two', 'Fact three']));
        await addTake(engine, PLAIN, 1, 'Take one');
        await extract(engine, [PLAIN], true);
        const silent = new Proxy(engine, { get(target, prop) {
          const value = Reflect.get(target, prop, target) as unknown;
          if (typeof value !== 'function') return value;
          if (prop !== 'listStaleFactEmbeddingBatch' && prop !== 'listStaleTakes') return value.bind(target);
          return async (...args: unknown[]) => (await (value as (...a: unknown[]) => Promise<Array<Record<string, unknown>>>).apply(target, args))
            .map(({ embed_skip: _left, ...row }) => row);
        } });
        expect(await backfill(silent, 1)).toMatchObject({ attempted: 0, embedded: 0, failures: 0 });
        expect(await embedStaleTakes(silent)).toMatchObject({ embedded: 0, failures: 0 });
        expect(sent).toEqual([]);
      });
    }, 120_000);

    test('an edited fact on a marked page replaces the old one, whose vector was made before the marker', async () => {
      await world(databaseUrl, async engine => {
        await load(engine, MARKED, factsPage(['Alice likes tea']));
        await extract(engine, [MARKED]);
        expect(sent).toEqual(['Alice likes tea']);
        await load(engine, MARKED, factsPage(['Alice likes coffee'], 'embed_skip: true\n'));
        const result = await extract(engine, [MARKED]);
        expect(result.warnings).toEqual([]);
        expect(sent).toEqual(['Alice likes tea']);
        expect((await engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE expired_at IS NULL')).map(row => row.fact)).toEqual(['Alice likes coffee']);
      });
    }, 120_000);

    test('remember and turn extraction send nothing for a marked page', async () => {
      await world(databaseUrl, async engine => {
        await load(engine, MARKED, '---\ntype: person\ntitle: Alice Example\nembed_skip: true\n---\n\nWords.\n');
        await load(engine, PLAIN, '---\ntype: person\ntitle: Charlie Example\n---\n\nWords.\n');
        const derivation = { trust: { tier: 'operator_curated' } as never, inputs: [{ table: 'pages' as const, id: await pageId(engine, MARKED), tier: 'operator_curated' as const }] };
        await writeSingleFact(engine, 'default', { fact: 'Alice owns a markedboat', provenance: 'fixture', entity: MARKED, remote: false });
        await writeSingleFact(engine, 'default', { fact: 'Charlie read the markedletter', provenance: 'fixture', entity: PLAIN, remote: false, derivation }).catch(() => {});
        await writeSingleFact(engine, 'default', { fact: 'Charlie owns a plainboat', provenance: 'fixture', entity: PLAIN, remote: false });
        const target = (slug: string) => ({ engine, page: { source_id: 'default', slug } });
        expect(await prepareFactEmbedding('A markednote', undefined, false, undefined, target(MARKED))).toEqual({ embedding: null, embedding_model: null, degraded: true });
        expect((await prepareFactEmbedding('A plainnote', undefined, false, undefined, target(PLAIN))).embedding).not.toBeNull();
        expect(sent).toEqual(['Charlie owns a plainboat', 'A plainnote']);

        sent.length = 0;
        __setChatTransportForTests(async () => ({ text: JSON.stringify({ facts: [{ fact: 'Example drinks oolong.', kind: 'preference', entity: PLAIN, confidence: 1, notability: 'high' }] }),
          blocks: [], stopReason: 'end', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'test:stub', providerId: 'test' }) as never);
        const turn = (slug: string) => extractFactsFromTurnWithOutcome({ turnText: 'Example drinks oolong. They said so in the planning chat.', source: 'test', engine, pages: [{ source_id: 'default', slug }] });
        const marked = await turn(MARKED);
        expect(marked.ok && marked.facts.map(fact => [fact.fact, fact.embedding ?? null])).toEqual([['Example drinks oolong.', null]]);
        expect(sent).toEqual([]);
        await turn(PLAIN);
        expect(sent).toEqual(['Example drinks oolong.']);
      });
    }, 120_000);

    test('a changed code or image file of a marked page is imported without sending it, and the page stays marked', async () => {
      await world(databaseUrl, async (engine, dir) => {
        let images = 0;
        const original = globalThis.fetch;
        globalThis.fetch = (async () => { images++; return new Response(JSON.stringify({ model: 'voyage-multimodal-3', data: [{ index: 0, embedding: new Array<number>(1024).fill(0.1) }] }), { headers: { 'Content-Type': 'application/json' } }); }) as unknown as typeof fetch;
        try {
          const { slug } = await importCodeFile(engine, 'src/plan.ts', 'export const first = 1;\n', { noEmbed: true });
          const file = join(dir, 'photo.png');
          writeFileSync(file, PNG);
          const image = await importImageFile(engine, file, 'photo.png', { noEmbed: true });
          for (const page of [slug, image.slug]) await mark(engine, page);
          expect((await importCodeFile(engine, 'src/plan.ts', 'export const markedsecond = 2;\n')).status).toBe('imported');
          writeFileSync(file, Buffer.concat([PNG, Buffer.from('changed')]));
          expect((await importImageFile(engine, file, 'photo.png')).status).toBe('imported');
          expect((await importImageFile(engine, file, 'photo.png')).status).toBe('skipped');
          expect((await planStaleImageWork(engine)).rows).toEqual([]);
          for (const page of [slug, image.slug]) expect((await engine.getPage(page, { sourceId: 'default' }))!.frontmatter.embed_skip).toBe(true);
          expect({ sent, images }).toEqual({ sent: [], images: 0 });
        } finally { globalThis.fetch = original; }
      });
    }, 120_000);

    for (const managed of [false, true]) test(`editing a marked page through put_page, edit_page or remember keeps the marker, and its text stays here (${managed ? 'managed' : 'unmanaged'})`, async () => {
      await world(databaseUrl, async (engine, dir) => {
        const file = join(dir, 'brain', `${MARKED}.md`);
        mkdirSync(join(file, '..'), { recursive: true });
        writeFileSync(file, factsPage([], 'embed_skip: true\n'));
        expect(await importFromFile(engine, file, `${MARKED}.md`, { noEmbed: true })).toMatchObject({ status: 'imported' });
        await claim(engine, join(dir, 'brain'), managed);
        const ctx = (remote: boolean) => ({ engine, sourceId: 'default', remote, config: { engine: engine.kind }, dryRun: false, logger: { info() {}, warn() {}, error() {} } }) as unknown as OperationContext;
        const revision = async (slug: string) => (await engine.getPage(slug, { sourceId: 'default' }))!.knowledge_revision!;
        const marker = async (slug: string) => (await engine.getPage(slug, { sourceId: 'default' }))!.frontmatter.embed_skip;
        for (const remote of [false, true]) for (const line of ['', 'embed_skip: true\n']) {
          await operationsByName.put_page!.handler(ctx(remote), { slug: MARKED, content: `---\ntype: person\ntitle: Example\n${line}---\n\nEditedcanary words.\n`, expected_revision: await revision(MARKED) });
          expect(await marker(MARKED)).toBe(true);
          await operationsByName.edit_page!.handler(ctx(remote), { slug: MARKED, edits: [{ old_text: 'Editedcanary words.', new_text: 'Editedcanary words, twice.' }], expected_revision: await revision(MARKED) });
          expect(await marker(MARKED)).toBe(true);
          await operationsByName.remember!.handler(ctx(remote), { fact: `A rememberedcanary fact ${remote} ${line.length}`, entity: MARKED, provenance: 'test' });
          expect(await marker(MARKED)).toBe(true);
        }
        await operationsByName.put_page!.handler(ctx(true), { slug: 'notes/agent', content: '---\ntype: note\ntitle: Agent\nembed_skip: true\n---\n\nAn agent cannot mark a page.\n' });
        expect(await marker('notes/agent')).toBeUndefined();
        await runEmbedCore(engine, { stale: true });
        expect(sent.filter(text => text.includes('canary'))).toEqual([]);
        expect(sent.some(text => text.includes('An agent cannot mark a page.'))).toBe(true);
        if (managed) return;
        await load(engine, MARKED, factsPage([]));
        expect(await marker(MARKED)).toBeUndefined();
      });
    }, 120_000);

    for (const managed of [false, true]) test(`a dream page made from a marked conversation takes the marker over, and patterns leave it out (${managed ? 'managed' : 'unmanaged'})`, async () => {
      await world(databaseUrl, async (engine, dir) => {
        const quote = 'we charge for durability because reliable memories should survive every tool';
        const root = join(dir, 'brain');
        await load(engine, PLAIN, factsPage([]));
        for (const [key, value] of Object.entries({
          'dream.synthesize.enabled': 'true', 'dream.synthesize.cooldown_hours': '0', 'dream.synthesize.min_chars': '100', 'dream.synthesize.link_manifest': 'false',
          'dream.synthesize.mode': 'oneshot', 'dream.synthesize.conversation_pages': 'true',
          'models.dream.synthesize': 'anthropic:claude-sonnet-4-6', 'models.dream.triage': 'anthropic:claude-sonnet-4-6',
        })) await engine.setConfig(key, value);
        for (const [slug, marker] of [['conversations/marked', 'embed_skip: true\n'], ['conversations/plain', '']] as const) {
          await load(engine, slug, `---\ntype: conversation\ntitle: Chat\ndate: 2026-09-20\n${marker}---\n\n[user]\n${quote}. Today we covered ${slug}.\n\n${'[assistant]\nDiscuss the long term roadmap.\n\n'.repeat(15)}`);
        }
        await claim(engine, root, managed);
        __setChatTransportForTests((async (opts: { system?: string; model?: string; messages?: Array<{ content: unknown }> }) => {
          const user = String(opts.messages?.[0]?.content ?? '');
          const hash = /hash suffix \(USE THIS in slugs\): ([a-z0-9-]+)/i.exec(user)?.[1] ?? 'missing';
          const text = (opts.system ?? '').startsWith('You triage a conversation transcript')
            ? JSON.stringify({ score: 0.9, content_type: 'reflection', segments: [{ quote, note: 'evidence' }], entities: [], reasons: ['durable insight'] })
            : JSON.stringify({ pages: [{ slug: `wiki/personal/reflections/session-${hash}`, title: 'Session', type: 'note',
              body: `A ${user.includes('conversations/marked') ? 'dreammarked' : 'dreamplain'} memory strategy with [[${PLAIN}]].` }], skipped: false });
          return { text, blocks: [{ type: 'text', text }], stopReason: 'end', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: opts.model!, providerId: 'anthropic' };
        }) as never);
        sent.length = 0;
        expect(await runPhaseSynthesize(engine, { brainDir: root, sourceId: 'default', dryRun: false })).toMatchObject({ status: 'ok' });
        const pages = await engine.executeRaw<{ marked: boolean; body: string }>(
          `SELECT frontmatter ? 'embed_skip' AS marked, compiled_truth AS body FROM pages WHERE slug LIKE 'wiki/personal/reflections/%'`);
        expect(Object.fromEntries(pages.map(page => [page.body.includes('dreammarked') ? 'dreammarked' : 'dreamplain', page.marked]))).toEqual({ dreammarked: true, dreamplain: false });
        await runEmbedCore(engine, { stale: true });
        expect(sent.filter(text => text.includes('dreammarked'))).toEqual([]);
        expect(sent.some(text => text.includes('dreamplain'))).toBe(true);
        expect((await patternsTesting.gatherReflections(engine, 30)).map(ref => ref.excerpt.includes('dreamplain'))).toEqual([true]);
      });
    }, 180_000);

    for (const managed of [false, true]) test(`atoms, concepts and chronicle events made from a marked page take the marker over (${managed ? 'managed' : 'unmanaged'})`, async () => {
      await world(databaseUrl, async (engine, dir) => {
        const root = join(dir, 'brain');
        for (const [slug, marker] of [['meetings/marked', 'embed_skip: true\n'], ['meetings/plain', '']] as const) {
          await load(engine, slug, `---\ntype: meeting\ntitle: Meeting\ndate: 2026-09-20\nvisibility: world\n${marker}---\n\nWords about ${slug}.\n`);
        }
        await claim(engine, root, managed);
        for (const word of ['marked', 'plain']) {
          const page = (await engine.getPage(`meetings/${word}`, { sourceId: 'default' }))!;
          const atoms = [1, 2].map(n => ({ title: `Atom ${word} ${n}`, atom_type: 'insight', body: `The ${word}canary atom ${n}.`, concepts: [`${word}canary`] }));
          const extracted = await runPhaseExtractAtoms(engine, { sourceId: 'default', _transcripts: [], _pages: [{ slug: page.slug, content: page.compiled_truth, contentHash: page.content_hash! }],
            _chat: (async () => ({ text: JSON.stringify(atoms), blocks: [], stopReason: 'end', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'anthropic:claude-haiku-4-5', providerId: 'anthropic' })) as never });
          expect(extracted.status).toBe('ok');
          const events = await publishChronicleGeneration(engine, { sourceId: 'default', pin: await pinDepth(engine, (await engine.readPageSnapshot(page.slug, { sourceId: 'default' }))!),
            decisionRequestId: null, replaces: true, events: [{ slug: `life/events/2026-09-20-${word}`, title: `Event ${word}`, compiledTruth: `The ${word}canary event.`,
              frontmatter: { captured_via: 'life-chronicle:auto', event: { depth: page.slug } }, when: '2026-09-20', day: '2026-09-20', summary: `The ${word}canary event.` }] });
          expect(events.superseded).toBeUndefined();
        }
        expect((await runPhaseSynthesizeConcepts(engine, { sourceId: 'default', brainDir: root, _chat: async () => { throw new Error('a small concept calls no model'); } })).details.concepts_written).toBe(2);
        const derived = await engine.executeRaw<{ slug: string; marked: boolean }>(
          `SELECT slug, frontmatter ? 'embed_skip' AS marked FROM pages WHERE type IN ('atom', 'concept', 'event') AND deleted_at IS NULL`);
        expect(derived.filter(page => page.marked).map(page => page.slug.includes('marked'))).toEqual([true, true, true, true]);
        expect(derived.filter(page => !page.marked).map(page => page.slug.includes('plain'))).toEqual([true, true, true, true]);
        await runEmbedCore(engine, { stale: true });
        expect(sent.filter(text => text.includes('markedcanary'))).toEqual([]);
        expect(sent.filter(text => text.includes('plaincanary')).length).toBeGreaterThanOrEqual(3);
      });
    }, 180_000);
  });
}
