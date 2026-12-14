/**
 * BrainEngine parity: `gbrain import <dir> --no-embed` on a Rust brain. A markdown directory (new, then unchanged), and
 * an unchanged image re-import, run through the production callers (runImport, importImageFile).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every engine arm (PGLite always; Postgres with DATABASE_URL; the Rust arm with GBRAIN_TEST_RUST_ARM=1)
 *    the import returns the same counts and leaves the same pages, tags, aliases and chunks, and no file ends as a
 *    failure on SQL engines. Rust must stop on exactly the current listed member/capability for each scenario; a different
 *    refusal fails. This is a loss inventory, not proof the whole Rust import is served.
 *  - Regression: serving a former stop must expose the next real typed refusal, not silently admit raw SQL or accept
 *    an arbitrary failure. SQL arms still run the complete scenario and check the unchanged import results.
 *  - Why existing coverage misses it: the parity cases accept a typed refusal as an outcome, and test/rust-cli-parity
 *    reports its setup without comparing it.
 *  - Seam: none. A Rust-engine stand-in (test/helpers/rust-stand-in.ts) over PGLite runs the same scenario without the
 *    addon; ids, timestamps and the temp directory are left out of the compared answer.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSource, parityArms, type ParityBackend } from './harness.ts';
import { chunk, installChunks } from './chunk-fixtures.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { rustStandIn } from '../helpers/rust-stand-in.ts';
import { resetPgliteState } from '../helpers/reset-pglite.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { runImport } from '../../src/commands/import.ts';
import { importImageFile } from '../../src/core/import-file.ts';
import { capabilityMissing, isCapabilityMissing } from '../../src/core/rust-engine/errors.ts';
import { RUST_ENGINE_MEMBERS } from '../../src/core/rust-engine/members.ts';
import type { Capability } from '../../src/core/engine-capabilities.ts';

const { parityTest } = parityArms(testBackends());

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
/**
 * The members this import still stops on when the engine is the Rust one: each landing part removes the stops it serves
 * and leaves the list at what is left, ending empty. A stop outside the list, or a listed stop no scenario reaches any
 * more, fails the file. Serving readLedgerSource exposed writePageAliases -> writeDerivedAliases -> replaceDerivedAliases
 * (pages), which has no Rust StoreMember. The image still reaches writeTextProjectionSeal. These are existing typed
 * refusals, not newly served imports; update each stop only after tracing its actual production caller.
 */
const KNOWN_STOPS = ['replaceDerivedAliases', 'writeTextProjectionSeal'] as const;
type ImportStop = (typeof KNOWN_STOPS)[number];
const stopOf = (text: string): string | null => /does not support (\w+) yet/.exec(text)?.[1] ?? null;
/** A typed refusal of a listed stop stays typed (the Rust arm counts it as the case's stop); any other refusal is a failure. */
function refusalOrFailure(error: unknown, what: string, expectedStop: ImportStop): unknown {
  if (!isCapabilityMissing(error)) return error;
  const stop = stopOf((error as Error).message);
  return stop === expectedStop && error.reason === RUST_ENGINE_MEMBERS[expectedStop]
    && error.detail === capabilityMissing(RUST_ENGINE_MEMBERS[expectedStop] as Capability, expectedStop).detail
    ? error : new Error(`${what} refused: ${(error as Error).message}`);
}
/** A file the import recorded as failed because of a listed stop is that stop, thrown as the typed refusal. */
function throwListedStop(failures: Array<{ error: string }>, expectedStop: ImportStop): void {
  const stops = failures.map((f) => stopOf(f.error));
  const stop = stops[0];
  if (stop === expectedStop && stops.every((s) => s === stop)
    && failures.every(f => f.error.includes(`(it needs the ${RUST_ENGINE_MEMBERS[expectedStop]} capability)`))) {
    throw capabilityMissing(RUST_ENGINE_MEMBERS[expectedStop] as Capability, stop);
  }
}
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

