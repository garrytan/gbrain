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
import { DRAIN_BACK_HEALTHY_TICKS, electOwner, forceOwnConsumer, OWNER_RESTART_GRACE_MS, ownerSocketRole, PROBE_TIMEOUT_MISSES, resetOwnConsumerForTest, WaiterOnlyConsumer } from '../src/core/persistence/consumer-election.ts';
import { CONSUMER_CAPABILITIES, CONSUMER_LAPSED_MS, CONSUMER_LIVE_MS, consumerIdentity, type ListedConsumer } from '../src/core/persistence/consumer-heartbeat.ts';
import { RENEW_CONSUMER_SQL } from '../src/core/engine-sql/persistence-claims.ts';
import { consumerRowsThroughRaw } from './helpers/consumer-rows-through-raw.ts';

const CEILING = 600_000;

function fakeEngine(kind: 'postgres' | 'pglite' = 'postgres') {
  const statements: Array<{ sql: string; params: unknown[] }> = [];
  const engine = { kind, executeRaw: async (sql: string, params: unknown[] = []) => { statements.push({ sql, params }); return []; },
    executeRawDirect: async (sql: string, params: unknown[] = []) => { statements.push({ sql, params }); return []; } } as unknown as BrainEngine;
  Object.assign(engine, consumerRowsThroughRaw(engine as never));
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

function harness(opts: { rows?: () => ListedConsumer[] | Promise<ListedConsumer[]>; switchOn?: boolean; kind?: string; engineKind?: 'postgres' | 'pglite'; held?: () => string | null; now?: () => number } = {}) {
  const fake = fakeEngine(opts.engineKind);
  const made: ReturnType<typeof stubConsumer>[] = [];
  const logs: string[] = [];
  const consumer = new WaiterOnlyConsumer(fake.engine, { engine: 'postgres' }, () => { const stub = stubConsumer(); made.push(stub); return stub.consumer; },
    { kind: opts.kind ?? 'jobs', hostId: 'h', pollMs: 1_000_000, idleMaxMs: 1_000_000, phaseMs: 200, readConsumers: async () => opts.rows ? opts.rows() : [],
      singleConsumer: async () => opts.switchOn ?? true, ceilingMs: async () => CEILING, heartbeatEveryMs: 1_000_000, log: line => logs.push(line), held: opts.held, now: opts.now });
  return { consumer, made, logs, fake };
}

afterEach(() => resetOwnConsumerForTest());

test('the renewed consumer row advertises exactly CONSUMER_CAPABILITIES', () => {
  expect(RENEW_CONSUMER_SQL).toContain(`ARRAY[${CONSUMER_CAPABILITIES.map((c) => `'${c}'`).join(',')}]::text[]`);
});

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
});

describe('the Rust owner-role rule and a client of a brain server', () => {
  // A client of a brain server (multi-user trunk, served/engine.ts) never elects, so its ownerRole is null for good. Read as
  // mid-election, its consumer backed off forever and every write it admitted stayed queued (`write_pending`): 38 files of the
  // served parity set at sync 25. It has no owner socket, so the owner-role rule is not its rule.
  const rustEngine = (over: Record<string, unknown>) => {
    const fake = fakeEngine();
    Object.assign(fake.engine, { kind: 'rust' }, over);
    return fake.engine;
  };
  const start = (engine: BrainEngine) => {
    const made: ReturnType<typeof stubConsumer>[] = [];
    const consumer = new WaiterOnlyConsumer(engine, { engine: 'rust' } as never, () => { const stub = stubConsumer(); made.push(stub); return stub.consumer; },
      { kind: 'cli', hostId: 'h', pollMs: 1_000_000, idleMaxMs: 1_000_000, phaseMs: 200, readConsumers: async () => { throw new Error('never read'); },
        singleConsumer: async () => true, ceilingMs: async () => CEILING, heartbeatEveryMs: 1_000_000, log: () => undefined });
    consumer.start();
    return { consumer, made };
  };
  test('ownerSocketRole: the owner and an owner-socket client keep their role; a brain server client and a SQL engine have none', () => {
    expect(ownerSocketRole(rustEngine({ ownerRole: 'owner', servedClient: false }))).toBe('owner');
    expect(ownerSocketRole(rustEngine({ ownerRole: 'client', servedClient: false }))).toBe('client');
    expect(ownerSocketRole(rustEngine({ ownerRole: null, servedClient: false }))).toBeNull();
    expect(ownerSocketRole(rustEngine({ ownerRole: null, servedClient: true }))).toBeUndefined();
    expect(ownerSocketRole(fakeEngine().engine)).toBeUndefined();
  });
  test('a brain server client runs the full consumer at start; an engine mid-election claims nothing', async () => {
    const served = start(rustEngine({ ownerRole: null, servedClient: true }));
    expect(served.consumer.mode).toBe('full');
    expect(served.made).toHaveLength(1);
    await served.consumer.stop();
    const electing = start(rustEngine({ ownerRole: null, servedClient: false }));
    expect(electing.consumer.mode).toBe('probing');
    expect(electing.made).toHaveLength(0);
    await electing.consumer.stop();
  });
});
