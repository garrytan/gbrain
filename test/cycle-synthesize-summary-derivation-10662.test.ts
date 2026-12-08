/**
 * #10662: a managed maintenance pass re-collects every completed synthesis child, so the day's summary can count more
 * than DERIVATION_EDGE_LIMIT pages. Its input edges used to be every counted page, and the write threw RangeError
 * (`A derivation records at most 10000 inputs.`) on every pass, which failed the synthesize phase until it backed off.
 * The summary's edges are now the pages it lists; its tier is still the least trusted page it counts. PGLite; Postgres
 * when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { __testing } from '../src/core/cycle/synthesize.ts';
import { DERIVATION_EDGE_LIMIT } from '../src/core/facts/derivation-inputs.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

type SummaryWriter = (engine: BrainEngine, brainDir: string, summarySlug: string, summaryDate: string, writtenSlugs: string[],
  childOutcomes: Array<{ jobId: number; status: string }>, sourceId?: string) => Promise<void>;
const writeSummaryPage = (__testing as unknown as { writeSummaryPage: SummaryWriter }).writeSummaryPage;

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  describe(`dream summary derivation edges (#10662, ${backend})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    const brainDir = mkdtempSync(join(tmpdir(), 'gbrain-summary-10662-'));
    beforeAll(async () => {
      if (databaseUrl) ({ engine, close } = await isolatedPersistencePostgres(databaseUrl));
      else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
        close = () => pglite.disconnect();
      }
    }, 120_000);
    afterAll(async () => {
      await close?.();
      rmSync(brainDir, { recursive: true, force: true });
    });

    test('a summary counting more pages than the edge limit is written, edges only its listed pages, and keeps the lowest tier', async () => {
      const summarySlug = 'dream-cycle-summaries/2026-11-28';
      const listed = 'wiki/originals/ideas/aaa-listed-example';
      const unlisted = 'wiki/originals/ideas/zzz-unlisted-example';
      await engine.putPage(listed, { type: 'note', title: 'Listed example', compiled_truth: 'A listed output.' });
      await engine.putPage(unlisted, { type: 'note', title: 'Unlisted example', compiled_truth: 'An unlisted output.' });
      await engine.executeRaw(`UPDATE pages SET trust_tier='external_untrusted' WHERE source_id='default' AND slug=$1`, [unlisted]);
      const counted = [listed, unlisted, ...Array.from({ length: DERIVATION_EDGE_LIMIT }, (_, i) => `wiki/originals/ideas/m-${String(i).padStart(5, '0')}`)];

      await writeSummaryPage(engine, brainDir, summarySlug, '2026-11-28', counted, [{ jobId: 1, status: 'completed' }]);

      const [summary] = await engine.executeRaw<{ id: number; trust_tier: string; compiled_truth: string }>(
        "SELECT id, trust_tier::text AS trust_tier, compiled_truth FROM pages WHERE source_id='default' AND slug=$1 AND deleted_at IS NULL", [summarySlug]);
      expect(summary).toBeDefined();
      expect(summary!.compiled_truth).toContain(`**Pages written:** ${counted.length}.`);
      const edges = await engine.executeRaw<{ input_id: string }>(
        "SELECT input_id FROM derivation_inputs WHERE derived_table='pages' AND derived_id=$1 ORDER BY input_id", [String(summary!.id)]);
      const linked = [...summary!.compiled_truth.matchAll(/^- \[\[([^\]]+)\]\]$/gm)].map(m => m[1]);
      expect(linked.length).toBe(20);
      expect(edges.length).toBe(linked.length);
      const [listedRow] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE source_id='default' AND slug=$1", [listed]);
      expect(edges.map(e => e.input_id)).toContain(String(listedRow!.id));
      expect(summary!.trust_tier).toBe('external_untrusted');
    }, 120_000);
  });
}
