/**
 * C1 journal parity: the commit notifier's host lease claim (notifier/store.ts `claimLease`), which the resident that
 * settles a `remember` or `put_pages` write takes before it syncs, on every arm (PGLite always; Postgres with
 * DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a claim wins a host with no lease (fence 1), renews the caller's own lease (fence kept), loses to another
 *    owner's live lease and reads that holder (owner, fence, kind, pid, live, expiry as a millisecond ISO string), and
 *    takes over an expired lease (fence + 1). Hosts are independent.
 *  - Regression: on a Rust brain the claim sent raw SQL through `executeRaw`, which the Rust engine never serves, so the
 *    resident refused before it synced and a write stayed pending.
 *  - Why existing coverage misses it: test/commit-notifier*.test.ts drive the lease on PGLite and Postgres only, and no
 *    parity file calls it.
 *  - Seam: none. Real engines; expiry times are compared by shape only.
 *
 * Strict: a typed `engine_capability_missing` from any call fails the case, and the trailing tally pin fails when the
 * Rust arm stops comparing a case.
 */
import { describe, expect, test } from 'bun:test';
import { claimLease } from '../../src/core/notifier/store.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const HOST_A = 'c1000000-0000-4000-8000-00000000a001';
const HOST_B = 'c1000000-0000-4000-8000-00000000a002';
const ISO_MS = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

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
    const answers = { won, renewed, lost, otherHost, takenOver, afterTakeover };
    expect(answers).toEqual({
      won: { owner: true, fence: 1 },
      renewed: { owner: true, fence: 1 },
      lost: { owner: false, holder: { owner_id: 'owner-1', fence: 1, resident_kind: 'autopilot', pid: 101, live: true } },
      otherHost: { owner: true, fence: 1 },
      takenOver: { owner: true, fence: 2 },
      afterTakeover: { owner: false, holder: { owner_id: 'owner-3', fence: 2, resident_kind: 'autopilot', pid: 303, live: true } },
    });
    return answers;
  });
});

// Every claim must run on the Rust store: a refusal fails here and in the case.
test('the Rust arm compares every C1 journal notifier case, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-journal-notifier.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 1, refused: 0, diverged: 0 });
});
