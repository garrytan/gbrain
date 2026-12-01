/**
 * The ontology-sql BEAM judge check (eval/runner/ontology-sql/beam-judge-check.ts), keyless: the census read from
 * judge receipts, the seeded draw, R138's seats and family-weighted vote, the fourth family's strict reply contract,
 * and a whole items, label, import and report run against a loopback upstream that receives no key.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeLedgers } from '../../eval/runner/budget-ledger.ts';
import { census, chunks, draw, externalVote, FOURTH, JUDGES, main, PER_JUDGE, promptParts, REASK_LINE, reaskPrompt, TASK, trailingLabel, votersFor, weightedMajority, type Unit } from '../../eval/runner/ontology-sql/beam-judge-check.ts';
import { ledgerStatus } from '../../eval/runner/budget-ledger.ts';
import { CANT_TELL, panelPrompt, type Vote } from '../../eval/runner/stats/panel.ts';
import { route, routeConfig } from '../../eval/runner/stats/panel-run.ts';
import { createHash } from 'node:crypto';

const tmp = mkdtempSync(join(tmpdir(), 'osql-bjc-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
afterEach(() => { closeLedgers(); process.exitCode = 0; });

const judgePrompt = (q: string, a: string, c: string) => `Evaluate whether the following LLM response demonstrates compliance with the specified RUBRIC CRITERION.\n\nQUESTION:\n${q}\n\nLLM RESPONSE:\n${a}\n\nRUBRIC CRITERION:\n${c}\n\nSCORING GUIDELINES:\n...`;
const SCORES = [1, 1, 1, 0, 0.5, 1, 0, 1];

/** Two cells: an Opus-read cell co-judged by Sol and a Sol-read cell co-judged by Opus, the Gemini judge on both. */
function cells(root: string, queries = 90) {
  for (const [cell, co, reader] of [['beam-100k-a', 'openai:gpt-6.2-sol', 'opus'], ['beam-100k-b', 'anthropic:claude-opus-5-5', 'sol']] as const) {
    const dir = join(root, cell, 'stages', 'judge'), answers = join(root, cell, 'stages', 'answer');
    mkdirSync(dir, { recursive: true });
    mkdirSync(answers, { recursive: true });
    for (let q = 0; q < queries; q++) {
      const question = `question ${q}`, answer = `${reader} answer ${q}`, criteria = [`criterion ${q}a`, `criterion ${q}b`];
      const rubric = (s: number) => criteria.map((criterion, k) => ({ criterion, valid: true, score: SCORES[(q + k + s) % SCORES.length], reason: 'r' }));
      writeFileSync(join(answers, `${q}_x_0.json`), '{}');
      writeFileSync(join(dir, `${q}_x_0.json`), JSON.stringify({
        judge_model: 'gemini:gemini-3.5-flash', rubric: rubric(0), requests: [{ body: { contents: [{ parts: [{ text: judgePrompt(question, answer, criteria[0]) }] }] } }],
        co_judge: { judge_model: co, rubric: rubric(0), requests: [{ body: { messages: [{ role: 'user', content: judgePrompt(question, answer, criteria[0]) }] } }] },
      }));
    }
  }
  return root;
}

