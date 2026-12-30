/**
 * On a managed brain, `gbrain extract all` names the pages whose link extraction failed, and an `extract --stale` whose
 * breaker stopped a source exits 1.
 *
 * Protects:
 *  - `extract all` names the failed pages, in the text and in --json; before, it dropped them and printed only
 *    "Done: ... from N pages", while the same loss on an unmanaged brain ends in `extract_write_lost`;
 *  - an unscoped `extract --stale` whose breaker stopped a source, because most of its pages failed, exits 1; before,
 *    it printed "Source ... stopped" and exited 0, so a cron saw a clean run over a source where nothing was derived;
 *  - a single failed page keeps exit 0 (#7357: reported by code, left stale, every other page done), and so does a run
 *    where every page derives.
 * The failure is injected by wrapping the engine's transaction, as test/pathological/a1-links-extract.test.ts does.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { runExtract } from '../src/commands/extract.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const TARGET = 'notes/target-example';
const PAGES = Array.from({ length: 8 }, (_, i) => `notes/p-${String(i + 1).padStart(2, '0')}`);
const BAD = 'notes/p-03';

beforeEach(() => { _resetCliExitVerdictForTests(); });
afterEach(() => { _resetCliExitVerdictForTests(); process.exitCode = 0; });

async function seed(engine: BrainEngine): Promise<void> {
  await engine.setConfig('mentions.auto_link', 'false');
  await engine.putPage(TARGET, { type: 'note', title: 'Target', compiled_truth: 'The target.' }, { sourceId: 'default' });
  for (const slug of PAGES) await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `See [[${TARGET}]].` }, { sourceId: 'default' });
}

/** The outermost transactions' replaceDerivedLinks throws for the listed slugs. */
function failDerive(engine: BrainEngine, slugs: Set<string>): () => void {
  const original = engine.transaction;
  engine.transaction = (async function (this: BrainEngine, fn: (tx: BrainEngine) => Promise<unknown>, opts?: unknown) {
    if (this !== engine) return original.call(this, fn, opts as never);
    return original.call(engine, async (tx: BrainEngine) => {
      const real = tx.replaceDerivedLinks;
      tx.replaceDerivedLinks = (async (origin: { slug: string }, ...rest: unknown[]) => {
        if (slugs.has(origin.slug)) throw Object.assign(new Error('value too long for type character varying(64)'), { code: '22001' });
        return (real as (...a: unknown[]) => Promise<unknown>).call(tx, origin, ...rest);
      }) as BrainEngine['replaceDerivedLinks'];
      try { return await fn(tx); } finally { delete (tx as { replaceDerivedLinks?: unknown }).replaceDerivedLinks; }
    }, opts as never);
  }) as BrainEngine['transaction'];
  return () => { engine.transaction = original; };
}

async function cli(engine: BrainEngine, args: string[]): Promise<{ text: string; exit: number }> {
  const lines: string[] = [];
  const log = console.log;
  const error = console.error;
  console.log = (...values: unknown[]) => { lines.push(values.join(' ')); };
  console.error = (...values: unknown[]) => { lines.push(values.join(' ')); };
  _resetCliExitVerdictForTests();
  try {
    await runExtract(engine, args);
    return { text: lines.join('\n'), exit: currentExitCode() };
  } finally {
    console.log = log;
    console.error = error;
  }
}

for (const backend of testBackends()) {
const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
describe(`extract on a managed brain: failed pages are reported [${backend}]`, () => {
  test('extract all names the failed page; the other pages derive', async () => {
    await managedBrain(async ({ engine }) => {
      const restore = failDerive(engine, new Set([BAD]));
      try {
        const run = await cli(engine, ['all']);
        expect(run.text).toContain(`default:${BAD}`);
        expect(run.text).toContain('1 page(s) failed link extraction');
        expect(run.exit).toBe(0);
      } finally { restore(); }
      const [row] = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM pages WHERE links_extracted_at IS NOT NULL');
      expect(row!.n).toBe(PAGES.length);
    }, { databaseUrl, setup: ({ engine }) => seed(engine) });
  }, 120_000);

  test('extract all --json carries the failed page', async () => {
    await managedBrain(async ({ engine }) => {
      const restore = failDerive(engine, new Set([BAD]));
      try {
        const run = await cli(engine, ['all', '--json']);
        expect(JSON.parse(run.text.slice(run.text.indexOf('{')))).toMatchObject({ pages_failed: 1, failures: [{ slug: BAD }] });
      } finally { restore(); }
    }, { databaseUrl, setup: ({ engine }) => seed(engine) });
  }, 120_000);

  test('extract --stale names one failed page and exits 0', async () => {
    await managedBrain(async ({ engine }) => {
      const restore = failDerive(engine, new Set([BAD]));
      try {
        const run = await cli(engine, ['--stale']);
        expect(run.text).toContain(`default:${BAD}`);
        expect(run.exit).toBe(0);
      } finally { restore(); }
    }, { databaseUrl, setup: ({ engine }) => seed(engine) });
  }, 120_000);

  test('an unscoped extract --stale exits 1 when its breaker stopped a source', async () => {
    await managedBrain(async ({ engine }) => {
      const restore = failDerive(engine, new Set(PAGES));
      try {
        const run = await cli(engine, ['--stale']);
        expect(run.text).toContain('Source default stopped (item_failures_systemic');
        expect(run.exit).toBe(1);
      } finally { restore(); }
    }, { databaseUrl, setup: ({ engine }) => seed(engine) });
  }, 120_000);

  test('a run where every page derives exits 0', async () => {
    await managedBrain(async ({ engine }) => {
      expect((await cli(engine, ['all'])).exit).toBe(0);
      expect((await cli(engine, ['--stale'])).exit).toBe(0);
    }, { databaseUrl, setup: ({ engine }) => seed(engine) });
  }, 120_000);
});
}
