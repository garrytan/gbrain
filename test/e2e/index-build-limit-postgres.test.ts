/**
 * An online index build outlasts the connection pool's statement limit. On a very large brain v364's build of
 * idx_content_chunks_claim_key ran into it on every attempt, and `--statement-timeout` never reached it.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { connect as connectTcp, createServer, type AddressInfo } from 'node:net';
import postgres from '#postgres';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { runMigrations } from '../../src/core/migrate.ts';
import { readMigrationTimeout } from '../../src/core/migration-timeout.ts';
import { migrationTimeoutAdvice } from '../../src/core/migration-timeout-advice.ts';
import { buildIndexOnline } from '../../src/core/schema-migrations/helpers.ts';
import { WITHDRAWAL_DISCOVERY_INDEXES } from '../../src/core/facts/withdrawal-schema.ts';
import { requirePostgresTestDatabase } from '../helpers/test-backends.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { withEnv } from '../helpers/with-env.ts';

const LIMIT_MS = 2000;
const CLAIM_KEY = WITHDRAWAL_DISCOVERY_INDEXES.find(index => index.name === 'idx_content_chunks_claim_key')!;
const SLOW = { name: 'slow_built_idx', table: 'slow_built', sql: 'CREATE INDEX IF NOT EXISTS slow_built_idx ON slow_built (slow_key(id))' };

let brain: Awaited<ReturnType<typeof isolatedPersistencePostgres>>;
let admin: ReturnType<typeof postgres>;

beforeAll(async () => {
  brain = await isolatedPersistencePostgres(requirePostgresTestDatabase());
  admin = postgres(brain.databaseUrl, { max: 2, prepare: false });
  await admin.unsafe(`CREATE FUNCTION slow_key(id int) RETURNS int LANGUAGE plpgsql IMMUTABLE AS 'BEGIN PERFORM pg_sleep(0.3); RETURN id; END'`);
  await admin.unsafe('CREATE TABLE slow_built AS SELECT g AS id FROM generate_series(1, 10) g');
}, 120_000);
afterAll(async () => { await admin?.end(); await brain?.close(); });

/** An engine whose pool ends a statement after LIMIT_MS. `transactionPooler`: the URL says so. `direct`: the direct address, if any. */
async function limited<T>(run: (engine: PostgresEngine) => Promise<T>, opts: { transactionPooler?: boolean; direct?: string; at?: string } = {}): Promise<T> {
  const url = new URL(opts.at ?? brain.databaseUrl);
  if (opts.transactionPooler) url.searchParams.set('prepare', 'false');
  return withEnv({ GBRAIN_STATEMENT_TIMEOUT: String(LIMIT_MS), GBRAIN_PREPARE: undefined, GBRAIN_DIRECT_DATABASE_URL: opts.direct }, async () => {
    const engine = new PostgresEngine();
    try {
      await engine.connect({ database_url: url.toString(), poolSize: 2 });
      return await run(engine);
    } finally { await engine.disconnect(); }
  });
}

