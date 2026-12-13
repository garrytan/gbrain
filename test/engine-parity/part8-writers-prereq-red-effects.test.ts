/**
 * Engine parity: the served effect writers keep a JSON object that holds serde_json's reserved RawValue name as a key.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  1. Contract: the effect settle writers (retryBusyEffectRow, requeueEffectRow, parkEffectRow), setPurgeEffectData,
 *     insertRemirrorEffects and stampEffectClaim store the JSON they are given as PGLite and Postgres store it: the
 *     call succeeds, the stored data equals the input (retryBusy: the old data with the patch merged over it), and a
 *     reopen reads the same.
 *  2. Regression: a Rust decoder that reads the incoming JSON through serde_json's generic Value visitor, which treats
 *     an object whose first key is `$serde_json::private::RawValue` as a raw JSON value (it re-parses the string, so
 *     `"0"` becomes the number 0 and replaces the whole stored object in retryBusyEffectRow's merge, or refuses
 *     `"not JSON"` and an object value with invalid_argument "invalid input syntax for type json").
 *  3. Why existing coverage misses it: effect-settle-direct and part7-exact21 settle plain objects; no case puts the
 *     reserved name in the data, so the generic decoder is never reached with it.
 *  4. Seam: none. Real engines, real request and effect rows; the stored data is read back through readMirrorGateRows.
 *
 * Red tests only: the fix waits for a ruling. Each case is meant to be red on the Rust arm and green on PGLite and
 * Postgres. A case's failure message lists every variant that diverged ("zero" is the silent rewrite, "notjson" and
 * "object" the refusals); the placements are the key first, beside a longer key, and nested one and two levels deep.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { attempt, HOST, judge, mirrorData, PLACEMENTS, type Probe, seedEffect, seedRequest, text, type Placement, VALUES, withReopenStore } from './part8-writers-prereq-fixtures.ts';
import { parityArms, type ParityBackend } from './harness.ts';

const { parityTest } = parityArms(testBackends());
const BASE = { busy_streak: 1 };
const DELAY = 3_600_000;

type Settle = (engine: BrainEngine, c: { effect: string; token: string }, dataJson: string) => Promise<void>;

/** Seed one claimed effect per value variant, settle it with the placement's data, then read every one before and after a reopen. */
async function settleProbes(engine: BrainEngine, backend: ParityBackend, p: Placement, settle: Settle): Promise<Probe[]> {
  const rows: Array<{ label: string; request: string; outcome: string; stored: string }> = [];
  let n = 0;
  for (const [label, value] of VALUES) {
    const seeded = await seedEffect(engine, backend, ++n, BASE);
    await engine.stampEffectClaim({ id: seeded.effect, token: seeded.token, ownerJson: '{}' });
    const outcome = await attempt(() => settle(engine, seeded, JSON.stringify(p.make(value))));
    rows.push({ label, request: seeded.request, outcome, stored: await mirrorData(engine, seeded.request) });
  }
  await engine.reconnect();
  const probes: Probe[] = [];
  for (const r of rows) probes.push({ label: r.label, outcome: r.outcome, stored: r.stored, reopened: await mirrorData(engine, r.request) });
  return probes;
}

function expectedFor(p: Placement, merge: boolean): (label: string) => unknown {
  return (label) => {
    const patch = p.make(VALUES.find(([l]) => l === label)![1]);
    return merge ? { ...BASE, ...patch } : patch;
  };
}

