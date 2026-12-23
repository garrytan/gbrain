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
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operations } from '../src/core/operations.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import { REDERIVE_READABLE_SQL } from '../src/core/eligibility/sql.ts';
import { recordDerivationInputs } from '../src/core/facts/derivation-inputs.ts';
import { renderFactsTable, type ParsedFact } from '../src/core/facts-fence.ts';
import { requestPrincipalForContext, submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { admitWrite, compactReceipt, completeWrite } from '../src/core/persistence/journal.ts';
import { findOldestUnresolvedGitEffectPin, requeueEffect } from '../src/core/persistence/effect-journal.ts';
import { hasUnexportedDbMutation } from '../src/core/persistence/drift-classify.ts';
import { retryParkedEffects } from '../src/core/persistence/effect-retry.ts';
import { resetWriteSwitches } from '../src/core/persistence/switches.ts';
import { submissionAuthority } from '../src/core/persistence/authority.ts';
import { finishPagePurge, unpurgePage } from '../src/core/persistence/page-purge.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { runPersistenceEffects } from '../src/core/persistence/effects.ts';
import { localHostId } from '../src/core/persistence/identity.ts';
import { withCoordinatedWrite, withTrustKeep } from '../src/core/persistence/context.ts';
import { declarePersistenceProtocol } from '../src/core/persistence/protocol.ts';
import { CONSUMER_CAPABILITIES } from '../src/core/persistence/consumer-heartbeat.ts';

import { submitPurgeFactMutation } from '../src/core/facts/purge.ts';
import { readDerivedPurgeClaims, scrubDerivedPageFacts, stampGitEffectHeadPin } from '../src/core/facts/derived-page-purge.ts';
import { purgeMirrorPath, readPurgeMirror, replayPurges } from '../src/core/belief/purge-mirror.ts';
import { writePageThrough } from '../src/core/write-through.ts';
import { derivationSweepCoversPage } from '../src/core/page-body/segment-derive.ts';
import { createPgliteBackup, restorePgliteBackup } from '../src/core/backup/snapshot.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { testBackends } from './helpers/test-backends.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';
import { beliefBrain, openFileBeliefBrain, withFileBeliefBrain, beliefPage } from './helpers/belief-ledger.ts';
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
  for (let i = 0; i < 30; i++) {
    await runPersistenceEffects(engine, { engine: engine.kind, embedding_disabled: true }, { hostId, limit: 20 });
    const open = await engine.executeRaw(
      "SELECT 1 FROM persistence_effects WHERE source_id = $1 AND state IN ('queued', 'running') AND kind IN ('withdrawal-mirror', 'git')",
      [sourceId],
    );
    if (!open.length) return;
    await new Promise(resolve => setTimeout(resolve, 100));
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

      // 7. unpurgePage clears BOTH fact_purges tombstones AND needs_rederive marks keyed by request_id, allowing recovery.
      const unpurged = await unpurgePage(ctx, { slug: SOURCE_A, source_id: 'default' });
      expect(Number(unpurged.fact_tombstones_cleared)).toBeGreaterThanOrEqual(1);
      expect(Number(unpurged.rederive_marks_cleared)).toBeGreaterThanOrEqual(1);
      const tombstonesAfter = await engine.executeRaw<{ subject: string }>(
        'SELECT subject FROM fact_purges WHERE source_id = $1 AND fact_hash = gbrain_fact_fingerprint($2)',
        ['default', DERIVED_CLAIM],
      );
      expect(tombstonesAfter).toHaveLength(0);
      await putManaged(ctx, TARGET_B, pageWithFacts('Acme Example', 'company', 'Synthetic company overview.', [
        fenceRow(1, DERIVED_CLAIM, { context: SOURCE_A }),
        fenceRow(2, UNRELATED_CLAIM, { context: SOURCE_C }),
        fenceRow(3, DIRECT_CLAIM, { context: 'owner note' }),
      ]));
      await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });
      expect(await liveClaimsOn(engine, TARGET_B)).toEqual([DERIVED_CLAIM, UNRELATED_CLAIM, DIRECT_CLAIM]);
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

        // Stale fence holds rows 1, 2, 4 AND adds a legitimate new row 5 alongside row 3.
        const TOMBSTONED_STALE = 'Acme secret tariff estimate is 19%';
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

        // Simulate legacy/stale state stamped at or after page.updated_at:
        // - f1 stays positioned at row_num=1, expired + needs_rederive (no fact_purges tombstone!)
        // - f2 is expired + detached (row_num=NULL) + needs_rederive (no fact_purges tombstone, not re-authored after purge!)
        // - row #4 is a tombstoned claim re-appearing in a stale fence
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

      // Drain mirror effect so canonical disk matches DB, then re-derive MULTI_INPUT_CLAIM from surviving input C -> MUST succeed!
      await drainEffects(engine, 'default');
      await putManaged(ctx, TARGET_B, pageWithFacts('Acme Example', 'company', 'Overview (re-derived from surviving kickoff).', [
        fenceRow(3, DUPLICATE_SHARED_CLAIM, { context: SOURCE_C, source: 'mcp:remember' }),
        fenceRow(4, UNRELATED_CLAIM, { context: SOURCE_C }),
        fenceRow(6, MULTI_INPUT_CLAIM, { context: SOURCE_C }),
      ]));
      await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });
      expect(await liveClaimsOn(engine, TARGET_B)).toEqual([DUPLICATE_SHARED_CLAIM, UNRELATED_CLAIM, MULTI_INPUT_CLAIM]);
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

      // #12022 review: Git commit history and v2 effect commit notes must NEVER leak the purged source page's slug.
      const gitLog = git(root, 'log', '-n', '5', '--format=%s%n%b');
      expect(gitLog).not.toContain(SOURCE_A);
      const effectSubjects = await engine.executeRaw<{ subject: string | null; line: string | null }>(
        "SELECT data->>'commit_subject' AS subject, data->>'commit_line' AS line FROM persistence_effects WHERE source_id = 'default' AND data->>'version' = '2'",
      );
      expect(effectSubjects.length).toBeGreaterThan(0);
      for (const e of effectSubjects) {
        expect(e.subject ?? '').not.toContain(SOURCE_A);
        expect(e.line ?? '').not.toContain(SOURCE_A);
      }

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
      const holdToken = randomUUID();
      await engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        await tx.executeRaw(
          `UPDATE persistence_requests
              SET state = 'recovering',
                  execution_token = $2::uuid,
                  claim_expires_at = now() + interval '10 minutes',
                  recovery = '{"phase":"test_hold"}'::jsonb
            WHERE id = $1::uuid`,
          [pending.id, holdToken],
        );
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
      await engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        await tx.executeRaw("UPDATE persistence_requests SET recovery = NULL WHERE id = $1::uuid", [pending.id]);
        await completeWrite(tx, { ...pending, execution_token: holdToken }, 'committed', { status: 'inserted' });
      });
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
        const WORLD_NARROWED_CLAIM = 'Acme Q4 partner discount ceiling is 14 percent';
        await engine.putPage(TARGET_B, {
          type: 'company',
          title: 'Acme Example',
          compiled_truth: `# Acme Example\n\nOverview.\n\n## Facts\n\n${renderFactsTable([
            fenceRow(1, DERIVED_CLAIM, { context: SOURCE_A, visibility: 'private' }),
            fenceRow(2, INPUT_LOWERED_CLAIM, { context: SOURCE_C, confidence: 0.7 }),
            fenceRow(3, CROSS_SOURCE_CLAIM, { context: 'federated-src/notes' }),
            fenceRow(4, DUPLICATE_SHARED_CLAIM, { context: SOURCE_A }),
            fenceRow(5, DUPLICATE_SHARED_CLAIM, { context: SOURCE_C, source: 'mcp:remember' }),
            fenceRow(6, WORLD_NARROWED_CLAIM, { context: SOURCE_A, visibility: 'world' }),
          ])}`,
          timeline: '',
          frontmatter: {},
        }, { sourceId: 'default' });
        await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });

        const [fPurged] = await factByClaim(engine, TARGET_B, DERIVED_CLAIM);
        const [fLowered] = await factByClaim(engine, TARGET_B, INPUT_LOWERED_CLAIM);
        const [fCross] = await factByClaim(engine, TARGET_B, CROSS_SOURCE_CLAIM);
        const [fWorldNarrow] = await factByClaim(engine, TARGET_B, WORLD_NARROWED_CLAIM);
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
        // Mark fWorldNarrow as expired + detached + needs_rederive + world fact_purges tombstone, then try narrowing world -> private!
        await engine.executeRaw("UPDATE facts SET expired_at = now(), row_num = NULL WHERE id = $1", [fWorldNarrow!.id]);
        await engine.executeRaw(
          "INSERT INTO needs_rederive(derived_table, derived_id, source_id, reason) VALUES ('facts', $1, 'default', 'page purge')",
          [String(fWorldNarrow!.id)],
        );
        await engine.executeRaw(
          "INSERT INTO fact_purges(source_id, visibility, subject, fact_hash, actor, reason) VALUES ('default', 'world', $1, gbrain_fact_fingerprint($2), 'local_cli:test', 'page purge')",
          [TARGET_B, WORLD_NARROWED_CLAIM],
        );

        // Rewrite page B fence:
        // - Row 11: stale DERIVED_CLAIM renumbered AND widened private->world + edited context -> MUST NOT resurrect!
        // - Row 16: stale WORLD_NARROWED_CLAIM renumbered AND narrowed world->private -> MUST NOT resurrect!
        // - Row 2: INPUT_LOWERED_CLAIM updated confidence 0.7 -> 0.92 -> MUST update normally (not blocked by input_lowered)!
        // - Row 13: CROSS_SOURCE_CLAIM renumbered from 3 -> 13 -> MUST NOT resurrect a clean unmarked row!
        // - Row 15: independent DUPLICATE_SHARED_CLAIM renumbered from 5 -> 15 -> MUST stay live (fDupC was live)!
        await engine.putPage(TARGET_B, {
          type: 'company',
          title: 'Acme Example',
          compiled_truth: `# Acme Example\n\nOverview.\n\n## Facts\n\n${renderFactsTable([
            fenceRow(11, DERIVED_CLAIM, { context: 'edited stale copy', visibility: 'world' }),
            fenceRow(16, WORLD_NARROWED_CLAIM, { context: 'narrowed stale copy', visibility: 'private' }),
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

    test('deleted_target skips a recreated file at page A path instead of committing it, and enforces derived_purge_git_1 capability', () => managedBrain(async ({ engine, ctx, root }) => {
      expect(CONSUMER_CAPABILITIES).toContain('derived_purge_git_1');
      await putManaged(ctx, SOURCE_A, pageWithFacts('Q4 Review', 'meeting', 'Confidential review.', []));
      await putManaged(ctx, TARGET_B, pageWithFacts('Acme Example', 'company', 'Overview.', [
        fenceRow(1, DERIVED_CLAIM, { context: SOURCE_A }),
        fenceRow(2, DIRECT_CLAIM, { context: 'owner note' }),
      ]));
      await settleManagedGitEffects(engine, 'default');

      const sourceAId = await pageId(engine, SOURCE_A);
      const [fDerived] = await factByClaim(engine, TARGET_B, DERIVED_CLAIM);
      await linkFactToPages(engine, Number(fDerived!.id), [sourceAId]);

      // Simulate a live pre-upgrade consumer without derived_purge_git_1 on the owner host -> purge refuses cleanly.
      const [wt] = await engine.executeRaw<{ owner_host_id: string }>('SELECT owner_host_id::text AS owner_host_id FROM persistence_worktrees LIMIT 1');
      const fakeNonce = randomUUID();
      await engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        await tx.executeRaw(
          `INSERT INTO persistence_consumers(host_id,kind,pid,nonce,mode,host_json_path,persistence_home,version,capabilities,started_at,renewed_at)
           VALUES($1::uuid,'serve',999999,$2,'full','/tmp/old.json','/tmp','0.60.0',ARRAY['refresh_barrier_1']::text[],now(),now())`,
          [wt!.owner_host_id, fakeNonce],
        );
      });
      const snapA = await engine.readPageSnapshot(SOURCE_A, { sourceId: 'default' });
      await expect(submitPageMutation(ctx, {
        operation: 'delete_page',
        params: { slug: SOURCE_A, source_id: 'default', purge: true, request_id: randomUUID(), expected_revision: snapA!.revision },
      })).rejects.toMatchObject({ code: 'writer_not_quiesced' });
      await engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        await tx.executeRaw('DELETE FROM persistence_consumers WHERE nonce = $1', [fakeNonce]);
      });

      // Now purge succeeds; before Git effects drain, recreate SOURCE_A.md on disk with uncoordinated new content.
      const res = await submitPageMutation(ctx, {
        operation: 'delete_page',
        params: { slug: SOURCE_A, source_id: 'default', purge: true, request_id: randomUUID(), expected_revision: snapA!.revision },
      });
      expect(res.status).toBe('purged');

      const recreatedPathA = join(root, `${SOURCE_A}.md`);
      const RECREATED_SECRET = 'UNCOMMITTED_RECREATED_CONTENT_12022';
      writeFileSync(recreatedPathA, `---\ntype: meeting\ntitle: Recreated\n---\n\n${RECREATED_SECRET}\n`);

      await settleManagedGitEffects(engine, 'default');

      // Recreated file at page A's path must NOT have been staged/committed to Git!
      const headDiff = git(root, 'show', 'HEAD');
      expect(headDiff).not.toContain(RECREATED_SECRET);
      // Page B's fence scrub WAS committed cleanly.
      const diskB = readFileSync(join(root, `${TARGET_B}.md`), 'utf8');
      expect(diskB).not.toContain(DERIVED_CLAIM);
      expect(diskB).toContain(DIRECT_CLAIM);
      // Recreated file remains untracked on disk (or untouched), never committed.
      expect(readFileSync(recreatedPathA, 'utf8')).toContain(RECREATED_SECRET);
    }, { ...dbOpts, setup: ({ root }) => { writeFileSync(join(root, '.gitignore'), '\n'); durableGitRepo(root, ['.gitignore']); } }), 180_000);

    test('multi-target derived purge sorts targets in strict JS codepoint order (hyphen before letter) without tripping withdrawal_provenance', () => managedBrain(async ({ engine, ctx, root }) => {
      const TARGET_UPPER = 'companies/a-b-example';
      const TARGET_LOWER = 'companies/aa-example';
      await putManaged(ctx, SOURCE_A, pageWithFacts('Q4 Review', 'meeting', 'Multi-target review.', []));
      await putManaged(ctx, TARGET_UPPER, pageWithFacts('Bravo Example', 'company', 'Bravo overview.', [
        fenceRow(1, DERIVED_CLAIM, { context: SOURCE_A }),
        fenceRow(2, DIRECT_CLAIM, { context: 'owner note' }),
      ]));
      await putManaged(ctx, TARGET_LOWER, pageWithFacts('Alpha Example', 'company', 'Alpha overview.', [
        fenceRow(1, DERIVED_CLAIM, { context: SOURCE_A }),
        fenceRow(2, UNRELATED_CLAIM, { context: 'owner note' }),
      ]));

      const sourceAId = await pageId(engine, SOURCE_A);
      const [fUpper] = await factByClaim(engine, TARGET_UPPER, DERIVED_CLAIM);
      const [fLower] = await factByClaim(engine, TARGET_LOWER, DERIVED_CLAIM);
      await linkFactToPages(engine, Number(fUpper!.id), [sourceAId]);
      await linkFactToPages(engine, Number(fLower!.id), [sourceAId]);

      const snapA = await engine.readPageSnapshot(SOURCE_A, { sourceId: 'default' });
      const res = await submitPageMutation(ctx, {
        operation: 'delete_page',
        params: { slug: SOURCE_A, source_id: 'default', purge: true, request_id: randomUUID(), expected_revision: snapA!.revision },
      });
      expect(res.status).toBe('purged');

      const [eff] = await engine.executeRaw<{ targets: Array<{ slug: string }> }>(
        "SELECT data->'targets' AS targets FROM persistence_effects WHERE source_id = 'default' AND kind = 'withdrawal-mirror' ORDER BY id DESC LIMIT 1",
      );
      expect(eff!.targets.map(t => t.slug)).toEqual([TARGET_UPPER, TARGET_LOWER]);

      await drainEffects(engine, 'default');
      expect(readFileSync(join(root, `${TARGET_UPPER}.md`), 'utf8')).not.toContain(DERIVED_CLAIM);
      expect(readFileSync(join(root, `${TARGET_LOWER}.md`), 'utf8')).not.toContain(DERIVED_CLAIM);
    }, dbOpts), 180_000);

    test('explicit delete --purge scrubs derived claim from soft-deleted target page B and its versions so restoring B keeps it absent', () => managedBrain(async ({ engine, ctx }) => {
      await putManaged(ctx, SOURCE_A, pageWithFacts('Q4 Review', 'meeting', 'Secret review.', []));
      await putManaged(ctx, TARGET_B, pageWithFacts('Acme Example', 'company', 'Overview.', [
        fenceRow(1, DERIVED_CLAIM, { context: SOURCE_A }),
        fenceRow(2, DIRECT_CLAIM, { context: 'owner note' }),
      ]));
      const sourceAId = await pageId(engine, SOURCE_A);
      const [fDerived] = await factByClaim(engine, TARGET_B, DERIVED_CLAIM);
      await linkFactToPages(engine, Number(fDerived!.id), [sourceAId]);

      // Soft-delete target page B BEFORE purging source page A.
      const snapB = await engine.readPageSnapshot(TARGET_B, { sourceId: 'default' });
      await submitPageMutation(ctx, {
        operation: 'delete_page',
        params: { slug: TARGET_B, source_id: 'default', request_id: randomUUID(), expected_revision: snapB!.revision },
      });

      const snapA = await engine.readPageSnapshot(SOURCE_A, { sourceId: 'default' });
      const res = await submitPageMutation(ctx, {
        operation: 'delete_page',
        params: { slug: SOURCE_A, source_id: 'default', purge: true, request_id: randomUUID(), expected_revision: snapA!.revision },
      });
      expect(res.status).toBe('purged');

      // Soft-deleted page B's body and page_versions must already be scrubbed!
      const deletedB = await engine.readPageSnapshot(TARGET_B, { sourceId: 'default', includeDeleted: true });
      expect(deletedB!.page.compiled_truth).not.toContain(DERIVED_CLAIM);
      expect(deletedB!.page.compiled_truth).toContain(DIRECT_CLAIM);
      const leakedVersions = await engine.executeRaw<{ id: number }>(
        'SELECT v.id FROM page_versions v JOIN pages p ON p.id = v.page_id WHERE p.source_id = $1 AND p.slug = $2 AND strpos(lower(v.compiled_truth), $3) > 0',
        ['default', TARGET_B, DERIVED_CLAIM.toLowerCase()],
      );
      expect(leakedVersions).toHaveLength(0);

      // Restore page B and run extract_facts: DERIVED_CLAIM stays absent, DIRECT_CLAIM survives.
      await submitPageMutation(ctx, {
        operation: 'restore_page',
        params: { slug: TARGET_B, source_id: 'default', request_id: randomUUID(), expected_revision: deletedB!.revision },
      });
      await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });
      expect(await liveClaimsOn(engine, TARGET_B)).toEqual([DIRECT_CLAIM]);
    }, dbOpts), 180_000);

    test('segmented target page B with 2 tombstoned derived claims drains derivation sweep post-commit and purgeStatus --continue accepts page purges', () => managedBrain(async ({ engine, ctx }) => {
      const DERIVED_CLAIM_2 = 'Acme Q4 hardware rebate is 85k USD';
      await engine.setConfig('pages.segmented_storage', 'on');
      await putManaged(ctx, SOURCE_A, pageWithFacts('Q4 Review', 'meeting', 'Multi-claim meeting.', []));
      const filler = 'Synthetic segmented company profile paragraph for Acme Example milestones.\n'.repeat(16_000);
      await putManaged(ctx, TARGET_B, pageWithFacts('Acme Example', 'company', filler, [
        fenceRow(1, DERIVED_CLAIM, { context: SOURCE_A }),
        fenceRow(2, DERIVED_CLAIM_2, { context: SOURCE_A }),
        fenceRow(3, DIRECT_CLAIM, { context: 'owner note' }),
      ]));

      const [segRow] = await engine.executeRaw<{ id: number; body_storage: string }>(
        "SELECT id, body_storage FROM pages WHERE source_id = 'default' AND slug = $1",
        [TARGET_B],
      );
      expect(segRow!.body_storage).toBe('segmented');

      const sourceAId = await pageId(engine, SOURCE_A);
      const [f1] = await factByClaim(engine, TARGET_B, DERIVED_CLAIM);
      const [f2] = await factByClaim(engine, TARGET_B, DERIVED_CLAIM_2);
      await linkFactToPages(engine, Number(f1!.id), [sourceAId]);
      await linkFactToPages(engine, Number(f2!.id), [sourceAId]);

      const snapA = await engine.readPageSnapshot(SOURCE_A, { sourceId: 'default' });
      const purgeReqId = randomUUID();
      const res = await submitPageMutation(ctx, {
        operation: 'delete_page',
        params: { slug: SOURCE_A, source_id: 'default', purge: true, request_id: purgeReqId, expected_revision: snapA!.revision },
      });
      expect(res.status).toBe('purged');

      // Derivation sweep drained post-commit so page B is NOT stuck in purge_sweep_pending!
      expect(await derivationSweepCoversPage(engine, Number(segRow!.id))).toBe(false);
      // purgeStatus --continue accepts the delete_page --purge request id cleanly.
      const status = await submitPurgeFactMutation(ctx, { status: true, continue: true, request_id: purgeReqId });
      expect(status.state).toBe('committed');
      expect(status.derivation_sweep).toBeUndefined();

      await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });
      expect(await liveClaimsOn(engine, TARGET_B)).toEqual([DIRECT_CLAIM]);
    }, dbOpts), 180_000);

    test('live explicit delete --purge with belief ledger redacts belief_events for prose-derived facts on page B', () => beliefBrain(async b => {
      await b.put(SOURCE_A, beliefPage({ prose: 'Confidential Q4 meeting prose with zero facts on page A.' }));
      await b.put(TARGET_B, beliefPage({ facts: [DIRECT_CLAIM], prose: 'Overview.' }));
      // Second put asserts DERIVED_CLAIM onto existing page B, emitting a fact.asserted belief_events row carrying the claim.
      await b.put(TARGET_B, beliefPage({ facts: [DERIVED_CLAIM, DIRECT_CLAIM], prose: 'Overview.' }));
      const srcId = await pageId(b.engine, SOURCE_A, b.sourceId);
      const [fDerived] = await factByClaim(b.engine, TARGET_B, DERIVED_CLAIM, b.sourceId);
      await linkFactToPages(b.engine, Number(fDerived!.id), [srcId], b.sourceId);

      // Confirm belief_events holds an unredacted fact event for DERIVED_CLAIM before purge.
      const beforeEvents = await b.engine.executeRaw<{ id: number; event_type: string; purged: boolean; value_hash: string | null }>(
        "SELECT id, event_type, purged, value_hash FROM belief_events WHERE source_id = $1 AND subject_kind = 'fact' AND claim_fp = gbrain_fact_fingerprint($2) ORDER BY id",
        [b.sourceId, DERIVED_CLAIM],
      );
      expect(beforeEvents.length).toBeGreaterThan(0);
      expect(beforeEvents.some(e => e.purged === false && e.value_hash !== null)).toBe(true);

      const snapA = await b.engine.readPageSnapshot(SOURCE_A, { sourceId: b.sourceId });
      const res = await submitPageMutation(b.ctx, {
        operation: 'delete_page',
        params: { slug: SOURCE_A, source_id: b.sourceId, purge: true, request_id: randomUUID(), expected_revision: snapA!.revision },
      });
      expect(res.status).toBe('purged');

      // Every belief_events entry for DERIVED_CLAIM is redacted (purged=true, value=null, value_hash=null),
      // ZERO fact.retracted events were emitted for it, and fact.purged was appended!
      const afterEvents = await b.engine.executeRaw<{ id: number; event_type: string; purged: boolean; value: unknown; value_hash: string | null }>(
        "SELECT id, event_type, purged, value, value_hash FROM belief_events WHERE source_id = $1 AND subject_kind = 'fact' AND claim_fp = gbrain_fact_fingerprint($2) ORDER BY id",
        [b.sourceId, DERIVED_CLAIM],
      );
      expect(afterEvents.length).toBeGreaterThan(0);
      expect(afterEvents.every(e => e.value === null && e.value_hash === null)).toBe(true);
      expect(afterEvents.filter(e => e.event_type !== 'derived.hidden').every(e => e.purged === true)).toBe(true);
      expect(afterEvents.some(e => e.event_type === 'fact.retracted')).toBe(false);
      expect(afterEvents.some(e => e.event_type === 'fact.purged' && e.purged === true)).toBe(true);
      const leakedText = await b.engine.executeRaw<{ id: number }>(
        "SELECT id FROM belief_events WHERE source_id = $1 AND strpos(lower(COALESCE(value::text, '')), $2) > 0",
        [b.sourceId, DERIVED_CLAIM.toLowerCase()],
      );
      expect(leakedText).toEqual([]);
    }, { managed: true, ...dbOpts }), 180_000);

    test('derived fact with timeline_entries input on purged page A receives a fact_purges tombstone and never resurrects', () => managedBrain(async ({ engine, ctx }) => {
      await putManaged(ctx, SOURCE_A, pageWithFacts('Q4 Review', 'meeting', 'Meeting timeline.', []));
      await putManaged(ctx, TARGET_B, pageWithFacts('Acme Example', 'company', 'Overview.', [
        fenceRow(1, DERIVED_CLAIM, { context: SOURCE_A }),
        fenceRow(2, DIRECT_CLAIM, { context: 'owner note' }),
      ]));
      const sourceAId = await pageId(engine, SOURCE_A);
      const [tl] = await engine.transaction(tx => withCoordinatedWrite(
        tx,
        ['default'],
        () => tx.executeRaw<{ id: number }>(
          "INSERT INTO timeline_entries(page_id, date, summary, source) VALUES ($1, '2026-09-01', 'Renewal cap agreed', 'meeting') RETURNING id",
          [sourceAId],
        ),
        TEST_WRITE_ATTRIBUTION,
      ));
      const [fDerived] = await factByClaim(engine, TARGET_B, DERIVED_CLAIM);
      await engine.transaction(tx => withCoordinatedWrite(
        tx,
        ['default'],
        () => recordDerivationInputs(
          tx,
          { table: 'facts', id: Number(fDerived!.id), sourceId: 'default' },
          [{ table: 'pages', id: sourceAId }, { table: 'timeline_entries', id: Number(tl!.id) }],
        ),
        TEST_WRITE_ATTRIBUTION,
      ));

      const snapA = await engine.readPageSnapshot(SOURCE_A, { sourceId: 'default' });
      const res = await submitPageMutation(ctx, {
        operation: 'delete_page',
        params: { slug: SOURCE_A, source_id: 'default', purge: true, request_id: randomUUID(), expected_revision: snapA!.revision },
      });
      expect(res.status).toBe('purged');

      const tombstones = await engine.executeRaw<{ subject: string }>(
        'SELECT subject FROM fact_purges WHERE source_id = $1 AND fact_hash = gbrain_fact_fingerprint($2)',
        ['default', DERIVED_CLAIM],
      );
      expect(tombstones.map(t => t.subject)).toContain(TARGET_B);
      await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });
      expect(await liveClaimsOn(engine, TARGET_B)).toEqual([DIRECT_CLAIM]);
    }, dbOpts), 180_000);

    test('classic repo-backed unmanaged retention purge mirrors scrubbed page B Markdown to disk', async () => {
      const { engine, close } = await isolatedSharedSkillsEngine(dbOpts.databaseUrl);
      const repoDir = mkdtempSync(join(tmpdir(), 'gbrain-12022-classic-'));
      try {
        mkdirSync(join(repoDir, 'companies'), { recursive: true });
        await engine.executeRaw("UPDATE sources SET local_path = $1 WHERE id = 'default'", [repoDir]);
        const bodyB = pageWithFacts('Acme Example', 'company', 'Overview.', [
          fenceRow(1, DERIVED_CLAIM, { context: SOURCE_A }),
          fenceRow(2, DIRECT_CLAIM, { context: 'owner note' }),
        ]);
        const fileB = join(repoDir, `${TARGET_B}.md`);
        writeFileSync(fileB, bodyB, 'utf-8');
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
          source_path: `${TARGET_B}.md`,
        }, { sourceId: 'default' });

        await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });
        const sourceAId = await pageId(engine, SOURCE_A);
        const [fDerived] = await factByClaim(engine, TARGET_B, DERIVED_CLAIM);
        await recordDerivationInputs(engine, { table: 'facts', id: Number(fDerived!.id), sourceId: 'default' }, [{ table: 'pages', id: sourceAId }]);

        await engine.softDeletePage(SOURCE_A, { sourceId: 'default' });
        const purged = await purgeDeletedPagesCoordinated(engine, 0);
        expect(purged.slugs).toContain(SOURCE_A);

        // Classic repo disk file for page B was mirrored cleanly!
        const diskB = readFileSync(fileB, 'utf-8');
        expect(diskB).not.toContain(DERIVED_CLAIM);
        expect(diskB).toContain(DIRECT_CLAIM);
      } finally {
        await close();
        rmSync(repoDir, { recursive: true, force: true });
      }
    }, 180_000);


    const tombstonesFor = async (engine: BrainEngine, claim: string) =>
      engine.executeRaw<{ subject: string }>(
        'SELECT subject FROM fact_purges WHERE source_id = $1 AND fact_hash = gbrain_fact_fingerprint($2) ORDER BY subject',
        ['default', claim],
      );

    const purgeManaged = async (ctx: Parameters<typeof submitPageMutation>[0], engine: BrainEngine, slug: string, requestId = randomUUID()) => {
      const snap = await engine.readPageSnapshot(slug, { sourceId: 'default' });
      for (let attempt = 0; attempt < 25; attempt++) {
        try {
          return await submitPageMutation(ctx, {
            operation: 'delete_page',
            params: { slug, source_id: 'default', purge: true, request_id: requestId, expected_revision: snap!.revision },
          });
        } catch (err) {
          if ((err as { code?: string })?.code !== 'write_pending' || attempt === 24) throw err;
          await new Promise(resolve => setTimeout(resolve, 250));
        }
      }
      throw new Error('purgeManaged exhausted write_pending retries');
    };

    const softDeleteManaged = async (ctx: Parameters<typeof submitPageMutation>[0], engine: BrainEngine, slug: string, requestId = randomUUID()) => {
      const snap = await engine.readPageSnapshot(slug, { sourceId: 'default' });
      return submitPageMutation(ctx, {
        operation: 'delete_page',
        params: { slug, source_id: 'default', request_id: requestId, expected_revision: snap!.revision },
      });
    };

    test('Pass 2: unfenced colliding and surviving-input facts are never falsely tombstoned (SQL 3VL), and 2nd purged input preserves :scrubbed', () => managedBrain(async ({ engine, ctx }) => {
      const UNFENCED_COLLIDING = 'Acme keeps an unfenced partner roster in Austin';
      const UNFENCED_MULTI = 'Acme multi-input claim backed by unfenced fact';
      const THREE_INPUT_CLAIM = 'Acme 3-input roadmap spans Q1 to Q3';
      const SOURCE_A2 = 'meetings/q4-followup-example';

      await putManaged(ctx, SOURCE_A, pageWithFacts('Q4 Review', 'meeting', 'First meeting.', []));
      await putManaged(ctx, SOURCE_A2, pageWithFacts('Q4 Followup', 'meeting', 'Second meeting.', []));
      await putManaged(ctx, SOURCE_C, pageWithFacts('Kickoff', 'meeting', 'Surviving meeting.', []));
      await putManaged(ctx, TARGET_B, pageWithFacts('Acme Example', 'company', 'Overview.', [
        fenceRow(1, UNFENCED_COLLIDING, { context: SOURCE_A }),
        fenceRow(2, UNFENCED_MULTI, { context: SOURCE_A }),
        fenceRow(3, THREE_INPUT_CLAIM, { context: SOURCE_A }),
        fenceRow(4, DIRECT_CLAIM, { context: 'owner note' }),
      ]));
      await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });

      const { unfencedColl, unfencedInput } = await engine.transaction(async tx =>
        withCoordinatedWrite(tx, ['default'], async () => {
          const [u1] = await tx.executeRaw<{ id: number }>(
            `INSERT INTO facts (source_id, entity_slug, source_markdown_slug, fact, kind, visibility, confidence, notability, source)
             VALUES ('default', $1, NULL, $2, 'fact', 'world', 0.95, 'high', 'mcp:remember') RETURNING id`,
            [TARGET_B, UNFENCED_COLLIDING],
          );
          const [u2] = await tx.executeRaw<{ id: number }>(
            `INSERT INTO facts (source_id, entity_slug, source_markdown_slug, fact, kind, visibility, confidence, notability, source)
             VALUES ('default', $1, NULL, 'Unfenced supporting source note', 'fact', 'world', 0.95, 'high', 'mcp:remember') RETURNING id`,
            [TARGET_B],
          );
          return { unfencedColl: u1, unfencedInput: u2 };
        }, TEST_WRITE_ATTRIBUTION),
      );
      expect(unfencedColl).toBeTruthy();

      const idA = await pageId(engine, SOURCE_A);
      const idA2 = await pageId(engine, SOURCE_A2);
      const idC = await pageId(engine, SOURCE_C);
      const [fColl] = await factByClaim(engine, TARGET_B, UNFENCED_COLLIDING);
      const [fMulti] = await factByClaim(engine, TARGET_B, UNFENCED_MULTI);
      const [fThree] = await factByClaim(engine, TARGET_B, THREE_INPUT_CLAIM);

      await linkFactToPages(engine, Number(fColl!.id), [idA]);
      await recordDerivationInputs(engine, { table: 'facts', id: Number(fMulti!.id), sourceId: 'default' }, [
        { table: 'pages', id: idA },
        { table: 'facts', id: Number(unfencedInput!.id) },
      ]);
      await linkFactToPages(engine, Number(fThree!.id), [idA, idA2, idC]);

      await purgeManaged(ctx, engine, SOURCE_A);
      await drainEffects(engine);
      expect(await tombstonesFor(engine, UNFENCED_COLLIDING)).toHaveLength(0);
      expect(await tombstonesFor(engine, UNFENCED_MULTI)).toHaveLength(0);
      expect(await tombstonesFor(engine, THREE_INPUT_CLAIM)).toHaveLength(0);

      await purgeManaged(ctx, engine, SOURCE_A2);
      await drainEffects(engine);
      expect(await tombstonesFor(engine, THREE_INPUT_CLAIM)).toHaveLength(0);

      await putManaged(ctx, TARGET_B, pageWithFacts('Acme Example', 'company', 'Re-derived from C.', [
        fenceRow(1, THREE_INPUT_CLAIM, { context: SOURCE_C }),
        fenceRow(2, DIRECT_CLAIM, { context: 'owner note' }),
      ]));
      await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });
      expect(await liveClaimsOn(engine, TARGET_B)).toContain(THREE_INPUT_CLAIM);
    }, dbOpts), 180_000);

    test('Pass 2: purgeStatus --continue works after receipt compaction/intent redaction and rejects soft delete_page', () => managedBrain(async ({ engine, ctx }) => {
      await engine.setConfig('pages.segmented_storage', 'on');
      await putManaged(ctx, SOURCE_A, pageWithFacts('Q4 Review', 'meeting', 'Compact test.', []));
      const bigFiller = 'Quarterly compliance narrative. '.repeat(40_000);
      await putManaged(ctx, TARGET_B, pageWithFacts('Acme Example', 'company', bigFiller, [
        fenceRow(1, DERIVED_CLAIM, { context: SOURCE_A }),
        fenceRow(2, DIRECT_CLAIM, { context: 'owner note' }),
      ]));
      await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });
      const [fDerived] = await factByClaim(engine, TARGET_B, DERIVED_CLAIM);
      await linkFactToPages(engine, Number(fDerived!.id), [await pageId(engine, SOURCE_A)]);

      const softReqId = randomUUID();
      await putManaged(ctx, SOURCE_C, pageWithFacts('Soft Delete Target', 'meeting', 'Kept.', []));
      await softDeleteManaged(ctx, engine, SOURCE_C, softReqId);
      await expect(submitPurgeFactMutation(ctx, { status: true, request_id: softReqId })).rejects.toMatchObject({ code: 'not_found' });

      const reqId = randomUUID();
      await purgeManaged(ctx, engine, SOURCE_A, reqId);
      await drainEffects(engine);

      const [reqRow] = await engine.executeRaw<Record<string, unknown>>(
        'SELECT * FROM persistence_requests WHERE request_id = $1',
        [reqId],
      );
      expect(reqRow).toBeTruthy();
      const targetId = await pageId(engine, TARGET_B);
      await engine.executeRaw(
        `INSERT INTO page_segment_derivation_purges (request_id, source_id, needles, patterns, page_ids, stalled_at, stalled_reason)
         VALUES ($1::uuid, 'default', $2::text[], $2::text[], $3::int[], now(), 'statement_timeout')
         ON CONFLICT (request_id) DO UPDATE SET stalled_at = now(), stalled_reason = 'statement_timeout'`,
        [String(reqRow!.id), [DERIVED_CLAIM], [targetId]],
      );

      const compRes = await compactReceipt(engine, reqRow as never, { completedBefore: new Date(Date.now() + 60_000).toISOString() });
      expect('skipped' in compRes).toBe(true);

      await engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        await tx.executeRaw(
          'UPDATE persistence_requests SET intent = NULL, compacted = true WHERE id = $1::uuid',
          [String(reqRow!.id)],
        );
      });
      const resumed = await submitPurgeFactMutation(ctx, { status: true, continue: true, request_id: reqId });
      expect(resumed.state).toBe('committed');
      expect(await derivationSweepCoversPage(engine, targetId)).toBe(false);
    }, dbOpts), 180_000);

    test('Pass 2: unmanaged purgeExpired defers chained targets cleanly to a fixed point without aborting unrelated pages and reports counts', async () => {
      const { engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? process.env.DATABASE_URL : undefined);
      try {
        const P1 = 'meetings/chain-p1-example';
        const P2 = 'meetings/chain-p2-example';
        const P3 = 'meetings/unrelated-p3-example';
        await engine.putPage(P1, { type: 'meeting', title: 'P1', compiled_truth: '# P1\n\nFirst.', timeline: '', frontmatter: {} }, { sourceId: 'default' });
        await engine.putPage(P2, {
          type: 'meeting', title: 'P2',
          compiled_truth: `# P2\n\n## Facts\n\n${renderFactsTable([fenceRow(1, DERIVED_CLAIM, { context: P1 })])}`,
          timeline: '', frontmatter: {},
        }, { sourceId: 'default' });
        await engine.putPage(P3, { type: 'meeting', title: 'P3', compiled_truth: '# P3\n\nUnrelated.', timeline: '', frontmatter: {} }, { sourceId: 'default' });
        await runExtractFacts(engine, { sourceId: 'default', slugs: [P2], deferEmbedding: true });
        const [fOnP2] = await factByClaim(engine, P2, DERIVED_CLAIM);
        const p1Id = await pageId(engine, P1);
        const p2Id = await pageId(engine, P2);
        await linkFactToPages(engine, Number(fOnP2!.id), [p1Id]);

        const dummyFactRows = await engine.executeRaw<{ id: number }>(
          `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, confidence, notability, source)
           SELECT 'default', 'companies/cap-example', 'Dummy derived fact #' || g, 'fact', 'world', 0.9, 'medium', 'mcp:put_page'
             FROM generate_series(1, 1005) AS g RETURNING id`,
        );
        await engine.executeRaw(
          `INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id)
           SELECT 'facts', u.id::text, 'pages', $2, 'default' FROM unnest($1::bigint[]) AS u(id) ON CONFLICT DO NOTHING`,
          [dummyFactRows.map(r => Number(r.id)), String(p2Id)],
        );

        await engine.softDeletePage(P1, { sourceId: 'default' });
        await engine.softDeletePage(P2, { sourceId: 'default' });
        await engine.softDeletePage(P3, { sourceId: 'default' });
        await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '2 hours' WHERE slug = ANY($1::text[])", [[P1, P2, P3]]);

        const purged = await purgeDeletedPagesCoordinated(engine, 0, { allowBulkPurge: true });
        expect(purged.slugs).toContain(P3);
        expect(purged.slugs).not.toContain(P2);
        expect(purged.blocked.some(b => b.slug === P2 && b.code === 'withdrawal_capacity')).toBe(true);
        expect(purged.failed).toBeGreaterThanOrEqual(1);
      } finally {
        await close();
      }
    }, 180_000);

    test('Pass 2: strict canonical:git refuses pre-upgrade consumer BEFORE door commit and handles 32 derived targets within terminal_reservation', () => managedBrain(async ({ engine, ctx, root }) => {
      await engine.executeRaw("UPDATE sources SET config = jsonb_set(COALESCE(config, '{}'::jsonb), '{canonical}', '\"git\"'::jsonb) WHERE id = 'default'");

      await putManaged(ctx, SOURCE_A, pageWithFacts('Q4 Review', 'meeting', 'Strict source.', []));
      await putManaged(ctx, TARGET_B, pageWithFacts('Acme Example', 'company', 'Overview.', [
        fenceRow(1, DERIVED_CLAIM, { context: SOURCE_A }),
        fenceRow(2, DIRECT_CLAIM, { context: 'owner note' }),
      ]));
      await settleManagedGitEffects(engine, 'default');
      await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });
      const [fDerived] = await factByClaim(engine, TARGET_B, DERIVED_CLAIM);
      await linkFactToPages(engine, Number(fDerived!.id), [await pageId(engine, SOURCE_A)]);

      const [wt] = await engine.executeRaw<{ owner_host_id: string }>('SELECT owner_host_id FROM persistence_worktrees LIMIT 1');
      const fakeNonce = randomUUID();
      await engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        await tx.executeRaw(
          `INSERT INTO persistence_consumers(host_id,kind,pid,nonce,mode,host_json_path,persistence_home,version,capabilities,started_at,renewed_at)
           VALUES($1::uuid,'serve',999998,$2,'full','/tmp/old.json','/tmp','0.60.0',ARRAY['refresh_barrier_1']::text[],now(),now())`,
          [wt!.owner_host_id, fakeNonce],
        );
      });
      const headBefore = git(root, 'rev-parse', 'HEAD');
      await expect(purgeManaged(ctx, engine, SOURCE_A)).rejects.toMatchObject({ code: 'writer_not_quiesced' });
      expect(git(root, 'rev-parse', 'HEAD')).toBe(headBefore);
      expect(existsSync(join(root, `${SOURCE_A}.md`))).toBe(true);
      expect(await engine.getPage(SOURCE_A, { sourceId: 'default' })).toBeTruthy();

      await engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        await tx.executeRaw('DELETE FROM persistence_consumers WHERE nonce = $1', [fakeNonce]);
      });

      const srcAId = await pageId(engine, SOURCE_A);
      const extraSlugs: string[] = [];
      for (let i = 1; i <= 32; i++) {
        const slug = `companies/bulk-${String(i).padStart(2, '0')}-example`;
        extraSlugs.push(slug);
        await putManaged(ctx, slug, pageWithFacts(`Bulk ${i}`, 'company', 'Overview.', [
          fenceRow(1, `Bulk derived claim ${i} from Q4 review`, { context: SOURCE_A }),
          fenceRow(2, `Bulk static fact ${i}`, { context: 'owner note' }),
        ]));
      }
      await settleManagedGitEffects(engine, 'default');
      await runExtractFacts(engine, { sourceId: 'default', slugs: extraSlugs, deferEmbedding: true });
      for (let i = 1; i <= 32; i++) {
        const slug = extraSlugs[i - 1]!;
        const [f] = await factByClaim(engine, slug, `Bulk derived claim ${i} from Q4 review`);
        await linkFactToPages(engine, Number(f!.id), [srcAId]);
      }

      const purged = await purgeManaged(ctx, engine, SOURCE_A);
      expect(purged.status).toBe('purged');
      await settleManagedGitEffects(engine, 'default');
      const failedEffects = await engine.executeRaw("SELECT kind, state, error_code FROM persistence_effects WHERE state <> 'committed'");
      expect(failedEffects).toHaveLength(0);
      expect(readFileSync(join(root, `${extraSlugs[31]}.md`), 'utf-8')).not.toContain('Bulk derived claim 32');
    }, { ...dbOpts, setup: ({ root }) => { writeFileSync(join(root, '.gitignore'), '\n'); durableGitRepo(root, ['.gitignore']); } }), 180_000);

    test('Pass 2: mixed tombstoned+non-tombstoned inline page B and segmented multi-input page B mirror cleanly without file_database_drift', () => managedBrain(async ({ engine, ctx, root }) => {
      await engine.setConfig('pages.segmented_storage', 'on');

      const MIXED_B = 'companies/mixed-inline-example';
      const SEG_B = 'companies/seg-multi-example';
      await putManaged(ctx, SOURCE_A, pageWithFacts('Q4 Review', 'meeting', 'Source A.', []));
      await putManaged(ctx, SOURCE_C, pageWithFacts('Kickoff', 'meeting', 'Surviving C.', []));
      await putManaged(ctx, MIXED_B, pageWithFacts('Mixed Inline', 'company', 'Overview.', [
        fenceRow(1, DERIVED_CLAIM, { context: SOURCE_A }),
        fenceRow(2, MULTI_INPUT_CLAIM, { context: SOURCE_A }),
        fenceRow(3, DIRECT_CLAIM, { context: 'owner note' }),
      ]));
      const segFiller = 'Segmented multi-input narrative. '.repeat(75_000);
      await putManaged(ctx, SEG_B, pageWithFacts('Seg Multi', 'company', segFiller, [
        fenceRow(1, DERIVED_CLAIM, { context: SOURCE_A }),
        fenceRow(2, MULTI_INPUT_CLAIM, { context: SOURCE_A }),
        fenceRow(3, DIRECT_CLAIM, { context: 'owner note' }),
      ]));
      await settleManagedGitEffects(engine, 'default');

      await runExtractFacts(engine, { sourceId: 'default', slugs: [MIXED_B, SEG_B], deferEmbedding: true });
      const idA = await pageId(engine, SOURCE_A);
      const idC = await pageId(engine, SOURCE_C);
      const [fMixedTomb] = await factByClaim(engine, MIXED_B, DERIVED_CLAIM);
      const [fMixedMulti] = await factByClaim(engine, MIXED_B, MULTI_INPUT_CLAIM);
      const [fSegTomb] = await factByClaim(engine, SEG_B, DERIVED_CLAIM);
      const [fSegMulti] = await factByClaim(engine, SEG_B, MULTI_INPUT_CLAIM);
      await linkFactToPages(engine, Number(fMixedTomb!.id), [idA]);
      await linkFactToPages(engine, Number(fMixedMulti!.id), [idA, idC]);
      await linkFactToPages(engine, Number(fSegTomb!.id), [idA]);
      await linkFactToPages(engine, Number(fSegMulti!.id), [idA, idC]);

      await purgeManaged(ctx, engine, SOURCE_A);
      await settleManagedGitEffects(engine, 'default');

      const mixedDisk = readFileSync(join(root, `${MIXED_B}.md`), 'utf-8');
      expect(mixedDisk).not.toContain(DERIVED_CLAIM);
      expect(mixedDisk).not.toContain(MULTI_INPUT_CLAIM);
      expect(mixedDisk).toContain(DIRECT_CLAIM);

      const segDisk = readFileSync(join(root, `${SEG_B}.md`), 'utf-8');
      expect(segDisk).not.toContain(DERIVED_CLAIM);
      expect(segDisk).not.toContain(MULTI_INPUT_CLAIM);
      expect(segDisk).toContain(DIRECT_CLAIM);

      await putManaged(ctx, SEG_B, pageWithFacts('Seg Multi', 'company', `Updated.\n\n${segFiller}`, [
        fenceRow(1, DIRECT_CLAIM, { context: 'owner note' }),
      ]));
    }, { ...dbOpts, setup: ({ root }) => { writeFileSync(join(root, '.gitignore'), '\n'); durableGitRepo(root, ['.gitignore']); } }), 180_000);

    test('Pass 2: historical persistence_requests carrying prose-derived claims are swept so verifyPagePurge passes cleanly', () => managedBrain(async ({ engine, ctx }) => {
      const PROSE_DERIVED = 'Acme confidential merger price is 77M USD';
      await putManaged(ctx, SOURCE_A, pageWithFacts('Q4 Review', 'meeting', 'Prose notes without a facts table.', []));
      await putManaged(ctx, TARGET_B, pageWithFacts('Acme Example', 'company', 'Overview.', [
        fenceRow(1, PROSE_DERIVED, { context: SOURCE_A }),
        fenceRow(2, DIRECT_CLAIM, { context: 'owner note' }),
      ]));
      await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });
      const [fDerived] = await factByClaim(engine, TARGET_B, PROSE_DERIVED);
      await linkFactToPages(engine, Number(fDerived!.id), [await pageId(engine, SOURCE_A)]);

      const purged = await purgeManaged(ctx, engine, SOURCE_A);
      const finished = await finishPagePurge(ctx, purged);
      const stores = ((finished.receipt as { stores?: Array<{ store: string; status: string }> })?.stores) ?? [];
      const reqStore = stores.find(s => s.store === 'persistence_requests');
      expect(reqStore).toBeDefined();
      expect(reqStore!.status).not.toBe('incomplete');
      const leaked = await engine.executeRaw(
        `SELECT id FROM persistence_requests WHERE source_id = 'default' AND slug = $1 AND strpos(lower(COALESCE(intent::text, '') || COALESCE(outcome::text, '')), lower($2)) > 0`,
        [TARGET_B, PROSE_DERIVED],
      );
      expect(leaked).toHaveLength(0);
    }, dbOpts), 180_000);

    test('Pass 2: three_way_head_fence commits derived target page B and never blocks recreating page A with stale deleted_target pin', () => managedBrain(async ({ engine, ctx, root }) => {
      await engine.setConfig('persistence.three_way_head_fence', 'true');
      resetWriteSwitches();
      try {
        await putManaged(ctx, SOURCE_A, pageWithFacts('Q4 Review', 'meeting', 'Head fence test.', []));
        await putManaged(ctx, TARGET_B, pageWithFacts('Acme Example', 'company', 'Overview.', [
          fenceRow(1, DERIVED_CLAIM, { context: SOURCE_A }),
          fenceRow(2, DIRECT_CLAIM, { context: 'owner note' }),
        ]));
        await settleManagedGitEffects(engine, 'default');
        await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });
        const [fDerived] = await factByClaim(engine, TARGET_B, DERIVED_CLAIM);
        await linkFactToPages(engine, Number(fDerived!.id), [await pageId(engine, SOURCE_A)]);

        await purgeManaged(ctx, engine, SOURCE_A);
        await settleManagedGitEffects(engine, 'default');

        const headB = git(root, 'show', `HEAD:${TARGET_B}.md`);
        expect(headB).not.toContain(DERIVED_CLAIM);
        expect(headB).toContain(DIRECT_CLAIM);

        const [binding] = await engine.executeRaw<{ source_incarnation: string; worktree_id: string }>(
          `SELECT s.incarnation::text AS source_incarnation, b.worktree_id::text AS worktree_id
             FROM sources s JOIN persistence_source_bindings b ON b.source_id = s.id AND b.source_incarnation = s.incarnation
            WHERE s.id = 'default'`,
        );
        const [req] = await engine.executeRaw<{ id: string }>(
          `SELECT id::text AS id FROM persistence_requests WHERE slug = $1 AND operation = 'delete_page' ORDER BY sequence DESC LIMIT 1`,
          [SOURCE_A],
        );
        await engine.transaction(async tx => {
          await declarePersistenceProtocol(tx);
          await tx.executeRaw(
            `UPDATE persistence_effects SET state = 'queued', data = (data - 'settled') || '{"deleted_target_done":true}'::jsonb
              WHERE request_id = $1::uuid AND kind = 'git'`,
            [req!.id],
          );
        });
        const pinA = await findOldestUnresolvedGitEffectPin(
          engine, 'default', binding!.source_incarnation, binding!.worktree_id, `${SOURCE_A}.md`, SOURCE_A, null,
        );
        expect(pinA).toEqual({ status: 'none' });
      } finally {
        await engine.setConfig('persistence.three_way_head_fence', 'false');
        resetWriteSwitches();
      }
    }, { ...dbOpts, setup: ({ root }) => { writeFileSync(join(root, '.gitignore'), '\n'); durableGitRepo(root, ['.gitignore']); } }), 180_000);

    test('Review R1: GST-2511 held visibility widening (fence world, DB private) is scrubbed on page B and never resurrects', () => managedBrain(async ({ engine, ctx, root }) => {
      const WIDENED_CLAIM = 'Acme private term sheet floor is 710k USD';
      await putManaged(ctx, SOURCE_A, pageWithFacts('Q4 Review', 'meeting', 'Private deal terms.', []));
      await putManaged(ctx, TARGET_B, pageWithFacts('Acme Example', 'company', 'Overview.', [
        fenceRow(1, WIDENED_CLAIM, { visibility: 'world', context: SOURCE_A }),
        fenceRow(2, DIRECT_CLAIM, { visibility: 'world', context: 'owner note' }),
      ]));
      await drainEffects(engine);
      await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });
      const srcId = await pageId(engine, SOURCE_A);
      const [fWidened] = await factByClaim(engine, TARGET_B, WIDENED_CLAIM);
      // Simulate GST-2511 held visibility widening: DB fact stays private while fence on page B & disk say world.
      await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
        await tx.executeRaw(`UPDATE facts SET visibility = 'private' WHERE id = $1`, [Number(fWidened!.id)]);
      }, TEST_WRITE_ATTRIBUTION));
      await linkFactToPages(engine, Number(fWidened!.id), [srcId]);

      await purgeManaged(ctx, engine, SOURCE_A);
      await drainEffects(engine);

      const pageB = await engine.readPageSnapshot(TARGET_B, { sourceId: 'default' });
      expect(pageB!.page.compiled_truth).not.toContain(WIDENED_CLAIM);
      expect(pageB!.page.compiled_truth).toContain(DIRECT_CLAIM);
      expect(readFileSync(join(root, `${TARGET_B}.md`), 'utf8')).not.toContain(WIDENED_CLAIM);
      const remoteGet = await getPageOp.handler(remoteCtx(ctx), { slug: TARGET_B });
      expect(JSON.stringify(remoteGet)).not.toContain(WIDENED_CLAIM);

      await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });
      expect(await liveClaimsOn(engine, TARGET_B)).toEqual([DIRECT_CLAIM]);
    }, dbOpts), 120_000);

    test('Review R1: refused withdrawal_capacity purge writes zero uncommitted purge-mirror intents, and unheld keys refuse revision_conflict', () => managedBrain(async ({ engine, ctx }) => {

      const CAP_CLAIM = 'Acme capacity gate sentinel 522k';
      await putManaged(ctx, SOURCE_A, pageWithFacts('Q4 Review', 'meeting', 'Notes.', []));
      await putManaged(ctx, TARGET_B, pageWithFacts('Acme Example', 'company', 'Overview.', [
        fenceRow(1, CAP_CLAIM, { context: SOURCE_A }),
        fenceRow(2, DIRECT_CLAIM, { context: 'owner note' }),
      ]));
      await drainEffects(engine);
      await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });
      const srcId = await pageId(engine, SOURCE_A);
      const [fCap] = await factByClaim(engine, TARGET_B, CAP_CLAIM);
      await linkFactToPages(engine, Number(fCap!.id), [srcId]);

      // Unheld key check: scrubDerivedPageFacts with requireHeldPageKeys=true outside lockPageKeys refuses revision_conflict
      const unheldErr = await engine.transaction(async tx => {
        await scrubDerivedPageFacts(tx, {
          sourceId: 'default',
          excludeSlugs: new Set([SOURCE_A]),
          purgedInputs: [{ table: 'pages', id: srcId }],
          purgedPageIds: [srcId],
          derivedRows: [{ table: 'facts', id: String(fCap!.id), depth: 1 }],
          requestId: null,
          actor: 'test',
          reason: 'test',
          redactVersions: false,
          createVersion: false,
          checkPendingPublication: false,
          requireHeldPageKeys: true,
        });
      }).catch((e: unknown) => e);
      expect((unheldErr as { code?: string })?.code).toBe('revision_conflict');

      // >256 derived target pages must throw withdrawal_capacity BEFORE writing purge-mirror intent
      await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
        for (let i = 0; i < 257; i++) {
          const slug = `companies/cap-${String(i).padStart(3, '0')}-example`;
          const claim = `Acme cap overflow claim ${i} value 999`;
          await tx.putPage(slug, {
            type: 'company',
            title: slug,
            compiled_truth: pageWithFacts(slug, 'company', 'Body.', [fenceRow(1, claim, { context: SOURCE_A })]),
            timeline: '',
            frontmatter: {},
          }, { sourceId: 'default' });
          const [fRow] = await tx.executeRaw<{ id: number }>(
            `INSERT INTO facts(source_id, entity_slug, source_markdown_slug, row_num, fact, visibility, confidence, notability, source)
             VALUES ('default', $1, $1, 1, $2, 'world', 0.9, 'medium', 'manual') RETURNING id`,
            [slug, claim],
          );
          await recordDerivationInputs(tx, { table: 'facts', id: Number(fRow!.id), sourceId: 'default' }, [{ table: 'pages', id: srcId }]);
        }
      }, TEST_WRITE_ATTRIBUTION));

      const beforeLines = (readPurgeMirror(purgeMirrorPath()) ?? []).length;
      const refusedReqId = randomUUID();
      const snapA = await engine.readPageSnapshot(SOURCE_A, { sourceId: 'default' });
      const res = await submitPageMutation(ctx, {
        operation: 'delete_page',
        params: { slug: SOURCE_A, source_id: 'default', purge: true, request_id: refusedReqId, expected_revision: snapA!.revision },
      }).catch((e: unknown) => e);
      const code = (res as { code?: string; error?: string; write_error?: string })?.code ?? (res as { error?: string })?.error ?? (res as { write_error?: string })?.write_error;
      expect(code).toBe('withdrawal_capacity');
      const afterLines = readPurgeMirror(purgeMirrorPath()) ?? [];
      expect(afterLines.length).toBe(beforeLines);
      expect(afterLines.some(l => l.kind === 'intent' && l.request_id === refusedReqId)).toBe(false);
      expect(await engine.readPageSnapshot(SOURCE_A, { sourceId: 'default' })).not.toBeNull();
    }, dbOpts), 120_000);

    test('Review R1: unmanaged bulk purgeExpired co-purging P1 & P2 tombstones derived fact backed by unfenced extracted facts from both', async () => {
      const { engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? process.env.DATABASE_URL : undefined);
      try {
        const P1 = 'meetings/copurge-p1-example';
        const P2 = 'meetings/copurge-p2-example';
        const COPURGE_CLAIM = 'Acme joint copurge secret terms 808k';
        await engine.putPage(P1, { type: 'meeting', title: 'P1', compiled_truth: 'P1 notes.', timeline: '', frontmatter: {} }, { sourceId: 'default' });
        await engine.putPage(P2, { type: 'meeting', title: 'P2', compiled_truth: 'P2 notes.', timeline: '', frontmatter: {} }, { sourceId: 'default' });
        await engine.putPage(TARGET_B, {
          type: 'company',
          title: 'Acme',
          compiled_truth: pageWithFacts('Acme', 'company', 'Overview.', [
            fenceRow(1, COPURGE_CLAIM, { context: P1 }),
            fenceRow(2, DIRECT_CLAIM, { context: 'owner note' }),
          ]),
          timeline: '',
          frontmatter: {},
        }, { sourceId: 'default' });
        await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });
        const [fP1] = await engine.executeRaw<{ id: number }>(
          `INSERT INTO facts(source_id, entity_slug, source_markdown_slug, fact, context, visibility, confidence, notability, source)
           VALUES ('default', $1, NULL, 'Unfenced P1 input fact', $2, 'world', 0.9, 'medium', 'mcp:put_page') RETURNING id`,
          [TARGET_B, P1],
        );
        const [fP2] = await engine.executeRaw<{ id: number }>(
          `INSERT INTO facts(source_id, entity_slug, source_markdown_slug, fact, context, visibility, confidence, notability, source)
           VALUES ('default', $1, NULL, 'Unfenced P2 input fact', $2, 'world', 0.9, 'medium', 'mcp:put_page') RETURNING id`,
          [TARGET_B, P2],
        );
        const [fDerived] = await factByClaim(engine, TARGET_B, COPURGE_CLAIM);
        await recordDerivationInputs(engine, { table: 'facts', id: Number(fDerived!.id), sourceId: 'default' }, [
          { table: 'facts', id: Number(fP1!.id) },
          { table: 'facts', id: Number(fP2!.id) },
        ]);
        await engine.softDeletePage(P1, { sourceId: 'default' });
        await engine.softDeletePage(P2, { sourceId: 'default' });
        await engine.executeRaw(`UPDATE pages SET deleted_at = now() - interval '96 hours' WHERE source_id = 'default' AND slug = ANY($1::text[])`, [[P1, P2]]);

        const purged = await purgeDeletedPagesCoordinated(engine, 0);
        expect(purged.slugs).toContain(P1);
        expect(purged.slugs).toContain(P2);
        const tombstones = await engine.executeRaw<{ n: number }>(
          `SELECT count(*)::int AS n FROM fact_purges WHERE source_id = 'default' AND fact_hash = gbrain_fact_fingerprint($1)`,
          [COPURGE_CLAIM],
        );
        expect(Number(tombstones[0]!.n)).toBeGreaterThanOrEqual(1);
        await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });
        expect(await liveClaimsOn(engine, TARGET_B)).toEqual([DIRECT_CLAIM]);
      } finally {
        await close();
      }
    }, 120_000);

    test('Review R1: secondary stores (derived_generations, write_gate_holds, open_loops, take_proposals, core_edit_notices) and >32-fact journal sweep scrub derived claims', () => managedBrain(async ({ engine, ctx }) => {
      const SEC_CLAIM = 'Acme secondary store secret clause 611k';
      const directRows = Array.from({ length: 35 }, (_, i) => fenceRow(i + 1, `Source A direct fact item number ${i + 1} recorded`, { context: 'notes' }));
      await putManaged(ctx, SOURCE_A, pageWithFacts('Q4 Review', 'meeting', 'Dense direct facts.', directRows));
      await putManaged(ctx, TARGET_B, pageWithFacts('Acme Example', 'company', 'Overview.', [
        fenceRow(1, SEC_CLAIM, { context: SOURCE_A }),
        fenceRow(2, DIRECT_CLAIM, { context: 'owner note' }),
      ]));
      await drainEffects(engine);
      await runExtractFacts(engine, { sourceId: 'default', slugs: [SOURCE_A, TARGET_B], deferEmbedding: true });
      const srcId = await pageId(engine, SOURCE_A);
      const [fSec] = await factByClaim(engine, TARGET_B, SEC_CLAIM);
      await linkFactToPages(engine, Number(fSec!.id), [srcId]);

      const [genRow] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO derived_generations(source_id, kind, owner_key, state, operation_id, item_set_hash, completeness, proposal, held_context)
         VALUES ('default', 'facts', $1, 'live', 'test-op-12022', 'hash-12022', $2::text::jsonb, $3::text::jsonb, $4::text::jsonb) RETURNING id`,
        [`page:${TARGET_B}`, JSON.stringify({ fence: { body: SEC_CLAIM } }), JSON.stringify([{ fact: SEC_CLAIM }]), JSON.stringify({ claim: SEC_CLAIM })],
      );
      await engine.executeRaw(
        `INSERT INTO derived_generation_items(generation_id, item_key, identity_hash, action, preimage)
         VALUES ($1, $2, 'id-12022', 'published', $3::text::jsonb)`,
        [Number(genRow!.id), TARGET_B, JSON.stringify({ fact: SEC_CLAIM })],
      );
      await engine.executeRaw(
        `INSERT INTO write_gate_holds(kind, source_id, slug, fingerprint, detector_version, tier, payload)
         VALUES ('fact', 'default', $1, gbrain_fact_fingerprint($2), 1, 'untrusted', $3::text::jsonb)`,
        [TARGET_B, SEC_CLAIM, JSON.stringify({ fact: SEC_CLAIM })],
      );
      await engine.executeRaw(
        `INSERT INTO take_proposals(source_id, page_slug, content_hash, prompt_version, proposal_run_id, claim_text, kind, holder, weight, model_id, status)
         VALUES ('default', $1, 'hash-12022', 'v1', 'run-12022', $2, 'claim', 'owner', 0.8, 'test-model', 'pending')`,
        [TARGET_B, SEC_CLAIM],
      );
      await engine.executeRaw(
        `INSERT INTO open_loops(source_id, dedup_key, loop_type, detector, page_slug, fact_id, summary)
         VALUES ('default', 'dedup-12022', 'decision_pending', 'llm_extract', $1, $2, 'Follow up on clause')`,
        [TARGET_B, Number(fSec!.id)],
      );
      await engine.executeRaw(
        `INSERT INTO core_edit_notices(source_id, slug, base_text, actor)
         VALUES ('default', $1, $2, 'local_cli')`,
        [TARGET_B, `Edited section mentioning ${SEC_CLAIM}`],
      );

      const snapA = await engine.readPageSnapshot(SOURCE_A, { sourceId: 'default' });
      const purged = await submitPageMutation(ctx, {
        operation: 'delete_page',
        params: { slug: SOURCE_A, source_id: 'default', purge: true, request_id: randomUUID(), expected_revision: snapA!.revision },
      });
      const finished = await finishPagePurge(ctx, purged);
      expect(finished.status).toBe('purged');

      const [gAfter] = await engine.executeRaw<{ has_fence: boolean; proposal: unknown; held_context: unknown }>(
        `SELECT (completeness->'fence' IS NOT NULL) AS has_fence, proposal, held_context FROM derived_generations WHERE id = $1`,
        [Number(genRow!.id)],
      );
      expect(gAfter!.has_fence).toBe(false);
      expect(gAfter!.proposal).toBeNull();
      expect(gAfter!.held_context).toBeNull();
      const [giAfter] = await engine.executeRaw<{ preimage: unknown }>(
        `SELECT preimage FROM derived_generation_items WHERE generation_id = $1`,
        [Number(genRow!.id)],
      );
      expect(giAfter!.preimage).toBeNull();
      const [holdN] = await engine.executeRaw<{ n: number }>(
        `SELECT count(*)::int AS n FROM write_gate_holds WHERE source_id = 'default' AND payload::text LIKE $1`,
        [`%${SEC_CLAIM}%`],
      );
      expect(Number(holdN!.n)).toBe(0);
      const [propN] = await engine.executeRaw<{ n: number }>(
        `SELECT count(*)::int AS n FROM take_proposals WHERE source_id = 'default' AND claim_text = $1`,
        [SEC_CLAIM],
      );
      expect(Number(propN!.n)).toBe(0);
      const [loopN] = await engine.executeRaw<{ n: number }>(
        `SELECT count(*)::int AS n FROM open_loops WHERE source_id = 'default' AND fact_id = $1`,
        [Number(fSec!.id)],
      );
      expect(Number(loopN!.n)).toBe(0);
      const [noticeAfter] = await engine.executeRaw<{ base_text: string | null }>(
        `SELECT base_text FROM core_edit_notices WHERE source_id = 'default' AND slug = $1`,
        [TARGET_B],
      );
      expect(noticeAfter!.base_text).toBeNull();
      const [reqResidual] = await engine.executeRaw<{ n: number }>(
        `SELECT count(*)::int AS n FROM persistence_requests WHERE source_id = 'default' AND intent::text LIKE $1`,
        [`%${SEC_CLAIM}%`],
      );
      expect(Number(reqResidual!.n)).toBe(0);
    }, dbOpts), 120_000);

    test('Review R1: managed delete --purge refuses with withdrawal_capacity when derived walk truncates past 1000 rows', () => managedBrain(async ({ engine, ctx }) => {
      await putManaged(ctx, SOURCE_A, pageWithFacts('Q4 Review', 'meeting', 'High fanout source.', []));
      await putManaged(ctx, TARGET_B, pageWithFacts('Acme Example', 'company', 'Overview.', [fenceRow(1, DIRECT_CLAIM, { context: 'owner note' })]));
      await drainEffects(engine);
      const srcId = await pageId(engine, SOURCE_A);
      await engine.executeRaw(
        `INSERT INTO derivation_inputs(source_id, derived_table, derived_id, input_table, input_id)
         SELECT 'default', 'facts', (100000 + g)::text, 'pages', $1::text
           FROM generate_series(1, 1005) AS g`,
        [srcId],
      );
      const snapA = await engine.readPageSnapshot(SOURCE_A, { sourceId: 'default' });
      const res = await submitPageMutation(ctx, {
        operation: 'delete_page',
        params: { slug: SOURCE_A, source_id: 'default', purge: true, request_id: randomUUID(), expected_revision: snapA!.revision },
      }).catch((e: unknown) => e);
      const code = (res as { code?: string; error?: string; write_error?: string })?.code ?? (res as { error?: string })?.error ?? (res as { write_error?: string })?.write_error;
      expect(code).toBe('withdrawal_capacity');
      expect(await engine.readPageSnapshot(SOURCE_A, { sourceId: 'default' })).not.toBeNull();
    }, dbOpts), 120_000);

    test('Review R1: terminal deleted_target failure (git_target_changed) parks only page A and still commits scrubbed target page B', () => managedBrain(async ({ engine, ctx, root }) => {
      await engine.setConfig('persistence.three_way_head_fence', 'true');
      resetWriteSwitches();
      try {
        await putManaged(ctx, SOURCE_A, pageWithFacts('Q4 Review', 'meeting', 'Source A notes.', []));
        await putManaged(ctx, TARGET_B, pageWithFacts('Acme Example', 'company', 'Overview.', [
          fenceRow(1, DERIVED_CLAIM, { context: SOURCE_A }),
          fenceRow(2, DIRECT_CLAIM, { context: 'owner note' }),
        ]));
        await settleManagedGitEffects(engine, 'default');
        await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });
        const srcId = await pageId(engine, SOURCE_A);
        const [fDerived] = await factByClaim(engine, TARGET_B, DERIVED_CLAIM);
        await linkFactToPages(engine, Number(fDerived!.id), [srcId]);

        const snapA = await engine.readPageSnapshot(SOURCE_A, { sourceId: 'default' });
        const purged = await submitPageMutation(ctx, {
          operation: 'delete_page',
          params: { slug: SOURCE_A, source_id: 'default', purge: true, request_id: randomUUID(), expected_revision: snapA!.revision },
        });
        const [req] = await engine.executeRaw<{ id: string }>(
          `SELECT id::text AS id FROM persistence_requests WHERE request_id = $1::uuid`,
          [String(purged.request_id)],
        );
        // Simulate an external commit modifying SOURCE_A.md in Git HEAD while the working tree still has SOURCE_A.md deleted,
        // so deleted_target's head_pin mismatches HEAD and publishGitEffect throws git_target_changed.
        writeFileSync(join(root, `${SOURCE_A}.md`), '# Conflicting external edit\n', 'utf8');
        git(root, 'add', `${SOURCE_A}.md`);
        git(root, 'commit', '-m', 'external conflicting commit on page A');
        rmSync(join(root, `${SOURCE_A}.md`), { force: true });
        await engine.transaction(async tx => {
          await declarePersistenceProtocol(tx);
          await tx.executeRaw(
            `UPDATE persistence_effects
                SET data = jsonb_set(
                  jsonb_set(data, '{deleted_target,head_pin}', '{"mode":"100644","head_blob_before":"1111111111111111111111111111111111111111"}'::jsonb, true),
                  '{deleted_target,push_only}', 'false'::jsonb, true
                )
              WHERE request_id = $1::uuid AND kind = 'git'`,
            [req!.id],
          );
        });
        await drainEffects(engine);
        const gitBodyB = git(root, 'show', `HEAD:${TARGET_B}.md`);
        expect(gitBodyB).not.toContain(DERIVED_CLAIM);
        expect(gitBodyB).toContain(DIRECT_CLAIM);
        const [gitEff] = await engine.executeRaw<{ state: string; data: { deleted_target_done?: boolean; parked?: Array<{ slug?: string; error_code?: string }> } }>(
          `SELECT state, data FROM persistence_effects WHERE request_id = $1::uuid AND kind = 'git'`,
          [req!.id],
        );
        expect(gitEff!.data.deleted_target_done).toBe(true);
        expect(gitEff!.data.parked?.some(p => p.slug === SOURCE_A && p.error_code === 'git_target_changed')).toBe(true);
      } finally {
        await engine.setConfig('persistence.three_way_head_fence', 'false');
        resetWriteSwitches();
      }
    }, { ...dbOpts, setup: ({ root }) => { writeFileSync(join(root, '.gitignore'), '\n'); durableGitRepo(root, ['.gitignore']); } }), 180_000);

    test('Review R1: unmanaged segmented disk-mirror via expectedFileHash scrubs matching file, skips mismatched CAS, and preserves drifted file', async () => {
      const { engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? process.env.DATABASE_URL : undefined);
      const repoDir = mkdtempSync(join(tmpdir(), 'gbrain-unmanaged-seg-12022-'));
      try {
        await engine.executeRaw(`UPDATE sources SET local_path = $1 WHERE id = 'default'`, [repoDir]);
        const SEG_TARGET = 'companies/unmanaged-seg-example';
        const SEG_CLAIM = 'Acme unmanaged segmented secret 777k';
        const filler = 'Segmented prose line for classic unmanaged mirroring coverage. '.repeat(22_000);
        const bodyB = pageWithFacts('Unmanaged Seg', 'company', filler, [
          fenceRow(1, SEG_CLAIM, { context: SOURCE_A }),
          fenceRow(2, DIRECT_CLAIM, { context: 'owner note' }),
        ]);
        await engine.putPage(SOURCE_A, { type: 'meeting', title: 'Q4', compiled_truth: 'Notes.', timeline: '', frontmatter: {} }, { sourceId: 'default' });
        await engine.putPage(SEG_TARGET, { type: 'company', title: 'Unmanaged Seg', compiled_truth: bodyB, timeline: '', frontmatter: {} }, { sourceId: 'default' });
        await runExtractFacts(engine, { sourceId: 'default', slugs: [SEG_TARGET], deferEmbedding: true });
        await writePageThrough(engine, SEG_TARGET, { sourceId: 'default' });
        const fileB = join(repoDir, `${SEG_TARGET}.md`);
        expect(readFileSync(fileB, 'utf8')).toContain(SEG_CLAIM);

        const casSkip = await writePageThrough(engine, SEG_TARGET, { sourceId: 'default', expectedFileHash: '0'.repeat(64) });
        expect(casSkip.written).toBe(false);
        expect(casSkip.skipped).toBe('file_changed');

        const srcId = await pageId(engine, SOURCE_A);
        const [fSeg] = await factByClaim(engine, SEG_TARGET, SEG_CLAIM);
        await linkFactToPages(engine, Number(fSeg!.id), [srcId]);
        await engine.softDeletePage(SOURCE_A, { sourceId: 'default' });
        await engine.executeRaw(`UPDATE pages SET deleted_at = now() - interval '96 hours' WHERE source_id = 'default' AND slug = $1`, [SOURCE_A]);

        await purgeDeletedPagesCoordinated(engine, 0);
        expect(readFileSync(fileB, 'utf8')).not.toContain(SEG_CLAIM);
        expect(readFileSync(fileB, 'utf8')).toContain(DIRECT_CLAIM);

        const SEG_CLAIM_2 = 'Acme unmanaged drifted secret 888k';
        const SOURCE_D = 'meetings/q4-drift-example';
        await engine.putPage(SOURCE_D, { type: 'meeting', title: 'Q4 Drift', compiled_truth: 'Notes 2.', timeline: '', frontmatter: {} }, { sourceId: 'default' });
        await engine.putPage(SEG_TARGET, {
          type: 'company',
          title: 'Unmanaged Seg',
          compiled_truth: pageWithFacts('Unmanaged Seg', 'company', filler, [
            fenceRow(1, SEG_CLAIM_2, { context: SOURCE_D }),
            fenceRow(2, DIRECT_CLAIM, { context: 'owner note' }),
          ]),
          timeline: '',
          frontmatter: {},
        }, { sourceId: 'default' });
        await runExtractFacts(engine, { sourceId: 'default', slugs: [SEG_TARGET], deferEmbedding: true });
        await writePageThrough(engine, SEG_TARGET, { sourceId: 'default' });
        writeFileSync(fileB, readFileSync(fileB, 'utf8') + '\nLocal unsynced human note.\n', 'utf8');
        const srcD = await pageId(engine, SOURCE_D);
        const [fSeg2] = await factByClaim(engine, SEG_TARGET, SEG_CLAIM_2);
        await linkFactToPages(engine, Number(fSeg2!.id), [srcD]);
        await engine.softDeletePage(SOURCE_D, { sourceId: 'default' });
        await engine.executeRaw(`UPDATE pages SET deleted_at = now() - interval '96 hours' WHERE source_id = 'default' AND slug = $1`, [SOURCE_D]);
        await purgeDeletedPagesCoordinated(engine, 0);
        expect(readFileSync(fileB, 'utf8')).toContain('Local unsynced human note.');
      } finally {
        await close();
        rmSync(repoDir, { recursive: true, force: true });
      }
    }, 120_000);

    test('Review R1: replayPurges rebuilds target page B search chunks and scrubs renamed restored source slug cleanly', async () => {
      const { engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? process.env.DATABASE_URL : undefined);
      try {
        const RENAMED_A = 'meetings/q4-renamed-example';
        await engine.putPage(RENAMED_A, { type: 'meeting', title: 'Q4 Renamed', compiled_truth: 'Confidential renamed source.', timeline: '', frontmatter: {} }, { sourceId: 'default' });
        await engine.putPage(TARGET_B, {
          type: 'company',
          title: 'Acme',
          compiled_truth: pageWithFacts('Acme', 'company', 'Overview.', [
            fenceRow(1, DERIVED_CLAIM, { context: RENAMED_A }),
            fenceRow(2, DIRECT_CLAIM, { context: 'owner note' }),
          ]),
          timeline: '',
          frontmatter: {},
        }, { sourceId: 'default' });
        await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });
        const srcSnap = await engine.readPageSnapshot(RENAMED_A, { sourceId: 'default' });
        const [fDerived] = await factByClaim(engine, TARGET_B, DERIVED_CLAIM);
        await linkFactToPages(engine, Number(fDerived!.id), [srcSnap!.page.id]);
        const [srcRow] = await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id = 'default'`);
        const reqUuid = randomUUID();
        const replay = await replayPurges(engine, {
          archivedAt: new Date(Date.now() - 60_000).toISOString(),
          apply: true,
          lines: [
            {
              kind: 'intent',
              request: reqUuid,
              request_id: reqUuid,
              source_id: 'default',
              source_incarnation: srcRow!.incarnation,
              scope: 'page',
              slug: SOURCE_A,
              recorded_at: new Date().toISOString(),
              purge_epoch: 1,
              content_hashes: [srcSnap!.page.content_hash!],
              facts: [],
              takes: [],
              lifetimes: [],
            },
            { kind: 'committed', request: reqUuid, recorded_at: new Date().toISOString() },
          ],
        });
        expect(replay.state).toBe('complete');
        expect(await engine.readPageSnapshot(RENAMED_A, { sourceId: 'default' })).toBeNull();
        const pageB = await engine.readPageSnapshot(TARGET_B, { sourceId: 'default' });
        expect(pageB!.page.compiled_truth).not.toContain(DERIVED_CLAIM);
        expect(pageB!.page.compiled_truth).toContain(DIRECT_CLAIM);
        const chunks = await engine.executeRaw<{ chunk_text: string }>(
          `SELECT chunk_text FROM content_chunks WHERE page_id = $1`,
          [pageB!.page.id],
        );
        expect(chunks.length).toBeGreaterThan(0);
        expect(chunks.map(c => c.chunk_text).join('\n')).toContain(DIRECT_CLAIM);
        expect(chunks.map(c => c.chunk_text).join('\n')).not.toContain(DERIVED_CLAIM);
      } finally {
        await close();
      }
    }, 120_000);

    test('Review R2: delete_page --purge and purge-deleted succeed on a page with >1000 historical timeline_entries and 0 derivation_inputs', () => managedBrain(async ({ engine, ctx }) => {
      await putManaged(ctx, SOURCE_A, pageWithFacts('Q4 Review', 'meeting', 'High-activity page with zero derivations.', []));
      await putManaged(ctx, TARGET_B, pageWithFacts('Acme Example', 'company', 'Overview.', [fenceRow(1, DIRECT_CLAIM, { context: 'owner note' })]));
      await drainEffects(engine);
      const srcId = await pageId(engine, SOURCE_A);
      await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
        await tx.executeRaw(
          `INSERT INTO timeline_entries(page_id, date, summary)
           SELECT $1, '2026-01-01'::date, 'Activity log entry ' || g
             FROM generate_series(1, 1005) AS g`,
          [srcId],
        );
      }, TEST_WRITE_ATTRIBUTION));
      const snapA = await engine.readPageSnapshot(SOURCE_A, { sourceId: 'default' });
      const res = await submitPageMutation(ctx, {
        operation: 'delete_page',
        params: { slug: SOURCE_A, source_id: 'default', purge: true, request_id: randomUUID(), expected_revision: snapA!.revision },
      });
      expect(res.state).toBe('committed');
      expect(await engine.readPageSnapshot(SOURCE_A, { sourceId: 'default' })).toBeNull();

      // Also verify unmanaged purgeDeletedPagesCoordinated succeeds on >1000 timeline_entries with 0 derivation_inputs
      const { engine: unEngine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? process.env.DATABASE_URL : undefined);
      try {
        await unEngine.putPage(SOURCE_C, { type: 'meeting', title: 'High Activity', compiled_truth: 'Body.', timeline: '', frontmatter: {} }, { sourceId: 'default' });
        const cId = await pageId(unEngine, SOURCE_C);
        await unEngine.executeRaw(
          `INSERT INTO timeline_entries(page_id, date, summary)
           SELECT $1, '2026-01-01'::date, 'Unmanaged log entry ' || g
             FROM generate_series(1, 1005) AS g`,
          [cId],
        );
        await unEngine.softDeletePage(SOURCE_C, { sourceId: 'default' });
        await unEngine.executeRaw(`UPDATE pages SET deleted_at = now() - interval '96 hours' WHERE source_id = 'default' AND slug = $1`, [SOURCE_C]);
        const purged = await purgeDeletedPagesCoordinated(unEngine, 0);
        expect(purged.slugs).toContain(SOURCE_C);
      } finally {
        await close();
      }
    }, dbOpts), 120_000);

    test('Review R2: retryParkedEffects retries parked deleted_target instead of marking git effect committed, and drift-classify sees it unexported', () => managedBrain(async ({ engine, ctx, root }) => {
      await engine.setConfig('persistence.three_way_head_fence', 'true');
      resetWriteSwitches();
      try {
        await putManaged(ctx, SOURCE_A, pageWithFacts('Q4 Review', 'meeting', 'Source A notes.', []));
        await putManaged(ctx, TARGET_B, pageWithFacts('Acme Example', 'company', 'Overview.', [
          fenceRow(1, DERIVED_CLAIM, { context: SOURCE_A }),
          fenceRow(2, DIRECT_CLAIM, { context: 'owner note' }),
        ]));
        await settleManagedGitEffects(engine, 'default');
        await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });
        const srcId = await pageId(engine, SOURCE_A);
        const [fDerived] = await factByClaim(engine, TARGET_B, DERIVED_CLAIM);
        await linkFactToPages(engine, Number(fDerived!.id), [srcId]);

        const snapA = await engine.readPageSnapshot(SOURCE_A, { sourceId: 'default' });
        const reqId = randomUUID();
        await submitPageMutation(ctx, {
          operation: 'delete_page',
          params: { slug: SOURCE_A, source_id: 'default', purge: true, request_id: reqId, expected_revision: snapA!.revision },
        });

        const [gitRowBefore] = await engine.executeRaw<{ id: number; data: Record<string, unknown>; worktree_id: string; source_incarnation: string }>(
          `SELECT id, data, worktree_id::text, source_incarnation::text FROM persistence_effects WHERE kind = 'git' AND data ? 'deleted_target' ORDER BY id DESC LIMIT 1`,
        );
        expect(gitRowBefore).toBeDefined();
        // Simulate external commit on SOURCE_A.md while working tree has SOURCE_A.md removed so head_pin mismatches.
        writeFileSync(join(root, `${SOURCE_A}.md`), '# Conflicting external edit\n', 'utf8');
        git(root, 'add', `${SOURCE_A}.md`);
        git(root, 'commit', '-m', 'external conflicting commit on page A');
        const headBlobNow = git(root, 'rev-parse', `HEAD:${SOURCE_A}.md`).trim();
        rmSync(join(root, `${SOURCE_A}.md`), { force: true });
        await engine.transaction(async tx => {
          await declarePersistenceProtocol(tx);
          await tx.executeRaw(
            `UPDATE persistence_effects
                SET data = jsonb_set(
                  jsonb_set(data, '{deleted_target,head_pin}', '{"mode":"100644","head_blob_before":"1111111111111111111111111111111111111111"}'::jsonb, true),
                  '{deleted_target,push_only}', 'false'::jsonb, true
                )
              WHERE id = $1`,
            [gitRowBefore!.id],
          );
        });

        await drainEffects(engine);
        const [parkedRow] = await engine.executeRaw<{ state: string; error_code: string | null; request_id: string; data: { parked?: Array<{ slug?: string }> } }>(
          `SELECT state, error_code, request_id::text, data FROM persistence_effects WHERE id = $1`,
          [gitRowBefore!.id],
        );
        expect(parkedRow!.state).toBe('failed');
        expect(parkedRow!.error_code).toBe('targets_parked');

        // While deleted_target is parked, drift-classify must treat SOURCE_A as having an unexported DB mutation.
        const unexportedWhileParked = await hasUnexportedDbMutation(engine, {
          sourceId: 'default',
          worktreeId: gitRowBefore!.worktree_id,
          sourceIncarnation: gitRowBefore!.source_incarnation,
          slug: SOURCE_A,
          pageId: srcId,
          sourcePath: `${SOURCE_A}.md`,
        });
        expect(unexportedWhileParked).toBe(true);

        // Update head_pin to current HEAD blob (operator resolved conflict), call retryParkedEffects, and drain!
        await engine.transaction(async tx => {
          await declarePersistenceProtocol(tx);
          await tx.executeRaw(
            `UPDATE persistence_effects
                SET data = jsonb_set(data, '{deleted_target,head_pin}', $2::text::jsonb, true)
              WHERE id = $1`,
            [gitRowBefore!.id, JSON.stringify({ mode: '100644', head_blob_before: headBlobNow })],
          );
        });
        await retryParkedEffects(engine, 'default', reqId, false);
        await drainEffects(engine);

        const [finalRow] = await engine.executeRaw<{ state: string; data: { deleted_target_done?: boolean; retry_slugs?: string[] } }>(
          `SELECT state, data FROM persistence_effects WHERE id = $1`,
          [gitRowBefore!.id],
        );
        expect(finalRow!.state).toBe('committed');
        // SOURCE_A.md MUST actually be deleted from Git HEAD!
        const inHead = git(root, 'ls-tree', '--name-only', 'HEAD', `${SOURCE_A}.md`).trim();
        expect(inHead).toBe('');
      } finally {
        await engine.setConfig('persistence.three_way_head_fence', 'false');
        resetWriteSwitches();
      }
    }, { ...dbOpts, setup: ({ root }) => { writeFileSync(join(root, '.gitignore'), '\n'); durableGitRepo(root, ['.gitignore']); } }), 180_000);

    test('Review R2: GST-2511 held visibility widening redacts page_versions and blocks stale world re-import', () => managedBrain(async ({ engine, ctx }) => {
      const WIDENED_CLAIM = 'Acme GST2511 version leak secret 883k';
      await putManaged(ctx, SOURCE_A, pageWithFacts('Q4 Review', 'meeting', 'Private source notes.', []));
      await putManaged(ctx, TARGET_B, pageWithFacts('Acme Example', 'company', 'Overview.', [
        fenceRow(1, WIDENED_CLAIM, { context: SOURCE_A, visibility: 'world' }),
        fenceRow(2, DIRECT_CLAIM, { context: 'owner note', visibility: 'world' }),
      ]));
      await drainEffects(engine);
      await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });
      const srcId = await pageId(engine, SOURCE_A);
      const [fWide] = await factByClaim(engine, TARGET_B, WIDENED_CLAIM);
      await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
        await tx.executeRaw(`UPDATE facts SET visibility = 'private' WHERE id = $1`, [Number(fWide!.id)]);
      }, TEST_WRITE_ATTRIBUTION));
      await linkFactToPages(engine, Number(fWide!.id), [srcId]);

      await purgeManaged(ctx, engine, SOURCE_A);

      // Zero retained page_versions rows may carry WIDENED_CLAIM!
      const leakedVersions = await engine.executeRaw<{ id: number }>(
        `SELECT v.id FROM page_versions v JOIN pages p ON p.id = v.page_id
          WHERE p.source_id = 'default' AND p.slug = $1
            AND strpos(lower(COALESCE(v.compiled_truth, '') || COALESCE(v.timeline, '')), lower($2)) > 0`,
        [TARGET_B, WIDENED_CLAIM],
      );
      expect(leakedVersions).toHaveLength(0);

      // Re-putting a stale world fence containing WIDENED_CLAIM must drop it!
      await putManaged(ctx, TARGET_B, pageWithFacts('Acme Example', 'company', 'Stale re-import.', [
        fenceRow(1, WIDENED_CLAIM, { context: SOURCE_A, visibility: 'world' }),
        fenceRow(2, DIRECT_CLAIM, { context: 'owner note', visibility: 'world' }),
      ]));
      const afterStale = await engine.readPageSnapshot(TARGET_B, { sourceId: 'default' });
      expect(afterStale!.page.compiled_truth).not.toContain(WIDENED_CLAIM);
      expect(afterStale!.page.compiled_truth).toContain(DIRECT_CLAIM);
    }, dbOpts), 120_000);

    test('Review R2: replayPurges reports partial when restored page exceeds 1000 referenced derivation inputs', async () => {
      const { engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? process.env.DATABASE_URL : undefined);
      try {
        await engine.putPage(SOURCE_A, { type: 'meeting', title: 'Q4', compiled_truth: 'Dense source.', timeline: '', frontmatter: {} }, { sourceId: 'default' });
        await engine.putPage(TARGET_B, {
          type: 'company',
          title: 'Acme',
          compiled_truth: pageWithFacts('Acme', 'company', 'Overview.', [
            fenceRow(1, DERIVED_CLAIM, { context: SOURCE_A }),
            fenceRow(2, DIRECT_CLAIM, { context: 'owner note' }),
          ]),
          timeline: '',
          frontmatter: {},
        }, { sourceId: 'default' });
        await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });
        const srcSnap = await engine.readPageSnapshot(SOURCE_A, { sourceId: 'default' });
        const [fDerived] = await factByClaim(engine, TARGET_B, DERIVED_CLAIM);
        const insertedTe = await engine.executeRaw<{ id: number }>(
          `INSERT INTO timeline_entries(page_id, date, summary)
           SELECT $1, '2026-01-01'::date, 'Referenced entry ' || g
             FROM generate_series(1, 1005) AS g
           RETURNING id`,
          [srcSnap!.page.id],
        );
        await engine.executeRaw(
          `INSERT INTO derivation_inputs(source_id, derived_table, derived_id, input_table, input_id)
           SELECT 'default', 'facts', $1, 'timeline_entries', unnest($2::text[])`,
          [String(fDerived!.id), insertedTe.map(r => String(r.id))],
        );
        const [srcRow] = await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id = 'default'`);
        const reqUuid = randomUUID();
        const replay = await replayPurges(engine, {
          archivedAt: new Date(Date.now() - 60_000).toISOString(),
          apply: true,
          lines: [
            {
              kind: 'intent',
              request: reqUuid,
              request_id: reqUuid,
              source_id: 'default',
              source_incarnation: srcRow!.incarnation,
              scope: 'page',
              slug: SOURCE_A,
              recorded_at: new Date().toISOString(),
              purge_epoch: 1,
              content_hashes: [srcSnap!.page.content_hash!],
              facts: [],
              takes: [],
              lifetimes: [],
            },
            { kind: 'committed', request: reqUuid, recorded_at: new Date().toISOString() },
          ],
        });
        expect(replay.state).toBe('partial');
      } finally {
        await close();
      }
    }, 120_000);

    test('Review R2: requeueing a claimed v2 git effect preserves concurrently stamped head_pins', () => managedBrain(async ({ engine, ctx }) => {
      await putManaged(ctx, SOURCE_A, pageWithFacts('Q4 Review', 'meeting', 'Source A notes.', []));
      await putManaged(ctx, TARGET_B, pageWithFacts('Acme Example', 'company', 'Overview.', [
        fenceRow(1, DERIVED_CLAIM, { context: SOURCE_A }),
        fenceRow(2, DIRECT_CLAIM, { context: 'owner note' }),
      ]));
      await settleManagedGitEffects(engine, 'default');
      await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });
      const srcId = await pageId(engine, SOURCE_A);
      const [fDerived] = await factByClaim(engine, TARGET_B, DERIVED_CLAIM);
      await linkFactToPages(engine, Number(fDerived!.id), [srcId]);

      const snapA = await engine.readPageSnapshot(SOURCE_A, { sourceId: 'default' });
      const reqId = randomUUID();
      await submitPageMutation(ctx, {
        operation: 'delete_page',
        params: { slug: SOURCE_A, source_id: 'default', purge: true, request_id: reqId, expected_revision: snapA!.revision },
      });

      // Simulate claiming the v2 git effect into memory BEFORE withdrawal-mirror stamps head_pins['companies/acme-example.md'].
      const token = randomUUID();
      const claimed = await engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        const [r] = await tx.executeRaw<import('../src/core/persistence/effect-model.ts').PersistenceEffect>(
          `UPDATE persistence_effects
              SET state = 'running', execution_token = $1::uuid, claim_expires_at = now() + interval '2 minutes'
            WHERE kind = 'git' AND data ? 'deleted_target'
            RETURNING *`,
          [token],
        );
        return r;
      });
      expect(claimed).toBeDefined();
      const staleData = structuredClone(claimed!.data);
      const concurrentPin = { mode: '100644' as const, head_blob_before: 'a'.repeat(40) };
      await stampGitEffectHeadPin(engine, claimed!.request_id, `${TARGET_B}.md`, concurrentPin);

      // Now requeue the claimed git effect with stale in-memory data — DB-stamped head_pins MUST survive!
      await requeueEffect(engine, claimed!, { ...staleData, target_failures: 1 }, 'effect_unavailable', 0);

      const [after] = await engine.executeRaw<{ head_pins: Record<string, { mode: string; head_blob_before: string }> | null }>(
        `SELECT data->'head_pins' AS head_pins FROM persistence_effects WHERE id = $1`,
        [claimed!.id],
      );
      expect(after?.head_pins?.[`${TARGET_B}.md`]).toEqual(concurrentPin);
    }, dbOpts), 120_000);

    test('Review R3: retention-purging page A with an unfenced page-extracted copy still tombstones target page B and blocks resurrection', () => managedBrain(async ({ engine, ctx }) => {
      await putManaged(ctx, SOURCE_A, pageWithFacts('Q4 Review', 'meeting', 'Confidential source A.', []));
      await putManaged(ctx, TARGET_B, pageWithFacts('Acme Example', 'company', 'Overview.', [
        fenceRow(1, DERIVED_CLAIM, { context: SOURCE_A, visibility: 'private' }),
        fenceRow(2, DIRECT_CLAIM, { context: 'owner note', visibility: 'private' }),
      ]));
      await settleManagedGitEffects(engine, 'default');
      await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });
      const srcId = await pageId(engine, SOURCE_A);
      const [fDerived] = await factByClaim(engine, TARGET_B, DERIVED_CLAIM);
      await linkFactToPages(engine, Number(fDerived!.id), [srcId]);

      // Unfenced backstop-extracted copy from SOURCE_A (NOT in derivation_inputs) must NOT mask the derived tombstone.
      await engine.transaction(async tx => {
        await withCoordinatedWrite(tx, ['default'], async () => {
          await tx.executeRaw(
            `INSERT INTO facts(source_id, entity_slug, source_markdown_slug, row_num, fact, kind, visibility, notability, context, source, confidence)
             VALUES ('default', $1, NULL, NULL, $2, 'fact', 'private', 'medium', $3, 'mcp:put_page', 1.0)`,
            [TARGET_B, DERIVED_CLAIM, `${SOURCE_A} — extracted from note`],
          );
        }, TEST_WRITE_ATTRIBUTION);
      });

      const snapA = await engine.readPageSnapshot(SOURCE_A, { sourceId: 'default' });
      await submitPageMutation(ctx, {
        operation: 'delete_page',
        params: { slug: SOURCE_A, source_id: 'default', request_id: randomUUID(), expected_revision: snapA!.revision },
      });
      await engine.transaction(async tx => {
        await withCoordinatedWrite(tx, ['default'], async () => {
          await tx.executeRaw(`UPDATE pages SET deleted_at = now() - interval '96 hours' WHERE id = $1`, [srcId]);
        }, TEST_WRITE_ATTRIBUTION);
      });
      await settleManagedGitEffects(engine, 'default');
      const purged = await purgeDeletedPagesCoordinated(engine, 72);
      expect(purged.slugs).toContain(SOURCE_A);

      const tombstones = await engine.executeRaw<{ subject: string }>(
        `SELECT subject FROM fact_purges WHERE source_id = 'default' AND visibility = 'private' AND fact_hash = gbrain_fact_fingerprint($1)`,
        [DERIVED_CLAIM],
      );
      expect(tombstones.map(t => t.subject)).toContain(TARGET_B);

      const pageB = await engine.readPageSnapshot(TARGET_B, { sourceId: 'default' });
      expect(pageB!.page.compiled_truth).not.toContain(DERIVED_CLAIM);
      expect(pageB!.page.compiled_truth).toContain(DIRECT_CLAIM);

      await putManaged(ctx, TARGET_B, pageWithFacts('Acme Example', 'company', 'Post-purge edit.', [
        fenceRow(1, DERIVED_CLAIM, { context: SOURCE_A, visibility: 'private' }),
        fenceRow(2, DIRECT_CLAIM, { context: 'owner note', visibility: 'private' }),
      ]));
      await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });
      expect(await liveClaimsOn(engine, TARGET_B)).toEqual([DIRECT_CLAIM]);
    }, dbOpts), 120_000);

    test('Review R3: hasUnexportedDbMutation detects open v1 git effects matched by slug/page_id when relative_path is renamed or source_scan is true', () => managedBrain(async ({ engine, ctx }) => {
      await putManaged(ctx, TARGET_B, pageWithFacts('Acme Example', 'company', 'Overview.', [
        fenceRow(1, DIRECT_CLAIM, { context: 'owner note' }),
      ]));
      await settleManagedGitEffects(engine, 'default');
      const [meta] = await engine.executeRaw<{ incarnation: string; worktree_id: string }>(
        `SELECT s.incarnation::text AS incarnation, b.worktree_id::text AS worktree_id
           FROM sources s JOIN persistence_source_bindings b ON b.source_id = s.id AND b.source_incarnation = s.incarnation
          WHERE s.id = 'default' LIMIT 1`,
      );
      const bId = await pageId(engine, TARGET_B);
      const [gitEffect] = await engine.executeRaw<{ id: number; request_id: string }>(
        `SELECT e.id, e.request_id::text AS request_id
           FROM persistence_effects e JOIN persistence_requests r ON r.id = e.request_id
          WHERE r.slug = $1 AND e.kind = 'git' ORDER BY e.id DESC LIMIT 1`,
        [TARGET_B],
      );
      expect(gitEffect).toBeDefined();
      await engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        await tx.executeRaw(
          `UPDATE persistence_effects SET state = 'queued', data = $2::text::jsonb WHERE id = $1`,
          [gitEffect!.id, JSON.stringify({ relative_path: 'companies/old-acme-example.md', slug: TARGET_B })],
        );
      });

      expect(await hasUnexportedDbMutation(engine, {
        sourceId: 'default',
        sourceIncarnation: meta!.incarnation,
        worktreeId: meta!.worktree_id,
        slug: TARGET_B,
        pageId: bId,
        sourcePath: `${TARGET_B}.md`,
      })).toBe(true);

      await engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        await tx.executeRaw(
          `UPDATE persistence_requests SET slug = 'other/page', page_id = NULL WHERE id = $1::uuid`,
          [gitEffect!.request_id],
        );
        await tx.executeRaw(
          `UPDATE persistence_effects SET state = 'queued', data = $2::text::jsonb WHERE id = $1`,
          [gitEffect!.id, JSON.stringify({ source_scan: true })],
        );
      });

      expect(await hasUnexportedDbMutation(engine, {
        sourceId: 'default',
        sourceIncarnation: meta!.incarnation,
        worktreeId: meta!.worktree_id,
        slug: TARGET_B,
        pageId: bId,
        sourcePath: `${TARGET_B}.md`,
      })).toBe(true);
    }, dbOpts), 120_000);

    test('Review R3: findOldestUnresolvedGitEffectPin preserves parked/retrying deleted_target pins and ignores deleted_target-less v2 git effects for page A', () => managedBrain(async ({ engine, ctx }) => {
      await putManaged(ctx, SOURCE_A, pageWithFacts('Q4 Review', 'meeting', 'Source A.', []));
      await putManaged(ctx, TARGET_B, pageWithFacts('Acme Example', 'company', 'Overview.', [
        fenceRow(1, DIRECT_CLAIM, { context: 'owner note' }),
      ]));
      await settleManagedGitEffects(engine, 'default');
      const [meta] = await engine.executeRaw<{ incarnation: string; worktree_id: string }>(
        `SELECT s.incarnation::text AS incarnation, b.worktree_id::text AS worktree_id
           FROM sources s JOIN persistence_source_bindings b ON b.source_id = s.id AND b.source_incarnation = s.incarnation
          WHERE s.id = 'default' LIMIT 1`,
      );
      const aId = await pageId(engine, SOURCE_A);
      const bId = await pageId(engine, TARGET_B);
      const pinA = { mode: '100644' as const, head_blob_before: '1'.repeat(40) };
      const pinB = { mode: '100644' as const, head_blob_before: '2'.repeat(40) };
      const [gitEffect] = await engine.executeRaw<{ id: number }>(
        `SELECT e.id
           FROM persistence_effects e JOIN persistence_requests r ON r.id = e.request_id
          WHERE r.slug = $1 AND e.kind = 'git' ORDER BY e.id DESC LIMIT 1`,
        [SOURCE_A],
      );
      expect(gitEffect).toBeDefined();

      await engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        await tx.executeRaw(
          `UPDATE persistence_effects SET state = 'failed', data = $2::text::jsonb WHERE id = $1`,
          [gitEffect!.id, JSON.stringify({
            version: 2,
            deleted_target: { relative_path: `${SOURCE_A}.md`, slug: SOURCE_A, head_pin: pinA },
            deleted_target_done: true,
            parked: [{ slug: SOURCE_A, error_code: 'git_target_changed' }],
            targets: [{ slug: TARGET_B, page_id: bId, revision: 'r1' }],
            head_pins: { [`${TARGET_B}.md`]: pinB },
          })],
        );
      });

      // 1) Parked deleted_target still preserves PIN_A.
      expect(await findOldestUnresolvedGitEffectPin(
        engine, 'default', meta!.incarnation, meta!.worktree_id, `${SOURCE_A}.md`, SOURCE_A, aId,
      )).toEqual({ status: 'pinned', pin: pinA });

      // 2) Retried deleted_target (moved to retry_slugs while deleted_target_done stays true) still preserves PIN_A.
      await engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        await tx.executeRaw(
          `UPDATE persistence_effects SET state = 'queued', data = $2::text::jsonb WHERE id = $1`,
          [gitEffect!.id, JSON.stringify({
            version: 2,
            deleted_target: { relative_path: `${SOURCE_A}.md`, slug: SOURCE_A, head_pin: pinA },
            deleted_target_done: true,
            retry_slugs: [SOURCE_A],
            targets: [{ slug: TARGET_B, page_id: bId, revision: 'r1' }],
            head_pins: { [`${TARGET_B}.md`]: pinB },
          })],
        );
      });
      expect(await findOldestUnresolvedGitEffectPin(
        engine, 'default', meta!.incarnation, meta!.worktree_id, `${SOURCE_A}.md`, SOURCE_A, aId,
      )).toEqual({ status: 'pinned', pin: pinA });

      // 3) Fresh v2 git effect without deleted_target (e.g. retention purge of already-soft-deleted page A) returns 'none' for page A, not 'unproven'.
      await engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        await tx.executeRaw(
          `UPDATE persistence_effects SET state = 'queued', data = $2::text::jsonb WHERE id = $1`,
          [gitEffect!.id, JSON.stringify({
            version: 2,
            targets: [{ slug: TARGET_B, page_id: bId, revision: 'r1' }],
            head_pins: { [`${TARGET_B}.md`]: pinB },
          })],
        );
      });
      expect(await findOldestUnresolvedGitEffectPin(
        engine, 'default', meta!.incarnation, meta!.worktree_id, `${SOURCE_A}.md`, SOURCE_A, aId,
      )).toEqual({ status: 'none' });
      expect(await findOldestUnresolvedGitEffectPin(
        engine, 'default', meta!.incarnation, meta!.worktree_id, `${TARGET_B}.md`, TARGET_B, bId,
      )).toEqual({ status: 'pinned', pin: pinB });
    }, dbOpts), 120_000);

    test('Review R3: writeFenceReconcile blocks concurrent visibility-widening update when a world fact_purges tombstone lands between plan and lock', async () => {
      const { engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? process.env.DATABASE_URL : undefined);
      try {
        await engine.putPage(TARGET_B, {
          type: 'company',
          title: 'Acme Example',
          compiled_truth: pageWithFacts('Acme Example', 'company', 'Overview.', [
            fenceRow(1, DERIVED_CLAIM, { context: SOURCE_A, visibility: 'private' }),
            fenceRow(2, DIRECT_CLAIM, { context: 'owner note', visibility: 'private' }),
          ]),
          timeline: '',
          frontmatter: {},
        }, { sourceId: 'default' });
        await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });

        // Widen row 1 in the page fence from private -> world without running extract_facts yet.
        await engine.putPage(TARGET_B, {
          type: 'company',
          title: 'Acme Example',
          compiled_truth: pageWithFacts('Acme Example', 'company', 'Overview.', [
            fenceRow(1, DERIVED_CLAIM, { context: SOURCE_A, visibility: 'world' }),
            fenceRow(2, DIRECT_CLAIM, { context: 'owner note', visibility: 'private' }),
          ]),
          timeline: '',
          frontmatter: {},
        }, { sourceId: 'default' });

        // Inject a concurrent 'world' fact_purges tombstone right after planFenceReconcile finishes (outside lock)
        // and immediately before writeFenceReconcile runs inside the page-locked transaction (after tx.getPage).
        let injected = false;
        const wrapTx = (tx: BrainEngine): BrainEngine => new Proxy(tx, {
          get(target, prop, receiver) {
            if (prop === 'getPage') {
              return async (...args: Parameters<BrainEngine['getPage']>) => {
                const p = await target.getPage(...args);
                if (!injected && args[0] === TARGET_B) {
                  injected = true;
                  await target.executeRaw(
                    `INSERT INTO fact_purges(source_id, visibility, subject, fact_hash, request_id, actor, reason)
                     VALUES ('default', 'world', $1, gbrain_fact_fingerprint($2), $3::uuid, 'test', 'concurrent_world_purge')
                     ON CONFLICT DO NOTHING`,
                    [TARGET_B, DERIVED_CLAIM, randomUUID()],
                  );
                }
                return p;
              };
            }
            const val = Reflect.get(target, prop, receiver);
            return typeof val === 'function' ? val.bind(target) : val;
          },
        });
        const racingEngine = new Proxy(engine, {
          get(target, prop, receiver) {
            if (prop === 'transaction') {
              return <T>(fn: (tx: BrainEngine) => Promise<T>) => target.transaction(tx => fn(wrapTx(tx)));
            }
            const val = Reflect.get(target, prop, receiver);
            return typeof val === 'function' ? val.bind(target) : val;
          },
        });

        const raceRes = await runExtractFacts(racingEngine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });
        expect(raceRes.warnings).toEqual([]);
        expect(raceRes.pagesFailed).toBe(0);
        expect(injected).toBe(true);

        const [row] = await engine.executeRaw<{ visibility: string; expired_at: string | null }>(
          `SELECT visibility, expired_at FROM facts WHERE source_id = 'default' AND source_markdown_slug = $1 AND fact = $2`,
          [TARGET_B, DERIVED_CLAIM],
        );
        expect(row?.visibility).toBe('private');
      } finally {
        await close();
      }
    }, 120_000);

    test('Review R3: extract_facts fails closed when engine lacks raw_sql capability on inserts and updates', async () => {
      const { engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? process.env.DATABASE_URL : undefined);
      try {
        await engine.putPage(TARGET_B, {
          type: 'company',
          title: 'Acme Example',
          compiled_truth: pageWithFacts('Acme Example', 'company', 'Overview.', [
            fenceRow(1, DIRECT_CLAIM, { context: 'owner note', notability: 'medium' }),
          ]),
          timeline: '',
          frontmatter: {},
        }, { sourceId: 'default' });

        const withoutRawSql = (target: BrainEngine): BrainEngine => new Proxy(target, {
          get(obj, prop, receiver) {
            if (prop === 'capabilities') return new Set<string>();
            if (prop === 'transaction') {
              return <T>(fn: (tx: BrainEngine) => Promise<T>) => obj.transaction(tx => fn(withoutRawSql(tx)));
            }
            const val = Reflect.get(obj, prop, receiver);
            return typeof val === 'function' ? val.bind(obj) : val;
          },
        });

        // 1) Unmatched insert path fails closed in filterRederiveHiddenInserts (while filterPurgedExtractedFacts falls back to isFactPurged).
        const insertRes = await runExtractFacts(withoutRawSql(engine), { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });
        expect(insertRes.pagesFailed).toBe(1);
        expect(insertRes.warnings.join('\n')).toMatch(/raw_sql/);
        expect(insertRes.factsInserted).toBe(0);
        expect(await liveClaimsOn(engine, TARGET_B)).toEqual([]);

        // Seed row 1 cleanly with raw_sql, then change its notability so plan.updates is non-empty.
        await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });
        await engine.putPage(TARGET_B, {
          type: 'company',
          title: 'Acme Example',
          compiled_truth: pageWithFacts('Acme Example', 'company', 'Overview.', [
            fenceRow(1, DIRECT_CLAIM, { context: 'owner note', notability: 'high' }),
          ]),
          timeline: '',
          frontmatter: {},
        }, { sourceId: 'default' });

        // 2) Update path fails closed in writeFenceReconcile (planFenceReconcile allowed raw_sql, tx inside lock lacks it).
        const withoutTxRawSql = new Proxy(engine, {
          get(obj, prop, receiver) {
            if (prop === 'transaction') {
              return <T>(fn: (tx: BrainEngine) => Promise<T>) => obj.transaction(tx => fn(withoutRawSql(tx)));
            }
            const val = Reflect.get(obj, prop, receiver);
            return typeof val === 'function' ? val.bind(obj) : val;
          },
        });
        const updateRes = await runExtractFacts(withoutTxRawSql, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });
        expect(updateRes.pagesFailed).toBe(1);
        expect(updateRes.warnings.join('\n')).toMatch(/raw_sql/);
        expect(updateRes.factsUpdated).toBe(0);
      } finally {
        await close();
      }
    }, 120_000);

    test('Review R4: database-only delete_page --purge (connector_database/unbound_source) never overwrites files in an unowned checkout', () => managedBrain(async ({ engine, ctx }) => {
      const unownedRoot = mkdtempSync(join(tmpdir(), 'gbrain-12022-unowned-'));
      try {
        const UNBOUND_SRC = 'unbound-db-12022';
        await engine.transaction(async tx => {
          await tx.executeRaw("SELECT set_config('gbrain.topology_change', 'on', true)");
          await tx.executeRaw(
            `INSERT INTO sources(id, name, local_path, config) VALUES ($1, $1, NULL, '{"kind":"slack"}'::jsonb)`,
            [UNBOUND_SRC],
          );
        });
        await engine.setConfig('sync.repo_path', unownedRoot);

        const unownedCtx: OperationContext = { ...ctx, sourceId: UNBOUND_SRC };
        await submitPageMutation(unownedCtx, {
          operation: 'put_page',
          params: {
            slug: SOURCE_A,
            source_id: UNBOUND_SRC,
            request_id: randomUUID(),
            content: pageWithFacts('Q4 Review', 'meeting', 'Confidential connector source A.', []),
          },
        });

        const bodyB = pageWithFacts('Acme Example', 'company', 'Overview in unowned checkout.', [
          fenceRow(1, DERIVED_CLAIM, { context: SOURCE_A }),
          fenceRow(2, DIRECT_CLAIM, { context: 'owner note' }),
        ]);
        await submitPageMutation(unownedCtx, {
          operation: 'put_page',
          params: {
            slug: TARGET_B,
            source_id: UNBOUND_SRC,
            request_id: randomUUID(),
            content: bodyB,
          },
        });
        await runExtractFacts(engine, { sourceId: UNBOUND_SRC, slugs: [TARGET_B], deferEmbedding: true });

        // Seed a synced file for page B inside unownedRoot (reachable via sync.repo_path fallback).
        const wpt = await writePageThrough(engine, TARGET_B, { sourceId: UNBOUND_SRC });
        expect(wpt.written).toBe(true);
        const diskPathB = wpt.path!;
        const diskBefore = readFileSync(diskPathB, 'utf8');
        expect(diskBefore).toContain(DERIVED_CLAIM);

        const srcAId = await pageId(engine, SOURCE_A, UNBOUND_SRC);
        const [fDerived] = await factByClaim(engine, TARGET_B, DERIVED_CLAIM, UNBOUND_SRC);
        await linkFactToPages(engine, Number(fDerived!.id), [srcAId], UNBOUND_SRC);

        const snapA = await engine.readPageSnapshot(SOURCE_A, { sourceId: UNBOUND_SRC });
        await submitPageMutation(unownedCtx, {
          operation: 'delete_page',
          params: { slug: SOURCE_A, source_id: UNBOUND_SRC, purge: true, request_id: randomUUID(), expected_revision: snapA!.revision },
        });

        // DB state IS scrubbed and tombstoned...
        const pageBAfter = await engine.readPageSnapshot(TARGET_B, { sourceId: UNBOUND_SRC });
        expect(pageBAfter!.page.compiled_truth).not.toContain(DERIVED_CLAIM);
        expect(pageBAfter!.page.compiled_truth).toContain(DIRECT_CLAIM);
        // ...while the unowned checkout file on disk MUST remain untouched!
        expect(readFileSync(diskPathB, 'utf8')).toBe(diskBefore);
      } finally {
        rmSync(unownedRoot, { recursive: true, force: true });
      }
    }, dbOpts), 120_000);

    test('Capy R1: duplicate claims on page B where one has surviving multi-input support never write a shared tombstone blocking re-derivation', () => managedBrain(async ({ engine, ctx }) => {
      const SOURCE_C = 'meetings/q4-live-c-example';
      const EXCLUSIVE_A_CLAIM = 'Source A exclusive confidential revenue figure 42M.';
      await submitPageMutation(ctx, {
        operation: 'put_page',
        params: {
          slug: SOURCE_A,
          request_id: randomUUID(),
          content: pageWithFacts('Q4 Review', 'meeting', 'Confidential meeting A.', []),
        },
      });
      await submitPageMutation(ctx, {
        operation: 'put_page',
        params: {
          slug: SOURCE_C,
          request_id: randomUUID(),
          content: pageWithFacts('Q4 Live C', 'meeting', 'Live corroborating meeting C.', []),
        },
      });
      await submitPageMutation(ctx, {
        operation: 'put_page',
        params: {
          slug: TARGET_B,
          request_id: randomUUID(),
          content: pageWithFacts('Acme Example', 'company', 'Overview.', [
            fenceRow(1, DERIVED_CLAIM, { context: `${SOURCE_A} + ${SOURCE_C}` }),
            fenceRow(2, DERIVED_CLAIM, { context: SOURCE_A }),
            fenceRow(3, EXCLUSIVE_A_CLAIM, { context: SOURCE_A }),
            fenceRow(4, DIRECT_CLAIM, { context: 'owner note' }),
          ]),
        },
      });
      await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });

      const srcAId = await pageId(engine, SOURCE_A);
      const srcCId = await pageId(engine, SOURCE_C);
      const dupRows = (await factByClaim(engine, TARGET_B, DERIVED_CLAIM)).sort((a, b) => Number(a.row_num) - Number(b.row_num));
      expect(dupRows.length).toBe(2);
      const [exclusiveRow] = await factByClaim(engine, TARGET_B, EXCLUSIVE_A_CLAIM);
      expect(exclusiveRow).toBeDefined();

      // Row 1 derives from A + live C; row 2 derives ONLY from A (same claim/visibility/subject, different source cell).
      await linkFactToPages(engine, Number(dupRows[0]!.id), [srcAId, srcCId]);
      await linkFactToPages(engine, Number(dupRows[1]!.id), [srcAId]);
      await linkFactToPages(engine, Number(exclusiveRow!.id), [srcAId]);

      const snapA = await engine.readPageSnapshot(SOURCE_A, { sourceId: 'default' });
      await submitPageMutation(ctx, {
        operation: 'delete_page',
        params: { slug: SOURCE_A, purge: true, request_id: randomUUID(), expected_revision: snapA!.revision },
      });

      // Shared claim with surviving C support must NOT have a fact_purges tombstone,
      // while the A-exclusive claim MUST be tombstoned.
      const purgesForShared = await engine.executeRaw<{ fact_hash: string }>(
        `SELECT fact_hash FROM fact_purges WHERE source_id = 'default' AND fact_hash = gbrain_fact_fingerprint($1)`,
        [DERIVED_CLAIM],
      );
      expect(purgesForShared.length).toBe(0);

      const purgesForExclusive = await engine.executeRaw<{ fact_hash: string }>(
        `SELECT fact_hash FROM fact_purges WHERE source_id = 'default' AND fact_hash = gbrain_fact_fingerprint($1)`,
        [EXCLUSIVE_A_CLAIM],
      );
      expect(purgesForExclusive.length).toBeGreaterThan(0);

      // Re-deriving DERIVED_CLAIM from live C onto a new revision of page B must succeed,
      // while attempting to re-insert EXCLUSIVE_A_CLAIM must stay blocked.
      await engine.executeRaw(
        `UPDATE needs_rederive SET marked_at = marked_at - interval '1 second' WHERE source_id = 'default' AND derived_table = 'facts'`,
      );
      const snapB = await engine.readPageSnapshot(TARGET_B, { sourceId: 'default' });
      await submitPageMutation(ctx, {
        operation: 'put_page',
        params: {
          slug: TARGET_B,
          request_id: randomUUID(),
          expected_revision: snapB!.revision,
          content: pageWithFacts('Acme Example', 'company', 'Overview re-derived from live C.', [
            fenceRow(1, DERIVED_CLAIM, { context: SOURCE_C }),
            fenceRow(2, EXCLUSIVE_A_CLAIM, { context: 'stale replay' }),
            fenceRow(3, DIRECT_CLAIM, { context: 'owner note' }),
          ]),
        },
      });
      await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });

      const activeShared = await engine.executeRaw<{ id: number }>(
        `SELECT id FROM facts WHERE source_id = 'default' AND source_markdown_slug = $1 AND fact = $2 AND expired_at IS NULL`,
        [TARGET_B, DERIVED_CLAIM],
      );
      expect(activeShared.length).toBe(1);

      const activeExclusive = await engine.executeRaw<{ id: number }>(
        `SELECT id FROM facts WHERE source_id = 'default' AND source_markdown_slug = $1 AND fact = $2 AND expired_at IS NULL`,
        [TARGET_B, EXCLUSIVE_A_CLAIM],
      );
      expect(activeExclusive.length).toBe(0);

      const gotB = await getPageOp.handler(remoteCtx(ctx), { slug: TARGET_B, source_id: 'default' }) as { compiled_truth?: string };
      expect(gotB.compiled_truth ?? '').toContain(DERIVED_CLAIM);
      expect(gotB.compiled_truth ?? '').not.toContain(EXCLUSIVE_A_CLAIM);
    }, dbOpts), 120_000);

    test('Review R7: partial entity_slug suppression on member page never blocks re-deriving surviving claim', () => managedBrain(async ({ engine, ctx }) => {
      const MEMBER_PAGE = 'memory/members/alice-example';
      const SOURCE_C = 'meetings/q4-live-c-member-example';
      await submitPageMutation(ctx, {
        operation: 'put_page',
        params: {
          slug: SOURCE_A,
          request_id: randomUUID(),
          content: pageWithFacts('Q4 Review', 'meeting', 'Confidential meeting A.', []),
        },
      });
      await submitPageMutation(ctx, {
        operation: 'put_page',
        params: {
          slug: SOURCE_C,
          request_id: randomUUID(),
          content: pageWithFacts('Q4 Live C', 'meeting', 'Live corroborating meeting C.', []),
        },
      });
      await submitPageMutation(ctx, {
        operation: 'put_page',
        params: {
          slug: MEMBER_PAGE,
          request_id: randomUUID(),
          content: pageWithFacts('Alice Example', 'person', 'Member notes.', [
            fenceRow(1, DERIVED_CLAIM, { context: SOURCE_A }),
            fenceRow(2, DERIVED_CLAIM, { context: `${SOURCE_A} + ${SOURCE_C}` }),
            fenceRow(3, DIRECT_CLAIM, { context: 'owner note' }),
          ]),
        },
      });
      await runExtractFacts(engine, { sourceId: 'default', slugs: [MEMBER_PAGE], deferEmbedding: true });

      const srcAId = await pageId(engine, SOURCE_A);
      const srcCId = await pageId(engine, SOURCE_C);
      const dupRows = (await factByClaim(engine, MEMBER_PAGE, DERIVED_CLAIM)).sort((a, b) => Number(a.row_num) - Number(b.row_num));
      expect(dupRows.length).toBe(2);
      // F1 has cross-entity entity_slug !== source_markdown_slug and derives only from A;
      // F2 has entity_slug === MEMBER_PAGE and derives from A + live C.
      await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
        await tx.executeRaw(
          `UPDATE facts SET entity_slug = $1 WHERE id = $2`,
          [TARGET_B, Number(dupRows[0]!.id)],
        );
      }, TEST_WRITE_ATTRIBUTION));
      await linkFactToPages(engine, Number(dupRows[0]!.id), [srcAId]);
      await linkFactToPages(engine, Number(dupRows[1]!.id), [srcAId, srcCId]);

      const snapA = await engine.readPageSnapshot(SOURCE_A, { sourceId: 'default' });
      await submitPageMutation(ctx, {
        operation: 'delete_page',
        params: { slug: SOURCE_A, purge: true, request_id: randomUUID(), expected_revision: snapA!.revision },
      });

      const purgesForShared = await engine.executeRaw<{ subject: string }>(
        `SELECT subject FROM fact_purges WHERE source_id = 'default' AND fact_hash = gbrain_fact_fingerprint($1) ORDER BY subject`,
        [DERIVED_CLAIM],
      );
      // TARGET_B (no surviving support) stays tombstoned while MEMBER_PAGE (surviving C support) is NOT tombstoned.
      expect(purgesForShared.map(r => r.subject)).toEqual([TARGET_B]);

      await engine.executeRaw(
        `UPDATE needs_rederive SET marked_at = marked_at - interval '1 second' WHERE source_id = 'default' AND derived_table = 'facts'`,
      );
      const snapMember = await engine.readPageSnapshot(MEMBER_PAGE, { sourceId: 'default' });
      await submitPageMutation(ctx, {
        operation: 'put_page',
        params: {
          slug: MEMBER_PAGE,
          request_id: randomUUID(),
          expected_revision: snapMember!.revision,
          content: pageWithFacts('Alice Example', 'person', 'Member notes re-derived from C.', [
            fenceRow(1, DERIVED_CLAIM, { context: SOURCE_C }),
            fenceRow(2, DIRECT_CLAIM, { context: 'owner note' }),
          ]),
        },
      });
      await runExtractFacts(engine, { sourceId: 'default', slugs: [MEMBER_PAGE], deferEmbedding: true });

      const activeShared = await engine.executeRaw<{ id: number }>(
        `SELECT id FROM facts WHERE source_id = 'default' AND source_markdown_slug = $1 AND fact = $2 AND expired_at IS NULL`,
        [MEMBER_PAGE, DERIVED_CLAIM],
      );
      expect(activeShared.length).toBe(1);

      // Attempting to resurrect DERIVED_CLAIM onto TARGET_B (which has no surviving support) MUST stay blocked.
      await submitPageMutation(ctx, {
        operation: 'put_page',
        params: {
          slug: TARGET_B,
          request_id: randomUUID(),
          content: pageWithFacts('Acme Example', 'company', 'Resurrection probe.', [
            fenceRow(1, DERIVED_CLAIM, { context: 'stale replay' }),
            fenceRow(2, DIRECT_CLAIM, { context: 'owner note' }),
          ]),
        },
      });
      await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });
      const activeOnTargetB = await engine.executeRaw<{ id: number }>(
        `SELECT id FROM facts WHERE source_id = 'default' AND source_markdown_slug = $1 AND fact = $2 AND expired_at IS NULL`,
        [TARGET_B, DERIVED_CLAIM],
      );
      expect(activeOnTargetB.length).toBe(0);
    }, dbOpts), 120_000);

    test('Review R7: unmanaged bulk purgeExpired co-purging P1 and P2 preserves surviving multi-input duplicate claim', async () => {
      const { engine, close } = await isolatedSharedSkillsEngine(dbOpts.databaseUrl);
      try {
        const P1 = 'meetings/p1-bulk-example';
        const P2 = 'meetings/p2-bulk-example';
        const P3 = 'meetings/p3-live-example';
        await engine.putPage(P1, { type: 'meeting', title: 'P1', compiled_truth: 'Expired source P1.', timeline: '', frontmatter: {} }, { sourceId: 'default' });
        await engine.putPage(P2, { type: 'meeting', title: 'P2', compiled_truth: 'Expired source P2.', timeline: '', frontmatter: {} }, { sourceId: 'default' });
        await engine.putPage(P3, { type: 'meeting', title: 'P3', compiled_truth: 'Live source P3.', timeline: '', frontmatter: {} }, { sourceId: 'default' });
        await engine.putPage(TARGET_B, {
          type: 'company',
          title: 'Acme Example',
          compiled_truth: pageWithFacts('Acme Example', 'company', 'Overview.', [
            fenceRow(1, DERIVED_CLAIM, { source: `${P1} + ${P3}`, context: `${P1} + ${P3}` }),
            fenceRow(2, DERIVED_CLAIM, { source: P2, context: P2 }),
            fenceRow(3, DIRECT_CLAIM, { context: 'owner note' }),
          ]),
          timeline: '',
          frontmatter: {},
        }, { sourceId: 'default' });
        await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });

        const p1Id = await pageId(engine, P1);
        const p2Id = await pageId(engine, P2);
        const p3Id = await pageId(engine, P3);
        const dupRows = (await factByClaim(engine, TARGET_B, DERIVED_CLAIM)).sort((a, b) => Number(a.row_num) - Number(b.row_num));
        expect(dupRows.length).toBe(2);
        await linkFactToPages(engine, Number(dupRows[0]!.id), [p1Id, p3Id]);
        await linkFactToPages(engine, Number(dupRows[1]!.id), [p2Id]);

        await engine.executeRaw(
          `UPDATE pages SET deleted_at = now() - interval '96 hours' WHERE source_id = 'default' AND slug = ANY($1::text[])`,
          [[P1, P2]],
        );

        const purged = await purgeDeletedPagesCoordinated(engine, 72, {});
        expect(purged.slugs).toContain(P1);
        expect(purged.slugs).toContain(P2);

        const purgesForShared = await engine.executeRaw<{ fact_hash: string }>(
          `SELECT fact_hash FROM fact_purges WHERE source_id = 'default' AND fact_hash = gbrain_fact_fingerprint($1)`,
          [DERIVED_CLAIM],
        );
        expect(purgesForShared.length).toBe(0);

        await engine.executeRaw(
          `UPDATE needs_rederive SET marked_at = marked_at - interval '1 second' WHERE source_id = 'default' AND derived_table = 'facts'`,
        );
        await engine.putPage(TARGET_B, {
          type: 'company',
          title: 'Acme Example',
          compiled_truth: pageWithFacts('Acme Example', 'company', 'Overview re-derived from P3.', [
            fenceRow(1, DERIVED_CLAIM, { context: P3 }),
            fenceRow(2, DIRECT_CLAIM, { context: 'owner note' }),
          ]),
          timeline: '',
          frontmatter: {},
        }, { sourceId: 'default' });
        await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });

        const activeShared = await engine.executeRaw<{ id: number }>(
          `SELECT id FROM facts WHERE source_id = 'default' AND source_markdown_slug = $1 AND fact = $2 AND expired_at IS NULL`,
          [TARGET_B, DERIVED_CLAIM],
        );
        expect(activeShared.length).toBe(1);
      } finally {
        await close();
      }
    }, 120_000);

    test('Review R9: partial suppression preserves surviving belief_events/write_gate_holds, asymmetric page-subject tombstone redacts page_versions, and co-purged excludeSlugs never suppress', () => managedBrain(async ({ engine, ctx }) => {
      const MEMBER_PAGE = 'memory/members/alice-r9-example';
      const SOURCE_C = 'meetings/q4-live-c-r9-example';
      const ASYM_CLAIM = 'Asymmetric claim corroborated on member page but purged on target B.';
      const HOLD_CLAIM = 'Partially supported claim with live write_gate_hold and belief event.';

      await submitPageMutation(ctx, {
        operation: 'put_page',
        params: { slug: SOURCE_A, request_id: randomUUID(), content: pageWithFacts('Q4 Review', 'meeting', 'Confidential A.', []) },
      });
      await submitPageMutation(ctx, {
        operation: 'put_page',
        params: { slug: SOURCE_C, request_id: randomUUID(), content: pageWithFacts('Q4 Live C', 'meeting', 'Live C.', []) },
      });
      await submitPageMutation(ctx, {
        operation: 'put_page',
        params: {
          slug: MEMBER_PAGE,
          request_id: randomUUID(),
          content: pageWithFacts('Alice R9', 'person', 'Member page.', [
            fenceRow(1, HOLD_CLAIM, { context: SOURCE_A }),
            fenceRow(2, HOLD_CLAIM, { context: `${SOURCE_A} + ${SOURCE_C}` }),
            fenceRow(3, ASYM_CLAIM, { context: `${SOURCE_A} + ${SOURCE_C}` }),
            fenceRow(4, DIRECT_CLAIM, { context: 'owner note' }),
          ]),
        },
      });
      await submitPageMutation(ctx, {
        operation: 'put_page',
        params: {
          slug: TARGET_B,
          request_id: randomUUID(),
          content: pageWithFacts('Acme Example', 'company', 'Target B.', [
            fenceRow(1, ASYM_CLAIM, { context: SOURCE_A }),
            fenceRow(2, DIRECT_CLAIM, { context: 'owner note' }),
          ]),
        },
      });
      await runExtractFacts(engine, { sourceId: 'default', slugs: [MEMBER_PAGE, TARGET_B], deferEmbedding: true });

      const srcAId = await pageId(engine, SOURCE_A);
      const srcCId = await pageId(engine, SOURCE_C);
      const holdRows = (await factByClaim(engine, MEMBER_PAGE, HOLD_CLAIM)).sort((a, b) => Number(a.row_num) - Number(b.row_num));
      expect(holdRows.length).toBe(2);
      const [asymMember] = await factByClaim(engine, MEMBER_PAGE, ASYM_CLAIM);
      const [asymTarget] = await factByClaim(engine, TARGET_B, ASYM_CLAIM);
      expect(asymMember).toBeDefined();
      expect(asymTarget).toBeDefined();

      // 1) Partial suppression on MEMBER_PAGE: holdRows[0] has entity_slug=TARGET_B (A-only), holdRows[1] has entity_slug=MEMBER_PAGE (A+C).
      // 2) Asymmetric page-subject tombstone: asymTarget on TARGET_B has entity_slug=MEMBER_PAGE (A-only), while asymMember on MEMBER_PAGE has A+C.
      await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
        await tx.executeRaw(`UPDATE facts SET entity_slug = $1 WHERE id = $2`, [TARGET_B, Number(holdRows[0]!.id)]);
        await tx.executeRaw(`UPDATE facts SET entity_slug = $1 WHERE id = $2`, [MEMBER_PAGE, Number(asymTarget!.id)]);
      }, TEST_WRITE_ATTRIBUTION));
      await linkFactToPages(engine, Number(holdRows[0]!.id), [srcAId]);
      await linkFactToPages(engine, Number(holdRows[1]!.id), [srcAId, srcCId]);
      await linkFactToPages(engine, Number(asymMember!.id), [srcAId, srcCId]);
      await linkFactToPages(engine, Number(asymTarget!.id), [srcAId]);

      // Seed a live write_gate_hold referencing HOLD_CLAIM's fingerprint.
      await engine.executeRaw(
        `INSERT INTO write_gate_holds(kind, source_id, slug, fingerprint, detector_version, tier, payload)
         VALUES ('fact', 'default', $1, gbrain_fact_fingerprint($2), 1, 'untrusted', $3::text::jsonb)`,
        [MEMBER_PAGE, HOLD_CLAIM, JSON.stringify({ fact: HOLD_CLAIM })],
      );

      const snapA = await engine.readPageSnapshot(SOURCE_A, { sourceId: 'default' });
      await submitPageMutation(ctx, {
        operation: 'delete_page',
        params: { slug: SOURCE_A, purge: true, request_id: randomUUID(), expected_revision: snapA!.revision },
      });

      // (a) Surviving write_gate_hold for HOLD_CLAIM MUST remain intact (not wiped by unscoped source-wide redaction).
      const remainingHolds = await engine.executeRaw<{ id: number }>(
        `SELECT id FROM write_gate_holds WHERE source_id = 'default' AND slug = $1 AND fingerprint = gbrain_fact_fingerprint($2)`,
        [MEMBER_PAGE, HOLD_CLAIM],
      );
      expect(remainingHolds.length).toBe(1);

      // (b) TARGET_B's page_versions MUST be redacted for ASYM_CLAIM (source_markdown_slug tombstoned while entity_slug suppressed),
      //     while MEMBER_PAGE keeps zero fact_purges for ASYM_CLAIM.
      const asymPurges = await engine.executeRaw<{ subject: string }>(
        `SELECT subject FROM fact_purges WHERE source_id = 'default' AND fact_hash = gbrain_fact_fingerprint($1) ORDER BY subject`,
        [ASYM_CLAIM],
      );
      expect(asymPurges.map(r => r.subject)).toEqual([TARGET_B]);

      const targetBId = await pageId(engine, TARGET_B);
      const leakingVersions = await engine.executeRaw<{ id: number }>(
        `SELECT id FROM page_versions WHERE page_id = $1 AND (COALESCE(compiled_truth, '') LIKE '%' || $2 || '%' OR COALESCE(timeline, '') LIKE '%' || $2 || '%')`,
        [targetBId, ASYM_CLAIM],
      );
      expect(leakingVersions.length).toBe(0);
    }, dbOpts), 120_000);

    test('Review R10: disjoint-subject surviving copy preserves write_gate_holds, and scoped segment cleanup preserves live staging text', () => managedBrain(async ({ engine, ctx }) => {
      const MEMBER_PAGE = 'memory/members/alice-r10-example';
      const SOURCE_C = 'meetings/q4-live-c-r10-example';
      const DISJOINT_CLAIM = 'Disjoint-subject claim surviving on member page but purged on target B.';
      await submitPageMutation(ctx, {
        operation: 'put_page',
        params: { slug: SOURCE_A, request_id: randomUUID(), content: pageWithFacts('Q4 Review', 'meeting', 'Confidential A.', []) },
      });
      await submitPageMutation(ctx, {
        operation: 'put_page',
        params: { slug: SOURCE_C, request_id: randomUUID(), content: pageWithFacts('Q4 Live C', 'meeting', 'Live C.', []) },
      });
      await submitPageMutation(ctx, {
        operation: 'put_page',
        params: {
          slug: MEMBER_PAGE,
          request_id: randomUUID(),
          content: pageWithFacts('Alice R10', 'person', 'Member page.', [
            fenceRow(1, DISJOINT_CLAIM, { context: `${SOURCE_A} + ${SOURCE_C}` }),
            fenceRow(2, DIRECT_CLAIM, { context: 'owner note' }),
          ]),
        },
      });
      await submitPageMutation(ctx, {
        operation: 'put_page',
        params: {
          slug: TARGET_B,
          request_id: randomUUID(),
          content: pageWithFacts('Acme Example', 'company', 'Target B.', [
            fenceRow(1, DISJOINT_CLAIM, { context: SOURCE_A }),
            fenceRow(2, DIRECT_CLAIM, { context: 'owner note' }),
          ]),
        },
      });
      await runExtractFacts(engine, { sourceId: 'default', slugs: [MEMBER_PAGE, TARGET_B], deferEmbedding: true });

      const srcAId = await pageId(engine, SOURCE_A);
      const srcCId = await pageId(engine, SOURCE_C);
      const [fMember] = await factByClaim(engine, MEMBER_PAGE, DISJOINT_CLAIM);
      const [fTarget] = await factByClaim(engine, TARGET_B, DISJOINT_CLAIM);
      await linkFactToPages(engine, Number(fMember!.id), [srcAId, srcCId]);
      await linkFactToPages(engine, Number(fTarget!.id), [srcAId]);

      // Seed a live write_gate_hold on MEMBER_PAGE and an open live staging pinning DISJOINT_CLAIM in page_segment_texts.
      await engine.executeRaw(
        `INSERT INTO write_gate_holds(kind, source_id, slug, fingerprint, detector_version, tier, payload)
         VALUES ('fact', 'default', $1, gbrain_fact_fingerprint($2), 1, 'untrusted', $3::text::jsonb)`,
        [MEMBER_PAGE, DISJOINT_CLAIM, JSON.stringify({ fact: DISJOINT_CLAIM })],
      );
      const stagingId = randomUUID();
      const segBody = Buffer.from(`Live staged text carrying ${DISJOINT_CLAIM}\n`, 'utf8');
      const segShaHex = createHash('sha256').update(segBody).digest('hex');
      const memberPageId = await pageId(engine, MEMBER_PAGE);
      const incarnation = randomUUID();
      const snapMember = await engine.readPageSnapshot(MEMBER_PAGE, { sourceId: 'default' });
      await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
        await tx.executeRaw(
          `INSERT INTO page_segment_texts(source_id, sha256, byte_len, line_count, body) VALUES ('default', decode($1, 'hex'), $2, 1, $3) ON CONFLICT DO NOTHING`,
          [segShaHex, segBody.length, segBody],
        );
        await tx.executeRaw(
          `INSERT INTO page_body_stagings(id, kind, principal_kind, principal_id, client_request_id, source_id, source_incarnation, slug, page_id, mode, base_revision, base_generation, declared_bytes, declared_sha256, reserved_bytes, state, idle_expires_at, hard_expires_at)
           VALUES ($1::uuid, 'upload', 'local_cli', $2, $3::uuid, 'default', $4::uuid, $5, $6, 'replace', $7::uuid, 0, $8, decode($9, 'hex'), $8, 'open', now() + interval '1 hour', now() + interval '2 hours')`,
          [stagingId, randomUUID(), randomUUID(), incarnation, MEMBER_PAGE, memberPageId, snapMember!.revision, segBody.length, segShaHex],
        );
        await tx.executeRaw(
          `INSERT INTO page_body_staging_texts(staging_id, source_id, sha256) VALUES ($1::uuid, 'default', decode($2, 'hex'))`,
          [stagingId, segShaHex],
        );
      }, TEST_WRITE_ATTRIBUTION));

      const snapA = await engine.readPageSnapshot(SOURCE_A, { sourceId: 'default' });
      await submitPageMutation(ctx, {
        operation: 'delete_page',
        params: { slug: SOURCE_A, purge: true, request_id: randomUUID(), expected_revision: snapA!.revision },
      });

      // TARGET_B is tombstoned & redacted, while MEMBER_PAGE's live write_gate_hold and live staging text survive.
      const purges = await engine.executeRaw<{ subject: string }>(
        `SELECT subject FROM fact_purges WHERE source_id = 'default' AND fact_hash = gbrain_fact_fingerprint($1) ORDER BY subject`,
        [DISJOINT_CLAIM],
      );
      expect(purges.map(r => r.subject)).toEqual([TARGET_B]);

      const holds = await engine.executeRaw<{ id: number }>(
        `SELECT id FROM write_gate_holds WHERE source_id = 'default' AND slug = $1 AND fingerprint = gbrain_fact_fingerprint($2)`,
        [MEMBER_PAGE, DISJOINT_CLAIM],
      );
      expect(holds.length).toBe(1);

      const segStillExists = await engine.executeRaw<{ n: string }>(
        `SELECT count(*)::text AS n FROM page_segment_texts WHERE source_id = 'default' AND sha256 = decode($1, 'hex')`,
        [segShaHex],
      );
      expect(Number(segStillExists[0]?.n ?? 0)).toBe(1);
    }, dbOpts), 120_000);

    test('Review R11: unmanaged retention purge preserves own fence facts, >1000 own facts purge cleanly, mixed segmented purge preserves live staging text, marked holding page allows redaction, sorted claims align 32-cap, and concept purge reserves 128 KiB', async () => {
      // 1) Unmanaged retention purge of a fenced page with pages:A->facts:f_own never tombstones its own facts.
      {
        const { engine, close } = await isolatedSharedSkillsEngine(dbOpts.databaseUrl);
        try {
          const OWN_CLAIM = 'Own fenced claim on expiring page A that must survive recreation.';
          await engine.putPage(SOURCE_A, {
            title: 'Q4 Review',
            type: 'meeting',
            compiled_truth: pageWithFacts('Q4 Review', 'meeting', 'Meeting notes.', [fenceRow(1, OWN_CLAIM, { context: 'notes' })]),
            timeline: '',
            frontmatter: {},
          }, { sourceId: 'default' });
          await runExtractFacts(engine, { sourceId: 'default', slugs: [SOURCE_A], deferEmbedding: true });
          await engine.softDeletePage(SOURCE_A, { sourceId: 'default' });
          await engine.executeRaw(`UPDATE pages SET deleted_at = now() - interval '96 hours' WHERE source_id = 'default' AND slug = $1`, [SOURCE_A]);

          const res = await purgeDeletedPagesCoordinated(engine, 72);
          expect(res.count).toBe(1);
          const ownPurges = await engine.executeRaw<{ subject: string }>(
            `SELECT subject FROM fact_purges WHERE source_id = 'default' AND fact_hash = gbrain_fact_fingerprint($1)`,
            [OWN_CLAIM],
          );
          expect(ownPurges.length).toBe(0);

          await engine.putPage(SOURCE_A, {
            title: 'Q4 Review Recreated',
            type: 'meeting',
            compiled_truth: pageWithFacts('Q4 Review Recreated', 'meeting', 'Fresh notes.', [fenceRow(1, OWN_CLAIM, { context: 'notes' })]),
            timeline: '',
            frontmatter: {},
          }, { sourceId: 'default' });
          await runExtractFacts(engine, { sourceId: 'default', slugs: [SOURCE_A], deferEmbedding: true });
          expect(await liveClaimsOn(engine, SOURCE_A)).toEqual([OWN_CLAIM]);
        } finally {
          await close();
        }
      }

      // 2) High-activity page with 1005 historical own facts (pages:A->facts:f edges) and 0 cross-page derivations purges cleanly.
      {
        const { engine, close } = await isolatedSharedSkillsEngine(dbOpts.databaseUrl);
        try {
          await engine.putPage(SOURCE_A, {
            title: 'High Activity Unmanaged',
            type: 'meeting',
            compiled_truth: 'Notes.',
            timeline: '',
            frontmatter: {},
          }, { sourceId: 'default' });
          const srcAId = await pageId(engine, SOURCE_A);
          await engine.executeRaw(
            `WITH ins AS (
               INSERT INTO facts(source_id, entity_slug, source_markdown_slug, fact, visibility, confidence, source, row_num, expired_at)
               SELECT 'default', $1, $1, 'Historical own fact #' || g::text, 'world', 0.9, 'extract_facts', NULL, now()
                 FROM generate_series(1, 1005) AS g
               RETURNING id
             )
             INSERT INTO derivation_inputs(derived_table, derived_id, input_table, input_id, source_id)
             SELECT 'facts', ins.id::text, 'pages', $2::text, 'default' FROM ins`,
            [SOURCE_A, srcAId],
          );
          await engine.softDeletePage(SOURCE_A, { sourceId: 'default' });
          await engine.executeRaw(`UPDATE pages SET deleted_at = now() - interval '96 hours' WHERE source_id = 'default' AND slug = $1`, [SOURCE_A]);
          const res = await purgeDeletedPagesCoordinated(engine, 72);
          expect(res.count).toBe(1);
        } finally {
          await close();
        }
      }

      await managedBrain(async ({ engine, ctx }) => {
        const HIGH_ACT = 'meetings/high-activity-managed-r11-example';
        await submitPageMutation(ctx, {
          operation: 'put_page',
          params: { slug: HIGH_ACT, request_id: randomUUID(), content: pageWithFacts('High Activity Managed', 'meeting', 'Notes.', []) },
        });
        const highId = await pageId(engine, HIGH_ACT);
        await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
          await tx.executeRaw(
            `WITH ins AS (
               INSERT INTO facts(source_id, entity_slug, source_markdown_slug, fact, visibility, confidence, source, row_num, expired_at)
               SELECT 'default', $1, $1, 'Managed own historical fact #' || g::text, 'world', 0.9, 'extract_facts', NULL, now()
                 FROM generate_series(1, 1005) AS g
               RETURNING id
             )
             INSERT INTO derivation_inputs(derived_table, derived_id, input_table, input_id, source_id)
             SELECT 'facts', ins.id::text, 'pages', $2::text, 'default' FROM ins`,
            [HIGH_ACT, highId],
          );
        }, TEST_WRITE_ATTRIBUTION));
        const snapHigh = await engine.readPageSnapshot(HIGH_ACT, { sourceId: 'default' });
        await submitPageMutation(ctx, {
          operation: 'delete_page',
          params: { slug: HIGH_ACT, purge: true, request_id: randomUUID(), expected_revision: snapHigh!.revision },
        });
        expect(await engine.readPageSnapshot(HIGH_ACT, { sourceId: 'default' })).toBeNull();

        // 3) Mixed full-tombstone + multi-input segmented purge preserves live staging text pinned on SEG_MULTI's replaced segment,
        //    AND 4) findSurvivingFactHashes ignores a surviving copy on a holding page marked needs_rederive.
        const SOURCE_C = 'meetings/q4-live-c-r11-example';
        const MARKED_PAGE = 'memory/members/marked-r11-example';
        const SEG_MULTI = 'companies/seg-multi-r11-example';
        const FULL_CLAIM = 'Fully tombstoned R11 claim whose holding copy is marked needs_rederive.';
        const MULTI_CLAIM = 'Multi-input R11 claim with live staging text.';
        const segFiller = 'Synthetic segmented company profile paragraph for Acme Example milestones.\n'.repeat(16_000);
        await submitPageMutation(ctx, {
          operation: 'put_page',
          params: { slug: SOURCE_A, request_id: randomUUID(), content: pageWithFacts('Q4 Review', 'meeting', 'Confidential A.', []) },
        });
        await submitPageMutation(ctx, {
          operation: 'put_page',
          params: { slug: SOURCE_C, request_id: randomUUID(), content: pageWithFacts('Q4 Live C', 'meeting', 'Live C.', []) },
        });
        await submitPageMutation(ctx, {
          operation: 'put_page',
          params: {
            slug: MARKED_PAGE,
            request_id: randomUUID(),
            content: pageWithFacts('Marked Page', 'person', 'Marked.', [
              fenceRow(1, FULL_CLAIM, { context: 'stale copy' }),
            ]),
          },
        });
        await submitPageMutation(ctx, {
          operation: 'put_page',
          params: {
            slug: TARGET_B,
            request_id: randomUUID(),
            content: pageWithFacts('Acme R11', 'company', segFiller, [
              fenceRow(1, FULL_CLAIM, { context: SOURCE_A }),
              fenceRow(2, DIRECT_CLAIM, { context: 'owner note' }),
            ]),
          },
        });
        await submitPageMutation(ctx, {
          operation: 'put_page',
          params: {
            slug: SEG_MULTI,
            request_id: randomUUID(),
            content: pageWithFacts('Seg Multi R11', 'company', segFiller, [
              fenceRow(1, MULTI_CLAIM, { context: `${SOURCE_A} + ${SOURCE_C}` }),
              fenceRow(2, DIRECT_CLAIM, { context: 'owner note' }),
            ]),
          },
        });
        await runExtractFacts(engine, { sourceId: 'default', slugs: [MARKED_PAGE, TARGET_B, SEG_MULTI], deferEmbedding: true });

        const srcAId = await pageId(engine, SOURCE_A);
        const srcCId = await pageId(engine, SOURCE_C);
        const markedId = await pageId(engine, MARKED_PAGE);
        const segMultiId = await pageId(engine, SEG_MULTI);
        const [fFull] = await factByClaim(engine, TARGET_B, FULL_CLAIM);
        const [fMulti] = await factByClaim(engine, SEG_MULTI, MULTI_CLAIM);
        await linkFactToPages(engine, Number(fFull!.id), [srcAId]);
        await linkFactToPages(engine, Number(fMulti!.id), [srcAId, srcCId]);

        await engine.executeRaw(
          `INSERT INTO needs_rederive(derived_table, derived_id, source_id, reason) VALUES ('pages', $1, 'default', 'page purge')`,
          [String(markedId)],
        );
        await engine.executeRaw(
          `INSERT INTO write_gate_holds(kind, source_id, slug, fingerprint, detector_version, tier, payload)
           VALUES ('fact', 'default', $1, gbrain_fact_fingerprint($2), 1, 'untrusted', $3::text::jsonb)`,
          [MARKED_PAGE, FULL_CLAIM, JSON.stringify({ fact: FULL_CLAIM })],
        );

        // Pin SEG_MULTI's actual fence segment sha (holding MULTI_CLAIM, NOT FULL_CLAIM) in an open live staging.
        const [multiSeg] = await engine.executeRaw<{ sha_hex: string; byte_len: number }>(
          `SELECT encode(m.sha256, 'hex') AS sha_hex, t.byte_len
             FROM page_body_manifest m
             JOIN page_segment_texts t ON t.source_id = m.source_id AND t.sha256 = m.sha256
            WHERE m.source_id = 'default' AND m.page_id = $1
              AND strpos(convert_from(t.body, 'UTF8'), $2) > 0
            LIMIT 1`,
          [segMultiId, MULTI_CLAIM],
        );
        expect(multiSeg).toBeDefined();
        const stagingId = randomUUID();
        const snapSegMulti = await engine.readPageSnapshot(SEG_MULTI, { sourceId: 'default' });
        await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
          await tx.executeRaw(
            `INSERT INTO page_body_stagings(id, kind, principal_kind, principal_id, client_request_id, source_id, source_incarnation, slug, page_id, mode, base_revision, base_generation, declared_bytes, declared_sha256, reserved_bytes, state, idle_expires_at, hard_expires_at)
             VALUES ($1::uuid, 'upload', 'local_cli', $2, $3::uuid, 'default', $4::uuid, $5, $6, 'replace', $7::uuid, 0, $8, decode($9, 'hex'), $8, 'open', now() + interval '1 hour', now() + interval '2 hours')`,
            [stagingId, randomUUID(), randomUUID(), randomUUID(), SEG_MULTI, segMultiId, snapSegMulti!.revision, Number(multiSeg!.byte_len), multiSeg!.sha_hex],
          );
          await tx.executeRaw(
            `INSERT INTO page_body_staging_texts(staging_id, source_id, sha256) VALUES ($1::uuid, 'default', decode($2, 'hex'))`,
            [stagingId, multiSeg!.sha_hex],
          );
        }, TEST_WRITE_ATTRIBUTION));

        // 5) Add 40 derived claims in reverse codepoint order across two slugs to verify sorted 32-cap alignment.
        const SLUG_Z = 'companies/z-r11-example';
        const SLUG_A = 'companies/a-r11-example';
        const zClaims = Array.from({ length: 20 }, (_, i) => `a-r11-claim-${String(i).padStart(2, '0')} derived from source A.`);
        const aClaims = Array.from({ length: 20 }, (_, i) => `z-r11-claim-${String(i).padStart(2, '0')} derived from source A.`);
        await submitPageMutation(ctx, {
          operation: 'put_page',
          params: { slug: SLUG_A, request_id: randomUUID(), content: pageWithFacts('A R11', 'company', 'A.', aClaims.map((c, i) => fenceRow(i + 1, c, { context: SOURCE_A }))) },
        });
        await submitPageMutation(ctx, {
          operation: 'put_page',
          params: { slug: SLUG_Z, request_id: randomUUID(), content: pageWithFacts('Z R11', 'company', 'Z.', zClaims.map((c, i) => fenceRow(i + 1, c, { context: SOURCE_A }))) },
        });
        await runExtractFacts(engine, { sourceId: 'default', slugs: [SLUG_A, SLUG_Z], deferEmbedding: true });
        const azFacts = await engine.executeRaw<{ id: number }>(
          `SELECT id FROM facts WHERE source_id = 'default' AND source_markdown_slug = ANY($1::text[]) AND expired_at IS NULL`,
          [[SLUG_A, SLUG_Z]],
        );
        for (const f of azFacts) await linkFactToPages(engine, Number(f.id), [srcAId]);

        const preparedClaims = await readDerivedPurgeClaims(engine, 'default', [{ table: 'pages', id: srcAId }], new Set([SOURCE_A]));
        expect(preparedClaims.claims.length).toBe(32);
        expect(preparedClaims.claims.some(c => c.startsWith('a-r11-claim-00'))).toBe(true);

        const snapA = await engine.readPageSnapshot(SOURCE_A, { sourceId: 'default' });
        await submitPageMutation(ctx, {
          operation: 'delete_page',
          params: { slug: SOURCE_A, purge: true, request_id: randomUUID(), expected_revision: snapA!.revision },
        });

        const fullHolds = await engine.executeRaw<{ id: number }>(
          `SELECT id FROM write_gate_holds WHERE source_id = 'default' AND fingerprint = gbrain_fact_fingerprint($1)`,
          [FULL_CLAIM],
        );
        expect(fullHolds.length).toBe(0);

        const segStillExists = await engine.executeRaw<{ n: string }>(
          `SELECT count(*)::text AS n FROM page_segment_texts WHERE source_id = 'default' AND sha256 = decode($1, 'hex')`,
          [multiSeg!.sha_hex],
        );
        expect(Number(segStillExists[0]?.n ?? 0)).toBe(1);

        // 6) managed_maintenance_concept_purge with purge:true reserves DELETE_PAGE_PURGE_RECEIPT_RESERVE (128 KiB).
        const { maintenancePreflight, submitMaintenanceIntent } = await import('../src/core/persistence/prepared-maintenance.ts');
        const { DELETE_PAGE_PURGE_RECEIPT_RESERVE } = await import('../src/core/persistence/page-purge.ts');
        const CONCEPT_SLUG = 'concepts/r11-concept-example';
        await submitPageMutation(ctx, {
          operation: 'put_page',
          params: {
            slug: CONCEPT_SLUG,
            request_id: randomUUID(),
            content: '---\ntitle: r11 concept example\ntype: concept\nsynthesized_by: synthesize_concepts\n---\n\nConcept body.\n',
          },
        });
        const conceptId = await pageId(engine, CONCEPT_SLUG);
        const snapConcept0 = await engine.readPageSnapshot(CONCEPT_SLUG, { sourceId: 'default' });
        await submitPageMutation(ctx, {
          operation: 'delete_page',
          params: { slug: CONCEPT_SLUG, purge: false, request_id: randomUUID(), expected_revision: snapConcept0!.revision },
        });
        await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
          await tx.executeRaw(
            `UPDATE pages SET frontmatter = jsonb_build_object('type', 'concept', 'synthesized_by', 'synthesize_concepts') WHERE id = $1`,
            [conceptId],
          );
          // The purge under test is the concept rebuild's, which only touches a page that concept synthesis wrote.
          await withTrustKeep(tx, ['pages'], () => tx.executeRaw(`UPDATE pages SET write_origin = '{"channel":"derive:concepts"}'::jsonb WHERE id = $1`, [conceptId]));
          await tx.executeRaw(`UPDATE page_versions SET write_origin = '{"channel":"derive:concepts"}'::jsonb WHERE page_id = $1`, [conceptId]);
          await tx.executeRaw(
            `INSERT INTO needs_rederive(derived_table, derived_id, source_id, reason, marked_at)
             SELECT 'pages', id::text, source_id, 'page purge', deleted_at FROM pages WHERE id = $1`,
            [conceptId],
          );
        }, TEST_WRITE_ATTRIBUTION));
        const [delRow] = await engine.executeRaw<{ deleted_us: string; rev: string }>(
          `SELECT floor(extract(epoch FROM deleted_at) * 1000000)::bigint::text AS deleted_us, knowledge_revision::text AS rev FROM pages WHERE id = $1`,
          [conceptId],
        );
        // Attach 25 derived target pages to CONCEPT_SLUG (>14 KiB of derived-purge v2 git effects, exceeding the default ~13 KiB receipt reservation).
        const conceptTargets: string[] = [];
        for (let i = 0; i < 25; i++) {
          const tSlug = `companies/concept-derived-r11-${String(i).padStart(2, '0')}-example`;
          conceptTargets.push(tSlug);
          await submitPageMutation(ctx, {
            operation: 'put_page',
            params: {
              slug: tSlug,
              request_id: randomUUID(),
              content: pageWithFacts(`Concept Target ${i}`, 'company', 'Body.', [
                fenceRow(1, `Concept R11 derived claim ${i} sourced from held concept.`, { context: CONCEPT_SLUG }),
              ]),
            },
          });
        }
        await runExtractFacts(engine, { sourceId: 'default', slugs: conceptTargets, deferEmbedding: true });
        const cFacts = await engine.executeRaw<{ id: number }>(
          `SELECT id FROM facts WHERE source_id = 'default' AND source_markdown_slug = ANY($1::text[]) AND expired_at IS NULL`,
          [conceptTargets],
        );
        for (const f of cFacts) await linkFactToPages(engine, Number(f.id), [conceptId]);

        const auth = await maintenancePreflight(engine, 'default');
        expect(auth).not.toBeNull();
        const conceptReqId = randomUUID();
        const conceptRes = await submitMaintenanceIntent(engine, auth!, CONCEPT_SLUG, {
          kind: 'managed_maintenance_concept_purge',
          expected_revision: delRow!.rev,
          deleted_page: true,
          purge: true,
          retention: true,
          concept_hold: { page_id: conceptId, deleted_us: delRow!.deleted_us },
        }, conceptReqId);
        expect(conceptRes.status).toBe('purged');
        expect(DELETE_PAGE_PURGE_RECEIPT_RESERVE).toBeGreaterThanOrEqual(128 * 1024);
      }, dbOpts);
    }, 180_000);

    test('Review R12: delete_page --purge hides/tombstones unfenced derived facts about purged page, unstripped multi-input rows never receive :scrubbed, and purgeLinesFromDatabase marks partial tombstones', () => managedBrain(async ({ engine, ctx }) => {
      const SOURCE_C = 'meetings/q4-live-c-r12-example';
      const MEMBER_PAGE = 'memory/members/alice-r12-example';
      const UNFENCED_ABOUT_CLAIM = 'Unfenced consolidated derived claim about SOURCE_A itself.';
      const UNSTRIPPED_MULTI_CLAIM = 'Multi-input claim whose row_num drifted and was NOT stripped from page B.';
      const STRIPPED_CLAIM = 'Derived claim cleanly stripped from page B.';
      const SURVIVING_DUP_CLAIM = 'Scoped tombstoned claim whose independent duplicate survives on MEMBER_PAGE.';

      await submitPageMutation(ctx, {
        operation: 'put_page',
        params: { slug: SOURCE_A, request_id: randomUUID(), content: pageWithFacts('Q4 Review', 'meeting', 'Confidential A.', []) },
      });
      await submitPageMutation(ctx, {
        operation: 'put_page',
        params: { slug: SOURCE_C, request_id: randomUUID(), content: pageWithFacts('Q4 Live C', 'meeting', 'Live C.', []) },
      });
      await submitPageMutation(ctx, {
        operation: 'put_page',
        params: {
          slug: MEMBER_PAGE,
          request_id: randomUUID(),
          content: pageWithFacts('Alice R12', 'person', 'Member.', [
            fenceRow(1, SURVIVING_DUP_CLAIM, { context: SOURCE_C }),
            fenceRow(2, DIRECT_CLAIM, { context: 'owner note' }),
          ]),
        },
      });
      await submitPageMutation(ctx, {
        operation: 'put_page',
        params: {
          slug: TARGET_B,
          request_id: randomUUID(),
          content: pageWithFacts('Acme R12', 'company', 'Body.', [
            fenceRow(1, STRIPPED_CLAIM, { context: SOURCE_A }),
            fenceRow(2, UNSTRIPPED_MULTI_CLAIM, { context: `${SOURCE_A} + ${SOURCE_C}` }),
            fenceRow(3, SURVIVING_DUP_CLAIM, { context: SOURCE_A }),
            fenceRow(4, DIRECT_CLAIM, { context: 'owner note' }),
          ]),
        },
      });
      await runExtractFacts(engine, { sourceId: 'default', slugs: [MEMBER_PAGE, TARGET_B], deferEmbedding: true });

      const srcAId = await pageId(engine, SOURCE_A);
      const srcCId = await pageId(engine, SOURCE_C);
      const [fStripped] = await factByClaim(engine, TARGET_B, STRIPPED_CLAIM);
      const [fUnstripped] = await factByClaim(engine, TARGET_B, UNSTRIPPED_MULTI_CLAIM);
      const [fDupTarget] = await factByClaim(engine, TARGET_B, SURVIVING_DUP_CLAIM);
      await linkFactToPages(engine, Number(fStripped!.id), [srcAId]);
      await linkFactToPages(engine, Number(fUnstripped!.id), [srcAId, srcCId]);
      await linkFactToPages(engine, Number(fDupTarget!.id), [srcAId]);

      // Drift fUnstripped's row_num to NULL so dropFactFenceRowsByNumber cannot strip its fence row on TARGET_B,
      // and insert an unfenced consolidated derived fact about SOURCE_A itself.
      let unfencedId = 0;
      await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
        await tx.executeRaw(`UPDATE facts SET row_num = NULL WHERE id = $1`, [Number(fUnstripped!.id)]);
        const [ins] = await tx.executeRaw<{ id: number }>(
          `INSERT INTO facts(source_id, entity_slug, source_markdown_slug, fact, visibility, confidence, source)
           VALUES ('default', $1, NULL, $2, 'world', 0.9, 'consolidate') RETURNING id`,
          [SOURCE_A, UNFENCED_ABOUT_CLAIM],
        );
        unfencedId = Number(ins!.id);
        await tx.executeRaw(
          `INSERT INTO derivation_inputs(derived_table, derived_id, input_table, input_id, source_id) VALUES ('facts', $1, 'pages', $2, 'default')`,
          [String(unfencedId), String(srcAId)],
        );
      }, TEST_WRITE_ATTRIBUTION));

      const snapA = await engine.readPageSnapshot(SOURCE_A, { sourceId: 'default' });
      await submitPageMutation(ctx, {
        operation: 'delete_page',
        params: { slug: SOURCE_A, purge: true, request_id: randomUUID(), expected_revision: snapA!.revision },
      });

      // 1) Unfenced derived fact about SOURCE_A was expired and tombstoned.
      const liveUnfenced = await engine.executeRaw<{ id: number }>(`SELECT id FROM facts WHERE id = $1 AND expired_at IS NULL`, [unfencedId]);
      expect(liveUnfenced.length).toBe(0);
      const unfencedPurges = await engine.executeRaw<{ subject: string }>(
        `SELECT subject FROM fact_purges WHERE source_id = 'default' AND fact_hash = gbrain_fact_fingerprint($1)`,
        [UNFENCED_ABOUT_CLAIM],
      );
      expect(unfencedPurges.length).toBeGreaterThan(0);

      // 2) Unstripped multi-input row did NOT receive :scrubbed in needs_rederive, so an unrelated edit to TARGET_B does not resurrect it.
      const [nrUnstripped] = await engine.executeRaw<{ reason: string }>(
        `SELECT reason FROM needs_rederive WHERE derived_table = 'facts' AND derived_id = $1`,
        [String(fUnstripped!.id)],
      );
      expect(nrUnstripped?.reason).toBeDefined();
      expect(nrUnstripped!.reason.endsWith(':scrubbed')).toBe(false);

      await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
        await tx.executeRaw(`UPDATE pages SET updated_at = now() + interval '5 seconds' WHERE source_id = 'default' AND slug = $1`, [TARGET_B]);
      }, TEST_WRITE_ATTRIBUTION));
      await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });
      const activeUnstripped = await engine.executeRaw<{ id: number }>(
        `SELECT id FROM facts WHERE source_id = 'default' AND source_markdown_slug = $1 AND fact = $2 AND expired_at IS NULL`,
        [TARGET_B, UNSTRIPPED_MULTI_CLAIM],
      );
      expect(activeUnstripped.length).toBe(0);

      // 3) purgeLinesFromDatabase marks SURVIVING_DUP_CLAIM's tombstone partial:true (independent copy alive on MEMBER_PAGE).
      const { purgeLinesFromDatabase } = await import('../src/core/belief/purge-mirror.ts');
      const dbLines = await purgeLinesFromDatabase(engine);
      const pageIntent = dbLines.find(l => l.kind === 'intent' && l.scope === 'page' && l.slug === SOURCE_A);
      expect(pageIntent && pageIntent.kind === 'intent').toBe(true);
      if (pageIntent && pageIntent.kind === 'intent') {
        const [dupHashRow] = await engine.executeRaw<{ h: string }>(`SELECT gbrain_fact_fingerprint($1) AS h`, [SURVIVING_DUP_CLAIM]);
        const [strippedHashRow] = await engine.executeRaw<{ h: string }>(`SELECT gbrain_fact_fingerprint($1) AS h`, [STRIPPED_CLAIM]);
        const dupEntries = pageIntent.facts.filter(f => f.fact_hash === dupHashRow!.h);
        const strippedEntries = pageIntent.facts.filter(f => f.fact_hash === strippedHashRow!.h);
        expect(dupEntries.length).toBeGreaterThan(0);
        expect(dupEntries.every(f => f.partial === true)).toBe(true);
        expect(strippedEntries.length).toBeGreaterThan(0);
        expect(strippedEntries.every(f => !f.partial)).toBe(true);
      }
    }, dbOpts), 120_000);

    test('Review R13: bulk purgeExpired locks unfenced-about targets, delete --purge preserves independent unfenced manual facts about purged slug, managed retention writes NULL request_id tombstones, and purgeLinesFromDatabase excludes soft-deleted copies and scope=fact from partial', async () => {
      // 1) Unmanaged bulk purgeExpired pre-lock discovery locks targets derived from unfenced about-page facts (0 deferrals).
      {
        const { engine, close } = await isolatedSharedSkillsEngine(dbOpts.databaseUrl);
        try {
          const UNFENCED_INPUT = 'Unfenced about-A fact feeding derived fact on target B.';
          const DERIVED_FROM_UNFENCED = 'Derived claim on target B fed by unfenced about-A fact.';
          await engine.putPage(SOURCE_A, { title: 'Q4 Review', type: 'meeting', compiled_truth: 'Notes.', timeline: '', frontmatter: {} }, { sourceId: 'default' });
          await engine.putPage(TARGET_B, {
            title: 'Acme R13',
            type: 'company',
            compiled_truth: pageWithFacts('Acme R13', 'company', 'Body.', [
              fenceRow(1, DERIVED_FROM_UNFENCED, { context: SOURCE_A }),
              fenceRow(2, DIRECT_CLAIM, { context: 'owner note' }),
            ]),
            timeline: '',
            frontmatter: {},
          }, { sourceId: 'default' });
          await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });
          const [ins] = await engine.executeRaw<{ id: number }>(
            `INSERT INTO facts(source_id, entity_slug, source_markdown_slug, fact, visibility, confidence, source)
             VALUES ('default', $1, NULL, $2, 'world', 0.9, 'mcp:remember') RETURNING id`,
            [SOURCE_A, UNFENCED_INPUT],
          );
          const [fDerived] = await factByClaim(engine, TARGET_B, DERIVED_FROM_UNFENCED);
          await engine.executeRaw(
            `INSERT INTO derivation_inputs(derived_table, derived_id, input_table, input_id, source_id) VALUES ('facts', $1, 'facts', $2, 'default')`,
            [String(fDerived!.id), String(ins!.id)],
          );
          await engine.softDeletePage(SOURCE_A, { sourceId: 'default' });
          await engine.executeRaw(`UPDATE pages SET deleted_at = now() - interval '96 hours' WHERE source_id = 'default' AND slug = $1`, [SOURCE_A]);
          const res = await purgeDeletedPagesCoordinated(engine, 72);
          expect(res.count).toBe(1);
          expect(res.deferred ?? 0).toBe(0);
          const pageB = await engine.readPageSnapshot(TARGET_B, { sourceId: 'default' });
          expect(pageB!.page.compiled_truth).not.toContain(DERIVED_FROM_UNFENCED);
          expect(pageB!.page.compiled_truth).toContain(DIRECT_CLAIM);
        } finally {
          await close();
        }
      }

      // 2, 3, 4) Managed brain checks.
      await managedBrain(async ({ engine, ctx }) => {
        const { purgeLinesFromDatabase } = await import('../src/core/belief/purge-mirror.ts');
        const MANUAL_UNFENCED = 'Independent unfenced manual fact about SOURCE_A that survives delete --purge.';
        const RETENTION_DERIVED = 'Derived claim scrubbed by managed retention purge with NULL request_id.';
        const SOFTDEL_DUP = 'Claim whose other copy sits on a soft-deleted page.';
        const RETENTION_SRC = 'meetings/retention-r13-example';
        const SOFTDEL_PAGE = 'memory/members/softdel-r13-example';

        await submitPageMutation(ctx, { operation: 'put_page', params: { slug: SOURCE_A, request_id: randomUUID(), content: pageWithFacts('Q4 A', 'meeting', 'A.', []) } });
        await submitPageMutation(ctx, { operation: 'put_page', params: { slug: RETENTION_SRC, request_id: randomUUID(), content: pageWithFacts('Ret A', 'meeting', 'Ret.', []) } });
        await submitPageMutation(ctx, {
          operation: 'put_page',
          params: {
            slug: SOFTDEL_PAGE,
            request_id: randomUUID(),
            content: pageWithFacts('SoftDel R13', 'person', 'Body.', [fenceRow(1, SOFTDEL_DUP, { context: 'live note' })]),
          },
        });
        await submitPageMutation(ctx, {
          operation: 'put_page',
          params: {
            slug: TARGET_B,
            request_id: randomUUID(),
            content: pageWithFacts('Acme R13', 'company', 'Body.', [
              fenceRow(1, MANUAL_UNFENCED, { context: SOURCE_A }),
              fenceRow(2, RETENTION_DERIVED, { context: RETENTION_SRC }),
              fenceRow(3, SOFTDEL_DUP, { context: SOURCE_A }),
              fenceRow(4, DIRECT_CLAIM, { context: 'owner note' }),
            ]),
          },
        });
        await runExtractFacts(engine, { sourceId: 'default', slugs: [SOFTDEL_PAGE, TARGET_B], deferEmbedding: true });

        const srcAId = await pageId(engine, SOURCE_A);
        const retSrcId = await pageId(engine, RETENTION_SRC);
        const [fManualDerived] = await factByClaim(engine, TARGET_B, MANUAL_UNFENCED);
        const [fRetDerived] = await factByClaim(engine, TARGET_B, RETENTION_DERIVED);
        const [fSoftDelDerived] = await factByClaim(engine, TARGET_B, SOFTDEL_DUP);
        await linkFactToPages(engine, Number(fManualDerived!.id), [srcAId]);
        await linkFactToPages(engine, Number(fRetDerived!.id), [retSrcId]);
        await linkFactToPages(engine, Number(fSoftDelDerived!.id), [srcAId]);

        // Insert an independent live unfenced manual fact about SOURCE_A colliding with MANUAL_UNFENCED + a live write_gate_hold.
        await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
          await tx.executeRaw(
            `INSERT INTO facts(source_id, entity_slug, source_markdown_slug, fact, visibility, confidence, source)
             VALUES ('default', $1, NULL, $2, 'world', 0.9, 'mcp:remember')`,
            [SOURCE_A, MANUAL_UNFENCED],
          );
        }, TEST_WRITE_ATTRIBUTION));
        await engine.executeRaw(
          `INSERT INTO write_gate_holds(kind, source_id, slug, fingerprint, detector_version, tier, payload)
           VALUES ('fact', 'default', $1, gbrain_fact_fingerprint($2), 1, 'untrusted', $3::text::jsonb)`,
          ['companies/other-r13-example', MANUAL_UNFENCED, JSON.stringify({ fact: MANUAL_UNFENCED })],
        );

        // Soft-delete SOFTDEL_PAGE so its copy of SOFTDEL_DUP is NOT a live surviving copy.
        const snapSoft = await engine.readPageSnapshot(SOFTDEL_PAGE, { sourceId: 'default' });
        await submitPageMutation(ctx, { operation: 'delete_page', params: { slug: SOFTDEL_PAGE, purge: false, request_id: randomUUID(), expected_revision: snapSoft!.revision } });

        // Explicit delete --purge of SOURCE_A.
        const snapA = await engine.readPageSnapshot(SOURCE_A, { sourceId: 'default' });
        await submitPageMutation(ctx, { operation: 'delete_page', params: { slug: SOURCE_A, purge: true, request_id: randomUUID(), expected_revision: snapA!.revision } });

        // Surviving unfenced manual fact about SOURCE_A kept its write_gate_hold intact (not source-wide redacted).
        const manualHolds = await engine.executeRaw<{ id: number }>(
          `SELECT id FROM write_gate_holds WHERE source_id = 'default' AND fingerprint = gbrain_fact_fingerprint($1)`,
          [MANUAL_UNFENCED],
        );
        expect(manualHolds.length).toBe(1);

        // Managed retention purge of RETENTION_SRC (retention: true) must write fact_purges.request_id IS NULL.
        const snapRet0 = await engine.readPageSnapshot(RETENTION_SRC, { sourceId: 'default' });
        await submitPageMutation(ctx, { operation: 'delete_page', params: { slug: RETENTION_SRC, purge: false, request_id: randomUUID(), expected_revision: snapRet0!.revision } });
        await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
          await tx.executeRaw(`UPDATE pages SET deleted_at = now() - interval '96 hours' WHERE source_id = 'default' AND slug = $1`, [RETENTION_SRC]);
        }, TEST_WRITE_ATTRIBUTION));
        const managedRetRes = await purgeDeletedPagesCoordinated(engine, 72);
        expect(managedRetRes.count).toBe(1);

        const retPurges = await engine.executeRaw<{ request_id: string | null }>(
          `SELECT request_id::text AS request_id FROM fact_purges WHERE source_id = 'default' AND fact_hash = gbrain_fact_fingerprint($1)`,
          [RETENTION_DERIVED],
        );
        expect(retPurges.length).toBeGreaterThan(0);
        expect(retPurges.every(r => r.request_id === null)).toBe(true);

        // purgeLinesFromDatabase excludes managed retention tombstones (no scope=fact misclassification) and does NOT mark SOFTDEL_DUP partial.
        const dbLines = await purgeLinesFromDatabase(engine);
        expect(dbLines.some(l => l.kind === 'intent' && l.scope === 'fact')).toBe(false);
        const pageIntent = dbLines.find(l => l.kind === 'intent' && l.scope === 'page' && l.slug === SOURCE_A);
        expect(pageIntent && pageIntent.kind === 'intent').toBe(true);
        if (pageIntent && pageIntent.kind === 'intent') {
          const [softHash] = await engine.executeRaw<{ h: string }>(`SELECT gbrain_fact_fingerprint($1) AS h`, [SOFTDEL_DUP]);
          const softEntries = pageIntent.facts.filter(f => f.fact_hash === softHash!.h);
          expect(softEntries.length).toBeGreaterThan(0);
          expect(softEntries.every(f => !f.partial)).toBe(true);
        }
      }, dbOpts);
    }, 180_000);

    if (backend === 'postgres') {
      test('restricted NOBYPASSRLS role without needs_rederive SELECT policy fails closed in extract_facts reconciliation and works once policy is granted', async () => {
        const { engine, close } = await isolatedSharedSkillsEngine(process.env.DATABASE_URL);
        const role = `gb_12022_rls_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
        try {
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
          const [fDerived] = await factByClaim(engine, TARGET_B, DERIVED_CLAIM);
          await engine.executeRaw('UPDATE facts SET expired_at = now() WHERE id = $1', [Number(fDerived!.id)]);
          await engine.executeRaw(
            "INSERT INTO needs_rederive(derived_table, derived_id, source_id, reason) VALUES ('facts', $1, 'default', 'page purge')",
            [String(fDerived!.id)],
          );

          // Rewrite page B with stale DERIVED_CLAIM (renumbered to 11!) plus a brand-new legitimate row.
          const NEW_RLS_CLAIM = 'Acme operates a Tokyo support hub';
          await engine.putPage(TARGET_B, {
            type: 'company',
            title: 'Acme Example',
            compiled_truth: `# Acme Example\n\nOverview.\n\n## Facts\n\n${renderFactsTable([
              fenceRow(11, DERIVED_CLAIM, { context: SOURCE_A }),
              fenceRow(2, DIRECT_CLAIM, { context: 'owner note' }),
              fenceRow(3, NEW_RLS_CLAIM, { context: 'owner note' }),
            ])}`,
            timeline: '',
            frontmatter: {},
          }, { sourceId: 'default' });

          await engine.executeRaw(`CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOBYPASSRLS`);
          await engine.executeRaw(`GRANT USAGE ON SCHEMA public TO ${role}`);
          await engine.executeRaw(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`);
          await engine.executeRaw(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${role}`);
          // Open RLS policies on every table EXCEPT needs_rederive so real runExtractFacts runs end-to-end
          // while needs_rederive stays hidden from the NOBYPASSRLS role until its SELECT policy is added.
          await engine.executeRaw(`DO $$ DECLARE t text; BEGIN
            FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'needs_rederive' LOOP
              EXECUTE format('CREATE POLICY %I ON %I FOR ALL TO %I USING (true) WITH CHECK (true)', '${role}_' || t, t, '${role}');
            END LOOP;
          END $$`);
          await engine.executeRaw('ALTER TABLE needs_rederive ENABLE ROW LEVEL SECURITY');

          // Without a permissive SELECT policy on needs_rederive, real runExtractFacts under SET LOCAL ROLE fails closed:
          // REDERIVE_READABLE_SQL is false and stale DERIVED_CLAIM does NOT resurrect (even renumbered), while NEW_RLS_CLAIM inserts!
          const readableWithout = await engine.transaction(async tx => {
            await tx.executeRaw(`SET LOCAL ROLE ${role}`);
            const [r] = await tx.executeRaw<{ readable: boolean }>(`SELECT ${REDERIVE_READABLE_SQL} AS readable`);
            await runExtractFacts(tx, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });
            return r!.readable;
          });
          expect(readableWithout).toBe(false);
          expect(await liveClaimsOn(engine, TARGET_B)).toEqual([DIRECT_CLAIM, NEW_RLS_CLAIM]);

          // With a permissive SELECT policy on needs_rederive, REDERIVE_READABLE_SQL is true and runExtractFacts keeps DERIVED_CLAIM hidden!
          await engine.executeRaw(`CREATE POLICY ${role}_select ON needs_rederive FOR SELECT TO ${role} USING (true)`);
          const readableWith = await engine.transaction(async tx => {
            await tx.executeRaw(`SET LOCAL ROLE ${role}`);
            const [r] = await tx.executeRaw<{ readable: boolean }>(`SELECT ${REDERIVE_READABLE_SQL} AS readable`);
            await runExtractFacts(tx, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });
            return r!.readable;
          });
          expect(readableWith).toBe(true);
          expect(await liveClaimsOn(engine, TARGET_B)).toEqual([DIRECT_CLAIM, NEW_RLS_CLAIM]);
        } finally {
          await engine.executeRaw(`DO $$ DECLARE r record; BEGIN
            FOR r IN SELECT schemaname, tablename, policyname FROM pg_policies WHERE schemaname = 'public' AND policyname LIKE '${role}_%' LOOP
              EXECUTE format('DROP POLICY IF EXISTS %I ON %I.%I', r.policyname, r.schemaname, r.tablename);
            END LOOP;
          END $$`).catch(() => undefined);
          await engine.executeRaw(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${role}`).catch(() => undefined);
          await engine.executeRaw(`REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM ${role}`).catch(() => undefined);
          await engine.executeRaw(`REVOKE USAGE ON SCHEMA public FROM ${role}`).catch(() => undefined);
          await engine.executeRaw(`DROP ROLE IF EXISTS ${role}`).catch(() => undefined);
          await close();
        }
      }, 120_000);
    }

    test('unmanaged retention purge scrubs same-source derived facts without hiding cross-source lineage or locking keys when no target exists', async () => {
      const { engine, close } = await isolatedSharedSkillsEngine(dbOpts.databaseUrl);
      try {
        const OTHER_SRC = 'open-other-example';
        const CROSS_PAGE = 'notes/cross-derived-example';
        const CROSS_FACT = 'Cross-source derived fact that stays readable to owner after unmanaged retention purge.';
        const NO_DERIVED_PAGE = 'meetings/no-derived-targets-example';
        await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING`, [OTHER_SRC]);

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
          compiled_truth: pageWithFacts('Acme Example', 'company', 'Overview.', [
            fenceRow(1, DERIVED_CLAIM, { context: SOURCE_A }),
            fenceRow(2, DIRECT_CLAIM, { context: 'owner note' }),
          ]),
          timeline: '',
          frontmatter: {},
        }, { sourceId: 'default' });
        await engine.putPage(CROSS_PAGE, {
          type: 'note',
          title: 'Cross Derived',
          compiled_truth: '# Cross Derived\n\nSynthesized across sources.',
          timeline: '',
          frontmatter: {},
        }, { sourceId: OTHER_SRC });
        await runExtractFacts(engine, { sourceId: 'default', slugs: [TARGET_B], deferEmbedding: true });

        const sourceAId = await pageId(engine, SOURCE_A, 'default');
        const crossPageId = await pageId(engine, CROSS_PAGE, OTHER_SRC);
        const [fSame] = await factByClaim(engine, TARGET_B, DERIVED_CLAIM, 'default');
        const [fCross] = await engine.executeRaw<{ id: number }>(
          `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source) VALUES ($1, $2, $3, 'fact', 'world', 'fixture') RETURNING id`,
          [OTHER_SRC, CROSS_PAGE, CROSS_FACT],
        );
        await recordDerivationInputs(engine, { table: 'facts', id: Number(fSame!.id), sourceId: 'default' }, [{ table: 'pages', id: sourceAId }]);
        await engine.executeRaw(
          `INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ('pages', $1, 'pages', $2, $3), ('facts', $4, 'pages', $2, $3)`,
          [String(crossPageId), String(sourceAId), OTHER_SRC, String(fCross!.id)],
        );

        await engine.softDeletePage(SOURCE_A, { sourceId: 'default' });
        const purged = await purgeDeletedPagesCoordinated(engine, 0, { automatic: true });
        expect(purged.slugs).toContain(SOURCE_A);

        // Same-source derived fact is stripped and tombstoned; cross-source page & fact stay untouched (not in needs_rederive).
        const pageB = await engine.getPage(TARGET_B, { sourceId: 'default' });
        expect(pageB!.compiled_truth).not.toContain(DERIVED_CLAIM);
        expect(pageB!.compiled_truth).toContain(DIRECT_CLAIM);
        const crossMarks = await engine.executeRaw<{ derived_table: string; derived_id: string }>(
          `SELECT derived_table, derived_id FROM needs_rederive WHERE source_id = $1`,
          [OTHER_SRC],
        );
        expect(crossMarks).toEqual([]);
        const crossPageAfter = await engine.getPage(CROSS_PAGE, { sourceId: OTHER_SRC });
        expect(crossPageAfter).not.toBeNull();
        expect(crossPageAfter!.deleted_at ?? null).toBeNull();
        const crossFactAfter = await engine.executeRaw<{ expired_at: string | null }>(
          `SELECT expired_at::text AS expired_at FROM facts WHERE id = $1`,
          [fCross!.id],
        );
        expect(crossFactAfter[0]!.expired_at).toBeNull();

        // Expiring a page with zero same-source derived target pages never invokes lockPageKeys.
        await engine.putPage(NO_DERIVED_PAGE, {
          type: 'meeting',
          title: 'No Derived Targets',
          compiled_truth: '# No Derived Targets\n\nStandalone note.',
          timeline: '',
          frontmatter: {},
        }, { sourceId: 'default' });
        await engine.softDeletePage(NO_DERIVED_PAGE, { sourceId: 'default' });
        let lockCalls = 0;
        const origTx = engine.transaction.bind(engine);
        const spyEngine = Object.create(engine) as BrainEngine;
        spyEngine.transaction = (fn) => origTx((tx) => {
          const origLock = tx.lockPageKeys.bind(tx);
          tx.lockPageKeys = (keys) => { lockCalls++; return origLock(keys); };
          return fn(tx);
        });
        const purgedStandalone = await purgeDeletedPagesCoordinated(spyEngine, 0, { automatic: true });
        expect(purgedStandalone.slugs).toContain(NO_DERIVED_PAGE);
        expect(lockCalls).toBe(0);
      } finally {
        await close();
      }
    }, 180_000);
  });
}

