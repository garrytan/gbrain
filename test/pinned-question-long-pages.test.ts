/**
 * #13516: someone adds a correction at the end of a long page. The pinned answer reads `contradicted`, the refresh is
 * paid for, and the old answer comes back marked `fresh`, because the model was given only the first 1,500 characters.
 *
 * 1. Protects: what a refresh gives the model of a long page includes the passages that bear on the question and, always,
 *    the newer evidence that disagrees with the current answer.
 * 2. Fails when: an old answer is published as fresh after a correction the model never saw, an answer deep in a long
 *    list is never found, or a short page or the size of an excerpt changes.
 * 3. Existing coverage: pinned-questions-contradictions covers detecting the disagreement, on short pages only.
 * 4. Real seams: pinQuestion, questionStatus and refreshQuestion over PGLite and Postgres; only the model is a stub.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { pageParagraphs } from '../src/core/paragraphs.ts';
import { excerptPage } from '../src/core/questions/excerpt.ts';
import type { QuestionChatFn } from '../src/core/questions/refresh.ts';
import { pinQuestion, questionStatus, refreshQuestion } from '../src/core/questions/service.ts';
import { MODEL, localCtx, newSource, page, putPage } from './helpers/pinned-questions-fixture.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const ENTITY = 'companies/umbra-example';
const QUESTION = 'Where is Umbra example based?';
const log = (n: number, sep: string) => Array.from({ length: n }, (_, i) => `- Log ${i + 1}: the office plants were watered, the meeting room was booked and the kettle was replaced.`).join(sep);

for (const backend of testBackends()) {
  describe(`[${backend}] a pinned question reads what bears on it in a long page`, () => {
    let engine: BrainEngine;
    let close: () => Promise<unknown>;
    beforeAll(async () => {
      ({ engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined));
      await engine.setConfig('models.standing_questions', MODEL);
    }, 120_000);
    afterAll(async () => { await close(); }, 60_000);

    /** Answers with the last city the evidence names, a line marked as newer first, and cites that line. */
    function model(pattern = /is based in (\w+)/g, verb = '') {
      const prompts: string[] = [];
      const chat: QuestionChatFn = async (req) => {
        prompts.push(req.user);
        const named = req.user.split('\n').flatMap(line => {
          const ref = /^(E\d+): /.exec(line)?.[1];
          const said = [...line.matchAll(pattern)].pop();
          return ref && said ? [{ newer: line.includes('newer than the last answer'), sentence: { text: `Umbra example ${verb}${said[0]}.`, cite: [ref] } }] : [];
        });
        const pick = named.filter(n => n.newer).pop() ?? named[named.length - 1];
        return { text: JSON.stringify({ sentences: pick ? [pick.sentence] : [], gaps: [] }), usage: { input_tokens: 1, output_tokens: 1 }, model: MODEL };
      };
      return { prompts, chat };
    }

    async function pinned(body: string, pattern?: RegExp, question = QUESTION, verb?: string) {
      const src = await newSource(engine);
      const ctx = localCtx(engine, src);
      const { prompts, chat } = model(pattern, verb);
      await putPage(engine, src, ENTITY, page('company', 'Umbra example', body));
      const run = <T>(fn: () => Promise<T>) => withEnv({ ANTHROPIC_API_KEY: 'sk-test' }, fn);
      const id = (await run(() => pinQuestion(ctx, { question, scope: { entity: ENTITY } }, { chat }))).receipt.id;
      const show = (r: { freshness: string; answer?: Array<{ text: string }> | null }) => ({ freshness: r.freshness, answer: (r.answer ?? []).map(s => s.text) });
      return {
        src, prompts,
        edit: async (next: string) => putPage(engine, src, ENTITY, page('company', 'Umbra example', next), (await engine.readPageSnapshot(ENTITY, { sourceId: src }))!.revision!),
        status: async () => show(await questionStatus(ctx, { id }) as never),
        refresh: async (full = false) => { await run(() => refreshQuestion(ctx, { id, full }, { chat })); return show(await questionStatus(ctx, { id }) as never); },
      };
    }

    test('a correction at the end of a long page replaces the old answer', async () => {
      const body = `Umbra example is based in Turin.\n\n${log(24, '\n\n')}`;
      const q = await pinned(body);
      expect(await q.status()).toEqual({ freshness: 'fresh', answer: ['Umbra example is based in Turin.'] });
      await q.edit(`${body}\n\nUmbra example is based in Bergen.`);
      expect((await q.status()).freshness).toBe('stale');
      expect(await q.refresh()).toEqual({ freshness: 'fresh', answer: ['Umbra example is based in Bergen.'] });
      expect(q.prompts[1]).toContain('newer than the last answer and disagrees with it] Umbra example is based in Bergen.');
      expect(q.prompts[1]).toContain('Umbra example is based in Turin.');
    }, 60_000);

    test('the same inside one long list without blank lines', async () => {
      const body = `- Umbra example is based in Turin.\n${log(60, '\n')}`;
      const q = await pinned(body);
      await q.edit(`${body}\n- Umbra example is based in Bergen.\n${log(40, '\n').replaceAll('Log', 'Entry')}`);
      expect(await q.refresh()).toEqual({ freshness: 'fresh', answer: ['Umbra example is based in Bergen.'] });
    }, 60_000);

    test('an answer the old refresh already published as fresh is corrected by a full refresh', async () => {
      const body = `Umbra example is based in Turin.\n\n${log(24, '\n\n')}`;
      const q = await pinned(body);
      await q.edit(`${body}\n\nUmbra example is based in Bergen.`);
      await engine.executeRaw(`UPDATE pinned_questions SET watermark_at = now() + interval '1 second', watermark_generation = (SELECT max(generation) FROM pages) WHERE source_id = $1`, [q.src]);
      expect(await q.status()).toEqual({ freshness: 'fresh', answer: ['Umbra example is based in Turin.'] });
      expect(await q.refresh(true)).toEqual({ freshness: 'fresh', answer: ['Umbra example is based in Bergen.'] });
    }, 60_000);

    test('a first answer is found far down a long page, also in a script without spaces', async () => {
      const deep = await pinned(`${log(24, '\n\n')}\n\nUmbra example is based in Bergen.\n\n${log(24, '\n\n').replaceAll('Log', 'Entry')}`);
      expect((await deep.status()).answer).toEqual(['Umbra example is based in Bergen.']);
      const filler = Array.from({ length: 120 }, (_, i) => `第${i + 1}天,办公室的植物浇了水,会议室已经预订。`).join('');
      const chinese = await pinned(`${filler}公司总部位于卑尔根。${filler}`, /总部位于卑尔根/g, '公司总部位于哪里');
      expect((await chinese.status()).answer).toEqual(['Umbra example 总部位于卑尔根.']);
    }, 60_000);

    test('a note that disagrees is read although many newer notes name the entity', async () => {
      const q = await pinned('Umbra example is based in Turin.');
      await putPage(engine, q.src, 'notes/move', page('note', 'Move', 'Umbra example is based in Bergen.'));
      for (let i = 0; i < 20; i++) await putPage(engine, q.src, `notes/visit-${i}`, page('note', `Visit ${i}`, `Visit ${i} to Umbra example went well.`));
      expect((await q.status()).freshness).toBe('stale');
      expect(await q.refresh()).toEqual({ freshness: 'fresh', answer: ['Umbra example is based in Bergen.'] });
    }, 120_000);

    test('a fact that disagrees is read although thirty newer facts name the entity', async () => {
      const q = await pinned('Umbra example is based in Turin.');
      const fact = (text: string, days: number) => engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES ($1, $2, $3, 'fact', 'test', 'world', 1, now() - $4 * interval '1 day')`, [q.src, ENTITY, text, days]);
      await fact('Umbra example is based in Bergen', 90);
      for (let i = 0; i < 35; i++) await fact(`Umbra example held meeting number ${i}`, 1);
      expect((await q.status()).freshness).toBe('stale');
      expect(await q.refresh()).toEqual({ freshness: 'fresh', answer: ['Umbra example is based in Bergen.'] });
    }, 60_000);

    test('a page that repeats the answer is read only for what it says against it', async () => {
      const q = await pinned('Umbra example is based in Turin.');
      await putPage(engine, q.src, 'notes/digest', page('note', 'Digest', 'Umbra example is based in Turin.\n\nThe digest was printed twice.\n\nUmbra example is based in Bergen.'));
      expect(await q.refresh()).toEqual({ freshness: 'fresh', answer: ['Umbra example is based in Bergen.'] });
      expect(q.prompts[1]).not.toContain('The digest was printed twice.');
    }, 60_000);

    test('the same inside one paragraph: the copied answer never comes back as newer evidence', async () => {
      const q = await pinned('Umbra example is based in Turin.');
      await putPage(engine, q.src, 'notes/digest', page('note', 'Digest', 'Umbra example is based in Turin. The digest was printed twice. Umbra example is based in Bergen.'));
      expect(await q.refresh()).toEqual({ freshness: 'fresh', answer: ['Umbra example is based in Bergen.'] });
      const digest = q.prompts[1]!.split('\n').filter(l => l.includes('[page notes/digest'));
      expect(digest).toHaveLength(1);
      expect(digest[0]).toContain('Umbra example is based in Bergen.');
      expect(digest[0]).not.toContain('Turin');
      expect(digest[0]).not.toContain('printed twice');
    }, 60_000);

    test('an answer in the opening is read although every line of a long log shares more words with the question', async () => {
      const visits = (n: number) => `HQ in Bergen since March 2026, with 40 people and a small shop on the harbour.\n\n## Log\n\n${Array.from({ length: n }, (_, i) => `- Visit ${i + 1}: a call with Umbra example about photos.`).join('\n')}`;
      const pattern = /HQ in (\w+)/g;
      const q = await pinned(visits(8), pattern);
      const bergen = { freshness: 'fresh', answer: ['Umbra example HQ in Bergen.'] };
      expect(await q.status()).toEqual(bergen);
      for (const n of [20, 45]) {
        await q.edit(visits(n));
        expect(await q.refresh(true)).toEqual(bergen);
      }
    }, 60_000);

    test('the line the current answer rests on is read again although earlier lines of the log fill the rest', async () => {
      const moved = (n: number) => `HQ in Bergen since March 2026, with 40 people and a small shop on the harbour.\n\n## Log\n\n${Array.from({ length: n }, (_, i) => i === 20
        ? '- Visit 21: Umbra example moved into the new office, HQ in Lisbon from now on.' : `- Visit ${i + 1}: a call with Umbra example about the new photos for the catalogue.`).join('\n')}`;
      const q = await pinned(moved(8), /HQ in (\w+)/g, QUESTION, 'has its ');
      const lisbon = { freshness: 'fresh', answer: ['Umbra example has its HQ in Lisbon.'] };
      for (const n of [21, 24, 60]) {
        await q.edit(moved(n));
        expect(await q.refresh()).toEqual(lisbon);
        expect(q.prompts.at(-1)).toContain('HQ in Bergen since');
        expect(q.prompts.at(-1)).toContain('HQ in Lisbon from now on');
      }
    }, 60_000);

    test('a page within the limit is given whole and in order', async () => {
      const q = await pinned('Umbra example is based in Turin.\n\nIt sells lamps.\n\nThe canteen opens at noon.');
      const items = q.prompts[0]!.split('\n').filter(l => /^E\d+: \[page/.test(l)).map(l => l.slice(l.indexOf(']') + 2));
      expect(items).toEqual(['Umbra example is based in Turin.', 'It sells lamps.', 'The canteen opens at noon.']);
      expect(q.prompts[0]).not.toContain('newer than the last answer');
    }, 60_000);
  });
}

