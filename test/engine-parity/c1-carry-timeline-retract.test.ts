/**
 * C1 carry parity: a modified reimport retracts the timeline row the page text no longer produces
 * (core/timeline-extract.ts retractRemovedTimelineEntries, reached from runImport -> extractImportLinks ->
 * extractStaleFromDB).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a page imported with two dated timeline bullets, then reimported with one bullet changed and one
 *    removed, keeps exactly the rows its current text produces plus the rows no version of it produced (an
 *    enrichment row), on every arm; the import reports no failure. When the retraction step fails, the import stops
 *    with a non-zero result that names the failure, the page stays stale, and `extract --stale` run again converges to
 *    the same rows as a run that never failed.
 *  - Regression: the retraction read page_versions, the version bodies, the page's trust tier and deleted the rows
 *    through raw SQL, which the Rust engine refuses, so a modified reimport on a Rust brain stopped with
 *    `engine_capability_missing` (exit 1 over the CLI).
 *  - Why existing coverage misses it: test/timeline-reconcile-all-paths.test.ts runs on PGLite only, and the import
 *    parity cases change no timeline line.
 *  - Seam: the failure case wraps the engine so its first stored-timeline read (the retraction's first step, only
 *    called from there on this path) throws a typed refusal once.
 */
import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { runImport } from '../../src/commands/import.ts';
import { extractStaleFromDB } from '../../src/commands/extract.ts';
import { capabilityMissing } from '../../src/core/rust-engine/errors.ts';

const { parityTest } = parityArms(testBackends());
const SLUG = 'people/alice-example';
const roots: string[] = [];
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

/** Where each held-rows read came from on the Rust arm: the retraction's call is the one this file must reach. */
const heldFrom: string[] = [];

const person = (bullets: string) =>
  `---\ntype: person\ntitle: Alice Example\n---\n\nAlice is an engineer.\n\n<!-- timeline -->\n\n## Timeline\n\n${bullets}\n`;
const FIRST = person('- **2024-01-05** | Joined widget-co\n- **2024-03-01** | Spoke at a conference\n- **2024-04-02** | Moved to a new team');
const SECOND = person('- **2024-01-05** | Joined widget-co\n- **2024-03-01** | Spoke at two conferences');

function brainDir(): string {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-c1-timeline-'));
  roots.push(root);
  mkdirSync(join(root, 'people'), { recursive: true });
  writeFileSync(join(root, SLUG + '.md'), FIRST);
  return root;
}

const rows = async (engine: BrainEngine) => (await engine.listStoredTimelineRows('default', SLUG))
  .map(r => `${r.date} ${r.source} ${r.summary}`).sort();

const outcome = (r: { imported: number; skipped: number; errors: number; failures: unknown[] }) =>
  ({ imported: r.imported, skipped: r.skipped, errors: r.errors, failures: r.failures });

/** The engine, with its listHeldRows callers recorded and, while `fail.once` is set, its next stored-timeline read refused. */
function wrapped(engine: BrainEngine, fail: { once: boolean }): BrainEngine {
  return new Proxy(engine, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      if (prop === 'listStoredTimelineRows') return (...args: unknown[]) => {
        if (fail.once) { fail.once = false; return Promise.reject(capabilityMissing('timeline', 'listStoredTimelineRows (injected at the retraction)')); }
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
      if (prop === 'listHeldRows') return (...args: unknown[]) => {
        // The frame that called heldRows (trust/fence-guard.ts), with its file and line.
        const frames = (new Error().stack ?? '').split('\n');
        const guard = frames.findIndex(line => line.includes('src/core/trust/fence-guard.ts'));
        heldFrom.push((guard >= 0 ? frames[guard + 1] ?? '' : '').trim().replace(/^.*\/src\//, 'src/').replace(/\)$/, ''));
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
      return value;
    },
  });
}

async function seed(engine: BrainEngine) {
  const dir = brainDir();
  const first = outcome(await runImport(engine, [dir, '--no-embed', '--json']));
  expect(first).toEqual({ imported: 1, skipped: 0, errors: 0, failures: [] });
  await engine.addTimelineEntry(SLUG, { date: '2023-01-01', source: 'enrichment', summary: 'Mentioned in a memo' }, { sourceId: 'default' });
  const before = await rows(engine);
  writeFileSync(join(dir, SLUG + '.md'), SECOND);
  return { dir, before };
}

const AFTER = ['2023-01-01 enrichment Mentioned in a memo', '2024-01-05 markdown Joined widget-co', '2024-03-01 markdown Spoke at two conferences'];

parityTest('a modified reimport retracts the changed and removed timeline rows and keeps the enrichment row', {
  methods: ['listStoredTimelineRows'],
}, async (engine) => {
  const e = wrapped(engine, { once: false });
  const { dir, before } = await seed(e);
  const changed = outcome(await runImport(e, [dir, '--no-embed', '--json']));
  expect(changed).toEqual({ imported: 1, skipped: 0, errors: 0, failures: [] });
  const after = await rows(e);
  expect(after).toEqual(AFTER);
  return { before, changed, after };
});

parityTest('a retraction that fails stops the import with the failure named, and extract --stale converges', {
  methods: ['listStoredTimelineRows'],
}, async (engine) => {
  const fail = { once: false };
  const e = wrapped(engine, fail);
  const { dir, before } = await seed(e);
  fail.once = true;
  const stopped = await runImport(e, [dir, '--no-embed', '--json']).then(() => null, (error: unknown) =>
    ({ code: (error as { code?: string }).code, names: String((error as Error).message).includes('listStoredTimelineRows (injected at the retraction)') }));
  expect(stopped).toEqual({ code: 'engine_capability_missing', names: true });
  expect(fail.once).toBe(false);
  const window = await rows(e);
  // The file is already stored, so importing it again skips it and extracts nothing: the page stays stale.
  const reimport = outcome(await runImport(e, [dir, '--no-embed', '--json']));
  const afterReimport = await rows(e);
  // The stale sweep the import itself runs (no mention pass) picks the page up again.
  const swept = await extractStaleFromDB(e, { dryRun: false, jsonMode: false, quiet: true, catchUp: true, sourceIdFilter: 'default', mentions: false });
  const after = await rows(e);
  expect(after).toEqual(AFTER);
  return { before, stopped, window, reimport, afterReimport, swept: { pagesProcessed: swept.pagesProcessed, staleRemaining: swept.staleRemaining }, after };
});

// Both cases are served by the Rust store, and the retraction's held-rows read is reached there.
test('the Rust arm compares every case of this file, refusing none, and reaches the retraction held-rows read', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-timeline-retract.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 2, refused: 0, diverged: 0 });
  expect(heldFrom.some(line => line.includes('src/core/timeline-extract.ts'))).toBe(true);
  console.log(`[rust arm] listHeldRows reached from: ${[...new Set(heldFrom)].join(' | ')}`);
});
