/**
 * C1 journal parity: the commit notifier's host lease claim (notifier/store.ts `claimLease`) and host source list
 * (notifier/resident.ts `listHostSources`), which the resident that settles a `remember` or `put_pages` write runs
 * before it syncs, on every arm (PGLite always; Postgres with
 * DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a claim wins a host with no lease (fence 1), renews the caller's own lease (fence kept), loses to another
 *    owner's live lease and reads that holder (owner, fence, kind, pid, live, expiry as a millisecond ISO string), and
 *    takes over an expired lease (fence + 1). Hosts are independent. The host source list keeps the classic sources
 *    this host recorded as their syncer or binds by name (sync-disabled ones marked), and skips a source another host
 *    syncs, one with no path, one with no git checkout and one with no recorded syncer, each with its reason.
 *  - Regression: on a Rust brain the claim and the list sent raw SQL through `executeRaw`, which the Rust engine never serves, so the
 *    resident refused before it synced and a write stayed pending.
 *  - Why existing coverage misses it: test/commit-notifier*.test.ts drive the lease and the list on PGLite and Postgres
 *    only, and no parity file calls them.
 *  - Seam: none. Real engines and a real git checkout; expiry times are compared by shape only.
 *
 * Strict: a typed `engine_capability_missing` from any call fails the case, and the trailing tally pin fails when the
 * Rust arm stops comparing a case.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listHostSources } from '../../src/core/notifier/resident.ts';
import { claimLease, holdsLease, releaseLease } from '../../src/core/notifier/store.ts';
import { createSource, parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const HOST_A = 'c1000000-0000-4000-8000-00000000a001';
const HOST_B = 'c1000000-0000-4000-8000-00000000a002';
const ISO_MS = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

/** One fixture tree for every arm, so the checkout paths a case returns are the same on each engine. */
const FIXTURE = mkdtempSync(join(tmpdir(), 'c1-journal-notifier-'));
const CHECKOUT = join(FIXTURE, 'checkout');
const PLAIN_DIR = join(FIXTURE, 'not-a-checkout');
mkdirSync(CHECKOUT);
mkdirSync(PLAIN_DIR);
execFileSync('git', ['init', '-q', CHECKOUT]);
afterAll(() => rmSync(FIXTURE, { recursive: true, force: true }));

/** The typed refusal as a failure, not an expected stop. */
async function strictly<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`typed refusal is a parity failure: ${(error as Error).message}`);
    throw error;
  }
}

