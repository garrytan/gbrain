/**
 * Native PostgreSQL E2E verification for v1 purge_fact mirrored timeline_entries
 * cascade across direct active purge and two-step withdraw -> purge, covering
 * all derived views (facts, timeline_entries, content_chunks, chunk_fts, takes,
 * open_loops, pages, page_versions, raw_data, searchKeyword, recall),
 * resurrection refusal, reconnect persistence, and positive controls.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { operations } from '../../src/core/operations.ts';
import { registerLocalWriter } from '../../src/core/persistence/identity.ts';
import { verifyFactPurge, type PurgeReceipt } from '../../src/core/facts/purge-verify.ts';
import { planFactPurge } from '../../src/core/facts/purge.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { createSegmentedPage } from '../helpers/segmented-page.ts';
import { withEnv } from '../helpers/with-env.ts';

const DB_URL = process.env.DATABASE_URL;
const opsByName = new Map(operations.map((o) => [o.name, o]));

const makeCtx = (engine: PostgresEngine, tempRoot: string): OperationContext => ({
  engine,
  config: { sources: [{ id: 'default', name: 'default', path: join(tempRoot, 'nonexistent-repo') }] } as unknown as OperationContext['config'],
  sourceId: 'default',
  remote: false,
  dryRun: false,
  logger: { info() {}, warn() {}, error() {} },
});

async function callOp<T = Record<string, unknown>>(engine: PostgresEngine, tempRoot: string, name: string, params: Record<string, unknown>): Promise<T> {
  const op = opsByName.get(name);
  if (!op) throw new Error(`Unknown op: ${name}`);
  return (await op.handler(makeCtx(engine, tempRoot), params)) as T;
}

describe.skipIf(!DB_URL)('purge_fact mirrored timeline_entries cascade (Native PostgreSQL)', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'gbrain-purge-mirrored-pg-'));
  const homeDir = join(tempRoot, 'home');
  let engine: PostgresEngine;
  let dbUrl = '';
  let closeDb: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    const iso = await isolatedPersistencePostgres(DB_URL!);
    engine = iso.engine;
    dbUrl = iso.databaseUrl;
    closeDb = iso.close;
    await withEnv({ GBRAIN_HOME: homeDir }, () => registerLocalWriter(engine, 'cli'));
    await importFromContent(engine, 'people/devon-example', '---\ntype: "person"\ntitle: "Devon Example"\n---\n# Devon Example\n\nFounder at Acme Example.\n', { noEmbed: true, sourceId: 'default' });
    await importFromContent(engine, 'notes/derived-pg-child', '---\ntype: "note"\ntitle: "Derived PG Child"\n---\n# Derived PG Child\n\nDerived summary.\n', { noEmbed: true, sourceId: 'default' });
  }, 120_000);

  afterAll(async () => {
    await closeDb?.().catch(() => {});
    rmSync(tempRoot, { recursive: true, force: true });
  });

  test('direct active purge and two-step withdraw->purge leave zero residue across all PG derived views and persist across reconnect', async () => {
    await withEnv({ GBRAIN_HOME: homeDir }, async () => {
      const devon = await engine.getPage('people/devon-example', { sourceId: 'default' });
      const derived = await engine.getPage('notes/derived-pg-child', { sourceId: 'default' });
      expect(devon).toBeTruthy();
      expect(derived).toBeTruthy();

      // Positive controls
      await engine.executeRaw(`INSERT INTO raw_data (page_id, source, data) VALUES ($1, 'ctrl', $2::text::jsonb)`, [devon!.id, JSON.stringify({ marker: 'PG-CTRL-RAW-91' })]);
      await engine.addTimelineEntriesBatch([{ slug: 'people/devon-example', date: '2026-12-20', source: 'meeting', summary: 'Positive control timeline PG-CTRL-TL-92', detail: 'unrelated_ctrl', source_id: 'default' }]);
      await callOp(engine, tempRoot, 'remember', { entity: 'people/devon-example', fact: 'Devon leads engineering PG-CTRL-FACT-93.', provenance: 'ctrl', visibility: 'world', request_id: randomUUID() });

      // Fact A: direct active purge
      const claimA = 'Draft term sheet 18M credits for Acme Example (PG-DIRECT-PURGE-A1).';
      const remA = await callOp(engine, tempRoot, 'remember', { entity: 'people/devon-example', fact: claimA, provenance: 'synth-a', visibility: 'world', request_id: randomUUID() });
      const factIdA = Number(remA.fact_id ?? remA.id);
      await engine.addTimelineEntriesBatch([
        { slug: 'people/devon-example', date: '2026-12-22', source: 'event_fact', summary: 'Mirrored PG direct event (PG-DIRECT-PURGE-A1).', detail: `fact_id=${factIdA}`, source_id: 'default' },
        { slug: 'people/devon-example', date: '2026-12-22', source: 'event_fact', summary: 'Prefix neighbor PG control (PG-CTRL-PREFIX-94).', detail: `fact_id=${factIdA}0`, source_id: 'default' },
      ]);
      await engine.executeRaw(`INSERT INTO takes (page_id, row_num, claim, kind, holder, source) VALUES ($1, 1, $2, 'claim', 'people/devon-example', 'synth-a')`, [devon!.id, claimA]);
      await engine.executeRaw(`INSERT INTO open_loops (source_id, dedup_key, loop_type, summary, fact_id, page_slug, status, detector) VALUES ('default', 'pg-loop-a1', 'commitment_owed_by_me', $1, $2, 'people/devon-example', 'open', 'manual')`, ['Loop PG-DIRECT-PURGE-A1', factIdA]);
      await engine.executeRaw(`INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id) VALUES ('pages', $1, 'facts', $2) ON CONFLICT DO NOTHING`, [String(derived!.id), String(factIdA)]);

      // Index mirrored timeline lexeme into an unrewritten sibling page's search_vector via trg_pages_search_vector
      await engine.addTimelineEntriesBatch([
        { slug: 'notes/derived-pg-child', date: '2026-12-22', source: 'event_fact', summary: 'PG sibling mirrored vector token PGQUARTZ88 (PG-DIRECT-PURGE-A1).', detail: `fact_id=${factIdA}`, source_id: 'default' },
      ]);
      await engine.executeRaw(`UPDATE pages SET title = title WHERE source_id='default' AND slug='notes/derived-pg-child'`);
      expect((await engine.executeRaw(`SELECT slug FROM pages WHERE source_id='default' AND search_vector @@ plainto_tsquery('english', 'PGQUARTZ88')`)).length).toBe(1);

      const dryA = await callOp(engine, tempRoot, 'purge_fact', { id: factIdA, dry_run: true }) as unknown as PurgeReceipt & { confirm_token: string; expected_revision: string };
      expect(dryA.stores.find((s) => s.store === 'mirrored_timeline_entries')).toMatchObject({ status: 'would_remove', removed: 2 });
      expect(dryA.residuals.find((r) => r.store === 'timeline_entries')).toBeUndefined();
      const purgeA = await callOp(engine, tempRoot, 'purge_fact', {
        id: factIdA,
        confirm: dryA.confirm_token,
        expected_revision: dryA.expected_revision,
        reason: 'PG direct purge',
        request_id: randomUUID(),
      }) as unknown as PurgeReceipt & { purge: { removed: Record<string, number> } };
      expect(purgeA.purge.removed.mirrored_timeline_entries).toBe(2);
      expect(purgeA.stores.find((s) => s.store === 'mirrored_timeline_entries')).toMatchObject({ status: 'deleted', removed: 2 });
      expect(purgeA.stores.find((s) => s.store === 'timeline_entries')).toMatchObject({ status: 'deleted', removed: 2 });

      // Fact B: two-step withdraw -> purge
      const claimB = 'Draft board reserve 9M credits for Acme Example (PG-TWOSTEP-PURGE-B2).';
      const remB = await callOp(engine, tempRoot, 'remember', { entity: 'people/devon-example', fact: claimB, provenance: 'synth-b', visibility: 'world', request_id: randomUUID() });
      const factIdB = Number(remB.fact_id ?? remB.id);
      await engine.addTimelineEntriesBatch([
        { slug: 'people/devon-example', date: '2026-12-22', source: 'event_fact', summary: 'Mirrored PG two-step event (PG-TWOSTEP-PURGE-B2).', detail: `fact_id=${factIdB}`, source_id: 'default' },
      ]);
      await engine.executeRaw(`INSERT INTO takes (page_id, row_num, claim, kind, holder, source) VALUES ($1, 2, $2, 'claim', 'people/devon-example', 'synth-b')`, [devon!.id, claimB]);
      await callOp(engine, tempRoot, 'forget_fact', { id: factIdB, reason: 'Withdraw before purge', request_id: randomUUID() });
      const dryB = await callOp(engine, tempRoot, 'purge_fact', { id: factIdB, dry_run: true }) as unknown as PurgeReceipt & { confirm_token: string; expected_revision: string };
      expect(dryB.stores.find((s) => s.store === 'mirrored_timeline_entries')).toMatchObject({ status: 'would_remove', removed: 1 });
      const purgeB = await callOp(engine, tempRoot, 'purge_fact', {
        id: factIdB,
        confirm: dryB.confirm_token,
        expected_revision: dryB.expected_revision,
        reason: 'PG two-step purge',
        request_id: randomUUID(),
      }) as unknown as PurgeReceipt & { purge: { removed: Record<string, number> } };
      expect(purgeB.purge.removed.mirrored_timeline_entries).toBe(1);
      expect(purgeB.stores.find((s) => s.store === 'mirrored_timeline_entries')).toMatchObject({ status: 'deleted', removed: 1 });

      const assertAllDerivedViewsClean = async (db: PostgresEngine) => {
        for (const [tok, fid] of [['PG-DIRECT-PURGE-A1', factIdA], ['PG-TWOSTEP-PURGE-B2', factIdB]] as const) {
          expect((await db.executeRaw(`SELECT id FROM facts WHERE fact ILIKE $1`, [`%${tok}%`])).length).toBe(0);
          expect((await db.executeRaw(`SELECT id FROM takes WHERE claim ILIKE $1`, [`%${tok}%`])).length).toBe(0);
          expect((await db.executeRaw(`SELECT id FROM timeline_entries WHERE btrim(COALESCE(detail,'')) = $1 OR summary ILIKE $2`, [`fact_id=${fid}`, `%${tok}%`])).length).toBe(0);
          expect((await db.executeRaw(`SELECT id FROM content_chunks WHERE chunk_text ILIKE $1`, [`%${tok}%`])).length).toBe(0);
          const [fts] = await db.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM chunk_fts WHERE search_vector @@ plainto_tsquery('english', $1)`, [tok]);
          expect(Number(fts?.n ?? 0)).toBe(0);
          expect((await db.executeRaw(`SELECT slug FROM pages WHERE compiled_truth ILIKE $1 OR COALESCE(timeline,'') ILIKE $1 OR search_vector @@ plainto_tsquery('english', $2)`, [`%${tok}%`, tok])).length).toBe(0);
          expect((await db.executeRaw(`SELECT id FROM page_versions WHERE compiled_truth ILIKE $1 OR COALESCE(timeline,'') ILIKE $1`, [`%${tok}%`])).length).toBe(0);
          expect((await db.executeRaw(`SELECT id FROM open_loops WHERE fact_id = $1`, [fid])).length).toBe(0);
          expect((await db.executeRaw(`SELECT id FROM links WHERE COALESCE(context,'') ILIKE $1`, [`%${tok}%`])).length).toBe(0);
          expect((await db.executeRaw(`SELECT id FROM raw_data WHERE data::text ILIKE $1`, [`%${tok}%`])).length).toBe(0);
          expect((await db.searchKeyword(tok, { sourceId: 'default' })).length).toBe(0);
          const rec = await callOp(db, tempRoot, 'recall', { query: tok, limit: 10 });
          expect(JSON.stringify(rec)).not.toContain(tok);
        }
        const tlApi = await db.getTimeline('people/devon-example', { sourceId: 'default' });
        const tlJson = JSON.stringify(tlApi);
        expect(tlJson).toContain('PG-CTRL-TL-92');
        expect(tlJson).toContain('PG-CTRL-PREFIX-94');
        expect(tlJson).not.toContain('PG-DIRECT-PURGE-A1');
        expect(tlJson).not.toContain('PG-TWOSTEP-PURGE-B2');
        expect((await db.executeRaw(`SELECT id FROM facts WHERE fact ILIKE '%PG-CTRL-FACT-93%' AND expired_at IS NULL`)).length).toBe(1);
        expect((await db.executeRaw(`SELECT id FROM raw_data WHERE data::text ILIKE '%PG-CTRL-RAW-91%'`)).length).toBe(1);
        expect((await db.executeRaw(`SELECT slug FROM pages WHERE source_id='default' AND search_vector @@ plainto_tsquery('english', 'PGQUARTZ88')`)).length).toBe(0);
        expect((await db.searchKeyword('PGQUARTZ88', { sourceId: 'default' })).length).toBe(0);
        expect((await db.executeRaw(`SELECT derived_id FROM needs_rederive WHERE derived_table='pages' AND derived_id=$1`, [String(derived!.id)])).length).toBe(1);
      };

      // Explicit evidence of absence across all 12 derived views BEFORE reconnect
      await assertAllDerivedViewsClean(engine);

      // Fresh connection to verify durability across reconnect
      const reader = new PostgresEngine();
      await reader.connect({ database_url: dbUrl, poolSize: 2 });
      try {
        await assertAllDerivedViewsClean(reader);
        // Resurrection refused on fresh connection
        await expect(callOp(reader, tempRoot, 'remember', { entity: 'people/devon-example', fact: claimA, provenance: 'resurrect-a', visibility: 'world', request_id: randomUUID() })).rejects.toThrow(/purged_content/i);
        await expect(callOp(reader, tempRoot, 'remember', { entity: 'people/devon-example', fact: claimB, provenance: 'resurrect-b', visibility: 'world', request_id: randomUUID() })).rejects.toThrow(/purged_content/i);
      } finally {
        await reader.disconnect();
      }
    });
  }, 120_000);

  test('verifyFactPurge reports mirrored_timeline_entries incomplete on PG when paraphrased fact_id=<id> residue survives', async () => {
    await withEnv({ GBRAIN_HOME: homeDir }, async () => {
      const claimD = 'PG residual verification guard claim (PG-VERIFY-GUARD-D4).';
      const remD = await callOp(engine, tempRoot, 'remember', { entity: 'people/devon-example', fact: claimD, provenance: 'synth-d', visibility: 'world', request_id: randomUUID() });
      const factIdD = Number(remD.fact_id ?? remD.id);
      await engine.addTimelineEntriesBatch([
        { slug: 'people/devon-example', date: '2026-12-22', source: 'event_fact', summary: 'Paraphrased summary omitting literal claim text', detail: `fact_id=${factIdD}`, source_id: 'default' },
      ]);
      const [row] = await engine.executeRaw<{ id: number; source_id: string; visibility: 'world' | 'private'; fact: string; entity_slug: string | null; source_markdown_slug: string | null; fact_hash: string; embedding: string | null; embedding_model: string | null }>(
        `SELECT id,source_id,visibility,fact,entity_slug,source_markdown_slug,gbrain_fact_fingerprint(fact) AS fact_hash,embedding::text AS embedding,embedding_model FROM facts WHERE id=$1`,
        [factIdD],
      );
      const plan = await planFactPurge(engine, { ...row!, id: Number(row!.id) }, false);
      const receipt = await verifyFactPurge(engine, { target: { ...row!, id: Number(row!.id) }, plan, dryRun: false, removed: { mirrored_timeline_entries: 0 } });
      expect(receipt.stores.find((s) => s.store === 'mirrored_timeline_entries')).toMatchObject({
        store: 'mirrored_timeline_entries',
        status: 'incomplete',
        remaining: 1,
      });
    });
  }, 60_000);

  test('a paraphrased add_timeline_entry bullet left in inline or segmented page text keeps the purge and its --status incomplete on PG', async () => {
    await withEnv({ GBRAIN_HOME: homeDir }, async () => {
      const rem = await callOp(engine, tempRoot, 'remember', { entity: 'people/devon-example', fact: 'Acme Example plans a second office (PG-BODY-MARKER-E5).', provenance: 'synth-e', visibility: 'world', request_id: randomUUID() });
      const id = Number(rem.fact_id ?? rem.id);
      for (const slug of ['notes/pg-marker', 'notes/pg-longer-id']) await importFromContent(engine, slug, `---\ntype: "note"\ntitle: "${slug}"\n---\n# Note\n\nBody.\n`, { noEmbed: true, sourceId: 'default' });
      await callOp(engine, tempRoot, 'add_timeline_entry', { slug: 'notes/pg-marker', date: '2026-12-22', source: 'event_fact', summary: 'Expansion talk reworded', detail: `fact_id=${id}`, request_id: randomUUID() });
      await callOp(engine, tempRoot, 'add_timeline_entry', { slug: 'notes/pg-longer-id', date: '2026-12-22', source: 'event_fact', summary: 'Another fact', detail: `fact_id=${id}0`, request_id: randomUUID() });
      await createSegmentedPage(engine, { slug: 'notes/pg-segmented', truth: '# Segmented\n', timeline: `- **2026-12-22** | event_fact — Reworded\n  fact_id=${id}\n` });

      const dry = await callOp<{ confirm_token: string; expected_revision: string }>(engine, tempRoot, 'purge_fact', { id, dry_run: true });
      const requestId = randomUUID();
      const done = await callOp<PurgeReceipt>(engine, tempRoot, 'purge_fact', { id, confirm: dry.confirm_token, expected_revision: dry.expected_revision, reason: 'Page text marker check', request_id: requestId });
      const items = [{ slug: 'notes/pg-marker' }, { slug: 'notes/pg-segmented' }];
      expect(done).toMatchObject({ completion: 'incomplete', exit_code: 75 });
      expect(done.stores.find((s) => s.store === 'page_fact_markers')).toMatchObject({ status: 'incomplete', remaining: 2, items });
      expect(await callOp(engine, tempRoot, 'purge_fact', { status: true, request_id: requestId })).toMatchObject({ completion: 'incomplete', exit_code: 75, fact_markers: [{ store: 'mirrored_timeline_entries', status: 'not_present' }, { store: 'page_fact_markers', status: 'incomplete', items }] });
    });
  }, 60_000);
});
