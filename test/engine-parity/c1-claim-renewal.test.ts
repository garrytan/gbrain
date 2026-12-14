/**
 * C1 RENEW-SWALLOW-1: the persistence consumer renews its write claim through the typed `renewWriteClaim` member on every
 * arm (PGLite always; Postgres with DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: both renewals in persistence/consumer.ts call `engine.renewWriteClaim`: the preparation heartbeat (every
 *    `renewalIntervalMs`, with the claim phase; the Postgres engine keeps the heartbeat's abort signal) and the publication
 *    stamp (a longer lease, the publishing phase). On the SQL engines the member sends the statement and parameters the
 *    consumer sent at 02e7acf5c5 (frozen below, sha256 52fca8a5a523f8c9...), on the same lane (Postgres `executeRawDirect`).
 *  - Regression: the consumer sent the renewal as raw text through `executeRawDirect`, which the Rust engine refuses. The
 *    claim lease reads a failed renewal as a lost claim, so on Rust every preparation longer than one renewal interval
 *    (10 s by default: a large put, an import) ended `claim_lost` and was never committed.
 *  - Why existing coverage misses it: persistence-consumer-scheduling runs PGLite only and intercepted the raw text;
 *    c1-carry-journal covers the member alone, not the consumer's call; no case ran a preparation past a renewal on Rust.
 *  - Shadow: the census lists the member (follow.ts JOURNAL_BOOKKEEPING_MEMBERS, write-capture.ts
 *    JOURNAL_MEMBER_STATEMENTS), so the follower's effect, the write family and the bookkeeping skip equal the raw path's.
 *    The Postgres follower twin is test/e2e/shadow-journal-bookkeeping-delegates.test.ts.
 *  - Seams: the SQL capture wraps the engine's own lane (Postgres `executeRawDirect`, PGLite's executor slot) and is restored
 *    after the case; the consumer case wraps `engine.renewWriteClaim` to record each renewal and runs a real consumer whose
 *    preparer waits for three heartbeats before it prepares the real write. Everything else is real engines.
 *
 * Strict: a typed `engine_capability_missing` from any call fails the case.
 */