describe('engine parity: C1 journal notifier lease', () => {
  parityTest('claimLease wins, renews, loses to a live holder and takes over an expired lease', {
    methods: ['claimNotifierLease'],
    timeout: 60000,
  }, async engine => {
    const claim = (hostId: string, ownerId: string, kind: string, pid: number, leaseMs: number) =>
      strictly(() => claimLease(engine, { hostId, ownerId, kind, pid, leaseMs }));
    const shape = (r: Awaited<ReturnType<typeof claimLease>>) => {
      if (r.owner) return r;
      if (!r.holder) return r;
      expect(r.holder.expires_at).toMatch(ISO_MS);
      const { expires_at: _expiresAt, ...holder } = r.holder;
      return { owner: false, holder };
    };
    const won = await claim(HOST_A, 'owner-1', 'autopilot', 101, 60_000);
    const renewed = await claim(HOST_A, 'owner-1', 'autopilot', 101, 60_000);
    const lost = shape(await claim(HOST_A, 'owner-2', 'serve', 202, 60_000));
    const otherHost = await claim(HOST_B, 'owner-2', 'serve', 202, 1);
    await new Promise(resolve => setTimeout(resolve, 25));
    const takenOver = await claim(HOST_B, 'owner-3', 'autopilot', 303, 60_000);
    const afterTakeover = shape(await claim(HOST_B, 'owner-2', 'serve', 202, 60_000));
    // The member itself renews the live owner's lease without a new fence.
    const directRenew = await engine.claimNotifierLease({ hostId: HOST_B, ownerId: 'owner-3', kind: 'autopilot', pid: 303, leaseMs: 60_000 });
    const answers = { won, renewed, lost, otherHost, takenOver, afterTakeover, directRenew };
    expect(answers).toEqual({
      won: { owner: true, fence: 1 },
      renewed: { owner: true, fence: 1 },
      lost: { owner: false, holder: { owner_id: 'owner-1', fence: 1, resident_kind: 'autopilot', pid: 101, live: true } },
      otherHost: { owner: true, fence: 1 },
      takenOver: { owner: true, fence: 2 },
      afterTakeover: { owner: false, holder: { owner_id: 'owner-3', fence: 2, resident_kind: 'autopilot', pid: 303, live: true } },
      directRenew: { owner: true, fence: 2 },
    });
    return answers;
  });

  // The SQL binds pid ($4) to an integer column and the rounded lease length ($5) through ::int, so Postgres reads each
  // as int4 text in parameter order: past the range is 22003, a fraction or NaN is 22P02.
  parityTest('claimNotifierLease checks pid and lease length as Postgres integers, pid first', {
    methods: ['claimNotifierLease'],
  }, async engine => {
    const claim = (hostId: string, pid: number, leaseMs: number) =>
      strictly(() => engine.claimNotifierLease({ hostId, ownerId: 'owner-int', kind: 'serve', pid, leaseMs }))
        .then(r => r, (e: { code?: string; message?: string }) => `${e.code ?? 'no code'}: ${e.message ?? ''}`);
    const answers = {
      leaseRounds: await claim(HOST_A, 404, 1.4),
      leaseMax: await claim(HOST_B, 2147483647, 2147483647),
      leasePastRange: await claim(HOST_A, 404, 2147483648),
      leaseNaN: await claim(HOST_A, 404, Number.NaN),
      pidPastRange: await claim(HOST_A, 2147483648, 60_000),
      pidFraction: await claim(HOST_A, 1.5, 60_000),
      pidBeforeLease: await claim(HOST_A, 2147483648, 2147483648),
    };
    expect(answers).toEqual({
      leaseRounds: { owner: true, fence: 1 },
      leaseMax: { owner: true, fence: 1 },
      leasePastRange: '22003: value "2147483648" is out of range for type integer',
      leaseNaN: '22P02: invalid input syntax for type integer: "NaN"',
      pidPastRange: '22003: value "2147483648" is out of range for type integer',
      pidFraction: '22P02: invalid input syntax for type integer: "1.5"',
      pidBeforeLease: '22003: value "2147483648" is out of range for type integer',
    });
    return answers;
  });

  parityTest('holdsLease is true only for the owner, with its fence, while the lease is live', {
    methods: ['holdsNotifierLease'],
    timeout: 60000,
  }, async engine => {
    const holds = (hostId: string, ownerId: string, fence: number) => strictly(() => holdsLease(engine, hostId, ownerId, fence));
    const none = await holds(HOST_A, 'owner-1', 1);
    await strictly(() => claimLease(engine, { hostId: HOST_A, ownerId: 'owner-1', kind: 'autopilot', pid: 101, leaseMs: 60_000 }));
    await strictly(() => claimLease(engine, { hostId: HOST_B, ownerId: 'owner-2', kind: 'serve', pid: 202, leaseMs: 1 }));
    await new Promise(resolve => setTimeout(resolve, 25));
    const answers = {
      none,
      owner: await holds(HOST_A, 'owner-1', 1),
      staleFence: await holds(HOST_A, 'owner-1', 2),
      otherOwner: await holds(HOST_A, 'owner-2', 1),
      otherHost: await holds(HOST_B, 'owner-1', 1),
      expired: await holds(HOST_B, 'owner-2', 1),
      direct: await engine.holdsNotifierLease(HOST_A, 'owner-1', 1),
    };
    expect(answers).toEqual({ none: false, owner: true, staleFence: false, otherOwner: false, otherHost: false, expired: false, direct: true });
    return answers;
  });

  parityTest('releaseLease expires only the caller\'s own lease, so the next claim takes over at once', {
    methods: ['releaseNotifierLease'],
    timeout: 60000,
  }, async engine => {
    const claim = (hostId: string, ownerId: string, pid: number) =>
      strictly(() => claimLease(engine, { hostId, ownerId, kind: 'autopilot', pid, leaseMs: 60_000 }));
    const release = (hostId: string, ownerId: string) => strictly(() => releaseLease(engine, hostId, ownerId));
    const holds = (hostId: string, ownerId: string, fence: number) => strictly(() => holdsLease(engine, hostId, ownerId, fence));
    await claim(HOST_A, 'owner-1', 101);
    await claim(HOST_B, 'owner-4', 404);
    await release(HOST_A, 'owner-2');
    const afterOtherOwner = await holds(HOST_A, 'owner-1', 1);
    await release(HOST_A, 'owner-1');
    const afterOwn = await holds(HOST_A, 'owner-1', 1);
    const otherHostKept = await holds(HOST_B, 'owner-4', 1);
    await release('c1000000-0000-4000-8000-00000000a0ff', 'owner-1');
    const takeover = await claim(HOST_A, 'owner-2', 202);
    // The member itself expires the new owner's lease.
    await engine.releaseNotifierLease(HOST_A, 'owner-2');
    const afterDirect = await holds(HOST_A, 'owner-2', 2);
    const answers = { afterOtherOwner, afterOwn, otherHostKept, takeover, afterDirect };
    expect(answers).toEqual({ afterOtherOwner: true, afterOwn: false, otherHostKept: true, takeover: { owner: true, fence: 2 }, afterDirect: false });
    return answers;
  });

  parityTest('listHostSources lists the classic sources this host syncs and says why it skips the others', {
    methods: ['listNotifierHostSourceRows'],
    timeout: 60000,
  }, async (engine, backend) => {
    await createSource(engine, backend, 'c1-mine', {}, CHECKOUT);
    await createSource(engine, backend, 'c1-paused', { syncEnabled: false }, CHECKOUT);
    await createSource(engine, backend, 'c1-elsewhere', {}, CHECKOUT);
    await createSource(engine, backend, 'c1-bound-here', {}, CHECKOUT);
    await createSource(engine, backend, 'c1-no-path', {});
    await createSource(engine, backend, 'c1-plain-dir', {}, PLAIN_DIR);
    await createSource(engine, backend, 'c1-unrecorded', {}, CHECKOUT);
    for (const id of ['c1-mine', 'c1-paused', 'c1-plain-dir']) await engine.recordNotifierSyncerHost(id, HOST_A);
    await engine.recordNotifierSyncerHost('c1-elsewhere', HOST_B);
    const listed = await strictly(() => listHostSources(engine, HOST_A, { GBRAIN_NOTIFIER_CLASSIC_SOURCES: 'c1-bound-here' }));
    const ours = (id: string) => id.startsWith('c1-');
    const answers = {
      sources: listed.sources.filter(s => ours(s.sourceId)).map(s => ({ ...s, gitDir: (s.gitDir ?? '').startsWith(CHECKOUT), commonDir: (s.commonDir ?? '').startsWith(CHECKOUT) })),
      skipped: listed.skipped.filter(s => ours(s.sourceId)),
      // The member itself lists every non-archived source in id order.
      rowIds: (await engine.listNotifierHostSourceRows()).map(r => r.id).filter(ours),
    };
    const classic = (sourceId: string, extra: { syncDisabled?: true } = {}) =>
      ({ sourceId, root: CHECKOUT, gitDir: true, commonDir: true, lastCommit: null as string | null, kind: 'classic' as const, ...extra });
    expect(answers).toEqual({
      sources: [classic('c1-bound-here'), classic('c1-mine'), classic('c1-paused', { syncDisabled: true })],
      skipped: [
        { sourceId: 'c1-elsewhere', reason: `classic source last synced on host ${HOST_B.slice(0, 8)}; its resident there watches it (or bind it here with GBRAIN_NOTIFIER_CLASSIC_SOURCES=c1-elsewhere)` },
        { sourceId: 'c1-no-path', reason: 'no local checkout path' },
        { sourceId: 'c1-plain-dir', reason: `${PLAIN_DIR} is not a git checkout on this host` },
        { sourceId: 'c1-unrecorded', reason: 'classic source with no recorded syncer host; run gbrain sync --source c1-unrecorded once on the host that syncs it, or set GBRAIN_NOTIFIER_CLASSIC_SOURCES=c1-unrecorded' },
      ],
      rowIds: ['c1-bound-here', 'c1-elsewhere', 'c1-mine', 'c1-no-path', 'c1-paused', 'c1-plain-dir', 'c1-unrecorded'],
    });
    return answers;
  });
});

// Every claim must run on the Rust store: a refusal fails here and in the case.
test('the Rust arm compares every C1 journal notifier case, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-journal-notifier.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 5, refused: 0, diverged: 0 });
});
