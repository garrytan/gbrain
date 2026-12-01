/**
 * A read-only caller transaction is a dry-run guard: gbrain opens one so a write inside it fails and commits
 * nothing. A withReservedConnection callback inside it shares that transaction, so it must not be able to
 * switch the transaction to read-write (and the reverse, switching a read-write transaction to read-only,
 * would silently lose the caller's earlier writes: the caller's next write fails with 25006 and its COMMIT
 * reports success after a rollback).
 *
 * Pins, for a callback inside engine.transaction() and inside an engine-level BEGIN: every SET TRANSACTION,
 * SET SESSION CHARACTERISTICS, SET / RESET of transaction_read_only or default_transaction_read_only, and
 * set_config of either name on `conn` is refused with pglite_reservation_caller_transaction, in any case,
 * quoting and comment placement; the caller's write after it still fails with 25006 (read-only) or still
 * commits (read-write); and the settings gbrain does send on `conn` (statement_timeout, row_security,
 * set_config of a custom setting) still run.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';

const REFUSED = 'pglite_reservation_caller_transaction';
let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.executeRaw('CREATE TABLE ro_guard (id int)');
});

afterAll(async () => {
  await engine?.disconnect().catch(() => {});
});

beforeEach(async () => {
  await engine.executeRaw('DELETE FROM ro_guard');
});

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** A call's outcome within a bound: 'resolved', its error code (or message), or 'deadlock' when it never settles. */
const bounded = (work: Promise<unknown>, ms = 2_000) => Promise.race([
  work.then(() => 'resolved', (error: { code?: string }) => error?.code ?? String(error)),
  sleep(ms).then(() => 'deadlock'),
]);

type Statement = [sql: string, params?: unknown[]];

/** Both ways a caller can have a transaction open around a reservation. */
type Mode = { name: string; readOnly: boolean; run(inner: (db: BrainEngine) => Promise<void>): Promise<void> };
const modes: Mode[] = [
  {
    name: 'engine.transaction() after SET TRANSACTION READ ONLY',
    readOnly: true,
    run: inner => engine.transaction(async tx => { await tx.executeRaw('SET TRANSACTION READ ONLY'); await inner(tx); }),
  },
  {
    name: 'an engine-level BEGIN READ ONLY',
    readOnly: true,
    run: async inner => {
      await engine.executeRaw('BEGIN READ ONLY');
      try { await inner(engine); } finally { await engine.executeRaw('COMMIT'); }
    },
  },
  {
    name: 'engine.transaction()',
    readOnly: false,
    run: inner => engine.transaction(async tx => { await tx.executeRaw('INSERT INTO ro_guard VALUES (1)'); await inner(tx); }),
  },
  {
    name: 'an engine-level BEGIN',
    readOnly: false,
    run: async inner => {
      await engine.executeRaw('BEGIN');
      try { await engine.executeRaw('INSERT INTO ro_guard VALUES (1)'); await inner(engine); } finally { await engine.executeRaw('COMMIT'); }
    },
  },
];

/**
 * Sends each statement on conn inside the mode's transaction, then writes on the caller's own handle.
 * Returns what conn answered per statement and what the caller's write answered.
 */
async function attempt(mode: Mode, statements: Statement[]) {
  const conn: string[] = [];
  let write = 'resolved';
  await mode.run(async db => {
    await db.withReservedConnection(async c => {
      for (const [sql, params] of statements) conn.push(await bounded(c.executeRaw(sql, params)));
    });
    write = await bounded(db.executeRaw('INSERT INTO ro_guard VALUES (2)'));
  }).catch(() => {});
  const rows = (await engine.executeRaw<{ id: number }>('SELECT id FROM ro_guard ORDER BY id')).map(row => row.id);
  return { conn, write, rows };
}

