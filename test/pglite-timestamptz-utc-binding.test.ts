/**
 * Cross-engine, multi-timezone regression suite for bare-date timestamptz
 * binding parity between PGLite and PostgreSQL 16 (#12819).
 *
 * Verifies across UTC, America/Los_Angeles, and Asia/Tokyo on both engines:
 *   1. Scalar, array (timestamptz[]), unnamed, and prepared-cache bindings,
 *      table INSERTs, and date-range comparisons match identically.
 *   2. Ontology corroboration / supersession / as-of reads / conflict detection
 *      stay invariant across all 3 timezones on both engines.
 *   3. Real host TZ subprocesses (TZ=UTC, TZ=America/Los_Angeles, TZ=Asia/Tokyo)
 *      bind bare dates and persist takes_resolve resolved_at at midnight UTC on
 *      both PGLite and PostgreSQL 16.
 *   4. PGLite preserves microsecond precision, rejects impossible calendar dates
 *      without JS rollover, and re-installs the codec across reconnect().
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from '#postgres';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';
import { testBackends } from './helpers/test-backends.ts';
import { persistencePostgresTemplate } from './helpers/persistence-postgres.ts';

const TIMEZONES = ['UTC', 'America/Los_Angeles', 'Asia/Tokyo'] as const;
const ROOT = join(import.meta.dir, '..');

function isoOf(value: unknown): string {
  return value instanceof Date ? value.toISOString() : new Date(String(value)).toISOString();
}

function runSubprocessProbe(tz: string, backend: 'pglite' | 'postgres', databaseUrl?: string): {
  hostTz: string;
  sessionTz: string;
  bareScalar: string;
  bareArray: string[];
  filteredCount: number;
  resolvedIso: string;
  beforeDate: string;
  afterDate: string;
  ontologyActions: string[];
  ontologyConflicts: number;
  asofBeforeFrom: string;
  asofBeforeTo: string;
  asofAfterFrom: string;
} {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-tz-sub-'));
  const script = `
    import { createEngine } from './src/core/engine-factory.ts';
    import { operationsByName } from './src/core/operations.ts';
    import { registerLocalWriter } from './src/core/persistence/identity.ts';
    import { disposePersistenceConsumer } from './src/core/persistence/service.ts';

    const backend = process.env.PROBE_BACKEND;
    const dbUrl = process.env.PROBE_DB_URL;

    const engine = await createEngine(backend === 'postgres' ? { engine: 'postgres', database_url: dbUrl, poolSize: 4 } : { engine: 'pglite' });
    if (backend === 'postgres') {
      await engine.connect({ engine: 'postgres', database_url: dbUrl, poolSize: 4 });
    } else {
      await engine.connect({});
      await engine.initSchema();
    }
    try {
      const [{ tz: sessionTz }] = await engine.executeRaw("SELECT current_setting('TimeZone') AS tz");
      const [{ ts: bareScalar }] = await engine.executeRaw("SELECT $1::timestamptz AS ts", ['2026-06-01']);
      const [{ ts: bareArray }] = await engine.executeRaw("SELECT $1::timestamptz[] AS ts", [['2026-06-01', '2026-06-01T10:00:00+09:00']]);

      const runTempFilter = async (exec) => {
        await exec('CREATE TEMP TABLE tz_probe_events (id int PRIMARY KEY, at timestamptz)');
        await exec('INSERT INTO tz_probe_events VALUES (1, $1), (2, $2), (3, $3)', [
          '2026-05-31T23:59:59Z',
          '2026-06-01',
          '2026-06-02',
        ]);
        return exec(
          'SELECT id FROM tz_probe_events WHERE at >= $1::timestamptz AND at < $2::timestamptz ORDER BY id',
          ['2026-06-01', '2026-06-02'],
        );
      };
      const filtered = backend === 'postgres'
        ? await engine.withReservedConnection((conn) => runTempFilter((s, p) => conn.executeRaw(s, p)))
        : await runTempFilter((s, p) => engine.executeRaw(s, p));

      // Ontology corroboration & supersession sequence
      const entitySlug = 'people/alice-example';
      await engine.putPage(entitySlug, { type: 'person', title: 'Alice Example', compiled_truth: 'Alice Example.' });
      for (const src of ['notes/a-example', 'notes/b-example', 'notes/c-example']) {
        await engine.putPage(src, { type: 'note', title: src, compiled_truth: src });
      }
      const m1 = await engine.mergeOntologyFact({
        entitySlug, dimension: 'employer', value: 'companies/acme-example', source: 'notes/a-example', validFrom: '2026-06-01',
      });
      const m2 = await engine.mergeOntologyFact({
        entitySlug, dimension: 'employer', value: 'companies/acme-example', source: 'notes/b-example', validFrom: '2026-06-01',
      });
      const m3 = await engine.mergeOntologyFact({
        entitySlug, dimension: 'employer', value: 'companies/widget-example', source: 'notes/c-example', validFrom: '2026-09-01',
      });
      const asofBefore = await engine.getOntology(entitySlug, { asof: '2026-08-31' });
      const asofAfter = await engine.getOntology(entitySlug, { asof: '2026-09-01' });
      const conflicts = await engine.findOntologyConflicts();

      // takes_add + takes_resolve through the operations layer (database_only unbound write)
      await engine.setConfig('persistence.unbound_write', 'database_only');
      await registerLocalWriter(engine, 'cli');
      const ctx = {
        engine,
        config: { engine: backend, database_path: '', database_url: dbUrl ?? '', sources: [] },
        remote: false,
        transport: 'cli',
        logger: { info() {}, warn() {}, error() {} },
      };
      const takeSlug = 'people/bob-example';
      await operationsByName['put_page']!.handler(
        ctx,
        { slug: takeSlug, content: ['---', 'type: person', 'title: Bob Example', '---', '', 'Bob Example.', ''].join(String.fromCharCode(10)) },
      );
      await operationsByName['takes_add']!.handler(
        ctx,
        { slug: takeSlug, claim: 'Widget launches Q3', kind: 'bet', holder: 'world', weight: 0.7 },
      );
      const beforeDate = new Date().toISOString().slice(0, 10);
      await operationsByName['takes_resolve']!.handler(
        ctx,
        { slug: takeSlug, row_num: 1, quality: 'correct' },
      );
      const afterDate = new Date().toISOString().slice(0, 10);
      const resolvedRows = await engine.executeRaw(
        'SELECT t.resolved_at FROM takes t JOIN pages p ON p.id = t.page_id WHERE p.slug = $1 AND t.row_num = 1',
        [takeSlug],
      );
      const toIso = (v) => (v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString());
      console.log('PROBE_RESULT:' + JSON.stringify({
        hostTz: process.env.TZ,
        sessionTz,
        bareScalar: toIso(bareScalar),
        bareArray: bareArray.map(toIso),
        filteredCount: filtered.length,
        resolvedIso: toIso(resolvedRows[0].resolved_at),
        beforeDate,
        afterDate,
        ontologyActions: [m1.action, m2.action, m3.action],
        ontologyConflicts: conflicts.length,
        asofBeforeFrom: toIso(asofBefore[0].valid_from),
        asofBeforeTo: toIso(asofBefore[0].valid_to),
        asofAfterFrom: toIso(asofAfter[0].valid_from),
      }));
    } finally {
      await disposePersistenceConsumer(engine);
      await engine.disconnect();
    }
  `;
  const env: Record<string, string> = {
    ...process.env as Record<string, string>,
    TZ: tz,
    GBRAIN_HOME: home,
    PROBE_BACKEND: backend,
  };
  if (databaseUrl) env.PROBE_DB_URL = databaseUrl;
  else delete env.PROBE_DB_URL;
  delete env.DATABASE_URL;
  delete env.GBRAIN_DATABASE_URL;
  delete env.GBRAIN_PGLITE_SNAPSHOT;

  let res: SpawnSyncReturns<string>;
  try {
    res = spawnSync(process.execPath, ['-e', script], {
      cwd: ROOT,
      env,
      encoding: 'utf8',
      timeout: 60_000,
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  if (res.status !== 0) {
    throw new Error(`subprocess probe (${backend}, TZ=${tz}) failed (exit ${res.status}):\nSTDOUT: ${res.stdout}\nSTDERR: ${res.stderr}`);
  }
  const line = String(res.stdout).split('\n').find((l) => l.startsWith('PROBE_RESULT:'));
  if (!line) throw new Error(`missing PROBE_RESULT in output:\n${res.stdout}\n${res.stderr}`);
  return JSON.parse(line.slice('PROBE_RESULT:'.length));
}

for (const kind of testBackends()) {
  describe(`timestamptz bare-date UTC binding parity (#12819, ${kind})`, () => {
    let pgTemplate: Awaited<ReturnType<typeof persistencePostgresTemplate>> | null = null;
    let matrixPglite: PGLiteEngine | null = null;

    beforeAll(async () => {
      if (kind === 'postgres') {
        assertSafeE2eDatabaseUrl(process.env.DATABASE_URL!);
        pgTemplate = await persistencePostgresTemplate(process.env.DATABASE_URL!, 4);
      } else {
        matrixPglite = new PGLiteEngine();
        await matrixPglite.connect({});
        await matrixPglite.initSchema();
      }
    }, 90_000);

    afterAll(async () => {
      await matrixPglite?.disconnect();
      await pgTemplate?.dispose();
    }, 60_000);

    test('scalar, array, unnamed + prepared statements, inserts, and date-range filters match across UTC, America/Los_Angeles, and Asia/Tokyo', async () => {
      let engine: BrainEngine;
      let close: (() => Promise<void>) | null = null;
      if (kind === 'postgres') {
        ({ engine, close } = await pgTemplate!.clone());
      } else {
        engine = matrixPglite!;
      }
      try {
        const runInPinnedConnection = async (fn: (exec: (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]>) => Promise<void>) => {
          if (kind === 'postgres') {
            await (engine as PostgresEngine).withReservedConnection(async (conn) => {
              await fn((sql, params) => conn.executeRaw(sql, params));
            });
          } else {
            await fn((sql, params) => engine.executeRaw(sql, params));
          }
        };

        await runInPinnedConnection(async (exec) => {
          await exec('CREATE TEMP TABLE tz_matrix_items (id int PRIMARY KEY, at timestamptz)');
          for (const tz of TIMEZONES) {
            await exec('SELECT set_config($1, $2, false)', ['TimeZone', tz]);

            // 1st call (unnamed on PGLite) and 2nd/3rd calls (named prepared statement cache)
            const s1 = await exec('SELECT $1::timestamptz AS ts', ['2026-06-01']);
            const s2 = await exec('SELECT $1::timestamptz AS ts', ['2026-06-01']);
            const s3 = await exec('SELECT $1::timestamptz AS ts', ['2026-12-17']);
            expect(isoOf(s1[0]!.ts)).toBe('2026-06-01T00:00:00.000Z');
            expect(isoOf(s2[0]!.ts)).toBe('2026-06-01T00:00:00.000Z');
            expect(isoOf(s3[0]!.ts)).toBe('2026-12-17T00:00:00.000Z');

            // Explicit offset & Date controls
            const off = await exec('SELECT $1::timestamptz AS ts', ['2026-06-01T10:00:00+09:00']);
            const dt = await exec('SELECT $1::timestamptz AS ts', [new Date('2026-06-01T00:00:00.000Z')]);
            expect(isoOf(off[0]!.ts)).toBe('2026-06-01T01:00:00.000Z');
            expect(isoOf(dt[0]!.ts)).toBe('2026-06-01T00:00:00.000Z');

            // timestamptz[] array binding on both unnamed and prepared calls
            const a1 = await exec('SELECT $1::timestamptz[] AS arr', [['2026-06-01', '2026-06-01T10:00:00+09:00']]);
            const a2 = await exec('SELECT $1::timestamptz[] AS arr', [['2026-06-01', '2026-06-01T10:00:00+09:00']]);
            expect((a1[0]!.arr as unknown[]).map(isoOf)).toEqual(['2026-06-01T00:00:00.000Z', '2026-06-01T01:00:00.000Z']);
            expect((a2[0]!.arr as unknown[]).map(isoOf)).toEqual(['2026-06-01T00:00:00.000Z', '2026-06-01T01:00:00.000Z']);

            // Table INSERT + date-range comparison round-trip
            await exec('DELETE FROM tz_matrix_items');
            await exec('INSERT INTO tz_matrix_items (id, at) VALUES (1, $1), (2, $2), (3, $3)', [
              '2026-05-31T23:59:59Z',
              '2026-06-01',
              '2026-06-02',
            ]);
            const eqRows = await exec('SELECT id, at FROM tz_matrix_items WHERE at = $1::timestamptz', ['2026-06-01']);
            expect(eqRows.length).toBe(1);
            expect(Number(eqRows[0]!.id)).toBe(2);
            expect(isoOf(eqRows[0]!.at)).toBe('2026-06-01T00:00:00.000Z');

            const rangeRows = await exec(
              'SELECT id FROM tz_matrix_items WHERE at >= $1::timestamptz AND at < $2::timestamptz ORDER BY id',
              ['2026-06-01', '2026-06-02'],
            );
            expect(rangeRows.map((r) => Number(r.id))).toEqual([2]);

            // DATE control remains untouched
            const d = await exec('SELECT $1::date::text AS d', ['2026-06-01']);
            expect(d[0]!.d).toBe('2026-06-01');
          }
        });
      } finally {
        if (close) await close();
      }
    }, 60_000);

    test('real host TZ subprocesses (UTC, America/Los_Angeles, Asia/Tokyo) agree on bare dates, ontology corroboration, and takes_resolve', async () => {
      const admin = kind === 'postgres' ? postgres(process.env.DATABASE_URL!, { max: 1, prepare: false }) : null;
      const closers: Array<() => Promise<void>> = [];
      try {
        const results = [];
        for (const tz of TIMEZONES) {
          let dbUrl: string | undefined;
          if (kind === 'postgres') {
            const cloned = await pgTemplate!.clone();
            closers.push(cloned.close);
            const [{ db: dbName }] = await cloned.engine.executeRaw<{ db: string }>('SELECT current_database() AS db');
            await cloned.engine.disconnect();
            await admin!.unsafe(`ALTER DATABASE ${dbName} SET timezone TO '${tz}'`);
            const url = new URL(process.env.DATABASE_URL!);
            url.pathname = `/${dbName}`;
            dbUrl = url.toString();
          }
          const res = runSubprocessProbe(tz, kind, dbUrl);
          results.push(res);

          expect(res.bareScalar).toBe('2026-06-01T00:00:00.000Z');
          expect(res.bareArray).toEqual(['2026-06-01T00:00:00.000Z', '2026-06-01T01:00:00.000Z']);
          expect(res.filteredCount).toBe(1);
          expect(res.ontologyActions).toEqual(['inserted', 'corroborated', 'superseded_prior']);
          expect(res.ontologyConflicts).toBe(0);
          expect(res.asofBeforeFrom).toBe('2026-06-01T00:00:00.000Z');
          expect(res.asofBeforeTo).toBe('2026-09-01T00:00:00.000Z');
          expect(res.asofAfterFrom).toBe('2026-09-01T00:00:00.000Z');
          expect([`${res.beforeDate}T00:00:00.000Z`, `${res.afterDate}T00:00:00.000Z`]).toContain(res.resolvedIso);
        }

        // Confirm the three subprocesses genuinely ran under three distinct PostgreSQL session timezones.
        expect(new Set(results.map((r) => r.sessionTz)).size).toBe(3);
        // Cross-timezone invariance check: all 3 timezones produced identical instants and outcomes.
        expect(new Set(results.map((r) => r.bareScalar)).size).toBe(1);
        expect(new Set(results.map((r) => r.asofBeforeFrom)).size).toBe(1);
        expect(new Set(results.map((r) => r.asofAfterFrom)).size).toBe(1);
      } finally {
        for (const closeClone of closers) await closeClone();
        if (admin) await admin.end();
      }
    }, 120_000);
  });
}

describe('PGLite timestamptz codec invariants (microseconds, invalid calendar dates, special literals, reconnect)', () => {
  let dir: string;
  let engine: PGLiteEngine;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), `gbrain-tz-reconnect-${randomUUID().slice(0, 8)}-`));
    engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite', database_path: join(dir, 'brain.pglite') });
  }, 60_000);

  afterAll(async () => {
    await engine?.disconnect();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  test('preserves microseconds, accepts special Postgres literals, rejects impossible dates without rollover, and survives reconnect()', async () => {
    {
      await engine.executeRaw('SELECT set_config($1, $2, false)', ['TimeZone', 'Asia/Tokyo']);

      // Microsecond precision preserved on explicit-offset ISO string
      const us = await engine.executeRaw<{ us: string }>(
        `SELECT to_char($1::timestamptz AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS us`,
        ['2026-06-01T12:34:56.123456Z'],
      );
      expect(us[0]!.us).toBe('2026-06-01T12:34:56.123456Z');

      // PostgreSQL special literals pass through unchanged
      const inf = await engine.executeRaw<{ lo: boolean; hi: boolean }>(
        'SELECT ($1::timestamptz < now()) AS lo, ($2::timestamptz > now()) AS hi',
        ['-infinity', 'infinity'],
      );
      expect(inf[0]).toEqual({ lo: true, hi: true });

      // Impossible calendar date is strictly rejected by Postgres (no JS Date rollover to March 2)
      await expect(engine.executeRaw('SELECT $1::timestamptz AS ts', ['2026-02-30'])).rejects.toThrow(/out of range|22008/i);

      // Reconnect re-installs the UTC bare-date timestamptz codec
      await engine.reconnect();
      await engine.executeRaw('SELECT set_config($1, $2, false)', ['TimeZone', 'America/Los_Angeles']);
      const afterReconnect = await engine.executeRaw<{ ts: Date }>('SELECT $1::timestamptz AS ts', ['2026-06-01']);
      expect(isoOf(afterReconnect[0]!.ts)).toBe('2026-06-01T00:00:00.000Z');
    }
  }, 60_000);
});
