/**
 * C1 census (page-embedding-lease.ts:87): the page embedding lease (`takePageEmbeddingLease`, `renewPageEmbeddingLease`,
 * `releasePageEmbeddingLease`) is served on Rust by three store members over the native methods the addon already has,
 * so a Rust brain takes, renews and releases an `embed-page:<page id>` lease row instead of refusing at the lease.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on PGLite, Postgres and Rust a free lease is taken, a lease another token holds is not, an expired one is
 *    taken over; only the holder's token renews it; a release deletes the holder's row and every expired `embed-page:`
 *    row, and keeps an unexpired lease of another holder and every other cycle lock; a release answers `undefined`; a
 *    token that is not a uuid is refused and writes nothing. Inside a transaction the renew runs as a statement of that
 *    transaction: it answers like the root call, a rollback drops it, and a lost lease makes `assertHeld` throw
 *    `lock_busy` before anything installs. `acquirePageEmbeddingLease` takes, waits as a busy lease while contended, and
 *    releases on dispose.
 *  - Regression: the three members had no Rust store member (members/jobs.ts mapped them to minion_queue and the engine
 *    refused them as engine_capability_missing), so every Rust embed path stopped at the lease.
 *  - Why existing coverage misses it: engine-landing-members.test.ts and page-embedding-lease.serial.test.ts run on the
 *    SQL engines only and read the rows through raw SQL; engine-parity/cycle-locks.test.ts covers the cycle locks, not
 *    the lease.
 *  - Seam: real engines through typed members only (readCycleLocks reads the rows; refreshCycleLock ages a row, never
 *    sleeping). The member shape is checked on a stub brain and in the member source; the lease SQL is pinned by sha256.
 *
 * Strict: the file's Rust tally pin fails when any case ends on a typed refusal instead of comparing.
 */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import type { BrainEngine, CycleLockRow } from '../../src/core/engine.ts';
import { isStoreOriginError } from '../../src/core/engine-capability-refusal.ts';
import { acquirePageEmbeddingLease, pageEmbeddingLeaseId, pageEmbeddingLeaseProbe } from '../../src/core/page-embedding-lease.ts';
import { WRITE_MEMBERS } from '../../src/core/rust-engine/member-access.ts';
import * as jobsMembers from '../../src/core/rust-engine/store-members/jobs.ts';
import { STORE_MEMBERS } from '../../src/core/rust-engine/store-members/index.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';

const FILE = 'test/engine-parity/c1-page-embedding-lease.test.ts';
const { parityTest, arms, resetArm } = parityArms(testBackends());

const LEASE_MEMBERS = ['takePageEmbeddingLease', 'renewPageEmbeddingLease', 'releasePageEmbeddingLease'] as const;
type LeaseMember = typeof LEASE_MEMBERS[number];

const TOKEN_A = '00000000-0000-4000-8000-0000000000a1';
const TOKEN_B = '00000000-0000-4000-8000-0000000000b1';
const TOKEN_C = '00000000-0000-4000-8000-0000000000c1';

const take = (token: string, ttlMinutes = 10, holderPid = 4242, holderHost = 'host-a') => ({ holderPid, holderHost, acquisitionToken: token, ttlMinutes });
const ms = (v: Date | string | null | undefined) => (v == null ? null : new Date(v).getTime());

