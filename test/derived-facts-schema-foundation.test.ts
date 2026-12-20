/**
 * Slice 1a (DERIVED-287200) minimal schema foundation suite:
 * - v357 schema, widened pipeline CHECK, closed-enum outcome CHECK, partial indexes
 * - v357 cryptographic content-hash seeding (skips mid-extraction edits even when
 *   p.updated_at <= s.updated_at, active facts-absorb jobs, active facts-backstop
 *   effects, segmented pages, and soft-deleted pages), grandfather cutoff, idempotency
 * - extraction-watermark.ts: watermark_updated_at, strict mode, non-destructive
 *   setExtractionReceipt(null) preserving coverage columns while clearing watermark/receipt
 * - Write-receipt compaction authority guard aligned across compactReceipt,
 *   compactWriteReceiptsDetailed, housekeepReceipts, listCompactableReceipts, and
 *   gbrain repair receipt-compaction preview
 * - Static deletion/graduation inventory registration
 * - Real PG16 EXPLAIN proof that page_extraction_state_due_idx excludes legacy
 *   outcome IS NULL watermark rows and indexes active due outcomes cleanly
 *
 * Dual-engine: runs on PGLite and PostgreSQL 16 via testBackends().
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import {
  commitExtractionPlan,
  planExtraction,
  readExtractionReceipt,
  readPageWatermark,
  setExtractionReceipt,
} from '../src/core/extraction-watermark.ts';
import {
  compactReceipt,
  compactWriteReceiptsDetailed,
} from '../src/core/persistence/journal.ts';
import { hasUncoveredDerivedAuthoritySql } from '../src/core/engine-sql/derived-authority-guard.ts';
import { housekeepReceipts } from '../src/core/persistence/compaction-pass.ts';
import { listCompactableReceipts } from '../src/core/engine-sql/persistence-housekeeping.ts';
import { receiptCompactionRepair } from '../src/core/repair/receipt-compaction.ts';
import { v357 } from '../src/core/schema-migrations/v357-derived-coverage-state.ts';
import { DELETION_INVENTORY_BY_TABLE } from '../src/core/deletion-inventory.ts';
import { GRADUATION_INVENTORY } from '../src/core/persistence/graduation-inventory.ts';
// testBackends imported above
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const FACTS_DURABLE_SINCE_KEY = 'derived.facts_durable_since_at';
const ALL_PIPELINES = [
  'facts_backstop',
  'extract_atoms',
  'conversation_facts',
  'embeddings',
  'links',
  'remote_mention_links',
  'synopsis',
  'dream_summary',
] as const;
const ALL_OUTCOMES = [
  'pending',
  'deferred',
  'failed',
  'uncertain_reconciling',
  'covered_populated',
  'covered_empty',
  'partial_truncated',
  'skipped_policy',
  'budget_exhausted',
  'ambiguous_held',
] as const;

const sha256Hex = (text: string) => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');

async function seedPage(
  engine: BrainEngine,
  opts: {
    slug: string;
    sourceId?: string;
    body?: string;
    bodyStorage?: 'inline' | 'segmented';
    deletedAtSql?: string;
    updatedAtSql?: string;
  },
): Promise<{ id: number; slug: string; sourceId: string; revision: string; body: string }> {
  const sourceId = opts.sourceId ?? 'default';
  const body = opts.body ?? `# ${opts.slug}\n\nAlice Example met Bob Example at Acme Example.`;
  const rev = randomUUID();
  const bodyStorage = opts.bodyStorage ?? 'inline';
  const updatedAtExpr = opts.updatedAtSql ?? 'now()';
  const deletedAtExpr = opts.deletedAtSql ?? 'NULL';
  await engine.executeRaw(
    `INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2) ON CONFLICT (id) DO NOTHING`,
    [sourceId, `/tmp/${sourceId}`],
  );
  const isSegmented = bodyStorage === 'segmented';
  const [row] = await engine.executeRaw<{ id: number; knowledge_revision: string }>(
    `INSERT INTO pages (
       slug, source_id, title, type, compiled_truth, timeline, body_storage, body_bytes,
       knowledge_revision, deleted_at, updated_at
     )
     VALUES ($1, $2, $3, 'entity', $4, $5, $6, $7, $8::uuid, ${deletedAtExpr}, ${updatedAtExpr})
     RETURNING id, knowledge_revision::text AS knowledge_revision`,
    [
      opts.slug,
      sourceId,
      opts.slug,
      isSegmented ? null : body,
      isSegmented ? null : '',
      bodyStorage,
      Buffer.from(body, 'utf8').length,
      rev,
    ],
  );
  return {
    id: Number(row!.id),
    slug: opts.slug,
    sourceId,
    revision: String(row!.knowledge_revision),
    body,
  };
}

async function seedWriteRequest(
  engine: BrainEngine,
  opts: { id?: string; sourceId?: string; slug?: string; state?: string; completedAtSql?: string },
): Promise<string> {
  const id = opts.id ?? randomUUID();
  const state = opts.state ?? 'committed';
  const sourceId = opts.sourceId ?? 'default';
  const completedAtExpr = opts.completedAtSql ?? "now() - interval '60 days'";
  const slug = opts.slug ?? `req-slug-${id.slice(0, 8)}`;
  await engine.executeRaw(
    `INSERT INTO persistence_requests (
       id, request_id, operation, source_id, source_incarnation, slug, digest,
       intent, authority, intent_bytes, terminal_reservation,
       principal_kind, principal_id, client_request_id, state, completed_at
     )
     VALUES (
       $1::uuid, $1::uuid, 'put_page', $7::text, $4::uuid, $5::text, $6::text,
       '{"kind":"managed_sync_write"}'::jsonb, '{}'::jsonb, 32, 4096,
       'local_cli', 'owner', $2::text, $3::text, ${completedAtExpr}
     )`,
    [id, `req:${id}`, state, randomUUID(), slug, `dig:${id}`, sourceId],
  );
  return id;
}

describe('Slice 1a static inventories', () => {
  test('page_extraction_state is registered in deletion and graduation inventories', () => {
    const delEntry = DELETION_INVENTORY_BY_TABLE.get('page_extraction_state');
    expect(delEntry).toBeDefined();
    expect(delEntry!.columns).toContain('covered_revision');
    expect(delEntry!.columns).toContain('covered_extractable_hash');
    expect(delEntry!.columns).toContain('policy_hash');
    expect(delEntry!.columns).toContain('lineage_hash');
    expect(delEntry!.columns).toContain('outcome');
    expect(delEntry!.columns).toContain('last_attempted_revision');
    expect(delEntry!.columns).toContain('last_error_code');
    expect(delEntry!.columns).toContain('write_policy');
    expect(delEntry!.columns).toContain('in_flight_owner');
    expect(delEntry!.columns).toContain('in_flight_idempotency_key');
    expect(delEntry!.columns).toContain('provider_batch_ref');

    const gradEntry = GRADUATION_INVENTORY.entries.find((entry) => entry.relation === 'page_extraction_state');
    expect(gradEntry).toBeDefined();
    expect(gradEntry!.class).toBe('carry');
  });
});

for (const backend of testBackends()) {
  describe(`Slice 1a schema foundation (${backend})`, () => {
    let engine: BrainEngine;
    let pgCleanup: (() => Promise<void>) | null = null;

    beforeAll(async () => {
      if (backend === 'postgres') {
        const iso = await isolatedPersistencePostgres(requirePostgresTestDatabase());
        pgCleanup = iso.close;
        engine = iso.engine;
      } else {
        const pgl = new PGLiteEngine();
        await pgl.connect({});
        await pgl.initSchema();
        engine = pgl;
      }
    }, 60_000);

    afterAll(async () => {
      if (pgCleanup) await pgCleanup();
      else await engine?.disconnect();
    }, 60_000);

    test('fresh install creates validated CHECK constraints, both partial indexes, and leaves grandfather cutoff unset on empty DB', async () => {
      expect(await engine.getConfig(FACTS_DURABLE_SINCE_KEY)).toBeNull();

      const idxs = await engine.executeRaw<{ indexname: string; indexdef: string }>(
        `SELECT indexname, indexdef FROM pg_indexes
          WHERE tablename = 'page_extraction_state'
            AND indexname IN ('page_extraction_state_due_idx', 'page_extraction_state_authority_req_idx')
          ORDER BY indexname`,
      );
      expect(idxs.map((r) => r.indexname)).toEqual([
        'page_extraction_state_authority_req_idx',
        'page_extraction_state_due_idx',
      ]);
      const dueDef = idxs.find((r) => r.indexname === 'page_extraction_state_due_idx')!.indexdef;
      expect(dueDef).toContain('pending');
      expect(dueDef).toContain('uncertain_reconciling');
      expect(dueDef.toLowerCase()).not.toContain('outcome is null');

      const page = await seedPage(engine, { slug: 'check-constraints-page' });
      for (const pipeline of ALL_PIPELINES) {
        await engine.executeRaw(
          `INSERT INTO page_extraction_state (page_id, pipeline, pipeline_version, outcome)
           VALUES ($1, $2, 1, 'pending')
           ON CONFLICT (page_id, pipeline) DO UPDATE SET outcome = EXCLUDED.outcome`,
          [page.id, pipeline],
        );
      }
      await expect(
        engine.executeRaw(
          `INSERT INTO page_extraction_state (page_id, pipeline, pipeline_version)
           VALUES ($1, 'invalid_pipeline_name', 1)`,
          [page.id],
        ),
      ).rejects.toThrow();

      for (const outcome of [...ALL_OUTCOMES, null]) {
        await engine.executeRaw(
          `UPDATE page_extraction_state SET outcome = $2 WHERE page_id = $1 AND pipeline = 'facts_backstop'`,
          [page.id, outcome],
        );
      }
      await expect(
        engine.executeRaw(
          `UPDATE page_extraction_state SET outcome = 'bogus_outcome' WHERE page_id = $1 AND pipeline = 'facts_backstop'`,
          [page.id],
        ),
      ).rejects.toThrow();
    });

    test('v357 upgrade seeding uses cryptographic SHA-256 content match, skips mid-extraction edits / active work / segmented / soft-deleted, and is idempotent', async () => {
      const idleUtf8Body = '# Café — résumé 🚀\n\nAlice Example founded Acme Example in Zürich.';
      const idlePage = await seedPage(engine, {
        slug: 'seed-idle-utf8',
        body: idleUtf8Body,
        updatedAtSql: "now() - interval '1 hour'",
      });
      const truncBody = '# Truncated idle page\n\nAlice Example notes.';
      const truncPage = await seedPage(engine, {
        slug: 'seed-idle-truncated',
        body: truncBody,
        updatedAtSql: "now() - interval '1 hour'",
      });
      const oldBody = '# Original body before mid-extraction edit';
      const newBody = '# Edited body committed while old extraction was in flight';
      const midEditPage = await seedPage(engine, {
        slug: 'seed-mid-extraction-edit',
        body: newBody,
        updatedAtSql: "now() - interval '10 minutes'",
      });
      const activeJobPage = await seedPage(engine, {
        slug: 'seed-active-job',
        body: '# Active facts-absorb job page',
        updatedAtSql: "now() - interval '1 hour'",
      });
      const activeEffectPage = await seedPage(engine, {
        slug: 'seed-active-effect',
        body: '# Active facts-backstop effect page',
        updatedAtSql: "now() - interval '1 hour'",
      });
      const segmentedPage = await seedPage(engine, {
        slug: 'seed-segmented',
        body: '# Segmented placeholder',
        bodyStorage: 'segmented',
        updatedAtSql: "now() - interval '1 hour'",
      });
      const deletedPage = await seedPage(engine, {
        slug: 'seed-soft-deleted',
        body: '# Soft-deleted page',
        deletedAtSql: "now() - interval '10 minutes'",
        updatedAtSql: "now() - interval '1 hour'",
      });

      const insertPreV357Watermark = async (
        pageId: number,
        bodyForHash: string,
        opts: { truncated?: boolean; updatedAtSql?: string } = {},
      ) => {
        const bytes = Buffer.from(bodyForHash, 'utf8').length;
        const hash = sha256Hex(bodyForHash);
        const truncJson = opts.truncated
          ? JSON.stringify({ kind: 'head', pipeline: 'facts_backstop', processed_chars: 10, total_chars: 20 })
          : null;
        await engine.executeRaw(
          `INSERT INTO page_extraction_state (
             page_id, pipeline, pipeline_version, watermark_bytes, watermark_sha256,
             input_truncated, covered_revision, outcome, updated_at
           )
           VALUES ($1, 'facts_backstop', 1, $2, $3, $4::jsonb, NULL, NULL, ${opts.updatedAtSql ?? 'now()'})`,
          [pageId, bytes, hash, truncJson],
        );
      };

      await insertPreV357Watermark(idlePage.id, idleUtf8Body);
      await insertPreV357Watermark(truncPage.id, truncBody, { truncated: true });
      // Mid-extraction edit: s.updated_at (now()) is LATER than p.updated_at (10m ago),
      // and there is only a dead job (no active/waiting job) — timestamp check would misfire,
      // but cryptographic SHA-256 mismatch MUST keep it unseeded.
      await insertPreV357Watermark(midEditPage.id, oldBody, { updatedAtSql: 'now()' });
      await engine.executeRaw(
        `INSERT INTO minion_jobs (name, status, submission_authority, claim_generation, data)
         VALUES ('facts-absorb', 'dead', '{"kind":"owner"}'::jsonb, 0, jsonb_build_object('slug', $1::text, 'sourceId', 'default'))`,
        [midEditPage.slug],
      );

      await insertPreV357Watermark(activeJobPage.id, activeJobPage.body);
      await engine.executeRaw(
        `INSERT INTO minion_jobs (name, status, submission_authority, claim_generation, data)
         VALUES ('facts-absorb', 'waiting', '{"kind":"owner"}'::jsonb, 0, jsonb_build_object('slug', $1::text, 'sourceId', 'default'))`,
        [activeJobPage.slug],
      );

      await insertPreV357Watermark(activeEffectPage.id, activeEffectPage.body);
      const effReqId = await seedWriteRequest(engine, { slug: activeEffectPage.slug });
      await engine.executeRaw(
        `INSERT INTO persistence_effects (request_id, kind, state, revision, data)
         VALUES ($1::uuid, 'facts-backstop', 'queued', $2::uuid, jsonb_build_object('page_id', $3::text))`,
        [effReqId, randomUUID(), String(activeEffectPage.id)],
      );

      await insertPreV357Watermark(segmentedPage.id, segmentedPage.body);
      await insertPreV357Watermark(deletedPage.id, deletedPage.body);

      await v357.handler!(engine);

      const cutoff1 = await engine.getConfig(FACTS_DURABLE_SINCE_KEY);
      expect(cutoff1).toBeTruthy();

      const readRow = async (pageId: number) => {
        const [r] = await engine.executeRaw<{ covered_revision: string | null; outcome: string | null }>(
          `SELECT covered_revision, outcome FROM page_extraction_state WHERE page_id = $1 AND pipeline = 'facts_backstop'`,
          [pageId],
        );
        return r!;
      };

      expect(await readRow(idlePage.id)).toEqual({ covered_revision: idlePage.revision, outcome: 'covered_populated' });
      expect(await readRow(truncPage.id)).toEqual({ covered_revision: truncPage.revision, outcome: 'partial_truncated' });
      expect(await readRow(midEditPage.id)).toEqual({ covered_revision: null, outcome: null });
      expect(await readRow(activeJobPage.id)).toEqual({ covered_revision: null, outcome: null });
      expect(await readRow(activeEffectPage.id)).toEqual({ covered_revision: null, outcome: null });
      expect(await readRow(segmentedPage.id)).toEqual({ covered_revision: null, outcome: null });
      expect(await readRow(deletedPage.id)).toEqual({ covered_revision: null, outcome: null });

      // Idempotency: running v357 again preserves existing rows and cutoff untouched.
      await v357.handler!(engine);
      expect(await engine.getConfig(FACTS_DURABLE_SINCE_KEY)).toBe(cutoff1);
      expect(await readRow(idlePage.id)).toEqual({ covered_revision: idlePage.revision, outcome: 'covered_populated' });
      expect(await readRow(midEditPage.id)).toEqual({ covered_revision: null, outcome: null });
    });

    test('commitExtractionPlan stamps watermark_updated_at + strict throws; setExtractionReceipt(null) clears watermark & receipt without deleting coverage columns', async () => {
      const page = await seedPage(engine, { slug: 'watermark-receipt-page' });
      const plan = planExtraction(page.body, null, { cap: 20, pipeline: 'facts_backstop', emptyTail: 'skip' });
      await commitExtractionPlan(engine, page.id, plan, { strict: true });

      const authReq = await seedWriteRequest(engine, { slug: page.slug });
      await engine.executeRaw(
        `UPDATE page_extraction_state
            SET outcome = 'covered_populated',
                covered_revision = $2,
                authority_request_id = $3::uuid,
                failure_budget_spent = 2
          WHERE page_id = $1 AND pipeline = 'facts_backstop'`,
        [page.id, page.revision, authReq],
      );

      const [before] = await engine.executeRaw<{
        watermark_bytes: string | null;
        watermark_sha256: string | null;
        watermark_updated_at: string | null;
        input_truncated: unknown;
      }>(
        `SELECT watermark_bytes::text, watermark_sha256, watermark_updated_at::text, input_truncated
           FROM page_extraction_state WHERE page_id = $1 AND pipeline = 'facts_backstop'`,
        [page.id],
      );
      expect(before!.watermark_bytes).toBe(String(plan.next.bytes));
      expect(before!.watermark_sha256).toBe(plan.next.sha256);
      expect(before!.watermark_updated_at).toBeTruthy();
      expect(before!.input_truncated).not.toBeNull();

      await setExtractionReceipt(engine, page.id, 'facts_backstop', null);
      expect(await readExtractionReceipt(engine, page.id, 'facts_backstop')).toBeNull();
      const wm = await readPageWatermark(engine, page.sourceId, page.slug, 'facts_backstop');
      expect(wm.stored).toBeNull();

      const [after] = await engine.executeRaw<{
        outcome: string | null;
        covered_revision: string | null;
        authority_request_id: string | null;
        failure_budget_spent: number;
        watermark_bytes: string | null;
        watermark_sha256: string | null;
        watermark_updated_at: string | null;
        input_truncated: unknown;
      }>(
        `SELECT outcome, covered_revision, authority_request_id::text, failure_budget_spent,
                watermark_bytes::text, watermark_sha256, watermark_updated_at::text, input_truncated
           FROM page_extraction_state WHERE page_id = $1 AND pipeline = 'facts_backstop'`,
        [page.id],
      );
      expect(after).toEqual({
        outcome: 'covered_populated',
        covered_revision: page.revision,
        authority_request_id: authReq,
        failure_budget_spent: 2,
        watermark_bytes: null,
        watermark_sha256: null,
        watermark_updated_at: null,
        input_truncated: null,
      });

      // Strict mode propagates DB errors instead of swallowing them.
      await expect(
        commitExtractionPlan(engine, -999_999, plan, { strict: true }),
      ).rejects.toThrow();
    });

    test('compaction authority guard protects uncovered receipts across compactReceipt, compactWriteReceiptsDetailed, housekeepReceipts, listCompactableReceipts, and repair preview until covered', async () => {
      const page = await seedPage(engine, { slug: 'compaction-guard-page' });
      const protectedReq = await seedWriteRequest(engine, {
        slug: page.slug,
        completedAtSql: "now() - interval '60 days'",
      });
      await engine.executeRaw(
        `INSERT INTO page_extraction_state (
           page_id, pipeline, pipeline_version, outcome, authority_request_id
         )
         VALUES ($1, 'facts_backstop', 1, 'pending', $2::uuid)`,
        [page.id, protectedReq],
      );

      // 1. Direct lock check + compactReceipt refusal
      expect(await hasUncoveredDerivedAuthoritySql(engine, protectedReq)).toBe(true);
      const lockedAttempt = await compactReceipt(engine, {
        id: protectedReq,
        principal_kind: 'local_cli',
        principal_id: 'owner',
      });
      expect(lockedAttempt).toEqual({ skipped: 'unfinished_effect' });

      // 2. listCompactableReceipts (COMPACTABLE_RECEIPTS_SQL) excludes protected receipt
      const listedBefore = await listCompactableReceipts<{ id: string }>(engine as never, 30);
      expect(listedBefore.some((r) => r.id === protectedReq)).toBe(false);

      // 3. repair receipt-compaction preview excludes protected receipt (zero preview/apply drift)
      const previewBefore = await receiptCompactionRepair.plan(
        engine,
        { brain_id: 'test-brain', source_ids: ['default'] },
        null,
        { apply: false, olderThan: '30d' },
      );
      expect(previewBefore.items.some((i) => i.slug === `receipt:${protectedReq}`)).toBe(false);

      // 4. compactWriteReceiptsDetailed leaves protected receipt uncompacted
      await compactWriteReceiptsDetailed(engine, 30);
      const [stillOpen] = await engine.executeRaw<{ compacted: boolean }>(
        `SELECT compacted FROM persistence_requests WHERE id = $1::uuid`,
        [protectedReq],
      );
      expect(stillOpen!.compacted).toBe(false);

      // 5. housekeepReceipts (early floor compaction) also excludes protected receipt
      await engine.executeRaw(
        `INSERT INTO persistence_counters (key, terminal_bytes) VALUES ('brain', 999999999999)
         ON CONFLICT (key) DO UPDATE SET terminal_bytes = EXCLUDED.terminal_bytes`,
      );
      await engine.executeRaw(
        `INSERT INTO config (key, value) VALUES ('persistence.housekeeping.receipt_target_bytes', '1')
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      );
      await housekeepReceipts(engine);
      const [afterHousekeep] = await engine.executeRaw<{ compacted: boolean }>(
        `SELECT compacted FROM persistence_requests WHERE id = $1::uuid`,
        [protectedReq],
      );
      expect(afterHousekeep!.compacted).toBe(false);

      // Transition to covered_populated -> receipt becomes compactable across every surface.
      await engine.executeRaw(
        `UPDATE page_extraction_state
            SET outcome = 'covered_populated', covered_revision = $2
          WHERE page_id = $1 AND pipeline = 'facts_backstop'`,
        [page.id, page.revision],
      );
      expect(await hasUncoveredDerivedAuthoritySql(engine, protectedReq)).toBe(false);

      const listedAfter = await listCompactableReceipts<{ id: string }>(engine as never, 30);
      expect(listedAfter.some((r) => r.id === protectedReq)).toBe(true);

      const previewAfter = await receiptCompactionRepair.plan(
        engine,
        { brain_id: 'test-brain', source_ids: ['default'] },
        null,
        { apply: false, olderThan: '30d' },
      );
      expect(previewAfter.items.some((i) => i.slug === `receipt:${protectedReq}`)).toBe(true);

      const compacted = await compactReceipt(engine, {
        id: protectedReq,
        principal_kind: 'local_cli',
        principal_id: 'owner',
      });
      expect('freed_bytes' in compacted).toBe(true);
    });

    if (backend === 'postgres') {
      test('PG16 EXPLAIN proves page_extraction_state_due_idx skips legacy outcome IS NULL watermark rows and indexes active due rows', async () => {
        await engine.executeRaw(
          `INSERT INTO sources (id, name, local_path) VALUES ('pg-explain', 'pg-explain', '/tmp/pg-explain') ON CONFLICT (id) DO NOTHING`,
        );
        await engine.executeRaw(
          `INSERT INTO pages (slug, source_id, title, type, compiled_truth, body_bytes, knowledge_revision)
           SELECT 'legacy-wm-' || g, 'pg-explain', 'Legacy ' || g, 'entity', 'body ' || g, 10, gen_random_uuid()
           FROM generate_series(1, 500) g`,
        );
        await engine.executeRaw(
          `INSERT INTO page_extraction_state (page_id, pipeline, pipeline_version, watermark_bytes, watermark_sha256, outcome)
           SELECT id, 'facts_backstop', 1, 10, 'abc', NULL
           FROM pages WHERE source_id = 'pg-explain'`,
        );
        // Mark exactly 1 row as actively due
        await engine.executeRaw(
          `UPDATE page_extraction_state
              SET outcome = 'pending', first_pending_at = now()
            WHERE page_id = (SELECT id FROM pages WHERE slug = 'legacy-wm-1' AND source_id = 'pg-explain')
              AND pipeline = 'facts_backstop'`,
        );
        await engine.executeRaw('ANALYZE page_extraction_state');

        const planRows = await engine.executeRaw<{ 'QUERY PLAN': Array<{ Plan: Record<string, unknown> }> }>(
          `EXPLAIN (ANALYZE, FORMAT JSON)
           SELECT page_id FROM page_extraction_state
            WHERE pipeline = 'facts_backstop'
              AND outcome IN ('pending', 'deferred', 'failed', 'uncertain_reconciling')
            ORDER BY first_pending_at ASC NULLS LAST
            LIMIT 10`,
        );
        const planJson = JSON.stringify(planRows[0]!['QUERY PLAN'][0]!.Plan);
        expect(planJson).toContain('page_extraction_state_due_idx');
        expect(planJson).toContain('"Actual Rows":1');
      });
    }
  });
}
