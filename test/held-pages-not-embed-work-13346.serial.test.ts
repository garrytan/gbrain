/**
 * #13346: one rule decides which chunks are embedding work left to do.
 *
 * 1. Protects: with pages held for approval (or marked embed_skip), `migrate embeddings` completes and names the held
 *    pages with their approve command; `embed --stale --max-usd` runs when what it sends fits; coverage, the score,
 *    doctor `embeddings` and source coverage count only chunks a run may embed. Real work still counts everywhere, and
 *    a held page is still never sent without its own approval.
 * 2. Fails when: a consumer counts chunks without a vector by a rule of its own.
 * 3. Real seams: the CLI handlers on a real engine (PGLite; Postgres with DATABASE_URL) with a stand-in embedding
 *    transport that records what it was sent.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runEmbedCore } from '../src/commands/embed.ts';
import { embeddingsEntry } from '../src/commands/doctor/checks/schema-health.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { configureGateway, resetGateway, __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';
import { planEmbedBackfill, requireEmbedBackfillConsent } from '../src/core/embed-consent.ts';
import { readMigrationState } from '../src/core/embedding-migration.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { holdPageEmbedding } from '../src/core/page-embedding-budget.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { computeAllSourceMetrics } from '../src/core/source-health.ts';
import { loadAllSources } from '../src/core/sources-load.ts';
import type { Authorization } from '../src/core/consent.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { testBackends } from './helpers/test-backends.ts';

const FROM = 'openai:text-embedding-3-large', TO = 'openai:text-embedding-3-small', DIMS = 1536;
const HELD_CHUNKS = 14;

for (const backend of testBackends()) describe(`pages an embed run leaves out (${backend})`, () => {
  let engine: BrainEngine;
  let home: string;
  let sent: string[];
  /** Text the stand-in provider answers with an unusable vector. */
  let refused: string | null;
  const saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    for (const key of ['GBRAIN_HOME', 'GBRAIN_EMBEDDING_MODEL', 'GBRAIN_EMBEDDING_DIMENSIONS', 'OPENAI_API_KEY']) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    home = mkdtempSync(join(tmpdir(), 'gbrain-held-pages-'));
    process.env.GBRAIN_HOME = home;
    mkdirSync(join(home, '.gbrain'));
    if (backend === 'pglite') {
      engine = new PGLiteEngine();
      await engine.connect({ embedding_dimensions: DIMS } as never);
      await engine.initSchema();
    }
  }, 120_000);
  afterAll(async () => {
    __setEmbedTransportForTests(null);
    resetGateway();
    if (backend === 'postgres') await (await import('./e2e/helpers.ts')).teardownDB();
    else await engine.disconnect();
    rmSync(home, { recursive: true, force: true });
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  beforeEach(async () => {
    if (backend === 'postgres') engine = await (await import('./e2e/helpers.ts')).setupDB();
    else await resetPgliteState(engine as PGLiteEngine);
    sent = [];
    refused = null;
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: backend, embedding_model: FROM, embedding_dimensions: DIMS, openai_api_key: 'sk-test-fake' }));
    await engine.setConfig('embedding_model', FROM);
    // Ask above $0: the archive holds stay held in ordinary runs too (embedding-release.ts).
    await engine.setConfig('sync.cost_gate_min_usd', '0');
    await engine.setConfig('embedding_dimensions', String(DIMS));
    resetGateway();
    configureGateway({ embedding_model: FROM, embedding_dimensions: DIMS, env: { OPENAI_API_KEY: 'sk-test-fake' } });
    __setEmbedTransportForTests(async ({ values }: { values: string[] }) => {
      sent.push(...values.filter(v => v.includes('text of')));
      return { embeddings: values.map(v => Array.from({ length: DIMS }, (_, i) => (refused && v.includes(refused) ? NaN : Math.sin(i + v.length) * 0.01 + 0.001))), usage: { tokens: values.length } } as never;
    });
  }, 60_000);

  async function page(slug: string, chunks: number, opts: { embedSkip?: boolean; chars?: number } = {}): Promise<number> {
    await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `text of ${slug}`,
      ...(opts.embedSkip ? { frontmatter: { embed_skip: { reason: 'owner' } } } : {}) });
    await installFixtureChunks(engine, slug, Array.from({ length: chunks }, (_, i) => ({
      chunk_index: i, chunk_text: `text of ${slug} ${i} `.padEnd(opts.chars ?? 40, 'x'), chunk_source: 'compiled_truth' as const, token_count: 10 })));
    return (await engine.getPage(slug))!.id;
  }
  async function heldPage(slug: string, chunks: number, chars?: number): Promise<void> {
    await holdPageEmbedding(engine, await page(slug, chunks, { chars }), 'archive_backfill');
  }
  const embedStale = (authorization: Authorization | null = null) => runEmbedCore(engine, { stale: true, quiet: true, ...(authorization ? { authorization } : {}) } as never);
  const doctorEmbeddings = async () => (await embeddingsEntry.run({ engine, progress: { heartbeat() {} } } as unknown as DoctorContext) as Array<{ status: string; message: string; fix?: unknown }>)[0]!;
  const migrate = (params: Record<string, unknown> = {}) => operationsByName.migrate_embeddings!.handler({ engine, config: {}, dryRun: false, remote: false,
    logger: { info() {}, warn() {}, error() {}, debug() {} } } as unknown as OperationContext,
    { to: TO, dim: DIMS, yes: true, max_cost_usd: 1, reranker: 'off', ...params }) as Promise<Record<string, any>>;

  test('migrate embeddings completes, leaves the held pages held and says how to approve them', async () => {
    await page('notes/alice-example', 1);
    await embedStale();
    await heldPage('conversations/day-1', 2);
    await heldPage('conversations/day-2', 2);
    sent = [];
    const done = await migrate();
    expect(done).toMatchObject({ status: 'completed', remaining: 0, budget_limited: { held: 2, pending_chunks: 4 } });
    expect(done.budget_limited.message).toContain('gbrain embed --held');
    expect(sent.filter(text => text.includes('conversations/'))).toEqual([]);
    expect((await readMigrationState(engine)).state).toBeNull();
    expect((await migrate()).status).toBe('skipped_no_work');
    expect((await engine.executeRaw<{ state: string }>('SELECT state FROM page_embedding_budget')).map(r => r.state)).toEqual(['held', 'held']);
  }, 120_000);

  test('migrate embeddings completes and leaves the held pages held when an ordinary run would open them', async () => {
    await engine.unsetConfig('sync.cost_gate_min_usd');
    await page('notes/alice-example', 1);
    await embedStale();
    await heldPage('conversations/day-1', 2);
    expect(await migrate()).toMatchObject({ status: 'completed', remaining: 0, budget_limited: { held: 1, pending_chunks: 2 } });
    await embedStale();
    expect(sent.filter(text => text.includes('conversations/'))).toHaveLength(2);
  }, 120_000);

  test('a migration still stays open for a note the provider refused', async () => {
    await page('notes/alice-example', 1);
    await page('notes/bob-example', 1);
    await embedStale();
    await heldPage('conversations/day-1', 2);
    refused = 'notes/bob-example';
    expect((await migrate()).status).toBe('incomplete');
    expect((await readMigrationState(engine)).state).not.toBeNull();
  }, 120_000);

  test('the price asked before embed --stale and --all is for what the run sends', async () => {
    await page('notes/alice-example', 1);
    await heldPage('conversations/day-1', HELD_CHUNKS);
    await page('notes/oversized', HELD_CHUNKS, { embedSkip: true });
    for (const scope of [{}, { all: true }, { sourceId: 'default' }, { all: true, sourceId: 'default' }]) {
      expect((await planEmbedBackfill(engine, scope)).work).toStartWith('1 text chunks and 0 chunkless pages');
    }
    await embedStale();
    expect(sent).toHaveLength(1);
    expect((await planEmbedBackfill(engine, {})).work).toStartWith('0 text chunks and 0 chunkless pages');
    expect((await planEmbedBackfill(engine, { all: true })).work).toStartWith('1 text chunks');
  }, 60_000);

  test('--max-usd lets a run through that fits, and still refuses one that does not', async () => {
    await page('notes/alice-example', 1);
    await heldPage('conversations/day-1', HELD_CHUNKS, 60_000);
    const consent = () => requireEmbedBackfillConsent(engine, { command: 'embed', argv: ['gbrain', 'embed', '--stale'], args: ['--stale', '--max-usd', '0.01'], scope: {} });
    expect((await consent())?.cap_usd).toBe(0.01);
    await page('notes/long-example', HELD_CHUNKS, { chars: 60_000 });
    await expect(consent()).rejects.toMatchObject({ code: 'cost_cap_exceeded' });
  }, 60_000);

  test('with a registered search column, the price is for the chunks without a vector in that column', async () => {
    await page('notes/alice-example', 3);
    await engine.executeRaw('ALTER TABLE content_chunks ADD COLUMN IF NOT EXISTS embedding_reg8 vector(8)');
    await engine.setConfig('embedding_columns', JSON.stringify({ embedding_reg8: { provider: TO, dimensions: 8, type: 'vector' } }));
    await engine.setConfig('search_embedding_column', 'embedding_reg8');
    try {
      expect((await planEmbedBackfill(engine, {})).work).toStartWith('3 text chunks');
      await engine.executeRaw(`UPDATE content_chunks SET embedding_reg8 = '[1,0,0,0,0,0,0,0]' WHERE chunk_index < 2`);
      expect((await planEmbedBackfill(engine, {})).work).toStartWith('1 text chunks');
      expect(await engine.countStaleChunks()).toBe(1);
    } finally {
      await engine.unsetConfig('search_embedding_column');
      await engine.unsetConfig('embedding_columns');
      await engine.executeRaw('ALTER TABLE content_chunks DROP COLUMN embedding_reg8');
    }
  }, 60_000);

  test('coverage, score, doctor and source coverage count only what a run may embed', async () => {
    await page('notes/alice-example', 2);
    await embedStale();
    for (let day = 1; day <= 3; day++) await heldPage(`conversations/day-${day}`, 2);
    await page('notes/oversized', 2, { embedSkip: true });
    expect(await engine.getHealth()).toMatchObject({ embed_coverage: 1, missing_embeddings: 0, embed_coverage_score: 35 });
    expect(await doctorEmbeddings()).toMatchObject({ status: 'ok', message: '100% coverage, 0 missing' });
    const source = async () => (await computeAllSourceMetrics(engine, await loadAllSources(engine))).find(s => s.source_id === 'default')!;
    expect(await source()).toMatchObject({ total_chunks: 10, embedded_chunks: 2, embed_coverage_pct: 100 });

    await page('notes/bob-example', 2);
    expect(await engine.getHealth()).toMatchObject({ embed_coverage: 0.5, missing_embeddings: 2 });
    expect((await doctorEmbeddings()).message).toContain('Backlog: 2 chunk(s)');
    expect(await source()).toMatchObject({ total_chunks: 12, embed_coverage_pct: 50 });
  }, 60_000);

  test('doctor ages the backlog from the chunks a run may embed, not from a held page', async () => {
    await page('notes/alice-example', 1);
    await heldPage('conversations/day-1', 2);
    await engine.executeRaw(`UPDATE content_chunks SET embedding_pending_since = now() - interval '9 days' WHERE page_id = (SELECT id FROM pages WHERE slug = 'conversations/day-1')`);
    expect(await doctorEmbeddings()).toMatchObject({ status: 'ok' });
  }, 60_000);
});