/** The lease rows of `ids`, as comparable fields (no timestamps; `live` is the expiry against the store clock). */
async function rows(engine: BrainEngine, ids: readonly string[]) {
  const found = await engine.readCycleLocks({ by: 'ids', lockIds: ids });
  return found.map((r: CycleLockRow) => ({ id: r.id, pid: Number(r.holder_pid), host: r.holder_host, token: r.acquisition_token, live: ms(r.ttl_expires_at)! >= ms(r.db_now)! }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

async function expiryOf(engine: BrainEngine, id: string): Promise<number | null> {
  const [row] = await engine.readCycleLocks({ by: 'id', lockId: id });
  return row ? ms(row.ttl_expires_at) : null;
}

/** How a call settled: its value, or that it was refused (the refusal's text differs per engine and is not compared). */
async function settle<T>(run: () => Promise<T>): Promise<{ value: T } | { refused: true }> {
  try {
    return { value: await run() };
  } catch {
    return { refused: true };
  }
}

// ------------------------------------------------------------------------------------------------- statement and shape

/** The three lease statements (engine-sql/cycle-locks.ts), unchanged since they moved there: the PGLite and Postgres arms. */
const LEASE_SQL_SHA: Record<string, string> = {
  PAGE_EMBEDDING_LEASE_TAKE_SQL: 'd024f75e979ce6cb07c86491e4d48ffac525db3083fe6d3cc2f4041a41499a38',
  PAGE_EMBEDDING_LEASE_RENEW_SQL: 'aa23ba4b71b54514d3302c17641e3b2f41f4677848778eb4ca51598b576cc1f4',
  PAGE_EMBEDDING_LEASE_RELEASE_SQL: 'c40f1588205507895a84fb85315246658bef1a81c31dc382cde55e26c30f45ce',
};

test('the three lease statements keep their bytes (sha256)', () => {
  const source = readFileSync(new URL('../../src/core/engine-sql/cycle-locks.ts', import.meta.url), 'utf8');
  const got: Record<string, string> = {};
  for (const name of Object.keys(LEASE_SQL_SHA)) {
    const m = new RegExp(`const ${name} = \`([^\`]*)\`;`).exec(source);
    expect(m).not.toBeNull();
    got[name] = createHash('sha256').update(m![1]!).digest('hex');
  }
  expect(got).toEqual(LEASE_SQL_SHA);
});

/** The `export const <member>` declaration in store-members/jobs.ts, up to the next top-level declaration. */
function memberSource(member: string): string {
  const source = readFileSync(new URL('../../src/core/rust-engine/store-members/jobs.ts', import.meta.url), 'utf8');
  const start = source.indexOf(`export const ${member}:`);
  expect(start).toBeGreaterThanOrEqual(0);
  const rest = source.slice(start + 1);
  const next = rest.search(/\n(?:export |const |function |type |\/\*\*)/);
  return source.slice(start, next < 0 ? undefined : start + 1 + next);
}

describe('the Rust lease members', () => {
  test('each is the served store member, a write member, and one storeCall to its own native method', async () => {
    for (const member of LEASE_MEMBERS) {
      const impl = (jobsMembers as Record<string, unknown>)[member];
      expect({ member, type: typeof impl }).toEqual({ member, type: 'function' });
      expect((STORE_MEMBERS as Record<string, unknown>)[member]).toBe(impl);
      expect({ member, write: WRITE_MEMBERS.has(member) }).toEqual({ member, write: true });
      const text = memberSource(member);
      expect({ member, storeCalls: text.split('storeCall(').length - 1, native: text.split(`brain.${member}(`).length - 1, brainCalls: text.split('brain.').length - 1 })
        .toEqual({ member, storeCalls: 1, native: 1, brainCalls: 1 });
    }
  });

  test('each passes its arguments through unchanged, and a native rejection comes back through storeCall', async () => {
    for (const member of LEASE_MEMBERS) {
      const impl = (jobsMembers as Record<string, (...a: unknown[]) => Promise<unknown>>)[member]!;
      const sent: unknown[] = [];
      const answer = member === 'releasePageEmbeddingLease' ? null : true;
      const brain = new Proxy({}, { get: (_t, prop) => (...args: unknown[]) => { sent.push([String(prop), ...args]); return Promise.resolve(answer); } });
      const opts = { acquisitionToken: TOKEN_A, ttlMinutes: 2 };
      const value = await impl(brain, 'embed-page:7', opts);
      expect({ member, sent }).toEqual({ member, sent: [[member, 'embed-page:7', opts]] });
      expect(sent[0] && (sent[0] as unknown[])[2]).toBe(opts);
      // The release is void on every engine: the native unit answer (null) never leaks out.
      expect({ member, value }).toEqual({ member, value: member === 'releasePageEmbeddingLease' ? undefined : true });
      const failing = new Proxy({}, { get: () => () => Promise.reject(Object.assign(new Error('boom'), { code: 'invalid' })) });
      const error = await impl(failing, 'embed-page:7', opts).then(() => null, (e: unknown) => e);
      expect({ member, storeOrigin: isStoreOriginError(error) }).toEqual({ member, storeOrigin: true });
    }
  });

  test('the release answers undefined for a native undefined too', async () => {
    const brain = { releasePageEmbeddingLease: () => Promise.resolve(undefined) };
    expect(await jobsMembers.releasePageEmbeddingLease(brain as never, 'embed-page:7', { acquisitionToken: TOKEN_A })).toBeUndefined();
  });
});

// ------------------------------------------------------------------------------------------------------------- parity

describe('engine parity: the page embedding lease', () => {
  parityTest('a free lease is taken, a held one is not, an expired one is taken over', { methods: ['takePageEmbeddingLease', 'readCycleLocks'] }, async (engine) => {
    const free = await engine.takePageEmbeddingLease('embed-page:11', take(TOKEN_A));
    const held = await engine.takePageEmbeddingLease('embed-page:11', take(TOKEN_B, 10, 5151, 'host-b'));
    const sameToken = await engine.takePageEmbeddingLease('embed-page:11', take(TOKEN_A));
    // A negative TTL writes a row that is already expired; the next taker takes it over.
    const expiredTake = await engine.takePageEmbeddingLease('embed-page:12', take(TOKEN_A, -1));
    const afterExpired = await rows(engine, ['embed-page:12']);
    const takeover = await engine.takePageEmbeddingLease('embed-page:12', take(TOKEN_B, 10, 5151, 'host-b'));
    const upper = await engine.takePageEmbeddingLease('embed-page:13', take(TOKEN_C.toUpperCase()));
    expect({ free, held, sameToken, expiredTake, takeover, upper }).toEqual({ free: true, held: false, sameToken: false, expiredTake: true, takeover: true, upper: true });
    const after = await rows(engine, ['embed-page:11', 'embed-page:12', 'embed-page:13']);
    expect(after.map(r => [r.id, r.token, r.live])).toEqual([['embed-page:11', TOKEN_A, true], ['embed-page:12', TOKEN_B, true], ['embed-page:13', TOKEN_C, true]]);
    return { free, held, sameToken, expiredTake, afterExpired, takeover, upper, after };
  });

  parityTest('only the holder renews; a lost or wrong token renews nothing', { methods: ['takePageEmbeddingLease', 'renewPageEmbeddingLease', 'readCycleLocks'] }, async (engine) => {
    const id = 'embed-page:21';
    await engine.takePageEmbeddingLease(id, take(TOKEN_A, 10));
    const before = await expiryOf(engine, id);
    const wrong = await engine.renewPageEmbeddingLease(id, { acquisitionToken: TOKEN_B, ttlMinutes: 60 });
    const unchanged = (await expiryOf(engine, id)) === before;
    const own = await engine.renewPageEmbeddingLease(id, { acquisitionToken: TOKEN_A, ttlMinutes: 60 });
    const pushed = (await expiryOf(engine, id))! > before! + 40 * 60_000;
    const missing = await engine.renewPageEmbeddingLease('embed-page:no-such', { acquisitionToken: TOKEN_A, ttlMinutes: 60 });
    // An expired lease still renews for its own token (the renew fences on the token alone), until another path takes it.
    await engine.takePageEmbeddingLease('embed-page:22', take(TOKEN_A, -1));
    const expiredOwn = await engine.renewPageEmbeddingLease('embed-page:22', { acquisitionToken: TOKEN_A, ttlMinutes: 10 });
    await engine.takePageEmbeddingLease('embed-page:23', take(TOKEN_A, -1));
    const stolen = await engine.takePageEmbeddingLease('embed-page:23', take(TOKEN_B));
    const lost = await engine.renewPageEmbeddingLease('embed-page:23', { acquisitionToken: TOKEN_A, ttlMinutes: 10 });
    const upperOwn = await engine.renewPageEmbeddingLease(id, { acquisitionToken: TOKEN_A.toUpperCase(), ttlMinutes: 60 });
    const out = { wrong, unchanged, own, pushed, missing, expiredOwn, stolen, lost, upperOwn, rows: await rows(engine, [id, 'embed-page:22', 'embed-page:23']) };
    expect(out).toMatchObject({ wrong: false, unchanged: true, own: true, pushed: true, missing: false, expiredOwn: true, stolen: true, lost: false, upperOwn: true });
    return out;
  });

  parityTest('a release deletes its own row and expired embed-page rows, keeps live leases and other locks, and answers undefined',
    { methods: ['takePageEmbeddingLease', 'releasePageEmbeddingLease', 'acquireCycleLock', 'readCycleLocks'] }, async (engine) => {
      const all = ['embed-page:31', 'embed-page:32', 'embed-page:33', 'embed-page:34', 'gbrain-cycle:lease', 'gbrain-fs:lease', 'embed-pagex:1'];
      await engine.takePageEmbeddingLease('embed-page:31', take(TOKEN_A));
      await engine.takePageEmbeddingLease('embed-page:32', take(TOKEN_B, 10, 5151, 'host-b'));
      await engine.takePageEmbeddingLease('embed-page:33', take(TOKEN_C, -1, 6161, 'gone'));
      await engine.takePageEmbeddingLease('embed-page:34', take(TOKEN_B, -1, 5151, 'host-b'));
      // Expired rows that are not page embedding leases: a cycle lock, a filesystem lock and an id that only looks alike.
      await engine.acquireCycleLock('gbrain-cycle:lease', { holderPid: 7171, holderHost: 'cycle', acquisitionToken: TOKEN_C, ttlMinutes: -1, stealGraceSeconds: 0 });
      await engine.acquireCycleLock('gbrain-fs:lease', { holderPid: 7272, holderHost: 'fs', acquisitionToken: TOKEN_A, ttlMinutes: -1, stealGraceSeconds: 0 });
      await engine.takePageEmbeddingLease('embed-pagex:1', take(TOKEN_C, -1));
      const start = (await rows(engine, all)).map(r => r.id);
      // Another holder's token deletes nothing of A's, but sweeps the expired embed-page rows.
      const wrong = await engine.releasePageEmbeddingLease('embed-page:31', { acquisitionToken: TOKEN_C });
      const afterWrong = (await rows(engine, all)).map(r => r.id);
      const own = await engine.releasePageEmbeddingLease('embed-page:31', { acquisitionToken: TOKEN_A.toUpperCase() });
      const afterOwn = (await rows(engine, all)).map(r => r.id);
      const missing = await engine.releasePageEmbeddingLease('embed-page:no-such', { acquisitionToken: TOKEN_A });
      const out = { start, wrong, afterWrong, own, afterOwn, missing, isUndefined: [wrong, own, missing].map(v => v === undefined) };
      expect(out).toEqual({
        start: ['embed-page:31', 'embed-page:32', 'embed-page:33', 'embed-page:34', 'embed-pagex:1', 'gbrain-cycle:lease', 'gbrain-fs:lease'],
        wrong: undefined,
        afterWrong: ['embed-page:31', 'embed-page:32', 'embed-pagex:1', 'gbrain-cycle:lease', 'gbrain-fs:lease'],
        own: undefined,
        afterOwn: ['embed-page:32', 'embed-pagex:1', 'gbrain-cycle:lease', 'gbrain-fs:lease'],
        missing: undefined,
        isUndefined: [true, true, true],
      });
      return out;
    });

  parityTest('a token that is not a uuid is refused by take, renew and release and writes nothing', { methods: ['takePageEmbeddingLease', 'renewPageEmbeddingLease', 'releasePageEmbeddingLease', 'readCycleLocks'] }, async (engine) => {
    await engine.takePageEmbeddingLease('embed-page:41', take(TOKEN_A, -1));
    const takeBad = await settle(() => engine.takePageEmbeddingLease('embed-page:42', take('not-a-uuid')));
    const takeOverBad = await settle(() => engine.takePageEmbeddingLease('embed-page:41', take('not-a-uuid')));
    const renewBad = await settle(() => engine.renewPageEmbeddingLease('embed-page:41', { acquisitionToken: 'not-a-uuid', ttlMinutes: 10 }));
    const releaseBad = await settle(() => engine.releasePageEmbeddingLease('embed-page:41', { acquisitionToken: 'not-a-uuid' }));
    // The refused release did not sweep: the expired row is still there, still A's.
    const left = await rows(engine, ['embed-page:41', 'embed-page:42']);
    const out = { takeBad, takeOverBad, renewBad, releaseBad, left };
    expect(out).toEqual({ takeBad: { refused: true }, takeOverBad: { refused: true }, renewBad: { refused: true }, releaseBad: { refused: true },
      left: [{ id: 'embed-page:41', pid: 4242, host: 'host-a', token: TOKEN_A, live: false }] });
    return out;
  });

  parityTest('inside a transaction the renew is a statement of that transaction: it answers, and a rollback drops it',
    { methods: ['takePageEmbeddingLease', 'renewPageEmbeddingLease', 'readCycleLocks', 'transaction'] }, async (engine) => {
      const id = 'embed-page:51';
      await engine.takePageEmbeddingLease(id, take(TOKEN_A, 10));
      const before = await expiryOf(engine, id);
      const inTx = await engine.transaction(async tx => ({
        own: await tx.renewPageEmbeddingLease(id, { acquisitionToken: TOKEN_A, ttlMinutes: 60 }),
        wrong: await tx.renewPageEmbeddingLease(id, { acquisitionToken: TOKEN_B, ttlMinutes: 60 }),
        seenInside: ((await expiryOf(tx, id))! > before! + 40 * 60_000),
      }));
      const committed = await expiryOf(engine, id);
      const pushed = committed! > before! + 40 * 60_000;
      // Renew, then throw: the transaction rolls back and the renew goes with it.
      const thrown = await engine.transaction(async tx => {
        const renewed = await tx.renewPageEmbeddingLease(id, { acquisitionToken: TOKEN_A, ttlMinutes: 600 });
        const seen = ((await expiryOf(tx, id))! > committed! + 400 * 60_000);
        throw Object.assign(new Error('install failed'), { renewed, seen });
      }).then(() => null, (e: { message: string; renewed?: boolean; seen?: boolean }) => ({ message: e.message, renewed: e.renewed, seen: e.seen }));
      const unchanged = (await expiryOf(engine, id)) === committed;
      const out = { inTx, pushed, thrown, unchanged };
      expect(out).toEqual({ inTx: { own: true, wrong: false, seenInside: true }, pushed: true, thrown: { message: 'install failed', renewed: true, seen: true }, unchanged: true });
      return out;
    });

  parityTest('a lost lease makes assertHeld throw lock_busy inside the install transaction, and nothing installs',
    { methods: ['takePageEmbeddingLease', 'renewPageEmbeddingLease', 'releasePageEmbeddingLease', 'refreshCycleLock', 'readCycleLocks', 'transaction', 'setConfig', 'getConfig'] }, async (engine) => {
      const pageId = 61;
      const id = pageEmbeddingLeaseId(pageId);
      const lease = await acquirePageEmbeddingLease(engine, pageId);
      expect(lease.busy).toBe(false);
      if (lease.busy) throw new Error('unreachable');
      const [mine] = await engine.readCycleLocks({ by: 'id', lockId: id });
      const held = { pid: Number(mine!.holder_pid) === process.pid, host: mine!.holder_host === hostname() };
      // The lease held: the install transaction renews it and installs.
      await engine.transaction(async tx => { await lease.assertHeld(tx); await tx.setConfig('c1.lease.install', 'first'); });
      const first = await engine.getConfig('c1.lease.install');
      // It expires (aged through the cycle-lock refresh, as a stalled holder's would) and another path takes it over.
      const aged = await engine.refreshCycleLock(id, { holderPid: process.pid, acquisitionToken: mine!.acquisition_token, ttlMinutes: -1 });
      const takenOver = await engine.takePageEmbeddingLease(id, take(TOKEN_B));
      let ranAfterAssert = false;
      const failure = await engine.transaction(async tx => {
        await tx.setConfig('c1.lease.install', 'second');
        await lease.assertHeld(tx);
        ranAfterAssert = true;
      }).then(() => null, (e: { code?: string }) => ({ code: e.code }));
      const second = await engine.getConfig('c1.lease.install');
      // Once lost, assertHeld refuses again without asking the store.
      const again = await engine.transaction(async tx => { await lease.assertHeld(tx); }).then(() => null, (e: { code?: string }) => ({ code: e.code }));
      await lease[Symbol.asyncDispose]();
      // The lost holder's release leaves the new holder's live row in place.
      const left = await rows(engine, [id]);
      const out = { held, first, aged, takenOver, failure, ranAfterAssert, second, again, left };
      expect(out).toEqual({ held: { pid: true, host: true }, first: 'first', aged: true, takenOver: true, failure: { code: 'lock_busy' }, ranAfterAssert: false,
        second: 'first', again: { code: 'lock_busy' }, left: [{ id, pid: 4242, host: 'host-a', token: TOKEN_B, live: true }] });
      return out;
    });

  parityTest('acquirePageEmbeddingLease takes, a contender waits and gets a busy lease, and dispose releases',
    { methods: ['takePageEmbeddingLease', 'releasePageEmbeddingLease', 'readCycleLocks'] }, async (engine) => {
      const pageId = 71;
      const id = pageEmbeddingLeaseId(pageId);
      let contended = 0;
      pageEmbeddingLeaseProbe.contended = () => { contended++; };
      pageEmbeddingLeaseProbe.waitBoundMs = 200;
      try {
        const first = await acquirePageEmbeddingLease(engine, pageId);
        const heldRows = (await rows(engine, [id])).map(r => ({ id: r.id, pid: r.pid === process.pid, host: r.host === hostname(), live: r.live }));
        const second = await acquirePageEmbeddingLease(engine, pageId);
        const secondBusy = second.busy;
        await second[Symbol.asyncDispose]();
        const stillHeld = (await rows(engine, [id])).length;
        await first[Symbol.asyncDispose]();
        const afterDispose = await rows(engine, [id]);
        const third = await acquirePageEmbeddingLease(engine, pageId);
        const thirdBusy = third.busy;
        await third[Symbol.asyncDispose]();
        const out = { firstBusy: first.busy, heldRows, secondBusy, waited: contended > 0, stillHeld, afterDispose, thirdBusy, end: await rows(engine, [id]) };
        expect(out).toEqual({ firstBusy: false, heldRows: [{ id, pid: true, host: true, live: true }], secondBusy: true, waited: true, stillHeld: 1, afterDispose: [], thirdBusy: false, end: [] });
        return out;
      } finally {
        pageEmbeddingLeaseProbe.contended = undefined;
        pageEmbeddingLeaseProbe.waitBoundMs = undefined;
      }
    });
});

/**
 * NAMED LIMIT (minutes_us overflow): the SQL arms cast ttlMinutes with `$N::int`, so a TTL outside int4 refuses with 22003
 * and a fractional one with 22P02, writing nothing. The Rust store takes any finite TTL: minutes_us rounds a fraction
 * (1.5 is 90 s) and saturates a huge one, whose expiry then wraps past the store clock, so the row is written already
 * expired and the next taker takes it over; a renew of a missing row answers false. Product callers pass the constant
 * PAGE_EMBEDDING_LEASE_TTL_MINUTES (2), so no caller reaches it. Pinned per arm so a change on either side shows here.
 */
describe('named limit: a lease TTL outside int4 or not an integer', () => {
  test('the SQL arms refuse it and write nothing; the Rust store takes it (rounded, or wrapped to already expired)', async () => {
    const seen: Record<string, unknown> = {};
    for (const arm of arms()) {
      await resetArm(arm);
      const { engine, backend } = arm;
      const code = (e: unknown) => ({ code: (e as { code?: unknown } | null)?.code });
      const huge = await engine.takePageEmbeddingLease('embed-page:81', take(TOKEN_A, 1_000_000_000_000)).then(value => ({ value }), code);
      const hugeRetake = await engine.takePageEmbeddingLease('embed-page:81', take(TOKEN_B));
      const fraction = await engine.takePageEmbeddingLease('embed-page:82', take(TOKEN_A, 1.5)).then(value => ({ value }), code);
      const fractionRetake = await engine.takePageEmbeddingLease('embed-page:82', take(TOKEN_B));
      const renewMissing = await engine.renewPageEmbeddingLease('embed-page:no-such', { acquisitionToken: TOKEN_A, ttlMinutes: 1_000_000_000_000 }).then(value => ({ value }), code);
      const tokens = (await rows(engine, ['embed-page:81', 'embed-page:82'])).map(r => [r.id, r.token]);
      seen[backend] = { huge, hugeRetake, fraction, fractionRetake, renewMissing, tokens };
    }
    const sql = { huge: { code: '22003' }, hugeRetake: true, fraction: { code: '22P02' }, fractionRetake: true, renewMissing: { code: '22003' },
      tokens: [['embed-page:81', TOKEN_B], ['embed-page:82', TOKEN_B]] };
    expect(seen.pglite).toEqual(sql);
    if ('postgres' in seen) expect(seen.postgres).toEqual(sql);
    if (rustArmRequested()) {
      expect(seen.rust).toEqual({ huge: { value: true }, hugeRetake: true, fraction: { value: true }, fractionRetake: false, renewMissing: { value: false },
        tokens: [['embed-page:81', TOKEN_B], ['embed-page:82', TOKEN_A]] });
    }
  }, 60_000);
});

test('the Rust arm compares every lease case and refuses none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally(FILE);
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 7, refused: 0, diverged: 0 });
});
