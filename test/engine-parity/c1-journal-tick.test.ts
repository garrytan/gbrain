/**
 * C1 journal parity: the write owner's deferred-write expiry (persistence/refresh-barrier.ts `expireDeferredWrites`),
 * the first step of each owner tick, on every arm (PGLite always; Postgres with DATABASE_URL; Rust through
 * test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: `readRefreshBarrierMaxWaitMs` reads `persistence.refresh_barrier_max_wait_ms` as master's statement
 *    does: a value matching `^[1-9][0-9]{0,14}$` as a number, anything else (unset, 0, a sign, a fraction, a leading
 *    zero or space, a trailing newline, 16 digits) as 900000. With that limit, `expireDeferredWrites` ends each write
 *    held past it on a worktree the host owns: behind an unreleased refresh as failed `refresh_barrier_expired`; held
 *    for an import that has not landed as conflict `source_changed` (a remember, with the replay note when it named an
 *    entity) or failed `pending_import_expired`. A write inside its limit is untouched. A limit so large that the
 *    statement's cutoff leaves the timestamp range fails with 22008 once a held row reaches the cutoff, as Postgres
 *    fails it. When the completion refuses after the hold was locked (the result exceeds the row's reserved bytes),
 *    the transaction aborts: the error reaches the caller and the row and its counters are unchanged.
 *  - Regression: on a Rust brain the expiry sent its config read, both scans and both hold locks as raw SQL through
 *    `executeRaw`, which the Rust engine never serves, so every owner tick stopped at its first step.
 *  - Why existing coverage misses it: test/refresh-write-barrier.test.ts and test/import-write-barrier.test.ts drive
 *    the expiry on PGLite (and Postgres) only, and owner-scans-direct.test.ts covered the scan member alone, as a
 *    refusal on Rust.
 *  - Seam: none. Real engines; the holds are seeded with the store's own fixture writes on Rust and the SQL the
 *    consumer sends on the SQL arms (persistence-fixtures.ts). Generated ids are labelled; times are left out.
 *
 * Strict: a typed `engine_capability_missing` from any call fails the case, and the trailing tally pin fails when the
 * Rust arm stops comparing a case.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { expireDeferredWrites, REFRESH_BARRIER_MAX_WAIT_KEY, REFRESH_BARRIER_MAX_WAIT_MS } from '../../src/core/persistence/refresh-barrier.ts';
import type { WriteRequest } from '../../src/core/persistence/model.ts';
import { REFRESH_BARRIER_MAX_WAIT_EXPR_SQL, REFRESH_BARRIER_MAX_WAIT_MS_SQL, OVERDUE_HOLD_LOCK_SQL } from '../../src/core/engine-sql/persistence-owner-scans.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { admitWrite, seedDrainingRefresh, seedImportHold, seedWorktree } from './persistence-fixtures.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { wrapShadowEngine } from '../../src/shadow/wrapper.ts';
import { newMirrorCounters } from '../../src/shadow/mirror.ts';
import { memberKind } from '../../src/shadow/write-map.ts';
import { sqlWrites } from '../../src/shadow/sql-writes.ts';
import type { Invalidation } from '../../src/shadow/invalidations.ts';
import { OVERDUE_HELD_WRITES_SQL } from '../../src/core/engine-sql/persistence-owner-scans.ts';
import { followerEffect } from './shadow-follower-effect.ts';
import { PersistenceConsumer } from '../../src/core/persistence/consumer.ts';
import { residentProjectionCursor } from '../../src/core/page-state/projection-window.ts';
import { RustEngine } from '../../src/core/rust-engine.ts';
import type { WriteRequestGroupInsert } from '../../src/core/engine-sql/persistence-journal.ts';
import { abandonedClaimCutoff } from '../../src/core/persistence/effect-journal.ts';
import { publicationConcurrency } from '../../src/core/persistence/pool-capacity.ts';
import { foregroundPriorityOverride } from '../../src/core/persistence/journal.ts';

const { parityTest } = parityArms(testBackends());

const WRITER = 'e0000000-0000-4000-8000-0000000000e1';
const HOST = 'e0000000-0000-4000-8000-0000000000e2';
const HOST_B = 'e0000000-0000-4000-8000-0000000000e3';
const KEY = 'persistence.refresh_barrier_max_wait_ms';

/** The typed refusal as a failure, not an expected stop. */
async function strictly<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`typed refusal is a parity failure: ${(error as Error).message}`);
    throw error;
  }
}

