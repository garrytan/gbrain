/**
 * A remote whose history was replaced (a force-push, a rewind, a branch that was deleted) never gets the old history
 * back from gbrain: every path that pushes or merges waits for the owner instead, and saves go on.
 * Protects: a save's Git effect parks at once as `upstream_rewritten`, the remote keeps its new history, the page is in
 * the database and in a local commit, and the next save's answer and `gbrain sync status` name the command for each way on; each command, run as
 * printed, settles it. The same holds for the shared publish, the shared pull and `gbrain sources push`, after the
 * reflog is gone too. Ordinary work goes on: commits from another machine, a first push, a new branch, a shallow
 * clone, a remote pushed to at another URL, a remote that can't be reached. The record of what the remote had holds in
 * another worktree, without a reflog, and when the remote is replaced between two attempts of one push.
 * Seams: real repositories and bare remotes; the shared publish's child runs this checkout's own CLI.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { getLastPushOutcome } from '../src/core/brain-repo-durability.ts';
import { commitAndPush, pullShared } from '../src/core/git/commit-push.ts';
import { keepRemoteHad } from '../src/core/brain-copy/own-checkouts.ts';
import { reconcileCheckout } from '../src/core/git/reconcile.ts';
import { askSync, pushesElsewhere, readUpstreamReplaced } from '../src/core/git/upstream-history.ts';
import { runPersistenceEffects } from '../src/core/persistence/effects.ts';
import { operationsByName } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { submitForgetMutation, submitRememberMutation } from '../src/core/persistence/memory-mutations.ts';
import type { Notice } from '../src/core/agent-output.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { resolveRepairScope } from '../src/core/repair/core.ts';
import { retrySourceParkedPushes } from '../src/core/persistence/git-durability-administration.ts';
import { localHostId } from '../src/core/persistence/identity.ts';
import { readSyncStatus } from '../src/core/persistence/sync-status.ts';
import { refreshWorktree } from '../src/core/persistence/worktree-refresh.ts';
import { noteUpstreamFromDatabase, upstreamInDatabase } from '../src/core/sync-upstream-rewrite.ts';
import { workspacePush } from '../src/core/workspace-push.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { commitFile, git, page, withRefreshFixture, type RefreshFixture } from './helpers/worktree-refresh-fixture.ts';

const backends = testBackends();
const engines: BrainEngine[] = [];
let closePostgres: (() => Promise<void>) | undefined;
const bin = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-replaced-bin-')));
const childCli = join(bin, 'gbrain');
const dirs: string[] = [];

beforeAll(async () => {
  writeFileSync(childCli, `#!/bin/sh\nexec '${process.execPath}' '${join(import.meta.dir, '..', 'src', 'cli.ts')}' "$@"\n`);
  chmodSync(childCli, 0o755);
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
  for (const engine of engines) if (engine.kind === 'pglite') await engine.disconnect();
  await closePostgres?.();
  rmSync(bin, { recursive: true, force: true });
});
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const env = (home: string) => ({ GBRAIN_JOB_CHILD_CLI: childCli, GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1', GBRAIN_HOME: home, HOME: home,
  DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_PUBLISH_LOCK_WAIT_SECONDS: '5' });
const has = (root: string, sha: string, tip: string) => { try { git(root, 'merge-base', '--is-ancestor', sha, tip); return true; } catch { return false; } };
const code = async (run: () => unknown) => { try { await run(); } catch (e) { return e as { code: string; message: string; suggestion: string }; } throw new Error('expected a refusal'); };
/** Runs a printed command as given; `gbrain` is this checkout's CLI. */
const run = (argv: string[]) => {
  const out = Bun.spawnSync(argv, { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GIT_AUTHOR_NAME: 'Example', GIT_AUTHOR_EMAIL: 'example@example.invalid', GIT_COMMITTER_NAME: 'Example', GIT_COMMITTER_EMAIL: 'example@example.invalid' } });
  expect(`${out.exitCode} ${out.exitCode ? `${out.stdout}${out.stderr}` : ''}`.trim()).toBe('0');
};
const printed = (text: string, start: string) => text.slice(text.indexOf(start)).split(/\. |\.$| once\./)[0]!.trim().split(' ');

