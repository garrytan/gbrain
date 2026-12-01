/**
 * The write-comparison scenarios shared by test/shadow-write-compare.test.ts (PGLite) and test/e2e/shadow-write-compare.test.ts
 * (Postgres): the preimage read, the scratch replay with the real addon, the counts that must never be comparable, and the
 * promise that the pilot never changes what a primary write does. Everything here talks to a real primary.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import { afterEach, beforeEach } from 'bun:test';
import { sampleTransactionWritesForTests } from '../../src/shadow/write-capture.ts';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { evaluateReadiness, WRITE_CLIENT_LIMIT, WRITE_COVERAGE_LIMIT, WRITE_COVERAGE_NAMED, WRITE_PGLITE_LIMIT, type ShadowStatus } from '../../src/core/engine-swap/readiness.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { importFile } from '../../src/core/import-file.ts';
import { assertPreparedFactWithdrawals } from '../../src/core/facts/withdrawal.ts';
import { writePageAliases } from '../../src/core/mentions/pass.ts';
import { operationsByName, type OperationContext } from '../../src/core/operations.ts';
import { performSync } from '../../src/commands/sync.ts';
import { runImport } from '../../src/commands/import.ts';
import { claimWorktree } from '../../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { makeGitFixture } from '../helpers/git-fixture.ts';
import { mkdirSync } from 'node:fs';
import type { RustAddon } from '../../src/core/rust-engine/addon-loader.ts';
import { attachShadow, attachShadowParts, writeGeneration } from '../../src/shadow/attach.ts';
import { ShadowFollower } from '../../src/shadow/follower.ts';
import { buildFollowStatus, readFollowerFile, renderFollowStatus } from '../../src/shadow/follow-status.ts';
import { newMirrorCounters } from '../../src/shadow/mirror.ts';
import { writeSeedRecord } from '../../src/shadow/seed.ts';
import { wrapShadowEngine } from '../../src/shadow/wrapper.ts';
import { wrapShadowSibling } from '../../src/shadow/state.ts';
import { completeWriteRow, insertPublicationEffects, lockPersistenceCounters } from '../../src/core/engine-sql/persistence-journal.ts';
import { sqlWrites } from '../../src/shadow/sql-writes.ts';
import { sealImportedPage } from '../../src/core/engine-sql/write-guards.ts';
import { renderFragment } from '../../src/core/engine-sql/fragment.ts';
import { pageSearchVectorSql } from '../../src/core/fts-language.ts';
import { bookkeepingStatements, createWriteSampler, JOURNAL_MEMBER_STATEMENTS, PUT_PAGE_OPTIONS, readPreimage, samplePgliteWritesForTests } from '../../src/shadow/write-capture.ts';
import { completeEffectRow, lockEffectGuard } from '../../src/core/engine-sql/persistence-effect-worker.ts';
import { setEffectTransactionLimits } from '../../src/core/engine-sql/remote-links.ts';
import { declarePersistence } from '../../src/core/engine-sql/persistence-declaration.ts';
import { lockEffectClaimRow } from '../../src/core/engine-sql/embedding-install.ts';
import { createWriteComparer } from '../../src/shadow/write-compare-child.ts';
import { openRustEngine, type RustEngineAddonHandle } from '../../src/core/rust-engine.ts';
import { LOST_NONQUALIFYING, MAX_PRE_LINKS, QUALIFYING_LINE_REASONS, readWriteSnapshot, readWriteTally, WRITE_SAMPLE_FORMAT, WriteTally, type WriteEvent } from '../../src/shadow/write-compare.ts';
import { encodeArgs } from '../../src/shadow/codec.ts';
import { ensureEpoch, readEpoch } from '../../src/shadow/evidence-epoch.ts';
import { shadowAdapterVersion } from '../../src/shadow/adapter-identity.ts';
import { withEnv } from './with-env.ts';
import { withStoredSlug } from '../../src/core/utils.ts';
import { fillSeedFixture as fillSharedFixture, seedInto } from './shadow-seed-fixture.ts';


/**
 * The shared fixture with its one link of a type with no temporal state (`member_of`): a link write on a temporal type (`works_at`) is booked `uncomparable` / `temporal_state`
 * (the SQL engines refresh link_relationships beside it, which the comparison does not read), so the scenarios that replay link writes use a plain reference type.
 */
const fillSeedFixture = (engine: BrainEngine): Promise<void> => fillSharedFixture(engine, 'member_of');

export interface WriteCompareContext {
  primary: () => BrainEngine;
  /** Puts the primary back to an empty brain before a scenario (a clone per test needs nothing). */
  reset: () => Promise<void>;
  kind: 'pglite' | 'postgres';
  tempDir: () => string;
  /** The built addon and its path; absent where there is none (the replay scenarios then skip). */
  addon?: () => RustAddon;
  addonPath?: string;
}

const NOW = new Date('2026-12-01T00:00:00Z');
export const page = (title: string) => ({ type: 'person', title, compiled_truth: `${title}.`, timeline: '' }) as never;
export async function until(check: () => boolean, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) { if (Date.now() > end) throw new Error('timed out waiting'); await new Promise((r) => setTimeout(r, 25)); }
}
export const row5 = (doc: Partial<ShadowStatus>) => evaluateReadiness(doc as ShadowStatus, NOW).criteria.find((c) => c.n === 5)!;

/** A real tally on `dir` under a fixed epoch, and what it holds (zero counts before its first write). `pid` is the child it stands for. */
export function tallyOn(dir: string, pid: number = process.pid) {
  const epoch = ensureEpoch(dir, { seed_id: 's', rust_addon_sha256: 'a', comparator_version: 1, adapter_version: 'x', capability_set_hash: null, readiness_policy_hash: 'p' }, NOW.getTime()).epoch_id;
  const zero = { comparable: 0, unexplained_difference: 0, uncomparable: 0, capability_missing: 0, capability_missing_by_family: {} as Record<string, number>, uncomparable_by_reason: {} as Record<string, number>, in_flight: [] as number[] };
  return { tally: new WriteTally(dir, () => epoch, () => true, pid), epoch, counts: () => readWriteTally(dir, epoch) ?? zero };
}

const UNWRITTEN = { slug: 'people/before-the-write-example', title: 'Before the write' };
/** A comparer over fake scratch engines: `imported` shapes the import result, `put` stands for the Rust write and `connect` for the store open (it gets the store path). `counts()` is what its tally holds; `tally` replaces the real one; `pid` is the child the tally stands for. */
export function fakeComparer(dir: string, over: { imported?: (rows: number) => Record<string, unknown>; put?: () => Promise<void>; page?: unknown; connect?: (path: string) => Promise<void>; scratchRoot?: string; alive?: () => boolean; tally?: WriteTally; pid?: number; adapterVersion?: number | string } = {}) {
  const on = tallyOn(dir, over.pid);
  const comparer = createWriteComparer({
    dir, tally: over.tally ?? on.tally, alive: over.alive ?? (() => true), load: { ok: true, addon: {} } as never, scratchRoot: over.scratchRoot, adapterVersion: over.adapterVersion,
    // Each replay opens a fresh scratch store, so whether the Rust write ran is per store (outside-voice p16 finding 5).
    openEngine: (_addon, path) => { let wrote = false; return {
      connect: async () => { await over.connect?.(path); }, disconnect: async () => {},
      storeFor: async () => ({ importRelation: async (_s: string, _r: string, rows: unknown[]) => ({ imported: rows.length, skipped: 0, dropped: 0, unmapped_columns: [], losses: {}, ...over.imported?.(rows.length) }) }),
      // The copy reads another page until the Rust write runs, as a real write changes what the copy reads: a read-back equal to its preimage compares nothing.
      putPage: async () => { wrote = true; await (over.put ?? (async () => {}))(); }, getPage: async () => (wrote ? over.page ?? null : UNWRITTEN), getLinks: async () => [],
    }; },
  });
  return Object.assign(comparer, { counts: on.counts });
}
/**
 * Replaces `member` of `engine` once, for the shadow's own call only: the sampler's preimage read calls it on the engine itself, the sampled write calls it on its
 * facade (statement-hold.ts), and the write now runs first, at its call. Every other call reaches the real member.
 */
export const onlyShadowRead = (engine: BrainEngine, member: 'transaction', replacement: () => Promise<unknown>) => {
  const real = engine[member] as (...a: unknown[]) => unknown;
  let used = false;
  return spyOn(engine, member).mockImplementation(function (this: unknown, ...a: unknown[]) {
    if (!used && this === engine) { used = true; return replacement(); }
    return real.apply(this, a);
  } as never);
};
export const settle = async (c: { handle(e: WriteEvent): void; idle(): Promise<unknown> }, events: WriteEvent[]) => { for (const e of events) c.handle(e); await c.idle(); };

/** Counts the preimage reads an engine is asked for: they run inside a transaction, so this watches the SQL its transactions run. */
/**
 * Calls `act` before every read-back page read of a sampled write: the getPage on the engine itself, or, on Postgres, on the read-only transaction
 * the read-back runs in. The pin read (a nested transaction's engine, inside the sampled transaction) never triggers it.
 */
function onReadBack(engine: BrainEngine, act: () => Promise<unknown>): { restore: () => void } {
  const realGetPage = engine.getPage as (...a: Parameters<BrainEngine['getPage']>) => ReturnType<BrainEngine['getPage']>;
  const realTransaction = engine.transaction as (...a: Parameters<BrainEngine['transaction']>) => ReturnType<BrainEngine['transaction']>;
  const readOnly = new WeakSet<object>();
  const txHook = spyOn(engine, 'transaction').mockImplementation((function (this: BrainEngine, fn: (tx: BrainEngine) => Promise<unknown>, opts?: { readOnly?: boolean }) {
    return realTransaction.call(this, (opts?.readOnly && this === engine ? (tx: BrainEngine) => { readOnly.add(tx); return fn(tx); } : fn) as never, opts as never);
  }) as never);
  const hook = spyOn(engine, 'getPage').mockImplementation((async function (this: object, ...args: Parameters<BrainEngine['getPage']>) { if (this === engine || readOnly.has(this)) await act(); return realGetPage.apply(this, args); }) as never);
  return { restore: () => { hook.mockRestore(); txHook.mockRestore(); } };
}

export function watchPreimage(engine: BrainEngine): { count: () => number; restore: () => void } {
  let n = 0;
  // Called with the caller's own `this`: a sampled write calls it on the sampler's facade, whose driver holds the write's statements (statement-hold.ts).
  const real = engine.transaction as (this: unknown, fn: (tx: BrainEngine) => Promise<unknown>, opts?: unknown) => Promise<unknown>;
  const spy = spyOn(engine, 'transaction').mockImplementation((function (this: unknown, fn: (tx: BrainEngine) => Promise<unknown>, opts?: unknown) {
    let counted = false; // one preimage read is a few statements in one transaction
    return real.call(this, (tx) => fn(new Proxy(tx, {
      get: (target, prop) => {
        const value = Reflect.get(target, prop, target);
        if (prop !== 'executeRaw' || typeof value !== 'function') return typeof value === 'function' ? value.bind(target) : value;
        return (sql: unknown, ...rest: unknown[]) => { if (!counted && typeof sql === 'string' && sql.includes('shadow write preimage')) { counted = true; n++; } return value.call(target, sql, ...rest); };
      },
    })), opts);
  }) as never);
  return { count: () => n, restore: () => spy.mockRestore() };
}

/**
 * Holds the next sampled write inside its preimage read, on a gate the test opens: once armed, the first statement of a preimage read waits. `entered` resolves when a read is
 * waiting, so a test acts exactly then, whatever the load.
 */
export function holdPreimage(engine: BrainEngine): { arm: () => void; entered: Promise<void>; release: () => void; restore: () => void } {
  let armed = false; let release!: () => void; let enter!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const real = engine.transaction.bind(engine) as (fn: (tx: BrainEngine) => Promise<unknown>, opts?: unknown) => Promise<unknown>;
  const spy = spyOn(engine, 'transaction').mockImplementation(((fn: (tx: BrainEngine) => Promise<unknown>, opts?: unknown) => real((tx) => fn(new Proxy(tx, {
    get: (target, prop) => {
      const value = Reflect.get(target, prop, target);
      if (prop !== 'executeRaw' || typeof value !== 'function') return typeof value === 'function' ? value.bind(target) : value;
      return async (sql: unknown, ...rest: unknown[]) => {
        if (armed && typeof sql === 'string' && sql.includes('shadow write preimage')) { armed = false; enter(); await gate; }
        return value.call(target, sql, ...rest);
      };
    },
  })), opts)) as never);
  return { arm: () => { armed = true; }, entered, release, restore: () => spy.mockRestore() };
}

/** What the write-counter scenarios share: the real wrapper with the real follower as its sink, a write from another process, and a hook between a commit and its read-back. */
function fenceKit(ctx: WriteCompareContext) {
  const primary = ctx.primary;
  const addonOf = (): RustAddon => ctx.addon!();
    const pg = ctx.kind === 'postgres';
    const putEvents = (inbox: WriteEvent[]) => inbox.filter((e) => e.op === 'putPage');
    const sampled = (inbox: WriteEvent[], op: string) => inbox.filter((e) => e.op === op && e.outcome === undefined);
    /** The real wrapper with the real follower as its sink, the follower's write count as the sampler's `generation` (attach.ts), and the real data fence where the brain has one. The follower reads nothing (no child): only its publish counters matter here. */
    function prod(opts: { generation?: () => number | undefined; send?: (line: string) => boolean; preimageTimeoutMs?: number } = {}) {
      const follower = new ShadowFollower({ reads: { pauseMs: 0, read: async () => { throw new Error('no reads in this rig'); }, close: async () => {} } as never, send: () => true, rpc: async () => { throw new Error('no child in this rig'); } });
      const inbox: WriteEvent[] = [];
      const sampler = createWriteSampler({ rate: 1, generation: opts.generation ?? writeGeneration(follower), send: opts.send ?? ((line) => { inbox.push(JSON.parse(line)); return true; }), active: () => true, preimageTimeoutMs: opts.preimageTimeoutMs });
      const sink = { counters: newMirrorCounters(), offer: () => {}, active: () => true };
      return { follower, inbox, wrapped: wrapShadowEngine(primary(), sink, { sampleRate: 0, follow: { sink: follower }, writes: sampler }) };
    }
    const opCtx = (wrapped: BrainEngine) => ({ engine: wrapped, config: {}, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: true }) as unknown as OperationContext;
    const replay = async (events: WriteEvent[]) => {
      const dir = ctx.tempDir(); const on = tallyOn(dir);
      await settle(createWriteComparer({ dir, tally: on.tally, alive: () => true, load: { ok: true, addon: addonOf() } as never, scratchRoot: ctx.tempDir() }), events);
      return on.counts();
    };
    /** A write from another process: a child bun process on its own connection to this database (Postgres only). */
    async function otherProcessWrite(sql: string, params: string[] = []): Promise<void> {
      if (!pg) { await primary().executeRaw(sql.replace(/\$1/g, `'${params[0]}'`)); return; } // PGLite: a second process cannot open the file (its single-writer lock), so the write is made unwrapped, as no other process could
      const [{ d }] = await primary().executeRaw<{ d: string }>('SELECT current_database() AS d');
      if (!d.startsWith('gbrain_test_')) throw new Error('refusing to write to a database that is not a test clone');
      const url = new URL(process.env.DATABASE_URL!); url.pathname = `/${d}`;
      const child = Bun.spawn([process.execPath, '-e', "import postgres from '#postgres'; const s = postgres(process.env.OTHER_URL, { max: 1, prepare: false }); await s.unsafe(process.env.OTHER_SQL, JSON.parse(process.env.OTHER_PARAMS)); await s.end();"], {
        cwd: join(import.meta.dir, '..', '..'), env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', OTHER_URL: url.toString(), OTHER_SQL: sql, OTHER_PARAMS: JSON.stringify(params) }, stdout: 'ignore', stderr: 'pipe',
      });
      if (await child.exited !== 0) throw new Error(`other process failed: ${await new Response(child.stderr).text()}`);
    }
    /** Runs `act` once, between the commit and the read-back of the first sampled write (the first read-back's page read). */
    function between(act: () => Promise<unknown>): { restore: () => void } {
      let once = true;
      return onReadBack(primary(), async () => { if (once) { once = false; await act(); } });
    }
    const fresh = async () => { await ctx.reset(); await fillSeedFixture(primary()); await primary().setConfig('search.contextual_retrieval', 'none'); };
  return { pg, putEvents, sampled, prod, opCtx, replay, otherProcessWrite, between, fresh };
}

