/**
 * Undo and the learning queue for facts that are stored more than once (#6333).
 *
 * - `learned_undo` is refused while the withdrawal would end another active fact, also one saved while the undo runs.
 * - `learned` shows the copies of one fact as one item, leaves out a claim a newer one has ended, and keeping the item
 *   settles all of them.
 * - AS-BEFORE cases pin facts that differ only in a sign, a comparison or path capitals. Since #13216 the first two kinds are
 *   saved and recalled as two facts, and a forget or a purge that would reach both stops.
 *
 * PGLite here; Postgres through test/e2e/factfarm-291527-slice2-safety-postgres.test.ts. Synthetic names only.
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
  describe(`Undo and learned with duplicate facts [${backend}]`, () => {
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

    async function remoteAuth(): Promise<AuthInfo> {
      const provider = new GBrainOAuthProvider({
        sql: sqlQueryForEngine(engine),
        transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))),
      });
      const minted = await mintLegacyToken(engine, { name: 'remote-writer', scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: [SRC] });
      await readsUnscopedOnPurpose(engine, minted.id);
      __resetPrivateVisibilityCacheForTests();
      return await provider.verifyAccessToken(minted.token) as unknown as AuthInfo;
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
      // Not even a local reader is told which facts: `learned-undo --as` shows the refusal to a member who may not read them.
      expect(inserted.ids.filter(id => new RegExp(`#${id}\\b`).test(decisions[0]!.reason!))).toHaveLength(1);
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

    test('FF-9d: undoing one of two facts that only differ in a comma is refused, because the withdrawal would end both', async () => {
      await seedConversationPage('conversations/ff9-collision', 'Clock drift is seen, twice by Bob and seen twice by Bob.');
      await engine.insertFacts(['Clock drift is seen, twice by Bob.', 'Clock drift is seen twice by Bob.'].map((fact, i) => (
        { entity_slug: NORTHWIND, fact, kind: 'fact' as const, visibility: 'world' as const, source: CONV_SOURCE, source_markdown_slug: 'conversations/ff9-collision', row_num: i + 1 })), { source_id: SRC });
      await runPhaseLearningDerive(engine, { runId: randomUUID(), dryRun: false });
      const ctx = localCtx();
      const items = (await readLearned(engine, ctx, { sourceIds: [SRC], limit: 20 })).items.filter(i => i.kind === 'fact_added');
      expect(items).toHaveLength(2);
      for (const item of items) expect((await undoItems(engine, ctx, [SRC], [Number(item.id)], 'remove one'))[0]!.status).toBe('refused');
      expect(await activeFactsFor(NORTHWIND)).toHaveLength(2);
      expect(await tombstoneCount()).toBe(0);
    });

    test('FF-9d: undoing one of two facts that only differ in a sign keeps the other', async () => {
      await seedConversationPage('conversations/ff9-collision', 'Clock drift threshold is -5ms and 5ms.');
      await engine.insertFacts(['Clock drift threshold is -5ms.', 'Clock drift threshold is 5ms.'].map((fact, i) => (
        { entity_slug: NORTHWIND, fact, kind: 'fact' as const, visibility: 'world' as const, source: CONV_SOURCE, source_markdown_slug: 'conversations/ff9-collision', row_num: i + 1 })), { source_id: SRC });
      await runPhaseLearningDerive(engine, { runId: randomUUID(), dryRun: false });
      const ctx = localCtx();
      const items = (await readLearned(engine, ctx, { sourceIds: [SRC], limit: 20 })).items.filter(i => i.kind === 'fact_added');
      expect(items).toHaveLength(2);
      expect((await undoItems(engine, ctx, [SRC], [Number(items[0]!.id)], 'remove one'))[0]!.status).toBe('undone');
      expect(await activeFactsFor(NORTHWIND)).toHaveLength(1);
      expect(items[0]!.text).not.toContain((await activeFactsFor(NORTHWIND))[0]!.fact);
    });

    test('FF-9e (remote=true): non-owner remote learned_undo fails closed on duplicate cluster without leaking hidden sibling fact IDs', async () => {
      await seedConversationPage('conversations/ff9-remote', 'Alice likes green tea.');
      const inserted = await engine.insertFacts([
        { entity_slug: ALICE, fact: 'Alice likes green tea.', kind: 'preference', visibility: 'world', source: CONV_SOURCE, source_markdown_slug: 'conversations/ff9-remote', row_num: 1 },
        { entity_slug: ALICE, fact: 'Alice likes green tea.', kind: 'preference', visibility: 'world', source: CONV_SOURCE, source_markdown_slug: 'conversations/ff9-remote', row_num: 2 },
      ], { source_id: SRC });
      expect(inserted.ids).toHaveLength(2);
      await runPhaseLearningDerive(engine, { runId: randomUUID(), dryRun: false });

      const auth = await remoteAuth();

      const listRes = await dispatchToolCall(engine, 'learned', { since: '2000-01-01' }, { remote: true, transport: 'http', auth, sourceId: SRC });
      expect(listRes.isError).toBeFalsy();
      const view = JSON.parse((listRes.content[0] as { text: string }).text) as { items: Array<{ id: string; kind: string }> };
      expect(view.items.filter(i => i.kind === 'fact_added')).toHaveLength(1);

      const undoRes = await dispatchToolCall(engine, 'learned_undo', { ids: view.items[0]!.id }, { remote: true, transport: 'http', auth, sourceId: SRC });
      expect(undoRes.isError).toBeFalsy();
      const body = JSON.parse((undoRes.content[0] as { text: string }).text) as { results: Array<{ status: string; reason?: string }> };
      expect(body.results[0]!.status).toBe('refused');
      expect(body.results[0]!.reason).toContain('claim_duplicate');
      expect(body.results[0]!.reason).toContain('other active facts read the same');
      expect(inserted.ids.filter(id => new RegExp(`#${id}\\b`).test(body.results[0]!.reason!))).toHaveLength(1);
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

    test('False-merge boundaries: distinct people, speakers, visibilities and sources stay apart, and the similarity thresholds are unchanged', async () => {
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

    test('FF-8 slot recurrence: after Acme, Northwind and Acme again, the current stay is listed and the first one is not', async () => {
      const now = Date.now();
      const ids = (await engine.executeRaw<{ id: number | string }>(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, dimension, value, value_hash, dim_status, valid_from)
         SELECT $1, $2, r.fact, 'fact', 'world', $3, 'employer', r.value, r.hash, 'active', r.at::timestamptz
           FROM jsonb_to_recordset($4::text::jsonb) AS r(fact text, value text, hash text, at text) RETURNING id`,
        [SRC, BOB, CONV_SOURCE, JSON.stringify([['Bob Example works at Acme.', 'Acme', 3], ['Bob Example joined Northwind.', 'Northwind', 2], ['Bob Example works at Acme.', 'Acme', 1]]
          .map(([fact, value, days]) => ({ fact, value, hash: valueHash(String(value)), at: new Date(now - Number(days) * 86_400_000).toISOString() })))])).map(r => String(r.id));
      await runPhaseLearningDerive(engine, { runId: randomUUID(), dryRun: false });
      const items = (await readLearned(engine, localCtx(), { sourceIds: [SRC], limit: 20 })).items.filter(i => i.kind === 'fact_added');
      const listed = items.map(i => String(i.evidence.find(e => e.fact_id)?.fact_id));
      expect([listed.includes(ids[0]!), listed.includes(ids[2]!)]).toEqual([false, true]);
    });

    test('LEARNED-2 (remote=true): a private fact does not change which shared facts another reader sees in learned', async () => {
      const seen: string[][] = [];
      for (const hidden of [false, true]) {
        for (const table of ['learning_items', 'facts']) await engine.executeRaw(`DELETE FROM ${table}`);
        const rows = [['Alice Example works at Acme.', 'Acme', '2026-03-01', 'world'], ...(hidden ? [['Alice Example joined Contoso.', 'Contoso', '2026-03-02', 'private']] : []), ['Alice Example works at Northwind.', 'Northwind', '2026-03-03', 'world']];
        for (const [i, [fact, value, at, visibility]] of rows.entries()) {
          const slug = `conversations/employer-${i}`;
          await seedConversationPage(slug, 'Synthetic.');
          await engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, source_markdown_slug, row_num, dimension, value, value_hash, dim_status, valid_from) VALUES ($1, $2, $3, 'fact', $4, $5, $6, 1, 'employer', $7, $8, 'active', $9::timestamptz)`,
            [SRC, ALICE, fact, visibility, CONV_SOURCE, slug, value, valueHash(value!), at]);
        }
        await runPhaseLearningDerive(engine, { runId: randomUUID(), dryRun: false });
        const res = await dispatchToolCall(engine, 'learned', { since: '2000-01-01' }, { remote: true, transport: 'http', auth: await remoteAuth(), sourceId: SRC });
        expect(res.isError).toBeFalsy();
        seen.push((JSON.parse((res.content[0] as { text: string }).text) as { items: Array<{ text: string }> }).items.map(i => i.text.replace(/from fact \d+/, 'from a fact')).sort());
      }
      expect(seen[0]!.length).toBeGreaterThan(0);
      expect(seen[1]).toEqual(seen[0]!);
    });

    test('LEARNED-3: a fact id too large for a JavaScript number is recorded exactly, not as another source\'s fact', async () => {
      const put = (id: string, source: string, fact: string, lane: string) => engine.executeRaw(`INSERT INTO facts (id, source_id, entity_slug, fact, kind, visibility, source) VALUES ($1::text::bigint, $2, $3, $4, 'fact', 'world', $5)`, [id, source, ALICE, fact, lane]);
      await put('9007199254740992', SRC_B, 'Alice Example keeps bees.', 'mcp:remember');
      await put('9007199254740993', SRC, 'Alice Example keeps goats.', CONV_SOURCE);
      await runPhaseLearningDerive(engine, { runId: randomUUID(), dryRun: false });
      expect(await engine.executeRaw(`SELECT source_id, target_id::text AS target_id FROM learning_items`)).toEqual([{ source_id: SRC, target_id: '9007199254740993' }]);
      expect((await readLearned(engine, localCtx(), { sourceIds: [SRC], limit: 20 })).items.map(i => i.text).join()).not.toContain('bees');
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

    test('FORGET-2: forget still removes every copy of one claim in one call', async () => {
      const { ids } = await engine.insertFacts([1, 2].map(row_num => ({ entity_slug: ALICE, fact: 'Alice Example keeps bees', kind: 'fact' as const, visibility: 'world' as const, source: CONV_SOURCE, source_markdown_slug: ALICE, row_num })), { source_id: SRC });
      const res = await call('forget', { id: String(ids[0]) });
      expect(res.isError ? res.text : null).toBeNull();
      expect(await activeFactsFor(ALICE)).toHaveLength(0);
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

    test('KEEP-2: keeping a shown item by its id settles its copies, and leaves a fact that only differs in a sign pending', async () => {
      const ids = (await engine.insertFacts(['Drift was -5ms', 'Drift was -5ms', 'Drift was 5ms'].map((fact, i) => ({ entity_slug: BOB, fact, kind: 'fact' as const, visibility: 'world' as const, source: CONV_SOURCE, source_markdown_slug: BOB, row_num: i + 1 })), { source_id: SRC })).ids;
      for (const id of ids) await engine.executeRaw(`INSERT INTO learning_items (run_id, source_id, kind, target_table, target_id, subject_slug, subject_source_id) VALUES ($1::uuid, $2, 'fact_added', 'facts', $3, $4, $2)`, [randomUUID(), SRC, id, BOB]);
      const view = await readLearned(engine, localCtx(), { sourceIds: [SRC], since: new Date('2000-01-01T00:00:00Z'), limit: 20 });
      expect(view.items).toHaveLength(2);
      const shown = view.items.find(i => i.text.includes('Drift was -5ms'))!;
      expect((await keepItems(engine, localCtx(), [SRC], [Number(shown.id)])).map(d => [d.id, d.status])).toEqual([[shown.id, 'kept']]);
      expect((await engine.executeRaw<{ state: string }>('SELECT state FROM learning_items ORDER BY target_id')).map(r => r.state)).toEqual(['kept', 'kept', 'pending']);
    });

    test('KEEP-3: keep all settles more copies of one fact than the note reads', async () => {
      await engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, source_markdown_slug, row_num) SELECT $1, $2, 'Bob Example keeps bees', 'fact', 'world', $3, $2, n FROM generate_series(1, 401) n`, [SRC, BOB, CONV_SOURCE]);
      await engine.executeRaw(`INSERT INTO learning_items (run_id, source_id, kind, target_table, target_id, subject_slug, subject_source_id) SELECT $1::uuid, source_id, 'fact_added', 'facts', id, entity_slug, source_id FROM facts WHERE entity_slug = $2`, [randomUUID(), BOB]);
      expect((await keepItems(engine, localCtx(), [SRC], 'all')).map(d => d.status)).toEqual(['kept']);
      expect(await engine.executeRaw(`SELECT state, count(*)::int AS n FROM learning_items GROUP BY state`)).toEqual([{ state: 'kept', n: 401 }]);
      expect(await activeFactsFor(BOB)).toHaveLength(401);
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

    // Facts that differ only in a sign, a comparison or path capitals share a fact fingerprint. AS-BEFORE-3 and the repair
    // in AS-BEFORE-2 pass on the commit #6333 started from too; #13216 changed how the others are saved, recalled and removed.
    test('AS-BEFORE-1: a fact that differs in its sign is saved beside the first, and purging the page that states it never removes the first', async () => {
      const fence = '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | Clock drift was 5ms | fact | 1.0 | world | medium | | | manual | |\n';
      await importFromContent(engine, BOB, `---\ntype: person\ntitle: Bob Example\n---\n\nBob Example works on design.\n\n## Facts\n\n<!--- gbrain:facts:begin -->\n${fence}<!--- gbrain:facts:end -->\n`, { noEmbed: true, sourceId: SRC });
      await runExtractFacts(engine, { sourceId: SRC, slugs: [BOB] });
      await seedConversationPage('conversations/drift', 'Clock drift was -5ms');
      const row = { entity_slug: BOB, fact: 'Clock drift was -5ms', kind: 'fact' as const, visibility: 'world' as const, source: CONV_SOURCE };
      expect((await publishConv(SRC, 'conversations/drift', [row], { scope: 'full' })).duplicates_skipped).toBe(0);
      expect((await recallActive(BOB)).facts.map(f => f.fact).sort()).toEqual(['Clock drift was -5ms', 'Clock drift was 5ms']);

      expect((await call('delete_page', { slug: 'conversations/drift', force: true, purge: true })).isError).toBe(false);
      await runExtractFacts(engine, { sourceId: SRC, slugs: [BOB] });
      expect((await call('get_page', { slug: BOB })).text).toContain('Clock drift was 5ms');
      expect((await recallActive(BOB)).facts.map(f => f.fact)).toEqual(['Clock drift was 5ms']);
      expect((await call('remember', { fact: 'Clock drift was -5ms', entity: BOB, visibility: 'world', provenance: 'user-manual' })).text).toContain('purged_content');
    });

    // Deleting a page for 72 hours expires its facts, and restoring it brings them back unless their claim was forgotten or purged.
    for (const how of ['purge', 'forget'] as const) test(`a ${how} leaves the opposite fact of a deleted page, which a restore brings back`, async () => {
      const talk = `conversations/drift-${how}`;
      const fence = '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | Clock drift was -5ms | fact | 1.0 | world | medium | | | manual | |\n';
      await importFromContent(engine, BOB, `---\ntype: person\ntitle: Bob Example\n---\n\nBob Example works on design.\n\n## Facts\n\n<!--- gbrain:facts:begin -->\n${fence}<!--- gbrain:facts:end -->\n`, { noEmbed: true, sourceId: SRC });
      await runExtractFacts(engine, { sourceId: SRC, slugs: [BOB] });
      await seedConversationPage(talk, 'Clock drift was 5ms');
      await publishConv(SRC, talk, [{ entity_slug: BOB, fact: 'Clock drift was 5ms', kind: 'fact', visibility: 'world', source: CONV_SOURCE }], { scope: 'full' });
      const [kept, spoken] = await engine.executeRaw<{ id: number }>("SELECT id FROM facts ORDER BY fact = 'Clock drift was 5ms'");
      expect((await call('delete_page', { slug: BOB, force: true })).isError).toBe(false);
      await runExtractFacts(engine, { sourceId: SRC });
      expect(await engine.executeRaw('SELECT id FROM facts WHERE id = $1 AND expired_at IS NOT NULL', [kept!.id])).toHaveLength(1);

      const take = () => (how === 'purge' ? call('delete_page', { slug: talk, force: true, purge: true }) : call('forget', { id: String(spoken!.id) }));
      expect((await take()).isError).toBe(false);
      expect((await call('restore_page', { slug: BOB, force: true })).text).toContain('restored');
      await runExtractFacts(engine, { sourceId: SRC, slugs: [BOB] });
      expect((await call('get_page', { slug: BOB })).text).toContain('| Clock drift was -5ms |');
      expect((await recallActive(BOB)).facts.map(f => f.fact)).toEqual(['Clock drift was -5ms']);
    });

    test('a forget stops before it takes a fact with another comma from a deleted page that can still be restored', async () => {
      const talk = 'conversations/drift-comma';
      const fence = '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | Clock drift was seen, twice by Bob | fact | 1.0 | world | medium | | | manual | |\n';
      await importFromContent(engine, BOB, `---\ntype: person\ntitle: Bob Example\n---\n\nBob Example works on design.\n\n## Facts\n\n<!--- gbrain:facts:begin -->\n${fence}<!--- gbrain:facts:end -->\n`, { noEmbed: true, sourceId: SRC });
      await runExtractFacts(engine, { sourceId: SRC, slugs: [BOB] });
      await seedConversationPage(talk, 'Clock drift was seen twice by Bob');
      await engine.insertFacts([{ entity_slug: BOB, fact: 'Clock drift was seen twice by Bob', kind: 'fact', visibility: 'world', source: CONV_SOURCE, source_markdown_slug: talk, row_num: 1 }], { source_id: SRC });
      const [kept, spoken] = await engine.executeRaw<{ id: number }>("SELECT id FROM facts ORDER BY fact = 'Clock drift was seen twice by Bob'");
      expect((await call('delete_page', { slug: BOB, force: true })).isError).toBe(false);
      await runExtractFacts(engine, { sourceId: SRC });
      expect(await engine.executeRaw('SELECT id FROM facts WHERE id = $1 AND expired_at IS NOT NULL', [kept!.id])).toHaveLength(1);

      const take = () => call('forget', { id: String(spoken!.id) });
      const refused = await take();
      expect([refused.isError, refused.text.includes('claim_similar'), refused.text.includes(`#${kept!.id}`), refused.text.includes(BOB)]).toEqual([true, true, true, true]);
      expect(await tombstoneCount()).toBe(0);
      expect(await engine.executeRaw('SELECT 1 FROM fact_withdrawals')).toEqual([]);

      expect((await call('restore_page', { slug: BOB, force: true })).text).toContain('restored');
      await runExtractFacts(engine, { sourceId: SRC, slugs: [BOB] });
      expect((await call('get_page', { slug: BOB })).text).toContain('| Clock drift was seen, twice by Bob |');
      expect(await engine.executeRaw('SELECT id FROM facts WHERE id = $1 AND expired_at IS NULL', [kept!.id])).toHaveLength(1);

      // In other words first, as the refusal says; then nothing stands in the way.
      expect((await rememberFor('Clock drift was seen two times', BOB, { replaces: String(kept!.id) })).status).toBe('superseded');
      expect((await take()).isError).toBe(false);
      await runExtractFacts(engine, { sourceId: SRC, slugs: [BOB] });
      expect((await recallActive(BOB)).facts.map(f => f.fact)).toEqual(['Clock drift was seen two times']);
    });

    test('a private fact that was forgotten does not retire the shared one with the other sign when its conversation is read again', async () => {
      const talk = 'conversations/drift-shared';
      await seedConversationPage(talk, 'Clock drift was 5ms');
      const spoken = [{ entity_slug: BOB, fact: 'Clock drift was 5ms', kind: 'fact' as const, visibility: 'world' as const, source: CONV_SOURCE }];
      await publishConv(SRC, talk, spoken, { scope: 'full' });
      const { id } = JSON.parse((await call('remember', { fact: 'Clock drift was -5ms', entity: BOB, visibility: 'private', provenance: 'chat' })).text);
      expect((await call('forget', { id: String(id) })).isError).toBe(false);
      await publishConv(SRC, talk, [...spoken, { ...spoken[0]!, fact: 'Bob fixed the clock' }], { scope: 'full' });
      expect((await activeFactsFor(BOB)).map(f => f.fact).sort()).toEqual(['Bob fixed the clock', 'Clock drift was 5ms']);
    });

    test('a forgotten fact on a deleted page does not stop the purge of its opposite', async () => {
      const row = (fact: string, slug: string) => ({ entity_slug: BOB, fact, kind: 'fact' as const, visibility: 'world' as const, source: CONV_SOURCE, source_markdown_slug: slug, row_num: 1 });
      await seedConversationPage('conversations/one', 'Clock drift was -5ms');
      await seedConversationPage('conversations/two', 'Clock drift was 5ms');
      const { ids: [first] } = await engine.insertFacts([row('Clock drift was -5ms', 'conversations/one')], { source_id: SRC });
      const { ids: [second] } = await engine.insertFacts([row('Clock drift was 5ms', 'conversations/two')], { source_id: SRC });
      expect((await call('forget', { id: String(first) })).isError).toBe(false);
      expect((await call('delete_page', { slug: 'conversations/one', force: true })).isError).toBe(false);
      expect((await call('delete_page', { slug: 'conversations/two', force: true, purge: true })).isError).toBe(false);
    });

    test('AS-BEFORE-2: recall shows both facts since #13216; repair offers one of them and says that it differs, and a forget ends only the one it names', async () => {
      const seed = async () => {
        await engine.executeRaw('DELETE FROM facts');
        return (await engine.insertFacts(['Clock drift was -5ms', 'Clock drift was 5ms'].map((fact, i) => ({ entity_slug: ALICE, fact, kind: 'fact' as const, visibility: 'world' as const, source: CONV_SOURCE, source_markdown_slug: ALICE, row_num: i + 1 })), { source_id: SRC })).ids;
      };
      let ids = await seed();
      expect((await recallActive(ALICE)).facts).toHaveLength(2);
      expect((await findDuplicateFacts(engine, [SRC])).map(g => [g.class, g.retire.length, g.different])).toEqual([['same_entity', 1, [Number(ids[1])]]]);
      for (const left of [1, 0]) {
        expect((await call('forget', { id: String(ids[1 - left]) })).isError).toBe(false);
        expect(await activeFactsFor(ALICE)).toHaveLength(left);
      }
      await engine.executeRaw('DELETE FROM fact_withdrawals');
      ids = await seed();
      const dry = JSON.parse((await call('purge_fact', { id: ids[0]!, dry_run: true })).text) as Record<string, unknown>;
      expect(Object.keys(dry)).not.toContain('lookalike_fact_ids');
    });

    test('AS-BEFORE-3: a look-alike saved without an entity is a duplicate, linking the first retires only its own copy, and forget leaves none', async () => {
      const unlinked = (fact: string) => call('remember', { fact, kind: 'fact', visibility: 'world', provenance: 'user-manual', content_origin: 'user_said', infer_entity: false }).then(r => JSON.parse(r.text) as { status: string });
      expect((await unlinked('Primary /App backup /App')).status).toBe('inserted');
      expect((await unlinked('Primary /App backup /app')).status).toBe('duplicate');
      const linked = await rememberFor('Primary /App backup /App', ALICE, { kind: 'fact' });
      expect(linked.status).toBe('superseded');
      expect((await call('forget', { id: linked.id })).isError).toBe(false);
      expect(await engine.executeRaw('SELECT fact FROM facts WHERE expired_at IS NULL')).toEqual([]);
    });

    test('AS-BEFORE-4: a look-alike never redirects the save to another fact by similarity', async () => {
      const model = 'openai:text-embedding-3-large';
      await engine.setConfig('facts.supersession_thresholds', JSON.stringify({ [`${model}@1536`]: 0.90 }));
      const vec = (cos: number) => { const v = new Float32Array(1536); v[0] = cos; v[1] = Math.sqrt(Math.max(0, 1 - cos * cos)); return v; };
      for (const [fact, cos] of [['Temp dropped to -5 C', 1], ['Temp dropped to 6 C', 0.985]] as const) {
        await engine.insertFact({ fact, kind: 'fact', entity_slug: ALICE, visibility: 'world', source: 'user-manual', embedding: vec(cos), embedding_model: model }, { source_id: SRC });
      }
      const decision = await decideSingleFact(engine, SRC, { fact: 'Temp dropped to 5 C', kind: 'fact', visibility: 'world', entity_slug: ALICE }, vec(0.99), model, 'user-manual');
      expect([decision.status, decision.candidate?.fact]).toEqual(['inserted', undefined]);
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
