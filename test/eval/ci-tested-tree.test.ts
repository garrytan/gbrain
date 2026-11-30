import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { harnessTests, inventory, isBunTestFile, isPytestReport, junitFiles, pytestFiles, PYTHON_TESTS, SPAWNED_PYTHON_TESTS, spawnedPythonTests, treeRecord } from '../../scripts/ci-tested-tree.ts';

const root = new URL('../../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8');
const workflow = read('.github/workflows/ci.yml');
const pregate = JSON.parse(read('.gstack/pregate.json'));
const pkg = JSON.parse(read('package.json'));
const job = (name: string) => { const at = workflow.indexOf(`\n  ${name}:\n`); expect(at).toBeGreaterThan(0); const rest = workflow.slice(at + 1); const next = rest.slice(1).search(/\n {2}(?=[\w-]+:\n)/); return next < 0 ? rest : rest.slice(0, next + 1); };

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const TREE = 'c'.repeat(40);
const ENV = { GITHUB_SHA: SHA_A, GITHUB_EVENT_NAME: 'push', GITHUB_RUN_ID: '41', GITHUB_RUN_ATTEMPT: '2', GITHUB_WORKFLOW_REF: 'garrytan/gbrain-evals/.github/workflows/ci.yml@refs/heads/main', RUNNER_OS: 'Linux' };

const JUNIT = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test" tests="7" assertions="9" failures="0" skipped="2" time="1.2">
  <testsuite name="test/eval/a.test.ts" file="test/eval/a.test.ts" tests="5" skipped="2">
    <testsuite name="nested &amp; grouped" file="test/eval/a.test.ts" line="3" tests="3">
      <testcase name="x" file="test/eval/a.test.ts" line="4" />
    </testsuite>
  </testsuite>
  <testsuite name="eval/runner/b&amp;c.test.ts" file="eval/runner/b&amp;c.test.ts" tests="2" />