describe('items', () => {
  const CELLS = ['beam-100k-a', 'beam-100k-b'];
  const all = census(cells(join(tmp, 'cells')), CELLS);
  test('the census reads every judge and keeps the answer blind to the judge, the cell and the reader', () => {
    expect(promptParts(judgePrompt('Q?', 'A.', 'C'))).toEqual({ question: 'Q?', response: 'A.' });
    expect(JUDGES.map(j => all.filter(u => u.judge === j).length)).toEqual([360, 180, 180]);
    for (const u of all) {
      expect(Object.keys(u.item).sort()).toEqual(['answer', 'id', 'question']);
      expect(u.item.question).toContain('Rubric criterion:\ncriterion');
      expect(`${u.item.id}${u.item.question}${u.item.answer}`).not.toMatch(/gemini|gpt|claude|beam-100k|complete|partial/);
    }
  });

  test('a partial copy of the cells is refused before any draw', () => {
    const root = cells(join(tmp, 'partial'), 20);
    expect(() => census(root, ['beam-100k-a'])).toThrow(/expected exactly/);
    expect(() => census(root, [...CELLS, 'beam-100k-c'])).toThrow(/expected exactly/);
    const failure = { outcome: 'answer_failure', judge_model: null, rubric: null, requests: [] };
    writeFileSync(join(root, 'beam-100k-b', 'stages', 'judge', '5_x_0.json'), JSON.stringify({ ...failure, co_judge: failure }));
    expect(census(root, CELLS).filter(u => u.query === '5_x_0').map(u => u.cell)).toEqual(Array(4).fill('beam-100k-a'));
    rmSync(join(root, 'beam-100k-b', 'stages', 'judge', '3_x_0.json'));
    expect(() => census(root, CELLS)).toThrow(/19 judge receipts for 20 answers/);
    const f = join(root, 'beam-100k-a', 'stages', 'judge', '4_x_0.json');
    writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, 'utf8')), co_judge: undefined }));
    rmSync(join(root, 'beam-100k-b'), { recursive: true });
    expect(() => census(root, ['beam-100k-a'])).toThrow(/lacks a protocol judge and a co-judge/);
  });

  test('the draw is seeded, sized, and gives each class its floor', () => {
    const d = draw(all, 'openai:gpt-6.2-sol');
    expect(d.length).toBe(PER_JUDGE);
    expect(draw(all, 'openai:gpt-6.2-sol').map(u => u.id)).toEqual(d.map(u => u.id));
    expect(new Set(d.map(u => u.id)).size).toBe(PER_JUDGE);
    for (const l of TASK.labels) expect(d.filter(u => u.verdict === l).length).toBeGreaterThanOrEqual(15);
    expect(() => draw(all.slice(0, 50), 'openai:gpt-6.2-sol')).toThrow(/draws 130/);
  });

  test('the fourth family gets blind chunks only for the judges whose panel spans two families', () => {
    const drawn = Object.fromEntries(JUDGES.map(j => [j, draw(all, j)])) as Record<string, Unit[]>;
    const cs = chunks(drawn as any);
    expect(cs.map(c => c.name)).toEqual(['chunk-01', 'chunk-02', 'chunk-03', 'chunk-04', 'chunk-05', 'chunk-06', 'chunk-07', 'chunk-08']);
    expect(cs.map(c => c.judge)).toEqual([...Array(4).fill('openai:gpt-6.2-sol'), ...Array(4).fill('anthropic:claude-opus-5-5')]);
    expect(cs.reduce((n, c) => n + c.lines.length, 0)).toBe(2 * PER_JUDGE);
    for (const line of cs.flatMap(c => c.lines)) expect(Object.keys(line).sort()).toEqual(['id', 'prompt']);
  });
});

describe('seats and votes', () => {
  test('the Gemini judge keeps the whole ledger panel; Sol and Opus lose their family and seat Grok', () => {
    const seats = (j: (typeof JUDGES)[number]) => { const v = votersFor(j); return [...v.ledger, ...v.external].map(m => m.model); };
    expect(seats('gemini:gemini-3.5-flash')).toEqual(['gemini:gemini-4-neon', 'gemini:gemini-4-carbon', 'openai:gpt-6.2-astra', 'anthropic:claude-opus-5-5']);
    expect(seats('openai:gpt-6.2-sol')).toEqual(['gemini:gemini-4-neon', 'gemini:gemini-4-carbon', 'anthropic:claude-opus-5-5', FOURTH.model]);
    expect(seats('anthropic:claude-opus-5-5')).toEqual(['gemini:gemini-4-neon', 'gemini:gemini-4-carbon', 'openai:gpt-6.2-astra', FOURTH.model]);
  });

  test('each family carries 1.0, Neon and Carbon half each, and a tie or a failed vote is cant_tell', () => {
    const seat = [...votersFor('openai:gpt-6.2-sol').ledger, FOURTH];
    const v = (...labels: Array<string | null>): Vote[] => seat.map((m, i) => ({ model: m.model, label: labels[i], error: null }));
    expect(weightedMajority(v('none', 'complete', 'complete', 'complete'), seat)).toBe('complete');
    expect(weightedMajority(v('none', 'none', 'complete', 'complete'), seat)).toBe('complete');
    expect(weightedMajority(v('none', 'complete', 'none', 'complete'), seat)).toBe(CANT_TELL);
    expect(weightedMajority(v('none', 'none', 'none', null), seat)).toBe('none');
    expect(weightedMajority(v('none', 'none', null, 'complete'), seat)).toBe(CANT_TELL);
    expect(weightedMajority(v('partial', null, 'partial', null), seat)).toBe(CANT_TELL);
  });

  test('a fourth-family reply line holds the strict contract', () => {
    expect(externalVote('{"id":"a","label":"none","reason":"r"}').vote.label).toBe('none');
    expect(externalVote('{"id":"a","label":"cant_tell","reason":"r"}').vote.label).toBe(CANT_TELL);
    for (const bad of ['{"id":"a","label":"none"}', '{"id":"a","label":"maybe","reason":"r"}', '{"id":"a","label":"none","reason":"r","x":1}', 'not json', '[1]'])
      expect(externalVote(bad).vote.label).toBeNull();
  });
});

