/**
 * #14006: a `gbrain sources refresh` that meets another sync of one of its sources.
 *
 * Protects: the refresh completes with that source deferred, so saves to the checkout's sources are admitted at once; the
 * upstream page and a page saved meanwhile both survive the source's next sync; a resumed orphan behaves the same.
 * Regression it catches: the run ending with its row `syncing`, which refused every save to the worktree with
 * `worktree_refreshing` and read as a refresh whose process had died.
 * Seam: the other sync is this process holding the real drain lease until the test releases it.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GBrainConfig } from '../src/core/config.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { withDrainLease } from '../src/core/persistence/sync-lease.ts';
import type { SyncResult } from '../src/commands/sync.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { refreshWorktree } from '../src/core/persistence/worktree-refresh.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { page, withRefreshFixture, type RefreshFixture } from './helpers/worktree-refresh-fixture.ts';

const dir = mkdtempSync(join(tmpdir(), 'gbrain-refresh-lease-'));
const cases: Array<{ engine: BrainEngine; close: () => Promise<void> }> = [];
beforeAll(async () => {
  for (const backend of testBackends()) {
    if (backend === 'postgres') { const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!); cases.push({ engine: pg.engine, close: pg.close }); continue; }
    const engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite', database_path: join(dir, 'brain.pglite') } as GBrainConfig); await engine.initSchema();
    cases.push({ engine, close: () => engine.disconnect() });
  }
}, 120_000);
afterAll(async () => {
  for (const item of cases) { await disposePersistenceConsumer(item.engine); await item.close(); }
  rmSync(dir, { recursive: true, force: true });
});

const gate = () => { let open!: () => void; const passed = new Promise<void>(resolve => { open = resolve; }); return { open, passed }; };
const bodies = async (f: RefreshFixture) => Object.fromEntries((await f.engine.executeRaw<{ slug: string; body: string }>(
  'SELECT slug,compiled_truth AS body FROM pages WHERE source_id=$1 AND deleted_at IS NULL ORDER BY slug', [f.alpha])).map(row => [row.slug, row.body.trim()]));
const sync = (f: RefreshFixture) => performManagedSync(f.engine, { sourceId: f.alpha, noPull: true, noEmbed: true });
const saved = async (f: RefreshFixture, sourceId: string, slug: string, body: string) => expect(await f.put(sourceId, slug, page(slug, body))).not.toHaveProperty('error');

/** While `other` holds alpha's drain lease: refresh onto a new upstream commit, then save to both sources. */
async function refreshAndSave(f: RefreshFixture, target: string) {
  const result = await refreshWorktree(f.engine, f.alpha);
  expect(result).toMatchObject({ status: 'sync_deferred', target_head: target, next: `gbrain sources refresh ${f.alpha}` });
  expect(await f.refreshRows()).toMatchObject([{ state: 'completed', outcome: { sync_deferred: [f.alpha] } }]);
  // The command it names says the same while the source is still behind.
  expect(await refreshWorktree(f.engine, f.alpha)).toMatchObject({ status: 'sync_deferred', target_head: target, next: `gbrain sources refresh ${f.alpha}` });
  await saved(f, f.beta, 'notes/meanwhile', 'Saved to the other source.');
  await saved(f, f.alpha, 'notes/meanwhile', 'Saved to the lagging source.');
}

test('#14006: a refresh that meets another sync completes, and saves are admitted while that sync still runs', async () => {
  for (const { engine } of cases) await withRefreshFixture(engine, async f => {
    const target = f.push('alpha/two.md', page('Alpha two', 'Upstream two.'));
    const taken = gate(), release = gate();
    const other = withDrainLease(engine, f.alpha, { holder: { kind: 'cycle', id: null }, remote: false }, async () => { taken.open(); await release.passed; return { status: 'up_to_date' } as SyncResult; });
    try { await taken.passed; await refreshAndSave(f, target); } finally { release.open(); await other; }
    await sync(f);
    expect(await bodies(f)).toEqual({ one: 'The first alpha observation.', two: 'Upstream two.', 'notes/meanwhile': 'Saved to the lagging source.' });
  });
}, 240_000);

test('#14006: a pass that read the old checkout finishes after the refresh, and the next sync still imports the upstream commit', async () => {
  for (const { engine } of cases) await withRefreshFixture(engine, async f => {
    f.push('alpha/one.md', page('Alpha one', 'The first alpha observation, edited upstream.'));
    const target = f.push('alpha/two.md', page('Alpha two', 'Upstream two.'));
    const paused = gate(), release = gate();
    installFaultHook(async (point, detail) => { if (point === 'sync:level_read' && detail.sourceId === f.alpha) { paused.open(); await release.passed; } });
    const pass = withDrainLease(engine, f.alpha, { holder: { kind: 'cycle', id: null }, remote: false }, () => sync(f));
    try { await paused.passed; await refreshAndSave(f, target); } finally { installFaultHook(undefined); release.open(); await pass; }
    await sync(f);
    expect(await bodies(f)).toEqual({ one: 'The first alpha observation, edited upstream.', two: 'Upstream two.', 'notes/meanwhile': 'Saved to the lagging source.' });
  });
}, 240_000);
