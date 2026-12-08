/**
 * Managed failback through the real swap and the real Rust store (src/core/engine-swap/failback.ts, managed-failback.ts,
 * rust/crates/gbrain-store/src/carry.rs `carryManagedExport`) on a PGLite primary: a managed brain swaps to the Rust engine,
 * takes writes through the Rust engine's writer coordinator, and fails back with the managed rows.
 *
 * Authoring gate (docs/TESTING.md): (1) protects a managed brain coming back from the Rust engine: the rows the Rust
 * engine wrote reach the old primary, the old primary reads as managed at the Rust engine's mode epoch, a stopped copy
 * finishes on a rerun, a switched-off managed switch refuses, and the Rust store is read only. (2) Fails when failback
 * writes the primary outside the writer guard (the content copy stops with `writer_coordinator_required`), when a
 * managed relation is left behind, when a rerun after a stop does not end equal, when the switch is off and failback
 * runs anyway, or when the export changes the Rust store. (3) test/engine-swap-managed-failback*.test.ts cover the copy
 * against a stand-in export; nothing else runs the export of the real store. (4) Seams: as in
 * engine-swap-managed-carry-run.serial.test.ts (in-process shadow child, injected route probe).
 * Needs the addon `bun run rust:build` writes; skips without it (GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes it an error).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { planFailback, runFailback, verifyFailback, type FailbackDeps } from '../src/core/engine-swap/failback.ts';
import { readSwapRecord } from '../src/core/engine-swap/record.ts';
import { primaryFenced } from '../src/core/engine-swap/fence.ts';
import { MANAGED_FAILBACK_RELATIONS } from '../src/core/engine-swap/failback-read.ts';
import { readGraduationRow } from '../src/core/persistence/graduation-schema.ts';
import { readManagedMode } from '../src/core/persistence/managed-mode.ts';
import { engineManagedExport } from '../src/core/rust-engine/managed-export-op.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { submissionAuthority } from '../src/core/persistence/authority.ts';
import { admitWrite } from '../src/core/persistence/journal.ts';
import { cancelWriteRequest } from '../src/core/persistence/control.ts';
import { carry, configEngine, HAVE_ADDON, inHome, managedRows, open, runManaged, WT, type World } from './helpers/managed-carry-run.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { withFailbackWrite } from '../src/core/engine-swap/managed-failback.ts';

// The addon guard in this file, where the addon job's census reads it (scripts/trunk/addon-job-census.ts): with
// GBRAIN_TEST_RUST_ADDON_REQUIRED=1 a missing addon is an error, not a skip.
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error('GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but the Rust addon is not built; run bun run rust:build');

const HEARTBEAT_WORKTREE = WT(4);

/** The managed swap of a brain whose host owns one worktree, then the writes a managed Rust brain takes through its writer coordinator. */
async function swappedAndWritten(): Promise<World & { failback: FailbackDeps }> {
  const w = await open({ managedSwapEnv: '1' });
  await managedRows(w.primary);
  await w.primary.executeRaw(`INSERT INTO persistence_worktrees (id, owner_host_id, state) VALUES ($1::uuid, $2::uuid, 'active')`, [HEARTBEAT_WORKTREE, w.deps.hostId]);
  expect(await runManaged(w)).toBeNull();
  const rust = w.rig.rust;
  const edit = { type: 'note' as const, title: 'Late', compiled_truth: 'Edited on the Rust engine.', timeline: '' };
  await coordinated(rust, tx => tx.putPage('notes/late-example', edit));
  await coordinated(rust, tx => tx.putPage('notes/rust-only-example', { type: 'note', title: 'Rust only', compiled_truth: 'Made on the Rust engine.', timeline: '' }));
  await (rust as unknown as { stampWorktreeHeartbeats(hostId: string): Promise<void> }).stampWorktreeHeartbeats(w.deps.hostId!);
  const failback: FailbackDeps = {
    primary: w.primary, rust, recordPath: w.deps.recordPath, brainKey: 'pglite-test', runDir: join(w.home, '.gbrain', 'engine-swap', 'pglite-test'),
    writers: async () => null,
    prober: async () => ({ effective_engine: 'pglite', database_path: w.dbPath, ok: true }),
    managedExport: (relation, after, limit) => engineManagedExport(rust, relation, after, limit),
    hostId: w.deps.hostId, managedSwitchEnv: '1',
  };
  return Object.assign(w, { failback });
}

