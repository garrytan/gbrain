/**
 * C1 journal parity: the write claim a `remember` or `put_pages` consumer makes (persistence/journal.ts
 * `claimNextWrite`, with its lease read for a sync row, and `hasClaimableWrite`, the consumer's idle probe), on every
 * arm (PGLite always; Postgres with DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: `claimNextWrite` claims the oldest queued write of a root it may claim from: the row turns running
 *    with a fresh execution token, a `preparing` claim phase stamped with that token, `passed_sync` false and no
 *    `seen_sequence` for a foreground write; with its root excluded it claims nothing, and while that head runs the
 *    write queued behind it on the same root is not claimed. `hasClaimableWrite` is true exactly while a claimable row
 *    is queued. A short-lived consumer (this test process) does not claim a sync row while
 *    another live process holds the source's drain lease, and does claim it once the holder is a dead process on this
 *    host; a claimed sync row returns the newest request sequence as `seen_sequence`. The consumer's publisher bound
 *    (`publicationConcurrency`) is 1 on an embedded store (PGLite, the Rust store) and 1 or 2 from the pool on Postgres,
 *    so a queued write reads as waiting on every engine.
 *  - Regression: on a Rust brain the FIFO head read, the lease read and the claim update went through `executeRaw`,
 *    which the Rust engine never serves, so a consumer could not claim the write a `remember` admitted. The publisher
 *    bound read a Postgres pool off the engine, which a Rust engine has not, and threw.
 *  - Why existing coverage misses it: claim-lifecycle-direct.test.ts covers `selectClaimableWrite` and
 *    c1-carry-journal.test.ts covers `stampWriteClaim` as members, not `claimNextWrite`, which sent its own statements.
 *  - Seam: none. Real engines; the claim runs as the consumer calls it. Generated ids, tokens and times are left out.
 *
 * Strict: a typed `engine_capability_missing` from any call fails the case, and the trailing tally pin fails when the
 * Rust arm stops comparing a case.
 */
import { describe, expect, test } from 'bun:test';
import { hostname } from 'node:os';
import type { BrainEngine } from '../../src/core/engine.ts';
import { claimNextWrite, completeWrite, hasClaimableWrite } from '../../src/core/persistence/journal.ts';
import { publicationConcurrency } from '../../src/core/persistence/pool-capacity.ts';
import { syncLockId } from '../../src/core/db-lock.ts';
import { createSource, parityArms, rustArmTally, type ParityBackend } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';

const { parityTest } = parityArms(testBackends());

const WRITER = 'a0000000-0000-4000-8000-0000000000e1';
const KEYS = [`principal:local_cli:${WRITER}`, 'brain'];
const HOST = 'c1000000-0000-4000-8000-0000000000e1';
const FIRST = 'b0000000-0000-4000-8000-0000000000e1';
const SECOND = 'b0000000-0000-4000-8000-0000000000e2';
const SYNC = 'b0000000-0000-4000-8000-0000000000e3';
const SYNC_OTHER = 'b0000000-0000-4000-8000-0000000000e4';
const LEASE_TOKEN = 'b1000000-0000-4000-8000-0000000000e9';
/** A pid no process on this host has (above the Linux pid limit). */
const DEAD_PID = 4_194_303 + 7;

/** The typed refusal as a failure, not an expected stop. */
async function strictly<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`typed refusal is a parity failure: ${(error as Error).message}`);
    throw error;
  }
}

/** Admits one queued request for the local writer on `sourceId` outside a transaction; the source incarnation. */
async function admit(engine: BrainEngine, requestId: string, intent: Record<string, unknown> = { kind: 'remember', slug: 'people/alice-example' },
  sourceId = 'default'): Promise<string> {
  const source = await engine.readSourceMembership(sourceId);
  await engine.lockPersistenceCounters(KEYS);
  await engine.insertWriteRequest({
    principalKind: 'local_cli', principalId: WRITER, requestId, operation: 'remember', sourceId,
    sourceIncarnation: source!.incarnation, pageId: null, slug: 'people/alice-example', worktreeId: null, topologyGeneration: null,
    digest: 'd'.repeat(64), intent, authority: { scopes: ['write'] }, intentBytes: 100,
    terminalReservation: 4096, targetKind: 'page', protocolVersion: 1, admitterVersion: 'parity', admitterHostId: null, counterKeys: KEYS,
    clientRequestId: null, state: 'queued', deferredRefreshId: null,
  });
  return source!.incarnation;
}

