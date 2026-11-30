/**
 * The metering proxy's Auto-Ontology route profile (eval/runner/ontology-sql/ao-route-profile.ts), keyless.
 *
 * Every proxy here gets realKeys: {} and points each provider at a stub upstream or a dead loopback port, so no
 * request can reach a real host and no real key is read. Covers alias routing per provider, the OpenAI to Anthropic
 * translation both ways, the Voyage embedding and rerank mappings, the AO_UNKNOWN_ALIAS refusal, pricing,
 * reservation and logging through the existing ledger, the per-provider queue and Retry-After passing through.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BudgetRun, closeLedgers, initLedger, ledgerStatus } from '../../eval/runner/budget-ledger.ts';
import { readRequestLog, startMeteringProxy, type MeteringProxy, type RequestLogLine } from '../../eval/runner/harness-metering-proxy.ts';
import { AO_STRIPPED_FIELDS, AoProfileError, anthropicToChatCompletion, createProviderGate, createThinkingCache, translateAoRequest } from '../../eval/runner/ontology-sql/ao-route-profile.ts';
import { AO_EMBED_DIMENSIONS, AO_EMBED_MODEL, AO_RERANK_MODEL } from '../../eval/runner/ontology-sql/models.ts';
import { startStubUpstream, type StubUpstream } from '../../eval/runner/stub-upstream.ts';

interface Cell { ledgerPath: string; run: BudgetRun; proxy: MeteringProxy; stub: StubUpstream; token: string; base: string; requestLogPath: string; bodiesDir: string; log(): RequestLogLine[] }
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  closeLedgers();
});

async function cell(options: { drained?: boolean; upstreams?: Record<string, string>; stubbed?: boolean; concurrency?: Record<string, number> } = {}): Promise<Cell> {
  const dir = mkdtempSync(join(tmpdir(), 'osql-ao-proxy-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, 'ledger.sqlite');
  initLedger({ ledgerPath, programCapUsd: 500, reason: 'ao route profile test' });
  const run = BudgetRun.open({ runner: 'osql-ao-proxy-test', budgetUsd: 1, ledgerPath });
  if (options.drained) run.settle(run.reserve(1, 'earlier spend (test fixture)'), { usd: 1, input_tokens: 0, output_tokens: 0 });
  const stub = await startStubUpstream();
  cleanups.push(() => stub.close());
  const requestLogPath = join(dir, 'proxy-requests.jsonl');
  const bodiesDir = join(dir, 'proxy-bodies');
  const proxy = await startMeteringProxy({
    run, cellId: 'osql-ao-test', requestLogPath, bodiesDir, labels: ['ao'], realKeys: {},
    upstreams: options.stubbed === false ? options.upstreams ?? {} : { ...stub.upstreams, ...options.upstreams },
    aoProfile: { concurrency: options.concurrency },
  });
  cleanups.push(() => proxy.close());
  return {
    ledgerPath, run, proxy, stub, token: proxy.tokens.ao, base: proxy.aoBaseUrl!, requestLogPath, bodiesDir,
    log: () => (existsSync(requestLogPath) ? readFileSync(requestLogPath, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as RequestLogLine) : []),
  };
}

function post(c: Cell, route: string, body: unknown, signal?: AbortSignal): Promise<Response> {
  return fetch(c.base + route, { method: 'POST', headers: { authorization: 'Bearer ' + c.token, 'content-type': 'application/json' }, body: JSON.stringify(body), signal });
}
const committed = (c: Cell) => ledgerStatus({ ledgerPath: c.ledgerPath, runId: c.run.runId }).run!.committed_usd;

/** A loopback port with nothing listening. */
async function deadPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
}

const NVIDIA_FIELDS = { chat_template_kwargs: { enable_thinking: true }, nvext: { annotations: [] }, thinking: { type: 'adaptive' }, output_config: { effort: 'high' }, reasoning_effort: 'low' };

