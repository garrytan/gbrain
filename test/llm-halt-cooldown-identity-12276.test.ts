/**
 * #12276: the provider-halt cooldown (#4310) is one entry per provider key, and the calls that settle after awaiting
 * the handler changed whatever entry the key held by then. A call admitted before a halt that succeeded later deleted
 * the cooldown armed after it, probe in flight included, so a job the halt had deferred reached the provider again
 * before the probe settled. A probe that deferred or failed on its own merits likewise reopened a cooldown re-armed
 * while it ran. Each call now changes only the entry it was admitted under (or a streak-only one).
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { withGlobalLlmHaltCooldown, _resetLlmHaltCooldownsForTests, HALT_COOLDOWN_BASE_MS } from '../src/core/minions/llm-halt-cooldown.ts';
import { RateLeaseUnavailableError } from '../src/core/minions/rate-leases.ts';
import type { MinionJobContext } from '../src/core/minions/types.ts';

const authError = () => Object.assign(new Error('provider rejected'), { status: 401 });
const job = (name: string): MinionJobContext => ({ id: 1, name: 'facts-absorb', data: { name }, attempts_made: 0,
  signal: new AbortController().signal, deadlineAtMs: null, updateProgress: async () => {} }) as unknown as MinionJobContext;

const held = new Map<string, (outcome: Error | null) => void>();
/** One provider, a clock the test moves, and a handler whose calls the test settles one by one. */
function harness() {
  let clock = 1_000_000;
  const entries: string[] = [];
  const run = withGlobalLlmHaltCooldown(() => 'prov-a', async (j) => {
    const name = String(j.data.name);
    entries.push(name);
    const outcome = await new Promise<Error | null>((resolve) => { held.set(name, resolve); });
    if (outcome) throw outcome;
    return { ok: name };
  }, { now: () => clock });
  /** Starts a call and waits until its handler holds it (the call is wrapped: an async function would adopt it). */
  const start = async (name: string) => {
    const call = run(job(name)); call.catch(() => undefined);
    for (let i = 0; i < 100 && !held.has(name); i++) await Bun.sleep(0);
    if (!held.has(name)) throw new Error(`${name} was not admitted`);
    return { call };
  };
  /** A call that must be deferred at admission: the error it got, or `admitted` when the handler took it. */
  const deferral = async (name: string) => {
    const call = run(job(name)).then(() => 'admitted', (error: unknown) => error);
    return Promise.race([call, Bun.sleep(50).then(() => 'admitted')]);
  };
  const settle = async (name: string, outcome: Error | null) => { held.get(name)!(outcome); held.delete(name); await Bun.sleep(0); };
  return { entries, start, deferral, settle, advance: (ms: number) => { clock += ms; } };
}

beforeEach(() => _resetLlmHaltCooldownsForTests());
afterEach(() => {
  for (const release of held.values()) release(null);
  held.clear();
  _resetLlmHaltCooldownsForTests();
});

test('a call admitted before the halt that succeeds during the probe does not open the gate', async () => {
  const h = harness();
  const first = await h.start('first');
  const failing = await h.start('failing');
  await h.settle('failing', authError());
  await expect(failing.call).rejects.toThrow('provider rejected');
  h.advance(HALT_COOLDOWN_BASE_MS.auth + 1);
  const probe = await h.start('probe');

  await h.settle('first', null);
  await expect(first.call).resolves.toEqual({ ok: 'first' });
  // On master the success deleted the cooldown, so this retry reached the handler a second time.
  expect(await h.deferral('failing')).toBeInstanceOf(RateLeaseUnavailableError);
  expect(h.entries).toEqual(['first', 'failing', 'probe']);

  await h.settle('probe', null);
  await expect(probe.call).resolves.toEqual({ ok: 'probe' });
  const after = await h.start('after');
  await h.settle('after', null);
  await expect(after.call).resolves.toEqual({ ok: 'after' });
  expect(h.entries).toEqual(['first', 'failing', 'probe', 'after']);
});

for (const outcome of ['defers', 'fails on its own merits'] as const) {
  test(`a probe that ${outcome} leaves a cooldown re-armed while it ran in place`, async () => {
    const h = harness();
    const older = await h.start('older');
    const failing = await h.start('failing');
    await h.settle('failing', authError());
    await expect(failing.call).rejects.toThrow('provider rejected');
    h.advance(HALT_COOLDOWN_BASE_MS.auth + 1);
    const probe = await h.start('probe');

    // The call admitted before the halt now fails with it too: a new cooldown.
    await h.settle('older', authError());
    await expect(older.call).rejects.toThrow('provider rejected');
    const err = outcome === 'defers' ? new RateLeaseUnavailableError('nested', 1, 1, 1000) : new Error('this item failed');
    await h.settle('probe', err);
    await expect(probe.call).rejects.toBe(err);
    // On master the probe reset the new cooldown, so this call reached the provider.
    expect(await h.deferral('next')).toBeInstanceOf(RateLeaseUnavailableError);
    expect(h.entries).toEqual(['older', 'failing', 'probe']);
  });
}
