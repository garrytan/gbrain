/**
 * A save never waits for its source to be imported. `gbrain sources refresh` holds saves only while it moves the checkout;
 * once the merge is recorded (`syncing`) they land at once, beside the import of what the merge brought in. Saves that waited
 * for the merge land then too, a page the merge changed is never overwritten, and an interrupted refresh whose checkout can't
 * be verified holds saves again. On PGLite and Postgres, from a remote caller.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { _setRefreshFenceWaitForTests } from '../src/core/persistence/admission-retry.ts';
import { replayImportedRemembers, savedByReplay } from '../src/core/repair/failed-writes.ts';
import { parseWriteRequestId } from '../src/core/persistence/preconditions.ts';
import { getWriteRequestById } from '../src/core/persistence/journal.ts';
import type { WriteRequest } from '../src/core/persistence/model.ts';
import { _resetRefreshBarrierCacheForTests } from '../src/core/persistence/refresh-barrier.ts';
import { disposePersistenceConsumer, waitForWrite } from '../src/core/persistence/service.ts';
import { resetWriteSwitches } from '../src/core/persistence/switches.ts';
import { linkMember } from '../src/core/access/actor.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { recordCommit } from '../src/core/git/commit-ledger.ts';
import { redactUnpushed, spoolSealer } from '../src/core/git/redact-unpushed.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { approveRule, resumeCorrect, runCorrect } from '../src/core/rules/correct.ts';
import { readRule } from '../src/core/rules/record.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { memoryWriteRequestId } from '../src/core/ops/qm-memory.ts';
import { activeWorktreeRefreshes, resumeWorktreeRefreshes, refreshWorktree, type RefreshBoundary } from '../src/core/persistence/worktree-refresh.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { readSyncStatus } from '../src/core/persistence/sync-status.ts';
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
  expect(answer).toContain('check its result before you report it as saved');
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
      const ended = await settle(f, waited);
      expect(ended).toMatchObject({ state: 'conflict', error_code: 'revision_conflict' });
      expect(ended.error_message).toContain('still importing it');
      expect(await readSyncStatus(f.engine, f.alpha)).toMatchObject({ state: 'resumable', reason: 'commits_waiting', next: { argv: ['gbrain', 'sync', 'status', '--source', f.alpha, '--json'] } });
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
  expect(held.body.message).toContain('says whether that needs someone');
  expect((await requestRow(f, held.body.request_id)).state).toBe('deferred');
  git(f.root, 'reset', '-q', '--hard', old);
  expect((await refreshWorktree(f.engine, f.alpha, { abandon: true })).status).toBe('abandoned');
  expect((await settle(f, await requestRow(f, held.body.request_id))).state).toBe('committed');
}), 180_000);

for (const barrier of ['1', '0'] as const) {
  test(`a fact saved while the refresh imports a change to its page is on the page when the refresh ends (refresh_barrier ${barrier})`, () => each(barrier, async f => {
    const person = (line: string) => `---\ntitle: Alice Example\ntype: person\n---\nAlice is a person.${line}\n`;
    f.push('alpha/people/alice-example.md', person(''));
    await refreshing(f, {});
    f.push('alpha/people/alice-example.md', person(' Upstream wrote this line.'));
    const requestId = randomUUID();
    let answer!: Awaited<ReturnType<typeof save>>;
    const result = await refreshing(f, { syncing: async () => {
      answer = await save(f, { fact: 'alice-example prefers the early train', entity: 'people/alice-example', provenance: 'test', request_id: requestId }, 'remember');
    } });
    expect(result.status).toBe('completed');
    if (barrier === '0') expect(answer).toMatchObject({ isError: true, body: { detail: 'pending_import' } });
    else expect((await settle(f, await requestRow(f, answer.body.request_id))).state).toBe('committed');
    expect(text(f, 'people/alice-example.md')).toContain('alice-example prefers the early train');
    expect(text(f, 'people/alice-example.md')).toContain('Upstream wrote this line.');
    if (barrier === '0') {
      const asked = await save(f, { request_id: requestId }, 'get_write_request');
      expect(asked.body).toMatchObject({ state: 'conflict', saved_by: { slug: 'people/alice-example' } });
      expect(asked.body.suggestion).toContain('Do not save it again');
      expect(asked.body.diagnosis).toBeUndefined();
    }
  }), 180_000);
}

test('a fact refused beside an interrupted import is saved by the run that finishes it, even when that run cannot reach the remote', () => each('0', async f => {
  const person = (line: string) => `---\ntitle: Alice Example\ntype: person\n---\nAlice is a person.${line}\n`, fact = 'alice-example prefers the early train';
  f.push('alpha/people/alice-example.md', person(''));
  await refreshing(f, {});
  f.push('alpha/people/alice-example.md', person(' Upstream wrote this line.'));
  let answer!: Awaited<ReturnType<typeof save>>;
  await expect(refreshWorktree(f.engine, f.alpha, { hooks: { boundary: async point => {
    if (point !== 'syncing') return;
    answer = await save(f, { fact, entity: 'people/alice-example', provenance: 'test' }, 'remember');
    throw new Error('interrupted');
  } } })).rejects.toThrow('interrupted');
  expect(answer).toMatchObject({ isError: true, body: { detail: 'pending_import' } });
  const times = () => text(f, 'people/alice-example.md').split(fact).length - 1;
  git(f.root, 'remote', 'set-url', 'origin', join(f.dir, 'unreachable.git'));
  await expect(refreshWorktree(f.engine, f.alpha)).rejects.toMatchObject({ code: 'fetch_failed' });
  expect(text(f, 'people/alice-example.md')).toContain('Upstream wrote this line.');
  expect(times()).toBe(1);
  git(f.root, 'remote', 'set-url', 'origin', f.remote);
  await refreshWorktree(f.engine, f.alpha);
  expect(times()).toBe(1);
}), 180_000);

/** A refresh stopped before its import, in a checkout whose saves are committed; `pushes: false` makes the remote refuse them. */
async function interrupted(f: RefreshFixture, pushes: boolean, fn: (at: { old: string; target: string; hook: string; committed: (path: string) => Promise<string> }) => Promise<void>) {
  const durability = (value: string | null) => f.engine.executeRaw('UPDATE persistence_host_bindings SET git_durability=$2 WHERE local_path=$1', [f.root, value]);
  const hook = join(f.remote, 'hooks', 'pre-receive');
  git(f.root, 'config', 'user.name', 'Example'); git(f.root, 'config', 'user.email', 'example@example.invalid');
  await durability('enabled');
  try {
    const old = f.head(), target = f.push('alpha/two.md', page('Upstream', 'Interrupted before its import.'));
    await expect(refreshWorktree(f.engine, f.alpha, { hooks: { boundary: point => { if (point === 'syncing') throw new Error('interrupted'); } } })).rejects.toThrow('interrupted');
    if (!pushes) writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    await fn({ old, target, hook, committed: async path => {
      let sha = '';
      for (let i = 0; i < 100 && !sha; i++) {
        sha = git(f.root, 'log', '--format=%H', '-1', '--', path).trim();
        if (!sha) await new Promise(resolve => setTimeout(resolve, 100));
      }
      expect(sha).not.toBe('');
      return sha;
    } });
  } finally { rmSync(hook, { force: true }); await durability(null); }
}

