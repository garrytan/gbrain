/**
 * Regression tests for failed doctor reads reporting warn/unknown instead of ok.
 *
 * 1. Protects: link_resolution_opportunity, pool_budget, content_sanity_audit_recent,
 *    wedged_queue, and search_mode report read failures via checkError (warn,
 *    details.health='unknown', fix_unavailable_reason='check_errored') instead of ok;
 *    segmented-page count errors propagate unless the body_storage column is absent;
 *    missing pages / minion_jobs tables stay clean ok skips.
 * 2. Fails when: any of these catches reverts to unconditional status: 'ok' or silently
 *    coerces a segmented-page read error to zero.
 * 3. Real seams: exported doctor check functions and contentSanityEntry with failing engines.
 */
import { describe, expect, test } from 'bun:test';
import type { Check } from '../src/commands/doctor.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { checkLinkResolutionOpportunity } from '../src/commands/doctor/checks/calibration.ts';
import { checkPoolBudget } from '../src/commands/doctor/checks/consolidation-cycle.ts';
import { contentSanityEntry } from '../src/commands/doctor/checks/content-quality.ts';
import { computeWedgedQueueCheck } from '../src/commands/doctor/checks/queue-jobs.ts';
import { checkSearchMode } from '../src/commands/doctor/checks/search-eval.ts';

const dropped = () => new Error('connection terminated');
const missingRelation = (table: string) =>
  Object.assign(new Error(`relation "${table}" does not exist`), { code: '42P01' });
const missingColumn = (col: string) =>
  Object.assign(new Error(`column "${col}" does not exist`), { code: '42703' });
const noopProgress = new Proxy({}, { get: () => () => undefined });

function expectUnknownCheckError(check: Check, name: string, errText = 'connection terminated') {
  expect(check.name).toBe(name);
  expect(check.status).toBe('warn');
  expect(check.message).toContain(errText);
  expect(check.details).toEqual({ health: 'unknown' });
  expect(check.fix_unavailable_reason).toBe('check_errored');
}

describe('doctor checks report failed reads as unknown, not ok', () => {
  test('link_resolution_opportunity warns on dropped connection, skips only missing pages table', async () => {
    const engineWith = (err: Error) => ({
      getConfig: async () => null,
      getAllSlugs: async () => { throw err; },
    });
    expectUnknownCheckError(
      await checkLinkResolutionOpportunity(engineWith(dropped()) as never),
      'link_resolution_opportunity',
    );
    const skip = await checkLinkResolutionOpportunity(engineWith(missingRelation('pages')) as never);
    expect(skip.status).toBe('ok');
    expect(skip.message).toBe('Skipped (pages table unavailable)');
    const otherMissing = await checkLinkResolutionOpportunity(engineWith(missingRelation('content_chunks')) as never);
    expect(otherMissing.status).toBe('warn');
    expect(otherMissing.details).toEqual({ health: 'unknown' });
  });

  test('link_resolution_opportunity propagates non-schema errors in segmented-page count', async () => {
    let calls = 0;
    const failingEngine = {
      getConfig: async () => null,
      getAllSlugs: async () => new Set(['notes/a']),
      executeRaw: async () => {
        if (calls++ === 0) return [{ compiled_truth: null, timeline: null }];
        throw dropped();
      },
    };
    expectUnknownCheckError(
      await checkLinkResolutionOpportunity(failingEngine as never),
      'link_resolution_opportunity',
    );

    let missingColCalls = 0;
    const preSegmentedEngine = {
      getConfig: async () => null,
      getAllSlugs: async () => new Set(['notes/a']),
      executeRaw: async () => {
        if (missingColCalls++ === 0) return [{ compiled_truth: 'plain text', timeline: null }];
        throw missingColumn('body_storage');
      },
    };
    const okCheck = await checkLinkResolutionOpportunity(preSegmentedEngine as never);
    expect(okCheck.status).toBe('ok');
  });

  test('contentSanityEntry propagates non-schema errors in segmented-page counts', async () => {
    let oversizedCalls = 0;
    const engine = {
      kind: 'pglite',
      getConfig: async () => null,
      executeRaw: async (sql: string) => {
        if (sql.includes('body_storage')) throw dropped();
        if (sql.includes('octet_length')) {
          oversizedCalls++;
          return oversizedCalls === 1 ? [] : [{ n: 0, chunkless: 0 }];
        }
        return [];
      },
    };
    const checks = await contentSanityEntry.run({
      engine,
      args: [],
      progress: noopProgress,
    } as unknown as DoctorContext) as Check[];
    const oversized = checks.find((c) => c.name === 'oversized_pages')!;
    const scraper = checks.find((c) => c.name === 'scraper_junk_pages')!;
    expectUnknownCheckError(oversized, 'oversized_pages');
    expectUnknownCheckError(scraper, 'scraper_junk_pages');
  });

  test('pool_budget warns with unknown health when budget resolution throws', async () => {
    const check = await checkPoolBudget({} as never, {
      resolveMaxConnections: () => { throw new Error('pool config unreadable'); },
    });
    expectUnknownCheckError(check, 'pool_budget', 'pool config unreadable');
  });

  test('wedged_queue warns on dropped connection, skips only missing minion_jobs table', async () => {
    const engineWith = (err: Error) => ({
      kind: 'postgres',
      listQueueWedgeCounts: async () => { throw err; },
    });
    expectUnknownCheckError(
      await computeWedgedQueueCheck(engineWith(dropped()) as never),
      'wedged_queue',
    );
    const skip = await computeWedgedQueueCheck(engineWith(missingRelation('minion_jobs')) as never);
    expect(skip.status).toBe('ok');
    expect(skip.message).toBe('Skipped (minion_jobs table unavailable)');
    const otherMissing = await computeWedgedQueueCheck(engineWith(missingRelation('pages')) as never);
    expect(otherMissing.status).toBe('warn');
    expect(otherMissing.details).toEqual({ health: 'unknown' });
  });

  test('search_mode warns with unknown health when config read throws', async () => {
    const engine = {
      getConfig: async () => { throw dropped(); },
      listConfigKeys: async () => [],
    };
    expectUnknownCheckError(await checkSearchMode(engine as never), 'search_mode');
  });
});
