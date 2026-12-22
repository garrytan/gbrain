/**
 * The first Rust engine is being removed from this repository. Once one of its files or folders is gone, nothing that runs may still name it.
 *
 * Authoring gate (docs/TESTING.md):
 * 1. Protects: a workflow, package script, script or source file that points at a removed file of the engine fails here, by name.
 * 2. Credible regressions: a deletion that misses a caller a type check cannot see, such as a path in a workflow or a spawned script.
 * 3. Why not already covered: the type check sees imports only, and the workflow tests read the workflows they are about.
 * 4. Production seam: none; this reads the tree.
 */
import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..');
const RETIRED = `
rust/ src/core/rust-engine/ src/shadow/ src/core/engine-swap/ scripts/rust/
rust/scripts/release-addon.ts src/core/rust-engine/addon-install.ts
src/core/backup/rust-restore-safety.ts src/core/backup/rust-snapshot.ts src/core/shared-skills/rust-publication.ts src/core/error-registry-shadow-seed.ts
scripts/build-adapter-digests.ts scripts/build-rust-engine-status.ts scripts/check-master-preserved.ts scripts/master-preserved-allowlist.json
scripts/ci-dispatch-dedup.ts scripts/ci-rust-addon-lane-verdict.ts scripts/ci-rust-addon-shard.ts scripts/ci-rust-coverage.ts scripts/ci-rust-source-classes.json scripts/ci-rust-test-runner.py
scripts/dev/rust-engine-bootstrap.sh scripts/e2e-postgres15.txt scripts/eval-gates-pin.ts
scripts/engine-pregate.ts scripts/engine-pregate-baseline.json scripts/engine-pregate-cache-check.ts scripts/engine-pregate-issue.ts
internal/docs/designs/rust-engine/status-inputs.json test/engine-parity/rust-arm.ts test/rust-expected-divergence/search.tsv
`.trim().split(/\s+/);

/** The lines that do something: comments may say where a thing came from. */
const code = (text: string): string => text.split('\n').filter((line) => !/^\s*(?:\/\/|\/?\*|#|--)/.test(line)).join('\n');
const names = (text: string, path: string): boolean => text.includes(path) && new RegExp(`(?<![\\w./-])(?:\\.{0,2}/|\\$PWD/)*${path.replaceAll('.', '\\.')}`).test(text);

test('nothing that runs names a removed file of the first Rust engine', () => {
  const gone = RETIRED.filter((path) => !existsSync(join(ROOT, path)));
  expect(gone).toContain('src/core/rust-engine/addon-install.ts');
  const listed = spawnSync('git', ['ls-files', '-z', '--', 'package.json', '.github', 'scripts', 'src'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 26 }).stdout.split('\0');
  const files = listed.filter((file) => /\.(?:[cm]?[jt]sx?|json|ya?ml|sh|py)$/.test(file) && existsSync(join(ROOT, file)));
  expect(files.length).toBeGreaterThan(1000);
  const found = files.flatMap((file) => { const text = code(readFileSync(join(ROOT, file), 'utf8')); return gone.filter((path) => names(text, path)).map((path) => `${file} names ${path}`); });
  expect(found).toEqual([]);
});

test('the check finds a path in a workflow, a script and an import, and leaves a comment and a like-named folder alone', () => {
  for (const text of ['run: bun $PWD/scripts/eval-gates-pin.ts', "spawn('./scripts/eval-gates-pin.ts')", 'paths: [scripts/eval-gates-pin.ts]']) expect(names(code(text), 'scripts/eval-gates-pin.ts')).toBe(true);
  for (const text of ['// moved from rust/crates', 'src/core/trust/channel.ts', 'docs/rust/notes']) expect(names(code(text), 'rust/')).toBe(false);
});
