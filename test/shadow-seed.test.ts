/**
 * The shadow seed (src/shadow/seed.ts, `gbrain engine shadow seed`) from a real PGLite primary.
 *
 * Protects: a seeded Rust store answers the same reads as the primary it was seeded from (getPage, getLinks,
 * getTimeline, listFactsByEntity, searchKeyword); the seed never writes to the primary; `seed.json` names every
 * gap, the not-copied tables, the unfinished jobs and the segmented pages; a swap check refuses while a gap holds
 * a row; the command refuses a second seed, a running shadow mode and a locked store with the step to take.
 * Regression it catches: a read outside the snapshot, a dropped column of the pages read (its projection job),
 * a seed that writes to the brain, or a swap check that passes with gap rows left behind.
 * Not covered elsewhere: the Rust tests import hand-written rows; this file reads them from a real primary.
 *
 * The parity tests need the addon `bun run rust:build` writes and skip without it
 * (GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes a missing addon an error). Postgres: test/e2e/shadow-seed.test.ts.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { loadRustAddon, type RustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openRustStore, type SeedPlan, type SeedRow } from '../src/core/rust-engine/store.ts';
import { openRustEngine } from '../src/core/rust-engine.ts';
import { runEngineShadow } from '../src/commands/engine-shadow.ts';
import { validateCommandFlags } from '../src/cli/flag-validation.ts';
import { buildProvisionalReport, renderProvisionalMarkdown } from '../src/shadow/report.ts';
import {
  parseSeedBudgetMs, readSeedRecord, runSeed, SeedBudgetError, seedRecordPath, seedSwapCheck, writeSeedRecord, type SeedRecord, type SeedTarget,
} from '../src/shadow/seed.ts';
import {
  expectBudgetStopNamesTheWayOut, expectDefaultBudgetStop, expectFinishedSeed, expectResumeFinishes, expectRestartKeepsAStoreWithASeedRecord, expectRestartRefusesAHeldStore, expectRestartRefusesALinkedStore, inSeedHome, runRestartWatchingTheLockedStore, runSeedCommand,
  steppingBudget, type SeedBudgetCase,
} from './helpers/shadow-seed-budget.ts';
import { countSeedGaps } from '../src/shadow/seed-gaps.ts';
import { DIGEST_SESSION_SETTINGS } from '../src/core/persistence/graduation-digest.ts';
import { shadowBrainKey, shadowDirFor, writeShadowState, SHADOW_STATE_VERSION } from '../src/shadow/state.ts';
import { withEnv } from './helpers/with-env.ts';
import { expectSeedReadParity, fillSeedFixture, insertSeedFixtureJobs, primaryDigests, seedAllowRules, seedInto } from './helpers/shadow-seed-fixture.ts';

const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') {
  throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${BUILT} does not exist; run bun run rust:build`);
}
const withAddon = test.skipIf(!HAVE_ADDON);

let primary: PGLiteEngine;
let addon: RustAddon | undefined;
const dirs: string[] = [];

beforeAll(async () => {
  primary = new PGLiteEngine();
  await primary.connect({});
  await primary.initSchema();
});

afterAll(async () => {
  await primary.disconnect();
});

beforeEach(async () => {
  await resetPgliteState(primary);
});

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-shadow-seed-'));
  dirs.push(dir);
  return dir;
}

const fill = () => fillSeedFixture(primary);

async function seedHere(dir: string): Promise<{ record: SeedRecord; storePath: string }> {
  addon ??= await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
  return seedInto(primary, addon, dir, 'pglite');
}

describe('shadow seed from PGLite', () => {
  withAddon('the seeded store answers the same reads as the primary', async () => {
    await fill();
    const { record, storePath } = await seedHere(tempDir());
    expect(record.relations.pages?.imported).toBe(2);
    // pages.generation is a cache clock (the second page holds 2); the store recomputes it, so it is named, not kept.
    expect(record.relations.pages?.unmapped_columns).toEqual(['generation']);
    await expectSeedReadParity(primary, addon!, storePath);
  });

  withAddon('a chronicle ledger row seeds with every column and its original times, as the primary reads it', async () => {
    await fill();
    const page = (await primary.getPage('people/alice-example', { sourceId: 'default' }))!;
    await primary.executeRaw(`INSERT INTO chronicle_page_state
      (source_id, page_id, content_hash, extractor_version, slug, state, reason, trigger, principal_kind, principal_id,
       request_id, no_extract, attempts, next_attempt_at, cost_usd, unpriced, event_slugs, event_hashes, decided_at,
       updated_at, campaign_id, attempt_cap_usd, max_attempts, pricing_policy, campaign_max_usd, cost_attempts,
       judge_input_hash, judge_window_chars, judge_window_hash, judge_input_failures)
      VALUES ('default', $1, 'hash-seeded', 2, 'people/alice-example', 'failed', 'judge_error', 'backfill', 'local_cli',
       'writer-1', '6f9619ff-8b86-4d01-b42d-00cf4fc964ff', true, 2, '2026-11-20T12:00:00.123456Z', 0.0375, true,
       ARRAY['events/a-example','events/b-example'], ARRAY['h1','h2'], '2026-11-19T08:00:00.123456Z',
       '2026-11-19T09:30:00.654321Z', 'campaign-a', 0.50, 3, 'priced', 12.00, ARRAY[1,2], 'jh-1', 4000, 'jw-1', 1)`,
    [Number(page.id)]);
    const { record, storePath } = await seedHere(tempDir());
    expect(record.relations.chronicle_page_state).toMatchObject({ imported: 1, skipped: 0, unmapped_columns: [] });
    expect(record.unseeded_gap_rows.chronicle_page_state).toBeUndefined();
    const key = { sourceId: 'default', pageId: Number(page.id), contentHash: 'hash-seeded', extractorVersion: 2 };
    const rust = openRustEngine({ addon: addon!, databasePath: storePath });
    await rust.connect({ engine: 'pglite', database_path: storePath } as never);
    try {
      const view = (r: unknown) => JSON.parse(JSON.stringify(r, (_k, v) => (typeof v === 'number' ? String(v) : v)));
      const fromPrimary = await primary.readChronicleRow(key);
      expect(fromPrimary).not.toBeNull();
      expect(view(await rust.readChronicleRow(key))).toEqual(view(fromPrimary));
    } finally {
      await rust.disconnect();
    }
  });

  withAddon('the seed never writes to the primary', async () => {
    await fill();
    await insertSeedFixtureJobs(primary);
    const before = await primaryDigests(primary);
    await seedHere(tempDir());
    expect(await primaryDigests(primary)).toEqual(before);
  });

  withAddon('seed.json counts the gaps, the not-copied rows, the unfinished jobs and the segmented pages', async () => {
    await fill();
    await insertSeedFixtureJobs(primary);
    const { record } = await seedHere(tempDir());
    const store = await openRustStore(addon!, join(tempDir(), 'plan-store'));
    let plan: SeedPlan;
    try { plan = await store.seedPlan(); } finally { await store.close(); }
    expect(record.unseeded_gap_rows).toEqual(await countSeedGaps(plan, (sql, params) => primary.executeRaw(sql, params)));
    expect(record.losses.gaps).toEqual(record.unseeded_gap_rows);
    expect(record.unseeded_gap_rows_total).toBe(Object.values(record.unseeded_gap_rows).reduce((a, b) => a + b, 0));
    expect(record.non_terminal_jobs).toBe(1);
    expect(record.losses.not_copied.find(n => n.table === 'minion_jobs')?.rows).toBe(2);
    expect(record.segmented_pages).toBe(0);
  });

  withAddon('the owner allow rules arrive on Rust with the same rows, ids and removed-rule receipts, and count as no gap', async () => {
    addon ??= await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
    const out = await seedAllowRules(primary, addon, tempDir(), 'pglite');
    expect(out.primary.length).toBe(2);
    expect(out.primary[1]!.removed_at).not.toBeNull();
    expect(out.rust).toEqual(out.primary);
    expect(out.next).toBe(Math.max(...out.primary.map(r => r.id)) + 1);
    expect(out.record.relations.trust_allow_rules?.imported).toBe(2);
    expect(out.record.unseeded_gap_rows.trust_allow_rules ?? 0).toBe(0);
  });

  // Every logged member read appends to access_read_log, so a shadow copy of it would differ from the primary by design:
  // the seed leaves it behind as telemetry, and its rows are never a gap that blocks a swap.
  withAddon('access_read_log rows are a not-copied loss, never an unseeded gap', async () => {
    await fill();
    await primary.insertAccessReadLogRows([
      { created_at: '2026-01-01T00:00:00.000Z', member: 'alice-example', audience: null, operation: 'search', transport: 'http', result_code: 'ok', page_ids: [1] },
      { created_at: '2026-01-02T00:00:00.000Z', member: null, audience: ['member:bob-example'], operation: 'query', transport: 'stdio', result_code: 'ok', page_ids: [] },
    ]);
    const { record } = await seedHere(tempDir());
    const loss = record.losses.not_copied.find(n => n.table === 'access_read_log');
    expect({ gap: record.unseeded_gap_rows.access_read_log ?? 'none', loss: loss ? { table: loss.table, kind: loss.kind, rows: loss.rows } : 'none' } as Record<string, unknown>)
      .toEqual({ gap: 'none', loss: { table: 'access_read_log', kind: 'telemetry', rows: 2 } });
  });
});

describe('shadow seed owner-only held flag', () => {
  /** What the primary's catalog flag says, and what the Rust store reports after the seed. */
  async function seededMarkState(dir: string): Promise<{ held: boolean; closed: boolean; rowSecurity: boolean }> {
    addon ??= await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
    const store = await openRustStore(addon, join(dir, 'store'));
    try {
      await runSeed(primary, store, { primaryEngine: 'pglite', batchRows: 2 });
      return await store.brain.ownerOnlyMarkState();
    } finally {
      await store.close();
    }
  }

  withAddon('a primary held by the catalog flag alone seeds a store that reports held', async () => {
    await fill();
    // History no row shows: the flag is set, and no mark or owner-only source remains.
    await primary.executeRaw('SELECT gbrain_owner_only_hold()');
    expect(await seededMarkState(tempDir())).toMatchObject({ held: true, closed: false, rowSecurity: false });
  });

  withAddon('a primary that never held owner-only data seeds an open store', async () => {
    await fill();
    expect(await seededMarkState(tempDir())).toMatchObject({ held: false, closed: false, rowSecurity: false });
  });

  test('the seed asks the target to hold only when the catalog flag is set', async () => {
    await fill();
    const held: string[] = [];
    const target = { ...fakeTarget(PAGES_ONLY), async holdOwnerOnly(seedId: string) { held.push(seedId); return true; } };
    await runSeed(primary, target as never, { primaryEngine: 'pglite', seedId: 'seed-a' });
    expect(held).toEqual([]);
    await primary.executeRaw('SELECT gbrain_owner_only_hold()');
    await runSeed(primary, target as never, { primaryEngine: 'pglite', seedId: 'seed-b' });
    expect(held).toEqual(['seed-b']);
  });

  test('an addon built before the held record refuses to seed even a primary that never held', async () => {
    const calls: string[] = [];
    const addon = {
      Pool: class { async shutdown() {} },
      Brain: class {
        async open() {}
        async importRelation() { calls.push('importRelation'); return { imported: 0, skipped: 0, dropped: 0, unmapped_columns: [], losses: {} }; }
      },
    };
    const store = await openRustStore(addon, tempDir());
    await expect(store.importRelation('seed-old', 'pages', [])).rejects.toThrow('seedOwnerOnlyHeld');
    expect(calls).toEqual([]);
  });

  test('a target that cannot hold refuses before any row is copied', async () => {
    await fill();
    await primary.executeRaw('SELECT gbrain_owner_only_hold()');
    const base = fakeTarget(PAGES_ONLY);
    const target = { ...base, async holdOwnerOnly(): Promise<boolean> { throw new Error('this addon has no seedOwnerOnlyHeld'); } };
    await expect(runSeed(primary, target as never, { primaryEngine: 'pglite', seedId: 'seed-c' })).rejects.toThrow('seedOwnerOnlyHeld');
    expect(base.sent).toEqual({});
  });
});

