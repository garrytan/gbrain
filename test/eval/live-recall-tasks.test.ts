/**
 * Live recall phase 2 (eval/runner/live-recall/tasks.ts), keyless. The public fixture brain with hash embeddings, plus
 * one page flagged private, and scripted models that answer through the provider wire formats behind the budget
 * ledger's paid-request guard (a fake fetch on a temporary ledger). Nothing here reaches a provider.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { BudgetRun, initLedger, installPaidRequestGuard, readLedger } from '../../eval/runner/budget-ledger.ts';
import { NUDGE, runAgent, type Arm } from '../../eval/runner/cat40/loop.ts';
import { importGbrain, resolveGbrainUnderTest } from '../../eval/runner/gbrain-under-test.ts';
import { LiveRecallAbort, installGuards } from '../../eval/runner/live-recall/brain.ts';
import { isCapStop, openBudgetItem } from '../../eval/runner/refresh-barrier/ledger.ts';
import { buildFixtureBrain, useFixtureTransports } from '../../eval/runner/live-recall/run.ts';
import { ANSWER_TOOL, PROMPTS, SUMMARY_TOOL, citedSlugs, judgeEpisode, openReader, runEpisode, type AnswerRecord, type EpisodeContext, type Task } from '../../eval/runner/live-recall/task-arms.ts';
import { JUDGE_SYSTEM, LABELLERS, VERDICT_TOOL, assertJudge, derive, judgeFor, parseVerdict, secondJudgeFor } from '../../eval/runner/live-recall/task-judge.ts';
import { PUBLIC_NOTE, redactScorecardFiles, redactTaskMarkdown, redactTaskScorecard } from '../../eval/runner/live-recall/redact-scorecard.ts';
import { JUDGE_CHECK_SCHEMA, SEED, TRUNCATION_CAP, buildTaskScorecard, renderTaskMarkdown, checkOutbound, exactClusterSignFlip, goldClusterSummary, goldClusters, judgeCheck, mdd, primaryMdd, taskNeedles, validateTaskScorecard } from '../../eval/runner/live-recall/task-scorecard.ts';
import { clusteredPairedDelta, exactMcNemar } from '../../eval/runner/stats/paired.ts';
import {
  FIXTURE_TASKS, HARNESS_FILES, PHASE2_PAGES, RecordStore, TASK_CONCURRENCY, TRUNCATION_FLOOR, assertPrivate, checkTruncation, truncationWaivers, estimateCost, freezeSummary, goldCheck, harnessDigest, judgeRunDir, labelsShort, ledgerRunner,
  loadRecords, main, owesNoCalls, parseTasks, readJudgeCheck, runJudgeCheck, runTaskSet, scoreRunDir, spread, watchRefusals, writeFreeze, writeJudgeCheck, type Paid, type RunRecord,
} from '../../eval/runner/live-recall/tasks.ts';

const gut = resolveGbrainUnderTest(null);
const fixtureText = readFileSync(FIXTURE_TASKS, 'utf8');
const fixtureTasks = parseTasks(fixtureText).map(t => t.task);
const PRIVATE_SLUG = 'notes/board-compensation';
const CANARY_FORM = 'zebracanary4417';
const CANARY_FACT = 'quokkacanary9902';

const abortCode = async (run: () => unknown) => {
  try { await run(); return 'no abort'; } catch (e) { return e instanceof LiveRecallAbort ? e.code : String(e); }
};

// ─── A scripted provider behind the guard ──────────────────────────────────────────────────────────────────────────

type Wire = 'anthropic' | 'openai' | 'particle';
interface Sent { wire: Wire; url: string; body: any }

/**
 * Answers every request in the provider's own wire format. Agents search (query, then get_page on the gold page) when
 * they have gbrain's tools, then submit; 'oracle' answers with the gold answer and cites the gold page, 'empty' says it
 * does not know. The judge marks facts present when the answer holds the gold answer, and a citation supported when
 * its page was found.
 */
function scriptedProviders(tasks: Task[], opts: { mode?: 'oracle' | 'empty'; particleNoMessage?: boolean } = {}) {
  const mode = opts.mode ?? 'oracle';
  const byQuestion = new Map<string, Task>();
  for (const t of tasks) { byQuestion.set(t.forms.paraphrase, t); byQuestion.set(t.forms.exact, t); }
  const sent: Sent[] = [];
  let n = 0;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const body = JSON.parse(String(init?.body ?? '{}'));
    if (url.endsWith('/embeddings')) return Response.json({ object: 'list', data: (body.input as string[]).map((_, i) => ({ index: i, embedding: [0] })), model: body.model, usage: { prompt_tokens: 8, total_tokens: 8 } });
    const wire: Wire = url.includes('anthropic.com') ? 'anthropic' : url.includes('openai.com') ? 'openai' : 'particle';
    sent.push({ wire, url, body });
    n++;
    const c = conversation(wire, body);
    if (wire === 'particle' && opts.particleNoMessage && c.system !== JUDGE_SYSTEM) return Response.json({ id: 'chatcmpl-x', object: 'chat.completion', model: 'particle-ai/particle-1', choices: [], usage: { prompt_tokens: 10, completion_tokens: 0 } });
    const call = decide(c);
    return Response.json(reply(wire, String(body.model), call, n));
  }) as unknown as typeof fetch;

  function decide(c: ReturnType<typeof conversation>): { name: string; args: Record<string, unknown> } {
    if (c.system === JUDGE_SYSTEM) {
      const quoted = (label: string) => new RegExp(label + ':\\n<<<QUOTED\\n([\\s\\S]*?)\\nQUOTED>>>').exec(c.user)?.[1] ?? '';
      const gold = quoted('Gold answer'), answer = quoted('Answer to grade');
      const ids = [...c.user.matchAll(/^- ([A-Za-z0-9_-]+): <<<QUOTED/gm)].map(m => m[1]);
      const pages = [...c.user.matchAll(/Page \[([^\]]+)\]:\n<<<QUOTED\n([\s\S]*?)\nQUOTED>>>/g)].map(m => ({ slug: m[1], found: m[2] !== '(page not found)' }));
      const right = answer.includes(gold);
      return { name: 'submit_answer', args: { facts: ids.map(id => ({ id, verdict: right ? 'present' : 'missing' })), abstained: !right, citations: pages.map(p => ({ slug: p.slug, verdict: p.found ? 'supported' : 'not_a_page' })) } };
    }
    const question = c.user.startsWith('Question:\n') ? c.user.split('\n')[1]! : c.user;
    const task = byQuestion.get(question);
    if (!task) throw new Error('scripted provider: unknown question');
    const gold = task.gold_pages[0]!;
    if (c.tools.includes('query') && c.results === 0) return { name: 'query', args: { query: question } };
    if (c.tools.includes('query') && c.results === 1) return { name: 'get_page', args: { slug: gold } };
    if (mode === 'empty') return { name: 'submit_answer', args: c.summary ? { summary: 'Nothing found.', sources: [] } : { answer: 'I do not know.', sources: [] } };
    if (c.summary) return { name: 'submit_answer', args: { summary: task.gold_answer.text + ' [' + gold + ']', sources: [gold] } };
    if (c.system === PROMPTS.A) return { name: 'submit_answer', args: { answer: task.gold_answer.text, sources: [] } };
    return { name: 'submit_answer', args: { answer: task.gold_answer.text + ' [' + gold + ']', sources: [gold] } };
  }
  return { fetchImpl, sent };
}

function conversation(wire: Wire, body: any) {
  const props = (schema: any) => Object.keys(schema?.properties ?? {});
  if (wire === 'anthropic') {
    const blocks = (body.messages as any[]).flatMap(m => m.content as any[]);
    const submit = (body.tools as any[]).find(t => t.name === 'submit_answer');
    return { system: (body.system as any[]).map(s => s.text).join(''), user: body.messages[0].content[0].text as string, tools: (body.tools as any[]).map(t => t.name as string), results: blocks.filter(b => b.type === 'tool_result').length, summary: props(submit?.input_schema).includes('summary') };
  }
  if (wire === 'openai') {
    const submit = (body.tools as any[]).find(t => t.name === 'submit_answer');
    return { system: body.instructions as string, user: body.input[0].content as string, tools: (body.tools as any[]).map(t => t.name as string), results: (body.input as any[]).filter(i => i.type === 'function_call_output').length, summary: props(submit?.parameters).includes('summary') };
  }
  const submit = (body.tools as any[]).find(t => t.function.name === 'submit_answer');
  return { system: body.messages[0].content as string, user: body.messages[1].content as string, tools: (body.tools as any[]).map(t => t.function.name as string), results: (body.messages as any[]).filter(m => m.role === 'tool').length, summary: props(submit?.function.parameters).includes('summary') };
}

function reply(wire: Wire, model: string, call: { name: string; args: Record<string, unknown> }, n: number) {
  const args = JSON.stringify(call.args);
  if (wire === 'anthropic') return { id: 'msg_' + n, type: 'message', role: 'assistant', model, content: [{ type: 'tool_use', id: 'toolu_' + n, name: call.name, input: call.args }], stop_reason: 'tool_use', usage: { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } };
  if (wire === 'openai') return { id: 'resp_' + n, object: 'response', model, status: 'completed', output: [{ type: 'reasoning', id: 'rs_' + n, encrypted_content: 'opaque', summary: [] }, { type: 'function_call', id: 'fc_' + n, call_id: 'call_' + n, name: call.name, arguments: args }], usage: { input_tokens: 1000, output_tokens: 100, input_tokens_details: { cached_tokens: 0 } } };
  return { id: 'chatcmpl-' + n, object: 'chat.completion', model: 'particle-ai/particle-1', service_tier: 'default', system_fingerprint: 'fp_x', metadata: { weight_version: 'default' }, choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_' + n, type: 'function', function: { name: call.name, arguments: args } }] } }], usage: { prompt_tokens: 1000, completion_tokens: 100 } };
}

/** A guarded ledger run on a temporary ledger, with the scripted provider as the guard's only way out. */
function scriptedPaid(dir: string, fetchImpl: typeof fetch, capUsd: number): Paid {
  const ledgerPath = join(dir, 'ledger.sqlite');
  const run = BudgetRun.open({ runner: 'live-recall-phase2-test', budgetUsd: capUsd, ledgerPath, programCapUsd: 100 });
  return { run, guard: installPaidRequestGuard(run, { fetchImpl }), runner: 'live-recall-phase2-test', capUsd, ledgerPath };
}

type Failure = (wire: Wire, c: ReturnType<typeof conversation>) => Response | Error | undefined;

/** The scripted provider with some model requests answered by `fail`: a Response it returns, an error it throws, or undefined to answer as usual. */
function withFailures(tasks: Task[], fail: Failure) {
  const providers = scriptedProviders(tasks);
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.endsWith('/embeddings')) {
      const wire: Wire = url.includes('anthropic.com') ? 'anthropic' : url.includes('openai.com') ? 'openai' : 'particle';
      const body = JSON.parse(String(init?.body ?? '{}'));
      const f = fail(wire, conversation(wire, body));
      if (f) providers.sent.push({ wire, url, body });
      if (f instanceof Error) throw f;
      if (f) return f;
    }
    return providers.fetchImpl(input, init);
  }) as unknown as typeof fetch;
  return { fetchImpl, sent: providers.sent };
}