type Claimed = NonNullable<Awaited<ReturnType<typeof claimNextWrite>>>;
/** A claim as the engines must agree on it: no generated ids, tokens or times. */
function view(row: Claimed | null) {
  if (!row) return null;
  const phase = row.claim_phase as { phase?: string; token?: string } | null;
  return { request: row.request_id, state: row.state, passedSync: row.passed_sync, seenSequence: row.seen_sequence == null ? null : 'set',
    previousPhase: row.previous_claim_phase ?? null, phase: phase?.phase, tokenMatches: phase?.token === row.execution_token,
    expires: row.claim_expires_at != null, blocked: row.blocked_reason ?? null };
}

describe('engine parity: C1 journal write claim', () => {
  parityTest('claimNextWrite claims the oldest queued write of a root, stamps its preparing phase and holds back the write behind it; hasClaimableWrite follows it', {
    methods: ['readSourceMembership', 'lockPersistenceCounters', 'insertWriteRequest', 'hasClaimableWrite', 'transactionDirect'],
  }, async engine => {
    const empty = await strictly(() => hasClaimableWrite(engine, HOST));
    const incarnation = await admit(engine, FIRST);
    await admit(engine, SECOND);
    const root = `db:${incarnation}`;
    const answers = {
      empty,
      queued: await strictly(() => hasClaimableWrite(engine, HOST)),
      queuedExcluded: await strictly(() => hasClaimableWrite(engine, HOST, [root])),
      excluded: view(await strictly(() => claimNextWrite(engine, HOST, 60_000, [root]))),
      first: view(await strictly(() => claimNextWrite(engine, HOST, 60_000))),
      blockedBehindHead: view(await strictly(() => claimNextWrite(engine, HOST, 60_000))),
      afterClaim: await strictly(() => hasClaimableWrite(engine, HOST)),
    };
    expect(answers).toMatchObject({ empty: false, queued: true, queuedExcluded: false, excluded: null, blockedBehindHead: null, afterClaim: false });
    expect(answers.first).toEqual({ request: FIRST, state: 'running', passedSync: false, seenSequence: null, previousPhase: null, phase: 'preparing',
      tokenMatches: true, expires: true, blocked: null });
    return answers;
  });

  parityTest('the consumer sizes its publishers and reads a queued write as waiting: one publisher on an embedded store, the pool bound on Postgres', {
    methods: ['readSourceMembership', 'lockPersistenceCounters', 'insertWriteRequest', 'hasClaimableWrite'],
  }, async (engine, backend) => {
    // The resident projection pass asks this before it sizes its batch (consumer.ts runResidentProjectionInvocation).
    const waiting = () => strictly(async () => publicationConcurrency(engine) > 0 && await hasClaimableWrite(engine, HOST));
    const empty = await waiting();
    await admit(engine, FIRST);
    const publishers = publicationConcurrency(engine);
    // Postgres takes 1 or 2 from its pool's long-hold capacity; the arms compare whether each engine is in its bound.
    const answers = { inBound: backend === 'postgres' ? publishers === 1 || publishers === 2 : publishers === 1, empty, queued: await waiting() };
    expect(answers).toEqual({ inBound: true, empty: false, queued: true });
    return answers;
  });

  parityTest('completeWrite ends the write the claim took in its own transaction and frees its counters', {
    methods: ['readSourceMembership', 'lockPersistenceCounters', 'insertWriteRequest', 'transactionDirect', 'transaction', 'requireSynchronousCommit',
      'declarePersistence', 'lockWriteRequest', 'completeWriteRow', 'readWriteRequestById'],
  }, async engine => {
    await admit(engine, FIRST);
    const claimed = await strictly(() => claimNextWrite(engine, HOST, 60_000));
    const done = await strictly(() => engine.transaction(tx => completeWrite(tx, claimed!, 'failed', { status: 'parity' }, { code: 'parity_error', message: 'parity' })));
    const stored = await strictly(() => engine.readWriteRequestById(claimed!.id));
    const brain = (await engine.lockPersistenceCounters(KEYS)).find(row => row.key === 'brain');
    const ended = (row: typeof done | null) => row && { request: row.request_id, state: row.state, errorCode: row.error_code, keepsToken: row.execution_token === claimed!.execution_token,
      completed: row.completed_at != null };
    const answers = { claimed: claimed?.request_id ?? null, done: ended(done), stored: ended(stored),
      brain: brain && { outstanding: Number(brain.outstanding_count), intentBytes: Number(brain.intent_bytes), lifetimeIds: Number(brain.lifetime_ids) } };
    expect(answers).toEqual({ claimed: FIRST, done: { request: FIRST, state: 'failed', errorCode: 'parity_error', keepsToken: true, completed: true },
      stored: { request: FIRST, state: 'failed', errorCode: 'parity_error', keepsToken: true, completed: true }, brain: { outstanding: 0, intentBytes: 0, lifetimeIds: 1 } });
    return answers;
  });

  parityTest('a short-lived consumer leaves a sync row to a live drain lease holder and claims it from a dead one', {
    methods: ['readSourceMembership', 'lockPersistenceCounters', 'insertWriteRequest', 'acquireCycleLock', 'transactionDirect'],
  }, async (engine, backend) => {
    // A sync row exists only in managed mode, which a user's Rust brain (the managed_persistence hold) never admits, so
    // the lease read is served once the hold is lifted, as on a managed brain (managed-sync-statements-direct.test.ts).
    const rust = engine as unknown as RustEngine;
    const served = backend === 'rust' ? rust.capabilities : null;
    if (served) Object.defineProperty(rust, 'capabilities', { value: new Set([...served, 'managed_persistence']), configurable: true });
    try {
      return await strictly(() => syncLeaseCase(engine, backend));
    } finally {
      if (served) Object.defineProperty(rust, 'capabilities', { value: served, configurable: true });
    }
  });
});

