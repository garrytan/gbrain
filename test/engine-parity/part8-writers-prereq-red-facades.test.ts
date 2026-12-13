/**
 * Engine parity: the named store facades and `putPage` keep what they are given when it holds serde_json's reserved RawValue name or JS-trimmable whitespace.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  1. Contract: the checkpoint writers of groupPublishStore and runSyncStatement (with the managed connector's state and
 *     hold retry writers), claimFollowers, recordRecoveries and completeGroup of groupPublishStore, rearmEffect and
 *     recordSkippedTarget of persistenceUpkeepStore, requeueParkedEffect of gitDurabilityStore and a second putPage over an
 *     existing page store the JSON or text they are given as PGLite and Postgres store it, and a compare-and-delete
 *     (deleteImportCheckpoints, tail_clear, checkpoint_delete_if_first, clearRecoveries) removes a row only when the stored
 *     value equals the given one; a reopen reads the same. Every setup step runs on a member the Rust store serves, so a
 *     case reaches the writer it tests instead of stopping on a typed refusal before it.
 *  2. Regression: a Rust decoder that reads the incoming JSON through serde_json's generic Value visitor treats an object
 *     whose first key is `$serde_json::private::RawValue` as a raw JSON value: `"0"` is re-parsed to the number 0 (a silent
 *     rewrite, and a compare-and-delete then matches a row it must keep), `"not JSON"` and an object value are refused.
 *  3. Why existing coverage misses it: group-publish-direct, managed-sync-statements-direct, persistence-upkeep-direct and
 *     git-durability-store-direct run plain documents; none puts the reserved name in a document.
 *  4. Seam: none. Real engines and rows; the managed-persistence capability is lifted on the disposable Rust instance
 *     only, as those direct tests do.
 *
 * Red tests only: the fix waits for a ruling. Each case is meant to be red on the Rust arm and green on PGLite and
 * Postgres. A case's failure message lists every variant that diverged ("zero" is the silent rewrite, "notjson" and
 * "object" the refusals). Cases that are green on the Rust base are guards and say so in the report, not here.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { WriteRequest } from '../../src/core/persistence/model.ts';
import { attempt, judge, LONG, mirrorData, PLACEMENTS, type Placement, type Probe, requestUuid, same, seedEffect, seedRequest, seedWorktree, text, VALUES, withReopenStore, worktreeUuid } from './part8-writers-prereq-fixtures.ts';
import { parityArms, type ParityBackend } from './harness.ts';

const { parityTest } = parityArms(testBackends());
const OP = 'p8wb-facade';

/** The managed-persistence capability on the disposable Rust instance, as the direct facade tests lift it. */
function lift(engine: BrainEngine, backend: ParityBackend): void {
  if (backend !== 'rust') return;
  const rust = engine as unknown as RustEngine;
  Object.defineProperty(rust, 'capabilities', { value: new Set([...rust.capabilities, 'managed_persistence']), configurable: true });
}

async function stored(read: () => Promise<unknown>): Promise<string> {
  let out = '';
  const outcome = await attempt(async () => { out = text(await read()); });
  return outcome === 'ok' ? out : outcome;
}

/** What `completed_keys` holds for one row, as JSON text ('' for no row). */
async function readKeys(engine: BrainEngine, op: string, fp: string): Promise<string> {
  return stored(async () => { const [row] = await engine.runSyncStatement<{ completed_keys: unknown }>('checkpoint_keys', [op, fp]); return row ? row.completed_keys : ''; });
}

// ---- groupPublishStore: insertImportCheckpoints and deleteImportCheckpoints (docs are JSON text of `[record]`) ----

