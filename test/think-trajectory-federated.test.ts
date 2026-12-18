/**
 * think injects a `<trajectory>` block for temporal questions: the dated facts of the entities the question is about,
 * resolved from the slugs of the gathered pages and from the question's words.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  1. Contract: in a federated think (the CLI's federated sources, or an MCP grant with several sources), an entity
 *     whose page the gather retrieved from any source in scope gets its trajectory; the facts are read across the
 *     scope as before.
 *  2. Regression: every candidate resolved in the scalar source (`opts.sourceId ?? 'default'`). A page gathered from
 *     another federated source did not resolve there, so its entity got no trajectory, while an entity of the scalar
 *     source that the same gather retrieved did: "How has Halvorsen Example MRR changed over time?" received only
 *     Marrowind Example's trajectory. Fails on master.
 *  3. Existing coverage: think-trajectory-injection and think-trajectory-window seed one source.
 *  4. Seam: `runThink` with a prompt-capturing stub client on a PGLite brain with two sources.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { runThink, type ThinkLLMClient } from '../src/core/think/index.ts';
import { __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';

const WIKI = 'traj-wiki';
let engine: PGLiteEngine;

function capture(): { client: ThinkLLMClient; prompts: string[] } {
  const prompts: string[] = [];
  return {
    prompts,
    client: {
      create: async (params) => {
        prompts.push(String(params.messages[0]!.content));
        return {
          id: 'stub', type: 'message', role: 'assistant', model: 'stub', stop_reason: 'end_turn', stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, server_tool_use: null, service_tier: null },
          content: [{ type: 'text', text: JSON.stringify({ answer: 'stubbed answer', citations: [], gaps: [] }) }],
        } as never;
      },
    },
  };
}

async function company(sourceId: string, slug: string, name: string, mrr: Array<[string, number]>): Promise<void> {
  const imported = await importFromContent(engine, slug,
    `---\ntitle: ${name}\ntype: company\n---\n\n${name} is a customer; its MRR is tracked monthly.\n`, { noEmbed: true, sourceId });
  expect(imported.status).toBe('imported');
  for (const [day, value] of mrr) {
    await engine.executeRaw(
      `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, valid_from, source, claim_metric, claim_value, claim_unit)
       VALUES ($1, $2, $3, 'fact', 'world', $4::timestamptz, 'board deck', 'mrr', $5, 'USD')`,
      [sourceId, slug, `${name} MRR was ${value} USD`, `${day}T00:00:00Z`, value]);
  }
}

beforeAll(async () => {
  __setEmbedTransportForTests(() => { throw new Error('keyword-only test'); });
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, 'Wiki') ON CONFLICT (id) DO NOTHING`, [WIKI]);
  await company(WIKI, 'companies/halvorsen-example', 'Halvorsen Example', [['2026-03-01', 40000], ['2026-09-01', 90000]]);
  await company('default', 'companies/marrowind-example', 'Marrowind Example', [['2026-03-01', 10000], ['2026-09-01', 15000]]);
}, 60_000);

afterAll(async () => { __setEmbedTransportForTests(null); await engine.disconnect(); });

describe('think trajectories in a federated gather', () => {
  test('an entity gathered from another source gets its trajectory', async () => {
    const { client, prompts } = capture();
    const result = await runThink(engine, {
      question: 'How has Halvorsen Example MRR changed over time?', client, remote: false,
      sourceId: 'default', allowedSources: ['default', WIKI],
    });
    expect((result.feedback_evidence ?? []).map((e) => `${e.source_id}:${e.slug}`)).toContain(`${WIKI}:companies/halvorsen-example`);
    expect(prompts[0]).toContain('<trajectory entity="companies/halvorsen-example"');
    expect(prompts[0]).toContain('90000 USD');
  });

  test('an entity whose page the window dropped gets its trajectory from its own source', async () => {
    // The company page is undated (its date falls back to its creation), so a September window drops it from the
    // evidence; its slug still names the entity whose trajectory is read (GST-731).
    const { client, prompts } = capture();
    const result = await runThink(engine, {
      question: 'What was Halvorsen Example MRR in September 2026?', client, remote: false,
      sourceId: 'default', allowedSources: ['default', WIKI],
    });
    expect(result.warnings.some((w) => /^WINDOW_EXCLUDED_\d+_PAGES$/.test(w))).toBe(true);
    expect(prompts[0]).toContain('<trajectory entity="companies/halvorsen-example"');
    expect(prompts[0]).toContain('90000 USD');
  });

  test('an entity of the scalar source still gets its trajectory', async () => {
    const { client, prompts } = capture();
    await runThink(engine, {
      question: 'How has Marrowind Example MRR changed over time?', client, remote: false,
      sourceId: 'default', allowedSources: ['default', WIKI],
    });
    expect(prompts[0]).toContain('<trajectory entity="companies/marrowind-example"');
  });
});
