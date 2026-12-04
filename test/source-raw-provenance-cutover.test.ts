import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import type { Page } from '../src/core/types.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { withEnv } from './helpers/with-env.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { importFromFile, importFromContent } from '../src/core/import-file.ts';
import { sha256 } from '../src/core/persistence/digest.ts';
import { captureSourceRawBaseline, installSourceRawBaseline, classifySourceRawImport, rawImportInput,
  validateSourceRawImport, admitSourceRawProjection, recordSourceRawLineageAdoption } from '../src/core/persistence/source-raw-provenance.ts';
import * as gateway from '../src/core/ai/gateway.ts';
import { managedImportContent } from '../src/core/persistence/import-prepare.ts';

let engine: PGLiteEngine;
const root = mkdtempSync(join(tmpdir(), 'gbrain-raw-baseline-'));
const home = mkdtempSync(join(tmpdir(), 'gbrain-raw-baseline-home-'));
const origin = 'notes/legacy.md';
const slug = 'notes/legacy';
const original = '---\ntitle: Source title\ntype: note\n---\nOriginal source bytes.\n';
const changed = '---\ntitle: Source title\ntype: note\n---\nGenuinely changed source bytes.\n';

beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }, 30000);
afterAll(async () => { await disposePersistenceConsumer(engine); await engine.disconnect(); rmSync(root, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); });
beforeEach(async () => {
  await resetPgliteState(engine);
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  rmSync(root, { recursive: true, force: true });
  await engine.executeRaw('UPDATE sources SET local_path=$1 WHERE id=$2', [root, 'default']);
  mkdirSync(join(root, 'notes'), { recursive: true });
  writeFileSync(join(root, origin), original);
});

async function legacy(reason = 'protocol_activation', sourcePath: string | null = origin) {
  await engine.putPage(slug, { type: 'note', title: 'Old parser title', compiled_truth: 'Old parser canonical meaning.', source_path: sourcePath });
  await installFixtureChunks(engine, slug, [{ chunk_index: 0, chunk_text: 'Old parser canonical meaning.', chunk_source: 'compiled_truth' }]);
  await engine.executeRaw('UPDATE pages SET chunker_version=3,text_projection_revision=NULL WHERE slug=$1', [slug]);
  await engine.executeRaw(`INSERT INTO page_projection_jobs(source_incarnation,slug,revision,reason)
    SELECT s.incarnation,p.slug,p.knowledge_revision,$2 FROM pages p JOIN sources s ON s.id=p.source_id WHERE p.slug=$1
    ON CONFLICT(source_incarnation,slug) DO UPDATE SET revision=EXCLUDED.revision,reason=EXCLUDED.reason`, [slug, reason]);
  return (await engine.getPage(slug, { sourceId: 'default' }))!;
}
async function baseline(page: Page, mapped = true, upstream?: string, bodyProof = true, complete = false) {
  const document = await captureSourceRawBaseline({ capture_id: 'stopped-test-snapshot', captured_at: '2026-10-08T00:00:00.000Z', sources: [{
    source_id: 'default', root, snapshot_root: root, files_complete: complete,
    pages: [{ page_id: page.id, slug, origin: page.source_path ?? null, canonical_body: page.compiled_truth,
      canonical_timeline: page.timeline, canonical_content_hash: page.content_hash ?? null, ...(upstream ? { upstream_revision: upstream } : {}) }],
    files: [{ origin, page_id: mapped ? page.id : null, ...(bodyProof ? {} : { content_scheme: null }) }],
  }] });
  await installSourceRawBaseline(engine, document);
  return document;
}
async function state() {
  return { pages: await engine.executeRaw('SELECT id,slug,knowledge_revision,text_projection_revision,chunker_version,content_hash,title,compiled_truth FROM pages ORDER BY id'),
    chunks: await engine.executeRaw('SELECT id,page_id,chunk_index,chunk_text,embedding::text FROM content_chunks ORDER BY id'),
    jobs: await engine.executeRaw('SELECT source_incarnation,slug,revision,reason FROM page_projection_jobs ORDER BY slug') };
}
async function projection(pageSlug = slug) {
  const [page] = await engine.executeRaw<{ chunker_version: number; text_projection_revision: string; knowledge_revision: string }>(
    'SELECT chunker_version,text_projection_revision,knowledge_revision FROM pages WHERE source_id=$1 AND slug=$2', ['default', pageSlug]);
  return page;
}

