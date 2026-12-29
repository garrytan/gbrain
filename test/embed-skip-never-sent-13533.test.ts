/**
 * #13533: no command sends the text of a page marked `embed_skip` to the embedding provider.
 *
 * 1. Protects: `gbrain repair safe-chunks --apply` (and, through embedStalePages, the secret-spans repair, the archive and
 *    the synthesize phase-end embed), `gbrain embed` by slug, `--stale` and `--all`, the source backfill, a queued contextual
 *    reindex and `gbrain reindex --multimodal` leave a marked page's text here, inline or segmented, also when it is an
 *    empty `embed_skip:` line. The repair still rebuilds the page so keyword search finds it.
 * 2. Fails when: a recording stand-in for the provider receives text of a marked page.
 * 3. PGLite and, with DATABASE_URL, Postgres. Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { runEmbedCore } from '../src/commands/embed.ts';
import { runReindexMultimodal } from '../src/commands/reindex-multimodal.ts';
import { __setEmbedTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { reembedPageWithContextualRetrieval } from '../src/core/contextual-retrieval-service.ts';
import { embedStaleForSource, embedStalePages } from '../src/core/embed-stale.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { makeContextualReindexHandler } from '../src/core/minions/handlers/contextual-reindex-per-chunk.ts';
import { safeChunksRepair } from '../src/core/repair/safe-chunks.ts';
import { conversationPage } from './helpers/conversation-page.ts';
import { segmentedPageRow } from './helpers/segmented-page-checks.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const DIMS = 1536;
const sent: string[] = [];
beforeAll(() => {
  configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: DIMS, embedding_multimodal_model: 'voyage:voyage-multimodal-3',
    env: { OPENAI_API_KEY: 'fixture-key', VOYAGE_API_KEY: 'fixture-key' } });
  __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
    sent.push(...values);
    return { embeddings: values.map(() => new Array<number>(DIMS).fill(0.001)), usage: { tokens: 0 } };
  }) as never);
});
afterAll(() => { __setEmbedTransportForTests(null); resetGateway(); });

const MARKED = 'notes/marked';
const PLAIN = 'notes/plain';

async function world(databaseUrl: string | undefined, run: (engine: BrainEngine) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-13533-'));
  try {
    mkdirSync(join(home, '.gbrain'));
    await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
      try {
        for (const slug of [MARKED, PLAIN]) {
          const marker = slug === MARKED ? 'embed_skip: true\n' : '';
          await importFromContent(engine, slug, `---\ntype: note\ntitle: ${slug}\n${marker}---\n\nThe canaryfeather plan for ${slug}.\n`, { noEmbed: true, preserveGateMarkers: true });
        }
        sent.length = 0;
        await run(engine);
      } finally { await close(); }
    });
  } finally { rmSync(home, { recursive: true, force: true }); }
}

const load = (engine: BrainEngine, slug: string, body: string, marker = '') =>
  importFromContent(engine, slug, `---\ntype: note\ntitle: ${slug}\n${marker}---\n\n${body}\n`, { noEmbed: true, preserveGateMarkers: true });

/** Every command that embeds a page's chunks, run on one page. */
const ROUTES: Array<[string, (engine: BrainEngine, slug: string) => Promise<unknown>]> = [
  ['gbrain embed <slug>', (engine, slug) => runEmbedCore(engine, { slug })],
  ['gbrain embed --all', engine => runEmbedCore(engine, { all: true })],
  ['gbrain embed --stale', engine => runEmbedCore(engine, { stale: true })],
  ['the source backfill', engine => embedStaleForSource(engine, 'default')],
  ['the repair and phase-end embed', (engine, slug) => embedStalePages(engine, [slug], 'default')],
  ['a contextual reindex', (engine, slug) => reembedPageWithContextualRetrieval({ engine, pageSlug: slug, sourceId: 'default', globalMode: 'title' })],
];