import { createHash, randomUUID } from 'node:crypto';
import { expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { parityArms } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { waitFor } from '../helpers/wait-for.ts';
import { RENEW_CLAIM_SQL, renewWriteClaim as memberRenew } from '../../src/core/engine-sql/persistence-claims.ts';
import { renewWriteClaim as legacyRenew, admitWrite } from '../../src/core/persistence/journal.ts';
import { PersistenceConsumer } from '../../src/core/persistence/consumer.ts';
import { preparePersistedMutation } from '../../src/core/persistence/service.ts';
import { preparePageAdmission } from '../../src/core/persistence/page-mutations.ts';
import type { WriteRequest } from '../../src/core/persistence/model.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { bookkeepingMember, bookkeepingStatements, createWriteSampler, JOURNAL_MEMBER_STATEMENTS, sampledStatements } from '../../src/shadow/write-capture.ts';
import { writeFamily } from '../../src/shadow/write-compare.ts';
import { JOURNAL_BOOKKEEPING_MEMBERS } from '../../src/shadow/follow.ts';
import { seedJournal } from '../helpers/shadow-journal-delegates.ts';
import { expectRenewalFollowerEqual, renewalFollowerComparison } from './shadow-follower-effect.ts';

const { arms, resetArm } = parityArms(testBackends());

/** The renewal the consumer sent through `executeRawDirect` at 02e7acf5c5 (journal.ts `renewWriteClaim`, the protocol predicate written out). */
const LEGACY_SQL = `UPDATE persistence_requests SET
    claim_expires_at=now()+($3::double precision*interval '1 millisecond'),updated_at=now(),claim_phase=COALESCE($4::text::jsonb,claim_phase)
    WHERE id=$1::uuid AND execution_token=$2::uuid AND state='running' AND set_config('gbrain.persistence_protocol','2',true)='2' RETURNING id`;
const LEGACY_SHA256 = '52fca8a5a523f8c95a889ecc9cb609735aecfd5db5a960c6ff7b508ee5f9fae2';
const HOST = 'c1c1c1c1-0000-4000-8000-00000000c1a1';
const SLUG = 'notes/slow-preparation';

type Sent = { sql: string; params: unknown[]; signal: AbortSignal | undefined };
/** An executor that records each statement and answers as if `held` rows matched (`as never`: it implements only `executeRaw`, all both callers use). */
const recorder = (seen: Sent[], held = true) => ({
  executeRaw: async (sql: string, params?: unknown[], opts?: { signal?: AbortSignal }) => { seen.push({ sql, params: params ?? [], signal: opts?.signal }); return held ? [{ id: 'x' }] : []; },
}) as never;

test('the frozen statement is the member\'s statement and the 02e7acf5c5 consumer\'s', () => {
  expect(RENEW_CLAIM_SQL).toBe(LEGACY_SQL);
  expect(createHash('sha256').update(RENEW_CLAIM_SQL).digest('hex')).toBe(LEGACY_SHA256);
  // One text, whatever the phase or the lease: both are parameters, and a null phase keeps the stored one (COALESCE).
  expect(JOURNAL_MEMBER_STATEMENTS.get('renewWriteClaim')).toEqual([RENEW_CLAIM_SQL]);
});

test('the member sends the 02e7acf5c5 call\'s text, parameters and signal, for the heartbeat and the stamp, held or not', async () => {
  const id = randomUUID(), token = randomUUID();
  const signal = new AbortController().signal;
  const cases = [
    { label: 'heartbeat with a phase', leaseMs: 30_000, phase: JSON.stringify({ v: 1, phase: 'preparing' }), signal },
    { label: 'heartbeat with no phase', leaseMs: 30_000, phase: null, signal },
    { label: 'publication stamp', leaseMs: 600_000, phase: JSON.stringify({ v: 1, phase: 'publishing' }), signal: undefined },
  ];
  for (const c of cases) for (const held of [true, false]) {
    const before: Sent[] = [], after: Sent[] = [];
    const legacy = await legacyRenew(recorder(before, held), id, token, c.leaseMs, c.signal, c.phase);
    const typed = await memberRenew(recorder(after, held), { id, token, leaseMs: c.leaseMs, phaseJson: c.phase }, c.signal ? { signal: c.signal } : undefined);
    expect({ label: c.label, held, answer: typed, sent: after }).toEqual({ label: c.label, held, answer: legacy, sent: before });
    expect(after.map(s => s.sql)).toEqual([LEGACY_SQL]);
    expect(after[0]!.params).toEqual([id, token, c.leaseMs, c.phase]);
    expect(after[0]!.signal).toBe(c.signal);
  }
});

for (const backend of testBackends()) {
  test(`claim renewal SQL ${backend}: the engine's member sends the 02e7acf5c5 statement and parameters on the consumer's lane`, async () => {
    const arm = arms().find(a => a.backend === backend)!;
    await resetArm(arm);
    const engine = arm.engine;
    const claim = await (await seedJournal(engine)).claimed('renewal-lane');
    const seen: Sent[] = [];
    // Postgres: the consumer's renewal ran on executeRawDirect (the direct pool when there is one). PGLite: the member runs on the engine's executor slot.
    const restore = (() => {
      if (backend === 'postgres') {
        const direct = engine.executeRawDirect;
        engine.executeRawDirect = (async function (this: BrainEngine, sql: string, params?: unknown[], opts?: { signal?: AbortSignal }) {
          seen.push({ sql, params: params ?? [], signal: opts?.signal }); return direct.call(this, sql, params, opts);
        }) as typeof direct;
        return () => { engine.executeRawDirect = direct; };
      }
      const slot = 'engineSql';
      const own = Object.getOwnPropertyDescriptor(engine, slot);
      const proto = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(engine), slot)!;
      Object.defineProperty(engine, slot, { configurable: true, get() {
        const base = proto.get!.call(engine) as Record<string, (...args: never[]) => unknown>;
        return new Proxy(base, { get(target, key) {
          if (key === 'executeRaw') return (sql: string, params: unknown[], opts?: { signal?: AbortSignal }) => { seen.push({ sql, params, signal: opts?.signal }); return target.executeRaw(sql as never, params as never, opts as never); };
          const v = Reflect.get(target, key); return typeof v === 'function' ? v.bind(target) : v;
        } });
      } });
      return () => { if (own) Object.defineProperty(engine, slot, own); else delete (engine as unknown as Record<string, unknown>)[slot]; };
    })();
    const heartbeat = new AbortController().signal;
    const phase = JSON.stringify({ v: 1, phase: 'preparing', token: claim.token });
    let answers: boolean[];
    try {
      answers = [
        await engine.renewWriteClaim({ id: claim.id, token: claim.token, leaseMs: 30_000, phaseJson: phase }, { signal: backend === 'postgres' ? heartbeat : undefined }),
        await engine.renewWriteClaim({ id: claim.id, token: claim.token, leaseMs: 600_000, phaseJson: null }),
        await engine.renewWriteClaim({ id: claim.id, token: randomUUID(), leaseMs: 30_000, phaseJson: phase }),
      ];
    } finally { restore(); }
    expect(answers).toEqual([true, true, false]);
    expect(seen.map(s => s.sql)).toEqual([LEGACY_SQL, LEGACY_SQL, LEGACY_SQL]);
    expect(seen.map(s => s.params.slice(2))).toEqual([[30_000, phase], [600_000, null], [30_000, phase]]);
    expect(seen.map(s => s.params[0])).toEqual([claim.id, claim.id, claim.id]);
    if (backend === 'postgres') expect(seen[0]!.signal).toBe(heartbeat);
    // A null phase kept the stored phase; the stored lease is the stamp's longer one.
    const [row] = await engine.executeRaw<{ phase: string | null; ms: number }>(
      "SELECT claim_phase->>'phase' AS phase, extract(epoch FROM claim_expires_at - now())*1000 AS ms FROM persistence_requests WHERE id=$1::uuid", [claim.id]);
    expect({ phase: row!.phase, longLease: Number(row!.ms) > 500_000 }).toEqual({ phase: 'preparing', longLease: true });
  }, 60_000);
}