test('an excerpt keeps the limit, names its paragraphs, and falls back to the opening', () => {
  const paragraphs = pageParagraphs(`Umbra example makes lamps.\n\n${log(80, '\n\n')}\n\nIts lamps are sold in Bergen.`);
  const wants = { limit: 1_500, must: [], hits: [] };
  const lamps = excerptPage(paragraphs, { ...wants, question: 'Where are the lamps sold?' });
  expect(lamps.map(e => e.text)).toContain('Its lamps are sold in Bergen.');
  const other = excerptPage(paragraphs, { ...wants, question: 'Who won the regatta?' });
  expect(other.slice(0, 3).map(e => e.text)).toEqual(paragraphs.slice(0, 3).map(p => p.text));
  for (const e of [...lamps, ...other]) expect(paragraphs).toContain(e.paragraph);
  for (const got of [lamps, other]) expect(got.reduce((n, e) => n + e.text.length, 0)).toBeLessThanOrEqual(1_500);
  const long = pageParagraphs(`${'lorem ipsum dolor '.repeat(300)}the regatta was won by Alice example ${'sit amet elit '.repeat(300)}`);
  const [cut] = excerptPage(long, { ...wants, question: 'Who won the regatta?' });
  expect(cut!.text).toContain('regatta was won by Alice');
  expect(cut!.text.length).toBeLessThan(1_600);
});

test('the passage that was found to disagree is read, not an earlier one that names the same value', () => {
  const visits = Array.from({ length: 60 }, (_, i) => `Where Umbra example is based came up on visit ${i + 1}.`).join(' ');
  const paragraphs = pageParagraphs(`Umbra example is not based in Bergen. ${visits} Umbra example is based in Bergen. The kettle was replaced.`);
  const must = [{ paragraph_id: paragraphs[0]!.id, value: 'Bergen', quote: 'Umbra example is based in Bergen.' }];
  const [got] = excerptPage(paragraphs, { question: QUESTION, limit: 300, must, hits: [] });
  expect(got).toMatchObject({ disagrees: true });
  expect(got!.text).toContain('Umbra example is based in Bergen.');
});
