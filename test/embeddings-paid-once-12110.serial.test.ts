/**
 * #12110: an embedding is paid for once. A stub provider behind HTTP counts every input it answered (billed), so each case
 * pins what a fault costs:
 *   - vectors of the wrong width stop the run after one request, on every bulk path, and the run says why;
 *   - one coordinate that is not a finite number costs that chunk only;
 *   - a retry, and the next run after a failure, send only the texts that have no vector yet.
 *
 * Serial: configures the process-global gateway. PGLite, and Postgres when DATABASE_URL is set.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import { runEmbedCore, _resetEmbedQuarantineForTest } from '../src/commands/embed.ts';
import { configureGateway, embed, embedQuery, resetGateway, withBudgetTracker } from '../src/core/ai/gateway.ts';
import { withAIInvocationGuard } from '../src/core/ai/invocation-guard.ts';
import { BudgetTracker } from '../src/core/budget/budget-tracker.ts';
import { EmbeddingZeroNormError } from '../src/core/ai/embedding-guard.ts';
import { embedBatchWithBackoff } from '../src/core/embed-retry.ts';
import { embedStaleForSource, embedStalePages } from '../src/core/embed-stale.ts';
import { embedStaleTakes } from '../src/core/embed-takes.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { importCodeFile, importFromContent } from '../src/core/import-file.ts';
import { isEmbeddingWidthError } from '../src/core/ai/embedding-answer-faults.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { embedSegmentedPage, readSegmentedEmbedPage } from '../src/core/page-body/segmented-embedding.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { segmentPage } from './helpers/segmented-chunks-fixture.ts';
import { testBackends } from './helpers/test-backends.ts';

const DIMS = 1536;
const MODEL = 'openai:text-embedding-3-large';
const SIGNATURE = `${MODEL}:${DIMS}`;

interface Answer { status?: number; error?: string; width?: number; narrow?: string; coordinate?: (text: string) => string | undefined; reverse?: boolean }
let answer: (inputs: string[], request: number) => Answer = () => ({});
let requests: string[][] = [];
/** Inputs of the requests the provider answered with vectors, usable or not. */
let billed: string[] = [];
let server: ReturnType<typeof Bun.serve>;

const tagOf = (text: string) => Number(/\d+/.exec(text)?.[0] ?? 0) + 1;

function respond(inputs: string[]): Response {
  requests.push(inputs);
  const { status = 200, error, width = DIMS, narrow, coordinate, reverse } = answer(inputs, requests.length);
  if (status !== 200) return Response.json({ error: { message: error ?? 'refused' } }, { status });
  billed.push(...inputs);
  const rows = inputs.map((text, index) => {
    const vector = Array.from({ length: text === narrow ? DIMS / 2 : width }, (_, i) => (i === 0 ? '1' : i === 1 ? String(tagOf(text)) : '0'));
    const odd = coordinate?.(text);
    if (odd !== undefined) vector[2] = odd;
    return `{"object":"embedding","index":${index},"embedding":[${vector.join(',')}]}`;
  });
  if (reverse) rows.reverse();
  return new Response(`{"object":"list","model":"m","data":[${rows.join(',')}],"usage":{"prompt_tokens":${inputs.length},"total_tokens":${inputs.length}}}`,
    { headers: { 'content-type': 'application/json' } });
}

function freshGateway(port = server.port): void {
  const url = `http://127.0.0.1:${port}/v1`;
  resetGateway();
  configureGateway({ embedding_model: MODEL, embedding_dimensions: DIMS, base_urls: { openai: url }, env: { OPENAI_API_KEY: 'sk-test-fake', OPENAI_BASE_URL: url } });
}

beforeAll(() => {
  server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: async req => respond(((await req.json()) as { input: string[] }).input) });
});
afterAll(() => { void server.stop(true); resetGateway(); });
beforeEach(() => {
  answer = () => ({}); requests = []; billed = []; _resetEmbedQuarantineForTest();
  freshGateway();
});
afterEach(() => { setSystemTime(); });

const texts = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `chunk ${from + i}`);
const tags = (vectors: ArrayLike<Float32Array | null>) => Array.from(vectors, v => v && v[1]);
const once = (inputs: string[]) => { expect(inputs.length).toBe(new Set(inputs).size); };
const RATE_LIMITED: Answer = { status: 429, error: 'Rate limit reached. Please try again in 1ms.' };