test('a page saved beside the import is never left without its file: recovery names the commit that holds it', () => each('1', f => interrupted(f, false, async ({ old, target, hook, committed }) => {
  const saved = await save(f, { slug: 'notes/kept', content: page('Kept', 'Saved beside the import.'), wait_ms: 20_000 });
  expect(saved).toMatchObject({ isError: false });
  const holding = await committed('alpha/notes/kept.md');
  await disposePersistenceConsumer(f.engine);
  // A rebuild recorded before its branch moved, which then never did, still leaves the save it names on the checkout's line.
  recordCommit(f.root, { sha: git(f.root, 'commit-tree', `${holding}^{tree}`, '-p', target, '-m', 'rebuild that lost its race').trim(), writer: 'redact_rebuild', supersedes: [holding] });
  git(f.root, 'reset', '-q', '--hard', target);
  await f.engine.executeRaw("UPDATE persistence_worktree_refreshes SET updated_at=now()-interval '1 hour' WHERE worktree_id=$1::uuid AND state='syncing'", [f.worktreeId]);
  await resumeWorktreeRefreshes(f.engine);
  expect((await f.refreshRows()).map(row => row.state)).toEqual(['syncing']);
  const ledger = join(f.root, '.git', 'gbrain', 'commit-ledger.jsonl');
  renameSync(ledger, `${ledger}.aside`); mkdirSync(ledger);
  await expect(refreshWorktree(f.engine, f.alpha, { resume: true })).rejects.toMatchObject({ code: 'git_unavailable' });
  await expect(refreshWorktree(f.engine, f.alpha, { abandon: true })).rejects.toMatchObject({ code: 'refresh_in_progress' });
  expect((await f.refreshRows()).map(row => row.state)).toEqual(['syncing']);
  rmdirSync(ledger); renameSync(`${ledger}.aside`, ledger);
  for (const reset of [target, old, target]) {
    git(f.root, 'reset', '-q', '--hard', old);
    if (reset === target) git(f.root, 'merge', '-q', '--ff-only', target);
    for (const step of [{ resume: true }, { abandon: true }] as const) {
      const refused = await refreshWorktree(f.engine, f.alpha, step).then(() => null, error => error as { code: string; suggestion: string });
      expect(refused?.code).toBe('refresh_recovery_required');
      expect(refused?.suggestion).toContain(`merge --ff-only --no-overwrite-ignore ${holding}`);
    }
  }
  git(f.root, 'merge', '-q', '--ff-only', holding);
  rmSync(hook);
  expect((await refreshWorktree(f.engine, f.alpha, { resume: true })).status).toBe('completed');
  expect(text(f, 'notes/kept.md')).toContain('Saved beside the import.');
  expect(text(f, 'two.md')).toContain('Interrupted before its import.');
})), 180_000);