// A real consumer on every arm, a short renewal interval, and a preparer that waits for three heartbeats before it prepares
// the real put: the write commits with no claim_lost, every renewal held, and the stamp ran in the publishing phase.
test('a preparation that outlives several renewal intervals commits on every arm, with every renewal held', async () => {
  const ran: string[] = [];
  const outcomes: Array<{ backend: string; outcome: unknown }> = [];
  for (const arm of arms()) {
    await resetArm(arm);
    const engine = arm.engine;
    const ctx = { engine, remote: false, sourceId: 'default', config: { engine: engine.kind, embedding_disabled: true }, dryRun: false,
      logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
    const { admission } = await preparePageAdmission(ctx, { operation: 'put_page', params: { slug: SLUG, source_id: 'default',
      content: '---\ntype: note\ntitle: Slow preparation\n---\nA page whose preparation outlives several claim renewals.\n' } });
    const admitted = await admitWrite(engine, admission!);
    const renewals: Array<{ phase: string | null; held: boolean }> = [];
    const errors: unknown[] = [];
    const real = engine.renewWriteClaim;
    engine.renewWriteClaim = (async function (this: BrainEngine, renewal: Parameters<BrainEngine['renewWriteClaim']>[0], opts?: { signal?: AbortSignal }) {
      const held = await real.call(this, renewal, opts);
      renewals.push({ phase: renewal.phaseJson ? String(JSON.parse(renewal.phaseJson).phase) : null, held });
      return held;
    }) as typeof real;
    let preparations = 0;
    const preparingHeld = () => renewals.filter(r => r.phase === 'preparing' && r.held).length;
    const consumer = new PersistenceConsumer(engine, ctx.config, async (e, row, cfg, signal, clock) => {
      preparations += 1;
      const started = performance.now();
      // Bounded: a consumer that never renews through the member fails the renewal count below, not this wait.
      await waitFor(() => (preparingHeld() >= 3 && performance.now() - started >= 150) || signal?.aborted === true, { timeoutMs: 4_000, label: 'three held heartbeats' }).catch(() => {});
      return preparePersistedMutation(e, row, cfg, signal, clock);
    }, { hostId: HOST, pollMs: 20, renewalIntervalMs: 20, phaseMs: 2_000, requestsOnly: true, onError: error => errors.push(error) });
    let row: WriteRequest | null = null;
    try {
      consumer.start();
      // Settled, or prepared a second time (a lost claim is released uncharged and claimed again, so it never settles alone).
      await waitFor(async () => preparations > 1 || ['committed', 'failed'].includes(String((await engine.readWriteRequestById(admitted.id))?.state)),
        { timeoutMs: 20_000, label: 'the slow put settles' }).catch(error => errors.push(error));
      row = await engine.readWriteRequestById(admitted.id);
    } finally {
      await consumer.stop();
      engine.renewWriteClaim = real;
    }
    ran.push(arm.backend);
    const refusals = errors.filter(e => (e as { code?: unknown } | null)?.code === 'engine_capability_missing');
    const outcome = {
      state: row?.state, errorCode: row?.error_code ?? null, blocked: row?.blocked_reason ?? null, preparations,
      refusals: refusals.map(String), others: errors.filter(e => !refusals.includes(e)).map(String), threeHeldHeartbeats: preparingHeld() >= 3, everyRenewalHeld: renewals.every(r => r.held),
      stampHeld: renewals.some(r => r.phase === 'publishing' && r.held),
    };
    const page = await engine.readPageSnapshot(SLUG, { sourceId: 'default' });
    outcomes.push({ backend: arm.backend, outcome: { ...outcome, title: page?.page.title ?? null } });
  }
  // Every selected arm ran the case; none dropped out. Judged after every arm ran, so a failure shows each arm's outcome.
  expect(ran).toEqual(arms().map(arm => arm.backend));
  expect(ran.includes('rust')).toBe(rustArmRequested());
  expect(outcomes).toEqual(ran.map(backend => ({ backend, outcome: { state: 'committed', errorCode: null, blocked: null, preparations: 1,
    refusals: [], others: [], threeHeldHeartbeats: true, everyRenewalHeld: true, stampHeld: true, title: 'Slow preparation' } })));
}, 180_000);

test('PGLite follower: each renewal through the member has the raw renewal\'s effect on both plans, at both call sites', async () => {
  const arm = arms().find(a => a.backend === 'pglite')!;
  await resetArm(arm);
  const claim = await (await seedJournal(arm.engine)).claimed('renewal-follow');
  expectRenewalFollowerEqual(await renewalFollowerComparison(arm.engine, claim), expect as never);
}, 60_000);

test('write family and bookkeeping: the member is named and skipped as the 02e7acf5c5 raw renewal was', async () => {
  const renewal = { id: randomUUID(), token: randomUUID(), leaseMs: 30_000, phaseJson: null };
  expect(JOURNAL_BOOKKEEPING_MEMBERS).toContain('renewWriteClaim');
  expect(bookkeepingMember('renewWriteClaim')).toBe(true);
  expect(bookkeepingStatements([RENEW_CLAIM_SQL])).toBe(true);
  const raw = writeFamily('executeRawDirect', sampledStatements('executeRawDirect', [LEGACY_SQL, []]));
  const typed = writeFamily('renewWriteClaim', sampledStatements('renewWriteClaim', [renewal]));
  expect({ raw, typed }).toEqual({ raw: 'persistence_requests', typed: 'persistence_requests' });
  // Through the real sampler at rate 1: both are sent capability_missing under the same family (the tally keeps only the family).
  const lines = async (name: string, args: unknown[]) => {
    const inbox: Array<Record<string, unknown>> = [];
    const sampler = createWriteSampler({ rate: 1, active: () => true, send: (line: string) => { inbox.push(JSON.parse(line)); return true; } });
    const wrapped = sampler.wrap(name, async () => true, { engine: {} as never, inTransaction: false, mayWrite: () => true }) as (...a: unknown[]) => Promise<unknown>;
    await wrapped(...args);
    return inbox.map(l => ({ outcome: l.outcome, family: l.family }));
  };
  expect(await lines('renewWriteClaim', [renewal])).toEqual(await lines('executeRawDirect', [LEGACY_SQL, [renewal.id, renewal.token, 30_000, null]]));
  expect(await lines('renewWriteClaim', [renewal])).toEqual([{ outcome: 'capability_missing', family: 'persistence_requests' }]);
});
