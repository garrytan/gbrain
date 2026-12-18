/**
 * Regression suite for Jobs CLI argument validation and destructive-safety
 * guards (#12469, #12470, #12468, #12471, #12438, #12446), including sibling
 * guards in jobs/wait.ts and jobs/work.ts.
 *
 * Serial: patches console/process.exit/stderr for in-process CLI dispatch and
 * spawns real CLI subprocesses with isolated GBRAIN_HOME. Runs DB arms on both
 * PGLite and PostgreSQL when DATABASE_URL is set (listed in
 * test/postgres-unit-arms.txt).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { saveConfig } from '../src/core/config.ts';
import { runJobs, parseMaxRssFlag, parseMaxWaitingFlag, resolveWorkerConcurrency } from '../src/commands/jobs.ts';
import { parseRefreshMs } from '../src/commands/jobs/watch.ts';
import { runWatch } from '../src/commands/jobs-watch.ts';
import { runAgent } from '../src/commands/agent.ts';
import { buildWorkerArgs, resolveHardStopMaxCrashes } from '../src/core/minions/supervisor.ts';
import { ChildWorkerSupervisor, type ChildSupervisorEvent } from '../src/core/minions/child-worker-supervisor.ts';
import { strictArgsRefusal } from '../src/cli/strict-args.ts';
import { withEnv, emptyHome } from './helpers/with-env.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const REPO = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');

class ExitSignal extends Error {
  constructor(readonly code: number) {
    super(`exit:${code}`);
  }
}

async function captureRun(
  fn: () => Promise<void> | void,
  envOverrides: Record<string, string | undefined> = {},
): Promise<{ code: number; stdout: string; stderr: string; thrown?: unknown }> {
  const origLog = console.log;
  const origErr = console.error;
  const origExit = process.exit;
  const origStdoutWrite = process.stdout.write.bind(process.stdout);
  const origStderrWrite = process.stderr.write.bind(process.stderr);
  let stdout = '';
  let stderr = '';
  let code = 0;
  let thrown: unknown;

  console.log = (...a: unknown[]) => { stdout += a.map(String).join(' ') + '\n'; };
  console.error = (...a: unknown[]) => { stderr += a.map(String).join(' ') + '\n'; };
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stderr.write;
  process.exit = ((c?: number) => { throw new ExitSignal(c ?? 0); }) as typeof process.exit;

  try {
    await withEnv(
      { GBRAIN_HOME: emptyHome(), GBRAIN_DATABASE_URL: undefined, DATABASE_URL: undefined, ...envOverrides },
      async () => { await fn(); },
    );
  } catch (e) {
    if (e instanceof ExitSignal) code = e.code;
    else thrown = e;
  } finally {
    console.log = origLog;
    console.error = origErr;
    process.exit = origExit;
    process.stdout.write = origStdoutWrite;
    process.stderr.write = origStderrWrite;
  }
  return { code, stdout, stderr, thrown };
}

function runCliSubprocess(args: string[], home: string, extraEnv: Record<string, string | undefined> = {}) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    GBRAIN_HOME: home,
    GBRAIN_DATABASE_URL: undefined,
    DATABASE_URL: undefined,
    ...extraEnv,
  };
  for (const k of Object.keys(env)) {
    if (env[k] === undefined) delete env[k];
  }
  const proc = Bun.spawnSync(['bun', '--no-env-file', 'run', 'src/cli.ts', ...args], {
    cwd: REPO,
    env: env as Record<string, string>,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return {
    code: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

// ── #12469: jobs watch --refresh-ms & help text ──────────────────────────────
describe('#12469: jobs watch --refresh-ms validation & help text', () => {
  test.each([
    [['--refresh-ms', 'abc']],
    [['--refresh-ms', '0']],
    [['--refresh-ms=-50']],
    [['--refresh-ms', '-50']],
    [['--refresh-ms', '10ms']],
    [['--refresh-ms=10ms']],
    [['--refresh-ms', '50']],
    [['--refresh-ms', '99']],
    [['--refresh-ms', '250.5']],
    [['--refresh-ms=']],
    [['--refresh-ms']],
    [['--refresh-ms', '--follow']],
    [['--refresh-ms', '2147483648']],
    [['--refresh-ms', '99999999999999999999']],
  ])('parseRefreshMs rejects invalid args %p', (args) => {
    expect(() => parseRefreshMs(args)).toThrow();
  });

  test('parseRefreshMs accepts valid values >= 100ms and defaults to 1000ms', () => {
    expect(parseRefreshMs(['--follow'])).toBe(1000);
    expect(parseRefreshMs(['--refresh-ms', '100'])).toBe(100);
    expect(parseRefreshMs(['--refresh-ms', '250', '--follow'])).toBe(250);
    expect(parseRefreshMs(['--refresh-ms=250'])).toBe(250);
    expect(parseRefreshMs(['--refresh-ms', '5000'])).toBe(5000);
  });

  test('runWatch rejects invalid refreshMs programmatically before touching the engine', async () => {
    let queried = 0;
    const fakeEngine = {
      executeRaw: async () => {
        queried++;
        throw new Error('should not query DB on invalid refreshMs');
      },
    } as unknown as BrainEngine;
    for (const bad of [NaN, 0, -50, 10, 99, 250.5, 2_147_483_648, Infinity]) {
      await expect(runWatch(fakeEngine, { refreshMs: bad, follow: true })).rejects.toThrow(/refreshMs|refresh/i);
    }
    expect(queried).toBe(0);
  });

  test('runJobs watch rejects bad --refresh-ms with non-zero exit before DB access', async () => {
    let schemaCalls = 0;
    const fakeEngine = {
      executeRaw: async () => { schemaCalls++; return []; },
    } as unknown as BrainEngine;
    for (const args of [
      ['watch', '--refresh-ms', 'abc'],
      ['watch', '--refresh-ms', '0'],
      ['watch', '--refresh-ms=-50'],
      ['watch', '--refresh-ms', '10ms'],
    ]) {
      const res = await captureRun(() => runJobs(fakeEngine, args));
      expect(res.thrown, args.join(' ')).toBeUndefined();
      expect(res.code, args.join(' ')).toBe(2);
      expect(res.stderr, args.join(' ')).toContain('--refresh-ms');
    }
    expect(schemaCalls).toBe(0);
  });

  test('jobs watch --help documents both space and equals forms (no equals-only lie)', async () => {
    const res = await captureRun(() => runJobs(null, ['watch', '--help']));
    expect(res.code).toBe(0);
    expect(res.stdout).toContain('--refresh-ms=N');
    expect(res.stdout).toContain('--refresh-ms N');
    expect(res.stdout.toLowerCase()).not.toContain('equals form only');
    expect(res.stdout.toLowerCase()).not.toContain('does not accept a space-separated value');
  });
});

// ── #12470: jobs supervisor start & sibling jobs work --health-interval ──────
describe('#12470: jobs supervisor & work numeric validation and crash-breaker safety', () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
    delete process.env.GBRAIN_SUPERVISOR_HARD_STOP_CRASHES;
  });

  function pgHome(): string {
    const d = mkdtempSync(join(tmpdir(), 'gbrain-sup-val-'));
    dirs.push(d);
    return d;
  }

  test.each([
    ['--concurrency', 'abc'],
    ['--concurrency', '0'],
    ['--concurrency', '-1'],
    ['--concurrency', '2abc'],
    ['--concurrency', '2.5'],
    ['--concurrency', ''],
    ['--max-crashes', 'abc'],
    ['--max-crashes', '0'],
    ['--max-crashes', '-1'],
    ['--max-crashes', '10abc'],
    ['--max-crashes', '1.5'],
    ['--max-crashes', ''],
    ['--health-interval', 'abc'],
    ['--health-interval', '-1'],
    ['--health-interval', '0s'],
    ['--health-interval', '0ms'],
    ['--health-interval', '60s'],
    ['--health-interval', '1000s'],
    ['--health-interval', '60000ms'],
    ['--health-interval', '60000abc'],
    ['--health-interval', '1000.5'],
    ['--health-interval', '500'],
    ['--health-interval', '2147483648'],
    ['--health-interval', ''],
  ])('jobs supervisor start refuses %s %s with exit 2', async (flag, val) => {
    const home = pgHome();
    const res = await captureRun(async () => {
      saveConfig({ engine: 'postgres', database_url: 'postgresql://worker.invalid/brain' } as never);
      await runJobs({ executeRaw: async () => { throw new Error('unexpected DB access'); } } as unknown as BrainEngine, ['supervisor', 'start', flag, val]);
    }, { GBRAIN_HOME: home });
    expect(res.thrown).toBeUndefined();
    expect(res.code).toBe(2);
    expect(res.stderr).toContain(flag);
  });

  test.each([
    ['--concurrency'],
    ['--max-crashes'],
    ['--health-interval'],
  ])('jobs supervisor start refuses missing value for %s with exit 2', async (flag) => {
    const home = pgHome();
    const res = await captureRun(async () => {
      saveConfig({ engine: 'postgres', database_url: 'postgresql://worker.invalid/brain' } as never);
      await runJobs({ executeRaw: async () => { throw new Error('unexpected DB access'); } } as unknown as BrainEngine, ['supervisor', 'start', flag]);
    }, { GBRAIN_HOME: home });
    expect(res.thrown).toBeUndefined();
    expect(res.code).toBe(2);
    expect(res.stderr).toContain(flag);
  });

  test.each([
    ['0s'],
    ['0ms'],
    ['60s'],
    ['1000s'],
    ['60000ms'],
    ['60000abc'],
    ['1000.5'],
    ['-1'],
    ['abc'],
    ['500'],
    ['2147483648'],
    [''],
  ])('sibling jobs work refuses --health-interval %s with exit 1', async (val) => {
    const home = pgHome();
    const res = await captureRun(async () => {
      saveConfig({ engine: 'postgres', database_url: 'postgresql://worker.invalid/brain' } as never);
      await runJobs({ kind: 'postgres', executeRaw: async () => { throw new Error('unexpected DB access'); } } as unknown as BrainEngine, ['work', '--health-interval', val]);
    }, { GBRAIN_HOME: home });
    expect(res.thrown).toBeUndefined();
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('--health-interval');
  });

  test('sibling jobs work refuses missing --health-interval value with exit 1', async () => {
    const home = pgHome();
    const res = await captureRun(async () => {
      saveConfig({ engine: 'postgres', database_url: 'postgresql://worker.invalid/brain' } as never);
      await runJobs({ kind: 'postgres', executeRaw: async () => { throw new Error('unexpected DB access'); } } as unknown as BrainEngine, ['work', '--health-interval']);
    }, { GBRAIN_HOME: home });
    expect(res.thrown).toBeUndefined();
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('--health-interval');
  });

  test('resolveHardStopMaxCrashes never disables the hard ceiling on NaN, 0, or negative maxCrashes', () => {
    delete process.env.GBRAIN_SUPERVISOR_HARD_STOP_CRASHES;
    expect(resolveHardStopMaxCrashes(NaN)).toBe(100);
    expect(resolveHardStopMaxCrashes(0)).toBe(100);
    expect(resolveHardStopMaxCrashes(-1)).toBe(100);
    expect(resolveHardStopMaxCrashes(1.5)).toBe(100);
    // Whitespace-only or non-decimal zero-coercing env overrides must never disable hard-stop.
    for (const badEnv of ['   ', '\t\n', '-0', '0x0', '0e0', '10abc', '-1']) {
      process.env.GBRAIN_SUPERVISOR_HARD_STOP_CRASHES = badEnv;
      expect(resolveHardStopMaxCrashes(10), `env=${JSON.stringify(badEnv)}`).toBe(100);
    }
    // Explicit env override 0 still disables permanent give-up.
    process.env.GBRAIN_SUPERVISOR_HARD_STOP_CRASHES = '0';
    expect(resolveHardStopMaxCrashes(10)).toBe(0);
  });

  test('buildWorkerArgs never forwards NaN, 0, or negative concurrency', () => {
    expect(buildWorkerArgs({ concurrency: NaN, queue: 'default', maxRssMb: 0 }))
      .toEqual(['jobs', 'work', '--concurrency', '1', '--queue', 'default']);
    expect(buildWorkerArgs({ concurrency: 0, queue: 'default', maxRssMb: 0 }))
      .toEqual(['jobs', 'work', '--concurrency', '1', '--queue', 'default']);
    expect(buildWorkerArgs({ concurrency: -3, queue: 'default', maxRssMb: 0 }))
      .toEqual(['jobs', 'work', '--concurrency', '1', '--queue', 'default']);
  });

  test('ChildWorkerSupervisor enforces positive crash ceiling even if passed NaN or negative maxCrashes', async () => {
    const events: ChildSupervisorEvent[] = [];
    const hardStopped: Array<{ count: number; max: number }> = [];
    let spawns = 0;
    const sup = new ChildWorkerSupervisor({
      cliPath: process.execPath,
      args: ['-e', 'process.exit(1)'],
      maxCrashes: 1,
      hardStopMaxCrashes: -10,
      isStopping: () => spawns >= 15,
      onEvent: (e) => {
        events.push(e);
        if (e.kind === 'worker_spawned') spawns++;
      },
      onMaxCrashesExceeded: (count, max) => { hardStopped.push({ count, max }); },
      _backoffFloorMs: 1,
    });
    await sup.run();
    expect(hardStopped).toEqual([{ count: 10, max: 10 }]);
    expect(events.some(e => e.kind === 'health_warn' && e.reason === 'crash_budget_degraded')).toBe(true);

    // Also verify maxCrashes: NaN fails safe to 10 (emits crash_budget_degraded at 10).
    const nanEvents: ChildSupervisorEvent[] = [];
    const nanStopped: Array<{ count: number; max: number }> = [];
    let nanSpawns = 0;
    const nanSup = new ChildWorkerSupervisor({
      cliPath: process.execPath,
      args: ['-e', 'process.exit(1)'],
      maxCrashes: NaN,
      hardStopMaxCrashes: 11,
      isStopping: () => nanSpawns >= 15,
      onEvent: (e) => {
        nanEvents.push(e);
        if (e.kind === 'worker_spawned') nanSpawns++;
      },
      onMaxCrashesExceeded: (count, max) => { nanStopped.push({ count, max }); },
      _backoffFloorMs: 1,
    });
    await nanSup.run();
    expect(nanStopped).toEqual([{ count: 11, max: 11 }]);
    expect(nanEvents.some(e => e.kind === 'health_warn' && e.reason === 'crash_budget_degraded')).toBe(true);
  }, 30_000);
});

// ── #12471: parseMaxRssFlag, parseMaxWaitingFlag, resolveWorkerConcurrency ───
describe('#12471: strict numeric parsing in src/commands/jobs/shared.ts', () => {
  test.each([
    ['512gb'],
    ['512kb'],
    ['512mb'],
    ['0gb'],
    ['0mb'],
    ['512.5'],
    ['-1'],
    ['abc'],
    [''],
  ])('parseMaxRssFlag rejects %s with exit 1', async (val) => {
    const res = await captureRun(() => { parseMaxRssFlag(['--max-rss', val]); });
    expect(res.thrown).toBeUndefined();
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('--max-rss');
  });

  test('parseMaxRssFlag rejects missing value and preserves valid values (0 and >=256)', async () => {
    const missing = await captureRun(() => { parseMaxRssFlag(['--max-rss']); });
    expect(missing.code).toBe(1);
    expect(parseMaxRssFlag([])).toBeUndefined();
    expect(parseMaxRssFlag(['--max-rss', '0'])).toBe(0);
    expect(parseMaxRssFlag(['--max-rss', '256'])).toBe(256);
    expect(parseMaxRssFlag(['--max-rss', '4096'])).toBe(4096);
    const low = await captureRun(() => { parseMaxRssFlag(['--max-rss', '16']); });
    expect(low.code).toBe(1);
    expect(low.stderr).toContain('too low for production');
  });

  test.each([
    ['5abc'],
    ['1.5'],
    ['0'],
    ['-2'],
    ['abc'],
    [''],
  ])('parseMaxWaitingFlag throws on malformed value %s', (val) => {
    expect(() => parseMaxWaitingFlag(['job', '--max-waiting', val])).toThrow('positive integer');
  });

  test('parseMaxWaitingFlag throws on missing value and accepts valid positive integers', () => {
    expect(() => parseMaxWaitingFlag(['job', '--max-waiting'])).toThrow('positive integer');
    expect(parseMaxWaitingFlag(['job'])).toBeUndefined();
    expect(parseMaxWaitingFlag(['job', '--max-waiting', '5'])).toBe(5);
    expect(parseMaxWaitingFlag(['job', '--max-waiting', '250'])).toBe(100);
  });

  test('resolveWorkerConcurrency rejects trailing suffixes and missing value with fallback to 1 + warning', async () => {
    for (const [args, env] of [
      [['--concurrency', '4abc'], {}],
      [['--concurrency', '2.5'], {}],
      [['--concurrency'], {}],
      [[], { GBRAIN_WORKER_CONCURRENCY: '8threads' }],
      [[], { GBRAIN_WORKER_CONCURRENCY: '9007199254740992' }],
    ] as Array<[string[], Record<string, string>]>) {
      let value = -1;
      const res = await captureRun(() => {
        value = resolveWorkerConcurrency(args, env as NodeJS.ProcessEnv);
      });
      expect(value).toBe(1);
      expect(res.stderr).toContain('invalid concurrency');
    }
    expect(resolveWorkerConcurrency(['--concurrency', '4'], {} as NodeJS.ProcessEnv)).toBe(4);
    expect(resolveWorkerConcurrency([], { GBRAIN_WORKER_CONCURRENCY: '8' } as NodeJS.ProcessEnv)).toBe(8);
  });
});

// ── DB-backed arms (PGLite + Docker Postgres 16): #12468, #12438, #12446 ────
for (const backend of testBackends()) {
  describe(`DB-backed jobs CLI safety [${backend}]`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let queue: MinionQueue;

    beforeAll(async () => {
      if (backend === 'postgres') {
        const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = pg.engine;
        close = pg.close;
      } else {
        const pg = new PGLiteEngine();
        await pg.connect({ database_url: '' });
        await pg.initSchema();
        engine = pg;
        close = () => pg.disconnect();
      }
      queue = new MinionQueue(engine);
      await queue.ensureSchema();
    });

    afterAll(async () => {
      await close();
    });

    beforeEach(async () => {
      await engine.executeRaw('DELETE FROM minion_jobs');
    });

    async function seedJobWithId(id: number, status: string, ageDays = 0, name = `job-${id}`): Promise<number> {
      await engine.executeRaw(
        `INSERT INTO minion_jobs (id, submission_authority, name, queue, status, data, created_at, updated_at, finished_at)
         VALUES ($1, '{"version":1,"kind":"application"}'::jsonb, $2, 'default', $3, '{"__submitter":"cli:test"}'::jsonb,
                 now() - make_interval(days => $4, mins => 1),
                 now() - make_interval(days => $4, mins => 1),
                 CASE WHEN $3 IN ('completed','failed','dead','cancelled') THEN now() - make_interval(days => $4, mins => 1) END)`,
        [id, name, status, ageDays],
      );
      return id;
    }

    async function snapshotJobs(): Promise<Array<{ id: number; name: string; status: string }>> {
      const rows = await engine.executeRaw<{ id: number; name: string; status: string }>(
        'SELECT id::int AS id, name, status FROM minion_jobs ORDER BY id ASC',
      );
      return rows.map(r => ({ id: Number(r.id), name: r.name, status: r.status }));
    }

    // ── #12468: jobs list --limit ────────────────────────────────────────────
    describe('#12468: jobs list --limit validation', () => {
      test.each([
        ['0'],
        ['-5'],
        ['abc'],
        ['2abc'],
        ['1.5'],
        [''],
      ])('jobs list --limit %s refuses with exit 2 (never SQL error or silent empty)', async (limit) => {
        await seedJobWithId(1, 'waiting');
        await seedJobWithId(2, 'waiting');
        const res = await captureRun(() => runJobs(engine, ['list', '--limit', limit, '--json']));
        expect(res.thrown).toBeUndefined();
        expect(res.code).toBe(2);
        expect(res.stderr).toContain('--limit');
        expect(res.stderr).not.toContain('LIMIT must not be negative');
        expect(res.stderr).not.toContain('invalid input syntax');
      });

      test('jobs list refuses missing --limit value and honors valid positive integer', async () => {
        await seedJobWithId(1, 'waiting');
        await seedJobWithId(2, 'waiting');
        await seedJobWithId(3, 'waiting');

        const missing = await captureRun(() => runJobs(engine, ['list', '--limit']));
        expect(missing.thrown).toBeUndefined();
        expect(missing.code).toBe(2);

        const ok = await captureRun(() => runJobs(engine, ['list', '--limit', '2', '--json']));
        expect(ok.thrown).toBeUndefined();
        expect(ok.code).toBe(0);
        expect(JSON.parse(ok.stdout)).toHaveLength(2);
      });
    });

    // ── #12438: strict job ID across delete, cancel, retry, get, wait, agent logs
    describe('#12438: jobs delete/cancel/retry/get/wait and agent logs strict job ID', () => {
      const BAD_IDS: string[][] = [
        ['9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d'],
        ['12,34'],
        ['34.5'],
        ['12abc'],
        ['012'],
        ['+12'],
        ['-9'],
        ['0'],
        ['1e2'],
        ['0x10'],
        ['12', '34'],
        ['--older-than', '30'],
      ];

      test('jobs delete, cancel, retry, get refuse every malformed or multi-ID input without touching rows', async () => {
        await seedJobWithId(9, 'completed');
        await seedJobWithId(12, 'waiting');
        await seedJobWithId(34, 'failed');
        const before = await snapshotJobs();

        for (const sub of ['delete', 'cancel', 'retry', 'get'] as const) {
          for (const bad of BAD_IDS) {
            const res = await captureRun(() => runJobs(engine, [sub, ...bad]));
            expect(res.thrown, `${sub} ${bad.join(' ')}`).toBeUndefined();
            expect(res.code, `${sub} ${bad.join(' ')}`).toBe(1);
            if (sub === 'get') {
              expect(res.stdout, `get ${bad.join(' ')}`).toBe('');
            }
          }
        }
        expect(await snapshotJobs()).toEqual(before);

        // Positive controls: one valid ID per subcommand still works.
        const getOk = await captureRun(() => runJobs(engine, ['get', '9', '--json']));
        expect(getOk.code).toBe(0);
        expect(JSON.parse(getOk.stdout).id).toBe(9);

        const cancelOk = await captureRun(() => runJobs(engine, ['cancel', '12']));
        expect(cancelOk.code).toBe(0);

        const retryOk = await captureRun(() => runJobs(engine, ['retry', '34']));
        expect(retryOk.code).toBe(0);

        const deleteOk = await captureRun(() => runJobs(engine, ['delete', '9']));
        expect(deleteOk.code).toBe(0);

        expect(await snapshotJobs()).toEqual([
          { id: 12, name: 'job-12', status: 'cancelled' },
          { id: 34, name: 'job-34', status: 'waiting' },
        ]);
      });

      test('sibling jobs wait refuses scientific/hex/padded/multi-ID/missing-timeout with exit 2', async () => {
        await seedJobWithId(100, 'completed');
        await seedJobWithId(16, 'completed');
        await seedJobWithId(12, 'completed');

        for (const badArgs of [
          ['wait', '1e2'],
          ['wait', '0x10'],
          ['wait', '0b10000'],
          ['wait', '0o20'],
          ['wait', '+12'],
          ['wait', '012'],
          ['wait', '12.0'],
          ['wait', ' 12 '],
          ['wait', '12abc'],
          ['wait', '12,16'],
          ['wait', '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d'],
          ['wait', '12', '16'],
          ['wait', '12', '--timeout'],
        ]) {
          const res = await captureRun(() => runJobs(engine, badArgs));
          expect(res.thrown, badArgs.join(' ')).toBeUndefined();
          expect(res.code, badArgs.join(' ')).toBe(2);
        }

        const ok = await captureRun(() => runJobs(engine, ['wait', '12', '--json']));
        expect(ok.code).toBe(0);
        expect(JSON.parse(ok.stdout).id).toBe(12);
      });

      test('agent logs refuses prefix/UUID/comma/decimal/multi-ID with exit 2', async () => {
        await seedJobWithId(9, 'completed');
        await seedJobWithId(12, 'completed');

        for (const badArgs of [
          ['logs', '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d'],
          ['logs', '12,34'],
          ['logs', '12abc'],
          ['logs', '34.5'],
          ['logs', '012'],
          ['logs', '1e2'],
          ['logs', '0x10'],
          ['logs', '12', '34'],
          ['logs', '0'],
          ['logs', '-5'],
        ]) {
          const res = await captureRun(() => runAgent(engine, badArgs));
          expect(res.thrown, badArgs.join(' ')).toBeUndefined();
          expect(res.code, badArgs.join(' ')).toBe(2);
        }
      });
    });

    // ── #12446: jobs prune strict arguments & help text ──────────────────────
    describe('#12446: jobs prune strict arguments and accurate help', () => {
      test('refuses non-day ages, unsupported filter flags, equals form, duplicates, and positionals without deleting any rows', async () => {
        await seedJobWithId(1, 'completed', 0, 'done-0d');
        await seedJobWithId(2, 'completed', 3, 'done-3d');
        await seedJobWithId(3, 'completed', 45, 'done-45d');
        await seedJobWithId(4, 'completed', 300, 'done-300d');
        await seedJobWithId(5, 'failed', 300, 'failed-300d');
        const before = await snapshotJobs();

        const refusedCases: string[][] = [
          ['prune', '--older-than', '1y'],
          ['prune', '--older-than', '6m'],
          ['prune', '--older-than', '2w'],
          ['prune', '--older-than', '12h'],
          ['prune', '--older-than', '1e3'],
          ['prune', '--older-than', '1,000d'],
          ['prune', '--older-than', '0d'],
          ['prune', '--older-than', '-5d'],
          ['prune', '--older-than'],
          ['prune', '--older-than=365d'],
          ['prune', '--older-than', '30d', '--older-than', '60d'],
          ['prune', '--status', 'failed'],
          ['prune', '--queue', 'nightly'],
          ['prune', '--name', 'done-300d'],
          ['prune', '400d'],
        ];

        for (const argv of refusedCases) {
          expect(strictArgsRefusal('jobs', argv)?.code, argv.join(' ')).toBe('invalid_params');
          const res = await captureRun(() => runJobs(engine, argv));
          expect(res.thrown, argv.join(' ')).toBeUndefined();
          expect(res.code, argv.join(' ')).toBe(2);
          expect(res.stderr, argv.join(' ')).toContain('invalid_params');
        }
        expect(await snapshotJobs()).toEqual(before);

        // Specific why notes for dropped filter flags.
        expect(strictArgsRefusal('jobs', ['prune', '--status', 'failed'])?.why).toContain('status');
        expect(strictArgsRefusal('jobs', ['prune', '--queue', 'nightly'])?.why).toContain('queue');
        expect(strictArgsRefusal('jobs', ['prune', '--name', 'foo'])?.why).toContain('name');
      });

      test('valid prune forms continue working and never delete failed jobs', async () => {
        await seedJobWithId(1, 'completed', 0, 'done-0d');
        await seedJobWithId(2, 'completed', 20, 'done-20d');
        await seedJobWithId(3, 'completed', 45, 'done-45d');
        await seedJobWithId(4, 'failed', 300, 'failed-300d');

        // Dry run deletes nothing.
        const dry = await captureRun(() => runJobs(engine, ['prune', '--older-than', '15d', '--dry-run']));
        expect(dry.code).toBe(0);
        expect(dry.stdout).toContain('Would prune 2 jobs older than 15 days');
        expect(await snapshotJobs()).toHaveLength(4);

        // Bare number of days (no 'd' suffix) works.
        const bare = await captureRun(() => runJobs(engine, ['prune', '--older-than', '40', '--allow-bulk-purge']));
        expect(bare.code).toBe(0);
        expect(bare.stdout).toContain('Pruned 1 jobs older than 40 days');
        expect((await snapshotJobs()).map(j => j.name)).toEqual(['done-0d', 'done-20d', 'failed-300d']);

        // Default 30d with --yes/--json still accepted.
        const def = await captureRun(() => runJobs(engine, ['prune', '--yes', '--json']));
        expect(def.code).toBe(0);
        expect((await snapshotJobs()).map(j => j.name)).toEqual(['done-0d', 'done-20d', 'failed-300d']);
      });

      test('jobs prune --help accurately reports that failed jobs are kept', async () => {
        const res = await captureRun(() => runJobs(null, ['prune', '--help']));
        expect(res.code).toBe(0);
        expect(res.stdout).not.toContain('completed/failed/dead/cancelled');
        expect(res.stdout.toLowerCase()).toContain('failed jobs are kept');
      });
    });
  });
}

// ── End-to-end CLI subprocess verification ───────────────────────────────────
describe('CLI subprocess end-to-end enforcement', () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  test('strict CLI dispatch refuses jobs prune --status failed, --older-than 1y, and --older-than=365d before DB access', () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-cli-arg-safety-'));
    dirs.push(home);

    for (const argv of [
      ['jobs', 'prune', '--status', 'failed'],
      ['jobs', 'prune', '--older-than', '1y'],
      ['jobs', 'prune', '--older-than=365d'],
    ]) {
      const r = runCliSubprocess(argv, home);
      expect(r.code, argv.join(' ')).toBe(2);
      expect(r.stderr, argv.join(' ')).toContain('invalid_params');
    }
  }, 60_000);
});
