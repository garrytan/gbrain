import { describe, expect, test } from 'bun:test';
import { registerPostgresTests } from '../helpers/test-backends.ts';
import { hasDatabase, setupDB, teardownDB } from './helpers.ts';
import { withdrawnFactHiddenSql } from '../../src/core/eligibility/sql.ts';
import { factDerivationInputGuardSql, factProvenanceOriginRuledSql } from '../../src/core/facts/provenance-slug-sql.ts';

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

      await engine.executeRaw(`CREATE ROLE ${role} NOLOGIN NOBYPASSRLS`);
      await engine.executeRaw(`GRANT USAGE ON SCHEMA public TO ${role}`);
      await engine.executeRaw(`GRANT SELECT ON facts, pages, fact_withdrawals, derivation_inputs, access_rules, access_pending_coverage TO ${role}`);
      await engine.executeRaw(`ALTER TABLE facts ENABLE ROW LEVEL SECURITY`);
      await engine.executeRaw(`CREATE POLICY facts_read_all ON facts FOR SELECT TO ${role} USING (true)`);
      await engine.executeRaw(`ALTER TABLE pages ENABLE ROW LEVEL SECURITY`);
      await engine.executeRaw(`CREATE POLICY pages_read_all ON pages FOR SELECT TO ${role} USING (true)`);
      await engine.executeRaw(`ALTER TABLE fact_withdrawals ENABLE ROW LEVEL SECURITY`);
      await engine.executeRaw(`ALTER TABLE derivation_inputs ENABLE ROW LEVEL SECURITY`);
      await engine.executeRaw(`ALTER TABLE access_rules ENABLE ROW LEVEL SECURITY`);
      await engine.executeRaw(`ALTER TABLE access_pending_coverage ENABLE ROW LEVEL SECURITY`);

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
        return { rWithdrawn: rWithdrawn.length, rDi: rDi.length, rOrigin: rOrigin.length };
      });
      expect(res.rWithdrawn).toBe(0);
      expect(res.rDi).toBe(0);
      expect(res.rOrigin).toBe(0);
    } finally {
      await engine.executeRaw(`DROP POLICY IF EXISTS facts_read_all ON facts`).catch(() => {});
      await engine.executeRaw(`DROP POLICY IF EXISTS pages_read_all ON pages`).catch(() => {});
      await engine.executeRaw(`ALTER TABLE facts DISABLE ROW LEVEL SECURITY`).catch(() => {});
      await engine.executeRaw(`ALTER TABLE pages DISABLE ROW LEVEL SECURITY`).catch(() => {});
      await engine.executeRaw(`DROP OWNED BY ${role}`).catch(() => {});
      await engine.executeRaw(`DROP ROLE IF EXISTS ${role}`).catch(() => {});
      await teardownDB();
    }
  });
});