test('a page saved after a reset to the start commit is kept: recovery names a merge, never a reset', () => each('0', f => interrupted(f, false, async ({ old, target, hook, committed }) => {
  git(f.root, 'reset', '-q', '--hard', old);
  expect(await save(f, { slug: 'notes/after', content: page('After', 'Saved after the reset.'), wait_ms: 20_000 })).toMatchObject({ isError: false });
  await committed('alpha/notes/after.md');
  const refused = await refreshWorktree(f.engine, f.alpha, { resume: true }).then(() => null, error => error as { code: string; suggestion: string });
  expect(refused?.code).toBe('refresh_recovery_required');
  expect(refused?.suggestion).toContain(`merge --no-edit ${target}`);
  expect(refused?.suggestion).not.toContain('reset --hard');
  git(f.root, 'merge', '-q', '--no-edit', target);
  rmSync(hook);
  expect((await refreshWorktree(f.engine, f.alpha, { resume: true })).status).toBe('completed');
  expect(text(f, 'notes/after.md')).toContain('Saved after the reset.');
  expect(text(f, 'two.md')).toContain('Interrupted before its import.');
})), 180_000);

test('a save the remote already has stops no recovery, and the next refresh brings its file back', () => each('1', f => interrupted(f, true, async ({ target, committed }) => {
  expect(await save(f, { slug: 'notes/pushed', content: page('Pushed', 'Saved and pushed.'), wait_ms: 20_000 })).toMatchObject({ isError: false });
  const holding = await committed('alpha/notes/pushed.md');
  for (let i = 0; i < 100 && git(f.root, 'rev-parse', 'refs/remotes/origin/main') !== holding; i++) await new Promise(resolve => setTimeout(resolve, 100));
  expect(git(f.root, 'rev-parse', 'refs/remotes/origin/main')).toBe(holding);
  git(f.root, 'reset', '-q', '--hard', target);
  expect((await refreshWorktree(f.engine, f.alpha, { resume: true })).status).toBe('completed');
  await refreshWorktree(f.engine, f.alpha);
  expect(text(f, 'notes/pushed.md')).toContain('Saved and pushed.');
})), 180_000);

test('saves a publish redaction rebuilt stop no recovery, and recovery never names the commits it replaced', () => withEnv({ GBRAIN_SECRETS_ON_PUSH: 'refuse' }, () => each('1', f => interrupted(f, false, async ({ target, committed }) => {
  const secret = (name: string, seed: string) => {
    writeFileSync(join(f.root, name), `Deploy token ghp_${seed.repeat(9)}\n`);
    git(f.root, 'add', name); git(f.root, 'commit', '-qm', `add ${name}`);
  };
  const redact = () => expect(redactUnpushed(f.root, { base: target, sealer: spoolSealer(f.root, null) })).toMatchObject({ redacted: true, held: [{ path: 'legacy.txt' }] });
  secret('first.txt', 'Zt4q');
  writeFileSync(join(f.root, 'legacy.txt'), Buffer.from(`caf\u00e9 ghp_${'Zt4q'.repeat(9)}\n`, 'latin1'));
  git(f.root, 'add', 'legacy.txt'); git(f.root, 'commit', '-qm', 'add legacy.txt');
  const replaced: string[] = [];
  for (const name of ['one', 'two']) {
    expect(await save(f, { slug: `notes/redacted-${name}`, content: page(name, `Saved beside the import: ${name}.`), wait_ms: 20_000 })).toMatchObject({ isError: false });
    replaced.push(await committed(`alpha/notes/redacted-${name}.md`));
  }
  await disposePersistenceConsumer(f.engine);
  replaced.push(f.head());
  redact();
  replaced.push(f.head());
  secret('second.txt', 'Wm7k');
  replaced.push(f.head());
  redact();
  const head = f.head();
  git(f.root, 'reset', '-q', '--hard', target);
  const refused = await refreshWorktree(f.engine, f.alpha, { resume: true }).then(() => null, error => error as { code: string; suggestion: string });
  expect(refused?.code).toBe('refresh_recovery_required');
  expect(refused?.suggestion).toContain(`merge --ff-only --no-overwrite-ignore ${head}`);
  for (const sha of replaced) expect(refused?.suggestion).not.toContain(sha);
  git(f.root, 'merge', '-q', '--ff-only', head);
  rmSync(join(f.root, '.git', 'logs', 'HEAD'));
  expect((await refreshWorktree(f.engine, f.alpha, { resume: true })).status).toBe('completed');
  for (const name of ['one', 'two']) expect(text(f, `notes/redacted-${name}.md`)).toContain(`Saved beside the import: ${name}.`);
}))), 180_000);