for (const p of PLACEMENTS) {
  parityTest(`insertImportCheckpoints keeps a reserved key (${p.name}) in the stored record, and after a reopen`, {
    methods: ['groupPublishStore', 'reconnect', 'connect', 'disconnect'],
    timeout: 120000,
  }, async (_engine, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
    lift(engine, backend);
    const read = async (fp: string): Promise<string> => stored(async () => {
      const [row] = await (await engine.groupPublishStore()).readImportCheckpoints(OP, [fp]);
      return row ? row.completed_keys : '';
    });
    const rows: Array<{ label: string; outcome: string; stored: string }> = [];
    for (const [label, value] of VALUES) {
      const outcome = await attempt(async () => (await engine.groupPublishStore()).insertImportCheckpoints(OP, [label], [JSON.stringify([p.make(value)])]));
      rows.push({ label, outcome, stored: await read(label) });
    }
    await engine.reconnect();
    const probes: Probe[] = [];
    for (const r of rows) probes.push({ ...r, reopened: await read(r.label) });
    expect(judge(probes, (label) => [p.make(VALUES.find(([l]) => l === label)![1])])).toEqual([]);
    return probes;
  }));

  // Delete only when equal: a row holding `[0]` must survive a delete asked with the reserved document, which is not `[0]`;
  // a row holding the reserved document must go when asked with that same document.
  parityTest(`deleteImportCheckpoints keeps a row the reserved-key document (${p.name}) does not equal and removes the row it does`, {
    methods: ['groupPublishStore', 'reconnect', 'connect', 'disconnect'],
    timeout: 120000,
  }, async (_engine, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
    lift(engine, backend);
    const store = () => engine.groupPublishStore();
    const present = async (fp: string): Promise<string> => stored(async () => (await (await store()).readImportCheckpoints(OP, [fp])).length);
    const probes: Array<Probe & { fp: string }> = [];
    for (const [label, value] of VALUES) {
      const doc = JSON.stringify([p.make(value)]);
      await (await store()).insertImportCheckpoints(OP, [`${label}-other`], ['[0]']);
      const kept = await attempt(async () => (await store()).deleteImportCheckpoints(OP, [`${label}-other`], [doc]));
      probes.push({ label: `${label} (mismatch kept)`, fp: `${label}-other`, outcome: kept, stored: await present(`${label}-other`), reopened: '' });
      const seeded = await attempt(async () => (await store()).insertImportCheckpoints(OP, [`${label}-same`], [doc]));
      const removed = await attempt(async () => (await store()).deleteImportCheckpoints(OP, [`${label}-same`], [doc]));
      probes.push({ label: `${label} (equal removed)`, fp: `${label}-same`, outcome: seeded === 'ok' ? removed : seeded, stored: await present(`${label}-same`), reopened: '' });
    }
    await engine.reconnect();
    for (const pr of probes) pr.reopened = await present(pr.fp);
    // The row counts as text: "1" kept, "0" removed.
    const problems: string[] = [];
    for (const pr of probes) {
      const want = pr.label.endsWith('(mismatch kept)') ? '1' : '0';
      if (pr.outcome !== 'ok') problems.push(`${pr.label}: call ${pr.outcome}`);
      if (pr.stored !== want) problems.push(`${pr.label}: rows ${pr.stored}, expected ${want}`);
      if (pr.reopened !== want) problems.push(`${pr.label}: after reopen rows ${pr.reopened}, expected ${want}`);
    }
    expect(problems).toEqual([]);
    return probes;
  }));
}

// ---- groupPublishStore: claimFollowers (the owner is a JSON value), recordRecoveries (the record is a JSON object),
// completeGroup (the outcome is JSON text) and clearRecoveries (a compare-and-clear) on a request claimFollowers claimed ----

const GROUP = 'p8wb';
/** Each request sits alone in its own worktree, so `claimFollowers` from sequence 0 claims exactly that request. */
interface Running { id: string; requestId: string; token: string; key: string; worktreeId: string }

/** One queued request in a fresh worktree, claimed through `claimFollowers` with `owner`; what the claim returned. */
async function claimOne(engine: BrainEngine, backend: ParityBackend, n: number, extraKeys: readonly string[], owner: unknown): Promise<Running> {
  const worktreeId = worktreeUuid(n);
  await seedWorktree(engine, backend, worktreeId);
  const id = await seedRequest(engine, backend, n, extraKeys, { worktreeId, group: GROUP });
  const claimed = await (await engine.groupPublishStore()).claimFollowers({ worktree_id: worktreeId, sequence: 0 }, `sync:${GROUP}`, 1, 60_000, owner);
  const row = claimed.find((r) => r.id === id);
  if (!row?.execution_token) throw new Error(`fixture: claimFollowers did not claim request ${id}: ${JSON.stringify(claimed.map((r) => r.id))}`);
  return { id, requestId: requestUuid(n), token: row.execution_token, key: `p8wb-effect-${n}`, worktreeId };
}

