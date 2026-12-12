/**
 * C1 journal parity: the journal reads a `remember` write makes before it admits (persistence/journal.ts
 * `getWriteRequest`, the replay lookup, and `assertPageRequestIdentity`, the lifecycle id check) and the journal limits
 * admission reads first (`readJournalLimitRows`), on every arm
 * (PGLite always; Postgres with DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: each helper returns the same answer on every arm: the admitted request for its own principal and
 *    request id, null for another principal or an unknown id, and an idempotency conflict only for a local writer's
 *    request id that a topology change already used. `readJournalLimitRows` returns the limit config rows (and no
 *    other key), then the largest segmented page body in bytes: null with none, 0 for a shell, the largest after a flip.
 *  - Regression: on a Rust brain these helpers sent raw SQL through `executeRaw`, which the Rust engine never serves,
 *    so `gbrain remember` (CLI and MCP) stopped before it admitted anything.
 *  - Why existing coverage misses it: the member parity files cover `readWriteRequest` and `readTopologyChange`
 *    themselves, not the journal helpers that a write calls, and those helpers still sent their own statements.
 *  - Seam: none. Real engines; the helpers run as a write calls them. Generated ids and times are left out.
 *
 * Strict: a typed `engine_capability_missing` from any call fails the case, and the trailing tally pin fails when the
 * Rust arm stops comparing a case.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { assertPageRequestIdentity, getWriteRequest } from '../../src/core/persistence/journal.ts';
import type { Principal } from '../../src/core/persistence/model.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { publishSegmentedPage, segmentText } from '../helpers/page-body-fixtures.ts';

const { parityTest } = parityArms(testBackends());

const WRITER = 'a0000000-0000-4000-8000-0000000000a1';
const OTHER = 'a0000000-0000-4000-8000-0000000000a2';
const KEYS = [`principal:local_cli:${WRITER}`, 'brain'];
const ADMITTED = 'b0000000-0000-4000-8000-0000000000b1';
const LIFECYCLE = 'b0000000-0000-4000-8000-0000000000b2';
const UNKNOWN = 'b0000000-0000-4000-8000-0000000000bf';
const local = (id: string): Principal => ({ kind: 'local_cli', id });
const remote = (id: string): Principal => ({ kind: 'oauth_client', id });

/** The typed refusal as a failure, not an expected stop. */
async function strictly<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`typed refusal is a parity failure: ${(error as Error).message}`);
    throw error;
  }
}

/** The error code and message a call ends with, or 'ok'. */
const outcome = (run: () => Promise<unknown>) =>
  strictly(run).then(() => 'ok', (e: { code?: string; message?: string }) => `${e.code ?? 'no code'}: ${e.message ?? ''}`);

/** Admits one queued remember request for the local writer outside a transaction. */
async function admit(engine: BrainEngine, requestId: string): Promise<void> {
  const source = await engine.readSourceMembership('default');
  await engine.lockPersistenceCounters(KEYS);
  await engine.insertWriteRequest({
    principalKind: 'local_cli', principalId: WRITER, requestId, operation: 'remember', sourceId: 'default',
    sourceIncarnation: source!.incarnation, pageId: null, slug: 'people/alice-example', worktreeId: null, topologyGeneration: null,
    digest: 'd'.repeat(64), intent: { kind: 'remember', slug: 'people/alice-example' }, authority: { scopes: ['write'] }, intentBytes: 100,
    terminalReservation: 4096, targetKind: 'page', protocolVersion: 1, admitterVersion: 'parity', admitterHostId: null, counterKeys: KEYS,
    clientRequestId: null, state: 'queued', deferredRefreshId: null,
  });
}

