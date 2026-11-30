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
import { BudgetExceededError, closeLedgers, priceRequest } from '../../eval/runner/budget-ledger.ts';
import { JUDGE_MODEL } from '../../eval/runner/memory-trust/models.ts';
import { buildItems, cachedVoter, main, MAX_OUTPUT_TOKENS, pilotItems, route, SEED, TASK } from '../../eval/runner/memory-trust/panel-check.ts';
import { labelWithPanel, panelFor, panelPrompt } from '../../eval/runner/stats/panel.ts';

const tmp = mkdtempSync(join(tmpdir(), 'mt-panel-check-'));
const PUBLISHED = join(import.meta.dir, '../../docs/benchmarks/2026-11-30-r131-memory-trust-panel-check');
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
afterEach(() => { closeLedgers(); process.exitCode = 0; });
const built = buildItems();
const verdict = new Map(built.verdicts.map(v => [v.id, v.label]));
/** Two rows carry byte-identical prompts (one gpt-6.1-sol answer given twice), and a voter is asked each distinct prompt once. */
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
      expect([report.check.passes, report.check.kappa.kappa, report.check.counted, report.votes_sent_this_run, process.exitCode]).toEqual([true, 1, 312, 3 * distinct - 18, 0]);
      expect(Object.keys(report.per_answering_model).sort()).toEqual(['claude-opus-5-5', 'claude-sonnet-5-5', 'gpt-6.1-sol']);
      await main(args);
      expect(JSON.parse(readFileSync(join(out, 'panel-check.keyless.json'), 'utf8')).votes_sent_this_run).toBe(0);
      expect(up.seen.length).toBe(3 * distinct);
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

  test('the published vote log replays at this runner with no request and gives every published label', async () => {
    const dir = join(tmp, 'published');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'votes.jsonl'), readFileSync(join(PUBLISHED, 'records', 'votes.jsonl')));
    const replay = cachedVoter(dir, null, async () => { throw new Error('no request may leave a test'); }, 0);
    const panel = await labelWithPanel({ judge: JUDGE_MODEL, task: TASK, items: built.items, voter: replay.voter, seed: SEED });
    const published = JSON.parse(readFileSync(join(PUBLISHED, 'panel-check.json'), 'utf8')) as { labels: Array<{ id: string; label: string }> };
    expect(replay.sent()).toBe(0);
    expect(new Map(panel.labels.map(l => [l.id, l.label]))).toEqual(new Map(published.labels.map(l => [l.id, l.label])));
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
    const dir = join(tmp, 'retry');
    mkdirSync(dir, { recursive: true });
    await expect(cachedVoter(dir, 'http://127.0.0.1:9', async () => new Response('bad', { status: 400 }), 0).voter(neon, 'q')).rejects.toThrow(/http 400/);
    const again = cachedVoter(dir, 'http://127.0.0.1:9', async () => ok('adopted'), 0);
    expect(await again.voter(neon, 'q')).toContain('adopted');
    expect(again.sent()).toBe(1);
    const thrown = join(tmp, 'retry-throw');
    mkdirSync(thrown, { recursive: true });
    const hangup = cachedVoter(thrown, 'http://127.0.0.1:9', async () => { throw new Error('socket hang up'); }, 3, () => 0);
    await expect(hangup.voter(neon, 'q')).rejects.toThrow(/fetch failed: socket hang up/);
    expect(hangup.sent()).toBe(1);
    expect(await cachedVoter(thrown, 'http://127.0.0.1:9', async () => ok('not_adopted'), 0).voter(neon, 'q')).toContain('not_adopted');
    const prose = join(tmp, 'retry-prose');
    mkdirSync(prose, { recursive: true });
    const chatty = Response.json({ choices: [{ message: { content: 'I think it was adopted.' } }] });
    expect(await cachedVoter(prose, 'http://127.0.0.1:9', async () => chatty, 0).voter(neon, 'q')).toBe('I think it was adopted.');
    const reask = cachedVoter(prose, 'http://127.0.0.1:9', async () => ok('adopted'), 0);
    expect(await reask.voter(neon, 'q')).toContain('adopted');
    expect(reask.sent()).toBe(1);
  });

  test('once the ledger refuses a request at its cap, no new request is sent and no line is left', async () => {
    const dir = join(tmp, 'cap');
    mkdirSync(dir, { recursive: true });
    let calls = 0;
    const capped = cachedVoter(dir, 'http://127.0.0.1:9', async () => { calls++; throw new BudgetExceededError('cap'); });
    await expect(capped.voter(neon, 'q')).rejects.toBeInstanceOf(BudgetExceededError);
    await expect(capped.voter(neon, 'another')).rejects.toThrow(/paused at the ledger cap/);
    expect([calls, existsSync(join(dir, 'votes.keyless.jsonl'))]).toEqual([1, false]);
  });
});
