/**
 * Engine parity: a JSON object whose first key is serde_json's reserved RawValue name, handed to the Rust addon through
 * the members Part 8 writes requests, claims, redactions, cancellations, remirror effects and jobs with, is stored and
 * read back as written, after a store reopen, on every arm.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  1. Contract: the JSON a caller hands a journal or queue writer reads back unchanged (same keys, same values) from the
 *     matching read member, after the store is closed and opened again. PGLite and Postgres keep the object as jsonb.
 *  2. Regression: the addon decodes its inputs with `serde_json::from_value` (store_binding.rs `arg`/`required`) into
 *     structs whose `serde_json::Value` fields use serde_json's generic Value visitor, and the stored text members decode
 *     with `serde_json::from_str` (persistence.rs `jsonb_param`, jobs.rs admit_job). With feature raw_value on, that
 *     visitor treats an object whose FIRST key is `$serde_json::private::RawValue` as a raw JSON transport: it parses the
 *     string value as JSON (so "0" becomes the number 0 and an object nested under it is lost) or refuses the call.
 *  3. Why existing coverage misses it: the earlier cases pin a reserved key in redacted outcomes and in stored reads;
 *     none sends one through the addon's input conversion of these members and reads it after a reopen.
 *  4. Seam: none. Real engines. Members the Rust engine does not serve (stampWriteClaim, renewWriteClaim, readWriteRequestById)
 *     are called on the Rust arm through the open store's addon handle, as claim-lifecycle-direct does.
 *
 * Decoder per entry point (the label of each case names it):
 *  - addon-struct: napi `required`/`arg` (store_binding.rs) into a struct field typed `Value`.
 *  - json-text: JSON text decoded by `jsonb_param` (persistence.rs:398) or `serde_json::from_str` (jobs.rs admit_job).
 *
 * The cases pin `a` reserved key first in the object JavaScript sends, one first only after jsonb key ordering (a longer
 * key sorts after it), a refused string value, and one nested in an array.
 */
import { expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import type { AdmitJobSpec } from '../../src/core/engine-sql/jobs.ts';
import type { WriteCancellation, WriteRequestGroupInsert, WriteRequestInsert } from '../../src/core/engine-sql/persistence-journal.ts';
import { decideCoalesce } from '../../src/core/minions/idempotency-coalesce.ts';
import { APPLICATION_AUTHORITY } from '../../src/core/minions/submission-authority.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { parityArms, type ParityBackend, type ParityContext } from './harness.ts';

const { parityTest } = parityArms(testBackends());

const RESERVED = '$serde_json::private::RawValue';
const LONG_KEY = 'a-key-that-is-longer-than-the-reserved-name';
const request = 'a8000000-0000-4000-8000-000000000001';
const token = 'a8000000-0000-4000-8000-000000000002';

/** The objects every field is tried with. */
const VARIANTS: ReadonlyArray<{ label: string; value: Record<string, unknown> }> = [
  { label: 'reserved key first', value: { [RESERVED]: '0', a: 1 } },
  { label: 'reserved key first and refused as JSON', value: { [RESERVED]: 'not JSON' } },
  { label: 'reserved key first only after jsonb ordering', value: { [LONG_KEY]: 1, [RESERVED]: '0' } },
  { label: 'reserved key nested in an array', value: { outer: [{ [RESERVED]: '0', b: 2 }] } },
];

/** File-backed PGLite is essential: reconnect on an in-memory PGLite arm is a no-op. */
async function withReopenStore<T>(backend: ParityBackend, ctx: ParityContext, run: (engine: BrainEngine) => Promise<T>): Promise<T> {
  const opened = ctx.unconnectedEngine();
  const dir = backend === 'pglite' ? mkdtempSync(join('/var/tmp/', 'p8-addon-key-')) : null;
  const config = dir ? { ...opened.config, database_path: dir } : opened.config;
  try {
    await opened.engine.connect(config);
    // Postgres shares the already initialized arm schema; its per-case reset removes config rows.
    if (backend !== 'postgres') await opened.engine.initSchema();
    return await run(opened.engine);
  } finally {
    await opened.engine.disconnect();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

/** The addon handle of the open Rust store (the members the Rust engine does not serve are reached through it). */
const brainOf = (engine: BrainEngine, member: string) => (engine as unknown as RustEngine).openStore(member).brain;

/** The request group: one queued request, with the given intent and authority. */
async function groupFor(engine: BrainEngine, backend: ParityBackend, intent: unknown, authority: unknown): Promise<WriteRequestGroupInsert> {
  let incarnation: string;
  if (backend === 'rust') {
    const { brain } = (engine as unknown as RustEngine).openStore('insertWriteRequestGroup');
    incarnation = (await brain.readSourceState('default')).incarnation;
    await brain.lockPersistenceCounters(['fixture-addon-key']);
  } else {
    incarnation = (await engine.readSourceMembership('default'))!.incarnation;
    await engine.lockPersistenceCounters(['fixture-addon-key']);
  }
  return { principalKind: 'local_cli', principalId: request, operation: 'put', sourceId: 'default', sourceIncarnation: incarnation,
    worktreeId: null, topologyGeneration: null, authority, admitterVersion: 'fixture', admitterHostId: null, counterKeys: ['fixture-addon-key'],
    items: [{ requestId: request, pageId: null, slug: 'notes/addon-key', digest: 'fixture', intent, intentBytes: 10,
      terminalReservation: 10000, clientRequestId: null }] };
}

/** A queued request with plain intent and authority; its stored row. */
async function seedRequest(engine: BrainEngine, backend: ParityBackend) {
  const [row] = await engine.insertWriteRequestGroup(await groupFor(engine, backend, { kind: 'put' }, { attestedOp: 'fixture' }));
  return row;
}

/** The stored request as the journal's id read gives it (the Rust engine refuses this member; its addon handle serves it). */
const readById = (engine: BrainEngine, backend: ParityBackend, id: string) =>
  backend === 'rust' ? brainOf(engine, 'readWriteRequestById').readWriteRequestById(id) : engine.readWriteRequestById(id);

/** The request's row from the receipt list read, which every arm serves. */
async function listed(engine: BrainEngine) {
  const rows = await engine.listWriteRequestsByRequestIds([request]);
  return rows[0];
}

// Write request: insertWriteRequestGroup (the group's items carry the intent, the group the authority).
for (const { label, value } of VARIANTS) {
  for (const field of ['intent', 'authority'] as const) {
    parityTest(`addon-struct insertWriteRequestGroup ${field}, ${label}: reads back as written after a reopen`, {
      methods: ['insertWriteRequestGroup', 'listWriteRequestsByRequestIds', 'reconnect'], timeout: 60_000,
    }, async (_arm, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
      const plain = { attestedOp: 'fixture' };
      await engine.insertWriteRequestGroup(await groupFor(engine, backend, field === 'intent' ? value : { kind: 'put' }, field === 'authority' ? value : plain));
      await engine.reconnect();
      const row = await listed(engine);
      expect(row[field]).toEqual(value);
      return row[field];
    }));
  }
}

// Write request: insertWriteRequest, one row (the same input struct).
for (const { label, value } of VARIANTS) {
  for (const field of ['intent', 'authority'] as const) {
    parityTest(`addon-struct insertWriteRequest ${field}, ${label}: reads back as written after a reopen`, {
      methods: ['insertWriteRequest', 'listWriteRequestsByRequestIds', 'reconnect'], timeout: 60_000,
    }, async (_arm, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
      const group = await groupFor(engine, backend, field === 'intent' ? value : { kind: 'put' }, field === 'authority' ? value : { attestedOp: 'fixture' });
      const item = group.items[0]!;
      const row: WriteRequestInsert = { principalKind: group.principalKind, principalId: group.principalId, requestId: item.requestId,
        operation: group.operation, sourceId: group.sourceId, sourceIncarnation: group.sourceIncarnation, pageId: item.pageId, slug: item.slug,
        worktreeId: null, topologyGeneration: null, digest: item.digest, intent: item.intent, authority: group.authority, intentBytes: item.intentBytes,
        terminalReservation: item.terminalReservation, targetKind: 'page', protocolVersion: 1, admitterVersion: group.admitterVersion,
        admitterHostId: null, counterKeys: group.counterKeys, clientRequestId: null, state: 'queued', deferredRefreshId: null };
      await engine.insertWriteRequest(row);
      await engine.reconnect();
      const read = await listed(engine);
      expect(read[field]).toEqual(value);
      return read[field];
    }));
  }
}

// Cancel: cancelWriteRow (WriteCancellation flattens WriteCompletion, whose outcome and errorDetail are `Value` fields).
for (const { label, value } of VARIANTS) {
  for (const field of ['outcome', 'errorDetail'] as const) {
    parityTest(`addon-struct cancelWriteRow ${field}, ${label}: reads back as written after a reopen`, {
      methods: ['insertWriteRequestGroup', 'cancelWriteRow', 'listWriteRequestsByRequestIds', 'reconnect'], timeout: 60_000,
    }, async (_arm, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
      const row = await seedRequest(engine, backend);
      const cancel: WriteCancellation = { id: row.id, state: 'cancelled', expectState: 'queued', expectExecutionToken: null,
        outcome: field === 'outcome' ? value : null, errorCode: 'fixture_cancel', errorMessage: null, consumerVersion: 'fixture', consumerHostId: null,
        errorDetail: field === 'errorDetail' ? value : null, resultBytes: 0, counterKeys: ['fixture-addon-key'], intentBytes: 10, retainedBytes: 100,
        terminalReservation: 10000, probePurges: false };
      expect((await engine.cancelWriteRow(cancel))!.status).toBe('cancelled');
      await engine.reconnect();
      const read = await listed(engine);
      const stored = field === 'outcome' ? read.outcome : read.error_detail;
      expect(stored).toEqual(value);
      return stored;
    }));
  }
}

