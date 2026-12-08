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
 * 8. Protects: page slugs and text carry neither the dataset's session ids nor the word "answer", so search cannot find
 *    the gold pages by name; gold is mapped by a slug-to-session table that search never sees.
 *    Regression: an `answer_` session id in a slug lets keyword search match gold pages by name and reads high.
 * 9. Protects: a hybrid search that lost its vector arm is recorded as the keyword search it was and is never scored
 *    as hybrid; a degraded search is left out of the means.
 *    Regression: a fallback scored as hybrid hides a broken vector path behind keyword numbers.
 * 10. Protects: a baseline recorded with another embedding model, width, top-k or page naming gives no delta.
 *    Regression: numbers from another setup read as a gain or a loss.
 * 11. Protects: a timed-out question is cancelled, the loop goes on, and a hung cleanup step ends within its bound,
 *    so the report is always written.
 *    Regression: a hung search or database drop leaves the nightly run with no report.
 * 12. Protects: the admin password leaves the database URL (and so argv and config.json) and goes to PGPASSWORD; a
 *    `database` URL parameter cannot point init at another database; the embedding endpoint must be this machine.
 *    Regression: a password in `ps` output or report files, or benchmark text sent to a remote server.
 * 13. Protects: a gbrain call past its timeout is a recorded failure that stops that engine only; the other engines
 *     still run and the report is still written with their results.
 *     Regression: a killed call read as an answer (exit -1), or ~30 more calls each waiting out the full timeout.
 *     A child that cannot start rejects too, instead of an uncaught error that ends the run before the report.
 * 14. Protects: the Rust arm is selected the way gbrain selects it (config `engine: "rust"`, then `gbrain init`), and a
 *     Rust arm that never got a working brain is a visible FAIL that fails the workflow, never a quiet pass. Init only
 *     keeps the config, so a pass also needs the import smoke to write and read back, and retrieval to score a question.
 *     Regression: `gbrain init --rust` (no such flag) refused every night and the run still went green.
 * 15. Protects: a keyword search that finds nothing scores 0 and counts in the mean; it is not left out as degraded.
 *     Regression: hard questions dropped from the keyword mean read as a higher score.
 * 16. Protects: the dataset download is bounded, and the report upload does not depend on the hidden-path rule.
 *     Regression: a stalled download held the step for 30 minutes.
 * 17. Protects: a restore puts back a store file that changed in the same second at the same size; all of an engine's
 *     questions share one time budget and the run stops starting engines after its own budget, so the report is
 *     written inside the 90-minute step; the scratch directory is removed when the run throws.
 *     Regression: one question's writes leak into the next, a slow search on every question uses up the step with no
 *     report, or each failed run leaves its scratch brains on the machine.
 * 18. Protects: the Rust failure on master, an import refused for the missing persistence_journal capability, stays a
 *     FAIL but the report and the workflow error say in plain words that it is the known, expected gap.
 *     Regression: the known gap reads like a new break, or a note turns the failure into a pass.
 * 19. Protects: a sample the question budget cut short (stopped early, or fewer rows than questions) is incomplete, so
 *     it gets no delta and --write-baseline refuses it; every gbrain call ends by one run deadline, so slow calls that
 *     each stay under the per-call limit can not use up the step; a question counts as scored only with a scored arm,
 *     so a Rust run with no usable score fails retrieval.
 *     Regression: a cut-short sample stored as the full baseline, a run with no report, or a false green Rust check.
 * 20. Protects: Rust retrieval passes only with no error, no degraded arm and every arm scored on every question; the
 *     embedding proxy caches nothing from a response that is not exactly one finite vector of the expected width per
 *     input. Regression: one keyword score hides a broken vector path, or a malformed response poisons later nights.
 * 21. Protects: a snapshot restore whose file copy hangs is killed at its limit and stops that engine's run.
 *     Regression: a synchronous copy that never returns blocks the question timer too, so the step times out with no
 *     report and no Rust check.
 * Existing coverage: none; the script runs only in the nightly workflow. The one seam is snapshotBrain's optional
 * restore limit and copy program, which the workflow never sets.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ADMIN_DDL_TIMEOUT, ADMIN_DDL_TIMEOUT_MS, STORE_CLOSE_FAILED, withStore, adminDdl, ollamaModelDigest, snapshotBrain, type Brain } from '../../scripts/engine-pregate.ts';
import { LME_BUDGET_MS, RUN_BUDGET_MS, RUST_IMPORT_GAP, lmeBudgetMs, withWorkDir } from '../../scripts/engine-pregate.ts';
import { CALL_TIMEOUT_MS, RUN_DEADLINE_MS, baselineCandidates, callBudgetMs, lmeIncomplete, scoredCount } from '../../scripts/engine-pregate.ts';
import { allArmsCount, embedResponseProblem } from '../../scripts/engine-pregate.ts';
import { PAGE_NAMES, PAID_ENV, PROXY_IDLE_S, armOutcome, armScored, baselineFor, baselineMismatch, cleanup, databaseUrlFor, engineSettings, localEndpoint, pageName, runQuestions, sessionPages, classifyCases, lmeComplete, compareToBaseline, endpointLabel, nextBaseline, settlesWithin, workParent, startEmbedProxy, cachedVector, type BaselineFile, type EmbedCacheLike } from '../../scripts/engine-pregate.ts';
import { CLI_TIMEOUT, seedOutcome, checkEngines, meanMetrics, renderMarkdown, rustInitPlan, rustInitProblem, rustStatus, spawnBounded, stopOnTimeout, type EngineReport } from '../../scripts/engine-pregate.ts';
import { CONFORMANCE_CASES } from '../../src/core/verbs/conformance-fixtures.ts';
import { runCli as runGbrain } from '../helpers/cli-spawn.ts';

const fence = CONFORMANCE_CASES.find(c => /never leaks private facts to remote callers/.test(c.name))!;
const other = CONFORMANCE_CASES.find(c => c !== fence)!;