/** SQL imports twice; Rust stops only at its unserved derived-alias write. */
async function markdownScenario(engine: BrainEngine) {
  const dir = markdownDir();
  const run = async () => {
    try { return await runImport(engine, [dir, '--no-embed', '--json']); }
    catch (error) { throw refusalOrFailure(error, 'import', 'replaceDerivedAliases'); }
  };
  const first = count(await run());
  throwListedStop(first.failures as Array<{ error: string }>, 'replaceDerivedAliases');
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
async function folderScenario(engine: BrainEngine, backend: ParityBackend, setup: BrainEngine = engine) {
  const dir = markdownDir();
  await createSource(setup, backend, 'folder', {}, dir);
  const run = async () => {
    try { return await runImport(engine, [dir, '--no-embed', '--json', '--source', 'folder']); }
    catch (error) { throw refusalOrFailure(error, 'folder import', 'replaceDerivedAliases'); }
  };
  const first = count(await run());
  throwListedStop(first.failures as Array<{ error: string }>, 'replaceDerivedAliases');
  writeFileSync(join(dir, 'notes', 'widgets.md'), '---\ntype: note\ntitle: Widgets\ntags: [company, gears]\n---\n# Widgets\n\nWidgets Inc makes sprockets and gears.\n');
  renameSync(join(dir, 'people', 'alice-example.md'), join(dir, 'people', 'alice-moved.md'));
  const changed = count(await run());
  throwListedStop(changed.failures as Array<{ error: string }>, 'replaceDerivedAliases');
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
  const run = async () => {
    try { return await importImageFile(engine, file, 'images/sealed-example.png', { noEmbed: true }); }
    catch (error) { throw refusalOrFailure(error, 'image import', 'writeTextProjectionSeal'); }
  };
  const first = await run();
  throwListedStop(first.error ? [{ error: first.error }] : [], 'writeTextProjectionSeal');
  const again = await run();
  const answer = { first: first.status, again: again.status, error: again.error ?? null };
  expect(answer).toEqual({ first: 'imported', again: 'skipped', error: null });
  return answer;
}

describe('engine parity: gbrain import completes on SQL or reaches its exact Rust stop', () => {
  parityTest('a markdown directory imports, then re-imports unchanged, with the same pages, tags and chunks', {
    methods: ['listPages', 'getChunks', 'getTags'], timeout: 180_000,
  }, (engine) => markdownScenario(engine));

  // The import above stops the Rust arm at its first derived-alias write, before it reads anything back. This case
  // stores a page and its tags and chunks with members every arm serves, then reads them through the same helper.
  parityTest('a stored page reads back through the list, chunk and tag reads the import report is built from', {
    methods: ['putPage', 'addTag', 'sealChunks', 'listPages', 'getChunks', 'getTags'],
  }, async (engine) => {
    await engine.putPage('notes/widgets', { type: 'note', title: 'Widgets', compiled_truth: 'Widgets Inc makes sprockets.', timeline: '' });
    await engine.addTag('notes/widgets', 'company');
    await installChunks(engine, 'notes/widgets', [chunk(0, 'Widgets Inc makes sprockets.')]);
    const pages = await stored(engine);
    expect(pages).toHaveLength(1);
    return pages;
  });

  parityTest('a registered folder source imports, then re-imports a changed body and a moved file, and stamps its last sync', {
    methods: ['listPages'], timeout: 180_000,
  }, (engine, backend) => folderScenario(engine, backend));

  parityTest('an unchanged image re-import is skipped without a refusal', {
    methods: ['writeTextProjectionSeal'], timeout: 120_000,
  }, async (engine) => {
    const answer = await imageScenario(engine);
    await engine.getPage('images/sealed-example.png');
    return answer;
  });
});

describe('Rust-engine stand-in: the same import over PGLite ends in no refusal but the listed stops', () => {
  let plain: PGLiteEngine;
  let standIn: PGLiteEngine;
  const reached = new Set<string>();
  beforeAll(async () => {
    plain = new PGLiteEngine();
    await plain.connect({});
    await plain.initSchema();
    standIn = new PGLiteEngine();
    await standIn.connect({});
    await standIn.initSchema();
  }, 180_000);
  afterAll(async () => { await plain.disconnect(); await standIn.disconnect(); });

  /** The stand-in's run beside PGLite's: equal answers and no refusal, or a stop on a listed member and nothing else. */
  async function compare<T>(run: (engine: BrainEngine, setup: BrainEngine) => Promise<T>, expectedStop: ImportStop) {
    await resetPgliteState(plain);
    await resetPgliteState(standIn);
    const refused: string[] = [];
    const reference = await run(plain, plain);
    const outcome = await run(rustStandIn(standIn, refused), standIn).then((answer) => ({ answer }), (error: unknown) => ({ error }));
    const members = [...new Set(refused.map((entry) => entry.split(' ')[0]!))];
    for (const member of members) reached.add(member);
    if ('error' in outcome) {
      expect(members).toEqual([expectedStop]);
      expect(isCapabilityMissing(outcome.error)).toBe(true);
      const expected = capabilityMissing(RUST_ENGINE_MEMBERS[expectedStop] as Capability, expectedStop);
      expect(outcome.error).toMatchObject({ code: expected.code, message: expected.message, reason: expected.reason, detail: expected.detail });
      return;
    }
    expect({ refused }).toEqual({ refused: [] });
    expect(outcome.answer).toEqual(reference);
  }

  test('markdown import: the stand-in answers what PGLite answers, or stops on a listed member', () => compare((engine) => markdownScenario(engine), 'replaceDerivedAliases'), 180_000);
  test('folder source: the stand-in answers what PGLite answers, or stops on a listed member', () => compare((engine, setup) => folderScenario(engine, 'pglite', setup), 'replaceDerivedAliases'), 180_000);
  test('unchanged image re-import: the stand-in skips it, or stops on a listed member', () => compare((engine) => imageScenario(engine), 'writeTextProjectionSeal'), 120_000);
  test('the listed stops are exactly the members the three imports stop on', () => {
    expect([...reached].sort()).toEqual([...KNOWN_STOPS].sort());
  });
});
