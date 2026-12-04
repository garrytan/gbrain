import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { captureSourceRawBaseline, classifySourceRawImport, installSourceRawBaseline, sourceRawCanonicalDigest } from '../src/core/persistence/source-raw-provenance.ts';
import { bindFilesystemLineage, FILESYSTEM_LINEAGE_OP, filesystemLineageSummary, type FilesystemLineageProgress } from '../src/core/persistence/filesystem-lineage-binding.ts';
import { hashPrivateCaptureFile, lineageHash, privateCaptureRows, type CapturedLineagePage } from '../src/core/persistence/filesystem-lineage-capture.ts';
import { makeFilesystemLineageBindHandler } from '../src/core/minions/handlers/filesystem-lineage-bind.ts';
import type { MinionJobContext } from '../src/core/minions/types.ts';
import { APPLICATION_AUTHORITY } from '../src/core/minions/submission-authority.ts';
import { runSourcesLineageBind } from '../src/commands/sources-lineage-bind.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromFile } from '../src/core/import-file.ts';
import { sourceRawContentProof, type SourceRawContentScheme } from '../src/core/persistence/source-raw-content.ts';
import { MARKDOWN_CHUNKER_VERSION } from '../src/core/chunkers/recursive.ts';
import * as gateway from '../src/core/ai/gateway.ts';
import { addSource, removeSource } from '../src/core/sources-ops.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
const sandbox = mkdtempSync(join(tmpdir(), 'gbrain-fs-lineage-'));
const liveRoot = join(sandbox, 'live'), captureRoot = join(sandbox, 'capture');
const captureId = 'stopped-filesystem-test';
interface SeedPage { slug: string; body: string; origin?: string | null }
interface SeedFile { origin: string; raw: string; contentScheme?: SourceRawContentScheme | null }
interface LineageFixture { sourceId: string; incarnation: string; captureRoot: string; manifestSha256: string; pages: CapturedLineagePage[] }
/** Deliberately invented wrapper: no historical producer artifact proves this schema. All variants must be refused. */
interface UnsupportedProducerWrapper { version: number; producer: string; record_id: string; source_id: string; page_id: number; slug: string; origin: string; raw_sha256: string; canonical_sha256: string }
function privateWrite(path: string, bytes: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, bytes, { mode: 0o600 }); chmodSync(path, 0o600);
}
let schemaVersion: string;
beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); schemaVersion = (await engine.getConfig('version'))!; }, 30000);
afterAll(async () => { await engine.disconnect(); rmSync(sandbox, { recursive: true, force: true }); });
beforeEach(async () => {
  await resetPgliteState(engine);
  await engine.setConfig('version', schemaVersion);
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  rmSync(liveRoot, { recursive: true, force: true }); rmSync(captureRoot, { recursive: true, force: true });
  mkdirSync(liveRoot, { mode: 0o700 }); mkdirSync(captureRoot, { mode: 0o700 });
  await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [liveRoot]);
});
async function fixture(pages: readonly SeedPage[], files: readonly SeedFile[], options: {
  sourceId?: string;
  editPages?: (pages: CapturedLineagePage[]) => void;
  records?: (pages: CapturedLineagePage[]) => UnsupportedProducerWrapper[];
  editFiles?: (files: Array<{ origin: string; captured_path: string; raw_sha256: string }>) => void;
  known?: boolean;
  complete?: boolean | 'missing';
  uncensusedFile?: SeedFile;
} = {}): Promise<LineageFixture> {
  const sourceId = options.sourceId ?? 'default';
  if (sourceId !== 'default') {
    await engine.executeRaw("UPDATE sources SET local_path=NULL WHERE id='default'");
    await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [sourceId, liveRoot]);
  }
  const capturedPages: CapturedLineagePage[] = [];
  for (const seed of pages) {
    await engine.putPage(seed.slug, { type: 'note', title: 'Original legacy title', compiled_truth: seed.body, timeline: '', source_path: seed.origin ?? null }, { sourceId });
    await installFixtureChunks(engine, seed.slug, [{ chunk_index: 0, chunk_text: seed.body || 'legacy empty body', chunk_source: 'compiled_truth' }], { sourceId });
    await engine.executeRaw('UPDATE pages SET chunker_version=3,text_projection_revision=NULL WHERE source_id=$1 AND slug=$2', [sourceId, seed.slug]);
    const page = (await engine.getPage(seed.slug, { sourceId }))!;
    capturedPages.push({ source_id: sourceId, page_id: page.id, slug: page.slug, source_path: page.source_path ?? null, compiled_truth: page.compiled_truth, timeline: page.timeline, content_hash: page.content_hash ?? null });
    await engine.executeRaw(`INSERT INTO page_projection_jobs(source_incarnation,slug,revision,reason)
      SELECT s.incarnation,p.slug,p.knowledge_revision,'protocol_activation' FROM pages p JOIN sources s ON s.id=p.source_id WHERE p.id=$1`, [page.id]);
  }
  const capturedFiles = files.map(file => {
    privateWrite(join(captureRoot, 'frozen', file.origin), file.raw);
    privateWrite(join(liveRoot, file.origin), file.raw);
    return { origin: file.origin, captured_path: `frozen/${file.origin}`, raw_sha256: lineageHash(file.raw) };
  });
  if (options.uncensusedFile) privateWrite(join(captureRoot, 'frozen', options.uncensusedFile.origin), options.uncensusedFile.raw);
  const baseline = await captureSourceRawBaseline({ capture_id: captureId, captured_at: '2026-10-08T00:00:00Z', sources: [{
    source_id: sourceId, root: liveRoot, snapshot_root: join(captureRoot, 'frozen'), files_complete: options.complete === 'missing' ? undefined : options.complete ?? true,
    pages: capturedPages.map(page => ({ page_id: page.page_id, slug: page.slug, origin: page.source_path,
      canonical_sha256: sourceRawCanonicalDigest(page.compiled_truth, page.timeline), canonical_body: page.compiled_truth,
      canonical_timeline: page.timeline, canonical_content_hash: page.content_hash })),
    files: files.map(file => ({ origin: file.origin, page_id: options.known ? capturedPages.find(page => page.source_path === file.origin)?.page_id ?? null : null, content_scheme: file.contentScheme })),
  }, ...(sourceId === 'default' ? [] : [{ source_id: 'default', root: null, snapshot_root: null, pages: [], files: [] }])] });
  await installSourceRawBaseline(engine, baseline);
  options.editPages?.(capturedPages); options.editFiles?.(capturedFiles);
  const pagesBytes = capturedPages.map(page => JSON.stringify(page)).join('\n') + '\n';
  const coldFiles = new Map(baseline.sources[0].files.map(file => [file.origin, file]));
  const filesBytes = capturedFiles.map(file => {
    const cold = coldFiles.get(file.origin)!;
    return JSON.stringify({ ...file, ...(cold.content_scheme && cold.content_sha256 ? { content_scheme: cold.content_scheme, content_sha256: cold.content_sha256 } : {}) });
  }).join('\n') + '\n';
  privateWrite(join(captureRoot, 'pages.ndjson'), pagesBytes); privateWrite(join(captureRoot, 'files.ndjson'), filesBytes);
  const records = options.records?.(capturedPages);
  const recordsBytes = records?.map(record => JSON.stringify(record)).join('\n') + '\n';
  if (records) privateWrite(join(captureRoot, 'producer-records.ndjson'), recordsBytes);
  const manifest = JSON.stringify({ version: 1, capture_id: captureId, captured_at: '2026-10-08T00:00:00Z', source_id: sourceId, source_root: liveRoot,
    files: { path: 'files.ndjson', sha256: lineageHash(filesBytes) }, pages: { path: 'pages.ndjson', sha256: lineageHash(pagesBytes) },
    ...(records ? { producer_records: { path: 'producer-records.ndjson', sha256: lineageHash(recordsBytes) }, producer_record_format: 'gbrain-old-producer-file-page-v1' } : {}) });
  privateWrite(join(captureRoot, 'manifest.json'), manifest);
  const [source] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id=$1', [sourceId]);
  return { sourceId, incarnation: source.incarnation, captureRoot, manifestSha256: lineageHash(manifest), pages: capturedPages };
}
async function finish(input: LineageFixture, maxRows = 100): Promise<FilesystemLineageProgress> {
  for (let slice = 0; slice < 100; slice++) {
    const result = await bindFilesystemLineage(engine, { ...input, maxRows });
    if (result.phase === 'complete' || result.blocked) return result;
  }
  throw new Error('Lineage test failed to terminate.');
}
async function canonicalState() {
  return { pages: await engine.executeRaw<{ id: number; slug: string; source_path: string | null; compiled_truth: string; timeline: string; knowledge_revision: string; text_projection_revision: string | null; chunker_version: number; content_hash: string }>('SELECT id,slug,source_path,compiled_truth,timeline,knowledge_revision,text_projection_revision,chunker_version,content_hash FROM pages ORDER BY id'),
    chunks: await engine.executeRaw('SELECT id,page_id,chunk_index,chunk_text,embedding::text FROM content_chunks ORDER BY id'),
    jobs: await engine.executeRaw('SELECT source_incarnation,slug,revision,reason FROM page_projection_jobs ORDER BY slug') };
}

