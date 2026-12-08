/**
 * Evidence integrity, ownership, layout and the final delta read of the managed carry's change tracking
 * (src/core/engine-sql/managed-carry-tracking.ts), on PGLite and, with DATABASE_URL, on Postgres. The recording itself is
 * pinned by test/engine-sql-managed-carry-tracking.test.ts.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: only the trigger function writes evidence (a role that may write a carried table cannot insert, read,
 *    update or delete it); `trackingIntact` is false for any change to how a trigger fires, to either function, to the
 *    evidence table or to the layout of a carried relation; install and drop touch only a schema that names the run and
 *    holds exactly what the install made; install refuses a carried relation that is partitioned, inherited or has
 *    another key; `readCarryDelta` reads the integrity and the pages in one transaction a drop cannot interleave with; a
 *    truncate reads as one marker that replaces the relation; a key near the source index limit is recorded.
 *  - Regression: a swap that trusted an evidence table any role could edit, a trigger that never fires (WHEN false) or a
 *    swapped function body, dropped somebody else's schema, lost a row of a partitioned or inherited table, or read the
 *    delta of one run after another run replaced it.
 *  - Why existing coverage misses it: the recording test breaks triggers and the function in the plainest ways only.
 *  - Seam: none for the checks; the two-session read wraps the transaction's `executeRaw` to pause at the page read.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import {
  CARRY_FUNCTION, CARRY_GUARD_FUNCTION, CARRY_GUARD_ROW_TRIGGER, CARRY_ROW_TRIGGER, CARRY_SCHEMA, CarryTrackingError,
  carryChangesCount, dropCarryTracking, installCarryTracking, readCarryChanges, readCarryDelta, trackingIntact,
} from '../src/core/engine-sql/managed-carry-tracking.ts';
import { assertNoCarryTracking } from './helpers/carry-tracking.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const RUN = '00000000-0000-4000-8000-00000000cb01';
const OTHER = '00000000-0000-4000-8000-00000000cb02';
const WT = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const MARKER = (id: string): string => `gbrain-carry-tracking v1 run ${id}`;

async function refusal(promise: Promise<unknown>): Promise<string> {
  try { await promise; } catch (e) { return e instanceof CarryTrackingError ? e.code : `other: ${String(e)}`; }
  return 'none';
}

class Rollback extends Error {}
/** Incompressible text of `length` characters, so the base table's index entry is as wide as the text. */
const randomPath = (length: number): string => randomBytes(Math.ceil(length * 3 / 4)).toString('base64').slice(0, length);