test.each(['protocol_activation', 'credential_projection'])('same raw bytes with changed parser output retain %s and never directly seal/delete the job', async reason => {
  const page = await legacy(reason); await baseline(page);
  const before = await state();
  expect(await importFromFile(engine, join(root, origin), origin, { noEmbed: true })).toMatchObject({ status: 'skipped', chunks: 0, projection_hold: 'same_raw_bytes' });
  expect(await state()).toEqual(before);
});

test('real original-byte delta at the same source/incarnation/page/origin admits a full current projection', async () => {
  const page = await legacy(); await baseline(page);
  writeFileSync(join(root, origin), changed);
  expect(await importFromFile(engine, join(root, origin), origin, { noEmbed: true })).toMatchObject({ status: 'imported' });
  const now = (await engine.getPage(slug, { sourceId: 'default' }))!;
  expect(now.id).toBe(page.id);
  expect(now.compiled_truth).toContain('Genuinely changed source bytes.');
  const currentProjection = await projection();
  expect(currentProjection.chunker_version).toBe(4);
  expect(currentProjection.text_projection_revision).toBe(currentProjection.knowledge_revision);
  expect(await engine.executeRaw('SELECT reason FROM page_projection_jobs WHERE slug=$1', [slug])).toEqual([]);
  expect(await engine.countStaleChunks()).toBeGreaterThan(0);
});

test('unknown legacy provenance, mismatched origin and incarnation stay held even for changed input', async () => {
  const page = await legacy(); await baseline(page, false);
  const input = await rawImportInput(engine, 'default', page, origin, sha256(changed));
  expect(await classifySourceRawImport(engine, input)).toMatchObject({ status: 'held', reason: 'baseline_file_without_page' });
  expect(await classifySourceRawImport(engine, { ...input, incarnation: '00000000-0000-0000-0000-000000000000' })).toMatchObject({ status: 'held', reason: 'origin_mismatch' });
  expect(await classifySourceRawImport(engine, { ...input, origin: 'notes/moved.md' })).toMatchObject({ status: 'held', reason: 'origin_mismatch' });
  const before = await state();
  writeFileSync(join(root, origin), changed);
  expect(await importFromFile(engine, join(root, origin), origin, { noEmbed: true })).toMatchObject({ status: 'skipped', projection_hold: 'baseline_file_without_page' });
  expect(await state()).toEqual(before);
});

test('real FULL source checkpoints and retries cannot launder unchanged bytes or overwrite the baseline', async () => withEnv({ GBRAIN_HOME: home }, async () => {
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q'); git('add', '.'); git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Stopped original source');
  const head = git('rev-parse', 'HEAD');
  const page = await legacy('credential_projection');
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  await claimWorktree(engine, 'default', root);
  const document = await baseline(page);
  await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
  const before = await state();
  for (let retry = 0; retry < 2; retry++) {
    await installSourceRawBaseline(engine, document);
    const result = await performManagedSync(engine, { sourceId: 'default', full: true, noPull: true, noEmbed: true, noExtract: true, noSchemaPack: true });
    expect(result.status).not.toBe('partial');
    expect(await engine.executeRaw("SELECT last_commit FROM sources WHERE id='default'")).toEqual([{ last_commit: head }]);
  }
  const after = await state();
  const canonical = (rows: typeof before.pages) => rows.map(({ id, slug, knowledge_revision, content_hash, title, compiled_truth }) =>
    ({ id, slug, knowledge_revision, content_hash, title, compiled_truth }));
  expect(canonical(after.pages)).toEqual(canonical(before.pages));
  await expect(installSourceRawBaseline(engine, { ...document, capture_id: 'replacement' })).rejects.toThrow('immutable');
  expect(await state()).toEqual(after);
}), 60000);

test('only an origin absent from the complete stopped file/page census is a new real file', async () => {
  const page = await legacy(); await baseline(page, true, undefined, true, true);
  writeFileSync(join(root, 'notes/new.md'), changed);
  expect(await importFromFile(engine, join(root, 'notes/new.md'), 'notes/new.md', { noEmbed: true })).toMatchObject({ status: 'imported' });
  expect((await projection()).chunker_version).toBe(3);
  expect(await engine.executeRaw('SELECT reason FROM page_projection_jobs WHERE slug=$1', [slug])).toEqual([{ reason: 'protocol_activation' }]);
});

