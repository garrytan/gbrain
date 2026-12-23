import { expect, spyOn, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChildWorkerSupervisor } from '../src/core/minions/child-worker-supervisor.ts';
import * as isolation from '../src/core/minions/job-isolation.ts';
import * as spawnHelpers from '../src/core/minions/spawn-helpers.ts';

async function until(done: () => boolean): Promise<boolean> {
  const deadline = Date.now() + 5000;
  while (!done() && Date.now() < deadline) await Bun.sleep(20);
  return done();
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

for (const action of ['restart', 'stop']) {
  test.skipIf(process.platform === 'win32')(`${action} ends the unresponsive worker under tini`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'worker-escalation-'));
    const wrapper = join(dir, 'wrapper.mjs');
    const worker = join(dir, 'worker.mjs');
    const ready = join(dir, 'ready');
    writeFileSync(wrapper, `#!${process.execPath}
      import { spawn } from 'node:child_process';
      const [cmd, ...args] = process.argv.slice(4);
      const child = spawn(cmd, args, { detached: true, stdio: 'inherit' });
      process.on('SIGTERM', () => child.kill('SIGTERM'));
      child.on('exit', (code, signal) => process.exit(signal ? 137 : code));
    `, { mode: 0o700 });
    writeFileSync(worker, `
      import { appendFileSync } from 'node:fs';
      process.on('SIGTERM', () => {});
      appendFileSync(process.argv[2], JSON.stringify([process.ppid, process.pid]) + '\\n');
      setTimeout(() => {}, 30_000);
    `);
    const workers = (): [number, number][] => existsSync(ready)
      ? readFileSync(ready, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
      : [];

    const tini = spyOn(spawnHelpers, 'detectTini').mockReturnValue(wrapper);
    // Linux discovers the real group via procfs. Elsewhere the fixture supplies
    // the same parent/group relationship, with real signal delivery and reaping.
    const observer = process.platform === 'linux' ? undefined :
      spyOn(isolation, 'observeTiniChildProcessGroups').mockImplementation((pid, groups) => {
        for (const [parent, group] of workers()) if (parent === pid) groups.add(group);
      });
    let stopping = false;
    const sup = new ChildWorkerSupervisor({
      cliPath: process.execPath, args: [worker, ready], maxCrashes: 100, _backoffFloorMs: 5,
      isStopping: () => stopping, onMaxCrashesExceeded: () => { stopping = true; }, onEvent: () => {},
    });
    const running = sup.run();
    try {
      expect(await until(() => workers().length === 1)).toBe(true);
      const [, stuck] = workers()[0]!;
      if (action === 'restart') {
        await sup.restartCurrentChild(100);
        expect(await until(() => workers().length === 2)).toBe(true);
        expect(alive(workers()[1]![1])).toBe(true);
        expect(sup.crashCount).toBe(0);
      } else {
        stopping = true;
        sup.killChild('SIGTERM');
        await sup.awaitChildExit(100);
        expect(sup.childAlive).toBe(true);
        sup.killChild('SIGKILL');
        await sup.awaitChildExit(5000);
        expect(sup.childAlive).toBe(false);
      }
      expect(alive(stuck)).toBe(false);
    } finally {
      stopping = true;
      for (const [, pid] of workers()) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* already reaped */ }
      }
      await running;
      observer?.mockRestore();
      tini.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
}
