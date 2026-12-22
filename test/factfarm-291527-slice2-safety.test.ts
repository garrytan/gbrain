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
 * - FF-7 (P1): dated kind='event' identity preserved across distinct UTC calendar dates (2025 vs 2026)
 *   on write AND read, while same-day and undated repeats still deduplicate.
 * - FF-3 (P0): multi-page support for one fact is not covered here; it ships in its own PR.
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
import { maintenanceTransaction } from '../src/core/persistence/attribution.ts';
import {
  EXPLICIT_DUPLICATE_THRESHOLD, NEAR_DUPLICATE_THRESHOLD,
  findCaptureDuplicate,
} from '../src/core/facts/capture-dedup.ts';
import { decideSingleFact } from '../src/core/facts/single-prepare.ts';
import { checkFactAgainstSaved } from '../src/core/facts/backstop.ts';
import { duplicateFactsRepair, findDuplicateFacts } from '../src/core/repair/duplicate-facts.ts';
import { prepareManagedFactsMutation } from '../src/core/persistence/facts-prepare.ts';
import type { WriteRequest } from '../src/core/persistence/model.ts';
import { runPhaseLearningDerive } from '../src/core/learning/derive.ts';
import { readLearned } from '../src/core/learning/read.ts';
import { undoItems } from '../src/core/learning/decide.ts';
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

      // Same-day repeat (2026-03-15) deduplicates onto the 2026 event row.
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

    test('RT-7 & repair integration: cosine fallback blocks #11165 exact-vetoed & distinct-day events, backstop/remember pass valid_from, and repair duplicate-facts skips unsafe collisions', async () => {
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
    });

    test('P2-RT-2: activeUnlinkedCopy honors #11165 and distinct-day event guards', async () => {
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

    // DATE-1..3: an event stated without a date is stored at its page's date; that date must not make it a different event.
    const DATED_EVENT = 'Bob Example presented at the design summit.';

    async function datedBob() {
      await importFromContent(engine, BOB, '---\ntype: person\ntitle: Bob Example\ndate: 2024-06-01\n---\n\nBob Example works on design.\n', { noEmbed: true, sourceId: SRC });
    }

    async function rememberEvent(extra: Record<string, unknown> = {}) {
      const res = await dispatchToolCall(engine, 'remember', {
        fact: DATED_EVENT, kind: 'event', entity: BOB, visibility: 'world', provenance: 'user-manual', content_origin: 'user_said', ...extra,
      }, { remote: false, sourceId: SRC });
      expect(res.isError ? res.content[0]!.text : null).toBeNull();
      return JSON.parse(res.content[0]!.text) as { id: string; status: string };
    }

    const datedEventRows = async () => (await activeFactsFor(BOB)).filter(f => f.fact === DATED_EVENT);

    test('DATE-1 (remember): repeating a dated event without its date on a dated entity page is a duplicate, and a different stated date is not', async () => {
      await datedBob();
      const first = await rememberEvent({ valid_from: '2025-01-10' });
      const repeat = await rememberEvent();
      expect({ status: repeat.status, id: repeat.id, rows: (await datedEventRows()).length }).toEqual({ status: 'duplicate', id: first.id, rows: 1 });
      expect((await rememberEvent({ valid_from: '2026-01-10' })).status).toBe('inserted');
      expect(await datedEventRows()).toHaveLength(2);
    });

    test('DATE-2 (remember with a typed claim): the undated repeat of a dated typed event keeps one active row', async () => {
      await datedBob();
      const claim = { claim_metric: 'attendees', claim_value: 40, claim_unit: 'people' };
      const first = await rememberEvent({ ...claim, valid_from: '2025-01-10' });
      const repeat = await rememberEvent(claim);
      expect({ status: repeat.status, id: repeat.id, rows: (await datedEventRows()).length }).toEqual({ status: 'duplicate', id: first.id, rows: 1 });
    });

    async function extractManaged(facts: Array<{ kind: string; valid_from: string | null }>) {
      const page = (await engine.readPageSnapshot(BOB, { sourceId: SRC }))!;
      const [source] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id = $1', [SRC]);
      const principal = { kind: 'local_cli' as const, id: randomUUID() };
      const row = {
        id: randomUUID(), request_id: randomUUID(), sequence: '1', principal_kind: principal.kind, principal_id: principal.id, operation: 'extract_facts',
        source_id: SRC, source_incarnation: source!.incarnation, slug: BOB, page_id: page.page.id, state: 'queued',
        intent: {
          kind: 'managed_facts_entity', batchKey: randomUUID(), inputDigest: randomUUID(), expected_revision: page.revision,
          facts: facts.map(f => ({ fact: DATED_EVENT, visibility: 'world', entity_slug: BOB, source: 'mcp:extract_facts', embedding: null, valid_until: null, ...f })),
        },
        authority: { version: 1, sourceId: SRC, sourceIncarnation: source!.incarnation, principal, remote: false, scopes: ['write'], operations: null, slugPrefixes: null },
      } as unknown as WriteRequest;
      const prepared = await prepareManagedFactsMutation(engine, row, { engine: engine.kind });
      return maintenanceTransaction(engine, async tx => {
        await prepared.validate?.(tx);
        return await prepared.apply(tx) as { inserted: number; duplicate: number; fact_ids: number[] };
      });
    }

    test('DATE-3 (managed extract_facts): an undated copy of a dated event is a duplicate of the stored row and of an earlier copy in the same batch', async () => {
      await datedBob();
      const stored = await extractManaged([{ kind: 'event', valid_from: '2025-01-10T00:00:00.000Z' }]);
      expect(stored).toMatchObject({ inserted: 1, duplicate: 0 });
      expect(await extractManaged([{ kind: 'event', valid_from: null }])).toMatchObject({ inserted: 0, duplicate: 1, fact_ids: stored.fact_ids });
      expect(await datedEventRows()).toHaveLength(1);

      await engine.executeRaw('DELETE FROM facts');
      await datedBob();
      const batch = await extractManaged([
        { kind: 'event', valid_from: '2025-01-10T00:00:00.000Z' }, { kind: 'event', valid_from: null }, { kind: 'fact', valid_from: null },
        { kind: 'event', valid_from: '2026-01-10T00:00:00.000Z' },
      ]);
      expect(batch).toMatchObject({ inserted: 2, duplicate: 2 });
      expect(batch.fact_ids[1]).toBe(batch.fact_ids[0]!);
      expect((await datedEventRows()).map(r => r.valid_from!.slice(0, 10))).toEqual(['2025-01-10', '2026-01-10']);
    });

    const MOVED = 'Alice Example moved to Oslo.';
    const day = (n: number) => new Date(Date.UTC(2025, 0, 1 + n)).toISOString().slice(0, 10);

    /** One conversation per entry, published in the given order: an event stated on that day (null: the row has no date). */
    async function mentionMove(days: Array<number | null>) {
      for (const n of days) {
        const slug = `conversations/oslo-${n ?? 'undated'}`;
        await seedConversationPage(slug, MOVED);
        await publishConv(SRC, slug, [{ entity_slug: ALICE, fact: MOVED, kind: 'event', visibility: 'world', source: CONV_SOURCE,
          ...(n === null ? {} : { valid_from: new Date(`${day(n)}T09:00:00Z`) }) }], { scope: 'full' });
      }
    }

    async function clearMentions() {
      for (const table of ['learning_items', 'facts']) await engine.executeRaw(`DELETE FROM ${table}`);
    }

    async function call(op: string, params: Record<string, unknown>) {
      const res = await dispatchToolCall(engine, op, params, { remote: false, sourceId: SRC });
      expect(res.isError).toBeFalsy();
      return JSON.parse((res.content[0] as { text: string }).text);
    }

    /** How many facts each reader shows for the move, and the dates recall gives them. */
    async function shownMoves() {
      const recalled = (await recallActive(ALICE)).facts as Array<{ valid_from?: string | null }>;
      const found = await call('query', { query: 'Where did Alice Example move?', expand: false });
      const card = (await call('entity', { name: ALICE })) as { card: { active_fact_count: number; recent_facts?: unknown[] } };
      await runPhaseLearningDerive(engine, { runId: randomUUID(), dryRun: false });
      const learned = await readLearned(engine, localCtx(), { sourceIds: [SRC], since: new Date('2000-01-01T00:00:00Z'), limit: 20 });
      return {
        recall: recalled.length,
        query: ((Array.isArray(found) ? found : found.results) as Array<{ result_type?: string }>).filter(r => r.result_type === 'fact').length,
        card: card.card.active_fact_count,
        cardFacts: card.card.recent_facts?.length ?? 0,
        learned: learned.items.filter(i => i.kind === 'fact_added').length,
        dates: recalled.map(f => f.valid_from?.slice(0, 10) ?? null).sort(),
      };
    }
    const shown = (n: number, dates: Array<string | null>) => ({ recall: n, query: n, card: n, cardFacts: n, learned: n, dates });

    test('WINDOW-1: an event restated within 60 days is one fact, and at 61 days it is two', async () => {
      for (const [gap, dates] of [[4, [day(0)]], [59, [day(0)]], [60, [day(0)]], [61, [day(0), day(61)]], [365, [day(0), day(365)]]] as const) {
        for (const order of [[0, gap], [gap, 0]]) {
          await clearMentions();
          await mentionMove(order);
          expect({ order, ...await shownMoves() }).toEqual({ order, ...shown(dates.length, [...dates]) });
        }
      }
    }, 120_000);

    test('WINDOW-2: mentions chained by gaps of 60 days or less are one fact in every reading order', async () => {
      const orders = [[0, 40, 80], [0, 80, 40], [40, 0, 80], [40, 80, 0], [80, 0, 40], [80, 40, 0]];
      for (const order of orders) {
        await clearMentions();
        await mentionMove(order);
        expect({ order, ...await shownMoves() }).toEqual({ order, ...shown(1, [day(0)]) });
        await clearMentions();
        await mentionMove(order.map(n => n * 2));
        expect({ order, doubled: true, ...await shownMoves() }).toEqual({ order, doubled: true, ...shown(3, [day(0), day(80), day(160)]) });
      }
    }, 120_000);

    test('WINDOW-3: an undated copy joins a dated event and never links two of them', async () => {
      for (const order of [[0, null], [null, 0]]) {
        await clearMentions();
        for (const n of order) {
          await engine.insertFact({ fact: MOVED, kind: 'event', entity_slug: ALICE, visibility: 'world', source: CONV_SOURCE,
            ...(n === null ? {} : { valid_from: new Date(`${day(n)}T09:00:00Z`) }) }, { source_id: SRC });
          if (n === null) await engine.executeRaw('UPDATE facts SET valid_from = NULL WHERE id = (SELECT max(id) FROM facts)');
        }
        expect({ order, ...await shownMoves() }).toEqual({ order, ...shown(1, [day(0)]) });
      }
      for (const order of [[0, null, 100], [null, 100, 0], [100, 0, null]]) {
        await clearMentions();
        for (const n of order) {
          await engine.insertFact({ fact: MOVED, kind: 'event', entity_slug: ALICE, visibility: 'world', source: CONV_SOURCE,
            ...(n === null ? {} : { valid_from: new Date(`${day(n)}T09:00:00Z`) }) }, { source_id: SRC });
          if (n === null) await engine.executeRaw('UPDATE facts SET valid_from = NULL WHERE id = (SELECT max(id) FROM facts)');
        }
        expect({ order, ...await shownMoves() }).toEqual({ order, ...shown(2, [day(0), day(100)]) });
      }
    }, 120_000);

    test('WINDOW-4: learned_undo removes every mention of one event and is refused when it would take a second event with it', async () => {
      await mentionMove([0, 40, 80]);
      await runPhaseLearningDerive(engine, { runId: randomUUID(), dryRun: false });
      const [item] = (await readLearned(engine, localCtx(), { sourceIds: [SRC], since: new Date('2000-01-01T00:00:00Z'), limit: 20 })).items.filter(i => i.kind === 'fact_added');
      expect((await undoItems(engine, localCtx(), null, [Number(item!.id)], null)).map(d => d.status)).toEqual(['undone']);
      expect(await activeFactsFor(ALICE)).toHaveLength(0);

      await engine.executeRaw('DELETE FROM fact_withdrawals');
      await clearMentions();
      await mentionMove([0, 200]);
      await runPhaseLearningDerive(engine, { runId: randomUUID(), dryRun: false });
      const [apart] = (await readLearned(engine, localCtx(), { sourceIds: [SRC], since: new Date('2000-01-01T00:00:00Z'), limit: 20 })).items.filter(i => i.kind === 'fact_added');
      expect((await undoItems(engine, localCtx(), null, [Number(apart!.id)], null)).map(d => d.status)).toEqual(['refused']);
      expect(await activeFactsFor(ALICE)).toHaveLength(2);
    });

    test('WINDOW-5: learned lists one item for a chain whose middle mention arrives after both ends were recorded', async () => {
      const listed = async () => {
        await runPhaseLearningDerive(engine, { runId: randomUUID(), dryRun: false });
        return (await readLearned(engine, localCtx(), { sourceIds: [SRC], since: new Date('2000-01-01T00:00:00Z'), limit: 20 })).items.filter(i => i.kind === 'fact_added').length;
      };
      const seen: number[] = [];
      for (const n of [0, 80, 40]) {
        await mentionMove([n]);
        seen.push(await listed());
      }
      expect(seen).toEqual([1, 2, 1]);

      await clearMentions();
      const inOrder: number[] = [];
      for (const n of [0, 40, 80]) {
        await mentionMove([n]);
        inOrder.push(await listed());
      }
      expect(inOrder).toEqual([1, 1, 1]);
      const [items] = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM learning_items WHERE target_table = 'facts'`);
      expect(items!.n).toBe(1);
    });

    test('WINDOW-6: an unbudgeted query fills its fact rows with different facts, not mentions of one event', async () => {
      await mentionMove([0, 4, 8]);
      for (const fact of ['Alice Example moved the design review.', 'Alice Example moved the budget meeting.']) {
        await engine.insertFact({ fact, kind: 'fact', entity_slug: ALICE, visibility: 'world', source: CONV_SOURCE, valid_from: new Date('2024-06-01T00:00:00Z') }, { source_id: SRC });
      }
      const found = await call('query', { query: 'What did Alice Example move?', expand: false });
      const rows = (Array.isArray(found) ? found : found.results) as Array<{ result_type?: string; chunk_text: string }>;
      expect(new Set(rows.filter(r => r.result_type === 'fact').map(r => r.chunk_text.split('): ')[1])).size).toBe(3);
    });

    test('WINDOW-7: saved_facts shows one row for an event mentioned more often than one read fetches', async () => {
      await engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, valid_from, created_at)
        SELECT $1, $2, $3, 'event', 'world', $4, '2023-01-01T09:00:00Z'::timestamptz + g * interval '7 days', now() - g * interval '1 minute' FROM generate_series(0, 79) g`,
        [SRC, ALICE, MOVED, CONV_SOURCE]);
      const res = await dispatchToolCall(engine, 'search', { query: 'Alice Example moved Oslo' }, { remote: false, sourceId: SRC });
      const saved = (res as { _meta?: { retrieval?: { saved_facts?: Array<{ fact: string }> } } })._meta?.retrieval?.saved_facts ?? [];
      expect(saved).toHaveLength(1);
      expect(saved[0]!.fact).toContain(MOVED);
    });

    test('WINDOW-8: purging one page that mentions an event leaves the event on the page that still states it, and the last purge ends it', async () => {
      const page = (n: number) => `conversations/oslo-${n}`;
      const extract = (n: number) => publishConv(SRC, page(n), [{ entity_slug: ALICE, fact: MOVED, kind: 'event', visibility: 'world', source: CONV_SOURCE, valid_from: new Date(`${day(n)}T09:00:00Z`) }], { scope: 'full' });
      for (const [purged, kept] of [[40, 0], [0, 40]] as const) {
        await clearMentions();
        for (const table of ['fact_purges', 'page_purges']) await engine.executeRaw(`DELETE FROM ${table}`);
        await engine.executeRaw("DELETE FROM pages WHERE slug LIKE 'conversations/oslo-%'");
        await mentionMove([0, 40]);
        await call('delete_page', { slug: page(purged), force: true, purge: true });
        expect((await recallActive(ALICE)).facts).toHaveLength(1);
        await extract(kept);
        expect((await recallActive(ALICE)).facts).toHaveLength(1);
        expect(await engine.executeRaw('SELECT 1 FROM fact_purges')).toHaveLength(0);
        await call('delete_page', { slug: page(kept), force: true, purge: true });
        expect((await recallActive(ALICE)).facts).toHaveLength(0);
        expect(await engine.executeRaw('SELECT 1 FROM fact_purges')).toHaveLength(1);
      }
    });

    test('WINDOW-9: purging the only live page that mentions an event leaves it readable from a deleted page once that page is restored', async () => {
      const page = (n: number) => `conversations/oslo-${n}`;
      await clearMentions();
      for (const table of ['fact_purges', 'page_purges']) await engine.executeRaw(`DELETE FROM ${table}`);
      await engine.executeRaw("DELETE FROM pages WHERE slug LIKE 'conversations/oslo-%'");
      await mentionMove([0, 40]);
      await call('delete_page', { slug: page(0), force: true });
      await call('delete_page', { slug: page(40), force: true, purge: true });
      expect((await recallActive(ALICE)).facts).toHaveLength(0);
      const deleted = await engine.readPageSnapshot(page(0), { sourceId: SRC, includeDeleted: true });
      await call('restore_page', { slug: page(0), expected_revision: deleted!.revision });
      await publishConv(SRC, page(0), [{ entity_slug: ALICE, fact: MOVED, kind: 'event', visibility: 'world', source: CONV_SOURCE, valid_from: new Date(`${day(0)}T09:00:00Z`) }], { scope: 'full' });
      expect((await recallActive(ALICE)).facts).toHaveLength(1);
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