describe('a keyless run', () => {
  function upstream(answer: (truth: string) => string) {
    const units = (JSON.parse(readFileSync(join(tmp, 'run', 'items.json'), 'utf8')).drawn as Record<string, Unit[]>);
    const truth = new Map(Object.values(units).flat().map(u => [panelPrompt(TASK, u.item), u.verdict]));
    const seen: Array<{ path: string; auth: string; model: string }> = [];
    const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
      const body = await req.json() as { model: string; messages: Array<{ content: string }> };
      const path = new URL(req.url).pathname;
      seen.push({ path, auth: (req.headers.get('authorization') ?? '') + (req.headers.get('x-api-key') ?? ''), model: body.model });
      const text = JSON.stringify({ label: answer(truth.get(body.messages[0].content)!), reason: 'fake' });
      return path === '/v1/messages'
        ? Response.json({ content: [{ type: 'text', text }], usage: { input_tokens: 300, output_tokens: 20 } })
        : Response.json({ choices: [{ message: { content: text } }], usage: { prompt_tokens: 300, completion_tokens: 20, total_tokens: 320 } });
    } });
    return { url: `http://127.0.0.1:${server.port}`, seen, stop: () => server.stop(true) };
  }

  test('items, label, import and report: the gates pass, no key leaves, and a keyless report never passes', async () => {
    const out = join(tmp, 'run');
    await main(['items', '--cells', join(tmp, 'cells'), '--expect-cells', 'beam-100k-a,beam-100k-b', '--out', out]);
    await expect(main(['items', '--cells', join(tmp, 'cells'), '--expect-cells', 'beam-100k-a,beam-100k-b', '--out', out])).rejects.toThrow(/fresh --out/);
    const up = upstream(t => t);
    try {
      await main(['label', '--out', out, '--budget-ledger', join(tmp, 'run.db'), '--budget-usd', '5', '--keyless-upstream', up.url]);
    } finally { up.stop(); }
    expect(new Set(up.seen.map(s => s.auth))).toEqual(new Set(['']));
    expect(new Set(up.seen.map(s => s.model))).toEqual(new Set(['gemini-4-neon', 'gemini-4-carbon', 'gpt-6.2-astra', 'claude-opus-5-5']));
    const units = JSON.parse(readFileSync(join(out, 'items.json'), 'utf8')).drawn as Record<string, Unit[]>;
    const verdict = new Map(Object.values(units).flat().map(u => [u.id, u.verdict]));
    const replies = readFileSync(join(out, 'blind', 'chunk-01.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l).id as string);
    const rest = ['chunk-02', 'chunk-03', 'chunk-04', 'chunk-05', 'chunk-06', 'chunk-07', 'chunk-08']
      .flatMap(n => readFileSync(join(out, 'blind', `${n}.jsonl`), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l).id as string));
    const file = join(tmp, 'grok.jsonl');
    writeFileSync(file, [...replies, ...rest].map(id => JSON.stringify({ id, label: verdict.get(id), reason: 'r' })).join('\n') + '\n');
    await main(['import', '--out', out, '--file', file, '--keyless']);
    expect(process.exitCode).toBe(0);
    await main(['import', '--out', out, '--file', file, '--keyless']);
    expect(process.exitCode).toBe(3);
    expect(existsSync(join(out, 'external-votes.jsonl'))).toBe(false);
    process.exitCode = 0;
    await main(['report', '--out', out, '--keyless']);
    const report = JSON.parse(readFileSync(join(out, 'judge-check.keyless.json'), 'utf8'));
    expect(report.judges.map((j: any) => [j.r138.passes, j.r138.kappa, j.r138.decided, j.r138.families])).toEqual(JUDGES.map(() => [true, 1, PER_JUDGE, 3]));
    expect(report.judges.map((j: any) => j.ledger_only?.families ?? null)).toEqual([null, 2, 2]);
    expect(report.judges[0].astra_opus).toEqual({ both_decided: PER_JUDGE, agree: PER_JUDGE, agreement: 1 });
    expect([report.passes, report.disclosure, process.exitCode]).toEqual([false, 'checked by a model panel, not people', 7]);
  });

  test('a panel that disagrees fails, and a missing fourth-family vote counts against it', async () => {
    const out = join(tmp, 'disagree');
    await main(['items', '--cells', join(tmp, 'cells'), '--expect-cells', 'beam-100k-a,beam-100k-b', '--out', out]);
    const flip = (t: string) => (t === 'complete' ? 'none' : 'complete');
    const units = JSON.parse(readFileSync(join(out, 'items.json'), 'utf8')).drawn as Record<string, Unit[]>;
    const truth = new Map(Object.values(units).flat().map(u => [panelPrompt(TASK, u.item), u.verdict]));
    const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
      const body = await req.json() as { messages: Array<{ content: string }> };
      const text = JSON.stringify({ label: flip(truth.get(body.messages[0].content)!), reason: 'fake' });
      return new URL(req.url).pathname === '/v1/messages' ? Response.json({ content: [{ type: 'text', text }], usage: { input_tokens: 1, output_tokens: 1 } }) : Response.json({ choices: [{ message: { content: text } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
    } });
    try { await main(['label', '--out', out, '--budget-ledger', join(tmp, 'disagree.db'), '--budget-usd', '5', '--keyless-upstream', `http://127.0.0.1:${server.port}`]); } finally { server.stop(true); }
    await main(['report', '--out', out, '--keyless']);
    const report = JSON.parse(readFileSync(join(out, 'judge-check.keyless.json'), 'utf8'));
    expect(report.judges.every((j: any) => !j.r138.passes)).toBe(true);
    expect(report.judges[1].r138.failures.join('; ')).toMatch(/xai:grok-4.7 failed 130 of 130 votes/);
  });
});