test('unique actual stopped file bytes bind NULL-origin old page without changing any projection, model, embedding or old provenance', async () => {
  const input = await fixture([{ slug: 'notes/old', body: 'Exact original canonical bytes.' }], [{ origin: 'arbitrary/export.data', raw: 'Exact original canonical bytes.', contentScheme: 'opaque-file-body-v1' }]);
  const before = await canonicalState();
  const embed = spyOn(gateway, 'embed').mockImplementation(async () => { throw new Error('Embedding forbidden during lineage binding.'); });
  const forbiddenFetch: typeof globalThis.fetch = Object.assign(async () => { throw new Error('Provider calls forbidden during lineage binding.'); }, {
    preconnect: () => { throw new Error('Provider preconnect forbidden during lineage binding.'); },
  });
  const fetch = spyOn(globalThis, 'fetch').mockImplementation(forbiddenFetch);
  try {
    expect(await finish(input)).toMatchObject({ phase: 'complete', bound: 1, held: 0 });
    expect(embed).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
  } finally { embed.mockRestore(); fetch.mockRestore(); }
  expect(await canonicalState()).toEqual(before);
  expect(await engine.executeRaw("SELECT fingerprint FROM op_checkpoints WHERE op='sync-import-provenance'")).toEqual([]);
  const [adoption] = await engine.executeRaw<{ record: { origin: string; proofKind: string } }>("SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op='source-raw-lineage-adoption'");
  expect(adoption.record).toMatchObject({ origin: 'arbitrary/export.data', proofKind: 'exact_canonical_bytes' });
  const page = (await engine.getPage('notes/old', { sourceId: 'default' }))!;
  expect(page.source_path).toBeNull();
  const proof = { sourceId: 'default', incarnation: input.incarnation, page, origin: 'arbitrary/export.data', rawSha256: lineageHash('Exact original canonical bytes.') };
  expect(await classifySourceRawImport(engine, proof)).toMatchObject({ status: 'held', reason: 'same_raw_bytes' });
  expect(await classifySourceRawImport(engine, { ...proof, rawSha256: lineageHash('Genuinely changed raw bytes'), contentProof: sourceRawContentProof('Genuinely changed raw bytes', 'opaque-file-body-v1') })).toMatchObject({ status: 'allowed', reason: 'raw_delta' });
  expect(await classifySourceRawImport(engine, { ...proof, origin: 'old.md' })).toMatchObject({ status: 'held' });
});

