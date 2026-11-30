/**
 * The piece seed (src/shadow/seed-pieces.ts, src/shadow/seed-progress.ts) when something other than a clean copy
 * happens: a live brain makes one row of an import call fail, a store, a schema or a progress file is not the one the
 * seed started with, a seed is stopped during finalization or while seed.json is being published. Real PGLite primary,
 * real Rust store; the writes that cause a race run from the runner's `afterImport` seam.
 *
 * Protects: bisection of an import call that fails on a known race (missing parent page, natural-key collision) imports
 * every good row, defers exactly the bad ones by relation and reason, and fails closed, with the cursor right after the
 * last committed child, on any other store error or when the split effort runs out on a large rest (`split_limit`); a
 * source created after its piece stops the seed with the owner action; no raw store error text, row value or driver
 * message reaches the stop, seed.json or the progress file; a store replaced with the same inode (emptied, holding
 * another seed), a progress file rolled back behind the store, a changed column or column type, a changed addon build,
 * an oversized progress file and a progress file or marker alone each stop with their own named reason and change
 * nothing; a seed stopped after its first count resumes without importing and without counting again; a budget that
 * covers one count per run keeps counting instead of being called "no progress"; a table with no key is counted exactly;
 * `stop --delete` of a partial seed removes the whole shadow directory so the next seed ends whole; a kill between
 * "seed.json durable" and "progress removed", a kill before seed.json, and a seed.json write that fails each end in a
 * whole seed or a resumable partial one, never a seed.json beside a store it does not describe.
 * Regression it catches: a bisection that drops, double-counts or silently skips rows, a retry loop on a permanent
 * error, a leak of store text, a resume on the wrong store or schema, a `no_progress` stop on a seed that is counting.
 * Not covered elsewhere: test/shadow-seed-pieces.test.ts covers resume equal to one-shot, crash receipts, damaged and
 * symlinked progress files and the detached store of a removed directory; test/shadow-seed-command.test.ts covers the
 * budget, lock and Ctrl-C edges; test/shadow-seed-live.test.ts checks the store row by row after live writes, this file
 * checks how the runner fails, refuses and resumes around them.
 * The publication states are rebuilt from files the real runner wrote (there is no fault seam inside publication);
 * a real SIGKILL there is test/e2e/shadow-seed-pieces.test.ts territory.
 *
 * Needs the addon `bun run rust:build` writes; skips without it (GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes that an error).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runEngineShadow } from '../src/commands/engine-shadow.ts';
import { runPieceSeed, SeedStop, type PieceEvent, type PieceFaults, type PieceSeedOptions, type PieceSeedRecord } from '../src/shadow/seed-pieces.ts';
import { readSeedIncomplete, seedIncompletePath, seedProgressPath, SEED_PROGRESS_MAX_BYTES, type SeedProgress } from '../src/shadow/seed-progress.ts';
import { readSeedRecord, seedRecordPath } from '../src/shadow/seed.ts';
import { SHADOW_STATE_VERSION, shadowBrainKey, shadowDirFor, writeShadowState } from '../src/shadow/state.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { fillSeedFixture } from './helpers/shadow-seed-fixture.ts';
import {
  counters, fillNotes, HAVE_ADDON, openStore, pageId, planOf, rustAddon, seedOpts, storeEntries, storeVersusPrimary, type Store,
} from './helpers/shadow-seed-live-kit.ts';
import { withEnv } from './helpers/with-env.ts';

// The shared kit throws on GBRAIN_TEST_RUST_ADDON_REQUIRED; the CI shadow lane also sets the other name, so this file checks it too.
if (!HAVE_ADDON && process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1') throw new Error('GBRAIN_TEST_REQUIRE_RUST_ADDON=1 but the Rust addon is not built; run bun run rust:build');
const withAddon = test.skipIf(!HAVE_ADDON);
const SENTINEL = 'SENTINEL-c0ffee-9f3a';
const SEED_ID = 'seed-safety';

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
  const d = mkdtempSync(join(tmpdir(), 'gbrain-seed-safety-'));
  dirs.push(d);
  return d;
}

const sql = (text: string, params: unknown[] = []) => primary.executeRaw(text, params);
const NONE = { missing: [], stale: [], extra: [] };

type Wrap = (store: Store) => Store;
type Outcome = { record: PieceSeedRecord; path: string; resumed: boolean; stop?: undefined } | { stop: SeedStop; record?: undefined; resumed?: undefined };

/** One run of the piece seed against the store in `dir` (opened for the run, closed after): a record, or the typed stop. */
async function attempt(dir: string, extra: Partial<PieceSeedOptions> = {}, wrap: Wrap = s => s): Promise<Outcome> {
  const store = await openStore(dir);
  try {
    return await runPieceSeed(primary, wrap(store), seedOpts(dir, { seedId: SEED_ID, ...extra }));
  } catch (e) {
    if (e instanceof SeedStop) return { stop: e };
    throw e;
  } finally {
    await store.close();
  }
}

function finished(o: Outcome): PieceSeedRecord {
  if (!o.record) throw new Error(`expected a finished seed, got ${o.stop.code}/${o.stop.reason}: ${o.stop.message}`);
  return o.record;
}

function stopped(o: Outcome): SeedStop {
  if (!o.stop) throw new Error('expected the seed to stop');
  return o.stop;
}

/** The store's own entries per relation (key text unknown: sort key to digest), for equality between runs. */
async function storeState(dir: string, seedId: string): Promise<Record<string, Array<[string, string]>>> {
  const plan = await planOf();
  const store = await openStore(dir);
  try {
    const out: Record<string, Array<[string, string]>> = {};
    for (const { relation } of plan.relations) out[relation] = [...(await storeEntries(store, seedId, relation)).entries()].sort();
    return out;
  } finally {
    await store.close();
  }
}

