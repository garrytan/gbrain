/**
 * Protects: an unchanged segmented body does not pay a per-page segment sweep after its write commits (on a managed brain each
 * sweep is a coordinated write, so a sync of an unchanged source cost one transaction per page).
 * Fails when: afterCommit sweeps a page whose write closed no occurrence and staged no manifest row.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { parseMarkdown } from '../../src/core/markdown.ts';
import { readPageBodyPolicy } from '../../src/core/page-body/limits.ts';
import { segmentedPageRow } from '../helpers/segmented-page-checks.ts';
import { stageSegmentedImport } from '../../src/core/persistence/segmented-apply.ts';

const section = (tag: string) => `## Section ${tag}\n\n` + `Paragraph about widgets and gadgets ${tag}. `.repeat(400) + '\n\n';
const page = (body: string) => `---\ntitle: Sweep probe\ntype: note\n---\n\n${body}`;

describe('post-commit segment sweep', () => {
  let engine: BrainEngine;
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await engine.setConfig('pages.segmented_storage', 'on');
  }, 120_000);
  afterAll(async () => { await engine.disconnect(); });

  async function sweepsFor(slug: string, content: string): Promise<number> {
    const parsed = parseMarkdown(content, `${slug}.md`);
    const staged = await stageSegmentedImport(engine, { slug, sourceId: 'default', existing: await engine.getPage(slug, { sourceId: 'default' }),
      page: { title: parsed.title, type: parsed.type, compiled_truth: parsed.compiled_truth, timeline: parsed.timeline, frontmatter: parsed.frontmatter, tags: parsed.tags },
      policy: await readPageBodyPolicy(engine), chunking: { quarantined: false, corpusGeneration: null, tier: 'none' }, baseRevision: null });
    await engine.transaction(tx => staged.apply(tx, { type: parsed.type, title: parsed.title, frontmatter: parsed.frontmatter, page_kind: 'markdown' },
      { mode: 'none', corpusGeneration: null }));
    let sweeps = 0;
    const original = engine.sweepSegments.bind(engine);
    engine.sweepSegments = (opts) => { sweeps++; return original(opts); };
    try { await staged.afterCommit(engine); } finally { engine.sweepSegments = original; }
    return sweeps;
  }

  test('an unchanged body skips the sweep and a changed body still runs it', async () => {
    const slug = 'notes/sweep-probe';
    const body = Array.from({ length: 120 }, (_, i) => section(`s${i}`)).join('').trimEnd() + '\n';
    await importFromContent(engine, slug, page(body), { sourceId: 'default', noEmbed: true });
    expect((await segmentedPageRow(engine, slug)).body_storage).toBe('segmented');
    const unchanged = await sweepsFor(slug, page(body));
    const changed = await sweepsFor(slug, page(body + section('d')));
    expect({ unchanged, changed }).toEqual({ unchanged: 0, changed: 1 });
  }, 120_000);
});
