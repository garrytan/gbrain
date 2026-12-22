/**
 * Live PostgreSQL E2E verification of Workstream 2 (`PAGE_ID_FK_INVENTORY` +
 * `movePageIdReferences`): confirms PostgreSQL's own `pg_constraint` catalog
 * matches the 39-FK / 30-table inventory with zero unclassified or stale FKs,
 * and proves end-to-end relocation + hard-delete purge survival + trust tier
 * preservation + idempotency on real PostgreSQL.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { hasDatabase } from './helpers.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { maintenanceTransaction } from '../../src/core/persistence/attribution.ts';
import { withWriteTrust } from '../../src/core/persistence/context.ts';
import {
  movePageIdReferences,
  PAGE_ID_FK_BY_KEY,
  PAGE_ID_FK_INVENTORY,
} from '../../src/core/page-state/rename-alias.ts';

if (!hasDatabase()) {
  test.skip('pg-rename-move-page-id-fks requires DATABASE_URL', () => {});
} else {
  let engine: BrainEngine;
  let close: () => Promise<void>;

  beforeAll(async () => {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    engine = pg.engine;
    close = pg.close;
  }, 120_000);

  afterAll(async () => {
    await close?.();
  });

  describe('PostgreSQL PAGE_ID_FK_INVENTORY & movePageIdReferences E2E', () => {
    test('PostgreSQL pg_constraint matches PAGE_ID_FK_INVENTORY with zero unclassified or stale FKs', async () => {
      const rows = await engine.executeRaw<{ tbl: string; col: string }>(`
        SELECT cls.relname AS tbl, a.attname AS col
        FROM pg_constraint c
        JOIN pg_class cls ON cls.oid = c.conrelid
        JOIN pg_namespace ns ON ns.oid = cls.relnamespace
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
        WHERE c.contype = 'f'
          AND ns.nspname = 'public'
          AND c.confrelid = 'public.pages'::regclass
        ORDER BY cls.relname, a.attname
      `);
      const keys = rows.map(r => `${r.tbl}.${r.col}`);
      const keySet = new Set(keys);
      expect(keys.filter(k => !PAGE_ID_FK_BY_KEY.has(k))).toEqual([]);
      expect(PAGE_ID_FK_INVENTORY.map(e => `${e.table}.${e.column}`).filter(k => !keySet.has(k))).toEqual([]);
    });

    test('relocates durable FKs cleanly on real Postgres and survives retired-page hard DELETE', async () => {
      const sourceId = `pg-ws2-${randomUUID().slice(0, 8)}`;
      await engine.executeRaw('INSERT INTO sources(id, name) VALUES($1, $1)', [sourceId]);
      const [src] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id = $1', [sourceId]);
      await engine.putPage('people/pg-old', { type: 'person', title: 'Old', compiled_truth: 'old body' }, { sourceId });
      await engine.putPage('people/pg-new', { type: 'person', title: 'New', compiled_truth: 'new body' }, { sourceId });
      await engine.putPage('people/pg-other', { type: 'person', title: 'Other', compiled_truth: 'other body' }, { sourceId });
      await engine.putPage('notes/pg-synth', { type: 'note', title: 'Synth', compiled_truth: 'synth body' }, { sourceId });
      const idOf = async (slug: string) => Number((await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id = $1 AND slug = $2', [sourceId, slug]))[0]!.id);
      const fromId = await idOf('people/pg-old');
      const toId = await idOf('people/pg-new');
      const otherId = await idOf('people/pg-other');
      const synthId = await idOf('notes/pg-synth');
      const entityId = `ent-${randomUUID().slice(0, 8)}`;

      await maintenanceTransaction(engine, async tx => {
        await withWriteTrust(tx, { tier: 'operator_curated', origin: { kind: 'user_said' } }, async () => {
          const [t1] = await tx.executeRaw<{ id: number }>(
            `INSERT INTO takes(page_id, row_num, claim, kind, holder) VALUES($1, 1, 'PG take survives rename', 'thesis', 'alice') RETURNING id`,
            [fromId],
          );
          await tx.executeRaw(
            `INSERT INTO takes(page_id, row_num, claim, kind, holder) VALUES($1, 2, 'PG purged take', 'thesis', 'alice')`,
            [fromId],
          );
          await tx.executeRaw(
            `INSERT INTO take_purges(source_id, subject, claim_hash) VALUES($1, 'people/pg-new', gbrain_fact_fingerprint('PG purged take'))`,
            [sourceId],
          );
          await tx.executeRaw(
            `INSERT INTO synthesis_evidence(synthesis_page_id, take_page_id, take_row_num, citation_index) VALUES($1, $2, 1, 1)`,
            [synthId, fromId],
          );
          await tx.executeRaw(
            `INSERT INTO drift_decisions(take_id, page_id, row_num, recommended_weight, reasoning) VALUES($1, $2, 1, 0.8, 'pg')`,
            [t1!.id, fromId],
          );
          await tx.executeRaw(
            `INSERT INTO timeline_entries(page_id, date, source, summary) VALUES($1, '2026-07-01', 'manual', 'PG timeline event')`,
            [fromId],
          );
        });
        await tx.executeRaw(`INSERT INTO tags(page_id, tag, tag_source) VALUES($1, 'pg-tag', 'added')`, [fromId]);
        await tx.executeRaw(`INSERT INTO raw_data(page_id, source, data) VALUES($1, 'pg-src', '{"ok":true}'::jsonb)`, [fromId]);
        await tx.executeRaw(`INSERT INTO entity_identities(entity_id, source_id, page_id, canonical) VALUES($1, $2, $3, true)`, [entityId, sourceId, fromId]);
        await tx.executeRaw(
          `INSERT INTO link_relationships(from_page_id, to_page_id, link_type, scope, source_id, semantics, valid_ranges, status_now, evidence_hash)
           VALUES($1, $2, 'works_at', 'all', $3, 'state', '{[2025-01-01,)}'::datemultirange, 'live', 'pg-h1')`,
          [fromId, otherId, sourceId],
        );
        await tx.executeRaw(
          `INSERT INTO link_transitions(source_id, from_page_id, to_page_id, origin_page_id, link_type, kind, occurred_on, producer)
           VALUES($1, $2, $3, $2, 'works_at', 'start', '2025-01-01', 'explicit')`,
          [sourceId, fromId, otherId],
        );
        await tx.executeRaw(
          `INSERT INTO link_edge_proposals(source_id, from_page_id, a_to_page_id, b_to_page_id, ending_to_page_id, link_type, evidence_hash, status)
           VALUES($1, $2, $3, $4, $2, 'works_at', 'pg-ev1', 'proposed')`,
          [sourceId, fromId, otherId, synthId],
        );
        await tx.executeRaw(
          `INSERT INTO wanted_links(origin_page_id, source_id, producer, ref_kind, target_source_id, target_ref, checked_at)
           VALUES($1, $2, 'body', 'slug', $2, 'people/pg-missing', now())`,
          [fromId, sourceId],
        );
        await tx.executeRaw(`INSERT INTO page_label_guards(page_id, tier) VALUES($1, 'operator_curated')`, [fromId]);
        await tx.executeRaw(
          `INSERT INTO guest_promotions(guest_page_id, target_source_id, target_slug, promoted_by_kind, promoted_by_id)
           VALUES($1, $2, 'people/pg-target', 'local_cli', 'owner')`,
          [fromId, sourceId],
        );
        await tx.executeRaw(
          `INSERT INTO guest_marks(page_id, source_id, slug_at_write, audience_member, group_slug, sender_label, saved_at, writer_kind, writer_id)
           VALUES($1, $2, 'people/pg-old', 'm1', 'grp', 'sender', now(), 'local_cli', 'owner')`,
          [fromId, sourceId],
        );
        await tx.executeRaw(`INSERT INTO page_derivation_spend(page_id, family, spent_usd, reserved_usd) VALUES($1, 'facts', 0.50, 0), ($2, 'facts', 0.25, 0)`, [fromId, toId]);
        await tx.executeRaw(`INSERT INTO page_embedding_budget(page_id, state, reason, spent_usd, cap_usd) VALUES($1, 'capped', 'cap_hit', 1.10, 1.20), ($2, 'open', NULL, 0.40, 2.00)`, [fromId, toId]);
        await tx.executeRaw(`INSERT INTO conversation_publication_clock(page_id, seq) VALUES($1, 11), ($2, 4)`, [fromId, toId]);
        await tx.executeRaw(
          `INSERT INTO chronicle_page_state(source_id, page_id, content_hash, extractor_version, slug, state, trigger, cost_usd)
           VALUES($1, $2, 'pg-hash', 1, 'people/pg-old', 'extracted', 'auto', 0.08)`,
          [sourceId, fromId],
        );
        await tx.executeRaw(
          `INSERT INTO extract_atoms_page_state(source_incarnation, page_id, content_hash, fail_count, tombstoned)
           VALUES($1::uuid, $2, 'pg-atom', 2, true)`,
          [src!.incarnation, fromId],
        );
        await tx.executeRaw(`INSERT INTO page_retrievals(page_id, last_retrieved_at) VALUES($1, '2026-09-01T00:00:00Z')`, [fromId]);
      });

      await maintenanceTransaction(engine, async tx => {
        await withWriteTrust(tx, { tier: 'agent_written', origin: { kind: 'agent_inferred' } }, async () => {
          await movePageIdReferences(tx, fromId, toId);
          await movePageIdReferences(tx, fromId, toId);
        });
      });

      // Purge the retired page row
      await maintenanceTransaction(engine, async tx => {
        await tx.executeRaw('DELETE FROM pages WHERE id = $1', [fromId]);
      });

      expect(await engine.executeRaw<{ row_num: number; trust_tier: string }>('SELECT row_num, trust_tier FROM takes WHERE page_id = $1', [toId])).toEqual([
        { row_num: 1, trust_tier: 'operator_curated' },
      ]);
      expect(await engine.executeRaw<{ synthesis_page_id: number; take_page_id: number }>('SELECT synthesis_page_id, take_page_id FROM synthesis_evidence WHERE synthesis_page_id = $1', [synthId])).toEqual([
        { synthesis_page_id: synthId, take_page_id: toId },
      ]);
      expect(await engine.executeRaw<{ page_id: number }>('SELECT page_id FROM drift_decisions WHERE page_id = $1', [toId])).toEqual([{ page_id: toId }]);
      expect(await engine.executeRaw<{ trust_tier: string }>('SELECT trust_tier FROM timeline_entries WHERE page_id = $1', [toId])).toEqual([{ trust_tier: 'operator_curated' }]);
      expect(await engine.executeRaw<{ tag: string }>('SELECT tag FROM tags WHERE page_id = $1', [toId])).toEqual([{ tag: 'pg-tag' }]);
      expect(await engine.executeRaw<{ source: string }>('SELECT source FROM raw_data WHERE page_id = $1', [toId])).toEqual([{ source: 'pg-src' }]);
      expect(await engine.executeRaw<{ entity_id: string; canonical: boolean }>('SELECT entity_id, canonical FROM entity_identities WHERE page_id = $1', [toId])).toEqual([{ entity_id: entityId, canonical: true }]);
      expect((await engine.executeRaw('SELECT 1 FROM link_relationships WHERE from_page_id = $1 AND to_page_id = $2', [toId, otherId])).length).toBe(1);
      expect((await engine.executeRaw('SELECT 1 FROM link_transitions WHERE from_page_id = $1 AND origin_page_id = $1', [toId])).length).toBe(1);
      expect((await engine.executeRaw('SELECT 1 FROM link_edge_proposals WHERE from_page_id = $1 AND ending_to_page_id = $1', [toId])).length).toBe(1);
      expect((await engine.executeRaw('SELECT 1 FROM wanted_links WHERE origin_page_id = $1', [toId])).length).toBe(1);
      expect((await engine.executeRaw<{ tier: string }>('SELECT tier FROM page_label_guards WHERE page_id = $1', [toId]))[0]?.tier).toBe('operator_curated');
      expect((await engine.executeRaw('SELECT 1 FROM guest_promotions WHERE guest_page_id = $1', [toId])).length).toBe(1);
      expect((await engine.executeRaw<{ spent_usd: number }>('SELECT spent_usd FROM page_derivation_spend WHERE page_id = $1 AND family = $2', [toId, 'facts']))[0]!.spent_usd).toBeCloseTo(0.75, 6);
      const [pgBudget] = await engine.executeRaw<{ state: string; spent_usd: number; cap_usd: number }>('SELECT state, spent_usd, cap_usd FROM page_embedding_budget WHERE page_id = $1', [toId]);
      expect(pgBudget!.state).toBe('capped');
      expect(pgBudget!.spent_usd).toBeCloseTo(1.5, 6);
      expect(pgBudget!.cap_usd).toBeCloseTo(1.2, 6);
      expect(Number((await engine.executeRaw<{ seq: string | number }>('SELECT seq FROM conversation_publication_clock WHERE page_id = $1', [toId]))[0]?.seq)).toBe(11);
      expect((await engine.executeRaw<{ slug: string }>('SELECT slug FROM chronicle_page_state WHERE page_id = $1', [toId]))[0]?.slug).toBe('people/pg-new');
      expect((await engine.executeRaw<{ tombstoned: boolean }>('SELECT tombstoned FROM extract_atoms_page_state WHERE page_id = $1', [toId]))[0]?.tombstoned).toBe(true);
      expect((await engine.executeRaw('SELECT 1 FROM page_retrievals WHERE page_id = $1', [toId])).length).toBe(1);
    });
  });
}