/** A field of the request row, read through the served `readWriteRequest` by its client request id (the fixture's principal id is that id too). */
async function requestField(engine: BrainEngine, requestId: string, pick: (r: WriteRequest) => unknown): Promise<string> {
  return stored(async () => { const r = await engine.readWriteRequest('local_cli', requestId, requestId); return r ? pick(r) ?? '' : ''; });
}

/**
 * One claimed (running) request per value variant; `write` runs on it; `pick` reads back what the request row stored.
 * Every request is claimed before the first write, so a record one write leaves behind cannot stop the next variant's setup.
 */
async function requestProbes(engine: BrainEngine, backend: ParityBackend, p: Placement, extraKeys: readonly string[], pick: (r: WriteRequest) => unknown,
  write: (r: Running, patch: Record<string, unknown>) => Promise<unknown>): Promise<Probe[]> {
  const running: Running[] = [];
  for (let n = 1; n <= VALUES.length; n++) running.push(await claimOne(engine, backend, 100 + n, extraKeys, {}));
  const rows: Array<{ label: string; id: string; outcome: string; stored: string }> = [];
  for (const [i, [label, value]] of VALUES.entries()) {
    const r = running[i]!;
    rows.push({ label, id: r.requestId, outcome: await attempt(() => write(r, p.make(value))), stored: '' });
  }
  for (const r of rows) r.stored = await requestField(engine, r.id, pick);
  await engine.reconnect();
  const probes: Probe[] = [];
  for (const r of rows) probes.push({ label: r.label, outcome: r.outcome, stored: r.stored, reopened: await requestField(engine, r.id, pick) });
  return probes;
}

const claimOwner = (r: WriteRequest) => (r.claim_phase as { owner?: unknown } | null)?.owner;
/**
 * Per placement, the record `p.make('0')` becomes when a decoder reads its reserved-key object as a raw value: the object
 * holding the reserved key is replaced by the number 0. beside-longer-key has no such object (its first key is not the
 * reserved name), so it gets the record without the reserved key. None of them holds the reserved key, so each can be seeded
 * on every engine, and none equals `p.make(value)` for any variant.
 */
const MISMATCH: Readonly<Record<string, unknown>> = { first: 0, 'beside-longer-key': { [LONG]: 1 }, nested: { outer: 0 }, 'nested-deep': { outer: { deeper: 0 } } };

