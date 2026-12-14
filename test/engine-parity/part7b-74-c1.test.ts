/**
 * Part 7b 7.4 group c1 parity: the generation ledger reads of `gbrain repair generations`, the oldest sync hold the fence
 * and slug-conflict verification reports, and the last maintenance job the fence hold fix reads. Each case seeds through
 * the public surface where one exists (held rows, op checkpoints, job admission) and through the store or `executeRaw`
 * where none does (live and superseded generations, a completed job); every case has a positive effect and a control.
 * A typed refusal is a failure on every arm, and every arm must reach every member.
 */
import { afterAll, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import type { AdmitJobSpec } from '../../src/core/engine-sql/jobs.ts';
import { decideCoalesce } from '../../src/core/minions/idempotency-coalesce.ts';
import { APPLICATION_AUTHORITY } from '../../src/core/minions/submission-authority.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { rejectionOf } from '../helpers/parity-rejections.ts';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = ['readGenerationItemsByIds', 'listUnmatchedGenerationRows', 'listRestorableGenerationRows', 'readHeldGenerationProposal', 'readLastFinishedJobAt', 'readOldestSyncHoldAt'] as const;

async function strict<T>(backend: string, members: readonly string[], body: () => Promise<T>): Promise<T> {
  try { const result = await body(); for (const member of members) reached.add(`${backend}:${member}`); return result; }
  catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`${members.join(',')}: typed refusal is a parity failure`);
    throw error;
  }
}
afterAll(() => { for (const backend of selected()) for (const member of MEMBERS) expect(reached.has(`${backend}:${member}`), `${backend}:${member} not reached`).toBe(true); });

const KIND = 'c1-kind';
const OTHER_KIND = 'c1-other-kind';
const store = (engine: BrainEngine) => (engine as RustEngine).openStore('listRestorableGenerationRows').brain;
const preimage = { content: 'before' };
const unmatched = [{ slug: 'notes/old', why: 'no_subject', missing: { claims: 1, quotes: 0, citations: 2 } }];

interface Seeded { prev: number; live: number; solo: number; other: number; otherPrev: number }

/** Owner `a`: generation 1 superseded by live generation 2 (with an unmatched predecessor); owner `b`: one live generation; the other kind repeats `a`. */
async function seedGenerations(engine: BrainEngine, backend: string): Promise<Seeded> {
  const keyOf = (kind: string, ownerKey: string) => ({ sourceId: 'default', kind, ownerKey });
  const pair = async (kind: string, ownerKey: string, completeness: unknown) => {
    if (backend === 'rust') {
      const brain = store(engine);
      const prev = Number(await brain.activateGenerationRows(keyOf(kind, ownerKey), null, { generation: 1, runId: 'run-a', operationId: `${kind}:1`, completeness: '{}', setHash: 's1' }, [{ item_key: 'notes/a', identity_hash: 'ida1', action: 'published' }]));
      const live = Number(await brain.activateGenerationRows(keyOf(kind, ownerKey), prev, { generation: 2, runId: 'run-a', operationId: `${kind}:2`, completeness: JSON.stringify(completeness), setHash: 's2', restoreOf: null },
        [{ item_key: 'notes/a', identity_hash: 'ida2', action: 'revived', preimage }, { item_key: 'notes/b', identity_hash: 'idb', action: 'published' }]));
      return { prev, live };
    }
    const [prev] = await engine.executeRaw<{ id: number | string }>(`INSERT INTO derived_generations(source_id,kind,owner_key,generation,state,run_id,operation_id,completeness,item_set_hash)
      VALUES ('default',$1,$2,1,'superseded','run-a',$3,'{}','s1') RETURNING id`, [kind, ownerKey, `${kind}:1`]);
    const [live] = await engine.executeRaw<{ id: number | string }>(`INSERT INTO derived_generations(source_id,kind,owner_key,generation,state,run_id,operation_id,completeness,item_set_hash)
      VALUES ('default',$1,$2,2,'live','run-a',$3,$4::text::jsonb,'s2') RETURNING id`, [kind, ownerKey, `${kind}:2`, JSON.stringify(completeness)]);
    await engine.executeRaw('UPDATE derived_generations SET superseded_by=$1 WHERE id=$2', [live!.id, prev!.id]);
    await engine.executeRaw(`INSERT INTO derived_generation_items(generation_id,item_key,identity_hash,action) VALUES ($1,'notes/a','ida1','published')`, [prev!.id]);
    await engine.executeRaw(`INSERT INTO derived_generation_items(generation_id,item_key,identity_hash,action,preimage) VALUES ($1,'notes/a','ida2','revived',$2::text::jsonb),($1,'notes/b','idb','published',NULL)`, [live!.id, JSON.stringify(preimage)]);
    return { prev: Number(prev!.id), live: Number(live!.id) };
  };
  const a = await pair(KIND, 'owner-a', { unmatched });
  const other = await pair(OTHER_KIND, 'owner-a', { unmatched });
  let solo: number;
  if (backend === 'rust') solo = Number(await store(engine).activateGenerationRows(keyOf(KIND, 'owner-b'), null, { generation: 1, operationId: 'solo', completeness: '{}', setHash: 'solo' }, []));
  else solo = Number((await engine.executeRaw<{ id: number | string }>(`INSERT INTO derived_generations(source_id,kind,owner_key,generation,state,operation_id,completeness,item_set_hash)
    VALUES ('default',$1,'owner-b',1,'live','solo','{}','solo') RETURNING id`, [KIND]))[0]!.id);
  return { prev: a.prev, live: a.live, solo, other: other.live, otherPrev: other.prev };
}

