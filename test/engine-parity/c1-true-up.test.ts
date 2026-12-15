/**
 * C1 journal parity: the settlement-time true-up (persistence/receipt-true-up.ts `trueUpRequests`) as typed engine
 * members, on every arm (PGLite always; Postgres with DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: `listTrueUpRequests(ids)` returns the terminal requests among `ids` with their reservation, the bytes of
 *    their effects (as text) and whether an effect is still queued or running. `trueUpReservations(rows)` sets each
 *    listed request's reservation to `kept` only while it is still as read (the same reservation, the same effect bytes,
 *    no effect unsettled), takes the freed bytes from the brain counter and the request's principal counter, and returns
 *    the bytes given back as text ('0' when nothing matched). A second call with the same rows gives back nothing. The
 *    rows' order changes nothing (the counters are locked in sorted key order and the freed bytes are summed). An id that
 *    is not a uuid refuses with 22P02, as does an effect-byte value that is not a whole number, with master's messages;
 *    inside a transaction the refusal aborts it and an earlier shrink is undone.
 *  - Same SQL: on PGLite and Postgres each member sends the text receipt-true-up.ts sent as raw SQL at c089be6342 (its
 *    `EFFECT_BYTES_SQL`, unsettled states and `TRUE_UP_CLAMP_SQL` written out), byte for byte, with the same parameters,
 *    on the handle it is called on.
 *  - Regression: on a Rust brain both statements went through `executeRaw`, which the Rust engine never serves, so every
 *    effect pass that touched a request threw after its cleanups and no reservation was ever given back.
 *  - Shadow: master's raw write published one raw_sql relation item for each of persistence_requests,
 *    persistence_counters and config; the member publishes the same relations labelled relation_level (the follower
 *    never reads the label), its sampled write books under the same family, and the read publishes nothing, so the
 *    follower's effect and the write tally are master's.
 *  - Why existing coverage misses it: test/persistence-receipt-true-up.test.ts drives the true-up on PGLite and Postgres
 *    only, through raw SQL fixtures.
 *  - Seam: real engines, real remote put_pages and a real effect pass. One case hides `trueUpReservations` from the pass
 *    (a transaction proxy answering '0') so its requests reach `trueUpRequests` unshrunk, and first calls `trueUpRequests`
 *    before the pass, when it must skip every request itself (the write's own unfinished check would hide that); ids are labelled.
 * Named limit: a clamp needs a counter below the freed bytes, which no served member can set up on Rust;
 * test/persistence-receipt-true-up.test.ts pins the clamp on PGLite and Postgres.
 *
 * Strict: a typed `engine_capability_missing` from any call fails the case, and the trailing tally pin fails when the
 * Rust arm stops comparing a case.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { GBrainConfig } from '../../src/core/config.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { submissionAuthority } from '../../src/core/persistence/authority.ts';
import { admitWrite, claimNextWrite } from '../../src/core/persistence/journal.ts';
import { localHostId, registerLocalWriter } from '../../src/core/persistence/identity.ts';
import { preparePageMutation } from '../../src/core/persistence/page-prepare.ts';
import { publishMutation } from '../../src/core/persistence/coordinator.ts';
import { runPersistenceEffects } from '../../src/core/persistence/effects.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { trueUpRequests } from '../../src/core/persistence/receipt-true-up.ts';
import { EFFECT_BYTES_SQL, retainedReceiptBytes, TRUE_UP_CLAMP_SQL, TRUE_UP_CLAMPED_KEY } from '../../src/core/persistence/receipt-bytes.ts';
import { TRUE_UP_REQUESTS_SQL, TRUE_UP_RESERVATIONS_SQL, type TrueUpReservation } from '../../src/core/engine-sql/persistence-housekeeping.ts';
import { wrapShadowEngine } from '../../src/shadow/wrapper.ts';
import { newMirrorCounters } from '../../src/shadow/mirror.ts';
import type { Invalidation } from '../../src/shadow/invalidations.ts';
import { sampledStatements } from '../../src/shadow/write-capture.ts';
import { PILOT_WRITES, writeFamily } from '../../src/shadow/write-compare.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';
import { recordingEngine } from '../helpers/shadow-journal-delegates.ts';
import { parityArms, rustArmTally, type ParityBackend } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { followerEffect } from './shadow-follower-effect.ts';

const { parityTest, arms, resetArm } = parityArms(testBackends());
const SOURCE = 'default';
const MISSING = 'e5000000-0000-4000-8000-0000000000ff';
const BODY = `---\ntype: note\ntitle: Trued up\n---\n\nMet [[people/alice-example]] today.\n`;
const configFor = (backend: ParityBackend) => ({ engine: backend, embedding_disabled: true }) as unknown as GBrainConfig;

/** The unsettled effect states receipt-true-up.ts wrote out at c089be6342. */
const UNSETTLED = "('queued','running')";