describe('alias routing, one stub upstream per provider', () => {
  test('openai/gpt-6.2-sol becomes an OpenAI Responses request with the real model, the fixed effort and no NVIDIA fields', async () => {
    const c = await cell();
    const res = await post(c, '/chat/completions', { model: 'openai/gpt-6.2-sol', temperature: 0, messages: [{ role: 'system', content: 'You write SQL.' }, { role: 'user', content: 'Count the orders.' }], max_tokens: 2000, ...NVIDIA_FIELDS });
    expect(res.status).toBe(200);
    const json = await res.json() as any;
    expect(json.object).toBe('chat.completion');
    expect(json.choices[0]).toMatchObject({ finish_reason: 'stop', message: { role: 'assistant' } });
    expect(typeof json.choices[0].message.content).toBe('string');
    expect(json.usage.total_tokens).toBe(json.usage.prompt_tokens + json.usage.completion_tokens);
    expect(c.stub.hits.byPath['/openai/v1/responses']).toBe(1);
    const sent = c.stub.requests[0].body;
    expect(sent).toMatchObject({ model: 'gpt-6.2-sol', instructions: 'You write SQL.', input: [{ role: 'user', content: 'Count the orders.' }], reasoning: { effort: 'medium' }, max_output_tokens: 2000, store: false });
    for (const field of [...AO_STRIPPED_FIELDS.filter(f => f !== 'reasoning'), 'messages', 'max_tokens', 'max_completion_tokens', 'temperature']) expect(sent[field]).toBeUndefined();
    expect(c.stub.requests[0].headers.get('authorization')).not.toContain(c.token);
    const line = c.log().find(l => l.path === '/v1/responses' || String(l.path ?? '').endsWith('/v1/responses'));
    expect(line?.settlement).toBe('reconciled');
  });

  test('Sol tools, earlier tool calls, tool results and a json_schema format translate to Responses and back', () => {
    const tools = [{ type: 'function', function: { name: 'lookup', description: 'Look up', parameters: { type: 'object', properties: { q: { type: 'string' } } }, strict: true } }];
    const t = translateAoRequest('/chat/completions', {
      model: 'openai/gpt-6.2-sol', tools, tool_choice: { type: 'function', function: { name: 'lookup' } }, parallel_tool_calls: false, stop: ['\n\n'],
      response_format: { type: 'json_schema', json_schema: { name: 'SqlAnswer', schema: { type: 'object' }, strict: true } },
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Q' }] },
        { role: 'assistant', content: null, tool_calls: [{ id: 'call_a', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } }] },
        { role: 'tool', tool_call_id: 'call_a', content: 'found' },
      ],
    });
    expect(t).toMatchObject({ provider: 'openai', path: '/v1/responses', stream: false });
    expect(t.body).toMatchObject({
      tools: [{ type: 'function', name: 'lookup', description: 'Look up', parameters: { type: 'object', properties: { q: { type: 'string' } } }, strict: true }],
      tool_choice: { type: 'function', name: 'lookup' }, parallel_tool_calls: false,
      text: { format: { type: 'json_schema', name: 'SqlAnswer', schema: { type: 'object' }, strict: true } },
      input: [{ role: 'user', content: 'Q' }, { type: 'function_call', call_id: 'call_a', name: 'lookup', arguments: '{"q":"x"}' }, { type: 'function_call_output', call_id: 'call_a', output: 'found' }],
    });
    expect(t.body.stop).toBeUndefined();
    const loose = translateAoRequest('/chat/completions', { model: 'openai/gpt-6.2-sol', tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }], messages: [{ role: 'user', content: 'x' }] });
    expect((loose.body.tools as Array<{ strict: boolean }>)[0].strict).toBe(false);
    expect(t.notes.join(' ')).toContain('AO_SAMPLING_DROPPED: stop');
    const back = t.respond!({ id: 'r', status: 'completed', model: 'gpt-6.2-sol', output: [{ type: 'reasoning', summary: [] }, { type: 'function_call', call_id: 'call_b', name: 'lookup', arguments: '{"q":"y"}' }],
      usage: { input_tokens: 7, input_tokens_details: { cached_tokens: 2 }, output_tokens: 3, output_tokens_details: { reasoning_tokens: 1 } } }) as any;
    expect(back.choices[0]).toEqual({ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_b', type: 'function', function: { name: 'lookup', arguments: '{"q":"y"}' } }] } });
    expect(back.usage).toMatchObject({ prompt_tokens: 7, completion_tokens: 3, total_tokens: 10, prompt_tokens_details: { cached_tokens: 2 } });
    const cut = t.respond!({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [] }) as any;
    expect(cut.choices[0].finish_reason).toBe('length');
    const refused = t.respond!({ status: 'completed', output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'no' }] }] }) as any;
    expect(refused.choices[0]).toMatchObject({ finish_reason: 'content_filter', message: { refusal: 'no' } });
  });

  test('stream true on the Sol alias is refused before anything is sent', () => {
    expect(() => translateAoRequest('/chat/completions', { model: 'openai/gpt-6.2-sol', stream: true, messages: [{ role: 'user', content: 'x' }] })).toThrow(/AO_STREAM_UNSUPPORTED/);
  });

  test('openai/particle-1 goes to the Particle route with effort high and the output floor', async () => {
    const c = await cell();
    const res = await post(c, '/chat/completions', { model: 'openai/particle-1', messages: [{ role: 'user', content: 'hi' }], max_tokens: 8192, ...NVIDIA_FIELDS });
    expect(res.status).toBe(200);
    expect(c.stub.hits.byPath['/particle/v1/chat/completions']).toBe(1);
    const sent = c.stub.requests[0].body;
    expect(sent).toMatchObject({ model: 'particle-1', reasoning_effort: 'high', max_completion_tokens: 16000 });
    expect(sent.chat_template_kwargs).toBeUndefined();
    expect(sent.nvext).toBeUndefined();
  });

  test('azure/anthropic/claude-opus-5-5 becomes a native Messages request with thinking room and no temperature', async () => {
    const c = await cell();
    const res = await post(c, '/chat/completions', {
      model: 'azure/anthropic/claude-opus-5-5', temperature: 0, max_tokens: 1000, ...NVIDIA_FIELDS,
      messages: [{ role: 'system', content: 'You write SQL.' }, { role: 'user', content: [{ type: 'text', text: 'Count the orders.' }] }],
    });
    expect(res.status).toBe(200);
    expect(c.stub.hits.byPath['/anthropic/v1/messages']).toBe(1);
    const sent = c.stub.requests[0].body;
    expect(sent.model).toBe('claude-opus-5-5');
    expect(sent.system).toBe('You write SQL.');
    expect(sent.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'Count the orders.' }] }]);
    expect(sent.max_tokens).toBe(4096);
    expect(sent.temperature).toBeUndefined();
    for (const field of ['thinking', 'output_config', 'chat_template_kwargs', 'nvext', 'reasoning_effort']) expect(sent[field]).toBeUndefined();
    expect(c.stub.requests[0].headers.get('x-api-key')).not.toContain(c.token);
    expect(c.stub.requests[0].headers.get('anthropic-version')).toBe('2023-06-01');
    const json = await res.json() as any;
    expect(json.object).toBe('chat.completion');
    expect(json.choices[0].message.role).toBe('assistant');
    expect(typeof json.choices[0].message.content).toBe('string');
    expect(json.choices[0].finish_reason).toBe('stop');
    expect(json.usage.total_tokens).toBe(json.usage.prompt_tokens + json.usage.completion_tokens);
  });

  test('the as-shipped Sonnet helper routes to Anthropic too', async () => {
    const c = await cell();
    const res = await post(c, '/chat/completions', { model: 'azure/anthropic/claude-sonnet-5-5', messages: [{ role: 'user', content: 'hi' }] });
    expect(res.status).toBe(200);
    expect(c.stub.requests[0].body.model).toBe('claude-sonnet-5-5');
  });
});

