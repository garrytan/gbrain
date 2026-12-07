/**
 * GST-5592: Belief-ledger-safe fast path for `gbrain repair prune-noisy-mentions`
 * and explicit `--dry-run` preview alias.
 *
 * Red-first coverage:
 *   1. Active belief-covered source with incomplete baseline (`coverage.started`,
 *      `certified: false`, `links_certified: false`): `prune-noisy-mentions --apply`
 *      takes the fast path with ZERO new `belief_events` rows, locks ONLY the target
 *      page per batch (zero origin page locks), leaves zero drift / zero preimage gaps,
 *      and when `enableBeliefLedger` later runs to completion, restarts cleanly so
 *      `scanBeliefDrift` is empty and `doctor belief_ledger_coverage` is `ok`.
 *   2. Active belief-covered managed source with completed baseline (`coverage.complete`,
 *      `certified: true`, `links_certified: 'journaled_only'`): stays 100% ledger-consistent
 *      (`scanBeliefDrift` empty, `certified: true` preserved, `doctor` `ok`).
 *   3. Active belief-covered unmanaged source with completed baseline (`coverage.complete`,
 *      `certified: false`, `links_certified: false`): stays 100% ledger-consistent
 *      (`scanBeliefDrift` empty, `doctor` `ok`) and caps per-tx journaled batches.
 *   4. Target-page TOCTOU guard (`lockPageKeys([target])`, `verifyTargetUnchangedInTx`,
 *      in-DELETE `page_aliases` fence) stays 100% intact on the fast path.
 *   5. `--dry-run` is accepted as an explicit preview alias on `gbrain repair prune-noisy-mentions`
 *      (mutating zero rows) and `--dry-run --apply` is rejected cleanly with `invalid_params`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import type { PageKey } from '../src/core/page-state/types.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { __setBeliefEmitterFaultForTests } from '../src/core/belief/append.ts';
import { baselineInvalidatedConfigKey, disableBeliefLedger, enableBeliefLedger } from '../src/core/belief/coverage.ts';
import {
  coverageIntervals,
  orphanLifetimes,
  scanBeliefDrift,
  unmarkedPublications,
} from '../src/core/belief/coverage-report.ts';
import { preimageGaps } from '../src/core/belief/preimages.ts';
import { beliefLedgerEntry } from '../src/commands/doctor/checks/belief-ledger.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import type { Check } from '../src/commands/doctor.ts';
import { resolveRepairScope, runRepair } from '../src/core/repair/core.ts';
import { __setMaxBeliefJournaledBatchSizeForTests, pruneNoisyMentionsRepair } from '../src/core/repair/prune-noisy-mentions.ts';
import { REPAIR_HELP, parseRepairArgs, runRepairCommand } from '../src/commands/repair.ts';
import { beliefBrain, beliefEngineCase, beliefPage, type BeliefBrain } from './helpers/belief-ledger.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

afterEach(() => {
  __setBeliefEmitterFaultForTests(null);
  __setMaxBeliefJournaledBatchSizeForTests(null);
});

async function doctorCheck(b: BeliefBrain): Promise<Check> {
  const [check] = await beliefLedgerEntry.run({
    engine: b.engine,
    tier: 'deep',
    doFix: false,
    dryRun: false,
    orphanRatioSourceId: b.sourceId,
  } as DoctorContext) as Check[];
  expect(check!.name).toBe('belief_ledger_coverage');
  return check!;
}

async function seedNoisyMentions(b: BeliefBrain, noteCount = 6): Promise<void> {
  await b.put('companies/status', beliefPage({ type: 'company', title: 'Status', prose: 'Profile for Status.' }));
  await b.put('companies/kubernetes', beliefPage({ type: 'company', title: 'Kubernetes', prose: 'Profile for Kubernetes.' }));
  for (let i = 1; i <= noteCount; i++) {
    await b.put(`notes/n${i}`, beliefPage({
      type: 'note',
      title: `Note ${i}`,
      prose: `Status update ${i} referencing Kubernetes.`,
    }));
  }
  const rows = await b.engine.executeRaw<{ id: number; slug: string }>(
    'SELECT id, slug FROM pages WHERE source_id = $1',
    [b.sourceId],
  );
  const idBySlug = new Map(rows.map(r => [r.slug, Number(r.id)]));
  const statusId = idBySlug.get('companies/status')!;
  const kubeId = idBySlug.get('companies/kubernetes')!;
  for (let i = 1; i <= noteCount; i++) {
    const fromId = idBySlug.get(`notes/n${i}`)!;
    await b.engine.executeRaw(
      `INSERT INTO links (from_page_id, to_page_id, link_type, link_source, link_kind, context)
       VALUES ($1, $2, 'mentions', 'mentions', 'plain', 'Status'),
              ($1, $3, 'mentions', 'mentions', 'plain', 'Kubernetes')`,
      [fromId, statusId, kubeId],
    );
  }
  // Explicit markdown link to Status MUST survive.
  await b.engine.executeRaw(
    `INSERT INTO links (from_page_id, to_page_id, link_type, link_source, link_kind, context)
     VALUES ($1, $2, 'reference', 'markdown', 'plain', '[[Status]]')`,
    [idBySlug.get('notes/n1')!, statusId],
  );
}

function spyLockPageKeys(engine: BrainEngine): { proxy: BrainEngine; calls: PageKey[][] } {
  const calls: PageKey[][] = [];
  const origTx = engine.transaction.bind(engine);
  const proxy = new Proxy(engine, {
    get(target, prop, receiver) {
      if (prop === 'transaction') {
        return async <T>(fn: (tx: BrainEngine) => Promise<T>): Promise<T> =>
          origTx(async tx => {
            const txProxy = new Proxy(tx, {
              get(txTarget, txProp, txReceiver) {
                if (txProp === 'lockPageKeys') {
                  return async (keys: readonly PageKey[]) => {
                    calls.push(keys.map(k => ({ ...k })));
                    return txTarget.lockPageKeys(keys);
                  };
                }
                const v = Reflect.get(txTarget, txProp, txReceiver);
                return typeof v === 'function' ? v.bind(txTarget) : v;
              },
            }) as BrainEngine;
            return fn(txProxy);
          });
      }
      const v = Reflect.get(target, prop, receiver);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  }) as BrainEngine;
  return { proxy, calls };
}

for (const engineCase of testBackends().map(beliefEngineCase)) {
  describe(`prune-noisy-mentions belief ledger fast path (${engineCase.name})`, () => {
    test('incomplete baseline (coverage.started, links_certified: false): 0 new belief_events, target-only lock, 0 drift before and after baseline completes', async () => {
      await beliefBrain(async b => {
        await seedNoisyMentions(b, 6);

        // Interrupt enableBeliefLedger midway so baseline is incomplete (pages_done > 0, pending > 0).
        __setBeliefEmitterFaultForTests(drafts => {
          if (drafts.some(d => d.eventType === 'baseline' && d.slug === 'notes/n3')) {
            throw new Error('simulated_baseline_interrupt');
          }
          return drafts;
        });
        await expect(enableBeliefLedger(b.engine, b.sourceId)).rejects.toThrow('simulated_baseline_interrupt');
        __setBeliefEmitterFaultForTests(null);

        const [beforeInterval] = await coverageIntervals(b.engine, b.sourceId);
        expect(beforeInterval).toMatchObject({
          certified: false,
          links_certified: false,
          watermark: null,
          baseline: { complete: false },
        });
        expect(beforeInterval!.baseline.pages_done).toBeGreaterThan(0);
        expect(beforeInterval!.baseline.pending).toBeGreaterThan(0);

        const eventCountBefore = Number((await b.engine.executeRaw<{ n: string }>(
          'SELECT count(*)::text AS n FROM belief_events WHERE source_id = $1',
          [b.sourceId],
        ))[0]!.n);

        const { proxy, calls } = spyLockPageKeys(b.engine);
        const scope = await resolveRepairScope(b.engine, b.sourceId);
        const ctx: OperationContext = {
          ...b.ctx,
          engine: proxy,
        };

        const res = await runRepair(ctx, pruneNoisyMentionsRepair, scope, {
          apply: true,
          explicit: true,
          batchSize: 100,
        });
        expect(res.complete).toBe(true);
        expect((res.details as { deleted_edges: number }).deleted_edges).toBe(6);
        expect((res.details as { remaining_edges: number }).remaining_edges).toBe(0);

        // Zero new belief_events rows written during prune.
        const eventCountAfter = Number((await b.engine.executeRaw<{ n: string }>(
          'SELECT count(*)::text AS n FROM belief_events WHERE source_id = $1',
          [b.sourceId],
        ))[0]!.n);
        expect(eventCountAfter).toBe(eventCountBefore);

        // Only the target page key was locked (zero origin page locks).
        expect(calls.length).toBeGreaterThanOrEqual(1);
        for (const batchKeys of calls) {
          expect(batchKeys).toEqual([{ sourceId: b.sourceId, slug: 'companies/status' }]);
        }

        // Explicit markdown link and legitimate Kubernetes mentions survived.
        const surviving = await b.engine.executeRaw<{ to_slug: string; link_source: string; n: string }>(
          `SELECT t.slug AS to_slug, l.link_source, count(*)::text AS n
             FROM links l JOIN pages t ON t.id = l.to_page_id
            WHERE t.source_id = $1
            GROUP BY t.slug, l.link_source
            ORDER BY t.slug, l.link_source`,
          [b.sourceId],
        );
        expect(surviving.map(r => [r.to_slug, r.link_source, Number(r.n)])).toEqual([
          ['companies/kubernetes', 'mentions', 6],
          ['companies/status', 'markdown', 1],
        ]);

        // Zero drift, zero preimage gaps, zero orphans, zero unmarked publications immediately after prune.
        expect((await scanBeliefDrift(b.engine, b.sourceId, { deep: true })).drifted).toEqual([]);
        expect(await preimageGaps(b.engine, b.sourceId, { deep: true })).toEqual([]);
        expect((await orphanLifetimes(b.engine, b.sourceId, 20, { deep: true })).count).toBe(0);
        expect(await unmarkedPublications(b.engine, b.sourceId, 1000, { deep: true })).toEqual([]);

        const midDoctor = await doctorCheck(b);
        const midSource = (midDoctor.details as { sources: Array<{ drift: { count: number }; preimage_gaps: unknown[]; orphans: { count: number }; unmarked: number }> }).sources[0]!;
        expect(midSource.drift.count).toBe(0);
        expect(midSource.preimage_gaps).toEqual([]);
        expect(midSource.orphans.count).toBe(0);
        expect(midSource.unmarked).toBe(0);

        // Completing the baseline later must leave ZERO drift and pass doctor ok!
        const completed = await enableBeliefLedger(b.engine, b.sourceId);
        expect(completed.complete).toBe(true);
        expect((await scanBeliefDrift(b.engine, b.sourceId, { deep: true })).drifted).toEqual([]);
        expect(await preimageGaps(b.engine, b.sourceId, { deep: true })).toEqual([]);
        expect((await orphanLifetimes(b.engine, b.sourceId, 20, { deep: true })).count).toBe(0);
        expect(await unmarkedPublications(b.engine, b.sourceId, 1000, { deep: true })).toEqual([]);
        const afterDoctor = await doctorCheck(b);
        expect(afterDoctor.status).toBe('ok');
      }, { managed: false, enable: false, databaseUrl: engineCase.databaseUrl });
    }, 180_000);

    test('completed managed baseline (links_certified: journaled_only): stays 100% ledger-consistent with 0 drift and certified preserved', async () => {
      await beliefBrain(async b => {
        await seedNoisyMentions(b, 4);
        await b.enable();

        const [beforeInterval] = await coverageIntervals(b.engine, b.sourceId);
        expect(beforeInterval).toMatchObject({
          certified: true,
          links_certified: 'journaled_only',
          baseline: { complete: true },
        });

        const beforeId = await b.lastId();
        const scope = await resolveRepairScope(b.engine, b.sourceId);
        const res = await runRepair(b.ctx, pruneNoisyMentionsRepair, scope, {
          apply: true,
          explicit: true,
          batchSize: 100,
        });
        expect(res.complete).toBe(true);
        expect((res.details as { deleted_edges: number }).deleted_edges).toBe(4);
        expect((res.details as { remaining_edges: number }).remaining_edges).toBe(0);

        const newEvents = await b.events(beforeId);
        expect(newEvents.filter(e => e.event_type === 'link.retracted')).toHaveLength(4);
        expect((await scanBeliefDrift(b.engine, b.sourceId, { deep: true })).drifted).toEqual([]);
        expect(await preimageGaps(b.engine, b.sourceId, { deep: true })).toEqual([]);
        expect((await orphanLifetimes(b.engine, b.sourceId, 20, { deep: true })).count).toBe(0);
        expect(await unmarkedPublications(b.engine, b.sourceId, 1000, { deep: true })).toEqual([]);

        const [afterInterval] = await coverageIntervals(b.engine, b.sourceId);
        expect(afterInterval).toMatchObject({
          certified: true,
          links_certified: 'journaled_only',
          drift: [],
        });
        expect((await doctorCheck(b)).status).toBe('ok');
      }, { managed: true, enable: false, databaseUrl: engineCase.databaseUrl });
    }, 180_000);

    test('completed unmanaged baseline (coverage.complete, links_certified: false): stays 100% ledger-consistent with 0 drift', async () => {
      await beliefBrain(async b => {
        await seedNoisyMentions(b, 4);
        await b.enable();

        const [beforeInterval] = await coverageIntervals(b.engine, b.sourceId);
        expect(beforeInterval).toMatchObject({
          certified: false,
          links_certified: false,
          baseline: { complete: true },
        });

        const scope = await resolveRepairScope(b.engine, b.sourceId);
        const res = await runRepair(b.ctx, pruneNoisyMentionsRepair, scope, {
          apply: true,
          explicit: true,
          batchSize: 100,
        });
        expect(res.complete).toBe(true);
        expect((res.details as { deleted_edges: number }).deleted_edges).toBe(4);
        expect((res.details as { remaining_edges: number }).remaining_edges).toBe(0);

        expect((await scanBeliefDrift(b.engine, b.sourceId, { deep: true })).drifted).toEqual([]);
        expect(await preimageGaps(b.engine, b.sourceId, { deep: true })).toEqual([]);
        expect(await unmarkedPublications(b.engine, b.sourceId, 1000, { deep: true })).toEqual([]);
        expect((await doctorCheck(b)).status).toBe('ok');
      }, { managed: false, enable: false, databaseUrl: engineCase.databaseUrl });
    }, 180_000);

    test('target-page TOCTOU fence stays intact on the incomplete-baseline fast path', async () => {
      await beliefBrain(async b => {
        await seedNoisyMentions(b, 4);
        // Start incomplete baseline with 0 pages baselined (interrupt on first baseline).
        __setBeliefEmitterFaultForTests(drafts => {
          if (drafts.some(d => d.eventType === 'baseline')) throw new Error('stop_immediately');
          return drafts;
        });
        await expect(enableBeliefLedger(b.engine, b.sourceId)).rejects.toThrow('stop_immediately');
        __setBeliefEmitterFaultForTests(null);

        const eventCountBefore = Number((await b.engine.executeRaw<{ n: string }>(
          'SELECT count(*)::text AS n FROM belief_events WHERE source_id = $1',
          [b.sourceId],
        ))[0]!.n);

        // Mutate target aliases between batch 1 and batch 2; batch 2 MUST halt with target_changed.
        let txCount = 0;
        const origTx = b.engine.transaction.bind(b.engine);
        const driftEngine = new Proxy(b.engine, {
          get(target, prop, receiver) {
            if (prop === 'transaction') {
              return async <T>(fn: (tx: BrainEngine) => Promise<T>): Promise<T> => {
                const res = await origTx(fn);
                txCount++;
                // tx #1 is plan(), tx #2 is batch #1 delete -> add surviving alias before batch #2.
                if (txCount === 2) {
                  await b.engine.setPageAliases('companies/status', b.sourceId, ['status corp']);
                }
                return res;
              };
            }
            const v = Reflect.get(target, prop, receiver);
            return typeof v === 'function' ? v.bind(target) : v;
          },
        }) as BrainEngine;

        const scope = await resolveRepairScope(b.engine, b.sourceId);
        const res = await runRepair({ ...b.ctx, engine: driftEngine }, pruneNoisyMentionsRepair, scope, {
          apply: true,
          explicit: true,
          batchSize: 2,
        });
        expect((res.details as { deleted_edges: number }).deleted_edges).toBe(2);
        expect((res.details as { remaining_edges: number }).remaining_edges).toBe(2);

        const eventCountAfter = Number((await b.engine.executeRaw<{ n: string }>(
          'SELECT count(*)::text AS n FROM belief_events WHERE source_id = $1',
          [b.sourceId],
        ))[0]!.n);
        expect(eventCountAfter).toBe(eventCountBefore);
      }, { managed: false, enable: false, databaseUrl: engineCase.databaseUrl });
    }, 180_000);

    test('completed baseline caps per-tx journaled origin pages at MAX_BELIEF_JOURNALED_BATCH_SIZE', async () => {
      await beliefBrain(async b => {
        await seedNoisyMentions(b, 5);
        await b.enable();

        const { proxy: spyEngine, calls } = spyLockPageKeys(b.engine);

        __setMaxBeliefJournaledBatchSizeForTests(2);
        try {
          const scope = await resolveRepairScope(b.engine, b.sourceId);
          const res = await runRepair({ ...b.ctx, engine: spyEngine }, pruneNoisyMentionsRepair, scope, {
            apply: true,
            explicit: true,
            batchSize: 100,
          });
          expect(res.complete).toBe(true);
          expect((res.details as { deleted_edges: number }).deleted_edges).toBe(5);
          expect((res.details as { remaining_edges: number }).remaining_edges).toBe(0);
          expect((res.details as { batches: number }).batches).toBe(3);
        } finally {
          __setMaxBeliefJournaledBatchSizeForTests(null);
        }

        // Each batch locked at most target + 2 journaled origin pages = 3 keys.
        const lockCounts = calls.filter(keys => keys.some(k => k.slug === 'companies/status')).map(keys => keys.length);
        expect(lockCounts.length).toBeGreaterThanOrEqual(3);
        for (const count of lockCounts) {
          expect(count).toBeLessThanOrEqual(3);
        }
        expect((await scanBeliefDrift(b.engine, b.sourceId, { deep: true })).drifted).toEqual([]);
        expect(await preimageGaps(b.engine, b.sourceId, { deep: true })).toEqual([]);
        expect((await doctorCheck(b)).status).toBe('ok');
      }, { managed: true, enable: false, databaseUrl: engineCase.databaseUrl });
    }, 180_000);

    test('mixed incomplete-baseline + completed-baseline multi-source batch isolates fast path from journaled path', async () => {
      await beliefBrain(async b => {
        const secondSource = 'second-source';
        await b.engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [secondSource, b.root]);

        await seedNoisyMentions(b, 3);
        await b.enable();

        const [targetRow] = await b.engine.executeRaw<{ id: number }>(
          `SELECT id FROM pages WHERE source_id = $1 AND slug = 'companies/status'`,
          [b.sourceId],
        );
        for (let i = 1; i <= 3; i++) {
          const slug = `meetings/other-${i}`;
          const created = await b.engine.putPage(
            slug,
            {
              title: `Other Meeting ${i}`,
              type: 'meeting',
              compiled_truth: `# Other Meeting ${i}\n\nStatus review.\n`,
            },
            { sourceId: secondSource },
          );
          await b.engine.executeRaw(
            `INSERT INTO links (from_page_id, to_page_id, link_type, link_source, link_kind)
             VALUES ($1, $2, 'mentions', 'mentions', 'plain')`,
            [created.id, targetRow!.id],
          );
        }

        // Start an incomplete baseline on secondSource (1 of 3 pages baselined).
        let baselineWrites = 0;
        __setBeliefEmitterFaultForTests(drafts => {
          if (drafts.some(d => d.eventType === 'baseline')) {
            baselineWrites++;
            if (baselineWrites >= 2) throw new Error('stop_second_mid_baseline');
          }
          return drafts;
        });
        await expect(enableBeliefLedger(b.engine, secondSource)).rejects.toThrow('stop_second_mid_baseline');
        __setBeliefEmitterFaultForTests(null);

        const secondBeforeCount = Number((await b.engine.executeRaw<{ n: string }>(
          'SELECT count(*)::text AS n FROM belief_events WHERE source_id = $1',
          [secondSource],
        ))[0]!.n);
        const completeBeforeId = Number((await b.engine.executeRaw<{ id: string }>(
          'SELECT COALESCE(max(id), 0)::text AS id FROM belief_events WHERE source_id = $1',
          [b.sourceId],
        ))[0]!.id);

        const { proxy: spyEngine, calls: lockedKeys } = spyLockPageKeys(b.engine);

        const scope = await resolveRepairScope(b.engine);
        const res = await runRepair({ ...b.ctx, engine: spyEngine }, pruneNoisyMentionsRepair, scope, {
          apply: true,
          explicit: true,
          batchSize: 100,
        });
        expect(res.complete).toBe(true);
        expect((res.details as { deleted_edges: number }).deleted_edges).toBe(6);
        expect((res.details as { remaining_edges: number }).remaining_edges).toBe(0);
        expect((res.details as { invalidated_baselines?: string[] }).invalidated_baselines).toEqual([secondSource]);

        // secondSource got ZERO new belief_events and ZERO origin page locks.
        const secondAfterCount = Number((await b.engine.executeRaw<{ n: string }>(
          'SELECT count(*)::text AS n FROM belief_events WHERE source_id = $1',
          [secondSource],
        ))[0]!.n);
        expect(secondAfterCount).toBe(secondBeforeCount);
        for (const keys of lockedKeys) {
          expect(keys.some(k => k.sourceId === secondSource)).toBe(false);
        }

        // b.sourceId (coverage.complete) got exact 1:1 link.retracted journaling and 0 drift.
        const completeNew = await b.engine.executeRaw<{ event_type: string }>(
          'SELECT event_type FROM belief_events WHERE source_id = $1 AND id > $2',
          [b.sourceId, completeBeforeId],
        );
        expect(completeNew.filter(e => e.event_type === 'link.retracted')).toHaveLength(3);
        expect((await scanBeliefDrift(b.engine, b.sourceId, { deep: true })).drifted).toEqual([]);

        // Completing secondSource restarts its invalidated baseline and finishes with 0 drift.
        const resumed = await enableBeliefLedger(b.engine, secondSource);
        expect(resumed.complete).toBe(true);
        expect((await scanBeliefDrift(b.engine, secondSource, { deep: true })).drifted).toEqual([]);
        expect(await preimageGaps(b.engine, secondSource, { deep: true })).toEqual([]);
        expect(await preimageGaps(b.engine, b.sourceId, { deep: true })).toEqual([]);
      }, { managed: false, enable: false, databaseUrl: engineCase.databaseUrl });
    }, 180_000);

    test('concurrent prune during enableBeliefLedger restarts before coverage.complete and disableBeliefLedger clears marker', async () => {
      await beliefBrain(async b => {
        await seedNoisyMentions(b, 4);

        // Interrupt mid-baseline, prune once, then disable -> marker must be cleared.
        let count = 0;
        __setBeliefEmitterFaultForTests(drafts => {
          if (drafts.some(d => d.eventType === 'baseline')) {
            count++;
            if (count >= 2) throw new Error('stop_before_disable');
          }
          return drafts;
        });
        await expect(enableBeliefLedger(b.engine, b.sourceId)).rejects.toThrow('stop_before_disable');
        __setBeliefEmitterFaultForTests(null);

        const scope = await resolveRepairScope(b.engine, b.sourceId);
        await runRepair(b.ctx, pruneNoisyMentionsRepair, scope, { apply: true, explicit: true, batchSize: 2, limit: 1 });
        const markerBeforeDisable = await b.engine.executeRaw<{ value: string }>(
          'SELECT value FROM config WHERE key = $1',
          [baselineInvalidatedConfigKey(b.sourceId)],
        );
        expect(markerBeforeDisable).toHaveLength(1);

        expect(await disableBeliefLedger(b.engine, b.sourceId)).toBe(true);
        const markerAfterDisable = await b.engine.executeRaw<{ value: string }>(
          'SELECT value FROM config WHERE key = $1',
          [baselineInvalidatedConfigKey(b.sourceId)],
        );
        expect(markerAfterDisable).toHaveLength(0);

        // Re-seed one noisy mention, start enableBeliefLedger, and inject a fast-path prune
        // right before coverage.complete -> enableBeliefLedger must restart cleanly.
        const [targetRow] = await b.engine.executeRaw<{ id: number }>(
          `SELECT id FROM pages WHERE source_id = $1 AND slug = 'companies/status'`,
          [b.sourceId],
        );
        const [fromRow] = await b.engine.executeRaw<{ id: number }>(
          `SELECT id FROM pages WHERE source_id = $1 AND slug = 'notes/n1'`,
          [b.sourceId],
        );
        await b.engine.executeRaw(
          `INSERT INTO links (from_page_id, to_page_id, link_type, link_source, link_kind)
           VALUES ($1, $2, 'mentions', 'mentions', 'plain')
           ON CONFLICT DO NOTHING`,
          [fromRow!.id, targetRow!.id],
        );

        let prunedMidWalk = false;
        const origExec = b.engine.executeRaw.bind(b.engine);
        const midWalkEngine = new Proxy(b.engine, {
          get(target, prop, receiver) {
            if (prop === 'executeRaw') {
              return async <T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> => {
                const rows = await origExec<T>(sql, params);
                if (!prunedMidWalk && sql.includes('FROM pages p WHERE p.source_id = $1') && sql.includes("event_type = 'baseline'") && rows.length === 0) {
                  prunedMidWalk = true;
                  await runRepair(b.ctx, pruneNoisyMentionsRepair, scope, { apply: true, explicit: true, batchSize: 100 });
                }
                return rows;
              };
            }
            const v = Reflect.get(target, prop, receiver);
            return typeof v === 'function' ? v.bind(target) : v;
          },
        }) as BrainEngine;

        const completed = await enableBeliefLedger(midWalkEngine, b.sourceId);
        expect(prunedMidWalk).toBe(true);
        expect(completed.complete).toBe(true);
        expect(completed.certified).toBe(true);
        // Restart resets the pages counter so it reflects the final completed run only (companies/status + companies/kubernetes + 4 notes = 6).
        expect(completed.pages).toBe(6);
        expect((await scanBeliefDrift(b.engine, b.sourceId, { deep: true })).drifted).toEqual([]);
        expect(await preimageGaps(b.engine, b.sourceId, { deep: true })).toEqual([]);
        expect((await doctorCheck(b)).status).toBe('ok');
        const intervals = await coverageIntervals(b.engine, b.sourceId);
        // Interval 0: earlier stopped run; Interval 1: invalidated mid-walk run (stopped); Interval 2: clean completed run.
        expect(intervals.length).toBe(3);
        expect(intervals[1]!.stopped_at).not.toBeNull();
        expect(intervals[2]!.baseline.complete).toBe(true);
        expect(intervals[2]!.certified).toBe(true);
        expect(intervals[2]!.links_certified).toBe('journaled_only');
      }, { managed: true, enable: false, databaseUrl: engineCase.databaseUrl });
    }, 180_000);

    test('enableBeliefLedger stops cleanly with restartsExhausted after repeated invalidations and recovers on next enable', async () => {
      await beliefBrain(async b => {
        await seedNoisyMentions(b, 2);
        const { latestCoverage, markIncompleteBaselineInvalidated } = await import('../src/core/belief/coverage.ts');

        // Re-invalidate on every pendingSlugs completion probe (> MAX_INVALIDATED_RESTARTS=3).
        let invalidations = 0;
        const origExec = b.engine.executeRaw.bind(b.engine);
        const stormyEngine = new Proxy(b.engine, {
          get(target, prop, receiver) {
            if (prop === 'executeRaw') {
              return async <T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> => {
                const rows = await origExec<T>(sql, params);
                if (sql.includes('FROM pages p WHERE p.source_id = $1') && sql.includes("event_type = 'baseline'") && rows.length === 0) {
                  const cov = await latestCoverage(b.engine, b.sourceId);
                  const [srcRow] = await origExec<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id = $1', [b.sourceId]);
                  if (cov?.type === 'coverage.started' && srcRow) {
                    await markIncompleteBaselineInvalidated(b.engine, b.sourceId, srcRow.incarnation, cov.id);
                    invalidations++;
                  }
                }
                return rows;
              };
            }
            const v = Reflect.get(target, prop, receiver);
            return typeof v === 'function' ? v.bind(target) : v;
          },
        }) as BrainEngine;

        const exhausted = await enableBeliefLedger(stormyEngine, b.sourceId);
        expect(invalidations).toBeGreaterThanOrEqual(4);
        expect(exhausted.complete).toBe(false);
        expect(exhausted.certified).toBe(false);
        expect(exhausted.restartsExhausted).toBe(true);
        // Marker stays set so the next enable after pruning finishes restarts cleanly.
        const marker = await b.engine.getConfig(baselineInvalidatedConfigKey(b.sourceId));
        expect(marker).not.toBeNull();

        const recovered = await enableBeliefLedger(b.engine, b.sourceId);
        expect(recovered.complete).toBe(true);
        expect(recovered.certified).toBe(true);
        expect(recovered.restartsExhausted).toBeUndefined();
        expect(await b.engine.getConfig(baselineInvalidatedConfigKey(b.sourceId))).toBeNull();
        expect((await scanBeliefDrift(b.engine, b.sourceId, { deep: true })).drifted).toEqual([]);
        expect((await doctorCheck(b)).status).toBe('ok');
      }, { managed: true, enable: false, databaseUrl: engineCase.databaseUrl });
    }, 180_000);
  });
}

describe('gbrain repair --dry-run alias (GST-5592)', () => {
  let engine: PGLiteEngine;
  const home = mkdtempSync(join(tmpdir(), 'gbrain-prune-dry-run-'));

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 60_000);

  afterAll(async () => {
    await engine.disconnect();
    rmSync(home, { recursive: true, force: true });
  });

  test('parseRepairArgs accepts --dry-run and rejects conflicting --dry-run --apply or --dry-run=value', () => {
    expect(parseRepairArgs(['prune-noisy-mentions', '--dry-run'])).toMatchObject({
      kind: 'prune-noisy-mentions',
      apply: false,
      dryRun: true,
    });
    expect(parseRepairArgs(['prune-noisy-mentions', '--dry-run', '--batch-size', '500', '--json'])).toMatchObject({
      kind: 'prune-noisy-mentions',
      apply: false,
      dryRun: true,
      batchSize: 500,
      json: true,
    });
    expect(() => parseRepairArgs(['prune-noisy-mentions', '--dry-run', '--apply'])).toThrow(/--dry-run.*--apply|--apply.*--dry-run/);
    expect(() => parseRepairArgs(['prune-noisy-mentions', '--dry-run=true'])).toThrow(/does not accept a value/);
    expect(REPAIR_HELP).toContain('--dry-run');
  });

  test('runRepairCommand prune-noisy-mentions --dry-run previews without mutating and refuses --dry-run --apply', async () => {
    await engine.putPage('companies/status', {
      type: 'company',
      title: 'Status',
      compiled_truth: 'Profile for Status.',
      timeline: '',
      frontmatter: {},
    });
    await engine.putPage('notes/n1', {
      type: 'note',
      title: 'N1',
      compiled_truth: 'Status update.',
      timeline: '',
      frontmatter: {},
    });
    await engine.addLinksBatch([
      { from_slug: 'notes/n1', to_slug: 'companies/status', link_type: 'mentions', link_source: 'mentions', context: 'Status', from_source_id: 'default', to_source_id: 'default' },
    ]);

    const lines: string[] = [];
    const origLog = console.log;
    console.log = (...parts: unknown[]) => { lines.push(parts.map(String).join(' ')); };
    try {
      await withEnv({ GBRAIN_HOME: home }, () => runRepairCommand(engine, ['prune-noisy-mentions', '--dry-run', '--json']));
    } finally {
      console.log = origLog;
    }
    const preview = JSON.parse(lines.join('\n')) as { mode: string; results: Array<{ kind: string; applied: number; details: { candidate_edges: number } }> };
    expect(preview.mode).toBe('dry_run');
    expect(preview.results[0]!.kind).toBe('prune-noisy-mentions');
    expect(preview.results[0]!.applied).toBe(0);
    expect(preview.results[0]!.details.candidate_edges).toBe(1);

    const remaining = await engine.executeRaw<{ n: string }>("SELECT count(*)::text AS n FROM links WHERE link_source = 'mentions'");
    expect(Number(remaining[0]!.n)).toBe(1);

    let caught: unknown;
    try {
      await withEnv({ GBRAIN_HOME: home }, () => runRepairCommand(engine, ['prune-noisy-mentions', '--dry-run', '--apply']));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(OperationError);
    expect((caught as OperationError).code).toBe('invalid_params');
    const stillRemaining = await engine.executeRaw<{ n: string }>("SELECT count(*)::text AS n FROM links WHERE link_source = 'mentions'");
    expect(Number(stillRemaining[0]!.n)).toBe(1);
  }, 60_000);
});
