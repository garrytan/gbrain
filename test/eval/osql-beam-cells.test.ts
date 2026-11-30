import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BudgetRun, closeLedgers, initLedger } from '../../eval/runner/budget-ledger.ts';
import { aoCellEnv } from '../../eval/runner/harness-cell.ts';
import { startMeteringProxy } from '../../eval/runner/harness-metering-proxy.ts';
import { startStubUpstream } from '../../eval/runner/stub-upstream.ts';
import { AO_PROVIDERS, aoChildEnv, harnessCredentials, splitModel, validateSpec, type CellSpec, type ResolvedCell } from '../../eval/runner/harness-cell.ts';
import { AO_EMBED_MODEL, BEAM_CO_JUDGE_FOR, BEAM_PROTOCOL_JUDGE, MODELS_UNDER_TEST, ONTOLOGY_BUILDER_MODEL, REASONING_SETTING, type ModelUnderTest } from '../../eval/runner/ontology-sql/models.ts';

const DIR = join(import.meta.dir, '../../eval/harness-provider/cells/ontology-sql');
const cells = readdirSync(DIR).filter(f => f.endsWith('.json')).sort().map(f => ({ file: f, spec: JSON.parse(readFileSync(join(DIR, f), 'utf8')) as CellSpec }));
const readerOf = (answer: string): string => answer.startsWith('particle:') ? answer : splitModel(answer).model;
const bare = (id: string): string => splitModel(id).model;

describe('ontology-sql BEAM lane cells', () => {
  test('cover three arms x every model under test, once each', () => {
    const grid = cells.map(c => `${c.spec.provider}/${readerOf(c.spec.models.answer!)}`).sort();
    const want = ['gbrain', 'ao-graph', 'ao-vector'].flatMap(p => MODELS_UNDER_TEST.map(m => `${p}/${m}`)).sort();
    expect(grid).toEqual(want);
  });

  test.each(cells)('$file validates and follows the preregistration', ({ spec }) => {
    expect(validateSpec(spec)).toBe(spec);
    expect(spec).toMatchObject({ dataset: 'beam', split: '100k', mode: 'rag', seal: 'sealed', target_tokens: 8000, k: 10 });
    expect(spec.questions).toEqual({ units: Array.from({ length: 20 }, (_, i) => String(i + 1)) });
    const reader = readerOf(spec.models.answer!) as ModelUnderTest;
    expect(MODELS_UNDER_TEST).toContain(reader);
    expect(bare(spec.models.judge!)).toBe(BEAM_PROTOCOL_JUDGE);
    expect(bare(spec.models.co_judge!)).toBe(BEAM_CO_JUDGE_FOR[reader]);
    expect(splitModel(spec.models.co_judge!).llm).not.toBe(splitModel(spec.models.answer!).llm);
    const cfg = spec.provider_config ?? {};
    if (AO_PROVIDERS.includes(spec.provider)) {
      expect(cfg.embed_model).toBe(AO_EMBED_MODEL);
      expect(cfg.token_budget).toBe(8000);
      if (spec.provider === 'ao-graph') expect(cfg.builder_model).toBe(ONTOLOGY_BUILDER_MODEL);
      else expect(cfg.builder_model).toBeUndefined();
    } else {
      expect(spec.provider).toBe('gbrain');
      expect(cfg.extraction_model).toBe(`anthropic:${ONTOLOGY_BUILDER_MODEL}`);
      expect(cfg.extraction_source).toBeUndefined();
      expect(cfg.expand).toBe(false);
      expect(cfg.delivered_tokens).toBe(8100);
      expect(cfg.trim_to_delivered).toBe(true);
      expect((cfg.search_config as Record<string, string>)['search.reranker.model']).toBe('voyage:rerank-3-lite');
      expect(cfg.embedding_model).toBe('voyage:voyage-4');
    }
    expect(JSON.stringify(spec)).not.toMatch(/gpt-4o|gpt-5\.4-mini|sonnet|haiku|fable|gpt-4\.1/i);
  });

  test('credentials name the co-judge family', () => {
    const sol = cells.find(c => c.spec.provider === 'ao-vector' && readerOf(c.spec.models.answer!) === 'gpt-6.2-sol')!.spec;
    expect(harnessCredentials(sol, { dataset_judge_model: 'gemini:gemini-3.5-flash' } as ResolvedCell).sort()).toEqual(['anthropic', 'gemini', 'openai']);
  });
});

describe('co-judge validation', () => {
  const base = cells[0]!.spec;
  test.each([
    ['not provider:model', 'gpt-6.2-sol', 'must be "<llm>:<model>"'],
    ['particle', 'particle:particle-1', 'particle-1 never judges'],
    ['same family as the reader', base.models.answer!, 'another family'],
  ])('refuses a co-judge that is %s', (_label, coJudge, message) => {
    expect(() => validateSpec({ ...base, models: { ...base.models, co_judge: coJudge } })).toThrow(message);
  });
});