test.each([
  { name: 'duplicate files', pages: [{ slug: 'one', body: 'duplicate' }], files: [{ origin: 'one.md', raw: 'duplicate' }, { origin: 'two.md', raw: 'duplicate' }], held: 1 },
  { name: 'duplicate canonical bodies', pages: [{ slug: 'one', body: 'duplicate' }, { slug: 'two', body: 'duplicate' }], files: [{ origin: 'one.md', raw: 'duplicate' }], held: 2 },
])('$name are held instead of selecting a first match', async row => {
  const input = await fixture(row.pages, row.files);
  expect(await finish(input)).toMatchObject({ bound: 0, held: row.held, ambiguous: row.held, unverifiable: 0 });
});

test('empty bytes, fake slug/basename and modern formatter-equivalent JSON are not proof', async () => {
  const input = await fixture([{ slug: 'empty', body: '' }, { slug: 'notes/fake-basename', body: 'Old canonical body' }], [
    { origin: 'empty.md', raw: '' }, { origin: 'fake-basename.md', raw: '{"body":"Old canonical body"}' },
  ]);
  expect(await finish(input)).toMatchObject({ bound: 0, held: 2, unverifiable: 2 });
});

test.each(['foreign-source', 'old-path-mismatch', 'raw-hash-mismatch', 'canonical-hash-mismatch'])('%s remains held', async fault => {
  const input = await fixture([{ slug: 'notes/one', body: 'body', origin: fault === 'old-path-mismatch' ? 'recorded/one.md' : null }], [{ origin: 'one.md', raw: 'body' }], {
    editPages: pages => { if (fault === 'foreign-source') pages[0].source_id = 'another-source'; if (fault === 'canonical-hash-mismatch') pages[0].compiled_truth = 'other'; },
    editFiles: files => { if (fault === 'raw-hash-mismatch') files[0].raw_sha256 = lineageHash('not the captured bytes'); },
  });
  expect(await finish(input)).toMatchObject({ bound: 0, held: 1, unverifiable: 1 });
});