describe('a save on a managed source', () => {
  const PURGED = 'alpha/purged.md';
  const managed = (fn: (f: RefreshFixture & { tip(): string; save(slug: string): Promise<void>; effects(): Promise<string[]>; idle(): Promise<void> }) => Promise<void>) => async () => {
    for (const engine of engines) {
      await withEnv({ ...env(''), GBRAIN_HOME: undefined, HOME: process.env.HOME }, () => withRefreshFixture(engine, async f => {
        await engine.executeRaw("UPDATE persistence_host_bindings SET git_durability='enabled' WHERE worktree_id=$1::uuid", [f.worktreeId]);
        git(f.root, 'config', 'user.name', 'Example'); git(f.root, 'config', 'user.email', 'example@example.invalid');
        const settle = async () => {
          for (let i = 0; i < 3; i++) {
            await engine.executeRaw("UPDATE persistence_effects SET next_attempt_at=now() WHERE worktree_id=$1::uuid AND state='queued'", [f.worktreeId]);
            await runPersistenceEffects(engine, f.ctx(f.alpha).config, { hostId: localHostId(), limit: 20 });
          }
        };
        // A save's own answer starts its effects too, so a check of them, or a git command run by hand, waits until none is at work.
        const idle = async () => {
          for (let i = 0; i < 100; i++) {
            await settle();
            if (!(await engine.executeRaw("SELECT 1 FROM persistence_effects WHERE worktree_id=$1::uuid AND state IN ('queued','running')", [f.worktreeId])).length) return;
            await Bun.sleep(100);
          }
          throw new Error('effects still at work');
        };
        await fn({ ...f, idle, tip: () => git(f.remote, 'rev-parse', 'refs/heads/main'),
          save: async slug => { await f.put(f.alpha, slug, page(slug, `Saved as ${slug}.`)); await idle(); },
          effects: async () => (await engine.executeRaw<{ s: string }>(`SELECT state||':'||COALESCE(data->'parked'->0->>'error_code',error_code,'') AS s FROM persistence_effects
            WHERE worktree_id=$1::uuid AND kind='git' ORDER BY id`, [f.worktreeId])).map(r => r.s) });
      }));
    }
  };

  test('the remote dropped a document: saves wait, nothing old goes back, and taking over the new history as printed goes on', managed(async f => {
    f.push(PURGED, page('Purged', 'Taken out of the remote later.'));
    await refreshWorktree(f.engine, f.alpha);
    const purged = f.head();
    await f.save('first-note');
    expect(await f.effects()).toEqual(['committed:']);
    expect(f.tip()).toBe(f.head());

    git(f.upstream, 'reset', '-q', '--hard', 'HEAD~1');
    const replaced = commitFile(f.upstream, 'alpha/two.md', page('Alpha two', 'The new history.'));
    git(f.upstream, 'push', '-q', '--force', 'origin', 'main');
    await f.save('second-note');
    await f.save('third-note');
    expect(f.tip()).toBe(replaced);
    expect((await f.effects()).slice(1)).toEqual(['failed:upstream_rewritten', 'failed:upstream_rewritten']);
    expect(existsSync(join(f.root, 'alpha/third-note.md'))).toBe(true);
    expect(git(f.root, 'status', '--porcelain')).toBe('');
    expect((await f.engine.getPage('third-note', { sourceId: f.alpha }))?.compiled_truth).toContain('Saved as third-note.');

    const [hold] = (await readSyncStatus(f.engine, f.alpha)).git_push_holds;
    expect(hold).toMatchObject({ parked: 2, retrying: 0, codes: ['upstream_rewritten'] });
    expect(hold!.fix).toMatchObject({ ask_user: true, actor: 'user' });
    expect(hold!.fix.user_message).toContain('The history of origin/main was replaced');
    expect(hold!.fix.user_message).toContain('keeps the 2 commit(s) made here since');
    expect(hold!.fix.user_message).toContain(`--expect-remote ${replaced}`);
    expect(hold!.fix.argv!.slice(0, 5)).toEqual(['git', '-C', f.root, 'rebase', '--onto']);

    const told = async (remote: boolean) => {
      const notices: Notice[] = [];
      await submitPageMutation({ ...f.ctx(f.alpha), remote, emitNotice: notice => { notices.push(notice); } }, { operation: 'put_page', params: { slug: `told-${remote}`, content: page('Told', 'Told once.'), request_id: crypto.randomUUID() } });
      return notices.filter(notice => notice.code === 'git_history_replaced');
    };
    expect(await told(false)).toEqual([expect.objectContaining({ fix: expect.objectContaining({ argv: hold!.fix.argv }), dedupe_key: f.alpha })]);
    const [remote] = await told(true);
    expect(remote!.fix!.argv).toEqual(['gbrain', 'sync', 'status', '--source', f.alpha]);
    expect(JSON.stringify(remote)).not.toContain(f.root);

    const fact = await submitRememberMutation(f.ctx(f.alpha), { fact: 'Prefers tea.', kind: 'preference', request_id: crypto.randomUUID() });
    for (const write of [
      (ctx: OperationContext) => submitForgetMutation(ctx, 'forget', { id: String(fact.id), request_id: crypto.randomUUID(), wait_ms: 30_000 }),
      (ctx: OperationContext) => operationsByName.add_timeline_entry!.handler(ctx, { slug: 'second-note', date: '2026-01-02', summary: 'Met.', request_id: crypto.randomUUID(), wait_ms: 30_000 }),
    ]) {
      const notices: Notice[] = [];
      await write({ ...f.ctx(f.alpha), emitNotice: notice => { notices.push(notice); } });
      expect(notices).toContainEqual(expect.objectContaining({ code: 'git_history_replaced', dedupe_key: f.alpha }));
    }

    const refresh = await code(() => refreshWorktree(f.engine, f.alpha)) as unknown as { code: string; fix: { argv: string[]; user_message: string } };
    expect(refresh.code).toBe('refresh_diverged');
    expect(refresh.fix.argv).toEqual(hold!.fix.argv!);
    expect(refresh.fix.user_message).toContain(`--expect-remote ${replaced}`);

    await f.idle();
    run(hold!.fix.argv!);
    expect((await readSyncStatus(f.engine, f.alpha)).git_push_holds[0]!.fix.argv).toContain('--parked-pushes');
    await retrySourceParkedPushes(f.engine, f.alpha, false);
    await f.save('fourth-note');
    expect([...new Set(await f.effects())]).toEqual(['committed:']);
    expect(f.tip()).toBe(f.head());
    expect(has(f.root, replaced, 'HEAD')).toBe(true);
    expect(has(f.root, purged, 'HEAD')).toBe(false);
    expect(git(f.remote, 'ls-tree', '-r', '--name-only', 'main').split('\n')).toEqual(expect.arrayContaining(['alpha/two.md', 'alpha/second-note.md', 'alpha/third-note.md', 'alpha/fourth-note.md']));
    expect(git(f.remote, 'ls-tree', '-r', '--name-only', 'main')).not.toContain('purged');
    await refreshWorktree(f.engine, f.alpha);
    expect((await readSyncStatus(f.engine, f.alpha)).git_push_holds).toEqual([]);
  }), 240_000);

  test('the remote was set back: saves wait, and putting the old history back as printed goes on', managed(async f => {
    const kept = f.tip();
    f.push(PURGED, page('Purged', 'Taken out of the remote later.'));
    await refreshWorktree(f.engine, f.alpha);
    git(f.remote, 'update-ref', 'refs/heads/main', kept);
    await f.save('first-note');
    expect(f.tip()).toBe(kept);
    expect(await f.effects()).toEqual(['failed:upstream_rewritten']);
    const fix = (await readSyncStatus(f.engine, f.alpha)).git_push_holds[0]!.fix;
    run(printed(fix.user_message!, 'gbrain git commit-push'));
    expect(f.tip()).toBe(f.head());
    await retrySourceParkedPushes(f.engine, f.alpha, false);
    await f.save('second-note');
    expect(await f.effects()).toEqual(['committed:', 'committed:']);
    expect(git(f.remote, 'ls-tree', '-r', '--name-only', 'main')).toContain('purged');
  }), 240_000);

  test('the branch is gone: the answer to a save says that the named command brings back what was taken out', managed(async f => {
    git(f.remote, 'update-ref', '-d', 'refs/heads/main');
    await f.save('first-note');
    const notices: Notice[] = [];
    await submitPageMutation({ ...f.ctx(f.alpha), emitNotice: notice => { notices.push(notice); } }, { operation: 'put_page', params: { slug: 'told', content: page('Told', 'Told once.'), request_id: crypto.randomUUID() } });
    const { why, fix } = notices.find(notice => notice.code === 'git_history_replaced')!;
    expect(fix!.argv!.slice(0, 5)).toEqual(['git', '-C', f.root, 'push', 'origin']);
    expect(why).toContain('What the command does: Creates the branch again with this checkout\'s history, and with what somebody took out');
    await f.idle();
    expect(() => f.tip()).toThrow();
  }), 240_000);

  /** A commit made by hand is pushed, the remote set back, and Git's own records of the remote are gone. What is left of them is up to the test. */
  const takenOut = (f: RefreshFixture & { tip(): string }, name: string) => {
    const kept = f.tip(), old = commitFile(f.root, `alpha/${name}.md`, page('By hand', 'Taken out of the remote later.'));
    git(f.remote, 'update-ref', 'refs/heads/main', kept);
    for (const ref of git(f.root, 'for-each-ref', '--format=%(refname)', 'refs/remotes/origin/main', 'refs/gbrain', 'refs/worktree/gbrain').split('\n').filter(Boolean)) git(f.root, 'update-ref', '-d', ref);
    rmSync(join(f.root, '.git/logs/refs/remotes'), { recursive: true, force: true });
    git(f.root, 'fetch', '-q');
    return { kept, old };
  };
  const baseline = (f: RefreshFixture, sha: string | null) => f.engine.updateSourceConfig(f.alpha, { upstream_baseline: sha && { sha, tracking_ref: 'refs/remotes/origin/main', recorded_at: new Date().toISOString() } });

  test('only the database, or the Rust engine\'s note, still knows what the remote had: saves and the refresh wait until it is settled', managed(async f => {
    for (const who of ['database', 'rust']) {
      await f.save(`before-${who}`);
      const { kept, old } = takenOut(f, who);
      await baseline(f, who === 'database' ? old : null);
      if (who === 'rust') git(f.root, 'update-ref', 'refs/worktree/gbrain/unknown/origin/main', old);
      expect((await code(() => refreshWorktree(f.engine, f.alpha))).code).toBe('refresh_diverged');
      expect([who, f.tip()]).toEqual([who, kept]);
      await f.save(`after-${who}`);
      expect([who, f.tip(), (await f.effects()).at(-1)]).toEqual([who, kept, 'failed:upstream_rewritten']);
      // What was only known to be here may never have been sent, so the printed way on leaves nothing out.
      const [hold] = (await readSyncStatus(f.engine, f.alpha)).git_push_holds;
      expect(hold!.fix.argv).toContain(who === 'rust' ? 'log' : 'rebase');
      git(f.root, 'push', '-q', 'origin', 'main');
      await retrySourceParkedPushes(f.engine, f.alpha, false);
      await f.save(`again-${who}`);
      expect([who, f.tip(), (await f.effects()).at(-1)]).toEqual([who, f.head(), 'committed:']);
    }
  }), 240_000);

  test('the database knows a later commit than the local branch has: what was taken out before it stays out', managed(async f => {
    await f.save('before');
    const { kept, old } = takenOut(f, 'by-hand');
    await baseline(f, commitFile(f.root, 'alpha/later.md', page('Later', 'Taken out too.')));
    git(f.root, 'reset', '-q', '--hard', old);
    await f.save('after');
    expect([f.tip(), (await f.effects()).at(-1)]).toEqual([kept, 'failed:upstream_rewritten']);
  }), 240_000);

  test('what the database knows does not take the place of what Git\'s notes know', managed(async f => {
    await f.save('before');
    const { old } = takenOut(f, 'by-hand');
    git(f.root, 'update-ref', 'refs/gbrain/had/origin/main', old);
    git(f.upstream, 'pull', '-q');
    const other = commitFile(f.upstream, 'alpha/other.md', page('Other', 'The new history.'));
    git(f.upstream, 'push', '-q', 'origin', 'main');
    git(f.root, 'fetch', '-q');
    git(f.root, 'merge', '-q', '--no-edit', 'origin/main');
    await baseline(f, other);
    await f.save('after');
    expect([f.tip(), (await f.effects()).at(-1)]).toEqual([other, 'failed:upstream_rewritten']);
  }), 240_000);

  test('a refresh of another source in the worktree, and one on another branch since, still say what the remote had', managed(async f => {
    f.push('alpha/taken-in.md', page('Taken in', 'Taken out of the remote later.'));
    f.push('alpha/taken-in-too.md', page('Taken in too', 'Taken out as well.'));
    await refreshWorktree(f.engine, f.alpha);
    const old = git(f.root, 'rev-parse', 'HEAD~1'), kept = git(f.root, 'rev-parse', 'HEAD~2');
    // The rows as an older refresh of the other source, and a newer one of a branch that lacks the commit, leave them.
    await f.engine.executeRaw('UPDATE persistence_worktree_refreshes SET source_ids = $2::text[] WHERE worktree_id = $1::uuid', [f.worktreeId, [f.beta]]);
    // The branch doesn't have the very commit any more, only what came with it.
    git(f.root, 'commit', '-q', '--amend', '-m', 'Amended');
    await f.engine.executeRaw(`INSERT INTO persistence_worktree_refreshes SELECT (jsonb_populate_record(r, jsonb_build_object('id', gen_random_uuid(), 'target_head', $2::text, 'created_at', now() + interval '1 minute'))).*
      FROM persistence_worktree_refreshes r WHERE worktree_id = $1::uuid ORDER BY created_at DESC LIMIT 1`, [f.worktreeId, commitFile(f.upstream, 'alpha/elsewhere.md', page('Elsewhere', 'On another branch.'))]);
    await baseline(f, null);
    git(f.remote, 'update-ref', 'refs/heads/main', kept);
    for (const ref of git(f.root, 'for-each-ref', '--format=%(refname)', 'refs/remotes/origin/main', 'refs/gbrain', 'refs/worktree/gbrain').split('\n').filter(Boolean)) git(f.root, 'update-ref', '-d', ref);
    rmSync(join(f.root, '.git/logs/refs/remotes'), { recursive: true, force: true });
    git(f.root, 'fetch', '-q');
    await f.save('after');
    expect([f.tip(), (await f.effects()).at(-1), has(f.root, old, 'HEAD')]).toEqual([kept, 'failed:upstream_rewritten', true]);
  }), 240_000);

  test('a commit that perhaps was never sent is not left out by the printed way on, also after the last one was amended', managed(async f => {
    await f.save('before');
    const { kept } = takenOut(f, 'never-sent');
    commitFile(f.root, 'alpha/newest.md', page('Newest', 'Never sent either.'));
    git(f.root, 'update-ref', 'refs/worktree/gbrain/unknown/origin/main', 'HEAD');
    git(f.root, 'commit', '-q', '--amend', '-m', 'Amended');
    await f.save('after');
    const [hold] = (await readSyncStatus(f.engine, f.alpha)).git_push_holds;
    expect([f.tip(), hold!.codes, hold!.fix.argv!.includes('rebase')]).toEqual([kept, ['upstream_rewritten'], false]);
  }), 240_000);

  test('a note from the database stays until a newer one contains it, whatever another source knows', managed(async f => {
    await f.save('before');
    const { kept, old } = takenOut(f, 'by-hand');
    const notes = () => git(f.root, 'for-each-ref', '--format=%(objectname)', 'refs/worktree/gbrain/known-*/origin/main').split('\n').filter(Boolean);
    const note = async (sha: string) => { await baseline(f, sha); await noteUpstreamFromDatabase(f.engine, f.alpha, f.root); return notes(); };
    expect(await note(old)).toEqual([old]);
    expect(await note(kept)).toEqual([old]);
    const next = commitFile(f.root, 'alpha/next.md', page('Next', 'Taken out as well.'));
    const lock = join(f.root, `.git/refs/worktree/gbrain/known-${next}/origin/main.lock`);
    mkdirSync(join(lock, '..'), { recursive: true });
    writeFileSync(lock, '');
    expect(await note(next)).toEqual([old]);
    rmSync(lock);
    expect(await note(next)).toEqual([next]);
    await baseline(f, kept);
    await f.save('after');
    expect([f.tip(), (await f.effects()).at(-1)]).toEqual([kept, 'failed:upstream_rewritten']);
  }), 240_000);

  test('the way back from the Rust engine keeps the later of two records, and tells every worktree', managed(async f => {
    await f.save('before');
    const { kept, old } = takenOut(f, 'by-hand');
    await baseline(f, old);
    git(f.root, 'update-ref', 'refs/worktree/gbrain/had/origin/main', kept);
    await keepRemoteHad(f.engine);
    expect((await upstreamInDatabase(f.engine, f.alpha, 'refs/remotes/origin/main')).baseline).toBe(old);
    git(f.root, 'update-ref', 'refs/worktree/gbrain/had/origin/main', old);
    await baseline(f, kept);
    await keepRemoteHad(f.engine);
    expect((await upstreamInDatabase(f.engine, f.alpha, 'refs/remotes/origin/main')).baseline).toBe(old);
    const linked = join(f.root, '..', `linked-${crypto.randomUUID()}`);
    git(f.root, 'worktree', 'add', '-q', '-b', 'second', linked);
    git(linked, 'config', 'branch.second.remote', 'origin'); git(linked, 'config', 'branch.second.merge', 'refs/heads/main');
    // The checkout itself can be on another branch when the brain comes back.
    for (const ref of git(f.root, 'for-each-ref', '--format=%(refname)', 'refs/gbrain').split('\n').filter(Boolean)) git(f.root, 'update-ref', '-d', ref);
    git(f.root, 'switch', '-q', '-c', 'scratch');
    await keepRemoteHad(f.engine);
    git(f.root, 'switch', '-q', 'main');
    expect((await code(() => commitAndPush({ repo: linked, pushOnly: true }))).code).toBe('upstream_rewritten');
    expect(f.tip()).toBe(kept);
    git(f.root, 'worktree', 'remove', '--force', linked);
  }), 240_000);

  test('the branch is gone: saves wait, and the printed push brings it back', managed(async f => {
    git(f.remote, 'update-ref', '-d', 'refs/heads/main');
    await f.save('first-note');
    expect(() => f.tip()).toThrow();
    expect(await f.effects()).toEqual(['failed:upstream_rewritten']);
    const fix = (await readSyncStatus(f.engine, f.alpha)).git_push_holds[0]!.fix;
    expect(fix.user_message).toContain('origin/main was there and is gone');
    run(fix.argv!);
    await retrySourceParkedPushes(f.engine, f.alpha, false);
    await f.save('second-note');
    expect(await f.effects()).toEqual(['committed:', 'committed:']);
    expect(f.tip()).toBe(f.head());
  }), 240_000);

  test('a refresh in a checkout that holds only the newest remote commit gets the rest instead of calling the history replaced', managed(async f => {
    f.push('alpha/two.md', page('Alpha two', 'From another machine.'));
    const target = f.push('alpha/three.md', page('Alpha three', 'From another machine.'));
    git(f.root, 'fetch', '-q', '--depth', '1', f.remote, '+refs/heads/main:refs/remotes/origin/main');
    expect(git(f.root, 'rev-parse', '--is-shallow-repository')).toBe('true');
    await refreshWorktree(f.engine, f.alpha);
    expect(f.head()).toBe(target);
    expect((await f.engine.getPage('two', { sourceId: f.alpha }))?.compiled_truth).toContain('From another machine.');
  }), 240_000);

  test('after the take-over a page only the old history had stays, and one repair command makes it writable again', managed(async f => {
    await f.save('first-note');
    git(f.upstream, 'commit', '-q', '--allow-empty', '--amend', '-m', 'The new history'); git(f.upstream, 'push', '-q', '--force', 'origin', 'main');
    await f.save('second-note');
    const [waits] = (await readSyncStatus(f.engine, f.alpha)).git_push_holds;
    await f.idle();
    run(waits!.fix.argv!);
    await retrySourceParkedPushes(f.engine, f.alpha, false);
    await f.idle();
    await refreshWorktree(f.engine, f.alpha);
    expect((await f.engine.getPage('first-note', { sourceId: f.alpha }))?.compiled_truth).toContain('Saved as first-note.');
    expect((await readSyncStatus(f.engine, f.alpha)).holds).toMatchObject([{ code: 'file_drift', slug: 'first-note' }]);
    const again = () => submitPageMutation(f.ctx(f.alpha), { operation: 'put_page', params: { slug: 'first-note', content: page('First', 'Saved again.'), request_id: crypto.randomUUID(), force: true } });
    const refused = await code(again);
    expect(refused.suggestion).toContain(`gbrain repair file-drift --source ${f.alpha} --slug first-note --prefer database`);
    const repair = async (expect?: string) => (await repairRunner(f.engine, { apply: expect !== undefined, logger: f.ctx(f.alpha).logger })).run('file-drift', await resolveRepairScope(f.engine, f.alpha),
      { explicit: true, sourceFlag: f.alpha, slugs: ['first-note'], prefer: 'database', ...(expect ? { expect } : {}) });
    expect(await repair((await repair()).preview_hash!)).toMatchObject({ applied: 1, failed: [] });
    await again();
    await f.idle();
    expect(git(f.remote, 'show', 'main:alpha/first-note.md')).toContain('Saved again.');
    await refreshWorktree(f.engine, f.alpha);
    expect((await readSyncStatus(f.engine, f.alpha)).holds).toEqual([]);
  }), 240_000);

  test('another machine pushed: the save is merged and pushed as before', managed(async f => {
    f.push('beta/theirs.md', page('Theirs', 'From another machine.'));
    await f.save('first-note');
    expect(await f.effects()).toEqual(['committed:']);
    expect(git(f.remote, 'ls-tree', '-r', '--name-only', 'main').split('\n')).toEqual(expect.arrayContaining(['beta/theirs.md', 'alpha/first-note.md']));
  }), 240_000);
});