for (const p of PLACEMENTS) {
  parityTest(`claimFollowers keeps a reserved key (${p.name}) in the stored claim owner, and after a reopen`, {
    methods: ['groupPublishStore', 'insertWriteRequestGroup', 'readWriteRequest', 'reconnect', 'connect', 'disconnect'],
    timeout: 120000,
  }, async (_engine, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
    lift(engine, backend);
    // Every request is queued in its own worktree before the first claim.
    for (let n = 1; n <= VALUES.length; n++) {
      await seedWorktree(engine, backend, worktreeUuid(150 + n));
      await seedRequest(engine, backend, 150 + n, [], { worktreeId: worktreeUuid(150 + n), group: GROUP });
    }
    const rows: Array<{ label: string; id: string; outcome: string; stored: string }> = [];
    for (const [i, [label, value]] of VALUES.entries()) {
      const outcome = await attempt(async () => {
        const claimed = await (await engine.groupPublishStore()).claimFollowers({ worktree_id: worktreeUuid(151 + i), sequence: 0 }, `sync:${GROUP}`, 1, 60_000, p.make(value));
        if (claimed.length !== 1) throw new Error(`claimFollowers claimed ${claimed.length} of 1 request`);
      });
      rows.push({ label, id: requestUuid(151 + i), outcome, stored: '' });
    }
    for (const r of rows) r.stored = await requestField(engine, r.id, claimOwner);
    await engine.reconnect();
    const probes: Probe[] = [];
    for (const r of rows) probes.push({ label: r.label, outcome: r.outcome, stored: r.stored, reopened: await requestField(engine, r.id, claimOwner) });
    expect(judge(probes, (label) => patchOf(p, label))).toEqual([]);
    return probes;
  }));

  parityTest(`recordRecoveries keeps a reserved key (${p.name}) in the stored recovery record, and after a reopen`, {
    methods: ['groupPublishStore', 'insertWriteRequestGroup', 'readWriteRequest', 'reconnect', 'connect', 'disconnect'],
    timeout: 120000,
  }, async (_engine, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
    lift(engine, backend);
    const probes = await requestProbes(engine, backend, p, [], (r) => r.recovery, async (r, patch) => {
      const done = await (await engine.groupPublishStore()).recordRecoveries([{ id: r.id, token: r.token, record: patch, bytes: 7 }], 7, [r.key]);
      if (done.length !== 1) throw new Error(`recordRecoveries recorded ${done.length} of 1 member`);
    });
    expect(judge(probes, (label) => patchOf(p, label))).toEqual([]);
    return probes;
  }));

  parityTest(`completeGroup keeps a reserved key (${p.name}) in the stored outcome, and after a reopen`, {
    methods: ['groupPublishStore', 'insertWriteRequestGroup', 'readWriteRequest', 'reconnect', 'connect', 'disconnect'],
    timeout: 120000,
  }, async (_engine, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
    lift(engine, backend);
    const probes = await requestProbes(engine, backend, p, ['brain'], (r) => r.outcome, async (r, patch) => {
      const done = await (await engine.groupPublishStore()).completeGroup([{ id: r.id, token: r.token, outcome: JSON.stringify(patch), need: 0, principalKey: r.key, retained: 0 }], ['brain', r.key], 'p8wb', null);
      if (done.length !== 1) throw new Error(`completeGroup completed ${done.length} of 1 member`);
    });
    expect(judge(probes, (label) => patchOf(p, label))).toEqual([]);
    return probes;
  }));

  // Clear only when equal. A finished request whose recovery holds the record the reserved-key value turns into if it is
  // read as a raw value (no reserved key left, see MISMATCH) must keep it when the clear is asked with the reserved-key value,
  // which is not that record; one whose recovery holds the value itself must clear.
  parityTest(`clearRecoveries keeps a recovery the reserved-key record (${p.name}) does not equal and clears the one it does, and after a reopen`, {
    methods: ['groupPublishStore', 'insertWriteRequestGroup', 'readWriteRequest', 'reconnect', 'connect', 'disconnect'],
    timeout: 120000,
  }, async (_engine, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
    lift(engine, backend);
    const store = () => engine.groupPublishStore();
    const recovery = (id: string) => requestField(engine, id, (r) => r.recovery === null ? 'null' : 'kept');
    const plan = VALUES.flatMap(([label, value]) => [
      { label: `${label} (mismatch kept)`, value, seed: MISMATCH[p.name]!, want: 'kept' },
      { label: `${label} (equal cleared)`, value, seed: p.make(value) as unknown, want: 'null' },
    ]);
    // Every request is claimed before the first write, so a record one write leaves behind cannot stop the next setup.
    const running: Running[] = [];
    for (let n = 1; n <= plan.length; n++) running.push(await claimOne(engine, backend, 200 + n, ['brain'], {}));
    const probes: Array<Probe & { id: string; want: string }> = [];
    for (const [i, { label, value, seed, want }] of plan.entries()) {
      {
        const r = running[i]!;
        const seeded = await attempt(async () => {
          const recorded = await (await store()).recordRecoveries([{ id: r.id, token: r.token, record: seed, bytes: 7 }], 7, [r.key]);
          if (recorded.length !== 1) throw new Error(`recordRecoveries recorded ${recorded.length} of 1 member`);
          const done = await (await store()).completeGroup([{ id: r.id, token: r.token, outcome: '{}', need: 0, principalKey: r.key, retained: 0 }], ['brain', r.key], 'p8wb', null);
          if (done.length !== 1) throw new Error(`completeGroup completed ${done.length} of 1 member`);
        });
        const cleared = seeded === 'ok' ? await attempt(() => store().then((s) => s.clearRecoveries([{ id: r.id, record: p.make(value) }], [r.key], r.worktreeId))) : `seed ${seeded}`;
        probes.push({ label, id: r.requestId, want, outcome: cleared, stored: '', reopened: '' });
      }
    }
    for (const pr of probes) pr.stored = await recovery(pr.id);
    await engine.reconnect();
    for (const pr of probes) pr.reopened = await recovery(pr.id);
    const problems: string[] = [];
    for (const pr of probes) {
      if (pr.outcome !== 'ok') problems.push(`${pr.label}: call ${pr.outcome}`);
      if (pr.stored !== pr.want) problems.push(`${pr.label}: recovery ${pr.stored}, expected ${pr.want}`);
      if (pr.reopened !== pr.want) problems.push(`${pr.label}: after reopen recovery ${pr.reopened}, expected ${pr.want}`);
    }
    expect(problems).toEqual([]);
    return probes.map(({ id: _id, ...rest }) => rest);
  }));
}