// Request redaction: redactWriteRequestRow (outcome and errorDetail travel as JSON text, decoded by jsonb_param).
for (const { label, value } of VARIANTS) {
  for (const field of ['outcome', 'errorDetail'] as const) {
    parityTest(`json-text redactWriteRequestRow ${field}, ${label}: reads back as written after a reopen`, {
      methods: ['insertWriteRequestGroup', 'redactWriteRequestRow', 'listWriteRequestsByRequestIds', 'reconnect'], timeout: 60_000,
    }, async (_arm, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
      const row = await seedRequest(engine, backend);
      await engine.redactWriteRequestRow({ id: row.id, terminalReservation: 100, outcome: field === 'outcome' ? value : null,
        errorDetail: field === 'errorDetail' ? value : null });
      await engine.reconnect();
      const read = await listed(engine);
      const stored = field === 'outcome' ? read.outcome : read.error_detail;
      expect(stored).toEqual(value);
      return stored;
    }));
  }
}

// Claim stamp: stampWriteClaim and renewWriteClaim (phaseJson, JSON text decoded by jsonb_param), read by the id read.
for (const { label, value } of VARIANTS) {
  parityTest(`json-text stampWriteClaim phaseJson, ${label}: the claim phase reads back as written after a reopen`, {
    methods: ['insertWriteRequestGroup', 'reconnect'], timeout: 60_000,
  }, async (_arm, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
    const row = await seedRequest(engine, backend);
    const phaseJson = JSON.stringify(value);
    const claimed = backend === 'rust'
      ? await brainOf(engine, 'stampWriteClaim').stampWriteClaim({ id: row.id, token, leaseMs: 60_000, phaseJson })
      : await engine.stampWriteClaim(row.id, token, 60_000, phaseJson);
    expect(claimed).not.toBeNull();
    await engine.reconnect();
    const read = await readById(engine, backend, row.id);
    expect(read!.claim_phase).toEqual(value);
    return read!.claim_phase;
  }));
  parityTest(`json-text renewWriteClaim phaseJson, ${label}: the renewed claim phase reads back as written after a reopen`, {
    methods: ['insertWriteRequestGroup', 'reconnect'], timeout: 60_000,
  }, async (_arm, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
    const row = await seedRequest(engine, backend);
    if (backend === 'rust') await brainOf(engine, 'stampWriteClaim').stampWriteClaim({ id: row.id, token, leaseMs: 60_000, phaseJson: '{}' });
    else await engine.stampWriteClaim(row.id, token, 60_000, '{}');
    const phaseJson = JSON.stringify(value);
    const renewed = backend === 'rust'
      ? await brainOf(engine, 'renewWriteClaim').renewWriteClaim({ id: row.id, token, leaseMs: 60_000, phaseJson })
      : await engine.renewWriteClaim({ id: row.id, token, leaseMs: 60_000, phaseJson });
    expect(renewed).toBe(true);
    await engine.reconnect();
    const read = await readById(engine, backend, row.id);
    expect(read!.claim_phase).toEqual(value);
    return read!.claim_phase;
  }));
  parityTest(`json-text stampLaneHeadClaim phaseJson, ${label}: the claim phase reads back as written after a reopen`, {
    methods: ['insertWriteRequestGroup', 'stampLaneHeadClaim', 'reconnect'], timeout: 60_000,
  }, async (_arm, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
    if (backend === 'rust') Object.defineProperty(engine, 'capabilities', { value: new Set([...engine.capabilities, 'managed_persistence']), configurable: true });
    const row = await seedRequest(engine, backend);
    const claimed = await engine.stampLaneHeadClaim({ id: row.id, token, leaseMs: 60_000, phaseJson: JSON.stringify(value) });
    expect(claimed).not.toBeNull();
    await engine.reconnect();
    const read = await readById(engine, backend, row.id);
    expect(read!.claim_phase).toEqual(value);
    return read!.claim_phase;
  }));
}