test('generated maintenance content is not raw source proof', async () => {
  const page = await legacy(); await baseline(page);
  const before = await state();
  expect(await importFromContent(engine, slug, changed, { noEmbed: true, sourcePath: origin })).toMatchObject({ status: 'skipped', projection_hold: 'unknown_legacy_origin' });
  expect(await state()).toEqual(before);
});

test('native database-only version changes alone never prove a source body delta or authorize a paid v4 seal', async () => {
  const page = await legacy('protocol_activation', null); await baseline(page, false, 'verified-provider-revision-1');
  const [source] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation FROM sources WHERE id='default'");
  const input = { sourceId: 'default', incarnation: source.incarnation, page, origin: null, rawSha256: null };
  expect(await classifySourceRawImport(engine, input)).toMatchObject({ status: 'held', reason: 'unknown_legacy_origin' });
  expect(await classifySourceRawImport(engine, { ...input, upstreamRevision: 'verified-provider-revision-1' })).toMatchObject({ status: 'held', reason: 'same_source_revision' });
  const changedInput = { ...input, upstreamRevision: 'verified-provider-revision-2' };
  const decision = await classifySourceRawImport(engine, changedInput);
  expect(decision).toMatchObject({ status: 'allowed', reason: 'upstream_delta' });
  const before = await state();
  await expect(engine.transaction(async tx => {
    await validateSourceRawImport(tx, changedInput, decision);
    await tx.putPage(slug, { type: 'note', title: 'Unproven rendered revision', compiled_truth: 'A different renderer is not upstream body proof.' });
    await admitSourceRawProjection(tx, changedInput, decision, slug);
  })).rejects.toThrow('independently proven original source body delta');
  expect(await state()).toEqual(before);
});

test('known freshness metadata changes do not authorize a paid historical canonical rebuild', async () => {
  await importFromFile(engine, join(root, origin), origin, { noEmbed: true });
  const page = (await engine.getPage(slug, { sourceId: 'default' }))!;
  await engine.executeRaw('UPDATE pages SET chunker_version=3,text_projection_revision=NULL WHERE id=$1', [page.id]);
  await engine.executeRaw(`INSERT INTO page_projection_jobs(source_incarnation,slug,revision,reason)
    SELECT s.incarnation,p.slug,p.knowledge_revision,'protocol_activation' FROM pages p JOIN sources s ON s.id=p.source_id WHERE p.id=$1
    ON CONFLICT(source_incarnation,slug) DO UPDATE SET reason=EXCLUDED.reason`, [page.id]);
  await baseline((await engine.getPage(slug, { sourceId: 'default' }))!);
  const before = await state();
  writeFileSync(join(root, origin), original.replace('type: note\n', 'type: note\ncaptured_at: 2026-10-08T12:00:00Z\n'));
  expect(await importFromFile(engine, join(root, origin), origin, { noEmbed: true })).toMatchObject({ status: 'skipped', projection_hold: 'same_canonical_content' });
  expect(await state()).toEqual(before);
});

test('unenrolled new sources retain ordinary file import and update behavior', async () => {
  expect(await importFromFile(engine, join(root, origin), origin, { noEmbed: true })).toMatchObject({ status: 'imported' });
  writeFileSync(join(root, origin), changed);
  expect(await importFromFile(engine, join(root, origin), origin, { noEmbed: true })).toMatchObject({ status: 'imported' });
  expect((await engine.getPage(slug, { sourceId: 'default' }))?.compiled_truth).toContain('Genuinely changed source bytes.');
});


