/**
 * C1 census (consumer-heartbeat.ts:161): the host consumer list (`listHostConsumers`) reads its rows through the typed
 * member `listHostConsumerRows`, so a Rust brain answers the consumers its store records (none) instead of refusing raw
 * SQL in writer status, doctor, the consumer election and upgrade-restart.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: PGLite and Rust list no consumers, before and after a heartbeat renews (PGLite keeps no heartbeat rows;
 *    the Rust store never writes a `persistence_consumers` row: rust/crates/gbrain-store/src/persistence/housekeeping.rs:6
 *    and worktree_admission.rs:12). Postgres lists the renewed consumer exactly as the raw read did, with or without a
 *    transaction and a signal. The list sends no `executeRaw` of its own. On Postgres the member sends the statement and
 *    parameters the raw read sent at 3d9040f1cb (frozen below). The Rust member makes no store or native call.
 *  - Regression: the list sent `SELECT <columns> FROM persistence_consumers ...` through executeRaw, which the Rust engine
 *    never serves (engine_capability_missing, raw_sql), so every caller that does not catch it refused on Rust.
 *  - Why existing coverage misses it: engine-parity/persistence.test.ts lists consumers on an empty brain only and stops
 *    on the Rust refusal; the Postgres e2e tests never compare the member with the raw read.
 *  - Seam: real engines; the executeRaw count takes only calls from consumer-heartbeat.ts (its stack frame), and the
 *    Postgres statement is recorded at runUnsafe. The Rust member is also called on a brain that throws on any access.
 *
 * Strict: a typed `engine_capability_missing` from any parity call fails the case.
 */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../../src/core/engine.ts';
import { LIST_HOST_CONSUMERS_SQL } from '../../src/core/engine-sql/persistence-claims.ts';
import { listHostConsumers, startConsumerHeartbeat } from '../../src/core/persistence/consumer-heartbeat.ts';
import { listHostConsumerRows as rustListHostConsumerRows } from '../../src/core/rust-engine/store-members/c1-journal.ts';
import { STORE_MEMBERS } from '../../src/core/rust-engine/store-members/index.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { parityArms } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';

const { arms, resetArm } = parityArms(testBackends());
const HOST = 'e0000000-0000-4000-8000-0000000000c1';

/** The consumer read listHostConsumers sent through executeRaw at 3d9040f1cb, verbatim (ROW_COLUMNS inlined). */
const FROZEN_SHA = '20b394344442c7d078d42a781d695de621e47cf3b85e57a4f9b8ba4abf666d6c';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

test('the member statement is the 3d9040f1cb caller literal, byte for byte', () => {
  expect(sha(LIST_HOST_CONSUMERS_SQL)).toBe(FROZEN_SHA);
});

test('the Rust member answers [] without touching the store brain', async () => {
  const touched: string[] = [];
  const brain = new Proxy({}, { get(_t, prop) { touched.push(String(prop)); throw new Error(`store brain touched: ${String(prop)}`); } });
  expect(await rustListHostConsumerRows(brain as never, HOST, { signal: new AbortController().signal })).toEqual([]);
  expect(await rustListHostConsumerRows(brain as never, HOST)).toEqual([]);
  expect(touched).toEqual([]);
  // The served member is this adapter (index.ts spreads c1-journal.ts into STORE_MEMBERS).
  expect((STORE_MEMBERS as Record<string, unknown>).listHostConsumerRows).toBe(rustListHostConsumerRows);
});

/** Sets an own `key` on `target` that reports its arguments to `seen`, then calls the method it shadows; returns the undo. */
function wrapOwn(target: object, key: string, seen: (args: unknown[]) => void): () => void {
  const t = target as Record<string, unknown>;
  const own = Object.prototype.hasOwnProperty.call(t, key);
  const original = t[key] as (...a: unknown[]) => unknown;
  t[key] = function (this: unknown, ...args: unknown[]) { seen(args); return original.apply(this, args); };
  return () => { if (own) t[key] = original; else delete t[key]; };
}

/** A listed row with the two ages (now() minus a stamp, so they move between reads) and the derived fields dropped. */
const stable = (row: Record<string, unknown>) => {
  const { renewed_age_ms: _r, age_ms: _a, liveness: _l, self: _s, ...rest } = row;
  return rest;
};

