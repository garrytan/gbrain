import { describe, expect, test } from 'bun:test';
import { Glob } from 'bun';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';
import { load } from 'js-yaml';
import ts from 'typescript';

// rust-engine.yml is the only workflow with the built addon for most of the files its jobs name, and without the
// addon those files skip and Bun exits 0. A file that its path filter does not match, or that the schedule does not
// run, can break on master with no red run anywhere.
type Step = { id?: string; name?: string; run?: string; if?: string };
type Job = { if?: string; needs?: string | string[]; steps?: Step[] };
const root = join(import.meta.dir, '../..');
const workflow = load(readFileSync(join(root, '.github/workflows/rust-engine.yml'), 'utf8')) as {
  on: { pull_request: { paths: string[] }; push: { paths: string[] }; schedule?: unknown[] }; jobs: Record<string, Job>;
};

// GitHub's filter glob: `*` stays inside one path segment, `**` crosses segments, and `**/` also matches no directory.
function globRegExp(glob: string): RegExp {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (glob.startsWith('**/', i)) { out += '(?:.*/)?'; i += 2; }
    else if (glob.startsWith('**', i)) { out += '.*'; i += 1; }
    else if (c === '*') out += '[^/]*';
    else if (c === '?') out += '[^/]';
    else out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`);
}
const matches = (paths: string[], file: string) => paths.reduce((included, p) => globRegExp(p.startsWith('!') ? p.slice(1) : p).test(file) ? !p.startsWith('!') : included, false);

// Every test file a job's steps name, by job.
function namedTestFiles(jobs = workflow.jobs): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [name, job] of Object.entries(jobs)) {
    const files = new Set<string>();
    for (const step of job.steps ?? []) for (const m of (step.run ?? '').matchAll(/\btest\/[\w./*-]+\.test\.ts\b/g)) {
      if (m[0].includes('*')) for (const file of new Glob(m[0]).scanSync({ cwd: root })) files.add(file);
      else files.add(m[0]);
    }
    if (files.size) out.set(name, [...files].sort());
  }
  return out;
}

function scopeOutputs(event: string): Record<string, string> {
  const dir = mkdtempSync('/var/tmp/rust-scope-');
  try {
    const output = join(dir, 'output');
    const result = spawnSync('bash', ['-c', workflow.jobs.scope!.steps!.find(s => s.id === 'scope')!.run!], { encoding: 'utf8', env: { ...process.env, EVENT: event, GITHUB_OUTPUT: output } });
    expect(result.status).toBe(0);
    return Object.fromEntries(readFileSync(output, 'utf8').trim().split('\n').map(line => { const i = line.indexOf('='); return [line.slice(0, i), line.slice(i + 1)]; }));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const scheduleScope = scopeOutputs('schedule');
function ancestors(name: string, found = new Set<string>()): Set<string> {
  if (found.has(name)) return found;
  found.add(name);
  const needs = workflow.jobs[name]!.needs ?? [];
  for (const dependency of typeof needs === 'string' ? [needs] : needs) ancestors(dependency, found);
  return found;
}
// Conditions receive real scope outputs and every transitive needed job.
function runsOn(job: Job, event: string): boolean {
  if (!job.if) return true;
  const js = job.if.replace(/^\$\{\{\s*|\s*\}\}$/g, '');
  return Boolean(runInNewContext(js, {
    github: { event_name: event }, matrix: { target: 'linux-x64-glibc' },
    cancelled: () => false, always: () => true,
    needs: Object.fromEntries(Object.keys(workflow.jobs).map(name => [name, { result: 'success', outputs: name === 'scope' ? scheduleScope : {} }])),
  }, { timeout: 100 }));
}

describe('rust-engine.yml runs every test file it owns', () => {
  const named = namedTestFiles();

  test('ordered path exclusions are honored', () => {
    expect(matches(['rust/**', '!rust/smoke/**'], 'rust/smoke/run.ts')).toBe(false);
    expect(matches(['rust/**', '!rust/smoke/**', 'rust/smoke/run.ts'], 'rust/smoke/run.ts')).toBe(true);
  });
  test('every addon-gated test belongs to an addon workflow', () => {
    const required = load(readFileSync(join(root, '.github/workflows/rust-addon-required.yml'), 'utf8')) as { jobs: Record<string, Job> };
    const owned = new Set([...named.values(), ...namedTestFiles(required.jobs).values()].flat());
    const missing = [...new Glob('test/**/*.test.ts').scanSync({ cwd: root })].filter(file => {
      const source = ts.createSourceFile(file, readFileSync(join(root, file), 'utf8'), ts.ScriptTarget.Latest, true);
      let gated = false;
      const visit = (node: ts.Node) => {
        if (ts.isConditionalExpression(node) && /\b(?:HAVE_ADDON|haveAddon|hasAddon)\b/.test(node.condition.getText(source)) && node.whenTrue.getText(source) === 'describe' && node.whenFalse.getText(source) === 'describe.skip') gated = true;
        if (ts.isCallExpression(node) && /^(?:test|describe)\.skipIf$/.test(node.expression.getText(source)) && node.arguments.some(arg => /^!\s*(?:HAVE_ADDON|haveAddon|hasAddon)$/.test(arg.getText(source)))) gated = true;
        ts.forEachChild(node, visit);
      };
      visit(source);
      return gated && !owned.has(file);
    });
    expect(missing).toEqual([]);
  });
  test('the jobs name test files, and each one exists', () => {
    expect([...named.keys()]).toEqual(expect.arrayContaining(['addon', 'shadow-follow', 'shadow-follow-pg']));
    for (const files of named.values()) for (const file of files) expect({ file, exists: existsSync(join(root, file)) }).toEqual({ file, exists: true });
  });

  test('a pull request that changes any of those files starts the workflow', () => {
    const missed = [...named.values()].flat().filter(file => !matches(workflow.on.pull_request.paths, file));
    expect(missed).toEqual([]);
  });

  test('a push to master that changes a source those lanes run through starts the workflow', () => {
    for (const file of ['src/cli.ts', 'src/commands/search.ts', 'src/core/backup/rust-snapshot.ts', 'scripts/run-with-receipt.sh']) {
      expect({ file, pull_request: matches(workflow.on.pull_request.paths, file), push: matches(workflow.on.push.paths, file) })
        .toEqual({ file, pull_request: true, push: true });
    }
  });

  test('the daily schedule runs every job that names a test file, and the jobs they need', () => {
    expect(workflow.on.schedule?.length).toBeGreaterThan(0);
    const dependencies = new Set([...named.keys()].flatMap(name => [...ancestors(name)]));
    const skipped = [...dependencies].filter(name => !runsOn(workflow.jobs[name]!, 'schedule'));
    expect(JSON.parse(scheduleScope.targets!).map((cell: { target: string }) => cell.target)).toEqual(['linux-x64-glibc']);
    expect(skipped).toEqual([]);
    const skippedSteps = Object.entries(workflow.jobs).flatMap(([name, job]) => (job.steps ?? [])
      .filter(step => /\btest\/[\w./*-]+\.test\.ts\b/.test(step.run ?? '') && !runsOn(step, 'schedule'))
      .map(step => `${name}: ${step.name ?? step.id ?? 'test step'}`));
    expect(skippedSteps).toEqual([]);
  });

  test('the schedule builds only the Linux addon cell; a push still adds macOS', () => {
    const script = workflow.jobs.scope!.steps!.find(s => s.id === 'scope')!.run!;
    const dir = mkdtempSync(join(tmpdir(), 'rust-engine-scope-'));
    try {
      const targets = (event: string) => {
        const output = join(dir, `${event}.out`);
        const r = spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { PATH: process.env.PATH, EVENT: event, GITHUB_OUTPUT: output } });
        expect(r.status).toBe(0);
        const line = readFileSync(output, 'utf8').split('\n').find(l => l.startsWith('targets='))!;
        return (JSON.parse(line.slice('targets='.length)) as Array<{ target: string }>).map(t => t.target);
      };
      expect(targets('schedule')).toEqual(['linux-x64-glibc']);
      expect(targets('push')).toEqual(['linux-x64-glibc', 'darwin-arm64']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
