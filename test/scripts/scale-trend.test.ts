/**
 * scripts/scale/trend.ts decides two things the scale-tier workflow acts on:
 * whether the report-only ceilings may be enforced ("ceilings stable") and
 * which brain sizes the nightly run uses (10k + 20k until the import-rate gate
 * passes at 20k five nights in a row, then 50k). Both read only the reports.
 */
import { expect, test } from 'bun:test';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load as loadYaml } from 'js-yaml';
import { assessCeilings, nightlyTiers, type TrendReport, type TrendRun } from '../../scripts/scale/trend.ts';

const report = (engine: string, pages: number, search: number, health: number, rate: 'pass' | 'fail' = 'pass'): TrendReport => ({
  engine, pages,
  ops: [{ op: 'search (MCP path, remote)', p50_ms: search }, { op: 'get_health', p50_ms: health }],
  gates: [{ gate: 'import_rate', status: rate }],
});
const runs = (n: number, make: (i: number) => TrendReport[]): TrendRun[] => Array.from({ length: n }, (_, i) => ({ id: String(100 - i), reports: make(i) }));

test('five steady nights under every ceiling read "ceilings stable"', () => {
  const verdict = assessCeilings(runs(5, i => [report('pglite', 10_000, 200 + i, 400), report('postgres', 10_000, 100, 300 + i)]));
  expect(verdict.stable).toBe(true);
  expect(verdict.lines.at(-1)).toContain('ceilings stable');
  expect(verdict.lines.at(-1)).toContain('GBRAIN_SCALE_ENFORCE_CEILINGS=1');
});

test('fewer than five nights, one night over a ceiling, or a noisy metric is not stable', () => {
  expect(assessCeilings(runs(4, () => [report('pglite', 10_000, 200, 400)])).stable).toBe(false);
  const over = assessCeilings(runs(5, i => [report('pglite', 10_000, i === 2 ? 501 : 200, 400)]));
  expect(over.stable).toBe(false);
  expect(over.lines.find(l => l.includes('search (MCP path, remote)'))).toContain('1 over');
  const noisy = assessCeilings(runs(5, i => [report('pglite', 10_000, [100, 400, 100, 400, 100][i]!, 400)]));
  expect(noisy.stable).toBe(false);
  expect(noisy.lines.find(l => l.includes('search (MCP path, remote)'))).toContain('not stable');
});

test('calibrated budgets in the reports are judged with the ceilings', () => {
  // Both engines report, so the budget is the only thing that can make these nights unstable.
  const steady = () => [report('pglite', 10_000, 200, 400), report('postgres', 10_000, 200, 400)];
  expect(assessCeilings(runs(5, steady)).stable).toBe(true);
  const withBudget = () => [{ ...report('pglite', 10_000, 200, 400), budgets_ms: { 'search (MCP path, remote)': 150 } }, report('postgres', 10_000, 200, 400)];
  const verdict = assessCeilings(runs(5, withBudget));
  expect(verdict.stable).toBe(false);
  expect(verdict.lines.find(l => l.startsWith('pglite:10000 search (MCP path, remote)'))).toContain('limit 150 ms; 5 over');
});

test('nightly sizes: 10k + 20k until the 20k rate gate passes five nights in a row, then 50k, sticky', () => {
  expect(nightlyTiers([]).tiers).toEqual([10_000, 20_000]);
  const passing = runs(5, () => [report('pglite', 20_000, 1, 1), report('postgres', 20_000, 1, 1)]);
  expect(nightlyTiers(passing).tiers).toEqual([50_000]);
  const oneFailed = runs(5, i => [report('pglite', 20_000, 1, 1, i === 3 ? 'fail' : 'pass'), report('postgres', 20_000, 1, 1)]);
  expect(nightlyTiers(oneFailed)).toMatchObject({ tiers: [10_000, 20_000], reason: expect.stringContaining('4 of the last 5') });
  expect(nightlyTiers(runs(1, () => [report('pglite', 50_000, 1, 1)])).tiers).toEqual([50_000]);
});

