import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
export const EVALUATOR_FILES = ['eval/runner/metrics.ts', 'eval/runner/longmemeval-cache.ts'] as const;
export interface EvaluatorSource { commit: string; content_sha256: string }
/** Capture a clean source identity before module loading. */
export function evaluatorSource(dir: string): EvaluatorSource {
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', timeout: 10000 }).trim();
  const commit = git('rev-parse', '--verify', 'HEAD');
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('Cannot identify evaluator commit');
  const hash = createHash('sha256');
  for (const path of EVALUATOR_FILES) {
    const bytes = readFileSync(join(dir, path));
    const recorded = execFileSync('git', ['-C', dir, 'show', `${commit}:${path}`], { timeout: 10000 });
    if (!bytes.equals(recorded)) throw new Error(`dirty evaluator source: ${path}`);
    hash.update(path).update('\0').update(String(bytes.length)).update('\0').update(bytes);
  }
  return { commit, content_sha256: hash.digest('hex') };
}
export function verifyEvaluatorSource(dir: string, before: EvaluatorSource): void {
  let after: EvaluatorSource;
  try { after = evaluatorSource(dir); } catch { throw new Error('Evaluator source changed during measurement'); }
  if (before.commit !== after.commit || before.content_sha256 !== after.content_sha256) throw new Error('Evaluator source changed during measurement');
}
