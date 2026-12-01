/**
 * A host registration whose lease is lost keeps refusing until it registers again (src/core/persistence/
 * host-registration.ts `startHostRegistration`; follow-up C1 of the swap-fence lane).
 *
 * On lease_lost the handle must keep the old (lost) fence registered while it registers again: every protected call
 * then carries a fence the store refuses with lease_lost, and the dispatch refuses a call with no fence
 * (rust-engine/fence-dispatch.ts). Fails on: a handle that clears the old fence before the new registration resolves,
 * so for that window (a pending acquire, an acquire that throws, or a name another live process holds) `fenceFor`
 * answers null and a protected call goes out unfenced, as a process with no registration, and the store takes an
 * implicit lease for it: the host that lost its lease writes again.
 */
import { describe, expect, test } from 'bun:test';
import { fenceFor, hostLeaseName, hostRegistrationOf } from '../src/core/persistence/host-fence.ts';
import { HOST_FENCED_MEMBERS } from '../src/core/persistence/fenced-members.ts';
import { startHostRegistration } from '../src/core/persistence/host-registration.ts';
import { refuseUnfencedLeaseCall } from '../src/core/rust-engine/fence-dispatch.ts';
import type { LeaseToken, RustLeases, WriteOrigin } from '../src/core/rust-engine/store-members/leases.ts';

const HOST = '11111111-2222-4333-8444-555555555555';
const ORIGIN: WriteOrigin = { host_id: HOST, incarnation: 'n1', writer_id: 'local_consumer:serve' };
const MEMBER = [...HOST_FENCED_MEMBERS][0]!;
const lost = () => Object.assign(new Error('lost'), { code: 'lease_lost' });

/** Fake lease members: `acquire` runs the queued behaviour (default: the next epoch); renew throws lease_lost once armed. */
function fakeLeases() {
  let epoch = 0;
  const state = { loseNext: false, released: [] as LeaseToken[], acquire: [] as Array<() => Promise<LeaseToken | null>> };
  const next = (name: string): LeaseToken => ({ name, epoch: ++epoch, token: `t${epoch}` });
  const leases: RustLeases = {
    acquire: async (name) => { const step = state.acquire.shift(); return step ? step() : next(name); },
    takeOver: async () => null,
    renew: async () => { if (state.loseNext) { state.loseNext = false; throw lost(); } },
    release: async (l) => { state.released.push(l); },
    // Another host's live holder: never provably dead from this machine, so never taken over.
    read: async (name) => ({ name, epoch, live: true, holder: { host_id: 'other-host', incarnation: 'x', writer_id: 'w' } }) as never,
    assert: async () => undefined,
  };
  return { leases, state, next };
}

/** What a protected call with no fence of its own meets on this (multi-user) engine object. */
function unfencedCall(engine: object): string {
  try { refuseUnfencedLeaseCall(engine as { multiuser: boolean }, MEMBER, []); return 'sent unfenced'; }
  catch (error) { return (error as { code?: string }).code ?? String(error); }
}

describe('a host registration whose lease is lost', () => {
  test('keeps the old fence while the new acquire is pending, then carries the new epoch', async () => {
    const { leases, state, next } = fakeLeases();
    const engine = { multiuser: true };
    const handle = startHostRegistration(engine, { hostId: HOST, origin: ORIGIN, leases, everyMs: 60_000 });
    await handle.first;
    expect(fenceFor(engine)?.epoch).toBe(1);
    let resolveAcquire!: (token: LeaseToken) => void;
    state.acquire.push(() => new Promise(resolve => { resolveAcquire = resolve; }));
    state.loseNext = true;
    const renewing = handle.renew();
    await new Promise(r => setTimeout(r, 10));
    // The window: the old fence still answers, so the store refuses lease_lost and an unfenced call is refused here.
    expect(fenceFor(engine)).toEqual({ name: hostLeaseName(HOST), epoch: 1, token: 't1' });
    expect(unfencedCall(engine)).toBe('host_fence_required');
    resolveAcquire(next(hostLeaseName(HOST)));
    await renewing;
    expect(fenceFor(engine)?.epoch).toBe(2);
    expect(handle.fence?.epoch).toBe(2);
    await handle.stop();
    expect(state.released.map(l => l.epoch)).toEqual([2]);
    expect(hostRegistrationOf(engine)).toBeNull();
  });

  test('keeps the old fence when the new acquire fails, and registers on the next tick', async () => {
    const { leases, state } = fakeLeases();
    const engine = { multiuser: true };
    const errors: unknown[] = [];
    const handle = startHostRegistration(engine, { hostId: HOST, origin: ORIGIN, leases, everyMs: 60_000, onError: e => errors.push(e) });
    await handle.first;
    state.acquire.push(async () => { throw Object.assign(new Error('store unreachable'), { code: 'owner_unavailable' }); });
    state.loseNext = true;
    await handle.renew();
    expect(errors).toHaveLength(1);
    expect(fenceFor(engine)?.epoch).toBe(1);
    expect(unfencedCall(engine)).toBe('host_fence_required');
    await handle.renew();
    expect(fenceFor(engine)?.epoch).toBe(2);
    await handle.stop();
    expect(hostRegistrationOf(engine)).toBeNull();
  });

  test('keeps the old fence when another live process holds the name, tells the holder once, and stop clears it', async () => {
    const { leases, state } = fakeLeases();
    const engine = { multiuser: true };
    let lostCalls = 0;
    const handle = startHostRegistration(engine, { hostId: HOST, origin: ORIGIN, leases, everyMs: 60_000, onLost: () => { lostCalls++; } });
    await handle.first;
    state.acquire.push(async () => null, async () => null);
    state.loseNext = true;
    await handle.renew();
    expect(lostCalls).toBe(1);
    expect(handle.fence).toBeNull();
    expect(fenceFor(engine)?.epoch).toBe(1);
    expect(unfencedCall(engine)).toBe('host_fence_required');
    await handle.renew(); // still held elsewhere: still refused, and the holder is not told again
    expect(lostCalls).toBe(1);
    expect(fenceFor(engine)?.epoch).toBe(1);
    await handle.stop();
    expect(hostRegistrationOf(engine)).toBeNull();
    expect(unfencedCall(engine)).toBe('sent unfenced');
    expect(state.released).toEqual([]); // the lost epoch is not sent back to the store
  });
});