export function defineWriteCompareScenarios(ctx: WriteCompareContext): void {
  const primary = ctx.primary;
  const addonOf = (): RustAddon => ctx.addon!();
  /** The primary behind the write sampler at rate 1; `inbox` holds what a serving process would send the child. */
  function rig(opts: { send?: (line: string) => boolean; preimageTimeoutMs?: number; lost?: (reason: string) => boolean; random?: () => number; generation?: () => number } = {}) {
    const inbox: WriteEvent[] = [];
    const sampler = createWriteSampler({ rate: 1, random: opts.random, generation: opts.generation, send: opts.send ?? ((line) => { inbox.push(JSON.parse(line)); return true; }), active: () => true, preimageTimeoutMs: opts.preimageTimeoutMs, lost: opts.lost });
    const sink = { counters: newMirrorCounters(), offer: () => {}, active: () => true };
    return { inbox, sampler, wrapped: wrapShadowEngine(primary(), sink, { sampleRate: 0, writes: sampler }) };
  }
  const tallyOf = async (events: WriteEvent[], over?: Parameters<typeof fakeComparer>[1]) => {
    const comparer = fakeComparer(ctx.tempDir(), over);
    await settle(comparer, events);
    return comparer.counts();
  };

  describe('the preimage read', () => {
    test('copies the page, its links and the pages they reach, and only the link between a pair for a link write', async () => {
      await ctx.reset();
      await fillSeedFixture(primary());
      const alice = { source: 'default', slug: 'people/alice-example' };
      const acme = { source: 'default', slug: 'companies/acme-example' };
      const forDelete = await readPreimage(primary(), 'deletePage', [alice]);
      expect(forDelete.pages.map((p) => p.slug).sort()).toEqual(['companies/acme-example', 'people/alice-example']); // the link's other end comes along
      expect(forDelete.links).toHaveLength(1);
      expect(forDelete.pages.every((p) => !('k0' in p) && typeof p.compiled_truth === 'string')).toBe(true);
      const forLink = await readPreimage(primary(), 'addLink', [alice, acme]);
      expect(forLink.links.map((l) => l.link_type)).toEqual(['member_of']);
      expect((await readPreimage(primary(), 'putPage', [{ source: 'default', slug: 'people/new-example' }])).pages).toEqual([]); // a page not there yet has no rows
    }, 60_000);

    test('a read that does not finish in time counts uncomparable (preimage_timeout) and the write still goes through', async () => {
      await ctx.reset();
      const hang = onlyShadowRead(primary(), 'transaction', () => new Promise(() => {}));
      const { inbox, wrapped } = rig({ preimageTimeoutMs: 50 });
      await wrapped.putPage('people/slow-example', page('Slow Example'));
      hang.mockRestore();
      expect(await primary().getPage('people/slow-example')).not.toBeNull();
      await until(() => inbox.length >= 1); // booked once the write's own outcome is in: the write runs at its call, before the read
      expect(inbox.map((e) => [e.outcome, e.reason])).toEqual([['uncomparable', 'preimage_timeout']]);
      expect((await tallyOf(inbox)).comparable).toBe(0);
    }, 60_000);

    test('a sampled write whose statements reach the engine past the hold (it settles before its preimage is read) is never compared (hold_bypassed), and the write goes through', async () => {
      await ctx.reset();
      const engine = primary();
      // The member calls the raw engine, not the sampler's facade: its statements are not held, so it ends while the shadow's (slowed) preimage read still runs.
      const realPut = engine.putPage;
      const put = spyOn(engine, 'putPage').mockImplementation(function (this: unknown, ...a: unknown[]) { return (realPut as Function).apply(engine, a); } as never);
      const realTx = engine.transaction;
      const tx = spyOn(engine, 'transaction').mockImplementation(async function (this: unknown, ...a: unknown[]) {
        if (String(new Error().stack).includes('readPreimage')) await new Promise((r) => setTimeout(r, 300));
        return (realTx as Function).apply(this, a);
      } as never);
      try {
        const { inbox, wrapped } = rig({ preimageTimeoutMs: 5_000 });
        await wrapped.putPage('people/bypass-example', page('Bypass Example'));
        expect(await engine.getPage('people/bypass-example')).not.toBeNull();
        await until(() => inbox.length >= 1);
        expect(inbox.map((e) => [e.outcome, e.reason])).toEqual([['uncomparable', 'hold_bypassed']]);
      } finally { put.mockRestore(); tx.mockRestore(); }
    }, 60_000);

    // Postgres only, and registered only there: a skipped test fails the rust-store lane's every-test-ran check.
    if (ctx.kind === 'postgres') test('the id-named write (stripStaleFrontmatterKeys) is not a pilot write since ruling C2: no page-id lookup is made and it is booked capability_missing', async () => {
      await ctx.reset();
      await fillSeedFixture(primary());
      const [row] = await primary().executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', ['companies/acme-example']);
      const { inbox, wrapped } = rig();
      await wrapped.stripStaleFrontmatterKeys({ sourceId: 'default', ids: [Number(row!.id)] });
      await until(() => inbox.length >= 1);
      expect(inbox.map((e) => [e.op, e.outcome, e.family, e.targets])).toEqual([['stripStaleFrontmatterKeys', 'capability_missing', 'pages:stripStaleFrontmatterKeys', undefined]]);
    }, 60_000);
  });

  (ctx.addon ? describe : describe.skip)('a sampled page or link write replayed on a scratch Rust store', () => {
    const addonOf = (): RustAddon => ctx.addon!();

    async function replay(act: (engine: BrainEngine, sampled: (n: number) => Promise<void>) => Promise<void>, expectEvents: number, tamper?: (e: WriteEvent) => void) {
      await ctx.reset();
      await fillSeedFixture(primary());
      const dir = ctx.tempDir();
      const { inbox, wrapped } = rig();
      await act(wrapped, (n) => until(() => inbox.length >= n)); // a write that lands while an earlier sample is still being read back moves it
      await until(() => inbox.length >= expectEvents);
      const on = tallyOn(dir);
      const scratch = ctx.tempDir();
      const comparer = createWriteComparer({ dir, tally: on.tally, alive: () => true, load: { ok: true, addon: addonOf() } as never, scratchRoot: scratch });
      if (tamper) inbox.forEach(tamper);
      await settle(comparer, inbox);
      return { tally: on.counts(), inbox, dir, scratch };
    }

    test('a write whose changed rows match is counted comparable (putPage, addLink, addLinksBatch, removeLink, deletePage)', async () => {
      const out = await replay(async (e, sampled) => {
        await e.putPage('people/dora-example', page('Dora Example')); await sampled(1);
        await e.addLink('people/dora-example', 'companies/acme-example', 'works at', 'member_of'); await sampled(2);
        await e.addLinksBatch([{ from_slug: 'people/alice-example', to_slug: 'people/dora-example', link_type: 'knows', context: 'met' }]); await sampled(3);
        await e.removeLink('people/alice-example', 'companies/acme-example', 'member_of'); await sampled(4);
        await e.deletePage('people/alice-example');
      }, 5);
      expect(out.tally).toMatchObject({ comparable: 5, unexplained_difference: 0, uncomparable: 0, capability_missing: 0 });
      expect(readdirSync(out.scratch)).toEqual([]); // every scratch store is deleted
    }, 120_000);

    test('a link write and a page edit inside a transaction are not compared (write sampling is off inside transactions, ruling 0055 C): each is booked uncomparable (in_transaction) at its call, and both commit', async () => {
      const out = await replay(async (e, sampled) => {
        await e.transaction(async (tx) => { await tx.addLinksBatch([{ from_slug: 'people/alice-example', to_slug: 'companies/acme-example', link_type: 'mentions', context: 'in a transaction' }]); }); await sampled(1);
        const snapshot = await primary().readPageSnapshot('companies/acme-example');
        await e.transaction(async (tx) => { await Promise.all([tx.createVersion('companies/acme-example', { sourceId: 'default', preimage: snapshot } as never), tx.putPage('companies/acme-example', page('Acme Edited'), { sourceId: 'default', inline: true })]); }); await sampled(3);
      }, 3);
      expect(out.inbox.map((e) => [e.op, e.outcome, e.reason])).toEqual([['addLinksBatch', 'uncomparable', 'in_transaction'], ['createVersion', 'capability_missing', undefined], ['putPage', 'uncomparable', 'in_transaction']]); // the version row is a family the pilot does not compare
      expect(out.tally).toMatchObject({ comparable: 0, unexplained_difference: 0, uncomparable: 2, capability_missing: 1 });
      expect((await primary().getPage('companies/acme-example'))?.title).toBe('Acme Edited');
      expect((await primary().getLinks('people/alice-example')).some((l) => l.to_slug === 'companies/acme-example' && l.link_type === 'mentions')).toBe(true);
    }, 120_000);

    test('addLink, removeLink and deletePage inside a transaction are booked uncomparable (in_transaction) at their call and never replayed; rolled back, they leave no change (a rolled-back write is still booked: it is booked before it runs)', async () => {
      const out = await replay(async (e, sampled) => {
        await e.transaction(async (tx) => { await tx.addLink('people/alice-example', 'companies/acme-example', 'in a transaction', 'member_of'); }); await sampled(1);
        await e.transaction(async (tx) => { await tx.removeLink('people/alice-example', 'companies/acme-example', 'member_of'); }); await sampled(2);
        for (const undo of [(tx: BrainEngine) => tx.addLink('people/alice-example', 'companies/acme-example', 'undone', 'invests_in'), (tx: BrainEngine) => tx.removeLink('people/alice-example', 'companies/acme-example'), (tx: BrainEngine) => tx.deletePage('people/alice-example')]) {
          await expect(e.transaction(async (tx) => { await undo(tx); throw new Error('roll back'); })).rejects.toThrow('roll back');
        }
        expect(await primary().getPage('people/alice-example')).not.toBeNull();
        await e.transaction(async (tx) => { await tx.deletePage('people/alice-example'); }); await sampled(6);
        expect(await primary().getPage('people/alice-example')).toBeNull();
      }, 6);
      expect(out.inbox.map((e) => [e.op, e.reason])).toEqual([['addLink', 'in_transaction'], ['removeLink', 'in_transaction'], ['addLink', 'in_transaction'], ['removeLink', 'in_transaction'], ['deletePage', 'in_transaction'], ['deletePage', 'in_transaction']]);
      expect(out.tally).toMatchObject({ comparable: 0, unexplained_difference: 0, uncomparable: 6, capability_missing: 0 });
    }, 120_000);

    test('forty samples handed to the child together all wait their turn and are replayed: none is shed queue_full (master kept 16 and shed the rest)', async () => {
      const out = await replay(async (e, sampled) => {
        for (let n = 1; n <= 40; n++) { await e.putPage(`people/burst-${n}-example`, page(`Burst ${n} Example`)); await sampled(n); }
      }, 40);
      expect(out.tally).toMatchObject({ comparable: 40, unexplained_difference: 0, uncomparable: 0, capability_missing: 0 });
      expect(out.tally.uncomparable_by_reason.queue_full).toBeUndefined();
    }, 180_000);

    test('a write whose changed rows differ is counted unexplained_difference, never comparable', async () => {
      const out = await replay(async (e) => { await e.putPage('people/dora-example', page('Dora Example')); }, 1, (ev) => {
        (ev.post as { pages: Array<{ title: string }> }).pages[0]!.title = 'Not What Rust Wrote';
      });
      expect(out.tally).toMatchObject({ comparable: 0, unexplained_difference: 1 });
    }, 60_000);

    /** One hand-made sample through the real comparer and the real addon (what the serving process would have sent). */
    async function lone(event: WriteEvent) {
      const dir = ctx.tempDir();
      const on = tallyOn(dir);
      const comparer = createWriteComparer({ dir, tally: on.tally, alive: () => true, load: { ok: true, addon: addonOf() } as never, scratchRoot: ctx.tempDir() });
      await settle(comparer, [event]);
      return on.counts();
    }

    test('a write that names no page to compare is uncomparable (target_unresolved), never comparable (it read back nothing from both sides)', async () => {
      const empty = { sources: [], pages: [], links: [] };
      const tally = await lone({ t: 'write', op: 'addLinksBatch', v: WRITE_SAMPLE_FORMAT, producer_adapter_version: shadowAdapterVersion(), args: encodeArgs([[]]), pre: empty, post: { pages: [], links: [] }, moved: false });
      expect(tally).toMatchObject({ comparable: 0, unexplained_difference: 0, uncomparable: 1, uncomparable_by_reason: { target_unresolved: 1 } });
    }, 60_000);

    test('a target_unresolved sample and a nothing_to_compare sample each add 1 to uncomparable and leave comparable and unexplained_difference as they were', async () => {
      // Neither reason settles or stands for a lost page write: they are ordinary uncomparable verdicts, never a lost-line reason.
      for (const reason of ['target_unresolved', 'nothing_to_compare']) { expect(QUALIFYING_LINE_REASONS.has(reason)).toBe(false); expect(LOST_NONQUALIFYING.has(reason)).toBe(false); }
      const noop = (await replay(async (e) => { await e.removeLink('companies/acme-example', 'people/alice-example', 'member_of'); }, 1)).inbox[0]!; // the link runs the other way
      const empty = { sources: [], pages: [], links: [] };
      const unnamed: WriteEvent = { t: 'write', op: 'addLinksBatch', v: WRITE_SAMPLE_FORMAT, producer_adapter_version: shadowAdapterVersion(), args: encodeArgs([[]]), pre: empty, post: { pages: [], links: [] }, moved: false };
      const dir = ctx.tempDir(); const on = tallyOn(dir);
      on.tally.note('comparable'); on.tally.note('unexplained_difference'); on.tally.save();
      let before = on.counts();
      expect(before).toMatchObject({ comparable: 1, unexplained_difference: 1, uncomparable: 0 });
      for (const [event, reason] of [[unnamed, 'target_unresolved'], [noop, 'nothing_to_compare']] as const) {
        await settle(createWriteComparer({ dir, tally: on.tally, alive: () => true, load: { ok: true, addon: addonOf() } as never, scratchRoot: ctx.tempDir() }), [event]);
        const after = on.counts();
        expect(after).toMatchObject({ comparable: before.comparable, unexplained_difference: before.unexplained_difference, uncomparable: before.uncomparable + 1, capability_missing: before.capability_missing });
        expect(after.uncomparable_by_reason[reason]).toBe((before.uncomparable_by_reason[reason] ?? 0) + 1);
        before = after;
      }
    }, 120_000);

    test('a link removal with no link to remove is uncomparable (nothing_to_compare), never comparable: the wrong direction, the wrong type, or no link at all', async () => {
      const out = await replay(async (e, sampled) => {
        await e.removeLink('companies/acme-example', 'people/alice-example', 'member_of'); await sampled(1); // the link runs the other way
        await e.removeLink('people/alice-example', 'companies/acme-example', 'invests_in'); // another type
      }, 2);
      expect(out.tally).toMatchObject({ comparable: 0, unexplained_difference: 0, uncomparable: 2, uncomparable_by_reason: { nothing_to_compare: 2 } });
    }, 120_000);

    test('a link removal from a page to itself is replayed and counted comparable (one page, named twice)', async () => {
      const out = await replay(async (e) => {
        await primary().addLink('people/alice-example', 'people/alice-example', 'self', 'knows'); // not sampled: the primary, unwrapped
        await e.removeLink('people/alice-example', 'people/alice-example', 'knows');
      }, 1);
      expect(out.tally).toMatchObject({ comparable: 1, unexplained_difference: 0, uncomparable: 0 });
    }, 120_000);

    // The nine members added to the comparison (B1): each is replayed on a scratch Rust store and compared (a real primary, the real addon), and a deliberate
    // difference in what the primary read back is detected, never counted comparable. The three stamps are tampered in their own new column only. Since ruling C2
    // the two soft deletes and stripStaleFrontmatterKeys are not pilot writes: each is booked capability_missing under its family and the primary still changes.
    const ALICE = { slug: 'people/alice-example', source_id: 'default' };
    const ACME = { slug: 'companies/acme-example', source_id: 'default' };
    const post = (ev: WriteEvent, i = 0) => (ev.post as { pages: Array<Record<string, unknown>> }).pages[i]!;
    const NINE: Array<{ op: string; act: (e: BrainEngine, sampled: (n: number) => Promise<void>) => Promise<unknown>; changed: (p: BrainEngine) => Promise<boolean>; tamper: (ev: WriteEvent) => void }> = [
      { op: 'softDeletePage', act: (e) => e.softDeletePage(ALICE.slug, { sourceId: 'default' }),
        changed: async (p) => (await p.getPage(ALICE.slug, { includeDeleted: true }))?.deleted_at != null, tamper: (ev) => { post(ev).deleted_at = null; } },
      { op: 'softDeletePages', act: (e) => e.softDeletePages([ALICE.slug, ACME.slug], { sourceId: 'default' }),
        changed: async (p) => (await p.getPage(ACME.slug, { includeDeleted: true }))?.deleted_at != null, tamper: (ev) => { post(ev, 1).deleted_at = null; } },
      { op: 'refreshPageBody', act: (e) => e.refreshPageBody(ALICE.slug, 'default', 'Alice now runs the gadget team.', '', 'hash-after-refresh'),
        changed: async (p) => (await p.getPage(ALICE.slug))?.compiled_truth === 'Alice now runs the gadget team.', tamper: (ev) => { post(ev).compiled_truth = 'Not what Rust wrote'; } },
      { op: 'stripStaleFrontmatterKeys',
        act: async (e) => {
          await primary().executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"title": "stale", "keep": "me"}'::jsonb WHERE slug = $1`, [ALICE.slug]);
          const [row] = await primary().executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', [ALICE.slug]);
          return e.stripStaleFrontmatterKeys({ sourceId: 'default', ids: [Number(row!.id)] });
        },
        changed: async (p) => { const fm = (await p.getPage(ALICE.slug))?.frontmatter as Record<string, unknown>; return fm.keep === 'me' && !('title' in fm); }, tamper: (ev) => { post(ev).frontmatter = { title: 'stale', keep: 'me' }; } },
      { op: 'setEmotionalWeightBatch', act: (e) => e.setEmotionalWeightBatch([{ ...ALICE, weight: 0.75 }, { ...ACME, weight: 0.25 }]),
        changed: async (p) => Math.abs(Number((await p.getPage(ALICE.slug))?.emotional_weight) - 0.75) < 1e-6, tamper: (ev) => { post(ev).emotional_weight = 0.5; } },
      { op: 'removeLinksByPagesAndSource',
        act: async (e) => { const [link] = await primary().getLinks(ALICE.slug); return e.removeLinksByPagesAndSource([ALICE], { linkSource: link!.link_source! }); },
        changed: async (p) => (await p.getLinks(ALICE.slug)).length === 0, tamper: (ev) => { (ev.post as { links: unknown[] }).links = ['["a","link the primary no longer has"]']; } },
      { op: 'markPagesExtractedBatch', act: (e) => e.markPagesExtractedBatch([{ ...ALICE, extractedAt: '2026-11-01T00:00:00.000Z' }, ACME], '2026-11-02T00:00:00.000Z'),
        changed: async (p) => (await p.executeRaw<{ n: string }>(`SELECT count(*)::text AS n FROM pages WHERE links_extracted_at IS NOT NULL`))[0]!.n === '2', tamper: (ev) => { post(ev).links_extracted_at = '1'; } },
      { op: 'markPagesAttendanceBlocked',
        act: async (e) => e.markPagesAttendanceBlocked([{ ...ALICE, revision: (await primary().getPage(ALICE.slug))!.knowledge_revision! }]),
        changed: async (p) => (await p.executeRaw<{ n: string }>(`SELECT count(*)::text AS n FROM pages WHERE links_attendance_blocked_revision IS NOT NULL`))[0]!.n === '1', tamper: (ev) => { post(ev).links_attendance_blocked_revision = null; } },
      { op: 'setPageEmbeddingSignature', act: (e) => e.setPageEmbeddingSignature(ALICE.slug, { sourceId: 'default', signature: 'model-a:1536' }),
        changed: async (p) => (await p.executeRaw<{ s: string }>(`SELECT embedding_signature AS s FROM pages WHERE slug = $1`, [ALICE.slug]))[0]!.s === 'model-a:1536', tamper: (ev) => { post(ev).embedding_signature = 'model-b:768'; } },
    ];
    const C2 = new Set(['softDeletePage', 'softDeletePages', 'stripStaleFrontmatterKeys']);
    for (const m of NINE.filter((x) => C2.has(x.op))) {
      test(`${m.op}: not a pilot write since ruling C2, so it is booked capability_missing under its family, never compared, and the primary really changed`, async () => {
        const out = await replay(async (e, sampled) => { await m.act(e, sampled); }, 1);
        expect(await m.changed(primary())).toBe(true);
        expect(out.inbox.map((e) => [e.op, e.outcome, e.family])).toEqual([[m.op, 'capability_missing', `pages:${m.op}`]]);
        expect(out.tally).toMatchObject({ comparable: 0, unexplained_difference: 0, uncomparable: 0, capability_missing: 1, capability_missing_by_family: { [`pages:${m.op}`]: 1 } });
      }, 120_000);
    }
    for (const m of NINE.filter((x) => !C2.has(x.op))) {
      test(`${m.op}: a sampled write whose changed rows match is counted comparable, and the primary really changed`, async () => {
        const out = await replay(async (e, sampled) => { await m.act(e, sampled); }, 1);
        expect(await m.changed(primary())).toBe(true);
        expect(out.inbox[0]!.op).toBe(m.op);
        expect(out.tally).toMatchObject({ comparable: 1, unexplained_difference: 0, uncomparable: 0, capability_missing: 0 });
      }, 120_000);

      test(`${m.op}: a difference in what the primary read back is counted unexplained_difference, never comparable`, async () => {
        const out = await replay(async (e, sampled) => { await m.act(e, sampled); }, 1, m.tamper);
        expect(out.tally).toMatchObject({ comparable: 0, unexplained_difference: 1, uncomparable: 0 });
      }, 120_000);
    }

    // Two sources that hold the same slugs: each batch write is keyed on (source_id, slug), so the copy and the read-back must name the right page in each source.
    const TEAM = 'team-b-example';
    const ALICE_B = { slug: ALICE.slug, source_id: TEAM };
    const twoSources = async (): Promise<void> => {
      await primary().executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [TEAM]);
      await primary().putPage(ALICE.slug, page('Alice Example (team b)'), { sourceId: TEAM });
      await primary().putPage(ACME.slug, page('Acme Example (team b)'), { sourceId: TEAM });
    };
    const TWO_SOURCE: Array<{ op: string; act: (e: BrainEngine) => Promise<unknown>; changed: (p: BrainEngine) => Promise<boolean> }> = [
      { op: 'softDeletePages', act: (e) => e.softDeletePages([ALICE.slug, ACME.slug], { sourceId: TEAM }),
        changed: async (p) => (await p.getPage(ALICE.slug, { sourceId: TEAM, includeDeleted: true }))?.deleted_at != null && (await p.getPage(ALICE.slug, { sourceId: 'default' }))?.deleted_at == null },
      { op: 'setEmotionalWeightBatch', act: (e) => e.setEmotionalWeightBatch([{ ...ALICE, weight: 0.75 }, { ...ALICE_B, weight: 0.25 }]),
        changed: async (p) => Math.abs(Number((await p.getPage(ALICE.slug, { sourceId: TEAM }))?.emotional_weight) - 0.25) < 1e-6 && Math.abs(Number((await p.getPage(ALICE.slug, { sourceId: 'default' }))?.emotional_weight) - 0.75) < 1e-6 },
      { op: 'markPagesExtractedBatch', act: (e) => e.markPagesExtractedBatch([{ ...ALICE, extractedAt: '2026-11-01T00:00:00.000Z' }, ALICE_B], '2026-11-02T00:00:00.000Z'),
        changed: async (p) => (await p.executeRaw<{ n: string }>(`SELECT count(DISTINCT links_extracted_at)::text AS n FROM pages WHERE slug = $1 AND links_extracted_at IS NOT NULL`, [ALICE.slug]))[0]!.n === '2' },
      { op: 'markPagesAttendanceBlocked',
        act: async (e) => e.markPagesAttendanceBlocked([{ ...ALICE_B, revision: (await primary().getPage(ALICE.slug, { sourceId: TEAM }))!.knowledge_revision! }]),
        changed: async (p) => (await p.executeRaw<{ s: string }>(`SELECT string_agg(source_id, ',') AS s FROM pages WHERE links_attendance_blocked_revision IS NOT NULL`))[0]!.s === TEAM },
      { op: 'removeLinksByPagesAndSource',
        act: async (e) => { const [link] = await primary().getLinks(ALICE.slug); return e.removeLinksByPagesAndSource([ALICE, ALICE_B], { linkSource: link!.link_source! }); },
        changed: async (p) => (await p.getLinks(ALICE.slug)).length === 0 },
    ];
    for (const m of TWO_SOURCE) {
      test(`${m.op}: a batch over two sources that hold the same slug ${C2.has(m.op) ? 'changes only the named page and is booked capability_missing (ruling C2)' : 'is compared on (source_id, slug), and only the named page changes'}`, async () => {
        const out = await replay(async (e) => { await twoSources(); await m.act(e); }, 1);
        expect(await m.changed(primary())).toBe(true);
        expect(out.inbox[0]!.op).toBe(m.op);
        if (C2.has(m.op)) expect(out.tally).toMatchObject({ comparable: 0, unexplained_difference: 0, uncomparable: 0, capability_missing: 1 });
        else expect(out.tally).toMatchObject({ comparable: 1, unexplained_difference: 0, uncomparable: 0, capability_missing: 0 });
      }, 120_000);
    }

    test('a difference on the second source\'s page of a two-source batch is counted unexplained_difference, never comparable', async () => {
      const team = (ev: WriteEvent): Record<string, unknown> => (ev.post as { pages: Array<Record<string, unknown>> }).pages.find((p) => p?.source_id === TEAM)!;
      const out = await replay(async (e) => { await twoSources(); await e.setEmotionalWeightBatch([{ ...ALICE, weight: 0.75 }, { ...ALICE_B, weight: 0.25 }]); }, 1, (ev) => { team(ev).emotional_weight = 0.75; });
      expect(out.tally).toMatchObject({ comparable: 0, unexplained_difference: 1, uncomparable: 0 });
      const marked = await replay(async (e) => { await twoSources(); await e.markPagesExtractedBatch([{ ...ALICE, extractedAt: '2026-11-01T00:00:00.000Z' }, ALICE_B], '2026-11-02T00:00:00.000Z'); }, 1, (ev) => { team(ev).links_extracted_at = '1'; });
      expect(marked.tally).toMatchObject({ comparable: 0, unexplained_difference: 1, uncomparable: 0 });
    }, 120_000);

    test('a write whose pages are not in the copy is uncomparable (target_absent), and a batch with one page that is there is compared', async () => {
      const out = await replay(async (e, sampled) => {
        await e.softDeletePage('people/never-example', { sourceId: 'default' }); await sampled(1); // capability_missing since ruling C2
        await e.refreshPageBody('people/never-example', 'default', 'x', '', 'h'); await sampled(2);
        await e.setPageEmbeddingSignature('people/never-example', { signature: 'm:1' }); await sampled(3);
        await e.markPagesExtractedBatch([{ slug: 'people/never-example', source_id: 'default' }], '2026-11-02T00:00:00.000Z'); await sampled(4);
        await e.setEmotionalWeightBatch([{ ...ALICE, weight: 0.5 }, { slug: 'people/never-example', source_id: 'default', weight: 0.5 }]);
      }, 5);
      expect(out.tally).toMatchObject({ comparable: 1, unexplained_difference: 0, uncomparable: 3, capability_missing: 1, uncomparable_by_reason: { target_absent: 3 } });
    }, 120_000);

    test('a write whose pages cannot be named is uncomparable (target_unresolved) and still goes through: an empty link batch; softDeletePage with no source and stripStaleFrontmatterKeys are capability_missing since ruling C2', async () => {
      const out = await replay(async (e, sampled) => {
        await e.softDeletePage(ALICE.slug); await sampled(1); // no sourceId: it hides the slug in every source
        await e.stripStaleFrontmatterKeys({ sourceId: 'default', ids: [987654] }); await sampled(2);
        await e.addLinksBatch([]);
      }, 3);
      expect(await primary().getPage(ALICE.slug, { includeDeleted: true })).toMatchObject({ deleted_at: expect.anything() });
      expect(out.tally).toMatchObject({ comparable: 0, uncomparable: 1, capability_missing: 2, uncomparable_by_reason: { target_unresolved: 1 } });
    }, 120_000);

    test('removeLinksByPagesAndSource keeps the typed-NER pairs it is told to keep: they are not counted as removed, and the rest is compared', async () => {
      const out = await replay(async (e) => {
        const [link] = await primary().getLinks(ALICE.slug);
        await e.removeLinksByPagesAndSource([ALICE], { linkSource: link!.link_source!, keepTypedNerPairs: [{ from_slug: ALICE.slug, from_source_id: 'default', to_slug: ACME.slug, to_source_id: 'default' }] });
      }, 1);
      expect(out.tally).toMatchObject({ unexplained_difference: 0, comparable: 1 }); // the link is a plain one, not typed NER: removed on both sides
    }, 60_000);

    test('removeLinksByPagesAndSource with a real typed-NER link: the kept one survives on both sides, the other is removed, and the write is compared', async () => {
      let kept: unknown[] = [];
      const out = await replay(async (e) => {
        await primary().putPage('people/dora-example', page('Dora Example')); // not sampled: the primary, unwrapped
        const [link] = await primary().getLinks(ALICE.slug);
        await primary().addLink(ALICE.slug, 'people/dora-example', 'knows Dora', 'knows', link!.link_source!);
        await primary().executeRaw(`UPDATE links SET link_kind = 'typed_ner' WHERE link_type = 'member_of'`);
        await e.removeLinksByPagesAndSource([ALICE], { linkSource: link!.link_source!, keepTypedNerPairs: [{ from_slug: ALICE.slug, from_source_id: 'default', to_slug: ACME.slug, to_source_id: 'default' }] });
        kept = (await primary().getLinks(ALICE.slug)).map((l) => [l.to_slug, l.link_type]);
      }, 1);
      expect(kept).toEqual([[ACME.slug, 'member_of']]);
      expect(out.tally).toMatchObject({ comparable: 1, unexplained_difference: 0, uncomparable: 0 });
    }, 60_000);

    test('removeLinksByPagesAndSource that keeps its only typed-NER link has nothing to compare', async () => {
      const out = await replay(async (e) => {
        const [link] = await primary().getLinks(ALICE.slug);
        await primary().executeRaw(`UPDATE links SET link_kind = 'typed_ner' WHERE link_type = 'member_of'`);
        await e.removeLinksByPagesAndSource([ALICE], { linkSource: link!.link_source!, keepTypedNerPairs: [{ from_slug: ALICE.slug, from_source_id: 'default', to_slug: ACME.slug, to_source_id: 'default' }] });
      }, 1);
      expect(out.tally).toMatchObject({ comparable: 0, uncomparable: 1, uncomparable_by_reason: { nothing_to_compare: 1 } });
    }, 60_000);

    test('a link between two neighbours of the written page is copied too: removing links from one corner of a triangle is compared, not booked moved', async () => {
      const out = await replay(async (e) => {
        await primary().putPage('people/dora-example', page('Dora Example')); // not sampled: the primary, unwrapped
        const [link] = await primary().getLinks(ALICE.slug);
        await primary().addLink(ALICE.slug, 'people/dora-example', 'knows Dora', 'knows', link!.link_source!);
        await primary().addLink(ACME.slug, 'people/dora-example', 'employs Dora', 'employs', link!.link_source!); // between the two neighbours
        await e.removeLinksByPagesAndSource([ALICE], { linkSource: link!.link_source! });
      }, 1);
      expect(out.inbox[0]!.moved).toBe(false);
      expect(out.tally).toMatchObject({ comparable: 1, unexplained_difference: 0, uncomparable: 0 });
    }, 60_000);

    // On Postgres the data fence re-reads the copy after the write. These two pin that it reads only the links among the copied pages: an unchanged link from a copied
    // neighbour to a page the copy never held (a soft-deleted one, or one of hundreds) must not fail the fence and book the sample moved.
    test('a neighbour\'s unchanged link to a soft-deleted page the copy never held: removing links is compared, not booked moved', async () => {
      const out = await replay(async (e) => {
        await primary().putPage('people/dora-example', page('Dora Example')); // not sampled: the primary, unwrapped
        const [link] = await primary().getLinks(ALICE.slug);
        await primary().addLink(ACME.slug, 'people/dora-example', 'employs Dora', 'employs', link!.link_source!); // a second hop from the written page
        await primary().executeRaw(`UPDATE pages SET deleted_at = now() WHERE slug = 'people/dora-example'`);
        await e.removeLinksByPagesAndSource([ALICE], { linkSource: link!.link_source! });
      }, 1);
      expect(out.inbox[0]!.moved).toBe(false);
      expect(out.tally).toMatchObject({ comparable: 1, unexplained_difference: 0, uncomparable: 0 });
    }, 60_000);

    test('a neighbour with more unrelated links than the copy holds: removing links is compared, not booked moved', async () => {
      const out = await replay(async (e) => {
        await primary().putPage('people/dora-example', page('Dora Example')); // not sampled: the primary, unwrapped
        const [link] = await primary().getLinks(ALICE.slug);
        await primary().executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, link_source)
          SELECT a.id, d.id, 'rel' || g, $3 FROM pages a, pages d, generate_series(1, ${MAX_PRE_LINKS + 1}) g WHERE a.slug = $1 AND d.slug = $2`, [ACME.slug, 'people/dora-example', link!.link_source!]);
        await e.removeLinksByPagesAndSource([ALICE], { linkSource: link!.link_source! });
      }, 1);
      expect(out.inbox[0]!.moved).toBe(false);
      expect(out.tally).toMatchObject({ comparable: 1, unexplained_difference: 0, uncomparable: 0 });
    }, 60_000);

    test('stripStaleFrontmatterKeys is never replayed since ruling C2: it carries no preimage and is booked capability_missing, so no scratch store holds its ids', async () => {
      const out = await replay(async (e) => {
        await primary().executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"title": "stale"}'::jsonb WHERE slug = $1`, [ALICE.slug]);
        const [row] = await primary().executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', [ALICE.slug]);
        await e.stripStaleFrontmatterKeys({ sourceId: 'default', ids: [Number(row!.id)] });
      }, 1);
      expect(out.inbox[0]!.pre).toBeUndefined();
      expect(out.tally).toMatchObject({ comparable: 0, unexplained_difference: 0, uncomparable: 0, capability_missing: 1 });
    }, 60_000);

    test('an addon that lacks the three-column read cannot compare: uncomparable (addon_unavailable), never comparable', async () => {
      const dir = ctx.tempDir(); const on = tallyOn(dir);
      const comparer = createWriteComparer({
        dir, tally: on.tally, alive: () => true, load: { ok: true, addon: {} } as never, scratchRoot: ctx.tempDir(),
        openEngine: () => ({ connect: async () => {}, disconnect: async () => {}, storeFor: async () => ({ brain: {}, importRelation: async (_s: string, _r: string, rows: unknown[]) => ({ imported: rows.length, skipped: 0, dropped: 0, unmapped_columns: [], losses: {} }) }), putPage: async () => {}, getPage: async () => null, getLinks: async () => [] }),
      });
      await settle(comparer, [{ t: 'write', op: 'putPage', v: WRITE_SAMPLE_FORMAT, producer_adapter_version: shadowAdapterVersion(), args: encodeArgs(['people/x-example', page('X Example')]), pre: { sources: [], pages: [], links: [] }, post: { pages: [null], links: [] }, moved: false }]);
      expect(on.counts()).toMatchObject({ comparable: 0, uncomparable: 1, uncomparable_by_reason: { addon_unavailable: 1 } });
    });

    test('removeLinksByPagesAndSource with only links it keeps or links of another source has nothing to compare', async () => {
      const out = await replay(async (e) => { await e.removeLinksByPagesAndSource([ALICE], { linkSource: 'no-such-source' }); }, 1);
      expect(out.tally).toMatchObject({ comparable: 0, uncomparable: 1, uncomparable_by_reason: { nothing_to_compare: 1 } });
    }, 60_000);

    test('a difference that comes with another write landing meanwhile is uncomparable, not unexplained', async () => {
      const out = await replay(async (e) => { await e.putPage('people/dora-example', page('Dora Example')); }, 1, (ev) => {
        (ev.post as { pages: Array<{ title: string }> }).pages[0]!.title = 'Changed By Someone Else';
        ev.moved = true;
      });
      expect(out.tally).toMatchObject({ comparable: 0, unexplained_difference: 0, uncomparable: 1, uncomparable_by_reason: { moved: 1 } });
    }, 60_000);

    test('a sampled comparison through a real child is recorded: status reads measured, and the swap row counts it, on PGLite as on Postgres', async () => {
      const home = ctx.tempDir();
      await ctx.reset();
      await fillSeedFixture(primary());
      const { record } = await seedInto(primary(), addonOf(), home, ctx.kind);
      writeSeedRecord(home, record);
      const state = { version: 1, enabled: true, started_at: 'x', sample_rate: 1, write_sample_rate: 1, queue_bound: 64, plan_hash: 'h', brain: 'b', primary_engine: ctx.kind };
      let pid = 0;
      await withEnv({ GBRAIN_HOME: ctx.tempDir(), GBRAIN_RUST_ENGINE_ADDON: ctx.addonPath! }, async () => {
        const attached = attachShadowParts(primary(), home, state as never, { gbrainArgv: [process.execPath, join(import.meta.dir, '..', '..', 'src', 'cli.ts')], recordsWriteComparisons: true });
        try {
          await attached.engine.addTag('people/alice-example', 'team'); // another family, sampled too
          await until(() => (readFollowerFile(home)?.applied_rows ?? 0) > 0 && attached.supervisor.childPid !== null, 90_000); // its write is published before the next sample starts: another write landing meanwhile would move it
          await attached.engine.addLink('people/alice-example', 'companies/acme-example', 'again', 'invests_in'); // a direct pilot write, sampled at 1
          pid = attached.supervisor.childPid ?? 0;
          await until(() => { const w = buildFollowStatus(home, state as never, NOW).write_comparisons; return w.comparable + w.uncomparable > 0 && w.capability_missing > 0; }, 90_000); // the sample is read back off the request path, then replayed by the child
        } finally { attached.supervisor.stop(); attached.reconciler?.stop(); }
      });
      if (pid) await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 60_000); // the child drained what it was sent and exited
      const status = buildFollowStatus(home, state as never, NOW);
      expect(status.write_comparisons).toMatchObject({ state: 'measured', sample_rate: 1, comparable: 1, unexplained_difference: 0, capability_missing: 1, capability_missing_by_family: { tags: 1 } });
      const row = row5({ write_comparisons: status.write_comparisons as ShadowStatus['write_comparisons'] });
      expect(row.state).toBe('fail'); // 1 of 1,000 comparable: the pass rule is unchanged
      expect(row.detail).toContain('1 of 1000 comparable');
      expect(row.detail).toContain(WRITE_COVERAGE_LIMIT);
      expect(row.detail).toContain(WRITE_COVERAGE_NAMED); // the owner's wording, verbatim, names every write type left uncompared
      expect(row.detail).toContain('sampled so far: tags 1');
      expect(renderFollowStatus(status).join('\n')).toContain(`comparable 1, unexplained 0`);
    }, 180_000);

    /** Five pilot writes, one per member the comparison replays. */
    const PILOT: Array<(e: BrainEngine) => Promise<unknown>> = [
      (e) => e.putPage('people/dora-example', page('Dora Example')),
      (e) => e.addLink('people/dora-example', 'companies/acme-example', 'member', 'member_of'),
      (e) => e.putPage('people/dora-example', page('Dora Example Edited')),
      (e) => e.removeLink('people/dora-example', 'companies/acme-example', 'member_of'),
      (e) => e.deletePage('people/dora-example'),
    ];
    /** A seeded PGLite shadow home with a real child, attached as production attaches it (the engine factory's own call), around `run`. */
    async function attachedAsProduction(run: (engine: BrainEngine, counted: () => number) => Promise<void>) {
      const home = ctx.tempDir();
      await ctx.reset();
      await fillSeedFixture(primary());
      const { record } = await seedInto(primary(), addonOf(), home, ctx.kind);
      writeSeedRecord(home, record);
      const state = { version: 1, enabled: true, started_at: 'x', sample_rate: 1, write_sample_rate: 1, queue_bound: 64, plan_hash: 'h', brain: 'b', primary_engine: ctx.kind };
      const counted = (): number => { const w = buildFollowStatus(home, state as never, NOW).write_comparisons; return w.comparable + w.uncomparable + w.unexplained_difference; };
      let pid = 0;
      await withEnv({ GBRAIN_HOME: ctx.tempDir(), GBRAIN_RUST_ENGINE_ADDON: ctx.addonPath! }, async () => {
        const attached = attachShadowParts(primary(), home, state as never, { gbrainArgv: [process.execPath, join(import.meta.dir, '..', '..', 'src', 'cli.ts')], recordsWriteComparisons: true });
        try {
          await attached.engine.addTag('people/alice-example', 'pilot'); // another family: it starts the child, and its write is published before the first pilot write
          await until(() => (readFollowerFile(home)?.applied_rows ?? 0) > 0 && attached.supervisor.childPid !== null, 90_000);
          await run(attached.engine, counted);
          pid = attached.supervisor.childPid ?? 0;
        } finally { attached.supervisor.stop(); attached.reconciler?.stop(); }
      });
      if (pid) await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 60_000);
      const status = buildFollowStatus(home, state as never, NOW);
      return { status, row: row5({ write_comparisons: status.write_comparisons as ShadowStatus['write_comparisons'] }) };
    }

    // With the test-only switch on, the comparison itself stays tested. The order of calls made behind a sampled save is not pinned here: with the hold on it
    // can differ from shadow off (finding OV3, pinned in test/shadow-write-order-sweep.test.ts), which is why PGLite sampling ships off.
    (ctx.addon && ctx.kind === 'pglite' ? test : test.skip)('a PGLite shadow brain at write rate 1, attached as production attaches it with the test-only sampling switch on, compares its pilot writes', async () => {
      const { status, row } = await attachedAsProduction(async (engine, counted) => {
        for (const [i, write] of PILOT.entries()) {
          await write(engine);
          await until(() => counted() > i, 90_000); // each sample is replayed before the next write: a write landing during a read-back would rightly move it
        }
      });
      expect(status.write_comparisons).toMatchObject({ state: 'measured', sample_rate: 1, comparable: PILOT.length, unexplained_difference: 0, uncomparable: 0 });
      expect(row.detail).toContain(`${PILOT.length} of 1000 comparable`);
    }, 300_000);

    // As shipped (owner ruling of 2026-11-29): a PGLite brain builds no write sampler (attach.ts buildsWriteSampler), so nothing is sampled, held or read
    // before a write, and calls made behind a save end exactly as with the shadow off. Criterion 5 reads missing (no evidence), never pass.
    (ctx.addon && ctx.kind === 'pglite' ? test : test.skip)('as shipped, a PGLite shadow brain at write rate 1 samples no write: nothing is counted or read before it, calls behind a save end as with the shadow off, and criterion 5 reads missing', async () => {
      // The same calls, none awaited, on the unwrapped primary and on the shadowed one: shadow-off parity is the order a write must keep.
      const race = async (e: BrainEngine, slug: string) => {
        const saved = e.putPage(slug, page('Order One'));
        const raised = e.executeRaw(`UPDATE pages SET title = 'Order Two' WHERE slug = '${slug}'`);
        const raisedAgain = e.executeRaw(`UPDATE pages SET title = 'Order Three' WHERE slug = '${slug}'`);
        const read = e.getPage(slug);
        const inTx = e.transaction(async (tx) => tx.getPage(slug));
        const second = e.putPage(`${slug}-2`, page('Two A')); const secondAgain = e.putPage(`${slug}-2`, page('Two B'));
        await Promise.all([saved, raised, raisedAgain, second, secondAgain]);
        return { read: (await read)?.title ?? null, inTx: (await inTx)?.title ?? null, saved: (await primary().getPage(slug))?.title ?? null, second: (await primary().getPage(`${slug}-2`))?.title ?? null };
      };
      let off: unknown; let on: unknown;
      samplePgliteWritesForTests(false);
      const watch = watchPreimage(primary());
      try {
        const { status, row } = await attachedAsProduction(async (engine) => {
          for (const write of PILOT) await write(engine);
          off = await race(primary(), 'people/order-off');
          on = await race(engine, 'people/order-on');
        });
        expect(on).toEqual(off);
        expect(watch.count()).toBe(0); // no preimage read, so nothing is held or read before a write
        expect(status.write_comparisons).toMatchObject({ state: 'capability_missing', comparable: 0, unexplained_difference: 0, uncomparable: 0 });
        expect(row.state).toBe('missing');
        expect(row.detail).toContain('no evidence');
        expect(row.detail).toContain(WRITE_PGLITE_LIMIT); // the named loss rides on the missing row
      } finally { watch.restore(); samplePgliteWritesForTests(true); } // the PGLite arm runs with the test switch on (test/shadow-write-compare.test.ts)
    }, 300_000);


    test('a copy whose row text passes the byte cap is refused preimage_too_large on PGLite, counted in UTF-8 bytes, and the save still goes through', async () => {
      await ctx.reset();
      const slug = 'people/large-example';
      const at = { source: 'default', slug };
      // 140,000 two-byte characters are 280,000 bytes: over the 256 KiB cap in bytes, under it in characters. 120,000 are 240,000 bytes: under it.
      await primary().putPage(slug, { ...(page('Large Example') as object), compiled_truth: '\u00e9'.repeat(120_000) } as never);
      expect((await readPreimage(primary(), 'putPage', [at])).pages).toHaveLength(1);
      await primary().putPage(slug, { ...(page('Large Example') as object), compiled_truth: '\u00e9'.repeat(140_000) } as never);
      if (ctx.kind !== 'pglite') { expect((await readPreimage(primary(), 'putPage', [at])).pages).toHaveLength(1); return; } // Postgres stops a slow read on the server instead
      const largest = { bytes: 0 };
      const realTx = primary().transaction.bind(primary()) as (fn: (tx: BrainEngine) => Promise<unknown>, opts?: unknown) => Promise<unknown>;
      const watch = spyOn(primary(), 'transaction').mockImplementation(((fn: (tx: BrainEngine) => Promise<unknown>, opts?: unknown) => realTx((tx) => fn(new Proxy(tx, {
        get: (target, prop) => {
          const value = Reflect.get(target, prop, target);
          if (prop !== 'executeRaw' || typeof value !== 'function') return typeof value === 'function' ? value.bind(target) : value;
          return async (...a: unknown[]) => { const rows = await value.apply(target, a); largest.bytes = Math.max(largest.bytes, Buffer.byteLength(JSON.stringify(rows))); return rows; };
        },
      })), opts)) as never);
      try { await expect(readPreimage(primary(), 'putPage', [at])).rejects.toThrow('preimage_too_large'); } finally { watch.mockRestore(); }
      expect(largest.bytes).toBeLessThan(10_000); // refused by a size the database counts: the oversized row never leaves it
      // A source row counts toward the same cap: a small page in a source whose config is large is refused too.
      await primary().executeRaw(`INSERT INTO sources (id, name, config) VALUES ('large-source-example', 'large-source-example', jsonb_build_object('note', repeat(chr(233), 140000))) ON CONFLICT (id) DO NOTHING`);
      await primary().putPage('people/small-example', page('Small Example'), { sourceId: 'large-source-example' } as never);
      await expect(readPreimage(primary(), 'putPage', [{ source: 'large-source-example', slug: 'people/small-example' }])).rejects.toThrow('preimage_too_large');
      const { inbox, wrapped } = rig();
      await wrapped.putPage(slug, page('Small Example'));
      await until(() => inbox.length >= 1);
      expect(inbox.map((e) => [e.outcome, e.reason])).toEqual([['uncomparable', 'preimage_too_large']]);
      expect(await wrapped.getPage(slug)).toMatchObject({ title: 'Small Example' });
      const dir = ctx.tempDir(); const on = tallyOn(dir);
      await settle(fakeComparer(dir, { tally: on.tally }), inbox);
      expect(on.counts()).toMatchObject({ comparable: 0, uncomparable: 1 });
    }, 60_000);


    test('every write the sampler selects ends in the tally, also the one in flight when mirroring stops (it is never lost uncounted)', async () => {
      const home = ctx.tempDir();
      await ctx.reset();
      await fillSeedFixture(primary());
      const { record } = await seedInto(primary(), addonOf(), home, ctx.kind);
      writeSeedRecord(home, record);
      const state = { version: 1, enabled: true, started_at: 'x', sample_rate: 1, write_sample_rate: 1, queue_bound: 64, plan_hash: 'h', brain: 'b', primary_engine: ctx.kind };
      let enabled = true; let selected = 0; let pid = 0;
      // Counts the sampler's own decisions (rate 1: every pilot write it is asked about), independently of what reaches the tally.
      const random = (): number => { if (new Error().stack?.includes('sampledWrite')) selected++; return 0; };
      await withEnv({ GBRAIN_HOME: ctx.tempDir(), GBRAIN_RUST_ENGINE_ADDON: ctx.addonPath! }, async () => {
        // The state file is re-read on every send here (stateCheckMs 0); `enabled` stands for state.json, as `gbrain engine shadow stop` flips it.
        const attached = attachShadowParts(primary(), home, state as never, { gbrainArgv: [process.execPath, join(import.meta.dir, '..', '..', 'src', 'cli.ts')], recordsWriteComparisons: true, random, supervisor: { stateCheckMs: 0, stillEnabled: () => enabled } });
        try {
          await attached.engine.addLink('people/alice-example', 'companies/acme-example', 'first', 'invests_in');
          await until(() => { const w = buildFollowStatus(home, state as never, NOW).write_comparisons; return w.comparable + w.uncomparable + w.unexplained_difference > 0; }, 90_000);
          pid = attached.supervisor.childPid ?? 0;
          enabled = false; // shadow mode is turned off while the next sampled write is being read back
          await attached.engine.removeLink('people/alice-example', 'companies/acme-example', 'invests_in');
          await until(() => attached.supervisor.disabled !== null, 30_000);
          await new Promise((r) => setTimeout(r, 1_000)); // its read-back and send attempt are done
        } finally { attached.supervisor.stop(); attached.reconciler?.stop(); }
      });
      if (pid) await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 60_000); // the child drained what it was sent and exited
      const w = buildFollowStatus(home, state as never, NOW).write_comparisons;
      expect(selected).toBe(2);
      expect(w.comparable).toBe(1);
      // The second sample was selected while mirroring was on: it must be counted (uncomparable with a named reason), never vanish.
      expect({ total: w.comparable + w.unexplained_difference + w.uncomparable + w.capability_missing, uncomparable: w.uncomparable }).toEqual({ total: selected, uncomparable: 1 });
      expect(Object.keys(w.uncomparable_by_reason ?? {})).toHaveLength(1);
    }, 180_000);

    /**
     * Shadow mode is turned off while a sampled write is still in its preimage read, and the first send after that is not a sampled write (a stats line: the reconciler's probe and the follower's
     * lines do the same). Where the write ends is decided here, not by load: `releaseEarly` lets the read go while the disable is waiting for it; otherwise it goes only after the child has ended.
     */
    async function disableWhileInFlight(releaseEarly: boolean) {
      const home = ctx.tempDir();
      await ctx.reset();
      await fillSeedFixture(primary());
      const { record } = await seedInto(primary(), addonOf(), home, ctx.kind);
      writeSeedRecord(home, record);
      const state = { version: 1, enabled: true, started_at: 'x', sample_rate: 1, write_sample_rate: 1, queue_bound: 64, plan_hash: 'h', brain: 'b', primary_engine: ctx.kind };
      let enabled = true; let selected = 0; let pid = 0;
      const random = (): number => { if (new Error().stack?.includes('sampledWrite')) selected++; return 0; };
      const gone = (): boolean => { try { process.kill(pid, 0); return false; } catch { return true; } };
      const hold = holdPreimage(primary());
      try {
        await withEnv({ GBRAIN_HOME: ctx.tempDir(), GBRAIN_RUST_ENGINE_ADDON: ctx.addonPath! }, async () => {
          const attached = attachShadowParts(primary(), home, state as never, { gbrainArgv: [process.execPath, join(import.meta.dir, '..', '..', 'src', 'cli.ts')], recordsWriteComparisons: true, random, supervisor: { stateCheckMs: 0, stillEnabled: () => enabled } });
          try {
            await attached.engine.addLink('people/alice-example', 'companies/acme-example', 'first', 'invests_in');
            await until(() => { const w = buildFollowStatus(home, state as never, NOW).write_comparisons; return w.comparable + w.uncomparable + w.unexplained_difference > 0; }, 90_000);
            pid = attached.supervisor.childPid ?? 0;
            hold.arm();
            const removing = attached.engine.removeLink('people/alice-example', 'companies/acme-example', 'invests_in'); // selected, and waiting in its preimage read
            await hold.entered;
            enabled = false;
            attached.queue.flushStats(); // the first send after the flip is not a sampled write: it disables mirroring
            expect(attached.supervisor.disabled).toBe('stopped');
            if (!releaseEarly && pid) await until(gone, 60_000); // the child has seen the end of its input and gone
            hold.release();
            await removing;
            if (pid) await until(gone, 60_000); // the disable ends the child's input once the samples it waits for are settled, and the child folds them in its last save
          } finally { hold.release(); attached.supervisor.stop(); attached.reconciler?.stop(); }
        });
      } finally { hold.release(); hold.restore(); }
      if (pid) await until(gone, 60_000);
      return { w: buildFollowStatus(home, state as never, NOW).write_comparisons, selected, home };
    }

    /** What the child's last save left in the tally, and what is still waiting in a lost line nothing has folded (status reads that as no evidence, never as measured). */
    const accounted = (w: Awaited<ReturnType<typeof disableWhileInFlight>>['w'], home: string): { total: number; uncomparable: number; unfolded: number } =>
      ({ total: w.comparable + w.unexplained_difference + w.uncomparable + w.capability_missing, uncomparable: w.uncomparable, unfolded: readWriteSnapshot(home, readEpoch(home)?.epoch_id ?? null).unfolded });

    test('a sampled write in its preimage read when a non-sampler send turns mirroring off ends in the tally with a named reason, never dropped', async () => {
      if (ctx.kind !== 'postgres') return; // PGLite samples no write
      const { w, selected, home } = await disableWhileInFlight(false);
      expect(selected).toBe(2);
      expect(accounted(w, home)).toEqual({ total: selected, uncomparable: 1, unfolded: 0 });
      expect(Object.keys(w.uncomparable_by_reason ?? {})).toHaveLength(1);
    }, 180_000);

    test('a sampled write whose read finishes while mirroring is being turned off ends in the tally too (the disabled supervisor refuses it, and says so)', async () => {
      if (ctx.kind !== 'postgres') return; // PGLite samples no write
      const { w, selected, home } = await disableWhileInFlight(true);
      expect(selected).toBe(2);
      expect(accounted(w, home)).toEqual({ total: selected, uncomparable: 1, unfolded: 0 });
      expect(Object.keys(w.uncomparable_by_reason ?? {})).toHaveLength(1);
    }, 180_000);
  });

  describe('write comparison counts', () => {
  test('a write from another family is capability_missing by family, and nothing else', async () => {
    const dir = ctx.tempDir();
    const { inbox, wrapped } = rig();
    await wrapped.putPage('people/dora-example', page('Dora Example')); // pilot: not part of this test
    await wrapped.addTag('people/dora-example', 'team');
    await wrapped.restorePage('people/dora-example'); // a page member the pilot does not cover
    await until(() => inbox.some((e) => e.op === 'restorePage'));
    const others = inbox.filter((e) => e.op === 'addTag' || e.op === 'restorePage');
    expect(others.map((e) => [e.op, e.outcome, e.family, e.pre])).toEqual([['addTag', 'capability_missing', 'tags', undefined], ['restorePage', 'capability_missing', 'pages:restorePage', undefined]]);
    const comparer = fakeComparer(dir);
    await settle(comparer, others);
    expect(comparer.counts()).toMatchObject({ comparable: 0, capability_missing: 2, capability_missing_by_family: { tags: 1, 'pages:restorePage': 1 } });
  });


  test('an uncomparable or unreadable write is never comparable', async () => {
    await ctx.reset();
    await fillSeedFixture(primary());
    const sample = async (act: (e: BrainEngine) => Promise<unknown>) => {
      const { inbox, wrapped } = rig();
      await act(wrapped).catch(() => undefined);
      await until(() => inbox.length >= 1);
      return inbox;
    };
    const tallyOf = async (events: WriteEvent[], over?: Parameters<typeof fakeComparer>[1]) => {
      const comparer = fakeComparer(ctx.tempDir(), over);
      await settle(comparer, events);
      return comparer.counts();
    };
    // The preimage could not be loaded into the scratch store (one row skipped).
    expect(await tallyOf(await sample((e) => e.putPage('people/alice-example', page('Alice Example'))), { imported: (rows) => ({ imported: rows - 1, skipped: 1 }) }))
      .toMatchObject({ comparable: 0, unexplained_difference: 0, uncomparable: 1, uncomparable_by_reason: { preimage_not_loaded: 1 } });
    // Rust refused the write.
    expect(await tallyOf(await sample((e) => e.putPage('people/frank-example', page('Frank Example'))), { put: async () => { throw new Error('refused'); } }))
      .toMatchObject({ comparable: 0, uncomparable: 1, uncomparable_by_reason: { rust_write_failed: 1 } });
    // A delete of a page the preimage does not hold compares nothing.
    const absent = await sample((e) => e.deletePage('people/never-example'));
    // The primary write failed (the link names no page), the write ran inside a transaction, and the preimage could not be read (the write still goes through).
    const failed = await sample((e) => e.addLink('people/nobody-example', 'people/ghost-example'));
    const inTx = await sample((e) => e.transaction((tx) => tx.transaction((nested) => nested.addLink('people/alice-example', 'companies/acme-example', 'in a transaction', 'invests_in')))); // a write in a nested transaction (a savepoint) is not compared
    const snapshot = onlyShadowRead(primary(), 'transaction', () => Promise.reject(new Error('no snapshot')));
    const unreadable = await sample((e) => e.putPage('people/hank-example', page('Hank Example')));
    snapshot.mockRestore();
    expect(await primary().getPage('people/hank-example')).not.toBeNull();
    const events = [...failed, ...inTx, ...unreadable];
    expect(await tallyOf(events)).toMatchObject({
      comparable: 0, unexplained_difference: 0, uncomparable: 3, uncomparable_by_reason: { primary_write_failed: 1, in_transaction: 1, preimage_unreadable: 1 },
    });
    expect(await tallyOf(absent)).toMatchObject({ comparable: 0, unexplained_difference: 0, uncomparable: 1 });
  }, 60_000);

    test('a pilot write that names no page is sent uncomparable (target_unresolved) by the serving process, and the write still goes through', async () => {
      await ctx.reset();
      const { inbox, wrapped } = rig();
      await wrapped.addLinksBatch([]);
      await until(() => inbox.length >= 1);
      expect(inbox.map((e) => [e.op, e.outcome, e.reason, e.pre])).toEqual([['addLinksBatch', 'uncomparable', 'target_unresolved', undefined]]);
    }, 60_000);

    /** One B1 member in each transaction shape: the outermost (sampled after the commit), a nested one, and the id-named one (capability_missing since ruling C2). */
    const b1InTransactions = async (): Promise<WriteEvent[]> => {
      await ctx.reset();
      await fillSeedFixture(primary());
      const { inbox, wrapped } = rig();
      await wrapped.transaction(async (tx) => { await tx.setEmotionalWeightBatch([{ slug: 'people/alice-example', source_id: 'default', weight: 0.75 }]); });
      await until(() => inbox.length >= 1);
      await wrapped.transaction(async (tx) => tx.transaction(async (nested) => { await nested.setPageEmbeddingSignature('companies/acme-example', { sourceId: 'default', signature: 'm:1' }); }));
      await until(() => inbox.length >= 2);
      const [row] = await primary().executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', ['companies/acme-example']);
      await wrapped.transaction(async (tx) => { await tx.stripStaleFrontmatterKeys({ sourceId: 'default', ids: [Number(row!.id)] }); });
      await until(() => inbox.length >= 3);
      expect([inbox[0]!.op, inbox[0]!.outcome, inbox[0]!.reason, inbox[0]!.pre]).toEqual(['setEmotionalWeightBatch', 'uncomparable', 'in_transaction', undefined]); // write sampling is off inside transactions (ruling 0055 C)
      expect(inbox.slice(1).map((e) => [e.op, e.outcome, e.reason, e.pre])).toEqual([['setPageEmbeddingSignature', 'uncomparable', 'in_transaction', undefined], ['stripStaleFrontmatterKeys', 'capability_missing', undefined, undefined]]);
      return inbox;
    };

    test('a B1 member in the outermost transaction and in a nested one is uncomparable (in_transaction: write sampling is off inside transactions, ruling 0055 C); the id-named one is capability_missing (ruling C2)', async () => {
      await b1InTransactions();
    }, 60_000);

    (ctx.addon ? test : test.skip)('and the scratch replay counts the outermost and the nested one uncomparable and the id-named one capability_missing', async () => {
      const inbox = await b1InTransactions();
      const dir = ctx.tempDir(); const on = tallyOn(dir);
      await settle(createWriteComparer({ dir, tally: on.tally, alive: () => true, load: { ok: true, addon: addonOf() } as never, scratchRoot: ctx.tempDir() }), inbox);
      expect(on.counts()).toMatchObject({ comparable: 0, unexplained_difference: 0, uncomparable: 2, capability_missing: 1 });
    }, 60_000);

    test('only a comparable verdict counts toward criterion 5: every other outcome adds nothing to comparable, and the row stays closed', async () => {
      const reasons = ['in_transaction', 'target_unresolved', 'nothing_to_compare', 'target_absent', 'preimage_too_large', 'moved'];
      const events: WriteEvent[] = [
        ...reasons.map((reason) => ({ t: 'write', op: 'putPage', outcome: 'uncomparable', reason }) as WriteEvent),
        { t: 'write', op: 'restorePage', outcome: 'capability_missing', family: 'pages:restorePage' } as WriteEvent,
      ];
      const tally = await tallyOf(events);
      expect(tally).toMatchObject({ comparable: 0, unexplained_difference: 0, uncomparable: reasons.length, capability_missing: 1 });
      const row = row5({ write_comparisons: { state: 'measured', sample_rate: 1, comparable: tally.comparable, unexplained_difference: tally.unexplained_difference, uncomparable: tally.uncomparable, capability_missing: tally.capability_missing, capability_missing_by_family: tally.capability_missing_by_family } as ShadowStatus['write_comparisons'] });
      expect(row.state).toBe('fail');
      expect(row.detail).toContain('0 of 1000 comparable');
    });

    test('samples the pipe refused are counted uncomparable on the next one (a full queue is never comparable)', async () => {
      let refuse = 2;
      const lines: string[] = [];
      const { wrapped } = rig({ send: (line) => { if (refuse-- > 0) return false; lines.push(line); return true; } });
      await ctx.reset();
      await wrapped.putPage('people/one-example', page('One Example'));
      await wrapped.putPage('people/two-example', page('Two Example'));
      await wrapped.putPage('people/three-example', page('Three Example'));
      await until(() => lines.length >= 1);
      const events = lines.map((l) => JSON.parse(l) as WriteEvent);
      expect(events[0]!.dropped).toBe(2);
      expect(await tallyOf(events.map((e) => ({ ...e, outcome: 'uncomparable', reason: 'x' })))).toMatchObject({ comparable: 0, uncomparable: 3, uncomparable_by_reason: { send_shed: 2, x: 1 } });
    }, 60_000);
  });

  describe('a sample that cannot reach the child is recorded by the serving process for the child to count (never lost)', () => {
    // These cases sample writes inside a transaction (the settle, bulk and rollback ones); the in_transaction rule ships on, so the tests-only switch lifts it for them and puts it back.
    beforeEach(() => sampleTransactionWritesForTests(true));
    afterEach(() => sampleTransactionWritesForTests(false));

    test('a refused send is reported as send_shed once, and the next line carries no dropped count (it would count twice)', async () => {
      let refuse = 1;
      const lost: string[] = []; const lines: string[] = [];
      const { wrapped } = rig({ send: (line) => { if (refuse-- > 0) return false; lines.push(line); return true; }, lost: (reason) => { lost.push(reason); return true; } });
      await ctx.reset();
      await wrapped.putPage('people/one-example', page('One Example'));
      await wrapped.putPage('people/two-example', page('Two Example'));
      await until(() => lines.length >= 1);
      expect(lost).toEqual(['send_shed']);
      expect(JSON.parse(lines[0]!).dropped).toBeUndefined();
    }, 60_000);

    test('a loss that cannot be recorded (no epoch yet, no writable directory) rides on the next accepted line, never vanishes', async () => {
      let refuse = 1;
      const lines: string[] = [];
      const { wrapped } = rig({ send: (line) => { if (refuse-- > 0) return false; lines.push(line); return true; }, lost: () => false });
      await ctx.reset();
      await wrapped.putPage('people/one-example', page('One Example'));
      await wrapped.putPage('people/two-example', page('Two Example'));
      await until(() => lines.length >= 1);
      expect(JSON.parse(lines[0]!).dropped).toBe(1);
    }, 60_000);

    test('a loss the journal could not take is retried at disconnect, with or without another sample, and keeps its own reason', async () => {
      const calls: Array<[string, boolean]> = [];
      let failFirst = 1; // the refused send's journal append fails
      const lost = (reason: string): boolean => { const ok = failFirst-- <= 0; calls.push([reason, ok]); return ok; };
      const { wrapped, sampler } = rig({ send: () => false, lost });
      await ctx.reset();
      await wrapped.putPage('people/one-example', page('One Example')); // refused; its journal append fails: the count is held in memory
      await until(() => calls.length >= 1);
      await sampler.settle(500); // no further sample comes: settle itself must hand the held count to the journal
      expect(calls).toEqual([['send_shed', false], ['send_shed', true]]);
    }, 60_000);

    test('a read-back abandoned at disconnect whose journal append fails is retried once more by settle, never left only in memory', async () => {
      const calls: Array<[string, boolean]> = []; let tries = 0;
      const lost = (reason: string): boolean => { const ok = ++tries > 1; calls.push([reason, ok]); return ok; };
      const { wrapped, sampler } = rig({ send: () => true, lost });
      await ctx.reset();
      // The step after the write that is held: the data fence's transaction on Postgres, the read-back's links statement on PGLite (it has no fence).
      const member = ctx.kind === 'postgres' ? 'transaction' : 'executeRaw';
      const held = (a: unknown[]): boolean => member === 'transaction' || String(a[0]).includes('/* shadow write links */');
      const raw = primary()[member] as (this: unknown, ...a: unknown[]) => Promise<unknown>;
      let armed = false; let release = (): void => {};
      const stuck = new Promise<void>((resolve) => { release = resolve; });
      // Called with the caller's own `this`: the sampled write calls it on the sampler's facade, whose driver holds its statements (statement-hold.ts).
      const spy = spyOn(primary(), member).mockImplementation((function (this: unknown, ...a: unknown[]) { return armed && held(a) ? stuck.then(() => raw.apply(this, a)) : raw.apply(this, a); }) as never);
      try {
        await wrapped.putPage('people/abandon-retry-example', page('Abandon Retry Example'));
        armed = true;
        await new Promise((resolve) => setTimeout(resolve, 200));
        await sampler.settle(100);
        expect(calls).toEqual([['readback_abandoned', false], ['readback_abandoned', true]]);
      } finally { release(); spy.mockRestore(); }
    }, 60_000);

    (ctx.addon ? test : test.skip)('a refused sample never stalls a primary write: with an empty (crash-left) tally lock the write still returns at once, and the loss is recorded without the lock', async () => {
      const home = ctx.tempDir();
      await ctx.reset();
      await fillSeedFixture(primary());
      const { record } = await seedInto(primary(), addonOf(), home, ctx.kind);
      writeSeedRecord(home, record);
      const state = { version: 1, enabled: true, started_at: 'x', sample_rate: 1, write_sample_rate: 1, queue_bound: 64, plan_hash: 'h', brain: 'b', primary_engine: ctx.kind };
      let enabled = true; let pid = 0;
      await withEnv({ GBRAIN_HOME: ctx.tempDir(), GBRAIN_RUST_ENGINE_ADDON: ctx.addonPath! }, async () => {
        const attached = attachShadowParts(primary(), home, state as never, { gbrainArgv: [process.execPath, join(import.meta.dir, '..', '..', 'src', 'cli.ts')], recordsWriteComparisons: true, random: () => 0, supervisor: { stateCheckMs: 0, stillEnabled: () => enabled } });
        const lock = join(home, 'write-comparisons.lock');
        try {
          await attached.engine.addLink('people/alice-example', 'companies/acme-example', 'first', 'invests_in');
          await until(() => { const w = buildFollowStatus(home, state as never, NOW).write_comparisons; return w.comparable + w.uncomparable + w.unexplained_difference > 0; }, 90_000);
          pid = attached.supervisor.childPid ?? 0;
          writeFileSync(lock, ''); // a lock a crashed process left: taking it would wait 10 seconds
          enabled = false; // the next sampled write's send is refused (it turns mirroring off)
          const started = Date.now();
          await attached.engine.addTag('people/alice-example', 'stall-probe'); // a write outside the pilot: its sample is sent before the write runs
          expect(Date.now() - started).toBeLessThan(2_000);
          const lostFiles = readdirSync(home).filter((n) => /^write-lost\.\d+\.jsonl$/.test(n));
          expect(lostFiles).toHaveLength(1);
          expect(readFileSync(join(home, lostFiles[0]!), 'utf8')).toContain('"reason":"send_shed"');
        } finally { rmSync(lock, { force: true }); attached.supervisor.stop(); attached.reconciler?.stop(); }
      });
      if (pid) await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 60_000);
      const w = buildFollowStatus(home, state as never, NOW).write_comparisons;
      expect(w.uncomparable_by_reason?.send_shed).toBe(1); // the child that exited folded it into its epoch's tally
    }, 180_000);

    test('a read-back still running at disconnect is counted readback_abandoned once, and sends nothing when it ends late', async () => {
      const lost: string[] = []; const lines: string[] = [];
      const { wrapped, sampler } = rig({ send: (line) => { lines.push(line); return true; }, lost: (reason) => { lost.push(reason); return true; } });
      await ctx.reset();
      // Once the write itself is done, the data fence after the read-back (a transaction) waits until released on Postgres; on PGLite (no fence) the read-back's
      // links statement waits. Called with the caller's own `this` (the facade).
      const member = ctx.kind === 'postgres' ? 'transaction' : 'executeRaw';
      const held = (a: unknown[]): boolean => member === 'transaction' || String(a[0]).includes('/* shadow write links */');
      const raw = primary()[member] as (this: unknown, ...a: unknown[]) => Promise<unknown>;
      let calls = 0; let armed = false; let release = (): void => {};
      const stuck = new Promise<void>((resolve) => { release = resolve; });
      const spy = spyOn(primary(), member).mockImplementation((function (this: unknown, ...a: unknown[]) { return armed && held(a) ? (calls++, stuck.then(() => raw.apply(this, a))) : raw.apply(this, a); }) as never);
      try {
        await wrapped.putPage('people/abandon-example', page('Abandon Example'));
        armed = true;
        await until(() => calls >= 1);
        await sampler.settle(100);
        expect(lost).toEqual(['readback_abandoned']);
        release();
        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(lines).toHaveLength(0); // counted once, here: never also sent
        expect(lost).toEqual(['readback_abandoned']);
      } finally { release(); spy.mockRestore(); }
    }, 60_000);

    /** A sampled putPage held in its preimage read, with the preimage timeout far longer than any settle bound (so the read's own timeout never decides). `through`: the sampler the engine is wrapped with (a fork of the root, or the root). */
    async function heldSample(through: 'root' | 'fork', send: boolean = true) {
      const lost: string[] = []; const lines: string[] = [];
      const base = rig({ send: (line) => { lines.push(line); return send; }, lost: (reason) => { lost.push(reason); return true; }, preimageTimeoutMs: 60_000 });
      const sampler = base.sampler;
      const wrapped = through === 'root' ? base.wrapped : wrapShadowEngine(primary(), { counters: newMirrorCounters(), offer: () => {}, active: () => true }, { sampleRate: 0, writes: sampler.fork() });
      await ctx.reset();
      const hold = holdPreimage(primary());
      hold.arm();
      const writing = wrapped.putPage('people/held-example', page('Held Example'));
      await hold.entered;
      return { sampler, lost, lines, hold, writing };
    }

    test('settle waits for a sample still in its preimage read, and when that read finishes inside the bound the sample is sent, not lost', async () => {
      if (ctx.kind !== 'postgres') return; // PGLite samples no write
      const { sampler, lost, lines, hold, writing } = await heldSample('root');
      try {
        let settled = false;
        const settling = sampler.settle(20_000).then(() => { settled = true; });
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(settled).toBe(false); // was true: a sample in its preimage read was not waited for
        hold.release();
        await writing; await settling;
        expect(lost).toEqual([]);
        expect(lines).toHaveLength(1);
        expect(JSON.parse(lines[0]!).op).toBe('putPage');
      } finally { hold.release(); hold.restore(); }
    }, 60_000);

    test('a sample still in its preimage read at the settle bound is counted readback_abandoned once, and sends nothing when it ends late', async () => {
      if (ctx.kind !== 'postgres') return; // PGLite samples no write
      const { sampler, lost, lines, hold, writing } = await heldSample('root');
      try {
        await sampler.settle(100);
        expect(lost).toEqual(['readback_abandoned']); // was []: the sample was in no list settle looked at
        hold.release();
        await writing;
        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(lines).toHaveLength(0); // counted once, here: never also sent, and the write is not counted a second time (preimage_unreadable, primary_write_failed)
        expect(lost).toEqual(['readback_abandoned']);
      } finally { hold.release(); hold.restore(); }
    }, 60_000);

    test('the settle bound is one overall budget, whatever the wall clock does: a clock that runs backward does not stretch it, and each sample is lost once', async () => {
      if (ctx.kind !== 'postgres') return; // PGLite samples no write
      const { sampler, lost, lines, hold, writing } = await heldSample('root');
      let t = Date.now(); const clock = spyOn(Date, 'now').mockImplementation(() => (t -= 1_000));
      try {
        const started = performance.now();
        await sampler.settle(150);
        const took = performance.now() - started;
        clock.mockRestore();
        expect(took).toBeLessThan(2_000);
        expect(lost).toEqual(['readback_abandoned']);
        hold.release();
        await writing;
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(lines).toHaveLength(0);
        expect(lost).toEqual(['readback_abandoned']);
      } finally { clock.mockRestore(); hold.release(); hold.restore(); }
    }, 60_000);

    /** A sampled putPage inside an open transaction: `during` runs inside the callback, after the write and before the commit. */
    async function inOpenTransaction(during: (sampler: ReturnType<typeof rig>['sampler']) => Promise<void>, end: 'commit' | 'rollback' = 'commit') {
      const lost: string[] = []; const lines: string[] = [];
      const { wrapped, sampler } = rig({ send: (line) => { lines.push(line); return true; }, lost: (reason) => { lost.push(reason); return true; } });
      await ctx.reset();
      const finished = wrapped.transaction(async (tx) => { await tx.putPage('people/open-tx-example', page('Open Tx Example')); await during(sampler); if (end === 'rollback') throw new Error('rolled back'); });
      await (end === 'rollback' ? finished.catch(() => {}) : finished);
      return { sampler, lost, lines };
    }

    test('settle waits for a sample whose transaction is still open, and when it commits inside the bound the sample is sent, not lost', async () => {
      if (ctx.kind !== 'postgres') return; // PGLite samples no write
      let settled = false; let settling: Promise<void> = Promise.resolve();
      const { lost, lines } = await inOpenTransaction(async (sampler) => {
        settling = sampler.settle(20_000).then(() => { settled = true; });
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(settled).toBe(false); // was true: a sample waiting for its commit was not waited for
      });
      await settling;
      expect(lost).toEqual([]);
      expect(lines).toHaveLength(1);
    }, 60_000);

    test('a transaction still open at the settle bound is counted readback_abandoned once, and sends nothing when it commits late', async () => {
      if (ctx.kind !== 'postgres') return; // PGLite samples no write
      const { lost, lines } = await inOpenTransaction(async (sampler) => {
        await sampler.settle(100);
      }).then(async (out) => { await new Promise((resolve) => setTimeout(resolve, 500)); return out; });
      expect(lost).toEqual(['readback_abandoned']); // was []: a sample waiting for its commit was in no list settle looked at
      expect(lines).toHaveLength(0);
    }, 60_000);

    test('a bulk transaction still open at the settle bound is recorded as one lost batch, not one flushed append per sample', async () => {
      if (ctx.kind !== 'postgres') return; // PGLite samples no write
      const calls: Array<{ reason: string; n: number }> = []; const lines: string[] = [];
      const { wrapped, sampler } = rig({ send: (line) => { lines.push(line); return true; }, lost: (reason, n = 1) => { calls.push({ reason, n }); return true; } });
      await ctx.reset();
      await wrapped.transaction(async (tx) => {
        for (let i = 0; i < 5; i++) await tx.putPage(`people/bulk-tx-example-${i}`, page(`Bulk Tx Example ${i}`));
        await sampler.settle(100);
      });
      expect(calls).toEqual([{ reason: 'readback_abandoned', n: 5 }]); // was five calls of one: the production recorder appends and syncs the file and its directory for each call
      expect(lines).toHaveLength(0);
    }, 60_000);

    test('a rolled-back transaction leaves nothing for settle to wait for or count', async () => {
      if (ctx.kind !== 'postgres') return; // PGLite samples no write
      const { sampler, lost, lines } = await inOpenTransaction(async () => {}, 'rollback');
      const started = performance.now();
      await sampler.settle(20_000);
      expect(performance.now() - started).toBeLessThan(2_000);
      expect(lost).toEqual([]);
      expect(lines).toHaveLength(0);
    }, 60_000);

    test('a sample held by a forked sampler (a bulk import or sync worker) is settled by its parent\'s settle: counted readback_abandoned once, and sends nothing when it ends late', async () => {
      if (ctx.kind !== 'postgres') return; // PGLite samples no write
      const { sampler, lost, lines, hold, writing } = await heldSample('fork');
      try {
        await sampler.settle(100);
        expect(lost).toEqual(['readback_abandoned']); // was []: a fork's samples are in its own list, which the root's settle never looked at
        hold.release();
        await writing;
        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(lines).toHaveLength(0);
        expect(lost).toEqual(['readback_abandoned']);
      } finally { hold.release(); hold.restore(); }
    }, 60_000);
  });

  describe('what a sampled write copies and reads back (review findings)', () => {
    const SOURCE = 'team-example';
    const addSource = (): Promise<unknown> => primary().executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [SOURCE]);

    test('a putPage into a named source copies that source, even for a page that is not there yet, and reads that source back', async () => {
      await ctx.reset();
      await addSource();
      const { inbox, wrapped } = rig();
      await wrapped.putPage('people/zed-example', page('Zed Example'), { sourceId: SOURCE } as never);
      await until(() => inbox.length >= 1);
      expect(inbox[0]!.pre!.pages).toEqual([]);
      expect(inbox[0]!.pre!.sources.map((r) => r.id)).toEqual([SOURCE]);
      expect(((inbox[0]!.post as { pages: Array<{ source_id: string }> }).pages[0])?.source_id).toBe(SOURCE);
    }, 60_000);

    (ctx.addon ? test : test.skip)('and the scratch replay of it matches, so it counts comparable', async () => {
      await ctx.reset();
      await addSource();
      const { inbox, wrapped } = rig();
      await wrapped.putPage('people/zed-example', page('Zed Example'), { sourceId: SOURCE } as never);
      await until(() => inbox.length >= 1);
      const dir = ctx.tempDir(); const on = tallyOn(dir);
      await settle(createWriteComparer({ dir, tally: on.tally, alive: () => true, load: { ok: true, addon: addonOf() } as never, scratchRoot: ctx.tempDir() }), inbox);
      expect(on.counts()).toMatchObject({ comparable: 1, unexplained_difference: 0, uncomparable: 0 });
    }, 60_000);

    test('a link whose origin page is named without a source takes the origin from the default source, not the from-source', async () => {
      await ctx.reset();
      await fillSeedFixture(primary());
      await addSource();
      await primary().putPage('people/ann-example', page('Ann Example'), { sourceId: SOURCE } as never);
      await primary().putPage('people/bea-example', page('Bea Example'), { sourceId: SOURCE } as never);
      const { inbox, wrapped } = rig();
      await wrapped.addLink('people/ann-example', 'people/bea-example', 'knows', 'knows', 'markdown', 'people/alice-example', 'frontmatter', { fromSourceId: SOURCE, toSourceId: SOURCE } as never);
      await until(() => inbox.length >= 1);
      expect(inbox[0]!.pre!.pages.map((p) => `${p.source_id}/${p.slug}`).sort()).toEqual(['default/people/alice-example', `${SOURCE}/people/ann-example`, `${SOURCE}/people/bea-example`]);
    }, 60_000);

    test('a write that names more pages than a copy can hold is refused before anything is read, and still goes through', async () => {
      await ctx.reset();
      const links = Array.from({ length: 30 }, (_, i) => ({ from_slug: `people/m${i}-example`, to_slug: `people/n${i}-example`, link_type: 'knows' }));
      const watch = watchPreimage(primary());
      const getPage = spyOn(primary(), 'getPage');
      try {
        const { inbox, wrapped } = rig();
        await wrapped.addLinksBatch(links as never);
        await until(() => inbox.length >= 1);
        expect(inbox.map((e) => [e.outcome, e.reason])).toEqual([['uncomparable', 'preimage_too_large']]);
        expect(watch.count()).toBe(0);
        expect(getPage).not.toHaveBeenCalled();
      } finally { watch.restore(); getPage.mockRestore(); }
    }, 60_000);

    test('a read-back that cannot be encoded (a segmented page whose body getters throw) is one more uncomparable sample, never an unhandled rejection', async () => {
      await ctx.reset();
      await fillSeedFixture(primary());
      const unhandled: unknown[] = [];
      const listen = (reason: unknown): void => { unhandled.push(reason); };
      process.on('unhandledRejection', listen);
      const segmented = Object.defineProperty({ slug: 'people/alice-example' }, 'compiled_truth', { enumerable: true, get: () => { throw new Error('page_body_segmented'); } });
      const getPage = spyOn(primary(), 'getPage').mockResolvedValue(segmented as never);
      try {
        const { inbox, wrapped } = rig();
        await wrapped.addLink('people/alice-example', 'companies/acme-example', 'also', 'member_of');
        await until(() => inbox.length >= 1);
        await new Promise((r) => setTimeout(r, 100));
        expect(inbox.map((e) => [e.outcome, e.reason])).toEqual([['uncomparable', 'readback_failed']]);
        expect(unhandled).toEqual([]);
      } finally { process.off('unhandledRejection', listen); getPage.mockRestore(); }
    }, 60_000);

    test('a write that another process lands between the copy and the read-back makes the sample uncomparable (moved) on a brain others can write, and PGLite skips the fence', async () => {
      await ctx.reset();
      await fillSeedFixture(primary());
      await primary().putPage('people/bob-example', page('Bob Example'));
      const real = primary().addLink;
      // The write runs on the caller's own `this` (the sampler's facade, which holds its statements); the edit "elsewhere" goes to the raw engine after it.
      const link = spyOn(primary(), 'addLink').mockImplementation((async function (this: unknown, ...a: Parameters<typeof real>) { await real.apply(this as never, a); await primary().putPage('people/bob-example', page('Bob Edited Elsewhere')); }) as never);
      try {
        const { inbox, wrapped } = rig();
        await wrapped.addLink('people/alice-example', 'people/bob-example', 'knows', 'knows');
        await until(() => inbox.length >= 1);
        expect(Boolean(inbox[0]!.moved)).toBe(ctx.kind === 'postgres'); // PGLite has one writer process (its file lock), so it skips the fence
      } finally { link.mockRestore(); }
    }, 60_000);

    test('a putPage whose read-back revision is not the revision the write returned is uncomparable (moved) on a brain others can write', async () => {
      await ctx.reset();
      const real = primary().putPage;
      const put = spyOn(primary(), 'putPage').mockImplementation((async function (this: unknown, ...a: Parameters<typeof real>) { return { ...(await real.apply(this as never, a)), knowledge_revision: 'a-revision-from-somewhere-else' }; }) as never);
      try {
        const { inbox, wrapped } = rig();
        await wrapped.putPage('people/rev-example', page('Rev Example'));
        await until(() => inbox.length >= 1);
        expect(Boolean(inbox[0]!.moved)).toBe(ctx.kind === 'postgres');
      } finally { put.mockRestore(); }
    }, 60_000);

    test('a read whose deadline passes during its catalog statement stops before the page statement (cancellation is checked between every statement)', async () => {
      await ctx.reset();
      await fillSeedFixture(primary());
      const signal = { aborted: false };
      let pageStatements = 0;
      const real = primary().transaction.bind(primary()) as (fn: (tx: BrainEngine) => Promise<unknown>, opts?: unknown) => Promise<unknown>;
      const spy = spyOn(primary(), 'transaction').mockImplementation(((fn: (tx: BrainEngine) => Promise<unknown>, opts?: unknown) => real((tx) => fn(new Proxy(tx, {
        get: (target, prop) => {
          const value = Reflect.get(target, prop, target);
          if (prop !== 'executeRaw' || typeof value !== 'function') return typeof value === 'function' ? value.bind(target) : value;
          return async (sql: unknown, ...rest: unknown[]) => {
            if (typeof sql === 'string' && sql.includes('shadow write preimage')) pageStatements++;
            const out = await value.call(target, sql, ...rest);
            if (typeof sql === 'string' && sql.includes('pg_attribute')) signal.aborted = true; // the deadline passes while the catalog read runs
            return out;
          };
        },
      })), opts)) as never);
      try {
        await expect(readPreimage(primary(), 'putPage', [{ source: 'default', slug: 'people/alice-example' }], signal)).rejects.toThrow('preimage_aborted');
        expect(pageStatements).toBe(0);
      } finally { spy.mockRestore(); }
    }, 60_000);

    test('a page that is soft-deleted, or a source with a withdrawn or purged fact, is not copied: the sample is uncomparable and the write still goes through', async () => {
      await ctx.reset();
      await fillSeedFixture(primary());
      await primary().softDeletePage('companies/acme-example');
      const gone = rig();
      await gone.wrapped.removeLink('people/alice-example', 'companies/acme-example', 'member_of');
      await until(() => gone.inbox.length >= 1);
      expect(gone.inbox.map((e) => [e.outcome, e.reason])).toEqual([['uncomparable', 'soft_deleted_page']]);
      await primary().restorePage('companies/acme-example');
      await primary().executeRaw("INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash) VALUES ('default', 'world', '*', 'h1')");
      try {
        const overlay = rig();
        await overlay.wrapped.addLink('people/alice-example', 'companies/acme-example', 'again', 'invests_in');
        await until(() => overlay.inbox.length >= 1);
        expect(overlay.inbox.map((e) => [e.outcome, e.reason])).toEqual([['uncomparable', 'fact_overlay']]);
        expect(await primary().getLinks('people/alice-example')).toHaveLength(1); // the earlier removal and this addition both went through
      } finally { await primary().executeRaw("DELETE FROM fact_withdrawals WHERE fact_hash = 'h1'"); }
    }, 60_000);

    test('a withdrawn or purged fact covers a putPage target that is not there yet (its source and slug), so the new page is uncomparable on both engines', async () => {
      await ctx.reset();
      const target = { source: 'default', slug: 'people/new-example' };
      const insert = (table: string, subject: string): Promise<unknown> => primary().executeRaw(`INSERT INTO ${table} (source_id, visibility, subject, fact_hash) VALUES ('default', 'world', $1, 'h2')`, [subject]);
      const clear = async (): Promise<void> => { await primary().executeRaw("DELETE FROM fact_withdrawals WHERE fact_hash = 'h2'"); await primary().executeRaw("DELETE FROM fact_purges WHERE fact_hash = 'h2'"); };
      try {
        await expect(readPreimage(primary(), 'putPage', [target])).resolves.toMatchObject({ pages: [] }); // control: no overlay, no page
        for (const [table, subject] of [['fact_withdrawals', '*'], ['fact_withdrawals', target.slug], ['fact_purges', '*'], ['fact_purges', target.slug]] as const) {
          await insert(table, subject);
          await expect(readPreimage(primary(), 'putPage', [target])).rejects.toThrow('fact_overlay');
          await clear();
        }
        await insert('fact_withdrawals', 'people/someone-else-example'); // another page's withdrawal does not cover it
        await expect(readPreimage(primary(), 'putPage', [target])).resolves.toMatchObject({ pages: [] });
        const { inbox, wrapped } = rig();
        await clear(); await insert('fact_withdrawals', '*');
        await wrapped.putPage(target.slug, page('New Example'));
        await until(() => inbox.length >= 1);
        expect(inbox.map((e) => [e.outcome, e.reason])).toEqual([['uncomparable', 'fact_overlay']]);
        expect(await primary().getPage(target.slug)).not.toBeNull(); // the write itself went through
      } finally { await clear(); }
    }, 60_000);

    if (ctx.kind === 'pglite') test('on a single-connection engine a read that ran out of time ends at its next statement, so the write behind it is not held for the read', async () => {
      await ctx.reset();
      let release = (): void => {};
      const holder = primary().transaction(async () => { await new Promise<void>((r) => { release = r; }); });
      const watch = watchPreimage(primary());
      try {
        const { inbox, wrapped } = rig({ preimageTimeoutMs: 50 });
        const write = wrapped.putPage('people/held-example', page('Held Example'));
        await new Promise((r) => setTimeout(r, 200)); // the read is queued behind the holder and its deadline has passed
        release();
        await holder; await write;
        await until(() => inbox.length >= 1); // booked once the write's own outcome is in
        expect(watch.count()).toBe(0); // the abandoned read never ran a statement
        expect(inbox.map((e) => [e.outcome, e.reason])).toEqual([['uncomparable', 'preimage_timeout']]);
        expect(await primary().getPage('people/held-example')).not.toBeNull();
      } finally { release(); watch.restore(); }
    }, 60_000);
  });

  describe('the pilot never changes what a primary write does', () => {
    // What each engine generates for itself on every run (ids, clocks, a random revision) is left out of both sides.
    const GENERATED = new Set(['id', 'knowledge_revision', 'created_at', 'updated_at', 'ingested_at', 'salience_touched_at', 'text_projection_revision']);
    const plain = (v: unknown): string => JSON.stringify(v, (k, x) => (GENERATED.has(k) ? undefined : x));
    const STEPS: Array<[string, (e: BrainEngine) => Promise<unknown>]> = [
      ['new page', (e) => e.putPage('people/dora-example', page('Dora Example'))],
      ['update', (e) => e.putPage('people/dora-example', page('Dora Example Again'))],
      ['link', (e) => e.addLink('people/dora-example', 'companies/acme-example', 'works at', 'member_of')],
      ['batch', (e) => e.addLinksBatch([{ from_slug: 'people/alice-example', to_slug: 'people/dora-example', link_type: 'knows', context: 'met' }])],
      ['unlink', (e) => e.removeLink('people/alice-example', 'companies/acme-example', 'member_of')],
      ['link to nothing', (e) => e.addLink('people/dora-example', 'people/ghost-example')],
      ['in a transaction', (e) => e.transaction((tx) => tx.putPage('people/gina-example', page('Gina Example')))],
      ['delete', (e) => e.deletePage('people/alice-example')],
      ['delete nothing', (e) => e.deletePage('people/never-example')],
    ];
    async function run(engineOf: () => { wrapped: BrainEngine; settled: () => Promise<void> }) {
      await ctx.reset();
      await fillSeedFixture(primary());
      const { wrapped, settled } = engineOf();
      const outcomes: string[] = [];
      for (const [name, step] of STEPS) {
        try { outcomes.push(`${name}: ${plain(await step(wrapped))}`); } catch (error) { outcomes.push(`${name}: threw ${(error as Error).message}`); }
      }
      await settled();
      const rows = {
        pages: await primary().executeRaw('SELECT source_id, slug, type, title, compiled_truth, content_hash, frontmatter::text AS frontmatter, deleted_at IS NOT NULL AS deleted FROM pages ORDER BY source_id, slug'),
        links: await primary().executeRaw('SELECT f.slug AS from_slug, t.slug AS to_slug, l.link_type, l.context, l.link_source FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id ORDER BY 1, 2, 3'),
      };
      return { outcomes, stored: plain(rows) };
    }

    test('every result and every stored row is identical with the pilot on and with it off', async () => {
      const off = await run(() => ({ wrapped: primary(), settled: async () => {} }));
      let inbox: WriteEvent[] = [];
      const on = await run(() => { const r = rig(); inbox = r.inbox; return { wrapped: r.wrapped, settled: () => until(() => inbox.length >= STEPS.length) }; });
      expect(inbox).toHaveLength(STEPS.length); // the pilot really ran: one sample per write, whether or not it could be compared
      expect(inbox.some((e) => e.pre)).toBe(true);
      expect(on.outcomes).toEqual(off.outcomes);
      expect(on.stored).toBe(off.stored);
      expect(off.outcomes.some((o) => o.includes('threw'))).toBe(true); // failures match too
    }, 120_000);

    test('the write sample rate, not the read rate, decides which writes are copied', async () => {
      await ctx.reset();
      const seeded = (): string => { const dir = ctx.tempDir(); writeFileSync(join(dir, 'seed.json'), JSON.stringify({ version: 1, seed_id: 's', digests: true })); return dir; };
      const attach = (write_sample_rate: number | undefined) => attachShadowParts(primary(), seeded(), { version: 1, enabled: true, started_at: 'x', sample_rate: 1, write_sample_rate, queue_bound: 64, plan_hash: 'h', brain: 'b', primary_engine: ctx.kind } as never, { gbrainArgv: ['unused'], random: () => 0.5, recordsWriteComparisons: true });
      const watch = watchPreimage(primary());
      // random() is 0.5: a read share of 1 would take every write, the default write share of 0.05 takes none.
      const byDefault = attach(undefined);
      await byDefault.engine.putPage('people/rate-example', page('Rate Example'));
      byDefault.supervisor.stop(); byDefault.reconciler?.stop();
      expect(watch.count()).toBe(0);
      const raised = attach(0.9);
      await raised.engine.putPage('people/rate-example', page('Rate Example Again'));
      raised.supervisor.stop(); raised.reconciler?.stop();
      expect(watch.count()).toBe(1); // both engines sample at the raised rate
      watch.restore();
    }, 60_000);

    test('with no shadow attached, or one that was never seeded, no preimage read happens at all', async () => {
      await ctx.reset();
      const watch = watchPreimage(primary());
      await primary().putPage('people/bare-example', page('Bare Example'));
      await primary().deletePage('people/bare-example');
      const state = { version: 1, enabled: true, started_at: 'x', sample_rate: 1, write_sample_rate: 1, queue_bound: 64, plan_hash: 'h', brain: 'b', primary_engine: ctx.kind };
      const attached = attachShadowParts(primary(), ctx.tempDir(), state as never, { gbrainArgv: ['unused'], recordsWriteComparisons: true }); // no seed.json: nothing to compare against
      await attached.engine.putPage('people/unseeded-example', page('Unseeded Example'));
      await attached.engine.deletePage('people/unseeded-example');
      attached.supervisor.stop();
      expect(watch.count()).toBe(0);
      // The same engine and the same writes do read once a seeded shadow samples them: the detector can find a positive.
      const seeded = ctx.tempDir();
      writeFileSync(join(seeded, 'seed.json'), JSON.stringify({ version: 1, seed_id: 's', digests: true }));
      const on = attachShadowParts(primary(), seeded, state as never, { gbrainArgv: ['unused'], recordsWriteComparisons: true });
      await on.engine.putPage('people/seeded-example', page('Seeded Example'));
      on.supervisor.stop(); on.reconciler?.stop();
      expect(watch.count()).toBe(1); // on either engine
      watch.restore();
    }, 60_000);

    test('a caller that does not say the child records comparisons gets no sampling and no pre-read, and the primary write is unchanged', async () => {
      await ctx.reset();
      await fillSeedFixture(primary());
      const watch = watchPreimage(primary());
      const state = { version: 1, enabled: true, started_at: 'x', sample_rate: 1, write_sample_rate: 1, queue_bound: 64, plan_hash: 'h', brain: 'b', primary_engine: ctx.kind };
      const seeded = (): string => { const dir = ctx.tempDir(); writeFileSync(join(dir, 'seed.json'), JSON.stringify({ version: 1, seed_id: 's', digests: true })); return dir; };
      const quiet = attachShadowParts(primary(), seeded(), state as never, { gbrainArgv: ['unused'] }); // seeded, rate 1, no recorder flag: nothing is sampled
      try {
        await quiet.engine.putPage('people/quiet-example', page('Quiet Example'));
        await quiet.engine.addLink('people/alice-example', 'people/quiet-example', 'knows', 'knows');
        await quiet.engine.removeLink('people/alice-example', 'people/quiet-example', 'knows');
        await quiet.engine.deletePage('people/quiet-example');
      } finally { quiet.supervisor.stop(); quiet.reconciler?.stop(); }
      expect(watch.count()).toBe(0);
      expect(await primary().getPage('people/quiet-example')).toBeNull(); // the writes themselves all went through
      const loud = attachShadowParts(primary(), seeded(), state as never, { gbrainArgv: ['unused'], recordsWriteComparisons: true }); // the same writes with a recorder wired do read
      try { await loud.engine.addLink('people/alice-example', 'companies/acme-example', 'again', 'invests_in'); } finally { loud.supervisor.stop(); loud.reconciler?.stop(); }
      expect(watch.count()).toBe(1); // on either engine
      watch.restore();
    }, 60_000);

    test('a recorder wired on either engine samples the write (on PGLite with the test-only switch on): it reads before the write, the write is unchanged, and status and the swap report name the PGLite loss', async () => {
      await ctx.reset();
      await fillSeedFixture(primary());
      const watch = watchPreimage(primary());
      const home = ctx.tempDir(); writeFileSync(join(home, 'seed.json'), JSON.stringify({ version: 1, seed_id: 's', digests: true }));
      const state = { version: 1, enabled: true, started_at: 'x', sample_rate: 1, write_sample_rate: 1, queue_bound: 64, plan_hash: 'h', brain: 'b', primary_engine: ctx.kind };
      const attached = attachShadowParts(primary(), home, state as never, { gbrainArgv: ['unused'], recordsWriteComparisons: true });
      try {
        await attached.engine.addLink('people/alice-example', 'companies/acme-example', 'again', 'invests_in');
        await attached.engine.addTag('people/alice-example', 'team');
      } finally { attached.supervisor.stop(); attached.reconciler?.stop(); watch.restore(); }
      expect(await primary().getLinks('people/alice-example')).toHaveLength(2); // the writes went through
      expect(watch.count()).toBeGreaterThanOrEqual(1);
      const status = buildFollowStatus(home, state as never, NOW);
      const rendered = renderFollowStatus(status).join('\n');
      expect(rendered).toContain(`${WRITE_COVERAGE_LIMIT}; ${WRITE_PGLITE_LIMIT}; ${WRITE_CLIENT_LIMIT}`); // the named loss rides on every status, on either engine
      expect(row5({ write_comparisons: status.write_comparisons as ShadowStatus['write_comparisons'] }).detail).toContain(WRITE_PGLITE_LIMIT);
    }, 60_000);

    test('the engine factory\'s entry point (attachShadow) says the child records comparisons, so a seeded shadow samples writes and reads before them', async () => {
      await ctx.reset();
      await fillSeedFixture(primary());
      const watch = watchPreimage(primary());
      const state = { version: 1, enabled: true, started_at: 'x', sample_rate: 1, write_sample_rate: 1, queue_bound: 64, plan_hash: 'h', brain: 'b', primary_engine: ctx.kind };
      const home = ctx.tempDir(); writeFileSync(join(home, 'seed.json'), JSON.stringify({ version: 1, seed_id: 's', digests: true }));
      try {
        await withEnv({ GBRAIN_HOME: ctx.tempDir() }, async () => { // its child stops when the primary disconnects at the end of the file
          await attachShadow(primary(), home, state as never).addLink('people/alice-example', 'companies/acme-example', 'once more', 'invests_in');
        });
        expect(watch.count()).toBeGreaterThanOrEqual(1); // the data fence may read once more on Postgres, off the request path
      } finally { watch.restore(); }
    }, 60_000);
  });

  // Write sampling is off inside transactions (ruling EMBER-lane12:0055 C): a pilot write in one is booked uncomparable (in_transaction) at its call, with no
  // preimage read, no hold and no read-back, and runs as with sampling off. These scenarios used to pin the after-commit comparison; each now pins that booking and
  // that every row the transaction writes commits (or rolls back) as it would with sampling off.
  describe('a putPage inside a transaction (put_page, sync import) is not compared: it is booked in_transaction and runs as with sampling off', () => {
    const putEvents = (inbox: WriteEvent[]) => inbox.filter((e) => e.op === 'putPage');
    const verdicts = (inbox: WriteEvent[]) => putEvents(inbox).map((e) => [e.outcome ?? 'sample', e.reason]);
    const sampleOf = async (inbox: WriteEvent[], n = 1) => { await until(() => putEvents(inbox).length >= n); return putEvents(inbox); };
    const fresh = async () => { await ctx.reset(); await fillSeedFixture(primary()); return rig(); };
    const IN_TX = ['uncomparable', 'in_transaction'];

    test('a putPage after an earlier write in the transaction to a page, link, chunk, tag or raw row is uncomparable (in_transaction) and commits', async () => {
      await ctx.reset(); await fillSeedFixture(primary());
      const priors: Array<(tx: BrainEngine) => Promise<unknown>> = [
        (tx) => tx.addTag('people/alice-example', 'team'),
        (tx) => tx.addLink('people/alice-example', 'companies/acme-example', 'x', 'invests_in'),
        (tx) => tx.deleteChunks('companies/acme-example'),
        (tx) => tx.executeRaw("UPDATE pages SET title = title WHERE slug = 'companies/acme-example'"),
        (tx) => tx.softDeletePage('people/never-example'),
      ];
      for (const prior of priors) {
        const { inbox, wrapped } = rig();
        await wrapped.transaction(async (tx) => { await prior(tx); await tx.putPage('people/new-example', page('New Example')); });
        await sampleOf(inbox);
        expect(verdicts(inbox)).toEqual([['uncomparable', 'in_transaction']]);
        expect(putEvents(inbox)[0]!.pre).toBeUndefined();
        expect((await primary().getPage('people/new-example'))?.title).toBe('New Example');
        await primary().deletePage('people/new-example');
      }
    }, 60_000);

    test('two writes to one page, sampled or not, and a link write touching the page, are uncomparable (in_transaction), one booking per sampled write', async () => {
      await ctx.reset(); await fillSeedFixture(primary());
      let { inbox, wrapped } = rig();
      await wrapped.transaction(async (tx) => { await tx.putPage('people/dora-example', page('Dora One')); await tx.putPage('people/dora-example', page('Dora Two')); });
      await sampleOf(inbox, 2);
      expect(verdicts(inbox)).toEqual([['uncomparable', 'in_transaction'], ['uncomparable', 'in_transaction']]);
      expect((await primary().getPage('people/dora-example'))?.title).toBe('Dora Two');
      let n = 0; // the second write to the page is not sampled; the first still cannot be compared
      ({ inbox, wrapped } = rig({ random: () => (n++ === 0 ? 0 : 1) }));
      await wrapped.transaction(async (tx) => { await tx.putPage('people/dora-example', page('Dora Three')); await tx.putPage('people/dora-example', page('Dora Four')); });
      await sampleOf(inbox);
      expect(verdicts(inbox)).toEqual([['uncomparable', 'in_transaction']]);
      expect((await primary().getPage('people/dora-example'))?.title).toBe('Dora Four');
      ({ inbox, wrapped } = rig());
      await wrapped.transaction(async (tx) => { await tx.putPage('people/ella-example', page('Ella Example')); await tx.addLink('people/ella-example', 'companies/acme-example', 'x', 'invests_in'); });
      await sampleOf(inbox);
      expect(verdicts(inbox)).toEqual([['uncomparable', 'in_transaction']]);
      expect(inbox.map((e) => [e.op, e.reason])).toEqual([['putPage', 'in_transaction'], ['addLink', 'in_transaction']]);
    }, 60_000);

    test('a rolled-back transaction leaves no change; its sampled write was already booked in_transaction at its call (nothing is replayed either way)', async () => {
      const { inbox, wrapped } = await fresh();
      await expect(wrapped.transaction(async (tx) => { await tx.putPage('people/eve-example', page('Eve Example')); throw new Error('roll back'); })).rejects.toThrow('roll back');
      expect(verdicts(inbox)).toEqual([['uncomparable', 'in_transaction']]);
      expect(await primary().getPage('people/eve-example')).toBeNull();
      await wrapped.transaction(async (tx) => { await tx.putPage('people/eve-example', page('Eve Example')); });
      expect(verdicts(await sampleOf(inbox, 2))).toEqual([['uncomparable', 'in_transaction'], ['uncomparable', 'in_transaction']]);
      expect(putEvents(inbox).every((e) => e.pre === undefined)).toBe(true);
      expect((await primary().getPage('people/eve-example'))?.title).toBe('Eve Example');
    }, 60_000);

    test('the booking is sent at the call, before the commit, with no rows read: the shadow reads nothing inside a transaction', async () => {
      const { inbox, wrapped } = await fresh();
      let reads = 0;
      const original = primary().executeRaw as (...a: unknown[]) => Promise<unknown>; // the transaction's engine inherits this member (as in the preimage-failure scenario below)
      const spy = spyOn(primary(), 'executeRaw').mockImplementation(function (this: unknown, sql: unknown, ...rest: unknown[]) {
        if (typeof sql === 'string' && sql.includes('shadow write preimage')) reads++;
        return (original as Function).call(this, sql, ...rest);
      } as never);
      try {
        await wrapped.transaction(async (tx) => {
          await tx.putPage('companies/acme-example', page('Acme Renamed'));
          expect(verdicts(inbox)).toEqual([['uncomparable', 'in_transaction']]);
        });
      } finally { spy.mockRestore(); }
      expect(reads).toBe(0);
      expect(putEvents(inbox)[0]!.pre).toBeUndefined();
      expect((await primary().getPage('companies/acme-example'))?.title).toBe('Acme Renamed');
    }, 60_000);

    test('a writer after the commit cannot reach the sample: there is no read-back, and it is uncomparable (in_transaction), never comparable', async () => {
      await ctx.reset(); await fillSeedFixture(primary());
      let gen = 0; // PGLite has no data fence (one process writes): the serving process\'s write count says it; Postgres is caught by the fence alone
      const { inbox, wrapped } = rig(ctx.kind === 'pglite' ? { generation: () => gen } : {});
      let once = true;
      // Fires at the read-back, not at the sampler's pin read, which runs on the transaction's own engine while the transaction still holds the page row: a writer started there would wait for that lock.
      const hook = onReadBack(primary(), async () => { if (once) { once = false; gen += 2; await primary().putPage('companies/acme-example', page('Acme Edited Elsewhere')); } });
      try {
        await wrapped.transaction(async (tx) => { await tx.putPage('companies/acme-example', page('Acme Renamed')); });
        const events = await sampleOf(inbox);
        expect(once).toBe(true); // no read-back ran
        expect(await tallyOf(events)).toMatchObject({ comparable: 0, unexplained_difference: 0, uncomparable: 1, uncomparable_by_reason: { in_transaction: 1 } });
      } finally { hook.restore(); }
    }, 60_000);

    test('an option the Rust store does not take is uncomparable (unknown_option) outside a transaction; inside one every putPage is in_transaction; the list is the store\'s own', async () => {
      await ctx.reset(); await fillSeedFixture(primary());
      const unknown = [{ reuseSegments: {} }, { prepare: () => undefined }, { sourceId: 'default', somethingNew: 1 }];
      for (const opts of unknown) {
        for (const inTransaction of [false, true]) {
          const { inbox, wrapped } = rig();
          if (inTransaction) await wrapped.transaction(async (tx) => { await tx.putPage('people/opt-example', page('Opt Example'), opts as never); });
          else await wrapped.putPage('people/opt-example', page('Opt Example'), opts as never);
          await sampleOf(inbox);
          // A function value is never read by the shadow side: the write is booked before its options are looked at.
          expect(verdicts(inbox)).toEqual([['uncomparable', inTransaction ? 'in_transaction' : 'prepare' in opts ? 'unreadable_args' : 'unknown_option']]);
        }
      }
      const { inbox, wrapped } = rig();
      await wrapped.transaction(async (tx) => { await tx.putPage('people/opt-example', page('Opt Example'), { sourceId: 'default', inline: true }); });
      await sampleOf(inbox);
      expect(verdicts(inbox)).toEqual([['uncomparable', 'in_transaction']]); // options it takes, but in a transaction: not compared
      const source = readFileSync(join(import.meta.dir, '..', '..', 'src', 'core', 'rust-engine', 'store-members', 'pages.ts'), 'utf8');
      const taken = /takeOptions\('putPage', opts, \[([^\]]*)\], \[([^\]]*)\]\)/.exec(source)!.slice(1).flatMap((list) => [...list.matchAll(/'([A-Za-z]+)'/g)].map((m) => m[1]));
      expect([...PUT_PAGE_OPTIONS].sort()).toEqual(taken.sort());
    }, 60_000);

    test('a preimage read that would fail on the database is never sent inside a transaction: the write and a later one commit, and the sample is in_transaction', async () => {
      const { inbox, wrapped } = await fresh();
      const original = primary().executeRaw as (...a: unknown[]) => Promise<unknown>; // the transaction's engine inherits this member, so it is called with the caller's own `this`
      const spy = spyOn(primary(), 'executeRaw').mockImplementation(function (this: unknown, sql: unknown, ...rest: unknown[]) {
        return (original as Function).call(this, typeof sql === 'string' && sql.includes('shadow write preimage') ? 'SELECT 1 FROM shadow_no_such_table' : sql, ...rest); // a failure on the database, with the transaction open
      } as never);
      try {
        await wrapped.transaction(async (tx) => { await tx.putPage('people/gus-example', page('Gus Example')); await tx.addTag('people/gus-example', 'kept'); });
      } finally { spy.mockRestore(); }
      expect((await primary().getPage('people/gus-example'))?.title).toBe('Gus Example');
      expect(await primary().getTags('people/gus-example')).toEqual(['kept']);
      await sampleOf(inbox);
      expect(verdicts(inbox)).toEqual([['uncomparable', 'in_transaction']]);
    }, 60_000);

    test('a member that returns a plain value is not held while the preimage is read (it returns its function, never a promise)', async () => {
      const { inbox, wrapped } = await fresh();
      let seen: unknown = 'unset';
      await wrapped.transaction(async (tx) => {
        const put = tx.putPage('people/hugh-example', page('Hugh Example')); // the preimage read is open from here
        seen = tx.registerBeforeDisconnect(async () => undefined);
        await put;
      });
      expect(typeof seen).toBe('function'); // the unregister function itself
      (seen as () => void)();
      expect((await sampleOf(inbox)).length).toBe(1);
    }, 60_000);

    test('concurrent inline page writes and a pipelined version row in one transaction all run at their call and survive the commit; each sampled write is in_transaction', async () => {
      await ctx.reset(); await fillSeedFixture(primary());
      await primary().putPage('people/kim-example', page('Kim Example'));
      const { inbox, wrapped } = rig();
      const snapshot = await primary().readPageSnapshot('people/kim-example');
      await wrapped.transaction(async (tx) => {
        await Promise.all([ // sent together, as a pipelined import sends its writes
          tx.putPage('people/lee-example', page('Lee Example'), { sourceId: 'default', inline: true }),
          tx.putPage('people/max-example', page('Max Example'), { sourceId: 'default', inline: true }),
          tx.createVersion('people/kim-example', { sourceId: 'default', preimage: snapshot } as never),
          tx.putPage('people/kim-example', page('Kim Renamed'), { sourceId: 'default', inline: true }),
        ]);
      });
      for (const slug of ['people/lee-example', 'people/max-example']) expect(await primary().getPage(slug)).not.toBeNull();
      expect((await primary().getPage('people/kim-example'))?.title).toBe('Kim Renamed');
      expect(await primary().getVersions('people/kim-example')).toHaveLength(1); // the version row is not rolled back with a savepoint
      await sampleOf(inbox, 3);
      expect(verdicts(inbox)).toEqual([['uncomparable', 'in_transaction'], ['uncomparable', 'in_transaction'], ['uncomparable', 'in_transaction']]);
    }, 60_000);

    test('two page writes started together in one transaction both commit, and nothing either sends is lost; each is in_transaction', async () => {
      const { inbox, wrapped } = await fresh();
      await wrapped.transaction(async (tx) => {
        const first = tx.putPage('people/ned-example', page('Ned Example'), { sourceId: 'default', inline: true });
        const second = tx.putPage('people/oli-example', page('Oli Example'), { sourceId: 'default', inline: true });
        await Promise.all([first, second]);
      });
      expect(await primary().getPage('people/ned-example')).not.toBeNull();
      expect(await primary().getPage('people/oli-example')).not.toBeNull();
      await sampleOf(inbox, 2);
      expect(verdicts(inbox)).toEqual([['uncomparable', 'in_transaction'], ['uncomparable', 'in_transaction']]);
    }, 60_000);

    test('a rolled-back nested transaction undoes its stamp and link and leaves the outer page write; every sampled write is in_transaction and nothing is replayed', async () => {
      const { inbox, wrapped } = await fresh();
      await wrapped.transaction(async (tx) => {
        await tx.putPage('people/pia-example', page('Pia Example'));
        await tx.transaction(async (nested) => { await nested.updatePageContextualRetrievalState('people/pia-example', 'default', 'title', null); await nested.addLink('people/pia-example', 'companies/acme-example', 'x', 'invests_in'); throw new Error('roll back'); }).catch(() => undefined);
      });
      const [event] = await sampleOf(inbox);
      expect([event!.outcome, event!.reason, event!.then]).toEqual(['uncomparable', 'in_transaction', undefined]);
      // The stamp is a family the pilot does not compare: it is booked capability_missing before the in_transaction check, in or out of a transaction.
      expect(inbox.map((e) => [e.op, e.outcome, e.reason])).toEqual([['putPage', 'uncomparable', 'in_transaction'], ['updatePageContextualRetrievalState', 'capability_missing', undefined], ['addLink', 'uncomparable', 'in_transaction']]);
      expect((await primary().getPage('people/pia-example'))?.title).toBe('Pia Example');
      expect(await primary().getLinks('people/pia-example')).toEqual([]);
    }, 60_000);

    test('a page write followed by a table lock, alone or with a write behind it in the same batch, is in_transaction and commits', async () => {
      await ctx.reset(); await fillSeedFixture(primary());
      const after = async (statement: (tx: BrainEngine) => Promise<unknown>) => {
        const { inbox, wrapped } = rig();
        await wrapped.transaction(async (tx) => { await tx.putPage('people/rex-example', page('Rex Example')); await statement(tx); });
        await sampleOf(inbox);
        return verdicts(inbox)[0];
      };
      expect(await after((tx) => tx.executeRaw('LOCK TABLE content_chunks IN SHARE UPDATE EXCLUSIVE MODE NOWAIT'))).toEqual(IN_TX);
      if (ctx.kind !== 'postgres') return; // PGLite refuses a batch of several statements
      expect(await after((tx) => tx.executeRaw("LOCK TABLE pages IN ROW EXCLUSIVE MODE; UPDATE pages SET contextual_retrieval_mode='title' WHERE slug='people/rex-example'"))).toEqual(IN_TX);
      expect(await after((tx) => tx.executeRaw("LOCK TABLE sources IN ROW EXCLUSIVE MODE; UPDATE facts SET fact = fact WHERE id = -1"))).toEqual(IN_TX);
      expect(await after((tx) => tx.executeRaw("LOCK TABLE sources IN ROW EXCLUSIVE MODE; UPDATE sources SET name = name WHERE id = 'default'"))).toEqual(IN_TX);
    }, 60_000);

    test('a page write beside a raw write, bookkeeping or not, before or after it, is in_transaction (the bookkeeping judgment is not used inside a transaction) and commits', async () => {
      await ctx.reset(); await fillSeedFixture(primary());
      const after = async (statement: (tx: BrainEngine) => Promise<unknown>) => {
        const { inbox, wrapped } = rig();
        await wrapped.transaction(async (tx) => { await tx.putPage('people/quin-example', page('Quin Example')); await statement(tx); });
        await sampleOf(inbox);
        return verdicts(inbox)[0];
      };
      const bookkeeping = "UPDATE sources SET name = name WHERE id = 'default'";
      expect(await after((tx) => tx.executeRaw(bookkeeping))).toEqual(IN_TX);
      expect(await after((tx) => tx.executeRaw("UPDATE facts SET fact = fact WHERE id = -1"))).toEqual(IN_TX);
      expect(await after((tx) => tx.executeRaw(`WITH done AS (${bookkeeping} RETURNING 1) UPDATE facts SET fact = fact WHERE id = -1`))).toEqual(IN_TX);
      // The page statement a sync makes after the write: its exact text only.
      const unbound = "UPDATE pages SET database_only_reason=NULL WHERE source_id=$1 AND slug=$2 AND database_only_reason='unbound_source'";
      expect(await after((tx) => tx.executeRaw(unbound, ['default', 'people/quin-example']))).toEqual(IN_TX);
      expect(await after((tx) => tx.executeRaw(unbound.replace('unbound_source', 'origin_twin'), ['default', 'people/quin-example']))).toEqual(IN_TX);
      expect(await after((tx) => tx.executeRaw(unbound.replace('NULL', "'x'"), ['default', 'people/quin-example']))).toEqual(IN_TX);
      // The same page statement before the page write, and a bookkeeping write before it.
      let { inbox, wrapped } = rig();
      await wrapped.transaction(async (tx) => { await tx.executeRaw(unbound, ['default', 'people/quin-example']); await tx.putPage('people/quin-example', page('Quin Again')); });
      await sampleOf(inbox);
      expect(verdicts(inbox)).toEqual([IN_TX]);
      ({ inbox, wrapped } = rig());
      await wrapped.transaction(async (tx) => { await tx.executeRaw(bookkeeping); await tx.putPage('people/quin-example', page('Quin Third')); });
      await sampleOf(inbox);
      expect(verdicts(inbox)).toEqual([IN_TX]);
      expect((await primary().getPage('people/quin-example'))?.title).toBe('Quin Third');
    }, 60_000);

    test('the swap report names what criterion 5 leaves uncompared, and the warm single-write path is no longer one of them', () => {
      const detail = row5({}).detail ?? '';
      expect(detail).toContain(WRITE_COVERAGE_NAMED);
      expect(WRITE_COVERAGE_NAMED).toContain('chunks, tags, aliases, timeline entries, takes, facts, fact withdrawals, open loops, sources, owner-only marks and the decide store');
      expect(detail).not.toContain('warm single-write path');
    });

    // The warm single-write lane: a reserved connection's own transaction (Postgres only; PGLite's reserved connection has none).
    const lane = async <T>(wrapped: BrainEngine, run: (tx: BrainEngine) => Promise<T>, opts?: Record<string, unknown>): Promise<T> =>
      (wrapped as any).withReservedConnection((conn: any) => conn.transaction(run, opts));

    test('a page write in the warm lane transaction is booked in_transaction at its call (so is a rolled-back one), and the warm transaction itself is unchanged', async () => {
      if (ctx.kind !== 'postgres') return;
      const { inbox, wrapped } = await fresh();
      await lane(wrapped, async (tx) => { await tx.putPage('people/una-example', page('Una Example'), { sourceId: 'default', inline: true }); expect(verdicts(inbox)).toEqual([IN_TX]); });
      expect((await primary().getPage('people/una-example'))?.title).toBe('Una Example');
      expect(putEvents(inbox)[0]!.pre).toBeUndefined(); // no rows are read inside a transaction
      await expect(lane(wrapped, async (tx) => { await tx.putPage('people/vic-example', page('Vic Example')); throw new Error('roll back'); })).rejects.toThrow('roll back');
      expect(verdicts(inbox)).toEqual([IN_TX, IN_TX]); // booked at its call, before the rollback; never compared
      expect(await primary().getPage('people/vic-example')).toBeNull();
    }, 60_000);

    test('parallel inline writes and a version row in the warm lane all run at their call and survive the commit; each sampled write is in_transaction', async () => {
      if (ctx.kind !== 'postgres') return;
      await ctx.reset(); await fillSeedFixture(primary());
      await primary().putPage('people/wes-example', page('Wes Example'));
      const { inbox, wrapped } = rig();
      const snapshot = await primary().readPageSnapshot('people/wes-example');
      await lane(wrapped, async (tx) => {
        await Promise.all([
          tx.putPage('people/xia-example', page('Xia Example'), { sourceId: 'default', inline: true }),
          tx.putPage('people/yan-example', page('Yan Example'), { sourceId: 'default', inline: true }),
          tx.createVersion('people/wes-example', { sourceId: 'default', preimage: snapshot } as never),
          tx.putPage('people/wes-example', page('Wes Renamed'), { sourceId: 'default', inline: true }),
        ]);
      });
      for (const slug of ['people/xia-example', 'people/yan-example']) expect(await primary().getPage(slug)).not.toBeNull();
      expect((await primary().getPage('people/wes-example'))?.title).toBe('Wes Renamed');
      expect(await primary().getVersions('people/wes-example')).toHaveLength(1);
      await sampleOf(inbox, 3);
      expect(verdicts(inbox)).toEqual([IN_TX, IN_TX, IN_TX]);
    }, 60_000);

    test('the warm lane keeps its first statement first: with pipelineFirst the declaration is sent before BEGIN is answered, and no preimage statement is sent at all', async () => {
      if (ctx.kind !== 'postgres') return;
      const { inbox, wrapped } = await fresh();
      const declaration = "SELECT set_config('gbrain.persistence_protocol','2',true)";
      const seen: string[] = [];
      const original = primary().executeRaw as (...a: unknown[]) => Promise<unknown>;
      const spy = spyOn(primary(), 'executeRaw').mockImplementation(function (this: unknown, sql: unknown, ...rest: unknown[]) { if (typeof sql === 'string') seen.push(sql); return original.call(this, sql, ...rest); } as never);
      try {
        await lane(wrapped, async (tx) => { await tx.executeRaw(declaration); await tx.putPage('people/zed-example', page('Zed Example'), { sourceId: 'default', inline: true }); },
          { pipelineFirst: (statement: string) => statement === declaration });
      } finally { spy.mockRestore(); }
      await sampleOf(inbox);
      const first = seen.findIndex((q) => q === declaration);
      const preimage = seen.map((q, i) => (q.includes('shadow write preimage') ? i : -1)).filter((i) => i >= 0);
      expect(first).toBe(0);
      expect(preimage).toEqual([]); // write sampling is off inside transactions (ruling 0055 C)
      expect(verdicts(inbox)).toEqual([IN_TX]);
      expect((await primary().getPage('people/zed-example'))?.title).toBe('Zed Example');
    }, 60_000);

    test('the journal members the sampler treats as bookkeeping send only the statements it judged: each typed member, on both dialects, sends exactly its mapped statements and nothing else', async () => {
      const record = async (dialect: 'postgres' | 'pglite', run: (exec: never) => Promise<unknown>) => {
        const sent: string[] = [];
        await run({ dialect, executeRaw: async (sql: string) => { sent.push(sql); return []; } } as never);
        return sent;
      };
      const [ensure, lockSql] = JOURNAL_MEMBER_STATEMENTS.get('lockPersistenceCounters')!;
      const [complete, probe] = JOURNAL_MEMBER_STATEMENTS.get('completeWriteRow')!;
      const completion = (probePurges: boolean) => ({ id: '00000000-0000-4000-8000-000000000000', state: 'committed', outcome: {}, errorCode: null, errorMessage: null, consumerVersion: 'test', consumerHostId: null, errorDetail: null, resultBytes: 0, counterKeys: ['brain'], intentBytes: 0, retainedBytes: 0, terminalReservation: 0, probePurges });
      for (const dialect of ['postgres', 'pglite'] as const) {
        expect(await record(dialect, (exec) => lockPersistenceCounters(exec, ['brain', 'x']))).toEqual([ensure!, lockSql!]);
        expect(await record(dialect, (exec) => completeWriteRow(exec, completion(false) as never))).toEqual([complete!]);
        expect(await record(dialect, (exec) => completeWriteRow(exec, completion(true) as never))).toEqual([probe!]);
      }
      const effects = JOURNAL_MEMBER_STATEMENTS.get('insertPublicationEffects')!;
      for (const dialect of ['postgres', 'pglite'] as const) {
        expect(await record(dialect, (exec) => insertPublicationEffects(exec, { requestId: '00000000-0000-4000-8000-000000000000', revision: null, sourceId: 'default', sourceIncarnation: '00000000-0000-4000-8000-000000000001', worktreeId: null, effects: [{ kind: 'links', data: {} }] } as never))).toEqual([effects[0]!]);
      }
      // The links effect's transaction: its completion writes persistence_effects only; the others lock rows or set transaction-local settings and write nothing.
      const [completeEffect] = JOURNAL_MEMBER_STATEMENTS.get('completeEffectRow')!;
      const [limits] = JOURNAL_MEMBER_STATEMENTS.get('setEffectTransactionLimits')!;
      const [protocol, durable, durableIdle] = JOURNAL_MEMBER_STATEMENTS.get('declarePersistence')!;
      const [guardBrain, guardWorktree] = JOURNAL_MEMBER_STATEMENTS.get('lockEffectGuard')!;
      const [claimRow] = JOURNAL_MEMBER_STATEMENTS.get('lockEffectClaimRow')!;
      for (const dialect of ['postgres', 'pglite'] as const) {
        expect(await record(dialect, (exec) => completeEffectRow(exec, { id: 1, token: '00000000-0000-4000-8000-000000000000', outcomeJson: '{}' } as never))).toEqual([completeEffect!]);
        expect(await record(dialect, (exec) => setEffectTransactionLimits(exec))).toEqual([limits!]);
        expect(await record(dialect, (exec) => declarePersistence(exec))).toEqual([protocol!]);
        expect(await record(dialect, (exec) => declarePersistence(exec, { lockTimeout: '2s', statementTimeout: '3s' }))).toEqual([durable!]);
        expect(await record(dialect, (exec) => declarePersistence(exec, { lockTimeout: '2s', statementTimeout: '3s', idleInTransaction: '4s' }))).toEqual([durableIdle!]);
        expect(await record(dialect, (exec) => lockEffectGuard(exec, null))).toEqual([guardBrain!]);
        expect(await record(dialect, (exec) => lockEffectGuard(exec, '00000000-0000-4000-8000-000000000000'))).toEqual([guardBrain!, guardWorktree!]);
        expect(await record(dialect, (exec) => lockEffectClaimRow(exec, 1))).toEqual([claimRow!]);
      }
      for (const name of ['setEffectTransactionLimits', 'declarePersistence', 'lockEffectGuard', 'lockEffectClaimRow']) expect(JOURNAL_MEMBER_STATEMENTS.get(name)!.flatMap((sql) => sqlWrites(sql))).toEqual([]); // they write nothing
      expect(sqlWrites(completeEffect!).map((w) => (w as { relation?: string }).relation)).toEqual(['persistence_effects']);
      expect([...JOURNAL_MEMBER_STATEMENTS.keys()].sort()).toEqual(['completeEffectRow', 'completeWriteRow', 'declarePersistence', 'insertPublicationEffects', 'lockEffectClaimRow', 'lockEffectGuard', 'lockPersistenceCounters', 'setEffectTransactionLimits']); // upsertWriteGateReceipt is not bookkeeping: it stays an ordinary write; deleteOwnedLinks deletes links, a real write
    }, 30_000);

    test('insertPublicationEffects is bookkeeping only while its statement writes persistence_effects and nothing else: a statement that writes another table is an ordinary write', () => {
      const [effects] = JOURNAL_MEMBER_STATEMENTS.get('insertPublicationEffects')!;
      expect(sqlWrites(effects!).map((w) => `${w.kind}:${(w as { relation?: string }).relation}`)).toEqual(['relation:persistence_effects']);
      expect(bookkeepingStatements([effects!])).toBe(true);
      expect(bookkeepingStatements([`WITH moved AS (INSERT INTO pages (slug) VALUES ('x') RETURNING 1) ${effects!}`])).toBe(false);
      expect(bookkeepingStatements([effects!, 'UPDATE pages SET title = title'])).toBe(false);
    });

    test('the closing seal the sampler treats as a seal is exactly the page update the sealImportedPage member sends: any other text is an ordinary write again', async () => {
      let sent = '';
      await sealImportedPage({ run: async (fragment: never) => { sent = renderFragment(fragment).text; return { rows: [] }; } } as never, 'notes/a',
        { sourceId: 'default', revision: '00000000-0000-4000-8000-000000000000', timelineText: '', chunkerVersion: 1 });
      const norm = (text: string) => text.replace(/\s+/g, ' ').replace(/\$\d+/g, '$').trim();
      expect(norm(sent)).toBe(norm(`UPDATE pages SET chunker_version=$1,
        text_projection_revision=CASE WHEN knowledge_revision=$2::uuid THEN knowledge_revision ELSE text_projection_revision END,
        search_vector=CASE WHEN knowledge_revision=$2::uuid THEN ${pageSearchVectorSql('title', 'v.seal_input')} ELSE search_vector END
        FROM (SELECT $3::text AS seal_input) v
        WHERE pages.source_id=$4 AND pages.slug=$5 RETURNING pages.id`));
    });

    test('calls made right after a sampled write in a transaction keep their order (a tag added right after a new page lands on it), and the write is in_transaction', async () => {
      const { inbox, wrapped } = await fresh();
      await wrapped.transaction(async (tx) => { const put = tx.putPage('people/fay-example', page('Fay Example')); const tag = tx.addTag('people/fay-example', 'first'); await Promise.all([put, tag]); });
      expect(await primary().getTags('people/fay-example')).toEqual(['first']);
      expect(verdicts(await sampleOf(inbox))).toEqual([IN_TX]);
    }, 60_000);
  });

  (ctx.addon ? describe : describe.skip)('sync-import page writes and updates in a transaction reach the scratch Rust store as in_transaction bookings: none is replayed, none is a difference (ruling 0055 C)', () => {
    const putEvents = (inbox: WriteEvent[]) => inbox.filter((e) => e.op === 'putPage');
    const real = async (events: WriteEvent[]) => {
      const dir = ctx.tempDir(); const on = tallyOn(dir);
      await settle(createWriteComparer({ dir, tally: on.tally, alive: () => true, load: { ok: true, addon: addonOf() } as never, scratchRoot: ctx.tempDir() }), events);
      return on.counts();
    };

    test('a version row for the page before its write: the write is in_transaction, never a difference', async () => {
      await ctx.reset(); await fillSeedFixture(primary());
      const { inbox, wrapped } = rig();
      await wrapped.transaction(async (tx) => { await tx.createVersion('companies/acme-example'); await tx.putPage('companies/acme-example', page('Acme Renamed')); });
      await until(() => putEvents(inbox).length === 1);
      expect(await real(putEvents(inbox))).toMatchObject({ comparable: 0, unexplained_difference: 0, uncomparable: 1, uncomparable_by_reason: { in_transaction: 1 } });
    }, 120_000);

    test('several pages written in one transaction are booked one each, at their call, and each is in_transaction', async () => {
      await ctx.reset(); await fillSeedFixture(primary());
      await primary().putPage('people/ivy-example', page('Ivy Example')); await primary().putPage('people/jon-example', page('Jon Example'));
      const { inbox, wrapped } = rig();
      await wrapped.transaction(async (tx) => {
        await tx.createVersion('people/ivy-example'); await tx.putPage('people/ivy-example', page('Ivy Renamed'));
        await tx.createVersion('people/jon-example'); await tx.putPage('people/jon-example', page('Jon Renamed'));
        expect(putEvents(inbox)).toHaveLength(2); // booked at the call, before the commit
      });
      await until(() => putEvents(inbox).length === 2);
      expect(putEvents(inbox).map((e) => [e.reason, e.args])).toEqual([['in_transaction', undefined], ['in_transaction', undefined]]); // a booking carries no arguments
      expect([(await primary().getPage('people/ivy-example'))!.title, (await primary().getPage('people/jon-example'))!.title]).toEqual(['Ivy Renamed', 'Jon Renamed']);
      expect(await real(putEvents(inbox))).toMatchObject({ comparable: 0, unexplained_difference: 0, uncomparable: 2, uncomparable_by_reason: { in_transaction: 2 } });
    }, 120_000);

    test('a page write in the warm lane transaction (a create and an update of the same page, default contextual-retrieval mode) is in_transaction, never a difference', async () => {
      if (ctx.kind !== 'postgres') return;
      await ctx.reset(); await fillSeedFixture(primary());
      const { inbox, wrapped } = rig();
      const run = (title: string) => (wrapped as any).withReservedConnection((conn: any) => conn.transaction(async (tx: BrainEngine) => {
        await tx.putPage('people/abe-example', page(title), { sourceId: 'default', inline: true, contextualRetrieval: { mode: 'title', corpusGeneration: 'generation-example' } });
      }));
      await run('Abe Example'); await run('Abe Renamed');
      await until(() => putEvents(inbox).length === 2);
      expect(await real(putEvents(inbox))).toMatchObject({ comparable: 0, unexplained_difference: 0, uncomparable: 2, uncomparable_by_reason: { in_transaction: 2 } });
    }, 120_000);

    test('a page write beside a rolled-back nested stamp is in_transaction, never a difference', async () => {
      await ctx.reset(); await fillSeedFixture(primary());
      const { inbox, wrapped } = rig();
      await wrapped.transaction(async (tx) => {
        await tx.putPage('people/ron-example', page('Ron Example'));
        await tx.transaction(async (nested) => { await nested.updatePageContextualRetrievalState('people/ron-example', 'default', 'title', null); throw new Error('roll back'); }).catch(() => undefined);
      });
      await until(() => putEvents(inbox).length === 1);
      expect(await real(putEvents(inbox))).toMatchObject({ comparable: 0, unexplained_difference: 0, uncomparable: 1, uncomparable_by_reason: { in_transaction: 1 } });
    }, 120_000);

    test('a page write beside a typed counter lock and request completion, or after a typed link delete, is in_transaction, never a difference', async () => {
      await ctx.reset(); await fillSeedFixture(primary());
      const { inbox, wrapped } = rig();
      const completion = { id: '00000000-0000-4000-8000-000000000000', state: 'committed', outcome: {}, errorCode: null, errorMessage: null, consumerVersion: 'test', consumerHostId: null,
        errorDetail: null, resultBytes: 0, counterKeys: ['brain'], intentBytes: 0, retainedBytes: 0, terminalReservation: 0, probePurges: false } as const;
      await wrapped.transaction(async (tx) => {
        await tx.lockPersistenceCounters(['brain']);
        await tx.putPage('people/kim-example', page('Kim Example'));
        await tx.completeWriteRow(completion as never);
      });
      await until(() => putEvents(inbox).length === 1);
      expect(await real(putEvents(inbox))).toMatchObject({ comparable: 0, unexplained_difference: 0, uncomparable: 1, uncomparable_by_reason: { in_transaction: 1 } });
      const second = rig();
      await second.wrapped.transaction(async (tx) => {
        await tx.lockPersistenceCounters(['brain']);
        await tx.deleteOwnedLinks(1, 'markdown', [1]);
        await tx.putPage('people/lea-example', page('Lea Example'));
      });
      await until(() => putEvents(second.inbox).length === 1);
      expect(await real(putEvents(second.inbox))).toMatchObject({ comparable: 0, uncomparable: 1, uncomparable_by_reason: { in_transaction: 1 } });
    }, 120_000);

    test('a real put_page through the operation layer, with contextual retrieval off: its create and its edit (each in its own transaction) are both in_transaction, never a difference', async () => {
      await ctx.reset(); await fillSeedFixture(primary());
      await primary().setConfig('search.contextual_retrieval', 'none');
      const { inbox, wrapped } = rig();
      const ctxOf = { engine: wrapped, config: {}, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: true } as unknown as OperationContext;
      try {
        await operationsByName.put_page.handler(ctxOf, { slug: 'notes/op-example', content: '---\ntitle: Op Example\n---\nFirst body.\n' });
        const current = await primary().readPageSnapshot('notes/op-example');
        await operationsByName.put_page.handler(ctxOf, { slug: 'notes/op-example', content: '---\ntitle: Op Example\n---\nSecond body.\n', expected_revision: current?.revision } as never);
        await until(() => putEvents(inbox).length >= 2);
      } finally { await disposePersistenceConsumer(wrapped); } // the handler's consumer is keyed by this wrapper: left open, it takes later tests' write requests and effects
      const tally = await real(putEvents(inbox));
      expect(tally).toMatchObject({ comparable: 0, unexplained_difference: 0, uncomparable: 2, uncomparable_by_reason: { in_transaction: 2 } });
    }, 120_000);

    test('a real managed sync of a new file and then a changed one: every page write ends in the tally as in_transaction, never a difference', async () => {
      await ctx.reset();
      await primary().setConfig('search.contextual_retrieval', 'none');
      const home = ctx.tempDir(); const id = `sync-${Date.now()}`; const root = join(home, id); mkdirSync(root);
      const { inbox, wrapped } = rig();
      const opts = { noPull: true, noEmbed: true, noExtract: true, noSchemaPack: true, sourceId: id, repoPath: root };
      await withEnv({ GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home, GBRAIN_SOURCE: undefined }, async () => {
        try {
          await disposePersistenceConsumer(primary());
          await primary().executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
          const git = await makeGitFixture(root); mkdirSync(join(root, 'records'));
          const file = join(root, 'records/example.md');
          const write = (body: string) => writeFileSync(file, `---\ntitle: Example record\n---\n${body}\n`);
          write('A synthetic record about durable processing.'); git.commitAll('first');
          await primary().executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [id, root]);
          await claimWorktree(primary(), id, root);
          await primary().executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
          expect(await performSync(wrapped, opts as never)).toMatchObject({ status: 'first_sync' });
          write('A synthetic record about durable processing, changed.'); git.commitAll('second');
          expect(await performSync(wrapped, opts as never)).toMatchObject({ status: 'synced' });
        } finally { await disposePersistenceConsumer(wrapped); await disposePersistenceConsumer(primary()); await primary().executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1'); }
      });
      await until(() => putEvents(inbox).length >= 2);
      const tally = await real(putEvents(inbox));
      console.log('managed sync:', JSON.stringify([tally.comparable, tally.unexplained_difference, tally.uncomparable, tally.uncomparable_by_reason]));
      expect(tally.unexplained_difference).toBe(0);
      expect(tally.comparable + tally.uncomparable).toBe(2); // each page write is counted once
      expect(tally).toMatchObject({ comparable: 0, uncomparable: 2, uncomparable_by_reason: { in_transaction: 2 } });
    }, 180_000);

    test('three arms store the same contextual-retrieval stamp: the primary (PGLite or Postgres) and the Rust engine through its store member', async () => {
      await ctx.reset();
      const stamp = { mode: 'title', corpusGeneration: 'generation-example' };
      const dir = join(ctx.tempDir(), 'store');
      const rust: any = openRustEngine({ addon: addonOf() as unknown as RustEngineAddonHandle, databasePath: dir });
      try {
        await rust.connect({ database_path: dir });
        for (const engine of [primary(), rust]) await engine.putPage('notes/stamp-example', page('Stamp Example'), { sourceId: 'default', contextualRetrieval: stamp });
        const [row] = await primary().executeRaw<{ contextual_retrieval_mode: string; corpus_generation: string }>("SELECT contextual_retrieval_mode, corpus_generation FROM pages WHERE slug = 'notes/stamp-example'");
        const theirs = await rust.getPage('notes/stamp-example');
        expect({ mode: row!.contextual_retrieval_mode, generation: row!.corpus_generation }).toEqual({ mode: 'title', generation: 'generation-example' });
        expect(theirs.contextual_retrieval_mode).toBe(row!.contextual_retrieval_mode);
        // The Rust engine reads the stamp back as the page's mode; no engine member returns its corpus generation, so that column is checked on the primary only.
        // A `none` stamp writes nothing on every arm, as the primary's own putPage leaves both columns alone for it.
        for (const engine of [primary(), rust]) await engine.putPage('notes/stamp-none', page('Stamp None'), { sourceId: 'default', contextualRetrieval: { mode: 'none', corpusGeneration: null } });
        const [none] = await primary().executeRaw<{ contextual_retrieval_mode: string | null }>("SELECT contextual_retrieval_mode FROM pages WHERE slug = 'notes/stamp-none'");
        expect((await rust.getPage('notes/stamp-none')).contextual_retrieval_mode ?? null).toBe(none!.contextual_retrieval_mode ?? null);
      } finally { await rust.disconnect().catch(() => undefined); }
    }, 120_000);

    test('a real sync import in the default contextual-retrieval mode (title) stamps the page as with sampling off, and the new and the changed page are both in_transaction', async () => {
      await ctx.reset();
      const root = ctx.tempDir(); const file = join(root, 'default-mode.md');
      const { inbox, wrapped } = rig();
      const sync = async (body: string) => { writeFileSync(file, `---\ntype: note\ntitle: Default Mode\n---\n\n${body}\n`); await importFile(wrapped as never, file, 'notes/default-mode.md', { noEmbed: true }); };
      await sync('First body of the page.'); await sync('A changed body of the page.');
      await until(() => putEvents(inbox).length === 2);
      expect(await real(putEvents(inbox))).toMatchObject({ comparable: 0, unexplained_difference: 0, uncomparable: 2, uncomparable_by_reason: { in_transaction: 2 } });
      expect(putEvents(inbox).every((e) => e.args === undefined)).toBe(true); // a booking carries no arguments: nothing is replayed
      const [row] = await primary().executeRaw<{ contextual_retrieval_mode: string }>("SELECT contextual_retrieval_mode FROM pages WHERE slug = 'notes/default-mode'");
      expect(row!.contextual_retrieval_mode).toBe('title'); // the default brain still stamps the write, as with sampling off
    }, 120_000);

    test('a real sync import of a new page and then a changed one ends up in the tally as in_transaction, with contextual retrieval off and when it stamps the write', async () => {
      await ctx.reset();
      const root = ctx.tempDir(); const file = join(root, 'sync-example.md');
      const sync = async (body: string) => { writeFileSync(file, `---\ntype: note\ntitle: Sync Example\n---\n\n${body}\n`); await importFile(wrapped as never, file, 'notes/sync-example.md', { noEmbed: true }); };
      await primary().setConfig('search.contextual_retrieval', 'none');
      let { inbox, wrapped } = rig();
      await sync('First body of the page.'); await sync('A changed body of the page.');
      await until(() => putEvents(inbox).length === 2);
      expect(await real(putEvents(inbox))).toMatchObject({ comparable: 0, unexplained_difference: 0, uncomparable: 2, uncomparable_by_reason: { in_transaction: 2 } });
      await primary().setConfig('search.contextual_retrieval', 'title');
      ({ inbox, wrapped } = rig());
      await sync('A third body of the page.');
      await until(() => putEvents(inbox).length === 1);
      expect(await real(putEvents(inbox))).toMatchObject({ comparable: 0, unexplained_difference: 0, uncomparable: 1, uncomparable_by_reason: { in_transaction: 1 } });
    }, 120_000);
  });

  describe('a page edit and a link write inside a transaction are not compared: each is booked in_transaction and runs as with sampling off (put_page edits, the links effect; ruling 0055 C)', () => {
    const ofOp = (inbox: WriteEvent[], op: string) => inbox.filter((e) => e.op === op);
    const verdictsOf = (inbox: WriteEvent[], op: string) => ofOp(inbox, op).map((e) => [e.outcome ?? 'sample', e.reason]);
    const sampleOf = async (inbox: WriteEvent[], op: string, n = 1) => { await until(() => ofOp(inbox, op).length >= n); return ofOp(inbox, op); };
    const opCtx = (wrapped: BrainEngine) => ({ engine: wrapped, config: {}, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: true }) as unknown as OperationContext;
    const note = (v: string) => `---\ntitle: Note\ntype: note\n---\nNote ${v} mentions [[people/alice-example]].\n`;

    test('an edit whose version row is pipelined beside it (how put_page and sync update an existing page) is in_transaction, and the edit and the row both commit', async () => {
      await ctx.reset(); await fillSeedFixture(primary());
      const { inbox, wrapped } = rig();
      const snapshot = await primary().readPageSnapshot('companies/acme-example');
      await wrapped.transaction(async (tx) => {
        await Promise.all([tx.createVersion('companies/acme-example', { sourceId: 'default', preimage: snapshot } as never), tx.putPage('companies/acme-example', page('Acme Renamed'), { sourceId: 'default', inline: true })]);
      });
      const [event] = await sampleOf(inbox, 'putPage');
      expect([event!.outcome, event!.reason, event!.pre]).toEqual(['uncomparable', 'in_transaction', undefined]);
      expect((await primary().getPage('companies/acme-example'))?.title).toBe('Acme Renamed');
      expect(await primary().getVersions('companies/acme-example')).toHaveLength(1);
    }, 60_000);

    test('a put_page edit of an existing page is in_transaction, as its create is', async () => {
      await ctx.reset(); await fillSeedFixture(primary());
      const { inbox, wrapped } = rig();
      try {
        await operationsByName.put_page.handler(opCtx(wrapped), { slug: 'notes/edit-me', content: note('one') });
        await sampleOf(inbox, 'putPage');
        const revision = ((await primary().getPage('notes/edit-me')) as { knowledge_revision?: string } | null)?.knowledge_revision;
        await operationsByName.put_page.handler(opCtx(wrapped), { slug: 'notes/edit-me', content: note('two'), expected_revision: revision });
        await sampleOf(inbox, 'putPage', 2);
      } finally { await disposePersistenceConsumer(wrapped); } // the handler's consumer is keyed by this wrapper: it must not take the next test's requests
      expect(verdictsOf(inbox, 'putPage')).toEqual([['uncomparable', 'in_transaction'], ['uncomparable', 'in_transaction']]);
    }, 60_000);

    test('the links effect\'s addLinksBatch after a put_page (its own transaction, with its lock and journal statements) is in_transaction, and its link commits', async () => {
      await ctx.reset(); await fillSeedFixture(primary());
      const { inbox, wrapped } = rig();
      let event: WriteEvent | undefined;
      try {
        await operationsByName.put_page.handler(opCtx(wrapped), { slug: 'notes/mentions', content: note('one') });
        [event] = await sampleOf(inbox, 'addLinksBatch');
      } finally { await disposePersistenceConsumer(wrapped); }
      expect([event!.outcome, event!.reason]).toEqual(['uncomparable', 'in_transaction']);
      expect((await primary().getLinks('notes/mentions')).map((l) => l.to_slug)).toEqual(['people/alice-example']);
    }, 60_000);

    test('a link write beside any other write of its transaction (a link or page write before it, a page write after it, a raw write, bookkeeping alone) is in_transaction', async () => {
      await ctx.reset(); await fillSeedFixture(primary());
      const batch = [{ from_slug: 'people/alice-example', to_slug: 'companies/acme-example', link_type: 'mentions', context: 'x' }];
      const cases: Array<[(tx: BrainEngine) => Promise<unknown>, string]> = [
        [async (tx) => { await tx.addLink('people/alice-example', 'companies/acme-example', 'x', 'invests_in'); await tx.addLinksBatch(batch); }, 'in_transaction'],
        [async (tx) => { await tx.putPage('people/other-example', page('Other Example')); await tx.addLinksBatch(batch); }, 'in_transaction'],
        [async (tx) => { await tx.addLinksBatch(batch); await tx.putPage('companies/acme-example', page('Acme Later')); }, 'in_transaction'],
        [async (tx) => { await tx.addLinksBatch(batch); await tx.executeRaw("UPDATE links SET context = context WHERE id = -1"); }, 'in_transaction'],
        [async (tx) => { await tx.addTag('people/alice-example', 'team'); await tx.addLinksBatch(batch); }, 'in_transaction'],
      ];
      for (const [body, reason] of cases) {
        const { inbox, wrapped } = rig({ random: () => 0 });
        await wrapped.transaction(body);
        await sampleOf(inbox, 'addLinksBatch');
        expect(verdictsOf(inbox, 'addLinksBatch')).toEqual([['uncomparable', reason]]);
        await ctx.reset(); await fillSeedFixture(primary());
      }
      const { inbox, wrapped } = rig(); // bookkeeping alone around it (the effect journal's statements, a version row)
      await wrapped.transaction(async (tx) => { await tx.executeRaw("UPDATE persistence_effects SET updated_at = updated_at WHERE id = -1"); await tx.addLinksBatch(batch); await tx.executeRaw("DELETE FROM wanted_links WHERE origin_page_id = -1"); });
      await sampleOf(inbox, 'addLinksBatch');
      expect(verdictsOf(inbox, 'addLinksBatch')).toEqual([['uncomparable', 'in_transaction']]);
    }, 120_000);

    test('a callback that throws at once, after starting a sampled link write behind a slow call, rolls it back: nothing commits, and the write was booked in_transaction at its call', async () => {
      for (const viaLane of ctx.kind === 'postgres' ? [true, false] : [false]) {
        await ctx.reset(); await fillSeedFixture(primary());
        const { inbox, wrapped } = rig();
        let pending: Promise<unknown> | undefined;
        const body = ((tx: BrainEngine) => {
          void tx.executeRaw('SELECT pg_sleep(0.2)').catch(() => undefined);
          pending = tx.addLink('people/alice-example', 'companies/acme-example', 'x', 'thrown_away'); // sampled: booked, then runs as with sampling off
          throw new Error('abort');
        }) as never;
        const run = viaLane ? (wrapped as any).withReservedConnection((conn: any) => conn.transaction(body)) : wrapped.transaction(body);
        await expect(run).rejects.toThrow('abort');
        await pending?.catch(() => undefined);
        await new Promise((r) => setTimeout(r, 300));
        expect((await primary().getLinks('people/alice-example')).filter((l: { link_type?: string }) => l.link_type === 'thrown_away')).toHaveLength(0); // without the fix (lane): sent after the ROLLBACK, in autocommit
        expect(inbox.filter((e) => e.op === 'addLink').map((e) => [e.outcome, e.reason])).toEqual([['uncomparable', 'in_transaction']]);
      }
    }, 60_000);

    test('a call beside a sampled write runs in its own caller\'s context: a write scoped to a page\'s stored legacy spelling updates that page, never a twin', async () => {
      await ctx.reset(); await fillSeedFixture(primary());
      await primary().putPage('people/legacy-seed', page('Legacy'));
      await primary().executeRaw("UPDATE pages SET slug='People/Legacy' WHERE slug='people/legacy-seed'");
      const { wrapped } = rig();
      await wrapped.transaction(async (tx) => {
        await Promise.all([
          tx.putPage('people/gate-example', page('Gate Example'), { sourceId: 'default', inline: true }), // sampled
          withStoredSlug('People/Legacy', () => tx.putPage('People/Legacy', page('Legacy Updated'), { sourceId: 'default', inline: true })), // beside it
        ]);
      });
      const rows = await primary().executeRaw<{ slug: string; title: string }>("SELECT slug, title FROM pages WHERE lower(slug) = 'people/legacy' ORDER BY slug");
      expect(rows.map((r) => [r.slug, r.title])).toEqual([['People/Legacy', 'Legacy Updated']]); // a lost context created a lowercase twin and left the stored page as it was
    }, 60_000);

    test('a sampled write after a nested transaction the callback already awaited is in_transaction, and it commits', async () => {
      await ctx.reset(); await fillSeedFixture(primary());
      const { inbox, wrapped } = rig();
      await wrapped.transaction(async (tx) => {
        await tx.transaction(async (nested) => { await nested.getPage('people/alice-example'); }); // a nested transaction that writes nothing the comparison reads
        await tx.putPage('people/after-nested', page('After Nested'), { sourceId: 'default', inline: true });
      });
      await until(() => inbox.some((e) => e.op === 'putPage'));
      expect(inbox.filter((e) => e.op === 'putPage').map((e) => [e.outcome ?? 'sample', e.reason])).toEqual([['uncomparable', 'in_transaction']]);
      expect((await primary().getPage('people/after-nested'))?.title).toBe('After Nested');
    }, 60_000);

    test('a transaction end does not wait for a call the callback did not await: it goes ahead as without the shadow, and the sample is in_transaction', async () => {
      await ctx.reset(); await fillSeedFixture(primary());
      const { inbox, wrapped } = rig();
      let release!: () => void; const stuck = new Promise<void>((r) => { release = r; });
      const real = primary().addLink as (...a: unknown[]) => Promise<unknown>;
      const hook = spyOn(primary(), 'addLink').mockImplementation(async function (this: unknown, ...a: unknown[]) { await stuck; return real.apply(this, a); } as never); // a write still on its way past the bound
      const t0 = Date.now(); let pending: Promise<unknown> | undefined;
      try {
        await wrapped.transaction(async (tx) => { pending = tx.addLink('people/alice-example', 'companies/acme-example', 'x', 'too_slow').catch(() => undefined); });
        expect(Date.now() - t0).toBeLessThan(4_000); // the stuck call did not hold the end
      } finally { release(); hook.mockRestore(); await pending; }
      await until(() => inbox.some((e) => e.op === 'addLink'));
      expect(inbox.filter((e) => e.op === 'addLink').map((e) => [e.outcome, e.reason])).toEqual([['uncomparable', 'in_transaction']]);
    }, 60_000);

    test('with the follower wired as production wires it, a nested transaction beside a followed write does not stall: its end never waits for the enclosing transaction\'s calls', async () => {
      const kit = fenceKit(ctx);
      await ctx.reset(); await fillSeedFixture(primary());
      await primary().putPage('people/nested-gone', page('Nested Gone'));
      const { wrapped } = kit.prod();
      const t0 = Date.now();
      await wrapped.transaction(async (tx) => {
        await Promise.all([
          tx.transaction(async (nested) => { await nested.getPage('people/alice-example'); }),
          tx.deletePage('people/nested-gone'), // its follow pre-read queues behind the nested transaction
        ]);
      });
      expect(Date.now() - t0).toBeLessThan(1_500); // a nested drain that waited for the enclosing transaction's calls stalled the full 2 s bound
      expect(await primary().getPage('people/nested-gone')).toBeNull();
    }, 60_000);

    test('with the follower wired as production wires it, a sampled write the callback did not await is sent before COMMIT and commits', async () => {
      const kit = fenceKit(ctx);
      for (const viaLane of ctx.kind === 'postgres' ? [false, true] : [false]) {
        await ctx.reset(); await fillSeedFixture(primary());
        const { inbox, wrapped } = kit.prod();
        const failures: unknown[] = [];
        let pending: Promise<unknown> | undefined;
        const body = async (tx: BrainEngine) => {
          void tx.executeRaw('SELECT pg_sleep(0.2)').catch((e) => failures.push(e));
          pending = tx.addLink('people/alice-example', 'companies/acme-example', 'x', 'unawaited_followed').catch((e) => { failures.push(e); });
        };
        await (viaLane ? (wrapped as any).withReservedConnection((conn: any) => conn.transaction(body)) : wrapped.transaction(body));
        await pending;
        expect(failures.map((e) => String((e as Error)?.message ?? e))).toEqual([]); // without the fix: CONNECTION_CLOSED, the COMMIT went before the followed write
        expect((await primary().getLinks('people/alice-example')).filter((l: { link_type?: string }) => l.link_type === 'unawaited_followed')).toHaveLength(1);
        await until(() => inbox.some((e) => e.op === 'addLink'));
      }
    }, 60_000);

    test('a sampled write the callback started and did not await, behind a slow call, is sent before COMMIT: it commits as it would without the shadow, and it is in_transaction', async () => {
      for (const viaLane of ctx.kind === 'postgres' ? [false, true] : [false]) {
        await ctx.reset(); await fillSeedFixture(primary());
        const { inbox, wrapped } = rig();
        const failures: unknown[] = [];
        const body = async (tx: BrainEngine) => {
          void tx.executeRaw('SELECT pg_sleep(0.2)').catch((e) => failures.push(e)); // still running when the callback returns
          void tx.addLink('people/alice-example', 'companies/acme-example', 'x', 'unawaited').catch((e) => failures.push(e)); // sampled: booked, then sent at its call
        };
        await (viaLane ? (wrapped as any).withReservedConnection((conn: any) => conn.transaction(body)) : wrapped.transaction(body));
        await until(() => inbox.some((e) => e.op === 'addLink'));
        expect(failures).toEqual([]); // a write held past the callback was sent after COMMIT (CONNECTION_CLOSED)
        expect((await primary().getLinks('people/alice-example')).filter((l: { link_type?: string }) => l.link_type === 'unawaited')).toHaveLength(1);
        expect(inbox.filter((e) => e.op === 'addLink').map((e) => [e.outcome, e.reason])).toEqual([['uncomparable', 'in_transaction']]);
      }
    }, 60_000);

    test('a sampled write is never sent after its transaction ends: when a call ahead of it fails and the transaction rolls back, nothing of it commits (each was booked in_transaction at its call)', async () => {
      for (const viaLane of ctx.kind === 'postgres' ? [false, true] : [false]) {
        await ctx.reset(); await fillSeedFixture(primary());
        const { inbox, wrapped } = rig();
        const links = async () => (await primary().getLinks('people/alice-example')).filter((l: { link_type?: string }) => l.link_type === 'rolled_back').length;
        const body = async (tx: BrainEngine) => { await Promise.all([tx.executeRaw('SELECT 1/0'), tx.addLink('people/alice-example', 'companies/acme-example', 'x', 'rolled_back'), tx.putPage('people/rolled-example', page('Rolled Back')), tx.addTag('people/alice-example', 'rolled')]); };
        const run = viaLane ? (wrapped as any).withReservedConnection((conn: any) => conn.transaction(body)) : wrapped.transaction(body);
        await expect(run).rejects.toThrow();
        await new Promise((r) => setTimeout(r, 300)); // a write sent late would land now
        expect(await links()).toBe(0); // a write sent after ROLLBACK would commit on its own
        expect(await primary().getPage('people/rolled-example')).toBeNull();
        expect(await primary().getTags('people/alice-example')).not.toContain('rolled');
        expect(inbox.filter((e) => e.op === 'putPage' || e.op === 'addLink').map((e) => [e.op, e.reason])).toEqual([['addLink', 'in_transaction'], ['putPage', 'in_transaction']]); // booked, never compared
      }
    }, 60_000);

    test('a link write in the warm lane (which the follower does not see) is in_transaction and has no read-back, so a write of this process after its commit cannot reach it', async () => {
      if (ctx.kind !== 'postgres') return; // PGLite's reserved connection has no transaction of its own
      const batch = [{ from_slug: 'people/alice-example', to_slug: 'companies/acme-example', link_type: 'mentions', context: 'lane' }];
      for (const other of [false, true]) {
        await ctx.reset(); await fillSeedFixture(primary());
        let gen = 0;
        const { inbox, wrapped } = rig({ generation: () => gen });
        let once = true;
        const hook = onReadBack(primary(), async () => { if (once && other) { once = false; gen += 1; } });
        try { await (wrapped as any).withReservedConnection((conn: any) => conn.transaction(async (tx: BrainEngine) => { await tx.addLinksBatch(batch); })); await sampleOf(inbox, 'addLinksBatch'); } finally { hook.restore(); }
        expect([ofOp(inbox, 'addLinksBatch')[0]!.reason, once]).toEqual(['in_transaction', true]); // no read-back ran
      }
    }, 60_000);

    if (ctx.kind === 'pglite') test('a call that runs a callback (a bounded read) is never waited for: the sampled write is in_transaction, and a call the callback makes is not held', async () => {
      // PGLite only: Postgres keywordBoundedRead opens its own scoped transaction, which cannot share the outer transaction's connection with a concurrent call; the rule tested (a running call that took a function is never waited for) is the wrapper's, the same on both engines.
      await ctx.reset(); await fillSeedFixture(primary());
      const { inbox, wrapped } = rig();
      const t0 = Date.now();
      await wrapped.transaction(async (tx) => {
        await Promise.all([
          // pregate-literal: SHADOW_ADAPTER_VERSION=20 a delay in ms, not the adapter version
          tx.keywordBoundedRead(async () => { await new Promise((r) => setTimeout(r, 20)); await tx.addTag('people/alice-example', 'bounded'); return null; }),
          tx.putPage('people/cb-example', page('Callback Example')),
        ]);
      });
      expect(Date.now() - t0).toBeLessThan(1_500); // master waited out the 2 s bound
      expect(await primary().getTags('people/alice-example')).toContain('bounded');
      await sampleOf(inbox, 'putPage');
      expect(verdictsOf(inbox, 'putPage')).toEqual([['uncomparable', 'in_transaction']]);
    }, 60_000);

    test('many concurrent writes in one transaction all run at their call and all commit; each is in_transaction, never queued', async () => {
      await ctx.reset(); await fillSeedFixture(primary());
      const { inbox, wrapped } = rig();
      const N = 40;
      await wrapped.transaction(async (tx) => { await Promise.all(Array.from({ length: N }, (_, i) => tx.putPage(`people/q${i}-example`, page(`Q${i} Example`), { sourceId: 'default', inline: true }))); });
      for (let i = 0; i < N; i++) expect(await primary().getPage(`people/q${i}-example`)).not.toBeNull();
      await sampleOf(inbox, 'putPage', N);
      const verdicts = verdictsOf(inbox, 'putPage');
      expect(verdicts.length).toBe(N);
      expect(verdicts.every(([v, r]) => v === 'uncomparable' && r === 'in_transaction')).toBe(true);
    }, 120_000);

    test('a sampled write beside a running nested transaction, or beside a slow call, runs at once and is in_transaction; every write commits', async () => {
      await ctx.reset(); await fillSeedFixture(primary());
      let { inbox, wrapped } = rig();
      await wrapped.transaction(async (tx) => {
        await Promise.all([tx.transaction(async (nested) => { await new Promise((r) => setTimeout(r, 50)); await nested.addTag('people/alice-example', 'nested'); }), tx.putPage('people/nia-example', page('Nia Example'))]);
      });
      expect(await primary().getTags('people/alice-example')).toContain('nested');
      expect(await primary().getPage('people/nia-example')).not.toBeNull();
      await sampleOf(inbox, 'putPage');
      expect(verdictsOf(inbox, 'putPage')).toEqual([['uncomparable', 'in_transaction']]);
      ({ inbox, wrapped } = rig({ preimageTimeoutMs: 50 }));
      const real = primary().createVersion as (...a: unknown[]) => Promise<unknown>;
      const slow = spyOn(primary(), 'createVersion').mockImplementation(async function (this: unknown, ...a: unknown[]) { await new Promise((r) => setTimeout(r, 300)); return real.apply(this, a); } as never);
      try {
        const snapshot = await primary().readPageSnapshot('companies/acme-example');
        await wrapped.transaction(async (tx) => { await Promise.all([tx.createVersion('companies/acme-example', { sourceId: 'default', preimage: snapshot } as never), tx.putPage('companies/acme-example', page('Acme Slow'))]); });
      } finally { slow.mockRestore(); }
      expect((await primary().getPage('companies/acme-example'))?.title).toBe('Acme Slow');
      expect(await primary().getVersions('companies/acme-example')).toHaveLength(1);
      await sampleOf(inbox, 'putPage');
      expect(verdictsOf(inbox, 'putPage')).toEqual([['uncomparable', 'in_transaction']]);
    }, 60_000);
  });

  describe('the write counter and the data fence, wired as production wires them', () => {
    const { pg, putEvents, sampled, prod, opCtx, replay, between, fresh } = fenceKit(ctx);

    test('a remove_link through the operation layer is compared: its own second write (the link transition delete) is not another writer', async () => {
      await fresh();
      for (let i = 0; i < 3; i++) await primary().putPage(`people/p${i}`, { type: 'person', title: `P${i}`, compiled_truth: `P${i}.`, timeline: '' });
      const { follower, inbox, wrapped } = prod(); const c = opCtx(wrapped);
      // A write's read-back runs after the call returns, and any later page or link write of this process before it rightly marks the sample moved (the counter cannot tell another edge from its own):
      // each call waits for its sample, so only the call's own writes can land before its read-back.
      for (let i = 0; i < 3; i++) { await operationsByName.add_link.handler(c, { from: 'people/alice-example', to: `people/p${i}`, link_type: 'related_to' }); await until(() => sampled(inbox, 'addLink').length > i); }
      for (let i = 0; i < 3; i++) { await operationsByName.remove_link.handler(c, { from: 'people/alice-example', to: `people/p${i}`, link_type: 'related_to' }); await until(() => sampled(inbox, 'removeLink').length > i); }
      await follower.settle();
      expect(sampled(inbox, 'removeLink').map((e) => Boolean(e.moved))).toEqual([false, false, false]);
      expect(sampled(inbox, 'addLink').map((e) => Boolean(e.moved))).toEqual([false, false, false]);
      if (ctx.addon) expect(await replay([...sampled(inbox, 'removeLink'), ...sampled(inbox, 'addLink')])).toMatchObject({ comparable: 6, unexplained_difference: 0, uncomparable: 0 });
    }, 120_000);

    test('a put_page through the operation layer writes its page in a transaction, so each page write is in_transaction and nothing is replayed (ruling 0055 C)', async () => {
      await fresh();
      const { follower, inbox, wrapped } = prod(); const c = opCtx(wrapped);
      const booked = (box: WriteEvent[]) => box.filter((e) => e.op === 'putPage'); // every page write's event: a booking has an outcome, so `sampled` (full samples only) never lists it
      for (let i = 0; i < 4; i++) await operationsByName.put_page.handler(c, { slug: `notes/put-${i}`, content: `---\ntitle: Note ${i}\ntype: note\n---\nNote ${i} mentions [[people/alice-example]] and [Acme](companies/acme-example).\n\n## Timeline\n\n- 2026-01-0${i + 1}: something happened\n` });
      await until(() => booked(inbox).length >= 4); await follower.settle();
      expect(booked(inbox).map((e) => [e.outcome, e.reason])).toEqual(Array.from({ length: 4 }, () => ['uncomparable', 'in_transaction']));
      for (let i = 0; i < 4; i++) expect((await primary().getPage(`notes/put-${i}`))?.title).toBe(`Note ${i}`);
      if (ctx.addon) expect(await replay(booked(inbox))).toMatchObject({ comparable: 0, unexplained_difference: 0, uncomparable: 4 });
    }, 120_000);

    test('a concurrent wrapped addLink that updates the same edge before the first read-back marks the first sample moved: the fence exempts the write\'s own edge, so the counter still decides for a link write', async () => {
      await fresh(); await primary().putPage('people/bob-example', page('Bob Example'));
      const { inbox, wrapped } = prod();
      const hook = between(() => wrapped.addLink('people/alice-example', 'people/bob-example', 'second context', 'member_of'));
      try {
        await wrapped.addLink('people/alice-example', 'people/bob-example', 'first context', 'member_of');
        await until(() => sampled(inbox, 'addLink').length >= 2);
      } finally { hook.restore(); }
      const first = sampled(inbox, 'addLink').find((e) => (e.args as unknown[])[2] === 'first context')!;
      expect(Boolean(first.moved)).toBe(true);
    }, 120_000);

    test('a page imported with tags (the tags added later in the same transaction) is in_transaction, and the page and its tags commit', async () => {
      await fresh();
      const { inbox, wrapped } = rig();
      const root = ctx.tempDir();
      for (let i = 0; i < 3; i++) {
        const file = join(root, `tagged-${i}.md`);
        writeFileSync(file, `---\ntype: note\ntitle: Tagged ${i}\ntags: [alpha, beta]\n---\n\nTagged body ${i} links to [Acme](companies/acme-example).\n`);
        await importFile(wrapped as never, file, `notes/tagged-${i}.md`, { noEmbed: true });
      }
      await until(() => putEvents(inbox).length >= 3);
      expect(putEvents(inbox).map((e) => [e.outcome ?? 'sample', e.reason ?? null])).toEqual([['uncomparable', 'in_transaction'], ['uncomparable', 'in_transaction'], ['uncomparable', 'in_transaction']]);
      const [tags] = await primary().executeRaw<{ n: string }>("SELECT count(*)::text AS n FROM tags t JOIN pages p ON p.id = t.page_id WHERE p.slug LIKE 'notes/tagged-%'");
      expect(Number(tags!.n)).toBe(6); // the tags are really there
      if (ctx.addon) expect(await replay(putEvents(inbox))).toMatchObject({ comparable: 0, unexplained_difference: 0, uncomparable: 3 });
    }, 120_000);

    test('the counter is kept wherever the fence cannot decide for the sample (not decided by the engine name): without the capability it decides; with a fence that cannot finish the sample is moved; outside a transaction a completed fence does not override it; inside one nothing is read back (in_transaction)', async () => {
      await fresh();
      const jump = (): { gen: () => number; bump: () => void } => { let n = 0; return { gen: () => n, bump: () => { n += 2; } }; };
      const run = async (engine: BrainEngine, g: ReturnType<typeof jump>, sabotage?: () => { restore: () => void }) => {
        const inbox: WriteEvent[] = [];
        const sampler = createWriteSampler({ rate: 1, generation: g.gen, send: (line) => { inbox.push(JSON.parse(line)); return true; }, active: () => true });
        const wrapped = wrapShadowEngine(engine, { counters: newMirrorCounters(), offer: () => {}, active: () => true }, { sampleRate: 0, writes: sampler });
        const hook = between(async () => { g.bump(); });
        const fail = sabotage?.();
        try { await wrapped.transaction(async (tx) => { await tx.putPage('companies/acme-example', page(`Acme ${Math.random()}`)); }); await until(() => putEvents(inbox).length >= 1); } finally { hook.restore(); fail?.restore(); }
        return putEvents(inbox)[0]!;
      };
      const runStandalone = async (engine: BrainEngine, g: ReturnType<typeof jump>, sabotage?: (readBackStarted: () => boolean) => { restore: () => void }) => {
        const inbox: WriteEvent[] = [];
        const sampler = createWriteSampler({ rate: 1, generation: g.gen, send: (line) => { inbox.push(JSON.parse(line)); return true; }, active: () => true });
        const wrapped = wrapShadowEngine(engine, { counters: newMirrorCounters(), offer: () => {}, active: () => true }, { sampleRate: 0, writes: sampler });
        let started = false;
        const hook = between(async () => { started = true; g.bump(); });
        const fail = sabotage?.(() => started);
        try { await wrapped.putPage('companies/acme-example', page(`Acme Alone ${Math.random()}`)); await until(() => putEvents(inbox).length >= 1); } finally { fail?.restore(); hook.restore(); }
        return Boolean(putEvents(inbox)[0]!.moved);
      };
      // No data-fence capability (what PGLite is, and what any engine without `postgres_admin` is): the counter decides.
      const own = Object.getOwnPropertyDescriptor(primary(), 'capabilities');
      const without = (): void => { Object.defineProperty(primary(), 'capabilities', { configurable: true, value: new Set([...primary().capabilities].filter((c) => c !== 'postgres_admin')) }); };
      const restore = (): void => { if (own) Object.defineProperty(primary(), 'capabilities', own); else delete (primary() as { capabilities?: unknown }).capabilities; };
      if (pg) without();
      try { expect(await runStandalone(primary(), jump())).toBe(true); } finally { if (pg) restore(); }
      // Inside a transaction nothing is read back, so neither the counter nor the fence is asked (write sampling is off there, ruling 0055 C).
      expect([(await run(primary(), jump())).reason, (await run(primary(), jump())).moved]).toEqual(['in_transaction', undefined]);
      if (pg) {
        // A completed fence is not enough where nothing pins the target row: a putPage outside a transaction (and every link write) keeps the counter.
        expect(await runStandalone(primary(), jump())).toBe(true);
        // A fence that cannot finish (its read fails) never passes: moved even though the counter never moved.
        // At the root the preimage read is a read-only transaction too, so the reads are told apart by time: once the read-back has started (its getPage, where
        // `between` runs), every later read-only transaction is the fence's, and only those fail.
        type Tx = (this: unknown, fn: unknown, o?: { readOnly?: boolean }) => Promise<unknown>;
        // A plain property over `between`'s own spy (installed just before), not a second spyOn: bun hands back the same mock for a spied method, so a second
        // mockImplementation would replace `between`'s and call itself. Restored first, before `between`'s spy.
        const sabotage = (readBackStarted: () => boolean) => { const target = primary() as unknown as { transaction: Tx }; const raw = target.transaction; target.transaction = function (this: unknown, fn: unknown, o?: { readOnly?: boolean }) { return o?.readOnly && readBackStarted() ? Promise.reject(new Error('fence read failed')) : raw.call(this, fn, o); }; return { restore: () => { target.transaction = raw; } }; };
        const quiet = jump(); quiet.bump = () => {};
        expect(await runStandalone(primary(), quiet, sabotage)).toBe(true);
      }
    }, 120_000);

    test('with the follower wired, page writes in a transaction (alone, with tags after them, or with a call still running when the callback returns) are in_transaction and commit', async () => {
      await fresh();
      const { inbox, wrapped } = prod();
      await wrapped.transaction(async (tx) => { await tx.putPage('companies/acme-example', page('Acme No Later Write')); });
      await wrapped.transaction(async (tx) => { const written = await tx.putPage('companies/acme-example', page('Acme With Tags')); await tx.addPageTagsById(written.id, ['alpha']); });
      await wrapped.transaction(async (tx) => {
        const written = await tx.putPage('people/alice-example', page('Alice Busy'));
        await tx.addPageTagsById(written.id, ['alpha']);
        void tx.deleteChunks('people/alice-example'); // still running when the callback returns
      });
      await until(() => putEvents(inbox).length >= 3);
      expect(putEvents(inbox).map((e) => [e.outcome, e.reason, e.moved])).toEqual(Array.from({ length: 3 }, () => ['uncomparable', 'in_transaction', undefined]));
      expect((await primary().getPage('companies/acme-example'))?.title).toBe('Acme With Tags');
      expect(await primary().getTags('people/alice-example')).toContain('alpha');
    }, 120_000);

    // The import pipeline (import-file.ts `applyPrepared`; every sync import runs it too), whose calls Postgres starts at once (`pipelined`): the withdrawal check,
    // the version row (an existing page with a preimage), the edit (with the contextual-retrieval stamp after it in the 'none' mode), the chunk delete (all
    // chunks, all but the kept ones, or none for a segmented page) and the alias writes. The version row is in the pipeline when the caller passes the page's preimage
    // (a managed write: persistence/coordinator.ts); an unmanaged import writes it first, on its own. Every subset the import sends, in its order, plus pairs and a second edit.
    const IMPORT_ORDERS: string[][] = [
      ['createVersion', 'putPage'], ['putPage', 'deleteChunks'], ['withdrawals', 'putPage'], ['putPage', 'aliases'],
      ...['', 'createVersion'].flatMap((v) => ['putPage', 'putPage+stamp'].flatMap((p) => ['', 'deleteChunks', 'deleteChunksExcept'].map((d) => ['withdrawals', v, p, d, 'aliases'].filter(Boolean)))),
      ['putPage', 'deleteChunks', 'putPage:alice'], ['createVersion', 'putPage', 'putPage:alice', 'deleteChunks', 'aliases'],
    ];
    test.each(IMPORT_ORDERS.map((calls) => [calls.join(', '), calls] as const))('pipelined in one transaction with the follower wired (%s): every call runs at once, each edit is in_transaction, and the edit commits', async (_name, calls) => {
      await fresh();
      const { inbox, wrapped } = prod({ preimageTimeoutMs: 50 });
      const slug = 'companies/acme-example';
      const snapshot = await primary().readPageSnapshot(slug);
      const edit = (to: string, title: string, stamp: boolean) => async (tx: BrainEngine) => { await tx.putPage(to, page(title), { sourceId: 'default', inline: true }); if (stamp) await tx.updatePageContextualRetrievalState(to, 'default', 'none', null); };
      const thunk = (call: string): ((tx: BrainEngine) => Promise<unknown>) => {
        switch (call) {
          case 'withdrawals': return (tx) => assertPreparedFactWithdrawals(tx, 'default', 'Acme Pipelined.', '', slug);
          case 'createVersion': return (tx) => tx.createVersion(slug, { sourceId: 'default', preimage: snapshot } as never);
          case 'putPage': return edit(slug, 'Acme Pipelined', false);
          case 'putPage+stamp': return edit(slug, 'Acme Pipelined', true);
          case 'putPage:alice': return edit('people/alice-example', 'Alice Pipelined', false);
          case 'deleteChunks': return (tx) => tx.deleteChunks(slug, { sourceId: 'default' });
          case 'deleteChunksExcept': return (tx) => tx.deleteChunksExcept(slug, [], { sourceId: 'default' });
          case 'aliases': return (tx) => writePageAliases(tx, slug, 'default', { ...(page('Acme Pipelined') as object as { title: string; type: string; compiled_truth: string; timeline: string }), frontmatter: {} }, null, null);
          default: throw new Error(`unknown call ${call}`);
        }
      };
      const started = Date.now();
      await wrapped.transaction(async (tx) => { await Promise.all(calls.map((c) => thunk(c)(tx))); });
      const took = Date.now() - started;
      const edits = calls.filter((c) => c.startsWith('putPage')).length;
      await until(() => putEvents(inbox).length >= edits);
      const events = putEvents(inbox);
      expect(events.length).toBe(edits);
      expect(events.map((e) => [e.outcome, e.reason])).toEqual(Array.from({ length: edits }, () => ['uncomparable', 'in_transaction']));
      expect((await primary().getPage(slug))?.title).toBe('Acme Pipelined'); // the edit committed with the calls beside it
      expect(took).toBeLessThan(1_000); // the follower's pre-read waits up to 2 s for calls ahead of it: a pre-read and a call waiting for each other would use all of it
    }, 120_000);

    test('a real import of a changed page with the follower wired (withdrawal check, edit, chunk delete and aliases pipelined on Postgres; the version row goes first, on its own) is in_transaction and does not wait', async () => {
      await fresh();
      const { inbox, wrapped } = prod({ preimageTimeoutMs: 50 });
      const root = ctx.tempDir(); const file = join(root, 'pipelined.md');
      const sync = async (body: string) => { writeFileSync(file, `---\ntype: note\ntitle: Pipelined\n---\n\n${body}\n`); const at = Date.now(); await importFile(wrapped as never, file, 'notes/pipelined.md', { noEmbed: true }); return Date.now() - at; };
      await sync('First body of the page.');
      const took = await sync('A changed body of the page.');
      await until(() => putEvents(inbox).length >= 2);
      expect(putEvents(inbox).map((e) => e.reason ?? 'compared')).toEqual(['in_transaction', 'in_transaction']);
      expect((await primary().getPage('notes/pipelined'))?.compiled_truth).toContain('A changed body of the page.');
      expect(took).toBeLessThan(1_500);
    }, 120_000);
  });

  describe('a CLI that sends many samples and exits at once loses none uncounted (received + counted lost == sent)', () => {
    /** Runs the "CLI" (test/helpers/shadow-pipe-exit-parent.ts): `n` samples of `lineBytes` to the real shadow child loop, which starts `readerSleep` seconds late, then exit; returns what the child's tally holds once it ends. */
    async function exitAtOnce(n: number, readerSleep: number, drainMs: number | undefined, lineBytes = 2_000) {
      const home = ctx.tempDir(); const done = join(home, 'child-done');
      const url = ctx.kind === 'postgres' ? (primary() as unknown as { connectedDatabaseUrl?: string }).connectedDatabaseUrl : undefined;
      const proc = Bun.spawn([process.execPath, join(import.meta.dir, 'shadow-pipe-exit-parent.ts')], {
        env: { ...process.env, GBRAIN_HOME: ctx.tempDir(), KIND: ctx.kind, DIR: home, N: String(n), LINE_BYTES: String(lineBytes), READER_SLEEP: String(readerSleep), DONE: done, ...(url ? { DATABASE_URL: url } : {}), ...(drainMs ? { DRAIN_MS: String(drainMs) } : {}) },
        stdout: 'pipe', stderr: 'pipe',
      });
      const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      expect(await proc.exited, err).toBe(0);
      const said = JSON.parse(out.trim().split('\n').at(-1)!) as { sent: number; refused: number };
      await until(() => existsSync(done), (readerSleep + 30) * 1000); // the child outlives its parent: it reads what the pipe holds, then counts what it was never sent
      const t = readWriteTally(home, readEpoch(home)!.epoch_id)!;
      // `cut`: the pipe holds a prefix of the stream, so at most its LAST line can be cut short (seen on macOS, whose pipe takes part of a write); the child reads that line, cannot parse it and settles it
      // `line_unreadable` (src/shadow/child.ts), so it is neither received whole nor lost in the pipe, and it is still counted.
      return { ...said, received: t.uncomparable_by_reason.no_sample ?? 0, lost: t.uncomparable_by_reason.pipe_unflushed ?? 0, cut: t.uncomparable_by_reason.line_unreadable ?? 0, reasons: t.uncomparable_by_reason, total: t.comparable + t.unexplained_difference + t.uncomparable + t.capability_missing, files: readdirSync(home) };
    }

    test('a reader that catches up while the CLI waits: every sample is received and counted, none is lost', async () => {
      const r = await exitAtOnce(300, 1, 10_000);
      expect(r.refused).toBe(0);
      expect({ received: r.received, lost: r.lost, total: r.total }).toEqual({ received: r.sent, lost: 0, total: r.sent }); // master: about a quarter arrive and nothing counts the rest
      expect(r.files.filter((f) => f.startsWith('write-owed.') || f.startsWith('write-sent.'))).toEqual([]); // the child settled every owed sample and removed the owed record (was: the sent count, write-sent.*)
    }, 120_000);

    for (const lineBytes of [200, 2_000, 20_000]) {
      test(`a reader slower than the drain bound (${lineBytes}-byte samples): what the pipe never delivered is counted lost (pipe_unflushed), exactly`, async () => {
        const r = await exitAtOnce(Math.ceil(600_000 / lineBytes), 4, 400, lineBytes); // about 600 KB, more than the pipe holds
        expect(r.refused).toBe(0);
        expect(r.lost).toBeGreaterThan(0);
        expect(r.received).toBeLessThan(r.sent);
        expect(r.cut, JSON.stringify(r.reasons)).toBeLessThanOrEqual(1); // only the last line in the pipe can be cut short
        expect(r.received + r.cut + r.lost, JSON.stringify(r.reasons)).toBe(r.sent); // every sample is received whole, read cut short, or counted lost in the pipe: exactly
        expect(r.total, JSON.stringify(r.reasons)).toBe(r.sent);
      }, 120_000);
    }
  });
  describe('a bulk import\'s worker engines are shadowed like the primary (sync and import at their default concurrency)', () => {
    /** A Postgres sync of more than 100 files, or an import with --workers, opens its own worker engines (sync/imports.ts, commands/import.ts); a PGLite brain imports on the primary, serially. */
    const FILES = 104;
    const note = (i: number) => `---\ntitle: W${i}\ntype: note\n---\nW${i} is note ${i}.\n`;
    /** Page writes that reached the sampler, those of them that are full samples (read back, with no outcome of their own), and those booked in_transaction
     *  (an import writes each page in a transaction, and write sampling is off inside transactions: ruling 0055 C). */
    const counts = (inbox: WriteEvent[]) => { const puts = inbox.filter((e) => e.op === 'putPage'); return { sampled: puts.length, full: puts.filter((e) => !e.outcome).length, in_transaction: puts.filter((e) => e.reason === 'in_transaction').length }; };
    async function bulk(run: (wrapped: BrainEngine, root: string, sourceId: string, git: ReturnType<typeof makeGitFixture> extends Promise<infer G> ? G : never, inbox: WriteEvent[]) => Promise<unknown>, pages = FILES) {
      await ctx.reset(); await primary().setConfig('search.contextual_retrieval', 'none');
      const home = ctx.tempDir(); const sourceId = `bulk${Date.now() % 100000}`; const root = join(home, sourceId); mkdirSync(root);
      const { inbox, wrapped } = rig();
      const url = ctx.kind === 'postgres' ? (primary() as unknown as { connectedDatabaseUrl?: string }).connectedDatabaseUrl : undefined;
      if (ctx.kind === 'postgres' && !url) throw new Error('the Postgres primary does not say which database it opened');
      await withEnv({ GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home, GBRAIN_SOURCE: undefined, GBRAIN_DATABASE_URL: url }, async () => {
        const git = await makeGitFixture(root); mkdirSync(join(root, 'notes'));
        for (let i = 0; i < FILES; i++) writeFileSync(join(root, `notes/w${i}.md`), note(i));
        git.commitAll('first');
        await primary().executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [sourceId, root]);
        try { await run(wrapped, root, sourceId, git, inbox); } finally { await disposePersistenceConsumer(wrapped); await disposePersistenceConsumer(primary()); }
      });
      const [{ n }] = await primary().executeRaw<{ n: string }>('SELECT count(*)::text AS n FROM pages WHERE source_id=$1', [sourceId]);
      expect(Number(n)).toBe(pages); // the import itself is unchanged
      await until(() => counts(inbox).sampled >= FILES, 60_000).catch(() => undefined);
      return counts(inbox);
    }

    test('a full sync at its default concurrency samples every page write, also the ones its worker engines make (each booked in_transaction)', async () => {
      const got = await bulk((wrapped, root, sourceId) => performSync(wrapped, { full: true, noPull: true, noEmbed: true, noSchemaPack: true, sourceId, repoPath: root } as never));
      expect(got).toEqual({ sampled: FILES, full: 0, in_transaction: FILES }); // master: 0 sampled on Postgres (four unwrapped workers wrote every page)
    }, 300_000);

    test('an incremental sync of more than 100 new files (the sync worker loop, not the import one) samples every page its workers write (each booked in_transaction)', async () => {
      const got = await bulk(async (wrapped, root, sourceId, git, inbox) => {
        const opts = { noPull: true, noEmbed: true, noSchemaPack: true, sourceId, repoPath: root };
        await performSync(wrapped, { ...opts, concurrency: 1 } as never); // the first sync, serial on the primary
        for (let i = FILES; i < 2 * FILES; i++) writeFileSync(join(root, `notes/w${i}.md`), note(i));
        git.commitAll('second');
        inbox.length = 0;
        await performSync(wrapped, opts as never); // 104 new files: past the incremental threshold, so workers import them
      }, 2 * FILES);
      expect(got).toEqual({ sampled: FILES, full: 0, in_transaction: FILES }); // master: 0 sampled on Postgres
    }, 300_000);

    test('gbrain import with --workers samples every page write its worker engines make (each booked in_transaction)', async () => {
      const got = await bulk((wrapped, root, sourceId) => runImport(wrapped, [root, '--workers', '4', '--no-embed'], { sourceId } as never));
      expect(got).toEqual({ sampled: FILES, full: 0, in_transaction: FILES }); // master: 0 sampled on Postgres (a PGLite import never opens workers)
    }, 300_000);

    test('a worker\'s disconnect waits for its own sampled read-back, and another worker\'s disconnect leaves it running', async () => {
      if (ctx.kind !== 'postgres') return; // PGLite opens no worker engines
      await ctx.reset(); await fillSeedFixture(primary());
      const { inbox, wrapped } = rig();
      const url = (primary() as unknown as { connectedDatabaseUrl: string }).connectedDatabaseUrl;
      const { PostgresEngine } = await import('../../src/core/postgres-engine.ts');
      const open = async () => { const e = new PostgresEngine(); await e.connect({ database_url: url, poolSize: 2 } as never); return e; };
      const a = await open(); const b = await open();
      const wa = wrapShadowSibling(wrapped, a); const wb = wrapShadowSibling(wrapped, b);
      let release!: () => void; const held = new Promise<void>((r) => { release = r; });
      const real = a.getPage.bind(a);
      const hook = spyOn(a, 'getPage').mockImplementation((async (...args: Parameters<typeof a.getPage>) => { await held; return real(...args); }) as never); // the read-back's page read waits
      try {
        await wa.putPage('people/barrier-example', page('Barrier Example'));
        await wb.disconnect(); // another worker goes: it must not abandon this one's read-back
        await new Promise((r) => setTimeout(r, 100));
        expect(inbox.filter((e) => e.op === 'putPage')).toEqual([]); // still reading back
        const gone = wa.disconnect();
        setTimeout(release, 300); // finishes within the 2 s the disconnect waits
        await gone;
      } finally { hook.mockRestore(); release(); }
      const [event] = inbox.filter((e) => e.op === 'putPage');
      expect(event?.outcome).toBeUndefined(); // a full sample, sent before the worker's pool closed (not readback_abandoned or readback_failed)
    }, 60_000);
  });
}