test('matching hashes in an invented producer wrapper are rejected, not passed off as an original old record', async () => {
  const raw = '{"original":"legacy body"}', body = 'legacy body';
  const input = await fixture([{ slug: 'notes/one', body }], [{ origin: 'nested/original.json', raw }], {
    records: pages => [{ version: 1, producer: 'retained-old-producer-v1', record_id: 'original-record-42', source_id: 'default', page_id: pages[0].page_id, slug: pages[0].slug,
      origin: 'nested/original.json', raw_sha256: lineageHash(raw), canonical_sha256: lineageHash(body) }],
  });
  await expect(finish(input)).rejects.toThrow('producer_record_unsupported');
  expect(await engine.executeRaw("SELECT fingerprint FROM op_checkpoints WHERE op='source-raw-lineage-adoption'")).toEqual([]);
  const page = (await engine.getPage('notes/one', { sourceId: 'default' }))!;
  expect(await classifySourceRawImport(engine, { sourceId: 'default', incarnation: input.incarnation, page, origin: 'nested/original.json', rawSha256: lineageHash(raw) })).toMatchObject({ status: 'held' });
});

test.each(['foreign-source', 'wrong-page', 'wrong-raw', 'wrong-canonical', 'duplicate-record'])('producer %s cannot assert lineage', async fault => {
  const raw = '{"original":"legacy body"}', body = 'legacy body';
  const input = await fixture([{ slug: 'one', body }], [{ origin: 'one.json', raw }], {
    records: pages => {
      const record: UnsupportedProducerWrapper = { version: 1, producer: 'old-producer', record_id: 'old-42', source_id: fault === 'foreign-source' ? 'other-source' : 'default',
        page_id: fault === 'wrong-page' ? pages[0].page_id + 99999 : pages[0].page_id, slug: pages[0].slug, origin: 'one.json', raw_sha256: lineageHash(fault === 'wrong-raw' ? 'other raw' : raw), canonical_sha256: lineageHash(fault === 'wrong-canonical' ? 'other body' : body) };
      return fault === 'duplicate-record' ? [record, { ...record, record_id: 'conflicting-old-43' }] : [record];
    },
  });
  await expect(finish(input)).rejects.toThrow('producer_record_unsupported');
});

test('partial index and page binding resume exactly once and same raw cannot promote changed parser output', async () => {
  const input = await fixture([{ slug: 'one', body: 'first' }, { slug: 'two', body: 'second' }, { slug: 'three', body: 'third' }], [
    { origin: 'one.md', raw: 'first' }, { origin: 'two.md', raw: 'second' }, { origin: 'three.md', raw: 'third' },
  ]);
  const first = await bindFilesystemLineage(engine, { ...input, maxRows: 1 });
  expect(first).toMatchObject({ phase: 'files', indexed_files: 1, scanned: 0 });
  let partial: FilesystemLineageProgress = first;
  while (!partial.scanned) partial = await bindFilesystemLineage(engine, { ...input, maxRows: 1 });
  expect(partial).toMatchObject({ phase: 'binding', bound: 1, scanned: 1 });
  const final = await finish(input, 1);
  expect(final).toMatchObject({ phase: 'complete', bound: 3, held: 0, scanned: 3, indexed_files: 3, indexed_pages: 3 });
  expect(await bindFilesystemLineage(engine, { ...input, maxRows: 1 })).toEqual(final);
  expect(await engine.executeRaw("SELECT fingerprint FROM op_checkpoints WHERE op='source-raw-lineage-adoption'")).toHaveLength(3);
  expect((await canonicalState()).pages.every(page => page.chunker_version === 3)).toBe(true);
  const before = await canonicalState();
  expect(await importFromFile(engine, join(liveRoot, 'one.md'), 'one.md', { noEmbed: true })).toMatchObject({ status: 'skipped', projection_hold: 'same_raw_bytes' });
  expect(await canonicalState()).toEqual(before);
});

