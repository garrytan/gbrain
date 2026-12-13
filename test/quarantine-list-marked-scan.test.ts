/**
 * quarantine_list / `gbrain quarantine list` read every page (bodies included) and tested the frontmatter in
 * TypeScript, newest first, up to max_scan pages: on a brain larger than max_scan an older quarantined page was never
 * listed. On a 60k-page Postgres brain the default call missed the oldest quarantined page (389 ms, truncated) that
 * `frontmatter ?| keys` finds in 1 ms through idx_pages_frontmatter.
 *
 * Protects: Postgres and PGLite read only pages that carry a marker key, without bodies, so a quarantined page older
 * than max_scan newer pages is listed and a content flag is still optional; the Rust store keeps the full scan
 * (it has neither option). Fails when the scan reads every page again.
 * PGLite always, Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { collectQuarantineRows } from '../src/commands/quarantine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import type { PageFilters } from '../src/core/types.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const PAGES = 60;
/** Own source: the Postgres test database is shared, and other suites leave quarantined pages in default. */
const SRC = 'qscan-example';
const MARK = { reason: 'instruction_like', detail: 'example', assessed_at: '2026-01-01T00:00:00Z' };

for (const backend of testBackends()) {
  describe(`${backend}: the quarantine scan reads only marked pages`, () => {
    let engine: BrainEngine;

    beforeAll(async () => {
      if (backend === 'postgres') {
        const pg = new PostgresEngine();
        await pg.connect({ database_url: requirePostgresTestDatabase() });
        engine = pg;
      } else {
        const lite = new PGLiteEngine();
        await lite.connect({});
        engine = lite;
      }
      await engine.initSchema();
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [SRC]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [SRC]);
      // Page n is n minutes old: qscan-60 is the oldest.
      await engine.executeRaw(
        `INSERT INTO pages (source_id, slug, type, title, compiled_truth, frontmatter, updated_at)
         SELECT $2, 'notes/qscan-' || n, 'note', 'Scan ' || n, 'Body ' || n, '{}'::jsonb, now() - n * interval '1 minute'
           FROM generate_series(1, $1::int) n`, [PAGES, SRC]);
      await engine.executeRaw(`UPDATE pages SET frontmatter = jsonb_build_object('quarantine', $1::text::jsonb) WHERE source_id = $2 AND slug = 'notes/qscan-${PAGES}'`, [JSON.stringify(MARK), SRC]);
      await engine.executeRaw(`UPDATE pages SET frontmatter = jsonb_build_object('content_flag', $1::text::jsonb) WHERE source_id = $2 AND slug = 'notes/qscan-30'`, [JSON.stringify(MARK), SRC]);
      // A key with a null value is not a marker: rowFor still decides.
      await engine.executeRaw(`UPDATE pages SET frontmatter = '{"quarantine": null}'::jsonb WHERE source_id = $1 AND slug = 'notes/qscan-20'`, [SRC]);
    });
    afterAll(async () => {
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [SRC]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [SRC]);
      await engine.disconnect();
    });

    test('a quarantined page older than max_scan newer pages is listed', async () => {
      const out = await collectQuarantineRows(engine, { maxScan: 10, sourceId: SRC });
      expect(out.rows.map(r => r.slug)).toEqual([`notes/qscan-${PAGES}`]);
      expect(out.rows[0]!.marker).toBe('quarantine');
      expect(out.truncated).toBe(false);
    });

    test('content flags stay opt-in and come back newest first', async () => {
      const out = await collectQuarantineRows(engine, { includeFlagged: true, sourceId: SRC });
      expect(out.rows.map(r => `${r.marker}:${r.slug}`)).toEqual(['content_flag:notes/qscan-30', `quarantine:notes/qscan-${PAGES}`]);
    });

    test('quarantine_list with max_scan 10 finds it over MCP', async () => {
      const res = await dispatchToolCall(engine, 'quarantine_list', { max_scan: 10 }, { remote: false, transport: 'stdio', sourceId: SRC } as never);
      expect(res.isError).toBeFalsy();
      expect((res.content[0] as { text: string }).text).toContain(`notes/qscan-${PAGES}`);
    });
  });
}

describe('the Rust store keeps the full scan', () => {
  test('no marker filter or body omission is sent to an engine without them', async () => {
    const seen: PageFilters[] = [];
    const fake = { kind: 'rust', listPages: async (f: PageFilters) => { seen.push(f); return []; } } as unknown as BrainEngine;
    await collectQuarantineRows(fake, {});
    expect(seen).toHaveLength(1);
    expect(seen[0]!.frontmatterHasAny).toBeUndefined();
    expect(seen[0]!.omitBodies).toBeUndefined();
  });
});
