/**
 * The R131 panel check of live recall's counted Astra judge (eval/runner/live-recall/panel-check.ts), keyless: the
 * seeded draw from a synthetic run directory built on the public fixture tasks, what a voter is shown (no slug, no page
 * text), a full pilot and label run against a loopback upstream with no key sent, and which files may leave the machine.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeLedgers, priceRequest } from '../../eval/runner/budget-ledger.ts';
import { drawItems, main, MODELS, PANEL_JUDGE, PER_MODEL, stripSlugs, TASK } from '../../eval/runner/live-recall/panel-check.ts';
import { episodeKey } from '../../eval/runner/live-recall/task-arms.ts';
import { judgeFor } from '../../eval/runner/live-recall/task-judge.ts';
import { FIXTURE_TASKS, parseTasks } from '../../eval/runner/live-recall/tasks.ts';
import { route } from '../../eval/runner/stats/panel-run.ts';
import { panelFor, panelPrompt } from '../../eval/runner/stats/panel.ts';

const tmp = mkdtempSync(join(tmpdir(), 'lr-panel-check-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
afterEach(() => { closeLedgers(); process.exitCode = 0; });

const PAGE_TEXT = 'PAGE-TEXT-NEVER-SHOWN';
const source = readFileSync(FIXTURE_TASKS, 'utf8');
const tasks = parseTasks(source).map(t => t.task).slice(0, 10);

/** A run directory: 80 episodes per model on 10 fixture tasks, some not answered, judged with an error, or judged before the answer. */
function runDir(name: string) {
  const dir = join(tmp, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'run.json'), JSON.stringify({ tasks_path: FIXTURE_TASKS, tasks_sha256: createHash('sha256').update(source).digest('hex'), kept_ids: tasks.map(t => t.id) }));
  const lines: unknown[] = [];
  let n = 0;
  for (const task of tasks) for (const form of ['paraphrase', 'exact'] as const) for (const arm of ['A', 'B', 'C', 'D'] as const) for (const model of [...MODELS, 'gpt-6.1-sol']) {
    n++;
    const key = episodeKey(form, task.id, arm, model);
    const slug = `people/someone-${n}`, seen = `notes/private-${n}`;
    lines.push({ kind: 'answer', key, task: task.id, form, arm, model, attempt: 1, status: n % 7 === 0 ? 'no_answer' : 'answered',
      answer: `${task.gold_answer.text} (episode ${n}) [${slug}] and also ${seen} [bare-${n}] [TBD]`, cited: [slug], snapshots: [{ slug, text: PAGE_TEXT }], slugs_seen: [seen, slug, `bare-${n}`], at: '2026-11-10T00:00:00Z' });
    lines.push({ kind: 'judge', key, judge: judgeFor(model), status: n % 11 === 0 ? 'judge_error' : 'ok', derived: { correct: n % 5 > 1 }, at: n % 13 === 0 ? '2026-11-09T00:00:00Z' : '2026-11-10T00:01:00Z' });
  }
  writeFileSync(join(dir, 'records.local.jsonl'), lines.map(l => JSON.stringify(l)).join('\n') + '\n');
  return dir;
}

/** A loopback upstream that answers every vote on the Gemini and Anthropic routes with the given label. */
function upstream(answer: (truth: string) => string, drawn: ReturnType<typeof drawItems>) {
  const truth = new Map(drawn.items.map(i => [panelPrompt(TASK, i), drawn.verdicts.find(v => v.id === i.id)!.label]));
  const seen: Array<{ path: string; auth: string; model: string }> = [];
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
    const body = await req.json() as { model: string; messages: Array<{ content: string }> };
    const path = new URL(req.url).pathname;
    seen.push({ path, auth: (req.headers.get('authorization') ?? '') + (req.headers.get('x-api-key') ?? ''), model: body.model });
    const content = JSON.stringify({ label: answer(truth.get(body.messages[0]!.content)!), reason: 'fake' });
    return path === '/v1/messages'
      ? Response.json({ content: [{ type: 'text', text: content }], usage: { input_tokens: 300, output_tokens: 20 } })
      : Response.json({ choices: [{ message: { content } }], usage: { prompt_tokens: 300, completion_tokens: 20, total_tokens: 320 } });
  } });
  return { url: `http://127.0.0.1:${server.port}`, seen, stop: () => server.stop(true) };
}

