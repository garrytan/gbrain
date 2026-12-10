/**
 * GST-6193 / #11395 & #11397:
 *  - #11395: buildIndexOnline must keep migrations pending when Postgres reports
 *    an invalid index still being built by another session, while opting-in
 *    callers (reportBuilding: true) can still observe 'building'.
 *  - #11397: v333 hold_page_id groups identical holds by full equality tuple
 *    before choosing a keeper, so differing earliest holds do not split later
 *    identical sightings.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { runMigrations } from '../src/core/migrate.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { buildIndexOnline } from '../src/core/schema-migrations/helpers.ts';
import { v257 } from '../src/core/schema-migrations/v257-pages-live-origin-key.ts';
import { v267 } from '../src/core/schema-migrations/v267-pages-title-search-index.ts';
import { v316 } from '../src/core/schema-migrations/v316-pages-source-type-index.ts';

describe('#11395 unfinished concurrent index builds keep migrations pending', () => {
  function pgCatalogEngine(state: { valid: boolean; building: boolean }): BrainEngine {
    return {
      kind: 'postgres',
      executeRaw: async (sql: string) => {
        if (sql.includes('pg_stat_progress_create_index')) return [state];
        return [];
      },
    } as unknown as BrainEngine;
  }

  test('v267 and sibling buildIndexOnline migrations throw while index is building and pass when valid', async () => {
    const building = pgCatalogEngine({ valid: false, building: true });
    const valid = pgCatalogEngine({ valid: true, building: false });

    await expect(v267.handler!(building)).rejects.toThrow(/being built by another session/);
    await expect(v316.handler!(building)).rejects.toThrow(/being built by another session/);
    await expect(v257.handler!(building)).rejects.toThrow(/being built by another session/);

    await expect(v267.handler!(valid)).resolves.toBeUndefined();
    await expect(v316.handler!(valid)).resolves.toBeUndefined();
  });

  test('buildIndexOnline still returns building when reportBuilding is explicitly opted in', async () => {
    const building = pgCatalogEngine({ valid: false, building: true });
    const outcome = await buildIndexOnline(
      building,
      267,
      { name: 'idx_pages_title_search', table: 'pages', sql: 'CREATE INDEX idx_pages_title_search ON pages (id)' },
      { reportBuilding: true },
    );
    expect(outcome).toBe('building');
  });

  test('v257 does not drop a competing session index build even if origin twins appear concurrently', async () => {
    let twinCalls = 0;
    const dropped: string[] = [];
    const engine = {
      kind: 'postgres',
      executeRaw: async (sql: string) => {
        if (sql.includes('pg_stat_progress_create_index')) return [{ valid: false, building: true }];
        if (sql.includes('GROUP BY source_id, origin_key')) {
          twinCalls += 1;
          return twinCalls === 1 ? [] : [{ source_id: 'default', groups: 1, twins: 2 }];
        }
        return [];
      },
      withReservedConnection: async (fn: (conn: { executeRaw: (sql: string) => Promise<unknown[]> }) => Promise<void>) => {
        await fn({
          executeRaw: async (sql: string) => {
            dropped.push(sql);
            return [];
          },
        });
      },
    } as unknown as BrainEngine;

    await expect(v257.handler!(engine)).rejects.toThrow(/being built by another session/);
    expect(dropped).toEqual([]);
  });
});

describe('#11397 v333 hold_page_id merges identical holds even when earliest differs', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 60_000);

  afterAll(async () => {
    await engine.disconnect();
  });

  test('later identical holds merge under the earlier twin when the earliest page hold differs', async () => {
    const sourceId = `s${randomUUID().replace(/-/g, '').slice(0, 14)}`;
    await engine.executeRaw("INSERT INTO sources(id,name,config) VALUES($1,$1,'{}')", [sourceId]);
    await engine.putPage(
      'notes/target-page',
      { type: 'note', title: 'Target Page', compiled_truth: '# Target', timeline: '' },
      { sourceId },
    );

    await engine.executeRaw('ALTER TABLE write_gate_holds DROP COLUMN IF EXISTS page_id');
    await engine.executeRaw('ALTER TABLE write_gate_holds DROP COLUMN IF EXISTS page_candidates');
    await engine.executeRaw('DROP INDEX IF EXISTS write_gate_holds_bound_dedupe_idx');
    await engine.executeRaw('DROP INDEX IF EXISTS write_gate_holds_unbound_dedupe_idx');
    await engine.executeRaw('DROP INDEX IF EXISTS write_gate_holds_page_idx');
    await engine.executeRaw('DROP INDEX IF EXISTS write_gate_holds_dedupe_idx');
    await engine.executeRaw(
      'CREATE UNIQUE INDEX write_gate_holds_dedupe_idx ON write_gate_holds (source_id, slug, fingerprint, detector_version)',
    );
    await engine.setConfig('version', '332');

    const seeds = [
      { slug: 'notes/old-1', status: 'released', seen: 1, daysAgo: 10 },
      { slug: 'notes/old-2', status: 'held', seen: 2, daysAgo: 5 },
      { slug: 'notes/old-3', status: 'held', seen: 3, daysAgo: 1 },
    ] as const;

    const insertedIds: number[] = [];
    for (const s of seeds) {
      await engine.executeRaw(
        'INSERT INTO slug_aliases(source_id, alias_slug, canonical_slug) VALUES ($1,$2,$3)',
        [sourceId, s.slug, 'notes/target-page'],
      );
      const [row] = await engine.executeRaw<{ id: string }>(
        `INSERT INTO write_gate_holds (kind, source_id, slug, fingerprint, detector_version, tier, payload, status, seen_count, last_seen_at)
         VALUES ('fact', $1, $2, 'fp-shared', 2, 'external_untrusted', '{"fact":"same-claim"}'::jsonb, $3, $4, now() - make_interval(days => $5))
         RETURNING id::text AS id`,
        [sourceId, s.slug, s.status, s.seen, s.daysAgo],
      );
      insertedIds.push(Number(row!.id));
      await engine.executeRaw(
        `INSERT INTO write_gate_receipts (target_table, target_id, source_id, content_hash, tier, detector_version, verdict)
         VALUES ('write_gate_holds', $1, $2, 'hash-1', 'external_untrusted', 2, 'quarantine')`,
        [row!.id, sourceId],
      );
    }

    await runMigrations(engine);

    const rows = await engine.executeRaw<{
      id: string;
      slug: string;
      status: string;
      seen_count: number;
      page_id: string | null;
      page_candidates: string[] | null;
    }>(
      'SELECT id::text, slug, status, seen_count, page_id::text, page_candidates::text[] FROM write_gate_holds WHERE source_id=$1 ORDER BY id',
      [sourceId],
    );

    expect(
      rows.map((r) => ({
        slug: r.slug,
        status: r.status,
        seen_count: Number(r.seen_count),
        hasPageId: r.page_id !== null,
        hasCandidates: Array.isArray(r.page_candidates) && r.page_candidates.length === 1,
      })),
    ).toEqual([
      { slug: 'notes/old-1', status: 'released', seen_count: 1, hasPageId: true, hasCandidates: false },
      { slug: 'notes/old-2', status: 'held', seen_count: 5, hasPageId: false, hasCandidates: true },
    ]);

    // Merged twin's receipt was removed while surviving rows keep theirs.
    const receipts = await engine.executeRaw<{ target_id: string }>(
      "SELECT target_id FROM write_gate_receipts WHERE source_id=$1 AND target_table='write_gate_holds' ORDER BY target_id",
      [sourceId],
    );
    expect(receipts.map((r) => Number(r.target_id)).sort((a, b) => a - b)).toEqual([insertedIds[0]!, insertedIds[1]!]);
  }, 60_000);

  test('two released holds with distinct decided_by audit trails are kept separate with both receipts', async () => {
    const sourceId = `s${randomUUID().replace(/-/g, '').slice(0, 14)}`;
    await engine.executeRaw("INSERT INTO sources(id,name,config) VALUES($1,$1,'{}')", [sourceId]);
    await engine.putPage(
      'notes/audit-page',
      { type: 'note', title: 'Audit Page', compiled_truth: '# Audit', timeline: '' },
      { sourceId },
    );

    await engine.executeRaw('ALTER TABLE write_gate_holds DROP COLUMN IF EXISTS page_id');
    await engine.executeRaw('ALTER TABLE write_gate_holds DROP COLUMN IF EXISTS page_candidates');
    await engine.executeRaw('DROP INDEX IF EXISTS write_gate_holds_bound_dedupe_idx');
    await engine.executeRaw('DROP INDEX IF EXISTS write_gate_holds_unbound_dedupe_idx');
    await engine.executeRaw('DROP INDEX IF EXISTS write_gate_holds_page_idx');
    await engine.executeRaw('DROP INDEX IF EXISTS write_gate_holds_dedupe_idx');
    await engine.executeRaw(
      'CREATE UNIQUE INDEX write_gate_holds_dedupe_idx ON write_gate_holds (source_id, slug, fingerprint, detector_version)',
    );
    await engine.setConfig('version', '332');

    const decisions = [
      { slug: 'notes/audit-1', status: 'held', decidedBy: null, daysAgo: 10 },
      { slug: 'notes/audit-2', status: 'released', decidedBy: 'alice-example', daysAgo: 5 },
      { slug: 'notes/audit-3', status: 'released', decidedBy: 'bob-example', daysAgo: 1 },
    ] as const;

    const ids: number[] = [];
    for (const d of decisions) {
      await engine.executeRaw(
        'INSERT INTO slug_aliases(source_id, alias_slug, canonical_slug) VALUES ($1,$2,$3)',
        [sourceId, d.slug, 'notes/audit-page'],
      );
      const [row] = await engine.executeRaw<{ id: string }>(
        `INSERT INTO write_gate_holds (kind, source_id, slug, fingerprint, detector_version, tier, payload, status, decided_by, decided_at, seen_count, last_seen_at)
         VALUES ('fact', $1, $2, 'fp-audit', 2, 'external_untrusted', '{"fact":"same-claim"}'::jsonb, $3, $4::text, CASE WHEN $4::text IS NULL THEN NULL ELSE now() - make_interval(days => $5) END, 1, now() - make_interval(days => $5))
         RETURNING id::text AS id`,
        [sourceId, d.slug, d.status, d.decidedBy, d.daysAgo],
      );
      ids.push(Number(row!.id));
      await engine.executeRaw(
        `INSERT INTO write_gate_receipts (target_table, target_id, source_id, content_hash, tier, detector_version, verdict)
         VALUES ('write_gate_holds', $1, $2, 'hash-audit', 'external_untrusted', 2, 'quarantine')`,
        [row!.id, sourceId],
      );
    }

    await runMigrations(engine);

    const rows = await engine.executeRaw<{ id: string; decided_by: string | null }>(
      'SELECT id::text, decided_by FROM write_gate_holds WHERE source_id=$1 ORDER BY id',
      [sourceId],
    );
    expect(rows.map((r) => r.decided_by)).toEqual([null, 'alice-example', 'bob-example']);

    const receipts = await engine.executeRaw<{ target_id: string }>(
      "SELECT target_id FROM write_gate_receipts WHERE source_id=$1 AND target_table='write_gate_holds' ORDER BY target_id",
      [sourceId],
    );
    expect(receipts.map((r) => Number(r.target_id)).sort((a, b) => a - b)).toEqual(ids);
  }, 60_000);
});
