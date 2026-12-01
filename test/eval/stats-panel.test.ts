import { describe, expect, test } from 'bun:test';
import {
  CANT_TELL, PANEL_DISCLOSURE, R131_PANEL, familyOf, labelWithPanel, majority, panelFor, panelJudgeCheck, panelPrompt, parsePanelReply,
  type PanelItem, type PanelMember, type PanelTask, type Vote,
} from '../../eval/runner/stats/panel.ts';

const task: PanelTask = { instructions: 'Decide whether the answer is correct given the reference.', labels: ['correct', 'wrong'] };
const reply = (label: string) => JSON.stringify({ label, reason: 'because' });
const items = (n: number): PanelItem[] => Array.from({ length: n }, (_, i) => ({ id: `i${i}`, question: `Q${i}?`, answer: `A${i}`, reference: `R${i}` }));
const truth = (id: string) => (Number(id.slice(1)) % 3 === 0 ? 'wrong' : 'correct');

describe('the panel', () => {
  test('is the four models R131 names, across three provider families', () => {
    expect(R131_PANEL.map(m => m.model)).toEqual(['gemini:gemini-4-neon', 'gemini:gemini-4-carbon', 'openai:gpt-6.2-astra', 'anthropic:claude-opus-5-5']);
    expect(R131_PANEL.map(m => familyOf(m.model))).toEqual(R131_PANEL.map(m => m.family));
  });

  test("drops the judge's family by default, and only its model on request", () => {
    expect(panelFor('gpt-6-astra').map(m => m.model)).toEqual(['gemini:gemini-4-neon', 'gemini:gemini-4-carbon', 'anthropic:claude-opus-5-5']);
    expect(panelFor('anthropic:claude-opus-5-5').map(m => m.model)).toEqual(['gemini:gemini-4-neon', 'gemini:gemini-4-carbon', 'openai:gpt-6.2-astra']);
    expect(panelFor('anthropic:claude-sonnet-5-5').map(m => m.family)).not.toContain('anthropic');
    expect(panelFor('gemini:gemini-4-neon', 'model').map(m => m.model)).toEqual(['gemini:gemini-4-carbon', 'openai:gpt-6.2-astra', 'anthropic:claude-opus-5-5']);
    expect(panelFor('gemini:gemini-4-neon-001', 'model').map(m => m.model)).not.toContain('gemini:gemini-4-neon');
    expect(panelFor('gemini-4-carbon-preview-11-2026', 'model').map(m => m.model)).not.toContain('gemini:gemini-4-carbon');
  });

  test('reads vendor-path, slash-form and mixed-case ids, and refuses a judge of no known family', () => {
    expect(familyOf('openrouter:openai/gpt-6.2-astra')).toBe('openai');
    expect(familyOf('google/gemini-3.8-flash')).toBe('google');
    expect(panelFor('openrouter:openai/gpt-6.2-astra').map(m => m.family)).not.toContain('openai');
    expect(panelFor('openai/gpt-6.2-sol').map(m => m.family)).not.toContain('openai');
    expect(panelFor('openrouter:google/gemini-4-neon', 'model').map(m => m.model)).not.toContain('gemini:gemini-4-neon');
    expect(panelFor('Gemini-4-Neon-001', 'model').map(m => m.model)).not.toContain('gemini:gemini-4-neon');
    expect(() => panelFor('openrouter:openai/gpt-4o-mini')).toThrow(/suspended/);
    expect(() => panelFor('openai/gpt-4o')).toThrow(/suspended/);
    expect(() => panelFor('openrouter:particle/particle-1')).toThrow(/never judges a counted cell/);
    expect(() => panelFor('mystery-model-9')).toThrow(/no known family/);
  });

  test('refuses a panel under three voters, a particle-1 judge and a suspended gpt-4o judge', () => {
    expect(() => panelFor('gemini-4-neon')).toThrow(/2 voters; it needs 3/);
    expect(() => panelFor('particle:particle-1')).toThrow(/never judges a counted cell/);
    expect(() => panelFor('openai:gpt-4o-2024-08-06')).toThrow(/suspended/);
    expect(() => panelFor('gpt-4o-mini')).toThrow(/suspended/);
    expect(() => panelFor('openai:chatgpt-4o-latest')).toThrow(/suspended/);
    expect(() => panelFor('openai:ft:gpt-4o-mini:acme::abc123')).toThrow(/suspended/);
    expect(() => panelFor('GPT4o')).toThrow(/suspended/);
  });
});