for (const p of PLACEMENTS) {
  parityTest(`retryBusyEffectRow keeps a reserved key (${p.name}) merged into the stored data, and after a reopen`, {
    methods: ['insertWriteRequestGroup', 'insertRemirrorEffects', 'selectClaimableEffect', 'stampEffectClaim', 'retryBusyEffectRow', 'readMirrorGateRows', 'reconnect', 'connect', 'disconnect'],
    timeout: 120000,
  }, async (_engine, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
    const probes = await settleProbes(engine, backend, p, (e, c, dataJson) => e.retryBusyEffectRow({ id: c.effect, token: c.token, dataJson, delayMs: DELAY }));
    expect(judge(probes, expectedFor(p, true))).toEqual([]);
    return probes;
  }));

  parityTest(`requeueEffectRow keeps a reserved key (${p.name}) as the stored data, and after a reopen`, {
    methods: ['insertWriteRequestGroup', 'insertRemirrorEffects', 'selectClaimableEffect', 'stampEffectClaim', 'requeueEffectRow', 'readMirrorGateRows', 'reconnect', 'connect', 'disconnect'],
    timeout: 120000,
  }, async (_engine, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
    const probes = await settleProbes(engine, backend, p, (e, c, dataJson) => e.requeueEffectRow({ id: c.effect, token: c.token, dataJson, reason: 'p8wb_requeue', delayMs: DELAY }));
    expect(judge(probes, expectedFor(p, false))).toEqual([]);
    return probes;
  }));

  parityTest(`parkEffectRow keeps a reserved key (${p.name}) as the stored data, and after a reopen`, {
    methods: ['insertWriteRequestGroup', 'insertRemirrorEffects', 'selectClaimableEffect', 'stampEffectClaim', 'parkEffectRow', 'readMirrorGateRows', 'reconnect', 'connect', 'disconnect'],
    timeout: 120000,
  }, async (_engine, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
    const probes = await settleProbes(engine, backend, p, (e, c, dataJson) => e.parkEffectRow({ id: c.effect, token: c.token, dataJson }));
    expect(judge(probes, expectedFor(p, false))).toEqual([]);
    return probes;
  }));

  parityTest(`setPurgeEffectData keeps a reserved key (${p.name}) as the stored data, and after a reopen`, {
    methods: ['insertWriteRequestGroup', 'insertRemirrorEffects', 'selectClaimableEffect', 'setPurgeEffectData', 'readMirrorGateRows', 'reconnect', 'connect', 'disconnect'],
    timeout: 120000,
  }, async (_engine, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
    const rows: Array<{ label: string; request: string; outcome: string; stored: string }> = [];
    let n = 0;
    for (const [label, value] of VALUES) {
      const seeded = await seedEffect(engine, backend, ++n, BASE);
      const outcome = await attempt(() => engine.setPurgeEffectData(seeded.effect, p.make(value)));
      rows.push({ label, request: seeded.request, outcome, stored: await mirrorData(engine, seeded.request) });
    }
    await engine.reconnect();
    const probes: Probe[] = [];
    for (const r of rows) probes.push({ label: r.label, outcome: r.outcome, stored: r.stored, reopened: await mirrorData(engine, r.request) });
    expect(judge(probes, expectedFor(p, false))).toEqual([]);
    return probes;
  }));
}

// Placement (b) on the READ side: the reserved key is last in JS order, so the Rust write sees a longer key first, but
// the stored jsonb puts the reserved name first, so the next Rust read of the effect row (claim, settle) sees it first.
parityTest('an effect whose stored data holds the reserved key first after the jsonb reorder is still claimed and settled by every writer', {
  methods: ['insertWriteRequestGroup', 'insertRemirrorEffects', 'selectClaimableEffect', 'stampEffectClaim', 'retryBusyEffectRow', 'requeueEffectRow', 'parkEffectRow', 'readMirrorGateRows', 'reconnect', 'connect', 'disconnect'],
  timeout: 120000,
}, async (_engine, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
  const writers: Array<[string, boolean, Settle]> = [
    ['retryBusy', true, (e, c, dataJson) => e.retryBusyEffectRow({ id: c.effect, token: c.token, dataJson, delayMs: DELAY })],
    ['requeue', false, (e, c, dataJson) => e.requeueEffectRow({ id: c.effect, token: c.token, dataJson, reason: 'p8wb_requeue', delayMs: DELAY })],
    ['park', false, (e, c, dataJson) => e.parkEffectRow({ id: c.effect, token: c.token, dataJson })],
  ];
  const beside = PLACEMENTS[1]!;
  const rows: Array<{ label: string; request: string; outcome: string; stored: string }> = [];
  const wanted = new Map<string, unknown>();
  let n = 0;
  for (const [writer, merge, settle] of writers) {
    for (const [label, value] of VALUES) {
      const seed = beside.make(value);
      const seeded = await seedEffect(engine, backend, ++n, seed);
      const name = `${writer}/${label}`;
      wanted.set(name, merge ? { ...seed, tail: 1 } : { tail: 1 });
      const outcome = await attempt(async () => {
        await engine.stampEffectClaim({ id: seeded.effect, token: seeded.token, ownerJson: '{}' });
        await settle(engine, seeded, JSON.stringify({ tail: 1 }));
      });
      rows.push({ label: name, request: seeded.request, outcome, stored: await mirrorData(engine, seeded.request) });
    }
  }
  await engine.reconnect();
  const probes: Probe[] = [];
  for (const r of rows) probes.push({ label: r.label, outcome: r.outcome, stored: r.stored, reopened: await mirrorData(engine, r.request) });
  expect(judge(probes, (label) => wanted.get(label))).toEqual([]);
  return probes;
}));

