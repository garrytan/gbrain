/**
 * Acceptance tests for log_ingest pages_updated input validation and
 * get_ingest_log resilience against already-stored malformed pages_updated rows.
 *
 * Covers:
 *   1. Input validation rejects non-string entries in log_ingest pages_updated
 *      (numbers, booleans, null, nested objects/arrays, mixed valid+invalid)
 *      across validateParams, remote=true MCP dispatch, remote=false MCP
 *      dispatch, and handleToolCall, writing zero rows.
 *   2. Already-stored malformed pages_updated rows (seeded directly via SQL on
 *      both PGLite and PostgreSQL) never cause get_ingest_log to throw
 *      internal_error, preserve valid sibling rows, uphold private-page
 *      filtering, and behave consistently without driver-dependent silent
 *      disappearance across shapes and backends.
 *   3. Valid string-array pages_updated entries (empty, single, multi-string)
 *      continue to succeed and round-trip cleanly on both PGLite and PostgreSQL.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { OperationError, operationsByName } from '../src/core/operations.ts';
import { dispatchToolCall, type ToolResult } from '../src/mcp/dispatch.ts';
import { handleToolCall } from '../src/mcp/server.ts';
import { findInvalidParam, validateParams } from '../src/mcp/validate-params.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const OPEN_SLUG = 'notes/open-plan';
const SECOND_SLUG = 'notes/second-plan';
const NUMERIC_SLUG = '123';
const PRIVATE_SLUG = 'notes/private-plan';

const REMOTE_HTTP = { remote: true, transport: 'http' as const, sourceId: 'default' };
const LOCAL_OPTS = { remote: false, sourceId: 'default' };

interface IngestLogRow {
  id: number;
  source_id: string;
  source_type: string;
  source_ref: string;
  pages_updated: unknown;
  summary: string;
  created_at: string;
}

const INVALID_PAGES_UPDATED_CASES: ReadonlyArray<readonly [string, unknown]> = [
  ['number', [123]],
  ['boolean_true', [true]],
  ['boolean_false', [false]],
  ['null_entry', [null]],
  ['object_entry', [{ slug: OPEN_SLUG }]],
  ['nested_array', [[OPEN_SLUG]]],
  ['mixed_valid_and_number', [OPEN_SLUG, 123]],
  ['mixed_valid_and_boolean', [OPEN_SLUG, true]],
  ['mixed_valid_and_null', [OPEN_SLUG, null]],
  ['mixed_valid_and_object', [OPEN_SLUG, { slug: SECOND_SLUG }]],
  ['mixed_valid_and_nested_array', [OPEN_SLUG, [SECOND_SLUG]]],
];

const MALFORMED_ARRAY_ONLY_CASES: ReadonlyArray<readonly [string, string]> = [
  ['array_number_matching_slug', '[123]'],
  ['array_number_unmatched', '[999]'],
  ['array_boolean_true', '[true]'],
  ['array_boolean_false', '[false]'],
  ['array_null', '[null]'],
  ['array_object', JSON.stringify([{ slug: OPEN_SLUG }])],
  ['array_nested', JSON.stringify([[OPEN_SLUG]])],
];

const MALFORMED_MIXED_ARRAY_CASES: ReadonlyArray<readonly [string, string]> = [
  ['mixed_open_and_number', JSON.stringify([OPEN_SLUG, 123])],
  ['mixed_open_and_boolean', JSON.stringify([OPEN_SLUG, true])],
  ['mixed_open_and_null', JSON.stringify([OPEN_SLUG, null])],
  ['mixed_open_and_object', JSON.stringify([OPEN_SLUG, { slug: OPEN_SLUG }])],
  ['mixed_open_and_nested_array', JSON.stringify([OPEN_SLUG, [SECOND_SLUG]])],
];

const MALFORMED_NON_ARRAY_CASES: ReadonlyArray<readonly [string, string]> = [
  ['json_object', JSON.stringify({ slug: OPEN_SLUG })],
  ['json_string', JSON.stringify(OPEN_SLUG)],
  ['json_number', '42'],
  ['json_boolean', 'true'],
  ['json_null', 'null'],
];

function parseToolJson<T = Record<string, unknown>>(result: ToolResult): T {
  return JSON.parse(result.content[0]!.text) as T;
}

async function seedPages(engine: BrainEngine): Promise<void> {
  await engine.putPage(OPEN_SLUG, {
    type: 'note',
    title: 'Open Plan',
    compiled_truth: 'Readable planning notes.',
    timeline: '',
    frontmatter: {},
  }, { sourceId: 'default' });
  await engine.putPage(SECOND_SLUG, {
    type: 'note',
    title: 'Second Plan',
    compiled_truth: 'Secondary readable notes.',
    timeline: '',
    frontmatter: {},
  }, { sourceId: 'default' });
  await engine.putPage(NUMERIC_SLUG, {
    type: 'note',
    title: 'Numeric Slug Note',
    compiled_truth: 'A page whose string slug happens to be numeric.',
    timeline: '',
    frontmatter: {},
  }, { sourceId: 'default' });
  await engine.putPage(PRIVATE_SLUG, {
    type: 'note',
    title: 'Private Plan',
    compiled_truth: 'Restricted private content.',
    timeline: '',
    frontmatter: { visibility: 'private' },
  }, { sourceId: 'default' });
}

async function seedRawIngestRow(
  engine: BrainEngine,
  sourceRef: string,
  pagesUpdatedJson: string,
  summary: string,
): Promise<void> {
  await engine.executeRaw(
    `INSERT INTO ingest_log (source_id, source_type, source_ref, pages_updated, summary)
     VALUES ($1, $2, $3, $4::text::jsonb, $5)`,
    ['default', 'chat', sourceRef, pagesUpdatedJson, summary],
  );
}

async function seedValidSiblingRows(engine: BrainEngine): Promise<void> {
  await engine.logIngest({
    source_id: 'default',
    source_type: 'chat',
    source_ref: 'valid-open',
    pages_updated: [OPEN_SLUG],
    summary: 'Valid open page ingest',
  });
  await engine.logIngest({
    source_id: 'default',
    source_type: 'chat',
    source_ref: 'valid-empty',
    pages_updated: [],
    summary: 'Valid empty pages ingest',
  });
  await engine.logIngest({
    source_id: 'default',
    source_type: 'chat',
    source_ref: 'valid-numeric-slug',
    pages_updated: [NUMERIC_SLUG],
    summary: 'Valid numeric string slug ingest',
  });
}

async function ingestLogCount(engine: BrainEngine): Promise<number> {
  const rows = await engine.executeRaw<{ n: number }>('SELECT COUNT(*)::int AS n FROM ingest_log');
  return Number(rows[0]?.n ?? 0);
}

function assertValidSiblingsPresent(rows: readonly IngestLogRow[]): void {
  const byRef = new Map(rows.map(r => [r.source_ref, r]));
  expect(byRef.get('valid-open')?.pages_updated).toEqual([OPEN_SLUG]);
  expect(byRef.get('valid-empty')?.pages_updated).toEqual([]);
  expect(byRef.get('valid-numeric-slug')?.pages_updated).toEqual([NUMERIC_SLUG]);
}

// ---------------------------------------------------------------------------
// 1. Direct parameter validation boundary
// ---------------------------------------------------------------------------

describe('log_ingest pages_updated parameter validation', () => {
  const logIngestOp = operationsByName['log_ingest']!;

  test('rejects non-string entries and non-array values in pages_updated', () => {
    const nonArrayCases: ReadonlyArray<readonly [string, unknown]> = [
      ['string', OPEN_SLUG],
      ['number_scalar', 42],
      ['object_scalar', { slug: OPEN_SLUG }],
      ['boolean_scalar', true],
    ];
    for (const [label, pagesUpdated] of [...INVALID_PAGES_UPDATED_CASES, ...nonArrayCases]) {
      const params = {
        source_type: 'chat',
        source_ref: `ref-${label}`,
        pages_updated: pagesUpdated,
        summary: 'test summary',
      };
      const failure = findInvalidParam(logIngestOp, params);
      expect({ label, param: failure?.param, hasMessage: typeof failure?.message === 'string' && failure.message.length > 0 })
        .toEqual({ label, param: 'pages_updated', hasMessage: true });
      const err = validateParams(logIngestOp, params);
      expect(typeof err).toBe('string');
      expect(err!.toLowerCase()).toContain('pages_updated');
    }
  });

  test('validation error message never echoes raw invalid payload content', () => {
    const payloads: unknown[] = [
      [{ secret: 'canary-non-string-payload' }],
      [OPEN_SLUG, { secret: 'canary-mixed-payload' }],
    ];
    for (const pagesUpdated of payloads) {
      const err = validateParams(logIngestOp, {
        source_type: 'chat',
        source_ref: 'ref-privacy',
        pages_updated: pagesUpdated,
        summary: 'test summary',
      });
      expect(typeof err).toBe('string');
      expect(err!).not.toContain('canary-non-string-payload');
      expect(err!).not.toContain('canary-mixed-payload');
    }
  });

  test('accepts valid string-array pages_updated inputs', () => {
    for (const pagesUpdated of [[], [OPEN_SLUG], [OPEN_SLUG, SECOND_SLUG, 'people/alice-example']]) {
      const params = {
        source_type: 'chat',
        source_ref: 'ref-valid',
        pages_updated: pagesUpdated,
        summary: 'valid ingest',
      };
      expect(findInvalidParam(logIngestOp, params)).toBeNull();
      expect(validateParams(logIngestOp, params)).toBeNull();
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Per-backend MCP dispatch, operation boundary, and stored malformed rows
// ---------------------------------------------------------------------------

const BACKENDS = testBackends();

for (const kind of BACKENDS) {
  describe(`log_ingest and get_ingest_log pages_updated behavior (${kind})`, () => {
    let engine: BrainEngine;
    let closePostgres: (() => Promise<void>) | null = null;

    beforeAll(async () => {
      if (kind === 'postgres') {
        const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = pg.engine;
        closePostgres = pg.close;
      } else {
        const pgLite = new PGLiteEngine();
        await pgLite.connect({});
        await pgLite.initSchema();
        engine = pgLite;
      }
      await seedPages(engine);
    }, 120_000);

    afterAll(async () => {
      if (closePostgres) {
        await closePostgres();
      } else if (engine) {
        await engine.disconnect();
      }
    }, 60_000);

    beforeEach(async () => {
      await engine.executeRaw('DELETE FROM ingest_log');
    });

    test('remote=true MCP dispatch rejects non-string pages_updated entries cleanly and writes zero rows', async () => {
      for (const [label, pagesUpdated] of INVALID_PAGES_UPDATED_CASES) {
        const result = await dispatchToolCall(engine, 'log_ingest', {
          source_type: 'chat',
          source_ref: `remote-bad-${label}`,
          pages_updated: pagesUpdated,
          summary: 'should be rejected',
        }, REMOTE_HTTP);
        expect({ label, isError: result.isError === true }).toEqual({ label, isError: true });
        const envelope = parseToolJson<{ error?: string; code?: string; message?: string }>(result);
        expect({ label, error: envelope.error ?? envelope.code }).toEqual({ label, error: 'invalid_params' });
        expect(String(envelope.message ?? '').toLowerCase()).toContain('pages_updated');
      }
      expect(await ingestLogCount(engine)).toBe(0);
    });

    test('remote=false MCP dispatch and handleToolCall reject non-string pages_updated entries and write zero rows', async () => {
      const sampleCases: ReadonlyArray<readonly [string, unknown]> = [
        ['number', [123]],
        ['boolean', [true]],
        ['null', [null]],
        ['object', [{ slug: OPEN_SLUG }]],
        ['nested_array', [[OPEN_SLUG]]],
        ['mixed', [OPEN_SLUG, 123]],
      ];
      for (const [label, pagesUpdated] of sampleCases) {
        const params = {
          source_type: 'chat',
          source_ref: `local-bad-${label}`,
          pages_updated: pagesUpdated,
          summary: 'should be rejected',
        };
        const dispatchOut = await dispatchToolCall(engine, 'log_ingest', params, LOCAL_OPTS);
        expect({ label, isError: dispatchOut.isError === true }).toEqual({ label, isError: true });
        const envelope = parseToolJson<{ error?: string; code?: string }>(dispatchOut);
        expect({ label, error: envelope.error ?? envelope.code }).toEqual({ label, error: 'invalid_params' });

        let caught: unknown = null;
        try {
          await handleToolCall(engine, 'log_ingest', params, { sourceId: 'default' });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(OperationError);
        expect({ label, code: (caught as OperationError).code }).toEqual({ label, code: 'invalid_params' });
      }
      expect(await ingestLogCount(engine)).toBe(0);
    });

    test('valid string-array pages_updated entries (empty, single, multi-string) succeed and round-trip cleanly', async () => {
      const writes: ReadonlyArray<{ ref: string; pages: string[]; summary: string }> = [
        { ref: 'rt-empty', pages: [], summary: 'Empty pages updated' },
        { ref: 'rt-single', pages: [OPEN_SLUG], summary: 'Single page updated' },
        { ref: 'rt-multi', pages: [OPEN_SLUG, SECOND_SLUG], summary: 'Multiple pages updated' },
      ];

      for (const entry of writes) {
        const writeRes = await dispatchToolCall(engine, 'log_ingest', {
          source_type: 'chat',
          source_ref: entry.ref,
          pages_updated: entry.pages,
          summary: entry.summary,
        }, REMOTE_HTTP);
        expect(writeRes.isError ?? false).toBe(false);
        expect(parseToolJson<{ status: string }>(writeRes)).toEqual({ status: 'ok' });
      }

      const types = await engine.executeRaw<{ source_ref: string; jt: string }>(
        'SELECT source_ref, jsonb_typeof(pages_updated) AS jt FROM ingest_log ORDER BY id ASC',
      );
      expect(types.map(t => t.jt)).toEqual(['array', 'array', 'array']);

      const remoteRes = await dispatchToolCall(engine, 'get_ingest_log', { limit: 20 }, REMOTE_HTTP);
      expect(remoteRes.isError ?? false).toBe(false);
      const remoteRows = parseToolJson<IngestLogRow[]>(remoteRes);

      const localRes = await dispatchToolCall(engine, 'get_ingest_log', { limit: 20 }, LOCAL_OPTS);
      expect(localRes.isError ?? false).toBe(false);
      const localRows = parseToolJson<IngestLogRow[]>(localRes);

      const engineRows = await engine.getIngestLog({ limit: 20 });

      for (const rows of [remoteRows, localRows, engineRows]) {
        const byRef = new Map(rows.map(r => [r.source_ref, r]));
        for (const entry of writes) {
          expect(byRef.get(entry.ref)?.pages_updated).toEqual(entry.pages);
          expect(byRef.get(entry.ref)?.summary).toBe(entry.summary);
        }
      }
    });

    test('already-stored malformed array pages_updated rows never throw internal_error and preserve valid siblings', async () => {
      for (const [label, jsonLit] of [...MALFORMED_ARRAY_ONLY_CASES, ...MALFORMED_MIXED_ARRAY_CASES]) {
        await engine.executeRaw('DELETE FROM ingest_log');
        await seedValidSiblingRows(engine);
        const ref = `bad-${label}`;
        await seedRawIngestRow(engine, ref, jsonLit, `Summary for ${label}`);

        const remoteRes = await dispatchToolCall(engine, 'get_ingest_log', { limit: 50 }, REMOTE_HTTP);
        expect({ label, isError: remoteRes.isError ?? false, text: remoteRes.isError ? remoteRes.content[0]?.text : undefined })
          .toEqual({ label, isError: false, text: undefined });
        const remoteRows = parseToolJson<IngestLogRow[]>(remoteRes);
        expect(Array.isArray(remoteRows)).toBe(true);
        assertValidSiblingsPresent(remoteRows);

        const localRes = await dispatchToolCall(engine, 'get_ingest_log', { limit: 50 }, LOCAL_OPTS);
        expect({ label, isError: localRes.isError ?? false }).toEqual({ label, isError: false });
        const localRows = parseToolJson<IngestLogRow[]>(localRes);
        expect(localRows.length).toBe(4);
      }

      // Combined table: all malformed array rows present simultaneously alongside valid siblings.
      await engine.executeRaw('DELETE FROM ingest_log');
      await seedValidSiblingRows(engine);
      for (const [label, jsonLit] of [...MALFORMED_ARRAY_ONLY_CASES, ...MALFORMED_MIXED_ARRAY_CASES]) {
        await seedRawIngestRow(engine, `combined-${label}`, jsonLit, `Combined ${label}`);
      }
      const combinedRemote = await dispatchToolCall(engine, 'get_ingest_log', { limit: 50 }, REMOTE_HTTP);
      expect({ isError: combinedRemote.isError ?? false, text: combinedRemote.isError ? combinedRemote.content[0]?.text : undefined })
        .toEqual({ isError: false, text: undefined });
      assertValidSiblingsPresent(parseToolJson<IngestLogRow[]>(combinedRemote));
    });

    test('already-stored malformed pages_updated rows behave consistently without arbitrary silent disappearance', async () => {
      // Seed non-string array entries including a number whose string form matches
      // an existing readable slug ("123"), an unmatched number ([999]), [null],
      // and an object element ([{ slug }]). Every malformed non-string array must
      // follow one consistent rule rather than coercing [123] while silently
      // dropping [999], [null], or [{ slug }].
      const consistencyCases: ReadonlyArray<readonly [string, string]> = [
        ['array_number_matching_slug', '[123]'],
        ['array_number_unmatched', '[999]'],
        ['array_null', '[null]'],
        ['array_object', JSON.stringify([{ slug: OPEN_SLUG }])],
      ];
      const outcomes: Array<{ label: string; present: boolean }> = [];
      for (const [label, jsonLit] of consistencyCases) {
        await engine.executeRaw('DELETE FROM ingest_log');
        await seedValidSiblingRows(engine);
        const ref = `consistent-${label}`;
        await seedRawIngestRow(engine, ref, jsonLit, `Consistency ${label}`);

        const remoteRes = await dispatchToolCall(engine, 'get_ingest_log', { limit: 50 }, REMOTE_HTTP);
        expect({ label, isError: remoteRes.isError ?? false, text: remoteRes.isError ? remoteRes.content[0]?.text : undefined })
          .toEqual({ label, isError: false, text: undefined });
        const remoteRows = parseToolJson<IngestLogRow[]>(remoteRes);
        assertValidSiblingsPresent(remoteRows);
        outcomes.push({ label, present: remoteRows.some(r => r.source_ref === ref) });
      }
      expect({ kind, outcomes, distinctOutcomes: new Set(outcomes.map(o => o.present)).size })
        .toEqual({ kind, outcomes, distinctOutcomes: 1 });

      // Similarly, all mixed valid+invalid arrays must follow one consistent rule.
      const mixedOutcomes: Array<{ label: string; present: boolean }> = [];
      for (const [label, jsonLit] of MALFORMED_MIXED_ARRAY_CASES) {
        await engine.executeRaw('DELETE FROM ingest_log');
        await seedValidSiblingRows(engine);
        const ref = `consistent-${label}`;
        await seedRawIngestRow(engine, ref, jsonLit, `Consistency ${label}`);

        const remoteRes = await dispatchToolCall(engine, 'get_ingest_log', { limit: 50 }, REMOTE_HTTP);
        expect({ label, isError: remoteRes.isError ?? false, text: remoteRes.isError ? remoteRes.content[0]?.text : undefined })
          .toEqual({ label, isError: false, text: undefined });
        const remoteRows = parseToolJson<IngestLogRow[]>(remoteRes);
        assertValidSiblingsPresent(remoteRows);
        mixedOutcomes.push({ label, present: remoteRows.some(r => r.source_ref === ref) });
      }
      expect({ kind, mixedOutcomes, distinctOutcomes: new Set(mixedOutcomes.map(o => o.present)).size })
        .toEqual({ kind, mixedOutcomes, distinctOutcomes: 1 });
    });

    test('already-stored non-array JSONB pages_updated rows never throw internal_error and behave consistently', async () => {
      const nonArrayOutcomes: Array<{ label: string; present: boolean }> = [];
      for (const [label, jsonLit] of MALFORMED_NON_ARRAY_CASES) {
        await engine.executeRaw('DELETE FROM ingest_log');
        await seedValidSiblingRows(engine);
        const ref = `bad-${label}`;
        await seedRawIngestRow(engine, ref, jsonLit, `Summary for ${label}`);

        const remoteRes = await dispatchToolCall(engine, 'get_ingest_log', { limit: 50 }, REMOTE_HTTP);
        expect({ label, isError: remoteRes.isError ?? false, text: remoteRes.isError ? remoteRes.content[0]?.text : undefined })
          .toEqual({ label, isError: false, text: undefined });
        const remoteRows = parseToolJson<IngestLogRow[]>(remoteRes);
        expect(Array.isArray(remoteRows)).toBe(true);
        assertValidSiblingsPresent(remoteRows);
        nonArrayOutcomes.push({ label, present: remoteRows.some(r => r.source_ref === ref) });

        const localRes = await dispatchToolCall(engine, 'get_ingest_log', { limit: 50 }, LOCAL_OPTS);
        expect({ label, isError: localRes.isError ?? false }).toEqual({ label, isError: false });
        const localRows = parseToolJson<IngestLogRow[]>(localRes);
        expect(localRows.length).toBe(4);
      }

      const distinctNonArray = new Set(nonArrayOutcomes.map(o => o.present));
      expect({ kind, nonArrayOutcomes, distinctOutcomes: distinctNonArray.size })
        .toEqual({ kind, nonArrayOutcomes, distinctOutcomes: 1 });
    });

    test('malformed pages_updated rows referencing private pages never leak to remote callers', async () => {
      await seedValidSiblingRows(engine);
      await engine.logIngest({
        source_id: 'default',
        source_type: 'chat',
        source_ref: 'valid-private',
        pages_updated: [PRIVATE_SLUG],
        summary: 'canary-private-valid',
      });
      const privateMalformedCases: ReadonlyArray<readonly [string, string]> = [
        ['priv_num', JSON.stringify([PRIVATE_SLUG, 123])],
        ['priv_bool', JSON.stringify([PRIVATE_SLUG, true])],
        ['priv_null', JSON.stringify([PRIVATE_SLUG, null])],
        ['priv_obj', JSON.stringify([PRIVATE_SLUG, { slug: OPEN_SLUG }])],
        ['priv_nested', JSON.stringify([PRIVATE_SLUG, [OPEN_SLUG]])],
      ];
      for (const [label, jsonLit] of privateMalformedCases) {
        await seedRawIngestRow(engine, `bad-${label}`, jsonLit, `canary-private-${label}`);
      }

      const remoteRes = await dispatchToolCall(engine, 'get_ingest_log', { limit: 50 }, REMOTE_HTTP);
      expect({ isError: remoteRes.isError ?? false, text: remoteRes.isError ? remoteRes.content[0]?.text : undefined })
        .toEqual({ isError: false, text: undefined });
      const text = remoteRes.content[0]!.text;
      const remoteRows = parseToolJson<IngestLogRow[]>(remoteRes);
      assertValidSiblingsPresent(remoteRows);
      expect(text).not.toContain('canary-private-valid');
      for (const [label] of privateMalformedCases) {
        expect(text).not.toContain(`canary-private-${label}`);
      }
    });
  });
}

// ---------------------------------------------------------------------------
// 3. Cross-backend parity (PGLite vs PostgreSQL) when both backends are active
// ---------------------------------------------------------------------------

if (BACKENDS.includes('pglite') && BACKENDS.includes('postgres')) {
  describe('get_ingest_log malformed pages_updated parity (pglite vs postgres)', () => {
    let pglite: PGLiteEngine;
    let pgEngine: BrainEngine;
    let closePostgres: (() => Promise<void>) | null = null;

    beforeAll(async () => {
      pglite = new PGLiteEngine();
      await pglite.connect({});
      await pglite.initSchema();
      await seedPages(pglite);

      const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
      pgEngine = pg.engine;
      closePostgres = pg.close;
      await seedPages(pgEngine);
    }, 120_000);

    afterAll(async () => {
      if (pglite) await pglite.disconnect();
      if (closePostgres) await closePostgres();
    }, 60_000);

    test('remote=true and remote=false return identical source_ref sets across PGLite and PostgreSQL', async () => {
      const allMalformed = [
        ...MALFORMED_ARRAY_ONLY_CASES,
        ...MALFORMED_MIXED_ARRAY_CASES,
        ...MALFORMED_NON_ARRAY_CASES,
      ];

      for (const eng of [pglite, pgEngine]) {
        await eng.executeRaw('DELETE FROM ingest_log');
        await seedValidSiblingRows(eng);
        await eng.logIngest({
          source_id: 'default',
          source_type: 'chat',
          source_ref: 'valid-private',
          pages_updated: [PRIVATE_SLUG],
          summary: 'private sibling',
        });
        for (const [label, jsonLit] of allMalformed) {
          await seedRawIngestRow(eng, `parity-${label}`, jsonLit, `Parity summary ${label}`);
        }
      }

      const [pgLiteRemote, pgRemote] = await Promise.all([
        dispatchToolCall(pglite, 'get_ingest_log', { limit: 50 }, REMOTE_HTTP),
        dispatchToolCall(pgEngine, 'get_ingest_log', { limit: 50 }, REMOTE_HTTP),
      ]);
      expect(pgLiteRemote.isError ?? false).toBe(false);
      expect(pgRemote.isError ?? false).toBe(false);

      const pgLiteRemoteRefs = parseToolJson<IngestLogRow[]>(pgLiteRemote).map(r => r.source_ref).sort();
      const pgRemoteRefs = parseToolJson<IngestLogRow[]>(pgRemote).map(r => r.source_ref).sort();
      expect(pgLiteRemoteRefs).toEqual(pgRemoteRefs);
      expect(pgLiteRemoteRefs).toEqual(expect.arrayContaining(['valid-open', 'valid-empty', 'valid-numeric-slug']));
      expect(pgLiteRemoteRefs).not.toContain('valid-private');

      const [pgLiteLocal, pgLocal] = await Promise.all([
        dispatchToolCall(pglite, 'get_ingest_log', { limit: 50 }, LOCAL_OPTS),
        dispatchToolCall(pgEngine, 'get_ingest_log', { limit: 50 }, LOCAL_OPTS),
      ]);
      expect(pgLiteLocal.isError ?? false).toBe(false);
      expect(pgLocal.isError ?? false).toBe(false);
      const pgLiteLocalRefs = parseToolJson<IngestLogRow[]>(pgLiteLocal).map(r => r.source_ref).sort();
      const pgLocalRefs = parseToolJson<IngestLogRow[]>(pgLocal).map(r => r.source_ref).sort();
      expect(pgLiteLocalRefs).toEqual(pgLocalRefs);
    });
  });
}