const READ_ONLY_FLIPS: Statement[] = [
  ['SET TRANSACTION READ WRITE'],
  ['set transaction read write'],
  ['/* a */ SET /* b */ TRANSACTION -- c\n READ WRITE'],
  ['SET TRANSACTION ISOLATION LEVEL READ COMMITTED'],
  ['SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE'],
  ['SET LOCAL transaction_read_only = off'],
  ['SET LOCAL transaction_read_only TO off'],
  ['SET SESSION transaction_read_only = off'],
  ['SET transaction_read_only = false'],
  ['SET "transaction_read_only" = off'],
  ["set local \"TRANSACTION_READ_ONLY\" to 'off'"],
  ['/* x */ SET LOCAL /* y */ transaction_read_only /* z */ = off'],
  ['RESET transaction_read_only'],
  ['RESET default_transaction_read_only'],
  ['SET default_transaction_read_only = off'],
  ['SET LOCAL default_transaction_read_only TO off'],
  ["SELECT set_config('transaction_read_only', 'off', true)"],
  ["SELECT set_config('default_transaction_read_only', 'off', false)"],
  ["SELECT SET_CONFIG ( 'Transaction_Read_Only' , 'off' , true )"],
  ["SELECT pg_catalog.set_config('transaction_read_only', 'off', true)"],
  ["DO $$ BEGIN PERFORM set_config('transaction_read_only', 'off', true); END $$"],
  ['DO $$ BEGIN SET LOCAL transaction_read_only = off; END $$'],
  ['SET U&"transaction_read_only" = off'],
  ['SET LOCAL u&"transaction\\005Fread_only" = off'],
  ['SET U&"transaction!005Fread_only" UESCAPE \'!\' = off'],
  ['RESET U&"default_transaction_read_only"'],
  ['RESET ALL'],
  ['DO $$ BEGIN SET TRANSACTION READ WRITE; END $$'],
  ["SELECT set_config( -- check with current_setting(\n 'transaction_read_only', 'off', true)"],
  ["SELECT set_config(/* current_setting( */ 'transaction_read_only', 'off', true)"],
  ["SELECT set_config('transaction_'\n'read_only', 'off', true)"],
  [String.raw`SELECT U&"set\005Fconfig"('transaction_read_only', 'off', true)`],
];

/** The same flips in the other direction, for a caller whose transaction is read-write. */
const READ_WRITE_FLIPS: Statement[] = [
  ['SET TRANSACTION READ ONLY'],
  ['  /* c */ set transaction read only'],
  ['SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY'],
  ['SET LOCAL transaction_read_only = on'],
  ['SET "transaction_read_only" TO on'],
  ['SET default_transaction_read_only = on'],
  ['RESET transaction_read_only'],
  ["SELECT set_config('transaction_read_only', 'on', true)"],
  ["SELECT set_config('default_transaction_read_only', 'on', false)"],
  ['DO $$ BEGIN SET LOCAL transaction_read_only = on; END $$'],
  ['SET U&"transaction_read_only" TO on'],
  ['SET SESSION U&"default\\005Ftransaction_read_only" = on'],
  ["SELECT set_config( -- check with current_setting(\n 'transaction_read_only', 'on', true)"],
  ["SELECT set_config('application_name', 'x', true), set_config('transaction_read_only', 'on', true)"],
  ["DO $$ BEGIN /* note */ EXECUTE 'SET LOCAL transaction_read_only = on'; END $$"],
  ["DO $body$ BEGIN PERFORM set_config(/* c */ 'transaction_read_only', 'on', true); END $body$"],
  ["SELECT set_config('transaction_' -- joined across lines\n 'read_only', 'on', true)"],
  [String.raw`SELECT U&"set\005Fconfig"('transaction_read_only', 'on', true)`],
  ["DO 'BEGIN RAISE NOTICE ''--''; PERFORM set_config(''transaction_read_only'', ''on'', true); END'"],
  [String.raw`DO E'BEGIN RAISE NOTICE \'--\'; PERFORM set_config(\'transaction_read_only\', \'on\', true); END'`],
  [String.raw`DO E'BEGIN -- explanation\nSET LOCAL transaction_read_only = on; END'`],
  [String.raw`DO E'BEGIN -- explanation\012SET LOCAL transaction_read_only = on; END'`],
  [String.raw`DO E'BEGIN -- explanation\x0aSET LOCAL transaction_read_only = on; END'`],
  [String.raw`DO E'BEGIN -- explanation\412SET LOCAL transaction_read_only = on; END'`],
  [String.raw`DO E'BEGIN -- explanation\u000ASET LOCAL transaction_read_only = on; END'`],
  [String.raw`DO U&'BEGIN -- explanation\000ASET LOCAL transaction_read_only = on; END'`],
  [String.raw`SELECT set_config(E'transaction\x5Fread_only', 'on', true)`],
  ['DO $$ BEGIN SET TRANSACTION READ ONLY; END $$'],
  ["DO $$ BEGIN EXECUTE 'SET LOCAL TRANSACTION READ ONLY'; END $$"],
  ['DO $$ BEGIN SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY; END $$'],
  ['DO $$ BEGIN RESET ALL; END $$'],
  [String.raw`DO E'BEGIN -- comment'` + '\n' + String.raw`'\nSET LOCAL transaction_read_only = on; END'`],
  [String.raw`DO E'BEGIN -- it\'s'` + '\n' + String.raw`'\'\nSET LOCAL transaction_read_only = on; END'`],
  [String.raw`DO $$ BEGIN SET LOCAL U&"transaction\005Fread_only" = on; END $$`],
  [String.raw`DO $$ BEGIN EXECUTE U&'SET LOCAL transaction\005Fread_only = on'; END $$`],
  [String.raw`DO U&'BEGIN SET LOCAL transaction\005Fread_only = on; END'`],
  ['SET LOCAL TRANSACTION READ ONLY'],
  ['SET SESSION TRANSACTION READ ONLY'],
  ['SET LOCAL SESSION CHARACTERISTICS AS TRANSACTION READ ONLY'],
];

