/**
 * Keyless unit and mock-server integration tests for A1 (GST-4551):
 *   - GbrainAgentSystem proxy containment (`assertUnderProxy`, `containedProxiedFetch`, credential scrubbing)
 *   - Full MeteringProxy + BudgetRun SQLite ledger + loopback fake upstream end-to-end across all 4 readers
 *     (claude-opus-5-5, gpt-6.2-sol, gemini-4-neon, particle-1), GBRAIN_F6=1 conversation fact extraction,
 *     query (with default token_budget activating search.query_facts_block), search, get_page and recall
 *   - Fail-closed HTTP 402 / lease cap exhaustion during both ingest/F6 and mid-answer gbrain tool calls
 *   - R139 Stage-0 mechanical smoke planner & keyless runner (`eval/runner/bn10/stage0-smoke.ts`)
 *
 * Zero external network calls: globalThis.fetch throws on any non-loopback host, and all provider keys in
 * process.env are replaced with non-secret sentinels for the duration of the suite.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { BudgetRun, closeRun, initLedger, ledgerStatus } from '../../eval/runner/budget-ledger.ts';
import { buildStage0Plan, runStage0, stage0WindowLedgerPath, summarizeStage0, verifiedInstalledGbrainIdentity } from '../../eval/runner/bn10/stage0-smoke.ts';
import type { Corpus, MemoryQuestion } from '../../eval/runner/memory-qa/corpus.ts';
import { DEFAULT_ROUTE_CAPS, keylessKeys, keylessUpstream, MeteringProxy } from '../../eval/runner/metering-proxy.ts';
import { productIdentityFor, resolveGbrainUnderTest } from '../../eval/runner/gbrain-under-test.ts';
import { campaignManifest, runCell, systemFor } from '../../eval/runner/q1/cell.ts';
import { loadF6Manifest } from '../../eval/runner/q1/cells/f6.ts';
import { FakeMemorySystem } from '../../eval/runner/systems/fake.ts';
import { buildBN10Manifest, NEON, OPUS, PARTICLE, SOL } from '../../eval/runner/q1/cells/bn10.ts';
import { pinnedJudgeRouteCaps, type CellDefinition } from '../../eval/runner/q1/cells/definitions.ts';
import { DEFAULT_ROUTE_CLASSES } from '../../eval/runner/shootout-cell.ts';
import { assertUnderProxy, containedProxiedFetch, GBRAIN_AGENT_F6_TOOLS, GBRAIN_AGENT_TOOLS, GBRAIN_DEFAULT_QUERY_TOKEN_BUDGET, GbrainAgentSystem, renderConversationTranscript } from '../../eval/runner/systems/gbrain-agent.ts';
import { Sanitizer } from '../../eval/runner/systems/sanitize.ts';

const ROOT = resolve(import.meta.dir, '../..');
const tmp = mkdtempSync(join(tmpdir(), 'gbrain-agent-proxy-f6-'));
const ENV_KEYS = ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'VOYAGE_API_KEY', 'PARTICLE_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY', 'OPENAI_BASE_URL', 'ANTHROPIC_BASE_URL', 'VOYAGE_BASE_URL', 'PARTICLE_BASE_URL', 'GEMINI_OPENAI_BASE_URL', 'GOOGLE_GENERATIVE_AI_BASE_URL', 'GBRAIN_EVALS_QA_CACHE'];
const SENTINEL_OUTER_KEY = 'sentinel-outer-key-must-never-reach-upstream';
const origFetch = globalThis.fetch;
const savedEnv: Record<string, string | undefined> = {};
const nonLoopbackAttempts: string[] = [];

beforeAll(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  for (const k of ENV_KEYS.slice(0, 6)) process.env[k] = SENTINEL_OUTER_KEY;
  process.env.GBRAIN_EVALS_QA_CACHE = join(tmp, 'qa-cache');
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost' && url.hostname !== '::1') {
      nonLoopbackAttempts.push(url.href);
      throw new Error(`keyless test blocked non-loopback fetch: ${url.href}`);
    }
    return origFetch(input as any, init);
  }) as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = origFetch;
  for (const k of ENV_KEYS) if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k];
  rmSync(tmp, { recursive: true, force: true });
});

const rawFixture = JSON.parse(readFileSync(join(ROOT, 'test/eval/fixtures/q1-cell/locomo-shaped.json'), 'utf8')) as { conversations: Corpus['conversations']; questions: MemoryQuestion[] };
const fixtureCorpus: Corpus = {
  benchmark: 'fixture',
  conversations: [{ id: rawFixture.conversations[0].id, sessions: rawFixture.conversations[0].sessions.slice(0, 3) }],
  questions: rawFixture.questions.filter(q => q.conversation === rawFixture.conversations[0].id).slice(0, 1),
  source: { name: 'LoCoMo-shaped fixture (invented)', files: [{ path: 'test/eval/fixtures/q1-cell/locomo-shaped.json', sha256: 'fixture' }], revision: 'repo', license: 'MIT' },
};

function forInstalledGbrain(def: CellDefinition): CellDefinition {
  const id = productIdentityFor(resolveGbrainUnderTest(null));
  const sha = id.loaded_git_head ?? id.declared_sha;
  return {
    ...def,
    ...(id.version && sha ? { gbrain_build: { release: `v${id.version}`, commit: sha } } : {}),
    ...(def.launch ? {
      launch: {
        ...def.launch,
        env: {
          ...def.launch.env,
          ...(sha ? { GBRAIN_SHA: sha } : {}),
          ...(id.package_sha256 ? { GBRAIN_PACKAGE_SHA256: id.package_sha256 } : {}),
        },
      },
    } : {}),
  };
}

interface RecordedReq { path: string; model?: string; auth?: string | null; apiKey?: string | null; body: any }

async function startFakeUpstream(opts: { onRequest?: (r: RecordedReq) => void } = {}): Promise<{ url: string; requests: RecordedReq[]; close: () => Promise<void> }> {
  const requests: RecordedReq[] = [];
  const dim = 1024;
  const vec = (text: string) => {
    const out = new Array<number>(dim).fill(0);
    for (let i = 0; i < text.length; i++) out[(text.charCodeAt(i) * 31 + i) % dim] += 1;
    const norm = Math.hypot(...out) || 1;
    return out.map(v => v / norm);
  };
  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const rec: RecordedReq = { path, model: body.model, auth: req.headers.authorization ?? null, apiKey: (req.headers['x-api-key'] as string) ?? null, body };
    requests.push(rec);
    opts.onRequest?.(rec);
    const send = (obj: unknown) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (path.endsWith('/embeddings')) {
      const inputs: string[] = Array.isArray(body.input) ? body.input : [String(body.input ?? '')];
      return send({ object: 'list', data: inputs.map((t, i) => ({ object: 'embedding', index: i, embedding: vec(String(t)) })), model: body.model ?? 'voyage-4', usage: { total_tokens: Math.max(1, inputs.length * 10) } });
    }
    if (path.endsWith('/rerank')) {
      const docs: string[] = Array.isArray(body.documents) ? body.documents : [];
      return send({ data: docs.map((_, i) => ({ index: i, relevance_score: Math.max(0.05, 1 - i * 0.05) })), model: body.model ?? 'rerank-3-lite', usage: { total_tokens: Math.max(1, docs.length * 5) } });
    }
    const rawStr = JSON.stringify(body);
    const judgeJson = JSON.stringify({ score: 1.0, reason: 'Verified in mock upstream.' });
    if (path.endsWith('/messages') && !body.tools?.length) {
      const isJudge = /rubric|criterion|evaluate|score/i.test(rawStr) && !/extract.*facts|conversation transcript/i.test(rawStr);
      if (isJudge) return send({ id: 'msg_j', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: judgeJson }], stop_reason: 'end_turn', usage: { input_tokens: 60, output_tokens: 12 } });
      const payload = { facts: [{ fact: 'Maya adopted Biscuit the beagle from the riverside animal shelter', kind: 'preference', entity: 'Maya', valid_from: '2023-06-03' }] };
      return send({ id: 'msg_ext', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: JSON.stringify(payload) }], stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 35 } });
    }
    // Anthropic reader (claude-opus-5-5): turn 1 calls query WITHOUT token_budget -> turn 2 calls get_page -> turn 3 submits.
    if (path.endsWith('/messages')) {
      const msgs: any[] = Array.isArray(body.messages) ? body.messages : [];
      const toolResults = msgs.flatMap(m => Array.isArray(m.content) ? m.content.filter((b: any) => b.type === 'tool_result') : []);
      if (toolResults.length === 0) {
        return send({ id: 'm1', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'tool_use', id: 'tu1', name: 'query', input: { query: 'Biscuit riverside animal shelter' } }], stop_reason: 'tool_use', usage: { input_tokens: 90, output_tokens: 18 } });
      }
      if (toolResults.length === 1) {
        const slugMatch = /"slug":"(chat\/[^"]+)"/.exec(String(toolResults[0].content ?? ''));
        const slug = slugMatch ? slugMatch[1] : 'chat/unknown';
        return send({ id: 'm2', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'tool_use', id: 'tu2', name: 'get_page', input: { slug } }], stop_reason: 'tool_use', usage: { input_tokens: 120, output_tokens: 18 } });
      }
      return send({ id: 'm3', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'tool_use', id: 'tu3', name: 'submit_answer', input: { answer: 'Maya adopted Biscuit from the riverside animal shelter.' } }], stop_reason: 'tool_use', usage: { input_tokens: 150, output_tokens: 22 } });
    }
    // OpenAI Responses API: judge (no tools) or gpt-6.2-sol calling recall -> submit_answer
    if (path.endsWith('/responses')) {
      if (!body.tools?.length) return send({ id: 'rj', status: 'completed', model: body.model, output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: judgeJson }] }], usage: { input_tokens: 60, output_tokens: 12 } });
      const hasToolOut = Array.isArray(body.input) && body.input.some((x: any) => x.type === 'function_call_output');
      if (!hasToolOut) {
        return send({ id: 'r1', status: 'completed', model: body.model, output: [{ type: 'function_call', call_id: 'c1', name: 'recall', arguments: JSON.stringify({ question: 'Biscuit riverside animal shelter', budget_tokens: 5500 }) }], usage: { input_tokens: 90, output_tokens: 18 } });
      }
      return send({ id: 'r2', status: 'completed', model: body.model, output: [{ type: 'function_call', call_id: 'c2', name: 'submit_answer', arguments: JSON.stringify({ answer: 'Maya adopted Biscuit from the riverside animal shelter.' }) }], usage: { input_tokens: 130, output_tokens: 22 } });
    }
    // Chat Completions: judge (no tools), gemini-4-neon (search), or particle-1 (query with explicit token_budget)
    if (!body.tools?.length) {
      return send({ id: 'cj', model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: judgeJson }, finish_reason: 'stop' }], usage: { prompt_tokens: 60, completion_tokens: 12 } });
    }
    const msgs: any[] = Array.isArray(body.messages) ? body.messages : [];
    const hasToolOut = msgs.some(m => m.role === 'tool');
    if (!hasToolOut) {
      const isParticle = path.startsWith('/particle/');
      const call = isParticle
        ? { name: 'query', arguments: JSON.stringify({ query: 'Biscuit shelter', token_budget: 4000 }) }
        : { name: 'search', arguments: JSON.stringify({ query: 'Biscuit shelter' }) };
      return send({ id: 'c1', model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'tc1', type: 'function', function: call }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 90, completion_tokens: 18 } });
    }
    return send({ id: 'c2', model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'tc2', type: 'function', function: { name: 'submit_answer', arguments: JSON.stringify({ answer: 'Maya adopted Biscuit from the riverside animal shelter.' }) } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 130, completion_tokens: 22 } });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address() as { port: number };
  return { url: `http://127.0.0.1:${addr.port}`, requests, close: () => new Promise<void>((r, j) => server.close(e => (e ? j(e) : r()))) };
}

describe('proxy containment and credential scrubbing', () => {
  test('assertUnderProxy accepts proxy subpaths, rejects spoofed/external/credentialed URLs, and never echoes /_t/<token> or raw URLs', () => {
    expect(assertUnderProxy('http://127.0.0.1:4321/agent/voyage/v1/', 'http://127.0.0.1:4321')).toBe('http://127.0.0.1:4321/agent/voyage/v1');
    expect(() => assertUnderProxy('http://127.0.0.1:4321.evil.com/agent/openai/v1', 'http://127.0.0.1:4321')).toThrow('not a valid URL under the metering proxy');
    expect(() => assertUnderProxy('http://127.0.0.1.evil.com:4321/agent/openai/v1', 'http://127.0.0.1:4321')).toThrow('origin does not match the metering proxy');
    expect(() => assertUnderProxy('http://127.0.0.1:43210/agent/openai/v1', 'http://127.0.0.1:4321')).toThrow('origin does not match the metering proxy');
    expect(() => assertUnderProxy('http://127.0.0.1:9999/agent/openai/v1', 'http://127.0.0.1:4321')).toThrow('origin does not match the metering proxy');
    expect(() => assertUnderProxy('https://api.anthropic.com/v1/messages', 'http://127.0.0.1:4321')).toThrow('origin does not match the metering proxy');
    const credUrl = new URL('http://127.0.0.1:4321/agent/openai/v1');
    credUrl.username = 'u';
    credUrl.password = 'p';
    expect(() => assertUnderProxy(credUrl.href, 'http://127.0.0.1:4321')).toThrow('must not carry URL credentials');
    // Secret /_t/<token> values and malformed inputs must never leak into error messages.
    const secretA = 'secret-cell-tok-aaaa1111';
    const secretB = 'secret-cell-tok-bbbb2222';
    for (const [cand, proxy] of [
      [`http://127.0.0.1:4321/_t/${secretA}/agent`, `http://127.0.0.1:4321/_t/${secretB}`],
      [`http://127.0.0.1:9999/_t/${secretA}/agent`, `http://127.0.0.1:4321/_t/${secretB}`],
      [`not a url /_t/${secretA}`, `http://127.0.0.1:4321/_t/${secretB}`],
      [`http://127.0.0.1:4321/_t/${secretA}`, `not a proxy /_t/${secretB}`],
    ]) {
      let msg = '';
      try { assertUnderProxy(cand, proxy, 'OPENAI_BASE_URL'); } catch (e) { msg = (e as Error).message; }
      expect(msg.length).toBeGreaterThan(0);
      expect(msg).not.toContain(secretA);
      expect(msg).not.toContain(secretB);
      expect(msg).not.toContain('/_t/');
    }
  });

  test('containedProxiedFetch routes provider URLs into the proxy, refuses escape URLs, and scrubs credential headers', async () => {
    const seen: Array<{ url: string; auth: string | null; xApiKey: string | null }> = [];
    const stub = (async (input: string | URL | Request, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      seen.push({ url: String(input), auth: h.get('authorization'), xApiKey: h.get('x-api-key') });
      return Response.json({ ok: true });
    }) as unknown as typeof fetch;
    const f = containedProxiedFetch('http://127.0.0.1:4321', { SHOOTOUT_CELL_TOKEN: 'cell-tok-123' }, stub);
    await f('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'x-api-key': 'dummy-anthropic-key-for-scrub-test' } });
    await f('https://api.openai.com/v1/responses', { method: 'POST', headers: { authorization: 'Bearer dummy-openai-key-for-scrub-test' } });
    expect(seen).toEqual([
      { url: 'http://127.0.0.1:4321/agent/anthropic/v1/messages', auth: null, xApiKey: 'cell-tok-123' },
      { url: 'http://127.0.0.1:4321/agent/openai/v1/responses', auth: 'Bearer cell-tok-123', xApiKey: null },
    ]);
    expect(() => f('https://example.com/exfiltrate', { method: 'POST' })).toThrow('origin does not match the metering proxy');
    expect(() => containedProxiedFetch('http://127.0.0.1:4321', { ANTHROPIC_BASE_URL: 'https://api.anthropic.com' }, stub)).toThrow('origin does not match the metering proxy');
  });
});

describe('GbrainAgentSystem behind MeteringProxy + BudgetRun with GBRAIN_F6=1, query facts block, search, get_page and recall', () => {
  test('meters ingest, F6 extraction, Voyage embed/rerank, and all 4 readers through the proxy with zero key leaks', async () => {
    const fake = await startFakeUpstream();
    const ledgerPath = join(tmp, 'e2e.sqlite');
    initLedger({ ledgerPath, programCapUsd: 20, reason: 'keyless A1 proxy + F6 integration test' });
    const lease = BudgetRun.open({ runner: 'a1-test', budgetUsd: 20, ledgerPath, programCapUsd: 20 });
    const manifest = buildBN10Manifest();
    const rawDef = forInstalledGbrain(manifest.addon_cells!.find(c => c.id === 's2b-ingest.gbrain-defaults.bn10-agent')!);
    const rawParticle = forInstalledGbrain(manifest.addon_cells!.find(c => c.id === 's1.gbrain-defaults.bn10-agent-particle')!);
    const def: CellDefinition = { ...rawDef, selection: { kind: 'all' }, only_conversations: undefined };
    const particleWrongSource: CellDefinition = { ...rawParticle, split: 'dev', shards: 1, selection: { kind: 'all' }, only_conversations: undefined };
    const particleDef: CellDefinition = { ...particleWrongSource, brain_snapshot_reuse: { source_cell: def.id, read_only: true } };
    const routeCaps = { caps: { ...DEFAULT_ROUTE_CAPS, extraction: 8192, ...pinnedJudgeRouteCaps([...def.arms, ...particleDef.arms]) }, slots: { ...DEFAULT_ROUTE_CLASSES }, defaultClass: 'extraction' };
    const proxy = new MeteringProxy({ hostname: '127.0.0.1', port: 0, upstream: keylessUpstream(fake.url), policy: { lease, env: keylessKeys(), routeCaps, streaming: 'refuse' } });
    proxy.start();
    const out = join(tmp, 'e2e-out');
    const outP1 = join(tmp, 'e2e-out-p1');
    const snapDir = join(tmp, 'e2e-brain-snapshots');
    try {
      await runCell(def, { out, providerProxy: `http://127.0.0.1:${proxy.port}`, keyless: true, exportBrainSnapshot: snapDir, probeIntervalMs: 5, probeTimeoutMs: 2000 }, { corpus: fixtureCorpus });
      // Amendment A1: particle cell refuses without --brain-snapshot-dir and refuses a mismatched source_cell_id, then answers via verified read-only reuse with zero F6 ingest calls.
      await expect(runCell(particleDef, { out: join(tmp, 'e2e-out-p1-no-snap'), providerProxy: `http://127.0.0.1:${proxy.port}`, keyless: true, probeIntervalMs: 5, probeTimeoutMs: 2000 }, { corpus: fixtureCorpus })).rejects.toThrow(/brain_snapshot_reuse|--brain-snapshot-dir/i);
      await expect(runCell(particleWrongSource, { out: join(tmp, 'e2e-out-p1-wrong-src'), providerProxy: `http://127.0.0.1:${proxy.port}`, keyless: true, brainSnapshotDir: snapDir, probeIntervalMs: 5, probeTimeoutMs: 2000 }, { corpus: fixtureCorpus })).rejects.toThrow(/source_cell_id/i);
      const reqCountBeforeParticle = fake.requests.length;
      await runCell(particleDef, { out: outP1, providerProxy: `http://127.0.0.1:${proxy.port}`, keyless: true, brainSnapshotDir: snapDir, probeIntervalMs: 5, probeTimeoutMs: 2000 }, { corpus: fixtureCorpus });
      const particleRequests = fake.requests.slice(reqCountBeforeParticle);
      expect(particleRequests.some(r => r.path === '/v1/messages' && r.model === 'claude-haiku-5-5')).toBe(false);
      // 1. Every request stayed loopback and carried zero outer sentinel keys
      expect(nonLoopbackAttempts).toEqual([]);
      for (const r of fake.requests) {
        expect(r.auth ?? '').not.toContain(SENTINEL_OUTER_KEY);
        expect(r.apiKey ?? '').not.toContain(SENTINEL_OUTER_KEY);
      }
      // 2. MeteringProxy routed ingest Voyage embeddings, F6 Haiku extraction, Voyage rerank, and all 4 readers
      const paths = new Set(fake.requests.map(r => r.path));
      expect(paths.has('/v1/embeddings')).toBe(true);
      expect(paths.has('/v1/rerank')).toBe(true);
      expect(paths.has('/v1/messages')).toBe(true);
      expect(paths.has('/v1/responses')).toBe(true);
      expect(paths.has('/v1beta/openai/chat/completions')).toBe(true);
      expect(paths.has('/particle/v1/chat/completions')).toBe(true);
      expect(fake.requests.some(r => r.path === '/v1/messages' && r.model === 'claude-haiku-5-5')).toBe(true);
      // 3. BudgetRun SQLite ledger booked every call
      const st = ledgerStatus({ ledgerPath, runId: lease.runId });
      expect(st.run!.committed_usd).toBeGreaterThan(0);
      expect(st.totals.requests).toBeGreaterThanOrEqual(10);
      // 4. F6 build succeeded with facts_inserted >= 1 and world visibility
      const realizations = readFileSync(join(out, 'runs', def.id, 'realizations.ndjson'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
      const ingested = realizations.find(r => r.event === 'ingested');
      expect(ingested.ingest.finish.ready).toBe(true);
      expect(ingested.ingest.finish.f6_build.ok).toBe(true);
      expect(ingested.ingest.finish.f6_build.totals.facts_inserted).toBeGreaterThanOrEqual(1);
      expect(ingested.ingest.finish.f6_build.posture).toEqual({ 'facts.default_visibility': 'world' });
      // 5. query without token_budget injected default token_budget (5500) so search.query_facts_block returned a fact row!
      const opusTurn2 = fake.requests.find(r => r.path === '/v1/messages' && r.model === 'claude-opus-5-5' && Array.isArray(r.body.messages) && r.body.messages.length >= 3);
      expect(opusTurn2).toBeDefined();
      const toolBlocks = opusTurn2!.body.messages.flatMap((m: any) => Array.isArray(m.content) ? m.content.filter((b: any) => b.type === 'tool_result') : []);
      const queryToolResult = String(toolBlocks[0]?.content ?? '');
      expect(queryToolResult).toContain('"result_type":"fact"');
      expect(queryToolResult).toContain('"op":"recall"');
      expect(queryToolResult).toContain('riverside animal shelter');
      expect(GBRAIN_DEFAULT_QUERY_TOKEN_BUDGET).toBe(5500);
      // 6. recall returned the F6 extracted fact to gpt-6.2-sol
      const solTurn2 = fake.requests.find(r => r.path === '/v1/responses' && r.model === 'gpt-6.2-sol' && Array.isArray(r.body.input) && r.body.input.some((x: any) => x.type === 'function_call_output'));
      expect(solTurn2).toBeDefined();
      expect(JSON.stringify(solTurn2!.body.input)).toContain('riverside animal shelter');
      // 7. All 4 readers scored cleanly with expected tool calls and opened_source_ids
      const frontierAnswers = readFileSync(join(out, 'cells', `${def.id}.whole-agent`, 'answers.ndjson'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
      const particleAnswers = readFileSync(join(outP1, 'cells', `${particleDef.id}.whole-agent-particle`, 'answers.ndjson'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
      expect(frontierAnswers.map(a => [a.reader, a.outcome])).toEqual([[OPUS, 'scored'], [SOL, 'scored'], [NEON, 'scored']]);
      expect(particleAnswers.map(a => [a.reader, a.outcome])).toEqual([[PARTICLE, 'scored']]);
      const opusAns = frontierAnswers.find(a => a.reader === OPUS)!;
      expect(opusAns.tool_calls).toEqual({ query: { calls: 1, failed: 0 }, get_page: { calls: 1, failed: 0 } });
      expect(opusAns.opened_source_ids.length).toBe(1);
      expect(frontierAnswers.find(a => a.reader === SOL)!.tool_calls).toEqual({ recall: { calls: 1, failed: 0 } });
      expect(frontierAnswers.find(a => a.reader === NEON)!.tool_calls).toEqual({ search: { calls: 1, failed: 0 } });
      expect(particleAnswers[0]!.tool_calls).toEqual({ query: { calls: 1, failed: 0 } });
      // 8. Receipt recorded real proxy metering across ingest/F6, reader, and judge phases, and decoupled canonical judge (descriptive_view: false)
      const receipt = JSON.parse(readFileSync(join(out, 'cells', `${def.id}.whole-agent`, 'receipt.json'), 'utf8'));
      expect(receipt.stopped).toBeNull();
      expect(receipt.instrument.judge).toBeNull();
      expect(receipt.spend.source).not.toBeNull();
      expect(receipt.spend.total_usd).toBeGreaterThan(0);
      expect(receipt.spend.usd.ingest).toBeGreaterThan(0);
      expect(receipt.spend.usd.reader).toBeGreaterThan(0);
      expect(receipt.spend.usd.judge).toBeGreaterThan(0);
      expect(fake.requests.some(r => r.model === 'gpt-4.1-mini')).toBe(false);
      // 9. Particle realization recorded verified read-only snapshot reuse provenance with zero ingest spend
      const p1Realizations = readFileSync(join(outP1, 'runs', particleDef.id, 'realizations.ndjson'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
      const p1Ingested = p1Realizations.find(r => r.event === 'ingested');
      expect(p1Ingested.brain_snapshot.mode).toBe('read-only-reuse');
      expect(p1Ingested.ingest.finish.f6_build.reused_snapshot).toBe(true);
      const p1Receipt = JSON.parse(readFileSync(join(outP1, 'cells', `${particleDef.id}.whole-agent-particle`, 'receipt.json'), 'utf8'));
      expect(p1Receipt.instrument.judge).toBeNull();
      expect(p1Receipt.realizations[0]!.brain_snapshot.mode).toBe('read-only-reuse');
      expect(p1Receipt.spend.usd.ingest).toBe(0);
    } finally {
      proxy.stop();
      await fake.close();
      closeRun(ledgerPath, lease.runId);
    }
  }, 120_000);

  test('fails closed on HTTP 402 budget exhaustion during ingest/F6', async () => {
    const fake = await startFakeUpstream();
    const ledgerPath = join(tmp, 'cap-ingest.sqlite');
    initLedger({ ledgerPath, programCapUsd: 0.00001, reason: 'ingest 402 cap test' });
    const lease = BudgetRun.open({ runner: 'a1-cap-ingest', budgetUsd: 0.00001, ledgerPath, programCapUsd: 0.00001 });
    const rawDef = forInstalledGbrain(buildBN10Manifest().addon_cells!.find(c => c.id === 's2b-ingest.gbrain-defaults.bn10-agent')!);
    const def: CellDefinition = { ...rawDef, selection: { kind: 'all' }, only_conversations: undefined, arms: [rawDef.arms[0]!] };
    const routeCaps = { caps: { ...DEFAULT_ROUTE_CAPS, ...pinnedJudgeRouteCaps(def.arms) }, slots: { ...DEFAULT_ROUTE_CLASSES }, defaultClass: 'extraction' };
    const proxy = new MeteringProxy({ hostname: '127.0.0.1', port: 0, upstream: keylessUpstream(fake.url), policy: { lease, env: keylessKeys(), routeCaps, streaming: 'refuse' } });
    proxy.start();
    const out = join(tmp, 'cap-ingest-out');
    try {
      await runCell(def, { out, providerProxy: `http://127.0.0.1:${proxy.port}`, keyless: true, probeIntervalMs: 5, probeTimeoutMs: 2000 }, { corpus: fixtureCorpus });
      const receipt = JSON.parse(readFileSync(join(out, 'cells', `${def.id}.whole-agent`, 'receipt.json'), 'utf8'));
      expect(String(receipt.stopped ?? '')).toMatch(/^budget:/);
      expect(receipt.counts.answers).toBe(0);
      expect(proxy.counts.refused).toBeGreaterThan(0);
    } finally {
      proxy.stop();
      await fake.close();
      closeRun(ledgerPath, lease.runId);
    }
  }, 120_000);

  test('fails closed as budget_not_run when lease exhausts during a mid-answer gbrain tool call', async () => {
    const ledgerPath = join(tmp, 'cap-tool.sqlite');
    initLedger({ ledgerPath, programCapUsd: 20, reason: 'mid-answer gbrain tool 402 test' });
    const lease = BudgetRun.open({ runner: 'a1-cap-tool', budgetUsd: 20, ledgerPath, programCapUsd: 20 });
    // Close the lease right after turn 1 of claude-opus-5-5, so gbrain's Voyage embed/rerank during `query` gets HTTP 402!
    const fake = await startFakeUpstream({
      onRequest: r => {
        if (r.path === '/v1/messages' && r.model === 'claude-opus-5-5') closeRun(ledgerPath, lease.runId);
      },
    });
    const rawDef = forInstalledGbrain(buildBN10Manifest().addon_cells!.find(c => c.id === 's2b-ingest.gbrain-defaults.bn10-agent')!);
    const def: CellDefinition = {
      ...rawDef, selection: { kind: 'all' }, only_conversations: undefined,
      arms: [{ ...rawDef.arms[0]!, readers: [OPUS], frontier: { ...rawDef.arms[0]!.frontier!, judges: ['openai:gpt-6.2-astra'], judge_by_reader: { [OPUS]: 'openai:gpt-6.2-astra' } } }],
    };
    const routeCaps = { caps: { ...DEFAULT_ROUTE_CAPS, ...pinnedJudgeRouteCaps(def.arms) }, slots: { ...DEFAULT_ROUTE_CLASSES }, defaultClass: 'extraction' };
    const proxy = new MeteringProxy({ hostname: '127.0.0.1', port: 0, upstream: keylessUpstream(fake.url), policy: { lease, env: keylessKeys(), routeCaps, streaming: 'refuse' } });
    proxy.start();
    const out = join(tmp, 'cap-tool-out');
    try {
      await runCell(def, { out, providerProxy: `http://127.0.0.1:${proxy.port}`, keyless: true, maxAttempts: 1, probeIntervalMs: 5, probeTimeoutMs: 2000 }, { corpus: fixtureCorpus });
      const receipt = JSON.parse(readFileSync(join(out, 'cells', `${def.id}.whole-agent`, 'receipt.json'), 'utf8'));
      expect(String(receipt.stopped ?? '')).toMatch(/^budget:/);
      expect(proxy.counts.refused).toBeGreaterThan(0);
      const rEvents = readFileSync(join(out, 'runs', def.id, 'realizations.ndjson'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
      const rid = rEvents[0]!.realization_id as string;
      const answers = readFileSync(join(out, 'runs', def.id, 'r', rid, 'answers.ndjson'), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
      expect(answers).toHaveLength(1);
      expect(answers[0]!.outcome).toBe('budget_not_run');
      expect(answers[0]!.usage.input).toBeGreaterThan(0);
      const attempts = readFileSync(join(out, 'runs', def.id, 'r', rid, 'answer-attempts.ndjson'), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
      expect(attempts).toHaveLength(1);
      expect(attempts[0]!.outcome).toBe('budget_not_run');
    } finally {
      proxy.stop();
      await fake.close();
      closeRun(ledgerPath, lease.runId);
    }
  }, 120_000);
});

describe('imessage-slack transcript rendering for long multi-line BEAM sessions', () => {
  test('parses 100% of long multi-line assistant turns without tripping bold-name-no-time 5% density floor', async () => {
    const longReply = Array.from({ length: 80 }, (_, i) => `Line ${i + 1}: detailed step-by-step explanation of the plan.`).join('\n');
    const session = {
      source_id: 'beam-long-turn-1',
      turns: [
        { role: 'user' as const, speaker: 'User', content: 'Walk me through the training plan and note that I adopted Biscuit.' },
        { role: 'assistant' as const, speaker: 'Assistant', content: longReply },
      ],
    };
    const rendered = renderConversationTranscript(session, '2024-03-15T14:30:00Z');
    expect(rendered).toContain('**User** (2024-03-15 2:30 PM): Walk me through');
    expect(rendered).toContain('**Assistant** (2024-03-15 2:30 PM): Line 1:');
    const sys = new GbrainAgentSystem({
      workDir: join(tmp, 'long-turn-f6'),
      embed: 'hash',
      f6: true,
      extractCapUsd: 1,
      extractor: async () => [{ fact: 'User adopted Biscuit', kind: 'preference', entity: 'User', valid_from: new Date('2024-03-15T14:30:00Z') }],
    });
    try {
      await sys.reset('ns-long');
      await sys.ingestSession('ns-long', session, '2024-03-15T14:30:00Z');
      const fin = await sys.finishIngest('ns-long');
      expect(fin.ready).toBe(true);
      const build = fin.raw?.f6_build as { ok: boolean; problems: string[]; totals: { pages_processed: number; facts_inserted: number } };
      expect(build.ok).toBe(true);
      expect(build.problems).toEqual([]);
      expect(build.totals.pages_processed).toBe(1);
      expect(build.totals.facts_inserted).toBeGreaterThanOrEqual(1);
    } finally {
      await sys.close();
    }
  }, 60_000);
});

describe('R139 Stage-0 mechanical smoke command (stage0-smoke.ts)', () => {
  test('planner stays strictly under $25 with zero Particle calls by default and refuses caps >= $25', () => {
    const plan = buildStage0Plan();
    expect(plan.cap_usd).toBeLessThan(25);
    expect(plan.estimate_usd).toBeLessThan(plan.cap_usd);
    expect(plan.includes_particle).toBe(false);
    expect(plan.readers).toEqual([OPUS, SOL, NEON]);
    expect(() => buildStage0Plan({ capUsd: 25 })).toThrow(/R139/);
  });

  test('keyless Stage-0 smoke passes every R139 gate behind MeteringProxy and BudgetRun with zero external calls', async () => {
    const stage0Out = join(tmp, 'stage0-keyless');
    const report = await runStage0({ out: stage0Out, keyless: true, limit: 2 });
    expect(nonLoopbackAttempts).toEqual([]);
    expect(report.r139_verdict).toBe('PASS');
    expect(report.keyless).toBe(true);
    expect(report.evidence_kind).toBe('keyless-rehearsal');
    expect(report.gates).toEqual({ under_25_usd: true, tool_activation_ge_50pct: true, baseline_below_75pct: true, f6_build_ok: true, all_cells_completed: true, per_reader_ok: true });
    expect(report.gbrain_agent.stopped).toEqual([]);
    // Re-running report with no explicit opts preserves keyless=true and evidence_kind='keyless-rehearsal'.
    const reread = summarizeStage0(stage0Out);
    expect(reread.keyless).toBe(true);
    expect(reread.evidence_kind).toBe('keyless-rehearsal');
    expect(reread.r139_verdict).toBe('PASS');
    expect(report.baseline_file_agent!.stopped).toEqual([]);
    expect(report.spend_usd).toBeGreaterThan(0);
    expect(report.spend_usd).toBeLessThan(25);
    expect(existsSync(join(stage0Out, 'usage.ndjson'))).toBe(true);
    expect(Object.keys(report.gbrain_agent.per_reader).sort()).toEqual([OPUS, NEON, SOL].sort());
    expect(Object.keys(report.baseline_file_agent!.per_reader).sort()).toEqual([OPUS, NEON, SOL].sort());
    expect(report.gbrain_agent.tool_activation_note).toContain('structural');
  }, 120_000);

  test('Stage-0 with --gbrain-only returns INCOMPLETE (never PASS) and missing receipt.json fails all_cells_completed', async () => {
    const gbrainOnlyOut = join(tmp, 'stage0-gbrain-only');
    const report = await runStage0({ out: gbrainOnlyOut, keyless: true, limit: 1, gbrainOnly: true });
    expect(report.r139_verdict).toBe('INCOMPLETE');
    expect(report.gates.baseline_below_75pct).toBeNull();
    expect(report.reasons.some(r => r.includes('--gbrain-only'))).toBe(true);

    const crashedOut = join(tmp, 'stage0-missing-receipt');
    mkdirSync(join(crashedOut, 'gbrain-agent', 'cells', 's2b-ingest.gbrain-defaults.bn10-agent.whole-agent'), { recursive: true });
    writeFileSync(join(crashedOut, 'gbrain-agent', 'cells', 's2b-ingest.gbrain-defaults.bn10-agent.whole-agent', 'answers.ndjson'), '');
    const crashed = summarizeStage0(crashedOut);
    expect(crashed.gates.all_cells_completed).toBe(false);
    expect(crashed.gates.under_25_usd).toBe(false);
    expect(crashed.spend_usd).toBeNull();
    expect(crashed.r139_verdict).toBe('FAIL');
    expect(crashed.reasons.some(r => r.includes('missing or have unreadable receipt.json'))).toBe(true);
    expect(crashed.reasons.some(r => r.includes('missing or unreadable Stage-0 SQLite ledger'))).toBe(true);
  }, 120_000);

  test('Stage-0 fails closed on paid guard bypasses, exhausted window ledger, partial receipts, 0 facts, 100%-failed tools, and corrupt NDJSON', async () => {
    // 1. Exported runStage0 refuses paid runs without paidWindow, valid windowCapUsd, or with ledgerPath overrides.
    await expect(runStage0({ out: join(tmp, 'paid-no-win'), keyless: false, capUsd: 20 })).rejects.toThrow(/--paid-window/);
    await expect(runStage0({ out: join(tmp, 'paid-no-wcap'), keyless: false, paidWindow: 'win-a', capUsd: 20 })).rejects.toThrow(/--window-cap-usd/);
    await expect(runStage0({ out: join(tmp, 'paid-low-wcap'), keyless: false, paidWindow: 'win-a', capUsd: 20, windowCapUsd: 15 })).rejects.toThrow(/--window-cap-usd/);
    await expect(runStage0({ out: join(tmp, 'paid-over-wcap'), keyless: false, paidWindow: 'win-a', capUsd: 20, windowCapUsd: 25 })).rejects.toThrow(/--window-cap-usd/);
    await expect(runStage0({ out: join(tmp, 'paid-alt-ledger'), keyless: false, paidWindow: 'win-a', windowCapUsd: 20, capUsd: 20, ledgerPath: join(tmp, 'alt.sqlite') })).rejects.toThrow(/ledgerPath/);

    // 2. Window-bound SQLite ledger refuses a second run in a fresh --out when the window allowance is exhausted.
    const winRoot = join(tmp, 'window-ledgers');
    const winLedger = stage0WindowLedgerPath('stage0-win-1', winRoot);
    mkdirSync(winRoot, { recursive: true });
    initLedger({ ledgerPath: winLedger, programCapUsd: 22, reason: 'window exhaustion test' });
    const spentRun = BudgetRun.open({ runner: 'prior-attempt', budgetUsd: 22, estimateUsd: 22, ledgerPath: winLedger, programCapUsd: 22 });
    const resId = spentRun.reserve(22, 'exhaust stage0 window');
    spentRun.settle(resId, { usd: 22, input_tokens: 100, output_tokens: 100 });
    closeRun(winLedger, spentRun.runId);
    await expect(runStage0({ out: join(tmp, 'fresh-retry-dir'), keyless: false, paidWindow: 'stage0-win-1', windowCapUsd: 22, capUsd: 22, windowLedgerRoot: winRoot })).rejects.toThrow(/no remaining allowance/);

    // 3. summarizeStage0 fails closed on partial receipt, 0 facts inserted, 100%-failed gbrain tool calls, and corrupt NDJSON.
    const synthOut = join(tmp, 'stage0-synth-fail');
    const gCellDir = join(synthOut, 'gbrain-agent', 'cells', 's2b-ingest.gbrain-defaults.bn10-agent.whole-agent');
    const gRunDir = join(synthOut, 'gbrain-agent', 'runs', 's2b-ingest.gbrain-defaults.bn10-agent');
    mkdirSync(gCellDir, { recursive: true });
    mkdirSync(gRunDir, { recursive: true });
    const synthLedger = join(synthOut, 'stage0-ledger.sqlite');
    initLedger({ ledgerPath: synthLedger, programCapUsd: 22, reason: 'synth fail test' });
    writeFileSync(join(synthOut, 'stage0-meta.json'), JSON.stringify({
      schema: 'gbrain-evals/bn10-agent-stage0/v1', keyless: true, paid_window: null, cap_usd: 22, window_cap_usd: null,
      ledger_path: synthLedger, expected_readers: [OPUS, SOL], expected_limit: 1, gbrain_only: true,
    }));
    writeFileSync(join(gCellDir, 'receipt.json'), JSON.stringify({ run_status: 'partial', stopped: null, upstream: { keyless: true, paid_window: null } }));
    writeFileSync(join(gCellDir, 'answers.ndjson'), [
      JSON.stringify({ answer_id: 'a1', reader: OPUS, outcome: 'scored', usage: { input: 10, output: 5 }, tool_calls: { query: { calls: 2, failed: 2 } } }),
      '{truncated-json-line',
    ].join('\n') + '\n');
    writeFileSync(join(gRunDir, 'realizations.ndjson'), JSON.stringify({ event: 'ingested', ingest: { finish: { f6_build: { ok: true, totals: { facts_inserted: 0 } } } } }) + '\n');
    const bad = summarizeStage0(synthOut);
    expect(bad.r139_verdict).toBe('FAIL');
    expect(bad.gates.f6_build_ok).toBe(false);
    expect(bad.gates.tool_activation_ge_50pct).toBe(false);
    expect(bad.gates.all_cells_completed).toBe(false);
    expect(bad.gates.per_reader_ok).toBe(false);
    expect(bad.reasons.some(r => r.includes('facts_inserted=0'))).toBe(true);
    expect(bad.reasons.some(r => r.includes('incomplete or invalid cell receipt'))).toBe(true);
    expect(bad.reasons.some(r => r.includes('corrupt or truncated NDJSON'))).toBe(true);
    expect(bad.reasons.some(r => r.includes(SOL))).toBe(true);

    // 4. Reusing --out with mismatched mode/window/gbrainOnly refuses before overwriting metadata.
    const reuseDir = join(tmp, 'stage0-reuse-refuse');
    mkdirSync(reuseDir, { recursive: true });
    writeFileSync(join(reuseDir, 'stage0-meta.json'), JSON.stringify({
      schema: 'gbrain-evals/bn10-agent-stage0/v1', keyless: false, paid_window: 'win-old', cap_usd: 20, window_cap_usd: 20,
      ledger_path: join(winRoot, 'win-old.sqlite'), expected_readers: [OPUS], expected_limit: 1, gbrain_only: false,
    }));
    await expect(runStage0({ out: reuseDir, keyless: false, paidWindow: 'win-new', windowCapUsd: 20, capUsd: 20, windowLedgerRoot: winRoot })).rejects.toThrow(/refusing to reuse/);
    await expect(runStage0({ out: reuseDir, keyless: true, limit: 1 })).rejects.toThrow(/refusing to reuse/);

    // 5. Partial gating judgments (judge_error dilution) and unsettled open reservations fail closed; gbrain_only ignores stale baseline dir.
    const dilOut = join(tmp, 'stage0-dilution-openres');
    const dilGCell = join(dilOut, 'gbrain-agent', 'cells', 's2b-ingest.gbrain-defaults.bn10-agent.whole-agent');
    const dilGRun = join(dilOut, 'gbrain-agent', 'runs', 's2b-ingest.gbrain-defaults.bn10-agent');
    const dilBaseCell = join(dilOut, 'baseline-file-agent', 'cells', 's2b-ingest.baseline-file-agent.baseline.whole-agent');
    mkdirSync(dilGCell, { recursive: true });
    mkdirSync(dilGRun, { recursive: true });
    mkdirSync(dilBaseCell, { recursive: true });
    const dilLedger = join(dilOut, 'stage0-ledger.sqlite');
    initLedger({ ledgerPath: dilLedger, programCapUsd: 22, reason: 'open reservation test' });
    const openRun = BudgetRun.open({ runner: 'open-res-test', budgetUsd: 22, estimateUsd: 5, ledgerPath: dilLedger, programCapUsd: 22 });
    openRun.reserve(3.5, 'unsettled in-flight call');
    writeFileSync(join(dilOut, 'stage0-meta.json'), JSON.stringify({
      schema: 'gbrain-evals/bn10-agent-stage0/v1', keyless: true, paid_window: null, run_id: openRun.runId, cap_usd: 22, window_cap_usd: null,
      ledger_path: dilLedger, expected_readers: [OPUS], expected_limit: 2, gbrain_only: true,
    }));
    writeFileSync(join(dilGCell, 'receipt.json'), JSON.stringify({ run_status: 'complete', stopped: null, upstream: { keyless: true, paid_window: null } }));
    writeFileSync(join(dilGCell, 'answers.ndjson'), [
      JSON.stringify({ answer_id: 'a1', reader: OPUS, outcome: 'scored', usage: { input: 10, output: 5 }, tool_calls: { query: { calls: 1, failed: 0 } } }),
      JSON.stringify({ answer_id: 'a2', reader: OPUS, outcome: 'scored', usage: { input: 10, output: 5 }, tool_calls: { query: { calls: 1, failed: 0 } } }),
    ].join('\n') + '\n');
    // Only 1 of 2 scored answers has a scored gating judgment.
    writeFileSync(join(dilGCell, 'judgments.ndjson'), JSON.stringify({ answer_id: 'a1', outcome: 'scored', score: 1.0, view: 'gating' }) + '\n');
    writeFileSync(join(dilGRun, 'realizations.ndjson'), JSON.stringify({ event: 'ingested', ingest: { finish: { f6_build: { ok: true, totals: { facts_inserted: 3 } } } } }) + '\n');
    const dilRep = summarizeStage0(dilOut);
    closeRun(dilLedger, openRun.runId);
    expect(dilRep.baseline_file_agent).toBeNull();
    expect(dilRep.spend_usd).toBeNull();
    expect(dilRep.open_reservations_usd).toBeCloseTo(3.5, 2);
    expect(dilRep.gates.under_25_usd).toBe(false);
    expect(dilRep.gates.per_reader_ok).toBe(false);
    expect(dilRep.reasons.some(r => r.includes('open reservations'))).toBe(true);
    expect(dilRep.reasons.some(r => r.includes('1/2 scored gating judgments'))).toBe(true);
  });
});

describe('review hardening: GBRAIN_SHA pin guard, non-budget error classification, proxy refusal reason, and SOTA-dev isolation', () => {
  test('systemFor enforces fail-closed installed package_sha256, version, and GBRAIN_SHA pin checks and names both --gbrain and GBRAIN_UNDER_TEST', () => {
    const frozenDef = buildBN10Manifest().addon_cells!.find(c => c.id === 's2b-ingest.gbrain-defaults.bn10-agent')!;
    const rawDef = forInstalledGbrain(frozenDef);
    const sanitizer = new Sanitizer(fixtureCorpus, 'pin-guard-test');
    const installedVer = productIdentityFor(resolveGbrainUnderTest(null)).version;
    if (frozenDef.gbrain_build?.release && installedVer && frozenDef.gbrain_build.release.replace(/^v/, '') !== installedVer) {
      expect(() => systemFor(frozenDef, { out: join(tmp, 'pin-mismatch-frozen'), embed: 'hash' }, sanitizer)).toThrow(/gbrain build pin mismatch/);
    }
    const badSha: CellDefinition = { ...rawDef, launch: { ...rawDef.launch!, env: { ...rawDef.launch!.env, GBRAIN_SHA: '0000000000000000000000000000000000000000' } } };
    expect(() => systemFor(badSha, { out: join(tmp, 'pin-mismatch-sha'), embed: 'hash' }, sanitizer)).toThrow(/gbrain build pin mismatch/);

    const badPkg: CellDefinition = { ...rawDef, launch: { ...rawDef.launch!, env: { ...rawDef.launch!.env, GBRAIN_PACKAGE_SHA256: 'deadbeef'.repeat(8) } } };
    expect(() => systemFor(badPkg, { out: join(tmp, 'pin-mismatch-pkg'), embed: 'hash' }, sanitizer)).toThrow(/package_sha256/);

    const missingPkg: CellDefinition = { ...rawDef, launch: { ...rawDef.launch!, env: { GBRAIN_F6: '1', GBRAIN_F6_EXTRACT_CAP_USD: '2', GBRAIN_SHA: rawDef.launch!.env.GBRAIN_SHA } } };
    expect(() => systemFor(missingPkg, { out: join(tmp, 'pin-missing-pkg'), embed: 'hash' }, sanitizer)).toThrow(/omits GBRAIN_PACKAGE_SHA256/);

    const badVer: CellDefinition = { ...rawDef, gbrain_build: { release: 'v0.0.0.0', commit: rawDef.launch!.env.GBRAIN_SHA } };
    let msg = '';
    try { systemFor(badVer, { out: join(tmp, 'pin-mismatch-ver'), embed: 'hash' }, sanitizer); } catch (e) { msg = (e as { op?: { fix?: { user_message?: string } }; message?: string }).op?.fix?.user_message ?? (e as Error).message; }
    expect(msg).toContain('--gbrain');
    expect(msg).toContain('GBRAIN_UNDER_TEST');
  });

  test('runStage0 keyless honors GBRAIN_UNDER_TEST env overlay without rewriting the pin and fails closed on stale node_modules', async () => {
    const prev = process.env.GBRAIN_UNDER_TEST;
    const missingOverlay = join(tmp, 'nonexistent-gbrain-overlay');
    process.env.GBRAIN_UNDER_TEST = missingOverlay + '@deadbeef';
    try {
      await expect(runStage0({ out: join(tmp, 'stage0-env-overlay'), keyless: true, limit: 1 })).rejects.toThrow(/nonexistent-gbrain-overlay/);
    } finally {
      if (prev === undefined) delete process.env.GBRAIN_UNDER_TEST; else process.env.GBRAIN_UNDER_TEST = prev;
    }

    const installed = productIdentityFor(resolveGbrainUnderTest(null));
    expect(() => verifiedInstalledGbrainIdentity({ ...installed, version: '0.0.0.0', loaded_git_head: null })).toThrow(/stale node_modules\/gbrain/);
  });

  test('non-budget F6 finishIngest failure stops the cell before any answer or judge call runs', async () => {
    const rawDef = buildBN10Manifest().addon_cells!.find(c => c.id === 's2b-ingest.gbrain-defaults.bn10-agent')!;
    const def: CellDefinition = {
      ...rawDef, selection: { kind: 'all' }, only_conversations: undefined,
      arms: [{ ...rawDef.arms[0]!, readers: [OPUS], frontier: { ...rawDef.arms[0]!.frontier!, judges: ['openai:gpt-6.2-astra'], judge_by_reader: { [OPUS]: 'openai:gpt-6.2-astra' } } }],
    };
    let answerCalls = 0;
    const failingF6 = new GbrainAgentSystem({
      workDir: join(tmp, 'f6-nonbudget-sys'),
      embed: 'hash',
      f6: true,
      extractCapUsd: 1,
      extractor: async () => { throw new Error('synthetic extractor crash'); },
    });
    const origAnswer = failingF6.answer.bind(failingF6);
    failingF6.answer = async (...args) => { answerCalls++; return origAnswer(...args); };
    const out = join(tmp, 'f6-nonbudget-out');
    try {
      await runCell(def, { out, keyless: true, embed: 'hash', limit: 1, probeIntervalMs: 5, probeTimeoutMs: 2000 }, { corpus: fixtureCorpus, system: failingF6 });
      expect(answerCalls).toBe(0);
      const receipt = JSON.parse(readFileSync(join(out, 'cells', `${def.id}.whole-agent`, 'receipt.json'), 'utf8'));
      expect(String(receipt.stopped ?? '')).toMatch(/^f6_build:/);
      expect(receipt.counts.answers).toBe(0);
    } finally {
      await failingF6.close();
    }
  }, 60_000);

  test('paid particle-1 cell refuses programmatically inside runCell without a paidWindow', async () => {
    const rawP1 = buildBN10Manifest().addon_cells!.find(c => c.id === 's1.gbrain-defaults.bn10-agent-particle')!;
    const p1Def: CellDefinition = { ...rawP1, split: 'dev', shards: 1, selection: { kind: 'all' }, only_conversations: undefined };
    await expect(runCell(p1Def, { out: join(tmp, 'p1-paid-refuse'), keyless: false, embed: 'hash', limit: 1 }, { corpus: fixtureCorpus })).rejects.toThrow(/paid-window|paid particle-1/i);
  });

  test('shim GBRAIN_F6=1 cell with degraded finish stays on existing ingest_degraded path (never trips in-process f6_build stop)', async () => {
    const f6Shim = buildBN10Manifest().smoke_cells[0]!;
    const def: CellDefinition = {
      ...f6Shim,
      selection: { kind: 'all' },
      only_conversations: undefined,
      arms: [{ ...f6Shim.arms[0]!, readers: [OPUS], frontier: null }],
    };
    class DegradedShim extends FakeMemorySystem {
      async finishIngest() { return { ready: false, waited_ms: 1, completeness: 'degraded' as const }; }
    }
    const stubChat = { async chat() { return { text: 'The history does not say.', input_tokens: 10, output_tokens: 5, cached: false, finish: 'stop', usage: null, response_model: null, attempt_errors: [] }; } };
    const out = join(tmp, 'shim-f6-degraded');
    const res = await runCell(def, { out, keyless: true, limit: 1, probeIntervalMs: 5, probeTimeoutMs: 500 }, { corpus: fixtureCorpus, system: new DegradedShim(), reader: stubChat, judge: stubChat });
    expect(res.stopped).toBeNull();
    expect(res.status).toBe('complete');
    const ans = readFileSync(join(out, 'cells', def.arms[0]!.cell_id, 'answers.ndjson'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(ans).toHaveLength(1);
    expect(ans[0]!.outcome).toBe('ingest_degraded');
  });

  test('runCell refuses keyless=true when providerProxy reports paid upstream, and campaignManifest forwards paid_window on F6 particle units', async () => {
    const ledgerPath = join(tmp, 'paid-proxy-refuse.sqlite');
    initLedger({ ledgerPath, programCapUsd: 10, reason: 'paid status proxy test' });
    const lease = BudgetRun.open({ runner: 'paid-status-test', budgetUsd: 5, ledgerPath, programCapUsd: 10 });
    // MeteringProxy without keylessUpstream reports status().keyless === false (paid upstream).
    const paidProxy = new MeteringProxy({
      hostname: '127.0.0.1', port: 0,
      policy: { lease, env: { OPENAI_API_KEY: 'sk-test-not-real' }, streaming: 'refuse' },
    });
    paidProxy.start();
    const rawDef = buildBN10Manifest().addon_cells!.find(c => c.id === 's2b-ingest.gbrain-defaults.bn10-agent')!;
    const def: CellDefinition = { ...rawDef, selection: { kind: 'all' }, only_conversations: undefined };
    try {
      await expect(runCell(def, { out: join(tmp, 'keyless-vs-paid-proxy'), providerProxy: `http://127.0.0.1:${paidProxy.port}`, keyless: true, limit: 1 }, { corpus: fixtureCorpus })).rejects.toThrow(/keyless=true refused|paid upstream/i);
    } finally {
      paidProxy.stop();
      closeRun(ledgerPath, lease.runId);
    }

    // F6 particle unit selection forwards paid_window when provided while staying unchanged when omitted.
    const f6 = loadF6Manifest();
    const withWin = campaignManifest(f6, { units: { campaign_id: 'q1-scoreboard-f6-p1-win', cap_usd: 20, units: ['s1.baseline-file-agent.particle'], cell_manifest: 'f6', paid_window: 'f6-p1-win' } });
    expect(withWin.cells[0]!.command).toContain('--paid-window f6-p1-win --window-cap-usd 20');
  });

  test('injected fetchImpl alongside providerProxy still passes through containedProxiedFetch with proxied URLs and cell token', async () => {
    const seen: Array<{ url: string; apiKey: string | null }> = [];
    const recordingFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const h = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      seen.push({ url, apiKey: h.get('x-api-key') });
      return Response.json({ id: 'm1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: 'tu1', name: 'submit_answer', input: { answer: 'Done.' } }], stop_reason: 'tool_use', usage: { input_tokens: 10, output_tokens: 5 } });
    }) as unknown as typeof fetch;
    const prevTok = process.env.SHOOTOUT_CELL_TOKEN;
    const wrapTok = 'tok-wrap-123';
    Object.assign(process.env, { SHOOTOUT_CELL_TOKEN: wrapTok });
    const sys = new GbrainAgentSystem({
      workDir: join(tmp, 'fetch-wrap-sys'),
      embed: 'hash',
      providerProxy: 'http://127.0.0.1:4321',
      fetchImpl: recordingFetch,
    });
    try {
      await sys.reset('ns-wrap');
      await sys.answer('ns-wrap', { text: 'Test?', query_time: null }, { reader: OPUS, replicate: 0, answer_id: 'a1' });
      expect(seen.length).toBeGreaterThanOrEqual(1);
      for (const s of seen) {
        expect(s.url.startsWith('http://127.0.0.1:4321/agent/anthropic/')).toBe(true);
        expect(s.apiKey).toBe(wrapTok);
      }
    } finally {
      if (prevTok === undefined) delete process.env.SHOOTOUT_CELL_TOKEN; else process.env.SHOOTOUT_CELL_TOKEN = prevTok;
      await sys.close();
    }
  }, 60_000);

  test('non-F6 GbrainAgentSystem keeps legacy 3-tool surface while f6: true enables recall', async () => {
    const legacy = new GbrainAgentSystem({ workDir: join(tmp, 'legacy-cap'), embed: 'hash' });
    const withF6 = new GbrainAgentSystem({ workDir: join(tmp, 'f6-cap'), embed: 'hash', f6: true, extractCapUsd: 1 });
    try {
      expect((await legacy.capabilities()).tools).toEqual([...GBRAIN_AGENT_TOOLS]);
      expect((await withF6.capabilities()).tools).toEqual([...GBRAIN_AGENT_F6_TOOLS]);
    } finally {
      await legacy.close();
      await withF6.close();
    }
  }, 60_000);

  test('a reader error mentioning thinking.budget_tokens is recorded as reader_error, not budget_not_run', async () => {
    const rawDef = buildBN10Manifest().addon_cells!.find(c => c.id === 's2b-ingest.gbrain-defaults.bn10-agent')!;
    const def: CellDefinition = {
      ...rawDef, selection: { kind: 'all' }, only_conversations: undefined,
      arms: [{ ...rawDef.arms[0]!, readers: [OPUS], frontier: { ...rawDef.arms[0]!.frontier!, judges: ['openai:gpt-6.2-astra'], judge_by_reader: { [OPUS]: 'openai:gpt-6.2-astra' } } }],
    };
    const fakeSystem = new GbrainAgentSystem({
      workDir: join(tmp, 'thinking-budget-sys'),
      embed: 'hash',
      f6: true,
      extractCapUsd: 1,
      extractor: async () => [{ fact: 'Maya adopted Biscuit', kind: 'preference', entity: 'Maya', valid_from: new Date('2023-06-03T12:00:00Z') }],
      fetchImpl: (async () => { throw new Error('max_tokens must be greater than thinking.budget_tokens'); }) as unknown as typeof fetch,
    });
    const out = join(tmp, 'thinking-budget-out');
    try {
      await runCell(def, { out, keyless: true, embed: 'hash', limit: 1, probeIntervalMs: 5, probeTimeoutMs: 2000 }, { corpus: fixtureCorpus, system: fakeSystem });
      const cellDir = join(out, 'cells', def.id + '.whole-agent');
      const receipt = JSON.parse(readFileSync(join(cellDir, 'receipt.json'), 'utf8'));
      expect(receipt.stopped).toBeNull();
      const answers = readFileSync(join(cellDir, 'answers.ndjson'), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
      expect(answers).toHaveLength(1);
      expect(answers[0]!.outcome).toBe('reader_error');
    } finally {
      await fakeSystem.close();
    }
  }, 120_000);

  test('a proxy 503 missing-key refusal surfaces the real missing key reason instead of claiming lease exhaustion', async () => {
    const ledgerPath = join(tmp, 'missing-key.sqlite');
    initLedger({ ledgerPath, programCapUsd: 10, reason: 'missing key test' });
    const lease = BudgetRun.open({ runner: 'test-missing-key', budgetUsd: 5, estimateUsd: 1, ledgerPath, programCapUsd: 10 });
    const fake = await startFakeUpstream();
    const rawDef = forInstalledGbrain(buildBN10Manifest().addon_cells!.find(c => c.id === 's2b-ingest.gbrain-defaults.bn10-agent')!);
    const def: CellDefinition = {
      ...rawDef, selection: { kind: 'all' }, only_conversations: undefined,
      arms: [{ ...rawDef.arms[0]!, readers: [OPUS], frontier: { ...rawDef.arms[0]!.frontier!, judges: ['openai:gpt-6.2-astra'], judge_by_reader: { [OPUS]: 'openai:gpt-6.2-astra' } } }],
    };
    const envWithoutAnthropic = { ...keylessKeys() };
    delete envWithoutAnthropic.ANTHROPIC_API_KEY;
    const routeCaps = { caps: { ...DEFAULT_ROUTE_CAPS, ...pinnedJudgeRouteCaps(def.arms) }, slots: { ...DEFAULT_ROUTE_CLASSES }, defaultClass: 'extraction' };
    const proxy = new MeteringProxy({ hostname: '127.0.0.1', port: 0, upstream: keylessUpstream(fake.url), policy: { lease, env: envWithoutAnthropic, routeCaps, streaming: 'refuse' } });
    proxy.start();
    const out = join(tmp, 'missing-key-out');
    try {
      await runCell(def, { out, providerProxy: 'http://127.0.0.1:' + proxy.port, keyless: true, embed: 'hash', limit: 1, probeIntervalMs: 5, probeTimeoutMs: 2000 }, { corpus: fixtureCorpus });
      const receipt = JSON.parse(readFileSync(join(out, 'cells', def.id + '.whole-agent', 'receipt.json'), 'utf8'));
      expect(String(receipt.stopped ?? '')).toContain('ANTHROPIC_API_KEY is not set');
      expect(String(receipt.stopped ?? '')).not.toContain('lease exhausted');
    } finally {
      proxy.stop();
      await fake.close();
      closeRun(ledgerPath, lease.runId);
    }
  }, 120_000);
});
