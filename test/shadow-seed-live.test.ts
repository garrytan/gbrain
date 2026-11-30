/**
 * The piece seed (src/shadow/seed-pieces.ts) on a brain that is written to while it is copied: real PGLite primary,
 * real Rust store, writes injected from the runner's fault seam between import calls.
 *
 * Protects: a row changed ahead of the cursor is copied as it is now; a row changed behind the cursor, a row added
 * above the finish line recorded when the relation was first touched, and a row deleted after its piece are left to
 * catch-up, and the store holds exactly that difference from the brain (checked row by row against the primary, not
 * by counters alone); a producer that appends faster than the copy cannot keep the seed from finishing (the finish
 * line, with single and composite keys, with a deleted bound and with a row inserted behind the cursor); children of
 * a page created after the pages piece defer as `missing_parent_page`, a key swap or a re-numbered chunk defers as
 * `natural_key_collision`, each counted by relation and reason, even when many race rows sit in one 4,000-row import
 * call (no `split_limit`, no one call per row); `seed.json` names a deleted source as the
 * `not_caught_up` row for `sources` and says `catch_up: 'required'`; the preflight probe names a gap table that holds
 * rows and the command says the brain can be shadowed but not swapped while they exist; replay (`runSeed`) still
 * reads every batch in one REPEATABLE READ read-only transaction.
 * Regression it catches: a seed that reads one stale snapshot, one that never ends on a growing relation, one that
 * stops or silently drops rows on a live-brain race, one that reports a race as converged, a missing probe line.
 * Not covered elsewhere: test/shadow-seed-pieces.test.ts seeds a quiet brain (resume, crash receipts); the
 * convergence after `start --yes` (follower and reconcile) is the Postgres and bench lanes' evidence, not this file's.
 *
 * Needs the addon `bun run rust:build` writes; skips without it (GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes that an
 * error). The old snapshot isolation against a concurrent writer needs two connections: test/e2e/shadow-seed.test.ts.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runEngineShadow } from '../src/commands/engine-shadow.ts';
import { runPieceSeed, type PieceEvent, type PieceSeedOptions } from '../src/shadow/seed-pieces.ts';
import { runSeed } from '../src/shadow/seed.ts';
import { shadowBrainKey, shadowDirFor } from '../src/shadow/state.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { fillSeedFixture } from './helpers/shadow-seed-fixture.ts';
import {
  fillNotes, HAVE_ADDON, nameRows, openStore, pageId, planOf, rustAddon, seedOpts, storeVersusPrimary, withRustEngine, type Diff, type Store,
} from './helpers/shadow-seed-live-kit.ts';
import { withEnv } from './helpers/with-env.ts';

// The shared kit throws on GBRAIN_TEST_RUST_ADDON_REQUIRED; the CI shadow lane also sets the other name, so this file checks it too.
if (!HAVE_ADDON && process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1') throw new Error('GBRAIN_TEST_REQUIRE_RUST_ADDON=1 but the Rust addon is not built; run bun run rust:build');
const withAddon = test.skipIf(!HAVE_ADDON);
const SEED_ID = 'seed-live';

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
  const d = mkdtempSync(join(tmpdir(), 'gbrain-seed-live-'));
  dirs.push(d);
  return d;
}

interface Seeded {
  res: Awaited<ReturnType<typeof runPieceSeed>>;
  dir: string;
  store: Store;
  /** The store against the primary as it is now, for one relation. */
  diff(relation: string, names?: Map<string, string>): Promise<Diff>;
  /** Reads through the Rust engine, the way a user sees the store. Closes the store first (one opener at a time): `diff` is unusable after. */
  viaRust<T>(fn: (rust: BrainEngine) => Promise<T>): Promise<T>;
}