test('truthful exact-old-body adoption keeps null origin and unchanged bytes held; only a future genuine delta is admitted', async () => {
  const seeded = await legacy('credential_projection', null);
  await engine.executeRaw('UPDATE pages SET compiled_truth=$1 WHERE id=$2', [original, seeded.id]);
  const page = (await engine.getPage(slug, { sourceId: 'default' }))!;
  const document = await baseline(page, false, undefined, true, true);
  const snapshot = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
  const proof = { sourceId: 'default', incarnation: snapshot.sourceIncarnation, pageId: page.id, slug, origin,
    rawSha256: sha256(original), canonicalSha256: document.sources[0].pages[0].canonical_sha256!,
    captureId: document.capture_id, proofKind: 'exact_canonical_bytes' as const, proofDigest: sha256('retained exact-byte fixture proof') };
  const before = await state();
  await engine.transaction(tx => recordSourceRawLineageAdoption(tx, proof));
  expect((await engine.getPage(slug, { sourceId: 'default' }))?.source_path).toBeNull();
  expect(await state()).toEqual(before);
  expect(await importFromFile(engine, join(root, origin), origin, { noEmbed: true })).toMatchObject({ status: 'skipped', projection_hold: 'same_raw_bytes' });
  expect(await state()).toEqual(before);
  await engine.transaction(tx => recordSourceRawLineageAdoption(tx, proof));
  await expect(engine.transaction(tx => recordSourceRawLineageAdoption(tx, { ...proof, proofDigest: sha256('different proof') }))).rejects.toThrow('immutable');
  writeFileSync(join(root, origin), changed);
  expect(await importFromFile(engine, join(root, origin), origin, { noEmbed: true })).toMatchObject({ status: 'imported' });
  expect((await engine.getPage(slug, { sourceId: 'default' }))?.source_path).toBe(origin);
  expect((await state()).jobs).toEqual([]);
  await installSourceRawBaseline(engine, document);
  await engine.transaction(tx => recordSourceRawLineageAdoption(tx, proof));
});

test('a fabricated exact-body lineage proof cannot adopt an unrecorded old file', async () => {
  const page = await legacy('protocol_activation', null);
  const document = await baseline(page, false, undefined, true, true);
  const snapshot = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
  await expect(engine.transaction(tx => recordSourceRawLineageAdoption(tx, {
    sourceId: 'default', incarnation: snapshot.sourceIncarnation, pageId: page.id, slug, origin,
    rawSha256: sha256(original), canonicalSha256: document.sources[0].pages[0].canonical_sha256!,
    captureId: document.capture_id, proofKind: 'exact_canonical_bytes', proofDigest: sha256('unproven matching claim'),
  }))).rejects.toThrow('not the exact old canonical body bytes');
  expect(await engine.executeRaw("SELECT fingerprint FROM op_checkpoints WHERE op='source-raw-lineage-adoption'")).toEqual([]);
});

test('body-identical nonvolatile frontmatter changes advance raw provenance without rewriting or releasing the historical job', async () => {
  await importFromFile(engine, join(root, origin), origin, { noEmbed: true });
  const page = (await engine.getPage(slug, { sourceId: 'default' }))!;
  await engine.executeRaw('UPDATE pages SET chunker_version=3,text_projection_revision=NULL WHERE id=$1', [page.id]);
  await engine.executeRaw(`INSERT INTO page_projection_jobs(source_incarnation,slug,revision,reason)
    SELECT s.incarnation,p.slug,p.knowledge_revision,'credential_projection' FROM pages p JOIN sources s ON s.id=p.source_id WHERE p.id=$1
    ON CONFLICT(source_incarnation,slug) DO UPDATE SET reason=EXCLUDED.reason`, [page.id]);
  await baseline((await engine.getPage(slug, { sourceId: 'default' }))!);
  const before = await state();
  writeFileSync(join(root, origin), original.replace('Source title', 'Changed frontmatter title'));
  expect(await importFromFile(engine, join(root, origin), origin, { noEmbed: true })).toMatchObject({ status: 'skipped', projection_hold: 'same_canonical_content' });
  expect(await state()).toEqual(before);
  expect(await importFromFile(engine, join(root, origin), origin, { noEmbed: true })).toMatchObject({ status: 'skipped', projection_hold: 'same_raw_bytes' });
  expect(await state()).toEqual(before);
});

