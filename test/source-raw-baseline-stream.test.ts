import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { stableJson, sha256 } from '../src/core/persistence/digest.ts';
import { captureSourceRawBaseline, installSourceRawBaselineStream, type SourceRawBaseline, type SourceRawBaselineStreamHeader, type SourceRawBaselineStreamRows } from '../src/core/persistence/source-raw-provenance.ts';
import { importFromFile } from '../src/core/import-file.ts';
import { purgeStaleCheckpoints } from '../src/core/op-checkpoint.ts';

let engine: PGLiteEngine;
const root = mkdtempSync(join(tmpdir(), 'gbrain-stopped-stream-'));
const raw = '---\ntitle: Actual old source\n---\nExact original source body.\n';
beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }, 30000);
afterAll(async () => { await engine.disconnect(); rmSync(root, { recursive: true, force: true }); });
beforeEach(async () => {
  await resetPgliteState(engine);
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  await engine.setConfig('embed.current_projections_only', 'false');
  await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]);
  rmSync(root, { recursive: true, force: true }); mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'legacy.md'), raw);
});
async function frozen() {
  await engine.putPage('legacy', { type: 'note', title: 'Old parser', compiled_truth: 'Prior canonical projection.', source_path: 'legacy.md' });
  await engine.executeRaw("UPDATE pages SET chunker_version=3,text_projection_revision=NULL WHERE slug='legacy'");
  const page = (await engine.getPage('legacy', { sourceId: 'default' }))!;
  return captureSourceRawBaseline({ capture_id: 'actual-stopped-fixture', captured_at: '2026-10-08T00:00:00Z', sources: [{
    source_id: 'default', root, snapshot_root: root, pages: [{ page_id: page.id, slug: page.slug, origin: page.source_path!,
      canonical_body: page.compiled_truth, canonical_timeline: page.timeline, canonical_content_hash: page.content_hash ?? null,
      canonical_frontmatter: page.frontmatter, native_origin: page.source_uri ?? null, native_resource: null }],
    files: [{ origin: 'legacy.md', page_id: page.id }],
  }] });
}
function stream(document: SourceRawBaseline): { header: SourceRawBaselineStreamHeader; rows: SourceRawBaselineStreamRows } {
  const header: SourceRawBaselineStreamHeader = { version: 2, capture_id: document.capture_id, captured_at: document.captured_at,
    sources: document.sources.map(source => ({ source_id: source.source_id, root: source.root, pages: source.pages.length, files: source.files.length,
      ...(source.files_complete !== undefined ? { files_complete: source.files_complete } : {}),
      source_digest: sha256('pages\n' + source.pages.map(page => stableJson(page) + '\n').join('') + 'files\n' + source.files.map(file => stableJson(file) + '\n').join('')) })) };
  const rows: SourceRawBaselineStreamRows = {
    async *pages(id) { yield* document.sources.find(source => source.source_id === id)!.pages; },
    async *files(id) { yield* document.sources.find(source => source.source_id === id)!.files; },
  };
  return { header, rows };
}

test('streamed incomplete/digest-mismatched stopped captures roll back every point and cannot publish a partial complete baseline', async () => {
  const document = await frozen(); const { header, rows } = stream(document);
  await expect(installSourceRawBaselineStream(engine, header, { ...rows, async *files() {} })).rejects.toThrow('Incomplete or mismatched');
  expect(await engine.executeRaw("SELECT op FROM op_checkpoints WHERE op LIKE 'incremental-embedding-baseline%'")).toEqual([]);
  await expect(installSourceRawBaselineStream(engine, { ...header, sources: header.sources.map(source => ({ ...source, source_digest: '0'.repeat(64) })) }, rows)).rejects.toThrow('Incomplete or mismatched');
  expect(await engine.executeRaw("SELECT op FROM op_checkpoints WHERE op LIKE 'incremental-embedding-baseline%'")).toEqual([]);
  await installSourceRawBaselineStream(engine, header, rows);
  await installSourceRawBaselineStream(engine, header, rows);
  const [point] = await engine.executeRaw<{ record: Record<string, unknown> }>("SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op='incremental-embedding-baseline-page'");
  expect(point.record.canonical_body).toBeUndefined();
  expect(point.record.canonical_sha256).toBe(document.sources[0].pages[0].canonical_sha256);
  expect(point.record.native_resource).toBeNull();
  await engine.setConfig('embed.current_projections_only', 'true');
  expect(await importFromFile(engine, join(root, 'legacy.md'), 'legacy.md', { noEmbed: true })).toMatchObject({ status: 'skipped', projection_hold: 'same_raw_bytes' });
});

test('stream installation rejects a changed old canonical or native origin instead of silently rebasing proof', async () => {
  const document = await frozen(); const { header, rows } = stream(document);
  await engine.executeRaw("UPDATE pages SET source_uri='provider://different-origin' WHERE slug='legacy'");
  await expect(installSourceRawBaselineStream(engine, header, rows)).rejects.toThrow('native origin differ');
  expect(await engine.executeRaw("SELECT op FROM op_checkpoints WHERE op LIKE 'incremental-embedding-baseline%'")).toEqual([]);
});

