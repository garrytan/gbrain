/**
 * Verifies that `movePageIdReferences` relocates every durable page-id-keyed
 * reference onto the surviving page before the retired page is purged,
 * preserves trust tiers, respects purge tombstones, handles multi-column
 * self-loop/symmetric collisions, preserves monotonic invariants, is
 * idempotent, rethrows unrelated schema/capability errors, and pins every
 * `FOREIGN KEY ... REFERENCES public.pages(id)` in `pg_constraint` against
 * `PAGE_ID_FK_INVENTORY`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { maintenanceTransaction } from '../src/core/persistence/attribution.ts';
import { withWriteTrust } from '../src/core/persistence/context.ts';
import {
  movePageIdReferences,
  PAGE_ID_FK_BY_KEY,
  PAGE_ID_FK_INVENTORY,
  type PageIdRelocationTx,
} from '../src/core/page-state/rename-alias.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);

afterAll(async () => {
  await engine.disconnect();
});

async function seedSource(eng: BrainEngine): Promise<{ sourceId: string; incarnation: string }> {
  const sourceId = `ws2-${randomUUID().slice(0, 8)}`;
  await eng.executeRaw('INSERT INTO sources(id, name) VALUES($1, $1)', [sourceId]);
  const [row] = await eng.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id = $1', [sourceId]);
  return { sourceId, incarnation: row!.incarnation };
}

async function seedPage(eng: BrainEngine, sourceId: string, slug: string): Promise<number> {
  await eng.putPage(slug, { type: 'person', title: slug, compiled_truth: `Body of ${slug}` }, { sourceId });
  const [row] = await eng.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id = $1 AND slug = $2', [sourceId, slug]);
  return Number(row!.id);
}

describe('PAGE_ID_FK_INVENTORY schema drift guard (PGLite)', () => {
  test('classifies every public FK referencing pages(id) with zero unclassified and zero stale entries', async () => {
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
    const catalogKeys = rows.map(r => `${r.tbl}.${r.col}`);
    const catalogSet = new Set(catalogKeys);
    const unclassified = catalogKeys.filter(k => !PAGE_ID_FK_BY_KEY.has(k));
    const stale = PAGE_ID_FK_INVENTORY.map(e => `${e.table}.${e.column}`).filter(k => !catalogSet.has(k));

    expect(unclassified).toEqual([]);
    expect(stale).toEqual([]);
    expect(PAGE_ID_FK_BY_KEY.size).toBe(PAGE_ID_FK_INVENTORY.length);
    for (const entry of PAGE_ID_FK_INVENTORY) {
      expect(['repoint', 'merge', 'stay_with_retired']).toContain(entry.disposition);
      expect(entry.rationale.trim().length).toBeGreaterThan(10);
    }
  });
});

describe('movePageIdReferences full FK relocation', () => {
  test('relocates all durable page-id references so none are lost when the retired page is purged', async () => {
    const { sourceId, incarnation } = await seedSource(engine);
    const fromId = await seedPage(engine, sourceId, 'people/alice-old');
    const toId = await seedPage(engine, sourceId, 'people/alice-new');
    const otherId = await seedPage(engine, sourceId, 'people/bob-example');
    const synthId = await seedPage(engine, sourceId, 'notes/synth-example');
    const entityA = `ent-${randomUUID().slice(0, 8)}`;
    const entityB = `ent-${randomUUID().slice(0, 8)}`;

    await maintenanceTransaction(engine, async tx => {
      await withWriteTrust(tx, { tier: 'operator_curated', origin: { kind: 'user_said' } }, async () => {
        const [t1] = await tx.executeRaw<{ id: number }>(
          `INSERT INTO takes(page_id, row_num, claim, kind, holder) VALUES($1, 1, 'Alice leads platform', 'prediction', 'alice') RETURNING id`,
          [fromId],
        );
        await tx.executeRaw(
          `INSERT INTO takes(page_id, row_num, claim, kind, holder) VALUES($1, 2, 'Shared claim', 'thesis', 'alice')`,
          [fromId],
        );
        await tx.executeRaw(
          `INSERT INTO takes(page_id, row_num, claim, kind, holder) VALUES($1, 3, 'Purged claim on dest', 'thesis', 'alice')`,
          [fromId],
        );
        await tx.executeRaw(
          `INSERT INTO takes(page_id, row_num, claim, kind, holder) VALUES($1, 2, 'Shared claim', 'thesis', 'alice')`,
          [toId],
        );
        await tx.executeRaw(
          `INSERT INTO take_purges(source_id, subject, claim_hash) VALUES($1, 'people/alice-new', gbrain_fact_fingerprint('Purged claim on dest'))`,
          [sourceId],
        );
        await tx.executeRaw(
          `INSERT INTO takes(page_id, row_num, claim, kind, holder) VALUES($1, 1, 'Bob ships weekly', 'thesis', 'bob')`,
          [otherId],
        );
        await tx.executeRaw(
          `INSERT INTO synthesis_evidence(synthesis_page_id, take_page_id, take_row_num, citation_index) VALUES($1, $2, 1, 1)`,
          [synthId, fromId],
        );
        await tx.executeRaw(
          `INSERT INTO synthesis_evidence(synthesis_page_id, take_page_id, take_row_num, citation_index) VALUES($1, $2, 3, 2)`,
          [synthId, fromId],
        );
        await tx.executeRaw(
          `INSERT INTO synthesis_evidence(synthesis_page_id, take_page_id, take_row_num, citation_index) VALUES($1, $1, 1, 3)`,
          [fromId],
        );
        await tx.executeRaw(
          `INSERT INTO synthesis_evidence(synthesis_page_id, take_page_id, take_row_num, citation_index) VALUES($1, $2, 1, 4)`,
          [fromId, otherId],
        );
        await tx.executeRaw(
          `INSERT INTO drift_decisions(take_id, page_id, row_num, recommended_weight, reasoning) VALUES($1, $2, 1, 0.75, 'steady')`,
          [t1!.id, fromId],
        );
        await tx.executeRaw(
          `INSERT INTO take_domain_assignments(take_id, domain, pack) VALUES($1, 'infra', 'default')`,
          [t1!.id],
        );
        await tx.executeRaw(
          `INSERT INTO take_horizons(take_id, claim_sha256, horizon_date, basis) VALUES($1, 'abc123', '2027-01-01', 'stated')`,
          [t1!.id],
        );
        await tx.executeRaw(
          `INSERT INTO timeline_entries(page_id, date, source, summary) VALUES($1, '2026-05-01', 'manual', 'Alice joined board')`,
          [fromId],
        );
      });

      await tx.executeRaw(`INSERT INTO tags(page_id, tag, tag_source) VALUES($1, 'founder', 'added'), ($1, 'shared-tag', 'added')`, [fromId]);
      await tx.executeRaw(`INSERT INTO tags(page_id, tag, tag_source) VALUES($1, 'shared-tag', 'frontmatter')`, [toId]);

      await tx.executeRaw(`INSERT INTO raw_data(page_id, source, data) VALUES($1, 'crm', '{"a":1}'::jsonb), ($1, 'shared-src', '{"old":true}'::jsonb)`, [fromId]);
      await tx.executeRaw(`INSERT INTO raw_data(page_id, source, data) VALUES($1, 'shared-src', '{"new":true}'::jsonb)`, [toId]);

      await tx.executeRaw(`INSERT INTO entity_identities(entity_id, source_id, page_id, canonical) VALUES($1, $2, $3, true)`, [entityA, sourceId, fromId]);
      await tx.executeRaw(`INSERT INTO entity_identities(entity_id, source_id, page_id, canonical) VALUES($1, $2, $3, false)`, [entityA, sourceId, toId]);
      const otherSource = `ws2-other-${randomUUID().slice(0, 6)}`;
      await tx.executeRaw('INSERT INTO sources(id, name) VALUES($1, $1)', [otherSource]);
      await tx.executeRaw(`INSERT INTO entity_identities(entity_id, source_id, page_id, canonical) VALUES($1, $2, $3, true)`, [entityB, otherSource, fromId]);

      await tx.executeRaw(
        `INSERT INTO link_relationships(from_page_id, to_page_id, link_type, scope, source_id, semantics, valid_ranges, status_now, evidence_hash)
         VALUES($1, $2, 'works_at', 'all', $3, 'state', '{[2024-01-01,)}'::datemultirange, 'live', 'h1'),
               ($2, $1, 'advises', 'all', $3, 'state', '{[2025-01-01,)}'::datemultirange, 'live', 'h2')`,
        [fromId, otherId, sourceId],
      );
      await tx.executeRaw(
        `INSERT INTO link_relationships(from_page_id, to_page_id, link_type, scope, source_id, semantics, valid_ranges, status_now, evidence_hash)
         VALUES($1, $2, 'works_at', 'all', $3, 'state', '{[2024-01-01,)}'::datemultirange, 'live', 'h-existing')`,
        [toId, otherId, sourceId],
      );

      await tx.executeRaw(
        `INSERT INTO link_transitions(source_id, from_page_id, to_page_id, origin_page_id, link_type, kind, occurred_on, producer)
         VALUES($1, $2, $3, $2, 'works_at', 'start', '2024-01-01', 'explicit'),
               ($1, $3, $2, NULL, 'advises', 'start', '2025-01-01', 'manual')`,
        [sourceId, fromId, otherId],
      );
      await tx.executeRaw(
        `INSERT INTO link_transitions(source_id, from_page_id, to_page_id, origin_page_id, link_type, kind, occurred_on, producer)
         VALUES($1, $3, $2, NULL, 'advises', 'start', '2025-01-01', 'manual')`,
        [sourceId, toId, otherId],
      );

      await tx.executeRaw(
        `INSERT INTO link_edge_proposals(source_id, from_page_id, a_to_page_id, b_to_page_id, ending_to_page_id, link_type, evidence_hash, status)
         VALUES($1, $2, $3, $4, $2, 'works_at', 'ev1', 'proposed'),
               ($1, $3, $2, $4, $2, 'advises', 'ev2', 'proposed')`,
        [sourceId, fromId, otherId, synthId],
      );

      await tx.executeRaw(
        `INSERT INTO wanted_links(origin_page_id, source_id, producer, ref_kind, target_source_id, target_ref, checked_at)
         VALUES($1, $2, 'body', 'slug', $2, 'people/missing-one', now()),
               ($1, $2, 'body', 'slug', $2, 'people/shared-missing', now())`,
        [fromId, sourceId],
      );
      await tx.executeRaw(
        `INSERT INTO wanted_links(origin_page_id, source_id, producer, ref_kind, target_source_id, target_ref, checked_at)
         VALUES($1, $2, 'body', 'slug', $2, 'people/shared-missing', now())`,
        [toId, sourceId],
      );

      await tx.executeRaw(`INSERT INTO page_label_guards(page_id, tier) VALUES($1, 'operator_curated'), ($2, 'agent_written')`, [fromId, toId]);

      await tx.executeRaw(
        `INSERT INTO guest_promotions(guest_page_id, target_source_id, target_slug, promoted_by_kind, promoted_by_id)
         VALUES($1, $2, 'people/promoted-target', 'local_cli', 'owner')`,
        [fromId, sourceId],
      );

      await tx.executeRaw(
        `INSERT INTO guest_marks(page_id, source_id, slug_at_write, audience_member, group_slug, sender_label, saved_at, writer_kind, writer_id)
         VALUES($1, $2, 'people/alice-old', 'member-a', 'grp', 'sender', now(), 'local_cli', 'owner')`,
        [fromId, sourceId],
      );

      await tx.executeRaw(`INSERT INTO page_derivation_spend(page_id, family, spent_usd, reserved_usd) VALUES($1, 'facts', 0.40, 0.10), ($1, 'synopsis', 0.25, 0)`, [fromId]);
      await tx.executeRaw(`INSERT INTO page_derivation_spend(page_id, family, spent_usd, reserved_usd) VALUES($1, 'facts', 0.30, 0.05)`, [toId]);

      await tx.executeRaw(
        `INSERT INTO page_embedding_budget(page_id, state, reason, spent_usd, unpriced_calls, cap_usd) VALUES($1, 'capped', 'budget_exceeded', 1.25, 2, 1.50)`,
        [fromId],
      );
      await tx.executeRaw(
        `INSERT INTO page_embedding_budget(page_id, state, reason, spent_usd, unpriced_calls, cap_usd) VALUES($1, 'held', 'oversized', 0.50, 1, 2.00)`,
        [toId],
      );

      await tx.executeRaw(`INSERT INTO conversation_publication_clock(page_id, seq) VALUES($1, 7), ($2, 3)`, [fromId, toId]);

      await tx.executeRaw(
        `INSERT INTO chronicle_page_state(source_id, page_id, content_hash, extractor_version, slug, state, trigger, cost_usd, campaign_id)
         VALUES($1, $2, 'hash-from-1', 1, 'people/alice-old', 'extracted', 'backfill', 0.12, 'camp-1')`,
        [sourceId, fromId],
      );

      await tx.executeRaw(
        `INSERT INTO extract_atoms_page_state(source_incarnation, page_id, content_hash, fail_count, tombstoned)
         VALUES($1::uuid, $2, 'atom-hash-1', 3, true)`,
        [incarnation, fromId],
      );

      await tx.executeRaw(`INSERT INTO page_retrievals(page_id, last_retrieved_at) VALUES($1, '2026-06-15T00:00:00Z'), ($2, '2026-05-01T00:00:00Z')`, [fromId, toId]);

      await tx.executeRaw(
        `INSERT INTO page_view_digests(page_id, revision, view, audience, total_bytes, total_lines, sha256)
         VALUES($1, 'rev-old', 'read', 'trusted', 12, 1, 'deadbeef')`,
        [fromId],
      );
    });

    await maintenanceTransaction(engine, async tx => {
      await withWriteTrust(tx, { tier: 'agent_written', origin: { kind: 'agent_inferred' } }, async () => {
        await movePageIdReferences(tx, fromId, toId);
      });
    });

    // Idempotent on re-run; guest_marks stays untouched without tripping guest_marks_immutable.
    await maintenanceTransaction(engine, async tx => {
      await movePageIdReferences(tx, fromId, toId);
    });
    expect((await engine.executeRaw('SELECT 1 FROM guest_marks WHERE page_id = $1', [fromId])).length).toBe(1);

    // Simulate 72h purge cascade: hard-delete the retired page!
    await maintenanceTransaction(engine, async tx => {
      await tx.executeRaw('DELETE FROM pages WHERE id = $1', [fromId]);
    });

    const takes = await engine.executeRaw<{ row_num: number; claim: string; trust_tier: string }>('SELECT row_num, claim, trust_tier FROM takes WHERE page_id = $1 ORDER BY row_num', [toId]);
    expect(takes).toEqual([
      { row_num: 1, claim: 'Alice leads platform', trust_tier: 'operator_curated' },
      { row_num: 2, claim: 'Shared claim', trust_tier: 'operator_curated' },
    ]);

    const synthEv = await engine.executeRaw<{ synthesis_page_id: number; take_page_id: number; take_row_num: number }>(
      'SELECT synthesis_page_id, take_page_id, take_row_num FROM synthesis_evidence ORDER BY synthesis_page_id, take_page_id, take_row_num',
    );
    expect(synthEv).toContainEqual({ synthesis_page_id: synthId, take_page_id: toId, take_row_num: 1 });
    expect(synthEv).toContainEqual({ synthesis_page_id: toId, take_page_id: toId, take_row_num: 1 });
    expect(synthEv).toContainEqual({ synthesis_page_id: toId, take_page_id: otherId, take_row_num: 1 });
    expect(synthEv.some(r => r.take_row_num === 3)).toBe(false);

    const drift = await engine.executeRaw<{ page_id: number; row_num: number }>('SELECT page_id, row_num FROM drift_decisions WHERE page_id = $1', [toId]);
    expect(drift).toEqual([{ page_id: toId, row_num: 1 }]);
    expect((await engine.executeRaw('SELECT 1 FROM take_domain_assignments WHERE domain = $1', ['infra'])).length).toBe(1);
    expect((await engine.executeRaw('SELECT 1 FROM take_horizons WHERE claim_sha256 = $1', ['abc123'])).length).toBe(1);

    const timeline = await engine.executeRaw<{ summary: string; trust_tier: string }>('SELECT summary, trust_tier FROM timeline_entries WHERE page_id = $1', [toId]);
    expect(timeline).toEqual([{ summary: 'Alice joined board', trust_tier: 'operator_curated' }]);

    const tags = await engine.executeRaw<{ tag: string; tag_source: string }>('SELECT tag, tag_source FROM tags WHERE page_id = $1 ORDER BY tag', [toId]);
    expect(tags).toEqual([
      { tag: 'founder', tag_source: 'added' },
      { tag: 'shared-tag', tag_source: 'added' },
    ]);

    const raw = await engine.executeRaw<{ source: string; data: Record<string, unknown> }>('SELECT source, data FROM raw_data WHERE page_id = $1 ORDER BY source', [toId]);
    expect(raw).toEqual([
      { source: 'crm', data: { a: 1 } },
      { source: 'shared-src', data: { new: true } },
    ]);

    const identities = await engine.executeRaw<{ entity_id: string; canonical: boolean }>(
      'SELECT entity_id, canonical FROM entity_identities WHERE page_id = $1 ORDER BY entity_id',
      [toId],
    );
    expect(identities).toEqual([
      { entity_id: entityA, canonical: true },
      { entity_id: entityB, canonical: true },
    ].sort((a, b) => a.entity_id.localeCompare(b.entity_id)));

    const rels = await engine.executeRaw<{ from_page_id: number; to_page_id: number; link_type: string; evidence_hash: string }>(
      'SELECT from_page_id, to_page_id, link_type, evidence_hash FROM link_relationships WHERE from_page_id = $1 OR to_page_id = $1 ORDER BY link_type',
      [toId],
    );
    expect(rels).toEqual([
      { from_page_id: otherId, to_page_id: toId, link_type: 'advises', evidence_hash: 'h2' },
      { from_page_id: toId, to_page_id: otherId, link_type: 'works_at', evidence_hash: 'h-existing' },
    ]);

    const trans = await engine.executeRaw<{ from_page_id: number; to_page_id: number; origin_page_id: number | null; link_type: string }>(
      'SELECT from_page_id, to_page_id, origin_page_id, link_type FROM link_transitions WHERE from_page_id = $1 OR to_page_id = $1 ORDER BY link_type',
      [toId],
    );
    expect(trans).toEqual([
      { from_page_id: otherId, to_page_id: toId, origin_page_id: null, link_type: 'advises' },
      { from_page_id: toId, to_page_id: otherId, origin_page_id: toId, link_type: 'works_at' },
    ]);

    const props = await engine.executeRaw<{ from_page_id: number; a_to_page_id: number; ending_to_page_id: number | null; evidence_hash: string }>(
      'SELECT from_page_id, a_to_page_id, ending_to_page_id, evidence_hash FROM link_edge_proposals ORDER BY evidence_hash',
    );
    expect(props).toEqual([
      { from_page_id: toId, a_to_page_id: otherId, ending_to_page_id: toId, evidence_hash: 'ev1' },
      { from_page_id: otherId, a_to_page_id: toId, ending_to_page_id: toId, evidence_hash: 'ev2' },
    ]);

    const wanted = await engine.executeRaw<{ target_ref: string }>('SELECT target_ref FROM wanted_links WHERE origin_page_id = $1 ORDER BY target_ref', [toId]);
    expect(wanted).toEqual([{ target_ref: 'people/missing-one' }, { target_ref: 'people/shared-missing' }]);

    const [guard] = await engine.executeRaw<{ tier: string }>('SELECT tier FROM page_label_guards WHERE page_id = $1', [toId]);
    expect(guard?.tier).toBe('operator_curated');

    const [promo] = await engine.executeRaw<{ target_slug: string }>('SELECT target_slug FROM guest_promotions WHERE guest_page_id = $1', [toId]);
    expect(promo?.target_slug).toBe('people/promoted-target');

    const spend = await engine.executeRaw<{ family: string; spent_usd: number; reserved_usd: number }>(
      'SELECT family, spent_usd, reserved_usd FROM page_derivation_spend WHERE page_id = $1 ORDER BY family',
      [toId],
    );
    expect(spend[0]!.family).toBe('facts');
    expect(spend[0]!.spent_usd).toBeCloseTo(0.70, 6);
    expect(spend[0]!.reserved_usd).toBeCloseTo(0.15, 6);
    expect(spend[1]!.family).toBe('synopsis');
    expect(spend[1]!.spent_usd).toBeCloseTo(0.25, 6);

    const [budget] = await engine.executeRaw<{ state: string; reason: string; spent_usd: number; unpriced_calls: number; cap_usd: number }>(
      'SELECT state, reason, spent_usd, unpriced_calls, cap_usd FROM page_embedding_budget WHERE page_id = $1',
      [toId],
    );
    expect(budget).toMatchObject({ state: 'capped', reason: 'budget_exceeded', unpriced_calls: 3, cap_usd: 1.5 });
    expect(budget!.spent_usd).toBeCloseTo(1.75, 6);

    const [clock] = await engine.executeRaw<{ seq: string | number }>('SELECT seq FROM conversation_publication_clock WHERE page_id = $1', [toId]);
    expect(Number(clock?.seq)).toBe(7);

    const [chron] = await engine.executeRaw<{ slug: string; cost_usd: string }>('SELECT slug, cost_usd::text AS cost_usd FROM chronicle_page_state WHERE page_id = $1', [toId]);
    expect(chron).toEqual({ slug: 'people/alice-new', cost_usd: '0.12' });

    const [atoms] = await engine.executeRaw<{ fail_count: number; tombstoned: boolean }>('SELECT fail_count, tombstoned FROM extract_atoms_page_state WHERE page_id = $1', [toId]);
    expect(atoms).toEqual({ fail_count: 3, tombstoned: true });

    const [ret] = await engine.executeRaw<{ ts: string }>(`SELECT to_char(last_retrieved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS ts FROM page_retrievals WHERE page_id = $1`, [toId]);
    expect(ret?.ts).toBe('2026-06-15');

    // stay_with_retired rows cascaded cleanly with retired page
    expect(await engine.executeRaw('SELECT 1 FROM page_view_digests WHERE page_id IN ($1, $2)', [fromId, toId])).toEqual([]);
    expect(await engine.executeRaw('SELECT 1 FROM guest_marks WHERE page_id IN ($1, $2)', [fromId, toId])).toEqual([]);
  });

  test('preserves monotonic survivor state (never weakens guard/budget/clock/recency) and handles all 4 pair combinations cleanly', async () => {
    const { sourceId } = await seedSource(engine);
    const fromId = await seedPage(engine, sourceId, 'people/mono-old');
    const toId = await seedPage(engine, sourceId, 'people/mono-new');

    await maintenanceTransaction(engine, async tx => {
      // Survivor already has stronger guard, stricter budget state, higher clock, newer retrieval
      await tx.executeRaw(`INSERT INTO page_label_guards(page_id, tier) VALUES($1, 'agent_written'), ($2, 'operator_curated')`, [fromId, toId]);
      await tx.executeRaw(`INSERT INTO page_embedding_budget(page_id, state, reason, spent_usd, cap_usd) VALUES($1, 'open', NULL, 0.20, 3.00), ($2, 'capped', 'survivor_cap', 1.00, 1.00)`, [fromId, toId]);
      await tx.executeRaw(`INSERT INTO conversation_publication_clock(page_id, seq) VALUES($1, 2), ($2, 9)`, [fromId, toId]);
      await tx.executeRaw(`INSERT INTO page_retrievals(page_id, last_retrieved_at) VALUES($1, '2026-01-01T00:00:00Z'), ($2, '2026-08-01T00:00:00Z')`, [fromId, toId]);

      // All 4 pair combinations on link_relationships & link_transitions: (from,from), (from,to), (to,from), (to,to)
      for (const [f, t, h] of [[fromId, fromId, 'ff'], [fromId, toId, 'ft'], [toId, fromId, 'tf'], [toId, toId, 'tt']] as const) {
        await tx.executeRaw(
          `INSERT INTO link_relationships(from_page_id, to_page_id, link_type, scope, source_id, semantics, valid_ranges, status_now, evidence_hash)
           VALUES($1, $2, 'related', 'all', $3, 'state', '{[2024-01-01,)}'::datemultirange, 'live', $4)`,
          [f, t, sourceId, h],
        );
        await tx.executeRaw(
          `INSERT INTO link_transitions(source_id, from_page_id, to_page_id, origin_page_id, link_type, kind, occurred_on, producer)
           VALUES($1, $2, $3, $2, 'related', 'start', '2024-01-01', 'manual')`,
          [sourceId, f, t],
        );
      }
      await movePageIdReferences(tx, fromId, toId);
    });

    expect((await engine.executeRaw<{ tier: string }>('SELECT tier FROM page_label_guards WHERE page_id = $1', [toId]))[0]?.tier).toBe('operator_curated');
    expect((await engine.executeRaw<{ state: string; reason: string; cap_usd: number }>('SELECT state, reason, cap_usd FROM page_embedding_budget WHERE page_id = $1', [toId]))[0]).toEqual({ state: 'capped', reason: 'survivor_cap', cap_usd: 1 });
    expect(Number((await engine.executeRaw<{ seq: string | number }>('SELECT seq FROM conversation_publication_clock WHERE page_id = $1', [toId]))[0]?.seq)).toBe(9);
    expect((await engine.executeRaw<{ ts: string }>(`SELECT to_char(last_retrieved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS ts FROM page_retrievals WHERE page_id = $1`, [toId]))[0]?.ts).toBe('2026-08-01');
    expect(await engine.executeRaw<{ evidence_hash: string }>('SELECT evidence_hash FROM link_relationships WHERE from_page_id IN ($1, $2) OR to_page_id IN ($1, $2)', [fromId, toId])).toEqual([{ evidence_hash: 'tt' }]);
    expect((await engine.executeRaw('SELECT 1 FROM link_transitions WHERE from_page_id IN ($1, $2) OR to_page_id IN ($1, $2)', [fromId, toId])).length).toBe(1);
  });

  test('rethrows unrelated column/table errors and skips only matching missing optional tables', async () => {
    const fakeTx = (err: Error): PageIdRelocationTx => {
      const sp = { executeRaw: async () => { throw err; } } as unknown as BrainEngine;
      return {
        transaction: (async <T>(fn: (t: BrainEngine) => Promise<T>) => fn(sp)) as BrainEngine['transaction'],
        executeRaw: (async () => []) as BrainEngine['executeRaw'],
        readTransactionSettings: (async (names: readonly string[]) => names.map(() => null)) as BrainEngine['readTransactionSettings'],
        applyTransactionSettings: (async () => undefined) as BrainEngine['applyTransactionSettings'],
      };
    };
    const badCol = Object.assign(new Error('column "zz_missing" of relation "links" does not exist'), { code: '42703' });
    const badTbl = Object.assign(new Error('relation "zz_other_table" does not exist'), { code: '42P01' });
    await expect(movePageIdReferences(fakeTx(badCol), 1, 2)).rejects.toThrow('zz_missing');
    await expect(movePageIdReferences(fakeTx(badTbl), 1, 2)).rejects.toThrow('zz_other_table');
  });
});