test('frontmatter-only actual raw changes stay held despite different legacy parser canonical meaning', async () => {
  const page = await legacy('credential_projection'); await baseline(page);
  const before = await state();
  writeFileSync(join(root, origin), original.replace('Source title', 'Fresh exporter title'));
  expect(await importFromFile(engine, join(root, origin), origin, { noEmbed: true })).toMatchObject({ status: 'skipped', projection_hold: 'same_canonical_content' });
  expect(await state()).toEqual(before);
  expect(await importFromFile(engine, join(root, origin), origin, { noEmbed: true })).toMatchObject({ status: 'skipped', projection_hold: 'same_raw_bytes' });
  expect(await state()).toEqual(before);
  writeFileSync(join(root, origin), changed);
  expect(await importFromFile(engine, join(root, origin), origin, { noEmbed: true })).toMatchObject({ status: 'imported' });
});

test('whole-file byte deltas without an independently captured source body scheme remain held', async () => {
  const page = await legacy(); await baseline(page, true, undefined, false);
  const before = await state();
  writeFileSync(join(root, origin), changed);
  expect(await importFromFile(engine, join(root, origin), origin, { noEmbed: true })).toMatchObject({ status: 'skipped', projection_hold: 'missing_source_content_proof' });
  expect(await state()).toEqual(before);
  expect(await importFromFile(engine, join(root, origin), origin, { noEmbed: true })).toMatchObject({ status: 'skipped', projection_hold: 'missing_source_content_proof' });
  expect(await state()).toEqual(before);
});

test.each([false, undefined])('incomplete/absent filesystem census proof (%s) cannot admit restored unseen origins or launder a new-file projection', async complete => {
  const page = await legacy();
  const document = await captureSourceRawBaseline({ capture_id: 'partial-real-snapshot', captured_at: '2026-10-08T00:00:00Z', sources: [{
    source_id: 'default', root, snapshot_root: root, pages: [{ page_id: page.id, slug, origin,
      canonical_body: page.compiled_truth, canonical_timeline: page.timeline, canonical_content_hash: page.content_hash ?? null }],
    files: [{ origin, page_id: page.id }],
  }] });
  document.sources[0].files_complete = complete;
  await installSourceRawBaseline(engine, document);
  const before = await state();
  const restoredOrigin = 'notes/restored-old.md';
  writeFileSync(join(root, restoredOrigin), changed);
  for (let retry = 0; retry < 2; retry++) expect(await importFromFile(engine, join(root, restoredOrigin), restoredOrigin, { noEmbed: true }))
    .toMatchObject({ status: 'skipped', chunks: 0, projection_hold: 'incomplete_source_census' });
  expect(await engine.getPage('notes/restored-old', { sourceId: 'default' })).toBeNull();
  expect(await state()).toEqual(before);
  const input = await rawImportInput(engine, 'default', null, restoredOrigin, sha256(changed));
  await expect(engine.transaction(async tx => {
    await tx.putPage('notes/restored-old', { type: 'note', title: 'Restored input', compiled_truth: 'Changed body', source_path: restoredOrigin });
    await admitSourceRawProjection(tx, input, { status: 'allowed', reason: 'new_file', prior: null }, 'notes/restored-old');
  })).rejects.toThrow('explicitly complete');
  expect(await engine.getPage('notes/restored-old', { sourceId: 'default' })).toBeNull();
  expect(await state()).toEqual(before);
  writeFileSync(join(root, origin), changed);
  expect(await importFromFile(engine, join(root, origin), origin, { noEmbed: true })).toMatchObject({ status: 'imported' });
});

test('actual uncensused symlink subtree prevents completeness despite matching captured point counts and digest', async () => {
  const page = await legacy();
  writeFileSync(join(home, 'retained.md'), original);
  symlinkSync(home, join(root, 'uncensused'), 'dir');
  const document = await baseline(page, true, undefined, true, true);
  expect(document.sources[0].files_complete).toBe(false);
  rmSync(join(root, 'uncensused')); mkdirSync(join(root, 'uncensused'));
  writeFileSync(join(root, 'uncensused/retained.md'), original);
  const before = await state();
  expect(await importFromFile(engine, join(root, 'uncensused/retained.md'), 'uncensused/retained.md', { noEmbed: true }))
    .toMatchObject({ status: 'skipped', projection_hold: 'incomplete_source_census' });
  expect(await state()).toEqual(before);
});

