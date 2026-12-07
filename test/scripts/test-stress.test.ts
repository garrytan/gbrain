/**
 * scripts/stress/run.ts end to end against fixture trees (GBRAIN_STRESS_ROOT):
 * per-iteration receipts, seeded replay, failure detection with the
 * reproduce line, zero-executed and unexpected-skip failures, and the
 * platform-only "not stressed" path. The Postgres paths live in
 * test/scripts/test-stress-postgres.test.ts.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { failureSignature, parseArgs, readReport, receiptLaneReason, skipReason, workflowCoversFile } from '../../scripts/stress/run.ts';
import { load } from 'js-yaml';
import { withEnv } from '../helpers/with-env.ts';

const RUNNER = join(import.meta.dir, '..', '..', 'scripts', 'stress', 'run.ts');
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-test-stress-'));
  dirs.push(root);
  for (const [rel, body] of Object.entries(files)) { mkdirSync(join(root, rel, '..'), { recursive: true }); writeFileSync(join(root, rel), body); }
  return root;
}
function stress(root: string, ...args: string[]) {
  const env: Record<string, string | undefined> = { ...process.env, GBRAIN_STRESS_ROOT: root };
  delete env.DATABASE_URL;
  delete env.GITHUB_SHA;
  // CI writes receipts outside the checkout ($RUNNER_TEMP); so does this test.
  const out = mkdtempSync(join(tmpdir(), 'gbrain-test-stress-out-'));
  dirs.push(out);
  const r = spawnSync(process.execPath, [RUNNER, ...args, '--out', out], { encoding: 'utf8', env, timeout: 120_000 });
  const manifestPath = join(out, 'stress-manifest.json');
  return { code: r.status, out: `${r.stdout}\n${r.stderr}`, manifest: existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : undefined };
}

describe('test:stress runner', () => {
  test('a stable file passes every iteration and leaves one JUnit receipt per iteration', () => {
    const root = tree({ 'test/stable.test.ts': "import { test, expect } from 'bun:test';\ntest('one', () => expect(1).toBe(1));\ntest('two', () => {});\n" });
    const r = stress(root, 'test/stable.test.ts', '--iterations', '3', '--seed', '40');
    expect(r.code, r.out).toBe(0);
    const file = r.manifest.files[0];
    expect(file).toMatchObject({ file: 'test/stable.test.ts', profile: 'unit', env: 'no-database', status: 'pass', seedBase: 40 });
    expect(file.iterations.map((it: { index: number; seed: number; executed: number }) => [it.index, it.seed, it.executed])).toEqual([[1, 40, 2], [2, 41, 2], [3, 42, 2]]);
    for (const it of file.iterations) {
      const dir = it.receipt;
      expect(readdirSync(dir).filter(f => f.endsWith('.junit.xml') || f.endsWith('.receipt')).sort()).toEqual(['stress--stable.test.ts-i' + it.index + '--primary.receipt', 'stress.junit.xml']);
    }
    expect(r.out).toContain('setup');
    expect(r.out).toMatch(/run \d+\.\d+s/);
  });

  test('a seed-dependent failure fails the run with its iteration, signature and a replayable reproduce line', () => {
    const root = tree({ 'test/flaky.test.ts': "import { test, expect } from 'bun:test';\ntest('odd seeds only', () => { expect(Number(process.env.GBRAIN_TEST_SEED) % 2).toBe(1); });\n" });
    const r = stress(root, 'test/flaky.test.ts', '--iterations', '4', '--seed', '1');
    expect(r.code, r.out).toBe(1);
    expect(r.manifest.failures.map((f: { iteration: number }) => f.iteration)).toEqual([2, 4]);
    expect(r.manifest.failures[0]).toMatchObject({ test: 'odd seeds only', backend: 'pglite', signature: 'expect(received).toBe(expected) Expected: N Received: N' });
    expect(r.out).toContain('FAIL [stress_failure]: test/flaky.test.ts failed in 2 iteration(s) (first: iteration 2');
    expect(r.out).toContain('bun run test:stress test/flaky.test.ts --iterations 4 --first-iteration 2 --seed 1');
    expect(r.out).toContain('iteration 2, seed 2');
    expect(r.out).toContain('Docs: docs/TESTING.md#stress-gate');
    // Replaying the printed command from the failing iteration fails at once.
    const replay = stress(root, 'test/flaky.test.ts', '--iterations', '1', '--first-iteration', '2', '--seed', '1');
    expect(replay.code).toBe(1);
  });

  test('zero executed tests fails unless the file is platform-only', () => {
    const root = tree({
      'test/empty.test.ts': "import { test } from 'bun:test';\ntest.skip('never', () => {});\n",
      'test/platform.test.ts': "import { test } from 'bun:test';\ntest.skipIf(process.platform !== 'aix')('aix only', () => {});\n",
    });
    const r = stress(root, 'test/empty.test.ts', 'test/platform.test.ts', '--iterations', '2');
    expect(r.code, r.out).toBe(1);
    const byFile = Object.fromEntries(r.manifest.files.map((f: { file: string }) => [f.file, f]));
    expect(byFile['test/empty.test.ts'].iterations[0].failures[0].message).toBe('zero tests executed');
    expect(byFile['test/platform.test.ts']).toMatchObject({ status: 'not-stressed', reason: expect.stringContaining('platform-only') });
    expect(r.manifest.not_stressed.map((n: { file: string }) => n.file)).toEqual(['test/platform.test.ts']);
  });

  test('a file that skips without a prerequisite its owning heavy-tests job installs is not stressed', () => {
    const root = tree({
      'test/door.serial.test.ts': "import { describe, test } from 'bun:test';\nconst BIN = Bun.which('some-agent-cli-not-installed');\ndescribe.skipIf(!BIN)('door', () => { test('install', () => {}); });\n",
      '.github/workflows/heavy-tests.yml': 'on: [pull_request, push]\njobs:\n  door:\n    steps:\n      - run: bun test --timeout=600000 test/door.serial.test.ts\n',
    });
    const r = stress(root, 'test/door.serial.test.ts', '--iterations', '2');
    expect(r.code, r.out).toBe(0);
    expect(r.manifest.files[0]).toMatchObject({ status: 'not-stressed', reason: expect.stringContaining('owning job in .github/workflows/heavy-tests.yml') });
  });

  test('a file that skips without the PgBouncer fixture its owning pooled job requires is not stressed', () => {
    const body = "import { test } from 'bun:test';\nconst pooled = process.env.GBRAIN_PGBOUNCER_URL;\ntest.skipIf(!pooled)('pooled', () => {});\n";
    const root = tree({
      'test/pooled.test.ts': body,
      'test/orphan-pooled.test.ts': body,
      '.github/workflows/persistence-validation.yml': 'on: [pull_request, push]\njobs:\n  pooled:\n    steps:\n      - env:\n          GBRAIN_CI_REQUIRE_PGBOUNCER: \'1\'\n        run: bun test test/pooled.test.ts\n',
    });
    const owned = stress(root, 'test/orphan-pooled.test.ts', 'test/pooled.test.ts', '--iterations', '2');
    const byFile = Object.fromEntries(owned.manifest.files.map((f: { file: string }) => [f.file, f]));
    expect(byFile['test/pooled.test.ts']).toMatchObject({ status: 'not-stressed', reason: expect.stringContaining('owning pooled job in .github/workflows/persistence-validation.yml') });
    expect(byFile['test/orphan-pooled.test.ts']).toMatchObject({ status: 'fail' });
    expect(owned.code, owned.out).toBe(1);
  });

  test('a pooled file whose owning job picks it in a CI script under scripts/ is not stressed', () => {
    const root = tree({
      'test/script-pooled.test.ts': "import { test } from 'bun:test';\nconst pooled = process.env.GBRAIN_PGBOUNCER_URL;\ntest.skipIf(!pooled)('pooled', () => {});\n",
      '.github/workflows/e2e.yml': 'on: [pull_request, push]\njobs:\n  e2e:\n    steps:\n      - run: bash scripts/run-e2e.sh\n',
      'scripts/run-e2e.sh': 'if [ "$f" = "test/script-pooled.test.ts" ] && [ "${GBRAIN_CI_REQUIRE_PGBOUNCER:-0}" = "1" ]; then exit 1; fi\n',
    });
    const r = stress(root, 'test/script-pooled.test.ts', '--iterations', '2');
    expect(r.code, r.out).toBe(0);
    expect(r.manifest.files[0]).toMatchObject({ status: 'not-stressed', reason: expect.stringContaining('owning pooled runner scripts/run-e2e.sh') });
  });

  test('the pooled owner must name the file in the step or statement that requires the pooler, not anywhere in the same file (#8702)', () => {
    const body = "import { test } from 'bun:test';\nconst pooled = process.env.GBRAIN_PGBOUNCER_URL;\ntest.skipIf(!pooled)('pooled', () => {});\n";
    const root = tree({
      'test/other-step.test.ts': body,
      'test/far-script.test.ts': body,
      '.github/workflows/e2e.yml': "on: [pull_request, push]\njobs:\n  matrix:\n    steps:\n      - name: pooled matrix\n        env:\n          GBRAIN_CI_REQUIRE_PGBOUNCER: '1'\n        run: bash scripts/run-e2e.sh\n  graduation:\n    steps:\n      - name: graduation\n        run: bun test test/other-step.test.ts\n",
      'scripts/run-e2e.sh': 'if [ "${GBRAIN_CI_REQUIRE_PGBOUNCER:-0}" = "1" ]; then echo pooled; fi\n' + '#\n'.repeat(10) + 'for f in test/far-script.test.ts; do bun test "$f"; done\n',
    });
    const r = stress(root, 'test/other-step.test.ts', 'test/far-script.test.ts', '--iterations', '2');
    const byFile = Object.fromEntries(r.manifest.files.map((f: { file: string }) => [f.file, f]));
    expect(byFile['test/other-step.test.ts']).toMatchObject({ status: 'fail' });
    expect(byFile['test/far-script.test.ts']).toMatchObject({ status: 'fail' });
    expect(r.code, r.out).toBe(1);
  });

  test('test/e2e/graduation-cli-topologies.test.ts is not pooler-owned: the job that runs it does not require the pooler (#8702)', async () => {
    const reason = await withEnv({ GBRAIN_PGBOUNCER_URL: undefined }, () => skipReason('test/e2e/graduation-cli-topologies.test.ts'));
    expect(reason).toBeNull();
  });

  test('test/e2e/openclaw-skill-resolver-real.test.ts is owned by the e2e.yml job that sets GBRAIN_TEST_REQUIRE_OPENCLAW', () => {
    expect(skipReason('test/e2e/openclaw-skill-resolver-real.test.ts')).toContain('.github/workflows/e2e.yml supplies the prerequisite, runs it through run-with-receipt.sh with GBRAIN_TEST_REQUIRE_OPENCLAW set, and fails that lane on zero executed tests');
  });

  test('test/shadow-drill-addon.test.ts is owned by the rust-engine.yml job that sets GBRAIN_TEST_REQUIRE_RUST_ADDON (it skips without the built addon)', () => {
    expect(skipReason('test/shadow-drill-addon.test.ts')).toContain('.github/workflows/rust-engine.yml supplies the prerequisite, runs it through run-with-receipt.sh with GBRAIN_TEST_REQUIRE_RUST_ADDON set, and fails that lane on zero executed tests');
  });

  test('every direct receipt-lane file matches its workflow automatic path triggers', () => {
    const repo = join(import.meta.dir, '..', '..');
    const claimed: string[] = [];
    for (const wf of readdirSync(join(repo, '.github/workflows')).filter(f => /\.ya?ml$/.test(f))) {
      const text = readFileSync(join(repo, '.github/workflows', wf), 'utf8');
      const doc = load(text) as Record<string, unknown>;
      for (const line of text.split('\n').filter(l => l.includes('scripts/run-with-receipt.sh') && !l.trim().startsWith('#'))) {
        for (const file of line.match(/test\/[\w./-]+\.test\.ts(?=[\s"']|$)/g) ?? []) {
          if (!receiptLaneReason(file, undefined, false)?.includes(`.github/workflows/${wf} supplies`)) continue;
          claimed.push(`${wf}:${file}`);
          expect(workflowCoversFile(doc, file), `${wf} must trigger when ${file} changes`).toBe(true);
        }
      }
    }
    expect(claimed.length).toBeGreaterThan(7);
  });

  test('a job that names the file only in a comment does not claim it: still a zero-executed failure', () => {
    const root = tree({ 'test/needs-bin.test.ts': "import { test } from 'bun:test';\nif (process.env.GBRAIN_TEST_REQUIRE_FIXTURE_BIN === '1') throw new Error('missing');\ntest.skipIf(true)('needs a binary', () => {});\n", '.github/workflows/claims.yml': "on: [pull_request, push]\njobs:\n  claims:\n    # covers test/needs-bin.test.ts via scripts/run-with-receipt.sh fixture-lane\n    steps:\n      - run: bun test test/other.test.ts\n        env:\n          GBRAIN_TEST_REQUIRE_FIXTURE_BIN: '1'\n          GBRAIN_TEST_RECEIPT_DIR: dir\n      - run: bun scripts/require-executed-tests.ts dir fixture-lane\n" });
    const r = stress(root, 'test/needs-bin.test.ts', '--iterations', '2');
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain('zero tests executed');
  });

  test('a job that sets the variable on another step does not claim it: still a zero-executed failure', () => {
    const root = tree({ 'test/needs-bin.test.ts': "import { test } from 'bun:test';\nif (process.env.GBRAIN_TEST_REQUIRE_FIXTURE_BIN === '1') throw new Error('missing');\ntest.skipIf(true)('needs a binary', () => {});\n", '.github/workflows/claims.yml': "on: [pull_request, push]\njobs:\n  claims:\n    steps:\n      - run: bash scripts/run-with-receipt.sh fixture-lane x -- bun test test/needs-bin.test.ts\n      - run: echo other\n        env:\n          GBRAIN_TEST_REQUIRE_FIXTURE_BIN: '1'\n          GBRAIN_TEST_RECEIPT_DIR: dir\n      - run: bun scripts/require-executed-tests.ts dir fixture-lane\n" });
    const r = stress(root, 'test/needs-bin.test.ts', '--iterations', '2');
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain('zero tests executed');
  });

  test('a job that checks the receipts of another lane does not claim it: still a zero-executed failure', () => {
    const root = tree({ 'test/needs-bin.test.ts': "import { test } from 'bun:test';\nif (process.env.GBRAIN_TEST_REQUIRE_FIXTURE_BIN === '1') throw new Error('missing');\ntest.skipIf(true)('needs a binary', () => {});\n", '.github/workflows/claims.yml': "on: [pull_request, push]\njobs:\n  claims:\n    steps:\n      - name: run\n        run: bash scripts/run-with-receipt.sh fixture-lane x -- bun test test/needs-bin.test.ts\n        env:\n          GBRAIN_TEST_REQUIRE_FIXTURE_BIN: '1'\n          GBRAIN_TEST_RECEIPT_DIR: dir\n      - run: bun scripts/require-executed-tests.ts dir other-lane\n" });
    const r = stress(root, 'test/needs-bin.test.ts', '--iterations', '2');
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain('zero tests executed');
  });

  test('a job that runs the file without run-with-receipt does not claim it: still a zero-executed failure', () => {
    const root = tree({ 'test/needs-bin.test.ts': "import { test } from 'bun:test';\nif (process.env.GBRAIN_TEST_REQUIRE_FIXTURE_BIN === '1') throw new Error('missing');\ntest.skipIf(true)('needs a binary', () => {});\n", '.github/workflows/claims.yml': "on: [pull_request, push]\njobs:\n  claims:\n    steps:\n      - name: run\n        run: bun test test/needs-bin.test.ts\n        env:\n          GBRAIN_TEST_REQUIRE_FIXTURE_BIN: '1'\n          GBRAIN_TEST_RECEIPT_DIR: dir\n      - run: bun scripts/require-executed-tests.ts dir fixture-lane\n" });
    const r = stress(root, 'test/needs-bin.test.ts', '--iterations', '2');
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain('zero tests executed');
  });

  test('a job that runs the file through its receipt lane with the variable set and checks that lane claims it', () => {
    const root = tree({ 'test/needs-bin.test.ts': "import { test } from 'bun:test';\nif (process.env.GBRAIN_TEST_REQUIRE_FIXTURE_BIN === '1') throw new Error('missing');\ntest.skipIf(true)('needs a binary', () => {});\n", '.github/workflows/claims.yml': "on: [pull_request, push]\njobs:\n  claims:\n    steps:\n      - name: run\n        run: bash scripts/run-with-receipt.sh fixture-lane x -- bun test test/needs-bin.test.ts\n        env:\n          GBRAIN_TEST_REQUIRE_FIXTURE_BIN: '1'\n          GBRAIN_TEST_RECEIPT_DIR: dir\n      - run: bun scripts/require-executed-tests.ts dir fixture-lane\n" });
    const r = stress(root, 'test/needs-bin.test.ts', '--iterations', '2');
    expect(r.code, r.out).toBe(0);
    expect(r.manifest.files[0]).toMatchObject({ status: 'not-stressed' });
  });

  const NEEDS_BIN = "import { test } from 'bun:test';\nif (process.env.GBRAIN_TEST_REQUIRE_FIXTURE_BIN === '1') throw new Error('missing');\ntest.skipIf(true)('needs a binary', () => {});\n";
  const claimsWorkflow = (o: { jobIf?: string; runIf?: string; checkIf?: string }) => `on: [pull_request, push]\njobs:\n  claims:\n${o.jobIf ? `    if: ${o.jobIf}\n` : ''}    steps:\n      - name: run\n${o.runIf ? `        if: ${o.runIf}\n` : ''}        run: bash scripts/run-with-receipt.sh fixture-lane x -- bun test test/needs-bin.test.ts\n        env:\n          GBRAIN_TEST_REQUIRE_FIXTURE_BIN: '1'\n          GBRAIN_TEST_RECEIPT_DIR: dir\n      - ${o.checkIf ? `if: ${o.checkIf}\n        ` : ''}run: bun scripts/require-executed-tests.ts dir fixture-lane\n`;

  for (const [what, transform] of [
    ['missing automatic trigger', (w: string) => w.replace('on: [pull_request, push]\n', '')],
    ['dispatch-only workflow', (w: string) => w.replace('on: [pull_request, push]', 'on: [workflow_dispatch]')],
    ['nonmatching pull request paths', (w: string) => w.replace('on: [pull_request, push]', "on: {pull_request: {paths: ['other/**']}}")],
    ['excluded path', (w: string) => w.replace('on: [pull_request, push]', "on: {pull_request: {paths: ['test/**', '!test/needs-bin.test.ts']}}")],
    ['ignored path', (w: string) => w.replace('on: [pull_request, push]', "on: {push: {paths-ignore: ['test/**']}}")],
    ['substring filename', (w: string) => w.replace('bun test test/needs-bin.test.ts', 'bun test test/needs-bin.test.ts.disabled')],
    ['missing receipt directory', (w: string) => w.replace('          GBRAIN_TEST_RECEIPT_DIR: dir\n', '')],
  ] as const) {
    test(`a receipt lane with ${what} cannot claim skipped tests`, () => {
      const root = tree({ 'test/needs-bin.test.ts': NEEDS_BIN, '.github/workflows/claims.yml': transform(claimsWorkflow({})) });
      const r = stress(root, 'test/needs-bin.test.ts', '--iterations', '1');
      expect(r.code, r.out).toBe(1);
      expect(r.out).toContain('zero tests executed');
    });
  }

  test('a set secret cannot explain skipped tests', () => {
    const root = tree({ 'test/set-key.test.ts': "import { test } from 'bun:test'; void process.env.PATH_TOKEN; test.skip('skipped', () => {});" });
    const r = spawnSync(process.execPath, ['--no-env-file', RUNNER, 'test/set-key.test.ts', '--iterations', '1', '--out', join(root, 'out')], {
      cwd: root, encoding: 'utf8', env: { ...process.env, GBRAIN_STRESS_ROOT: root, PATH_TOKEN: 'fixture' },
    });
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(1);
  });

  for (const [what, opts] of [
    ['an if: on the receipt step that is never true', { runIf: 'false' }],
    ['an if: on the receipt step that is false on pull requests', { runIf: "github.event_name == 'workflow_dispatch'" }],
    ['a wrapped if: on the receipt step', { runIf: "${{ inputs.extra == 'yes' }}" }],
    ['an if: on the require-executed step that only runs on failure', { checkIf: 'failure()' }],
    ['a constant-false if: on the require-executed step', { checkIf: '${{ false }}' }],
    ['a constant-false if: on the job', { jobIf: 'false' }],
    ['failure or cancellation', { jobIf: 'failure() || cancelled()' }],
    ['two false alternatives', { jobIf: 'false || false' }],
    ['separately parenthesized clauses', { jobIf: '(failure()) && (true)' }],
    ['nested parentheses', { jobIf: '((false))' }],
    ['mixed-case false', { jobIf: 'False' }],
    ['uppercase failure', { jobIf: 'FAILURE()' }],
    ['a nested false disjunction', { jobIf: '(failure() || cancelled()) && true' }],
    ['a constant-false if: on the job with a trailing comment', { jobIf: 'false # disabled' }],
    ['a constant-false if: on the job written as a block scalar', { jobIf: '|\n      false' }],
    ['a constant-false if: on the receipt step written as a block scalar', { runIf: '>-\n          false' }],
    ['a job if: that is never true on a normal run', { jobIf: '${{ !always() }}' }],
    ['a job if: that runs only on cancellation', { jobIf: 'cancelled()' }],
    ['a job if: that also needs an earlier failure', { jobIf: "${{ failure() && github.event_name == 'push' }}" }],
  ] as const) {
    test(`a receipt lane disabled by ${what} does not claim the file: still a zero-executed failure`, () => {
      const root = tree({ 'test/needs-bin.test.ts': NEEDS_BIN, '.github/workflows/claims.yml': claimsWorkflow(opts) });
      const r = stress(root, 'test/needs-bin.test.ts', '--iterations', '2');
      expect(r.code, r.out).toBe(1);
      expect(r.out).toContain('zero tests executed');
    });
  }

  for (const [what, opts] of [
    ['mixed-case nested true conditions', { runIf: '((TRUE))', checkIf: 'SUCCESS()' }],
    ['one viable alternative', { jobIf: "failure() || github.event_name == 'push'" }],
    ['always-true step conditions', { runIf: 'always()', checkIf: '${{ !cancelled() }}' }],
    ['a job gated off only for nightly runs', { jobIf: "github.event_name != 'schedule'" }],
    ['commented and block-scalar always-true step conditions', { runIf: 'always() # keep the receipt', checkIf: '>-\n          ${{ success() }}' }],
  ] as const) {
    test(`a receipt lane with ${what} still claims the file`, () => {
      const root = tree({ 'test/needs-bin.test.ts': NEEDS_BIN, '.github/workflows/claims.yml': claimsWorkflow(opts) });
      const r = stress(root, 'test/needs-bin.test.ts', '--iterations', '2');
      expect(r.code, r.out).toBe(0);
      expect(r.manifest.files[0]).toMatchObject({ status: 'not-stressed', reason: expect.stringContaining('.github/workflows/claims.yml supplies the prerequisite') });
    });
  }

  const RUN_STEP = "      - name: run\n        run: bash scripts/run-with-receipt.sh fixture-lane x -- bun test test/needs-bin.test.ts\n        env:\n          GBRAIN_TEST_REQUIRE_FIXTURE_BIN: '1'\n          GBRAIN_TEST_RECEIPT_DIR: dir\n";
  const CHECK_STEP = '      - run: bun scripts/require-executed-tests.ts dir fixture-lane\n';
  for (const [what, wf] of [
    ['a require-executed step whose failure is ignored', `on: [pull_request, push]\njobs:\n  claims:\n    steps:\n${RUN_STEP}${CHECK_STEP}        continue-on-error: true\n`],
    ['a receipt step whose failure is ignored', `on: [pull_request, push]\njobs:\n  claims:\n    steps:\n${RUN_STEP}        continue-on-error: \${{ true }}\n${CHECK_STEP}`],
    ['a job whose failure is ignored', `on: [pull_request, push]\njobs:\n  claims:\n    continue-on-error: true\n    steps:\n${RUN_STEP}${CHECK_STEP}`],
  ] as const) {
    test(`a receipt lane with ${what} does not claim the file: still a zero-executed failure`, () => {
      const root = tree({ 'test/needs-bin.test.ts': NEEDS_BIN, '.github/workflows/claims.yml': wf });
      const r = stress(root, 'test/needs-bin.test.ts', '--iterations', '1');
      expect(r.code, r.out).toBe(1);
      expect(r.out).toContain('zero tests executed');
    });
  }

  for (const [what, wf] of [
    ['a receipt step switched off with a quoted if: key', `on: [pull_request, push]\njobs:\n  claims:\n    steps:\n${RUN_STEP.replace('      - name: run\n', '      - name: run\n        "if": false\n')}${CHECK_STEP}`],
    ['a job switched off with a quoted if: key', `on: [pull_request, push]\njobs:\n  claims:\n    'if': false\n    steps:\n${RUN_STEP}${CHECK_STEP}`],
    ['a trailing comment naming the check', `on: [pull_request, push]\njobs:\n  claims:\n    steps:\n${RUN_STEP}${CHECK_STEP.replace('run: bun', 'run: "echo ok # bun').replace('fixture-lane\n', 'fixture-lane"\n')}`],
    ['a trailing comment naming the receipt command', `on: [pull_request, push]\njobs:\n  claims:\n    steps:\n${RUN_STEP.replace('run: bash', 'run: "echo ok # bash').replace('test/needs-bin.test.ts\n', 'test/needs-bin.test.ts"\n')}${CHECK_STEP}`],
    ['an ignored check failure in the shell', `on: [pull_request, push]\njobs:\n  claims:\n    steps:\n${RUN_STEP}${CHECK_STEP.replace('fixture-lane\n', 'fixture-lane || true\n')}`],
    ['an ignored receipt failure in the shell', `on: [pull_request, push]\njobs:\n  claims:\n    steps:\n${RUN_STEP.replace('test/needs-bin.test.ts\n', 'test/needs-bin.test.ts || true\n')}${CHECK_STEP}`],
    ['a require-executed check that runs before the receipt step', `on: [pull_request, push]\njobs:\n  claims:\n    steps:\n${CHECK_STEP}${RUN_STEP}`],
    ['a require-executed check commented out inside its run block', `on: [pull_request, push]\njobs:\n  claims:\n    steps:\n${RUN_STEP}      - run: |\n          # bun scripts/require-executed-tests.ts dir fixture-lane\n          echo off\n`],
    ['a job variable that the receipt step sets back to 0', `on: [pull_request, push]\njobs:\n  claims:\n    env:\n      GBRAIN_TEST_REQUIRE_FIXTURE_BIN: '1'\n      GBRAIN_TEST_RECEIPT_DIR: dir\n    steps:\n${RUN_STEP.replace("FIXTURE_BIN: '1'", "FIXTURE_BIN: '0'")}${CHECK_STEP}`],
    ['a variable padded with spaces, which the test does not read as 1', `on: [pull_request, push]\njobs:\n  claims:\n    steps:\n${RUN_STEP.replace("FIXTURE_BIN: '1'", "FIXTURE_BIN: ' 1 '")}${CHECK_STEP}`],
    ['a receipt command commented out inside its run block', `on: [pull_request, push]\njobs:\n  claims:\n    steps:\n${RUN_STEP.replace('        run: bash', '        run: |\n          # bash').replace(' bun test test/needs-bin.test.ts\n', ' bun test test/needs-bin.test.ts\n          echo off\n')}${CHECK_STEP}`],
  ] as const) {
    test(`a receipt lane with ${what} does not claim the file: still a zero-executed failure`, () => {
      const root = tree({ 'test/needs-bin.test.ts': NEEDS_BIN, '.github/workflows/claims.yml': wf });
      const r = stress(root, 'test/needs-bin.test.ts', '--iterations', '1');
      expect(r.code, r.out).toBe(1);
      expect(r.out).toContain('zero tests executed');
    });
  }

  test('a variable set on the job, not on the receipt step, still claims the file', () => {
    const wf = `on: [pull_request, push]\njobs:\n  claims:\n    env:\n      GBRAIN_TEST_REQUIRE_FIXTURE_BIN: '1'\n      GBRAIN_TEST_RECEIPT_DIR: dir\n    steps:\n${RUN_STEP.replace("        env:\n          GBRAIN_TEST_REQUIRE_FIXTURE_BIN: '1'\n          GBRAIN_TEST_RECEIPT_DIR: dir\n", '')}${CHECK_STEP}`;
    const root = tree({ 'test/needs-bin.test.ts': NEEDS_BIN, '.github/workflows/claims.yml': wf });
    const r = stress(root, 'test/needs-bin.test.ts', '--iterations', '1');
    expect(r.code, r.out).toBe(0);
    expect(r.manifest.files[0]).toMatchObject({ status: 'not-stressed' });
  });

  test('a switched-off receipt step for the file does not hide a later one that runs', () => {
    const wf = `on: [pull_request, push]\njobs:\n  claims:\n    steps:\n${RUN_STEP.replace('      - name: run\n', '      - name: run\n        if: false\n')}${RUN_STEP}${CHECK_STEP}`;
    const root = tree({ 'test/needs-bin.test.ts': NEEDS_BIN, '.github/workflows/claims.yml': wf });
    const r = stress(root, 'test/needs-bin.test.ts', '--iterations', '1');
    expect(r.code, r.out).toBe(0);
    expect(r.manifest.files[0]).toMatchObject({ status: 'not-stressed', reason: expect.stringContaining('.github/workflows/claims.yml supplies the prerequisite') });
  });

  test('a nested list item inside the receipt step does not split the step away from its env', () => {
    const wf = "on: [pull_request, push]\njobs:\n  claims:\n    steps:\n      - name: run\n        run: |\n          bash scripts/run-with-receipt.sh fixture-lane x -- bun test test/needs-bin.test.ts\n        with:\n          paths:\n            - a\n        env:\n          GBRAIN_TEST_REQUIRE_FIXTURE_BIN: '1'\n          GBRAIN_TEST_RECEIPT_DIR: dir\n      - run: bun scripts/require-executed-tests.ts dir fixture-lane\n";
    const root = tree({ 'test/needs-bin.test.ts': NEEDS_BIN, '.github/workflows/claims.yml': wf });
    const r = stress(root, 'test/needs-bin.test.ts', '--iterations', '2');
    expect(r.code, r.out).toBe(0);
    expect(r.manifest.files[0]).toMatchObject({ status: 'not-stressed' });
  });

  test('test/e2e/pgbouncer-teardown.test.ts is pooler-owned in this repository', async () => {
    const reason = await withEnv({ GBRAIN_PGBOUNCER_URL: undefined }, () => skipReason('test/e2e/pgbouncer-teardown.test.ts'));
    expect(reason).toContain('PgBouncer fixture');
  });

  test('a file that skips without an external Supavisor URL no CI job holds is not stressed', () => {
    const root = tree({ 'test/supavisor.test.ts': "import { test } from 'bun:test';\nconst url = process.env.GBRAIN_SUPAVISOR_URL;\ntest.skipIf(!url)('through supavisor', () => {});\n" });
    const r = stress(root, 'test/supavisor.test.ts', '--iterations', '2');
    expect(r.code, r.out).toBe(0);
    expect(r.manifest.files[0]).toMatchObject({ status: 'not-stressed', reason: expect.stringContaining('GBRAIN_SUPAVISOR_URL (a credentialed external service no CI job holds)') });
  });

  test('a test that ran in the first iteration and skips later is an unexpected skip', () => {
    const root = tree({ 'test/vanish.test.ts': "import { test } from 'bun:test';\nif (Number(process.env.GBRAIN_TEST_SEED) % 2 === 1) test('sometimes', () => {});\ntest('always', () => {});\n" });
    const r = stress(root, 'test/vanish.test.ts', '--iterations', '2', '--seed', '1');
    expect(r.code, r.out).toBe(1);
    expect(r.manifest.failures[0]).toMatchObject({ iteration: 2, signature: 'unexpected skip' });
    expect(r.manifest.files[0].iterations[1].missing).toEqual(['sometimes']);
  });

  test('an E2E file without --postgres is listed as not stressed with the next step', () => {
    const root = tree({ 'test/e2e/x.test.ts': "import { test } from 'bun:test';\ntest('x', () => {});\n" });
    const r = stress(root, 'test/e2e/x.test.ts', '--iterations', '1');
    expect(r.code, r.out).toBe(0);
    expect(r.manifest.not_stressed[0].reason).toContain('re-run with --postgres');
  });
});

describe('arguments, reports and signatures', () => {
  test('flags are validated before anything runs', () => {
    expect(parseArgs(['test/a.test.ts', '--iterations', '0'])).toBe('--iterations must be a positive integer');
    expect(parseArgs(['../etc/passwd'])).toContain('not a repo-relative test file');
    expect(parseArgs(['--base', '$(id)'])).toContain('--base/--head must be');
    expect(parseArgs(['--work', '[{"file":"test/a.test.ts","first":0,"count":1}]'])).toContain('--work must be');
    expect(parseArgs(['--work', '[{"file":"test/../x.test.ts","first":1,"count":1}]'])).toContain('--work must be');
    expect(parseArgs(['--bogus'])).toBe('unknown flag --bogus');
    expect(parseArgs(['test/a.test.ts', '--postgres', '--seed', '9'])).toMatchObject({ files: ['test/a.test.ts'], postgres: true, seed: 9, iterations: 10, base: 'origin/master' });
  });

  test('failure messages come out of the JUnit report in order', () => {
    const xml = '<?xml version="1.0"?><testsuites tests="2"><testsuite name="a.test.ts" file="a.test.ts" tests="2"><testcase name="ok"/><testcase name="bad"><failure type="AssertionError" message="expect(received).toBe(expected)&#10;&#10;Expected: 7&#10;Received: 6&#10;">x</failure></testcase></testsuite></testsuites>';
    const r = readReport(xml);
    expect(r.cases.map(c => [c.test, c.status])).toEqual([['ok', 'pass'], ['bad', 'fail']]);
    expect(r.messages).toEqual(['expect(received).toBe(expected)\n\nExpected: 7\nReceived: 6\n']);
  });

  test('signatures mask numbers, temp paths and UUIDs', () => {
    expect(failureSignature('ENOENT: /tmp/gbrain-x123/a.md at line 42 id 0f8fad5b-d9cb-469f-a165-70867728950e')).toBe('ENOENT: <tmp> at line N id <uuid>');
  });
});
