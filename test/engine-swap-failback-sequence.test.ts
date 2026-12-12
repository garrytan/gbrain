/**
 * Failback's explicit-id replay keeps a table's id sequence where it was or moves it forward, never back
 * (src/core/engine-sql/failback-copy.ts `upsertRowsById`).
 *
 * Authoring gate (docs/TESTING.md): (1) protects the old primary after a failback: a sequence that already issued ids
 * above the surviving rows (rows deleted, or ids handed out to writes that rolled back) must not be set below them, because a
 * sequence change does not roll back with its transaction: a replay that failed after the rewind would leave the rows
 * restored and the sequence behind them, and the next writes would be given ids the table already used. (2) Fails when a
 * replay sets the sequence to the highest surviving id, below the value it had issued, in a replay that commits or one
 * that rolls back; when a sequence behind the replayed ids is not moved above them (the next insert must not collide); or
 * when a replay of no rows touches the sequence. (3) test/engine-swap-failback.test.ts covers the whole round trip and never
 * advances a sequence past its rows. (4) Real PGLite and, when DATABASE_URL is set, real Postgres; no stubs.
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
const nextId = async (e: BrainEngine): Promise<number> => Number((await e.executeRaw<{ n: string }>(`SELECT nextval(pg_get_serial_sequence('files', 'id'))::text AS n`))[0]!.n);
const setSequence = (e: BrainEngine, to: number): Promise<unknown> => e.executeRaw(`SELECT setval(pg_get_serial_sequence('files', 'id'), ${to})`);
const clearFiles = (e: BrainEngine): Promise<unknown> => e.executeRaw('DELETE FROM files');
/** Puts the sequence where `value` is the next id it issues (is_called = false), as a fresh or setval(.., false) sequence is. */
const setSequenceUncalled = (e: BrainEngine, to: number): Promise<unknown> => e.executeRaw(`SELECT setval(pg_get_serial_sequence('files', 'id'), ${to}, false)`);

for (const arm of arms) {
  describe(`failback replay of explicit ids on ${arm.name}`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    beforeAll(async () => { ({ engine, close } = await arm.open()); }, 120_000);
    afterAll(async () => { await close?.(); });

    test('a sequence that issued 100 while the rows end at 80 stays at 100 after a replay that commits', async () => {
      await setSequence(engine, 80);
      await upsertRowsById(engine, 'files', COLS, [file(79), file(80)]);
      await setSequence(engine, 100);
      await upsertRowsById(engine, 'files', COLS, [file(79), file(80)]);
      expect(await nextId(engine)).toBe(101);
    }, 60_000);

    test('a replay that fails after the sequence step leaves the sequence where it was, so no id is issued twice', async () => {
      await setSequence(engine, 100);
      const failure = new Error('replay failed after the upsert');
      await expect(engine.transaction(async tx => {
        await upsertRowsById(tx, 'files', COLS, [file(81)]);
        throw failure;
      })).rejects.toThrow(failure.message);
      // The rows are rolled back; the sequence is not, so it must not have moved below what it had issued.
      expect(await nextId(engine)).toBeGreaterThan(100);
    }, 60_000);

    test('a sequence behind the replayed ids moves above the highest, so the next insert does not collide', async () => {
      await setSequence(engine, 3);
      await upsertRowsById(engine, 'files', COLS, [file(500), file(250)]);
      const next = await nextId(engine);
      expect(next).toBeGreaterThan(500);
      await engine.executeRaw(`INSERT INTO files (id, filename, storage_path, content_hash) VALUES ($1, 'n', '/s/n', 'hn')`, [next]);
    }, 60_000);

    test('a replay of no rows does not touch the sequence', async () => {
      await setSequence(engine, 900);
      await upsertRowsById(engine, 'files', COLS, []);
      expect(await nextId(engine)).toBe(901);
    }, 60_000);

    test('a sequence that has not issued 100 yet (is_called = false) still issues 100 after a replay of ids 79 and 80', async () => {
      await clearFiles(engine);
      await setSequenceUncalled(engine, 100);
      await upsertRowsById(engine, 'files', COLS, [file(79), file(80)]);
      expect(await nextId(engine)).toBe(100);
    }, 60_000);

    test('an uncalled sequence at 100 moves to 151 after a replay of id 150, and to 101 after a replay of id 100', async () => {
      await clearFiles(engine);
      await setSequenceUncalled(engine, 100);
      await upsertRowsById(engine, 'files', COLS, [file(150)]);
      expect(await nextId(engine)).toBe(151);
      await clearFiles(engine);
      await setSequenceUncalled(engine, 100);
      await upsertRowsById(engine, 'files', COLS, [file(100)]);
      expect(await nextId(engine)).toBe(101);
    }, 60_000);

    test('an uncalled sequence stays uncalled and in place when the replayed ids are below it', async () => {
      await clearFiles(engine);
      await setSequenceUncalled(engine, 1000);
      await upsertRowsById(engine, 'files', COLS, [file(79)]);
      const [row] = await engine.executeRaw<{ last_value: string; is_called: boolean }>(`SELECT last_value::text AS last_value, is_called FROM files_id_seq`);
      expect({ last_value: row!.last_value, is_called: row!.is_called }).toEqual({ last_value: '1000', is_called: false });
    }, 60_000);
  });
}
