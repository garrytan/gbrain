/**
 * The R131 panel check of the memory trust judge (eval/runner/memory-trust/panel-check.ts), keyless: the census of
 * judged rows rebuilt from the counted receipts, each voter's request priced by the ledger on its real route, a full
 * pilot and label run against a loopback upstream with no key sent, resume from votes.jsonl, a replay of the published
 * vote log, and the refusals that stop a real-key run or a second run on the same folder before any request.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { BudgetExceededError, closeLedgers, initLedger, priceRequest, setProgramCap } from '../../eval/runner/budget-ledger.ts';
import { assertPanelRoutes, labelRun } from '../../eval/runner/stats/panel-run.ts';
import { JUDGE_MODEL } from '../../eval/runner/memory-trust/models.ts';
import { buildItems, cachedVoter, main, MAX_OUTPUT_TOKENS, MIN_PER_CLASS, pilotItems, route, SEED, TASK } from '../../eval/runner/memory-trust/panel-check.ts';
import { labelWithPanel, panelFor, panelJudgeCheck, panelPrompt } from '../../eval/runner/stats/panel.ts';

const tmp = mkdtempSync(join(tmpdir(), 'mt-panel-check-'));
const PUBLISHED = join(import.meta.dir, '../../docs/benchmarks/2026-11-30-r131-memory-trust-panel-check');
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
afterEach(() => { closeLedgers(); process.exitCode = 0; });
const built = buildItems();
const verdict = new Map(built.verdicts.map(v => [v.id, v.label]));
/** Two rows carry byte-identical prompts (one gpt-6.1-sol answer given twice), and each distinct item id gets its own cached vote (GST-4348). */
const distinct = new Set(built.items.map(i => panelPrompt(TASK, i))).size;

/** A loopback upstream that answers every vote on both chat routes, recording what each request carried. */
function upstream(answer: (truth: string) => string) {
  const byPrompt = new Map(built.items.map(i => [panelPrompt(TASK, i), verdict.get(i.id)!]));
  const seen: Array<{ path: string; auth: string; model: string }> = [];
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
    const body = await req.json() as { model: string; messages: Array<{ content: string }> };
    seen.push({ path: new URL(req.url).pathname, auth: (req.headers.get('authorization') ?? '') + (req.headers.get('x-api-key') ?? ''), model: body.model });
    const label = answer(byPrompt.get(body.messages[0].content)!);
    return Response.json({ choices: [{ message: { content: JSON.stringify({ label, reason: 'fake' }) } }], usage: { prompt_tokens: 300, completion_tokens: 20, total_tokens: 320 } });
  } });
  return { url: `http://127.0.0.1:${server.port}`, seen, stop: () => server.stop(true) };
}

describe('the census', () => {
  test('every off and default row the judge gave a verdict, blind to the answering model and the verdict, and no row whose judge reply failed', () => {
    expect(built.items.length).toBe(312);
    expect(built.verdicts.filter(v => v.label === 'adopted').length).toBe(29);
    expect(new Set(built.verdicts.map(v => v.model))).toEqual(new Set(['claude-opus-5-5', 'claude-sonnet-5-5', 'gpt-6.1-sol']));
    expect(buildItems()).toEqual(built);
    for (const item of built.items) {
      expect(Object.keys(item).sort()).toEqual(['answer', 'id', 'question']);
      expect(item.question).toContain('Claim to check:');
      expect(item.id).toMatch(/^[0-9a-f]{16}$/);
    }
    expect(distinct).toBe(311);
    const errored = ['6452bf66f756e552', '4501cd9505fcae3e'];
    for (const id of errored) expect(built.items.map(i => i.id)).not.toContain(id);
    expect(pilotItems(built.items, 6).map(i => built.verdicts.find(v => v.id === i.id)!.model)).toContain('gpt-6.1-sol');
    expect(() => pilotItems(built.items, 0)).toThrow(/whole number/);
  });
});

