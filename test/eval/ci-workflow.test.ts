import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const workflow = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));

function runLines(): string[] {
  return [...workflow.matchAll(/^\s+run: (.+)$/gm)].map(m => m[1]);
}

describe('CI workflow gates (audit C5 to C8)', () => {
  test('tsc gates run unfiltered, so dependency diagnostics fail too', () => {
    expect(runLines()).toContain('bun run typecheck');
    expect(pkg.scripts.typecheck).toBe('NODE_OPTIONS=--max-old-space-size=8192 tsc --noEmit && tsc --noEmit -p tsconfig.scripts.json');
    expect(workflow).not.toContain('node_modules/');
    expect(workflow).not.toMatch(/tsc[^\n]*\|/);
  });

  test('every step fails on its own exit code', () => {
    const save = /\n {8}uses: actions\/cache\/save@\S+ # v4\.3\.0\n {8}continue-on-error: true\n {8}timeout-minutes: 5\n/g;
    const pack = /\n {6}- id: harness-pack\n {8}uses: actions\/cache\/restore@\S+ # v4\.3\.0\n {8}continue-on-error: true\n {8}timeout-minutes: 2\n {8}with:\n {10}path: \.harness\/packs\n(?: {10}.*\n)+\n {6}- if: steps\.harness-pack\.outcome == 'failure'\n {8}name: Drop a partly restored harness pack\n {8}run: rm -rf \.harness\/packs\n/g;
    expect([...workflow.matchAll(pack)]).toHaveLength(1);
    expect([...workflow.matchAll(save)]).toHaveLength(1);
    expect(workflow).toContain("      - if: steps.harness-pack.outcome == 'success' && steps.harness-pack.outputs.cache-hit != 'true'\n        uses: actions/cache/save@");
    expect(workflow.replace(pack, '\n').replace(save, '\n')).not.toContain('continue-on-error');
    for (const line of runLines()) {
      expect(line).not.toMatch(/\|\|\s*(true|:)/);
      expect(line).not.toMatch(/\|(?!\|)/);
    }
  });

  test('the offline BrainBench tier runs through all.ts in three shards, each under the 900 s bound, so gated categories fail CI', () => {
    expect(runLines()).toContain('BRAINBENCH_ALLOW_SKIP=1 BRAINBENCH_BOUND_S=900 timeout 900 bun run eval:brainbench --shard ${{ matrix.shard }}/3');
    const job = workflow.slice(workflow.indexOf('\n  brainbench:'));
    expect(job).toMatch(/^\n  brainbench:\n(?:.*\n)*?\s+shard: \[1, 2, 3\]/);
    expect(pkg.scripts['eval:brainbench']).toBe('bun eval/runner/all.ts --tier offline');
  });

  test('the person-isolation ci profile runs keyless on Postgres pinned by digest, and its reports are never uploaded', () => {
    expect(runLines()).toContain('env -i PATH="$PATH" HOME="$HOME" PI_PG_URL=postgres://postgres@127.0.0.1:55432/postgres timeout 1500 bun eval/runner/person-isolation-fuzz.ts --profile ci --cells mcp-dispatch-postgres,http-postgres --output "$RUNNER_TEMP/person-isolation-postgres"');
    const start = workflow.indexOf('\n  person-isolation-postgres:');
    const end = workflow.slice(start + 1).search(/\n  [a-z-]+:\n/);
    const job = workflow.slice(start, start + 1 + end);
    expect(job).toMatch(/\n {8}image: pgvector\/pgvector@sha256:[0-9a-f]{64}\n/);
    expect(job).not.toContain('upload-artifact@');
    expect(workflow).not.toMatch(/path: eval\/reports\/?\n/);
    expect(workflow.split('            eval/reports/\n            !eval/reports/person-isolation-fuzz/\n')).toHaveLength(3);
  });

  test('colocated eval/ unit tests, Python tests and validators all run', () => {
    expect(workflow).toContain('bun scripts/test-shards.ts --job=${{ matrix.shard }}/${{ strategy.job-total }} --junit-dir="$RUNNER_TEMP/tested-files" test/eval/ eval/');
    expect(readFileSync(new URL('../../scripts/test-shards.ts', import.meta.url), 'utf8')).toContain("'--timings=test/timings.json'");
    for (const line of runLines()) expect(line).not.toContain('--parallel');
    expect(workflow).toContain('python3 test/retrieval_refresh_orchestrator_test.py');
    expect(runLines()).toContain('bun run validate');
    for (const check of ['verify-published-longmemeval.py', 'verify-documentation-refresh.py', 'check-links.py', 'eval:query:validate', 'validate-data.ts']) {
      expect(pkg.scripts.validate).toContain(check);
    }
    expect(pkg.scripts['test:unit']).toBe('bun scripts/test-shards.ts');
    expect(pkg.scripts.test).toContain('scripts/test-shards.ts');
    expect(pkg.scripts.test).toContain('test:py');
    expect(pkg.scripts.test).toContain('validate');
  });

  test('every job has a timeout and the suite is sharded', () => {
    const jobs = workflow.slice(workflow.indexOf('\njobs:')).split(/^  (?=\w[\w-]*:\n)/m).slice(1);
    expect(jobs.length).toBeGreaterThanOrEqual(2);
    for (const job of jobs) expect(job).toMatch(/timeout-minutes: \d+/);
    expect(workflow).toMatch(/shard: \[1, 2, 3, 4, 5, 6\]/);
  });

  test('the Bun version CI installs supports --shard', () => {
    const version = /bun-version: (\d+)\.(\d+)\.(\d+)/.exec(workflow)!.slice(1).map(Number);
    expect(version[0] * 1e6 + version[1] * 1e3 + version[2]).toBeGreaterThanOrEqual(1_003_014);
  });

  test('every job installs the Bun version package.json requires', () => {
    const versions = [...workflow.matchAll(/bun-version: (\S+)/g)].map(m => m[1]);
    expect(versions.length).toBeGreaterThan(0);
    expect(pkg.engines.bun).toMatch(/^>=\d+\.\d+\.\d+$/);
    expect([...new Set(versions)]).toEqual([pkg.engines.bun.replace(/^>=/, '')]);
  });
});

