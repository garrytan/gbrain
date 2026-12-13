/** Actual coverage and buffered access-log callers must serve Rust without raw SQL. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { readMentionCoverage } from '../../src/core/mentions/coverage.ts';
import { recordAccessRead, flushAccessReadLog, droppedAccessReads, __resetAccessReadLogForTests, pruneAccessReadLog } from '../../src/core/access/read-log.ts';
const { parityTest } = parityArms(testBackends());
const strict = async <T>(read: () => Promise<T>): Promise<T> => read().catch(error => { throw new Error(error.message, { cause: error }); });
parityTest('mention coverage reads typed source status without losing pending pages', { methods: ['getConfig', 'putPage'] }, async engine => {
  await engine.putPage('notes/coverage-example', { type: 'note', title: 'Coverage example', compiled_truth: 'A page awaits scanning.', timeline: '', frontmatter: {} });
  const coverage = await strict(() => readMentionCoverage(engine, ['default']));
  expect(coverage.state).toBe('pending'); expect(coverage.pending_pages).toBe(1);
  expect(await strict(() => readMentionCoverage(engine, []))).toEqual({ state: 'complete', pending_pages: 0, last_pass_at: null });
  await engine.setConfig('mentions.auto_link', 'false');
  expect((await strict(() => readMentionCoverage(engine, ['default']))).state).toBe('disabled');
  return coverage;
});
parityTest('buffered access reads persist and retention pruning uses typed members', { methods: ['getConfig'] }, async engine => {
  __resetAccessReadLogForTests();
  try {
    recordAccessRead(engine, { member: 'alice-example', audience: null, operation: 'search', transport: 'stdio', result_code: 'ok', page_ids: [] });
    await flushAccessReadLog();
    expect(droppedAccessReads()).toBe(0);
    await strict(() => pruneAccessReadLog(engine, 365, 1));
    return { dropped: droppedAccessReads() };
  } finally { __resetAccessReadLogForTests(); }
});