describe('blind prompts and the strict JSON contract', () => {
  test('the prompt carries the task, the item and the labels with cant_tell, and nothing about the judge', () => {
    const p = panelPrompt(task, { id: 'secret-id-7', question: 'When?', answer: 'Tuesday', reference: 'Tuesday' });
    for (const s of ['Decide whether', 'When?', 'Tuesday', '"correct", "wrong", "cant_tell"', '{"label": "<label>", "reason": "<one sentence>"}']) expect(p).toContain(s);
    expect(p).not.toContain('secret-id-7');
    expect(panelPrompt(task, { id: 'x', question: 'q', answer: 'a' })).not.toContain('Reference answer');
  });

  test('accepts exactly one object with label and reason, bare or in one json fence', () => {
    expect(parsePanelReply(reply('correct'), task.labels)).toBe('correct');
    expect(parsePanelReply(`  \n${reply('wrong')}\n`, task.labels)).toBe('wrong');
    expect(parsePanelReply('```json\n' + reply(CANT_TELL) + '\n```', task.labels)).toBe(CANT_TELL);
  });

  test('rejects prose around the object, extra or missing keys, wrong types and labels outside the set', () => {
    for (const bad of [
      `Sure! ${reply('correct')}`, `${reply('correct')} done`, '{"label": "correct"}', '{"label": "correct", "reason": "x", "score": 1}',
      '{"label": 1, "reason": "x"}', '{"label": "correct", "reason": null}', reply('maybe'), '[]', 'null', 'not json', '',
    ]) expect(parsePanelReply(bad, task.labels)).toBeNull();
  });
});

describe('majority', () => {
  const v = (...labels: Array<string | null>): Vote[] => labels.map((label, i) => ({ model: `m${i}`, label, error: label === null ? 'failed' : null }));
  test("two of three seated voters decide; a split, a can't-tell majority or failures without a majority are cant_tell", () => {
    expect(majority(v('correct', 'correct', 'wrong'), 3)).toBe('correct');
    expect(majority(v('correct', 'wrong', CANT_TELL), 3)).toBe(CANT_TELL);
    expect(majority(v(CANT_TELL, CANT_TELL, 'wrong'), 3)).toBe(CANT_TELL);
    expect(majority(v('correct', null, null), 3)).toBe(CANT_TELL);
    expect(majority(v('correct', 'correct', null), 3)).toBe('correct');
  });
});

