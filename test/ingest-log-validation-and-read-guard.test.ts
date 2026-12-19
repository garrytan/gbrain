/**
 * #12234: log_ingest rejects non-string or blank entries in pages_updated with
 * invalid_params (storing nothing), and remote get_ingest_log stays resilient
 * (failing closed on pre-existing malformed rows without throwing internal_error)
 * on both PGLite and PostgreSQL.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { resetStrictParamsModeCache } from '../src/mcp/validate-params.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

function parsePayload(res: { content: Array<{ text: string }> }): unknown {
  const raw = res.content[0]?.text ?? '';
  return JSON.parse(raw.split('\n_META_HOT')[0]);
}

const logIngestOp = operationsByName['log_ingest']!;

for (const backend of testBackends()) {
  describe(`[${backend}] #12234 log_ingest pages_updated validation and get_ingest_log read resilience`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;

    const remoteStdio = { remote: true as const, transport: 'stdio' as const, sourceId: 'default' };
    const remoteHttp = { remote: true as const, transport: 'http' as const, sourceId: 'default' };
    const localOpts = { remote: false as const, sourceId: 'default' };

    beforeAll(async () => {
      if (backend === 'postgres') {
        ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      } else {
        engine = new PGLiteEngine();
        await engine.connect({});
        await engine.initSchema();
        close = () => engine.disconnect();
      }
      __resetPrivateVisibilityCacheForTests();
      resetStrictParamsModeCache();

      await engine.putPage('notes/alpha-example', {
        type: 'note',
        title: 'Alpha Example',
        compiled_truth: 'Readable public note.',
        timeline: '',
        frontmatter: {},
      });
      await engine.putPage('notes/private-example', {
        type: 'note',
        title: 'Private Example',
        compiled_truth: 'Restricted private note.',
        timeline: '',
        frontmatter: { visibility: 'private' },
      });
    }, 120_000);

    beforeEach(async () => {
      __resetPrivateVisibilityCacheForTests();
      resetStrictParamsModeCache();
      await engine.executeRaw('DELETE FROM ingest_log');
    });

    afterAll(async () => {
      __resetPrivateVisibilityCacheForTests();
      resetStrictParamsModeCache();
      await close?.();
    });

    test('log_ingest accepts valid non-empty string slugs and empty array, and remote get_ingest_log returns them', async () => {
      const valid = await dispatchToolCall(engine, 'log_ingest', {
        source_type: 'meeting',
        source_ref: 'meeting-valid-1',
        pages_updated: ['notes/alpha-example'],
        summary: 'Updated alpha note',
      }, remoteStdio);
      expect(valid.isError ?? false).toBe(false);
      expect(parsePayload(valid)).toEqual({ status: 'ok' });

      const empty = await dispatchToolCall(engine, 'log_ingest', {
        source_type: 'note',
        source_ref: 'meeting-empty-pages',
        pages_updated: [],
        summary: 'No page slugs changed',
      }, remoteHttp);
      expect(empty.isError ?? false).toBe(false);
      expect(parsePayload(empty)).toEqual({ status: 'ok' });

      const readRes = await dispatchToolCall(engine, 'get_ingest_log', { limit: 10 }, remoteStdio);
      expect(readRes.isError ?? false).toBe(false);
      const rows = parsePayload(readRes) as Array<{ source_ref: string; pages_updated: string[] }>;
      expect(rows.map(r => r.source_ref)).toEqual(['meeting-empty-pages', 'meeting-valid-1']);
      expect(rows[1]!.pages_updated).toEqual(['notes/alpha-example']);
    });

    test('log_ingest rejects non-string and blank pages_updated entries with invalid_params and stores nothing', async () => {
      await dispatchToolCall(engine, 'log_ingest', {
        source_type: 'meeting',
        source_ref: 'meeting-baseline',
        pages_updated: ['notes/alpha-example'],
        summary: 'Baseline readable row',
      }, remoteStdio);

      const badCases: Array<{ label: string; pages_updated: unknown; sentinel?: string }> = [
        { label: 'page object entry', pages_updated: [{ slug: 'notes/alpha-example', secret: 'canary-obj-val' }], sentinel: 'canary-obj-val' },
        { label: 'number entry', pages_updated: [12345], sentinel: '12345' },
        { label: 'null entry', pages_updated: [null] },
        { label: 'boolean entry', pages_updated: [true] },
        { label: 'nested array entry', pages_updated: [['notes/alpha-example']] },
        { label: 'mixed valid and object', pages_updated: ['notes/alpha-example', { slug: 'notes/beta-example' }], sentinel: 'notes/beta-example' },
        { label: 'empty string entry', pages_updated: [''] },
        { label: 'whitespace-only string entry', pages_updated: ['   \t\n  '] },
        { label: 'mixed valid and empty string', pages_updated: ['notes/alpha-example', ''] },
      ];

      for (const tc of badCases) {
        for (const opts of [remoteStdio, remoteHttp, localOpts]) {
          const res = await dispatchToolCall(engine, 'log_ingest', {
            source_type: 'meeting',
            source_ref: `bad-${tc.label}`,
            pages_updated: tc.pages_updated,
            summary: `Should be rejected: ${tc.label}`,
          }, opts);
          expect({ label: tc.label, isError: res.isError }).toEqual({ label: tc.label, isError: true });
          const body = parsePayload(res) as { code?: string; error?: string; message?: string };
          expect(body.code ?? body.error).toBe('invalid_params');
          if (tc.sentinel) {
            expect(body.message ?? '').not.toContain(tc.sentinel);
          }
        }
      }

      // dry_run must also refuse invalid pages_updated rather than claiming success
      const dryRes = await dispatchToolCall(engine, 'log_ingest', {
        source_type: 'meeting',
        source_ref: 'bad-dry-run',
        pages_updated: [{ slug: 'notes/alpha-example' }],
        summary: 'Dry run bad entry',
        dry_run: true,
      }, remoteStdio);
      expect(dryRes.isError).toBe(true);
      expect((parsePayload(dryRes) as { code?: string; error?: string }).code).toBe('invalid_params');

      // Direct handler invocation (bypassing MCP validateParams) must reject sparse arrays & non-arrays too
      const directCtx = {
        engine,
        config: {} as never,
        logger: { info() {}, warn() {}, error() {} },
        dryRun: false,
        remote: true,
        transport: 'stdio',
        sourceId: 'default',
      } as unknown as OperationContext;
      const sparse = new Array<unknown>(1);
      for (const directBad of [sparse, { slug: 'notes/alpha-example' }, 'notes/alpha-example', null, undefined]) {
        await expect(
          logIngestOp.handler(directCtx, {
            source_type: 'meeting',
            source_ref: 'direct-bad',
            pages_updated: directBad,
            summary: 'Direct bad call',
          }),
        ).rejects.toMatchObject({ code: 'invalid_params' });
      }

      // Only the baseline row exists in ingest_log; none of the rejected calls wrote anything
      const stored = await engine.getIngestLog({ limit: 50 });
      expect(stored.map(r => r.source_ref)).toEqual(['meeting-baseline']);

      // Subsequent remote reads (default and limit: 1) continue returning the baseline row on both backends
      const readAll = await dispatchToolCall(engine, 'get_ingest_log', {}, remoteStdio);
      expect(readAll.isError ?? false).toBe(false);
      expect((parsePayload(readAll) as Array<{ source_ref: string }>).map(r => r.source_ref)).toEqual(['meeting-baseline']);

      const readOne = await dispatchToolCall(engine, 'get_ingest_log', { limit: 1 }, remoteStdio);
      expect(readOne.isError ?? false).toBe(false);
      expect((parsePayload(readOne) as Array<{ source_ref: string }>).map(r => r.source_ref)).toEqual(['meeting-baseline']);
    });

    test('remote get_ingest_log fails closed on pre-existing malformed rows without throwing internal_error', async () => {
      // Seed one valid readable row first
      await engine.logIngest({
        source_id: 'default',
        source_type: 'meeting',
        source_ref: 'meeting-good-older',
        pages_updated: ['notes/alpha-example'],
        summary: 'Valid older row',
      });

      // Simulate pre-existing malformed rows written before validation or via raw SQL
      const malformedRows: Array<{ ref: string; sqlExpr: string; canary: string }> = [
        { ref: 'poison-object-item', sqlExpr: `'[{"slug":"notes/alpha-example"}]'::jsonb`, canary: 'canary-poison-obj' },
        { ref: 'poison-number-item', sqlExpr: `'[123]'::jsonb`, canary: 'canary-poison-num' },
        { ref: 'poison-null-item', sqlExpr: `'[null]'::jsonb`, canary: 'canary-poison-null-item' },
        { ref: 'poison-mixed-private-obj', sqlExpr: `'["notes/alpha-example",{"slug":"notes/private-example"}]'::jsonb`, canary: 'canary-poison-mixed-priv' },
        { ref: 'poison-empty-string', sqlExpr: `'[""]'::jsonb`, canary: 'canary-poison-empty-str' },
        { ref: 'poison-non-array-obj', sqlExpr: `'{"slug":"notes/alpha-example"}'::jsonb`, canary: 'canary-poison-non-array-obj' },
        { ref: 'poison-double-encoded-str', sqlExpr: `to_jsonb('["notes/private-example"]'::text)`, canary: 'canary-poison-double-enc' },
        { ref: 'poison-jsonb-null', sqlExpr: `'null'::jsonb`, canary: 'canary-poison-jsonb-null' },
      ];

      for (const row of malformedRows) {
        await engine.executeRaw(
          `INSERT INTO ingest_log (source_id, source_type, source_ref, pages_updated, summary)
           VALUES ('default', 'meeting', $1, ${row.sqlExpr}, $2)`,
          [row.ref, row.canary],
        );
      }

      // Also seed a newest object-in-array poison row so limit: 1 hits it directly
      await engine.executeRaw(
        `INSERT INTO ingest_log (source_id, source_type, source_ref, pages_updated, summary)
         VALUES ('default', 'meeting', 'poison-newest-object', '[{"slug":"notes/alpha-example"}]'::jsonb, 'canary-poison-newest')`,
      );

      for (const opts of [remoteStdio, remoteHttp]) {
        // Default window covers all rows: must NOT throw internal_error, must return ONLY the valid row,
        // and must NOT leak any malformed row's summary.
        const allRes = await dispatchToolCall(engine, 'get_ingest_log', { limit: 20 }, opts);
        expect(allRes.isError ?? false).toBe(false);
        const allRows = parsePayload(allRes) as Array<{ source_ref: string; summary: string }>;
        expect(allRows.map(r => r.source_ref)).toEqual(['meeting-good-older']);
        const rawText = allRes.content[0]?.text ?? '';
        for (const row of malformedRows) {
          expect(rawText).not.toContain(row.canary);
        }
        expect(rawText).not.toContain('canary-poison-newest');

        // limit: 1 starts on the newest poison row and reads past the dropped rows to the valid one: must NOT throw
        // internal_error, must NOT leak a malformed row, and returns the same row on both backends
        const oneRes = await dispatchToolCall(engine, 'get_ingest_log', { limit: 1 }, opts);
        expect(oneRes.isError ?? false).toBe(false);
        expect((parsePayload(oneRes) as Array<{ source_ref: string }>).map(r => r.source_ref)).toEqual(['meeting-good-older']);
        expect(oneRes.content[0]?.text ?? '').not.toContain('canary-poison-newest');
      }

      // Local operator (remote: false) still sees all rows for diagnostics/inspection
      const localRes = await dispatchToolCall(engine, 'get_ingest_log', { limit: 20 }, localOpts);
      expect(localRes.isError ?? false).toBe(false);
      const localRows = parsePayload(localRes) as Array<{ source_ref: string }>;
      expect(localRows.length).toBe(1 + malformedRows.length + 1);
      expect(localRows[0]!.source_ref).toBe('poison-newest-object');
    });

    test('isolated legacy object-in-pages_updated row does not poison PGLite or diverge from Postgres', async () => {
      await engine.logIngest({
        source_id: 'default',
        source_type: 'meeting',
        source_ref: 'meeting-1',
        pages_updated: ['notes/alpha-example'],
        summary: 'one page',
      });
      await engine.executeRaw(
        `INSERT INTO ingest_log (source_id, source_type, source_ref, pages_updated, summary)
         VALUES ('default', 'meeting', 'meeting-2', '[{"slug":"notes/alpha-example"}]'::jsonb, 'objects')`,
      );

      const defaultRead = await dispatchToolCall(engine, 'get_ingest_log', {}, remoteStdio);
      expect(defaultRead.isError ?? false).toBe(false);
      expect((parsePayload(defaultRead) as Array<{ source_ref: string }>).map(r => r.source_ref)).toEqual(['meeting-1']);

      const limitOneRead = await dispatchToolCall(engine, 'get_ingest_log', { limit: 1 }, remoteStdio);
      expect(limitOneRead.isError ?? false).toBe(false);
      expect((parsePayload(limitOneRead) as Array<{ source_ref: string }>).map(r => r.source_ref)).toEqual(['meeting-1']);
    });
  });
}
