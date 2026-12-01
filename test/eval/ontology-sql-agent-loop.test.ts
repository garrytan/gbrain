/**
 * The ontology-sql agent loop (eval/runner/ontology-sql/agent-loop.ts): budgets, the nudge, outcome typing for every
 * failure kind, the retry rule, and a broken gbrain adapter that the pilot check must fail.
 *
 * Keyless throughout: provider keys are stripped from the process, the clients get fake keys and loopback base URLs,
 * and every request goes to a local stub, a dead loopback port or the metering proxy in front of them. A client
 * pointed at a real provider host refuses before it sends anything.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BudgetRun, closeLedgers, initLedger } from '../../eval/runner/budget-ledger.ts';
import { startMeteringProxy } from '../../eval/runner/harness-metering-proxy.ts';
import { enterHermeticEnv, type HermeticEnv } from '../../eval/runner/hermetic-env.ts';
import { createMeteredTestCell, type MeteredTestCell } from '../../eval/runner/metering-proxy-testkit.ts';
import {
  ProviderFailure, RUN_SQL_BUDGET, TOOL_CALL_BUDGET, UnmeteredProviderError, anthropicClient, openaiClient, particleClient, providerClient, runUnit, scriptedClient,
  type GbrainTools, type ModelClient, type ScriptStep,
} from '../../eval/runner/ontology-sql/agent-loop.ts';
import { loadCiSlice } from '../../eval/runner/ontology-sql/datasets.ts';
import { pilotCheck, shouldRetry } from '../../eval/runner/ontology-sql/run.ts';
import type { OsqlDatabase, OsqlTask } from '../../eval/runner/ontology-sql/types.ts';

let env: HermeticEnv;
let work: string;
let db: OsqlDatabase;
let task: OsqlTask;
beforeAll(() => {
  env = enterHermeticEnv('osql-loop-test');
  work = mkdtempSync(join(tmpdir(), 'osql-loop-'));
  const slice = loadCiSlice(work);
  db = slice.databases[0]!;
  task = slice.tasks[0]!;
});
afterAll(() => { rmSync(work, { recursive: true, force: true }); env.restore(); });

const cells: MeteredTestCell[] = [];
afterEach(async () => { for (const c of cells.splice(0)) await c.close(); closeLedgers(); });

const unit = (client: ModelClient, extra: Partial<Parameters<typeof runUnit>[0]> = {}) =>
  runUnit({ arm: 'C2', task, db, client, gbrain: null, evidence: 'with-evidence', attempt: 1, traceDir: null, ...extra });
const script = (steps: ScriptStep[]) => scriptedClient('fake:scripted', (_r, turn) => steps[turn] ?? { text: 'no more steps' });
const call = (name: string, input: Record<string, unknown>) => ({ calls: [{ name, input }] });

/** A loopback stub answering every POST with `respond`'s status and body; `requests` collects what it was sent. */
function stub(respond: (body: any, url: string) => { status: number; body: unknown }) {
  const requests: Array<{ url: string; headers: Headers; body: any }> = [];
  const server = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    async fetch(req) {
      const body = await req.json().catch(() => null);
      requests.push({ url: new URL(req.url).pathname, headers: req.headers, body });
      const r = respond(body, req.url);
      return typeof r.body === 'string' ? new Response(r.body, { status: r.status }) : Response.json(r.body, { status: r.status });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, requests, stop: () => server.stop(true) };
}

/** A loopback port with nothing listening: connecting to it is refused before any byte is sent. */
async function deadPort(): Promise<number> {
  const s = createServer();
  await new Promise<void>(r => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>(r => s.close(() => r()));
  return port;
}

const anthropicSubmit = { id: 'm1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'tool_use',
  content: [{ type: 'thinking', thinking: 'plan', signature: 'sig' }, { type: 'tool_use', id: 'tu1', name: 'submit', input: { sql: 'SELECT 1' } }], usage: { input_tokens: 10, output_tokens: 5 } };
const responsesSubmit = { id: 'r1', object: 'response', status: 'completed', model: 'gpt-6.2-sol',
  output: [{ id: 'rs_1', type: 'reasoning', summary: [], encrypted_content: 'enc-1' }, { id: 'fc_1', type: 'function_call', status: 'completed', call_id: 'call_1', name: 'submit', arguments: '{"sql":"SELECT 1"}' }],
  usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 3 } } };
const chatSubmit = (model: string) => ({ id: 'c1', model, choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'submit', arguments: '{"sql":"SELECT 1"}' } }] } }], usage: { prompt_tokens: 10, completion_tokens: 5 } });

