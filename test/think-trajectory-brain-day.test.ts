/**
 * think's trajectory block dates each reading on its day in `brain.timezone`, as think dates its pages.
 *
 * Protects: a reading stated at 08:30 on 1 October in Tokyo (`2026-09-30T23:30Z`) renders `as of 2026-10-01` in a Tokyo
 * brain and `as of 2026-09-30` in a Los Angeles brain; a day-only reading renders as written in both; without a time
 * zone the formatter keeps the UTC day. Regression it catches: the formatter cut every reading to its UTC day, so in a
 * Tokyo brain the 1 October reading reached the model as a September value while the page dates and the current date
 * were Tokyo days.
 * Seams: `formatTrajectoryBlock` directly, and `runThink` with a stub client that records the prompt on PGLite.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { runThink, type ThinkLLMClient } from '../src/core/think/index.ts';
import { formatTrajectoryBlock } from '../src/core/trajectory-format.ts';
import type { TrajectoryPoint } from '../src/core/engine.ts';
import { __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';

const reading = (iso: string, value: number, factId: number): TrajectoryPoint => ({
  fact_id: factId, valid_from: new Date(iso), valid_until: null, metric: 'mrr', value, unit: 'USD', period: null,
  event_type: null, text: `Halvorsen Example MRR was ${value} USD`, source_session: null, source_markdown_slug: null, embedding: null,
});
const READINGS = [reading('2026-09-01T00:00:00Z', 40000, 1), reading('2026-09-30T23:30:00Z', 90000, 2)];
const days = (rendered: string) => [...rendered.matchAll(/as of (\d{4}-\d{2}-\d{2}): (\d+) USD/g)].map((m) => `${m[1]} ${m[2]}`);

describe('formatTrajectoryBlock', () => {
  test('renders each reading on its day in the given zone; a day-only reading as written', () => {
    expect(days(formatTrajectoryBlock(READINGS, 'companies/halvorsen-example', { timeZone: 'Asia/Tokyo' }).rendered))
      .toEqual(['2026-09-01 40000', '2026-10-01 90000']);
    expect(days(formatTrajectoryBlock(READINGS, 'companies/halvorsen-example', { timeZone: 'America/Los_Angeles' }).rendered))
      .toEqual(['2026-09-01 40000', '2026-09-30 90000']);
  });

  test('without a zone it keeps the UTC day', () => {
    expect(days(formatTrajectoryBlock(READINGS, 'companies/halvorsen-example').rendered)).toEqual(['2026-09-01 40000', '2026-09-30 90000']);
  });
});

describe('runThink in a Tokyo brain', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => {
    __setEmbedTransportForTests(() => { throw new Error('keyword-only test'); });
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await engine.setConfig('brain.timezone', 'Asia/Tokyo');
    const imported = await importFromContent(engine, 'companies/halvorsen-example',
      '---\ntitle: Halvorsen Example\ntype: company\n---\n\nHalvorsen Example is a customer; its MRR is tracked monthly.\n', { noEmbed: true, sourceId: 'default' });
    expect(imported.status).toBe('imported');
    for (const [at, value] of [['2026-09-01T00:00:00Z', 40000], ['2026-09-30T23:30:00Z', 90000]] as const) {
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, valid_from, source, claim_metric, claim_value, claim_unit)
         VALUES ('default', 'companies/halvorsen-example', $1, 'fact', 'world', $2::timestamptz, 'board deck', 'mrr', $3, 'USD')`,
        [`Halvorsen Example MRR was ${value} USD`, at, value]);
    }
  }, 60_000);
  afterAll(async () => { __setEmbedTransportForTests(null); await engine.disconnect(); });

  test('the trajectory dates the 08:30 reading of 1 October as 2026-10-01', async () => {
    const prompts: string[] = [];
    const client: ThinkLLMClient = {
      create: async (params) => {
        prompts.push(String(params.messages[0]!.content));
        return {
          id: 'stub', type: 'message', role: 'assistant', model: 'stub', stop_reason: 'end_turn', stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, server_tool_use: null, service_tier: null },
          content: [{ type: 'text', text: JSON.stringify({ answer: 'stubbed', citations: [], gaps: [] }) }],
        } as never;
      },
    };
    await runThink(engine, { question: 'How has Halvorsen Example MRR changed over time?', client, remote: false });
    expect(prompts[0]).toContain('Current date: ');
    expect(days(prompts[0]!)).toEqual(['2026-09-01 40000', '2026-10-01 90000']);
  });
});