/** One write transaction of the Rust engine under the write context a coordinated writer declares. */
function coordinated<T>(rust: BrainEngine, fn: (tx: BrainEngine) => Promise<T>): Promise<T> {
  return rust.transaction(async tx => {
    await tx.setWriteContext({ sourceIds: ['default'], requestId: null, principalKind: 'local_cli', principalId: 'failback-run-test', tier: '', origin: '' });
    return fn(tx);
  });
}

/** Every managed relation of the Rust store as the export serves it, in one text. */
async function exported(rust: BrainEngine): Promise<string> {
  const out: Record<string, unknown[]> = {};
  for (const relation of MANAGED_FAILBACK_RELATIONS) {
    const rows: unknown[] = [];
    for (let after: string | null = null; ;) {
      const page = await engineManagedExport(rust, relation, after, 100);
      rows.push(...page.rows);
      if (!page.next) break;
      after = page.next;
    }
    out[relation] = rows;
  }
  return JSON.stringify(out);
}

const JOURNAL_REQUEST = 'c0000000-0000-4000-8000-00000000f0b1';

/**
 * One request through the Rust store's own journal: admitted (the request row and its counter reservation) for the
 * page made on the Rust engine, under that page's Rust id, then cancelled through the store (terminal, no effects
 * left, so the store stays drained). Failback must carry it with the page's id on the old primary.
 */