/** Runs a piece seed (one-row pieces and calls) with `extra`, and hands the finished store to `check` before it closes. */
async function seeded(extra: Partial<PieceSeedOptions>, check: (s: Seeded) => Promise<void>, dir = tempDir()): Promise<void> {
  const plan = await planOf();
  const store = await openStore(dir);
  let open = true;
  const close = async () => { if (open) { open = false; await store.close(); } };
  try {
    const res = await runPieceSeed(primary, store, seedOpts(dir, { seedId: SEED_ID, ...extra }));
    await check({
      res, dir, store,
      diff: (relation, names) => storeVersusPrimary(primary, store, plan, SEED_ID, relation, names),
      viaRust: async fn => { await close(); return withRustEngine(join(dir, 'store'), fn); },
    });
  } finally {
    await close();
  }
}

const NONE: Diff = { missing: [], stale: [], extra: [] };
const sql = (text: string, params: unknown[] = []) => primary.executeRaw(text, params);

/** Runs `write` once, right after the `n`th import call of `relation` committed. */
function after(relation: string, n: number, write: () => Promise<void>): Partial<PieceSeedOptions> {
  return { faults: { afterImport: async (r, call) => { if (r === relation && call === n) await write(); } } };
}

describe('writes while the seed copies', () => {
  withAddon('a row changed ahead of the cursor is copied as it is now; one changed behind it is left stale for catch-up', async () => {
    await fillNotes(primary, 8);
    const ahead = await pageId(primary, 'notes/note-007');
    const behind = await pageId(primary, 'people/alice-example');
    await seeded(after('pages', 3, async () => {
      await sql(`UPDATE pages SET title = 'Changed while seeding', compiled_truth = 'Rewritten body' WHERE id = $1`, [ahead]);
      await sql(`UPDATE pages SET title = 'Changed after its copy' WHERE id = $1`, [behind]);
    }), async ({ res, diff, viaRust }) => {
      // Exactly one page differs: the one already copied. The one changed ahead of the cursor was read after the write.
      expect(await diff('pages')).toEqual({ ...NONE, stale: [String(behind)] });
      expect(res.record.relations.pages!.rows_read).toBe(10);
      expect(res.record.convergence.catch_up).toBe('required');
      expect(res.record.deferred).toEqual({});
      await viaRust(async rust => {
        expect((await rust.getPage('notes/note-007'))?.title).toBe('Changed while seeding');
        expect((await rust.getPage('notes/note-007'))?.compiled_truth).toBe('Rewritten body');
        // The page changed behind the cursor still reads as it was when copied: the seed does not claim it caught up.
        expect((await rust.getPage('people/alice-example'))?.title).toBe('Alice Example');
      });
    });
  });

  withAddon('a page created after the pages piece defers its tag, link, timeline entry and chunk as missing_parent_page', async () => {
    await fillNotes(primary, 4);
    await primary.upsertChunks('notes/note-001', [{ chunk_index: 0, chunk_text: 'chunk of an old page', chunk_source: 'compiled_truth' }]);
    // The page appears after pages is done and before tags, links, timeline and chunks start: their finish lines include its rows.
    await seeded(after('pages', 6, async () => {
      await primary.putPage('late/new-page', { type: 'note', title: 'Late', compiled_truth: 'Created mid-seed', timeline: '' });
      await primary.addTag('late/new-page', 'late-tag');
      await primary.addLink('late/new-page', 'notes/note-001', 'cites', 'mentions');
      await primary.addTimelineEntry('late/new-page', { date: '2026-04-01', source: 'note', summary: 'late entry' });
      await primary.upsertChunks('late/new-page', [{ chunk_index: 0, chunk_text: 'chunk of the late page', chunk_source: 'compiled_truth' }]);
    }), async ({ res, diff }) => {
      const late = String(await pageId(primary, 'late/new-page'));
      expect(await diff('pages')).toEqual({ ...NONE, missing: [late] });
      expect(res.record.deferred).toEqual({
        tags: { missing_parent_page: 1 }, links: { missing_parent_page: 1 },
        timeline_entries: { missing_parent_page: 1 }, content_chunks: { missing_parent_page: 1 },
      });
      // Every other row of those relations was copied: the deferred row is the whole difference.
      for (const relation of ['tags', 'links', 'timeline_entries', 'content_chunks']) expect((await diff(relation)).missing.length).toBe(1);
      for (const relation of ['tags', 'links', 'timeline_entries', 'content_chunks']) expect({ ...(await diff(relation)), missing: [] as string[] }).toEqual(NONE);
      const deferredRows = res.record.convergence.not_caught_up.filter(n => n.kind === 'deferred');
      expect(deferredRows.map(n => `${n.relation}:${n.rows}`).sort()).toEqual(['content_chunks:1', 'links:1', 'tags:1', 'timeline_entries:1']);
      expect(deferredRows.every(n => n.reason.includes('missing_parent_page') && n.reason.includes('full reconcile'))).toBe(true);
      // The progress counts the deferred rows as read, not stored: the inventory check before seed.json agreed.
      expect(res.record.relations.tags!.rows_read - res.record.relations.tags!.imported).toBe(1);
    });
  });

  withAddon('a code edge of a chunk created after the chunks piece defers as missing_parent_chunk and the seed still finishes', async () => {
    await fillNotes(primary, 4);
    await primary.upsertChunks('notes/note-001', [{ chunk_index: 0, chunk_text: 'chunk of an old page', chunk_source: 'compiled_truth' }]);
    const chunkOf = async (slug: string) => Number((await sql(
      `SELECT c.id FROM content_chunks c JOIN pages p ON p.id = c.page_id WHERE p.slug = $1`, [slug]) as Array<{ id: number }>)[0]!.id);
    const old = await chunkOf('notes/note-001');
    await sql(`INSERT INTO code_edges_chunk (from_chunk_id, to_chunk_id, from_symbol_qualified, to_symbol_qualified, edge_type, source_id)
      VALUES ($1, $1, 'a.old', 'a.old', 'calls', 'default')`, [old]);
    // A code import after content_chunks is done and before the code edges start: its new chunk is missing in the
    // store, so its edges name a chunk the store has never seen.
    await seeded(after('links', 1, async () => {
      await primary.upsertChunks('notes/note-002', [{ chunk_index: 0, chunk_text: 'chunk of a code import', chunk_source: 'compiled_truth' }]);
      const fresh = await chunkOf('notes/note-002');
      await sql(`INSERT INTO code_edges_chunk (from_chunk_id, to_chunk_id, from_symbol_qualified, to_symbol_qualified, edge_type, source_id)
        VALUES ($1, $2, 'a.old', 'b.new', 'calls', 'default')`, [old, fresh]);
      await sql(`INSERT INTO code_edges_symbol (from_chunk_id, from_symbol_qualified, to_symbol_qualified, edge_type, source_id)
        VALUES ($1, 'b.new', 'c.other', 'calls', 'default')`, [fresh]);
    }), async ({ res, dir }) => {
      expect(res.record.deferred).toEqual({ code_edges_chunk: { missing_parent_chunk: 1 }, code_edges_symbol: { missing_parent_chunk: 1 } });
      // The edge between two copied chunks is stored; only the deferred edges are left to catch-up.
      expect(res.record.relations.code_edges_chunk!.rows_read - res.record.relations.code_edges_chunk!.imported).toBe(1);
      const deferredRows = res.record.convergence.not_caught_up.filter(n => n.kind === 'deferred');
      expect(deferredRows.map(n => `${n.relation}:${n.rows}`).sort()).toEqual(['code_edges_chunk:1', 'code_edges_symbol:1']);
      expect(deferredRows.every(n => n.reason.includes('missing_parent_chunk') && n.reason.includes('full reconcile'))).toBe(true);
      expect(existsSync(join(dir, 'seed.json'))).toBe(true);
    });
  });

  withAddon('swapping two pages\' slugs across the cursor defers the colliding page, and its children follow it', async () => {
    await fillNotes(primary, 6);
    const early = await pageId(primary, 'notes/note-000');
    const late = await pageId(primary, 'notes/note-003');
    await seeded(after('pages', early, async () => {
      // `early` is copied already (cursor at its id); `late` is not. They trade slugs.
      await sql(`UPDATE pages SET slug = 'swap/tmp' WHERE id = $1`, [early]);
      await sql(`UPDATE pages SET slug = 'notes/note-000' WHERE id = $1`, [late]);
      await sql(`UPDATE pages SET slug = 'notes/note-003' WHERE id = $1`, [early]);
    }), async ({ res, diff }) => {
      // The store holds `early` under the slug `late` now owns, so `late` cannot be stored: one natural-key collision.
      expect(res.record.deferred.pages).toEqual({ natural_key_collision: 1 });
      expect(await diff('pages')).toEqual({ missing: [String(late)], stale: [String(early)], extra: [] });
      // Its tag, timeline entry and the links from it and to it name a page the store lacks.
      expect(res.record.deferred.tags).toEqual({ missing_parent_page: 1 });
      expect(res.record.deferred.timeline_entries).toEqual({ missing_parent_page: 1 });
      expect(res.record.deferred.links).toEqual({ missing_parent_page: 2 });
      const pages = res.record.convergence.not_caught_up.find(n => n.relation === 'pages' && n.kind === 'deferred');
      expect(pages).toMatchObject({ rows: 1 });
      expect(pages!.reason).toContain('natural_key_collision');
    });
  });

  withAddon('a page re-chunked mid-seed: the new chunk that takes the copied chunk\'s index defers as natural_key_collision', async () => {
    await fillSeedFixture(primary);
    await primary.upsertChunks('people/alice-example', [
      { chunk_index: 0, chunk_text: 'first chunk', chunk_source: 'compiled_truth' },
      { chunk_index: 1, chunk_text: 'second chunk', chunk_source: 'compiled_truth' },
    ]);
    const [a, b] = (await sql(`SELECT id FROM content_chunks ORDER BY id`)).map(r => String((r as { id: number }).id));
    const names = await nameRows(primary, await planOf(), 'content_chunks');
    await seeded(after('content_chunks', 1, async () => {
      // The page is re-chunked: the first chunk is gone and the second takes index 0, a key the store still holds for the first.
      await sql(`DELETE FROM content_chunks WHERE id = $1`, [a]);
      await sql(`UPDATE content_chunks SET chunk_index = 0 WHERE id = $1`, [b]);
    }), async ({ res, diff }) => {
      expect(await diff('content_chunks', names)).toEqual({ missing: [b!], stale: [], extra: [a!] });
      expect(res.record.deferred).toEqual({ content_chunks: { natural_key_collision: 1 } });
      expect(res.record.relations.content_chunks!.rows_read).toBe(2);
      expect(res.record.convergence.not_caught_up.find(n => n.relation === 'content_chunks' && n.kind === 'deferred')).toMatchObject({ rows: 1 });
    });
  });

  withAddon('a page deleted and created again under the same slug is left to catch-up, with its new tag deferred', async () => {
    await fillNotes(primary, 6);
    const old = await pageId(primary, 'notes/note-004');
    const names = await nameRows(primary, await planOf(), 'pages');
    await seeded(after('pages', 3, async () => {
      await primary.deletePage('notes/note-004');
      await primary.putPage('notes/note-004', { type: 'note', title: 'Note 4 again', compiled_truth: 'Recreated', timeline: '' });
      await primary.addTag('notes/note-004', 'recreated');
    }), async ({ res, diff, viaRust }) => {
      const fresh = String(await pageId(primary, 'notes/note-004'));
      expect(Number(fresh)).toBeGreaterThan(old);
      // The old page was never copied and the new one is above the finish line: the store simply lacks the slug.
      expect(await diff('pages', names)).toEqual({ ...NONE, missing: [fresh] });
      // Its tag was created inside the tags interval, and names a page the store does not hold.
      expect(res.record.deferred.tags).toEqual({ missing_parent_page: 1 });
      await viaRust(async rust => {
        expect(await rust.getPage('notes/note-004')).toBeNull();
        expect((await rust.getPage('notes/note-003'))?.title).toBe('Note 3');
      });
    });
  });

  withAddon('a link moved ahead of the cursor is copied at its new target; one moved behind it keeps the old target for catch-up', async () => {
    await fillNotes(primary, 8);
    const links = await sql(`SELECT l.id, f.slug AS from_slug FROM links l JOIN pages f ON f.id = l.from_page_id ORDER BY l.id`) as Array<{ id: number; from_slug: string }>;
    const [first, last] = [links[0]!, links[links.length - 1]!];
    const target = await pageId(primary, 'notes/note-005');
    await seeded(after('links', 1, async () => {
      await sql(`UPDATE links SET to_page_id = $2 WHERE id = $1`, [last.id, target]);
      await sql(`UPDATE links SET to_page_id = $2 WHERE id = $1`, [first.id, target]);
    }), async ({ res, diff, viaRust }) => {
      expect(await diff('links')).toEqual({ ...NONE, stale: [String(first.id)] });
      expect(res.record.relations.links!.rows_read).toBe(links.length);
      await viaRust(async rust => {
        const out = async (slug: string) => (await rust.getLinks(slug)).map(l => l.to_slug);
        expect(await out(last.from_slug)).toEqual(['notes/note-005']);
        // `first` was copied before the move; the store still has the old target.
        expect(await out(first.from_slug)).toEqual(['companies/acme-example']);
      });
    });
  });

  withAddon('a deleted source after its piece is a named not_caught_up row for sources, with the reseed way out', async () => {
    await fillSeedFixture(primary);
    await sql(`INSERT INTO sources (id, name) VALUES ('scratch-src', 'scratch')`);
    const names = await nameRows(primary, await planOf(), 'sources');
    await seeded(after('pages', 1, async () => { await sql(`DELETE FROM sources WHERE id = 'scratch-src'`); }), async ({ res, diff }) => {
      // The store keeps the source the brain no longer has: catch-up cannot remove a source.
      expect(await diff('sources', names)).toEqual({ ...NONE, extra: ['scratch-src'] });
      const row = res.record.convergence.not_caught_up.find(n => n.relation === 'sources');
      expect(row).toMatchObject({ kind: 'source_delete', rows: null });
      expect(row!.reason).toContain('unsupported, relation sources');
      expect(row!.reason).toContain('seed --reseed --yes');
      expect(res.record.convergence).toMatchObject({ point: 'coverage_valid_no_obligations', catch_up: 'required' });
    });
  });

  /**
   * The bound on import attempts for one call of n rows that defers d rows, when every failing part holds a row that
   * fails alone (a live-brain race): 1 + 2·d·⌈log2 n⌉. Each failing part is split once, and every split part lies on the
   * path to a deferred row, so each deferred row costs at most ⌈log2 n⌉ splits of two calls each.
   */
  const attemptBound = (n: number, d: number): number => 1 + 2 * d * Math.ceil(Math.log2(Math.max(2, n)));

  /** 4000 extra tags on one page; after pages are copied, the tags at `picks` move to pages the store does not hold yet. */
  async function scatteredRace(picks: (i: number) => boolean, check: (res: Seeded['res'], attempts: number, diff: Seeded['diff']) => Promise<void>): Promise<void> {
    await fillNotes(primary, 2);
    const host = await pageId(primary, 'notes/note-000');
    await sql(`INSERT INTO tags (page_id, tag) SELECT $1, 'bulk-' || lpad(g::text, 4, '0') FROM generate_series(1, 4000) g`, [host]);
    const bulk = (await sql(`SELECT id FROM tags WHERE tag LIKE 'bulk-%' ORDER BY id`)).map(r => Number((r as { id: number }).id));
    const moved = bulk.filter((_, i) => picks(i));
    const late = after('pages', 1, async () => {
      for (const [i, id] of moved.entries()) {
        await primary.putPage(`late/scatter-${i}`, { type: 'note', title: `Late ${i}`, compiled_truth: 'Created mid-seed', timeline: '' });
        await sql(`UPDATE tags SET page_id = (SELECT id FROM pages WHERE slug = $1) WHERE id = $2`, [`late/scatter-${i}`, id]);
      }
    });
    let attempts = 0;
    const faults = { ...late.faults, beforeImport: (r: string) => { if (r === 'tags') attempts++; } };
    // One piece and one import call hold every tag (4003 rows).
    await seeded({ batchRows: 5000, pieceMaxBytes: 64 * 1024 * 1024, pieceStartRows: 5000, faults, onEvent: e => { if (e.kind === 'piece' && e.relation === 'tags') expect(e.rows).toBe(4003); } },
      async ({ res, diff }) => {
        expect(res.record.deferred).toEqual({ tags: { missing_parent_page: moved.length } });
        expect(res.record.relations.tags!.rows_read - res.record.relations.tags!.imported).toBe(moved.length);
        expect((await diff('tags')).missing.length).toBe(moved.length);
        expect({ ...(await diff('tags')), missing: [] as string[] }).toEqual(NONE);
        await check(res, attempts, diff);
      });
  }

  withAddon('race rows at both ends of one large import call all defer: finding the first does not use up the split for the rest', async () => {
    // One race row at the start costs a full path of halvings; the others sit in the far half of the call.
    await scatteredRace(i => i === 0 || i === 3000 || i === 3500, async (_res, attempts) => {
      expect(attempts).toBeLessThanOrEqual(attemptBound(4003, 3));
    });
  });

  withAddon('20 race rows spread through one large import call all defer, without one call per row for the good rows', async () => {
    await scatteredRace(i => i % 200 === 100, async (_res, attempts) => {
      // The code before the refund made 3,793 attempts here (with 40 race rows) against this bound of 961.
      expect(attempts).toBeLessThanOrEqual(attemptBound(4003, 20));
    });
  });
});

