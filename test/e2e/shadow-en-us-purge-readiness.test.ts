/** A default en-US primary must remain eligible for swap after an ASCII purge, without changing locale. */
import postgres from '#postgres';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { loadRustAddon } from '../../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../../src/core/rust-engine/addon-target.ts';
import { openRustStore } from '../../src/core/rust-engine/store.ts';
import { FACT_FINGERPRINT_FUNCTION_STATEMENTS } from '../../src/core/facts/withdrawal-schema.ts';
import { probeOnPrimary, probeRecord, PROBE_CORPUS } from '../../src/shadow/fingerprints.ts';
import { probeSeedFingerprintContext } from '../../src/shadow/seed-fingerprint-context.ts';

const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && (process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1' || process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1')) {
  throw new Error(`Rust addon required but ${BUILT} does not exist; run bun run rust:build`);
}
const databaseUrl = process.env.DATABASE_URL;
let primaryUrl: string;
let admin: ReturnType<typeof postgres> | undefined;
let database: string | undefined;
beforeAll(async () => {
  if (!databaseUrl || !HAVE_ADDON) return;
  assertSafeE2eDatabaseUrl(databaseUrl);
  admin = postgres(databaseUrl, { max: 1, prepare: false });
  database = `gbrain_test_enus_${randomUUID().replace(/-/g, '')}`;
  await admin.unsafe(`CREATE DATABASE ${database} TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'en_US.utf8' LC_CTYPE 'en_US.utf8'`);
  const url = new URL(databaseUrl);
  url.pathname = `/${database}`;
  primaryUrl = url.toString();
}, 60_000);
afterAll(async () => {
  try {
    if (database) await admin?.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
  } finally { await admin?.end(); }
}, 60_000);
test.skipIf(!databaseUrl || !HAVE_ADDON)('ordinary en-US with one ASCII purge tombstone passes swap fingerprint readiness', async () => {
  const sql = postgres(primaryUrl, { max: 1, prepare: false });
  try {
    await sql.unsafe('BEGIN');
    for (const statement of FACT_FINGERPRINT_FUNCTION_STATEMENTS) await sql.unsafe(statement);
    await sql.unsafe('CREATE TEMP TABLE facts (fact text); CREATE TEMP TABLE fact_purges (fact_hash text)');
    await sql.unsafe("INSERT INTO facts VALUES ('Plain ASCII claim')");
    const query = (q: string, p: unknown[] = []) => sql.unsafe(q, p as never) as never;
    const context = await probeSeedFingerprintContext(query, { table: true });
    expect(context).toBe('en-us-v1');
    await sql.unsafe("INSERT INTO fact_purges VALUES (gbrain_fact_fingerprint('Plain ASCII purged claim'))");
    const { sql: pairs, ...meta } = await probeOnPrimary({ executeRaw: query } as never);
    const rust = await storeFingerprints();
    const result = probeRecord(pairs, rust, meta, new Date());
    expect(result.mismatches).toBe(0);
    expect(result.facts_with_differing_code_points).toBe(0);
    expect(result.state).toBe('pass');
    const injected = rust.map((row, i) => i === 0 ? { ...row, fingerprint: '0'.repeat(64) } : row);
    expect(() => expect(probeRecord(pairs, injected, meta, new Date()).mismatches).toBe(0)).toThrow();
    expect(probeRecord(pairs, injected, meta, new Date()).state).toBe('fail');
  } finally {
    await sql.unsafe('ROLLBACK').catch(() => undefined);
    await sql.end();
  }
});

async function storeFingerprints() {
  const dir = await mkdtemp('/var/tmp/gbrain-enus-probe-');
  const addonPath = BUILT;
  let store: Awaited<ReturnType<typeof openRustStore>> | undefined;
  try {
    const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: addonPath } });
    store = await openRustStore(addon, dir);
    await store.configureSeedFingerprintContext('en-us-probe', 'en-us-v1');
    return await store.factFingerprints([...PROBE_CORPUS]);
  } finally {
    await store?.close();
    await rm(dir, { recursive: true, force: true });
  }
}


test.skipIf(!databaseUrl || !HAVE_ADDON)('en-US rejects a vertical-tab SQL fingerprint defect outside the old short corpus', async () => {
  const sql = postgres(primaryUrl, { max: 1, prepare: false });
  try {
    await sql.unsafe('BEGIN');
    for (const statement of FACT_FINGERPRINT_FUNCTION_STATEMENTS) await sql.unsafe(statement);
    await sql.unsafe('CREATE TEMP TABLE facts (fact text); CREATE TEMP TABLE fact_purges (fact_hash text)');
    const query = (q: string, p: unknown[] = []) => sql.unsafe(q, p as never) as never;
    const rust = await storeFingerprints();
    // Change only SQL hashing, not lower() or whitespace classification.
    await sql.unsafe(`CREATE OR REPLACE FUNCTION gbrain_fact_fingerprint(claim TEXT) RETURNS TEXT
      LANGUAGE SQL IMMUTABLE AS $$ SELECT CASE WHEN position(chr(11) in claim) > 0
      THEN repeat('0', 64) ELSE pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(gbrain_fact_normalize(claim), 'UTF8')), 'hex') END $$`);
    const { sql: pairs, ...meta } = await probeOnPrimary({ executeRaw: query } as never);
    const result = probeRecord(pairs, rust, meta, new Date());
    expect(result.differing_code_points_total).toBe(0);
    expect(result.mismatches).toBeGreaterThan(0);
    expect(result.state).toBe('fail');
  } finally {
    await sql.unsafe('ROLLBACK').catch(() => undefined);
    await sql.end();
  }
});