const sentFrom = (slug: string) => sent.filter(text => text.includes(slug));

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  describe(`#13533 an embed_skip page is never sent to the embedding provider (${backend})`, () => {
    test('repair safe-chunks --apply rebuilds the page and sends only pages without the marker', async () => {
      await world(databaseUrl, async engine => {
        await engine.executeRaw('UPDATE pages SET chunker_version=0');
        const warnings: string[] = [];
        const ctx = { engine, config: { engine: engine.kind }, sourceId: 'default', remote: false, dryRun: false,
          logger: { info() {}, warn(message: string) { warnings.push(message); }, error() {} } } as unknown as OperationContext;
        const { items } = await safeChunksRepair.plan(engine, { source_ids: ['default'] } as never, null as never);
        expect(items.map(item => item.slug).sort()).toEqual([MARKED, PLAIN]);
        for (const item of items) expect(await safeChunksRepair.apply(ctx, item, { embed: true })).toBe(true);
        expect(sentFrom(MARKED)).toEqual([]);
        expect(sentFrom(PLAIN).length).toBeGreaterThan(0);
        expect(warnings).toEqual([]);
        expect((await safeChunksRepair.plan(engine, { source_ids: ['default'] } as never, null as never)).items).toEqual([]);
        expect((await engine.searchKeyword('canaryfeather', { sourceId: 'default' })).map(hit => hit.slug).sort()).toEqual([MARKED, PLAIN]);
      });
    }, 120_000);

    test('embedStalePages leaves a marked page out and embeds the others', async () => {
      await world(databaseUrl, async engine => {
        expect(await embedStalePages(engine, [MARKED, PLAIN], 'default')).toMatchObject({ pagesProcessed: 1, embedSkipped: 1 });
        expect(sentFrom(MARKED)).toEqual([]);
        expect(sentFrom(PLAIN).length).toBeGreaterThan(0);
      });
    }, 120_000);

    test('a contextual reindex queued for a page marked since sends nothing when the worker runs it', async () => {
      await world(databaseUrl, async engine => {
        await engine.setConfig('search.contextual_retrieval', 'title');
        const run = (slug: string) => makeContextualReindexHandler({ engine })({ id: 1, data: { page_slug: slug, expected_source_id: 'default' }, signal: new AbortController().signal } as never);
        expect(await run(MARKED)).toMatchObject({ ok: true, chunks_embedded: 0, skip_reason: 'embed_skip' });
        expect(sent).toEqual([]);
        await run(PLAIN);
        expect(sentFrom(PLAIN).length).toBeGreaterThan(0);
      });
    }, 120_000);

    test('a marked page stored in segments is not sent either, to the embedding or the synopsis provider', async () => {
      await world(databaseUrl, async engine => {
        await engine.setConfig('pages.segmented_storage', 'on');
        await importFromContent(engine, 'notes/segmented', conversationPage(2 * 1024 * 1024, { seed: 91 }).replace('---\n', '---\nembed_skip: true\n'), { noEmbed: true, preserveGateMarkers: true });
        expect((await segmentedPageRow(engine, 'notes/segmented')).body_storage).toBe('segmented');
        expect((await engine.getPage('notes/segmented'))!.frontmatter.embed_skip).toBe(true);
        const synopses: unknown[] = [];
        expect(await reembedPageWithContextualRetrieval({ engine, pageSlug: 'notes/segmented', sourceId: 'default', globalMode: 'per_chunk_synopsis',
          generateSynopsis: (async (input: unknown) => { synopses.push(input); return { ok: true, synopsis: 'A synopsis.' }; }) as never })).toEqual({ kind: 'skipped', reason: 'embed_skip' });
        expect(await embedStalePages(engine, ['notes/segmented'], 'default')).toMatchObject({ embedded: 0, embedSkipped: 1 });
        expect(synopses).toEqual([]);
        expect(sent).toEqual([]);
      });
    }, 300_000);

    test('an empty embed_skip line marks the page on every route, the import included', async () => {
      await world(databaseUrl, async engine => {
        await importFromContent(engine, 'notes/empty-marker', `---\ntype: note\ntitle: Empty marker\nembed_skip:\n---\n\nThe text of notes/empty-marker.\n`, { preserveGateMarkers: true });
        expect((await engine.getPage('notes/empty-marker'))!.frontmatter).toHaveProperty('embed_skip', null);
        for (const [, run] of ROUTES) await run(engine, 'notes/empty-marker');
        expect(sentFrom('notes/empty-marker')).toEqual([]);
        expect(sentFrom(PLAIN).length).toBeGreaterThan(0);
      });
    }, 120_000);

    test('reindex --multimodal sends only pages without the marker', async () => {
      await world(databaseUrl, async engine => {
        await load(engine, 'notes/late', 'The late text of notes/late.');
        await engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE slug = $1', ['notes/late']);
        const bodies: string[] = [];
        const original = globalThis.fetch;
        globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
          const body = String(init?.body);
          bodies.push(body);
          const count = (JSON.parse(body) as { inputs: unknown[] }).inputs.length;
          return new Response(JSON.stringify({ model: 'voyage-multimodal-3', data: Array.from({ length: count }, (_, index) => ({ index, embedding: new Array<number>(1024).fill(0.1) })) }));
        }) as typeof fetch;
        try {
          expect(await runReindexMultimodal(engine, { yes: true })).toMatchObject({ pending_after: 0, failed: 0 });
        } finally { globalThis.fetch = original; }
        const all = bodies.join('\n');
        expect(all).toContain(PLAIN);
        expect({ marked: all.includes(MARKED), deleted: all.includes('notes/late') }).toEqual({ marked: false, deleted: false });
      });
    }, 120_000);
  });
}
