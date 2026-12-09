/** Durable current-source checks for the finite Part 7 recall guard repairs. */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';

const REPO = resolve(import.meta.dir, '..');
const GUARD = join(REPO, 'scripts/check-engine-sql-dynamic.ts');

function currentDiagnostics(...files: string[]): string[] {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-part7-recall-current-'));
  try {
    cpSync(join(REPO, 'scripts'), join(root, 'scripts'), { recursive: true });
    const sqlDir = join(root, 'src/core/engine-sql');
    mkdirSync(sqlDir, { recursive: true });
    for (const file of files) cpSync(join(REPO, file), join(sqlDir, basename(file)));
    try {
      execFileSync('bun', [GUARD], { cwd: REPO, encoding: 'utf8', env: { ...process.env, GBRAIN_GUARD_ROOT: root } });
      return [];
    } catch (error) {
      return String((error as { stderr?: string }).stderr ?? '').split('\n').filter(line => line.startsWith('FAIL: '));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('Part 7 recall current guard', () => {
  test('cut 1 leaves only the held member admission expression in facts-recall', () => {
    expect(currentDiagnostics('src/core/engine-sql/facts-recall.ts')).toEqual([
      expect.stringContaining("trustedSql(memberFactAdmitSql('facts'))"),
    ]);
  });

  test('cut 2 leaves only the two held expressions across the ended seam', () => {
    expect(currentDiagnostics('src/core/engine-sql/facts-recall.ts', 'src/core/engine-sql/facts-trust.ts')).toEqual([
      expect.stringContaining("trustedSql(memberFactAdmitSql('facts'))"),
      expect.stringContaining('trustedSql(withoutCallerAccess'),
    ]);
  });
});
