/**
 * GST-5592: Belief-ledger-safe fast path for `gbrain repair prune-noisy-mentions`
 * and explicit `--dry-run` preview alias.
 *
 * Coverage:
 *   1. Incomplete baseline (`coverage.started`): `prune-noisy-mentions --apply`
 *      atomically appends one canonical `coverage.stopped` row (`reason: 'incomplete_baseline_pruned'`)
 *      under `sources FOR UPDATE`, takes the fast path with zero `link.retracted` events
 *      and target-only locks (zero origin page locks), reports `stopped_incomplete_baselines`,
 *      prevents subsequent writers from attributing pruned edges, leaves zero drift/preimage gaps,
 *      and lets `enableBeliefLedger` build a clean post-prune baseline afterward.
 *   2. `readPageAtTime` (`known_as_of`) across `coverage.stopped` + re-enable:
 *      repeat unchanged `baseline` events collapse in replay so unedited pages remain
 *      readable (`body: 'live'`, never `version_missing`) at instants before the stop
 *      and after re-enable, while pages edited during the gap keep their pre-edit body.
 *   3. Completed managed and unmanaged baselines (`coverage.complete`): stay 100%
 *      ledger-consistent (`link.retracted` journaled, capped at `MAX_BELIEF_JOURNALED_BATCH_SIZE`
 *      origin pages per tx, 0 drift, `doctor` `ok`), and `stopIncompleteBaseline` is a no-op.
 *   4. Mixed multi-source batch (`coverage.started` + `coverage.complete`): isolates
 *      fast path from journaled path cleanly.
 *   5. Concurrent `enableBeliefLedger` mid-walk stops without emitting stale
 *      `coverage.complete`, and target-page TOCTOU drift (even between the initial
 *      `FOR SHARE` peek and the `FOR UPDATE` delete tx) aborts without stopping an
 *      incomplete baseline.
 *   6. `--dry-run` preview alias (including `visibility --propose --dry-run`) and
 *      scope-preserving `--dry-run --apply` refusal (`--limit`, `--batch-size`,
 *      `--source` preserved in `fix.argv` and never reconstructing `--apply` without
 *      global routing flags like `--brain`).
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
import { enableBeliefLedger, latestCoverage, stopIncompleteBaselineInTx } from '../src/core/belief/coverage.ts';
import {
  coverageIntervals,
  orphanLifetimes,
  scanBeliefDrift,
  unmarkedPublications,
} from '../src/core/belief/coverage-report.ts';
import { restampSource } from '../src/core/access/policy.ts';
import { readPageAtTime, remoteMayRead } from '../src/core/belief/page-at-time.ts';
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

async function dbNow(engine: BrainEngine): Promise<Date> {
  const [{ now }] = await engine.executeRaw<{ now: string }>('SELECT clock_timestamp()::text AS now');
  return new Date(now);
}

const tick = (ms = 25) => new Promise(resolve => setTimeout(resolve, ms));

for (const engineCase of testBackends().map(beliefEngineCase)) {
  describe(`prune-noisy-mentions belief ledger fast path (${engineCase.name})`, () => {
    test('incomplete baseline (coverage.started): appends one coverage.stopped row, 0 link.retracted, target-only lock, no false attribution on later writes, 0 drift after re-enable', async () => {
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

        const beforeId = await b.lastId();
        const { proxy, calls } = spyLockPageKeys(b.engine);
        const scope = await resolveRepairScope(b.engine, b.sourceId);
        const ctx: OperationContext = { ...b.ctx, engine: proxy };

        const res = await runRepair(ctx, pruneNoisyMentionsRepair, scope, {
          apply: true,
          explicit: true,
          batchSize: 100,
        });
        expect(res.complete).toBe(true);
        const details = res.details as {
          deleted_edges: number;
          remaining_edges: number;
          stopped_incomplete_baselines?: string[];
        };
        expect(details.deleted_edges).toBe(6);
        expect(details.remaining_edges).toBe(0);
        expect(details.stopped_incomplete_baselines).toEqual([b.sourceId]);
        const rendered = pruneNoisyMentionsRepair.render!(details, { diff: false }).join('\n');
        expect(rendered).toContain('stopped_incomplete_baselines');
        expect(rendered).toContain('gbrain beliefs enable --source <id>');

        // Exactly 1 new belief_events row: canonical coverage.stopped (0 link.retracted!).
        const newEvents = await b.events(beforeId);
        expect(newEvents).toHaveLength(1);
        expect(newEvents[0]!.event_type).toBe('coverage.stopped');
        expect((newEvents[0]!.cause as { reason?: string } | null)?.reason).toBe('incomplete_baseline_pruned');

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

        // Subsequent ordinary write to a previously baselined page emits ZERO belief_events
        // (proving no false link.retracted attribution while coverage is stopped).
        const afterStopId = await b.lastId();
        await b.put('notes/n2', beliefPage({
          type: 'note',
          title: 'Note 2',
          prose: 'Updated note 2 body referencing Kubernetes.',
        }));
        expect(await b.events(afterStopId)).toHaveLength(0);

        // Zero drift, zero preimage gaps, zero orphans, zero unmarked publications immediately after prune.
        expect((await scanBeliefDrift(b.engine, b.sourceId, { deep: true })).drifted).toEqual([]);
        expect(await preimageGaps(b.engine, b.sourceId, { deep: true })).toEqual([]);
        expect((await orphanLifetimes(b.engine, b.sourceId, 20, { deep: true })).count).toBe(0);
        expect(await unmarkedPublications(b.engine, b.sourceId, 1000, { deep: true })).toEqual([]);

        // Running enableBeliefLedger afterward builds a fresh post-prune baseline with 0 drift and doctor ok.
        const completed = await enableBeliefLedger(b.engine, b.sourceId);
        expect(completed.complete).toBe(true);
        expect((await scanBeliefDrift(b.engine, b.sourceId, { deep: true })).drifted).toEqual([]);
        expect(await preimageGaps(b.engine, b.sourceId, { deep: true })).toEqual([]);
        expect((await orphanLifetimes(b.engine, b.sourceId, 20, { deep: true })).count).toBe(0);
        expect(await unmarkedPublications(b.engine, b.sourceId, 1000, { deep: true })).toEqual([]);
        expect((await doctorCheck(b)).status).toBe('ok');
      }, { managed: false, enable: false, databaseUrl: engineCase.databaseUrl });
    }, 180_000);

    test('readPageAtTime (known_as_of) stays live for unedited pages across coverage.stopped + re-enable, preserves visibility transitions at unchanged revision, and keeps pre-edit body for edited pages', async () => {
      await beliefBrain(async b => {
        await seedNoisyMentions(b, 3);
        // Seed a page restricted by a real folder access rule (recorded visibility='private'), then
        // widen via restampSource during the stopped gap without changing knowledge_revision.
        await b.put('notes/n0-vis', beliefPage({
          type: 'note',
          title: 'Folder Restricted Note',
          prose: 'Originally folder-restricted prose.',
        }));
        await b.engine.executeRaw(
          `INSERT INTO access_policy_state (source_id) VALUES ($1) ON CONFLICT (source_id) DO NOTHING`,
          [b.sourceId],
        );
        await b.engine.executeRaw(
          `INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision)
           VALUES ($1, 'priv-notes', 'notes/n0-vis/', ARRAY['member:owner-example'], 1)`,
          [b.sourceId],
        );
        // Put the restricted page under the rule prefix (lexicographically before notes/n3).
        await b.put('notes/n0-vis/doc', beliefPage({
          type: 'note',
          title: 'Folder Restricted Doc',
          prose: 'Originally folder-restricted prose.',
        }));
        await restampSource(b.engine, b.sourceId);

        // Interrupt after baselining companies/*, notes/n0-vis/doc, notes/n1, notes/n2 so they exist in run #1.
        __setBeliefEmitterFaultForTests(drafts => {
          if (drafts.some(d => d.eventType === 'baseline' && d.slug === 'notes/n3')) {
            throw new Error('stop_after_n2');
          }
          return drafts;
        });
        await expect(enableBeliefLedger(b.engine, b.sourceId)).rejects.toThrow('stop_after_n2');
        __setBeliefEmitterFaultForTests(null);

        await tick(30);
        const tDuringFirstRun = await dbNow(b.engine);
        await tick(30);

        // Fast-path prune stops the incomplete baseline cleanly.
        const scope = await resolveRepairScope(b.engine, b.sourceId);
        const res = await runRepair(b.ctx, pruneNoisyMentionsRepair, scope, {
          apply: true,
          explicit: true,
          batchSize: 100,
        });
        expect((res.details as { deleted_edges: number }).deleted_edges).toBe(3);
        expect((res.details as { stopped_incomplete_baselines?: string[] }).stopped_incomplete_baselines).toEqual([b.sourceId]);

        // Remove the folder access rule and restampSource WITHOUT changing knowledge_revision
        // (exact production restampSource path from src/core/access/policy.ts:200).
        await b.engine.executeRaw('DELETE FROM access_rules WHERE source_id = $1', [b.sourceId]);
        await restampSource(b.engine, b.sourceId);

        // Edit notes/n2 during the stopped interval while leaving notes/n1 untouched.
        await b.put('notes/n2', beliefPage({
          type: 'note',
          title: 'Note 2',
          prose: 'Edited note 2 during stopped gap.',
        }));

        await tick(30);
        const completed = await enableBeliefLedger(b.engine, b.sourceId);
        expect(completed.complete).toBe(true);
        await tick(30);
        const tAfterReenable = await dbNow(b.engine);

        // Unedited page (notes/n1): repeat baseline with unchanged revision_after collapses,
        // so known_as_of BOTH before coverage.stopped AND after re-enable returns body: 'live'.
        const n1BeforeStop = await readPageAtTime(b.engine, {
          sourceId: b.sourceId,
          slug: 'notes/n1',
          at: tDuringFirstRun,
          withBodies: true,
        });
        expect(n1BeforeStop.current?.body).toBe('live');
        expect(n1BeforeStop.current?.body_reason).toBeUndefined();
        expect(n1BeforeStop.current?.page?.compiled_truth).toContain('Status update 1');

        const n1AfterReenable = await readPageAtTime(b.engine, {
          sourceId: b.sourceId,
          slug: 'notes/n1',
          at: tAfterReenable,
          withBodies: true,
        });
        expect(n1AfterReenable.current?.body).toBe('live');
        expect(n1AfterReenable.current?.body_reason).toBeUndefined();
        expect(n1AfterReenable.current?.page?.compiled_truth).toContain('Status update 1');

        // Edited page (notes/n2): before stop reads its pre-edit version; after re-enable reads live body.
        const n2BeforeStop = await readPageAtTime(b.engine, {
          sourceId: b.sourceId,
          slug: 'notes/n2',
          at: tDuringFirstRun,
          withBodies: true,
        });
        expect(n2BeforeStop.current?.body).toBe('version');
        expect(n2BeforeStop.current?.body_reason).toBeUndefined();
        expect(n2BeforeStop.current?.page?.compiled_truth).toContain('Status update 2');

        const n2AfterReenable = await readPageAtTime(b.engine, {
          sourceId: b.sourceId,
          slug: 'notes/n2',
          at: tAfterReenable,
          withBodies: true,
        });
        expect(n2AfterReenable.current?.body).toBe('live');
        expect(n2AfterReenable.current?.page?.compiled_truth).toContain('Edited note 2 during stopped gap.');

        // Visibility-changed page at unchanged revision (notes/n0-vis):
        // before stop stays private for remoteMayRead (and live locally); after re-enable is world-readable AND live!
        const visBeforeStop = await readPageAtTime(b.engine, {
          sourceId: b.sourceId,
          slug: 'notes/n0-vis/doc',
          at: tDuringFirstRun,
          withBodies: true,
        });
        expect(visBeforeStop.current?.event.visibility).toBe('private');
        expect(visBeforeStop.current?.body).toBe('live');
        expect(await remoteMayRead(b.engine, visBeforeStop.page_id, visBeforeStop.current!)).toBe(false);

        const visAfterReenable = await readPageAtTime(b.engine, {
          sourceId: b.sourceId,
          slug: 'notes/n0-vis/doc',
          at: tAfterReenable,
          withBodies: true,
        });
        expect(visAfterReenable.current?.event.visibility).toBe('world');
        expect(visAfterReenable.current?.body).toBe('live');
        expect(visAfterReenable.current?.page?.compiled_truth).toContain('Originally folder-restricted prose.');
        expect(await remoteMayRead(b.engine, visAfterReenable.page_id, visAfterReenable.current!)).toBe(true);
      }, { managed: true, enable: false, databaseUrl: engineCase.databaseUrl });
    }, 180_000);

    test('completed managed baseline (links_certified: journaled_only): stays 100% ledger-consistent and stopIncompleteBaselineInTx is a no-op', async () => {
      await beliefBrain(async b => {
        await seedNoisyMentions(b, 4);
        await b.enable();

        const stopPub = await b.engine.transaction(async tx => {
          await tx.executeRaw('SELECT id FROM sources WHERE id = $1 FOR UPDATE', [b.sourceId]);
          return stopIncompleteBaselineInTx(tx, b.sourceId, 'incomplete_baseline_pruned');
        });
        expect(stopPub).toBeNull();
        expect((await latestCoverage(b.engine, b.sourceId))?.type).toBe('coverage.complete');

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
        expect((res.details as { stopped_incomplete_baselines?: string[] }).stopped_incomplete_baselines).toBeUndefined();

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

    test('target-page TOCTOU fence aborts cleanly without stopping an incomplete baseline when drifted before delete, and halts mid-run on alias mutation', async () => {
      await beliefBrain(async b => {
        await seedNoisyMentions(b, 4);
        // Start incomplete baseline with 0 pages baselined (interrupt on first baseline).
        __setBeliefEmitterFaultForTests(drafts => {
          if (drafts.some(d => d.eventType === 'baseline')) throw new Error('stop_immediately');
          return drafts;
        });
        await expect(enableBeliefLedger(b.engine, b.sourceId)).rejects.toThrow('stop_immediately');
        __setBeliefEmitterFaultForTests(null);

        // Part A: mutate target aliases right BETWEEN the initial FOR SHARE peek and the FOR UPDATE
        // delete transaction -> prune MUST abort with 0 deleted edges AND MUST NOT append coverage.stopped.
        const beforeDriftId = await b.lastId();
        let txSeen = 0;
        const origTx = b.engine.transaction.bind(b.engine);
        const earlyDriftEngine = new Proxy(b.engine, {
          get(target, prop, receiver) {
            if (prop === 'transaction') {
              return async <T>(fn: (tx: BrainEngine) => Promise<T>): Promise<T> => {
                const res = await origTx(fn);
                txSeen++;
                // tx #1 is plan(), tx #2 is the initial FOR SHARE peek -> mutate alias right before tx #3 (FOR UPDATE).
                if (txSeen === 2) {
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
        const earlyRes = await runRepair({ ...b.ctx, engine: earlyDriftEngine }, pruneNoisyMentionsRepair, scope, {
          apply: true,
          explicit: true,
          batchSize: 2,
        });
        expect((earlyRes.details as { deleted_edges: number }).deleted_edges).toBe(0);
        expect((earlyRes.details as { remaining_edges: number }).remaining_edges).toBe(4);
        expect((earlyRes.details as { stopped_incomplete_baselines?: string[] }).stopped_incomplete_baselines).toBeUndefined();
        expect(await b.events(beforeDriftId)).toHaveLength(0);
        expect((await latestCoverage(b.engine, b.sourceId))?.type).toBe('coverage.started');

        // Clear the alias, then verify Part B: drift between batch #1 and batch #2 halts cleanly.
        await b.engine.setPageAliases('companies/status', b.sourceId, []);
        const beforePartBId = await b.lastId();
        let deletesSeen = 0;
        const midDriftEngine = new Proxy(b.engine, {
          get(target, prop, receiver) {
            if (prop === 'transaction') {
              return async <T>(fn: (tx: BrainEngine) => Promise<T>): Promise<T> => {
                let sawDelete = false;
                const res = await origTx(tx => fn(new Proxy(tx, {
                  get(txTarget, txProp, txReceiver) {
                    if (txProp === 'executeRaw') {
                      return async (sql: string, params?: unknown[]) => {
                        if (sql.includes('DELETE FROM links l')) sawDelete = true;
                        return txTarget.executeRaw(sql, params);
                      };
                    }
                    const v = Reflect.get(txTarget, txProp, txReceiver);
                    return typeof v === 'function' ? v.bind(txTarget) : v;
                  },
                }) as BrainEngine));
                if (sawDelete) {
                  deletesSeen++;
                  if (deletesSeen === 1) {
                    await b.engine.setPageAliases('companies/status', b.sourceId, ['status corp']);
                  }
                }
                return res;
              };
            }
            const v = Reflect.get(target, prop, receiver);
            return typeof v === 'function' ? v.bind(target) : v;
          },
        }) as BrainEngine;

        const midRes = await runRepair({ ...b.ctx, engine: midDriftEngine }, pruneNoisyMentionsRepair, scope, {
          apply: true,
          explicit: true,
          batchSize: 2,
        });
        expect((midRes.details as { deleted_edges: number }).deleted_edges).toBe(2);
        expect((midRes.details as { remaining_edges: number }).remaining_edges).toBe(2);
        expect((midRes.details as { stopped_incomplete_baselines?: string[] }).stopped_incomplete_baselines).toEqual([b.sourceId]);

        const partBEvents = await b.events(beforePartBId);
        expect(partBEvents).toHaveLength(1);
        expect(partBEvents[0]!.event_type).toBe('coverage.stopped');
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

        const secondBeforeId = Number((await b.engine.executeRaw<{ id: string }>(
          'SELECT COALESCE(max(id), 0)::text AS id FROM belief_events WHERE source_id = $1',
          [secondSource],
        ))[0]!.id);
        const completeBeforeId = Number((await b.engine.executeRaw<{ id: string }>(
          'SELECT COALESCE(max(id), 0)::text AS id FROM belief_events WHERE source_id = $1',
          [b.sourceId],
        ))[0]!.id);

        const { proxy: spyEngine, calls: lockedKeys } = spyLockPageKeys(b.engine);
        let injectedNowaitBusy = false;
        const origSpyTx = spyEngine.transaction.bind(spyEngine);
        const contendedEngine = new Proxy(spyEngine, {
          get(target, prop, receiver) {
            if (prop === 'transaction') {
              return async <T>(fn: (tx: BrainEngine) => Promise<T>): Promise<T> =>
                origSpyTx(async tx => fn(new Proxy(tx, {
                  get(txTarget, txProp, txReceiver) {
                    if (txProp === 'executeRaw') {
                      return async (sql: string, params?: unknown[]) => {
                        if (!injectedNowaitBusy && sql.includes('FOR UPDATE NOWAIT')) {
                          injectedNowaitBusy = true;
                          const busy = Object.assign(new Error('could not obtain lock on row in relation "sources"'), { code: '55P03' });
                          throw busy;
                        }
                        return txTarget.executeRaw(sql, params);
                      };
                    }
                    const v = Reflect.get(txTarget, txProp, txReceiver);
                    return typeof v === 'function' ? v.bind(txTarget) : v;
                  },
                }) as BrainEngine));
            }
            const v = Reflect.get(target, prop, receiver);
            return typeof v === 'function' ? v.bind(target) : v;
          },
        }) as BrainEngine;

        const scope = await resolveRepairScope(b.engine);
        const res = await runRepair({ ...b.ctx, engine: contendedEngine }, pruneNoisyMentionsRepair, scope, {
          apply: true,
          explicit: true,
          batchSize: 100,
        });
        expect(injectedNowaitBusy).toBe(true);
        expect(res.complete).toBe(true);
        expect((res.details as { deleted_edges: number }).deleted_edges).toBe(6);
        expect((res.details as { remaining_edges: number }).remaining_edges).toBe(0);
        expect((res.details as { stopped_incomplete_baselines?: string[] }).stopped_incomplete_baselines).toEqual([secondSource]);

        // secondSource got ONLY 1 coverage.stopped event (0 link.retracted) and ZERO origin page locks.
        const secondNew = await b.engine.executeRaw<{ event_type: string }>(
          'SELECT event_type FROM belief_events WHERE source_id = $1 AND id > $2',
          [secondSource, secondBeforeId],
        );
        expect(secondNew.map(e => e.event_type)).toEqual(['coverage.stopped']);
        for (const keys of lockedKeys) {
          expect(keys.some(k => k.sourceId === secondSource)).toBe(false);
        }

        // Verify FOR UPDATE NOWAIT contention (SQLSTATE 55P03) retries cleanly and commits atomically on retry.
        // b.sourceId (coverage.complete) got exact 1:1 link.retracted journaling and 0 drift.
        const completeNew = await b.engine.executeRaw<{ event_type: string }>(
          'SELECT event_type FROM belief_events WHERE source_id = $1 AND id > $2',
          [b.sourceId, completeBeforeId],
        );
        expect(completeNew.filter(e => e.event_type === 'link.retracted')).toHaveLength(3);
        expect((await scanBeliefDrift(b.engine, b.sourceId, { deep: true })).drifted).toEqual([]);

        // Re-enabling secondSource builds a fresh post-prune baseline with 0 drift.
        const resumed = await enableBeliefLedger(b.engine, secondSource);
        expect(resumed.complete).toBe(true);
        expect((await scanBeliefDrift(b.engine, secondSource, { deep: true })).drifted).toEqual([]);
        expect(await preimageGaps(b.engine, secondSource, { deep: true })).toEqual([]);
        expect(await preimageGaps(b.engine, b.sourceId, { deep: true })).toEqual([]);
      }, { managed: false, enable: false, databaseUrl: engineCase.databaseUrl });
    }, 180_000);

    test('concurrent prune during enableBeliefLedger halts the in-flight run without stale coverage.complete (safe across binary versions)', async () => {
      await beliefBrain(async b => {
        await seedNoisyMentions(b, 4);
        const scope = await resolveRepairScope(b.engine, b.sourceId);

        let prunedMidWalk = false;
        const origExec = b.engine.executeRaw.bind(b.engine);
        const midWalkEngine = new Proxy(b.engine, {
          get(target, prop, receiver) {
            if (prop === 'executeRaw') {
              return async <T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> => {
                const rows = await origExec<T>(sql, params);
                if (!prunedMidWalk && sql.includes('FROM pages p WHERE p.source_id = $1') && sql.includes("event_type = 'baseline'") && rows.length === 0) {
                  prunedMidWalk = true;
                  const pruneRes = await runRepair(b.ctx, pruneNoisyMentionsRepair, scope, {
                    apply: true,
                    explicit: true,
                    batchSize: 100,
                  });
                  expect((pruneRes.details as { stopped_incomplete_baselines?: string[] }).stopped_incomplete_baselines).toEqual([b.sourceId]);
                }
                return rows;
              };
            }
            const v = Reflect.get(target, prop, receiver);
            return typeof v === 'function' ? v.bind(target) : v;
          },
        }) as BrainEngine;

        // The in-flight enableBeliefLedger (identical to older binaries' appendCoverage check)
        // sees coverage.stopped and MUST NOT emit coverage.complete over stale baselines.
        const halted = await enableBeliefLedger(midWalkEngine, b.sourceId);
        expect(prunedMidWalk).toBe(true);
        expect(halted.complete).toBe(false);
        expect(halted.certified).toBe(false);
        expect((await latestCoverage(b.engine, b.sourceId))?.type).toBe('coverage.stopped');

        // Running enableBeliefLedger cleanly afterward starts a fresh interval and certifies with 0 drift.
        const completed = await enableBeliefLedger(b.engine, b.sourceId);
        expect(completed.complete).toBe(true);
        expect(completed.certified).toBe(true);
        expect(completed.pages).toBe(6);
        expect((await scanBeliefDrift(b.engine, b.sourceId, { deep: true })).drifted).toEqual([]);
        expect(await preimageGaps(b.engine, b.sourceId, { deep: true })).toEqual([]);
        expect((await doctorCheck(b)).status).toBe('ok');
        const intervals = await coverageIntervals(b.engine, b.sourceId);
        expect(intervals.length).toBe(2);
        expect(intervals[0]!.stopped_at).not.toBeNull();
        expect(intervals[1]!.baseline.complete).toBe(true);
        expect(intervals[1]!.certified).toBe(true);
        expect(intervals[1]!.links_certified).toBe('journaled_only');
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

  test('parseRepairArgs accepts --dry-run and rejects conflicting --dry-run --apply while preserving every scope/limit flag', () => {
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
    expect(parseRepairArgs(['visibility', '--propose', '--dry-run'])).toMatchObject({
      kind: 'visibility',
      propose: true,
      dryRun: true,
      apply: false,
    });
    expect(() => parseRepairArgs(['visibility', '--propose', '--dry-run', '--apply'])).toThrow(/--dry-run.*--apply|--apply.*--dry-run/);
    expect(() => parseRepairArgs(['prune-noisy-mentions', '--dry-run=true'])).toThrow(/does not accept a value/);
    expect(REPAIR_HELP).toContain('--dry-run');

    let err: OperationError | undefined;
    try {
      parseRepairArgs(['prune-noisy-mentions', '--limit', '1', '--batch-size', '500', '--source', 'default', '--dry-run', '--apply']);
    } catch (e) {
      err = e as OperationError;
    }
    expect(err).toBeInstanceOf(OperationError);
    expect(err!.code).toBe('invalid_params');
    expect(err!.fix?.argv).toEqual([
      'gbrain', 'repair', 'prune-noisy-mentions', '--limit', '1', '--batch-size', '500', '--source', 'default', '--dry-run', '--json',
    ]);
    expect(err!.suggestion).toContain('Drop --apply to preview');
    expect(err!.suggestion).toContain('without --dry-run to apply');
    expect(err!.suggestion).not.toContain('gbrain repair ');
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
      await withEnv({ GBRAIN_HOME: home }, () => runRepairCommand(engine, ['prune-noisy-mentions', '--limit', '1', '--dry-run', '--apply']));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(OperationError);
    expect((caught as OperationError).code).toBe('invalid_params');
    expect((caught as OperationError).fix?.argv).toEqual([
      'gbrain', 'repair', 'prune-noisy-mentions', '--limit', '1', '--dry-run', '--json',
    ]);
    expect((caught as OperationError).suggestion).not.toContain('gbrain repair ');
    const stillRemaining = await engine.executeRaw<{ n: string }>("SELECT count(*)::text AS n FROM links WHERE link_source = 'mentions'");
    expect(Number(stillRemaining[0]!.n)).toBe(1);
  }, 60_000);
});
