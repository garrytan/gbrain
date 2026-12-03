import { afterAll, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { linuxStatIsDead } from '../src/core/bounded-child-exec.ts';
import { execFileBounded, isDurabilityHardenedAsync } from '../src/core/brain-repo-durability.ts';
import { withEnv } from './helpers/with-env.ts';

const dir = mkdtempSync(join(tmpdir(), 'gbrain-bounded-exec-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
// Hardened two ways, so losing either probe's output reads as "not hardened": one hook sits in
// core.hooksPath, the other in a separate git directory that `<checkout>/.git/hooks` does not reach.
const hooksPathRepo = join(dir, 'hooks-path'), separateGitDirRepo = join(dir, 'separate-git-dir');
const hook = '#!/bin/sh\n# gbrain brain-durability post-commit hook (v0.42.44+)\nexit 0\n';
execFileSync('git', ['init', '-q', hooksPathRepo]);
execFileSync('git', ['-C', hooksPathRepo, 'config', 'core.hooksPath', 'custom-hooks']);
mkdirSync(join(hooksPathRepo, 'custom-hooks'));
writeFileSync(join(hooksPathRepo, 'custom-hooks', 'post-commit'), hook, { mode: 0o755 });
execFileSync('git', ['init', '-q', `--separate-git-dir=${join(dir, 'separate.git')}`, separateGitDirRepo]);
mkdirSync(join(dir, 'separate.git', 'hooks'), { recursive: true });
writeFileSync(join(dir, 'separate.git', 'hooks', 'post-commit'), hook, { mode: 0o755 });

/**
 * Starts short-lived children whose first exit callback re-enters the event
 * loop the way bun:test `expect().resolves/.rejects` does. Bun drops the other
 * pipe events of the same poll batch (still on 1.4.2) and, before 1.3.14, the
 * exit events too (oven-sh/bun#30301), which is how managed-maintenance, persistence-reconcile
 * and google-attachments hung behind a persistence consumer's git probe.
 * It returns only after its nested tick has returned and every one of its
 * children has exited, so the nested tick cannot land in a later test and
 * drop that test's pipe events. Awaiting the exits alone is not enough: the
 * nested tick runs this function's continuation from inside itself.
 */
async function nestedTickDuring<T>(work: () => Promise<T>[]): Promise<T[]> {
  const nestedTick = Promise.withResolvers<void>();
  let nested = false;
  const children = Array.from({ length: 20 }, () => Bun.spawn(['true'], { stdio: ['ignore', 'ignore', 'ignore'], onExit() {
    if (nested) return;
    nested = true;
    void expect(Bun.sleep(1)).resolves.toBeUndefined();
    nestedTick.resolve();
  } }));
  try {
    return await Promise.all(work());
  } finally {
    await Promise.all([nestedTick.promise, ...children.map(child => child.exited)]);
  }
}

function within<T>(ms: number, promise: Promise<T>): Promise<T | 'unsettled'> {
  return Promise.race([promise, Bun.sleep(ms).then(() => 'unsettled' as const)]);
}

test('bounded execution settles by its deadline when the runtime drops child events', async () => {
  const outcomes = await within(5000, nestedTickDuring(() => Array.from({ length: 20 },
    () => execFileBounded('git', ['-C', dir, 'rev-parse', '--git-path', 'hooks'], { timeout: 1500 }))));
  expect(outcomes).not.toBe('unsettled');
  for (const { error } of outcomes as Awaited<ReturnType<typeof execFileBounded>>[]) {
    if (error?.killed) expect(error.code).toBe('ETIMEDOUT');
  }
});

test('the persistence durability probe settles when the runtime drops child events', async () => {
  const probes = await within(20_000, nestedTickDuring(() => Array.from({ length: 20 }, () => isDurabilityHardenedAsync(dir))));
  expect(probes).toEqual(Array(20).fill(false));
  const repos = Array.from({ length: 20 }, (_, i) => i % 2 ? separateGitDirRepo : hooksPathRepo);
  expect(await Promise.all([hooksPathRepo, separateGitDirRepo].map(repo => isDurabilityHardenedAsync(repo)))).toEqual([true, true]);
  const outcomes = await within(20_000, nestedTickDuring(() => repos.map(repo => isDurabilityHardenedAsync(repo).catch((error: Error) => error))));
  expect(outcomes).not.toBe('unsettled');
  for (const outcome of outcomes as Array<boolean | Error>) {
    if (outcome instanceof Error) expect(outcome).toMatchObject({ code: 'git_unavailable', suggestion: expect.stringContaining('(ETIMEDOUT)') });
    else expect(outcome).toBe(true);
  }
}, 30_000);

test('bounded execution keeps execFile exit codes and stdout', async () => {
  const { error, stdout, stderr } = await execFileBounded('sh', ['-c', 'printf example; printf refusal >&2; exit 3'], { timeout: 10_000 });
  expect(stdout).toBe('example');
  expect(stderr).toBe('refusal');
  expect(error?.code).toBe(3);
  expect(error?.killed).toBeFalsy();
  expect(await execFileBounded('sh', ['-c', 'printf ok'], { timeout: 10_000 })).toEqual({ error: null, stdout: 'ok', stderr: '' });
});

test('a dropped-event simulation ends before the next child starts', async () => {
  for (let i = 0; i < 100; i++) {
    await nestedTickDuring(() => []);
    expect(await execFileBounded('sh', ['-c', 'printf example; printf refusal >&2; exit 3'], { timeout: 10_000 }))
      .toMatchObject({ stdout: 'example', stderr: 'refusal', error: { code: 3 } });
  }
});

test('bounded execution stops a running child on abort and at its deadline', async () => {
  const abort = new AbortController();
  const started = performance.now();
  const aborted = execFileBounded('sleep', ['30'], { timeout: 60_000, signal: abort.signal });
  setTimeout(() => abort.abort(), 50);
  expect((await aborted).error).toMatchObject({ code: 'ABORT_ERR', killed: true });
  expect((await execFileBounded('sleep', ['30'], { timeout: 100 })).error).toMatchObject({ code: 'ETIMEDOUT', killed: true });
  expect(performance.now() - started).toBeLessThan(5000);
  const preAborted = new AbortController();
  preAborted.abort();
  expect((await execFileBounded('sleep', ['30'], { timeout: 60_000, signal: preAborted.signal })).error).toMatchObject({ code: 'ABORT_ERR' });
});

test('a stopped child gets SIGTERM first so it can remove its lockfile, then SIGKILL after the grace period', async () => {
  const lock = join(dir, 'index.lock');
  const script = `trap "rm -f '${lock}'; exit 143" TERM; touch '${lock}'; while :; do sleep 0.05; done`;
  const abort = new AbortController();
  const running = execFileBounded('sh', ['-c', script], { timeout: 60_000, signal: abort.signal });
  // The lock appears once the child's trap is installed; on a loaded runner that can take longer than any fixed sleep.
  for (const deadline = performance.now() + 10_000; !(await Bun.file(lock).exists()) && performance.now() < deadline;) await Bun.sleep(20);
  expect(await Bun.file(lock).exists()).toBe(true);
  abort.abort();
  expect((await running).error).toMatchObject({ code: 'ABORT_ERR', killed: true });
  expect(await Bun.file(lock).exists()).toBe(false);
  const started = performance.now();
  const stubborn = await execFileBounded('sh', ['-c', 'trap "" TERM; while :; do sleep 0.05; done'], { timeout: 100 });
  expect(stubborn.error).toMatchObject({ code: 'ETIMEDOUT', killed: true });
  expect(performance.now() - started).toBeLessThan(5000);
});

test('#6932: a caller-set termGraceMs lets a slow-to-clean-up child remove its lock before SIGKILL', async () => {
  const lock = join(dir, 'slow-cleanup.lock');
  const ready = join(dir, 'slow-cleanup.ready');
  // Stands in for a git stalled in I/O: it acts on SIGTERM only after 3 seconds, past the default 2-second grace.
  const script = `trap "sleep 3; rm -f '${lock}'; exit 143" TERM; touch '${lock}' '${ready}'; while :; do sleep 0.05; done`;
  const stop = async (termGraceMs?: number) => {
    rmSync(ready, { force: true });
    const abort = new AbortController();
    const running = execFileBounded('sh', ['-c', script], { timeout: 60_000, signal: abort.signal, ...(termGraceMs === undefined ? {} : { termGraceMs }) });
    for (const deadline = performance.now() + 10_000; !(await Bun.file(ready).exists()) && performance.now() < deadline;) await Bun.sleep(20);
    expect(await Bun.file(ready).exists()).toBe(true);
    abort.abort();
    expect((await running).error).toMatchObject({ code: 'ABORT_ERR', killed: true });
    return Bun.file(lock).exists();
  };
  expect(await stop()).toBe(true);
  rmSync(lock, { force: true });
  expect(await stop(10_000)).toBe(false);
}, 30_000);

test('linuxStatIsDead classifies Linux Z and X/x exit states as dead and active states as alive', () => {
  expect(linuxStatIsDead('13809 (sleep) Z 1 13809 13809 0 -1')).toBe(true);
  expect(linuxStatIsDead('13809 (sleep) X 0 -1 -1 0 -1')).toBe(true);
  expect(linuxStatIsDead('13809 (sleep) x 0 -1 -1 0 -1')).toBe(true);
  expect(linuxStatIsDead('42 (odd ) comm) X 0 -1 -1 0 -1')).toBe(true);
  expect(linuxStatIsDead('13809 (sleep) S 12360 13809 13809 0 -1')).toBe(false);
  expect(linuxStatIsDead('13809 (sleep) R 12360 13809 13809 0 -1')).toBe(false);
  expect(linuxStatIsDead('13809 (sleep) D 12360 13809 13809 0 -1')).toBe(false);
  expect(linuxStatIsDead('13809 (sleep) T 12360 13809 13809 0 -1')).toBe(false);
  expect(linuxStatIsDead('malformed')).toBe(false);
});

test('killTree kills descendants on Linux even when ps fails and catches late-forked/setsid descendants', async () => {
  if (process.platform !== 'linux') return;
  const pidAlive = (pid: number): boolean => {
    try { process.kill(pid, 0); } catch { return false; }
    try { return !linuxStatIsDead(readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return false; }
  };

  // Forced probe 1: shadow ps with a failing stub; Linux /proc + process-group kill still terminates the grandchild.
  const fakeBin = join(dir, 'fake-ps-bin');
  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(join(fakeBin, 'ps'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const script = join(dir, 'killtree-no-ps.sh');
  const pidFile = join(dir, 'killtree-no-ps.pid');
  writeFileSync(script, `#!/bin/sh\nsleep 30 &\necho $! > '${pidFile}.tmp' && mv '${pidFile}.tmp' '${pidFile}'\nwait\n`, { mode: 0o755 });
  chmodSync(script, 0o755);
  const abort1 = new AbortController();
  let grandchild1 = 0;
  try {
    await withEnv({ PATH: `${fakeBin}:${process.env.PATH ?? ''}` }, async () => {
      const run = execFileBounded(script, [], { timeout: 30_000, termGraceMs: 10_000, signal: abort1.signal, killTree: true });
      for (const until = performance.now() + 10_000; !existsSync(pidFile) && performance.now() < until;) await Bun.sleep(10);
      expect(existsSync(pidFile)).toBe(true);
      grandchild1 = Number(readFileSync(pidFile, 'utf8').trim());
      expect(grandchild1).toBeGreaterThan(0);
      abort1.abort();
      expect((await run).error).toMatchObject({ code: 'ABORT_ERR', killed: true });
      expect(pidAlive(grandchild1)).toBe(false);
    });
  } finally {
    if (grandchild1 > 0) try { process.kill(grandchild1, 'SIGKILL'); } catch { /* gone */ }
  }

  // Forced probe 2: child forks a new closed-stdio grandchild during its SIGTERM trap and stays alive until SIGKILL escalation; re-scan catches it.
  const lateScript = join(dir, 'killtree-late-fork.sh');
  const lateReady = join(dir, 'killtree-late-fork.ready');
  const latePidFile = join(dir, 'killtree-late-fork.pid');
  writeFileSync(lateScript, [
    '#!/bin/sh',
    `on_term() { sleep 30 </dev/null >/dev/null 2>&1 & echo $! > '${latePidFile}.tmp' && mv '${latePidFile}.tmp' '${latePidFile}'; wait; }`,
    'trap on_term TERM',
    `touch '${lateReady}'`,
    'while :; do sleep 0.05; done',
    '',
  ].join('\n'), { mode: 0o755 });
  const abort2 = new AbortController();
  let grandchild2 = 0;
  try {
    const run = execFileBounded(lateScript, [], { timeout: 30_000, termGraceMs: 250, signal: abort2.signal, killTree: true });
    for (const until = performance.now() + 10_000; !existsSync(lateReady) && performance.now() < until;) await Bun.sleep(10);
    expect(existsSync(lateReady)).toBe(true);
    abort2.abort();
    expect((await run).error).toMatchObject({ code: 'ABORT_ERR', killed: true });
    expect(existsSync(latePidFile)).toBe(true);
    grandchild2 = Number(readFileSync(latePidFile, 'utf8').trim());
    expect(grandchild2).toBeGreaterThan(0);
    expect(pidAlive(grandchild2)).toBe(false);
  } finally {
    if (grandchild2 > 0) try { process.kill(grandchild2, 'SIGKILL'); } catch { /* gone */ }
  }

  // Forced probe 3: descendant calls setsid (leaves child's PGID); /proc ppid-tree walk still catches and kills it.
  if (Bun.which('setsid')) {
    const setsidScript = join(dir, 'killtree-setsid.sh');
    const setsidPidFile = join(dir, 'killtree-setsid.pid');
    writeFileSync(setsidScript, `#!/bin/sh\nsetsid sleep 30 </dev/null >/dev/null 2>&1 &\necho $! > '${setsidPidFile}.tmp' && mv '${setsidPidFile}.tmp' '${setsidPidFile}'\nwait\n`, { mode: 0o755 });
    const abort3 = new AbortController();
    let grandchild3 = 0;
    try {
      const run = execFileBounded(setsidScript, [], { timeout: 30_000, termGraceMs: 5_000, signal: abort3.signal, killTree: true });
      for (const until = performance.now() + 10_000; !existsSync(setsidPidFile) && performance.now() < until;) await Bun.sleep(10);
      expect(existsSync(setsidPidFile)).toBe(true);
      grandchild3 = Number(readFileSync(setsidPidFile, 'utf8').trim());
      expect(grandchild3).toBeGreaterThan(0);
      abort3.abort();
      expect((await run).error).toMatchObject({ code: 'ABORT_ERR', killed: true });
      expect(pidAlive(grandchild3)).toBe(false);
    } finally {
      if (grandchild3 > 0) try { process.kill(grandchild3, 'SIGKILL'); } catch { /* gone */ }
    }
  }
}, 30_000);