test('a healthy checkout finishes by itself after a publish redaction rebuilt its saves', () => withEnv({ GBRAIN_SECRETS_ON_PUSH: 'refuse' }, () => each('0', f => interrupted(f, false, async ({ target, committed }) => {
  writeFileSync(join(f.root, 'first.txt'), `Deploy token ghp_${'Zt4q'.repeat(9)}\n`);
  git(f.root, 'add', 'first.txt'); git(f.root, 'commit', '-qm', 'add first.txt');
  for (const name of ['one', 'two']) {
    expect(await save(f, { slug: `notes/redacted-${name}`, content: page(name, `Saved beside the import: ${name}.`), wait_ms: 20_000 })).toMatchObject({ isError: false });
    await committed(`alpha/notes/redacted-${name}.md`);
  }
  await disposePersistenceConsumer(f.engine);
  expect(redactUnpushed(f.root, { base: target, sealer: spoolSealer(f.root, null) })).toMatchObject({ redacted: true, held: [] });
  expect((await refreshWorktree(f.engine, f.alpha, { resume: true })).status).toBe('completed');
}))), 180_000);

test('a save committed by moving the branch alone is kept too', () => each('1', f => interrupted(f, false, async ({ target }) => {
  const sha = git(f.root, 'commit-tree', `${target}^{tree}`, '-p', target, '-m', 'save').trim();
  recordCommit(f.root, { sha, writer: 'effect' });
  git(f.root, 'update-ref', git(f.root, 'symbolic-ref', 'HEAD').trim(), sha, target);
  git(f.root, 'reset', '-q', '--hard', target);
  const refused = await refreshWorktree(f.engine, f.alpha, { resume: true }).then(() => null, error => error as { code: string; suggestion: string });
  expect(refused?.code).toBe('refresh_recovery_required');
  expect(refused?.suggestion).toContain(`merge --ff-only --no-overwrite-ignore ${sha}`);
  git(f.root, 'merge', '-q', '--ff-only', sha);
  expect((await refreshWorktree(f.engine, f.alpha, { resume: true })).status).toBe('completed');
})), 180_000);

for (const how of ['a rebase', 'an amended message'] as const) {
  test(`a save whose commit got a new id by ${how} holds no recovery, and the next save goes through`, () => each('0', f => interrupted(f, false, async ({ hook, committed }) => {
    expect(await save(f, { slug: 'notes/moved', content: page('Moved', 'Saved beside the import.'), wait_ms: 20_000 })).toMatchObject({ isError: false });
    const first = await committed('alpha/notes/moved.md');
    await disposePersistenceConsumer(f.engine);
    rmSync(hook);
    if (how === 'a rebase') {
      f.push('beta/two.md', page('Beta two', 'Pushed meanwhile.'));
      git(f.root, 'pull', '-q', '--rebase', 'origin', 'main');
    } else git(f.root, 'commit', '-q', '--amend', '-m', 'the same save, said differently');
    expect(f.head()).not.toBe(first);
    await f.engine.executeRaw("UPDATE persistence_worktree_refreshes SET updated_at=now()-interval '1 hour' WHERE worktree_id=$1::uuid AND state='syncing'", [f.worktreeId]);
    await resumeWorktreeRefreshes(f.engine);
    expect((await f.refreshRows()).map(row => row.state)).toEqual(['completed']);
    expect(await save(f, { slug: 'notes/next', content: page('Next', 'Saved afterwards.'), wait_ms: 20_000 })).toMatchObject({ isError: false });
    await committed('alpha/notes/next.md');
    await performManagedSync(f.engine, { sourceId: f.alpha, noPull: true, noEmbed: true });
    expect(text(f, 'notes/moved.md')).toContain('Saved beside the import.');
    expect((await f.engine.getPage('notes/moved', { sourceId: f.alpha }))?.compiled_truth).toContain('Saved beside the import.');
    expect((await f.engine.getPage('two', { sourceId: f.alpha }))?.compiled_truth).toContain('Interrupted before its import.');
  })), 180_000);
}

