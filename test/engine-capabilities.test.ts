/**
 * Engine capability set (docs/designs/RUST_ENGINE.md "Capability gating", plan PR 5).
 * PGLite and Postgres report everything they have today, so no existing caller
 * can be refused; an unlisted operation needs raw_sql.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  ENGINE_CAPABILITIES,
  REQUIRED_CAPABILITIES,
  capabilitiesForEngineKind,
  hasCapability,
  lacksRawSql,
  missingCapabilities,
  requiredCapabilities,
  type Capability,
} from '../src/core/engine-capabilities.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { PGlite } from '@electric-sql/pglite';
import { pgliteExecutor } from '../src/core/engine-sql/dialect-pglite.ts';
import { POSTGRES_CAPABILITIES } from '../src/core/engine-sql/dialect-postgres.ts';
import { requireLegacyPart5Sql } from '../src/core/legacy-part5-surface.ts';

const shared = ENGINE_CAPABILITIES.filter(c => c !== 'single_owner' && c !== 'postgres_admin');

describe('engine capabilities', () => {
  // Never connected: capabilities are known without opening a database.
  let pglite: PGLiteEngine;
  let postgres: PostgresEngine;
  beforeAll(() => {
    pglite = new PGLiteEngine();
    postgres = new PostgresEngine();
  });
  afterAll(async () => {
    await pglite.disconnect();
    await postgres.disconnect();
  });

  test('PGLite reports every shared capability, raw_sql and single_owner, and no Postgres administration', () => {
    const engine = pglite;
    for (const c of shared) expect(engine.capabilities.has(c)).toBe(true);
    expect(hasCapability(engine, 'raw_sql')).toBe(true);
    expect(hasCapability(engine, 'single_owner')).toBe(true);
    expect(hasCapability(engine, 'postgres_admin')).toBe(false);
    expect(engine.capabilities.size).toBe(shared.length + 1);
  });

  test('Postgres reports every shared capability, raw_sql and postgres_admin, and is not single-owner', () => {
    const engine = postgres;
    for (const c of shared) expect(engine.capabilities.has(c)).toBe(true);
    expect(hasCapability(engine, 'raw_sql')).toBe(true);
    expect(hasCapability(engine, 'postgres_admin')).toBe(true);
    expect(hasCapability(engine, 'single_owner')).toBe(false);
    expect(engine.capabilities.size).toBe(shared.length + 1);
  });

  test('bundled-pg reports every shared capability, raw_sql and postgres_admin, and is not single-owner', () => {
    const caps = capabilitiesForEngineKind('bundled-pg');
    for (const c of shared) expect(caps.has(c)).toBe(true);
    expect(caps.has('raw_sql')).toBe(true);
    expect(caps.has('postgres_admin')).toBe(true);
    expect(caps.has('single_owner')).toBe(false);
    expect(caps.size).toBe(shared.length + 1);
  });

  test('a transaction clone reports the same set as its engine', () => {
    const clone = Object.create(pglite) as PGLiteEngine;
    expect(clone.capabilities).toBe(pglite.capabilities);
  });

  test('each engine gets its own set: changing one never changes another', () => {
    const a = capabilitiesForEngineKind('pglite') as Set<Capability>;
    const b = capabilitiesForEngineKind('pglite');
    a.delete('pages');
    expect(b.has('pages')).toBe(true);
    expect(pglite.capabilities.has('pages')).toBe(true);
  });

  test('an unlisted operation, command, phase or handler needs raw_sql', () => {
    expect(requiredCapabilities('operation', 'put_page')).toEqual(['raw_sql']);
    expect(requiredCapabilities('command', 'doctor')).toEqual(['raw_sql']);
    expect(requiredCapabilities('phase', 'extract')).toEqual(['raw_sql']);
    expect(requiredCapabilities('handler', 'embed')).toEqual(['raw_sql']);
    // Object prototype names are not table rows.
    expect(requiredCapabilities('operation', 'toString')).toEqual(['raw_sql']);
  });

  test('every row in the table names known capabilities, and both SQL engines can run every name', () => {
    const known = new Set<string>(ENGINE_CAPABILITIES);
    const engines = [pglite, postgres];
    for (const [consumer, rows] of Object.entries(REQUIRED_CAPABILITIES)) {
      for (const [name, caps] of Object.entries(rows)) {
        for (const c of caps) expect(known.has(c)).toBe(true);
        for (const e of engines) {
          if (caps.includes('single_owner') || caps.includes('postgres_admin')) continue;
          expect(missingCapabilities(e, consumer as keyof typeof REQUIRED_CAPABILITIES, name)).toEqual([]);
        }
      }
    }
    for (const e of engines) expect(missingCapabilities(e, 'operation', 'put_page')).toEqual([]);
  });

  test('an engine without raw SQL is refused an unlisted operation, naming raw_sql', () => {
    const typedOnly = { capabilities: new Set<Capability>(['pages', 'chunks']) as ReadonlySet<Capability> };
    expect(missingCapabilities(typedOnly, 'operation', 'put_page')).toEqual(['raw_sql']);
  });

  test('lacksRawSql distinguishes engine sets from dialect flags and callable SQL proxy properties', () => {
    expect(lacksRawSql(pglite)).toBe(false);
    expect(lacksRawSql(postgres)).toBe(false);
    const typedOnly = { capabilities: new Set<Capability>(['pages']) };
    expect(lacksRawSql(typedOnly)).toBe(true);
    expect(() => requireLegacyPart5Sql(typedOnly, 'purgeSecretsForSlugs')).toThrow('raw_sql');
    expect(lacksRawSql({ capabilities: { has: (cap: Capability) => cap === 'pages' } })).toBe(true);
    expect(lacksRawSql({ capabilities: POSTGRES_CAPABILITIES })).toBe(false);
    expect(lacksRawSql({})).toBe(false);
    const callable = Object.assign(() => {}, { has: () => { throw new Error('not a capability set'); } });
    expect(lacksRawSql(new Proxy({}, { get: () => callable }))).toBe(false);
  });

  test('lacksRawSql permits guarded SQL on a real PGLite executor transaction', async () => {
    const db = new PGlite();
    try {
      await pgliteExecutor(db).transaction(async tx => {
        expect(tx.capabilities).toEqual({ maxBindParamsPerStatement: 30_000, transactionAdvisoryLocks: false, probesEmbeddingCast: false });
        expect(lacksRawSql(tx)).toBe(false);
        requireLegacyPart5Sql(tx, 'purgeSecretsForSlugs');
        expect(await tx.executeRaw('SELECT 1::int AS allowed')).toEqual([{ allowed: 1 }]);
      });
    } finally { await db.close(); }
  });
});
