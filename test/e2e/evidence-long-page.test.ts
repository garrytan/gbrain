/**
 * F2 (`search.long_page_unit`) on Postgres: the PGLite unit arm
 * (test/evidence-long-page.test.ts) run against a real Postgres brain. Pins
 * `off` (byte-identical to return_unit chunk), unset as the `section` default, the frozen on-path
 * golden, the replay case (default 20,000-character threshold, section; a
 * medium and a short hit keep their ranked chunks), the cap and explicit-unit
 * paths unchanged with the key on, the serialized lean MCP `delivered {unit,
 * reason}`, the widened row surviving `snippet_chars` 300, the precedence
 * of a non-auto global unit, the over-budget fallback, recall/think/
 * assemble_evidence unchanged with the key on, and the d5b/F4 instruction
 * config readers, all on the same engine.
 *
 * Runs when DATABASE_URL is set, keyless as CI's Selected E2E runs it: run-e2e.sh keeps ambient provider keys, and
 * with them every search calls a live reranker whose scores for identical calls differ in the last digits.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import type { SearchResult } from '../../src/core/types.ts';
import { __setEmbedTransportForTests, configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { assembleEvidenceForHits } from '../../src/core/search/evidence-delivery.ts';
import { buildMcpInstructions, readInstructionContent } from '../../src/mcp/instructions.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { PROVIDER_ENV_KEYS } from '../helpers/provider-env.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { DECIDING, LONG_SLUG, MEDIUM_SLUG, mcpCall, opCall, seedLongPages, withConfig } from '../helpers/long-page-fixture.ts';

const GOLDEN = join(import.meta.dir, '../fixtures/goldens/evidence-delivery/long-page-on-path.json');
const KEY = 'search.long_page_unit';
/** Which text delivery picks, with no limit on how big an answer gets (test/mcp-answer-fit.test.ts covers the limit). */
const ANY_SIZE = { 'mcp.answer_bytes': '0' };
const run = process.env.DATABASE_URL ? describe : describe.skip;
let engine: PostgresEngine;
let close: () => Promise<void> = async () => {};
const ambientProviderEnv = PROVIDER_ENV_KEYS.map(key => [key, process.env[key]] as const);

beforeAll(async () => {
  if (!process.env.DATABASE_URL) return;
  for (const key of PROVIDER_ENV_KEYS) delete process.env[key];
  resetGateway();
  const isolated = await isolatedPersistencePostgres(process.env.DATABASE_URL);
  engine = isolated.engine;
  close = isolated.close;
  await seedLongPages(engine);
}, 240_000);
afterAll(async () => {
  await close();
  for (const [key, value] of ambientProviderEnv) if (value !== undefined) process.env[key] = value;
  resetGateway();
}, 120_000);

const long = (rows: Array<Record<string, unknown>>) => rows.find(r => r.slug === LONG_SLUG)!;
const offCall = (name: string, params: Record<string, unknown>) => withConfig(engine, { [KEY]: 'off' }, () => mcpCall(engine, name, params));

async function expectOffPathIsChunk(): Promise<Record<string, unknown>[]> {
  const metas: Record<string, unknown>[] = [];
  for (const [name, params] of [['search', { query: 'renewal fee' }], ['query', { query: 'renewal fee', expand: false }]] as const) {
    await offCall(name, params);
    const chunk = await mcpCall(engine, name, { ...params, return_unit: 'chunk' });
    expect((await offCall(name, params)).bytes).toBe(chunk.bytes);
    const withMeta = await mcpCall(engine, name, { ...params, return_unit: 'chunk', include_meta: true });
    metas.push((JSON.parse(withMeta.bytes) as { _meta: { retrieval: Record<string, unknown> } })._meta.retrieval);
  }
  return metas;
}