describe('shadow seed under limited reads of the marks', () => {
  /** The primary as a login whose reads of `owner_only_marks` row-level security limits: `denied(n)` answers the n-th check. */
  const limited = (denied: (n: number) => boolean): BrainEngine => {
    let n = 0;
    const wrap = (tx: BrainEngine): BrainEngine => new Proxy(tx, {
      get(target, prop, receiver) {
        if (prop !== 'executeRaw') { const v = Reflect.get(target, prop, receiver); return typeof v === 'function' ? v.bind(target) : v; }
        return (sql: string, params?: unknown[]) => /gbrain_owner_only_marks_denied\('r'\)/.test(sql)
          ? Promise.resolve([{ denied: String(denied(++n)) }]) : target.executeRaw(sql, params ?? []);
      },
    });
    return new Proxy(primary as unknown as BrainEngine, {
      get(target, prop, receiver) {
        if (prop === 'transaction') return <T>(fn: (tx: BrainEngine) => Promise<T>) => target.transaction((tx) => fn(wrap(tx)));
        const v = Reflect.get(target, prop, receiver); return typeof v === 'function' ? v.bind(target) : v;
      },
    });
  };

  test('a login that cannot read every mark seeds nothing', async () => {
    await fill();
    const target = fakeTarget(PAGES_ONLY);
    await expect(runSeed(limited(() => true), target, { primaryEngine: 'pglite' })).rejects.toMatchObject({ code: 'owner_only_marks_unreadable' });
    expect(target.sent).toEqual({});
  });

  test('marks that turn unreadable while the seed copies leave no finished seed', async () => {
    await fill();
    await expect(runSeed(limited((n) => n > 1), fakeTarget(PAGES_ONLY), { primaryEngine: 'pglite' })).rejects.toMatchObject({ code: 'owner_only_marks_unreadable' });
  });

  /** The marks probe: the one statement that names the marks table through `to_regclass`, outside the transaction and inside its snapshot. */
  const PROBE = /to_regclass\('owner_only_marks'\) AS rel/;
  type MarksState = 'absent' | 'present_lockable' | 'present_unreadable';

  /**
   * The primary with every statement logged in order. `probe(n)` may answer the n-th probe (from 1) as a marks state;
   * `lock(n)` may throw for the n-th LOCK statement. Events: `outside:probe`, `txN:probe`, `txN:LOCK TABLE ...`,
   * `txN:DIGEST_SESSION_SETTINGS` and `target:<call>`.
   */
  function watched(opts: { probe?: (n: number) => MarksState | undefined; lock?: (n: number) => Error | undefined } = {}) {
    const events: string[] = [];
    let probes = 0; let locks = 0; let transactions = 0;
    const answer = (state: MarksState) => [{ present: String(state !== 'absent'), lockable: String(state === 'present_lockable') }];
    const wrap = (tx: BrainEngine, n: number): BrainEngine => new Proxy(tx, {
      get(target, prop, receiver) {
        if (prop !== 'executeRaw') { const v = Reflect.get(target, prop, receiver); return typeof v === 'function' ? v.bind(target) : v; }
        return async (sql: string, params?: unknown[]) => {
          if (PROBE.test(sql)) {
            events.push(`tx${n}:probe`);
            const state = opts.probe?.(++probes);
            if (state) return answer(state);
          } else if (/^LOCK TABLE /.test(sql)) {
            events.push(`tx${n}:${sql}`);
            const error = opts.lock?.(++locks);
            if (error) throw error;
          } else if (sql === DIGEST_SESSION_SETTINGS) events.push(`tx${n}:DIGEST_SESSION_SETTINGS`);
          return target.executeRaw(sql, params ?? []);
        };
      },
    });
    const engine = primary as unknown as BrainEngine;
    const watchedPrimary = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'transaction') return <T>(fn: (tx: BrainEngine) => Promise<T>) => { const n = ++transactions; return target.transaction((tx) => fn(wrap(tx, n))); };
        if (prop === 'executeRaw') return async (sql: string, params?: unknown[]) => {
          if (PROBE.test(sql)) {
            events.push('outside:probe');
            const state = opts.probe?.(++probes);
            if (state) return answer(state);
          }
          return target.executeRaw(sql, params ?? []);
        };
        const v = Reflect.get(target, prop, receiver); return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const base = fakeTarget(PAGES_ONLY);
    const seedTarget: SeedTarget = {
      seedPlan: () => base.seedPlan(),
      configureSeedFingerprintContext: (id, context) => base.configureSeedFingerprintContext(id, context),
      holdOwnerOnly: async (id) => { events.push('target:holdOwnerOnly'); return base.holdOwnerOnly(id); },
      importRelation: async (id, relation, rows, digests) => { events.push(`target:importRelation:${relation}`); return base.importRelation(id, relation, rows, digests); },
    };
    return { primary: watchedPrimary, target: seedTarget, events, sent: base.sent, transactions: () => transactions, locks: () => locks };
  }
  const denied = () => Object.assign(new Error('permission denied for table owner_only_marks'), { code: '42501' });

  test('a marks table that appears after the probe still gets locked', async () => {
    await fill();
    // The probe outside the transaction answers `absent` once, as if a migration created the table right after it.
    const w = watched({ probe: n => (n === 1 ? 'absent' : undefined) });
    const record = await runSeed(w.primary, w.target, { primaryEngine: 'pglite' });
    expect(record.relations.pages?.imported).toBe(2);
    // The first transaction saw the table in its snapshot with no lock taken: it rolled back before any target call.
    expect(w.transactions()).toBe(2);
    expect(w.events.filter(e => e.startsWith('tx1:') && /LOCK TABLE .*owner_only_marks/.test(e))).toEqual([]);
    const firstTarget = w.events.findIndex(e => e.startsWith('target:'));
    expect(firstTarget).toBeGreaterThan(w.events.findIndex(e => e.startsWith('tx2:')));
    const lock = w.events.findIndex(e => /^tx2:LOCK TABLE .*owner_only_marks/.test(e));
    expect(lock).toBeGreaterThan(-1);
    expect(lock).toBeLessThan(w.events.indexOf('tx2:DIGEST_SESSION_SETTINGS'));
    expect(lock).toBeLessThan(firstTarget);
  });

  test('an unreadable marks table takes no lock', async () => {
    await fill();
    const w = watched({ probe: () => 'present_unreadable' });
    await expect(runSeed(w.primary, w.target, { primaryEngine: 'pglite' })).rejects.toMatchObject({ code: 'owner_only_marks_unreadable' });
    expect(w.events.some(e => e.includes('LOCK TABLE'))).toBe(false);
    expect(w.events.some(e => e.startsWith('target:'))).toBe(false);
    expect(w.sent).toEqual({});
  });

  test('a revoke after the probe retries once with a new probe, then keeps the underlying error', async () => {
    await fill();
    const w = watched({ lock: () => denied() });
    await expect(runSeed(w.primary, w.target, { primaryEngine: 'pglite' })).rejects.toMatchObject({ code: '42501' });
    expect(w.transactions()).toBe(2);
    expect(w.locks()).toBe(2);
    expect(w.events.filter(e => e === 'outside:probe').length).toBe(2);
    expect(w.events.some(e => e.startsWith('target:'))).toBe(false);
    // A revoke that is gone on the retry seeds normally, and no target call came before the second transaction's snapshot.
    const once = watched({ lock: n => (n === 1 ? denied() : undefined) });
    const record = await runSeed(once.primary, once.target, { primaryEngine: 'pglite' });
    expect(record.relations.pages?.imported).toBe(2);
    expect(once.transactions()).toBe(2);
    expect(once.events.findIndex(e => e.startsWith('target:'))).toBeGreaterThan(once.events.indexOf('tx2:DIGEST_SESSION_SETTINGS'));
  });

  test('a table check that fails after rows reached the store reports a partial outcome', async () => {
    await fill();
    let checks = 0;
    // The completeness check of the tables the seed reads answers once clean, then names a table: a policy that took effect mid-copy.
    const wrapTx = (tx: BrainEngine): BrainEngine => new Proxy(tx, {
      get(target, prop, receiver) {
        if (prop !== 'executeRaw') { const v = Reflect.get(target, prop, receiver); return typeof v === 'function' ? v.bind(target) : v; }
        return async (sql: string, params?: unknown[]) => (/seed_reads_complete/.test(sql) && ++checks > 1 ? [{ name: 'public.links' }] : target.executeRaw(sql, params ?? []));
      },
    });
    const engine = new Proxy(primary as unknown as BrainEngine, {
      get(target, prop, receiver) {
        if (prop === 'transaction') return <T>(fn: (tx: BrainEngine) => Promise<T>) => target.transaction((tx) => fn(wrapTx(tx)));
        const v = Reflect.get(target, prop, receiver); return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const target = fakeTarget(PAGES_ONLY);
    const error = await runSeed(engine, target, { primaryEngine: 'pglite' }).then(() => 'the seed finished', e => e);
    expect(error).toMatchObject({ code: 'seed_reads_limited', tables: ['public.links'], outcome: 'partial' });
    expect(Object.keys(target.sent)).toEqual(['pages']);
    expect(checks).toBe(2);
  });

  test('a failed preflight table check refuses before fingerprint configuration', async () => {
    await fill();
    const wrapTx = (tx: BrainEngine): BrainEngine => new Proxy(tx, {
      get(target, prop, receiver) {
        if (prop !== 'executeRaw') { const value = Reflect.get(target, prop, receiver); return typeof value === 'function' ? value.bind(target) : value; }
        return async (sql: string, params?: unknown[]) => /seed_reads_complete/.test(sql)
          ? [{ name: 'public.links' }] : target.executeRaw(sql, params ?? []);
      },
    });
    const engine = new Proxy(primary as unknown as BrainEngine, {
      get(target, prop, receiver) {
        if (prop === 'transaction') return <T>(fn: (tx: BrainEngine) => Promise<T>) => target.transaction((tx) => fn(wrapTx(tx)));
        const value = Reflect.get(target, prop, receiver); return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const target = fakeTarget(PAGES_ONLY);
    let configured = false;
    target.configureSeedFingerprintContext = async () => { configured = true; };
    const error = await runSeed(engine, target, { primaryEngine: 'pglite' }).then(() => 'finished', e => e);
    expect(error).toMatchObject({ code: 'seed_reads_limited', tables: ['public.links'], outcome: 'none' });
    expect(target.sent).toEqual({});
    expect(configured).toBe(false);
  });

  test('marks that become readable after an unreadable probe restart the seed instead of being read unlocked', async () => {
    await fill();
    // The probe outside answers unreadable once; inside the snapshot the real table is readable: roll back, probe again, lock.
    const w = watched({ probe: n => (n === 1 ? 'present_unreadable' : undefined) });
    const record = await runSeed(w.primary, w.target, { primaryEngine: 'pglite' });
    expect(record.relations.pages?.imported).toBe(2);
    expect(w.transactions()).toBe(2);
    expect(w.events.filter(e => e.startsWith('tx1:') && /LOCK TABLE .*owner_only_marks/.test(e))).toEqual([]);
    expect(w.events.some(e => /^tx2:LOCK TABLE .*owner_only_marks/.test(e))).toBe(true);
  });
});

/** A store that records what it was sent, for tests that need no addon. */
function fakeTarget(plan: SeedPlan): SeedTarget & { sent: Record<string, SeedRow[]>; close(): Promise<void> } {
  const sent: Record<string, SeedRow[]> = {};
  return {
    sent,
    async seedPlan() { return plan; },
    async configureSeedFingerprintContext() {},
    async holdOwnerOnly() { return true; },
    async importRelation(_seedId, relation, rows) {
      (sent[relation] ??= []).push(...rows);
      return { imported: rows.length, skipped: 0, dropped: 0, unmapped_columns: [], losses: {} };
    },
    async close() {},
  };
}

const PAGES_ONLY: SeedPlan = { relations: [{ relation: 'pages', key: ['id'], removable: true }], carried: [], not_copied: [], gap_columns: [] };

describe('shadow seed reads', () => {
  test('pages rows carry their projection job, read in key order across batches', async () => {
    await fill();
    await primary.executeRaw(
      `INSERT INTO page_projection_jobs (source_incarnation, slug, revision, reason, updated_at)
       SELECT s.incarnation, 'people/alice-example', gen_random_uuid(), 'test', '2026-01-02T03:04:05Z' FROM sources s WHERE s.id = 'default'
       ON CONFLICT (source_incarnation, slug) DO UPDATE SET reason = EXCLUDED.reason, updated_at = EXCLUDED.updated_at`);
    await primary.executeRaw(`DELETE FROM page_projection_jobs WHERE slug = 'companies/acme-example'`);
    const target = fakeTarget(PAGES_ONLY);
    await runSeed(primary, target, { primaryEngine: 'pglite', batchRows: 1 });
    const rows = target.sent.pages!;
    expect(rows.map(r => r.slug)).toEqual(['people/alice-example', 'companies/acme-example']);
    const alice = rows.find(r => r.slug === 'people/alice-example')!;
    expect(alice.projection_job_reason).toBe('test');
    expect(alice.projection_job_updated_at).toBe('2026-01-02 03:04:05+00');
    expect(rows.find(r => r.slug === 'companies/acme-example')!.projection_job_reason ?? null).toBeNull();
    expect('search_vector' in alice).toBe(false);
  });

  test('a seed past its budget stops with SeedBudgetError', async () => {
    await fill();
    let t = 0;
    const err = await runSeed(primary, fakeTarget(PAGES_ONLY), { primaryEngine: 'pglite', budgetMs: 10, now: () => new Date(t += 100) })
      .catch(e => e);
    expect(err).toBeInstanceOf(SeedBudgetError);
  });

  // Value: protects=the seed record adds up what every batch reports; fails_when=a later batch overwrites or drops an earlier batch's counts;
  // why_new=the other tests send one batch or a target that reports no loss; seam=none; no_claim=native decoding (the target is a recorder).
  test('seed.json adds up the losses, skips, drops and unmapped columns of every batch', async () => {
    await fill();
    let n = 0;
    const target: SeedTarget = {
      ...fakeTarget(PAGES_ONLY),
      async importRelation(_seedId, _relation, rows) {
        n += 1;
        return { imported: rows.length, skipped: 1, dropped: 2, unmapped_columns: n === 1 ? ['generation'] : ['generation', 'extra'], losses: (n === 1 ? { a: 1 } : { a: 2, b: 5 }) as Record<string, number> };
      },
    };
    const record = await runSeed(primary, target, { primaryEngine: 'pglite', batchRows: 1 });
    expect(n).toBe(2);
    expect(record.relations.pages).toEqual({ rows_read: 2, imported: 2, skipped: 2, dropped: 4, unmapped_columns: ['extra', 'generation'] });
    expect(record.losses.values).toEqual({ a: 3, b: 5 });
  });

  // Value: protects=seed.json names how many pages were left as shells; fails_when=the count is dropped or always 0;
  // why_new=every seed fixture has zero segmented pages and the report test types the count by hand; seam=none; no_claim=segmented text reconstruction (not copied by design).
  test('seed.json counts a segmented page', async () => {
    await fill();
    await primary.executeRaw(`UPDATE pages SET body_storage = 'segmented', compiled_truth = NULL, timeline = NULL, body_bytes = 0 WHERE slug = 'people/alice-example'`);
    const record = await runSeed(primary, fakeTarget(PAGES_ONLY), { primaryEngine: 'pglite' });
    expect(record.segmented_pages).toBe(1);
  });
});

describe('seedSwapCheck', () => {
  const base = (gaps: Record<string, number>): SeedRecord => ({
    version: 1, seed_id: 's1', started_at: 'a', finished_at: 'b', primary_engine: 'pglite', relations: {},
    losses: { values: {}, not_copied: [], gaps }, unseeded_gap_rows: gaps,
    unseeded_gap_rows_total: Object.values(gaps).reduce((a, b) => a + b, 0), non_terminal_jobs: 0, segmented_pages: 0,
  });
  test('refuses without a seed and while any gap holds a row', () => {
    expect(seedSwapCheck(null)).toMatchObject({ ok: false, code: 'not_seeded' });
    expect(seedSwapCheck(base({ loop_suppressions: 2, access_rules: 0 }))).toMatchObject({ ok: false, code: 'unseeded_gaps', gaps: { loop_suppressions: 2 } });
    expect(seedSwapCheck(base({ access_rules: 0 }))).toEqual({ ok: true, seed_id: 's1' });
  });
});

describe('gbrain engine shadow seed', () => {
  function capture() {
    const out: string[] = [];
    const err: string[] = [];
    return { out, err, deps: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) } };
  }
  // `seed` opens the primary and closes it when done; the tests share one engine, so hand it over with a no-op disconnect.
  const keepOpen = (engine: PGLiteEngine): PGLiteEngine => Object.create(engine, { disconnect: { value: async () => {} } }) as PGLiteEngine;

  // The command drives the real Rust store: the piece seed reads its receipts, digests and plan, which a fake cannot answer.
  async function inHome<T>(fn: (dir: string, deps: Parameters<typeof runEngineShadow>[1]) => Promise<T>): Promise<T> {
    addon ??= await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
    const loaded = addon;
    const home = tempDir();
    return withEnv({ GBRAIN_HOME: home, GBRAIN_SHADOW_SEED_BUDGET_MINUTES: undefined }, () => {
      const config = { engine: 'pglite' as const, database_path: join(home, 'brain.pglite') };
      const dir = shadowDirFor(shadowBrainKey(config)!);
      return fn(dir, { config: () => config, loadAddon: async () => ({ ok: true as const, addon: loaded as never }), openPrimary: async () => keepOpen(primary) });
    });
  }

  withAddon('seeds once, writes seed.json and status shows it; a second seed refuses and --reseed previews, then retires and reseeds', async () => {
    await fill();
    await inHome(async (dir, deps) => {
      const first = capture();
      expect(await runEngineShadow(['seed'], { ...deps, ...first.deps })).toBe(0);
      const rec = readSeedRecord(dir)!;
      expect(rec.relations.pages?.imported).toBe(2);
      expect(first.out.join('\n')).toContain('Seeded the Rust store from brain pglite');
      expect(first.out.join('\n')).toContain('unseeded gap rows: ');
      expect(first.out.join('\n')).toContain('convergence: the pieces are not one snapshot');
      const st = capture();
      expect(await runEngineShadow(['status', '--json'], { ...deps, ...st.deps })).toBe(0);
      expect(JSON.parse(st.out.join('\n')).seed).toEqual({ seed_id: rec.seed_id, finished_at: rec.finished_at, unseeded_gap_rows_total: rec.unseeded_gap_rows_total,
        storage: { managed: false, checked_at: rec.storage!.checked_at, note: null }, partial: null });

      const again = capture();
      expect(await runEngineShadow(['seed'], { ...deps, ...again.deps })).toBe(1);
      expect(again.err.join('\n')).toContain('already seeded');
      expect(again.err.join('\n')).toContain('gbrain engine shadow seed --reseed');
      expect(again.err.join('\n')).not.toContain('stop --delete');

      const preview = capture();
      expect(await runEngineShadow(['seed', '--reseed'], { ...deps, ...preview.deps })).toBe(3);
      expect(preview.out.join('\n')).toContain('gbrain engine shadow seed --reseed --yes');
      expect(readSeedRecord(dir)?.seed_id).toBe(rec.seed_id);

      const reseed = capture();
      expect(await runEngineShadow(['seed', '--reseed', '--yes'], { ...deps, ...reseed.deps })).toBe(0);
      const retired = readdirSync(join(dir, 'retired'));
      expect(retired.length).toBe(1);
      expect(existsSync(join(dir, 'retired', retired[0]!, 'store'))).toBe(true);
      expect(existsSync(join(dir, 'retired', retired[0]!, 'seed.json'))).toBe(true);
      expect(readSeedRecord(dir)?.seed_id).not.toBe(rec.seed_id);
      await expectSeedReadParity(primary, addon!, join(dir, 'store'));
    });
  });

  withAddon('refuses while shadow mode is on, and maps a locked store to the same step', async () => {
    await inHome(async (dir, deps) => {
      writeShadowState(dir, { version: SHADOW_STATE_VERSION, enabled: true, started_at: 'x', sample_rate: 0.1, queue_bound: 1, plan_hash: 'h', brain: 'b', primary_engine: 'pglite' });
      const on = capture();
      expect(await runEngineShadow(['seed'], { ...deps, ...on.deps })).toBe(1);
      expect(on.err.join('\n')).toContain('stop shadow mode first');
      writeShadowState(dir, { version: SHADOW_STATE_VERSION, enabled: false, started_at: 'x', sample_rate: 0.1, queue_bound: 1, plan_hash: 'h', brain: 'b', primary_engine: 'pglite' });
      const locked = capture();
      // Only the shadow store itself is held; the size estimate's throwaway store opens as usual.
      const lockedStore = async (a: object, path: string) => {
        if (path === join(dir, 'store')) throw Object.assign(new Error('locked'), { code: 'rust_store_locked' });
        return openRustStore(a as RustAddon, path);
      };
      expect(await runEngineShadow(['seed'], { ...deps, ...locked.deps, openStore: lockedStore as never })).toBe(1);
      expect(locked.err.join('\n')).toContain('stop shadow mode first');
      expect(readSeedRecord(dir)).toBeNull();
    });
  });

  test('status --json has a null seed block before any seed', async () => {
    const home = tempDir();
    await withEnv({ GBRAIN_HOME: home }, async () => {
      const config = { engine: 'pglite' as const, database_path: join(home, 'brain.pglite') };
      const st = capture();
      expect(await runEngineShadow(['status', '--json'], { config: () => config, ...st.deps })).toBe(0);
      expect(JSON.parse(st.out.join('\n')).seed).toEqual({ seed_id: null, finished_at: null, unseeded_gap_rows_total: null, storage: null, partial: null });
    });
  });

  test('the provisional report names the seed, its age, the segmented pages and the gap rows', () => {
    const dir = tempDir();
    const before = buildProvisionalReport(dir, 'b', null, new Date('2026-11-21T00:00:00Z'));
    expect(before.seed).toBeNull();
    expect(before.why_not_ready.join(' ')).toContain('run gbrain engine shadow seed');
    expect(renderProvisionalMarkdown(before)).toContain('Seed: none');
    writeSeedRecord(dir, { version: 1, seed_id: 'seed-x', started_at: '2026-11-20T00:00:00.000Z', finished_at: '2026-11-20T12:00:00.000Z', primary_engine: 'postgres', relations: {},
      losses: { values: {}, not_copied: [], gaps: { access_rules: 3, loop_suppressions: 0 } }, unseeded_gap_rows: { access_rules: 3, loop_suppressions: 0 },
      unseeded_gap_rows_total: 3, non_terminal_jobs: 2, segmented_pages: 5 });
    const after = buildProvisionalReport(dir, 'b', null, new Date('2026-11-21T00:00:00Z'));
    expect(after.verdict).toBe('NOT READY');
    expect(after.seed).toEqual({ seed_id: 'seed-x', finished_at: '2026-11-20T12:00:00.000Z', age_hours: 12, segmented_pages: 5,
      non_terminal_jobs: 2, storage: null, unseeded_gap_rows_total: 3, unseeded_gap_rows: { access_rules: 3 } });
    expect(after.why_not_ready.join(' ')).toContain('3 rows of the brain have no Rust home yet');
    expect(renderProvisionalMarkdown(after)).toContain('Seed: seed-x, finished 2026-11-20T12:00:00.000Z (12 hours ago). Segmented pages read as shells: 5. Unfinished jobs not copied: 2. Unseeded gap rows: 3 (access_rules 3).');
  });

  test('writeSeedRecord and readSeedRecord round-trip', () => {
    const dir = tempDir();
    expect(readSeedRecord(dir)).toBeNull();
    const rec = { version: 1, seed_id: 's', started_at: 'a', finished_at: 'b', primary_engine: 'pglite', relations: {}, losses: { values: {}, not_copied: [], gaps: {} }, unseeded_gap_rows: {}, unseeded_gap_rows_total: 0, non_terminal_jobs: 0, segmented_pages: 0 } as SeedRecord;
    writeSeedRecord(dir, rec);
    expect(readSeedRecord(dir)).toEqual(rec);
  });

  // Value: protects=seed.json is owner-only (0600) and a damaged or newer file reads as no seed; fails_when=the mode is dropped or widened, or a bad file throws or is accepted;
  // why_new=the round-trip test checks content only; seam=none; no_claim=crash-time atomicity of the rename.
  test('seed.json is written owner-only and a damaged or newer file reads as unseeded', () => {
    const dir = tempDir();
    const rec = { version: 1, seed_id: 's', started_at: 'a', finished_at: 'b', primary_engine: 'pglite', relations: {}, losses: { values: {}, not_copied: [], gaps: {} }, unseeded_gap_rows: {}, unseeded_gap_rows_total: 0, non_terminal_jobs: 0, segmented_pages: 0 } as SeedRecord;
    const old = process.umask(0o000);
    try { writeSeedRecord(dir, rec); } finally { process.umask(old); }
    expect(statSync(seedRecordPath(dir)).mode & 0o777).toBe(0o600);
    writeFileSync(seedRecordPath(dir), '{ not json');
    expect(readSeedRecord(dir)).toBeNull();
    writeFileSync(seedRecordPath(dir), JSON.stringify({ ...rec, version: 2 }));
    expect(readSeedRecord(dir)).toBeNull();
    writeFileSync(seedRecordPath(dir), JSON.stringify({ ...rec, seed_id: 7 }));
    expect(readSeedRecord(dir)).toBeNull();
    const unseeded = buildProvisionalReport(dir, 'b', null, new Date('2026-11-21T00:00:00Z'));
    expect(unseeded.seed).toBeNull();
  });
});

// Value: protects=a seed past its budget keeps what it copied and a plain rerun resumes it, more time can be given, and
// --restart still starts over; fails_when=the budget flag or env var is ignored, a rerun starts from zero or refuses the
// partial store, --restart deletes a store another process holds, or the stop text names no way out; why_new=the
// library tests (test/shadow-seed-pieces.test.ts) do not run the command; seam=the piece runner's budget clock
// (deps.seed.pieceOptions.clock); no_claim=the 60 s server cap on Postgres (test/e2e/shadow-seed.test.ts covers it).
describe('gbrain engine shadow seed budget and restart', () => {
  const kase = async (): Promise<SeedBudgetCase> => {
    addon ??= await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
    const home = tempDir();
    return { primary, addon, home, config: { engine: 'pglite', database_path: join(home, 'brain.pglite') } };
  };

  withAddon('a seed past the default budget stops; a plain rerun resumes from the checkpoint and finishes', async () => {
    await fill();
    const c = await kase();
    await inSeedHome(c, {}, async dir => {
      const stopped = await expectDefaultBudgetStop(c, dir);
      expectBudgetStopNamesTheWayOut(stopped);
      await expectResumeFinishes(c, dir);
      // A finished seed is never cleared by --restart; the refusal names --reseed.
      const again = await runSeedCommand(c, ['seed', '--restart']);
      expect(again.code).toBe(1);
      expect(again.err).toContain('this seed finished');
      expect(again.err).toContain('gbrain engine shadow seed --reseed');
      await expectSeedReadParity(primary, addon!, join(dir, 'store'));
    });
  });

  withAddon('--restart with a raised budget clears the partial store a budget stop left and finishes', async () => {
    await fill();
    const c = await kase();
    await inSeedHome(c, {}, async dir => {
      await expectDefaultBudgetStop(c, dir);
      const restarted = await runSeedCommand(c, ['seed', '--restart', '--budget-minutes', '0']);
      expect(restarted.err).toContain('--restart deleted the partial Rust store');
      expect(restarted.err).not.toContain('resuming a partial seed');
      await expectFinishedSeed(c, dir, restarted);
    });
  });

  withAddon('--budget-minutes and GBRAIN_SHADOW_SEED_BUDGET_MINUTES let the same seed finish', async () => {
    await fill();
    for (const [args, env] of [
      [['seed', '--budget-minutes', 'none'], {}],
      [['seed', '--budget-minutes', '100000'], {}],
      [['seed'], { GBRAIN_SHADOW_SEED_BUDGET_MINUTES: '0' }],
      [['seed', '--budget-minutes', '0'], { GBRAIN_SHADOW_SEED_BUDGET_MINUTES: 'not-a-number' }],
    ] as Array<[string[], Record<string, string>]>) {
      const c = await kase();
      await inSeedHome(c, env, async dir => {
        await expectFinishedSeed(c, dir, await runSeedCommand(c, args, steppingBudget()));
      });
    }
  });

  withAddon('a too-small budget from the env var still stops the seed and names the restart', async () => {
    await fill();
    const c = await kase();
    await inSeedHome(c, { GBRAIN_SHADOW_SEED_BUDGET_MINUTES: '15' }, async dir => {
      const stopped = await runSeedCommand(c, ['seed'], steppingBudget());
      expect(stopped.code).toBe(1);
      expect(stopped.err).toContain('reached its 15-minute budget');
      expectBudgetStopNamesTheWayOut(stopped);
      expect(readSeedRecord(dir)).toBeNull();
    });
  });

  withAddon('--restart refuses a store another process holds and leaves it in place; once free, it reseeds', async () => {
    await fill();
    const c = await kase();
    await inSeedHome(c, {}, async dir => {
      await expectDefaultBudgetStop(c, dir);
      await expectRestartRefusesAHeldStore(c, dir);
      await expectRestartKeepsAStoreWithASeedRecord(c, dir);
      await expectRestartRefusesALinkedStore(c, dir);
      await expectFinishedSeed(c, dir, await runRestartWatchingTheLockedStore(c, dir));
    });
  });

  withAddon('--restart with no store yet just seeds', async () => {
    await fill();
    const c = await kase();
    await inSeedHome(c, {}, async dir => {
      await expectFinishedSeed(c, dir, await runSeedCommand(c, ['seed', '--restart']));
    });
  });

  withAddon('--batch-rows sets the rows per import call, and the start line names the budget and the piece cap', async () => {
    await fill();
    const c = await kase();
    await inSeedHome(c, {}, async dir => {
      const run = await runSeedCommand(c, ['seed', '--batch-rows', '1', '--budget-minutes', '90']);
      expect(run.code).toBe(0);
      expect(run.err).toContain('seeding in short pieces (each read sized to about 15 s (PGLite has no hard cap)) with a 90-minute budget');
      expect(run.err).toMatch(/  seeding \w+: \d+ rows this run/);
      // One row per import call: the two pages took two pieces at least.
      const rec = JSON.parse(readFileSync(seedRecordPath(dir), 'utf8')) as { copy: { pieces: number } };
      expect(rec.copy.pieces).toBeGreaterThanOrEqual(2);
      expect(readSeedRecord(dir)?.relations.pages?.imported).toBe(2);
    });
  });

  test('a bad --budget-minutes, --batch-rows or env value is a usage error that writes nothing', async () => {
    const home = tempDir();
    const c: SeedBudgetCase = { primary, addon: {} as RustAddon, home, config: { engine: 'pglite', database_path: join(home, 'brain.pglite') } };
    let opened = 0;
    // Never called (the flags refuse first), so a snapshot-mode fake stands in for the piece target.
    const openStore = async () => { opened++; return fakeTarget(PAGES_ONLY) as never; };
    for (const [args, env] of [
      [['seed', '--budget-minutes', '-5'], {}],
      [['seed', '--budget-minutes', 'soon'], {}],
      [['seed', '--budget-minutes'], {}],
      [['seed', '--batch-rows', '0'], {}],
      [['seed', '--batch-rows', '1.5'], {}],
      [['seed', '--batch-rows', '10001'], {}],
      [['seed'], { GBRAIN_SHADOW_SEED_BUDGET_MINUTES: 'forever' }],
    ] as Array<[string[], Record<string, string>]>) {
      await inSeedHome(c, env, async dir => {
        const run = await runSeedCommand(c, args, { openStore });
        expect(run.code).toBe(2);
        expect(run.err).toMatch(/--budget-minutes|--batch-rows|GBRAIN_SHADOW_SEED_BUDGET_MINUTES/);
        expect(existsSync(dir)).toBe(false);
      });
    }
    expect(opened).toBe(0);
  });

  test('the gbrain entry point accepts the seed flags (strict unknown-flag check) and never echoes an unknown one', () => {
    for (const flag of [['--restart'], ['--budget-minutes', 'none'], ['--batch-rows', '5'], ['--reseed'], ['--reseed', '--yes'], ['--skip-disk-check']]) {
      expect(validateCommandFlags('engine', ['shadow', 'seed', ...flag])).toBeNull();
    }
    const sentinel = '--sentinel-a1b2c3';
    expect(validateCommandFlags('engine', ['shadow', 'seed', '--json', sentinel])).toBe('(argument 2 of engine shadow seed; it is not shown)');
    expect(validateCommandFlags('engine', ['shadow', 'seed', `${sentinel}=x`])).not.toContain('sentinel');
    expect(validateCommandFlags('engine', ['shadow', 'sentinel-sub', sentinel])).toBe('(an option of engine shadow; it is not shown)');
  });

  test('help names the seed flags', async () => {
    const out: string[] = [];
    expect(await runEngineShadow(['seed', '--help'], { out: l => out.push(l), err: () => undefined })).toBe(0);
    const help = out.join('\n');
    expect(help).toContain('gbrain engine shadow seed [--json] [--budget-minutes <n|none>] [--batch-rows <n>] [--skip-disk-check] [--restart | --reseed [--yes]]');
    expect(help).toContain('GBRAIN_SHADOW_SEED_BUDGET_MINUTES');
  });

  test('runSeed with no budget (null) ignores the clock; the budget text reads in minutes', async () => {
    await fill();
    let t = 0;
    const record = await runSeed(primary, fakeTarget(PAGES_ONLY), { primaryEngine: 'pglite', budgetMs: null, now: () => new Date(t += 3_600_000) });
    expect(record.relations.pages?.imported).toBe(2);
    expect(new SeedBudgetError('pages', 90_000).message).toContain('ran past its 1.5-minute budget while copying pages');
    expect(parseSeedBudgetMs('0')).toBeNull();
    expect(parseSeedBudgetMs(' None ')).toBeNull();
    expect(parseSeedBudgetMs('120')).toBe(7_200_000);
    expect(parseSeedBudgetMs('0.5')).toBe(30_000);
    for (const bad of ['', '-1', '1e3', 'Infinity', '12m', '0x10']) expect(parseSeedBudgetMs(bad)).toBeUndefined();
  });
});
