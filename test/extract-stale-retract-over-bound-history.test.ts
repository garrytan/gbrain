/**
 * Regression test: on an unmanaged brain, a page whose current body is small
 * (`inline`) passes `extractPageLinks`, then `retractRemovedTimelineEntries`
 * walks `page_versions` and can hit `page_body_segmented` (`blockTooLargeError`)
 * on a retained over-bound historical segmented snapshot (> BLOCK_MAX_BYTES).
 *
 * `extractStaleFromDB` must isolate that item-scoped content failure the same
 * way it isolates `extractSegmentedPageLinks` (#7357): record the failure,
 * leave the offending page unstamped, and finish extracting later stale pages.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { extractStaleFromDB } from '../src/commands/extract.ts';
import { BLOCK_MAX_BYTES } from '../src/core/page-body/segment-blocks.ts';
import { mentionBrain, page } from './helpers/mention-brain.ts';

const MB = 1024 * 1024;
const SHRINK_SLUG = 'people/historical-oversized';

function longFence(bytes: number): string {
  const body = Array.from(
    { length: Math.ceil(bytes / 32) },
    (_, i) => 'code line ' + String(i).padStart(10, '0') + ' x = 1;\n',
  ).join('');
  return '---\ntitle: Historical Oversized\ntype: person\n---\nInitial text.\n\n```ts\n' + body + '```\n';
}

describe('extractStaleFromDB isolates content failures during timeline retraction', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = await mentionBrain();
  }, 120_000);

  afterAll(async () => {
    await engine.disconnect();
  });

  test('an over-bound historical segmented snapshot does not abort unmanaged extract --stale for later pages', async () => {
    await engine.setConfig('schema_pack', 'gbrain-base-v2');
    await engine.setConfig('pages.segmented_storage', 'on');

    // 1. Seed a target page for links.
    await page(engine, 'people/alice', 'person', 'Alice', 'Alice fixture.');

    // 2. Import an over-bound segmented page so generation 1 is retained in page_versions.
    expect(
      (await importFromContent(engine, SHRINK_SLUG, longFence(BLOCK_MAX_BYTES + 2 * MB), {
        sourceId: 'default',
        noEmbed: true,
      })).status,
    ).toBe('imported');
    expect(
      (await engine.executeRaw<{ body_storage: string }>('SELECT body_storage FROM pages WHERE slug = $1', [SHRINK_SLUG]))[0]!.body_storage,
    ).toBe('segmented');

    // 3. Add a timeline entry absent from the shrunk inline body so retractRemovedTimelineEntries walks page_versions.
    await engine.addTimelineEntry(
      SHRINK_SLUG,
      { date: '2026-01-15', source: 'media/book', summary: 'Old historical mention', detail: 'detail' },
      { sourceId: 'default' },
    );

    // 4. Shrink the live page back to a small inline body (retaining the segmented snapshot in page_versions).
    expect(
      (await importFromContent(engine, SHRINK_SLUG, '---\ntitle: Historical Oversized\ntype: person\n---\nSmall current body.\n', {
        sourceId: 'default',
        noEmbed: true,
      })).status,
    ).toBe('imported');
    expect(
      (await engine.executeRaw<{ body_storage: string }>('SELECT body_storage FROM pages WHERE slug = $1', [SHRINK_SLUG]))[0]!.body_storage,
    ).toBe('inline');

    // 5. Add a later stale page that sits behind SHRINK_SLUG in page-id order.
    await page(engine, 'notes/after-oversized', 'note', 'After Oversized', 'Met [Alice](people/alice) today.');

    // 6. Run unmanaged extract --stale: must NOT throw; must isolate SHRINK_SLUG and finish notes/after-oversized.
    const res = await extractStaleFromDB(engine, {
      dryRun: false,
      jsonMode: true,
      quiet: true,
      catchUp: true,
      mentions: false,
    });

    expect(res.linkFailed).toBe(1);

    const stamps = await engine.executeRaw<{ slug: string; stale: boolean }>(
      `SELECT slug, links_extracted_at IS NULL AS stale FROM pages WHERE slug IN ($1, 'notes/after-oversized') ORDER BY slug`,
      [SHRINK_SLUG],
    );
    const bySlug = new Map(stamps.map(r => [r.slug, r.stale]));
    expect(bySlug.get(SHRINK_SLUG)).toBe(true);
    expect(bySlug.get('notes/after-oversized')).toBe(false);

    const afterLinks = await engine.getLinks('notes/after-oversized');
    expect(afterLinks.some(l => l.to_slug === 'people/alice')).toBe(true);
  }, 600_000);
});