run('long-page delivery on Postgres', () => {
  test('`off` is byte-identical to return_unit chunk', async () => {
    await expectOffPathIsChunk();
  });

  test('unset shows the long hit by the passages that match, where `off` keeps the ranked chunk and `section` widens it', async () => {
    expect(await engine.getConfig(KEY)).toBeNull();
    for (const [name, params] of [['search', { query: 'renewal fee' }], ['query', { query: 'renewal fee', expand: false }]] as const) {
      const unset = await mcpCall(engine, name, params);
      const section = await withConfig(engine, { [KEY]: 'section' }, () => mcpCall(engine, name, params));
      expect(long(section.rows).delivered).toEqual({ unit: 'section', reason: 'long_page' });
      expect(long(unset.rows).delivered).toBeUndefined();
      expect(String(long(unset.rows).chunk_text)).toContain(DECIDING);
      expect(String(long((await offCall(name, params)).rows).chunk_text)).not.toContain(DECIDING);
    }
  });

  test('off is byte-identical to return_unit chunk with an embedding provider configured, where only the first call of a query pays its embedding', async () => {
    configureGateway({ embedding_model: LEGACY_EMBEDDING_CONFIG.embedding_model, embedding_dimensions: LEGACY_EMBEDDING_CONFIG.embedding_dimensions, env: { OPENAI_API_KEY: 'sk-fixture' } });
    __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({
      embeddings: values.map(() => Array.from({ length: LEGACY_EMBEDDING_CONFIG.embedding_dimensions }, () => 0.1)), values, usage: { tokens: 4 },
    })) as never);
    try {
      const [, query] = await expectOffPathIsChunk();
      expect(query.vector_enabled).toBe(true);
    } finally {
      __setEmbedTransportForTests(null);
      resetGateway();
    }
  });

  test('on: the frozen golden holds, and the lean long row carries delivered {unit, reason}', async () => {
    const want = JSON.parse(readFileSync(GOLDEN, 'utf8')) as Record<string, string>;
    for (const unit of ['window', 'section', 'page'] as const) {
      const on = await withConfig(engine, { ...ANY_SIZE, [KEY]: unit }, () => mcpCall(engine, 'search', { query: 'renewal fee' }));
      expect(long(on.rows).delivered).toEqual({ unit, reason: 'long_page' });
      const ids = (bytes: string) => bytes.replace(/\\"chunk_id\\":\d+/g, '\\"chunk_id\\":0');
      expect(ids(on.bytes)).toBe(ids(want[`mcp-search:${unit}`]));
    }
    const page = await withConfig(engine, { ...ANY_SIZE, [KEY]: 'page' }, () => mcpCall(engine, 'search', { query: 'renewal fee' }));
    expect(String(long(page.rows).chunk_text)).toContain(DECIDING);
  });

  test('replay: section at the default threshold widens only the long hit; every other row is its off-path bytes', async () => {
    const off = await offCall('search', { query: 'renewal fee' });
    const on = await withConfig(engine, { [KEY]: 'section' }, () => mcpCall(engine, 'search', { query: 'renewal fee' }));
    expect(long(on.rows).delivered).toEqual({ unit: 'section', reason: 'long_page' });
    expect(on.rows.map(r => r.slug)).toEqual(expect.arrayContaining([MEDIUM_SLUG, 'notes/short-example']));
    for (const r of on.rows.filter(r => r.slug !== LONG_SLUG)) expect(JSON.stringify(r)).toBe(JSON.stringify(off.rows.find(o => o.slug === r.slug)));
    const lowered = await withConfig(engine, { ...ANY_SIZE, [KEY]: 'section', 'search.long_page_min_chars': '5000' }, () => mcpCall(engine, 'search', { query: 'renewal fee' }));
    expect(lowered.rows.find(r => r.slug === MEDIUM_SLUG)!.delivered).toEqual({ unit: 'section', reason: 'long_page' });
  });

  test('the cap path and explicit chunk/window units are byte-identical with the key on', async () => {
    for (const params of [{ token_budget: 4000 }, { return_unit: 'chunk' }, { return_unit: 'window' }]) {
      const call = { query: 'renewal fee', ...params };
      const off = await offCall('search', call);
      expect((await withConfig(engine, { [KEY]: 'section' }, () => mcpCall(engine, 'search', call))).bytes).toBe(off.bytes);
    }
  });

  test('snippet_chars 300: the widened section survives whole with delivered {unit, reason}; every other row is cut to 300 exactly as with the key off and marks delivered {truncated}', async () => {
    const off = await offCall('search', { query: 'renewal fee', snippet_chars: 300 });
    const [on, full] = await withConfig(engine, { [KEY]: 'section' }, async () => [
      await mcpCall(engine, 'search', { query: 'renewal fee', snippet_chars: 300 }),
      await mcpCall(engine, 'search', { query: 'renewal fee' }),
    ]);
    const widened = long(on.rows);
    expect(widened.delivered).toEqual({ unit: 'section', reason: 'long_page' });
    expect(widened.chunk_text).toBe(long(full.rows).chunk_text);
    expect(String(widened.chunk_text).length).toBeGreaterThan(300);
    for (const r of on.rows.filter(r => r.slug !== LONG_SLUG)) {
      const { delivered, ...rest } = r;
      expect(JSON.stringify(rest)).toBe(JSON.stringify(off.rows.find(o => o.slug === r.slug)));
      expect(delivered).toEqual(String(r.chunk_text).includes('[truncated ') ? { truncated: true } : undefined);
    }
    expect(on.rows.some(r => r.slug !== LONG_SLUG && String(r.chunk_text).includes('[truncated '))).toBe(true);
  });

  test('global window wins over the long-page section; explicit budget keeps it off; over budget keeps the chunk', async () => {
    const pick = (rows: unknown) => (rows as Array<SearchResult & { delivered?: { unit: string; reason?: string } }>).find(r => r.slug === LONG_SLUG)!;
    const global = await withConfig(engine, { 'search.return_unit': 'window', [KEY]: 'section' }, () => opCall(engine, 'search', { query: 'renewal fee' }));
    expect(pick(global.result).delivered).toEqual(expect.objectContaining({ unit: 'window' }));
    expect(pick(global.result).delivered?.reason).toBeUndefined();
    const budget = await withConfig(engine, { [KEY]: 'section' }, () => opCall(engine, 'search', { query: 'renewal fee', token_budget: 4000 }));
    expect(pick(budget.result).delivered?.reason).not.toBe('long_page');
    const over = await withConfig(engine, { [KEY]: 'section', 'search.return_budget_conversation': '40' }, () => mcpCall(engine, 'search', { query: 'renewal fee' }));
    expect(long(over.rows).delivered).toEqual({ unit: 'chunk', reason: 'long_page_chunk' });
  });

  test('recall and queryless assemble_evidence are unchanged with the key on', async () => {
    const capture = async () => {
      const page = await engine.getPage(LONG_SLUG);
      const [chunk] = await engine.executeRaw<{ id: number }>(`SELECT id FROM content_chunks WHERE page_id = $1 ORDER BY chunk_index LIMIT 1`, [page!.id]);
      return {
        recall: (await mcpCall(engine, 'recall', { query: 'renewal fee' })).bytes,
        assembled: JSON.stringify(await assembleEvidenceForHits(engine, { hits: [{ source_id: 'default', slug: LONG_SLUG, chunk_id: chunk.id }], return_unit: 'auto', caller: { remote: true } })),
      };
    };
    const off = await withConfig(engine, { [KEY]: 'off' }, capture);
    expect(await withConfig(engine, { [KEY]: 'section' }, capture)).toEqual(off);
  });

  test('instruction content (d5b names-row references, F4 governing rule) reads from Postgres config', async () => {
    expect(await readInstructionContent(engine)).toEqual({ references: { namesRow: true, records: false }, governingRule: 'in_effect' });
    const content = await withConfig(engine, { 'entity.names_references': 'false', 'entity.record_types': 'contract', 'mcp.instructions_governing_rule': 'newest' }, () => readInstructionContent(engine));
    expect(content).toEqual({ references: { namesRow: false, records: true }, governingRule: 'newest' });
    const text = buildMcpInstructions(content);
    expect(text).toContain('a `names` row lists `records` by type.');
    expect(text).toContain('For what is true now, prefer the newest governing source');
  });
});