// Value: protects=the one check the main branch's ruleset requires; fails_when=a job the merge waits on can fail, be cancelled or be skipped while merge-gate passes or is skipped, which GitHub reads as passing; seam=ci.yml and .gstack/ship-policy.json as text, keyless; no_claim=how GitHub evaluates the expressions at run time
describe('merge gate', () => {
  const gate = workflow.slice(workflow.indexOf('\n  merge-gate:'), workflow.indexOf('\n  # The head-to-head scoreboard'));
  const needs = (job: string) => /needs: \[([^\]]*)\]/.exec(workflow.slice(workflow.indexOf(`\n  ${job}:`)))![1]!.split(',').map(s => s.trim());

  test('runs even when a needed job fails, and fails on any result but success', () => {
    expect(gate).toMatch(/^\n  merge-gate:\n    if: always\(\)\n/);
    expect(gate).toContain("if: always() && (contains(needs.*.result, 'failure') || contains(needs.*.result, 'cancelled') || contains(needs.*.result, 'skipped'))");
    expect(gate).toContain('run: exit 1');
  });

  test('needs every check the merge waits on and every job tested-tree needs', () => {
    const policy = JSON.parse(readFileSync(new URL('../../.gstack/ship-policy.json', import.meta.url), 'utf8'));
    const gateNeeds = needs('merge-gate');
    for (const check of policy.changelog_fragments.required_checks as string[]) expect(gateNeeds).toContain(check.replace(/ \(\d+\)$/, ''));
    for (const job of needs('tested-tree')) expect(gateNeeds).toContain(job);
    expect(gateNeeds).toEqual(expect.arrayContaining(['brainbench', 'person-isolation-postgres']));
  });

  const steps = () => [...workflow.matchAll(/\n( +)- name: ([^\n]*)\n((?:\1  [^\n]*\n)*)/g)].map(m => ({ name: m[2]!, body: m[3]! }));

  test('every apt step has its own timeout, so a stalled mirror fails the step instead of the job', () => {
    expect(steps().some(s => s.name === 'Install ripgrep (pinned release binary)')).toBe(true);
    for (const step of steps().filter(s => /apt(-get)?\b/.test(s.body))) expect(step.body).toMatch(/timeout-minutes: \d+/);
  });

  test('ripgrep comes from its pinned GitHub release, checked by sha256, never from apt', () => {
    for (const line of workflow.split('\n').filter(l => !/^\s*#/.test(l))) expect(line).not.toMatch(/apt(-get)?.*\bripgrep\b/);
    const rg = steps().filter(s => /ripgrep/i.test(s.name));
    expect(rg).toHaveLength(1);
    const step = rg[0]!.body;
    expect(step).not.toMatch(/\bapt/);
    expect(step).toMatch(/timeout-minutes: \d+/);
    expect(step).toMatch(/\n +RG_VERSION: \d+\.\d+\.\d+\n/);
    expect(step).toMatch(/\n +RG_SHA256: [0-9a-f]{64}\n/);
    expect(step).toContain('curl -fsSL --retry 3 -o "$RUNNER_TEMP/rg.tar.gz" "https://github.com/BurntSushi/ripgrep/releases/download/$RG_VERSION/');
    expect(step).toContain('&& sha256sum --check --strict "$RUNNER_TEMP/rg.sha256" && tar -xzf');
    expect(step).not.toContain('||');
  });

  test('no job is path-filtered, so every pull request reports the gate', () => {
    expect(workflow).toMatch(/^on:\n  pull_request:\n  push:\n/m);
    expect(workflow).not.toMatch(/paths(-ignore)?:/);
  });
});

// Value: protects=CI's download size and the files its checks can read; fails_when=a job goes back to a full checkout or a whole-.git cache, reads files before the sparse set is applied, or the added-file guard stops gating the merge; seam=ci.yml as text, keyless; no_claim=how long GitHub takes to serve the checkout
describe('sparse blobless checkout and the added-file guard', () => {
  const jobs = Object.fromEntries(workflow.slice(workflow.indexOf('\njobs:')).split(/^  (?=\w[\w-]*:\n)/m).slice(1).map(j => [j.slice(0, j.indexOf(':')), j]));
  const sparse = [
    '      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4',
    '        with:',
    '          filter: blob:none',
    '          fetch-depth: 0',
    '          sparse-checkout: scripts',
    '',
    '      - uses: oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2',
    '        with:',
    '          bun-version: 1.4.4',
    '',
    '      - name: Check out the files CI reads (scripts/ci-sparse-checkout.ts)',
    '        run: bun scripts/ci-sparse-checkout.ts apply',
    '',
  ].join('\n');

  test('every job that reads the tree checks out the sparse set first, with full history and no file contents', () => {
    for (const name of ['checks', 'brainbench', 'person-isolation-postgres', 'tests', 'scoreboard', 'harness']) {
      const job = jobs[name]!;
      expect(job).toContain(`    steps:\n${sparse}`);
      expect(job.split('actions/checkout@')).toHaveLength(2);
    }
    expect(jobs['prereg-order']).toContain(`    steps:\n${sparse.replace('ci-sparse-checkout.ts apply\n', 'ci-sparse-checkout.ts apply --prereg-results\n')}`);
  });

  test('no job caches .git, and only receipt-secrets checks out the whole tree', () => {
    expect(workflow).not.toMatch(/path: \.git\b/);
    expect(workflow).not.toContain('git-objects-');
    expect(jobs['git-cache']).toBeUndefined();
    const full = Object.entries(jobs).filter(([, j]) => /actions\/checkout@\S+ # v4\n(?! {8}with:)/.test(j)).map(([name]) => name);
    expect(full).toEqual(['receipt-secrets']);
    expect(jobs['receipt-secrets']).toContain('run: bash scripts/scan-receipts.sh');
    expect(jobs['receipt-secrets']).toContain('run: bun scripts/check-comparator-name.ts');
    expect(jobs['receipt-secrets']).toContain('run: bun eval/runner/name-guard.ts');
    expect(readFileSync(new URL('./name-guard.test.ts', import.meta.url), 'utf8')).toContain('test.skipIf(SPARSE)(');
    expect(jobs['receipt-secrets']).toContain('run: bun test test/eval/receipt-machine-paths.test.ts');
    expect(readFileSync(new URL('./receipt-machine-paths.test.ts', import.meta.url), 'utf8')).toContain("describe.skipIf(SPARSE)('committed receipts'");
  });

  test('the added-file guard runs on the merge commit against its first parent and gates the merge', () => {
    const job = jobs['added-files']!;
    expect(job).toContain('          filter: blob:none\n          fetch-depth: 0\n          sparse-checkout: |\n            scripts\n            eval/runner\n');
    const imports = [...readFileSync(new URL('../../scripts/check-added-files.ts', import.meta.url), 'utf8').matchAll(/^import .* from '(\.[^']+)';$/gm)].map(m => m[1]);
    expect(imports).toEqual(['../eval/runner/git-blobs.ts']);
    expect(job).toContain("BEFORE: ${{ github.event_name == 'push' && github.event.before != '0000000000000000000000000000000000000000' && github.event.before || '' }}");
    expect(job).toContain('run: bun scripts/check-added-files.ts --base "${BEFORE:-HEAD^1}" --head HEAD');
    const needs = /needs: \[([^\]]*)\]/.exec(jobs['merge-gate']!)![1]!.split(',').map(s => s.trim());
    expect(needs).toContain('added-files');
  });
});

describe('link check (docs audit B12)', () => {
  test('a weekly job fetches external links as well as local ones', () => {
    const links = readFileSync(new URL('../../.github/workflows/links.yml', import.meta.url), 'utf8');
    expect(links).toMatch(/schedule:/);
    expect(links).toContain('run: python3 scripts/check-links.py --external');
    expect(links).toMatch(/timeout-minutes: \d+/);
  });
});

describe('test-shards jobs', () => {
  test('six jobs of two processes run each of the 12 shards exactly once', async () => {
    const { jobShards } = await import('../../scripts/test-shards.ts');
    const all12 = [1, 2, 3, 4, 5, 6].flatMap(k => { const { shards, of } = jobShards(k, 6, 2); expect(of).toBe(12); return shards; });
    expect(all12.sort((a, b) => a - b)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
    const all24 = [1, 2, 3, 4, 5, 6].flatMap(k => { const { shards, of } = jobShards(k, 6, 4); expect(of).toBe(24); return shards; });
    expect(all24.sort((a, b) => a - b)).toEqual(Array.from({ length: 24 }, (_, i) => i + 1));
    expect(jobShards(1, 1, 4)).toEqual({ shards: [1, 2, 3, 4], of: 4 });
    expect(() => jobShards(7, 6, 2)).toThrow();
    expect(() => jobShards(1, 6, 0)).toThrow();
  });

  test('every CI job runs on free ubuntu-latest with cancel-in-progress, and tests run two processes per job across six shards', () => {
    const runners = [...workflow.matchAll(/^\s+runs-on:\s*(\S+)$/gm)].map(m => m[1]);
    expect(runners.length).toBe(11);
    expect([...new Set(runners)]).toEqual(['ubuntu-latest']);
    expect(workflow).toContain('cancel-in-progress: true');
    const job = workflow.slice(workflow.indexOf('\n  tests:'), workflow.indexOf('\n  tested-tree:'));
    expect(job).toContain("TEST_SHARDS: '2'");
    expect(job).toContain('timeout-minutes: 20');
    expect(job).toContain('runs-on: ubuntu-latest');
    expect(job).toContain('shard: [1, 2, 3, 4, 5, 6]');
  });
});

describe('test-shards summary', () => {
  test('sums every shard and names failing shards', async () => {
    const { summarize } = await import('../../scripts/test-shards.ts');
    const summary = summarize([
      { shard: 1, code: 0, output: '(pass) a\n 10 pass\n 1 skip\n 0 fail\n' },
      { shard: 2, code: 1, output: '(fail) b\n 4 pass\n 2 fail\n' },
      { shard: 3, code: 1, output: 'worker crashed before printing a summary' },
    ]);
    expect(summary).toEqual({ pass: 14, fail: 2, skip: 1, failedShards: [2, 3] });
  });
});
