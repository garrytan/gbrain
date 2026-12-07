/**
 * Change tracking for the managed carry of an engine swap (src/core/engine-sql/managed-carry-tracking.ts), on PGLite and,
 * with DATABASE_URL, on Postgres.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: while a run's tracking is installed, every insert, update, delete, key change and truncate of the 16 carried
 *    tables is recorded as a changed key; a write before the install is not; `trackingIntact` is false the moment a
 *    trigger, the function, the evidence or the run binding is missing, disabled or different; `dropCarryTracking` puts
 *    the catalog back exactly; and nothing of it is visible to the checks that walk the brain's own schema.
 *  - Regression: a swap that carries only the changed keys loses a row the tracking did not see (a missed operation, a
 *    trigger dropped or disabled mid-run, a write under session_replication_role = replica) or refuses a healthy brain
 *    because the evidence made the graduation relation set unclassified.
 *  - Why existing coverage misses it: nothing else installs these triggers; test/engine-swap-managed-storage.test.ts
 *    pins the managed-mode relation list only.
 *  - Seam: none. The real engine and its own SQL; the tests that break a trigger do it with DDL a person could run.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { MANAGED_MODE_RELATIONS } from '../src/core/engine-swap/plan.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import {
  CARRY_FUNCTION, CARRY_ROW_TRIGGER, CARRY_SCHEMA, CARRY_TRUNCATE_TRIGGER, CarryTrackingError, MANAGED_CARRY_KEYS, MANAGED_CARRY_RELATIONS,
  carryChangesCount, dropCarryTracking, installCarryTracking, readCarryChanges, trackingIntact,
} from '../src/core/engine-sql/managed-carry-tracking.ts';
import { assertRelationSet } from '../src/core/persistence/graduation-inventory.ts';
import { assertNoCarryTracking, carryCatalogSnapshot } from './helpers/carry-tracking.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const RUN = '00000000-0000-4000-8000-00000000ca01';
const OTHER = '00000000-0000-4000-8000-00000000ca02';
const WT = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

async function refusal(promise: Promise<unknown>): Promise<string> {
  try { await promise; } catch (e) { return e instanceof CarryTrackingError ? e.code : `other: ${String(e)}`; }
  return 'none';
}

for (const kind of testBackends()) {
  describe(`managed carry change tracking (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { const e = new PGLiteEngine(); await e.connect({}); await e.initSchema(); engine = e; close = () => e.disconnect(); }
    }, 120_000);
    afterAll(async () => { await close(); });
    afterEach(async () => {
      await engine.executeRaw('DELETE FROM persistence_worktrees');
      await engine.executeRaw('DELETE FROM sync_wanted_markers');
      await engine.executeRaw(`DROP SCHEMA IF EXISTS ${CARRY_SCHEMA} CASCADE`); // whatever a test left, even a tracking it broke
    });

    const changes = async (afterSeq = 0) => (await readCarryChanges(engine, RUN, afterSeq, 1000)).map(c => ({ relation: c.relation, key: c.key, op: c.op }));
    const insertWorktree = (n: number) => engine.executeRaw(`INSERT INTO persistence_worktrees (id) VALUES ('${WT(n)}')`);

    test('the carried relations are 16 real tables, each tracked by its primary key, and cover the managed-mode relations', async () => {
      expect(MANAGED_CARRY_RELATIONS).toHaveLength(16);
      for (const relation of MANAGED_CARRY_RELATIONS) {
        const pk = await engine.executeRaw<{ cols: string }>(
          `SELECT string_agg(a.attname, ',' ORDER BY a.attname) AS cols FROM pg_constraint con
             JOIN pg_class c ON c.oid = con.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
             JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = ANY (con.conkey)
            WHERE con.contype = 'p' AND c.relkind = 'r' AND n.nspname = current_schema() AND c.relname = $1`, [relation]);
        expect([relation, pk[0]?.cols]).toEqual([relation, [...MANAGED_CARRY_KEYS[relation]].sort().join(',')]);
      }
      expect(MANAGED_MODE_RELATIONS.filter(r => !(MANAGED_CARRY_RELATIONS as readonly string[]).includes(r))).toEqual([]);
      expect(MANAGED_CARRY_RELATIONS.filter(r => !MANAGED_MODE_RELATIONS.includes(r))).toEqual(['git_canonical_brain', 'op_checkpoint_paths', 'op_checkpoints', 'sync_wanted_markers']);
    });

    test('a brain that never installs the tracking has none of it, and a fresh schema carries no tracking object', async () => {
      await assertNoCarryTracking(engine);
    });

    test('install is idempotent for the same run, refuses another live run, and reports intact only for its own run', async () => {
      expect(await trackingIntact(engine, RUN)).toBe(false);
      expect(await installCarryTracking(engine, RUN)).toEqual({ installed: true });
      expect(await trackingIntact(engine, RUN)).toBe(true);
      expect(await trackingIntact(engine, OTHER)).toBe(false);
      expect(await installCarryTracking(engine, RUN)).toEqual({ installed: false });
      expect(await refusal(installCarryTracking(engine, OTHER))).toBe('carry_tracking_other_run');
      expect(await trackingIntact(engine, RUN)).toBe(true);
      expect(await refusal(readCarryChanges(engine, OTHER, 0, 10))).toBe('carry_tracking_lost');
    });

    test('an insert, an update, a delete, a key change and a truncate are each recorded with their key', async () => {
      await installCarryTracking(engine, RUN);
      await insertWorktree(1);
      expect(await changes()).toEqual([{ relation: 'persistence_worktrees', key: { id: WT(1) }, op: 'insert' }]);
      await engine.executeRaw(`UPDATE persistence_worktrees SET id = id`);
      expect(await changes()).toEqual([{ relation: 'persistence_worktrees', key: { id: WT(1) }, op: 'update' }]);
      await engine.executeRaw(`UPDATE persistence_worktrees SET id = '${WT(2)}'`);
      expect(await changes()).toEqual([
        { relation: 'persistence_worktrees', key: { id: WT(1) }, op: 'delete' },
        { relation: 'persistence_worktrees', key: { id: WT(2) }, op: 'update' },
      ]);
      await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE id = '${WT(2)}'`);
      expect((await changes()).map(c => `${c.key.id}:${c.op}`)).toEqual([`${WT(1)}:delete`, `${WT(2)}:delete`]);
      await engine.executeRaw(`TRUNCATE sync_wanted_markers`);
      expect((await changes()).at(-1)).toEqual({ relation: 'sync_wanted_markers', key: {}, op: 'truncate' });
    });

    test('a composite key records every key column as text, and a table with another key records its own', async () => {
      await installCarryTracking(engine, RUN);
      await engine.executeRaw(`INSERT INTO sync_wanted_markers (source_id, intent, requested_by) VALUES ('default', 'pull', 'test')`);
      await engine.executeRaw(`INSERT INTO persistence_counters (key) VALUES ('example') ON CONFLICT DO NOTHING`);
      const all = await changes();
      expect(all).toEqual([
        { relation: 'sync_wanted_markers', key: { source_id: 'default', intent: 'pull' }, op: 'insert' },
        { relation: 'persistence_counters', key: { key: 'example' }, op: 'insert' },
      ]);
      for (const c of all) expect(Object.keys(c.key).sort()).toEqual([...MANAGED_CARRY_KEYS[c.relation as keyof typeof MANAGED_CARRY_KEYS]].sort());
      await engine.executeRaw(`DELETE FROM persistence_counters WHERE key = 'example'`);
    });

    test('a write before the install is not recorded, and one after it is', async () => {
      await insertWorktree(1);
      await installCarryTracking(engine, RUN);
      expect(await changes()).toEqual([]);
      expect(await carryChangesCount(engine, RUN)).toBe(0);
      await insertWorktree(2);
      expect(await changes()).toEqual([{ relation: 'persistence_worktrees', key: { id: WT(2) }, op: 'insert' }]);
    });

    test('a rolled back write and a write the database refuses record nothing', async () => {
      await installCarryTracking(engine, RUN);
      await engine.transaction(async tx => { await tx.executeRaw(`INSERT INTO persistence_worktrees (id) VALUES ('${WT(3)}')`); throw new Error('rollback'); }).catch(() => undefined);
      await insertWorktree(4);
      await expect(insertWorktree(4)).rejects.toThrow(/duplicate key|unique/i);
      expect(await changes()).toEqual([{ relation: 'persistence_worktrees', key: { id: WT(4) }, op: 'insert' }]);
    });

    test('reads are ordered by seq, collapse a key to its latest event, page by seq and are counted', async () => {
      await installCarryTracking(engine, RUN);
      await insertWorktree(1); await insertWorktree(2); await insertWorktree(3);
      await engine.executeRaw(`UPDATE persistence_worktrees SET id = id WHERE id = '${WT(1)}'`);
      await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE id = '${WT(2)}'`);
      const all = await readCarryChanges(engine, RUN, 0, 100);
      expect(all.map(c => `${c.key.id}:${c.op}`)).toEqual([`${WT(3)}:insert`, `${WT(1)}:update`, `${WT(2)}:delete`]);
      expect(all.map(c => c.seq)).toEqual([...all.map(c => c.seq)].sort((a, b) => a - b));
      expect(await carryChangesCount(engine, RUN)).toBe(3);
      const first = await readCarryChanges(engine, RUN, 0, 2);
      const rest = await readCarryChanges(engine, RUN, first.at(-1)!.seq, 2);
      expect([...first, ...rest]).toEqual(all);
      expect(await readCarryChanges(engine, RUN, all.at(-1)!.seq, 10)).toEqual([]);
      expect(await refusal(readCarryChanges(engine, RUN, -1, 10))).toBe('carry_tracking_invalid');
      expect(await refusal(readCarryChanges(engine, RUN, 0, 0))).toBe('carry_tracking_invalid');
    });

    test('a write under session_replication_role = replica is tracked too', async () => {
      await installCarryTracking(engine, RUN);
      await engine.transaction(async tx => {
        await tx.executeRaw(`SET LOCAL session_replication_role = replica`);
        await tx.executeRaw(`INSERT INTO persistence_worktrees (id) VALUES ('${WT(5)}')`);
      });
      expect(await changes()).toEqual([{ relation: 'persistence_worktrees', key: { id: WT(5) }, op: 'insert' }]);
    });

    test('a role that may write a carried table writes it with the tracking installed and cannot read the evidence', async () => {
      await installCarryTracking(engine, RUN);
      await engine.executeRaw(`DROP ROLE IF EXISTS carry_writer`);
      await engine.executeRaw(`CREATE ROLE carry_writer BYPASSRLS`);
      try {
        await engine.executeRaw(`GRANT INSERT ON persistence_worktrees TO carry_writer`);
        await engine.transaction(async tx => {
          await tx.executeRaw(`SET LOCAL ROLE carry_writer`);
          await tx.executeRaw(`INSERT INTO persistence_worktrees (id) VALUES ('${WT(6)}')`);
        });
        expect(await changes()).toEqual([{ relation: 'persistence_worktrees', key: { id: WT(6) }, op: 'insert' }]);
        await expect(engine.transaction(async tx => {
          await tx.executeRaw(`SET LOCAL ROLE carry_writer`);
          await tx.executeRaw(`SELECT * FROM ${CARRY_SCHEMA}.changes`);
        })).rejects.toThrow(/permission denied/i);
      } finally {
        await dropCarryTracking(engine, RUN);
        await engine.executeRaw(`REVOKE ALL ON persistence_worktrees FROM carry_writer`);
        await engine.executeRaw(`DROP ROLE carry_writer`);
      }
    });

    describe('intact fails closed', () => {
      const broken: Array<[string, string[]]> = [
        ['a row trigger dropped', [`DROP TRIGGER ${CARRY_ROW_TRIGGER} ON persistence_requests`]],
        ['a truncate trigger dropped', [`DROP TRIGGER ${CARRY_TRUNCATE_TRIGGER} ON sync_wanted_markers`]],
        ['a trigger disabled', [`ALTER TABLE persistence_effects DISABLE TRIGGER ${CARRY_ROW_TRIGGER}`]],
        ['a trigger set to fire only for ordinary sessions', [`ALTER TABLE persistence_effects ENABLE TRIGGER ${CARRY_ROW_TRIGGER}`]],
        ['a trigger recreated for fewer operations', [`DROP TRIGGER ${CARRY_ROW_TRIGGER} ON op_checkpoints`, `CREATE TRIGGER ${CARRY_ROW_TRIGGER} AFTER INSERT ON op_checkpoints FOR EACH ROW EXECUTE FUNCTION ${CARRY_FUNCTION}()`, `ALTER TABLE op_checkpoints ENABLE ALWAYS TRIGGER ${CARRY_ROW_TRIGGER}`]],
        ['the function replaced by another body', [`CREATE OR REPLACE FUNCTION ${CARRY_FUNCTION}() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $f$ BEGIN RETURN NULL; END $f$`]],
        ['the evidence table dropped', [`DROP TABLE ${CARRY_SCHEMA}.changes`]],
        ['the run binding naming another run', [`UPDATE ${CARRY_SCHEMA}.run SET run_id = 'someone-else'`]],
        ['the run binding removed', [`DELETE FROM ${CARRY_SCHEMA}.run`]],
      ];
      for (const [name, sql] of broken) {
        test(name, async () => {
          await installCarryTracking(engine, RUN);
          expect(await trackingIntact(engine, RUN)).toBe(true);
          for (const statement of sql) await engine.executeRaw(statement);
          expect(await trackingIntact(engine, RUN)).toBe(false);
          // A run whose binding names another run is that run's tracking, not ours to repair.
          expect(await refusal(installCarryTracking(engine, RUN))).toBe(name === 'the run binding naming another run' ? 'carry_tracking_other_run' : 'carry_tracking_lost');
        });
      }

      test('a lost run is dropped whole and installs again', async () => {
        await installCarryTracking(engine, RUN);
        await engine.executeRaw(`DROP TRIGGER ${CARRY_ROW_TRIGGER} ON persistence_requests`);
        expect(await dropCarryTracking(engine, RUN)).toEqual({ dropped: true });
        await assertNoCarryTracking(engine);
        expect(await installCarryTracking(engine, RUN)).toEqual({ installed: true });
        expect(await trackingIntact(engine, RUN)).toBe(true);
      });
    });

    test('drop restores the exact catalog from before the install, is idempotent and never drops another run or a foreign schema', async () => {
      const before = await carryCatalogSnapshot(engine);
      await installCarryTracking(engine, RUN);
      await insertWorktree(1);
      expect(await carryCatalogSnapshot(engine)).not.toEqual(before);
      expect(await refusal(dropCarryTracking(engine, OTHER))).toBe('carry_tracking_other_run');
      expect(await trackingIntact(engine, RUN)).toBe(true);
      expect(await dropCarryTracking(engine, RUN)).toEqual({ dropped: true });
      expect(await carryCatalogSnapshot(engine)).toEqual(before);
      await assertNoCarryTracking(engine);
      expect(await dropCarryTracking(engine, RUN)).toEqual({ dropped: false });
      await engine.executeRaw(`CREATE SCHEMA ${CARRY_SCHEMA}`);
      try {
        expect(await refusal(installCarryTracking(engine, RUN))).toBe('carry_tracking_foreign_schema');
        expect(await refusal(dropCarryTracking(engine, RUN))).toBe('carry_tracking_foreign_schema');
      } finally { await engine.executeRaw(`DROP SCHEMA ${CARRY_SCHEMA}`); }
    });

    test('an installed run adds nothing to the brain\'s own schema, so the graduation relation set and the schema version read the same', async () => {
      const own = async () => (await engine.executeRaw<{ relname: string }>(
        `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = current_schema() ORDER BY 1`)).map(r => r.relname);
      const before = await own();
      await installCarryTracking(engine, RUN);
      expect(await own()).toEqual(before);
      await assertRelationSet(engine, kind);
      await engine.initSchema();
      expect(await trackingIntact(engine, RUN)).toBe(true);
    });

    test('the swap helper names every object of an installed tracking and passes on a clean brain', async () => {
      await assertNoCarryTracking(engine);
      await installCarryTracking(engine, RUN);
      let failure = '';
      try { await assertNoCarryTracking(engine); } catch (e) { failure = String((e as Error).message); }
      expect(failure).toContain('schema gbrain_carry');
      expect(failure).toContain('function track');
      expect(failure).toContain(`trigger ${CARRY_ROW_TRIGGER} on persistence_requests`);
      expect(failure).toContain(`trigger ${CARRY_TRUNCATE_TRIGGER} on git_canonical_brain`);
      await dropCarryTracking(engine, RUN);
      await assertNoCarryTracking(engine);
    });
  });
}
