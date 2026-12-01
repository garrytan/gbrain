/**
 * Shared setup for the replay piece-seed tests (test/shadow-replay-resume.serial.test.ts and its crash child): a
 * PGLite brain with synthetic pages under a temp GBRAIN_HOME, capture on, and the nightly replay's real dependencies
 * with optional wrappers on the primary and the Rust store. Synthetic data only.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runEngineShadow } from '../../src/commands/engine-shadow.ts';
import { nightlyDeps } from '../../src/commands/engine-shadow-replay.ts';
import { createEngine } from '../../src/core/engine-factory.ts';
import { constructEngine } from '../../src/core/engine-construct.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { EngineConfig } from '../../src/core/types.ts';
import { loadRustEngineAddon } from '../../src/core/rust-engine/addon-loader.ts';
import { openRustStore } from '../../src/core/rust-engine/store.ts';
import { basesDir, readEpoch } from '../../src/shadow/capture.ts';
import { captureDir } from '../../src/shadow/capture-state.ts';
import type { NightlyDeps } from '../../src/shadow/replay-run.ts';
import { shadowBrainKey, shadowDirFor } from '../../src/shadow/state.ts';

export interface ReplayBrain { home: string; config: EngineConfig; key: string; shadowDir: string; cap: string; io: { out: (l: string) => void; err: (l: string) => void; config: () => EngineConfig } }

export async function makeReplayBrain(home: string, pages = 24): Promise<ReplayBrain> {
  const config = { engine: 'pglite', database_path: join(home, 'brain.pglite') } as EngineConfig;
  const { saveConfig } = await import('../../src/core/config.ts');
  saveConfig(config as never);
  const bare = await createEngine(config);
  await bare.connect(config);
  await bare.initSchema();
  for (let i = 0; i < pages; i++) {
    await bare.putPage(`companies/widget-co-${i}`, { type: 'company', title: `Widget Co ${i}`, compiled_truth: `Widget Co ${i} makes widgets.`, timeline: '' });
    await bare.addTag(`companies/widget-co-${i}`, `tag-${i % 3}`);
  }
  await bare.disconnect();
  const b = openReplayBrain(home);
  if (await runEngineShadow(['capture', 'on', '--yes'], b.io as never) !== 0) throw new Error('capture on failed');
  return b;
}

/** The brain `makeReplayBrain` made under `home` (GBRAIN_HOME must already point there). */
export function openReplayBrain(home: string): ReplayBrain {
  const config = { engine: 'pglite', database_path: join(home, 'brain.pglite') } as EngineConfig;
  const key = shadowBrainKey(config)!;
  const shadowDir = shadowDirFor(key);
  const io = { out: () => undefined, err: () => undefined, config: () => config };
  return { home, config, key, shadowDir, cap: captureDir(shadowDir), io };
}

/** The primary with every `transaction` callback timed into `spans`, `open.n` counting the ones in progress, and `onTx` called before each. */
export function timedPrimary(e: BrainEngine, spans: number[], open: { n: number }, onTx?: (n: number) => void): BrainEngine {
  const run = e.transaction.bind(e);
  let count = 0;
  (e as { transaction: unknown }).transaction = async (fn: (tx: BrainEngine) => Promise<unknown>, opts?: unknown) => {
    onTx?.(++count);
    const t0 = performance.now();
    open.n++;
    try { return await (run as (f: typeof fn, o?: unknown) => Promise<unknown>)(fn, opts); }
    finally { open.n--; spans.push(performance.now() - t0); }
  };
  return e;
}

export interface StoreWatch { n: number; underTx: number; replaceInterval: number }

/** A store that counts import calls (and ones made while a primary transaction is open) and `replaceInterval` calls; each import waits `stallMs`. */
export function watchedStore<T extends object>(store: T, calls: StoreWatch, open: { n: number }, stallMs = 0): T {
  return new Proxy(store, {
    get(t, p) {
      const v = (t as Record<PropertyKey, unknown>)[p];
      if (p === 'importRelation' && typeof v === 'function') {
        return async (...a: unknown[]) => { calls.n++; if (open.n > 0) calls.underTx++; if (stallMs) await Bun.sleep(stallMs); return (v as (...x: unknown[]) => unknown).apply(t, a); };
      }
      if (p === 'replaceInterval' && typeof v === 'function') {
        return async (...a: unknown[]) => { calls.replaceInterval++; return (v as (...x: unknown[]) => unknown).apply(t, a); };
      }
      return typeof v === 'function' ? (v as (...x: unknown[]) => unknown).bind(t) : v;
    },
  });
}

