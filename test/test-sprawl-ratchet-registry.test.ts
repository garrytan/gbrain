/**
 * Lightweight test-sprawl guardrail (GST-5529 Stage 1).
 *
 * Automatically selected by `scripts/ci-census-tests.sh` (matches `registry`)
 * so new sprawl fails in cheap-tier PR CI without touching `.github/` or
 * blocking legitimate behavioral, parity, security, or DB tests.
 *
 * Enforces three narrow, high-precision invariants:
 *   1. No two non-fixture test files under `test/` share identical normalized
 *      source (prevents copy-pasted duplicate test files).
 *   2. No new purely-static `test/migration-*.test.ts` or
 *      `test/migrations-*.test.ts` metadata-only stub files — add static
 *      migration metadata/DDL checks to
 *      `test/migrations-static-metadata-registry.test.ts` instead. Any file
 *      exercising a DB, CLI/subprocess, temp dir, ledger/plan/notice behavior,
 *      or replay harness is behavioral and allowed.
 *   3. Exact `expect(KNOBS_HASH_VERSION).toBe(...)` constant pins stay in
 *      their single canonical owner (`test/search-mode.test.ts`) instead of
 *      being copy-pasted across multiple suites.
 */

import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const TEST_DIR = import.meta.dir;
const REPO_ROOT = join(TEST_DIR, '..');

const STATIC_MIGRATION_OWNERS = new Set([
  'test/migrations-static-metadata-registry.test.ts',
  'test/migrations-golden.test.ts',
]);

const BEHAVIORAL_MIGRATION_SIGNAL =
  /PGLiteEngine|PGlite|setupDB|openDB|initSchema|createEngine|openEngine|forEachBackend|testBackends|DATABASE_URL|runMigrations|applyMigrations|createConnectorFixture|executeRaw|\.handler!\(|mkdtemp|spawnSync|execFileSync|execSync|Bun.spawn|runCli|makeDoctorHome|resetPgliteState|writeFileSync|isolatedPersistencePostgres|createSetupFixture|migrationLedger|readLedger|appendCompletedMigration|buildPlan|migrationNotice|runMigrateOnlyCore|withSharedEngine|replayMigration|verifyMigration|v0_11_0|v0_13_1|v0_14_0|v0_22_4|v0_31_0|v0_32_2|gbrainChildCommand|timeoutAdvice|buildTimeoutAdvice|formatTimeoutAdvice|rechunk/i;

function walkTestFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const rel = relative(REPO_ROOT, full).replaceAll('\\', '/');
    if (rel === 'test/fixtures' || rel.startsWith('test/fixtures/')) continue;
    const st = statSync(full);
    if (st.isDirectory()) walkTestFiles(full, out);
    else if (name.endsWith('.test.ts')) out.push(rel);
  }
  return out;
}

function normalizeCode(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isStaticOnlyMigrationStub(relPath: string, source: string): boolean {
  if (!/^test\/migrations?-[^/]+\.test\.ts$/.test(relPath)) return false;
  if (STATIC_MIGRATION_OWNERS.has(relPath)) return false;
  return !BEHAVIORAL_MIGRATION_SIGNAL.test(normalizeCode(source));
}

describe('test sprawl ratchet (GST-5529)', () => {
  const testFiles = walkTestFiles(TEST_DIR).sort();
  const sources = new Map<string, string>();
  for (const rel of testFiles) {
    sources.set(rel, readFileSync(join(REPO_ROOT, rel), 'utf8'));
  }

  test('no two test files under test/ have identical normalized source', () => {
    const byHash = new Map<string, string[]>();
    for (const [rel, src] of sources.entries()) {
      const norm = normalizeCode(src);
      if (norm.length < 40) continue;
      const hash = createHash('sha256').update(norm).digest('hex');
      const list = byHash.get(hash) ?? [];
      list.push(rel);
      byHash.set(hash, list);
    }
    const duplicates = [...byHash.values()].filter(files => files.length > 1);
    expect(duplicates).toEqual([]);
  });

  test('no standalone purely-static migration-*.test.ts / migrations-*.test.ts metadata stubs', () => {
    const stubs = testFiles.filter(rel => isStaticOnlyMigrationStub(rel, sources.get(rel)!));
    expect(
      stubs,
      'Fold purely static migration metadata/DDL checks into test/migrations-static-metadata-registry.test.ts',
    ).toEqual([]);
  });

  test('KNOBS_HASH_VERSION exact-value pins live only in test/search-mode.test.ts', () => {
    const offenders: string[] = [];
    for (const [rel, src] of sources.entries()) {
      if (rel === 'test/search-mode.test.ts' || rel === 'test/test-sprawl-ratchet-registry.test.ts') continue;
      if (/expect\(\s*KNOBS_HASH_VERSION\s*\)\.toBe\(/.test(normalizeCode(src))) {
        offenders.push(rel);
      }
    }
    expect(
      offenders,
      'Pin KNOBS_HASH_VERSION === N only in test/search-mode.test.ts so bumps do not churn multiple files',
    ).toEqual([]);
  });

  test('static-migration classifier rejects a synthetic static stub and allows behavioral tests', () => {
    const syntheticStub = `
      import { describe, expect, test } from 'bun:test';
      import { MIGRATIONS } from '../src/core/migrate.ts';
      test('v999 registered', () => {
        expect(MIGRATIONS.find(m => m.version === 999)).toBeDefined();
      });
    `;
    const behavioral = `
      import { test, expect } from 'bun:test';
      import { runMigrations } from '../src/core/migrate.ts';
      test('upgrades table', async () => {
        const res = await runMigrations(engine);
        expect(res.applied).toBeGreaterThanOrEqual(0);
      });
    `;
    expect(isStaticOnlyMigrationStub('test/migration-v999-static.test.ts', syntheticStub)).toBe(true);
    expect(isStaticOnlyMigrationStub('test/migrations-v999-static.test.ts', syntheticStub)).toBe(true);
    expect(isStaticOnlyMigrationStub('test/migrations-v999-behavioral.test.ts', behavioral)).toBe(false);
    expect(isStaticOnlyMigrationStub('test/migrations-static-metadata-registry.test.ts', syntheticStub)).toBe(false);
    expect(isStaticOnlyMigrationStub('test/e2e/migration-v999.test.ts', syntheticStub)).toBe(false);

    const commentedStub = `
      // Full e2e covered by runMigrations and setupDB elsewhere
      import { test, expect } from 'bun:test';
      import { MIGRATIONS } from '../src/core/migrate.ts';
      test('v999', () => { expect(MIGRATIONS.find(m => m.version === 999)).toBeDefined(); });
    `;
    expect(isStaticOnlyMigrationStub('test/migrations-v999-commented.test.ts', commentedStub)).toBe(true);
  });
});
