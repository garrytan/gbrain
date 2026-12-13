/**
 * C1 carry parity: an embedded import, then vector and hybrid search, on every arm (PGLite always; Postgres with
 * DATABASE_URL; Rust through test/engine-parity/harness.ts), with a deterministic embedding provider.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: `gbrain import` of pages with embeddings writes the same chunk rows, the same vectors, the same model
 *    label per chunk and the same page embedding signature on every engine; vector search, the `query` and `search`
 *    operations (MCP envelope, CLI JSON and CLI text with printed scores) then answer the same bytes. The model label
 *    of a chunk is the gateway's model, not the config `embedding_model`, when the two differ. One chunk whose vector
 *    the store refuses stops the page's write inside the import transaction, and the rows end the same on every arm.
 *  - Regression: import passes its resolved write column (`embeddingColumn`, from stampEmbeddingInputs) on the chunk
 *    write, and the Rust member refused that option, so every embedded import on a Rust brain stopped on
 *    engine_capability_missing "upsertChunks (option embeddingColumn)". The member now serves the option when it names
 *    the store's one column (`embedding`) with the model the store records; any other column still refuses with the
 *    same detail.
 *  - Why existing coverage misses it: the import parity files import with --no-embed or write chunks directly, so the
 *    write column was never passed to the Rust member.
 *  - Seam: the embedding transport (`__setEmbedTransportForTests`), which returns a bag-of-words vector of the input.
 *    Real engines, the real import command, the real search operations.
 *
 * Strict: a typed `engine_capability_missing` in a parity case is a failure, not an accepted Rust refusal.
 */
import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { __setEmbedTransportForTests, configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { currentEmbeddingSignature } from '../../src/core/embedding.ts';
import { runImport } from '../../src/commands/import.ts';
import { hybridSearch } from '../../src/core/search/hybrid.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { operations } from '../../src/core/operations.ts';
import { formatResult, makeContext, normalizeLocalResult } from '../../src/cli/main.ts';
import { fnv1a } from '../../src/eval/deterministic-embed.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';

const { parityTest, arms, resetArm } = parityArms(testBackends());

const DIMS = 1536;
const GATEWAY_MODEL = 'openai:text-embedding-3-small';
const CONFIG_MODEL = 'openai:text-embedding-3-large';
const roots: string[] = [];
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

const PAGES: Record<string, string> = {
  'notes/rivers': '---\ntype: note\ntitle: Rivers\n---\n\nRivers carry water and silt to the sea. The delta grows where the river slows.\n',
  'notes/mountains': '---\ntype: note\ntitle: Mountains\n---\n\nMountains rise where plates meet. Snow on the peaks feeds the rivers below.\n',
  'notes/kitchens': '---\ntype: note\ntitle: Kitchens\n---\n\nA kitchen needs a stove, a sink and a sharp knife. Bread rises in a warm oven.\n',
};
/** A provider width the stores refuse: every store keeps 1536-wide vectors (the gateway screens degenerate vectors first). */
const NARROW = 8;
const STATES = ['embedded', 'pending', 'keyword_only', 'quarantined', 'empty', 'deleted_page_chunks', 'chunkless_healable'] as const;

/** A unit bag-of-words vector of the text: a word adds 1 at fnv1a(word) mod DIMS. */
function bagOfWords(text: string): number[] {
  const v = new Array<number>(DIMS).fill(0);
  for (const word of text.toLowerCase().match(/[a-z]+/g) ?? []) v[fnv1a(word) % DIMS] += 1;
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map(x => x / norm);
}

/** Runs `fn` with a gateway whose embedding provider is the bag-of-words stub; `sent` collects every input. */
async function withStub<T>(fn: (sent: string[]) => Promise<T>, dims = DIMS): Promise<T> {
  configureGateway({ embedding_model: GATEWAY_MODEL, embedding_dimensions: dims, env: { OPENAI_API_KEY: 'test-key' } });
  const sent: string[] = [];
  __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
    sent.push(...values);
    return { values, usage: { tokens: values.length }, warnings: [], embeddings: values.map(v => bagOfWords(v).slice(0, dims).map((x, i, a) => (a.some(y => y !== 0) ? x : i === 0 ? 1 : 0))) };
  }) as never);
  try {
    return await fn(sent);
  } catch (error) {
    // Strict: a typed refusal here is a parity failure, not an accepted Rust stop.
    const e = error as { code?: unknown; message?: string };
    if (e?.code === 'engine_capability_missing') throw new Error(`typed refusal is a parity failure: ${e.message}`);
    throw error;
  } finally {
    __setEmbedTransportForTests(null);
    resetGateway();
  }
}

