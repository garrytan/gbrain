/**
 * A save never waits for its source to be imported. `gbrain sources refresh` holds saves only while it moves the checkout;
 * once the merge is recorded (`syncing`) they land at once, beside the import of what the merge brought in. Saves that waited
 * for the merge land then too, a page the merge changed is never overwritten, and an interrupted refresh whose checkout can't
 * be verified holds saves again. On PGLite and Postgres, from a remote caller.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { _setRefreshFenceWaitForTests } from '../src/core/persistence/admission-retry.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { getWriteRequestById } from '../src/core/persistence/journal.ts';
import type { WriteRequest } from '../src/core/persistence/model.ts';
import { _resetRefreshBarrierCacheForTests } from '../src/core/persistence/refresh-barrier.ts';
import { disposePersistenceConsumer, waitForWrite } from '../src/core/persistence/service.ts';
import { resetWriteSwitches } from '../src/core/persistence/switches.ts';
import { activeWorktreeRefreshes, refreshWorktree, type RefreshBoundary } from '../src/core/persistence/worktree-refresh.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { git, page, withRefreshFixture, type RefreshFixture } from './helpers/worktree-refresh-fixture.ts';

const backends = testBackends();
const engines: BrainEngine[] = [];
let closePostgres: (() => Promise<void>) | undefined;
beforeAll(async () => {
  if (backends.includes('pglite')) {
    const engine = new PGLiteEngine();
    await engine.connect({}); await engine.initSchema(); engines.push(engine);
  }
  if (backends.includes('postgres')) {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    engines.push(pg.engine); closePostgres = pg.close;
  }
}, 120_000);
afterAll(async () => {
  for (const engine of engines) { await disposePersistenceConsumer(engine); if (engine.kind === 'pglite') await engine.disconnect(); }
  await closePostgres?.();
});
beforeEach(() => { _setRefreshFenceWaitForTests(0); _resetRefreshBarrierCacheForTests(); });
afterEach(() => { resetWriteSwitches(); _setRefreshFenceWaitForTests(null); });

const each = (barrier: '0' | '1', fn: (f: RefreshFixture) => Promise<void>) => withEnv({ GBRAIN_REFRESH_BARRIER: barrier }, async () => {
  resetWriteSwitches();
  for (const engine of engines) await withRefreshFixture(engine, fn);
});
async function save(f: RefreshFixture, params: Record<string, unknown>, tool = 'put_page') {
  const result = await dispatchToolCall(f.engine, tool, params, { remote: true, transport: 'stdio', sourceId: f.alpha, admissionOrigin: 'interactive' });
  return { isError: result.isError === true, body: JSON.parse(result.content[0]!.text) as Record<string, any> };
}
async function requestRow(f: RefreshFixture, requestId: string): Promise<WriteRequest> {
  const [row] = await f.engine.executeRaw<WriteRequest>('SELECT * FROM persistence_requests WHERE request_id=$1::uuid', [requestId]);
  return row!;
}
const settle = async (f: RefreshFixture, row: WriteRequest) => waitForWrite(f.engine, (await getWriteRequestById(f.engine, row.id))!, { engine: f.engine.kind } as never, 30_000);
const text = (f: RefreshFixture, path: string) => readFileSync(join(f.root, 'alpha', path), 'utf8');
/** Refreshes the checkout and runs `at` at each boundary; what `at` throws fails the test after the refresh ends. */
async function refreshing(f: RefreshFixture, at: Partial<Record<RefreshBoundary, () => Promise<void>>>) {
  const failures: unknown[] = [];
  const result = await refreshWorktree(f.engine, f.alpha, { hooks: { boundary: async point => { await at[point]?.().catch(error => { failures.push(error); }); } } });
  if (failures.length) throw failures[0];
  return result;
}

