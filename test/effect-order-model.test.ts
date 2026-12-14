/**
 * ORDER-MODEL: the effect worker's claim, settle, re-arm and recovery-scan code against an independent reference state
 * machine (test/helpers/effect-order-oracle.ts), on a controlled microsecond database clock.
 *
 * Clock seam: each SQL arm gets a `public.now()` that reads `public.order_clock`, with `pg_catalog` placed after
 * `public` on the search_path, so every unqualified now() the production statements send reads the fixture instant.
 * Column defaults were bound to the real now() when the schema was made; the fixture writes every time column it reads.
 * Plan seam: index scans are off on both arms, so tie order comes from each statement's ORDER BY and never from the
 * (next_attempt_at,id) index a small table happens to be read through.
 * Limit: this checks each statement's ORDER BY, not the planner's plan choice. With index scans on, the (next_attempt_at,id)
 * index can supply id order and hide an ignored tie (M2 survived).
 * Tokens are compared as labels the oracle mints in claim order; provider work is a manually released promise.
 *
 * PGLite and Postgres must match the oracle step for step. The Rust arm runs no oracle step: the store has no clock
 * seam (no `public.now()` to replace) and no plan seam, so its claim order cannot be held to the oracle's fixture
 * instants (named limit "ORDER-MODEL plan seam"). Its empty pass is pinned instead: it resolves 0 and calls only
 * members the Rust engine serves.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { claimOwner } from '../src/core/persistence/claim-phase.ts';
import type { PersistenceEffect } from '../src/core/persistence/effect-model.ts';
import {
  claimPersistenceEffect, completeEffect, parkEffect, queueLinksReconcile, renewPersistenceEffectClaim, retryBusyEffect, retryEffect,
} from '../src/core/persistence/effect-journal.ts';
import { selectEffectRecoveries } from '../src/core/persistence/effect-recovery-scan.ts';
import { runPersistenceEffects } from '../src/core/persistence/effects.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { EffectOracle, LEASE_US, type EffectView, type OracleState } from './helpers/effect-order-oracle.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { openRustBrain, removeBrainDir, rustArmRequested } from './engine-parity/rust-arm.ts';
import { STORE_MEMBERS } from '../src/core/rust-engine/store-members/index.ts';

/** 2030-01-01T00:00:00Z in microseconds: oracle time 0. */
const T0_US = 1_893_456_000_000_000n;
const HOST = 'e0000000-0000-4000-8000-0000000000a1';
const OTHER_HOST = 'e0000000-0000-4000-8000-0000000000b2';
const SAFE_PLUS = 9_007_199_254_740_993n;
const SELF = (() => { const o = claimOwner(); return `${o.pid}:${o.nonce}:${o.start}`; })();
const DEAD = '999999:deadbeefdeadbeef:1';

function iso(us: bigint): string {
  const abs = T0_US + us;
  const ms = abs / 1000n;
  return `${new Date(Number(ms)).toISOString().slice(0, 23)}${String(abs % 1000n).padStart(3, '0')}Z`;
}