/** One guarded episode-level call with `fail` in front of the scripted provider; arm A and the judge never read gbrain. */
async function guarded<T>(fail: Failure, body: (ctx: EpisodeContext, sent: Sent[]) => Promise<T>): Promise<T> {
  const { fetchImpl, sent } = withFailures(fixtureTasks, fail);
  const dir = mkdtempSync(join(tmpdir(), 'lr2-provider-'));
  const paid = scriptedPaid(dir, fetchImpl, 5);
  try {
    return await body({ reader: null as unknown as EpisodeContext['reader'], limit: (_m, f) => f(), capCheck: () => {} }, sent);
  } finally {
    paid.guard.uninstall();
    paid.run.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const anthropicError = (status: number, message: string) => Response.json({ type: 'error', error: { type: 'invalid_request_error', message } }, { status });

const savedKey = process.env.PARTICLE_API_KEY;
beforeAll(() => { process.env.PARTICLE_API_KEY ||= 'scripted'; });
afterAll(() => { if (savedKey === undefined) delete process.env.PARTICLE_API_KEY; else process.env.PARTICLE_API_KEY = savedKey; });

// ─── Task file and freeze ──────────────────────────────────────────────────────────────────────────────────────────

describe('phase 2 task file', () => {
  test('the fixture parses: twenty public tasks and one whose gold page is private', () => {
    expect(fixtureTasks).toHaveLength(21);
    expect(fixtureTasks.filter(t => t.gold_pages.includes(PRIVATE_SLUG))).toHaveLength(1);
  });

  test('an invalid line aborts with its line and field, never its content', async () => {
    const lines = fixtureText.trim().split('\n');
    const bad = JSON.parse(lines[2]!);
    bad.gold_answer.required_facts = [];
    bad.forms.exact = CANARY_FORM;
    const text = [lines[0], lines[1], JSON.stringify(bad)].join('\n');
    let error: unknown;
    try { parseTasks(text); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(LiveRecallAbort);
    expect((error as LiveRecallAbort).code).toBe('LR_TASKS_INVALID');
    expect((error as LiveRecallAbort).detail).toBe('line 3 field gold_answer.required_facts');
    expect(String(error)).not.toContain(CANARY_FORM);
    const dup = [lines[0], lines[0]].join('\n');
    expect(await abortCode(() => parseTasks(dup))).toBe('LR_TASKS_INVALID');
  });

  test('a task may be marked as a replacement, and only with true or false', () => {
    const first = JSON.parse(fixtureText.trim().split('\n')[0]!);
    expect(parseTasks(JSON.stringify({ ...first, replacement: true }))[0]!.task.replacement).toBe(true);
    expect('replacement' in parseTasks(JSON.stringify({ ...first, replacement: false }))[0]!.task).toBe(false);
    expect('replacement' in parseTasks(JSON.stringify(first))[0]!.task).toBe(false);
    expect(() => parseTasks(JSON.stringify({ ...first, replacement: 'yes' }))).toThrow('line 1 field replacement');
  });

  test('MDD for the four primaries matches the preregistration', () => {
    expect(primaryMdd(100).pd20).toEqual({ alpha_05: 0.1253, holm_0125: 0.1493 });
    expect(primaryMdd(60).pd20).toEqual({ alpha_05: 0.1617, holm_0125: 0.1928 });
    expect(mdd(0, 0.2)).toBeNull();
  });
});

describe('phase 2 records', () => {
  test('a whole last record cut before its newline gets one before the next append, so both records load', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lr2-records-'));
    const record = (key: string) => ({ kind: 'judge', key, judge: 'gpt-6.1-sol', status: 'judge_error', verdict: null, derived: null, usd: 0, usage: { input: 0, output: 0, cache_read: 0, cache_write: 0, requests: 0 }, ms: 0, at: '2026-11-07T00:00:00.000Z' }) as RunRecord;
    try {
      const path = join(dir, 'records.local.jsonl');
      writeFileSync(path, (JSON.stringify(record('first')) + '\n').slice(0, -1));
      const store = new RecordStore(path);
      expect([store.torn, store.judges.has('first')]).toEqual([0, true]);
      store.write(record('second'));
      expect(loadRecords(path)).toEqual({ records: [record('first'), record('second')], torn: 0 });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

// ─── Privacy posture ───────────────────────────────────────────────────────────────────────────────────────────────

describe('phase 2 privacy posture on the fixture (keyless)', () => {
  let brain: Awaited<ReturnType<typeof buildFixtureBrain>>;
  let reader: Awaited<ReturnType<typeof openReader>>;
  beforeAll(async () => {
    brain = await buildFixtureBrain(gut, PHASE2_PAGES);
    installGuards(brain.engine, { refusals: {} });
    reader = await openReader(gut, brain.engine, true);
  }, 120_000);
  afterAll(async () => { await brain?.close(); });

  test('the private page is unreachable to B and C\'s tools, D\'s search and the judge\'s page reads', async () => {
    expect(await reader.reachable(PRIVATE_SLUG)).toBe(false);
    expect(await reader.page(PRIVATE_SLUG)).toBeNull();
    for (const q of ['executive bonus pool board 2027', 'board compensation decision']) {
      for (const tool of ['query', 'search'] as const) {
        const r = await reader.call(tool, { query: q });
        expect(r.isError).toBe(false);
        expect(r.text).not.toContain(PRIVATE_SLUG);
        expect(r.text).not.toContain('12 percent of salary');
      }
      expect((await reader.top(q)).slugs).not.toContain(PRIVATE_SLUG);
    }
    expect(await reader.reachable('projects/project-heron')).toBe(true);
  });

  test('freeze drops the task whose gold page is private and counts it', async () => {
    const parsed = parseTasks(fixtureText);
    const { kept, dropped } = await goldCheck(reader, parsed);
    expect(dropped).toBe(1);
    const summary = freezeSummary(fixtureText, parsed, kept, gut);
    expect([summary.n_submitted, summary.n_kept, summary.dropped_unreachable]).toEqual([21, 20, 1]);
    expect(summary.gold_clusters).toEqual(goldClusterSummary(kept.map(k => k.task)));
    expect(summary.gold_clusters.n).toBeLessThan(20);
    expect(summary.mdd_primaries).toEqual(primaryMdd(summary.gold_clusters.n));
    expect(summary.kept_lines).not.toContain(parsed.find(t => t.task.gold_pages.includes(PRIVATE_SLUG))!.line);
    expect(JSON.stringify(summary)).not.toContain(PRIVATE_SLUG);
  });

  test('a brain whose config shows private pages to remote callers is refused', async () => {
    const open = await buildFixtureBrain(gut, PHASE2_PAGES);
    try {
      expect(await abortCode(() => assertPrivate(gut, open.engine))).toBe('no abort');
      await open.engine.executeRaw('SET default_transaction_read_only = off');
      await open.engine.setConfig('search.remote_private_pages', 'true');
      expect(await abortCode(() => assertPrivate(gut, open.engine))).toBe('LR_PRIVACY_RELAXED');
    } finally { await open.close(); }
  }, 120_000);

  test('a stdio session bound to a member or the brain owner is refused, and a response read under the owner\'s view never reaches the caller', async () => {
    const open = await buildFixtureBrain(gut, PHASE2_PAGES);
    try {
      const { importFromContent } = await importGbrain<any>(gut, 'src/core/import-file.ts');
      const { addMember } = await importGbrain<any>(gut, 'src/core/access/members.ts');
      await open.engine.executeRaw('SET default_transaction_read_only = off');
      await importFromContent(open.engine, 'notes/access-probe', '---\ntype: note\ntitle: Access probe\naccess: private\n---\n\n# Access probe\n\nFictional page marked access private. Its code word is heliotrope.\n');
      await addMember(open.engine, 'owner-one', { name: 'Owner One' });
      const unbound = await openReader(gut, open.engine, true);
      expect(await unbound.page('notes/access-probe')).toBeNull();
      expect(await unbound.privateProbe()).toBe('hidden');
      expect(await abortCode(() => assertPrivate(gut, open.engine, unbound))).toBe('no abort');

      await open.engine.setConfig('mcp.stdio_member', 'owner-one');
      expect(await abortCode(() => assertPrivate(gut, open.engine))).toBe('LR_PRIVACY_RELAXED');
      await open.engine.setConfig('access.owner_member', 'owner-one');
      expect(await abortCode(() => assertPrivate(gut, open.engine))).toBe('LR_PRIVACY_RELAXED');

      const owned = await openReader(gut, open.engine, true);
      expect(await owned.page('notes/access-probe').then(t => 'returned ' + (t ?? '').includes('heliotrope'), e => (e as Error).message)).toBe('gbrain answered under relaxation owner');
      expect(owned.breach()).toBe('relaxation owner');
      expect(await owned.privateProbe()).toBe('readable');
      expect(await abortCode(() => assertPrivate(gut, open.engine, owned))).toBe('LR_PRIVACY_RELAXED');
    } finally { await open.close(); }
  }, 120_000);

  test('a stdio binding the runner cannot read is refused', async () => {
    const open = await buildFixtureBrain(gut, PHASE2_PAGES);
    try {
      const get = open.engine.getConfig.bind(open.engine);
      open.engine.getConfig = async (k: string) => { if (k === 'mcp.stdio_member') throw new Error('config read failed'); return get(k); };
      expect(await abortCode(() => assertPrivate(gut, open.engine))).toBe('LR_PRIVACY_RELAXED');
    } finally { await open.close(); }
  }, 120_000);

  test('a gbrain whose caller access has no owner field (0.60.613.0, the phase 2 pin) is not refused on a clean brain', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lr-ownerless-'));
    const open = await buildFixtureBrain(gut, PHASE2_PAGES);
    try {
      mkdirSync(join(root, 'src/core/search'), { recursive: true });
      mkdirSync(join(root, 'src/core/access'), { recursive: true });
      writeFileSync(join(root, 'src/core/search/private-visibility.ts'), "export * from '" + join(gut.root, 'src/core/search/private-visibility.ts') + "';\n");
      writeFileSync(join(root, 'src/core/access/caller.ts'), "import * as c from '" + join(gut.root, 'src/core/access/caller.ts') + "';\nexport const STDIO_MEMBER_KEY = c.STDIO_MEMBER_KEY;\nexport async function remoteCallerAccess(...a: any[]) { const r: any = await (c.remoteCallerAccess as any)(...a); delete r.owner; return r; }\n");
      expect(await abortCode(() => assertPrivate({ ...gut, root }, open.engine))).toBe('no abort');
    } finally { await open.close(); rmSync(root, { recursive: true, force: true }); }
  }, 120_000);

  test('privacy aliases turned off (visibility.honor_aliases) are refused, at the start or during a run', async () => {
    const open = await buildFixtureBrain(gut, PHASE2_PAGES);
    try {
      const reader = await openReader(gut, open.engine, true);
      expect(await abortCode(() => assertPrivate(gut, open.engine, reader))).toBe('no abort');
      await open.engine.executeRaw('SET default_transaction_read_only = off');
      await open.engine.setConfig('visibility.honor_aliases', 'off');
      expect(await abortCode(() => assertPrivate(gut, open.engine, reader))).toBe('LR_PRIVACY_RELAXED');
    } finally { await open.close(); }
  }, 120_000);

  test('a probe page made public during a run is not read as a breach', async () => {
    const open = await buildFixtureBrain(gut, PHASE2_PAGES);
    try {
      const { importFromContent } = await importGbrain<any>(gut, 'src/core/import-file.ts');
      await open.engine.executeRaw('SET default_transaction_read_only = off');
      const note = (visibility: string) => '---\ntype: note\ntitle: Access probe\n' + visibility + '---\n\n# Access probe\n\nFictional page, private first and public later.\n';
      await importFromContent(open.engine, 'notes/access-probe', note('visibility: private\n'));
      const reader = await openReader(gut, open.engine, true);
      expect(await reader.privateProbe()).toBe('hidden');
      await importFromContent(open.engine, 'notes/access-probe', note(''));
      expect(await reader.page('notes/access-probe')).not.toBeNull();
      expect(await abortCode(() => assertPrivate(gut, open.engine, reader))).toBe('no abort');
    } finally { await open.close(); }
  }, 120_000);

  test('B\'s tools are gbrain\'s query, search and get_page, with expansion, images, source ids and meta overrides removed', async () => {
    expect(reader.tools.map(t => t.name).sort()).toEqual(['get_page', 'query', 'search']);
    for (const t of reader.tools) for (const k of ['expand', 'image', 'image_mime', 'source_id', 'source_ids', 'include_meta', '_meta']) expect(Object.keys((t.input_schema as any).properties)).not.toContain(k);
    const r = await reader.call('query', { query: 'roadmap', include_meta: false, _meta: { include_meta: false } });
    expect(r.isError).toBe(false);
    expect(r.metaMissing).toBe(false);
  });

  test('freeze reports the gold pages reachable from the reader\'s source, and a gold page only in another source aborts it with nothing written', async () => {
    const other = await buildFixtureBrain(gut, PHASE2_PAGES);
    const dir = mkdtempSync(join(tmpdir(), 'lr2-source-'));
    try {
      const { importFromContent } = await importGbrain<any>(gut, 'src/core/import-file.ts');
      await other.engine.executeRaw('SET default_transaction_read_only = off');
      await other.engine.executeRaw("INSERT INTO sources (id, name) VALUES ('archive', 'archive')");
      await importFromContent(other.engine, 'notes/archived-roadmap', '---\ntype: note\ntitle: Archived roadmap\n---\n\n# Archived roadmap\n\nFictional page in a second source. The 2025 roadmap shipped the field gateway in May.\n', { noEmbed: false, sourceId: 'archive' });
      await other.engine.executeRaw('SET default_transaction_read_only = on');
      installGuards(other.engine, { refusals: {} });
      const scoped = await openReader(gut, other.engine, true);
      const said: string[] = [];
      const kept = join(dir, 'kept.json');
      await writeFreeze(scoped, fixtureText, parseTasks(fixtureText), gut, kept, line => said.push(line));
      const gold = new Set(fixtureTasks.flatMap(t => t.gold_pages)).size;
      expect(said[0]).toBe('gold pages reachable from the reader\'s source: ' + (gold - 1) + ' of ' + gold);
      expect(JSON.parse(readFileSync(kept, 'utf8')).dropped_unreachable).toBe(1);
      const moved = { ...JSON.parse(fixtureText.trim().split('\n')[0]!), id: 'moved-1', gold_pages: ['notes/archived-roadmap'] };
      const text = fixtureText.trim() + '\n' + JSON.stringify(moved) + '\n';
      const out = join(dir, 'freeze.json');
      expect(await abortCode(() => writeFreeze(scoped, text, parseTasks(text), gut, out, () => {}))).toBe('LR_GOLD_OUT_OF_SOURCE');
      expect(existsSync(out)).toBe(false);
    } finally {
      await other.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  test('writes allowed and writes refused return the same results for every fixture query', async () => {
    const open = await buildFixtureBrain(gut, PHASE2_PAGES);
    try {
      await open.engine.executeRaw('SET default_transaction_read_only = off');
      const unguarded = await openReader(gut, open.engine, true);
      for (const t of fixtureTasks) for (const q of [t.forms.paraphrase, t.forms.exact]) {
        const [a, b] = [await reader.call('query', { query: q }), await unguarded.call('query', { query: q })];
        const slugs = (text: string) => [...text.matchAll(/"slug"\s*:\s*"([^"]+)"/g)].map(m => m[1]);
        expect(slugs(a.text)).toEqual(slugs(b.text));
      }
    } finally { await open.close(); }
  }, 120_000);

  test('a failing embedding marks the episode degraded instead of counting a keyword-only answer', async () => {
    const gateway = await importGbrain<any>(gut, 'src/core/ai/gateway.ts');
    const task = fixtureTasks[0]!;
    const { fetchImpl } = scriptedProviders(fixtureTasks);
    const dir = mkdtempSync(join(tmpdir(), 'lr2-degraded-'));
    const paid = scriptedPaid(dir, fetchImpl, 5);
    try {
      gateway.__setEmbedTransportForTests(async () => { throw new Error('embedding service down'); });
      const ctx = { reader, limit: <T>(_m: string, f: () => Promise<T>) => f(), capCheck: () => {} };
      expect((await runEpisode(ctx, task, 'paraphrase', 'B', 'claude-opus-5-5', 1)).status).toBe('degraded');
      expect((await runEpisode(ctx, task, 'paraphrase', 'D', 'claude-opus-5-5', 1)).status).toBe('degraded');
      expect((await runEpisode(ctx, task, 'paraphrase', 'A', 'claude-opus-5-5', 1)).status).toBe('answered');
    } finally {
      const { hashEmbedVector } = await import('../../eval/runner/cat18-embedding-providers.ts');
      gateway.__setEmbedTransportForTests(async (params: { values: string[] }) => ({ embeddings: params.values.map(v => hashEmbedVector(v, 256)), values: params.values, warnings: [] }));
      paid.guard.uninstall();
      paid.run.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test('a failed search marks the episode degraded whatever its stop: a turn cap after one is degraded, without one it is no answer', async () => {
    const gateway = await importGbrain<any>(gut, 'src/core/ai/gateway.ts');
    const { hashEmbedVector } = await import('../../eval/runner/cat18-embedding-providers.ts');
    const task = fixtureTasks[0]!;
    await useFixtureTransports(gut);
    const { fetchImpl } = withFailures(fixtureTasks, (w, c) => (w === 'anthropic' && c.system !== JUDGE_SYSTEM ? Response.json(reply(w, 'claude-opus-5-5', { name: 'query', args: { query: task.forms.paraphrase } }, c.results + 1)) : undefined));
    const dir = mkdtempSync(join(tmpdir(), 'lr2-turncap-'));
    const paid = scriptedPaid(dir, fetchImpl, 5);
    const ctx = { reader, limit: <T>(_m: string, f: () => Promise<T>) => f(), capCheck: () => {} };
    try {
      const clean = await runEpisode(ctx, task, 'paraphrase', 'B', 'claude-opus-5-5', 1);
      expect([clean.status, clean.roles.answer?.stop]).toEqual(['no_answer', 'turn_cap']);
      gateway.__setEmbedTransportForTests(async () => { throw new Error('embedding service down'); });
      const failed = await runEpisode(ctx, task, 'paraphrase', 'B', 'claude-opus-5-5', 1);
      expect([failed.status, failed.roles.answer?.stop]).toEqual(['degraded', 'turn_cap']);
    } finally {
      gateway.__setEmbedTransportForTests(async (params: { values: string[] }) => ({ embeddings: params.values.map(v => hashEmbedVector(v, 256)), values: params.values, warnings: [] }));
      paid.guard.uninstall();
      paid.run.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test('citations in an episode: an inline [TBD] is no citation, and a slug the episode saw is', async () => {
    const task = fixtureTasks[0]!;
    const gold = task.gold_pages[0]!;
    await useFixtureTransports(gut);
    const { fetchImpl } = withFailures(fixtureTasks, (w, c) => (w === 'anthropic' && c.system === PROMPTS.B && c.results === 2 ? Response.json(reply(w, 'claude-opus-5-5', { name: 'submit_answer', args: { answer: task.gold_answer.text + ' [TBD] [' + gold + ']', sources: [] } }, 3)) : undefined));
    const dir = mkdtempSync(join(tmpdir(), 'lr2-cite-'));
    const paid = scriptedPaid(dir, fetchImpl, 5);
    try {
      const rec = await runEpisode({ reader, limit: (_m, f) => f(), capCheck: () => {} }, task, 'paraphrase', 'B', 'claude-opus-5-5', 1);
      expect(rec.status).toBe('answered');
      expect(rec.slugs_seen).toContain(gold);
      expect(rec.cited).toEqual([gold]);
    } finally {
      paid.guard.uninstall();
      paid.run.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test('a pass-through reranker marks D degraded', async () => {
    const gateway = await importGbrain<any>(gut, 'src/core/ai/gateway.ts');
    const { makeOverlapRerankTransport } = await import('../../eval/runner/cat18b-embedding-rerank-matrix.ts');
    try {
      gateway.__setRerankTransportForTests(async () => { throw new Error('reranker down'); });
      const top = await reader.top(fixtureTasks[0]!.forms.paraphrase);
      expect(top.degraded.some(s => s === 'rerank_failed' || s === 'rerank_passthrough')).toBe(true);
    } finally { gateway.__setRerankTransportForTests(makeOverlapRerankTransport()); }
  }, 60_000);

  test('a cap refusal inside a gbrain embedding call is a cap stop, never a keyword-only episode', async () => {
    const gateway = await importGbrain<any>(gut, 'src/core/ai/gateway.ts');
    const { hashEmbedVector } = await import('../../eval/runner/cat18-embedding-providers.ts');
    const { fetchImpl } = scriptedProviders(fixtureTasks);
    const dir = mkdtempSync(join(tmpdir(), 'lr2-embedcap-'));
    const run = BudgetRun.open({ runner: 'embed-cap', budgetUsd: 1e-9, ledgerPath: join(dir, 'ledger.sqlite'), programCapUsd: 100 });
    const guard = installPaidRequestGuard(run, { fetchImpl });
    const watch = watchRefusals();
    try {
      gateway.__setEmbedTransportForTests(async (params: { values: string[] }) => {
        await fetch('https://api.openai.com/v1/embeddings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'text-embedding-3-small', input: params.values }) });
        return { embeddings: params.values.map(v => hashEmbedVector(v, 256)), values: params.values, warnings: [] };
      });
      const capped = await openReader(gut, brain.engine, true, watch.capped);
      let error: unknown;
      try { await runEpisode({ reader: capped, limit: (_m, f) => f(), capCheck: watch.check }, fixtureTasks[0]!, 'paraphrase', 'D', 'claude-opus-5-5', 1); } catch (e) { error = e; }
      expect(isCapStop(error)).toBe(true);
    } finally {
      gateway.__setEmbedTransportForTests(async (params: { values: string[] }) => ({ embeddings: params.values.map(v => hashEmbedVector(v, 256)), values: params.values, warnings: [] }));
      watch.restore();
      guard.uninstall();
      run.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

// ─── Judge ─────────────────────────────────────────────────────────────────────────────────────────────────────────

describe('phase 2 judge', () => {
  test('routing: Astra judges Opus and particle-1, Opus judges Sol, particle-1 never judges, no family judges itself', () => {
    expect(judgeFor('claude-opus-5-5')).toBe('gpt-6-astra');
    expect(judgeFor('particle-1')).toBe('gpt-6-astra');
    expect(judgeFor('gpt-6.1-sol')).toBe('claude-opus-5-5');
    expect(LABELLERS).toEqual(['gpt-6-astra', 'claude-opus-5-5']);
    expect(() => assertJudge('gpt-6-astra', 'gpt-6.1-sol')).toThrow('same family');
    expect(secondJudgeFor('particle-1')).toBe('claude-opus-5-5');
    expect(secondJudgeFor('claude-opus-5-5')).toBeNull();
    expect(() => assertJudge('particle-1', 'claude-opus-5-5')).toThrow('never judges');
    expect(() => assertJudge('gpt-6.1-sol', 'gpt-6.1-sol')).toThrow('same family');
    expect(() => assertJudge('claude-opus-5-5', 'claude-opus-5-5')).toThrow('same family');
  });

  test('verdicts: correct needs every fact, grounded needs every citation supported, an unjudged citation is unsupported', () => {
    const v = parseVerdict({ facts: [{ id: 'f1', verdict: 'present' }, { id: 'f2', verdict: 'present' }], abstained: false, citations: [{ slug: '[a/b]', verdict: 'supported' }] }, ['f1', 'f2'], ['a/b'])!;
    expect(derive(v, ['a/b'])).toMatchObject({ correct: true, grounded: true, citations: 1, supported: 1 });
    expect(derive(v, ['a/b', 'c/d'])).toMatchObject({ correct: true, grounded: false, citations: 2, supported: 1 });
    expect(derive(v, [])).toMatchObject({ grounded: false });
    const partial = parseVerdict({ facts: [{ id: 'f1', verdict: 'present' }, { id: 'f2', verdict: 'contradicted' }], abstained: false, citations: [] }, ['f1', 'f2'], [])!;
    expect(derive(partial, [])).toMatchObject({ correct: false, partial: true, contradicted: true });
    expect(parseVerdict({ facts: [{ id: 'f1', verdict: 'present' }], abstained: false, citations: [] }, ['f1', 'f2'], [])).toBeNull();
    expect(parseVerdict({ facts: [{ id: 'f1', verdict: 'present' }], abstained: false, citations: [] }, ['f1'], ['a/b'])).toBeNull();
    expect(parseVerdict('not an object', ['f1'], [])).toBeNull();
  });

  test('citations: inline markers then the sources list, deduplicated, numbers and spaces dropped', () => {
    expect(citedSlugs('Heron [projects/project-heron] and [1] and [people/maya-okafor].', ['[people/maya-okafor]', 'notes/x', 'has space'], [])).toEqual(['projects/project-heron', 'people/maya-okafor', 'notes/x']);
  });

  test('citations: an inline marker counts only with a \'/\' or when it names a page the episode saw', () => {
    expect(citedSlugs('Heron [TBD] [readme] [people/maya-okafor].', [], ['readme'])).toEqual(['readme', 'people/maya-okafor']);
    expect(citedSlugs('Heron [TBD] [readme].', [], [])).toEqual([]);
  });
});

// ─── The loop's stateless OpenAI option ────────────────────────────────────────────────────────────────────────────

describe('Cat 40 loop, stateless OpenAI requests', () => {
  test('every OpenAI request sends store false and resends the accumulated input instead of chaining', async () => {
    const bodies: any[] = [];
    let turn = 0;
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      turn++;
      const call = turn === 1 ? { name: 'lookup', args: '{"key":"a"}' } : { name: 'submit_answer', args: '{"answer":"42","sources":[]}' };
      return Response.json({ id: 'resp_' + turn, status: 'completed', output: [{ type: 'reasoning', id: 'rs_' + turn, encrypted_content: 'opaque' }, { type: 'function_call', call_id: 'call_' + turn, name: call.name, arguments: call.args }], usage: { input_tokens: 10, output_tokens: 5 } });
    }) as unknown as typeof fetch;
    const arm: Arm = { name: 't', systemHint: () => '', writeTools: () => [], tools: () => [{ name: 'lookup', description: 'Look up.', input_schema: { type: 'object', properties: { key: { type: 'string' } } } }], call: async () => 'value' };
    const run = await runAgent({ model: 'gpt-6.1-sol', system: 's', user: 'u', arm, fetchImpl, effort: 'medium' });
    expect(run.stop).toBe('submitted');
    expect(bodies).toHaveLength(2);
    for (const b of bodies) {
      expect(b.store).toBe(false);
      expect(b.include).toEqual(['reasoning.encrypted_content']);
      expect(b.previous_response_id).toBeUndefined();
    }
    expect(bodies[1].input.map((i: any) => i.type ?? i.role)).toEqual(['user', 'reasoning', 'function_call', 'function_call_output']);
  });

  test('a turn with no tool call resends the accumulated input, that turn\'s output and the nudge', async () => {
    const bodies: any[] = [];
    const first = [{ type: 'reasoning', id: 'rs_1', encrypted_content: 'opaque' }, { type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: 'Let me think.' }] }];
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      const output = bodies.length === 1 ? first : [{ type: 'function_call', call_id: 'call_2', name: 'submit_answer', arguments: '{"answer":"42","sources":[]}' }];
      return Response.json({ id: 'resp_' + bodies.length, status: 'completed', output, usage: { input_tokens: 10, output_tokens: 5 } });
    }) as unknown as typeof fetch;
    const arm: Arm = { name: 't', systemHint: () => '', writeTools: () => [], tools: () => [], call: async () => '' };
    const run = await runAgent({ model: 'gpt-6.1-sol', system: 's', user: 'u', arm, fetchImpl, effort: 'medium' });
    expect(run.stop).toBe('submitted');
    expect(bodies).toHaveLength(2);
    expect(bodies[1].previous_response_id).toBeUndefined();
    expect(bodies[1].store).toBe(false);
    expect(bodies[1].input).toEqual([{ role: 'user', content: 'u' }, ...first, { role: 'user', content: NUDGE }]);
  });
});

// ─── A full fixture run ────────────────────────────────────────────────────────────────────────────────────────────

describe('phase 2 fixture run with scripted models (keyless)', () => {
  let dir: string;
  let tasksPath: string;
  let tasks: Task[];
  let providers: ReturnType<typeof scriptedProviders>;
  let result: Awaited<ReturnType<typeof runTaskSet>>;
  let card: any;
  let markdown: string;
  const terminal: string[] = [];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lr2-run-'));
    process.env.GBRAIN_AUDIT_DIR = dir;
    const lines = fixtureText.trim().split('\n').map(l => JSON.parse(l));
    lines[0].forms.paraphrase += ' ' + CANARY_FORM;
    lines[0].gold_answer.required_facts[0].fact += ' ' + CANARY_FACT;
    lines[1].gold_answer.required_facts.push({ id: 'f9', fact: '12' });
    tasksPath = join(dir, 'tasks.jsonl');
    writeFileSync(tasksPath, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
    tasks = parseTasks(readFileSync(tasksPath, 'utf8')).map(t => t.task);
    providers = scriptedProviders(tasks);
    const paid = scriptedPaid(dir, providers.fetchImpl, 9);
    try {
      result = await runTaskSet({
        out: join(dir, 'run'), gut, fixture: true, tasksPath, freezePath: null, databaseUrlEnv: 'UNUSED', forms: ['paraphrase', 'exact'], arms: ['A', 'B', 'C', 'D'],
        models: ['claude-opus-5-5', 'gpt-6.1-sol', 'particle-1'], limit: 5, concurrency: 3, resume: false, windowNote: null, paid,
      }, line => terminal.push(line));
    } finally { paid.guard.uninstall(); paid.run.close({ finish: false }); }
    card = JSON.parse(readFileSync(result.scorecard, 'utf8'));
    markdown = readFileSync(result.markdown, 'utf8');
  }, 300_000);
  afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  test('runs every arm, model and form to a complete, valid scorecard', () => {
    expect(result.result).toBe('complete');
    expect(() => validateTaskScorecard(card)).not.toThrow();
    expect(card.status).toBe('complete');
    expect(card.run.control).toBe(true);
    expect(card.run.privacy_posture).toBe('remote');
    expect(card.run.openai_store).toBe(false);
    expect(card.tasks).toMatchObject({ submitted: 21, kept_at_freeze: 20, dropped_unreachable: 1, kept_at_run: 5 });
    for (const form of ['paraphrase', 'exact', 'pooled']) for (const arm of ['A', 'B', 'C', 'D']) for (const model of ['claude-opus-5-5', 'gpt-6.1-sol', 'particle-1']) {
      expect(card.cells[form][arm][model].counted).toBe(form === 'pooled' ? 10 : 5);
    }
  });

  test('an oracle answerer scores 1.0, grounded where it cites, and exposure shows the gold page searched and opened', () => {
    for (const arm of ['A', 'B', 'C', 'D']) expect(card.cells.paraphrase[arm]['claude-opus-5-5'].rates.correct.point).toBe(1);
    expect(card.cells.paraphrase.A['particle-1'].rates.correct_grounded).toBeNull();
    for (const arm of ['B', 'C', 'D']) expect(card.cells.paraphrase[arm]['particle-1'].rates.correct_grounded.point).toBe(1);
    expect(card.cells.paraphrase.B['gpt-6.1-sol'].exposure.gold_opened).toBe(1);
    expect(card.cells.paraphrase.C['gpt-6.1-sol'].exposure.summary_gold_cited).toBe(1);
    expect(card.comparisons.filter((c: any) => c.primary).map((c: any) => c.id).sort()).toEqual(['p1_b_vs_a_opus', 'p1_b_vs_a_particle', 'p2_c_vs_b_opus', 'p2_c_vs_b_particle']);
    for (const c of card.comparisons.filter((c: any) => !c.untested)) { expect(['no_measurable_difference', 'b_higher', 'b_lower']).toContain(c.reading); expect(Number.isInteger(c.worse_tasks)).toBe(true); }
    expect(card.comparisons.find((c: any) => c.id === 'p1_b_vs_a_opus')).toMatchObject({ reading: 'no_measurable_difference', worse_tasks: 0 });
    expect(markdown).toContain('| Reading | Tasks worse |');
    expect(card.judges['gpt-6-astra'].versions).toEqual(['gpt-6-astra']);
    expect(card.judges['claude-opus-5-5'].rows).toBeGreaterThan(0);
  });

  test('the paraphrase pass finishes before the exact pass starts', () => {
    const answers = loadRecords(join(dir, 'run', 'records.local.jsonl')).records.filter((r): r is AnswerRecord => r.kind === 'answer');
    const lastParaphrase = answers.map(a => a.form).lastIndexOf('paraphrase');
    const firstExact = answers.map(a => a.form).indexOf('exact');
    expect(firstExact).toBeGreaterThan(lastParaphrase);
  });

  test('every OpenAI request, agents and judges, sends store false; judges route by family', () => {
    const openai = providers.sent.filter(s => s.wire === 'openai');
    expect(openai.length).toBeGreaterThan(0);
    for (const s of openai) { expect(s.body.store).toBe(false); expect(s.body.previous_response_id).toBeUndefined(); }
    const judged = (wire: Wire) => providers.sent.filter(s => s.wire === wire && conversation(wire, s.body).system === JUDGE_SYSTEM);
    expect(judged('particle')).toHaveLength(0);
    const records = loadRecords(join(dir, 'run', 'records.local.jsonl')).records;
    for (const j of records) if (j.kind !== 'answer') {
      const model = j.key.split('|')[3]!;
      expect(j.judge).toBe(j.kind === 'judge' ? judgeFor(model) : 'claude-opus-5-5');
      if (j.kind === 'judge2') expect([model, j.key.split('|')[0], ['B', 'C', 'D'].includes(j.key.split('|')[2]!)]).toEqual(['particle-1', 'paraphrase', true]);
    }
  });

  test('cost: the scorecard\'s model-call total reconciles with the ledger at list prices', () => {
    const ledger = readLedger(join(dir, 'ledger.sqlite')).entries.reduce((s, e) => s + (e.actual_usd ?? e.reserved_usd), 0);
    expect(card.cost.ledger_usd).toBeCloseTo(ledger, 4);
    expect(card.cost.model_calls_usd).toBeCloseTo(ledger, 3);
    expect(card.cost.model_calls_usd).toBeGreaterThan(0);
  });

  test('no task form, gold fact or slug reaches the scorecard or the terminal; a numeric fact is no false positive', () => {
    const out = JSON.stringify(card) + markdown + terminal.join('\n');
    for (const needle of [CANARY_FORM, CANARY_FACT, 'projects/project-heron', tasks[0]!.forms.exact]) expect(out).not.toContain(needle);
    const needles = taskNeedles(tasks, loadRecords(join(dir, 'run', 'records.local.jsonl')).records);
    expect(needles).not.toContain('12');
    expect(needles).toContain('projects/project-heron');
    const leaked = JSON.stringify({ ...card, run: { ...card.run, window_note: 'projects/project-heron' } });
    expect(() => checkOutbound(leaked, markdown, needles)).toThrow('LR_CUSTODY_LEAK');
    expect(() => checkOutbound(JSON.stringify(card), markdown + ' ' + tasks[0]!.gold_answer.required_facts[0]!.fact, needles)).toThrow('LR_CUSTODY_LEAK');
  });

  test('score re-runs from the run directory alone and gives the same scorecard', () => {
    const again = scoreRunDir(join(dir, 'run'));
    expect(JSON.parse(readFileSync(again.scorecard, 'utf8'))).toEqual(card);
  });

  // Value: protects=GST-2163: a run directory whose work is done leaves no ledger run open (two phase 2 runs kept finished_at NULL after exiting 0), and `tasks.ts judge` on it spends nothing; fails_when=a complete directory still owes calls, or judge leaves its ledger run open or opens a paid run; why_new=every session closed with finish: false; seam=owesNoCalls/main judge; no_claim=does not drive `tasks.ts run` end to end (it needs provider keys), which finishes on the same owesNoCalls
  test('a complete directory owes no paid call: tasks.ts judge makes none and finishes the ledger run a normal exit used to leave open', async () => {
    const runDir = join(dir, 'run');
    const run = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8'));
    const ledgerRun = () => readLedger(run.budget.ledger_path).runs.find(r => r.run_id === run.budget.run_id)!;
    expect(ledgerRun().finished_at).toBeNull();
    expect(owesNoCalls(runDir)).toBe(true);
    const ledger = readLedger(run.budget.ledger_path);
    expect(await main(['judge', runDir])).toBe(0);
    expect(ledgerRun().finished_at).not.toBeNull();
    expect(readLedger(run.budget.ledger_path)).toMatchObject({ entries: ledger.entries, runs: { length: ledger.runs.length } });
  });

  test('resume judges an answered but unjudged episode without re-answering it', async () => {
    const path = join(dir, 'run', 'records.local.jsonl');
    const lines = readFileSync(path, 'utf8').trim().split('\n');
    const dropped = lines.filter(l => JSON.parse(l).kind === 'judge').slice(0, 3);
    writeFileSync(path, lines.filter(l => !dropped.includes(l)).join('\n') + '\n');
    expect(owesNoCalls(join(dir, 'run'))).toBe(false);
    const before = providers.sent.length;
    const ledger = join(dir, 'ledger.sqlite');
    const run = BudgetRun.open({ runner: 'live-recall-phase2-resume', budgetUsd: 1, ledgerPath: ledger, programCapUsd: 100 });
    const paid: Paid = { run, guard: installPaidRequestGuard(run, { fetchImpl: providers.fetchImpl }), runner: 'live-recall-phase2-resume', capUsd: 1, ledgerPath: ledger };
    try {
      const again = await runTaskSet({
        out: join(dir, 'run'), gut, fixture: true, tasksPath, freezePath: null, databaseUrlEnv: 'UNUSED', forms: ['paraphrase', 'exact'], arms: ['A', 'B', 'C', 'D'],
        models: ['claude-opus-5-5', 'gpt-6.1-sol', 'particle-1'], limit: 5, concurrency: 3, resume: true, windowNote: null, paid,
      }, () => {});
      expect(again.result).toBe('complete');
    } finally { paid.guard.uninstall(); run.close(); }
    const made = providers.sent.slice(before);
    expect(made).toHaveLength(3);
    expect(made.every(s => conversation(s.wire, s.body).system === JUDGE_SYSTEM)).toBe(true);
    expect(owesNoCalls(join(dir, 'run'))).toBe(true);
  }, 120_000);

  test('a counted resume without a window note, a changed task file and an unfrozen run abort with their codes', async () => {
    const paid = {} as Paid;
    const base = { out: join(dir, 'run'), gut, fixture: false, tasksPath, databaseUrlEnv: 'UNUSED', forms: ['paraphrase'] as any, arms: ['A'] as any, models: ['claude-opus-5-5'], limit: null, concurrency: 1, windowNote: null, paid };
    expect(await abortCode(() => runTaskSet({ ...base, freezePath: null, resume: true }, () => {}))).toBe('LR_RESUME_NEEDS_WINDOW');
    const fresh = join(dir, 'fresh');
    expect(await abortCode(() => runTaskSet({ ...base, out: fresh, freezePath: null, resume: false }, () => {}))).toBe('LR_FREEZE_MISMATCH');
    const freezePath = join(dir, 'freeze.json');
    writeFileSync(freezePath, JSON.stringify({ schema: 'live-recall-task-freeze/v1', tasks_sha256: '0'.repeat(64) }));
    expect(await abortCode(() => runTaskSet({ ...base, out: fresh, freezePath, resume: false }, () => {}))).toBe('LR_FREEZE_MISMATCH');
  });

  test('a judge key refused while re-judging stops new judge calls and throws only after the calls in flight finish', async () => {
    const path = join(dir, 'run', 'records.local.jsonl');
    writeFileSync(path, readFileSync(path, 'utf8').trim().split('\n').filter(l => JSON.parse(l).kind === 'answer').join('\n') + '\n');
    let inFlight = 0, judgeCalls = 0;
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith('/embeddings')) return providers.fetchImpl(input, init);
      if (judgeCalls++ === 0) return url.includes('anthropic.com') ? anthropicError(401, 'invalid x-api-key') : Response.json({ error: { message: 'Incorrect API key provided', code: 'invalid_api_key' } }, { status: 401 });
      inFlight++;
      try { await new Promise(resolve => setTimeout(resolve, 300)); return await providers.fetchImpl(input, init); } finally { inFlight--; }
    }) as unknown as typeof fetch;
    const ledger = join(dir, 'ledger.sqlite');
    const run = BudgetRun.open({ runner: 'live-recall-phase2-judge', budgetUsd: 10, ledgerPath: ledger, programCapUsd: 100 });
    const paid: Paid = { run, guard: installPaidRequestGuard(run, { fetchImpl }), runner: 'live-recall-phase2-judge', capUsd: 10, ledgerPath: ledger };
    let inFlightAtThrow = -1;
    try {
      expect(await abortCode(() => judgeRunDir(join(dir, 'run'), paid, () => {}).finally(() => { inFlightAtThrow = inFlight; }))).toBe('LR_PROVIDER_REJECTED');
    } finally { paid.guard.uninstall(); run.close(); }
    expect(inFlightAtThrow).toBe(0);
    expect(judgeCalls).toBeLessThanOrEqual(TASK_CONCURRENCY);
  });

  test('a cap stop while judging pauses the run, and after an extension tasks.ts judge resumes judge-only', async () => {
    const path = join(dir, 'run', 'records.local.jsonl');
    writeFileSync(path, readFileSync(path, 'utf8').trim().split('\n').filter(l => JSON.parse(l).kind === 'answer').join('\n') + '\n');
    const ledger = join(dir, 'ledger.sqlite');
    const run = BudgetRun.open({ runner: 'live-recall-phase2-judge-cap', budgetUsd: 1e-9, ledgerPath: ledger, programCapUsd: 100 });
    const paid: Paid = { run, guard: installPaidRequestGuard(run, { fetchImpl: providers.fetchImpl }), runner: 'live-recall-phase2-judge-cap', capUsd: 1e-9, ledgerPath: ledger };
    const before = providers.sent.length;
    try {
      expect(await judgeRunDir(join(dir, 'run'), paid, () => {})).toBe(0);
      expect(existsSync(join(dir, 'run', 'cap-stop.json'))).toBe(true);
      expect(scoreRunDir(join(dir, 'run')).complete).toBe(false);
      expect(await abortCode(() => judgeRunDir(join(dir, 'run'), { ...paid, capUsd: 5 }, () => {}))).toBe('LR_CAP_STOP');
      expect(providers.sent.length).toBe(before);
      expect(await judgeRunDir(join(dir, 'run'), { ...paid, capUsd: 5 }, () => {}, 'gbev3-ext-2')).toBeGreaterThan(0);
    } finally { paid.guard.uninstall(); run.close(); }
    const made = providers.sent.slice(before);
    expect(made.length).toBeGreaterThan(0);
    expect(made.every(s => conversation(s.wire, s.body).system === JUDGE_SYSTEM)).toBe(true);
    const scored = scoreRunDir(join(dir, 'run'));
    const card = JSON.parse(readFileSync(scored.scorecard, 'utf8'));
    expect([scored.complete, card.stop, card.run.final_cap_usd, card.run.cap_extensions]).toEqual([true, null, 5, 1]);
  });

  test('tasks.ts judge never judges a truncated call again: the row stays a judge error', async () => {
    const path = join(dir, 'run', 'records.local.jsonl');
    const judged = loadRecords(path).records.find((r: any) => r.kind === 'judge' && r.status === 'ok') as any;
    writeFileSync(path, readFileSync(path, 'utf8') + JSON.stringify({ ...judged, status: 'judge_error', verdict: null, derived: null, truncated: true, at: new Date().toISOString() }) + '\n');
    const ledger = join(dir, 'ledger.sqlite');
    const run = BudgetRun.open({ runner: 'live-recall-phase2-judge-truncated', budgetUsd: 10, ledgerPath: ledger, programCapUsd: 100 });
    const paid: Paid = { run, guard: installPaidRequestGuard(run, { fetchImpl: providers.fetchImpl }), runner: 'live-recall-phase2-judge-truncated', capUsd: 10, ledgerPath: ledger };
    const before = providers.sent.length;
    expect(owesNoCalls(join(dir, 'run'))).toBe(false);
    try {
      expect(await judgeRunDir(join(dir, 'run'), paid, () => {}, null, 'gbev3-trunc-1')).toBe(0);
    } finally { paid.guard.uninstall(); run.close(); }
    expect(providers.sent.length).toBe(before);
    expect(new RecordStore(path).judges.get(judged.key)).toMatchObject({ status: 'judge_error', truncated: true });
    expect(owesNoCalls(join(dir, 'run'))).toBe(true);
  });
});

// ─── Stops ─────────────────────────────────────────────────────────────────────────────────────────────────────────

describe('phase 2 stops (keyless)', () => {
  test('a tiny budget pauses in LR_CAP_STOP; a resume at the same cap aborts, and one past an extension finishes without re-answering', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lr2-cap-'));
    process.env.GBRAIN_AUDIT_DIR = dir;
    const providers = scriptedProviders(fixtureTasks);
    const paid = scriptedPaid(dir, providers.fetchImpl, 0.5);
    const runDir = join(dir, 'run');
    const opts = { out: runDir, gut, fixture: true, tasksPath: FIXTURE_TASKS, freezePath: null, databaseUrlEnv: 'UNUSED', forms: ['paraphrase', 'exact'] as any, arms: ['A', 'B', 'C', 'D'] as any, models: ['claude-opus-5-5', 'gpt-6.1-sol', 'particle-1'], limit: 5, concurrency: 2, windowNote: null, paid };
    const model: Record<Wire, string> = { anthropic: 'claude-opus-5-5', openai: 'gpt-6.1-sol', particle: 'particle-1' };
    const answering = () => {
      const counts = new Map<string, number>();
      for (const s of providers.sent) {
        const c = conversation(s.wire, s.body);
        if (c.system === JUDGE_SYSTEM) continue;
        const question = c.user.startsWith('Question:\n') ? c.user.split('\n')[1]! : c.user;
        const task = fixtureTasks.find(t => t.forms.paraphrase === question || t.forms.exact === question)!;
        const arm = c.system === PROMPTS.A ? 'A' : c.system === PROMPTS.B ? 'B' : c.system === PROMPTS.D ? 'D' : 'C';
        const key = [task.forms.paraphrase === question ? 'paraphrase' : 'exact', task.id, arm, model[s.wire]].join('|');
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      return counts;
    };
    try {
      const r = await runTaskSet({ ...opts, resume: false }, () => {});
      expect(r.result).toBe('cap_stop');
      expect(owesNoCalls(runDir)).toBe(false);
      const card = JSON.parse(readFileSync(r.scorecard, 'utf8'));
      expect([card.status, card.stop]).toEqual(['incomplete', 'LR_CAP_STOP']);
      const stop = JSON.parse(readFileSync(join(runDir, 'cap-stop.json'), 'utf8'));
      const spent = readLedger(join(dir, 'ledger.sqlite')).entries.filter(e => e.run_id === paid.run.runId).reduce((s, e) => s + (e.actual_usd ?? e.reserved_usd), 0);
      expect(stop.cap_usd).toBe(0.5);
      expect(stop.actual_usd).toBeCloseTo(spent, 6);
      const sent = providers.sent.length;
      expect(sent).toBeGreaterThan(0);
      expect(await abortCode(() => runTaskSet({ ...opts, resume: true }, () => {}))).toBe('LR_CAP_STOP');
      expect(await abortCode(() => runTaskSet({ ...opts, resume: true, windowNote: 'gbev3-ext-1' }, () => {}))).toBe('LR_CAP_STOP');
      expect(await abortCode(() => runTaskSet({ ...opts, resume: true, paid: { ...paid, capUsd: 10 } }, () => {}))).toBe('LR_CAP_STOP');
      expect(providers.sent.length).toBe(sent);
      const finished = loadRecords(join(runDir, 'records.local.jsonl')).records.filter((a): a is AnswerRecord => a.kind === 'answer' && a.status !== 'harness_error').map(a => a.key);
      expect(finished.length).toBeGreaterThan(0);
      const before = answering();
      const resumed = await runTaskSet({ ...opts, resume: true, windowNote: 'gbev3-ext-1', paid: { ...paid, capUsd: 10 } }, () => {});
      expect(resumed.result).toBe('complete');
      expect(owesNoCalls(runDir)).toBe(true);
      const after = answering();
      for (const key of finished) expect([key, after.get(key)]).toEqual([key, before.get(key)]);
      expect(after.size).toBe(120);
      expect(existsSync(join(runDir, 'cap-stop.json'))).toBe(false);
      const run = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8'));
      expect(run.budget.cap_usd).toBe(10);
      expect(run.budget.extensions).toMatchObject([{ from_usd: 0.5, to_usd: 10, window_note: 'gbev3-ext-1', cap_stop: { cap_usd: 0.5, message: stop.message } }]);
      const done = JSON.parse(readFileSync(resumed.scorecard, 'utf8'));
      expect([done.status, done.stop, done.run.budget_usd, done.run.final_cap_usd, done.run.cap_extensions]).toEqual(['complete', null, 0.5, 10, 1]);
    } finally {
      paid.guard.uninstall();
      paid.run.close({ finish: false });
      rmSync(dir, { recursive: true, force: true });
    }
  }, 300_000);

  test('cost sums cover every session of this run directory\'s own ledger run, never a second directory on the same ledger', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lr2-ledger-'));
    process.env.GBRAIN_AUDIT_DIR = dir;
    const providers = scriptedProviders(fixtureTasks);
    const ledgerPath = join(dir, 'ledger.sqlite');
    initLedger({ ledgerPath, programCapUsd: 100 });
    const session = async (out: string, resume: boolean) => {
      const runner = ledgerRunner(out, true);
      const item = openBudgetItem({ runner, cap_usd: 5 }, { budgetUsd: null, ledgerPath, programCapUsd: null, programCapSource: null, runId: null });
      item.guard.uninstall();
      const paid: Paid = { run: item.run, guard: installPaidRequestGuard(item.run, { fetchImpl: providers.fetchImpl }), runner, capUsd: 5, ledgerPath };
      try {
        return await runTaskSet({ out, gut, fixture: true, tasksPath: FIXTURE_TASKS, freezePath: null, databaseUrlEnv: 'UNUSED', forms: ['paraphrase'], arms: ['A'], models: ['claude-opus-5-5'], limit: 2, concurrency: 1, resume, windowNote: null, paid }, () => {});
      } finally { paid.guard.uninstall(); paid.run.close({ finish: false }); }
    };
    const one = join(dir, 'one'), two = join(dir, 'two');
    const runOf = (out: string) => JSON.parse(readFileSync(join(out, 'run.json'), 'utf8')).budget.run_id as string;
    try {
      await session(one, false);
      const records = join(one, 'records.local.jsonl');
      writeFileSync(records, readFileSync(records, 'utf8').trim().split('\n').filter(l => JSON.parse(l).kind === 'answer').join('\n') + '\n');
      await session(two, false);
      const card = JSON.parse(readFileSync((await session(one, true)).scorecard, 'utf8'));
      expect(runOf(one)).not.toBe(runOf(two));
      const entries = readLedger(ledgerPath).entries;
      const spent = (runId: string) => entries.filter(e => e.run_id === runId).reduce((s, e) => s + (e.actual_usd ?? e.reserved_usd), 0);
      expect(spent(runOf(two))).toBeGreaterThan(0);
      expect(new Set(entries.filter(e => e.run_id === runOf(one)).map(e => e.participant ?? 'opener')).size).toBe(2);
      expect(card.cost.ledger_usd).toBeCloseTo(spent(runOf(one)), 4);
      expect(card.cost.other_usd).toBeCloseTo(spent(runOf(one)) - card.cost.model_calls_usd, 4);
      expect(JSON.parse(readFileSync(join(two, 'scorecard.json'), 'utf8')).cost.ledger_usd).toBeCloseTo(spent(runOf(two)), 4);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 300_000);

  test('an empty answerer scores 0.0; a particle-1 answer that may have billed is excluded and never rerun', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lr2-empty-'));
    process.env.GBRAIN_AUDIT_DIR = dir;
    const providers = scriptedProviders(fixtureTasks, { mode: 'empty', particleNoMessage: true });
    const paid = scriptedPaid(dir, providers.fetchImpl, 5);
    const opts = { out: join(dir, 'run'), gut, fixture: true, tasksPath: FIXTURE_TASKS, freezePath: null, databaseUrlEnv: 'UNUSED', forms: ['paraphrase'] as any, arms: ['A', 'B'] as any, models: ['claude-opus-5-5', 'particle-1'], limit: 3, concurrency: 2, windowNote: null, paid };
    try {
      const r = await runTaskSet({ ...opts, resume: false }, () => {});
      const card = JSON.parse(readFileSync(r.scorecard, 'utf8'));
      expect(card.cells.paraphrase.A['claude-opus-5-5'].rates.correct.point).toBe(0);
      expect(card.cells.paraphrase.B['claude-opus-5-5'].rates.correct.point).toBe(0);
      expect(card.cells.paraphrase.A['particle-1'].excluded.timed_out).toBe(3);
      expect(card.cells.paraphrase.A['particle-1'].counted).toBe(0);
      const particleCalls = providers.sent.filter(s => s.wire === 'particle').length;
      await runTaskSet({ ...opts, resume: true }, () => {});
      expect(providers.sent.filter(s => s.wire === 'particle').length).toBe(particleCalls);
    } finally {
      paid.guard.uninstall();
      paid.run.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 300_000);
});

describe('phase 2 provider errors (keyless)', () => {
  const task = fixtureTasks[0]!;
  const answer = (ctx: EpisodeContext, model: string) => runEpisode(ctx, task, 'paraphrase', 'A', model, 1);

  test('only a model-caused 400 is a counted model_error; a refused key, model or account stops the run', async () => {
    const plain = await guarded(w => (w === 'anthropic' ? anthropicError(400, 'messages.1: unexpected tool_use_id') : undefined), ctx => answer(ctx, 'claude-opus-5-5'));
    expect(plain.status).toBe('model_error');
    const credit = anthropicError(400, 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.');
    expect(await abortCode(() => guarded(w => (w === 'anthropic' ? credit : undefined), ctx => answer(ctx, 'claude-opus-5-5')))).toBe('LR_PROVIDER_REJECTED');
    for (const status of [401, 403, 404, 422]) {
      expect(await abortCode(() => guarded(w => (w === 'anthropic' ? anthropicError(status, 'refused') : undefined), ctx => answer(ctx, 'claude-opus-5-5')))).toBe('LR_PROVIDER_REJECTED');
    }
  });

  test('OpenAI\'s 429 insufficient_quota stops the run after the retries; a rate-limit 429 is still a harness error', async () => {
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: () => void) => realSetTimeout(fn, 0)) as unknown as typeof setTimeout;
    try {
      const quota: Failure = w => (w === 'openai' ? Response.json({ error: { message: 'You exceeded your current quota, please check your plan and billing details.', type: 'insufficient_quota', code: 'insufficient_quota' } }, { status: 429 }) : undefined);
      expect(await guarded(quota, async (ctx, sent) => [await abortCode(() => answer(ctx, 'gpt-6.1-sol')), sent.length])).toEqual(['LR_PROVIDER_REJECTED', 6]);
      const busy = await guarded(w => (w === 'openai' ? Response.json({ error: { message: 'Rate limit reached for requests', type: 'requests', code: 'rate_limit_exceeded' } }, { status: 429 }) : undefined), ctx => answer(ctx, 'gpt-6.1-sol'));
      expect(busy.status).toBe('harness_error');
    } finally { globalThis.setTimeout = realSetTimeout; }
  });

  test('a judge whose key is refused stops the run instead of recording a judge error', async () => {
    const rec = await guarded(() => undefined, ctx => answer(ctx, 'claude-opus-5-5'));
    expect(rec.status).toBe('answered');
    const refused: Failure = (w, c) => (w === 'openai' && c.system === JUDGE_SYSTEM ? Response.json({ error: { message: 'Incorrect API key provided', code: 'invalid_api_key' } }, { status: 401 }) : undefined);
    expect(await abortCode(() => guarded(refused, ctx => judgeEpisode(ctx, task, rec, judgeFor('claude-opus-5-5'), 'judge')))).toBe('LR_PROVIDER_REJECTED');
  });

  test('a lost or unreadable request is a harness error; a particle-1 504 is timed_out and sent once', async () => {
    const lost = await guarded(w => (w === 'anthropic' ? new TypeError('fetch failed') : undefined), ctx => answer(ctx, 'claude-opus-5-5'));
    expect(lost.status).toBe('harness_error');
    const unreadable = await guarded(w => (w === 'openai' ? new Response('<html>bad gateway</html>', { status: 200 }) : undefined), ctx => answer(ctx, 'gpt-6.1-sol'));
    expect(unreadable.status).toBe('harness_error');
    const server = await guarded(w => (w === 'anthropic' ? anthropicError(501, 'not implemented') : undefined), ctx => answer(ctx, 'claude-opus-5-5'));
    expect(server.status).toBe('harness_error');
    const neverSent = await guarded(w => (w === 'particle' ? Object.assign(new Error('Unable to connect'), { code: 'ECONNREFUSED' }) : undefined), ctx => answer(ctx, 'particle-1'));
    expect(neverSent.status).toBe('harness_error');
    const gateway = await guarded(w => (w === 'particle' ? new Response('upstream timed out', { status: 504 }) : undefined), async (ctx, sent) => ({ rec: await answer(ctx, 'particle-1'), sent: sent.length }));
    expect([gateway.rec.status, gateway.sent]).toEqual(['timed_out', 1]);
  });

  test('a run stops on a refused key with no record for that episode, and --resume answers it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lr2-rejected-'));
    process.env.GBRAIN_AUDIT_DIR = dir;
    let refuse = true;
    const { fetchImpl } = withFailures(fixtureTasks, (w, c) => (refuse && w === 'anthropic' && c.system !== JUDGE_SYSTEM ? anthropicError(401, 'invalid x-api-key') : undefined));
    const paid = scriptedPaid(dir, fetchImpl, 5);
    const records = join(dir, 'run', 'records.local.jsonl');
    const opts = { out: join(dir, 'run'), gut, fixture: true, tasksPath: FIXTURE_TASKS, freezePath: null, databaseUrlEnv: 'UNUSED', forms: ['paraphrase'] as any, arms: ['A'] as any, models: ['claude-opus-5-5'], limit: 1, concurrency: 1, windowNote: null, paid };
    try {
      expect(await abortCode(() => runTaskSet({ ...opts, resume: false }, () => {}))).toBe('LR_PROVIDER_REJECTED');
      expect(loadRecords(records).records).toHaveLength(0);
      refuse = false;
      expect((await runTaskSet({ ...opts, resume: true }, () => {})).result).toBe('complete');
      expect(loadRecords(records).records.filter(r => r.kind === 'answer').map(r => [(r as AnswerRecord).status, (r as AnswerRecord).attempt])).toEqual([['answered', 1]]);
    } finally {
      paid.guard.uninstall();
      paid.run.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 300_000);

  test('Particle\'s own 402 stops the run with no record and --resume answers it; a metering proxy\'s 402 is still a cap stop', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lr2-credit-'));
    process.env.GBRAIN_AUDIT_DIR = dir;
    let refusal: string | null = 'Insufficient credits';
    const { fetchImpl } = withFailures(fixtureTasks, w => (w === 'particle' && refusal ? Response.json({ error: { message: refusal } }, { status: 402 }) : undefined));
    const paid = scriptedPaid(dir, fetchImpl, 5);
    const records = join(dir, 'run', 'records.local.jsonl');
    const opts = { out: join(dir, 'run'), gut, fixture: true, tasksPath: FIXTURE_TASKS, freezePath: null, databaseUrlEnv: 'UNUSED', forms: ['paraphrase'] as any, arms: ['A'] as any, models: ['particle-1'], limit: 1, concurrency: 1, windowNote: null, paid };
    try {
      expect(await abortCode(() => runTaskSet({ ...opts, resume: false }, () => {}))).toBe('LR_PROVIDER_REJECTED');
      expect([loadRecords(records).records.length, existsSync(join(dir, 'run', 'cap-stop.json'))]).toEqual([0, false]);
      refusal = null;
      expect((await runTaskSet({ ...opts, resume: true }, () => {})).result).toBe('complete');
      expect(loadRecords(records).records.filter(r => r.kind === 'answer').map(r => (r as AnswerRecord).status)).toEqual(['answered']);
      refusal = 'metering proxy: the lease cannot cover this request';
      expect((await runTaskSet({ ...opts, out: join(dir, 'proxy'), resume: false }, () => {})).result).toBe('cap_stop');
    } finally {
      paid.guard.uninstall();
      paid.run.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 300_000);

  test('a degraded episode resends the probe: a one-off failure stays degraded, one that persists stops the run unwritten and --resume answers it', async () => {
    const gateway = await importGbrain<any>(gut, 'src/core/ai/gateway.ts');
    const { hashEmbedVector } = await import('../../eval/runner/cat18-embedding-providers.ts');
    const dir = mkdtempSync(join(tmpdir(), 'lr2-probe-'));
    process.env.GBRAIN_AUDIT_DIR = dir;
    const up = async (params: { values: string[] }) => ({ embeddings: params.values.map(v => hashEmbedVector(v, 256)), values: params.values, warnings: [] });
    let failure: 'once' | 'persists' | null = 'once';
    const { fetchImpl } = withFailures(fixtureTasks, (_w, c) => {
      if (failure && c.system !== JUDGE_SYSTEM && c.results === 0) gateway.__setEmbedTransportForTests(async () => { throw new Error('embedding service down'); });
      if (failure === 'once' && c.system !== JUDGE_SYSTEM && c.results === 2) gateway.__setEmbedTransportForTests(up);
      return undefined;
    });
    const paid = scriptedPaid(dir, fetchImpl, 5);
    const answers = (run: string) => loadRecords(join(dir, run, 'records.local.jsonl')).records.filter((r): r is AnswerRecord => r.kind === 'answer').map(a => a.status);
    const opts = { gut, fixture: true, tasksPath: FIXTURE_TASKS, freezePath: null, databaseUrlEnv: 'UNUSED', forms: ['paraphrase'] as any, arms: ['B'] as any, models: ['claude-opus-5-5'], limit: 1, concurrency: 1, windowNote: null, paid };
    try {
      await runTaskSet({ ...opts, out: join(dir, 'once'), resume: false }, () => {});
      expect(answers('once')).toEqual(['degraded']);
      failure = 'persists';
      expect(await abortCode(() => runTaskSet({ ...opts, out: join(dir, 'persists'), resume: false }, () => {}))).toBe('LR_EMBEDDING_UNAVAILABLE');
      expect(answers('persists')).toEqual([]);
      failure = null;
      expect((await runTaskSet({ ...opts, out: join(dir, 'persists'), resume: true }, () => {})).result).toBe('complete');
      expect(answers('persists')).toEqual(['answered']);
    } finally {
      gateway.__setEmbedTransportForTests(up);
      paid.guard.uninstall();
      paid.run.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 300_000);

  test('a lost request reruns; a particle-1 504 is never sent again, even on --resume', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lr2-lost-'));
    process.env.GBRAIN_AUDIT_DIR = dir;
    const failed = new Set<Wire>();
    let particleFirst: string | null = null;
    const { fetchImpl, sent } = withFailures(fixtureTasks, (w, c) => {
      if (c.system === JUDGE_SYSTEM) return undefined;
      if (w === 'particle') {
        particleFirst ??= c.user;
        if (c.user !== particleFirst) return new Response('upstream timed out', { status: 504 });
      }
      if (failed.has(w)) return undefined;
      failed.add(w);
      return w === 'anthropic' ? new TypeError('fetch failed') : w === 'openai' ? new Response('<html>bad gateway</html>', { status: 200 }) : Object.assign(new Error('Unable to connect'), { code: 'ECONNREFUSED' });
    });
    const paid = scriptedPaid(dir, fetchImpl, 5);
    const records = join(dir, 'run', 'records.local.jsonl');
    const opts = { out: join(dir, 'run'), gut, fixture: true, tasksPath: FIXTURE_TASKS, freezePath: null, databaseUrlEnv: 'UNUSED', forms: ['paraphrase'] as any, arms: ['A'] as any, models: ['claude-opus-5-5', 'gpt-6.1-sol', 'particle-1'], limit: 2, concurrency: 1, windowNote: null, paid };
    try {
      await runTaskSet({ ...opts, resume: false }, () => {});
      const answers = loadRecords(records).records.filter((r): r is AnswerRecord => r.kind === 'answer');
      const last = new Map(answers.map(a => [a.key, a]));
      for (const model of ['claude-opus-5-5', 'gpt-6.1-sol']) {
        const lostOnce = answers.find(a => a.model === model && a.status === 'harness_error')!;
        expect(lostOnce.attempt).toBe(1);
        expect([last.get(lostOnce.key)!.status, last.get(lostOnce.key)!.attempt]).toEqual(['answered', 2]);
      }
      const particle = [...last.values()].filter(a => a.model === 'particle-1').map(a => [a.status, a.attempt]).sort();
      expect(particle).toEqual([['answered', 2], ['timed_out', 1]]);
      const particleSent = () => sent.filter(s => s.wire === 'particle').length;
      expect(particleSent()).toBe(3);
      await runTaskSet({ ...opts, resume: true }, () => {});
      expect(particleSent()).toBe(3);
    } finally {
      paid.guard.uninstall();
      paid.run.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 300_000);

  test('the env hatch is cleared at open, and a privacy relaxation during an episode stops the run before that episode is written', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lr2-relaxed-'));
    process.env.GBRAIN_AUDIT_DIR = dir;
    process.env.GBRAIN_REMOTE_PRIVATE_PAGES = '1';
    const { fetchImpl, sent } = withFailures(fixtureTasks, () => { process.env.GBRAIN_REMOTE_PRIVATE_PAGES = '1'; return undefined; });
    const paid = scriptedPaid(dir, fetchImpl, 5);
    const opts = { out: join(dir, 'run'), gut, fixture: true, tasksPath: FIXTURE_TASKS, freezePath: null, databaseUrlEnv: 'UNUSED', forms: ['paraphrase'] as any, arms: ['A'] as any, models: ['claude-opus-5-5'], limit: 2, concurrency: 1, windowNote: null, paid };
    try {
      expect(await abortCode(() => runTaskSet({ ...opts, resume: false }, () => {}))).toBe('LR_PRIVACY_RELAXED');
      expect(sent).toHaveLength(1);
      expect(loadRecords(join(dir, 'run', 'records.local.jsonl')).records).toHaveLength(0);
    } finally {
      delete process.env.GBRAIN_REMOTE_PRIVATE_PAGES;
      paid.guard.uninstall();
      paid.run.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 300_000);

  test('--resume refuses a session with another harness, gbrain, retrieval setting, model, arm, form or task set', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lr2-identity-'));
    process.env.GBRAIN_AUDIT_DIR = dir;
    const { fetchImpl } = withFailures(fixtureTasks, () => undefined);
    const paid = scriptedPaid(dir, fetchImpl, 5);
    const opts = { out: join(dir, 'run'), gut, fixture: true, tasksPath: FIXTURE_TASKS, freezePath: null, databaseUrlEnv: 'UNUSED', forms: ['paraphrase'] as any, arms: ['A'] as any, models: ['claude-opus-5-5'], limit: 2, concurrency: 1, windowNote: null, paid };
    try {
      const first = await runTaskSet({ ...opts, resume: false }, () => {});
      const runPath = join(dir, 'run', 'run.json');
      const run = JSON.parse(readFileSync(runPath, 'utf8'));
      expect(run.source_id).toBe('default');
      expect(JSON.parse(readFileSync(first.scorecard, 'utf8')).run).not.toHaveProperty('source_id');
      expect(await abortCode(() => runTaskSet({ ...opts, models: ['claude-opus-5-5', 'gpt-6.1-sol'], resume: true }, () => {}))).toBe('LR_FREEZE_MISMATCH');
      expect(await abortCode(() => runTaskSet({ ...opts, limit: 1, resume: true }, () => {}))).toBe('LR_FREEZE_MISMATCH');
      expect(await abortCode(() => runTaskSet({ ...opts, arms: ['A', 'D'] as any, resume: true }, () => {}))).toBe('LR_FREEZE_MISMATCH');
      expect(await abortCode(() => runTaskSet({ ...opts, forms: ['paraphrase', 'exact'] as any, resume: true }, () => {}))).toBe('LR_FREEZE_MISMATCH');
      expect(await abortCode(() => runTaskSet({ ...opts, resume: true }, () => {}))).toBe('no abort');
      for (const field of ['gbrain_loaded_version', 'gbrain_loaded_commit', 'schema_version', 'barrier', 'search_mode', 'reranker_enabled', 'reranker_model', 'embedding_model', 'crag_escalation', 'crag_think', 'result_cache', 'tool_defs_digest']) {
        writeFileSync(runPath, JSON.stringify({ ...run, identity: { ...run.identity, [field]: 'changed' } }));
        expect([field, await abortCode(() => runTaskSet({ ...opts, resume: true }, () => {}))]).toEqual([field, 'LR_FREEZE_MISMATCH']);
      }
      writeFileSync(runPath, JSON.stringify({ ...run, source_id: 'changed' }));
      expect(await abortCode(() => runTaskSet({ ...opts, resume: true }, () => {}))).toBe('LR_FREEZE_MISMATCH');
      writeFileSync(runPath, JSON.stringify({ ...run, identity: { ...run.identity, harness_digest: '0'.repeat(64) } }));
      expect(await abortCode(() => runTaskSet({ ...opts, resume: true }, () => {}))).toBe('LR_FREEZE_MISMATCH');
      expect(JSON.parse(readFileSync(runPath, 'utf8')).identity.harness_digest).toBe('0'.repeat(64));
    } finally {
      paid.guard.uninstall();
      paid.run.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 300_000);
});

// ─── Preregistration ──────────────────────────────────────────────────────────────────────────────────────────────

describe('phase 2 preregistration', () => {
  test('carries every prompt, both answer tools, the verdict tool and the judge prompt verbatim', () => {
    const doc = readFileSync(join(import.meta.dir, '../../docs/benchmarks/live-recall/PHASE2-PREREGISTRATION.md'), 'utf8');
    for (const p of Object.values(PROMPTS)) expect(doc).toContain(p);
    expect(doc).toContain(JUDGE_SYSTEM);
    for (const t of [ANSWER_TOOL, SUMMARY_TOOL, VERDICT_TOOL]) expect(doc).toContain(JSON.stringify(t, null, 2));
  });
});

// ─── Estimate ──────────────────────────────────────────────────────────────────────────────────────────────────────

describe('phase 2 cost estimate', () => {
  const usage = (input: number, output: number) => ({ input, output, cache_read: 0, cache_write: 0, requests: 1 });
  const smoke = (): Array<any> => {
    const out: any[] = [];
    for (const arm of ['A', 'B', 'C', 'D']) for (const model of ['claude-opus-5-5', 'gpt-6.1-sol', 'particle-1']) {
      const key = ['paraphrase', 't1', arm, model].join('|');
      out.push({ kind: 'answer', key, arm, model, roles: { answer: { usage: usage(1000, 500) }, ...(arm === 'C' ? { summariser: { usage: usage(4000, 500) } } : {}) } });
      out.push({ kind: 'judge', key, judge: judgeFor(model), usage: usage(2000, 500) });
      if (model === 'particle-1' && arm !== 'A') out.push({ kind: 'judge2', key, judge: 'claude-opus-5-5', usage: usage(2000, 500) });
    }
    return out;
  };
  const labelled = (output = 1500) => smoke().flatMap(r => (r.kind !== 'answer' ? [] : [r, ...LABELLERS.map(l => ({ kind: 'label', key: r.key, judge: l, usage: usage(2000, output) }))]));
  test('shows each judge on its own line, projects the judge check under its cap, and refuses a smoke judged by another model', () => {
    const e = estimateCost(smoke(), 2000, 2000, 100, 2, 360, undefined, undefined, labelled());
    expect(Object.keys(e.judge_per_task_form_usd).sort()).toEqual(['claude-opus-5-5', 'gpt-6-astra']);
    expect(e.judge_per_task_form_usd['gpt-6-astra']).toBeCloseTo(8 * (2000 * 10 + 500 * 50) / 1e6, 2);
    expect(e.judge_check_labels_per_task_usd).toBeCloseTo(12 * ((2000 * 10 + 1500 * 50) + (2000 * 4 + 1500 * 20)) / 1e6, 2);
    expect(e.judge_check_tasks).toBe(20);
    expect(e.judge_check_usd!).toBeCloseTo(20 * (e.per_task_form_usd + e.judge_check_labels_per_task_usd!), 0);
    expect(e.passed).toBe(true);
    expect(estimateCost(smoke(), 2000, 2000, 100, 2, 360, undefined, undefined, null).judge_check_usd).toBeNull();
    expect(estimateCost(smoke(), 2000, 2000, 100, 2, 360, undefined, undefined, labelled(400_000)).passed).toBe(false);
    expect(() => estimateCost(smoke().map(r => (r.kind === 'judge' && r.judge === 'gpt-6-astra' ? { ...r, judge: 'gpt-6.1-sol' } : r)), 2000, 2000, 100, 2, 360)).toThrow('judged by another model');
  });
  test('scales page-reading input by the page-size ratio and applies the 75% paraphrase gate', () => {
    const same = estimateCost(smoke(), 2000, 2000, 100, 2, 360);
    expect(same.page_factor).toEqual({ tool_result: 1, paste: 1, judge: 1 });
    expect(same.passed).toBe(true);
    const big = estimateCost(smoke(), 2000, 8000, 100, 2, 360);
    expect(big.page_factor).toEqual({ tool_result: 4, paste: 4, judge: 4 });
    expect(big.total_usd).toBeGreaterThan(same.total_usd);
    expect(estimateCost(smoke(), 2000, 2000, 100_000, 2, 360).passed).toBe(false);
    expect(() => estimateCost(smoke().filter(r => !(r.kind === 'answer' && r.arm === 'D')), 2000, 2000, 100, 2, 360)).toThrow('no episode for arm D');
  });
  test('spread takes tasks across the five types in turn', () => {
    expect(spread(fixtureTasks, 5).map(t => t.type)).toEqual(['identifier', 'error_string', 'time_window', 'cross_source', 'topic']);
  });
});

// ─── Judge check (R78) ─────────────────────────────────────────────────────────────────────────────────────────────

describe('phase 2 judge check (R78)', () => {
  const at = '2026-11-08T00:00:00.000Z', later = '2026-11-08T00:00:01.000Z';
  const zero = { input: 0, output: 0, cache_read: 0, cache_write: 0, requests: 0 };
  const answer = (task: string, arm: string, model: string): any => ({ kind: 'answer', key: ['paraphrase', task, arm, model].join('|'), task, form: 'paraphrase', arm, model, attempt: 1, status: 'answered', answer: '', cited: [], exposure: { tool_calls: 0, searched: false, gold_seen: false, gold_opened: false, gold_cited: false, summary_gold_cited: null, pasted_gold: null }, stages: [], meta_missing: 0, ai_refused: [], roles: {}, snapshots: [], slugs_seen: [], ms: 1, at, error: null });
  const verdict = (kind: string, key: string, judge: string, correct: boolean, status = 'ok'): any => ({ kind, key, judge, judge_version: judge + '-2026-10-01', effort: kind === 'label' ? 'high' : 'medium', status, verdict: null, derived: status === 'ok' ? { correct, partial: false, contradicted: false, abstained: false, grounded: true, citations: 1, supported: 1 } : null, usd: 0, usage: zero, ms: 1, at: later });
  /** n answers by model on arm: rows 0..4 split the labellers; of the rest, the first `bad` are bad; the counted judge misses `missed` bad and fails `failed` good. */
  const rows = (model: string, arm: string, n: number, bad: number, missed: number, failed: number, from = 0) => Array.from({ length: n }, (_, k) => {
    const i = k + from, a = answer('t' + i, arm, model);
    const split = k < 5, good = !split && k - 5 >= bad;
    const judge = split ? true : good ? k - 5 - bad >= failed : k - 5 < missed;
    return [a, verdict('judge', a.key, judgeFor(model), judge), verdict('label', a.key, 'gpt-6-astra', split ? k % 2 === 0 : good), verdict('label', a.key, 'claude-opus-5-5', split ? k % 2 === 1 : good)];
  }).flat();
  const both = (n = 60) => [...rows('claude-opus-5-5', 'B', n, 25, 2, 1), ...rows('gpt-6.1-sol', 'B', n, 25, 0, 0)];

  test('measures each counted judge against the labels both labellers agree on: catches, false fails and kappa', () => {
    const c = judgeCheck(both());
    expect(c.schema).toBe(JUDGE_CHECK_SCHEMA);
    expect(c.passed).toBe(true);
    const astra = (c.judges as any)['gpt-6-astra'];
    expect(astra.answer_models).toEqual(['claude-opus-5-5', 'particle-1']);
    expect(astra.correct).toMatchObject({ n_rows: 60, unusable: 0, n_labelled: 55, n_bad: 25, n_good: 30, caught: 23, false_fails: 1, catch_rate: 0.92, false_fail_rate: 0.0333, passed: true });
    expect(astra.correct.kappa).toBeCloseTo(0.8897, 3);
    expect(astra.correct.labeller_kappa).toBeGreaterThan(0.6);
    expect(astra.by_model['particle-1'].correct.n_rows).toBe(0);
    expect((c.judges as any)['claude-opus-5-5'].correct).toMatchObject({ n_labelled: 55, caught: 25, false_fails: 0, kappa: 1 });
    expect(c.versions['gpt-6-astra']!.versions).toEqual(['gpt-6-astra-2026-10-01']);
    expect(() => validateTaskScorecard(c)).not.toThrow();
  });

  test('fewer than 40 labels, a judge kappa under 0.6 or labellers that disagree fail; A is left out of correct_grounded', () => {
    expect(judgeCheck([...rows('claude-opus-5-5', 'B', 44, 20, 0, 0), ...rows('gpt-6.1-sol', 'B', 60, 25, 0, 0)]).passed).toBe(false);
    const weak = judgeCheck([...rows('claude-opus-5-5', 'B', 60, 25, 12, 10), ...rows('gpt-6.1-sol', 'B', 60, 25, 0, 0)]);
    expect([(weak.judges as any)['gpt-6-astra'].correct.kappa < 0.6, weak.passed]).toEqual([true, false]);
    const split = both().map(r => (r.kind === 'label' && r.judge === 'claude-opus-5-5' && Number(r.key.split('|')[1].slice(1)) % 3 === 0 ? { ...r, derived: { ...r.derived, correct: !r.derived.correct } } : r));
    expect(judgeCheck(split).passed).toBe(false);
    const withA = judgeCheck([...both(), ...rows('claude-opus-5-5', 'A', 10, 5, 0, 0, 100)]);
    expect([(withA.judges as any)['gpt-6-astra'].correct.n_rows, (withA.judges as any)['gpt-6-astra'].correct_grounded.n_rows]).toEqual([70, 60]);
    const errored = both().map((r, i) => (i === 0 ? r : i === 1 ? { ...r, status: 'judge_error', derived: null } : r));
    expect((judgeCheck(errored).judges as any)['gpt-6-astra'].correct.unusable).toBe(1);
  });

  test('a counted run needs a passing judge check for its task file and harness, or GBEV-3\'s waiver', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lr2-jc-'));
    const write = (c: unknown) => { const p = join(dir, 'judge-check.json'); writeFileSync(p, JSON.stringify(c)); return p; };
    const models = ['claude-opus-5-5', 'gpt-6.1-sol', 'particle-1'], arms = ['A', 'B', 'C', 'D'], need = { models, arms };
    const good = { schema: JUDGE_CHECK_SCHEMA, passed: true, stop: null, complete: true, n_tasks_checked: 20, tasks_sha256: createHash('sha256').update(fixtureText).digest('hex'), run: { harness_digest: harnessDigest(), control: false, models, arms }, judges: {} };
    try {
      expect(await abortCode(() => readJudgeCheck(null, fixtureText, null, need))).toBe('LR_JUDGE_CHECK');
      expect(readJudgeCheck(write(good), fixtureText, null, need)).toMatchObject({ passed: true, waiver: null });
      expect(await abortCode(() => readJudgeCheck(write({ ...good, tasks_sha256: '0'.repeat(64) }), fixtureText, null, need))).toBe('LR_JUDGE_CHECK');
      expect(await abortCode(() => readJudgeCheck(write({ ...good, run: { ...good.run, harness_digest: '0'.repeat(64) } }), fixtureText, null, need))).toBe('LR_JUDGE_CHECK');
      expect(await abortCode(() => readJudgeCheck(write({ ...good, run: { ...good.run, control: true } }), fixtureText, null, need))).toBe('LR_JUDGE_CHECK');
      expect(await abortCode(() => readJudgeCheck(write({ ...good, passed: false }), fixtureText, null, need))).toBe('LR_JUDGE_CHECK');
      expect(await abortCode(() => readJudgeCheck(write({ ...good, passed: false }), fixtureText, 'not a note', need))).toBe('LR_JUDGE_CHECK');
      expect(readJudgeCheck(write({ ...good, passed: false }), fixtureText, 'gbev3-waiver-1', need)).toMatchObject({ passed: false, waiver: 'gbev3-waiver-1' });
      for (const partial of [{ ...good, stop: 'LR_CAP_STOP' }, { ...good, complete: false }, { ...good, n_tasks_checked: 19 }, { ...good, run: { ...good.run, models: models.slice(0, 2) } }, { ...good, run: { ...good.run, arms: ['A', 'B', 'D'] } }]) {
        expect(await abortCode(() => readJudgeCheck(write(partial), fixtureText, 'gbev3-waiver-1', need))).toBe('LR_JUDGE_CHECK');
      }
      expect(readJudgeCheck(write(good), fixtureText, null, { models: ['claude-opus-5-5'], arms: ['A', 'B'] })).toMatchObject({ passed: true });
      const freezePath = join(dir, 'freeze.json');
      writeFileSync(freezePath, JSON.stringify({ schema: 'live-recall-task-freeze/v1', tasks_sha256: good.tasks_sha256 }));
      const counted = { out: join(dir, 'counted'), gut, fixture: false, tasksPath: FIXTURE_TASKS, freezePath, databaseUrlEnv: 'UNUSED', forms: ['paraphrase'] as any, arms: arms as any, models, limit: null, concurrency: 1, resume: false, windowNote: null, paid: {} as Paid };
      expect(await abortCode(() => runTaskSet({ ...counted, judgeCheckPath: null }, () => {}))).toBe('LR_JUDGE_CHECK');
      expect(await abortCode(() => runTaskSet({ ...counted, judgeCheckPath: write({ ...good, run: { ...good.run, models: models.slice(0, 2) } }) }, () => {}))).toBe('LR_JUDGE_CHECK');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('comparisons count the tasks that got worse and read an interval spanning zero as no measurable difference', () => {
    const tasks = Array.from({ length: 30 }, (_, i) => ({ id: 't' + i, type: 'topic', gold_found_by: 'unknown' })) as any;
    const scorecard = (aRight: (i: number) => boolean, bRight: (i: number) => boolean) => buildTaskScorecard({
      tasks, forms: ['paraphrase'], arms: ['A', 'B'], models: ['claude-opus-5-5'], identity: {}, stop: null, ledger_usd: null, audit: null,
      records: tasks.flatMap((t: any, i: number) => [answer(t.id, 'A', 'claude-opus-5-5'), verdict('judge', ['paraphrase', t.id, 'A', 'claude-opus-5-5'].join('|'), 'gpt-6-astra', aRight(i)), answer(t.id, 'B', 'claude-opus-5-5'), verdict('judge', ['paraphrase', t.id, 'B', 'claude-opus-5-5'].join('|'), 'gpt-6-astra', bRight(i))]),
      task_summary: { submitted: 30, kept_at_freeze: 30, dropped_unreachable: 0, gold_missing_at_run: 0, sha_prefix: '0'.repeat(12), n_frozen: 30 },
      custody: { readonly_verified_start: true, readonly_verified_end: true, guard_refusals: {} },
    });
    const cards = (aRight: (i: number) => boolean, bRight: (i: number) => boolean) => scorecard(aRight, bRight).comparisons;
    const card = (aRight: (i: number) => boolean, bRight: (i: number) => boolean) => cards(aRight, bRight).find(c => c.id === 'p1_b_vs_a_opus')!;
    expect(card(i => i < 3, i => i >= 2)).toMatchObject({ worse_tasks: 2, reading: 'b_higher' });
    expect(card(i => i < 15, i => i >= 15)).toMatchObject({ worse_tasks: 15, reading: 'no_measurable_difference' });
    expect(card(i => i >= 2, i => i < 3)).toMatchObject({ reading: 'b_lower' });
    const six = cards(i => i < 10, i => i < 16);
    const primary = six.find(c => c.id === 'p1_b_vs_a_opus')!, descriptive = six.find(c => !c.primary && c.a === 'A' && c.b === 'B' && c.metric === 'correct' && c.form === 'paraphrase')!;
    expect([primary.ci95![0] > 0, primary.p_two_sided! < 0.05, primary.p_holm! >= 0.05, primary.reading]).toEqual([true, true, true, 'not_significant_after_correction']);
    expect([descriptive.ci95![0] > 0, descriptive.reading]).toEqual([true, 'b_higher']);
    const md = renderTaskMarkdown(scorecard(i => i < 10, i => i < 16)).split('\n');
    expect(md.find(l => l.startsWith('| p1_b_vs_a_opus '))).toContain('not significant after correcting for multiple comparisons');
    expect(md.find(l => l.startsWith('| ' + descriptive.id + ' '))).toContain('(a primary: read it above, with Holm)');
  });

  test('the scorecard splits the primaries by task origin, descriptive only, without Holm', () => {
    const tasks = Array.from({ length: 30 }, (_, i) => ({ id: 't' + i, type: i < 20 ? 'topic' : 'cross_source', source_question: i < 10 ? 'q' + i : null, gold_found_by: 'unknown', ...(i >= 20 ? { replacement: true } : {}) })) as any;
    const card = buildTaskScorecard({
      tasks, forms: ['paraphrase'], arms: ['A', 'B'], models: ['claude-opus-5-5'], identity: {}, stop: null, ledger_usd: null, audit: null,
      records: tasks.flatMap((t: any, i: number) => [answer(t.id, 'A', 'claude-opus-5-5'), verdict('judge', ['paraphrase', t.id, 'A', 'claude-opus-5-5'].join('|'), 'gpt-6-astra', i < 5), answer(t.id, 'B', 'claude-opus-5-5'), verdict('judge', ['paraphrase', t.id, 'B', 'claude-opus-5-5'].join('|'), 'gpt-6-astra', i < 20)]),
      task_summary: { submitted: 30, kept_at_freeze: 30, dropped_unreachable: 0, gold_missing_at_run: 0, sha_prefix: '0'.repeat(12), n_frozen: 30 },
      custody: { readonly_verified_start: true, readonly_verified_end: true, guard_refusals: {} },
    });
    expect(() => validateTaskScorecard(card)).not.toThrow();
    const { original: old, replacement: fresh } = card.by_origin as any;
    expect([old.n_tasks, old.by_type.topic, old.by_type.cross_source, fresh.n_tasks, fresh.by_type.cross_source]).toEqual([20, 20, 0, 10, 10]);
    const p1 = (g: any) => g.comparisons.find((c: any) => c.id === 'p1_b_vs_a_opus');
    expect([p1(old).n_pairs, p1(old).mean_a, p1(old).mean_b, p1(old).primary, p1(old).p_holm]).toEqual([20, 0.25, 1, null, null]);
    expect([p1(fresh).n_pairs, p1(fresh).mean_a, p1(fresh).mean_b, p1(fresh).delta, p1(fresh).reading]).toEqual([10, 0, 0, 0, 'no_measurable_difference']);
    expect(card.comparisons.find(c => c.id === 'p1_b_vs_a_opus')!.n_pairs).toBe(30);
    const md = renderTaskMarkdown(card).split('\n');
    expect(md).toContain('## Original tasks against replacement tasks (descriptive)');
    expect(md).toContain('Replacement tasks (written after the first freeze): 10 tasks (identifier 0, error_string 0, time_window 0, cross_source 10, topic 0).');
    expect(md.find(l => l.startsWith('| p1_b_vs_a_opus (original) '))).toContain('| 20 | 20 | 25.0 | 100.0 |');
  });

  test('the public scorecard drops the cap fields, the cost totals and each cell\'s spend, and keeps cost per correct answer', () => {
    const tasks = Array.from({ length: 10 }, (_, i) => ({ id: 't' + i, type: 'topic', gold_found_by: 'unknown' })) as any;
    const card = buildTaskScorecard({
      tasks, forms: ['paraphrase'], arms: ['A', 'B'], models: ['claude-opus-5-5'], identity: { budget_usd: 10, final_cap_usd: 12, cap_extensions: 1, effort: 'medium' }, stop: null, ledger_usd: 1.25, audit: null,
      records: tasks.flatMap((t: any, i: number) => [answer(t.id, 'A', 'claude-opus-5-5'), verdict('judge', ['paraphrase', t.id, 'A', 'claude-opus-5-5'].join('|'), 'gpt-6-astra', i < 2), answer(t.id, 'B', 'claude-opus-5-5'), verdict('judge', ['paraphrase', t.id, 'B', 'claude-opus-5-5'].join('|'), 'gpt-6-astra', i < 8)]),
      task_summary: { submitted: 10, kept_at_freeze: 10, dropped_unreachable: 0, gold_missing_at_run: 0, sha_prefix: '0'.repeat(12), n_frozen: 10 },
      custody: { readonly_verified_start: true, readonly_verified_end: true, guard_refusals: {} },
    });
    const pub = redactTaskScorecard(card), json = JSON.stringify(pub);
    expect(() => validateTaskScorecard(pub)).not.toThrow();
    for (const k of ['budget_usd', 'final_cap_usd', 'cap_extensions', 'ledger_usd', 'model_calls_usd', 'cost_usd']) expect(json).not.toContain('"' + k + '"');
    expect([(pub as any).cost, (pub as any).run.effort, 'answer_cost_per_correct_usd' in (pub as any).cells.paraphrase.B['claude-opus-5-5']]).toEqual([undefined, 'medium', true]);
    expect([(card.run as any).budget_usd, card.cost.ledger_usd]).toEqual([10, 1.25]);
    expect(() => redactTaskScorecard({ ...card, judge_check: { label_usd: 1 } })).toThrow('spend left in the public scorecard at $.judge_check.label_usd');
    const full = renderTaskMarkdown(card), md = redactTaskMarkdown(full).split('\n');
    expect(full).toContain('Ledger total $1.2500');
    expect([md[2], md.includes('## Judges'), md.includes('## Judges and cost'), md.some(l => l.startsWith('Model calls '))]).toEqual([PUBLIC_NOTE, true, false, false]);
    expect(md.find(l => l.startsWith('| Form | Arm | Model |'))).toBe('| Form | Arm | Model | Counted | Excluded | Correct % | Grounded % | Abstained % | Confidently wrong % | Gold seen / opened / cited |');
    expect(() => redactTaskMarkdown(full + '\nTotal $3.0000')).toThrow('a dollar figure is left outside the cost-per-correct table');
  });

  test('redact-scorecard strips private grep export metadata, spend/caps, and legacy Wintermute labels; task-scorecard names actual evaluated arms and Owner audit', () => {
    const tasks = Array.from({ length: 6 }, (_, i) => ({ id: 't' + i, type: 'topic', gold_found_by: 'unknown' })) as any;
    const mkCard = (arms: ('A' | 'B' | 'C' | 'D' | 'grep')[]) => buildTaskScorecard({
      tasks, forms: ['paraphrase'], arms, models: ['claude-opus-5-5', 'particle-1'],
      identity: { budget_usd: 150, final_cap_usd: 150, cap_extensions: 0, effort: 'medium', arms, models: ['claude-opus-5-5', 'particle-1'] },
      stop: null, ledger_usd: 12.34, audit: null,
      records: tasks.flatMap((t: any) => arms.flatMap(arm => ['claude-opus-5-5', 'particle-1'].flatMap(m => [
        answer(t.id, arm, m),
        verdict('judge', ['paraphrase', t.id, arm, m].join('|'), 'gpt-6-astra', true),
      ]))),
      task_summary: { submitted: 6, kept_at_freeze: 6, dropped_unreachable: 0, gold_missing_at_run: 0, sha_prefix: '0'.repeat(12), n_frozen: 6 },
      custody: { readonly_verified_start: true, readonly_verified_end: true, guard_refusals: { insert: 3 }, export_file_count: 42, export_bytes: 98765, export_sha256: 'a'.repeat(64), export_deleted: true },
    });

    const grepCard = mkCard(['grep']);
    const grepWithTopCopy = { ...grepCard, export_file_count: 42, export_bytes: 98765, export_sha256: 'a'.repeat(64) };
    const pub = redactTaskScorecard(grepWithTopCopy);
    const pubJson = JSON.stringify(pub);
    expect(() => validateTaskScorecard(pub)).not.toThrow();
    for (const k of ['export_file_count', 'export_bytes', 'export_sha256', 'budget_usd', 'final_cap_usd', 'cap_extensions', 'ledger_usd', 'model_calls_usd', 'cost_usd']) {
      expect(pubJson).not.toContain('"' + k + '"');
    }
    expect(pub.custody.export_deleted).toBe(true);
    expect(pubJson.toLowerCase()).not.toContain('wintermute');
    expect(() => redactTaskScorecard({ ...grepCard, judge_check: { export_file_count: 1 } })).toThrow('private export metadata left in the public scorecard');
    expect(() => redactTaskScorecard({ ...grepCard, judge_check: { note: 'Wintermute' } })).toThrow('box name left in the public scorecard');

    const fullMd = renderTaskMarkdown(grepCard);
    expect(fullMd).toContain('Second judge (claude-opus-5-5 on particle-1 rows of grep, paraphrase):');
    expect(fullMd).toContain('Owner audit: not run.');
    expect(fullMd.toLowerCase()).not.toContain('wintermute');
    expect(fullMd).toContain('grep export 42 files (98765 bytes, sha256 aaaaaaaaaaaa, deleted true)');

    const pubMd = redactTaskMarkdown(fullMd, pub);
    expect(pubMd).toContain('Second judge (claude-opus-5-5 on particle-1 rows of grep, paraphrase):');
    expect(pubMd).toContain('Owner audit: not run.');
    expect(pubMd).toContain('Custody: read-only verified at start true, at end true; guard refusals {"insert":3}; AI refusals {}; grep export deleted true.');
    for (const forbidden of ['42 files', '98765 bytes', 'aaaaaaaaaaaa', 'export_file_count', 'export_bytes', 'export_sha256', 'Wintermute', 'wintermute', '$12.3400']) {
      expect(pubMd).not.toContain(forbidden);
    }
    // Redacting an already-public markdown is idempotent and matches rendering from the redacted JSON.
    expect(redactTaskMarkdown(pubMd, pub)).toBe(pubMd);
    expect(redactTaskMarkdown(renderTaskMarkdown(pub), pub)).toBe(pubMd);

    // Legacy box markdown carrying "B, C and D" and "Wintermute audit:" is scrubbed cleanly.
    const legacyMd = fullMd
      .replace('on particle-1 rows of grep, paraphrase', 'on particle-1 rows of B, C and D, paraphrase')
      .replace('Owner audit: not run.', 'Wintermute audit: not run.');
    expect(redactTaskMarkdown(legacyMd, pub)).toBe(pubMd);

    // Second-judge arm formatting matches every combination of evaluated arms, and prints "not run" when no eligible rows exist.
    expect(renderTaskMarkdown(mkCard(['A', 'B', 'C', 'D']))).toContain('on particle-1 rows of B, C and D, paraphrase');
    expect(renderTaskMarkdown(mkCard(['B', 'grep']))).toContain('on particle-1 rows of B and grep, paraphrase');
    expect(renderTaskMarkdown(mkCard(['A']))).toContain('Second judge: not run. Owner audit: not run.');
    const exactOnly = buildTaskScorecard({
      tasks, forms: ['exact'], arms: ['grep'], models: ['claude-opus-5-5', 'particle-1'],
      identity: { forms: ['exact'], arms: ['grep'], models: ['claude-opus-5-5', 'particle-1'], second_judge_model: 'claude-opus-5-5' },
      stop: null, ledger_usd: 1, audit: null,
      records: [answer(tasks[0]!.id, 'grep', 'particle-1')],
      task_summary: { submitted: 1, kept_at_freeze: 1, dropped_unreachable: 0, gold_missing_at_run: 0, sha_prefix: '0'.repeat(12), n_frozen: 1 },
      custody: { readonly_verified_start: true, readonly_verified_end: true, guard_refusals: {} },
    });
    expect(renderTaskMarkdown(exactOnly)).toContain('Second judge: not run. Owner audit: not run.');
    const opusOnly = buildTaskScorecard({
      tasks, forms: ['paraphrase'], arms: ['grep'], models: ['claude-opus-5-5'],
      identity: { forms: ['paraphrase'], arms: ['grep'], models: ['claude-opus-5-5'], second_judge_model: 'claude-opus-5-5' },
      stop: null, ledger_usd: 1, audit: null,
      records: [answer(tasks[0]!.id, 'grep', 'claude-opus-5-5')],
      task_summary: { submitted: 1, kept_at_freeze: 1, dropped_unreachable: 0, gold_missing_at_run: 0, sha_prefix: '0'.repeat(12), n_frozen: 1 },
      custody: { readonly_verified_start: true, readonly_verified_end: true, guard_refusals: {} },
    });
    expect(renderTaskMarkdown(opusOnly)).toContain('Second judge: not run. Owner audit: not run.');

    // File-level CLI entrypoint accepts full legacy-rendered scorecards (cost present + Wintermute/B,C,D labels),
    // accepts already-redacted public pairs idempotently, and rejects tampered Markdown on both cost-present and cost-absent inputs.
    const tmp = mkdtempSync(join(tmpdir(), 'lr-redact-cli-'));
    try {
      const fullJsonPath = join(tmp, 'full.json');
      const legacyMdPath = join(tmp, 'legacy.md');
      const out1 = join(tmp, 'out1');
      writeFileSync(fullJsonPath, JSON.stringify(grepCard, null, 2) + '\n');
      writeFileSync(legacyMdPath, legacyMd);
      const shas1 = redactScorecardFiles(fullJsonPath, legacyMdPath, out1);
      expect(readFileSync(join(out1, 'scorecard.md'), 'utf8')).toBe(pubMd);
      expect(JSON.parse(readFileSync(join(out1, 'scorecard.json'), 'utf8'))).toEqual(pub);

      // Re-running on the already-redacted public pair is byte-identical.
      const out2 = join(tmp, 'out2');
      const shas2 = redactScorecardFiles(join(out1, 'scorecard.json'), join(out1, 'scorecard.md'), out2);
      expect(shas2.publicJsonSha).toBe(shas1.publicJsonSha);
      expect(shas2.publicMdSha).toBe(shas1.publicMdSha);

      // Tampering a metric fails closed on BOTH cost-present and cost-absent inputs.
      const tamperedFullMd = join(tmp, 'tampered-full.md');
      writeFileSync(tamperedFullMd, legacyMd.replace('100.0', '99.9'));
      expect(() => redactScorecardFiles(fullJsonPath, tamperedFullMd, join(tmp, 'out-bad1'))).toThrow('not what this repository renders');

      const tamperedPubMd = join(tmp, 'tampered-pub.md');
      writeFileSync(tamperedPubMd, pubMd.replace('100.0', '99.9'));
      expect(() => redactScorecardFiles(join(out1, 'scorecard.json'), tamperedPubMd, join(tmp, 'out-bad2'))).toThrow('not what this repository renders');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('tasks that share a gold page are one resampling unit in every interval and p-value', () => {
    const ids = Array.from({ length: 20 }, (_, i) => 't' + String(i).padStart(2, '0'));
    const tasks = ids.map((id, i) => ({ id, type: 'cross_source', source_question: null, gold_pages: i < 10 ? ['media/m' + i, 'civic/shared-' + Math.floor(i / 2)] : ['media/m' + i], gold_found_by: 'unknown' })) as any;
    const clusters = goldClusters(tasks);
    expect([clusters.get('t00'), clusters.get('t01'), clusters.get('t02'), clusters.get('t03'), clusters.get('t10')]).toEqual(['t00', 't00', 't02', 't02', 't10']);
    expect(goldClusterSummary(tasks)).toEqual({ n: 15, shared: [2, 2, 2, 2, 2] });
    expect(goldClusters([{ id: 'b', gold_pages: ['x'] }, { id: 'c', gold_pages: ['x', 'y'] }, { id: 'a', gold_pages: ['y'] }] as any)).toEqual(new Map([['b', 'a'], ['c', 'a'], ['a', 'a']]));
    const build = (aRight: (i: number) => boolean, bRight: (i: number) => boolean) => buildTaskScorecard({
      tasks, forms: ['paraphrase'], arms: ['A', 'B'], models: ['claude-opus-5-5'], identity: {}, stop: null, ledger_usd: null, audit: null,
      records: tasks.flatMap((t: any, i: number) => [answer(t.id, 'A', 'claude-opus-5-5'), verdict('judge', ['paraphrase', t.id, 'A', 'claude-opus-5-5'].join('|'), 'gpt-6-astra', aRight(i)), answer(t.id, 'B', 'claude-opus-5-5'), verdict('judge', ['paraphrase', t.id, 'B', 'claude-opus-5-5'].join('|'), 'gpt-6-astra', bRight(i))]),
      task_summary: { submitted: 20, kept_at_freeze: 20, dropped_unreachable: 0, gold_missing_at_run: 0, sha_prefix: '0'.repeat(12), n_frozen: 20 },
      custody: { readonly_verified_start: true, readonly_verified_end: true, guard_refusals: {} },
    });
    const card = build(() => false, i => i < 10);
    expect(build(i => i === 1, i => i < 10 && i !== 1).comparisons.find(c => c.id === 'p1_b_vs_a_opus')!.worse_tasks).toBe(1);
    expect(() => validateTaskScorecard(card)).not.toThrow();
    const p1 = card.comparisons.find(c => c.id === 'p1_b_vs_a_opus')!;
    const pairs = (cluster: (id: string) => string) => ids.map((id, i) => ({ id: 'paraphrase|' + id, cluster: cluster(id), a: 0, b: i < 10 ? 1 : 0 }));
    const byGold = clusteredPairedDelta(pairs(id => clusters.get(id)!), { seed: SEED, draws: 10_000 });
    const byTask = clusteredPairedDelta(pairs(id => id), { seed: SEED, draws: 10_000 });
    const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
    expect(p1.ci95).toEqual(byGold.ci95!.map(r4));
    expect(p1.ci95).not.toEqual(byTask.ci95!.map(r4));
    expect([p1.mcnemar!.wins, p1.mcnemar!.p_two_sided, p1.p_two_sided]).toEqual([10, 0.002, 0.0625]);
    const bRate = (card.cells as any).paraphrase.B['claude-opus-5-5'].rates.correct;
    expect([bRate.k, bRate.n, bRate.point]).toEqual([10, 20, 0.5]);
    expect(bRate.ci95[1] - bRate.ci95[0]).toBeGreaterThan(0.45);
    expect([card.tasks.gold_clusters, card.tasks.mdd_primaries]).toEqual([{ n: 15, shared: [2, 2, 2, 2, 2] }, primaryMdd(15)]);
    expect(renderTaskMarkdown(card)).toContain('in 15 gold clusters (5 hold tasks that share a gold page, sizes 2, 2, 2, 2, 2)');
  });

  test('the exact sign-flip over gold clusters is exact McNemar when every cluster is one task', () => {
    for (let wins = 0; wins <= 14; wins++) for (let losses = 0; losses <= 14; losses++) {
      const pairs = [...Array(wins).fill([0, 1]), ...Array(losses).fill([1, 0]), [1, 1], [0, 0]].map(([a, b], i) => ({ id: 'x' + i, cluster: 'x' + i, a, b }));
      expect(exactClusterSignFlip(pairs.map(p => p.b - p.a))).toBe(exactMcNemar(pairs).p_two_sided);
    }
    expect(exactClusterSignFlip([2, 1])).toBe(0.5);
    expect(exactClusterSignFlip([2, -2, 0])).toBe(1);
  });

  test('a fixture judge check labels every answer with both labellers at effort high after its counted judge, with no second judge', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lr2-check-'));
    process.env.GBRAIN_AUDIT_DIR = dir;
    const providers = scriptedProviders(fixtureTasks);
    const paid = scriptedPaid(dir, providers.fetchImpl, 9);
    const out = join(dir, 'run');
    try {
      const r = await runTaskSet({ out, gut, fixture: true, tasksPath: FIXTURE_TASKS, freezePath: null, databaseUrlEnv: 'UNUSED', forms: ['paraphrase'], arms: ['A', 'B', 'C', 'D'], models: ['claude-opus-5-5', 'gpt-6.1-sol', 'particle-1'], limit: 2, concurrency: 2, resume: false, windowNote: null, paid, judgeCheck: true }, () => {});
      expect(r.result).toBe('complete');
      const records = loadRecords(join(out, 'records.local.jsonl')).records as any[];
      const answers = records.filter(x => x.kind === 'answer' && x.status === 'answered');
      expect(answers.length).toBe(24);
      expect(records.some(x => x.kind === 'judge2')).toBe(false);
      for (const a of answers) {
        const js = records.filter(x => x.kind !== 'answer' && x.key === a.key);
        expect(js.map(j => [j.kind, j.judge, j.effort, j.judge_version])).toEqual([['judge', judgeFor(a.model), 'medium', judgeFor(a.model)], ['label', judgeFor(a.model), 'high', judgeFor(a.model)], ...LABELLERS.filter(l => l !== judgeFor(a.model)).map(l => ['label', l, 'high', l])]);
      }
      const astraLabels = providers.sent.filter(s => s.wire === 'openai' && conversation('openai', s.body).system === JUDGE_SYSTEM && s.body.reasoning?.effort === 'high');
      expect(astraLabels.length).toBe(24);
      expect(astraLabels.every(s => s.body.store === false && s.body.model === 'gpt-6-astra')).toBe(true);
      const c = writeJudgeCheck(out);
      expect([c.passed, c.n_tasks_checked, c.run.control, c.cost.by_role_usd.label > 0]).toEqual([false, 2, true, true]);
      expect((c.judges as any)['gpt-6-astra'].correct.n_rows).toBe(16);
      expect([c.stop, c.run.models, c.run.arms, c.steps]).toEqual([null, ['claude-opus-5-5', 'gpt-6.1-sol', 'particle-1'], ['A', 'B', 'C', 'D'], [{ n_tasks: 2, labels: { 'gpt-6-astra': { correct: (c.judges as any)['gpt-6-astra'].correct.n_labelled, correct_grounded: (c.judges as any)['gpt-6-astra'].correct_grounded.n_labelled }, 'claude-opus-5-5': { correct: (c.judges as any)['claude-opus-5-5'].correct.n_labelled, correct_grounded: (c.judges as any)['claude-opus-5-5'].correct_grounded.n_labelled } } }]]);
      expect(c.truncation).toEqual({ 'gpt-6-astra': { medium: { rows: 16, truncated: 0, rate: 0 }, high: { rows: 24, truncated: 0, rate: 0 } }, 'claude-opus-5-5': { medium: { rows: 8, truncated: 0, rate: 0 }, high: { rows: 24, truncated: 0, rate: 0 } } });
      expect(c.run.truncation_waivers).toEqual([]);
      expect(c.complete).toBe(true);
      const path = join(out, 'records.local.jsonl'), full = readFileSync(path, 'utf8');
      const lines = full.trimEnd().split('\n');
      const lastLabel = lines.findLastIndex(l => JSON.parse(l).kind === 'label');
      writeFileSync(path, lines.filter((_, i) => i !== lastLabel).join('\n') + '\n');
      expect([writeJudgeCheck(out)].map(x => [x.complete, x.passed, x.n_tasks_checked])).toEqual([[false, false, 1]]);
      const someTask = JSON.parse(lines[0]!).task;
      writeFileSync(path, lines.filter(l => !(JSON.parse(l).kind === 'answer' && JSON.parse(l).task === someTask)).join('\n') + '\n');
      expect([writeJudgeCheck(out)].map(x => [x.complete, x.n_tasks_checked])).toEqual([[false, 1]]);
      writeFileSync(path, full);
      expect(writeJudgeCheck(out).complete).toBe(true);
      expect(records.filter(x => x.kind !== 'answer').every(x => x.max_output_tokens === 8192 && x.truncated === false)).toBe(true);
      expect([existsSync(join(out, 'scorecard.json')), existsSync(join(out, 'scorecard.md'))]).toEqual([false, false]);
      const text = readFileSync(join(out, 'judge-check.json'), 'utf8');
      for (const t of fixtureTasks) for (const x of [t.forms.paraphrase, t.gold_answer.text, ...t.gold_pages]) expect(text).not.toContain(x);
    } finally { paid.guard.uninstall(); paid.run.close({ finish: false }); rmSync(dir, { recursive: true, force: true }); }
  }, 120_000);

  test('a judge call cut off at the output cap is a judge_error marked truncated, with its cap, and the episode makes no second judge call', async () => {
    const task = fixtureTasks[0]!;
    const cut: Failure = (w, c) => (c.system !== JUDGE_SYSTEM ? undefined
      : w === 'anthropic' ? Response.json({ id: 'msg_cut', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Weighing the facts' }], stop_reason: 'max_tokens', usage: { input_tokens: 1000, output_tokens: 8192, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } })
      : Response.json({ id: 'resp_cut', object: 'response', model: 'gpt-6-astra', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [{ type: 'reasoning', id: 'rs_cut', encrypted_content: 'opaque', summary: [] }], usage: { input_tokens: 1000, output_tokens: 8192, input_tokens_details: { cached_tokens: 0 } } }));
    for (const model of ['claude-opus-5-5', 'gpt-6.1-sol']) {
      const rec = await guarded(() => undefined, ctx => runEpisode(ctx, task, 'paraphrase', 'A', model, 1));
      const { j, sent } = await guarded(cut, async (ctx, sent) => ({ j: await judgeEpisode(ctx, task, rec, judgeFor(model), 'judge'), sent: sent.filter(s => conversation(s.wire, s.body).system === JUDGE_SYSTEM && !JSON.stringify(s.body).includes(NUDGE)).length }));
      expect([model, j.status, j.truncated, j.max_output_tokens, sent]).toEqual([model, 'judge_error', true, 8192, 1]);
    }
    const ok = await guarded(() => undefined, async ctx => judgeEpisode(ctx, task, await runEpisode(ctx, task, 'paraphrase', 'A', 'claude-opus-5-5', 1), 'gpt-6-astra', 'judge'));
    expect([ok.status, ok.truncated, ok.max_output_tokens]).toEqual(['ok', false, 8192]);
  });

  test('truncation stops a judge model past 1% of its counted-judge calls at that effort: while judging over at least 100, at the end over all; labels never stop it; GBEV-3\'s waiver lifts what it covers', () => {
    const calls = (judge: string, n: number, cut: number, kind = 'judge'): any[] => Array.from({ length: n }, (_, i) => ({ ...verdict(kind, 'paraphrase|t' + i + '|B|claude-opus-5-5', judge, true), truncated: i < cut }));
    const code = (f: () => void) => { try { f(); return 'no abort'; } catch (e) { return e instanceof LiveRecallAbort ? e.code : String(e); } };
    expect([TRUNCATION_CAP, TRUNCATION_FLOOR]).toEqual([0.01, 100]);
    expect(code(() => checkTruncation(calls('gpt-6-astra', 50, 1)))).toBe('no abort');
    expect(code(() => checkTruncation(calls('gpt-6-astra', 50, 2)))).toBe('LR_JUDGE_TRUNCATED');
    expect(code(() => checkTruncation([...calls('gpt-6-astra', 300, 3), ...calls('claude-opus-5-5', 300, 0)]))).toBe('no abort');
    expect(code(() => checkTruncation([...calls('gpt-6-astra', 300, 0), ...calls('claude-opus-5-5', 300, 4)]))).toBe('LR_JUDGE_TRUNCATED');
    expect(code(() => checkTruncation(calls('gpt-6-astra', 50, 1), 1))).toBe('LR_JUDGE_TRUNCATED');
    expect(code(() => checkTruncation(calls('gpt-6-astra', 100, 1), 1))).toBe('no abort');
    expect(code(() => checkTruncation(calls('gpt-6-astra', 50, 10, 'label'), 1))).toBe('no abort');
    expect(code(() => checkTruncation([...calls('gpt-6-astra', 150, 0), ...calls('gpt-6-astra', 50, 2, 'label')], 1))).toBe('no abort');
    expect(code(() => checkTruncation(calls('gpt-6-astra', 50, 2), TRUNCATION_FLOOR, { 'gpt-6-astra': { medium: 2 } }))).toBe('no abort');
    expect(code(() => checkTruncation(calls('gpt-6-astra', 50, 4), TRUNCATION_FLOOR, { 'gpt-6-astra': { medium: 2 } }))).toBe('LR_JUDGE_TRUNCATED');
    expect(code(() => checkTruncation(calls('gpt-6-astra', 50, 2), TRUNCATION_FLOOR, { 'claude-opus-5-5': { medium: 2 } }))).toBe('LR_JUDGE_TRUNCATED');
    const w = truncationWaivers([], 'gbev3-trunc-1', [...calls('gpt-6-astra', 50, 2), ...calls('claude-opus-5-5', 50, 1), ...calls('gpt-6-astra', 50, 3, 'label')]);
    expect(w.map(x => [x.note, x.by, x.waived])).toEqual([['gbev3-trunc-1', 'agent:GBEV-3', { 'gpt-6-astra': { medium: 2 }, 'claude-opus-5-5': { medium: 1 } }]]);
    expect(truncationWaivers(w, null, [])).toEqual(w);
    expect(code(() => truncationWaivers([], 'not a note', calls('gpt-6-astra', 50, 2)))).toBe('LR_JUDGE_TRUNCATED');
    expect(code(() => truncationWaivers(w, 'gbev3-trunc-1', calls('gpt-6-astra', 50, 5)))).toBe('LR_JUDGE_TRUNCATED');
    expect(code(() => truncationWaivers([], 'gbev3-trunc-2', calls('gpt-6-astra', 200, 1)))).toBe('LR_JUDGE_TRUNCATED');
    expect(code(() => truncationWaivers(w, 'gbev3-trunc-2', [...calls('gpt-6-astra', 50, 2), ...calls('claude-opus-5-5', 50, 1)]))).toBe('LR_JUDGE_TRUNCATED');
    expect(truncationWaivers(w, 'gbev3-trunc-2', [...calls('gpt-6-astra', 50, 4), ...calls('claude-opus-5-5', 50, 1)]).map(x => x.waived)).toEqual([w[0]!.waived, { 'gpt-6-astra': { medium: 4 }, 'claude-opus-5-5': { medium: 1 } }]);
  });

  test('judge-check.json reports each judge model\'s truncation rate, and more than 1% fails the check', async () => {
    const cut = (n: number) => { let k = 0; return both().map(r => (r.kind === 'label' && r.judge === 'gpt-6-astra' && k++ < n ? { ...r, status: 'judge_error', derived: null, truncated: true } : r)); };
    const one = judgeCheck(cut(1)), two = judgeCheck(cut(2));
    expect(one.truncation['gpt-6-astra']).toEqual({ medium: { rows: 60, truncated: 0, rate: 0 }, high: { rows: 120, truncated: 1, rate: 0.0083 } });
    expect([one.passed, two.passed, two.truncation['gpt-6-astra']!.high!.rate]).toEqual([true, false, 0.0167]);
    expect(two.truncation['claude-opus-5-5']).toEqual({ medium: { rows: 60, truncated: 0, rate: 0 }, high: { rows: 120, truncated: 0, rate: 0 } });
    expect(() => validateTaskScorecard(two)).not.toThrow();
    const judgeCut = both().map((r, i) => (i === 1 ? { ...r, status: 'judge_error', derived: null, truncated: true } : r));
    expect([judgeCheck(judgeCut).truncation['gpt-6-astra']!.medium, judgeCheck(judgeCut).passed]).toEqual([{ rows: 60, truncated: 1, rate: 0.0167 }, false]);
    const redone = cut(2).filter(r => r.truncated).map(r => ({ ...verdict('label', r.key, r.judge, true), at: '2026-11-08T00:00:02.000Z' }));
    const rejudged = judgeCheck([...cut(2), ...redone]);
    expect([rejudged.truncation['gpt-6-astra']!.high, rejudged.passed]).toEqual([{ rows: 122, truncated: 2, rate: 0.0164 }, false]);
    const dir = mkdtempSync(join(tmpdir(), 'lr2-trunc-'));
    try {
      const path = join(dir, 'records.local.jsonl');
      const cutJudges = both().slice(0, 8).map((r, i) => (i === 1 || i === 5 ? { ...r, status: 'judge_error', derived: null, truncated: true } : r));
      writeFileSync(path, [...cutJudges.slice(0, 4), { ...verdict('judge', cutJudges[1].key, 'gpt-6-astra', true), at: '2026-11-08T00:00:02.000Z' }].map(r => JSON.stringify(r)).join('\n') + '\n');
      const store = new RecordStore(path);
      expect([store.calls.length, store.calls.filter(c => c.truncated).length]).toEqual([4, 1]);
      expect(() => checkTruncation(store.calls, 1)).toThrow();
      writeFileSync(path, cutJudges.map(r => JSON.stringify(r)).join('\n') + '\n');
      writeFileSync(join(dir, 'run.json'), '{}');
      writeFileSync(join(dir, 'cap-stop.json'), '{}');
      const paused = { out: dir, gut, fixture: false, tasksPath: FIXTURE_TASKS, freezePath: null, databaseUrlEnv: 'UNUSED', forms: ['paraphrase'] as any, arms: ['A'] as any, models: ['claude-opus-5-5'], limit: null, concurrency: 1, resume: true, windowNote: 'gbev3-ext-1', paid: {} as Paid };
      expect(await abortCode(() => runTaskSet(paused, () => {}))).toBe('LR_JUDGE_TRUNCATED');
      expect(await abortCode(() => judgeRunDir(dir, {} as Paid, () => {}, 'gbev3-ext-1'))).toBe('LR_JUDGE_TRUNCATED');
      expect(existsSync(join(dir, 'cap-stop.json'))).toBe(true);
      expect(await abortCode(() => runTaskSet({ ...paused, truncationWaiver: 'gbev3-trunc-1' }, () => {}))).not.toBe('LR_JUDGE_TRUNCATED');
      writeFileSync(join(dir, 'cap-stop.json'), '{}');
      expect(await abortCode(() => judgeRunDir(dir, {} as Paid, () => {}, 'gbev3-ext-1', 'gbev3-trunc-1'))).not.toBe('LR_JUDGE_TRUNCATED');
    } finally { rmSync(dir, { recursive: true, force: true }); }
    const waivers = [{ note: 'gbev3-trunc-1', by: 'agent:GBEV-3', at: '2026-11-08T00:00:03.000Z', waived: { 'gpt-6-astra': { medium: 2 } } }];
    const card = (identity: Record<string, unknown>) => buildTaskScorecard({
      tasks: [], forms: ['paraphrase'], arms: ['A', 'B'], models: ['claude-opus-5-5'], identity, stop: null, ledger_usd: null, audit: null, records: [],
      task_summary: { submitted: 0, kept_at_freeze: 0, dropped_unreachable: 0, gold_missing_at_run: 0, sha_prefix: '0'.repeat(12), n_frozen: 0 },
      custody: { readonly_verified_start: true, readonly_verified_end: true, guard_refusals: {} },
    });
    expect(() => validateTaskScorecard(card({ truncation_waivers: waivers }))).not.toThrow();
    expect(renderTaskMarkdown(card({ truncation_waivers: waivers }))).toContain('Truncation stop lifted by GBEV-3: gbev3-trunc-1');
    expect(await abortCode(() => validateTaskScorecard(card({ truncation_waivers: [{ ...waivers[0], note: 'a private sentence' }] })))).toBe('LR_CUSTODY_LEAK');
  });

  test('only a short label count extends the check: under 40 labels on either primary metric for any counted judge', () => {
    expect(labelsShort(judgeCheck(both()))).toBe(false);
    expect(labelsShort(judgeCheck([...rows('claude-opus-5-5', 'B', 44, 20, 0, 0), ...rows('gpt-6.1-sol', 'B', 60, 25, 0, 0)]))).toBe(true);
    expect(labelsShort(judgeCheck([...rows('claude-opus-5-5', 'B', 60, 25, 12, 10), ...rows('gpt-6.1-sol', 'B', 60, 25, 0, 0)]))).toBe(false);
  });

  test('the label floor adds frozen tasks ten at a time in one run directory, and judge-check.json lists every step; a fixture check runs once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lr2-floor-'));
    process.env.GBRAIN_AUDIT_DIR = dir;
    const providers = scriptedProviders(fixtureTasks);
    const paid = scriptedPaid(dir, providers.fetchImpl, 9);
    const out = join(dir, 'run');
    const lines: string[] = [];
    try {
      const opts = { out, gut, fixture: true, tasksPath: FIXTURE_TASKS, freezePath: null, databaseUrlEnv: 'UNUSED', forms: ['paraphrase'] as any, arms: ['B'] as any, models: ['claude-opus-5-5'], limit: 2, concurrency: 2, resume: false, windowNote: null, paid };
      const once = await runJudgeCheck({ ...opts, out: join(dir, 'once') }, () => {});
      expect([once.result, once.check!.steps.map(s => s.n_tasks)]).toEqual(['complete', [2]]);
      const { result, check } = await runJudgeCheck(opts, l => lines.push(l), true);
      expect(result).toBe('complete');
      const n = check!.n_tasks_checked;
      expect([n > 12, n <= fixtureTasks.length]).toEqual([true, true]);
      expect(check!.steps.map(s => s.n_tasks)).toEqual([2, 12, n]);
      expect(check!.steps.map(s => s.labels['gpt-6-astra']!.correct)).toEqual([2, 12, n]);
      expect(lines.filter(l => l.includes('adding frozen tasks up to'))).toHaveLength(2);
      const run = JSON.parse(readFileSync(join(out, 'run.json'), 'utf8'));
      expect([run.kept_ids.slice(0, 12), run.judge_check_steps]).toEqual([spread(fixtureTasks, 12).map(t => t.id), [2, 12, n]]);
      const answers = loadRecords(join(out, 'records.local.jsonl')).records.filter((x: any) => x.kind === 'answer');
      expect(answers).toHaveLength(n);
    } finally { paid.guard.uninstall(); paid.run.close({ finish: false }); rmSync(dir, { recursive: true, force: true }); }
  }, 120_000);
});

describe('phase 2 harness digest', () => {
  test('covers the cost path: every runtime import of the agent loop, the budget ledger and the usage parser', () => {
    const repo = resolve(import.meta.dir, '../..');
    for (const file of ['eval/runner/cat40/loop.ts', 'eval/runner/budget-ledger.ts', 'eval/runner/q1/usage.ts']) {
      expect(HARNESS_FILES).toContain(file);
      for (const m of readFileSync(join(repo, file), 'utf8').matchAll(/^import\s+(?!type\s)([^;]*?)\s+from\s+'((?:\.|gbrain\/)[^']+)'/gm)) {
        const names = m[1]!.trim();
        if (names.startsWith('{') && names.slice(1, -1).split(',').every(n => !n.trim() || n.trim().startsWith('type '))) continue;
        expect(HARNESS_FILES).toContain(relative(repo, Bun.resolveSync(m[2]!, dirname(join(repo, file)))));
      }
    }
  });
});