/** Rows with every generation id replaced by the case's label for it, so the arms compare by shape and not by serial. */
const labelled = (rows: readonly object[], labels: Record<string, string>) => rows.map(row => Object.fromEntries(Object.entries(row).map(([field, value]) =>
  [field, ['id', 'prev_id', 'generation_id'].includes(field) ? labels[String(value)] ?? `unlabelled:${String(value)}` : value])));
const byItem = (rows: readonly { generation_id: unknown; item_key: string }[]) => [...rows].sort((a, b) => String(a.generation_id).localeCompare(String(b.generation_id), 'en', { numeric: true }) || (a.item_key < b.item_key ? -1 : 1));

parityTest('the restore, unmatched and item reads of a generation repair return the live generation, its predecessor and their ledger items', {
  methods: ['listRestorableGenerationRows', 'listUnmatchedGenerationRows', 'readGenerationItemsByIds'],
}, async (engine, backend) => strict(backend, ['listRestorableGenerationRows', 'listUnmatchedGenerationRows', 'readGenerationItemsByIds'], async () => {
  const ids = await seedGenerations(engine, backend);
  const labels = { [ids.prev]: 'a1', [ids.live]: 'a2', [ids.solo]: 'b1', [ids.other]: 'o2', [ids.otherPrev]: 'o1' };
  const restorable = labelled(await engine.listRestorableGenerationRows(['default'], KIND, {}), labels);
  expect(restorable).toEqual([{ id: 'a2', source_id: 'default', owner_key: 'owner-a', generation: 2, prev_id: 'a1', prev_generation: 1 }]);
  const unmatchedRows = labelled(await engine.listUnmatchedGenerationRows(['default'], KIND, {}), labels);
  expect(unmatchedRows).toEqual([{ id: 'a2', source_id: 'default', owner_key: 'owner-a', activation_id: null, unmatched }]);
  const items = labelled(byItem(await engine.readGenerationItemsByIds([ids.live, ids.prev])), labels);
  expect(items).toEqual([
    { generation_id: 'a1', item_key: 'notes/a', identity_hash: 'ida1', action: 'published', preimage: null },
    { generation_id: 'a2', item_key: 'notes/a', identity_hash: 'ida2', action: 'revived', preimage },
    { generation_id: 'a2', item_key: 'notes/b', identity_hash: 'idb', action: 'published', preimage: null },
  ]);
  // Controls: the other kind and the unpaired owner stay out; an unknown generation reads no items.
  expect(labelled(await engine.listRestorableGenerationRows(['default'], OTHER_KIND, {}), labels).map(row => row.id)).toEqual(['o2']);
  expect(await engine.listRestorableGenerationRows(['default'], 'c1-no-such-kind', {})).toEqual([]);
  expect(await engine.listRestorableGenerationRows(['no-such-source'], KIND, {})).toEqual([]);
  expect(await engine.readGenerationItemsByIds([ids.solo])).toEqual([]);
  expect(await engine.readGenerationItemsByIds([])).toEqual([]);
  return { restorable, unmatchedRows, items };
}));

