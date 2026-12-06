/**
 * Q1 whole-system baselines, keyless: the file agent (uncapped ripgrep grep,
 * date-tree layout, no write tool, turn cap, evidence opened, scripted end to
 * end on the fixture), Cat 40's `FsArm` default pinned byte for byte, and the
 * true full-context baseline (reader windows, fit and refusal, per-conversation
 * prompt caching against a recorded fetch).
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHAT_PRICE_OVERRIDES } from '../../eval/runner/budget-ledger.ts';
import { FileStore, FsArm, UNCAPPED_GREP_TOOL } from '../../eval/runner/cat40/arms.ts';
import { runAgent, SUBMIT_TOOL, type AgentRun, type ScriptedModel } from '../../eval/runner/cat40/loop.ts';
import { DecideError } from '../../eval/runner/decisions/errors.ts';
import { generateLadderWorld } from '../../eval/generators/model-ladder-gen.ts';
import { loadFixture } from '../../eval/runner/memory-qa/corpus.ts';
import { readerPrompt } from '../../eval/runner/memory-qa/qa-v2.ts';
import { UPSTREAM_DEADLINE_MS } from '../../eval/runner/metering-proxy.ts';
import { classifyCompatError, CompatHttpError, compatConnectionLost, compatMayHaveBilled } from '../../eval/runner/providers/openai-compatible.ts';
import { COUNTED_READERS as Q1_COUNTED_READERS } from '../../eval/runner/q1/cells/definitions.ts';
import { answerFullContext, checkFit, FRONTIER_READERS, FullContextSystem, READER_WINDOWS, splitForCache } from '../../eval/runner/systems/baselines.ts';
import { classifyRun, evidenceOpened, FILE_AGENT_MAX_TURNS, FileAgentSystem, layoutSessions, parseReader, PROSE_ANSWER_TOOL, proxiedFetch, ripgrep, type GrepLimitEvent } from '../../eval/runner/systems/file-agent.ts';
import { Sanitizer } from '../../eval/runner/systems/sanitize.ts';

const tmp = mkdtempSync(join(tmpdir(), 'file-agent-test-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function tree(name: string, files: Record<string, string>): string {
  const root = join(tmp, name);
  for (const [p, c] of Object.entries(files)) { mkdirSync(join(root, p, '..'), { recursive: true }); writeFileSync(join(root, p), c); }
  return root;
}

const req = (pattern: string, over: Partial<{ path: string; ignore_case: boolean; max_results: number | null; files_only: boolean }> = {}) =>
  ({ pattern, path: '', ignore_case: true, max_results: null, files_only: false, ...over });

describe('Cat 40 FsArm default is unchanged', () => {
  test('tools, hint, write tools and capped grep match the pre-Q1 arm byte for byte', async () => {
    const world = generateLadderWorld();
    const out: unknown[] = [];
    for (const name of ['fs', 'fs-acl'] as const) {
      const arm = new FsArm(name, FileStore.fromWorld(world));
      out.push(arm.systemHint(), arm.tools(), arm.writeTools());
      out.push(await arm.call('list_dir', { path: '.' }));
      out.push(await arm.call('grep', { pattern: 'the' }));
      out.push(await arm.call('grep', { pattern: 'a', max_results: 500 }));
      out.push(await arm.call('grep', { pattern: 'billing', ignore_case: false, max_results: 3 }));
      out.push(await arm.call('grep', { pattern: '(' }));
      const big = new FsArm(name, new FileStore(new Map([['long.md', `${'x'.repeat(400)}\n`.repeat(250)]])));
      out.push(await big.call('grep', { pattern: 'x', max_results: 1000 }));
      out.push(await arm.call('write_file', { path: 'notes/n.md', content: 'hi' }), await arm.call('read_file', { path: 'notes/n.md' }));
    }
    // Digest of the same probe against eval/runner/cat40/arms.ts at evals/q1-scoreboard 7424a6c, before the uncapped option existed.
    expect(createHash('sha256').update(JSON.stringify(out)).digest('hex')).toBe('4ce53ce45e90c34cb342e33284d1fb5b75db5cb73457b26c6684ee12f47ca00e');
  });

  test('the default grep still caps at 200 matches and 300 characters', async () => {
    const arm = new FsArm('fs', new FileStore(new Map([['long.md', `${'x'.repeat(400)}\n`.repeat(250)]])));
    const r = await arm.call('grep', { pattern: 'x', max_results: 1000 });
    expect(r.split('\n').filter(l => l.startsWith('long.md:')).length).toBe(200);
    expect(r).toContain('…');
    expect(r).toContain('[50 more matches not shown]');
    expect(arm.tools().map(t => t.name)).toContain('write_file');
  });
});

describe('uncapped grep (ripgrep)', () => {
  const long = `${'y'.repeat(5000)} needle\n`;
  const root = tree('uncapped', { '2023/05/08/a.md': long.repeat(150), '2023/05/09/b.md': long.repeat(100), '2024/01/01/c.md': 'nothing here\n' });
  const store = new FileStore(new Map([['2023/05/08/a.md', long.repeat(150)], ['2023/05/09/b.md', long.repeat(100)], ['2024/01/01/c.md', 'nothing here\n']]));
  const arm = new FsArm('file-agent', store, { grep: ripgrep(root), write: false });

  test('every match, whole lines, no truncation marker and no "more matches" line', async () => {
    const r = await arm.call('grep', { pattern: 'needle' });
    const lines = r.split('\n');
    expect(lines.length).toBe(250);
    expect(lines.every(l => l.endsWith(`${'y'.repeat(5000)} needle`))).toBe(true);
    expect(r).not.toContain('…');
    expect(r).not.toMatch(/more matches not shown|truncated/);
    expect(lines[0].startsWith('2023/05/08/a.md:1:')).toBe(true);
    expect(lines[249].startsWith('2023/05/09/b.md:100:')).toBe(true);
  });

  test('agent-supplied max_results, files_only, path scope, case and no matches', async () => {
    expect((await arm.call('grep', { pattern: 'needle', max_results: 3 })).split('\n')).toHaveLength(3);
    expect(await arm.call('grep', { pattern: 'needle', files_only: true })).toBe('2023/05/08/a.md\n2023/05/09/b.md');
    expect(await arm.call('grep', { pattern: 'needle', files_only: true, max_results: 1 })).toBe('2023/05/08/a.md');
    expect(await arm.call('grep', { pattern: 'needle', path: '2023/05/09', files_only: true })).toBe('2023/05/09/b.md');
    expect(await arm.call('grep', { pattern: 'NEEDLE', ignore_case: false })).toBe('No matches.');
    expect((await arm.call('grep', { pattern: 'NEEDLE' })).split('\n')).toHaveLength(250);
    expect(await arm.call('grep', { pattern: 'needle', max_results: 0 })).toMatch(/positive number/);
    expect(await arm.call('grep', { pattern: '(' })).toMatch(/^grep error: /);
  });

  test('offers list_dir, grep and read_file only: no write tool, and the grep schema has no default cap', async () => {
    expect(arm.tools().map(t => t.name)).toEqual(['list_dir', 'grep', 'read_file']);
    expect(arm.writeTools()).toEqual([]);
    expect(arm.tools().find(t => t.name === 'grep')).toBe(UNCAPPED_GREP_TOOL);
    expect(JSON.stringify(UNCAPPED_GREP_TOOL)).not.toMatch(/Default 50|200/);
    await expect(arm.call('write_file', { path: 'x.md', content: 'x' })).rejects.toThrow(/unknown tool write_file/);
    expect(arm.systemHint()).not.toContain('write_file');
  });

  test('a catastrophic-backtracking pattern finishes: the engine is linear-time', async () => {
    const r = tree('redos', { 'a.md': `${'a'.repeat(5000)}b\n${'a'.repeat(40)}\n` });
    const t0 = performance.now();
    const out = await ripgrep(r)(req('^(a+)+$'));
    expect(out).toBe(`a.md:2:${'a'.repeat(40)}`);
    expect(performance.now() - t0).toBeLessThan(5000);
  });

  test('a pattern past the wall-time limit is cancelled and classified, with no partial output', async () => {
    const words = ['alpha', 'beta', 'gamma', 'delta', 'pebble', 'kitten'];
    const line = Array.from({ length: 200 }, (_, i) => words[(i * 7) % words.length]).join(' ');
    const r = tree('slow', { 'big.md': `${line}\n`.repeat(40_000) });
    const events: GrepLimitEvent[] = [];
    const out = await ripgrep(r, { wall_ms: 20, max_output_bytes: 1 << 30 }, e => events.push(e))(req('(?:\\p{L}{1,40}\\s?){20}\\d'));
    expect(out).toMatch(/^grep cancelled: it ran past the 0.02 s wall-time limit/);
    expect(events).toHaveLength(1);
    expect(events[0].kind).toBe('wall_time');
    expect(events[0].pattern).toBe('(?:\\p{L}{1,40}\\s?){20}\\d');
  });

  test('ripgrep that cannot start returns a grep error instead of crashing the cell', async () => {
    const path = process.env.PATH;
    process.env.PATH = mkdtempSync(join(tmpdir(), 'no-rg-'));
    const events: GrepLimitEvent[] = [];
    try {
      expect(await ripgrep(root, undefined, e => events.push(e))(req('needle'))).toBe('grep error: ripgrep could not run (ENOENT)');
      expect(events.map(e => e.kind)).toEqual(['spawn_error']);
    } finally {
      process.env.PATH = path;
    }
  });

  test('output past the memory limit is cancelled and classified, never cut', async () => {
    const events: GrepLimitEvent[] = [];
    const out = await ripgrep(root, { wall_ms: 60_000, max_output_bytes: 64 * 1024 }, e => events.push(e))(req('needle'));
    expect(out).toMatch(/^grep cancelled: its output passed the/);
    expect(out).not.toContain('needle');
    expect(events.map(e => e.kind)).toEqual(['memory']);
  });
});

describe('date-tree layout', () => {
  const turns = [{ role: 'user' as const, speaker: 'user', content: 'hello' }];
  test('YYYY/MM/DD/<opaque>.md, undated sessions take their batch date', () => {
    const files = layoutSessions('ns-0123456789abcdef', [
      { source_id: 'src-a', event_time: null, turns },
      { source_id: 'src-b', event_time: '2023-05-08T13:56:00', turns },
      { source_id: 'src-c', event_time: null, turns },
      { source_id: 'src-d', event_time: '2024-01-02T00:00:00', turns },
    ]);
    const bySrc = Object.fromEntries([...files].map(([p, f]) => [f.source_id, p]));
    expect(bySrc['src-a']).toMatch(/^2023\/05\/08\/[0-9a-f]{16}\.md$/);
    expect(bySrc['src-b']).toMatch(/^2023\/05\/08\/[0-9a-f]{16}\.md$/);
    expect(bySrc['src-c']).toMatch(/^2023\/05\/08\/[0-9a-f]{16}\.md$/);
    expect(bySrc['src-d']).toMatch(/^2024\/01\/02\/[0-9a-f]{16}\.md$/);
    expect(Object.values(bySrc).join(' ')).not.toContain('src-');
    expect(files.get(bySrc['src-b'])!.content).toBe('---\ndate: 2023-05-08T13:56:00\n---\nuser: hello\n');
    expect(files.get(bySrc['src-a'])!.content).toContain('date: unknown');
    expect([...layoutSessions('ns-x', [{ source_id: 'src-z', event_time: null, turns }]).keys()][0]).toMatch(/^undated\//);
  });

  test('list_dir at the root of a 6,000-session conversation lists years, not files', async () => {
    const sessions = Array.from({ length: 6000 }, (_, i) => ({ source_id: `src-${i}`, event_time: new Date(Date.UTC(2020, 0, 1) + i * 86_400_000 / 4).toISOString().slice(0, 19), turns }));
    const files = layoutSessions('ns-big', sessions);
    expect(files.size).toBe(6000);
    const arm = new FsArm('file-agent', new FileStore(new Map([...files].map(([p, f]) => [p, f.content]))), { write: false });
    expect(await arm.call('list_dir', { path: '.' })).toBe('2020/\n2021/\n2022/\n2023/\n2024/');
    expect((await arm.call('list_dir', { path: '2021/03' })).split('\n')).toHaveLength(31);
  });
});

describe('file agent end to end (scripted, fixture)', () => {
  const corpus = loadFixture();
  const san = new Sanitizer(corpus, 'file-agent-test');
  const STOP = new Set(['what', 'when', 'where', 'which', 'much', 'many', 'does', 'did', 'the', 'for', 'and', 'how', 'who', 'with', 'from', 'that', 'this', 'have', 'has']);
  const words = (text: string) => text.toLowerCase().replace(/[^a-z ]/g, ' ').split(/\s+/).filter(w => w.length >= 3 && !STOP.has(w));
  const searcher = (q: { text: string }): ScriptedModel => history => {
    if (!history.length) return { name: 'list_dir', args: { path: '.' } };
    if (history.length === 1) return { name: 'grep', args: { pattern: `\\b(${words(q.text).join('|')})\\b`, files_only: true } };
    const hits = history[1].result === 'No matches.' ? [] : history[1].result.split('\n');
    const read = history.length - 2;
    if (read < hits.length) return { name: 'read_file', args: { path: hits[read] } };
    const bodies = history.slice(2).map(h => h.result.split('\n').slice(3).join(' ')).join(' | ');
    return { name: 'submit_answer', args: { answer: hits.length ? `From the sessions: ${bodies}` : 'The conversations do not say.', sources: hits } };
  };

  test('ingests through the sanitizer, answers every question, records evidence opened evaluator-side', async () => {
    const sys = new FileAgentSystem({ workDir: join(tmp, 'agent'), scripted: searcher });
    const cap = await sys.capabilities();
    expect(cap.agent_surface.kind).toBe('native-agent');
    expect((cap.grep as Record<string, unknown>).default_max_results).toBeNull();
    for (const c of corpus.conversations) {
      const ns = san.ns(c.id);
      await sys.reset(ns);
      for (const step of san.ingestPlan(c)) await sys.ingestSession(ns, step.input, step.event_time);
      await sys.finishIngest();
      for (const [path, f] of sys.tree(ns).files) { san.assertClean(path, 'file path'); san.assertClean(f.content, 'file text'); }
    }
    await expect(sys.retrieve()).rejects.toThrow(/no passive retrieval/);
    const rows = [];
    for (const q of corpus.questions) {
      const ns = san.ns(q.conversation);
      const a = await sys.answer(ns, san.question(q), { reader: 'scripted', replicate: 0 });
      const gold = q.gold.map(g => san.source(q.conversation, g));
      rows.push({ q, a, ev: evidenceOpened(a.opened_source_ids, gold) });
    }
    const vet = rows.find(r => r.q.id === 'fx-00')!;
    expect(vet.a.outcome).toBe('scored');
    expect(vet.a.stop_reason).toBe('submitted');
    expect(vet.a.text).toContain('85 dollars');
    expect(vet.a.turns).toBe(5);
    expect(vet.a.opened_source_ids).toHaveLength(2);
    expect(vet.a.usage).toEqual({ input: 0, output: 0, cache_read: 0, cache_write: 0 });
    expect(vet.ev).toEqual({ gold: 1, opened_gold: 1, share: 1 });
    for (const r of rows) {
      expect(r.a.outcome).toBe('scored');
      for (const s of r.a.opened_source_ids) expect(san.sessionOf(san.ns(r.q.conversation), s)).toBeDefined();
    }
    expect(sys.limitEvents).toEqual([]);
    await sys.close();
  });

  test('a grep call ripgrep could not start makes the answer a harness failure, not a scored miss', async () => {
    const sys = new FileAgentSystem({ workDir: join(tmp, 'agent-no-rg'), scripted: searcher });
    const q = corpus.questions[0];
    const c = corpus.conversations.find(x => x.id === q.conversation)!;
    const ns = san.ns(c.id);
    await sys.reset(ns);
    for (const step of san.ingestPlan(c)) await sys.ingestSession(ns, step.input, step.event_time);
    await sys.finishIngest();
    const path = process.env.PATH;
    process.env.PATH = mkdtempSync(join(tmpdir(), 'no-rg-'));
    try {
      const a = await sys.answer(ns, san.question(q), { reader: 'scripted', replicate: 0 });
      expect(a.outcome).toBe('harness_invalid');
      expect(a.error).toMatch(/ripgrep could not run on 1 grep call/);
    } finally {
      process.env.PATH = path;
    }
    expect(sys.limitEvents.map(e => e.kind)).toEqual(['spawn_error']);
    await sys.close();
  });

  test('a turn-cap stop at 40 turns is a product failure scored 0 with its stop reason', async () => {
    const sys = new FileAgentSystem({ workDir: join(tmp, 'cap'), scripted: () => () => ({ name: 'list_dir', args: { path: '.' } }) });
    await sys.ingestSession('ns-cap', { source_id: 'src-1', turns: [{ role: 'user', speaker: 'user', content: 'hi' }] }, '2024-01-01T00:00:00');
    const a = await sys.answer('ns-cap', { text: 'what?', query_time: null }, { reader: 'scripted', replicate: 0 });
    expect(FILE_AGENT_MAX_TURNS).toBe(40);
    expect(a.turns).toBe(40);
    expect(a.stop_reason).toBe('turn_cap');
    expect(a.outcome).toBe('turn_cap');
    expect(a.text).toBe('');
    await sys.close();
  });

  test('the answer tool takes prose and replaces the value-only submit tool', async () => {
    expect(PROSE_ANSWER_TOOL.name).toBe(SUBMIT_TOOL.name);
    expect(JSON.stringify(PROSE_ANSWER_TOOL)).toContain('in prose');
    expect(JSON.stringify(PROSE_ANSWER_TOOL)).not.toContain('value only');
    const arm = new FsArm('file-agent', new FileStore(new Map()), { write: false });
    await expect(runAgent({ model: 'x', system: '', user: '', arm, submitTool: { ...PROSE_ANSWER_TOOL, name: 'answer' }, scripted: () => ({ name: 'submit_answer', args: {} }) })).rejects.toThrow(/must be named submit_answer/);
  });

  test('stop reasons map to outcomes', () => {
    const run = (over: Partial<AgentRun>): AgentRun => ({ model: 'm', final: null, stop: 'error', turns: 1, tools: [], usage: { input: 0, output: 0, cache_read: 0, cache_write: 0, requests: 0 }, usd: 0, ms: 0, model_ms: 0, tool_ms: 0, ...over });
    expect(classifyRun(run({ stop: 'submitted', final: { answer: 'a long prose answer' } }))).toEqual({ text: 'a long prose answer', stop_reason: 'submitted', outcome: 'scored' });
    expect(classifyRun(run({ stop: 'no_tool_call', text: 'prose' })).outcome).toBe('scored');
    expect(classifyRun(run({ stop: 'no_tool_call', text: '' })).outcome).toBe('retrieval_error');
    expect(classifyRun(run({ error: 'provider error 400: {"type":"invalid_request_error","message":"prompt is too long: 1204512 tokens > 1000000 maximum"}' })).stop_reason).toBe('context_overflow');
    expect(classifyRun(run({ error: 'provider error 400: {"code":"context_length_exceeded"}' })).outcome).toBe('context_overflow');
    expect(classifyRun(run({ error: 'provider error 529: overloaded' }))).toMatchObject({ stop_reason: 'provider_error', outcome: 'reader_error' });
  });

  test('readers: the four frontier models parse; others refuse with an operator message', () => {
    for (const r of FRONTIER_READERS) expect(parseReader(r).model).toBe(r.slice(r.indexOf(':') + 1));
    for (const bad of ['claude-opus-5-5', 'openai:claude-opus-5-5', 'gemini:gemini-3', 'anthropic:claude-unpriced-9']) {
      try { parseReader(bad); throw new Error('accepted'); }
      catch (e) { expect(e).toBeInstanceOf(DecideError); const op = (e as DecideError).op; expect(op.code).toBe('SPEC_INVALID'); expect(op.why.length).toBeGreaterThan(0); expect(op.fix.verify?.length).toBeGreaterThan(0); }
    }
  });

  test('provider calls go to the metering proxy base URLs when set', async () => {
    const seen: string[] = [];
    const f = proxiedFetch({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:8787/slot/anthropic/', OPENAI_BASE_URL: 'http://127.0.0.1:8787/slot/openai/v1' }, (async (u: string | URL | Request) => { seen.push(String(u)); return new Response('{}'); }) as typeof fetch);
    await f('https://api.anthropic.com/v1/messages');
    await f('https://api.openai.com/v1/responses');
    await proxiedFetch({}, (async (u: string | URL | Request) => { seen.push(String(u)); return new Response('{}'); }) as typeof fetch)('https://api.openai.com/v1/responses');
    expect(seen).toEqual(['http://127.0.0.1:8787/slot/anthropic/v1/messages', 'http://127.0.0.1:8787/slot/openai/v1/responses', 'https://api.openai.com/v1/responses']);
  });
});

describe('true full context', () => {
  const corpus = loadFixture();
  const conv = corpus.conversations[0];
  const q = corpus.questions.find(x => x.conversation === conv.id)!;
  const prompt = readerPrompt(q, conv.sessions, '2026-04-01');

  test('every frontier reader and Q1 counted reader has a window and a price, in one table', () => {
    for (const r of new Set<string>([...FRONTIER_READERS, ...Q1_COUNTED_READERS])) { expect(READER_WINDOWS[r]).toBeDefined(); expect(CHAT_PRICE_OVERRIDES[r]).toBeDefined(); }
    expect(READER_WINDOWS['openai:gpt-6.1-sol'].max_input_tokens).toBe(922_000);
  });

  test('fit and refusal against each reader window', () => {
    expect(checkFit('anthropic:claude-sonnet-5-5', prompt, 1024).fits).toBe(true);
    const big = 'x'.repeat(2_850_000);
    expect(checkFit('anthropic:claude-sonnet-5-5', big, 1024)).toMatchObject({ fits: true, prompt_tokens: 950_000 });
    expect(checkFit('openai:gpt-6.1-sol', big, 1024)).toMatchObject({ fits: false, max_input_tokens: 922_000 });
    expect(checkFit('anthropic:claude-opus-5-5', 'x'.repeat(2_997_000), 2000).fits).toBe(false);
    expect(() => checkFit('anthropic:claude-haiku-4-5', prompt, 1024)).toThrow(DecideError);
  });

  test('a history that does not fit is refused before any provider call', async () => {
    let calls = 0;
    const a = await answerFullContext({ reader: 'anthropic:claude-fable-5-1', prompt: 'x'.repeat(3_100_000), conversation: conv.id, fetchImpl: (async () => { calls++; return new Response('{}'); }) as unknown as typeof fetch });
    expect(a.outcome).toBe('does_not_fit');
    expect(a.fit.fits).toBe(false);
    expect(calls).toBe(0);
  });

  test('a provider "too long" rejection is also does_not_fit; other failures are harness failures', async () => {
    const tooLong = (async () => new Response(JSON.stringify({ error: { type: 'invalid_request_error', message: 'prompt is too long: 1100000 tokens > 1000000 maximum' } }), { status: 400 })) as unknown as typeof fetch;
    expect((await answerFullContext({ reader: 'anthropic:claude-opus-5-5', prompt, conversation: conv.id, fetchImpl: tooLong })).outcome).toBe('does_not_fit');
    const bad = (async () => new Response(JSON.stringify({ error: { message: 'invalid model' } }), { status: 404 })) as unknown as typeof fetch;
    const r = await answerFullContext({ reader: 'anthropic:claude-opus-5-5', prompt, conversation: conv.id, fetchImpl: bad });
    expect(r.outcome).toBe('reader_error');
    expect(r.error).toContain('404');
  });

  test('Anthropic readers cache the history prefix per conversation; the bytes equal the uncached prompt', async () => {
    const bodies: any[] = [];
    const fetchImpl = (async (_u: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      const n = bodies.length;
      return new Response(JSON.stringify({ content: [{ type: 'text', text: 'answer' }], usage: { input_tokens: 20, output_tokens: 5, cache_creation_input_tokens: n === 1 ? 900 : 0, cache_read_input_tokens: n === 1 ? 0 : 900 } }));
    }) as unknown as typeof fetch;
    const q2 = corpus.questions.filter(x => x.conversation === conv.id)[1];
    const p2 = readerPrompt(q2, conv.sessions, '2026-04-01');
    const a1 = await answerFullContext({ reader: 'anthropic:claude-sonnet-5-5', prompt, conversation: conv.id, fetchImpl });
    const a2 = await answerFullContext({ reader: 'anthropic:claude-sonnet-5-5', prompt: p2, conversation: conv.id, fetchImpl });
    const [c1, c2] = bodies.map(b => b.messages[0].content);
    expect(c1[0].cache_control).toEqual({ type: 'ephemeral' });
    expect(c1[1].cache_control).toBeUndefined();
    expect(c1.map((c: any) => c.text).join('')).toBe(prompt);
    expect(c2.map((c: any) => c.text).join('')).toBe(p2);
    expect(c1[0].text).toBe(c2[0].text);
    expect(c1[1].text.startsWith('Current Date: ')).toBe(true);
    expect(a1).toMatchObject({ outcome: 'scored', text: 'answer', usage: { input: 20, output: 5, cache_read: 0, cache_write: 900 }, provider_input_tokens: 920 });
    expect(a2.usage.cache_read).toBe(900);
    expect(a1.cache_key).toBe(a2.cache_key);
    expect(bodies.every(b => b.output_config?.effort === 'medium' && b.reasoning_effort === undefined)).toBe(true);
    expect(bodies.some(b => 'temperature' in b)).toBe(false);
    const high = await answerFullContext({ reader: 'anthropic:claude-sonnet-5-5', prompt, conversation: conv.id, fetchImpl, effort: 'high' });
    expect(bodies[2].output_config).toEqual({ effort: 'high' });
    expect(high.cache_key).not.toBe(a1.cache_key);
    expect(splitForCache('no marker')).toEqual({ prefix: 'no marker', suffix: '' });
  });

  test('OpenAI readers send the same bytes with a per-conversation prompt_cache_key', async () => {
    const bodies: any[] = [];
    const fetchImpl = (async (_u: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 1000, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 896 } } }));
    }) as unknown as typeof fetch;
    const other = corpus.conversations[1];
    const a = await answerFullContext({ reader: 'openai:gpt-6.1-sol', prompt, conversation: conv.id, fetchImpl });
    await answerFullContext({ reader: 'openai:gpt-6.1-sol', prompt, conversation: conv.id, fetchImpl });
    await answerFullContext({ reader: 'openai:gpt-6.1-sol', prompt, conversation: other.id, fetchImpl });
    expect(bodies[0].messages[0].content.map((c: any) => c.text).join('')).toBe(prompt);
    expect(bodies[0].prompt_cache_key).toBe(bodies[1].prompt_cache_key);
    expect(bodies[0].prompt_cache_key).not.toBe(bodies[2].prompt_cache_key);
    expect(bodies[0].prompt_cache_key).not.toContain(conv.id);
    expect(a.usage).toEqual({ input: 104, output: 7, cache_read: 896, cache_write: 0 });
    expect(bodies.every(b => b.reasoning_effort === 'medium' && b.output_config === undefined)).toBe(true);
  });

  // Value: protects=Sol's whole-history reads hitting the prompt cache from the second question on a conversation (BG1 stage1b: 88 of 88 Sol reads were cache writes of the ~211k-token history); fails_when=the OpenAI body sends history and question as one string, or the history part loses its explicit breakpoint or explicit-only mode, so GPT-5.6+'s one breakpoint falls after the question; why_new=GPT-5.6+ writes and looks up the cache only at breakpoints (developers.openai.com/api/docs/guides/prompt-caching, "A shared prefix is not always a cached prefix"); seam=none; no_claim=OpenAI's server-side cache behaviour
  test('OpenAI readers end the history with an explicit cache breakpoint, so every question on a conversation shares one cacheable prefix', async () => {
    const bodies: any[] = [];
    const fetchImpl = (async (_u: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 1000, completion_tokens: 7, prompt_tokens_details: { cached_tokens: bodies.length === 1 ? 0 : 990, cache_write_tokens: bodies.length === 1 ? 990 : 0 } } }));
    }) as unknown as typeof fetch;
    const p2 = readerPrompt(corpus.questions.filter(x => x.conversation === conv.id)[1], conv.sessions, '2026-04-01');
    const a1 = await answerFullContext({ reader: 'openai:gpt-6.1-sol', prompt, conversation: conv.id, fetchImpl });
    const a2 = await answerFullContext({ reader: 'openai:gpt-6.1-sol', prompt: p2, conversation: conv.id, fetchImpl });
    const [c1, c2] = bodies.map(b => b.messages[0].content);
    expect(bodies.map(b => [b.messages.length, b.prompt_cache_options])).toEqual([[1, { mode: 'explicit' }], [1, { mode: 'explicit' }]]);
    expect([c1, c2].map(c => c.map((x: any) => [x.type, x.prompt_cache_breakpoint ?? null]))).toEqual(Array(2).fill([['text', { mode: 'explicit' }], ['text', null]]));
    expect([c1.map((x: any) => x.text).join(''), c2.map((x: any) => x.text).join('')]).toEqual([prompt, p2]);
    expect(c1[0].text).toBe(c2[0].text);
    expect(c1[1].text).not.toBe(c2[1].text);
    expect(c2[1].text.startsWith('Current Date: ')).toBe(true);
    expect(bodies[1].prompt_cache_key).toBe(bodies[0].prompt_cache_key);
    expect([a1.usage, a2.usage]).toEqual([{ input: 10, output: 7, cache_read: 0, cache_write: 990 }, { input: 10, output: 7, cache_read: 990, cache_write: 0 }]);
  });

  test('reasoning effort on the agent loop: medium on every file-agent call; Cat 40 without effort sends neither field', async () => {
    const bodies: Array<{ url: string; body: any }> = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      bodies.push({ url: String(url), body });
      return new Response(JSON.stringify(String(url).includes('anthropic')
        ? { content: [{ type: 'tool_use', id: 't1', name: 'submit_answer', input: { answer: 'done' } }], usage: { input_tokens: 10, output_tokens: 2 } }
        : { id: 'r1', output: [{ type: 'function_call', call_id: 'c1', name: 'submit_answer', arguments: JSON.stringify({ answer: 'done' }) }], usage: { input_tokens: 10, output_tokens: 2 } }));
    }) as unknown as typeof fetch;
    const sys = new FileAgentSystem({ workDir: join(tmp, 'effort'), fetchImpl });
    const ns = 'ns-00000000000000e1';
    await sys.ingestSession(ns, { source_id: 'src-00000000000000e1', turns: [{ role: 'user', speaker: 'User', content: 'hello' }] }, '2026-01-02T00:00:00Z');
    for (const reader of ['anthropic:claude-opus-5-5', 'openai:gpt-6.1-sol']) await sys.answer(ns, { text: 'q?', query_time: null }, { reader, replicate: 0 });
    expect(bodies.find(b => b.url.includes('anthropic'))!.body.output_config).toEqual({ effort: 'medium' });
    expect(bodies.find(b => b.url.includes('openai'))!.body.reasoning).toEqual({ effort: 'medium' });
    expect((await sys.capabilities()).effort).toBe('medium');
    bodies.length = 0;
    const arm = new FsArm('fs', new FileStore(new Map([['a.md', 'x']])));
    for (const model of ['claude-opus-5-5', 'gpt-6.1-sol']) await runAgent({ model, system: 's', user: 'u', arm, fetchImpl });
    expect(bodies).toHaveLength(2);
    for (const b of bodies) { expect(b.body.output_config).toBeUndefined(); expect(b.body.reasoning).toBeUndefined(); expect(b.body.reasoning_effort).toBeUndefined(); }
    expect(Object.keys(bodies[0].body)).toEqual(['model', 'max_tokens', 'system', 'tools', 'messages']);
    expect(Object.keys(bodies[1].body)).toEqual(['model', 'instructions', 'input', 'tools', 'max_output_tokens', 'store', 'include']);
    await sys.close();
  });

  // Value: protects=existing readers' full-context requests, which counted Q1 cells froze; fails_when=adding the particle transport changes one byte of an Anthropic body, or one byte of the OpenAI body other than its history cache breakpoint; why_new=answerFullContext gains a second transport; seam=none; no_claim=provider-side behavior
  test('Anthropic full-context request bodies are byte for byte main 8ca8d2cc\'s and OpenAI\'s differs only by its history cache breakpoint (sha256 pinned)', async () => {
    const fixed = 'History:\nSession 1: alice: I moved to Lisbon.\n\nCurrent Date: 2023/05/01\nQuestion: Where does Alice live?\nAnswer:';
    const pinned: Record<string, string> = {
      'anthropic:claude-opus-5-5': 'c3d7e0a1e0548aa843fb055bc9fa70e941fc8562655ebb8e9aa12d4e4fef4bbf',
      'anthropic:claude-sonnet-5-5': '2ca566d6650b17480c3cc45deff079a69393087b40bfbf5456f9d0ccebd06399',
      'openai:gpt-6.1-sol': '47ac9b5d4109b505beef7bf15920692e4c0e5752d84096ab980fe343bf1ecf31',
    };
    for (const [reader, sha] of Object.entries(pinned)) {
      let body = '';
      const fetchImpl = (async (_u: string, init: RequestInit) => { body = String(init.body); return Response.json(reader.startsWith('anthropic') ? { content: [{ type: 'text', text: 'Lisbon' }], usage: { input_tokens: 10, output_tokens: 2 } } : { choices: [{ message: { content: 'Lisbon' } }], usage: { prompt_tokens: 10, completion_tokens: 2 } }); }) as unknown as typeof fetch;
      const a = await answerFullContext({ reader, prompt: fixed, conversation: 'ns-1', maxOutputTokens: 2048, fetchImpl });
      expect([reader, createHash('sha256').update(body).digest('hex')]).toEqual([reader, sha]);
      expect(Object.keys(a).sort()).toEqual(['cache_key', 'fit', 'latency_ms', 'outcome', 'provider_input_tokens', 'text', 'usage']);
    }
  });

  describe('particle-1 (plan GST-605 Phase 2)', () => {
    const KEYS = ['PARTICLE_API_KEY', 'PARTICLE_BASE_URL'] as const;
    let saved: Record<string, string | undefined> = {};
    beforeEach(() => { saved = Object.fromEntries(KEYS.map(k => [k, process.env[k]])); process.env.PARTICLE_API_KEY = 'test-key'; delete process.env.PARTICLE_BASE_URL; });
    afterEach(() => { for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });
    const reply = (finish: string) => Response.json({ id: 'c', model: 'particle-ai/particle-1', choices: [{ index: 0, message: { role: 'assistant', content: 'Lisbon' }, finish_reason: finish }],
      usage: { prompt_tokens: 900, completion_tokens: 16000, prompt_tokens_details: { cached_tokens: 600 }, completion_tokens_details: { reasoning_tokens: 15990 } }, service_tier: 'default', metadata: { weight_version: 'default' } });

    // Value: protects=bar 2 receipts and the truncation rule on the Q1 full-context path; fails_when=a particle reading skips the provider module, loses a failed attempt, retries a truncated answer, or counts the 2,048 cap in its fit check; why_new=answerFullContext gains the particle transport; seam=none; no_claim=keyless (a recorded fetch)
    test('a reading goes through the provider module with its output floor, keeps every attempt, and an answer cut at its output limit is scored as truncated, never retried', async () => {
      const sent: Array<{ url: string; auth: string | null; body: Record<string, any> }> = [];
      let n = 0;
      const fetchImpl = (async (url: string, init: RequestInit) => {
        sent.push({ url: String(url), auth: new Headers(init.headers).get('authorization'), body: JSON.parse(String(init.body)) });
        return ++n === 1 ? new Response('{"error":{"message":"Rate limit exceeded"}}', { status: 429, headers: { 'retry-after': '0' } }) : reply('length');
      }) as unknown as typeof fetch;
      const a = await answerFullContext({ reader: 'particle:particle-1', prompt, conversation: conv.id, maxOutputTokens: 2048, fetchImpl });
      expect(sent.map(s => [s.url, s.auth])).toEqual([['https://api.particle.ai/v1/chat/completions', 'Bearer test-key'], ['https://api.particle.ai/v1/chat/completions', 'Bearer test-key']]);
      expect(sent[0].body).toEqual({ model: 'particle-1', messages: [{ role: 'user', content: prompt }], reasoning_effort: 'medium', max_completion_tokens: 16_000, prompt_cache_key: a.cache_key });
      expect(a).toMatchObject({ outcome: 'scored', text: 'Lisbon', finish: 'length', truncated: true, provider_input_tokens: 900, usage: { input: 300, output: 16000, cache_read: 600, cache_write: 0 }, fit: { fits: true, output_tokens: 16_000 } });
      expect(a.attempts).toEqual([
        { status: 'error', error: 'particle 429: {"error":{"message":"Rate limit exceeded"}}', from_cache: false, response_model: null, finish: null, reasoning_tokens: null, weight_version: null, effort_sent: 'medium', effort_effective: 'high', output_limit: 16_000, retry_after_ms: 0 },
        { status: 'ok', error: null, from_cache: false, response_model: 'particle-ai/particle-1', finish: 'length', reasoning_tokens: 15990, weight_version: 'default', effort_sent: 'medium', effort_effective: 'high', output_limit: 16_000, retry_after_ms: null },
      ]);
      expect(READER_WINDOWS['particle:particle-1']).toMatchObject({ context_window: 1_048_576, max_output_tokens: 131_072 });
      const edge = 'x'.repeat(3_100_000);
      expect(checkFit('particle:particle-1', edge, 2048).fits).toBe(true);
      const refused = await answerFullContext({ reader: 'particle:particle-1', prompt: edge, conversation: conv.id, maxOutputTokens: 2048, fetchImpl });
      expect([refused.outcome, refused.fit.output_tokens, sent.length]).toEqual(['does_not_fit', 16_000, 2]);
    });

    // Value: protects=a credit stop ends the reading as budget_not_run with its receipt, never as an answer error; fails_when=a credit or lease 402 is retried or recorded as reader_error, or a context overflow is a reader error; why_new=new transport; seam=none; no_claim=Particle's real 402 body
    test('Particle\'s credit 402 and the lease proxy\'s 402 are budget_not_run after one attempt; a context-length 400 is does_not_fit', async () => {
      const once = (res: () => Response) => { let calls = 0; return { fetchImpl: (async () => { calls++; return res(); }) as unknown as typeof fetch, calls: () => calls }; };
      for (const body of ['{"error":{"message":"Insufficient credits"}}', '{"error":{"kind":"budget","message":"metering proxy: reserving $0.02 would take this run over its budget"}}']) {
        const f = once(() => new Response(body, { status: 402 }));
        const a = await answerFullContext({ reader: 'particle:particle-1', prompt, conversation: conv.id, fetchImpl: f.fetchImpl });
        expect([a.outcome, f.calls(), a.attempts!.length, a.attempts![0].status, a.attempts![0].output_limit, a.truncated]).toEqual(['budget_not_run', 1, 1, 'error', 16_000, false]);
        expect(a.error).toMatch(/^budget: /);
      }
      const long = once(() => new Response('{"error":{"message":"This model\'s maximum context length is 1048576 tokens"}}', { status: 400 }));
      const d = await answerFullContext({ reader: 'particle:particle-1', prompt, conversation: conv.id, fetchImpl: long.fetchImpl });
      expect([d.outcome, d.fit.fits, long.calls()]).toEqual(['does_not_fit', false, 1]);
    });

    // Value: protects=a slow particle-1 reading is billed once; fails_when=a timed-out request is sent again (issue #250's bug on this path) or waits less than the proxies' upstream deadline; why_new=readCompat sends with compatSend; seam=none; no_claim=Particle's billing of an aborted request
    test('a reading that times out is a reader_error after one request, sent with the proxies\' 900-second upstream deadline', async () => {
      const timeout = AbortSignal.timeout;
      const deadlines: number[] = [];
      AbortSignal.timeout = (ms: number) => { deadlines.push(ms); return timeout.call(AbortSignal, ms); };
      try {
        for (const name of ['TimeoutError', 'AbortError']) {
          let calls = 0;
          const fetchImpl = (async () => { calls++; throw new DOMException('The operation timed out.', name); }) as unknown as typeof fetch;
          const a = await answerFullContext({ reader: 'particle:particle-1', prompt, conversation: conv.id, fetchImpl });
          expect([a.outcome, calls, a.attempts!.length, a.attempts![0].status, a.attempts![0].retry_after_ms]).toEqual(['reader_error', 1, 1, 'error', null]);
        }
      } finally { AbortSignal.timeout = timeout; }
      expect(deadlines).toEqual([UPSTREAM_DEADLINE_MS, UPSTREAM_DEADLINE_MS]);
      expect(UPSTREAM_DEADLINE_MS).toBe(900_000);
    });

    // Value: protects=a whole-history particle reading through the lease proxy is never abandoned while the proxy still sends and bills it (issue #271); fails_when=a reading on a loopback proxy slot waits only the 900 s upstream deadline, which the proxy's admission wait (up to 600 s) eats into; why_new=readCompat's deadline follows its URL (compatDeadlineMs); seam=none; no_claim=a real 26-minute wait
    test('a reading on a loopback proxy slot waits the proxy\'s longest admission wait plus its upstream deadline; a direct reading waits the upstream deadline (#271)', async () => {
      const { PROXIED_DEADLINE_MS } = await import('../../eval/runner/metering-proxy.ts');
      const timeout = AbortSignal.timeout;
      const deadlines: number[] = [];
      const urls: string[] = [];
      const fetchImpl = (async (url: string) => { urls.push(String(url)); return reply('stop'); }) as unknown as typeof fetch;
      AbortSignal.timeout = (ms: number) => { deadlines.push(ms); return timeout.call(AbortSignal, ms); };
      try {
        process.env.PARTICLE_BASE_URL = 'http://127.0.0.1:8787/harness/particle/v1';
        expect((await answerFullContext({ reader: 'particle:particle-1', prompt, conversation: conv.id, fetchImpl })).outcome).toBe('scored');
        delete process.env.PARTICLE_BASE_URL;
        expect((await answerFullContext({ reader: 'particle:particle-1', prompt, conversation: conv.id, fetchImpl })).outcome).toBe('scored');
      } finally { AbortSignal.timeout = timeout; }
      expect(urls).toEqual(['http://127.0.0.1:8787/harness/particle/v1/chat/completions', 'https://api.particle.ai/v1/chat/completions']);
      expect(deadlines).toEqual([PROXIED_DEADLINE_MS, UPSTREAM_DEADLINE_MS]);
    });

    // Value: protects=a particle reading whose connection resets after it went out is billed once and final in the Q1 cell; fails_when=readCompat retries the reset, or the answer lacks timed_out so the cell asks again; why_new=the lease proxy answers this reset 504, the direct path retried it; seam=none; no_claim=Bun's exact error text
    test('a reading whose connection resets after it went out is a final reader_error after one request; a refused connection stays retryable', async () => {
      let calls = 0;
      const reset = Object.assign(new TypeError('The socket connection was closed unexpectedly.'), { code: 'ECONNRESET' });
      const fetchImpl = (async () => { calls++; throw reset; }) as unknown as typeof fetch;
      const a = await answerFullContext({ reader: 'particle:particle-1', prompt, conversation: conv.id, fetchImpl });
      expect([a.outcome, a.timed_out, calls, a.attempts!.length]).toEqual(['reader_error', true, 1, 1]);
      const refused = Object.assign(new TypeError('Unable to connect. Is the computer able to access the url?'), { code: 'ECONNREFUSED' });
      expect([compatMayHaveBilled(reset), compatMayHaveBilled(refused)]).toEqual([true, false]);
    });

    // Value: protects=a full-context particle reading that failed after it may have gone out is billed once and final in the Q1 cell, whatever Bun names the failure (issue #288); fails_when=readCompat reads a malformed response, a bad chunk or a body that fails to decompress as a failure that never reached Particle and sends it again, or the answer lacks timed_out so the cell asks again; why_new=compatMayHaveBilled reads every transport failure not proven to happen before sending as billed; seam=fetch stubs that throw the errors Bun 1.4.4 gives; no_claim=what Particle's edge sends when it fails
    test('a reading whose response is malformed, has a bad chunk or fails to decompress is a final reader_error after one request; an unresolvable host or a rejected certificate is not read as billed (#288)', async () => {
      const bun = (code: string, message: string) => Object.assign(new TypeError(message), { code });
      for (const e of [bun('Malformed_HTTP_Response', 'Malformed_HTTP_Response fetching "https://api.particle.ai/v1/chat/completions".'), bun('InvalidHTTPResponse', 'InvalidHTTPResponse fetching "https://api.particle.ai/v1/chat/completions".'), bun('ZlibError', 'ZlibError fetching "https://api.particle.ai/v1/chat/completions".'), new TypeError('fetch failed')]) {
        let calls = 0;
        const fetchImpl = (async () => { calls++; throw e; }) as unknown as typeof fetch;
        const a = await answerFullContext({ reader: 'particle:particle-1', prompt, conversation: conv.id, fetchImpl });
        expect([(e as { code?: string }).code ?? e.message, a.outcome, a.timed_out, calls, a.attempts!.length]).toEqual([(e as { code?: string }).code ?? e.message, 'reader_error', true, 1, 1]);
      }
      expect([compatMayHaveBilled(bun('ENOTFOUND', 'getaddrinfo ENOTFOUND api.particle.ai')), compatMayHaveBilled(bun('CERT_HAS_EXPIRED', 'certificate has expired'))]).toEqual([false, false]);
    });

    // Value: protects=a gateway 5xx stays retryable; fails_when=compatConnectionLost reads a received response's body text as a lost connection, so the question ends final and unanswered; why_new=compatConnectionLost matches socket-close messages, and a CompatHttpError's message carries the body; seam=none; no_claim=which gateways put socket errors in a body
    test('a received 5xx whose body names a socket error is an answer, not a lost connection', () => {
      const answered = new CompatHttpError(classifyCompatError('particle', 502, '{"error":{"message":"upstream: socket hang up"}}'));
      expect([answered.retryable, compatConnectionLost(answered), compatMayHaveBilled(answered)]).toEqual([true, false, false]);
    });
  });

  test('public ids: the shootout full-context system is unchanged; Q1 modes name the kinds', async () => {
    const legacy = await new FullContextSystem().capabilities();
    expect(new FullContextSystem().name).toBe('full-context');
    expect(legacy.system).toBe('full-context');
    expect(Object.keys(legacy)).not.toContain('fit');
    expect(new FullContextSystem('whole-history').name).toBe('baseline-full-context');
    expect(new FullContextSystem('recency').name).toBe('baseline-recency');
    expect((await new FullContextSystem('whole-history').capabilities()).fit).toMatch(/does_not_fit/);
  });
});

describe('file agent with particle-1 (plan GST-605 Phase 3)', () => {
  const KEYS = ['PARTICLE_API_KEY', 'PARTICLE_BASE_URL'] as const;
  let saved: Record<string, string | undefined> = {};
  beforeEach(() => { saved = Object.fromEntries(KEYS.map(k => [k, process.env[k]])); process.env.PARTICLE_API_KEY = 'test-key'; delete process.env.PARTICLE_BASE_URL; });
  afterEach(() => { for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

  const ns = 'ns-00000000000000p1';
  const ingest = async (sys: FileAgentSystem) => sys.ingestSession(ns, { source_id: 'src-00000000000000p1', turns: [{ role: 'user', speaker: 'User', content: 'my dog is called Rex' }] }, '2026-01-02T00:00:00Z');
  const chat = (message: Record<string, unknown>, finish: string) => ({ id: 'c', model: 'particle-ai/particle-1', choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: finish }],
    usage: { prompt_tokens: 500, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 300 }, completion_tokens_details: { reasoning_tokens: 30 } }, service_tier: 'default', metadata: { weight_version: 'default' } });
  const call = (name: string, args: unknown) => ({ content: null, tool_calls: [{ id: `call_${name}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });

  test('readers: particle:particle-1 parses; a particle: id the loop cannot route refuses', () => {
    expect(parseReader('particle:particle-1')).toEqual({ provider: 'particle', model: 'particle-1' });
    for (const bad of ['particle:gpt-6.1-sol', 'openai:particle-1', 'particle:particle-9']) expect(() => parseReader(bad)).toThrow(DecideError);
  });

  test('proxiedFetch sends Particle\'s documented base URLs to PARTICLE_BASE_URL and leaves others alone', async () => {
    const seen: string[] = [];
    const base = (async (u: string | URL | Request) => { seen.push(String(u)); return new Response('{}'); }) as typeof fetch;
    const f = proxiedFetch({ PARTICLE_BASE_URL: 'http://127.0.0.1:8787/slot-2/particle/v1/' }, base);
    await f('https://api.particle.ai/v1/chat/completions');
    await f('https://us.api.particle.ai/v1/chat/completions');
    await f('http://127.0.0.1:8787/slot-2/particle/v1/chat/completions');
    await proxiedFetch({}, base)('https://api.particle.ai/v1/chat/completions');
    expect(seen).toEqual(['http://127.0.0.1:8787/slot-2/particle/v1/chat/completions', 'http://127.0.0.1:8787/slot-2/particle/v1/chat/completions',
      'http://127.0.0.1:8787/slot-2/particle/v1/chat/completions', 'https://api.particle.ai/v1/chat/completions']);
  });

  test('a multi-turn question with one retry: every fake request leaves one receipt, keyed by the answer id, with its turn', async () => {
    const bodies: Array<Record<string, any>> = [];
    let n = 0;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      n++;
      if (n === 1) return new Response(JSON.stringify(chat(call('list_dir', { path: '.' }), 'tool_calls')));
      if (n === 2) return new Response('{"error":{"message":"Rate limit exceeded"}}', { status: 429, headers: { 'retry-after': '0' } });
      return new Response(JSON.stringify(chat(call('submit_answer', { answer: 'Rex' }), 'tool_calls')));
    }) as unknown as typeof fetch;
    const sys = new FileAgentSystem({ workDir: join(tmp, 'particle-retry'), fetchImpl });
    await ingest(sys);
    const a = await sys.answer(ns, { text: 'What is my dog called?', query_time: null }, { reader: 'particle:particle-1', replicate: 0, answer_id: 'a'.repeat(64) });
    expect(a).toMatchObject({ text: 'Rex', outcome: 'scored', stop_reason: 'submitted', turns: 2 });
    expect(bodies).toHaveLength(3);
    expect(bodies.every(b => b.model === 'particle-1' && b.reasoning_effort === 'medium' && b.max_completion_tokens === 16_000)).toBe(true);
    expect(bodies[0].tools.map((t: any) => t.function.name)).toEqual(['list_dir', 'grep', 'read_file', 'submit_answer']);
    const receipts = readFileSync(sys.receiptsPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(receipts).toHaveLength(bodies.length);
    expect(receipts.map(r => [r.attempt, r.turn, r.status])).toEqual([[0, 1, 'ok'], [1, 2, 'error'], [2, 2, 'ok']]);
    expect(receipts.every(r => r.lane === 'q1-file-agent' && r.question_id === 'a'.repeat(64) && r.model === 'particle:particle-1')).toBe(true);
    expect(receipts[0].request).toEqual({ effort_sent: 'medium', effort_effective: 'high', output_limit_field: 'max_completion_tokens', output_limit: 16_000, temperature_sent: null, seed_sent: null });
    expect(receipts[1]).toMatchObject({ response_model: null, usage: null, retry_after_ms: 0, response_meta: { weight_version: null, service_tier: null } });
    expect(receipts[2]).toMatchObject({ response_model: 'particle-ai/particle-1', usage: { input_total: 500, cache_read: 300, reasoning: 30 }, response_meta: { weight_version: 'default' } });
    expect(a.usage).toEqual({ input: 400, output: 80, cache_read: 600, cache_write: 0 });
    await sys.close();
  });

  test('a retried answer numbers its receipts on from the earlier attempt, also in a new process after stray and half-written lines', async () => {
    let n = 0;
    const fetchImpl = (async () => {
      n++;
      if (n === 1) return new Response('{"error":{"message":"bad request"}}', { status: 400 });
      return new Response(JSON.stringify(chat(call('submit_answer', { answer: 'Rex' }), 'tool_calls')));
    }) as unknown as typeof fetch;
    const workDir = join(tmp, 'particle-retried');
    const opts = { reader: 'particle:particle-1', replicate: 0, answer_id: 'b'.repeat(64) };
    const q = { text: 'What is my dog called?', query_time: null };
    const sys = new FileAgentSystem({ workDir, fetchImpl });
    await ingest(sys);
    expect((await sys.answer(ns, q, opts)).text).toBe('');
    expect((await sys.answer(ns, q, opts)).text).toBe('Rex');
    await sys.close();
    appendFileSync(join(workDir, 'receipts.ndjson'), `null\n7\n{"model":"particle:particle-1","question_id":"${'b'.repeat(64)}",`);
    const again = new FileAgentSystem({ workDir, fetchImpl });
    await ingest(again);
    expect((await again.answer(ns, q, opts)).text).toBe('Rex');
    await again.close();
    const lines = readFileSync(join(workDir, 'receipts.ndjson'), 'utf8').trim().split('\n');
    expect(lines).toHaveLength(6);
    expect(() => JSON.parse(lines[4])).toThrow();
    expect([lines[0], lines[1], lines[5]].map(l => JSON.parse(l)).map(r => [r.attempt, r.status])).toEqual([[0, 'error'], [1, 'ok'], [2, 'ok']]);
  });

  // Value: protects=a file-agent particle turn answered 2xx without a message is billed once and its usage counted (issue #280); fails_when=the loop retries the billed 2xx, or the answer lacks timed_out so the cell asks the question again; why_new=postJson ends the turn on a compat 2xx without a message; seam=none; no_claim=whether Particle bills an answer without a message
  test('a billed 2xx without a message is sent once, counts its usage and ends the answer as a timed-out reader_error (#280)', async () => {
    let n = 0;
    const fetchImpl = (async () => {
      n++;
      if (n === 1) return new Response(JSON.stringify({ ...chat(call('list_dir', { path: '.' }), 'tool_calls'), choices: [] }));
      return new Response('{"error":{"message":"Insufficient credits"}}', { status: 402 });
    }) as unknown as typeof fetch;
    const sys = new FileAgentSystem({ workDir: join(tmp, 'particle-billed-2xx'), fetchImpl });
    await ingest(sys);
    const a = await sys.answer(ns, { text: 'What is my dog called?', query_time: null }, { reader: 'particle:particle-1', replicate: 0 });
    expect(a).toMatchObject({ outcome: 'reader_error', stop_reason: 'provider_error', timed_out: true, turns: 1, provider_input_tokens: 500, usage: { input: 200, output: 40, cache_read: 300, cache_write: 0 } });
    expect(n).toBe(1);
    await sys.close();
  });

  // Value: protects=a file-agent question whose particle turn Particle may have billed is never run again (issue #253); fails_when=a timed-out, reset or 504 turn is retried by the loop, or the answer lacks timed_out so the cell asks the question again; why_new=the agent loop stops on a particle turn that may have been billed; seam=none; no_claim=Particle's billing of an aborted turn
  test('a particle turn that times out, resets after it went out or is answered 504 is sent once and ends the answer as a timed-out reader_error; a refused connection does not (#253)', async () => {
    const faults: Array<[string, () => Response]> = [
      ['timeout', () => { throw new DOMException('The operation timed out.', 'TimeoutError'); }],
      ['reset', () => { throw Object.assign(new TypeError('The socket connection was closed unexpectedly.'), { code: 'ECONNRESET' }); }],
      ['504', () => new Response('{"error":{"kind":"product_error","message":"metering proxy: upstream failed: The operation timed out."}}', { status: 504 })],
      ['refused', () => { throw Object.assign(new TypeError('Unable to connect. Is the computer able to access the url?'), { code: 'ECONNREFUSED' }); }],
    ];
    for (const [name, fault] of faults) {
      let n = 0;
      const fetchImpl = (async () => (++n === 1 ? new Response(JSON.stringify(chat(call('list_dir', { path: '.' }), 'tool_calls'))) : fault())) as unknown as typeof fetch;
      const sys = new FileAgentSystem({ workDir: join(tmp, `particle-billed-${name}`), fetchImpl });
      await ingest(sys);
      const a = await sys.answer(ns, { text: 'What is my dog called?', query_time: null }, { reader: 'particle:particle-1', replicate: 0 });
      expect([name, a.outcome, a.stop_reason, a.timed_out, a.turns, n]).toEqual([name, 'reader_error', 'provider_error', name === 'refused' ? undefined : true, 2, 2]);
      await sys.close();
    }
  });

  // Value: protects=a file-agent question whose particle turn failed after it may have gone out is never run again, whatever Bun names the failure (issue #288); fails_when=the loop's caller reads a malformed response, a bad chunk or a body that fails to decompress as a failure that never reached Particle, so the answer lacks timed_out and the cell asks the question again; why_new=compatMayHaveBilled reads every transport failure not proven to happen before sending as billed; seam=fetch stubs that throw the errors Bun 1.4.4 gives; no_claim=what Particle's edge sends when it fails
  test('a particle turn whose response is malformed, has a bad chunk or fails to decompress ends the answer as a timed-out reader_error; an unresolvable host or a rejected certificate does not (#288)', async () => {
    const bun = (code: string, message: string) => Object.assign(new TypeError(message), { code });
    const faults: Array<[string, Error, true | undefined]> = [
      ['Malformed_HTTP_Response', bun('Malformed_HTTP_Response', 'Malformed_HTTP_Response fetching "https://api.particle.ai/v1/chat/completions".'), true],
      ['InvalidHTTPResponse', bun('InvalidHTTPResponse', 'InvalidHTTPResponse fetching "https://api.particle.ai/v1/chat/completions".'), true],
      ['ZlibError', bun('ZlibError', 'ZlibError fetching "https://api.particle.ai/v1/chat/completions".'), true],
      ['ENOTFOUND', bun('ENOTFOUND', 'getaddrinfo ENOTFOUND api.particle.ai'), undefined],
      ['CERT_HAS_EXPIRED', bun('CERT_HAS_EXPIRED', 'certificate has expired'), undefined],
    ];
    for (const [name, fault, timedOut] of faults) {
      let n = 0;
      const fetchImpl = (async () => { if (++n === 1) return new Response(JSON.stringify(chat(call('list_dir', { path: '.' }), 'tool_calls'))); throw fault; }) as unknown as typeof fetch;
      const sys = new FileAgentSystem({ workDir: join(tmp, `particle-288-${name}`), fetchImpl });
      await ingest(sys);
      const a = await sys.answer(ns, { text: 'What is my dog called?', query_time: null }, { reader: 'particle:particle-1', replicate: 0 });
      expect([name, a.outcome, a.stop_reason, a.timed_out, a.turns, n]).toEqual([name, 'reader_error', 'provider_error', timedOut, 2, 2]);
      await sys.close();
    }
  });

  // Value: protects=a slow particle turn waits the proxies' deadline instead of Bun's 300-second fetch timeout (issue #253); fails_when=the agent loop sends a particle turn without timeout: false and a deadline, so Bun abandons it at 300 s while it is still generating and billed; why_new=postJson gives compat turns compatDeadlineMs; seam=none; no_claim=a real 900 s wait
  test('each particle turn is sent with Bun\'s fetch timeout off and the upstream deadline, or on a loopback proxy slot the proxied deadline (#253)', async () => {
    const { PROXIED_DEADLINE_MS } = await import('../../eval/runner/metering-proxy.ts');
    const timeout = AbortSignal.timeout;
    const deadlines: number[] = [];
    const sent: Array<[string, unknown]> = [];
    let n = 0;
    const fetchImpl = (async (url: string, init: RequestInit & { timeout?: unknown }) => {
      sent.push([String(url), init.timeout]);
      return new Response(JSON.stringify(chat(++n % 2 ? call('list_dir', { path: '.' }) : call('submit_answer', { answer: 'Rex' }), 'tool_calls')));
    }) as unknown as typeof fetch;
    AbortSignal.timeout = (ms: number) => { deadlines.push(ms); return timeout.call(AbortSignal, ms); };
    try {
      for (const base of [undefined, 'http://127.0.0.1:8787/agent/particle/v1']) {
        if (base) process.env.PARTICLE_BASE_URL = base; else delete process.env.PARTICLE_BASE_URL;
        const sys = new FileAgentSystem({ workDir: join(tmp, `particle-deadline-${base ? 'proxy' : 'direct'}`), fetchImpl });
        await ingest(sys);
        expect((await sys.answer(ns, { text: 'What is my dog called?', query_time: null }, { reader: 'particle:particle-1', replicate: 0 })).text).toBe('Rex');
        await sys.close();
      }
    } finally { AbortSignal.timeout = timeout; }
    expect(sent).toEqual([...Array(2).fill(['https://api.particle.ai/v1/chat/completions', false]), ...Array(2).fill(['http://127.0.0.1:8787/agent/particle/v1/chat/completions', false])]);
    expect(deadlines).toEqual([UPSTREAM_DEADLINE_MS, UPSTREAM_DEADLINE_MS, PROXIED_DEADLINE_MS, PROXIED_DEADLINE_MS]);
  });

  test('an empty Particle balance ends the question as budget_not_run, after the failing attempt\'s receipt', async () => {
    let n = 0;
    const fetchImpl = (async () => {
      n++;
      if (n === 1) return new Response(JSON.stringify(chat(call('list_dir', { path: '.' }), 'tool_calls')));
      return new Response('{"error":{"message":"Insufficient credits"}}', { status: 402 });
    }) as unknown as typeof fetch;
    const sys = new FileAgentSystem({ workDir: join(tmp, 'particle-402'), fetchImpl });
    await ingest(sys);
    const a = await sys.answer(ns, { text: 'What is my dog called?', query_time: null }, { reader: 'particle:particle-1', replicate: 0 });
    expect(a).toMatchObject({ text: '', outcome: 'budget_not_run', stop_reason: 'budget', turns: 2, provider_input_tokens: 500 });
    expect(a.error).toStartWith('budget: Particle credit exhausted');
    expect(a.usage).toEqual({ input: 200, output: 40, cache_read: 300, cache_write: 0 });
    expect(a.usd).toBeCloseTo((200 * 0.25 + 300 * 0.03 + 40 * 1.0) / 1e6, 12);
    expect(n).toBe(2);
    const receipts = readFileSync(sys.receiptsPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(receipts.map(r => [r.status, r.question_id])).toEqual([['ok', ns], ['error', ns]]);
    expect(receipts[1].error).toStartWith('402:');
    await sys.close();
  });
});

describe('gemini-4-neon reader and file agent (keyless local mock server)', () => {
  const corpus = loadFixture();
  const conv = corpus.conversations[0];
  const q = corpus.questions.find(x => x.conversation === conv.id)!;
  const prompt = readerPrompt(q, conv.sessions, '2026-04-01');

  test('gemini:gemini-4-neon is in FRONTIER_READERS with window, price, parseReader, and proxiedFetch support while judge-only Gemini is refused and explicit gpt-6.2-sol support stays intact', () => {
    expect(FRONTIER_READERS).toEqual(['anthropic:claude-opus-5-5', 'gemini:gemini-4-neon']);
    expect(READER_WINDOWS['openai:gpt-6.2-sol']).toBeDefined();
    expect(CHAT_PRICE_OVERRIDES['openai:gpt-6.2-sol']).toBeDefined();
    expect(READER_WINDOWS['gemini:gemini-4-neon']).toMatchObject({ context_window: 1_048_576, max_input_tokens: 1_048_576, max_output_tokens: 65_536 });
    expect(CHAT_PRICE_OVERRIDES['gemini:gemini-4-neon']).toMatchObject({ input: 3, output: 15, cache_read: 0.15, max_output: 65_536 });
    expect(parseReader('gemini:gemini-4-neon')).toEqual({ provider: 'gemini', model: 'gemini-4-neon' });
    expect(() => parseReader('gemini:gemini-4-argon')).toThrow(DecideError);
    expect(() => parseReader('gemini:gemini-3.8-flash')).toThrow(DecideError);
    const seen: string[] = [];
    const f = proxiedFetch({ GEMINI_OPENAI_BASE_URL: 'http://127.0.0.1:8787/slot/gemini/v1beta/openai/' }, (async (u: string | URL | Request) => { seen.push(String(u)); return new Response('{}'); }) as typeof fetch);
    void f('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
    expect(seen).toEqual(['http://127.0.0.1:8787/slot/gemini/v1beta/openai/chat/completions']);
  });

  test('answerFullContext completes a gemini:gemini-4-neon reading turn against a local keyless mock server with medium effort, 16,000 floor, and no prompt_cache_key', async () => {
    const savedKey = process.env.GEMINI_API_KEY;
    const savedBase = process.env.GEMINI_OPENAI_BASE_URL;
    const seen: Array<{ path: string; auth: string | null; body: Record<string, any> }> = [];
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const body = await req.json() as Record<string, any>;
        seen.push({ path: new URL(req.url).pathname, auth: req.headers.get('authorization'), body });
        return Response.json({
          id: 'gem-fc-1',
          model: 'gemini-4-neon',
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Rex' } }],
          usage: { prompt_tokens: 500, completion_tokens: 20, total_tokens: 560, prompt_tokens_details: { cached_tokens: 100 } },
        });
      },
    });
    try {
      process.env.GEMINI_API_KEY = 'dummy-gemini-key';
      process.env.GEMINI_OPENAI_BASE_URL = `http://127.0.0.1:${server.port}/v1beta/openai`;
      const ans = await answerFullContext({ reader: 'gemini:gemini-4-neon', prompt, conversation: conv.id });
      expect(ans).toMatchObject({ text: 'Rex', outcome: 'scored', finish: 'stop', truncated: false });
      expect(ans.fit).toMatchObject({ fits: true, output_tokens: 16_000, context_window: 1_048_576, max_input_tokens: 1_048_576 });
      expect(seen).toHaveLength(1);
      expect(seen[0]!.path).toBe('/v1beta/openai/chat/completions');
      expect(seen[0]!.auth).toBe('Bearer dummy-gemini-key');
      expect(seen[0]!.body).toMatchObject({ model: 'gemini-4-neon', reasoning_effort: 'medium', max_completion_tokens: 16_000 });
      expect(seen[0]!.body.prompt_cache_key).toBeUndefined();
    } finally {
      server.stop(true);
      if (savedKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = savedKey;
      if (savedBase === undefined) delete process.env.GEMINI_OPENAI_BASE_URL; else process.env.GEMINI_OPENAI_BASE_URL = savedBase;
    }
  });
});