// ---- persistenceUpkeepStore (rearmEffect, recordSkippedTarget) and gitDurabilityStore (requeueParkedEffect) ----

const BASE = { busy_streak: 1 };

interface Claimed { request: string; effect: string; token: string }
async function claimed(engine: BrainEngine, backend: ParityBackend, n: number): Promise<Claimed> {
  const seeded = await seedEffect(engine, backend, n, BASE);
  await engine.stampEffectClaim({ id: seeded.effect, token: seeded.token, ownerJson: '{}' });
  return seeded;
}

/**
 * One claimed effect per value variant, each run through `prepare` before the first write; then `write` runs on each, and
 * every mirror's data is read before and after a reopen. Seeding scans the claimable effects, so it all happens before any
 * write: a record one write leaves behind cannot stop the next variant's setup.
 */
async function effectProbes(engine: BrainEngine, backend: ParityBackend, p: Placement, prepare: (c: Claimed) => Promise<void>,
  write: (c: Claimed, patch: Record<string, unknown>) => Promise<unknown>): Promise<Probe[]> {
  const effects: Claimed[] = [];
  for (let n = 1; n <= VALUES.length; n++) {
    const c = await claimed(engine, backend, n);
    await prepare(c);
    effects.push(c);
  }
  const rows: Array<{ label: string; request: string; outcome: string; stored: string }> = [];
  for (const [i, [label, value]] of VALUES.entries()) {
    const c = effects[i]!;
    rows.push({ label, request: c.request, outcome: await attempt(() => write(c, p.make(value))), stored: '' });
  }
  for (const r of rows) r.stored = await mirrorData(engine, r.request);
  await engine.reconnect();
  const probes: Probe[] = [];
  for (const r of rows) probes.push({ label: r.label, outcome: r.outcome, stored: r.stored, reopened: await mirrorData(engine, r.request) });
  return probes;
}
const patchOf = (p: Placement, label: string): Record<string, unknown> => p.make(VALUES.find(([l]) => l === label)![1]);