/** Admits one request from WRITER (persistence-fixtures.ts `admitWrite`). */
const admit = (engine: BrainEngine, worktreeId: string, requestId: string, operation: string, intent: Record<string, unknown>,
  over: { refreshId?: string; terminalReservation?: number } = {}) => admitWrite(engine, WRITER, worktreeId, requestId, operation, intent, over);

/** The stored request: its state, error and claim, with generated ids replaced by their labels. */
function shape(row: WriteRequest | null, labels: Map<string, string>) {
  if (!row) return null;
  let message = row.error_message ?? null;
  for (const [id, label] of labels) message = message?.split(id).join(`<${label}>`) ?? null;
  return { request: labels.get(row.id) ?? row.id, request_id: row.request_id, operation: row.operation, state: row.state, error_code: row.error_code,
    error_message: message, error_detail: row.error_detail ?? null, execution_token: row.execution_token, deferred_import_from: row.deferred_import_from ?? null,
    deferred_refresh: row.deferred_refresh_id ? labels.get(row.deferred_refresh_id) ?? row.deferred_refresh_id : null };
}

/** A counter row with its worktree ids masked and its numbers as numbers (Postgres returns the bigint columns as bigint). */
function counter(row: { key: string }, masks: [string, string][]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(row)) out[field] = typeof value === 'bigint' ? Number(value) : value;
  out.key = masks.reduce((key, [id, label]) => key.replace(id, label), String(row.key));
  return out;
}

/** The error code and message a call ends with. */
const failure = (e: { code?: string; message?: string }) => `${e.code ?? 'no code'}: ${e.message ?? ''}`;

