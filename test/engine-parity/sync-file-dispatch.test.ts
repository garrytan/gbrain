/**
 * Sync writes name no page id: insert unbound, and on a storage-path conflict keep the stored source/page/slug/filename.
 * Authoring gate: actual SQL and opt-in native arms, no addon double or accepted refusal. The live slug on every input
 * distinguishes upload's command binding from sync's no-binding behavior; an existing cross-source binding distinguishes
 * a conflict update from delete/reinsert or unconditional default-source assignment. Observations use the existing verify
 * reader because standalone83 does not serve listFiles. Only BIGINT size representation is converted to Number.
 */
import { expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { FileRowScalars } from '../../src/core/engine-sql/files-ops.ts';
import { createSource, type ParityBackend } from './harness.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { openRustBrain, removeBrainDir, rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const note = (title: string) => ({ type: 'note' as const, title, compiled_truth: 'body', timeline: '', frontmatter: {} });
const row = (path: string, slug: string, hash: string): FileRowScalars => ({
  page_slug: slug, filename: 'input.bin', storage_path: path, mime_type: 'application/octet-stream', size_bytes: 7, content_hash: hash,
});
async function stored(engine: BrainEngine, path: string) {
  const rows = (await engine.listFileRowsForVerify()).filter(r => r.storage_path === path);
  expect(rows.length).toBe(1);
  return rows[0]!;
}
/** Plain tests visit actual arms directly: no capability/refusal acceptance and no parity-tally row to invent. */
async function onArms(run: (arm: { engine: BrainEngine; backend: ParityBackend }) => Promise<void>): Promise<void> {
  const backends: ParityBackend[] = [...testBackends(), ...(rustArmRequested() ? ['rust' as const] : [])];
  expect(backends.length).toBeGreaterThan(0);
  for (const backend of backends) {
    if (backend === 'rust') {
      const opened = await openRustBrain();
      try { await run({ engine: opened.engine, backend }); }
      finally { try { await opened.engine.disconnect(); } finally { removeBrainDir(opened.dir); } }
    } else if (backend === 'postgres') {
      const opened = await isolatedPersistencePostgres(process.env.DATABASE_URL!, 'instance', 2, { collation: 'en_US' });
      try { await run({ engine: opened.engine, backend }); } finally { await opened.close(); }
    } else {
      const engine = new PGLiteEngine();
      try {
        await engine.connect({ engine: 'pglite' });
        await engine.initSchema();
        await run({ engine, backend });
      } finally { await engine.disconnect(); }
    }
  }
}

test('sync insert stays unbound even when its slug names a live default page', async () => {
  await onArms(async arm => {
    const engine = arm.engine;
    await engine.putPage('sync/live', note('Live'));
    expect(await engine.readPageIdInSource('sync/live', 'default')).not.toBeNull();
    await engine.upsertSyncFileRow(row('sync/insert.bin', 'sync/live', 'insert-hash'), { storage: 's3', nested: { n: 1 } });
    expect(await engine.readFileOwner('sync/insert.bin')).toEqual({ source_id: 'default', page_id: null, content_hash: 'insert-hash' });
    expect(await stored(engine, 'sync/insert.bin')).toMatchObject({
      page_slug: 'sync/live', filename: 'input.bin', storage_path: 'sync/insert.bin', mime_type: 'application/octet-stream',
      content_hash: 'insert-hash', metadata: { storage: 's3', nested: { n: 1 } },
    });
    console.log(`[sync dispatch] ${arm.backend}: live-slug insert unbound`);
  });
}, 120000);

test('sync conflict updates bytes and merges metadata without moving another source page binding', async () => {
  await onArms(async arm => {
    const engine = arm.engine;
    await createSource(engine, arm.backend, 'sync-other');
    await engine.putPage('sync/held', note('Held'), { sourceId: 'sync-other' });
    await engine.putPage('sync/target', note('Target'));
    const pageId = await engine.readPageIdInSource('sync/held', 'sync-other');
    if (pageId === null) throw new Error('missing seeded page');
    await engine.upsertOpFileRow({ ...row('sync/held.bin', 'sync/held', 'old-hash'), filename: 'original.bin', source_id: 'sync-other', page_id: pageId }, { keep: 1, replace: 'old', nested: { old: true } });
    const before = await stored(engine, 'sync/held.bin');
    await engine.upsertSyncFileRow({ ...row('sync/held.bin', 'sync/target', 'new-hash'), filename: 'replacement.bin', size_bytes: 19, mime_type: 'image/png' }, { replace: 'new', nested: { fresh: true }, storage: 's3' });
    const after = await stored(engine, 'sync/held.bin');
    expect(await engine.readFileOwner('sync/held.bin')).toEqual({ source_id: 'sync-other', page_id: pageId, content_hash: 'new-hash' });
    expect(after).toMatchObject({ id: before.id, created_at: before.created_at, filename: 'original.bin', page_slug: 'sync/held',
      mime_type: 'image/png', content_hash: 'new-hash', metadata: { keep: 1, replace: 'new', nested: { fresh: true }, storage: 's3' } });
    expect(Number(after.size_bytes)).toBe(19);
    console.log(`[sync dispatch] ${arm.backend}: cross-source binding and row identity retained; bytes/metadata updated`);
  });
}, 120000);

test('sync conflict keeps an unbound row original slug instead of attaching the new live slug', async () => {
  await onArms(async arm => {
    const engine = arm.engine;
    await engine.putPage('sync/first', note('First'));
    await engine.putPage('sync/second', note('Second'));
    await engine.upsertSyncFileRow(row('sync/repeat.bin', 'sync/first', 'first-hash'), { keep: true, storage: 'local' });
    const before = await stored(engine, 'sync/repeat.bin');
    await engine.upsertSyncFileRow(row('sync/repeat.bin', 'sync/second', 'second-hash'), { storage: 's3' });
    expect(await engine.readFileOwner('sync/repeat.bin')).toEqual({ source_id: 'default', page_id: null, content_hash: 'second-hash' });
    expect(await stored(engine, 'sync/repeat.bin')).toMatchObject({ id: before.id, created_at: before.created_at,
      page_slug: 'sync/first', metadata: { keep: true, storage: 's3' }, content_hash: 'second-hash' });
    console.log(`[sync dispatch] ${arm.backend}: unbound conflict retains original slug`);
  });
}, 120000);