async function journalRequest(rust: BrainEngine): Promise<void> {
  await registerLocalWriter(rust, 'cli');
  const source = (await rust.readSourceMembership('default'))!;
  const ctx = { engine: rust, config: { engine: rust.kind }, remote: false, dryRun: false, sourceId: 'default', logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
  const slug = 'notes/rust-only-example';
  const pageId = (await rust.getPage(slug))!.id;
  const authority = await submissionAuthority(ctx, 'put_page', 'default', source.incarnation, slug);
  await admitWrite(rust, { principal: authority.principal, authority, operation: 'put_page', sourceId: 'default', sourceIncarnation: source.incarnation,
    slug, pageId, requestId: JOURNAL_REQUEST, callerIntent: { body: 'x' }, intent: { body: 'x' } });
  expect((await cancelWriteRequest(rust, authority.principal, JOURNAL_REQUEST))!.state).toBe('cancelled');
  const [row] = (await engineManagedExport(rust, 'persistence_requests', null, 1000)).rows.filter(r => r.request_id === JOURNAL_REQUEST);
  expect(String(row!.page_id)).toBe(String(pageId));
}

const heartbeat = async (engine: BrainEngine): Promise<string | null> =>
  (await engine.executeRaw<{ h: string | null }>(`SELECT heartbeat_at::text AS h FROM persistence_worktrees WHERE id = $1::uuid`, [HEARTBEAT_WORKTREE]))[0]!.h;

(HAVE_ADDON ? describe : describe.skip)('a managed brain fails back from the real Rust engine on PGLite', () => {
  beforeEach(() => { carry.world = null; });
  afterEach(async () => {
    if (carry.world) { await carry.world.rig.close().catch(() => undefined); await carry.world.primary.disconnect().catch(() => undefined); }
    for (const dir of carry.dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  test('D: a real historical journal request does not attach to a page recreated under the same slug', async () => {
    const w = carry.world = await swappedAndWritten();
    await journalRequest(w.rig.rust);
    const slug = 'notes/rust-only-example';
    const original = (await w.rig.rust.getPage(slug))!.id;
    await coordinated(w.rig.rust, tx => tx.deletePage(slug));
    await coordinated(w.rig.rust, tx => tx.putPage(slug, { type: 'note', title: 'Replacement', compiled_truth: 'A different page.', timeline: '' }));
    const replacement = (await w.rig.rust.getPage(slug))!.id;
    expect(replacement).not.toBe(original);
    const plan = await inHome(w, () => planFailback(w.failback));
    expect(plan.managed!.losses.request_page_id_cleared).toBeGreaterThan(0);
    await inHome(w, () => runFailback(w.failback, plan.plan_hash));
    const rows = await w.primary.executeRaw<{ page_id: number | null }>('SELECT page_id FROM persistence_requests WHERE request_id = $1::uuid', [JOURNAL_REQUEST]);
    expect(rows[0]!.page_id).toBeNull();
  }, 240_000);

  test('E: the real Rust store refuses a non-owner before content reads, then the owner sees complete content', async () => {
    const w = carry.world = await swappedAndWritten();
    const record = readSwapRecord(w.failback.recordPath)!;
    await withFailbackWrite(w.primary, record.run_id, ['default'], tx => tx.putPage('notes/owner-only-old', { type: 'note', title: 'Private old page', compiled_truth: 'Owner-only evidence.', timeline: '' }));
    await expect(withCallerAccess({ owner: false, identity: ['member:other-example'] }, () => planFailback(w.failback))).rejects.toMatchObject({ code: 'permission_denied' });
    const plan = await inHome(w, () => planFailback(w.failback));
    expect(plan.pages.added).toBeGreaterThan(0);
    expect(plan.pages.removed).toBe(1);
    expect(plan.managed).toBeDefined();
  }, 240_000);

  test('A: the durable Rust fence blocks an already-open writer through the authority handoff', async () => {
    const w = carry.world = await swappedAndWritten();
    const plan = await inHome(w, () => planFailback(w.failback));
    let blocked = false;
    w.failback.progress = line => {
      if (line === 'engine failback: planned') {
        w.failback.beforeVerify = async () => {
          try { await coordinated(w.rig.rust, tx => tx.putPage('notes/must-not-write', { type: 'note', title: 'Late writer', compiled_truth: 'Unconfirmed.', timeline: '' })); }
          catch { blocked = true; }
        };
      }
    };
    await inHome(w, () => runFailback(w.failback, plan.plan_hash));
    expect(blocked).toBe(true);
    expect(await w.rig.rust.getPage('notes/must-not-write')).toBeNull();
    await expect(coordinated(w.rig.rust, tx => tx.deletePage('notes/rust-only-example'))).rejects.toThrow();
  }, 240_000);

  test('the Rust engine\'s page edits, new page and worktree heartbeat reach the old primary, which reads as managed again; the Rust store is not changed', async () => {
    const w = await swappedAndWritten();
    await inHome(w, () => journalRequest(w.rig.rust));
    const before = await exported(w.rig.rust);
    const beat = await heartbeat(w.primary);
    const plan = await inHome(w, () => planFailback(w.failback));
    expect(plan.managed!.carried).toEqual([...MANAGED_FAILBACK_RELATIONS]);
    // The request's page is live on the Rust engine, so the plan keeps its page id (it is not counted cleared).
    expect(plan.managed!.losses.request_page_id_cleared ?? 0).toBe(0);
    const back = await inHome(w, () => runFailback(w.failback, plan.plan_hash));
    expect(back.failback!.state).toBe('succeeded');
    expect((await verifyFailback(w.rig.rust, w.primary)).mismatches).toEqual([]);
    expect((await w.primary.getPage('notes/late-example'))!.compiled_truth).toBe('Edited on the Rust engine.');
    expect((await w.primary.getPage('notes/rust-only-example'))!.title).toBe('Rust only');
    // The journal request reached the old primary under the page's id there.
    const [carried] = await w.primary.executeRaw<{ page_id: number | null; state: string }>('SELECT page_id, state FROM persistence_requests WHERE request_id = $1::uuid', [JOURNAL_REQUEST]);
    expect(carried).toEqual({ page_id: (await w.primary.getPage('notes/rust-only-example'))!.id, state: 'cancelled' });
    expect(await heartbeat(w.primary)).not.toBe(beat);
    expect(await readManagedMode(w.primary)).toBe(true);
    const [mode] = await w.primary.executeRaw<{ e: string }>('SELECT mode_epoch::text AS e FROM persistence_brain WHERE singleton = 1');
    const rustMode = (await engineManagedExport(w.rig.rust, 'persistence_brain', null, 10)).rows[0]!;
    expect(mode!.e).toBe(rustMode.mode_epoch as string);
    expect(configEngine(w)).toBe('pglite');
    expect((await readGraduationRow(w.primary))!.state).toBe('rolled_back');
    expect(await primaryFenced(w.primary, back.run_id)).toBe(false);
    // The export only reads: the Rust store holds what it held before the failback.
    expect(await exported(w.rig.rust)).toBe(before);
  }, 300_000);

  test('a stop inside the managed copy is finished by a rerun', async () => {
    const w = await swappedAndWritten();
    let armed = true;
    const stopAt = (line: string): FailbackDeps => ({ ...w.failback, progress: l => { if (armed && l === line) { armed = false; throw new Error('stopped'); } } });
    const first = await inHome(w, () => planFailback(stopAt('engine failback: managed persistence_requests copied')));
    await expect(inHome(w, () => runFailback(stopAt('engine failback: managed persistence_requests copied'), first.plan_hash))).rejects.toThrow();
    expect(armed).toBe(false);
    expect(configEngine(w)).toBe('rust');
    expect(await primaryFenced(w.primary, readSwapRecord(w.failback.recordPath)!.run_id)).toBe(true);
    const again = await inHome(w, () => planFailback(w.failback));
    const done = await inHome(w, () => runFailback(w.failback, again.plan_hash));
    expect(done.failback!.state).toBe('succeeded');
    expect((await verifyFailback(w.rig.rust, w.primary)).mismatches).toEqual([]);
    expect(await readManagedMode(w.primary)).toBe(true);
  }, 300_000);

  test('a stop after the switch is finished by --resume', async () => {
    const w = await swappedAndWritten();
    let armed = true;
    const stop: FailbackDeps = { ...w.failback, progress: l => { if (armed && l === 'engine failback: switched') { armed = false; throw new Error('stopped'); } } };
    const plan = await inHome(w, () => planFailback(stop));
    await expect(inHome(w, () => runFailback(stop, plan.plan_hash))).rejects.toThrow();
    const stopped = readSwapRecord(w.failback.recordPath)!;
    expect(stopped.failback!.state).toBe('switched');
    expect(configEngine(w)).toBe('pglite');
    const done = await inHome(w, () => runFailback(w.failback, stopped.failback!.plan_hash));
    expect(done.failback!.state).toBe('succeeded');
    expect(await primaryFenced(w.primary, done.run_id)).toBe(false);
    expect(await readManagedMode(w.primary)).toBe(true);
  }, 300_000);

  test('with the managed switch off, failback refuses at the plan and the run, and writes nothing', async () => {
    const w = await swappedAndWritten();
    const off: FailbackDeps = { ...w.failback, managedSwitchEnv: undefined };
    const pages = await w.primary.executeRaw('SELECT count(*)::int AS n FROM pages');
    await expect(inHome(w, () => planFailback(off))).rejects.toThrow(/managed_storage|Failback is refused/);
    await expect(inHome(w, () => runFailback(off, 'anyhash'))).rejects.toThrow(/managed_storage|Failback is refused/);
    expect(readSwapRecord(w.failback.recordPath)!.failback).toBeUndefined();
    expect(await w.primary.executeRaw('SELECT count(*)::int AS n FROM pages')).toEqual(pages);
    expect(configEngine(w)).toBe('rust');
  }, 300_000);
});