describe('a checkout gbrain does not manage', () => {
  interface Pair { home: string; root: string; other: string; remote: string; tip(): string }
  function pair(): Pair {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-replaced-'))); dirs.push(home);
    const remote = join(home, 'remote.git'), root = join(home, 'brain'), other = join(home, 'other');
    git(home, 'init', '-q', '--bare', '-b', 'main', remote);
    git(home, 'clone', '-q', remote, other); git(other, 'checkout', '-q', '-B', 'main');
    commitFile(other, 'one.md', 'One\n'); commitFile(other, 'purged.md', 'Taken out later\n'); git(other, 'push', '-q', '-u', 'origin', 'main');
    git(home, 'clone', '-q', remote, root);
    for (const dir of [root, other]) { git(dir, 'config', 'user.name', 'Example'); git(dir, 'config', 'user.email', 'example@example.invalid'); }
    return { home, root, other, remote, tip: () => git(remote, 'rev-parse', 'refs/heads/main') };
  }
  const replace = (p: Pair) => { git(p.other, 'reset', '-q', '--hard', 'HEAD~1'); const sha = commitFile(p.other, 'two.md', 'Two\n'); git(p.other, 'push', '-q', '--force', 'origin', 'main'); return sha; };
  const save = (p: Pair, name = 'mine.md') => { writeFileSync(join(p.root, name), 'Mine\n'); return commitAndPush({ repo: p.root, cwd: p.root, paths: [name], message: `save ${name}` }); };
  const at = (fn: (p: Pair) => unknown) => async () => { const p = pair(); await withEnv(env(p.home), async () => { await fn(p); }); };

  test('commit-push refuses, keeps the commit, and doctor and the next save say why until it is settled', at(async p => {
    const old = git(p.root, 'rev-parse', 'HEAD'), now = replace(p);
    const refused = await code(() => save(p));
    expect(refused.code).toBe('upstream_rewritten');
    expect(refused.message).toContain(`it doesn't have the commit ${old} any more`);
    expect(p.tip()).toBe(now);
    expect(git(p.root, 'log', '-1', '--format=%s')).toBe('save mine.md');
    expect(getLastPushOutcome('main', p.root)).toMatchObject({ status: 'needs_attention', source: 'upstream_rewritten' });
    run(printed(refused.suggestion, 'git -C'));
    expect(readUpstreamReplaced(p.root)).toBeNull();
    expect(save(p, 'more.md').outcome).toBe('pushed');
    expect(git(p.remote, 'ls-tree', '-r', '--name-only', 'main').split('\n')).toEqual(['mine.md', 'more.md', 'one.md', 'two.md']);
  }), 60_000);

  test('after the printed push of a deleted branch doctor names the command that ends its message', at(async p => {
    git(p.remote, 'update-ref', '-d', 'refs/heads/main');
    const refused = await code(() => commitAndPush({ repo: p.root, pushOnly: true }));
    run(printed(refused.suggestion, 'git -C'));
    const said = getLastPushOutcome('main', p.root).detail;
    expect(said).toContain('If the branch is there again already');
    run(said.slice(said.lastIndexOf('gbrain git commit-push')).split(': it checks')[0]!.split(' '));
    expect(readUpstreamReplaced(p.root)).toBeNull();
  }), 60_000);

  test('a rewind the person already fetched, and one found after the reflog is gone, still wait', at(async p => {
    const kept = git(p.root, 'rev-parse', 'HEAD~1');
    save(p);
    git(p.remote, 'update-ref', 'refs/heads/main', kept);
    git(p.root, 'fetch', '-q');
    rmSync(join(p.root, '.git/logs/refs/remotes'), { recursive: true, force: true });
    expect((await code(() => save(p, 'more.md'))).code).toBe('upstream_rewritten');
    expect((await code(() => commitAndPush({ repo: p.root, pushOnly: true }))).code).toBe('upstream_rewritten');
    expect(p.tip()).toBe(kept);
  }), 60_000);

  test('the pull does not merge the replaced history, so no later push sends it', at(async p => {
    commitFile(p.root, 'mine.md', 'Mine\n');
    const head = git(p.root, 'rev-parse', 'HEAD');
    replace(p);
    expect((await code(() => pullShared(p.root))).code).toBe('upstream_rewritten');
    expect((await code(() => pullShared(p.root))).code).toBe('upstream_rewritten');
    expect(git(p.root, 'rev-parse', 'HEAD')).toBe(head);
  }), 60_000);

  test('sources push refuses a replaced, a rewound and a deleted branch', at(async p => {
    const kept = git(p.root, 'rev-parse', 'HEAD~1');
    const push = async (name: string) => { writeFileSync(join(p.root, name), 'Mine\n'); return workspacePush({ dir: p.root, branch: 'main', allowUnverifiedRemote: true }); };
    expect((await push('mine.md')).status).toBe('pushed');
    git(p.remote, 'update-ref', 'refs/heads/main', kept);
    const rewound = await push('more.md');
    expect(rewound).toMatchObject({ ok: false, status: 'push_failed', code: 'upstream_rewritten' });
    expect(p.tip()).toBe(kept);
    const now = replace(p);
    expect((await push('third.md')).reason).toContain('was replaced');
    expect(p.tip()).toBe(now);
    git(p.remote, 'update-ref', '-d', 'refs/heads/main');
    expect((await push('fourth.md')).reason).toContain('was there and is gone');
    expect(() => p.tip()).toThrow();
  }), 60_000);

  test('a first push, a new branch and a remote that cannot be reached behave as before', at(async p => {
    const empty = join(p.home, 'empty.git');
    git(p.home, 'init', '-q', '--bare', '-b', 'main', empty);
    git(p.root, 'remote', 'add', 'backup', empty); git(p.root, 'config', 'branch.main.remote', 'backup');
    expect(save(p).outcome).toBe('pushed');
    git(p.root, 'config', 'branch.main.remote', 'origin');
    git(p.root, 'checkout', '-q', '-b', 'topic'); git(p.root, 'config', 'branch.topic.remote', 'origin'); git(p.root, 'config', 'branch.topic.merge', 'refs/heads/topic');
    expect(save(p, 'more.md').outcome).toBe('pushed');
    renameSync(p.remote, `${p.remote}.away`);
    expect((await code(() => save(p, 'third.md'))).code).toBe('push_unconfirmed');
    renameSync(`${p.remote}.away`, p.remote);
    expect(commitAndPush({ repo: p.root, pushOnly: true }).outcome).toBe('pushed');
  }), 60_000);

  test('a shallow clone that fetched only the newest commit gets the rest and pushes', at(async p => {
    const shallow = join(p.home, 'shallow');
    git(p.home, 'clone', '-q', '--depth', '1', `file://${p.remote}`, shallow);
    git(shallow, 'config', 'user.name', 'Example'); git(shallow, 'config', 'user.email', 'example@example.invalid');
    commitFile(p.other, 'two.md', 'Two\n'); commitFile(p.other, 'three.md', 'Three\n'); git(p.other, 'push', '-q');
    git(shallow, 'fetch', '-q', '--depth', '1');
    expect(save({ ...p, root: shallow }).outcome).toBe('pushed');
    expect(git(p.remote, 'ls-tree', '-r', '--name-only', 'main').split('\n')).toEqual(['mine.md', 'one.md', 'purged.md', 'three.md', 'two.md']);
  }), 60_000);

  test('a shallow clone that cannot get the rest of the history tries again later and settles nothing', at(async p => {
    const shallow = join(p.home, 'shallow');
    git(p.home, 'clone', '-q', '--depth', '1', `file://${p.remote}`, shallow);
    git(shallow, 'config', 'user.name', 'Example'); git(shallow, 'config', 'user.email', 'example@example.invalid');
    commitFile(p.other, 'two.md', 'Two\n'); commitFile(p.other, 'three.md', 'Three\n'); git(p.other, 'push', '-q');
    git(shallow, 'fetch', '-q', '--depth', '1');
    renameSync(p.remote, `${p.remote}.away`);
    expect(await code(() => pullShared(shallow))).toMatchObject({ code: expect.not.stringMatching('upstream_rewritten') });
    expect(readUpstreamReplaced(shallow)).toBeNull();
  }), 60_000);

  test('another worktree of the repository knows it too, after a prune took the tracking ref and its reflog', at(async p => {
    const linked = join(p.home, 'linked');
    save(p);
    git(p.root, 'worktree', 'add', '-q', '-b', 'second', linked);
    git(p.remote, 'update-ref', '-d', 'refs/heads/main');
    git(p.root, 'fetch', '-q', '--prune');
    git(linked, 'config', 'branch.second.remote', 'origin'); git(linked, 'config', 'branch.second.merge', 'refs/heads/main');
    expect((await code(() => commitAndPush({ repo: linked, pushOnly: true }))).code).toBe('upstream_rewritten');
    expect(() => p.tip()).toThrow();
  }), 60_000);

  test('sources push reads what the remote had before its own fetch replaces it, also without a reflog', at(async p => {
    const kept = git(p.root, 'rev-parse', 'HEAD~1');
    git(p.root, 'config', 'core.logAllRefUpdates', 'false');
    rmSync(join(p.root, '.git/logs'), { recursive: true, force: true });
    git(p.root, 'config', 'branch.main.remote', 'elsewhere');
    git(p.remote, 'update-ref', 'refs/heads/main', kept);
    writeFileSync(join(p.root, 'mine.md'), 'Mine\n');
    expect(await workspacePush({ dir: p.root, branch: 'main', allowUnverifiedRemote: true })).toMatchObject({ ok: false });
    expect(p.tip()).toBe(kept);
  }), 60_000);

  test('a remote replaced between two attempts of a push that settles a conflict does not get the replaced commit back', at(async p => {
    const kept = p.tip();
    commitFile(p.other, 'one.md', 'Theirs\n'); git(p.other, 'push', '-q');
    const theirs = p.tip();
    commitFile(p.root, 'one.md', 'Mine\n');
    git(p.root, 'fetch', '-q');
    const hook = join(p.root, '.git/hooks/pre-push');
    writeFileSync(hook, `#!/bin/sh\nunset GIT_DIR GIT_WORK_TREE\ngit -C '${p.remote}' update-ref refs/heads/main ${kept}\n`); chmodSync(hook, 0o755);
    const refused = await code(() => commitAndPush({ repo: p.root, pushOnly: true, expectRemote: theirs, resolutions: new Map([['one.md', { kind: 'ours' }]]) }));
    expect(refused.code).toBe('push_unconfirmed');
    expect(p.tip()).toBe(kept);
  }), 60_000);

  test('settling a conflict with a remote that was set back since does not rebuild and send what was taken out', at(async p => {
    const kept = git(p.root, 'rev-parse', 'HEAD~1');
    commitFile(p.other, 'purged.md', `token ${'ghp_' + 'Zt4q'.repeat(9)}\n`); git(p.other, 'push', '-q');
    git(p.root, 'pull', '-q', '--ff-only');
    commitFile(p.other, 'one.md', 'Theirs\n'); git(p.other, 'push', '-q');
    const theirs = p.tip();
    commitFile(p.root, 'one.md', 'Mine\n');
    const mine = git(p.root, 'rev-parse', 'HEAD');
    git(p.remote, 'update-ref', 'refs/heads/main', kept);
    git(p.root, 'fetch', '-q');
    expect((await code(() => commitAndPush({ repo: p.root, pushOnly: true, expectRemote: theirs, resolutions: new Map([['one.md', { kind: 'ours' }]]) }))).code).toBe('upstream_rewritten');
    expect(p.tip()).toBe(kept);
    expect(git(p.root, 'rev-parse', 'HEAD')).toBe(mine);
  }), 60_000);

  test('the pull knows what the remote had without a reflog, and a pull from another branch says nothing about the checkout itself', at(async p => {
    const kept = git(p.root, 'rev-parse', 'HEAD~1');
    git(p.root, 'config', 'core.logAllRefUpdates', 'false');
    rmSync(join(p.root, '.git/logs'), { recursive: true, force: true });
    commitFile(p.root, 'mine.md', 'Mine\n');
    const head = git(p.root, 'rev-parse', 'HEAD');
    git(p.root, 'push', '-q', 'origin', 'HEAD~1:refs/heads/backup');
    git(p.other, 'reset', '-q', '--hard', kept); commitFile(p.other, 'two.md', 'Two\n');
    git(p.other, 'push', '-q', '--force', 'origin', 'main', 'main:backup');
    const refused = await code(() => pullShared(p.root, { remoteBranch: 'backup' }));
    expect(refused.code).toBe('upstream_rewritten');
    expect(refused.suggestion).toContain('--branch backup');
    expect(refused.suggestion).not.toContain('rebase');
    expect(readUpstreamReplaced(p.root)).toBeNull();
    expect((await code(() => pullShared(p.root))).code).toBe('upstream_rewritten');
    expect(git(p.root, 'rev-parse', 'HEAD')).toBe(head);
  }), 60_000);

  test('a push to another branch by name refuses with the command for that branch, and says nothing about the checkout itself', at(async p => {
    const kept = git(p.root, 'rev-parse', 'HEAD~1');
    expect(commitAndPush({ repo: p.root, pushOnly: true, branch: 'backup' }).outcome).toBe('pushed');
    git(p.remote, 'update-ref', 'refs/heads/backup', kept);
    const refused = await code(() => commitAndPush({ repo: p.root, pushOnly: true, branch: 'backup' }));
    expect(refused.code).toBe('upstream_rewritten');
    expect(refused.suggestion).not.toContain('rebase');
    expect(getLastPushOutcome('main', p.root)?.source).not.toBe('upstream_rewritten');
    run(printed(refused.suggestion, 'gbrain git commit-push'));
    expect(git(p.remote, 'rev-parse', 'refs/heads/backup')).toBe(git(p.root, 'rev-parse', 'HEAD'));
  }), 60_000);

  test('one repository fetched and pushed at two addresses, with a second push address too, does not get back what was taken out', at(async p => {
    const mirror = join(p.home, 'mirror.git'), kept = p.tip();
    git(p.home, 'clone', '-q', '--bare', p.remote, mirror);
    git(p.root, 'config', 'remote.origin.pushurl', `file://${p.remote}`);
    git(p.root, 'config', '--add', 'remote.origin.pushurl', mirror);
    expect(save(p).outcome).toBe('pushed');
    git(p.remote, 'update-ref', 'refs/heads/main', kept);
    git(mirror, 'update-ref', 'refs/heads/main', kept);
    expect((await code(() => save(p, 'more.md'))).code).toBe('upstream_rewritten');
    expect(p.tip()).toBe(kept);
  }), 60_000);

  test('the same repository over HTTPS and SSH is one; another host or path is not', at(async p => {
    const fetched = 'https://github.com/alice-example/brain';
    const elsewhere = (...push: string[]) => askSync(pushesElsewhere('origin'), args => ({ code: 0, stdout: args.includes('--push') ? push.join('\n') : `${fetched}\n` }));
    for (const url of [`${fetched}.git`, 'git@github.com:alice-example/brain.git', 'ssh://git@github.com:22/alice-example/brain']) expect(elsewhere(url)).toBe(false);
    for (const url of ['git@gitlab.com:alice-example/brain.git', 'git@mirror:alice-example/brain.git', 'git@github.com:alice-example/other.git', join(p.home, 'mirror.git')]) expect(elsewhere(url)).toBe(true);
  }), 60_000);

  test('pushing to another repository than the one fetched from is not a replaced history', at(async p => {
    const mirror = join(p.home, 'mirror.git');
    git(p.home, 'clone', '-q', '--bare', p.remote, mirror);
    git(p.root, 'config', 'remote.origin.pushurl', mirror);
    expect(save(p).outcome).toBe('pushed');
    git(p.root, 'fetch', '-q');
    expect(save(p, 'more.md').outcome).toBe('pushed');
    expect(git(mirror, 'ls-tree', '-r', '--name-only', 'main').split('\n')).toEqual(['mine.md', 'more.md', 'one.md', 'purged.md']);
    commitFile(p.other, 'two.md', 'Two\n'); git(p.other, 'push', '-q');
    expect((await reconcileCheckout(p.root).catch((e: { code: string }) => ({ status: e.code }))).status).not.toBe('upstream_rewritten');
  }), 60_000);
});