/** A manually released promise: provider or Git work that finishes only when the case says so. */
function deferred(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

interface Arm { name: 'pglite' | 'postgres'; engine: BrainEngine; reset: () => Promise<void>; close: () => Promise<void> }

const CLOCK_SEAM = [
  'CREATE TABLE IF NOT EXISTS public.order_clock(t timestamptz NOT NULL)',
  'CREATE OR REPLACE FUNCTION public.now() RETURNS timestamptz LANGUAGE sql STABLE AS $$SELECT t FROM public.order_clock$$',
];

const PLAN_SEAM = ['enable_indexscan', 'enable_bitmapscan', 'enable_indexonlyscan'];

async function resetJournal(engine: BrainEngine): Promise<void> {
  await engine.executeRaw('DELETE FROM persistence_effects');
  await engine.executeRaw('DELETE FROM persistence_requests');
  await engine.executeRaw('DELETE FROM persistence_worktrees');
  await engine.executeRaw('DELETE FROM public.order_clock');
  await engine.executeRaw('INSERT INTO public.order_clock VALUES($1::text::timestamptz)', [iso(0n)]);
}

const arms: Arm[] = [];
const backends = testBackends();
beforeAll(async () => {
  if (backends.includes('pglite')) arms.push(await openPglite());
  if (backends.includes('postgres')) arms.push(await openPostgres());
}, 180_000);
afterAll(async () => { for (const arm of arms.splice(0)) await arm.close(); }, 60_000);

async function openPglite(): Promise<Arm> {
  const dir = mkdtempSync(join(tmpdir(), 'effect-order-model-'));
  const engine = new PGLiteEngine();
  await engine.connect({ database_path: dir });
  await engine.initSchema();
  for (const sql of CLOCK_SEAM) await engine.executeRaw(sql);
  await engine.executeRaw('SET search_path TO "$user", public, pg_catalog');
  for (const knob of PLAN_SEAM) await engine.executeRaw(`SET ${knob} TO off`);
  return { name: 'pglite', engine, reset: () => resetJournal(engine),
    close: async () => { await disposePersistenceConsumer(engine); await engine.disconnect(); rmSync(dir, { recursive: true, force: true }); } };
}

async function openPostgres(): Promise<Arm> {
  const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
  for (const sql of CLOCK_SEAM) await pg.engine.executeRaw(sql);
  const database = new URL(pg.databaseUrl).pathname.slice(1);
  await pg.engine.executeRaw(`ALTER DATABASE ${database} SET search_path TO "$user", public, pg_catalog`);
  for (const knob of PLAN_SEAM) await pg.engine.executeRaw(`ALTER DATABASE ${database} SET ${knob} TO off`);
  await pg.engine.disconnect();
  const engine = new PostgresEngine();
  await engine.connect({ database_url: pg.databaseUrl, poolSize: 4 });
  return { name: 'postgres', engine, reset: () => resetJournal(engine),
    close: async () => { await disposePersistenceConsumer(engine); await engine.disconnect(); await pg.close(); } };
}

interface Seed {
  id: bigint; request: string; kind?: string; state?: OracleState; due?: bigint; lease?: bigint | null; token?: string | null;
  owner?: string | null; worktree?: string | null; recovery?: boolean; source?: string | null; data?: Record<string, unknown>; attempts?: number;
}

/** Drives one arm and the oracle with the same steps, comparing every effect row after each. */
class Driver {
  readonly oracle = new EffectOracle();
  private readonly labels = new Map<string, string>();
  private readonly rows = new Map<string, PersistenceEffect>();
  private readonly requests = new Map<string, string>();
  constructor(private readonly engine: BrainEngine) {}

  async tick(us: bigint): Promise<void> {
    this.oracle.advance(us);
    await this.engine.executeRaw('UPDATE public.order_clock SET t=$1::text::timestamptz', [iso(this.oracle.now)]);
  }

  async worktree(host: string): Promise<string> {
    const [row] = await this.engine.executeRaw<{ id: string }>('INSERT INTO persistence_worktrees(owner_host_id) VALUES($1::uuid) RETURNING id::text AS id', [host]);
    this.oracle.worktrees.set(row!.id, host);
    return row!.id;
  }

  private async request(key: string): Promise<string> {
    const known = this.requests.get(key);
    if (known) return known;
    const [row] = await this.engine.executeRaw<{ id: string }>(`INSERT INTO persistence_requests(principal_kind,principal_id,request_id,operation,
        source_id,source_incarnation,slug,digest,authority,intent_bytes,terminal_reservation)
      SELECT 'application','order-model',gen_random_uuid(),'put_page','default',incarnation,$1,'digest','{}'::jsonb,0,0
      FROM sources WHERE id='default' RETURNING id::text AS id`, [`notes/${key}`]);
    this.requests.set(key, row!.id);
    return row!.id;
  }

  requestId(key: string): string { return this.requests.get(key)!; }

  async seed(s: Seed): Promise<void> {
    const request = await this.request(s.request);
    const token = s.token ? randomUUID() : null;
    if (token) this.labels.set(token, s.token!);
    const owner = s.owner ?? null;
    const [pid, nonce, start] = owner ? owner.split(':') : [];
    const stamp = token ? JSON.stringify({ token, owner: { pid: Number(pid), nonce, start } }) : null;
    const due = s.due ?? this.oracle.now;
    await this.engine.executeRaw(`INSERT INTO persistence_effects(id,request_id,kind,data,state,source_id,worktree_id,next_attempt_at,
        claim_expires_at,execution_token,claim_owner,recovery,attempts)
      VALUES($1::bigint,$2::uuid,$3,$4::text::jsonb,$5,$6,$7::uuid,$8::text::timestamptz,$9::text::timestamptz,$10::uuid,$11::text::jsonb,$12::text::jsonb,$13)`,
    [String(s.id), request, s.kind ?? 'links', JSON.stringify(s.data ?? {}), s.state ?? 'queued', s.source ?? null, s.worktree ?? null, iso(due),
      s.lease == null ? null : iso(s.lease), token, stamp, s.recovery ? JSON.stringify({ stage: 'order-model' }) : null, s.attempts ?? 0]);
    this.oracle.add({ id: s.id, request: s.request, kind: s.kind ?? 'links', source: s.source ?? null, worktree: s.worktree ?? null,
      state: s.state ?? 'queued', due, lease: s.lease ?? null, token: s.token ?? null, owner, recovery: s.recovery ?? false,
      attempts: s.attempts ?? 0, data: s.data ?? {} });
  }

  async observe(): Promise<EffectView[]> {
    const rows = await this.engine.executeRaw<{ id: string; state: OracleState; token: string | null; due: string; lease: string | null;
      owner: string; attempts: number; error_code: string | null; outcome: Record<string, unknown> | null; data: Record<string, unknown> }>(
      `SELECT id::text AS id,state,execution_token::text AS token,(extract(epoch FROM next_attempt_at)*1000000)::bigint::text AS due,
        (extract(epoch FROM claim_expires_at)*1000000)::bigint::text AS lease,
        concat_ws(':',claim_owner->'owner'->>'pid',claim_owner->'owner'->>'nonce',claim_owner->'owner'->>'start') AS owner,
        attempts,error_code,outcome,data FROM persistence_effects e ORDER BY e.id`);
    return rows.map(r => ({
      id: r.id, state: r.state, due: String(BigInt(r.due) - T0_US), lease: r.lease === null ? null : String(BigInt(r.lease) - T0_US),
      token: r.token === null ? null : this.labels.get(r.token) ?? `unknown:${r.token}`,
      owner: r.owner === '' ? null : r.owner === SELF ? 'self' : r.owner, attempts: Number(r.attempts), error: r.error_code, outcome: r.outcome, data: r.data,
    }));
  }

  async check(step: string): Promise<void> {
    expect({ step, rows: await this.observe() }).toEqual({ step, rows: this.oracle.view() });
  }

  /** The production claim and the oracle's; returns the claimed token label. */
  async claim(step: string, host = HOST, dead: readonly string[] = []): Promise<string | null> {
    const want = this.oracle.claim(host, dead);
    const got = await claimPersistenceEffect(this.engine, host, dead);
    expect({ step, claimed: got ? String(got.id) : null }).toEqual({ step, claimed: want ? String(want.id) : null });
    if (got && want) { this.labels.set(got.execution_token!, want.token); this.rows.set(want.token, got); }
    await this.check(step);
    return want?.token ?? null;
  }

  /** The claimed row a held token settles with (the row as its claim returned it). */
  held(token: string): PersistenceEffect { return this.rows.get(token)!; }

  async renew(step: string, token: string): Promise<void> {
    const e = this.held(token);
    const want = this.oracle.renew(BigInt(e.id), token);
    expect({ step, renewed: await renewPersistenceEffectClaim(this.engine, e) }).toEqual({ step, renewed: want });
    await this.check(step);
  }

  async complete(step: string, token: string, outcome: Record<string, unknown>): Promise<void> {
    const e = this.held(token);
    this.oracle.complete(BigInt(e.id), token, outcome);
    await completeEffect(this.engine, e, outcome);
    await this.check(step);
  }

  async retry(step: string, token: string, reason: string, delayMs: number): Promise<void> {
    const e = this.held(token);
    this.oracle.retry(BigInt(e.id), token, reason, delayMs);
    await retryEffect(this.engine, e, reason, delayMs);
    await this.check(step);
  }

  async retryBusy(step: string, token: string, nowMs: number): Promise<void> {
    const e = this.held(token);
    this.oracle.retryBusy(BigInt(e.id), token, nowMs);
    await retryBusyEffect(this.engine, e, nowMs);
    await this.check(step);
  }

  async park(step: string, token: string, data: Record<string, unknown>): Promise<void> {
    const e = this.held(token);
    this.oracle.park(BigInt(e.id), token, data);
    await parkEffect(this.engine, e, data as PersistenceEffect['data']);
    await this.check(step);
  }

  async rearm(step: string, requests: string[]): Promise<void> {
    const want = this.oracle.rearmLinks('default', requests);
    const got = await this.engine.transaction(tx => queueLinksReconcile(tx, { sourceId: 'default', requestIds: requests.map(r => this.requestId(r)) }));
    expect({ step, rearmed: got }).toEqual({ step, rearmed: want });
    await this.check(step);
  }

  /** A claim whose transaction fails after it stamped the row: the crash before commit. Returns what it threw. */
  async oracleFreeCrash(crash: Error): Promise<unknown> {
    return this.engine.transaction(async tx => {
      const candidate = await tx.selectClaimableEffect<PersistenceEffect>(HOST, []);
      if (!candidate) throw new Error('expected a claimable effect');
      const token = randomUUID();
      await tx.stampEffectClaim({ id: candidate.id, token, ownerJson: JSON.stringify({ token, owner: claimOwner() }) });
      throw crash;
    }).then(() => null, (error: unknown) => error);
  }

  engineForPass(): BrainEngine { return this.engine; }

  async scan(step: string, host: string, limit: number): Promise<void> {
    const want = this.oracle.recoveryScan(host, limit).map(String);
    const got = (await selectEffectRecoveries(this.engine, host, limit)).map(row => String(row.id));
    expect({ step, scanned: got }).toEqual({ step, scanned: want });
  }
}

const S = 1_000_000n;

describe('effect order model (PGLite and Postgres against the reference state machine)', () => {
  const each = (name: string, body: (d: Driver) => Promise<void>) => {
    test(name, async () => {
      expect(arms.map(arm => arm.name)).toEqual(backends.filter(backend => backend === 'pglite' || backend === 'postgres'));
      for (const arm of arms) {
        await arm.reset();
        try { await body(new Driver(arm.engine)); }
        catch (error) { if (error instanceof Error) error.message = `[${arm.name}] ${error.message}`; throw error; }
      }
    }, 120_000);
  };

  each('due and id ties: the oldest due wins, then the smallest numeric id, past the safe-integer range and across decimal widths', async d => {
    await d.seed({ id: SAFE_PLUS + 2n, request: 'big-c' });
    await d.seed({ id: SAFE_PLUS, request: 'big-a' });
    await d.seed({ id: SAFE_PLUS + 1n, request: 'big-b' });
    await d.seed({ id: 10n, request: 'ten', due: 5n * S });
    await d.seed({ id: 9n, request: 'nine', due: 5n * S });
    await d.seed({ id: 21n, request: 'early', due: 1n * S });
    await d.seed({ id: 20n, request: 'late', due: 2n * S });
    await d.check('seeded');
    await d.claim('three big ids tie on due: the smallest wins');
    await d.claim('next tie');
    await d.claim('last tie');
    await d.claim('nothing else is due yet');
    await d.tick(2n * S);
    await d.claim('unequal due with reversed ids: the earlier due wins');
    await d.claim('then the later due');
    await d.tick(3n * S);
    await d.claim('9 before 10: numeric, not text order');
    await d.claim('then 10');
    await d.claim('drained');
  });

  each('lease equality: a lease ending exactly now is still held; a queued effect due exactly now is claimable', async d => {
    await d.seed({ id: 1n, request: 'a', due: 0n });
    const t1 = (await d.claim('claim at due == now'))!;
    await d.tick(LEASE_US);
    await d.claim('lease == now: not expired, nothing to claim');
    await d.tick(1n);
    const t2 = await d.claim('one microsecond later the lease has lapsed: reclaimed under a new token');
    expect(t2).not.toBe(t1);
  });

  each('renewal: only the current token extends the lease, and the extension moves the expiry', async d => {
    await d.seed({ id: 1n, request: 'a' });
    const t1 = (await d.claim('claim'))!;
    await d.tick(LEASE_US - 5n);
    await d.renew('renew just before expiry', t1);
    await d.tick(LEASE_US - 5n);
    await d.claim('the renewed lease still holds past the first expiry');
    await d.tick(10n);
    const t2 = (await d.claim('expired again: reclaimed'))!;
    await d.renew('the superseded token cannot renew', t1);
    await d.renew('the current token can', t2);
  });

  each('late completions: a superseded token changes nothing, and a still-current late token still lands', async d => {
    await d.seed({ id: 1n, request: 'a' });
    await d.seed({ id: 2n, request: 'b' });
    const a1 = (await d.claim('claim effect 1 (token A)'))!;
    const provider = deferred();
    const late = provider.promise.then(() => d.complete('A finishes after B took over: no change', a1, { by: 'A' }));
    await d.tick(LEASE_US + 1n);
    const b1 = (await d.claim('A lapsed: B claims effect 1'))!;
    await d.complete('B completes', b1, { by: 'B' });
    provider.release();
    await late;
    const c = (await d.claim('effect 2'))!;
    await d.tick(LEASE_US + 1n);
    await d.complete('its lease lapsed but nobody reclaimed it: the late completion lands', c, { by: 'C' });
  });

  each('batch re-arm: queues each links effect once, drops the outcome, and fences the in-flight token', async d => {
    await d.seed({ id: 1n, request: 'a', source: 'default', data: { slug: 'notes/a' } });
    await d.seed({ id: 2n, request: 'b', source: 'default', data: { slug: 'notes/b' } });
    await d.seed({ id: 3n, request: 'c', source: 'default', kind: 'git', data: {} });
    const t1 = (await d.claim('claim links 1'))!;
    const t2 = (await d.claim('claim links 2'))!;
    await d.complete('links 2 commits', t2, { linked: 1 });
    await d.tick(3n);
    await d.rearm('the batch finishes: both links effects re-arm, the git effect does not', ['a', 'b', 'c']);
    await d.complete('the fenced token lands nothing', t1, { linked: 9 });
    await d.rearm('a second re-arm of the same batch is a no-op', ['a', 'b']);
    const t3 = (await d.claim('the re-armed effect runs again'))!;
    await d.complete('and commits under its new token', t3, { linked: 2 });
  });

  each('eligibility: host scope, a worktree recovery blocks its siblings, a queued mirror gates its request', async d => {
    const mine = await d.worktree(HOST);
    const theirs = await d.worktree(OTHER_HOST);
    await d.seed({ id: 1n, request: 'theirs', worktree: theirs });
    await d.seed({ id: 2n, request: 'blocked', worktree: mine });
    await d.seed({ id: 3n, request: 'recovering', worktree: mine, kind: 'git', recovery: true });
    await d.seed({ id: 4n, request: 'gated', due: 0n });
    await d.seed({ id: 5n, request: 'gated', kind: 'withdrawal-mirror', due: 7n });
    await d.seed({ id: 6n, request: 'free', due: 8n });
    await d.tick(8n);
    await d.claim('only the mirror and the free effect are claimable; the mirror is older');
    await d.claim('then the free effect');
    await d.claim('the gated links effect waits while its mirror runs');
    await d.claim('the other host takes its own worktree effect', OTHER_HOST);
  });

  each('crash boundaries: a claim rolled back leaves nothing; a dead owner is reclaimed before its lease lapses', async d => {
    await d.seed({ id: 1n, request: 'a' });
    await d.seed({ id: 2n, request: 'b', state: 'running', token: 'dead', owner: DEAD, lease: 100n * S, attempts: 1 });
    const crash = new Error('crash before commit');
    const outcome = await d.oracleFreeCrash(crash);
    expect(outcome).toBe(crash);
    await d.check('the claim transaction rolled back: no attempt, no token');
    await d.claim('a live owner\'s unexpired claim is not taken');
    await d.claim('the proved-dead owner\'s effect is', HOST, [DEAD]);
  });

  each('systemic versus per-target retries: a plain retry charges no target budget; busy retries back off and reset', async d => {
    await d.seed({ id: 1n, request: 'a', data: { target_failures: 2, failing_target: 'notes/x' } });
    await d.seed({ id: 2n, request: 'b' });
    const t1 = (await d.claim('claim'))!;
    await d.retry('systemic retry: data and its per-target counters unchanged', t1, 'database_contention', 0);
    const t2 = (await d.claim('due now again: claimed first by id'))!;
    await d.retryBusy('first busy retry: 250 ms', t2, 1_000_000);
    const t3 = (await d.claim('effect 2 runs meanwhile'))!;
    await d.tick(250_000n);
    const t4 = (await d.claim('the busy effect is due after 250 ms'))!;
    await d.retryBusy('second consecutive busy retry: 500 ms', t4, 1_000_250);
    await d.tick(500_000n);
    const t5 = (await d.claim('due again'))!;
    await d.retryBusy('a busy retry two caps after the last one starts a new streak', t5, 1_000_250 + 120_000);
    await d.park('effect 2 parks its target', t3, { parked: [{ slug: 'notes/p', error_code: 'target_failed' }] });
    await d.tick(250_000n);
    const t6 = (await d.claim('claim effect 1 again'))!;
    await d.complete('completion clears the per-target and busy scratch', t6, { done: true });
  });

  each('recovery scan: id order after a cursor, a wrap once when empty, a host change restarts, and a positive stored recovery', async d => {
    await d.scan('a fresh journal with no worktree: empty', HOST, 2);
    const mine = await d.worktree(HOST);
    const theirs = await d.worktree(OTHER_HOST);
    for (const id of [5n, 1n, 4n, 2n, 3n]) await d.seed({ id, request: `r${id}`, worktree: mine, recovery: true, kind: 'git' });
    await d.seed({ id: 6n, request: 'later', worktree: mine, recovery: true, kind: 'git', due: 10n * S });
    await d.seed({ id: 7n, request: 'other', worktree: theirs, recovery: true, kind: 'git' });
    await d.scan('first page', HOST, 2);
    await d.scan('second page', HOST, 2);
    await d.scan('third page (one left)', HOST, 2);
    await d.scan('past the end: wraps to the start once', HOST, 2);
    await d.scan('the other host starts from its own beginning', OTHER_HOST, 2);
    await d.scan('back on this host: the cursor restarted', HOST, 1);
    await d.tick(10n * S);
    await d.scan('the later recovery is due now', HOST, 10);
    await d.scan('limit 1 after a full page', HOST, 1);
  });

  each('a fresh empty worker pass claims nothing and attempts nothing', async d => {
    const attempted = await runPersistenceEffects(d.engineForPass(), {} as GBrainConfig, { hostId: HOST, limit: 2 });
    expect(attempted).toBe(0);
    await d.check('empty journal after a pass');
  });
});

describe('effect order model on Rust', () => {
  test.skipIf(!rustArmRequested())('an empty worker pass resolves 0 and calls only served members', async () => {
    const brain = await openRustBrain();
    try {
      const calls: string[] = [];
      const recorded = new Proxy(brain.engine as unknown as BrainEngine, {
        get(target, key, receiver) {
          const value = Reflect.get(target, key, receiver);
          return typeof value === 'function' ? (...args: unknown[]) => { calls.push(String(key)); return (value as (...a: unknown[]) => unknown).apply(target, args); } : value;
        },
      });
      const attempted = await runPersistenceEffects(recorded, {} as GBrainConfig, { hostId: HOST, limit: 2 });
      expect({ attempted, calls, unserved: calls.filter((member) => !(member in STORE_MEMBERS)) }).toEqual({
        attempted: 0, calls: ['listGatedMirrorRequests', 'listEffectRecoveries', 'transactionDirect'], unserved: [],
      });
    } finally {
      await brain.engine.disconnect().catch(() => undefined);
      removeBrainDir(brain.dir);
    }
  }, 60_000);
});