describe('OpenAI to Anthropic translation', () => {
  test('tools, earlier tool calls and tool results go out as Anthropic blocks; tool_use comes back as tool_calls', async () => {
    const c = await cell();
    c.stub.respond('anthropic.messages', () => ({ status: 200, body: {
      id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'tool_use', stop_sequence: null,
      content: [{ type: 'thinking', thinking: 'hidden', signature: 'x' }, { type: 'text', text: 'Checking.' }, { type: 'tool_use', id: 'toolu_2', name: 'run_sql', input: { sql: 'SELECT 2' } }],
      usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 5 },
    } }));
    const tools = [{ type: 'function', function: { name: 'run_sql', description: 'Run SQL', parameters: { type: 'object', properties: { sql: { type: 'string' } }, required: ['sql'] }, strict: true } }];
    const res = await post(c, '/chat/completions', {
      model: 'azure/anthropic/claude-opus-5-5', tools, tool_choice: 'auto', parallel_tool_calls: false,
      messages: [
        { role: 'system', content: 'S1' }, { role: 'user', content: 'Q' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'toolu_1', type: 'function', function: { name: 'run_sql', arguments: '{"sql":"SELECT 1"}' } }] },
        { role: 'tool', tool_call_id: 'toolu_1', content: '1' },
        { role: 'system', content: 'S2' },
      ],
    });
    expect(res.status).toBe(200);
    const sent = c.stub.requests[0].body;
    expect(sent.system).toBe('S1\n\nS2');
    expect(sent.tools).toEqual([{ name: 'run_sql', description: 'Run SQL', input_schema: tools[0].function.parameters }]);
    expect(sent.tool_choice).toEqual({ type: 'auto', disable_parallel_tool_use: true });
    expect(sent.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'Q' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'run_sql', input: { sql: 'SELECT 1' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: '1' }] },
    ]);
    const json = await res.json() as any;
    expect(json.choices[0]).toMatchObject({ finish_reason: 'tool_calls', message: { content: 'Checking.', tool_calls: [{ id: 'toolu_2', type: 'function', function: { name: 'run_sql', arguments: '{"sql":"SELECT 2"}' } }] } });
    expect(json.usage).toEqual({ prompt_tokens: 135, completion_tokens: 20, total_tokens: 155, prompt_tokens_details: { cached_tokens: 30 } });
    expect(json.usage.cache_creation_input_tokens).toBeUndefined();
  });

  test('a json_schema response format becomes a tool the model is told to call, and its input becomes the content', async () => {
    const c = await cell();
    const schema = { type: 'object', properties: { sql: { type: 'string' } }, required: ['sql'] };
    c.stub.respond('anthropic.messages', request => ({ status: 200, body: {
      id: 'msg_2', type: 'message', role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'tool_use', stop_sequence: null,
      content: [{ type: 'tool_use', id: 'toolu_9', name: request.body.tools[0].name, input: { sql: 'SELECT 1' } }],
      usage: { input_tokens: 10, output_tokens: 5 },
    } }));
    const res = await post(c, '/chat/completions', { model: 'azure/anthropic/claude-opus-5-5', messages: [{ role: 'user', content: 'Q' }], response_format: { type: 'json_schema', json_schema: { name: 'SqlAnswer', schema, strict: true } } });
    const sent = c.stub.requests[0].body;
    expect(sent.tools).toEqual([{ name: 'SqlAnswer', description: expect.any(String), input_schema: schema }]);
    expect(sent.tool_choice).toEqual({ type: 'auto' });
    expect(sent.messages.at(-1)).toEqual({ role: 'user', content: 'Respond by calling the SqlAnswer tool.' });
    const json = await res.json() as any;
    expect(json.choices[0]).toMatchObject({ finish_reason: 'stop', message: { content: '{"sql":"SELECT 1"}' } });
    expect(json.choices[0].message.tool_calls).toBeUndefined();
  });

  test('an Anthropic error comes back OpenAI-shaped with its status', () => {
    const t = translateAoRequest('/chat/completions', { model: 'azure/anthropic/claude-opus-5-5', messages: [{ role: 'user', content: 'x' }] });
    expect(t.error!({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } })).toEqual({ error: { message: 'Overloaded', type: 'overloaded_error', param: null, code: null } });
  });

  test('a max_tokens stop becomes length and a refusal content_filter', () => {
    expect((anthropicToChatCompletion({ content: [{ type: 'text', text: 'x' }], stop_reason: 'max_tokens', usage: {} }, null) as any).choices[0].finish_reason).toBe('length');
    expect((anthropicToChatCompletion({ content: [], stop_reason: 'refusal', usage: {} }, null) as any).choices[0].finish_reason).toBe('content_filter');
  });

  test('stream true on an Anthropic alias is refused before anything is sent', async () => {
    const c = await cell();
    const res = await post(c, '/chat/completions', { model: 'azure/anthropic/claude-opus-5-5', stream: true, messages: [{ role: 'user', content: 'x' }] });
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.type).toBe('AO_STREAM_UNSUPPORTED');
    expect(c.stub.hits.total).toBe(0);
    expect(committed(c)).toBe(0);
  });
});

