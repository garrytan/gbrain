/**
 * think shows a timestamped content date as its day in brain.timezone, on every page it reads.
 *
 * Protects: a page dated `2026-10-01T08:30:00+09:00` reaches the prompt as `date="2026-10-01"` in a Tokyo brain and
 * `date="2026-09-30"` in a Los Angeles brain, whether search found it or it is the `--anchor` page; a Los Angeles
 * meeting at 18:00 on September 30 is dated 2026-09-30 there; a day-only date still renders as written. Regression it
 * catches: search rows carry only the UTC day of a date (`applyEffectiveDate`), so the Tokyo meeting rendered as
 * `2026-09-30` and the Los Angeles one as `2026-10-01`, and the anchor row carried no date at all.
 * Seams: `runThink` with a stub client that records the user message, keyword-only search, on PGLite and Postgres.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { runThink, type ThinkLLMClient } from '../src/core/think/index.ts';
import { __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';
import { testBackends } from './helpers/test-backends.ts';

function recorder(capture: { user?: string }): ThinkLLMClient {
  return {
    create: async (params) => {
      const content = params.messages[0]?.content;
      capture.user = typeof content === 'string' ? content : JSON.stringify(content);
      return {
        id: 'msg_page_date', type: 'message', role: 'assistant', model: 'stub', stop_reason: 'end_turn', stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, server_tool_use: null, service_tier: null },
        content: [{ type: 'text', text: JSON.stringify({ answer: 'stubbed', citations: [], gaps: [] }) }],
      } as never;
    },
  };
}

for (const backend of testBackends()) describe(`a timestamped content date renders in brain.timezone (${backend})`, () => {
  let engine: BrainEngine;

  /** The `<page ...>` opening tag of `slug` in the user message think sent. */
  async function pageTag(question: string, slug: string, anchor?: string): Promise<string | undefined> {
    const capture: { user?: string } = {};
    await runThink(engine, { question, client: recorder(capture), withTrajectory: false, remote: false, ...(anchor ? { anchor } : {}) });
    return (capture.user ?? '').match(new RegExp(`<page slug="${slug}"[^>]*>`))?.[0];
  }

  beforeAll(async () => {
    __setEmbedTransportForTests(() => { throw new Error('keyword-only test'); });
    if (backend === 'postgres') {
      const { setupDB, getEngine } = await import('./e2e/helpers.ts');
      await setupDB();
      engine = getEngine();
    } else {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
    }
    for (const [slug, date, body] of [
      ['meetings/halvorsen-standup', '2026-10-01T08:30:00+09:00', 'Halvorsen standup: Priya moved the rollout to Thursday.'],
      ['meetings/quillfeather-review', '2026-10-01', 'Quillfeather review: the budget was approved.'],
      ['meetings/marrowind-review', '2026-09-30T18:00:00-07:00', 'Marrowind review: the vendor shortlist was cut to two.'],
    ]) {
      const imported = await importFromContent(engine, slug!, `---\ntitle: Meeting\ntype: meeting\ndate: "${date}"\n---\n\n${body}\n`,
        { noEmbed: true, sourceId: 'default' });
      expect(imported.status).toBe('imported');
    }
  }, 240_000);

  afterAll(async () => {
    __setEmbedTransportForTests(null);
    if (backend === 'postgres') await (await import('./e2e/helpers.ts')).teardownDB();
    else await engine.disconnect();
  });

  test('Asia/Tokyo: the 08:30 meeting of October 1 is dated 2026-10-01, found by search or as the anchor', async () => {
    await engine.setConfig('brain.timezone', 'Asia/Tokyo');
    expect(await pageTag('What did the Halvorsen standup decide about the rollout?', 'meetings/halvorsen-standup')).toContain('date="2026-10-01"');
    expect(await pageTag('What happened?', 'meetings/halvorsen-standup', 'meetings/halvorsen-standup')).toContain('date="2026-10-01"');
  });

  test('America/Los_Angeles: the same instant is 2026-09-30, and so is an 18:00 meeting of September 30', async () => {
    await engine.setConfig('brain.timezone', 'America/Los_Angeles');
    expect(await pageTag('What did the Marrowind review cut the vendor shortlist to?', 'meetings/marrowind-review')).toContain('date="2026-09-30"');
    expect(await pageTag('What did the Halvorsen standup decide about the rollout?', 'meetings/halvorsen-standup')).toContain('date="2026-09-30"');
    expect(await pageTag('What happened?', 'meetings/halvorsen-standup', 'meetings/halvorsen-standup')).toContain('date="2026-09-30"');
  });

  test('a day-only date renders as written in any zone', async () => {
    for (const zone of ['Asia/Tokyo', 'America/Los_Angeles']) {
      await engine.setConfig('brain.timezone', zone);
      expect(await pageTag('What did the Quillfeather review approve?', 'meetings/quillfeather-review')).toContain('date="2026-10-01"');
    }
  });
});
