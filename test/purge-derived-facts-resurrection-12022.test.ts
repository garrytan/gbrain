/**
 * #12022: derived facts filed in another entity page B's `## Facts` fence must
 * be stripped from page B, tombstoned in `fact_purges` when solely derived from
 * the purged source page A, and never resurrected by `extract_facts` across
 * BOTH explicit `delete_page --purge` and retention purges (managed + unmanaged).
 *
 * Synthetic data only. Runs on PGLite always, and on Postgres when DATABASE_URL
 * is set (listed in test/postgres-unit-arms.txt).
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operations } from '../src/core/operations.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import { REDERIVE_READABLE_SQL } from '../src/core/eligibility/sql.ts';
import { recordDerivationInputs } from '../src/core/facts/derivation-inputs.ts';
import { renderFactsTable, type ParsedFact } from '../src/core/facts-fence.ts';
import { requestPrincipalForContext, submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { admitWrite, completeWrite } from '../src/core/persistence/journal.ts';
import { submissionAuthority } from '../src/core/persistence/authority.ts';
import { unpurgePage } from '../src/core/persistence/page-purge.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { runPersistenceEffects } from '../src/core/persistence/effects.ts';
import { localHostId } from '../src/core/persistence/identity.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { declarePersistenceProtocol } from '../src/core/persistence/protocol.ts';
import { createPgliteBackup, restorePgliteBackup } from '../src/core/backup/snapshot.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { testBackends } from './helpers/test-backends.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';
import { beliefBrain, withFileBeliefBrain, beliefPage } from './helpers/belief-ledger.ts';
import { durableGitRepo, git } from './helpers/git-publication.ts';

const SOURCE_A = 'meetings/q4-review-example';
const SOURCE_C = 'meetings/kickoff-example';
const TARGET_B = 'companies/acme-example';

const DERIVED_CLAIM = 'Acme renewal cap is 440k USD for Q4';
const UNRELATED_CLAIM = 'Acme headquarters is located in Portland';
const DIRECT_CLAIM = 'Acme was founded in 2019';
const MULTI_INPUT_CLAIM = 'Acme Q4 joint roadmap covers billing v2';
const DUPLICATE_SHARED_CLAIM = 'Acme board meets on Tuesdays';

const getPageOp = operations.find(o => o.name === 'get_page')!;
const recallOp = operations.find(o => o.name === 'recall')!;
const searchOp = operations.find(o => o.name === 'search')!;

function fenceRow(rowNum: number, claim: string, overrides: Partial<ParsedFact> = {}): ParsedFact {
  return {
    rowNum,
    kind: 'fact',
    claim,
    active: true,
    validFrom: '2026-09-01',
    validUntil: undefined,
    notability: 'high',
    visibility: 'world',
    context: 'synthetic test fixture',
    source: 'mcp:put_page',
    confidence: 0.95,
    ...overrides,
  };
}

function pageWithFacts(title: string, type: string, prose: string, rows: ParsedFact[]): string {
  const fence = rows.length ? `\n\n## Facts\n\n${renderFactsTable(rows)}\n` : '\n';
  return `---\ntype: ${type}\ntitle: ${title}\n---\n\n# ${title}\n\n${prose}${fence}`;
}

async function putManaged(ctx: OperationContext, slug: string, content: string): Promise<void> {
  const existing = await ctx.engine.readPageSnapshot(slug, { sourceId: 'default' });
  await submitPageMutation(ctx, {
    operation: 'put_page',
    params: {
      slug,
      source_id: 'default',
      request_id: randomUUID(),
      content,
      ...(existing ? { expected_revision: existing.revision } : {}),
    },
  });
}

async function drainEffects(engine: BrainEngine, sourceId = 'default'): Promise<void> {
  const hostId = localHostId();
  for (let i = 0; i < 12; i++) {
    await runPersistenceEffects(engine, { engine: engine.kind, embedding_disabled: true }, { hostId, limit: 20 });
    const open = await engine.executeRaw(
      "SELECT 1 FROM persistence_effects WHERE source_id = $1 AND state IN ('queued', 'running') AND kind IN ('withdrawal-mirror', 'git')",
      [sourceId],
    );
    if (!open.length) return;
  }
}

async function pageId(engine: BrainEngine, slug: string, sourceId = 'default'): Promise<number> {
  const [row] = await engine.executeRaw<{ id: number }>(
    'SELECT id FROM pages WHERE source_id = $1 AND slug = $2',
    [sourceId, slug],
  );
  return Number(row!.id);
}

async function factByClaim(engine: BrainEngine, slug: string, claim: string, sourceId = 'default') {
  return engine.executeRaw<{ id: number; row_num: number | null; expired_at: Date | string | null; needs_rederive: boolean }>(
    `SELECT f.id, f.row_num, f.expired_at,
            EXISTS (SELECT 1 FROM needs_rederive nr WHERE nr.derived_table = 'facts' AND nr.derived_id = f.id::text) AS needs_rederive
       FROM facts f
      WHERE f.source_id = $1 AND f.source_markdown_slug = $2 AND f.fact = $3
      ORDER BY f.id ASC`,
    [sourceId, slug, claim],
  );
}

async function liveClaimsOn(engine: BrainEngine, slug: string, sourceId = 'default'): Promise<string[]> {
  const rows = await engine.executeRaw<{ fact: string }>(
    'SELECT fact FROM facts WHERE source_id = $1 AND source_markdown_slug = $2 AND expired_at IS NULL ORDER BY row_num NULLS LAST, id',
    [sourceId, slug],
  );
  return rows.map(r => r.fact);
}

async function linkFactToPages(engine: BrainEngine, factId: number, inputPageIds: number[], sourceId = 'default'): Promise<void> {
  await engine.transaction(tx => withCoordinatedWrite(
    tx,
    [sourceId],
    () => recordDerivationInputs(
      tx,
      { table: 'facts', id: factId, sourceId },
      inputPageIds.map(id => ({ table: 'pages', id })),
    ),
    TEST_WRITE_ATTRIBUTION,
  ));
}

function remoteCtx(ctx: OperationContext): OperationContext {
  return { ...ctx, remote: true };
}

for (const backend of testBackends()) {
  describe(`#12022 purged derived facts never resurrect on extract_facts (${backend})`, () => {
    const dbOpts = backend === 'postgres' ? { databaseUrl: process.env.DATABASE_URL } : {};

    test('explicit delete --purge strips page B fence, tombstones fact_purges, blocks extract_facts & remote reads, preserves unrelated facts, and clears on unpurge', () => managedBrain(async ({ engine, ctx, root }) => {
      await putManaged(ctx, SOURCE_A, pageWithFacts('Q4 Review', 'meeting', 'Confidential renewal numbers discussed.', []));
      await putManaged(ctx, SOURCE_C, pageWithFacts('Kickoff', 'meeting', 'Portland office kickoff.', []));
      await putManaged(ctx, TARGET_B, pageWithFacts('Acme Example', 'company', 'Synthetic company overview.', [
        fenceRow(1, DERIVED_CLAIM, { context: SOURCE_A }),
        fenceRow(2, UNRELATED_CLAIM, { context: SOURCE_C }),
        fenceRow(3, DIRECT_CLAIM, { context: 'owner note' }),
      ]));

      const sourceAId = await pageId(engine, SOURCE_A);
      const sourceCId = await pageId(engine, SOURCE_C);
      const [fDerived] = await factByClaim(engine, TARGET_B, DERIVED_CLAIM);
      const [fUnrelated] = await factByClaim(engine, TARGET_B, UNRELATED_CLAIM);
      await linkFactToPages(engine, Number(fDerived!.id), [sourceAId]);
      await linkFactToPages(engine, Number(fUnrelated!.id), [sourceCId]);

      const snapA = await engine.readPageSnapshot(SOURCE_A, { sourceId: 'default' });
      const purgeReqId = randomUUID();
      const purgeRes = await submitPageMutation(ctx, {
        operation: 'delete_page',
        params: {
          slug: SOURCE_A,
          source_id: 'default',
          purge: true,
          request_id: purgeReqId,
          expected_revision: snapA!.revision,
        },
      });
      expect(purgeRes.status).toBe('purged');

      // 1. Page B's DB body has DERIVED_CLAIM stripped, unrelated rows preserved.
      const snapB = await engine.readPageSnapshot(TARGET_B, { sourceId: 'default' });
      expect(snapB!.page.compiled_truth).not.toContain(DERIVED_CLAIM);
      expect(snapB!.page.compiled_truth).toContain(UNRELATED_CLAIM);
      expect(snapB!.page.compiled_truth).toContain(DIRECT_CLAIM);

      // 2. Derived fact is hidden, detached, marked needs_rederive, and tombstoned in fact_purges.
      const derivedRows = await factByClaim(engine, TARGET_B, DERIVED_CLAIM);
      expect(derivedRows).toHaveLength(1);
      expect(derivedRows[0]!.expired_at).not.toBeNull();
      expect(derivedRows[0]!.row_num).toBeNull();
      expect(derivedRows[0]!.needs_rederive).toBe(true);

      const tombstones = await engine.executeRaw<{ subject: string }>(
        'SELECT subject FROM fact_purges WHERE source_id = $1 AND fact_hash = gbrain_fact_fingerprint($2) ORDER BY subject',
        ['default', DERIVED_CLAIM],
      );
      expect(tombstones.map(t => t.subject)).toContain(TARGET_B);

      const unrelatedTombstones = await engine.executeRaw<{ subject: string }>(
        'SELECT subject FROM fact_purges WHERE source_id = $1 AND fact_hash IN (gbrain_fact_fingerprint($2), gbrain_fact_fingerprint($3))',
        ['default', UNRELATED_CLAIM, DIRECT_CLAIM],
      );
      expect(unrelatedTombstones).toHaveLength(0);

      // 3. Page B's retained page_versions do not leak the erased derived claim.
      const leakedVersions = await engine.executeRaw<{ id: number }>(
        'SELECT v.id FROM page_versions v JOIN pages p ON p.id = v.page_id WHERE p.source_id = $1 AND p.slug = $2 AND strpos(lower(v.compiled_truth), $3) > 0',
        ['default', TARGET_B, DERIVED_CLAIM.toLowerCase()],
      );
      expect(leakedVersions).toHaveLength(0);

      // 4. Running extract_facts does NOT resurrect DERIVED_CLAIM; unrelated facts stay live.
      await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });
      expect(await liveClaimsOn(engine, TARGET_B)).toEqual([UNRELATED_CLAIM, DIRECT_CLAIM]);

      // 5. Draining effects mirrors the stripped body onto page B's canonical disk file.
      await drainEffects(engine, 'default');
      const diskPathB = join(root, `${TARGET_B}.md`);
      expect(existsSync(diskPathB)).toBe(true);
      const diskB = readFileSync(diskPathB, 'utf8');
      expect(diskB).not.toContain(DERIVED_CLAIM);
      expect(diskB).toContain(UNRELATED_CLAIM);
      expect(diskB).toContain(DIRECT_CLAIM);

      // 6. remote=true reads (get_page, recall, search) never return DERIVED_CLAIM, still return unrelated claims.
      const rCtx = remoteCtx(ctx);
      const gotB = await getPageOp.handler(rCtx, { slug: TARGET_B, source_id: 'default' });
      expect(JSON.stringify(gotB)).not.toContain(DERIVED_CLAIM);
      expect(JSON.stringify(gotB)).toContain(UNRELATED_CLAIM);
      const recalled = await recallOp.handler(rCtx, { query: 'Acme', entity: TARGET_B, source_id: 'default' });
      expect(JSON.stringify(recalled)).not.toContain(DERIVED_CLAIM);
      expect(JSON.stringify(recalled)).toContain(UNRELATED_CLAIM);
      const searched = await searchOp.handler(rCtx, { query: '440k USD', match: 'keyword', source_id: 'default' });
      expect(JSON.stringify(searched)).not.toContain(DERIVED_CLAIM);

      // 7. unpurgePage clears the derived fact_purges tombstone keyed by request_id.
      const unpurged = await unpurgePage(ctx, { slug: SOURCE_A, source_id: 'default' });
      expect(Number(unpurged.fact_tombstones_cleared)).toBeGreaterThanOrEqual(1);
      const tombstonesAfter = await engine.executeRaw<{ subject: string }>(
        'SELECT subject FROM fact_purges WHERE source_id = $1 AND fact_hash = gbrain_fact_fingerprint($2)',
        ['default', DERIVED_CLAIM],
      );
      expect(tombstonesAfter).toHaveLength(0);
    }, dbOpts), 180_000);

    test('managed retention purge strips page B fence, tombstones fact_purges, and blocks extract_facts resurrection', () => managedBrain(async ({ engine, ctx, root }) => {
      await putManaged(ctx, SOURCE_A, pageWithFacts('Q4 Review', 'meeting', 'Retention target meeting.', []));
      await putManaged(ctx, TARGET_B, pageWithFacts('Acme Example', 'company', 'Synthetic company overview.', [
        fenceRow(1, DERIVED_CLAIM, { context: SOURCE_A }),
        fenceRow(2, DIRECT_CLAIM, { context: 'owner note' }),
      ]));

      const sourceAId = await pageId(engine, SOURCE_A);
      const [fDerived] = await factByClaim(engine, TARGET_B, DERIVED_CLAIM);
      await linkFactToPages(engine, Number(fDerived!.id), [sourceAId]);

      // Soft-delete page A, then run coordinated retention purge.
      const snapA = await engine.readPageSnapshot(SOURCE_A, { sourceId: 'default' });
      await submitPageMutation(ctx, {
        operation: 'delete_page',
        params: { slug: SOURCE_A, source_id: 'default', request_id: randomUUID(), expected_revision: snapA!.revision },
      });

      const purged = await purgeDeletedPagesCoordinated(engine, 0);
      expect(purged.slugs).toContain(SOURCE_A);

      // Page B fence stripped, fact_purges tombstoned, derived fact expired & detached.
      const snapB = await engine.readPageSnapshot(TARGET_B, { sourceId: 'default' });
      expect(snapB!.page.compiled_truth).not.toContain(DERIVED_CLAIM);
      expect(snapB!.page.compiled_truth).toContain(DIRECT_CLAIM);

      const tombstones = await engine.executeRaw<{ subject: string }>(
        'SELECT subject FROM fact_purges WHERE source_id = $1 AND fact_hash = gbrain_fact_fingerprint($2)',
        ['default', DERIVED_CLAIM],
      );
      expect(tombstones.map(t => t.subject)).toContain(TARGET_B);

      // extract_facts must NOT resurrect DERIVED_CLAIM.
      await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });
      expect(await liveClaimsOn(engine, TARGET_B)).toEqual([DIRECT_CLAIM]);

      // Disk file mirrored cleanly without drift.
      await drainEffects(engine, 'default');
      const diskB = readFileSync(join(root, `${TARGET_B}.md`), 'utf8');
      expect(diskB).not.toContain(DERIVED_CLAIM);
      expect(diskB).toContain(DIRECT_CLAIM);

      // remote=true read sees no leaked claim.
      const rCtx = remoteCtx(ctx);
      const gotB = await getPageOp.handler(rCtx, { slug: TARGET_B, source_id: 'default' });
      expect(JSON.stringify(gotB)).not.toContain(DERIVED_CLAIM);
      expect(JSON.stringify(gotB)).toContain(DIRECT_CLAIM);
    }, dbOpts), 180_000);

    test('unmanaged retention purge strips page B fence, tombstones fact_purges, and blocks extract_facts resurrection', async () => {
      const { engine, close } = await isolatedSharedSkillsEngine(dbOpts.databaseUrl);
      try {
        await engine.putPage(SOURCE_A, {
          type: 'meeting',
          title: 'Q4 Review',
          compiled_truth: '# Q4 Review\n\nRetention target.',
          timeline: '',
          frontmatter: {},
        }, { sourceId: 'default' });
        await engine.putPage(TARGET_B, {
          type: 'company',
          title: 'Acme Example',
          compiled_truth: `# Acme Example\n\nOverview.\n\n## Facts\n\n${renderFactsTable([
            fenceRow(1, DERIVED_CLAIM, { context: SOURCE_A }),
            fenceRow(2, DIRECT_CLAIM, { context: 'owner note' }),
          ])}`,
          timeline: '',
          frontmatter: {},
        }, { sourceId: 'default' });

        await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });
        expect(await liveClaimsOn(engine, TARGET_B)).toEqual([DERIVED_CLAIM, DIRECT_CLAIM]);

        const sourceAId = await pageId(engine, SOURCE_A);
        const [fDerived] = await factByClaim(engine, TARGET_B, DERIVED_CLAIM);
        await recordDerivationInputs(engine, { table: 'facts', id: Number(fDerived!.id), sourceId: 'default' }, [{ table: 'pages', id: sourceAId }]);

        await engine.softDeletePage(SOURCE_A, { sourceId: 'default' });
        const purged = await purgeDeletedPagesCoordinated(engine, 0);
        expect(purged.slugs).toContain(SOURCE_A);

        const pageB = await engine.getPage(TARGET_B, { sourceId: 'default' });
        expect(pageB!.compiled_truth).not.toContain(DERIVED_CLAIM);
        expect(pageB!.compiled_truth).toContain(DIRECT_CLAIM);

        const tombstones = await engine.executeRaw<{ subject: string }>(
          'SELECT subject FROM fact_purges WHERE source_id = $1 AND fact_hash = gbrain_fact_fingerprint($2)',
          ['default', DERIVED_CLAIM],
        );
        expect(tombstones.map(t => t.subject)).toContain(TARGET_B);

        // extract_facts must NOT resurrect DERIVED_CLAIM.
        await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });
        expect(await liveClaimsOn(engine, TARGET_B)).toEqual([DIRECT_CLAIM]);
      } finally {
        await close();
      }
    }, 180_000);

    test('extract_facts never resurrects a needs_rederive-hidden or fact_purges-tombstoned row even when a stale fence row persists, while reconciling unrelated new rows', async () => {
      const { engine, close } = await isolatedSharedSkillsEngine(dbOpts.databaseUrl);
      try {
        const NEW_LEGIT_CLAIM = 'Acme opened a Seattle lab in 2026';
        await engine.putPage(TARGET_B, {
          type: 'company',
          title: 'Acme Example',
          compiled_truth: `# Acme Example\n\nOverview.\n\n## Facts\n\n${renderFactsTable([
            fenceRow(1, DERIVED_CLAIM, { context: SOURCE_A }),
            fenceRow(2, MULTI_INPUT_CLAIM, { context: SOURCE_A }),
            fenceRow(3, DIRECT_CLAIM, { context: 'owner note' }),
          ])}`,
          timeline: '',
          frontmatter: {},
        }, { sourceId: 'default' });
        await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });

        const [f1] = await factByClaim(engine, TARGET_B, DERIVED_CLAIM);
        const [f2] = await factByClaim(engine, TARGET_B, MULTI_INPUT_CLAIM);

        // Also mark DIRECT_CLAIM with reason='input_lowered' (trust lowering, NOT purge): must stay unaffected.
        const [fDirect] = await factByClaim(engine, TARGET_B, DIRECT_CLAIM);
        await engine.executeRaw(
          "INSERT INTO needs_rederive(derived_table, derived_id, source_id, reason) VALUES ('facts', $1, 'default', 'input_lowered')",
          [String(fDirect!.id)],
        );

        // Simulate legacy/stale state:
        // - f1 stays positioned at row_num=1, expired + needs_rederive (no fact_purges tombstone!)
        // - f2 is expired + detached (row_num=NULL) + needs_rederive (no fact_purges tombstone!)
        // - row #4 is a tombstoned claim re-appearing in a stale fence
        const TOMBSTONED_STALE = 'Acme secret tariff estimate is 19%';
        await engine.executeRaw('UPDATE facts SET expired_at = now() WHERE id = $1', [Number(f1!.id)]);
        await engine.executeRaw('UPDATE facts SET expired_at = now(), row_num = NULL WHERE id = $1', [Number(f2!.id)]);
        await engine.executeRaw(
          "INSERT INTO needs_rederive(derived_table, derived_id, source_id, reason) VALUES ('facts', $1, 'default', 'page purge'), ('facts', $2, 'default', 'page purge')",
          [String(f1!.id), String(f2!.id)],
        );
        await engine.executeRaw(
          "INSERT INTO fact_purges(source_id, visibility, subject, fact_hash, actor, reason) VALUES ('default', 'world', $1, gbrain_fact_fingerprint($2), 'local_cli:test', 'page purge')",
          [TARGET_B, TOMBSTONED_STALE],
        );

        // Stale fence still holds rows 1, 2, 4 AND adds a legitimate new row 5 alongside row 3.
        await engine.putPage(TARGET_B, {
          type: 'company',
          title: 'Acme Example',
          compiled_truth: `# Acme Example\n\nOverview.\n\n## Facts\n\n${renderFactsTable([
            fenceRow(1, DERIVED_CLAIM, { context: SOURCE_A }),
            fenceRow(2, MULTI_INPUT_CLAIM, { context: SOURCE_A }),
            fenceRow(3, DIRECT_CLAIM, { context: 'owner note' }),
            fenceRow(4, TOMBSTONED_STALE, { context: SOURCE_A }),
            fenceRow(5, NEW_LEGIT_CLAIM, { context: 'owner note' }),
          ])}`,
          timeline: '',
          frontmatter: {},
        }, { sourceId: 'default' });

        await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });

        // None of the three purged/needs_rederive rows resurrected, and BOTH legitimate rows reconciled cleanly!
        expect(await liveClaimsOn(engine, TARGET_B)).toEqual([DIRECT_CLAIM, NEW_LEGIT_CLAIM]);
        const afterF1 = await factByClaim(engine, TARGET_B, DERIVED_CLAIM);
        expect(afterF1).toHaveLength(1);
        expect(afterF1[0]!.expired_at).not.toBeNull();
        expect(afterF1[0]!.needs_rederive).toBe(true);
        const afterF2 = await factByClaim(engine, TARGET_B, MULTI_INPUT_CLAIM);
        expect(afterF2).toHaveLength(1);
        expect(afterF2[0]!.expired_at).not.toBeNull();
        const afterTomb = await factByClaim(engine, TARGET_B, TOMBSTONED_STALE);
        expect(afterTomb).toHaveLength(0);
      } finally {
        await close();
      }
    }, 180_000);

    test('multi-input derivation and duplicate independent claims from non-purged sources are never harmed', () => managedBrain(async ({ engine, ctx }) => {
      await putManaged(ctx, SOURCE_A, pageWithFacts('Q4 Review', 'meeting', 'Meeting A.', []));
      await putManaged(ctx, SOURCE_C, pageWithFacts('Kickoff', 'meeting', 'Meeting C (stays live).', []));
      await putManaged(ctx, TARGET_B, pageWithFacts('Acme Example', 'company', 'Overview.', [
        fenceRow(1, MULTI_INPUT_CLAIM, { context: `${SOURCE_A}, ${SOURCE_C}` }),
        fenceRow(2, DUPLICATE_SHARED_CLAIM, { context: SOURCE_A }),
        fenceRow(3, DUPLICATE_SHARED_CLAIM, { context: SOURCE_C, source: 'mcp:remember' }),
        fenceRow(4, UNRELATED_CLAIM, { context: SOURCE_C }),
      ]));

      const sourceAId = await pageId(engine, SOURCE_A);
      const sourceCId = await pageId(engine, SOURCE_C);
      const [fMulti] = await factByClaim(engine, TARGET_B, MULTI_INPUT_CLAIM);
      const dupRows = await factByClaim(engine, TARGET_B, DUPLICATE_SHARED_CLAIM);
      expect(dupRows).toHaveLength(2);
      const [fDupA, fDupC] = dupRows;

      // fMulti depends on BOTH A and C; fDupA depends on A; fDupC depends ONLY on C.
      await linkFactToPages(engine, Number(fMulti!.id), [sourceAId, sourceCId]);
      await linkFactToPages(engine, Number(fDupA!.id), [sourceAId]);
      await linkFactToPages(engine, Number(fDupC!.id), [sourceCId]);

      const snapA = await engine.readPageSnapshot(SOURCE_A, { sourceId: 'default' });
      await submitPageMutation(ctx, {
        operation: 'delete_page',
        params: { slug: SOURCE_A, source_id: 'default', purge: true, request_id: randomUUID(), expected_revision: snapA!.revision },
      });

      // fMulti is stripped & hidden + needs_rederive, but NOT tombstoned in fact_purges (still has live input C).
      const snapB = await engine.readPageSnapshot(TARGET_B, { sourceId: 'default' });
      expect(snapB!.page.compiled_truth).not.toContain(MULTI_INPUT_CLAIM);
      expect(snapB!.page.compiled_truth).toContain(UNRELATED_CLAIM);
      // Duplicate claim from non-purged C (row #3) MUST survive in page B's fence and facts!
      expect(snapB!.page.compiled_truth).toContain(DUPLICATE_SHARED_CLAIM);
      expect(snapB!.page.compiled_truth).not.toContain(`| 2 | ${DUPLICATE_SHARED_CLAIM}`);
      expect(snapB!.page.compiled_truth).toContain(`| 3 | ${DUPLICATE_SHARED_CLAIM}`);

      const forbiddenTombstones = await engine.executeRaw<{ fact_hash: string }>(
        'SELECT fact_hash FROM fact_purges WHERE source_id = $1 AND fact_hash IN (gbrain_fact_fingerprint($2), gbrain_fact_fingerprint($3))',
        ['default', MULTI_INPUT_CLAIM, DUPLICATE_SHARED_CLAIM],
      );
      expect(forbiddenTombstones).toHaveLength(0);

      // extract_facts keeps fDupC + UNRELATED_CLAIM live and does NOT resurrect fMulti or fDupA.
      await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });
      expect(await liveClaimsOn(engine, TARGET_B)).toEqual([DUPLICATE_SHARED_CLAIM, UNRELATED_CLAIM]);
    }, dbOpts), 180_000);

    test('drifted/uncoordinated disk file on page B never blocks purging page A and never resurrects on extract_facts', () => managedBrain(async ({ engine, ctx, root }) => {
      await putManaged(ctx, SOURCE_A, pageWithFacts('Q4 Review', 'meeting', 'Secret review.', []));
      await putManaged(ctx, TARGET_B, pageWithFacts('Acme Example', 'company', 'Overview.', [
        fenceRow(1, DERIVED_CLAIM, { context: SOURCE_A }),
        fenceRow(2, DIRECT_CLAIM, { context: 'owner note' }),
      ]));

      const sourceAId = await pageId(engine, SOURCE_A);
      const [fDerived] = await factByClaim(engine, TARGET_B, DERIVED_CLAIM);
      await linkFactToPages(engine, Number(fDerived!.id), [sourceAId]);

      // Simulate an uncoordinated local edit on page B's disk file so withdrawal-mirror sees drift.
      const diskPathB = join(root, `${TARGET_B}.md`);
      writeFileSync(diskPathB, readFileSync(diskPathB, 'utf8') + '\nLocal uncoordinated edit.\n');

      const snapA = await engine.readPageSnapshot(SOURCE_A, { sourceId: 'default' });
      const res = await submitPageMutation(ctx, {
        operation: 'delete_page',
        params: { slug: SOURCE_A, source_id: 'default', purge: true, request_id: randomUUID(), expected_revision: snapA!.revision },
      });
      expect(res.status).toBe('purged');

      // DB body, fact_purges, and facts row are all scrubbed despite page B's disk drift.
      const snapB = await engine.readPageSnapshot(TARGET_B, { sourceId: 'default' });
      expect(snapB!.page.compiled_truth).not.toContain(DERIVED_CLAIM);
      expect(snapB!.page.compiled_truth).toContain(DIRECT_CLAIM);

      await drainEffects(engine, 'default');
      await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });
      expect(await liveClaimsOn(engine, TARGET_B)).toEqual([DIRECT_CLAIM]);
    }, dbOpts), 180_000);

    test('durable Git-backed checkout commits both page A deletion and page B fence scrub cleanly with zero failed effects', () => managedBrain(async ({ engine, ctx, root }) => {
      await putManaged(ctx, SOURCE_A, pageWithFacts('Q4 Review', 'meeting', 'Confidential review.', []));
      await putManaged(ctx, TARGET_B, pageWithFacts('Acme Example', 'company', 'Overview.', [
        fenceRow(1, DERIVED_CLAIM, { context: SOURCE_A }),
        fenceRow(2, DIRECT_CLAIM, { context: 'owner note' }),
      ]));
      await drainEffects(engine, 'default');

      const sourceAId = await pageId(engine, SOURCE_A);
      const [fDerived] = await factByClaim(engine, TARGET_B, DERIVED_CLAIM);
      await linkFactToPages(engine, Number(fDerived!.id), [sourceAId]);

      const snapA = await engine.readPageSnapshot(SOURCE_A, { sourceId: 'default' });
      const res = await submitPageMutation(ctx, {
        operation: 'delete_page',
        params: { slug: SOURCE_A, source_id: 'default', purge: true, request_id: randomUUID(), expected_revision: snapA!.revision },
      });
      expect(res.status).toBe('purged');

      await settleManagedGitEffects(engine, 'default');

      expect(existsSync(join(root, `${SOURCE_A}.md`))).toBe(false);
      const diskB = readFileSync(join(root, `${TARGET_B}.md`), 'utf8');
      expect(diskB).not.toContain(DERIVED_CLAIM);
      expect(diskB).toContain(DIRECT_CLAIM);
      expect(git(root, 'status', '--short').trim()).toBe('');

      const stuck = await engine.executeRaw<{ kind: string; state: string }>(
        "SELECT kind, state FROM persistence_effects WHERE source_id = 'default' AND kind IN ('withdrawal-mirror', 'git') AND state <> 'committed'",
      );
      expect(stuck).toEqual([]);
    }, { ...dbOpts, setup: ({ root }) => { writeFileSync(join(root, '.gitignore'), '\n'); durableGitRepo(root, ['.gitignore']); } }), 180_000);

    test('managed extract_facts never resurrects a legacy positioned needs_rederive-hidden fact row on page B', () => managedBrain(async ({ engine, ctx }) => {
      await putManaged(ctx, TARGET_B, pageWithFacts('Acme Example', 'company', 'Overview.', [
        fenceRow(1, DERIVED_CLAIM, { context: SOURCE_A }),
        fenceRow(2, DIRECT_CLAIM, { context: 'owner note' }),
      ]));

      const [f1] = await factByClaim(engine, TARGET_B, DERIVED_CLAIM);
      // Simulate pre-fix state: row #1 stayed in page B's fence while DB row was expired + marked needs_rederive.
      await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
        await tx.executeRaw('UPDATE facts SET expired_at = now() WHERE id = $1', [Number(f1!.id)]);
        await tx.executeRaw(
          "INSERT INTO needs_rederive(derived_table, derived_id, source_id, reason) VALUES ('facts', $1, 'default', 'page purge')",
          [String(f1!.id)],
        );
      }, TEST_WRITE_ATTRIBUTION));

      await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });
      expect(await liveClaimsOn(engine, TARGET_B)).toEqual([DIRECT_CLAIM]);
      const [after] = await factByClaim(engine, TARGET_B, DERIVED_CLAIM);
      expect(after!.expired_at).not.toBeNull();
      expect(after!.needs_rederive).toBe(true);
    }, dbOpts), 180_000);

    test('unmanaged recorded-tombstone retention purge (expireRecordedTombstones) strips page B fence and blocks extract_facts resurrection', () => beliefBrain(async b => {
      await b.put(SOURCE_A, beliefPage({ prose: 'Meeting to expire.' }));
      await b.put(TARGET_B, beliefPage({ facts: [DERIVED_CLAIM, DIRECT_CLAIM], prose: 'Overview.' }));
      const srcId = await pageId(b.engine, SOURCE_A, b.sourceId);
      const [fDerived] = await factByClaim(b.engine, TARGET_B, DERIVED_CLAIM, b.sourceId);
      await linkFactToPages(b.engine, Number(fDerived!.id), [srcId], b.sourceId);

      // Soft-delete page A and backdate deleted_at past cutoff so expireRecordedTombstones handles it.
      await b.engine.softDeletePage(SOURCE_A, { sourceId: b.sourceId });
      await b.engine.executeRaw("UPDATE pages SET deleted_at = deleted_at - interval '2 hours' WHERE source_id = $1 AND slug = $2", [b.sourceId, SOURCE_A]);
      const purged = await purgeDeletedPagesCoordinated(b.engine, 0);
      expect(purged.slugs).toContain(SOURCE_A);

      const snapB = await b.engine.readPageSnapshot(TARGET_B, { sourceId: b.sourceId });
      expect(snapB!.page.compiled_truth).not.toContain(DERIVED_CLAIM);
      expect(snapB!.page.compiled_truth).toContain(DIRECT_CLAIM);

      const tombstones = await b.engine.executeRaw<{ subject: string }>(
        'SELECT subject FROM fact_purges WHERE source_id = $1 AND fact_hash = gbrain_fact_fingerprint($2)',
        [b.sourceId, DERIVED_CLAIM],
      );
      expect(tombstones.map(t => t.subject)).toContain(TARGET_B);

      await runExtractFacts(b.engine, { sourceId: b.sourceId, slugs: [TARGET_B], deferEmbedding: true });
      expect(await liveClaimsOn(b.engine, TARGET_B, b.sourceId)).toEqual([DIRECT_CLAIM]);
    }, dbOpts), 180_000);

    test('pending write on target page B refuses page A purge cleanly with purge_blocked_pending_recovery', () => managedBrain(async ({ engine, ctx }) => {
      await putManaged(ctx, SOURCE_A, pageWithFacts('Q4 Review', 'meeting', 'Secret review.', []));
      await putManaged(ctx, TARGET_B, pageWithFacts('Acme Example', 'company', 'Overview.', [
        fenceRow(1, DERIVED_CLAIM, { context: SOURCE_A }),
        fenceRow(2, DIRECT_CLAIM, { context: 'owner note' }),
      ]));
      const sourceAId = await pageId(engine, SOURCE_A);
      const [fDerived] = await factByClaim(engine, TARGET_B, DERIVED_CLAIM);
      await linkFactToPages(engine, Number(fDerived!.id), [sourceAId]);

      const [src] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation::text AS incarnation FROM sources WHERE id = 'default'");
      const principal = await requestPrincipalForContext(ctx);
      const pending = await admitWrite(engine, {
        principal,
        operation: 'remember',
        sourceId: 'default',
        sourceIncarnation: src!.incarnation,
        slug: TARGET_B,
        requestId: randomUUID(),
        callerIntent: { fact: 'Pending unrelated note on Acme' },
        intent: { fact: 'Pending unrelated note on Acme', entity_slug: TARGET_B },
        authority: await submissionAuthority(ctx, 'remember', 'default', src!.incarnation, TARGET_B),
      });
      await engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        await tx.executeRaw("UPDATE persistence_requests SET state = 'recovering' WHERE id = $1::uuid", [pending.id]);
      });

      const snapA = await engine.readPageSnapshot(SOURCE_A, { sourceId: 'default' });
      await expect(submitPageMutation(ctx, {
        operation: 'delete_page',
        params: { slug: SOURCE_A, source_id: 'default', purge: true, request_id: randomUUID(), expected_revision: snapA!.revision },
      })).rejects.toMatchObject({ code: 'purge_blocked_pending_recovery' });

      // Neither page A nor page B was modified when the purge refused.
      expect(await engine.readPageSnapshot(SOURCE_A, { sourceId: 'default' })).not.toBeNull();
      const snapB = await engine.readPageSnapshot(TARGET_B, { sourceId: 'default' });
      expect(snapB!.page.compiled_truth).toContain(DERIVED_CLAIM);

      // Once the recovering write completes, retrying the purge succeeds cleanly.
      await engine.transaction(tx => completeWrite(tx, pending, 'committed', { status: 'inserted' }));
      await submitPageMutation(ctx, {
        operation: 'delete_page',
        params: { slug: SOURCE_A, source_id: 'default', purge: true, request_id: randomUUID(), expected_revision: snapA!.revision },
      });
      const snapBAfter = await engine.readPageSnapshot(TARGET_B, { sourceId: 'default' });
      expect(snapBAfter!.page.compiled_truth).not.toContain(DERIVED_CLAIM);
      expect(snapBAfter!.page.compiled_truth).toContain(DIRECT_CLAIM);
    }, dbOpts), 180_000);

    test('extract_facts distinguishes input_lowered from purge-hidden, blocks renumbered/edited stale rows and cross-source needs_rederive, and preserves renumbered independent duplicates', async () => {
      const { engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? process.env.DATABASE_URL : undefined);
      try {
        const INPUT_LOWERED_CLAIM = 'Acme Q3 SLA target is 99.95 percent';
        const CROSS_SOURCE_CLAIM = 'Acme confidential partner code is ORCHID-88';
        await engine.putPage(TARGET_B, {
          type: 'company',
          title: 'Acme Example',
          compiled_truth: `# Acme Example\n\nOverview.\n\n## Facts\n\n${renderFactsTable([
            fenceRow(1, DERIVED_CLAIM, { context: SOURCE_A, visibility: 'private' }),
            fenceRow(2, INPUT_LOWERED_CLAIM, { context: SOURCE_C, confidence: 0.7 }),
            fenceRow(3, CROSS_SOURCE_CLAIM, { context: 'federated-src/notes' }),
            fenceRow(4, DUPLICATE_SHARED_CLAIM, { context: SOURCE_A }),
            fenceRow(5, DUPLICATE_SHARED_CLAIM, { context: SOURCE_C, source: 'mcp:remember' }),
          ])}`,
          timeline: '',
          frontmatter: {},
        }, { sourceId: 'default' });
        await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });

        const [fPurged] = await factByClaim(engine, TARGET_B, DERIVED_CLAIM);
        const [fLowered] = await factByClaim(engine, TARGET_B, INPUT_LOWERED_CLAIM);
        const [fCross] = await factByClaim(engine, TARGET_B, CROSS_SOURCE_CLAIM);
        const dupRows = await factByClaim(engine, TARGET_B, DUPLICATE_SHARED_CLAIM);
        expect(dupRows).toHaveLength(2);
        const [fDupPurged] = dupRows;

        // Mark fPurged as expired + purge-hidden, fLowered as trust-tier input_lowered (NOT purge-hidden),
        // fCross as cross-source purge-hidden (expired_at stays NULL!), and fDupPurged as expired + detached + purge-hidden.
        await engine.executeRaw("UPDATE facts SET expired_at = now() WHERE id = $1", [fPurged!.id]);
        await engine.executeRaw(
          "INSERT INTO needs_rederive(derived_table, derived_id, source_id, reason) VALUES ('facts', $1, 'default', 'page purge')",
          [String(fPurged!.id)],
        );
        await engine.executeRaw(
          "INSERT INTO needs_rederive(derived_table, derived_id, source_id, reason) VALUES ('facts', $1, 'default', 'input_lowered')",
          [String(fLowered!.id)],
        );
        await engine.executeRaw(
          "INSERT INTO needs_rederive(derived_table, derived_id, source_id, reason) VALUES ('facts', $1, 'default', 'page purge')",
          [String(fCross!.id)],
        );
        await engine.executeRaw("UPDATE facts SET expired_at = now(), row_num = NULL WHERE id = $1", [fDupPurged!.id]);
        await engine.executeRaw(
          "INSERT INTO needs_rederive(derived_table, derived_id, source_id, reason) VALUES ('facts', $1, 'default', 'page purge')",
          [String(fDupPurged!.id)],
        );

        // Rewrite page B fence:
        // - Row 11: stale DERIVED_CLAIM renumbered AND widened to world + edited context -> MUST NOT resurrect!
        // - Row 2: INPUT_LOWERED_CLAIM updated confidence 0.7 -> 0.92 -> MUST update normally (not blocked by input_lowered)!
        // - Row 13: CROSS_SOURCE_CLAIM renumbered from 3 -> 13 -> MUST NOT resurrect a clean unmarked row!
        // - Row 15: independent DUPLICATE_SHARED_CLAIM renumbered from 5 -> 15 -> MUST stay live (fDupC was live)!
        await engine.putPage(TARGET_B, {
          type: 'company',
          title: 'Acme Example',
          compiled_truth: `# Acme Example\n\nOverview.\n\n## Facts\n\n${renderFactsTable([
            fenceRow(11, DERIVED_CLAIM, { context: 'edited stale copy', visibility: 'world' }),
            fenceRow(2, INPUT_LOWERED_CLAIM, { context: SOURCE_C, confidence: 0.92 }),
            fenceRow(13, CROSS_SOURCE_CLAIM, { context: 'renumbered cross-source stale copy' }),
            fenceRow(15, DUPLICATE_SHARED_CLAIM, { context: SOURCE_C, source: 'mcp:remember' }),
          ])}`,
          timeline: '',
          frontmatter: {},
        }, { sourceId: 'default' });

        await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });

        // Live non-needs_rederive claims: INPUT_LOWERED_CLAIM (updated to 0.92) + DUPLICATE_SHARED_CLAIM (preserved on renumber).
        // DERIVED_CLAIM and CROSS_SOURCE_CLAIM never resurrected into clean active rows.
        const liveClean = await engine.executeRaw<{ fact: string; confidence: number }>(
          `SELECT f.fact, f.confidence
             FROM facts f
            WHERE f.source_id = 'default'
              AND f.source_markdown_slug = $1
              AND f.expired_at IS NULL
              AND NOT EXISTS (SELECT 1 FROM needs_rederive nr WHERE nr.derived_table = 'facts' AND nr.derived_id = f.id::text AND nr.reason <> 'input_lowered')
            ORDER BY f.row_num NULLS LAST, f.id`,
          [TARGET_B],
        );
        expect(liveClean.map(r => r.fact)).toEqual([INPUT_LOWERED_CLAIM, DUPLICATE_SHARED_CLAIM]);
        expect(Number(liveClean[0]!.confidence)).toBeCloseTo(0.92, 2);

        const derivedAfter = await factByClaim(engine, TARGET_B, DERIVED_CLAIM);
        expect(derivedAfter).toHaveLength(1);
        expect(derivedAfter[0]!.expired_at).not.toBeNull();

        const crossAfter = await factByClaim(engine, TARGET_B, CROSS_SOURCE_CLAIM);
        expect(crossAfter).toHaveLength(1);
        expect(crossAfter[0]!.needs_rederive).toBe(true);
      } finally {
        await close();
      }
    }, 180_000);

    test('managed retention purge with belief ledger enabled strips page B fence without tripping preimage invariant', () => beliefBrain(async b => {
      await b.put(SOURCE_A, beliefPage({ prose: 'Managed retention meeting with belief ledger.' }));
      await b.put(TARGET_B, beliefPage({ facts: [DERIVED_CLAIM, DIRECT_CLAIM], prose: 'Overview.' }));
      const srcId = await pageId(b.engine, SOURCE_A, b.sourceId);
      const [fDerived] = await factByClaim(b.engine, TARGET_B, DERIVED_CLAIM, b.sourceId);
      await linkFactToPages(b.engine, Number(fDerived!.id), [srcId], b.sourceId);

      const snapA = await b.engine.readPageSnapshot(SOURCE_A, { sourceId: b.sourceId });
      await submitPageMutation(b.ctx, {
        operation: 'delete_page',
        params: { slug: SOURCE_A, source_id: b.sourceId, request_id: randomUUID(), expected_revision: snapA!.revision },
      });
      await b.engine.transaction(tx => withCoordinatedWrite(
        tx,
        [b.sourceId],
        () => tx.executeRaw("UPDATE pages SET deleted_at = deleted_at - interval '2 hours' WHERE source_id = $1 AND slug = $2", [b.sourceId, SOURCE_A]),
        TEST_WRITE_ATTRIBUTION,
      ));

      const purged = await purgeDeletedPagesCoordinated(b.engine, 0);
      expect(purged.slugs).toContain(SOURCE_A);
      expect(purged.failed).toBe(0);

      const snapB = await b.engine.readPageSnapshot(TARGET_B, { sourceId: b.sourceId });
      expect(snapB!.page.compiled_truth).not.toContain(DERIVED_CLAIM);
      expect(snapB!.page.compiled_truth).toContain(DIRECT_CLAIM);

      await runExtractFacts(b.engine, { sourceId: b.sourceId, slugs: [TARGET_B], deferEmbedding: true });
      expect(await liveClaimsOn(b.engine, TARGET_B, b.sourceId)).toEqual([DIRECT_CLAIM]);
    }, { managed: true, ...dbOpts }), 180_000);

    if (backend === 'postgres') {
      test('restricted NOBYPASSRLS role without needs_rederive SELECT policy fails closed in REDERIVE_READABLE_SQL and works once policy is granted', async () => {
        const { engine, close } = await isolatedSharedSkillsEngine(process.env.DATABASE_URL);
        const role = `gb_12022_rls_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
        try {
          await engine.executeRaw(`CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOBYPASSRLS`);
          await engine.executeRaw(`GRANT USAGE ON SCHEMA public TO ${role}`);
          await engine.executeRaw(`GRANT SELECT ON facts, needs_rederive TO ${role}`);
          await engine.executeRaw('ALTER TABLE needs_rederive ENABLE ROW LEVEL SECURITY');

          // Without a permissive SELECT policy on needs_rederive, REDERIVE_READABLE_SQL fails closed (false).
          const [withoutPolicy] = await engine.transaction(async tx => {
            await tx.executeRaw(`SET LOCAL ROLE ${role}`);
            return tx.executeRaw<{ readable: boolean }>(`SELECT ${REDERIVE_READABLE_SQL} AS readable`);
          });
          expect(withoutPolicy!.readable).toBe(false);

          // With a permissive SELECT policy on needs_rederive, REDERIVE_READABLE_SQL succeeds (true).
          await engine.executeRaw(`CREATE POLICY ${role}_select ON needs_rederive FOR SELECT TO ${role} USING (true)`);
          const [withPolicy] = await engine.transaction(async tx => {
            await tx.executeRaw(`SET LOCAL ROLE ${role}`);
            return tx.executeRaw<{ readable: boolean }>(`SELECT ${REDERIVE_READABLE_SQL} AS readable`);
          });
          expect(withPolicy!.readable).toBe(true);
        } finally {
          await engine.executeRaw(`DROP POLICY IF EXISTS ${role}_select ON needs_rederive`).catch(() => undefined);
          await engine.executeRaw(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${role}`).catch(() => undefined);
          await engine.executeRaw(`REVOKE USAGE ON SCHEMA public FROM ${role}`).catch(() => undefined);
          await engine.executeRaw(`DROP ROLE IF EXISTS ${role}`).catch(() => undefined);
          await close();
        }
      }, 120_000);
    }
  });
}

describe('#12022 restore replay of page purge scrubs derived target page B (pglite)', () => {
  test('restoring a pre-purge backup replays page purge onto page B fence and blocks extract_facts resurrection', async () => {
    const restoreSource = 'purge-restore-12022';
    await withFileBeliefBrain(restoreSource, async fb => {
      await fb.open(async b => {
        await b.put(SOURCE_A, beliefPage({ prose: 'Confidential Q4 meeting notes.' }));
        await b.put(TARGET_B, beliefPage({ facts: [DERIVED_CLAIM, DIRECT_CLAIM], prose: 'Acme overview.' }));
        const srcId = await pageId(b.engine, SOURCE_A, b.sourceId);
        const [fDerived] = await factByClaim(b.engine, TARGET_B, DERIVED_CLAIM, b.sourceId);
        await linkFactToPages(b.engine, Number(fDerived!.id), [srcId], b.sourceId);
      });

      const archive = join(fb.home, 'pre-purge.gbrain-backup');
      await createPgliteBackup({ root: fb.home, output: archive });

      await fb.open(async b => {
        const snapA = await b.engine.readPageSnapshot(SOURCE_A, { sourceId: b.sourceId });
        await submitPageMutation(b.ctx, {
          operation: 'delete_page',
          params: { slug: SOURCE_A, source_id: b.sourceId, purge: true, request_id: randomUUID(), expected_revision: snapA!.revision },
        });
      });

      const into = join(fb.home, 'restored');
      const restored = await restorePgliteBackup({ archive, into });
      expect(restored.purge_replay.state).toBe('complete');

      const { PGLiteEngine } = await import('../src/core/pglite-engine.ts');
      const engine = new PGLiteEngine();
      await engine.connect({ database_path: join(into, '.gbrain', 'brain.pglite') });
      try {
        const pageB = await engine.readPageSnapshot(TARGET_B, { sourceId: restoreSource });
        expect(pageB!.page.compiled_truth).not.toContain(DERIVED_CLAIM);
        expect(pageB!.page.compiled_truth).toContain(DIRECT_CLAIM);
        await runExtractFacts(engine, { sourceId: restoreSource, slugs: [TARGET_B], deferEmbedding: true });
        expect(await liveClaimsOn(engine, TARGET_B, restoreSource)).toEqual([DIRECT_CLAIM]);
      } finally {
        await engine.disconnect();
      }
    });
  }, 300_000);
});