describe('Voyage embeddings and rerank', () => {
  test('passage and query map to document and query at 2048 dimensions; NVIDIA fields are dropped', async () => {
    const c = await cell();
    for (const [inputType, voyageType] of [['passage', 'document'], ['query', 'query']]) {
      const res = await post(c, '/embeddings', { model: 'voyage/' + AO_EMBED_MODEL, input: ['row one', 'row two'], encoding_format: 'float', input_type: inputType, truncate: 'END', modality: 'text' });
      expect(res.status).toBe(200);
      const json = await res.json() as any;
      expect(json.object).toBe('list');
      expect(json.data.map((d: any) => d.index)).toEqual([0, 1]);
      expect(json.data.every((d: any) => d.embedding.length === AO_EMBED_DIMENSIONS)).toBe(true);
      expect(json.usage.prompt_tokens).toBeGreaterThan(0);
      const sent = c.stub.requests.at(-1)!.body;
      expect(sent).toEqual({ model: AO_EMBED_MODEL, input: ['row one', 'row two'], input_type: voyageType, output_dimension: 2048 });
    }
    expect(c.stub.hits.byPath['/voyage/v1/embeddings']).toBe(2);
  });

  test('an unknown input_type is refused unsent', async () => {
    const c = await cell();
    const res = await post(c, '/embeddings', { model: 'voyage/' + AO_EMBED_MODEL, input: ['x'], input_type: 'document' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.type).toBe('AO_BAD_REQUEST');
    expect(c.stub.hits.total).toBe(0);
  });

  test('rerank sends top_k and turns Voyage data[] into results[]', async () => {
    const c = await cell();
    c.stub.respond('voyage.rerank', () => ({ status: 200, body: { object: 'list', model: AO_RERANK_MODEL, data: [{ index: 1, relevance_score: 0.9 }, { index: 0, relevance_score: 0.2 }], usage: { total_tokens: 12 } } }));
    const res = await post(c, '/rerank', { model: 'voyage/' + AO_RERANK_MODEL, query: 'orders', documents: ['a', 'b'], top_n: 2 });
    expect(res.status).toBe(200);
    expect(c.stub.requests[0].body).toEqual({ model: AO_RERANK_MODEL, query: 'orders', documents: ['a', 'b'], top_k: 2 });
    expect(await res.json()).toEqual({ results: [{ index: 1, relevance_score: 0.9 }, { index: 0, relevance_score: 0.2 }], model: AO_RERANK_MODEL, usage: { total_tokens: 12 } });
  });
});

describe('refusals send nothing', () => {
  test('an unknown alias answers AO_UNKNOWN_ALIAS with the known aliases, reserves nothing and reaches no upstream', async () => {
    const c = await cell();
    const res = await post(c, '/chat/completions', { model: 'azure/anthropic/claude-opus-4-8', messages: [{ role: 'user', content: 'x' }] });
    expect(res.status).toBe(400);
    const error = ((await res.json()) as any).error;
    expect(error.type).toBe('AO_UNKNOWN_ALIAS');
    expect(error.message).toContain('azure/anthropic/claude-opus-5-5');
    expect(error.message).toContain('openai/particle-1');
    expect(error.message).toContain('Nothing was sent upstream');
    expect(c.stub.hits.total).toBe(0);
    expect(committed(c)).toBe(0);
    expect(c.log()).toMatchObject([{ provider: 'ao', ao_alias: null, status: 400, reserved_usd: 0, settlement: null }]);
    expect(() => translateAoRequest('/chat/completions', { model: 'gpt-unlisted-1', messages: [] })).toThrow(AoProfileError);
    expect(() => translateAoRequest('/embeddings', { model: 'openai/gpt-6.2-sol', input: ['x'], input_type: 'query' })).toThrow('not a embedding one');
  });

  test('an unknown token is refused before the alias is looked at', async () => {
    const c = await cell();
    const res = await fetch(c.base + '/chat/completions', { method: 'POST', headers: { authorization: 'Bearer mpwp-ao-forged', 'content-type': 'application/json' }, body: JSON.stringify({ model: 'openai/gpt-6.2-sol', messages: [] }) });
    expect(res.status).toBe(401);
    expect(c.stub.hits.total).toBe(0);
  });

  test('another path under /ao/v1 is AO_NO_ROUTE', async () => {
    const c = await cell();
    const res = await post(c, '/responses', { model: 'openai/gpt-6.2-sol', input: 'x' });
    expect(res.status).toBe(404);
    expect(((await res.json()) as any).error.type).toBe('AO_NO_ROUTE');
    expect(c.stub.hits.total).toBe(0);
  });

  test('a drained budget refuses the translated request with the proxy\'s own refusal text', async () => {
    const c = await cell({ drained: true });
    const res = await post(c, '/chat/completions', { model: 'azure/anthropic/claude-opus-5-5', messages: [{ role: 'user', content: 'x' }] });
    expect(res.status).toBe(402);
    const error = ((await res.json()) as any).error;
    expect(error.type).toBe('mpw_budget_refused');
    expect(error.message).toContain('anthropic:claude-opus-5-5');
    expect(c.stub.hits.total).toBe(0);
  });

  test('with blanked keys and no stub, nothing is forwarded: the proxy has no key to send', async () => {
    const c = await cell({ stubbed: false });
    for (const [route, body] of [
      ['/chat/completions', { model: 'azure/anthropic/claude-opus-5-5', messages: [{ role: 'user', content: 'x' }] }],
      ['/chat/completions', { model: 'openai/gpt-6.2-sol', messages: [{ role: 'user', content: 'x' }] }],
      ['/chat/completions', { model: 'openai/particle-1', messages: [{ role: 'user', content: 'x' }] }],
      ['/embeddings', { model: 'voyage/' + AO_EMBED_MODEL, input: ['x'], input_type: 'query' }],
    ] as const) {
      const res = await post(c, route, body);
      expect(res.status).toBe(401);
      expect(((await res.json()) as any).error.type).toBe('mpw_proxy_no_key');
    }
    expect(committed(c)).toBe(0);
  });

  test('a dead loopback upstream answers 502 unreachable for OpenAI and fails Particle by its own rules; nothing leaves loopback', async () => {
    const port = await deadPort();
    const dead = 'http://127.0.0.1:' + port;
    const c = await cell({ stubbed: false, upstreams: { openai: dead, anthropic: dead, particle: dead, voyage: dead } });
    const res = await post(c, '/chat/completions', { model: 'openai/gpt-6.2-sol', messages: [{ role: 'user', content: 'x' }] });
    expect(res.status).toBe(502);
    expect(((await res.json()) as any).error.type).toBe('mpw_proxy_upstream_unreachable');
    const particle = await post(c, '/chat/completions', { model: 'openai/particle-1', messages: [{ role: 'user', content: 'x' }] });
    expect([502, 504]).toContain(particle.status);
    expect(c.log().every(l => l.status >= 400)).toBe(true);
  });
});

describe('the existing ledger meters translated requests', () => {
  test('each request is priced on the provider route, reserved, settled from the provider usage and logged with both bodies', async () => {
    const c = await cell();
    await post(c, '/chat/completions', { model: 'openai/gpt-6.2-sol', messages: [{ role: 'user', content: 'x' }] });
    await post(c, '/chat/completions', { model: 'azure/anthropic/claude-opus-5-5', messages: [{ role: 'user', content: 'x' }] });
    await post(c, '/embeddings', { model: 'voyage/' + AO_EMBED_MODEL, input: ['x'], input_type: 'passage' });
    await post(c, '/rerank', { model: 'voyage/' + AO_RERANK_MODEL, query: 'q', documents: ['a'] });
    const log = readRequestLog(c.requestLogPath, c.bodiesDir);
    expect(log.map(l => [l.provider, l.model, l.kind, l.path, l.settlement, l.ao_alias])).toEqual([
      ['openai', 'gpt-6.2-sol', 'chat', '/v1/responses', 'reconciled', 'openai/gpt-6.2-sol'],
      ['anthropic', 'claude-opus-5-5', 'chat', '/v1/messages', 'reconciled', 'azure/anthropic/claude-opus-5-5'],
      ['voyage', AO_EMBED_MODEL, 'embedding', '/v1/embeddings', 'reconciled', 'voyage/' + AO_EMBED_MODEL],
      ['voyage', AO_RERANK_MODEL, 'rerank', '/v1/rerank', 'reconciled', 'voyage/' + AO_RERANK_MODEL],
    ]);
    expect(log.every(l => l.reserved_usd > 0 && (l.actual_usd ?? 0) > 0 && l.label === 'ao')).toBe(true);
    expect(log[0].request).toMatchObject({ effort_sent: 'medium', output_limit_field: null });
    expect(log[1].request?.output_limit).toBe(8192);
    for (const l of log) {
      expect(existsSync(join(c.bodiesDir, l.body_sha256 + '.json'))).toBe(true);
      expect(existsSync(join(c.bodiesDir, l.ao_inbound_sha256 + '.json'))).toBe(true);
    }
    expect(committed(c)).toBeCloseTo(log.reduce((a, l) => a + (l.actual_usd ?? 0), 0), 9);
    expect(c.proxy.stats().byProvider.anthropic.requests).toBe(1);
  });

  test('an upstream 429 and its Retry-After reach the client unchanged, once, with no retry inside the proxy', async () => {
    let hits = 0;
    const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() { hits++; return Response.json({ type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } }, { status: 429, headers: { 'retry-after': '7' } }); } });
    cleanups.push(() => upstream.stop(true));
    const c = await cell({ upstreams: { anthropic: 'http://127.0.0.1:' + upstream.port, openai: 'http://127.0.0.1:' + upstream.port } });
    for (const model of ['azure/anthropic/claude-opus-5-5', 'openai/gpt-6.2-sol']) {
      const res = await post(c, '/chat/completions', { model, messages: [{ role: 'user', content: 'x' }] });
      expect(res.status).toBe(429);
      expect(res.headers.get('retry-after')).toBe('7');
      expect(((await res.json()) as any).error.message).toBe('slow down');
    }
    expect(hits).toBe(2);
    expect(c.log().map(l => l.settlement)).toEqual(['rejected-unbilled', 'rejected-unbilled']);
  });
});