for (const kind of testBackends()) {
  describe(`managed carry tracking: integrity, ownership, layout and delta (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { const e = new PGLiteEngine(); await e.connect({}); await e.initSchema(); engine = e; close = () => e.disconnect(); }
    }, 120_000);
    afterAll(async () => { await close(); });
    afterEach(async () => {
      for (const table of ['persistence_worktrees', 'sync_wanted_markers', 'persistence_counters', 'op_checkpoints']) await engine.executeRaw(`DELETE FROM ${table}`);
      await engine.executeRaw(`DROP SCHEMA IF EXISTS ${CARRY_SCHEMA} CASCADE`);
      await engine.executeRaw(`DROP TRIGGER IF EXISTS ${CARRY_ROW_TRIGGER} ON persistence_requests`);
      await engine.executeRaw(`DROP TRIGGER IF EXISTS carry_lookalike ON persistence_requests`);
      await engine.executeRaw(`DROP FUNCTION IF EXISTS public.carry_other_function()`);
    });

    const x = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => engine.executeRaw<T>(sql, params);
    /** The installation id of the last install of RUN here, for the fenced read (`readCarryDelta` names the installation it trusts). */
    let id: string | null = null;
    const install = async (): Promise<{ installed: boolean; installId: string }> => { const r = await installCarryTracking(engine, RUN); id = r.installId; return r; };
    const insertWorktree = (n: number) => x(`INSERT INTO persistence_worktrees (id) VALUES ('${WT(n)}')`);
    const exists = async (sql: string): Promise<boolean> => (await x(sql)).length > 0;
    const asRole = <T>(role: string, work: (tx: Pick<BrainEngine, 'executeRaw'>) => Promise<T>): Promise<T> =>
      engine.transaction(async tx => { await tx.executeRaw(`SET LOCAL ROLE ${role}`); return work(tx); });
    /** Runs `work` in a transaction that is rolled back afterwards, so DDL on a real table leaves nothing behind. */
    const rolledBack = async (work: (tx: BrainEngine) => Promise<void>): Promise<void> => {
      await engine.transaction(async tx => { await work(tx); throw new Rollback('rolled back'); }).catch(e => { if (!(e instanceof Rollback)) throw e; });
    };

    describe('only the trigger writes evidence', () => {
      test('a role that may write a carried table cannot insert, read, update, delete or call the function, and its write still records', async () => {
        await install();
        await x(`DROP ROLE IF EXISTS carry_writer`);
        await x(`CREATE ROLE carry_writer BYPASSRLS`);
        try {
          await x(`GRANT INSERT ON persistence_worktrees TO carry_writer`);
          const denied = async (sql: string): Promise<void> => {
            await expect(asRole('carry_writer', tx => tx.executeRaw(sql))).rejects.toThrow(/permission denied/i);
          };
          await denied(`INSERT INTO ${CARRY_SCHEMA}.changes (run_id, relation, key, key_md5, op) VALUES ('${RUN}', 'persistence_worktrees', '{"id":"forged"}', md5('{"id":"forged"}'), 'insert')`);
          await denied(`SELECT * FROM ${CARRY_SCHEMA}.changes`);
          await denied(`UPDATE ${CARRY_SCHEMA}.changes SET op = 'insert'`);
          await denied(`DELETE FROM ${CARRY_SCHEMA}.changes`);
          await denied(`SELECT ${CARRY_FUNCTION}()`);
          await asRole('carry_writer', tx => tx.executeRaw(`INSERT INTO persistence_worktrees (id) VALUES ('${WT(1)}')`));
          expect((await readCarryChanges(engine, RUN, 0, 100)).map(c => `${c.relation}:${c.key.id}:${c.op}`)).toEqual([`persistence_worktrees:${WT(1)}:insert`]);
          expect(await trackingIntact(engine, RUN)).toBe(true);
        } finally {
          await dropCarryTracking(engine, RUN);
          await x(`REVOKE ALL ON persistence_worktrees FROM carry_writer`);
          await x(`DROP ROLE carry_writer`);
        }
      });

      test('the schema, both tables and both functions grant nothing to PUBLIC or any other role', async () => {
        await install();
        const acl = await x<{ what: string }>(
          `SELECT 'table ' || c.relname AS what FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
             WHERE n.nspname = '${CARRY_SCHEMA}' AND c.relkind = 'r' AND a.grantee <> c.relowner
           UNION ALL SELECT 'function ' || p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
             WHERE n.nspname = '${CARRY_SCHEMA}' AND a.grantee <> p.proowner
           UNION ALL SELECT 'schema' FROM pg_namespace s, aclexplode(coalesce(s.nspacl, acldefault('n', s.nspowner))) a WHERE s.nspname = '${CARRY_SCHEMA}' AND a.grantee <> s.nspowner`);
        expect(acl).toEqual([]);
      });

      test('evidence rows of another run are not part of this run\'s read, even a later delete of the same key', async () => {
        await install();
        await insertWorktree(1);
        const key = `{"id": "${WT(1)}"}`;
        await x(`INSERT INTO ${CARRY_SCHEMA}.changes (run_id, relation, key, key_md5, op) VALUES ('${OTHER}', 'persistence_worktrees', '${key}', md5(('${key}'::jsonb)::text), 'delete')`);
        expect((await readCarryChanges(engine, RUN, 0, 100)).map(c => `${c.key.id}:${c.op}`)).toEqual([`${WT(1)}:insert`]);
        expect(await carryChangesCount(engine, RUN)).toBe(1);
      });
    });

    describe('the evidence is append-only', () => {
      test('an update, a delete and a truncate of the evidence raise, even for the table owner', async () => {
        await install();
        await insertWorktree(1);
        for (const sql of [`UPDATE ${CARRY_SCHEMA}.changes SET op = 'delete'`, `DELETE FROM ${CARRY_SCHEMA}.changes`, `TRUNCATE ${CARRY_SCHEMA}.changes`]) {
          await expect(x(sql)).rejects.toThrow(/append-only/i);
        }
        expect(await carryChangesCount(engine, RUN)).toBe(1);
        expect(await trackingIntact(engine, RUN)).toBe(true);
      });

      test('a truncate with the guard off and back on is still seen, through the evidence file node', async () => {
        await install();
        await insertWorktree(1);
        await x(`ALTER TABLE ${CARRY_SCHEMA}.changes DISABLE TRIGGER ${CARRY_GUARD_ROW_TRIGGER}`);
        await x(`ALTER TABLE ${CARRY_SCHEMA}.changes DISABLE TRIGGER changes_guard_trunc`);
        await x(`TRUNCATE ${CARRY_SCHEMA}.changes`);
        await x(`ALTER TABLE ${CARRY_SCHEMA}.changes ENABLE ALWAYS TRIGGER ${CARRY_GUARD_ROW_TRIGGER}`);
        await x(`ALTER TABLE ${CARRY_SCHEMA}.changes ENABLE ALWAYS TRIGGER changes_guard_trunc`);
        expect(await trackingIntact(engine, RUN)).toBe(false);
        expect(await readCarryDelta(engine, RUN, id)).toEqual({ intact: false, changes: [], count: 0 });
      });

      test('documented loss: a trigger disabled and re-enabled inside one transaction is not detected, and the write in between is not recorded', async () => {
        await install();
        await engine.transaction(async tx => {
          await tx.executeRaw(`ALTER TABLE persistence_worktrees DISABLE TRIGGER ${CARRY_ROW_TRIGGER}`);
          await tx.executeRaw(`INSERT INTO persistence_worktrees (id) VALUES ('${WT(9)}')`);
          await tx.executeRaw(`ALTER TABLE persistence_worktrees ENABLE ALWAYS TRIGGER ${CARRY_ROW_TRIGGER}`);
        });
        expect(await trackingIntact(engine, RUN)).toBe(true);
        expect(await readCarryChanges(engine, RUN, 0, 10)).toEqual([]);
      });
    });

    describe('intact fails closed on what shapes how the tracking fires', () => {
      const newerRow = (clause: string): string[] => [
        `DROP TRIGGER ${CARRY_ROW_TRIGGER} ON persistence_requests`,
        `CREATE TRIGGER ${CARRY_ROW_TRIGGER} AFTER ${clause} ON persistence_requests FOR EACH ROW EXECUTE FUNCTION ${CARRY_FUNCTION}()`,
        `ALTER TABLE persistence_requests ENABLE ALWAYS TRIGGER ${CARRY_ROW_TRIGGER}`,
      ];
      const whenFalse = newerRow('INSERT OR UPDATE OR DELETE').map(s => s.replace('FOR EACH ROW', 'FOR EACH ROW WHEN (false)'));
      const broken: Array<[string, string[]]> = [
        ['a trigger with a WHEN that is never true', whenFalse],
        ['a trigger that fires for an update of one column only', newerRow('INSERT OR UPDATE OF id OR DELETE')],
        ['the tracking function with a different body and the same attributes', [`CREATE OR REPLACE FUNCTION ${CARRY_FUNCTION}() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$ BEGIN RETURN NULL; END $f$`]],
        ['the tracking function made SECURITY INVOKER', [`ALTER FUNCTION ${CARRY_FUNCTION}() SECURITY INVOKER`]],
        ['the tracking function with another search_path', [`ALTER FUNCTION ${CARRY_FUNCTION}() SET search_path = public, pg_temp`]],
        ['execute on the tracking function granted to PUBLIC', [`GRANT EXECUTE ON FUNCTION ${CARRY_FUNCTION}() TO PUBLIC`]],
        ['the guard function with a different body', [`CREATE OR REPLACE FUNCTION ${CARRY_GUARD_FUNCTION}() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $f$ BEGIN RETURN OLD; END $f$`]],
        ['the evidence table readable by PUBLIC', [`GRANT SELECT ON ${CARRY_SCHEMA}.changes TO PUBLIC`]],
        ['the evidence table writable by PUBLIC', [`GRANT INSERT ON ${CARRY_SCHEMA}.changes TO PUBLIC`]],
        ['the schema usable by PUBLIC', [`GRANT USAGE ON SCHEMA ${CARRY_SCHEMA} TO PUBLIC`]],
        ['an extra trigger on the evidence table', [`CREATE TRIGGER carry_lookalike AFTER INSERT ON ${CARRY_SCHEMA}.changes FOR EACH STATEMENT EXECUTE FUNCTION ${CARRY_GUARD_FUNCTION}()`]],
        ['a rule on the evidence table', [`CREATE RULE carry_swallow AS ON INSERT TO ${CARRY_SCHEMA}.changes DO INSTEAD NOTHING`]],
        ['a column default on the evidence table', [`ALTER TABLE ${CARRY_SCHEMA}.changes ALTER COLUMN run_id SET DEFAULT 'x'`]],
        ['an evidence guard disabled', [`ALTER TABLE ${CARRY_SCHEMA}.changes DISABLE TRIGGER ${CARRY_GUARD_ROW_TRIGGER}`]],
        ['the run row with another marker', [`UPDATE ${CARRY_SCHEMA}.run SET marker = 'x'`]],
        ['a second run row', [`ALTER TABLE ${CARRY_SCHEMA}.run DROP CONSTRAINT run_singleton_check`, `ALTER TABLE ${CARRY_SCHEMA}.run DROP CONSTRAINT run_pkey`, `INSERT INTO ${CARRY_SCHEMA}.run (run_id, install_id, marker, evidence_filenode) VALUES ('${RUN}', '00000000-0000-4000-8000-0000000000aa', '${MARKER(RUN)}', 0)`]],
        ['the schema comment naming another run', [`COMMENT ON SCHEMA ${CARRY_SCHEMA} IS '${MARKER(OTHER)}'`]],
        ['the schema comment removed', [`COMMENT ON SCHEMA ${CARRY_SCHEMA} IS NULL`]],
        ['an inheritance child of a carried table', [`CREATE TABLE persistence_counters_child () INHERITS (persistence_counters)`]],
      ];
      for (const [name, sql] of broken) {
        test(name, async () => {
          await install();
          expect(await trackingIntact(engine, RUN)).toBe(true);
          try {
            for (const statement of sql) await x(statement);
            expect(await trackingIntact(engine, RUN)).toBe(false);
            expect(await readCarryDelta(engine, RUN, id)).toEqual({ intact: false, changes: [], count: 0 });
          } finally { await x(`DROP TABLE IF EXISTS persistence_counters_child`); }
        });
      }
    });

    describe('install and drop touch only what this run made', () => {
      test('a populated foreign gbrain_carry schema, and a lookalike run table without the marker, are refused and survive', async () => {
        await x(`CREATE SCHEMA ${CARRY_SCHEMA}`);
        await x(`CREATE TABLE ${CARRY_SCHEMA}.precious (n int)`);
        await x(`INSERT INTO ${CARRY_SCHEMA}.precious VALUES (1), (2)`);
        await x(`CREATE TABLE ${CARRY_SCHEMA}.run (singleton smallint PRIMARY KEY DEFAULT 1, run_id text NOT NULL, marker text NOT NULL, brain_schema text, evidence_filenode bigint, installed_at timestamptz)`);
        await x(`INSERT INTO ${CARRY_SCHEMA}.run (run_id, marker) VALUES ('${RUN}', '${MARKER(RUN)}')`);
        expect(await refusal(installCarryTracking(engine, RUN))).toBe('carry_tracking_foreign_schema');
        expect(await refusal(dropCarryTracking(engine, RUN))).toBe('carry_tracking_foreign_schema');
        expect(await trackingIntact(engine, RUN)).toBe(false);
        expect(await refusal(readCarryDelta(engine, RUN, id))).toBe('none');
        expect((await x<{ n: number }>(`SELECT n FROM ${CARRY_SCHEMA}.precious ORDER BY n`)).map(r => r.n)).toEqual([1, 2]);
        expect((await x(`SELECT 1 FROM ${CARRY_SCHEMA}.run`)).length).toBe(1);
      });

      test('a same-named trigger backed by another function stops the install and survives a drop with nothing installed', async () => {
        await x(`CREATE FUNCTION public.carry_other_function() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RETURN NULL; END $f$`);
        await x(`CREATE TRIGGER ${CARRY_ROW_TRIGGER} AFTER INSERT ON persistence_requests FOR EACH ROW EXECUTE FUNCTION public.carry_other_function()`);
        expect(await refusal(installCarryTracking(engine, RUN))).toBe('carry_tracking_unexpected_object');
        expect(await exists(`SELECT 1 FROM pg_namespace WHERE nspname = '${CARRY_SCHEMA}'`)).toBe(false);
        expect(await dropCarryTracking(engine, RUN)).toEqual({ dropped: false });
        expect(await exists(`SELECT 1 FROM pg_trigger t WHERE t.tgname = '${CARRY_ROW_TRIGGER}' AND t.tgfoid = 'public.carry_other_function'::regproc`)).toBe(true);
      });

      test('a trigger of another name that runs the tracking function, and any extra object in the schema, refuse the drop and nothing is dropped', async () => {
        await install();
        await insertWorktree(1);
        await x(`CREATE TRIGGER carry_lookalike AFTER INSERT ON persistence_requests FOR EACH ROW EXECUTE FUNCTION ${CARRY_FUNCTION}()`);
        expect(await refusal(dropCarryTracking(engine, RUN))).toBe('carry_tracking_unexpected_object');
        await x(`DROP TRIGGER carry_lookalike ON persistence_requests`);
        await x(`CREATE TABLE ${CARRY_SCHEMA}.extra (n int)`);
        expect(await refusal(dropCarryTracking(engine, RUN))).toBe('carry_tracking_unexpected_object');
        await x(`DROP TABLE ${CARRY_SCHEMA}.extra`);
        await x(`CREATE FUNCTION ${CARRY_SCHEMA}.extra_function() RETURNS int LANGUAGE sql AS 'SELECT 1'`);
        expect(await refusal(dropCarryTracking(engine, RUN))).toBe('carry_tracking_unexpected_object');
        await x(`DROP FUNCTION ${CARRY_SCHEMA}.extra_function()`);
        expect(await trackingIntact(engine, RUN)).toBe(true);
        expect(await carryChangesCount(engine, RUN)).toBe(1);
        expect(await dropCarryTracking(engine, RUN)).toEqual({ dropped: true });
        await assertNoCarryTracking(engine);
      });

      test('an object that depends on the evidence table refuses the drop and the drop leaves everything in place', async () => {
        await install();
        await x(`CREATE VIEW public.carry_dependent_view AS SELECT seq FROM ${CARRY_SCHEMA}.changes`);
        try {
          expect(await refusal(dropCarryTracking(engine, RUN))).toBe('carry_tracking_unexpected_object');
          expect(await trackingIntact(engine, RUN)).toBe(true);
        } finally { await x(`DROP VIEW public.carry_dependent_view`); }
      });

      test('a run id with characters outside the allowed set is refused before any statement', async () => {
        for (const bad of ['', "a'b", 'a b', 'x'.repeat(201)]) {
          expect(await refusal(installCarryTracking(engine, bad))).toBe('carry_tracking_invalid');
          expect(await refusal(dropCarryTracking(engine, bad))).toBe('carry_tracking_invalid');
          expect(await refusal(readCarryDelta(engine, bad, id))).toBe('carry_tracking_invalid');
        }
        await assertNoCarryTracking(engine);
      });
    });

    describe('install refuses a carried relation that is not an ordinary table with its key', () => {
      const refusedBy = async (ddl: string[]): Promise<{ code: string; schemaPresent: boolean }> => {
        let result = { code: 'unset', schemaPresent: true };
        await rolledBack(async tx => {
          for (const statement of ddl) await tx.executeRaw(statement);
          const code = await refusal(installCarryTracking(tx, RUN));
          result = { code, schemaPresent: (await tx.executeRaw(`SELECT 1 FROM pg_namespace WHERE nspname = '${CARRY_SCHEMA}'`)).length > 0 };
        });
        return result;
      };

      test('an inheritance child of a carried table', async () => {
        expect(await refusedBy([`CREATE TABLE persistence_counters_child () INHERITS (persistence_counters)`])).toEqual({ code: 'carry_tracking_unsupported_layout', schemaPresent: false });
      });

      test('a carried table that is itself a child', async () => {
        expect(await refusedBy([`CREATE TABLE carry_parent (LIKE persistence_counters)`, `ALTER TABLE persistence_counters INHERIT carry_parent`]))
          .toEqual({ code: 'carry_tracking_unsupported_layout', schemaPresent: false });
      });

      test('a carried table without its primary key', async () => {
        expect(await refusedBy([`DO $d$ DECLARE c text; BEGIN SELECT conname INTO c FROM pg_constraint WHERE conrelid = 'sync_wanted_markers'::regclass AND contype = 'p';
          EXECUTE format('ALTER TABLE sync_wanted_markers DROP CONSTRAINT %I', c); END $d$`])).toEqual({ code: 'carry_tracking_unsupported_layout', schemaPresent: false });
      });

      test('a carried table with another primary key', async () => {
        expect(await refusedBy([`DO $d$ DECLARE c text; BEGIN SELECT conname INTO c FROM pg_constraint WHERE conrelid = 'sync_wanted_markers'::regclass AND contype = 'p';
          EXECUTE format('ALTER TABLE sync_wanted_markers DROP CONSTRAINT %I', c); END $d$`, `ALTER TABLE sync_wanted_markers ADD PRIMARY KEY (source_id)`]))
          .toEqual({ code: 'carry_tracking_unsupported_layout', schemaPresent: false });
      });

      test('a carried name that is a partitioned table', async () => {
        expect(await refusedBy([`ALTER TABLE persistence_counters RENAME TO persistence_counters_real`, `CREATE TABLE persistence_counters (key text PRIMARY KEY) PARTITION BY HASH (key)`,
          `CREATE TABLE persistence_counters_p0 PARTITION OF persistence_counters FOR VALUES WITH (MODULUS 1, REMAINDER 0)`]))
          .toEqual({ code: 'carry_tracking_unsupported_layout', schemaPresent: false });
      });

      test('a carried name that is a view', async () => {
        expect(await refusedBy([`ALTER TABLE persistence_counters RENAME TO persistence_counters_real`, `CREATE VIEW persistence_counters AS SELECT key FROM persistence_counters_real`]))
          .toEqual({ code: 'carry_tracking_unsupported_layout', schemaPresent: false });
      });

      test('the unmodified brain installs', async () => {
        expect(await install()).toEqual({ installed: true, installId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
      });
    });

    describe('readCarryDelta', () => {
      const seed = async (): Promise<void> => {
        await install();
        for (const n of [1, 2, 3, 4, 5]) await insertWorktree(n);
        await x(`UPDATE persistence_worktrees SET id = id WHERE id = '${WT(1)}'`);
        await x(`DELETE FROM persistence_worktrees WHERE id = '${WT(2)}'`);
      };

      test('reads the integrity, every entry and the count in one call, whatever the page size', async () => {
        await seed();
        const whole = await readCarryChanges(engine, RUN, 0, 100);
        expect(whole).toHaveLength(5);
        for (const pageSize of [1, 2, 5, 10_000]) {
          expect(await readCarryDelta(engine, RUN, id, pageSize)).toEqual({ intact: true, changes: whole, count: 5 });
        }
        expect(await readCarryDelta(engine, RUN, id)).toEqual({ intact: true, changes: whole, count: 5 });
      });

      test('an empty run reads empty and intact; a tampered or absent one reads not intact with nothing', async () => {
        expect(await readCarryDelta(engine, RUN, id)).toEqual({ intact: false, changes: [], count: 0 });
        await install();
        expect(await readCarryDelta(engine, RUN, id)).toEqual({ intact: true, changes: [], count: 0 });
        expect(await readCarryDelta(engine, OTHER, id)).toEqual({ intact: false, changes: [], count: 0 });
        await insertWorktree(1);
        await x(`ALTER TABLE persistence_worktrees DISABLE TRIGGER ${CARRY_ROW_TRIGGER}`);
        expect(await readCarryDelta(engine, RUN, id)).toEqual({ intact: false, changes: [], count: 0 });
      });

      test('refuses a page size outside 1 to 1000000', async () => {
        await install();
        for (const bad of [0, -1, 1.5, 1_000_001, Number.NaN]) expect(await refusal(readCarryDelta(engine, RUN, id, bad))).toBe('carry_tracking_invalid');
      });

      if (kind === 'postgres') {
        // The read pauses at its first statement after the lock (before it has touched any table the drop needs a lock on), then at the page read.
        const pausePoints: Array<[string, RegExp]> = [['the integrity check', /obj_description/], ['the page read', /FROM gbrain_carry\.changes c\s+WHERE c\.seq/]];
        for (const [where, pattern] of pausePoints) {
          test(`a drop and a reinstall on another session cannot interleave with the read paused at ${where}: the read returns this run's complete delta, then the drop proceeds`, async () => {
            await seed();
            let reached!: () => void;
            const atPause = new Promise<void>(resolve => { reached = resolve; });
            let release!: () => void;
            const gate = new Promise<void>(resolve => { release = resolve; });
            let paused = false;
            const gated = {
              executeRaw: engine.executeRaw.bind(engine),
              transaction: <T>(fn: (tx: BrainEngine) => Promise<T>): Promise<T> => engine.transaction(tx => fn({
                executeRaw: async (sql: string, params?: unknown[]) => {
                  if (!paused && pattern.test(sql)) { paused = true; reached(); await gate; }
                  return tx.executeRaw(sql, params);
                },
              } as BrainEngine)),
            };
            const whole = await readCarryChanges(engine, RUN, 0, 100);
            const read = readCarryDelta(gated, RUN, id, 2);
            await atPause;
            const events: string[] = [];
            const swap = dropCarryTracking(engine, RUN).then(r => { events.push('dropped'); return r; })
              .then(() => installCarryTracking(engine, OTHER)).then(r => { events.push('reinstalled'); return r; });
            await Bun.sleep(700);
            expect(events).toEqual([]);
            release();
            expect(await read).toEqual({ intact: true, changes: whole, count: 5 });
            expect(await swap).toMatchObject({ installed: true });
            expect(events).toEqual(['dropped', 'reinstalled']);
            expect(await trackingIntact(engine, RUN)).toBe(false);
            expect(await trackingIntact(engine, OTHER)).toBe(true);
            expect(await dropCarryTracking(engine, OTHER)).toEqual({ dropped: true });
          }, 60_000);
        }
      }
    });

    describe('a truncate is one marker that replaces the relation', () => {
      test('an untouched row, a changed row, a truncate and an insert after it read as the marker alone, and the count matches', async () => {
        await x(`INSERT INTO sync_wanted_markers (source_id, intent, requested_by) VALUES ('default', 'freshness', 'before'), ('default', 'pull', 'before')`);
        await install();
        await x(`UPDATE sync_wanted_markers SET requested_by = 'changed' WHERE intent = 'pull'`);
        await x(`INSERT INTO sync_wanted_markers (source_id, intent, requested_by) VALUES ('default', 'full', 'early')`);
        await insertWorktree(1);
        expect((await readCarryChanges(engine, RUN, 0, 100)).map(c => `${c.relation}:${c.op}`)).toEqual(['sync_wanted_markers:update', 'sync_wanted_markers:insert', 'persistence_worktrees:insert']);
        await x(`TRUNCATE sync_wanted_markers`);
        await x(`INSERT INTO sync_wanted_markers (source_id, intent, requested_by) VALUES ('default', 'freshness', 'after')`);
        const delta = await readCarryDelta(engine, RUN, id);
        expect(delta.intact).toBe(true);
        expect(delta.changes.map(c => ({ relation: c.relation, key: c.key, op: c.op })).sort((a, b) => a.relation.localeCompare(b.relation))).toEqual([
          { relation: 'persistence_worktrees', key: { id: WT(1) }, op: 'insert' },
          { relation: 'sync_wanted_markers', key: {}, op: 'truncate' },
        ]);
        expect(delta.count).toBe(delta.changes.length);
        expect(await carryChangesCount(engine, RUN)).toBe(2);
        // The marker is paged like any entry.
        expect((await readCarryDelta(engine, RUN, id, 1)).changes).toEqual(delta.changes);
      });

      test('a second truncate reads as one marker, and a truncate of a relation with no other change counts once', async () => {
        await install();
        await x(`TRUNCATE sync_wanted_markers`);
        await x(`TRUNCATE sync_wanted_markers`);
        await x(`TRUNCATE persistence_counters`);
        const delta = await readCarryDelta(engine, RUN, id);
        expect(delta.changes.map(c => `${c.relation}:${c.op}`)).toEqual(['sync_wanted_markers:truncate', 'persistence_counters:truncate']);
        expect(delta.count).toBe(2);
      });
    });

    describe('a key near the source index limit', () => {
      test('the longest op_checkpoint_paths path the source primary key accepts is recorded and read back whole', async () => {
        await x(`INSERT INTO op_checkpoints (op, fingerprint) VALUES ('op', 'fp')`);
        const fits = async (length: number): Promise<boolean> => {
          let ok = false;
          await rolledBack(async tx => {
            try { await tx.executeRaw(`INSERT INTO op_checkpoint_paths (op, fingerprint, path) VALUES ('op', 'fp', $1)`, [randomPath(length)]); ok = true; } catch { ok = false; }
          });
          return ok;
        };
        let low = 500; let high = 6000;
        expect(await fits(low)).toBe(true);
        expect(await fits(high)).toBe(false);
        while (high - low > 1) { const mid = (low + high) >> 1; if (await fits(mid)) low = mid; else high = mid; }
        const path = randomPath(low - 8); // a little under the limit, so the random text's compressibility cannot tip it over
        await install();
        await x(`INSERT INTO op_checkpoint_paths (op, fingerprint, path) VALUES ('op', 'fp', $1)`, [path]);
        await x(`UPDATE op_checkpoint_paths SET created_at = now()`);
        const read = await readCarryChanges(engine, RUN, 0, 10);
        expect(read.map(c => ({ relation: c.relation, key: c.key, op: c.op }))).toEqual([{ relation: 'op_checkpoint_paths', key: { op: 'op', fingerprint: 'fp', path }, op: 'update' }]);
        expect(await carryChangesCount(engine, RUN)).toBe(1);
        await x(`DELETE FROM op_checkpoint_paths WHERE op = 'op'`);
        expect((await readCarryChanges(engine, RUN, 0, 10)).map(c => c.op)).toEqual(['delete']);
      }, 120_000);
    });
  });
}
