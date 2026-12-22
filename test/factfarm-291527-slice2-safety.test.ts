/**
 * FACTFARM-291527 / FACTFIX-291558 PR 1 — Safety Lane & Dual-Engine 9-Family Acceptance Matrix
 * (COO 260881674673254400 §1, COO 260883983851515904, Related to #6333).
 *
 * Covers:
 * - FF-9 (P0): duplicate removal (repair duplicate-facts -> expired_at/superseded_by, ZERO fact_withdrawals
 *   tombstone) strictly distinct from semantic withdrawal (forget -> tombstone prevents re-extraction);
 *   ambiguous learned_undo on active duplicate clusters or fingerprint collisions fails closed (local &
 *   remote=true without leaking hidden sibling IDs).
 * - FF-8 (P2, paired with FF-9): learning/derive and learning/read collapse active exact duplicates and
 *   apply applySlotEnds so learned agrees with recall.
 * - FF-6 (P1): #11165 7/7 negative controls across exact-fingerprint write paths (findCaptureDuplicate,
 *   decideSingleFact, publishConversationFacts) AND read paths (collapseFactReads / recall).
 * - FF-3 (P0, one fact stated by two pages) and FF-7 (P1, one event on two dates) are not covered here; each ships in
 *   its own PR.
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
import { writeDerivedFacts } from '../src/core/persistence/derived-facts.ts';
import {
  EXPLICIT_DUPLICATE_THRESHOLD, NEAR_DUPLICATE_THRESHOLD,
  findCaptureDuplicate,
} from '../src/core/facts/capture-dedup.ts';
import { decideSingleFact } from '../src/core/facts/single-prepare.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import { duplicateFactsRepair, findDuplicateFacts } from '../src/core/repair/duplicate-facts.ts';
import { prepareForgetMutation } from '../src/core/persistence/forget-prepare.ts';
import type { WriteRequest } from '../src/core/persistence/model.ts';
import { runPhaseLearningDerive } from '../src/core/learning/derive.ts';
import { readLearned } from '../src/core/learning/read.ts';
import { keepItems, undoItems } from '../src/core/learning/decide.ts';
import { valueHash } from '../src/core/chronicle/ontology.ts';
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

    test('FF-9b: repair duplicate-facts removes ONLY the surplus row (expired_at + superseded_by), and writes ZERO tombstones', async () => {
      const claim = 'Alice prefers TypeScript over JavaScript.';
      await seedConversationPage('conversations/ff9-p1', claim);
      await seedConversationPage('conversations/ff9-p2', claim);
      const inserted = await engine.insertFacts([
        { entity_slug: ALICE, fact: claim, kind: 'preference', visibility: 'world', source: CONV_SOURCE, source_markdown_slug: 'conversations/ff9-p1', row_num: 1 },
        { entity_slug: ALICE, fact: claim, kind: 'preference', visibility: 'world', source: CONV_SOURCE, source_markdown_slug: 'conversations/ff9-p2', row_num: 1 },
      ], { source_id: SRC });
      const [id1, id2] = inserted.ids;

      const scope = { brain_id: 'test-brain', source_ids: [SRC] };
      const preview = await duplicateFactsRepair.plan(engine, scope, null, { apply: false });
      const plan = await duplicateFactsRepair.plan(engine, scope, null, { apply: true, expect: preview.preview_hash });
      for (const entry of plan.items) await duplicateFactsRepair.apply({ ...localCtx(), sourceIds: [SRC] } as unknown as Parameters<typeof duplicateFactsRepair.apply>[0], entry);
      expect(await tombstoneCount()).toBe(0);

      const active = await activeFactsFor(ALICE);
      expect(active.map(r => r.id)).toEqual([id1!]);

      const [retiredRow] = await engine.executeRaw<{ expired_at: string | null; superseded_by: number | null }>(
        `SELECT expired_at::text AS expired_at, superseded_by::int AS superseded_by FROM facts WHERE id=$1`, [id2!],
      );
      expect(retiredRow!.expired_at).not.toBeNull();
      expect(retiredRow!.superseded_by).toBe(id1!);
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

    test('FF-9d: duplicate repair and learned_undo leave #11165 fingerprint collisions (-5ms vs 5ms) alone', async () => {
      await seedConversationPage('conversations/ff9-collision', 'Clock drift threshold is -5ms and 5ms.');
      const inserted = await engine.insertFacts([
        { entity_slug: NORTHWIND, fact: 'Clock drift threshold is -5ms.', kind: 'fact', visibility: 'world', source: CONV_SOURCE, source_markdown_slug: 'conversations/ff9-collision', row_num: 1 },
        { entity_slug: NORTHWIND, fact: 'Clock drift threshold is 5ms.', kind: 'fact', visibility: 'world', source: CONV_SOURCE, source_markdown_slug: 'conversations/ff9-collision', row_num: 2 },
      ], { source_id: SRC });
      expect(inserted.ids).toHaveLength(2);

      expect(await findDuplicateFacts(engine, [SRC])).toEqual([]);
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

    test('RT-7 & repair integration: cosine fallback blocks #11165 exact-vetoed pairs, and repair duplicate-facts skips unsafe collisions', async () => {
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

      // 2. repair/duplicate-facts (findDuplicateFacts + apply) ignores #11165 pairs,
      // while collapsing genuine duplicate rows.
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
    });

    test('P2-RT-2: activeUnlinkedCopy honors the #11165 guard', async () => {
      // P2-RT-2: coexisting unlinked #11165 pair (-5ms vs 5ms) ->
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
    });

    async function call(op: string, params: Record<string, unknown>) {
      const res = await dispatchToolCall(engine, op, params, { remote: false, sourceId: SRC });
      return { isError: res.isError === true, text: (res.content[0] as { text: string }).text };
    }

    async function rememberFor(fact: string, entity: string, extra: Record<string, unknown> = {}) {
      const res = await call('remember', { fact, entity, visibility: 'world', provenance: 'user-manual', content_origin: 'user_said', ...extra });
      expect(res.isError ? res.text : null).toBeNull();
      return JSON.parse(res.text) as { id: string; status: string };
    }

    test('EVENT-1: a yearly event is one fact, as before FF-7, so no reported save disappears when the page is rebuilt', async () => {
      const claim = 'Bob Example passed the annual audit';
      const first = await rememberFor(claim, BOB, { kind: 'event', valid_from: '2025-03-15' });
      const second = await rememberFor(claim, BOB, { kind: 'event', valid_from: '2026-03-15' });
      expect([first.status, second.status, second.id]).toEqual(['inserted', 'duplicate', first.id]);
      const before = (await activeFactsFor(BOB)).map(f => [f.fact, f.valid_from?.slice(0, 10)]);
      await runExtractFacts(engine, { sourceId: SRC, slugs: [BOB] });
      expect(before).toEqual([[claim, '2025-03-15']]);
      expect((await activeFactsFor(BOB)).map(f => [f.fact, f.valid_from?.slice(0, 10)])).toEqual(before);
    });

    test('CASE-1: one claim in other capitals is one fact, and capitals inside a path or a code symbol keep two', async () => {
      const same: Array<[string, string]> = [
        ['Alice Example likes TEA', 'Alice Example likes tea'],
        ['Alice Example works at LinkedIn', 'Alice Example works at Linkedin'],
        ['Alice Example prefers Dark Roast coffee', 'Alice Example prefers dark roast coffee'],
        ['Alice Example uses GPT-4', 'Alice Example uses gpt-4'],
        ['Alice Example writes Node.js', 'Alice Example writes node.js'],
        ['Alice Example teaches TCP/IP', 'Alice Example teaches tcp/ip'],
      ];
      const different: Array<[string, string]> = [
        ['Alice Example keeps config in /etc/App', 'Alice Example keeps config in /etc/app'],
        ['Alice Example exports My_Table', 'Alice Example exports my_table'],
      ];
      for (const [pairs, status, shown] of [[same, 'duplicate', 1], [different, 'inserted', 2]] as const) {
        for (const [a, b] of pairs) {
          await engine.executeRaw('DELETE FROM facts');
          expect((await rememberFor(a, ALICE)).status).toBe('inserted');
          expect({ b, status: (await rememberFor(b, ALICE)).status }).toEqual({ b, status });

          await engine.executeRaw('DELETE FROM facts');
          await engine.insertFacts([a, b].map((fact, i) => ({ entity_slug: ALICE, fact, kind: 'fact' as const, visibility: 'world' as const, source: CONV_SOURCE, source_markdown_slug: ALICE, row_num: i + 1 })), { source_id: SRC });
          expect({ b, recalled: (await recallActive(ALICE)).facts.length }).toEqual({ b, recalled: shown });
          expect({ b, surplus: (await findDuplicateFacts(engine, [SRC])).flatMap(g => g.retire).length }).toEqual({ b, surplus: 2 - shown });
        }
      }
    }, 120_000);

    test('FORGET-1: forgetting -5ms is refused while 5ms is active, and takes both when the caller says so', async () => {
      const minus = await rememberFor('Clock drift was -5ms', NORTHWIND);
      const plus = await rememberFor('Clock drift was 5ms', NORTHWIND);
      expect(plus.status).toBe('inserted');
      const refused = await call('forget', { id: minus.id });
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain('claim_lookalike');
      expect(refused.text).toContain(`#${plus.id}`);
      expect(await activeFactsFor(NORTHWIND)).toHaveLength(2);
      expect(await tombstoneCount()).toBe(0);

      const both = await call('forget', { id: minus.id, include_lookalikes: true });
      expect(both.isError ? both.text : null).toBeNull();
      expect(await activeFactsFor(NORTHWIND)).toHaveLength(0);
    });

    test('FORGET-2: forget still removes every copy of one claim in one call', async () => {
      const { ids } = await engine.insertFacts([1, 2].map(row_num => ({ entity_slug: ALICE, fact: 'Alice Example keeps bees', kind: 'fact' as const, visibility: 'world' as const, source: CONV_SOURCE, source_markdown_slug: ALICE, row_num })), { source_id: SRC });
      const res = await call('forget', { id: String(ids[0]) });
      expect(res.isError ? res.text : null).toBeNull();
      expect(await activeFactsFor(ALICE)).toHaveLength(0);
    });

    test('FORGET-3 (remote=true): a remote caller is refused without the other fact being named', async () => {
      const provider = new GBrainOAuthProvider({
        sql: sqlQueryForEngine(engine),
        transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))),
      });
      const minted = await mintLegacyToken(engine, { name: `remote-forget-${randomUUID().slice(0, 8)}`, scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: [SRC] });
      await readsUnscopedOnPurpose(engine, minted.id);
      __resetPrivateVisibilityCacheForTests();
      const auth = await provider.verifyAccessToken(minted.token) as unknown as AuthInfo;
      const remote = { remote: true, transport: 'http', auth, sourceId: SRC } as const;
      const ids: string[] = [];
      for (const fact of ['Clock drift was -5ms', 'Clock drift was 5ms']) {
        const saved = await dispatchToolCall(engine, 'remember', { fact, entity: NORTHWIND, visibility: 'world', provenance: 'remote test' }, remote);
        expect(saved.isError ? saved.content[0] : null).toBeNull();
        ids.push(String((JSON.parse((saved.content[0] as { text: string }).text) as { id: string }).id));
      }
      const refused = await dispatchToolCall(engine, 'forget', { id: ids[0]! }, remote);
      const text = (refused.content[0] as { text: string }).text;
      expect(refused.isError).toBe(true);
      expect(text).toContain('claim_lookalike');
      expect(text).not.toContain(`#${ids[1]}`);
      expect(await activeFactsFor(NORTHWIND)).toHaveLength(2);

      const both = await dispatchToolCall(engine, 'forget', { id: ids[0]!, include_lookalikes: true }, remote);
      expect(both.isError ? both.content[0] : null).toBeNull();
      expect(await activeFactsFor(NORTHWIND)).toHaveLength(0);
    });

    test('PURGE-1: the dry run of a fact purge names the look-alike it would remove too, and not a copy of the claim', async () => {
      const minus = await rememberFor('Clock drift was -5ms', NORTHWIND);
      const plus = await rememberFor('Clock drift was 5ms', NORTHWIND);
      const dry = JSON.parse((await call('purge_fact', { id: Number(minus.id), dry_run: true })).text) as { summary: string; lookalike_fact_ids?: number[] };
      expect(dry.lookalike_fact_ids).toEqual([Number(plus.id)]);
      expect(dry.summary).toContain(`#${plus.id}`);

      const { ids } = await engine.insertFacts([1, 2].map(row_num => ({ entity_slug: ALICE, fact: 'Alice Example keeps bees', kind: 'fact' as const, visibility: 'world' as const, source: CONV_SOURCE, source_markdown_slug: ALICE, row_num })), { source_id: SRC });
      const copies = JSON.parse((await call('purge_fact', { id: Number(ids[0]), dry_run: true })).text) as { lookalike_fact_ids?: number[] };
      expect(copies.lookalike_fact_ids).toBeUndefined();
    });

    test('KEEP-1: keep all settles the item of every copy the shown item stands for, also when the shown one was kept before', async () => {
      const seed = async (first: string) => {
        for (const table of ['learning_items', 'facts']) await engine.executeRaw(`DELETE FROM ${table}`);
        const { ids } = await engine.insertFacts([1, 2].map(row_num => ({ entity_slug: BOB, fact: 'Bob Example keeps bees', kind: 'fact' as const, visibility: 'world' as const, source: CONV_SOURCE, source_markdown_slug: BOB, row_num })), { source_id: SRC });
        for (const [i, id] of ids.entries()) {
          await engine.executeRaw(`INSERT INTO learning_items (run_id, source_id, kind, target_table, target_id, subject_slug, subject_source_id, state) VALUES ($1::uuid, $2, 'fact_added', 'facts', $3, $4, $2, $5)`,
            [randomUUID(), SRC, id, BOB, i === 0 ? first : 'pending']);
        }
      };
      const states = async () => (await engine.executeRaw<{ state: string }>('SELECT state FROM learning_items ORDER BY id')).map(r => r.state);
      for (const first of ['pending', 'kept']) {
        await seed(first);
        const decisions = await keepItems(engine, localCtx(), [SRC], 'all');
        expect({ first, decided: decisions.map(d => d.status), states: await states() }).toEqual({ first, decided: ['kept'], states: ['kept', 'kept'] });
        expect(await keepItems(engine, localCtx(), [SRC], 'all')).toEqual([]);
      }
    });

    test('LEARNED-1: a copy nobody can read does not hide the readable copy of the same claim from learned', async () => {
      const claim = 'Alice Example keeps bees';
      for (const slug of ['conversations/bees-one', 'conversations/bees-two']) await seedConversationPage(slug, claim);
      const row = { entity_slug: ALICE, fact: claim, kind: 'fact' as const, source: CONV_SOURCE, row_num: 1 };
      const listed = async () => (await readLearned(engine, localCtx(), { sourceIds: [SRC], since: new Date('2000-01-01T00:00:00Z'), limit: 20 })).items.filter(i => i.text.includes(claim)).length;
      await engine.insertFacts([{ ...row, visibility: 'world', source_markdown_slug: 'conversations/bees-one' }], { source_id: SRC });
      await engine.insertFacts([{ ...row, visibility: 'world', source_markdown_slug: 'conversations/bees-two' }], { source_id: SRC });
      await runPhaseLearningDerive(engine, { runId: randomUUID(), dryRun: false });
      expect(await listed()).toBe(1);
      await engine.executeRaw("UPDATE pages SET deleted_at = now() WHERE slug = 'conversations/bees-one'");
      expect((await recallActive(ALICE)).facts).toHaveLength(1);
      expect(await listed()).toBe(1);
    });

    /** The stored write request `learned_undo` makes for one fact. */
    async function undoRequest(id: number, slug: string) {
      const page = (await engine.readPageSnapshot(slug, { sourceId: SRC }))!;
      return {
        operation: 'forget', id: randomUUID(), request_id: randomUUID(), source_id: SRC, slug, page_id: page.page.id, worktree_id: null, intent: { id: String(id), only_copy: true },
        authority: { version: 1, remote: false, principal: { kind: 'local_cli', id: randomUUID() }, sourceId: SRC, slugPrefixes: null },
      } as unknown as WriteRequest;
    }

    test('UNDO-1: a copy saved after the undo was prepared makes the undo refuse instead of withdrawing both', async () => {
      const row = { entity_slug: ALICE, fact: 'Alice Example keeps bees', kind: 'fact' as const, visibility: 'world' as const, source: CONV_SOURCE, source_markdown_slug: ALICE };
      const { ids } = await engine.insertFacts([{ ...row, row_num: 1 }], { source_id: SRC });
      const prepared = await prepareForgetMutation(engine, await undoRequest(ids[0]!, ALICE), {} as never);
      await prepared.validate!(engine);
      await engine.insertFacts([{ ...row, row_num: 2 }], { source_id: SRC });
      await expect(prepared.validate!(engine)).rejects.toThrow('claim_duplicate');
      expect(await activeFactsFor(ALICE)).toHaveLength(2);
      expect(await tombstoneCount()).toBe(0);
    });

    test.skipIf(backend !== 'postgres')('UNDO-2 (Postgres): an undo waits for a save that is still open, sees its copy and refuses', async () => {
      const row = { entity_slug: ALICE, fact: 'Alice Example keeps bees', kind: 'fact' as const, visibility: 'world' as const, source: CONV_SOURCE, source_markdown_slug: ALICE };
      await engine.insertFacts([{ ...row, row_num: 1 }], { source_id: SRC });
      await runPhaseLearningDerive(engine, { runId: randomUUID(), dryRun: false });
      const [item] = (await readLearned(engine, localCtx(), { sourceIds: [SRC], since: new Date('2000-01-01T00:00:00Z'), limit: 20 })).items.filter(i => i.kind === 'fact_added');
      let saved!: () => void;
      const copySaved = new Promise<void>(resolve => { saved = resolve; });
      let undo!: ReturnType<typeof undoItems>;
      const save = engine.transaction(async tx => {
        await tx.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, source_markdown_slug, row_num) VALUES ($1, $2, $3, 'fact', 'world', $4, $2, 2)`, [SRC, ALICE, row.fact, CONV_SOURCE]);
        saved();
        const deadline = Date.now() + 20_000;
        for (;;) {
          const [waiting] = await tx.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`);
          if (waiting!.n > 0) break;
          if (Date.now() > deadline) throw new Error('the undo never waited for the open save');
          await Bun.sleep(50);
        }
      });
      await copySaved;
      undo = undoItems(engine, localCtx(), [SRC], [Number(item!.id)], null);
      await save;
      const [decision] = await undo;
      expect({ status: decision!.status, active: (await activeFactsFor(ALICE)).length, tombstones: await tombstoneCount() }).toEqual({ status: 'refused', active: 2, tombstones: 0 });
    }, 60_000);
  });
}
