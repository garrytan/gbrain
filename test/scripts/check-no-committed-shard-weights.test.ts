import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { findCommittedShardWeights } from '../../scripts/check-no-committed-shard-weights.ts';

const REPO = join(import.meta.dir, '..', '..');
const SCRIPT = join(REPO, 'scripts', 'check-no-committed-shard-weights.ts');

describe('check-no-committed-shard-weights', () => {
  test('passes on the real repository (no committed weight JSON under scripts/)', () => {
    expect(existsSync(join(REPO, 'scripts/check-weight-coverage.ts'))).toBe(false);
    expect(findCommittedShardWeights(REPO)).toEqual([]);
    const r = spawnSync(process.execPath, [SCRIPT], { cwd: REPO, encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('ok: no committed shard-weight JSON files under scripts/');
  });

  test.each([
    'scripts/test-weights.json',
    'scripts/test-weights.metadata.json',
    'scripts/test-weights.history.json',
    'scripts/serial-weights.json',
    'scripts/serial-weights.metadata.json',
    'scripts/serial-weights.history.json',
    'scripts/e2e-weights.json',
    'scripts/e2e-weights.metadata.json',
    'scripts/e2e-weights.history.json',
    'scripts/postgres-arm-weights.json',
    'scripts/postgres-arm-weights.history.json',
    'scripts/postgres-arm-weights-postgres-only.json',
    'scripts/stress/iteration-weights.json',
    'scripts/stress/iteration-weights.history.json',
    'scripts/ubicloud/weights.json',
  ])('flags committed %s', (relPath) => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-no-weights-'));
    try {
      const full = join(dir, relPath);
      mkdirSync(join(full, '..'), { recursive: true });
      writeFileSync(full, '{"test/a.test.ts": 100}\n');
      expect(findCommittedShardWeights(dir)).toEqual([relPath]);
      const r = spawnSync(process.execPath, [SCRIPT], {
        cwd: REPO,
        encoding: 'utf8',
        env: { ...process.env, GBRAIN_GUARD_ROOT: dir },
      });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(relPath);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('ignores unrelated JSON files under scripts/ and weights stored under .context/', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-no-weights-ok-'));
    try {
      mkdirSync(join(dir, 'scripts'), { recursive: true });
      mkdirSync(join(dir, '.context', 'shard-weights'), { recursive: true });
      writeFileSync(join(dir, 'scripts', 'ci-cost-baseline.json'), '{"ok": true}\n');
      writeFileSync(join(dir, '.context', 'shard-weights', 'test-weights.json'), '{"test/a.test.ts": 100}\n');
      symlinkSync('/nonexistent/target', join(dir, 'scripts', 'broken-link.json'));
      expect(findCommittedShardWeights(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