for (const barrier of ['1', '0'] as const) {
  test(`a save commits while the refresh still has to import what it merged (refresh_barrier ${barrier})`, () => each(barrier, async f => {
    const target = f.push('alpha/two.md', page('Alpha two', 'Upstream.'));
    await f.engine.setConfig('persistence.limits.principal_outstanding', '2');
    try {
      const result = await refreshing(f, { syncing: async () => {
        expect(await f.lastCommit(f.alpha)).not.toBe(target);
        for (let i = 0; i < 4; i++) {
          const saved = await save(f, { slug: `notes/beside-${i}`, content: page(`Beside ${i}`, `Saved beside the import ${i}.`) });
          expect(saved).toMatchObject({ isError: false });
          expect((await requestRow(f, saved.body.request_id ?? saved.body.write_request.request_id)).state).toBe('committed');
        }
        expect(await f.lastCommit(f.alpha)).not.toBe(target);
        expect((await activeWorktreeRefreshes(f.engine, f.alpha)).map(row => [row.state, row.holds_writes])).toEqual([['syncing', false]]);
      } });
      expect(result).toMatchObject({ status: 'completed', target_head: target });
    } finally { await f.engine.executeRaw("DELETE FROM config WHERE key='persistence.limits.principal_outstanding'"); }
    // Nothing upstream is lost and every save is in the database and in the checkout.
    expect(git(f.root, 'merge-base', '--is-ancestor', target, 'HEAD')).toBe('');
    expect((await f.engine.getPage('two', { sourceId: f.alpha }))?.compiled_truth).toContain('Upstream.');
    for (let i = 0; i < 4; i++) {
      expect(text(f, `notes/beside-${i}.md`)).toContain(`Saved beside the import ${i}.`);
      expect((await f.engine.getPage(`notes/beside-${i}`, { sourceId: f.alpha }))?.compiled_truth).toContain(`Saved beside the import ${i}.`);
    }
  }), 180_000);
}

test('a save that waited for the merge commits before the import, and its answer says it is safe', () => each('1', async f => {
  const target = f.push('alpha/two.md', page('Alpha two', 'Upstream.'));
  let waiting!: WriteRequest, answer = '';
  const result = await refreshing(f, {
    drained: async () => {
      const saved = await save(f, { slug: 'notes/waited', content: page('Waited', 'Saved while the checkout moved.') });
      expect(saved).toMatchObject({ isError: false, body: { status: 'pending' } });
      waiting = await requestRow(f, saved.body.request_id);
      answer = saved.body.message;
      expect(waiting.state).toBe('deferred');
    },
    syncing: async () => {
      expect((await settle(f, waiting)).state).toBe('committed');
      expect(await f.lastCommit(f.alpha)).not.toBe(target);
    },
  });
  expect(result.status).toBe('completed');
  expect(text(f, 'notes/waited.md')).toContain('Saved while the checkout moved.');
  expect(answer).toContain('do not save it again');
}), 180_000);

test('saves to a page the merge changed never overwrite it, before its import either', () => each('1', async f => {
  const read = (await f.engine.readPageSnapshot('one', { sourceId: f.alpha }))!;
  f.push('alpha/one.md', page('Alpha one', 'Upstream wrote this line.'));
  let waited!: WriteRequest, beside!: WriteRequest;
  const result = await refreshing(f, {
    drained: async () => {
      waited = await requestRow(f, (await save(f, { slug: 'one', content: page('Alpha one', 'Mine, before the merge.'), expected_revision: read.revision })).body.request_id);
      expect(waited.state).toBe('deferred');
    },
    syncing: async () => {
      expect(await settle(f, waited)).toMatchObject({ state: 'conflict', error_code: 'revision_conflict' });
      const saved = await save(f, { slug: 'one', content: page('Alpha one', 'Mine, before the import.'), expected_revision: read.revision });
      expect(saved).toMatchObject({ isError: false, body: { status: 'pending' } });
      beside = await requestRow(f, saved.body.request_id);
      expect(text(f, 'one.md')).toContain('Upstream wrote this line.');
    },
  });
  expect(result.status).toBe('completed');
  expect(await settle(f, beside)).toMatchObject({ state: 'conflict', error_code: 'revision_conflict' });
  expect(text(f, 'one.md')).toContain('Upstream wrote this line.');
  expect((await f.engine.getPage('one', { sourceId: f.alpha }))?.compiled_truth).toContain('Upstream wrote this line.');
}), 180_000);

