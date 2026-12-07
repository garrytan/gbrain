import { expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { evaluatorSource, verifyEvaluatorSource } from '../../scripts/lib/evaluator-source.ts';
test('evaluator provenance binds HEAD and evaluator bytes before and after measurement', () => {
  const dir = mkdtempSync(join(tmpdir(), 'evaluator-source-'));
  try {
    execFileSync('git', ['init', '-q', dir]);
    mkdirSync(join(dir, 'eval/runner'), { recursive: true });
    for (const name of ['metrics.ts', 'longmemeval-cache.ts']) writeFileSync(join(dir, 'eval/runner', name), 'export const x = 1;\n');
    execFileSync('git', ['-C', dir, 'add', '.']);
    execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'seed']);
    const before = evaluatorSource(dir);
    expect(before.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(before.content_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(() => verifyEvaluatorSource(dir, before)).not.toThrow();
    writeFileSync(join(dir, 'eval/runner/metrics.ts'), 'export const x = 2;\n');
    expect(() => verifyEvaluatorSource(dir, before)).toThrow('changed');
    expect(() => evaluatorSource(dir)).toThrow('dirty');
    execFileSync('git', ['-C', dir, 'add', '.']);
    execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'changed']);
    expect(() => verifyEvaluatorSource(dir, before)).toThrow('changed');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
