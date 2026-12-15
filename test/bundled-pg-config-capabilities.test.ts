import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadConfig, toEngineConfig, type GBrainConfig } from '../src/core/config.ts';
import { constructEngine } from '../src/core/engine-construct.ts';
import type { EngineConfig } from '../src/core/types.ts';
import {
  ENGINE_CAPABILITIES,
  capabilitiesForEngineKind,
  hasCapability,
  type Capability,
} from '../src/core/engine-capabilities.ts';
import { isSqlEngineKind, sqlDialectKind, sqlEngineKind } from '../src/core/sql-engine-kind.ts';
import { isRemotePostgresConfig } from '../src/core/context/resolve-ipc.ts';
import { stageBatchBytes } from '../src/core/page-body/limits.ts';
import { brainIdentity } from '../src/shadow/state.ts';
import { withEnv } from './helpers/with-env.ts';

function withTempHome(configObj: Record<string, unknown>, fn: (home: string) => void): void {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-bundled-pg-cfg-'));
  try {
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify(configObj), 'utf8');
    fn(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

describe('opt-in bundled-pg config & capability types', () => {
  test('bundled-pg reports Postgres capabilities (postgres_admin, no single_owner) and returns a fresh set per call', () => {
    const shared = ENGINE_CAPABILITIES.filter(c => c !== 'single_owner' && c !== 'postgres_admin');
    const bundled = capabilitiesForEngineKind('bundled-pg');
    const postgres = capabilitiesForEngineKind('postgres');

    for (const cap of shared) expect(bundled.has(cap)).toBe(true);
    expect(hasCapability({ capabilities: bundled }, 'raw_sql')).toBe(true);
    expect(hasCapability({ capabilities: bundled }, 'postgres_admin')).toBe(true);
    expect(hasCapability({ capabilities: bundled }, 'single_owner')).toBe(false);
    expect([...bundled].sort()).toEqual([...postgres].sort());

    (bundled as Set<Capability>).delete('pages');
    expect(capabilitiesForEngineKind('bundled-pg').has('pages')).toBe(true);
  });

  test('SQL engine kind guards recognize bundled-pg and map its SQL dialect to postgres', () => {
    expect(isSqlEngineKind('bundled-pg')).toBe(true);
    expect(isSqlEngineKind('pglite')).toBe(true);
    expect(isSqlEngineKind('postgres')).toBe(true);
    expect(isSqlEngineKind('rust')).toBe(false);

    expect(sqlEngineKind('bundled-pg', 'test')).toBe('bundled-pg');
    expect(sqlDialectKind('bundled-pg')).toBe('postgres');
    expect(sqlDialectKind('postgres')).toBe('postgres');
    expect(sqlDialectKind('pglite')).toBe('pglite');
    expect(() => sqlEngineKind('rust', 'test')).toThrow('raw_sql');
  });

  test('default engine inference in loadConfig is unchanged (database_path -> pglite, empty -> postgres, env URL -> postgres)', () => {
    withTempHome({ database_path: '/tmp/local-brain/brain.pglite' }, (home) => {
      withEnv({ GBRAIN_HOME: home, GBRAIN_DATABASE_URL: undefined, DATABASE_URL: undefined }, () => {
        const cfg = loadConfig();
        expect(cfg?.engine).toBe('pglite');
        expect(cfg?.database_path).toBe('/tmp/local-brain/brain.pglite');
      });
    });

    withTempHome({ embedding_disabled: true }, (home) => {
      withEnv({ GBRAIN_HOME: home, GBRAIN_DATABASE_URL: undefined, DATABASE_URL: undefined }, () => {
        const cfg = loadConfig();
        expect(cfg?.engine).toBe('postgres');
      });
    });

    withTempHome({ engine: 'pglite', database_path: '/tmp/local-brain/brain.pglite' }, (home) => {
      withEnv({ GBRAIN_HOME: home, GBRAIN_DATABASE_URL: 'postgres://localhost:5432/gbrain', DATABASE_URL: undefined }, () => {
        const cfg = loadConfig();
        expect(cfg?.engine).toBe('postgres');
        expect(cfg?.database_url).toBe('postgres://localhost:5432/gbrain');
        expect(cfg?.database_path).toBeUndefined();
      });
    });
  });

  test('explicit opt-in engine: bundled-pg and optional bundled_pg.memory_profile survive loadConfig and toEngineConfig', () => {
    withTempHome({
      engine: 'bundled-pg',
      database_path: '/tmp/local-brain/pgdata',
      bundled_pg: { memory_profile: 'medium' },
    }, (home) => {
      withEnv({ GBRAIN_HOME: home, GBRAIN_DATABASE_URL: undefined, DATABASE_URL: undefined }, () => {
        const cfg = loadConfig();
        expect(cfg?.engine).toBe('bundled-pg');
        expect(cfg?.database_path).toBe('/tmp/local-brain/pgdata');
        expect(cfg?.bundled_pg).toEqual({ memory_profile: 'medium' });

        const ec: EngineConfig = toEngineConfig(cfg!);
        expect(ec.engine).toBe('bundled-pg');
        expect(ec.database_path).toBe('/tmp/local-brain/pgdata');
        expect(ec.bundled_pg).toEqual({ memory_profile: 'medium' });
      });

      // Explicit env DATABASE_URL still wins over file-backed bundled-pg, just like pglite.
      withEnv({ GBRAIN_HOME: home, GBRAIN_DATABASE_URL: 'postgres://localhost:5432/override', DATABASE_URL: undefined }, () => {
        const cfg = loadConfig();
        expect(cfg?.engine).toBe('postgres');
        expect(cfg?.database_url).toBe('postgres://localhost:5432/override');
        expect(cfg?.database_path).toBeUndefined();
      });
    });

    // Existing configs without bundled_pg keep the exact same toEngineConfig key shape.
    const plain: GBrainConfig = { engine: 'pglite', database_path: '/tmp/a/brain.pglite' };
    const plainEc = toEngineConfig(plain);
    expect('bundled_pg' in plainEc).toBe(false);
  });

  test('downstream engine switches handle bundled-pg as local Postgres', () => {
    expect(isRemotePostgresConfig({ engine: 'bundled-pg', database_url: 'postgres://db.example.com:5432/gbrain' })).toBe(false);
    expect(stageBatchBytes('bundled-pg')).toBe(4 * 1024 ** 2);
    expect(brainIdentity({ engine: 'bundled-pg', database_path: '/tmp/example/pgdata' })).toEqual({
      engine: 'bundled-pg',
      identity: `bundled-pg:${resolve('/tmp/example/pgdata')}`,
    });
    expect(brainIdentity({ engine: 'bundled-pg' })).toBeNull();
  });

  test('constructEngine fails closed for bundled-pg until its runtime ships', async () => {
    await expect(constructEngine({ engine: 'bundled-pg' })).rejects.toThrow('not available in this build yet');
  });
});