test('a save that a rebase dropped because upstream had the same change and took it back stops recovery', () => each('0', f => interrupted(f, false, async ({ target, hook }) => {
  const open = text(f, 'one.md');
  const before = await f.engine.readPageSnapshot('one', { sourceId: f.alpha });
  expect(await save(f, { slug: 'one', content: `${open.trimEnd()}\n\n- [x] Call the caterer\n`, ...(before ? { expected_revision: before.revision } : {}), wait_ms: 20_000 })).toMatchObject({ isError: false });
  for (let i = 0; i < 100 && f.head() === target; i++) await new Promise(resolve => setTimeout(resolve, 100));
  const saved = f.head(), ticked = text(f, 'one.md');
  expect(saved).not.toBe(target);
  await disposePersistenceConsumer(f.engine);
  rmSync(hook);
  f.push('alpha/one.md', ticked);
  f.push('alpha/one.md', open);
  git(f.root, 'pull', '-q', '--rebase', 'origin', 'main');
  expect(text(f, 'one.md')).toBe(open);
  await f.engine.executeRaw("UPDATE persistence_worktree_refreshes SET updated_at=now()-interval '1 hour' WHERE worktree_id=$1::uuid AND state='syncing'", [f.worktreeId]);
  await resumeWorktreeRefreshes(f.engine);
  expect((await f.refreshRows()).map(row => row.state)).not.toEqual(['completed']);
  const refused = await refreshWorktree(f.engine, f.alpha, { resume: true }).then(() => null, error => error as { code: string; suggestion: string });
  expect(refused?.code).toBe('refresh_recovery_required');
  expect(refused?.suggestion).toContain(`merge --no-edit ${saved}`);
  git(f.root, 'merge', '-q', '--no-edit', saved);
  expect((await refreshWorktree(f.engine, f.alpha, { resume: true })).status).toBe('completed');
  expect(text(f, 'one.md')).toContain('- [x] Call the caterer');
  expect((await f.engine.getPage('one', { sourceId: f.alpha }))?.compiled_truth).toContain('- [x] Call the caterer');
})), 180_000);

test('a save whose commit was rewritten with other content still stops recovery, which names a merge that works', () => each('1', f => interrupted(f, false, async ({ hook, committed }) => {
  expect(await save(f, { slug: 'notes/rewritten', content: page('Rewritten', 'Saved beside the import.'), wait_ms: 20_000 })).toMatchObject({ isError: false });
  const holding = await committed('alpha/notes/rewritten.md');
  await disposePersistenceConsumer(f.engine);
  git(f.root, 'rm', '-q', '--cached', 'alpha/notes/rewritten.md'); rmSync(join(f.root, 'alpha/notes/rewritten.md'));
  writeFileSync(join(f.root, 'alpha', 'other.md'), page('Other', 'Took the place of the save.'));
  git(f.root, 'add', 'alpha/other.md'); git(f.root, 'commit', '-q', '--amend', '-m', 'without the save');
  const refused = await refreshWorktree(f.engine, f.alpha, { resume: true }).then(() => null, error => error as { code: string; suggestion: string });
  expect(refused?.code).toBe('refresh_recovery_required');
  expect(refused?.suggestion).toContain(`merge --no-edit ${holding}`);
  // Git replaces an ignored file in a merge without a word, so the text names the command that shows it before the merge.
  const ignored = 'alpha/notes/rewritten.md', exclude = join(f.root, '.git', 'info', 'exclude');
  mkdirSync(join(f.root, 'alpha/notes'), { recursive: true }); writeFileSync(join(f.root, ignored), 'Typed by hand.');
  mkdirSync(join(f.root, '.git', 'info'), { recursive: true }); writeFileSync(exclude, `${ignored}\n`);
  const list = refused!.suggestion.match(/git -C \S+ diff --name-only HEAD\S+ \| git -C \S+ check-ignore --stdin/)!;
  expect(list.index).toBeLessThan(refused!.suggestion.indexOf(`merge --no-edit ${holding}`));
  expect(execFileSync('sh', ['-c', list[0]], { encoding: 'utf8' }).trim()).toBe(ignored);
  rmSync(join(f.root, ignored)); rmSync(exclude);
  git(f.root, 'merge', '-q', '--no-edit', holding);
  rmSync(hook);
  expect((await refreshWorktree(f.engine, f.alpha, { resume: true })).status).toBe('completed');
  expect(text(f, 'notes/rewritten.md')).toContain('Saved beside the import.');
})), 180_000);

async function memoryCaller(f: RefreshFixture, member: string) {
  const actor = `U0${randomUUID().slice(0, 8)}`;
  if (!(await f.engine.executeRaw('SELECT 1 FROM access_members WHERE id=$1', [member])).length) await addMember(f.engine, member);
  await linkMember(f.engine, member, 'qm', actor);
  const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(f.engine), transaction: fn => f.engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
  const client = await provider.registerClientManual(`qm-${randomUUID().slice(0, 8)}`, ['client_credentials'], 'read write', [], f.alpha);
  await bindCredential(f.engine, { kind: 'client', id: client.clientId }, { attestActor: 'qm' });
  const token = (await provider.exchangeClientCredentials(client.clientId, client.clientSecret ?? '')).access_token;
  return async (tool: string, params: Record<string, unknown>) => {
    const out = await dispatchToolCall(f.engine, tool, params,
      { remote: true, transport: 'http', auth: await provider.verifyAccessToken(token) as unknown as AuthInfo, sourceId: f.alpha, takesHoldersAllowList: ['world'], actor: { header: actor }, writeWaitMs: 30_000 });
    return { isError: out.isError === true, text: out.content.map(part => part.text).join('\n'), result: out.structuredContent as Record<string, any> };
  };
}

