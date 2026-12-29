/**
 * Plain `gbrain embed --stale` on a multimodal install: text first, images with what is left of the run's one time
 * budget, and one image the provider refuses or answers slowly never keeps the text or the other images waiting.
 *
 * Both engines (PGLite in-memory; Postgres when DATABASE_URL is set). Providers are stubs ($0).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromContent, importImageFile } from '../src/core/import-file.ts';
import { runEmbed, type EmbedResult } from '../src/commands/embed.ts';
import { embedBudgetStopVerdict } from '../src/core/embed-budget-stop.ts';
import { __setEmbedTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

const home = mkdtempSync(join(realpathSync.native(tmpdir()), 'gbrain-text-first-'));
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const env = { GBRAIN_HOME: home, GBRAIN_EMBEDDING_MULTIMODAL: 'true', GBRAIN_EMBEDDING_IMAGE_OCR: 'false' };
const engines: BrainEngine[] = [];
const origFetch = globalThis.fetch;
let closePostgres: (() => Promise<void>) | undefined;
let calls: string[] = [];
let answerImage: () => Promise<Response>;

const imageVector = () => new Response(JSON.stringify({ data: [{ embedding: Array.from({ length: 1024 }, () => 0.1), index: 0 }],
  model: 'voyage-multimodal-3', usage: { total_tokens: 10 } }), { status: 200, headers: { 'Content-Type': 'application/json' } });

beforeAll(async () => {
  const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema(); engines.push(lite);
  if (process.env.DATABASE_URL) {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL);
    engines.push(pg.engine); closePostgres = pg.close;
  }
}, 120_000);
beforeEach(() => {
  calls = [];
  answerImage = async () => imageVector();
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    if (!String(url).includes('voyageai.com')) return origFetch(url as string, init);
    calls.push('image');
    return answerImage();
  }) as unknown as typeof fetch;
  __setEmbedTransportForTests((async (args: { values: unknown[] }) => {
    calls.push(...args.values.map(value => String(value).includes('photo') ? 'caption' : 'text'));
    return { embeddings: args.values.map(() => Array.from({ length: 1536 }, () => 0.1)) };
  }) as never);
  configureGateway({ embedding_model: 'openai:text-embedding-3-small', embedding_multimodal_model: 'voyage:voyage-multimodal-3', embedding_dimensions: 1536,
    env: { OPENAI_API_KEY: 'test-key', VOYAGE_API_KEY: 'test-key' } });
});
afterEach(() => { globalThis.fetch = origFetch; __setEmbedTransportForTests(null); resetGateway(); });
afterAll(async () => {
  for (const engine of engines) await engine.disconnect();
  await closePostgres?.();
  rmSync(home, { recursive: true, force: true });
});

/** One unembedded note and `images` image pages without a vector; `unsealed` ones wait for their importer. */
async function brain(engine: BrainEngine, images: number, unsealed = false) {
  const sourceId = `t${randomUUID().replace(/-/g, '').slice(0, 20)}`, root = join(home, sourceId);
  mkdirSync(root, { recursive: true });
  await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,\'{}\')', [sourceId, root]);
  await importFromContent(engine, 'notes/plain', '---\ntitle: Plain\n---\nAn ordinary note.\n', { sourceId, noEmbed: true });
  for (let i = 0; i < images; i++) {
    writeFileSync(join(root, `photo-${i}.png`), PNG);
    expect((await importImageFile(engine, join(root, `photo-${i}.png`), `photo-${i}.png`, { sourceId, noEmbed: true })).status).toBe('imported');
  }
  if (unsealed) await engine.executeRaw("UPDATE pages SET chunker_version=0, text_projection_revision=NULL WHERE source_id=$1 AND page_kind='image'", [sourceId]);
  return sourceId;
}
const run = async (engine: BrainEngine, sourceId: string, ...flags: string[]) => await runEmbed(engine, ['--stale', '--source', sourceId, '--json', ...flags]) as EmbedResult;
const open = async (engine: BrainEngine, sourceId: string) => (await engine.executeRaw<{ text: number; image: number }>(
  `SELECT count(*) FILTER (WHERE c.embedding IS NULL)::int AS text, count(*) FILTER (WHERE p.page_kind='image' AND c.embedding_image IS NULL)::int AS image
     FROM pages p JOIN content_chunks c ON c.page_id=p.id WHERE p.source_id=$1`, [sourceId]))[0];

