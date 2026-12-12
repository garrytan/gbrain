/**
 * GST-6559 (L1 + AD + AP) independent content-verification tests on BOTH real PGLite
 * and real Postgres 16 using the full live GBrain schema (initSchema):
 *   1. Blanked inline compiled_truth with unchanged content_hash -> RED
 *   2. Same-length inline word swap with unchanged content_hash -> RED
 *   3. Cleared pages.timeline (timeline-only change) with unchanged content_hash -> RED
 *   4. Same-length in-place mutation of page_segment_texts.body on body_storage='segmented'
 *      (unchanged content_hash, body_bytes, byte_len, manifest sha256) -> RED
 *   5. Broken global byte_start tiling and missing manifest segment coverage -> RED
 *   6. Dropped identical null-key fact row (2 -> 1) -> RED
 *   7. Dropped duplicate timeline_entries row (2 -> 1) -> RED
 *   8. JSON-looking prose key-order swap in facts.fact -> RED (literal prose comparison)
 *   9. Reorder control: reverse-order re-insert with fresh surrogate IDs + frontmatter JSONB
 *      key-order swap -> GREEN (0 diffs) on BOTH PGLite and Postgres 16.
 */
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';
import { diffContent, takeSnapshot, type Query } from '../../scripts/upgrade-matrix/snapshot.ts';

interface EngineHarness {
  name: string;
  query: Query;
  exec: (sql: string, params?: unknown[]) => Promise<void>;
  reset: () => Promise<void>;
  close: () => Promise<void>;
}

const SEG_TRUTH = Buffer.from('Segmented truth body bytes!', 'utf8');
const SEG_TIMELINE = Buffer.from('2026-02-01 Segmented timeline!', 'utf8');
const SHA_TRUTH_HEX = createHash('sha256').update(SEG_TRUTH).digest('hex');
const SHA_TIMELINE_HEX = createHash('sha256').update(SEG_TIMELINE).digest('hex');

async function seedFixture(h: EngineHarness): Promise<void> {
  await h.reset();
  await h.exec("INSERT INTO sources (id, name, config) VALUES ('l1-src', 'l1-src', '{}'::jsonb) ON CONFLICT (id) DO NOTHING");

  await h.exec(
    `INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, content_hash, frontmatter)
     VALUES ('l1-src', 'notes/inline', 'note', '{"a":1,"b":2}', 'Alpha signal verified.', '2026-01-01 Initial entry.', 'frozen-hash-inline', '{"k1":1,"k2":2}'::jsonb)`,
  );

  await h.exec(
    `INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, content_hash)
     VALUES ('l1-src', 'events/kickoff', 'event', 'Kickoff', 'Event body.', '', 'frozen-hash-ev')`,
  );

  const totalBytes = SEG_TRUTH.length + SEG_TIMELINE.length;
  await h.exec(
    `INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, content_hash, body_storage, body_generation, body_bytes)
     VALUES ('l1-src', 'notes/segmented', 'note', 'Segmented Note', NULL, NULL, 'frozen-hash-seg', 'segmented', 1, $1)`,
    [totalBytes],
  );
  const segPageRows = await h.query("SELECT id FROM pages WHERE source_id = 'l1-src' AND slug = 'notes/segmented'");
  const segPageId = Number(segPageRows[0]!.id);

  await h.exec(
    `INSERT INTO page_segment_texts (source_id, sha256, byte_len, line_count, body)
     VALUES ('l1-src', decode($1::text, 'hex'), $2, 1, decode($3::text, 'hex')),
            ('l1-src', decode($4::text, 'hex'), $5, 1, decode($6::text, 'hex'))`,
    [SHA_TRUTH_HEX, SEG_TRUTH.length, SEG_TRUTH.toString('hex'), SHA_TIMELINE_HEX, SEG_TIMELINE.length, SEG_TIMELINE.toString('hex')],
  );
  await h.exec(
    `INSERT INTO page_body_manifest
       (page_id, occurrence_id, gen_from, gen_to, seq, region, source_id, sha256, byte_start, byte_len, line_start, line_count, cut_kind, entry_state, static_proj_bytes, static_proj_lines, hash_state, staging_id)
     VALUES ($1, 1, 1, NULL, 0, 'truth', 'l1-src', decode($2::text, 'hex'), 0, $3::int, 0, 1, 'region_end', '{}'::jsonb, $3::int::bigint, 1, decode('00', 'hex'), NULL),
            ($1, 2, 1, NULL, 1, 'timeline', 'l1-src', decode($4::text, 'hex'), $3::int::bigint, $5::int, 1, 1, 'eof', '{}'::jsonb, $5::int::bigint, 1, decode('00', 'hex'), NULL)`,
    [segPageId, SHA_TRUTH_HEX, SEG_TRUTH.length, SHA_TIMELINE_HEX, SEG_TIMELINE.length],
  );

  await h.exec(
    `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, notability, context, source, valid_from, row_num, source_markdown_slug)
     VALUES ('l1-src', 'alice-example', 'Duplicate null-key fact', 'fact', 'private', 'medium', 'ctx-1', 'test-note', '2026-01-01T00:00:00Z', NULL, NULL),
            ('l1-src', 'alice-example', 'Duplicate null-key fact', 'fact', 'private', 'medium', 'ctx-1', 'test-note', '2026-01-01T00:00:00Z', NULL, NULL),
            ('l1-src', 'alice-example', '{"a":1,"b":2}', 'fact', 'private', 'medium', 'json-prose', 'test-note', '2026-01-01T00:00:00Z', NULL, NULL)`,
  );

  const inlineRows = await h.query("SELECT id FROM pages WHERE source_id = 'l1-src' AND slug = 'notes/inline'");
  const eventRows = await h.query("SELECT id FROM pages WHERE source_id = 'l1-src' AND slug = 'events/kickoff'");
  const inlineId = Number(inlineRows[0]!.id);
  const eventId = Number(eventRows[0]!.id);
  await h.exec(
    `INSERT INTO timeline_entries (page_id, event_page_id, date, source, summary, detail)
     VALUES ($1, $2, '2026-01-15', 'calendar', 'Kickoff event', 'Linked detail'),
            ($1, NULL, '2026-01-20', 'notes', 'Repeated milestone', 'Same detail'),
            ($1, NULL, '2026-01-21', 'notes', 'Follow-up milestone', 'Other detail')`,
    [inlineId, eventId],
  );
}