test('source reincarnation and frozen capture mutations stop resumed binding, never fall back to live bytes', async () => withEnv({ GBRAIN_HOME: join(sandbox, 'lifecycle-home'), DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
  const input = await fixture([{ slug: 'one', body: 'body' }], [{ origin: 'one.md', raw: 'body' }], { sourceId: 'reincarnating-source' });
  await bindFilesystemLineage(engine, { ...input, maxRows: 1 });
  await registerLocalWriter(engine, 'cli');
  await claimWorktree(engine, input.sourceId, liveRoot);
  await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
  await removeSource(engine, { id: input.sourceId, confirmDestructive: true, requestId: randomUUID(), expectedIncarnation: input.incarnation });
  await addSource(engine, { id: input.sourceId, localPath: liveRoot, force: true, requestId: randomUUID() });
  const [replacement] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id=$1', [input.sourceId]);
  expect(replacement.incarnation).not.toBe(input.incarnation);
  expect(await bindFilesystemLineage(engine, input)).toMatchObject({ blocked: 'source_incarnation_changed', bound: 0 });
}));

test('a mutated frozen file is held even when the mutable live file still matches old body', async () => {
  const input = await fixture([{ slug: 'one', body: 'body' }], [{ origin: 'one.md', raw: 'body' }]);
  await bindFilesystemLineage(engine, { ...input, maxRows: 1 });
  privateWrite(join(captureRoot, 'frozen/one.md'), 'mutated frozen raw');
  expect(await finish(input)).toMatchObject({ blocked: 'capture_changed', bound: 0 });
  expect(readFileSync(join(liveRoot, 'one.md'), 'utf8')).toBe('body');
});

test('changed NDJSON checksum and symlink/public capture members are rejected', async () => {
  const input = await fixture([{ slug: 'one', body: 'body' }], [{ origin: 'one.md', raw: 'body' }]);
  privateWrite(join(captureRoot, 'pages.ndjson'), '{"changed":true}\n');
  expect(await finish(input)).toMatchObject({ blocked: 'capture_changed', bound: 0 });
  chmodSync(join(captureRoot, 'manifest.json'), 0o644);
  await expect(bindFilesystemLineage(engine, input)).rejects.toThrow('capture_member_not_private');
  chmodSync(join(captureRoot, 'manifest.json'), 0o600);
  symlinkSync(join(liveRoot, 'one.md'), join(captureRoot, 'alias.md'));
  await expect(hashPrivateCaptureFile(captureRoot, 'alias.md')).rejects.toThrow('capture_member_not_private');
});

test('streamed capture handles lines crossing 64KiB boundaries with real hashes', async () => {
  const body = 'actual old bytes '.repeat(9000);
  const input = await fixture([{ slug: 'large', body }], [{ origin: 'large.md', raw: body }]);
  expect(await finish(input)).toMatchObject({ bound: 1, held: 0 });
  const manifest = JSON.parse(readFileSync(join(captureRoot, 'manifest.json'), 'utf8'));
  const lines: CapturedLineagePage[] = [];
  for await (const row of privateCaptureRows<CapturedLineagePage>(captureRoot, manifest.pages)) lines.push(row);
  expect(lines[0].compiled_truth).toBe(body);
});

test('job rejects untrusted and missing legacy authority; progress is aggregate-only', async () => {
  const input = await fixture([{ slug: 'private-page-name', body: 'secret body' }], [{ origin: 'private-path.md', raw: 'secret body' }]);
  const handler = makeFilesystemLineageBindHandler(engine);
  const progress: unknown[] = [];
  const job = { data: { sourceId: input.sourceId, incarnation: input.incarnation, captureRoot: input.captureRoot, manifestSha256: input.manifestSha256, maxRows: 1 }, signal: new AbortController().signal,
    updateProgress: async (value: unknown) => { progress.push(value); } } as unknown as MinionJobContext;
  await expect(handler(job)).rejects.toThrow('lineage_requires_local_operator');
  await expect(handler({ ...job, submission_authority: APPLICATION_AUTHORITY })).resolves.toMatchObject({ bound: 1, held: 0 });
  expect(JSON.stringify(progress)).not.toContain('secret body'); expect(JSON.stringify(progress)).not.toContain('private-path'); expect(JSON.stringify(progress)).not.toContain(captureRoot);
  const row = (await engine.executeRaw<{ record: FilesystemLineageProgress }>('SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op=$1', [FILESYSTEM_LINEAGE_OP]))[0].record;
  expect(filesystemLineageSummary(row)).toMatchObject({ source_id: 'default', bound: 1 });
});

test('existing proven old-path mappings are counted, never rewritten as new adoptions', async () => {
  const input = await fixture([{ slug: 'known', body: 'Old canonical body', origin: 'known.json' }], [{ origin: 'known.json', raw: '{"old":"Old canonical body"}' }], { known: true });
  const before = await canonicalState();
  expect(await finish(input)).toMatchObject({ bound: 1, already_proven: 1, newly_adopted: 0, held: 0 });
  expect(await canonicalState()).toEqual(before);
  expect(await engine.executeRaw("SELECT fingerprint FROM op_checkpoints WHERE op='source-raw-lineage-adoption'")).toEqual([]);
});