test('an interrupted refresh lets saves through and finishes; one whose checkout left the merge holds them again', () => each('1', async f => {
  const interrupt = (path: string) => {
    f.push(path, page('Upstream', 'Interrupted before its import.'));
    return expect(refreshWorktree(f.engine, f.alpha, { hooks: { boundary: point => { if (point === 'syncing') throw new Error('interrupted'); } } })).rejects.toThrow('interrupted');
  };
  await interrupt('alpha/two.md');
  expect(await save(f, { slug: 'notes/orphan', content: page('Orphan', 'Saved beside an interrupted refresh.') })).toMatchObject({ isError: false });
  expect((await f.engine.getPage('notes/orphan', { sourceId: f.alpha }))?.compiled_truth).toContain('Saved beside an interrupted refresh.');
  expect((await refreshWorktree(f.engine, f.alpha, { resume: true })).status).toBe('completed');
  expect((await f.engine.getPage('two', { sourceId: f.alpha }))?.compiled_truth).toContain('Interrupted before its import.');

  git(f.root, 'push', '-q', 'origin', 'HEAD:main');
  git(f.upstream, 'pull', '-q', '--ff-only', 'origin', 'main');
  const old = f.head();
  await interrupt('alpha/three.md');
  await disposePersistenceConsumer(f.engine);
  git(f.root, 'reset', '-q', '--hard', old);
  git(f.root, 'commit', '-q', '--allow-empty', '-m', 'unrelated');
  await expect(refreshWorktree(f.engine, f.alpha, { resume: true })).rejects.toMatchObject({ code: 'refresh_recovery_required' });
  const held = await save(f, { slug: 'notes/recovery', content: page('Recovery', 'Waits for a verified checkout.') });
  expect(held).toMatchObject({ isError: false, body: { status: 'pending' } });
  expect((await requestRow(f, held.body.request_id)).state).toBe('deferred');
  git(f.root, 'reset', '-q', '--hard', old);
  expect((await refreshWorktree(f.engine, f.alpha, { abandon: true })).status).toBe('abandoned');
  expect((await settle(f, await requestRow(f, held.body.request_id))).state).toBe('committed');
}), 180_000);

test('a save claimed during the import does not publish once its refresh needs recovery, and lands after it', () => each('1', async f => {
  const old = f.head();
  f.push('alpha/two.md', page('Upstream', 'Interrupted before its import.'));
  await expect(refreshWorktree(f.engine, f.alpha, { hooks: { boundary: point => { if (point === 'syncing') throw new Error('interrupted'); } } })).rejects.toThrow('interrupted');
  const requestId = randomUUID();
  let recovery: unknown, reset = '';
  installFaultHook(async (point, detail) => {
    if (point !== 'consumer:preparing' || detail.requestId !== requestId || reset) return;
    git(f.root, 'reset', '-q', '--hard', old);
    git(f.root, 'commit', '-q', '--allow-empty', '-m', 'unrelated');
    reset = f.head();
    recovery = await refreshWorktree(f.engine, f.alpha, { resume: true }).then(() => null, error => (error as { code?: string }).code);
  });
  try { await save(f, { slug: 'notes/claimed', content: page('Claimed', 'Claimed before the reset.'), request_id: requestId, wait_ms: 1500 }); }
  finally { installFaultHook(undefined); }
  expect(recovery).toBe('refresh_recovery_required');
  const row = await requestRow(f, requestId);
  expect(row.state).toBe('queued');
  expect(f.head()).toBe(reset);
  expect(existsSync(join(f.root, 'alpha', 'notes/claimed.md'))).toBe(false);
  expect(await f.engine.getPage('notes/claimed', { sourceId: f.alpha })).toBeNull();
  git(f.root, 'reset', '-q', '--hard', old);
  expect((await refreshWorktree(f.engine, f.alpha, { abandon: true })).status).toBe('abandoned');
  expect((await settle(f, row)).state).toBe('committed');
  expect(text(f, 'notes/claimed.md')).toContain('Claimed before the reset.');
}), 180_000);