/** The database behind a pooler that drops `statement_timeout` from the startup packet, so its own limit of LIMIT_MS applies. */
async function droppingStartupLimit<T>(run: (address: string) => Promise<T>): Promise<T> {
  const real = new URL(brain.databaseUrl);
  const name = real.pathname.slice(1);
  const server = createServer(client => {
    const upstream = connectTcp(Number(real.port || 5432), real.hostname);
    client.on('error', () => upstream.destroy()); upstream.on('error', () => client.destroy());
    client.on('close', () => upstream.destroy()); upstream.on('close', () => client.destroy());
    client.once('data', (first: Buffer) => {
      const kept: string[] = [];
      const pairs = first.subarray(8, first.readInt32BE(0)).toString().split('\0');
      for (let i = 0; pairs[i]; i += 2) if (pairs[i] !== 'statement_timeout') kept.push(pairs[i]!, pairs[i + 1]!);
      const body = Buffer.from(kept.join('\0') + '\0\0');
      const head = Buffer.alloc(8); head.writeInt32BE(body.length + 8, 0); first.copy(head, 4, 4, 8);
      upstream.write(Buffer.concat([head, body, first.subarray(first.readInt32BE(0))]));
      client.pipe(upstream); upstream.pipe(client);
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  await admin.unsafe(`ALTER DATABASE ${name} SET statement_timeout = ${LIMIT_MS}`);
  const address = new URL(brain.databaseUrl);
  address.hostname = '127.0.0.1'; address.port = String((server.address() as AddressInfo).port);
  try { return await run(address.toString()); } finally {
    await admin.unsafe(`ALTER DATABASE ${name} RESET statement_timeout`);
    server.close();
  }
}

const valid = async (name: string) => (await admin.unsafe('SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = to_regclass($1)', [name]))[0]?.valid ?? null;

/** Takes v364's chunk index away and holds a transaction the build must wait for. */
async function beforeV364(): Promise<{ letGo: () => Promise<void> }> {
  await admin.unsafe(`DROP INDEX IF EXISTS ${CLAIM_KEY.name}`);
  await admin.unsafe("UPDATE config SET value = '363' WHERE key = 'version'");
  const holder = await admin.reserve();
  await holder.unsafe('BEGIN');
  await holder.unsafe('LOCK TABLE content_chunks IN ROW EXCLUSIVE MODE');
  return { letGo: async () => { await holder.unsafe('COMMIT'); holder.release(); } };
}

test('a build that takes longer than the pool allows finishes', async () => {
  await limited(async engine => {
    await expect(engine.executeRaw('SELECT pg_sleep(4)')).rejects.toThrow(/statement timeout/);
    expect(await buildIndexOnline(engine, 0, SLOW)).toBe('created');
  });
  expect(await valid(SLOW.name)).toBe(true);
}, 60_000);

test('v364 waits past the limit for an open transaction and then finishes', async () => {
  const holder = await beforeV364();
  await limited(async engine => {
    const run = runMigrations(engine);
    void run.catch(() => {});
    let settled = false;
    void run.then(() => { settled = true; }, () => { settled = true; });
    const waited = async () => (await admin.unsafe(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND state = 'active'
      AND query LIKE 'CREATE INDEX CONCURRENTLY%${CLAIM_KEY.name}%' AND clock_timestamp() - query_start > interval '${LIMIT_MS * 1.5} ms'`)).length > 0;
    while (!settled && !await waited()) await Bun.sleep(50);
    expect(settled).toBe(false);
    await holder.letGo();
    await run;
  });
  expect(await valid(CLAIM_KEY.name)).toBe(true);
  expect(await brain.engine.getConfig('version')).not.toBe('363');
}, 60_000);

test('the build has no limit on the direct route either, and other reserved work keeps its own', async () => {
  await limited(async engine => {
    const limit = (opts: { selfContained: true; indexBuild?: true }) => engine.withReservedConnection(async conn => (await conn.executeRaw<{ statement_timeout: string }>('SHOW statement_timeout'))[0]!.statement_timeout, opts);
    expect(await limit({ selfContained: true, indexBuild: true })).toBe('0');
    expect(await limit({ selfContained: true })).toBe('30min');
  }, { direct: brain.databaseUrl });
}, 60_000);

test('a direct address whose pooler drops the startup limit still builds without one, after an INVALID leftover', async () => {
  await droppingStartupLimit(address => limited(async engine => {
    const direct = await engine.connectionManager!.ddl();
    await expect(Promise.resolve(direct.unsafe('SELECT pg_sleep(4)'))).rejects.toThrow(/statement timeout/);
    await admin.unsafe(`DROP INDEX IF EXISTS ${SLOW.name}`);
    await admin.unsafe(SLOW.sql);
    await admin.unsafe(`UPDATE pg_index SET indisvalid = false WHERE indexrelid = '${SLOW.name}'::regclass`);
    expect(await buildIndexOnline(engine, 0, SLOW)).toBe('rebuilt');
  }, { transactionPooler: true, direct: address }));
  expect(await valid(SLOW.name)).toBe(true);
}, 60_000);

test('an unknown pooler gets no session SET: the build keeps the database limit and says what helps', async () => {
  await admin.unsafe(`DROP INDEX IF EXISTS ${SLOW.name}`);
  await droppingStartupLimit(address => limited(async engine => {
    await expect(buildIndexOnline(engine, 0, SLOW)).rejects.toThrow(/Set GBRAIN_DIRECT_DATABASE_URL/);
    expect(await engine.withReservedConnection(async conn => (await conn.executeRaw<{ statement_timeout: string }>('SHOW statement_timeout'))[0]!.statement_timeout, { selfContained: true, indexBuild: true })).toBe('2s');
  }, { at: address }));
}, 60_000);

test('with only a transaction-mode pooler the build stops at its limit, and the advice names a direct connection', async () => {
  const holder = await beforeV364();
  try {
    await limited(async engine => {
      await expect(runMigrations(engine)).rejects.toThrow(/--statement-timeout does not change that limit\. Set GBRAIN_DIRECT_DATABASE_URL/);
    }, { transactionPooler: true });
    const record = (await readMigrationTimeout(brain.engine, 363))!;
    expect(record).toMatchObject({ version: 364, index: CLAIM_KEY.name });
    const { message, fix } = migrationTimeoutAdvice(record, { argv: ['gbrain', 'doctor'] });
    expect(message).toContain('GBRAIN_DIRECT_DATABASE_URL');
    expect(fix.argv).toEqual(['gbrain', 'apply-migrations', '--yes']);
  } finally { await holder.letGo(); }
  await limited(engine => runMigrations(engine));
  expect(await valid(CLAIM_KEY.name)).toBe(true);
  expect(await readMigrationTimeout(brain.engine, 363)).toBeNull();
}, 60_000);