test('CLI help opens no database and trusted CLI submits protected source-scoped background job', async () => {
  const output: string[] = [];
  const log = spyOn(console, 'log').mockImplementation(value => { output.push(String(value)); });
  try {
    await runSourcesLineageBind({} as BrainEngine, ['--help']);
    expect(output.join('\n')).toContain('bind-lineage');
    const input = await fixture([{ slug: 'one', body: 'body' }], [{ origin: 'one.md', raw: 'body' }]);
    await runSourcesLineageBind(engine, ['default', '--capture-root', captureRoot, '--expect-manifest', input.manifestSha256, '--max-rows', '1']);
    const [job] = await engine.executeRaw<{ name: string; data: Record<string, unknown>; submission_authority: { kind: string } }>("SELECT name,data,submission_authority FROM minion_jobs WHERE name='filesystem-lineage-bind'");
    expect(job.name).toBe('filesystem-lineage-bind');
    expect(job.data).toMatchObject({ sourceId: 'default', incarnation: input.incarnation, manifestSha256: input.manifestSha256, maxRows: 1 });
    expect(job.submission_authority.kind).toBe('application');
    await runSourcesLineageBind(engine, ['default', '--capture-root', captureRoot, '--expect-manifest', input.manifestSha256, '--status']);
    expect(JSON.parse(output[output.length - 1])).toMatchObject({ source_id: 'default', phase: 'not_started' });
    expect(output.join('\n')).not.toContain(captureRoot);
  } finally { log.mockRestore(); }
});

test('a later genuine body-byte delta follows the ordinary current projection path, not binding-time promotion', async () => {
  const input = await fixture([{ slug: 'one', body: 'Old canonical body' }], [{ origin: 'one.md', raw: 'Old canonical body' }]);
  expect(await finish(input)).toMatchObject({ bound: 1, newly_adopted: 1 });
  expect((await canonicalState()).pages.find(page => page.slug === 'one')?.chunker_version).toBe(3);
  privateWrite(join(liveRoot, 'one.md'), '---\ntitle: One\ntype: note\n---\nGenuinely new canonical body.');
  expect(await importFromFile(engine, join(liveRoot, 'one.md'), 'one.md', { noEmbed: true })).toMatchObject({ status: 'imported' });
  const current = (await engine.getPage('one', { sourceId: 'default' }))!;
  expect(current.id).toBe(input.pages[0].page_id);
  expect(current.compiled_truth).toContain('Genuinely new canonical body.');
  const projection = (await canonicalState()).pages.find(page => page.slug === 'one')!;
  expect(projection.chunker_version).toBe(MARKDOWN_CHUNKER_VERSION);
  expect(projection.text_projection_revision).toBe(projection.knowledge_revision);
});

test('a changed live canonical body cannot be reanchored from the old frozen capture', async () => {
  const input = await fixture([{ slug: 'one', body: 'body' }], [{ origin: 'one.md', raw: 'body' }]);
  await bindFilesystemLineage(engine, { ...input, maxRows: 1 });
  await engine.executeRaw('UPDATE pages SET compiled_truth=$1 WHERE id=$2', ['different live canonical body', input.pages[0].page_id]);
  const before = await canonicalState();
  expect(await finish(input)).toMatchObject({ bound: 0, held: 1, unverifiable: 1 });
  expect(await canonicalState()).toEqual(before);
});

test('unknown producer record versions remain held rather than claiming invented lineage', async () => {
  const input = await fixture([{ slug: 'one', body: 'legacy body' }], [{ origin: 'one.json', raw: '{"old":"legacy body"}' }], {
    records: pages => [{ version: 1, producer: 'old-producer', record_id: 'old-42', source_id: 'default', page_id: pages[0].page_id,
      slug: 'one', origin: 'one.json', raw_sha256: lineageHash('{"old":"legacy body"}'), canonical_sha256: lineageHash('legacy body') }],
  });
  const records = JSON.parse(readFileSync(join(captureRoot, 'producer-records.ndjson'), 'utf8'));
  records.version = 99;
  const bytes = JSON.stringify(records) + '\n';
  privateWrite(join(captureRoot, 'producer-records.ndjson'), bytes);
  const manifest = JSON.parse(readFileSync(join(captureRoot, 'manifest.json'), 'utf8'));
  manifest.producer_records.sha256 = lineageHash(bytes);
  const manifestBytes = JSON.stringify(manifest);
  privateWrite(join(captureRoot, 'manifest.json'), manifestBytes);
  input.manifestSha256 = lineageHash(manifestBytes);
  await expect(finish(input)).rejects.toThrow('producer_record_unsupported');
  expect(await engine.executeRaw("SELECT fingerprint FROM op_checkpoints WHERE op='source-raw-lineage-adoption'")).toEqual([]);
});