describe('#12110 gateway', () => {
  test('one request finds a wrong width while the calls beside it wait, and none of them is sent', async () => {
    answer = () => ({ width: DIMS / 2 });
    const results = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => embed(texts(7, i * 7))));
    expect(results.map(r => r.status)).toEqual(new Array(8).fill('rejected'));
    expect((results[7] as PromiseRejectedResult).reason.message).toContain(`returned ${DIMS / 2} but schema expects ${DIMS}`);
    expect(requests).toHaveLength(1);
  });

  test('the requests refused unsent cost nothing under a spend cap or a spend guard', async () => {
    answer = () => ({ width: DIMS / 2 });
    const tracker = new BudgetTracker({ maxCostUsd: 1, label: 'width' });
    const settled: (number | null)[] = [];
    await withBudgetTracker(tracker, () => withAIInvocationGuard(async () => ({ settle: async usage => { settled.push(usage && usage.inputTokens); } }),
      () => Promise.allSettled(Array.from({ length: 5 }, (_, i) => embed(texts(2, i * 2))))));
    expect(requests).toHaveLength(1);
    expect(settled.sort()).toEqual([0, 0, 0, 0, 2]);
    expect(tracker.totalSpent).toBeCloseTo(2 * 0.13 / 1_000_000, 12);
  });

  test('a repaired provider is asked again after five minutes, and a query is never held back', async () => {
    answer = () => ({ width: DIMS / 2 });
    await expect(embed(['chunk 1'])).rejects.toThrow('Embedding dim mismatch');
    answer = () => ({});
    await expect(embed(['chunk 2'])).rejects.toThrow('Embedding dim mismatch');
    expect(requests).toHaveLength(1);
    expect((await embedQuery('chunk 3'))[1]).toBe(4);
    setSystemTime(new Date(Date.now() + 5 * 60_000 + 1));
    expect(tags(await embed(['chunk 4']))).toEqual([5]);
  });

  test('one odd answer from a model that fits fails only its own request', async () => {
    answer = (_, request) => (request === 2 ? { width: DIMS / 2 } : {});
    await embed(['chunk 1']);
    const odd = await embed(['chunk 2']).then(() => undefined, (e: unknown) => e);
    expect(String(odd)).toContain(`returned ${DIMS / 2} but schema expects ${DIMS}`);
    expect(isEmbeddingWidthError(odd)).toBe(false);
    expect(tags(await embed(['chunk 3']))).toEqual([4]);
    expect(requests).toHaveLength(3);
  });

  test('a first answer with some vectors of the right width is not a wrong model', async () => {
    answer = () => ({ narrow: 'chunk 1' });
    const mixed = await embed(texts(2)).then(() => undefined, (e: unknown) => e);
    expect(isEmbeddingWidthError(mixed)).toBe(false);
    expect(tags(await embed(['chunk 2']))).toEqual([3]);
    expect(requests).toHaveLength(2);
  });

  test('calls that waited go out together once the width is known, also when the first request failed', async () => {
    answer = (_, request) => (request === 1 ? { status: 400, error: 'bad input' } : {});
    const results = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => embed(texts(2, i * 2))));
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(5);
    expect(requests).toHaveLength(6);
  });

  test('a first request that hangs holds the others back for five seconds, and later ones not at all', async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let asked = 0;
    const slow = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: async req => { const { input } = await req.json() as { input: string[] }; if (++asked === 1) await held; return respond(input); } });
    try {
      freshGateway(slow.port);
      const start = Date.now();
      const first = embed(['chunk 1']);
      expect(tags(await embed(['chunk 2']))).toEqual([3]);
      const waited = Date.now() - start;
      expect(waited).toBeGreaterThanOrEqual(4_900);
      expect(tags(await embed(['chunk 3']))).toEqual([4]);
      expect(Date.now() - start - waited).toBeLessThan(4_000);
      release();
      expect(tags(await first)).toEqual([2]);
    } finally { release(); void slow.stop(true); }
  }, 30_000);

  test('an aborted caller stops waiting for the first answer', async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const slow = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: async req => { const { input } = await req.json() as { input: string[] }; await held; return respond(input); } });
    try {
      freshGateway(slow.port);
      const first = embed(['chunk 1']);
      const abort = new AbortController();
      const second = embed(['chunk 2'], { abortSignal: abort.signal });
      abort.abort();
      await expect(second).rejects.toThrow();
      release();
      expect(tags(await first)).toEqual([2]);
    } finally { release(); void slow.stop(true); }
  });

  for (const coordinate of ['null', 'NaN', '-Infinity', '1e999', '"NaN"']) {
    test(`a ${coordinate} coordinate refuses its own input and keeps the rest of the paid answer in input order`, async () => {
      answer = () => ({ coordinate: text => (text === 'chunk 3' ? coordinate : undefined), reverse: true });
      const error = await embed(texts(6)).catch(e => e);
      expect(error).toBeInstanceOf(EmbeddingZeroNormError);
      expect(error.failures).toEqual([{ index: 3, reason: 'non_finite' }]);
      expect(tags(error.vectors)).toEqual([1, 2, 3, null, 5, 6]);
      expect(requests).toHaveLength(1);
    });
  }

  test('an answer with other faults still fails as a whole', async () => {
    answer = () => ({ coordinate: text => (text === 'chunk 1' ? '"abc"' : undefined) });
    await expect(embed(texts(3))).rejects.not.toBeInstanceOf(EmbeddingZeroNormError);
  });
});

