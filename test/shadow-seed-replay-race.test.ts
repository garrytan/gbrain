/**
 * The replay of an interrupted import call (src/shadow/seed-replay.ts) when the live brain changed between the crash and
 * the resume: real PGLite primary, real Rust store (and the store's real transaction rollback), writes injected between
 * the crash and the resume.
 *
 * Protects: a replay whose store call fails on a known live-brain race (a missing parent page, a code edge naming a
 * chunk the store lacks) no longer stops the seed with `seed_import_failed` on every resume. The failed replace was one
 * transaction, so the call's committed entries stay in the store: they are counted as retained, the failed piece's rows
 * as deferred (left whole to catch-up) and the call's counters as unknown; sub-pieces that replaced before it count
 * as replayed. The intent, baseline, cursor, deferral and uncertainty are saved once, after every sub-piece settled, so a
 * second crash before that repeats the same replay to the same result. The exact inventory check before seed.json holds
 * (a seed that finishes proves it), and the store differs from the primary only in the rows catch-up must repair.
 * Regression it catches: a resume that can never finish after a crash plus a primary write; an inventory check that fails
 * on retained entries, or one weakened to pass them.
 *
 * Needs the addon `bun run rust:build` writes; skips without it (GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes that an error).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runPieceSeed, SeedStop, type PieceSeedOptions } from '../src/shadow/seed-pieces.ts';
import { readSeedProgress } from '../src/shadow/seed-progress.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import {
  fillNotes, HAVE_ADDON, nameRows, openStore, pageId, planOf, seedOpts, storeVersusPrimary, type Diff, type Store,
} from './helpers/shadow-seed-live-kit.ts';

const withAddon = test.skipIf(!HAVE_ADDON);
const SEED_ID = 'seed-replay-race';
class Crash extends Error {}

let primary: PGLiteEngine;
const dirs: string[] = [];

beforeAll(async () => {
  primary = new PGLiteEngine();
  await primary.connect({});
  await primary.initSchema();
});
afterAll(async () => { await primary.disconnect(); });
beforeEach(async () => { await resetPgliteState(primary); });
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'gbrain-seed-replay-race-'));
  dirs.push(d);
  return d;
}

const sql = (text: string, params: unknown[] = []) => primary.executeRaw(text, params);
/** Three rows to an import call; `piece` bytes per replay read piece (1 = one row per sub-piece). */
const run = (dir: string, extra: Partial<PieceSeedOptions> = {}, wrap: (s: Store) => Store = s => s) => async () => {
  const store = await openStore(dir);
  try { return await runPieceSeed(primary, wrap(store), seedOpts(dir, { seedId: SEED_ID, batchRows: 3, pieceMaxBytes: 1 << 20, ...extra })); } finally { await store.close(); }
};

/** Crashes right after the `n`th committed call of `relation`; returns that call's interval ids (the keys after `cursor_before`, up to `last_key`). */
async function crashAfter(dir: string, relation: string, n: number, extra: Partial<PieceSeedOptions> = {}): Promise<number[]> {
  const faults = { afterImport: (r: string, call: number) => { if (r === relation && call === n) throw new Crash('kill'); } };
  await expect(run(dir, { faults, ...extra })()).rejects.toBeInstanceOf(Crash);
  const read = readSeedProgress(dir, null, { keep: true });
  if (read.kind !== 'ok' || !read.progress.intent) throw new Error('no intent');
  const { cursor_before, last_key } = read.progress.intent;
  const rows = await sql(`SELECT id FROM ${relation} WHERE id > $1 AND id <= $2 ORDER BY id`, [Number(cursor_before?.[0] ?? 0), Number(last_key[0])]) as Array<{ id: number }>;
  return rows.map(r => Number(r.id));
}

