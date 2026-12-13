/**
 * The native timeline writes and the transaction retry keys refuse an argument they cannot read, instead of reading a
 * different one or panicking.
 *
 * Protects: a page id that is not a whole number (42.75, NaN, an infinity, a value past 2^53) given to removeTimelineRows,
 * updateTimelineDetails, insertCanonicalTimelineRows, readTimelineVersionBody or rewriteTimelineRow refuses
 * `invalid_argument` and changes nothing, rather than being cut to 42 and changing page 42; a retry key that is not
 * lowercase hex (multibyte text, odd length, empty, uppercase, a sign) refuses `invalid_argument` at beginTransaction
 * rather than ending in `internal_error` with a diagnostic id.
 * Regression it catches: `page_id as i64` in gbrain-napi families/timeline_queries.rs and a byte slice of a UTF-8 string in
 * families/transactions.rs `hex_key`.
 * Not covered elsewhere: the Rust unit tests in those two files prove the converters; this file goes through the real
 * addon, which is the boundary a caller crosses.
 *
 * Needs the addon `bun run rust:build` writes and skips without it (GBRAIN_TEST_REQUIRE_RUST_ADDON=1 or
 * GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes a missing addon an error). Runs on no SQL arm: the addon is the subject.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRustAddon, type RustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';

const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && (process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1' || process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1')) {
  throw new Error(`a Rust addon is required here but ${BUILT} does not exist; run bun run rust:build`);
}
const withAddon = test.skipIf(!HAVE_ADDON);

const dirs: string[] = [];
const engines: RustEngine[] = [];
afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.disconnect();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Failure = Error & { code?: string; diagnosticId?: string };
const failure = (run: () => Promise<unknown>): Promise<Failure | null> => run().then(() => null, (e: unknown) => e as Failure);

async function open(): Promise<{ addon: RustAddon; engine: RustEngine; native: Record<string, (...args: unknown[]) => Promise<any>> }> {
  const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-native-args-'));
  dirs.push(dir);
  const engine = openRustEngine({ addon, databasePath: dir });
  await engine.connect({ engine: 'pglite', database_path: dir } as never);
  engines.push(engine);
  const { brain } = await engine.storeFor('test');
  return { addon, engine, native: brain as never };
}

const PAGE_IDS = [0.75, 41.5, -0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 2 ** 53, 2 ** 63];

describe('a page id that is not a whole number reaches no page', () => {
  withAddon('removeTimelineRows, updateTimelineDetails and insertCanonicalTimelineRows refuse invalid_argument and change nothing', async () => {
    const { engine, native } = await open();
    const page = await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'A person.', timeline: '' });
    await engine.addTimelineEntry('people/alice-example', { date: '2026-07-01', source: 'diary', summary: 'ordinary', detail: 'old' });
    const [stored] = await engine.getTimeline('people/alice-example');
    const id = Number(page.id);
    const row = { id: Number(stored!.id), date: '2026-07-01', source: 'diary', summary: 'ordinary', detail: 'old', removed: true };
    const snapshot = async () => (await engine.getTimeline('people/alice-example')).map(r => [r.date, r.summary, r.detail]);
    const before = await snapshot();

    // The cut of the fraction is the page the id names today: this page.
    const fractions = [id + 0.75, id + 0.5, id + 0.999];
    for (const pageId of [...fractions, ...PAGE_IDS]) {
      const calls: Array<[string, () => Promise<unknown>]> = [
        ['removeTimelineRows', () => native.removeTimelineRows!(pageId, [row])],
        ['updateTimelineDetails', () => native.updateTimelineDetails!(pageId, [{ id: row.id, detail: 'old', next: 'new' }])],
        ['insertCanonicalTimelineRows', () => native.insertCanonicalTimelineRows!(pageId, [{ date: '2026-08-01', source: 'diary', summary: 'smuggled', detail: '' }])],
      ];
      for (const [member, run] of calls) {
        const error = await failure(run);
        expect({ member, pageId, code: error?.code }).toEqual({ member, pageId, code: 'invalid_argument' });
      }
      expect(await snapshot()).toEqual(before);
    }

    // The whole number still works: the id, as a number.
    expect(await native.removeTimelineRows!(id, [row])).toEqual([{ date: '2026-07-01', removed: true }]);
    expect(await snapshot()).toEqual([]);
  }, 60_000);

  withAddon('readTimelineVersionBody and rewriteTimelineRow refuse invalid_argument', async () => {
    const { native } = await open();
    for (const pageId of [42.75, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
      const read = await failure(() => native.readTimelineVersionBody!(pageId, 1));
      const version = await failure(() => native.readTimelineVersionBody!(1, pageId));
      const rewrite = await failure(() => native.rewriteTimelineRow!(pageId, { id: 1, source: 'diary', summary: 's', detail: '' }));
      expect({ pageId, read: read?.code, version: version?.code, rewrite: rewrite?.code })
        .toEqual({ pageId, read: 'invalid_argument', version: 'invalid_argument', rewrite: 'invalid_argument' });
    }
  }, 60_000);
});

describe('a retry key that is not lowercase hex refuses at beginTransaction', () => {
  withAddon('multibyte, odd, empty, uppercase and signed keys refuse invalid_argument, never internal_error', async () => {
    const { addon, native } = await open();
    const { Pool, Brain } = addon as unknown as { Pool: new (n: number) => { shutdown(ms: number): Promise<unknown> }; Brain: new (pool: unknown) => any };
    for (const key of ['界a', 'a界', 'é', 'aaéa', '😀😀', '', 'a', 'abc', 'zz', '+a', 'A1', '0A']) {
      const pool = new Pool(1);
      const tx = new Brain(pool);
      try {
        const error = await failure(() => tx.beginTransaction(native, false, { mode: 'optimistic', retryKeys: [key] }));
        expect({ key, code: error?.code, diagnostic: error?.diagnosticId }).toEqual({ key, code: 'invalid_argument', diagnostic: undefined });
      } finally {
        await tx.close();
        await pool.shutdown(1000);
      }
    }
  }, 60_000);

  // The keys parse before the mode check, so on a brain without the multi-user switch a good key reaches that check
  // (invalid_state) and a bad one never does.
  withAddon('a lowercase hex key passes the parse and meets the mode check next', async () => {
    const { addon, native } = await open();
    const { Pool, Brain } = addon as unknown as { Pool: new (n: number) => { shutdown(ms: number): Promise<unknown> }; Brain: new (pool: unknown) => any };
    const pool = new Pool(1);
    const tx = new Brain(pool);
    try {
      const error = await failure(() => tx.beginTransaction(native, false, { mode: 'optimistic', retryKeys: ['00ff10ab'] }));
      expect(error?.code).toBe('invalid_state');
    } finally {
      await tx.close();
      await pool.shutdown(1000);
    }
  }, 60_000);
});

describe('a backfill window bound that is not a whole number reaches no id window', () => {
  // The neighbour of the timeline page ids above: searchVectorBackfillBatch took napi i64, which cuts 0.5 to 0 and
  // reads NaN as 0, so a direct addon call scanned a window its caller never named.
  withAddon('searchVectorBackfillBatch refuses invalid_argument for a fraction, a non-number, a value past 2^53 or a negative bound', async () => {
    const { native } = await open();
    for (const bad of [0.5, 49_999.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 2 ** 53, -1, -0.5]) {
      for (const target of ['pages', 'chunks']) {
        const cursor = await failure(() => native.searchVectorBackfillBatch!(target, bad, 50_000));
        const end = await failure(() => native.searchVectorBackfillBatch!(target, 0, bad));
        expect({ target, bad, cursor: cursor?.code, end: end?.code }).toEqual({ target, bad, cursor: 'invalid_argument', end: 'invalid_argument' });
      }
    }
    // Whole bounds still work, as numbers.
    // Since D6 a batch also carries the window's pages with their raw timelines (always empty for chunks; empty here).
    for (const target of ['pages', 'chunks']) expect(await native.searchVectorBackfillBatch!(target, 0, 50_000)).toEqual({ hi: 0, n: 0, last: 0, pages: [] });
  }, 60_000);
});