test('a 20k cell with no report (killed or cancelled) blocks promotion to 50k', () => {
  const pgliteMissing = runs(5, () => [report('postgres', 20_000, 1, 1)]);
  expect(nightlyTiers(pgliteMissing)).toMatchObject({ tiers: [10_000, 20_000], reason: expect.stringContaining('0 of the last 5') });
});

test('the nightly planner runs from the plan job\'s sparse checkout, and a planner crash fails the job', () => {
  const root = join(import.meta.dir, '../..');
  const workflow = loadYaml(readFileSync(join(root, '.github/workflows/scale-tier.yml'), 'utf8')) as {
    jobs: { plan: { steps: Array<{ id?: string; uses?: string; run?: string; with?: Record<string, string> }> } };
  };
  const steps = workflow.jobs.plan.steps;
  // Each checkout attempt (the first and the retry) must fetch the same files, or
  // the planner works after one attempt and crashes after the other.
  const lists = steps.filter(s => s.uses?.startsWith('actions/checkout@'))
    .map(s => String(s.with?.['sparse-checkout'] ?? '').split('\n').map(p => p.trim()).filter(Boolean).sort());
  expect(lists.length).toBeGreaterThan(0);
  for (const list of lists) expect(list).toEqual(lists[0]!);
  const sparse = lists[0]!;
  expect(sparse.length).toBeGreaterThan(0);
  // The schedule branch must not swallow a crash (it hid a missing-module crash for months).
  const plan = steps.find(s => s.id === 'plan')!.run!;
  expect(plan).toContain('bun scripts/scale/trend.ts --json');
  expect(plan).not.toMatch(/trend\.ts[^\n]*\|\|/);

  const tree = mkdtempSync(join(tmpdir(), 'gbrain-scale-sparse-'));
  try {
    for (const path of sparse) cpSync(join(root, path), join(tree, path), { recursive: true });
    const reports = join(tree, 'no-reports');
    mkdirSync(reports);
    const r = Bun.spawnSync([process.execPath, 'scripts/scale/trend.ts', '--json', '--dir', reports], { cwd: tree, stdout: 'pipe', stderr: 'pipe' });
    expect(r.stderr.toString()).not.toContain('Cannot find');
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout.toString()).tiers).toEqual([10_000, 20_000]);
  } finally {
    rmSync(tree, { recursive: true, force: true });
  }
});

const workflowRoot = join(import.meta.dir, '../..');
const planStep = () => {
  const workflow = loadYaml(readFileSync(join(workflowRoot, '.github/workflows/scale-tier.yml'), 'utf8')) as {
    jobs: { plan: { steps: Array<{ id?: string; run?: string; 'continue-on-error'?: unknown }> } };
  };
  return workflow.jobs.plan.steps.find(s => s.id === 'plan')!;
};

/**
 * Runs the plan step's script as the nightly would, with stub `bun` and/or `gh`
 * binaries first on PATH. Returns the exit code and what it wrote to GITHUB_OUTPUT.
 */
function runNightlyPlan(stubs: { bun?: string; gh?: string }): { exitCode: number; output: string; log: string } {
  const tree = mkdtempSync(join(tmpdir(), 'gbrain-scale-plan-'));
  try {
    const bin = join(tree, 'bin');
    mkdirSync(bin);
    for (const [name, body] of Object.entries(stubs)) {
      writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    }
    if (!stubs.bun) {
      // The real planner, from the plan job's sparse checkout of scripts/scale.
      cpSync(join(workflowRoot, 'scripts/scale'), join(tree, 'scripts/scale'), { recursive: true });
      writeFileSync(join(bin, 'bun'), `#!/usr/bin/env bash\nexec ${JSON.stringify(process.execPath)} "$@"\n`);
      chmodSync(join(bin, 'bun'), 0o755);
    }
    const output = join(tree, 'github-output');
    writeFileSync(output, '');
    const r = Bun.spawnSync(['bash', '-c', planStep().run!], {
      cwd: tree, stdout: 'pipe', stderr: 'pipe',
      // TMPDIR: the planner's download folders go inside tree and are removed with it.
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: tree, TMPDIR: tree, EVENT: 'schedule', GITHUB_OUTPUT: output, GH_TOKEN: 'stub' },
    });
    return { exitCode: r.exitCode ?? -1, output: readFileSync(output, 'utf8'), log: r.stdout.toString() + r.stderr.toString() };
  } finally {
    rmSync(tree, { recursive: true, force: true });
  }
}

