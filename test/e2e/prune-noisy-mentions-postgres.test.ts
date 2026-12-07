/**
 * Postgres E2E for the common-word auto-mention gate + batched prune repair
 * (`gbrain repair prune-noisy-mentions`).
 *
 * Verifies:
 * 1. The batched DELETE subquery plans against `idx_links_to` with no Sort node
 *    even when `links` has thousands of rows across many targets.
 * 2. Dry-run reports accurate candidate counts and mutates zero rows.
 * 3. `--apply` with small `batchSize` deletes strictly plain derived
 *    `link_type='mentions' AND link_source='mentions'` edges pointing to noisy
 *    targets (common words, punctuated words, AND `DEFAULT_IGNORE_LIST` pages)
 *    in bounded batches, while preserving explicit `markdown`,
 *    `wikilink-resolved`, `manual`, `mcp-remote-mention`, typed NER mentions,
 *    legitimate targets, and `mentions.allow` opt-ins.
 * 4. Subsequent `runMentionPass` does not re-create pruned common-word or
 *    default-ignored single-word auto-mentions on real Postgres.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { runMentionPass } from '../../src/core/mentions/pass.ts';
import { resolveRepairScope, runRepair } from '../../src/core/repair/core.ts';
import { pruneNoisyMentionsRepair } from '../../src/core/repair/prune-noisy-mentions.ts';
import { getEngine, hasDatabase, setupDB, teardownDB } from './helpers.ts';

const describePg = hasDatabase() ? describe : describe.skip;

describePg('prune-noisy-mentions + common-word gate on Postgres', () => {
  const ids: Record<string, number> = {};

  beforeAll(async () => {
    const engine = await setupDB();
    await engine.setConfig('mentions.allow', '["apple"]');

    const entities: Array<[string, string]> = [
      ['companies/status', 'Status'],
      ['companies/this-punct', 'this.'],
      ['companies/square', 'Square'],        // in DEFAULT_IGNORE_LIST, not in mentions.allow -> pruned
      ['companies/apple', 'Apple'],          // in DEFAULT_IGNORE_LIST, opted in via mentions.allow -> kept
      ['companies/kubernetes', 'Kubernetes'],
      ['companies/acme-example', 'Acme Example'],
    ];
    for (const [slug, title] of entities) {
      await engine.putPage(slug, {
        type: 'company',
        title,
        compiled_truth: `# ${title}\n\nCompany profile.`,
        timeline: '',
        frontmatter: { type: 'company', title },
      }, { sourceId: 'default' });
    }

    // Create 1,200 note pages + background links across distinct targets so Postgres
    // statistics strongly favor idx_links_to over a sequential scan.
    await engine.executeRaw(`
      INSERT INTO pages (source_id, slug, type, title, compiled_truth)
      SELECT 'default', 'notes/bg-' || g, 'note', 'Note ' || g,
             'Status update: this. note references Kubernetes, Acme Example, Square, and Apple.'
      FROM generate_series(1, 1200) g
    `);

    const pageRows = await engine.executeRaw<{ slug: string; id: number }>(
      "SELECT slug, id FROM pages WHERE slug IN ('companies/status', 'companies/this-punct', 'companies/square', 'companies/apple', 'companies/kubernetes', 'companies/acme-example')",
    );
    for (const r of pageRows) ids[r.slug] = Number(r.id);

    // Background links to legitimate entities (2,400 rows) — MUST survive
    await engine.executeRaw(`
      INSERT INTO links (from_page_id, to_page_id, link_type, link_source, link_kind, context)
      SELECT id, $1, 'mentions', 'mentions', 'plain', 'Kubernetes'
      FROM pages WHERE slug LIKE 'notes/bg-%'
    `, [ids['companies/kubernetes']]);
    await engine.executeRaw(`
      INSERT INTO links (from_page_id, to_page_id, link_type, link_source, link_kind, context)
      SELECT id, $1, 'mentions', 'mentions', 'plain', 'Acme Example'
      FROM pages WHERE slug LIKE 'notes/bg-%'
    `, [ids['companies/acme-example']]);

    // Noisy derived plain auto-mentions: Status (650), this. (250), Square (150 via DEFAULT_IGNORE_LIST) -> 1,050 total
    await engine.executeRaw(`
      INSERT INTO links (from_page_id, to_page_id, link_type, link_source, link_kind, context)
      SELECT id, $1, 'mentions', 'mentions', 'plain', 'Status'
      FROM pages WHERE slug LIKE 'notes/bg-%' LIMIT 650
    `, [ids['companies/status']]);
    await engine.executeRaw(`
      INSERT INTO links (from_page_id, to_page_id, link_type, link_source, link_kind, context)
      SELECT id, $1, 'mentions', 'mentions', 'plain', 'this.'
      FROM pages WHERE slug LIKE 'notes/bg-%' LIMIT 250
    `, [ids['companies/this-punct']]);
    await engine.executeRaw(`
      INSERT INTO links (from_page_id, to_page_id, link_type, link_source, link_kind, context)
      SELECT id, $1, 'mentions', 'mentions', 'plain', 'Square'
      FROM pages WHERE slug LIKE 'notes/bg-%' LIMIT 150
    `, [ids['companies/square']]);

    // Opted-in Apple plain auto-mentions (120 rows) — MUST survive because mentions.allow=['apple']
    await engine.executeRaw(`
      INSERT INTO links (from_page_id, to_page_id, link_type, link_source, link_kind, context)
      SELECT id, $1, 'mentions', 'mentions', 'plain', 'Apple'
      FROM pages WHERE slug LIKE 'notes/bg-%' LIMIT 120
    `, [ids['companies/apple']]);

    // Explicit / non-derived / typed edges to Status (tail notes avoid unique-key collision) — ALL MUST survive
    const sampleNotes = await engine.executeRaw<{ id: number }>(
      "SELECT id FROM pages WHERE slug LIKE 'notes/bg-%' ORDER BY id DESC LIMIT 6",
    );
    await engine.executeRaw(
      `INSERT INTO links (from_page_id, to_page_id, link_type, link_source, link_kind, context) VALUES
        ($1, $7, 'reference', 'markdown', 'plain', 'md'),
        ($2, $7, 'reference', 'wikilink-resolved', 'plain', 'wiki'),
        ($3, $7, 'mentions', 'manual', 'plain', 'manual'),
        ($4, $7, 'mentions', 'mcp-remote-mention', 'plain', 'remote'),
        ($5, $7, 'mentions', 'mentions', 'typed_ner', 'typed'),
        ($6, $7, 'related', 'mentions', 'plain', 'related')`,
      [
        Number(sampleNotes[0]!.id),
        Number(sampleNotes[1]!.id),
        Number(sampleNotes[2]!.id),
        Number(sampleNotes[3]!.id),
        Number(sampleNotes[4]!.id),
        Number(sampleNotes[5]!.id),
        ids['companies/status'],
      ],
    );

    await engine.executeRaw('ANALYZE pages');
    await engine.executeRaw('ANALYZE links');
  }, 120_000);

  afterAll(async () => {
    await teardownDB();
  });

  test('batched source-scoped SELECT uses idx_links_to with no Sort node', async () => {
    const engine = getEngine();
    const rows = await engine.executeRaw<{ 'QUERY PLAN': string }>(
      `EXPLAIN SELECT l.id, f.source_id, f.slug
       FROM links l
       JOIN pages f ON f.id = l.from_page_id
       WHERE l.to_page_id = $1
         AND f.source_id = ANY($2::text[])
         AND l.link_type = 'mentions'
         AND l.link_source = 'mentions'
         AND (l.link_kind IS NULL OR l.link_kind = 'plain')
       LIMIT 200`,
      [ids['companies/status'], ['default']],
    );
    const plan = rows.map(r => r['QUERY PLAN']).join('\n');
    expect(/idx_links_to/.test(plan)).toBe(true);
    expect(/\bSort\b/.test(plan)).toBe(false);
  });

  test('dry-run reports exact counts without mutating; --apply prunes in batches and preserves explicit/allowed edges', async () => {
    const engine = getEngine();
    const ctx = { engine, config: { engine: 'postgres' }, remote: false, logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
    const scope = await resolveRepairScope(engine);

    const preview = await runRepair(ctx, pruneNoisyMentionsRepair, scope, { apply: false, explicit: true });
    expect(preview.applied).toBe(0);
    const prevDetails = preview.details as { candidate_edges: number; candidate_targets: number; top_targets: Array<{ slug: string; edges: number; reason: string }> };
    expect(prevDetails.candidate_edges).toBe(1050); // 650 Status + 250 this. + 150 Square
    expect(prevDetails.candidate_targets).toBe(3);
    expect(prevDetails.top_targets.map(t => t.slug)).toEqual(['companies/status', 'companies/this-punct', 'companies/square']);

    const applied = await runRepair(ctx, pruneNoisyMentionsRepair, scope, {
      apply: true, explicit: true, batchSize: 200,
    });
    expect(applied.complete).toBe(true);
    const appDetails = applied.details as { deleted_edges: number; remaining_edges: number; batches: number };
    expect(appDetails.deleted_edges).toBe(1050);
    expect(appDetails.remaining_edges).toBe(0);
    expect(appDetails.batches).toBeGreaterThanOrEqual(7); // 4 + 2 + 1 batches

    // Verify all non-noisy / allowed / explicit / typed edges survived intact.
    const counts = await engine.executeRaw<{ slug: string; link_type: string; link_source: string; link_kind: string | null; n: string }>(
      `SELECT t.slug, l.link_type, l.link_source, l.link_kind, count(*)::text AS n
       FROM links l JOIN pages t ON t.id = l.to_page_id
       GROUP BY t.slug, l.link_type, l.link_source, l.link_kind
       ORDER BY t.slug, l.link_type, l.link_source, l.link_kind`,
    );
    const map = new Map(counts.map(r => [`${r.slug}|${r.link_type}|${r.link_source}|${r.link_kind ?? ''}`, Number(r.n)]));
    expect(map.get('companies/status|mentions|mentions|plain')).toBeUndefined();
    expect(map.get('companies/this-punct|mentions|mentions|plain')).toBeUndefined();
    expect(map.get('companies/square|mentions|mentions|plain')).toBeUndefined();
    expect(map.get('companies/status|reference|markdown|plain')).toBe(1);
    expect(map.get('companies/status|reference|wikilink-resolved|plain')).toBe(1);
    expect(map.get('companies/status|mentions|manual|plain')).toBe(1);
    expect(map.get('companies/status|mentions|mcp-remote-mention|plain')).toBe(1);
    expect(map.get('companies/status|mentions|mentions|typed_ner')).toBe(1);
    expect(map.get('companies/status|related|mentions|plain')).toBe(1);
    expect(map.get('companies/apple|mentions|mentions|plain')).toBe(120);
    expect(map.get('companies/kubernetes|mentions|mentions|plain')).toBe(1200);
    expect(map.get('companies/acme-example|mentions|mentions|plain')).toBe(1200);

    // Second run is a clean idempotent no-op.
    const second = await runRepair(ctx, pruneNoisyMentionsRepair, scope, { apply: true, explicit: true });
    expect(second.applied).toBe(0);
    expect((second.details as { deleted_edges: number }).deleted_edges).toBe(0);
  }, 60_000);

  test('subsequent runMentionPass on Postgres never re-creates pruned common-word or default-ignored mentions', async () => {
    const engine = getEngine();
    await engine.putPage('notes/fresh-check', {
      type: 'note',
      title: 'Fresh Check',
      compiled_truth: 'Status check: this. references Square, Apple, Acme Example, and Kubernetes.',
      timeline: '',
      frontmatter: { type: 'note', title: 'Fresh Check' },
    }, { sourceId: 'default' });
    await runMentionPass(engine);
    const rows = await engine.executeRaw<{ to_slug: string }>(
      `SELECT t.slug AS to_slug
       FROM links l
       JOIN pages f ON f.id = l.from_page_id
       JOIN pages t ON t.id = l.to_page_id
       WHERE f.slug = 'notes/fresh-check' AND l.link_source = 'mentions'
       ORDER BY t.slug`,
    );
    // Apple (allowed) + Acme Example + Kubernetes link; Status, this., and Square stay suppressed.
    expect(rows.map(r => r.to_slug)).toEqual(['companies/acme-example', 'companies/apple', 'companies/kubernetes']);
  }, 60_000);
});
