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
import { expireDeferredWrites } from '../../src/core/persistence/refresh-barrier.ts';
import type { WriteRequest } from '../../src/core/persistence/model.ts';
import { REFRESH_BARRIER_MAX_WAIT_MS_SQL, OVERDUE_HOLD_LOCK_SQL } from '../../src/core/engine-sql/persistence-owner-scans.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { admitWrite, seedDrainingRefresh, seedImportHold, seedWorktree } from './persistence-fixtures.ts';
import { testBackends } from '../helpers/test-backends.ts';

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
});

// Every case compares on the Rust arm.
test('the Rust arm compares every deferred-write expiry case', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-journal-tick.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 2, refused: 0, diverged: 0 });
});