test('the plan step itself may not be marked continue-on-error', () => {
  expect(planStep()['continue-on-error']).toBeUndefined();
});

test('the nightly plan writes the planner\'s sizes when the planner answers', () => {
  const r = runNightlyPlan({ bun: `echo '{"tiers":[50000]}'` });
  expect(r.exitCode).toBe(0);
  expect(r.output).toContain('pages=[50000]');
});

test('the nightly plan fails, and writes no sizes, when the planner crashes or gives no usable sizes', () => {
  // A silent fallback to 10k + 20k would drop a sticky 50k nightly for five nights.
  for (const bun of ['exit 1', 'echo "{}"', 'true', `echo '{"tiers":null}'`, `echo '{"tiers":[]}'`, `echo '{"tiers":["50000"]}'`, `echo '{"tiers":[0]}'`, 'echo not-json',
    // Below the runner's 20-page minimum, fractional, or more than one plan.
    `echo '{"tiers":[1]}'`, `echo '{"tiers":[50000.5]}'`, `echo '{"tiers":[10000,20000]}'; echo '{"tiers":[]}'`]) {
    const r = runNightlyPlan({ bun });
    expect({ bun, exitCode: r.exitCode === 0 ? 0 : 'nonzero' }).toEqual({ bun, exitCode: 'nonzero' });
    expect({ bun, output: r.output }).toEqual({ bun, output: '' });
  }
});

test('the nightly plan fails when gh cannot list the nightly runs', () => {
  const r = runNightlyPlan({ gh: 'echo "HTTP 401: Bad credentials" >&2; exit 1' });
  expect(r.exitCode).not.toBe(0);
  expect(r.output).toBe('');
  expect(r.log).toContain('Bad credentials');
});

test('trend.ts exits non-zero when it cannot read the nightly history', () => {
  const tree = mkdtempSync(join(tmpdir(), 'gbrain-scale-gh-'));
  try {
    writeFileSync(join(tree, 'gh'), '#!/usr/bin/env bash\necho "HTTP 401: Bad credentials" >&2\nexit 1\n');
    chmodSync(join(tree, 'gh'), 0o755);
    const r = Bun.spawnSync([process.execPath, join(workflowRoot, 'scripts/scale/trend.ts'), '--json'], {
      stdout: 'pipe', stderr: 'pipe', env: { ...process.env, PATH: `${tree}:${process.env.PATH}` },
    });
    expect(r.exitCode).not.toBe(0);
    expect(r.stdout.toString()).not.toContain('"tiers"');
    expect(r.stderr.toString()).toContain('Bad credentials');
    const missing = Bun.spawnSync([process.execPath, join(workflowRoot, 'scripts/scale/trend.ts'), '--json', '--dir', join(tree, 'nope')], { stdout: 'pipe', stderr: 'pipe' });
    expect(missing.exitCode).not.toBe(0);
    expect(missing.stdout.toString()).not.toContain('"tiers"');
  } finally {
    rmSync(tree, { recursive: true, force: true });
  }
});

test('ceilings are not called stable when no ceiling or budget was checked', () => {
  // 50k has no interactive ceilings (ceilingsFor(50000) is empty) and these reports carry no budgets.
  const verdict = assessCeilings(runs(5, i => [report('pglite', 50_000, 999_999, 999_999 - i)]));
  expect(verdict.stable).toBe(false);
  expect(verdict.lines.join('\n')).not.toContain('GBRAIN_SCALE_ENFORCE_CEILINGS=1');
  expect(verdict.lines.find(l => l.startsWith('pglite:50000'))).toContain('no ceiling or budget');
});