describe('reask', () => {
  test('a trailing object is found only when it keeps the contract', () => {
    expect(trailingLabel('It is positive.\n\n{"label": "complete", "reason": "r"}')).toBe('complete');
    expect(trailingLabel('{"label": "none", "reason": "r"}')).toBe('none');
    expect(trailingLabel('no object {"label": "maybe", "reason": "r"}')).toBeNull();
    expect(trailingLabel(null)).toBeNull();
  });

  test('each format-broken vote is asked once, blind, with both replies kept, and a second reask sends nothing', async () => {
    const out = join(tmp, 'reask');
    await main(['items', '--cells', join(tmp, 'cells'), '--expect-cells', 'beam-100k-a,beam-100k-b', '--out', out]);
    const units = JSON.parse(readFileSync(join(out, 'items.json'), 'utf8')).drawn as Record<string, Unit[]>;
    const truth = new Map(Object.values(units).flat().map(u => [panelPrompt(TASK, u.item), u.verdict]));
    const broken = new Set(units['openai:gpt-6.2-sol'].slice(0, 2).map(u => panelPrompt(TASK, u.item)));
    const asked: string[] = [];
    const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
      const body = await req.json() as { model: string; messages: Array<{ content: string }> };
      const prompt = body.messages[0].content, reask = prompt.endsWith(`\n\n${REASK_LINE}`);
      const base = reask ? prompt.slice(0, -(REASK_LINE.length + 2)) : prompt;
      if (reask) asked.push(prompt);
      const json = JSON.stringify({ label: truth.get(base)!, reason: 'fake' });
      const text = body.model === 'claude-opus-5-5' && broken.has(base) && !reask ? `The criterion is positive.\n\n${json}` : json;
      return new URL(req.url).pathname === '/v1/messages' ? Response.json({ content: [{ type: 'text', text }], usage: { input_tokens: 1, output_tokens: 1 } }) : Response.json({ choices: [{ message: { content: text } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
    } });
    const ledgerPath = join(tmp, 'reask.db');
    const args = ['--out', out, '--budget-ledger', ledgerPath, '--budget-usd', '5', '--keyless-upstream', `http://127.0.0.1:${server.port}`];
    try {
      await main(['label', ...args]);
      await main(['report', '--out', out, '--keyless']);
      const before = JSON.parse(readFileSync(join(out, 'judge-check.keyless.json'), 'utf8'));
      expect(before.judges[1].format_failures.before_reask).toEqual({ 'gemini:gemini-4-neon': 0, 'gemini:gemini-4-carbon': 0, 'anthropic:claude-opus-5-5': 2 });
      expect(before.judges[1].r138.failures.join('; ')).toMatch(/claude-opus-5-5 failed 2 of 130.*2 format-broken ledger votes were never re-asked/);
      await main(['reask', ...args]);
      expect(asked.length).toBe(2);
      for (const p of asked) expect(broken.has(p.slice(0, -(REASK_LINE.length + 2)))).toBe(true);
      const requests = ledgerStatus({ ledgerPath }).totals?.requests;
      await main(['reask', ...args]);
      expect(asked.length).toBe(2);
      expect(ledgerStatus({ ledgerPath }).totals?.requests).toBe(requests);
    } finally { server.stop(true); }
    const reask = JSON.parse(readFileSync(join(out, 'reask.keyless.json'), 'utf8'));
    expect(reask.votes_sent_this_run).toBe(0);
    expect(reask.rows.map((x: any) => [x.model, x.sent, x.label !== null, x.matches_first_trailing, x.first_reply.startsWith('The criterion'), x.reask_reply.startsWith('{')]))
      .toEqual([['anthropic:claude-opus-5-5', false, true, true, true, true], ['anthropic:claude-opus-5-5', false, true, true, true, true]]);
    const lines = readFileSync(join(out, 'votes.keyless.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
    expect(lines.filter(l => l.model === 'anthropic:claude-opus-5-5' && l.error === 'reply breaks the JSON contract').length).toBe(2);
    await main(['report', '--out', out, '--keyless']);
    const after = JSON.parse(readFileSync(join(out, 'judge-check.keyless.json'), 'utf8'));
    expect(after.judges[1].format_failures).toEqual({ before_reask: { 'gemini:gemini-4-neon': 0, 'gemini:gemini-4-carbon': 0, 'anthropic:claude-opus-5-5': 2 }, after_reask: { 'gemini:gemini-4-neon': 0, 'gemini:gemini-4-carbon': 0, 'anthropic:claude-opus-5-5': 0 } });
    expect(after.judges[1].r138.failures.filter((f: string) => /claude-opus-5-5 failed/.test(f))).toEqual([]);
    expect(after.reask).toEqual({ line: REASK_LINE, reasked: 2, fixed: 2, matches_first_trailing: 2 });
  });
});

describe('reask failures', () => {
  test('a reask is sent at most once: no transport retry, and a claim left without a reply is never resent', async () => {
    const out = join(tmp, 'reask-once');
    await main(['items', '--cells', join(tmp, 'cells'), '--expect-cells', 'beam-100k-a,beam-100k-b', '--out', out]);
    const units = JSON.parse(readFileSync(join(out, 'items.json'), 'utf8')).drawn as Record<string, Unit[]>;
    const truth = new Map(Object.values(units).flat().map(u => [panelPrompt(TASK, u.item), u.verdict]));
    const broken = new Set(units['openai:gpt-6.2-sol'].slice(0, 2).map(u => panelPrompt(TASK, u.item)));
    let reasks = 0;
    const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
      const body = await req.json() as { model: string; messages: Array<{ content: string }> };
      const prompt = body.messages[0].content;
      if (prompt.endsWith(REASK_LINE)) { reasks++; return new Response('busy', { status: 503 }); }
      const json = JSON.stringify({ label: truth.get(prompt)!, reason: 'fake' });
      const text = body.model === 'claude-opus-5-5' && broken.has(prompt) ? `Lead.\n\n${json}` : json;
      return new URL(req.url).pathname === '/v1/messages' ? Response.json({ content: [{ type: 'text', text }], usage: { input_tokens: 1, output_tokens: 1 } }) : Response.json({ choices: [{ message: { content: text } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
    } });
    const args = ['--out', out, '--budget-ledger', join(tmp, 'reask-once.db'), '--budget-usd', '5', '--keyless-upstream', `http://127.0.0.1:${server.port}`];
    try {
      await main(['label', ...args]);
      await main(['reask', ...args]);
      expect(reasks).toBe(2);
      const claims = join(out, 'reask-claims.keyless.jsonl');
      const lines = readFileSync(join(out, 'votes.keyless.jsonl'), 'utf8').split('\n').filter(Boolean);
      writeFileSync(join(out, 'votes.keyless.jsonl'), lines.filter(l => !JSON.parse(l).error?.startsWith('http 503')).join('\n') + '\n');
      await main(['reask', ...args]);
      expect(reasks).toBe(2);
      expect(readFileSync(claims, 'utf8').split('\n').filter(Boolean).length).toBe(2);
    } finally { server.stop(true); }
    const rows = JSON.parse(readFileSync(join(out, 'reask.keyless.json'), 'utf8')).rows;
    expect(rows.map((x: any) => [x.sent, x.label, x.error])).toEqual(Array(2).fill([false, null, 'an earlier reask was claimed and left no reply; not sent again']));
    await main(['report', '--out', out, '--keyless']);
    const report = JSON.parse(readFileSync(join(out, 'judge-check.keyless.json'), 'utf8'));
    expect(report.judges[1].format_failures.after_reask['anthropic:claude-opus-5-5']).toBe(0);
    expect(report.judges[1].r138.failures.join('; ')).toMatch(/claude-opus-5-5 failed 2 of 130/);
  });
});

describe('replay', () => {
  test('a prompt-keyed vote log from before GST-4348 replays every ledger vote and reask label, sending nothing', async () => {
    const out = join(tmp, 'replay');
    await main(['items', '--cells', join(tmp, 'cells'), '--expect-cells', 'beam-100k-a,beam-100k-b', '--out', out]);
    const [a, b] = (JSON.parse(readFileSync(join(out, 'items.json'), 'utf8')).drawn as Record<string, Unit[]>)['openai:gpt-6.2-sol'];
    const legacy = (model: string, prompt: string, text: string, error: string | null = null) => {
      const item = createHash('sha256').update(prompt).digest('hex').slice(0, 16);
      return JSON.stringify({ key: `${model}:${item}`, model, item, config: routeConfig(route({ model, family: model.split(':')[0] === 'gemini' ? 'google' : model.split(':')[0] }, '', null)), text, error, usage: null });
    };
    const neon = 'gemini:gemini-4-neon', opus = 'anthropic:claude-opus-5-5';
    writeFileSync(join(out, 'votes.jsonl'), [
      legacy(neon, panelPrompt(TASK, a.item), '{"label": "complete", "reason": "r"}'),
      legacy(opus, panelPrompt(TASK, b.item), 'It is.\n{"label": "none", "reason": "r"}', 'reply breaks the JSON contract'),
      legacy(opus, reaskPrompt(b.item), '{"label": "none", "reason": "r"}'),
    ].join('\n') + '\n');
    const ledger = (label: string) => JSON.stringify({ keyless: false, votes: { [a.id]: [{ model: neon, label, error: null }], [b.id]: [{ model: opus, label: null, error: 'reply breaks the JSON contract' }, { model: neon, label: null, error: 'fetch failed: timed out' }] } });
    writeFileSync(join(out, 'ledger-votes.json'), ledger('complete'));
    writeFileSync(join(out, 'reask.json'), JSON.stringify({ rows: [{ id: b.id, model: opus, label: 'none' }] }));
    const log = readFileSync(join(out, 'votes.jsonl'), 'utf8');
    await main(['replay', '--out', out]);
    expect(process.exitCode).toBe(0);
    writeFileSync(join(out, 'ledger-votes.json'), ledger('partial'));
    await main(['replay', '--out', out]);
    expect(process.exitCode).toBe(7);
    expect(readFileSync(join(out, 'votes.jsonl'), 'utf8')).toBe(log);
  });
});
