/**
 * Verifies that v1 purge_fact atomically prunes mirrored timeline_entries
 * rows referencing purged facts via canonical detail='fact_id=<id>' across
 * direct active purge, two-step withdraw -> purge, and multi-subject purges,
 * persists across engine reopen, keeps unrelated controls intact, and fails
 * loud in verifyFactPurge if mirrored residue remains.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { operations } from '../src/core/operations.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { verifyFactPurge, type PurgeReceipt } from '../src/core/facts/purge-verify.ts';
import { planFactPurge } from '../src/core/facts/purge.ts';
import { replayPurgesInRestore, type PurgeMirrorLine } from '../src/core/belief/purge-mirror.ts';
import { createSegmentedPage } from './helpers/segmented-page.ts';
import { SEGMENT_MAX_BYTES } from '../src/core/page-body/limits.ts';
import { withEnv } from './helpers/with-env.ts';

const opsByName = new Map(operations.map((o) => [o.name, o]));
const tempRoot = mkdtempSync(join(tmpdir(), 'gbrain-purge-mirrored-tl-'));
const homeDir = join(tempRoot, 'home');
const dbDir = join(tempRoot, 'pglite-db');

const makeCtx = (engine: PGLiteEngine, sourceId = 'default', remote = false): OperationContext => ({
  engine,
  config: { sources: [{ id: 'default', name: 'default', path: join(tempRoot, 'nonexistent-default') }, { id: 'other', name: 'other', path: join(tempRoot, 'nonexistent-other') }] } as unknown as OperationContext['config'],
  sourceId,
  remote,
  dryRun: false,
  logger: { info() {}, warn() {}, error() {} },
});

async function callOp<T = Record<string, unknown>>(engine: PGLiteEngine, name: string, params: Record<string, unknown>, sourceId = 'default', remote = false): Promise<T> {
  const op = opsByName.get(name);
  if (!op) throw new Error(`Unknown op: ${name}`);
  return (await op.handler(makeCtx(engine, sourceId, remote), params)) as T;
}

describe('purge_fact mirrored timeline_entries cascade (PGLite)', () => {
  let engine: PGLiteEngine;
  let reopenOnDisk!: () => Promise<PGLiteEngine>;

  beforeAll(async () => {
    reopenOnDisk = async () => {
      const next = new PGLiteEngine();
      await next.connect({ database_path: dbDir });
      return next;
    };
    engine = await reopenOnDisk();
    await engine.initSchema();
    await withEnv({ GBRAIN_HOME: homeDir }, () => registerLocalWriter(engine, 'cli'));
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('other', 'other') ON CONFLICT DO NOTHING`);
    await importFromContent(engine, 'people/alice-example', '---\ntype: "person"\ntitle: "Alice Example"\n---\n# Alice Example\n\nPrincipal engineer at Acme Example.\n', { noEmbed: true, sourceId: 'default' });
    await importFromContent(engine, 'people/bob-example', '---\ntype: "person"\ntitle: "Bob Example"\n---\n# Bob Example\n\nProduct lead at Acme Example.\n', { noEmbed: true, sourceId: 'default' });
    await importFromContent(engine, 'notes/derived-tl-child', '---\ntype: "note"\ntitle: "Derived Timeline Child"\n---\n# Derived Timeline Child\n\nDerived summary.\n', { noEmbed: true, sourceId: 'default' });
    await importFromContent(engine, 'people/alice-example', '---\ntype: "person"\ntitle: "Alice Other Source"\n---\n# Alice Other Source\n\nIsolated other source page.\n', { noEmbed: true, sourceId: 'other' });
  }, 60_000);

  afterAll(async () => {
    await engine.disconnect().catch(() => {});
    rmSync(tempRoot, { recursive: true, force: true });
  });

  test('direct active purge and two-step withdraw->purge prune mirrored timeline rows, persist across reopen, and preserve controls', async () => {
    await withEnv({ GBRAIN_HOME: homeDir }, async () => {
      const alice = await engine.getPage('people/alice-example', { sourceId: 'default' });
      const derivedChild = await engine.getPage('notes/derived-tl-child', { sourceId: 'default' });
      expect(alice).toBeTruthy();
      expect(derivedChild).toBeTruthy();

      // Positive controls: unrelated active fact, unrelated timeline entry, unrelated raw_data
      await engine.executeRaw(`INSERT INTO raw_data (page_id, source, data) VALUES ($1, 'ctrl', $2::text::jsonb)`, [alice!.id, JSON.stringify({ marker: 'CTRL-RAW-KEEP-01' })]);
      await engine.addTimelineEntriesBatch([{ slug: 'people/alice-example', date: '2026-12-20', source: 'meeting', summary: 'Unrelated control timeline CTRL-TL-KEEP-02', detail: 'manual_note', source_id: 'default' }]);
      await callOp(engine, 'remember', { entity: 'people/alice-example', fact: 'Alice leads infrastructure CTRL-FACT-KEEP-03.', provenance: 'ctrl', visibility: 'world', request_id: randomUUID() });

      // Fact A: direct active purge (with whitespace-padded mirrored timeline detail, derivation_inputs child, write_gate_receipts, and prefix-neighbor fact_id=<A>0 control)
      const claimA = 'Draft budget cap 14M credits for Acme Example (DIRECT-PURGE-TOK-A1).';
      const remA = await callOp(engine, 'remember', { entity: 'people/alice-example', fact: claimA, provenance: 'synth-a', visibility: 'world', request_id: randomUUID() });
      const factIdA = Number(remA.fact_id ?? remA.id);
      await engine.addTimelineEntriesBatch([
        { slug: 'people/alice-example', date: '2026-12-22', source: 'event_fact', summary: 'Mirrored direct event (DIRECT-PURGE-TOK-A1).', detail: `  fact_id=${factIdA}  `, source_id: 'default' },
        { slug: 'people/alice-example', date: '2026-12-22', source: 'event_fact', summary: 'Prefix neighbor control (CTRL-PREFIX-KEEP-04).', detail: `fact_id=${factIdA}0`, source_id: 'default' },
      ]);
      // Cross-source isolation control: identical detail='fact_id=<A>' in source 'other' must NOT be deleted when purging in 'default'
      await engine.addTimelineEntriesBatch([
        { slug: 'people/alice-example', date: '2026-12-22', source: 'event_fact', summary: 'Other source control (CTRL-OTHER-SRC-05).', detail: `fact_id=${factIdA}`, source_id: 'other' },
      ]);

      const [tlRowA] = await engine.executeRaw<{ id: number }>(
        `SELECT t.id FROM timeline_entries t JOIN pages p ON p.id=t.page_id WHERE p.source_id='default' AND btrim(COALESCE(t.detail,''))=$1`,
        [`fact_id=${factIdA}`],
      );
      expect(tlRowA).toBeTruthy();
      await engine.executeRaw(
        `INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id) VALUES ('pages', $1, 'timeline_entries', $2) ON CONFLICT DO NOTHING`,
        [String(derivedChild!.id), String(tlRowA!.id)],
      );
      await engine.executeRaw(
        `INSERT INTO write_gate_receipts (target_table, target_id, source_id, content_hash, tier, detector_version, verdict, reason_families, reasons) VALUES ('timeline_entries', $1, 'default', 'hash-a', 'verified', 1, 'flag', '{}'::text[], '{}'::text[])`,
        [String(tlRowA!.id)],
      );
      const [ctrlTlRow] = await engine.executeRaw<{ id: number }>(
        `SELECT t.id FROM timeline_entries t JOIN pages p ON p.id=t.page_id WHERE p.source_id='default' AND t.detail='manual_note' LIMIT 1`,
      );
      expect(ctrlTlRow).toBeTruthy();
      await engine.executeRaw(
        `INSERT INTO trust_proposals (action, source_id, target_table, target_id, related_table, related_id, before_state, proposer)
         VALUES ('supersede_fact', 'default', 'timeline_entries', $1, NULL, NULL, '{}'::jsonb, 'test'),
                ('supersede_fact', 'default', 'timeline_entries', $2, 'timeline_entries', $1, '{}'::jsonb, 'test'),
                ('supersede_fact', 'default', 'timeline_entries', $2, NULL, NULL, '{}'::jsonb, 'test')`,
        [tlRowA!.id, ctrlTlRow!.id],
      );

      const dryA = await callOp(engine, 'purge_fact', { id: factIdA, dry_run: true }) as unknown as PurgeReceipt & { confirm_token: string; expected_revision: string };
      const dryStoreA = dryA.stores.find((s) => s.store === 'mirrored_timeline_entries');
      expect(dryStoreA).toMatchObject({ store: 'mirrored_timeline_entries', status: 'would_remove', removed: 1 });
      // Dry-run must NOT list the mirrored-only row under Residuals as out_of_scope timeline_entries
      expect(dryA.residuals.find((r) => r.store === 'timeline_entries')).toBeUndefined();

      const purgeA = await callOp(engine, 'purge_fact', {
        id: factIdA,
        confirm: dryA.confirm_token,
        expected_revision: dryA.expected_revision,
        reason: 'Synthetic direct purge test',
        request_id: randomUUID(),
      }) as unknown as PurgeReceipt & { purge: { removed: Record<string, number> } };
      expect(purgeA.purge.removed.mirrored_timeline_entries).toBe(1);
      expect(purgeA.purge.removed.decide_review).toBeGreaterThanOrEqual(2);
      expect(purgeA.stores.find((s) => s.store === 'mirrored_timeline_entries')).toMatchObject({ store: 'mirrored_timeline_entries', status: 'deleted', removed: 1 });
      expect(purgeA.stores.find((s) => s.store === 'timeline_entries')).toMatchObject({ store: 'timeline_entries', status: 'deleted', removed: 1 });

      // Derived page referencing the purged mirrored timeline entry is marked needs_rederive, and companion receipts/proposals are cleaned
      const rederiveRows = await engine.executeRaw<{ derived_id: string }>(`SELECT derived_id FROM needs_rederive WHERE derived_table='pages' AND derived_id=$1`, [String(derivedChild!.id)]);
      expect(rederiveRows.length).toBe(1);
      const tlReceipts = await engine.executeRaw<{ id: number }>(`SELECT id FROM write_gate_receipts WHERE target_table='timeline_entries' AND target_id=$1`, [String(tlRowA!.id)]);
      expect(tlReceipts.length).toBe(0);
      const purgedTp = await engine.executeRaw<{ id: number }>(
        `SELECT id FROM trust_proposals WHERE (target_table='timeline_entries' AND target_id=$1) OR (related_table='timeline_entries' AND related_id=$1)`,
        [tlRowA!.id],
      );
      expect(purgedTp.length).toBe(0);
      const keptTp = await engine.executeRaw<{ id: number }>(
        `SELECT id FROM trust_proposals WHERE target_table='timeline_entries' AND target_id=$1 AND related_id IS NULL`,
        [ctrlTlRow!.id],
      );
      expect(keptTp.length).toBe(1);

      // Fact B: two-step forget_fact (withdraw) -> purge_fact
      const claimB = 'Draft board reserve 9M credits for Acme Example (TWOSTEP-PURGE-TOK-B2).';
      const remB = await callOp(engine, 'remember', { entity: 'people/alice-example', fact: claimB, provenance: 'synth-b', visibility: 'world', request_id: randomUUID() });
      const factIdB = Number(remB.fact_id ?? remB.id);
      await engine.addTimelineEntriesBatch([
        { slug: 'people/alice-example', date: '2026-12-22', source: 'event_fact', summary: 'Mirrored two-step event (TWOSTEP-PURGE-TOK-B2).', detail: `fact_id=${factIdB}`, source_id: 'default' },
      ]);

      await callOp(engine, 'forget_fact', { id: factIdB, reason: 'Withdraw before purge', request_id: randomUUID() });
      const dryB = await callOp(engine, 'purge_fact', { id: factIdB, dry_run: true }) as unknown as PurgeReceipt & { confirm_token: string; expected_revision: string };
      expect(dryB.stores.find((s) => s.store === 'mirrored_timeline_entries')).toMatchObject({ store: 'mirrored_timeline_entries', status: 'would_remove', removed: 1 });
      const purgeB = await callOp(engine, 'purge_fact', {
        id: factIdB,
        confirm: dryB.confirm_token,
        expected_revision: dryB.expected_revision,
        reason: 'Purge after withdrawal',
        request_id: randomUUID(),
      }) as unknown as PurgeReceipt & { purge: { removed: Record<string, number> } };
      expect(purgeB.purge.removed.mirrored_timeline_entries).toBe(1);
      expect(purgeB.stores.find((s) => s.store === 'mirrored_timeline_entries')).toMatchObject({ store: 'mirrored_timeline_entries', status: 'deleted', removed: 1 });

      // Fact C: multi-subject (--all-subjects) purge deletes mirrored timeline rows across multiple pages in the same source
      const claimC = 'Shared draft clause 77X (ALLSUBJ-PURGE-TOK-C3).';
      const remC1 = await callOp(engine, 'remember', { entity: 'people/alice-example', fact: claimC, provenance: 'synth-c1', visibility: 'world', request_id: randomUUID() });
      const remC2 = await callOp(engine, 'remember', { entity: 'people/bob-example', fact: claimC, provenance: 'synth-c2', visibility: 'world', request_id: randomUUID() });
      const factIdC1 = Number(remC1.fact_id ?? remC1.id);
      const factIdC2 = Number(remC2.fact_id ?? remC2.id);
      await engine.addTimelineEntriesBatch([
        { slug: 'people/alice-example', date: '2026-12-22', source: 'event_fact', summary: 'Mirrored C1 (ALLSUBJ-PURGE-TOK-C3).', detail: `fact_id=${factIdC1}`, source_id: 'default' },
        { slug: 'people/bob-example', date: '2026-12-22', source: 'event_fact', summary: 'Mirrored C2 (ALLSUBJ-PURGE-TOK-C3).', detail: `fact_id=${factIdC2}`, source_id: 'default' },
      ]);
      const dryC = await callOp(engine, 'purge_fact', { id: factIdC1, all_subjects: true, dry_run: true }) as unknown as PurgeReceipt & { confirm_token: string; expected_revision: string };
      expect(dryC.stores.find((s) => s.store === 'mirrored_timeline_entries')).toMatchObject({ store: 'mirrored_timeline_entries', status: 'would_remove', removed: 2 });
      const purgeC = await callOp(engine, 'purge_fact', {
        id: factIdC1,
        all_subjects: true,
        confirm: dryC.confirm_token,
        expected_revision: dryC.expected_revision,
        reason: 'Multi-subject purge',
        request_id: randomUUID(),
      }) as unknown as PurgeReceipt & { purge: { removed: Record<string, number> } };
      expect(purgeC.purge.removed.mirrored_timeline_entries).toBe(2);

      const assertZeroDerivedLeaks = async (db: PGLiteEngine) => {
        const aliceTl = await db.getTimeline('people/alice-example', { sourceId: 'default' });
        const bobTl = await db.getTimeline('people/bob-example', { sourceId: 'default' });
        const tlDump = JSON.stringify({ aliceTl, bobTl });
        for (const [tok, fids] of [['DIRECT-PURGE-TOK-A1', [factIdA]], ['TWOSTEP-PURGE-TOK-B2', [factIdB]], ['ALLSUBJ-PURGE-TOK-C3', [factIdC1, factIdC2]]] as const) {
          expect(tlDump).not.toContain(tok);
          expect((await db.executeRaw(`SELECT id FROM facts WHERE fact ILIKE $1`, [`%${tok}%`])).length).toBe(0);
          expect((await db.executeRaw(`SELECT id FROM takes WHERE claim ILIKE $1`, [`%${tok}%`])).length).toBe(0);
          expect((await db.executeRaw(`SELECT t.id FROM timeline_entries t JOIN pages p ON p.id=t.page_id WHERE p.source_id='default' AND (btrim(COALESCE(t.detail,'')) = ANY($1::text[]) OR t.summary ILIKE $2)`, [fids.map((id) => `fact_id=${id}`), `%${tok}%`])).length).toBe(0);
          expect((await db.executeRaw(`SELECT id FROM content_chunks WHERE chunk_text ILIKE $1`, [`%${tok}%`])).length).toBe(0);
          expect((await db.executeRaw(`SELECT slug FROM pages WHERE compiled_truth ILIKE $1 OR COALESCE(timeline,'') ILIKE $1`, [`%${tok}%`])).length).toBe(0);
          expect((await db.executeRaw(`SELECT id FROM page_versions WHERE compiled_truth ILIKE $1 OR COALESCE(timeline,'') ILIKE $1`, [`%${tok}%`])).length).toBe(0);
          expect((await db.executeRaw(`SELECT id FROM open_loops WHERE fact_id = ANY($1::bigint[])`, [fids])).length).toBe(0);
          expect((await db.executeRaw(`SELECT id FROM links WHERE COALESCE(context,'') ILIKE $1`, [`%${tok}%`])).length).toBe(0);
          expect((await db.executeRaw(`SELECT id FROM raw_data WHERE data::text ILIKE $1`, [`%${tok}%`])).length).toBe(0);
          expect((await db.searchKeyword(tok, { sourceId: 'default' })).length).toBe(0);
          expect(JSON.stringify(await callOp(db, 'recall', { query: tok, limit: 10 }, 'default', false))).not.toContain(tok);
          expect(JSON.stringify(await callOp(db, 'recall', { query: tok, limit: 10 }, 'default', true))).not.toContain(tok);
          expect(JSON.stringify(await callOp(db, 'get_timeline', { slug: 'people/alice-example' }, 'default', true))).not.toContain(tok);
        }
        await expect(callOp(db, 'purge_fact', { id: factIdA, dry_run: true }, 'default', true)).rejects.toThrow(/trusted_local_only|local CLI/i);
        return tlDump;
      };

      // Explicit absence across all derived views BEFORE reopen
      await assertZeroDerivedLeaks(engine);

      // Restart persistence: disconnect and reopen PGLite from disk
      await engine.disconnect();
      engine = await reopenOnDisk();

      // Explicit absence across all derived views AFTER reopen
      const tlDump = await assertZeroDerivedLeaks(engine);

      // Resurrection still refused after reopen
      await expect(callOp(engine, 'remember', { entity: 'people/alice-example', fact: claimA, provenance: 'resurrect-a', visibility: 'world', request_id: randomUUID() })).rejects.toThrow(/purged_content/i);
      await expect(callOp(engine, 'remember', { entity: 'people/alice-example', fact: claimB, provenance: 'resurrect-b', visibility: 'world', request_id: randomUUID() })).rejects.toThrow(/purged_content/i);

      // Positive controls intact after reopen
      expect(tlDump).toContain('CTRL-TL-KEEP-02');
      expect(tlDump).toContain('CTRL-PREFIX-KEEP-04');
      const otherTl = await engine.getTimeline('people/alice-example', { sourceId: 'other' });
      expect(JSON.stringify(otherTl)).toContain('CTRL-OTHER-SRC-05');
      expect((await engine.executeRaw(`SELECT id FROM facts WHERE fact ILIKE '%CTRL-FACT-KEEP-03%' AND expired_at IS NULL`)).length).toBe(1);
      expect((await engine.executeRaw(`SELECT id FROM raw_data WHERE data::text ILIKE '%CTRL-RAW-KEEP-01%'`)).length).toBe(1);
    });
  }, 60_000);

  test('verifyFactPurge reports mirrored_timeline_entries incomplete when a fact_id=<id> row still exists', async () => {
    await withEnv({ GBRAIN_HOME: homeDir }, async () => {
      const claimD = 'Residual verification guard claim (VERIFY-GUARD-D4).';
      const remD = await callOp(engine, 'remember', { entity: 'people/alice-example', fact: claimD, provenance: 'synth-d', visibility: 'world', request_id: randomUUID() });
      const factIdD = Number(remD.fact_id ?? remD.id);
      await engine.addTimelineEntriesBatch([
        { slug: 'people/alice-example', date: '2026-12-22', source: 'event_fact', summary: 'Paraphrased summary without verbatim claim text', detail: `fact_id=${factIdD}`, source_id: 'default' },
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
  }, 30_000);

  test('purge_fact refreshes pages.search_vector on non-rewritten pages holding mirrored timeline_entries and rejects stale expected_revision on new mirrored rows', async () => {
    await withEnv({ GBRAIN_HOME: homeDir }, async () => {
      // Seed a page whose body does NOT carry the purged claim; mirror the fact onto its timeline, then update the page so trg_pages_search_vector indexes the timeline lexeme
      const claimE = 'Unrewritten page vector claim (SEARCHVEC-TOK-E5).';
      const remE = await callOp(engine, 'remember', { entity: 'people/alice-example', fact: claimE, provenance: 'synth-e', visibility: 'world', request_id: randomUUID() });
      const factIdE = Number(remE.fact_id ?? remE.id);
      const dryBeforeMirror = await callOp(engine, 'purge_fact', { id: factIdE, dry_run: true }) as unknown as { confirm_token: string; expected_revision: string };

      // Add a mirrored timeline row on bob-example (not in plan.pages for alice-example!) AND a needs_rederive-hidden timeline row (#6374 regression guard)
      await engine.addTimelineEntriesBatch([
        { slug: 'people/bob-example', date: '2026-12-22', source: 'event_fact', summary: 'Cross-page mirrored event with unique token QUARTZVECTOR99 (SEARCHVEC-TOK-E5)', detail: `fact_id=${factIdE}`, source_id: 'default' },
        { slug: 'people/bob-example', date: '2026-12-22', source: 'meeting', summary: 'Hidden derived timeline token HIDDENREDERIVE6374', detail: 'derived_hidden_ctrl', source_id: 'default' },
      ]);
      const [hiddenTl] = await engine.executeRaw<{ id: number }>(
        `SELECT t.id FROM timeline_entries t JOIN pages p ON p.id=t.page_id WHERE p.source_id='default' AND t.detail='derived_hidden_ctrl' LIMIT 1`,
      );
      expect(hiddenTl).toBeTruthy();
      await engine.executeRaw(
        `INSERT INTO needs_rederive (derived_table, derived_id, reason) VALUES ('timeline_entries', $1, 'purge:guard') ON CONFLICT DO NOTHING`,
        [String(hiddenTl!.id)],
      );
      // Stale expected_revision must reject with revision_conflict without deleting fact or timeline row
      await expect(callOp(engine, 'purge_fact', {
        id: factIdE,
        confirm: dryBeforeMirror.confirm_token,
        expected_revision: dryBeforeMirror.expected_revision,
        reason: 'Stale revision check',
        request_id: randomUUID(),
      })).rejects.toMatchObject({ code: 'revision_conflict' });

      // Update bob-example so trg_pages_search_vector indexes the mirrored timeline_entries summary into bob-example's search_vector
      await engine.executeRaw(`UPDATE pages SET title = title WHERE source_id = 'default' AND slug = 'people/bob-example'`);
      const beforeVec = await engine.executeRaw<{ slug: string }>(
        `SELECT slug FROM pages WHERE source_id='default' AND search_vector @@ plainto_tsquery('english', 'QUARTZVECTOR99')`,
      );
      expect(beforeVec.map((r) => r.slug)).toContain('people/bob-example');

      // Re-run dry_run + confirm purge_fact: bob-example is not in plan.pages, yet its search_vector MUST lose QUARTZVECTOR99
      const dryE = await callOp(engine, 'purge_fact', { id: factIdE, dry_run: true }) as unknown as PurgeReceipt & { confirm_token: string; expected_revision: string };
      expect(dryE.stores.find((s) => s.store === 'mirrored_timeline_entries')).toMatchObject({ status: 'would_remove', removed: 1 });
      await callOp(engine, 'purge_fact', {
        id: factIdE,
        confirm: dryE.confirm_token,
        expected_revision: dryE.expected_revision,
        reason: 'Search vector refresh check',
        request_id: randomUUID(),
      });

      const afterVec = await engine.executeRaw<{ slug: string }>(
        `SELECT slug FROM pages WHERE source_id='default' AND search_vector @@ plainto_tsquery('english', 'QUARTZVECTOR99')`,
      );
      expect(afterVec.length).toBe(0);
      expect((await engine.searchKeyword('QUARTZVECTOR99', { sourceId: 'default' })).length).toBe(0);
      // #6374 invariant: search_vector refresh must NOT index needs_rederive-hidden timeline_entries into pages.search_vector
      const hiddenVec = await engine.executeRaw<{ slug: string }>(
        `SELECT slug FROM pages WHERE source_id='default' AND search_vector @@ plainto_tsquery('english', 'HIDDENREDERIVE6374')`,
      );
      expect(hiddenVec.length).toBe(0);
    });
  }, 30_000);

  test('dry-run reports non-mirrored timeline_entries quoting purged claim as out_of_scope residual with items alongside mirrored would_remove', async () => {
    await withEnv({ GBRAIN_HOME: homeDir }, async () => {
      const claimG = 'Mixed timeline dry-run claim (MIXED-DRYRUN-TOK-G7).';
      const remG = await callOp(engine, 'remember', { entity: 'people/alice-example', fact: claimG, provenance: 'synth-g', visibility: 'world', request_id: randomUUID() });
      const factIdG = Number(remG.fact_id ?? remG.id);
      await engine.addTimelineEntriesBatch([
        { slug: 'people/alice-example', date: '2026-12-22', source: 'event_fact', summary: `Mirrored copy of ${claimG}`, detail: `fact_id=${factIdG}`, source_id: 'default' },
        { slug: 'people/alice-example', date: '2026-12-22', source: 'meeting', summary: `Manual note quoting ${claimG}`, detail: 'manual_quote', source_id: 'default' },
      ]);
      const dryG = await callOp(engine, 'purge_fact', { id: factIdG, dry_run: true }) as unknown as PurgeReceipt;
      expect(dryG.stores.find((s) => s.store === 'mirrored_timeline_entries')).toMatchObject({ status: 'would_remove', removed: 1 });
      const tlResidual = dryG.residuals.find((r) => r.store === 'timeline_entries');
      expect(tlResidual).toMatchObject({ status: 'out_of_scope', reason: 'probed_reported', remaining: 1 });
      expect(tlResidual?.items?.length).toBe(1);
      expect(tlResidual?.items?.[0]).toContain('people/alice-example');
    });
  }, 30_000);

  test('restore-time fact-purge replay sweeps mirrored timeline_entries, companion rows, derivation_inputs, and pages.search_vector', async () => {
    await withEnv({ GBRAIN_HOME: homeDir }, async () => {
      const claimF = 'Restore replay mirrored claim (REPLAY-TL-TOK-F6).';
      const remF = await callOp(engine, 'remember', { entity: 'people/alice-example', fact: claimF, provenance: 'synth-f', visibility: 'world', request_id: randomUUID() });
      const factIdF = Number(remF.fact_id ?? remF.id);
      await engine.addTimelineEntriesBatch([
        { slug: 'people/bob-example', date: '2026-12-22', source: 'event_fact', summary: 'Restored mirrored event REPLAYVECTOR77 (REPLAY-TL-TOK-F6)', detail: `fact_id=${factIdF}`, source_id: 'default' },
      ]);
      await engine.executeRaw(`UPDATE pages SET title = title WHERE source_id = 'default' AND slug = 'people/bob-example'`);
      const [tlRowF] = await engine.executeRaw<{ id: number }>(
        `SELECT t.id FROM timeline_entries t JOIN pages p ON p.id=t.page_id WHERE p.source_id='default' AND btrim(COALESCE(t.detail,''))=$1`,
        [`fact_id=${factIdF}`],
      );
      await importFromContent(engine, 'notes/derived-replay-child', `---\ntitle: Derived Replay Child\ntype: note\n---\n\n# Derived Replay Child\n`, { noEmbed: true, sourceId: 'default' });
      const derivedChild = await engine.getPage('notes/derived-replay-child', { sourceId: 'default' });
      expect(tlRowF).toBeTruthy();
      expect(derivedChild).toBeTruthy();
      await engine.executeRaw(
        `INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id) VALUES ('pages', $1, 'timeline_entries', $2) ON CONFLICT DO NOTHING`,
        [String(derivedChild!.id), String(tlRowF!.id)],
      );
      await engine.executeRaw(
        `INSERT INTO write_gate_receipts (target_table, target_id, source_id, content_hash, tier, detector_version, verdict, reason_families, reasons) VALUES ('timeline_entries', $1, 'default', 'hash-f', 'verified', 1, 'flag', '{}'::text[], '{}'::text[])`,
        [String(tlRowF!.id)],
      );
      await engine.executeRaw(
        `INSERT INTO trust_proposals (action, source_id, target_table, target_id, before_state, proposer) VALUES ('supersede_fact', 'default', 'timeline_entries', $1, '{}'::jsonb, 'test')`,
        [tlRowF!.id],
      );

      const [srcRow] = await engine.executeRaw<{ incarnation: string; fact_hash: string }>(
        `SELECT s.incarnation::text AS incarnation, gbrain_fact_fingerprint($1) AS fact_hash FROM sources s WHERE s.id='default'`,
        [claimF],
      );
      const reqId = randomUUID();
      const lines: PurgeMirrorLine[] = [
        {
          kind: 'intent',
          request: reqId,
          request_id: randomUUID(),
          source_id: 'default',
          source_incarnation: srcRow!.incarnation,
          scope: 'fact',
          recorded_at: '2026-12-22T05:00:00Z',
          purge_epoch: 1,
          facts: [{ fact_hash: srcRow!.fact_hash, visibility: 'world', subject: 'people/alice-example' }],
          takes: [],
          lifetimes: [],
        },
        { kind: 'committed', request: reqId, recorded_at: '2026-12-22T05:00:01Z' },
      ];

      await engine.transaction(async (tx) => {
        await replayPurgesInRestore(tx, {
          lines,
          archivedAt: '2026-12-22T04:00:00Z',
          restoreId: randomUUID(),
        });
      });

      expect((await engine.executeRaw(`SELECT id FROM timeline_entries WHERE id = $1`, [tlRowF!.id])).length).toBe(0);
      expect((await engine.executeRaw(`SELECT id FROM trust_proposals WHERE target_table='timeline_entries' AND target_id=$1`, [tlRowF!.id])).length).toBe(0);
      expect((await engine.executeRaw(`SELECT id FROM write_gate_receipts WHERE target_table='timeline_entries' AND target_id=$1`, [String(tlRowF!.id)])).length).toBe(0);
      expect((await engine.executeRaw(`SELECT derived_id FROM needs_rederive WHERE derived_table='pages' AND derived_id=$1`, [String(derivedChild!.id)])).length).toBe(1);
      expect((await engine.executeRaw(`SELECT slug FROM pages WHERE source_id='default' AND search_vector @@ plainto_tsquery('english', 'REPLAYVECTOR77')`)).length).toBe(0);
      expect((await engine.searchKeyword('REPLAYVECTOR77', { sourceId: 'default' })).length).toBe(0);
    });
  }, 30_000);

  type Purged = PurgeReceipt & { completion: string; exit_code: number; request_id: string };
  type Status = { completion: string; exit_code: number; fact_markers?: Array<{ store: string; status: string; items?: unknown[] }>; next?: string[] };

  async function purgeMirrored(id: number): Promise<{ dry: PurgeReceipt; done: Purged; again: () => Promise<Status>; status: () => Promise<Status> }> {
    const dry = await callOp(engine, 'purge_fact', { id, dry_run: true }) as unknown as PurgeReceipt & { confirm_token: string; expected_revision: string };
    const params = { id, confirm: dry.confirm_token, expected_revision: dry.expected_revision, reason: 'Page text marker check', request_id: randomUUID() };
    const done = await callOp(engine, 'purge_fact', params) as unknown as Purged;
    return { dry, done, again: () => callOp<Status>(engine, 'purge_fact', params), status: () => callOp<Status>(engine, 'purge_fact', { status: true, request_id: params.request_id }) };
  }

  test('a paraphrased add_timeline_entry bullet left in the page text keeps the purge incomplete until it is edited out', async () => {
    await withEnv({ GBRAIN_HOME: homeDir }, async () => {
      const remH = await callOp(engine, 'remember', { entity: 'people/alice-example', fact: 'Acme Example plans a second office (BODY-MARKER-H8).', provenance: 'synth-h', visibility: 'world', request_id: randomUUID() });
      const factIdH = Number(remH.fact_id ?? remH.id);
      await callOp(engine, 'add_timeline_entry', { slug: 'people/bob-example', date: '2026-12-22', source: 'event_fact', summary: 'Expansion talk reworded PARAPHRASE88', detail: `fact_id=${factIdH}`, request_id: randomUUID() });
      await callOp(engine, 'add_timeline_entry', { slug: 'people/alice-example', date: '2026-12-22', source: 'event_fact', summary: 'Prefix neighbour in page text', detail: `fact_id=${factIdH}0`, request_id: randomUUID() });
      const bob = await engine.getPage('people/bob-example', { sourceId: 'default' });
      const bullet = /^- \*\*2026-12-22\*\*[^\n]*PARAPHRASE88\n\s+fact_id=\d+$/m.exec(`${bob!.compiled_truth}\n${bob!.timeline}`)?.[0];
      expect(bullet).toBeTruthy();

      const { dry, done, again, status } = await purgeMirrored(factIdH);
      expect({ completion: done.completion, exit_code: done.exit_code }).toEqual({ completion: 'incomplete', exit_code: 75 });
      expect(dry.residuals.find((r) => r.store === 'page_fact_markers')).toMatchObject({ remaining: 1, items: [{ slug: 'people/bob-example' }] });
      expect(done.stores.find((s) => s.store === 'mirrored_timeline_entries')).toMatchObject({ status: 'deleted', removed: 1 });
      expect(done.residuals.find((r) => r.store === 'page_fact_markers')).toMatchObject({ status: 'incomplete', reason: 'source_prose', remaining: 1, items: [{ slug: 'people/bob-example' }] });
      for (const later of [await status(), await again()]) {
        expect(later).toMatchObject({ completion: 'incomplete', exit_code: 75, fact_markers: [{ store: 'mirrored_timeline_entries' }, { store: 'page_fact_markers', status: 'incomplete', items: [{ slug: 'people/bob-example' }] }] });
        expect(later.next?.join('\n')).toContain('people/bob-example');
      }

      const page = await callOp<{ revision: string }>(engine, 'get_page', { slug: 'people/bob-example', include_content: true });
      await callOp(engine, 'edit_page', { slug: 'people/bob-example', edits: [{ old_text: bullet!, new_text: '' }], expected_revision: page.revision, request_id: randomUUID() });
      const after = await status();
      expect(after.fact_markers).toMatchObject([{ status: 'not_present' }, { status: 'not_present' }]);
      expect(after.completion).not.toBe('incomplete');
      expect(after.exit_code).not.toBe(75);
    });
  }, 30_000);

  test('a marker line in a segmented page keeps the purge incomplete, also when a segment cut splits it, and a longer id does not', async () => {
    await withEnv({ GBRAIN_HOME: homeDir }, async () => {
      const remI = await callOp(engine, 'remember', { entity: 'people/alice-example', fact: 'Acme Example hires a second lead (SEGMENT-MARKER-I9).', provenance: 'synth-i', visibility: 'world', request_id: randomUUID() });
      const factIdI = Number(remI.fact_id ?? remI.id);
      const marker = `fact_id=${factIdI}`;
      await createSegmentedPage(engine, { slug: 'notes/segmented-split', truth: '# Split\n', timeline: `${' '.repeat(SEGMENT_MAX_BYTES - 4)}${marker}` });
      await createSegmentedPage(engine, { slug: 'notes/segmented-line', truth: '# Line\n', timeline: `- **2026-12-22** | event_fact — Reworded hire\n  ${marker}\n- **2026-12-23** | event_fact — Later\n` });
      await createSegmentedPage(engine, { slug: 'notes/segmented-region-end', truth: `# Region end\n\n${marker}`, timeline: '0\n' });
      await createSegmentedPage(engine, { slug: 'notes/segmented-longer', truth: '# Longer\n', timeline: `  ${marker}0\nsee ${marker}\n` });

      const { done, status } = await purgeMirrored(factIdI);
      const slugs = (done.stores.find((s) => s.store === 'page_fact_markers')?.items as Array<{ slug: string }>).map((i) => i.slug).sort();
      expect(slugs).toEqual(['notes/segmented-line', 'notes/segmented-region-end', 'notes/segmented-split']);
      expect(done).toMatchObject({ completion: 'incomplete', exit_code: 75 });
      expect(await status()).toMatchObject({ completion: 'incomplete', exit_code: 75 });
    });
  }, 30_000);
});