/** A page the store never received (the pages piece is done), and a timeline entry of the interval moved onto it. */
async function moveEntryToLatePage(id: number): Promise<void> {
  await primary.putPage('late/new-page', { type: 'note', title: 'Late', compiled_truth: 'Created after the crash', timeline: '' });
  await sql(`UPDATE timeline_entries SET page_id = $1 WHERE id = $2`, [await pageId(primary, 'late/new-page'), id]);
}

async function diffOf(dir: string, relation: string, names?: Map<string, string>): Promise<Diff> {
  const store = await openStore(dir);
  try { return await storeVersusPrimary(primary, store, await planOf(), SEED_ID, relation, names); } finally { await store.close(); }
}

const uncertainOf = (r: Awaited<ReturnType<ReturnType<typeof run>>>, relation: string) => r.record.copy.uncertain.filter(u => u.relation === relation);

describe('a replay that meets a live-brain race', () => {
  withAddon('rows moved onto a page the store lacks: the resume finishes, the whole piece is deferred and its committed entries are retained', async () => {
    await fillNotes(primary, 6);
    const dir = tempDir();
    const ids = await crashAfter(dir, 'timeline_entries', 2);
    expect(ids).toHaveLength(3);
    await moveEntryToLatePage(ids[1]!);
    const res = await run(dir)();
    expect(existsSync(join(dir, 'seed.json'))).toBe(true);
    expect(readSeedProgress(dir, null, { keep: true }).kind).toBe('none'); // the intent went with the progress file
    expect(res.record.deferred).toEqual({ timeline_entries: { missing_parent_page: 3 } });
    expect(uncertainOf(res, 'timeline_entries')).toEqual([{ relation: 'timeline_entries', call: 2, rows: 3, outcome: 'unknown' }]);
    expect(res.record.relations.timeline_entries!.rows_read).toBe(7);
    // The store holds the old version of the moved row and nothing else differs: that row is what catch-up repairs.
    expect(await diffOf(dir, 'timeline_entries')).toEqual({ missing: [], stale: [String(ids[1])], extra: [] });
    const unverified = res.record.convergence.not_caught_up.filter(n => n.relation === 'timeline_entries');
    expect(unverified.map(n => n.kind).sort()).toEqual(['deferred', 'unverified']);
  });

  withAddon('a changed row count: a row deleted and one moved leave their old entries retained and the inventory exact', async () => {
    await fillNotes(primary, 6);
    const names = await nameRows(primary, await planOf(), 'timeline_entries');
    const dir = tempDir();
    const ids = await crashAfter(dir, 'timeline_entries', 2);
    await moveEntryToLatePage(ids[1]!);
    await sql(`DELETE FROM timeline_entries WHERE id = $1`, [ids[0]!]);
    const res = await run(dir)();
    expect(existsSync(join(dir, 'seed.json'))).toBe(true);
    expect(res.record.deferred).toEqual({ timeline_entries: { missing_parent_page: 2 } }); // the two rows the primary still holds
    expect(res.record.relations.timeline_entries!.rows_read).toBe(6);
    expect(await diffOf(dir, 'timeline_entries', names)).toEqual({ missing: [], stale: [String(ids[1])], extra: [String(ids[0])] });
  });

  withAddon('sub-pieces that replaced before the failing one count as replayed; only the failing sub-piece is deferred', async () => {
    await fillNotes(primary, 6);
    const dir = tempDir();
    const ids = await crashAfter(dir, 'timeline_entries', 2);
    await sql(`UPDATE timeline_entries SET summary = 'rewritten after the crash' WHERE id = $1`, [ids[0]!]);
    await moveEntryToLatePage(ids[1]!);
    const res = await run(dir, { pieceMaxBytes: 1 })();
    expect(existsSync(join(dir, 'seed.json'))).toBe(true);
    expect(res.record.deferred).toEqual({ timeline_entries: { missing_parent_page: 1 } });
    expect(res.record.relations.timeline_entries!.rows_read).toBe(7);
    // The first sub-piece replaced its row with the primary's new version; the third matched; only the second row is stale.
    expect(await diffOf(dir, 'timeline_entries')).toEqual({ missing: [], stale: [String(ids[1])], extra: [] });
  });

  withAddon('a second crash before the replay settles repeats the same replay and ends in the same state', async () => {
    await fillNotes(primary, 6);
    const dir = tempDir();
    const ids = await crashAfter(dir, 'timeline_entries', 2);
    await sql(`UPDATE timeline_entries SET summary = 'rewritten after the crash' WHERE id = $1`, [ids[0]!]);
    await moveEntryToLatePage(ids[1]!);
    let replays = 0;
    const second = { afterReplay: () => { if (++replays === 1) throw new Crash('second kill'); } };
    await expect(run(dir, { pieceMaxBytes: 1, faults: second })()).rejects.toBeInstanceOf(Crash);
    // Nothing of the replay was saved but its baseline: the intent is still there and no deferral was recorded.
    const mid = readSeedProgress(dir, null, { keep: true });
    expect(mid.kind === 'ok' && mid.progress.intent !== null && mid.progress.intent.replay !== undefined).toBe(true);
    expect(mid.kind === 'ok' && mid.progress.deferred).toEqual({});
    const res = await run(dir, { pieceMaxBytes: 1 })();
    expect(existsSync(join(dir, 'seed.json'))).toBe(true);
    expect(res.record.deferred).toEqual({ timeline_entries: { missing_parent_page: 1 } });
    expect(res.record.relations.timeline_entries!.rows_read).toBe(7);
    expect(await diffOf(dir, 'timeline_entries')).toEqual({ missing: [], stale: [String(ids[1])], extra: [] });
  });

  withAddon('a store that refuses the replay of rows that did not change: all N rows are retained, deferred and the inventory exact', async () => {
    await fillNotes(primary, 6);
    const dir = tempDir();
    const ids = await crashAfter(dir, 'timeline_entries', 2);
    // The store refuses the replace before it changes anything (as a rolled-back transaction leaves it).
    const refusing = (s: Store): Store => Object.create(s, {
      replaceInterval: { value: async () => { throw Object.assign(new Error('page missing'), { code: 'page_not_found' }); } },
    }) as Store;
    const res = await run(dir, {}, refusing)();
    expect(existsSync(join(dir, 'seed.json'))).toBe(true);
    expect(res.record.deferred).toEqual({ timeline_entries: { missing_parent_page: 3 } });
    expect(res.record.relations.timeline_entries!.rows_read).toBe(7);
    expect(await diffOf(dir, 'timeline_entries')).toEqual({ missing: [], stale: [], extra: [] });
    expect(ids).toHaveLength(3);
  });

  withAddon('a code edge moved onto a chunk the store lacks defers as missing_parent_chunk and the resume finishes', async () => {
    await fillNotes(primary, 4);
    for (const n of [0, 1, 2, 3]) await primary.upsertChunks(`notes/note-00${n}`, [{ chunk_index: 0, chunk_text: `chunk ${n}`, chunk_source: 'compiled_truth' }]);
    const chunkOf = async (slug: string) => Number((await sql(`SELECT c.id FROM content_chunks c JOIN pages p ON p.id = c.page_id WHERE p.slug = $1`, [slug]) as Array<{ id: number }>)[0]!.id);
    const chunks = [await chunkOf('notes/note-000'), await chunkOf('notes/note-001'), await chunkOf('notes/note-002'), await chunkOf('notes/note-003')];
    for (let i = 0; i < 4; i++) {
      await sql(`INSERT INTO code_edges_chunk (from_chunk_id, to_chunk_id, from_symbol_qualified, to_symbol_qualified, edge_type, source_id)
        VALUES ($1, $2, $3, $4, 'calls', 'default')`, [chunks[i]!, chunks[(i + 1) % 4]!, `a.s${i}`, `b.s${i}`]);
    }
    const dir = tempDir();
    const ids = await crashAfter(dir, 'code_edges_chunk', 1);
    expect(ids).toHaveLength(3);
    // A chunk created after the crash: the store has never seen it, and one edge of the interval now points at it.
    await primary.putPage('late/new-page', { type: 'note', title: 'Late', compiled_truth: 'Created after the crash', timeline: '' });
    await primary.upsertChunks('late/new-page', [{ chunk_index: 0, chunk_text: 'a chunk the store lacks', chunk_source: 'compiled_truth' }]);
    const fresh = await chunkOf('late/new-page');
    await sql(`UPDATE code_edges_chunk SET to_chunk_id = $1 WHERE id = $2`, [fresh, ids[1]!]);
    const res = await run(dir)();
    expect(existsSync(join(dir, 'seed.json'))).toBe(true);
    expect(res.record.deferred.code_edges_chunk).toEqual({ missing_parent_chunk: 3 });
    expect(uncertainOf(res, 'code_edges_chunk').map(u => u.outcome)).toEqual(['unknown']);
    expect(await diffOf(dir, 'code_edges_chunk')).toEqual({ missing: [], stale: [String(ids[1])], extra: [] });
  });

  withAddon('a budget that ends inside the replay of every resume is reported as no_progress on the second stop, and a larger budget finishes', async () => {
    await fillNotes(primary, 6);
    const dir = tempDir();
    await crashAfter(dir, 'timeline_entries', 2);
    // The clock stands still until the settling of the intent asks the store whether the call committed, then jumps past the
    // budget: the preflight passes and the first replay read finds the budget spent.
    const budgetEndsInReplay = () => {
      let now = 0;
      const wrap = (s: Store): Store => Object.create(s, {
        relationEntries: { value: async (...a: Parameters<Store['relationEntries']>) => { const r = await s.relationEntries(...a); now = 10_000; return r; } },
      }) as Store;
      return { clock: () => now, wrap };
    };
    const stopOf = async () => {
      const b = budgetEndsInReplay();
      return await run(dir, { budgetMs: 1_000, clock: b.clock }, b.wrap)().catch(e => e);
    };
    const first = await stopOf();
    expect(first).toBeInstanceOf(SeedStop);
    expect((first as SeedStop).code).toBe('seed_budget');
    expect((first as SeedStop).reason).toBeUndefined(); // one stop is not yet a repeat
    const second = await stopOf();
    expect(second).toBeInstanceOf(SeedStop);
    expect((second as SeedStop).code).toBe('seed_budget');
    expect((second as SeedStop).reason).toBe('no_progress');
    expect((second as SeedStop).fix).toContain('--budget-minutes');
    // The intent is untouched, so a run with a budget that covers the replay settles it and finishes.
    const read = readSeedProgress(dir, null, { keep: true });
    expect(read.kind === 'ok' && read.progress.intent !== null).toBe(true);
    const res = await run(dir)();
    expect(existsSync(join(dir, 'seed.json'))).toBe(true);
    expect(res.record.relations.timeline_entries!.rows_read).toBe(7);
  });

  withAddon('an error that is not a known race still stops the replay and keeps the intent', async () => {
    await fillNotes(primary, 6);
    const dir = tempDir();
    await crashAfter(dir, 'timeline_entries', 2);
    const broken = (s: Store): Store => Object.create(s, {
      replaceInterval: { value: async () => { throw Object.assign(new Error('disk gone'), { code: 'io_error' }); } },
    }) as Store;
    const err = await run(dir, {}, broken)().catch(e => e);
    expect(err).toBeInstanceOf(SeedStop);
    expect((err as SeedStop).code).toBe('seed_import_failed');
    const read = readSeedProgress(dir, null, { keep: true });
    expect(read.kind === 'ok' && read.progress.intent !== null).toBe(true);
    expect(existsSync(join(dir, 'seed.json'))).toBe(false);
  });
});