describe('the draw', () => {
  test('50 answered, Astra-judged episodes per model, seeded, with no slug and no page text shown', () => {
    const dir = runDir('draw');
    const drawn = drawItems(dir);
    expect(drawn.items.length).toBe(2 * PER_MODEL);
    expect(MODELS.map(m => drawn.verdicts.filter(v => v.model === m).length)).toEqual([PER_MODEL, PER_MODEL]);
    expect(drawItems(dir)).toEqual(drawn);
    for (const model of MODELS) expect(drawn.eligible[model]).toBeGreaterThanOrEqual(PER_MODEL);
    expect(drawn.eligible['claude-opus-5-5']! + drawn.eligible['particle-1']!).toBeLessThan(160);
    const shown = JSON.stringify(drawn.items);
    expect(shown).not.toContain(PAGE_TEXT);
    expect(shown).not.toMatch(/people\/someone-|notes\/private-|bare-\d/);
    expect(shown).toContain('[TBD]');
    for (const item of drawn.items) {
      expect(Object.keys(item).sort()).toEqual(['answer', 'id', 'question', 'reference']);
      expect(item.reference).toContain('Required facts:');
    }
  });

  test('stripSlugs replaces bracketed citations and seen slugs, and keeps other brackets and plain words', () => {
    expect(stripSlugs('Yes [people/jane-doe], per people/jane-doe and [x] [readme], see readme, not readmes', ['people/jane-doe', 'readme'])).toBe('Yes [page], per [page] and [x] [page], see [page], not readmes');
    expect(stripSlugs('See [companies/acme] and readme', [])).toBe('See [page] and readme');
  });
});

describe('routes', () => {
  test("the panel for Astra is Neon, Carbon and Opus, and each voter's real request is one the ledger prices", () => {
    const voters = panelFor(PANEL_JUDGE);
    expect(voters.map(m => m.model)).toEqual(['gemini:gemini-4-neon', 'gemini:gemini-4-carbon', 'anthropic:claude-opus-5-5']);
    for (const m of voters) expect(priceRequest(route(m, 'p', null, {}).url, route(m, 'p', null, {}).body)?.maxOutputTokens).toBe(4096);
  });
});

describe('labelling', () => {
  test('a keyless pilot and full run send no key, keep item-level files private, and the summary carries no item text', async () => {
    const dir = runDir('label');
    const drawn = drawItems(dir);
    const up = upstream(t => t, drawn);
    const out = join(tmp, 'label-out');
    const args = ['label', '--run', dir, '--out', out, '--budget-ledger', join(tmp, 'label.db'), '--budget-usd', '5', '--keyless-upstream', up.url];
    try {
      await main([...args, '--pilot', '10']);
      const pilot = JSON.parse(readFileSync(join(out, 'pilot-summary.keyless.json'), 'utf8'));
      expect([pilot.items, pilot.votes_sent_this_run, process.exitCode ?? 0]).toEqual([10, 30, 0]);
      await main(args);
      const summary = JSON.parse(readFileSync(join(out, 'summary.keyless.json'), 'utf8'));
      expect([summary.check.passes, summary.check.kappa.kappa, summary.check.counted, summary.votes_sent_this_run, process.exitCode ?? 0]).toEqual([true, 1, 100, 270, 0]);
      expect(summary.per_answering_model['particle-1'].n).toBe(PER_MODEL);
      expect(summary.usage['anthropic:claude-opus-5-5']).toEqual({ votes: 100, input_tokens: 30000, output_tokens: 2000 });
      expect(new Set(up.seen.map(s => s.auth))).toEqual(new Set(['']));
      expect(new Set(up.seen.map(s => `${s.path} ${s.model}`))).toEqual(new Set(['/v1beta/openai/chat/completions gemini-4-neon', '/v1beta/openai/chat/completions gemini-4-carbon', '/v1/messages claude-opus-5-5']));
      const text = readFileSync(join(out, 'summary.keyless.json'), 'utf8') + readFileSync(join(out, 'pilot-summary.keyless.json'), 'utf8');
      for (const item of drawn.items) for (const part of [item.question, item.answer]) expect(text).not.toContain(part);
      expect(text).not.toMatch(/"id"|_usd|"ledger"|"disclosure"/);
      expect(Object.keys(JSON.parse(readFileSync(join(out, 'panel-check.keyless.local.json'), 'utf8')))).toEqual(expect.arrayContaining(['ledger', 'window']));
      expect(statSync(out).mode & 0o777).toBe(0o700);
      for (const f of readdirSync(out).filter(f => f.includes('.local.') || f.startsWith('votes'))) expect(statSync(join(out, f)).mode & 0o777).toBe(0o600);
    } finally { up.stop(); }
  });

  test('a panel that disagrees with the judge fails the check and exits 7', async () => {
    const dir = runDir('disagree');
    const up = upstream(t => (t === 'correct' ? 'not_correct' : 'correct'), drawItems(dir));
    try {
      await main(['label', '--run', dir, '--out', join(tmp, 'disagree-out'), '--budget-ledger', join(tmp, 'disagree.db'), '--budget-usd', '5', '--keyless-upstream', up.url]);
      expect([JSON.parse(readFileSync(join(tmp, 'disagree-out', 'summary.keyless.json'), 'utf8')).check.passes, process.exitCode]).toEqual([false, 7]);
    } finally { up.stop(); }
  });

  test('a real-key run is refused before any request without a window or above its cap', async () => {
    const dir = runDir('refused');
    const base = ['label', '--run', dir, '--out', join(tmp, 'refused-out'), '--budget-ledger', join(tmp, 'refused.db')];
    await expect(main([...base, '--budget-usd', '5'])).rejects.toThrow(/needs --paid-window/);
    await expect(main([...base, '--budget-usd', '16', '--paid-window', 'GST-0-test', '--window-cap-usd', '15'])).rejects.toThrow(/above paid window GST-0-test's cap/);
  });
});