test.each(['missing', 'corrupt', 'symlink'])('declared duplicate identity remains ambiguous when its second payload is %s', async fault => {
  const input = await fixture([{ slug: 'unknown-origin', body: 'duplicate original bytes' }], [
    { origin: 'one.md', raw: 'duplicate original bytes' }, { origin: 'two.md', raw: 'duplicate original bytes' },
  ]);
  const second = join(captureRoot, 'frozen/two.md');
  if (fault === 'corrupt') privateWrite(second, 'different damaged bytes');
  else { rmSync(second); if (fault === 'symlink') symlinkSync(join(liveRoot, 'two.md'), second); }
  const before = await canonicalState();
  const embed = spyOn(gateway, 'embed').mockImplementation(async () => { throw new Error('Embedding forbidden during lineage binding.'); });
  const forbiddenFetch: typeof globalThis.fetch = Object.assign(async () => { throw new Error('Provider calls forbidden during lineage binding.'); }, {
    preconnect: () => { throw new Error('Provider preconnect forbidden during lineage binding.'); },
  });
  const fetch = spyOn(globalThis, 'fetch').mockImplementation(forbiddenFetch);
  try {
    expect(await finish(input)).toMatchObject({ bound: 0, held: 1, ambiguous: 1, unverifiable: 0, indexed_files: 2 });
    expect(embed).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
  } finally { embed.mockRestore(); fetch.mockRestore(); }
  expect(await canonicalState()).toEqual(before);
  expect(await engine.executeRaw("SELECT fingerprint FROM op_checkpoints WHERE op='source-raw-lineage-adoption'")).toEqual([]);
});

test.each([false, 'missing'] as const)('NULL-origin matching never infers complete census from equal counts when proof is %s', async complete => {
  const input = await fixture([{ slug: 'unknown-origin', body: 'body' }], [{ origin: 'one.md', raw: 'body' }], { complete });
  const before = await canonicalState();
  expect(await finish(input)).toMatchObject({ bound: 0, held: 1, unverifiable: 1, indexed_files: 1 });
  expect(await canonicalState()).toEqual(before);
  expect(await engine.executeRaw("SELECT fingerprint FROM op_checkpoints WHERE op='source-raw-lineage-adoption'")).toEqual([]);
});

test('an actually skipped stopped origin prevents unknown-page binding even with matching declared file counts', async () => {
  const input = await fixture([{ slug: 'unknown-origin', body: 'same bytes' }], [{ origin: 'listed.md', raw: 'same bytes' }], {
    complete: true, uncensusedFile: { origin: '.ignored-unlisted.md', raw: 'same bytes' },
  });
  const [baseline] = await engine.executeRaw<{ record: { files_complete: boolean } }>("SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op='incremental-embedding-baseline'");
  expect(baseline.record.files_complete).toBe(false);
  expect(await finish(input)).toMatchObject({ bound: 0, held: 1, unverifiable: 1, indexed_files: 1 });
  expect(await engine.executeRaw("SELECT fingerprint FROM op_checkpoints WHERE op='source-raw-lineage-adoption'")).toEqual([]);
});

test.each(['/old/absolute/page.md', 'C:\\old\\page.md', '../unsupported/page.md'])('opaque OLD pointer %s is preserved and held without aborting other page bindings', async pointer => {
  const input = await fixture([{ slug: 'opaque', body: 'old parsed canonical', origin: pointer }, { slug: 'safe', body: 'safe original bytes' }], [
    { origin: 'opaque.json', raw: '{"old":"old parsed canonical"}' }, { origin: 'safe.md', raw: 'safe original bytes' },
  ]);
  expect(await finish(input)).toMatchObject({ bound: 1, held: 1, unverifiable: 1 });
  const opaque = (await engine.getPage('opaque', { sourceId: 'default' }))!;
  expect(opaque.source_path).toBe(pointer);
  expect((await canonicalState()).pages.find(page => page.slug === 'opaque')?.chunker_version).toBe(3);
  const [point] = await engine.executeRaw<{ record: { origin: string } }>("SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op='incremental-embedding-baseline-page' AND completed_keys->0->>'slug'='opaque'");
  expect(point.record.origin).toBe(pointer);
  expect(await engine.executeRaw("SELECT fingerprint FROM op_checkpoints WHERE op='source-raw-lineage-adoption' AND completed_keys->0->>'slug'='opaque'")).toEqual([]);
});