describe('the finish line', () => {
  withAddon('a producer that appends faster than the copy cannot stop the seed finishing; its rows are left to catch-up', async () => {
    await fillNotes(primary, 5);
    const before = Number((await sql(`SELECT count(*)::int AS n FROM pages`))[0]!.n);
    const ac = new AbortController();
    let calls = 0;
    let produced = 0;
    await seeded({
      signal: ac.signal,
      faults: {
        afterImport: async relation => {
          // Three new pages per copied page: the table grows faster than the copy reads it.
          if (relation !== 'pages') return;
          if (++calls > 100) ac.abort();
          for (let i = 0; i < 3; i++) await primary.putPage(`flood/page-${produced++}`, { type: 'note', title: 'Flood', compiled_truth: 'x', timeline: '' });
        },
      },
    }, async ({ res, diff }) => {
      expect(ac.signal.aborted).toBe(false);
      expect(calls).toBe(before);
      expect(res.record.relations.pages!.rows_read).toBe(before);
      const d = await diff('pages');
      expect(d.stale).toEqual([]);
      expect(d.extra).toEqual([]);
      expect(d.missing.length).toBe(produced);
      expect(produced).toBe(before * 3);
    });
  });

  withAddon('a row inserted behind the cursor and a deleted bound: the seed finishes, the behind row is left to catch-up', async () => {
    await fillNotes(primary, 8);
    // Free a low tag id now, so a later insert lands behind the cursor.
    const [gone] = await sql(`SELECT id FROM tags ORDER BY id LIMIT 1 OFFSET 1`) as Array<{ id: number }>;
    await sql(`DELETE FROM tags WHERE id = $1`, [gone!.id]);
    const names = await nameRows(primary, await planOf(), 'pages');
    const [top] = await sql(`SELECT id, slug FROM pages ORDER BY id DESC LIMIT 1`) as Array<{ id: number; slug: string }>;
    const bound = await sql(`SELECT max(id)::int AS id FROM tags`) as Array<{ id: number }>;
    const alice = await pageId(primary, 'people/alice-example');
    await seeded({
      faults: {
        afterImport: async (relation, call) => {
          if (relation === 'pages' && call === 2) await primary.deletePage(top!.slug);
          if (relation === 'tags' && call === 5) {
            await sql(`INSERT INTO tags (id, page_id, tag) VALUES ($1, $2, 'behind-the-cursor')`, [gone!.id, alice]);
            // The highest tag id, which is the recorded finish line of tags, is deleted before it is copied.
            await sql(`DELETE FROM tags WHERE id = $1`, [bound[0]!.id]);
          }
        },
      },
    }, async ({ res, diff }) => {
      // The one stale page is the one the tag insert touched (its trigger bumps `updated_at` of the tagged page).
      expect(await diff('pages', names)).toEqual({ ...NONE, stale: [String(alice)] });
      expect(res.record.relations.pages!.rows_read).toBe(9);
      const tags = await diff('tags');
      expect(tags).toEqual({ ...NONE, missing: [String(gone!.id)] });
      expect(res.record.deferred).toEqual({});
    });
  });

  withAddon('composite keys: rows above the bound and behind the cursor are left to catch-up, a deleted bound is not waited for', async () => {
    await fillSeedFixture(primary);
    const rename = (from: string, to: string) => sql(`INSERT INTO slug_rename_history (source_id, old_slug, new_slug) VALUES ('default', $1, $2)`, [from, to]);
    for (const [a, b] of [['b/one', 'b/two'], ['c/one', 'c/two'], ['d/one', 'd/two'], ['m/one', 'm/two'], ['z/one', 'z/two']]) await rename(a!, b!);
    await seeded({
      faults: {
        afterImport: async (relation, call) => {
          if (relation !== 'slug_rename_history' || call !== 2) return;
          await rename('zz/above', 'zz/bound');
          await rename('a/behind', 'a/cursor');
          await sql(`DELETE FROM slug_rename_history WHERE old_slug = 'z/one'`);
        },
      },
    }, async ({ res, diff }) => {
      const d = await diff('slug_rename_history');
      expect(d.stale).toEqual([]);
      expect(d.extra).toEqual([]);
      // Keys read default/<old>/<new>: the row above the old maximum and the row sorted before the cursor.
      expect(d.missing).toEqual(['default/a/behind/a/cursor', 'default/zz/above/zz/bound']);
      expect(res.record.relations.slug_rename_history!.rows_read).toBe(4);
    });
  });
});