test('memory_write refused during the import saves its facts once when the same call is repeated after it', () => each('0', async f => {
  const member = 'alice-example', own = `memory/members/${member}.md`, call = await memoryCaller(f, member);
  const write = (key: string, ...facts: string[]) => call('memory_write', { facts: facts.map(fact => ({ fact, provenance: 'test' })), idempotency_key: key });
  const receipt = async (key: string) => JSON.parse((await call('get_write_request', { request_id: await memoryWriteRequestId(member, key, 0) })).text) as Record<string, any>;
  const times = async (fact: string) => [(await f.engine.executeRaw('SELECT id FROM facts WHERE source_id=$1 AND fact=$2 AND expired_at IS NULL', [f.alpha, fact])).length, text(f, own).split(fact).length - 1];
  expect(await write('first', 'Alice starts at nine')).toMatchObject({ isError: false });
  git(f.root, 'add', '-A'); git(f.root, 'commit', '-qm', 'saved'); git(f.root, 'push', '-q', 'origin', 'HEAD:main');
  git(f.upstream, 'pull', '-q', '--ff-only', 'origin', 'main');
  f.push(`alpha/${own}`, `${text(f, own).trimEnd()}\n\nAdded on another computer.\n`);
  const facts = ['Alice cannot eat peanuts', 'Alice likes the window seat'];
  const during: Array<Awaited<ReturnType<typeof write>>> = [];
  expect((await refreshing(f, { syncing: async () => { for (let i = 0; i < 2; i++) during.push(await write('k1', ...facts)); during.push(await write('k2', 'Alice sings')); } })).status).toBe('completed');
  for (const [i, refused] of during.entries()) {
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('pending_import');
    expect(refused.text).toContain(`repeat this call with the same idempotency_key ${i < 2 ? 'k1' : 'k2'}`);
    expect(refused.text).not.toContain('new request_id');
  }
  for (const fact of facts) expect(await times(fact)).toEqual([0, 0]);
  const unsaved = await receipt('k1');
  expect(unsaved).toMatchObject({ state: 'conflict', write_error_reason: 'pending_import' });
  expect(unsaved.suggestion).toContain('repeat the memory_write call with the same facts and the same idempotency_key');
  expect(JSON.stringify(unsaved).toLowerCase()).not.toContain('do not save it again');
  const other = await write('k1', 'Alice cannot eat walnuts');
  expect(other.isError).toBe(true);
  expect(other.text).toContain('idempotency_conflict');
  const saved = await write('k1', ...facts);
  expect(saved).toMatchObject({ isError: false, result: { status: 'committed' } });
  expect(saved.result.fact_ids).toHaveLength(2);
  expect((await write('k1', ...facts)).result).toEqual(saved.result);
  for (const fact of facts) expect(await times(fact)).toEqual([1, 1]);
  expect((await receipt('k1')).suggestion).toContain('if it was already repeated, it answers with the request that did');
  expect(text(f, own)).toContain('Added on another computer.');
  // A request of an earlier source under this id can't be compared, so its key takes no other facts.
  await f.engine.executeRaw('UPDATE persistence_requests SET source_incarnation=gen_random_uuid() WHERE source_id=$1 AND state=$2', [f.alpha, 'conflict']);
  expect((await write('k2', 'Alice dances')).isError).toBe(true);
  expect(await times('Alice dances')).toEqual([0, 0]);
}), 180_000);

test('a memory_write repeated during the import takes no time from the facts the import saves', () => each('0', async f => {
  const member = 'bob-example', own = `memory/members/${member}.md`, entity = 'people/dora-example', call = await memoryCaller(f, member);
  const write = (fact: string) => call('memory_write', { facts: [{ fact, provenance: 'test' }], idempotency_key: fact.replaceAll(' ', '-') });
  f.push(`alpha/${entity}.md`, page('Dora Example', 'Dora is a person.'));
  await refreshing(f, {});
  expect(await write('Bob likes tea')).toMatchObject({ isError: false });
  git(f.root, 'add', '-A'); git(f.root, 'commit', '-qm', 'saved'); git(f.root, 'push', '-q', 'origin', 'HEAD:main');
  git(f.upstream, 'pull', '-q', '--ff-only', 'origin', 'main');
  f.push(`alpha/${own}`, `${text(f, own).trimEnd()}\n\nAdded on another computer.\n`);
  f.push(`alpha/${entity}.md`, page('Dora Example', 'Dora is a person. Upstream wrote this line.'));
  let replayed: unknown;
  await refreshing(f, {
    syncing: async () => {
      for (let i = 0; i < 3; i++) expect((await write('Bob sings')).text).toContain('pending_import');
      expect(await save(f, { fact: 'Dora moved to room 40', entity, provenance: 'test', wait_ms: 20_000 }, 'remember')).toMatchObject({ isError: true });
    },
    synced: async () => { let asked = 0; replayed = await replayImportedRemembers(f.ctx(f.alpha), f.alpha, { now: () => asked++ < 2 ? 0 : 1e9 }); },
  });
  expect(replayed).toMatchObject({ examined: 1, replayed: 1, remaining: 3 });
  expect(text(f, `${entity}.md`)).toContain('Dora moved to room 40');
}), 180_000);

