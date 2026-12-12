/**
 * MIG-09 verifier (Astra audit 2): failback's explicit-id replay (src/core/engine-sql/failback-copy.ts `upsertRowsById`)
 * must never move a table's id sequence backwards, in a replay that commits or one that rolls back.
 *
 * Authoring gate (docs/TESTING.md): (1) protects the old primary after a failback: a sequence change does not roll back
 * with its transaction, so a replay that rewinds the sequence and then fails leaves the next writes with ids the table
 * already issued. (2) Fails when the replay sets the sequence to the highest surviving id below the value it had issued
 * (called or not yet called), when a not-yet-called sequence is marked called at a lower value, when a sequence behind
 * the replayed ids is not moved above them, or when a replay of no rows touches the sequence. The expected next id is
 * PostgreSQL's own answer: max(the next value before the replay, highest id + 1). (3) No other test pins the
 * not-yet-called case. (4) Real PGLite and, when DATABASE_URL is set, real Postgres; no stubs.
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
const nextId = async (e: BrainEngine): Promise<number> =>
  Number((await e.executeRaw<{ n: string }>(`SELECT nextval(${SEQ})::text AS n`))[0]!.n);
/** setval(seq, to, called): called=false means the next nextval returns `to` itself. */
const setSequence = (e: BrainEngine, to: number, called = true): Promise<unknown> =>
  e.executeRaw(`SELECT setval(${SEQ}, ${to}, ${called})`);
const seedRows = async (e: BrainEngine, ids: number[]): Promise<void> => {
  await e.executeRaw('DELETE FROM files');
  for (const id of ids) await e.executeRaw('INSERT INTO files (id, filename, storage_path, content_hash) VALUES ($1, $2, $3, $4)', file(id));
};
const failedReplay = async (e: BrainEngine, rows: unknown[][]): Promise<void> => {
  const failure = new Error('replay failed after the upsert');
  await expect(e.transaction(async tx => {
    await upsertRowsById(tx, 'files', COLS, rows);
    throw failure;
  })).rejects.toThrow(failure.message);
};

for (const arm of arms) {
  describe(`MIG-09 failback replay keeps the id sequence on ${arm.name}`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    beforeAll(async () => { ({ engine, close } = await arm.open()); }, 120_000);
    afterAll(async () => { await close?.(); });

    test('called sequence at 100, rows end at 80, replay commits: next id is 101', async () => {
      await seedRows(engine, [79, 80]);
      await setSequence(engine, 100);
      await upsertRowsById(engine, 'files', COLS, [file(79), file(80)]);
      expect(await nextId(engine)).toBe(101);
    }, 60_000);

    test('called sequence at 100, rows end at 80, replay rolls back: next id is 101', async () => {
      await seedRows(engine, [79, 80]);
      await setSequence(engine, 100);
      await failedReplay(engine, [file(80)]);
      expect(await nextId(engine)).toBe(101);
    }, 60_000);

    test('not-yet-called sequence at 101, rows end at 80, replay commits: next id is 101', async () => {
      await seedRows(engine, [79, 80]);
      await setSequence(engine, 101, false);
      await upsertRowsById(engine, 'files', COLS, [file(79), file(80)]);
      expect(await nextId(engine)).toBe(101);
    }, 60_000);

    test('not-yet-called sequence at 101, rows end at 80, replay rolls back: next id is 101', async () => {
      await seedRows(engine, [79, 80]);
      await setSequence(engine, 101, false);
      await failedReplay(engine, [file(80)]);
      expect(await nextId(engine)).toBe(101);
    }, 60_000);

    test('sequence behind the replayed ids moves to the highest id + 1', async () => {
      await seedRows(engine, []);
      await setSequence(engine, 3);
      await upsertRowsById(engine, 'files', COLS, [file(500), file(250)]);
      const next = await nextId(engine);
      expect(next).toBe(501);
      await engine.executeRaw('INSERT INTO files (id, filename, storage_path, content_hash) VALUES ($1, $2, $3, $4)', file(next));
    }, 60_000);

    test('not-yet-called sequence behind the replayed ids moves to the highest id + 1', async () => {
      await seedRows(engine, []);
      await setSequence(engine, 4, false);
      await upsertRowsById(engine, 'files', COLS, [file(7)]);
      expect(await nextId(engine)).toBe(8);
    }, 60_000);

    test('a replay of no rows does not touch the sequence', async () => {
      await seedRows(engine, []);
      await setSequence(engine, 900, false);
      await upsertRowsById(engine, 'files', COLS, []);
      expect(await nextId(engine)).toBe(900);
    }, 60_000);
  });
}
