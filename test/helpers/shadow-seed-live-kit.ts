/**
 * Shared pieces of test/shadow-seed-live.test.ts and test/shadow-seed-safety.test.ts: the real addon, a piece seed into
 * a real Rust store from a real PGLite primary, and a row-by-row comparison of the store with the primary.
 *
 * `storeVersusPrimary` is the exact-state oracle of those files. For one relation it reads every primary row, computes
 * the sort key and row digest the store keeps for it, reads every entry of the store, and names, by key, the rows the
 * store lacks (`missing`), holds in an older version (`stale`) or still holds although the primary dropped them
 * (`extra`). That difference is precisely what the follower and the full reconcile must repair after `start --yes`.
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRustAddon, type RustAddon } from '../../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../../src/core/rust-engine/addon-target.ts';
import { openRustStore, type SeedPlan } from '../../src/core/rust-engine/store.ts';
import { openRustEngine } from '../../src/core/rust-engine.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { readKeysetRows } from '../../src/core/persistence/graduation-digest.ts';
import { rowDigest, sortKey } from '../../src/shadow/follow-digest.ts';
import type { PieceSeedOptions, PieceTarget } from '../../src/shadow/seed-pieces.ts';
import { relationRead, type SeedRecord } from '../../src/shadow/seed.ts';
import { fillSeedFixture } from './shadow-seed-fixture.ts';

const TARGET = detectAddonTarget();
export const BUILT = join(import.meta.dir, '..', '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
export const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') {
  throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${BUILT} does not exist; run bun run rust:build`);
}

let addon: RustAddon | undefined;
export async function rustAddon(): Promise<RustAddon> {
  addon ??= await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
  return addon;
}

export type Store = PieceTarget & { close(): Promise<void> };

export async function openStore(dir: string): Promise<Store> {
  return await openRustStore(await rustAddon(), join(dir, 'store')) as unknown as Store;
}

/** Options for one piece seed run: one-row import calls and one-row pieces (`pieceMaxBytes: 1`) unless `extra` says otherwise. */
export function seedOpts(dir: string, extra: Partial<PieceSeedOptions> = {}): PieceSeedOptions {
  return { dir, storePath: join(dir, 'store'), brain: 'host', primaryEngine: 'pglite', addonBuild: 'test-build', batchRows: 1, budgetMs: null, pieceMaxBytes: 1, ...extra };
}

/** More rows than one import call, across pages, links, tags and timeline entries: `n` notes chained by links. */
export async function fillNotes(primary: BrainEngine, n: number): Promise<void> {
  await fillSeedFixture(primary);
  for (let i = 0; i < n; i++) {
    const slug = `notes/note-${String(i).padStart(3, '0')}`;
    await primary.putPage(slug, { type: 'note', title: `Note ${i}`, compiled_truth: `Body ${i} about widgets`, timeline: '' });
    await primary.addTag(slug, `tag-${i % 3}`);
    if (i > 0) await primary.addLink(slug, `notes/note-${String(i - 1).padStart(3, '0')}`, 'follows', 'mentions');
    await primary.addTimelineEntry(slug, { date: '2026-03-01', source: 'note', summary: `entry ${i}` });
  }
}

export async function planOf(): Promise<SeedPlan> {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-seed-plan-'));
  const store = await openRustStore(await rustAddon(), join(dir, 'store'));
  try { return await store.seedPlan(); } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

export interface RowRef { key: string; sort: string; digest: string }

/** Every primary row of `relation` with the sort key and digest the store keeps for it. */
export async function primaryRows(primary: BrainEngine, plan: SeedPlan, relation: string): Promise<RowRef[]> {
  const keyNames = plan.relations.find(r => r.relation === relation)!.key;
  const read = await relationRead(primary, relation, keyNames);
  const out: RowRef[] = [];
  let after: readonly string[] | null = null;
  for (;;) {
    const rows = await readKeysetRows(primary, read, after, 500);
    for (const r of rows) out.push({ key: r.key.join('/'), sort: sortKey(read.key, r.key).toString('hex'), digest: rowDigest(r.values).toString('hex') });
    if (rows.length < 500) return out;
    after = rows[rows.length - 1]!.key;
  }
}

/** Every entry of `relation` the store holds for the seed, as sort key to digest. */
export async function storeEntries(store: Store, seedId: string, relation: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  let lo: string | null = null;
  for (;;) {
    const got = await store.relationEntries(seedId, relation, lo, null, 5000);
    for (const e of got) out.set(e.sort, e.digest);
    if (got.length < 5000) return out;
    lo = `${got[got.length - 1]!.sort}00`;
  }
}

export interface Diff { missing: string[]; stale: string[]; extra: string[] }

/**
 * The store compared with the primary as both hold the relation now. Keys come from `names` (sort key to key text,
 * collected from the primary before and after the writes), so a row only the store holds is still named by its key.
 */
export async function storeVersusPrimary(
  primary: BrainEngine, store: Store, plan: SeedPlan, seedId: string, relation: string, names: Map<string, string> = new Map(),
): Promise<Diff> {
  const rows = await primaryRows(primary, plan, relation);
  for (const r of rows) names.set(r.sort, r.key);
  const held = await storeEntries(store, seedId, relation);
  const diff: Diff = { missing: [], stale: [], extra: [] };
  for (const r of rows) {
    const d = held.get(r.sort);
    if (d === undefined) diff.missing.push(r.key);
    else if (d !== r.digest) diff.stale.push(r.key);
  }
  const live = new Set(rows.map(r => r.sort));
  for (const sort of held.keys()) if (!live.has(sort)) diff.extra.push(names.get(sort) ?? `?${sort}`);
  return diff;
}

/** sort key to key text of the primary's rows now: take it before a write that deletes rows. */
export async function nameRows(primary: BrainEngine, plan: SeedPlan, relation: string, into: Map<string, string> = new Map()): Promise<Map<string, string>> {
  for (const r of await primaryRows(primary, plan, relation)) into.set(r.sort, r.key);
  return into;
}

/** The id of a page by slug (the key of `pages`, `links.from_page_id` and so on). */
export async function pageId(primary: BrainEngine, slug: string): Promise<number> {
  const [row] = await primary.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', [slug]);
  return Number(row!.id);
}

/** The Rust engine on a seeded store, for reads the way a user sees them. */
export async function withRustEngine<T>(storePath: string, fn: (rust: BrainEngine) => Promise<T>): Promise<T> {
  const rust = openRustEngine({ addon: await rustAddon(), databasePath: storePath });
  await rust.connect({ engine: 'pglite', database_path: storePath } as never);
  try { return await fn(rust as unknown as BrainEngine); } finally { await rust.disconnect(); }
}

/** Counters that must agree between runs that end in the same store. */
export function counters(r: SeedRecord): Record<string, unknown> {
  return Object.fromEntries(Object.entries(r.relations).map(([k, v]) => [k, { rows_read: v.rows_read, imported: v.imported, skipped: v.skipped, dropped: v.dropped, unmapped: v.unmapped_columns }]));
}