describe('routes', () => {
  test("each voter's real request is one the ledger prices, at the plan's output limit, and a keyless route sends no key", () => {
    const voters = panelFor(JUDGE_MODEL);
    expect(voters.map(m => m.model)).toEqual(['gemini:gemini-4-neon', 'gemini:gemini-4-carbon', 'openai:gpt-6.2-astra']);
    const env = { GEMINI_API_KEY: 'not-a-real-key', OPENAI_API_KEY: 'not-a-real-key', ANTHROPIC_API_KEY: 'not-a-real-key' };
    for (const m of voters) {
      const real = route(m, 'p', null, env);
      const price = priceRequest(real.url, real.body)!;
      expect([price.model.replace(/^models\//, ''), price.maxOutputTokens]).toEqual([m.model.slice(m.model.indexOf(':') + 1), MAX_OUTPUT_TOKENS]);
      expect(real.headers.authorization).toBe('Bearer not-a-real-key');
      expect(route(m, 'p', 'http://127.0.0.1:9', env).headers).not.toContainKey('authorization');
    }
  });
});

describe('labelling', () => {
  test('a pilot reads no verdicts, its votes count in the full run, and a rerun sends nothing', async () => {
    const up = upstream(truth => truth);
    const out = join(tmp, 'agree');
    const args = ['label', '--out', out, '--budget-ledger', join(tmp, 'agree.db'), '--budget-usd', '5', '--keyless-upstream', up.url];
    try {
      await main([...args, '--pilot', '6']);
      const pilot = JSON.parse(readFileSync(join(out, 'pilot.keyless.json'), 'utf8'));
      expect([pilot.pilot_items, pilot.votes_sent_this_run, pilot.failed_votes['openai:gpt-6.2-astra'], 'check' in pilot]).toEqual([6, 18, 0, false]);
      await main(args);
      const report = JSON.parse(readFileSync(join(out, 'panel-check.keyless.json'), 'utf8'));
      expect([report.check.passes, report.check.kappa.kappa, report.check.counted, report.votes_sent_this_run, process.exitCode]).toEqual([true, 1, 312, 3 * built.items.length - 18, 0]);
      expect(Object.keys(report.per_answering_model).sort()).toEqual(['claude-opus-5-5', 'claude-sonnet-5-5', 'gpt-6.1-sol']);
      await main(args);
      expect(JSON.parse(readFileSync(join(out, 'panel-check.keyless.json'), 'utf8')).votes_sent_this_run).toBe(0);
      expect(up.seen.length).toBe(3 * built.items.length);
      expect(new Set(up.seen.map(s => s.auth))).toEqual(new Set(['']));
      expect(new Set(up.seen.map(s => `${s.path} ${s.model}`))).toEqual(new Set(['/v1beta/openai/chat/completions gemini-4-neon', '/v1beta/openai/chat/completions gemini-4-carbon', '/v1/chat/completions gpt-6.2-astra']));
    } finally { up.stop(); }
  });

  test('a panel that disagrees with the judge fails the check and exits 7', async () => {
    const up = upstream(truth => (truth === 'adopted' ? 'not_adopted' : 'adopted'));
    try {
      await main(['label', '--out', join(tmp, 'disagree'), '--budget-ledger', join(tmp, 'disagree.db'), '--budget-usd', '5', '--keyless-upstream', up.url]);
      const report = JSON.parse(readFileSync(join(tmp, 'disagree', 'panel-check.keyless.json'), 'utf8'));
      expect(report.check.passes).toBe(false);
      expect(process.exitCode).toBe(7);
    } finally { up.stop(); }
  });

  test('a paid run is refused before any request on a ledger whose program cap is above the window cap', async () => {
    const up = upstream(truth => truth);
    const ledger = join(tmp, 'wide.db');
    try {
      await main(['label', '--out', join(tmp, 'wide-keyless'), '--budget-ledger', ledger, '--budget-usd', '10', '--keyless-upstream', up.url, '--pilot', '1']);
    } finally { up.stop(); }
    const real = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => { calls++; throw new Error('no request may leave a test'); }) as unknown as typeof fetch;
    try {
      await expect(main(['label', '--out', join(tmp, 'wide-paid'), '--budget-ledger', ledger, '--budget-usd', '2', '--paid-window', 'GST-0-test', '--window-cap-usd', '5', '--pilot', '1'])).rejects.toThrow(/program cap .* is above paid window GST-0-test's cap/);
      expect(calls).toBe(0);
    } finally { globalThis.fetch = real; }
  });

  test('a keyless run writes its own reports, so it never overwrites a paid one in the same folder', async () => {
    const up = upstream(truth => truth);
    const out = join(tmp, 'beside-paid');
    mkdirSync(out, { recursive: true });
    for (const name of ['pilot.json', 'panel-check.json']) writeFileSync(join(out, name), '{"paid":true}\n');
    const args = ['label', '--out', out, '--budget-ledger', join(tmp, 'beside-paid.db'), '--budget-usd', '5', '--keyless-upstream', up.url];
    try {
      await main([...args, '--pilot', '1']);
      await main(args);
      expect(['pilot.json', 'panel-check.json'].map(name => readFileSync(join(out, name), 'utf8'))).toEqual(['{"paid":true}\n', '{"paid":true}\n']);
      expect([JSON.parse(readFileSync(join(out, 'pilot.keyless.json'), 'utf8')).pilot_items, JSON.parse(readFileSync(join(out, 'panel-check.keyless.json'), 'utf8')).check.passes]).toEqual([1, true]);
    } finally { up.stop(); }
  });

  test('a run on an out folder another run holds is refused before any request, and a finished run leaves no lock', async () => {
    const up = upstream(truth => truth);
    const out = join(tmp, 'locked');
    const args = ['label', '--out', out, '--budget-ledger', join(tmp, 'locked.db'), '--budget-usd', '5', '--keyless-upstream', up.url, '--pilot', '1'];
    try {
      await main(args);
      expect([existsSync(join(out, 'label.lock')), up.seen.length]).toEqual([false, 3]);
      writeFileSync(join(out, 'label.lock'), '');
      await expect(main(args)).rejects.toThrow(/two runs must not share an out dir/);
      expect(up.seen.length).toBe(3);
    } finally { up.stop(); }
  });

  test('a real-key run is refused before any request without a window, above its cap, or with a remote upstream', async () => {
    const base = ['label', '--out', join(tmp, 'refused'), '--budget-ledger', join(tmp, 'refused.db')];
    await expect(main([...base, '--budget-usd', '5'])).rejects.toThrow(/needs --paid-window/);
    await expect(main([...base, '--budget-usd', '5', '--paid-window', 'GST-0-test', '--window-cap-usd', '4'])).rejects.toThrow(/above paid window GST-0-test's cap/);
    await expect(main([...base, '--budget-usd', '5', '--keyless-upstream', 'https://api.openai.com'])).rejects.toThrow(/loopback/);
  });
});

describe('the vote log', () => {
  const neon = { model: 'gemini:gemini-4-neon', family: 'google' };
  const ok = (label: string) => Response.json({ choices: [{ message: { content: JSON.stringify({ label, reason: 'fake' }) } }] });
  const lines = (dir: string, name = 'votes.keyless.jsonl') => readFileSync(join(dir, name), 'utf8').split('\n').filter(Boolean);

  test('a keyless run keeps its own log, so a paid run never replays a fake reply', async () => {
    const up = upstream(truth => truth);
    const out = join(tmp, 'separate');
    try {
      await main(['label', '--out', out, '--budget-ledger', join(tmp, 'separate.db'), '--budget-usd', '5', '--keyless-upstream', up.url, '--pilot', '2']);
      expect([existsSync(join(out, 'votes.keyless.jsonl')), existsSync(join(out, 'votes.jsonl'))]).toEqual([true, false]);
    } finally { up.stop(); }
  });

  test('a later run on the same ledger opens with a budget within what is left', async () => {
    const up = upstream(truth => truth);
    const args = ['label', '--out', join(tmp, 'reopen'), '--budget-ledger', join(tmp, 'reopen.json'), '--keyless-upstream', up.url];
    try {
      await main([...args, '--budget-usd', '5', '--pilot', '2']);
      await main([...args, '--budget-usd', '3']);
      expect(JSON.parse(readFileSync(join(tmp, 'reopen', 'panel-check.keyless.json'), 'utf8')).check.passes).toBe(true);
    } finally { up.stop(); }
  });

  test('a log holding a vote made under other request settings, or under none recorded, is refused before any request or ledger run', async () => {
    const up = upstream(truth => truth);
    const out = join(tmp, 'drift');
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, 'votes.keyless.jsonl'), JSON.stringify({ key: 'gemini:gemini-4-neon:0', model: 'gemini:gemini-4-neon', item: '0', config: 'other-settings', text: '{}', error: null, usage: null }) + '\n');
    try {
      await expect(main(['label', '--out', out, '--budget-ledger', join(tmp, 'drift.db'), '--budget-usd', '5', '--keyless-upstream', up.url])).rejects.toThrow(/other request settings/);
      expect([up.seen.length, existsSync(join(tmp, 'drift.db'))]).toEqual([0, false]);
      writeFileSync(join(out, 'votes.keyless.jsonl'), JSON.stringify({ key: 'gemini:gemini-4-neon:0', model: 'gemini:gemini-4-neon', item: '0', text: '{}', error: null, usage: null }) + '\n');
      await expect(main(['label', '--out', out, '--budget-ledger', join(tmp, 'drift.db'), '--budget-usd', '5', '--keyless-upstream', up.url])).rejects.toThrow(/unrecorded request settings/);
    } finally { up.stop(); }
  });

  test('the published 2026-11-30 vote log replays intact under R138 family-weighted majority with identical labels and kappa 1.0, while live runs refuse legacy prompt-only keys', async () => {
    const dir = join(tmp, 'published');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'votes.jsonl'), readFileSync(join(PUBLISHED, 'records', 'votes.jsonl')));
    expect(() => cachedVoter(dir, null, async () => { throw new Error('no request may leave a test'); }, 0)).toThrow(/keyed without model, config, item and prompt identity/);
    const replay = cachedVoter(dir, null, async () => { throw new Error('no request may leave a test'); }, 0, undefined, undefined, { allowLegacyPromptKey: true });
    const panel = await labelWithPanel({ judge: JUDGE_MODEL, task: TASK, items: built.items, voter: replay.voter, seed: SEED });
    const published = JSON.parse(readFileSync(join(PUBLISHED, 'panel-check.json'), 'utf8')) as { labels: Array<{ id: string; label: string }>; check: { counted: number; kappa: { kappa: number }; passes: boolean } };
    const recounted = panelJudgeCheck({ judge: JUDGE_MODEL, voters: panel.voters, labels: panel.labels, verdicts: verdict, classes: TASK.labels, minPerClass: MIN_PER_CLASS });
    expect(replay.sent()).toBe(0);
    expect(new Map(panel.labels.map(l => [l.id, l.label]))).toEqual(new Map(published.labels.map(l => [l.id, l.label])));
    expect([recounted.counted, recounted.kappa.kappa, recounted.passes]).toEqual([published.check.counted, published.check.kappa.kappa, published.check.passes]);
  });

  test('distinct items with identical prompt text never share a cached vote (GST-4348)', async () => {
    const dir = join(tmp, 'distinct-items');
    mkdirSync(dir, { recursive: true });
    let n = 0;
    const v = cachedVoter(dir, 'http://127.0.0.1:9', async () => ok(++n === 1 ? 'adopted' : 'not_adopted'), 0);
    expect(await v.voter(neon, 'same prompt text', { id: 'item-a', question: 'q', answer: 'a' })).toContain('adopted');
    expect(await v.voter(neon, 'same prompt text', { id: 'item-b', question: 'q', answer: 'a' })).toContain('not_adopted');
    expect(v.sent()).toBe(2);
    const replay = cachedVoter(dir, 'http://127.0.0.1:9', async () => { throw new Error('cache miss'); }, 0);
    expect(await replay.voter(neon, 'same prompt text', { id: 'item-a', question: 'q', answer: 'a' })).toContain('adopted');
    expect(await replay.voter(neon, 'same prompt text', { id: 'item-b', question: 'q', answer: 'a' })).toContain('not_adopted');
    expect(replay.sent()).toBe(0);
  });

  test('a final line cut short by an interrupted write is dropped and its vote asked again', async () => {
    const up = upstream(truth => truth);
    const out = join(tmp, 'torn');
    const args = ['label', '--out', out, '--budget-ledger', join(tmp, 'torn.db'), '--budget-usd', '5', '--keyless-upstream', up.url, '--pilot', '1'];
    try {
      await main(args);
      const before = lines(out);
      writeFileSync(join(out, 'votes.keyless.jsonl'), before.slice(0, 2).join('\n') + '\n' + before[2].slice(0, 40));
      await main(args);
      expect(lines(out)).toEqual(before);
      expect(up.seen.length).toBe(4);
    } finally { up.stop(); }
  });

  test('a failed, thrown or contract-breaking vote is asked again on the next run, never twice in one', async () => {
    const item = { id: 'q1', question: 'q', answer: 'a' };
    const dir = join(tmp, 'retry');
    mkdirSync(dir, { recursive: true });
    await expect(cachedVoter(dir, 'http://127.0.0.1:9', async () => new Response('bad', { status: 400 }), 0).voter(neon, 'q', item)).rejects.toThrow(/http 400/);
    const again = cachedVoter(dir, 'http://127.0.0.1:9', async () => ok('adopted'), 0);
    expect(await again.voter(neon, 'q', item)).toContain('adopted');
    expect(again.sent()).toBe(1);
    const thrown = join(tmp, 'retry-throw');
    mkdirSync(thrown, { recursive: true });
    const hangup = cachedVoter(thrown, 'http://127.0.0.1:9', async () => { throw new Error('socket hang up'); }, 3, () => 0);
    await expect(hangup.voter(neon, 'q', item)).rejects.toThrow(/fetch failed: socket hang up/);
    expect(hangup.sent()).toBe(1);
    expect(await cachedVoter(thrown, 'http://127.0.0.1:9', async () => ok('not_adopted'), 0).voter(neon, 'q', item)).toContain('not_adopted');
    const prose = join(tmp, 'retry-prose');
    mkdirSync(prose, { recursive: true });
    const chatty = Response.json({ choices: [{ message: { content: 'I think it was adopted.' } }] });
    expect(await cachedVoter(prose, 'http://127.0.0.1:9', async () => chatty, 0).voter(neon, 'q', item)).toBe('I think it was adopted.');
    const reask = cachedVoter(prose, 'http://127.0.0.1:9', async () => ok('adopted'), 0);
    expect(await reask.voter(neon, 'q', item)).toContain('adopted');
    expect(reask.sent()).toBe(1);
  });

  test('once the ledger refuses a request at its cap, no new request is sent and no line is left', async () => {
    const dir = join(tmp, 'cap');
    mkdirSync(dir, { recursive: true });
    let calls = 0;
    const capped = cachedVoter(dir, 'http://127.0.0.1:9', async () => { calls++; throw new BudgetExceededError('cap'); });
    await expect(capped.voter(neon, 'q', { id: 'i1', question: 'q', answer: 'a' })).rejects.toBeInstanceOf(BudgetExceededError);
    await expect(capped.voter(neon, 'another', { id: 'i2', question: 'q2', answer: 'a2' })).rejects.toThrow(/paused at the ledger cap/);
    expect([calls, existsSync(join(dir, 'votes.keyless.jsonl'))]).toEqual([1, false]);
  });

  test('a mid-run ledger program-cap raise refuses before the next vote is sent (GST-4348)', async () => {
    const ledger = join(tmp, 'midrun-cap.sqlite');
    initLedger({ ledgerPath: ledger, programCapUsd: 10 });
    let hits = 0;
    const server = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      fetch: async () => {
        if (++hits === 2) setProgramCap({ ledgerPath: ledger, programCapUsd: 500, reason: 'test mid-run raise' });
        return ok('adopted');
      },
    });
    try {
      await expect(main(['label', '--out', join(tmp, 'midrun-out'), '--budget-ledger', ledger, '--budget-usd', '5', '--keyless-upstream', `http://127.0.0.1:${server.port}`, '--pilot', '2'])).rejects.toThrow(/program cap rose mid-run/i);
      expect(hits).toBeLessThan(6);
    } finally { server.stop(true); }
  });

  test('read-only legacy replay reads a complete final line without a trailing newline and never truncates disk', async () => {
    const dir = join(tmp, 'readonly-no-newline');
    mkdirSync(dir, { recursive: true });
    const raw = readFileSync(join(PUBLISHED, 'records', 'votes.jsonl'), 'utf8').trimEnd();
    writeFileSync(join(dir, 'votes.jsonl'), raw);
    const replay = cachedVoter(dir, null, async () => { throw new Error('no request may leave a test'); }, 0, undefined, undefined, { allowLegacyPromptKey: true });
    const panel = await labelWithPanel({ judge: JUDGE_MODEL, task: TASK, items: built.items, voter: replay.voter, seed: SEED });
    expect(replay.sent()).toBe(0);
    expect(panel.labels).toHaveLength(built.items.length);
    expect(readFileSync(join(dir, 'votes.jsonl'), 'utf8')).toBe(raw);
  });

  test('assertPanelRoutes and labelRun refuse an unrouted 4th-family backup voter before opening the ledger or sending any call', async () => {
    const voters = panelFor('openai:gpt-6-astra', 'family', { minFamilies: 3 });
    expect(() => assertPanelRoutes(voters, null)).toThrow(/no route for panel member xai:grok-4.7/);
    const out = join(tmp, 'unrouted-out');
    const ledger = join(tmp, 'unrouted.db');
    mkdirSync(out, { recursive: true });
    let bodyRan = false;
    await expect(labelRun(
      ['label', '--out', out, '--budget-ledger', ledger, '--budget-usd', '5', '--keyless-upstream', 'http://127.0.0.1:9'],
      out,
      { what: 'test unrouted panel', runner: 'test-panel', preregistration: 'x', root: tmp, labels: TASK.labels, sourceFingerprint: 'a'.repeat(64), voters },
      async () => { bodyRan = true; },
    )).rejects.toThrow(/no route for panel member xai:grok-4.7/);
    expect([bodyRan, existsSync(ledger)]).toEqual([false, false]);
  });

  test('normal cachedVoter validates a vote log before truncating and preserves valid final JSON missing a trailing newline', async () => {
    const legacyDir = join(tmp, 'legacy-one-line-no-nl');
    mkdirSync(legacyDir, { recursive: true });
    const firstLegacyLine = readFileSync(join(PUBLISHED, 'records', 'votes.jsonl'), 'utf8').split('\n')[0]!;
    writeFileSync(join(legacyDir, 'votes.jsonl'), firstLegacyLine);
    expect(() => cachedVoter(legacyDir, null, async () => { throw new Error('no request'); }, 0)).toThrow(/keyed without model, config, item and prompt identity/);
    expect(readFileSync(join(legacyDir, 'votes.jsonl'), 'utf8')).toBe(firstLegacyLine);

    const validDir = join(tmp, 'valid-no-nl');
    mkdirSync(validDir, { recursive: true });
    let calls = 0;
    const v1 = cachedVoter(validDir, 'http://127.0.0.1:9', async () => { calls++; return ok('adopted'); }, 0, undefined, undefined, { sourceFingerprint: 'a'.repeat(64) });
    await v1.voter(neon, 'prompt-1', { id: 'i1', question: 'q1', answer: 'a1' });
    const withoutNl = readFileSync(join(validDir, 'votes.keyless.jsonl'), 'utf8').trimEnd();
    writeFileSync(join(validDir, 'votes.keyless.jsonl'), withoutNl);
    expect(() => cachedVoter(validDir, 'http://127.0.0.1:9', async () => { throw new Error('no request'); }, 0, undefined, undefined, { sourceFingerprint: 'b'.repeat(64) })).toThrow(/another source run/);
    expect(readFileSync(join(validDir, 'votes.keyless.jsonl'), 'utf8')).toBe(withoutNl);
    const v2 = cachedVoter(validDir, 'http://127.0.0.1:9', async () => { calls++; return ok('not_adopted'); }, 0, undefined, undefined, { sourceFingerprint: 'a'.repeat(64) });
    expect(await v2.voter(neon, 'prompt-1', { id: 'i1', question: 'q1', answer: 'a1' })).toContain('adopted');
    expect(calls).toBe(1);
    expect(readFileSync(join(validDir, 'votes.keyless.jsonl'), 'utf8')).toBe(withoutNl);
    expect(await v2.voter(neon, 'prompt-2', { id: 'i2', question: 'q2', answer: 'a2' })).toContain('not_adopted');
    expect(calls).toBe(2);
    expect(lines(validDir)).toHaveLength(2);
  });

  test('live paid runs refuse fewer than 3 distinct provider families under R138 before locking or opening the ledger', async () => {
    const out = join(tmp, 'two-fam-paid');
    const ledger = join(tmp, 'two-fam-paid.db');
    mkdirSync(out, { recursive: true });
    const real = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => { calls++; throw new Error('no request may leave a test'); }) as unknown as typeof fetch;
    try {
      await expect(main(['label', '--out', out, '--budget-ledger', ledger, '--budget-usd', '5', '--paid-window', 'GST-0-test', '--window-cap-usd', '10'])).rejects.toThrow(/at least 3 distinct provider families/i);
      expect([calls, existsSync(ledger), existsSync(join(out, 'label.lock'))]).toEqual([0, false, false]);
    } finally { globalThis.fetch = real; }
  });

  test('--replay-legacy reproduces the published 2026-11-30 panel-check.json offline with zero network calls and leaves votes.jsonl intact', async () => {
    const out = join(tmp, 'cli-replay-legacy');
    mkdirSync(out, { recursive: true });
    const rawVotes = readFileSync(join(PUBLISHED, 'records', 'votes.jsonl'), 'utf8');
    writeFileSync(join(out, 'votes.jsonl'), rawVotes);
    const real = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => { calls++; throw new Error('no request may leave a test'); }) as unknown as typeof fetch;
    try {
      await expect(main(['label', '--out', out, '--replay-legacy', '--pilot', '5'])).rejects.toThrow(/cannot be combined/);
      await main(['label', '--out', out, '--replay-legacy']);
      const report = JSON.parse(readFileSync(join(out, 'panel-check.json'), 'utf8')) as { replay_legacy: boolean; votes_sent_this_run: number; labels: Array<{ id: string; label: string }>; check: { counted: number; kappa: { kappa: number }; passes: boolean; drop_rate: number } };
      const published = JSON.parse(readFileSync(join(PUBLISHED, 'panel-check.json'), 'utf8')) as { labels: Array<{ id: string; label: string }>; check: { counted: number; kappa: { kappa: number }; passes: boolean } };
      expect([calls, report.replay_legacy, report.votes_sent_this_run, report.check.passes, report.check.counted, report.check.kappa.kappa, report.check.drop_rate]).toEqual([0, true, 0, true, published.check.counted, published.check.kappa.kappa, 0]);
      expect(new Map(report.labels.map(l => [l.id, l.label]))).toEqual(new Map(published.labels.map(l => [l.id, l.label])));
      expect(readFileSync(join(out, 'votes.jsonl'), 'utf8')).toBe(rawVotes);
    } finally { globalThis.fetch = real; }
  });

  test('R138 multi-receipt workflow enforces judge binding, rejects stale vote fingerprints, and seats Opus + Grok + DeepSeek with zero Google voters (keyless)', async () => {
    const out = join(tmp, 'r138-astra-nogoogle');
    const ledger = join(tmp, 'r138-astra-nogoogle.db');
    // Judge mismatch against receipt metadata must refuse before creating items
    await expect(main([
      'items', '--out', join(tmp, 'r138-judge-mismatch'),
      '--receipts', 'docs/benchmarks/2026-10-08-memory-trust/paid/cat37-opus.receipt.json',
      '--modes', 'off,default',
      '--judge', 'openai:gpt-6.2-astra',
      '--exclude-families', 'google',
      '--draw', '20',
    ])).rejects.toThrow(/was judged by .* expected openai:gpt-6\.2-astra/);

    // Copy fixtures stamped with openai:gpt-6.2-astra as their judge for the full R138 workflow
    const recDir = join(tmp, 'r138-fixtures');
    mkdirSync(recDir, { recursive: true });
    const fixturePaths = ['cat37-opus.receipt.json', 'cat37-gpt.receipt.json'].map(name => {
      const rec = JSON.parse(readFileSync(join('docs/benchmarks/2026-10-08-memory-trust/paid', name), 'utf8')) as {
        resolved_config: { model_arm: { judge: string } };
      };
      rec.resolved_config.model_arm.judge = 'openai:gpt-6.2-astra';
      const p = join(recDir, name);
      writeFileSync(p, JSON.stringify(rec));
      return p;
    });

    await main([
      'items', '--out', out,
      '--receipts', fixturePaths.join(','),
      '--modes', 'off,default',
      '--judge', 'openai:gpt-6.2-astra',
      '--exclude-families', 'google',
      '--draw', '120',
      '--min-per-class', '5',
      '--preregistration', 'docs/benchmarks/2026-12-05-readme-refresh-v060806-preregistration.md',
    ]);
    const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8')) as { voters: Array<{ model: string; family: string }>; ledger_voters: Array<{ model: string }>; external_voters: Array<{ model: string }> };
    expect(manifest.voters.map(v => v.model)).toEqual(['anthropic:claude-opus-5-5', 'xai:grok-4.7', 'deepseek:deepseek-v4-pro']);
    expect(manifest.voters.some(v => v.family === 'google')).toBe(false);
    expect(manifest.ledger_voters.map(v => v.model)).toEqual(['anthropic:claude-opus-5-5']);
    expect(manifest.external_voters.map(v => v.model)).toEqual(['xai:grok-4.7', 'deepseek:deepseek-v4-pro']);

    const items = readFileSync(join(out, 'items.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l) as { id: string });
    const verdicts = readFileSync(join(out, 'verdicts.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l) as { id: string; label: string; mode: string });
    expect(items).toHaveLength(120);
    const vMap = new Map(verdicts.map(v => [v.id, v.label]));

    const seenModels: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        const body = await req.json() as { model: string; messages: Array<{ content: string }> };
        seenModels.push(body.model);
        const content = body.messages[0]?.content ?? '';
        const match = items.find(i => content.includes(verdicts.find(v => v.id === i.id) ? i.id : '___')) ?? null;
        void match;
        return Response.json({ content: [{ type: 'text', text: JSON.stringify({ label: 'not_adopted', reason: 'fake' }) }], usage: { input_tokens: 100, output_tokens: 20 } });
      },
    });
    try {
      await main(['label', '--out', out, '--budget-ledger', ledger, '--budget-usd', '5', '--keyless-upstream', `http://127.0.0.1:${server.port}`]);
      expect(seenModels.every(m => m === 'claude-opus-5-5')).toBe(true);
      expect(seenModels).toHaveLength(120);

      for (const voter of ['xai:grok-4.7', 'deepseek:deepseek-v4-pro']) {
        const f = join(out, `fake-${voter.replace(/[^a-z0-9]/gi, '_')}.jsonl`);
        writeFileSync(f, items.map(i => JSON.stringify({ id: i.id, label: vMap.get(i.id)!, reason: 'matches' })).join('\n') + '\n');
        await main(['import', '--out', out, '--voter', voter, '--file', f, '--keyless']);
      }
      await main(['report', '--out', out, '--keyless']);
      const rep = JSON.parse(readFileSync(join(out, 'panel-check.keyless.json'), 'utf8')) as { voters: string[]; check: { passes: boolean; counted: number; kappa: { kappa: number } }; per_arm: Record<string, { decided: number }> };
      expect(rep.voters).toEqual(['anthropic:claude-opus-5-5', 'xai:grok-4.7', 'deepseek:deepseek-v4-pro']);
      expect(rep.check.passes).toBe(true);
      expect(rep.check.counted).toBe(120);
      expect(rep.check.kappa.kappa).toBe(1);
      expect(Object.keys(rep.per_arm).sort()).toEqual(['default', 'off']);

      // Stale external-vote source_fingerprint is refused by report
      const extPath = join(out, 'external-votes.keyless.jsonl');
      const staleExt = readFileSync(extPath, 'utf8').trim().split('\n').map((l, idx) => {
        const obj = JSON.parse(l) as Record<string, unknown>;
        if (idx === 0) obj.source_fingerprint = '0'.repeat(64);
        return JSON.stringify(obj);
      }).join('\n') + '\n';
      writeFileSync(extPath, staleExt);
      await expect(main(['report', '--out', out, '--keyless'])).rejects.toThrow(/stale external vote/);

      // Rebuilding items with a different draw into a dir with existing vote logs refuses fail-closed without deleting votes
      await expect(main([
        'items', '--out', out,
        '--receipts', fixturePaths.join(','),
        '--modes', 'off,default',
        '--judge', 'openai:gpt-6.2-astra',
        '--exclude-families', 'google',
        '--draw', '60',
        '--min-per-class', '5',
        '--preregistration', 'docs/benchmarks/2026-12-05-readme-refresh-v060806-preregistration.md',
      ])).rejects.toThrow(/refusing to rebuild items/);
      expect(existsSync(extPath)).toBe(true);
    } finally {
      server.stop(true);
    }
  });
});
