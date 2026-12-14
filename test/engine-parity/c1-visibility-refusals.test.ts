/**
 * C1 part 2: a remote write's visibility checks (persistence/page-visibility.ts) let a store or capability refusal
 * through, on every arm (PGLite always; Postgres with DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: `authorizePageVisibility` reads its grant probe fail-open: an unreadable probe (a database error) still
 *    counts as "no probe" and the check reads live. `writerReadPolicy` resolves an attested writer whose identity the
 *    access layer refuses (a coded refusal) as the guest. Neither turns an `engine_capability_missing` refusal or an
 *    error the Rust store raised (a `storeCall` rejection: `rust_store_unreadable`, `rust_store_locked`,
 *    `engine_closed`, ...) into that fallback: both throw, so the write fails or is retried instead of being checked
 *    without its probe or as the guest.
 *  - Regression: the probe's `catch {}` and the identity's `refusedAsGuest` swallowed every such error, so on a Rust
 *    brain an unreadable store or a member the engine does not serve was checked as if nothing had failed.
 *  - Why existing coverage misses it: the visibility tests run the real reads on PGLite and Postgres, where neither
 *    error occurs, and no parity file drives either fallback.
 *  - Seam: the failing read is replaced for one call. The store error is a real `storeCall` rejection (the Rust
 *    adapter's own mapping of a store `store_io` code); on the Rust arm the probe's store call itself rejects.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { opError } from '../../src/core/ops/contract.ts';
import { authorizePageVisibility, writerReadPolicy } from '../../src/core/persistence/page-visibility.ts';
import type { WriteAuthority } from '../../src/core/persistence/model.ts';
import { isStoreOriginError } from '../../src/core/engine-capability-refusal.ts';
import { capabilityMissing } from '../../src/core/rust-engine/errors.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { storeCall } from '../../src/core/rust-engine/store-members/common.ts';
import { parityArms, type ParityArm } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { arms, resetArm } = parityArms(testBackends());

const plain: WriteAuthority = { version: 1, principal: { kind: 'legacy_token', id: 'c1vr-token' }, remote: true, excludePrivate: true,
  sourceId: 'default', sourceIncarnation: 'unused', scopes: ['read', 'write'], operations: null, slugPrefixes: null } as unknown as WriteAuthority;
const attested: WriteAuthority = { ...plain, actingFor: { system: 'qm', external_id: 'c1vr-ext', member: 'alice-example' } } as WriteAuthority;

/** What the Rust adapter throws when the store rejects a call with `code` (store-members/common.ts storeCall). */
async function storeRejection(code: string, member: string): Promise<unknown> {
  return storeCall({ member }, () => Promise.reject(Object.assign(new Error(`${code}: injected`), { code }))).then(() => undefined, error => error);
}
/** A database failure as PGLite and Postgres raise it. */
const databaseError = () => Object.assign(new Error('relation "access_tokens" is unreadable'), { code: 'XX000' });
/** An access-layer refusal: the attested actor is no longer covered. */
const accessRefusal = () => opError('permission_denied', 'The attested actor is not covered.', 'Grant it again.');

const outcome = (run: Promise<unknown>) => run.then(value => ({ ok: value ?? null }), (error: { code?: unknown }) => ({ code: String(error?.code ?? error) }));

/** Runs `scenario` once per arm from a reset brain; answers are keyed by backend. */
async function perArm<T>(scenario: (arm: ParityArm) => Promise<T>): Promise<Record<string, T>> {
  const out: Record<string, T> = {};
  for (const arm of arms()) {
    await resetArm(arm);
    out[arm.backend] = await scenario(arm);
  }
  return out;
}
const onEvery = <T>(value: T) => Object.fromEntries(arms().map(arm => [arm.backend, value]));

/** Makes the engine's next `executeRaw` (the attested actor's coverage read) reject with `error`. */
async function withFailingExecuteRaw<T>(engine: BrainEngine, error: () => unknown, run: () => Promise<T>): Promise<T> {
  const spy = spyOn(engine, 'executeRaw').mockImplementationOnce((() => Promise.reject(error())) as never);
  try {
    return await run();
  } finally {
    spy.mockRestore();
  }
}

