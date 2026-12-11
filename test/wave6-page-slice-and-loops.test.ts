/**
 * GST-6166 clean-room regressions for #11359, #11360, #11361 (get_page slice/grep),
 * #11362 (known_names out-of-range cursor ordinal), and #11364 (open_loops impossible as_of calendar day).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { GET_PAGE_SLICE_PARAMS, parseSliceRequest, readGrep } from '../src/core/ops/get-page-slice.ts';
import { normalizeOptionalParams } from '../src/mcp/validate-params.ts';
import { loopsOperations } from '../src/core/ops/loops.ts';

describe('#11359 readGrep matches substrings crossing a long-line piece boundary', () => {
  test('matches across piece split inside one line, never across a newline', async () => {
    const prefix = Buffer.from('a'.repeat(1024 * 1024) + 'coba');
    const count = async (tail: string) => {
      const stream = (async function* () {
        yield prefix;
        yield Buffer.from(tail);
      })();
      const result = await readGrep(stream, 'cobalt', 0, 256, text => text);
      return (result.grep as { total_matches: number }).total_matches;
    };
    expect(await count('\nlt\n')).toBe(0);
    expect(await count('lt\n')).toBe(1);
  });
});

describe('#11360 get_page context parameter description matches both CLI rejection and MCP appliesWith ignore', () => {
  test('description documents CLI/direct rejection and MCP ignore without grep, matching runtime behavior', () => {
    const desc = (GET_PAGE_SLICE_PARAMS.context!.description ?? '').toLowerCase();
    expect(desc).toContain('rejected');
    expect(desc).toContain('ignored over mcp');

    const ctx = { remote: false } as const;
    expect(parseSliceRequest(ctx, { grep: 'signal', context: 0 })).toEqual({ kind: 'grep', term: 'signal', context: 0 });
    expect(() => parseSliceRequest(ctx, { context: 0 })).toThrow();
    expect(() => parseSliceRequest(ctx, { section: 'Overview', context: 0 })).toThrow();

    const normalized = normalizeOptionalParams(operationsByName.get_page!, { slug: 'notes/a', context: 2 });
    expect(normalized.context).toBeUndefined();
  });
});

describe('#11361 readGrep keeps shorter inner fence markers from splitting fenced paragraphs', () => {
  test('pipe-prefixed lines inside a longer code fence stay one paragraph while unfenced rows split', async () => {
    const run = async (lines: string[]) => {
      const stream = (async function* () {
        yield Buffer.from(lines.join('\n'));
      })();
      const out = await readGrep(stream, 'cobalt', 0, 256, text => text);
      return out.grep as { total_matches: number; blocks: Array<{ match_starts: number[] }> };
    };

    const tableRows = ['| cobalt glaze', '| cobalt pigment'];
    expect((await run(tableRows)).total_matches).toBe(2);

    for (const [open, inner, close] of [
      ['~~~~', '~~~', '~~~~'],
      ['~~~~', '```', '~~~~'],
      ['````', '```', '````'],
      ['````', '~~~', '````'],
    ] as const) {
      const fenced = await run([open, inner, ...tableRows, close]);
      expect(fenced.total_matches).toBe(1);
      expect(fenced.blocks[0]?.match_starts).toEqual([1]);
    }
  });
});

describe('#11362 known_names rejects cursor ordinals beyond the current roster length', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await engine.putPage('people/alice-example', {
      type: 'person',
      title: 'Alice Example',
      compiled_truth: 'Person page for Alice Example.',
      timeline: '',
    });
  });

  afterAll(async () => {
    await engine.disconnect();
  });

  test('valid first page completes; out-of-range cursor ordinal with matching scope+digest fails with invalid_params', async () => {
    const ctx = {
      engine,
      remote: false,
      sourceId: 'default',
      config: {},
      transport: 'cli',
      logger: { warn: () => {}, info: () => {}, error: () => {}, debug: () => {} },
    } as unknown as OperationContext;

    const first = (await operationsByName.known_names!.handler(ctx, {})) as {
      brain_scope: string;
      digest: string;
      total_people: number;
      complete: boolean;
      next_cursor: string | null;
      people: unknown[];
    };
    expect(first.total_people).toBe(1);
    expect(first.complete).toBe(true);
    expect(first.next_cursor).toBeNull();
    expect(first.people.length).toBe(1);

    for (const badOrdinal of [1, 2, 50]) {
      const forgedCursor = Buffer.from(
        JSON.stringify({ v: 1, s: first.brain_scope, d: first.digest, o: badOrdinal }),
      ).toString('base64url');
      let code: string | undefined;
      try {
        await operationsByName.known_names!.handler(ctx, { cursor: forgedCursor });
      } catch (error) {
        code = (error as { code?: string }).code;
      }
      expect(code).toBe('invalid_params');
    }
  });
});

describe('#11364 open_loops refuses impossible as_of calendar days', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  });

  afterAll(async () => {
    await engine.disconnect();
  });

  test('valid ISO timestamps normalize to UTC; impossible dates, bad times, and non-ISO spellings throw invalid_params', async () => {
    const ctx = { engine, config: {}, remote: false, transport: 'cli', sourceId: 'default' } as unknown as OperationContext;
    const call = (as_of: string) => loopsOperations[0]!.handler(ctx, { as_of }) as Promise<{ as_of: string }>;

    expect((await call('2024-02-29T23:30:00-02:00')).as_of).toBe('2024-03-01T01:30:00.000Z');
    expect((await call('2026-04-03')).as_of).toBe('2026-04-03T00:00:00.000Z');
    expect((await call('2026-04-03T24:00:00Z')).as_of).toBe('2026-04-04T00:00:00.000Z');

    for (const impossible of [
      '2027-02-29T12:00:00Z',
      '2026-04-31T00:00:00Z',
      '2026-02-30',
      '2026/02/30',
      'Feb 30 2026',
      '2026-04-03T24:01:00Z',
      '2026-04-03T24:00:00.1Z',
      '2026-04-03T25:00:00Z',
    ]) {
      let code: string | undefined;
      try {
        await call(impossible);
      } catch (error) {
        code = (error as { code?: string }).code;
      }
      expect(code).toBe('invalid_params');
    }
  });
});
