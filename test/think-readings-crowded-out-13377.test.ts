/**
 * `think` answers "how has X changed" from the entity's dated readings and events. 100 newer facts that are neither must not
 * push them out of the prompt (#13377). Runs on PGLite and Postgres.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runThink, type ThinkLLMClient } from '../src/core/think/index.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

describe.each(testBackends())('the readings think gives the model on %s', backend => {
  let engine: BrainEngine, close: () => Promise<void>;

  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const local = new PGLiteEngine(); await local.connect({}); await local.initSchema(); [engine, close] = [local, () => local.disconnect()]; }
    await company('companies/nimbus-example', 'Nimbus Example', 140);
    await company('companies/foundry-example', 'Foundry Example', 20);
  }, 120_000);
  afterAll(async () => { await close(); });

  /** Three readings, one of them also an event, one event of its own, and `plain` newer facts that are neither. */
  async function company(slug: string, title: string, plain: number) {
    await importFromContent(engine, slug, `---\ntype: company\ntitle: ${title}\n---\n# ${title}\n\n${title} makes software.\n`, { noEmbed: true });
    await engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, valid_from, source, claim_metric, claim_value, claim_unit, event_type) VALUES
      ('default', $1, 'MRR is $40K', 'fact', 'world', '2026-01-05', 'test', 'mrr', 40000, 'USD', NULL),
      ('default', $1, 'Offsite by the lake', 'event', 'world', '2026-02-10', 'test', NULL, NULL, NULL, 'offsite'),
      ('default', $1, 'MRR is $75K', 'fact', 'world', '2026-03-20', 'test', 'mrr', 75000, 'USD', NULL),
      ('default', $1, 'Board meeting: MRR is $130K', 'event', 'world', '2026-06-12', 'test', 'mrr', 130000, 'USD', 'meeting')`, [slug]);
    await engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, valid_from, source)
      SELECT 'default', $1, 'Note ' || n || ' about the office move', 'fact', 'world', timestamptz '2026-07-01' + n * interval '1 hour', 'test' FROM generate_series(1, $2::int) n`, [slug, plain]);
  }

  /** The dated lines of one company in think's prompt, by metric or event. */
  async function readings(slug: string, name: string, remote: boolean) {
    let prompt = '';
    const client: ThinkLLMClient = {
      create: async params => {
        prompt = params.messages.map(message => String(message.content)).join('\n');
        return { id: 'stub', type: 'message', role: 'assistant', model: 'stub', stop_reason: 'end_turn', stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, server_tool_use: null, service_tier: null },
          content: [{ type: 'text', text: JSON.stringify({ answer: 'stub', citations: [], gaps: [] }) }] } as never;
      },
    };
    await runThink(engine, { remote, question: `How has the MRR of ${name} changed over time?`, client });
    const blocks = prompt.matchAll(new RegExp(`<trajectory entity="${slug}" \\w+="(\\w+)">([^<]*)</trajectory>`, 'g'));
    return Object.fromEntries([...blocks].map(([, key, lines]) => [key!, [...(lines!.match(/2026-\d\d-\d\d/g) ?? [])]]));
  }

  const all: Awaited<ReturnType<typeof readings>> = { mrr: ['2026-01-05', '2026-03-20', '2026-06-12'], offsite: ['2026-02-10'] };

  test.each([false, true])('stay when 140 newer plain facts follow them (remote %p)', async remote => {
    expect(await readings('companies/nimbus-example', 'Nimbus Example', remote)).toEqual(all);
  });

  test('are the same on an entity with few facts', async () => {
    expect(await readings('companies/foundry-example', 'Foundry Example', false)).toEqual(all);
  });
});