describe('classifyCases', () => {
  test('seedOutcome keeps why the entity seed failed, so the issue router can tell the known refusal from a new one', () => {
    const refusal = "engine_capability_missing: This brain's engine does not support putPage yet (it needs the pages capability), so nothing ran.";
    expect(seedOutcome([{ name: 'put_page', isError: false, text: '{"state":"committed"}' }])).toEqual({ seeded: true });
    expect(seedOutcome([{ name: 'put_page', isError: true, text: refusal }, { name: 'recall', isError: false, text: '{}' }])).toEqual({ seeded: false, seed_error: refusal });
    expect(seedOutcome([{ name: 'put_page', isError: true, text: 'x'.repeat(900) }]).seed_error).toHaveLength(500);
    expect(seedOutcome([{ name: 'recall', isError: false, text: '{}' }])).toEqual({ seeded: false, seed_error: 'no put_page seed call was recorded' });
    expect(seedOutcome([])).toEqual({ seeded: false, seed_error: 'no put_page seed call was recorded' });
  });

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

/** A Rust report with only the known gap, shaped like the real master run (run 47457037333). */
const knownGapRust = (): EngineReport => {
  const ok = { status: 'pass' as const, detail: '' };
  const gap = { status: 'refuse' as const, detail: "engine_capability_missing: This brain's engine does not support readLedgerSource yet (it needs the persistence_journal capability), so nothing ran." };
  const surface = { cases: [], seeded: true, ms: 1 };
  return { engine: 'rust', ran: true, init_path: 'p', init: ok, ms: 1, import_smoke: { import: gap, get: gap, search: gap, list: gap, pages_listed: null, ms: 1 }, verbs: { cli: surface, mcp: surface },
    lme: { questions: 48, scored: 0, answered: 1, scoreable: 40, all_arms: 0, errors: 1, first_error: `gbrain import: ${gap.detail}`, stopped_early: 'stopped after question 1: the engine refused the import', degraded: {}, arms: {}, ms: 1, vs_baseline: {} } };
};

const wholeLme = () => {
  const m = { p_at_5: 0.2, r_at_5: 1, mrr: 1, ndcg_at_5: 1 };
  const arms = { keyword: m, vector: m, hybrid: m };
  return { questions: 2, scored: 2, answered: 2, scoreable: 2, all_arms: 2, errors: 0, degraded: {}, arms, ms: 1, vs_baseline: compareToBaseline(arms, undefined) };
};

describe('startEmbedProxy', () => {
  test('caches nothing from a malformed upstream response: each index once, at the expected width, finite numbers', async () => {
    let reply: unknown = null;
    const upstream = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch() { return Response.json(reply); } });
    const store = new Map<string, number[]>();
    const cache: EmbedCacheLike = { get: t => store.get(t) ?? null, put: (t, v) => { store.set(t, v); }, stats: { hits: 0, misses: 0, inserts: 0 } };
    const proxy = startEmbedProxy(`http://127.0.0.1:${upstream.port}/v1`, cache, undefined, undefined, 3);
    try {
      const post = () => fetch(`${proxy.url}/embeddings`, { method: 'POST', body: JSON.stringify({ model: 'm', input: ['a', 'b'] }) });
      const bad: Array<[unknown, string]> = [
        [{ data: [{ index: 0, embedding: [1, 2, 3] }, { index: 0, embedding: [4, 5, 6] }] }, 'index 0 appears twice'],
        [{ data: [{ index: 0, embedding: [1, 2, 3] }] }, '1 vectors for 2 inputs'],
        [{ data: [{ index: 0, embedding: [1, 2, 3] }, { index: 2, embedding: [4, 5, 6] }] }, 'index 2 is not an input position'],
        [{ data: [{ index: 0, embedding: [1, 2, 3] }, { index: 1, embedding: [4, 5] }] }, 'index 1 has width 2, not 3'],
        [{ data: [{ index: 0, embedding: [1, 2, 3] }, { index: 1, embedding: [4, null, 6] }] }, 'not a finite number'],
        [{ data: [{ index: 1, embedding: [1, 2, 3] }, { index: 0, embedding: [1, 2, 3, 4] }] }, 'index 0 has width 4, not 3'],
        [{ nothing: true }, 'no data array'],
      ];
      for (const [r, why] of bad) {
        reply = r;
        const res = await post();
        expect(res.status).toBe(502);
        expect(await res.text()).toContain(why);
        expect(store.size).toBe(0);
      }
      // Out of order but whole: each vector goes to its own input.
      reply = { data: [{ index: 1, embedding: [4, 5, 6] }, { index: 0, embedding: [1, 2, 3] }] };
      expect((await post()).status).toBe(200);
      expect(store.get('a')).toEqual([1, 2, 3]);
      expect(store.get('b')).toEqual([4, 5, 6]);
    } finally {
      proxy.stop();
      upstream.stop(true);
    }
    // Without an expected width, every vector in a response must still share one width.
    expect(embedResponseProblem({ data: [{ index: 0, embedding: [1] }, { index: 1, embedding: [1, 2] }] }, 2)).toBe('index 1 has width 2, not 1');
    expect(embedResponseProblem({ data: [{ index: 0, embedding: [Infinity] }] }, 1)).toContain('not a finite number');
  });

  test('a cached vector that cannot be read, is cut short or holds NaN is a miss, embedded again and stored over', async () => {
    const sent: string[][] = [];
    const upstream = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      async fetch(req) {
        const body = (await req.json()) as { input: string[] };
        sent.push(body.input);
        return Response.json({ data: body.input.map((_, index) => ({ index, embedding: [7, 8, 9] })) });
      },
    });
    const store = new Map<string, number[]>([['short', [1]], ['nan', [1, NaN, 3]], ['good', [1, 2, 3]]]);
    const cache: EmbedCacheLike = {
      get: t => { if (t === 'throws') throw new RangeError('Offset is outside the bounds of the DataView'); return store.get(t) ?? null; },
      put: (t, v) => { store.set(t, v); }, stats: { hits: 0, misses: 0, inserts: 0 },
    };
    const proxy = startEmbedProxy(`http://127.0.0.1:${upstream.port}/v1`, cache, undefined, undefined, 3);
    try {
      const res = await fetch(`${proxy.url}/embeddings`, { method: 'POST', body: JSON.stringify({ model: 'm', input: ['short', 'nan', 'throws', 'good'] }) });
      expect(res.status).toBe(200);
      const got = (await res.json()) as { data: Array<{ embedding: number[] }> };
      expect(got.data.map(d => d.embedding)).toEqual([[7, 8, 9], [7, 8, 9], [7, 8, 9], [1, 2, 3]]);
      expect(sent).toEqual([['short', 'nan', 'throws']]);
      expect(store.get('short')).toEqual([7, 8, 9]);
      expect(store.get('nan')).toEqual([7, 8, 9]);
    } finally {
      proxy.stop();
      upstream.stop(true);
    }
    expect(cachedVector(cache, 'good', 3)).toEqual([1, 2, 3]);
    expect(cachedVector(cache, 'good', 4)).toBeNull();
    expect(cachedVector(cache, 'missing', 3)).toBeNull();
  });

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

  test('refuses an upstream redirect with a 502 and never follows it, for embeddings and pass-through calls', async () => {
    let elsewhere = 0;
    const other = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch() { elsewhere++; return Response.json({ data: [{ index: 0, embedding: [1] }] }); } });
    const upstream = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch(req) { return new Response(null, { status: 307, headers: { location: `http://127.0.0.1:${other.port}${new URL(req.url).pathname}` } }); } });
    const cache: EmbedCacheLike = { get: () => null, put: () => {}, stats: { hits: 0, misses: 0, inserts: 0 } };
    const proxy = startEmbedProxy(`http://127.0.0.1:${upstream.port}/v1`, cache);
    try {
      const emb = await fetch(`${proxy.url}/embeddings`, { method: 'POST', body: JSON.stringify({ model: 'm', input: ['secret text'] }) });
      expect(emb.status).toBe(502);
      expect(await emb.text()).toContain('does not follow redirects');
      const pass = await fetch(`${proxy.url}/models`);
      expect(pass.status).toBe(502);
      expect(elsewhere).toBe(0);
    } finally {
      proxy.stop();
      upstream.stop(true);
      other.stop(true);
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
  test('given the model digest, refuses and caches nothing while the local model differs, and serves once it matches', async () => {
    const want = 'b'.repeat(64);
    let listed = 'c'.repeat(64);
    let embedded = 0;
    const upstream = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      async fetch(req) {
        if (new URL(req.url).pathname === '/api/tags') return Response.json({ models: [{ name: 'all-minilm:latest', digest: listed }] });
        const body = (await req.json()) as { input: string[] };
        embedded++;
        return Response.json({ data: body.input.map((_, index) => ({ index, embedding: [1] })) });
      },
    });
    const store = new Map<string, number[]>();
    const cache: EmbedCacheLike = { get: t => store.get(t) ?? null, put: (t, v) => { store.set(t, v); }, stats: { hits: 0, misses: 0, inserts: 0 } };
    const proxy = startEmbedProxy(`http://127.0.0.1:${upstream.port}/v1`, cache, 'all-minilm', `sha256:${want}`);
    try {
      const post = () => fetch(`${proxy.url}/embeddings`, { method: 'POST', body: JSON.stringify({ model: 'all-minilm', input: ['x'] }) });
      const moved = await post();
      expect(moved.status).toBe(502);
      expect(await moved.text()).toContain('caches nothing from a changed model');
      expect(embedded).toBe(0);
      expect(store.size).toBe(0);
      listed = want;
      expect((await post()).status).toBe(200);
      expect(embedded).toBe(1);
      expect(store.get('x')).toEqual([1]);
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
    expect(lmeComplete({ questions: 2, answered: 2, errors: 0, arms })).toBe(true);
    expect(lmeComplete({ questions: 2, answered: 2, errors: 1, arms })).toBe(false);
    expect(lmeComplete({ questions: 0, answered: 0, errors: 0, arms })).toBe(false);
    expect(lmeComplete({ questions: 2, answered: 2, errors: 0, arms: {} })).toBe(false);
    expect(lmeComplete({ questions: 2, answered: 2, errors: 0, degraded: { hybrid: 1 }, arms })).toBe(false);
    expect(lmeComplete({ questions: 2, answered: 2, errors: 0, degraded: {}, arms })).toBe(true);
  });

  test('a sample the question budget cut short is incomplete: it gets no delta and never becomes the baseline', async () => {
    // A real cut: the shared budget stops the loop between questions, with no error row.
    const out = await runQuestions(['a', 'b', 'c', 'd', 'e'], async () => { await Bun.sleep(30); return 'ok'; }, (_q, err) => err, { questionMs: 1000, drainMs: 50, totalMs: 70 });
    const cut = { questions: 5, answered: out.rows.length, errors: 0, degraded: {}, arms, ...(out.stopped ? { stopped_early: out.stopped } : {}) };
    expect(out.rows.length).toBeLessThan(5);
    expect(lmeComplete(cut)).toBe(false);
    expect(lmeIncomplete(cut)).toStartWith('the run stopped early (stopped before question');
    // Fewer rows than questions is incomplete even without a stop message.
    expect(lmeIncomplete({ questions: 5, answered: 3, errors: 0, degraded: {}, arms })).toBe('only 3 of 5 questions ran');
    expect(lmeIncomplete({ questions: 5, answered: 5, errors: 0, degraded: {}, arms })).toBeNull();
    // --write-baseline takes only complete engines measured with this run's settings.
    const settings = { a: 1, questions: 5 };
    const engines = [
      // Whole retrieval: every arm scored on every scoreable question (the nightly validator's own rule).
      { engine: 'pglite', lme: { questions: 5, answered: 5, errors: 0, degraded: {}, scoreable: 5, scored: 5, all_arms: 5, arms: { keyword: arms.keyword, vector: arms.keyword, hybrid: arms.keyword }, settings } },
      { engine: 'postgres', lme: { ...cut, settings } },
      { engine: 'rust', lme: { questions: 5, answered: 3, errors: 0, degraded: {}, arms, settings } },
    ];
    expect(baselineCandidates(engines, settings).map(e => e.engine)).toEqual(['pglite']);
  });

  test('--write-baseline takes only retrieval the nightly validator accepts as complete', () => {
    const settings = { a: 1, questions: 5 };
    const m = { p_at_5: 0.2, r_at_5: 1, mrr: 1, ndcg_at_5: 1 };
    const whole = { questions: 5, answered: 5, errors: 0, degraded: {}, scoreable: 4, scored: 4, all_arms: 4, arms: { keyword: m, vector: m, hybrid: m }, settings };
    const engines = [
      { engine: 'pglite', lme: whole },
      { engine: 'postgres', lme: { ...whole, arms: { keyword: m } } },
      { engine: 'rust', lme: { ...whole, all_arms: 3 } },
    ];
    expect(baselineCandidates(engines, settings).map(e => e.engine)).toEqual(['pglite']);
  });

  test('matches provider keys and embedding overrides, not the local endpoint or database', () => {
    for (const k of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'VOYAGE_API_KEY', 'GBRAIN_EMBEDDING_MODEL', 'GBRAIN_EMBEDDING_DIMENSIONS', 'AWS_SECRET_ACCESS_KEY', 'HF_API_TOKEN']) expect(PAID_ENV.test(k)).toBe(true);
    for (const k of ['OLLAMA_BASE_URL', 'DATABASE_URL', 'PATH', 'GBRAIN_HOME', 'RUNNER_TEMP']) expect(PAID_ENV.test(k)).toBe(false);
  });

  test('the search has no timeout of its own, so the question drain waits for the search itself', () => {
    const src = readFileSync(new URL('../../scripts/engine-pregate.ts', import.meta.url), 'utf8');
    expect(src).not.toContain("'search');");
    expect(src).toContain('withTimeout(pending, Math.min(opts.questionMs, left)');
    expect(src).toContain('questionMs: QUESTION_TIMEOUT_MS');
    expect(src).toContain('idleTimeout: PROXY_IDLE_S');
    expect(src).toContain('signal: AbortSignal.timeout((PROXY_IDLE_S - 10) * 1000)');
    expect(src).not.toMatch(/DROP DATABASE IF EXISTS[^\n]*\n\s*await admin\.unsafe\(`CREATE DATABASE/);
  });
});

describe('the embedding model digest', () => {
  test('reads the digest of the tag from /api/tags, without the /v1 suffix, and refuses a missing model', async () => {
    const paths: string[] = [];
    const hex = 'a'.repeat(64);
    const ollama = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch(req) { paths.push(new URL(req.url).pathname); return Response.json({ models: [{ name: 'all-minilm:latest', digest: hex }] }); } });
    try {
      expect(await ollamaModelDigest(`http://127.0.0.1:${ollama.port}/v1`, 'all-minilm')).toBe(`sha256:${hex}`);
      expect(paths).toEqual(['/api/tags']);
      await expect(ollamaModelDigest(`http://127.0.0.1:${ollama.port}/v1`, 'nomic-embed-text')).rejects.toThrow(/does not list nomic-embed-text/);
    } finally {
      ollama.stop(true);
    }
  });

  test('the workflow keys the embedding cache on the pulled digest, after the pull', () => {
    const wf = readFileSync(new URL('../../.github/workflows/engine-pregate-nightly.yml', import.meta.url), 'utf8');
    expect(wf.indexOf('/api/pull')).toBeLessThan(wf.indexOf('name: Restore the embedding cache'));
    expect(wf).toContain('/api/tags');
    expect(wf).toContain('restore-keys: |\n            ${{ steps.model.outputs.embed }}');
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
    expect(base.sample).toMatchObject({ embedding: 'ollama:all-minilm', embedding_dimensions: 384, top_k: 5, page_names: PAGE_NAMES });
    expect(base.sample.embedding_digest).toMatch(/^sha256:[0-9a-f]{64}$/);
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
  const sample = { dataset_sha256: 'abc', per_type: 8, seed: 42, questions: 48, embedding: 'ollama:all-minilm', embedding_digest: `sha256:${'1'.repeat(64)}`, embedding_dimensions: 384, top_k: 5, page_names: PAGE_NAMES };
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

  test('a baseline with another embedding model, width, top-k or page naming is refused with the reason', () => {
    expect(baselineMismatch(sample, sample)).toBeNull();
    expect(baselineMismatch(undefined, sample)).toBe('no stored baseline');
    expect(baselineMismatch(sample, { ...sample, embedding: 'ollama:nomic-embed-text' })).toContain('embedding differs');
    expect(baselineMismatch(sample, { ...sample, embedding_dimensions: 768 })).toContain('embedding_dimensions differs');
    // The same tag on other weights is another model.
    expect(baselineMismatch(sample, { ...sample, embedding_digest: `sha256:${'2'.repeat(64)}` })).toContain('embedding_digest differs');
    const { embedding_digest: _d, ...undigested } = sample;
    expect(baselineMismatch(undigested, sample)).toContain('embedding_digest differs: baseline null');
    expect(baselineMismatch(sample, { ...sample, top_k: 10 })).toContain('top_k differs');
    const { page_names: _, ...old } = sample;
    expect(baselineMismatch(old, sample)).toContain('page_names differs: baseline null');
    expect(baselineFor(file, { ...sample, top_k: 10 }, 'pglite')).toBeUndefined();
  });

  test("an engine's settings come from its config and the vector widths the proxy returned", () => {
    expect(baselineMismatch(sample, engineSettings(sample, { embedding_model: 'ollama:all-minilm', embedding_dimensions: 384 }, [384]))).toBeNull();
    expect(baselineMismatch(sample, engineSettings(sample, { embedding_model: 'ollama:all-minilm', embedding_dimensions: 384 }, [768]))).toContain('embedding_dimensions');
    expect(baselineMismatch(sample, engineSettings(sample, { embedding_model: 'ollama:all-minilm', embedding_dimensions: 384 }, [384, 768]))).toContain('"384,768"');
    expect(baselineMismatch(sample, engineSettings(sample, { embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 384 }, []))).toContain('embedding differs');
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

describe('neutral page names', () => {
  const q = {
    question_id: 'q_abs_1', question_type: 'temporal-reasoning', question: 'when?', answer: 'x',
    answer_session_ids: ['answer_4be1b6b4_2'],
    haystack_session_ids: ['sharegpt_abc_0', 'answer_4be1b6b4_2', 'answer_4be1b6b4_2'],
    haystack_dates: ['2023/05/01', '2023/05/02', '2023/05/02'],
    haystack_sessions: [[{ role: 'user', content: 'hello' }], [{ role: 'user', content: 'I moved' }], [{ role: 'user', content: 'I moved' }]],
  } as any;

  test('no slug or page text holds a session id or the word answer; one session gives one slug', () => {
    const pages = sessionPages(q);
    for (const p of pages) {
      expect(p.slug).toMatch(/^chat\/s[0-9a-f]{16}$/);
      expect(`${p.slug}\n${p.content}`).not.toMatch(/answer|sharegpt|4be1b6b4|session_id/i);
    }
    expect(pages[1]!.slug).toBe(pages[2]!.slug);
    expect(pages[0]!.slug).not.toBe(pages[1]!.slug);
    expect(pages[1]!.session).toBe('answer_4be1b6b4_2');
    expect(pageName('q1', 'answer_x')).not.toBe(pageName('q2', 'answer_x'));
  });
});

describe('the mode each arm ran', () => {
  const healthy = { vector_enabled: true, degraded: [] };
  test('a hybrid search without its vector arm ran as keyword and is not scored as hybrid', () => {
    expect(armOutcome('hybrid', healthy as any)).toEqual({ mode_ran: 'hybrid', degraded: [] });
    expect(armOutcome('hybrid', { vector_enabled: false, degraded: [] } as any)).toEqual({ mode_ran: 'keyword', degraded: ['vector_arm_not_run'] });
    const failed = armOutcome('hybrid', { vector_enabled: true, degraded: [{ stage: 'vector_arm_failed', reason: 'error' }] } as any);
    expect(failed.mode_ran).toBe('keyword');
    const m = { p_at_5: 1, r_at_5: 1, mrr: 1, ndcg_at_5: 1 };
    expect(armScored('hybrid', { retrieved: [], ...failed, ...m })).toBe(false);
    expect(armScored('hybrid', { retrieved: [], ...armOutcome('hybrid', healthy as any), ...m })).toBe(true);
  });

  test('the keyword arm may skip embedding; a ranking-only stage is not degraded; no meta is degraded', () => {
    expect(armOutcome('keyword', { vector_enabled: false, degraded: [{ stage: 'embed_unavailable', reason: 'opted_out' }] } as any)).toEqual({ mode_ran: 'keyword', degraded: [] });
    expect(armOutcome('hybrid', { vector_enabled: true, degraded: [{ stage: 'reranker_skipped' }] } as any)).toEqual({ mode_ran: 'hybrid', degraded: [] });
    expect(armOutcome('keyword', { vector_enabled: false, degraded: [{ stage: 'keyword_arm_failed', reason: 'error' }] } as any).degraded).toEqual(['keyword_arm_failed:error']);
    expect(armOutcome('hybrid', null)).toEqual({ mode_ran: 'unknown', degraded: ['no_search_meta'] });
  });

  test('a vector search whose candidate pool came back incomplete is degraded, not scored as a full vector run', () => {
    expect(armOutcome('vector', null, { incomplete: true, reason: 'candidate_budget' } as any)).toEqual({ mode_ran: 'vector', degraded: ['vector_pool:candidate_budget'] });
    expect(armScored('vector', { retrieved: [], ...armOutcome('vector', null, { incomplete: true } as any), p_at_5: 1, r_at_5: 1, mrr: 1, ndcg_at_5: 1 })).toBe(false);
    expect(armOutcome('vector', null, { incomplete: false } as any).degraded).toEqual([]);
    expect(armOutcome('vector', null).degraded).toEqual([]);
  });
});

describe('cancelling questions and bounded cleanup', () => {
  test('a question past its deadline is aborted and the next question still runs', async () => {
    const seen: string[] = [];
    const out = await runQuestions(['hang', 'ok'], (q, signal) => q === 'ok' ? Promise.resolve('ok') : new Promise<string>((_, rej) => signal.addEventListener('abort', () => { seen.push('aborted'); rej(new Error('aborted')); })),
      (_q, err) => `failed: ${err}`, { questionMs: 20, drainMs: 200 });
    expect(seen).toEqual(['aborted']);
    expect(out.stopped).toBeUndefined();
    expect(out.rows).toEqual(['failed: timeout 20 ms: question', 'ok']);
  });

  test('a question that ignores the abort stops the loop within the bound', async () => {
    const t = Date.now();
    const out = await runQuestions(['hang', 'never'], () => new Promise<string>(() => {}), (_q, err) => err, { questionMs: 20, drainMs: 30 });
    expect(Date.now() - t).toBeLessThan(1000);
    expect(out.rows).toHaveLength(1);
    expect(out.stopped).toContain('after it was cancelled');
  });

  test('a question whose store did not close stops the run, so no restore runs over that store', async () => {
    let ran = 0;
    const out = await runQuestions(['a', 'b'], async () => { ran++; throw new Error(`${STORE_CLOSE_FAILED}: close timed out`); }, (_q, err) => err, { questionMs: 1000, drainMs: 50 });
    expect(ran).toBe(1);
    expect(out.rows).toEqual([`${STORE_CLOSE_FAILED}: close timed out`]);
    expect(out.stopped).toContain('its store did not close');
  });

  test('a timed-out question whose close then fails also stops the run', async () => {
    let ran = 0;
    const out = await runQuestions(['a', 'b'], (_q, signal) => { ran++; return new Promise<string>((_, rej) => signal.addEventListener('abort', () => rej(new Error(`${STORE_CLOSE_FAILED}: close timed out`)))); },
      (_q, err) => err, { questionMs: 20, drainMs: 200 });
    expect(ran).toBe(1);
    expect(out.rows).toEqual(['timeout 20 ms: question']);
    expect(out.stopped).toContain('its store did not close');
  });

  test('a database setup past its deadline stops the run, since every later restore would wait the same', async () => {
    let ran = 0;
    const out = await runQuestions(['a', 'b'], async () => { ran++; throw new Error(`${ADMIN_DDL_TIMEOUT}: timeout 120000 ms: DROP DATABASE "x"`); }, (_q, err) => err, { questionMs: 1000, drainMs: 50 });
    expect(ran).toBe(1);
    expect(out.stopped).toContain('database setup timed out');
    let late = 0;
    const lateOut = await runQuestions(['a', 'b'], (_q, signal) => { late++; return new Promise<string>((_, rej) => signal.addEventListener('abort', () => rej(new Error(`${ADMIN_DDL_TIMEOUT}: timeout 120000 ms: CREATE DATABASE "x"`)))); },
      (_q, err) => err, { questionMs: 20, drainMs: 200 });
    expect(late).toBe(1);
    expect(lateOut.stopped).toContain('database setup timed out');
  });

  test('the next question waits for a cancelled one to settle before it starts', async () => {
    const order: string[] = [];
    let release!: () => void;
    const out = await runQuestions(['slow', 'next'], (q) => {
      order.push(`start ${q}`);
      if (q === 'next') return Promise.resolve('next');
      return new Promise<string>((_, rej) => { release = () => { order.push('slow settled'); rej(new Error('aborted')); }; setTimeout(() => release(), 80); });
    }, (_q, err) => err, { questionMs: 20, drainMs: 500 });
    expect(order).toEqual(['start slow', 'slow settled', 'start next']);
    expect(out.rows).toEqual(['timeout 20 ms: question', 'next']);
  });

  test('a store whose open fails is still closed; a close that fails then stops the run', async () => {
    const calls: string[] = [];
    const engine = { connect: async () => { calls.push('connect'); throw new Error('lock held'); }, disconnect: async () => { calls.push('disconnect'); throw new Error('close poisoned'); } };
    const ctl = new AbortController();
    const err = await withStore(engine as any, {} as any, ctl.signal, async () => 'never').then(() => null, e => e as Error);
    expect(calls).toEqual(['connect', 'disconnect']);
    expect(err?.message).toBe(`${STORE_CLOSE_FAILED}: close poisoned`);
    let ran = 0;
    const out = await runQuestions(['a', 'b'], async () => { ran++; return withStore(engine as any, {} as any, ctl.signal, async () => 'never'); }, (_q, e) => e, { questionMs: 1000, drainMs: 50 });
    expect(ran).toBe(1);
    expect(out.stopped).toContain('its store did not close');
    const ok = { connect: async () => {}, disconnect: async () => { calls.push('closed once'); } };
    calls.length = 0;
    expect(await withStore(ok as any, {} as any, ctl.signal, async () => 'done')).toBe('done');
    expect(calls).toEqual(['closed once']);
  });

  test('a CREATE DATABASE past its deadline is cancelled and fails with the statement', async () => {
    let cancelled = 0;
    const admin = { unsafe: () => Object.assign(new Promise(() => {}), { cancel: () => { cancelled++; } }) } as any;
    const t = Date.now();
    await expect(adminDdl(admin, 'CREATE DATABASE "x"', 30)).rejects.toThrow(`${ADMIN_DDL_TIMEOUT}: timeout 30 ms: CREATE DATABASE "x"`);
    expect(Date.now() - t).toBeLessThan(1000);
    expect(cancelled).toBe(1);
    expect(ADMIN_DDL_TIMEOUT_MS).toBeGreaterThan(0);
    await adminDdl({ unsafe: () => Promise.resolve([]) } as any, 'DROP DATABASE "x"');
  });

  test('a failed snapshot drop reaches the caller, so cleanup records it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pregate-snap-'));
    try {
      const home = join(dir, 'home');
      mkdirSync(home);
      writeFileSync(join(home, 'f'), 'x');
      const seen: string[] = [];
      const admin = { unsafe: (q: string) => { seen.push(q); return q.startsWith('DROP DATABASE IF EXISTS "db_snap"') ? Promise.reject(new Error('lock held')) : Promise.resolve([]); } } as any;
      const snap = await snapshotBrain({ home, pgDatabase: 'db' } as Brain, admin);
      expect(seen).toEqual(['CREATE DATABASE "db_snap" TEMPLATE "db"']);
      expect(await cleanup('snapshot dispose', () => snap.dispose())).toBe('snapshot dispose: lock held');
      expect(existsSync(`${home}.snapshot`)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a restore puts back a file that changed at the same size in the same second', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pregate-snap-'));
    try {
      const home = join(dir, 'home');
      mkdirSync(home);
      const f = join(home, 'store.bin');
      writeFileSync(f, 'AAAA');
      const when = new Date('2026-12-04T00:00:00Z');
      utimesSync(f, when, when);
      const snap = await snapshotBrain({ home, pgDatabase: undefined } as unknown as Brain, null);
      writeFileSync(f, 'BBBB');
      utimesSync(f, when, when);
      await snap.restore();
      expect(readFileSync(f, 'utf8')).toBe('AAAA');
      await snap.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a restore whose copy hangs is killed at its limit and stops the engine, so the run still reaches its report', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pregate-snap-'));
    try {
      const home = join(dir, 'home');
      mkdirSync(home);
      writeFileSync(join(home, 'f'), 'x');
      // A stand-in rsync that never finishes, as a copy stuck on a hung filesystem would.
      const fake = join(dir, 'rsync-hang');
      writeFileSync(fake, '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 });
      const snap = await snapshotBrain({ home, pgDatabase: undefined } as unknown as Brain, null, { restoreMs: 300, rsync: fake });
      const t = Date.now();
      const err = await snap.restore().then(() => null, (e: unknown) => (e instanceof Error ? e.message : String(e)));
      expect(Date.now() - t).toBeLessThan(10_000);
      expect(err).toMatch(/^restore_timeout: snapshot restore \(rsync\) ran over 0\.3 s and was killed/);
      // In the question loop that error stops the engine's run instead of waiting the same on every later question.
      let ran = 0;
      const out = await runQuestions(['a', 'b'], async () => { ran++; await snap.restore(); return 'ok'; }, (_q, e) => e, { questionMs: 10_000, drainMs: 50 });
      expect(ran).toBe(1);
      expect(out.stopped).toMatch(/^stopped after question 1: its snapshot restore timed out/);
      await snap.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a timed-out restore also kills the copy\'s own child processes, so none keeps writing or holds the run', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pregate-snap-'));
    try {
      const home = join(dir, 'home');
      mkdirSync(home);
      // rsync forks workers. This stand-in forks one that keeps the output pipes open and records its process id.
      const fake = join(dir, 'rsync-forks');
      const pidFile = join(dir, 'worker.pid');
      writeFileSync(fake, `#!/bin/sh\nsleep 30 &\necho $! > '${pidFile}'\nexec sleep 30\n`, { mode: 0o755 });
      const snap = await snapshotBrain({ home, pgDatabase: undefined } as unknown as Brain, null, { restoreMs: 300, rsync: fake });
      const t = Date.now();
      const err = await snap.restore().then(() => null, (e: unknown) => (e instanceof Error ? e.message : String(e)));
      expect(Date.now() - t).toBeLessThan(5_000);
      expect(err).toMatch(/^restore_timeout: /);
      const pid = Number(readFileSync(pidFile, 'utf8').trim());
      // Running, as opposed to gone or a zombie: the killed worker is an orphan zombie until init reaps it, and a
      // zero signal still answers for a zombie, so on Linux the state field of /proc/<pid>/stat decides (Z and X are dead).
      const alive = () => {
        try {
          const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
          return !['Z', 'X'].includes(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0]!);
        } catch {
          try { process.kill(pid, 0); return true; } catch { return false; }
        }
      };
      for (let i = 0; i < 50 && alive(); i++) await Bun.sleep(20);
      expect(alive()).toBe(false);
      await snap.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a killed copy whose worker keeps the output pipes open still ends at a hard deadline, so the run reaches its report', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pregate-snap-'));
    const pidFile = join(dir, 'worker.pid');
    try {
      const home = join(dir, 'home');
      mkdirSync(home);
      // A worker in its own session (as one stuck in uninterruptible I/O behaves): the group kill does not end it, and it
      // keeps the output pipes open, so the copy never reports that it closed.
      const fake = join(dir, 'rsync-stuck');
      writeFileSync(fake, `#!/bin/sh\nsetsid sh -c 'echo $$ >> "${pidFile}"; exec sleep 30' &\nexec sleep 30\n`, { mode: 0o755 });
      const snap = await snapshotBrain({ home, pgDatabase: undefined } as unknown as Brain, null, { restoreMs: 300, graceMs: 300, rsync: fake });
      const t = Date.now();
      const err = await snap.restore().then(() => null, (e: unknown) => (e instanceof Error ? e.message : String(e)));
      expect(Date.now() - t).toBeLessThan(3_000);
      expect(err).toMatch(/^restore_timeout: snapshot restore \(rsync\) ran over 0\.3 s and was killed/);
      // The engine's run stops on it with the failure named, so main writes the report instead of waiting.
      const out = await runQuestions(['a', 'b'], async () => { await snap.restore(); return 'ok'; }, (_q, e) => e, { questionMs: 10_000, drainMs: 50 });
      expect(out.stopped).toMatch(/^stopped after question 1: its snapshot restore timed out/);
      await snap.dispose();
    } finally {
      try { for (const pid of readFileSync(pidFile, 'utf8').trim().split('\n')) process.kill(Number(pid), 'SIGKILL'); } catch { /* already gone */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a call whose child keeps its pipes after the kill ends at the hard deadline, on a timeout and on a cancel', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pregate-spawn-'));
    const pidFile = join(dir, 'worker.pid');
    const stuck = ['sh', '-c', `setsid sh -c 'echo $$ >> "${pidFile}"; exec sleep 30' & exec sleep 30`];
    try {
      let t = Date.now();
      await expect(spawnBounded(stuck, 'gbrain import', { env: { PATH: process.env.PATH ?? '' }, cwd: dir, timeoutMs: 200, graceMs: 200 }))
        .rejects.toThrow(`${CLI_TIMEOUT}: gbrain import ran over 0.2 s and was killed`);
      expect(Date.now() - t).toBeLessThan(3_000);
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 200);
      t = Date.now();
      const cancelled = await spawnBounded(stuck, 'gbrain search', { env: { PATH: process.env.PATH ?? '' }, cwd: dir, timeoutMs: 20_000, graceMs: 200, signal: ac.signal });
      expect(Date.now() - t).toBeLessThan(3_000);
      expect(cancelled.code).toBe(-1);
    } finally {
      try { for (const pid of readFileSync(pidFile, 'utf8').trim().split('\n')) process.kill(Number(pid), 'SIGKILL'); } catch { /* already gone */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('all questions share one time budget: a slow search on every question stops the loop, not the step', async () => {
    let ran = 0;
    const out = await runQuestions(['a', 'b', 'c', 'd', 'e'], async () => { ran++; await Bun.sleep(30); return 'ok'; }, (_q, err) => err, { questionMs: 1000, drainMs: 50, totalMs: 70 });
    expect(ran).toBeLessThan(5);
    expect(out.rows.length).toBe(ran);
    expect(out.stopped).toMatch(/budget for all questions ran out/);
  });

  test('a question that hangs past the shared budget ends at the budget, not the per-question timeout', async () => {
    const t = Date.now();
    const out = await runQuestions(['hang', 'next'], () => new Promise<string>(() => {}), (_q, err) => err, { questionMs: 60_000, drainMs: 30, totalMs: 50 });
    expect(Date.now() - t).toBeLessThan(5000);
    expect(out.stopped).toBeDefined();
  });

  test('the engine budgets keep the whole run inside the 90-minute workflow step', () => {
    expect(RUN_DEADLINE_MS).toBe(RUN_BUDGET_MS + LME_BUDGET_MS);
    expect(lmeBudgetMs(0)).toBe(LME_BUDGET_MS);
    expect(lmeBudgetMs(RUN_BUDGET_MS)).toBe(LME_BUDGET_MS);
    expect(lmeBudgetMs(RUN_BUDGET_MS + LME_BUDGET_MS + 1)).toBe(0);
    // The last engine may start just before RUN_BUDGET_MS; its questions end by RUN_BUDGET_MS + LME_BUDGET_MS, and
    // the verb checks, cleanup and report need the rest of the step.
    expect((RUN_BUDGET_MS + LME_BUDGET_MS) / 60_000).toBeLessThanOrEqual(80);
    const wf = WORKFLOW();
    const run = wf.slice(wf.indexOf('- name: Run the engine pre-gate'));
    expect(run.slice(0, run.indexOf('- name:', 10))).toContain('timeout-minutes: 90');
  });

  test('the scratch directory is removed when the run throws', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pregate-work-'));
    try {
      let seen = '';
      await expect(withWorkDir(root, async work => { seen = work; writeFileSync(join(work, 'brain'), 'x'); throw new Error('dataset missing'); })).rejects.toThrow('dataset missing');
      expect(seen).toStartWith(join(root, 'engine-pregate-'));
      expect(readdirSync(root)).toEqual([]);
      expect(await withWorkDir(root, async () => 7)).toBe(7);
      expect(readdirSync(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a cleanup step that never ends returns an error within its bound; one that throws never throws', async () => {
    const t = Date.now();
    expect(await cleanup('drop db', () => new Promise(() => {}), 30)).toBe('drop db: timeout 30 ms: drop db');
    expect(Date.now() - t).toBeLessThan(1000);
    expect(await cleanup('close', async () => { throw new Error('gone'); })).toBe('close: gone');
    expect(await cleanup('close', async () => {})).toBeNull();
  });
});

describe('database URL and embedding endpoint', () => {
  test('the password leaves the URL and a database parameter cannot pick another database', () => {
    const encodedPassword = 'p%40ss'; // a made-up password; `%40` is an encoded `@`
    expect(databaseUrlFor(`postgres://u:${encodedPassword}@h:5432/postgres?database=other&dbname=x&sslmode=disable`, 'pregate_x'))
      .toEqual({ url: 'postgres://u@h:5432/pregate_x?sslmode=disable', password: 'p@ss' });
    expect(databaseUrlFor('postgresql://u@h/postgres?password=s3', 'pregate_y')).toEqual({ url: 'postgresql://u@h/pregate_y', password: 's3' });
    expect(databaseUrlFor('postgres://u@h/postgres', 'd').password).toBe('');
  });

  test('the embedding endpoint must be this machine', () => {
    for (const u of ['http://localhost:11434/v1', 'http://127.0.0.1:11434/v1', 'http://[::1]:11434/v1']) expect(localEndpoint(u)).toBe(u);
    expect(() => localEndpoint('http://ollama.example.com:11434/v1')).toThrow(/not this machine/);
    expect(() => localEndpoint('http://10.0.0.5:11434/v1')).toThrow(/not this machine/);
  });
});

const WORKFLOW = () => readFileSync(new URL('../../.github/workflows/engine-pregate-nightly.yml', import.meta.url), 'utf8');
const reportOf = (engines: EngineReport[]) => renderMarkdown({
  started_at: '2026-12-04T00:00:00Z', gbrain: { version: 'x', commit: 'abc' }, addon: { present: true, path: '/a' },
  embedding: { model: 'ollama:all-minilm', cost: '$0' }, sample: { questions: 1, per_type: 1, seed: 42, dataset_sha256: 'd' },
  engines, rust: rustStatus(engines), ms: 1,
});

describe('a gbrain call past its timeout', () => {
  test('is killed and rejects with cli_timeout, never resolves as an answer', async () => {
    const t = Date.now();
    await expect(spawnBounded([process.execPath, '-e', 'await Bun.sleep(10000)'], 'gbrain import', { env: { PATH: process.env.PATH ?? '' }, cwd: tmpdir(), timeoutMs: 200 }))
      .rejects.toThrow(`${CLI_TIMEOUT}: gbrain import ran over 0.2 s and was killed`);
    expect(Date.now() - t).toBeLessThan(5000);
    const ok = await spawnBounded([process.execPath, '-e', 'console.log("hi")'], 'gbrain get', { env: { PATH: process.env.PATH ?? '' }, cwd: tmpdir(), timeoutMs: 10_000 });
    expect(ok.code).toBe(0);
    expect(ok.stdout.trim()).toBe('hi');
  });

  test('one run deadline caps the total time of all calls, not only each call', async () => {
    expect(callBudgetMs(1000 + 10 * 60_000, 'x', 1000)).toBe(CALL_TIMEOUT_MS);
    expect(callBudgetMs(1500, 'x', 1000)).toBe(500);
    expect(() => callBudgetMs(1000, 'gbrain import', 1000)).toThrow(`${CLI_TIMEOUT}: the run deadline passed before gbrain import`);
    // Three calls of 300 ms, each far under the per-call limit, against a 500 ms run deadline: the second is killed at
    // the deadline and the third never starts, so the three together end near 500 ms, not 900 ms.
    const deadline = performance.now() + 500;
    const call = async () => spawnBounded(['sleep', '0.3'], 'gbrain call', { env: { PATH: process.env.PATH ?? '' }, cwd: tmpdir(), timeoutMs: callBudgetMs(deadline, 'gbrain call') });
    const t = performance.now();
    expect((await call()).code).toBe(0);
    await expect(call()).rejects.toThrow(`${CLI_TIMEOUT}: gbrain call ran over`);
    await expect(call()).rejects.toThrow(`${CLI_TIMEOUT}: the run deadline passed before gbrain call`);
    expect(performance.now() - t).toBeLessThan(800);
  });

  test('init, the import smoke and both verb suites take the run deadline', () => {
    const src = readFileSync(new URL('../../scripts/engine-pregate.ts', import.meta.url), 'utf8');
    expect(src).not.toContain('timeoutMs: CALL_TIMEOUT_MS');
    expect(src).not.toContain('timeout: CALL_TIMEOUT_MS');
    const calls = src.match(/await runCli\([^\n]*/g) ?? [];
    expect(calls.length).toBeGreaterThanOrEqual(11);
    for (const c of calls) expect(c).toMatch(/, (b\.)?deadline(, signal)?\);$/);
    expect(src).toContain('const deadline = t0 + RUN_DEADLINE_MS;');
    expect(src).toContain('initBrain(kind, o, work, admin, tag, deadline)');
    expect(src).toContain("initBrain(kind, o, join(work, 'lme'), admin, `${tag}_lme`, deadline)");
    expect(src).toContain('const timeout = callBudgetMs(b.deadline, label);');
    expect(src).toContain("callBudgetMs(deadline, 'CREATE DATABASE')");
  });

  test('a child that cannot start rejects instead of crashing the run', async () => {
    await expect(spawnBounded(['/nonexistent/gbrain-pregate-missing-binary'], 'gbrain init', { env: { PATH: process.env.PATH ?? '' }, cwd: tmpdir(), timeoutMs: 10_000 }))
      .rejects.toThrow(/^gbrain init could not start: /);
  });

  test('stops a conformance surface: later calls fail at once and the timeout is kept for the caller', async () => {
    let calls = 0;
    const guarded = stopOnTimeout({
      async listTools() { return []; },
      async callTool(name) { calls++; if (name === 'slow') throw new Error(`${CLI_TIMEOUT}: gbrain call slow ran over 180 s and was killed`); if (name === 'bad') throw new Error('refused'); return { isError: false, text: '{}' }; },
    });
    await expect(guarded.callTool('bad', {})).rejects.toThrow('refused');
    expect(guarded.timedOut()).toBeNull();
    await expect(guarded.callTool('slow', {})).rejects.toThrow(CLI_TIMEOUT);
    await expect(guarded.callTool('fast', {})).rejects.toThrow(CLI_TIMEOUT);
    await expect(guarded.listTools()).rejects.toThrow(CLI_TIMEOUT);
    expect(calls).toBe(2);
    expect(guarded.timedOut()?.message).toStartWith(CLI_TIMEOUT);
  });

  test('stops the LongMemEval run of that engine after the question it hit', async () => {
    let ran = 0;
    const out = await runQuestions(['a', 'b'], async () => { ran++; throw new Error(`${CLI_TIMEOUT}: gbrain embed ran over 180 s and was killed`); }, (_q, err) => err, { questionMs: 1000, drainMs: 50 });
    expect(ran).toBe(1);
    expect(out.stopped).toContain('a gbrain call timed out');
  });

  test('fails that engine only: the next engine still runs and the report keeps both', async () => {
    const order: string[] = [];
    const engines = await checkEngines(['pglite', 'postgres'], async rep => {
      order.push(rep.engine);
      rep.ran = true;
      rep.init = { status: 'pass', detail: '' };
      if (rep.engine === 'pglite') throw new Error(`${CLI_TIMEOUT}: gbrain import ran over 180 s and was killed`);
      rep.import_smoke = { import: { status: 'pass', detail: '' }, get: { status: 'pass', detail: '' }, search: { status: 'pass', detail: '' }, list: { status: 'pass', detail: '' }, pages_listed: 20, ms: 1 };
    });
    expect(order).toEqual(['pglite', 'postgres']);
    expect(engines[0]!.error).toStartWith(CLI_TIMEOUT);
    expect(engines[1]!.error).toBeUndefined();
    const md = reportOf(engines);
    expect(md).toContain('**pglite: FAIL.** Its checks stopped: cli_timeout: gbrain import ran over 180 s');
    expect(md).toContain('| postgres | pass |');
  });
});

describe('the Rust arm', () => {
  test('is selected the way gbrain selects it: init keeps a config that names the rust engine', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pregate-rust-'));
    try {
      const plan = rustInitPlan(home);
      expect(plan.config.engine).toBe('rust');
      expect(String(plan.config.database_path)).toStartWith(home);
      mkdirSync(join(home, '.gbrain'), { recursive: true });
      writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify(plan.config));
      const r = await runGbrain(plan.args, { home });
      expect(r.exitCode).toBe(0);
      const kept = JSON.parse(readFileSync(join(home, '.gbrain', 'config.json'), 'utf8'));
      expect(rustInitProblem(r.stdout, kept, plan.config)).toBeNull();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('init that reports another engine or rewrites the config is a failure', () => {
    const want = { engine: 'rust', database_path: '/h/.gbrain/brain.rust' };
    expect(rustInitProblem('{"engine":"pglite"}', { engine: 'pglite' }, want)).toContain('not "rust"');
    expect(rustInitProblem('{"engine":"rust"}', { engine: 'pglite', database_path: '/x' }, want)).toBe('gbrain init rewrote the Rust config');
  });

  test('passes only when it ran, its init passed and the brain worked; anything else is a visible FAIL', () => {
    const ok = { status: 'pass' as const, detail: '' };
    const lme = wholeLme();
    const base: EngineReport = { engine: 'rust', ran: true, init_path: 'p', init: ok, ms: 1, import_smoke: { import: ok, get: ok, search: ok, list: ok, pages_listed: 20, ms: 1 }, lme };
    expect(rustStatus([base]).status).toBe('pass');
    expect(rustStatus([]).status).toBe('not_requested');
    expect(rustStatus([{ engine: 'rust', ran: false, not_run_reason: 'the Rust addon is missing', ms: 0 }])).toEqual({ status: 'fail', detail: 'not run: the Rust addon is missing' });
    expect(rustStatus([{ ...base, init: { status: 'refuse', detail: 'unknown flag --rust' } }]).detail).toStartWith('not supported: init refused (p): unknown flag --rust');
    expect(rustStatus([{ ...base, init: { status: 'fail', detail: 'x' } }]).detail).toStartWith('init failed');
    expect(rustStatus([{ ...base, error: `${CLI_TIMEOUT}: x` }]).status).toBe('fail');
    expect(reportOf([{ ...base, init: { status: 'refuse', detail: 'unknown flag --rust' } }])).toContain('**Rust engine: FAIL.** not supported: init refused');
  });

  test('a config-only init is not a working brain: a store that never opens or a retrieval that never ran fails', () => {
    const ok = { status: 'pass' as const, detail: '' };
    const refused = { status: 'refuse' as const, detail: 'rust_engine_addon_mismatch: load_failed' };
    const lme = wholeLme();
    const base: EngineReport = { engine: 'rust', ran: true, init_path: 'p', init: ok, ms: 1, import_smoke: { import: ok, get: ok, search: ok, list: ok, pages_listed: 20, ms: 1 }, lme };
    expect(rustStatus([{ ...base, import_smoke: undefined }])).toEqual({ status: 'fail', detail: 'the import smoke did not run' });
    expect(rustStatus([{ ...base, import_smoke: { import: refused, get: refused, search: refused, list: refused, pages_listed: null, ms: 1 } }]).detail)
      .toBe('the brain did not work: import refuse: rust_engine_addon_mismatch: load_failed');
    expect(rustStatus([{ ...base, import_smoke: { ...base.import_smoke!, get: { status: 'fail', detail: 'get printed no page text' } } }]).status).toBe('fail');
    expect(rustStatus([{ ...base, lme: undefined }]).status).toBe('fail');
    expect(rustStatus([{ ...base, lme: { ...lme, scored: 0, errors: 2, first_error: 'init: refused' } }]).detail).toBe('LongMemEval retrieval scored no question: init: refused');
    expect(rustStatus([{ ...base, lme: { ...lme, scored: 1, stopped_early: `${CLI_TIMEOUT}: gbrain import` } }]).detail).toStartWith('LongMemEval retrieval stopped early: cli_timeout');
    // Search and list results are report-only: a refused search on a working store still passes.
    expect(rustStatus([{ ...base, import_smoke: { ...base.import_smoke!, search: refused } }]).status).toBe('pass');
  });

  test('a question counts as scored only with a scored arm; Rust with no usable score fails retrieval', () => {
    const m = { p_at_5: 0.2, r_at_5: 1, mrr: 1, ndcg_at_5: 1 };
    const row = (id: string, arms: Record<string, unknown>) => ({ question_id: id, question_type: 't', ms: { restore: 0, import: 0, embed: 0, search: 0 }, arms }) as any;
    // q1: hybrid fell back to keyword and the vector pool came back incomplete, so no arm is scored.
    const q1 = row('q1', { hybrid: { retrieved: [], mode_ran: 'keyword', degraded: [], ...m }, vector: { retrieved: [], mode_ran: 'vector', degraded: ['vector_pool_incomplete'], ...m } });
    const q2 = row('q2', {});
    const q3 = row('q3', { keyword: { retrieved: [], mode_ran: 'keyword', degraded: [], ...m } });
    expect(scoredCount([q1, q2])).toBe(0);
    expect(scoredCount([q1, q2, q3])).toBe(1);
    expect(scoredCount([{ ...q3, error: 'x' }, row('q4_abs', q3.arms)])).toBe(0);
    // A report that claims scored questions but has no arm mean is still a FAIL: never a false green.
    const ok = { status: 'pass' as const, detail: '' };
    const base: EngineReport = { engine: 'rust', ran: true, init_path: 'p', init: ok, ms: 1, import_smoke: { import: ok, get: ok, search: ok, list: ok, pages_listed: 20, ms: 1 },
      lme: { questions: 2, scored: 2, answered: 2, scoreable: 2, all_arms: 0, errors: 0, degraded: { hybrid: 2, vector: 2 }, arms: {}, ms: 1, vs_baseline: {} } };
    expect(rustStatus([base])).toEqual({ status: 'fail', detail: 'LongMemEval retrieval gave no usable score: every search arm was degraded or unscored' });
  });

  test('Rust retrieval passes only with no error, no degraded arm and every arm scored on every question', () => {
    const ok = { status: 'pass' as const, detail: '' };
    const base: EngineReport = { engine: 'rust', ran: true, init_path: 'p', init: ok, ms: 1, import_smoke: { import: ok, get: ok, search: ok, list: ok, pages_listed: 20, ms: 1 }, lme: wholeLme() };
    expect(rustStatus([base])).toEqual({ status: 'pass', detail: 'init, import, get and retrieval passed (p); 2 question(s) scored' });
    const m = { p_at_5: 0.2, r_at_5: 1, mrr: 1, ndcg_at_5: 1 };
    // One question scored on keyword only, the other errored, vector and hybrid degraded: this passed before.
    const broken = { ...wholeLme(), scored: 1, errors: 1, first_error: 'x', degraded: { vector: 1, hybrid: 1 }, all_arms: 0, arms: { keyword: m } };
    expect(rustStatus([{ ...base, lme: broken }]).status).toBe('fail');
    expect(rustStatus([{ ...base, lme: { ...wholeLme(), errors: 1 } }]).detail).toBe('LongMemEval retrieval was not whole: this run has an errored question');
    expect(rustStatus([{ ...base, lme: { ...wholeLme(), degraded: { vector: 1 } } }]).detail).toBe('LongMemEval retrieval was not whole: this run has a degraded question');
    // A missing arm (no row for it at all) is not counted as degraded, so the every-arm count catches it.
    expect(rustStatus([{ ...base, lme: { ...wholeLme(), all_arms: 1 } }]).detail).toBe('LongMemEval retrieval scored every arm on 1 of 2 questions');
    expect(rustStatus([{ ...base, lme: { ...wholeLme(), arms: { keyword: m, hybrid: m } } }]).detail).toBe('LongMemEval retrieval scored every arm on 2 of 2 questions (no vector score)');
    const row = (id: string, arms: string[]) => ({ question_id: id, question_type: 't', ms: { restore: 0, import: 0, embed: 0, search: 0 },
      arms: Object.fromEntries(arms.map(a => [a, { retrieved: [], mode_ran: a, degraded: [], ...m }])) }) as any;
    expect(allArmsCount([row('q1', ['keyword', 'vector', 'hybrid']), row('q2', ['keyword']), row('q3_abs', ['keyword', 'vector', 'hybrid'])])).toBe(1);
  });

  test('the known gap with any other Rust failure in the same run is not reported as only the known gap', () => {
    // The real shape of the known gap on master (run 47457037333): retrieval stops at its first import with the refusal.
    expect(rustStatus([knownGapRust()]).expected).toBe(RUST_IMPORT_GAP);
    const lme = knownGapRust().lme!;
    const mixed: Array<[string, Partial<EngineReport>]> = [
      ['retrieval failed: cli_timeout', { lme: { ...lme, first_error: `${CLI_TIMEOUT}: gbrain import ran over 180 s`, stopped_early: `stopped after question 1: ${CLI_TIMEOUT}` } }],
      ['2 errored questions', { lme: { ...lme, errors: 2 } }],
      ['retrieval stopped early: stopped before question 2: the 900 s budget', { lme: { ...lme, stopped_early: 'stopped before question 2: the 900 s budget for all questions ran out' } }],
      ['retrieval cleanup failed', { lme: { ...lme, cleanup_errors: ['snapshot dispose: x'] } }],
      ['LongMemEval retrieval did not run', { lme: undefined }],
      ['the mcp verb suite stopped: cli_timeout', { verbs: { ...knownGapRust().verbs!, mcp: { cases: [], seeded: false, error: `${CLI_TIMEOUT}: call ran over 180 s`, ms: 1 } } }],
      ['the cli verb suite did not run', { verbs: undefined }],
    ];
    for (const [why, patch] of mixed) {
      const s = rustStatus([{ ...knownGapRust(), ...patch }]);
      expect(s.status).toBe('fail');
      expect(s.expected).toBeUndefined();
      expect(s.detail).toContain('besides the known gap');
      expect(s.detail).toContain(why);
      expect(reportOf([{ ...knownGapRust(), ...patch }])).not.toContain(RUST_IMPORT_GAP);
    }
  });

  test('the known import gap on master stays a FAIL and says plainly that it is expected', () => {
    const ok = { status: 'pass' as const, detail: '' };
    const gap = { status: 'refuse' as const, detail: "engine_capability_missing: This brain's engine does not support readLedgerSource yet (it needs the persistence_journal capability), so nothing ran." };
    const base = knownGapRust();
    const s = rustStatus([base]);
    expect(s.status).toBe('fail');
    expect(s.expected).toBe(RUST_IMPORT_GAP);
    expect(RUST_IMPORT_GAP).toBe('Rust: import refused on master (engine_capability_missing persistence_journal) — expected until the Rust engine parts land');
    expect(reportOf([base])).toContain(`**${RUST_IMPORT_GAP}.** Rust engine: FAIL, so this run fails.`);
    // Any other refusal is not the known gap.
    expect(rustStatus([{ ...base, import_smoke: { ...base.import_smoke!, import: { status: 'refuse', detail: 'engine_capability_missing: vector_search' } } }]).expected).toBeUndefined();
    const wf = WORKFLOW();
    const step = wf.slice(wf.indexOf('- name: Fail when the Rust addon is missing or the Rust engine was not checked'));
    expect(step).toContain('if .rust.expected then .rust.expected');
  });

  test('the workflow fails unless the report says the Rust engine passed', () => {
    const wf = WORKFLOW();
    const step = wf.slice(wf.indexOf('- name: Fail when the Rust addon is missing or the Rust engine was not checked'));
    expect(step).toContain(`rust="$(jq -r '.rust.status // "unknown"' "$OUT/report.json"`);
    expect(step).toContain('if [ "$rust" != "pass" ]; then');
  });
});

describe('round-3 review fixes', () => {
  test('a non-finite score on one question makes the arm mean non-finite, so it never becomes the baseline', () => {
    const m1 = { p_at_5: 0.4, r_at_5: 1, mrr: 1, ndcg_at_5: 1 };
    const row = (id: string, mrr: number) => ({ question_id: id, question_type: 't', ms: { restore: 0, import: 0, embed: 0, search: 0 },
      arms: Object.fromEntries((['keyword', 'vector', 'hybrid'] as const).map(a => [a, { retrieved: [], mode_ran: a, degraded: [], ...m1, ...(a === 'vector' ? { mrr } : {}) }])) }) as any;
    const rows = [row('q1', Number.NaN), row('q2', 1)];
    expect(Number.isFinite(meanMetrics(rows, 'vector')!.mrr)).toBe(false);
    const arms = { keyword: meanMetrics(rows, 'keyword')!, vector: meanMetrics(rows, 'vector')!, hybrid: meanMetrics(rows, 'hybrid')! };
    const settings = { a: 1, questions: 2 };
    const lme = { questions: 2, answered: 2, errors: 0, degraded: {}, scoreable: 2, scored: 2, all_arms: 2, arms, settings };
    expect(baselineCandidates([{ engine: 'pglite', lme }], settings)).toEqual([]);
  });

  test('--write-baseline refuses an engine that ran a smaller sample than the run', () => {
    const m = { p_at_5: 0.2, r_at_5: 1, mrr: 1, ndcg_at_5: 1 };
    const settings = { a: 1, questions: 48 };
    const one = { questions: 1, answered: 1, errors: 0, degraded: {}, scoreable: 1, scored: 1, all_arms: 1, arms: { keyword: m, vector: m, hybrid: m }, settings };
    expect(baselineCandidates([{ engine: 'pglite', lme: one }], settings)).toEqual([]);
  });

  test('the summary calls a Rust import refusal expected only when it is the listed refusal exactly', () => {
    const at = (detail: string) => { const base = knownGapRust(); return [{ ...base, import_smoke: { ...base.import_smoke!, import: { status: 'refuse' as const, detail } } }]; };
    expect(rustStatus(at(knownGapRust().import_smoke!.import.detail)).expected).toBe(RUST_IMPORT_GAP);
    for (const detail of [
      "engine_capability_missing: This brain's engine does not support readSourceMembership yet (it needs the persistence_journal capability), so nothing ran.",
      "engine_capability_missing: This brain's engine does not support readLedgerSource yet (it needs the persistence_journal capability).",
    ]) {
      expect({ detail, expected: rustStatus(at(detail)).expected }).toEqual({ detail, expected: undefined });
      expect(reportOf(at(detail))).not.toContain(RUST_IMPORT_GAP);
    }
  });
});

describe('a keyword search that finds nothing', () => {
  test('scores 0 and counts in the mean, for the keyword and the hybrid arm', () => {
    const zero = { vector_enabled: false, degraded: [{ stage: 'keyword_zero' }, { stage: 'embed_unavailable', reason: 'opted_out' }] };
    expect(armOutcome('keyword', zero as any)).toEqual({ mode_ran: 'keyword', degraded: [] });
    expect(armOutcome('hybrid', { vector_enabled: true, degraded: [{ stage: 'keyword_zero' }] } as any)).toEqual({ mode_ran: 'hybrid', degraded: [] });
    const m0 = { p_at_5: 0, r_at_5: 0, mrr: 0, ndcg_at_5: 0 };
    const m1 = { p_at_5: 0.4, r_at_5: 1, mrr: 1, ndcg_at_5: 1 };
    const row = (id: string, m: typeof m0, degraded: unknown) => ({ question_id: id, question_type: 't', ms: { restore: 0, import: 0, embed: 0, search: 0 }, arms: { keyword: { retrieved: [], ...armOutcome('keyword', degraded as any), ...m } } });
    expect(meanMetrics([row('q1', m1, { vector_enabled: false, degraded: [] }), row('q2', m0, zero)], 'keyword')).toEqual({ p_at_5: 0.2, r_at_5: 0.5, mrr: 0.5, ndcg_at_5: 0.5 });
  });
});

describe('the dataset download and the report upload', () => {
  test('each download try and the step are bounded; the upload includes hidden paths', () => {
    const wf = WORKFLOW();
    const dl = wf.slice(wf.indexOf('- name: Download the LongMemEval-S dataset'), wf.indexOf('- name: Pull the local embedding model'));
    expect(dl).toMatch(/timeout-minutes: \d+/);
    expect(dl).toContain('--max-time 300');
    expect(dl).toContain('--connect-timeout 30');
    const up = wf.slice(wf.indexOf('- name: Upload the report'));
    expect(up.slice(0, up.indexOf('- name:', 10))).toContain('include-hidden-files: true');
  });
});
