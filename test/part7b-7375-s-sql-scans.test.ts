/**
 * What only a SQL brain can hold, for the page-scan members (part 7b 7.5, group s): a duplicate-origin group (the Rust store
 * and an indexed SQL brain refuse a second live claimant) and a page whose stored readers drifted (the Rust store keeps no
 * `page_readers` column, so it can never differ). Runs on PGLite, and on Postgres when DATABASE_URL names a database.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';

let engine: BrainEngine;
let close: () => Promise<void>;
beforeAll(async () => { ({ engine, close } = await isolatedSharedSkillsEngine(process.env.DATABASE_URL)); });
afterAll(async () => { await close?.(); });
const note = (title: string) => ({ type: 'note' as const, title, compiled_truth: 'body', timeline: '' });

test('listOriginTwinGroups lists each origin two live pages record, by origin, bounded by the limit', async () => {
  await engine.executeRaw('DROP INDEX IF EXISTS pages_live_origin_key');
  for (const [slug, path] of [['notes/a1', 'docs/a.md'], ['notes/a2', 'docs/a.md'], ['notes/a3', 'docs/a.md'], ['notes/b1', 'docs/b.md'], ['notes/b2', 'docs/b.md'], ['notes/solo', 'docs/solo.md'], ['notes/gone', 'docs/b.md']] as const) {
    await engine.putPage(slug, note(slug));
    await engine.refreshPageOrigin(slug, { sourceId: 'default', sourcePath: path });
  }
  await engine.softDeletePage('notes/gone');
  const ids = new Map(await Promise.all(['notes/a1', 'notes/a2', 'notes/a3', 'notes/b1', 'notes/b2'].map(async slug => [slug, Number((await engine.getPage(slug))!.id)] as const)));
  const groups = await engine.listOriginTwinGroups('default', 10);
  expect(groups).toEqual([
    { source_path: 'docs/a.md', ids: ['notes/a1', 'notes/a2', 'notes/a3'].map(s => ids.get(s)!), paths: ['docs/a.md', 'docs/a.md', 'docs/a.md'] },
    { source_path: 'docs/b.md', ids: ['notes/b1', 'notes/b2'].map(s => ids.get(s)!), paths: ['docs/b.md', 'docs/b.md'] },
  ]);
  expect((await engine.listOriginTwinGroups('default', 1)).map(g => g.source_path)).toEqual(['docs/a.md']);
  expect(await engine.listOriginTwinGroups('missing', 10)).toEqual([]);
});

test('listAccessReaderDrift lists the pages whose stored readers differ from their frontmatter, by id, after a cursor', async () => {
  await engine.putPage('readers/in-sync', { ...note('in sync'), frontmatter: { readable_by: ['alice'] } });
  await engine.putPage('readers/drifted', { ...note('drifted'), frontmatter: { readable_by: ['alice', 'bob'] } });
  await engine.putPage('readers/stale', note('stale'));
  const id = async (slug: string) => Number((await engine.getPage(slug))!.id);
  expect(await engine.listAccessReaderDrift(['default'], 0)).toEqual([]);
  // The trigger keeps page_readers current on every write; pages written before the member-access migration were never derived.
  await engine.executeRaw('ALTER TABLE pages DISABLE TRIGGER pages_access_derive_readers');
  try {
    await engine.executeRaw('UPDATE pages SET page_readers = NULL WHERE id = $1', [await id('readers/drifted')]);
    await engine.executeRaw("UPDATE pages SET page_readers = ARRAY['carol'] WHERE id = $1", [await id('readers/stale')]);
  } finally { await engine.executeRaw('ALTER TABLE pages ENABLE TRIGGER pages_access_derive_readers'); }
  const drift = await engine.listAccessReaderDrift(['default'], 0);
  expect(drift).toEqual([{ id: await id('readers/drifted'), source_id: 'default', slug: 'readers/drifted' }, { id: await id('readers/stale'), source_id: 'default', slug: 'readers/stale' }]);
  expect(await engine.listAccessReaderDrift(['default'], await id('readers/drifted'))).toEqual([drift[1]!]);
  expect(await engine.listAccessReaderDrift(['other'], 0)).toEqual([]);
  expect(await engine.deriveAccessReaders(await id('readers/drifted'))).toEqual([{ id: await id('readers/drifted') }]);
  expect((await engine.listAccessReaderDrift(['default'], 0)).map(r => r.slug)).toEqual(['readers/stale']);
});