/**
 * The sync-lease case on one engine: `default`'s sync row (the older) has a live holder on another host, `other`'s a
 * dead holder on this host. The claim leaves the first (and claims nothing, since that row is its head), and with that
 * root excluded takes the second.
 */
async function syncLeaseCase(engine: BrainEngine, backend: ParityBackend) {
  await createSource(engine, backend, 'other');
  const liveRoot = `db:${await admit(engine, SYNC, { kind: 'managed_sync_file', sourcePath: 'people/alice-example.md' })}`;
  await admit(engine, SYNC_OTHER, { kind: 'managed_sync_file', sourcePath: 'people/bob-example.md' }, 'other');
  const hold = (sourceId: string, holderPid: number, holderHost: string) =>
    engine.acquireCycleLock(syncLockId(sourceId), { holderPid, holderHost, acquisitionToken: LEASE_TOKEN, ttlMinutes: 30, stealGraceSeconds: 0 });
  const leases = [await hold('default', 1, 'other-host-example') !== null, await hold('other', DEAD_PID, hostname()) !== null];
  const live = view(await strictly(() => claimNextWrite(engine, HOST, 60_000)));
  const dead = view(await strictly(() => claimNextWrite(engine, HOST, 60_000, [liveRoot])));
  const answers = { leases, live, dead };
  expect(answers).toMatchObject({ leases: [true, true], live: null });
  expect(answers.dead).toMatchObject({ request: SYNC_OTHER, state: 'running', passedSync: false, seenSequence: 'set', phase: 'preparing', tokenMatches: true });
  return answers;
}

// Every probe must run on the Rust store: a refusal in any of them fails here and in the cases.
test('the Rust arm compares every C1 journal claim case, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-journal-claim.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 4, refused: 0, diverged: 0 });
});
