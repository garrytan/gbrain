/**
 * BrainEngine parity: `gbrain import <dir> --no-embed` on a Rust brain. A markdown directory (new, then unchanged), and
 * an unchanged image re-import, run through the production callers (runImport, importImageFile).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every engine arm (PGLite always; Postgres with DATABASE_URL; the Rust arm with GBRAIN_TEST_RUST_ARM=1)
 *    the import returns the same counts and leaves the same pages, tags, aliases and chunks, and no file ends as a
 *    failure. A markdown directory is imported, imported again unchanged, and imported again after one file's body
 *    changed; the Rust arm must serve every one of them, with no typed refusal.
 *  - Regression: an import on a Rust brain stopped on the first import member the store did not serve
 *    (replaceDerivedAliases, then moveChunkIndexes and the others); a changed file re-imported through the chunk
 *    reuse, in-place move and keep-set paths that an unchanged one never reaches.
 *  - Why existing coverage misses it: the parity cases accept a typed refusal as an outcome unless the file pins the
 *    Rust tally, and test/rust-cli-parity reports its setup without comparing it.
 *  - Seam: none. A Rust-engine stand-in (test/helpers/rust-stand-in.ts) over PGLite runs the same scenario without the
 *    addon; ids, timestamps and the temp directory are left out of the compared answer.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSource, parityArms, rustArmTally, type ParityBackend } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { rustStandIn } from '../helpers/rust-stand-in.ts';
import { resetPgliteState } from '../helpers/reset-pglite.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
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

/** The directory imports, imports again unchanged, and the engines answer the same. */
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
 * The same markdown directory imported, one file's body and tags then changed in place, and imported again: the changed
 * file takes the chunk reuse read, the in-place chunk move or keep-set delete, the derived alias replace and the text
 * seal that an unchanged file never reaches; the other file is skipped.
 */
async function modifiedReimportScenario(engine: BrainEngine) {
  const dir = markdownDir();
  const run = () => runImport(engine, [dir, '--no-embed', '--json']);
  const first = count(await run());
  writeFileSync(join(dir, 'people', 'alice-example.md'),
    '---\ntype: person\ntitle: Alice Example\ntags: [founder, advisor, mentor]\naliases: [Ally Example, A. Example]\n---\n# Alice Example\n\nAlice Example founded Widgets Inc with [[notes/widgets]].\n\n## Work\n\nShe advises on sprockets, gears and levers.\n\n## Talks\n\nShe speaks about small teams.\n');
  const changed = count(await run());
  const again = count(await run());
  expect(first).toEqual({ imported: 2, skipped: 0, errors: 0, chunksCreated: first.chunksCreated, failures: [] });
  expect({ imported: changed.imported, skipped: changed.skipped, errors: changed.errors, failures: changed.failures })
    .toEqual({ imported: 1, skipped: 1, errors: 0, failures: [] });
  expect(again).toEqual({ imported: 0, skipped: 2, errors: 0, chunksCreated: 0, failures: [] });
  const pages = await stored(engine);
  const alice = pages.find((p) => (p as { slug: string }).slug === 'people/alice-example') as { tags: string[]; compiled_truth: string };
  expect(alice.tags).toEqual(['advisor', 'founder', 'mentor']);
  expect(alice.compiled_truth).toContain('levers');
  return { first, changed, again, pages };
}

/**
 * A registered folder source: imported, a body changed, a file moved, then imported again. The first clean run stamps the
 * source's last sync (readSourceRow, markSourceSynced); the second rewrites a changed page and moves another's file path
 * (the origin guard, the alias and chunk writes).
 */
async function folderScenario(engine: BrainEngine, backend: ParityBackend, setup: BrainEngine = engine) {
  const dir = markdownDir();
  await createSource(setup, backend, 'folder', {}, dir);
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

describe('engine parity: gbrain import completes on every engine', () => {
  parityTest('a markdown directory imports, then re-imports unchanged, with the same pages, tags and chunks', {
    methods: ['listPages', 'getChunks', 'getTags'], timeout: 180_000,
  }, (engine) => markdownScenario(engine));

  parityTest('a markdown directory imports, then re-imports one changed file with its new body, tags, aliases and chunks', {
    methods: ['listPages', 'getChunks', 'getTags'], timeout: 180_000,
  }, (engine) => modifiedReimportScenario(engine));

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

describe('Rust-engine stand-in: the same import over PGLite reaches no refused member', () => {
  let plain: PGLiteEngine;
  let standIn: PGLiteEngine;
  beforeAll(async () => {
    plain = new PGLiteEngine();
    await plain.connect({});
    await plain.initSchema();
    standIn = new PGLiteEngine();
    await standIn.connect({});
    await standIn.initSchema();
  }, 180_000);
  afterAll(async () => { await plain.disconnect(); await standIn.disconnect(); });

  /** The stand-in's run beside PGLite's: equal answers and not one refusal. */
  async function compare<T>(run: (engine: BrainEngine, setup: BrainEngine) => Promise<T>) {
    await resetPgliteState(plain);
    await resetPgliteState(standIn);
    const refused: string[] = [];
    const reference = await run(plain, plain);
    const answer = await run(rustStandIn(standIn, refused), standIn);
    expect({ refused }).toEqual({ refused: [] });
    expect(answer).toEqual(reference);
  }

  test('markdown import: the stand-in answers what PGLite answers', () => compare((engine) => markdownScenario(engine)), 180_000);
  test('modified re-import: the stand-in answers what PGLite answers', () => compare((engine) => modifiedReimportScenario(engine)), 180_000);
  test('folder source: the stand-in answers what PGLite answers', () => compare((engine, setup) => folderScenario(engine, 'pglite', setup)), 180_000);
  test('unchanged image re-import: the stand-in skips it', () => compare((engine) => imageScenario(engine)), 120_000);
});

// An import must be served by the Rust store: a typed refusal on any import member fails here and in the cases.
test('the Rust arm compares every import case, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/import-command.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 4, refused: 0, diverged: 0 });
});
