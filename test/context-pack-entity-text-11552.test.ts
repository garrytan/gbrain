/**
 * context_pack and delta called with the entity list as text.
 *
 * Protects (red at dad5662f): JSON text for a list of names reads as that list, a name with a comma included. It was
 * split at every comma, brackets and quotes with it, so the call answered with wrong cards or none and no error. Text
 * that starts like a JSON array and isn't one of strings is refused by name, without echoing it.
 * Guards: comma lists, bracketed titles and real arrays read as before, and the CLI reads the same text the same way.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { parseOpArgs } from '../src/cli/main.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { operationsByName } from '../src/core/operations.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const MALFORMED = ['["people/alice-example"', '["people/alice-example",]', "['people/alice-example']", '[123, null]', '["people/alice-example", null]', '[{"slug":"people/alice-example"}]', '[{"slug":"people/alice-example"', '['];

for (const backend of testBackends()) describe(`[${backend}] an entity list sent as text`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  const call = async (tool: string, args: Record<string, unknown>) => {
    const result = await dispatchToolCall(engine, tool, args, { remote: true, transport: 'http', sourceId: 'default', takesHoldersAllowList: ['world'] });
    return { isError: result.isError === true, body: JSON.parse(result.content[0]!.text) as Record<string, any> };
  };
  const pack = async (entities: unknown) => {
    const { isError, body } = await call('context_pack', { entities });
    return { isError, entities: body.entities, cards: (body.cards as Array<{ slug: string }> | undefined)?.map(card => card.slug) };
  };

  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else {
      const pglite = new PGLiteEngine();
      await pglite.connect({});
      await pglite.initSchema();
      [engine, close] = [pglite, () => pglite.disconnect()];
    }
    for (const [slug, type, title] of [['people/alice-example', 'person', 'Alice Example'], ['companies/acme-example', 'company', 'Acme Example'],
      ['companies/comma-inc', 'company', 'Acme, Inc.'], ['projects/draft-q1', 'project', '[Draft] Q1']] as const) {
      await engine.putPage(slug, { type, title, compiled_truth: `${title} is a made-up page.` });
    }
    await engine.addTimelineEntry('companies/comma-inc', { date: new Date().toISOString().slice(0, 10), summary: 'Quarterly kickoff completed.' });
  }, 120_000);
  afterAll(async () => { await close?.(); });

  test('context_pack reads JSON text as the list it holds', async () => {
    const both = ['people/alice-example', 'companies/acme-example'];
    expect(await pack(both)).toEqual({ isError: false, entities: both, cards: both });
    expect(await pack(JSON.stringify(both))).toEqual({ isError: false, entities: both, cards: both });
    expect(await pack(' [\n  " people/alice-example ", "",\n  "[Draft] Q1"\n] ')).toEqual({ isError: false, entities: ['people/alice-example', '[Draft] Q1'], cards: ['people/alice-example', 'projects/draft-q1'] });
    expect(await pack('["Acme, Inc.", "people/alice-example"]')).toEqual({ isError: false, entities: ['Acme, Inc.', 'people/alice-example'], cards: ['companies/comma-inc', 'people/alice-example'] });
    expect(await pack('[]')).toEqual({ isError: false, entities: [], cards: [] });
  });

  test('delta reads JSON text as the list it holds', async () => {
    const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
    const [list, text] = [await call('delta', { since, entities: ['Acme, Inc.'] }), await call('delta', { since, entities: '["Acme, Inc."]' })];
    expect(list.isError).toBe(false);
    expect(JSON.stringify(list.body.threads)).toContain('Quarterly kickoff completed.');
    expect(text.body.threads).toEqual(list.body.threads);
  });

  test('text that starts like a JSON list and is not one of strings is refused, with an example and without echoing it', async () => {
    for (const tool of ['context_pack', 'delta']) for (const entities of MALFORMED) {
      const { isError, body } = await call(tool, { entities });
      expect([entities, isError, body.error, body.protocol_version]).toEqual([entities, true, 'invalid_params', 1]);
      expect(body.message).toContain(`${tool}: entities must be an array of strings or a comma-separated string.`);
      expect(body.suggestion).toContain('["people/alice-example", "companies/acme-example"]');
    }
    const { body } = await call('context_pack', { entities: '["a-name-nobody-wrote"' });
    expect(JSON.stringify(body)).not.toContain('a-name-nobody-wrote');
  });

  test('comma lists and bracketed titles read as before', async () => {
    expect(await pack('people/alice-example, companies/acme-example')).toEqual({ isError: false, entities: ['people/alice-example', 'companies/acme-example'], cards: ['people/alice-example', 'companies/acme-example'] });
    expect(await pack('[Draft] Q1, Acme Example')).toEqual({ isError: false, entities: ['[Draft] Q1', 'Acme Example'], cards: ['projects/draft-q1', 'companies/acme-example'] });
    expect((await pack('[2025] Plan, [[Alice Example]]')).entities).toEqual(['[2025] Plan', '[[Alice Example]]']);
  });
});

test('the CLI reads the same text the same way', () => {
  const op = operationsByName.context_pack!;
  expect(parseOpArgs(op, ['--entities', '["Acme, Inc.","people/alice-example"]'])).toEqual({ entities: ['Acme, Inc.', 'people/alice-example'] });
  expect(parseOpArgs(op, ['--entities', '[2025] Plan, Acme Example'])).toEqual({ entities: '[2025] Plan, Acme Example' });
  for (const text of MALFORMED) expect(() => parseOpArgs(op, ['--entities', text]), text).toThrow('--entities requires a comma-separated string or a JSON array of strings.');
});