parityTest('the restore and unmatched reads apply the run, since, key and generation selectors', {
  methods: ['listRestorableGenerationRows', 'listUnmatchedGenerationRows'],
}, async (engine, backend) => strict(backend, ['listRestorableGenerationRows', 'listUnmatchedGenerationRows'], async () => {
  const ids = await seedGenerations(engine, backend);
  const count = async (filter: Parameters<BrainEngine['listRestorableGenerationRows']>[2]) =>
    [(await engine.listRestorableGenerationRows(['default'], KIND, filter)).length, (await engine.listUnmatchedGenerationRows(['default'], KIND, filter)).length];
  const out = {
    none: await count({}), run: await count({ runId: 'run-a' }), otherRun: await count({ runId: 'run-z' }),
    key: await count({ ownerKey: 'owner-a' }), otherKey: await count({ ownerKey: 'owner-b' }),
    live: await count({ id: ids.live }), superseded: await count({ id: ids.prev }),
    since: await count({ since: '2000-01-01T00:00:00Z' }), future: await count({ since: '2999-01-01T00:00:00+01:00' }),
    all: await count({ runId: 'run-a', ownerKey: 'owner-a', id: ids.live, since: '2000-01-01T00:00:00.5Z' }),
  };
  expect(out).toEqual({ none: [1, 1], run: [1, 1], otherRun: [0, 0], key: [1, 1], otherKey: [0, 0], live: [1, 1], superseded: [0, 0], since: [1, 1], future: [0, 0], all: [1, 1] });
  for (const since of ['yesterday', '2026-02-30T00:00:00Z', '2026-03-01']) {
    await expect(engine.listRestorableGenerationRows(['default'], KIND, { since })).rejects.toThrow('since must be an ISO 8601 instant');
    await expect(engine.listUnmatchedGenerationRows(['default'], KIND, { since })).rejects.toThrow('since must be an ISO 8601 instant');
  }
  return out;
}));

parityTest('a held proposal reads while the row is held and not once it is gone or live', {
  methods: ['readHeldGenerationProposal'],
}, async (engine, backend) => strict(backend, ['readHeldGenerationProposal'], async () => {
  const ids = await seedGenerations(engine, backend);
  const proposal = JSON.stringify([{ key: 'notes/c', content: 'c body' }]);
  await engine.recordHeldGenerationRow({ sourceId: 'default', kind: KIND, ownerKey: 'owner-c' }, { holdId: 'hold-c', runId: 'run-h', inputPin: 'pin', inputSize: 3, setHash: 'hs', reason: 'shrunk', context: '{}', proposal, proposalBytes: proposal.length });
  await engine.recordHeldGenerationRow({ sourceId: 'default', kind: KIND, ownerKey: 'owner-d' }, { holdId: 'hold-d', runId: null, inputPin: null, inputSize: null, setHash: 'hs', reason: 'valve', context: '{}', proposal: null, proposalBytes: 0 });
  const held = await engine.listHeldGenerationRows(['default'], KIND, {});
  const idOf = (owner: string) => Number(held.find(row => row.owner_key === owner)!.id);
  const out = {
    held: await engine.readHeldGenerationProposal(idOf('owner-c')),
    noProposal: await engine.readHeldGenerationProposal(idOf('owner-d')),
    live: await engine.readHeldGenerationProposal(ids.live),
    missing: await engine.readHeldGenerationProposal(987654321),
  };
  expect(out).toEqual({ held: { proposal: [{ key: 'notes/c', content: 'c body' }], hold_id: 'hold-c' }, noProposal: { proposal: null, hold_id: 'hold-d' }, live: null, missing: null });
  return out;
}));

