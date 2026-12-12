import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { ALL_SOURCES } from '../src/core/source-id.ts';
import { defaultEvidenceRetriever, formatEvidenceBlock, runPhaseGradeTakes, type JudgeVerdict } from '../src/core/cycle/grade-takes.ts';
import { configureGateway, __setEmbedTransportForTests, resetGateway } from '../src/core/ai/gateway.ts';
import { invokeAI } from '../src/core/ai/invocation-guard.ts';
import { BudgetMeter } from '../src/core/cycle/budget-meter.ts';
import * as hybrid from '../src/core/search/hybrid.ts';
import type { OperationContext } from '../src/core/operations.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';

let engine: PGLiteEngine;
const ctx = (sourceId: string = ALL_SOURCES): OperationContext => ({
  engine, sourceId, config: {} as never, logger: { info() {}, warn() {}, error() {} }, remote: false, dryRun: false,
});
const verdict: JudgeVerdict = { verdict: 'correct', reasoning: 'fixture', confidence: 0.7 };
const model = 'anthropic:claude-sonnet-4-6';
let embeds = 0;

beforeAll(async () => {
  engine = new PGLiteEngine();
  configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: { OPENAI_API_KEY: 'test' } });
  __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
    embeds++;
    return { embeddings: values.map(() => Array(1536).fill(0.1)) };
  }) as never);
  await engine.connect({});
  await engine.initSchema();
  for (const sourceId of ['source-a', 'source-b']) {
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [sourceId]);
    const claim = `Quartz inventory ${sourceId} doubled`;
    const page = await engine.putPage('notes/shared', { type: 'note', title: 'Shared', compiled_truth: claim }, { sourceId });
    await engine.addTakesBatch([{ page_id: page.id, row_num: 1, kind: 'bet', holder: 'world', claim, weight: 0.7, since_date: '2019-01-01' }]);
    const slug = `notes/outcome-${sourceId}`;
    await engine.putPage(slug, { type: 'note', title: 'Quartz inventory', compiled_truth: claim }, { sourceId });
    await installFixtureChunks(engine, slug, [{ chunk_index: 0, chunk_text: claim, chunk_source: 'compiled_truth',
      embedding: new Float32Array(1536).fill(0.1), token_count: 6 }], { sourceId });
  }
}, 60_000);

beforeEach(async () => {
  await engine.executeRaw('DELETE FROM take_grade_cache');
  await engine.updateSourceConfig('source-a', { background_chat: true });
  await engine.updateSourceConfig('source-b', { background_chat: false });
});

afterAll(async () => {
  __setEmbedTransportForTests(null);
  resetGateway();
  await engine.disconnect();
});

test('global grading scopes both the work window and evidence, even for colliding slugs', async () => {
  const prompts: string[] = [];
  const result = await runPhaseGradeTakes(ctx(), { model, judge: async ({ take, evidence }) => {
    prompts.push(`${take.claim}\n${evidence}`);
    return verdict;
  } });
  expect(result.details?.takes_scanned).toBe(1);
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain('notes/outcome-source-a');
  expect(prompts[0]).not.toContain('source-b');
});

test('a scoped cycle never grades the other source, even if both permit chat', async () => {
  await engine.updateSourceConfig('source-b', { background_chat: true });
  const claims: string[] = [];
  await runPhaseGradeTakes(ctx('source-b'), { model, evidenceRetriever: async () => '', judge: async ({ take }) => {
    claims.push(take.claim);
    return verdict;
  } });
  expect(claims).toEqual(['Quartz inventory source-b doubled']);
});

test('empty evidence scope beats scalar scope and performs no retrieval', async () => {
  const [take] = await engine.listTakes({ sourceId: 'source-a' });
  const before = embeds;
  const input = { ...take!, claim: 'Quartz inventory uncached' };
  const search = spyOn(hybrid, 'hybridSearch');
  try {
    expect(await defaultEvidenceRetriever(engine, input, { sourceIds: [], sourceId: 'source-a' })).toBe(formatEvidenceBlock(input, []));
    expect(search).not.toHaveBeenCalled();
  } finally {
    search.mockRestore();
  }
  expect(embeds).toBe(before);
});

test('global evidence disables incidental chat and drops out-of-scope search hits before page reads', async () => {
  const [take] = await engine.listTakes({ sourceId: 'source-a' });
  const slug = 'notes/outcome-source-b';
  const page = await engine.getPage(slug, { sourceId: 'source-b' });
  const getPage = spyOn(engine, 'getPage');
  const search = spyOn(hybrid, 'hybridSearch').mockResolvedValue([{
    slug, page_id: page!.id, source_id: 'source-b', chunk_text: 'withheld',
  } as never]);
  try {
    expect(await defaultEvidenceRetriever(engine, take!, {})).toBe(formatEvidenceBlock(take!, []));
    expect(search.mock.calls[0]?.[2]).toMatchObject({
      sourceIds: ['default', 'source-a'], expansion: false, decide: { off: true }, crossModal: 'text',
    });
    expect(getPage).not.toHaveBeenCalled();
  } finally {
    search.mockRestore();
    getPage.mockRestore();
  }
});

