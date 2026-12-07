/**
 * The two page reads behind a held fence result (readFenceOriginGone, readFenceHoldFiles) on a Rust brain.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  1. Protects: on a Rust brain both reads answer as PGLite does, which reads `pages` by the exact stored slug and the
 *     exact source id: a slug with capitals is not its lowercase page; the page stored under the capital spelling is
 *     found by that spelling; an empty source id names no source; and a page "records no file" when its `source_path`
 *     is empty or only spaces (`btrim`), not when it holds another whitespace character such as a tab.
 *  2. Fails when: the Rust members read through the store's lowercasing page read (a capitalized slug finds its
 *     lowercase twin and misses its own row), pass an empty source id on as "every source", or trim a path with the
 *     JavaScript `trim()`, which also strips tabs.
 *  3. Existing coverage: test/rust-fence-holds.test.ts holds no row at all, so it cannot tell any of these answers apart.
 *  4. Seams: none; the PGLite primary is seeded into a Rust store (a legacy capitalized slug survives the seed as
 *     stored). The test needs the addon `bun run rust:build` writes and skips without it
 *     (GBRAIN_TEST_REQUIRE_RUST_ADDON=1 makes a missing addon an error).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { loadRustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { rustArmAddonPath } from './engine-parity/rust-arm.ts';
import { seedInto } from './helpers/shadow-seed-fixture.ts';

const HAVE_ADDON = detectAddonTarget() !== null && existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1') {
  throw new Error(`GBRAIN_TEST_REQUIRE_RUST_ADDON=1 but ${rustArmAddonPath()} does not exist; run bun run rust:build`);
}
const withAddon = test.skipIf(!HAVE_ADDON);

const LOWER = 'people/alice-example';
const LEGACY = 'Notes/Report';
const SLUGS = [LOWER, LEGACY, 'notes/no-path', 'notes/space-path', 'notes/tab-path', 'notes/real-path'];
let dir = '';
let primary: PGLiteEngine;
let rust: RustEngine;

beforeAll(async () => {
  if (!HAVE_ADDON) return;
  dir = mkdtempSync(join(tmpdir(), 'gbrain-fence-hold-reads-'));
  primary = new PGLiteEngine();
  await primary.connect({ engine: 'pglite', database_path: join(dir, 'primary') } as never);
  await primary.initSchema();
  await primary.putPage(LOWER, { type: 'person', title: 'Alice', compiled_truth: 'Alice.' });
  await primary.putPage('notes/report-cap', { type: 'note', title: 'Upper', compiled_truth: 'Upper.' });
  await primary.executeRaw("UPDATE pages SET slug = 'Notes/Report' WHERE slug = 'notes/report-cap'");
  const paths: Record<string, string | null> = { 'notes/no-path': null, 'notes/space-path': '   ', 'notes/tab-path': '\t', 'notes/real-path': 'notes/real-path.md' };
  for (const [slug, path] of Object.entries(paths)) {
    await primary.putPage(slug, { type: 'note', title: slug, compiled_truth: slug });
    await primary.executeRaw('UPDATE pages SET source_path = $2 WHERE slug = $1', [slug, path]);
  }
  const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: rustArmAddonPath() } });
  const { storePath } = await seedInto(primary, addon, dir, 'pglite');
  rust = openRustEngine({ addon, databasePath: storePath });
  await rust.connect({ engine: 'pglite', database_path: storePath } as never);
}, 180_000);

afterAll(async () => {
  if (!HAVE_ADDON) return;
  await rust?.disconnect().catch(() => undefined);
  await primary?.disconnect().catch(() => undefined);
  rmSync(dir, { recursive: true, force: true });
});

const gone = (engine: BrainEngine, sourceId: string, slug: string) => engine.readFenceOriginGone(sourceId, slug);
const files = async (engine: BrainEngine, sourceIds: string[], slugs: string[]) =>
  (await engine.readFenceHoldFiles(sourceIds, slugs)).sort((a, b) => (a.slug < b.slug ? -1 : 1));

describe('the page reads behind a held fence result, on a Rust brain', () => {
  withAddon('a slug with capitals is its own page, never its lowercase twin (readFenceOriginGone)', async () => {
    // PGLite: no page is stored as 'People/Alice-Example', so its origin is gone though the lowercase page is live.
    expect(await gone(primary, 'default', 'People/Alice-Example')).toBe(true);
    expect(await gone(rust, 'default', 'People/Alice-Example')).toBe(true);
    // The legacy row is stored under its capitals, so that spelling is live and the lowercase one is not there.
    expect(await gone(primary, 'default', LEGACY)).toBe(false);
    expect(await gone(rust, 'default', LEGACY)).toBe(false);
    expect(await gone(primary, 'default', 'notes/report')).toBe(true);
    expect(await gone(rust, 'default', 'notes/report')).toBe(true);
  });

  withAddon('an empty source id names no source (readFenceOriginGone, readFenceHoldFiles)', async () => {
    expect(await gone(primary, '', LOWER)).toBe(true);
    expect(await gone(rust, '', LOWER)).toBe(true);
    expect(await files(primary, [''], [LOWER])).toEqual([]);
    expect(await files(rust, [''], [LOWER])).toEqual([]);
  });

  withAddon('the held pages are read by their exact slug (readFenceHoldFiles)', async () => {
    const asked = ['People/Alice-Example', LEGACY, LOWER];
    const expected = [{ source_id: 'default', slug: LEGACY, database_only: true }, { source_id: 'default', slug: LOWER, database_only: true }]
      .sort((a, b) => (a.slug < b.slug ? -1 : 1));
    expect(await files(primary, ['default'], asked)).toEqual(expected);
    expect(await files(rust, ['default'], asked)).toEqual(expected);
  });

  withAddon('a page records no file only when its path is empty or only spaces, as btrim reads it (readFenceHoldFiles)', async () => {
    const databaseOnly = (rows: Array<{ slug: string; database_only: boolean }>) =>
      Object.fromEntries(rows.filter(row => row.slug.startsWith('notes/') && row.slug !== 'notes/report').map(row => [row.slug, row.database_only]));
    const expected = { 'notes/no-path': true, 'notes/real-path': false, 'notes/space-path': true, 'notes/tab-path': false };
    expect(databaseOnly(await files(primary, ['default'], SLUGS))).toEqual(expected);
    expect(databaseOnly(await files(rust, ['default'], SLUGS))).toEqual(expected);
  });
});