describe('#12110 retries', () => {
  test('a rate limit in the middle resends only the texts without an answer', async () => {
    answer = (_, request) => (request === 2 ? RATE_LIMITED : {});
    const vectors = await embedBatchWithBackoff(texts(250));
    expect(tags(vectors)).toEqual(texts(250).map(tagOf));
    expect(requests.map(r => r.length)).toEqual([100, 100, 100, 50]);
    expect(billed).toEqual(texts(250));
  }, 30_000);

  test('a refused chunk before the rate limit is not sent again, and its index is right after it', async () => {
    answer = (_, request) => (request === 2 ? RATE_LIMITED : { coordinate: text => (text === 'chunk 7' || text === 'chunk 230' ? 'null' : undefined) });
    const error = await embedBatchWithBackoff(texts(250)).catch(e => e);
    expect(error).toBeInstanceOf(EmbeddingZeroNormError);
    expect(error.failures.map((f: { index: number }) => f.index)).toEqual([7, 230]);
    expect(tags(error.vectors)).toEqual(texts(250).map((t, i) => (i === 7 || i === 230 ? null : tagOf(t))));
    once(billed);
  }, 30_000);

  test('a refused chunk is counted once when everything after the rate limit is usable', async () => {
    answer = (_, request) => (request === 2 ? RATE_LIMITED : { coordinate: text => (text === 'chunk 7' ? 'null' : undefined) });
    const error = await embedBatchWithBackoff(texts(250)).catch(e => e);
    expect(error).toBeInstanceOf(EmbeddingZeroNormError);
    expect(error.failures).toEqual([{ index: 7, reason: 'non_finite' }]);
    expect(tags(error.vectors)).toEqual(texts(250).map((t, i) => (i === 7 ? null : tagOf(t))));
    once(billed);
  }, 30_000);
});

