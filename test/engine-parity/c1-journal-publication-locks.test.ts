/**
 * C1 journal parity: the request-row checks and locks of a publication (persistence/coordinator.ts `publishMutation`)
 * as typed engine members, on every arm (PGLite always; Postgres with DATABASE_URL; Rust through
 * test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: `worktreeRecoveryBlocked(worktree, exclude)` is true while a request on the worktree other than
 *    `exclude`, or an effect on it, holds a recovery record. In the publication transaction, `lockPublicationSource`
 *    locks the source row and answers nothing (a missing source too), `lockWriteRequestForPublication` returns the
 *    request row (null when it is missing) and `startWriteRequestPublication` stamps `publication_started` and returns
 *    the stamped row (null when it is missing). The returned rows have the same columns and value types on every arm.
 *    An id that is not a uuid refuses with 22P02 and a NUL byte with 22021, with master's messages; inside the
 *    transaction the refusal aborts it, so the request stays `running` and an earlier stamp is undone.
 *  - Same SQL: on PGLite and Postgres each member sends the text coordinator.ts sent as raw SQL (at 9e4ab8512b), with
 *    the same parameters, on the handle it is called on (the transaction's inside one).
 *  - Regression: on a Rust brain these four statements went through `executeRaw`, which the Rust engine never serves,
 *    so a bound publication stopped before it published.
 *  - Shadow: master sent these statements as raw SQL, so its shadow published nothing for the three reads and locks
 *    and a relation item on persistence_requests for the stamp. The members publish the same, with the stamp's item
 *    labelled relation_level instead of raw_sql (the follower never reads the label), so the follower's effect is
 *    master's on every arm.
 *  - Why existing coverage misses it: c1-carry-journal.test.ts covers the publication journal store's own methods,
 *    which master's coordinator did not call here, and the persistence tests drive publishMutation on SQL arms only.
 *  - Seam: none. Real engines and real claims (stampWriteClaim); the effect recovery is seeded through the
 *    publication journal store. Ids are labelled; times are left out.
 *
 * Strict: a typed `engine_capability_missing` from any call fails the case, and the trailing tally pin fails when the
 * Rust arm stops comparing a case.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RecoveryRecord, WriteRequest } from '../../src/core/persistence/model.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { admitWrite, seedWorktree } from './persistence-fixtures.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { recordingEngine } from '../helpers/shadow-journal-delegates.ts';
import { wrapShadowEngine } from '../../src/shadow/wrapper.ts';
import { newMirrorCounters } from '../../src/shadow/mirror.ts';
import type { Invalidation } from '../../src/shadow/invalidations.ts';
import { followerEffect } from './shadow-follower-effect.ts';

const { parityTest, arms, resetArm } = parityArms(testBackends());

const WRITER = 'e0000000-0000-4000-8000-0000000000d1';
const HOST = 'e0000000-0000-4000-8000-0000000000d2';
const TOKEN = 'e4000000-0000-4000-8000-0000000000a1';
const MISSING = 'e4000000-0000-4000-8000-0000000000ff';

/** The statements coordinator.ts `publishMutation` sent as raw SQL at 9e4ab8512b, byte for byte. */
const MASTER_SQL = {
  recoveryBlocked: `SELECT 1 FROM persistence_requests
        WHERE worktree_id=$1::uuid AND id<>$2::uuid AND recovery IS NOT NULL
        UNION ALL SELECT 1 FROM persistence_effects WHERE worktree_id=$1::uuid AND recovery IS NOT NULL LIMIT 1`,
  lockSource: 'SELECT id FROM sources WHERE id=$1 FOR UPDATE',
  start: 'UPDATE persistence_requests SET publication_started=true WHERE id=$1::uuid RETURNING *',
  lock: 'SELECT * FROM persistence_requests WHERE id=$1::uuid FOR UPDATE',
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

const requestId = (n: number) => `e4100000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** Admits one put from WRITER on `worktree` and claims it under TOKEN. */
async function claimed(engine: BrainEngine, worktree: string, n: number): Promise<string> {
  const id = await admitWrite(engine, WRITER, worktree, requestId(n), 'put', { kind: 'put' });
  await engine.stampWriteClaim(id, TOKEN, 60_000, JSON.stringify({ phase: 'publishing', token: TOKEN }));
  return id;
}

/** Records `recovery` on the running request `id` and reserves its bytes on the request's counters. */
async function recordRecovery(engine: BrainEngine, id: string, worktree: string): Promise<void> {
  const recovery: RecoveryRecord = { version: 3, target: 'pages', root: 'brain', ownerEpoch: '1', attempt: 'a1', files: [] };
  const keys = [`principal:local_cli:${WRITER}`, 'brain', `worktree:${worktree}`];
  const recorded = await engine.transaction(async tx => (await tx.publicationJournalStore()).recordRecovery({ id, executionToken: TOKEN, recovery, bytes: 40, keys }, true));
  expect(recorded).toBe(true);
}

/**
 * Queues one git effect for request `id` on `worktree`; its id as the effect worker selects it (the only effect in the
 * brain; HOST owns the worktree, and nothing on it holds a recovery yet). A Rust store keys effects by number.
 */
async function queuedEffect(engine: BrainEngine, id: string, worktree: string): Promise<string> {
  const incarnation = (await engine.readSourceMembership('default'))!.incarnation;
  await engine.transaction(async tx => {
    await tx.declarePersistence();
    await tx.insertPublicationEffects({ requestId: id, revision: null, sourceId: 'default', sourceIncarnation: incarnation, worktreeId: worktree,
      effects: [{ kind: 'git', data: { slug: 'people/alice-example' } }] });
  });
  const effect = await engine.selectClaimableEffect<{ id: string | number; request_id: string }>(HOST, []);
  expect(effect?.request_id).toBe(id);
  return effect!.id as string;
}

/** Gives effect `effectId` a recovery record. */
async function recoveringEffect(engine: BrainEngine, effectId: string): Promise<void> {
  await engine.transaction(async tx => (await tx.publicationJournalStore()).growRecoveryStaging('persistence_effects', effectId, { version: 1, effect: 'git' }, 0));
}

/** A row's columns and the type of each value (Date, null, array, or typeof; a bigint, as postgres.js reads int8, counts as a number), in column order. */
function rowShape(row: Record<string, unknown> | null): Record<string, string> | null {
  if (!row) return null;
  return Object.fromEntries(Object.keys(row).sort().map(key => {
    const value = row[key];
    return [key, value instanceof Date ? 'Date' : value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value === 'bigint' ? 'number' : typeof value];
  }));
}

/** The publication fields of a request row, with the token labelled. */
function publication(row: WriteRequest | null) {
  if (!row) return null;
  return { request_id: row.request_id, state: row.state, token: row.execution_token === TOKEN ? '<token>' : row.execution_token,
    publication_started: row.publication_started ?? null };
}

/** The error code and message a call ends with. */
const failure = (e: unknown) => `${(e as { code?: string }).code ?? 'no code'}: ${(e as Error).message ?? ''}`;

describe('engine parity: C1 journal publication checks and locks', () => {
  parityTest('the recovery recheck sees another request\'s or an effect\'s recovery; the locks return the row and the stamp marks it', {
    methods: ['worktreeRecoveryBlocked', 'lockPublicationSource', 'lockWriteRequestForPublication', 'startWriteRequestPublication', 'stampWriteClaim', 'selectClaimableEffect',
      'readWriteRequestById', 'transaction'],
    timeout: 60_000,
  }, (engine) => strictly(async () => {
    const worktree = await seedWorktree(engine, HOST);
    const otherWorktree = await seedWorktree(engine, HOST);
    const first = await claimed(engine, worktree, 1);
    const second = await claimed(engine, worktree, 2);
    const elsewhere = await claimed(engine, otherWorktree, 3);
    const blocked = async () => ({
      excludingFirst: await engine.worktreeRecoveryBlocked(worktree, first),
      excludingSecond: await engine.worktreeRecoveryBlocked(worktree, second),
      otherWorktree: await engine.worktreeRecoveryBlocked(otherWorktree, elsewhere),
      missingWorktree: await engine.worktreeRecoveryBlocked(MISSING, first),
    });
    const effectId = await queuedEffect(engine, second, worktree);
    const before = await blocked();
    await recordRecovery(engine, first, worktree);
    const requestRecovery = await blocked();
    await recoveringEffect(engine, effectId);
    const effectRecovery = await blocked();
    const inTransaction = await engine.transaction(async tx => {
      const source = await tx.lockPublicationSource('default');
      const missingSource = await tx.lockPublicationSource('no-such-source');
      const locked = await tx.lockWriteRequestForPublication(second);
      const lockedMissing = await tx.lockWriteRequestForPublication(MISSING);
      const started = await tx.startWriteRequestPublication(second);
      const startedMissing = await tx.startWriteRequestPublication(MISSING);
      return {
        source: source === undefined ? 'undefined' : source, missingSource: missingSource === undefined ? 'undefined' : missingSource,
        locked: publication(locked), lockedShape: rowShape(locked as unknown as Record<string, unknown>), lockedMissing,
        started: publication(started), startedShape: rowShape(started as unknown as Record<string, unknown>), startedMissing,
      };
    });
    const after = { second: publication(await engine.readWriteRequestById(second) as WriteRequest | null),
      first: publication(await engine.readWriteRequestById(first) as WriteRequest | null) };
    const answers = { before, requestRecovery, effectRecovery, inTransaction, after };
    const running = (n: number, started: boolean) => ({ request_id: requestId(n), state: 'running', token: '<token>', publication_started: started });
    expect({ ...answers, inTransaction: { ...inTransaction, lockedShape: undefined, startedShape: undefined } } as unknown).toEqual({
      before: { excludingFirst: false, excludingSecond: false, otherWorktree: false, missingWorktree: false },
      requestRecovery: { excludingFirst: false, excludingSecond: true, otherWorktree: false, missingWorktree: false },
      effectRecovery: { excludingFirst: true, excludingSecond: true, otherWorktree: false, missingWorktree: false },
      inTransaction: { source: 'undefined', missingSource: 'undefined', locked: running(2, false), lockedShape: undefined, lockedMissing: null,
        started: running(2, true), startedShape: undefined, startedMissing: null },
      after: { second: running(2, true), first: running(1, false) },
    });
    // The stamped row is the locked row with the stamp: the same columns, each of the same type.
    expect(inTransaction.startedShape).toEqual(inTransaction.lockedShape);
    expect(Object.keys(inTransaction.lockedShape ?? {}).length).toBeGreaterThan(20);
    return answers;
  }));

  parityTest('a member that refuses inside the publication transaction aborts it: same code and message, the request still running, the stamp undone', {
    methods: ['worktreeRecoveryBlocked', 'lockPublicationSource', 'lockWriteRequestForPublication', 'startWriteRequestPublication', 'readWriteRequestById', 'transaction'],
    timeout: 60_000,
  }, (engine) => strictly(async () => {
    const worktree = await seedWorktree(engine, HOST);
    const id = await claimed(engine, worktree, 11);
    const refusals: Record<string, string> = {};
    const refuse = async (name: string, run: () => Promise<unknown>) => { refusals[name] = await run().then(() => 'no refusal', failure); };
    await refuse('recheck, bad worktree', () => engine.worktreeRecoveryBlocked('not-a-uuid', id));
    await refuse('recheck, bad exclude', () => engine.worktreeRecoveryBlocked(worktree, 'nope'));
    await refuse('recheck, both bad', () => engine.worktreeRecoveryBlocked('bad-worktree', 'bad-exclude'));
    await refuse('stamp then bad lock', () => engine.transaction(async tx => {
      await tx.startWriteRequestPublication(id);
      await tx.lockWriteRequestForPublication('not-a-uuid');
    }));
    await refuse('stamp then bad stamp', () => engine.transaction(async tx => {
      await tx.startWriteRequestPublication(id);
      await tx.startWriteRequestPublication('nope');
    }));
    await refuse('stamp then NUL source', () => engine.transaction(async tx => {
      await tx.startWriteRequestPublication(id);
      await tx.lockPublicationSource('def\0ault');
    }));
    const row = publication(await engine.readWriteRequestById(id) as WriteRequest | null);
    expect({ refusals, row } as unknown).toEqual({
      refusals: {
        'recheck, bad worktree': '22P02: invalid input syntax for type uuid: "not-a-uuid"',
        'recheck, bad exclude': '22P02: invalid input syntax for type uuid: "nope"',
        'recheck, both bad': '22P02: invalid input syntax for type uuid: "bad-worktree"',
        'stamp then bad lock': '22P02: invalid input syntax for type uuid: "not-a-uuid"',
        'stamp then bad stamp': '22P02: invalid input syntax for type uuid: "nope"',
        'stamp then NUL source': '22021: invalid byte sequence for encoding "UTF8": 0x00',
      },
      row: { request_id: requestId(11), state: 'running', token: '<token>', publication_started: false },
    });
    return { refusals, row };
  }));

  parityTest('the shadow follows the members as master\'s shadow followed its raw statements', {
    methods: ['worktreeRecoveryBlocked', 'lockPublicationSource', 'lockWriteRequestForPublication', 'startWriteRequestPublication', 'transaction'],
    timeout: 60_000,
  }, (engine, backend) => strictly(async () => {
    const worktree = await seedWorktree(engine, HOST);
    const id = await claimed(engine, worktree, 21);
    const shadowed = (batches: Array<{ items: Invalidation[] }>) => wrapShadowEngine(engine, { counters: newMirrorCounters(), offer: () => {}, active: () => true } as never,
      { sampleRate: 0, follow: { sink: { publish: (b: { items: Invalidation[] }) => { batches.push(b); } } } } as never) as BrainEngine;
    // What master's shadow published for its raw statements (the recheck on the engine, the rest in one publication
    // transaction): nothing for the reads and locks, and one relation item for the stamp.
    const master = (reason: string): Array<{ items: Invalidation[] }> => [{ items: [{ kind: 'relation', relation: 'persistence_requests', reason }] }];
    const run = async (s: BrainEngine, raw: boolean) => {
      if (raw) await s.executeRaw(MASTER_SQL.recoveryBlocked, [worktree, id]);
      else await s.worktreeRecoveryBlocked(worktree, id);
      await s.transaction(async tx => {
        if (raw) {
          await tx.executeRaw(MASTER_SQL.lockSource, ['default']);
          await tx.executeRaw(MASTER_SQL.lock, [id]);
          await tx.executeRaw(MASTER_SQL.start, [id]);
        } else {
          await tx.lockPublicationSource('default');
          await tx.lockWriteRequestForPublication(id);
          await tx.startWriteRequestPublication(id);
        }
      });
      await new Promise(resolve => setImmediate(resolve));
    };
    const batches: Array<{ items: Invalidation[] }> = [];
    await run(shadowed(batches), false);
    // On the SQL arms, master's raw statements through the same wrapper publish what `master` says.
    if (backend !== 'rust') {
      const raw: Array<{ items: Invalidation[] }> = [];
      await run(shadowed(raw), true);
      expect(raw.map(b => b.items)).toEqual(master('raw_sql').map(b => b.items));
    }
    const plans = { journalFollowed: ['persistence_requests', 'pages'], pagesOnly: ['pages'], sourcesFollowed: ['sources', 'persistence_requests'] };
    const answers = { batches: batches.map(b => b.items), effect: await followerEffect(batches, plans), masterEffect: await followerEffect(master('raw_sql'), plans) };
    // The one difference: the stamp's item is labelled relation_level, where master's raw statement was labelled raw_sql.
    expect(answers.batches).toEqual(master('relation_level').map(b => b.items));
    expect(answers.effect).toEqual(answers.masterEffect);
    for (const plan of ['journalFollowed', 'sourcesFollowed'] as const) {
      expect((answers.effect[plan] as { open: { dirty: string[] }; lostAfterClose: string[] })).toMatchObject({ open: { dirty: ['persistence_requests'] }, lostAfterClose: ['published_after_close'] });
    }
    expect((answers.effect.pagesOnly as { open: { dirty: string[] }; lostAfterClose: string[] })).toMatchObject({ open: { dirty: [] }, lostAfterClose: [] });
    return answers;
  }));
});

describe('the SQL arms send master\'s statements', () => {
  test('each member sends the text coordinator.ts sent, with its parameters, on the handle it is called on', async () => {
    const sqlArms = arms().filter(arm => arm.backend !== 'rust');
    expect(sqlArms.length).toBeGreaterThan(0);
    const seen: Record<string, unknown> = {};
    for (const arm of sqlArms) {
      await resetArm(arm);
      const kind = arm.backend as 'pglite' | 'postgres';
      const engine = arm.engine;
      const worktree = await seedWorktree(engine, HOST);
      const id = await claimed(engine, worktree, 31);
      // The member's statements, then master's raw statements through the same recorder: the two lists are equal.
      const sent = async (raw: boolean) => {
        const root = recordingEngine(kind, engine);
        if (raw) await root.engine.executeRaw(MASTER_SQL.recoveryBlocked, [worktree, id]);
        else await root.engine.worktreeRecoveryBlocked(worktree, id);
        const inner: Array<{ sql: string; params: unknown }> = [];
        // Recorded on the transaction engine: a statement seen here went through the transaction's handle.
        await engine.transaction(async tx => {
          const rec = recordingEngine(kind, tx);
          if (raw) {
            await rec.engine.executeRaw(MASTER_SQL.lockSource, ['default']);
            await rec.engine.executeRaw(MASTER_SQL.lock, [id]);
            await rec.engine.executeRaw(MASTER_SQL.start, [id]);
          } else {
            await rec.engine.lockPublicationSource('default');
            await rec.engine.lockWriteRequestForPublication(id);
            await rec.engine.startWriteRequestPublication(id);
          }
          inner.push(...rec.statements);
        });
        return { root: root.statements.map(s => ({ sql: s.sql, params: s.params })), tx: inner.map(s => ({ sql: s.sql, params: s.params })) };
      };
      seen[kind] = { members: await sent(false), master: await sent(true) };
      const expected = {
        root: [{ sql: MASTER_SQL.recoveryBlocked, params: [worktree, id] }],
        tx: [{ sql: MASTER_SQL.lockSource, params: ['default'] }, { sql: MASTER_SQL.lock, params: [id] }, { sql: MASTER_SQL.start, params: [id] }],
      };
      expect(seen[kind]).toEqual({ members: expected, master: expected });
    }
  });
});

// Every parity case compares on the Rust arm.
test('the Rust arm compares every publication check and lock case', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-journal-publication-locks.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 3, refused: 0, diverged: 0 });
});
