/**
 * #13533: a fact or take taken from a page marked `embed_skip` is never sent to the embedding provider.
 *
 * 1. Protects: extract_facts, the fact backfill, the takes pass, `gbrain embed --stale`, remember, turn extraction and the
 *    code and image imports send no text of a marked page: also when the marker came after the claims were saved, or
 *    the claim is filed elsewhere and records the marked page as its origin. Claims from other pages are still sent, and so
 *    are the facts of a page only the size gate marked. An edited fact on a marked page still replaces the old one, and an
 *    edit through put_page, edit_page or remember keeps the marker.
 * 2. Fails when: a recording stand-in for the provider receives such a claim.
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
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import { defaultEvidenceRetriever } from '../src/core/cycle/grade-takes.ts';
import { embedStaleFacts } from '../src/core/embed-facts.ts';
import { embedStaleTakes } from '../src/core/embed-takes.ts';
import { extractFactsFromTurnWithOutcome } from '../src/core/facts/extract.ts';
import { writeSingleFact } from '../src/core/facts/write-single.ts';
import { importCodeFile, importFromContent, importFromFile, importImageFile } from '../src/core/import-file.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const DIMS = 1536;
const MODEL = 'openai:text-embedding-3-large';
const sent: string[] = [];
beforeAll(() => {
  configureGateway({ embedding_model: MODEL, embedding_dimensions: DIMS, embedding_multimodal_model: 'voyage:voyage-multimodal-3',
    env: { OPENAI_API_KEY: 'fixture-key', ANTHROPIC_API_KEY: 'fixture-key', VOYAGE_API_KEY: 'fixture-key' } });
  __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
    sent.push(...values);
    return { embeddings: values.map(() => new Array<number>(DIMS).fill(0.001)), usage: { tokens: 0 } };
  }) as never);
});
afterEach(() => { __setChatTransportForTests(null); });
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

    test('a fact filed on another page is left out when it records the marked page as its origin, and a size-gated page keeps its fact vectors', async () => {
      await world(databaseUrl, async engine => {
        await load(engine, MARKED, factsPage([], 'embed_skip: true\n'));
        await load(engine, 'notes/by-context', factsPage(['From markedcontext'], '', 'mcp:put_page', MARKED));
        await load(engine, PLAIN, factsPage(['From plainorigin'], '', 'mcp:put_page', PLAIN));
        await load(engine, 'notes/oversized', factsPage(['From oversized'], 'embed_skip: { reason: oversized, bytes: 9000000, assessed_at: "2026-01-01T00:00:00Z" }\n'));
        await extract(engine, ['notes/by-context', PLAIN, 'notes/oversized'], true);
        expect(await backfill(engine)).toMatchObject({ embedded: 2, stopped: 'complete' });
        expect([...sent].sort()).toEqual(['From oversized', 'From plainorigin']);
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
        await writeSingleFact(engine, 'default', { fact: 'Alice owns a markedboat', provenance: 'fixture', entity: MARKED, remote: false });
        await writeSingleFact(engine, 'default', { fact: 'Charlie owns a plainboat', provenance: 'fixture', entity: PLAIN, remote: false });
        expect(sent).toEqual(['Charlie owns a plainboat']);

        sent.length = 0;
        __setChatTransportForTests(async () => ({ text: JSON.stringify({ facts: [{ fact: 'Example drinks oolong.', kind: 'preference', entity: PLAIN, confidence: 1, notability: 'high' }] }),
          blocks: [], stopReason: 'end', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'test:stub', providerId: 'test' }) as never);
        const turn = (slug: string) => extractFactsFromTurnWithOutcome({ turnText: 'Example drinks oolong. They said so in the planning chat.', source: 'test', engine, origin: { sourceId: 'default', slugs: [slug] } });
        const marked = await turn(MARKED);
        expect(marked.ok && marked.facts.map(fact => [fact.fact, fact.embedding ?? null])).toEqual([['Example drinks oolong.', null]]);
        expect(sent).toEqual([]);
        await turn(PLAIN);
        expect(sent).toEqual(['Example drinks oolong.']);
      });
    }, 120_000);

    test('grading a take looks for evidence by its words when its page is marked, and still finds it', async () => {
      await world(databaseUrl, async engine => {
        await load(engine, MARKED, '---\ntype: person\ntitle: Alice Example\nembed_skip: true\n---\n\nWords.\n');
        await load(engine, PLAIN, '---\ntype: person\ntitle: Charlie Example\n---\n\nWords.\n');
        const evidence = async (slug: string, claim: string) => defaultEvidenceRetriever(engine, { id: 1, page_slug: slug, claim, since_date: '2024-01-01',
          page_id: (await engine.getPage(slug, { sourceId: 'default' }))!.id } as Parameters<typeof defaultEvidenceRetriever>[1], { sourceId: 'default' });
        const won = databaseUrl ? 'won' : 'lost'; // the search remembers a question's vector, so each engine asks its own
        await load(engine, 'notes/regatta', `---\ntype: note\ntitle: Regatta\n---\n\nThe markedboat ${won} the regatta.\n`);
        sent.length = 0;
        expect(await evidence(MARKED, `markedboat ${won} the regatta`)).toContain('notes/regatta');
        expect(sent).toEqual([]);
        await evidence(PLAIN, `plainboat ${won} the regatta`);
        expect(sent).toEqual([`plainboat ${won} the regatta`]);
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
        await engine.setConfig('content_sanity.bytes_block', '2000');
        await operationsByName.put_page!.handler(ctx(true), { slug: MARKED, content: `---\ntype: person\ntitle: Example\n---\n\n${'Longcanary words. '.repeat(200)}\n`, expected_revision: await revision(MARKED) });
        expect(await marker(MARKED)).toBe(true);
        await engine.unsetConfig('content_sanity.bytes_block');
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

  });
}
