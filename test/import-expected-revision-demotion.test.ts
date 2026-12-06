/**
 * An import that names the page revision it expects (expectedBaseRevision) and turns a segmented page back into an
 * inline one.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the import writes when the stored page still has the expected revision, even though its own demotion of
 *    the segmented body changes that revision inside the same transaction; it refuses when another write changed it.
 *  - Regression: the expected revision was handed to the page write after the demotion had already moved the revision,
 *    so a short update of a segmented page (a capture webhook update, for example) refused itself with revision_conflict.
 *  - Why existing coverage misses it: no test imports with an expected revision over a segmented page.
 *  - Seam: importFromContent on a real PGLite brain, with segmented storage switched on for the first import only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';

const SLUG = 'logs/widget-example';

function longLog(): string {
  const day = (d: number) => [`## Day ${d}`, '', ...Array.from({ length: 120 }, (_, i) => `- ${d}.${i} alice-example asked acme-example about the widget plan`), ''].join('\n');
  return `---\ntitle: Widget log\ntype: note\n---\n${Array.from({ length: 240 }, (_, d) => day(d)).join('\n')}\n`;
}
const SHORT = '---\ntitle: Widget log\ntype: note\n---\nThe widget log, summarized.\n';

describe('an import with an expected revision over a segmented page', () => {
  let engine: BrainEngine;
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite' } as never);
    await engine.initSchema();
  });
  afterAll(async () => { await engine.disconnect(); });

  async function segmentedPage(): Promise<string> {
    await engine.setConfig('pages.segmented_storage', 'on');
    await importFromContent(engine, SLUG, longLog(), { sourceId: 'default', noEmbed: true });
    await engine.setConfig('pages.segmented_storage', 'off');
    const [row] = await engine.executeRaw<{ body_storage: string }>('SELECT body_storage FROM pages WHERE source_id=$1 AND slug=$2', ['default', SLUG]);
    expect(row?.body_storage).toBe('segmented');
    return (await engine.readPageSnapshot(SLUG, { sourceId: 'default', includeDeleted: true }))!.revision;
  }

  test('writes the short body when the page still has the expected revision', async () => {
    const revision = await segmentedPage();
    const outcome = await importFromContent(engine, SLUG, SHORT, { sourceId: 'default', noEmbed: true, expectedBaseRevision: revision })
      .then(r => ({ status: r.status }), e => ({ code: (e as { code?: string }).code }));
    const page = await engine.getPage(SLUG, { sourceId: 'default' } as never);
    expect({ outcome, text: page?.compiled_truth.trim() }).toEqual({ outcome: { status: 'imported' }, text: 'The widget log, summarized.' });
  }, 120_000);

  test('refuses with revision_conflict when another write changed the page', async () => {
    const revision = await segmentedPage();
    await importFromContent(engine, SLUG, longLog().replace('## Day 3', '## Day three'), { sourceId: 'default', noEmbed: true });
    const outcome = await importFromContent(engine, SLUG, SHORT, { sourceId: 'default', noEmbed: true, expectedBaseRevision: revision })
      .then(r => ({ status: r.status }), e => ({ code: (e as { code?: string }).code }));
    expect(outcome).toEqual({ code: 'revision_conflict' });
  }, 120_000);
});
