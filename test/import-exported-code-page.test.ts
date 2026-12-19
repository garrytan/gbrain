/**
 * `gbrain export` writes every page as Markdown, a code page too: `<slug>.md` holding the frontmatter importCodeFile
 * built (`type: code`, `title`, `file`, `language`, tags) over the stored code, with an empty timeline sentinel after
 * code that would otherwise split.
 *
 * 1. Protects: `gbrain import` of that export stores each code page again, on a brain without managed persistence and
 *    on a managed one: page_kind `code`, the stored code byte for byte, chunks with symbol metadata, the symbol found
 *    by code-def; the Markdown file stays the page's source path (managed: its canonical file, unchanged), a second
 *    import of the same file is a no-op, and importing again repairs a page an earlier import stored as Markdown. A
 *    hand-edited file still imports as Markdown.
 * 2. Fails when: the import reads the file as Markdown, so the page comes back page_kind `markdown` with one plain
 *    chunk, no symbol and no call edge, code-def finds nothing, reindex-code (page_kind `code` only) skips it, and the
 *    code loses its last newline.
 * 3. PGLite, in process: an unmanaged brain exports; a second unmanaged brain and a managed one (managed-brain.ts)
 *    import that export. Synthetic code.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importCodeFile, importFromContent, importFromFile } from '../src/core/import-file.ts';
import { runExport } from '../src/commands/export.ts';
import { runImport } from '../src/commands/import.ts';
import { findCodeDef } from '../src/commands/code-def.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

const UTIL = `import math


def area_of_widget(radius):
    """Area of a round widget."""
    return math.pi * radius ** 2


class WidgetPlanner:
    def plan(self, count):
        return [area_of_widget(r) for r in range(count)]
`;
// A string holding a dated "## Timeline" section: export ends this page with the empty timeline sentinel, so that the
// section is not split off the code.
const RELEASE = `NOTES = """Release notes for the acme-example widgets.

## Timeline
- **2024-01-01** | Ops — first widget release

## Owners
- alice-example
"""


def release_widget(version):
    return f"widget {version}"
`;
const PAGES = [{ file: 'src/util.py', slug: 'src-util-py', text: UTIL, symbol: 'area_of_widget' },
  { file: 'tools/release.py', slug: 'tools-release-py', text: RELEASE, symbol: 'release_widget' }];

let source: PGLiteEngine;
let target: PGLiteEngine;
let outDir: string;

async function stored(engine: BrainEngine, slug: string) {
  const [page] = await engine.executeRaw<{ page_kind: string; compiled_truth: string; timeline: string; source_path: string | null; sealed: boolean }>(
    `SELECT page_kind, compiled_truth, timeline, source_path, text_projection_revision = knowledge_revision AS sealed
       FROM pages WHERE slug = $1 AND deleted_at IS NULL`, [slug]);
  const symbols = (await engine.executeRaw<{ s: string }>(`SELECT c.symbol_name AS s FROM content_chunks c JOIN pages p ON p.id = c.page_id
    WHERE p.slug = $1 AND c.symbol_name IS NOT NULL ORDER BY c.chunk_index`, [slug])).map(r => r.s);
  return { ...page, symbols };
}

async function expectCodePage(engine: BrainEngine, p: typeof PAGES[number]) {
  const page = await stored(engine, p.slug);
  expect(page).toMatchObject({ page_kind: 'code', compiled_truth: p.text, timeline: '', source_path: `${p.slug}.md`, sealed: true });
  expect(page.symbols).toContain(p.symbol);
  expect((await findCodeDef(engine, p.symbol)).map(d => [d.slug, d.language])).toEqual([[p.slug, 'python']]);
}

beforeAll(async () => {
  source = new PGLiteEngine();
  await source.connect({});
  await source.initSchema();
  target = new PGLiteEngine();
  await target.connect({});
  await target.initSchema();
  for (const p of PAGES) expect((await importCodeFile(source, p.file, p.text, { noEmbed: true })).status).toBe('imported');
  outDir = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-exported-code-')));
  await runExport(source, ['--dir', outDir]);
  expect(readFileSync(join(outDir, 'tools-release-py.md'), 'utf8').endsWith('version}"\n\n\n<!-- timeline -->\n')).toBe(true);
}, 60_000);

beforeEach(async () => { await resetPgliteState(target); });

afterAll(async () => {
  await source.disconnect();
  await target.disconnect();
  rmSync(outDir, { recursive: true, force: true });
});

test('an exported code page imports back as the code page it was', async () => {
  for (const p of PAGES) {
    expect((await importFromFile(target, join(outDir, `${p.slug}.md`), `${p.slug}.md`, { noEmbed: true })).status).toBe('imported');
    await expectCodePage(target, p);
    expect((await importFromFile(target, join(outDir, `${p.slug}.md`), `${p.slug}.md`, { noEmbed: true })).status).toBe('skipped');
  }
}, 60_000);

test('importing the export again turns a code page an earlier import stored as Markdown back into the code page', async () => {
  const p = PAGES[0]!;
  // What an import before this fix stored: the exported file read as Markdown.
  await importFromContent(target, p.slug, readFileSync(join(outDir, `${p.slug}.md`), 'utf8'), { sourcePath: `${p.slug}.md`, noEmbed: true });
  expect(await stored(target, p.slug)).toMatchObject({ page_kind: 'markdown', symbols: [] });
  expect((await importFromFile(target, join(outDir, `${p.slug}.md`), `${p.slug}.md`, { noEmbed: true })).status).toBe('imported');
  await expectCodePage(target, p);
}, 60_000);

test('a managed brain imports an exported code page as that code page and keeps the Markdown file as written', () =>
  managedBrain(async ({ engine, root }) => {
    const result = await runImport(engine, [outDir, '--no-embed', '--json']);
    expect(result.errors).toBe(0);
    for (const p of PAGES) {
      await expectCodePage(engine, p);
      expect(readFileSync(join(root, `${p.slug}.md`), 'utf8')).toBe(readFileSync(join(outDir, `${p.slug}.md`), 'utf8'));
    }
  }), 120_000);

test('a hand-edited export of a code page still imports as Markdown', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-edited-code-')));
  try {
    writeFileSync(join(dir, 'src-util-py.md'), readFileSync(join(outDir, 'src-util-py.md'), 'utf8').replace('language: python\n', 'language: python\nreviewed: true\n'));
    expect((await importFromFile(target, join(dir, 'src-util-py.md'), 'src-util-py.md', { noEmbed: true })).status).toBe('imported');
    expect(await stored(target, 'src-util-py')).toMatchObject({ page_kind: 'markdown', symbols: [] });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 60_000);
