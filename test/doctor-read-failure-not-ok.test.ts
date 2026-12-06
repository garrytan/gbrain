/**
 * Doctor checks that answered ok ("Skipped (...)" or "Could not read ...") when their read threw, so a
 * dropped connection or a statement timeout read as a healthy result. The sibling of #10948 and #9924.
 *
 * 1. Protects: link_resolution_opportunity, wedged_queue and search_mode report a failed read as a warn
 *    through checkError (health unknown, check_errored); only a missing table stays a clean ok skip.
 * 2. Fails when: any of these catches goes back to an unconditional status: 'ok'.
 * 3. Real seams: the exported check functions with an engine whose read rejects.
 */
import { describe, expect, test } from 'bun:test';
import { checkLinkResolutionOpportunity } from '../src/commands/doctor/checks/calibration.ts';
import { computeWedgedQueueCheck } from '../src/commands/doctor/checks/queue-jobs.ts';
import { checkSearchMode } from '../src/commands/doctor/checks/search-eval.ts';
import type { Check } from '../src/commands/doctor.ts';

const dropped = () => new Error('connection terminated');
const missing = (table: string) => Object.assign(new Error(`relation "${table}" does not exist`), { code: '42P01' });

function expectUnknown(check: Check, name: string) {
  expect(check.name).toBe(name);
  expect(check.status).toBe('warn');
  expect(check.message).toContain('connection terminated');
  expect(check.details).toEqual({ health: 'unknown' });
  expect(check.fix_unavailable_reason).toBe('check_errored');
}

describe('doctor checks whose read throws report unknown, not ok', () => {
  test('link_resolution_opportunity', async () => {
    const engine = (err: Error) => ({ getConfig: async () => null, getAllSlugs: async () => { throw err; } });
    expectUnknown(await checkLinkResolutionOpportunity(engine(dropped()) as never), 'link_resolution_opportunity');
    const skip = await checkLinkResolutionOpportunity(engine(missing('pages')) as never);
    expect(skip.status).toBe('ok');
    expect(skip.message).toBe('Skipped (pages table unavailable)');
    expect((await checkLinkResolutionOpportunity(engine(missing('content_chunks')) as never)).status).toBe('warn');
  });

  test('link_resolution_opportunity: a failed segmented-page count is not read as zero', async () => {
    let calls = 0;
    const engine = {
      getConfig: async () => null,
      getAllSlugs: async () => new Set(['a']),
      executeRaw: async () => { if (calls++ === 0) return [{ compiled_truth: null, timeline: null }]; throw dropped(); },
    };
    expectUnknown(await checkLinkResolutionOpportunity(engine as never), 'link_resolution_opportunity');
  });

  test('wedged_queue', async () => {
    const engine = (err: Error) => ({ kind: 'postgres', listQueueWedgeCounts: async () => { throw err; } });
    expectUnknown(await computeWedgedQueueCheck(engine(dropped()) as never), 'wedged_queue');
    const skip = await computeWedgedQueueCheck(engine(missing('minion_jobs')) as never);
    expect(skip.status).toBe('ok');
    expect(skip.message).toBe('Skipped (minion_jobs table unavailable)');
    expect((await computeWedgedQueueCheck(engine(missing('pages')) as never)).status).toBe('warn');
  });

  test('search_mode', async () => {
    const engine = { getConfig: async () => { throw dropped(); }, listConfigKeys: async () => [] };
    expectUnknown(await checkSearchMode(engine as never), 'search_mode');
  });
});