describe('aoChildEnv', () => {
  test('passes only Auto-Ontology role variables', () => {
    const profile = {
      REASONING_ENDPOINT: 'http://127.0.0.1:1/ao/v1', REASONING_API_KEY: 'mpwp-x', REASONING_MODEL: 'azure/anthropic/claude-opus-5-5',
      EMBED_ENDPOINT: 'http://127.0.0.1:1/ao/v1', EMBED_API_KEY: 'mpwp-x', EMBED_MODEL: 'voyage-4-large',
      RERANK_MODEL: 'rerank-2.5', NON_REASONING_MODEL: 'x',
      OPENAI_API_KEY: 'mpwp-x', OPENAI_BASE_URL: 'http://127.0.0.1:1/openai/v1', HOME: '/root', REASONING_ENDPOINT_EXTRA: 'no',
    };
    expect(Object.keys(aoChildEnv(profile)).sort()).toEqual(['EMBED_API_KEY', 'EMBED_ENDPOINT', 'EMBED_MODEL', 'NON_REASONING_MODEL',
      'REASONING_API_KEY', 'REASONING_ENDPOINT', 'REASONING_MODEL', 'RERANK_MODEL']);
  });
});

describe('reasoning effort (plan F10)', () => {
  test.each(cells)('$file names REASONING_SETTING for its reader and co-judge', ({ spec }) => {
    for (const role of ['answer', 'co_judge'] as const) {
      const id = spec.models[role]!;
      const setting = REASONING_SETTING[readerOf(id) as ModelUnderTest];
      const want = setting && 'reasoning_effort' in setting ? setting.reasoning_effort : undefined;
      expect(spec.models.reasoning_effort?.[role]).toBe(want);
    }
  });

  const base = cells.find(c => c.file === 'beam-100k-ao-vector-sol.json')!.spec;
  test.each([
    ['an Anthropic reader', { ...base.models, answer: 'anthropic:claude-opus-5-5', co_judge: 'openai:gpt-6.2-sol', reasoning_effort: { answer: 'medium' } }, 'cannot send'],
    ['particle-1 below high', { ...base.models, answer: 'particle:particle-1', reasoning_effort: { answer: 'low' } }, 'cannot send'],
    ['an unknown effort', { ...base.models, reasoning_effort: { answer: 'extreme' } }, 'must be one of'],
    ['the protocol judge', { ...base.models, reasoning_effort: { judge: 'medium' } }, 'only answer and co_judge'],
    ['a co-judge the cell does not name', { answer: base.models.answer, judge: base.models.judge, reasoning_effort: { co_judge: 'medium' } }, 'needs models.co_judge'],
  ])('refuses an effort for %s', (_label, models, message) => {
    expect(() => validateSpec({ ...base, models: models as CellSpec['models'] })).toThrow(message);
  });
});

describe('AO cells get the proxy AO route profile environment', () => {
  test.each(cells.filter(c => AO_PROVIDERS.includes(c.spec.provider)))('$file: role variables on the proxy, nothing sent upstream', async ({ spec }) => {
    const dir = mkdtempSync(join(tmpdir(), 'osql-ao-cell-env-'));
    const ledgerPath = join(dir, 'ledger.sqlite');
    initLedger({ ledgerPath, programCapUsd: 1, reason: 'keyless AO cell env test' });
    const run = BudgetRun.open({ runner: 'osql-ao-cell-env-test', budgetUsd: 1, ledgerPath });
    const stub = await startStubUpstream();
    const requestLogPath = join(dir, 'requests.jsonl');
    const proxy = await startMeteringProxy({ run, cellId: 'osql-ao-cell-env', requestLogPath, bodiesDir: join(dir, 'bodies'),
      labels: ['harness', 'ao'], realKeys: {}, upstreams: stub.upstreams, aoProfile: {} });
    try {
      const env = aoCellEnv(spec, proxy);
      expect(Object.keys(env).sort()).toEqual(['EMBED', 'NON_REASONING', 'REASONING', 'RERANK'].flatMap(r => ['API_KEY', 'ENDPOINT', 'MODEL'].map(f => `${r}_${f}`)).sort());
      for (const [k, v] of Object.entries(env)) {
        if (k.endsWith('_ENDPOINT')) expect(v.startsWith(proxy.aoBaseUrl!)).toBe(true);
        if (k.endsWith('_API_KEY')) expect(v).toBe(proxy.tokens.ao);
      }
      expect(env.REASONING_MODEL).toBe(`azure/anthropic/${ONTOLOGY_BUILDER_MODEL}`);
      expect(env.EMBED_MODEL).toBe(`voyage/${AO_EMBED_MODEL}`);
      expect(stub.requests.length).toBe(0);
      expect(existsSync(requestLogPath)).toBe(false);
    } finally {
      await proxy.close();
      stub.close();
      run.close();
      closeLedgers();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('refuses without the AO route profile', () => {
    const spec = cells.find(c => c.spec.provider === 'ao-graph')!.spec;
    expect(() => aoCellEnv(spec, { url: 'http://127.0.0.1:1', aoBaseUrl: null, tokens: { ao: 'mpwp-x' } })).toThrow('AO route profile');
  });
});
