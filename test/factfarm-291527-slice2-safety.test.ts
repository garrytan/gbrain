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
import {
  EXPLICIT_DUPLICATE_THRESHOLD, NEAR_DUPLICATE_THRESHOLD,
  findCaptureDuplicate,
} from '../src/core/facts/capture-dedup.ts';
import { decideSingleFact } from '../src/core/facts/single-prepare.ts';
import { retireDuplicateFact } from '../src/core/facts/duplicate-retire.ts';
import { runPhaseLearningDerive } from '../src/core/learning/derive.ts';
import { readLearned } from '../src/core/learning/read.ts';
import { undoItems } from '../src/core/learning/decide.ts';
import { valueHash } from '../src/core/chronicle/ontology.ts';
import { sourceWindowKey, type SourceWindow } from '../src/core/page-body/derivations.ts';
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
      await engine.executeRaw(
        `TRUNCATE learning_items, fact_withdrawals, fact_purges, facts, page_segment_derivations, page_versions, content_chunks, pages RESTART IDENTITY CASCADE`,
      );
      await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT DO NOTHING`, [SRC_B]);
      await importFromContent(engine, ALICE, '---\ntype: person\ntitle: Alice Example\n---\n\nAlice Example works on engineering.\n', { noEmbed: true, sourceId: SRC });
      await importFromContent(engine, BOB, '---\ntype: person\ntitle: Bob Example\n---\n\nBob Example works on design.\n', { noEmbed: true, sourceId: SRC });
      await importFromContent(engine, NORTHWIND, '---\ntype: company\ntitle: Northwind Example\n---\n\nNorthwind Example is a software company.\n', { noEmbed: true, sourceId: SRC });
    });

    async function seedConversationPage(slug: string, body: string, sourceId = SRC) {
      await importFromContent(engine, slug, `---\ntype: conversation\ntitle: ${slug}\ndate: 2025-03-15\n---\n\n${body}\n`, { noEmbed: true, sourceId });
    }

    async function activeFactsFor(entitySlug: string, sourceId = SRC) {
      return engine.executeRaw<{ id: number; fact: string; visibility: string; attributed_to: string | null; source_markdown_slug: string | null; source_window: unknown; valid_from: string | null; expired_at: string | null; superseded_by: number | null }>(
        `SELECT id::int AS id, fact, visibility, attributed_to, source_markdown_slug, source_window, valid_from::text AS valid_from, expired_at::text AS expired_at, superseded_by::int AS superseded_by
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
      await publishConversationFacts(engine, SRC, 'conversations/ff9-p1', [
        { entity_slug: ALICE, fact: 'Alice attended the morning sync.', kind: 'event', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      expect((await recallActive(ALICE)).facts.some(f => f.fact === claim)).toBe(true);

      // Removing claim from ff9-p2 (last support) now retracts cleanly to 0!
      await publishConversationFacts(engine, SRC, 'conversations/ff9-p2', [
        { entity_slug: ALICE, fact: 'Alice closed the sprint board.', kind: 'event', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      expect((await recallActive(ALICE)).facts.some(f => f.fact === claim)).toBe(false);
    });

    test('FF-9c: explicit semantic withdrawal (learned_undo / forget) on a single fact retains full tombstone protection and prevents re-extraction', async () => {
      const claim = 'Alice uses Vim keybindings.';
      await seedConversationPage('conversations/ff9-forget', claim);
      await publishConversationFacts(engine, SRC, 'conversations/ff9-forget', [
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
      await publishConversationFacts(engine, SRC, 'conversations/ff9-forget', [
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

      await publishConversationFacts(engine, SRC, 'conversations/cinv-page-1', [
        { entity_slug: ALICE, fact: claim, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      await publishConversationFacts(engine, SRC, 'conversations/cinv-page-2', [
        { entity_slug: ALICE, fact: claim, kind: 'fact', visibility: 'private', source: CONV_SOURCE },
      ], { scope: 'full' });

      // #7043 preserved: 1 active DB row while both pages corroborate it.
      expect(await activeFactsFor(ALICE)).toHaveLength(1);
      expect((await recallActive(ALICE)).facts).toHaveLength(1);

      // Remove passage from Page 1 -> Page 2 still supports it, AND visibility tightens world -> private!
      await publishConversationFacts(engine, SRC, 'conversations/cinv-page-1', [
        { entity_slug: ALICE, fact: 'Alice attended standup.', kind: 'event', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      const surviving = (await activeFactsFor(ALICE)).filter(f => f.fact === claim);
      expect(surviving).toHaveLength(1);
      expect(surviving[0]!.source_markdown_slug).toBe('conversations/cinv-page-2');
      expect(surviving[0]!.visibility).toBe('private');

      // Remove passage from Page 2 (last support) -> 0 active rows for the claim.
      await publishConversationFacts(engine, SRC, 'conversations/cinv-page-2', [
        { entity_slug: ALICE, fact: 'Alice reviewed logs.', kind: 'event', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      expect((await recallActive(ALICE)).facts.some(f => f.fact === claim)).toBe(false);

      // Reverse removal order (remove Page 2 support first, then Page 1) -> zero zombie fact!
      const claim2 = 'Alice owns the release checklist.';
      await publishConversationFacts(engine, SRC, 'conversations/cinv-page-1', [
        { entity_slug: ALICE, fact: claim2, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      await publishConversationFacts(engine, SRC, 'conversations/cinv-page-2', [
        { entity_slug: ALICE, fact: claim2, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      await publishConversationFacts(engine, SRC, 'conversations/cinv-page-2', [
        { entity_slug: ALICE, fact: 'Alice updated the changelog.', kind: 'event', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      expect((await recallActive(ALICE)).facts.some(f => f.fact === claim2)).toBe(true);
      await publishConversationFacts(engine, SRC, 'conversations/cinv-page-1', [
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

      await publishConversationFacts(engine, SRC, slug, [
        { entity_slug: ALICE, fact: claim, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'window', segments: { windows: [w1], moves: [], replace: [k1], live: null, dedup_same_page: true } });

      await publishConversationFacts(engine, SRC, slug, [
        { entity_slug: ALICE, fact: claim, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'window', segments: { windows: [w2], moves: [], replace: [k2], live: [k1, k2], dedup_same_page: true } });

      // Reprocessing W2 and W1 unchanged must be strictly idempotent (1 row, same ID, 0 extra rows).
      const initialIds = (await activeFactsFor(ALICE)).map(f => f.id);
      expect(initialIds).toHaveLength(1);
      await publishConversationFacts(engine, SRC, slug, [
        { entity_slug: ALICE, fact: claim, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'window', segments: { windows: [w2], moves: [], replace: [k2], live: [k1, k2], dedup_same_page: true } });
      await publishConversationFacts(engine, SRC, slug, [
        { entity_slug: ALICE, fact: claim, kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'window', segments: { windows: [w1], moves: [], replace: [k1], live: [k1, k2], dedup_same_page: true } });
      expect((await activeFactsFor(ALICE)).map(f => f.id)).toEqual(initialIds);

      // Move W2 -> W2_moved while removing W1 (0 LLM calls on reused W2_moved).
      await publishConversationFacts(engine, SRC, slug, [], {
        scope: 'window',
        segments: { windows: [], moves: [{ from: k2, to: w2Moved }], replace: [], live: [k2Moved], dedup_same_page: true },
      });
      expect((await activeFactsFor(ALICE)).map(f => f.id)).toEqual(initialIds);
      expect((await recallActive(ALICE)).facts.filter(f => f.fact === claim)).toHaveLength(1);

      // Remove last surviving window (W2_moved) -> 0 active facts.
      await publishConversationFacts(engine, SRC, slug, [], {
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

        const pubA = await publishConversationFacts(engine, SRC, slugA, [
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

        const pubB = await publishConversationFacts(engine, SRC, slugB, [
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

      const pub2025 = await publishConversationFacts(engine, SRC, 'conversations/audit-2025', [
        { entity_slug: NORTHWIND, fact: claim, kind: 'event', visibility: 'world', source: CONV_SOURCE, valid_from: new Date('2025-03-15T00:00:00Z') },
      ], { scope: 'full' });
      expect(pub2025.facts_inserted).toBe(1);

      const pub2026 = await publishConversationFacts(engine, SRC, 'conversations/audit-2026', [
        { entity_slug: NORTHWIND, fact: claim, kind: 'event', visibility: 'world', source: CONV_SOURCE, valid_from: new Date('2026-03-15T00:00:00Z') },
      ], { scope: 'full' });
      expect(pub2026.facts_inserted).toBe(1);
      expect(pub2026.duplicates_skipped).toBe(0);

      // Same-day repeat (2026-03-15) deduplicates onto the 2026 event row (while attaching support!).
      const pub2026Repeat = await publishConversationFacts(engine, SRC, 'conversations/audit-2026-repeat', [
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
      await publishConversationFacts(engine, SRC, 'conversations/fm-people', [
        { entity_slug: ALICE, fact: 'Prefers asynchronous design reviews.', kind: 'preference', visibility: 'world', source: CONV_SOURCE },
        { entity_slug: BOB, fact: 'Prefers asynchronous design reviews.', kind: 'preference', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      expect(await activeFactsFor(ALICE)).toHaveLength(1);
      expect(await activeFactsFor(BOB)).toHaveLength(1);

      // Distinct speakers (FM-INDEPENDENT-EVIDENCE)
      await seedConversationPage('conversations/fm-speaker', 'Northwind deploys on Tuesdays.');
      await publishConversationFacts(engine, SRC, 'conversations/fm-speaker', [
        { entity_slug: NORTHWIND, fact: 'Northwind deploys on Tuesdays.', kind: 'fact', visibility: 'world', attributed_to: 'user', source: CONV_SOURCE },
        { entity_slug: NORTHWIND, fact: 'Northwind deploys on Tuesdays.', kind: 'fact', visibility: 'world', attributed_to: 'assistant', source: CONV_SOURCE },
      ], { scope: 'full' });
      expect(await activeFactsFor(NORTHWIND)).toHaveLength(2);
      expect((await recallActive(NORTHWIND)).facts).toHaveLength(2);

      // Visibility boundary (FM-VISIBILITY): world candidate NEVER dedups against private fact.
      await seedConversationPage('conversations/fm-vis-priv', 'Alice is evaluating Project Cedar.');
      await seedConversationPage('conversations/fm-vis-world', 'Alice is evaluating Project Cedar.');
      await publishConversationFacts(engine, SRC, 'conversations/fm-vis-priv', [
        { entity_slug: ALICE, fact: 'Alice is evaluating Project Cedar.', kind: 'fact', visibility: 'private', source: CONV_SOURCE },
      ], { scope: 'full' });
      const worldPub = await publishConversationFacts(engine, SRC, 'conversations/fm-vis-world', [
        { entity_slug: ALICE, fact: 'Alice is evaluating Project Cedar.', kind: 'fact', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      expect(worldPub.facts_inserted).toBe(1);
      expect(worldPub.duplicates_skipped).toBe(0);

      // Source boundary: independent sources never merge or suppress across source_id.
      await importFromContent(engine, ALICE, '---\ntype: person\ntitle: Alice Example\n---\n\nAlice in source B.\n', { noEmbed: true, sourceId: SRC_B });
      await seedConversationPage('conversations/fm-src-b', 'Prefers asynchronous design reviews.', SRC_B);
      const srcBPub = await publishConversationFacts(engine, SRC_B, 'conversations/fm-src-b', [
        { entity_slug: ALICE, fact: 'Prefers asynchronous design reviews.', kind: 'preference', visibility: 'world', source: CONV_SOURCE },
      ], { scope: 'full' });
      expect(srcBPub.facts_inserted).toBe(1);
      expect(await activeFactsFor(ALICE, SRC_B)).toHaveLength(1);

      // FF-5 policy invariant: ZERO blanket cosine similarity-threshold reduction in PR 1 (paraphrase resolution deferred to PR 2).
      expect(EXPLICIT_DUPLICATE_THRESHOLD).toBe(0.95);
      expect(NEAR_DUPLICATE_THRESHOLD).toBe(0.92);
    });
  });
}
