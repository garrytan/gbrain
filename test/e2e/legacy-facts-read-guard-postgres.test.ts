import { describe, expect, test } from 'bun:test';
import { registerPostgresTests } from '../helpers/test-backends.ts';
import { hasDatabase, setupDB, teardownDB } from './helpers.ts';
import { withdrawnFactHiddenSql } from '../../src/core/eligibility/sql.ts';
import { factDerivationInputGuardSql, factProvenanceOriginRuledSql } from '../../src/core/facts/provenance-slug-sql.ts';
import { legacyFactsReadGuardCheck } from '../../src/commands/doctor/checks/legacy-facts-read-guard.ts';

await registerPostgresTests(() => import('../legacy-facts-read-guard.test.ts'));

describe.skipIf(!hasDatabase())('legacy facts read-guard RLS fail-closed (postgres)', () => {
  test('NOBYPASSRLS role with SELECT on facts/pages fails closed when RLS hides fact_withdrawals, derivation_inputs, or access_rules', async () => {
    const engine = await setupDB();
    const role = `gbrain_rls_reader_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    try {
      await engine.putPage('people/target-example', {
        title: 'Target Example',
        type: 'person',
        compiled_truth: 'Public entity page.',
        timeline: '',
        frontmatter: { visibility: 'world' },
      }, { sourceId: 'default' });
      await engine.insertFact({
        entity_slug: 'people/target-example',
        fact: 'RLS_CANARY_WITHDRAWN_OR_RULED_9901',
        source: 'mcp:put_page',
        source_session: 'put_page:private-folder/purged-origin',
        context: 'private-folder/purged-origin',
        visibility: 'world',
      }, { source_id: 'default' });
      await engine.executeRaw(
        `INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash)
         VALUES ('default', 'world', 'people/target-example', gbrain_fact_fingerprint('RLS_CANARY_WITHDRAWN_OR_RULED_9901'))`,
      );

      const rlsTables = ['facts', 'pages', 'fact_withdrawals', 'derivation_inputs', 'needs_rederive', 'slug_aliases', 'slug_rename_history', 'access_rules', 'access_pending_coverage'] as const;
      const priorRlsRows = await engine.executeRaw<{ relname: string; relrowsecurity: boolean }>(
        `SELECT relname, relrowsecurity FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relname = ANY($1::text[])`,
        [rlsTables],
      );
      const priorRls = new Map(priorRlsRows.map(r => [r.relname, Boolean(r.relrowsecurity)]));
      try {
      await engine.executeRaw(`CREATE ROLE ${role} NOLOGIN NOBYPASSRLS`);
      await engine.executeRaw(`GRANT USAGE ON SCHEMA public TO ${role}`);
      await engine.executeRaw(`GRANT SELECT ON facts, pages, fact_withdrawals, derivation_inputs, needs_rederive, slug_aliases, slug_rename_history, access_rules, access_pending_coverage TO ${role}`);
      for (const tbl of rlsTables) {
        await engine.executeRaw(`ALTER TABLE ${tbl} ENABLE ROW LEVEL SECURITY`);
      }
      await engine.executeRaw(`DROP POLICY IF EXISTS facts_read_all ON facts`);
      await engine.executeRaw(`CREATE POLICY facts_read_all ON facts FOR SELECT TO ${role} USING (true)`);
      await engine.executeRaw(`DROP POLICY IF EXISTS pages_read_all ON pages`);
      await engine.executeRaw(`CREATE POLICY pages_read_all ON pages FOR SELECT TO ${role} USING (true)`);

      const res = await engine.transaction(async (tx) => {
        await tx.executeRaw(`SET LOCAL ROLE ${role}`);
        const rWithdrawn = await tx.executeRaw<{ id: number }>(
          `SELECT id FROM facts WHERE source_id = 'default' AND ${withdrawnFactHiddenSql('facts')}`,
        );
        const rDi = await tx.executeRaw<{ id: number }>(
          `SELECT id FROM facts WHERE source_id = 'default' AND ${factDerivationInputGuardSql('facts', 'rls_di_any', 'rls_di', 'rls_p', 'rls_p.deleted_at IS NOT NULL')}`,
        );
        const rOrigin = await tx.executeRaw<{ id: number }>(
          `SELECT id FROM facts WHERE source_id = 'default'${factProvenanceOriginRuledSql('facts', { satisfiedArraySql: 'ARRAY[]::text[]' })}`,
        );
        const docCheck = await legacyFactsReadGuardCheck(tx, ['default']);
        return { rWithdrawn: rWithdrawn.length, rDi: rDi.length, rOrigin: rOrigin.length, docCheck };
      });
      expect(res.rWithdrawn).toBe(0);
      expect(res.rDi).toBe(0);
      expect(res.rOrigin).toBe(0);
      expect(res.docCheck.status).toBe('warn');
      expect(res.docCheck.fix_unavailable_reason).toBe('check_errored');
      expect((res.docCheck.details as Record<string, unknown>).health).toBe('unknown');
      expect((res.docCheck.details as Record<string, unknown>).count).toBe('unknown');
      expect((res.docCheck.details as Record<string, unknown>).reason).toBe('rls_unreadable');
      } finally {
        await engine.executeRaw(`DROP POLICY IF EXISTS facts_read_all ON facts`).catch(() => {});
        await engine.executeRaw(`DROP POLICY IF EXISTS pages_read_all ON pages`).catch(() => {});
        for (const tbl of rlsTables) {
          if (priorRls.get(tbl) === false) {
            await engine.executeRaw(`ALTER TABLE ${tbl} DISABLE ROW LEVEL SECURITY`).catch(() => {});
          }
        }
        await engine.executeRaw(`DROP OWNED BY ${role}`).catch(() => {});
        await engine.executeRaw(`DROP ROLE IF EXISTS ${role}`).catch(() => {});
      }
    } finally {
      await teardownDB();
    }
  });
});