function registerL1Tests(getHarness: () => EngineHarness) {

    test('catches all 8 planted content-loss mutations even when stored content_hash is unchanged', async () => {
      const h = getHarness();
      await seedFixture(h);
      const baseline = await takeSnapshot(h.query, { catalog: false });
      expect(diffContent(baseline, baseline)).toEqual([]);

      // 1) Blanked inline compiled_truth with unchanged content_hash
      await h.exec("UPDATE pages SET compiled_truth = '' WHERE source_id = 'l1-src' AND slug = 'notes/inline'");
      let diffs = diffContent(baseline, await takeSnapshot(h.query, { catalog: false }));
      expect(diffs.some(x => x.where === 'pages ["l1-src","notes/inline"] truth_sha256')).toBe(true);

      // 2) Same-length inline word swap with unchanged content_hash
      await seedFixture(h);
      await h.exec("UPDATE pages SET compiled_truth = 'Omega signal verified.' WHERE source_id = 'l1-src' AND slug = 'notes/inline'");
      diffs = diffContent(baseline, await takeSnapshot(h.query, { catalog: false }));
      expect(diffs.some(x => x.where === 'pages ["l1-src","notes/inline"] truth_sha256')).toBe(true);

      // 3) Cleared pages.timeline (timeline-only change) with unchanged content_hash
      await seedFixture(h);
      await h.exec("UPDATE pages SET timeline = '' WHERE source_id = 'l1-src' AND slug = 'notes/inline'");
      diffs = diffContent(baseline, await takeSnapshot(h.query, { catalog: false }));
      expect(diffs.some(x => x.where === 'pages ["l1-src","notes/inline"] timeline_sha256')).toBe(true);

      // 4) Same-length in-place mutation of page_segment_texts.body (same byte_len, same content_hash, same sha256 key!)
      await seedFixture(h);
      const mutated = Buffer.from('Segmented truth body BYTES!', 'utf8');
      await h.exec(
        `UPDATE page_segment_texts SET body = decode($1::text, 'hex')
         WHERE source_id = 'l1-src' AND sha256 = decode($2::text, 'hex')`,
        [mutated.toString('hex'), SHA_TRUTH_HEX],
      );
      diffs = diffContent(baseline, await takeSnapshot(h.query, { catalog: false }));
      expect(diffs.some(x => x.where === 'pages ["l1-src","notes/segmented"] truth_sha256')).toBe(true);

      // 5a) Broken global tiling (byte_start reset to 0 on seq=1)
      await seedFixture(h);
      await h.exec("UPDATE page_body_manifest SET byte_start = 0 WHERE source_id = 'l1-src' AND seq = 1");
      const brokenTiling = await takeSnapshot(h.query, { catalog: false });
      expect(diffContent(baseline, brokenTiling).some(x => x.where.includes('body_integrity'))).toBe(true);

      // 5b) Missing manifest segment (dropped timeline segment so covered bytes != body_bytes)
      await seedFixture(h);
      await h.exec("DELETE FROM page_body_manifest WHERE source_id = 'l1-src' AND region = 'timeline'");
      const missingSeg = await takeSnapshot(h.query, { catalog: false });
      expect(diffContent(baseline, missingSeg).some(x => x.where.includes('body_integrity'))).toBe(true);

      // 6) Dropped one of two identical null-key facts
      await seedFixture(h);
      await h.exec("DELETE FROM facts WHERE id = (SELECT MIN(id) FROM facts WHERE fact = 'Duplicate null-key fact')");
      diffs = diffContent(baseline, await takeSnapshot(h.query, { catalog: false }));
      expect(diffs.some(x => x.kind === 'row_missing' && x.where.startsWith('facts '))).toBe(true);

      // 7) Dropped one of two duplicate timeline_entries rows
      await seedFixture(h);
      await h.exec("DELETE FROM timeline_entries WHERE id = (SELECT MIN(id) FROM timeline_entries WHERE summary = 'Repeated milestone')");
      diffs = diffContent(baseline, await takeSnapshot(h.query, { catalog: false }));
      expect(diffs.some(x => x.kind === 'row_missing' && x.where.startsWith('timeline_entries '))).toBe(true);

      // 8) JSON-looking prose text key-order swap in facts.fact is a real prose diff!
      await seedFixture(h);
      await h.exec(`UPDATE facts SET fact = '{"b":2,"a":1}' WHERE fact = '{"a":1,"b":2}'`);
      diffs = diffContent(baseline, await takeSnapshot(h.query, { catalog: false }));
      expect(diffs.length).toBeGreaterThan(0);
    }, 30_000);

    test('reorder control stays green with reversed insertion order, fresh surrogate IDs, and frontmatter JSONB key reorder', async () => {
      const h = getHarness();
      await seedFixture(h);
      const before = await takeSnapshot(h.query, { catalog: false });

      await h.reset();
      await h.exec("INSERT INTO sources (id, name, config) VALUES ('l1-src', 'l1-src', '{}'::jsonb) ON CONFLICT (id) DO NOTHING");
      await h.exec(
        `INSERT INTO pages (id, source_id, slug, type, title, compiled_truth, timeline, content_hash, body_storage, body_generation, body_bytes)
         VALUES (501, 'l1-src', 'notes/segmented', 'note', 'Segmented Note', NULL, NULL, 'frozen-hash-seg', 'segmented', 1, $1)`,
        [SEG_TRUTH.length + SEG_TIMELINE.length],
      );
      await h.exec(
        `INSERT INTO pages (id, source_id, slug, type, title, compiled_truth, timeline, content_hash)
         VALUES (502, 'l1-src', 'events/kickoff', 'event', 'Kickoff', 'Event body.', '', 'frozen-hash-ev')`,
      );
      await h.exec(
        `INSERT INTO pages (id, source_id, slug, type, title, compiled_truth, timeline, content_hash, frontmatter)
         VALUES (503, 'l1-src', 'notes/inline', 'note', '{"a":1,"b":2}', 'Alpha signal verified.', '2026-01-01 Initial entry.', 'frozen-hash-inline', '{"k2":2,"k1":1}'::jsonb)`,
      );
      await h.exec(
        `INSERT INTO page_segment_texts (source_id, sha256, byte_len, line_count, body)
         VALUES ('l1-src', decode($1::text, 'hex'), $2, 1, decode($3::text, 'hex')),
                ('l1-src', decode($4::text, 'hex'), $5, 1, decode($6::text, 'hex'))`,
        [SHA_TIMELINE_HEX, SEG_TIMELINE.length, SEG_TIMELINE.toString('hex'), SHA_TRUTH_HEX, SEG_TRUTH.length, SEG_TRUTH.toString('hex')],
      );
      await h.exec(
        `INSERT INTO page_body_manifest
           (page_id, occurrence_id, gen_from, gen_to, seq, region, source_id, sha256, byte_start, byte_len, line_start, line_count, cut_kind, entry_state, static_proj_bytes, static_proj_lines, hash_state, staging_id)
         VALUES (501, 20, 1, NULL, 1, 'timeline', 'l1-src', decode($1::text, 'hex'), $2::int::bigint, $3::int, 1, 1, 'eof', '{}'::jsonb, $3::int::bigint, 1, decode('00', 'hex'), NULL),
                (501, 10, 1, NULL, 0, 'truth', 'l1-src', decode($4::text, 'hex'), 0, $2::int, 0, 1, 'region_end', '{}'::jsonb, $2::int::bigint, 1, decode('00', 'hex'), NULL)`,
        [SHA_TIMELINE_HEX, SEG_TRUTH.length, SEG_TIMELINE.length, SHA_TRUTH_HEX],
      );
      await h.exec(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, notability, context, source, valid_from, row_num, source_markdown_slug)
         VALUES ('l1-src', 'alice-example', '{"a":1,"b":2}', 'fact', 'private', 'medium', 'json-prose', 'test-note', '2026-01-01T00:00:00Z', NULL, NULL),
                ('l1-src', 'alice-example', 'Duplicate null-key fact', 'fact', 'private', 'medium', 'ctx-1', 'test-note', '2026-01-01T00:00:00Z', NULL, NULL),
                ('l1-src', 'alice-example', 'Duplicate null-key fact', 'fact', 'private', 'medium', 'ctx-1', 'test-note', '2026-01-01T00:00:00Z', NULL, NULL)`,
      );
      await h.exec(
        `INSERT INTO timeline_entries (page_id, event_page_id, date, source, summary, detail)
         VALUES (503, NULL, '2026-01-21', 'notes', 'Follow-up milestone', 'Other detail'),
                (503, NULL, '2026-01-20', 'notes', 'Repeated milestone', 'Same detail'),
                (503, 502, '2026-01-15', 'calendar', 'Kickoff event', 'Linked detail')`,
      );

      const after = await takeSnapshot(h.query, { catalog: false });
      expect(diffContent(before, after)).toEqual([]);
    }, 30_000);
}

describe('GST-6559 L1 (PGLite): live body bytes, segmented storage, duplicates, and reorder control', () => {
  let engine: PGLiteEngine;
  let h: EngineHarness;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    h = {
      name: 'PGLite',
      query: (sql, params) => engine.executeRaw<Record<string, unknown>>(sql, params ?? []),
      exec: async (sql, params) => { await engine.executeRaw(sql, params ?? []); },
      reset: async () => {
        await engine.executeRaw('DELETE FROM timeline_entries');
        await engine.executeRaw('DELETE FROM facts');
        await engine.executeRaw('DELETE FROM page_body_manifest');
        await engine.executeRaw('DELETE FROM page_segment_texts');
        await engine.executeRaw('DELETE FROM pages');
      },
      close: () => engine.disconnect(),
    };
  });

  afterAll(async () => {
    await engine.disconnect();
  });

  registerL1Tests(() => h);
});

const pgUrl = process.env.DATABASE_URL;
(pgUrl ? describe : describe.skip)('GST-6559 L1 (Postgres 16): live body bytes, segmented storage, duplicates, and reorder control', () => {
  let pg: PostgresEngine;
  let h: EngineHarness;

  beforeAll(async () => {
    assertSafeE2eDatabaseUrl(pgUrl!);
    pg = new PostgresEngine();
    await pg.connect({ database_url: pgUrl! });
    await pg.initSchema();
    h = {
      name: 'Postgres 16',
      query: (sql, params) => pg.executeRaw<Record<string, unknown>>(sql, params ?? []),
      exec: async (sql, params) => { await pg.executeRaw(sql, params ?? []); },
      reset: async () => {
        await pg.executeRaw("DELETE FROM timeline_entries WHERE page_id IN (SELECT id FROM pages WHERE source_id = 'l1-src')");
        await pg.executeRaw("DELETE FROM facts WHERE source_id = 'l1-src'");
        await pg.executeRaw("DELETE FROM page_body_manifest WHERE source_id = 'l1-src'");
        await pg.executeRaw("DELETE FROM page_segment_texts WHERE source_id = 'l1-src'");
        await pg.executeRaw("DELETE FROM pages WHERE source_id = 'l1-src'");
      },
      close: async () => {
        await pg.executeRaw("DELETE FROM timeline_entries WHERE page_id IN (SELECT id FROM pages WHERE source_id = 'l1-src')");
        await pg.executeRaw("DELETE FROM facts WHERE source_id = 'l1-src'");
        await pg.executeRaw("DELETE FROM page_body_manifest WHERE source_id = 'l1-src'");
        await pg.executeRaw("DELETE FROM page_segment_texts WHERE source_id = 'l1-src'");
        await pg.executeRaw("DELETE FROM pages WHERE source_id = 'l1-src'");
        await pg.executeRaw("DELETE FROM sources WHERE id = 'l1-src'");
        await pg.disconnect();
      },
    };
  });

  afterAll(async () => {
    await h.close();
  });

  registerL1Tests(() => h);
});