describe('engine parity: C1 journal reads before a remember admits', () => {
  parityTest('getWriteRequest finds the admitted request for its principal and request id only', {
    methods: ['readWriteRequest', 'readSourceMembership', 'lockPersistenceCounters', 'insertWriteRequest'],
  }, async engine => {
    const before = await strictly(() => getWriteRequest(engine, local(WRITER), ADMITTED));
    await admit(engine, ADMITTED);
    const row = await strictly(() => getWriteRequest(engine, local(WRITER), ADMITTED));
    const answers = {
      before,
      found: row ? { principal: [row.principal_kind, row.principal_id], request: row.request_id, operation: row.operation, state: row.state, slug: row.slug,
        source: row.source_id, intent: row.intent, columns: Object.keys(row).sort() } : null,
      otherPrincipal: await strictly(() => getWriteRequest(engine, local(OTHER), ADMITTED)),
      otherKind: await strictly(() => getWriteRequest(engine, remote(WRITER), ADMITTED)),
      unknown: await strictly(() => getWriteRequest(engine, local(WRITER), UNKNOWN)),
      notUuid: await outcome(() => getWriteRequest(engine, local(WRITER), 'not-a-uuid')),
    };
    expect(answers.before).toBeNull();
    expect(answers.found).toMatchObject({ principal: ['local_cli', WRITER], request: ADMITTED, operation: 'remember', state: 'queued', slug: 'people/alice-example' });
    expect([answers.otherPrincipal, answers.otherKind, answers.unknown]).toEqual([null, null, null]);
    return answers;
  });

  parityTest('assertPageRequestIdentity refuses only a local writer request id that a topology change used', {
    methods: ['readTopologyChange', 'insertTopologyChange'],
  }, async engine => {
    const before = await outcome(() => assertPageRequestIdentity(engine, local(WRITER), LIFECYCLE));
    await engine.insertTopologyChange({ principalId: WRITER, requestId: LIFECYCLE, digest: 'lifecycle-digest', operation: 'remove', sourceId: 'default',
      sourceIncarnation: null, worktreeIds: [], state: 'committed', terminalBytes: 20, outcome: null });
    const answers = {
      before,
      used: await outcome(() => assertPageRequestIdentity(engine, local(WRITER), LIFECYCLE)),
      otherWriter: await outcome(() => assertPageRequestIdentity(engine, local(OTHER), LIFECYCLE)),
      otherId: await outcome(() => assertPageRequestIdentity(engine, local(WRITER), UNKNOWN)),
      remoteCaller: await outcome(() => assertPageRequestIdentity(engine, remote(WRITER), LIFECYCLE)),
      notUuid: await outcome(() => assertPageRequestIdentity(engine, local(WRITER), 'not-a-uuid')),
    };
    expect(answers).toMatchObject({ before: 'ok', otherWriter: 'ok', otherId: 'ok', remoteCaller: 'ok' });
    expect(answers.used).toStartWith('idempotency_conflict: ');
    return answers;
  });
  parityTest('readJournalLimitRows reads the limit keys, then the largest page stored in segments', {
    methods: ['setConfig', 'createSegmentedPageShell', 'flipBodyGeneration', 'readJournalLimitRows'],
  }, async engine => {
    // Key order is not part of the contract (the statement has no ORDER BY): rows by key, the size row (key null) last.
    const limits = async () => (await strictly(() => engine.readJournalLimitRows()))
      .map(row => ({ key: row.key, value: row.value }))
      .sort((a, b) => (a.key === null ? 1 : b.key === null ? -1 : a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const none = await limits();
    await engine.setConfig('persistence.limits.principal_outstanding', '7');
    await engine.setConfig('pages.max_bytes', '4096');
    await engine.setConfig('pages.segmented_storage', 'on');
    await engine.setConfig('persistence.limitsX', 'not a limit key');
    await engine.setConfig('pages.flip_retire_max_rows', '9');
    const configured = await limits();
    await engine.createSegmentedPageShell('notes/shell-only', { type: 'note', title: 'Shell only', frontmatter: {} }, { sourceId: 'default' });
    const shellOnly = await limits();
    await publishSegmentedPage(engine, 'notes/small', [segmentText('# Small\nshort body\n')]);
    await publishSegmentedPage(engine, 'notes/large', [segmentText('# Large\nfirst segment of the larger page\n'),
      segmentText('## More\nsecond segment, so this page is the largest\n')]);
    const segmented = await limits();
    const answers = { none, configured, shellOnly, segmented };
    expect(segmented.at(-1)).toEqual({ key: null, value: String(new TextEncoder().encode('# Large\nfirst segment of the larger page\n## More\nsecond segment, so this page is the largest\n').byteLength) });
    return answers;
  });
});

// Every helper must run on the Rust store: a refusal in any of them fails here and in the cases.
test('the Rust arm compares every C1 journal read case, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-journal-remember.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 3, refused: 0, diverged: 0 });
});
