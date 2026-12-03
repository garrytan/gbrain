/**
 * scripts/engine-pregate.ts: the two rules its nightly report depends on.
 *
 * 1. Protects: a verb check is never credited as a pass when its call refused, and only the one fence case written
 *    for remote callers is an expected difference, and only over the trusted CLI.
 *    Regression: a misaligned call record or a broad name match would hide a real refusal or difference.
 * 2. Protects: the embedding proxy sends only cache misses to the local model, which is what keeps a run at $0.
 *    Regression: a proxy that forwards every request would re-embed the corpus each night.
 * 3. Protects: the stored baseline matches the sample the nightly workflow draws (same dataset hash, same questions
 *    per type) and holds every metric for every arm of the engines it compares.
 *    Regression: a workflow edit that changes the sample would compare the night's numbers with another sample's.
 * 4. Protects: a question that timed out is waited for before the next restore, and the Rust check fails when this
 *    run's build failed, even if the cache restored an addon an older commit built.
 *    Regression: an overlapping restore would corrupt later scores; a stale addon would pass a broken build.
 * 5. Protects: a delta is shown only against a baseline of the same sample, a partial baseline refresh keeps the
 *    engines it did not measure, and the report names the embedding endpoint without user information or query.
 *    Regression: deltas against other questions, a baseline that loses Postgres, or a credential in report.json.
 * 6. Protects: the scratch brains are created outside the gbrain checkout, where gbrain init accepts them.
 *    Regression: a work directory under the report directory makes every init refuse with local_conflict.
 * 7. Protects: a run with a failed question gets no delta and never replaces the baseline, the proxy refuses a model
 *    whose vectors it does not hold, and no provider key or embedding override reaches the in-process search.
 *    The proxy keeps a connection open longer than the gateway's 60 s embedding wait.
 *    Regression: survivor-only means read as an improvement, wrong-model vectors, benchmark text sent to a paid API,
 *    or a slow cache-miss batch cut off by Bun's 10 s idle default.
 * Existing coverage: none; the script is new and runs only in the nightly workflow. No production seam is added.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { PAID_ENV, PROXY_IDLE_S, baselineFor, classifyCases, lmeComplete, compareToBaseline, endpointLabel, nextBaseline, settlesWithin, workParent, startEmbedProxy, type BaselineFile, type EmbedCacheLike } from '../../scripts/engine-pregate.ts';
import { CONFORMANCE_CASES } from '../../src/core/verbs/conformance-fixtures.ts';

const fence = CONFORMANCE_CASES.find(c => /never leaks private facts to remote callers/.test(c.name))!;
const other = CONFORMANCE_CASES.find(c => c !== fence)!;

describe('classifyCases', () => {
  test('a failed case whose call refused is a refusal with the error text, never a pass', () => {
    const rows = classifyCases(
      [{ name: 'tools/list advertises recall', verb: 'recall', status: 'pass', detail: '' },
        { name: other.name, verb: other.verb, status: 'fail', detail: 'expected ok' }],
      [{ name: 'x', isError: true, text: JSON.stringify({ error: 'engine_capability_missing', message: 'no raw_sql' }) }],
      'mcp');
    expect(rows.map(r => r.status)).toEqual(['pass', 'refuse']);
    expect(rows[1].detail).toContain('engine_capability_missing');
  });

  test('the fence case is an expected difference over the CLI and a plain difference over MCP', () => {
    const results = [{ name: fence.name, verb: fence.verb, status: 'fail', detail: 'card.open_threads: must not contain "PRIVATE-SENTINEL"' }];
    const call = [{ name: 'entity', isError: false, text: '{}' }];
    const cli = classifyCases(results, call, 'cli')[0];
    expect(cli.status).toBe('expected-difference');
    expect(cli.detail).toStartWith('CLI transport is trusted');
    expect(classifyCases(results, call, 'mcp')[0].status).toBe('differ');
  });

  test('the fence case over the CLI stays a difference when it fails for any other reason', () => {
    const results = [{ name: fence.name, verb: fence.verb, status: 'fail', detail: 'response is not JSON' }];
    expect(classifyCases(results, [{ name: 'entity', isError: false, text: 'invalid' }], 'cli')[0].status).toBe('differ');
  });

  test('any other failing CLI case stays a difference', () => {
    const row = classifyCases([{ name: other.name, verb: other.verb, status: 'fail', detail: 'wrong shape' }], [{ name: 'y', isError: false, text: '{}' }], 'cli')[0];
    expect(row.status).toBe('differ');
  });
});

describe('startEmbedProxy', () => {
  test('answers cached texts locally and sends only misses upstream', async () => {
    const sent: string[][] = [];
    const upstream = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      async fetch(req) {
        const body = (await req.json()) as { input: string[] };
        sent.push(body.input);
        return Response.json({ data: body.input.map((_, index) => ({ index, embedding: [index + 0.5] })) });
      },
    });
    const store = new Map<string, number[]>([['cached', [9]]]);
    const cache: EmbedCacheLike = { get: t => store.get(t) ?? null, put: (t, v) => { store.set(t, v); }, stats: { hits: 0, misses: 0, inserts: 0 } };
    const proxy = startEmbedProxy(`http://127.0.0.1:${upstream.port}/v1`, cache);
    try {
      const post = async (input: string[]) => (await (await fetch(`${proxy.url}/embeddings`, { method: 'POST', body: JSON.stringify({ model: 'm', input }) })).json()) as { data: Array<{ embedding: number[] }> };
      const first = await post(['cached', 'new']);
      expect(first.data.map(d => d.embedding)).toEqual([[9], [0.5]]);
      await post(['cached', 'new']);
      expect(sent).toEqual([['new']]);
      expect(proxy.misses()).toBe(1);
    } finally {
      proxy.stop();
      upstream.stop(true);
    }
  });

  test('refuses a model it does not serve and never asks upstream for it', async () => {
    let calls = 0;
    const upstream = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch() { calls++; return Response.json({ data: [] }); } });
    const cache: EmbedCacheLike = { get: () => [1], put: () => {}, stats: { hits: 0, misses: 0, inserts: 0 } };
    const proxy = startEmbedProxy(`http://127.0.0.1:${upstream.port}/v1`, cache, 'all-minilm');
    try {
      const post = (model: string) => fetch(`${proxy.url}/embeddings`, { method: 'POST', body: JSON.stringify({ model, input: ['x'] }) });
      expect((await post('nomic-embed-text')).status).toBe(400);
      expect((await post('all-minilm')).status).toBe(200);
      expect((await post('all-minilm:latest')).status).toBe(200);
      expect(calls).toBe(0);
    } finally {
      proxy.stop();
      upstream.stop(true);
    }
  });
});

describe('run completeness and paid-provider environment', () => {
  const arms = { keyword: { p_at_5: 0.2, r_at_5: 1, mrr: 1, ndcg_at_5: 1 } };
  test('the proxy waits longer than the gateway does for an embedding', () => {
    expect(PROXY_IDLE_S).toBeGreaterThan(60);
    expect(PROXY_IDLE_S).toBeLessThanOrEqual(255);
  });

  test('a run with a failed question is not complete', () => {
    expect(lmeComplete({ questions: 2, errors: 0, arms })).toBe(true);
    expect(lmeComplete({ questions: 2, errors: 1, arms })).toBe(false);
    expect(lmeComplete({ questions: 0, errors: 0, arms })).toBe(false);
    expect(lmeComplete({ questions: 2, errors: 0, arms: {} })).toBe(false);
  });

  test('matches provider keys and embedding overrides, not the local endpoint or database', () => {
    for (const k of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'VOYAGE_API_KEY', 'GBRAIN_EMBEDDING_MODEL', 'GBRAIN_EMBEDDING_DIMENSIONS', 'AWS_SECRET_ACCESS_KEY', 'HF_API_TOKEN']) expect(PAID_ENV.test(k)).toBe(true);
    for (const k of ['OLLAMA_BASE_URL', 'DATABASE_URL', 'PATH', 'GBRAIN_HOME', 'RUNNER_TEMP']) expect(PAID_ENV.test(k)).toBe(false);
  });

  test('the search has no timeout of its own, so the question drain waits for the search itself', () => {
    const src = readFileSync(new URL('../../scripts/engine-pregate.ts', import.meta.url), 'utf8');
    expect(src).not.toContain("'search');");
    expect(src).toContain('withTimeout(pending, QUESTION_TIMEOUT_MS');
    expect(src).toContain('idleTimeout: PROXY_IDLE_S');
    expect(src).toContain('signal: AbortSignal.timeout((PROXY_IDLE_S - 10) * 1000)');
    expect(src).not.toMatch(/DROP DATABASE IF EXISTS[^\n]*\n\s*await admin\.unsafe\(`CREATE DATABASE/);
  });
});

describe('scripts/engine-pregate-baseline.json', () => {
  const base = JSON.parse(readFileSync(new URL('../../scripts/engine-pregate-baseline.json', import.meta.url), 'utf8'));
  const workflow = readFileSync(new URL('../../.github/workflows/engine-pregate-nightly.yml', import.meta.url), 'utf8');

  test('records the same sample the nightly workflow draws', () => {
    expect(base.schema).toBe('engine-pregate-baseline/1');
    expect(workflow).toContain(`LME_S_SHA256: ${base.sample.dataset_sha256}`);
    expect(workflow).toContain(`PER_TYPE: \${{ inputs.per_type || '${base.sample.per_type}' }}`);
    expect(base.sample.questions).toBe(base.sample.per_type * 6);
  });

  test('holds all four metrics for every arm of PGLite and Postgres', () => {
    for (const engine of ['pglite', 'postgres']) {
      const cmp = compareToBaseline(base.engines[engine], base.engines[engine]);
      for (const arm of ['keyword', 'vector', 'hybrid']) {
        for (const k of ['p_at_5', 'r_at_5', 'mrr', 'ndcg_at_5']) {
          expect(base.engines[engine][arm][k]).toBeGreaterThanOrEqual(0);
          expect(base.engines[engine][arm][k]).toBeLessThanOrEqual(1);
          expect((cmp as any)[arm][k].delta).toBe(0);
        }
      }
    }
  });
});

describe('timeouts and the Rust build check', () => {
  test('settlesWithin reports whether a question finished within the wait', async () => {
    expect(await settlesWithin(Promise.resolve(1), 50)).toBe(true);
    expect(await settlesWithin(Promise.reject(new Error('x')), 50)).toBe(true);
    expect(await settlesWithin(new Promise(() => {}), 20)).toBe(false);
  });

  test('the workflow removes a cached addon before the build and fails unless this run built it', () => {
    const wf = readFileSync(new URL('../../.github/workflows/engine-pregate-nightly.yml', import.meta.url), 'utf8');
    const remove = wf.indexOf('rm -rf rust/target/addon');
    const build = wf.indexOf('run: bun run rust:build');
    expect(remove).toBeGreaterThan(wf.indexOf('rust/target\n'));
    expect(remove).toBeLessThan(build);
    expect(wf).toContain('id: rustbuild');
    expect(wf).toContain('BUILD_OUTCOME: ${{ steps.rustbuild.outcome }}');
    expect(wf).toContain('[ "$BUILD_OUTCOME" != "success" ]');
  });
});

describe('baseline sample and report endpoint', () => {
  const sample = { dataset_sha256: 'abc', per_type: 8, seed: 42, questions: 48 };
  const m = { p_at_5: 0.3, r_at_5: 0.9, mrr: 0.8, ndcg_at_5: 0.8 };
  const file: BaselineFile = { schema: 'engine-pregate-baseline/1', recorded: {}, sample, engines: { pglite: { keyword: m }, postgres: { keyword: m } } };

  test('a baseline of another sample gives no comparison', () => {
    expect(baselineFor(file, sample, 'pglite')).toEqual({ keyword: m });
    expect(baselineFor(file, { ...sample, per_type: 2, questions: 12 }, 'pglite')).toBeUndefined();
    expect(compareToBaseline({ keyword: m }, baselineFor(file, { ...sample, seed: 7 }, 'pglite')).keyword!.p_at_5!.delta).toBeNull();
  });

  test('a partial refresh keeps the engines it did not measure, only on the same sample', () => {
    const fresh = { pglite: { keyword: { ...m, p_at_5: 0.4 } } };
    expect(Object.keys(nextBaseline(file, {}, sample, fresh).engines).sort()).toEqual(['pglite', 'postgres']);
    expect(nextBaseline(file, {}, sample, fresh).engines.pglite!.keyword!.p_at_5).toBe(0.4);
    expect(Object.keys(nextBaseline(file, {}, { ...sample, seed: 7 }, fresh).engines)).toEqual(['pglite']);
  });

  test('the endpoint label drops user information, path and query', () => {
    expect(endpointLabel('http://user:secret@host.example:8443/v1?token=x')).toBe('http://host.example:8443');
    expect(endpointLabel('http://localhost:11434/v1')).toBe('http://localhost:11434');
  });
});

describe('workParent', () => {
  test('puts the scratch brains outside any Git worktree', () => {
    expect(workParent({ RUNNER_TEMP: '/runner/_temp' })).toBe('/runner/_temp');
    const dir = workParent({});
    const git = Bun.spawnSync(['git', '-C', dir, 'rev-parse', '--show-toplevel']);
    expect(git.exitCode).not.toBe(0);
  });
});
