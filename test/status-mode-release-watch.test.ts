/**
 * The background re-check of a status-only stdio serve (`watchForRelease`, src/mcp/status-mode.ts): it opens the brain
 * once the process that held it lets go, and only then. A brain that vanished while it waited (moved, being restored), a
 * config that names another brain, and a brain that is free but does not open are left to a tool call. Real files under a
 * temp GBRAIN_HOME; the engine is a stand-in that counts the opens. The two-process behavior is
 * test/serve-status-self-recovery.serial.test.ts.
 */
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DEGRADED_REOPEN, DEGRADED_STATE } from '../src/core/degraded-marker.ts';
import { acquireLock, type PgliteBusyError } from '../src/core/pglite-lock.ts';
import { runPgliteCreateGuard } from '../src/core/pglite-create-guard.ts';
import { initialStatusState, statusPayload, watchForRelease } from '../src/mcp/status-mode.ts';
import { withEnv } from './helpers/with-env.ts';

const TICK = 10;
const settle = () => new Promise(r => setTimeout(r, TICK * 15));

async function waiting(run: (h: {
  brain: string; opens: () => number; logs: string[]; state: ReturnType<typeof initialStatusState>;
  hold(): void; release(): void; setConfig(path: string): void; onOpen(fn: () => Promise<void>): void; opening: () => number; stop(): void; shutDown(): void;
}) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'gb-watch-'));
  await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
    const brain = join(home, 'brain.pglite');
    const lockDir = join(brain, '.gbrain-lock');
    const setConfig = (path: string) => writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: path }));
    // A lock another live process recorded: the parent of this test process.
    const hold = () => { mkdirSync(lockDir, { recursive: true }); writeFileSync(join(lockDir, 'lock'), JSON.stringify({ pid: process.ppid, subcommand: 'serve', argv: ['gbrain', 'serve'] })); };
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    mkdirSync(brain);
    writeFileSync(join(brain, 'PG_VERSION'), '17\n');
    setConfig(brain);
    hold();
    let live = false, opens = 0, opening = 0, shuttingDown = false;
    let open = async () => {};
    const engine = { [DEGRADED_STATE]: () => !live, [DEGRADED_REOPEN]: async () => { opens++; await open(); live = true; } };
    const logs: string[] = [];
    const state = initialStatusState('lock_held');
    expect(state.reason).toBe('lock_held');
    const watch = watchForRelease(engine, state, { isShuttingDown: () => shuttingDown, intervalMs: TICK,
      opening: async work => { opening++; try { return await work(); } finally { opening--; } }, log: line => logs.push(line) });
    try {
      await run({ brain, opens: () => opens, logs, state, hold, setConfig, release: () => rmSync(lockDir, { recursive: true }),
        onOpen: fn => { open = fn; }, opening: () => opening, stop: () => watch.stop(), shutDown: () => { shuttingDown = true; } });
    } finally {
      watch.stop();
      rmSync(home, { recursive: true, force: true });
    }
  });
}

