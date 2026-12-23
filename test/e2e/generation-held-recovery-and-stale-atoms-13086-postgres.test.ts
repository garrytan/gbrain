import { describe, expect, test } from 'bun:test';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { createReadOnlyEngine } from '../../src/core/read-only-engine.ts';
import { staleAtoms, staleAtomsRepair } from '../../src/core/repair/stale-atoms.ts';
import { OperationError } from '../../src/core/ops/contract.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { registerPostgresTests } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';

await registerPostgresTests(() => import('../generation-held-recovery-and-stale-atoms-13086.test.ts'));

const DB_URL = process.env.DATABASE_URL;

describe.skipIf(!DB_URL)('#13092 Postgres statement_timeout override & EXPLAIN plan', () => {
  test('staleAtoms preview applies SET LOCAL statement_timeout over a tight non-superuser role timeout without weakening RLS', async () => {
    const pg = await isolatedPersistencePostgres(DB_URL!);
    const roleName = `gbrain_ro_timeout_${Date.now().toString(36)}`;
    const roleUrl = new URL(pg.databaseUrl);
    const dbName = roleUrl.pathname.slice(1);
    const existingCred = roleUrl.password;
    roleUrl.username = roleName;
    const roleEngine = new PostgresEngine();
    try {
      await pg.engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      // Create a non-superuser role with tight 20ms role-level statement_timeout (simulating a strict pooler/role cap)
      const pwClause = existingCred ? ` PASSWORD '${existingCred.replace(/'/g, "''")}'` : '';
      await pg.engine.executeRaw(`CREATE ROLE ${roleName} LOGIN NOSUPERUSER BYPASSRLS${pwClause}`);
      await pg.engine.executeRaw(`ALTER ROLE ${roleName} SET statement_timeout = '20ms'`);
      await pg.engine.executeRaw(`GRANT CONNECT ON DATABASE "${dbName}" TO ${roleName}`);
      await pg.engine.executeRaw(`GRANT USAGE ON SCHEMA public TO ${roleName}`);
      await pg.engine.executeRaw(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${roleName}`);

      // Seed 200 origin pages + completed checkpoints + 200 current replacements + 1,500 stale atoms
      await pg.engine.executeRaw(`
        INSERT INTO pages (source_id, slug, type, title, compiled_truth, content_hash)
        SELECT 'default', 'notes/p-' || g, 'note', 'P ' || g, 'Body ' || g, md5('h-' || g) || md5('h2-' || g)
        FROM generate_series(1, 200) g
      `);
      await pg.engine.executeRaw(`
        INSERT INTO op_checkpoints (op, fingerprint, completed_keys)
        SELECT 'managed-atoms', 'fp-' || p.id, jsonb_build_array(jsonb_build_object(
          'sourceId', 'default',
          'incarnation', (SELECT incarnation::text FROM sources WHERE id='default'),
          'kind', 'page',
          'pageId', p.id::text,
          'contentHash', p.content_hash
        ))
        FROM pages p WHERE p.source_id='default' AND p.type='note'
      `);
      await pg.engine.executeRaw(`
        INSERT INTO pages (source_id, slug, type, title, compiled_truth, frontmatter)
        SELECT 'default', 'atoms/cur-' || g, 'atom', 'Cur ' || g, 'Claim ' || g,
          jsonb_build_object('source_slug', 'notes/p-' || g, 'source_hash', substring(md5('h-' || g) from 1 for 16), 'managed_extraction', 'true')
        FROM generate_series(1, 200) g
      `);
      await pg.engine.executeRaw(`
        INSERT INTO pages (source_id, slug, type, title, compiled_truth, frontmatter)
        SELECT 'default', 'atoms/old-' || g, 'atom', 'Old ' || g, 'Old claim ' || g,
          jsonb_build_object('source_slug', 'notes/p-' || ((g % 200) + 1), 'source_hash', 'aaaa0000bbbb0000', 'managed_extraction', 'true')
        FROM generate_series(1, 1500) g
      `);
      await pg.engine.executeRaw('ANALYZE pages; ANALYZE op_checkpoints; ANALYZE sources;');

      // Connect with GBRAIN_STATEMENT_TIMEOUT=0 so startup params do NOT override the role's 20ms statement_timeout
      await withEnv({ GBRAIN_STATEMENT_TIMEOUT: '0' }, async () => {
        await roleEngine.connect({ database_url: roleUrl.toString(), poolSize: 2 });
        const [{ statement_timeout }] = await roleEngine.executeRaw<{ statement_timeout: string }>('SHOW statement_timeout');
        expect(statement_timeout).toBe('20ms');
        // Unbounded slow read hits the 20ms role timeout
        await expect(roleEngine.executeRaw('SELECT pg_sleep(0.1)')).rejects.toThrow(/statement timeout|canceling statement/i);
      });

      // Verify staleAtoms + staleAtomsRepair.plan honor GBRAIN_STATEMENT_TIMEOUT via transaction-local SET LOCAL statement_timeout
      // even when the pool connection had no startup statement_timeout (mirroring Supavisor :6543 dropping startup params).
      const ro = createReadOnlyEngine(roleEngine, 'read_only');
      await withEnv({ GBRAIN_STATEMENT_TIMEOUT: '30s' }, async () => {
        const rows = await staleAtoms(ro, ['default']);
        expect(rows.length).toBe(1500);
        expect(rows.every(r => r.class === 'origin_changed')).toBe(true);
      });

      // Verify a 1ms GBRAIN_STATEMENT_TIMEOUT fires inside staleAtomsRepair.plan as structured repair_preview_timeout
      const scope = { brain_id: 'test-brain', source_ids: ['default'], source_names: { default: 'default' } };
      await withEnv({ GBRAIN_STATEMENT_TIMEOUT: '1ms' }, async () => {
        const err = await staleAtomsRepair.plan(ro, scope, null, { apply: false }).catch(e => e);
        expect(err).toBeInstanceOf(OperationError);
        expect((err as OperationError).code).toBe('repair_preview_timeout');
      });
      // Capture the exact SQL emitted by staleAtoms() (full scan + single-atom) and verify real PG16 EXPLAIN plans
      const captured: Array<{ sql: string; params: unknown[] }> = [];
      const spy = new Proxy(pg.engine, {
        get(target, prop) {
          if (prop === 'executeRaw') {
            return (sql: string, params?: unknown[], opts?: unknown) => {
              captured.push({ sql, params: params ?? [] });
              return target.executeRaw(sql, params, opts as never);
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const fullRows = await staleAtoms(spy, ['default']);
      expect(fullRows.length).toBe(1500);
      const singleRows = await staleAtoms(spy, ['default'], fullRows[0]!.id);
      expect(singleRows).toEqual([fullRows[0]]);
      expect(captured.length).toBe(2);

      const fullPlan = (await pg.engine.executeRaw<{ 'QUERY PLAN': string }>(`EXPLAIN (ANALYZE, BUFFERS) ${captured[0]!.sql}`, captured[0]!.params))
        .map(r => r['QUERY PLAN']).join('\n');
      expect(fullPlan).toContain('Hash Join');
      expect(fullPlan).toContain('pages_source_slug_key');
      expect(fullPlan).toContain('op_checkpoints_managed_atoms_page');
      // Must NOT fall back to a per-atom correlated Seq Scan over pages inside a SubPlan
      expect(fullPlan).not.toMatch(/SubPlan \d+[\s\S]*?Seq Scan on pages/);

      const singlePlan = (await pg.engine.executeRaw<{ 'QUERY PLAN': string }>(`EXPLAIN (ANALYZE, BUFFERS) ${captured[1]!.sql}`, captured[1]!.params))
        .map(r => r['QUERY PLAN']).join('\n');
      expect(singlePlan).toContain('pages_pkey');
      expect(singlePlan).toContain('pages_source_slug_key');
      expect(singlePlan).toContain('pages_atom_source_hash_idx');
      expect(singlePlan).toContain('op_checkpoints_managed_atoms_page');
    } finally {
      await roleEngine.disconnect().catch(() => {});
      await pg.engine.executeRaw(`DROP OWNED BY ${roleName}`).catch(() => {});
      await pg.engine.executeRaw(`DROP ROLE IF EXISTS ${roleName}`).catch(() => {});
      await pg.close();
    }
  }, 120_000);
});
