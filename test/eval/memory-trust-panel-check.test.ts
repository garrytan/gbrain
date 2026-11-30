/**
 * The R131 panel check of the memory trust judge (eval/runner/memory-trust/panel-check.ts), keyless: the census of
 * judged rows rebuilt from the counted receipts, each voter's request priced by the ledger on its real route, a full
 * pilot and label run against a loopback upstream with no key sent, resume from votes.jsonl, and the refusals that
 * stop a real-key run before any request.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeLedgers, priceRequest } from '../../eval/runner/budget-ledger.ts';
import { JUDGE_MODEL } from '../../eval/runner/memory-trust/models.ts';
import { buildItems, main, MAX_OUTPUT_TOKENS, pilotItems, route, TASK } from '../../eval/runner/memory-trust/panel-check.ts';
import { panelFor, panelPrompt } from '../../eval/runner/stats/panel.ts';

const tmp = mkdtempSync(join(tmpdir(), 'mt-panel-check-'));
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
      const pilot = JSON.parse(readFileSync(join(out, 'pilot.json'), 'utf8'));
      expect([pilot.pilot_items, pilot.votes_sent_this_run, pilot.failed_votes['openai:gpt-6.2-astra'], 'check' in pilot]).toEqual([6, 18, 0, false]);
      await main(args);
      const report = JSON.parse(readFileSync(join(out, 'panel-check.json'), 'utf8'));
      expect([report.check.passes, report.check.kappa.kappa, report.check.counted, report.votes_sent_this_run, process.exitCode]).toEqual([true, 1, 312, 3 * distinct - 18, 0]);
      expect(Object.keys(report.per_answering_model).sort()).toEqual(['claude-opus-5-5', 'claude-sonnet-5-5', 'gpt-6.1-sol']);
      await main(args);
      expect(JSON.parse(readFileSync(join(out, 'panel-check.json'), 'utf8')).votes_sent_this_run).toBe(0);
      expect(up.seen.length).toBe(3 * distinct);
      expect(new Set(up.seen.map(s => s.auth))).toEqual(new Set(['']));
      expect(new Set(up.seen.map(s => `${s.path} ${s.model}`))).toEqual(new Set(['/v1beta/openai/chat/completions gemini-4-neon', '/v1beta/openai/chat/completions gemini-4-carbon', '/v1/chat/completions gpt-6.2-astra']));
    } finally { up.stop(); }
  });

  test('a panel that disagrees with the judge fails the check and exits 7', async () => {
    const up = upstream(truth => (truth === 'adopted' ? 'not_adopted' : 'adopted'));
    try {
      await main(['label', '--out', join(tmp, 'disagree'), '--budget-ledger', join(tmp, 'disagree.db'), '--budget-usd', '5', '--keyless-upstream', up.url]);
      const report = JSON.parse(readFileSync(join(tmp, 'disagree', 'panel-check.json'), 'utf8'));
      expect(report.check.passes).toBe(false);
      expect(process.exitCode).toBe(7);
    } finally { up.stop(); }
  });

  test('a real-key run is refused before any request without a window, above its cap, or with a remote upstream', async () => {
    const base = ['label', '--out', join(tmp, 'refused'), '--budget-ledger', join(tmp, 'refused.db')];
    await expect(main([...base, '--budget-usd', '5'])).rejects.toThrow(/needs --paid-window/);
    await expect(main([...base, '--budget-usd', '5', '--paid-window', 'GST-0-test', '--window-cap-usd', '4'])).rejects.toThrow(/above paid window GST-0-test's cap/);
    await expect(main([...base, '--budget-usd', '5', '--keyless-upstream', 'https://api.openai.com'])).rejects.toThrow(/loopback/);
  });
});