for (const kind of testBackends()) describe(`#12110 stored pages (${kind})`, () => {
  let engine: BrainEngine, close: (() => Promise<void>) | undefined;
  let stderr: ReturnType<typeof spyOn>[];
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({ embedding_dimensions: DIMS } as never); await engine.initSchema(); }
  }, 120_000);
  afterAll(async () => { if (close) await close(); else await engine.disconnect(); });
  beforeEach(async () => { await engine.executeRaw('DELETE FROM pages'); stderr = [spyOn(process.stderr, 'write').mockImplementation(() => true), spyOn(console, 'error').mockImplementation(() => {})]; });
  afterEach(() => { stderr.forEach(spy => spy.mockRestore()); });

  const said = () => stderr.flatMap(spy => spy.mock.calls.map((c: unknown[]) => String(c[0]))).join('\n');
  async function pages(count: number, chunks: number): Promise<string[]> {
    const slugs: string[] = [];
    for (let p = 0; p < count; p++) {
      const slug = `notes/paid-${p}`;
      await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `# ${slug}` });
      await installFixtureChunks(engine, slug, texts(chunks, p * chunks).map((chunk_text, chunk_index) => ({ chunk_index, chunk_text, chunk_source: 'compiled_truth' as const, token_count: 2 })));
      slugs.push(slug);
    }
    return slugs;
  }
  /** chunk text → the tag its stored vector carries (null: no vector). */
  async function stored(): Promise<Map<string, number | null>> {
    const rows = await engine.executeRaw<{ chunk_text: string; embedding: string | null }>('SELECT chunk_text, embedding::text AS embedding FROM content_chunks');
    return new Map(rows.map(r => [r.chunk_text, r.embedding === null ? null : Number(r.embedding.slice(1).split(',')[1])]));
  }
  async function expectStored(missing: string[] = []): Promise<void> {
    for (const [text, tag] of await stored()) expect([text, tag]).toEqual([text, missing.includes(text) ? null : tagOf(text)]);
  }

  describe('wrong width', () => {
    beforeEach(() => { answer = () => ({ width: DIMS / 2 }); });

    for (const mode of ['stale', 'all'] as const) {
      test(`embed --${mode} over 12 pages stops after one request and says why`, async () => {
        await pages(12, 7);
        const result = await runEmbedCore(engine, { [mode]: true, quiet: true });
        expect(requests).toHaveLength(1);
        expect(result.reason).toBe('wrong_width');
        expect(result.failures).toBeGreaterThan(0);
        expect(result.failure_samples[0]).toContain('Embedding dim mismatch');
        expect(said().match(/\[embed\] stopped: /g)).toHaveLength(1);
        expect(said()).toContain('gbrain migrate --embedding-model');
        expect([...(await stored()).values()].every(tag => tag === null)).toBe(true);
      }, 60_000);
    }

    test('embed --slugs, the backfill drain and a phase\'s own pages stop too', async () => {
      const slugs = await pages(4, 3);
      const listed = await runEmbedCore(engine, { slugs, quiet: true });
      expect([requests.length, listed.reason, listed.pages_processed]).toEqual([1, 'wrong_width', 1]);
      freshGateway();
      const drained = await embedStaleForSource(engine, 'default', { embeddingSignature: SIGNATURE });
      expect(requests).toHaveLength(2);
      expect(drained).toMatchObject({ reason: 'wrong_width', complete: false, done: true, embedded: 0, remaining: 12 });
      freshGateway();
      expect(await embedStalePages(engine, slugs, 'default')).toMatchObject({ embedded: 0, reason: 'wrong_width' });
      expect(requests).toHaveLength(3);
    }, 60_000);

    test('claims stop after one request', async () => {
      const [slug] = await pages(1, 1);
      const page = (await engine.getPage(slug!, { sourceId: 'default' }))!;
      await engine.addTakesBatch(Array.from({ length: 6 }, (_, i) => ({ page_id: page.id, row_num: i + 1, claim: `claim ${i}`, kind: 'take' as const, holder: 'world', weight: 0.5 })) as never);
      const result = await embedStaleTakes(engine, { batchSize: 2 });
      expect(requests).toHaveLength(1);
      expect(result).toMatchObject({ embedded: 0, failures: 2, reason: 'wrong_width' });
    }, 60_000);

    test('an import saves every file and pays for one request', async () => {
      for (let i = 0; i < 4; i++) await importFromContent(engine, `notes/imported-${i}`, `# Note ${i}\n\nBody of note ${i}.`);
      expect(requests).toHaveLength(1);
      expect((await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM pages'))[0]!.n).toBe(4);
    }, 60_000);
  });

  test('one NaN coordinate leaves one chunk of the page without a vector', async () => {
    await pages(2, 20);
    answer = () => ({ coordinate: text => (text === 'chunk 11' ? 'null' : undefined) });
    const result = await runEmbedCore(engine, { stale: true, quiet: true });
    expect([result.embedded, result.failures]).toEqual([39, 1]);
    await expectStored(['chunk 11']);
    expect(billed).toHaveLength(40);
    once(billed);
  }, 60_000);

  for (const [path, run] of [
    ['embed --stale', (e: BrainEngine) => runEmbedCore(e, { stale: true, quiet: true })],
    ['embed <slug>', (e: BrainEngine) => runEmbedCore(e, { slug: 'notes/paid-0', quiet: true })],
    ['the backfill drain', (e: BrainEngine) => embedStaleForSource(e, 'default', { embeddingSignature: SIGNATURE })],
    ['a phase\'s own pages', (e: BrainEngine) => embedStalePages(e, ['notes/paid-0'], 'default', { embeddingSignature: SIGNATURE })],
  ] as const) {
    test(`${path}: a failure in the middle keeps what was paid for, and the next run buys only the rest`, async () => {
      await pages(1, 250);
      answer = (_, request) => (request === 2 ? { status: 401, error: 'key rejected' } : {});
      const first = await run(engine);
      expect(first.embedded).toBe(100);
      expect([...(await stored()).values()].filter(tag => tag !== null)).toHaveLength(100);
      const [page] = await engine.executeRaw<{ embedding_signature: string | null }>("SELECT embedding_signature FROM pages WHERE slug='notes/paid-0'");
      expect(page!.embedding_signature).toBeNull();
      const second = await run(engine);
      expect(second.embedded).toBe(150);
      await expectStored();
      expect([...billed].sort()).toEqual(texts(250).sort());
    }, 60_000);
  }

  test('a segmented page keeps the rows paid for before a failure, and a metered one books only those', async () => {
    await segmentPage(engine, 'notes/segmented', { generation: 1, bodyBytes: 4 * 1024 * 1024, occurrences: [{ id: 1, byteStart: 0, genFrom: 1, chunks: texts(250).map(text => ({ text: `${text} ${'word '.repeat(50)}` })) }] });
    const page = (await readSegmentedEmbedPage(engine, { sourceId: 'default', slug: 'notes/segmented' }))!;
    const spent = async () => Number((await engine.executeRaw<{ spent_usd: string }>('SELECT spent_usd FROM page_embedding_budget WHERE page_id=$1', [page.id]))[0]!.spent_usd);
    const embedFn = (inputs: string[]) => embedBatchWithBackoff(inputs);
    answer = (_, request) => (request === 2 ? { status: 401 } : {});
    expect(await embedSegmentedPage(engine, page, { embedFn, signature: SIGNATURE })).toMatchObject({ embedded: 100, complete: false, stopped: 'failed' });
    const partly = await spent();
    expect(await embedSegmentedPage(engine, page, { embedFn, signature: SIGNATURE })).toEqual({ embedded: 150, complete: true });
    expect(partly / await spent()).toBeCloseTo(100 / 250, 1);
    await expectStored();
    once(billed);

    await engine.executeRaw('UPDATE content_chunks SET embedding=NULL, embedded_at=NULL, embedding_input_hash=NULL');
    requests = []; billed = [];
    const drained = await embedStaleForSource(engine, 'default', { embeddingSignature: SIGNATURE });
    expect(drained).toMatchObject({ embedded: 100, failures: 150, remaining: 150, complete: false });
  }, 60_000);

  test('a bad chunk later in the page is isolated without sending the first hundred again', async () => {
    await pages(1, 120);
    answer = inputs => (inputs.includes('chunk 110') ? { status: 400, error: 'invalid input' } : {});
    const result = await runEmbedCore(engine, { stale: true, quiet: true });
    expect([result.embedded, result.failures]).toEqual([119, 1]);
    await expectStored(['chunk 110']);
    once(billed);
    expect(requests).toHaveLength(2 + 20);
  }, 60_000);

  test('claims answered before a failure keep their vectors', async () => {
    const [slug] = await pages(1, 1);
    const page = (await engine.getPage(slug!, { sourceId: 'default' }))!;
    await engine.addTakesBatch(texts(150).map((claim, i) => ({ page_id: page.id, row_num: i + 1, claim, kind: 'take' as const, holder: 'world', weight: 0.5 })) as never);
    answer = (_, request) => (request === 2 ? { status: 401 } : {});
    expect(await embedStaleTakes(engine, { batchSize: 150 })).toMatchObject({ embedded: 100, failures: 50 });
    expect(await embedStaleTakes(engine, { batchSize: 150 })).toMatchObject({ embedded: 50, failures: 0 });
    once(billed);
  }, 60_000);

  test('an imported note and a code file keep the vectors paid for before a failure', async () => {
    const body = Array.from({ length: 130 }, (_, i) => `## Part ${i}\n\n${`Sentence ${i} about topic ${i}. `.repeat(60)}`).join('\n\n');
    answer = (_, request) => (request === 2 ? { status: 401 } : {});
    await importFromContent(engine, 'notes/long', body);
    const embedded = async () => (await engine.executeRaw<{ n: number }>('SELECT count(embedding)::int AS n FROM content_chunks'))[0]!.n;
    expect(requests.length).toBe(2);
    expect(await embedded()).toBe(100);
    expect((await runEmbedCore(engine, { stale: true, quiet: true })).failures).toBe(0);
    once(billed);

    await engine.executeRaw('DELETE FROM pages');
    requests = []; billed = [];
    const code = Array.from({ length: 130 }, (_, i) => `export function part${i}(value: number): number {\n${Array.from({ length: 40 }, (_, j) => `  const step${i}x${j} = value * ${j} + ${i};`).join('\n')}\n  return value + ${i};\n}`).join('\n\n');
    await importCodeFile(engine, 'src/long.ts', code);
    expect(requests.length).toBe(2);
    expect(await embedded()).toBe(100);
  }, 120_000);
});