for (const p of PLACEMENTS) {
  parityTest(`rearmEffect keeps a reserved key (${p.name}) as the queued effect's data, and after a reopen`, {
    methods: ['persistenceUpkeepStore', 'insertWriteRequestGroup', 'insertRemirrorEffects', 'selectClaimableEffect', 'stampEffectClaim', 'parkEffectRow', 'readMirrorGateRows', 'reconnect', 'connect', 'disconnect'],
    timeout: 120000,
  }, async (_engine, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
    lift(engine, backend);
    // rearmEffect takes an effect nobody holds: parking releases the claim.
    const probes = await effectProbes(engine, backend, p, async (c) => { await engine.parkEffectRow({ id: c.effect, token: c.token, dataJson: JSON.stringify(BASE) }); },
      async (c, patch) => (await engine.persistenceUpkeepStore()).rearmEffect(c.effect, JSON.stringify(patch)));
    expect(judge(probes, (label) => patchOf(p, label))).toEqual([]);
    return probes;
  }));

  parityTest(`recordSkippedTarget keeps a reserved key (${p.name}) in the appended skipped target, and after a reopen`, {
    methods: ['persistenceUpkeepStore', 'insertWriteRequestGroup', 'insertRemirrorEffects', 'selectClaimableEffect', 'stampEffectClaim', 'readMirrorGateRows', 'reconnect', 'connect', 'disconnect'],
    timeout: 120000,
  }, async (_engine, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
    lift(engine, backend);
    const probes = await effectProbes(engine, backend, p, async () => undefined,
      async (c, patch) => (await engine.persistenceUpkeepStore()).recordSkippedTarget(c.effect, c.token, JSON.stringify([patch]), 5));
    expect(judge(probes, (label) => ({ ...BASE, skipped: [patchOf(p, label)] }))).toEqual([]);
    return probes;
  }));

  parityTest(`requeueParkedEffect keeps a reserved key (${p.name}) as the requeued effect's data, and after a reopen`, {
    methods: ['gitDurabilityStore', 'insertWriteRequestGroup', 'insertRemirrorEffects', 'selectClaimableEffect', 'stampEffectClaim', 'parkEffectRow', 'readMirrorGateRows', 'reconnect', 'connect', 'disconnect'],
    timeout: 120000,
  }, async (_engine, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
    lift(engine, backend);
    // Parked: failed with targets_parked and no claim left, which is what requeueParkedEffect requeues.
    const probes = await effectProbes(engine, backend, p, async (c) => { await engine.parkEffectRow({ id: c.effect, token: c.token, dataJson: JSON.stringify(BASE) }); },
      async (c, patch) => {
        const row = await (await engine.gitDurabilityStore()).requeueParkedEffect(c.effect, patch, 'targets_parked');
        if (row?.state !== 'queued') throw new Error(`requeueParkedEffect requeued nothing: ${JSON.stringify(row)}`);
      });
    expect(judge(probes, (label) => patchOf(p, label))).toEqual([]);
    return probes;
  }));
}

// ---- runSyncStatement: the op_checkpoints writers ----

type SyncWrite = (engine: BrainEngine, fp: string, record: Record<string, unknown>) => Promise<unknown>;
interface SyncCase { name: string; op: string; wrap: 'first' | 'array'; write: SyncWrite; read?: (engine: BrainEngine, fp: string) => Promise<string>; want?: (record: Record<string, unknown>) => unknown; seedFirst?: boolean }

const put = (engine: BrainEngine, name: Parameters<BrainEngine['runSyncStatement']>[0], params: unknown[]) => engine.runSyncStatement(name, params);