/** The two statements receipt-true-up.ts sent as raw SQL at c089be6342, byte for byte (its template, its constants). */
const MASTER_SQL = {
  list: `SELECT r.id,r.intent,r.authority,r.outcome,r.error_message,r.error_detail,r.client_request_id,
      r.terminal_reservation,r.principal_kind,r.principal_id,r.compacted,
      COALESCE((SELECT SUM(${EFFECT_BYTES_SQL}) FROM persistence_effects e WHERE e.request_id=r.id),0)::text AS effect_bytes,
      EXISTS(SELECT 1 FROM persistence_effects e WHERE e.request_id=r.id AND e.state IN ${UNSETTLED}) AS unfinished
    FROM persistence_requests r WHERE r.id=ANY($1::uuid[]) AND r.state IN ('committed','failed','conflict','cancelled')`,
  write: `WITH t AS (SELECT * FROM unnest($1::uuid[],$2::bigint[],$3::bigint[],$4::bigint[]) AS t(id,old,kept,effects)),
      done AS (UPDATE persistence_requests r SET terminal_reservation=t.kept FROM t
        WHERE r.id=t.id AND r.terminal_reservation=t.old
          AND NOT EXISTS (SELECT 1 FROM persistence_effects e WHERE e.request_id=r.id AND e.state IN ${UNSETTLED})
          AND COALESCE((SELECT SUM(${EFFECT_BYTES_SQL}) FROM persistence_effects e WHERE e.request_id=r.id),0)=t.effects
        RETURNING r.principal_kind,r.principal_id,t.old-t.kept AS freed),
      d AS (SELECT k.key,SUM(done.freed) AS freed FROM done
        CROSS JOIN LATERAL (VALUES ('brain'),('principal:'||done.principal_kind||':'||done.principal_id)) AS k(key) GROUP BY k.key),
      released AS (UPDATE persistence_counters c SET terminal_bytes=c.terminal_bytes-LEAST(d.freed,c.terminal_bytes) FROM d WHERE c.key=d.key),
      ${TRUE_UP_CLAMP_SQL('SELECT count(*) FROM d JOIN persistence_counters c ON c.key=d.key WHERE d.freed>c.terminal_bytes')}
      SELECT COALESCE(SUM(freed),0)::text AS freed FROM done`,
};

/** The typed refusal as a failure, not an expected stop. */
async function strictly<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`typed refusal is a parity failure: ${(error as Error).message}`);
    throw error;
  }
}

/** The error code and message a call ends with. */
const failure = (e: unknown) => `${(e as { code?: string }).code ?? 'no code'}: ${(e as Error).message ?? ''}`;

async function withHome<T>(run: () => Promise<T>): Promise<T> {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'gbrain-true-up-')));
  try { return await withEnv({ GBRAIN_HOME: home }, run); }
  finally { rmSync(home, { recursive: true, force: true }); }
}

/**
 * One remote stdio put_page per slug (same-length slugs, so every reservation is the same size), each published and
 * then moved on by a direct write, so its embedding effect completes as superseded before any page read on every arm.
 * Resolves the committed request ids, in slug order.
 */