const requestId = (n: number) => `e1000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('engine parity: C1 journal deferred-write expiry (owner tick)', () => {
  test('the SQL arms send master statements for the wait limit and both hold locks', () => {
    expect(REFRESH_BARRIER_MAX_WAIT_MS_SQL).toBe("SELECT COALESCE((SELECT CASE WHEN value ~ '^[1-9][0-9]{0,14}$' THEN value::double precision END FROM config WHERE key='persistence.refresh_barrier_max_wait_ms'), 900000) AS ms");
    // One spelling of the wait-limit expression, built from the key and default the owner expiry exports, as master built it.
    expect(REFRESH_BARRIER_MAX_WAIT_EXPR_SQL).toBe(`COALESCE((SELECT CASE WHEN value ~ '^[1-9][0-9]{0,14}$' THEN value::double precision END FROM config WHERE key='${REFRESH_BARRIER_MAX_WAIT_KEY}'), ${REFRESH_BARRIER_MAX_WAIT_MS})`);
    expect(REFRESH_BARRIER_MAX_WAIT_MS_SQL).toBe(`SELECT ${REFRESH_BARRIER_MAX_WAIT_EXPR_SQL} AS ms`);
    expect(OVERDUE_HOLD_LOCK_SQL.refresh).toBe('SELECT 1 FROM persistence_worktree_refreshes WHERE id=$1::uuid AND released_at IS NULL FOR NO KEY UPDATE');
    expect(OVERDUE_HOLD_LOCK_SQL.import).toBe(`SELECT 1 FROM persistence_requests r JOIN sources s ON s.id=r.source_id
        WHERE r.id=$1::uuid AND r.state='deferred' AND r.deferred_import_from=$2 AND COALESCE(s.last_commit,'')=r.deferred_import_from
          AND (r.updated_at<now()-($3::double precision*interval '1 millisecond') OR r.created_at<now()-(GREATEST($3::double precision*4,14400000)*interval '1 millisecond')) FOR SHARE OF s`);
  });

  parityTest('the wait limit reads as master reads it, and each value expires the same held writes', {
    methods: ['readRefreshBarrierMaxWaitMs', 'listOverdueHeldWrites', 'lockOverdueHold', 'completeWriteRow', 'setConfig', 'unsetConfig'],
    timeout: 90_000,
  }, (engine) => strictly(async () => {
    const labels = new Map<string, string>();
    const worktree = await seedWorktree(engine, HOST);
    const refresh = await seedDrainingRefresh(engine, worktree);
    labels.set(refresh, 'refresh');
    labels.set(await admit(engine, worktree, requestId(1), 'put', { kind: 'put' }, { refreshId: refresh }), 'behind-refresh');
    const importHeld: Array<[string, Record<string, unknown>]> = [
      ['import-put', { kind: 'put' }],
      ['import-remember-entity', { kind: 'remember', entity_slug: 'people/alice-example' }],
      ['import-remember', { kind: 'remember' }],
    ];
    for (const [n, [label, intent]] of importHeld.entries()) {
      const id = await admit(engine, worktree, requestId(10 + n), String(intent.kind), intent);
      await seedImportHold(engine, id, `e2000000-0000-4000-8000-${String(n).padStart(12, '0')}`);
      labels.set(id, label);
    }
    // A write held on a worktree another host owns is never this host's to expire.
    const foreign = await seedWorktree(engine, HOST_B);
    const foreignRefresh = await seedDrainingRefresh(engine, foreign);
    labels.set(foreignRefresh, 'foreign-refresh');
    labels.set(await admit(engine, foreign, requestId(20), 'put', { kind: 'put' }, { refreshId: foreignRefresh }), 'foreign');
    await Bun.sleep(1300);
    const values: Array<[string, string | null]> = [['unset', null], ['zero', '0'], ['word', 'abc'], ['leading zero', '01200'], ['leading space', ' 1200'],
      ['trailing newline', '1200\n'], ['negative', '-5'], ['fraction', '1.5'], ['15 nines', '9'.repeat(15)], ['16 digits', `1${'0'.repeat(15)}`], ['1200', '1200']];
    const outcomes: Record<string, { ms: number; expired: unknown }> = {};
    for (const [name, value] of values) {
      if (value === null) await engine.unsetConfig(KEY);
      else await engine.setConfig(KEY, value);
      const ms = await engine.readRefreshBarrierMaxWaitMs();
      const expired = await expireDeferredWrites(engine, HOST).then(rows => rows.map(row => shape(row, labels)), failure);
      outcomes[name] = { ms, expired };
    }
    for (const [name] of values.slice(0, -1)) {
      if (name === '15 nines') continue;
      expect({ name, ...outcomes[name] }).toEqual({ name, ms: name === '15 nines' ? 999999999999999 : 900000, expired: [] });
    }
    expect(outcomes['15 nines']).toEqual({ ms: 999999999999999, expired: '22008: timestamp out of range' });
    expect(outcomes['1200']!.ms).toBe(1200);
    const after = [];
    for (const [id] of labels) {
      if (labels.get(id)!.includes('refresh')) continue;
      after.push(shape(await engine.readWriteRequestById(id), labels));
    }
    const counters = (await engine.readCounterRows([`principal:local_cli:${WRITER}`, 'brain', `worktree:${worktree}`]))
      .map(row => counter(row, [[worktree, '<worktree>']]));
    return { outcomes, after, counters };
  }));

  parityTest('a completion that refuses after the hold is locked aborts the expiry and changes nothing', {
    methods: ['listOverdueHeldWrites', 'lockOverdueHold', 'completeWriteRow', 'setConfig'],
    timeout: 60_000,
  }, (engine) => strictly(async () => {
    const labels = new Map<string, string>();
    // Host A: one write behind an unreleased refresh. Host B: one write held for an import. Each reserved 1 byte for its result.
    const worktree = await seedWorktree(engine, HOST);
    const refresh = await seedDrainingRefresh(engine, worktree);
    labels.set(refresh, 'refresh');
    const behind = await admit(engine, worktree, requestId(30), 'put', { kind: 'put' }, { refreshId: refresh, terminalReservation: 1 });
    labels.set(behind, 'behind-refresh');
    const other = await seedWorktree(engine, HOST_B);
    const held = await admit(engine, other, requestId(31), 'remember', { kind: 'remember' }, { terminalReservation: 1 });
    await seedImportHold(engine, held, 'e2000000-0000-4000-8000-0000000000ff');
    labels.set(held, 'import-remember');
    await engine.setConfig(KEY, '1200');
    await Bun.sleep(1300);
    const keys = (w: string) => [`principal:local_cli:${WRITER}`, 'brain', `worktree:${w}`];
    const state = async () => ({
      rows: [shape(await engine.readWriteRequestById(behind), labels), shape(await engine.readWriteRequestById(held), labels)],
      counters: (await engine.readCounterRows([...keys(worktree), `worktree:${other}`]))
        .map(row => counter(row, [[worktree, '<worktree-a>'], [other, '<worktree-b>']]))
        .sort((a, b) => String(a.key).localeCompare(String(b.key))),
    });
    const before = await state();
    const refreshHold = await expireDeferredWrites(engine, HOST).then(rows => rows.map(row => shape(row, labels)), failure);
    const afterRefresh = await state();
    const importHold = await expireDeferredWrites(engine, HOST_B).then(rows => rows.map(row => shape(row, labels)), failure);
    const afterImport = await state();
    expect(typeof refreshHold).toBe('string');
    expect(typeof importHold).toBe('string');
    expect(afterRefresh).toEqual(before);
    expect(afterImport).toEqual(before);
    return { refreshHold, importHold, before };
  }));

  parityTest('the shadow follows an expiry as master did: the hold locks and the wait-limit and scan reads publish nothing', {
    methods: ['readRefreshBarrierMaxWaitMs', 'listOverdueHeldWrites', 'lockOverdueHold', 'completeWriteRow', 'setConfig', 'transaction'],
    timeout: 60_000,
  }, (engine) => strictly(async () => {
    // Master sent the wait-limit read, both scans and both hold locks as raw SQL; the follow wrapper parses raw SQL and
    // publishes what it writes, and none of these statements writes, so master published nothing for them.
    const masterTexts = [REFRESH_BARRIER_MAX_WAIT_MS_SQL, OVERDUE_HELD_WRITES_SQL.refresh, OVERDUE_HELD_WRITES_SQL.import, OVERDUE_HOLD_LOCK_SQL.refresh, OVERDUE_HOLD_LOCK_SQL.import];
    expect(masterTexts.map(sql => sqlWrites(sql))).toEqual([[], [], [], [], []]);
    const labels = new Map<string, string>();
    const worktree = await seedWorktree(engine, HOST);
    const refresh = await seedDrainingRefresh(engine, worktree);
    labels.set(refresh, 'refresh');
    labels.set(await admit(engine, worktree, requestId(40), 'put', { kind: 'put' }, { refreshId: refresh }), 'behind-refresh');
    const held = await admit(engine, worktree, requestId(41), 'remember', { kind: 'remember', entity_slug: 'people/alice-example' });
    await seedImportHold(engine, held, 'e2000000-0000-4000-8000-0000000000aa');
    labels.set(held, 'import-remember-entity');
    await engine.setConfig(KEY, '1200');
    await Bun.sleep(1300);
    const batches: Array<{ items: Invalidation[] }> = [];
    const shadowed = wrapShadowEngine(engine, { counters: newMirrorCounters(), offer: () => {}, active: () => true } as never,
      { sampleRate: 0, follow: { sink: { publish: (b: { items: Invalidation[] }) => { batches.push(b); } } } } as never) as BrainEngine;
    const expired = (await expireDeferredWrites(shadowed, HOST)).map(row => shape(row, labels));
    await new Promise(resolve => setImmediate(resolve));
    // Master's batches: the same expiry with the hold lock publishing nothing, as its raw text did.
    const lockItem = (item: Invalidation) => item.kind === 'invalid' && item.reason === 'unmapped_write:lockOverdueHold';
    const master = batches.map(b => ({ items: b.items.filter(item => !lockItem(item)) }));
    const plans = { journalFollowed: ['persistence_requests', 'persistence_effects', 'pages'], pagesOnly: ['pages'] };
    const answers = { expired, batches: batches.map(b => b.items), effect: await followerEffect(batches, plans), masterEffect: await followerEffect(master, plans) };
    expect(expired.map(row => [row?.request, row?.state, row?.error_code])).toEqual([['behind-refresh', 'failed', 'refresh_barrier_expired'], ['import-remember-entity', 'conflict', 'source_changed']]);
    expect(answers.effect).toEqual(answers.masterEffect);
    expect(answers.batches).toEqual(master.map(b => b.items));
    // The shadow classifies all three as reads (write-map.ts READ_ONLY_MEMBERS or a read prefix), so the writer observer does not note them either.
    expect(['readRefreshBarrierMaxWaitMs', 'listOverdueHeldWrites', 'lockOverdueHold'].map(memberKind)).toEqual(['read_name', 'read_name', 'read_name']);
    return answers;
  }));

  parityTest('the idle probe finds the same work and moves the projection cursor the same way on every engine', {
    methods: ['probeIdleWork', 'putPage', 'softDeletePage', 'insertWriteRequestGroup', 'insertRemirrorEffects', 'setConfig', 'unsetConfig'],
    timeout: 60_000,
  }, (engine) => strictly(async () => {
    const worktree = await seedWorktree(engine, HOST);
    const other = await seedWorktree(engine, HOST_B);
    const incarnation = (await engine.readSourceMembership('default'))!.incarnation;
    const consumer = (hostId: string) => new PersistenceConsumer(engine, {} as never, async () => { throw new Error('no preparation in this probe'); }, { hostId });
    const ownerA = consumer(HOST), ownerB = consumer(HOST_B);
    const cursor = residentProjectionCursor(engine);
    cursor.after = { source_incarnation: '00000000-0000-0000-0000-000000000000', slug: '' };
    cursor.highWater = null;
    const steps: Array<{ step: string; work: boolean; after: { source_incarnation: string; slug: string }; highWater: boolean }> = [];
    const probe = async (step: string, owner: PersistenceConsumer) => {
      // The typed member, asked on the cursor before the consumer's probe, must agree with the consumer on every engine.
      const state = owner as unknown as { hostId: string; effectsPaused: number; hasWork(): Promise<boolean> };
      const cutoff = abandonedClaimCutoff(engine);
      const direct = await engine.probeIdleWork({ hostId: state.hostId, excludedRoots: [], publishing: publicationConcurrency(engine) > 0,
        retryingTopologies: [], laneRoots: [], cursor: { after: { ...cursor.after }, highWater: cursor.highWater },
        abandonedBefore: cutoff ? cutoff.toISOString() : null, foregroundPriority: foregroundPriorityOverride(), effectsPaused: state.effectsPaused > 0 });
      const work = await state.hasWork();
      expect({ step, direct: direct?.work === true }).toEqual({ step, direct: work });
      steps.push({ step, work, after: { source_incarnation: cursor.after.source_incarnation === incarnation ? '<default>' : cursor.after.source_incarnation, slug: cursor.after.slug }, highWater: cursor.highWater !== null });
    };
    await probe('empty', ownerA);
    // The projection job a put queues for a live markdown page is work, and the window stays on it; a deleted page drops its job. A job
    // for an image page is not work, so the window moves past it and the cursor stops on its slug.
    await engine.putPage('notes/idle-page', { type: 'note', title: 'Fixture', compiled_truth: 'body' });
    await probe('projection job, live page', ownerA);
    await engine.softDeletePage('notes/idle-page');
    await probe('projection job, deleted page', ownerA);
    await engine.putPage('notes/idle-image', { type: 'image' as never, page_kind: 'image', title: 'Fixture', compiled_truth: 'body' });
    await probe('projection job, image page', ownerA);
    // Host A: a write behind an unreleased refresh. Host B: a remember held for an import. Neither is overdue at the default limit.
    const refresh = await seedDrainingRefresh(engine, worktree);
    await admit(engine, worktree, requestId(50), 'put', { kind: 'put' }, { refreshId: refresh });
    const held = await admit(engine, other, requestId(51), 'remember', { kind: 'remember', entity_slug: 'people/alice-example' });
    await seedImportHold(engine, held, 'e2000000-0000-4000-8000-0000000000bb');
    await Bun.sleep(1300);
    await probe('refresh hold, limit unset', ownerA);
    await probe('import hold, limit unset', ownerB);
    await engine.setConfig(KEY, '1200');
    await probe('refresh hold, limit 1200', ownerA);
    await probe('import hold, limit 1200', ownerB);
    await engine.unsetConfig(KEY);
    await probe('refresh hold, limit unset again', ownerA);
    // A queued effect on a claimed write with no worktree is work for every host, unless effects are paused.
    const keys = ['idle-fixture'];
    if (engine instanceof RustEngine) await engine.openStore('idle fixture').brain.lockPersistenceCounters(keys);
    else await engine.lockPersistenceCounters(keys);
    const group: WriteRequestGroupInsert = { principalKind: 'local_cli', principalId: 'idle-fixture', operation: 'put', sourceId: 'default', sourceIncarnation: incarnation,
      worktreeId: null, topologyGeneration: null, authority: {}, admitterVersion: 'fixture', admitterHostId: null, counterKeys: keys, items: [{ requestId: requestId(52),
        pageId: null, slug: 'notes/idle', digest: 'fixture', intent: { kind: 'put' }, intentBytes: 1, terminalReservation: 1, clientRequestId: null }] };
    const [row] = await engine.insertWriteRequestGroup(group);
    await engine.insertRemirrorEffects(row!.id, 'default', {});
    await engine.stampWriteClaim(row!.id, 'e2000000-0000-4000-8000-0000000000cc', 60_000, '{}');
    await probe('queued effect', ownerA);
    (ownerA as unknown as { effectsPaused: number }).effectsPaused = 1;
    await probe('queued effect, effects paused', ownerA);
    // A queued write on host A's worktree is work even while effects are paused.
    await admit(engine, worktree, requestId(53), 'put', { kind: 'put' });
    await probe('queued write, effects paused', ownerA);
    expect(steps.map(s => [s.step, s.work])).toEqual([['empty', false], ['projection job, live page', true], ['projection job, deleted page', false], ['projection job, image page', false], ['refresh hold, limit unset', false],
      ['import hold, limit unset', false], ['refresh hold, limit 1200', true], ['import hold, limit 1200', true], ['refresh hold, limit unset again', false],
      ['queued effect', true], ['queued effect, effects paused', false], ['queued write, effects paused', true]]);
    expect(steps.slice(0, 3).map(s => s.after.slug)).toEqual(['', '', '']);
    expect(steps.slice(3).map(s => s.after)).toEqual(steps.slice(3).map(() => ({ source_incarnation: '<default>', slug: 'notes/idle-image' })));
    expect(steps.map(s => s.highWater)).toEqual(steps.map((_, i) => i > 0));
    return steps;
  }));
});

// Every case compares on the Rust arm.
test('the Rust arm compares every deferred-write expiry case', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-journal-tick.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 4, refused: 0, diverged: 0 });
});