const SYNC_CASES: readonly SyncCase[] = [
  { name: 'checkpoint_put_first', op: OP, wrap: 'first', write: (e, fp, r) => put(e, 'checkpoint_put_first', [OP, fp, JSON.stringify(r)]) },
  { name: 'pass_cost_insert', op: OP, wrap: 'first', write: (e, fp, r) => put(e, 'pass_cost_insert', [OP, fp, JSON.stringify(r)]) },
  { name: 'slice_put', op: OP, wrap: 'array', write: (e, fp, r) => put(e, 'slice_put', [OP, fp, JSON.stringify([r])]) },
  { name: 'cursor_insert', op: OP, wrap: 'array', write: (e, fp, r) => put(e, 'cursor_insert', [OP, fp, JSON.stringify([r])]) },
  { name: 'cursor_manifest_insert', op: OP, wrap: 'array', write: (e, fp, r) => put(e, 'cursor_manifest_insert', [OP, fp, JSON.stringify([r])]) },
  { name: 'legacy_markers_insert', op: OP, wrap: 'first', write: (e, fp, r) => put(e, 'legacy_markers_insert', [OP, JSON.stringify([{ fingerprint: fp, value: r }])]) },
  // Updates a row that exists: seeded with a plain record first.
  { name: 'ghost_report_write', op: OP, wrap: 'array', seedFirst: true, write: (e, fp, r) => put(e, 'ghost_report_write', [OP, fp, JSON.stringify([r])]) },
  { name: 'cursor_swap', op: OP, wrap: 'array', seedFirst: true, write: (e, fp, r) => put(e, 'cursor_swap', [OP, fp, JSON.stringify([{ seed: 1 }]), JSON.stringify([r])]) },
  { name: 'failure_record', op: 'managed-sync-failure', wrap: 'array', write: (e, fp, r) => put(e, 'failure_record', [fp, JSON.stringify([{ observation_id: 'o1', target: 't1', path: 'p', code: 'c', message: 'm' }].map(x => ({ ...r, ...x }))) ]),
    want: (r) => ({ observation_id: 'o1', target: 't1', path: 'p', code: 'c', message: 'm', ...r }) },
  // The connector state upsert with no lease given: it always writes.
  { name: 'connector_state_put', op: OP, wrap: 'array', write: (e, fp, r) => put(e, 'connector_state_put', [OP, fp, JSON.stringify([r]), null, null, null]) },
  // A new hold retry request stores the keys it is given inside its one entry; the read returns those keys.
  { name: 'hold_retry_request', op: OP, wrap: 'array', write: (e, fp, r) => put(e, 'hold_retry_request', [OP, fp, 'default', JSON.stringify([r])]),
    read: (e, fp) => stored(async () => { const [row] = await e.runSyncStatement<{ completed_keys: Array<{ keys?: unknown }> }>('checkpoint_keys', [OP, fp]); return row ? row.completed_keys[0]?.keys ?? '' : ''; }) },
];

for (const p of PLACEMENTS) {
  for (const c of SYNC_CASES) {
    parityTest(`runSyncStatement ${c.name} keeps a reserved key (${p.name}) in the stored record, and after a reopen`, {
      methods: ['runSyncStatement', 'reconnect', 'connect', 'disconnect'],
      timeout: 120000,
    }, async (_engine, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
      lift(engine, backend);
      const read = (fp: string) => c.read ? c.read(engine, fp) : readKeys(engine, c.op, fp);
      const rows: Array<{ label: string; outcome: string; stored: string }> = [];
      for (const [label, value] of VALUES) {
        if (c.seedFirst) await put(engine, 'slice_put', [c.op, label, JSON.stringify([{ seed: 1 }])]);
        const outcome = await attempt(() => c.write(engine, label, p.make(value)));
        rows.push({ label, outcome, stored: await read(label) });
      }
      await engine.reconnect();
      const probes: Probe[] = [];
      for (const r of rows) probes.push({ ...r, reopened: await read(r.label) });
      const want = c.want ?? ((r: Record<string, unknown>) => r);
      expect(judge(probes, (label) => [want(patchOf(p, label))])).toEqual([]);
      return probes;
    }));
  }

  // A compare-and-delete must not match when the stored row differs from the reserved-key value it is asked with.
  parityTest(`runSyncStatement tail_clear and checkpoint_delete_if_first compare against a reserved key (${p.name}) exactly, and after a reopen`, {
    methods: ['runSyncStatement', 'reconnect', 'connect', 'disconnect'],
    timeout: 120000,
  }, async (_engine, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
    lift(engine, backend);
    const problems: string[] = [];
    const log: string[] = [];
    for (const [label, value] of VALUES) {
      const record = p.make(value);
      // tail_clear: the whole completed_keys must equal; a stored `[0]` is not the reserved-key document.
      await put(engine, 'slice_put', [OP, `${label}-tail-other`, '[0]']);
      const clearOther = await attempt(() => put(engine, 'tail_clear', [OP, `${label}-tail-other`, JSON.stringify([record])]));
      await put(engine, 'checkpoint_put_first', [OP, `${label}-first-other`, '0']);
      const deleteOther = await attempt(async () => { await put(engine, 'checkpoint_delete_if_first', [OP, `${label}-first-other`, JSON.stringify(record)]); });
      // And the equal rows must go.
      const seedTail = await attempt(() => put(engine, 'slice_put', [OP, `${label}-tail-same`, JSON.stringify([record])]));
      const clearSame = seedTail === 'ok' ? await attempt(() => put(engine, 'tail_clear', [OP, `${label}-tail-same`, JSON.stringify([record])])) : seedTail;
      const seedFirst = await attempt(() => put(engine, 'checkpoint_put_first', [OP, `${label}-first-same`, JSON.stringify(record)]));
      const deleteSame = seedFirst === 'ok' ? await attempt(() => put(engine, 'checkpoint_delete_if_first', [OP, `${label}-first-same`, JSON.stringify(record)])) : seedFirst;
      const rows = async (when: string) => {
        const got = { tailOther: await readKeys(engine, OP, `${label}-tail-other`), firstOther: await readKeys(engine, OP, `${label}-first-other`),
          tailSame: await readKeys(engine, OP, `${label}-tail-same`), firstSame: await readKeys(engine, OP, `${label}-first-same`) };
        log.push(`${label} ${when}: ${JSON.stringify(got)}`);
        if (!same([0], got.tailOther)) problems.push(`${label} ${when}: tail_clear removed or changed a row it does not equal: ${got.tailOther}`);
        if (!same([0], got.firstOther)) problems.push(`${label} ${when}: checkpoint_delete_if_first removed or changed a row whose first element differs: ${got.firstOther}`);
        if (got.tailSame !== '') problems.push(`${label} ${when}: tail_clear kept the row it equals: ${got.tailSame}`);
        if (got.firstSame !== '') problems.push(`${label} ${when}: checkpoint_delete_if_first kept the row it equals: ${got.firstSame}`);
      };
      for (const [what, outcome] of [['tail_clear (other)', clearOther], ['checkpoint_delete_if_first (other)', deleteOther], ['tail_clear (same)', clearSame], ['checkpoint_delete_if_first (same)', deleteSame]] as const) {
        if (outcome !== 'ok') problems.push(`${label} ${what}: call ${outcome}`);
      }
      await rows('before reopen');
    }
    await engine.reconnect();
    for (const [label] of VALUES) {
      const got = { tailOther: await readKeys(engine, OP, `${label}-tail-other`), firstOther: await readKeys(engine, OP, `${label}-first-other`) };
      if (!same([0], got.tailOther)) problems.push(`${label} after reopen: tail_clear row is ${got.tailOther}, expected [0]`);
      if (!same([0], got.firstOther)) problems.push(`${label} after reopen: checkpoint_delete_if_first row is ${got.firstOther}, expected [0]`);
    }
    expect(problems).toEqual([]);
    return log;
  }));
}