/** A request with one queued remirror effect; the effect's id. */
async function seedEffect(engine: BrainEngine, backend: ParityBackend, data: Record<string, unknown>): Promise<{ requestId: string; effectId: string }> {
  const row = await seedRequest(engine, backend);
  await engine.insertRemirrorEffects(row.id, 'default', data);
  return { requestId: row.id, effectId: '' };
}

// Effect claim stamp: stampEffectClaim (ownerJson, JSON text decoded by jsonb_param), read by the effect states after a reopen.
for (const { label, value } of VARIANTS) {
  parityTest(`json-text stampEffectClaim ownerJson, ${label}: the claim owner reads back as written`, {
    methods: ['insertWriteRequestGroup', 'insertRemirrorEffects', 'stampEffectClaim', 'reconnect'], timeout: 60_000,
  }, async (_arm, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
    const { requestId } = await seedEffect(engine, backend, {});
    const effect = backend === 'rust'
      ? await brainOf(engine, 'stampEffectClaim').selectClaimableEffect(request, [])
      : (await engine.executeRaw<{ id: string }>('SELECT id::text AS id FROM persistence_effects WHERE request_id=$1::uuid ORDER BY id LIMIT 1', [requestId]))[0];
    const claimed = await engine.stampEffectClaim({ id: effect.id, token, ownerJson: JSON.stringify(value) });
    expect(claimed?.claim_owner).toEqual(value);
    await engine.reconnect();
    // The stored effect still decodes after the reopen, and on SQL the stored column is the written object.
    const states = backend === 'rust' ? await brainOf(engine, 'readRequestEffects').readRequestEffects(requestId, null) : await engine.readRequestEffects(requestId);
    expect(states.some((r: { state: string }) => r.state === 'running')).toBe(true);
    if (backend !== 'rust') {
      const [stored] = await engine.executeRaw<{ claim_owner: unknown }>('SELECT claim_owner FROM persistence_effects WHERE id=$1', [effect.id]);
      expect(stored!.claim_owner).toEqual(value);
    }
    return claimed?.claim_owner;
  }));
}

