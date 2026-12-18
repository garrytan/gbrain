/**
 * Acceptance tests for jobs CLI argument validation across watch, supervisor,
 * list, shared flags (--max-rss, --max-waiting), delete/cancel/retry/get,
 * prune, wait, and work.
 *
 * Exercises only public CLI and exported flag-parser boundaries on both PGLite
 * and real PostgreSQL via testBackends().
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { saveConfig } from '../src/core/config.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import { MinionSupervisor } from '../src/core/minions/supervisor.ts';
import { parseMaxRssFlag, parseMaxWaitingFlag, runJobs } from '../src/commands/jobs.ts';
import { parseRefreshMs } from '../src/commands/jobs/watch.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { emptyHome, withEnv } from './helpers/with-env.ts';

class ExitIntercept extends Error {
  constructor(readonly code: number) {
    super(`process.exit(${code})`);
  }
}

interface InvokeResult {
  refused: boolean;
  exitCode: number | null;
  verdictCode: number;
  thrown: unknown;
  stdout: string;
  stderr: string;
}

interface SyncCallResult<T> {
  refused: boolean;
  exitCode: number | null;
  verdictCode: number;
  thrown: unknown;
  value: T | undefined;
  stderr: string;
}

function invokeParser<T>(fn: () => T): SyncCallResult<T> {
  _resetCliExitVerdictForTests();
  let stderr = '';
  let exitCode: number | null = null;
  let thrown: unknown;
  let value: T | undefined;

  const exitSpy = spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new ExitIntercept(code ?? 0);
  }) as typeof process.exit);
  const errSpy = spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
    stderr += parts.map(String).join(' ') + '\n';
  });
  const stderrWriteSpy = spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stderr.write);

  try {
    value = fn();
  } catch (err) {
    if (err instanceof ExitIntercept) {
      exitCode = err.code;
    } else {
      thrown = err;
    }
  } finally {
    exitSpy.mockRestore();
    errSpy.mockRestore();
    stderrWriteSpy.mockRestore();
  }

  const verdictCode = currentExitCode();
  const refused = (exitCode !== null && exitCode !== 0) || verdictCode !== 0 || thrown !== undefined;
  return { refused, exitCode, verdictCode, thrown, value, stderr };
}

async function invokeJobs(
  engine: BrainEngine,
  args: string[],
  homeDir: string,
): Promise<InvokeResult> {
  _resetCliExitVerdictForTests();
  let stdout = '';
  let stderr = '';
  let exitCode: number | null = null;
  let thrown: unknown;

  const exitSpy = spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new ExitIntercept(code ?? 0);
  }) as typeof process.exit);
  const logSpy = spyOn(console, 'log').mockImplementation((...parts: unknown[]) => {
    stdout += parts.map(String).join(' ') + '\n';
  });
  const errSpy = spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
    stderr += parts.map(String).join(' ') + '\n';
  });
  const stdoutWriteSpy = spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    stdout += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stdout.write);
  const stderrWriteSpy = spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stderr.write);

  try {
    await withEnv(
      { GBRAIN_HOME: homeDir, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined },
      async () => {
        await runJobs(engine, args);
      },
    );
  } catch (err) {
    if (err instanceof ExitIntercept) {
      exitCode = err.code;
    } else {
      thrown = err;
    }
  } finally {
    exitSpy.mockRestore();
    logSpy.mockRestore();
    errSpy.mockRestore();
    stdoutWriteSpy.mockRestore();
    stderrWriteSpy.mockRestore();
  }

  const verdictCode = currentExitCode();
  const refused = (exitCode !== null && exitCode !== 0) || verdictCode !== 0 || thrown !== undefined;
  return { refused, exitCode, verdictCode, thrown, stdout, stderr };
}

async function seedJobWithId(
  engine: BrainEngine,
  id: number,
  status: 'waiting' | 'completed' | 'failed' | 'dead' | 'cancelled',
  opts: { queue?: string; name?: string; ageDays?: number } = {},
): Promise<void> {
  const queue = opts.queue ?? 'default';
  const name = opts.name ?? 'noop';
  const ts = opts.ageDays !== undefined
    ? new Date(Date.now() - opts.ageDays * 86_400_000).toISOString()
    : new Date().toISOString();
  const terminal = status === 'completed' || status === 'failed' || status === 'dead' || status === 'cancelled';
  await engine.executeRaw(
    `INSERT INTO minion_jobs (id, submission_authority, name, queue, status, data, created_at, updated_at, finished_at)
     VALUES ($1, '{"version":1,"kind":"application"}'::jsonb, $2, $3, $4, '{"__submitter":"cli:test"}'::jsonb, $5, $5, $6)`,
    [id, name, queue, status, ts, terminal ? ts : null],
  );
  await engine.executeRaw(
    `SELECT setval(pg_get_serial_sequence('minion_jobs', 'id'), GREATEST((SELECT COALESCE(MAX(id), 1) FROM minion_jobs), 100))`,
  );
}

async function fetchJobStatus(engine: BrainEngine, id: number): Promise<string | null> {
  const rows = await engine.executeRaw<{ status: string }>('SELECT status FROM minion_jobs WHERE id = $1', [id]);
  return rows.length > 0 ? rows[0]!.status : null;
}

async function countJobs(engine: BrainEngine): Promise<number> {
  const rows = await engine.executeRaw<{ n: string | number }>('SELECT COUNT(*)::int AS n FROM minion_jobs');
  return Number(rows[0]!.n);
}

describe('shared jobs flag parsers (#12471)', () => {
  beforeEach(() => {
    _resetCliExitVerdictForTests();
  });

  afterEach(() => {
    _resetCliExitVerdictForTests();
  });

  test('parseMaxRssFlag rejects unit suffixes, partial strings, non-numeric, negative, and sub-256 values', () => {
    for (const bad of ['512gb', '512kb', '0gb', '512abc', '512.5', 'abc', '-1', '128']) {
      const res = invokeParser(() => parseMaxRssFlag(['work', '--max-rss', bad]));
      expect(res.refused, `--max-rss ${bad} must be rejected (got value=${String(res.value)})`).toBe(true);
    }
  });

  test('parseMaxWaitingFlag rejects partial strings, decimals, negative, zero, and non-numeric values', () => {
    for (const bad of ['5abc', '2.5', '10ms', '-1', '0', 'abc']) {
      const res = invokeParser(() => parseMaxWaitingFlag(['submit', 'noop', '--max-waiting', bad]));
      expect(res.refused, `--max-waiting ${bad} must be rejected (got value=${String(res.value)})`).toBe(true);
    }
  });

  test('parseMaxRssFlag and parseMaxWaitingFlag accept valid inputs and preserve clamping', () => {
    expect(parseMaxRssFlag(['work'])).toBeUndefined();
    expect(parseMaxRssFlag(['work', '--max-rss', '0'])).toBe(0);
    expect(parseMaxRssFlag(['work', '--max-rss', '256'])).toBe(256);
    expect(parseMaxRssFlag(['work', '--max-rss', '2048'])).toBe(2048);

    expect(parseMaxWaitingFlag(['submit', 'noop'])).toBeUndefined();
    expect(parseMaxWaitingFlag(['submit', 'noop', '--max-waiting', '1'])).toBe(1);
    expect(parseMaxWaitingFlag(['submit', 'noop', '--max-waiting', '10'])).toBe(10);
    expect(parseMaxWaitingFlag(['submit', 'noop', '--max-waiting', '200'])).toBe(100);
  });
});

describe('jobs supervisor start (#12470) and jobs work numeric flags', () => {
  let pgHome: string;
  let pidFile: string;

  beforeAll(async () => {
    pgHome = mkdtempSync(join(tmpdir(), 'gbrain-jobs-arg-safety-pg-'));
    pidFile = join(pgHome, 'supervisor.pid');
    await withEnv({ GBRAIN_HOME: pgHome, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      saveConfig({ engine: 'postgres', database_url: 'postgresql://127.0.0.1:5432/gbrain_test' } as never);
    });
  });

  afterAll(() => {
    rmSync(pgHome, { recursive: true, force: true });
  });

  beforeEach(() => {
    _resetCliExitVerdictForTests();
  });

  afterEach(() => {
    _resetCliExitVerdictForTests();
  });

  test('jobs supervisor start rejects invalid, zero, negative, and partial --concurrency before starting', async () => {
    const stubEngine = { kind: 'postgres' } as unknown as BrainEngine;

    for (const bad of ['abc', '0', '-2', '2abc', '1.5']) {
      let startCalled = false;
      const startSpy = spyOn(MinionSupervisor.prototype, 'start').mockImplementation(async () => {
        startCalled = true;
      });
      try {
        const res = await invokeJobs(
          stubEngine,
          ['supervisor', 'start', '--concurrency', bad, '--cli-path', process.execPath, '--pid-file', pidFile],
          pgHome,
        );
        expect(res.refused, `supervisor --concurrency ${bad} must be rejected`).toBe(true);
        expect(startCalled, `supervisor --concurrency ${bad} must not reach supervisor.start()`).toBe(false);
      } finally {
        startSpy.mockRestore();
      }
    }
  });

  test('jobs supervisor start rejects invalid, zero, negative, and partial --max-crashes before starting', async () => {
    const stubEngine = { kind: 'postgres' } as unknown as BrainEngine;

    for (const bad of ['abc', '0', '-3', '5x', '2.5']) {
      let startCalled = false;
      const startSpy = spyOn(MinionSupervisor.prototype, 'start').mockImplementation(async () => {
        startCalled = true;
      });
      try {
        const res = await invokeJobs(
          stubEngine,
          ['supervisor', 'start', '--max-crashes', bad, '--cli-path', process.execPath, '--pid-file', pidFile],
          pgHome,
        );
        expect(res.refused, `supervisor --max-crashes ${bad} must be rejected`).toBe(true);
        expect(startCalled, `supervisor --max-crashes ${bad} must not reach supervisor.start()`).toBe(false);
      } finally {
        startSpy.mockRestore();
      }
    }
  });

  test('jobs work rejects partial, invalid, negative, and sub-1000 --health-interval before readiness probe', async () => {
    for (const bad of ['60000ms', '1000abc', '0ms', '1000.5', 'abc', '-1', '500']) {
      let reachedReadiness = false;
      const sentinelEngine = {
        kind: 'postgres',
        executeRaw: async () => {
          reachedReadiness = true;
          throw new Error('sentinel:stop-at-readiness');
        },
      } as unknown as BrainEngine;

      const res = await invokeJobs(sentinelEngine, ['work', '--health-interval', bad], pgHome);
      expect(res.refused, `jobs work --health-interval ${bad} must be rejected`).toBe(true);
      expect(reachedReadiness, `jobs work --health-interval ${bad} must fail before DB readiness probe`).toBe(false);
    }
  });

  test('jobs work rejects invalid unit-suffixed and non-numeric --max-rss before readiness probe (#12471)', async () => {
    for (const bad of ['512gb', '512kb', '0gb', 'abc']) {
      let reachedReadiness = false;
      const sentinelEngine = {
        kind: 'postgres',
        executeRaw: async () => {
          reachedReadiness = true;
          throw new Error('sentinel:stop-at-readiness');
        },
      } as unknown as BrainEngine;

      const res = await invokeJobs(sentinelEngine, ['work', '--max-rss', bad], pgHome);
      expect(res.refused, `jobs work --max-rss ${bad} must be rejected`).toBe(true);
      expect(reachedReadiness, `jobs work --max-rss ${bad} must fail before DB readiness probe`).toBe(false);
    }
  });

  test('jobs supervisor start and jobs work accept valid numeric flags', async () => {
    const stubEngine = { kind: 'postgres' } as unknown as BrainEngine;
    let startCalled = false;
    const startSpy = spyOn(MinionSupervisor.prototype, 'start').mockImplementation(async () => {
      startCalled = true;
    });
    try {
      const supRes = await invokeJobs(
        stubEngine,
        [
          'supervisor', 'start',
          '--concurrency', '3',
          '--max-crashes', '5',
          '--max-rss', '512',
          '--health-interval', '60000',
          '--cli-path', process.execPath,
          '--pid-file', pidFile,
        ],
        pgHome,
      );
      expect(supRes.refused).toBe(false);
      expect(startCalled).toBe(true);
    } finally {
      startSpy.mockRestore();
    }

    for (const validArgs of [
      ['work', '--health-interval', '60000', '--max-rss', '512'],
      ['work', '--health-interval', '0', '--max-rss', '0'],
    ]) {
      let reachedReadiness = false;
      const sentinelEngine = {
        kind: 'postgres',
        executeRaw: async () => {
          reachedReadiness = true;
          throw new Error('sentinel:stop-at-readiness');
        },
      } as unknown as BrainEngine;
      await invokeJobs(sentinelEngine, validArgs, pgHome);
      expect(reachedReadiness, `valid ${validArgs.join(' ')} must pass flag validation`).toBe(true);
    }
  });
});

for (const backend of testBackends()) {
  describe(`jobs CLI arg safety (${backend})`, () => {
    let engine: BrainEngine;
    let closeBackend: (() => Promise<void>) | undefined;
    let homeDir: string;

    beforeAll(async () => {
      homeDir = emptyHome();
      if (backend === 'pglite') {
        const lite = new PGLiteEngine();
        await lite.connect({});
        await lite.initSchema();
        engine = lite;
      } else {
        const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = pg.engine;
        closeBackend = pg.close;
      }
    }, 120_000);

    afterAll(async () => {
      if (closeBackend) await closeBackend();
      else await engine.disconnect();
      rmSync(homeDir, { recursive: true, force: true });
    });

    beforeEach(async () => {
      _resetCliExitVerdictForTests();
      await engine.executeRaw('DELETE FROM minion_jobs');
    });

    afterEach(() => {
      _resetCliExitVerdictForTests();
    });

    test('jobs watch --refresh-ms rejects NaN/abc, 0, negative, empty, and partial strings (#12469)', async () => {
      const invalidArgvs = [
        ['watch', '--json', '--refresh-ms', 'abc'],
        ['watch', '--json', '--refresh-ms=abc'],
        ['watch', '--json', '--refresh-ms', '0'],
        ['watch', '--json', '--refresh-ms=0'],
        ['watch', '--json', '--refresh-ms', '-100'],
        ['watch', '--json', '--refresh-ms', '500ms'],
        ['watch', '--json', '--refresh-ms=250abc'],
        ['watch', '--json', '--refresh-ms', '1.5'],
        ['watch', '--json', '--refresh-ms='],
      ];

      for (const argv of invalidArgvs) {
        const res = await invokeJobs(engine, argv, homeDir);
        expect(res.refused, `${argv.join(' ')} must be rejected`).toBe(true);
        expect(res.stdout, `${argv.join(' ')} must not emit a watch snapshot`).not.toContain('jobs.watch.snapshot');
      }
    });

    test('jobs list --limit rejects negative, zero, non-numeric, and partial strings without SQL errors (#12468)', async () => {
      for (let i = 1; i <= 5; i++) {
        await seedJobWithId(engine, i, 'completed');
      }

      for (const bad of ['-5', '0', 'abc', '2abc', '5abc', '1.5']) {
        let queriedMinionJobs = false;
        const origExecuteRaw = engine.executeRaw.bind(engine);
        const rawSpy = spyOn(engine, 'executeRaw').mockImplementation(((sql: string, params?: unknown[], opts?: unknown) => {
          if (/\bminion_jobs\b/i.test(sql)) queriedMinionJobs = true;
          return origExecuteRaw(sql, params as never, opts as never);
        }) as typeof engine.executeRaw);

        try {
          const res = await invokeJobs(engine, ['list', '--limit', bad, '--json'], homeDir);
          const diag = `${res.stderr} ${res.thrown instanceof Error ? res.thrown.message : String(res.thrown ?? '')}`;
          expect(res.refused, `jobs list --limit ${bad} must be rejected`).toBe(true);
          expect(queriedMinionJobs, `jobs list --limit ${bad} must fail before querying minion_jobs`).toBe(false);
          expect(diag, `jobs list --limit ${bad} must not leak a raw SQL error`).not.toMatch(/LIMIT must not be negative|invalid input syntax/i);
          expect(res.stdout.trim().startsWith('['), `jobs list --limit ${bad} must not print a JSON job list`).toBe(false);
        } finally {
          rawSpy.mockRestore();
        }
      }
    });

    test('jobs submit --max-waiting rejects partial strings without enqueueing a row (#12471)', async () => {
      for (const bad of ['5abc', '2.5', '-1', 'abc']) {
        const res = await invokeJobs(engine, ['submit', 'noop', '--max-waiting', bad, '--queue-only'], homeDir);
        expect(res.refused, `jobs submit --max-waiting ${bad} must be rejected`).toBe(true);
        expect(await countJobs(engine), `jobs submit --max-waiting ${bad} must not enqueue any row`).toBe(0);
      }
    });

    test('jobs delete rejects non-exact job IDs and leaves job #9 and #12 intact (#12438)', async () => {
      const badIds = ['9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d', '12,34', '12abc', '9.5', '0', '-9'];
      await seedJobWithId(engine, 9, 'completed');
      await seedJobWithId(engine, 12, 'completed');
      for (const bad of badIds) {
        const res = await invokeJobs(engine, ['delete', bad], homeDir);
        expect(res.refused, `jobs delete ${bad} must be rejected`).toBe(true);
        expect(await fetchJobStatus(engine, 9), `jobs delete ${bad} must leave job #9 intact`).toBe('completed');
        expect(await fetchJobStatus(engine, 12), `jobs delete ${bad} must leave job #12 intact`).toBe('completed');
      }
    });

    test('jobs cancel rejects non-exact job IDs and leaves job #9 and #12 intact (#12438)', async () => {
      const badIds = ['9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d', '12,34', '12abc', '9.5', '0', '-9'];
      await seedJobWithId(engine, 9, 'waiting');
      await seedJobWithId(engine, 12, 'waiting');
      for (const bad of badIds) {
        const res = await invokeJobs(engine, ['cancel', bad], homeDir);
        expect(res.refused, `jobs cancel ${bad} must be rejected`).toBe(true);
        expect(await fetchJobStatus(engine, 9), `jobs cancel ${bad} must leave job #9 waiting`).toBe('waiting');
        expect(await fetchJobStatus(engine, 12), `jobs cancel ${bad} must leave job #12 waiting`).toBe('waiting');
      }
    });

    test('jobs retry rejects non-exact job IDs and leaves job #9 and #12 intact (#12438)', async () => {
      const badIds = ['9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d', '12,34', '12abc', '9.5', '0', '-9'];
      await seedJobWithId(engine, 9, 'failed');
      await seedJobWithId(engine, 12, 'dead');
      for (const bad of badIds) {
        const res = await invokeJobs(engine, ['retry', bad], homeDir);
        expect(res.refused, `jobs retry ${bad} must be rejected`).toBe(true);
        expect(await fetchJobStatus(engine, 9), `jobs retry ${bad} must leave job #9 failed`).toBe('failed');
        expect(await fetchJobStatus(engine, 12), `jobs retry ${bad} must leave job #12 dead`).toBe('dead');
      }
    });

    test('jobs get rejects non-exact job IDs instead of returning job #9 or #12 (#12438)', async () => {
      const badIds = ['9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d', '12,34', '12abc', '9.5', '0', '-9'];
      await seedJobWithId(engine, 9, 'completed');
      await seedJobWithId(engine, 12, 'waiting');
      for (const bad of badIds) {
        const res = await invokeJobs(engine, ['get', bad, '--json'], homeDir);
        expect(res.refused, `jobs get ${bad} must be rejected`).toBe(true);
        expect(res.stdout, `jobs get ${bad} must not return job #9 or #12`).not.toMatch(/"id"\s*:\s*(9|12)\b/);
      }
    });

    test('jobs wait rejects non-canonical numeric IDs and malformed IDs', async () => {
      await seedJobWithId(engine, 9, 'completed');
      const badIds = ['9.0', '0x9', '9e0', '0b1001', '0o11', '0', '-9', '9abc', '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d', '12,34'];

      for (const bad of badIds) {
        const res = await invokeJobs(engine, ['wait', bad, '--json'], homeDir);
        expect(res.refused, `jobs wait ${bad} must be rejected`).toBe(true);
        expect(res.stdout, `jobs wait ${bad} must not print job #9`).not.toMatch(/"id"\s*:\s*9\b/);
      }
    });

    test('jobs prune --older-than rejects malformed and partial values without deleting rows (#12446)', async () => {
      await seedJobWithId(engine, 21, 'completed', { ageDays: 10 });
      await seedJobWithId(engine, 22, 'completed', { ageDays: 5 });
      for (let i = 23; i <= 26; i++) {
        await seedJobWithId(engine, i, 'completed', { ageDays: 0 });
      }

      for (const bad of ['1abc', '5foo', '1.5d', '0d', '-5d', 'abc']) {
        const res = await invokeJobs(engine, ['prune', '--older-than', bad], homeDir);
        expect(res.refused, `jobs prune --older-than ${bad} must be rejected`).toBe(true);
        expect(await fetchJobStatus(engine, 21), `--older-than ${bad} must not prune 10d job`).toBe('completed');
        expect(await fetchJobStatus(engine, 22), `--older-than ${bad} must not prune 5d job`).toBe('completed');
      }
    });

    test('jobs prune --older-than never silently treats 1y as 1d or 2w as 2d (#12446)', async () => {
      await seedJobWithId(engine, 21, 'completed', { ageDays: 10 });
      await seedJobWithId(engine, 22, 'completed', { ageDays: 5 });
      for (let i = 23; i <= 26; i++) {
        await seedJobWithId(engine, i, 'completed', { ageDays: 0 });
      }

      // 1y must either be rejected as unsupported or honored as ~365d — never silently treated as 1d.
      const yearRes = await invokeJobs(engine, ['prune', '--older-than', '1y'], homeDir);
      expect(await fetchJobStatus(engine, 21), '--older-than 1y must never prune a 10-day-old job as 1d').toBe('completed');
      expect(await fetchJobStatus(engine, 22), '--older-than 1y must never prune a 5-day-old job as 1d').toBe('completed');
      if (!yearRes.refused) {
        expect(yearRes.stdout).not.toContain('older than 1 days');
      }

      // 2w must either be rejected as unsupported or honored as 14d — never silently treated as 2d.
      const weekRes = await invokeJobs(engine, ['prune', '--older-than', '2w'], homeDir);
      expect(await fetchJobStatus(engine, 21), '--older-than 2w must never prune a 10-day-old job as 2d').toBe('completed');
      expect(await fetchJobStatus(engine, 22), '--older-than 2w must never prune a 5-day-old job as 2d').toBe('completed');
      if (!weekRes.refused) {
        expect(weekRes.stdout).not.toContain('older than 2 days');
      }
    });

    test('jobs prune rejects unknown flags without deleting any rows (#12446)', async () => {
      await seedJobWithId(engine, 31, 'completed', { queue: 'alpha', name: 'sync', ageDays: 60 });
      await seedJobWithId(engine, 32, 'completed', { queue: 'beta', name: 'lint', ageDays: 60 });
      for (let i = 34; i <= 37; i++) {
        await seedJobWithId(engine, i, 'completed', { queue: 'default', name: 'noop', ageDays: 0 });
      }

      const unknownRes = await invokeJobs(engine, ['prune', '--older-than', '30d', '--unknown-filter', 'foo'], homeDir);
      expect(unknownRes.refused, 'jobs prune --unknown-filter must be rejected').toBe(true);
      expect(await countJobs(engine)).toBe(6);
    });

    test('jobs prune never silently ignores --queue, --status, or --name to wipe unrelated rows (#12446)', async () => {
      const reseedPruneMatrix = async () => {
        await engine.executeRaw('DELETE FROM minion_jobs');
        await seedJobWithId(engine, 31, 'completed', { queue: 'alpha', name: 'sync', ageDays: 60 });
        await seedJobWithId(engine, 32, 'completed', { queue: 'beta', name: 'lint', ageDays: 60 });
        await seedJobWithId(engine, 33, 'cancelled', { queue: 'alpha', name: 'sync', ageDays: 60 });
        for (let i = 34; i <= 37; i++) {
          await seedJobWithId(engine, i, 'completed', { queue: 'default', name: 'noop', ageDays: 0 });
        }
      };

      // --queue alpha must never silently wipe queue beta.
      await reseedPruneMatrix();
      const queueRes = await invokeJobs(engine, ['prune', '--older-than', '30d', '--queue', 'alpha'], homeDir);
      expect(await fetchJobStatus(engine, 32), 'jobs prune --queue alpha must leave queue beta untouched').toBe('completed');
      if (queueRes.refused) {
        expect(await fetchJobStatus(engine, 31)).toBe('completed');
      } else {
        expect(await fetchJobStatus(engine, 31)).toBeNull();
      }

      // --status cancelled must never silently wipe completed rows.
      await reseedPruneMatrix();
      const statusRes = await invokeJobs(engine, ['prune', '--older-than', '30d', '--status', 'cancelled'], homeDir);
      expect(await fetchJobStatus(engine, 31), 'jobs prune --status cancelled must leave completed jobs untouched').toBe('completed');
      expect(await fetchJobStatus(engine, 32), 'jobs prune --status cancelled must leave completed jobs untouched').toBe('completed');
      if (statusRes.refused) {
        expect(await fetchJobStatus(engine, 33)).toBe('cancelled');
      } else {
        expect(await fetchJobStatus(engine, 33)).toBeNull();
      }

      // --name sync must never silently wipe lint rows.
      await reseedPruneMatrix();
      const nameRes = await invokeJobs(engine, ['prune', '--older-than', '30d', '--name', 'sync'], homeDir);
      expect(await fetchJobStatus(engine, 32), 'jobs prune --name sync must leave lint jobs untouched').toBe('completed');
      if (nameRes.refused) {
        expect(await fetchJobStatus(engine, 31)).toBe('completed');
      } else {
        expect(await fetchJobStatus(engine, 31)).toBeNull();
      }
    });

    test('valid positive-path commands work cleanly across watch, list, get, wait, cancel, retry, delete, submit, and prune', async () => {
      // watch --refresh-ms (parser + CLI)
      expect(parseRefreshMs(['watch'])).toBe(1000);
      expect(parseRefreshMs(['watch', '--refresh-ms', '250'])).toBe(250);
      expect(parseRefreshMs(['watch', '--refresh-ms=500'])).toBe(500);
      const watchSpace = await invokeJobs(engine, ['watch', '--json', '--refresh-ms', '250'], homeDir);
      expect(watchSpace.refused).toBe(false);
      expect(JSON.parse(watchSpace.stdout.trim()).event).toBe('jobs.watch.snapshot');
      const watchEq = await invokeJobs(engine, ['watch', '--json', '--refresh-ms=500'], homeDir);
      expect(watchEq.refused).toBe(false);
      expect(JSON.parse(watchEq.stdout.trim()).event).toBe('jobs.watch.snapshot');

      // list --limit
      for (let i = 1; i <= 5; i++) {
        await seedJobWithId(engine, i, 'completed');
      }
      const listRes = await invokeJobs(engine, ['list', '--limit', '2', '--json'], homeDir);
      expect(listRes.refused).toBe(false);
      const listed = JSON.parse(listRes.stdout) as Array<{ id: number }>;
      expect(Array.isArray(listed)).toBe(true);
      expect(listed).toHaveLength(2);

      // get, wait, cancel, retry, delete with exact integer IDs
      await engine.executeRaw('DELETE FROM minion_jobs');
      await seedJobWithId(engine, 9, 'waiting');
      await seedJobWithId(engine, 12, 'failed');
      await seedJobWithId(engine, 15, 'completed');

      const getRes = await invokeJobs(engine, ['get', '9', '--json'], homeDir);
      expect(getRes.refused).toBe(false);
      expect(JSON.parse(getRes.stdout).id).toBe(9);

      const waitRes = await invokeJobs(engine, ['wait', '15', '--timeout', '5s', '--json'], homeDir);
      expect(waitRes.refused).toBe(false);
      expect(JSON.parse(waitRes.stdout)).toMatchObject({ id: 15, status: 'completed' });

      const cancelRes = await invokeJobs(engine, ['cancel', '9'], homeDir);
      expect(cancelRes.refused).toBe(false);
      expect(await fetchJobStatus(engine, 9)).toBe('cancelled');

      const retryRes = await invokeJobs(engine, ['retry', '12'], homeDir);
      expect(retryRes.refused).toBe(false);
      expect(await fetchJobStatus(engine, 12)).toBe('waiting');

      const deleteRes = await invokeJobs(engine, ['delete', '9'], homeDir);
      expect(deleteRes.refused).toBe(false);
      expect(await fetchJobStatus(engine, 9)).toBeNull();
      expect(await fetchJobStatus(engine, 12)).toBe('waiting');

      // submit --max-waiting valid positive integer
      const submitRes = await invokeJobs(engine, ['submit', 'noop', '--max-waiting', '5', '--queue-only'], homeDir);
      expect(submitRes.refused).toBe(false);

      // prune --older-than valid dry-run, 30d, and bare 30
      await engine.executeRaw('DELETE FROM minion_jobs');
      await seedJobWithId(engine, 41, 'completed', { ageDays: 60 });
      await seedJobWithId(engine, 42, 'completed', { ageDays: 60 });
      await seedJobWithId(engine, 43, 'waiting', { ageDays: 60 });
      for (let i = 44; i <= 47; i++) {
        await seedJobWithId(engine, i, 'completed', { ageDays: 0 });
      }

      const dryRes = await invokeJobs(engine, ['prune', '--older-than', '30d', '--dry-run'], homeDir);
      expect(dryRes.refused).toBe(false);
      expect(await countJobs(engine)).toBe(7);

      const pruneRes = await invokeJobs(engine, ['prune', '--older-than', '30d'], homeDir);
      expect(pruneRes.refused).toBe(false);
      expect(await fetchJobStatus(engine, 41)).toBeNull();
      expect(await fetchJobStatus(engine, 42)).toBeNull();
      expect(await fetchJobStatus(engine, 43)).toBe('waiting');
      expect(await countJobs(engine)).toBe(5);

      await seedJobWithId(engine, 48, 'completed', { ageDays: 45 });
      const barePruneRes = await invokeJobs(engine, ['prune', '--older-than', '30'], homeDir);
      expect(barePruneRes.refused).toBe(false);
      expect(await fetchJobStatus(engine, 48)).toBeNull();
      expect(await countJobs(engine)).toBe(5);
    });
  });
}