test.each(['/old/absolute/page.md', 'C:\\old\\page.md', '../unsupported/page.md', ''])('independent unique exact-byte proof can adopt opaque OLD pointer %s without rewriting it', async pointer => {
  const body = 'Independent exact original canonical body.';
  const input = await fixture([{ slug: 'not-derived-from-filename', body, origin: pointer }], [{ origin: 'independent/actual-file.md', raw: body }]);
  const before = await canonicalState();
  expect(await finish(input)).toMatchObject({ bound: 1, newly_adopted: 1, held: 0 });
  expect(await canonicalState()).toEqual(before);
  const page = (await engine.getPage('not-derived-from-filename', { sourceId: 'default' }))!;
  expect(page.source_path).toBe(pointer);
  const [adoption] = await engine.executeRaw<{ record: { origin: string; proofKind: string } }>("SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op='source-raw-lineage-adoption'");
  expect(adoption.record).toMatchObject({ origin: 'independent/actual-file.md', proofKind: 'exact_canonical_bytes' });
  const [point] = await engine.executeRaw<{ record: { origin: string } }>("SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op='incremental-embedding-baseline-page'");
  expect(point.record.origin).toBe(pointer);
  const proof = { sourceId: 'default', incarnation: input.incarnation, page, origin: 'independent/actual-file.md', rawSha256: lineageHash(body) };
  expect(await classifySourceRawImport(engine, proof)).toMatchObject({ status: 'held', reason: 'same_raw_bytes' });
  const changed = 'Real independently proven new file body.';
  expect(await classifySourceRawImport(engine, { ...proof, rawSha256: lineageHash(changed), contentProof: sourceRawContentProof(changed) })).toMatchObject({ status: 'allowed', reason: 'raw_delta' });
});

test('matching bytes with an opaque old pointer stay held when the installed stopped census is incomplete', async () => {
  const input = await fixture([{ slug: 'opaque', body: 'old body', origin: '/old/unsupported/page.md' }], [{ origin: 'actual.md', raw: 'old body' }], { complete: false });
  const before = await canonicalState();
  expect(await finish(input)).toMatchObject({ bound: 0, held: 1, unverifiable: 1 });
  expect(await canonicalState()).toEqual(before);
  expect(await engine.executeRaw("SELECT fingerprint FROM op_checkpoints WHERE op='source-raw-lineage-adoption'")).toEqual([]);
});

test('ordinary file import follows the authentic adoption target even when its old slug and opaque pointer differ from the file path', async () => {
  const origin = 'unrelated/actual-file.md';
  const input = await fixture([{ slug: 'stable-old-page', body: 'Exact frozen old body.', origin: '/unsupported/old-pointer.md' }], [{ origin, raw: 'Exact frozen old body.' }]);
  expect(await finish(input)).toMatchObject({ bound: 1, newly_adopted: 1 });
  const before = await canonicalState();
  expect(await importFromFile(engine, join(liveRoot, origin), origin, { noEmbed: true })).toMatchObject({ slug: 'stable-old-page', status: 'skipped', projection_hold: 'same_raw_bytes' });
  expect(await canonicalState()).toEqual(before);
  privateWrite(join(liveRoot, origin), '---\ntitle: Authenticated target\ntype: note\n---\nGenuinely changed original file body.');
  expect(await importFromFile(engine, join(liveRoot, origin), origin, { noEmbed: true })).toMatchObject({ slug: 'stable-old-page', status: 'imported' });
  const current = (await engine.getPage('stable-old-page', { sourceId: 'default' }))!;
  expect(current.id).toBe(input.pages[0].page_id);
  expect(current.source_path).toBe(origin);
  expect(current.compiled_truth).toContain('Genuinely changed original file body.');
  const projection = (await canonicalState()).pages.find(page => page.slug === 'stable-old-page')!;
  expect(projection.chunker_version).toBe(MARKDOWN_CHUNKER_VERSION);
  expect(projection.text_projection_revision).toBe(projection.knowledge_revision);
  expect(await engine.getPage('unrelated/actual-file', { sourceId: 'default' })).toBeNull();
});