function writeTree(pages: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-c1-import-embeddings-'));
  roots.push(root);
  for (const [slug, body] of Object.entries(pages)) {
    mkdirSync(join(root, slug.split('/')[0]!), { recursive: true });
    writeFileSync(join(root, `${slug}.md`), body);
  }
  return root;
}

/** Serial ids and instants masked; every other byte is kept. */
const mask = (text: string) => text
  .replace(/("(?:id|chunk_id|page_id)"\s*:\s*)\d+/g, '$1<id>')
  .replace(/\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d+)?Z)?/g, m => m.replace(/\d/g, 'd'));

/** The stored chunk bookkeeping of each page, read through typed members. */
async function stored(engine: BrainEngine, slugs: readonly string[]) {
  const out: Record<string, unknown> = {};
  for (const slug of slugs) {
    const chunks = await engine.getChunks(slug, { sourceId: 'default', includeEmbedding: true });
    out[slug] = chunks.map(c => ({
      chunk_index: c.chunk_index, chunk_text: c.chunk_text, model: c.model, embedded: c.embedded_at !== null,
      vector: c.embedding ? Array.from(c.embedding) : null,
    }));
    out[`${slug}#reuse`] = (await engine.getChunkReuseRows(slug, { sourceId: 'default' }))
      .sort((x, y) => x.chunk_index - y.chunk_index)
      .map(r => ({ chunk_index: r.chunk_index, unembedded: r.unembedded, text_only: r.text_only, input_hash: r.embedding_input_hash }));
  }
  out.states = (await engine.listEmbeddingStateRows({ states: STATES, limit: 50, purgeWindowHours: 24 }))
    .map(r => ({ slug: r.slug, state: r.state, chunks: r.chunks, bytes: r.bytes, skip: r.embed_skip_reason, quarantine: r.quarantine_reason }))
    .sort((x, y) => x.slug.localeCompare(y.slug));
  return out;
}

async function cliQuery(engine: BrainEngine, name: 'query' | 'search', params: Record<string, unknown>) {
  const op = operations.find(o => o.name === name)!;
  const ctx = await makeContext(engine, params, op);
  const result = normalizeLocalResult(await op.handler(ctx, params));
  return { json: mask(formatResult(name, result, { ...params, json: true })), text: mask(formatResult(name, result, params)) };
}

async function mcpQuery(engine: BrainEngine, backend: string, name: 'query' | 'search', params: Record<string, unknown>) {
  const got = await dispatchToolCall(engine, name, params, { remote: true, transport: 'stdio', sourceId: 'default', config: { engine: backend } } as never);
  return mask(JSON.stringify(got));
}