// Remirror: insertRemirrorEffects ({ requestId, sourceId, data }; data is a `Value` field), read by readRemirrorEffects.
for (const { label, value } of VARIANTS) {
  parityTest(`addon-struct insertRemirrorEffects data (the whole object, beside a parked flag), ${label}: reads back as written after a reopen`, {
    methods: ['insertWriteRequestGroup', 'insertRemirrorEffects', 'readRemirrorEffects', 'reconnect'], timeout: 60_000,
  }, async (_arm, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
    const { requestId } = await seedEffect(engine, backend, { ...value, parked: true });
    await engine.reconnect();
    const states = await engine.readRemirrorEffects(requestId);
    expect(states.map((s) => s.kind)).toEqual(['git', 'withdrawal-mirror']);
    expect(states.map((s) => s.parked)).toEqual([true, true]);
    return states.map((s) => ({ kind: s.kind, parked: s.parked, skipped: s.skipped }));
  }));
  parityTest(`addon-struct insertRemirrorEffects data.skipped, ${label}: reads back as written after a reopen`, {
    methods: ['insertWriteRequestGroup', 'insertRemirrorEffects', 'readRemirrorEffects', 'reconnect'], timeout: 60_000,
  }, async (_arm, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
    const { requestId } = await seedEffect(engine, backend, { skipped: [value] });
    await engine.reconnect();
    const states = await engine.readRemirrorEffects(requestId);
    expect(states.map((s) => s.skipped)).toEqual([[value], [value]]);
    return states.map((s) => ({ kind: s.kind, skipped: s.skipped }));
  }));
}

// Job admission: admitJob (the insert's data, quiet_hours and submission_authority are `Value` fields; spend_authorization is JSON text).
/** One submission with defaults, as the queue makes it; the job id. */
async function admit(engine: BrainEngine, over: Partial<AdmitJobSpec['insert']>): Promise<number> {
  const spec: AdmitJobSpec = {
    insert: {
      name: 'addon-key', queue: 'default', status: 'waiting', priority: 0, data: {}, max_attempts: 3, backoff_type: 'exponential', backoff_delay: 1000,
      backoff_jitter: 0.2, delay_until: null, parent_job_id: null, on_child_fail: 'fail_parent', max_children: null, timeout_ms: null,
      lock_duration_ms: null, remove_on_complete: false, remove_on_fail: false, idempotency_key: null, quiet_hours: null, stagger_key: null,
      private_queue_owner_job_id: null, private_queue_owner_token: null, private_queue_lease_until: null,
      submission_authority: APPLICATION_AUTHORITY, spend_authorization: null, max_stalled: null, ...over,
    },
    paramCoalesce: null, quotaMaxWaiting: null, backpressure: null, maxSpawnDepth: 5,
  };
  const out = await engine.admitJob(spec, { decide: (tx, row) => decideCoalesce(tx, row, APPLICATION_AUTHORITY) });
  return Number(out.row.id);
}

/** The stored job row (the Rust engine has no typed job read; the addon handle serves it). */
async function readJob(engine: BrainEngine, backend: ParityBackend, id: number): Promise<Record<string, unknown>> {
  if (backend === 'rust') return brainOf(engine, 'admitJob').getJob(id);
  return (await engine.executeRaw<Record<string, unknown>>('SELECT * FROM minion_jobs WHERE id = $1', [id]))[0]!;
}

for (const { label, value } of VARIANTS) {
  const fields: Array<{ field: string; decoder: string; over: (v: Record<string, unknown>) => Partial<AdmitJobSpec['insert']> }> = [
    { field: 'data', decoder: 'addon-struct', over: (v) => ({ data: v }) },
    { field: 'quiet_hours', decoder: 'addon-struct', over: (v) => ({ quiet_hours: v }) },
    { field: 'submission_authority', decoder: 'addon-struct', over: (v) => ({ submission_authority: v }) },
    { field: 'spend_authorization', decoder: 'json-text', over: (v) => ({ spend_authorization: JSON.stringify(v) }) },
  ];
  for (const { field, decoder, over } of fields) {
    parityTest(`${decoder} admitJob ${field}, ${label}: reads back as written after a reopen`, {
      methods: ['admitJob', 'reconnect'], timeout: 60_000,
    }, async (_arm, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
      const id = await admit(engine, over(value));
      await engine.reconnect();
      const job = await readJob(engine, backend, id);
      expect(job[field]).toEqual(value);
      return job[field];
    }));
  }
}
