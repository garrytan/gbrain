/**
 * Pilot cross-check for MIG-09 (reference: pilot/reference/MIG-09.json on vorflux/pilot-neon-reference @ 57f41f4054ae,
 * observed on real PGLite 0.4.3 and PostgreSQL 16.14).
 *
 * Failback's explicit-id replay (`upsertRowsById`, src/core/engine-sql/failback-copy.ts) must never move the `files` id
 * sequence backwards, in a replay that commits or one that rolls back, and must move a sequence that is behind the
 * replayed ids so the next nextval is MAX(id) + 1. Each scenario pins the reference's exact post-state (last_value,
 * is_called, pg_sequence_last_value where the reference gives one) and the next nextval.
 *
 * Arms: real PGLite always; real Postgres when DATABASE_URL is set. The Rust engine has no raw SQL sequence, so this
 * member has no Rust arm. No stubs.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { upsertRowsById } from '../src/core/engine-sql/failback-copy.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { openPglite } from './helpers/failback-world.ts';

const URL_ = process.env.DATABASE_URL;
const arms: Array<{ name: string; open: () => Promise<{ engine: BrainEngine; close(): Promise<void> }> }> = [{ name: 'PGLite', open: openPglite }];
if (URL_) arms.push({ name: 'Postgres', open: async () => { const r = await isolatedPersistencePostgres(URL_); return { engine: r.engine, close: r.close }; } });

const COLS = ['id', 'filename', 'storage_path', 'content_hash'] as const;
const file = (id: number): unknown[] => [id, `f${id}`, `/s/${id}`, `h${id}`];
const SEQ = `pg_get_serial_sequence('files', 'id')`;

type PostState = { last_value: number; is_called: boolean; pg_sequence_last_value?: number | null };
interface Scenario {
  existing_row_ids: number[];
  initial_setval: [number, boolean];
  replayed_row_ids: number[];
  transaction_outcome: 'commit' | 'rollback';
  post_state?: PostState;
  accepted_post_states?: PostState[];
  nextval: number;
}

// Inputs and exact expected outputs copied from MIG-09.json (input.scenarios + exact_expected_output.scenarios).
const SCENARIOS: Record<string, Scenario> = {
  scenario1_uncalled_101_max80_rollback: {
    existing_row_ids: [80], initial_setval: [101, false], replayed_row_ids: [80], transaction_outcome: 'rollback',
    post_state: { last_value: 101, is_called: false, pg_sequence_last_value: null }, nextval: 101,
  },
  scenario2_called_100_max80_rollback: {
    existing_row_ids: [80], initial_setval: [100, true], replayed_row_ids: [80], transaction_outcome: 'rollback',
    post_state: { last_value: 100, is_called: true, pg_sequence_last_value: 100 }, nextval: 101,
  },
  scenario3_uncalled_101_max80_commit: {
    existing_row_ids: [80], initial_setval: [101, false], replayed_row_ids: [80], transaction_outcome: 'commit',
    post_state: { last_value: 101, is_called: false, pg_sequence_last_value: null }, nextval: 101,
  },
  scenario4_uncalled_101_replay101_commit: {
    existing_row_ids: [], initial_setval: [101, false], replayed_row_ids: [101], transaction_outcome: 'commit',
    accepted_post_states: [{ last_value: 101, is_called: true }, { last_value: 102, is_called: false }], nextval: 102,
  },
  scenario5_fresh_1_replay80_commit: {
    existing_row_ids: [], initial_setval: [1, false], replayed_row_ids: [80], transaction_outcome: 'commit',
    accepted_post_states: [{ last_value: 80, is_called: true }, { last_value: 81, is_called: false }], nextval: 81,
  },
};

async function sequenceState(e: BrainEngine): Promise<Required<PostState>> {
  const [row] = await e.executeRaw<{ last_value: string; is_called: boolean }>(
    `SELECT last_value::text AS last_value, is_called FROM public.files_id_seq`);
  const [pg] = await e.executeRaw<{ v: string | null }>(`SELECT pg_sequence_last_value(${SEQ}::regclass)::text AS v`);
  return { last_value: Number(row!.last_value), is_called: row!.is_called, pg_sequence_last_value: pg!.v === null ? null : Number(pg!.v) };
}

async function runScenario(e: BrainEngine, s: Scenario) {
  await e.executeRaw('DELETE FROM files');
  for (const id of s.existing_row_ids) {
    await e.executeRaw('INSERT INTO files (id, filename, storage_path, content_hash) VALUES ($1, $2, $3, $4)', file(id));
  }
  await e.executeRaw(`SELECT setval(${SEQ}, ${s.initial_setval[0]}, ${s.initial_setval[1]})`);
  const rows = s.replayed_row_ids.map(file);
  let rolledBack = false;
  if (s.transaction_outcome === 'rollback') {
    const failure = new Error('replay failed after the upsert');
    await e.transaction(async tx => { await upsertRowsById(tx, 'files', COLS, rows); throw failure; })
      .catch((err: unknown) => { if (err !== failure && (err as Error).message !== failure.message) throw err; rolledBack = true; });
    expect(rolledBack).toBe(true);
  } else {
    await e.transaction(async tx => { await upsertRowsById(tx, 'files', COLS, rows); });
  }
  const post = await sequenceState(e);
  const next = Number((await e.executeRaw<{ n: string }>(`SELECT nextval(${SEQ})::text AS n`))[0]!.n);
  return { post, nextval: next, rolledBack };
}

for (const arm of arms) {
  describe(`MIG-09 reference cases on ${arm.name}`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    beforeAll(async () => {
      ({ engine, close } = await arm.open());
      await engine.putPage('notes/example', { type: 'note', title: 'Example', compiled_truth: 'body', frontmatter: {} });
    }, 120_000);
    afterAll(async () => { await close?.(); });

    for (const [name, s] of Object.entries(SCENARIOS)) {
      test(name, async () => {
        const got = await runScenario(engine, s);
        console.log(`[MIG-09 ${arm.name}] ${name}: ${JSON.stringify(got)}`);
        if (s.post_state) {
          expect(got.post).toEqual({ ...s.post_state, pg_sequence_last_value: s.post_state.pg_sequence_last_value ?? null });
        } else {
          const pair = { last_value: got.post.last_value, is_called: got.post.is_called };
          expect(s.accepted_post_states!).toContainEqual(pair);
        }
        expect(got.nextval).toBe(s.nextval);
      }, 60_000);
    }
  });
}