/** A seed of the brain as it is now, in its own directory, in one run: what any resumed or retried seed must equal. */
async function oneShot(): Promise<{ record: PieceSeedRecord; state: Record<string, Array<[string, string]>> }> {
  const dir = tempDir();
  const record = finished(await attempt(dir, { seedId: 'seed-one-shot' }));
  return { record, state: await storeState(dir, 'seed-one-shot') };
}

/** A fault set that interrupts the seed (as Ctrl-C does) right after the `n`th import call of `relation` committed. */
function interruptAfter(relation: string, n: number, more: PieceFaults = {}): Partial<PieceSeedOptions> {
  const ac = new AbortController();
  return { signal: ac.signal, faults: { ...more, afterImport: (r, call) => { if (r === relation && call === n) ac.abort(); } } };
}

/** The store with `importRelation` replaced: `fn` sees each call and the real import, and may throw instead of calling it. */
function wrapImport(fn: (relation: string, rows: Array<Record<string, string | null>>, real: () => Promise<unknown>) => Promise<unknown>): Wrap {
  return store => new Proxy(store, {
    get(target, key) {
      if (key === 'importRelation') return (seedId: string, relation: string, rows: never[], digests?: never) => fn(relation, rows, () => target.importRelation(seedId, relation, rows, digests));
      const v = Reflect.get(target, key) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  }) as Store;
}

function progressText(dir: string): string {
  return readFileSync(seedProgressPath(dir), 'utf8');
}

const progressOf = (dir: string): SeedProgress => JSON.parse(progressText(dir)) as SeedProgress;

/** Everything a stop or a record could show a user or a file reader. */
function visible(stop: SeedStop): string {
  return JSON.stringify({ message: stop.message, fix: stop.fix, detail: stop.detail, reason: stop.reason, progress: stop.progress });
}

/** Files of a shadow directory, as name to size and a copy of the bytes: the "nothing was changed" oracle. */
function fileState(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of readdirSync(dir).sort()) {
    if (f === 'store') continue;
    out[f] = statSync(join(dir, f)).isFile() ? readFileSync(join(dir, f), 'utf8') : '<dir>';
  }
  return out;
}

/** After the first `pagesDone` pages the fault adds `ghosts` pages (above the finish line of pages, so never copied). */
async function addGhostPages(names: string[]): Promise<number[]> {
  const ids: number[] = [];
  for (const slug of names) {
    await primary.putPage(slug, { type: 'note', title: 'Ghost', compiled_truth: 'Created while seeding', timeline: '' });
    ids.push(await pageId(primary, slug));
  }
  return ids;
}

async function pageCount(): Promise<number> {
  return Number((await sql('SELECT count(*)::int AS n FROM pages'))[0]!.n);
}

