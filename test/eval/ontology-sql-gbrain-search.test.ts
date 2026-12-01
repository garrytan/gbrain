/**
 * gbrain's search in the ontology-sql GB arms: a paid run gives gbrain its shipped embedder and reranker (Voyage)
 * through the run's metering proxy, and refuses any route that would let gbrain reach Voyage another way.
 *
 * Keyless: provider keys are stripped (enterHermeticEnv), the proxy's Voyage upstream is the local stub
 * (eval/runner/stub-upstream.ts) with no real key, and the ledger and budget run live in a temp directory.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { __unconfigureGatewayForTests } from 'gbrain/ai/gateway';
import { BudgetRun, closeLedgers, initLedger } from '../../eval/runner/budget-ledger.ts';
import { startMeteringProxy, type MeteringProxy } from '../../eval/runner/harness-metering-proxy.ts';
import { enterHermeticEnv, type HermeticEnv } from '../../eval/runner/hermetic-env.ts';
import { startStubUpstream, type StubUpstream } from '../../eval/runner/stub-upstream.ts';
import { gbrainTools } from '../../eval/runner/ontology-sql/agent-loop.ts';
import { loadCiSlice } from '../../eval/runner/ontology-sql/datasets.ts';
import { RunRefusal, gbrainSearchFor, parseArgs, runOntologySql } from '../../eval/runner/ontology-sql/run.ts';
import { GbrainNotMetered, exportPages, introspectSchema, loadIntoGbrain, type PageExport } from '../../eval/runner/ontology-sql/to-pages.ts';
import { DEFAULT_EMBEDDING_DIMENSIONS, DEFAULT_EMBEDDING_MODEL } from '../../node_modules/gbrain/src/core/ai/defaults.ts';

let env: HermeticEnv;
let work: string;
let exp: PageExport;
let run: BudgetRun;
let ledgerPath: string;
let stub: StubUpstream;
let proxy: MeteringProxy;

beforeAll(async () => {
  env = enterHermeticEnv('osql-gbrain-search-test');
  work = mkdtempSync(join(tmpdir(), 'osql-gbrain-search-'));
  const db = loadCiSlice(join(work, 'slice')).databases[0]!;
  exp = exportPages(db, await introspectSchema(db));
  ledgerPath = join(work, 'ledger.sqlite');
  initLedger({ ledgerPath, programCapUsd: 5, reason: 'ontology-sql gbrain search keyless test' });
  run = BudgetRun.open({ runner: 'osql-gbrain-search-test', budgetUsd: 5, ledgerPath });
  stub = await startStubUpstream();
  proxy = await startMeteringProxy({
    run, cellId: 'osql-gbrain-search-test', requestLogPath: join(work, 'proxy.jsonl'), bodiesDir: join(work, 'bodies'),
    labels: ['agent', 'gbrain'], upstreams: { voyage: stub.upstreams.voyage }, realKeys: {},
  });
});

afterAll(async () => {
  __unconfigureGatewayForTests();
  await proxy.close();
  await stub.close();
  run.close();
  closeLedgers();
  env.restore();
  rmSync(work, { recursive: true, force: true });
});

describe('a paid run searches with gbrain as shipped', () => {
  test('the Voyage stub behind the proxy receives the embedding and rerank calls', async () => {
    const search = gbrainSearchFor(proxy);
    if (search.kind !== 'shipped') throw new Error('expected a shipped search');
    expect(search).toMatchObject({ kind: 'shipped', voyageBaseUrl: proxy.baseUrls.voyage });
    const brain = await loadIntoGbrain(exp, search);
    try {
      expect(brain.skipped).toEqual([]);
      expect(brain.search).toEqual({
        kind: 'shipped', embedding_model: DEFAULT_EMBEDDING_MODEL, embedding_dimensions: DEFAULT_EMBEDDING_DIMENSIONS,
        mode: 'balanced', reranker_enabled: true, reranker_model: 'voyage:rerank-3-lite', expansion: false, voyage_base_url: proxy.baseUrls.voyage,
      });
      const importEmbeds = stub.requests.filter(r => r.route === 'voyage.embeddings').length;
      expect(importEmbeds).toBeGreaterThan(0);

      const tools = gbrainTools(brain.engine);
      const result = await tools.execute('query', { query: 'which customer placed each order' });
      expect(result).toContain('tables/');
      expect(stub.requests.filter(r => r.route === 'voyage.embeddings').length).toBeGreaterThan(importEmbeds);
      const rerank = stub.requests.filter(r => r.route === 'voyage.rerank');
      expect(rerank.length).toBeGreaterThan(0);
      expect(new Set(stub.requests.map(r => r.provider))).toEqual(new Set(['voyage']));
      expect(new Set(stub.requests.filter(r => r.route === 'voyage.embeddings').map(r => r.model))).toEqual(new Set(['voyage-4']));
      expect(new Set(rerank.map(r => r.model))).toEqual(new Set(['rerank-3-lite']));

      const log = proxy.stats().byLabel.gbrain;
      expect(log?.requests ?? 0).toBe(stub.requests.length);
      expect(stub.requests.every(r => r.headers.get('authorization') !== search.voyageKey && !String(r.headers.get('authorization')).includes('mpwp-'))).toBe(true);
    } finally {
      await brain.close();
    }
  }, 60_000);
});

describe('a paid run refuses when gbrain would embed without the proxy', () => {
  test('a Voyage route that is not the metering proxy refuses before any request', async () => {
    const fetchSpy = spyOn(globalThis, 'fetch');
    const before = stub.requests.length;
    try {
      const token = proxy.envFor('gbrain').VOYAGE_API_KEY!;
      const direct = { kind: 'shipped' as const, proxyUrl: proxy.url, voyageBaseUrl: 'https://api.voyageai.com/v1', voyageKey: token };
      await expect(loadIntoGbrain(exp, direct)).rejects.toBeInstanceOf(GbrainNotMetered);
      const realKey = { kind: 'shipped' as const, proxyUrl: proxy.url, voyageBaseUrl: proxy.baseUrls.voyage, voyageKey: 'pa-not-a-proxy-token' };
      await expect(loadIntoGbrain(exp, realKey)).rejects.toThrow(/proxy token/);
      const remote = { kind: 'shipped' as const, proxyUrl: 'http://10.0.0.5:8080', voyageBaseUrl: 'http://10.0.0.5:8080/voyage/v1', voyageKey: token };
      await expect(loadIntoGbrain(exp, remote)).rejects.toThrow(/loopback/);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(stub.requests.length).toBe(before);
    } finally { fetchSpy.mockRestore(); }
  });

  test('a proxy with no Voyage route refuses', async () => {
    const bare = await startMeteringProxy({ run, cellId: 'osql-no-voyage', requestLogPath: join(work, 'bare.jsonl'), bodiesDir: join(work, 'bare'), labels: ['agent', 'gbrain'], upstreams: {}, realKeys: {} });
    try {
      let code: string | null = null;
      try { gbrainSearchFor(bare); } catch (e) { code = e instanceof RunRefusal ? e.code : String(e); }
      expect(code).toBe('GBRAIN_NOT_METERED');
    } finally { await bare.close(); }
  });

  test('a paid GB run without a Voyage key refuses before it opens the budget run or sends anything', async () => {
    const fetchSpy = spyOn(globalThis, 'fetch');
    try {
      const argv = ['--dataset', 'wwi', '--arm', 'GB', '--model', 'claude-opus-5-5', '--output', join(work, 'paid-gb'), '--paid', '--budget-run-id', run.runId, '--budget-ledger', ledgerPath, '--paid-window', 'pw-test', '--window-cap-usd', '1000'];
      let code: string | null = null;
      try { await runOntologySql(parseArgs(argv)); } catch (e) { code = e instanceof RunRefusal ? e.code : String(e); }
      expect(code).toBe('GBRAIN_NOT_METERED');
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally { fetchSpy.mockRestore(); }
  });
});
