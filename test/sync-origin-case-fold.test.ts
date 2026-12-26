/**
 * assertSyncPageOrigin folds letter case on Windows to find the pages an
 * origin names. The identity check must fold the same way for the page the
 * entry was frozen against: a case-only rename (`notes/foo-bar.md` to
 * `notes/Foo-Bar.md`) names the same file there, so it is the same page, not
 * a changed identity. Any other page, several pages, or a path differing by
 * more than case are still refused, and no platform but Windows changes.
 */

import { afterEach, expect, test } from 'bun:test';
import { assertSyncPageOrigin } from '../src/core/persistence/sync-origin.ts';
import type { BrainEngine } from '../src/core/engine.ts';

type Row = { id: number; slug: string; source_path: string; deleted_at: string | null };

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
afterEach(() => { Object.defineProperty(process, 'platform', realPlatform); });
const onPlatform = (p: NodeJS.Platform) => Object.defineProperty(process, 'platform', { ...realPlatform, value: p });

/** Answers the origin lookup like the SQL it is sent: lowercased match on win32, exact otherwise. */
function engineWith(rows: Row[]): BrainEngine {
  return {
    executeRaw: async (sql: string, params: [string, string[]]) => {
      const fold = sql.includes('lower(');
      return rows.filter((r) => params[1].includes(fold ? r.source_path.replaceAll('\\', '/').toLowerCase() : r.source_path));
    },
  } as unknown as BrainEngine;
}

const page = (id: number, source_path: string, slug = 'notes/foo-bar'): Row => ({ id, slug, source_path, deleted_at: null });

test('win32: the expected page recorded at a case-only respelling is the same page', async () => {
  onPlatform('win32');
  await expect(assertSyncPageOrigin(engineWith([page(1, 'notes/foo-bar.md')]), 'src', 'notes/Foo-Bar.md', 1)).resolves.toBeUndefined();
  await expect(assertSyncPageOrigin(engineWith([page(1, 'notes/foo-bar.md')]), 'src', 'notes/Foo-Bar.md', 1, true)).resolves.toBeUndefined();
});

test('win32: another page at the folded spelling is still refused', async () => {
  onPlatform('win32');
  await expect(assertSyncPageOrigin(engineWith([page(2, 'notes/foo-bar.md')]), 'src', 'notes/Foo-Bar.md', 1))
    .rejects.toMatchObject({ code: 'page_identity_changed' });
  await expect(assertSyncPageOrigin(engineWith([page(2, 'notes/foo-bar.md')]), 'src', 'notes/Foo-Bar.md', null))
    .rejects.toMatchObject({ code: 'page_identity_changed' });
});

test('win32: two live pages at the folded spelling are still ambiguous', async () => {
  onPlatform('win32');
  const rows = [page(1, 'notes/foo-bar.md'), page(2, 'notes/FOO-BAR.md', 'notes/foo-bar-2')];
  await expect(assertSyncPageOrigin(engineWith(rows), 'src', 'notes/Foo-Bar.md', 1))
    .rejects.toMatchObject({ code: 'page_identity_changed' });
});

test('win32: the expected page at a path differing by more than case is refused when an origin is required', async () => {
  onPlatform('win32');
  await expect(assertSyncPageOrigin(engineWith([page(1, 'notes/foo-baz.md')]), 'src', 'notes/Foo-Bar.md', 1, true))
    .rejects.toMatchObject({ code: 'page_identity_changed' });
});

for (const p of ['linux', 'darwin'] as const) {
  test(`${p}: case-sensitive lookup is unchanged`, async () => {
    onPlatform(p);
    // The exact lookup does not see the old spelling: nothing to check unless an origin is required.
    await expect(assertSyncPageOrigin(engineWith([page(1, 'notes/foo-bar.md')]), 'src', 'notes/Foo-Bar.md', 1)).resolves.toBeUndefined();
    await expect(assertSyncPageOrigin(engineWith([page(1, 'notes/foo-bar.md')]), 'src', 'notes/Foo-Bar.md', 1, true))
      .rejects.toMatchObject({ code: 'page_identity_changed' });
    await expect(assertSyncPageOrigin(engineWith([page(1, 'notes/Foo-Bar.md')]), 'src', 'notes/Foo-Bar.md', 1, true)).resolves.toBeUndefined();
    await expect(assertSyncPageOrigin(engineWith([page(2, 'notes/Foo-Bar.md')]), 'src', 'notes/Foo-Bar.md', 1))
      .rejects.toMatchObject({ code: 'page_identity_changed' });
  });
}