test('unknown-origin adoption cannot claim source-wide unique identity from an incomplete file census', async () => {
  const seeded = await legacy('protocol_activation', null);
  await engine.executeRaw('UPDATE pages SET compiled_truth=$1 WHERE id=$2', [original, seeded.id]);
  const page = (await engine.getPage(slug, { sourceId: 'default' }))!;
  const document = await baseline(page, false);
  const snapshot = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
  const before = await state();
  await expect(engine.transaction(tx => recordSourceRawLineageAdoption(tx, {
    sourceId: 'default', incarnation: snapshot.sourceIncarnation, pageId: page.id, slug, origin,
    rawSha256: sha256(original), canonicalSha256: document.sources[0].pages[0].canonical_sha256!,
    captureId: document.capture_id, proofKind: 'exact_canonical_bytes', proofDigest: sha256('actual exact body, incomplete census'),
  }))).rejects.toThrow('explicitly complete');
  expect(await engine.executeRaw("SELECT op FROM op_checkpoints WHERE op='source-raw-lineage-adoption'")).toEqual([]);
  expect(await state()).toEqual(before);
});

test.each(['/old/absolute/legacy.md', 'old\\\\windows\\\\legacy.md'])('opaque old source pointer %s installs exactly and remains held without guessed file lineage', async pointer => {
  const page = await legacy('protocol_activation', pointer);
  await baseline(page, false);
  const before = await state();
  const [point] = await engine.executeRaw<{ record: { origin: string } }>("SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op='incremental-embedding-baseline-page'");
  expect(point.record.origin).toBe(pointer);
  expect(await engine.executeRaw("SELECT op FROM op_checkpoints WHERE op='incremental-embedding-baseline-origin'")).toEqual([]);
  expect(await importFromFile(engine, join(root, origin), origin, { noEmbed: true })).toMatchObject({ status: 'skipped', chunks: 0 });
  expect((await engine.getPage(slug, { sourceId: 'default' }))!.source_path).toBe(pointer);
  expect(await state()).toEqual(before);
});

test('current v4 currency cannot admit identical raw bytes with parser-only canonical differences', async () => {
  await engine.putPage(slug, { type: 'note', title: 'Old parser title', compiled_truth: 'Old parser canonical meaning.', source_path: origin });
  await installFixtureChunks(engine, slug, [{ chunk_index: 0, chunk_text: 'Old parser canonical meaning.', chunk_source: 'compiled_truth' }]);
  const page = (await engine.getPage(slug, { sourceId: 'default' }))!;
  const currentProjection = await projection();
  expect(currentProjection.chunker_version).toBe(4);
  expect(currentProjection.text_projection_revision).toBe(currentProjection.knowledge_revision);
  await baseline(page);
  const before = await state();
  const embed = spyOn(gateway, 'embed').mockImplementation(async () => { throw new Error('Embedding forbidden for unchanged source bytes.'); });
  const fetch = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async () => { throw new Error('Provider calls forbidden for unchanged source bytes.'); }, {
    preconnect: () => { throw new Error('Provider preconnect forbidden for unchanged source bytes.'); },
  }));
  try {
    for (let retry = 0; retry < 2; retry++) {
      expect(await importFromFile(engine, join(root, origin), origin, { noEmbed: false }))
        .toMatchObject({ status: 'skipped', chunks: 0, projection_hold: 'same_raw_bytes' });
      expect(await state()).toEqual(before);
    }
    expect(embed).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
  } finally { embed.mockRestore(); fetch.mockRestore(); }
});

