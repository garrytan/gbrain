/**
 * C1 journal forget: the withdrawal a local `gbrain forget` records (facts/withdrawal.ts planFactWithdrawal and
 * recordFactWithdrawal) reads and writes through the typed engine members, as trunk does: readFactWithdrawalClaim (the
 * claim, and the locked row), hasCoveringFactWithdrawal, lockSourceRow, insertFactWithdrawal, applyDecideReviewQueue
 * and insertWithdrawalEffects.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm a forget of a remembered fact sends none of the withdrawal's former raw statements from a
 *    write module; each member is asked with the arguments trunk passes. On the SQL engines the forget expires the
 *    fact and records the withdrawal; the same forget again expires nothing; the claim then reads as withdrawn. The
 *    CLI forget is a coordinated publication (forget-prepare.ts), so a second leg runs recordFactWithdrawal on its own
 *    with a request id (as facts/forget.ts does): only that leg locks the source row and queues the effects.
 *  - Regression: planFactWithdrawal and recordFactWithdrawal sent raw statements (`engine.executeRaw`), which the Rust
 *    engine refuses: a forget of any remembered fact answered unavailable (raw_sql) at the claim read.
 *  - Why existing coverage misses it: the member tests (memory-mutation-reads, trust-withdrawals, decide-proposals,
 *    persistence-journal) prove the members, not the withdrawal that calls them, and it still sent its own statements.
 *  - Seam: none. Real engines and the real persistence consumer on a database-only source; spyOn records the members'
 *    arguments without replacing them. Generated ids, request ids and times are left out.
 *
 * Named stop (Rust, journal): discovery is served; the CLI forget stops at memory-mutations.ts:546 (the file-backed
 * page read) and the direct leg at people/purge.ts:39 (the label table probe), both raw_sql. Nothing is written; the
 * claim stays rememberable.
 */
