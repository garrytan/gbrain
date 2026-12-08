/**
 * Installation identity, evidence privileges and cleanup safety of the managed carry's change tracking
 * (src/core/engine-sql/managed-carry-tracking.ts), on PGLite and, with DATABASE_URL, on Postgres. The recording is pinned
 * by test/engine-sql-managed-carry-tracking.test.ts and the integrity checks by ...-integrity.test.ts.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: each installation has its own id and a fenced read for another installation (a same-run drop and reinstall)
 *    or for none reads not intact; row-level security or a policy on the evidence reads not intact and a table owner who
 *    cannot bypass it is refused rather than shown an empty delta; the install revokes grants that default privileges
 *    gave a named role; cleanup refuses, and removes nothing, when an object it did not create hangs on the evidence
 *    tables or the run row names another run; an inheritance child added while the install waits for its table locks is
 *    seen; a page of any accepted size is read (Postgres).
 *  - Regression: a carry that read an empty delta from a replaced installation, from evidence hidden by a policy, or
 *    after an audit trigger on the evidence was dropped with it, or trusted evidence a named role could append to,
 *    would cut a managed brain over with stale or missing rows.
 *  - Why existing coverage misses it: the integrity tests tamper with the installation in place and drop it for good;
 *    none replaces it by the same run, hides evidence by policy, grants through default privileges or races a table lock.
 *  - Seam: none; the two-session test holds a table lock on another connection.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import {
  CARRY_FUNCTION, CARRY_SCHEMA, CarryTrackingError, dropCarryTracking, installCarryTracking, readCarryChanges, readCarryDelta, trackingIntact,
} from '../src/core/engine-sql/managed-carry-tracking.ts';
import { assertNoCarryTracking } from './helpers/carry-tracking.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const RUN = '00000000-0000-4000-8000-00000000cd01';
const OTHER = '00000000-0000-4000-8000-00000000cd02';
const WT = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NOT_INTACT = { intact: false, changes: [], count: 0 };
const CARRIED = ['git_canonical_brain', 'op_checkpoint_paths', 'op_checkpoints', 'persistence_brain', 'persistence_consumers', 'persistence_counters', 'persistence_effects',
  'persistence_host_bindings', 'persistence_local_writers', 'persistence_requests', 'persistence_source_bindings', 'persistence_topology_changes',
  'persistence_worktree_refreshes', 'persistence_worktrees', 'persistence_writer_protocols', 'sync_wanted_markers'];

async function refusal(promise: Promise<unknown>): Promise<string> {
  try { await promise; } catch (e) { return e instanceof CarryTrackingError ? e.code : `other: ${String(e)}`; }
  return 'none';
}

for (const kind of testBackends()) {
  describe(`managed carry tracking: installation identity, privileges and cleanup (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { const e = new PGLiteEngine(); await e.connect({}); await e.initSchema(); engine = e; close = () => e.disconnect(); }
    }, 120_000);
    afterAll(async () => { await close(); });
    afterEach(async () => {
      for (const table of ['persistence_worktrees', 'persistence_counters']) await engine.executeRaw(`DELETE FROM ${table}`);
      await engine.executeRaw(`DROP SCHEMA IF EXISTS ${CARRY_SCHEMA} CASCADE`);
      await engine.executeRaw(`DROP FUNCTION IF EXISTS public.carry_outside_audit()`);
    });

    const x = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => engine.executeRaw<T>(sql, params);
    const insertWorktree = (n: number) => x(`INSERT INTO persistence_worktrees (id) VALUES ('${WT(n)}')`);
    const exists = async (sql: string): Promise<boolean> => (await x(sql)).length > 0;
    const asRole = <T>(role: string, work: (tx: Pick<BrainEngine, 'executeRaw'>) => Promise<T>): Promise<T> =>
      engine.transaction(async tx => { await tx.executeRaw(`SET LOCAL ROLE ${role}`); return work(tx); });

    describe('each installation has its own id', () => {
      test('an install returns its id, an intact install of the same run returns the same one, and a drop and reinstall of the run another', async () => {
        const first = await installCarryTracking(engine, RUN);
        expect(first.installed).toBe(true);
        expect(first.installId).toMatch(UUID);
        expect(await installCarryTracking(engine, RUN)).toEqual({ installed: false, installId: first.installId });
        expect(await trackingIntact(engine, RUN, first.installId)).toBe(true);
        expect(await trackingIntact(engine, RUN, '00000000-0000-4000-8000-0000000000ff')).toBe(false);
        await dropCarryTracking(engine, RUN);
        const second = await installCarryTracking(engine, RUN);
        expect(second.installId).toMatch(UUID);
        expect(second.installId).not.toBe(first.installId);
      });

      test('a source write, a drop and a reinstall of the same run: the read for the first installation is not intact, the read for the new one is, and a read for none is not', async () => {
        const first = await installCarryTracking(engine, RUN);
        await insertWorktree(1);
        await dropCarryTracking(engine, RUN);
        const second = await installCarryTracking(engine, RUN);
        // The replacement looks whole and its evidence is empty: only the installation id tells it from the one the pre-copy covered.
        expect(await readCarryChanges(engine, RUN, 0, 10)).toEqual([]);
        expect(await readCarryDelta(engine, RUN, first.installId)).toEqual(NOT_INTACT);
        expect(await trackingIntact(engine, RUN, first.installId)).toBe(false);
        expect(await readCarryDelta(engine, RUN, second.installId)).toEqual({ intact: true, changes: [], count: 0 });
        expect(await readCarryDelta(engine, RUN, null)).toEqual(NOT_INTACT);
        expect(await readCarryDelta(engine, RUN, 'not-an-id')).toEqual(NOT_INTACT);
      });

      test('an installation whose run row names another installation id reads not intact', async () => {
        const first = await installCarryTracking(engine, RUN);
        await x(`UPDATE ${CARRY_SCHEMA}.run SET install_id = '00000000-0000-4000-8000-0000000000ee'`);
        expect(await trackingIntact(engine, RUN, first.installId)).toBe(false);
        expect(await trackingIntact(engine, RUN)).toBe(false);
      });
    });

    describe('row-level security and policies cannot hide evidence', () => {
      const hiding: Array<[string, string[]]> = [
        ['row-level security enabled on the evidence table', [`ALTER TABLE ${CARRY_SCHEMA}.changes ENABLE ROW LEVEL SECURITY`]],
        ['row-level security forced on the evidence table', [`ALTER TABLE ${CARRY_SCHEMA}.changes FORCE ROW LEVEL SECURITY`]],
        ['a policy on the evidence table with security off', [`CREATE POLICY carry_hide ON ${CARRY_SCHEMA}.changes FOR SELECT USING (false)`]],
        ['row-level security enabled on the run table', [`ALTER TABLE ${CARRY_SCHEMA}.run ENABLE ROW LEVEL SECURITY`]],
        ['a policy on the run table', [`CREATE POLICY carry_hide ON ${CARRY_SCHEMA}.run FOR SELECT USING (false)`]],
      ];
      for (const [name, sql] of hiding) {
        test(name, async () => {
          const { installId } = await installCarryTracking(engine, RUN);
          expect(await trackingIntact(engine, RUN, installId)).toBe(true);
          for (const statement of sql) await x(statement);
          expect(await trackingIntact(engine, RUN, installId)).toBe(false);
          expect(await readCarryDelta(engine, RUN, installId)).toEqual(NOT_INTACT);
          expect(await refusal(readCarryChanges(engine, RUN, 0, 10))).toBe('carry_tracking_lost');
        });
      }

      if (kind === 'postgres') {
        test('a table owner without BYPASSRLS who forces a select-hiding policy on the evidence is not shown an empty delta', async () => {
          const role = 'carry_rls_owner';
          const [{ db }] = await x<{ db: string }>(`SELECT current_database() AS db`) as [{ db: string }];
          await x(`DROP ROLE IF EXISTS ${role}`);
          await x(`CREATE ROLE ${role} NOSUPERUSER NOBYPASSRLS`);
          try {
            await x(`GRANT CREATE ON DATABASE ${db} TO ${role}`);
            for (const table of CARRIED) await x(`ALTER TABLE ${table} OWNER TO ${role}`);
            // Every statement of the installer and of the final read runs as the table owner, who is neither a superuser nor able to bypass row security.
            const owner = {
              executeRaw: <T>(sql: string, params?: unknown[]) => asRole(role, tx => tx.executeRaw<T>(sql, params)),
              transaction: <T>(fn: (tx: BrainEngine) => Promise<T>): Promise<T> => engine.transaction(async tx => { await tx.executeRaw(`SET LOCAL ROLE ${role}`); return fn(tx); }),
            };
            const { installId } = await installCarryTracking(owner, RUN);
            await insertWorktree(1);
            await asRole(role, async tx => {
              await tx.executeRaw(`ALTER TABLE ${CARRY_SCHEMA}.changes ENABLE ROW LEVEL SECURITY`);
              await tx.executeRaw(`ALTER TABLE ${CARRY_SCHEMA}.changes FORCE ROW LEVEL SECURITY`);
              await tx.executeRaw(`CREATE POLICY carry_insert ON ${CARRY_SCHEMA}.changes FOR INSERT WITH CHECK (true)`);
              await tx.executeRaw(`CREATE POLICY carry_hide ON ${CARRY_SCHEMA}.changes FOR SELECT USING (false)`);
            });
            // The source write is still recorded (the insert policy allows it); a read that returned zero entries here would carry nothing.
            await insertWorktree(2);
            expect(await x(`SELECT count(*)::int AS n FROM ${CARRY_SCHEMA}.changes`)).toEqual([{ n: 2 }]);
            expect(await readCarryDelta(owner, RUN, installId)).toEqual(NOT_INTACT);
          } finally {
            await x(`DROP SCHEMA IF EXISTS ${CARRY_SCHEMA} CASCADE`);
            for (const table of CARRIED) await x(`ALTER TABLE ${table} OWNER TO CURRENT_USER`);
            await x(`REVOKE CREATE ON DATABASE ${db} FROM ${role}`);
            await x(`DROP ROLE ${role}`);
          }
        });
      }
    });

    describe('grants from default privileges do not survive the install', () => {
      test('a named role with default privileges on schemas, tables, sequences and functions holds nothing on the tracking, and cannot append evidence', async () => {
        const role = 'carry_acl_reader';
        await x(`DROP ROLE IF EXISTS ${role}`);
        await x(`CREATE ROLE ${role}`);
        const defaults = ['SCHEMAS TO', 'TABLES TO', 'SEQUENCES TO', 'FUNCTIONS TO'];
        const grant = (what: string): string => `ALTER DEFAULT PRIVILEGES GRANT ${what === 'SCHEMAS TO' ? 'USAGE' : what === 'TABLES TO' ? 'SELECT, INSERT' : what === 'SEQUENCES TO' ? 'USAGE, SELECT, UPDATE' : 'EXECUTE'} ON ${what} ${role}`;
        try {
          for (const d of defaults) await x(grant(d));
          const { installId } = await installCarryTracking(engine, RUN);
          expect(await trackingIntact(engine, RUN, installId)).toBe(true);
          await insertWorktree(1);
          const held = await x<{ what: string }>(`
            SELECT 'schema' AS what FROM pg_namespace n, aclexplode(n.nspacl) a WHERE n.nspname = '${CARRY_SCHEMA}' AND a.grantee = '${role}'::regrole
            UNION ALL SELECT 'relation ' || c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace, aclexplode(c.relacl) a WHERE n.nspname = '${CARRY_SCHEMA}' AND a.grantee = '${role}'::regrole
            UNION ALL SELECT 'function ' || p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace, aclexplode(p.proacl) a WHERE n.nspname = '${CARRY_SCHEMA}' AND a.grantee = '${role}'::regrole`);
          expect(held).toEqual([]);
          await expect(asRole(role, tx => tx.executeRaw(`INSERT INTO ${CARRY_SCHEMA}.changes (run_id, relation, key, key_md5, op) VALUES ('${RUN}', 'persistence_worktrees', '{}', 'x', 'insert')`))).rejects.toThrow(/permission denied/i);
          await expect(asRole(role, tx => tx.executeRaw(`SELECT nextval('${CARRY_SCHEMA}.changes_seq_seq')`))).rejects.toThrow(/permission denied/i);
          expect(await readCarryDelta(engine, RUN, installId)).toMatchObject({ intact: true, count: 1 });
        } finally {
          await x(`DROP SCHEMA IF EXISTS ${CARRY_SCHEMA} CASCADE`);
          for (const d of defaults) await x(`ALTER DEFAULT PRIVILEGES REVOKE ALL ON ${d.replace(' TO', '')} FROM ${role}`);
          await x(`DROP OWNED BY ${role}`);
          await x(`DROP ROLE ${role}`);
        }
      });

      test('a grant on the identity sequence to PUBLIC or a role reads not intact', async () => {
        const { installId } = await installCarryTracking(engine, RUN);
        await x(`GRANT USAGE ON SEQUENCE ${CARRY_SCHEMA}.changes_seq_seq TO PUBLIC`);
        expect(await trackingIntact(engine, RUN, installId)).toBe(false);
      });
    });

    describe('cleanup refuses what it did not create and removes nothing', () => {
      const survives = async (): Promise<void> => {
        expect(await exists(`SELECT 1 FROM pg_class WHERE oid = to_regclass('${CARRY_SCHEMA}.changes')`)).toBe(true);
        expect(await exists(`SELECT 1 FROM pg_class WHERE oid = to_regclass('${CARRY_SCHEMA}.run')`)).toBe(true);
        expect(await exists(`SELECT 1 FROM pg_proc WHERE oid = to_regprocedure('${CARRY_FUNCTION}()')`)).toBe(true);
      };
      const attached: Array<[string, string[], string]> = [
        ['an audit trigger on the evidence table whose function lives outside the schema',
          [`CREATE FUNCTION public.carry_outside_audit() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RETURN NULL; END $f$`,
            `CREATE TRIGGER carry_audit AFTER INSERT ON ${CARRY_SCHEMA}.changes FOR EACH ROW EXECUTE FUNCTION public.carry_outside_audit()`],
          `SELECT 1 FROM pg_trigger WHERE tgname = 'carry_audit' AND tgrelid = '${CARRY_SCHEMA}.changes'::regclass`],
        ['an audit trigger on the run table', [`CREATE FUNCTION public.carry_outside_audit() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RETURN NULL; END $f$`,
          `CREATE TRIGGER carry_audit AFTER INSERT ON ${CARRY_SCHEMA}.run FOR EACH ROW EXECUTE FUNCTION public.carry_outside_audit()`],
          `SELECT 1 FROM pg_trigger WHERE tgname = 'carry_audit' AND tgrelid = '${CARRY_SCHEMA}.run'::regclass`],
        ['a rule on the evidence table', [`CREATE RULE carry_rule AS ON INSERT TO ${CARRY_SCHEMA}.changes DO ALSO NOTHING`],
          `SELECT 1 FROM pg_rewrite WHERE rulename = 'carry_rule'`],
        ['a policy on the evidence table', [`CREATE POLICY carry_policy ON ${CARRY_SCHEMA}.changes FOR SELECT USING (true)`],
          `SELECT 1 FROM pg_policy WHERE polname = 'carry_policy'`],
        ['extended statistics on the evidence table', [`CREATE STATISTICS carry_stat ON relation, op FROM ${CARRY_SCHEMA}.changes`],
          `SELECT 1 FROM pg_statistic_ext WHERE stxname = 'carry_stat'`],
      ];
      for (const [name, statements, probe] of attached) {
        test(`${name} refuses the drop with carry_tracking_unexpected_object; it and the evidence survive`, async () => {
          await installCarryTracking(engine, RUN);
          await insertWorktree(1);
          for (const statement of statements) await x(statement);
          expect(await refusal(dropCarryTracking(engine, RUN))).toBe('carry_tracking_unexpected_object');
          expect(await exists(probe)).toBe(true);
          await survives();
          expect((await x<{ n: number }>(`SELECT count(*)::int AS n FROM ${CARRY_SCHEMA}.changes`))[0]!.n).toBe(1);
        });
      }

      test('a run row that names another run, or no run row, refuses the drop even though the schema comment names this run', async () => {
        await installCarryTracking(engine, RUN);
        await x(`UPDATE ${CARRY_SCHEMA}.run SET run_id = '${OTHER}'`);
        expect(await refusal(dropCarryTracking(engine, RUN))).toBe('carry_tracking_unexpected_object');
        await survives();
        await x(`DELETE FROM ${CARRY_SCHEMA}.run`);
        expect(await refusal(dropCarryTracking(engine, RUN))).toBe('carry_tracking_unexpected_object');
        await survives();
        await x(`DROP SCHEMA ${CARRY_SCHEMA} CASCADE`);
        await assertNoCarryTracking(engine);
      });

      test('an intact install, and a lost one whose run row is still ours, still drop whole', async () => {
        await installCarryTracking(engine, RUN);
        expect(await dropCarryTracking(engine, RUN)).toEqual({ dropped: true });
        await installCarryTracking(engine, RUN);
        await x(`ALTER TABLE persistence_worktrees DISABLE TRIGGER gbrain_carry_rows`);
        expect(await dropCarryTracking(engine, RUN)).toEqual({ dropped: true });
        await assertNoCarryTracking(engine);
      });
    });

    describe('the layout is read under the table locks', () => {
      if (kind === 'postgres') {
        test('an inheritance child created on another session while the install waits for the table locks is seen: the install refuses and leaves nothing', async () => {
          let created!: () => void;
          const childMade = new Promise<void>(resolve => { created = resolve; });
          let commit!: () => void;
          const gate = new Promise<void>(resolve => { commit = resolve; });
          // The other session holds the lock a CREATE TABLE ... INHERITS takes on its parent until it commits.
          const other = engine.transaction(async tx => {
            await tx.executeRaw(`CREATE TABLE persistence_counters_kid () INHERITS (persistence_counters)`);
            created();
            await gate;
          });
          await childMade;
          try {
            const install = refusal(installCarryTracking(engine, RUN));
            // The installer is now blocked on that table: wait until the server says so, then let the other session commit.
            for (let i = 0; i < 100; i++) {
              if (await exists(`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE '%gbrain_carry%'`)) break;
              await Bun.sleep(50);
            }
            commit();
            await other;
            expect(await install).toBe('carry_tracking_unsupported_layout');
            expect(await exists(`SELECT 1 FROM pg_namespace WHERE nspname = '${CARRY_SCHEMA}'`)).toBe(false);
          } finally {
            commit();
            await other.catch(() => undefined);
            await x(`DROP TABLE IF EXISTS persistence_counters_kid`);
          }
        }, 60_000);
      }
    });

    // Postgres only: seeding this many evidence rows through PGLite's single-threaded WASM takes minutes. Bun's spread-argument limit is near 638000.
    if (kind === 'postgres') {
      describe('a large page', () => {
        test('a page of 700000 entries, past the spread-argument limit, is read whole', async () => {
          const { installId } = await installCarryTracking(engine, RUN);
          await x(`INSERT INTO ${CARRY_SCHEMA}.changes (run_id, relation, key, key_md5, op)
                   SELECT '${RUN}', 'persistence_counters', jsonb_build_object('key', g::text), md5(jsonb_build_object('key', g::text)::text), 'insert' FROM generate_series(1, 700000) g`);
          const delta = await readCarryDelta(engine, RUN, installId, 1_000_000);
          expect(delta.intact).toBe(true);
          expect(delta.changes).toHaveLength(700_000);
          expect(delta.count).toBe(700_000);
        }, 240_000);
      });
    }
  });
}
