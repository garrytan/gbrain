/**
 * GST-4960 (Prompt 1 Item B5): MCP parameter naming ergonomics.
 *
 * 1. Protects:
 *    - `forget` accepts both `fact_id` (matching `recall` output and `forget`'s description)
 *      and legacy `id`, rejects conflicting or missing ids cleanly with `invalid_params`
 *      (protocol_version: 1), and keeps replay, dry_run, source isolation, and visibility
 *      boundaries intact.
 *    - `context_pack` (and sibling `delta`) accept `entities` as either `string[]` or a
 *      comma-separated `string`, trimming whitespace, dropping empty entries, preserving
 *      commas inside array elements, and rejecting non-string elements cleanly with
 *      `invalid_params`.
 *    - Emitted MCP JSON Schema advertises both forms via property-level `anyOf` compatible
 *      with OpenAI, Anthropic, Gemini, and Codex clients in both loose and strict modes.
 * 2. Fails when: `forget` rejects `fact_id`, accepts conflicting `fact_id`/`id`, breaks
 *    legacy `id`, or `context_pack`/`delta` reject `string[]` or silently coerce invalid
 *    array items.
 * 3. Existing coverage: `test/memory-verbs-conformance.test.ts` pins legacy `forget { id }`
 *    and `context_pack { entities: string }`; nothing tested `forget { fact_id }` or
 *    `context_pack { entities: string[] }`.
 * 4. Real seams: real PGLite engine via `dispatchToolCall`, `buildToolDefs`, `parseOpArgs`,
 *    and a real fresh-HOME keyless stdio MCP server roundtrip.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operations, operationsByName } from '../src/core/operations.ts';
import { RESPONSE_SCHEMAS } from '../src/core/verbs.ts';
import { validateAgainstSchema } from '../src/core/verbs/conformance.ts';
import { filterOpsForSurface } from '../src/mcp/surface.ts';
import { buildToolDefs } from '../src/mcp/tool-defs.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { parseOpArgs } from '../src/cli/main.ts';
import { buildEntityCard } from '../src/core/verbs/entity-card.ts';
import { submitForgetMutation } from '../src/core/persistence/memory-mutations.ts';
import { beliefBrain, beliefPage } from './helpers/belief-ledger.ts';
import { keylessBrainEnv } from './helpers/provider-env.ts';

let engine: PGLiteEngine;

function parseBody(res: { content: Array<{ text: string }> }): Record<string, any> {
  return JSON.parse(res.content[0]!.text);
}

const REMOTE_OPTS = {
  remote: true,
  transport: 'http' as const,
  sourceId: 'default',
  takesHoldersAllowList: ['world'],
};

const LOCAL_OPTS = {
  remote: false,
  transport: 'stdio' as const,
  sourceId: 'default',
};

async function callRemote(name: string, params: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const res = await dispatchToolCall(engine, name, params, { ...REMOTE_OPTS, ...extra });
  return { isError: !!res.isError, body: parseBody(res) };
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();

  for (const [slug, title, body] of [
    ['people/alice-example', 'Alice Example', 'Works on distributed systems at Acme Example.'],
    ['companies/acme-example', 'Acme Example', 'Builds developer tools in San Francisco.'],
    ['companies/comma-inc', 'Acme, Inc.', 'Company whose display name contains a comma.'],
  ] as const) {
    const put = await dispatchToolCall(engine, 'put_page', {
      slug,
      content: `---\ntype: ${slug.startsWith('people/') ? 'person' : 'company'}\ntitle: ${JSON.stringify(title)}\n---\n# ${title}\n\n${body}\n`,
    }, LOCAL_OPTS);
    expect(put.isError).toBeFalsy();
  }
}, 120_000);

afterAll(async () => {
  await engine?.disconnect();
});

describe('MCP tool schema emission (GST-4960)', () => {
  for (const strictParams of [false, true]) {
    test(`forget and context_pack/delta emit clean schemas (strictParams=${strictParams})`, () => {
      for (const surface of ['verbs', 'starter', 'full'] as const) {
        const defs = new Map(buildToolDefs(filterOpsForSurface(operations, surface), { strictParams }).map(d => [d.name, d]));

        const forgetDef = defs.get('forget')!;
        expect(forgetDef).toBeDefined();
        expect(forgetDef.inputSchema.properties.fact_id).toMatchObject({ type: 'string' });
        expect(forgetDef.inputSchema.properties.id).toMatchObject({ type: 'string' });
        expect(forgetDef.inputSchema.required).toEqual([]);

        const cpDef = defs.get('context_pack')!;
        expect(cpDef).toBeDefined();
        expect(cpDef.inputSchema.properties.entities).toMatchObject({
          anyOf: [
            { type: 'array', items: { type: 'string' } },
            { type: 'string' },
          ],
        });
        expect('type' in (cpDef.inputSchema.properties.entities as Record<string, unknown>)).toBe(false);

        if (surface === 'full') {
          const deltaDef = defs.get('delta')!;
          expect(deltaDef.inputSchema.properties.entities).toMatchObject({
            anyOf: [
              { type: 'array', items: { type: 'string' } },
              { type: 'string' },
            ],
          });
        }
      }
    });
  }
});

describe('forget: fact_id and legacy id parameter handling', () => {
  test('accepts fact_id from recall output and stays idempotent on re-forget', async () => {
    const rem = await callRemote('remember', {
      fact: 'Alice Example drinks espresso in the morning',
      provenance: 'test-b5',
      entity: 'people/alice-example',
    });
    expect(rem.isError).toBe(false);

    const rec = await callRemote('recall', { entity: 'people/alice-example' });
    expect(rec.isError).toBe(false);
    const match = (rec.body.facts as Array<{ fact: string; fact_id: string }>).find(f => f.fact.includes('espresso'));
    expect(match?.fact_id).toBeTruthy();

    const first = await callRemote('forget', { fact_id: match!.fact_id, reason: 'b5 test' });
    expect(first.isError).toBe(false);
    expect(first.body.expired).toBe(true);
    expect(first.body.id).toBe(match!.fact_id);
    expect(first.body.reason).toBe('b5 test');
    expect(validateAgainstSchema(first.body, RESPONSE_SCHEMAS.forget)).toEqual([]);

    const second = await callRemote('forget', { fact_id: match!.fact_id });
    expect(second.isError).toBe(false);
    expect(second.body.expired).toBe(false);
    expect(validateAgainstSchema(second.body, RESPONSE_SCHEMAS.forget)).toEqual([]);
  });

  test('legacy id parameter continues to work identically', async () => {
    const rem = await callRemote('remember', {
      fact: 'Alice Example prefers cycling to work',
      provenance: 'test-b5',
      entity: 'people/alice-example',
    });
    expect(rem.isError).toBe(false);
    const id = String(rem.body.id);

    const res = await callRemote('forget', { id, reason: 'legacy caller' });
    expect(res.isError).toBe(false);
    expect(res.body.expired).toBe(true);
    expect(res.body.id).toBe(id);
  });

  test('accepts matching fact_id and id (with whitespace trimming), and Sol empty-string optional idiom', async () => {
    const r1 = await callRemote('remember', {
      fact: 'Alice Example reads science fiction',
      provenance: 'test-b5',
      entity: 'people/alice-example',
    });
    const id1 = String(r1.body.id);
    const bothSame = await callRemote('forget', { fact_id: ` ${id1} `, id: id1 });
    expect(bothSame.isError).toBe(false);
    expect(bothSame.body.expired).toBe(true);
    expect(bothSame.body.id).toBe(id1);

    const r2 = await callRemote('remember', {
      fact: 'Alice Example plays chess on Fridays',
      provenance: 'test-b5',
      entity: 'people/alice-example',
    });
    const id2 = String(r2.body.id);
    const solIdiom = await callRemote('forget', { fact_id: id2, id: '', reason: '' });
    expect(solIdiom.isError).toBe(false);
    expect(solIdiom.body.expired).toBe(true);
  });

  test('rejects conflicting fact_id and id with invalid_params and leaves both facts active', async () => {
    const r1 = await callRemote('remember', {
      fact: 'Acme Example uses TypeScript for CLI tooling',
      provenance: 'test-b5',
      entity: 'companies/acme-example',
    });
    const r2 = await callRemote('remember', {
      fact: 'Acme Example ships weekly releases',
      provenance: 'test-b5',
      entity: 'companies/acme-example',
    });
    const id1 = String(r1.body.id);
    const id2 = String(r2.body.id);

    const conflict = await callRemote('forget', { fact_id: id1, id: id2 });
    expect(conflict.isError).toBe(true);
    expect(conflict.body.error).toBe('invalid_params');
    expect(conflict.body.protocol_version).toBe(1);
    expect(conflict.body.suggestion).toBeTruthy();

    const rec = await callRemote('recall', { entity: 'companies/acme-example' });
    const activeIds = (rec.body.facts as Array<{ fact_id: string }>).map(f => f.fact_id);
    expect(activeIds).toContain(id1);
    expect(activeIds).toContain(id2);
  });

  test('rejects missing or blank fact_id/id with invalid_params, and non-numeric id with not_found', async () => {
    for (const args of [{}, { fact_id: '' }, { id: '' }, { fact_id: '   ' }, { fact_id: null, id: null }]) {
      const res = await callRemote('forget', args);
      expect(res.isError).toBe(true);
      expect(res.body.error).toBe('invalid_params');
      expect(res.body.protocol_version).toBe(1);
      expect(res.body.suggestion).toContain('fact_id');
    }

    const slugRes = await callRemote('forget', { fact_id: 'people/alice-example' });
    expect(slugRes.isError).toBe(true);
    expect(slugRes.body.error).toBe('not_found');
    expect(slugRes.body.protocol_version).toBe(1);

    const wrongType = await callRemote('forget', { fact_id: 123 as unknown as string });
    expect(wrongType.isError).toBe(true);
    expect(wrongType.body.error).toBe('invalid_params');
    expect(wrongType.body.protocol_version).toBe(1);
  });

  test('supports dry_run and request_id replay equivalence across fact_id and id', async () => {
    const rem = await callRemote('remember', {
      fact: 'Alice Example runs half marathons',
      provenance: 'test-b5',
      entity: 'people/alice-example',
    });
    const id = String(rem.body.id);

    const dry = await callRemote('forget', { fact_id: id, dry_run: true });
    expect(dry.isError).toBe(false);
    expect(dry.body).toEqual({ dry_run: true, action: 'forget', id, protocol_version: 1 });

    const reqId = randomUUID();
    const first = await callRemote('forget', { request_id: reqId, fact_id: id, reason: 'replay check' });
    expect(first.isError).toBe(false);
    expect(first.body.expired).toBe(true);

    const replay = await callRemote('forget', { request_id: reqId, id, reason: 'replay check' });
    expect(replay.isError).toBe(false);
    expect(replay.body.id).toBe(id);
  });

  test('works on starter surface with strict_params=reject and enforces private-fact boundary', async () => {
    await engine.setConfig('mcp.strict_params', 'reject');
    try {
      const priv = await dispatchToolCall(engine, 'remember', {
        fact: 'Private journal note for Alice Example',
        provenance: 'local',
        entity: 'people/alice-example',
        visibility: 'private',
      }, LOCAL_OPTS);
      const privId = String(parseBody(priv).id);

      const denied = await callRemote('forget', { fact_id: privId }, { surface: 'starter' });
      expect(denied.isError).toBe(true);
      expect(denied.body.error).toBe('not_found');

      const pub = await callRemote('remember', {
        fact: 'Alice Example speaks fluent Spanish',
        provenance: 'test-b5',
        entity: 'people/alice-example',
      });
      const ok = await callRemote('forget', { fact_id: String(pub.body.id) }, { surface: 'starter' });
      expect(ok.isError).toBe(false);
      expect(ok.body.expired).toBe(true);
    } finally {
      await engine.setConfig('mcp.strict_params', 'warn');
    }
  });
});

describe('context_pack and delta: array and CSV entities handling', () => {
  test('context_pack accepts string[] and produces the same cards as CSV', async () => {
    const arrRes = await callRemote('context_pack', { entities: ['people/alice-example', 'companies/acme-example'] });
    const csvRes = await callRemote('context_pack', { entities: 'people/alice-example, companies/acme-example' });
    expect(arrRes.isError).toBe(false);
    expect(csvRes.isError).toBe(false);
    expect(arrRes.body.entities).toEqual(['people/alice-example', 'companies/acme-example']);
    expect(csvRes.body.entities).toEqual(['people/alice-example', 'companies/acme-example']);
    expect((arrRes.body.cards as Array<{ slug: string }>).map(c => c.slug))
      .toEqual(['people/alice-example', 'companies/acme-example']);
    expect(arrRes.body.cards).toEqual(csvRes.body.cards);
    expect(validateAgainstSchema(arrRes.body, RESPONSE_SCHEMAS.context_pack)).toEqual([]);
  });

  test('trims whitespace, drops empties, preserves commas in array elements, and caps at 8', async () => {
    const trimmed = await callRemote('context_pack', {
      entities: [' people/alice-example ', '', '   ', 'companies/acme-example'],
    });
    expect(trimmed.isError).toBe(false);
    expect(trimmed.body.entities).toEqual(['people/alice-example', 'companies/acme-example']);

    const csvTrimmed = await callRemote('context_pack', {
      entities: ' , people/alice-example , , companies/acme-example , ',
    });
    expect(csvTrimmed.isError).toBe(false);
    expect(csvTrimmed.body.entities).toEqual(['people/alice-example', 'companies/acme-example']);

    const withComma = await callRemote('context_pack', {
      entities: ['Acme, Inc.', 'people/alice-example'],
    });
    expect(withComma.isError).toBe(false);
    expect(withComma.body.entities).toEqual(['Acme, Inc.', 'people/alice-example']);
    expect((withComma.body.cards as Array<{ slug: string }>).map(c => c.slug))
      .toEqual(['companies/comma-inc', 'people/alice-example']);

    const capped = await callRemote('context_pack', {
      entities: ['', ' ', 'e1', 'e2', 'e3', 'e4', 'e5', 'e6', 'e7', 'e8', 'e9', 'e10'],
    });
    expect(capped.isError).toBe(false);
    expect(capped.body.entities).toEqual(['e1', 'e2', 'e3', 'e4', 'e5', 'e6', 'e7', 'e8']);

    for (const emptyArgs of [{ entities: [] }, { entities: '' }, { entities: null }, {}]) {
      const empty = await callRemote('context_pack', emptyArgs);
      expect(empty.isError).toBe(false);
      expect(empty.body.entities).toEqual([]);
    }
  });

  test('rejects non-string array elements and invalid entities types cleanly', async () => {
    const badInputs: unknown[] = [
      [123],
      ['people/alice-example', 42],
      [null],
      [{}],
      [['nested']],
      [true],
      123,
      true,
      { slug: 'people/alice-example' },
    ];
    for (const entities of badInputs) {
      const res = await callRemote('context_pack', { entities });
      expect(res.isError, JSON.stringify(entities)).toBe(true);
      expect(res.body.error, JSON.stringify(entities)).toBe('invalid_params');
      expect(res.body.protocol_version).toBe(1);
      expect(res.body.suggestion).toBeTruthy();
    }

    // Direct handler call (bypassing MCP validate-params) also rejects non-string items.
    await expect(
      operationsByName.context_pack!.handler({ engine, config: {} as never, remote: true, sourceId: 'default' } as never, { entities: ['ok', 123] }),
    ).rejects.toMatchObject({ code: 'invalid_params' });
  });

  test('delta accepts entities as string[] and rejects invalid elements', async () => {
    const ok = await callRemote('delta', {
      since: '2000-01-01T00:00:00Z',
      entities: ['people/alice-example', 'companies/acme-example'],
    });
    expect(ok.isError).toBe(false);
    expect(validateAgainstSchema(ok.body, RESPONSE_SCHEMAS.delta)).toEqual([]);

    const bad = await callRemote('delta', {
      since: '2000-01-01T00:00:00Z',
      entities: ['people/alice-example', 99],
    });
    expect(bad.isError).toBe(true);
    expect(bad.body.error).toBe('invalid_params');
    expect(bad.body.protocol_version).toBe(1);
  });

  test('CLI parseOpArgs accepts CSV, bracket-prefixed literal CSV, and JSON array for --entities while rejecting malformed JSON arrays', () => {
    const op = operationsByName.context_pack!;
    expect(parseOpArgs(op, ['--entities', 'people/alice-example,companies/acme-example'])).toEqual({
      entities: 'people/alice-example,companies/acme-example',
    });
    expect(parseOpArgs(op, ['--entities', '[Draft] Q1,Acme'])).toEqual({
      entities: '[Draft] Q1,Acme',
    });
    expect(parseOpArgs(op, ['--entities', '["people/alice-example","companies/acme-example"]'])).toEqual({
      entities: ['people/alice-example', 'companies/acme-example'],
    });
    expect(() => parseOpArgs(op, ['--entities', '["people/alice-example"'])).toThrow(
      '--entities requires a comma-separated string or a JSON array of strings.',
    );
    expect(() => parseOpArgs(op, ['--entities', '[123]'])).toThrow(
      '--entities requires a comma-separated string or a JSON array of strings.',
    );
    expect(() => parseOpArgs(op, ['--entities', '["people/alice-example", null]'])).toThrow(
      '--entities requires a comma-separated string or a JSON array of strings.',
    );
  });

  test('MCP validation auto-retry preserves bounded entities string[] and declines retry if array cannot be preserved', async () => {
    const readAuth = { auth: { token: 't', clientId: 'test-client', scopes: ['read'], principal: { kind: 'oauth_client', id: 'test-client' } } };
    const res = await callRemote('delta', {
      entities: ['companies/acme-example'],
      session_id: 'retry-keep-entities',
      beliefs: true,
      budget_tokens: 'not-a-number',
    }, readAuth);
    expect(res.isError).toBe(true);
    expect(res.body.error).toBe('invalid_params');
    const fixArgs = (res.body.fix as { mcp?: { arguments?: Record<string, unknown> } } | undefined)?.mcp?.arguments;
    expect(fixArgs?.entities).toEqual(['companies/acme-example']);
    expect(fixArgs?.session_id).toBe('retry-keep-entities');

    const packRes = await callRemote('context_pack', {
      entities: ['companies/acme-example'],
      budget_tokens: 'not-a-number',
    }, readAuth);
    expect(packRes.isError).toBe(true);
    expect(packRes.body.error).toBe('invalid_params');
    const packFixArgs = (packRes.body.fix as { mcp?: { arguments?: Record<string, unknown> } } | undefined)?.mcp?.arguments;
    expect(packFixArgs?.entities).toEqual(['companies/acme-example']);

    const huge = await callRemote('delta', {
      entities: Array.from({ length: 25 }, (_, i) => `entity-${i}`),
      session_id: 'retry-decline-huge',
      budget_tokens: 'not-a-number',
    }, readAuth);
    expect(huge.isError).toBe(true);
    expect((huge.body.fix as { mcp?: unknown } | undefined)?.mcp).toBeUndefined();
  });

  test('delta budget-floor retry fix.argv preserves CSV for CSV callers and JSON array for array callers', async () => {
    const runRetry = async (input: unknown) => {
      const notices: Array<{ code?: string; fix?: { argv?: string[]; mcp?: { arguments?: Record<string, unknown> } } }> = [];
      await operationsByName.delta!.handler(
        {
          engine,
          config: {} as never,
          remote: false,
          sourceId: 'default',
          emitNotice: (n: { code?: string; fix?: { argv?: string[]; mcp?: { arguments?: Record<string, unknown> } } }) => { notices.push(n); },
        } as never,
        { since: '2000-01-01T00:00:00Z', entities: input, budget_tokens: 1 },
      );
      return notices.find(n => n.code === 'delta_incomplete')!;
    };

    // CSV caller keeps CSV in both fix.argv (compatible with pre-upgrade thin CLIs) and fix.mcp.arguments.
    const csvRetry = await runRetry('people/alice-example,companies/acme-example');
    const csvArgIdx = csvRetry.fix!.argv!.indexOf('--entities');
    expect(csvArgIdx).toBeGreaterThan(-1);
    expect(csvRetry.fix!.argv![csvArgIdx + 1]).toBe('people/alice-example,companies/acme-example');
    expect(csvRetry.fix!.mcp?.arguments?.entities).toBe('people/alice-example,companies/acme-example');

    // Bracket-prefixed CSV stays CSV and round-trips through parseOpArgs as the original string.
    const bracketCsvRetry = await runRetry('[Draft] Q1,Acme');
    const bracketArgIdx = bracketCsvRetry.fix!.argv!.indexOf('--entities');
    expect(bracketCsvRetry.fix!.argv![bracketArgIdx + 1]).toBe('[Draft] Q1,Acme');
    expect(parseOpArgs(operationsByName.delta!, bracketCsvRetry.fix!.argv!.slice(2)).entities).toBe('[Draft] Q1,Acme');

    // Array caller emits a JSON string array and round-trips commas + bracketed names cleanly.
    const arrRetry = await runRetry(['Acme, Inc.', '[Draft] Q1']);
    expect(parseOpArgs(operationsByName.delta!, arrRetry.fix!.argv!.slice(2)).entities).toEqual(['Acme, Inc.', '[Draft] Q1']);
  });

  test('delta { beliefs: true } passes all requested entities (including 9th+) to deltaBeliefs without silently dropping past 8', async () => {
    await beliefBrain(async b => {
      const ninth = 'companies/ninth-entity-example';
      await b.put(ninth, beliefPage({ facts: ['Ninth Entity sells widgets'] }));
      await new Promise(r => setTimeout(r, 25));
      const [{ t }] = await b.engine.executeRaw<{ t: string }>('SELECT clock_timestamp() AS t');
      const t0 = new Date(t).toISOString();
      await new Promise(r => setTimeout(r, 25));
      await b.put(ninth, beliefPage({ facts: ['Ninth Entity sells rockets'] }));
      await new Promise(r => setTimeout(r, 2_500));

      const entities = [
        ...Array.from({ length: 8 }, (_, i) => `companies/pad-${i}`),
        ninth,
      ];
      const out = await operationsByName.delta!.handler(
        b.ctx as never,
        { since: t0, beliefs: true, entities, include_private: true },
      ) as { beliefs?: { changes: Array<{ slug: string }>; truncated: boolean } };
      expect(out.beliefs).toBeDefined();
      expect(out.beliefs!.changes.some(c => c.slug === ninth)).toBe(true);
    }, { managed: true });
  }, 60_000);

  test('forget preserves trimmed leading-zero legacy id for dry_run and request_id replay compatibility', async () => {
    const rem = await callRemote('remember', {
      fact: 'Legacy padded-id replay fact',
      entity: 'people/alice-example',
      provenance: 'test-b5-padded-id',
      visibility: 'world',
    });
    const rawNumeric = String(rem.body.id);
    const padded = `00${rawNumeric}`;

    const dry = await callRemote('forget', { id: padded, dry_run: true });
    expect(dry.isError).toBe(false);
    expect(dry.body.id).toBe(padded);

    // Pre-upgrade replay: a request admitted with padded id must replay cleanly via forget without idempotency_conflict.
    const reqId = randomUUID();
    await submitForgetMutation(
      { engine, config: {} as never, remote: true, sourceId: 'default' } as never,
      'forget',
      { id: padded, request_id: reqId },
    );
    const replay = await callRemote('forget', { id: padded, request_id: reqId });
    expect(replay.isError).toBe(false);
    expect(replay.body.error).toBeUndefined();
  });

  test('entity card stamps slug/source_id unconditionally on commitment threads and fails closed on transient readPageTrustRows errors', async () => {
    const commitRem = await callRemote('remember', {
      fact: 'Alice Example commits to send the follow-up deck tomorrow',
      kind: 'commitment',
      entity: 'people/alice-example',
      provenance: 'test-b5-commit',
      visibility: 'world',
    });
    expect(commitRem.isError).toBe(false);
    const card = await buildEntityCard(engine, 'default', 'people/alice-example', { remote: true });
    expect(card.found).toBe(true);
    const commitThread = card.card!.open_threads.find(t => t.kind === 'commitment') as Record<string, unknown> | undefined;
    expect(commitThread).toBeDefined();
    expect(commitThread?.slug).toBe('people/alice-example');
    expect(commitThread?.source_id).toBe('default');

    // Transient readPageTrustRows failure must fail closed rather than silently returning an unmarked card/commitment.
    const flakyEngine = Object.create(engine) as typeof engine;
    flakyEngine.readPageTrustRows = async () => { throw new Error('transient connection reset'); };
    await expect(
      buildEntityCard(flakyEngine, 'default', 'people/alice-example', { remote: true }),
    ).rejects.toThrow('transient connection reset');
  });
});

describe('fresh-HOME keyless stdio MCP roundtrip (GST-4960)', () => {
  test('remember -> recall -> forget({ fact_id }) and context_pack({ entities: [...] }) succeed over stdio MCP', async () => {
    const cli = join(import.meta.dir, '..', 'src', 'cli.ts');
    const home = mkdtempSync(join(tmpdir(), 'gbrain-b5-stdio-'));
    const env = keylessBrainEnv(process.env, home, {
      DATABASE_URL: undefined,
      GBRAIN_DATABASE_URL: undefined,
      GBRAIN_SOURCE: undefined,
      GBRAIN_SURFACE: undefined,
      GBRAIN_NON_INTERACTIVE: '1',
      GBRAIN_SKIP_STARTUP_HOOKS: '1',
      GBRAIN_NO_BANNER: '1',
      NO_COLOR: '1',
    });
    try {
      const init = Bun.spawn([process.execPath, '--no-env-file', cli, 'init', '--pglite', '--no-embedding'], {
        cwd: home, env, stdin: Bun.file('/dev/null'), stdout: 'pipe', stderr: 'pipe',
      });
      expect(await init.exited).toBe(0);

      const transport = new StdioClientTransport({
        command: process.execPath,
        args: ['--no-env-file', cli, 'serve'],
        env,
        cwd: home,
        stderr: 'pipe',
      });
      const client = new Client({ name: 'b5-roundtrip', version: '1.0' }, { capabilities: {} });
      await client.connect(transport);
      try {
        const rem = await client.callTool({
          name: 'remember',
          arguments: { fact: 'Alice Example prefers dark roast coffee', provenance: 'stdio-b5' },
        });
        expect(rem.isError ?? false).toBe(false);

        const rec = await client.callTool({ name: 'recall', arguments: { question: 'coffee' } });
        expect(rec.isError ?? false).toBe(false);
        const recBody = JSON.parse((rec.content as Array<{ text: string }>)[0]!.text);
        const factId = recBody.facts?.[0]?.fact_id;
        expect(typeof factId).toBe('string');

        const fgt = await client.callTool({ name: 'forget', arguments: { fact_id: factId } });
        expect(fgt.isError ?? false).toBe(false);
        const fgtBody = JSON.parse((fgt.content as Array<{ text: string }>)[0]!.text);
        expect(fgtBody.expired).toBe(true);
        expect(fgtBody.id).toBe(factId);

        const cp = await client.callTool({ name: 'context_pack', arguments: { entities: ['slug-a', 'slug-b'] } });
        expect(cp.isError ?? false).toBe(false);
        const cpBody = JSON.parse((cp.content as Array<{ text: string }>)[0]!.text);
        expect(cpBody.entities).toEqual(['slug-a', 'slug-b']);
      } finally {
        await client.close().catch(() => {});
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 180_000);
});