describe('the preflight gap probe', () => {
  withAddon('a gap row in a belief table is named before the first import, and the seed goes on', async () => {
    await fillSeedFixture(primary);
    await sql(`INSERT INTO belief_commit_marks (publication_id, observed_at) VALUES (gen_random_uuid(), now())`);
    try {
      const events: PieceEvent[] = [];
      const order: string[] = [];
      await seeded({
        onEvent: e => { events.push(e); order.push(e.kind); },
        faults: { beforeImport: () => { order.push('import'); } },
      }, async ({ res }) => {
        expect(events.find(e => e.kind === 'gap_probe')?.detail).toBe('belief_commit_marks');
        // The probe is reported before any import call.
        expect(order.indexOf('gap_probe')).toBeLessThan(order.indexOf('import'));
        expect(res.record.preflight_gap_tables).toEqual(['belief_commit_marks']);
        // The seed continued: the counted rows keep the brain from swapping.
        expect(res.record.unseeded_gap_rows.belief_commit_marks).toBe(1);
        expect(res.record.convergence.not_caught_up.find(n => n.relation === 'belief_commit_marks')).toMatchObject({ kind: 'gap_table', rows: 1 });
      });
    } finally {
      await sql('DELETE FROM belief_commit_marks');
    }
  });

  withAddon('the command prints the presence of a belief gap row and says the brain can be shadowed but not swapped, and goes on', async () => {
    await fillSeedFixture(primary);
    await sql(`INSERT INTO belief_commit_marks (publication_id, observed_at) VALUES (gen_random_uuid(), now())`);
    const home = tempDir();
    try {
      await withEnv({ GBRAIN_HOME: home, GBRAIN_SHADOW_SEED_BUDGET_MINUTES: undefined }, async () => {
        const config = { engine: 'pglite' as const, database_path: join(home, 'brain.pglite') };
        const out: string[] = [];
        const err: string[] = [];
        const kept = Object.create(primary, { disconnect: { value: async () => undefined } }) as BrainEngine;
        const code = await runEngineShadow(['seed'], {
          config: () => config, loadAddon: async () => ({ ok: true as const, addon: await rustAddon() as never }), openPrimary: async () => kept,
          out: l => out.push(l), err: l => err.push(l),
        });
        const text = [...err, ...out].join('\n');
        // The seed went on and finished: the whole shadow directory is a whole seed.
        expect(code).toBe(0);
        expect(existsSync(join(shadowDirFor(shadowBrainKey(config)!), 'seed.json'))).toBe(true);
        // A user sees which gap table holds rows, and what that means for the swap.
        const line = text.split('\n').find(l => l.includes('belief_commit_marks') && /shadow/i.test(l) && /swap/i.test(l) && !l.includes('unseeded gap rows'));
        expect(line).toBeDefined();
        expect(line).toMatch(/not (be )?swapped/);
      });
    } finally {
      await sql('DELETE FROM belief_commit_marks');
    }
  });

  withAddon('with --json the gap warning rides in the envelope\'s warnings and on stderr, and stdout is one JSON document', async () => {
    await fillSeedFixture(primary);
    await sql(`INSERT INTO belief_commit_marks (publication_id, observed_at) VALUES (gen_random_uuid(), now())`);
    const home = tempDir();
    try {
      await withEnv({ GBRAIN_HOME: home, GBRAIN_SHADOW_SEED_BUDGET_MINUTES: undefined }, async () => {
        const config = { engine: 'pglite' as const, database_path: join(home, 'brain.pglite') };
        const out: string[] = [];
        const err: string[] = [];
        const kept = Object.create(primary, { disconnect: { value: async () => undefined } }) as BrainEngine;
        const code = await runEngineShadow(['seed', '--json'], {
          config: () => config, loadAddon: async () => ({ ok: true as const, addon: await rustAddon() as never }), openPrimary: async () => kept,
          out: l => out.push(l), err: l => err.push(l),
        });
        expect(code).toBe(0);
        const doc = JSON.parse(out.join('\n')) as { warnings: string[] };
        const gap = (l: string) => l.includes('belief_commit_marks') && /not (be )?swapped/.test(l);
        expect(doc.warnings.filter(gap)).toHaveLength(1);
        expect(err.some(gap)).toBe(true);
      });
    } finally {
      await sql('DELETE FROM belief_commit_marks');
    }
  });
});

