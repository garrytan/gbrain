/**
 * #13003, #12746: carryPageTakes row by row: numbering against the live fence, duplicate merges, lineage, owner-only marks,
 * purges, and a login row-level security limits.
 *
 * Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { movePageIdReferences } from '../src/core/page-state/rename-alias.ts';
import { carryPageTakes } from '../src/core/page-state/carry-page-takes.ts';
import { maintenanceTransaction } from '../src/core/persistence/attribution.ts';
import { withTrustPromotion, withWriteTrust } from '../src/core/persistence/context.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { mergeTwinInto, twinMergeConflicts } from '../src/core/persistence/twin-merge.ts';
import { extractTakesFromDb } from '../src/core/cycle/extract-takes.ts';
import { TAKES_FENCE_BEGIN, TAKES_FENCE_END } from '../src/core/takes-fence.ts';
import { rederiveHiddenSql, activationSuppressedSql } from '../src/core/eligibility/sql.ts';
import { readTrustGeneration } from '../src/core/eligibility/generation.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { testBackends } from './helpers/test-backends.ts';

for (const kind of testBackends()) {
  describe(`carryPageTakes (${kind})`, () => {
    let engine: BrainEngine;
    let close: (() => Promise<void>) | undefined;

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
    }, 120_000);

    afterAll(async () => {
      if (engine) await disposePersistenceConsumer(engine);
      if (close) await close();
      else if (engine) await engine.disconnect();
    });

    test('movePageIdReferences reconciles colliding (page_id, row_num), superseded_by, self-citations, exact duplicates, and trust_tier without losing takes', async () => {
      const source = `col-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      await engine.executeRaw("INSERT INTO sources(id,name,config) VALUES($1,$1,'{}')", [source]);
      const fromPage = await engine.putPage('notes/from-example', { type: 'note', title: 'From', compiled_truth: 'From body' }, { sourceId: source });
      const toPage = await engine.putPage('notes/to-example', { type: 'note', title: 'To', compiled_truth: 'To body' }, { sourceId: source });
      const citer = await engine.putPage('notes/citer-example', { type: 'note', title: 'Citer', compiled_truth: 'Citer body' }, { sourceId: source });

      // Seed takes on fromPage with agent_written trust tier
      await engine.transaction(tx => withWriteTrust(tx, { tier: 'agent_written', origin: { channel: 'test:agent' } }, async () => {
        await tx.addTakesBatch([
          { page_id: fromPage.id, row_num: 1, claim: 'Old claim v1', kind: 'take', holder: 'self', weight: 0.5, superseded_by: 2, active: false },
          { page_id: fromPage.id, row_num: 2, claim: 'Old claim v2', kind: 'bet', holder: 'self', weight: 0.8 },
          { page_id: fromPage.id, row_num: 3, claim: 'Shared claim', kind: 'bet', holder: 'self', weight: 0.7 },
        ]);
        await tx.addTakesBatch([
          { page_id: toPage.id, row_num: 1, claim: 'Existing dest take 1', kind: 'take', holder: 'self', weight: 0.6 },
          { page_id: toPage.id, row_num: 2, claim: 'Existing dest take 2', kind: 'take', holder: 'self', weight: 0.6 },
          { page_id: toPage.id, row_num: 3, claim: 'Shared claim', kind: 'bet', holder: 'self', weight: 0.7 },
        ]);
      }));

      const [f1, f2, f3] = (await engine.executeRaw<{ id: number }>('SELECT id FROM takes WHERE page_id=$1 ORDER BY row_num', [fromPage.id])).map(r => Number(r.id));
      const [d1, d2, d3] = (await engine.executeRaw<{ id: number }>('SELECT id FROM takes WHERE page_id=$1 ORDER BY row_num', [toPage.id])).map(r => Number(r.id));

      await engine.resolveTake(fromPage.id, 2, { outcome: true, quality: 'correct', source: 'check', resolvedBy: 'op' });
      await engine.resolveTake(fromPage.id, 3, { outcome: false, quality: 'incorrect', source: 'check', resolvedBy: 'op' });
      await engine.executeRaw("INSERT INTO drift_decisions (take_id, page_id, row_num, recommended_weight, reasoning) VALUES ($1, $2, 1, 0.4, 'old v1 drift')", [f1, fromPage.id]);
      await engine.executeRaw("INSERT INTO take_horizons (take_id, claim_sha256, horizon_date, basis) VALUES ($1, 'h2', '2027-06-01', 'stated'), ($2, 'h3', '2027-07-01', 'stated')", [f2, f3]);
      await engine.executeRaw("INSERT INTO take_domain_assignments (take_id, domain, pack, source) VALUES ($1, 'infra', 'default', 'manual'), ($2, 'shared', 'default', 'manual')", [f2, f3]);
      await engine.executeRaw("INSERT INTO take_grade_cache (take_id, prompt_version, judge_model_id, evidence_signature, verdict, confidence) VALUES ($1, 'v1', 'm1', 's1', 'incorrect', 0.9)", [f3]);
      await engine.executeRaw('INSERT INTO synthesis_evidence (synthesis_page_id, take_page_id, take_row_num, citation_index) VALUES ($1, $2, 1, 1), ($2, $2, 2, 2)', [citer.id, fromPage.id]);

      const fact = await engine.insertFact({ fact: 'Shared claim', entity_slug: 'notes/from-example', source: 'cli:remember' }, { source_id: source });
      await engine.consolidateFact(fact.id, f3!);

      await maintenanceTransaction(engine, tx => movePageIdReferences(tx, fromPage.id, toPage.id));
      // Idempotent second call must be a no-op
      await maintenanceTransaction(engine, tx => movePageIdReferences(tx, fromPage.id, toPage.id));

      // Hard-delete fromPage to trigger ON DELETE CASCADE
      await engine.executeRaw('DELETE FROM pages WHERE id=$1', [fromPage.id]);

      const remaining = await engine.executeRaw<{
        id: number; row_num: number; claim: string; superseded_by: number | null; active: boolean;
        resolved_quality: string | null; trust_tier: string | null;
      }>('SELECT id, row_num, claim, superseded_by, active, resolved_quality, trust_tier FROM takes WHERE page_id=$1 ORDER BY row_num', [toPage.id]);

      // All 5 distinct takes survive: dest 1, 2, merged 3 (with f3's grade!), renumbered f1, renumbered f2
      expect(remaining).toHaveLength(5);
      expect(remaining.find(r => Number(r.id) === d1)?.row_num).toBe(1);
      expect(remaining.find(r => Number(r.id) === d2)?.row_num).toBe(2);
      const merged3 = remaining.find(r => Number(r.id) === d3)!;
      expect(merged3.row_num).toBeGreaterThan(100_000);
      expect(merged3.resolved_quality).toBe('incorrect');

      const moved1 = remaining.find(r => Number(r.id) === f1)!;
      const moved2 = remaining.find(r => Number(r.id) === f2)!;
      expect(moved1.row_num).toBeGreaterThan(3);
      expect(moved2.row_num).toBeGreaterThan(3);
      expect(moved1.superseded_by).toBe(moved2.row_num);
      expect(moved2.resolved_quality).toBe('correct');
      expect(moved2.trust_tier).toBe('agent_written');

      // drift_decisions updated to (toPage.id, moved1.row_num)
      const [dd] = await engine.executeRaw<{ page_id: number; row_num: number }>('SELECT page_id, row_num FROM drift_decisions WHERE take_id=$1', [f1]);
      expect([Number(dd!.page_id), Number(dd!.row_num)]).toEqual([toPage.id, moved1.row_num]);

      // Child rows on both moved f2 AND merged d3 survived
      expect(await engine.executeRaw('SELECT take_id FROM take_horizons WHERE take_id=ANY($1::bigint[])', [[f2, d3]])).toHaveLength(2);
      expect(await engine.executeRaw('SELECT take_id FROM take_domain_assignments WHERE take_id=ANY($1::bigint[])', [[f2, d3]])).toHaveLength(2);
      expect(await engine.executeRaw('SELECT take_id FROM take_grade_cache WHERE take_id=$1', [d3])).toHaveLength(1);
      const [cf] = await engine.executeRaw<{ consolidated_into: number }>('SELECT consolidated_into FROM facts WHERE id=$1', [fact.id]);
      expect(Number(cf!.consolidated_into)).toBe(d3);

      // synthesis_evidence remapped (both external citation AND self-citation!)
      const se = await engine.executeRaw<{ synthesis_page_id: number; take_page_id: number; take_row_num: number }>(
        'SELECT synthesis_page_id, take_page_id, take_row_num FROM synthesis_evidence WHERE synthesis_page_id IN ($1, $2, $3) OR take_page_id IN ($1, $2, $3) ORDER BY citation_index',
        [fromPage.id, toPage.id, citer.id],
      );
      expect(se.map(r => [Number(r.synthesis_page_id), Number(r.take_page_id), Number(r.take_row_num)])).toEqual([
        [citer.id, toPage.id, moved1.row_num],
        [toPage.id, toPage.id, moved2.row_num],
      ]);
    }, 120_000);

    test('carryPageTakes merges cross-trust-tier duplicates at fence row_num keeping higher trust_tier, grades, and citations through extractTakesFromDb', async () => {
      const source = `tier-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      await engine.executeRaw("INSERT INTO sources(id,name,config) VALUES($1,$1,'{}')", [source]);
      const fenceBody = `# Cross Tier\n\n## Takes\n\n${TAKES_FENCE_BEGIN}\n| # | claim | kind | who | weight | since | source |\n|---|-------|------|-----|--------|-------|--------|\n| 1 | Shared bet graded on lower-trust source | bet | self | 0.8 | 2026-01 | notes |\n| 2 | Shared bet user-confirmed on source | bet | self | 0.8 | 2026-01 | notes |\n${TAKES_FENCE_END}\n`;
      const fromPage = await engine.putPage('notes/tier-from', { type: 'note', title: 'Tier From', compiled_truth: fenceBody }, { sourceId: source });
      const toPage = await engine.putPage('notes/tier-to', { type: 'note', title: 'Tier To', compiled_truth: fenceBody }, { sourceId: source });
      const citer = await engine.putPage('notes/tier-citer', { type: 'note', title: 'Tier Citer', compiled_truth: 'Cites row 2' }, { sourceId: source });

      // Row 1: fromPage has graded agent_written, toPage has ungraded operator_curated
      // Row 2: fromPage has graded user_confirmed, toPage has ungraded operator_curated + citation
      await engine.transaction(tx => withWriteTrust(tx, { tier: 'agent_written', origin: { channel: 'test:agent' } }, async () => {
        await tx.addTakesBatch([
          { page_id: fromPage.id, row_num: 1, claim: 'Shared bet graded on lower-trust source', kind: 'bet', holder: 'self', weight: 0.8, since_date: '2026-01', source: 'notes' },
        ]);
      }));
      await engine.transaction(tx => withTrustPromotion(tx, 'user_confirmed', () =>
        withWriteTrust(tx, { tier: 'user_confirmed', origin: { channel: 'test:user' } }, async () => {
          await tx.addTakesBatch([
            { page_id: fromPage.id, row_num: 2, claim: 'Shared bet user-confirmed on source', kind: 'bet', holder: 'self', weight: 0.8, since_date: '2026-01', source: 'notes' },
          ]);
        }),
      ));
      await engine.transaction(tx => withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'test:op' } }, async () => {
        await tx.addTakesBatch([
          { page_id: toPage.id, row_num: 1, claim: 'Shared bet graded on lower-trust source', kind: 'bet', holder: 'self', weight: 0.8, since_date: '2026-01', source: 'notes' },
          { page_id: toPage.id, row_num: 2, claim: 'Shared bet user-confirmed on source', kind: 'bet', holder: 'self', weight: 0.8, since_date: '2026-01', source: 'notes' },
        ]);
      }));

      await engine.resolveTake(fromPage.id, 1, { outcome: true, quality: 'correct', source: 'src-grade-1', resolvedBy: 'op' });
      await engine.resolveTake(fromPage.id, 2, { outcome: false, quality: 'incorrect', source: 'src-grade-2', resolvedBy: 'op' });
      const [fromT1] = await engine.executeRaw<{ id: number }>('SELECT id FROM takes WHERE page_id=$1 AND row_num=1', [fromPage.id]);
      const [fromT2] = await engine.executeRaw<{ id: number }>('SELECT id FROM takes WHERE page_id=$1 AND row_num=2', [fromPage.id]);
      await engine.executeRaw("INSERT INTO take_grade_cache (take_id, prompt_version, judge_model_id, evidence_signature, verdict, confidence) VALUES ($1, 'v1', 'm1', 'ct1', 'correct', 0.9)", [fromT1!.id]);
      await engine.executeRaw("INSERT INTO take_horizons (take_id, claim_sha256, horizon_date, basis) VALUES ($1, 'cth2', '2027-08-01', 'stated')", [fromT2!.id]);
      await engine.executeRaw('INSERT INTO synthesis_evidence (synthesis_page_id, take_page_id, take_row_num, citation_index) VALUES ($1, $2, 2, 1)', [citer.id, toPage.id]);

      await maintenanceTransaction(engine, tx => movePageIdReferences(tx, fromPage.id, toPage.id));
      await engine.executeRaw('DELETE FROM pages WHERE id=$1', [fromPage.id]);

      // Run extractTakesFromDb (the exact path that previously pruned un-merged duplicate rows!)
      await extractTakesFromDb(engine, { slugs: ['notes/tier-to'], sourceId: source });

      const after = await engine.executeRaw<{ id: number; row_num: number; claim: string; trust_tier: string; resolved_quality: string | null }>(
        'SELECT id, row_num, claim, trust_tier, resolved_quality FROM takes WHERE page_id=$1 ORDER BY row_num',
        [toPage.id],
      );
      expect(after).toHaveLength(2);
      expect([Number(after[0]!.row_num), after[0]!.trust_tier, after[0]!.resolved_quality]).toEqual([1, 'operator_curated', 'correct']);
      expect([Number(after[1]!.row_num), after[1]!.trust_tier, after[1]!.resolved_quality]).toEqual([2, 'user_confirmed', 'incorrect']);
      expect(await engine.executeRaw('SELECT take_id FROM take_grade_cache WHERE take_id=$1', [after[0]!.id])).toHaveLength(1);
      expect(await engine.executeRaw('SELECT take_id FROM take_horizons WHERE take_id=$1', [after[1]!.id])).toHaveLength(1);
      expect(await engine.executeRaw('SELECT take_row_num FROM synthesis_evidence WHERE synthesis_page_id=$1 AND take_page_id=$2', [citer.id, toPage.id])).toEqual([{ take_row_num: 2 }]);
    }, 120_000);

    test('carryPageTakes repoints derivation_inputs so 72h retention purge does not hide carried/merged takes and propagates upstream edges + page-level needs_rederive', async () => {
      const databaseUrl = kind === 'postgres' ? process.env.DATABASE_URL : undefined;
      await managedBrain(async ({ engine: mEngine }) => {
        const { withCoordinatedWrite } = await import('../src/core/persistence/context.ts');
        const { TEST_WRITE_ATTRIBUTION } = await import('./helpers/write-attribution.ts');
  
        // Part A: 72h retention purge of retired page MUST NOT deactivate/hide carried or merged takes or zero toPage emotional_weight,
        // and upstream derivation_inputs of fromPage MUST be preserved on carried & merged takes.
        let fromId = 0;
        let toId = 0;
        let movedTakeId = 0;
        let mergedWinnerId = 0;
        let promotedWinnerId = 0;
        let upstreamFactId = 0;
        await mEngine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
          const fromP = await tx.putPage('notes/p8-purge-from', { type: 'note', title: 'Purge From', compiled_truth: 'From body' }, { sourceId: 'default' });
          const toP = await tx.putPage('notes/p8-purge-to', { type: 'note', title: 'Purge To', compiled_truth: 'To body' }, { sourceId: 'default' });
          fromId = fromP.id;
          toId = toP.id;
          await tx.executeRaw('UPDATE pages SET emotional_weight = 0.8 WHERE id = $1', [toId]);
          const upFact = await tx.insertFact({ fact: 'Upstream origin fact', entity_slug: 'notes/p8-purge-from', source: 'cli:remember' }, { source_id: 'default' });
          upstreamFactId = upFact.id;
          await tx.executeRaw(
            "INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ('pages', $1, 'facts', $2, 'default')",
            [String(fromId), String(upstreamFactId)],
          );
          await withWriteTrust(tx, { tier: 'agent_written', origin: { channel: 'test:takes' } }, async () => {
            await tx.addTakesBatch([
              { page_id: fromId, row_num: 1, claim: 'Carried distinct take', kind: 'bet', holder: 'self', weight: 0.7 },
              { page_id: fromId, row_num: 2, claim: 'Merged duplicate take', kind: 'take', holder: 'self', weight: 0.6 },
              { page_id: toId, row_num: 2, claim: 'Merged duplicate take', kind: 'take', holder: 'self', weight: 0.6 },
              { page_id: toId, row_num: 3, claim: 'Higher-tier keepFrom merge take', kind: 'bet', holder: 'self', weight: 0.7 },
            ]);
          });
          await withTrustPromotion(tx, 'user_confirmed', () =>
            withWriteTrust(tx, { tier: 'user_confirmed', origin: { channel: 'test:takes' } }, async () => {
              await tx.addTakesBatch([
                { page_id: fromId, row_num: 3, claim: 'Higher-tier keepFrom merge take', kind: 'bet', holder: 'self', weight: 0.7 },
              ]);
            }),
          );
          const fromTakes = await tx.executeRaw<{ id: number; row_num: number }>('SELECT id, row_num FROM takes WHERE page_id=$1 ORDER BY row_num', [fromId]);
          const toTakes = await tx.executeRaw<{ id: number; row_num: number }>('SELECT id, row_num FROM takes WHERE page_id=$1 ORDER BY row_num', [toId]);
          movedTakeId = Number(fromTakes[0]!.id);
          const dupFromId = Number(fromTakes[1]!.id);
          promotedWinnerId = Number(fromTakes[2]!.id);
          mergedWinnerId = Number(toTakes[0]!.id);
          const demotedToId = Number(toTakes[1]!.id);
          for (const tid of [movedTakeId, dupFromId, promotedWinnerId]) {
            await tx.executeRaw(
              "INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ('takes', $1, 'pages', $2, 'default')",
              [String(tid), String(fromId)],
            );
          }
          for (const tid of [mergedWinnerId, demotedToId]) {
            await tx.executeRaw(
              "INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ('takes', $1, 'pages', $2, 'default')",
              [String(tid), String(toId)],
            );
          }
          await movePageIdReferences(tx, fromId, toId);
          await tx.softDeletePage('notes/p8-purge-from', { sourceId: 'default' });
          await tx.executeRaw("UPDATE pages SET deleted_at = now() - interval '100 hours' WHERE id = $1", [fromId]);
        }, TEST_WRITE_ATTRIBUTION));

        // Run real coordinated 72h retention purge (page-purge.ts:561-579)
        const purged = await purgeDeletedPagesCoordinated(mEngine, 72, { automatic: true });
        expect(purged.slugs).toContain('notes/p8-purge-from');

        // All 3 surviving takes must stay active, NOT in needs_rederive, and visible via rederiveHiddenSql
        const visible = await mEngine.executeRaw<{ id: number; active: boolean }>(
          `SELECT id, active FROM takes t WHERE page_id = $1 AND ${rederiveHiddenSql('takes', 't')} ORDER BY id`,
          [toId],
        );
        expect(visible.map(r => [Number(r.id), Boolean(r.active)])).toEqual([
          [movedTakeId, true],
          [mergedWinnerId, true],
          [promotedWinnerId, true],
        ].sort((a, b) => Number(a[0]) - Number(b[0])));

        const [toPageRow] = await mEngine.executeRaw<{ emotional_weight: number }>('SELECT emotional_weight FROM pages WHERE id=$1', [toId]);
        expect(Number(toPageRow!.emotional_weight)).toBeCloseTo(0.8, 4);

        for (const tid of [movedTakeId, mergedWinnerId, promotedWinnerId]) {
          const di = await mEngine.executeRaw<{ input_table: string; input_id: string }>(
            "SELECT input_table, input_id FROM derivation_inputs WHERE derived_table='takes' AND derived_id=$1 ORDER BY input_table, input_id",
            [String(tid)],
          );
          expect(di).toContainEqual({ input_table: 'pages', input_id: String(toId) });
          expect(di).toContainEqual({ input_table: 'facts', input_id: String(upstreamFactId) });
          expect(di).not.toContainEqual({ input_table: 'pages', input_id: String(fromId) });
        }

        // Part B: page-level ('pages', fromPageId) needs_rederive mark MUST propagate to moved and merged takes
        let nrFromId = 0;
        let nrToId = 0;
        let nrMovedId = 0;
        let nrMergedId = 0;
        await mEngine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
          const fP = await tx.putPage('notes/p8-nr-from', { type: 'note', title: 'NR From', compiled_truth: 'From' }, { sourceId: 'default' });
          const tP = await tx.putPage('notes/p8-nr-to', { type: 'note', title: 'NR To', compiled_truth: 'To' }, { sourceId: 'default' });
          nrFromId = fP.id;
          nrToId = tP.id;
          await tx.addTakesBatch([
            { page_id: nrFromId, row_num: 1, claim: 'Hidden moved take', kind: 'take', holder: 'self', weight: 0.7 },
            { page_id: nrFromId, row_num: 2, claim: 'Hidden merged take', kind: 'take', holder: 'self', weight: 0.7 },
            { page_id: nrToId, row_num: 2, claim: 'Hidden merged take', kind: 'take', holder: 'self', weight: 0.7 },
          ]);
          const fTakes = await tx.executeRaw<{ id: number; row_num: number }>('SELECT id, row_num FROM takes WHERE page_id=$1 ORDER BY row_num', [nrFromId]);
          const tTakes = await tx.executeRaw<{ id: number; row_num: number }>('SELECT id, row_num FROM takes WHERE page_id=$1 ORDER BY row_num', [nrToId]);
          nrMovedId = Number(fTakes[0]!.id);
          nrMergedId = Number(tTakes[0]!.id);
          await tx.executeRaw(
            "INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('pages', $1, 'default', 'purge_recheck')",
            [String(nrFromId)],
          );
          await carryPageTakes(tx, nrFromId, nrToId);
        }, TEST_WRITE_ATTRIBUTION));

        const nrVisible = await mEngine.executeRaw<{ id: number }>(
          `SELECT id FROM takes t WHERE page_id = $1 AND ${rederiveHiddenSql('takes', 't')}`,
          [nrToId],
        );
        expect(nrVisible).toEqual([]);
        const nrMarks = await mEngine.executeRaw<{ derived_id: string; reason: string }>(
          "SELECT derived_id, reason FROM needs_rederive WHERE derived_table='takes' AND derived_id = ANY($1::text[]) ORDER BY derived_id",
          [[String(nrMovedId), String(nrMergedId)]],
        );
        expect(nrMarks).toEqual([
          { derived_id: String(nrMovedId), reason: 'purge_recheck' },
          { derived_id: String(nrMergedId), reason: 'purge_recheck' },
        ].sort((a, b) => a.derived_id.localeCompare(b.derived_id)));
      }, { databaseUrl });
    }, 180_000);

    test('carryPageTakes advances trust_policy_state.generation when repointing needs_rederive onto an unmarked survivor', async () => {
      const sourceId = 'p10gen-' + randomUUID().replace(/-/g, '').slice(0, 10);
      await engine.executeRaw("INSERT INTO sources(id,name,config) VALUES($1,$1,'{}')", [sourceId]);
      const fromPage = await engine.putPage('notes/p10-gen-from', { type: 'note', title: 'Gen From', compiled_truth: 'Body', frontmatter: {}, content_hash: 'h-gen-from' }, { sourceId });
      const toPage = await engine.putPage('notes/p10-gen-to', { type: 'note', title: 'Gen To', compiled_truth: 'Body', frontmatter: {}, content_hash: 'h-gen-to' }, { sourceId });
      const [fromTake] = await engine.executeRaw<{ id: number }>(
        "INSERT INTO takes(page_id,row_num,claim,kind,holder,trust_tier) VALUES($1,1,'Shared tainted claim','bet','alice-example','agent_written') RETURNING id",
        [fromPage.id],
      );
      const [toTake] = await engine.executeRaw<{ id: number }>(
        "INSERT INTO takes(page_id,row_num,claim,kind,holder,trust_tier) VALUES($1,1,'Shared tainted claim','bet','alice-example','agent_written') RETURNING id",
        [toPage.id],
      );
      await engine.executeRaw(
        "INSERT INTO needs_rederive(derived_table,derived_id,source_id,reason) VALUES('takes',$1,$2,'origin_purged')",
        [String(fromTake!.id), sourceId],
      );
      const genBefore = BigInt(await readTrustGeneration(engine));
      await maintenanceTransaction(engine, tx => movePageIdReferences(tx, fromPage.id, toPage.id));
      const genAfter = BigInt(await readTrustGeneration(engine));
      expect(genAfter).toBeGreaterThan(genBefore);
      const nr = await engine.executeRaw<{ derived_id: string }>("SELECT derived_id FROM needs_rederive WHERE derived_table='takes' AND derived_id IN ($1,$2)", [String(fromTake!.id), String(toTake!.id)]);
      expect(nr.map(r => r.derived_id)).toEqual([String(toTake!.id)]);
    });

    test('carryPageTakes preserves CEO-20 flag suppression, unions reason_families/reasons/detector_error, and clears stale receipt acknowledgments on colliding write_gate_receipts', async () => {
      const sourceId = 'p10wgr-' + randomUUID().replace(/-/g, '').slice(0, 10);
      await engine.executeRaw("INSERT INTO sources(id,name,config) VALUES($1,$1,'{}')", [sourceId]);
      const fromPage = await engine.putPage('notes/p10-wgr-from', { type: 'note', title: 'WGR From', compiled_truth: 'Body', frontmatter: {}, content_hash: 'h-wgr-from' }, { sourceId });
      const toPage = await engine.putPage('notes/p10-wgr-to', { type: 'note', title: 'WGR To', compiled_truth: 'Body', frontmatter: {}, content_hash: 'h-wgr-to' }, { sourceId });
      const [fromT1] = await engine.executeRaw<{ id: number }>(
        "INSERT INTO takes(page_id,row_num,claim,kind,holder,trust_tier) VALUES($1,1,'Colliding receipt claim one','bet','alice-example','agent_written') RETURNING id",
        [fromPage.id],
      );
      const [toT1] = await engine.executeRaw<{ id: number }>(
        "INSERT INTO takes(page_id,row_num,claim,kind,holder,trust_tier) VALUES($1,1,'Colliding receipt claim one','bet','alice-example','agent_written') RETURNING id",
        [toPage.id],
      );
      await engine.executeRaw(
        `INSERT INTO write_gate_receipts(target_table,target_id,source_id,content_hash,tier,detector_version,verdict,reason_families,reasons,detector_error,acknowledged_at,acknowledged_by,acknowledged_revision)
         VALUES('takes',$1,$2,'ch-pair-1','agent_written',1,'flag',ARRAY['standing_instruction'],ARRAY['body:ignore'],false,now(),'owner','rev-1')`,
        [String(toT1!.id), sourceId],
      );
      await engine.executeRaw(
        `INSERT INTO write_gate_receipts(target_table,target_id,source_id,content_hash,tier,detector_version,verdict,reason_families,reasons,detector_error)
         VALUES('takes',$1,$2,'ch-pair-1','agent_written',1,'quarantine',ARRAY['override'],ARRAY['body:override'],true)`,
        [String(fromT1!.id), sourceId],
      );
      const [fromT2] = await engine.executeRaw<{ id: number }>(
        "INSERT INTO takes(page_id,row_num,claim,kind,holder,trust_tier) VALUES($1,2,'Colliding receipt claim two','bet','alice-example','agent_written') RETURNING id",
        [fromPage.id],
      );
      const [toT2] = await engine.executeRaw<{ id: number }>(
        "INSERT INTO takes(page_id,row_num,claim,kind,holder,trust_tier) VALUES($1,2,'Colliding receipt claim two','bet','alice-example','agent_written') RETURNING id",
        [toPage.id],
      );
      await engine.executeRaw(
        `INSERT INTO write_gate_receipts(target_table,target_id,source_id,content_hash,tier,detector_version,verdict,reason_families,reasons,detector_error,acknowledged_at,acknowledged_by,acknowledged_revision)
         VALUES('takes',$1,$2,'ch-pair-2','agent_written',1,'flag',ARRAY[]::text[],ARRAY[]::text[],true,now(),'owner','rev-2')`,
        [String(toT2!.id), sourceId],
      );
      await engine.executeRaw(
        `INSERT INTO write_gate_receipts(target_table,target_id,source_id,content_hash,tier,detector_version,verdict,reason_families,reasons,detector_error)
         VALUES('takes',$1,$2,'ch-pair-2','agent_written',1,'flag',ARRAY['standing_instruction'],ARRAY['body:stand'],false)`,
        [String(fromT2!.id), sourceId],
      );

      await maintenanceTransaction(engine, tx => movePageIdReferences(tx, fromPage.id, toPage.id));

      const [r1] = await engine.executeRaw<{ verdict: string; reason_families: string[]; reasons: string[]; detector_error: boolean; acknowledged_at: string | null; acknowledged_by: string | null; acknowledged_revision: string | null }>(
        "SELECT verdict, reason_families, reasons, detector_error, acknowledged_at::text AS acknowledged_at, acknowledged_by, acknowledged_revision FROM write_gate_receipts WHERE target_table='takes' AND target_id=$1 AND content_hash='ch-pair-1'",
        [String(toT1!.id)],
      );
      expect(r1?.verdict).toBe('flag');
      expect(r1?.reason_families).toEqual(['override', 'standing_instruction']);
      expect(r1?.reasons).toEqual(['body:ignore', 'body:override']);
      expect(r1?.detector_error).toBe(true);
      expect(r1?.acknowledged_at).toBeNull();
      expect(r1?.acknowledged_by).toBeNull();
      expect(r1?.acknowledged_revision).toBeNull();

      const [r2] = await engine.executeRaw<{ verdict: string; reason_families: string[]; reasons: string[]; detector_error: boolean; acknowledged_at: string | null }>(
        "SELECT verdict, reason_families, reasons, detector_error, acknowledged_at::text AS acknowledged_at FROM write_gate_receipts WHERE target_table='takes' AND target_id=$1 AND content_hash='ch-pair-2'",
        [String(toT2!.id)],
      );
      expect(r2?.verdict).toBe('flag');
      expect(r2?.reason_families).toEqual(['standing_instruction']);
      expect(r2?.reasons).toEqual(['body:stand']);
      expect(r2?.detector_error).toBe(true);
      expect(r2?.acknowledged_at).toBeNull();

      const suppressed = await engine.executeRaw<{ id: number; suppressed: boolean }>(
        `SELECT t.id, ${activationSuppressedSql('takes', 't')} AS suppressed FROM takes t WHERE t.id IN ($1,$2) ORDER BY t.id`,
        [toT1!.id, toT2!.id],
      );
      expect(suppressed.map(r => r.suppressed)).toEqual([true, true]);
    });

    test('carryPageTakes and twinMergeConflicts preserve and guard resolved_quality when resolved_at IS NULL', async () => {
      const source = `rq-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      await engine.executeRaw("INSERT INTO sources(id,name,config) VALUES($1,$1,'{}')", [source]);

      // 1. carryPageTakes: (a) loser graded with resolved_quality only (resolved_at IS NULL) onto ungraded winner;
      //    (b) contradictory resolved_quality with resolved_at IS NULL on both sides keeps both rows;
      //    (c) compatible resolved_quality backfills resolved_at / resolved_source / resolved_by when winner lacks them.
      const fromP = await engine.putPage('notes/rq-from', { type: 'note', title: 'RQ From', compiled_truth: 'From' }, { sourceId: source });
      const toP = await engine.putPage('notes/rq-to', { type: 'note', title: 'RQ To', compiled_truth: 'To' }, { sourceId: source });

      await engine.addTakesBatch([
        { page_id: fromP.id, row_num: 1, claim: 'Q3 ARR target', kind: 'bet', holder: 'self', weight: 0.8 },
        { page_id: fromP.id, row_num: 2, claim: 'Hiring velocity', kind: 'bet', holder: 'self', weight: 0.7 },
        { page_id: fromP.id, row_num: 3, claim: 'Retention target', kind: 'bet', holder: 'self', weight: 0.9 },
        { page_id: toP.id, row_num: 1, claim: 'Q3 ARR target', kind: 'bet', holder: 'self', weight: 0.8 },
        { page_id: toP.id, row_num: 2, claim: 'Hiring velocity', kind: 'bet', holder: 'self', weight: 0.7 },
        { page_id: toP.id, row_num: 3, claim: 'Retention target', kind: 'bet', holder: 'self', weight: 0.9 },
      ]);

      // (a) fromP row 1 graded with resolved_quality='correct', resolved_outcome=true, resolved_at=NULL; toP row 1 ungraded
      await engine.executeRaw(
        "UPDATE takes SET resolved_quality='correct', resolved_outcome=true, resolved_at=NULL WHERE page_id=$1 AND row_num=1",
        [fromP.id],
      );
      // (b) fromP row 2 graded 'correct' (resolved_at=NULL); toP row 2 graded 'incorrect' (resolved_at=NULL)
      await engine.executeRaw(
        "UPDATE takes SET resolved_quality='correct', resolved_outcome=true, resolved_at=NULL WHERE page_id=$1 AND row_num=2",
        [fromP.id],
      );
      await engine.executeRaw(
        "UPDATE takes SET resolved_quality='incorrect', resolved_outcome=false, resolved_at=NULL WHERE page_id=$1 AND row_num=2",
        [toP.id],
      );
      // (c) toP row 3 has resolved_quality='partial', resolved_at=NULL; fromP row 3 has compatible 'partial' WITH resolved_at/source/by
      await engine.executeRaw(
        "UPDATE takes SET resolved_quality='partial', resolved_outcome=NULL, resolved_at=NULL WHERE page_id=$1 AND row_num=3",
        [toP.id],
      );
      await engine.executeRaw(
        "UPDATE takes SET resolved_quality='partial', resolved_outcome=NULL, resolved_at='2026-06-01T00:00:00Z', resolved_source='board-deck', resolved_by='op' WHERE page_id=$1 AND row_num=3",
        [fromP.id],
      );

      await maintenanceTransaction(engine, tx => movePageIdReferences(tx, fromP.id, toP.id));

      const afterCarry = await engine.executeRaw<{
        row_num: number; claim: string; resolved_quality: string | null; resolved_outcome: boolean | null;
        resolved_at: Date | string | null; resolved_source: string | null; resolved_by: string | null;
      }>(
        'SELECT row_num, claim, resolved_quality, resolved_outcome, resolved_at, resolved_source, resolved_by FROM takes WHERE page_id=$1 ORDER BY claim, row_num',
        [toP.id],
      );
      const q3 = afterCarry.filter(r => r.claim === 'Q3 ARR target');
      expect(q3).toHaveLength(1);
      expect(q3[0]!.resolved_quality).toBe('correct');
      expect(q3[0]!.resolved_outcome).toBe(true);

      const hiring = afterCarry.filter(r => r.claim === 'Hiring velocity');
      expect(hiring).toHaveLength(2);
      expect(hiring.map(r => r.resolved_quality).sort()).toEqual(['correct', 'incorrect']);

      const retention = afterCarry.filter(r => r.claim === 'Retention target');
      expect(retention).toHaveLength(1);
      expect(retention[0]!.resolved_quality).toBe('partial');
      expect(retention[0]!.resolved_at).not.toBeNull();
      expect(retention[0]!.resolved_source).toBe('board-deck');
      expect(retention[0]!.resolved_by).toBe('op');

      // 2. twinMergeConflicts & mergeTwinInto with resolved_at IS NULL
      const surv = await engine.putPage('notes/rq-surv', { type: 'note', title: 'RQ Surv', compiled_truth: 'S' }, { sourceId: source });
      const twinBothNull = await engine.putPage('notes/rq-twin-both-null', { type: 'note', title: 'RQ Twin 1', compiled_truth: 'T1' }, { sourceId: source });
      const twinMixed = await engine.putPage('notes/rq-twin-mixed', { type: 'note', title: 'RQ Twin 2', compiled_truth: 'T2' }, { sourceId: source });
      const twinLossless = await engine.putPage('notes/rq-twin-lossless', { type: 'note', title: 'RQ Twin 3', compiled_truth: 'T3' }, { sourceId: source });

      await engine.addTakesBatch([
        { page_id: surv.id, row_num: 1, claim: 'Dual null grade', kind: 'bet', holder: 'self', weight: 0.8 },
        { page_id: surv.id, row_num: 2, claim: 'Mixed timestamp grade', kind: 'bet', holder: 'self', weight: 0.8 },
        { page_id: surv.id, row_num: 3, claim: 'Lossless null-ts grade', kind: 'bet', holder: 'self', weight: 0.8 },
        { page_id: twinBothNull.id, row_num: 1, claim: 'Dual null grade', kind: 'bet', holder: 'self', weight: 0.8 },
        { page_id: twinMixed.id, row_num: 1, claim: 'Mixed timestamp grade', kind: 'bet', holder: 'self', weight: 0.8 },
        { page_id: twinLossless.id, row_num: 1, claim: 'Lossless null-ts grade', kind: 'bet', holder: 'self', weight: 0.8 },
      ]);
      await engine.executeRaw("UPDATE takes SET resolved_quality='correct', resolved_outcome=true, resolved_at=NULL WHERE page_id=$1 AND row_num=1", [surv.id]);
      await engine.executeRaw("UPDATE takes SET resolved_quality='incorrect', resolved_outcome=false, resolved_at=NULL WHERE page_id=$1 AND row_num=1", [twinBothNull.id]);

      await engine.executeRaw("UPDATE takes SET resolved_quality='correct', resolved_outcome=true, resolved_at='2026-06-01T00:00:00Z' WHERE page_id=$1 AND row_num=2", [surv.id]);
      await engine.executeRaw("UPDATE takes SET resolved_quality='partial', resolved_outcome=NULL, resolved_at=NULL WHERE page_id=$1 AND row_num=1", [twinMixed.id]);

      await engine.executeRaw("UPDATE takes SET resolved_quality='partial', resolved_outcome=NULL, resolved_at=NULL WHERE page_id=$1 AND row_num=1", [twinLossless.id]);

      const cBothNull = await twinMergeConflicts(engine, surv.id, twinBothNull.id);
      expect(cBothNull.some(c => c.table === 'takes')).toBe(true);
      await expect(maintenanceTransaction(engine, tx => mergeTwinInto(tx, {
        sourceId: source, incarnation: randomUUID(),
        survivor: { page_id: surv.id, slug: 'notes/rq-surv' },
        twin: { page_id: twinBothNull.id, slug: 'notes/rq-twin-both-null' },
      }))).rejects.toMatchObject({ code: 'revision_conflict' });

      const cMixed = await twinMergeConflicts(engine, surv.id, twinMixed.id);
      expect(cMixed.some(c => c.table === 'takes')).toBe(true);

      const cLossless = await twinMergeConflicts(engine, surv.id, twinLossless.id);
      expect(cLossless).toEqual([]);
      await maintenanceTransaction(engine, tx => mergeTwinInto(tx, {
        sourceId: source, incarnation: randomUUID(),
        survivor: { page_id: surv.id, slug: 'notes/rq-surv' },
        twin: { page_id: twinLossless.id, slug: 'notes/rq-twin-lossless' },
      }));
      const [carriedLossless] = await engine.executeRaw<{ resolved_quality: string | null }>(
        "SELECT resolved_quality FROM takes WHERE page_id=$1 AND claim='Lossless null-ts grade'",
        [surv.id],
      );
      expect(carriedLossless?.resolved_quality).toBe('partial');
    }, 120_000);

    test('carryPageTakes preserves owner_only_marks, bidirectional derivation_inputs, trust_proposals, and asymmetric superseded_by across duplicate merges', async () => {
      const sourceId = 'priv-' + randomUUID().replace(/-/g, '').slice(0, 10);
      await engine.executeRaw("INSERT INTO sources(id,name,config) VALUES($1,$1,'{}')", [sourceId]);
      const ownerSource = 'owner-only-' + randomUUID().replace(/-/g, '').slice(0, 10);
      await engine.executeRaw("INSERT INTO sources(id, name, config) VALUES($1, $1, '{\"owner_only\":true}')", [ownerSource]);
      const ownerFact = await engine.insertFact({ fact: 'Owner-only secret fact', entity_slug: 'notes/private-src', source: 'cli:remember' }, { source_id: ownerSource });

      const fromPage = await engine.putPage('notes/priv-from', { type: 'note', title: 'Priv From', compiled_truth: 'From' }, { sourceId });
      const toPage = await engine.putPage('notes/priv-to', { type: 'note', title: 'Priv To', compiled_truth: 'To' }, { sourceId });
      const downstreamPage = await engine.putPage('notes/priv-downstream', { type: 'note', title: 'Priv Downstream', compiled_truth: 'Down' }, { sourceId });

      // Row 1: loser (fromTake, lower tier) has explicit owner_only_marks + pending trust_proposals (non-colliding & colliding + related_id)
      // Row 2: loser (toTake, lower tier) has derivation_inputs from ownerFact + downstream derivation_inputs
      // Row 3: asymmetric superseded_by (fromTake unsuperseded user_confirmed vs toTake superseded agent_written) -> must NOT merge or drop superseded_by
      await engine.transaction(tx => withTrustPromotion(tx, 'user_confirmed', () =>
        withWriteTrust(tx, { tier: 'user_confirmed', origin: { channel: 'test:priv' } }, async () => {
          await tx.addTakesBatch([
            { page_id: toPage.id, row_num: 1, claim: 'Marked duplicate take', kind: 'take', holder: 'self', weight: 0.7 },
            { page_id: fromPage.id, row_num: 2, claim: 'Derived owner-only duplicate take', kind: 'take', holder: 'self', weight: 0.8 },
            { page_id: fromPage.id, row_num: 3, claim: 'Asymmetric superseded take', kind: 'take', holder: 'self', weight: 0.6 },
          ]);
        }),
      ));
      await engine.transaction(tx => withWriteTrust(tx, { tier: 'agent_written', origin: { channel: 'test:priv' } }, async () => {
        await tx.addTakesBatch([
          { page_id: fromPage.id, row_num: 1, claim: 'Marked duplicate take', kind: 'take', holder: 'self', weight: 0.7 },
          { page_id: toPage.id, row_num: 2, claim: 'Derived owner-only duplicate take', kind: 'take', holder: 'self', weight: 0.8 },
          { page_id: toPage.id, row_num: 3, claim: 'Asymmetric superseded take', kind: 'take', holder: 'self', weight: 0.6, superseded_by: 4 },
          { page_id: toPage.id, row_num: 4, claim: 'Replacement target take', kind: 'take', holder: 'self', weight: 0.9 },
        ]);
      }));

      const [fromT1] = await engine.executeRaw<{ id: number }>('SELECT id FROM takes WHERE page_id=$1 AND row_num=1', [fromPage.id]);
      const [toT1] = await engine.executeRaw<{ id: number }>('SELECT id FROM takes WHERE page_id=$1 AND row_num=1', [toPage.id]);
      const [fromT2] = await engine.executeRaw<{ id: number }>('SELECT id FROM takes WHERE page_id=$1 AND row_num=2', [fromPage.id]);
      const [toT2] = await engine.executeRaw<{ id: number }>('SELECT id FROM takes WHERE page_id=$1 AND row_num=2', [toPage.id]);
      const [toT3] = await engine.executeRaw<{ id: number }>('SELECT id FROM takes WHERE page_id=$1 AND row_num=3', [toPage.id]);

      // Mark fromT1 in owner_only_marks; wire derivation_inputs on toT2 (both upstream ownerFact and downstream page)
      await engine.executeRaw("INSERT INTO owner_only_marks (row_table, row_id) VALUES ('takes', $1) ON CONFLICT DO NOTHING", [String(fromT1!.id)]);
      await engine.executeRaw(
        "INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ('takes', $1, 'facts', $2, $3), ('pages', $4, 'takes', $1, $3)",
        [String(toT2!.id), String(ownerFact.id), sourceId, String(downstreamPage.id)],
      );
      // Seed pending trust_proposals: one unique on fromT1 (confirm), one colliding on both fromT1 & toT1 (forget), and one related_id referencing fromT1
      await engine.executeRaw(
        "INSERT INTO trust_proposals (action, source_id, target_table, target_id, proposer, status) VALUES ('confirm', $1, 'takes', $2, 'test', 'pending'), ('forget', $1, 'takes', $2, 'test', 'pending'), ('forget', $1, 'takes', $3, 'test', 'pending')",
        [sourceId, fromT1!.id, toT1!.id],
      );
      await engine.executeRaw(
        "INSERT INTO trust_proposals (action, source_id, target_table, target_id, related_table, related_id, proposer, status) VALUES ('supersede_take', $1, 'takes', $2, 'takes', $3, 'test', 'pending')",
        [sourceId, toT3!.id, fromT1!.id],
      );

      await engine.transaction(tx => movePageIdReferences(tx, fromPage.id, toPage.id));

      // 1. owner_only_marks propagated from loser fromT1 to winner toT1 -> strict lineage must be true
      const [lin1] = await engine.executeRaw<{ strict: boolean }>("SELECT gbrain_owner_only_lineage_strict('takes', $1) AS strict", [toT1!.id]);
      expect(lin1?.strict).toBe(true);

      // 2. derivation_inputs repointed bidirectionally from loser toT2 to winner fromT2 -> strict lineage true + downstream intact + zero dangling loser rows
      const [lin2] = await engine.executeRaw<{ strict: boolean }>("SELECT gbrain_owner_only_lineage_strict('takes', $1) AS strict", [fromT2!.id]);
      expect(lin2?.strict).toBe(true);
      const upstream = await engine.executeRaw<{ input_id: string }>(
        "SELECT input_id FROM derivation_inputs WHERE derived_table='takes' AND derived_id=$1 AND input_table='facts'",
        [String(fromT2!.id)],
      );
      expect(upstream.map(r => r.input_id)).toEqual([String(ownerFact.id)]);
      const downstream = await engine.executeRaw<{ derived_id: string }>(
        "SELECT derived_id FROM derivation_inputs WHERE input_table='takes' AND input_id=$1 AND derived_table='pages'",
        [String(fromT2!.id)],
      );
      expect(downstream.map(r => r.derived_id)).toEqual([String(downstreamPage.id)]);
      const danglingDi = await engine.executeRaw<{ cnt: string }>(
        "SELECT COUNT(*)::text AS cnt FROM derivation_inputs WHERE (derived_table='takes' AND derived_id=$1) OR (input_table='takes' AND input_id=$1)",
        [String(toT2!.id)],
      );
      expect(Number(danglingDi[0]!.cnt)).toBe(0);

      // 3. trust_proposals repointed cleanly without unique collision: confirm + 1 pending forget + related_id all on toT1, colliding loser forget superseded
      const propsAfter = await engine.executeRaw<{ action: string; target_id: number; related_id: number | null; status: string }>(
        'SELECT action, target_id, related_id, status FROM trust_proposals WHERE source_id=$1 ORDER BY action, status, id',
        [sourceId],
      );
      expect(propsAfter.filter(p => p.action === 'confirm' && p.status === 'pending').map(p => Number(p.target_id))).toEqual([Number(toT1!.id)]);
      expect(propsAfter.filter(p => p.action === 'forget' && p.status === 'pending').map(p => Number(p.target_id))).toEqual([Number(toT1!.id)]);
      expect(propsAfter.filter(p => p.action === 'forget' && p.status === 'superseded')).toHaveLength(1);
      expect(propsAfter.filter(p => p.action === 'supersede_take' && p.status === 'pending').map(p => Number(p.related_id))).toEqual([Number(toT1!.id)]);

      // 4. Asymmetric superseded_by take must NOT merge/resurrect: toT3 keeps superseded_by=4, unsuperseded fromTake moves to a free row_num
      const asymRows = await engine.executeRaw<{ id: number; row_num: number; superseded_by: number | null; trust_tier: string }>(
        "SELECT id, row_num, superseded_by, trust_tier FROM takes WHERE page_id=$1 AND claim='Asymmetric superseded take' ORDER BY row_num",
        [toPage.id],
      );
      expect(asymRows).toHaveLength(2);
      const preservedSup = asymRows.find(r => Number(r.id) === Number(toT3!.id))!;
      expect(Number(preservedSup.superseded_by)).toBe(4);
      const movedUnsup = asymRows.find(r => Number(r.id) !== Number(toT3!.id))!;
      expect(movedUnsup.superseded_by).toBeNull();
      expect(movedUnsup.trust_tier).toBe('user_confirmed');
    }, 120_000);

    test('carryPageTakes keeps page-level owner_only_marks on keepFrom=true merge, transfers write_gate_receipts, and runs before link moves on concept-provenance pages', async () => {
      const sourceId = 'p4sec-' + randomUUID().replace(/-/g, '').slice(0, 10);
      await engine.executeRaw("INSERT INTO sources(id,name,config) VALUES($1,$1,'{}')", [sourceId]);
      const imsgSource = 'imsg-' + randomUUID().replace(/-/g, '').slice(0, 10);
      await engine.executeRaw("INSERT INTO sources(id,name,config) VALUES($1,$1,'{\"kind\":\"imessage\"}')", [imsgSource]);
      const imsgPage = await engine.putPage('messages/private-dm', { type: 'note', title: 'Private DM', compiled_truth: 'Secret' }, { sourceId: imsgSource });

      // Case A: keepFrom=true merge where fromPage has owner_only_marks ('pages', fromPage.id) and toPage is non-owner-only
      const markedFrom = await engine.putPage('notes/marked-from', { type: 'note', title: 'Marked From', compiled_truth: 'A' }, { sourceId });
      const unmarkedTo = await engine.putPage('notes/unmarked-to', { type: 'note', title: 'Unmarked To', compiled_truth: 'B' }, { sourceId });
      await engine.executeRaw("INSERT INTO owner_only_marks (row_table, row_id) VALUES ('pages', $1) ON CONFLICT DO NOTHING", [String(markedFrom.id)]);
      await engine.transaction(tx => withTrustPromotion(tx, 'user_confirmed', () =>
        withWriteTrust(tx, { tier: 'user_confirmed', origin: { channel: 'test:p4' } }, async () => {
          await tx.addTakesBatch([{ page_id: markedFrom.id, row_num: 1, claim: 'Higher tier from owner-only page', kind: 'take', holder: 'self', weight: 0.9 }]);
        }),
      ));
      await engine.transaction(tx => withWriteTrust(tx, { tier: 'agent_written', origin: { channel: 'test:p4' } }, async () => {
        await tx.addTakesBatch([
          { page_id: unmarkedTo.id, row_num: 1, claim: 'Higher tier from owner-only page', kind: 'take', holder: 'self', weight: 0.9 },
          { page_id: markedFrom.id, row_num: 2, claim: 'Prompt injection flagged duplicate', kind: 'take', holder: 'self', weight: 0.5 },
          { page_id: unmarkedTo.id, row_num: 2, claim: 'Prompt injection flagged duplicate', kind: 'take', holder: 'self', weight: 0.5 },
        ]);
      }));
      const [fromHigh] = await engine.executeRaw<{ id: number }>('SELECT id FROM takes WHERE page_id=$1 AND row_num=1', [markedFrom.id]);
      const [fromFlagged] = await engine.executeRaw<{ id: number }>('SELECT id FROM takes WHERE page_id=$1 AND row_num=2', [markedFrom.id]);
      const [toUnflagged] = await engine.executeRaw<{ id: number }>('SELECT id FROM takes WHERE page_id=$1 AND row_num=2', [unmarkedTo.id]);
      await engine.executeRaw(
        "INSERT INTO write_gate_receipts (target_table, target_id, source_id, content_hash, tier, detector_version, verdict, reason_families, reasons) VALUES ('takes', $1, $2, 'hash-inj-1', 'agent_written', 1, 'flag', ARRAY['standing_instruction']::text[], ARRAY['standing_instruction:test']::text[])",
        [String(fromFlagged!.id), sourceId],
      );

      await engine.transaction(tx => movePageIdReferences(tx, markedFrom.id, unmarkedTo.id));

      // keepFrom=true winner (fromHigh.id) moved onto unmarkedTo must retain owner-only lineage via owner_only_marks
      const [highLin] = await engine.executeRaw<{ strict: boolean }>("SELECT gbrain_owner_only_lineage_strict('takes', $1) AS strict", [fromHigh!.id]);
      expect(highLin?.strict).toBe(true);
      const highMark = await engine.executeRaw<{ row_id: string }>("SELECT row_id FROM owner_only_marks WHERE row_table='takes' AND row_id=$1", [String(fromHigh!.id)]);
      expect(highMark).toHaveLength(1);

      // Flagged loser (fromFlagged) transferred its write_gate_receipts row onto winner (toUnflagged)
      const transferredRec = await engine.executeRaw<{ target_id: string; verdict: string }>(
        "SELECT target_id, verdict FROM write_gate_receipts WHERE target_table='takes' AND target_id=$1 AND content_hash='hash-inj-1'",
        [String(toUnflagged!.id)],
      );
      expect(transferredRec).toHaveLength(1);
      const orphanedRec = await engine.executeRaw<{ id: number }>("SELECT id FROM write_gate_receipts WHERE target_table='takes' AND target_id=$1", [String(fromFlagged!.id)]);
      expect(orphanedRec).toEqual([]);

      // Case B: concept page whose ONLY owner-only status is a concept-provenance synthesized_from link to imsgPage
      // merging/renaming onto a non-concept 'topic' page must preserve ('takes', takeId) in owner_only_marks (both rename & twin-merge)
      const conceptRename = await engine.putPage('concepts/priv-ren', { type: 'concept', title: 'Priv Concept Ren', compiled_truth: 'Concept' }, { sourceId });
      const topicRename = await engine.putPage('topics/pub-ren', { type: 'topic', title: 'Pub Topic Ren', compiled_truth: 'Topic' }, { sourceId });
      await engine.executeRaw(
        "INSERT INTO links (from_page_id, to_page_id, link_type, link_source) VALUES ($1, $2, 'synthesized_from', 'concept-provenance')",
        [conceptRename.id, imsgPage.id],
      );
      await engine.addTakesBatch([{ page_id: conceptRename.id, row_num: 1, claim: 'Concept synthesized take', kind: 'take', holder: 'self', weight: 0.8 }]);
      const [conceptTake] = await engine.executeRaw<{ id: number }>('SELECT id FROM takes WHERE page_id=$1 AND row_num=1', [conceptRename.id]);
      await engine.transaction(tx => movePageIdReferences(tx, conceptRename.id, topicRename.id));
      const [conceptLin] = await engine.executeRaw<{ strict: boolean }>("SELECT gbrain_owner_only_lineage_strict('takes', $1) AS strict", [conceptTake!.id]);
      expect(conceptLin?.strict).toBe(true);

      // Case C: twin-merge from concept page with synthesized_from link onto non-concept survivor
      const conceptTwin = await engine.putPage('concepts/priv-twin', { type: 'concept', title: 'Priv Concept Twin', compiled_truth: 'Twin' }, { sourceId });
      const topicSurv = await engine.putPage('topics/pub-surv', { type: 'topic', title: 'Pub Topic Surv', compiled_truth: 'Surv' }, { sourceId });
      await engine.executeRaw(
        "INSERT INTO links (from_page_id, to_page_id, link_type, link_source) VALUES ($1, $2, 'synthesized_from', 'concept-provenance')",
        [conceptTwin.id, imsgPage.id],
      );
      await engine.addTakesBatch([{ page_id: conceptTwin.id, row_num: 1, claim: 'Twin concept synthesized take', kind: 'take', holder: 'self', weight: 0.8 }]);
      const [twinConceptTake] = await engine.executeRaw<{ id: number }>('SELECT id FROM takes WHERE page_id=$1 AND row_num=1', [conceptTwin.id]);
      const [incRow] = await engine.executeRaw<{ inc: string }>('SELECT incarnation::text AS inc FROM sources WHERE id=$1', [sourceId]);
      await maintenanceTransaction(engine, tx => mergeTwinInto(tx, {
        sourceId, incarnation: incRow!.inc,
        survivor: { page_id: topicSurv.id, slug: 'topics/pub-surv' },
        twin: { page_id: conceptTwin.id, slug: 'concepts/priv-twin' },
      }));
      const [twinConceptLin] = await engine.executeRaw<{ strict: boolean }>("SELECT gbrain_owner_only_lineage_strict('takes', $1) AS strict", [twinConceptTake!.id]);
      expect(twinConceptLin?.strict).toBe(true);
    }, 120_000);

    test('carryPageTakes drops destination take_purges matches cleanly without aborting the transaction or breaking synthesis_evidence', async () => {
      const sourceId = 'p11tp-' + randomUUID().replace(/-/g, '').slice(0, 10);
      await engine.executeRaw("INSERT INTO sources(id,name,config) VALUES($1,$1,'{}')", [sourceId]);
      const fromP = await engine.putPage('notes/tp-from', { type: 'note', title: 'TP From', compiled_truth: 'From' }, { sourceId });
      const toP = await engine.putPage('notes/tp-to', { type: 'note', title: 'TP To', compiled_truth: 'To' }, { sourceId });
      const synthP = await engine.putPage('notes/tp-synth', { type: 'note', title: 'TP Synth', compiled_truth: 'Synth' }, { sourceId });
      const [purgedT] = await engine.executeRaw<{ id: number }>(
        "INSERT INTO takes(page_id,row_num,claim,kind,holder,trust_tier) VALUES($1,1,'Purged destination claim','bet','alice-example','agent_written') RETURNING id",
        [fromP.id],
      );
      const [keptT] = await engine.executeRaw<{ id: number }>(
        "INSERT INTO takes(page_id,row_num,claim,kind,holder,superseded_by,trust_tier) VALUES($1,2,'Surviving non-purged claim','bet','alice-example',1,'agent_written') RETURNING id",
        [fromP.id],
      );
      await engine.executeRaw(
        'INSERT INTO synthesis_evidence(synthesis_page_id,take_page_id,take_row_num,citation_index) VALUES($1,$2,1,1),($1,$2,2,2)',
        [synthP.id, fromP.id],
      );
      await engine.executeRaw(
        "INSERT INTO take_purges(source_id,subject,claim_hash,request_id) VALUES($1,'notes/tp-to',gbrain_fact_fingerprint('Purged destination claim'),$2)",
        [sourceId, randomUUID()],
      );

      await maintenanceTransaction(engine, tx => movePageIdReferences(tx, fromP.id, toP.id));

      const toTakes = await engine.executeRaw<{ id: number; claim: string; superseded_by: number | null }>(
        'SELECT id, claim, superseded_by FROM takes WHERE page_id=$1 ORDER BY row_num',
        [toP.id],
      );
      expect(toTakes.map(t => ({ id: Number(t.id), claim: t.claim, superseded_by: t.superseded_by }))).toEqual([
        { id: Number(keptT!.id), claim: 'Surviving non-purged claim', superseded_by: null },
      ]);
      const stalePurged = await engine.executeRaw<{ id: number }>('SELECT id FROM takes WHERE id=$1', [purgedT!.id]);
      expect(stalePurged).toEqual([]);
      const ev = await engine.executeRaw<{ take_page_id: number; take_row_num: number }>(
        'SELECT take_page_id, take_row_num FROM synthesis_evidence WHERE synthesis_page_id=$1 ORDER BY citation_index',
        [synthP.id],
      );
      expect(ev.map(e => [Number(e.take_page_id), Number(e.take_row_num)])).toEqual([[toP.id, 100_001]]);
      await engine.executeRaw('DELETE FROM take_purges WHERE source_id=$1', [sourceId]);
    });

    test('carryPageTakes stamps downstream owner_only_marks when dropping a purged take derived from an owner-only source', async () => {
      const openSrc = 'p12open-' + randomUUID().replace(/-/g, '').slice(0, 10);
      const privSrc = 'p12priv-' + randomUUID().replace(/-/g, '').slice(0, 10);
      await engine.executeRaw(
        `INSERT INTO sources(id,name,config) VALUES($1,$1,'{}'),($2,$2,'{"owner_only":true}')`,
        [openSrc, privSrc],
      );
      const privOrigin = await engine.putPage('notes/p12-secret-origin', { type: 'note', title: 'Secret Origin', compiled_truth: 'Private' }, { sourceId: privSrc });
      const fromPage = await engine.putPage('notes/p12-old', { type: 'note', title: 'Old', compiled_truth: 'A' }, { sourceId: openSrc });
      const toPage = await engine.putPage('notes/p12-new', { type: 'note', title: 'New', compiled_truth: 'B' }, { sourceId: openSrc });
      const derivedPage = await engine.putPage('notes/p12-derived', { type: 'note', title: 'Derived', compiled_truth: 'Derived summary' }, { sourceId: openSrc });

      await engine.addTakesBatch([
        { page_id: fromPage.id, row_num: 1, claim: 'Purged owner-derived take', kind: 'take', holder: 'self', weight: 0.7 },
      ]);
      const [purgedTake] = await engine.executeRaw<{ id: number }>('SELECT id FROM takes WHERE page_id=$1 AND row_num=1', [fromPage.id]);
      const purgedTakeId = Number(purgedTake!.id);

      await engine.executeRaw(
        "INSERT INTO derivation_inputs(derived_table,derived_id,input_table,input_id,source_id) VALUES('takes',$1,'pages',$2,$3),('pages',$4,'takes',$1,$3)",
        [String(purgedTakeId), String(privOrigin.id), openSrc, String(derivedPage.id)],
      );
      await engine.executeRaw(
        "INSERT INTO take_purges(source_id,subject,claim_hash,request_id) VALUES($1,$2,gbrain_fact_fingerprint('Purged owner-derived take'),$3)",
        [openSrc, 'notes/p12-new', randomUUID()],
      );

      await engine.transaction(tx => carryPageTakes(tx, fromPage.id, toPage.id));

      expect(await engine.executeRaw('SELECT id FROM takes WHERE id=$1', [purgedTakeId])).toHaveLength(0);
      const [mark] = await engine.executeRaw<{ row_id: string }>(
        "SELECT row_id FROM owner_only_marks WHERE row_table='pages' AND row_id=$1",
        [String(derivedPage.id)],
      );
      expect(mark?.row_id).toBe(String(derivedPage.id));
      const [lin] = await engine.executeRaw<{ strict: boolean }>(
        "SELECT gbrain_owner_only_lineage_strict('pages', $1) AS strict",
        [derivedPage.id],
      );
      expect(lin?.strict).toBe(true);
    });

    test('carryPageTakes scopes facts.consolidated_into updates to take-consolidated facts in the involved sources without corrupting ontology corroboration facts or tripping managed_writer_guard', async () => {
      const srcA = 'p12fa-' + randomUUID().replace(/-/g, '').slice(0, 10);
      const srcB = 'p12fb-' + randomUUID().replace(/-/g, '').slice(0, 10);
      await engine.executeRaw("INSERT INTO sources(id,name,config) VALUES($1,$1,'{}'),($2,$2,'{}')", [srcA, srcB]);
      const fromPage = await engine.putPage('people/p12-from', { type: 'person', title: 'From', compiled_truth: 'A' }, { sourceId: srcA });
      const toPage = await engine.putPage('people/p12-to', { type: 'person', title: 'To', compiled_truth: 'B' }, { sourceId: srcA });

      await engine.addTakesBatch([
        { page_id: fromPage.id, row_num: 1, claim: 'Shared consolidated claim', kind: 'fact', holder: 'self', weight: 0.7 },
        { page_id: toPage.id, row_num: 1, claim: 'Shared consolidated claim', kind: 'fact', holder: 'self', weight: 0.7 },
      ]);
      const [fromTake] = await engine.executeRaw<{ id: number }>('SELECT id FROM takes WHERE page_id=$1 AND row_num=1', [fromPage.id]);
      const [toTake] = await engine.executeRaw<{ id: number }>('SELECT id FROM takes WHERE page_id=$1 AND row_num=1', [toPage.id]);
      const loserId = Number(fromTake!.id);
      const winnerId = Number(toTake!.id);

      const realConsFact = await engine.insertFact({ fact: 'Real consolidated fact', entity_slug: 'people/p12-from', source: 'cli:remember' }, { source_id: srcA });
      await engine.consolidateFact(realConsFact.id, loserId);

      // Ontology corroboration facts (dimension IS NOT NULL, consolidated_at IS NULL, expired_at = now(), consolidated_into = facts.id numerically equal to loserId)
      const [ontSame] = await engine.executeRaw<{ id: number }>(
        "INSERT INTO facts(source_id,entity_slug,fact,kind,visibility,dimension,value,value_hash,dim_status,confidence,source,source_markdown_slug,valid_from,expired_at,consolidated_into) VALUES($1,'people/p12-other','Ontology same source','fact','world','role','CEO','vh-same','active',0.9,'notes/a','notes/a',now(),now(),$2) RETURNING id",
        [srcA, loserId],
      );
      const [ontOther] = await engine.executeRaw<{ id: number }>(
        "INSERT INTO facts(source_id,entity_slug,fact,kind,visibility,dimension,value,value_hash,dim_status,confidence,source,source_markdown_slug,valid_from,expired_at,consolidated_into) VALUES($1,'people/p12-other','Ontology other source','fact','world','role','CTO','vh-other','active',0.9,'notes/b','notes/b',now(),now(),$2) RETURNING id",
        [srcB, loserId],
      );

      // Run carryPageTakes with persistence_brain managed=true and gbrain.write_sources scoped ONLY to srcA
      await engine.transaction(async tx => {
        await tx.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
        await tx.executeRaw("SELECT set_config('gbrain.write_sources', $1, true)", [JSON.stringify([srcA])]);
        await carryPageTakes(tx, fromPage.id, toPage.id);
        await tx.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
      });

      const [consAfter] = await engine.executeRaw<{ consolidated_into: number | null }>('SELECT consolidated_into FROM facts WHERE id=$1', [realConsFact.id]);
      const [ontSameAfter] = await engine.executeRaw<{ consolidated_into: number | null }>('SELECT consolidated_into FROM facts WHERE id=$1', [ontSame!.id]);
      const [ontOtherAfter] = await engine.executeRaw<{ consolidated_into: number | null }>('SELECT consolidated_into FROM facts WHERE id=$1', [ontOther!.id]);
      expect(Number(consAfter!.consolidated_into)).toBe(winnerId);
      expect(Number(ontSameAfter!.consolidated_into)).toBe(loserId);
      expect(Number(ontOtherAfter!.consolidated_into)).toBe(loserId);
    });

    test('carryPageTakes preserves owner-set take_horizons over auto-inferred horizons and keeps both contradictory owner horizons while twinMergeConflicts flags them', async () => {
      const { createHash } = await import('node:crypto');
      const { twinMergeConflicts } = await import('../src/core/persistence/twin-merge.ts');
      const srcId = 'hz-' + randomUUID().replace(/-/g, '').slice(0, 8);
      await engine.executeRaw("INSERT INTO sources(id,name,config) VALUES($1,$1,'{}')", [srcId]);
      const pFrom = await engine.putPage('notes/hz-from', { type: 'note', title: 'Hz From', compiled_truth: 'F' }, { sourceId: srcId });
      const pTo = await engine.putPage('notes/hz-to', { type: 'note', title: 'Hz To', compiled_truth: 'T' }, { sourceId: srcId });
      const claim = 'Product ships by end of 2027';
      const sha = createHash('sha256').update(claim).digest('hex');

      // Winner (pTo) has higher trust tier + auto-inferred 'stated' horizon; loser (pFrom) has 'owner' horizon -> owner horizon must survive
      await engine.addTakesBatch([{ page_id: pFrom.id, row_num: 1, claim, kind: 'bet', holder: 'self', weight: 0.8 }]);
      await engine.transaction(tx => withTrustPromotion(tx, 'user_confirmed', () =>
        withWriteTrust(tx, { tier: 'user_confirmed', origin: { channel: 'test:hz' } }, async () => {
          await tx.addTakesBatch([{ page_id: pTo.id, row_num: 1, claim, kind: 'bet', holder: 'self', weight: 0.8 }]);
        }),
      ));
      const [fromT] = await engine.executeRaw<{ id: number }>('SELECT id FROM takes WHERE page_id=$1 AND row_num=1', [pFrom.id]);
      const [toT] = await engine.executeRaw<{ id: number }>('SELECT id FROM takes WHERE page_id=$1 AND row_num=1', [pTo.id]);
      await engine.executeRaw(
        "INSERT INTO take_horizons (take_id, claim_sha256, horizon_date, basis) VALUES ($1, $3, '2027-06-30', 'owner'), ($2, $3, '2027-12-31', 'stated')",
        [fromT!.id, toT!.id, sha],
      );
      await engine.transaction(tx => carryPageTakes(tx, pFrom.id, pTo.id));
      const [keptHz] = await engine.executeRaw<{ horizon_date: string; basis: string }>(
        'SELECT horizon_date::text AS horizon_date, basis FROM take_horizons WHERE take_id=$1',
        [toT!.id],
      );
      expect(keptHz).toEqual({ horizon_date: '2027-06-30', basis: 'owner' });

      // Contradictory current owner-set horizons MUST be surfaced by twinMergeConflicts and refused fail-closed by carryPageTakes
      const pC1 = await engine.putPage('notes/hz-c1', { type: 'note', title: 'Hz C1', compiled_truth: 'C1' }, { sourceId: srcId });
      const pC2 = await engine.putPage('notes/hz-c2', { type: 'note', title: 'Hz C2', compiled_truth: 'C2' }, { sourceId: srcId });
      await engine.addTakesBatch([
        { page_id: pC1.id, row_num: 1, claim, kind: 'bet', holder: 'self', weight: 0.8 },
        { page_id: pC2.id, row_num: 1, claim, kind: 'bet', holder: 'self', weight: 0.8 },
      ]);
      const [c1T] = await engine.executeRaw<{ id: number }>('SELECT id FROM takes WHERE page_id=$1 AND row_num=1', [pC1.id]);
      const [c2T] = await engine.executeRaw<{ id: number }>('SELECT id FROM takes WHERE page_id=$1 AND row_num=1', [pC2.id]);
      await engine.executeRaw(
        "INSERT INTO take_horizons (take_id, claim_sha256, horizon_date, basis) VALUES ($1, $3, '2027-03-31', 'owner'), ($2, $3, '2027-09-30', 'owner')",
        [c1T!.id, c2T!.id, sha],
      );
      const conflicts = await twinMergeConflicts(engine, pC2.id, pC1.id);
      expect(conflicts.some(c => c.table === 'takes' && c.detail.includes('horizon'))).toBe(true);
      // In carryPageTakes (sync rename path), contradictory owner horizons must NOT merge-discard either deadline AND must NOT throw/stall sync
      await engine.transaction(tx => carryPageTakes(tx, pC1.id, pC2.id));
      const bothHz = await engine.executeRaw<{ horizon_date: string; basis: string }>(
        'SELECT h.horizon_date::text AS horizon_date, h.basis FROM take_horizons h JOIN takes t ON t.id = h.take_id WHERE t.page_id = $1 ORDER BY h.horizon_date',
        [pC2.id],
      );
      expect(bothHz).toEqual([
        { horizon_date: '2027-03-31', basis: 'owner' },
        { horizon_date: '2027-09-30', basis: 'owner' },
      ]);
    });

    test('carryPageTakes matches exact live fence takes before loose matches so restated claims keep the right grade', async () => {
      const srcId = 'exact-first-' + randomUUID().replace(/-/g, '').slice(0, 8);
      await engine.executeRaw("INSERT INTO sources(id,name,config) VALUES($1,$1,'{}')", [srcId]);
      const destBody = [
        '## Takes',
        '<!--- gbrain:takes:begin -->',
        '| # | claim | kind | who | weight | since | source |',
        '|---|---|---|---|---|---|---|',
        '| 1 | Revenue doubles | bet | self | 0.8 | 2026-01 | memo |',
        '<!--- gbrain:takes:end -->',
      ].join('\n');
      const pFrom = await engine.putPage('notes/ef-from', { type: 'note', title: 'EF From', compiled_truth: 'F' }, { sourceId: srcId });
      const pTo = await engine.putPage('notes/ef-to', { type: 'note', title: 'EF To', compiled_truth: destBody }, { sourceId: srcId });
      await engine.addTakesBatch([
        { page_id: pFrom.id, row_num: 1, claim: 'Revenue doubles', kind: 'bet', holder: 'self', weight: 0.8, since_date: '2025-01', source: 'memo' },
        { page_id: pFrom.id, row_num: 2, claim: 'Revenue doubles', kind: 'bet', holder: 'self', weight: 0.8, since_date: '2026-01', source: 'memo' },
      ]);
      const fromRows = await engine.executeRaw<{ id: number; row_num: number }>('SELECT id, row_num FROM takes WHERE page_id=$1 ORDER BY row_num', [pFrom.id]);
      await engine.executeRaw("UPDATE takes SET resolved_at = now(), resolved_quality = 'incorrect', resolved_outcome = false WHERE id = $1", [fromRows[0]!.id]);
      await engine.executeRaw("UPDATE takes SET resolved_at = now(), resolved_quality = 'correct', resolved_outcome = true WHERE id = $1", [fromRows[1]!.id]);

      await engine.transaction(tx => carryPageTakes(tx, pFrom.id, pTo.id));
      await extractTakesFromDb(engine, { slugs: ['notes/ef-to'], sourceId: srcId });

      const [liveTake] = await engine.executeRaw<{ since_date: string | null; resolved_quality: string | null }>(
        'SELECT since_date, resolved_quality FROM takes WHERE page_id=$1 AND row_num=1',
        [pTo.id],
      );
      expect(liveTake).toEqual({ since_date: '2026-01', resolved_quality: 'correct' });
    });

    const fenceBody = (rows: Array<[row: number, claim: string, since: string, weight?: number, source?: string]>) => ['## Takes', TAKES_FENCE_BEGIN, '| # | claim | kind | who | weight | since | source |', '|---|---|---|---|---|---|---|',
      ...rows.map(([row, claim, since, weight = 0.8, source = 'memo']) => `| ${row} | ${claim} | bet | self | ${weight} | ${since} | ${source} |`), TAKES_FENCE_END].join('\n');
    const bet = (page_id: number, row_num: number, claim: string, since_date: string, weight = 0.8, source = 'memo') => ({ page_id, row_num, claim, kind: 'bet', holder: 'self', weight, since_date, source });
    const grades = (pageId: number) => engine.executeRaw<{ id: number; row_num: number; claim: string; since_date: string; resolved_quality: string | null }>(
      'SELECT id, row_num, claim, since_date, resolved_quality FROM takes WHERE page_id=$1 ORDER BY row_num', [pageId]);

    test('an indexed destination take for another date cannot displace the exact incoming take from its fence row', async () => {
      const src = `indexed-loose-${randomUUID().slice(0, 8)}`;
      await engine.executeRaw("INSERT INTO sources(id,name,config) VALUES($1,$1,'{}')", [src]);
      const from = await engine.putPage('notes/bet-old', { type: 'note', title: 'Old', compiled_truth: 'Old' }, { sourceId: src });
      const to = await engine.putPage('notes/bet-new', { type: 'note', title: 'New', compiled_truth: fenceBody([[1, 'Revenue doubles', '2026-01']]) }, { sourceId: src });
      await engine.addTakesBatch([bet(from.id, 1, 'Revenue doubles', '2026-01'), bet(to.id, 1, 'Revenue doubles', '2025-01')]);
      await engine.resolveTake(from.id, 1, { outcome: true, quality: 'correct', source: 'books', resolvedBy: 'operator' });
      await engine.resolveTake(to.id, 1, { outcome: false, quality: 'incorrect', source: 'books', resolvedBy: 'operator' });
      const [incoming] = await grades(from.id);
      const [indexed] = await grades(to.id);

      await maintenanceTransaction(engine, tx => movePageIdReferences(tx, from.id, to.id));
      await engine.executeRaw('DELETE FROM pages WHERE id=$1', [from.id]);
      expect(await grades(to.id)).toEqual([
        { id: incoming!.id, row_num: 1, claim: 'Revenue doubles', since_date: '2026-01', resolved_quality: 'correct' },
        { id: indexed!.id, row_num: 100_001, claim: 'Revenue doubles', since_date: '2025-01', resolved_quality: 'incorrect' },
      ]);

      await extractTakesFromDb(engine, { slugs: ['notes/bet-new'], sourceId: src });
      expect((await grades(to.id))[0]).toEqual({ id: incoming!.id, row_num: 1, claim: 'Revenue doubles', since_date: '2026-01', resolved_quality: 'correct' });
    });

    const pair = async (toBody: string) => {
      const src = `bet-${randomUUID().slice(0, 8)}`;
      await engine.executeRaw("INSERT INTO sources(id,name,config) VALUES($1,$1,'{}')", [src]);
      const from = await engine.putPage('notes/bet-old', { type: 'note', title: 'Old', compiled_truth: 'Old' }, { sourceId: src });
      const to = await engine.putPage('notes/bet-new', { type: 'note', title: 'New', compiled_truth: toBody }, { sourceId: src });
      const move = async () => {
        await maintenanceTransaction(engine, tx => movePageIdReferences(tx, from.id, to.id));
        await engine.executeRaw('DELETE FROM pages WHERE id=$1', [from.id]);
      };
      const rows = async () => (await engine.executeRaw<{ row_num: number; weight: number; since_date: string; source: string; resolved_quality: string | null }>(
        'SELECT row_num, weight, since_date, source, resolved_quality FROM takes WHERE page_id=$1 ORDER BY row_num', [to.id]))
        .map(t => [Number(t.row_num), Number(t.weight), t.since_date, t.source, t.resolved_quality]);
      const extract = () => extractTakesFromDb(engine, { slugs: ['notes/bet-new'], sourceId: src });
      return { from, to, move, rows, extract };
    };
    const wrong = { outcome: false, quality: 'incorrect' as const, source: 'books', resolvedBy: 'operator' };
    const right = { outcome: true, quality: 'correct' as const, source: 'books', resolvedBy: 'operator' };

    for (const [what, fenceRow, kept] of [
      ['date', [1, 'Revenue doubles', '2026-03'], [100_001, 0.8, '2025-03', 'memo', 'incorrect']],
      ['weight', [1, 'Revenue doubles', '2025-03', 0.1], [100_001, 0.8, '2025-03', 'memo', 'incorrect']],
      ['source', [1, 'Revenue doubles', '2025-03', 0.8, 'board deck'], [100_001, 0.8, '2025-03', 'memo', 'incorrect']],
    ] as const) {
      test(`a moved grade never lands on a fence row that states the claim with another ${what}`, async () => {
        const { from, move, rows, extract } = await pair(fenceBody([[...fenceRow]]));
        await engine.addTakesBatch([bet(from.id, 1, 'Revenue doubles', '2025-03')]);
        await engine.resolveTake(from.id, 1, wrong);
        await move();
        expect(await rows()).toEqual([[...kept]]);
        await extract();
        expect((await rows())[0]).toEqual([1, fenceRow[3] ?? 0.8, fenceRow[2], fenceRow[4] ?? 'memo', null]);
      });
    }

    test('forecasts of one claim at different weights stay two takes, each with its own grade', async () => {
      const { from, to, move, rows, extract } = await pair(fenceBody([[1, 'Revenue doubles', '2026-03', 0.9, 'forecast a'], [2, 'Revenue doubles', '2026-03', 0.1, 'forecast b']]));
      await engine.addTakesBatch([bet(from.id, 1, 'Revenue doubles', '2026-03', 0.9, 'forecast a'), bet(to.id, 2, 'Revenue doubles', '2026-03', 0.1, 'forecast b')]);
      await engine.resolveTake(from.id, 1, right);
      await move();
      const expected = [[1, 0.9, '2026-03', 'forecast a', 'correct'], [2, 0.1, '2026-03', 'forecast b', null]];
      expect(await rows()).toEqual(expected);
      await extract();
      expect(await rows()).toEqual(expected);
    });

    test('a grade merged into the same bet on the surviving page does not follow it onto a row restated for another date', async () => {
      const { from, to, move, rows, extract } = await pair(fenceBody([[1, 'Revenue doubles', '2026-03']]));
      await engine.addTakesBatch([bet(from.id, 1, 'Revenue doubles', '2025-03'), bet(to.id, 1, 'Revenue doubles', '2025-03')]);
      await engine.resolveTake(from.id, 1, wrong);
      await move();
      expect(await rows()).toEqual([[100_001, 0.8, '2025-03', 'memo', 'incorrect']]);
      await extract();
      expect((await rows())[0]).toEqual([1, 0.8, '2026-03', 'memo', null]);
    });

    test('moved takes outside the takes section never share a number, across several takes and several renames', async () => {
      const { from, to, move, rows } = await pair(fenceBody([[1, 'Revenue doubles', '2028-03']]));
      const numbered = async () => (await grades(to.id)).map(t => [Number(t.id), Number(t.row_num), t.since_date, t.resolved_quality]);
      await engine.addTakesBatch([bet(from.id, 1, 'Revenue doubles', '2025-03'), bet(from.id, 2, 'Revenue doubles', '2026-03'), bet(to.id, 1, 'Revenue doubles', '2028-03')]);
      await engine.resolveTake(from.id, 1, wrong);
      await engine.resolveTake(from.id, 2, right);
      await move();
      expect((await rows()).map(t => [t[0], t[2], t[4]])).toEqual([[1, '2028-03', null], [100_001, '2025-03', 'incorrect'], [100_002, '2026-03', 'correct']]);
      const first = await numbered();

      const second = await engine.putPage('notes/bet-older', { type: 'note', title: 'Older', compiled_truth: 'Older' }, { sourceId: to.source_id });
      await engine.addTakesBatch([bet(second.id, 1, 'Revenue doubles', '2023-03'), bet(second.id, 100_001, 'Revenue doubles', '2024-03')]);
      await engine.resolveTake(second.id, 1, right);
      await engine.resolveTake(second.id, 100_001, wrong);
      await maintenanceTransaction(engine, tx => movePageIdReferences(tx, second.id, to.id));
      const both = await numbered();
      expect(both.slice(0, 3)).toEqual(first);
      expect(both.slice(3).map(t => t.slice(1))).toEqual([[100_003, '2023-03', 'correct'], [100_004, '2024-03', 'incorrect']]);

      const next = await engine.putPage('notes/bet-newest', { type: 'note', title: 'Newest', compiled_truth: fenceBody([[1, 'Revenue doubles', '2028-03']]) }, { sourceId: to.source_id });
      await maintenanceTransaction(engine, tx => movePageIdReferences(tx, to.id, next.id));
      expect((await grades(next.id)).map(t => [Number(t.id), Number(t.row_num), t.since_date, t.resolved_quality])).toEqual(both);
    });

    test('a grade merged into the same bet outside the takes section moves it past the numbers a person could type', async () => {
      const { from, to, move, rows } = await pair(fenceBody([[1, 'Beta ships', '2026-03']]));
      await engine.addTakesBatch([bet(from.id, 1, 'Revenue doubles', '2025-03'), bet(to.id, 2, 'Revenue doubles', '2025-03')]);
      await engine.resolveTake(from.id, 1, wrong);
      await move();
      expect(await rows()).toEqual([[100_001, 0.8, '2025-03', 'memo', 'incorrect']]);

      const ungraded = await pair('No takes section');
      await engine.addTakesBatch([bet(ungraded.from.id, 1, 'Revenue doubles', '2025-03'), bet(ungraded.to.id, 2, 'Revenue doubles', '2025-03')]);
      await ungraded.move();
      expect(await ungraded.rows()).toEqual([[2, 0.8, '2025-03', 'memo', null]]);
    });

    test('extracted takes match their own fence rows again on the surviving page, leaving no duplicates', async () => {
      const body = fenceBody([[1, 'Revenue doubles', '2026-03', 0.83], [2, 'Revenue doubles', '2025-03', 1.4, 'memo \\| appendix'], [4, '~~Revenue halves~~', '', 0.5, '']]);
      const { from, to, move, rows, extract } = await pair(body);
      await engine.executeRaw('UPDATE pages SET compiled_truth=$2 WHERE id=$1', [from.id, body]);
      await extractTakesFromDb(engine, { slugs: ['notes/bet-old'], sourceId: from.source_id });
      await engine.resolveTake(from.id, 1, right);
      const stored = async (id: number) => (await grades(id)).map(t => [Number(t.id), Number(t.row_num), t.resolved_quality]);
      const before = await stored(from.id);
      expect(before.map(t => t[1])).toEqual([1, 2, 4]);
      await move();
      expect(await stored(to.id)).toEqual(before);
      await extract();
      expect(await stored(to.id)).toEqual(before);
      expect((await rows())[0]![1]).toBe(0.85);
    });

    test('destination takes follow their claims when the live fence numbers them differently', async () => {
      const src = `swapped-${randomUUID().slice(0, 8)}`;
      await engine.executeRaw("INSERT INTO sources(id,name,config) VALUES($1,$1,'{}')", [src]);
      const from = await engine.putPage('notes/swap-old', { type: 'note', title: 'Old', compiled_truth: 'Old' }, { sourceId: src });
      const to = await engine.putPage('notes/swap-new', { type: 'note', title: 'New',
        compiled_truth: fenceBody([[1, 'Beta ships', '2026-02'], [2, 'Alpha ships', '2026-01'], [3, 'Gamma ships', '2026-03']]) }, { sourceId: src });
      const citer = await engine.putPage('notes/swap-citer', { type: 'note', title: 'Citer', compiled_truth: 'Cites' }, { sourceId: src });
      await engine.addTakesBatch([bet(to.id, 1, 'Alpha ships', '2026-01'), bet(to.id, 2, 'Beta ships', '2026-02'), bet(from.id, 1, 'Gamma ships', '2026-03')]);
      await engine.executeRaw('UPDATE takes SET superseded_by=2 WHERE page_id=$1 AND row_num=1', [to.id]);
      await engine.resolveTake(to.id, 1, { outcome: true, quality: 'correct', source: 'books', resolvedBy: 'operator' });
      await engine.resolveTake(from.id, 1, { outcome: false, quality: 'incorrect', source: 'books', resolvedBy: 'operator' });
      await engine.executeRaw('INSERT INTO synthesis_evidence (synthesis_page_id, take_page_id, take_row_num, citation_index) VALUES ($1,$2,1,1),($1,$2,2,2),($1,$3,1,3)', [citer.id, to.id, from.id]);

      await maintenanceTransaction(engine, tx => movePageIdReferences(tx, from.id, to.id));
      await engine.executeRaw('DELETE FROM pages WHERE id=$1', [from.id]);
      expect((await grades(to.id)).map(t => [t.row_num, t.claim, t.resolved_quality])).toEqual([[1, 'Beta ships', null], [2, 'Alpha ships', 'correct'], [3, 'Gamma ships', 'incorrect']]);
      expect(await engine.executeRaw('SELECT row_num, superseded_by FROM takes WHERE page_id=$1 AND superseded_by IS NOT NULL', [to.id])).toEqual([{ row_num: 2, superseded_by: 1 }]);
      expect(await engine.executeRaw('SELECT take_row_num, citation_index FROM synthesis_evidence WHERE synthesis_page_id=$1 AND take_page_id=$2 ORDER BY citation_index', [citer.id, to.id]))
        .toEqual([{ take_row_num: 2, citation_index: 1 }, { take_row_num: 1, citation_index: 2 }, { take_row_num: 3, citation_index: 3 }]);
    });

    if (kind === 'postgres') {
      test('a login that row-level security limits is refused before anything is written', async () => {
        const src = `rls-${randomUUID().slice(0, 8)}`;
        const role = `gbrain_carry_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
        await engine.executeRaw("INSERT INTO sources(id,name,config) VALUES($1,$1,'{}')", [src]);
        const from = await engine.putPage('notes/rls-old', { type: 'note', title: 'Old', compiled_truth: 'Old' }, { sourceId: src });
        const to = await engine.putPage('notes/rls-new', { type: 'note', title: 'New', compiled_truth: 'New' }, { sourceId: src });
        const citer = await engine.putPage('notes/rls-citer', { type: 'note', title: 'Citer', compiled_truth: 'Cites' }, { sourceId: src });
        await engine.addTakesBatch([bet(from.id, 1, 'Revenue doubles', '2026-01')]);
        await engine.executeRaw('INSERT INTO synthesis_evidence (synthesis_page_id, take_page_id, take_row_num, citation_index) VALUES ($1,$2,1,1)', [citer.id, from.id]);
        const tables = (await engine.executeRaw<{ t: string }>("SELECT tablename AS t FROM pg_tables WHERE schemaname='public' ORDER BY 1")).map(r => r.t);
        const open = (table: string) => engine.executeRaw(`CREATE POLICY "${role}_open" ON "${table}" FOR ALL TO "${role}" USING (true) WITH CHECK (true)`);
        const carryAsRole = () => engine.transaction(async tx => {
          await tx.executeRaw(`SET LOCAL ROLE "${role}"`);
          return carryPageTakes(tx, from.id, to.id);
        });
        await engine.executeRaw(`CREATE ROLE "${role}" NOLOGIN NOSUPERUSER NOBYPASSRLS`);
        try {
          await engine.executeRaw(`GRANT USAGE ON SCHEMA public TO "${role}"`);
          await engine.executeRaw(`GRANT ALL ON ALL TABLES IN SCHEMA public TO "${role}"`);
          await engine.executeRaw(`GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO "${role}"`);
          for (const table of tables) await open(table);
          for (const table of ['takes', 'synthesis_evidence', 'take_horizons', 'take_purges', 'take_grade_cache', 'write_gate_receipts']) {
            await engine.executeRaw(`ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY`);
            await engine.executeRaw(`DROP POLICY "${role}_open" ON "${table}"`);
            await expect(carryAsRole()).rejects.toThrow(`rls_visibility_required: carrying a page's takes requires complete access on ${table}`);
            await open(table);
          }
          expect(await grades(from.id)).toHaveLength(1);
          expect(await engine.executeRaw('SELECT take_page_id FROM synthesis_evidence WHERE synthesis_page_id=$1', [citer.id])).toEqual([{ take_page_id: from.id }]);
          expect((await carryAsRole()).movedTakeIds).toHaveLength(1);
          expect(await engine.executeRaw('SELECT take_page_id FROM synthesis_evidence WHERE synthesis_page_id=$1', [citer.id])).toEqual([{ take_page_id: to.id }]);
        } finally {
          await engine.executeRaw(`DROP OWNED BY "${role}"`);
          await engine.executeRaw(`DROP ROLE "${role}"`);
        }
      }, 120_000);
    }
  });
}
