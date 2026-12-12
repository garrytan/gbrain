import { describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import * as bounded from '../src/core/bounded-child-exec.ts';
import { classifyItemFailure } from '../src/core/item-failure.ts';
import { resolveManagedSyncContext, syncGitAsync } from '../src/core/persistence/sync-discovery.ts';
import { drainManagedSync, isConnectionDrop } from '../src/core/persistence/sync-drain.ts';
import { classifySyncFault } from '../src/core/persistence/sync-fault-class.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { git, note, OPTS } from './helpers/moving-head-pass.ts';
import { withEnv } from './helpers/with-env.ts';

const topLevel = 'rev-parse --show-toplevel';
const pinHead = 'rev-parse HEAD --abbrev-ref HEAD';

function commitNote(root: string, name: string): string {
  writeFileSync(join(root, 'notes', `${name}.md`), note(name, `A synthetic ${name} note.`));
  git(root, 'add', `notes/${name}.md`);
  git(root, 'commit', '-qm', name);
  return git(root, 'rev-parse', 'HEAD');
}

function setup({ root }: { root: string }) {
  git(root, 'init', '-q');
  mkdirSync(join(root, 'notes'));
  commitNote(root, 'initial');
}

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return process.platform !== 'linux' || !bounded.linuxStatIsDead(readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch (error) {
    if (['ESRCH', 'ENOENT'].includes((error as NodeJS.ErrnoException).code!)) return false;
    throw error;
  }
}

interface Shim {
  signal: AbortSignal;
  calls: () => number;
  ticks: () => number;
}

async function withGitShim(command: string, mode: 'abort' | 'delay' | 'fail', run: (shim: Shim) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-sync-shim-'));
  const marker = join(dir, 'pids'), log = join(dir, 'calls');
  const stop = new AbortController();
  let ticks = 0, abortedAt = 0;
  let tree: number[] = [];
  try {
    writeFileSync(join(dir, 'git'), `#!/bin/sh
dir=\${0%/*}
case " $*" in
  *" rev-parse --verify --quiet HEAD") touch "$dir/unborn" ;;
  *" ${command}")
    echo call >> "$dir/calls"
    if [ "${mode}" = fail ]; then printf output; printf diagnostic >&2; exit 7; fi
    if [ ! -f "$dir/pids" ]; then
      sleep ${mode === 'abort' ? 5 : 0.4} &
      echo "$$ $!" > "$dir/pids"
      wait
    fi ;;
esac
PATH="$TEST_GIT_PATH" exec git "$@"
`, { mode: 0o755 });
    const calls = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').length : 0;
    const timer = setInterval(() => {
      if (stop.signal.aborted || !existsSync(marker)) return;
      const pids = readFileSync(marker, 'utf8').trim().split(' ').map(Number);
      if (pids.length !== 2 || !pids.every(running)) return;
      tree = pids;
      if (++ticks === 3 && mode === 'abort') {
        abortedAt = performance.now();
        stop.abort();
      }
    }, 10);
    try {
      await withEnv({ TEST_GIT_PATH: process.env.PATH, PATH: `${dir}${delimiter}${process.env.PATH}` },
        () => run({ signal: stop.signal, calls, ticks: () => ticks }));
      if (mode === 'abort') {
        expect(ticks).toBeGreaterThanOrEqual(3);
        expect(performance.now() - abortedAt).toBeLessThan(2500);
        expect(tree.map(running)).toEqual([false, false]);
        expect(existsSync(join(dir, 'unborn'))).toBe(false);
      }
    } finally { clearInterval(timer); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

describe.skipIf(process.platform === 'win32')('delegated managed sync with slow Git', () => {
  test('the context read yields to timers and abort stops Git and its child', () => managedBrain(async ({ engine }) => {
    await withGitShim(topLevel, 'abort', async ({ signal, ticks }) => {
      const error = await resolveManagedSyncContext(engine, { ...OPTS, signal }).then(() => null, error => error);
      expect(ticks()).toBeGreaterThanOrEqual(3);
      expect(error).toMatchObject({ name: 'AbortError', code: 'ABORT_ERR', killed: true });
    });
  }, { setup }));

  for (const command of [topLevel, pinHead]) {
    test(`abort during ${command} leaves a resumable drain, no failure and no lock`, () => managedBrain(async ({ engine }) => {
      await withGitShim(command, 'abort', async ({ signal }) => {
        const result = await drainManagedSync(engine, { ...OPTS, signal }, false);
        expect(result).toMatchObject({ status: 'partial', reason: 'timeout', bankedFiles: 0, drain: { outcome: 'resumable' } });
      });
      expect(await engine.executeRaw("SELECT 1 FROM op_checkpoints WHERE op='managed-sync-failure'")).toHaveLength(0);
      expect(await engine.executeRaw("SELECT 1 FROM gbrain_cycle_locks WHERE id='gbrain-sync:default'")).toHaveLength(0);
    }, { setup }));
  }

  test('concurrent top-level reads share one nonblocking flight, retry failures and notice a new .git', async () => {
    const { syncGitTopLevelAsync } = await import('../src/core/persistence/sync-prepare.ts');
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-git-root-')));
    try {
      git(root, 'init', '-q');
      const nested = join(root, 'nested');
      mkdirSync(nested);
      await withGitShim(topLevel, 'delay', async ({ calls, ticks }) => {
        const read = () => syncGitTopLevelAsync(nested, 'run-one');
        expect(await Promise.all([read(), read(), read()])).toEqual([root, root, root]);
        expect(ticks()).toBeGreaterThanOrEqual(3);
        expect(await read()).toBe(root);
        expect(calls()).toBe(1);
        git(nested, 'init', '-q');
        expect(await read()).toBe(nested);
        expect(calls()).toBe(2);
        renameSync(join(nested, '.git'), join(nested, 'moved'));
        renameSync(join(root, '.git'), join(root, 'moved'));
        const rejected = await Promise.allSettled([read(), read()]);
        expect(rejected.map(r => r.status)).toEqual(['rejected', 'rejected']);
        expect(calls()).toBe(3);
        renameSync(join(root, 'moved'), join(root, '.git'));
        expect(await read()).toBe(root);
        expect(calls()).toBe(4);
        expect(await syncGitTopLevelAsync(nested, 'run-two')).toBe(root);
        expect(calls()).toBe(5);
      });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('a pre-aborted read never launches Git', () => withGitShim(topLevel, 'fail', async ({ calls }) => {
    const error = await syncGitAsync(tmpdir(), ['rev-parse', '--show-toplevel'], { signal: AbortSignal.abort() }).catch(error => error);
    expect(calls()).toBe(0);
    expect(error).toMatchObject({ name: 'AbortError', code: 'ABORT_ERR' });
  }));

  test('a failed Git command preserves both output streams', () => withGitShim(topLevel, 'fail', async () => {
    const error = await syncGitAsync(tmpdir(), ['rev-parse', '--show-toplevel']).catch(error => error);
    expect(error).toMatchObject({ code: 7, stdout: 'output', stderr: 'diagnostic' });
  }));
});

test('a Git timeout stays a spawn failure, not a dropped database connection', async () => {
  const timeout = Object.assign(new Error('git did not finish within 30000ms'), { code: 'ETIMEDOUT', killed: true, signal: 'SIGTERM' as const });
  const child = spyOn(bounded, 'execFileBounded').mockResolvedValueOnce({ error: timeout, stdout: '', stderr: '' });
  try {
    const error = await syncGitAsync(tmpdir(), ['--version']).catch(error => error);
    expect(error).toMatchObject({ code: 'ETIMEDOUT', syscall: 'spawn git', killed: true, signal: 'SIGTERM' });
    expect(error.message).toContain('spawn git ETIMEDOUT');
    expect(isConnectionDrop(error)).toBe(false);
    expect(classifyItemFailure(error).scope).toBe('item');
    expect(classifySyncFault(error)).toMatchObject({ class: 'connection', safe_actions: ['retry'] });
  } finally { child.mockRestore(); }
});

test('a normal pass indexes its commit and the drain catches a later HEAD after the confirmation read', () => managedBrain(async ({ engine, root }) => {
  const lastCommit = async () => (await engine.executeRaw("SELECT last_commit FROM sources WHERE id='default'"))[0]?.last_commit;
  const first = git(root, 'rev-parse', 'HEAD');
  expect(await performManagedSync(engine, OPTS)).toMatchObject({ status: 'first_sync', toCommit: first });
  expect(await lastCommit()).toBe(first);
  expect(await engine.getPage('notes/initial')).not.toBeNull();
  const pin = commitNote(root, 'pinned');
  let moved: string | undefined;
  const result = await drainManagedSync(engine, { ...OPTS, onProgress(event) {
    if (!moved && event.phase === 'managed_sync.round_level' && event.round?.round === 2) moved = commitNote(root, 'later');
  } }, false);
  expect(moved).toBeDefined();
  expect(result).toMatchObject({ status: 'synced', toCommit: moved, drain: { outcome: 'synced', extra_pass: { from: pin, to: moved } } });
  expect(await lastCommit()).toBe(moved);
  expect(await engine.getPage('notes/pinned')).not.toBeNull();
  expect(await engine.getPage('notes/later')).not.toBeNull();
}, { setup }));
