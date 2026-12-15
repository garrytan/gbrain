/**
 * A `listColumnsOnly` page list that holds a segmented page. PGLite answers it with the page's body storage and byte
 * count (engine-sql/pages.ts listPages, mapped by rowToPage). The Rust store does not send `body_bytes`, so the Rust
 * engine refuses the whole list by name (store-members/pages.ts toListColumnsPage) instead of printing the segmented
 * page as an empty inline page. An inline-only list still answers on both engines.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { detectAddonTarget } from '../../src/core/rust-engine/addon-target.ts';
import { openRustBrain, removeBrainDir, rustArmAddonPath, type RustBrainDir } from '../engine-parity/rust-arm.ts';

const HAVE_ADDON = detectAddonTarget() !== null && existsSync(rustArmAddonPath());
// An arm that was asked for never skips: any of the three require flags with no addon is a failed run. The
// GBRAIN_TEST_REQUIRE_RUST_ADDON reference stays literal (not `process.env[name]`) so the stress gate's skip
// exemption can read it.
if (!HAVE_ADDON && (process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1'
  || process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1'
  || process.env.GBRAIN_TEST_RUST_ARM === '1')) {
  throw new Error(`an addon-requiring arm was set (GBRAIN_TEST_REQUIRE_RUST_ADDON, GBRAIN_TEST_RUST_ADDON_REQUIRED or GBRAIN_TEST_RUST_ARM) but ${rustArmAddonPath()} does not exist; run bun run rust:build`);
}

const INLINE = { type: 'note', title: 'Inline note', compiled_truth: 'An ordinary inline page.', timeline: '', frontmatter: {} };
const SHELL = { type: 'note', title: 'Large note', frontmatter: {} };

/** One inline page and one segmented page shell (generation 0: no body text yet, `body_bytes` 0). */
async function seed(engine: BrainEngine): Promise<void> {
  await engine.putPage('notes/inline', INLINE);
  await engine.createSegmentedPageShell('notes/large', SHELL, { sourceId: 'default' });
}

const listColumns = (engine: BrainEngine, slugPrefix?: string) =>
  engine.listPages({ listColumnsOnly: true, sort: 'slug', ...(slugPrefix ? { slugPrefix } : {}) });

describe('a list-columns page list that holds a segmented page', () => {
  let pglite: PGLiteEngine;
  let rust: RustBrainDir | undefined;
  beforeAll(async () => {
    pglite = new PGLiteEngine();
    await pglite.connect({});
    await pglite.initSchema();
    await seed(pglite);
    if (HAVE_ADDON) { rust = await openRustBrain(); await seed(rust.engine as unknown as BrainEngine); }
  }, 120_000);
  afterAll(async () => {
    await pglite?.disconnect();
    if (rust) { await rust.engine.disconnect(); removeBrainDir(rust.dir); }
  });

  test('PGLite answers it with the segmented page\'s body storage and byte count', async () => {
    const pages = await listColumns(pglite) as unknown as Array<Record<string, unknown>>;
    const large = pages.find(page => page.slug === 'notes/large');
    expect(pages.map(page => page.slug)).toEqual(['notes/inline', 'notes/large']);
    expect({ body_storage: large!.body_storage, body_bytes: large!.body_bytes }).toEqual({ body_storage: 'segmented', body_bytes: 0 });
    expect(pages.find(page => page.slug === 'notes/inline')).not.toHaveProperty('body_bytes');
  });

  test.skipIf(!HAVE_ADDON)('the Rust engine refuses it by name, and still answers an inline-only list as PGLite does', async () => {
    const engine = rust!.engine as unknown as BrainEngine;
    const refusal = await listColumns(engine).then(() => null, (error: { code?: string; message?: string }) => error);
    expect({ code: refusal?.code, names: /listPages/.test(refusal?.message ?? ''), why: /segmented page/.test(refusal?.message ?? '') })
      .toEqual({ code: 'engine_capability_missing', names: true, why: true });
    const strip = (pages: unknown[]) => (pages as Array<Record<string, unknown>>).map(({ id: _id, created_at: _c, updated_at: _u, updated_at_iso: _i, ...rest }) => rest);
    expect(strip(await listColumns(engine, 'notes/inline'))).toEqual(strip(await listColumns(pglite, 'notes/inline')));
  });
});