/** A stub gh: `run list` names the given runs; `run download` runs the given body. */
function trendWithGh(listJson: string, downloadBody: string): { exitCode: number; stdout: string; stderr: string } {
  const tree = mkdtempSync(join(tmpdir(), 'gbrain-scale-gh-'));
  try {
    writeFileSync(join(tree, 'gh'), `#!/usr/bin/env bash\nif [ "$2" = list ]; then echo '${listJson}'; exit 0; fi\n${downloadBody}\n`);
    chmodSync(join(tree, 'gh'), 0o755);
    // TMPDIR: the planner's download folders go inside tree and are removed with it.
    const r = Bun.spawnSync([process.execPath, join(workflowRoot, 'scripts/scale/trend.ts'), '--json'], {
      stdout: 'pipe', stderr: 'pipe', env: { ...process.env, PATH: `${tree}:${process.env.PATH}`, TMPDIR: tree },
    });
    return { exitCode: r.exitCode ?? -1, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
  } finally {
    rmSync(tree, { recursive: true, force: true });
  }
}

test('a failed artifact download fails the planner; a run with no matching artifacts counts as empty', () => {
  const failed = trendWithGh('[{"databaseId":7}]', 'echo "HTTP 502: Bad Gateway" >&2; exit 1');
  expect(failed.exitCode).not.toBe(0);
  expect(failed.stdout).not.toContain('"tiers"');
  expect(failed.stderr).toContain('Bad Gateway');
  for (const message of ['no artifact matches any of the names or patterns provided', 'no valid artifacts found to download']) {
    const empty = trendWithGh('[{"databaseId":7}]', `echo "${message}" >&2; exit 1`);
    expect({ message, exitCode: empty.exitCode }).toEqual({ message, exitCode: 0 });
    expect(JSON.parse(empty.stdout)).toMatchObject({ runs: [{ id: '7', reports: 0 }], tiers: [10_000, 20_000] });
  }
});

test('an unreadable or truncated scale report fails the planner instead of reading as absent', () => {
  const tree = mkdtempSync(join(tmpdir(), 'gbrain-scale-dir-'));
  try {
    mkdirSync(join(tree, '9', 'scale-report-pglite-50000'), { recursive: true });
    writeFileSync(join(tree, '9', 'scale-report-pglite-50000', 'report-pglite-50000-seed1.json'), '{"harness":"gbrain-scale","engine":"pglite","pa');
    writeFileSync(join(tree, '9', 'scale-report-pglite-50000', 'notes.json'), 'not a report');
    const r = Bun.spawnSync([process.execPath, join(workflowRoot, 'scripts/scale/trend.ts'), '--json', '--dir', tree], { stdout: 'pipe', stderr: 'pipe' });
    expect(r.exitCode).not.toBe(0);
    expect(r.stdout.toString()).not.toContain('"tiers"');
    expect(r.stderr.toString()).toContain('report-pglite-50000-seed1.json');
  } finally {
    rmSync(tree, { recursive: true, force: true });
  }
});

test('a night with no reports (a failed plan, a cancelled run) does not drop a promoted 50k nightly', () => {
  const promoted = runs(5, () => [report('pglite', 50_000, 1, 1), report('postgres', 50_000, 1, 1)]);
  const empty = (id: string): TrendRun => ({ id, reports: [] });
  expect(nightlyTiers([empty('200'), ...promoted]).tiers).toEqual([50_000]);
  expect(nightlyTiers([empty('201'), empty('200'), ...promoted]).tiers).toEqual([50_000]);
  // A reportless night still counts as a failed 20k night for the first promotion.
  const passing = runs(4, () => [report('pglite', 20_000, 1, 1), report('postgres', 20_000, 1, 1)]);
  expect(nightlyTiers([empty('200'), ...passing]).tiers).toEqual([10_000, 20_000]);
});

test('an engine with no reports at a size the other engine ran is not stable', () => {
  const verdict = assessCeilings(runs(5, () => [report('pglite', 10_000, 200, 400)]));
  expect(verdict.stable).toBe(false);
  expect(verdict.lines.join('\n')).not.toContain('GBRAIN_SCALE_ENFORCE_CEILINGS=1');
  expect(verdict.lines.find(l => l.startsWith('postgres:10000'))).toContain('missing from 5 of the last 5');
});

test('a null, negative or non-numeric timing or budget is not a measurement', () => {
  const nulls = (): TrendReport[] => ['pglite', 'postgres'].map(engine => ({
    engine, pages: 10_000, ops: [{ op: 'search (MCP path, remote)', p50_ms: null as unknown as number }, { op: 'get_health', p50_ms: null as unknown as number }],
  }));
  const verdict = assessCeilings(runs(5, nulls));
  expect(verdict.stable).toBe(false);
  expect(verdict.lines.join('\n')).not.toContain('GBRAIN_SCALE_ENFORCE_CEILINGS=1');
  expect(verdict.lines.find(l => l.startsWith('pglite:10000 search'))).toContain('not a usable timing');
  const negative = assessCeilings(runs(5, () => [report('pglite', 10_000, -5, 400), report('postgres', 10_000, 100, 300)]));
  expect(negative.stable).toBe(false);
  const badBudget = assessCeilings(runs(5, () => [{ ...report('pglite', 10_000, 200, 400), budgets_ms: { get_health: null as unknown as number } }, report('postgres', 10_000, 100, 300)]));
  expect(badBudget.stable).toBe(false);
  expect(badBudget.lines.join('\n')).toContain('not a usable budget');
});

test('the nightly plan refuses sizes the runner would not read as the same whole number', () => {
  // jq keeps a number's literal text: 1e400 reaches the runner as 1E+400 (Infinity), and
  // 9007199254740993 reaches it as 9007199254740992. Sizes must be plain digits within 2^53.
  for (const tiers of ['[1e400]', '[1E+20]', '[20.0]', '[9007199254740993]']) {
    const r = runNightlyPlan({ bun: `echo '{"tiers":${tiers}}'` });
    expect({ tiers, exitCode: r.exitCode === 0 ? 0 : 'nonzero' }).toEqual({ tiers, exitCode: 'nonzero' });
    expect({ tiers, output: r.output }).toEqual({ tiers, output: '' });
  }
  expect(runNightlyPlan({ bun: `echo '{"tiers":[20,50000]}'` }).output).toContain('pages=[20,50000]');
});

test('only report-<engine>-<pages>-seed<n>.json must parse; another broken report-*.json does not stop the planner', () => {
  const tree = mkdtempSync(join(tmpdir(), 'gbrain-scale-dir-'));
  try {
    mkdirSync(join(tree, '9', 'scale-report-pglite-10000'), { recursive: true });
    writeFileSync(join(tree, '9', 'scale-report-pglite-10000', 'report-pglite-10000-seed1.json'),
      JSON.stringify({ harness: 'gbrain-scale', ...report('pglite', 10_000, 200, 400) }));
    writeFileSync(join(tree, '9', 'scale-report-pglite-10000', 'report-summary.json'), '{"truncated');
    const r = Bun.spawnSync([process.execPath, join(workflowRoot, 'scripts/scale/trend.ts'), '--json', '--dir', tree], { stdout: 'pipe', stderr: 'pipe' });
    expect({ exitCode: r.exitCode, stderr: r.stderr.toString() }).toEqual({ exitCode: 0, stderr: '' });
    expect(JSON.parse(r.stdout.toString())).toMatchObject({ runs: [{ id: '9', reports: 1 }], tiers: [10_000, 20_000] });
  } finally {
    rmSync(tree, { recursive: true, force: true });
  }
});
