/**
 * GST-6577: context_pack (and shared parseEntityList) handling for stringified
 * JSON entity arrays vs native arrays and legitimate comma-separated inputs.
 *
 * 1. Protects:
 *    - MCP callers that serialize `entities` as a JSON array string (e.g.
 *      `'["people/alice-example","companies/acme-example"]'`, `'["Acme, Inc.","people/alice-example"]'`,
 *      `'[]'`) resolve the parsed entities identically to native arrays instead of
 *      comma-splitting quotes and brackets into malformed entity names.
 *    - Malformed or non-string JSON array strings (e.g. `'["people/alice-example"'`,
 *      `'[123, null]'`, `'["people/alice-example",]'`, `"['people/alice-example']"`,
 *      `'['`, `'[{"slug":"people/alice-example"}]'`) fail with typed `invalid_params`
 *      (protocol_version: 1, actionable suggestion, never echoing caller input).
 *    - Legitimate CSV strings (`'people/alice-example, companies/acme-example'`),
 *      bracket-prefixed literal CSV (`'[Draft] Q1, Acme Example'`, `'[[Alice Example]]'`),
 *      and native arrays with commas inside elements (`['Acme, Inc.', 'people/alice-example']`)
 *      keep working unchanged.
 *    - CLI `parseOpArgs` and MCP `dispatchToolCall` share one canonical JSON-array
 *      parser with identical accept/reject boundaries.
 * 2. Fails when: `parseEntityList` splits stringified JSON arrays on commas, fails to
 *    reject malformed/non-string JSON array strings, echoes raw caller input in error
 *    messages, or breaks legitimate CSV / bracket-prefixed / native-array inputs.
 * 3. Existing coverage: `test/mcp-param-naming-b5.test.ts` pins native `string[]`,
 *    CSV, and CLI `parseOpArgs`, but never sent JSON-encoded or malformed JSON array
 *    strings to MCP `context_pack` or `delta`.
 * 4. Real seams: real PGLite engine via `dispatchToolCall` (stdio + HTTP, remote=true),
 *    direct operation handlers, and `parseOpArgs`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName } from '../src/core/operations.ts';
import { RESPONSE_SCHEMAS } from '../src/core/verbs.ts';
import { validateAgainstSchema } from '../src/core/verbs/conformance.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { parseOpArgs } from '../src/cli/main.ts';

let engine: PGLiteEngine;

function parseBody(res: { content: Array<{ text: string }> }): Record<string, any> {
  return JSON.parse(res.content[0]!.text);
}

const HTTP_REMOTE_OPTS = {
  remote: true,
  transport: 'http' as const,
  sourceId: 'default',
  takesHoldersAllowList: ['world'],
};

const STDIO_REMOTE_OPTS = {
  remote: true,
  transport: 'stdio' as const,
  sourceId: 'default',
  takesHoldersAllowList: ['world'],
};

async function callMcp(
  name: string,
  params: Record<string, unknown>,
  opts: typeof HTTP_REMOTE_OPTS | typeof STDIO_REMOTE_OPTS = STDIO_REMOTE_OPTS,
) {
  const res = await dispatchToolCall(engine, name, params, opts);
  return { isError: !!res.isError, body: parseBody(res) };
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();

  await engine.putPage('people/alice-example', {
    type: 'person',
    title: 'Alice Example',
    compiled_truth: 'Alice Example leads platform operations at Acme Example.',
  });
  await engine.putPage('companies/acme-example', {
    type: 'company',
    title: 'Acme Example',
    compiled_truth: 'Acme Example builds synthetic logistics tools.',
  });
  await engine.putPage('companies/comma-inc', {
    type: 'company',
    title: 'Acme, Inc.',
    compiled_truth: 'Acme, Inc. is a synthetic entity whose title contains a comma.',
  });
  await engine.putPage('projects/draft-q1', {
    type: 'project',
    title: '[Draft] Q1',
    compiled_truth: 'Bracket-prefixed synthetic project page.',
  });
  await engine.putPage('projects/quoted-q1-report', {
    type: 'project',
    title: '["Q1"] Report',
    compiled_truth: 'Quoted bracket-tag synthetic project page.',
  });
  await engine.putPage('projects/todo-fix', {
    type: 'project',
    title: '[{TODO}] Fix',
    compiled_truth: 'Braced bracket-tag synthetic project page.',
  });
  await engine.addTimelineEntry('companies/comma-inc', {
    date: new Date().toISOString().slice(0, 10),
    summary: 'Acme, Inc. quarterly kickoff completed.',
  });
});

afterAll(async () => {
  await engine.disconnect();
});

describe('context_pack entities: stringified JSON arrays vs native arrays and CSV', () => {
  test('parses valid stringified JSON arrays identically to native arrays across stdio and HTTP MCP', async () => {
    const nativeRes = await callMcp('context_pack', {
      entities: ['people/alice-example', 'companies/acme-example'],
    });
    expect(nativeRes.isError).toBe(false);
    expect(nativeRes.body.entities).toEqual(['people/alice-example', 'companies/acme-example']);
    expect((nativeRes.body.cards as Array<{ slug: string }>).map(c => c.slug))
      .toEqual(['people/alice-example', 'companies/acme-example']);

    for (const opts of [STDIO_REMOTE_OPTS, HTTP_REMOTE_OPTS] as const) {
      const jsonRes = await callMcp(
        'context_pack',
        { entities: '["people/alice-example", "companies/acme-example"]' },
        opts,
      );
      expect(jsonRes.isError).toBe(false);
      expect(jsonRes.body.entities).toEqual(['people/alice-example', 'companies/acme-example']);
      expect((jsonRes.body.cards as Array<{ slug: string }>).map(c => c.slug))
        .toEqual(['people/alice-example', 'companies/acme-example']);
      expect(jsonRes.body.cards).toEqual(nativeRes.body.cards);
      expect(validateAgainstSchema(jsonRes.body, RESPONSE_SCHEMAS.context_pack)).toEqual([]);
    }
  });

  test('preserves commas inside elements, handles single-item, empty, whitespace, multiline, and 8-entity cap for stringified JSON arrays', async () => {
    const withComma = await callMcp('context_pack', {
      entities: '["Acme, Inc.", "people/alice-example"]',
    });
    expect(withComma.isError).toBe(false);
    expect(withComma.body.entities).toEqual(['Acme, Inc.', 'people/alice-example']);
    expect((withComma.body.cards as Array<{ slug: string }>).map(c => c.slug))
      .toEqual(['companies/comma-inc', 'people/alice-example']);

    const single = await callMcp('context_pack', {
      entities: '["people/alice-example"]',
    });
    expect(single.isError).toBe(false);
    expect(single.body.entities).toEqual(['people/alice-example']);
    expect((single.body.cards as Array<{ slug: string }>).map(c => c.slug))
      .toEqual(['people/alice-example']);

    for (const emptyJson of ['[]', '  [ ]  ', '["", "   "]']) {
      const empty = await callMcp('context_pack', { entities: emptyJson });
      expect(empty.isError, emptyJson).toBe(false);
      expect(empty.body.entities, emptyJson).toEqual([]);
      expect(empty.body.cards, emptyJson).toEqual([]);
    }

    const multiline = await callMcp('context_pack', {
      entities: '  [\n  " people/alice-example ",\n  "",\n  "[Draft] Q1"\n]  ',
    });
    expect(multiline.isError).toBe(false);
    expect(multiline.body.entities).toEqual(['people/alice-example', '[Draft] Q1']);
    expect((multiline.body.cards as Array<{ slug: string }>).map(c => c.slug))
      .toEqual(['people/alice-example', 'projects/draft-q1']);

    const capped = await callMcp('context_pack', {
      entities: JSON.stringify(['', ' ', 'e1', 'e2', 'e3', 'e4', 'e5', 'e6', 'e7', 'e8', 'e9', 'e10']),
    });
    expect(capped.isError).toBe(false);
    expect(capped.body.entities).toEqual(['e1', 'e2', 'e3', 'e4', 'e5', 'e6', 'e7', 'e8']);
  });

  test('preserves legitimate comma-separated strings, bracket-prefixed titles, and native arrays with commas', async () => {
    const csv = await callMcp('context_pack', {
      entities: 'people/alice-example, companies/acme-example',
    });
    expect(csv.isError).toBe(false);
    expect(csv.body.entities).toEqual(['people/alice-example', 'companies/acme-example']);
    expect((csv.body.cards as Array<{ slug: string }>).map(c => c.slug))
      .toEqual(['people/alice-example', 'companies/acme-example']);

    const bracketCsv = await callMcp('context_pack', {
      entities: '[Draft] Q1, Acme Example',
    });
    expect(bracketCsv.isError).toBe(false);
    expect(bracketCsv.body.entities).toEqual(['[Draft] Q1', 'Acme Example']);
    expect((bracketCsv.body.cards as Array<{ slug: string }>).map(c => c.slug))
      .toEqual(['projects/draft-q1', 'companies/acme-example']);

    const wikiCsv = await callMcp('context_pack', {
      entities: '[[Alice Example]], Acme Example',
    });
    expect(wikiCsv.isError).toBe(false);
    expect(wikiCsv.body.entities).toEqual(['[[Alice Example]]', 'Acme Example']);

    const numericWikiCsv = await callMcp('context_pack', {
      entities: '[[2025]], Acme Example',
    });
    expect(numericWikiCsv.isError).toBe(false);
    expect(numericWikiCsv.body.entities).toEqual(['[[2025]]', 'Acme Example']);

    const quotedWikiCsv = await callMcp('context_pack', {
      entities: "[['24 Budget]], Acme Example",
    });
    expect(quotedWikiCsv.isError).toBe(false);
    expect(quotedWikiCsv.body.entities).toEqual(["[['24 Budget]]", 'Acme Example']);

    const quotedTag = await callMcp('context_pack', {
      entities: '["Q1"] Report',
    });
    expect(quotedTag.isError).toBe(false);
    expect(quotedTag.body.entities).toEqual(['["Q1"] Report']);
    expect((quotedTag.body.cards as Array<{ slug: string }>).map(c => c.slug))
      .toEqual(['projects/quoted-q1-report']);

    const singleQuotedTagCsv = await callMcp('context_pack', {
      entities: "['24] Budget, Acme Example",
    });
    expect(singleQuotedTagCsv.isError).toBe(false);
    expect(singleQuotedTagCsv.body.entities).toEqual(["['24] Budget", 'Acme Example']);

    const bracedTag = await callMcp('context_pack', {
      entities: '[{TODO}] Fix',
    });
    expect(bracedTag.isError).toBe(false);
    expect(bracedTag.body.entities).toEqual(['[{TODO}] Fix']);
    expect((bracedTag.body.cards as Array<{ slug: string }>).map(c => c.slug))
      .toEqual(['projects/todo-fix']);

    const yearTagCsv = await callMcp('context_pack', {
      entities: '[2025] Q1, Acme Example',
    });
    expect(yearTagCsv.isError).toBe(false);
    expect(yearTagCsv.body.entities).toEqual(['[2025] Q1', 'Acme Example']);

    const nativeComma = await callMcp('context_pack', {
      entities: ['Acme, Inc.', 'people/alice-example'],
    });
    expect(nativeComma.isError).toBe(false);
    expect(nativeComma.body.entities).toEqual(['Acme, Inc.', 'people/alice-example']);
    expect((nativeComma.body.cards as Array<{ slug: string }>).map(c => c.slug))
      .toEqual(['companies/comma-inc', 'people/alice-example']);
  });

  test('rejects malformed or non-string JSON array strings with typed invalid_params without echoing raw input', async () => {
    const sentinel = 'secret-canary-entity-9182';
    const malformedInputs = [
      `["${sentinel}"`,
      `["${sentinel}",]`,
      `['${sentinel}', 'companies/acme-example']`,
      `["${sentinel}"], companies/acme-example`,
      `["${sentinel}"] , companies/acme-example`,
      `["${sentinel}"] ["companies/acme-example"]`,
      '[',
      ' [ ',
      '[123]',
      '[123, null]',
      `["[Draft] Q1",]`,
      `[123,"${sentinel}"`,
      `[1e2,"${sentinel}",]`,
      `[null,"${sentinel}",]`,
      `[,"${sentinel}"]`,
      `[["${sentinel}"]`,
      `[[["${sentinel}"]] `,
      `[['${sentinel}', 'companies/acme-example']]`,
      '[[123]',
      '[[]',
      `["${sentinel}", null]`,
      `[{"slug":"${sentinel}"}]`,
      `[{"slug":"${sentinel}"`,
      `[["${sentinel}"]]`,
      '[true]',
    ];

    for (const entities of malformedInputs) {
      const res = await callMcp('context_pack', { entities });
      expect(res.isError, entities).toBe(true);
      expect(res.body.error, entities).toBe('invalid_params');
      expect(res.body.code, entities).toBe('invalid_params');
      expect(res.body.protocol_version, entities).toBe(1);
      expect(res.body.suggestion, entities).toBeTruthy();
      expect(String(res.body.message ?? ''), entities).not.toContain(sentinel);
    }

    // Direct handler call (bypassing MCP validate-params) enforces the same typed refusal.
    await expect(
      operationsByName.context_pack!.handler(
        { engine, config: {} as never, remote: true, sourceId: 'default' } as never,
        { entities: '["people/alice-example"' },
      ),
    ).rejects.toMatchObject({ code: 'invalid_params' });
  });

  test('delta and CLI parseOpArgs stay aligned on stringified JSON arrays and malformed JSON arrays', async () => {
    const okDelta = await callMcp('delta', {
      since: '2000-01-01T00:00:00Z',
      entities: '["Acme, Inc.", "people/alice-example"]',
    });
    expect(okDelta.isError).toBe(false);
    expect(validateAgainstSchema(okDelta.body, RESPONSE_SCHEMAS.delta)).toEqual([]);
    expect((okDelta.body.threads as Array<{ slug?: string; text?: string }>).some(
      t => t.slug === 'companies/comma-inc' && t.text?.includes('quarterly kickoff'),
    )).toBe(true);

    const badDelta = await callMcp('delta', {
      since: '2000-01-01T00:00:00Z',
      entities: '[null,"people/alice-example",]',
    });
    expect(badDelta.isError).toBe(true);
    expect(badDelta.body.error).toBe('invalid_params');
    expect(badDelta.body.protocol_version).toBe(1);

    const op = operationsByName.context_pack!;
    expect(parseOpArgs(op, ['--entities', '["Acme, Inc.","people/alice-example"]'])).toEqual({
      entities: ['Acme, Inc.', 'people/alice-example'],
    });
    expect(parseOpArgs(op, ['--entities', '[Draft] Q1,Acme Example'])).toEqual({
      entities: '[Draft] Q1,Acme Example',
    });
    expect(parseOpArgs(op, ['--entities', '["Q1"] Report'])).toEqual({
      entities: '["Q1"] Report',
    });
    expect(parseOpArgs(op, ['--entities', "['24] Budget, Acme"])).toEqual({
      entities: "['24] Budget, Acme",
    });
    expect(parseOpArgs(op, ['--entities', '[[2025]], Acme Example'])).toEqual({
      entities: '[[2025]], Acme Example',
    });
    expect(parseOpArgs(op, ['--entities', "[['24 Budget]], Acme Example"])).toEqual({
      entities: "[['24 Budget]], Acme Example",
    });
    for (const badCli of ['[{"slug":"people/alice-example"', '["[Draft] Q1",]', '[null,"canary",]', '[123,"canary"', '[1e2,"canary",]', '[["canary"]', '[[["canary"]]', '[,"canary"]']) {
      expect(() => parseOpArgs(op, ['--entities', badCli]), badCli).toThrow(
        '--entities requires a comma-separated string or a JSON array of strings.',
      );
    }
  });
});