/** A value, or the rejection as `{ code, message }`: the SQL arms bind `String(n)` and Postgres reads those digits as the bigint. */
async function settled<T>(run: () => Promise<T>): Promise<{ value: T } | { code: string | null; message: string }> {
  try { return { value: await run() }; }
  catch (error) { return { ...rejectionOf(error), message: error instanceof Error ? error.message : String(error) }; }
}

parityTest('a bigint bind reads the digits JavaScript prints: 2**62 is held, -(2**63) and 1e20 are out of range, a fraction is not a bigint', {
  methods: ['recordHeldGenerationRow', 'readGenerationItemsByIds'],
}, async (engine, backend) => strict(backend, ['readGenerationItemsByIds'], async () => {
  const held = (owner: string, inputSize: number) => settled(() => engine.recordHeldGenerationRow({ sourceId: 'default', kind: KIND, ownerKey: owner },
    { holdId: `hold-${owner}`, runId: null, inputPin: null, inputSize, setHash: 'hs', reason: 'shrunk', context: '{}', proposal: null, proposalBytes: 0 }));
  const items = (ids: number[]) => settled(() => engine.readGenerationItemsByIds(ids));
  const out = {
    heldLarge: await held('int8-large', 2 ** 62),
    heldMin: await held('int8-min', -(2 ** 63)),
    heldHuge: await held('int8-huge', 1e20),
    heldFraction: await held('int8-fraction', 1.5),
    itemsLarge: await items([2 ** 62]),
    itemsMin: await items([1, -(2 ** 63)]),
    itemsFraction: await items([0.5]),
  };
  expect(out).toEqual({
    heldLarge: { value: undefined },
    heldMin: { code: '22003', message: 'value "-9223372036854776000" is out of range for type bigint' },
    heldHuge: { code: '22003', message: 'value "100000000000000000000" is out of range for type bigint' },
    heldFraction: { code: '22P02', message: 'invalid input syntax for type bigint: "1.5"' },
    itemsLarge: { value: [] },
    itemsMin: { code: '22003', message: 'value "-9223372036854776000" is out of range for type bigint' },
    itemsFraction: { code: '22P02', message: 'invalid input syntax for type bigint: "0.5"' },
  });
  const owners = (await engine.listHeldGenerationRows(['default'], KIND, {})).map(row => row.owner_key).sort();
  expect(owners).toEqual(['int8-large']);
  return { out, owners };
}));

const hold = (code: string, sourceId: string, heldAt: string | null) => [{ code, source_id: sourceId, ...(heldAt ? { held_at: heldAt } : {}) }];

parityTest('the oldest sync hold reads the earliest held_at of one code in the asked sources', {
  methods: ['readOldestSyncHoldAt'],
}, async (engine, backend) => strict(backend, ['readOldestSyncHoldAt'], async () => {
  expect(await engine.readOldestSyncHoldAt('invalid_fence', ['default'])).toBeNull();
  const seed = [
    ['f1', 'invalid_fence', 'default', '2026-03-02T00:00:00.000Z'], ['f2', 'invalid_fence', 'default', '2026-03-01T12:00:00.000Z'],
    ['f3', 'invalid_fence', 'elsewhere', '2026-01-01T00:00:00.000Z'], ['f4', 'invalid_fence', 'default', null],
    ['s1', 'frontmatter_slug_conflict', 'default', '2026-04-01T00:00:00.000Z'], ['s2', 'frontmatter_slug_conflict', 'other', '2026-02-01T00:00:00.000Z'],
  ] as const;
  for (const [fingerprint, code, sourceId, heldAt] of seed) await engine.insertOpCheckpointIfAbsent('sync-hold', fingerprint, hold(code, sourceId, heldAt));
  await engine.insertOpCheckpointIfAbsent('other-op', 'x', hold('invalid_fence', 'default', '2025-01-01T00:00:00.000Z'));
  const out = {
    fence: await engine.readOldestSyncHoldAt('invalid_fence', ['default']),
    fenceBoth: await engine.readOldestSyncHoldAt('invalid_fence', ['default', 'elsewhere']),
    fenceNone: await engine.readOldestSyncHoldAt('invalid_fence', []),
    fenceUnknownSource: await engine.readOldestSyncHoldAt('invalid_fence', ['nowhere']),
    slug: await engine.readOldestSyncHoldAt('frontmatter_slug_conflict', ['default']),
    slugOther: await engine.readOldestSyncHoldAt('frontmatter_slug_conflict', ['default', 'other']),
  };
  expect(out).toEqual({ fence: '2026-03-01T12:00:00.000Z', fenceBoth: '2026-01-01T00:00:00.000Z', fenceNone: null, fenceUnknownSource: null, slug: '2026-04-01T00:00:00.000Z', slugOther: '2026-02-01T00:00:00.000Z' });
  await expect(engine.readOldestSyncHoldAt('git_gap' as 'invalid_fence', ['default'])).rejects.toThrow('readOldestSyncHoldAt reads invalid_fence and frontmatter_slug_conflict holds only');
  return out;
}));