// ---- putPage over an existing page keeps JS-trimmable whitespace around real text ----

const BODIES: ReadonlyArray<readonly [string, string]> = [['bom-and-space', ' text\uFEFF '], ['nbsp-and-ideographic', '\u00A0text\u3000'], ['newlines', '\n\ttext\n\n']];
parityTest('a second putPage over an existing page stores a body with JS-trimmable whitespace exactly, and after a reopen', {
  methods: ['putPage', 'getPage', 'reconnect', 'connect', 'disconnect'],
  timeout: 120000,
}, async (_engine, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
  const problems: string[] = [];
  const log: string[] = [];
  const body = async (slug: string) => (await engine.getPage(slug))?.compiled_truth ?? null;
  for (const [label, want] of BODIES) {
    const slug = `notes/p8wb-ws-${label}`;
    await engine.putPage(slug, { type: 'note', title: label, compiled_truth: 'first body', timeline: '' });
    await engine.putPage(slug, { type: 'note', title: label, compiled_truth: want, timeline: '' });
    const before = await body(slug);
    log.push(`${label}: ${JSON.stringify(before)}`);
    if (before !== want) problems.push(`${label}: stored ${JSON.stringify(before)}, expected ${JSON.stringify(want)}`);
  }
  await engine.reconnect();
  for (const [label, want] of BODIES) {
    const after = await body(`notes/p8wb-ws-${label}`);
    if (after !== want) problems.push(`${label}: after reopen ${JSON.stringify(after)}, expected ${JSON.stringify(want)}`);
  }
  expect(problems).toEqual([]);
  return log;
}));