describe('replay (snapshot mode)', () => {
  withAddon('runSeed reads every batch in one read-only REPEATABLE READ transaction, so a write after the first batch cannot reach it', async () => {
    await fillNotes(primary, 6);
    const transactions: Array<{ readOnly: boolean | undefined; statements: string[] }> = [];
    const seen = new Set<string>();
    const view = Object.create(primary, {
      transaction: {
        value: (fn: (tx: BrainEngine) => Promise<unknown>, o?: { readOnly?: boolean }) => {
          const entry = { readOnly: o?.readOnly, statements: [] as string[] };
          transactions.push(entry);
          return primary.transaction(tx => fn(Object.create(tx, {
            executeRaw: { value: (text: string, params?: unknown[]) => { entry.statements.push(text); return tx.executeRaw(text, params as never); } },
          }) as BrainEngine), o as never);
        },
      },
    }) as BrainEngine;
    const dir = tempDir();
    const store = await openStore(dir);
    try {
      const record = await runSeed(view, store, {
        primaryEngine: 'pglite', batchRows: 2, seedId: 'seed-replay',
        onBatch: async relation => { seen.add(relation); },
      });
      expect(record.relations.pages!.rows_read).toBe(8);
      expect(record.digests).toBe(true);
    } finally {
      await store.close();
    }
    // Several batches per relation (two rows each), one transaction in all.
    expect(seen.has('pages')).toBe(true);
    expect(transactions.length).toBe(1);
    expect(transactions[0]!.readOnly).toBe(true);
    expect(transactions[0]!.statements[0]).toBe('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    // The piece runner on the same brain reads in many transactions (its pieces are not one snapshot).
    const piecesTx: unknown[] = [];
    const piecesView = Object.create(primary, {
      transaction: { value: (fn: never, o: never) => { piecesTx.push(1); return primary.transaction(fn, o); } },
    }) as BrainEngine;
    const dir2 = tempDir();
    const store2 = await openStore(dir2);
    try {
      await runPieceSeed(piecesView, store2, seedOpts(dir2, { seedId: 'seed-pieces', batchRows: 2, pieceMaxBytes: 1 }));
    } finally {
      await store2.close();
    }
    expect(piecesTx.length).toBeGreaterThan(20);
  });
});