describe('labelling and the judge check', () => {
  test('every voter labels every item in its own seeded order, and never sees the judge', async () => {
    const seen = new Map<string, string[]>();
    const voter = async (m: PanelMember, prompt: string) => {
      const id = /Q(\d+)\?/.exec(prompt)![1];
      seen.set(m.model, [...(seen.get(m.model) ?? []), id]);
      return reply(truth(`i${id}`));
    };
    const out = await labelWithPanel({ judge: 'openai:gpt-6.2-astra', task, items: items(30), voter, seed: 11 });
    expect(out.voters.map(m => m.model)).toEqual(['gemini:gemini-4-neon', 'gemini:gemini-4-carbon', 'anthropic:claude-opus-5-5']);
    expect([...seen.keys()].sort()).toEqual(out.voters.map(m => m.model).sort());
    for (const order of seen.values()) expect([...order].sort()).toEqual(items(30).map(i => i.id.slice(1)).sort());
    expect(new Set([...seen.values()].map(o => o.join(','))).size).toBe(3);
    expect(out.labels.every(l => l.label === truth(l.id) && l.votes.length === 3)).toBe(true);
    const again = await labelWithPanel({ judge: 'openai:gpt-6.2-astra', task, items: items(30), voter: async (m, p) => reply(truth(`i${/Q(\d+)\?/.exec(p)![1]}`)), seed: 11 });
    expect(again.labels).toEqual(out.labels);
  });

  test('a thrown call and a broken reply are failed votes with their reasons', async () => {
    const voter = async (m: PanelMember) => {
      if (m.model.includes('carbon')) throw new Error('503 from provider');
      return m.model.includes('opus') ? 'I think it is correct' : reply('correct');
    };
    const out = await labelWithPanel({ judge: 'gpt-6.2-astra', task, items: items(2), voter, seed: 1 });
    expect(out.labels[0].votes.map(v => v.error)).toEqual([null, '503 from provider', 'reply breaks the JSON contract']);
    expect(out.labels.every(l => l.label === CANT_TELL)).toBe(true);
  });

  test('refuses an item id given twice', async () => {
    await expect(labelWithPanel({ judge: 'gpt-6.2-astra', task, items: [...items(2), items(1)[0]], voter: async () => reply('correct'), seed: 1 })).rejects.toThrow(/appears twice/);
  });

  const run = async (n: number, judgeOf: (id: string) => string, voter?: (m: PanelMember, p: string) => Promise<string>) => {
    const out = await labelWithPanel({ judge: 'gpt-6-astra', task, items: items(n), voter: voter ?? (async (_m, p) => reply(truth(`i${/Q(\d+)\?/.exec(p)![1]}`))), seed: 3 });
    const verdicts = new Map(items(n).map(i => [i.id, judgeOf(i.id)]));
    return panelJudgeCheck({ judge: 'gpt-6-astra', voters: out.voters, labels: out.labels, verdicts, classes: task.labels, minPerClass: 10 });
  };

  test('a judge that matches the panel on 120 items passes, carrying the disclosure', async () => {
    const c = await run(120, truth);
    expect(c.passes).toBe(true);
    expect(c.counted).toBe(120);
    expect(c.kappa.kappa).toBe(1);
    expect(c.disclosure).toBe(PANEL_DISCLOSURE);
  });

  test('fails under 100 counted items, on low kappa, and on an always-correct judge', async () => {
    expect((await run(90, truth)).failures.join(' ')).toContain('90 counted items');
    const flipped = await run(120, id => (Number(id.slice(1)) % 2 ? 'correct' : 'wrong'));
    expect(flipped.passes).toBe(false);
    expect(flipped.failures.join(' ')).toMatch(/kappa -?0\.\d+ < 0.6/);
    const yes = await run(120, () => 'correct');
    expect(yes.passes).toBe(false);
    expect(yes.kappa.kappa).toBe(0);
  });

  test('a panel and judge on one class throughout have no kappa, and cant_tell items do not count', async () => {
    const c = await run(120, () => 'correct', async () => reply('correct'));
    expect(c.kappa.refusal).toBe('single_class');
    expect(c.passes).toBe(false);
    const mixed = await run(130, truth, async (m, p) => {
      const id = Number(/Q(\d+)\?/.exec(p)![1]);
      const split: Record<string, string> = { 'gemini:gemini-4-neon': 'correct', 'gemini:gemini-4-carbon': 'wrong', 'anthropic:claude-opus-5-5': CANT_TELL };
      return reply(id < 10 ? split[m.model] : truth(`i${id}`));
    });
    expect(mixed.cant_tell).toBe(10);
    expect(mixed.counted).toBe(120);
    expect(mixed.passes).toBe(true);
  });

  test('a judge with no verdict on more than 1% of the decided items fails, even with 100 counted items left', async () => {
    const out = await labelWithPanel({ judge: 'gpt-6-astra', task, items: items(120), voter: async (_m, p) => reply(truth(`i${/Q(\d+)\?/.exec(p)![1]}`)), seed: 3 });
    const verdicts = new Map(items(120).filter(i => Number(i.id.slice(1)) >= 3).map(i => [i.id, truth(i.id)]));
    const c = panelJudgeCheck({ judge: 'gpt-6-astra', voters: out.voters, labels: out.labels, verdicts, classes: task.labels, minPerClass: 10 });
    expect(c.counted).toBe(117);
    expect(c.no_verdict).toBe(3);
    expect(c.failures).toEqual(['the judge gave no verdict on 3 of 120 decided items']);
    const one = new Map(items(120).filter(i => i.id !== 'i5').map(i => [i.id, truth(i.id)]));
    expect(panelJudgeCheck({ judge: 'gpt-6-astra', voters: out.voters, labels: out.labels, verdicts: one, classes: task.labels, minPerClass: 10 }).passes).toBe(true);
  });

  test("the check fails when the voters aren't the judge's panel, so one judge's labels can't certify another", async () => {
    const astra = await labelWithPanel({ judge: 'gpt-6-astra', task, items: items(120), voter: async (_m, p) => reply(truth(`i${/Q(\d+)\?/.exec(p)![1]}`)), seed: 3 });
    const verdicts = new Map(items(120).map(i => [i.id, truth(i.id)]));
    const reused = panelJudgeCheck({ judge: 'anthropic:claude-opus-5-5', voters: astra.voters, labels: astra.labels, verdicts, classes: task.labels, minPerClass: 10 });
    expect(reused.passes).toBe(false);
    expect(reused.failures).toContain("anthropic:claude-opus-5-5 isn't eligible to vote on a check of anthropic:claude-opus-5-5 (exclude family)");
    const forged = panelJudgeCheck({ judge: 'gpt-6-astra', voters: astra.voters.slice(0, 2), labels: astra.labels, verdicts, classes: task.labels, minPerClass: 10 });
    expect(forged.failures.join(' ')).toContain('votes from anthropic:claude-opus-5-5, which is not a seated voter');
    const neon = await labelWithPanel({ judge: 'gemini:gemini-4-neon', exclude: 'model', task, items: items(120), voter: async (_m, p) => reply(truth(`i${/Q(\d+)\?/.exec(p)![1]}`)), seed: 3 });
    expect(panelJudgeCheck({ judge: 'gemini:gemini-4-neon', exclude: 'model', voters: neon.voters, labels: neon.labels, verdicts, classes: task.labels, minPerClass: 10 }).passes).toBe(true);
    expect(panelJudgeCheck({ judge: 'gemini:gemini-4-neon', voters: neon.voters, labels: neon.labels, verdicts, classes: task.labels, minPerClass: 10 }).passes).toBe(false);
  });

  test('the seated voters must be the whole eligible panel, each seated once', async () => {
    const opus = await labelWithPanel({ judge: 'anthropic:claude-opus-5-5', task, items: items(120), voter: async (_m, p) => reply(truth(`i${/Q(\d+)\?/.exec(p)![1]}`)), seed: 3 });
    const verdicts = new Map(items(120).map(i => [i.id, truth(i.id)]));
    const check = (voters: typeof opus.voters) => {
      const labels = opus.labels.map(l => ({ ...l, votes: voters.map(m => l.votes.find(v => v.model === m.model)!) }));
      return panelJudgeCheck({ judge: 'anthropic:claude-opus-5-5', voters, labels, verdicts, classes: task.labels, minPerClass: 10 });
    };
    expect(check(opus.voters).passes).toBe(true);
    const short = check(opus.voters.slice(0, 2));
    expect(short.passes).toBe(false);
    expect(short.failures).toContain('openai:gpt-6.2-astra is eligible to vote on a check of anthropic:claude-opus-5-5 but is not seated');
    const twice = check([opus.voters[0], opus.voters[0], opus.voters[1]]);
    expect(twice.passes).toBe(false);
    expect(twice.failures).toContain('gemini:gemini-4-neon is seated more than once');
  });

  test('the plan must state a per-class minimum of at least 1', async () => {
    const out = await labelWithPanel({ judge: 'gpt-6-astra', task, items: items(120), voter: async (_m, p) => reply(truth(`i${/Q(\d+)\?/.exec(p)![1]}`)), seed: 3 });
    const verdicts = new Map(items(120).map(i => [i.id, truth(i.id)]));
    for (const minPerClass of [0, -1, 0.5, Number.NaN]) {
      expect(() => panelJudgeCheck({ judge: 'gpt-6-astra', voters: out.voters, labels: out.labels, verdicts, classes: task.labels, minPerClass })).toThrow(/minPerClass/);
    }
  });

  test('a voter failing more than 1% of its votes refuses the check', async () => {
    let calls = 0;
    const c = await run(120, truth, async (m, p) => {
      if (m.model.includes('neon') && calls++ < 2) throw new Error('timeout');
      return reply(truth(`i${/Q(\d+)\?/.exec(p)![1]}`));
    });
    expect(c.failed_votes['gemini:gemini-4-neon']).toBe(2);
    expect(c.failures.join(' ')).toContain('gemini:gemini-4-neon failed 2 of 120 votes');
    expect(c.passes).toBe(false);
  });
});
