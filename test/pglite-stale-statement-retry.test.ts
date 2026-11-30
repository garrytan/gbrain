/**
 * The PGLite statement cache retries a cached statement once when it fails with a stale-plan code (0A000, 26000):
 * in autocommit nothing ran, so a fresh Parse is safe. A statement that ends a transaction or can commit part of
 * its work (COMMIT, CALL, DO) is the exception: by the time it fails, its transaction has already ended or some of
 * its work is already committed, so a second run reports a rolled-back batch as a success or commits the work twice.
 * These cases pin that such a failure is reported to the caller, on the root handle and on a reserved `conn`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';

let shared: PGLiteEngine;
beforeAll(async () => {
  shared = new PGLiteEngine();
  await shared.connect({});
});
afterAll(async () => { await shared?.disconnect().catch(() => {}); });

/**
 * The shared engine with the cases' objects dropped. A DROP clears the statement cache, so each case's statements
 * start unseen: the first run is unnamed, the second prepares it, the third runs the cached statement.
 */
async function memoryEngine(): Promise<PGLiteEngine> {
  await shared.executeRaw('DROP TABLE IF EXISTS batch_rows, call_rows, do_rows, once_rows CASCADE');
  await shared.executeRaw('DROP FUNCTION IF EXISTS refuse_99, refuse_2');
  await shared.executeRaw('DROP PROCEDURE IF EXISTS add_row');
  await shared.executeRaw('DROP SEQUENCE IF EXISTS attempts');
  return shared;
}

const codeOf = (error: unknown) => (error as { code?: string })?.code ?? String(error);

async function ids(engine: PGLiteEngine, table: string): Promise<number[]> {
  return (await engine.executeRaw<{ id: number }>(`SELECT id FROM ${table} ORDER BY id`)).map(row => row.id);
}

describe('a stale-plan failure is not retried when the statement has already ended a transaction or committed work', () => {
  test('an engine-level COMMIT whose deferred trigger raises 0A000 is reported, and its batch is not counted as saved', async () => {
    for (const commit of ['COMMIT', '/*note*/ COMMIT', 'END']) {
      const engine = await memoryEngine();
      await engine.executeRaw('CREATE TABLE batch_rows (id int)');
      await engine.executeRaw(`CREATE FUNCTION refuse_99() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.id = 99 THEN RAISE EXCEPTION 'refused' USING ERRCODE = '0A000'; END IF; RETURN NEW; END $$`);
      await engine.executeRaw(`CREATE CONSTRAINT TRIGGER refuse_99 AFTER INSERT ON batch_rows
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION refuse_99()`);
      const outcomes: string[] = [];
      // The third COMMIT is the cached one (a statement is prepared the second time it is seen).
      for (const id of [1, 2, 99]) {
        try {
          await engine.executeRaw('BEGIN');
          await engine.executeRaw('INSERT INTO batch_rows VALUES ($1)', [id]);
          await engine.executeRaw(commit);
          outcomes.push('ok');
        } catch (error) { outcomes.push(codeOf(error)); }
      }
      expect({ commit, outcomes, rows: await ids(engine, 'batch_rows') })
        .toEqual({ commit, outcomes: ['ok', 'ok', '0A000'], rows: [1, 2] });
    }
  });

  test('a CALL that commits inside and then raises 0A000 runs once, on the root handle and on a reserved conn', async () => {
    for (const lane of ['root', 'conn'] as const) {
      const engine = await memoryEngine();
      await engine.executeRaw('CREATE TABLE call_rows (id int)');
      await engine.executeRaw(`CREATE PROCEDURE add_row(x int) LANGUAGE plpgsql AS $$
        BEGIN INSERT INTO call_rows VALUES (x); COMMIT; IF x = 1 THEN RAISE EXCEPTION 'refused' USING ERRCODE = '0A000'; END IF; END $$`);
      const outcomes: string[] = [];
      for (const x of [0, 0, 1]) {
        try {
          if (lane === 'root') await engine.executeRaw('CALL add_row($1)', [x]);
          else await engine.withReservedConnection(conn => conn.executeRaw('CALL add_row($1)', [x]));
          outcomes.push('ok');
        } catch (error) { outcomes.push(codeOf(error)); }
      }
      expect({ lane, outcomes, rows: await ids(engine, 'call_rows') })
        .toEqual({ lane, outcomes: ['ok', 'ok', '0A000'], rows: [0, 0, 1] });
    }
  });

  test('a DO block that commits inside and then raises 0A000 runs once, on the root handle and on a reserved conn', async () => {
    // A leading comment keeps the block out of the shape-changing check, so its second sighting is cached.
    const block = `/*count*/ DO $$ BEGIN
      INSERT INTO do_rows SELECT count(*) FROM do_rows; COMMIT;
      IF (SELECT count(*) FROM do_rows) = 3 THEN RAISE EXCEPTION 'refused' USING ERRCODE = '0A000'; END IF; END $$`;
    for (const lane of ['root', 'conn'] as const) {
      const engine = await memoryEngine();
      await engine.executeRaw('CREATE TABLE do_rows (id int)');
      const outcomes: string[] = [];
      for (let run = 0; run < 3; run++) {
        try {
          if (lane === 'root') await engine.executeRaw(block);
          else await engine.withReservedConnection(conn => conn.executeRaw(block));
          outcomes.push('ok');
        } catch (error) { outcomes.push(codeOf(error)); }
      }
      expect({ lane, outcomes, rows: await ids(engine, 'do_rows') })
        .toEqual({ lane, outcomes: ['ok', 'ok', '0A000'], rows: [0, 1, 2] });
    }
  });

  test('an autocommit INSERT that fails 0A000 is still retried once, since nothing of it was kept', async () => {
    for (const lane of ['root', 'conn'] as const) {
      const engine = await memoryEngine();
      await engine.executeRaw('CREATE TABLE once_rows (id int)');
      // A sequence is not rolled back, so it counts how many times the failing INSERT ran: 2 means one retry.
      await engine.executeRaw('CREATE SEQUENCE attempts');
      await engine.executeRaw(`CREATE FUNCTION refuse_2() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.id = 2 THEN PERFORM nextval('attempts'); RAISE EXCEPTION 'refused' USING ERRCODE = '0A000'; END IF; RETURN NEW; END $$`);
      await engine.executeRaw('CREATE TRIGGER refuse_2 BEFORE INSERT ON once_rows FOR EACH ROW EXECUTE FUNCTION refuse_2()');
      const outcomes: string[] = [];
      for (const id of [1, 1, 2]) {
        try {
          if (lane === 'root') await engine.executeRaw('INSERT INTO once_rows VALUES ($1)', [id]);
          else await engine.withReservedConnection(conn => conn.executeRaw('INSERT INTO once_rows VALUES ($1)', [id]));
          outcomes.push('ok');
        } catch (error) { outcomes.push(codeOf(error)); }
      }
      const [{ ran }] = await engine.executeRaw<{ ran: string }>('SELECT last_value::text AS ran FROM attempts');
      expect({ lane, outcomes, rows: await ids(engine, 'once_rows'), ran })
        .toEqual({ lane, outcomes: ['ok', 'ok', '0A000'], rows: [1, 1], ran: '2' });
    }
  });
});
