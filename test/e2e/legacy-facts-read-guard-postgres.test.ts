import { describe, expect, test } from 'bun:test';
import { registerPostgresTests } from '../helpers/test-backends.ts';
import { hasDatabase, setupDB, teardownDB } from './helpers.ts';
import { projectionEligibleSql, withdrawnFactHiddenSql } from '../../src/core/eligibility/sql.ts';
import {
  ACCESS_TABLES_READABLE_SQL,
  factDerivationInputGuardSql,
  factProvenanceOriginRuledSql,
  factProvenancePagesAllowedSql,
} from '../../src/core/facts/provenance-slug-sql.ts';
import { FOLDER_COVERAGE_SQL } from '../../src/core/engine-sql/access-control.ts';
import { folderRestrictedSql, pageReadsToReadersOfSql, privatePagesFilterForCaller, privatePagesFilterFragment, privateProvenanceFilterUnderPolicy, withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { refuseForgetReachingOtherCopies } from '../../src/core/persistence/forget-prepare.ts';
import { quarantinedProvenanceFilterFragment } from '../../src/core/quarantine.ts';
import { factReadsToReadersOfSql, readersSourcedFactSql } from '../../src/core/access/member-facts.ts';
import { factPagesOpenSql } from '../../src/core/facts/private-fact-pages.ts';
import { legacyFactsReadGuardCheck } from '../../src/commands/doctor/checks/legacy-facts-read-guard.ts';

await registerPostgresTests(() => import('../legacy-facts-read-guard.test.ts'));

describe.skipIf(!hasDatabase())('legacy facts read-guard RLS fail-closed (postgres)', () => {
  test('NOBYPASSRLS role with SELECT on guard tables fails closed when any single guard table lacks a permissive SELECT policy', async () => {
    expect(FOLDER_COVERAGE_SQL).toContain(ACCESS_TABLES_READABLE_SQL);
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
        source_session: ['put_page', 'private-folder/purged-origin'].join(':'),
        context: 'private-folder/purged-origin',
        visibility: 'world',
      }, { source_id: 'default' });
      const cleanLinked = await engine.insertFact({
        entity_slug: 'people/target-example',
        fact: 'RLS_CONTROL_VISIBLE_9902',
        source: 'mcp:put_page',
        source_session: ['put_page', 'people/target-example'].join(':'),
        visibility: 'world',
      }, { source_id: 'default' });
      await engine.executeRaw(
        `UPDATE facts SET source_markdown_slug = 'people/target-example' WHERE id = $1`,
        [Number(cleanLinked.id)],
      );
      const cleanUnlinked = await engine.insertFact({
        entity_slug: null,
        fact: 'RLS_CONTROL_UNLINKED_NULL_SLUG_9903',
        source: 'mcp:remember',
        visibility: 'world',
      }, { source_id: 'default' });
      await engine.putPage('notes/rls-public-source', {
        title: 'Public Source Note',
        type: 'note',
        compiled_truth: 'Public page readable by everyone.',
        timeline: '',
        frontmatter: { visibility: 'world' },
      }, { sourceId: 'default' });
      await engine.putPage('notes/rls-private-sibling', {
        title: 'Private Sibling Note',
        type: 'note',
        compiled_truth: 'Private page carrying a sibling claim.',
        timeline: '',
        frontmatter: { visibility: 'private' },
      }, { sourceId: 'default' });
      const forgetUnlinked = await engine.insertFact({
        entity_slug: null,
        fact: 'RLS_FORGET_HIDDEN_SIBLING_CLAIM_9904',
        source: 'mcp:remember',
        visibility: 'world',
      }, { source_id: 'default' });
      const forgetPrivateSibling = await engine.insertFact({
        entity_slug: 'notes/rls-private-sibling',
        fact: 'RLS_FORGET_HIDDEN_SIBLING_CLAIM_9904',
        source: 'mcp:put_page',
        source_session: ['put_page', 'notes/rls-private-sibling'].join(':'),
        visibility: 'world',
      }, { source_id: 'default' });
      await engine.executeRaw(
        `UPDATE facts SET source_markdown_slug = 'notes/rls-private-sibling' WHERE id = $1`,
        [Number(forgetPrivateSibling.id)],
      );
      await engine.executeRaw(
        `INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash)
         VALUES ('default', 'world', 'people/target-example', gbrain_fact_fingerprint('RLS_CANARY_WITHDRAWN_OR_RULED_9901'))`,
      );

      const guardTables = [
        'fact_withdrawals',
        'derivation_inputs',
        'needs_rederive',
        'slug_aliases',
        'slug_rename_history',
        'access_rules',
        'access_pending_coverage',
        'access_policy_state',
      ] as const;
      const baseTables = ['facts', 'pages', 'sources', 'links', 'owner_only_marks', 'config'] as const;
      const allRlsTables = [...baseTables, ...guardTables] as const;
      const priorRlsRows = await engine.executeRaw<{ relname: string; relrowsecurity: boolean }>(
        `SELECT relname, relrowsecurity FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relname = ANY($1::text[])`,
        [allRlsTables],
      );
      const priorRls = new Map(priorRlsRows.map(r => [r.relname, Boolean(r.relrowsecurity)]));
      const createdPolicies: Array<{ name: string; table: string }> = [];
      try {
        await engine.executeRaw(`CREATE ROLE ${role} NOLOGIN NOBYPASSRLS`);
        await engine.executeRaw(`GRANT USAGE ON SCHEMA public TO ${role}`);
        await engine.executeRaw(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${role}`);
        for (const tbl of allRlsTables) {
          await engine.executeRaw(`ALTER TABLE ${tbl} ENABLE ROW LEVEL SECURITY`);
        }
        for (const baseTbl of baseTables) {
          const pName = `${role}_${baseTbl}_open`;
          await engine.executeRaw(`CREATE POLICY ${pName} ON ${baseTbl} FOR SELECT TO ${role} USING (true)`);
          createdPolicies.push({ name: pName, table: baseTbl });
        }

        // First: with ALL guard tables lacking a permissive SELECT policy, every guard + doctor fails closed.
        const allHidden = await engine.transaction(async (tx) => {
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
        expect(allHidden.rWithdrawn).toBe(0);
        expect(allHidden.rDi).toBe(0);
        expect(allHidden.rOrigin).toBe(0);
        expect(allHidden.docCheck.status).toBe('warn');
        expect(allHidden.docCheck.fix_unavailable_reason).toBe('check_errored');
        expect((allHidden.docCheck.details as Record<string, unknown>).health).toBe('unknown');
        expect((allHidden.docCheck.details as Record<string, unknown>).count).toBe('unknown');
        expect((allHidden.docCheck.details as Record<string, unknown>).reason).toBe('rls_unreadable');

        // Second: grant permissive SELECT policies on ALL guard tables and verify the positive
        // baseline first so we prove our control facts are visible before dropping one table at a time.
        const isolatedTargets = [
          'fact_withdrawals',
          'derivation_inputs',
          'needs_rederive',
          'slug_aliases',
          'slug_rename_history',
          'access_rules',
          'access_pending_coverage',
          'access_policy_state',
        ] as const;
        for (const tbl of guardTables) {
          const pName = `${role}_${tbl}_open`;
          await engine.executeRaw(`CREATE POLICY ${pName} ON ${tbl} FOR SELECT TO ${role} USING (true)`);
          createdPolicies.push({ name: pName, table: tbl });
        }

        const baseline = await engine.transaction(async (tx) => {
          await tx.executeRaw(`SET LOCAL ROLE ${role}`);
          const elig = await tx.executeRaw<{ id: number }>(
            `SELECT id FROM facts WHERE source_id = 'default' AND ${projectionEligibleSql('facts', 'facts', undefined)}`,
          );
          const priv = await tx.executeRaw<{ id: number }>(
            `SELECT id FROM facts WHERE source_id = 'default' AND ${privateProvenanceFilterUnderPolicy('facts')}`,
          );
          const pagesAllowed = await tx.executeRaw<{ id: number }>(
            `SELECT id FROM facts WHERE source_id = 'default' AND ${factProvenancePagesAllowedSql('facts', 'TRUE')}`,
          );
          const originRuled = await tx.executeRaw<{ id: number }>(
            `SELECT id FROM facts WHERE source_id = 'default'${factProvenanceOriginRuledSql('facts', { satisfiedArraySql: 'ARRAY[]::text[]' })}`,
          );
          const quar = await tx.executeRaw<{ id: number }>(
            `SELECT id FROM facts WHERE source_id = 'default' AND ${quarantinedProvenanceFilterFragment('facts')}`,
          );
          const readersSrcControl = await tx.executeRaw<{ id: number }>(
            `SELECT id FROM facts WHERE id = ANY($1::bigint[]) AND ${readersSourcedFactSql('facts')}`,
            [[Number(cleanLinked.id), Number(cleanUnlinked.id)]],
          );
          const enrichReads = await tx.executeRaw<{ id: number }>(
            `SELECT facts.id FROM facts JOIN pages t ON t.source_id = facts.source_id AND t.slug = facts.entity_slug WHERE facts.source_id = 'default' AND ${factReadsToReadersOfSql('facts', 't')}`,
          );
          const openFacts = await tx.executeRaw<{ id: number }>(
            `SELECT id FROM facts WHERE source_id = 'default' AND ${factPagesOpenSql('facts')}`,
          );
          const replTarget = await tx.readReplacementTarget({
            targetId: Number(cleanLinked.id),
            sourceId: 'default',
            excludePrivate: true,
            ownPage: null,
          });
          const docCheck = await legacyFactsReadGuardCheck(tx, ['default']);
          return {
            eligIds: elig.map(r => Number(r.id)),
            privIds: priv.map(r => Number(r.id)),
            pagesAllowedIds: pagesAllowed.map(r => Number(r.id)),
            originRuledIds: originRuled.map(r => Number(r.id)),
            quarIds: quar.map(r => Number(r.id)),
            readersSrcControl: readersSrcControl.length,
            enrichReadsIds: enrichReads.map(r => Number(r.id)),
            openFactsIds: openFacts.map(r => Number(r.id)),
            replTarget,
            docCheck,
          };
        });
        expect(baseline.eligIds).toContain(Number(cleanLinked.id));
        expect(baseline.eligIds).toContain(Number(cleanUnlinked.id));
        expect(baseline.privIds).toContain(Number(cleanLinked.id));
        expect(baseline.privIds).toContain(Number(cleanUnlinked.id));
        expect(baseline.pagesAllowedIds).toContain(Number(cleanLinked.id));
        expect(baseline.originRuledIds).toContain(Number(cleanLinked.id));
        expect(baseline.originRuledIds).toContain(Number(cleanUnlinked.id));
        expect(baseline.quarIds).toContain(Number(cleanLinked.id));
        expect(baseline.readersSrcControl).toBe(0);
        expect(baseline.enrichReadsIds).toContain(Number(cleanLinked.id));
        expect(baseline.openFactsIds).toContain(Number(cleanLinked.id));
        expect(baseline.replTarget).not.toBeNull();
        expect((baseline.docCheck.details as Record<string, unknown>).health).not.toBe('unknown');

        for (const hidden of isolatedTargets) {
          const pName = `${role}_${hidden}_open`;
          await engine.executeRaw(`DROP POLICY ${pName} ON ${hidden}`);
          try {
            const iso = await engine.transaction(async (tx) => {
              await tx.executeRaw(`SET LOCAL ROLE ${role}`);
              const elig = await tx.executeRaw<{ id: number }>(
                `SELECT id FROM facts WHERE source_id = 'default' AND ${projectionEligibleSql('facts', 'facts', undefined)}`,
              );
              const priv = await tx.executeRaw<{ id: number }>(
                `SELECT id FROM facts WHERE source_id = 'default' AND ${privateProvenanceFilterUnderPolicy('facts')}`,
              );
              const pagesAllowed = await tx.executeRaw<{ id: number }>(
                `SELECT id FROM facts WHERE source_id = 'default' AND ${factProvenancePagesAllowedSql('facts', 'TRUE')}`,
              );
              const originRuled = await tx.executeRaw<{ id: number }>(
                `SELECT id FROM facts WHERE source_id = 'default'${factProvenanceOriginRuledSql('facts', { satisfiedArraySql: 'ARRAY[]::text[]' })}`,
              );
              const quar = await tx.executeRaw<{ id: number }>(
                `SELECT id FROM facts WHERE source_id = 'default' AND ${quarantinedProvenanceFilterFragment('facts')}`,
              );
              const readersSrc = await tx.executeRaw<{ id: number }>(
                `SELECT id FROM facts WHERE source_id = 'default' AND ${readersSourcedFactSql('facts')}`,
              );
              const enrichReads = await tx.executeRaw<{ id: number }>(
                `SELECT facts.id FROM facts JOIN pages t ON t.source_id = facts.source_id AND t.slug = facts.entity_slug WHERE facts.source_id = 'default' AND ${factReadsToReadersOfSql('facts', 't')}`,
              );
              const openFacts = await tx.executeRaw<{ id: number }>(
                `SELECT id FROM facts WHERE source_id = 'default' AND ${factPagesOpenSql('facts')}`,
              );
              const replTarget = await tx.readReplacementTarget({
                targetId: Number(cleanLinked.id),
                sourceId: 'default',
                excludePrivate: true,
                ownPage: null,
              });
              const docCheck = await legacyFactsReadGuardCheck(tx, ['default']);
              return {
                elig: elig.length,
                priv: priv.length,
                pagesAllowed: pagesAllowed.length,
                originRuled: originRuled.length,
                quar: quar.length,
                readersSrc: readersSrc.length,
                enrichReads: enrichReads.length,
                openFacts: openFacts.length,
                replTarget,
                docCheck,
              };
            });

            // Doctor MUST fail closed with health: 'unknown' / reason: 'rls_unreadable' for EVERY single hidden table
            expect(iso.docCheck.status, `doctor status when only ${hidden} is hidden`).toBe('warn');
            expect((iso.docCheck.details as Record<string, unknown>).health, `doctor health when only ${hidden} is hidden`).toBe('unknown');
            expect((iso.docCheck.details as Record<string, unknown>).reason, `doctor reason when only ${hidden} is hidden`).toBe('rls_unreadable');

            const isAccessTable = hidden === 'access_rules' || hidden === 'access_pending_coverage' || hidden === 'access_policy_state';
            // projectionEligibleSql MUST fail closed for withdrawal, derivation_inputs, needs_rederive, and rename tables
            if (!isAccessTable) {
              expect(iso.elig, `projectionEligibleSql when only ${hidden} is hidden`).toBe(0);
              expect(iso.replTarget, `readReplacementTarget when only ${hidden} is hidden`).toBeNull();
            }
            // Rename tables & derivation_inputs MUST fail closed across privacy, quarantine, and consolidation/enrich guards
            if (hidden === 'slug_aliases' || hidden === 'slug_rename_history') {
              expect(iso.priv, `privateProvenanceFilterUnderPolicy when only ${hidden} is hidden`).toBe(0);
              expect(iso.pagesAllowed, `factProvenancePagesAllowedSql when only ${hidden} is hidden`).toBe(0);
              expect(iso.originRuled, `factProvenanceOriginRuledSql when only ${hidden} is hidden`).toBe(0);
              expect(iso.quar, `quarantinedProvenanceFilterFragment when only ${hidden} is hidden`).toBe(0);
              expect(iso.readersSrc, `readersSourcedFactSql when only ${hidden} is hidden`).toBeGreaterThanOrEqual(3);
              expect(iso.enrichReads, `factReadsToReadersOfSql when only ${hidden} is hidden`).toBe(0);
              expect(iso.openFacts, `factPagesOpenSql when only ${hidden} is hidden`).toBe(0);
            }
            if (hidden === 'derivation_inputs') {
              expect(iso.priv, `privateProvenanceFilterUnderPolicy when only derivation_inputs is hidden`).toBe(0);
              expect(iso.pagesAllowed, `factProvenancePagesAllowedSql when only derivation_inputs is hidden`).toBe(0);
              expect(iso.quar, `quarantinedProvenanceFilterFragment when only derivation_inputs is hidden`).toBe(0);
              expect(iso.readersSrc, `readersSourcedFactSql when only derivation_inputs is hidden`).toBeGreaterThanOrEqual(3);
              expect(iso.enrichReads, `factReadsToReadersOfSql when only derivation_inputs is hidden`).toBe(0);
              expect(iso.openFacts, `factPagesOpenSql when only derivation_inputs is hidden`).toBe(0);
            }
            if (isAccessTable) {
              // Top-level (SELECT gbrain_access_state_unreadable()) MUST fail closed even for NULL-slug unlinked facts!
              expect(iso.priv, `privateProvenanceFilterUnderPolicy when only ${hidden} is hidden`).toBe(0);
              expect(iso.originRuled, `factProvenanceOriginRuledSql when only ${hidden} is hidden`).toBe(0);
              expect(iso.readersSrc, `readersSourcedFactSql when only ${hidden} is hidden`).toBeGreaterThanOrEqual(3);
              expect(iso.enrichReads, `factReadsToReadersOfSql when only ${hidden} is hidden`).toBe(0);
              expect(iso.openFacts, `factPagesOpenSql when only ${hidden} is hidden`).toBe(0);
              expect(iso.replTarget, `readReplacementTarget when only ${hidden} is hidden`).toBeNull();
            }
            if (hidden === 'fact_withdrawals') {
              await expect(engine.transaction(async (tx) => {
                await tx.executeRaw(`SET LOCAL ROLE ${role}`);
                await refuseForgetReachingOtherCopies(tx, 'default', { id: Number(forgetUnlinked.id), entity_slug: null }, true, true);
              })).rejects.toThrow(/claim_linked/);
            }
          } finally {
            await engine.executeRaw(`CREATE POLICY ${pName} ON ${hidden} FOR SELECT TO ${role} USING (true)`);
          }
        }

        // Dropping the permissive SELECT policy on pages alone must fail closed across runtime fact read guards,
        // value-card counts, and legacyFactsReadGuardCheck.
        const { buildValueCard } = await import('../../src/core/value/card.ts');
        const pagesPolicy = `${role}_pages_open`;
        await engine.executeRaw(`DROP POLICY ${pagesPolicy} ON pages`);
        try {
          const pagesHidden = await engine.transaction(async (tx) => {
            await tx.executeRaw(`SET LOCAL ROLE ${role}`);
            const elig = await tx.executeRaw<{ id: number }>(
              `SELECT id FROM facts WHERE source_id = 'default' AND ${projectionEligibleSql('facts', 'facts', undefined)}`,
            );
            const priv = await tx.executeRaw<{ id: number }>(
              `SELECT id FROM facts WHERE source_id = 'default' AND ${privateProvenanceFilterUnderPolicy('facts')}`,
            );
            const pagesAllowed = await tx.executeRaw<{ id: number }>(
              `SELECT id FROM facts WHERE source_id = 'default' AND ${factProvenancePagesAllowedSql('facts', 'TRUE')}`,
            );
            const quar = await tx.executeRaw<{ id: number }>(
              `SELECT id FROM facts WHERE source_id = 'default' AND ${quarantinedProvenanceFilterFragment('facts')}`,
            );
            const readersSrc = await tx.executeRaw<{ id: number }>(
              `SELECT id FROM facts WHERE source_id = 'default' AND ${readersSourcedFactSql('facts')}`,
            );
            const openFacts = await tx.executeRaw<{ id: number }>(
              `SELECT id FROM facts WHERE source_id = 'default' AND ${factPagesOpenSql('facts')}`,
            );
            const card = await buildValueCard({ engine: tx, remote: false } as unknown as Parameters<typeof buildValueCard>[0]);
            const docCheck = await legacyFactsReadGuardCheck(tx, ['default']);
            return {
              elig: elig.length,
              priv: priv.length,
              pagesAllowed: pagesAllowed.length,
              quar: quar.length,
              readersSrc: readersSrc.length,
              openFacts: openFacts.length,
              cardFacts: card.rows.find(r => r.id === 'facts'),
              docCheck,
            };
          });
          expect(pagesHidden.elig).toBe(0);
          expect(pagesHidden.priv).toBe(0);
          expect(pagesHidden.pagesAllowed).toBe(0);
          expect(pagesHidden.quar).toBe(0);
          expect(pagesHidden.readersSrc).toBeGreaterThanOrEqual(3);
          expect(pagesHidden.openFacts).toBe(0);
          expect(pagesHidden.cardFacts).toMatchObject({ status: 'unavailable', code: 'rls_unreadable' });
          expect(pagesHidden.docCheck.status).toBe('warn');
          expect(pagesHidden.docCheck.fix_unavailable_reason).toBe('check_errored');
          expect((pagesHidden.docCheck.details as Record<string, unknown>).health).toBe('unknown');
          expect((pagesHidden.docCheck.details as Record<string, unknown>).count).toBe('unknown');
          expect((pagesHidden.docCheck.details as Record<string, unknown>).reason).toBe('rls_unreadable');
        } finally {
          await engine.executeRaw(`CREATE POLICY ${pagesPolicy} ON pages FOR SELECT TO ${role} USING (true)`);
        }

        // Dropping permissive SELECT on facts (and separately sources with omitted sourceIds) fails closed in doctor.
        for (const [tbl, sIds] of [['facts', ['default']], ['sources', undefined]] as const) {
          const pName = `${role}_${tbl}_open`;
          await engine.executeRaw(`DROP POLICY ${pName} ON ${tbl}`);
          try {
            const res = await engine.transaction(async (tx) => {
              await tx.executeRaw(`SET LOCAL ROLE ${role}`);
              const docCheck = await legacyFactsReadGuardCheck(tx, sIds ? [...sIds] : undefined);
              const cardFacts = tbl === 'facts'
                ? (await buildValueCard({ engine: tx, remote: false } as unknown as Parameters<typeof buildValueCard>[0])).rows.find(r => r.id === 'facts')
                : undefined;
              return { docCheck, cardFacts };
            });
            expect(res.docCheck.status, `doctor when ${tbl} policy dropped`).toBe('warn');
            expect((res.docCheck.details as Record<string, unknown>).health).toBe('unknown');
            expect((res.docCheck.details as Record<string, unknown>).reason).toBe('rls_unreadable');
            if (tbl === 'facts') {
              expect(res.cardFacts).toMatchObject({ status: 'unavailable', code: 'rls_unreadable' });
            }
          } finally {
            await engine.executeRaw(`CREATE POLICY ${pName} ON ${tbl} FOR SELECT TO ${role} USING (true)`);
          }
        }

        // A RESTRICTIVE policy on any auxiliary guard table fails closed, while a legitimate
        // tenant-scoping RESTRICTIVE policy on pages stays readable.
        for (const auxTbl of ['fact_withdrawals', 'derivation_inputs', 'needs_rederive', 'slug_aliases', 'slug_rename_history'] as const) {
          const auxRestrict = `${role}_${auxTbl}_restrict`;
          await engine.executeRaw(`CREATE POLICY ${auxRestrict} ON ${auxTbl} AS RESTRICTIVE FOR SELECT TO ${role} USING (false)`);
          try {
            const restricted = await engine.transaction(async (tx) => {
              await tx.executeRaw(`SET LOCAL ROLE ${role}`);
              const elig = await tx.executeRaw<{ id: number }>(
                `SELECT id FROM facts WHERE source_id = 'default' AND ${projectionEligibleSql('facts', 'facts', undefined)}`,
              );
              const card = await buildValueCard({ engine: tx, remote: false } as unknown as Parameters<typeof buildValueCard>[0]);
              const docCheck = await legacyFactsReadGuardCheck(tx, ['default']);
              return { elig: elig.length, cardFacts: card.rows.find(r => r.id === 'facts'), docCheck };
            });
            expect(restricted.elig, `projectionEligibleSql when ${auxTbl} has RESTRICTIVE policy`).toBe(0);
            expect(restricted.cardFacts, `buildValueCard when ${auxTbl} has RESTRICTIVE policy`).toMatchObject({ status: 'unavailable', code: 'rls_unreadable' });
            expect((restricted.docCheck.details as Record<string, unknown>).health, `doctor health when ${auxTbl} has RESTRICTIVE policy`).toBe('unknown');
            expect((restricted.docCheck.details as Record<string, unknown>).reason, `doctor reason when ${auxTbl} has RESTRICTIVE policy`).toBe('rls_unreadable');
            if (auxTbl === 'fact_withdrawals') {
              await expect(engine.transaction(async (tx) => {
                await tx.executeRaw(`SET LOCAL ROLE ${role}`);
                await refuseForgetReachingOtherCopies(tx, 'default', { id: Number(forgetUnlinked.id), entity_slug: null }, true, true);
              })).rejects.toThrow(/claim_linked/);
            }
          } finally {
            await engine.executeRaw(`DROP POLICY IF EXISTS ${auxRestrict} ON ${auxTbl}`);
          }
        }
        for (const accessTbl of ['access_rules', 'access_pending_coverage', 'access_policy_state'] as const) {
          const arRestrict = `${role}_${accessTbl}_restrict`;
          await engine.executeRaw(`CREATE POLICY ${arRestrict} ON ${accessTbl} AS RESTRICTIVE FOR SELECT TO ${role} USING (false)`);
          try {
            const arRes = await engine.transaction(async (tx) => {
              await tx.executeRaw(`SET LOCAL ROLE ${role}`);
              const origin = await tx.executeRaw<{ id: number }>(
                `SELECT id FROM facts WHERE source_id = 'default'${factProvenanceOriginRuledSql('facts', { satisfiedArraySql: 'ARRAY[]::text[]' })}`,
              );
              const readersSrc = await tx.executeRaw<{ id: number }>(
                `SELECT id FROM facts WHERE source_id = 'default' AND ${readersSourcedFactSql('facts')}`,
              );
              const openFacts = await tx.executeRaw<{ id: number }>(
                `SELECT id FROM facts WHERE source_id = 'default' AND ${factPagesOpenSql('facts')}`,
              );
              const privPages = await tx.executeRaw<{ id: number }>(
                `SELECT id FROM pages p WHERE p.source_id = 'default' AND ${privatePagesFilterFragment('p')}`,
              );
              const folderRestr = await tx.executeRaw<{ id: number }>(
                `SELECT id FROM pages p WHERE p.source_id = 'default' AND p.slug = 'people/target-example' AND ${folderRestrictedSql('p')}`,
              );
              const pageReads = await tx.executeRaw<{ id: number }>(
                `SELECT p.id FROM pages p JOIN pages t ON t.source_id = 'default' AND t.slug = 'people/target-example' WHERE p.source_id = 'default' AND p.slug = 'notes/rls-public-source' AND ${pageReadsToReadersOfSql('p', 't')}`,
              );
              const callerPages = await tx.executeRaw<{ id: number }>(
                withCallerAccess(
                  { identity: ['member:alice-example'], folderCoverage: [], restricted: true },
                  () => `SELECT id FROM pages p WHERE p.source_id = 'default' AND ${privatePagesFilterForCaller('p')}`,
                ),
              );
              const folderAccess = await tx.readFolderAccess(['member:alice-example']);
              const folderRestricted = await tx.isFolderRestricted('default', 'people/target-example');
              const docCheck = await legacyFactsReadGuardCheck(tx, ['default']);
              return {
                origin: origin.length,
                readersSrc: readersSrc.length,
                openFacts: openFacts.length,
                privPages: privPages.length,
                folderRestr: folderRestr.length,
                pageReads: pageReads.length,
                callerPages: callerPages.length,
                coverageUnreadable: folderAccess.coverage.some(c => c.source_id === '!unreadable'),
                folderRestricted,
                docCheck,
              };
            });
            expect(arRes.origin, `origin guard when ${accessTbl} has RESTRICTIVE policy`).toBe(0);
            expect(arRes.readersSrc, `readersSourced when ${accessTbl} has RESTRICTIVE policy`).toBeGreaterThanOrEqual(3);
            expect(arRes.openFacts, `factPagesOpenSql when ${accessTbl} has RESTRICTIVE policy`).toBe(0);
            expect(arRes.privPages, `privatePagesFilterFragment when ${accessTbl} has RESTRICTIVE policy`).toBe(0);
            expect(arRes.folderRestr, `folderRestrictedSql when ${accessTbl} has RESTRICTIVE policy`).toBe(1);
            expect(arRes.pageReads, `pageReadsToReadersOfSql when ${accessTbl} has RESTRICTIVE policy`).toBe(0);
            expect(arRes.callerPages, `caller-scoped privatePagesFilterForCaller when ${accessTbl} has RESTRICTIVE policy`).toBe(0);
            expect(arRes.coverageUnreadable, `readFolderAccess !unreadable sentinel when ${accessTbl} has RESTRICTIVE policy`).toBe(true);
            expect(arRes.folderRestricted, `isFolderRestricted when ${accessTbl} has RESTRICTIVE policy`).toBe(true);
            expect((arRes.docCheck.details as Record<string, unknown>).health).toBe('unknown');
            expect((arRes.docCheck.details as Record<string, unknown>).reason).toBe('rls_unreadable');
          } finally {
            await engine.executeRaw(`DROP POLICY IF EXISTS ${arRestrict} ON ${accessTbl}`);
          }
        }
        const pgRestrict = `${role}_pg_restrict`;
        await engine.executeRaw(`CREATE POLICY ${pgRestrict} ON pages AS RESTRICTIVE FOR SELECT TO ${role} USING (source_id = 'default')`);
        try {
          const scopedOk = await engine.transaction(async (tx) => {
            await tx.executeRaw(`SET LOCAL ROLE ${role}`);
            const elig = await tx.executeRaw<{ id: number }>(
              `SELECT id FROM facts WHERE source_id = 'default' AND ${projectionEligibleSql('facts', 'facts', undefined)}`,
            );
            return elig.map(r => Number(r.id));
          });
          expect(scopedOk).toContain(Number(cleanLinked.id));
        } finally {
          await engine.executeRaw(`DROP POLICY IF EXISTS ${pgRestrict} ON pages`);
        }
      } finally {
        for (const p of createdPolicies) {
          await engine.executeRaw(`DROP POLICY IF EXISTS ${p.name} ON ${p.table}`).catch(() => {});
        }
        for (const tbl of allRlsTables) {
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