describe('per-provider concurrency', () => {
  test('the gate queues past its limit in order, and an aborted waiter leaves the queue', async () => {
    const gate = createProviderGate({ openai: 1 });
    const first = await gate.acquire('openai');
    const order: string[] = [];
    const second = gate.acquire('openai').then(r => { order.push('second'); return r; });
    const controller = new AbortController();
    const aborted = gate.acquire('openai', controller.signal).catch(e => { order.push('aborted'); return (e as Error).message; });
    const third = gate.acquire('openai').then(r => { order.push('third'); return r; });
    expect(gate.load().openai).toEqual({ running: 1, waiting: 3 });
    controller.abort();
    expect(await aborted).toContain('gave up');
    first();
    (await second)();
    (await third)();
    expect(order).toEqual(['aborted', 'second', 'third']);
    expect(gate.load().openai).toEqual({ running: 0, waiting: 0 });
    expect(gate.load().anthropic.running).toBe(0);
    expect(() => createProviderGate({ openai: 0 })).toThrow('at least 1');
  });

  test('the proxy holds at most the configured number of requests in flight per provider', async () => {
    const c = await cell({ concurrency: { openai: 1 } });
    let inFlight = 0;
    let peak = 0;
    c.stub.respond('openai.responses', async () => { inFlight++; peak = Math.max(peak, inFlight); await Bun.sleep(150); inFlight--; return undefined; });
    const results = await Promise.all([0, 1, 2].map(() => post(c, '/chat/completions', { model: 'openai/gpt-6.2-sol', messages: [{ role: 'user', content: 'x' }] })));
    expect(results.map(r => r.status)).toEqual([200, 200, 200]);
    expect(peak).toBe(1);
    expect(c.stub.hits.total).toBe(3);
  });
});

