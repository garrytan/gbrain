/**
 * BrainEngine parity: `gbrain import <dir> --no-embed`. A markdown directory (new, then unchanged), a registered folder
 * source, and an unchanged image re-import, run through the production callers (runImport, importImageFile).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every engine arm (PGLite always; Postgres with DATABASE_URL) the import returns the same counts and
 *    leaves the same pages, tags, aliases and chunks, and no file ends as a failure.
 *  - Seam: none; ids, timestamps and the temp directory are left out of the compared answer.
 */
import { afterAll, describe, expect } from 'bun:test';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSource, parityArms, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { runImport } from '../../src/commands/import.ts';
import { importImageFile } from '../../src/core/import-file.ts';

const { parityTest } = parityArms(testBackends());

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const roots: string[] = [];
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

function markdownDir(): string {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-import-command-'));
  roots.push(root);
  mkdirSync(join(root, 'people'), { recursive: true });
  mkdirSync(join(root, 'notes'), { recursive: true });
  writeFileSync(join(root, 'people', 'alice-example.md'),
    '---\ntype: person\ntitle: Alice Example\ntags: [founder, advisor]\naliases: [Ally Example]\n---\n# Alice Example\n\nAlice Example founded Widgets Inc with [[notes/widgets]].\n\n## Work\n\nShe advises on sprockets and gears.\n');
  writeFileSync(join(root, 'notes', 'widgets.md'),
    '---\ntype: note\ntitle: Widgets\ntags: [company]\n---\n# Widgets\n\nWidgets Inc makes sprockets. Alice Example is the founder.\n');
  return root;
}

/** What an import left behind, without ids, timestamps or the temp directory. */
async function stored(engine: BrainEngine) {
  const pages = (await engine.listPages({ limit: 100 })).sort((a, b) => a.slug.localeCompare(b.slug));
  const out: unknown[] = [];
  for (const page of pages) {
    const chunks = await engine.getChunks(page.slug);
    out.push({
      slug: page.slug, type: page.type, title: page.title, source_path: page.source_path ?? null, compiled_truth: page.compiled_truth,
      tags: (await engine.getTags(page.slug)).sort(), chunks: chunks.map((c) => ({ index: c.chunk_index, text: c.chunk_text })),
    });
  }
  return out;
}

const count = (r: { imported: number; skipped: number; errors: number; chunksCreated: number; failures: unknown[] }) =>
  ({ imported: r.imported, skipped: r.skipped, errors: r.errors, chunksCreated: r.chunksCreated, failures: r.failures });

/** The same directory imported twice. */
async function markdownScenario(engine: BrainEngine) {
  const dir = markdownDir();
  const run = () => runImport(engine, [dir, '--no-embed', '--json']);
  const first = count(await run());
  const again = count(await run());
  expect(first).toEqual({ imported: 2, skipped: 0, errors: 0, chunksCreated: first.chunksCreated, failures: [] });
  expect(again).toEqual({ imported: 0, skipped: 2, errors: 0, chunksCreated: 0, failures: [] });
  return { first, again, pages: await stored(engine) };
}

/**
 * A registered folder source: imported, a body changed, a file moved, then imported again. The first clean run stamps the
 * source's last sync (readSourceRow, markSourceSynced); the second rewrites a changed page and moves another's file path
 * (the origin guard, the alias and chunk writes).
 */
async function folderScenario(engine: BrainEngine, backend: ParityBackend) {
  const dir = markdownDir();
  await createSource(engine, backend, 'folder', {}, dir);
  const run = () => runImport(engine, [dir, '--no-embed', '--json', '--source', 'folder']);
  const first = count(await run());
  writeFileSync(join(dir, 'notes', 'widgets.md'), '---\ntype: note\ntitle: Widgets\ntags: [company, gears]\n---\n# Widgets\n\nWidgets Inc makes sprockets and gears.\n');
  renameSync(join(dir, 'people', 'alice-example.md'), join(dir, 'people', 'alice-moved.md'));
  const changed = count(await run());
  expect(first).toEqual({ imported: 2, skipped: 0, errors: 0, chunksCreated: first.chunksCreated, failures: [] });
  expect({ errors: changed.errors, failures: changed.failures }).toEqual({ errors: 0, failures: [] });
  const source = await engine.getSource('folder');
  expect(source?.last_sync_at).not.toBeNull();
  return { first, changed, pages: await stored(engine) };
}

/** An image imported, then imported again unchanged: the second is skipped. */
async function imageScenario(engine: BrainEngine) {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-import-image-'));
  roots.push(dir);
  mkdirSync(join(dir, 'images'), { recursive: true });
  const file = join(dir, 'images', 'sealed-example.png');
  writeFileSync(file, PNG);
  const run = () => importImageFile(engine, file, 'images/sealed-example.png', { noEmbed: true });
  const first = await run();
  const again = await run();
  const answer = { first: first.status, again: again.status, error: again.error ?? null };
  expect(answer).toEqual({ first: 'imported', again: 'skipped', error: null });
  return answer;
}

describe('engine parity: gbrain import ', () => {
  parityTest('a markdown directory imports, then re-imports unchanged, with the same pages, tags and chunks', {
    methods: ['listPages', 'getChunks', 'getTags'], timeout: 180_000,
  }, (engine) => markdownScenario(engine));

  parityTest('a registered folder source imports, then re-imports a changed body and a moved file, and stamps its last sync', {
    methods: ['listPages', 'getSource'], timeout: 180_000,
  }, (engine, backend) => folderScenario(engine, backend));

  parityTest('an unchanged image re-import is skipped without a refusal', {
    methods: ['getPage'], timeout: 120_000,
  }, async (engine) => {
    const answer = await imageScenario(engine);
    await engine.getPage('images/sealed-example.png');
    return answer;
  });
});
