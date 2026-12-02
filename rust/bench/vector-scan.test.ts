/**
 * The /ship test lane for rust/bench/vector-scan.sh, the vector-search bench script. It lives outside
 * test/ on purpose, like rust/bench/baseline/baseline.test.ts: the unit runner only collects test/,
 * and the script is a benchmark tool, not shipped code. It checks that the script parses, that the
 * example it builds exists in the gbrain-store crate, and that the modes it calls are the ones the
 * example accepts. It never builds the example and never writes a store.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const repo = resolve(import.meta.dir, '../..');
const script = join(repo, 'rust/bench/vector-scan.sh');
const example = join(repo, 'rust/crates/gbrain-store/examples/vector_scale.rs');

describe('rust/bench/vector-scan.sh', () => {
  test('the script parses', () => {
    const result = Bun.spawnSync(['bash', '-n', script], { stdout: 'pipe', stderr: 'pipe' });
    expect(result.stderr.toString()).toBe('');
    expect(result.exitCode).toBe(0);
  });

  test('the example the script builds exists and handles every mode the script calls', () => {
    const text = readFileSync(script, 'utf8');
    expect(text).toContain('--example vector_scale');
    expect(existsSync(example)).toBe(true);
    const source = readFileSync(example, 'utf8');
    for (const mode of ['load', 'run', 'verify']) {
      expect(text).toContain(`"$tool" ${mode} `);
      expect(source).toContain(`"${mode}"`);
    }
  });

  test('the script deletes only the directory it made', () => {
    const text = readFileSync(script, 'utf8');
    expect(text).toContain('root="$(mktemp -d "$scratch/gbrain-vector-bench.XXXXXX")"');
    expect(text).toContain(`trap 'rm -rf "$root"' EXIT`);
  });
});