/** Imports `pages` under the stub provider in a fresh GBRAIN_HOME and returns the import's counts and failures. */
async function importTree(engine: BrainEngine, pages: Record<string, string>) {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-c1-import-embeddings-home-'));
  roots.push(home);
  return withEnv({ GBRAIN_HOME: home, GBRAIN_BACKUP_CHECK: 'off', GBRAIN_NO_ONBOARD_NUDGE: '1' }, async () => {
    const r = await runImport(engine, [writeTree(pages), '--json']);
    return { imported: r.imported, errors: r.errors, failures: mask(JSON.stringify((r as { failures?: unknown }).failures ?? null)).replace(/\/[^"]*gbrain-c1-import-embeddings-[A-Za-z0-9]+/g, '<root>') };
  });
}

const QUERY = 'where do rivers meet the sea';

parityTest('an embedded import stores the same chunks, vectors, model labels and signature; vector and hybrid search answer the same order and scores', {
  methods: ['getChunks', 'getChunkReuseRows', 'listEmbeddingStateRows', 'searchVector', 'invalidateStaleSignatureEmbeddings'],
  timeout: 180_000,
}, async (engine) => withStub(async (sent) => {
  const imported = await importTree(engine, PAGES);
  const rows = await stored(engine, Object.keys(PAGES));
  const vector = (await engine.searchVector(new Float32Array(bagOfWords(QUERY)), { limit: 10 }))
    .map(r => ({ slug: r.slug, chunk_index: r.chunk_index, score: r.score }));
  // The hybrid search the query and search operations run, printed the way the CLI prints a result list.
  const hybrid = normalizeLocalResult(await hybridSearch(engine, QUERY, { limit: 5 }));
  const keyword = normalizeLocalResult(await hybridSearch(engine, 'rivers', { limit: 5 }));
  const printed = {
    hybrid: { json: mask(formatResult('query', hybrid, { json: true })), text: mask(formatResult('query', hybrid, {})) },
    keyword: { json: mask(formatResult('search', keyword, { json: true })), text: mask(formatResult('search', keyword, {})) },
  };
  expect((rows['notes/rivers'] as Array<{ model: string; embedded: boolean }>).map(c => [c.model, c.embedded])).toEqual([[GATEWAY_MODEL, true]]);
  expect(vector.map(r => r.slug)).toEqual(['notes/mountains', 'notes/rivers', 'notes/kitchens']);
  // The page signature the import stamped is the current one on every page: none differs from it, all differ from another.
  const signature = currentEmbeddingSignature()!;
  const sameSignature = await engine.invalidateStaleSignatureEmbeddings({ signature });
  const otherSignature = await engine.invalidateStaleSignatureEmbeddings({ signature: `${signature}-other` });
  expect({ sameSignature, otherSignature }).toEqual({ sameSignature: 0, otherSignature: 3 });
  return { imported, sent: [...sent].sort(), rows, vector, printed, sameSignature, otherSignature };
}));

/**
 * The query and search operations end to end (CLI JSON, CLI text with printed scores, MCP envelope) after the same
 * embedded import: the SQL arms answer the same bytes. The Rust arm imports and searches (the parity case above), and
 * its operations stop on the next named refusals, which this case pins without chasing them:
 *  - the CLI operations and the remote MCP query read page trust (`readPageTrustRows`, pages capability) to stamp the
 *    results (src/core/eligibility/stamp.ts loadPageTrust), a store member the Rust engine does not serve yet;
 *  - the remote MCP search reads alias canonicals (`aliasCanonicalRefs`, pages capability) under the page policy of
 *    the stdio caller's record, which that member sends without the caller tiers, so the policy check refuses it. Its
 *    whole envelope is pinned below.
 * The remote MCP query's vector read and the remote MCP search's backlink counts (for the stdio caller's record) are
 * served, as test/engine-parity/c1-carry-caller-vector-search.test.ts and c1-carry-caller-backlink-counts.test.ts pin.
 */
test('query and search operations: the same envelopes on the SQL arms; the Rust arm stops on named refusals', async () => {
  const texts = new Map<string, string>();
  for (const arm of arms()) {
    await resetArm(arm);
    await withStub(async () => {
      await importTree(arm.engine, PAGES);
      const home = mkdtempSync(join(tmpdir(), 'gbrain-c1-import-embeddings-home-'));
      roots.push(home);
      await withEnv({ GBRAIN_HOME: home, GBRAIN_BACKUP_CHECK: 'off', GBRAIN_NO_ONBOARD_NUDGE: '1' }, async () => {
        const out: string[] = [];
        for (const [name, query] of [['query', QUERY], ['search', 'rivers']] as const) {
          const params = { query, limit: 5 };
          out.push(await mcpQuery(arm.engine, arm.backend, name, params));
          out.push(await cliQuery(arm.engine, name, params).then(r => JSON.stringify(r), (e: { code?: unknown; message?: string }) =>
            JSON.stringify({ thrown: { code: e.code ?? null, message: e.message ?? String(e) } })));
        }
        texts.set(arm.backend, out.join('\n'));
      });
    });
  }
  const rust = texts.get('rust');
  if (rust !== undefined) {
    texts.delete('rust');
    // Lines alternate: the MCP envelope (its text is the error body), then the CLI result or what it threw.
    const stops = rust.split('\n').map((line, i) => {
      const parsed = JSON.parse(line);
      const t = (i % 2 === 0 ? JSON.parse(parsed.content?.[0]?.text ?? '{}') : parsed.thrown) as { code?: unknown; message?: string } | undefined;
      return { code: t?.code, member: /does not support (\w+)/.exec(t?.message ?? '')?.[1] ?? t?.message, capability: /needs the (\w+) capability/.exec(t?.message ?? '')?.[1] ?? null };
    });
    const trust = { code: 'engine_capability_missing', member: 'readPageTrustRows', capability: 'pages' };
    expect(stops).toEqual([
      trust, trust,
      { code: 'engine_capability_missing', member: 'aliasCanonicalRefs', capability: 'pages' }, trust,
    ]);
    // The remote MCP search's refusal, byte for byte.
    const what = 'aliasCanonicalRefs (excludePrivate for a caller whose member pages, grants or lineage widen the policy)';
    expect(JSON.parse(rust.split('\n')[2]!)).toEqual({
      isError: true,
      content: [{ type: 'text', text: JSON.stringify({
        error: 'engine_capability_missing',
        code: 'engine_capability_missing',
        message: `This brain's engine does not support ${what} yet (it needs the pages capability), so nothing ran.`,
        suggestion: 'Run it on a pglite or postgres brain, or wait for a gbrain release whose Rust engine supports it.',
        docs: 'https://github.com/garrytan/gbrain/blob/master/docs/ENGINES.md#the-rust-engine-shell',
        detail: `member=${what} capability=pages outcome=none written=nothing`,
        reason: 'pages',
        docs_cmd: ['gbrain', 'errors', 'engine_capability_missing'],
        class: 'caller',
        retryable: false,
        contract_version: 1,
      }, null, 2) }],
    });
  }
  const [first, ...rest] = [...texts.entries()];
  expect(first).toBeDefined();
  for (const [backend, text] of rest) expect({ backend, text }).toEqual({ backend, text: first![1] });
  // The SQL envelopes carry results, not refusals.
  expect(first![1]).not.toContain('engine_capability_missing');
  expect(first![1]).not.toContain('"thrown"');
  expect(first![1]).toContain('notes/rivers');
});

parityTest('a chunk is labelled with the gateway model, not the config embedding_model, when the two differ', {
  methods: ['setConfig', 'getChunks', 'getChunkReuseRows', 'listEmbeddingStateRows'],
  timeout: 120_000,
}, async (engine) => withStub(async () => {
  await engine.setConfig('embedding_model', CONFIG_MODEL);
  const imported = await importTree(engine, { 'notes/rivers': PAGES['notes/rivers']! });
  const rows = await stored(engine, ['notes/rivers']);
  const models = (rows['notes/rivers'] as Array<{ model: string }>).map(c => c.model);
  expect(models).toEqual([GATEWAY_MODEL]);
  return { imported, rows, config: await engine.getConfig('embedding_model') };
}));

parityTest('a chunk vector the store refuses stops that page inside the import transaction; the rows end the same', {
  methods: ['getPage', 'getChunks', 'getChunkReuseRows', 'listEmbeddingStateRows'],
  timeout: 120_000,
}, async (engine) => {
  // The first import stores the page with 1536-wide vectors; the second sends an edited page whose one chunk's vector
  // the store refuses (8 wide), so the chunk write fails inside the page's import transaction.
  const first = await withStub(() => importTree(engine, { 'notes/rivers': PAGES['notes/rivers']! }));
  const edited = PAGES['notes/rivers']!.replace('to the sea', 'to the open sea');
  const second = await withStub(() => importTree(engine, { 'notes/rivers': edited }), NARROW);
  const rows = await stored(engine, ['notes/rivers']);
  const page = await engine.getPage('notes/rivers', { sourceId: 'default' });
  return { first, second, rows, page: page ? { title: page.title, truth: page.compiled_truth } : null };
});

const REFUSED = "This brain's engine does not support upsertChunks (option embeddingColumn) yet (it needs the chunks capability), so nothing ran.";

test('rust: upsertChunks serves embeddingColumn only for embedding with the recorded model; any other column refuses with the same detail', async () => {
  const arm = arms().find(a => a.backend === 'rust');
  if (!arm) return;
  await resetArm(arm);
  const engine = arm.engine;
  await withStub(async () => {
    await engine.putPage('notes/col', { type: 'note', title: 'Col', compiled_truth: 'column body', timeline: '' });
    const chunk = { chunk_index: 0, chunk_text: 'column body', chunk_source: 'compiled_truth' as const, embedding: new Float32Array(bagOfWords('column body')) };
    const attempt = (embeddingColumn: Record<string, unknown>) => engine.upsertChunks('notes/col', [{ ...chunk }], { embeddingColumn } as never)
      .then(() => 'served', (e: { code?: unknown; message?: string }) => ({ code: e.code, message: e.message }));
    const refused = { code: 'engine_capability_missing', message: REFUSED };
    expect(await attempt({ name: 'embedding_image', type: 'vector', dimensions: 1024, embeddingModel: '' })).toEqual(refused);
    expect(await attempt({ name: 'embedding', type: 'halfvec', dimensions: DIMS, embeddingModel: '' })).toEqual(refused);
    expect(await attempt({ name: 'embedding', type: 'vector', dimensions: DIMS, embeddingModel: CONFIG_MODEL })).toEqual(refused);
    expect(await engine.getChunks('notes/col', { sourceId: 'default', includeUnsealed: true })).toEqual([]);
    expect(await attempt({ name: 'embedding', type: 'vector', dimensions: DIMS, embeddingModel: GATEWAY_MODEL })).toBe('served');
    expect(await attempt({ name: 'embedding', type: 'vector', dimensions: DIMS, embeddingModel: '' })).toBe('served');
    const after = await engine.getChunks('notes/col', { sourceId: 'default', includeUnsealed: true });
    expect(after.map(c => [c.chunk_index, c.model])).toEqual([[0, GATEWAY_MODEL]]);
  });
});

if (rustArmRequested()) {
  test('rust arm tally', () => {
    expect(rustArmTally('test/engine-parity/c1-carry-import-embeddings.test.ts')).toEqual({ compared: 3, refused: 0, diverged: 0 });
  });
}
