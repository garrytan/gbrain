import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const REPO = resolve(import.meta.dir, '..', '..');
const BUILD_SCRIPT = resolve(REPO, 'scripts/build-pglite-fresh-schema.ts');
const CHECK_SCRIPT = resolve(REPO, 'scripts/check-pglite-fresh-schema.sh');

describe('fresh PGLite schema snapshot scripts', () => {
  test('scripts/build-pglite-fresh-schema.ts rejects invalid CLI arguments', () => {
    const res = spawnSync(process.execPath, [BUILD_SCRIPT, '--invalid-flag'], {
      cwd: REPO,
      encoding: 'utf8',
    });
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('Usage: build-pglite-fresh-schema.ts [--out path]');
  });

  test('scripts/release-restamp.ts wires fresh PGLite schema rebuild and check into migrations:renumber', async () => {
    const { DEFAULT_STEPS, DEFAULT_CHECKS, RENUMBER_CHECKS } = await import('../../scripts/release-restamp.ts');
    const registryIdx = DEFAULT_STEPS.findIndex((s) => s.argv.includes('scripts/build-schema-migrations.ts'));
    const snapshotIdx = DEFAULT_STEPS.findIndex((s) => s.argv.includes('build:pglite-fresh-schema'));
    expect(registryIdx).toBeGreaterThanOrEqual(0);
    expect(snapshotIdx).toBeGreaterThan(registryIdx);
    expect(DEFAULT_STEPS[snapshotIdx]!.migrationsOnly).toBe(true);
    expect(DEFAULT_CHECKS.some((c) => c.argv.includes('scripts/check-pglite-fresh-schema.sh'))).toBe(true);
    expect(RENUMBER_CHECKS.some((c) => c.argv.includes('scripts/check-pglite-fresh-schema.sh'))).toBe(true);
  });

  test('scripts/check-pglite-fresh-schema.sh confirms the committed snapshot matches cold replay', () => {
    const res = spawnSync('bash', [CHECK_SCRIPT], {
      cwd: REPO,
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('fresh PGLite schema matches cold replay');
  }, 60_000);
});