describe('C1 part 2 (F5): authorizePageVisibility lets a store or capability refusal of its probe through', () => {
  // Rust raises no database error, so only the injected probe error reaches it. With no probe the live owner-only read
  // (readOwnerOnlySourceConfig) is a member Rust does not serve yet; sourceIsOwnerOnly counts that unreadable answer as
  // owner-only (fail closed, owner-only.ts), and the served writer fence (readWriterSlugFence) finds this legacy token is
  // no owner speaking for itself, so the Rust arm refuses the write as a page it may not see.
  test('a database error from the probe still reads as no probe', async () => {
    expect(await perArm(async ({ engine }) => {
      const spy = spyOn(engine, 'readWriteVisibilityProbe').mockImplementationOnce((() => Promise.reject(databaseError())) as never);
      try {
        return await outcome(authorizePageVisibility(engine as never, plain, 'notes/c1vr'));
      } finally {
        spy.mockRestore();
      }
    })).toEqual(Object.fromEntries(arms().map(arm => [arm.backend, arm.backend === 'rust' ? { code: 'page_not_found' } : { ok: null }])));
  }, 60_000);

  test('a capability refusal of the probe throws', async () => {
    expect(await perArm(async ({ engine }) => {
      const spy = spyOn(engine, 'readWriteVisibilityProbe').mockImplementationOnce((() =>
        Promise.reject(capabilityMissing('raw_sql', 'readWriteVisibilityProbe'))) as never);
      try {
        return await outcome(authorizePageVisibility(engine as never, plain, 'notes/c1vr'));
      } finally {
        spy.mockRestore();
      }
    })).toEqual(onEvery({ code: 'engine_capability_missing' }));
  }, 60_000);

  test('on Rust, an unreadable store under the probe throws rust_store_unreadable', async () => {
    const rust = arms().find(arm => arm.backend === 'rust');
    if (!rust) return;
    await resetArm(rust);
    const brain = (rust.engine as RustEngine).openStore('readWriteVisibilityProbe').brain;
    const spy = spyOn(brain, 'readWriteVisibilityProbe').mockImplementationOnce((() =>
      Promise.reject(Object.assign(new Error('store_io: injected'), { code: 'store_io' }))) as never);
    try {
      expect(await outcome(authorizePageVisibility(rust.engine as never, plain, 'notes/c1vr'))).toEqual({ code: 'rust_store_unreadable' });
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  }, 60_000);
});

describe('C1 part 2 (F6): writerReadPolicy reads a refused attested writer as the guest, never a store or capability refusal', () => {
  const identities = (engine: BrainEngine) => writerReadPolicy(engine as never, attested, true, false).then(policy => policy.identities);

  test('an access refusal of the attested actor is the guest identity', async () => {
    expect(await perArm(async ({ engine }) => outcome(withFailingExecuteRaw(engine, accessRefusal, () => identities(engine)))))
      .toEqual(onEvery({ ok: [[]] }));
  }, 60_000);

  test('a database error of the attested actor read throws', async () => {
    expect(await perArm(async ({ engine }) => outcome(withFailingExecuteRaw(engine, databaseError, () => identities(engine)))))
      .toEqual(onEvery({ code: 'XX000' }));
  }, 60_000);

  test('a store error of the attested actor read throws', async () => {
    const rejection = await storeRejection('store_io', 'executeRaw');
    expect(await perArm(async ({ engine }) => outcome(withFailingExecuteRaw(engine, () => rejection, () => identities(engine)))))
      .toEqual(onEvery({ code: 'rust_store_unreadable' }));
  }, 60_000);

  test('a capability refusal of the attested actor read throws', async () => {
    expect(await perArm(async ({ engine }) =>
      outcome(withFailingExecuteRaw(engine, () => capabilityMissing('raw_sql', 'executeRaw'), () => identities(engine)))))
      .toEqual(onEvery({ code: 'engine_capability_missing' }));
  }, 60_000);

  test('on Rust, the attested actor read the engine does not serve throws instead of reading as the guest', async () => {
    const rust = arms().find(arm => arm.backend === 'rust');
    if (!rust) return;
    await resetArm(rust);
    expect(await outcome(identities(rust.engine))).toEqual({ code: 'engine_capability_missing' });
  }, 60_000);
});

test('storeCall preserves and tracks a frozen error without changing its fields', async () => {
  const error = Object.freeze(Object.assign(new Error('frozen store rejection'), { code: 'invalid_state' }));
  const before = Reflect.ownKeys(error);
  const result = await storeCall({ member: 'readWriteVisibilityProbe' }, () => Promise.reject(error)).catch(value => value);
  expect(result).toBe(error);
  expect(Reflect.ownKeys(error)).toEqual(before);
  expect(isStoreOriginError(result)).toBe(true);
});