export interface Watch { spans: number[]; open: { n: number }; calls: StoreWatch; primaries: BrainEngine[] }
export const newWatch = (): Watch => ({ spans: [], open: { n: 0 }, calls: { n: 0, underTx: 0, replaceInterval: 0 }, primaries: [] });

/** The real nightly dependencies of `brain`, with the primary timed and the store watched. */
export function replayDeps(brain: ReplayBrain, w: Watch, extra: Partial<NightlyDeps> = {}, stallMs = 0, onTx?: (n: number) => void): NightlyDeps {
  const base = nightlyDeps({ ...brain.io, now: () => new Date(), brain: { key: brain.key, dir: brain.shadowDir, engine: 'pglite' }, openPrimary: async () => {
    const e = await constructEngine(brain.config); await e.connect(brain.config); w.primaries.push(e); return timedPrimary(e, w.spans, w.open, onTx);
  } } as never);
  return { ...base, openStore: async (addon, path) => watchedStore(await base.openStore(addon, path), w.calls, w.open, stallMs), ...extra };
}

/** What the finished seed of the current epoch left: seeded ids, the PGLite copy's rows and the Rust store's digests. */
export interface SeedSnapshot { ids: string[]; pages: string[]; tags: string[]; rust: Record<string, { rows: number; digest: string }>; arms: Record<string, { rows: number; imported: number }> }

export async function snapshotSeed(brain: ReplayBrain): Promise<SeedSnapshot> {
  const epoch = readEpoch(brain.cap)!;
  const base = basesDir(brain.cap, epoch.id);
  const manifest = JSON.parse(readFileSync(join(base, 'manifest.json'), 'utf8')) as { seed: { seed_id: string; relations: Record<string, unknown> }; arms: SeedSnapshot['arms'] };
  const ids = JSON.parse(readFileSync(join(base, 'seeded-ids.json'), 'utf8')) as string[];
  const cfg = { engine: 'pglite', database_path: join(base, 'pglite') } as EngineConfig;
  const copy = await createEngine(cfg);
  await copy.connect(cfg);
  let pages: string[]; let tags: string[];
  try {
    pages = (await copy.executeRaw<{ s: string }>('SELECT source_id || \':\' || slug AS s FROM pages ORDER BY 1')).map(r => r.s);
    tags = (await copy.executeRaw<{ s: string }>('SELECT p.slug || \':\' || t.tag AS s FROM tags t JOIN pages p ON p.id = t.page_id ORDER BY 1')).map(r => r.s);
  } finally { await copy.disconnect(); }
  const load = await loadRustEngineAddon();
  if (!load.ok) throw new Error(`addon: ${load.code}`);
  const store = await openRustStore(load.addon, join(base, 'rust'));
  const rust: SeedSnapshot['rust'] = {};
  try {
    for (const rel of Object.keys(manifest.seed.relations).sort()) rust[rel] = await store.relationDigest(manifest.seed.seed_id, rel, null, null);
  } finally { await store.close(); }
  const arms = Object.fromEntries(Object.entries(manifest.arms).map(([k, a]) => [k, { rows: a.rows, imported: a.imported }]));
  return { ids, pages, tags, rust, arms };
}

/** The primary's own page and tag rows, in the snapshot's form. */
export async function primaryRows(brain: ReplayBrain): Promise<{ pages: string[]; tags: string[] }> {
  const e = await createEngine(brain.config);
  await e.connect(brain.config);
  try {
    return {
      pages: (await e.executeRaw<{ s: string }>('SELECT source_id || \':\' || slug AS s FROM pages ORDER BY 1')).map(r => r.s),
      tags: (await e.executeRaw<{ s: string }>('SELECT p.slug || \':\' || t.tag AS s FROM tags t JOIN pages p ON p.id = t.page_id ORDER BY 1')).map(r => r.s),
    };
  } finally { await e.disconnect(); }
}

/** Deletes every recording and copy and turns capture on again, so the next run seeds a new epoch from empty. */
export async function restartCapture(brain: ReplayBrain): Promise<void> {
  if (await runEngineShadow(['capture', 'delete', '--yes'], brain.io as never) !== 0) throw new Error('capture delete failed');
  if (await runEngineShadow(['capture', 'on', '--yes'], brain.io as never) !== 0) throw new Error('capture on failed');
  if (existsSync(join(brain.shadowDir, 'replay', 'lock'))) throw new Error('lock left behind');
}