// Extra assertion A: insertRemirrorEffects stores the data itself, including the `parked` flag variant.
for (const p of PLACEMENTS) {
  parityTest(`insertRemirrorEffects stores the data object itself with a reserved key (${p.name}), plain and with parked set`, {
    methods: ['insertWriteRequestGroup', 'insertRemirrorEffects', 'readMirrorGateRows', 'reconnect', 'connect', 'disconnect'],
    timeout: 120000,
  }, async (_engine, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
    const rows: Array<{ label: string; request: string; stored: string; data: Record<string, unknown> }> = [];
    let n = 0;
    for (const [label, value] of VALUES) {
      for (const parked of [false, true]) {
        const data = parked ? { ...p.make(value), parked: true } : p.make(value);
        const request = await seedRequest(engine, backend, ++n);
        const outcome = await attempt(() => engine.insertRemirrorEffects(request, 'default', data));
        rows.push({ label: `${label}${parked ? '+parked' : ''}`, request, stored: outcome === 'ok' ? await mirrorData(engine, request) : outcome, data });
      }
    }
    await engine.reconnect();
    const probes: Probe[] = [];
    for (const r of rows) probes.push({ label: r.label, outcome: 'ok', stored: r.stored, reopened: await mirrorData(engine, r.request) });
    const wanted = new Map(rows.map((r) => [r.label, r.data]));
    expect(judge(probes, (label) => wanted.get(label))).toEqual([]);
    return probes;
  }));
}

// Extra assertion B: the claim owner is stored as given. The stamp returns it, and the claim read returns a dead
// owner's running row with it, before and after a reopen.
parityTest('stampEffectClaim keeps a reserved key in the claim owner: in its return and in the claim read, before and after a reopen', {
  methods: ['insertWriteRequestGroup', 'insertRemirrorEffects', 'selectClaimableEffect', 'stampEffectClaim', 'reconnect', 'connect', 'disconnect'],
  timeout: 120000,
}, async (_engine, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
  const wanted = new Map<string, unknown>();
  const rows: Array<{ label: string; outcome: string; returned: string; before: string; dead: string }> = [];
  let n = 0;
  for (const p of PLACEMENTS) {
    for (const scope of ['root', 'owner'] as const) {
      for (const [label, value] of VALUES) {
        const seeded = await seedEffect(engine, backend, ++n, BASE);
        const who = { pid: n, nonce: 'n', start: 's' };
        // The reserved shape sits in the claim_owner root (beside token and owner) or inside its `owner` object.
        const claimOwner = scope === 'root' ? { ...p.make(value), token: seeded.token, owner: who } : { token: seeded.token, owner: { ...p.make(value), ...who } };
        const name = `${p.name}/${scope}/${label}`;
        wanted.set(name, claimOwner);
        let returned = '';
        const outcome = await attempt(async () => { returned = text((await engine.stampEffectClaim<{ claim_owner?: unknown }>({ id: seeded.effect, token: seeded.token, ownerJson: JSON.stringify(claimOwner) }))?.claim_owner ?? null); });
        rows.push({ label: name, outcome, returned, before: await readClaimOwner(engine, seeded.effect, `${n}:n:s`), dead: `${n}:n:s` });
      }
    }
  }
  await engine.reconnect();
  const probes: Probe[] = [];
  for (const r of rows) {
    const effect = r.label;
    probes.push({ label: `${effect} (claim read)`, outcome: r.outcome, stored: r.before, reopened: await readClaimOwner(engine, null, r.dead) });
    probes.push({ label: `${effect} (stamp return)`, outcome: r.outcome, stored: r.returned, reopened: r.returned });
  }
  expect(judge(probes, (label) => wanted.get(label.replace(/ \(.*\)$/, '')))).toEqual([]);
  return probes;
}));

/** The claim_owner the claim read returns for the running row whose owner is `dead` (pid:nonce:start); '' when it returns none. */
async function readClaimOwner(engine: BrainEngine, effect: string | null, dead: string): Promise<string> {
  const row = await engine.selectClaimableEffect<{ id: string | number; claim_owner?: unknown }>(HOST, [dead]).then((r) => r, () => null);
  return row && (effect === null || String(row.id) === effect) ? text(row.claim_owner ?? null) : '';
}