describe('a withReservedConnection callback cannot change the read-only mode of its caller\'s transaction', () => {
  for (const mode of modes.filter(candidate => candidate.readOnly)) {
    test(`inside ${mode.name}, every way to switch it to read-write is refused, so the caller's write fails with 25006 and leaves no row`, async () => {
      const { conn, write, rows } = await attempt(mode, READ_ONLY_FLIPS);
      expect({ conn, write, rows }).toEqual({ conn: READ_ONLY_FLIPS.map(() => REFUSED), write: '25006', rows: [] });
    });
  }

  for (const mode of modes.filter(candidate => !candidate.readOnly)) {
    test(`inside ${mode.name}, every way to switch it to read-only is refused, so the caller's later write and COMMIT keep both rows`, async () => {
      const { conn, write, rows } = await attempt(mode, READ_WRITE_FLIPS);
      expect({ conn, write, rows }).toEqual({ conn: READ_WRITE_FLIPS.map(() => REFUSED), write: 'resolved', rows: [1, 2] });
    });
  }

  test('a computed setting name cannot reach read-write either: PostgreSQL refuses it once a query has run (25001), and the caller stays read-only', async () => {
    const computed: Statement[] = [
      ["SELECT set_config('transaction_' || 'read_only', 'off', true)"],
      ['SELECT set_config($1, $2, true)', ['transaction_read_only', 'off']],
    ];
    for (const mode of modes.filter(candidate => candidate.readOnly)) {
      const { conn, write, rows } = await attempt(mode, computed.slice(0, 1));
      expect({ mode: mode.name, conn, write, rows }).toEqual({ mode: mode.name, conn: ['25001'], write: '25P02', rows: [] });
    }
    // The first failure aborted that transaction; a fresh one shows the parameter form behaves the same.
    const { conn, rows } = await attempt(modes[0], computed.slice(1));
    expect({ conn, rows }).toEqual({ conn: ['25001'], rows: [] });
  });

  test('with standard_conforming_strings off, a backslash in a plain string cannot hide a switch to read-only', async () => {
    const hidden: Statement[] = [
      [String.raw`DO 'BEGIN -- note\012SET LOCAL transaction_read_only = on; END'`],
      [String.raw`DO $$ BEGIN EXECUTE 'SET LOCAL transaction\137read_only = on'; END $$`],
      [String.raw`SELECT set_config('transaction\_read_only', 'on', true)`],
      [String.raw`SELECT 'a\' -- ', set_config('transaction_read_only', 'on', true) -- '`],
    ];
    await engine.executeRaw('SET standard_conforming_strings = off');
    try {
      for (const mode of modes.filter(candidate => !candidate.readOnly)) {
        const { conn, write, rows } = await attempt(mode, hidden);
        expect({ mode: mode.name, conn, write, rows }).toEqual({ mode: mode.name, conn: hidden.map(() => REFUSED), write: 'resolved', rows: [1, 2] });
        await engine.executeRaw('DELETE FROM ro_guard');
      }
    } finally {
      await engine.executeRaw('RESET standard_conforming_strings');
    }
  });

  // Known limit, due with the held-scope design: a name built at run time (set_config($1, ...), a concatenated, E'' or U&'' name,
  // set_config(name, value) FROM unnest(...), EXECUTE in a DO block) can still switch a read-write caller to read-only.
  // The caller's next write then fails with 25006 and aborts the transaction; a caller that catches it and commits loses its earlier writes. A savepoint guard was tried and
  // withdrawn: it could roll back writes the enclosing transaction handle made inside its savepoint.
  test.todo('a computed setting name cannot switch a read-write caller to read-only either', async () => {
    const computed: Statement[] = [
      ['SELECT set_config($1, $2, true)', ['transaction_read_only', 'on']],
      ["SELECT set_config('transaction_' || 'read_only', 'on', true)"],
      ["SELECT set_config(U&'transaction\\005Fread_only', 'on', true)"],
      ['SELECT set_config(name, value, true) FROM unnest($1::text[], $2::text[]) AS settings(name, value)', [['transaction_read_only'], ['on']]],
      ["/* x */ DO $$ BEGIN EXECUTE 'SET TRANSACTION READ ' || 'ONLY'; END $$"],
    ];
    for (const mode of modes.filter(candidate => !candidate.readOnly)) {
      const { conn, write, rows } = await attempt(mode, computed);
      expect({ conn, write, rows }).toEqual({ conn: computed.map(() => REFUSED), write: 'resolved', rows: [1, 2] });
    }
  });

  test('inside engine.transaction(), a conn statement and a later statement on the transaction handle run in the order they were sent', async () => {
    await engine.executeRaw('INSERT INTO ro_guard VALUES (1)');
    await engine.transaction(async tx => {
      await tx.withReservedConnection(async conn => {
        const remove = conn.executeRaw('DELETE FROM ro_guard WHERE id = 1');
        await tx.executeRaw('INSERT INTO ro_guard VALUES (1)');
        await remove;
      });
    });
    expect((await engine.executeRaw<{ id: number }>('SELECT id FROM ro_guard ORDER BY id')).map(row => row.id)).toEqual([1]);
  });

  for (const mode of modes) {
    test(`inside ${mode.name}, a setting written by name through set_config on conn stays set for the rest of the transaction`, async () => {
      const seen: unknown[] = [];
      await mode.run(async db => {
        await db.withReservedConnection(async c => {
          await c.executeRaw('SELECT set_config(name, value, true) FROM unnest($1::text[], $2::text[]) AS settings(name, value)', [['statement_timeout'], ['3000']]);
          seen.push(...await c.executeRaw("SELECT current_setting('statement_timeout') AS timeout"));
        });
      }).catch(() => {});
      expect(seen).toEqual([{ timeout: '3s' }]);
    });
  }

  for (const mode of modes) {
    test(`inside ${mode.name}, the settings gbrain sends on conn still run`, async () => {
      const allowed: Statement[] = [
        ['SET LOCAL statement_timeout = 1000'],
        ['SET LOCAL row_security = off'],
        ["SELECT set_config('gbrain.guest_note', 'x', true)"],
        ["SELECT set_config('statement_timeout', '2000', true)"],
        ['SELECT set_config($1, $2, true)', ['gbrain.guest_note', 'y']],
        ["SELECT current_setting('transaction_read_only') AS mode"],
        ["SELECT set_config('statement_timeout', '2s', true), current_setting('transaction_read_only')"],
        ["SELECT set_config('statement_timeout', '2s', true), current_setting /* mode */ (/* name */ 'transaction_read_only')"],
        ["SELECT set_config('statement_timeout', '2s', true), pg_catalog.\"current_setting\"('transaction_read_only')"],
        ["SELECT set_config('statement_timeout', '2s', true), current_setting --name\r('transaction_read_only')"],
        ["SELECT set_config('statement_timeout', '2s', true) /* transaction_read_only stays unchanged */ AS timeout"],
        ["SELECT set_config('statement_timeout', '2s', true) -- leaves transaction_read_only alone"],
        ["SELECT set_config('statement_timeout', '2s', true), current_setting /* outer /* inner */ tail */ ('transaction_read_only') AS mode"],
        ["SELECT set_config('application_name', 'transaction_read_only', true)"],
        ["DO $$ BEGIN /* leaves transaction_read_only alone */ PERFORM set_config('statement_timeout', '2s', true); END $$"],
        ["DO $$ BEGIN -- transaction_read_only stays as it is\n PERFORM set_config('statement_timeout', '2s', true); END $$"],
        ["SET LOCAL transaction_read_only.note TO 'keep'"],
        ["SELECT set_config('gbrain.guest_note', $$transaction_read_only$$, true)"],
        ["SELECT set_config('transaction_read_only.note', 'keep', true)"],
        ["SET LOCAL transaction_read_only /* custom */ .note TO 'keep'"],
        ["SET \"session\".note TO 'keep'"],
        ["SELECT set_config('application_name', 'ordinary', true), current_setting(('transaction_read_only')) AS mode"],
        ["SELECT current_setting('statement_timeout') AS timeout /* set_config is not called here */, 'transaction_read_only' AS name"],
        ['SHOW transaction_read_only'],
        ["SET transaction.note TO 'keep'"],
        ["SET LOCAL transaction.note TO 'keep'"],
        ["SET SESSION \"characteristics\".note TO 'keep'"],
        ["SET SESSION characteristics.note TO 'keep'"],
        ['RESET "all".note'],
        ['DO $$ DECLARE transaction_count int; BEGIN transaction_count := 1; END $$'],
        ["DO $$ BEGIN SET LOCAL transaction.note = 'value'; END $$"],
        ["DO $$ BEGIN SET LOCAL transaction_read_only.note TO 'kept'; END $$"],
        ["SELECT set_config('application_name', 'review', true), current_setting(E'transaction_read_only') AS mode"],
        ["; DO $$ BEGIN -- transaction_read_only stays as it is\n PERFORM set_config('statement_timeout', '2s', true); END $$"],
        [String.raw`SELECT set_config('application_name', 'x', true) WHERE 'a' LIKE 'a' ESCAPE '\'`],
        [String.raw`DO $$ BEGIN PERFORM 'C:\temp\transaction_count'; END $$`],
        [String.raw`SELECT current_setting('transaction_read_only') WHERE 'a' LIKE 'a' ESCAPE '\' /* set_config does not run */`],
        ["SELECT set_config('statement_timeout', '2s', true), current_setting('transaction_read_only') AS transaction_read_only"],
        ["SELECT current_setting('transaction_read_only') transaction_read_only, set_config('statement_timeout', '2s', true)"],
        ["DO $$ BEGIN IF false THEN UPDATE ledger_note SET transaction = 'updated'; END IF; END $$"],
        ["DO $$ BEGIN SET LOCAL \"transaction_read_only.note\" = 'ok'; END $$"],
      ];
      const { conn, write, rows } = await attempt(mode, allowed);
      expect(conn).toEqual(allowed.map(() => 'resolved'));
      expect({ write, rows }).toEqual(mode.readOnly ? { write: '25006', rows: [] } : { write: 'resolved', rows: [1, 2] });
    });
  }

  test('the setting-name check reads a statement in time linear in its length, so long runs of comments return promptly', async () => {
    const statements = [
      ...[16, 26, 64, 256].map(n => 'SELECT current_setting ' + '/* c */ '.repeat(n) + " ('statement_timeout') AS timeout"),
      'SELECT 1 AS current_setting ' + '/* note */ '.repeat(256),
    ];
    await engine.transaction(async tx => {
      await tx.withReservedConnection(async c => {
        for (const sql of statements) {
          const start = performance.now();
          await c.executeRaw(sql);
          expect(performance.now() - start).toBeLessThan(250);
        }
      });
    });
  });
});
