/**
 * A change of facts.extraction_model on a segmented page, shared by the PGLite arm
 * (test/large-pages/facts-model-change.test.ts) and the Postgres arm (test/e2e/facts-model-change-postgres.test.ts).
 * Fake extractors and a fake chat transport only.
 *
 * 1. Protects: the text an earlier model read isn't sent to a new one, for conversation facts and the facts backstop:
 *    after the switch an unchanged page calls no model, and an append calls it for the new windows only and keeps every
 *    live window's fact (same ids). It holds for rows written before they named their model (a priced model), for rows of a
 *    model without a price that do, and back again. A window the earlier model failed on goes to the new one.
 * 2. Fails when: a model change makes a page's windows due again, or replaces facts of text nobody changed.
 */
import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../../src/core/engine.ts';
import { __setChatTransportForTests, type ChatOpts, type ChatResult } from '../../src/core/ai/gateway.ts';
import { runFactsBackstop } from '../../src/core/facts/backstop.ts';
import { truthLead } from '../../src/core/page-body/segment-blocks.ts';
import { PAGE_EMBED_CAP_KEY } from '../../src/core/page-embedding-budget.ts';
import { PAGE_DERIVATION_CAP_KEY } from '../../src/core/page-spend.ts';
import type { AppendBrain } from './append-brain.ts';
import { chatDays, chatPage, derivations, extract, factsOf } from './conversation-facts-incremental-cases.ts';

const OLD = 'anthropic:claude-sonnet-4-6';
const NEW = 'anthropic:claude-opus-5-5';
/** A model gbrain ships no price for. */
const UNPRICED = 'anthropic:claude-unpriced-example';

const useModel = (engine: BrainEngine, model: string) => engine.setConfig('facts.extraction_model', model);
/** The rows as they were written before they named their model. */
const forgetModelNames = (engine: BrainEngine, pageId: number) =>
  engine.executeRaw("UPDATE page_segment_derivations SET output = output - 'model' WHERE page_id=$1", [pageId]);

export function defineFactsModelChangeCases(opts: { getBrain: () => AppendBrain }): void {
  const append = async (slug: string, text: string) => {
    expect(await opts.getBrain().call('append_page', { slug, text, request_id: randomUUID() }, { remote: true })).toMatchObject({ isError: false });
  };

  test('conversation facts: a new model reads only the text appended after the switch, and no fact is replaced', async () => {
    const { engine, seed } = opts.getBrain();
    const slug = `notes/model-change-${randomUUID().slice(0, 8)}`;
    await engine.setConfig(PAGE_EMBED_CAP_KEY, 'off');
    await engine.setConfig(PAGE_DERIVATION_CAP_KEY, 'off');
    try {
      await useModel(engine, OLD);
      await seed(slug, chatPage('Model change', chatDays(1200, 100, 21)));
      const first = await extract(engine, slug);
      expect(first.calls.length).toBeGreaterThan(100);
      const read = new Set(first.calls);
      let day = 1300;
      for (const model of [NEW, UNPRICED, OLD]) {
        const before = await factsOf(engine, slug);
        if (model === NEW) await forgetModelNames(engine, (await derivations(engine, slug)).pageId);
        await useModel(engine, model);
        expect({ model, unchanged: (await extract(engine, slug)).calls.length }).toEqual({ model, unchanged: 0 });
        await append(slug, chatDays(day++, 1, 21));
        const { calls } = await extract(engine, slug);
        const stored = await derivations(engine, slug);
        const live = new Set(stored.keys.map(key => key.split(':')[2]));
        const after = new Set((await factsOf(engine, slug)).map(f => f.id));
        expect({ model, repeats: calls.filter(text => read.has(text)).length, few: calls.length > 0 && calls.length < 6, states: [...new Set(stored.states)],
          replaced: before.filter(f => live.has(f.key.split(':')[2]!) && !after.has(f.id)).length, facts: after.size })
          .toEqual({ model, repeats: 0, few: true, states: ['done'], replaced: 0, facts: stored.keys.length });
        for (const text of calls) read.add(text);
      }
    } finally { await useModel(engine, ''); }
  }, 600_000);

  test('conversation facts: a window the earlier model failed on goes to the new model, the others stay read', async () => {
    const { engine, seed } = opts.getBrain();
    const slug = `notes/model-change-failed-${randomUUID().slice(0, 8)}`;
    try {
      await useModel(engine, OLD);
      await seed(slug, chatPage('Model change failed', chatDays(1500, 100, 22)));
      let bad = '';
      const failOn = (text: string) => text === (bad ||= text);
      for (let run = 0; run < 3; run++) await extract(engine, slug, { failOn });
      expect((await derivations(engine, slug)).receipts.filter(Boolean)).toEqual([expect.objectContaining({ kind: 'failed_windows' })]);
      await useModel(engine, NEW);
      await append(slug, chatDays(1600, 1, 22));
      const { calls } = await extract(engine, slug);
      expect({ failedOneTried: calls.includes(bad), few: calls.length < 7, receipts: (await derivations(engine, slug)).receipts.filter(Boolean) })
        .toEqual({ failedOneTried: true, few: true, receipts: [] });
    } finally { await useModel(engine, ''); }
  }, 600_000);

  test('facts backstop: a new model reads only the text appended after the switch', async () => {
    const { engine, seed } = opts.getBrain();
    const slug = `notes/model-change-backstop-${randomUUID().slice(0, 8)}`;
    let prompts: string[] = [];
    const backstop = async () => {
      prompts = [];
      const [page] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE source_id='default' AND slug=$1", [slug]);
      const id = Number(page!.id);
      await runFactsBackstop({ slug, type: 'note', compiled_truth: await truthLead(engine, id, 4096), frontmatter: {}, segmentedPageId: id },
        { engine, sourceId: 'default', sessionId: null, source: 'mcp:put_page', mode: 'inline' });
      return id;
    };
    __setChatTransportForTests(async (o: ChatOpts): Promise<ChatResult> => {
      prompts.push(JSON.stringify(o.messages));
      return { text: '{"facts":[]}', blocks: [], stopReason: 'end', model: 'test:stub', providerId: 'test',
        usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 } };
    });
    try {
      await useModel(engine, OLD);
      await seed(slug, chatPage('Backstop model change', chatDays(1700, 100, 23)).replace('type: conversation', 'type: note'));
      const pageId = await backstop();
      const read = new Set(prompts);
      expect(read.size).toBeGreaterThan(20);
      await forgetModelNames(engine, pageId);
      let day = 1800;
      for (const model of [NEW, UNPRICED, OLD]) {
        await useModel(engine, model);
        await backstop();
        expect({ model, unchanged: prompts.length }).toEqual({ model, unchanged: 0 });
        await append(slug, chatDays(day++, 1, 23));
        await backstop();
        expect({ model, repeats: prompts.filter(p => read.has(p)).length, few: prompts.length > 0 && prompts.length < 6 }).toEqual({ model, repeats: 0, few: true });
        for (const p of prompts) read.add(p);
      }
    } finally {
      __setChatTransportForTests(null);
      await useModel(engine, '');
    }
  }, 600_000);
}
