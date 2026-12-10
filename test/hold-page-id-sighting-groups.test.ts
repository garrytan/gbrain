/**
 * Migration v333: identical holds merge even when the earliest hold of the page differs.
 *
 * Protects: twins are grouped by their full content, so two identical holds combine under the earlier of them while a
 * differing earlier hold keeps its own sighting. Fails when the keeper is chosen per page and fingerprint before the
 * equality test (the later identical holds then each survive with one sighting).
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runMigrations } from '../src/core/migrate.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);
afterAll(async () => { await engine.disconnect(); });

test('identical holds merge under the earlier of them when the earliest hold differs', async () => {
  const sourceId = `s${randomUUID().replace(/-/g, '').slice(0, 14)}`;
  await engine.executeRaw("INSERT INTO sources(id,name,config) VALUES($1,$1,'{}')", [sourceId]);
  await engine.putPage('notes/current', { type: 'note', title: 'current', compiled_truth: '# current', timeline: '' }, { sourceId });
  await engine.executeRaw('ALTER TABLE write_gate_holds DROP COLUMN IF EXISTS page_id');
  await engine.executeRaw('ALTER TABLE write_gate_holds DROP COLUMN IF EXISTS page_candidates');
  await engine.executeRaw('DROP INDEX IF EXISTS write_gate_holds_dedupe_idx');
  await engine.executeRaw('CREATE UNIQUE INDEX write_gate_holds_dedupe_idx ON write_gate_holds (source_id, slug, fingerprint, detector_version)');
  await engine.setConfig('version', '332');
  for (const [slug, status] of [['notes/a', 'released'], ['notes/b', 'held'], ['notes/c', 'held']] as const) {
    await engine.executeRaw('INSERT INTO slug_aliases(source_id, alias_slug, canonical_slug) VALUES ($1,$2,$3)', [sourceId, slug, 'notes/current']);
    await engine.executeRaw(
      `INSERT INTO write_gate_holds (kind, source_id, slug, fingerprint, detector_version, tier, payload, status)
       VALUES ('fact', $1, $2, 'fp', 2, 'external_untrusted', '{"fact":"x"}'::jsonb, $3)`, [sourceId, slug, status]);
  }
  await runMigrations(engine);
  const rows = await engine.executeRaw<{ slug: string; status: string; seen_count: number }>(
    'SELECT slug, status, seen_count FROM write_gate_holds WHERE source_id=$1 ORDER BY id', [sourceId]);
  expect(rows.map(r => ({ slug: r.slug, status: r.status, seen_count: Number(r.seen_count) }))).toEqual([
    { slug: 'notes/a', status: 'released', seen_count: 1 },
    { slug: 'notes/b', status: 'held', seen_count: 2 },
  ]);
});