describe('#12022 restore replay of page purge scrubs derived target page B (pglite)', () => {
  test('restoring a pre-purge backup replays page purge onto page B fence and blocks extract_facts resurrection', async () => {
    const restoreSource = 'purge-restore-12022';
    const CROSS_ENTITY_OWN_CLAIM = 'Cross-entity meeting claim owned by SOURCE_A about TARGET_B.';
    await withFileBeliefBrain(restoreSource, async fb => {
      await fb.open(async b => {
        await b.put(SOURCE_A, beliefPage({ facts: [CROSS_ENTITY_OWN_CLAIM], prose: 'Confidential Q4 meeting notes.' }));
        await b.put(TARGET_B, beliefPage({ facts: [DERIVED_CLAIM, DIRECT_CLAIM], prose: 'Acme overview.' }));
        const srcId = await pageId(b.engine, SOURCE_A, b.sourceId);
        const [fOwn] = await factByClaim(b.engine, SOURCE_A, CROSS_ENTITY_OWN_CLAIM, b.sourceId);
        await b.engine.transaction(tx => withCoordinatedWrite(tx, [b.sourceId], async () => {
          await tx.executeRaw(`UPDATE facts SET entity_slug = $1 WHERE id = $2`, [TARGET_B, Number(fOwn!.id)]);
        }, TEST_WRITE_ATTRIBUTION));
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

      const { brain: restoredBrain, close } = await openFileBeliefBrain(join(into, '.gbrain', 'brain.pglite'), restoreSource, fb.home);
      try {
        const pageB = await restoredBrain.engine.readPageSnapshot(TARGET_B, { sourceId: restoreSource });
        expect(pageB!.page.compiled_truth).not.toContain(DERIVED_CLAIM);
        expect(pageB!.page.compiled_truth).toContain(DIRECT_CLAIM);
        const restoredChunks = await restoredBrain.engine.executeRaw<{ chunk_text: string }>(
          `SELECT chunk_text FROM content_chunks WHERE page_id = $1`,
          [pageB!.page.id],
        );
        expect(restoredChunks.length).toBeGreaterThan(0);
        expect(restoredChunks.map(c => c.chunk_text).join('\n')).toContain(DIRECT_CLAIM);
        const unredactedOwnBelief = await restoredBrain.engine.executeRaw<{ id: number }>(
          `SELECT id FROM belief_events WHERE source_id = $1 AND claim_fp = gbrain_fact_fingerprint($2) AND (purged = FALSE OR value IS NOT NULL)`,
          [restoreSource, CROSS_ENTITY_OWN_CLAIM],
        );
        expect(unredactedOwnBelief.length).toBe(0);
        expect(restoredChunks.map(c => c.chunk_text).join('\n')).not.toContain(DERIVED_CLAIM);
        await runExtractFacts(restoredBrain.engine, { sourceId: restoreSource, slugs: [TARGET_B], deferEmbedding: true });
        expect(await liveClaimsOn(restoredBrain.engine, TARGET_B, restoreSource)).toEqual([DIRECT_CLAIM]);
      } finally {
        await close();
      }
    });
  }, 300_000);
});
