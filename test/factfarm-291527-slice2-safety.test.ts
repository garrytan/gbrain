/**
 * FACTFARM-291527 / FACTFIX-291558 PR 1 — Safety Lane & Dual-Engine 9-Family Acceptance Matrix
 * (COO 260881674673254400 §1, COO 260883983851515904, Related to #6333).
 *
 * Covers:
 * - FF-9 (P0): duplicate removal (retireDuplicateFact -> expired_at/superseded_by, ZERO fact_withdrawals
 *   tombstone, support provenance preserved) strictly distinct from semantic withdrawal (forget ->
 *   tombstone prevents re-extraction); ambiguous learned_undo on active duplicate clusters or fingerprint
 *   collisions fails closed (local & remote=true without leaking hidden sibling IDs).
 * - FF-8 (P2, paired with FF-9): learning/derive and learning/read collapse active exact duplicates and
 *   apply applySlotEnds so learned agrees with recall.
 * - FF-3 (P0, CINV-1): zero-migration independent support preservation across BOTH two independent pages
 *   and two segmented windows (remove one -> 1 active; remove last -> 0 active; remove second then first ->
 *   0 zombie; reprocessing unchanged windows strictly idempotent; window moves preserved; visibility/trust
 *   strictly tightened on transfer).
 * - FF-6 (P1): #11165 7/7 negative controls across exact-fingerprint write paths (findCaptureDuplicate,
 *   decideSingleFact, publishConversationFacts) AND read paths (collapseFactReads / recall).
 * - FF-7 (P1): dated kind='event' identity preserved across distinct UTC calendar dates (2025 vs 2026)
 *   on write AND read, while same-day repeats still deduplicate.
 * - False-merge boundaries: distinct people, speakers, visibilities, and sources preserved.
 * - Matrix dispositions for FF-1/FF-2 (GBRA-1940 Slice 1) and FF-4/FF-5 (PR 2, zero blanket cosine drop).
 *
 * Dual-engine: PGLite here; real Docker PostgreSQL 16 via test/e2e/factfarm-291527-slice2-safety-postgres.test.ts.
 * Synthetic names only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { publishConversationFacts } from '../src/core/facts/conversation-publication.ts';
import { recordSupportEvidence, writeDerivedFacts } from '../src/core/persistence/derived-facts.ts';
import { maintenanceTransaction } from '../src/core/persistence/attribution.ts';
import { readSupportEvidence } from '../src/core/facts/support-evidence.ts';
import {
  EXPLICIT_DUPLICATE_THRESHOLD, NEAR_DUPLICATE_THRESHOLD,
  findCaptureDuplicate,
} from '../src/core/facts/capture-dedup.ts';
import { decideSingleFact } from '../src/core/facts/single-prepare.ts';
import { checkFactAgainstSaved } from '../src/core/facts/backstop.ts';
import { carryOverDuplicateSupport, retireDuplicateFact } from '../src/core/facts/duplicate-retire.ts';
import { duplicateFactsRepair, findDuplicateFacts } from '../src/core/repair/duplicate-facts.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { reanchorSurvivingSupports } from '../src/core/persistence/derived-facts.ts';
import { moveSlugBindings } from '../src/core/page-state/rename-alias.ts';
import { runPhaseLearningDerive } from '../src/core/learning/derive.ts';
import { readLearned } from '../src/core/learning/read.ts';
import { undoItems } from '../src/core/learning/decide.ts';
import { valueHash } from '../src/core/chronicle/ontology.ts';
import { sourceWindowKey, type SourceWindow } from '../src/core/page-body/derivations.ts';
import { __setChatTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { readDerivedCoverageRowSql } from '../src/core/engine-sql/derived-coverage.ts';
import { markFactsPending, reconcileDueFactsPages } from '../src/core/facts/durable-coverage.ts';
import { makeFactsAbsorbHandler } from '../src/core/minions/handlers/facts-absorb.ts';
import type { MinionJobContext } from '../src/core/minions/types.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import type { AuthInfo, OperationContext } from '../src/core/ops/contract.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { readsUnscopedOnPurpose } from './helpers/reads-unscoped.ts';

const SRC = 'default';
const SRC_B = 'source-b';
const ALICE = 'people/alice-example';
const BOB = 'people/bob-example';
const NORTHWIND = 'companies/northwind-example';
const CONV_SOURCE = 'cli:extract-conversation-facts';

for (const backend of testBackends()) {
  describe(`FACTFARM-291527 Slice 2 Safety & 9-Family Matrix [${backend}]`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;

    beforeAll(async () => {
      if (backend === 'postgres') {
        ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      } else {
        const lite = new PGLiteEngine();
        await lite.connect({});
        await lite.initSchema();
        engine = lite;
        close = () => lite.disconnect();
      }
    }, 120_000);

    afterAll(async () => {
      await close();
    }, 120_000);

    beforeEach(async () => {
      // Ordered DELETE inside a transaction avoids TRUNCATE ... CASCADE's AccessExclusiveLock across 30+ FK tables
      // (preventing PostgreSQL 40P01 AccessExclusiveLock/AccessShareLock deadlocks against autovacuum/ANALYZE under stress).
      await engine.transaction(async tx => {
        for (const table of [
          'learning_items',
          'needs_rederive',
          'fact_withdrawals',
          'fact_purges',
          'derivation_inputs',
          'facts',
          'page_segment_derivations',
          'page_versions',
          'content_chunks',
          'pages',
        ]) {
          await tx.executeRaw(`DELETE FROM ${table}`);
        }
      });
      await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT DO NOTHING`, [SRC_B]);
      await importFromContent(engine, ALICE, '---\ntype: person\ntitle: Alice Example\n---\n\nAlice Example works on engineering.\n', { noEmbed: true, sourceId: SRC });
      await importFromContent(engine, BOB, '---\ntype: person\ntitle: Bob Example\n---\n\nBob Example works on design.\n', { noEmbed: true, sourceId: SRC });
      await importFromContent(engine, NORTHWIND, '---\ntype: company\ntitle: Northwind Example\n---\n\nNorthwind Example is a software company.\n', { noEmbed: true, sourceId: SRC });
    });

    async function seedConversationPage(slug: string, body: string, sourceId = SRC) {
      await importFromContent(engine, slug, `---\ntype: conversation\ntitle: ${slug}\ndate: 2025-03-15\n---\n\n${body}\n`, { noEmbed: true, sourceId });
    }

    async function publishConv(
      sourceId: string,
      slug: string,
      rows: Parameters<typeof publishConversationFacts>[3],
      opts: Parameters<typeof publishConversationFacts>[4],
    ) {
      return writeDerivedFacts(engine, sourceId, slug, tx => publishConversationFacts(tx, sourceId, slug, rows, opts));
    }

    async function activeFactsFor(entitySlug: string, sourceId = SRC) {
      return engine.executeRaw<{ id: number; fact: string; visibility: string; attributed_to: string | null; source_markdown_slug: string | null; row_num: number | null; source_window: unknown; write_origin: unknown; valid_from: string | null; expired_at: string | null; superseded_by: number | null }>(
        `SELECT id::int AS id, fact, visibility, attributed_to, source_markdown_slug, row_num::int AS row_num, source_window, write_origin, valid_from::text AS valid_from, expired_at::text AS expired_at, superseded_by::int AS superseded_by
         FROM facts WHERE source_id=$1 AND entity_slug=$2 AND expired_at IS NULL AND source NOT LIKE '%:audit%' ORDER BY id`,
        [sourceId, entitySlug],
      );
    }

    async function recallActive(entitySlug: string, sourceId = SRC) {
      const res = await dispatchToolCall(engine, 'recall', { entity: entitySlug }, { remote: false, sourceId });
      expect(res.isError).toBeFalsy();
      return JSON.parse((res.content[0] as { text: string }).text) as { facts: Array<{ id: number; fact: string; visibility?: string }> };
    }

    async function tombstoneCount(sourceId = SRC): Promise<number> {
      const [row] = await engine.executeRaw<{ n: string }>(`SELECT count(*)::text AS n FROM fact_withdrawals WHERE source_id=$1`, [sourceId]);
      return Number(row!.n);
    }

    function localCtx(sourceId = SRC): OperationContext {
      return {
        engine,
        remote: false,
        sourceId,
        dryRun: false,
        config: { engine: engine.kind },
        logger: { info() {}, warn() {}, error() {} },
      } as unknown as OperationContext;
    }

    test('FF-9a: learned_undo targeting a fact_id in an active exact-duplicate cluster fails closed instead of wiping 2 -> 0 with a permanent fact_withdrawals tombstone', async () => {
      await seedConversationPage('conversations/ff9-dups', 'Alice prefers TypeScript over JavaScript.');
      const claim = 'Alice prefers TypeScript over JavaScript.';
      const inserted = await engine.insertFacts([
        { entity_slug: ALICE, fact: claim, kind: 'preference', visibility: 'world', source: CONV_SOURCE, source_markdown_slug: 'conversations/ff9-dups', row_num: 1 },
        { entity_slug: ALICE, fact: claim, kind: 'preference', visibility: 'world', source: CONV_SOURCE, source_markdown_slug: 'conversations/ff9-dups', row_num: 2 },
      ], { source_id: SRC });
      expect(inserted.ids).toHaveLength(2);

      await runPhaseLearningDerive(engine, { runId: randomUUID(), dryRun: false });
      const ctx = localCtx();
      const view = await readLearned(engine, ctx, { sourceIds: [SRC], limit: 20 });
      const factItems = view.items.filter(i => i.kind === 'fact_added');
      expect(factItems).toHaveLength(1);

      const decisions = await undoItems(engine, ctx, [SRC], [Number(factItems[0]!.id)], 'cleanup duplicate');
      const remaining = await activeFactsFor(ALICE);
      expect({ status: decisions[0]!.status, activeAfter: remaining.length, tombstones: await tombstoneCount() })
        .toEqual({ status: 'refused', activeAfter: 2, tombstones: 0 });
      expect(decisions[0]!.reason).toMatch(/duplicate/i);
    });

    test('FF-9b: dedicated retireDuplicateFact removes ONLY the surplus row (expired_at + superseded_by), writes ZERO tombstones, and preserves independent support provenance', async () => {
      const claim = 'Alice prefers TypeScript over JavaScript.';
      await seedConversationPage('conversations/ff9-p1', claim);
      await seedConversationPage('conversations/ff9-p2', claim);
      const inserted = await engine.insertFacts([
        { entity_slug: ALICE, fact: claim, kind: 'preference', visibility: 'world', source: CONV_SOURCE, source_markdown_slug: 'conversations/ff9-p1', row_num: 1 },
        { entity_slug: ALICE, fact: claim, kind: 'preference', visibility: 'world', source: CONV_SOURCE, source_markdown_slug: 'conversations/ff9-p2', row_num: 1 },
      ], { source_id: SRC });
      const [id1, id2] = inserted.ids;

      const retired = await retireDuplicateFact(engine, { sourceId: SRC, duplicateId: id2!, survivingId: id1! });
      expect(retired).toEqual({ retired: true, retiredId: id2!, survivingId: id1! });
      expect(await tombstoneCount()).toBe(0);

      const active = await activeFactsFor(ALICE);
      expect(active.map(r => r.id)).toEqual([id1!]);

      const [retiredRow] = await engine.executeRaw<{ expired_at: string | null; superseded_by: number | null }>(
        `SELECT expired_at::text AS expired_at, superseded_by::int AS superseded_by FROM facts WHERE id=$1`, [id2!],
      );
      expect(retiredRow!.expired_at).not.toBeNull();
      expect(retiredRow!.superseded_by).toBe(id1!);

      // Support provenance from conversations/ff9-p2 was preserved on id1: removing claim from ff9-p1 keeps it alive via ff9-p2!
      await publishConv(SRC, 'conversations/ff9-p1', [
        { entity_slug: ALICE, fact: 'Alice attended the morning sync.', kind: 'event', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      expect((await recallActive(ALICE)).facts.some(f => f.fact === claim)).toBe(true);

      // Removing claim from ff9-p2 (last support) now retracts cleanly to 0!
      await publishConv(SRC, 'conversations/ff9-p2', [
        { entity_slug: ALICE, fact: 'Alice closed the sprint board.', kind: 'event', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      expect((await recallActive(ALICE)).facts.some(f => f.fact === claim)).toBe(false);
    });

    test('FF-9c: explicit semantic withdrawal (learned_undo / forget) on a single fact retains full tombstone protection and prevents re-extraction', async () => {
      const claim = 'Alice uses Vim keybindings.';
      await seedConversationPage('conversations/ff9-forget', claim);
      await publishConv(SRC, 'conversations/ff9-forget', [
        { entity_slug: ALICE, fact: claim, kind: 'preference', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });

      await runPhaseLearningDerive(engine, { runId: randomUUID(), dryRun: false });
      const ctx = localCtx();
      const view = await readLearned(engine, ctx, { sourceIds: [SRC], limit: 20 });
      const item = view.items.find(i => i.kind === 'fact_added');
      expect(item).toBeDefined();

      const decisions = await undoItems(engine, ctx, [SRC], [Number(item!.id)], 'user asked to forget');
      expect(decisions[0]!.status).toBe('undone');
      expect(await activeFactsFor(ALICE)).toHaveLength(0);
      expect(await tombstoneCount()).toBe(1);

      // Re-extracting the same conversation MUST NOT resurrect the forgotten claim.
      await publishConv(SRC, 'conversations/ff9-forget', [
        { entity_slug: ALICE, fact: claim, kind: 'preference', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      expect(await activeFactsFor(ALICE)).toHaveLength(0);
    });

    test('FF-9d: retireDuplicateFact and learned_undo fail closed on #11165 fingerprint collisions (-5ms vs 5ms) and distinct-date events', async () => {
      await seedConversationPage('conversations/ff9-collision', 'Clock drift threshold is -5ms and 5ms.');
      const inserted = await engine.insertFacts([
        { entity_slug: NORTHWIND, fact: 'Clock drift threshold is -5ms.', kind: 'fact', visibility: 'world', source: CONV_SOURCE, source_markdown_slug: 'conversations/ff9-collision', row_num: 1 },
        { entity_slug: NORTHWIND, fact: 'Clock drift threshold is 5ms.', kind: 'fact', visibility: 'world', source: CONV_SOURCE, source_markdown_slug: 'conversations/ff9-collision', row_num: 2 },
      ], { source_id: SRC });
      const [negId, posId] = inserted.ids;

      const badRetire = await retireDuplicateFact(engine, { sourceId: SRC, duplicateId: posId!, survivingId: negId! });
      expect(badRetire.retired).toBe(false);
      expect(await activeFactsFor(NORTHWIND)).toHaveLength(2);

      // learned_undo on -5ms must fail closed rather than collaterally expiring 5ms via shared fingerprint!
      await runPhaseLearningDerive(engine, { runId: randomUUID(), dryRun: false });
      const ctx = localCtx();
      const view = await readLearned(engine, ctx, { sourceIds: [SRC], limit: 20 });
      expect(view.items.filter(i => i.kind === 'fact_added')).toHaveLength(2);
      const decisions = await undoItems(engine, ctx, [SRC], [Number(view.items[0]!.id)], 'remove one');
      expect(decisions[0]!.status).toBe('refused');
      expect(await activeFactsFor(NORTHWIND)).toHaveLength(2);
      expect(await tombstoneCount()).toBe(0);
    });

    test('FF-9e (remote=true): non-owner remote learned_undo fails closed on duplicate cluster without leaking hidden sibling fact IDs', async () => {
      await seedConversationPage('conversations/ff9-remote', 'Alice likes green tea.');
      const inserted = await engine.insertFacts([
        { entity_slug: ALICE, fact: 'Alice likes green tea.', kind: 'preference', visibility: 'world', source: CONV_SOURCE, source_markdown_slug: 'conversations/ff9-remote', row_num: 1 },
        { entity_slug: ALICE, fact: 'Alice likes green tea.', kind: 'preference', visibility: 'world', source: CONV_SOURCE, source_markdown_slug: 'conversations/ff9-remote', row_num: 2 },
      ], { source_id: SRC });
      expect(inserted.ids).toHaveLength(2);
      await runPhaseLearningDerive(engine, { runId: randomUUID(), dryRun: false });

      const provider = new GBrainOAuthProvider({
        sql: sqlQueryForEngine(engine),
        transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))),
      });
      const minted = await mintLegacyToken(engine, { name: 'remote-writer', scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: [SRC] });
      await readsUnscopedOnPurpose(engine, minted.id);
      __resetPrivateVisibilityCacheForTests();
      const auth = await provider.verifyAccessToken(minted.token) as unknown as AuthInfo;

      const listRes = await dispatchToolCall(engine, 'learned', { since: '2000-01-01' }, { remote: true, transport: 'http', auth, sourceId: SRC });
      expect(listRes.isError).toBeFalsy();
      const view = JSON.parse((listRes.content[0] as { text: string }).text) as { items: Array<{ id: string; kind: string }> };
      expect(view.items.filter(i => i.kind === 'fact_added')).toHaveLength(1);

      const undoRes = await dispatchToolCall(engine, 'learned_undo', { ids: view.items[0]!.id }, { remote: true, transport: 'http', auth, sourceId: SRC });
      expect(undoRes.isError).toBeFalsy();
      const body = JSON.parse((undoRes.content[0] as { text: string }).text) as { results: Array<{ status: string; reason?: string }> };
      expect(body.results[0]!.status).toBe('refused');
      expect(body.results[0]!.reason).not.toContain('sibling id(s)');
      expect(await activeFactsFor(ALICE)).toHaveLength(2);
      expect(await tombstoneCount()).toBe(0);
    });

    test('FF-8: learning_derive and readLearned collapse exact duplicates (including legacy pre-existing ledger rows) and apply applySlotEnds (STALE-2)', async () => {
      await seedConversationPage('conversations/ff8-dups', 'Alice prefers Rust for CLI tooling.');
      const claim = 'Alice prefers Rust for CLI tooling.';
      const dupIds = await engine.insertFacts([
        { entity_slug: ALICE, fact: claim, kind: 'preference', visibility: 'world', source: CONV_SOURCE, source_markdown_slug: 'conversations/ff8-dups', row_num: 1 },
        { entity_slug: ALICE, fact: claim, kind: 'preference', visibility: 'world', source: CONV_SOURCE, source_markdown_slug: 'conversations/ff8-dups', row_num: 2 },
      ], { source_id: SRC });

      // Seed slotted employer transition (STALE-2): Acme -> Northwind.
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, source_markdown_slug, row_num, valid_from, dimension, value, value_hash, dim_status)
         VALUES
           ($1, $2, 'Alice works at Acme.', 'fact', 'world', $3, 'conversations/ff8-dups', 10, '2026-01-10T10:00:00Z', 'employer', 'Acme', $4, 'active'),
           ($1, $2, 'Alice joined Northwind as staff engineer.', 'fact', 'world', $3, 'conversations/ff8-dups', 11, '2026-09-10T10:00:00Z', 'employer', 'Northwind', $5, 'active')`,
        [SRC, ALICE, CONV_SOURCE, valueHash('Acme'), valueHash('Northwind')],
      );

      await runPhaseLearningDerive(engine, { runId: randomUUID(), dryRun: false });
      const ctx = localCtx();
      const view = await readLearned(engine, ctx, { sourceIds: [SRC], limit: 20 });
      const texts = view.items.filter(i => i.kind === 'fact_added').map(i => i.text);
      expect(texts).toHaveLength(2);
      expect(texts.some(t => t.includes('Alice joined Northwind as staff engineer.'))).toBe(true);
      expect(texts.some(t => t.includes(claim))).toBe(true);
      expect(texts.some(t => t.includes('Alice works at Acme.'))).toBe(false);

      // Simulate legacy pre-existing duplicate learning_items row for dupIds.ids[1] and verify readLearned collapses & stamps both.
      await engine.executeRaw(
        `INSERT INTO learning_items (run_id, source_id, kind, target_table, target_id, subject_slug, subject_source_id)
         VALUES ($1::uuid, $2, 'fact_added', 'facts', $3, $4, $2) ON CONFLICT DO NOTHING`,
        [randomUUID(), SRC, dupIds.ids[0]!, ALICE],
      );
      await engine.executeRaw(
        `INSERT INTO learning_items (run_id, source_id, kind, target_table, target_id, subject_slug, subject_source_id)
         VALUES ($1::uuid, $2, 'fact_added', 'facts', $3, $4, $2) ON CONFLICT DO NOTHING`,
        [randomUUID(), SRC, dupIds.ids[1]!, ALICE],
      );
      const legacyView = await readLearned(engine, ctx, { sourceIds: [SRC], since: new Date('2000-01-01T00:00:00Z'), limit: 20 });
      expect(legacyView.items.filter(i => i.text.includes(claim))).toHaveLength(1);
    });

    test('FF-3 (CINV-1 two-page): removing Page 1 preserves Page 2 active fact; removing Page 2 retracts cleanly; reverse order leaves zero zombies; visibility tightens on transfer', async () => {
      const claim = 'Alice manages the Northwind billing migration.';
      await seedConversationPage('conversations/cinv-page-1', claim);
      await seedConversationPage('conversations/cinv-page-2', claim);

      await publishConv(SRC, 'conversations/cinv-page-1', [
        { entity_slug: ALICE, fact: claim, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      await publishConv(SRC, 'conversations/cinv-page-2', [
        { entity_slug: ALICE, fact: claim, kind: 'fact', visibility: 'private', source: CONV_SOURCE },
      ], { scope: 'full' });

      // #7043 preserved: 1 active DB row while both pages corroborate it.
      expect(await activeFactsFor(ALICE)).toHaveLength(1);
      expect((await recallActive(ALICE)).facts).toHaveLength(1);

      // Remove passage from Page 1 -> Page 2 still supports it, AND visibility tightens world -> private!
      await publishConv(SRC, 'conversations/cinv-page-1', [
        { entity_slug: ALICE, fact: 'Alice attended standup.', kind: 'event', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      const surviving = (await activeFactsFor(ALICE)).filter(f => f.fact === claim);
      expect(surviving).toHaveLength(1);
      expect(surviving[0]!.source_markdown_slug).toBe('conversations/cinv-page-2');
      expect(surviving[0]!.visibility).toBe('private');

      // Remove passage from Page 2 (last support) -> 0 active rows for the claim.
      await publishConv(SRC, 'conversations/cinv-page-2', [
        { entity_slug: ALICE, fact: 'Alice reviewed logs.', kind: 'event', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      expect((await recallActive(ALICE)).facts.some(f => f.fact === claim)).toBe(false);

      // Reverse removal order (remove Page 2 support first, then Page 1) -> zero zombie fact!
      const claim2 = 'Alice owns the release checklist.';
      await publishConv(SRC, 'conversations/cinv-page-1', [
        { entity_slug: ALICE, fact: claim2, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      await publishConv(SRC, 'conversations/cinv-page-2', [
        { entity_slug: ALICE, fact: claim2, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      await publishConv(SRC, 'conversations/cinv-page-2', [
        { entity_slug: ALICE, fact: 'Alice updated the changelog.', kind: 'event', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      expect((await recallActive(ALICE)).facts.some(f => f.fact === claim2)).toBe(true);
      await publishConv(SRC, 'conversations/cinv-page-1', [
        { entity_slug: ALICE, fact: 'Alice archived the sprint notes.', kind: 'event', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      expect((await recallActive(ALICE)).facts.some(f => f.fact === claim2)).toBe(false);
    });

    test('FF-3 (CINV-1 two-window): removing W1 while W2 stays cached preserves active fact; removing W2 retracts; reprocessing unchanged windows is strictly idempotent; window moves preserved', async () => {
      const slug = 'conversations/cinv-two-windows';
      const claim = 'Alice runs the Tuesday triage rotation.';
      await seedConversationPage(slug, `Window 1: ${claim}\n\nWindow 2: ${claim}`);

      const w1: SourceWindow = { occurrence_id: 1, window_ordinal: 0, window_text_sha: 'a'.repeat(64) };
      const w2: SourceWindow = { occurrence_id: 2, window_ordinal: 0, window_text_sha: 'b'.repeat(64) };
      const w2Moved: SourceWindow = { occurrence_id: 3, window_ordinal: 0, window_text_sha: 'b'.repeat(64) };
      const k1 = sourceWindowKey(w1);
      const k2 = sourceWindowKey(w2);
      const k2Moved = sourceWindowKey(w2Moved);

      await publishConv(SRC, slug, [
        { entity_slug: ALICE, fact: claim, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'window', segments: { windows: [w1], moves: [], replace: [k1], live: null, dedup_same_page: true } });

      await publishConv(SRC, slug, [
        { entity_slug: ALICE, fact: claim, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'window', segments: { windows: [w2], moves: [], replace: [k2], live: [k1, k2], dedup_same_page: true } });

      // Reprocessing W2 and W1 unchanged must be strictly idempotent (1 row, same ID, 0 extra rows).
      const initialIds = (await activeFactsFor(ALICE)).map(f => f.id);
      expect(initialIds).toHaveLength(1);
      await publishConv(SRC, slug, [
        { entity_slug: ALICE, fact: claim, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'window', segments: { windows: [w2], moves: [], replace: [k2], live: [k1, k2], dedup_same_page: true } });
      await publishConv(SRC, slug, [
        { entity_slug: ALICE, fact: claim, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'window', segments: { windows: [w1], moves: [], replace: [k1], live: [k1, k2], dedup_same_page: true } });
      expect((await activeFactsFor(ALICE)).map(f => f.id)).toEqual(initialIds);

      // Move W2 -> W2_moved while removing W1 (0 LLM calls on reused W2_moved).
      await publishConv(SRC, slug, [], {
        scope: 'window',
        segments: { windows: [], moves: [{ from: k2, to: w2Moved }], replace: [], live: [k2Moved], dedup_same_page: true },
      });
      expect((await activeFactsFor(ALICE)).map(f => f.id)).toEqual(initialIds);
      expect((await recallActive(ALICE)).facts.filter(f => f.fact === claim)).toHaveLength(1);

      // Remove last surviving window (W2_moved) -> 0 active facts.
      await publishConv(SRC, slug, [], {
        scope: 'window',
        segments: { windows: [], moves: [], replace: [], live: [], dedup_same_page: true },
      });
      expect(await activeFactsFor(ALICE)).toHaveLength(0);
      expect((await recallActive(ALICE)).facts.filter(f => f.fact === claim)).toHaveLength(0);
    });

    test('FF-6 (#11165 negative controls 7/7): exact-fingerprint write AND read paths preserve all 7 discriminator pairs while still deduping genuine repeats', async () => {
      const pairs: Array<[string, string]> = [
        ['The office moved to Lisbon.', 'The office moved to Porto.'],
        ['Deployments run through acme-api.', 'Deployments run through acme-plugin.'],
        ['Production cluster runs v7.1.', 'Production cluster runs v6.1.'],
        ['Config lives in src/App/Config.ts.', 'Config lives in src/app/config.ts.'],
        ['Set cache.enabled in production.', 'Set cache.disabled in production.'],
        ['Clock drift threshold is -5ms.', 'Clock drift threshold is 5ms.'],
        ['Worker enforces retries > 0.', 'Worker enforces retries < 0.'],
      ];

      for (const [idx, [claimA, claimB]] of pairs.entries()) {
        const slugA = `conversations/ff6-a-${idx}`;
        const slugB = `conversations/ff6-b-${idx}`;
        await seedConversationPage(slugA, claimA);
        await seedConversationPage(slugB, claimB);

        const pubA = await publishConv(SRC, slugA, [
          { entity_slug: NORTHWIND, fact: claimA, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
        ], { scope: 'full' });
        expect(pubA.facts_inserted).toBe(1);

        expect(await findCaptureDuplicate(
          { engine, sourceId: SRC, lane: CONV_SOURCE, sessionId: null, anchor: null },
          { fact: claimB, entitySlug: NORTHWIND, visibility: 'world', attributedTo: null },
        )).toBeNull();
        expect((await decideSingleFact(engine, SRC, {
          entity_slug: NORTHWIND, fact: claimB, kind: 'fact', visibility: 'world', attributed_to: null,
        }, null)).status).toBe('inserted');

        const pubB = await publishConv(SRC, slugB, [
          { entity_slug: NORTHWIND, fact: claimB, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
        ], { scope: 'full' });
        expect(pubB.facts_inserted).toBe(1);
        expect(pubB.duplicates_skipped).toBe(0);
      }

      // Both DB and recall (collapseFactReads) keep all 14 facts distinct!
      expect(await activeFactsFor(NORTHWIND)).toHaveLength(14);
      expect((await recallActive(NORTHWIND)).facts).toHaveLength(14);

      // Genuine repeat of the SECOND colliding member ('5ms') still matches '5ms' (multi-row scan past '-5ms').
      const repeat = await decideSingleFact(engine, SRC, {
        entity_slug: NORTHWIND, fact: 'Clock drift threshold is 5ms.', kind: 'fact', visibility: 'world', attributed_to: null,
      }, null);
      expect(repeat.status).toBe('duplicate');
      expect(repeat.candidate?.fact).toBe('Clock drift threshold is 5ms.');
    });

    test('FF-7 (dated event identity): distinct-year kind=event rows (2025-03-15 vs 2026-03-15) stay distinct across DB and recall, while same-day repeats still deduplicate', async () => {
      const claim = 'Northwind completed its annual security audit.';
      await seedConversationPage('conversations/audit-2025', claim);
      await seedConversationPage('conversations/audit-2026', claim);
      await seedConversationPage('conversations/audit-2026-repeat', claim);

      const pub2025 = await publishConv(SRC, 'conversations/audit-2025', [
        { entity_slug: NORTHWIND, fact: claim, kind: 'event', visibility: 'world', source: CONV_SOURCE, valid_from: new Date('2025-03-15T00:00:00Z') },
      ], { scope: 'full' });
      expect(pub2025.facts_inserted).toBe(1);

      const pub2026 = await publishConv(SRC, 'conversations/audit-2026', [
        { entity_slug: NORTHWIND, fact: claim, kind: 'event', visibility: 'world', source: CONV_SOURCE, valid_from: new Date('2026-03-15T00:00:00Z') },
      ], { scope: 'full' });
      expect(pub2026.facts_inserted).toBe(1);
      expect(pub2026.duplicates_skipped).toBe(0);

      // Same-day repeat (2026-03-15) deduplicates onto the 2026 event row (while attaching support!).
      const pub2026Repeat = await publishConv(SRC, 'conversations/audit-2026-repeat', [
        { entity_slug: NORTHWIND, fact: claim, kind: 'event', visibility: 'world', source: CONV_SOURCE, valid_from: new Date('2026-03-15T14:30:00Z') },
      ], { scope: 'full' });
      expect(pub2026Repeat.facts_inserted).toBe(0);
      expect(pub2026Repeat.duplicates_skipped).toBe(1);

      expect(await activeFactsFor(NORTHWIND)).toHaveLength(2);
      expect((await recallActive(NORTHWIND)).facts).toHaveLength(2);
    });

    test('False-merge boundaries & 9-family matrix dispositions: distinct people, speakers, visibilities, sources, and zero blanket cosine threshold change (FF-1/2 GBRA-1940, FF-4/5 PR 2)', async () => {
      // Distinct people (FM-PEOPLE)
      await seedConversationPage('conversations/fm-people', 'Alice and Bob prefer async reviews.');
      await publishConv(SRC, 'conversations/fm-people', [
        { entity_slug: ALICE, fact: 'Prefers asynchronous design reviews.', kind: 'preference', visibility: 'world', source: CONV_SOURCE },
        { entity_slug: BOB, fact: 'Prefers asynchronous design reviews.', kind: 'preference', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      expect(await activeFactsFor(ALICE)).toHaveLength(1);
      expect(await activeFactsFor(BOB)).toHaveLength(1);

      // Distinct speakers (FM-INDEPENDENT-EVIDENCE)
      await seedConversationPage('conversations/fm-speaker', 'Northwind deploys on Tuesdays.');
      await publishConv(SRC, 'conversations/fm-speaker', [
        { entity_slug: NORTHWIND, fact: 'Northwind deploys on Tuesdays.', kind: 'fact', visibility: 'world', attributed_to: 'user', source: CONV_SOURCE },
        { entity_slug: NORTHWIND, fact: 'Northwind deploys on Tuesdays.', kind: 'fact', visibility: 'world', attributed_to: 'assistant', source: CONV_SOURCE },
      ], { scope: 'full' });
      expect(await activeFactsFor(NORTHWIND)).toHaveLength(2);
      expect((await recallActive(NORTHWIND)).facts).toHaveLength(2);

      // Visibility boundary (FM-VISIBILITY): world candidate NEVER dedups against private fact.
      await seedConversationPage('conversations/fm-vis-priv', 'Alice is evaluating Project Cedar.');
      await seedConversationPage('conversations/fm-vis-world', 'Alice is evaluating Project Cedar.');
      await publishConv(SRC, 'conversations/fm-vis-priv', [
        { entity_slug: ALICE, fact: 'Alice is evaluating Project Cedar.', kind: 'fact', visibility: 'private', source: CONV_SOURCE },
      ], { scope: 'full' });
      const worldPub = await publishConv(SRC, 'conversations/fm-vis-world', [
        { entity_slug: ALICE, fact: 'Alice is evaluating Project Cedar.', kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      expect(worldPub.facts_inserted).toBe(1);
      expect(worldPub.duplicates_skipped).toBe(0);

      // Source boundary: independent sources never merge or suppress across source_id.
      await importFromContent(engine, ALICE, '---\ntype: person\ntitle: Alice Example\n---\n\nAlice in source B.\n', { noEmbed: true, sourceId: SRC_B });
      await seedConversationPage('conversations/fm-src-b', 'Prefers asynchronous design reviews.', SRC_B);
      const srcBPub = await publishConv(SRC_B, 'conversations/fm-src-b', [
        { entity_slug: ALICE, fact: 'Prefers asynchronous design reviews.', kind: 'preference', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      expect(srcBPub.facts_inserted).toBe(1);
      expect(await activeFactsFor(ALICE, SRC_B)).toHaveLength(1);

      // FF-5 policy invariant: ZERO blanket cosine similarity-threshold reduction in PR 1 (paraphrase resolution deferred to PR 2).
      expect(EXPLICIT_DUPLICATE_THRESHOLD).toBe(0.95);
      expect(NEAR_DUPLICATE_THRESHOLD).toBe(0.92);
    });

    test('FF-3 concurrency (COO 260892325160349696 / Capy R1 #1): concurrent support additions serialize under FOR UPDATE without lost updates', async () => {
      await seedConversationPage('conversations/conc-p1', 'Alice prefers Rust for parsers.');
      await seedConversationPage('conversations/conc-p2', 'Alice prefers Rust for parsers.');
      await seedConversationPage('conversations/conc-p3', 'Alice prefers Rust for parsers.');
      const claim = 'Alice Example prefers Rust for parsers.';
      await publishConv(SRC, 'conversations/conc-p1', [
        { entity_slug: ALICE, fact: claim, kind: 'preference', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      const [fact] = await activeFactsFor(ALICE);
      expect(fact).toBeDefined();

      // Run two concurrent attributed transactions adding independent page support onto the same fact.
      // On PostgreSQL, tx1 holds the FOR UPDATE lock across an async tick while tx2 races in,
      // proving tx2 blocks and re-reads tx1's committed write_origin instead of overwriting it.
      let releaseTx1!: () => void;
      const tx1Acquired = new Promise<void>(resolve => { releaseTx1 = resolve; });
      let tx1Done!: () => void;
      const holdTx1 = new Promise<void>(resolve => { tx1Done = resolve; });

      const worker1 = maintenanceTransaction(engine, async tx => {
        await recordSupportEvidence(tx, SRC, [{ factId: fact!.id, slug: 'conversations/conc-p2', visibility: 'world' }]);
        releaseTx1();
        await holdTx1;
      });
      await tx1Acquired;
      const worker2 = maintenanceTransaction(engine, async tx => {
        await recordSupportEvidence(tx, SRC, [{ factId: fact!.id, slug: 'conversations/conc-p3', visibility: 'world' }]);
      });
      // Give worker2 time to reach the row lock before worker1 commits.
      await new Promise(resolve => setTimeout(resolve, 60));
      tx1Done();
      await Promise.all([worker1, worker2]);

      const [row] = await engine.executeRaw<{ write_origin: unknown }>(
        `SELECT write_origin FROM facts WHERE source_id = $1 AND id = $2`,
        [SRC, fact!.id],
      );
      const slugs = readSupportEvidence(row?.write_origin).map(e => e.slug).sort();
      expect(slugs).toEqual(['conversations/conc-p2', 'conversations/conc-p3']);

      // Removing primary page + first supporter still keeps the fact alive on the second supporter.
      await publishConv(SRC, 'conversations/conc-p1', [
        { entity_slug: ALICE, fact: 'Alice attended conc-p1 retro.', kind: 'event', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      await publishConv(SRC, 'conversations/conc-p2', [
        { entity_slug: ALICE, fact: 'Alice attended conc-p2 retro.', kind: 'event', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      const surviving = (await activeFactsFor(ALICE)).filter(f => f.fact === claim);
      expect(surviving).toHaveLength(1);
      expect(surviving[0]!.source_markdown_slug).toBe('conversations/conc-p3');
    });

    test('FF-3 withdrawal invariance & attribution boundary (COO 260892325160349696): withdrawal cannot be reversed by reanchoring and unattributed writes fail closed', async () => {
      // Sub-case A: explicit forget withdraws the fact -> re-extracting Page 1 leaves it withdrawn.
      await seedConversationPage('conversations/wd-a1', 'Alice prefers dark mode.');
      await seedConversationPage('conversations/wd-a2', 'Alice prefers dark mode.');
      const claimA = 'Alice Example prefers dark mode.';
      await publishConv(SRC, 'conversations/wd-a1', [
        { entity_slug: ALICE, fact: claimA, kind: 'preference', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      await publishConv(SRC, 'conversations/wd-a2', [
        { entity_slug: ALICE, fact: claimA, kind: 'preference', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      const [factA] = await activeFactsFor(ALICE);
      expect(factA).toBeDefined();

      const forgotRes = await dispatchToolCall(engine, 'forget_fact', { id: factA!.id, reason: 'no longer true' }, { remote: false, sourceId: SRC });
      expect(forgotRes.isError).toBeFalsy();
      // Re-extracting Page 1 runs reanchorSurvivingSupports; it must NEVER revive or un-expire factA.
      await publishConv(SRC, 'conversations/wd-a1', [
        { entity_slug: ALICE, fact: 'Alice updated wd-a1 notes.', kind: 'event', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      expect((await activeFactsFor(ALICE)).filter(f => f.fact === claimA)).toHaveLength(0);
      expect((await recallActive(ALICE)).facts.filter(f => f.fact === claimA)).toHaveLength(0);
      const tombA = await engine.executeRaw<{ fact_hash: string }>(
        `SELECT fact_hash FROM fact_withdrawals WHERE source_id = $1 AND fact_hash = gbrain_fact_fingerprint($2)`,
        [SRC, claimA],
      );
      expect(tombA.length).toBeGreaterThanOrEqual(1);

      // Sub-case B: active fact on Page 1 with surviving Page 2 support, where a withdrawal tombstone
      // already covers the target page -> reanchoring refuses transfer and Page 1's clear retires it.
      await seedConversationPage('conversations/wd-b1', 'Bob prefers morning standups.');
      await seedConversationPage('conversations/wd-b2', 'Bob prefers morning standups.');
      const claimB = 'Bob Example prefers morning standups.';
      await publishConv(SRC, 'conversations/wd-b1', [
        { entity_slug: BOB, fact: claimB, kind: 'preference', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      await publishConv(SRC, 'conversations/wd-b2', [
        { entity_slug: BOB, fact: claimB, kind: 'preference', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      // Seed a target-page-scoped withdrawal tombstone for conversations/wd-b2.
      await engine.executeRaw(
        `INSERT INTO fact_withdrawals (source_id, subject, fact_hash, visibility)
         VALUES ($1, $2, gbrain_fact_fingerprint($3), 'world')`,
        [SRC, 'conversations/wd-b2', claimB],
      );
      await publishConv(SRC, 'conversations/wd-b1', [
        { entity_slug: BOB, fact: 'Bob updated wd-b1 notes.', kind: 'event', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      expect((await activeFactsFor(BOB)).filter(f => f.fact === claimB)).toHaveLength(0);

      // Sub-case C: unattributed direct call to recordSupportEvidence fails closed.
      await seedConversationPage('conversations/wd-c1', 'Northwind uses Postgres.');
      await publishConv(SRC, 'conversations/wd-c1', [
        { entity_slug: NORTHWIND, fact: 'Northwind Example uses Postgres.', kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      const [factC] = await activeFactsFor(NORTHWIND);
      await expect(engine.transaction(tx =>
        recordSupportEvidence(tx, SRC, [{ factId: factC!.id, slug: 'conversations/wd-c2', visibility: 'world' }]),
      )).rejects.toThrow(/writer_coordinator_required|attributed persistence transaction/i);
    });

    test('FF-3 derivation_inputs transfer (Capy R1 #2): soft-deleting retired page keeps transferred fact visible in recall', async () => {
      await seedConversationPage('conversations/di-p1', 'Northwind supports SSO.');
      await seedConversationPage('conversations/di-p2', 'Northwind supports SSO.');
      const claim = 'Northwind Example supports SSO.';
      await publishConv(SRC, 'conversations/di-p1', [
        { entity_slug: NORTHWIND, fact: claim, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      await publishConv(SRC, 'conversations/di-p2', [
        { entity_slug: NORTHWIND, fact: claim, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      const [original] = await activeFactsFor(NORTHWIND);
      expect(original!.source_markdown_slug).toBe('conversations/di-p1');

      // Re-extract Page 1 without claim -> ownership & derivation_inputs transfer to Page 2.
      await publishConv(SRC, 'conversations/di-p1', [
        { entity_slug: NORTHWIND, fact: 'Northwind archived di-p1.', kind: 'event', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      const transferred = (await activeFactsFor(NORTHWIND)).filter(f => f.fact === claim);
      expect(transferred).toHaveLength(1);
      expect(transferred[0]!.id).toBe(original!.id);
      expect(transferred[0]!.source_markdown_slug).toBe('conversations/di-p2');

      // Soft-delete retired Page 1: transferred fact MUST remain recallable.
      await engine.softDeletePage('conversations/di-p1', { sourceId: SRC });
      const recallAfterP1Delete = await recallActive(NORTHWIND);
      expect(recallAfterP1Delete.facts.map(f => f.fact)).toContain(claim);

      // Soft-delete surviving owner Page 2: transferred fact MUST now be hidden.
      await engine.softDeletePage('conversations/di-p2', { sourceId: SRC });
      const recallAfterP2Delete = await recallActive(NORTHWIND);
      expect(recallAfterP2Delete.facts.map(f => f.fact)).not.toContain(claim);
    });

    test('FF-8 pagination & slot recurrence (Capy R1 #3 & #4): discarded duplicates do not starve later facts and Acme -> Northwind -> Acme surfaces current recurrence', async () => {
      const now = new Date();
      const dupClaim = 'Alice Example prefers Go.';
      const uniqueClaim = 'Alice Example prefers TypeScript.';
      const ins = async (entity: string, factText: string, opts?: { dimension?: string; value?: string; validFrom?: string }) => {
        const [row] = await engine.executeRaw<{ id: number | string }>(
          `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, dimension, value, value_hash, dim_status, valid_from)
           VALUES ($1, $2, $3, 'fact', 'world', $4, $5, $6, $7, $8, $9::timestamptz) RETURNING id`,
          [SRC, entity, factText, CONV_SOURCE, opts?.dimension ?? null, opts?.value ?? null, opts?.value ? valueHash(opts.value) : null, opts?.dimension ? 'active' : null, opts?.validFrom ?? null],
        );
        return Number(row!.id);
      };
      // Insert 1 initial fact, derive so it is already in learning_items, then insert 4 duplicates
      // followed by 1 fresh unique fact and derive with maxPerKind=2.
      await ins(ALICE, dupClaim);
      await runPhaseLearningDerive(engine, { runId: randomUUID(), dryRun: false, now });

      for (let i = 0; i < 4; i++) await ins(ALICE, dupClaim);
      const uniqueId = await ins(ALICE, uniqueClaim);
      const res = await runPhaseLearningDerive(engine, { runId: randomUUID(), dryRun: false, now, maxPerKind: 2 });
      expect((res.details as { truncated?: string[] })?.truncated).toEqual([]);
      const uniqueRows = await engine.executeRaw<{ target_id: number | string }>(
        `SELECT target_id FROM learning_items WHERE target_table = 'facts' AND target_id = $1`,
        [uniqueId],
      );
      expect(uniqueRows).toHaveLength(1);

      // Slot recurrence: Acme (Jan 1, kept) -> Northwind (Jan 2) -> Acme (Jan 3, new candidate).
      const acme1 = await ins(BOB, 'Bob Example works at Acme.', {
        dimension: 'employer',
        value: 'Acme',
        validFrom: new Date(now.getTime() - 3 * 86_400_000).toISOString(),
      });
      await runPhaseLearningDerive(engine, { runId: randomUUID(), dryRun: false, now });
      await engine.executeRaw(`UPDATE learning_items SET state = 'kept' WHERE target_table = 'facts' AND target_id = $1`, [acme1]);

      await ins(BOB, 'Bob Example joined Northwind.', {
        dimension: 'employer',
        value: 'Northwind',
        validFrom: new Date(now.getTime() - 2 * 86_400_000).toISOString(),
      });
      const acme2 = await ins(BOB, 'Bob Example works at Acme.', {
        dimension: 'employer',
        value: 'Acme',
        validFrom: new Date(now.getTime() - 86_400_000).toISOString(),
      });
      await runPhaseLearningDerive(engine, { runId: randomUUID(), dryRun: false, now });
      const acme2Ledger = await engine.executeRaw<{ target_id: number | string }>(
        `SELECT target_id FROM learning_items WHERE target_table = 'facts' AND target_id = $1`,
        [acme2],
      );
      expect(acme2Ledger).toHaveLength(1);
    });

    test('RT-1 (incremental segment move ordering & displaced-window support): moving w2->w3 while retiring w1 and displacing destination window both preserve corroborated facts', async () => {
      const slug = 'conversations/rt1-seg-moves';
      await seedConversationPage(slug, 'Segment move ordering test.');
      const w1: SourceWindow = { occurrence_id: 1, window_ordinal: 0, window_text_sha: '1'.repeat(64) };
      const w2: SourceWindow = { occurrence_id: 1, window_ordinal: 1, window_text_sha: '2'.repeat(64) };
      const w3: SourceWindow = { occurrence_id: 1, window_ordinal: 2, window_text_sha: '3'.repeat(64) };

      // Case A: Fact anchored at w1, corroborated at w2. Publication moves w2 -> w3 AND replaces w1.
      const claimA = 'Alice Example uses Rust for build scripts.';
      await publishConv(SRC, slug, [
        { entity_slug: ALICE, fact: claimA, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'window', segments: { replace: [], live: null, moves: [], windows: [w1], dedup_same_page: true } });
      await publishConv(SRC, slug, [
        { entity_slug: ALICE, fact: claimA, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'window', segments: { replace: [], live: null, moves: [], windows: [w2], dedup_same_page: true } });

      await publishConv(SRC, slug, [
        { entity_slug: ALICE, fact: 'Alice updated w1 text.', kind: 'event', visibility: 'world', source: CONV_SOURCE },
      ], {
        scope: 'window',
        segments: {
          replace: [sourceWindowKey(w1)],
          live: [sourceWindowKey(w1), sourceWindowKey(w3)],
          moves: [{ from: sourceWindowKey(w2), to: w3 }],
          windows: [w1],
          dedup_same_page: true,
        },
      });
      const survivingA = (await activeFactsFor(ALICE)).filter(f => f.fact === claimA);
      expect(survivingA).toHaveLength(1);
      expect(survivingA[0]!.source_window).toEqual(w3);

      // Case B: Fact anchored at w2 (displaced destination!), corroborated at w1. Publication moves w1 -> w2.
      const slugB = 'conversations/rt1-displaced';
      await seedConversationPage(slugB, 'Displaced window test.');
      const claimB = 'Bob Example runs nightly backups.';
      await publishConv(SRC, slugB, [
        { entity_slug: BOB, fact: claimB, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'window', segments: { replace: [], live: null, moves: [], windows: [w2], dedup_same_page: true } });
      await publishConv(SRC, slugB, [
        { entity_slug: BOB, fact: claimB, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'window', segments: { replace: [], live: null, moves: [], windows: [w1], dedup_same_page: true } });

      // Move w1 -> w2 (w2 is overwritten/displaced by moveSourceWindows): claimB transfers to w1 then moves to w2!
      await publishConv(SRC, slugB, [], {
        scope: 'window',
        segments: {
          replace: [],
          live: [sourceWindowKey(w2)],
          moves: [{ from: sourceWindowKey(w1), to: w2 }],
          windows: [],
          dedup_same_page: true,
        },
      });
      const survivingB = (await activeFactsFor(BOB)).filter(f => f.fact === claimB);
      expect(survivingB).toHaveLength(1);
      expect(survivingB[0]!.source_window).toEqual(w2);
    });

    test('RT-2 (remote write_origin redaction): get_write_attribution strips support_evidence on remote reads while preserving it locally', async () => {
      await seedConversationPage('conversations/rt2-world', 'Alice uses Vim.');
      await seedConversationPage('conversations/rt2-secret-private', 'Alice uses Vim.');
      const claim = 'Alice Example edits code in Vim.';
      await publishConv(SRC, 'conversations/rt2-world', [
        { entity_slug: ALICE, fact: claim, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      await publishConv(SRC, 'conversations/rt2-secret-private', [
        { entity_slug: ALICE, fact: claim, kind: 'fact', visibility: 'private', source: CONV_SOURCE },
      ], { scope: 'full' });
      const [fact] = await activeFactsFor(ALICE);
      expect(fact).toBeDefined();

      // Local admin sees support_evidence.
      const localRes = await dispatchToolCall(engine, 'get_write_attribution', { slug: ALICE, fact: fact!.id }, { remote: false, sourceId: SRC });
      expect(localRes.isError).toBeFalsy();
      const localJson = JSON.parse(localRes.content[0]!.text) as { write_origin?: Record<string, unknown> | null };
      expect(Array.isArray(localJson.write_origin?.support_evidence)).toBe(true);

      // Remote admin MUST NOT see support_evidence or any private page slug inside write_origin.
      const provider = new GBrainOAuthProvider({
        sql: sqlQueryForEngine(engine),
        transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))),
      });
      const minted = await mintLegacyToken(engine, { name: 'remote-admin-rt2', scopes: ['read', 'write', 'admin'], takesHolders: ['world'], sourceGrant: [SRC] });
      await readsUnscopedOnPurpose(engine, minted.id);
      __resetPrivateVisibilityCacheForTests();
      const auth = await provider.verifyAccessToken(minted.token) as unknown as AuthInfo;
      const remoteRes = await dispatchToolCall(engine, 'get_write_attribution', { slug: ALICE, fact: fact!.id }, { remote: true, sourceId: SRC, auth });
      expect(remoteRes.isError).toBeFalsy();
      expect(remoteRes.content[0]!.text).not.toContain('rt2-secret-private');
      const remoteJson = JSON.parse(remoteRes.content[0]!.text) as { write_origin?: Record<string, unknown> | null };
      expect(remoteJson.write_origin?.support_evidence).toBeUndefined();
    });

    test('RT-3 & RT-4 (same-page visibility narrowing + fact_purges & unbackedEntitySql pre-checks): re-anchoring narrows same-page visibility, skips purged private targets without aborting, and honors unbacked-entity withdrawals', async () => {
      // RT-3: Same-page window re-anchor from world w1 onto private w2 narrows visibility to private.
      const slug = 'conversations/rt3-same-vis';
      await seedConversationPage(slug, 'Same page visibility test.');
      const w1: SourceWindow = { occurrence_id: 2, window_ordinal: 0, window_text_sha: '4'.repeat(64) };
      const w2: SourceWindow = { occurrence_id: 2, window_ordinal: 1, window_text_sha: '5'.repeat(64) };
      const claimV = 'Alice Example keeps keys in a hardware vault.';
      await publishConv(SRC, slug, [
        { entity_slug: ALICE, fact: claimV, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'window', segments: { replace: [], live: null, moves: [], windows: [w1], dedup_same_page: true } });
      await publishConv(SRC, slug, [
        { entity_slug: ALICE, fact: claimV, kind: 'fact', visibility: 'private', source: CONV_SOURCE },
      ], { scope: 'window', segments: { replace: [], live: null, moves: [], windows: [w2], dedup_same_page: true } });
      // Retire w1 -> must move to w2 AND narrow visibility from world to private!
      await publishConv(SRC, slug, [], {
        scope: 'window',
        segments: { replace: [sourceWindowKey(w1)], live: [sourceWindowKey(w2)], moves: [], windows: [], dedup_same_page: true },
      });
      const movedV = (await activeFactsFor(ALICE)).filter(f => f.fact === claimV);
      expect(movedV).toHaveLength(1);
      expect(movedV[0]!.visibility).toBe('private');
      expect(movedV[0]!.source_window).toEqual(w2);

      // RT-4A: fact_purges on private visibility skips purged private P2 and falls through to clean world P3 without throwing P0001.
      await seedConversationPage('conversations/rt4-p1', 'Bob loves climbing.');
      await seedConversationPage('conversations/rt4-p2', 'Bob loves climbing.');
      await seedConversationPage('conversations/rt4-p3', 'Bob loves climbing.');
      const claimP = 'Bob Example goes rock climbing on weekends.';
      await publishConv(SRC, 'conversations/rt4-p1', [
        { entity_slug: BOB, fact: claimP, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      await publishConv(SRC, 'conversations/rt4-p2', [
        { entity_slug: BOB, fact: claimP, kind: 'fact', visibility: 'private', source: CONV_SOURCE },
      ], { scope: 'full' });
      await publishConv(SRC, 'conversations/rt4-p3', [
        { entity_slug: BOB, fact: claimP, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      await engine.executeRaw(
        `INSERT INTO fact_purges (source_id, visibility, subject, fact_hash, actor, reason)
         VALUES ($1, 'private', $2, gbrain_fact_fingerprint($3), 'local:test', 'test purge')`,
        [SRC, BOB, claimP],
      );
      await publishConv(SRC, 'conversations/rt4-p1', [
        { entity_slug: BOB, fact: 'Bob updated rt4-p1.', kind: 'event', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      const survivingP = (await activeFactsFor(BOB)).filter(f => f.fact === claimP);
      expect(survivingP).toHaveLength(1);
      expect(survivingP[0]!.source_markdown_slug).toBe('conversations/rt4-p3');
      expect(survivingP[0]!.visibility).toBe('world');

      // RT-4B: unbacked entity withdrawal under another subject blocks re-anchor cleanly.
      const unbackedEntity = 'ghost-unbacked-example';
      await seedConversationPage('conversations/rt4-u1', 'Ghost likes espresso.');
      await seedConversationPage('conversations/rt4-u2', 'Ghost likes espresso.');
      const claimU = 'Ghost Example drinks espresso daily.';
      await publishConv(SRC, 'conversations/rt4-u1', [
        { entity_slug: unbackedEntity, fact: claimU, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      await publishConv(SRC, 'conversations/rt4-u2', [
        { entity_slug: unbackedEntity, fact: claimU, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      await engine.executeRaw(
        `INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash)
         VALUES ($1, 'world', 'companies/other-subject-example', gbrain_fact_fingerprint($2))`,
        [SRC, claimU],
      );
      await publishConv(SRC, 'conversations/rt4-u1', [
        { entity_slug: ALICE, fact: 'Alice updated rt4-u1.', kind: 'event', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      const survivingU = await engine.executeRaw<{ id: number }>(
        `SELECT id FROM facts WHERE source_id = $1 AND fact = $2 AND expired_at IS NULL AND superseded_by IS NULL`,
        [SRC, claimU],
      );
      expect(survivingU).toHaveLength(0);
    });

    test('RT-6 (page soft-delete, explicit page purge, and retention purge preserve corroborated multi-page facts)', async () => {
      // Sub-case A: delete_page soft-delete transfers corroborated fact to P2 immediately.
      await seedConversationPage('conversations/rt6-sd-1', 'Alice owns a sailboat.');
      await seedConversationPage('conversations/rt6-sd-2', 'Alice owns a sailboat.');
      const claimSD = 'Alice Example sails a sloop on weekends.';
      await publishConv(SRC, 'conversations/rt6-sd-1', [
        { entity_slug: ALICE, fact: claimSD, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      await publishConv(SRC, 'conversations/rt6-sd-2', [
        { entity_slug: ALICE, fact: claimSD, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });

      const sdRes = await dispatchToolCall(engine, 'delete_page', { slug: 'conversations/rt6-sd-1', force: true }, { remote: false, sourceId: SRC });
      expect(sdRes.isError).toBeFalsy();
      const afterSD = (await activeFactsFor(ALICE)).filter(f => f.fact === claimSD);
      expect(afterSD).toHaveLength(1);
      expect(afterSD[0]!.source_markdown_slug).toBe('conversations/rt6-sd-2');
      expect((await recallActive(ALICE)).facts.map(f => f.fact)).toContain(claimSD);

      // Sub-case B: explicit delete_page --purge transfers corroborated fact to P2 without false fact_purges tombstone,
      // while deleting and tombstoning uncorroborated P1-only facts and scrubbing P1 from other rows' support_evidence.
      await seedConversationPage('conversations/rt6-pg-1', 'Bob plays cello and chess.');
      await seedConversationPage('conversations/rt6-pg-2', 'Bob plays cello.');
      const sharedClaim = 'Bob Example plays cello in a quartet.';
      const soloClaim = 'Bob Example won a local chess tournament.';
      const p2OwnedClaim = 'Bob Example teaches music theory.';
      await publishConv(SRC, 'conversations/rt6-pg-1', [
        { entity_slug: BOB, fact: sharedClaim, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
        { entity_slug: BOB, fact: soloClaim, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      await publishConv(SRC, 'conversations/rt6-pg-2', [
        { entity_slug: BOB, fact: sharedClaim, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
        { entity_slug: BOB, fact: p2OwnedClaim, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      // Also attach rt6-pg-1 as secondary support on p2OwnedClaim to verify purge scrubs stale support slugs.
      const p2Owned = (await activeFactsFor(BOB)).find(f => f.fact === p2OwnedClaim)!;
      await maintenanceTransaction(engine, tx =>
        recordSupportEvidence(tx, SRC, [{ factId: p2Owned.id, slug: 'conversations/rt6-pg-1', visibility: 'world' }]));

      const purgeRes = await dispatchToolCall(engine, 'delete_page', { slug: 'conversations/rt6-pg-1', purge: true, force: true }, { remote: false, sourceId: SRC });
      expect(purgeRes.isError).toBeFalsy();
      const bobActive = await activeFactsFor(BOB);
      expect(bobActive.filter(f => f.fact === sharedClaim).map(f => f.source_markdown_slug)).toEqual(['conversations/rt6-pg-2']);
      expect(bobActive.filter(f => f.fact === soloClaim)).toHaveLength(0);
      const purgesForShared = await engine.executeRaw<{ fact_hash: string }>(
        `SELECT fact_hash FROM fact_purges WHERE source_id = $1 AND fact_hash = gbrain_fact_fingerprint($2)`,
        [SRC, sharedClaim],
      );
      expect(purgesForShared).toHaveLength(0);
      const purgesForSolo = await engine.executeRaw<{ fact_hash: string }>(
        `SELECT fact_hash FROM fact_purges WHERE source_id = $1 AND fact_hash = gbrain_fact_fingerprint($2)`,
        [SRC, soloClaim],
      );
      expect(purgesForSolo.length).toBeGreaterThanOrEqual(1);
      const p2OwnedAfter = (await activeFactsFor(BOB)).find(f => f.id === p2Owned.id)!;
      expect(readSupportEvidence(p2OwnedAfter.write_origin).map(s => s.slug)).not.toContain('conversations/rt6-pg-1');

      // Sub-case C: retention purge (purgeDeletedPagesCoordinated) rescues corroborated facts on pre-existing soft-deleted pages.
      await seedConversationPage('conversations/rt6-ret-1', 'Northwind operates in Denver.');
      await seedConversationPage('conversations/rt6-ret-2', 'Northwind operates in Denver.');
      const retClaim = 'Northwind Example operates a hub in Denver.';
      await publishConv(SRC, 'conversations/rt6-ret-1', [
        { entity_slug: NORTHWIND, fact: retClaim, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      await publishConv(SRC, 'conversations/rt6-ret-2', [
        { entity_slug: NORTHWIND, fact: retClaim, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      // Simulate legacy raw soft-delete aged > 72h so rt6-ret-1 still holds the fact until retention purge runs.
      await engine.softDeletePage('conversations/rt6-ret-1', { sourceId: SRC });
      await engine.executeRaw(
        `UPDATE pages SET deleted_at = now() - interval '96 hours' WHERE source_id = $1 AND slug = $2`,
        [SRC, 'conversations/rt6-ret-1'],
      );
      await purgeDeletedPagesCoordinated(engine, 72, { allowBulkPurge: true });
      const retActive = (await activeFactsFor(NORTHWIND)).filter(f => f.fact === retClaim);
      expect(retActive).toHaveLength(1);
      expect(retActive[0]!.source_markdown_slug).toBe('conversations/rt6-ret-2');
      expect((await recallActive(NORTHWIND)).facts.map(f => f.fact)).toContain(retClaim);
    });

    test('RT-7 & repair integration: cosine fallback blocks #11165 exact-vetoed & distinct-day events, backstop/remember pass valid_from, and repair duplicate-facts skips unsafe collisions while carrying support', async () => {
      const model = 'openai:text-embedding-3-large';
      const dims = 1536;
      await engine.setConfig('facts.supersession_thresholds', JSON.stringify({ [`${model}@${dims}`]: 0.90 }));
      const nearSameVec = (cos: number) => {
        const v = new Float32Array(dims);
        v[0] = cos;
        v[1] = Math.sqrt(Math.max(0, 1 - cos * cos));
        return v;
      };

      // 1. Exact-vetoed #11165 pair MUST NOT fall through to cosine supersession in decideSingleFact.
      await engine.insertFact({
        fact: 'Temp dropped to -5 C',
        kind: 'fact',
        entity_slug: ALICE,
        visibility: 'world',
        source: 'user-manual',
        embedding: nearSameVec(1),
        embedding_model: model,
      }, { source_id: SRC });
      const signDec = await decideSingleFact(
        engine,
        SRC,
        { fact: 'Temp dropped to 5 C', kind: 'fact', visibility: 'world', entity_slug: ALICE },
        nearSameVec(0.99),
        model,
        'user-manual',
      );
      expect(signDec.status).toBe('inserted');

      // 2. Distinct-day kind='event' MUST NOT supersede by cosine in decideSingleFact OR checkFactAgainstSaved.
      await engine.insertFact({
        fact: 'Alice Example hosted quarterly demo',
        kind: 'event',
        entity_slug: ALICE,
        visibility: 'world',
        source: 'sync:import',
        valid_from: new Date('2025-03-15T10:00:00Z'),
        embedding: nearSameVec(1),
        embedding_model: model,
      }, { source_id: SRC });
      const evCosine = await decideSingleFact(
        engine,
        SRC,
        { fact: 'Alice Example hosted quarterly demo', kind: 'event', visibility: 'world', entity_slug: ALICE, valid_from: '2026-03-15T10:00:00Z' },
        nearSameVec(0.99),
        model,
        'sync:import',
      );
      expect(evCosine.status).toBe('inserted');
      const bsCheck = await checkFactAgainstSaved(
        engine,
        SRC,
        {
          fact: 'Alice Example hosted quarterly demo',
          kind: 'event',
          visibility: 'world',
          entity_slug: ALICE,
          valid_from: new Date('2026-03-15T10:00:00Z'),
          embedding: nearSameVec(0.99),
          embedding_model: model,
        },
        { source: 'sync:import' },
      );
      expect(bsCheck.verdict).toBe('new');

      // 3. Managed remember passes valid_from through memory-prepare/memory-mutations so distinct-day events stay distinct.
      const r1 = await dispatchToolCall(engine, 'remember', {
        fact: 'Bob Example attended summit',
        kind: 'event',
        entity: BOB,
        visibility: 'world',
        provenance: 'user-manual',
        content_origin: 'user_said',
        valid_from: '2025-04-01T12:00:00Z',
      }, { remote: false, sourceId: SRC });
      const r2 = await dispatchToolCall(engine, 'remember', {
        fact: 'Bob Example attended summit',
        kind: 'event',
        entity: BOB,
        visibility: 'world',
        provenance: 'user-manual',
        content_origin: 'user_said',
        valid_from: '2026-04-01T12:00:00Z',
      }, { remote: false, sourceId: SRC });
      expect(r1.isError).toBeFalsy();
      expect(r2.isError).toBeFalsy();
      const summitRows = (await activeFactsFor(BOB)).filter(f => f.fact === 'Bob Example attended summit');
      expect(summitRows).toHaveLength(2);

      // 4. repair/duplicate-facts (findDuplicateFacts + apply) ignores #11165 & distinct-day event pairs,
      // while collapsing genuine duplicate rows AND carrying over retiring provenance onto the survivor!
      await seedConversationPage('conversations/rep-1', 'Northwind uses Go.');
      await seedConversationPage('conversations/rep-2', 'Northwind uses Go.');
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, source_markdown_slug)
         VALUES
           ($1, $2, 'Latency changed by -5 ms', 'fact', 'world', $3, 'conversations/rep-1'),
           ($1, $2, 'Latency changed by 5 ms', 'fact', 'world', $3, 'conversations/rep-2'),
           ($1, $2, 'Northwind Example uses Go.', 'fact', 'world', $3, 'conversations/rep-1'),
           ($1, $2, 'Northwind Example uses Go.', 'fact', 'world', $3, 'conversations/rep-2')`,
        [SRC, NORTHWIND, CONV_SOURCE],
      );
      const groups = await findDuplicateFacts(engine, [SRC]);
      const claimsInGroups = groups.map(g => g.claim);
      expect(claimsInGroups).not.toContain('Latency changed by 5 ms');
      expect(claimsInGroups).not.toContain('Latency changed by -5 ms');
      expect(claimsInGroups).not.toContain('Bob Example attended summit');
      const goGroup = groups.find(g => g.claim === 'Northwind Example uses Go.');
      expect(goGroup).toBeDefined();
      expect(goGroup!.retire).toHaveLength(1);

      const scope = { brain_id: 'test-brain', source_ids: [SRC] };
      const preview = await duplicateFactsRepair.plan(engine, scope, null, { apply: false });
      expect(preview.preview_hash).toBeTruthy();
      const applyPlan = await duplicateFactsRepair.plan(engine, scope, null, { apply: true, expect: preview.preview_hash });
      expect(applyPlan.items.length).toBeGreaterThanOrEqual(1);
      const repairCtx = {
        engine,
        dryRun: false,
        sourceId: SRC,
        sourceIds: [SRC],
        remote: false,
        config: {},
      } as unknown as Parameters<typeof duplicateFactsRepair.apply>[0];
      for (const entry of applyPlan.items) {
        const outcome = await duplicateFactsRepair.apply(repairCtx, entry);
        expect(typeof outcome === 'object' && outcome !== null && outcome.applied).toBe(true);
        expect(typeof outcome === 'object' && outcome !== null && outcome.outcome).toBe('superseded');
      }
      const goSurvivors = (await activeFactsFor(NORTHWIND)).filter(f => f.fact === 'Northwind Example uses Go.');
      expect(goSurvivors).toHaveLength(1);
      const carriedSlugs = [
        goSurvivors[0]!.source_markdown_slug,
        ...readSupportEvidence(goSurvivors[0]!.write_origin).map(s => s.slug),
      ];
      expect(carriedSlugs).toContain('conversations/rep-1');
      expect(carriedSlugs).toContain('conversations/rep-2');
    });

    test('RT-5 (concurrency & deadlock freedom): parallel cross-page reanchors onto same target page avoid 23505 collisions and reversed-ID carryOver/recordSupport never deadlocks', async () => {
      await seedConversationPage('conversations/rt5-src-1', 'Alice ships weekly.');
      await seedConversationPage('conversations/rt5-src-2', 'Bob ships daily.');
      await seedConversationPage('conversations/rt5-target', 'Shared target.');

      const c1 = 'Alice Example ships weekly releases.';
      const c2 = 'Bob Example ships daily builds.';
      await publishConv(SRC, 'conversations/rt5-src-1', [
        { entity_slug: ALICE, fact: c1, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      await publishConv(SRC, 'conversations/rt5-src-2', [
        { entity_slug: BOB, fact: c2, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      await publishConv(SRC, 'conversations/rt5-target', [
        { entity_slug: ALICE, fact: c1, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
        { entity_slug: BOB, fact: c2, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });

      // Concurrently re-anchor both c1 (from rt5-src-1) and c2 (from rt5-src-2) onto the SAME rt5-target page!
      await Promise.all([
        maintenanceTransaction(engine, tx => reanchorSurvivingSupports(tx, SRC, 'conversations/rt5-src-1', { mode: 'full' })),
        maintenanceTransaction(engine, tx => reanchorSurvivingSupports(tx, SRC, 'conversations/rt5-src-2', { mode: 'full' })),
      ]);

      const aRow = (await activeFactsFor(ALICE)).find(f => f.fact === c1);
      const bRow = (await activeFactsFor(BOB)).find(f => f.fact === c2);
      expect(aRow?.source_markdown_slug).toBe('conversations/rt5-target');
      expect(bRow?.source_markdown_slug).toBe('conversations/rt5-target');
      expect(aRow?.row_num).not.toBe(bRow?.row_num);

      // Reversed-ID concurrent carryOverDuplicateSupport + recordSupportEvidence stays deadlock-free.
      const [fLow, fHigh] = [aRow!.id, bRow!.id].sort((a, b) => a - b) as [number, number];
      await Promise.all([
        maintenanceTransaction(engine, tx => carryOverDuplicateSupport(tx, SRC, fLow, [fHigh])),
        maintenanceTransaction(engine, tx => recordSupportEvidence(tx, SRC, [
          { factId: fHigh, slug: 'conversations/rt5-extra-1', visibility: 'world' },
          { factId: fLow, slug: 'conversations/rt5-extra-2', visibility: 'world' },
        ])),
      ]);
      const lowAfter = (await engine.executeRaw<{ write_origin: unknown }>('SELECT write_origin FROM facts WHERE id = $1', [fLow]))[0];
      expect(readSupportEvidence(lowAfter?.write_origin).map(s => s.slug)).toContain('conversations/rt5-extra-2');
    });

    test('P2-RT-1 & P2-RT-2: retention purge preserves downstream derived facts referencing rescued F1, and activeUnlinkedCopy honors #11165 and distinct-day event guards', async () => {
      // P2-RT-1: soft-deleted page A owns corroborated F1 (live support on C) AND downstream derived fact F2
      // depends on facts:<F1> via derivation_inputs. Retention purge must re-anchor F1 BEFORE walking
      // readReferencedPageDerivationInputs/derivedRowsFrom so F2 stays active with zero false fact_purges.
      await seedConversationPage('conversations/p2-rt1-a', 'Northwind supports passkeys.');
      await seedConversationPage('conversations/p2-rt1-c', 'Northwind supports passkeys.');
      const f1Claim = 'Northwind Example supports passkeys.';
      await publishConv(SRC, 'conversations/p2-rt1-a', [
        { entity_slug: NORTHWIND, fact: f1Claim, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      await publishConv(SRC, 'conversations/p2-rt1-c', [
        { entity_slug: NORTHWIND, fact: f1Claim, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      const f1 = (await activeFactsFor(NORTHWIND)).find(f => f.fact === f1Claim)!;
      expect(f1.source_markdown_slug).toBe('conversations/p2-rt1-a');

      // Seed downstream derived fact F2 on NORTHWIND depending on facts:<f1.id>.
      const f2Claim = 'Northwind Example uses passwordless auth.';
      const f2Inserted = await engine.insertFact({
        fact: f2Claim,
        kind: 'fact',
        entity_slug: NORTHWIND,
        visibility: 'world',
        source: 'synthesis:derived',
      }, { source_id: SRC });
      await engine.executeRaw(
        `UPDATE facts SET source_markdown_slug = $1 WHERE id = $2`,
        [NORTHWIND, f2Inserted.id],
      );
      await engine.executeRaw(
        `INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id)
         VALUES ('facts', $1, 'facts', $2) ON CONFLICT DO NOTHING`,
        [String(f2Inserted.id), String(f1.id)],
      );

      // Raw legacy soft-delete aged > 72h on page A, then run retention purge.
      await engine.softDeletePage('conversations/p2-rt1-a', { sourceId: SRC });
      await engine.executeRaw(
        `UPDATE pages SET deleted_at = now() - interval '96 hours' WHERE source_id = $1 AND slug = $2`,
        [SRC, 'conversations/p2-rt1-a'],
      );
      await purgeDeletedPagesCoordinated(engine, 72, { allowBulkPurge: true });

      const nwActive = await activeFactsFor(NORTHWIND);
      expect(nwActive.find(f => f.id === f1.id)?.source_markdown_slug).toBe('conversations/p2-rt1-c');
      expect(nwActive.find(f => f.id === f2Inserted.id)?.expired_at).toBeNull();
      const falsePurges = await engine.executeRaw<{ fact_hash: string }>(
        `SELECT fact_hash FROM fact_purges WHERE source_id = $1 AND fact_hash = gbrain_fact_fingerprint($2)`,
        [SRC, f2Claim],
      );
      expect(falsePurges).toHaveLength(0);

      // P2-RT-2: coexisting unlinked #11165 pair (-5ms vs 5ms) and distinct-day events ->
      // linking the older claim onto an entity MUST NOT supersede the contrasting/newer unlinked row.
      const uNeg = await dispatchToolCall(engine, 'remember', {
        fact: 'Offset changed by -5ms',
        kind: 'fact',
        visibility: 'world',
        provenance: 'user-manual',
        content_origin: 'user_said',
        infer_entity: false,
      }, { remote: false, sourceId: SRC });
      const uPos = await dispatchToolCall(engine, 'remember', {
        fact: 'Offset changed by 5ms',
        kind: 'fact',
        visibility: 'world',
        provenance: 'user-manual',
        content_origin: 'user_said',
        infer_entity: false,
      }, { remote: false, sourceId: SRC });
      expect(uNeg.isError).toBeFalsy();
      expect(uPos.isError).toBeFalsy();
      const uNegId = Number((JSON.parse(uNeg.content[0]!.text) as { id: string }).id);
      const uPosId = Number((JSON.parse(uPos.content[0]!.text) as { id: string }).id);
      expect(uPosId).not.toBe(uNegId);

      // Now link the OLDER negative claim onto ALICE -> MUST link uNegId, keeping uPosId active!
      const linkedNeg = await dispatchToolCall(engine, 'remember', {
        fact: 'Offset changed by -5ms',
        kind: 'fact',
        entity: ALICE,
        visibility: 'world',
        provenance: 'user-manual',
        content_origin: 'user_said',
      }, { remote: false, sourceId: SRC });
      expect(linkedNeg.isError).toBeFalsy();
      const linkedBody = JSON.parse(linkedNeg.content[0]!.text) as { superseded_fact_id?: string };
      expect(Number(linkedBody.superseded_fact_id)).toBe(uNegId);
      const posStillActive = await engine.executeRaw<{ id: number | string; expired_at: unknown }>(
        `SELECT id, expired_at FROM facts WHERE id = $1`,
        [uPosId],
      );
      expect(posStillActive[0]?.expired_at).toBeNull();

      // Distinct-day unlinked events: linking 2025 event onto BOB MUST NOT supersede 2026 unlinked event!
      const ev25 = await dispatchToolCall(engine, 'remember', {
        fact: 'Annual offsite held in Tahoe',
        kind: 'event',
        visibility: 'world',
        provenance: 'user-manual',
        content_origin: 'user_said',
        valid_from: '2025-06-15T12:00:00Z',
        infer_entity: false,
      }, { remote: false, sourceId: SRC });
      const ev26 = await dispatchToolCall(engine, 'remember', {
        fact: 'Annual offsite held in Tahoe',
        kind: 'event',
        visibility: 'world',
        provenance: 'user-manual',
        content_origin: 'user_said',
        valid_from: '2026-06-15T12:00:00Z',
        infer_entity: false,
      }, { remote: false, sourceId: SRC });
      const ev25Id = Number((JSON.parse(ev25.content[0]!.text) as { id: string }).id);
      const ev26Id = Number((JSON.parse(ev26.content[0]!.text) as { id: string }).id);
      expect(ev26Id).not.toBe(ev25Id);
      const linkedEv25 = await dispatchToolCall(engine, 'remember', {
        fact: 'Annual offsite held in Tahoe',
        kind: 'event',
        entity: BOB,
        visibility: 'world',
        provenance: 'user-manual',
        content_origin: 'user_said',
        valid_from: '2025-06-15T12:00:00Z',
      }, { remote: false, sourceId: SRC });
      expect(linkedEv25.isError).toBeFalsy();
      const linkedEvBody = JSON.parse(linkedEv25.content[0]!.text) as { superseded_fact_id?: string };
      expect(Number(linkedEvBody.superseded_fact_id)).toBe(ev25Id);
      const ev26StillActive = await engine.executeRaw<{ id: number | string; expired_at: unknown }>(
        `SELECT id, expired_at FROM facts WHERE id = $1`,
        [ev26Id],
      );
      expect(ev26StillActive[0]?.expired_at).toBeNull();
    });

    test('P3-SB-1 (displaced segment move prunes stale support_evidence on cross-page fact so retracting primary anchor leaves 0 zombie rows)', async () => {
      await seedConversationPage('conversations/p3-sb1-a', 'Alice mentors founders.');
      await seedConversationPage('conversations/p3-sb1-b', 'Window 1 unrelated. Window 2 corroboration.');
      const claim = 'Alice Example mentors seed founders weekly.';
      const unrelated = 'Bob Example organizes quarterly demo days.';
      const w1: SourceWindow = { occurrence_id: 1, window_ordinal: 0, window_text_sha: 'a'.repeat(64) };
      const w2: SourceWindow = { occurrence_id: 1, window_ordinal: 1, window_text_sha: 'b'.repeat(64) };

      // 1. Publish claim on page A (primary anchor).
      await publishConv(SRC, 'conversations/p3-sb1-a', [
        { entity_slug: ALICE, fact: claim, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });

      // 2. Publish unrelated on page B at w1, and claim on page B at w2 (adds { slug: p3-sb1-b, window: w2 } to page A's fact).
      await publishConv(SRC, 'conversations/p3-sb1-b', [
        { entity_slug: BOB, fact: unrelated, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
        { entity_slug: ALICE, fact: claim, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], {
        scope: 'full',
        segments: {
          windows: [w1, w2],
          moves: [],
          replace: [sourceWindowKey(w1), sourceWindowKey(w2)],
          live: [sourceWindowKey(w1), sourceWindowKey(w2)],
          dedup_same_page: false,
        },
      });
      const beforeMove = (await activeFactsFor(ALICE)).find(f => f.fact === claim)!;
      expect(readSupportEvidence(beforeMove.write_origin).some(e => e.slug === 'conversations/p3-sb1-b' && e.window && sourceWindowKey(e.window) === sourceWindowKey(w2))).toBe(true);

      // 3. Move w1 -> w2 on page B with live: [w2], replace: [] (displacing old w2).
      await publishConv(SRC, 'conversations/p3-sb1-b', [], {
        scope: 'full',
        segments: {
          windows: [],
          moves: [{ from: sourceWindowKey(w1), to: w2 }],
          replace: [],
          live: [sourceWindowKey(w2)],
          dedup_same_page: false,
        },
      });

      // Stale { slug: p3-sb1-b, window: w2 } support MUST already be pruned.
      const afterMove = (await activeFactsFor(ALICE)).find(f => f.fact === claim)!;
      expect(readSupportEvidence(afterMove.write_origin).filter(e => e.slug === 'conversations/p3-sb1-b')).toHaveLength(0);

      // 4. Retract claim from page A -> MUST retract to 0 active rows (no zombie resurrection onto p3-sb1-b@w2).
      await publishConv(SRC, 'conversations/p3-sb1-a', [
        { entity_slug: ALICE, fact: 'Alice Example writes weekly memos.', kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      expect((await activeFactsFor(ALICE)).filter(f => f.fact === claim)).toHaveLength(0);
    });

    test('P3-RT-1 (reanchorSurvivingSupports and findSurvivingMultiInputFactIds exclude quarantined and needs_rederive pages)', async () => {
      // Sub-case A: explicit delete_page --purge MUST NOT escape erasure onto a quarantined or needs_rederive support page.
      await seedConversationPage('conversations/p3-rt1-a', 'Alice confidential project details.');
      await seedConversationPage('conversations/p3-rt1-q', 'Quarantined corroboration page.');
      await seedConversationPage('conversations/p3-rt1-nr', 'Needs-rederive corroboration page.');
      const claimQ = 'Alice Example negotiated confidential deal Q7.';
      const claimNR = 'Alice Example negotiated confidential deal NR9.';

      await publishConv(SRC, 'conversations/p3-rt1-a', [
        { entity_slug: ALICE, fact: claimQ, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
        { entity_slug: ALICE, fact: claimNR, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      await publishConv(SRC, 'conversations/p3-rt1-q', [
        { entity_slug: ALICE, fact: claimQ, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      await publishConv(SRC, 'conversations/p3-rt1-nr', [
        { entity_slug: ALICE, fact: claimNR, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });

      // Mark p3-rt1-q as quarantined and p3-rt1-nr as needs_rederive.
      await engine.executeRaw(
        `UPDATE pages SET frontmatter = COALESCE(frontmatter, '{}'::jsonb) || jsonb_build_object('quarantine', jsonb_build_object('reason', 'test'))
          WHERE source_id = $1 AND slug = $2`,
        [SRC, 'conversations/p3-rt1-q'],
      );
      const [nrPage] = await engine.executeRaw<{ id: number | string }>(
        `SELECT id FROM pages WHERE source_id = $1 AND slug = $2`,
        [SRC, 'conversations/p3-rt1-nr'],
      );
      await engine.executeRaw(
        `INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason)
         VALUES ('pages', $1, $2, 'page purge') ON CONFLICT DO NOTHING`,
        [String(nrPage!.id), SRC],
      );

      // Derived fact on NORTHWIND derived from p3-rt1-a, with support_evidence naming ONLY quarantined p3-rt1-q.
      const derivedClaimQ = 'Northwind Example referenced confidential deal Q7.';
      const [pageARow] = await engine.executeRaw<{ id: number | string }>(
        `SELECT id FROM pages WHERE source_id = $1 AND slug = $2`,
        [SRC, 'conversations/p3-rt1-a'],
      );
      const derivedIns = await engine.insertFact({
        entity_slug: NORTHWIND,
        fact: derivedClaimQ,
        kind: 'fact',
        visibility: 'world',
        source: 'synthesis:derived',
      }, { source_id: SRC });
      await engine.executeRaw(
        `UPDATE facts SET source_markdown_slug = $1 WHERE id = $2`,
        [NORTHWIND, derivedIns.id],
      );
      await engine.executeRaw(
        `UPDATE facts SET write_origin = jsonb_build_object('support_evidence', jsonb_build_array(jsonb_build_object('slug', $2::text, 'visibility', 'world')))
          WHERE id = $1`,
        [derivedIns.id, 'conversations/p3-rt1-q'],
      );
      await engine.executeRaw(
        `INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id)
         VALUES ('facts', $1, 'pages', $2, $3) ON CONFLICT DO NOTHING`,
        [String(derivedIns.id), String(pageARow!.id), SRC],
      );

      const purgeRes = await dispatchToolCall(engine, 'delete_page', {
        slug: 'conversations/p3-rt1-a',
        purge: true,
        force: true,
      }, { remote: false, sourceId: SRC });
      expect(purgeRes.isError).toBeFalsy();

      // Neither claimQ nor claimNR may survive on quarantined/needs_rederive pages, and tombstones MUST be recorded.
      const aliceAfterPurge = await activeFactsFor(ALICE);
      expect(aliceAfterPurge.filter(f => f.fact === claimQ)).toHaveLength(0);
      expect(aliceAfterPurge.filter(f => f.fact === claimNR)).toHaveLength(0);
      const tombQ = await engine.executeRaw<{ fact_hash: string }>(
        `SELECT fact_hash FROM fact_purges WHERE source_id = $1 AND fact_hash = gbrain_fact_fingerprint($2)`,
        [SRC, claimQ],
      );
      const tombNR = await engine.executeRaw<{ fact_hash: string }>(
        `SELECT fact_hash FROM fact_purges WHERE source_id = $1 AND fact_hash = gbrain_fact_fingerprint($2)`,
        [SRC, claimNR],
      );
      const tombDerivedQ = await engine.executeRaw<{ fact_hash: string }>(
        `SELECT fact_hash FROM fact_purges WHERE source_id = $1 AND fact_hash = gbrain_fact_fingerprint($2)`,
        [SRC, derivedClaimQ],
      );
      expect(tombQ.length).toBeGreaterThanOrEqual(1);
      expect(tombNR.length).toBeGreaterThanOrEqual(1);
      expect(tombDerivedQ.length).toBeGreaterThanOrEqual(1);

      // Sub-case B: when supports are [quarantined, needs_rederive, clean], re-anchoring skips hidden targets and selects clean page.
      await seedConversationPage('conversations/p3-rt1-src', 'Bob prefers Rust.');
      await seedConversationPage('conversations/p3-rt1-clean', 'Bob prefers Rust.');
      const multiClaim = 'Bob Example prefers Rust for storage engines.';
      await publishConv(SRC, 'conversations/p3-rt1-src', [
        { entity_slug: BOB, fact: multiClaim, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      const multiFact = (await activeFactsFor(BOB)).find(f => f.fact === multiClaim)!;
      await maintenanceTransaction(engine, tx => recordSupportEvidence(tx, SRC, [
        { factId: multiFact.id, slug: 'conversations/p3-rt1-q', visibility: 'world' },
        { factId: multiFact.id, slug: 'conversations/p3-rt1-nr', visibility: 'world' },
        { factId: multiFact.id, slug: 'conversations/p3-rt1-clean', visibility: 'world' },
      ]));

      const sdRes = await dispatchToolCall(engine, 'delete_page', {
        slug: 'conversations/p3-rt1-src',
        force: true,
      }, { remote: false, sourceId: SRC });
      expect(sdRes.isError).toBeFalsy();
      const afterMulti = (await activeFactsFor(BOB)).filter(f => f.fact === multiClaim);
      expect(afterMulti).toHaveLength(1);
      expect(afterMulti[0]!.source_markdown_slug).toBe('conversations/p3-rt1-clean');
      expect((await recallActive(BOB)).facts.map(f => f.fact)).toContain(multiClaim);
    });

    test('P3-RT-2 (unmanaged purgeExpired leaves support_evidence and fact anchors intact when expired tombstone is deferred)', async () => {
      await seedConversationPage('conversations/p3-rt2-keep', 'Alice builds compilers.');
      await seedConversationPage('conversations/p3-rt2-deferred', 'Alice builds compilers and kayaks.');
      await seedConversationPage('conversations/p3-rt2-other', 'Alice kayaks on Lake Tahoe.');
      const keepClaim = 'Alice Example builds compilers in Rust.';
      const deferredOwnedClaim = 'Alice Example kayaks on Lake Tahoe every August.';

      // keepClaim anchored on p3-rt2-keep, corroborated by p3-rt2-deferred.
      await publishConv(SRC, 'conversations/p3-rt2-keep', [
        { entity_slug: ALICE, fact: keepClaim, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      await publishConv(SRC, 'conversations/p3-rt2-deferred', [
        { entity_slug: ALICE, fact: keepClaim, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
        { entity_slug: ALICE, fact: deferredOwnedClaim, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      await publishConv(SRC, 'conversations/p3-rt2-other', [
        { entity_slug: ALICE, fact: deferredOwnedClaim, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });

      const keepFactBefore = (await activeFactsFor(ALICE)).find(f => f.fact === keepClaim)!;
      expect(readSupportEvidence(keepFactBefore.write_origin).map(s => s.slug)).toContain('conversations/p3-rt2-deferred');

      // Seed >1000 derivation_inputs referencing p3-rt2-deferred so unmanaged purgeExpired defers it with withdrawal_capacity.
      const [defPage] = await engine.executeRaw<{ id: number | string }>(
        `SELECT id FROM pages WHERE source_id = $1 AND slug = $2`,
        [SRC, 'conversations/p3-rt2-deferred'],
      );
      await engine.executeRaw(
        `INSERT INTO derivation_inputs (source_id, derived_table, derived_id, input_table, input_id)
         SELECT $1, 'facts', (800000 + g)::text, 'pages', $2
           FROM generate_series(1, 1005) AS g
         ON CONFLICT DO NOTHING`,
        [SRC, String(defPage!.id)],
      );

      await engine.softDeletePage('conversations/p3-rt2-deferred', { sourceId: SRC });
      await engine.executeRaw(
        `UPDATE pages SET deleted_at = now() - interval '96 hours' WHERE source_id = $1 AND slug = $2`,
        [SRC, 'conversations/p3-rt2-deferred'],
      );

      const purged = await purgeDeletedPagesCoordinated(engine, 72, { allowBulkPurge: true });
      expect(purged.slugs).not.toContain('conversations/p3-rt2-deferred');
      expect(purged.blocked.some(b => b.slug === 'conversations/p3-rt2-deferred' && b.code === 'withdrawal_capacity')).toBe(true);

      // Deferred tombstone stays in pages, AND keepClaim MUST still carry { slug: 'conversations/p3-rt2-deferred' } support!
      const keepFactAfter = (await activeFactsFor(ALICE)).find(f => f.id === keepFactBefore.id)!;
      expect(readSupportEvidence(keepFactAfter.write_origin).map(s => s.slug)).toContain('conversations/p3-rt2-deferred');

      // Deferred tombstone's own fact MUST NOT have been re-anchored onto p3-rt2-other while p3-rt2-deferred remains un-purged!
      const [deferredOwnedAfter] = await engine.executeRaw<{ source_markdown_slug: string | null }>(
        `SELECT source_markdown_slug FROM facts WHERE source_id = $1 AND fact = $2 AND expired_at IS NULL AND superseded_by IS NULL`,
        [SRC, deferredOwnedClaim],
      );
      expect(deferredOwnedAfter?.source_markdown_slug).toBe('conversations/p3-rt2-deferred');
    });

    test('P4-RT-1 (cross-page re-anchor scrubs source_session and context while preserving OWNER_FALLBACK_NOTE so purge never leaks origin slug)', async () => {
      await seedConversationPage('conversations/p4-rt1-secret', 'Secret origin conversation.');
      await seedConversationPage('conversations/p4-rt1-public', 'Public corroborating conversation.');
      const claimWithNote = 'Alice Example launched project Orion.';
      const claimWithExcerpt = 'Alice Example speaks fluent Japanese.';
      const secretSession = `${CONV_SOURCE}:conversations/p4-rt1-secret`;

      await publishConv(SRC, 'conversations/p4-rt1-secret', [
        {
          entity_slug: ALICE,
          fact: claimWithNote,
          kind: 'fact',
          visibility: 'world',
          source: CONV_SOURCE,
          source_session: secretSession,
          context: 'from conversations/p4-rt1-secret segment 2025-03-15T10:00Z..10:05Z; owner bound from speaker_owner',
        },
        {
          entity_slug: ALICE,
          fact: claimWithExcerpt,
          kind: 'fact',
          visibility: 'world',
          source: CONV_SOURCE,
          source_session: secretSession,
          context: 'Confidential origin excerpt from conversations/p4-rt1-secret',
        },
      ], { scope: 'full' });

      await publishConv(SRC, 'conversations/p4-rt1-public', [
        { entity_slug: ALICE, fact: claimWithNote, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
        { entity_slug: ALICE, fact: claimWithExcerpt, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });

      const purgeRes = await dispatchToolCall(engine, 'delete_page', {
        slug: 'conversations/p4-rt1-secret',
        purge: true,
        force: true,
      }, { remote: false, sourceId: SRC });
      expect(purgeRes.isError).toBeFalsy();

      const rows = await engine.executeRaw<{ fact: string; source_markdown_slug: string | null; source_session: string | null; context: string | null }>(
        `SELECT fact, source_markdown_slug, source_session, context FROM facts
          WHERE source_id = $1 AND entity_slug = $2 AND expired_at IS NULL AND superseded_by IS NULL ORDER BY id`,
        [SRC, ALICE],
      );
      const rowNote = rows.find(r => r.fact === claimWithNote);
      const rowExcerpt = rows.find(r => r.fact === claimWithExcerpt);
      expect(rowNote?.source_markdown_slug).toBe('conversations/p4-rt1-public');
      expect(rowNote?.source_session).toBe(`${CONV_SOURCE}:conversations/p4-rt1-public`);
      expect(rowNote?.context).toBe('from conversations/p4-rt1-public — owner bound from speaker_owner');
      expect(rowExcerpt?.source_markdown_slug).toBe('conversations/p4-rt1-public');
      expect(rowExcerpt?.source_session).toBe(`${CONV_SOURCE}:conversations/p4-rt1-public`);
      expect(rowExcerpt?.context).toBe('from conversations/p4-rt1-public');

      const recalled = await dispatchToolCall(engine, 'recall', { entity: ALICE }, { remote: false, sourceId: SRC });
      expect(recalled.isError).toBeFalsy();
      const recalledText = (recalled.content[0] as { text: string }).text;
      expect(recalledText).not.toContain('p4-rt1-secret');
      expect(recalledText).not.toContain('Confidential origin excerpt');
    });

    test('P4-RT-2 (concurrent mutually-supporting deletes and concurrent delete vs re-extraction serialize without 40P01 deadlock or phantom active fact)', async () => {
      // Sub-case A: concurrent soft-delete of mutually supporting pages A and B never deadlocks.
      await seedConversationPage('conversations/p4-rt2-a', 'Mutual A.');
      await seedConversationPage('conversations/p4-rt2-b', 'Mutual B.');
      const claimAB = 'Alice Example co-founded Northwind Labs.';
      const claimBA = 'Bob Example leads platform architecture.';
      await publishConv(SRC, 'conversations/p4-rt2-a', [
        { entity_slug: ALICE, fact: claimAB, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      await publishConv(SRC, 'conversations/p4-rt2-b', [
        { entity_slug: ALICE, fact: claimAB, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
        { entity_slug: BOB, fact: claimBA, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      await publishConv(SRC, 'conversations/p4-rt2-a', [
        { entity_slug: ALICE, fact: claimAB, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
        { entity_slug: BOB, fact: claimBA, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });

      const [delA, delB] = await Promise.all([
        dispatchToolCall(engine, 'delete_page', { slug: 'conversations/p4-rt2-a', force: true }, { remote: false, sourceId: SRC }),
        dispatchToolCall(engine, 'delete_page', { slug: 'conversations/p4-rt2-b', force: true }, { remote: false, sourceId: SRC }),
      ]);
      expect(delA.isError).toBeFalsy();
      expect(delB.isError).toBeFalsy();

      // Sub-case B: concurrent delete_page(A) + publishConversationFacts(B, full) retiring shared claim leaves 0 phantom active facts.
      await seedConversationPage('conversations/p4-rt2-pa', 'Phantom race A.');
      await seedConversationPage('conversations/p4-rt2-pb', 'Phantom race B.');
      const sharedRaceClaim = 'Northwind Example closed series C in Austin.';
      await publishConv(SRC, 'conversations/p4-rt2-pa', [
        { entity_slug: NORTHWIND, fact: sharedRaceClaim, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      await publishConv(SRC, 'conversations/p4-rt2-pb', [
        { entity_slug: NORTHWIND, fact: sharedRaceClaim, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });

      const [delPA, pubPB] = await Promise.all([
        dispatchToolCall(engine, 'delete_page', { slug: 'conversations/p4-rt2-pa', force: true }, { remote: false, sourceId: SRC }),
        publishConv(SRC, 'conversations/p4-rt2-pb', [
          { entity_slug: NORTHWIND, fact: 'Northwind Example moved headquarters to Denver.', kind: 'fact', visibility: 'world', source: CONV_SOURCE },
        ], { scope: 'full' }),
      ]);
      expect(delPA.isError).toBeFalsy();
      expect(pubPB.facts_inserted).toBe(1);
      expect((await recallActive(NORTHWIND)).facts.map(f => f.fact)).not.toContain(sharedRaceClaim);
      const phantomRows = await engine.executeRaw<{ id: number }>(
        `SELECT id FROM facts WHERE source_id = $1 AND fact = $2 AND source_markdown_slug = $3 AND expired_at IS NULL AND superseded_by IS NULL`,
        [SRC, sharedRaceClaim, 'conversations/p4-rt2-pb'],
      );
      expect(phantomRows).toHaveLength(0);
    });

    // P6-OV-1: a purge tombstone on a claim's fingerprint must not refuse support bookkeeping on another active row of that claim.
    async function seedPurgedSiblingClaim(prefix: string, claim: string) {
      const [anchor, corroborating, purgedSibling] = [`conversations/${prefix}-a`, `conversations/${prefix}-b`, `conversations/${prefix}-c`];
      for (const slug of [anchor, corroborating, purgedSibling]) await seedConversationPage(slug, claim);
      const row = (attributed_to: 'user' | 'assistant') => ({ entity_slug: ALICE, fact: claim, kind: 'fact' as const, visibility: 'world' as const, source: CONV_SOURCE, attributed_to });
      await publishConv(SRC, anchor, [row('user')], { scope: 'full' });
      await publishConv(SRC, corroborating, [row('user')], { scope: 'full' });
      await publishConv(SRC, purgedSibling, [row('assistant')], { scope: 'full' });
      expect((await activeFactsFor(ALICE)).filter(f => f.fact === claim).map(f => f.source_markdown_slug)).toEqual([anchor, purgedSibling]);

      const purged = await dispatchToolCall(engine, 'delete_page', { slug: purgedSibling, purge: true, force: true }, { remote: false, sourceId: SRC });
      expect(purged.isError).toBeFalsy();
      const tombstones = await engine.executeRaw<{ fact_hash: string }>(
        `SELECT fact_hash FROM fact_purges WHERE source_id = $1 AND visibility = 'world' AND fact_hash = gbrain_fact_fingerprint($2)`, [SRC, claim]);
      expect(tombstones.length).toBeGreaterThanOrEqual(1);
      const kept = async () => (await activeFactsFor(ALICE)).filter(f => f.fact === claim);
      const before = await kept();
      expect(before.map(f => f.source_markdown_slug)).toEqual([anchor]);
      expect(readSupportEvidence(before[0]!.write_origin).map(s => s.slug)).toEqual([corroborating]);
      return { anchor, corroborating, row, kept };
    }

    test('P6-OV-1a (explicit delete_page --purge of a corroborating page succeeds after a same-fingerprint sibling was purged)', async () => {
      const { anchor, corroborating, kept } = await seedPurgedSiblingClaim('p6-ov1a', 'Alice Example restores vintage radios.');
      const res = await dispatchToolCall(engine, 'delete_page', { slug: corroborating, purge: true, force: true }, { remote: false, sourceId: SRC });
      expect(res.isError).toBeFalsy();
      const pages = await engine.executeRaw(`SELECT id FROM pages WHERE source_id = $1 AND slug = $2`, [SRC, corroborating]);
      expect(pages).toHaveLength(0);
      const after = await kept();
      expect(after.map(f => f.source_markdown_slug)).toEqual([anchor]);
      expect(readSupportEvidence(after[0]!.write_origin)).toEqual([]);
    });

    test('P6-OV-1b (unmanaged bulk retention purge removes every expired page after a same-fingerprint sibling was purged)', async () => {
      const { anchor, corroborating, kept } = await seedPurgedSiblingClaim('p6-ov1b', 'Alice Example repairs antique clocks.');
      const unrelated = 'conversations/p6-ov1b-unrelated';
      await seedConversationPage(unrelated, 'Notes about the weather.');
      for (const slug of [corroborating, unrelated]) await engine.softDeletePage(slug, { sourceId: SRC });
      await engine.executeRaw(
        `UPDATE pages SET deleted_at = now() - interval '96 hours' WHERE source_id = $1 AND slug = ANY($2::text[])`, [SRC, [corroborating, unrelated]]);
      const purged = await purgeDeletedPagesCoordinated(engine, 72, { allowBulkPurge: true });
      expect([...purged.slugs].sort()).toEqual([corroborating, unrelated].sort());
      const pages = await engine.executeRaw(`SELECT id FROM pages WHERE source_id = $1 AND slug = ANY($2::text[])`, [SRC, [corroborating, unrelated]]);
      expect(pages).toHaveLength(0);
      const after = await kept();
      expect(after.map(f => f.source_markdown_slug)).toEqual([anchor]);
      expect(readSupportEvidence(after[0]!.write_origin)).toEqual([]);
    });

    test('P6-OV-1c (re-extracting a corroborating page without the claim, and recording a new corroboration, succeed after a same-fingerprint sibling was purged)', async () => {
      const { anchor, corroborating, row, kept } = await seedPurgedSiblingClaim('p6-ov1c', 'Alice Example keeps bees.');
      const replacement = 'Alice Example grows tomatoes on a balcony.';
      await publishConv(SRC, corroborating, [{ ...row('user'), fact: replacement }], { scope: 'full' });
      const afterPrune = await kept();
      expect(afterPrune.map(f => f.source_markdown_slug)).toEqual([anchor]);
      expect(readSupportEvidence(afterPrune[0]!.write_origin)).toEqual([]);
      expect((await activeFactsFor(ALICE)).filter(f => f.fact === replacement).map(f => f.source_markdown_slug)).toEqual([corroborating]);

      const later = 'conversations/p6-ov1c-d';
      await seedConversationPage(later, 'Alice keeps bees.');
      await publishConv(SRC, later, [row('user')], { scope: 'full' });
      const afterRecord = await kept();
      expect(afterRecord.map(f => f.source_markdown_slug)).toEqual([anchor]);
      expect(readSupportEvidence(afterRecord[0]!.write_origin).map(s => s.slug)).toEqual([later]);
    });

    // P7-OV-3 / P7-OV-5 / P7-OV-6: support follows the page that gave it through delete, restore, rename and purge.
    const P7_CLAIM = 'Alice Example restores vintage radios.';
    const p7Row = { entity_slug: ALICE, fact: P7_CLAIM, kind: 'fact' as const, visibility: 'world' as const, source: CONV_SOURCE };

    async function seedP7(prefix: string, names: readonly string[]) {
      const slugs = names.map(n => `conversations/${prefix}-${n}`);
      for (const slug of slugs) {
        await seedConversationPage(slug, `${P7_CLAIM}\n\nNotes for ${slug}.`);
        await publishConv(SRC, slug, [p7Row], { scope: 'full' });
      }
      return slugs;
    }

    async function pageOp(op: 'delete_page' | 'restore_page', slug: string, params: Record<string, unknown> = {}) {
      const snapshot = op === 'restore_page' ? await engine.readPageSnapshot(slug, { sourceId: SRC, includeDeleted: true }) : null;
      const res = await dispatchToolCall(engine, op, { slug, ...(op === 'delete_page' ? { force: true } : { expected_revision: snapshot!.revision }), ...params }, { remote: false, sourceId: SRC });
      expect({ op, slug, error: res.isError ? res.content[0]!.text : null }).toEqual({ op, slug, error: null });
    }

    async function p7State() {
      const rows = await engine.executeRaw<{ id: number; slug: string | null; write_origin: unknown }>(
        `SELECT id::int AS id, source_markdown_slug AS slug, write_origin FROM facts WHERE source_id = $1 AND fact = $2 AND expired_at IS NULL AND superseded_by IS NULL ORDER BY id`, [SRC, P7_CLAIM]);
      const purges = await engine.executeRaw(`SELECT 1 FROM fact_purges WHERE source_id = $1 AND fact_hash = gbrain_fact_fingerprint($2)`, [SRC, P7_CLAIM]);
      return {
        anchors: rows.map(r => r.slug),
        support: rows.flatMap(r => readSupportEvidence(r.write_origin).map(s => s.slug)).sort(),
        recalled: (await recallActive(ALICE)).facts.filter(f => f.fact === P7_CLAIM).length,
        purged: purges.length > 0,
      };
    }

    test('P7-OV-5a (delete A, restore A, purge B keeps the claim on A; purging A as well then removes it)', async () => {
      const [a, b] = await seedP7('p7-ov5a', ['a', 'b']) as [string, string];
      await pageOp('delete_page', a);
      expect(await p7State()).toEqual({ anchors: [b], support: [a], recalled: 1, purged: false });
      await pageOp('restore_page', a);
      await pageOp('delete_page', b, { purge: true });
      expect(await p7State()).toEqual({ anchors: [a], support: [], recalled: 1, purged: false });
      await pageOp('delete_page', a, { purge: true });
      expect(await p7State()).toEqual({ anchors: [], support: [], recalled: 0, purged: true });
    });

    test('P7-OV-5b (delete A, purge B, restore A brings the claim back)', async () => {
      const [a, b] = await seedP7('p7-ov5b', ['a', 'b']) as [string, string];
      await pageOp('delete_page', a);
      await pageOp('delete_page', b, { purge: true });
      expect(await p7State()).toEqual({ anchors: [a], support: [], recalled: 0, purged: false });
      await pageOp('restore_page', a);
      expect(await p7State()).toEqual({ anchors: [a], support: [], recalled: 1, purged: false });
    });

    test('RECON-1 (automatic facts reconcile of a note restating a supported claim adds no copy, keeps its support, and is not re-queued when support moves)', async () => {
      const [a, b] = await seedP7('recon1', ['a', 'b']) as [string, string];
      const note = 'notes/recon1-alice-example';
      const added = 'Alice Example teaches a weekend soldering class.';
      await importFromContent(engine, note, `---\ntype: note\ntitle: Alice notes\n---\n\n${P7_CLAIM} ${added} Notes kept for the workshop newsletter.\n`, { noEmbed: true, sourceId: SRC });
      await engine.setConfig('facts.extraction_enabled', 'true');
      configureGateway({ chat_model: 'openai:gpt-4o-mini', env: { OPENAI_API_KEY: 'test-key-synthetic' } });
      let calls = 0;
      __setChatTransportForTests(async () => {
        calls++;
        return {
          text: JSON.stringify({ facts: [P7_CLAIM, added].map(fact => ({ entity: ALICE, fact, kind: 'fact', confidence: 0.95, notability: 'high' })) }),
          model: 'gpt-4o-mini', stopReason: 'end', blocks: [], providerId: 'test',
          usage: { input_tokens: 40, output_tokens: 20, cache_read_tokens: 0, cache_creation_tokens: 0 },
        };
      });
      const addedCopies = async () => (await activeFactsFor(ALICE)).filter(f => f.fact === added).length;
      const loseQueueAndReconcile = async () => {
        await engine.executeRaw(`DELETE FROM minion_jobs WHERE name = 'facts-absorb'`);
        const snap = (await engine.readPageSnapshot(note, { sourceId: SRC }))!;
        await markFactsPending(engine, {
          pageId: Number(snap.page.id), revision: snap.revision, compiledTruth: snap.page.compiled_truth, policyHash: null,
          writePolicy: { origin_kind: 'mcp:put_page', notability_filter: 'all', visibility: 'world', remote_write: false },
        });
        await reconcileDueFactsPages(engine, { includeRevisionDrift: true });
        const jobs = await engine.executeRaw<{ id: number; data: Record<string, unknown> }>(`SELECT id, data FROM minion_jobs WHERE name = 'facts-absorb' ORDER BY id`);
        expect(jobs.map(j => j.data.slug)).toEqual([note]);
        await makeFactsAbsorbHandler(engine)({
          id: Number(jobs[0]!.id), name: 'facts-absorb', queue: 'default', data: jobs[0]!.data, attempts_made: 0, max_attempts: 5,
          signal: new AbortController().signal, log: () => {}, progress: async () => {}, updateTokens: async () => {}, heartbeat: async () => {}, spawn: async () => 0,
        } as unknown as MinionJobContext);
        expect((await readDerivedCoverageRowSql(engine, Number(snap.page.id)))!.outcome).toBe('covered_populated');
        await engine.executeRaw(`DELETE FROM minion_jobs WHERE name = 'facts-absorb'`);
      };
      try {
        await loseQueueAndReconcile();
        expect(calls).toBe(1);
        expect(await p7State()).toEqual({ anchors: [a], support: [b], recalled: 1, purged: false });
        expect(await addedCopies()).toBe(1);

        await pageOp('delete_page', a, { purge: true });
        expect(await p7State()).toEqual({ anchors: [b], support: [], recalled: 1, purged: false });
        expect((await reconcileDueFactsPages(engine, { includeRevisionDrift: true })).enqueued).toBe(0);
        expect(calls).toBe(1);

        await importFromContent(engine, note, `---\ntype: note\ntitle: Alice notes\n---\n\n${P7_CLAIM} ${added} Notes revised for the workshop newsletter.\n`, { noEmbed: true, sourceId: SRC });
        await loseQueueAndReconcile();
        expect(calls).toBe(2);
        expect(await p7State()).toEqual({ anchors: [b], support: [], recalled: 1, purged: false });
        expect(await addedCopies()).toBe(1);
      } finally {
        __setChatTransportForTests(null);
        resetGateway();
        await engine.executeRaw(`DELETE FROM config WHERE key = 'facts.extraction_enabled'`);
      }
    });

    test('P7-OV-5c (a third page soft-deleted while the claim moves still counts once restored)', async () => {
      const [a, b, c] = await seedP7('p7-ov5c', ['a', 'b', 'c']) as [string, string, string];
      await pageOp('delete_page', c);
      await pageOp('delete_page', a, { purge: true });
      expect(await p7State()).toEqual({ anchors: [b], support: [c], recalled: 1, purged: false });
      await pageOp('restore_page', c);
      await pageOp('delete_page', b, { purge: true });
      expect(await p7State()).toEqual({ anchors: [c], support: [], recalled: 1, purged: false });
    });

    test('P7-OV-5d (one retention run that purges every supporting page leaves no row behind, in either slug order)', async () => {
      for (const deleteOrder of [[0, 1], [1, 0]] as const) {
        const slugs = await seedP7(`p7-ov5d${deleteOrder[0]}`, ['a', 'b']);
        for (const i of deleteOrder) await pageOp('delete_page', slugs[i]!);
        await engine.executeRaw(`UPDATE pages SET deleted_at = now() - interval '96 hours' WHERE source_id = $1 AND slug = ANY($2::text[])`, [SRC, slugs]);
        const purged = await purgeDeletedPagesCoordinated(engine, 72, { allowBulkPurge: true });
        expect([...purged.slugs].sort()).toEqual([...slugs].sort());
        expect({ ...await p7State(), purged: false }).toEqual({ anchors: [], support: [], recalled: 0, purged: false });
        await engine.executeRaw(`DELETE FROM fact_purges WHERE source_id = $1`, [SRC]);
      }
    });

    test('P7-OV-5e (re-extracting an unchanged page keeps the support of a soft-deleted one, whichever page held the claim)', async () => {
      const [a, b] = await seedP7('p7-ov5e', ['a', 'b']) as [string, string];
      await pageOp('delete_page', a);
      await publishConv(SRC, b, [p7Row], { scope: 'full' });
      expect(await p7State()).toEqual({ anchors: [b], support: [a], recalled: 1, purged: false });
      await pageOp('restore_page', a);
      await pageOp('delete_page', b, { purge: true });
      // B held a copy of its own (expired by the re-extraction), so its explicit purge records a tombstone; A's claim stays.
      expect(await p7State()).toEqual({ anchors: [a], support: [], recalled: 1, purged: true });
    });

    test('P7-OV-5f (re-extracting the live holder never parks a second copy on a soft-deleted page, so purging that page keeps the claim)', async () => {
      const [a, b] = await seedP7('p7-ov5f', ['a', 'b']) as [string, string];
      await pageOp('delete_page', b);
      await publishConv(SRC, a, [p7Row], { scope: 'full' });
      expect(await p7State()).toEqual({ anchors: [a], support: [b], recalled: 1, purged: false });
      await pageOp('delete_page', b, { purge: true });
      await publishConv(SRC, a, [p7Row], { scope: 'full' });
      expect(await p7State()).toEqual({ anchors: [a], support: [], recalled: 1, purged: false });
    });

    test('P7-OV-6 (support follows a renamed page, so an unrelated page reusing the old slug never receives the claim and purging every holder removes it)', async () => {
      const [a, b] = await seedP7('p7-ov6', ['a', 'b']) as [string, string];
      const renamed = 'conversations/p7-ov6-renamed';
      expect(await engine.updateSlug(b, renamed, { sourceId: SRC })).toBe(1);
      expect(await p7State()).toEqual({ anchors: [a], support: [renamed], recalled: 1, purged: false });
      await seedConversationPage(b, 'Unrelated weather notes.');
      await pageOp('delete_page', a, { purge: true });
      expect(await p7State()).toEqual({ anchors: [renamed], support: [], recalled: 1, purged: false });
      await pageOp('delete_page', renamed, { purge: true });
      expect(await p7State()).toEqual({ anchors: [], support: [], recalled: 0, purged: true });
    });

    test('P7-OV-6b (a rename that merges two supporting pages keeps one entry at the narrower visibility)', async () => {
      const [a, b, c] = await seedP7('p7-ov6b', ['a', 'b', 'c']) as [string, string, string];
      await engine.executeRaw(
        `UPDATE facts SET write_origin = jsonb_set(write_origin, '{support_evidence,0,visibility}', '"private"') WHERE source_id = $1 AND fact = $2 AND source_markdown_slug = $3`, [SRC, P7_CLAIM, a]);
      await maintenanceTransaction(engine, tx => moveSlugBindings(tx, SRC, b, c));
      const [row] = await engine.executeRaw<{ write_origin: unknown }>(`SELECT write_origin FROM facts WHERE source_id = $1 AND fact = $2`, [SRC, P7_CLAIM]);
      expect(readSupportEvidence(row!.write_origin)).toEqual([{ slug: c, visibility: 'private' }]);
    });

    test('P7-OV-3 (moving a fact to a less trusted page lowers what was derived from it)', async () => {
      const [a, c] = ['conversations/p7-ov3-a', 'conversations/p7-ov3-c'];
      for (const slug of [a, c]) await seedConversationPage(slug, `${P7_CLAIM}\n\nNotes for ${slug}.`);
      await engine.executeRaw(`UPDATE pages SET trust_tier = 'external_untrusted' WHERE source_id = $1 AND slug = $2`, [SRC, c]);
      for (const slug of [a, c]) await publishConv(SRC, slug, [p7Row], { scope: 'full' });
      const [f1] = (await activeFactsFor(ALICE)).filter(f => f.fact === P7_CLAIM);
      expect(f1!.source_markdown_slug).toBe(a);
      const derived = await engine.insertFact({ fact: 'Alice Example has a workshop.', kind: 'fact', entity_slug: ALICE, visibility: 'world', source: 'synthesis:derived' }, { source_id: SRC });
      await engine.executeRaw(`INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id) VALUES ('facts', $1, 'facts', $2)`, [String(derived.id), String(f1!.id)]);
      const tiers = async () => (await engine.executeRaw<{ id: number; trust_tier: string }>(
        `SELECT id::int AS id, trust_tier FROM facts WHERE id = ANY($1::bigint[]) AND expired_at IS NULL ORDER BY id`, [[f1!.id, derived.id]])).map(r => r.trust_tier);
      expect(await tiers()).toEqual(['unknown', 'unknown']);
      await pageOp('delete_page', a, { purge: true });
      expect(await tiers()).toEqual(['external_untrusted', 'external_untrusted']);
    });

    test('P4-RT-3 (findDuplicateFacts transitive clustering preserves distinct dated kind=event rows when an older undated/fact copy shares the fingerprint)', async () => {
      const claim = 'Alice Example spoke at the annual summit.';
      await seedConversationPage('conversations/p4-rt3-a', 'Summit history.');
      const ins = await engine.insertFacts([
        { entity_slug: ALICE, fact: claim, kind: 'fact', visibility: 'world', source: CONV_SOURCE, source_markdown_slug: 'conversations/p4-rt3-a', row_num: 1, valid_from: null },
        { entity_slug: ALICE, fact: claim, kind: 'event', visibility: 'world', source: CONV_SOURCE, source_markdown_slug: 'conversations/p4-rt3-a', row_num: 2, valid_from: new Date('2025-03-15T12:00:00Z') },
        { entity_slug: ALICE, fact: claim, kind: 'event', visibility: 'world', source: CONV_SOURCE, source_markdown_slug: 'conversations/p4-rt3-a', row_num: 3, valid_from: new Date('2026-03-15T12:00:00Z') },
      ], { source_id: SRC });
      expect(ins.ids).toHaveLength(3);
      const [idUndated, id2025, id2026] = ins.ids;

      const groups = await findDuplicateFacts(engine, [SRC]);
      const retiredIds = groups.flatMap(g => g.retire.map(r => r.id));
      // Older undated/fact row may cluster with at most ONE of the two distinct dated events — NEVER both 2025 and 2026!
      expect(retiredIds.includes(id2025!) && retiredIds.includes(id2026!)).toBe(false);

      const scope = { brain_id: 'test-brain', source_ids: [SRC] };
      const preview = await duplicateFactsRepair.plan(engine, scope, null, { apply: false });
      const applyPlan = await duplicateFactsRepair.plan(engine, scope, null, { apply: true, expect: preview.preview_hash });
      const repairCtx = {
        engine,
        dryRun: false,
        sourceId: SRC,
        sourceIds: [SRC],
        remote: false,
        config: {},
      } as unknown as Parameters<typeof duplicateFactsRepair.apply>[0];
      for (const entry of applyPlan.items) {
        await duplicateFactsRepair.apply(repairCtx, entry);
      }
      const surviving = (await activeFactsFor(ALICE)).filter(f => f.fact === claim);
      // At least 2 rows MUST survive (the 2025 and 2026 distinct dated occurrences cannot both be retired into idUndated).
      expect(surviving.length).toBeGreaterThanOrEqual(2);
      expect(surviving.some(f => f.id === id2026)).toBe(true);
      expect(surviving.some(f => f.id === idUndated || f.id === id2025)).toBe(true);
    });
  });
}
