import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  DEFAULT_AUTOPILOT_STALE_AFTER_SECONDS,
  probeLiveAutopilot,
} from '../src/commands/autopilot-liveness.ts';
import { autopilotLockPath, autopilotStopsPath } from '../src/core/autopilot-paths.ts';
import { VERSION } from '../src/version.ts';
import { emptyHome, withEnv } from './helpers/with-env.ts';
import { databaseUrlFingerprint } from '../src/core/autopilot-heartbeat.ts';

const dirs: string[] = [];
function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-autopilot-liveness-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe('probeLiveAutopilot', () => {
  test('returns not_running when lock file is absent', () => {
    const dir = makeTempHome();
    const res = probeLiveAutopilot({
      lockPath: join(dir, 'autopilot.lock'),
      heartbeatPath: join(dir, 'autopilot.heartbeat.json'),
      disabledPath: join(dir, 'autopilot-disabled'),
      isPaused: () => false,
    });
    expect(res).toEqual({ live: false, reason: 'not_running' });
  });

  test('returns live when lock pid is an active autopilot process with a fresh sleep heartbeat', () => {
    const dir = makeTempHome();
    const lockPath = join(dir, 'autopilot.lock');
    const heartbeatPath = join(dir, 'autopilot.heartbeat.json');
    const nowMs = Date.parse('2026-12-07T19:00:00.000Z');
    const lockTime = new Date(nowMs - 30_000);
    writeFileSync(lockPath, '42424\n');
    utimesSync(lockPath, lockTime, lockTime);
    writeFileSync(
      heartbeatPath,
      JSON.stringify({
        pid: 42424,
        written_at: new Date(nowMs - 29_000).toISOString(),
        phase: 'sleep',
        interval_s: 600,
        base_interval_s: 300,
        next_tick_at: new Date(nowMs + 570_000).toISOString(),
      }) + '\n',
    );

    const res = probeLiveAutopilot({
      lockPath,
      heartbeatPath,
      disabledPath: join(dir, 'autopilot-disabled'),
      isPaused: () => false,
      nowMs,
      currentPid: 99999,
      lockProbeDeps: {
        isPidAlive: (pid) => pid === 42424,
        readProcessCommand: () => 'bun /usr/local/bin/gbrain autopilot --interval 300',
      },
    });

    expect(res).toEqual({
      live: true,
      pid: 42424,
      heartbeat_age_seconds: 30,
      stale_after_seconds: 900,
      phase: 'sleep',
      next_tick_at: new Date(nowMs + 570_000).toISOString(),
    });
  });

  test('#14386: an autopilot that turned itself off after freezing keeps its process, but is not live, so a plain sync imports', async () => {
    await withEnv({ GBRAIN_HOME: emptyHome() }, () => {
      mkdirSync(dirname(autopilotLockPath()), { recursive: true });
      writeFileSync(autopilotLockPath(), '42424\n');
      const probe = () => probeLiveAutopilot({
        currentPid: 99999,
        lockProbeDeps: { isPidAlive: (pid) => pid === 42424, readProcessCommand: () => 'bun /usr/local/bin/gbrain autopilot --interval 300' },
      });
      const stops = (off?: string) => writeFileSync(autopilotStopsPath(), JSON.stringify({ version: VERSION, steps: ['a', 'a', 'a'], off }));
      stops();
      expect(probe()).toMatchObject({ live: true, pid: 42424 });
      stops('autopilot turned itself off');
      expect(probe()).toEqual({ live: false, reason: 'paused' });
    });
  });

  test('returns live during an active cycle within 6x base_interval_s', () => {
    const dir = makeTempHome();
    const lockPath = join(dir, 'autopilot.lock');
    const heartbeatPath = join(dir, 'autopilot.heartbeat.json');
    const nowMs = Date.parse('2026-12-07T19:00:00.000Z');
    const lockTime = new Date(nowMs - 120_000);
    writeFileSync(lockPath, '51515\n');
    utimesSync(lockPath, lockTime, lockTime);
    writeFileSync(
      heartbeatPath,
      JSON.stringify({
        pid: 51515,
        written_at: new Date(nowMs - 120_000).toISOString(),
        phase: 'cycle',
        interval_s: null,
        base_interval_s: 300,
        next_tick_at: null,
      }) + '\n',
    );

    const res = probeLiveAutopilot({
      lockPath,
      heartbeatPath,
      disabledPath: join(dir, 'autopilot-disabled'),
      isPaused: () => false,
      nowMs,
      currentPid: 99999,
      lockProbeDeps: {
        isPidAlive: () => true,
        readProcessCommand: () => '/usr/local/bin/gbrain autopilot',
      },
    });

    expect(res).toEqual({
      live: true,
      pid: 51515,
      heartbeat_age_seconds: 120,
      stale_after_seconds: 1800,
      phase: 'cycle',
      next_tick_at: null,
    });
  });

  test('fails open with stale_heartbeat when lock mtime exceeds sidecar threshold', () => {
    const dir = makeTempHome();
    const lockPath = join(dir, 'autopilot.lock');
    const heartbeatPath = join(dir, 'autopilot.heartbeat.json');
    const nowMs = Date.parse('2026-12-07T19:30:00.000Z');
    const lockTime = new Date(nowMs - 1000_000);
    writeFileSync(lockPath, '42424\n');
    utimesSync(lockPath, lockTime, lockTime);
    writeFileSync(
      heartbeatPath,
      JSON.stringify({
        pid: 42424,
        written_at: new Date(nowMs - 1000_000).toISOString(),
        phase: 'sleep',
        interval_s: 300,
        base_interval_s: 300,
        next_tick_at: new Date(nowMs - 700_000).toISOString(),
      }) + '\n',
    );

    const res = probeLiveAutopilot({
      lockPath,
      heartbeatPath,
      disabledPath: join(dir, 'autopilot-disabled'),
      isPaused: () => false,
      nowMs,
      currentPid: 99999,
      lockProbeDeps: {
        isPidAlive: () => true,
        readProcessCommand: () => 'gbrain autopilot',
      },
    });

    expect(res).toMatchObject({
      live: false,
      reason: 'stale_heartbeat',
      pid: 42424,
      heartbeat_age_seconds: 1000,
      stale_after_seconds: 600,
    });
  });

  test('fails open with stale_heartbeat using default threshold when heartbeat sidecar is absent', () => {
    const dir = makeTempHome();
    const lockPath = join(dir, 'autopilot.lock');
    const nowMs = Date.parse('2026-12-07T19:30:00.000Z');
    const staleMs = (DEFAULT_AUTOPILOT_STALE_AFTER_SECONDS + 10) * 1000;
    const lockTime = new Date(nowMs - staleMs);
    writeFileSync(lockPath, '42424\n');
    utimesSync(lockPath, lockTime, lockTime);

    const res = probeLiveAutopilot({
      lockPath,
      heartbeatPath: join(dir, 'missing-heartbeat.json'),
      disabledPath: join(dir, 'autopilot-disabled'),
      isPaused: () => false,
      nowMs,
      currentPid: 99999,
      lockProbeDeps: {
        isPidAlive: () => true,
        readProcessCommand: () => 'gbrain autopilot',
      },
    });

    expect(res).toMatchObject({
      live: false,
      reason: 'stale_heartbeat',
      pid: 42424,
      stale_after_seconds: DEFAULT_AUTOPILOT_STALE_AFTER_SECONDS,
    });
  });

  test('fails open for dead pid, recycled foreign pid, self pid, paused, disabled, and invalid lock', () => {
    const dir = makeTempHome();
    const lockPath = join(dir, 'autopilot.lock');
    const disabledPath = join(dir, 'autopilot-disabled');
    const nowMs = Date.parse('2026-12-07T19:00:00.000Z');
    const lockTime = new Date(nowMs - 5_000);
    writeFileSync(lockPath, '42424\n');
    utimesSync(lockPath, lockTime, lockTime);

    expect(probeLiveAutopilot({
      lockPath,
      disabledPath,
      isPaused: () => false,
      nowMs,
      currentPid: 99999,
      lockProbeDeps: { isPidAlive: () => false },
    })).toEqual({ live: false, reason: 'dead_pid', pid: 42424 });

    expect(probeLiveAutopilot({
      lockPath,
      disabledPath,
      isPaused: () => false,
      nowMs,
      currentPid: 99999,
      lockProbeDeps: { isPidAlive: () => true, readProcessCommand: () => 'python3 worker.py' },
    })).toEqual({ live: false, reason: 'foreign_pid', pid: 42424 });

    expect(probeLiveAutopilot({
      lockPath,
      disabledPath,
      isPaused: () => false,
      nowMs,
      currentPid: 42424,
      lockProbeDeps: { isPidAlive: () => true, readProcessCommand: () => 'gbrain autopilot' },
    })).toEqual({ live: false, reason: 'self', pid: 42424 });

    expect(probeLiveAutopilot({
      lockPath,
      disabledPath,
      isPaused: () => true,
      nowMs,
      currentPid: 99999,
      lockProbeDeps: { isPidAlive: () => true, readProcessCommand: () => 'gbrain autopilot' },
    })).toEqual({ live: false, reason: 'paused' });

    writeFileSync(disabledPath, 'repo missing\n');
    expect(probeLiveAutopilot({
      lockPath,
      disabledPath,
      isPaused: () => false,
      nowMs,
      currentPid: 99999,
      lockProbeDeps: { isPidAlive: () => true, readProcessCommand: () => 'gbrain autopilot' },
    })).toEqual({ live: false, reason: 'disabled' });
    rmSync(disabledPath);

    writeFileSync(lockPath, 'not-a-pid\n');
    expect(probeLiveAutopilot({
      lockPath,
      disabledPath,
      isPaused: () => false,
      nowMs,
    })).toEqual({ live: false, reason: 'invalid_lock', pid: null });
  });

  test('propagates repo_path from a PID-matched fresh heartbeat sidecar', () => {
    const dir = makeTempHome();
    const lockPath = join(dir, 'autopilot.lock');
    const heartbeatPath = join(dir, 'autopilot.heartbeat.json');
    const nowMs = Date.parse('2026-12-07T19:00:00.000Z');
    const lockTime = new Date(nowMs - 15_000);
    writeFileSync(lockPath, '42424\n');
    utimesSync(lockPath, lockTime, lockTime);
    writeFileSync(
      heartbeatPath,
      JSON.stringify({
        pid: 42424,
        written_at: new Date(nowMs - 14_000).toISOString(),
        phase: 'sleep',
        interval_s: 300,
        base_interval_s: 300,
        next_tick_at: new Date(nowMs + 285_000).toISOString(),
        repo_path: '/tmp/acme-example-brain',
      }) + '\n',
    );

    const res = probeLiveAutopilot({
      lockPath,
      heartbeatPath,
      disabledPath: join(dir, 'autopilot-disabled'),
      isPaused: () => false,
      nowMs,
      currentPid: 99999,
      lockProbeDeps: {
        isPidAlive: (pid) => pid === 42424,
        readProcessCommand: () => 'gbrain autopilot --interval 300',
      },
    });

    expect(res).toEqual({
      live: true,
      pid: 42424,
      heartbeat_age_seconds: 15,
      stale_after_seconds: 600,
      phase: 'sleep',
      next_tick_at: new Date(nowMs + 285_000).toISOString(),
      repo_path: '/tmp/acme-example-brain',
    });
  });

  test('propagates engine, brain_id, and db_url_sha256 from PID-matched heartbeat and normalizes URL fingerprints without credentials', () => {
    const buildPgUrl = (base: string, user: string, pw: string): string => {
      const u = new URL(base);
      u.username = user;
      u.password = pw;
      return u.toString();
    };
    const fp1 = databaseUrlFingerprint(buildPgUrl('postgres://DB.Acme-Example.Internal:5432/brain_main?sslmode=require', 'alice', 'pw-one'));
    const fp2 = databaseUrlFingerprint(buildPgUrl('postgresql://db.acme-example.internal/brain_main?application_name=gbrain', 'alice', 'pw-two'));
    const fpOtherDb = databaseUrlFingerprint(buildPgUrl('postgres://db.acme-example.internal:5432/brain_other', 'alice', 'pw-one'));
    const fpSearchPath = databaseUrlFingerprint(buildPgUrl('postgres://db.acme-example.internal:5432/brain_main?options=-csearch_path=tenant_a', 'alice', 'pw-one'));
    const fpQueryDbOne = databaseUrlFingerprint('postgres://db.acme-example.internal:5432/brain_main?database=one');
    const fpQueryDbTwo = databaseUrlFingerprint('postgres://db.acme-example.internal:5432/brain_main?database=two');
    const fpTsaRw = databaseUrlFingerprint('postgres://db.acme-example.internal:5432/brain_main?target_session_attrs=read-write');
    const fpTsaStandby = databaseUrlFingerprint('postgres://db.acme-example.internal:5432/brain_main?target_session_attrs=standby');
    const fpSocketA = databaseUrlFingerprint('postgresql:///brain_main?host=/var/run/pg-a');
    const fpSocketB = databaseUrlFingerprint('postgresql:///brain_main?host=/var/run/pg-b');
    const fpQueryPw1 = databaseUrlFingerprint('postgres://db.acme-example.internal:5432/brain_main?password=one');
    const fpQueryPw2 = databaseUrlFingerprint('postgres://db.acme-example.internal:5432/brain_main?password=two');
    const fpMulti1 = databaseUrlFingerprint('postgresql://alice' + ':pw1@primary.acme-example.internal:5432,replica.acme-example.internal:5432/brain_main?target_session_attrs=read-write');
    const fpMulti2 = databaseUrlFingerprint('postgresql://alice' + ':pw2@PRIMARY.ACME-EXAMPLE.INTERNAL,REPLICA.ACME-EXAMPLE.INTERNAL:5432/brain_main?target_session_attrs=read-write&sslmode=require');
    const fpSupavisorTx = databaseUrlFingerprint(buildPgUrl('postgresql://aws-0-us-west-2.pooler.supabase.com:6543/postgres', 'postgres.ref', 'pw-one'));
    const fpSupavisorSess = databaseUrlFingerprint(buildPgUrl('postgresql://aws-0-us-west-2.pooler.supabase.com:5432/postgres', 'postgres.ref', 'pw-two'));
    const fpPlain5432 = databaseUrlFingerprint('postgres://db.acme-example.internal:5432/brain_main', {});
    const fpPlain5433 = databaseUrlFingerprint('postgres://db.acme-example.internal:5433/brain_main', {});
    const fpDefaultPort5432 = databaseUrlFingerprint('postgres://db.acme-example.internal/brain_main', {});
    const fpPgPort5433 = databaseUrlFingerprint('postgres://db.acme-example.internal/brain_main', { PGPORT: '5433' });

    expect(fp1).toMatch(/^[0-9a-f]{64}$/);
    expect(fp1).toBe(fp2);
    expect(fp1).not.toBe(fpOtherDb);
    expect(fp1).not.toBe(fpSearchPath);
    expect(fpQueryDbOne).not.toBe(fpQueryDbTwo);
    expect(fpTsaRw).not.toBe(fpTsaStandby);
    expect(fpSocketA).not.toBe(fpSocketB);
    expect(fpQueryPw1).toBe(fpQueryPw2);
    expect(fpMulti1).toMatch(/^[0-9a-f]{64}$/);
    expect(fpMulti1).toBe(fpMulti2);
    expect(fpSupavisorTx).toBe(fpSupavisorSess);
    expect(fpPlain5432).toBe(fpDefaultPort5432);
    expect(fpPlain5432).not.toBe(fpPlain5433);
    expect(fpPgPort5433).toBe(fpPlain5433);
    // Unparseable/libpq DSNs return null rather than hashing raw credentials.
    expect(databaseUrlFingerprint('host=db.acme-example.internal dbname=brain user=alice password=secret')).toBeNull();
    expect(databaseUrlFingerprint('postgres://bad%ZZ@db.acme-example.internal:5432/brain')).toBeNull();
    expect(databaseUrlFingerprint(null)).toBeNull();
    expect(databaseUrlFingerprint('   ')).toBeNull();

    const dir = makeTempHome();
    const lockPath = join(dir, 'autopilot.lock');
    const heartbeatPath = join(dir, 'autopilot.heartbeat.json');
    const nowMs = Date.parse('2026-12-07T19:00:00.000Z');
    const lockTime = new Date(nowMs - 10_000);
    writeFileSync(lockPath, '42424\n');
    utimesSync(lockPath, lockTime, lockTime);
    writeFileSync(
      heartbeatPath,
      JSON.stringify({
        pid: 42424,
        written_at: new Date(nowMs - 9_000).toISOString(),
        phase: 'sleep',
        interval_s: 300,
        base_interval_s: 300,
        next_tick_at: new Date(nowMs + 290_000).toISOString(),
        repo_path: '/tmp/acme-example-brain',
        engine: 'postgres',
        brain_id: '11111111-2222-3333-4444-555555555555',
        db_url_sha256: fp1!.toUpperCase(),
      }) + '\n',
    );

    const res = probeLiveAutopilot({
      lockPath,
      heartbeatPath,
      disabledPath: join(dir, 'autopilot-disabled'),
      isPaused: () => false,
      nowMs,
      currentPid: 99999,
      lockProbeDeps: {
        isPidAlive: (pid) => pid === 42424,
        readProcessCommand: () => 'gbrain autopilot --interval 300',
      },
    });
    expect(res).toEqual({
      live: true,
      pid: 42424,
      heartbeat_age_seconds: 10,
      stale_after_seconds: 600,
      phase: 'sleep',
      next_tick_at: new Date(nowMs + 290_000).toISOString(),
      repo_path: '/tmp/acme-example-brain',
      engine: 'postgres',
      brain_id: '11111111-2222-3333-4444-555555555555',
      db_url_sha256: fp1,
    });
  });
});
