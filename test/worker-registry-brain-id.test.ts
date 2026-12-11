/**
 * #9229: currentBrainId() canonicalizes Postgres connection URLs so
 * cosmetic differences (query params, default port, host case, password
 * rotation, postgres:// vs postgresql://) produce the same brain_id and
 * workers remain visible to readWorkers().
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withEnv } from './helpers/with-env.ts';
import { currentBrainId, legacyBrainId, readWorkers, registerWorker } from '../src/core/minions/worker-registry.ts';
import { resolveExistingSupervisorPidFile } from '../src/core/minions/supervisor.ts';

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-brain-id-'));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function buildPgUrl(opts: { scheme?: string; user: string; pw?: string; host: string; port?: number; db: string; query?: string }): string {
  const u = new URL(`${opts.scheme ?? 'postgresql'}://${opts.host}/${opts.db}`);
  u.username = opts.user;
  if (opts.pw) u.password = opts.pw;
  if (opts.port) u.port = String(opts.port);
  if (opts.query) u.search = opts.query;
  return u.toString();
}

function writeDbUrl(url: string): void {
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'postgres', database_url: url }));
}

describe('#9229: canonical currentBrainId()', () => {
  test('same database with different query params, scheme, port default, host case, or password yields identical brain_id', async () => {
    await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      writeDbUrl(buildPgUrl({ user: 'alice', pw: 'pw-one', host: 'db.example.com', db: 'brain' }));
      const base = currentBrainId();

      const variants = [
        buildPgUrl({ scheme: 'postgres', user: 'alice', pw: 'pw-two', host: 'DB.EXAMPLE.COM', port: 5432, db: 'brain' }),
        buildPgUrl({ user: 'alice', pw: 'pw-one', host: 'db.example.com', port: 5432, db: 'brain', query: 'connect_timeout=10&sslmode=require' }),
        buildPgUrl({ user: 'alice', host: 'db.example.com', db: 'brain', query: 'sslmode=verify-full&pgbouncer=true' }),
      ];
      for (const variant of variants) {
        writeDbUrl(variant);
        expect(currentBrainId()).toBe(base);
      }
    });
  });

  test('distinct databases, ports, hosts, or pooler usernames keep distinct brain_ids', async () => {
    await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      writeDbUrl(buildPgUrl({ user: 'postgres.projA', pw: 'pw', host: 'pooler.example.com', port: 6543, db: 'postgres' }));
      const a = currentBrainId();

      writeDbUrl(buildPgUrl({ user: 'postgres.projB', pw: 'pw', host: 'pooler.example.com', port: 6543, db: 'postgres' }));
      expect(currentBrainId()).not.toBe(a);

      writeDbUrl(buildPgUrl({ user: 'postgres.projA', pw: 'pw', host: 'pooler.example.com', port: 5432, db: 'postgres' }));
      expect(currentBrainId()).not.toBe(a);

      writeDbUrl(buildPgUrl({ user: 'postgres.projA', pw: 'pw', host: 'pooler.example.com', port: 6543, db: 'otherdb' }));
      expect(currentBrainId()).not.toBe(a);

      writeDbUrl(buildPgUrl({ user: 'alice', pw: 'pw', host: 'db.example.com', db: 'shared', query: 'options=-c%20search_path%3Dtenant_a&sslmode=require' }));
      const schemaA = currentBrainId();
      writeDbUrl(buildPgUrl({ user: 'alice', pw: 'pw', host: 'db.example.com', db: 'shared', query: 'options=-c%20search_path%3Dtenant_b&sslmode=require' }));
      expect(currentBrainId()).not.toBe(schemaA);
      writeDbUrl(buildPgUrl({ user: 'alice', pw: 'rotated', host: 'DB.EXAMPLE.COM', port: 5432, db: 'shared', query: 'prepare=false&options=-c%20search_path%3Dtenant_a' }));
      expect(currentBrainId()).toBe(schemaA);

      // Direct search_path, database, and user query parameters (honored by vendored Postgres StartupMessage) MUST stay distinct.
      writeDbUrl(buildPgUrl({ user: 'alice', pw: 'pw', host: 'db.example.com', db: 'shared', query: 'search_path=schema_one&sslmode=require' }));
      const spA = currentBrainId();
      writeDbUrl(buildPgUrl({ user: 'alice', pw: 'pw', host: 'db.example.com', db: 'shared', query: 'search_path=schema_two&sslmode=require' }));
      expect(currentBrainId()).not.toBe(spA);

      writeDbUrl(buildPgUrl({ user: 'alice', pw: 'pw', host: 'db.example.com', db: 'shared', query: 'database=db_one' }));
      const dbOne = currentBrainId();
      writeDbUrl(buildPgUrl({ user: 'alice', pw: 'pw', host: 'db.example.com', db: 'shared', query: 'database=db_two' }));
      expect(currentBrainId()).not.toBe(dbOne);
    });
  });

  test('worker registered under one URL spelling is visible to readWorkers() under another equivalent URL', async () => {
    await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      writeDbUrl(buildPgUrl({ user: 'alice', pw: 'old-pw', host: 'db.example.com', port: 5432, db: 'brain', query: 'connect_timeout=10' }));
      const cleanup = registerWorker({
        pid: process.pid,
        queue: 'default',
        nice_requested: 10,
        nice_effective: 10,
        started_at: Date.now(),
      });
      try {
        writeDbUrl(buildPgUrl({ scheme: 'postgres', user: 'alice', pw: 'new-pw', host: 'DB.EXAMPLE.COM', db: 'brain', query: 'sslmode=require' }));
        const live = readWorkers(() => 10);
        expect(live).toHaveLength(1);
        expect(live[0]!.pid).toBe(process.pid);
      } finally {
        cleanup();
      }
    });
  });

  test('readWorkers() stays backward-compatible with an existing worker stamped with the legacy raw URL hash', async () => {
    await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      const rawUrl = buildPgUrl({ user: 'alice', pw: 'pw-legacy', host: 'db.example.com', db: 'brain', query: 'connect_timeout=10' });
      writeDbUrl(rawUrl);
      let h = 5381;
      for (let i = 0; i < rawUrl.length; i++) h = ((h << 5) + h + rawUrl.charCodeAt(i)) | 0;
      const legacyId = (h >>> 0).toString(36);

      const cleanup = registerWorker({
        pid: process.pid,
        queue: 'default',
        nice_requested: 10,
        nice_effective: 10,
        started_at: Date.now(),
        brain_id: legacyId,
      });
      try {
        const live = readWorkers(() => 10);
        expect(live).toHaveLength(1);
        expect(live[0]!.pid).toBe(process.pid);
      } finally {
        cleanup();
      }

      // Supervisor PID lookup falls back to an existing pre-upgrade legacy PID file until the old supervisor exits.
      const legacyPidFile = join(home, '.gbrain', `supervisor-${legacyBrainId()}.pid`);
      const canonicalPidFile = join(home, '.gbrain', `supervisor-${currentBrainId()}.pid`);
      expect(legacyPidFile).not.toBe(canonicalPidFile);
      expect(resolveExistingSupervisorPidFile()).toBe(canonicalPidFile);
      writeFileSync(legacyPidFile, `${process.pid}\n`);
      expect(resolveExistingSupervisorPidFile()).toBe(legacyPidFile);
      writeFileSync(canonicalPidFile, `${process.pid}\n`);
      expect(resolveExistingSupervisorPidFile()).toBe(canonicalPidFile);
    });
  });

  test('implicit Postgres port honors PGPORT so clusters on nondefault ports never collide with :5432', async () => {
    await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, PGPORT: '6432' }, async () => {
      writeDbUrl(buildPgUrl({ user: 'alice', pw: 'pw', host: 'db.example.com', db: 'brain' }));
      const implicitWithPgPort = currentBrainId();

      writeDbUrl(buildPgUrl({ user: 'alice', pw: 'pw', host: 'db.example.com', port: 6432, db: 'brain' }));
      const explicit6432 = currentBrainId();

      writeDbUrl(buildPgUrl({ user: 'alice', pw: 'pw', host: 'db.example.com', port: 5432, db: 'brain' }));
      const explicit5432 = currentBrainId();

      expect(implicitWithPgPort).toBe(explicit6432);
      expect(implicitWithPgPort).not.toBe(explicit5432);
    });
  });
});