describe('budgets and the nudge', () => {
  test('run_sql stops at 10 runs and the unit ends with no output at 24 tool calls', async () => {
    const { prediction, trace } = await unit(scriptedClient('fake:scripted', () => call('run_sql', { sql: 'SELECT 1' })));
    expect(prediction).toMatchObject({ outcome: 'no_output', sql: null, tool_calls: TOOL_CALL_BUDGET, sql_runs: RUN_SQL_BUDGET });
    expect(trace.events.filter(e => e.result.includes('"rows"'))).toHaveLength(RUN_SQL_BUDGET);
    expect(trace.events.slice(RUN_SQL_BUDGET).every(e => e.result.includes('run_sql budget used up'))).toBe(true);
  });

  test('calls past the tool budget in one turn do not run', async () => {
    const many = { calls: Array.from({ length: 30 }, () => ({ name: 'run_sql', input: { sql: 'SELECT 1' } })) };
    const { prediction, trace } = await unit(script([many]));
    expect(prediction.tool_calls).toBe(TOOL_CALL_BUDGET);
    expect(trace.events.filter(e => !e.counted)).toHaveLength(6);
  });

  test('one nudge after a turn without tools, then no output', async () => {
    expect((await unit(script([{ text: 'thinking' }, call('submit', { sql: 'SELECT 2' })]))).prediction).toMatchObject({ outcome: 'answered', sql: 'SELECT 2' });
    expect((await unit(script([{ text: 'a' }, { text: 'b' }]))).prediction).toMatchObject({ outcome: 'no_output', sql: null });
  });
});