async function settledPuts(engine: BrainEngine, backend: ParityBackend, slugs: readonly string[]): Promise<string[]> {
  const config = configFor(backend);
  await engine.putPage('people/alice-example', { type: 'person', title: 'Alice', compiled_truth: 'Alice.', timeline: '', frontmatter: {} } as never, { sourceId: SOURCE } as never);
  await registerLocalWriter(engine, 'stdio');
  const incarnation = String((await engine.readSourceState(SOURCE))!.incarnation);
  const ctx = { engine, config, dryRun: false, remote: true, sourceId: SOURCE, logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
  const ids: string[] = [];
  for (const slug of slugs) {
    const authority = await submissionAuthority(ctx, 'put_page', SOURCE, incarnation, slug);
    await admitWrite(engine, { principal: authority.principal, authority, operation: 'put_page', sourceId: SOURCE, sourceIncarnation: incarnation,
      slug, pageId: null, requestId: randomUUID(), callerIntent: { content: BODY }, intent: { content: BODY } } as never);
    const row = (await claimNextWrite(engine, localHostId()))!;
    ids.push((await publishMutation(engine, row, await preparePageMutation(engine, row, config)) as { id: string }).id);
    await engine.putPage(slug, { type: 'note', title: 'Moved on', compiled_truth: 'Rewritten.', timeline: '', frontmatter: {} } as never, { sourceId: SOURCE } as never);
  }
  return ids;
}

/** One effect pass over every queued effect; its count. */
const pass = (engine: BrainEngine, backend: ParityBackend) => runPersistenceEffects(engine, configFor(backend), { hostId: localHostId(), limit: 20 });

/**
 * Runs `run` with every transaction of `engine` seen through `tap`: a member `tap` answers is replaced by its answer,
 * every other member is the transaction's own.
 */
async function tappingTransactions<T>(engine: BrainEngine, tap: (key: string | symbol, tx: BrainEngine) => unknown, run: () => Promise<T>): Promise<T> {
  const target = engine as unknown as Record<string, unknown>;
  const own = Object.prototype.hasOwnProperty.call(target, 'transaction');
  const original = target.transaction as (...a: unknown[]) => Promise<unknown>;
  target.transaction = (fn: (tx: BrainEngine) => Promise<unknown>, ...rest: unknown[]) => original.call(engine, (tx: BrainEngine) => fn(new Proxy(tx, {
    get(t, key) {
      const replaced = tap(key, t);
      if (replaced !== undefined) return replaced;
      const value = Reflect.get(t, key, t);
      return typeof value === 'function' ? value.bind(t) : value;
    },
  })), ...rest);
  try { return await run(); } finally { if (own) target.transaction = original; else delete target.transaction; }
}

/** The brain and principal counters' terminal bytes, the principal labelled. */
async function counters(engine: BrainEngine, principal: string) {
  return Object.fromEntries((await engine.readJournalCounterTotals(['brain', principal]))
    .map(c => [c.key === 'brain' ? 'brain' : 'principal', Number(c.terminal_bytes)]));
}

describe('engine parity: the true-up members', () => {
  parityTest('listTrueUpRequests reads the terminal requests; trueUpReservations shrinks only rows still as read, in any order', {
    methods: ['listTrueUpRequests', 'trueUpReservations', 'readJournalCounterTotals', 'getConfig', 'transaction'],
    timeout: 120_000,
  }, (engine, backend) => withHome(() => strictly(async () => {
    try {
      const ids = await settledPuts(engine, backend, ['notes/a', 'notes/b', 'notes/c', 'notes/d']);
      const label = new Map(ids.map((id, i) => [id, 'ABCD'[i]!]));
      const read = async (wanted: readonly string[]) => (await engine.listTrueUpRequests(wanted))
        .map(row => ({ ...row, id: label.get(row.id) ?? row.id, terminal_reservation: Number(row.terminal_reservation) }))
        .sort((x, y) => x.id < y.id ? -1 : 1);
      const candidates = await read([...ids, MISSING]);
      const principal = `principal:${candidates[0]!.principal_kind}:${candidates[0]!.principal_id}`;
      const columns = candidates.map(row => Object.keys(row).sort());
      const shrink = async (rows: TrueUpReservation[]) => engine.transaction(tx => tx.trueUpReservations(rows));
      const byLabel = (rows: Awaited<ReturnType<typeof read>>, l: string) => rows.find(row => row.id === l)!;
      const row = (rows: Awaited<ReturnType<typeof read>>, l: string, by: number, over: Partial<TrueUpReservation> = {}): TrueUpReservation => {
        const r = byLabel(rows, l);
        return { id: ids['ABCD'.indexOf(l)]!, old: r.terminal_reservation, kept: r.terminal_reservation - by, effects: r.effect_bytes, ...over };
      };
      // Before the pass every effect is queued: nothing is given back.
      const whileUnfinished = await shrink([row(candidates, 'A', 100)]);
      expect(await pass(engine, backend)).toBe(8);
      const settled = await read(ids);
      const before = await counters(engine, principal);
      const casMiss = await shrink([row(settled, 'A', 100, { old: byLabel(settled, 'A').terminal_reservation + 1 })]);
      const bytesMiss = await shrink([row(settled, 'A', 100, { effects: String(Number(byLabel(settled, 'A').effect_bytes) + 1) })]);
      // The same shrink in two row orders gives back the same bytes, from the same counters.
      const forward = await shrink([row(settled, 'A', 100), row(settled, 'B', 100)]);
      const afterForward = await counters(engine, principal);
      const reverse = await shrink([row(settled, 'D', 100), row(settled, 'C', 100)]);
      const afterReverse = await counters(engine, principal);
      const again = await shrink([row(settled, 'A', 100), row(settled, 'B', 100)]);
      const refusals: Record<string, string> = {};
      const refuse = async (name: string, run: () => Promise<unknown>) => { refusals[name] = await run().then(() => 'no refusal', failure); };
      await refuse('list, bad id', () => engine.listTrueUpRequests(['nope']));
      await refuse('shrink, bad id', () => shrink([{ ...row(settled, 'C', 0), id: 'not-a-uuid' }]));
      await refuse('shrink, bad effect bytes', () => shrink([{ ...row(settled, 'C', 0), effects: 'abc' }]));
      const trued = await read(ids);
      await refuse('shrink then bad id', () => engine.transaction(async tx => {
        await tx.trueUpReservations([row(trued, 'A', 10)]);
        await tx.trueUpReservations([{ ...row(trued, 'B', 10), id: 'nope' }]);
      }));
      const after = await read(ids);
      // Effect bytes count the effect data, which holds the page id; Postgres keeps its id sequences across cases, so
      // the arms compare each reservation less its effect bytes (the receipt part), and the counters by how far they fell.
      const receipt = (r: { terminal_reservation: number; effect_bytes: string }) => r.terminal_reservation - Number(r.effect_bytes);
      const fell = (from: Record<string, number>, to: Record<string, number>) => ({ brain: from.brain! - to.brain!, principal: from.principal! - to.principal! });
      const answers = {
        columns, candidates: candidates.map(({ id, terminal_reservation, unfinished, compacted, outcome }) =>
          ({ id, terminal_reservation, unfinished, compacted, outcome: outcome === null ? null : 'set' })),
        whileUnfinished, settled: settled.map(r => ({ id: r.id, receipt: receipt(r), unfinished: r.unfinished })),
        casMiss, bytesMiss, forward, forwardFell: fell(before, afterForward), reverse, reverseFell: fell(afterForward, afterReverse), again, refusals,
        after: after.map(r => ({ id: r.id, receipt: receipt(r) })), clamped: await engine.getConfig(TRUE_UP_CLAMPED_KEY),
      };
      // The pass's own true-up left each settled request what its receipt keeps.
      for (const r of settled) expect(r.terminal_reservation).toBe(retainedReceiptBytes(r, { stage: 'terminal', effects: Number(r.effect_bytes) }));
      expect(candidates.map(r => [r.id, r.unfinished])).toEqual([['A', true], ['B', true], ['C', true], ['D', true]]);
      expect(settled.every(r => !r.unfinished)).toBe(true);
      expect({ whileUnfinished, casMiss, bytesMiss, forward, reverse, again }).toEqual({ whileUnfinished: '0', casMiss: '0', bytesMiss: '0', forward: '200', reverse: '200', again: '0' });
      expect([answers.forwardFell, answers.reverseFell]).toEqual([{ brain: 200, principal: 200 }, { brain: 200, principal: 200 }]);
      expect(refusals).toEqual({
        'list, bad id': '22P02: invalid input syntax for type uuid: "nope"',
        'shrink, bad id': '22P02: invalid input syntax for type uuid: "not-a-uuid"',
        'shrink, bad effect bytes': '22P02: invalid input syntax for type bigint: "abc"',
        'shrink then bad id': '22P02: invalid input syntax for type uuid: "nope"',
      });
      // Each shrunk request lost 100 bytes; the aborted transaction undid A's further 10.
      expect(after.map(r => ({ id: r.id, reservation: r.terminal_reservation }))).toEqual(settled.map(r => ({ id: r.id, reservation: r.terminal_reservation - 100 })));
      expect(answers.clamped).toBeNull();
      return answers;
    } finally {
      await disposePersistenceConsumer(engine);
    }
  })));

  parityTest('trueUpRequests gives back the same bytes whichever order its candidate rows come in', {
    methods: ['listTrueUpRequests', 'trueUpReservations', 'lockPersistenceCounters', 'readJournalCounterTotals', 'transaction'],
    timeout: 120_000,
  }, (engine, backend) => withHome(() => strictly(async () => {
    try {
      const ids = await settledPuts(engine, backend, ['notes/a', 'notes/b', 'notes/c', 'notes/d']);
      const label = new Map(ids.map((id, i) => [id, 'ABCD'[i]!]));
      const [first] = await engine.listTrueUpRequests(ids);
      const principal = `principal:${first!.principal_kind}:${first!.principal_id}`;
      const reservations = async () => (await engine.listTrueUpRequests(ids))
        .map(r => ({ id: label.get(r.id)!, reservation: Number(r.terminal_reservation) })).sort((x, y) => x.id < y.id ? -1 : 1);
      /** trueUpRequests over `wanted`, with the candidate rows `order`ed; what it gave back, locked and shrank. */
      const trueUp = async (wanted: string[], order: (rows: unknown[]) => unknown[]) => {
        const seen: { locked: string[][]; shrunk: string[][] } = { locked: [], shrunk: [] };
        const target = engine as unknown as Record<string, unknown>;
        const list = engine.listTrueUpRequests.bind(engine);
        target.listTrueUpRequests = async (requested: readonly string[]) => order(await list(requested));
        try {
          const freed = await tappingTransactions(engine, (key, tx) => {
            if (key === 'lockPersistenceCounters') return (keys: string[]) => { seen.locked.push([...keys]); return tx.lockPersistenceCounters(keys); };
            if (key === 'trueUpReservations') return (rows: TrueUpReservation[]) => { seen.shrunk.push(rows.map(r => label.get(r.id)!)); return tx.trueUpReservations(rows); };
            return undefined;
          }, () => trueUpRequests(engine, wanted));
          return { freed, locked: seen.locked.map(keys => keys.map(k => k === principal ? 'principal' : k)), shrunk: seen.shrunk };
        } finally {
          delete target.listTrueUpRequests;
        }
      };
      const byId = (rows: unknown[]) => [...rows].sort((x, y) => String(label.get((x as { id: string }).id)) < String(label.get((y as { id: string }).id)) ? -1 : 1);
      // Before the pass every effect is queued: trueUpRequests skips each request itself and opens no transaction.
      const whileUnfinished = await trueUp(ids, rows => byId(rows));
      // The pass settles every effect; its own true-up is hidden, so the requests reach trueUpRequests unshrunk.
      expect(await tappingTransactions(engine, key => key === 'trueUpReservations' ? async () => '0' : undefined, () => pass(engine, backend))).toBe(8);
      const before = { reservations: await reservations(), counters: await counters(engine, principal) };
      const forward = await trueUp([ids[0]!, ids[1]!], rows => byId(rows));
      const middle = await counters(engine, principal);
      const reversed = await trueUp([ids[2]!, ids[3]!], rows => byId(rows).reverse());
      const after = { reservations: await reservations(), counters: await counters(engine, principal) };
      // Postgres keeps its id sequences across cases and the effect bytes hold the page id, so the arms compare what the
      // two orders did relative to each other and to the receipt formula, not the bytes themselves.
      const rows = await engine.listTrueUpRequests(ids);
      const atFormula = rows.every(r => Number(r.terminal_reservation) === retainedReceiptBytes(r, { stage: 'terminal', effects: Number(r.effect_bytes) }));
      const answers = { whileUnfinished, unshrunk: before.reservations, forward: { locked: forward.locked, shrunk: forward.shrunk }, reversed: { locked: reversed.locked, shrunk: reversed.shrunk },
        sameFreed: reversed.freed === forward.freed, atFormula };
      expect(atFormula).toBe(true);
      expect(whileUnfinished).toEqual({ freed: 0, locked: [], shrunk: [] });
      expect(forward.shrunk).toEqual([['A', 'B']]);
      expect(reversed.shrunk).toEqual([['D', 'C']]);
      // The same keys are locked (sorted once more by lockPersistenceCounters) and the same bytes come back.
      expect(reversed.locked).toEqual(forward.locked);
      expect(forward.freed).toBeGreaterThan(0);
      expect(reversed.freed).toBe(forward.freed);
      const freedEach = before.reservations[0]!.reservation - after.reservations[0]!.reservation;
      expect(after.reservations.map(r => before.reservations.find(b => b.id === r.id)!.reservation - r.reservation)).toEqual([freedEach, freedEach, freedEach, freedEach]);
      expect(forward.freed).toBe(2 * freedEach);
      expect(middle).toEqual({ brain: before.counters.brain! - forward.freed, principal: before.counters.principal! - forward.freed });
      expect(after.counters).toEqual({ brain: middle.brain! - reversed.freed, principal: middle.principal! - reversed.freed });
      return answers;
    } finally {
      await disposePersistenceConsumer(engine);
    }
  })));

  parityTest('the shadow follows the members as master\'s shadow followed its raw statements', {
    methods: ['listTrueUpRequests', 'trueUpReservations', 'transaction'],
    timeout: 60_000,
  }, (engine, backend) => strictly(async () => {
    const shadowed = (batches: Array<{ items: Invalidation[] }>) => wrapShadowEngine(engine, { counters: newMirrorCounters(), offer: () => {}, active: () => true } as never,
      { sampleRate: 0, follow: { sink: { publish: (b: { items: Invalidation[] }) => { batches.push(b); } } } } as never) as BrainEngine;
    const rows: TrueUpReservation[] = [{ id: MISSING, old: 2048, kept: 1024, effects: '0' }];
    const params = [[MISSING], [2048], [1024], ['0']];
    const relations = ['persistence_requests', 'persistence_counters', 'config'];
    // What master's shadow published: nothing for the read, one relation item per table the write names.
    const master = (reason: string): Array<{ items: Invalidation[] }> => [{ items: relations.map(relation => ({ kind: 'relation', relation, reason }) as Invalidation) }];
    const run = async (s: BrainEngine, raw: boolean) => {
      if (raw) await s.executeRaw(MASTER_SQL.list, [[MISSING]]);
      else await s.listTrueUpRequests([MISSING]);
      await s.transaction(async tx => {
        if (raw) await tx.executeRaw(MASTER_SQL.write, params);
        else await tx.trueUpReservations(rows);
      });
      await new Promise(resolve => setImmediate(resolve));
    };
    const sorted = (batches: Array<{ items: Invalidation[] }>) => batches.map(b => [...b.items].sort((x, y) =>
      String((x as { relation?: string }).relation) < String((y as { relation?: string }).relation) ? -1 : 1));
    const batches: Array<{ items: Invalidation[] }> = [];
    await run(shadowed(batches), false);
    if (backend !== 'rust') {
      const raw: Array<{ items: Invalidation[] }> = [];
      await run(shadowed(raw), true);
      expect(sorted(raw)).toEqual(sorted(master('raw_sql')));
    }
    const plans = { journalFollowed: ['persistence_requests', 'pages'], countersFollowed: ['persistence_counters'], configFollowed: ['config'], pagesOnly: ['pages'] };
    const answers = { batches: sorted(batches), effect: await followerEffect(batches, plans), masterEffect: await followerEffect(master('raw_sql'), plans) };
    // The one difference: the items are labelled relation_level, where master's raw statement was labelled raw_sql.
    expect(answers.batches).toEqual(sorted(master('relation_level')));
    expect(answers.effect).toEqual(answers.masterEffect);
    for (const [plan, relation] of [['journalFollowed', 'persistence_requests'], ['countersFollowed', 'persistence_counters'], ['configFollowed', 'config']] as const) {
      expect((answers.effect[plan] as { open: { dirty: string[] } })).toMatchObject({ open: { dirty: [relation] } });
    }
    expect((answers.effect.pagesOnly as { open: { dirty: string[] }; lostAfterClose: string[] })).toMatchObject({ open: { dirty: [] }, lostAfterClose: [] });
    return answers;
  }));
});

describe('the true-up statements are master\'s', () => {
  test('each constant is the literal receipt-true-up.ts sent at c089be6342, with its constants written out', () => {
    expect(TRUE_UP_REQUESTS_SQL).toBe(MASTER_SQL.list);
    expect(TRUE_UP_RESERVATIONS_SQL).toBe(MASTER_SQL.write);
  });

  test('a sampled write books under master\'s family, and neither write is a pilot write', () => {
    const rows: TrueUpReservation[] = [{ id: MISSING, old: 2048, kept: 1024, effects: '0' }];
    const rawArgs = [MASTER_SQL.write, [[MISSING], [2048], [1024], ['0']]];
    const member = writeFamily('trueUpReservations', sampledStatements('trueUpReservations', [rows]), [rows]);
    const raw = writeFamily('executeRaw', sampledStatements('executeRaw', rawArgs), rawArgs);
    expect({ member, raw }).toEqual({ member: 'persistence_requests', raw: 'persistence_requests' });
    expect([PILOT_WRITES.has('trueUpReservations'), PILOT_WRITES.has('executeRaw')]).toEqual([false, false]);
  });

  test('each member sends master\'s text, with its parameters, on the handle it is called on', async () => {
    const sqlArms = arms().filter(arm => arm.backend !== 'rust');
    expect(sqlArms.length).toBeGreaterThan(0);
    for (const arm of sqlArms) {
      await resetArm(arm);
      const kind = arm.backend as 'pglite' | 'postgres';
      const engine = arm.engine;
      const rows: TrueUpReservation[] = [{ id: MISSING, old: 2048, kept: 1024, effects: '0' }];
      const sent = async (raw: boolean) => {
        const root = recordingEngine(kind, engine);
        if (raw) await root.engine.executeRaw(MASTER_SQL.list, [[MISSING]]);
        else await root.engine.listTrueUpRequests([MISSING]);
        const inner: Array<{ sql: string; params: unknown }> = [];
        await engine.transaction(async tx => {
          const rec = recordingEngine(kind, tx);
          if (raw) await rec.engine.executeRaw(MASTER_SQL.write, [[MISSING], [2048], [1024], ['0']]);
          else await rec.engine.trueUpReservations(rows);
          inner.push(...rec.statements);
        });
        return { root: root.statements.map(s => ({ sql: s.sql, params: s.params })), tx: inner.map(s => ({ sql: s.sql, params: s.params })) };
      };
      const expected = {
        root: [{ sql: MASTER_SQL.list, params: [[MISSING]] }],
        tx: [{ sql: MASTER_SQL.write, params: [[MISSING], [2048], [1024], ['0']] }],
      };
      expect({ kind, members: await sent(false), master: await sent(true) }).toEqual({ kind, members: expected, master: expected });
    }
  });
});

// Every parity case compares on the Rust arm.
test('the Rust arm compares every true-up case', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-true-up.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 3, refused: 0, diverged: 0 });
});
