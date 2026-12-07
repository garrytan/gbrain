/**
 * #11217: `trust claim-sources --relower` lowers child rows the managed sync imported when they sit above their page.
 * PGLite, and Postgres when DATABASE_URL is set. Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { recordSourceClaims } from '../src/core/trust/claim.ts';
import { relowerClaimedRows } from '../src/core/trust/backfill.ts';
import { withTrustBackfill } from '../src/core/persistence/context.ts';
import { WRITE_GATE_SCAN_BASELINE_KEY } from '../src/core/write-gate-schema.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

for (const kind of testBackends()) {
  describe(`#11217 relower covers managed-sync child rows (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { const pglite = new PGLiteEngine(); await pglite.connect({}); await pglite.initSchema(); engine = pglite; close = () => pglite.disconnect(); }
      await engine.executeRaw('UPDATE config SET value = $2 WHERE key = $1', [WRITE_GATE_SCAN_BASELINE_KEY,
        JSON.stringify({ detector_version: 0, until: { pages: 1e12, facts: 1e12, takes: 1e12, timeline_entries: 1e12 } })]);
    }, 120_000);
    afterAll(async () => { await close(); });

    test('a sync-written fact above its tool_observed page is lowered; one with an owner decision is not', async () => {
      await engine.executeRaw(`INSERT INTO sources(id, name, local_path) VALUES('own', 'own', '/home/alice-example/notes')`);
      const [page] = await engine.executeRaw<{ id: number }>(`INSERT INTO pages(slug, type, title, compiled_truth, source_id)
        VALUES('notes/a', 'note', 'A', 'Body.', 'own') RETURNING id`);
      const fact = async (n: number) => Number((await engine.executeRaw<{ id: number }>(`INSERT INTO facts(source_id, entity_slug, fact, kind, visibility, source, source_markdown_slug, row_num)
        VALUES('own', 'notes/a', 'Claim ' || $1::int::text, 'fact', 'world', 'test', 'notes/a', $1::int) RETURNING id`, [n]))[0]!.id);
      const plain = await fact(1);
      const decided = await fact(2);
      await recordSourceClaims(engine, ['own']);
      await engine.transaction(tx => withTrustBackfill(tx, async () => {
        await tx.executeRaw(`UPDATE pages SET trust_tier = 'tool_observed', write_origin = '{"channel":"trust_relower"}'::jsonb WHERE id = $1`, [page!.id]);
        await tx.executeRaw(`UPDATE facts SET trust_tier = 'operator_curated', write_origin = '{"channel":"managed_sync_import"}'::jsonb WHERE id = $1`, [plain]);
        await tx.executeRaw(`UPDATE facts SET trust_tier = 'operator_curated', write_origin = '{"channel":"managed_sync_import","owner_decision":{"tier":"operator_curated"}}'::jsonb WHERE id = $1`, [decided]);
      }));
      const preview = await relowerClaimedRows(engine, { dryRun: true });
      expect(preview.rows).toBe(1);
      expect((await relowerClaimedRows(engine)).rows).toBe(1);
      const tiers = await engine.executeRaw<{ id: number; trust_tier: string }>('SELECT id, trust_tier FROM facts WHERE id = ANY($1::bigint[]) ORDER BY id', [[plain, decided]]);
      expect(tiers.map(r => r.trust_tier)).toEqual(['tool_observed', 'operator_curated']);
    }, 120_000);
  });
}