describe('outcome typing', () => {
  const keys = { ANTHROPIC_API_KEY: 'test-not-a-key', OPENAI_API_KEY: 'test-not-a-key', PARTICLE_API_KEY: 'test-not-a-key' };
  const envFor = (url: string) => ({ ...keys, ANTHROPIC_BASE_URL: url, OPENAI_BASE_URL: `${url}/v1`, PARTICLE_BASE_URL: `${url}/v1` });

  test('a client that would reach a real provider host refuses before sending', () => {
    for (const model of ['claude-opus-5-5', 'gpt-6.2-sol', 'particle:particle-1']) {
      expect(() => providerClient(model, { ...keys })).toThrow(UnmeteredProviderError);
      expect(() => providerClient(model, { ...keys, ANTHROPIC_BASE_URL: 'https://api.anthropic.com', OPENAI_BASE_URL: 'https://api.openai.com/v1', PARTICLE_BASE_URL: 'https://api.particle.ai/v1' })).toThrow(/PROVIDER_NOT_METERED/);
    }
  });

  test('answers and safety stops from each provider', async () => {
    const s = stub((body, url) => {
      if (url.endsWith('/v1/messages')) return { status: 200, body: body.messages.length > 0 && body.system.includes('refuse-me') ? { ...anthropicSubmit, stop_reason: 'refusal', content: [] } : anthropicSubmit };
      if (url.endsWith('/v1/responses')) return { status: 200, body: body.instructions.includes('refuse-me') ? { ...responsesSubmit, output: [{ type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: 'no' }] }] } : responsesSubmit };
      return { status: 200, body: body.messages[0].content.includes('refuse-me') ? { id: 'c', choices: [{ finish_reason: 'content_filter', message: { role: 'assistant', content: '' } }], usage: {} } : chatSubmit(body.model) };
    });
    try {
      for (const model of ['claude-opus-5-5', 'gpt-6.2-sol', 'particle:particle-1']) {
        expect((await unit(providerClient(model, envFor(s.url)))).prediction).toMatchObject({ outcome: 'answered', sql: 'SELECT 1' });
      }
      const refusing = (c: ModelClient): ModelClient => ({ model: c.model, next: r => c.next({ ...r, system: r.system + ' refuse-me', messages: r.messages.map(m => m.role === 'user' ? { ...m, text: 'refuse-me ' + m.text } : m) }) });
      for (const model of ['claude-opus-5-5', 'gpt-6.2-sol', 'particle:particle-1']) {
        expect((await unit(refusing(providerClient(model, envFor(s.url))))).prediction.outcome).toBe('model_refusal');
      }
      const anthropic = s.requests.find(r => r.url === '/v1/messages')!;
      expect(anthropic.body.temperature).toBeUndefined();
      expect(anthropic.body.tool_choice).toBeUndefined();
      expect(anthropic.body.max_tokens).toBeGreaterThanOrEqual(4096);
      expect(anthropic.body.tools.map((t: { name: string }) => t.name)).toEqual(['run_sql', 'submit']);
      const sol = s.requests.find(r => r.body?.model === 'gpt-6.2-sol')!;
      expect(sol.url).toBe('/v1/responses');
      expect(sol.body).toMatchObject({ reasoning: { effort: 'medium' }, max_output_tokens: 32_000, store: false, include: ['reasoning.encrypted_content'], tool_choice: 'auto' });
      expect(sol.body.reasoning_effort).toBeUndefined();
      expect(sol.body.tools.map((t: { type: string; name: string; strict: boolean }) => [t.type, t.name, t.strict])).toEqual([['function', 'run_sql', false], ['function', 'submit', false]]);
      const particle = s.requests.find(r => r.body?.model === 'particle-1')!;
      expect(particle.body.reasoning_effort).toBe('high');
      expect(particle.headers.get('authorization')).toBe('Bearer test-not-a-key');
    } finally { s.stop(); }
  });

  test('Sol on the Responses API: a tool result goes back with the turn\'s encrypted reasoning and call, ids stripped', async () => {
    let turn = 0;
    const s = stub(() => (turn++ === 0
      ? { status: 200, body: { ...responsesSubmit, output: [responsesSubmit.output[0], { ...responsesSubmit.output[1], name: 'run_sql', arguments: '{"sql":"SELECT 1"}' }] } }
      : { status: 200, body: { ...responsesSubmit, output: [{ id: 'rs_2', type: 'reasoning', summary: [], encrypted_content: 'enc-2' }, { id: 'fc_2', type: 'function_call', call_id: 'call_2', name: 'submit', arguments: '{"sql":"SELECT 2"}' }] } }));
    try {
      const { prediction } = await unit(openaiClient('gpt-6.2-sol', envFor(s.url)));
      expect(prediction).toMatchObject({ outcome: 'answered', sql: 'SELECT 2', sql_runs: 1 });
      const input = s.requests[1].body.input as Array<Record<string, unknown>>;
      expect(input[0]).toMatchObject({ role: 'user' });
      expect(input.slice(1)).toEqual([
        { type: 'reasoning', summary: [], encrypted_content: 'enc-1' },
        { type: 'function_call', call_id: 'call_1', name: 'run_sql', arguments: '{"sql":"SELECT 1"}' },
        { type: 'function_call_output', call_id: 'call_1', output: expect.any(String) },
      ]);
      expect(s.requests[1].body.instructions).toBe(s.requests[0].body.instructions);
    } finally { s.stop(); }
  });

  test('HTTP failures map to budget_refused, transport_error, harness_error and no_output', async () => {
    const cases: Array<[number, string, string, boolean | undefined]> = [
      [402, '{"error":{"type":"mpw_budget_refused"}}', 'budget_refused', undefined],
      [502, '{"error":{"type":"mpw_proxy_upstream_unreachable"}}', 'transport_error', false],
      [504, '{"error":{"type":"mpw_proxy_upstream_lost"}}', 'transport_error', false],
      [429, '{"error":"slow down"}', 'transport_error', false],
      [400, '{"error":{"message":"invalid tool schema"}}', 'harness_error', false],
      [400, '{"error":{"message":"prompt is too long"}}', 'no_output', undefined],
      [400, '{"error":{"code":"invalid_prompt","message":"flagged under our usage policy"}}', 'model_refusal', undefined],
      [200, 'not json', 'harness_error', false],
    ];
    for (const [status, body, outcome, pre] of cases) {
      const s = stub(() => ({ status, body }));
      try {
        const { prediction } = await unit(anthropicClient('claude-opus-5-5', envFor(s.url)));
        expect({ status, outcome: prediction.outcome as string }).toEqual({ status, outcome });
        expect(prediction.proven_pre_send).toBe(pre);
        expect(prediction.sql).toBeNull();
      } finally { s.stop(); }
    }
  });

  test('a refused connection is proven before sending; the proxy proves it only on the particle route', async () => {
    const port = await deadPort();
    const direct = await unit(particleClient('particle:particle-1', envFor(`http://127.0.0.1:${port}`)));
    expect(direct.prediction).toMatchObject({ outcome: 'transport_error', proven_pre_send: true });

    const dir = mkdtempSync(join(tmpdir(), 'osql-proxy-'));
    const ledgerPath = join(dir, 'ledger.sqlite');
    initLedger({ ledgerPath, programCapUsd: 5, reason: 'ontology-sql keyless proxy test' });
    const run = BudgetRun.open({ runner: 'osql-test', budgetUsd: 5, ledgerPath });
    const dead = `http://127.0.0.1:${port}`;
    const proxy = await startMeteringProxy({ run, cellId: 'osql-test', requestLogPath: join(dir, 'log.jsonl'), bodiesDir: join(dir, 'bodies'), labels: ['agent'],
      upstreams: { particle: dead, anthropic: dead, openai: dead }, realKeys: {} });
    try {
      const slot = proxy.envFor('agent');
      expect((await unit(particleClient('particle:particle-1', slot))).prediction).toMatchObject({ outcome: 'transport_error', proven_pre_send: true });
      expect((await unit(anthropicClient('claude-opus-5-5', slot))).prediction).toMatchObject({ outcome: 'transport_error', proven_pre_send: false });
      expect((await unit(openaiClient('gpt-6.2-sol', slot))).prediction).toMatchObject({ outcome: 'transport_error', proven_pre_send: false });
    } finally {
      await proxy.close();
      run.close();
      closeLedgers();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test('a drained budget run stops the unit as budget_refused at the proxy, with nothing sent upstream', async () => {
    const c = await createMeteredTestCell({ labels: ['agent'], drained: true, dirPrefix: 'osql-drained-' });
    cells.push(c);
    const { prediction } = await unit(anthropicClient('claude-opus-5-5', c.proxy.envFor('agent')));
    expect(prediction.outcome).toBe('budget_refused');
    expect(c.log().every(l => l.refused)).toBe(true);
  });

  test('particle-1 records proven_pre_send on budget_refused only for pre-send proxy refusals, not post-response 402 charges', async () => {
    const drained = await createMeteredTestCell({ labels: ['agent'], drained: true, dirPrefix: 'osql-particle-drained-' });
    cells.push(drained);
    const preSend = await unit(particleClient('particle:particle-1', drained.proxy.envFor('agent')));
    expect(preSend.prediction).toMatchObject({ outcome: 'budget_refused', proven_pre_send: true });

    const s = stub(() => ({
      status: 402,
      body: {
        type: 'error',
        error: {
          type: 'mpw_budget_refused',
          code: 402,
          status: 'MPW_BUDGET_REFUSED',
          message: 'metering proxy charged particle:particle-1 for cell test (process agent) at its reservation and stops this cell\'s paid requests: unpriced cache tier',
        },
      },
    }));
    try {
      const postCharge = await unit(particleClient('particle:particle-1', envFor(s.url)));
      expect(postCharge.prediction).toMatchObject({ outcome: 'budget_refused', proven_pre_send: false });
    } finally {
      s.stop();
    }
  });

  test('a scripted provider failure keeps its type', async () => {
    const lost = new ProviderFailure('transport_error', 'lost', false, 504);
    expect((await unit(script([{ fail: lost }]))).prediction).toMatchObject({ outcome: 'transport_error', proven_pre_send: false });
    expect((await unit(script([{ refuse: true }]))).prediction.outcome).toBe('model_refusal');
  });
});

describe('the retry rule', () => {
  const p = (outcome: string, attempt: number, proven_pre_send?: boolean, input_tokens = 0) => ({ outcome, attempt, proven_pre_send, usage: { input_tokens, output_tokens: 0, usd: null } }) as Parameters<typeof shouldRetry>[1];
  test('transport and harness errors retry once; particle-1 only when proven before sending and no earlier turn was billed', () => {
    for (const model of ['claude-opus-5-5', 'gpt-6.2-sol']) {
      expect(shouldRetry(model, p('transport_error', 1, false))).toBe(true);
      expect(shouldRetry(model, p('harness_error', 1))).toBe(true);
      expect(shouldRetry(model, p('transport_error', 2, true))).toBe(false);
    }
    expect(shouldRetry('particle:particle-1', p('transport_error', 1, true))).toBe(true);
    expect(shouldRetry('particle:particle-1', p('transport_error', 1, false))).toBe(false);
    expect(shouldRetry('particle:particle-1', p('harness_error', 1))).toBe(false);
    expect(shouldRetry('particle:particle-1', p('transport_error', 1, true, 1200))).toBe(false);
    for (const outcome of ['answered', 'no_output', 'model_refusal', 'budget_refused']) expect(shouldRetry('claude-opus-5-5', p(outcome, 1, true))).toBe(false);
  });
});

describe('a broken gbrain adapter', () => {
  test('gbrain tools that return nothing show in the trace and fail the GB pilot check', async () => {
    const broken: GbrainTools = { defs: ['search', 'query', 'get_page', 'get_links', 'get_backlinks', 'traverse_graph'].map(name => ({ name, description: name, input_schema: { type: 'object', properties: {} } })), execute: async () => '[]' };
    const steps: ScriptStep[] = [call('query', { query: task.question }), call('get_page', { slug: 'tables/customers' }), call('run_sql', { sql: task.gold_sql }), call('submit', { sql: task.gold_sql })];
    const { trace } = await unit(script(steps), { arm: 'GB', gbrain: broken });
    expect(trace.outcome).toBe('answered');
    expect(trace.events.filter(e => e.tool === 'query' || e.tool === 'get_page').map(e => e.result)).toEqual(['[]', '[]']);
    const check = pilotCheck('GB', [trace], new Set(['tables/customers', 'tables/orders']));
    expect(check.pass).toBe(false);
    expect(check.reasons).toContain('no trace shows gbrain returning an exported page');
  });
});