test('current source v4 body-identical metadata changes advance only the source anchor, never chunks, seal, or model effects', async () => {
  const old = await legacy(); await baseline(old);
  writeFileSync(join(root, origin), changed);
  expect(await importFromFile(engine, join(root, origin), origin, { noEmbed: true })).toMatchObject({ status: 'imported' });
  const currentProjection = await projection();
  expect(currentProjection.chunker_version).toBe(4);
  expect(currentProjection.text_projection_revision).toBe(currentProjection.knowledge_revision);
  const before = await state();
  const metadataOnly = changed.replace('Source title', 'Fresh exporter title');
  writeFileSync(join(root, origin), metadataOnly);
  const embed = spyOn(gateway, 'embed').mockImplementation(async () => { throw new Error('Embedding forbidden for unchanged source body.'); });
  const fetch = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async () => { throw new Error('Provider calls forbidden for unchanged source body.'); }, {
    preconnect: () => { throw new Error('Provider preconnect forbidden for unchanged source body.'); },
  }));
  try {
    expect(await importFromFile(engine, join(root, origin), origin, { noEmbed: false }))
      .toMatchObject({ status: 'skipped', chunks: 0, projection_hold: 'same_canonical_content' });
    expect(await state()).toEqual(before);
    expect(await importFromFile(engine, join(root, origin), origin, { noEmbed: false }))
      .toMatchObject({ status: 'skipped', chunks: 0, projection_hold: 'same_raw_bytes' });
    expect(await state()).toEqual(before);
    expect(embed).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
  } finally { embed.mockRestore(); fetch.mockRestore(); }
  writeFileSync(join(root, origin), metadataOnly.replace('Genuinely changed source bytes.', 'Third genuinely changed source body.'));
  expect(await importFromFile(engine, join(root, origin), origin, { noEmbed: true })).toMatchObject({ status: 'imported' });
  expect((await engine.getPage(slug, { sourceId: 'default' }))!.id).toBe(old.id);
});

test('authenticated stopped file mapping targets its real old page slug, not a path-derived replacement', async () => {
  const oldSlug = 'stable-old-page';
  await engine.putPage(oldSlug, { type: 'note', title: 'Old producer title', compiled_truth: 'Old canonical body.', source_path: origin });
  await installFixtureChunks(engine, oldSlug, [{ chunk_index: 0, chunk_text: 'Old canonical body.', chunk_source: 'compiled_truth' }]);
  await engine.executeRaw('UPDATE pages SET chunker_version=3,text_projection_revision=NULL WHERE slug=$1', [oldSlug]);
  const old = (await engine.getPage(oldSlug, { sourceId: 'default' }))!;
  const document = await captureSourceRawBaseline({ capture_id: 'actual-known-origin-target', captured_at: '2026-10-08T00:00:00Z', sources: [{
    source_id: 'default', root, snapshot_root: root,
    pages: [{ page_id: old.id, slug: old.slug, origin: old.source_path!, canonical_body: old.compiled_truth,
      canonical_timeline: old.timeline, canonical_content_hash: old.content_hash ?? null }],
    files: [{ origin, page_id: old.id }],
  }] });
  await installSourceRawBaseline(engine, document);
  const before = await state();
  expect(await importFromFile(engine, join(root, origin), origin, { noEmbed: true }))
    .toMatchObject({ slug: oldSlug, status: 'skipped', projection_hold: 'same_raw_bytes' });
  expect(await state()).toEqual(before);
  writeFileSync(join(root, origin), changed.replace('type: note', 'type: note\nslug: different-new-slug'));
  expect(await importFromFile(engine, join(root, origin), origin, { noEmbed: true }))
    .toMatchObject({ slug: oldSlug, status: 'skipped', projection_hold: 'origin_mismatch' });
  expect(await state()).toEqual(before);
  writeFileSync(join(root, origin), changed);
  expect(await importFromFile(engine, join(root, origin), origin, { noEmbed: true }))
    .toMatchObject({ slug: oldSlug, status: 'imported' });
  const updated = (await engine.getPage(oldSlug, { sourceId: 'default' }))!;
  expect(updated.id).toBe(old.id);
  const currentProjection = await projection(oldSlug);
  expect(currentProjection.chunker_version).toBe(4);
  expect(currentProjection.text_projection_revision).toBe(currentProjection.knowledge_revision);
  expect(await engine.getPage(slug, { sourceId: 'default' })).toBeNull();
  expect(await engine.getPage('different-new-slug', { sourceId: 'default' })).toBeNull();
});

test('managed bound-origin parsing distinguishes authentic explicit identity from an inferred filename', () => {
  expect(managedImportContent(origin, Buffer.from(changed), undefined, 'stable-old-page').slug).toBe('stable-old-page');
  expect(() => managedImportContent(origin, Buffer.from(changed.replace('type: note', 'type: note\nslug: different-new-slug')), undefined, 'stable-old-page'))
    .toThrow('different-new-slug');
  expect(managedImportContent(origin, Buffer.from(changed.replace('type: note', 'type: note\nslug: stable-old-page')), undefined, 'stable-old-page').slug)
    .toBe('stable-old-page');
});
