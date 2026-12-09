/**
 * Sync writes name no page id: insert unbound, and on a storage-path conflict keep the stored source/page/slug/filename.
 * The parity harness runs PGLite, PostgreSQL, and the opt-in native arm from the
 * same typed operations; a reference failure cannot hide a native outcome.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { FileRowScalars } from '../../src/core/engine-sql/files-ops.ts';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());
const note = (title: string) => ({ type: 'note' as const, title, compiled_truth: 'body', timeline: '', frontmatter: {} });
const row = (path: string, slug: string, hash: string): FileRowScalars => ({
  page_slug: slug, filename: 'input.bin', storage_path: path, mime_type: 'application/octet-stream', size_bytes: 7, content_hash: hash,
});
async function stored(engine: BrainEngine, path: string) {
  const rows = (await engine.listFileRowsForVerify()).filter(r => r.storage_path === path);
  expect(rows.length).toBe(1);
  const value = rows[0]!;
  return { page_slug: value.page_slug, filename: value.filename, storage_path: value.storage_path, mime_type: value.mime_type,
    size_bytes: Number(value.size_bytes), content_hash: value.content_hash, metadata: value.metadata };
}

parityTest('sync insert stays unbound even when its slug names a live default page',
  { methods: ['putPage', 'readPageIdInSource', 'upsertSyncFileRow', 'readFileOwner', 'listFileRowsForVerify'] },
  async (engine) => {
    await engine.putPage('sync/live', note('Live'));
    expect(await engine.readPageIdInSource('sync/live', 'default')).not.toBeNull();
    await engine.upsertSyncFileRow(row('sync/insert.bin', 'sync/live', 'insert-hash'), { storage: 's3', nested: { n: 1 } });
    const owner = await engine.readFileOwner('sync/insert.bin');
    const value = await stored(engine, 'sync/insert.bin');
    expect(owner).toEqual({ source_id: 'default', page_id: null, content_hash: 'insert-hash' });
    expect(value).toMatchObject({
      page_slug: 'sync/live', filename: 'input.bin', storage_path: 'sync/insert.bin', mime_type: 'application/octet-stream',
      content_hash: 'insert-hash', metadata: { storage: 's3', nested: { n: 1 } },
    });
    return { owner, value };
  });

parityTest('sync conflict updates bytes and merges metadata without moving another source page binding',
  { methods: ['putPage', 'readPageIdInSource', 'upsertOpFileRow', 'upsertSyncFileRow', 'readFileOwner', 'listFileRowsForVerify'] },
  async (engine, backend) => {
    await createSource(engine, backend, 'sync-other');
    await engine.putPage('sync/held', note('Held'), { sourceId: 'sync-other' });
    await engine.putPage('sync/target', note('Target'));
    const pageId = await engine.readPageIdInSource('sync/held', 'sync-other');
    if (pageId === null) throw new Error('missing seeded page');
    await engine.upsertOpFileRow({ ...row('sync/held.bin', 'sync/held', 'old-hash'), filename: 'original.bin', source_id: 'sync-other', page_id: pageId }, { keep: 1, replace: 'old', nested: { old: true } });
    const before = await stored(engine, 'sync/held.bin');
    await engine.upsertSyncFileRow({ ...row('sync/held.bin', 'sync/target', 'new-hash'), filename: 'replacement.bin', size_bytes: 19, mime_type: 'image/png' }, { replace: 'new', nested: { fresh: true }, storage: 's3' });
    const owner = await engine.readFileOwner('sync/held.bin');
    const after = await stored(engine, 'sync/held.bin');
    expect(owner).toEqual({ source_id: 'sync-other', page_id: pageId, content_hash: 'new-hash' });
    expect(after).toMatchObject({ page_slug: 'sync/held', filename: 'original.bin', mime_type: 'image/png', size_bytes: 19,
      content_hash: 'new-hash', metadata: { keep: 1, replace: 'new', nested: { fresh: true }, storage: 's3' } });
    return { before, owner, after };
  });

parityTest('sync conflict keeps an unbound row original slug instead of attaching the new live slug',
  { methods: ['putPage', 'upsertSyncFileRow', 'readFileOwner', 'listFileRowsForVerify'] },
  async (engine) => {
    await engine.putPage('sync/first', note('First'));
    await engine.putPage('sync/second', note('Second'));
    await engine.upsertSyncFileRow(row('sync/repeat.bin', 'sync/first', 'first-hash'), { keep: true, storage: 'local' });
    const before = await stored(engine, 'sync/repeat.bin');
    await engine.upsertSyncFileRow(row('sync/repeat.bin', 'sync/second', 'second-hash'), { storage: 's3' });
    const owner = await engine.readFileOwner('sync/repeat.bin');
    const after = await stored(engine, 'sync/repeat.bin');
    expect(owner).toEqual({ source_id: 'default', page_id: null, content_hash: 'second-hash' });
    expect(after).toMatchObject({ page_slug: 'sync/first', metadata: { keep: true, storage: 's3' }, content_hash: 'second-hash' });
    return { before, owner, after };
  });