for (const finish of ['resumed after it', 'resumed during it and after it', 'resumed during it without reaching the queue and after it', 'approved after it'] as const) test(`a correction made while its page waits for its import, ${finish}, puts its rule in force once the import has saved its fact`, () => each('0', async f => {
  const person = (line: string) => `---\ntitle: Dora Example\ntype: person\n---\nDora is a person.${line}\n`, entity = 'people/dora-example';
  f.push(`alpha/${entity}.md`, person(''));
  await refreshing(f, {});
  const wrong = await save(f, { fact: 'Dora sits in room 12', entity, provenance: 'test', wait_ms: 20_000 }, 'remember');
  expect(wrong).toMatchObject({ isError: false });
  git(f.root, 'add', '-A'); git(f.root, 'commit', '-qm', 'saved'); git(f.root, 'push', '-q', 'origin', 'HEAD:main');
  git(f.upstream, 'pull', '-q', '--ff-only', 'origin', 'main');
  f.push(`alpha/${entity}.md`, text(f, `${entity}.md`).replace('Dora is a person.', 'Dora is a person. Upstream wrote this line.'));
  let receipt!: Record<string, any>;
  git(f.root, 'pull', '-q', '--ff-only', 'origin', 'main');
  {
    receipt = await runCorrect(f.ctx(f.alpha), { rule: 'Never send visitors to room 12.', fact_id: String(wrong.body.id), corrected_fact: 'Dora sits in room 40', entity });
    if (finish === 'resumed during it and after it') for (let i = 0; i < 2; i++) expect(await resumeCorrect(f.ctx(f.alpha), String(receipt.receipt_id))).toMatchObject({ state: 'partial' });
    if (finish === 'resumed during it without reaching the queue and after it') {
      expect(await resumeCorrect(f.ctx(f.alpha), String(receipt.receipt_id))).toMatchObject({ state: 'partial' });
      expect(await f.engine.executeRaw('UPDATE persistence_requests SET request_id=gen_random_uuid() WHERE request_id=$1::uuid RETURNING id', [parseWriteRequestId(`${receipt.receipt_id}.fact.2`)])).toHaveLength(1);
    }
  }
  await performManagedSync(f.engine, { sourceId: f.alpha, noPull: true, noEmbed: true });
  await replayImportedRemembers(f.ctx(f.alpha), f.alpha);
  expect(receipt.state).toBe('partial');
  const rules = await f.engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE source_id=$1 AND slug LIKE 'rules/%'", [f.alpha]);
  expect(rules).toHaveLength(1);
  if (finish === 'approved after it') {
    const at = (await f.engine.readPageSnapshot(rules[0]!.slug, { sourceId: f.alpha }))!.revision;
    expect(await approveRule(f.engine, `${rules[0]!.slug.replace('rules/', '')}@${at}`, { sourceId: f.alpha,
      proof: digest => ({ method: 'terminal', digest, at: new Date().toISOString(), by: 'owner' }) as never })).toMatchObject({ approved: true });
  } else {
    if (finish === 'resumed after it') {
      const first = await f.engine.executeRaw<WriteRequest>('SELECT * FROM persistence_requests WHERE request_id=$1::uuid', [parseWriteRequestId(`${receipt.receipt_id}.fact`)]);
      const replay = (await savedByReplay(f.engine, first[0]!))!;
      const state = (from: string, to: string) => f.engine.executeRaw('UPDATE persistence_requests SET state=$2 WHERE id=$1 AND state=$3 RETURNING id', [replay.id, to, from]);
      await disposePersistenceConsumer(f.engine);
      expect(await state('committed', 'recovering')).toHaveLength(1);
      expect(await resumeCorrect(f.ctx(f.alpha), String(receipt.receipt_id))).toMatchObject({ state: 'pending', error: { code: 'write_pending' } });
      expect(await state('recovering', 'committed')).toHaveLength(1);
    }
    expect(await resumeCorrect(f.ctx(f.alpha), String(receipt.receipt_id))).toMatchObject({ state: 'committed' });
  }
  expect(readRule({ ...(await f.engine.getPage(rules[0]!.slug, { sourceId: f.alpha }))!, source_id: f.alpha })?.status).toBe('active');
  const live = await f.engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE source_id=$1 AND expired_at IS NULL', [f.alpha]);
  expect(live.map(row => row.fact)).toEqual(['Dora sits in room 40']);
  expect(text(f, `${entity}.md`)).toContain('Upstream wrote this line.');
}), 180_000);