/** The fence's negatives, Postgres only (the data fence exists only there; PGLite has no other writer for a fence to see): called from test/e2e/shadow-write-compare.test.ts, so the PGLite receipt lane never lists a skipped test. */
export function defineFenceNegatives(ctx: WriteCompareContext): void {
  const primary = ctx.primary;
  const { sampled, prod, opCtx, otherProcessWrite, between, fresh } = fenceKit(ctx);
  const putEvents = (inbox: WriteEvent[]) => inbox.filter((e) => e.op === 'putPage');

  describe('what still marks a sample moved (the data fence alone, on Postgres)', () => {
    const slugOf = (e: WriteEvent) => (e.args as unknown[] | undefined)?.[0];
    const ofPage = (inbox: WriteEvent[], slug: string) => putEvents(inbox).filter((e) => slugOf(e) === slug);
    /** Runs a real put_page in the same wiring before each negative below. It writes its page in a transaction, so it is booked in_transaction (a booking carries
     *  no arguments); master read it back as the positive control (not moved). The root writes below are the ones still read back. */
    async function cleanPutPage(wrapped: BrainEngine, inbox: WriteEvent[]): Promise<void> {
      const seen = putEvents(inbox).length;
      await operationsByName.put_page.handler(opCtx(wrapped), { slug: 'notes/control', content: '---\ntitle: Control\ntype: note\n---\nControl mentions [[people/alice-example]].\n' });
      await until(() => putEvents(inbox).length > seen);
      expect([putEvents(inbox)[seen]!.reason, putEvents(inbox)[seen]!.moved]).toEqual(['in_transaction', undefined]);
      // The page's links effect adds its mention link after the commit, in its own transaction, so that link write is booked in_transaction at its call:
      // wait for the booking, so the effect is over before a test arms `between` for the next write's read-back.
      await until(() => inbox.some((e) => e.op === 'addLinksBatch'));
      await disposePersistenceConsumer(wrapped); // its remaining effects (the embedding lease rows) must not run during the next scenario's read-back window
    }
    /** Alice and Bob exist and are linked. A link write between them copies both pages and the links between the two; a put of Alice copies only Alice. */
    const linked = async () => { await fresh(); await primary().putPage('people/bob-example', page('Bob Example')); await primary().addLink('people/alice-example', 'people/bob-example', 'knows', 'knows'); };
    const linkAlice = (wrapped: BrainEngine) => wrapped.addLink('people/alice-example', 'people/bob-example', 'member_of', 'member_of');
    const putAlice = (wrapped: BrainEngine, more?: (tx: BrainEngine, written: { id: number }) => Promise<unknown>) => wrapped.transaction(async (tx) => { const written = await tx.putPage('people/alice-example', page('Alice Renamed')); await more?.(tx, written as { id: number }); });
    const linkSamples = (inbox: WriteEvent[]) => sampled(inbox, 'addLink').filter((e) => (e.args as unknown[] | undefined)?.[3] === 'member_of');

    test('(i) a write by another call in this process to a copied row (the other page of a link write) marks the sample moved', async () => {
      await linked();
      const { inbox, wrapped } = prod();
      await cleanPutPage(wrapped, inbox);
      const hook = between(() => wrapped.putPage('people/bob-example', page('Bob Edited By Another Call')));
      try { await linkAlice(wrapped); await until(() => linkSamples(inbox).length >= 1); } finally { hook.restore(); }
      expect(Boolean(linkSamples(inbox)[0]!.moved)).toBe(true);
    }, 120_000);

    test('(ii) a different transaction changing the page between a root putPage\'s commit and the read-back fails the revision check; the same page with tags written after it in a transaction is booked in_transaction and never read back', async () => {
      await linked();
      const { inbox, wrapped } = prod();
      await cleanPutPage(wrapped, inbox);
      const edit = () => primary().transaction(async (tx) => { await tx.executeRaw("UPDATE pages SET title = title || ' (edited elsewhere)', knowledge_revision = gen_random_uuid() WHERE slug = 'people/alice-example'"); });
      let hook = between(edit);
      try { await wrapped.putPage('people/alice-example', page('Alice Renamed')); await until(() => ofPage(inbox, 'people/alice-example').length >= 1); } finally { hook.restore(); }
      expect(Boolean(ofPage(inbox, 'people/alice-example')[0]!.moved)).toBe(true);
      // Master read the tagged transaction back after its commit and marked it moved; write sampling is now off inside transactions (ruling 0055 C).
      hook = between(edit);
      const seen = putEvents(inbox).length;
      try { await putAlice(wrapped, (tx, written) => tx.addPageTagsById(written.id, ['alpha'])); await until(() => putEvents(inbox).length > seen); } finally { hook.restore(); }
      const tagged = putEvents(inbox)[seen]!; // a booking carries no slug: the only page write since `seen`
      expect([tagged.outcome, tagged.reason, tagged.pre, tagged.moved]).toEqual(['uncomparable', 'in_transaction', undefined, undefined]);
    }, 120_000);

    test('(iii) a concurrent write to a target page\'s links outside the footprint (another link between the two pages) marks it moved', async () => {
      await linked();
      const { inbox, wrapped } = prod();
      await cleanPutPage(wrapped, inbox);
      const hook = between(() => primary().addLink('people/alice-example', 'people/bob-example', 'mentions', 'mentions'));
      try { await linkAlice(wrapped); await until(() => linkSamples(inbox).length >= 1); } finally { hook.restore(); }
      expect(Boolean(linkSamples(inbox)[0]!.moved)).toBe(true);
    }, 120_000);

    test('(iv) a write from another process to a copied row during the window marks the sample moved: the fence catches it, the counter cannot', async () => {
      await linked();
      const { inbox, wrapped } = prod();
      await cleanPutPage(wrapped, inbox);
      const hook = between(() => otherProcessWrite("UPDATE pages SET title = 'Bob Edited By Another Process' WHERE slug = $1", ['people/bob-example']));
      try { await linkAlice(wrapped); await until(() => linkSamples(inbox).length >= 1); } finally { hook.restore(); }
      expect(Boolean(linkSamples(inbox)[0]!.moved)).toBe(true);
      const [title] = await primary().executeRaw<{ title: string }>("SELECT title FROM pages WHERE slug = 'people/bob-example'");
      expect(title!.title).toBe('Bob Edited By Another Process'); // the other process really wrote it
      const quiet = prod();
      await quiet.wrapped.addLink('people/alice-example', 'people/bob-example', 'founded', 'cofounder_of');
      await until(() => sampled(quiet.inbox, 'addLink').length >= 1);
      expect(Boolean(sampled(quiet.inbox, 'addLink')[0]!.moved)).toBe(false); // the same wiring with no writer beside it is clean
    }, 120_000);

    // Named residual (ruling 0055 C): master's case was an in-transaction putPage, caught by the pre-commit pin. At the root nothing pins the page, so only this
    // process's counter sees a stamp that leaves the revision alone; a stamp from another process (or an unwrapped engine) in the window is not caught, as on master's root path.
    test('a contextual-retrieval stamp written by another call in this process to the target page after a root putPage\'s commit and before the read-back marks the sample moved: it changes a compared column but not the revision', async () => {
      await linked();
      const { inbox, wrapped } = prod();
      await cleanPutPage(wrapped, inbox);
      const hook = between(() => wrapped.updatePageContextualRetrievalState('people/alice-example', 'default', 'title', 'generation-after-commit'));
      try { await wrapped.putPage('people/alice-example', page('Alice Renamed')); await until(() => ofPage(inbox, 'people/alice-example').length >= 1); } finally { hook.restore(); }
      expect(Boolean(ofPage(inbox, 'people/alice-example')[0]!.moved)).toBe(true);
    }, 120_000);

    test('a transaction never waits behind another writer queued on the page row for the sampler: the save commits within the bound and its write is booked in_transaction', async () => {
      await linked();
      const { inbox, wrapped } = prod();
      let other: Promise<unknown> | undefined; const started = Date.now();
      await putAlice(wrapped, async () => {
        other = primary().executeRaw("UPDATE pages SET title = title || ' (queued)' WHERE slug = 'people/alice-example'"); // waits for the transaction's own row lock until it commits
        await new Promise((r) => setTimeout(r, 300));
      });
      expect(Date.now() - started).toBeLessThan(2_000); // no sampler read (master: a pin with a 2 s statement timeout) queued behind it, nor did the commit
      await other;
      await until(() => putEvents(inbox).length >= 1);
      expect(putEvents(inbox).map((e) => [e.outcome, e.reason])).toEqual([['uncomparable', 'in_transaction']]);
    }, 60_000);

    test('the page row stays locked by the transaction\'s own putPage until it commits: another transaction\'s update of it waits, so the revision read just before the commit is the transaction\'s own', async () => {
      await fresh();
      let waited = false; let other: Promise<unknown> | undefined;
      await primary().transaction(async (tx) => {
        await tx.putPage('people/alice-example', page('Alice Locked'));
        other = primary().executeRaw("UPDATE pages SET title = title || ' x' WHERE slug = 'people/alice-example'").then(() => { waited = true; });
        await new Promise((r) => setTimeout(r, 400));
        expect(waited).toBe(false);
      });
      await other; expect(waited).toBe(true);
    }, 60_000);
  });

  describe('the links effect\'s addLinksBatch after a remote put_page, wired as production wires it', () => {
    const kit = fenceKit(ctx);
    const linkSamples = (inbox: WriteEvent[]) => inbox.filter((e) => e.op === 'addLinksBatch'); // a booking too, not only full samples
    /**
     * Runs `act` once just before the read-back of the effect's link write: the read-back is one read-only transaction on the primary (boundedReadBack), so `act` runs before the
     * first one that starts once the effect's link from `from` is committed: after the effect committed, before the write counter is read again.
     */
    function inLinkReadBack(act: () => Promise<unknown>, from = 'notes/mentions-alice'): { fired: () => boolean; restore: () => void } {
      const realTransaction = primary().transaction as (...a: Parameters<BrainEngine['transaction']>) => ReturnType<BrainEngine['transaction']>; let once = true;
      const linked = async () => (await primary().executeRaw(`SELECT 1 FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id WHERE f.slug = $1 AND t.slug = 'people/alice-example'`, [from])).length > 0;
      const hook = spyOn(primary(), 'transaction').mockImplementation((async function (this: unknown, ...args: Parameters<BrainEngine['transaction']>) { if (once && this === primary() && (args[1] as { readOnly?: boolean } | undefined)?.readOnly && await linked()) { once = false; await act(); } return realTransaction.apply(this, args); }) as never);
      return { fired: () => !once, restore: () => hook.mockRestore() };
    }
    const mention = (wrapped: BrainEngine, slug = 'notes/mentions-alice') => operationsByName.put_page.handler(opCtx(wrapped), { slug, content: '---\ntitle: Mentions Alice\ntype: note\n---\nThis note mentions [[people/alice-example]].\n' });

    test('the effect\'s addLinksBatch runs in the effect\'s own transaction, so it is booked in_transaction at its call, no read-back runs, and its link commits (master read it back and needed the fence and counter rules below it)', async () => {
      // Master also had a test that a write by another call to the effect's own link in the read-back window marked it moved. With write sampling off
      // inside transactions (ruling 0055 C) that window no longer exists, so that test is gone with it.
      await fresh();
      const { follower, inbox, wrapped } = prod();
      const hook = inLinkReadBack(async () => undefined);
      try { await mention(wrapped); await until(() => linkSamples(inbox).length >= 1); } finally { hook.restore(); await disposePersistenceConsumer(wrapped); }
      expect(hook.fired()).toBe(false); // no read-only read-back transaction ran after the link committed
      const [event] = linkSamples(inbox);
      expect([event!.outcome, event!.reason, event!.pre, event!.args]).toEqual(['uncomparable', 'in_transaction', undefined, undefined]);
      expect((await primary().getLinks('notes/mentions-alice')).map((l) => l.to_slug)).toEqual(['people/alice-example']);
      await follower.settle();
      if (ctx.addon) {
        const counts = await kit.replay(linkSamples(inbox));
        expect([counts.comparable, counts.uncomparable, counts.uncomparable_by_reason.in_transaction, counts.unexplained_difference]).toEqual([0, 1, 1, 0]);
      }
    }, 120_000);
  });
}
