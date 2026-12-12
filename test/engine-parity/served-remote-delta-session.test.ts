/**
 * BrainEngine parity: a remote caller's stateful `delta` (a `session_id` and no `since` or `cursor`) starts and keeps its
 * own session cursor, over MCP dispatch (dispatchToolCall with remote: true and a client id), on every arm including the
 * served one (the brain owner answers the session reads and writes over the owner socket).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite; Postgres with DATABASE_URL; the Rust arm, embedded or served, either multi-user route)
 *    a remote delta of a fresh session answers without an error, reports an empty delta with a `next_cursor` and no
 *    `degraded_reason`, and stores one session row under the caller's own client id; the next call reports the page written
 *    after the first. A second client that uses the same session id keeps a separate cursor: its first wake reports nothing
 *    of that page, and neither client moves the other's row.
 *  - Regression: on the served arm the first wake stopped on the refused session read (readDeltaSessionRow was not a
 *    remote read), and the cursor write (upsertSessionState) and the session garbage collection were refused too, so a
 *    remote caller never got a cursor.
 *  - Why existing coverage misses it: as-preview-delta-namespace.test.ts runs on the SQL engines only, and no served case
 *    sends a stateful remote delta.
 *  - Seam: the real remote operation through dispatchToolCall; the session rows are read back with executeRaw (SQL arms) or
 *    readDeltaSessionRow (every arm).
 */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { remoteCall } from './served-remote-read-fixtures.ts';

const { parityTest } = parityArms(testBackends());

const PAGE = 'notes/zqdeltasession-example';
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const ctxFor = (clientId: string) => ({
  remote: true, admissionOrigin: 'interactive', transport: 'stdio', sourceId: 'default', takesHoldersAllowList: ['world'],
  auth: { token: `${clientId}-token`, clientId, scopes: ['read', 'write'], sourceId: 'default' },
}) as const;

/** What a remote delta answer shows: the error, the pages it lists, the cursor it hands back and any degraded reason. */
const view = (reply: Awaited<ReturnType<typeof remoteCall>>) => ({
  error: reply.error ? reply.text.slice(0, 200) : false,
  pages: ((reply.body.pages as Array<{ slug?: string }> | undefined) ?? []).map(p => p.slug),
  cursor: typeof reply.body.next_cursor?.cursor === 'string',
  degraded: reply.body.degraded_reason ?? null,
});

parityTest('a remote delta of a fresh session starts its cursor and reports an empty delta, then reports what changed', {
  methods: ['putPage', 'readDeltaSessionRow'],
  timeout: 240_000,
}, async (engine: BrainEngine) => {
  const ctx = ctxFor('delta-caller-a');
  const first = view(await remoteCall(engine, 'delta', { session_id: 'fresh-example' }, ctx));
  await delay(30);
  await engine.putPage(PAGE, { type: 'note' as never, title: 'Zqdeltasession Example', compiled_truth: 'A note written after the first wake.', timeline: '' });
  await delay(30);
  const second = view(await remoteCall(engine, 'delta', { session_id: 'fresh-example' }, ctx));
  const row = await engine.readDeltaSessionRow('default', 'delta-caller-a', 'fresh-example');
  const result = { first, second, rowStored: row !== null && row.last_wake_at !== null && row.facts_cursor_at !== null };
  expect(result).toEqual({
    first: { error: false, pages: [], cursor: true, degraded: null },
    second: { error: false, pages: [PAGE], cursor: true, degraded: null },
    rowStored: true,
  });
  return result;
});

parityTest('two remote clients with one session id keep separate delta cursors', {
  methods: ['putPage', 'readDeltaSessionRow'],
  timeout: 240_000,
}, async (engine: BrainEngine) => {
  const a = ctxFor('delta-caller-a');
  const b = ctxFor('delta-caller-b');
  const aFirst = view(await remoteCall(engine, 'delta', { session_id: 'shared-name' }, a));
  await delay(30);
  await engine.putPage(PAGE, { type: 'note' as never, title: 'Zqdeltasession Example', compiled_truth: 'A note written after a wake.', timeline: '' });
  await delay(30);
  // b's first wake starts b's own cursor now: it does not inherit a's earlier one, so the page is not in it.
  const bFirst = view(await remoteCall(engine, 'delta', { session_id: 'shared-name' }, b));
  const bRowBefore = await engine.readDeltaSessionRow('default', 'delta-caller-b', 'shared-name');
  // a's cursor did not move: a still sees the page.
  const aSecond = view(await remoteCall(engine, 'delta', { session_id: 'shared-name' }, a));
  const bSecond = view(await remoteCall(engine, 'delta', { session_id: 'shared-name' }, b));
  const result = { aFirst, bFirst, bStored: bRowBefore !== null, aSecond, bSecond };
  expect(result).toEqual({
    aFirst: { error: false, pages: [], cursor: true, degraded: null },
    bFirst: { error: false, pages: [], cursor: true, degraded: null },
    bStored: true,
    aSecond: { error: false, pages: [PAGE], cursor: true, degraded: null },
    // b's cursor started after the page, and a's second call did not move it: nothing new for b.
    bSecond: { error: false, pages: [], cursor: true, degraded: null },
  });
  return result;
});