describe('watchForRelease', () => {
  test('never opens a held brain, opens it once it is free, then stops', async () => {
    await waiting(async h => {
      await settle();
      expect(h.opens()).toBe(0);
      h.release();
      await settle();
      expect(h.opens()).toBe(1);
      expect(h.logs).toEqual([]);
    });
  });

  test('losing the brain to another process keeps it waiting, without a line in the log', async () => {
    await waiting(async h => {
      h.onOpen(async () => { h.hold(); throw Object.assign(new Error('held again'), { code: 'pglite_busy' }); });
      h.release();
      await settle();
      expect(h.opens()).toBe(1);
      expect(h.state.reason).toBe('lock_held');
      h.onOpen(async () => {});
      h.release();
      await settle();
      expect(h.opens()).toBe(2);
      expect(h.logs).toEqual([]);
    });
  });

  test('a brain that vanished while it waited is not opened when something appears at its path', async () => {
    await waiting(async h => {
      renameSync(h.brain, `${h.brain}.moved`);
      await settle();
      expect(h.state.reason).toBe('missing_brain');
      mkdirSync(h.brain);
      await settle();
      expect(h.opens()).toBe(0);
    });
  });

  test('an empty folder left where the brain was (an unmounted drive) is not opened; the brain is, once it is back', async () => {
    await waiting(async h => {
      h.release();
      renameSync(h.brain, `${h.brain}.unmounted`);
      mkdirSync(h.brain);
      await settle();
      expect(h.opens()).toBe(0);
      rmSync(h.brain, { recursive: true });
      renameSync(`${h.brain}.unmounted`, h.brain);
      await settle();
      expect(h.opens()).toBe(1);
      expect(h.logs).toEqual([]);
    });
  });

  test('a brain replaced at the same path is left to a tool call, also when that happens while the open waits for the lock', async () => {
    const replace = (brain: string) => {
      renameSync(brain, `${brain}.old`);
      mkdirSync(brain);
      writeFileSync(join(brain, 'PG_VERSION'), '17\n');
    };
    await waiting(async h => {
      h.release();
      replace(h.brain);
      await settle();
      expect(h.opens()).toBe(0);
    });
    await waiting(async h => {
      h.onOpen(async () => {
        expect(() => runPgliteCreateGuard(realpathSync(h.brain))).not.toThrow();
        replace(h.brain);
        runPgliteCreateGuard(realpathSync(h.brain));
      });
      h.release();
      await settle();
      expect(h.opens()).toBe(1);
      expect(h.state.reason).toBe('lock_held');
      expect(h.logs).toEqual([]);
      expect(() => runPgliteCreateGuard(realpathSync(h.brain))).not.toThrow();
    });
  });

  test('a folder link switched to another brain is refused: before the watching starts, and while the open waits for the lock', async () => {
    await waiting(async h => {
      const home = dirname(h.brain);
      for (const d of ['a', 'b']) {
        mkdirSync(join(home, d, 'brain', '.gbrain-lock'), { recursive: true });
        writeFileSync(join(home, d, 'brain', 'PG_VERSION'), '17\n');
      }
      const link = join(home, 'current');
      symlinkSync(join(home, 'a'), link, 'junction');
      const engine = { [DEGRADED_STATE]: () => true, [DEGRADED_REOPEN]: async () => {
        refused = 'opened';
        runPgliteCreateGuard(realpathSync(join(link, 'brain')));
        unlinkSync(link);
        symlinkSync(join(home, 'b'), link, 'junction');
        try { runPgliteCreateGuard(realpathSync(join(link, 'brain'))); } catch (e) { refused = (e as { code: string }).code; throw e; }
      } };
      let refused: string | null = null;
      h.setConfig(join(link, 'brain'));
      writeFileSync(join(home, 'a', 'brain', '.gbrain-lock', 'lock'), JSON.stringify({ pid: process.ppid, subcommand: 'serve', argv: ['gbrain', 'serve'] }));
      const state = initialStatusState('lock_held');
      rmSync(join(home, 'a', 'brain', '.gbrain-lock'), { recursive: true });
      rmSync(join(home, 'b', 'brain', '.gbrain-lock'), { recursive: true });
      unlinkSync(link);
      symlinkSync(join(home, 'b'), link, 'junction');
      const early = watchForRelease(engine, { ...state }, { isShuttingDown: () => false, intervalMs: TICK });
      await settle();
      early.stop();
      expect(refused).toBeNull();
      const refusedConnect = watchForRelease(engine, initialStatusState('lock_held', new Error('held when the connect was refused')), { isShuttingDown: () => false, intervalMs: TICK });
      await settle();
      refusedConnect.stop();
      expect(refused).toBeNull();
      unlinkSync(link);
      symlinkSync(join(home, 'a'), link, 'junction');
      const watch = watchForRelease(engine, state, { isShuttingDown: () => false, intervalMs: TICK });
      await settle();
      watch.stop();
      expect(refused as string | null).toBe('serve_status_only');
      expect(state.reason).toBe('lock_held');
    });
  });

  test('a holder that lets go right after the connect was refused: the error says which folder was held, and that one is opened', async () => {
    await waiting(async h => {
      const held = await acquireLock(h.brain, { timeoutMs: 0 }).then(() => null, e => e as PgliteBusyError);
      expect(held?.code).toBe('pglite_busy');
      h.stop();
      h.release();
      let opened = 0;
      const watch = watchForRelease({ [DEGRADED_STATE]: () => opened === 0, [DEGRADED_REOPEN]: async () => { opened++; } },
        initialStatusState('lock_held', held), { isShuttingDown: () => false, intervalMs: TICK });
      await settle();
      watch.stop();
      expect(opened).toBe(1);
    });
  });

  test('a config that names another brain is left to a tool call', async () => {
    await waiting(async h => {
      await settle();
      const other = `${h.brain}-other`;
      mkdirSync(other);
      writeFileSync(join(other, 'PG_VERSION'), '17\n');
      h.setConfig(other);
      h.release();
      await settle();
      expect(h.opens()).toBe(0);
    });
  });

  test('a free brain that does not open is tried and logged once, and the status stops naming the old holder', async () => {
    await waiting(async h => {
      h.onOpen(async () => { throw new Error('example open failure\nwith a second line'); });
      h.release();
      await settle();
      expect(h.opens()).toBe(1);
      expect(h.logs).toEqual(['[gbrain-serve] the brain is free but did not open: example open failure']);
      const payload = statusPayload(h.state);
      expect(payload.reason).toBe('brain_unopenable');
      expect(payload.lock_owner).toBeUndefined();
      expect(JSON.stringify(payload.fix)).toContain('call gbrain_status again');
    });
  });

  test('no open starts once shutdown began or the watch stopped, and an open in progress is counted while it runs', async () => {
    await waiting(async h => {
      h.shutDown();
      h.release();
      await settle();
      expect(h.opens()).toBe(0);
    });
    await waiting(async h => {
      let finish!: () => void;
      h.onOpen(() => new Promise(r => { finish = r; }));
      h.release();
      await settle();
      expect(h.opens()).toBe(1);
      expect(h.opening()).toBe(1);
      finish();
      await settle();
      expect(h.opening()).toBe(0);
    });
    await waiting(async h => {
      h.stop();
      h.release();
      await settle();
      expect(h.opens()).toBe(0);
    });
  });
});
