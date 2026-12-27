/**
 * #6317 (B1, T1b unit half): the consumer mode machine in
 * `consumer-election.ts`, driven through its seams (the host's consumer rows,
 * the switch, the ceiling) with a stub full consumer, so every transition is
 * pinned without a database: probing settles to full when the switch is off
 * or no live owner exists, to waiter-only beside a live full resident owner
 * (the whole external surface answers inertly meanwhile); a waiter promotes
 * when its owner lapses 60 s, reports `restart_required`, carries a root
 * barrier past the ceiling or disappears, and stays put while the owner is
 * merely stale; only a promoted consumer drains back, after three healthy
 * ticks of a `full` owner, never for another promoted peer; `stop()` during
 * an unanswered probe returns and the late answer is dropped; the forced
 * own-consumer flag wins; a probe the database cannot answer falls back to a
 * full consumer with one log line; the heartbeat row carries the mode. The
 * Postgres half (real rows, a spawned `serve`) is
 * test/e2e/persistence-two-consumers-postgres.test.ts.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { LANE_BUSY, type PersistenceConsumer } from '../src/core/persistence/consumer.ts';
import { DRAIN_BACK_HEALTHY_TICKS, electOwner, forceOwnConsumer, OWNER_RESTART_GRACE_MS, PROBE_TIMEOUT_MISSES, resetOwnConsumerForTest, WaiterOnlyConsumer } from '../src/core/persistence/consumer-election.ts';
import { CONSUMER_LAPSED_MS, CONSUMER_LIVE_MS, consumerIdentity, resetConsumerIdentityForTest, type ListedConsumer } from '../src/core/persistence/consumer-heartbeat.ts';

const CEILING = 600_000;

function fakeEngine(kind: 'postgres' | 'pglite' = 'postgres') {
  const statements: Array<{ sql: string; params: unknown[] }> = [];
  const engine = { kind, executeRaw: async (sql: string, params: unknown[] = []) => { statements.push({ sql, params }); return []; },
    executeRawDirect: async (sql: string, params: unknown[] = []) => { statements.push({ sql, params }); return []; } } as unknown as BrainEngine;
  return { engine, statements, heartbeatModes: () => statements.filter(s => s.sql.includes('INSERT INTO persistence_consumers')).map(s => s.params[5]) };
}

function stubConsumer() {
  const calls: string[] = [];
  let stopped = false;
  const consumer = {
    start() { calls.push('start'); }, async stop() { calls.push('stop'); stopped = true; }, wake(own?: boolean) { calls.push(`wake:${own ?? false}`); },
    async tick() { calls.push('tick'); }, holds: () => false, foregroundCompletions: () => 0, async onLane() { return LANE_BUSY; },
    restartRequired: () => false, oldestRootBarrierAgeMs: () => null,
    status: () => ({ accepting: !stopped, active_preparations: 0, active_worktrees: 0, restart_required: false, from_inner: true }),
  };
  return { consumer: consumer as unknown as PersistenceConsumer, calls };
}

function row(over: Partial<ListedConsumer> = {}): ListedConsumer {
  return { host_id: 'h', pid: 4242, nonce: 'owner-nonce', pid_ns: null, kind: 'serve', mode: 'full', started_at: '2026-10-08T00:00:00Z', renewed_at: '2026-10-08T00:10:00Z',
    restart_required: false, root_barrier_age_ms: null, pool: null, host_json_path: '/owner/.gbrain/persistence/host.json', persistence_home: '/owner/.gbrain/persistence', minted_under: null,
    version: '0.60.200.0', renewed_age_ms: 1_000, age_ms: 600_000, liveness: 'live', self: false, ...over };
}

function harness(opts: { rows?: () => ListedConsumer[] | Promise<ListedConsumer[]>; switchOn?: boolean; singleConsumer?: () => boolean | Promise<boolean>; makeStub?: () => ReturnType<typeof stubConsumer>; kind?: string; engineKind?: 'postgres' | 'pglite'; held?: () => string | null; now?: () => number } = {}) {
  const fake = fakeEngine(opts.engineKind);
  const made: ReturnType<typeof stubConsumer>[] = [];
  const logs: string[] = [];
  const consumer = new WaiterOnlyConsumer(fake.engine, { engine: 'postgres' }, () => { const stub = opts.makeStub ? opts.makeStub() : stubConsumer(); made.push(stub); return stub.consumer; },
    { kind: opts.kind ?? 'jobs', hostId: 'h', pollMs: 1_000_000, idleMaxMs: 1_000_000, phaseMs: 200, readConsumers: async () => opts.rows ? opts.rows() : [],
      singleConsumer: async () => opts.singleConsumer ? opts.singleConsumer() : (opts.switchOn ?? true), ceilingMs: async () => CEILING, heartbeatEveryMs: 1_000_000, log: line => logs.push(line), held: opts.held, now: opts.now });
  return { consumer, made, logs, fake };
}

async function capPromoted(rows: () => ListedConsumer[], kind = 'jobs') {
  let probes = 0;
  const h = harness({ kind, rows: () => {
    if (probes++ < PROBE_TIMEOUT_MISSES) throw Object.assign(new Error('sorry, too many clients already'), { code: '53300' });
    return rows();
  } });
  h.consumer.start();
  for (let i = 0; i < PROBE_TIMEOUT_MISSES; i++) await h.consumer.probeTick();
  expect(h.consumer.mode).toBe('promoted');
  expect(h.fake.heartbeatModes()).toEqual(['promoted']);
  return h;
}

afterEach(() => resetOwnConsumerForTest());

describe('electOwner', () => {
  const self = consumerIdentity();
  test('a live full resident row that is not this process wins; put/cli rows, this process, wedged and stale rows do not', () => {
    expect(electOwner([row()], null, CEILING, self)?.pid).toBe(4242);
    expect(electOwner([row({ kind: 'put' })], null, CEILING, self)).toBeNull();
    expect(electOwner([row({ pid: self.pid, nonce: self.nonce })], null, CEILING, self)).toBeNull();
    expect(electOwner([row({ pid: self.pid, nonce: 'another-process-with-my-pid' })], null, CEILING, self)?.pid).toBe(self.pid);
    expect(electOwner([row({ restart_required: true })], null, CEILING, self)).toBeNull();
    expect(electOwner([row({ root_barrier_age_ms: CEILING })], null, CEILING, self)).toBeNull();
    expect(electOwner([row({ root_barrier_age_ms: CEILING - 1 })], null, CEILING, self)?.pid).toBe(4242);
    expect(electOwner([row({ renewed_age_ms: CONSUMER_LIVE_MS })], null, CEILING, self)).toBeNull();
    expect(electOwner([row({ mode: 'promoted', kind: 'sync' })], null, CEILING, self)?.kind).toBe('sync');
  });
  test('the current owner is kept while merely stale (under 60 s) and dropped once lapsed', () => {
    const current = { pid: 4242, nonce: 'owner-nonce' };
    expect(electOwner([row({ renewed_age_ms: 45_000 })], current, CEILING, self)?.pid).toBe(4242);
    expect(electOwner([row({ renewed_age_ms: CONSUMER_LAPSED_MS })], current, CEILING, self)).toBeNull();
    expect(electOwner([row({ renewed_age_ms: 45_000 }), row({ pid: 7, nonce: 'n7', kind: 'sync' })], null, CEILING, self)?.pid).toBe(7);
  });
});

describe('WaiterOnlyConsumer mode machine', () => {
  test('switch off: full on the first tick without reading the rows; the heartbeat row says full', async () => {
    let reads = 0;
    const h = harness({ switchOn: false, rows: () => { reads++; return [row()]; } });
    h.consumer.start();
    await h.consumer.probeTick();
    expect(h.consumer.mode).toBe('full');
    expect(reads).toBe(0);
    expect(h.made).toHaveLength(1);
    expect(h.made[0]!.calls).toEqual(['start']);
    expect(h.fake.heartbeatModes()).toEqual(['full']);
    await h.consumer.stop();
    expect(h.made[0]!.calls).toContain('stop');
  });
  test('PGLite: full at start, no probe, no heartbeat statement', async () => {
    const h = harness({ engineKind: 'pglite', rows: () => { throw new Error('never read'); } });
    h.consumer.start();
    expect(h.consumer.mode).toBe('full');
    await h.consumer.stop();
    expect(h.fake.statements).toEqual([]);
  });
  test('no live owner: full after the probe; a put-kind row beside it is not an owner', async () => {
    const h = harness({ rows: () => [row({ kind: 'put', pid: 9 }), row({ renewed_age_ms: CONSUMER_LIVE_MS + 1 })] });
    h.consumer.start();
    await h.consumer.probeTick();
    expect(h.consumer.mode).toBe('full');
    await h.consumer.stop();
  });
  test('a live full serve: waiter-only with the consumer surface answering inertly and the owner in status', async () => {
    const h = harness({ rows: () => [row()] });
    h.consumer.start();
    await h.consumer.probeTick();
    expect(h.consumer.mode).toBe('waiter_only');
    expect(h.made).toHaveLength(0);
    expect(h.consumer.holds('x')).toBe(false);
    expect(h.consumer.foregroundCompletions('w')).toBe(0);
    expect(await h.consumer.onLane(async () => 'ran')).toBe(LANE_BUSY);
    expect(h.consumer.restartRequired()).toBe(false);
    h.consumer.wake(true);
    expect(h.made).toHaveLength(0);
    const status = h.consumer.status();
    expect(status).toMatchObject({ accepting: true, active_preparations: 0, active_worktrees: 0, consumer_election: { mode: 'waiter_only', kind: 'jobs', owner: { kind: 'serve', pid: 4242, nonce: 'owner-nonce' } } });
    expect(h.consumer.electedOwner()?.pid).toBe(4242);
    expect(h.fake.heartbeatModes()).toEqual([]);
    expect(h.logs.some(line => line.includes('reason=waiter_only') && line.includes('pid 4242'))).toBe(true);
    await h.consumer.stop();
    expect(h.made).toHaveLength(0);
  });
  for (const [label, lapsedRows] of [
    ['lapsed 60 s', () => [row({ renewed_age_ms: CONSUMER_LAPSED_MS })]],
    ['restart_required while its heartbeat is live', () => [row({ restart_required: true })]],
    ['a root barrier past the ceiling while its heartbeat is live', () => [row({ root_barrier_age_ms: CEILING + 1 })]],
    ['no longer full', () => [row({ mode: 'waiter_only' })]],
  ] as const) {
    test(`a waiter promotes on its next tick when the owner is ${label}; the heartbeat row says promoted`, async () => {
      let rows: ListedConsumer[] = [row()];
      const h = harness({ rows: () => rows });
      h.consumer.start();
      await h.consumer.probeTick();
      expect(h.consumer.mode).toBe('waiter_only');
      rows = lapsedRows();
      await h.consumer.probeTick();
      expect(h.consumer.mode).toBe('promoted');
      expect(h.made).toHaveLength(1);
      expect(h.made[0]!.calls).toEqual(['start']);
      expect(h.fake.heartbeatModes()).toEqual(['promoted']);
      expect(h.logs.some(line => line.includes('owner_lapsed promoted_to_consumer'))).toBe(true);
      await h.consumer.stop();
    });
  }
  test('GST-4230: an owner that stopped cleanly (row removed) is waited for; a successor registered inside the grace is adopted with no promotion', async () => {
    let clock = 1_000_000;
    let rows: ListedConsumer[] = [row()];
    const h = harness({ rows: () => rows, now: () => clock });
    h.consumer.start();
    await h.consumer.probeTick();
    expect(h.consumer.mode).toBe('waiter_only');
    // The serve stops for a restart: its stop() deleted the row.
    rows = [];
    await h.consumer.probeTick();
    clock += OWNER_RESTART_GRACE_MS - 1;
    await h.consumer.probeTick();
    expect(h.consumer.mode).toBe('waiter_only');
    expect(h.made).toHaveLength(0);
    expect(h.logs.filter(line => line.includes('reason=owner_restarting'))).toHaveLength(1);
    // The stopped serve is no longer the owner: status and writer_pending name nobody during the grace.
    expect(h.consumer.electedOwner()).toBeNull();
    expect((h.consumer.status().consumer_election as { owner: unknown }).owner).toBeNull();
    // The restarted serve registers with a new pid: adopted, nothing promoted, no row written by this process.
    rows = [row({ pid: 5151, nonce: 'restarted-serve' })];
    await h.consumer.probeTick();
    expect(h.consumer.mode).toBe('waiter_only');
    expect(h.consumer.electedOwner()?.pid).toBe(5151);
    expect(h.made).toHaveLength(0);
    expect(h.fake.heartbeatModes()).toEqual([]);
    expect(h.logs.some(line => line.includes('reason=owner_replaced') && line.includes('pid 5151'))).toBe(true);
    expect(h.logs.some(line => line.includes('promoted_to_consumer'))).toBe(false);
    await h.consumer.stop();
  });
  test('GST-4230: with no successor, a waiter promotes once the restart grace has passed', async () => {
    let clock = 1_000_000;
    let rows: ListedConsumer[] = [row()];
    const h = harness({ rows: () => rows, now: () => clock });
    h.consumer.start();
    await h.consumer.probeTick();
    rows = [];
    await h.consumer.probeTick();
    expect(h.consumer.mode).toBe('waiter_only');
    clock += OWNER_RESTART_GRACE_MS;
    await h.consumer.probeTick();
    expect(h.consumer.mode).toBe('promoted');
    expect(h.made).toHaveLength(1);
    expect(h.fake.heartbeatModes()).toEqual(['promoted']);
    expect(h.logs.some(line => line.includes('owner_lapsed promoted_to_consumer') && line.includes('stopped and no successor registered within 30 s'))).toBe(true);
    await h.consumer.stop();
  });
  test('GST-4230: a process held by the operator pause never promotes, whatever happened to its owner; it promotes once the pause clears', async () => {
    let clock = 1_000_000;
    let rows: ListedConsumer[] = [row()];
    let pause: string | null = 'Paused by the operator: upgrading';
    const h = harness({ rows: () => rows, now: () => clock, held: () => pause, kind: 'autopilot' });
    h.consumer.start();
    await h.consumer.probeTick();
    expect(h.consumer.mode).toBe('waiter_only');
    // A clean stop past its grace, then a lapsed row: still deferring, one log line for the whole hold.
    rows = [];
    await h.consumer.probeTick();
    clock += OWNER_RESTART_GRACE_MS;
    await h.consumer.probeTick();
    rows = [row({ renewed_age_ms: CONSUMER_LAPSED_MS })];
    await h.consumer.probeTick(); await h.consumer.probeTick();
    expect(h.consumer.mode).toBe('waiter_only');
    expect(h.consumer.electedOwner()).toBeNull();
    expect(h.made).toHaveLength(0);
    expect(h.fake.heartbeatModes()).toEqual([]);
    expect(h.logs.filter(line => line.includes('reason=held_by_pause'))).toHaveLength(1);
    expect(h.logs.find(line => line.includes('reason=held_by_pause'))).toContain('upgrading');
    pause = null;
    await h.consumer.probeTick();
    expect(h.consumer.mode).toBe('promoted');
    expect(h.made).toHaveLength(1);
    await h.consumer.stop();
  });
  test('GST-4230: a held process that starts with no live owner claims nothing; a serve that comes up is adopted, and with none it promotes once the pause clears', async () => {
    let rows: ListedConsumer[] = [];
    let pause: string | null = 'Paused by the operator';
    const h = harness({ rows: () => rows, held: () => pause, kind: 'autopilot' });
    h.consumer.start();
    await h.consumer.probeTick(); await h.consumer.probeTick();
    expect(h.consumer.mode).toBe('waiter_only');
    expect(h.consumer.electedOwner()).toBeNull();
    expect(h.made).toHaveLength(0);
    expect(h.fake.heartbeatModes()).toEqual([]);
    expect(h.logs.filter(line => line.includes('reason=held_by_pause'))).toHaveLength(1);
    rows = [row()];
    await h.consumer.probeTick();
    expect(h.consumer.electedOwner()?.pid).toBe(4242);
    expect(h.made).toHaveLength(0);
    // Without a serve, clearing the pause promotes (never full), so a serve that returns later takes the writes back.
    const g = harness({ rows: () => [], held: () => pause, kind: 'autopilot' });
    g.consumer.start();
    await g.consumer.probeTick();
    expect(g.consumer.mode).toBe('waiter_only');
    pause = null;
    await g.consumer.probeTick();
    expect(g.consumer.mode).toBe('promoted');
    await h.consumer.stop(); await g.consumer.stop();
  });
  test('GST-4230: a held process whose probe fails or times out claims nothing, and takes the probe fallback once the pause clears', async () => {
    let pause: string | null = 'Paused by the operator';
    const failing = harness({ rows: () => { throw new Error('relation "persistence_consumers" does not exist'); }, held: () => pause, kind: 'autopilot' });
    failing.consumer.start();
    await failing.consumer.probeTick(); await failing.consumer.probeTick();
    expect(failing.consumer.mode).toBe('probing');
    expect(failing.made).toHaveLength(0);
    expect(failing.fake.heartbeatModes()).toEqual([]);
    expect(failing.logs.filter(line => line.includes('reason=held_by_pause'))).toHaveLength(1);
    expect(failing.logs.some(line => line.includes('reason=probe_failed'))).toBe(false);
    const slow = harness({ rows: () => new Promise<ListedConsumer[]>(() => {}), held: () => pause, kind: 'autopilot' });
    slow.consumer.start();
    for (let i = 0; i < PROBE_TIMEOUT_MISSES + 1; i++) await slow.consumer.probeTick();
    expect(slow.consumer.mode).toBe('probing');
    expect(slow.made).toHaveLength(0);
    expect(slow.logs.filter(line => line.includes('reason=held_by_pause'))).toHaveLength(1);
    expect(slow.logs.some(line => line.includes('reason=probe_timeout'))).toBe(false);
    // The pause clears while the database still cannot answer: both start full, as an unpaused process would have.
    pause = null;
    await failing.consumer.probeTick();
    expect(failing.consumer.mode).toBe('full');
    expect(failing.logs.filter(line => line.includes('reason=probe_failed'))).toHaveLength(1);
    await slow.consumer.probeTick();
    expect(slow.consumer.mode).toBe('full');
    expect(slow.logs.filter(line => line.includes('reason=probe_timeout'))).toHaveLength(1);
    await failing.consumer.stop(); await slow.consumer.stop();
  });
  test('a stale owner (30-60 s) keeps its waiter; a live replacement owner is adopted without a promotion', async () => {
    let rows: ListedConsumer[] = [row()];
    const h = harness({ rows: () => rows });
    h.consumer.start();
    await h.consumer.probeTick();
    rows = [row({ renewed_age_ms: 45_000 })];
    await h.consumer.probeTick();
    expect(h.consumer.mode).toBe('waiter_only');
    rows = [row({ renewed_age_ms: 45_000 }), row({ pid: 7, nonce: 'n7', kind: 'mcp' })];
    await h.consumer.probeTick();
    expect(h.consumer.mode).toBe('waiter_only');
    rows = [row({ pid: 7, nonce: 'n7', kind: 'mcp' })];
    await h.consumer.probeTick();
    expect(h.consumer.mode).toBe('waiter_only');
    expect(h.consumer.electedOwner()?.pid).toBe(7);
    expect(h.made).toHaveLength(0);
    await h.consumer.stop();
  });
  test('a promoted consumer drains back after three healthy ticks of a full owner, then defers again; a promoted peer never drains it back', async () => {
    let rows: ListedConsumer[] = [row()];
    const h = harness({ rows: () => rows });
    h.consumer.start();
    await h.consumer.probeTick();
    rows = [row({ renewed_age_ms: CONSUMER_LAPSED_MS })];
    await h.consumer.probeTick();
    expect(h.consumer.mode).toBe('promoted');
    // Another waiter that promoted at the same time is not an elected owner: both stay promoted (doctor names the overlap).
    rows = [row({ mode: 'promoted', kind: 'sync', pid: 8, nonce: 'n8' })];
    for (let i = 0; i < DRAIN_BACK_HEALTHY_TICKS + 1; i++) await h.consumer.probeTick();
    expect(h.consumer.mode).toBe('promoted');
    expect(h.made[0]!.calls).not.toContain('stop');
    // The elected owner recovers: two healthy ticks are not enough, the third drains back; in-flight work finishes through stop().
    rows = [row()];
    await h.consumer.probeTick(); await h.consumer.probeTick();
    expect(h.consumer.mode).toBe('promoted');
    await h.consumer.probeTick();
    expect(h.consumer.mode).toBe('waiter_only');
    expect(h.made[0]!.calls).toContain('stop');
    expect(h.consumer.electedOwner()?.pid).toBe(4242);
    // A heartbeat outage resets the count: healthy, unhealthy, healthy ticks do not add up.
    rows = [row({ renewed_age_ms: CONSUMER_LAPSED_MS })];
    await h.consumer.probeTick();
    expect(h.consumer.mode).toBe('promoted');
    expect(h.made).toHaveLength(2);
    rows = [row()]; await h.consumer.probeTick(); await h.consumer.probeTick();
    rows = [row({ renewed_age_ms: CONSUMER_LAPSED_MS })]; await h.consumer.probeTick();
    rows = [row()]; await h.consumer.probeTick(); await h.consumer.probeTick();
    expect(h.consumer.mode).toBe('promoted');
    await h.consumer.probeTick();
    expect(h.consumer.mode).toBe('waiter_only');
    await h.consumer.stop();
    expect(h.fake.heartbeatModes()).toEqual(['promoted', 'promoted']);
    expect(h.fake.statements.filter(s => s.sql.startsWith('DELETE FROM persistence_consumers'))).toHaveLength(2);
  });
  test('stop() during an unanswered probe returns cleanly and the late answer is dropped', async () => {
    const pending = Promise.withResolvers<ListedConsumer[]>();
    const h = harness({ rows: () => pending.promise });
    h.consumer.start();
    const tick = h.consumer.probeTick();
    const stopped = h.consumer.stop();
    pending.resolve([]);
    await tick;
    await stopped;
    expect(h.consumer.mode).toBe('probing');
    expect(h.made).toHaveLength(0);
    expect(h.fake.statements).toEqual([]);
  });
  test('the forced own-consumer flag: full at start, and a waiter already made promotes to full (never drains back)', async () => {
    let rows: ListedConsumer[] = [row()];
    const waiter = harness({ rows: () => rows });
    waiter.consumer.start();
    await waiter.consumer.probeTick();
    expect(waiter.consumer.mode).toBe('waiter_only');
    forceOwnConsumer('no_delegate');
    await waiter.consumer.probeTick();
    expect(waiter.consumer.mode).toBe('full');
    for (let i = 0; i < DRAIN_BACK_HEALTHY_TICKS + 1; i++) await waiter.consumer.probeTick();
    expect(waiter.consumer.mode).toBe('full');
    expect(waiter.made[0]!.calls).not.toContain('stop');
    await waiter.consumer.stop();
    const forced = harness({ rows: () => [row()] });
    forced.consumer.start();
    expect(forced.consumer.mode).toBe('full');
    await forced.consumer.stop();
  });
  test('#6543: a forced consumer logs two_consumers_on_host once when a live serve of this host consumes beside it, and nothing when none does', async () => {
    forceOwnConsumer('opted_out');
    const beside = harness({ kind: 'sync', rows: () => [row({ kind: 'serve', pid: 4242 })] });
    beside.consumer.start();
    await beside.consumer.stop();
    expect(beside.consumer.mode).toBe('full');
    expect(beside.logs.filter(line => line.includes('reason=two_consumers_on_host'))).toEqual([
      'phase=consumer_probe reason=two_consumers_on_host message="this sync process consumes beside serve pid 4242 on this host (forced:opted_out); both claim writes until one exits"']);
    const alone = harness({ kind: 'sync', rows: () => [row({ kind: 'serve', renewed_age_ms: CONSUMER_LAPSED_MS + 1 }), row({ kind: 'jobs', pid: 7 })] });
    alone.consumer.start();
    await alone.consumer.stop();
    expect(alone.logs.filter(line => line.includes('two_consumers_on_host'))).toEqual([]);
  });
  test('promote() turns a waiter into a full consumer in place', async () => {
    const h = harness({ rows: () => [row()] });
    h.consumer.start();
    await h.consumer.probeTick();
    await h.consumer.promote('skew_fallback');
    expect(h.consumer.mode).toBe('full');
    expect(h.made).toHaveLength(1);
    await h.consumer.stop();
  });
  test('a probe the database cannot answer: full with one log line; a probe that times out stays probing until the third miss', async () => {
    const failing = harness({ rows: () => { throw new Error('relation "persistence_consumers" does not exist'); } });
    failing.consumer.start();
    await failing.consumer.probeTick();
    expect(failing.consumer.mode).toBe('full');
    expect(failing.logs.filter(line => line.includes('reason=probe_failed'))).toHaveLength(1);
    await failing.consumer.stop();
    const slow = harness({ rows: () => new Promise<ListedConsumer[]>(() => {}) });
    slow.consumer.start();
    for (let i = 1; i < PROBE_TIMEOUT_MISSES; i++) { await slow.consumer.probeTick(); expect(slow.consumer.mode).toBe('probing'); }
    await slow.consumer.probeTick();
    expect(slow.consumer.mode).toBe('full');
    expect(slow.logs.filter(line => line.includes('reason=probe_timeout'))).toHaveLength(1);
    await slow.consumer.stop();
  });
  test('tick() forwards to the full consumer once one exists', async () => {
    const h = harness({ switchOn: false });
    h.consumer.start();
    await h.consumer.tick();
    await h.consumer.tick(true);
    expect(h.made[0]!.calls).toEqual(['start', 'tick']);
    h.consumer.wake(true);
    expect(h.made[0]!.calls).toContain('wake:true');
    expect(h.consumer.status()).toMatchObject({ from_inner: true, consumer_election: { mode: 'full' } });
    await h.consumer.stop();
  });
  test('GST-6422: transient session-cap rejection on initial probe retries and settles to waiter_only once a healthy serve answers', async () => {
    const capErrors = [
      Object.assign(new Error('MaxClientsInSessionMode: max clients reached - in Session mode max clients are limited to pool_size'), { code: 'XX000' }),
      Object.assign(new Error('sorry, too many clients already'), { code: '53300' }),
    ];
    for (const [label, failOn] of [['readConsumers', 'rows'], ['singleConsumer', 'switch']] as const) {
      let attempts = 0;
      const h = harness({
        singleConsumer: async () => {
          if (failOn === 'switch' && attempts < PROBE_TIMEOUT_MISSES - 1) throw capErrors[attempts++]!;
          return true;
        },
        rows: () => {
          if (failOn === 'rows' && attempts < PROBE_TIMEOUT_MISSES - 1) throw capErrors[attempts++]!;
          return [row()];
        },
      });
      h.consumer.start();
      for (let i = 1; i < PROBE_TIMEOUT_MISSES; i++) {
        await h.consumer.probeTick();
        expect(h.consumer.mode, `${label} miss ${i}`).toBe('probing');
        expect(h.made).toHaveLength(0);
        expect(h.fake.heartbeatModes()).toEqual([]);
      }
      await h.consumer.probeTick();
      expect(h.consumer.mode).toBe('waiter_only');
      expect(h.consumer.electedOwner()?.pid).toBe(4242);
      expect(h.made).toHaveLength(0);
      expect(h.fake.heartbeatModes()).toEqual([]);
      expect(h.logs.some(line => line.includes('reason=probe_failed'))).toBe(false);
      await h.consumer.stop();
    }
  });
  test('GST-6422: a probing retry honors single_consumer turning off after a capped row read', async () => {
    let enabled = true;
    let switches = 0;
    let reads = 0;
    const h = harness({
      singleConsumer: () => { switches++; return enabled; },
      rows: () => {
        if (++reads === 1) throw Object.assign(new Error('sorry, too many clients already'), { code: '53300' });
        return [row()];
      },
    });
    h.consumer.start();
    await h.consumer.probeTick();
    expect(h.consumer.mode).toBe('probing');
    enabled = false;
    await h.consumer.probeTick();
    expect(h.consumer.mode).toBe('full');
    expect(switches).toBe(2);
    expect(reads).toBe(1);
    expect(h.fake.heartbeatModes()).toEqual(['full']);
    await h.consumer.stop();
  });
  for (const [order, peerSeen] of [['serve first', true], ['peer first', true], ['peer first', false]] as const) {
    test(`GST-6422: a promoted peer cannot mask a recovered serve (${order}, ${peerSeen ? 'peer already seen' : 'directly after cap promotion'})`, async () => {
      const peer = row({ kind: 'sync', mode: 'promoted', pid: 8, nonce: 'n8' });
      const serve = row();
      let rows = [peer];
      const h = await capPromoted(() => rows);
      if (peerSeen) await h.consumer.probeTick();
      rows = order === 'serve first' ? [serve, peer] : [peer, serve];
      for (let i = 1; i <= DRAIN_BACK_HEALTHY_TICKS; i++) {
        await h.consumer.probeTick();
        expect(h.consumer.mode).toBe(i < DRAIN_BACK_HEALTHY_TICKS ? 'promoted' : 'waiter_only');
      }
      expect(h.consumer.electedOwner()).toMatchObject({ pid: serve.pid, nonce: serve.nonce, mode: 'full' });
      expect(h.made[0]!.calls).toEqual(['start', 'stop']);
      await h.consumer.stop();
    });
  }
  test('GST-6422: both cap-promoted workers drain back when serve returns alongside both heartbeats', async () => {
    const original = consumerIdentity();
    const rows: ListedConsumer[] = [];
    const a = await capPromoted(() => rows);
    const second = resetConsumerIdentityForTest({ pid: original.pid + 1, nonce: 'worker-b' });
    const b = await capPromoted(() => rows, 'sync').finally(() => resetConsumerIdentityForTest(original));
    rows.push(row({ pid: original.pid, nonce: original.nonce, kind: 'jobs', mode: a.consumer.mode }),
      row({ pid: second.pid, nonce: second.nonce, kind: 'sync', mode: b.consumer.mode }));
    const tickBoth = () => Promise.all([a.consumer.probeTick(), b.consumer.probeTick()]);
    await tickBoth();
    expect([a.consumer.mode, b.consumer.mode]).toEqual(['promoted', 'promoted']);
    rows.push(row());
    for (let i = 1; i < DRAIN_BACK_HEALTHY_TICKS; i++) {
      await tickBoth();
      expect([a.consumer.mode, b.consumer.mode]).toEqual(['promoted', 'promoted']);
    }
    await tickBoth();
    expect([a.consumer.mode, b.consumer.mode]).toEqual(['waiter_only', 'waiter_only']);
    for (const h of [a, b]) {
      expect(h.consumer.electedOwner()?.kind).toBe('serve');
      expect(h.made[0]!.calls).toEqual(['start', 'stop']);
      await h.consumer.stop();
    }
  });
  test('GST-6422: a stale but not lapsed full owner resets the drain-back streak', async () => {
    let owner = row({ renewed_age_ms: 25_000 });
    const h = await capPromoted(() => [owner]);
    await h.consumer.probeTick();
    for (const renewed_age_ms of [34_000, 39_000]) {
      owner = row({ renewed_age_ms, liveness: 'stale' });
      await h.consumer.probeTick();
      expect(h.consumer.mode).toBe('promoted');
    }
    owner = row();
    for (let i = 1; i <= DRAIN_BACK_HEALTHY_TICKS; i++) {
      await h.consumer.probeTick();
      expect(h.consumer.mode).toBe(i < DRAIN_BACK_HEALTHY_TICKS ? 'promoted' : 'waiter_only');
    }
    await h.consumer.stop();
  });
  test('GST-6422: a replacement serve needs its own three live ticks even when the pid is reused', async () => {
    const first = row();
    const replacement = row({ nonce: 'new-serve' });
    let rows = [first];
    const h = await capPromoted(() => rows);
    await h.consumer.probeTick();
    await h.consumer.probeTick();
    rows = [replacement];
    await h.consumer.probeTick();
    expect(h.consumer.mode).toBe('promoted');
    expect(h.consumer.electedOwner()?.nonce).toBe(replacement.nonce);
    rows = [row({ pid: 9, nonce: 'another-live-owner' }), replacement];
    await h.consumer.probeTick();
    expect(h.consumer.mode).toBe('promoted');
    await h.consumer.probeTick();
    expect(h.consumer.mode).toBe('waiter_only');
    expect(h.consumer.electedOwner()?.nonce).toBe(replacement.nonce);
    await h.consumer.stop();
  });
  test('GST-6422: sustained session-cap rejection promotes after bounded misses and drains back after three consecutive healthy serve ticks', async () => {
    const capErr = Object.assign(new Error('MaxClientsInSessionMode: max clients reached - in Session mode max clients are limited to pool_size'), { code: 'XX000' });
    let phase: 'capped' | 'peer' | 'healthy' = 'capped';
    const h = harness({
      rows: () => {
        if (phase === 'capped') throw capErr;
        if (phase === 'peer') return [row({ mode: 'promoted', kind: 'sync', pid: 8, nonce: 'n8' })];
        return [row()];
      },
    });
    h.consumer.start();
    for (let i = 1; i < PROBE_TIMEOUT_MISSES; i++) {
      await h.consumer.probeTick();
      expect(h.consumer.mode).toBe('probing');
      expect(h.made).toHaveLength(0);
    }
    await h.consumer.probeTick();
    expect(h.consumer.mode).toBe('promoted');
    expect(h.made).toHaveLength(1);
    expect(h.made[0]!.calls).toEqual(['start']);
    expect(h.fake.heartbeatModes()).toEqual(['promoted']);
    expect(h.logs.filter(line => line.includes('reason=probe_failed') && line.includes('cause=pool_exhausted'))).toHaveLength(1);
    // Another promoted peer never drains this consumer back.
    phase = 'peer';
    for (let i = 0; i < DRAIN_BACK_HEALTHY_TICKS + 1; i++) await h.consumer.probeTick();
    expect(h.consumer.mode).toBe('promoted');
    expect(h.made[0]!.calls).not.toContain('stop');
    // A cap error mid-recovery resets the consecutive healthy streak.
    phase = 'healthy';
    await h.consumer.probeTick();
    await h.consumer.probeTick();
    expect(h.consumer.mode).toBe('promoted');
    phase = 'capped';
    await h.consumer.probeTick();
    expect(h.consumer.mode).toBe('promoted');
    phase = 'healthy';
    await h.consumer.probeTick();
    await h.consumer.probeTick();
    expect(h.consumer.mode).toBe('promoted');
    await h.consumer.probeTick();
    expect(h.consumer.mode).toBe('waiter_only');
    expect(h.made[0]!.calls).toContain('stop');
    expect(h.consumer.electedOwner()?.pid).toBe(4242);
    expect(h.logs.filter(line => line.includes('reason=drained_back'))).toHaveLength(1);
    expect(h.fake.statements.filter(s => s.sql.startsWith('DELETE FROM persistence_consumers'))).toHaveLength(1);
    await h.consumer.stop();
  });
  test('GST-6422: absent owner keeps liveness after brief or sustained session-cap rejection, and drains back if serve later arrives', async () => {
    const capErr = Object.assign(new Error('MaxClientsInSessionMode: max clients reached - in Session mode max clients are limited to pool_size'), { code: 'XX000' });
    // Brief spike followed by absent owner -> full immediately on the recovered tick.
    let briefCapped = true;
    const brief = harness({ rows: () => { if (briefCapped) { briefCapped = false; throw capErr; } return []; } });
    brief.consumer.start();
    await brief.consumer.probeTick();
    expect(brief.consumer.mode).toBe('probing');
    await brief.consumer.probeTick();
    expect(brief.consumer.mode).toBe('full');
    expect(brief.made).toHaveLength(1);
    expect(brief.fake.heartbeatModes()).toEqual(['full']);
    await brief.consumer.stop();

    // Sustained spike followed by absent owner -> promoted keeps consuming; drains back only if a full serve later boots.
    let state: 'capped' | 'absent' | 'serve' = 'capped';
    const sustained = harness({
      rows: () => {
        if (state === 'capped') throw capErr;
        if (state === 'absent') return [];
        return [row()];
      },
    });
    sustained.consumer.start();
    for (let i = 0; i < PROBE_TIMEOUT_MISSES; i++) await sustained.consumer.probeTick();
    expect(sustained.consumer.mode).toBe('promoted');
    expect(sustained.made).toHaveLength(1);
    state = 'absent';
    for (let i = 0; i < DRAIN_BACK_HEALTHY_TICKS + 2; i++) await sustained.consumer.probeTick();
    expect(sustained.consumer.mode).toBe('promoted');
    expect(sustained.made[0]!.calls).not.toContain('stop');
    // Once a full serve comes online and stays healthy, the promoted worker converges to waiter_only.
    state = 'serve';
    for (let i = 0; i < DRAIN_BACK_HEALTHY_TICKS; i++) await sustained.consumer.probeTick();
    expect(sustained.consumer.mode).toBe('waiter_only');
    expect(sustained.made[0]!.calls).toContain('stop');
    await sustained.consumer.stop();
  });
  test('GST-6422: preserves single_consumer=false, schema/permission refusals, pause holds, shutdown, and mixed timeout+cap bounds', async () => {
    const capErr = Object.assign(new Error('MaxClientsInSessionMode: max clients reached - in Session mode max clients are limited to pool_size'), { code: 'XX000' });
    // single_consumer=false discovered after switch reads suffered sustained cap rejection: upgrades to full in place, never drains back.
    let switchCapped = true;
    const switchOff = harness({
      singleConsumer: async () => { if (switchCapped) throw capErr; return false; },
      rows: () => [row()],
    });
    switchOff.consumer.start();
    for (let i = 0; i < PROBE_TIMEOUT_MISSES; i++) await switchOff.consumer.probeTick();
    expect(switchOff.consumer.mode).toBe('promoted');
    expect(switchOff.made).toHaveLength(1);
    switchCapped = false;
    await switchOff.consumer.probeTick();
    expect(switchOff.consumer.mode).toBe('full');
    expect(switchOff.made).toHaveLength(1);
    for (let i = 0; i < DRAIN_BACK_HEALTHY_TICKS + 1; i++) await switchOff.consumer.probeTick();
    expect(switchOff.consumer.mode).toBe('full');
    expect(switchOff.made[0]!.calls).not.toContain('stop');
    await switchOff.consumer.stop();

    // Non-cap permission refusal still enters full on tick 1.
    const refused = harness({ rows: () => { throw Object.assign(new Error('permission denied for table persistence_consumers'), { code: '42501' }); } });
    refused.consumer.start();
    await refused.consumer.probeTick();
    expect(refused.consumer.mode).toBe('full');
    expect(refused.logs.filter(line => line.includes('reason=probe_failed'))).toHaveLength(1);
    await refused.consumer.stop();

    // Held (paused) process never promotes on sustained cap rejection; once unpaused while still capped, promotes and later drains back.
    let pause: string | null = 'Paused by the operator';
    let heldCapped = true;
    const paused = harness({ rows: () => { if (heldCapped) throw capErr; return [row()]; }, held: () => pause, kind: 'autopilot' });
    paused.consumer.start();
    for (let i = 0; i < PROBE_TIMEOUT_MISSES + 1; i++) await paused.consumer.probeTick();
    expect(paused.consumer.mode).toBe('probing');
    expect(paused.made).toHaveLength(0);
    expect(paused.logs.filter(line => line.includes('reason=held_by_pause'))).toHaveLength(1);
    pause = null;
    await paused.consumer.probeTick();
    expect(paused.consumer.mode).toBe('promoted');
    heldCapped = false;
    for (let i = 0; i < DRAIN_BACK_HEALTHY_TICKS; i++) await paused.consumer.probeTick();
    expect(paused.consumer.mode).toBe('waiter_only');
    await paused.consumer.stop();

    // Shutdown (stop) during cap retry wait or in-flight cap rejection leaves zero consumers and zero statements.
    const inFlight = Promise.withResolvers<ListedConsumer[]>();
    const readEntered = Promise.withResolvers<void>();
    let stopTick = 0;
    const stopping = harness({ rows: () => {
      if (++stopTick === 1) throw capErr;
      readEntered.resolve();
      return inFlight.promise;
    } });
    stopping.consumer.start();
    await stopping.consumer.probeTick();
    expect(stopping.consumer.mode).toBe('probing');
    const tick2 = stopping.consumer.probeTick();
    await readEntered.promise;
    const stopDone = stopping.consumer.stop();
    inFlight.reject(capErr);
    await tick2;
    await stopDone;
    expect(stopping.consumer.mode).toBe('probing');
    expect(stopping.made).toHaveLength(0);
    expect(stopping.fake.statements).toEqual([]);

    // Mixed cap misses + timeout stays bounded at PROBE_TIMEOUT_MISSES and promotes (drains back once healthy serve returns).
    let mixedTick = 0;
    const mixed = harness({
      rows: () => {
        mixedTick++;
        if (mixedTick < PROBE_TIMEOUT_MISSES) throw capErr;
        if (mixedTick === PROBE_TIMEOUT_MISSES) return new Promise<ListedConsumer[]>(() => {});
        return [row()];
      },
    });
    mixed.consumer.start();
    for (let i = 1; i < PROBE_TIMEOUT_MISSES; i++) {
      await mixed.consumer.probeTick();
      expect(mixed.consumer.mode).toBe('probing');
    }
    await mixed.consumer.probeTick();
    expect(mixed.consumer.mode).toBe('promoted');
    for (let i = 0; i < DRAIN_BACK_HEALTHY_TICKS; i++) await mixed.consumer.probeTick();
    expect(mixed.consumer.mode).toBe('waiter_only');
    await mixed.consumer.stop();

    // Forced own-consumer while promoted upgrades to full in place and never drains back.
    let fpCapped = true;
    const fp = harness({ rows: () => { if (fpCapped) throw capErr; return [row()]; } });
    fp.consumer.start();
    for (let i = 0; i < PROBE_TIMEOUT_MISSES; i++) await fp.consumer.probeTick();
    expect(fp.consumer.mode).toBe('promoted');
    fpCapped = false;
    forceOwnConsumer('no_delegate');
    await fp.consumer.probeTick();
    expect(fp.consumer.mode).toBe('full');
    expect(fp.made).toHaveLength(1);
    for (let i = 0; i < DRAIN_BACK_HEALTHY_TICKS + 1; i++) await fp.consumer.probeTick();
    expect(fp.consumer.mode).toBe('full');
    expect(fp.made[0]!.calls).not.toContain('stop');
    await fp.consumer.stop();
  });
  test('GST-6422: wrapper builds one inner consumer and drainBack awaits its stop() before deferring', async () => {
    // This in-memory queue models settlement, not database claim or token fencing.
    const capErr = Object.assign(new Error('MaxClientsInSessionMode: max clients reached - in Session mode max clients are limited to pool_size'), { code: 'XX000' });
    type ItemState = 'queued' | 'running' | 'committed';
    interface Item { id: string; state: ItemState; owner: string | null; executions: number }
    const queue = new Map<string, Item>([
      ['w1', { id: 'w1', state: 'queued', owner: null, executions: 0 }],
      ['w2', { id: 'w2', state: 'queued', owner: null, executions: 0 }],
      ['w3', { id: 'w3', state: 'queued', owner: null, executions: 0 }],
    ]);
    let dbCapped = true;
    const claim = (id: string, claimant: string): Item | null => {
      if (dbCapped) throw capErr;
      const item = queue.get(id);
      if (!item || item.state !== 'queued') return null;
      item.state = 'running';
      item.owner = claimant;
      return item;
    };
    const commit = (item: Item, claimant: string) => {
      if (item.state !== 'running' || item.owner !== claimant) throw new Error('fenced');
      item.executions++;
      item.state = 'committed';
    };

    // Part 1: brief cap rejection -> waiter_only; item stays queued while capped, then serve alone executes w1 once.
    const brief = harness({ rows: () => { if (dbCapped) throw capErr; return [row()]; } });
    brief.consumer.start();
    await brief.consumer.probeTick();
    expect(brief.consumer.mode).toBe('probing');
    expect(() => claim('w1', 'serve')).toThrow(capErr);
    expect(queue.get('w1')!.state).toBe('queued');
    expect(queue.get('w1')!.executions).toBe(0);
    dbCapped = false;
    await brief.consumer.probeTick();
    expect(brief.consumer.mode).toBe('waiter_only');
    expect(brief.made).toHaveLength(0);
    const w1 = claim('w1', 'serve');
    expect(w1).not.toBeNull();
    commit(w1!, 'serve');
    expect(queue.get('w1')).toMatchObject({ state: 'committed', owner: 'serve', executions: 1 });
    await brief.consumer.stop();

    // Part 2: sustained cap rejection -> promoted -> in-flight w2 settles before drainBack completes -> serve alone executes w3.
    dbCapped = true;
    const inFlightCommit = Promise.withResolvers<void>();
    const stopEntered = Promise.withResolvers<void>();
    let inFlightItem: Item | null = null;
    let workerStopping = false;
    const promoted = harness({
      rows: () => { if (dbCapped) throw capErr; return [row()]; },
      makeStub: () => {
        const calls: string[] = [];
        const stub = {
          start() { calls.push('start'); workerStopping = false; },
          async stop() {
            calls.push('stop');
            workerStopping = true;
            stopEntered.resolve();
            if (inFlightItem) {
              await inFlightCommit.promise;
              commit(inFlightItem, 'worker');
              inFlightItem = null;
            }
          },
          wake(own?: boolean) { calls.push(`wake:${own ?? false}`); },
          async tick() {
            calls.push('tick');
            if (workerStopping || inFlightItem) return;
            inFlightItem = claim('w2', 'worker') ?? claim('w3', 'worker');
          },
          holds: (id: string) => inFlightItem?.id === id,
          foregroundCompletions: () => 0,
          async onLane() { return LANE_BUSY; },
          restartRequired: () => false,
          oldestRootBarrierAgeMs: () => null,
          status: () => ({ accepting: !workerStopping, active_preparations: inFlightItem ? 1 : 0, active_worktrees: 0, restart_required: false, from_inner: true }),
        };
        return { consumer: stub as unknown as PersistenceConsumer, calls };
      },
    });
    promoted.consumer.start();
    for (let i = 0; i < PROBE_TIMEOUT_MISSES; i++) await promoted.consumer.probeTick();
    expect(promoted.consumer.mode).toBe('promoted');
    expect(promoted.made).toHaveLength(1);
    // Concurrent wake/probe never constructs a second inner consumer.
    promoted.consumer.wake(true);
    dbCapped = false;
    await promoted.consumer.tick();
    expect(promoted.made).toHaveLength(1);
    expect(queue.get('w2')).toMatchObject({ state: 'running', owner: 'worker', executions: 0 });
    expect(promoted.consumer.holds('w2')).toBe(true);
    // The stub queue still marks w2 as held by the worker.
    expect(claim('w2', 'serve')).toBeNull();
    // Three healthy serve ticks trigger drainBack; drainBack waits for in-flight w2 to commit before deferring.
    await promoted.consumer.probeTick();
    await promoted.consumer.probeTick();
    const draining = promoted.consumer.probeTick();
    await stopEntered.promise;
    // Give the fake heartbeat's already-resolved statements time to finish if drainBack skipped the await.
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(promoted.consumer.probeTick()).toBe(draining);
    expect(queue.get('w2')).toMatchObject({ state: 'running', executions: 0 });
    expect(promoted.consumer.mode).toBe('promoted');
    inFlightCommit.resolve();
    await draining;
    expect(promoted.consumer.mode).toBe('waiter_only');
    expect(promoted.made).toHaveLength(1);
    expect(queue.get('w2')).toMatchObject({ state: 'committed', owner: 'worker', executions: 1 });
    // After drainBack, worker claims nothing new (w3 is handled exclusively by serve).
    promoted.consumer.wake(true);
    expect(queue.get('w3')).toMatchObject({ state: 'queued', executions: 0 });
    const w3 = claim('w3', 'serve');
    expect(w3).not.toBeNull();
    commit(w3!, 'serve');
    expect([...queue.values()].map(i => ({ id: i.id, state: i.state, executions: i.executions }))).toEqual([
      { id: 'w1', state: 'committed', executions: 1 },
      { id: 'w2', state: 'committed', executions: 1 },
      { id: 'w3', state: 'committed', executions: 1 },
    ]);
    await promoted.consumer.stop();
  });
});