describe('thinking blocks across a tool loop', () => {
  const thinking = { type: 'thinking', thinking: 'The orders table holds it.', signature: 'sig-abc' };
  const redacted = { type: 'redacted_thinking', data: 'opaque-redacted' };
  const tools = [{ type: 'function', function: { name: 'run_sql', parameters: { type: 'object', properties: { sql: { type: 'string' } } } } }];

  test('the second request carries the first response\'s thinking blocks, unchanged and in front of the replayed tool_use', async () => {
    const c = await cell();
    let call = 0;
    c.stub.respond('anthropic.messages', () => {
      call++;
      return { status: 200, body: call === 1
        ? { id: 'msg_a', type: 'message', role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'tool_use', stop_sequence: null,
            content: [thinking, redacted, { type: 'text', text: 'Let me look.' }, { type: 'tool_use', id: 'toolu_A', name: 'run_sql', input: { sql: 'SELECT count(*) FROM orders' } }],
            usage: { input_tokens: 50, output_tokens: 30 } }
        : { id: 'msg_b', type: 'message', role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'end_turn', stop_sequence: null,
            content: [{ type: 'text', text: '42 orders.' }], usage: { input_tokens: 80, output_tokens: 5 } } };
    });
    const question = { role: 'user', content: 'How many orders?' };
    const first = await post(c, '/chat/completions', { model: 'azure/anthropic/claude-opus-5-5', tools, messages: [question] });
    const reply = (await first.json() as any).choices[0].message;
    expect(JSON.stringify(reply)).not.toContain('sig-abc');
    expect(reply.tool_calls[0].id).toBe('toolu_A');

    const second = await post(c, '/chat/completions', { model: 'azure/anthropic/claude-opus-5-5', tools, messages: [question, reply, { role: 'tool', tool_call_id: 'toolu_A', content: '42' }] });
    expect(second.status).toBe(200);
    expect(c.stub.requests[1].body.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'How many orders?' }] },
      { role: 'assistant', content: [thinking, redacted, { type: 'text', text: 'Let me look.' }, { type: 'tool_use', id: 'toolu_A', name: 'run_sql', input: { sql: 'SELECT count(*) FROM orders' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_A', content: '42' }] },
    ]);
    expect(c.log().map(l => l.ao_notes)).toEqual([undefined, undefined]);
  });

  test('a replayed id the cache does not hold is sent without thinking and noted as AO_THINKING_MISSING', async () => {
    const c = await cell();
    const res = await post(c, '/chat/completions', { model: 'azure/anthropic/claude-opus-5-5', tools, messages: [
      { role: 'user', content: 'Q' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'toolu_gone', type: 'function', function: { name: 'run_sql', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'toolu_gone', content: '1' },
    ] });
    expect(res.status).toBe(200);
    expect(c.stub.requests[0].body.messages[1]).toEqual({ role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_gone', name: 'run_sql', input: {} }] });
    expect(c.log()[0].ao_notes).toEqual(['AO_THINKING_MISSING: tool call toolu_gone has no cached thinking blocks; sent without them']);
  });

  test('blocks go back in front of the tool_use they preceded, and the cache stays within its bounds', () => {
    const cache = createThinkingCache({ maxEntries: 3 });
    cache.remember({ content: [{ type: 'thinking', thinking: 'one', signature: 's1' }, { type: 'tool_use', id: 't1', name: 'run_sql', input: {} }, { type: 'thinking', thinking: 'two', signature: 's2' }, { type: 'tool_use', id: 't2', name: 'run_sql', input: {} }] });
    const t = translateAoRequest('/chat/completions', { model: 'azure/anthropic/claude-opus-5-5', messages: [
      { role: 'user', content: 'Q' },
      { role: 'assistant', content: 'x', tool_calls: ['t1', 't2'].map(id => ({ id, type: 'function', function: { name: 'run_sql', arguments: '{}' } })) },
    ] }, { thinking: cache });
    expect((t.body.messages as any[])[1].content.map((b: any) => b.thinking ?? b.text ?? b.id)).toEqual(['one', 'x', 't1', 'two', 't2']);
    expect(t.notes).toEqual([]);
    cache.remember({ content: [{ type: 'tool_use', id: 't3', name: 'run_sql', input: {} }, { type: 'tool_use', id: 't4', name: 'run_sql', input: {} }] });
    expect(cache.get('t1')).toBeUndefined();
    expect(cache.get('t3')).toEqual([]);
    expect(cache.size().entries).toBe(3);
    const small = createThinkingCache({ maxBytes: 300 });
    small.remember({ content: [{ type: 'thinking', thinking: 'a'.repeat(150), signature: 's' }, { type: 'tool_use', id: 'big', name: 'n', input: {} }] });
    small.remember({ content: [{ type: 'thinking', thinking: 'b'.repeat(150), signature: 's' }, { type: 'tool_use', id: 'next', name: 'n', input: {} }] });
    expect(small.get('big')).toBeUndefined();
    expect(small.get('next')?.[0].thinking).toBe('b'.repeat(150));
    expect(small.size().bytes).toBeLessThanOrEqual(300);
  });
});

describe('particle resend guard (ruling A on #674)', () => {
  const ask = (text: string) => ({ model: 'openai/particle-1', messages: [{ role: 'user', content: text }] });
  const errorType = async (res: Response) => ((await res.json()) as any).error?.type;

  test.each([429, 503, 504])('an identical particle body after an upstream %i is refused with 409 and never sent again', async status => {
    const c = await cell();
    c.stub.respond('particle.chat', () => ({ status, body: { error: { message: 'upstream trouble' } } }));
    const first = await post(c, '/chat/completions', ask('q1'));
    expect(first.status).toBe(status);
    const again = await post(c, '/chat/completions', ask('q1'));
    expect(again.status).toBe(409);
    expect(await errorType(again)).toBe('mpw_particle_resend_refused');
    expect(c.stub.hits.byPath['/particle/v1/chat/completions']).toBe(1);
    const other = await post(c, '/chat/completions', ask('q2'));
    expect(other.status).toBe(status);
    expect(c.stub.hits.byPath['/particle/v1/chat/completions']).toBe(2);
    expect(c.log().filter(l => l.status === 409)).toHaveLength(1);
    expect(c.proxy.exhausted).toBe(false);
  });

  test('an identical body that arrives while the first is in flight waits, and goes out once the first is answered (ruling A1)', async () => {
    const c = await cell();
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    c.stub.respond('particle.chat', async () => { await gate; return undefined; });
    const slow = post(c, '/chat/completions', ask('q3'));
    await Bun.sleep(100);
    const dup = post(c, '/chat/completions', ask('q3'));
    await Bun.sleep(100);
    expect(c.stub.hits.byPath['/particle/v1/chat/completions']).toBe(1);
    release();
    expect((await slow).status).toBe(200);
    expect((await dup).status).toBe(200);
    expect(c.stub.hits.byPath['/particle/v1/chat/completions']).toBe(2);
    expect(c.log().filter(l => l.status === 409)).toHaveLength(0);
  });

  test('a retry that arrives while the request its client gave up on is still in flight waits, and is refused once that one settles', async () => {
    const c = await cell();
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    c.stub.respond('particle.chat', async () => { await gate; return undefined; });
    const abort = new AbortController();
    const gaveUp = post(c, '/chat/completions', ask('q8'), abort.signal).catch(() => null);
    await Bun.sleep(100);
    abort.abort();
    await gaveUp;
    const retry = post(c, '/chat/completions', ask('q8'));
    await Bun.sleep(100);
    release();
    const res = await retry;
    expect(res.status).toBe(409);
    expect(await errorType(res)).toBe('mpw_particle_resend_refused');
    expect(c.stub.hits.byPath['/particle/v1/chat/completions']).toBe(1);
  });

  test('an identical body whose client goes away while it waits is never sent', async () => {
    const c = await cell();
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    c.stub.respond('particle.chat', async () => { await gate; return undefined; });
    const slow = post(c, '/chat/completions', ask('q9'));
    await Bun.sleep(100);
    const abort = new AbortController();
    const waiting = post(c, '/chat/completions', ask('q9'), abort.signal).catch(() => null);
    await Bun.sleep(100);
    abort.abort();
    await waiting;
    for (let i = 0; i < 50 && !c.log().some(l => l.status === 499); i++) await Bun.sleep(20);
    release();
    expect((await slow).status).toBe(200);
    await Bun.sleep(100);
    expect(c.stub.hits.byPath['/particle/v1/chat/completions']).toBe(1);
    expect(c.log().filter(l => l.status === 499)).toHaveLength(1);
  });

  test('a 200 the client already gave up on still holds the body, so the client\'s retry is never sent', async () => {
    const c = await cell();
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    c.stub.respond('particle.chat', async () => { await gate; return undefined; });
    const abort = new AbortController();
    const gaveUp = post(c, '/chat/completions', ask('q7'), abort.signal).catch(() => null);
    await Bun.sleep(100);
    abort.abort();
    await gaveUp;
    await Bun.sleep(50);
    release();
    for (let i = 0; i < 50 && c.stub.hits.byPath['/particle/v1/chat/completions'] !== 1; i++) await Bun.sleep(20);
    await Bun.sleep(200);
    const retry = await post(c, '/chat/completions', ask('q7'));
    expect(retry.status).toBe(409);
    expect(c.stub.hits.byPath['/particle/v1/chat/completions']).toBe(1);
  });

  test('a send proven never to leave (unreachable upstream) releases the body, so it may go again', async () => {
    const port = await deadPort();
    const c = await cell({ stubbed: false, upstreams: { particle: 'http://127.0.0.1:' + port } });
    const first = await post(c, '/chat/completions', ask('q4'));
    const second = await post(c, '/chat/completions', ask('q4'));
    expect(first.status).toBe(502);
    expect(((await first.json()) as any).error.type).toBe('mpw_proxy_upstream_unreachable');
    expect(second.status).toBe(502);
  });

  test('a proxy error before sending releases the body, so an identical body that waits on it is not left hanging', async () => {
    const c = await cell({ drained: true });
    for (const suffix of ['', '-wal', '-shm']) rmSync(c.ledgerPath + suffix, { force: true });
    mkdirSync(c.ledgerPath);
    const outcomes = await Promise.all([post(c, '/chat/completions', ask('q10')), post(c, '/chat/completions', ask('q10'))].map(p =>
      Promise.race([p.then(r => r.status), Bun.sleep(3000).then(() => 'hung')])));
    expect(outcomes).toEqual([400, 400]);
    expect(c.stub.hits.total).toBe(0);
  });

  test('a proxy error after a body was sent and answered holds it, so the same body is never sent again', async () => {
    const c = await cell();
    rmSync(c.requestLogPath, { force: true });
    mkdirSync(c.requestLogPath);
    expect((await post(c, '/chat/completions', ask('q11'))).status).toBe(400);
    rmSync(c.requestLogPath, { recursive: true });
    const again = await post(c, '/chat/completions', ask('q11'));
    expect(again.status).toBe(409);
    expect(await errorType(again)).toBe('mpw_particle_resend_refused');
    expect(c.stub.hits.byPath['/particle/v1/chat/completions']).toBe(1);
  });

  test('a budget refusal sends nothing and does not hold the body', async () => {
    const c = await cell({ drained: true });
    expect((await post(c, '/chat/completions', ask('q5'))).status).toBe(402);
    expect((await post(c, '/chat/completions', ask('q5'))).status).toBe(402);
    expect(c.stub.hits.total).toBe(0);
  });

  test('other providers are not held: an identical OpenAI body after a 503 is sent again', async () => {
    const c = await cell();
    c.stub.respond('openai.responses', () => ({ status: 503, body: { error: { message: 'busy' } } }));
    const body = { model: 'openai/gpt-6.2-sol', messages: [{ role: 'user', content: 'q6' }] };
    expect((await post(c, '/chat/completions', body)).status).toBe(503);
    expect((await post(c, '/chat/completions', body)).status).toBe(503);
    expect(c.stub.hits.byPath['/openai/v1/responses']).toBe(2);
  });
});