import { afterAll, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { submitForgetMutation, submitRememberMutation } from '../../src/core/persistence/memory-mutations.ts';
import { maintenanceTransaction } from '../../src/core/persistence/attribution.ts';
import { recordFactWithdrawal } from '../../src/core/facts/withdrawal.ts';
import { registerLocalWriter } from '../../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

afterAll(() => resetGateway());
const { arms, resetArm } = parityArms(testBackends());
const BACKENDS = [...testBackends(), ...(process.env.GBRAIN_TEST_RUST_ARM === '1' ? ['rust' as const] : [])];
const SELF = basename(import.meta.path);

/** The leading text of each statement the withdrawal sent through executeRaw before it used the typed members. */
const RAW = ['SELECT visibility,fact,', 'AND fact_hash IN ($3,gbrain_fact_fingerprint_v1($5))', 'SELECT id FROM sources WHERE id=$1 FOR UPDATE',
  'INSERT INTO fact_withdrawals(', 'INSERT INTO decide_review_queue(', 'INSERT INTO persistence_effects('];

/** The members the withdrawal now calls; each call's arguments are recorded. */
const MEMBERS = ['readFactWithdrawalClaim', 'hasCoveringFactWithdrawal', 'lockSourceRow', 'insertFactWithdrawal', 'applyDecideReviewQueue', 'insertWithdrawalEffects'] as const;

/** The error a call ends with: its code and message; a typed refusal from a member is kept as the stop it is. */
const settle = <T>(run: () => Promise<T>) => run().then(ok => ({ ok }), caught => {
  const e = caught as { code?: string; message?: string } | null;
  return { error: { code: e?.code ?? 'no code', message: e?.message ?? String(caught) } };
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Runs `scenario` on `backend` with a local CLI context on the default source. Returned with its value: the raw
 * statements in RAW that a write module sent (the direct caller, the first frame with a file after this spy, is not an
 * engine module) and every recorded member call.
 */
async function onArm<T>(backend: string, scenario: (ctx: OperationContext, engine: BrainEngine) => Promise<T>) {
  const arm = arms().find(a => a.backend === backend)!;
  await resetArm(arm);
  const engine = arm.engine;
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await registerLocalWriter(engine, 'cli');
  const ctx = { engine, remote: false, sourceId: 'default', config: { engine: backend, embedding_disabled: true }, dryRun: false,
    logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
  const texts: string[] = [];
  const real = engine.executeRaw;
  const raw = spyOn(engine, 'executeRaw').mockImplementation(function (this: BrainEngine, ...args: Parameters<BrainEngine['executeRaw']>) {
    const caller = (new Error().stack ?? '').split('\n').slice(1).find(line => line.includes('(/') && !line.includes(SELF) && !line.includes('/src/core/page-state/transactions.ts:'));
    if (caller && !/\/src\/core\/(engine-sql|rust-engine|pglite-engine|postgres-engine)/.test(caller)) texts.push(String(args[0]));
    return real.apply(this, args);
  } as BrainEngine['executeRaw']);
  const calls: Array<[string, unknown[]]> = [];
  const spies = MEMBERS.map(name => {
    const own = (engine as unknown as Record<string, (...a: unknown[]) => unknown>)[name]!;
    return spyOn(engine as unknown as Record<string, (...a: unknown[]) => unknown>, name).mockImplementation(function (this: unknown, ...a: unknown[]) {
      calls.push([name, a]);
      return own.apply(this, a);
    });
  });
  try {
    const value = await scenario(ctx, engine);
    return { value, sent: texts.filter(text => RAW.some(head => text.includes(head))), calls };
  } finally {
    raw.mockRestore();
    for (const spy of spies) spy.mockRestore();
    await disposePersistenceConsumer(engine).catch(() => {});
  }
}

const FACT = 'Alice-example drinks green tea every morning';
const DIRECT = 'Alice-example walks to work on Fridays';
const ENTITY = 'people/alice-example';
const reply = (r: { ok?: unknown; error?: unknown }) => {
  if ('error' in r) return r;
  const o = r.ok as Record<string, unknown>;
  return { ok: { expired: o.expired ?? null, state: (o.write_request as { state?: unknown } | undefined)?.state ?? null } };
};
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** Each member's distinct calls (arguments with ids, request ids and times named), in first-call order, and its call count. */
function byMember(calls: Array<[string, unknown[]]>, ids: Record<number, string>) {
  const named = (v: unknown): unknown => typeof v === 'number' && ids[v] ? ids[v] : typeof v === 'string' && ids[Number(v)] && /^\d+$/.test(v) ? `String(${ids[Number(v)]})`
    : typeof v === 'string' && UUID.test(v) ? 'uuid' : typeof v === 'string' && ISO.test(v) ? 'time'
    : Array.isArray(v) ? v.map(named) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, named(x)])) : v;
  const out: Record<string, { count: number; distinct: unknown[] }> = {};
  for (const [name, args] of calls) {
    const entry = out[name] ??= { count: 0, distinct: [] };
    entry.count++;
    const shownArgs = args.map(named);
    if (!entry.distinct.some(d => JSON.stringify(d) === JSON.stringify(shownArgs))) entry.distinct.push(shownArgs);
  }
  return out;
}

for (const backend of BACKENDS) {
  test(`forget ${backend}: the withdrawal reads and writes through the typed members${backend === 'rust' ? ', up to the named stop' : ''}`, async () => {
    const ids: Record<number, string> = {};
    const out = await onArm(backend, async (ctx, engine) => {
      const remember = async (fact: string, name: string) => {
        const r = await submitRememberMutation(ctx, { fact, entity: ENTITY, content_origin: 'user_said', provenance: 'parity' }, 20_000) as Record<string, unknown>;
        ids[Number(r.id)] = name;
        return { id: Number(r.id), status: r.status, requestId: String(r.request_id) };
      };
      const a = await remember(FACT, 'a');
      // The CLI forget: a coordinated publication (forget-prepare.ts), so the writer neither locks the source nor queues effects.
      const first = reply(await settle(() => submitForgetMutation(ctx, 'forget', { id: String(a.id), request_id: randomUUID() }, 20_000)));
      const again = reply(await settle(() => submitForgetMutation(ctx, 'forget', { id: String(a.id), request_id: randomUUID() }, 20_000)));
      // The withdrawal on its own (as facts/forget.ts runs it), with a request id: it locks the source and queues the effects.
      const b = await remember(DIRECT, 'b');
      const [request] = await engine.listWriteRequestsByRequestIds([b.requestId]).catch(() => []);
      const commitMeta: { subject?: string; visibility?: string; expiredIds?: number[] } = {};
      const direct = await settle(() => maintenanceTransaction(engine, tx => recordFactWithdrawal(tx, b.id, 'default', false, { requestId: request?.id ?? randomUUID(), commitMeta })));
      return { remembered: [a.status, b.status], first, again, direct, commitMeta: { ...commitMeta, expiredIds: commitMeta.expiredIds?.map(id => ids[id] ?? id) },
        withdrawn: [await engine.isFactWithdrawn('default', 'world', FACT, ENTITY, null), await engine.isFactWithdrawn('default', 'world', DIRECT, ENTITY, null)] };
    });
    const result = { ...out, calls: byMember(out.calls, ids) };
    const claim = (id: string, lock?: true) => [{ id, sourceId: 'default', worldOnly: false, memberPage: null, remoteFloor: false, ...lock ? { lock } : {} }];
    const covering = (hash: string, fact: string) => ['default', 'world', hash, fact, ENTITY];
    const HASH_A = '46aa9f46271d6dbde02e0807fa15fda427356e099cb0a547c4044963ecfba963';
    const HASH_B = 'a97acdd0c4f10cbdff8569217b7caa8ef01198a19153c8d4c6cd6b55ffe1d854';
    const queued = (ref: string) => [{ op: 'enqueue', kind: 'withdraw', source_id: 'default', a_ref: ref, b_ref: '*' }];
    if (backend !== 'rust') {
      expect(result).toEqual({ sent: [], value: {
        remembered: ['inserted', 'inserted'],
        first: { ok: { expired: true, state: 'committed' } }, again: { ok: { expired: false, state: 'committed' } },
        direct: { ok: { withdrawn: true, pages: [] } }, commitMeta: { subject: ENTITY, visibility: 'world', expiredIds: ['b'] }, withdrawn: [true, true] },
      calls: {
        // The CLI forget reads the claim in its submission, its preparation and its writer (locked); the direct one in its plan and writer.
        readFactWithdrawalClaim: { count: 10, distinct: [claim('a'), claim('a', true), claim('b'), claim('b', true)] },
        hasCoveringFactWithdrawal: { count: 7, distinct: [covering(HASH_A, FACT), covering(HASH_B, DIRECT)] },
        insertFactWithdrawal: { count: 3, distinct: [['default', 'world', FACT, ENTITY, 'time'], ['default', 'world', DIRECT, ENTITY, null]] },
        applyDecideReviewQueue: { count: 2, distinct: [queued('String(a)'), queued('String(b)')] },
        lockSourceRow: { count: 1, distinct: [['default']] },
        insertWithdrawalEffects: { count: 1, distinct: [[{ requestId: 'uuid', sourceId: 'default', targets: [] }]] },
      } });
      return;
    }
    // Named stop (Rust, journal): discovery runs; the CLI forget then stops at memory-mutations.ts:546 (the file-backed
    // page read) and the direct leg, after its withdrawal insert, at people/purge.ts:39 (the label table probe). The
    // transaction rolls back, so nothing is written.
    const STOP = { error: { code: 'engine_capability_missing', message: "This brain's engine does not support executeRaw yet (it needs the raw_sql capability), so nothing ran." } };
    expect(result).toEqual({ sent: [], value: { remembered: ['inserted', 'inserted'], first: STOP, again: STOP, direct: STOP, commitMeta: { expiredIds: undefined }, withdrawn: [false, false] },
      calls: {
        readFactWithdrawalClaim: { count: 4, distinct: [claim('a'), claim('b'), claim('b', true)] },
        hasCoveringFactWithdrawal: { count: 3, distinct: [covering(HASH_A, FACT), covering(HASH_B, DIRECT)] },
        lockSourceRow: { count: 1, distinct: [['default']] },
        insertFactWithdrawal: { count: 1, distinct: [['default', 'world', DIRECT, ENTITY, null]] },
      } });
  }, 120_000);
}
