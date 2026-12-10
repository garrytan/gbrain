import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const root = join(import.meta.dir, '../..');
test('tree evidence retains executed Rust tests but never skipped-only Rust paths', () => {
  const dir = mkdtempSync('/var/tmp/rust-tree-test-');
  try {
    const sha = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim();
    const manifest = join(dir, 'manifest.json');
    writeFileSync(manifest, JSON.stringify({ schema: 'gbrain-ci-manifest/v1', sha, run_id: 42, run_attempt: 1,
      complete: true, problems: [], failures: [], files: [
        { file: 'rust/crates/gbrain-napi/src/pool.rs', lane: 'rust-cargo', executed: 12, failed: 0 },
        { file: 'rust/crates/example/tests/skipped.rs', executed: 0 },
        { file: 'test/example.test.ts', executed: 1 },
      ] }));
    const run = spawnSync('bash', ['scripts/ci-full-suite-tree.sh'], { cwd: root, encoding: 'utf8',
      env: { ...process.env, ARTIFACT_DIR: dir, MANIFEST: manifest, RUN_ID: '42', RUN_ATTEMPT: '1',
        WORKFLOW: 'Rust engine', EVENT: 'workflow_dispatch', GITHUB_STEP_SUMMARY: join(dir, 'summary') } });
    expect(run.status).toBe(0);
    const tree = JSON.parse(readFileSync(join(dir, 'tree.json'), 'utf8'));
    expect(tree.files).toContain('rust/crates/gbrain-napi/src/pool.rs');
    expect(tree.files).not.toContain('rust/crates/example/tests/skipped.rs');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

import { checkExecution, holdsTests, inventory } from '../../scripts/ci-rust-coverage.ts';
import type { CiManifest } from '../../scripts/ci-manifest.ts';

test('coverage rejects missing and skipped execution rather than crediting inventory', () => {
  const manifest = { complete: true, failures: [], files: [
    { file: 'rust/a.rs', lane: 'rust-cargo', executed: 0, failed: 0 },
  ] } as unknown as CiManifest;
  expect(checkExecution(['rust/a.rs'], manifest).errors).toEqual(['no Cargo execution evidence: rust/a.rs']);
  manifest.files[0]!.executed = 1;
  expect(checkExecution(['rust/a.rs'], manifest)).toEqual({ executed: 1, errors: [] });
  manifest.files[0]!.failed = 1;
  expect(checkExecution(['rust/a.rs'], manifest).executed).toBe(0);
});

test('Rust attributes ignore comments and strings and include namespaced test definitions', () => {
  expect(holdsTests('// #[test]\nconst S: &str = r###"#[tokio::test]"###;')).toBe(false);
  expect(holdsTests('/* nested /* #[test] */ comment */ fn helper() {}')).toBe(false);
  expect(holdsTests('#[tokio::test(flavor = "current_thread")] async fn works() {}')).toBe(true);
  expect(holdsTests('#[test] fn works() {}')).toBe(true);
});

test('every new tests-path Rust source requires a definition or a reason', () => {
  const file = 'rust/crates/example/tests/new_helper.rs';
  expect(inventory([file], () => 'fn helper() {}', []).errors).toEqual([`unclassified test support source: ${file}`]);
  expect(inventory([file], () => 'fn helper() {}', [{ file, kind: 'helper', reason: 'Shared setup.' }]).errors).toEqual([]);
  expect(inventory([file], () => '#[test] fn works() {}', [{ file, kind: 'helper', reason: 'Shared setup.' }]).errors)
    .toEqual([`test definition cannot be classified away: ${file}`]);
  expect(inventory([], () => '', [{ file, kind: 'helper', reason: 'Shared setup.' }]).errors).toEqual([`stale classification: ${file}`]);
});

test('repository Rust source classifications have no gaps', () => {
  const files = spawnSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).stdout.split('\0').filter(Boolean);
  const classes = JSON.parse(readFileSync(join(root, 'scripts/ci-rust-source-classes.json'), 'utf8'));
  expect(inventory(files, file => readFileSync(join(root, file), 'utf8'), classes).errors).toEqual([]);
});

test('fixture exclusions require a fixture directory', () => {
  const file = 'rust/crates/example/tests/real.rs';
  expect(inventory([file], () => '#[test] fn works() {}', [{ file, kind: 'fixture', reason: 'Sample input.' }]).errors)
    .toEqual([`fixture classification is not a non-Cargo input: ${file}`]);
});

import { mkdirSync } from 'node:fs';
import { buildManifest } from '../../scripts/ci-manifest.ts';
import { loadReceiptDir } from '../../scripts/ci-executed-counts.ts';
function binaryProbeSkipReason(platform: string, available: (tool: string) => boolean): string | undefined {
  if (platform !== 'linux') return 'Linux ELF symbolization requires Linux';
  for (const tool of ['rustc', 'python3', 'nm', 'addr2line']) {
    if (!available(tool)) return `Linux execution evidence requires ${tool}`;
  }
  return undefined;
}
const probeSkipReason = binaryProbeSkipReason(process.platform,
  tool => spawnSync(tool, ['--version'], { encoding: 'utf8' }).status === 0);
if (probeSkipReason) console.warn(`RUST_EVIDENCE_PROBE_SKIPPED: ${probeSkipReason}`);
const probeName = 'a real Rust binary produces passing, failing and skipped receipts with debug source paths';
test.skipIf(!!probeSkipReason)(probeSkipReason ? `${probeName} [skip: ${probeSkipReason}]` : probeName, () => {
  const dir = mkdtempSync('/var/tmp/rust-execution-test-');
  try {
    mkdirSync(join(dir, 'rust'));
    const source = join(dir, 'rust/probe.rs'), binary = join(dir, 'probe');
    writeFileSync(source, '#[test] fn passes() {}\n#[test] #[ignore] fn skips() {}\nmacro_rules! generated { ($name:ident) => { #[test] fn $name() { (|| assert_eq!(2+2,4))(); } }; }\ngenerated!(macro_test);\n#[test] #[should_panic] fn expected_panic() { panic!("expected"); }\n#[test] fn fails() { panic!("expected probe failure"); }\n');
    const build = spawnSync('rustc', ['--test', '-C', 'debuginfo=line-tables-only', '--crate-name', 'probe', source, '-o', binary], { encoding: 'utf8' });
    expect(build.status, build.stderr).toBe(0);
    const run = spawnSync('python3', [join(root, 'scripts/ci-rust-test-runner.py'), binary, '--format=pretty', '--color=never'], {
      encoding: 'utf8', env: { ...process.env, GBRAIN_RUST_EVIDENCE_ROOT: dir, GBRAIN_RUST_RECEIPT_DIR: join(dir, 'receipts'),
        GITHUB_SHA: 'probe-sha', GITHUB_RUN_ID: '42', GITHUB_RUN_ATTEMPT: '1' },
    });
    expect(run.status, run.stderr).toBe(101);
    const manifest = buildManifest(loadReceiptDir(join(dir, 'receipts')), {
      sha: 'probe-sha', run_id: 42, run_attempt: 1, workflow: 'Rust engine', event: 'workflow_dispatch',
    });
    expect(manifest.complete, JSON.stringify(manifest.problems)).toBe(true);
    expect(manifest.files).toEqual([{ file: 'rust/probe.rs', lane: 'rust-cargo', arm: 'rust', executed: 4, failed: 1, skipped: 1 }]);
    expect(manifest.failures).toHaveLength(1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});


test('conditional test attributes cannot escape coverage', () => {
  const source = '#[cfg_attr(test, test)] fn hidden() {}';
  expect(holdsTests(source)).toBe(true);
  const file = 'rust/crates/example/src/helper.rs';
  expect(inventory([file], () => source, []).definitions).toEqual([file]);
});

test('conditional namespaced test arguments count in production sources', () => {
  const source = '#[cfg_attr(test, tokio::test(flavor = "current_thread"))] async fn works() {}';
  const file = 'rust/crates/example/src/production.rs';
  expect(inventory([file], () => source, []).definitions).toEqual([file]);
});

test('classified helpers cannot hide conditional namespaced test arguments', () => {
  const source = '#[cfg_attr(test, tokio::test(flavor = "current_thread"))] async fn works() {}';
  const file = 'rust/crates/example/src/helper.rs';
  expect(inventory([file], () => source, [{ file, kind: 'helper', reason: 'Shared setup.' }]).errors)
    .toEqual([`test definition cannot be classified away: ${file}`]);
});

test('included fixture-directory tests cannot be classified away', () => {
  const file = 'rust/crates/example/tests/fixtures/live.rs';
  expect(inventory([file], () => '#[test] fn works() {}', [{ file, kind: 'fixture', reason: 'Sample input.' }]).errors)
    .toEqual([`fixture classification is not a non-Cargo input: ${file}`]);
});


test('the binary probe names unsupported platforms and missing Linux tools', () => {
  expect(binaryProbeSkipReason('darwin', () => true)).toBe('Linux ELF symbolization requires Linux');
  for (const tool of ['rustc', 'python3', 'nm', 'addr2line']) {
    expect(binaryProbeSkipReason('linux', available => available !== tool)).toBe(`Linux execution evidence requires ${tool}`);
  }
  expect(binaryProbeSkipReason('linux', () => true)).toBeUndefined();
});