// ---------------------------------------------------------------------------------------------------------------------
describe('bisection of a failed import call', () => {
  withAddon('a batch with real races imports every good row and defers exactly the rows of pages created after pages', async () => {
    await fillNotes(primary, 4);
    const pages = await pageCount();
    let ghostLinks: string[] = [];
    const dir = tempDir();
    const store = await openStore(dir);
    const plan = await planOf();
    try {
      const res = await runPieceSeed(primary, store, seedOpts(dir, {
        seedId: SEED_ID, batchRows: 8, pieceMaxBytes: 64 * 1024 * 1024,
        faults: {
          afterImport: async (relation, call) => {
            if (relation !== 'pages' || call !== Math.ceil(pages / 8)) return;
            // Good and ghost links interleave by id: good, ghost, good, ghost, good.
            const [g1, g2] = await addGhostPages(['ghost/one', 'ghost/two']);
            await primary.addLink('notes/note-001', 'notes/note-000', 'extra-one', 'x');
            await primary.addLink('ghost/one', 'notes/note-000', 'ghost-link', 'x');
            await primary.addLink('notes/note-002', 'notes/note-000', 'extra-two', 'x');
            await primary.addLink('ghost/two', 'notes/note-000', 'ghost-link', 'x');
            await primary.addLink('notes/note-003', 'notes/note-000', 'extra-three', 'x');
            ghostLinks = (await sql(`SELECT id FROM links WHERE from_page_id = ANY($1) ORDER BY id`, [[g1, g2]])).map(r => String((r as { id: number }).id));
          },
        },
      }));
      const total = Number((await sql('SELECT count(*)::int AS n FROM links'))[0]!.n);
      expect(ghostLinks.length).toBe(2);
      expect(res.record.deferred).toEqual({ links: { missing_parent_page: 2 } });
      expect(res.record.relations.links).toMatchObject({ rows_read: total, imported: total - 2 });
      // Row by row: the store lacks exactly the two ghost links; the three good links between them are in.
      expect(await storeVersusPrimary(primary, store, plan, SEED_ID, 'links')).toEqual({ ...NONE, missing: ghostLinks });
      const deferred = res.record.convergence.not_caught_up.find(n => n.relation === 'links' && n.kind === 'deferred');
      expect(deferred).toMatchObject({ rows: 2 });
    } finally {
      await store.close();
    }
  });

  withAddon('a batch in which every row is a known race defers them all and the seed goes on', async () => {
    await fillSeedFixture(primary);
    const dir = tempDir();
    const store = await openStore(dir);
    const plan = await planOf();
    try {
      const res = await runPieceSeed(primary, store, seedOpts(dir, {
        seedId: SEED_ID, batchRows: 8, pieceMaxBytes: 64 * 1024 * 1024,
        faults: {
          afterImport: async (relation, call) => {
            if (relation !== 'pages' || call !== 1) return;
            // Chunks exist only for pages created now: every row of the chunks relation is a race.
            await addGhostPages(['ghost/a', 'ghost/b', 'ghost/c']);
            for (const slug of ['ghost/a', 'ghost/b', 'ghost/c']) {
              await primary.upsertChunks(slug, [{ chunk_index: 0, chunk_text: `chunk of ${slug}`, chunk_source: 'compiled_truth' }]);
            }
          },
        },
      }));
      // The pages piece is not copied at call 1 only for the first page; ghosts are above its finish line, so chunks race.
      expect(res.record.relations.content_chunks).toMatchObject({ rows_read: 3, imported: 0 });
      expect(res.record.deferred).toEqual({ content_chunks: { missing_parent_page: 3 } });
      const d = await storeVersusPrimary(primary, store, plan, SEED_ID, 'content_chunks');
      expect(d.missing.length).toBe(3);
      expect(d.stale).toEqual([]);
      expect(d.extra).toEqual([]);
    } finally {
      await store.close();
    }
  });

  withAddon('a source created after its piece stops the seed with the owner action, the cursor unmoved, and a restart-free rerun works once the row is gone', async () => {
    await fillSeedFixture(primary);
    const sources = Number((await sql('SELECT count(*)::int AS n FROM sources'))[0]!.n);
    const dir = tempDir();
    const first = await attempt(dir, {
      faults: {
        afterImport: async (relation, call) => {
          if (relation !== 'sources' || call !== sources) return;
          await sql(`INSERT INTO sources (id, name) VALUES ('late-src', 'late')`);
          await sql(`INSERT INTO pages (slug, source_id, type, title, compiled_truth) VALUES ('late/page', 'late-src', 'note', 'Late', 'in a source the store lacks')`);
        },
      },
    });
    const stop = stopped(first);
    expect(stop.code).toBe('seed_import_failed');
    expect(stop.reason).toBe('missing_parent_source');
    expect(stop.fix).toContain('--restart');
    expect(stop.detail).toMatchObject({ relation: 'pages', phase: 'copy' });
    // The page row that cannot be stored was not stepped over: pages stands at its last durable checkpoint.
    const progress = progressOf(dir);
    expect(progress.relations.pages!.rows_read).toBeLessThan(await pageCount());
    expect(progress.relations.pages!.state).not.toBe('done');
    expect(progress.intent).toBeNull();
    expect(readSeedIncomplete(dir)).not.toBeNull();
    expect(existsSync(seedRecordPath(dir))).toBe(false);
    // The owner removes the row (or the source): the same seed resumes, with nothing stored twice.
    await sql(`DELETE FROM pages WHERE slug = 'late/page'`);
    await sql(`DELETE FROM sources WHERE id = 'late-src'`);
    const second = await attempt(dir);
    const done = finished(second);
    expect(second.resumed).toBe(true);
    const direct = await oneShot();
    expect(await storeState(dir, SEED_ID)).toEqual(direct.state);
    expect(counters(done)).toEqual(counters(direct.record));
  });

  for (const [name, error] of [
    ['a constraint violation that is not a duplicate key', Object.assign(new Error(`check constraint failed for ${SENTINEL}`), { code: 'constraint_violation' })],
    ['a full disk', Object.assign(new Error(`write failed ${SENTINEL}`), { code: 'ENOSPC' })],
    ['an error without a code', new Error(`boom ${SENTINEL}`)],
  ] as const) {
    withAddon(`${name} is not a race: the seed stops with the cursor unmoved and no store text shown, and a rerun ends equal to a one-shot seed`, async () => {
      await fillNotes(primary, 5);
      const dir = tempDir();
      let tagCalls = 0;
      const first = await attempt(dir, {}, wrapImport(async (relation, _rows, real) => {
        if (relation === 'tags' && ++tagCalls === 3) throw error;
        return real();
      }));
      const stop = stopped(first);
      expect(stop.code).toBe('seed_import_failed');
      expect(stop.reason).toBe('store_error');
      expect(stop.message).toContain('tags');
      expect(stop.message).toContain('the cursor did not move');
      expect(visible(stop)).not.toContain(SENTINEL);
      // Two tag rows are durable; the third was never stored and not counted.
      const progress = progressOf(dir);
      expect(progress.relations.tags).toMatchObject({ rows_read: 2, imported: 2, calls: 2 });
      expect(progress.deferred).toEqual({});
      expect(progress.intent).toBeNull();
      expect(progressText(dir)).not.toContain(SENTINEL);
      expect(existsSync(seedRecordPath(dir))).toBe(false);
      const done = finished(await attempt(dir));
      const direct = await oneShot();
      expect(await storeState(dir, SEED_ID)).toEqual(direct.state);
      expect(counters(done)).toEqual(counters(direct.record));
      expect(done.deferred).toEqual({});
      expect(JSON.stringify(done)).not.toContain(SENTINEL);
      expect(readFileSync(seedRecordPath(dir), 'utf8')).not.toContain(SENTINEL);
    });
  }

  withAddon('a store error on a lone row of a race batch fails closed at that key: earlier children stay committed, nothing after it moves', async () => {
    await fillNotes(primary, 5);
    const pages = await pageCount();
    let ghostLinks: string[] = [];
    let singles = 0;
    const dir = tempDir();
    const faults: PieceSeedOptions['faults'] = {
      afterImport: async (relation, call) => {
        if (relation !== 'pages' || call !== Math.ceil(pages / 4)) return;
        const [g1, g2] = await addGhostPages(['ghost/one', 'ghost/two']);
        await primary.addLink('notes/note-001', 'notes/note-000', 'extra-one', 'x');
        await primary.addLink('ghost/one', 'notes/note-000', 'ghost-link', 'x');
        await primary.addLink('notes/note-002', 'notes/note-000', 'extra-two', 'x');
        await primary.addLink('ghost/two', 'notes/note-000', 'ghost-link', 'x');
        ghostLinks = (await sql(`SELECT id FROM links WHERE from_page_id = ANY($1) ORDER BY id`, [[g1, g2]])).map(r => String((r as { id: number }).id));
      },
    };
    const before = await attempt(dir, { batchRows: 4, pieceMaxBytes: 64 * 1024 * 1024, faults }, wrapImport(async (relation, rows, real) => {
      // Batch [good, good, ghost, good] splits to [good, good] (committed) and [ghost, good]: the ghost alone is deferred (a
      // lone-row call), then the second lone-row call, the good link right after it, meets a store error.
      if (relation === 'links' && rows.length === 1 && ++singles === 2) throw Object.assign(new Error(`disk ${SENTINEL}`), { code: 'ENOSPC' });
      return real();
    }));
    const stop = stopped(before);
    expect(stop.reason).toBe('store_error');
    expect(visible(stop)).not.toContain(SENTINEL);
    const progress = progressOf(dir);
    const firstGhost = Number(ghostLinks[0]);
    // The cursor stands on the first ghost link, whose deferral is durable; the link after it, which failed, is not stepped over.
    expect(Number(progress.relations.links!.cursor![0])).toBe(firstGhost);
    expect(progress.deferred).toEqual({ links: { missing_parent_page: 1 } });
    expect(progress.intent).toBeNull();
    const done = finished(await attempt(dir, { batchRows: 4, pieceMaxBytes: 64 * 1024 * 1024 }));
    const total = Number((await sql('SELECT count(*)::int AS n FROM links'))[0]!.n);
    // Rows are counted once across both runs; the two ghost links are the only difference from the brain.
    expect(done.relations.links).toMatchObject({ rows_read: total, imported: total - 2 });
    expect(done.deferred).toEqual({ links: { missing_parent_page: 2 } });
    const store = await openStore(dir);
    try {
      expect(await storeVersusPrimary(primary, store, await planOf(), SEED_ID, 'links')).toEqual({ ...NONE, missing: ghostLinks });
    } finally {
      await store.close();
    }
  });

  withAddon('when the split effort runs out on a large rest the seed stops at split_limit at the last committed child, and the next run finishes', async () => {
    // 1000 links in one import call. A race that no single row reproduces (any call of more than one row holding link 100,
    // 200, 300 or 400 fails with page_not_found, and each of those rows imports alone) defers nothing, so no halving is
    // given back: the effort (2 * ceil(log2 1000) + 8 = 28, minus 2 per split) is spent isolating links 100 and 200, and
    // the failing rest [251..500] is 250 rows, over the row-by-row cap of 64. Links 1..250 are then durable.
    for (let i = 0; i < 30; i++) await primary.putPage(`n/p${i}`, { type: 'note', title: `P${i}`, compiled_truth: 'x', timeline: '' });
    const lo = await pageId(primary, 'n/p0');
    const hi = await pageId(primary, 'n/p29');
    await sql(
      `INSERT INTO links (id, from_page_id, to_page_id, link_type)
       SELECT g, $1, $2, 'rel-' || g FROM generate_series(1, 1000) g`, [lo, hi]);
    const poison = new Set(['100', '200', '300', '400']);
    const linkCalls: number[] = [];
    const batchRace = wrapImport(async (relation, rows, real) => {
      if (relation === 'links') linkCalls.push(rows.length);
      if (relation === 'links' && rows.length > 1 && rows.some(r => poison.has(String(r.id)))) {
        throw Object.assign(new Error('page_not_found: parent page missing'), { code: 'page_not_found' });
      }
      return real();
    });
    const dir = tempDir();
    const big = { batchRows: 1000, pieceMaxBytes: 64 * 1024 * 1024 };
    const stop = stopped(await attempt(dir, big, batchRace));
    expect(stop.code).toBe('seed_import_failed');
    expect(stop.reason).toBe('split_limit');
    expect(stop.detail).toMatchObject({ relation: 'links', phase: 'copy' });
    // The cursor is the last committed child: link 250. Nothing was deferred.
    const progress = progressOf(dir);
    expect(progress.relations.links).toMatchObject({ cursor: ['250'], rows_read: 250, imported: 250 });
    expect(progress.deferred.links ?? {}).toEqual({});
    expect(progress.intent).toBeNull();
    expect(existsSync(seedRecordPath(dir))).toBe(false);
    // The whole call, 27 halves (14 splits; the stop came before the second half of the first split), and links 197..204
    // tried one at a time: 36 attempts, inside the bound 1 + (d + 1)·h + 8 + R = 1 + 20 + 8 + 8 = 37 for d = 0, R = 8.
    expect(linkCalls.length).toBe(36);
    expect(linkCalls.length).toBeLessThanOrEqual(1 + 2 * Math.ceil(Math.log2(1000)) + 8 + 8);
    // The next run resumes with a fresh effort for the 750 rows left and finishes; every row is counted once.
    const done = finished(await attempt(dir, big, batchRace));
    expect(done.relations.links).toMatchObject({ rows_read: 1000, imported: 1000 });
    const store = await openStore(dir);
    try {
      expect(await storeVersusPrimary(primary, store, await planOf(), SEED_ID, 'links')).toEqual(NONE);
    } finally {
      await store.close();
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('a store, schema or progress file that is not the one the seed started with', () => {
  /** A seed stopped (as by Ctrl-C) after the 2nd pages import call; returns its shadow directory. */
  async function partial(seedId = SEED_ID, dir = tempDir()): Promise<string> {
    await fillNotes(primary, 6);
    expect(stopped(await attempt(dir, { seedId, ...interruptAfter('pages', 2) })).code).toBe('seed_interrupted');
    expect(progressOf(dir).relations.pages!.rows_read).toBe(2);
    return dir;
  }

  /** The refused resume: its stop, with no import call made and not one shadow-directory file changed. */
  async function refused(dir: string, extra: Partial<PieceSeedOptions> = {}): Promise<SeedStop> {
    const files = fileState(dir);
    let imports = 0;
    const stop = stopped(await attempt(dir, { ...extra, faults: { beforeImport: () => { imports++; } } }));
    expect(imports).toBe(0);
    expect(fileState(dir)).toEqual(files);
    expect(visible(stop)).toContain('nothing was changed');
    return stop;
  }

  const emptyStore = (dir: string) => { for (const f of readdirSync(join(dir, 'store'))) rmSync(join(dir, 'store', f), { recursive: true, force: true }); };

  withAddon('a store directory emptied under the same inode is refused as detached_store (unclaimed), not claimed again', async () => {
    const dir = await partial();
    const inode = statSync(join(dir, 'store')).ino;
    emptyStore(dir);
    expect(statSync(join(dir, 'store')).ino).toBe(inode);
    const stop = await refused(dir);
    expect(stop.code).toBe('seed_progress_mismatch');
    expect(stop.reason).toBe('detached_store');
    expect(stop.detail).toMatchObject({ mismatch: 'unclaimed', reason: 'detached_store' });
    expect(readSeedIncomplete(dir)).not.toBeNull();
  });

  withAddon('a store directory holding another seed under the same inode is refused as detached_store (seed_id)', async () => {
    const dir = await partial();
    // Another seed's store: a seed in its own directory, stopped partway, its files moved into this store directory.
    const other = tempDir();
    expect(stopped(await attempt(other, { seedId: 'seed-other', ...interruptAfter('pages', 1) })).code).toBe('seed_interrupted');
    emptyStore(dir);
    for (const f of readdirSync(join(other, 'store'))) renameSync(join(other, 'store', f), join(dir, 'store', f));
    const stop = await refused(dir);
    expect(stop.code).toBe('seed_progress_mismatch');
    expect(stop.reason).toBe('detached_store');
    expect(stop.detail).toMatchObject({ mismatch: 'seed_id' });
  });

  withAddon('a store directory replaced by a new one (another inode) is refused as detached_store', async () => {
    const dir = await partial();
    rmSync(join(dir, 'store'), { recursive: true });
    mkdirSync(join(dir, 'store'));
    const stop = await refused(dir);
    expect(stop.code).toBe('seed_progress_mismatch');
    expect(stop.reason).toBe('detached_store');
  });

  withAddon('a progress file older than the store is refused as store_ahead: nothing is written over the store', async () => {
    await fillNotes(primary, 6);
    const dir = tempDir();
    let older = '';
    // The checkpoint of import call 1 is durable, with no intent, when the piece after it starts.
    const first = await attempt(dir, interruptAfter('pages', 4, {
      inPiece: relation => { if (relation === 'pages' && !older && progressOf(dir).relations.pages!.calls === 1) older = progressText(dir); },
    }));
    expect(stopped(first).code).toBe('seed_interrupted');
    expect(JSON.parse(older).relations.pages).toMatchObject({ rows_read: 1, calls: 1 });
    expect(JSON.parse(older).intent).toBeNull();
    writeFileSync(seedProgressPath(dir), older, { mode: 0o600 });
    const stop = await refused(dir);
    expect(stop.code).toBe('seed_progress_mismatch');
    expect(stop.reason).toBe('store_ahead');
    expect(stop.detail).toMatchObject({ relation: 'pages' });
  });

  withAddon('a changed addon build is refused as incompatible_build', async () => {
    const dir = await partial();
    const stop = await refused(dir, { addonBuild: 'another-build' });
    expect(stop.code).toBe('seed_progress_mismatch');
    expect(stop.reason).toBe('incompatible_build');
    expect(stop.detail.expected).not.toBe(stop.detail.actual);
    // The same build resumes and ends like a one-shot seed: the refusal did not damage the partial seed.
    const done = finished(await attempt(dir));
    const direct = await oneShot();
    expect(await storeState(dir, SEED_ID)).toEqual(direct.state);
    expect(counters(done)).toEqual(counters(direct.record));
  });

  for (const [name, change, undo] of [
    ['a column added to a copied table', 'ALTER TABLE tags ADD COLUMN probe_added text', 'ALTER TABLE tags DROP COLUMN IF EXISTS probe_added'],
    ['a column type changed', 'ALTER TABLE links ALTER COLUMN context TYPE varchar(400)', 'ALTER TABLE links ALTER COLUMN context TYPE text'],
  ] as const) {
    withAddon(`${name} since the seed started is refused as incompatible_build, and resumes once the schema is back`, async () => {
      const dir = await partial();
      try {
        await sql(change);
        const stop = await refused(dir);
        expect(stop.code).toBe('seed_progress_mismatch');
        expect(stop.reason).toBe('incompatible_build');
      } finally {
        await sql(undo);
      }
      const done = finished(await attempt(dir));
      const direct = await oneShot();
      expect(await storeState(dir, SEED_ID)).toEqual(direct.state);
      expect(counters(done)).toEqual(counters(direct.record));
    });
  }

  withAddon('a progress file over 1 MiB is kept as evidence and named in the marker, and the store is not touched', async () => {
    const dir = await partial();
    const before = await storeState(dir, SEED_ID);
    writeFileSync(seedProgressPath(dir), Buffer.alloc(SEED_PROGRESS_MAX_BYTES + 1, 0x20));
    const stop = stopped(await attempt(dir));
    expect(stop.code).toBe('seed_progress_corrupt');
    expect(stop.reason).toBe('oversized');
    const kept = readdirSync(dir).filter(f => f.startsWith('seed-progress.json.corrupt-'));
    expect(kept.length).toBe(1);
    expect(statSync(join(dir, kept[0]!)).size).toBe(SEED_PROGRESS_MAX_BYTES + 1);
    expect(existsSync(seedProgressPath(dir))).toBe(false);
    expect(readSeedIncomplete(dir)).toMatchObject({ seed_id: SEED_ID, quarantined: kept[0] });
    expect(stop.fix).toContain('--restart');
    expect(await storeState(dir, SEED_ID)).toEqual(before);
    // With the progress file gone and the marker left, a third run is refused as an orphan, not started over.
    expect(stopped(await attempt(dir)).code).toBe('seed_progress_orphan');
  });

  withAddon('a progress file whose store directory is gone, and a marker whose progress file is gone, are orphans that change nothing', async () => {
    const dir = await partial();
    const before = await storeState(dir, SEED_ID);
    // The store the runner is handed is another path than the one the progress file recorded: nothing is there.
    let imports = 0;
    const files = fileState(dir);
    const gone = stopped(await attempt(dir, { storePath: join(dir, 'no-such-store'), faults: { beforeImport: () => { imports++; } } }));
    expect(gone.code).toBe('seed_progress_orphan');
    expect(gone.reason).toBe('orphan');
    expect(gone.message).toContain('Rust store directory is missing');
    expect(imports).toBe(0);
    expect(fileState(dir)).toEqual(files);
    // The progress file is removed and the marker stays: the seed cannot say what it already copied.
    rmSync(seedProgressPath(dir));
    const files2 = fileState(dir);
    const orphan = stopped(await attempt(dir, { faults: { beforeImport: () => { imports++; } } }));
    expect(orphan.code).toBe('seed_progress_orphan');
    expect(orphan.message).toContain('its progress file is gone');
    expect(imports).toBe(0);
    expect(fileState(dir)).toEqual(files2);
    expect(await storeState(dir, SEED_ID)).toEqual(before);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('finalization (the counts after the copy)', () => {
  /** A brain with rows in several counted places: a gap table, unfinished jobs, a belief row. */
  async function fillCounted(): Promise<void> {
    await fillNotes(primary, 3);
    await sql(`INSERT INTO minion_jobs (submission_authority, name, status, queue) VALUES ('{"version":1,"kind":"application"}'::jsonb, 'sync', 'waiting', 'default'), ('{"version":1,"kind":"application"}'::jsonb, 'sync', 'completed', 'default')`);
    await sql(`INSERT INTO belief_commit_marks (publication_id, observed_at) VALUES (gen_random_uuid(), now())`);
  }

  const countNames = (events: PieceEvent[]) => events.filter(e => e.kind === 'count').map(e => e.relation!);

  withAddon('a seed stopped after its first count resumes without importing a row or counting that table again, and ends equal to a one-shot seed', async () => {
    await fillCounted();
    const dir = tempDir();
    const ac = new AbortController();
    const run1: PieceEvent[] = [];
    const first = await attempt(dir, {
      signal: ac.signal,
      onEvent: e => { run1.push(e); if (e.kind === 'count') ac.abort(); },
    });
    expect(stopped(first).code).toBe('seed_interrupted');
    const progress = progressOf(dir);
    // Every relation is copied; counting has started and is not finished.
    expect(Object.values(progress.relations).every(r => r.state === 'done' || r.state === 'absent')).toBe(true);
    const done1 = Object.entries(progress.counts).filter(([, c]) => c.done).map(([n]) => n);
    expect(done1).toEqual(countNames(run1));
    expect(done1.length).toBe(1);
    const run2: PieceEvent[] = [];
    let imports = 0;
    const second = await attempt(dir, { onEvent: e => run2.push(e), faults: { beforeImport: () => { imports++; } } });
    const record = finished(second);
    expect(second.resumed).toBe(true);
    expect(imports).toBe(0);
    const reference: PieceEvent[] = [];
    const direct = await (async () => {
      const d = tempDir();
      const rec = finished(await attempt(d, { seedId: 'seed-one-shot', onEvent: e => reference.push(e) }));
      return { record: rec, state: await storeState(d, 'seed-one-shot') };
    })();
    // The counts run 2 took are exactly the ones run 1 had not: together they are the one-shot seed's counts.
    expect(countNames(run2)).not.toContain(done1[0]!);
    expect([...countNames(run1), ...countNames(run2)].sort()).toEqual(countNames(reference).sort());
    expect(await storeState(dir, SEED_ID)).toEqual(direct.state);
    expect(counters(record)).toEqual(counters(direct.record));
    expect(record.unseeded_gap_rows).toEqual(direct.record.unseeded_gap_rows);
    expect(record.non_terminal_jobs).toBe(1);
    expect(record.copy.runs.map(r => [r.rows, r.stop])).toEqual([[expect.any(Number), 'seed_interrupted'], [0, null]]);
  });

  withAddon('a budget that covers one count per run keeps counting: only a run that advanced nothing is called no_progress', async () => {
    await fillCounted();
    const dir = tempDir();
    let t = 0;
    let counted = 0;
    const budget: Partial<PieceSeedOptions> = {
      budgetMs: 5_000, clock: () => t,
      // Every 20th count takes the whole budget: the next piece finds it spent. A run ends having counted 20 tables.
      onEvent: e => { if (e.kind === 'count' && ++counted % 20 === 0) t += 10_000; },
    };
    const stops: SeedStop[] = [];
    let record: PieceSeedRecord | undefined;
    for (let run = 0; run < 40 && !record; run++) {
      const o = await attempt(dir, budget);
      if (o.record) record = o.record; else stops.push(o.stop);
    }
    expect(record).toBeDefined();
    // Before the first run ends, no count has advanced twice with nothing else: every stop is a plain budget stop.
    expect(stops.length).toBeGreaterThan(3);
    for (const s of stops) {
      expect(s.code).toBe('seed_budget');
      expect({ phase: s.detail.phase, reason: s.reason }).toEqual({ phase: expect.any(String), reason: undefined });
    }
    const direct = await oneShot();
    expect(counters(record!)).toEqual(counters(direct.record));
  });

  withAddon('a gap table with no key is counted exactly, in one capped count', async () => {
    await fillSeedFixture(primary);
    await sql('CREATE TABLE belief_probe_nokey (note text)');
    try {
      await sql(`INSERT INTO belief_probe_nokey SELECT 'row ' || g FROM generate_series(1, 7) g`);
      const dir = tempDir();
      const record = finished(await attempt(dir));
      expect(record.unseeded_gap_rows.belief_probe_nokey).toBe(7);
      expect(record.convergence.not_caught_up.find(n => n.relation === 'belief_probe_nokey')).toMatchObject({ kind: 'gap_table', rows: 7 });
      expect(record.preflight_gap_tables).toContain('belief_probe_nokey');
    } finally {
      await sql('DROP TABLE IF EXISTS belief_probe_nokey');
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('stop --delete and the publication of seed.json', () => {
  interface Run { code: number; out: string; err: string }
  type Deps = Parameters<typeof runEngineShadow>[1];

  /** `gbrain engine shadow <args>` in a new GBRAIN_HOME, on the shared primary (disconnect is a no-op), with the real addon. */
  async function inHome<T>(fn: (dir: string, run: (args: string[], extra?: Partial<Deps>) => Promise<Run>) => Promise<T>): Promise<T> {
    const addon = await rustAddon();
    const home = tempDir();
    return withEnv({ GBRAIN_HOME: home, GBRAIN_SHADOW_SEED_BUDGET_MINUTES: undefined }, () => {
      const config = { engine: 'pglite' as const, database_path: join(home, 'brain.pglite') };
      const dir = shadowDirFor(shadowBrainKey(config)!);
      const kept = Object.create(primary, { disconnect: { value: async () => undefined } }) as BrainEngine;
      const run = async (args: string[], extra: Partial<Deps> = {}): Promise<Run> => {
        const out: string[] = [];
        const err: string[] = [];
        const code = await runEngineShadow(args, {
          config: () => config, loadAddon: async () => ({ ok: true as const, addon: addon as never }), openPrimary: async () => kept,
          out: l => out.push(l), err: l => err.push(l), ...extra,
        } as Deps);
        return { code, out: out.join('\n'), err: err.join('\n') };
      };
      return fn(dir, run);
    });
  }

  const stepping = (): Partial<Deps> => {
    let t = 0;
    let wall = Date.parse('2026-11-28T19:20:00.000Z');
    return { now: () => new Date((wall += 600_000)), seed: { pieceOptions: { clock: () => (t += 600_000) } } } as Partial<Deps>;
  };

  withAddon('stop --delete of a partial seed removes the whole shadow directory, and the next seed starts clean and ends whole', async () => {
    await fillNotes(primary, 3);
    await inHome(async (dir, run) => {
      const partialRun = await run(['seed'], stepping());
      expect(partialRun.code).toBe(1);
      expect(partialRun.err).toContain('seed_budget');
      for (const f of ['store', 'seed-progress.json', 'seed-incomplete.json']) expect(existsSync(join(dir, f))).toBe(true);
      expect(existsSync(seedRecordPath(dir))).toBe(false);
      const del = await run(['stop', '--delete']);
      expect(del.code).toBe(0);
      expect(existsSync(dir)).toBe(false);
      const again = await run(['seed', '--json']);
      expect(again.code).toBe(0);
      const record = readSeedRecord(dir)!;
      // Whole: a seed.json for a new seed, no partial leftovers, and a copy that did not resume anything.
      expect(JSON.parse(again.out).seed_id).toBe(record.seed_id);
      expect(existsSync(seedIncompletePath(dir))).toBe(false);
      expect(existsSync(seedProgressPath(dir))).toBe(false);
      expect((record as PieceSeedRecord).copy.runs.length).toBe(1);
      expect(record.relations.pages!.rows_read).toBe(await pageCount());
    });
  });

  /** Seeds into the shadow directory in one run and returns the progress file and marker as they stood at the last count. */
  async function seedWhole(dir: string): Promise<{ progress: string; marker: string; record: PieceSeedRecord }> {
    let progress = '';
    let marker = '';
    const o = await attempt(dir, {
      seedId: 'seed-published', pieceMaxBytes: 64 * 1024 * 1024, batchRows: 50,
      onEvent: e => { if (e.kind === 'count') { progress = progressText(dir); marker = readFileSync(seedIncompletePath(dir), 'utf8'); } },
    });
    return { progress, marker, record: finished(o) };
  }

  for (const [name, leftovers] of [
    ['the marker and the progress file', ['marker', 'progress']],
    ['the progress file alone (the marker was removed first)', ['progress']],
  ] as Array<[string, string[]]>) {
    withAddon(`a kill after seed.json was durable, leaving ${name}: the seed is whole, not partial, and start is not refused`, async () => {
      await fillNotes(primary, 3);
      await inHome(async (dir, run) => {
        const { progress, marker, record } = await seedWhole(dir);
        expect(existsSync(seedProgressPath(dir)) || existsSync(seedIncompletePath(dir))).toBe(false);
        if (leftovers.includes('progress')) writeFileSync(seedProgressPath(dir), progress, { mode: 0o600 });
        if (leftovers.includes('marker')) writeFileSync(seedIncompletePath(dir), marker, { mode: 0o600 });
        expect(JSON.parse(progress).seed_id).toBe(record.seed_id);
        const status = JSON.parse((await run(['status', '--json'])).out);
        expect(status.seed.partial).toBeNull();
        const seedAgain = await run(['seed']);
        expect(seedAgain.code).toBe(1);
        expect(seedAgain.err).toContain('already seeded');
        expect(seedAgain.err).toContain(record.seed_id);
        const plan = await run(['start', '--plan']);
        expect(plan.err).not.toContain('seed_partial');
        // The published record is untouched by all of it.
        expect(readSeedRecord(dir)!.seed_id).toBe(record.seed_id);
      });
    });
  }

  for (const [name, leftovers] of [
    ['the marker and the progress file', ['marker', 'progress']],
    ['the marker alone', ['marker']],
  ] as Array<[string, string[]]>) {
    withAddon(`--reseed --yes after a kill that left ${name} beside a finished seed retires them with the old generation and seeds again`, async () => {
      await fillNotes(primary, 3);
      await inHome(async (dir, run) => {
        const { progress, marker, record } = await seedWhole(dir);
        if (leftovers.includes('progress')) writeFileSync(seedProgressPath(dir), progress, { mode: 0o600 });
        if (leftovers.includes('marker')) writeFileSync(seedIncompletePath(dir), marker, { mode: 0o600 });
        const reseed = await run(['seed', '--reseed', '--yes']);
        expect(reseed.code).toBe(0);
        expect(reseed.err).toContain('deleted nothing');
        expect(readSeedRecord(dir)!.seed_id).not.toBe(record.seed_id);
        expect(existsSync(seedProgressPath(dir))).toBe(false);
        expect(existsSync(seedIncompletePath(dir))).toBe(false);
        const retired = join(dir, 'retired');
        const [stamp] = readdirSync(retired);
        expect(existsSync(join(retired, stamp!, 'seed.json'))).toBe(true);
        if (leftovers.includes('progress')) expect(existsSync(join(retired, stamp!, 'seed-progress.json'))).toBe(true);
        expect(existsSync(join(retired, stamp!, 'seed-incomplete.json'))).toBe(true);
      });
    });
  }

  withAddon('--reseed --yes interrupted between its two moves leaves a partial seed that start, status and seed refuse, and a rerun of --reseed --yes finishes the retirement', async () => {
    await fillNotes(primary, 3);
    await inHome(async (dir, run) => {
      expect((await run(['seed'])).code).toBe(0);
      const oldId = readSeedRecord(dir)!.seed_id;
      // A shadow that was started and stopped keeps its state.json, which is what once let `start` accept a store with no seed.json.
      writeShadowState(dir, { version: SHADOW_STATE_VERSION, enabled: false, started_at: 'x', sample_rate: 0.1, queue_bound: 1, plan_hash: 'h', brain: 'b', primary_engine: 'pglite' });
      const fixed = (): Date => new Date('2026-11-29T12:00:00.000Z');
      const to = join(dir, 'retired', '2026-11-29T12-00-00-000Z');
      // A non-empty directory where the store should land makes the second move fail, after seed.json has already moved.
      mkdirSync(join(to, 'store'), { recursive: true });
      writeFileSync(join(to, 'store', 'block'), 'x');
      await run(['seed', '--reseed', '--yes'], { now: fixed }).catch(() => null);
      rmSync(join(to, 'store'), { recursive: true, force: true });
      expect(existsSync(seedRecordPath(dir))).toBe(false);
      expect(existsSync(join(dir, 'store'))).toBe(true);

      const status = JSON.parse((await run(['status', '--json'])).out);
      expect(status.seed.partial).not.toBeNull();
      const start = await run(['start', '--plan']);
      expect(start.err).toContain('seed_partial');
      const plain = await run(['seed']);
      expect(plain.code).toBe(1);
      expect(plain.err).toContain('seed --reseed --yes');

      const again = await run(['seed', '--reseed', '--yes'], { now: () => new Date('2026-11-29T13:00:00.000Z') });
      expect(again.code).toBe(0);
      expect(readSeedRecord(dir)!.seed_id).not.toBe(oldId);
      expect(existsSync(seedIncompletePath(dir))).toBe(false);
      // The retirement resumed in the directory the interrupted one chose; nothing was deleted.
      expect(existsSync(join(to, 'store'))).toBe(true);
      expect(existsSync(join(to, 'seed.json'))).toBe(true);
      expect(readdirSync(join(dir, 'retired'))).toEqual(['2026-11-29T12-00-00-000Z']);
    });
  });

  withAddon('a seed.json that cannot be written (or a kill before it) leaves a resumable partial seed: nothing counted is lost, and the rerun publishes a whole seed equal to a one-shot', async () => {
    await fillNotes(primary, 3);
    await inHome(async (dir, run) => {
      mkdirSync(dir, { recursive: true });
      // The exclusive temp file of the publication is a non-empty directory: it cannot be removed or created.
      const tmp = `${seedRecordPath(dir)}.${process.pid}.tmp`;
      mkdirSync(tmp);
      writeFileSync(join(tmp, 'keep'), 'x');
      const first = await attempt(dir, { seedId: 'seed-published', pieceMaxBytes: 64 * 1024 * 1024, batchRows: 50 });
      const stop = stopped(first);
      expect(stop.code).toBe('seed_checkpoint_failed');
      expect(stop.reason).toBe('final_record');
      expect(visible(stop)).not.toContain(tmp);
      // The state a kill before seed.json leaves: no seed.json, the marker, the progress file with every count done.
      expect(existsSync(seedRecordPath(dir))).toBe(false);
      expect(readSeedIncomplete(dir)).toMatchObject({ seed_id: 'seed-published' });
      const progress = progressOf(dir);
      expect(Object.values(progress.counts).every(c => c.done)).toBe(true);
      expect(Object.values(progress.relations).every(r => r.state === 'done' || r.state === 'absent')).toBe(true);
      // status calls it partial and start refuses it: a seed.json is not claimed that was never published.
      expect(JSON.parse((await run(['status', '--json'])).out).seed.partial.state).toBe('partial');
      expect((await run(['start', '--plan'])).err).toContain('seed_partial');
      rmSync(tmp, { recursive: true });
      let imports = 0;
      const second = await attempt(dir, { seedId: 'seed-published', pieceMaxBytes: 64 * 1024 * 1024, batchRows: 50, faults: { beforeImport: () => { imports++; } } });
      const record = finished(second);
      expect(second.resumed).toBe(true);
      expect(imports).toBe(0);
      expect(existsSync(seedIncompletePath(dir))).toBe(false);
      expect(existsSync(seedProgressPath(dir))).toBe(false);
      expect(readSeedRecord(dir)!.seed_id).toBe('seed-published');
      const direct = await oneShot();
      expect(counters(record)).toEqual(counters(direct.record));
      expect(record.unseeded_gap_rows).toEqual(direct.record.unseeded_gap_rows);
      expect(await storeState(dir, 'seed-published')).toEqual(direct.state);
      expect((await run(['status', '--json'])).out).not.toContain('"partial":{');
    });
  });
});