test('an empty policy intersection skips before reading the grading window', async () => {
  const list = spyOn(engine, 'listTakes');
  try {
    const result = await runPhaseGradeTakes(ctx('source-b'), { model, judge: async () => verdict });
    expect(result.status).toBe('skipped');
    expect(result.details?.reason).toBe('source_background_chat_off');
    expect(list).not.toHaveBeenCalled();
  } finally {
    list.mockRestore();
  }
});

test('unresolved page identities are never sent, even if the slug also exists in a permitted source', async () => {
  const reads = spyOn(engine, 'readPageTrustRows').mockResolvedValue([]);
  let calls = 0;
  try {
    const result = await runPhaseGradeTakes(ctx(), {
      model, judge: async () => { calls++; return verdict; }, evidenceRetriever: async () => { calls++; return ''; },
    });
    expect(reads.mock.calls[0]?.[0].ids).toHaveLength(1);
    expect(result.details?.verdicts_written).toBe(0);
    expect(calls).toBe(0);
  } finally {
    reads.mockRestore();
  }
});

const judgeDispatch = (run: () => Promise<JudgeVerdict>) =>
  invokeAI({ model, kind: 'chat', operation: 'test.judge' }, run, () => null);

test('revoking the take during evidence retrieval prevents both retrieval chat and a budget debit', async () => {
  const meter = new BudgetMeter({ phase: 'grade_takes', budgetUsd: 1 });
  const check = spyOn(meter, 'check');
  let calls = 0;
  const result = await runPhaseGradeTakes(ctx(), {
    model, meter, evidenceRetriever: async () => {
      await engine.updateSourceConfig('source-a', { background_chat: false });
      await judgeDispatch(async () => { calls++; return verdict; });
      return '';
    },
    judge: async () => { calls++; return verdict; },
  });
  expect(calls).toBe(0);
  expect(check).not.toHaveBeenCalled();
  expect(result.details?.judge_calls_failed).toBe(0);
});

test('a refused primary refunds its estimate and writes no verdict or parse failure', async () => {
  const meter = new BudgetMeter({ phase: 'grade_takes', budgetUsd: 1 });
  const refund = spyOn(meter, 'refundCall');
  let sent = false;
  const result = await runPhaseGradeTakes(ctx(), {
    model, meter, evidenceRetriever: async () => '', judge: async () => {
      await engine.updateSourceConfig('source-a', { background_chat: false });
      return judgeDispatch(async () => { sent = true; return verdict; });
    },
  });
  expect(refund).toHaveBeenCalledTimes(1);
  expect(sent).toBe(false);
  expect(meter.totalSpent).toBe(0);
  expect(result.details).toMatchObject({ judge_calls_failed: 0, verdicts_written: 0, warnings: [] });
  expect(await engine.getConfig('grade_takes.parse_backoff')).toBeNull();
});

test('a later ensemble refusal never refunds a completed primary', async () => {
  const meter = new BudgetMeter({ phase: 'grade_takes', budgetUsd: 1 });
  let debited = 0;
  let attempted = 0;
  let sent = 0;
  const result = await runPhaseGradeTakes(ctx(), {
    model, meter, evidenceRetriever: async () => '', useEnsemble: true,
    judge: () => judgeDispatch(async () => { debited = meter.totalSpent; return verdict; }),
    ensembleJudges: [{ modelId: model, fn: async () => {
      attempted++;
      await engine.updateSourceConfig('source-a', { background_chat: false });
      return judgeDispatch(async () => { sent++; return verdict; });
    } }],
  });
  expect(debited).toBeGreaterThan(0);
  expect(attempted).toBe(1);
  expect(sent).toBe(0);
  expect(meter.totalSpent).toBe(debited);
  expect(result.details).toMatchObject({ judge_calls_failed: 0, judge_calls_succeeded: 1, verdicts_written: 0, warnings: [] });
});

test('a changed evidence source incarnation at dispatch invalidates the whole prompt', async () => {
  await engine.updateSourceConfig('source-b', { background_chat: true });
  const meter = new BudgetMeter({ phase: 'grade_takes', budgetUsd: 1 });
  let sent = false;
  let observed = '';
  const result = await runPhaseGradeTakes(ctx(), {
    model, meter, takeLimit: 1, judge: async ({ take, evidence }) => {
      const other = take.claim.includes('source-a') ? 'source-b' : 'source-a';
      observed = evidence.includes(`notes/outcome-${other}`) ? 'other source' : '';
      await engine.executeRaw('DELETE FROM page_projection_jobs WHERE source_incarnation=(SELECT incarnation FROM sources WHERE id=$1)', [other]);
      await engine.executeRaw('DELETE FROM page_write_guards WHERE source_incarnation=(SELECT incarnation FROM sources WHERE id=$1)', [other]);
      await engine.executeRaw('UPDATE sources SET incarnation = gen_random_uuid() WHERE id = $1', [other]);
      return judgeDispatch(async () => { sent = true; return verdict; });
    },
  });
  expect(observed).toBe('other source');
  expect(result.details?.warnings).toEqual([]);
  expect(sent).toBe(false);
  expect(meter.totalSpent).toBe(0);
  expect(result.details).toMatchObject({ judge_calls_failed: 0, verdicts_written: 0 });
});