test('operation TTL never deletes durable cold/source/native/lineage proof while ordinary resumable checkpoints still expire', async () => {
  const document = await frozen(); const { header, rows } = stream(document);
  await installSourceRawBaselineStream(engine, header, rows);
  const permanent = ['source-raw-lineage-adoption','source-raw-lineage-origin','source-raw-content-observation','held-source-raw-postimage','incremental-source-revision',
    'native-raw-baseline','native-raw-baseline-known','native-raw-baseline-resource','native-raw-baseline-page','native-raw-baseline-held',
    'filesystem-lineage-binding','filesystem-lineage-binding-file','filesystem-lineage-binding-page','filesystem-lineage-binding-raw-hash','filesystem-lineage-binding-body-hash','filesystem-lineage-binding-result'];
  for (const op of permanent) await engine.executeRaw("INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES($1,'ttl-fixture','[]'::jsonb)", [op]);
  await engine.executeRaw("INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES('embed','ordinary-resume','[]'::jsonb)");
  await engine.executeRaw("UPDATE op_checkpoints SET updated_at=now()-interval '30 days'");
  expect(await purgeStaleCheckpoints(engine)).toBe(1);
  expect(await engine.executeRaw("SELECT op FROM op_checkpoints WHERE op='embed'")).toEqual([]);
  const retained = await engine.executeRaw<{ op: string }>('SELECT op FROM op_checkpoints ORDER BY op');
  for (const op of [...permanent, 'incremental-embedding-baseline','incremental-embedding-baseline-page','incremental-embedding-baseline-file','incremental-embedding-baseline-origin']) expect(retained.some(row => row.op === op)).toBe(true);
});

test.each([false, undefined])('valid streamed row counts/digest with files_complete=%s cannot prove a restored unseen file is new', async complete => {
  const document = await frozen(); const { header, rows } = stream(document);
  for (const source of header.sources) source.files_complete = complete;
  await installSourceRawBaselineStream(engine, header, rows);
  await engine.setConfig('embed.current_projections_only', 'true');
  writeFileSync(join(root, 'restored.md'), raw);
  expect(await importFromFile(engine, join(root, 'restored.md'), 'restored.md', { noEmbed: true }))
    .toMatchObject({ status: 'skipped', chunks: 0, projection_hold: 'incomplete_source_census' });
  expect(await engine.getPage('restored', { sourceId: 'default' })).toBeNull();
  await expect(installSourceRawBaselineStream(engine, { ...header, sources: header.sources.map(source => ({ ...source, files_complete: true })) }, rows)).rejects.toThrow('immutable');
});

test('missing real stopped root remains explicitly incomplete and cannot authorize restored unknown origins', async () => {
  const prior = await frozen();
  rmSync(root, { recursive: true, force: true });
  const document = await captureSourceRawBaseline({ capture_id: 'missing-stopped-root', captured_at: '2026-10-08T00:00:00Z',
    sources: [{ source_id: 'default', root, snapshot_root: root, files_complete: true,
      pages: prior.sources[0].pages.map(page => ({ ...page, raw_sha256: undefined })), files: [] }] });
  expect(document.sources[0].files_complete).toBe(false);
  const { header, rows } = stream(document);
  await installSourceRawBaselineStream(engine, header, rows);
  mkdirSync(root); writeFileSync(join(root, 'restored-old.md'), raw);
  await engine.setConfig('embed.current_projections_only', 'true');
  expect(await importFromFile(engine, join(root, 'restored-old.md'), 'restored-old.md', { noEmbed: true }))
    .toMatchObject({ status: 'skipped', projection_hold: 'incomplete_source_census' });
  expect(await engine.getPage('restored-old', { sourceId: 'default' })).toBeNull();
});

test.each(['/original/absolute/legacy.md', 'old\\\\opaque\\\\legacy.md'])('streamed old opaque pointer %s is preserved exactly, not normalized or rejected globally', async pointer => {
  const document = await frozen();
  await engine.executeRaw("UPDATE pages SET source_path=$1 WHERE slug='legacy'", [pointer]);
  document.sources[0].pages[0].origin = pointer;
  delete document.sources[0].pages[0].raw_sha256;
  document.sources[0].files[0].page_id = null;
  const { header, rows } = stream(document);
  await installSourceRawBaselineStream(engine, header, rows);
  const [point] = await engine.executeRaw<{ record: { origin: string } }>("SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op='incremental-embedding-baseline-page'");
  expect(point.record.origin).toBe(pointer);
  expect(await engine.executeRaw("SELECT op FROM op_checkpoints WHERE op='incremental-embedding-baseline-origin'")).toEqual([]);
  await engine.setConfig('embed.current_projections_only', 'true');
  const [before] = await engine.executeRaw("SELECT compiled_truth,knowledge_revision,chunker_version,text_projection_revision FROM pages WHERE slug='legacy'");
  expect(await importFromFile(engine, join(root, 'legacy.md'), 'legacy.md', { noEmbed: true })).toMatchObject({ status: 'skipped', chunks: 0 });
  expect((await engine.getPage('legacy', { sourceId: 'default' }))!.source_path).toBe(pointer);
  const [after] = await engine.executeRaw("SELECT compiled_truth,knowledge_revision,chunker_version,text_projection_revision FROM pages WHERE slug='legacy'");
  expect(after).toEqual(before);
});