describe('embed --stale: text before images, one time budget', () => {
  test('the text is embedded before the first image call, and the text an image brings is embedded in the same run', async () =>
    withEnv(env, async () => {
      for (const engine of engines) for (const unsealed of [false, true]) {
        calls = [];
        const sourceId = await brain(engine, 2, unsealed);
        const result = await run(engine, sourceId);
        expect(calls.indexOf('text')).toBeGreaterThanOrEqual(0);
        expect(calls.indexOf('text')).toBeLessThan(calls.indexOf('image'));
        expect(calls.filter(call => call === 'text')).toHaveLength(1);
        expect(result).toMatchObject({ failures: 0, failure_samples: [], images: { candidates: 2, rebuilt: 2, remaining: 0 } });
        expect(result.reason).toBeUndefined();
        expect(await open(engine, sourceId)).toEqual({ text: 0, image: 0 });
      }
    }), 240_000);

  test('images stop at the run\'s time budget; the stop names what is left and the command that finishes it', async () =>
    withEnv({ ...env, GBRAIN_EMBED_TIME_BUDGET_MS: '1500' }, async () => {
      for (const engine of engines) {
        answerImage = async () => { await Bun.sleep(1600); return imageVector(); };
        const sourceId = await brain(engine, 3);
        const result = await run(engine, sourceId);
        expect(calls.filter(call => call === 'image')).toHaveLength(1);
        expect(result).toMatchObject({ failures: 0, reason: 'time_budget', remaining_images: 2, images: { rebuilt: 1, remaining: 2 },
          resume_command: `gbrain embed --stale --catch-up --source ${sourceId}` });
        expect(result.embedded).toBeGreaterThan(0);
        expect(embedBudgetStopVerdict(result)).toContain('2 image page(s) not rebuilt');

        calls = []; answerImage = async () => imageVector();
        const rest = await run(engine, sourceId, '--catch-up');
        expect(rest.reason).toBeUndefined();
        expect(await open(engine, sourceId)).toEqual({ text: 0, image: 0 });
        calls = [];
      }
    }), 240_000);

  test('an image that uses up the whole budget is not first in line on every run, so the others get their turn', async () =>
    withEnv({ ...env, GBRAIN_EMBED_TIME_BUDGET_MS: '1500' }, async () => {
      for (const engine of engines) {
        const sourceId = await brain(engine, 3), random = Math.random;
        try {
          Math.random = () => 0;
          answerImage = async () => { await Bun.sleep(1600); return new Response('{}', { status: 500 }); };
          expect((await run(engine, sourceId)).images).toMatchObject({ rebuilt: 0, failures: 1, remaining: 2 });
          Math.random = () => 0.5;
          answerImage = async () => imageVector();
          await run(engine, sourceId);
        } finally { Math.random = random; }
        const [row] = await engine.executeRaw<{ done: boolean }>(`SELECT c.embedding_image IS NOT NULL AS done FROM pages p JOIN content_chunks c ON c.page_id=p.id
          WHERE p.source_id=$1 AND p.slug='photo-1.png'`, [sourceId]);
        expect(row?.done).toBe(true);
      }
    }), 240_000);

  test('a refused image fails alone and the run still embeds everything else', async () =>
    withEnv(env, async () => {
      for (const engine of engines) {
        let n = 0;
        answerImage = async () => n++ === 0 ? new Response('{"detail":"invalid image"}', { status: 400 }) : imageVector();
        const sourceId = await brain(engine, 3, true);
        const result = await run(engine, sourceId);
        expect(result.images).toMatchObject({ rebuilt: 2, failures: 1 });
        expect(result.failures).toBeGreaterThan(0);
        expect((await open(engine, sourceId)).image).toBe(1);
      }
    }), 240_000);
});