/** A fact saved on a page to which the next refresh brings a change. */
async function factBeforeImport(f: RefreshFixture, entity: string, name: string) {
  f.push(`alpha/${entity}.md`, `---\ntitle: ${name}\ntype: person\n---\n${name} is a person.\n`);
  await refreshing(f, {});
  const wrong = await save(f, { fact: `${name} sits in room 12`, entity, provenance: 'test', wait_ms: 20_000 }, 'remember');
  expect(wrong).toMatchObject({ isError: false });
  git(f.root, 'add', '-A'); git(f.root, 'commit', '-qm', 'saved'); git(f.root, 'push', '-q', 'origin', 'HEAD:main');
  git(f.upstream, 'pull', '-q', '--ff-only', 'origin', 'main');
  f.push(`alpha/${entity}.md`, text(f, `${entity}.md`).replace('is a person.', 'is a person. Upstream wrote this line.'));
  return { id: String(wrong.body.id), live: async () => (await f.engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE source_id=$1 AND expired_at IS NULL ORDER BY id', [f.alpha])).map(row => row.fact) };
}

for (const barrier of ['0', '1'] as const) test(`of two corrections of one fact during the import, sent again as told, the newer one is current at the end (refresh_barrier ${barrier})`, () => each(barrier, async f => {
  const entity = 'people/erin-example', name = 'Erin Example', { id, live } = await factBeforeImport(f, entity, name);
  const correct = (room: number, extra: Record<string, unknown> = {}) => save(f, { fact: `${name} sits in room ${room}`, entity, provenance: 'test', replaces: id, wait_ms: 20_000, ...extra }, 'remember');
  const refused: Array<Awaited<ReturnType<typeof save>>> = [];
  let beside!: Awaited<ReturnType<typeof save>>;
  await refreshing(f, { syncing: async () => {
    for (const room of [40, 41]) refused.push(await correct(room, { wait_ms: 0 }));
    beside = await save(f, { fact: 'The office opens at nine', provenance: 'test', wait_ms: 20_000 }, 'remember');
  } });
  for (const { isError, body } of refused) {
    expect(isError).toBe(true);
    expect(body).toMatchObject({ code: 'worktree_refreshing', retryable: true });
    expect(JSON.stringify(body)).toContain('This write was not saved');
    expect(JSON.stringify(body)).toMatch(/retry_after_ms[^0-9]{1,4}\d+/);
    expect(JSON.stringify(body).toLowerCase()).not.toContain('do not save it again');
  }
  expect(beside.isError).toBe(false);
  expect(await live()).toContain(`${name} sits in room 12`);
  expect(await correct(40, { request_id: refused[0]!.body.request_id })).toMatchObject({ isError: false });
  const second = await correct(41, { request_id: refused[1]!.body.request_id });
  expect(second.isError).toBe(true);
  const current = (await f.engine.executeRaw<{ id: string }>('SELECT id::text FROM facts WHERE source_id=$1 AND fact=$2 AND expired_at IS NULL', [f.alpha, `${name} sits in room 40`]))[0]!.id;
  expect(JSON.stringify(second.body)).toContain(`#${current}`);
  expect(await correct(41, { replaces: current })).toMatchObject({ isError: false });
  expect((await live()).filter(fact => fact.startsWith(name))).toEqual([`${name} sits in room 41`]);
  expect(text(f, `${entity}.md`)).toContain('Upstream wrote this line.');
}), 180_000);

test('a correction with a rule made during a refresh saves nothing until the refresh ends, then resume puts both in force', () => each('0', async f => {
  const entity = 'people/finn-example', name = 'Finn Example', { id, live } = await factBeforeImport(f, entity, name);
  let receipt!: Record<string, any>;
  await refreshing(f, { syncing: async () => {
    receipt = await runCorrect(f.ctx(f.alpha), { rule: 'Never send visitors to room 12.', fact_id: id, corrected_fact: `${name} sits in room 40`, entity });
    expect(await resumeCorrect(f.ctx(f.alpha), String(receipt.receipt_id))).toMatchObject({ state: 'partial' });
  } });
  expect(receipt).toMatchObject({ state: 'partial', error: { code: 'worktree_refreshing' } });
  expect(await live()).toEqual([`${name} sits in room 12`]);
  expect(await resumeCorrect(f.ctx(f.alpha), String(receipt.receipt_id))).toMatchObject({ state: 'committed' });
  expect(await live()).toEqual([`${name} sits in room 40`]);
  const [rule] = await f.engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE source_id=$1 AND slug LIKE 'rules/%'", [f.alpha]);
  expect(readRule({ ...(await f.engine.getPage(rule!.slug, { sourceId: f.alpha }))!, source_id: f.alpha })?.status).toBe('active');
}), 180_000);
