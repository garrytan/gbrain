/**
 * A `connection` warning about a database doctor did reach is not "the database checks did not run" (#13330).
 *
 * Protects: with the direct address of a pooled Postgres brain only in `~/.gbrain/env`, doctor warns that it could not
 * verify the address, still scores the brain and still counts the page-class checks it ran. A database that was not
 * reached keeps them unknown.
 * Fails when: any connection status but ok is read as a run without database checks.
 * Seams: the offline case uses a stand-in engine; the Postgres case runs the CLI on a throwaway database.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeDoctorReport, type Check } from '../src/commands/doctor.ts';
import { alertRanChecks } from '../src/commands/doctor/alert.ts';
import { budgetUnknownCheck } from '../src/commands/doctor/budget.ts';
import { connectionEntry, offlineConnectionEntry } from '../src/commands/doctor/checks/db-connection.ts';
import { PAGE_CHECK_NAMES } from '../src/core/doctor-categories.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const REPO = join(import.meta.dir, '..');
const NO_URLS = { GBRAIN_DIRECT_DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, DATABASE_URL: undefined, GBRAIN_DISABLE_DIRECT_POOL: undefined };
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-doctor-reached-'));
  mkdirSync(join(home, '.gbrain'));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const saveDirectAddress = (url: string) => writeFileSync(join(home, '.gbrain', 'env'), `export GBRAIN_DIRECT_DATABASE_URL="${url}"\n`);

test('an unverified direct address leaves the brain scored and the alert clear; an unreached database leaves both unknown', async () => {
  const context = { args: [], fastMode: false, tier: 'ops', progress: { start() {}, heartbeat() {}, finish() {} } };
  const verdict = (checks: Check[]) => {
    const report = computeDoctorReport(checks, { alertRan: alertRanChecks(checks, 'standard') });
    return { level: report.alert!.level, unknown: report.alert!.unknown.map((u) => u.check).sort(), brainUnknown: report.unknown_scores?.includes('brain') ?? false };
  };
  await withEnv({ GBRAIN_HOME: home, ...NO_URLS }, async () => {
    for (const direct of ['postgresql://brain_app@pooler.example.test:5432/brain', 'postgresql://brain_app@direct.example.test:5432/brain']) {
      saveDirectAddress(direct);
      const engine = { kind: 'postgres', connectedDatabaseUrl: 'postgresql://brain_app@pooler.example.test:6432/brain', executeRaw: async () => [{ ok: 1 }] };
      const checks = await connectionEntry.run({ ...context, engine } as never) as Check[];
      expect(checks.find((c) => c.name === 'connection')).toMatchObject({ status: 'warn', details: { reason: 'direct_route_unverified_host_diff' } });
      expect(verdict(checks)).toEqual({ level: 'none', unknown: [], brainUnknown: false });
    }

    const everyPageCheck = [...PAGE_CHECK_NAMES].sort();
    const offline = await offlineConnectionEntry.run({ ...context, engine: null, dbSource: 'config-file' } as never) as Check[];
    expect(offline.find((c) => c.name === 'connection')?.status).toBe('warn');
    expect(verdict(offline)).toEqual({ level: 'unknown', unknown: everyPageCheck, brainUnknown: true });
    expect(verdict([budgetUnknownCheck('connection', 5, 5)])).toEqual({ level: 'unknown', unknown: everyPageCheck, brainUnknown: true });
  });
});

test('a database name a pooler made up is only a warning; two names on one server still fail', async () => {
  const cases: Array<[main: string, direct: string, status: 'warn' | 'fail']> = [
    ['pooler.example.test:6432/brain', 'pooler.example.test:5432/brain_prod', 'warn'],
    ['pooler.example.test:6432/brain', 'direct.example.test:5432/brain_prod', 'warn'],
    ['localhost:6432/brain', '127.0.0.1:5432/brain_prod', 'warn'],
    ['direct.example.test:5432/brain', 'direct.example.test:5432/brain_old', 'fail'],
    ['localhost:5432/brain', '127.0.0.1:5432/brain_old', 'fail'],
    ['aws-0-us-east-1.pooler.supabase.com:6543/postgres', 'aws-0-us-east-1.pooler.supabase.com:5432/other', 'fail'],
  ];
  await withEnv({ GBRAIN_HOME: home, ...NO_URLS }, async () => {
    for (const [main, direct, status] of cases) {
      saveDirectAddress(`postgresql://brain_app@${direct}`);
      const engine = { kind: 'postgres', connectedDatabaseUrl: `postgresql://brain_app@${main}`, executeRaw: async () => [{ ok: 1 }] };
      const checks = await connectionEntry.run({ engine, args: [], fastMode: false, tier: 'ops', progress: { start() {}, heartbeat() {}, finish() {} } } as never) as Check[];
      expect([main, direct, checks.find((c) => c.name === 'connection')?.status]).toEqual([main, direct, status]);
      const { alert } = computeDoctorReport(checks, { alertRan: alertRanChecks(checks, 'standard') });
      expect(alert!.level === 'none').toBe(status === 'warn');
    }
  });
});

describe.skipIf(!process.env.DATABASE_URL)('gbrain doctor on a healthy Postgres brain whose direct address is only in ~/.gbrain/env', () => {
  test('--alert --tier standard exits 0 and doctor scores the brain; an unreachable database still pages', async () => {
    const brain = await isolatedPersistencePostgres(requirePostgresTestDatabase());
    try {
      const configure = (database_url: string) => writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'postgres', database_url }));
      const doctor = (...args: string[]) => spawnSync('bun', ['run', join(REPO, 'src', 'cli.ts'), 'doctor', ...args], {
        cwd: REPO, encoding: 'utf8', timeout: 100_000,
        env: { ...process.env, GBRAIN_HOME: home, DATABASE_URL: '', GBRAIN_DATABASE_URL: '', GBRAIN_DIRECT_DATABASE_URL: '', GBRAIN_BRAIN_ID: '', GBRAIN_SKIP_STARTUP_HOOKS: '1' },
      });
      const direct = new URL(brain.databaseUrl);
      direct.hostname = 'direct.example.test';
      saveDirectAddress(direct.toString());
      configure(brain.databaseUrl);

      const alert = doctor('--alert', '--tier', 'standard', '--json');
      expect(JSON.parse(alert.stdout).alert).toMatchObject({ level: 'none', unknown: [], items: [] });
      expect(alert.status).toBe(0);
      const human = doctor();
      expect(human.stdout).toMatch(/Brain checks:\s+\d+\/100/);
      expect(human.stdout).toContain('could not be verified from this shell');

      const gone = new URL(brain.databaseUrl);
      gone.port = '1';
      configure(gone.toString());
      const dead = doctor('--alert', '--tier', 'standard', '--json');
      const deadAlert = JSON.parse(dead.stdout).alert as { items: Array<{ check: string }>; unknown: Array<{ check: string }> };
      expect(deadAlert.items.map((i) => i.check)).toContain('connection');
      expect(deadAlert.unknown.length).toBe(PAGE_CHECK_NAMES.size - 1);
      expect(dead.status).toBe(17);
    } finally {
      await brain.close();
    }
  }, 240_000);
});