const JOB = 'autopilot-global-maintenance';
const admit = (engine: BrainEngine, name: string) => engine.admitJob({
  insert: {
    name, queue: 'default', status: 'waiting', priority: 0, data: {}, max_attempts: 3, backoff_type: 'exponential', backoff_delay: 1000,
    backoff_jitter: 0.2, delay_until: null, parent_job_id: null, on_child_fail: 'fail_parent', max_children: null, timeout_ms: null,
    lock_duration_ms: null, remove_on_complete: false, remove_on_fail: false, idempotency_key: null, quiet_hours: null, stagger_key: null,
    private_queue_owner_job_id: null, private_queue_owner_token: null, private_queue_lease_until: null,
    submission_authority: APPLICATION_AUTHORITY, spend_authorization: null, max_stalled: null,
  },
  paramCoalesce: null, quotaMaxWaiting: null, backpressure: null, maxSpawnDepth: 5,
} satisfies AdmitJobSpec, { decide: (tx, row) => decideCoalesce(tx, row, APPLICATION_AUTHORITY) }).then(out => Number(out.row.id));
async function finish(engine: BrainEngine, backend: string, id: number, name: string): Promise<void> {
  if (backend === 'rust') {
    const brain = store(engine);
    const claimed = await brain.claimNextJob({ lockToken: `tok-${id}`, lockDurationMs: 30_000, queue: 'default', names: [name], suspectMark: 'watchdog_suspect', handlerTimeouts: {}, handlerLockDurations: {}, legacySpend: { groupId: '00000000-0000-4000-8000-000000000001', capUsd: 5 } });
    expect(Number(claimed.id)).toBe(id);
    await brain.completeJob(id, `tok-${id}`, null);
    return;
  }
  await engine.executeRaw(`UPDATE minion_jobs SET status='completed', finished_at=now(), started_at=now(), updated_at=now() WHERE id=$1`, [id]);
}

parityTest('the last finished job reads the completed global maintenance run in UTC seconds, and no other job or state', {
  methods: ['readLastFinishedJobAt'],
}, async (engine, backend) => strict(backend, ['readLastFinishedJobAt'], async () => {
  expect(await engine.readLastFinishedJobAt(JOB)).toBeNull();
  const other = await admit(engine, 'some-other-job');
  await finish(engine, backend, other, 'some-other-job');
  const waiting = await admit(engine, JOB);
  const beforeDone = await engine.readLastFinishedJobAt(JOB);
  await finish(engine, backend, waiting, JOB);
  const at = await engine.readLastFinishedJobAt(JOB);
  expect(beforeDone).toBeNull();
  expect(at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  expect(Math.abs(Date.parse(at!) - Date.now())).toBeLessThan(5 * 60_000);
  await expect(engine.readLastFinishedJobAt('some-other-job' as typeof JOB)).rejects.toThrow('readLastFinishedJobAt reads the last global maintenance job only');
  return { beforeDone, fresh: true };
}));
