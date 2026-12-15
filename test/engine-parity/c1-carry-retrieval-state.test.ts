/** Actual coverage and buffered access-log callers must serve Rust without raw SQL. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { INDEX_VERSION_STAMP, MENTION_EXTRACTOR_VERSION, ALIAS_DERIVATION_VERSION } from '../../src/core/mentions/pass.ts';
import { readMentionCoverage } from '../../src/core/mentions/coverage.ts';
import { recordAccessRead, flushAccessReadLog, droppedAccessReads, __resetAccessReadLogForTests, pruneAccessReadLog } from '../../src/core/access/read-log.ts';
const { parityTest } = parityArms(testBackends());
const strict = async <T>(read: () => Promise<T>): Promise<T> => read().catch(error => { throw new Error(error.message, { cause: error }); });
parityTest('mention coverage reads typed source status without losing pending pages', { methods: ['putPage'] }, async engine => {
  await engine.putPage('notes/coverage-example', { type: 'note', title: 'Coverage example', compiled_truth: 'A page awaits scanning.', timeline: '', frontmatter: {} });
  const coverage = await strict(() => readMentionCoverage(engine, ['default']));
  expect(coverage.state).toBe('pending'); expect(coverage.pending_pages).toBe(1);
  expect(await strict(() => readMentionCoverage(engine, []))).toEqual({ state: 'complete', pending_pages: 0, last_pass_at: null });
  await engine.setConfig('mentions.auto_link', 'false');
  expect((await strict(() => readMentionCoverage(engine, ['default']))).state).toBe('disabled');
  return coverage;
});
parityTest('buffered access reads use raw SQL on SQL engines and typed members on Rust, with direct typed insert and prune parity', { methods: ['insertAccessReadLogRows', 'pruneAccessReadLogRows'] }, async (engine, backend) => {
  __resetAccessReadLogForTests();
  try {
    recordAccessRead(engine, { member: 'alice-example', audience: null, operation: 'search', transport: 'stdio', result_code: 'ok', page_ids: [] });
    await flushAccessReadLog();
    expect(droppedAccessReads()).toBe(0);
    await strict(() => pruneAccessReadLog(engine, 365, 1));
    // coverage.test requires a nonempty declaration on each case. These disjoint direct calls back it on every arm.
    const row = { member: 'typed-fixture', audience: null, transport: 'stdio', result_code: 'ok', page_ids: [] };
    const inserted = await engine.insertAccessReadLogRows([
      { ...row, created_at: '2000-01-01T00:00:00Z', operation: 'typed-remove' },
      { ...row, created_at: '2099-01-01T00:00:00Z', operation: 'typed-keep' },
    ]);
    const read = async () => {
      let rows: Array<{ member: string; operation: string; transport: string; result_code: string }>;
      if (backend === 'rust') {
        const brain = (await (engine as RustEngine).storeFor('insertAccessReadLogRows')).brain;
        rows = await brain.readAccessReadLog({ since: '1970-01-01T00:00:00Z', member: 'typed-fixture', limit: 10 });
      } else rows = await engine.executeRaw<typeof rows[number]>("SELECT member, operation, transport, result_code FROM access_read_log WHERE member='typed-fixture' ORDER BY id DESC");
      return JSON.stringify(rows.map(({ member, operation, transport, result_code }) => ({ member, operation, transport, result_code })));
    };
    const before = await read();
    expect(JSON.parse(before).map((r: { operation: string }) => r.operation)).toEqual(['typed-keep', 'typed-remove']);
    const pruned = await engine.pruneAccessReadLogRows(365, 100);
    const after = await read();
    expect(JSON.parse(after).map((r: { operation: string }) => r.operation)).toEqual(['typed-keep']);
    return { dropped: droppedAccessReads(), inserted, pruned, before, after };
  } finally { __resetAccessReadLogForTests(); }
});

parityTest('mention recount is conditional and covers current and outdated status rows', { methods: ['readMentionIndexStatus', 'recountMentionIndexStatus', 'countMentionDueSince', 'countPagesDueForMentions'] }, async (engine, backend) => {
  await engine.putPage('notes/recount-example', { type: 'note', title: 'Recount example', compiled_truth: 'Pending scan.', timeline: '', frontmatter: {} });
  if (backend === 'rust') {
    const brain = (await (engine as RustEngine).storeFor('readMentionIndexStatus')).brain;
    await brain.writeMentionIndexStatus('default', { state: 'complete', pending: 0, fingerprint: 'policy;v0.0', setFingerprint: true });
  } else await engine.executeRaw("INSERT INTO mention_index_status(source_id,state,pending,policy_fingerprint) VALUES ('default','complete',0,'policy;v0.0')");
  const coverage = await strict(() => readMentionCoverage(engine, ['default']));
  expect(coverage.pending_pages).toBe(1);
  // 2c-4: main's bounded over-count (pass.ts MENTION_COUNT_MARGIN_SECONDS, limit a): the recount saved counted_at less the margin, so the page written just before it is counted twice.
  expect((await strict(() => readMentionCoverage(engine, ['default']))).pending_pages).toBe(2);
  let rows = await strict(() => engine.readMentionIndexStatus(['default']));
  expect(rows[0]!.policy_fingerprint).toBe(`policy;${INDEX_VERSION_STAMP}`);
  await strict(() => engine.recountMentionIndexStatus('default', { pending: 99, fingerprint: 'wrong', expectedFingerprint: 'wrong-old' }));
  rows = await strict(() => engine.readMentionIndexStatus(['default']));
  expect(rows[0]!.pending).toBe(1);
  const since = await strict(() => engine.countMentionDueSince('default', '-infinity', MENTION_EXTRACTOR_VERSION));
  expect(since).toBe(1);
  expect(await strict(() => engine.countPagesDueForMentions({ sourceId: 'default', mentionVersion: MENTION_EXTRACTOR_VERSION, aliases: { types: ['person'], version: ALIAS_DERIVATION_VERSION } }))).toBe(1);
  return { pending: rows[0]!.pending, state: rows[0]!.state, fingerprint: rows[0]!.policy_fingerprint, since };
});
parityTest('access retention keeps newest ids and removes old rows without losing current reads', { methods: ['insertAccessReadLogRows', 'pruneAccessReadLogRows'] }, async (engine, backend) => {
  const row = { member: 'alice-example', audience: null, transport: 'stdio', result_code: 'ok', page_ids: [] };
  await strict(() => engine.insertAccessReadLogRows([
    { ...row, created_at: '2000-01-01T00:00:00Z', operation: 'old' },
    { ...row, created_at: new Date().toISOString(), operation: 'search' },
    { ...row, created_at: new Date().toISOString(), operation: 'query' },
  ]));
  await strict(() => engine.pruneAccessReadLogRows(365, 1));
  let operations: string[];
  if (backend === 'rust') {
    const brain = (await (engine as RustEngine).storeFor('insertAccessReadLogRows')).brain;
    const rows = await brain.readAccessReadLog({ since: '1970-01-01T00:00:00Z', limit: 10 });
    operations = rows.map((r: { operation: string }) => r.operation);
  } else operations = (await engine.executeRaw<{ operation: string }>('SELECT operation FROM access_read_log ORDER BY id DESC')).map(r => r.operation);
  expect(operations).toEqual(['query']);
  return operations;
});