describe('engine parity: the host consumer list', () => {
  test('PGLite and Rust list none; Postgres lists the renewed consumer as the raw read did, in and out of a transaction', async () => {
    const seen: Record<string, unknown> = {};
    for (const arm of arms()) {
      await resetArm(arm);
      const { engine, backend } = arm;
      const before = await listHostConsumers(engine, HOST);
      const heartbeat = startConsumerHeartbeat(engine, HOST, { kind: 'serve', mode: 'full', everyMs: 3_600_000,
        report: () => ({ restart_required: false, root_barrier_age_ms: null }),
        paths: { host_json_path: '/parity/host.json', persistence_home: '/parity', minted_under: null } });
      await heartbeat.renew();
      try {
        const raw: string[] = [];
        const restoreRaw = wrapOwn(engine, 'executeRaw', a => {
          if (((new Error().stack ?? '').split('\n')[3] ?? '').includes('src/core/persistence/consumer-heartbeat.ts')) raw.push(String(a[0]));
        });
        // The member is asked for this host, with the signal, once outside and once inside the transaction (each engine's
        // transaction handle reaches the member through the engine object this wraps).
        const asked: unknown[] = [];
        const restoreAsked = wrapOwn(engine, 'listHostConsumerRows', a => asked.push([a[0] === HOST, (a[1] as { signal?: unknown } | undefined)?.signal instanceof AbortSignal]));
        const sent: unknown[] = [];
        const restoreSql = backend === 'postgres'
          ? wrapOwn(engine, 'runUnsafe', a => { if (a[1] === LIST_HOST_CONSUMERS_SQL) sent.push({ params: a[2] }); }) : () => {};
        let listed: Array<Record<string, unknown>>, inTx: Array<Record<string, unknown>>;
        try {
          listed = await listHostConsumers(engine, HOST, { signal: new AbortController().signal }) as never;
          inTx = await engine.transaction(tx => listHostConsumers(tx, HOST, { signal: new AbortController().signal })) as never;
        } finally {
          restoreSql();
          restoreAsked();
          restoreRaw();
        }
        const entry: Record<string, unknown> = { before, listed: listed.map(stable), inTx: inTx.map(stable), raw, sent, asked };
        if (backend === 'postgres') {
          // The raw read, as the caller sent it before the change, against the same rows (one transaction: one now()).
          const pair = await engine.transaction(async tx => ({
            master: await tx.executeRaw<Record<string, unknown>>(LIST_HOST_CONSUMERS_SQL, [HOST]),
            member: await tx.listHostConsumerRows(HOST, { signal: new AbortController().signal }),
          }));
          expect(pair.member).toEqual(pair.master as never);
          expect(pair.master).toHaveLength(1);
          expect(listed.map(stable)).toEqual(pair.master.map(stable));
          expect(listed.map(r => [r.liveness, r.self, typeof r.renewed_age_ms])).toEqual([['live', true, 'number']]);
        }
        seen[backend] = entry;
      } finally { await heartbeat.stop(); }
    }
    // PGLite returns before it asks (it keeps no heartbeat rows); Rust asks the member, which answers [].
    expect(seen.pglite).toEqual({ before: [], listed: [], inTx: [], raw: [], sent: [], asked: [] });
    if (rustArmRequested()) expect(seen.rust).toEqual({ before: [], listed: [], inTx: [], raw: [], sent: [], asked: [[true, true], [true, true]] });
    if ('postgres' in seen) {
      const pg = seen.postgres as { before: unknown; listed: Array<Record<string, unknown>>; inTx: unknown; raw: unknown; sent: unknown; asked: unknown };
      expect(pg.before).toEqual([]);
      expect(pg.listed.map(r => [r.host_id, r.kind, r.mode])).toEqual([[HOST, 'serve', 'full']]);
      expect(pg.inTx).toEqual(pg.listed);
      expect(pg.raw).toEqual([]);
      expect(pg.sent).toEqual([{ params: [HOST] }, { params: [HOST] }]);
      expect(pg.asked).toEqual([[true, true], [true, true]]);
    }
    expect(Object.keys(seen).sort()).toEqual(['pglite', ...('postgres' in seen ? ['postgres'] : []), ...(rustArmRequested() ? ['rust'] : [])].sort());
  }, 120_000);
});
