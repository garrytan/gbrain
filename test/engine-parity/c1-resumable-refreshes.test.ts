/**
 * C1 census item 6 (worktree-refresh.ts:1243): the owner's topology scan lists interrupted refreshes through a typed
 * member, so a Rust brain answers the scan instead of refusing it on every consumer tick.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: listResumableRefreshes(hostId, budgetMs) returns the refreshes in draining, fenced, merged or syncing
 *    state on worktrees `hostId` owns. A syncing row is listed only once no member source still sits at the old head
 *    (or has no commit), or once it has not moved for `budgetMs`. Each row carries `stale` (not moved for `budgetMs`).
 *    Syncing rows come last, then oldest first, at most 16. PGLite and Postgres send the statement resumeWorktreeRefreshes
 *    sent, byte for byte (engine-sql/persistence-owner-scans.ts RESUMABLE_REFRESHES_SQL, pinned below by sha256); the
 *    Rust store answers it from its own refresh read (`resumable`). resumeWorktreeRefreshes reads it with the engine's
 *    own host id.
 *  - Regression: resumeWorktreeRefreshes sent the scan through executeRaw, which a Rust brain refuses (raw_sql), so the
 *    consumer's topology scan (topology-recovery.ts) failed on every tick, even with nothing to resume.
 *  - Why existing coverage misses it: the refresh recovery tests run on PGLite and Postgres only, and the crate test
 *    (owner_scans.rs) reads the store without the TypeScript adapter.
 *  - Seam: none. Real engines; worktrees and refreshes through the typed fixtures (persistence-fixtures.ts). The SQL
 *    arms move a refresh to syncing with one UPDATE, the Rust arm with its store's refresh transition.
 *
 * Named limits: with a listed row, the scan reads this host's checkout of the worktree through the topology store
 * (cloneHostBindingPath, the same statement hostRoot sent), which a Rust brain refuses with managed_persistence; refresh
 * rows exist only on a managed brain, which a Rust brain cannot activate yet. Once a syncing row is listed, resumeWorktreeRefreshes reads its member sources' last commits with a
 * second raw statement (worktree-refresh.ts, `SELECT last_commit FROM sources WHERE id=ANY`), which a Rust brain still
 * refuses. The typed listSourceLastCommits orders by `id COLLATE "C"`, so routing it would change the SQL text.
 */
import { expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../../src/core/engine.ts';
import { RustEngine } from '../../src/core/rust-engine.ts';
import { RESUMABLE_REFRESHES_SQL } from '../../src/core/engine-sql/persistence-owner-scans.ts';
import { resumeWorktreeRefreshes } from '../../src/core/persistence/worktree-refresh.ts';
import { hostIdFor, setEngineHostId } from '../../src/core/persistence/identity.ts';
import { parityArms } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { seedDrainingRefresh, seedWorktree } from './persistence-fixtures.ts';
import { testBackends } from '../helpers/test-backends.ts';

const HOST = 'c1000000-0000-4000-8000-00000000e001';
const OTHER = 'c1000000-0000-4000-8000-00000000e002';
const { arms, resetArm, parityTest } = parityArms(testBackends());

async function toSyncing(engine: BrainEngine, backend: string, id: string): Promise<void> {
  if (backend === 'rust') {
    const moved = await (engine as RustEngine).openStore('syncing refresh test fixture').brain.refreshWrite({ kind: 'transition', id, from: ['draining'], to: 'syncing', outcome: {}, terminal: false });
    expect(moved).toBe(true);
    return;
  }
  await engine.executeRaw(`UPDATE persistence_worktree_refreshes SET state='syncing', updated_at=now() WHERE id=$1::uuid`, [id]);
}

const kind = (value: unknown) => value === null ? 'null' : value instanceof Date ? 'date' : typeof value;

test('the resumable refresh statement is the one resumeWorktreeRefreshes sent', () => {
  expect(createHash('sha256').update(RESUMABLE_REFRESHES_SQL).digest('hex').slice(0, 16)).toBe('7c98c696d7fc2d02');
});

parityTest('the resumable refresh scan lists owned interrupted refreshes, syncing last, on every engine', {
  methods: ['listResumableRefreshes'],
}, async (engine, backend) => {
  const empty = await engine.listResumableRefreshes(HOST, 3_600_000);
  const owned = await seedWorktree(engine, HOST);
  const ownedSyncing = await seedWorktree(engine, HOST);
  const foreign = await seedWorktree(engine, OTHER);
  const names = new Map<string, string>();
  names.set(await seedDrainingRefresh(engine, owned, ['default']), 'owned-draining');
  await Bun.sleep(5);
  const syncing = await seedDrainingRefresh(engine, ownedSyncing, ['default']);
  names.set(syncing, 'owned-syncing');
  await toSyncing(engine, backend, syncing);
  names.set(await seedDrainingRefresh(engine, foreign, ['default']), 'foreign-draining');
  const shape = (rows: Record<string, unknown>[]) => rows.map(row => ({ name: names.get(String(row.id)) ?? String(row.id), state: row.state,
    stale: row.stale, created_at: kind(row.created_at), updated_at: kind(row.updated_at), source_ids: row.source_ids }));
  // The default source has no commit yet, so the syncing row's member still lags: listed only once the budget passes.
  const fresh = shape(await engine.listResumableRefreshes(HOST, 3_600_000));
  await Bun.sleep(20);
  const stale = shape(await engine.listResumableRefreshes(HOST, 1));
  const other = shape(await engine.listResumableRefreshes(OTHER, 3_600_000));
  const row = (name: string, state: string, staleNow: boolean) => ({ name, state, stale: staleNow, created_at: 'date', updated_at: 'date', source_ids: ['default'] });
  const answers = { empty, fresh, stale, other };
  expect(answers).toEqual({
    empty: [],
    fresh: [row('owned-draining', 'draining', false)],
    stale: [row('owned-draining', 'draining', true), row('owned-syncing', 'syncing', true)],
    other: [row('foreign-draining', 'draining', false)],
  });
  return answers;
});

test('the owner topology scan reads with the engine own host id and resumes nothing it cannot reach, on every engine', async () => {
  const ran: string[] = [];
  const outcomes: Array<{ backend: string; outcome: unknown }> = [];
  for (const arm of arms()) {
    await resetArm(arm);
    const engine = arm.engine;
    setEngineHostId(engine, HOST);
    const scan = spyOn(engine, 'listResumableRefreshes');
    let error: unknown = null;
    let nothing: number | null = null;
    let unbound: number | null = null;
    try {
      nothing = await resumeWorktreeRefreshes(engine);
      // A draining refresh on an owned worktree with no host binding here: listed, then skipped (no root on this host).
      await seedDrainingRefresh(engine, await seedWorktree(engine, HOST), ['default']);
      unbound = await resumeWorktreeRefreshes(engine);
    } catch (caught) {
      error = { code: (caught as { code?: unknown }).code ?? null, message: (caught as Error).message };
    }
    const asked = scan.mock.calls.map(call => [call[0]]);
    scan.mockRestore();
    ran.push(arm.backend);
    outcomes.push({ backend: arm.backend, outcome: { error, nothing, unbound, asked, processDiffers: hostIdFor() !== HOST } });
  }
  expect(ran).toEqual(arms().map(arm => arm.backend));
  expect(ran.includes('rust')).toBe(rustArmRequested());
  // With a listed row, the scan asks the topology store for this host's checkout of the worktree. A Rust brain answers
  // that with its own labelled refusal (it holds no managed persistence yet, and refresh rows exist only on a managed
  // brain), never raw_sql: named limit.
  const refused = { code: 'engine_capability_missing', message: "This brain's engine does not support cloneHostBindingPath yet (it needs the managed_persistence capability), so nothing ran." };
  expect(outcomes).toEqual(ran.map(backend => ({ backend, outcome: backend === 'rust'
    ? { error: refused, nothing: 0, unbound: null, asked: [[HOST], [HOST]], processDiffers: true }
    : { error: null, nothing: 0, unbound: 0, asked: [[HOST], [HOST]], processDiffers: true } })));
}, 60_000);