</testsuites>
`;

const PYTEST = `<?xml version="1.0" encoding="utf-8"?><testsuites name="pytest tests"><testsuite name="pytest" errors="0" failures="0" skipped="2" tests="5" time="0.01">
<testcase classname="tests.sub.test_nested" name="test_n" file="tests/sub/test_nested.py" line="0" time="0.000" />
<testcase classname="tests.test_one" name="test_a" file="tests/test_one.py" line="1" time="0.000" />
<testcase classname="tests.test_one" name="test_b" file="tests/test_one.py" line="2" time="0.000"><skipped type="pytest.skip" message="unconditional skip">tests/test_one.py:3: unconditional skip</skipped></testcase>
<testcase classname="tests.test_one.TestK" name="test_p[1&amp;2]" file="tests/test_one.py" line="6" time="0.000" />
<testcase classname="tests.test_skipped" name="test_s" file="tests/test_skipped.py" line="2" time="0.000"><skipped type="pytest.skip" message="unconditional skip">skip</skipped></testcase>
</testsuite></testsuites>
`;

describe('ci-tested-tree inventory', () => {
  test('matches the files Bun discovers under the suite roots, plus the Python tests for the full lane', () => {
    const tracked = ['test/eval/a.test.ts', 'eval/runner/b_test.ts', 'eval/runner/c.spec.tsx', 'eval/runner/helper.ts', 'test/support/x.test.ts', 'docs/eval/y.test.ts', 'eval/data/notes.md'];
    expect(inventory('unit', tracked)).toEqual(['eval/runner/b_test.ts', 'eval/runner/c.spec.tsx', 'test/eval/a.test.ts']);
    expect(inventory('test', tracked)).toEqual([...inventory('unit', tracked), ...PYTHON_TESTS]);
    expect(inventory('py', tracked)).toEqual(PYTHON_TESTS);
    expect(isBunTestFile('test/eval/a.test.mts')).toBe(true);
    expect(isBunTestFile('test/eval/a.test.json')).toBe(false);
  });

  test('the harness tests are the files pytest collects under eval/harness-provider/tests, and no lane lists them', () => {
    const tracked = ['eval/harness-provider/tests/test_a.py', 'eval/harness-provider/tests/sub/b_test.py', 'eval/harness-provider/tests/conftest.py', 'eval/harness-provider/tests/stub_llm.py', 'eval/harness-provider/mpw/test_x.py', 'eval/harness-provider/tests/test_c.ts', 'test/eval/a.test.ts'];
    expect(harnessTests(tracked)).toEqual(['eval/harness-provider/tests/sub/b_test.py', 'eval/harness-provider/tests/test_a.py']);
    for (const lane of ['test', 'unit', 'py'] as const) expect(inventory(lane, tracked).filter(f => f.startsWith('eval/harness-provider/'))).toEqual([]);
  });

  test('lists this tree: every tracked Bun test under the roots and the Python tests the checks job runs', () => {
    const r = spawnSync(process.execPath, ['--no-env-file', '--config=/dev/null', 'scripts/ci-tested-tree.ts', 'inventory', '--lane', 'test'], { cwd: root, encoding: 'utf8' });
    expect(r.status).toBe(0);
    const files = r.stdout.trim().split('\n');
    expect(files).toContain('test/eval/ci-workflow.test.ts');
    expect(files).toContain('eval/generators/world-html.test.ts');
    expect(files.at(-1)).toBe(PYTHON_TESTS.at(-1));
    expect(job('checks')).toContain(`run: python3 ${PYTHON_TESTS.join(' ')}`);
    expect(pkg.scripts['test:py']).toBe(`python3 ${PYTHON_TESTS.join(' ')}`);
  });
});

describe('ci-tested-tree record', () => {
  test('reads the files a JUnit report ran and counts the tests that ran', () => {
    expect(junitFiles(JUNIT)).toEqual({ files: ['eval/runner/b&c.test.ts', 'test/eval/a.test.ts'], tests: 5 });
    expect(() => junitFiles('<testsuite file="a.test.ts" />')).toThrow('no <testsuites>');
    expect(() => junitFiles('<testsuites tests="2" skipped="3"></testsuites>')).toThrow('valid tests');
    expect(() => junitFiles('<testsuites name="bun test"></testsuites>')).toThrow('valid tests');
  });

  test("reads the harness pytest run's xunit1 report: files from the repo root, skips excluded, and refuses a report that names no files", () => {
    expect(pytestFiles(PYTEST)).toEqual({ files: ['eval/harness-provider/tests/sub/test_nested.py', 'eval/harness-provider/tests/test_one.py', 'eval/harness-provider/tests/test_skipped.py'], tests: 3 });
    expect(() => pytestFiles(PYTEST.replace(/ file="[^"]*"/g, ''))).toThrow('junit_family=xunit1');
    expect(() => pytestFiles('<testcase file="tests/test_a.py" />')).toThrow('no <testsuite>');
  });

  test("reads Bun's own JUnit report: repo-relative files, skips excluded, and no entry for a file that registers no tests", () => {
    const dir = mkdtempSync(join(tmpdir(), 'ci-tested-tree-'));
    try {
      writeFileSync(join(dir, 'ran.test.ts'), "import { test } from 'bun:test';\ntest('runs', () => {});\ntest.skip('skipped', () => {});\n");
      writeFileSync(join(dir, 'skipped.test.ts'), "import { test } from 'bun:test';\ntest.skip('only skipped', () => {});\n");
      writeFileSync(join(dir, 'empty.test.ts'), "import { test } from 'bun:test';\nif (process.env.NEVER_SET_CI_TESTED_TREE) test('never registered', () => {});\n");
      const r = spawnSync(process.execPath, ['test', '--reporter=junit', '--reporter-outfile=out.xml', 'ran.test.ts', 'skipped.test.ts', 'empty.test.ts'], { cwd: dir, encoding: 'utf8' });
      expect(r.status).toBe(0);
      expect(junitFiles(readFileSync(join(dir, 'out.xml'), 'utf8'))).toEqual({ files: ['ran.test.ts', 'skipped.test.ts'], tests: 1 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a Python test file a Bun test spawns counts as run only when that Bun test file ran', () => {
    const [[py, by]] = Object.entries(SPAWNED_PYTHON_TESTS) as [string, string][];
    expect(spawnedPythonTests([by])).toEqual([py]);
    expect(spawnedPythonTests(['test/eval/a.test.ts'])).toEqual([]);
    const ran = treeRecord(ENV, { reports: [{ files: [by, 'test/eval/a.test.ts'], tests: 2 }], tree: TREE });
    expect(ran.files).toEqual([...new Set([by, 'test/eval/a.test.ts', py, ...PYTHON_TESTS])].sort());
    const other = treeRecord(ENV, { reports: [{ files: ['test/eval/a.test.ts'], tests: 1 }], tree: TREE });
    expect(other.files).not.toContain(py);
  });

  test('the spawned-Python map holds only Python test files, each keyed by path to the Bun test file that runs it', () => {
    for (const [py, by] of Object.entries(SPAWNED_PYTHON_TESTS)) {
      expect(py).toMatch(/^(?:eval|test)\/(?:[^/]+\/)*test_[^/]+\.py$/);
      expect(isBunTestFile(by)).toBe(true);
      expect(by.startsWith('test/eval/') || by.startsWith('eval/')).toBe(true);
    }
    expect(Object.keys(SPAWNED_PYTHON_TESTS)).toEqual(['eval/runner/lme-redis/test_lme_redis.py', 'eval/runner/ontology-sql/test_score.py']);
  });

  test('a push run records its own commit as the head; a pull_request run records the merge commit and the head', () => {
    const reports = [junitFiles(JUNIT), { files: ['test/eval/a.test.ts', 'test/eval/d.test.ts'], tests: 4 }];
    const push = treeRecord(ENV, { reports, tree: TREE });
    expect(push).toEqual({ run_id: 41, run_attempt: 2, event: 'push', sha: SHA_A, head_sha: SHA_A, tree: TREE, workflow: '.github/workflows/ci.yml', os: 'Linux', files: ['eval/runner/b&c.test.ts', 'test/eval/a.test.ts', 'test/eval/d.test.ts', ...PYTHON_TESTS], tests: 9 });
    const pr = treeRecord({ ...ENV, GITHUB_EVENT_NAME: 'pull_request', PR_HEAD_SHA: SHA_B }, { reports, tree: TREE });
    expect([pr.event, pr.sha, pr.head_sha]).toEqual(['pull_request', SHA_A, SHA_B]);
  });

  test('refuses a record it cannot make whole', () => {
    const reports = [junitFiles(JUNIT)];
    expect(() => treeRecord({ ...ENV, GITHUB_EVENT_NAME: 'pull_request' }, { reports, tree: TREE })).toThrow('PR_HEAD_SHA');
    expect(() => treeRecord({ ...ENV, GITHUB_SHA: 'abc' }, { reports, tree: TREE })).toThrow('GITHUB_SHA');
    expect(() => treeRecord({ ...ENV, GITHUB_EVENT_NAME: 'Push!' }, { reports, tree: TREE })).toThrow('GITHUB_EVENT_NAME');
    expect(() => treeRecord({ ...ENV, GITHUB_RUN_ATTEMPT: '0' }, { reports, tree: TREE })).toThrow('GITHUB_RUN_ATTEMPT');
    expect(() => treeRecord({ ...ENV, GITHUB_WORKFLOW_REF: 'nope' }, { reports, tree: TREE })).toThrow('GITHUB_WORKFLOW_REF');
    expect(() => treeRecord({ ...ENV, RUNNER_OS: undefined }, { reports, tree: TREE })).toThrow('RUNNER_OS');
    expect(() => treeRecord(ENV, { reports, tree: 'HEAD' })).toThrow('tree id');
    expect(() => treeRecord(ENV, { reports: [], tree: TREE })).toThrow('no JUnit report');
    expect(() => treeRecord(ENV, { reports: [{ files: [], tests: 0 }], tree: TREE })).toThrow('no test files');
  });

  test('the record command writes tree.json when every inventory file ran, and fails without writing when one did not', () => {
    const git = (...args: string[]) => spawnSync('git', args, { cwd: root, encoding: 'utf8' }).stdout.trim();
    const unit = spawnSync(process.execPath, ['--no-env-file', '--config=/dev/null', 'scripts/ci-tested-tree.ts', 'inventory', '--lane', 'unit'], { cwd: root, encoding: 'utf8' }).stdout.trim().split('\n');
    const dir = mkdtempSync(join(tmpdir(), 'ci-tested-tree-'));
    const env = { ...process.env, ...ENV, GITHUB_SHA: git('rev-parse', 'HEAD'), GITHUB_STEP_SUMMARY: join(dir, 'summary.md') };
    const junit = (files: string[]) => `<testsuites tests="${files.length}" skipped="0">${files.map(f => `<testsuite file="${f}" tests="1" />`).join('')}</testsuites>`;
    const harness = harnessTests(git('ls-files', '--', 'eval/harness-provider/tests').split('\n'));
    const pytest = (files: string[]) => `<testsuites name="pytest tests"><testsuite name="pytest">${files.map(f => `<testcase name="t" file="${f.slice('eval/harness-provider/'.length)}" />`).join('')}</testsuite></testsuites>`;
    const record = (files: string[], out: string, py = harness) => {
      mkdirSync(join(dir, out), { recursive: true });
      writeFileSync(join(dir, out, 'tests-1.xml'), junit(files));
      const half = Math.ceil(py.length / 2);
      writeFileSync(join(dir, out, 'pytest-1.xml'), pytest(py.slice(0, half)));
      writeFileSync(join(dir, out, 'pytest-2.xml'), pytest(py.slice(half)));
      return spawnSync(process.execPath, ['--no-env-file', '--config=/dev/null', 'scripts/ci-tested-tree.ts', 'record', '--junit', join(dir, out), '--out', join(dir, out, 'tree.json')], { cwd: root, encoding: 'utf8', env });
    };
    try {
      const ok = record(unit, 'all');
      expect(ok.status).toBe(0);
      const tree = JSON.parse(readFileSync(join(dir, 'all', 'tree.json'), 'utf8'));
      expect(harness.length).toBeGreaterThan(10);
      const spawned = Object.entries(SPAWNED_PYTHON_TESTS).filter(([, by]) => unit.includes(by)).map(([py]) => py);
      expect([tree.tree, tree.head_sha, tree.files, tree.tests]).toEqual([git('rev-parse', 'HEAD^{tree}'), env.GITHUB_SHA, [...unit, ...harness, ...PYTHON_TESTS, ...spawned].sort(), unit.length + harness.length]);
      expect(readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8')).toStartWith(`TESTED_TREE: run 41/2 push head ${env.GITHUB_SHA.slice(0, 12)}`);
      const short = record(unit.slice(1), 'short');
      expect(short.status).toBe(1);
      expect(short.stdout).toContain(`::error::1 inventory file(s) did not run`);
      expect(short.stdout).toContain(unit[0]!);
      expect(short.stderr).toContain('tree.json was not written');
      expect(existsSync(join(dir, 'short', 'tree.json'))).toBe(false);
      const noPytest = record(unit, 'no-pytest', harness.slice(1));
      expect(noPytest.status).toBe(1);
      expect(noPytest.stdout).toContain(`::error::1 inventory file(s) did not run`);
      expect(noPytest.stdout).toContain(harness[0]!);
      expect(existsSync(join(dir, 'no-pytest', 'tree.json'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('CI carry wiring (.gstack/pregate.json and ci.yml)', () => {
  const profile = pregate.run_profiles['ci-carry/tests'];

  test('the profile names this workflow, the tested-tree artifact, the jobs that ran the lanes and the gate jobs merge-gate waits on', () => {
    const shards = /shard: \[([\d, ]+)\]/.exec(job('tests'))![1]!.split(', ');
    const brainbench = /shard: \[([\d, ]+)\]/.exec(job('brainbench'))![1]!.split(', ');
    expect(profile).toEqual({ workflow: 'ci.yml', events: ['pull_request', 'push'],
      jobs: ['checks', ...shards.map(s => `tests (${s})`), 'harness (pytest)', 'tested-tree', ...brainbench.map(s => `brainbench (${s})`), 'person-isolation-postgres'], artifact: 'tested-tree', os: 'Linux' });
    expect(job('harness')).toContain('suite: [pytest, proxy]');
    expect(workflow).toMatch(/^on:\n {2}pull_request:\n {2}push:\n {4}branches: \[main\]\n/m);
  });

  test('every shard uploads the JUnit report of the files it ran, and tested-tree records them after the checks job and every shard pass', () => {
    const tests = job('tests');
    expect(tests).toContain('bun scripts/test-shards.ts --job=${{ matrix.shard }}/${{ strategy.job-total }} --junit-dir="$RUNNER_TEMP/tested-files" test/eval/ eval/');
    const runner = readFileSync(new URL('../../scripts/test-shards.ts', import.meta.url), 'utf8');
    expect(runner).toContain("'--reporter=junit', `--reporter-outfile=${join(junitDir, `tests-${shard}.xml`)}`");
    expect(tests).toContain('name: tested-files-${{ matrix.shard }}');
    expect(tests).toContain('path: ${{ runner.temp }}/tested-files/tests-*.xml');
    expect(tests).toContain('if-no-files-found: error');
    const record = job('tested-tree');
    expect(record).toContain('needs: [git-cache, checks, tests, harness]');
    expect(record).not.toMatch(/^\s+if:/m);
    expect(record).toContain('pattern: tested-files-*');
    expect(record).toContain('PR_HEAD_SHA: ${{ github.event.pull_request.head.sha }}');
    expect(record).toContain('run: bun scripts/ci-tested-tree.ts record --junit "$RUNNER_TEMP/tested-files" --out "$RUNNER_TEMP/tested-tree/tree.json"');
    expect(record).toContain(`name: ${profile.artifact}`);
    expect(record).toContain('path: ${{ runner.temp }}/tested-tree/tree.json');
  });

  test("the harness pytest run uploads each group's xunit1 JUnit report as pytest-<n>.xml among the tested files", () => {
    const harness = job('harness');
    expect(harness).toContain('run: bun run harness:test --junit-dir="$RUNNER_TEMP/pytest"');
    expect(harness).toContain('name: tested-files-pytest');
    expect(harness).toContain('path: ${{ runner.temp }}/pytest/pytest-*.xml');
    expect(harness).toContain('if-no-files-found: error');
    expect(harness.match(/if: matrix\.suite == 'pytest'/g)).toHaveLength(2);
    const runner = read('eval/runner/harness-test.ts');
    expect(runner).toContain("[install.python, '-m', 'pytest', ...args]");
    expect(runner).toContain("`--junitxml=${report}`, '-o', 'junit_family=xunit1'");
    expect([isPytestReport('pytest.xml'), isPytestReport('pytest-3.xml'), isPytestReport('tests-3.xml'), isPytestReport('pytest-x.xml')]).toEqual([true, true, false, false]);
  });

  test('the pytest groups run every harness test file exactly once', async () => {
    const { GROUPS, SLOW_FILES } = await import('../../eval/runner/harness-test.ts');
    const files = harnessTests(spawnSync('git', ['ls-files', '--', 'eval/harness-provider/tests'], { cwd: root, encoding: 'utf8' }).stdout.trim().split('\n')).map(f => f.slice('eval/harness-provider/'.length));
    for (const f of SLOW_FILES) expect(files).toContain(f);
    const rest = GROUPS.at(-1)!;
    expect(rest[0]).toBe('tests');
    expect(rest.slice(1).sort()).toEqual(SLOW_FILES.map(f => `--ignore=${f}`).sort());
    expect(GROUPS.slice(0, -1).flat().sort()).toEqual([...SLOW_FILES].sort());
  });

  test('ship_lanes_from maps the package.json test commands to their inventories', () => {
    const inv = (lane: string) => ({ profiles: ['ci-carry/tests'], inventory: `bun --no-env-file --config=/dev/null scripts/ci-tested-tree.ts inventory --lane ${lane}` });
    expect(pregate.ship_lanes_from).toEqual({ 'bun run test': inv('test'), 'TEST_SHARDS=1 bun run test': inv('test'), 'TEST_SHARDS=2 bun run test': inv('test'), 'bun run test:unit': inv('unit'), 'bun run test:py': inv('py') });
    expect(pkg.scripts.test).toBe('bun scripts/test-shards.ts && bun run test:py && bun run validate');
    expect(pkg.scripts['test:unit']).toBe('bun scripts/test-shards.ts');
    expect(job('checks')).toContain('run: bun run validate');
  });

  test('the repo floor is a gstack that reads ship_lanes_from (1.94.0.0)', () => {
    const floor = JSON.parse(read('.gstack/ship-policy.json')).min_gstack_version.split('.').map(Number);
    expect(floor.reduce((n: number, p: number) => n * 1000 + p, 0)).toBeGreaterThanOrEqual([1, 94, 0, 0].reduce((n, p) => n * 1000 + p, 0));
  });
});
